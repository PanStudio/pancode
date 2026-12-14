// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The attach transport: a Unix domain socket beside the session's live record,
 * `live/<id>.attach.sock`, and nothing else. There is no TCP listener; a person
 * on another machine reaches it with `ssh host pancode session attach <id>`,
 * so OpenSSH does the network authentication and the OS account is the only
 * boundary here: the directory is 0700 and the socket 0600, so only processes
 * of the account that runs the host can connect.
 *
 * The socket exists only while the host admits clients (`/attach`); it is
 * removed when the host stops admitting, leaves the session, or exits.
 */

import { chmodSync, lstatSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { makeDirectorySync } from "../../core/make-directory.js";
import { assertSafeId } from "../../core/safe-id.js";
import { hostOwnerState, listLiveSessions, liveSessionsDir, ownerOnThisHost } from "../../lib/heartbeat/heartbeat.js";
import type { AttachChannel, AttachConnection, AttachTransport } from "./host.js";
import { ATTACH_CLIENT_LINE_MAX_BYTES } from "./protocol.js";

/** sun_path holds 108 bytes on Linux and 104 on macOS, the terminating NUL included. */
const SOCKET_PATH_MAX_BYTES = 103;
export const ATTACH_WINDOWS_ERROR = "attach needs a Unix domain socket, which this build does not use on Windows";
/** A client that reads this far behind the host is dropped rather than buffered without bound. */
const CLIENT_BACKLOG_MAX_BYTES = 4 * 1024 * 1024;
/** Largest single NDJSON line a client buffers from a host before treating the link as corrupt/overflowed. */
const ATTACH_SERVER_LINE_MAX_BYTES = 2 * 1024 * 1024;

export function attachSocketPath(sessionId: string): string {
	assertSafeId(sessionId, "session");
	return join(liveSessionsDir(), `${sessionId}.attach.sock`);
}

/** Removes a leftover attach socket only when its host owner process is proven gone on this host. */
export function pruneStaleAttachSocket(sessionId: string, knownOwner?: AttachOwnerIdentity | null): boolean {
	if (process.platform === "win32") return false;
	try {
		const path = attachSocketPath(sessionId);
		if (lstatSync(path, { throwIfNoEntry: false })?.isSocket() !== true) return false;
		const live = listLiveSessions().sessions.find((view) => view.record.id === sessionId);
		const ownerGone =
			live !== undefined ? ownerOnThisHost(live) === "gone" : knownOwner != null && hostOwnerState(knownOwner) === "gone";
		if (!ownerGone) return false;
		rmSync(path, { force: true });
		return true;
	} catch {
		return false;
	}
}

/** Whether `sessionId` currently has a live Unix attach socket open on this host. */
export function attachSocketReady(sessionId: string): boolean {
	if (process.platform === "win32") return false;
	try {
		if (lstatSync(attachSocketPath(sessionId), { throwIfNoEntry: false })?.isSocket() !== true) return false;
		return !pruneStaleAttachSocket(sessionId);
	} catch {
		// Invalid id or unreadable state dir means attach is unavailable.
		return false;
	}
}

/** Why this platform or path cannot carry an attach socket, or null when it can. */
function socketPathProblem(path: string): string | null {
	if (process.platform === "win32") return ATTACH_WINDOWS_ERROR;
	if (Buffer.byteLength(path, "utf8") > SOCKET_PATH_MAX_BYTES)
		return `the attach socket path is longer than a Unix socket allows (${SOCKET_PATH_MAX_BYTES} bytes): ${path}`;
	return null;
}

/** Make the live directory owner-only, refusing one that another account owns. */
function ownerOnlyDir(dir: string): void {
	makeDirectorySync(dir, 0o700);
	const stat = lstatSync(dir);
	if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
	const uid = process.getuid?.();
	if (uid !== undefined && stat.uid !== uid) throw new Error(`${dir} belongs to another account`);
	if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

const LF = 0x0a;
const CR = 0x0d;

/** Split a byte stream into UTF-8 lines, framing raw bytes before decoding and refusing any line over `maxBytes`. */
function boundedLineReader(
	maxBytes: number,
	onLine: (line: string) => void,
	onOverflow: () => void,
): (chunk: Buffer) => void {
	let pending: Buffer = Buffer.alloc(0);
	let overflowed = false;
	const triggerOverflow = (): void => {
		overflowed = true;
		pending = Buffer.alloc(0);
		onOverflow();
	};
	return (chunk) => {
		if (overflowed || chunk.length === 0) return;
		let offset = 0;
		while (offset < chunk.length) {
			const nl = chunk.indexOf(LF, offset);
			if (nl === -1) {
				const tailLen = chunk.length - offset;
				// Allow one trailing CR that may pair with an LF starting the next chunk.
				const crAllowance = chunk[chunk.length - 1] === CR ? 1 : 0;
				if (pending.length + tailLen > maxBytes + crAllowance) {
					triggerOverflow();
					return;
				}
				const tail = offset === 0 ? chunk : chunk.subarray(offset);
				pending = pending.length === 0 ? Buffer.from(tail) : Buffer.concat([pending, tail]);
				return;
			}
			const partLen = nl - offset;
			const part = chunk.subarray(offset, nl);
			const hasCr = partLen > 0 ? part[partLen - 1] === CR : pending.length > 0 && pending[pending.length - 1] === CR;
			const lineBytes = pending.length + partLen - (hasCr ? 1 : 0);
			if (lineBytes > maxBytes) {
				triggerOverflow();
				return;
			}
			if (lineBytes > 0) {
				const trimmedPart = hasCr && partLen > 0 ? part.subarray(0, partLen - 1) : part;
				const trimmedPending = hasCr && partLen === 0 ? pending.subarray(0, pending.length - 1) : pending;
				const buf =
					trimmedPending.length === 0
						? trimmedPart
						: trimmedPart.length === 0
							? trimmedPending
							: Buffer.concat([trimmedPending, trimmedPart]);
				pending = Buffer.alloc(0);
				onLine(buf.toString("utf8"));
				if (overflowed) return;
			} else {
				pending = Buffer.alloc(0);
			}
			offset = nl + 1;
		}
	};
}

/** Client-side bounded line splitter for host NDJSON events on an attach socket. */
export function attachClientLineReader(
	onLine: (line: string) => void,
	onOverflow: () => void,
): (chunk: Buffer) => void {
	return boundedLineReader(ATTACH_SERVER_LINE_MAX_BYTES, onLine, onOverflow);
}

export function createUnixSocketTransport(sessionId: string): AttachTransport {
	const path = attachSocketPath(sessionId);
	return {
		listen: (accept) =>
			new Promise((resolve, reject) => {
				const problem = socketPathProblem(path);
				if (problem !== null) {
					reject(new Error(problem));
					return;
				}
				try {
					ownerOnlyDir(liveSessionsDir());
					// One process owns a session, so a socket left at this name is a crashed owner's.
					const existing = lstatSync(path, { throwIfNoEntry: false });
					if (existing !== undefined) {
						if (!existing.isSocket()) throw new Error(`${path} exists and is not a socket`);
						rmSync(path, { force: true });
					}
				} catch (error) {
					reject(error);
					return;
				}
				const sockets = new Set<Socket>();
				const server: Server = createServer((socket) => {
					sockets.add(socket);
					let channel: AttachChannel | null = null;
					let ended = false;
					const end = (): void => {
						if (ended) return;
						ended = true;
						sockets.delete(socket);
						channel?.disconnected();
					};
					const connection: AttachConnection = {
						send: (line) => {
							if (socket.destroyed) throw new Error("client gone");
							if (socket.writableLength > CLIENT_BACKLOG_MAX_BYTES) {
								socket.destroy();
								throw new Error("client is not reading");
							}
							socket.write(`${line}\n`);
						},
						close: () => {
							socket.end();
							setTimeout(() => socket.destroy(), 1_000).unref();
						},
					};
					channel = accept(connection);
					socket.on(
						"data",
						boundedLineReader(
							ATTACH_CLIENT_LINE_MAX_BYTES,
							(line) => channel?.receive(line),
							() => socket.destroy(),
						),
					);
					socket.on("error", () => undefined);
					socket.on("close", end);
				});
				server.on("error", (error) => {
					reject(error);
				});
				server.listen(path, () => {
					let inode: number | null = null;
					try {
						chmodSync(path, 0o600);
						inode = lstatSync(path).ino;
					} catch (error) {
						server.close();
						reject(error);
						return;
					}
					const removeOwnSocket = (): void => {
						// Removed only while it is still the socket this listener bound.
						const now = lstatSync(path, { throwIfNoEntry: false });
						if (now !== undefined && now.ino === inode) rmSync(path, { force: true });
					};
					process.once("exit", removeOwnSocket);
					resolve({
						address: path,
						close: () => {
							process.off("exit", removeOwnSocket);
							server.close();
							for (const socket of sockets) socket.destroy();
							sockets.clear();
							try {
								removeOwnSocket();
							} catch {
								// The live directory went away with the state root; nothing is left to remove.
							}
						},
					});
				});
			}),
	};
}

export interface AttachOwnerIdentity {
	host: string;
	pid: number;
	birth: string | null;
}

/**
 * Whether `sessionId`'s owner is proven alive, proven stopped, running on another host, or unknown.
 * Never lets a missing or stale heartbeat or a dropped socket link alone prove the owner stopped:
 * only a confirmed dead/recycled local PID or an explicit termination request proves stop.
 */
export function attachOwnerState(
	sessionId: string,
	knownOwner?: AttachOwnerIdentity | null,
): "live" | "stopped" | "foreign" | "unknown" {
	const live = listLiveSessions().sessions.find((view) => view.record.id === sessionId);
	if (live !== undefined) {
		const hostState = ownerOnThisHost(live);
		if (hostState === "gone" || live.terminateRequested) return "stopped";
		return hostState === "foreign" ? "foreign" : "live";
	}
	if (knownOwner != null) {
		const knownState = hostOwnerState(knownOwner);
		if (knownState === "gone") return "stopped";
		if (knownState === "foreign") return "foreign";
	}
	return "unknown";
}

/** Open the client side of a session's attach socket. */
export function connectAttachSocket(sessionId: string): Socket {
	return connect(attachSocketPath(sessionId));
}
