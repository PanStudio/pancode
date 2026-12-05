// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The dispatch-to-pane-host bridge.
 *
 * Two responsibilities, both projections of state the session already owns:
 *
 * - **Failure transcript notices.** A failed dispatch leaves a persistent
 *   transcript notice in the TUI (F09); managed panes emit no toasts or sounds.
 *
 * - **Self-report (SA-3).** PanCode's own hosting pane carries the interactive
 *   status machine's phase as a semantic agent state, on a trailing-edge
 *   throttle: an operator turn passes through several phases inside one window,
 *   of which only the last is worth a wire call.
 *
 * The bridge does not open panes. The operator opens the shared watch pane
 * (`watch-pane.ts`) to inspect runs already shown by the native fleet
 * surfaces. Pane ownership policy lives in `pane-policy.ts`.
 */

import { selfStateFor } from "../core/agent-self-state.js";
import { GLYPH } from "../core/glyphs.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { DispatchRunIdentity } from "../core/telemetry/live-events.js";
import { NEVER_STARTED_WORDS, plainOutcomeLabel, workerFailureHeadline } from "../domains/dispatch/failure-headline.js";
import type { MuxContract } from "../domains/panes/index.js";

/** Trailing-edge window for the self-report; matches `WAIT_POLL_MS`. */
const MUX_BRIDGE_THROTTLE_MS = 250;
const FAILURE_NOTICE_HOLD_MS = 400;

/** Terminal outcomes that read as failure for the failure transcript notice. */
type BridgeRunOutcome = "succeeded" | "failed" | "canceled" | "timed_out";

export interface MuxBridgeDeps {
	bus: TelemetryHub;
	mux: MuxContract;
	/** Persistent transcript notice in the TUI on failed worker runs. */
	notice?: (level: "error", text: string) => void;
	throttleMs?: number;
	setTimeoutFn?: typeof setTimeout;
	clearTimeoutFn?: typeof clearTimeout;
}

export interface MuxBridge {
	/** Settle every in-flight self-report. Tests await it. */
	flush(): Promise<void>;
	dispose(): void;
}

function isFailure(outcome: BridgeRunOutcome): boolean {
	return outcome === "failed" || outcome === "timed_out";
}

/**
 * PanCode's seven-member run outcome taxonomy narrowed to the four states the
 * failure notice distinguishes. `stalled`, `denied_by_policy`, `spawn_failed`,
 * and the synthetic `retry_denied` all read as failure, which is the safe
 * direction: an unrecognized terminal state must not silently skip the notice.
 */
function terminalOutcome(outcome: string): BridgeRunOutcome {
	if (outcome === "succeeded") return "succeeded";
	if (outcome === "canceled") return "canceled";
	if (outcome === "timed_out") return "timed_out";
	return "failed";
}

export function createMuxBridge(deps: MuxBridgeDeps): MuxBridge {
	const throttleMs = deps.throttleMs ?? MUX_BRIDGE_THROTTLE_MS;
	const setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
	const clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;

	const originOfRun = new Map<string, DispatchRunIdentity["requestOrigin"]>();
	const retrying = new Set<string>();
	const heldFailures = new Map<string, ReturnType<typeof setTimeout>>();
	let disposed = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	/** Serializes self-report wire calls. */
	let draining: Promise<void> = Promise.resolve();
	/** Pending self-report state, or null when nothing changed since the last flush. */
	let pendingSelf: "working" | "blocked" | "idle" | null = null;
	/** The last state actually reported, so a repeated phase costs no wire call. */
	let reportedSelf: "working" | "blocked" | "idle" | null = null;

	const schedule = (): void => {
		if (disposed || timer !== null) return;
		timer = setTimeoutFn(() => {
			timer = null;
			void drainSelf();
		}, throttleMs);
		timer.unref?.();
	};

	const drainSelf = (): Promise<void> => {
		draining = draining.then(async () => {
			if (disposed) return;
			const self = pendingSelf;
			pendingSelf = null;
			if (self !== null && self !== reportedSelf) {
				reportedSelf = self;
				await deps.mux.reportSelf({ state: self }).catch(() => false);
			}
		});
		return draining;
	};

	/**
	 * One failure, one notice (F09). An operator-started run reports through its
	 * own command, and an attempt with a retry coming is not yet a failure. A retry
	 * is stamped internal, so its origin is read from the run that started the chain.
	 * The retry's schedule can land just after the attempt's terminal event, hence the hold.
	 */
	const noticeFailure = (
		identity: DispatchRunIdentity & { lineage?: { rootRunId: string } },
		outcome: BridgeRunOutcome,
		rawDetail: string | null | undefined,
	): void => {
		const origin = originOfRun.get(identity.lineage?.rootRunId ?? identity.runId) ?? identity.requestOrigin;
		if (deps.notice === undefined || origin === "user" || retrying.delete(identity.runId)) return;
		const why = workerFailureHeadline(rawDetail);
		// A member released because its council stopped first adds nothing: the council's own notice names the cause.
		if (identity.council !== undefined && why === NEVER_STARTED_WORDS) return;
		// A council member goes by the roster label the operator watched it under, as its card and row do.
		const who = identity.council === undefined ? identity.agentId : `council member ${identity.council.label}`;
		const text = `${who} ${plainOutcomeLabel(outcome)}${why === null ? "" : `: ${why}`} ${GLYPH.sep} /view dispatch:${identity.runId}`;
		const hold = setTimeoutFn(() => {
			heldFailures.delete(identity.runId);
			if (!disposed) deps.notice?.("error", text);
		}, FAILURE_NOTICE_HOLD_MS);
		hold.unref?.();
		heldFailures.set(identity.runId, hold);
	};

	const onTerminal = (
		identity: DispatchRunIdentity,
		rawOutcome: string,
		fields: { detail?: string | null | undefined },
	): void => {
		const outcome = terminalOutcome(rawOutcome);
		if (isFailure(outcome)) noticeFailure(identity, outcome, fields.detail);
	};

	const unsubscribers = [
		deps.bus.subscribe("run.enqueued", (payload) => {
			originOfRun.set(payload.runId, payload.requestOrigin);
		}),
		deps.bus.subscribe("run.progressed", (payload) => {
			if ((payload.event as { type?: unknown } | null)?.type !== "retry_scheduled") return;
			const held = heldFailures.get(payload.runId);
			if (held === undefined) {
				retrying.add(payload.runId);
				return;
			}
			clearTimeoutFn(held);
			heldFailures.delete(payload.runId);
		}),
		deps.bus.subscribe("run.completed", (payload) => {
			onTerminal(payload, payload.outcome, { detail: payload.outcomeDetail });
		}),
		deps.bus.subscribe("run.failed", (payload) => {
			onTerminal(payload, payload.reason, { detail: payload.outcomeDetail });
		}),
		// SA-3. The interactive status machine is the one surface that already
		// knows when a turn starts, when it ends, and when a tool call is parked
		// on an approval, so the self-report rides its transitions rather than
		// growing a second turn-lifecycle listener.
		deps.bus.subscribe("agent.status_changed", (payload) => {
			const state = selfStateFor(payload.phase, payload.metadata?.toolName);
			if (state === reportedSelf && pendingSelf === null) return;
			pendingSelf = state;
			schedule();
		}),
	];

	// A session that has not taken a turn yet has had no status transition, so
	// without this the pane host shows an anonymous terminal until the first
	// prompt, and the workspace launcher finds a running PanCode by this report.
	pendingSelf = "idle";
	schedule();

	return {
		flush(): Promise<void> {
			if (timer !== null) {
				clearTimeoutFn(timer);
				timer = null;
			}
			return drainSelf();
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			if (timer !== null) clearTimeoutFn(timer);
			timer = null;
			for (const held of heldFailures.values()) clearTimeoutFn(held);
			heldFailures.clear();
			for (const unsubscribe of unsubscribers) unsubscribe();
		},
	};
}

// Re-exported so the panes composition root (src/entry/with-panes.ts) reaches
// the peer inbox through this module's existing seam.
export { createPeerInbox } from "./peer-inbox.js";
