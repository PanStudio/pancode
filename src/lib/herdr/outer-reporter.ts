// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Self-reporting to an operator's herdr pane via herdr's agent protocol
 * (`pane.report_agent`, `pane.report_agent_session`, `pane.release_agent`), so
 * `herdr agent wait` and `herdr agent prompt --wait` see a PanCode's lifecycle.
 *
 * Loaded lazily only when PanCode starts interactively inside an operator's
 * herdr (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HERDR_PANE_ID`). Desired state and
 * session stay separate from acknowledged values so in-flight reversals and
 * transient socket failures converge to the latest state on one serialized
 * sender with bounded backoff.
 */

import * as net from "node:net";
import { selfStateFor } from "../../core/agent-self-state.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import type { OuterHerdrCoords } from "../../core/terminal-host.js";
import { asRecord } from "../../core/type-guards.js";

const OUTER_HERDR_SOURCE = "pancode";
const OUTER_HERDR_AGENT = "pancode";
/** Matches `program-status.ts`: a submit passes through idle briefly before the turn starts. */
const IDLE_SETTLE_MS = 250;
/** Short socket budgets so an unreachable outer herdr never stalls startup or shutdown. */
const OUTER_HERDR_TIMEOUT_MS = 300;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 10_000;

type ReportableState = "idle" | "working" | "blocked";

interface ReleaseRequest {
	paneId: string;
	source: string;
	agent: string;
	seq?: number;
}

interface SessionRequest extends ReleaseRequest {
	signal?: AbortSignal;
	agentSessionId?: string;
	resumeArgv?: ReadonlyArray<string>;
}

interface ReportRequest extends SessionRequest {
	state: ReportableState;
}

interface OuterHerdrPaneProcesses {
	shellPid: number | null;
	foregroundPids: ReadonlyArray<number>;
}

interface OuterHerdrSocket {
	paneProcessInfo(paneId: string, signal?: AbortSignal): Promise<OuterHerdrPaneProcesses>;
	paneHasAgent(paneId: string, signal?: AbortSignal): Promise<boolean>;
	paneReportAgent(request: ReportRequest): Promise<void>;
	paneReportAgentSession(request: SessionRequest): Promise<void>;
	paneReleaseAgent(request: ReleaseRequest): Promise<void>;
	close(): Promise<void>;
}

class HerdrRpcError extends Error {
	readonly code: string | number | undefined;
	constructor(method: string, code: unknown, message: unknown) {
		super(`herdr ${method}: ${String(message ?? code ?? "failed")}`);
		this.code = typeof code === "string" || typeof code === "number" ? code : undefined;
	}
}

/** True when an older herdr reports that a probe RPC is not a known method (serde tagged enum or JSON-RPC -32601). */
function isUnknownMethodError(error: unknown): boolean {
	if (!(error instanceof HerdrRpcError)) return false;
	if (error.code === -32601 || error.code === "method_not_found" || error.code === "unknown_method") return true;
	return /unknown variant|unknown method|method not found/iu.test(error.message);
}

/**
 * What `net.connect` dials for a herdr socket path. On Windows herdr serves a
 * named pipe whose name is the whole path string and writes only a marker file
 * at the path itself, so dialling the file would fail (herdr 0.9.5, Windows 11).
 */
function socketTransportPath(socketPath: string): string {
	if (process.platform !== "win32" || socketPath.startsWith("\\\\.\\pipe\\")) return socketPath;
	return `\\\\.\\pipe\\${socketPath}`;
}

/** One request per connection: write one JSON line, settle on the reply with the same id, an error, or the budget. */
function herdrCall(
	socketPath: string,
	method: string,
	params: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	return new Promise<Record<string, unknown>>((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error(`herdr ${method} was cancelled`));
			return;
		}
		const id = `pancode-${process.pid}-${Date.now()}`;
		const socket = net.connect({ path: socketTransportPath(socketPath) });
		let buffer = "";
		const finish = (error: Error | null, result?: Record<string, unknown>): void => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			socket.destroy();
			if (error) reject(error);
			else resolve(result ?? {});
		};
		const onAbort = (): void => finish(new Error(`herdr ${method} was cancelled`));
		// On quit the release is called at drain but connects only once the loop turns, so this budget also covers the
		// synchronous shutdown work that runs before then; a stall past it destroys the socket and the release is not sent.
		const timer = setTimeout(
			() => finish(new Error(`herdr ${method} timed out after ${OUTER_HERDR_TIMEOUT_MS}ms`)),
			OUTER_HERDR_TIMEOUT_MS,
		);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
		socket.on("error", (error: Error) => finish(new Error(`herdr ${method} failed: ${error.message}`)));
		socket.on("close", () => finish(new Error(`herdr ${method} lost its connection`)));
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				let reply: Record<string, unknown> | null = null;
				try {
					reply = asRecord(JSON.parse(line));
				} catch {
					// Not a reply line; keep reading until the budget ends.
				}
				const error = asRecord(reply?.error);
				// herdr answers a request it could not parse with an empty id.
				if (reply === null || (reply.id !== id && !(reply.id === "" && error))) continue;
				if (error) {
					finish(new HerdrRpcError(method, error.code, error.message));
				} else {
					finish(null, asRecord(reply.result) ?? {});
				}
				return;
			}
		});
	});
}

/** Drops undefined entries so an optional field is absent rather than `null` on the wire. */
function wireParams(entries: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

function createOuterHerdrSocket(socketPath: string): OuterHerdrSocket {
	let closed = false;
	const call = async (
		method: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<Record<string, unknown>> => {
		if (closed) throw new Error("herdr reporter is closed");
		return await herdrCall(socketPath, method, wireParams(params), signal);
	};
	const base = (request: ReleaseRequest) => ({
		pane_id: request.paneId,
		source: request.source,
		agent: request.agent,
		seq: request.seq,
	});
	const session = (request: SessionRequest) => ({
		agent_session_id: request.agentSessionId,
		resume_argv: request.resumeArgv,
	});
	return {
		async paneProcessInfo(paneId, signal) {
			const result = await call("pane.process_info", { pane_id: paneId }, signal);
			const info = asRecord(result.process_info);
			const shellPid = typeof info?.shell_pid === "number" && info.shell_pid > 0 ? info.shell_pid : null;
			const foregroundPids: number[] = [];
			if (Array.isArray(info?.foreground_processes)) {
				for (const proc of info.foreground_processes) {
					const pid = asRecord(proc)?.pid;
					if (typeof pid === "number" && pid > 0) foregroundPids.push(pid);
				}
			}
			return { shellPid, foregroundPids };
		},
		async paneHasAgent(paneId, signal) {
			const result = await call("agent.list", {}, signal);
			if (!Array.isArray(result.agents)) return false;
			return result.agents.some((entry) => {
				const rec = asRecord(entry);
				return rec?.pane_id === paneId && typeof rec.agent === "string" && rec.agent.length > 0;
			});
		},
		paneReportAgent: async (request) => {
			await call("pane.report_agent", { ...base(request), state: request.state, ...session(request) }, request.signal);
		},
		paneReportAgentSession: async (request) => {
			await call("pane.report_agent_session", { ...base(request), ...session(request) }, request.signal);
		},
		paneReleaseAgent: async (request) => {
			await call("pane.release_agent", base(request));
		},
		async close(): Promise<void> {
			closed = true;
		},
	};
}

/** herdr rejects `resume_argv` elements with apostrophes or Unicode control characters (`src/agent_resume.rs`). */
function isSafeResumeArg(value: string): boolean {
	if (value.length === 0 || value.includes("'")) return false;
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
	}
	return true;
}

function sessionFields(sessionId: string | null): { agentSessionId?: string; resumeArgv?: ReadonlyArray<string> } {
	if (!sessionId) return {};
	return isSafeResumeArg(sessionId)
		? { agentSessionId: sessionId, resumeArgv: ["pancode", "--resume", sessionId] }
		: { agentSessionId: sessionId };
}

export interface OuterHerdrReporterDeps {
	bus: Pick<TelemetryHub, "subscribe">;
	coords: OuterHerdrCoords;
	getSessionId: () => string | null;
	/** Injection seam for tests; production opens a short-timeout client on `coords.socketPath`. */
	client?: OuterHerdrSocket;
}

export interface OuterHerdrReporter {
	/** Send `pane.release_agent` on clean operator quit and close the socket. Idempotent. */
	release(): Promise<void>;
	/** Stop reporting and close the socket without releasing, so restarts and server stops keep `resume_argv`. Idempotent. */
	dispose(): void;
}

export function createOuterHerdrReporter(deps: OuterHerdrReporterDeps): OuterHerdrReporter {
	const client: OuterHerdrSocket = deps.client ?? createOuterHerdrSocket(deps.coords.socketPath);

	let stopped = false;
	let seq = Date.now() * 1000;
	let idleTimer: ReturnType<typeof setTimeout> | null = null;
	let retryTimer: ReturnType<typeof setTimeout> | null = null;
	let retryAttempt = 0;
	let inFlight: Promise<void> | null = null;
	let inFlightAbort: AbortController | null = null;
	let inFlightKind: "probe" | "report" | "session" | null = null;

	/**
	 * Pane ownership, checked before the first claim: a PanCode in the pane's foreground owns it; one that is not
	 * (such as a nested tool PTY or a tmux pane) only claims a pane that has no existing agent.
	 */
	let ownership: "unknown" | "owned" | "foreign" = "unknown";
	/** True once any `pane.report_agent` succeeded or was aborted in flight (server may have applied it). */
	let mayHoldPane = false;
	/** True initially and after any failed or ambiguous send so recovery reclaims with a full report. */
	let needsFullReport = true;
	let desiredState: ReportableState = "idle";
	let ackedState: ReportableState | null = null;
	let desiredSessionId: string | null = deps.getSessionId();
	let ackedSessionId: string | null = null;

	const nextSeq = (): number => {
		const floor = Date.now() * 1000;
		seq = floor > seq ? floor : seq + 1;
		return seq;
	};

	const needStateReport = (): boolean => needsFullReport || desiredState !== ackedState;
	const needSessionReport = (): boolean => desiredSessionId !== null && desiredSessionId !== ackedSessionId;

	const scheduleRetry = (): void => {
		if (stopped || retryTimer !== null) return;
		const delay = Math.min(RETRY_BASE_MS * 2 ** retryAttempt, RETRY_MAX_MS);
		retryAttempt += 1;
		retryTimer = setTimeout(() => {
			retryTimer = null;
			void pump();
		}, delay);
		retryTimer.unref?.();
	};

	const verifyOwnership = async (signal: AbortSignal): Promise<"owned" | "foreign"> => {
		try {
			const info = await client.paneProcessInfo(deps.coords.paneId, signal);
			if (info.shellPid === process.pid || info.foregroundPids.includes(process.pid)) return "owned";
			return (await client.paneHasAgent(deps.coords.paneId, signal)) ? "foreign" : "owned";
		} catch (error) {
			// An older herdr without pane.process_info or agent.list falls back once to the plain claim.
			if (isUnknownMethodError(error)) return "owned";
			throw error;
		}
	};

	const pump = (): Promise<void> => {
		if (inFlight !== null) return inFlight;
		const run = (async () => {
			while (!stopped) {
				if (ownership === "foreign") break;
				const needState = needStateReport();
				const needSession = needSessionReport();
				if (!needState && !needSession) break;

				const controller = new AbortController();
				inFlightAbort = controller;
				try {
					if (ownership === "unknown") {
						inFlightKind = "probe";
						ownership = await verifyOwnership(controller.signal);
						if (ownership === "foreign") {
							stop();
							void client.close().catch(() => {
								// Best-effort socket cleanup after declining a foreign pane.
							});
							break;
						}
						if (stopped) break;
					}
					inFlightKind = needState ? "report" : "session";
					if (needState) {
						const state = desiredState;
						const sessionId = desiredSessionId;
						const attachSession = sessionId !== null && (needsFullReport || sessionId !== ackedSessionId);
						await client.paneReportAgent({
							paneId: deps.coords.paneId,
							source: OUTER_HERDR_SOURCE,
							agent: OUTER_HERDR_AGENT,
							state,
							seq: nextSeq(),
							...(attachSession ? sessionFields(sessionId) : {}),
							signal: controller.signal,
						});
						mayHoldPane = true;
						needsFullReport = false;
						ackedState = state;
						if (attachSession) ackedSessionId = sessionId;
					} else if (desiredSessionId !== null) {
						const sessionId = desiredSessionId;
						await client.paneReportAgentSession({
							paneId: deps.coords.paneId,
							source: OUTER_HERDR_SOURCE,
							agent: OUTER_HERDR_AGENT,
							seq: nextSeq(),
							...sessionFields(sessionId),
							signal: controller.signal,
						});
						ackedSessionId = sessionId;
					}
					retryAttempt = 0;
				} catch {
					// Outer herdr may have applied a send whose reply was lost, or restarted; force a full report on retry.
					needsFullReport = true;
					scheduleRetry();
					break;
				} finally {
					if (inFlightAbort === controller) {
						inFlightAbort = null;
						inFlightKind = null;
					}
				}
			}
		})().finally(() => {
			if (inFlight === run) inFlight = null;
			// Catch events that arrived between the loop exit and this finalizer.
			if (!stopped && retryTimer === null && (needStateReport() || needSessionReport())) void pump();
		});
		inFlight = run;
		return run;
	};

	const nudge = (): void => {
		if (stopped || retryTimer !== null || (!needStateReport() && !needSessionReport())) return;
		void pump();
	};

	const onSession = (payload: { sessionId?: string }): void => {
		if (stopped || !payload.sessionId) return;
		desiredSessionId = payload.sessionId;
		nudge();
	};

	const unsubscribers = [
		deps.bus.subscribe("agent.status_changed", (payload) => {
			if (stopped) return;
			if (idleTimer !== null) {
				clearTimeout(idleTimer);
				idleTimer = null;
			}
			const state = selfStateFor(payload.phase, payload.metadata?.toolName);
			if (state !== "idle") {
				desiredState = state;
				nudge();
				return;
			}
			idleTimer = setTimeout(() => {
				idleTimer = null;
				desiredState = "idle";
				nudge();
			}, IDLE_SETTLE_MS);
			idleTimer.unref?.();
		}),
		deps.bus.subscribe("session.created", onSession),
		deps.bus.subscribe("session.reattached", onSession),
	];

	const stop = (): void => {
		stopped = true;
		if (idleTimer !== null) {
			clearTimeout(idleTimer);
			idleTimer = null;
		}
		if (retryTimer !== null) {
			clearTimeout(retryTimer);
			retryTimer = null;
		}
		if (inFlightKind === "report") mayHoldPane = true;
		inFlightAbort?.abort();
		inFlightAbort = null;
		inFlightKind = null;
		for (const unsubscribe of unsubscribers) unsubscribe();
	};

	// Claim the pane immediately so sidebar state, agent list and session resume are active before the first turn.
	void pump();

	let closed = false;
	let releasePromise: Promise<void> | null = null;

	return {
		release(): Promise<void> {
			if (releasePromise !== null) return releasePromise;
			if (closed) return Promise.resolve();
			closed = true;
			stop();
			releasePromise = (async () => {
				await inFlight?.catch(() => {
					// In-flight failures are already handled.
				});
				if (mayHoldPane) {
					try {
						await client.paneReleaseAgent({
							paneId: deps.coords.paneId,
							source: OUTER_HERDR_SOURCE,
							agent: OUTER_HERDR_AGENT,
							seq: nextSeq(),
						});
					} catch {
						// Best-effort release on clean quit.
					}
				}
				await client.close().catch(() => {
					// Best-effort socket cleanup on exit.
				});
			})();
			return releasePromise;
		},
		dispose(): void {
			if (closed) return;
			closed = true;
			stop();
			void client.close().catch(() => {
				// Best-effort socket cleanup on dispose.
			});
		},
	};
}
