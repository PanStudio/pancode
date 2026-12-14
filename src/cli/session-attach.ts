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
	type AttachRole,
	parseAttachEvent,
} from "../domains/attach/protocol.js";
import {
	type AttachOwnerIdentity,
	attachClientLineReader,
	attachOwnerState,
	attachSocketPath,
	attachSocketReady,
	connectAttachSocket,
	pruneStaleAttachSocket,
} from "../domains/attach/socket.js";
import { listLiveSessions } from "../lib/heartbeat/heartbeat.js";
import { followViewOwner, viewOwner } from "../lib/panterm/view-owner.js";
import { parseCommandFlags } from "./lib/flags.js";
import { helpRequested, leafUsage } from "./lib/help.js";
import { leaves as sessionLeaves } from "./specs/session.js";

/** Bounded backoff schedule for transient link drops while the session owner stays alive. */
const RECONNECT_DELAYS_MS = [200, 400, 800, 1_200, 1_600, 2_000] as const;

function currentOwnerIdentity(sessionId: string): AttachOwnerIdentity | null {
	const live = listLiveSessions().sessions.find((view) => view.record.id === sessionId);
	return live === undefined ? null : { host: live.record.host, pid: live.record.pid, birth: live.record.birth };
}

const USAGE = `usage: pancode ${leafUsage(sessionLeaves, "session attach")}

Attach to a session running in an interactive terminal on this host, after its operator ran
/attach observe, /attach approve or /attach pair. You hold the lower of --role (default observer)
and what the host admits. Over the network: ssh <host> pancode session attach <id>.
Type to message the session (when holding input control); :approve [id] and :deny [id] answer the card;
:reply [id] <answer> answers an open question; :brief asks for a spoken status; :ask <question> asks beside
the session (approver, pair); :interrupt stops the run; :control shows holder and admitted link IDs;
:handover <linkId> hands input control to an eligible admitted link; :reclaim reclaims after loss (owner);
:stop ends the host (authorized holder); :quit leaves.
--json prints the host's NDJSON events and sends each stdin line as one command (attach protocol v2).
`;

interface AttachArgs {
	id: string;
	role: AttachRole;
	label?: string;
	json: boolean;
}

/** The command line, or the problem with it. */
function parseAttachArgs(args: ReadonlyArray<string>): AttachArgs | string {
	const parsed = parseCommandFlags(args, {
		json: { kind: "boolean" },
		role: { kind: "value" },
		label: { kind: "value" },
	});
	if (!parsed.ok) return parsed.message;
	const [id, extra] = parsed.positional;
	if (extra !== undefined) return `unexpected argument: ${extra}`;
	if (id === undefined || id.trim().length === 0)
		return "name the session to attach to; pancode session list shows open sessions";
	const json = parsed.flags.json === true;
	const rawRole = parsed.flags.role;
	let role: AttachRole = "observer";
	if (rawRole !== undefined) {
		if ((ATTACH_ROLES as readonly string[]).includes(rawRole)) role = rawRole as AttachRole;
		else return `--role is one of ${ATTACH_ROLES.join(", ")}`;
	}
	const label = parsed.flags.label;
	return { id, role, json, ...(label !== undefined ? { label } : {}) };
}

export async function runSessionAttach(args: ReadonlyArray<string>): Promise<number> {
	if (helpRequested(args)) {
		process.stdout.write(USAGE);
		return 0;
	}
	const owner = viewOwner(args);
	const parsed = parseAttachArgs(owner ? args.slice(0, -1) : args);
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
	if (!attachSocketReady(parsed.id)) {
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
			stopOwner();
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
			send({ v: ATTACH_PROTOCOL_VERSION, type: "bye" });
			finish(0);
		};
		const stopOwner = followViewOwner(owner, leave);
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
				} else if ("command" in typed) send({ v: ATTACH_PROTOCOL_VERSION, ...typed.command });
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
				pruneStaleAttachSocket(parsed.id, ownerIdentity);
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
					v: ATTACH_PROTOCOL_VERSION,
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
