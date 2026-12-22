// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { DEFAULT_SETTINGS } from "../../core/defaults.js";
import { routeOutputBound } from "../../core/output-bound.js";
import { spendSumsOf } from "../../core/telemetry/pricing.js";
import { containedYolo, effectiveYoloConfinement } from "../../lib/autonomy/autonomy.js";
import type { ConfigContract } from "../config/contract.js";
import { calculatePricingCostUsd, type EffectivePricing } from "../providers/catalog.js";
import type { CapabilityFlags } from "../providers/index.js";
import { ceilChars } from "../session/context-accounting.js";
import type { ActiveRun, DispatchLifecycleStage } from "./bundle-types.js";
import type { DispatchRequest } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { DISPATCH_DRAIN_GRACE_MS } from "./drain-allowance.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import type { ResolvedTerminalReason } from "./outcome.js";
import { recordRunTimingBestEffort } from "./phase-timing.js";
import type { RouteResolutionSummary } from "./route-decision.js";
import { type RunCallUsage, unobservedRunUsageFacts } from "./run-call-usage.js";
import type { RunRegistry } from "./state.js";
import type { DispatchRequestOrigin, RunHostIdentity, RunPhaseMarks, RunResultDraft } from "./types.js";
import { buildDynamicPromptMessages } from "./worker-dynamic-prompt.js";

/** How long after a long-lived surface asks for it route history warming begins. */
export const ROUTE_HISTORY_WARM_DELAY_MS = 1_500;
/** Candidate forecasts a plan card shows per task, the route that runs included. */
export const PREVIEW_FORECAST_LIMIT = 6;
/** Candidate forecasts `context(scope="budget")` shows across every dispatchable agent. */
export const SESSION_FORECAST_LIMIT = 12;
/** The longest a budget read waits on a usage poll for a pool with no fresh reading; the poll itself runs on. */
export const ROUTE_QUOTA_POLL_WAIT_MS = 3_000;

/** Whether the operator runs contained yolo, which never waits for a person. */
export function operatorContainedYolo(
	settings: Readonly<ReturnType<ConfigContract["get"]>> | undefined | null,
): boolean {
	return containedYolo(settings?.safety.autonomy ?? "default", effectiveYoloConfinement(settings?.safety));
}

/** Whether a merge-mode task worktree must pause at the Land card instead of auto-merging onto the checkout. */
export function attendedMergeNeedsLandCard(
	apply: DispatchRequest["apply"],
	operatorAskAvailable: boolean,
	settings: Readonly<ReturnType<ConfigContract["get"]>> | undefined | null,
): boolean {
	return (apply ?? "merge") === "merge" && operatorAskAvailable && !operatorContainedYolo(settings);
}

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 1000;
/** `fleet.retry.routeCooldownMs`'s schema default (#66). */
export const DEFAULT_RESILIENCE_COOLDOWN_MS = DEFAULT_SETTINGS.fleet.retry.routeCooldownMs;
/** The grant broker expires this long before the worker's own escalation timer. */
export const GRANT_DEADLINE_MARGIN_MS = 1_000;
/** ACP event-inactivity stall window (Symphony §5.3.6 semantics); <= 0 disables. */
export const DEFAULT_ACP_STALL_TIMEOUT_MS = 300_000;
/** How often a delegated agent's question retries a screen another card holds; the merge card waits the same. */
export const PEER_QUESTION_SCREEN_RETRY_MS = 500;
const ADMISSION_INPUT_TOKEN_ESTIMATE = 4096;
export const ACP_TOOL_SIGNATURE = "acp:unobservable";
export const ACP_SPEC_FINGERPRINT = "acp:unobservable";
/**
 * An ACP delegation's route tuple names the agent id as its model, a stand-in for
 * the peer's own default. A plan pin or an exact-mode retry stamps that tuple back
 * onto the request, so a model equal to the agent id is dropped here and never asks
 * the peer for a model it does not offer; only the caller's own model survives.
 */
export function withoutDelegationStandInModel(req: DispatchRequest, agentId: string): DispatchRequest {
	if (req.model !== agentId) return req;
	const { model: _standIn, ...rest } = req;
	return rest;
}
/**
 * Where the worker process ran when no fleet placement chose a host. This is the
 * worker's own host, never the host serving the model: a run against a remote
 * connection from this machine is still a local host. Emitted on every run so a
 * receipt has one host shape, rather than carrying the block only on the paths
 * that happened to have a placement object.
 */
export const LOCAL_RUN_HOST: RunHostIdentity = { id: "local", kind: "local" };

/** v21 receipt fields; call ids are omitted, never empty, when no call telemetry reached the host (#434). */
export function runSettlementReceiptFields(
	terminal: ResolvedTerminalReason,
	usage: RunCallUsage | undefined,
): Pick<RunResultDraft, "terminalReason" | "callIds" | "spend" | "spendSums"> {
	// The receipt's spend is the call fold at settlement, the same facts run.settled records (#434).
	return {
		terminalReason: terminal.terminalReason,
		...(usage ? { callIds: [...usage.callIds] } : {}),
		spend: usage?.facts ?? unobservedRunUsageFacts(),
		spendSums: usage?.sums ?? spendSumsOf(unobservedRunUsageFacts()),
	};
}

export function sealRouteResolution(draft: RunResultDraft, resolution: RouteResolutionSummary): RunResultDraft {
	return { ...draft, routeResolution: resolution };
}
export const UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD = 1;

/**
 * Output-token figure the admission estimate prices a route against: the
 * route's own output bound (routeOutputBound), so an unset chat.maxOutputTokens
 * prices the model's cap and not one token (M6).
 */
export function admissionMaxOutputTokens(settings: EffectiveSettings, capabilities: CapabilityFlags | null): number {
	return routeOutputBound(
		{ contextWindow: capabilities?.contextWindow ?? 0, maxTokens: capabilities?.maxTokens ?? 0 },
		settings?.chat.maxOutputTokens ?? DEFAULT_SETTINGS.chat.maxOutputTokens,
	);
}

/** Unpriced and zero-rate routes pass the session cost ceiling at admission, and the ceiling stop spares them. */
export function budgetExemptRoute(pricing: EffectivePricing): boolean {
	return pricing.rates === null || Object.values(pricing.rates).every((rate) => rate === 0);
}

export function conservativeRouteAdmissionEstimateUsd(
	pricing: EffectivePricing,
	maxOutputTokens: number,
	req: DispatchRequest,
	prompt?: Pick<DispatchLifecycleStage, "systemPrompt" | "dynamicPromptMessages">,
): number {
	if (pricing.pricedBy === "free") return 0;
	if (pricing.rates === null) return UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD;
	const messages = prompt?.dynamicPromptMessages ?? buildDynamicPromptMessages(req);
	const inputTokens = Math.max(
		ADMISSION_INPUT_TOKEN_ESTIMATE,
		ceilChars(
			req.task.length +
				(prompt?.systemPrompt ?? req.systemPrompt ?? "").length +
				messages.reduce((length, message) => length + message.body.length, 0),
		) + (req.contextSeed?.provenance.mode === "fork" ? req.contextSeed.provenance.estimatedTokens : 0),
	);
	return calculatePricingCostUsd(pricing.rates, { input: inputTokens, output: Math.max(1, maxOutputTokens) });
}

export function assignmentScopeFor(req: DispatchRequest, depth: number): "single" | "fleet" {
	return depth === 0 && req.reservation === undefined && req.council === undefined && req.gate === undefined
		? "single"
		: "fleet";
}

export function rootOriginFields(req: DispatchRequest): { rootRequestOrigin?: DispatchRequestOrigin } {
	return req.rootRequestOrigin !== undefined ? { rootRequestOrigin: req.rootRequestOrigin } : {};
}

export function attemptEventIdentity(
	runId: string,
	req: Pick<DispatchRequest, "agentId" | "task">,
	lifecycle: Pick<DispatchLifecycleStage, "agentAudience" | "requestOrigin" | "connection" | "runtimeKind">,
) {
	return {
		runId,
		agentId: req.agentId,
		task: req.task,
		agentAudience: lifecycle.agentAudience,
		requestOrigin: lifecycle.requestOrigin,
		connectionId: lifecycle.connection.connection.id,
		wireModelId: lifecycle.connection.wireModelId,
		runtimeId: lifecycle.connection.runtime.id,
		runtimeKind: lifecycle.runtimeKind,
	};
}

export function fleetBoardFields(
	req: Pick<DispatchRequest, "gate" | "council" | "reroutes">,
	lifecycle: Pick<DispatchLifecycleStage, "budgetEnvelope" | "connection">,
	endpoint: { key: string; label: string; limit: number } | null,
	placement: { host: { id: string } } | null | undefined,
) {
	return {
		budget: lifecycle.budgetEnvelope,
		...(endpoint !== null ? { endpoint: { key: endpoint.key, label: endpoint.label, limit: endpoint.limit } } : {}),
		...(placement !== undefined && placement !== null ? { host: placement.host.id } : {}),
		...(req.gate !== undefined
			? {
					gate: { role: req.gate.role, cycle: req.gate.cycle, ...(req.gate.blind === true ? { blind: true as const } : {}) },
				}
			: {}),
		...(req.council !== undefined ? { council: req.council } : {}),
		...(req.reroutes !== undefined && req.reroutes.length > 0 ? { rerouteCount: req.reroutes.length } : {}),
		...(lifecycle.connection.modelCapabilities !== undefined &&
		lifecycle.connection.modelCapabilities !== null &&
		lifecycle.connection.modelCapabilities.contextWindow > 0
			? { contextWindow: lifecycle.connection.modelCapabilities.contextWindow }
			: {}),
	};
}

export function activeRunEventIdentity(run: ActiveRun, runId = run.runId) {
	return {
		runId,
		agentId: run.agentId,
		task: run.task,
		...(run.agentAudience !== undefined ? { agentAudience: run.agentAudience } : {}),
		...(run.requestOrigin !== undefined ? { requestOrigin: run.requestOrigin } : {}),
		connectionId: run.connectionId,
		wireModelId: run.wireModelId,
		runtimeId: run.runtimeId,
		runtimeKind: run.runtimeKind,
	};
}

export function runProvenanceFields<S extends object>(
	req: Pick<DispatchRequest, "contextSeed" | "gate" | "council" | "plan">,
	lifecycle: Pick<DispatchLifecycleStage, "pipeline" | "briefing" | "personaOverride" | "decisionRefs">,
	steering?: ReadonlyArray<S>,
) {
	return {
		...(lifecycle.pipeline ? { pipeline: lifecycle.pipeline } : {}),
		...(lifecycle.briefing ? { briefing: lifecycle.briefing } : {}),
		...(req.contextSeed ? { workerContext: structuredClone(req.contextSeed.provenance) } : {}),
		...(steering !== undefined && steering.length > 0 ? { steering: steering.map((entry) => ({ ...entry })) } : {}),
		...(req.gate !== undefined ? { gate: req.gate } : {}),
		...(req.council !== undefined ? { council: req.council } : {}),
		...(req.plan !== undefined ? { plan: req.plan } : {}),
		...(lifecycle.personaOverride ? { personaOverride: lifecycle.personaOverride } : {}),
		...(lifecycle.decisionRefs ? { decisionRefs: lifecycle.decisionRefs } : {}),
	};
}

export function recordFinalRunTimingAndDrops(
	runId: string,
	eventPump: { droppedEvents: () => number },
	timing: RunPhaseMarks,
	runRegistryRef: Pick<RunRegistry, "update">,
): string {
	if (eventPump.droppedEvents() > 0) {
		reportDispatchDiagnostic(
			`run ${runId}`,
			new Error(`${eventPump.droppedEvents()} event(s) dropped from the bounded consumer tee`),
		);
	}
	const endedAt = new Date().toISOString();
	timing.endedAt = endedAt;
	recordRunTimingBestEffort(
		() => runRegistryRef.update(runId, { timing: { ...timing } }),
		(error) => reportDispatchDiagnostic(`record final timing for run ${runId}`, error),
	);
	return endedAt;
}

/** The move a start event names: only one that actually left the route it came from. */
export function routeMoveFields(
	req: DispatchRequest,
	connectionId: string,
	wireModelId: string,
): { routeMove?: NonNullable<DispatchRequest["routeMove"]> } {
	const move = req.routeMove;
	if (move === undefined || (move.fromConnectionId === connectionId && move.fromModelId === wireModelId)) return {};
	return { routeMove: move };
}

/**
 * How many finalized runs keep their observed write targets in memory. The
 * write boundary reads a run's record while closing the window it ran in, which
 * is the same wave, so a few hundred runs of headroom is far more than the
 * lookup ever reaches back for.
 */
export const RUN_WRITE_TARGET_HISTORY = 512;

export async function awaitEventDrain(drained: Promise<void>, graceMs = DISPATCH_DRAIN_GRACE_MS): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const grace = new Promise<false>((resolve) => {
		// The timer must hold the event loop: it bounds the drain wait, and
		// the finally below clears it.
		timer = setTimeout(() => resolve(false), graceMs);
	});
	try {
		return await Promise.race([drained.then(() => true), grace]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Every alternate route a retry tried refused it at admission. The retry never
 * ran, which is a failed recovery, not a policy decision, so it settles in
 * these words rather than as a denial.
 */
export class RetryRoutesRefusedError extends Error {}

/** One refused alternate in words: a down connection says so, anything else keeps admission's reason. */
export function routeRefusalWords(connectionId: string, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const reason = message
		.replace(/^dispatch: /u, "")
		.replace(/^admission denied: /u, "")
		.replace(/^connection '[^']*' unavailable: /u, "");
	return /^health down\b/u.test(reason) ? `${connectionId} is down` : `${connectionId} could not take it (${reason})`;
}
