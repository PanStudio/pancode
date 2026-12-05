// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Self-reporting to an operator's outer herdr pane via herdr's agent protocol
 * (`pane.report_agent`, `pane.report_agent_session`, `pane.release_agent`).
 *
 * Loaded lazily only when PanCode starts interactively inside an operator's
 * herdr (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HERDR_PANE_ID`, and not PanCode's
 * own private pane host). Desired state and session stay separate from
 * acknowledged values so in-flight reversals and transient socket failures
 * converge to the latest state on one serialized sender with bounded backoff.
 */

import { selfStateFor } from "../../core/agent-self-state.js";
import type { OuterHerdrCoords } from "../../core/pane-host-socket.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import { createMuxClient, type MuxClient } from "./socket-client.js";
import type { MuxReportableAgentState } from "./types.js";

const OUTER_HERDR_SOURCE = "pancode";
const OUTER_HERDR_AGENT = "pancode";
/** Matches `MUX_BRIDGE_THROTTLE_MS` and `program-status.ts`: a submit passes through idle briefly before the turn starts. */
const IDLE_SETTLE_MS = 250;
/** Short socket budgets so an unreachable outer herdr never stalls startup or shutdown. */
const OUTER_HERDR_TIMEOUT_MS = 300;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 10_000;

type OuterHerdrSocket = Pick<MuxClient, "paneReportAgent" | "paneReportAgentSession" | "paneReleaseAgent" | "close">;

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
	release(signal?: AbortSignal): Promise<void>;
	/** Stop reporting and close the socket without releasing, so restarts and server stops keep `resume_argv`. Idempotent. */
	dispose(): void;
}

export function createOuterHerdrReporter(deps: OuterHerdrReporterDeps): OuterHerdrReporter {
	const client: OuterHerdrSocket =
		deps.client ??
		createMuxClient({
			socketPath: deps.coords.socketPath,
			connectTimeoutMs: OUTER_HERDR_TIMEOUT_MS,
			requestTimeoutMs: OUTER_HERDR_TIMEOUT_MS,
		});

	let stopped = false;
	let seq = Date.now() * 1000;
	let idleTimer: ReturnType<typeof setTimeout> | null = null;
	let retryTimer: ReturnType<typeof setTimeout> | null = null;
	let retryAttempt = 0;
	let inFlight: Promise<void> | null = null;
	let inFlightAbort: AbortController | null = null;
	let inFlightKind: "report" | "session" | null = null;

	/** True once any `pane.report_agent` succeeded or was aborted in flight (server may have applied it). */
	let mayHoldPane = false;
	/** True initially and after any failed or ambiguous send so recovery reclaims with a full report. */
	let needsFullReport = true;
	let desiredState: MuxReportableAgentState = "idle";
	let ackedState: MuxReportableAgentState | null = null;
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

	const pump = (): Promise<void> => {
		if (inFlight !== null) return inFlight;
		const run = (async () => {
			while (!stopped) {
				const needState = needStateReport();
				const needSession = needSessionReport();
				if (!needState && !needSession) break;

				const controller = new AbortController();
				inFlightAbort = controller;
				inFlightKind = needState ? "report" : "session";
				try {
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

	// Claim the pane immediately so sidebar state, agent list and session resume are active before the first turn.
	void pump();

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

	let closed = false;
	let releasePromise: Promise<void> | null = null;

	return {
		release(signal?: AbortSignal): Promise<void> {
			if (releasePromise !== null) return releasePromise;
			if (closed) return Promise.resolve();
			closed = true;
			stop();
			releasePromise = (async () => {
				await inFlight?.catch(() => {
					// In-flight failures are already handled.
				});
				if (mayHoldPane && !signal?.aborted) {
					try {
						await client.paneReleaseAgent({
							paneId: deps.coords.paneId,
							source: OUTER_HERDR_SOURCE,
							agent: OUTER_HERDR_AGENT,
							seq: nextSeq(),
							...(signal !== undefined ? { signal } : {}),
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
