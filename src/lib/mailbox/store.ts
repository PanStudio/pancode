// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The session mailbox: the durable transport agent mail rides between PanCode sessions on this machine. Policy
 * (who may send, what an envelope means) is the receiver's host's; this module only moves files and wakes it.
 *
 * Layout, under the state dir every session on the machine shares, owner-only (0700 directories, 0600 files):
 *
 *   mailbox/<sessionId>/owner.json         who is listening: pid, birth token, host; written by the receiver
 *   mailbox/<sessionId>/incoming/<id>.json one envelope, written whole by the sender (temp file, then rename)
 *   mailbox/<sessionId>/claimed/<id>.json  the same file once the receiver took it, until its ledger records it
 *   mailbox/<sessionId>/receipts/<id>.json the receiver's admission answer, for the sender to read
 *   mailbox/<sessionId>.sock               the nudge socket (a named pipe on Windows)
 *   mailbox/.launch/<token>.json           a launch a creator staged for a child it is about to start
 *
 * A claim is a hard link into `claimed/`, which fails when the name is there already, so an envelope is taken once
 * however many times it is resent. Keystrokes into a peer's terminal are never a transport: whatever holds the
 * keyboard when they land, an approval dialog included, would consume them. The worst a badly timed envelope can do
 * here is wait.
 *
 * The receiver wakes on a nudge (one connection to its socket), on `fs.watch` of `incoming/`, and on a poll, in that
 * order of speed; a filesystem without watch events or a socket path too long for `sun_path` still delivers.
 */
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	type FSWatcher,
	fstatSync,
	linkSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	statSync,
	unlinkSync,
	watch,
} from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { makeDirectorySync } from "../../core/make-directory.js";
import { processAlive, processBirthToken } from "../../core/process-identity.js";
import { isSafeId } from "../../core/safe-id.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { pancodeStateDir } from "../../core/xdg.js";
import {
	ENVELOPE_MAX_BYTES,
	type Envelope,
	type LaunchRecord,
	type MailReceipt,
	parseLaunchRecord,
	parseMailReceipt,
} from "./envelope.js";

/** Envelopes one mailbox may hold unclaimed; a sender past it is refused, never queued without bound. */
const INCOMING_MAX = 256;
/** A receipt outlives the sender's wait by far; older ones are pruned as new ones are written. */
const RECEIPT_TTL_MS = 10 * 60 * 1000;
/** A launch nobody claimed within a day is a child that never started. */
const LAUNCH_TTL_MS = 24 * 60 * 60 * 1000;
/** Stepped receipt poll: catches nudged answers in a couple milliseconds without burning CPU over the wait. */
const RECEIPT_BACKOFF_MS = [2, 4, 8, 15, 20] as const;
/** sun_path holds 108 bytes on Linux and 104 on macOS, the terminating NUL included. */
const SOCKET_PATH_MAX_BYTES = 103;
const ENVELOPE_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/u;
const LAUNCH_TOKEN = /^[0-9a-f]{32}$/u;

interface MailboxOwner {
	v: 1;
	sessionId: string;
	pid: number;
	birth: string | null;
	host: string;
	openedAt: string;
	token?: string;
}

export function mailboxRoot(): string {
	return join(pancodeStateDir(), "mailbox");
}

function mailboxDir(sessionId: string, root: string): string {
	if (!isSafeId(sessionId) || sessionId.startsWith(".")) throw new Error(`session id ${sessionId} names no mailbox`);
	return join(root, sessionId);
}

/** Where a session's nudge listens, or null when this platform and path cannot carry one. */
function nudgeAddress(sessionId: string, root: string): string | null {
	if (process.platform === "win32") {
		const scope = createHash("sha256").update(root).digest("hex").slice(0, 12);
		return `\\\\.\\pipe\\pancode-mail-${scope}-${sessionId}`;
	}
	const path = join(root, `${sessionId}.sock`);
	return Buffer.byteLength(path, "utf8") > SOCKET_PATH_MAX_BYTES ? null : path;
}

/** Owner-only directory, refusing one another account owns. */
function ownerOnlyDir(dir: string): void {
	makeDirectorySync(dir, 0o700);
	const stat = lstatSync(dir);
	if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
	const uid = process.getuid?.();
	if (uid !== undefined && stat.uid !== uid) throw new Error(`${dir} belongs to another account`);
	if (uid !== undefined && (stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/**
 * Parse one small JSON file, or null. The file is opened without following a link and the bound applies to what
 * is read from the open descriptor, so a symlink, a FIFO or a file that grew after it was listed can neither stall
 * the read nor feed it more than `maxBytes`. Every failure is null, never a throw: this runs inside watchers.
 */
function readBoundedJson(path: string, maxBytes: number): unknown {
	let fd: number | null = null;
	try {
		fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > maxBytes) return null;
		const buffer = Buffer.alloc(maxBytes + 1);
		let length = 0;
		for (;;) {
			const read = readSync(fd, buffer, length, buffer.length - length, null);
			if (read === 0) break;
			length += read;
			if (length > maxBytes) return null;
		}
		return JSON.parse(buffer.subarray(0, length).toString("utf8"));
	} catch {
		// Absent, a link, unreadable, oversized or not JSON: not a record.
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Nothing to do about a descriptor that will not close.
			}
		}
	}
}

function readOwner(dir: string): MailboxOwner | null {
	const value = readBoundedJson(join(dir, "owner.json"), 4096) as Partial<MailboxOwner> | null;
	if (
		value === null ||
		typeof value !== "object" ||
		value.v !== 1 ||
		typeof value.sessionId !== "string" ||
		!Number.isSafeInteger(value.pid) ||
		typeof value.host !== "string" ||
		!(value.birth === null || typeof value.birth === "string")
	)
		return null;
	return value as MailboxOwner;
}

/** An owner on this host whose process still runs with the birth token it recorded. */
function ownerAlive(owner: MailboxOwner): boolean {
	if (owner.host !== hostname() || !processAlive(owner.pid)) return false;
	const birth = processBirthToken(owner.pid);
	return owner.birth === null || birth === null || birth === owner.birth;
}

function entryNames(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

function removeQuietly(path: string): void {
	try {
		rmSync(path, { recursive: true, force: true, maxRetries: 2 });
	} catch {
		// A path another process holds open is retried by the next sweep.
	}
}

/** One envelope the receiver took, still unparsed: the admission decides what it is. */
export interface ClaimedMail {
	id: string;
	value: unknown;
	/** True when the file was already in `claimed/` before this wake moved `incoming/` (left by a prior crash or failed flush). */
	recovered: boolean;
}

export interface OpenMailbox {
	readonly sessionId: string;
	/** Take every envelope waiting in `incoming/`, plus any a crashed predecessor claimed and never released. */
	take(): ClaimedMail[];
	/** The ledger recorded it: forget the claim. */
	release(id: string): void;
	/** Answer the sender. */
	answer(receipt: MailReceipt): void;
	/** Stop listening; `remove` deletes the mailbox, which ends every send to it. */
	close(remove: boolean): void;
}

interface WakeOptions {
	/** Listen on the nudge socket; on by default. */
	nudge?: boolean;
	/** Watch `incoming/`; on by default. */
	watch?: boolean;
	pollMs?: number;
}

/**
 * Open this session's mailbox and call `wake` whenever mail may be waiting, and once right away. A directory a dead
 * owner left (a crash) is taken over with whatever it holds, so mail sent before the crash is still delivered.
 */
export function openMailbox(
	sessionId: string,
	wake: () => void,
	options: WakeOptions = {},
	root: string = mailboxRoot(),
): OpenMailbox {
	ownerOnlyDir(root);
	const dir = mailboxDir(sessionId, root);
	ownerOnlyDir(dir);
	for (const part of ["incoming", "claimed", "receipts"]) ownerOnlyDir(join(dir, part));
	const owner: MailboxOwner = {
		v: 1,
		sessionId,
		pid: process.pid,
		birth: processBirthToken(),
		host: hostname(),
		openedAt: new Date().toISOString(),
		token: randomBytes(8).toString("hex"),
	};
	safeResourceWrite(join(dir, "owner.json"), `${JSON.stringify(owner)}\n`, { mode: 0o600, durable: false });
	const isCurrentOwner = (): boolean => {
		const current = readOwner(dir);
		return (
			current !== null &&
			current.pid === process.pid &&
			current.openedAt === owner.openedAt &&
			current.token === owner.token
		);
	};
	const stops: Array<() => void> = [];
	let closed = false;
	let queued = false;
	const signal = (): void => {
		if (closed || queued) return;
		queued = true;
		setImmediate(() => {
			queued = false;
			if (!closed) wake();
		});
	};
	if (options.nudge !== false) {
		const stop = listenForNudges(nudgeAddress(sessionId, root), signal, isCurrentOwner);
		if (stop !== null) stops.push(stop);
	}
	if (options.watch !== false) {
		let watcher: FSWatcher | null = null;
		try {
			watcher = watch(join(dir, "incoming"), { persistent: false }, signal);
			watcher.on("error", () => watcher?.close());
		} catch {
			// No watch on this filesystem; the nudge and the poll still deliver.
		}
		if (watcher !== null) stops.push(() => watcher?.close());
	}
	const poll = setInterval(signal, options.pollMs ?? 2000);
	poll.unref();
	stops.push(() => clearInterval(poll));
	signal();

	const take = (): ClaimedMail[] => {
		if (closed || !isCurrentOwner()) return [];
		const taken: Array<ClaimedMail & { order: string; mtimeMs: number }> = [];
		const claimed = join(dir, "claimed");
		const priorClaimed = new Set(entryNames(claimed).filter((name) => ENVELOPE_FILE.test(name)));
		for (const name of entryNames(join(dir, "incoming"))) {
			if (ENVELOPE_FILE.exec(name) === null) continue;
			const from = join(dir, "incoming", name);
			try {
				linkSync(from, join(claimed, name));
			} catch (error) {
				// EEXIST: this id was taken already, so the file is a resend; anything else leaves it for the next wake.
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") continue;
			}
			try {
				unlinkSync(from);
			} catch {
				// The sender withdrew it in the same instant; the claim stands.
			}
		}
		for (const name of entryNames(claimed)) {
			const id = ENVELOPE_FILE.exec(name)?.[1];
			if (id === undefined) continue;
			const full = join(claimed, name);
			const value = readBoundedJson(full, ENVELOPE_MAX_BYTES);
			const order =
				value !== null && typeof value === "object" && typeof (value as { createdAt?: unknown }).createdAt === "string"
					? (value as { createdAt: string }).createdAt
					: "";
			let mtimeMs = 0;
			try {
				mtimeMs = lstatSync(full).mtimeMs;
			} catch {
				// Gone concurrently; id breaks the tie.
			}
			taken.push({ id, value, recovered: priorClaimed.has(name), order, mtimeMs });
		}
		// Preserve send order across batches instead of filesystem hash order on UUID filenames.
		taken.sort((a, b) => a.order.localeCompare(b.order) || a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id));
		return taken.map(({ id, value, recovered }) => ({ id, value, recovered }));
	};

	const answer = (receipt: MailReceipt): void => {
		const receipts = join(dir, "receipts");
		safeResourceWrite(join(receipts, `${receipt.id}.json`), `${JSON.stringify(receipt)}\n`, {
			mode: 0o600,
			durable: false,
		});
		const cutoff = Date.now() - RECEIPT_TTL_MS;
		for (const name of entryNames(receipts)) {
			try {
				if (statSync(join(receipts, name)).mtimeMs < cutoff) unlinkSync(join(receipts, name));
			} catch {
				// Gone already, or read by its sender at this instant.
			}
		}
	};

	return {
		sessionId,
		take,
		release(id) {
			removeQuietly(join(dir, "claimed", `${id}.json`));
		},
		answer,
		close(remove) {
			if (closed) return;
			const stillOwned = remove && isCurrentOwner();
			closed = true;
			for (const stop of stops) stop();
			if (!stillOwned) return;
			// Remove owner.json first so no new postEnvelope lands while unread envelopes are refused.
			removeQuietly(join(dir, "owner.json"));
			const at = new Date().toISOString();
			const reason = `session ${sessionId} closed before admitting the envelope`;
			for (const folder of ["claimed", "incoming"]) {
				for (const name of entryNames(join(dir, folder))) {
					const id = ENVELOPE_FILE.exec(name)?.[1];
					if (id === undefined || lstatSync(join(dir, "receipts", name), { throwIfNoEntry: false }) !== undefined) continue;
					answer({ v: 1, id, status: "refused", reason, at });
				}
				removeQuietly(join(dir, folder));
			}
			// Keep receipts/ when senders may still be polling them; sweepMailboxes removes the dir once receipts expire.
			if (entryNames(join(dir, "receipts")).length === 0) removeQuietly(dir);
		},
	};
}

function listenForNudges(address: string | null, wake: () => void, stillOwner: () => boolean): (() => void) | null {
	if (address === null) return null;
	if (process.platform !== "win32") {
		// One process owns a session, so a socket left at this name is a crashed owner's.
		const existing = lstatSync(address, { throwIfNoEntry: false });
		if (existing !== undefined) {
			if (!existing.isSocket()) return null;
			rmSync(address, { force: true });
		}
	}
	const server: Server = createServer((socket) => {
		socket.on("error", () => undefined);
		socket.destroy();
		wake();
	});
	let inode: number | null = null;
	let stopped = false;
	server.on("error", () => server.close());
	server.listen(address, () => {
		if (stopped) {
			server.close();
			if (process.platform !== "win32" && stillOwner()) {
				const now = lstatSync(address, { throwIfNoEntry: false });
				if (now?.isSocket()) rmSync(address, { force: true });
			}
			return;
		}
		if (process.platform === "win32") return;
		try {
			chmodSync(address, 0o600);
			inode = lstatSync(address).ino;
		} catch {
			// The socket still nudges; its mode is the directory's (0700) to guard.
		}
	});
	server.unref();
	return () => {
		stopped = true;
		server.close();
		if (process.platform === "win32" || inode === null) return;
		const now = lstatSync(address, { throwIfNoEntry: false });
		if (now !== undefined && now.ino === inode) rmSync(address, { force: true });
	};
}

/** Why a session's mailbox cannot take mail now, or null when it can. */
function mailboxProblem(sessionId: string, root: string): string | null {
	let dir: string;
	try {
		dir = mailboxDir(sessionId, root);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	const owner = readOwner(dir);
	if (owner === null || owner.sessionId !== sessionId) return `session ${sessionId} is not running; it has no mailbox`;
	if (owner.host !== hostname()) return `session ${sessionId} runs on ${owner.host}; mail reaches this machine only`;
	if (!ownerAlive(owner)) return `session ${sessionId} is not running; its mailbox owner exited`;
	if (entryNames(join(dir, "incoming")).length >= INCOMING_MAX)
		return `session ${sessionId}'s mailbox is full (${INCOMING_MAX} unread envelopes)`;
	return null;
}

/**
 * Put one envelope in its receiver's mailbox and nudge it. Null when it is there; otherwise why it is not, and then
 * nothing was written.
 */
export function postEnvelope(envelope: Envelope, root: string = mailboxRoot()): string | null {
	const sessionId = envelope.to.slice("session:".length);
	const problem = mailboxProblem(sessionId, root);
	if (problem !== null) return problem;
	try {
		safeResourceWrite(join(mailboxDir(sessionId, root), "incoming", `${envelope.id}.json`), JSON.stringify(envelope), {
			mode: 0o600,
			durable: false,
		});
	} catch (error) {
		return `could not write to session ${sessionId}'s mailbox: ${error instanceof Error ? error.message : String(error)}`;
	}
	nudge(sessionId, root);
	return null;
}

function nudge(sessionId: string, root: string): void {
	const address = nudgeAddress(sessionId, root);
	if (address === null) return;
	const socket = connect(address);
	socket.on("error", () => undefined);
	socket.on("connect", () => socket.end());
	socket.unref();
}

/** The receiver's answer to one envelope, waiting up to `timeoutMs` for it; null when it has not answered. */
export async function awaitReceipt(
	sessionId: string,
	id: string,
	timeoutMs: number,
	root: string = mailboxRoot(),
): Promise<MailReceipt | null> {
	const dir = mailboxDir(sessionId, root);
	const path = join(dir, "receipts", `${id}.json`);
	const deadline = performance.now() + timeoutMs;
	let step = 0;
	for (;;) {
		const receipt = parseMailReceipt(readBoundedJson(path, 4096));
		if (receipt !== null && receipt.id === id) return receipt;
		if (
			readOwner(dir) === null &&
			lstatSync(join(dir, "incoming", `${id}.json`), { throwIfNoEntry: false }) === undefined &&
			lstatSync(join(dir, "claimed", `${id}.json`), { throwIfNoEntry: false }) === undefined
		) {
			const late = parseMailReceipt(readBoundedJson(path, 4096));
			if (late !== null && late.id === id) return late;
			return {
				v: 1,
				id,
				status: "refused",
				reason: `session ${sessionId} closed before admitting the envelope`,
				at: new Date().toISOString(),
			};
		}
		const left = deadline - performance.now();
		if (left <= 0) return null;
		const waitMs = RECEIPT_BACKOFF_MS[Math.min(step, RECEIPT_BACKOFF_MS.length - 1)] ?? 20;
		step += 1;
		await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, left)));
	}
}

function launchDir(root: string): string {
	return join(root, ".launch");
}

export function newLaunchToken(): string {
	return randomBytes(16).toString("hex");
}

/** Stage a launch for a child the creator is about to start. */
export function stageLaunch(record: LaunchRecord, root: string = mailboxRoot()): void {
	ownerOnlyDir(root);
	ownerOnlyDir(launchDir(root));
	safeResourceWrite(join(launchDir(root), `${record.token}.json`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/**
 * Take a staged launch for this session, once: the first claimant links the record to its claim name and writes
 * its session beside it for the creator, then nudges the creator's mailbox so it records the child right away.
 * Null when the token names no launch, names its own creator, or another session took it.
 */
export function claimLaunch(token: string, sessionId: string, root: string = mailboxRoot()): LaunchRecord | null {
	if (!LAUNCH_TOKEN.test(token) || !isSafeId(sessionId)) return null;
	const record = join(launchDir(root), `${token}.json`);
	const parsed = parseLaunchRecord(readBoundedJson(record, ENVELOPE_MAX_BYTES * 2));
	if (parsed === null || parsed.token !== token || parsed.createdBy === `session:${sessionId}`) return null;
	try {
		linkSync(record, join(launchDir(root), `${token}.taken`));
	} catch {
		return null;
	}
	safeResourceWrite(join(launchDir(root), `${token}.child`), sessionId, { mode: 0o600 });
	removeQuietly(record);
	nudge(parsed.createdBy.slice("session:".length), root);
	return parsed;
}

/** The session that claimed a launch this creator staged, or null while nobody has. */
export function launchedSession(token: string, root: string = mailboxRoot()): string | null {
	if (!LAUNCH_TOKEN.test(token)) return null;
	let fd: number | null = null;
	try {
		fd = openSync(join(launchDir(root), `${token}.child`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		const buffer = Buffer.alloc(129);
		const read = readSync(fd, buffer, 0, buffer.length, null);
		const sessionId = buffer.subarray(0, read).toString("utf8");
		return read <= 128 && isSafeId(sessionId) ? sessionId : null;
	} catch {
		// Not claimed yet.
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Nothing to do about a descriptor that will not close.
			}
		}
	}
}

/** The creator resolved the launch: its files go. */
export function forgetLaunch(token: string, root: string = mailboxRoot()): void {
	if (!LAUNCH_TOKEN.test(token)) return;
	for (const suffix of [".json", ".taken", ".child"]) removeQuietly(join(launchDir(root), `${token}${suffix}`));
}

function hasUnreadMail(dir: string): boolean {
	return (
		entryNames(join(dir, "incoming")).some((entry) => ENVELOPE_FILE.test(entry)) ||
		entryNames(join(dir, "claimed")).some((entry) => ENVELOPE_FILE.test(entry))
	);
}

/**
 * Remove what a crashed or closed owner left: a dead mailbox whose unread mail is empty or older than a day, a closed
 * mailbox whose receipts have expired, dead nudge sockets, and launches older than a day.
 */
export function sweepMailboxes(root: string = mailboxRoot()): void {
	const now = Date.now();
	const launchCutoff = now - LAUNCH_TTL_MS;
	const receiptCutoff = now - RECEIPT_TTL_MS;
	for (const name of entryNames(root)) {
		if (name.startsWith(".") || name.endsWith(".sock")) continue;
		const dir = join(root, name);
		const owner = readOwner(dir);
		if (owner === null) {
			if (hasUnreadMail(dir)) continue;
			try {
				if (statSync(dir).mtimeMs >= receiptCutoff) continue;
				const receipts = join(dir, "receipts");
				const fresh = entryNames(receipts).some((file) => {
					try {
						return statSync(join(receipts, file)).mtimeMs >= receiptCutoff;
					} catch {
						return false;
					}
				});
				if (!fresh) removeQuietly(dir);
			} catch {
				// Gone concurrently.
			}
			continue;
		}
		if (owner.host !== hostname() || ownerAlive(owner)) continue;
		if (process.platform !== "win32") removeQuietly(join(root, `${name}.sock`));
		if (hasUnreadMail(dir)) {
			try {
				if (statSync(join(dir, "owner.json")).mtimeMs >= launchCutoff) continue;
			} catch {
				// Owner file vanished concurrently; leave the directory for the next sweep.
				continue;
			}
		}
		removeQuietly(dir);
	}
	for (const name of entryNames(launchDir(root))) {
		try {
			if (statSync(join(launchDir(root), name)).mtimeMs < launchCutoff) unlinkSync(join(launchDir(root), name));
		} catch {
			// Claimed or removed by its creator at this instant.
		}
	}
}
