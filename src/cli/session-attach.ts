// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode session attach <id>`: a second terminal on a running session.
 *
 * It connects to the session's attach socket on this host, which exists only
 * after that session's operator ran `/attach`; from another machine the same
 * command runs over `ssh host pancode session attach <id>`. The terminal
 * prints the session's transcript, approval cards and open questions as text. A line typed here
 * is a message for the session (pair only); `:approve [id]`, `:deny [id]`,
 * `:reply [id] <answer>`, `:brief`, `:ask <question>`, `:interrupt` and `:quit` are client commands. `--json` prints the host's NDJSON events as they
 * arrive and sends each stdin line as one command.
 */

import { lstatSync } from "node:fs";
import type { Socket } from "node:net";
import { createInterface } from "node:readline";
import {
	applyAttachEvent,
	attachInputCommand,
	createAttachClientView,
	renderAttachEvent,
} from "../domains/attach/client.js";
import {
	ATTACH_PROTOCOL_VERSION,
	ATTACH_ROLES,
	type AttachProtocolVersion,
	type AttachRole,
	parseAttachEvent,
} from "../domains/attach/protocol.js";
import {
	type AttachOwnerIdentity,
	attachClientLineReader,
	attachOwnerState,
	attachSocketPath,
	connectAttachSocket,
} from "../domains/attach/socket.js";
import { listLiveSessions } from "../lib/heartbeat/heartbeat.js";

/** Bounded backoff schedule for transient link drops while the session owner stays alive. */
const RECONNECT_DELAYS_MS = [200, 400, 800, 1_200, 1_600, 2_000] as const;

function currentOwnerIdentity(sessionId: string): AttachOwnerIdentity | null {
	const live = listLiveSessions().sessions.find((view) => view.record.id === sessionId);
	return live === undefined ? null : { host: live.record.host, pid: live.record.pid, birth: live.record.birth };
}

const USAGE = `usage: pancode session attach <id> [--role observer|approver|pair] [--label <name>] [--json [--protocol 1|2]]

Attach to a session running in an interactive terminal on this host, after its operator ran
/attach observe, /attach approve or /attach pair. You hold the lower of --role (default observer)
and what the host admits. Over the network: ssh <host> pancode session attach <id>.
Type to message the session (when holding input control); :approve [id] and :deny [id] answer the card;
:reply [id] <answer> answers an open question; :brief asks for a spoken status; :ask <question> asks beside
the session (approver, pair); :interrupt stops the run; :control shows holder and admitted link IDs;
:handover <linkId> hands input control to an eligible admitted link; :eligible <linkId> / :revoke <linkId>
updates link eligibility (holder); :reclaim reclaims after loss (owner); :rescue takes over a watched headless
job (pair); :stop ends a rescued host (authorized holder); :quit leaves. --json prints the host's
NDJSON events and sends each stdin line as one command, at attach protocol v1 unless --protocol 2
(ask, reply, interrupt, brief, question, run and job events, control commands, a hello manifest).
`;

interface AttachArgs {
	id: string;
	role: AttachRole;
	label?: string;
	json: boolean;
	version: AttachProtocolVersion;
}

/** The command line, or the problem with it. */
function parseAttachArgs(args: ReadonlyArray<string>): AttachArgs | string {
	let id: string | undefined;
	let role: AttachRole = "observer";
	let label: string | undefined;
	let json = false;
	let protocol: string | undefined;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "--json") json = true;
		else if (arg === "--role" || arg === "--label" || arg === "--protocol") {
			const value = args[index + 1];
			if (value === undefined) return `${arg} needs a value`;
			index += 1;
			if (arg === "--label") label = value;
			else if (arg === "--protocol") protocol = value;
			else if ((ATTACH_ROLES as readonly string[]).includes(value)) role = value as AttachRole;
			else return `--role is one of ${ATTACH_ROLES.join(", ")}`;
		} else if (arg.startsWith("-")) return `unexpected flag: ${arg}`;
		else if (id === undefined) id = arg;
		else return `unexpected argument: ${arg}`;
	}
	if (id === undefined || id.trim().length === 0)
		return "name the session to attach to; pancode session list shows open sessions";
	// A --json consumer reads the wire itself, so it stays on v1 until it names v2; this terminal renders v2 itself.
	if (protocol !== undefined && protocol !== "1" && protocol !== "2") return "--protocol is 1 or 2";
	if (protocol !== undefined && !json) return "--protocol applies to --json";
	const version: AttachProtocolVersion = json && protocol !== "2" ? 1 : ATTACH_PROTOCOL_VERSION;
	return { id, role, json, version, ...(label !== undefined ? { label } : {}) };
}

export async function runSessionAttach(args: ReadonlyArray<string>): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(USAGE);
		return 0;
	}
	const parsed = parseAttachArgs(args);
	if (typeof parsed === "string") {
		process.stderr.write(`pancode session attach: ${parsed}\n${USAGE}`);
		return 2;
	}
	let path: string;
	try {
		path = attachSocketPath(parsed.id);
	} catch (error) {
		process.stderr.write(`pancode session attach: ${error instanceof Error ? error.message : String(error)}\n`);
		return 2;
	}
	const view = createAttachClientView();
	if (lstatSync(path, { throwIfNoEntry: false })?.isSocket() !== true) {
		process.stderr.write(
			`pancode session attach: session ${parsed.id} is not open for attach on this host (${path}); its operator runs /attach observe, /attach approve or /attach pair first\n`,
		);
		return 1;
	}
	return new Promise<number>((resolve) => {
		let generation = 0;
		let activeSocket: Socket | null = null;
		let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let reconnectAttempt = 0;
		let everAttached = false;
		let connected = false;
		let stopReason: "explicit" | "host-bye" | null = null;
		let finished = false;
		let ownerIdentity = currentOwnerIdentity(parsed.id);
		let stdinClosedBeforeHello = process.stdin.readableEnded;
		let input: ReturnType<typeof createInterface> | null = null;

		const clearReconnectTimer = (): void => {
			if (reconnectTimer !== null) {
				clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
		};
		const finish = (code: number): void => {
			if (finished) return;
			finished = true;
			clearReconnectTimer();
			generation += 1;
			input?.close();
			process.stdin.pause();
			if ("unref" in process.stdin && typeof process.stdin.unref === "function") process.stdin.unref();
			process.off("SIGINT", leave);
			process.off("SIGTERM", leave);
			activeSocket?.destroy();
			activeSocket = null;
			resolve(code);
		};
		const send = (value: unknown): void => {
			if (activeSocket !== null && !activeSocket.destroyed) activeSocket.write(`${JSON.stringify(value)}\n`);
		};
		const leave = (): void => {
			stopReason = "explicit";
			send({ v: parsed.version, type: "bye" });
			finish(0);
		};
		process.on("SIGINT", leave);
		process.on("SIGTERM", leave);

		const ensureInput = (): void => {
			if (input !== null) return;
			input = createInterface({ input: process.stdin, terminal: false });
			input.on("line", (line) => {
				if (finished) return;
				if (parsed.json) {
					if (!connected || line.trim().length === 0 || activeSocket === null || activeSocket.destroyed) return;
					try {
						if ((JSON.parse(line) as { type?: unknown })?.type === "bye") stopReason = "explicit";
					} catch {
						// Let the host reject malformed JSON lines cleanly.
					}
					activeSocket.write(`${line}\n`);
					return;
				}
				const typed = attachInputCommand(line, view);
				if ("quit" in typed) leave();
				else if (!connected) {
					if (!("nothing" in typed)) process.stderr.write("attach: reconnecting; command not sent\n");
				} else if ("command" in typed) send({ v: parsed.version, ...typed.command });
				else if ("problem" in typed) process.stderr.write(`attach: ${typed.problem}\n`);
			});
			input.on("close", () => {
				if (finished) return;
				if (!everAttached) {
					stdinClosedBeforeHello = true;
					return;
				}
				if (process.stdin.isTTY === true || !stdinClosedBeforeHello) {
					// Explicit EOF after attach leaves cleanly; piped `/dev/null` that ended before hello keeps watching.
					leave();
				}
			});
		};

		const scheduleReconnect = (): void => {
			if (attachOwnerState(parsed.id, ownerIdentity) === "stopped") {
				process.stderr.write(`attach: session ${parsed.id} owner stopped\n`);
				finish(1);
				return;
			}
			const delay = RECONNECT_DELAYS_MS[reconnectAttempt];
			if (delay === undefined) {
				process.stderr.write(
					`attach: lost connection to session ${parsed.id} after ${RECONNECT_DELAYS_MS.length} reconnect attempts\n`,
				);
				finish(1);
				return;
			}
			if (reconnectAttempt === 0) {
				process.stderr.write(`attach: connection lost to session ${parsed.id}; reconnecting…\n`);
			}
			reconnectAttempt += 1;
			clearReconnectTimer();
			// Stay ref'd so a watcher whose stdin already closed remains alive until reconnect or backoff exhaustion.
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				if (!finished && stopReason === null) openConnection();
			}, delay);
		};

		const openConnection = (): void => {
			const myGen = ++generation;
			activeSocket?.destroy();
			const socket = connectAttachSocket(parsed.id);
			activeSocket = socket;
			connected = false;
			let handledDrop = false;

			const handleDrop = (initialError?: NodeJS.ErrnoException): void => {
				if (handledDrop || myGen !== generation || finished) return;
				handledDrop = true;
				connected = false;
				if (!everAttached) {
					if (initialError !== undefined) {
						const closed = initialError.code === "ENOENT" || initialError.code === "ECONNREFUSED";
						process.stderr.write(
							closed
								? `pancode session attach: session ${parsed.id} is not open for attach on this host (${path}); its operator runs /attach observe, /attach approve or /attach pair first\n`
								: `pancode session attach: ${initialError.message}\n`,
						);
					}
					finish(1);
					return;
				}
				if (stopReason !== null) {
					finish(0);
					return;
				}
				if (parsed.json) {
					finish(initialError !== undefined ? 1 : 0);
					return;
				}
				scheduleReconnect();
			};

			socket.on("error", (error: NodeJS.ErrnoException) => handleDrop(error));

			socket.on("connect", () => {
				if (myGen !== generation || finished) {
					socket.destroy();
					return;
				}
				connected = true;
				send({
					v: parsed.version,
					type: "hello",
					role: parsed.role,
					...(parsed.label !== undefined ? { label: parsed.label } : {}),
				});
				ensureInput();
			});

			socket.on(
				"data",
				attachClientLineReader(
					(line) => {
						if (myGen !== generation || finished) return;
						const event = parseAttachEvent(line);
						if (parsed.json) process.stdout.write(`${line}\n`);
						if (event === null) return;
						if (event.type === "hello") {
							everAttached = true;
							reconnectAttempt = 0;
							const liveOwner = currentOwnerIdentity(parsed.id);
							if (liveOwner !== null) ownerIdentity = liveOwner;
						} else if (event.type === "bye") {
							stopReason = "host-bye";
						}
						applyAttachEvent(view, event);
						if (!parsed.json) for (const text of renderAttachEvent(event, view)) process.stdout.write(`${text}\n`);
					},
					() => {
						if (myGen !== generation || finished) return;
						process.stderr.write("attach: host event exceeded frame size bound; dropping connection\n");
						socket.destroy();
					},
				),
			);

			socket.on("close", () => handleDrop());
		};

		openConnection();
	});
}
