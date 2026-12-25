// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ExtensionObservationV2, ExtensionUsage } from "@pancode/sdk/extension";
import type { Fact } from "../core/telemetry/fact.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import { sumFacts } from "../core/telemetry/pricing.js";
import { callSettlementFromMessage } from "../domains/telemetry/call-facts.js";
import { endedOnCancelledInterview } from "../session-control/chat-loop/messages.js";
import type { TurnPhase } from "../session-control/turn-state.js";

/**
 * Bus facts api 2 extensions may observe, as observations. Only metadata is
 * mapped: tool names, outcomes, run identity and usage. Nothing here carries
 * a prompt, arguments, results or assistant text, so the per-extension access
 * filter has nothing to strip from these.
 */
export function subscribeExtensionObservations(
	bus: Pick<TelemetryHub, "subscribe">,
	observe: (observation: ExtensionObservationV2) => void,
): () => void {
	const send = (observation: ExtensionObservationV2): void => {
		try {
			observe(observation);
		} catch {
			// Observation is passive; a failed delivery changes nothing on the bus.
		}
	};
	const unsubscribers = [
		bus.subscribe("approval.requested", (p) => send({ event: "permission_requested", tool: p.tool })),
		bus.subscribe("approval.resolved", (p) =>
			send({ event: "permission_resolved", tool: p.tool ?? "", decision: p.status === "granted" ? "allowed" : "denied" }),
		),
		bus.subscribe("safety.blocked", (p) => send({ event: "safety_blocked", tool: p.tool })),
		bus.subscribe("run.started", (p) => send({ event: "dispatch_started", runId: p.runId, agentId: p.agentId })),
		bus.subscribe("run.completed", (p) => {
			const { usage: tokens, pricing } = p.spend;
			const usage: ExtensionUsage = {
				inputTokens: sumFacts([tokens.input]),
				outputTokens: sumFacts([tokens.output]),
				cacheReadTokens: sumFacts([tokens.cacheRead]),
				cacheWriteTokens: sumFacts([tokens.cacheWrite]),
				costUsd: pricing.pricedBy === "none" ? null : sumFacts([pricing.usd]),
				model: p.wireModelId,
				connection: p.connectionId,
			};
			send({ event: "dispatch_completed", runId: p.runId, agentId: p.agentId, durationMs: p.durationMs, usage });
		}),
		bus.subscribe("run.failed", (p) =>
			send({ event: "dispatch_failed", runId: p.runId, agentId: p.agentId, reason: String(p.reason) }),
		),
		bus.subscribe("compaction.ended", (p) =>
			send({
				event: "compaction_end",
				trigger:
					p.trigger === "auto" || p.trigger === "force" || p.trigger === "overflow" || p.trigger === "step"
						? p.trigger
						: "unknown",
				outcome:
					p.outcome === "completed" || p.outcome === "unchanged"
						? "ok"
						: p.outcome === "failed" || p.outcome === "cancelled"
							? "failed"
							: "unknown",
			}),
		),
		bus.subscribe("budget.alerted", (p) => send({ event: "budget_alert", costUsd: p.currentUsd })),
	];
	return () => {
		for (const unsubscribe of unsubscribers) unsubscribe();
	};
}

/** What the turn out has reported so far: the usage of every call it made, a failed attempt's too, and how it stands. */
interface OpenTurn {
	readonly input: Fact<number>[];
	readonly output: Fact<number>[];
	readonly cacheRead: Fact<number>[];
	readonly cacheWrite: Fact<number>[];
	modelId: string;
	outcome: "completed" | "aborted" | "error";
}

/** No run ended yet: a turn that ends here was refused or stopped before one did. */
const openTurn = (): OpenTurn => ({
	input: [],
	output: [],
	cacheRead: [],
	cacheWrite: [],
	modelId: "",
	outcome: "aborted",
});

/**
 * Tool and turn facts from the surface that runs the turns, the same for the terminal, a headless run and ACP. A turn
 * id is the turn's position in this session.
 *
 * An extension must never hear a second `turn_end` for one `turn_start`, nor a `turn_start` whose end never comes. A
 * run's `agent_end` therefore ends nothing here: a retry, a compaction or a request the harness adds may follow it.
 *
 * | turn out | `turnStart`              | `agent_start` | other `chatEvent` | `turnOver`    |
 * | -------- | ------------------------ | ------------- | ----------------- | ------------- |
 * | none     | sends start              | sends start   | refused           | refused       |
 * | one      | sends its end, the start | folds in      | folds in          | sends its end |
 */
export function createTurnObservations(
	observe: (observation: ExtensionObservationV2) => void,
	connectionId: () => string,
): {
	/** The access filter strips `text` for an extension that did not declare `prompt`; a run no prompt started has none. */
	turnStart(text?: string): void;
	toolStart(toolCallId: string): void;
	toolEnd(toolName: string, toolCallId: string, isError: boolean): void;
	/** Every chat event. Only roles, model ids, stop reasons and usage are read; message content never leaves here. */
	chatEvent(event: unknown): void;
	/** Another prompt reached the prompt gate, so nothing can follow the turn out any more. */
	turnOver(): void;
	/**
	 * A retry waits inside `streaming` and stays in its turn, while the `waiting` countdown leads to a prompt of its own,
	 * so the turn out is over when that countdown begins, as it is at `idle`.
	 */
	turnPhase(next: Pick<TurnPhase, "kind">): void;
} {
	const started = new Map<string, number>();
	let turn = 0;
	let open: OpenTurn | null = null;
	const send = (observation: ExtensionObservationV2): void => {
		try {
			observe(observation);
		} catch {
			// Passive delivery; the turn goes on.
		}
	};
	const turnOver = (): void => {
		if (open === null) return;
		const { modelId, outcome, ...usage } = open;
		open = null;
		turn += 1;
		send({
			event: "turn_end",
			turnId: `turn-${turn}`,
			outcome,
			usage: {
				inputTokens: sumFacts(usage.input),
				outputTokens: sumFacts(usage.output),
				cacheReadTokens: sumFacts(usage.cacheRead),
				cacheWriteTokens: sumFacts(usage.cacheWrite),
				costUsd: null,
				model: modelId,
				connection: connectionId(),
			},
		});
	};
	const turnStart = (text?: string): void => {
		turnOver();
		open = openTurn();
		send({ event: "turn_start", turnId: `turn-${turn + 1}`, ...(text !== undefined ? { text } : {}) });
	};
	return {
		turnStart,
		turnOver,
		turnPhase({ kind }) {
			if (kind === "idle" || kind === "waiting") turnOver();
		},
		chatEvent(raw) {
			const event = raw as {
				type?: unknown;
				status?: { phase?: unknown };
				message?: { role?: unknown; usage?: Record<string, unknown> };
				messages?: ReadonlyArray<{ role?: unknown; model?: unknown; stopReason?: unknown }>;
			};
			// The repair of a schema answer and a handoff recovery run with no prompt of their own.
			if (event.type === "agent_start" && open === null) turnStart();
			if (open === null) return;
			// A stop during a retry wait leaves no reply of its own.
			if (event.type === "retry_status" && event.status?.phase === "cancelled") open.outcome = "aborted";
			if (event.type === "agent_end" && event.messages) {
				// Read from the run's own list: the empty reply a stop leaves is never sent as a `message_end`.
				const { model, stopReason = "aborted" } = event.messages.filter((m) => m.role === "assistant").at(-1) ?? {};
				if (typeof model === "string") open.modelId = model;
				if (stopReason === "error") open.outcome = "error";
				else open.outcome = stopReason === "aborted" || endedOnCancelledInterview(event.messages) ? "aborted" : "completed";
			}
			if (event.type !== "message_end" || event.message?.role !== "assistant") return;
			// Each reply reads its usage as its call.settled does; a reply that never reached a provider adds nothing.
			const reported = callSettlementFromMessage(event.message, "none").usage;
			if (reported) {
				open.input.push(reported.input);
				open.output.push(reported.output);
				open.cacheRead.push(reported.cacheRead);
				open.cacheWrite.push(reported.cacheWrite);
			}
		},
		toolStart(toolCallId) {
			started.set(toolCallId, performance.now());
		},
		toolEnd(toolName, toolCallId, isError) {
			const at = started.get(toolCallId);
			started.delete(toolCallId);
			send({
				event: "tool_end",
				turnId: `turn-${turn + 1}`,
				tool: toolName,
				outcome: isError ? "error" : "ok",
				durationMs: at === undefined ? 0 : Math.round(performance.now() - at),
			});
		},
	};
}

/** Tool facts read from a chat event stream, for session hosts without the terminal's projection (headless `run`, ACP). */
export function observeChatTools(raw: unknown, turns: ReturnType<typeof createTurnObservations>): void {
	const event = raw as { type?: unknown; toolCallId?: unknown; toolName?: unknown; isError?: unknown; notRun?: unknown };
	if (typeof event.toolCallId !== "string") return;
	if (event.type === "tool_execution_start") turns.toolStart(event.toolCallId);
	// A call the output limit cut off never ran and is no error, as the terminal's projection reads it (bt-39 a).
	else if (event.type === "tool_execution_end")
		turns.toolEnd(
			typeof event.toolName === "string" ? event.toolName : "",
			event.toolCallId,
			event.isError === true && event.notRun === undefined,
		);
}
