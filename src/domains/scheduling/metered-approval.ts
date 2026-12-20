// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Per-scheduling-bundle metered connection approval guard (#90).
 *
 * Enforces `safety.meteredCalls` (`ask` | `allow` | `deny`) on resolved
 * destinations before model inference or worker spawn. Cards are serialized
 * across connections and singleflight-coalesced per connection cohort.
 */

import type { PancodeSettings } from "../../core/config.js";
import type { MeteredCallPolicy } from "../../core/defaults.js";
import { resolveFundingBinding } from "../../core/funding-config.js";
import { sha256Hex } from "../../core/hash.js";
import { renderRatesPerMillion, renderUsdLimit, renderUsdSpend } from "../../core/telemetry/render.js";
import type { AskUserHandler, AskUserQuestion, AskUserResult } from "../../tools/ask-user.js";
import {
	type ConnectionDescriptor,
	connectionFundingEvidence,
	type EffectivePricing,
	getRuntimeRegistry,
	type RuntimeDescriptor,
	resolveEffectivePricing,
} from "../providers/index.js";
import type { SessionSpend, TelemetryContract } from "../telemetry/contract.js";
import { describePricedSpend } from "../telemetry/index.js";
import { isMeteredCall, type MeteredCallRoute, type RouteCostFunding, sanitizeBudgetBreakdown } from "./budget.js";

export type MeteredDenialReason = "operator denied" | "approval unavailable" | "approval timed out" | "policy deny";

export type MeteredRuntimeSummary = Pick<RuntimeDescriptor, "id" | "tier" | "auth" | "reportsCallCost">;

export interface MeteredTarget {
	connectionId: string;
	runtimeId: string;
	wireModelId: string;
	/** Caller label shown in the approval card and denial diagnostic. */
	origin: string;
	interaction: "foreground" | "background";
	/** Owner session id when known; a foreign or parked owner cannot use the current session's grant. */
	sessionId?: string | null | undefined;
	signal?: AbortSignal | undefined;
	/** Resolved connection descriptor when outside the live settings snapshot. */
	connection?: ConnectionDescriptor | undefined;
	/** Resolved runtime descriptor when outside the live registry or settings snapshot. */
	runtime?: MeteredRuntimeSummary | undefined;
	/** Resolved pricing when the caller already computed it for this attempt. */
	pricing?: EffectivePricing | undefined;
}

export class MeteredConnectionApprovalError extends Error {
	override readonly name = "MeteredConnectionApprovalError";
	constructor(
		readonly target: Pick<MeteredTarget, "connectionId" | "runtimeId" | "wireModelId" | "origin">,
		readonly reason: MeteredDenialReason,
	) {
		super(
			`Metered call denied: ${target.connectionId}/${target.wireModelId} (${target.runtimeId}, ${target.origin}): ${reason}. Choose a non-metered route, approve interactively, or set safety.meteredCalls: allow in user settings for unattended use.`,
		);
	}
}

export interface ResolvedRouteFacts extends MeteredCallRoute {
	connection: ConnectionDescriptor;
	/** Opaque fingerprint of runtime, endpoint, pricing and funding resolution; never shown in UI. */
	connectionIdentity: string;
	metered: boolean;
	budgetRoute: RouteCostFunding;
}

export interface MeteredApprovalReceipt {
	generation: number;
	ownerSessionId: string | null;
	connectionId: string;
	connectionIdentity: string;
	metered: boolean;
}

export interface MeteredOperatorAsk {
	available(): boolean;
	ask: AskUserHandler;
}

export interface MeteredApprovalGuardOptions {
	getSettings: () => Readonly<PancodeSettings>;
	getTelemetry: () => TelemetryContract | undefined;
	getSessionId: () => string | null;
	operatorAsk?: MeteredOperatorAsk | undefined;
	isUnattended: () => boolean;
	/** Card deadline in ms (default 300_000 ms). */
	cardDeadlineMs?: number;
	/** Retry delay in ms when another overlay temporarily owns the screen (default 250 ms). */
	busyRetryMs?: number;
	/** Maximum busy-overlay retries per card (default 20). */
	maxBusyRetries?: number;
}

export interface MeteredApprovalGuard {
	admit(target: MeteredTarget): Promise<MeteredApprovalReceipt>;
	/** Re-verify signal, session generation, target identity and policy after a post-approval wait (e.g. ceiling wait). */
	reverifyAfterWait(target: MeteredTarget, receipt: MeteredApprovalReceipt): void;
	/** Invalidate all grants and abort outstanding cards (session switch/park/end, policy change). */
	invalidateAll(reason?: MeteredDenialReason): void;
	/** Invalidate one connection's grant and abort its pending cohort when its identity changed. */
	invalidateConnection(connectionId: string, reason?: MeteredDenialReason): void;
	/** React to a settings change (policy change or connection runtime/endpoint/billing replacement). */
	onSettingsChanged(previous: Readonly<PancodeSettings> | undefined, next: Readonly<PancodeSettings>): void;
	/** Stop the guard and abort every pending card/waiter. */
	stop(): void;
}

const OPTION_ALLOW_ONCE = "Allow once";
const OPTION_ALLOW_SESSION = "Allow for this session";
const OPTION_DENY = "Deny";
const DEFAULT_CARD_DEADLINE_MS = 300_000;
const DEFAULT_BUSY_RETRY_MS = 250;
const DEFAULT_MAX_BUSY_RETRIES = 20;
const NOTHING_SPENT: SessionSpend = { usd: 0, estimated: false, unpriced: false, ref: null };

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional terminal/control stripping
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character stripping
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]+/gu;
const BIDI_CONTROL_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function sanitizePromptField(value: string): string {
	return value
		.replace(ANSI_ESCAPE_RE, "")
		.replace(BIDI_CONTROL_RE, "")
		.replace(CONTROL_CHAR_RE, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

function abortError(signal: AbortSignal): unknown {
	return signal.reason ?? new Error("Metered call admission aborted");
}

function resolveConnectionFunding(
	current: Readonly<PancodeSettings>,
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor | null,
) {
	const defs = current.funding;
	const binding = connection.funding;
	const pool = binding !== undefined && Object.hasOwn(defs, binding.pool) ? defs[binding.pool] : undefined;
	const observation =
		pool?.scheme === "detected" ? connectionFundingEvidence(connection, runtime).observation : undefined;
	return resolveFundingBinding(defs, binding, observation);
}

/** Opaque digest of a connection's runtime, endpoint, auth and billing facts; never exposes secrets or auth headers. */
function connectionBillingIdentity(
	current: Readonly<PancodeSettings>,
	connection: ConnectionDescriptor,
	runtime?: MeteredRuntimeSummary | null,
): string {
	const registryRuntime = getRuntimeRegistry().get(connection.runtime);
	const effectiveRuntime = runtime ?? registryRuntime;
	const funding = resolveConnectionFunding(current, connection, registryRuntime);
	const fundingSummary =
		funding.status === "unknown"
			? { status: "unknown", reason: funding.reason }
			: {
					status: funding.status,
					poolId: funding.poolId,
					scheme: funding.pool.scheme,
					fee: funding.pool.fee ?? null,
					local: funding.pool.local !== undefined,
					signal: funding.status === "detected" ? funding.detection.signal : null,
					loginStamp: funding.status === "detected" ? funding.detection.loginStamp : null,
				};
	return sha256Hex(
		JSON.stringify({
			id: connection.id,
			runtime: effectiveRuntime?.id ?? connection.runtime,
			tier: effectiveRuntime?.tier ?? null,
			auth: effectiveRuntime?.auth ?? null,
			apiKeyEnvVar: connection.auth?.apiKeyEnvVar ?? null,
			apiKeyRef: connection.auth?.apiKeyRef ?? null,
			oauthProfile: connection.auth?.oauthProfile ?? null,
			authHeadersDigest: connection.auth?.headers
				? sha256Hex(JSON.stringify(Object.entries(connection.auth.headers).sort(([a], [b]) => a.localeCompare(b))))
				: null,
			reportsCallCost: effectiveRuntime?.reportsCallCost === true,
			url: connection.url ?? null,
			pricing: connection.pricing ?? null,
			funding: fundingSummary,
		}),
	);
}

/**
 * Resolve unified route facts for both budget and metered-consent admission (#90).
 * Rejects stale or missing configured targets rather than silently classifying them free.
 */
export function resolveMeteredRouteFacts(
	current: Readonly<PancodeSettings>,
	target: Pick<MeteredTarget, "connectionId" | "runtimeId" | "wireModelId" | "connection" | "runtime" | "pricing">,
): ResolvedRouteFacts {
	const configured = current.connections.find((entry) => entry.id === target.connectionId);
	const connection = configured ?? target.connection;
	if (!connection) {
		throw new Error(`Metered call target references unknown or stale connection '${target.connectionId}'.`);
	}
	if (configured && target.connection && configured.runtime !== target.connection.runtime) {
		throw new Error(
			`Connection '${target.connectionId}' runtime changed from '${target.connection.runtime}' to '${configured.runtime}' before admission.`,
		);
	}
	const registryRuntime = getRuntimeRegistry().get(connection.runtime);
	const runtime: MeteredRuntimeSummary | null =
		registryRuntime ??
		(target.runtime?.id === connection.runtime ? target.runtime : null) ??
		getRuntimeRegistry().get(target.runtimeId) ??
		target.runtime ??
		null;
	if (!runtime) {
		throw new Error(
			`Metered call target '${target.connectionId}/${target.wireModelId}' references unknown runtime '${connection.runtime}'.`,
		);
	}
	if (target.runtimeId && runtime.id !== target.runtimeId && connection.runtime !== target.runtimeId) {
		throw new Error(
			`Connection '${target.connectionId}' runtime '${runtime.id}' no longer matches target runtime '${target.runtimeId}'.`,
		);
	}
	const funding = resolveConnectionFunding(current, connection, registryRuntime);
	const pricing =
		configured !== undefined
			? resolveEffectivePricing(configured, runtime, target.wireModelId)
			: (target.pricing ?? resolveEffectivePricing(connection, runtime, target.wireModelId));
	const budgetRoute: RouteCostFunding = {
		runtime,
		funding,
		...(pricing.pricedBy !== "none" ? { pricedBy: pricing.pricedBy } : {}),
		...(runtime.reportsCallCost === true ? { reportsCallCost: true as const } : {}),
	};
	const route: MeteredCallRoute = {
		...budgetRoute,
		runtime,
		wireModelId: target.wireModelId,
		pricing,
	};
	return {
		...route,
		connection,
		connectionIdentity: connectionBillingIdentity(current, connection, runtime),
		metered: isMeteredCall(route),
		budgetRoute,
	};
}

/**
 * Resolve route funding for budget-only callers that carry a connection id but no model target
 * (for example `run.enqueued` or legacy destination-less `admitPaidRequest`).
 */
export function resolveBudgetRouteForConnection(
	current: Readonly<PancodeSettings>,
	connectionId: string | null | undefined,
): RouteCostFunding | undefined {
	if (!connectionId) return undefined;
	const connection = current.connections.find((entry) => entry.id === connectionId);
	if (!connection) return undefined;
	const runtime = getRuntimeRegistry().get(connection.runtime);
	const funding = resolveConnectionFunding(current, connection, runtime);
	const free =
		connection.pricing === "free" ||
		(connection.pricing !== undefined && Object.values(connection.pricing).every((rate) => (rate ?? 0) === 0));
	const priced = connection.pricing !== undefined && !free;
	return {
		runtime: runtime ?? connection.runtime,
		funding,
		...(free ? { pricedBy: "free" as const } : priced ? { pricedBy: "connection-rates" as const } : {}),
		...(runtime?.reportsCallCost === true ? { reportsCallCost: true as const } : {}),
	};
}

/**
 * Standalone metered check for hosts without a scheduling bundle (e.g. standalone CLI extension commands).
 * Uses the same predicate and user policy with no prompter: `ask` denies as `approval unavailable`.
 */
export function assertStandaloneMeteredCallPolicy(current: Readonly<PancodeSettings>, target: MeteredTarget): void {
	if (target.signal?.aborted) throw abortError(target.signal);
	const facts = resolveMeteredRouteFacts(current, target);
	if (!facts.metered) return;
	const policy = current.safety.meteredCalls;
	if (policy === "allow") return;
	if (policy === "deny") throw new MeteredConnectionApprovalError(target, "policy deny");
	throw new MeteredConnectionApprovalError(target, "approval unavailable");
}

function formatPricingLine(facts: ResolvedRouteFacts): string {
	const { pricing, runtime } = facts;
	if (pricing.pricedBy === "connection-rates" && pricing.rates) {
		const rates = renderRatesPerMillion(pricing.rates);
		const cacheOnly =
			pricing.rates.input === 0 &&
			pricing.rates.output === 0 &&
			((pricing.rates.cacheRead ?? 0) > 0 || (pricing.rates.cacheWrite ?? 0) > 0);
		return `Pricing: connection-rates ${rates} per million${cacheOnly ? " (cache rates apply)" : ""}.`;
	}
	if (pricing.pricedBy === "catalog" && pricing.rates) {
		return `Pricing: catalog estimate ${renderRatesPerMillion(pricing.rates)} per million.`;
	}
	if (runtime.reportsCallCost === true) {
		return "Pricing: provider-reported.";
	}
	return "Pricing: unknown; this call may be billed.";
}

function buildMeteredApprovalQuestion(
	target: MeteredTarget,
	facts: ResolvedRouteFacts,
	spend: SessionSpend,
	ceilingUsd: number,
	breakdown: readonly string[],
): AskUserQuestion {
	const connectionId = sanitizePromptField(target.connectionId);
	const runtimeId = sanitizePromptField(facts.runtime.id);
	const wireModelId = sanitizePromptField(target.wireModelId);
	const origin = sanitizePromptField(target.origin).replace(/\.+$/u, "");
	const spendText = renderUsdSpend(spend.usd, { estimated: spend.estimated, unpriced: spend.unpriced });
	const ceilingText = ceilingUsd > 0 ? renderUsdLimit(ceilingUsd) : "no ceiling";
	const onceScope = origin.startsWith("dispatch worker") ? "worker attempt, which may make several calls" : "request";
	const lines = [
		`Allow metered use of ${connectionId} (${runtimeId}) / ${wireModelId}?`,
		`Caller: ${origin}.`,
		formatPricingLine(facts),
		`Session priced spend: ${spendText} of ${ceilingText} (safety.limits.sessionCostUsd).`,
		...(spend.usd > 0 ? breakdown : []),
		`Allow once covers this ${onceScope}. Session approval covers this connection only.`,
	];
	return {
		header: "Metered connection",
		question: lines.join("\n"),
		options: [{ label: OPTION_ALLOW_ONCE }, { label: OPTION_ALLOW_SESSION }, { label: OPTION_DENY }],
		defaultOption: 2,
		fixedChoices: true,
		operator_only: true,
	};
}

type CardDecision = { kind: "allow-once" } | { kind: "allow-session" } | { kind: "deny"; reason: MeteredDenialReason };

function parseCardDecision(result: AskUserResult): CardDecision {
	if (result.timedOut !== undefined) return { kind: "deny", reason: "approval timed out" };
	if (result.noOperator === true || result.unavailable === true) {
		return { kind: "deny", reason: "approval unavailable" };
	}
	if (result.cancelled === true || result.unscripted === true) {
		return { kind: "deny", reason: "operator denied" };
	}
	if (!Array.isArray(result.answers) || result.answers.length !== 1) {
		return { kind: "deny", reason: "operator denied" };
	}
	const answer = result.answers[0];
	if (!answer || typeof answer !== "object") return { kind: "deny", reason: "operator denied" };
	if (answer.auto === true) return { kind: "deny", reason: "approval timed out" };
	if (answer.scripted !== undefined) return { kind: "deny", reason: "approval unavailable" };
	if (typeof answer.value === "string" && answer.value.length > 0) {
		return { kind: "deny", reason: "operator denied" };
	}
	if (answer.options !== undefined) {
		if (!Array.isArray(answer.options) || answer.options.length !== 1) {
			return { kind: "deny", reason: "operator denied" };
		}
		if (typeof answer.answer === "string" && answer.answer.length > 0 && answer.answer !== answer.options[0]) {
			return { kind: "deny", reason: "operator denied" };
		}
	}
	const picked = answer.options?.[0] ?? answer.answer;
	if (picked === OPTION_ALLOW_ONCE) return { kind: "allow-once" };
	if (picked === OPTION_ALLOW_SESSION) return { kind: "allow-session" };
	return { kind: "deny", reason: "operator denied" };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const done = (): void => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		timer.unref?.();
		signal.addEventListener("abort", done, { once: true });
	});
}

interface SessionGrant {
	sessionId: string | null;
	generation: number;
	connectionIdentity: string;
}

interface CohortWaiter {
	target: MeteredTarget;
	facts: ResolvedRouteFacts;
	generation: number;
	ownerSessionId: string | null;
	cancelled: boolean;
	settled: boolean;
	resolve: (receipt: MeteredApprovalReceipt) => void;
	reject: (error: unknown) => void;
	cleanupAbort: () => void;
}

interface ConnectionCohort {
	connectionId: string;
	waiters: CohortWaiter[];
	running: boolean;
	activeCardAbort: AbortController | null;
	activeLeader: CohortWaiter | null;
}

interface GuardRuntimeState {
	readonly options: MeteredApprovalGuardOptions;
	readonly cardDeadlineMs: number;
	readonly busyRetryMs: number;
	readonly maxBusyRetries: number;
	generation: number;
	stopped: boolean;
	boundSessionId: string | null;
	sawSessionId: boolean;
	readonly grants: Map<string, SessionGrant>;
	readonly cohorts: Map<string, ConnectionCohort>;
	/** Global card serialization queue across all connections. */
	cardQueue: Promise<void>;
}

function receiptFor(
	ownerSessionId: string | null,
	gen: number,
	target: MeteredTarget,
	facts: ResolvedRouteFacts,
): MeteredApprovalReceipt {
	return {
		generation: gen,
		ownerSessionId,
		connectionId: target.connectionId,
		connectionIdentity: facts.connectionIdentity,
		metered: facts.metered,
	};
}

function settleWaiterResolve(waiter: CohortWaiter, receipt: MeteredApprovalReceipt): void {
	if (waiter.settled) return;
	waiter.settled = true;
	waiter.cleanupAbort();
	waiter.resolve(receipt);
}

function settleWaiterReject(waiter: CohortWaiter, error: unknown): void {
	if (waiter.settled) return;
	waiter.settled = true;
	waiter.cleanupAbort();
	waiter.reject(error);
}

function removeWaiter(cohort: ConnectionCohort, waiter: CohortWaiter): void {
	const idx = cohort.waiters.indexOf(waiter);
	if (idx !== -1) cohort.waiters.splice(idx, 1);
}

function hasValidGrant(
	state: GuardRuntimeState,
	connectionId: string,
	connectionIdentity: string,
	ownerSessionId: string | null,
): boolean {
	const grant = state.grants.get(connectionId);
	if (!grant) return false;
	if (
		grant.generation !== state.generation ||
		grant.sessionId !== ownerSessionId ||
		grant.connectionIdentity !== connectionIdentity
	) {
		state.grants.delete(connectionId);
		return false;
	}
	return true;
}

function rejectCohortWaiters(cohort: ConnectionCohort, reason: MeteredDenialReason): void {
	cohort.activeCardAbort?.abort(new Error(`metered approval invalidated: ${reason}`));
	const pending = cohort.waiters.splice(0);
	for (const waiter of pending) {
		if (waiter.cancelled || waiter.target.signal?.aborted) {
			settleWaiterReject(waiter, waiter.target.signal ? abortError(waiter.target.signal) : new Error("aborted"));
		} else {
			settleWaiterReject(waiter, new MeteredConnectionApprovalError(waiter.target, reason));
		}
	}
}

function invalidateAllGrants(state: GuardRuntimeState, reason: MeteredDenialReason = "approval unavailable"): void {
	state.generation += 1;
	state.grants.clear();
	const live = state.options.getSessionId();
	state.boundSessionId = live;
	if (live !== null) state.sawSessionId = true;
	for (const cohort of state.cohorts.values()) {
		rejectCohortWaiters(cohort, reason);
	}
}

function invalidateOneConnection(
	state: GuardRuntimeState,
	connectionId: string,
	reason: MeteredDenialReason = "approval unavailable",
): void {
	state.grants.delete(connectionId);
	const cohort = state.cohorts.get(connectionId);
	if (cohort) rejectCohortWaiters(cohort, reason);
}

function syncSessionOwner(state: GuardRuntimeState): string | null {
	const liveSessionId = state.options.getSessionId();
	if (liveSessionId !== null) state.sawSessionId = true;
	if (liveSessionId !== state.boundSessionId) {
		state.boundSessionId = liveSessionId;
		invalidateAllGrants(state, "approval unavailable");
	}
	return liveSessionId;
}

function isForeignSessionOwner(
	state: GuardRuntimeState,
	targetSessionId: string | null | undefined,
	live: string | null,
): boolean {
	if (targetSessionId === undefined || targetSessionId === null) return false;
	if (live !== null) return targetSessionId !== live;
	return state.sawSessionId;
}

function applyGuardSettingsChange(
	state: GuardRuntimeState,
	previous: Readonly<PancodeSettings> | undefined,
	next: Readonly<PancodeSettings>,
): void {
	const nextPolicy: MeteredCallPolicy = next.safety.meteredCalls;
	if (previous && previous.safety.meteredCalls !== nextPolicy) {
		invalidateAllGrants(state, nextPolicy === "deny" ? "policy deny" : "approval unavailable");
		return;
	}
	if (nextPolicy === "deny") {
		invalidateAllGrants(state, "policy deny");
		return;
	}
	// Check every granted or pending connection for runtime/endpoint/billing replacement or removal.
	const tracked = new Set<string>([...state.grants.keys(), ...state.cohorts.keys()]);
	for (const connectionId of tracked) {
		const nextConn = next.connections.find((entry) => entry.id === connectionId);
		if (!nextConn) {
			invalidateOneConnection(state, connectionId, "approval unavailable");
			continue;
		}
		const nextIdentity = connectionBillingIdentity(next, nextConn);
		const grant = state.grants.get(connectionId);
		if (grant && grant.connectionIdentity !== nextIdentity) {
			invalidateOneConnection(state, connectionId, "approval unavailable");
			continue;
		}
		const cohort = state.cohorts.get(connectionId);
		if (cohort?.waiters.some((waiter) => waiter.facts.connectionIdentity !== nextIdentity)) {
			invalidateOneConnection(state, connectionId, "approval unavailable");
		}
	}
}

async function withSerializedCardSlot<T>(
	state: GuardRuntimeState,
	signal: AbortSignal | undefined,
	fn: () => Promise<T>,
): Promise<T> {
	let releaseSlot!: () => void;
	const previous = state.cardQueue;
	state.cardQueue = new Promise<void>((resolve) => {
		releaseSlot = resolve;
	});
	let acquired = false;
	try {
		await new Promise<void>((resolve, reject) => {
			if (signal?.aborted) {
				reject(abortError(signal));
				return;
			}
			let settled = false;
			const onAbort = (): void => {
				if (settled) return;
				settled = true;
				reject(signal ? abortError(signal) : new Error("Metered call admission aborted"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			void previous.then(() => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				resolve();
			});
		});
		acquired = true;
		return await fn();
	} finally {
		if (acquired) {
			releaseSlot();
		} else {
			void previous.finally(() => releaseSlot());
		}
	}
}

async function askCardForLeader(
	state: GuardRuntimeState,
	operatorAsk: MeteredOperatorAsk,
	leader: CohortWaiter,
	facts: ResolvedRouteFacts,
	cohort: ConnectionCohort,
): Promise<CardDecision> {
	const telemetry = state.options.getTelemetry();
	const spend = (await telemetry?.settledSessionSpend()) ?? telemetry?.sessionSpend() ?? NOTHING_SPENT;
	const view = telemetry?.read?.live() ?? null;
	const breakdown = sanitizeBudgetBreakdown(describePricedSpend(view, 4)) ?? [];
	const ceilingUsd = state.options.getSettings().safety.limits.sessionCostUsd;
	const question = buildMeteredApprovalQuestion(leader.target, facts, spend, ceilingUsd, breakdown);

	const cardAbort = new AbortController();
	cohort.activeCardAbort = cardAbort;
	cohort.activeLeader = leader;
	let timedOut = false;

	const onLeaderAbort = (): void => {
		cardAbort.abort(leader.target.signal ? abortError(leader.target.signal) : new Error("aborted"));
	};
	if (leader.target.signal?.aborted) {
		cardAbort.abort(abortError(leader.target.signal));
	} else {
		leader.target.signal?.addEventListener("abort", onLeaderAbort, { once: true });
	}

	const deadlineTimer = setTimeout(() => {
		timedOut = true;
		cardAbort.abort(new Error("Metered approval card timed out"));
	}, state.cardDeadlineMs);
	deadlineTimer.unref?.();

	try {
		for (let attempt = 0; attempt <= state.maxBusyRetries; attempt += 1) {
			if (leader.cancelled || leader.target.signal?.aborted) {
				return { kind: "deny", reason: "operator denied" };
			}
			if (timedOut) return { kind: "deny", reason: "approval timed out" };
			if (cardAbort.signal.aborted) return { kind: "deny", reason: "approval unavailable" };
			if (
				state.stopped ||
				leader.generation !== state.generation ||
				state.options.getSessionId() !== leader.ownerSessionId
			) {
				return { kind: "deny", reason: "approval unavailable" };
			}
			if (state.options.isUnattended() || !operatorAsk.available()) {
				return { kind: "deny", reason: "approval unavailable" };
			}
			let result: AskUserResult;
			try {
				result = await operatorAsk.ask([question], { origin: "harness", signal: cardAbort.signal });
			} catch {
				if (timedOut) return { kind: "deny", reason: "approval timed out" };
				return { kind: "deny", reason: "approval unavailable" };
			}
			if (timedOut) return { kind: "deny", reason: "approval timed out" };
			if (leader.cancelled || leader.target.signal?.aborted) {
				return { kind: "deny", reason: "operator denied" };
			}
			if (result.unavailable === true && attempt < state.maxBusyRetries) {
				await sleepAbortable(state.busyRetryMs, cardAbort.signal);
				continue;
			}
			return parseCardDecision(result);
		}
		return { kind: "deny", reason: "approval unavailable" };
	} finally {
		clearTimeout(deadlineTimer);
		leader.target.signal?.removeEventListener("abort", onLeaderAbort);
		if (cohort.activeCardAbort === cardAbort) cohort.activeCardAbort = null;
		if (cohort.activeLeader === leader) cohort.activeLeader = null;
	}
}

function recheckLeaderBeforeCard(
	state: GuardRuntimeState,
	leader: CohortWaiter,
	cohort: ConnectionCohort,
): ResolvedRouteFacts | "done" {
	if (leader.cancelled || leader.target.signal?.aborted) {
		removeWaiter(cohort, leader);
		settleWaiterReject(
			leader,
			leader.target.signal ? abortError(leader.target.signal) : new Error("Metered call admission aborted"),
		);
		return "done";
	}
	if (
		state.stopped ||
		leader.generation !== state.generation ||
		state.options.getSessionId() !== leader.ownerSessionId
	) {
		removeWaiter(cohort, leader);
		settleWaiterReject(leader, new MeteredConnectionApprovalError(leader.target, "approval unavailable"));
		return "done";
	}
	const current = state.options.getSettings();
	const policy = current.safety.meteredCalls;
	let latestFacts: ResolvedRouteFacts;
	try {
		latestFacts = resolveMeteredRouteFacts(current, leader.target);
	} catch (error) {
		removeWaiter(cohort, leader);
		settleWaiterReject(leader, error);
		return "done";
	}
	if (latestFacts.connectionIdentity !== leader.facts.connectionIdentity) {
		removeWaiter(cohort, leader);
		settleWaiterReject(leader, new MeteredConnectionApprovalError(leader.target, "approval unavailable"));
		return "done";
	}
	if (!latestFacts.metered || policy === "allow") {
		removeWaiter(cohort, leader);
		settleWaiterResolve(leader, receiptFor(leader.ownerSessionId, leader.generation, leader.target, latestFacts));
		return "done";
	}
	if (policy === "deny") {
		removeWaiter(cohort, leader);
		settleWaiterReject(leader, new MeteredConnectionApprovalError(leader.target, "policy deny"));
		return "done";
	}
	if (hasValidGrant(state, leader.target.connectionId, latestFacts.connectionIdentity, leader.ownerSessionId)) {
		removeWaiter(cohort, leader);
		settleWaiterResolve(leader, receiptFor(leader.ownerSessionId, leader.generation, leader.target, latestFacts));
		return "done";
	}
	if (state.options.isUnattended() || !state.options.operatorAsk?.available()) {
		removeWaiter(cohort, leader);
		settleWaiterReject(leader, new MeteredConnectionApprovalError(leader.target, "approval unavailable"));
		return "done";
	}
	return latestFacts;
}

function applyLeaderDecision(
	state: GuardRuntimeState,
	cohort: ConnectionCohort,
	leader: CohortWaiter,
	decision: CardDecision,
): void {
	// Ignore late answers if leader was cancelled during the card; never transfer a cancelled leader's grant.
	if (leader.cancelled || leader.settled || leader.target.signal?.aborted) {
		removeWaiter(cohort, leader);
		settleWaiterReject(
			leader,
			leader.target.signal ? abortError(leader.target.signal) : new Error("Metered call admission aborted"),
		);
		return;
	}
	// Ignore late answers if generation, owner session, policy or target identity changed while awaiting.
	if (
		state.stopped ||
		leader.generation !== state.generation ||
		state.options.getSessionId() !== leader.ownerSessionId
	) {
		removeWaiter(cohort, leader);
		settleWaiterReject(leader, new MeteredConnectionApprovalError(leader.target, "approval unavailable"));
		return;
	}
	const postSettings = state.options.getSettings();
	let postFacts: ResolvedRouteFacts;
	try {
		postFacts = resolveMeteredRouteFacts(postSettings, leader.target);
	} catch (error) {
		removeWaiter(cohort, leader);
		settleWaiterReject(leader, error);
		return;
	}
	if (postFacts.connectionIdentity !== leader.facts.connectionIdentity) {
		removeWaiter(cohort, leader);
		settleWaiterReject(leader, new MeteredConnectionApprovalError(leader.target, "approval unavailable"));
		return;
	}
	if (postSettings.safety.meteredCalls === "deny") {
		removeWaiter(cohort, leader);
		settleWaiterReject(leader, new MeteredConnectionApprovalError(leader.target, "policy deny"));
		return;
	}
	if (!postFacts.metered || postSettings.safety.meteredCalls === "allow") {
		removeWaiter(cohort, leader);
		settleWaiterResolve(leader, receiptFor(leader.ownerSessionId, leader.generation, leader.target, postFacts));
		return;
	}
	if (decision.kind === "allow-session") {
		state.grants.set(cohort.connectionId, {
			sessionId: leader.ownerSessionId,
			generation: state.generation,
			connectionIdentity: postFacts.connectionIdentity,
		});
		const remaining: CohortWaiter[] = [];
		for (const waiter of cohort.waiters.splice(0)) {
			if (waiter.cancelled || waiter.settled || waiter.target.signal?.aborted) {
				settleWaiterReject(
					waiter,
					waiter.target.signal ? abortError(waiter.target.signal) : new Error("Metered call admission aborted"),
				);
				continue;
			}
			if (
				waiter.generation === state.generation &&
				waiter.ownerSessionId === leader.ownerSessionId &&
				waiter.facts.connectionIdentity === postFacts.connectionIdentity
			) {
				settleWaiterResolve(waiter, receiptFor(waiter.ownerSessionId, waiter.generation, waiter.target, waiter.facts));
			} else {
				remaining.push(waiter);
			}
		}
		cohort.waiters.push(...remaining);
		return;
	}
	if (decision.kind === "allow-once") {
		removeWaiter(cohort, leader);
		settleWaiterResolve(leader, receiptFor(leader.ownerSessionId, leader.generation, leader.target, postFacts));
		return;
	}
	// Deny releases the cohort as refused with no negative cache for future explicit attempts.
	for (const waiter of cohort.waiters.splice(0)) {
		if (waiter.cancelled || waiter.settled || waiter.target.signal?.aborted) {
			settleWaiterReject(
				waiter,
				waiter.target.signal ? abortError(waiter.target.signal) : new Error("Metered call admission aborted"),
			);
			continue;
		}
		settleWaiterReject(waiter, new MeteredConnectionApprovalError(waiter.target, decision.reason));
	}
}

async function drainCohort(state: GuardRuntimeState, cohort: ConnectionCohort): Promise<void> {
	cohort.running = true;
	try {
		while (cohort.waiters.length > 0) {
			while (cohort.waiters.length > 0 && (cohort.waiters[0]?.cancelled || cohort.waiters[0]?.settled)) {
				cohort.waiters.shift();
			}
			const leader = cohort.waiters[0];
			if (!leader) break;

			const pre = recheckLeaderBeforeCard(state, leader, cohort);
			if (pre === "done") continue;

			let decision: CardDecision | null = null;
			try {
				decision = await withSerializedCardSlot(state, leader.target.signal, async () => {
					const inside = recheckLeaderBeforeCard(state, leader, cohort);
					if (inside === "done") return null;
					const operatorAsk = state.options.operatorAsk;
					if (!operatorAsk) return { kind: "deny", reason: "approval unavailable" } as const;
					return await askCardForLeader(state, operatorAsk, leader, inside, cohort);
				});
			} catch (error) {
				removeWaiter(cohort, leader);
				settleWaiterReject(leader, error);
				continue;
			}
			if (decision === null) continue;
			applyLeaderDecision(state, cohort, leader, decision);
		}
	} finally {
		cohort.running = false;
		if (cohort.waiters.length === 0 && state.cohorts.get(cohort.connectionId) === cohort) {
			state.cohorts.delete(cohort.connectionId);
		}
	}
}

function enqueueForegroundWaiter(
	state: GuardRuntimeState,
	target: MeteredTarget,
	facts: ResolvedRouteFacts,
	ownerSessionId: string | null,
): Promise<MeteredApprovalReceipt> {
	let cohort = state.cohorts.get(target.connectionId);
	if (!cohort) {
		cohort = {
			connectionId: target.connectionId,
			waiters: [],
			running: false,
			activeCardAbort: null,
			activeLeader: null,
		};
		state.cohorts.set(target.connectionId, cohort);
	}
	const cohortRef = cohort;
	return new Promise<MeteredApprovalReceipt>((resolve, reject) => {
		let cleanupAbort = (): void => {};
		const waiter: CohortWaiter = {
			target,
			facts,
			generation: state.generation,
			ownerSessionId,
			cancelled: false,
			settled: false,
			resolve,
			reject,
			cleanupAbort: () => cleanupAbort(),
		};
		const signal = target.signal;
		if (signal) {
			const onAbort = (): void => {
				waiter.cancelled = true;
				removeWaiter(cohortRef, waiter);
				if (cohortRef.activeLeader === waiter) {
					cohortRef.activeCardAbort?.abort(abortError(signal));
				}
				settleWaiterReject(waiter, abortError(signal));
			};
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
			cleanupAbort = () => {
				signal.removeEventListener("abort", onAbort);
			};
		}
		cohortRef.waiters.push(waiter);
		if (!cohortRef.running) {
			void drainCohort(state, cohortRef);
		}
	});
}

export function createMeteredApprovalGuard(options: MeteredApprovalGuardOptions): MeteredApprovalGuard {
	const initialSessionId = options.getSessionId();
	const state: GuardRuntimeState = {
		options,
		cardDeadlineMs: options.cardDeadlineMs ?? DEFAULT_CARD_DEADLINE_MS,
		busyRetryMs: options.busyRetryMs ?? DEFAULT_BUSY_RETRY_MS,
		maxBusyRetries: options.maxBusyRetries ?? DEFAULT_MAX_BUSY_RETRIES,
		generation: 0,
		stopped: false,
		boundSessionId: initialSessionId,
		sawSessionId: initialSessionId !== null,
		grants: new Map<string, SessionGrant>(),
		cohorts: new Map<string, ConnectionCohort>(),
		cardQueue: Promise.resolve(),
	};

	async function admit(target: MeteredTarget): Promise<MeteredApprovalReceipt> {
		if (target.signal?.aborted) throw abortError(target.signal);
		if (state.stopped) throw new MeteredConnectionApprovalError(target, "approval unavailable");

		const liveSessionId = syncSessionOwner(state);
		const current = state.options.getSettings();
		const facts = resolveMeteredRouteFacts(current, target);
		const policy = current.safety.meteredCalls;

		if (!facts.metered) return receiptFor(liveSessionId, state.generation, target, facts);
		if (policy === "allow") return receiptFor(liveSessionId, state.generation, target, facts);
		if (policy === "deny") throw new MeteredConnectionApprovalError(target, "policy deny");

		if (isForeignSessionOwner(state, target.sessionId, liveSessionId)) {
			throw new MeteredConnectionApprovalError(target, "approval unavailable");
		}
		if (hasValidGrant(state, target.connectionId, facts.connectionIdentity, liveSessionId)) {
			return receiptFor(liveSessionId, state.generation, target, facts);
		}
		// Background requests never prompt, queue, join a cohort, or consume a one-shot.
		if (target.interaction === "background") {
			throw new MeteredConnectionApprovalError(target, "approval unavailable");
		}
		// Contained unattended yolo, headless, absent handler or ACP without interviews deny cleanly.
		if (state.options.isUnattended() || !state.options.operatorAsk?.available()) {
			throw new MeteredConnectionApprovalError(target, "approval unavailable");
		}
		return await enqueueForegroundWaiter(state, target, facts, liveSessionId);
	}

	function reverifyAfterWait(target: MeteredTarget, receipt: MeteredApprovalReceipt): void {
		if (target.signal?.aborted) throw abortError(target.signal);
		if (!receipt.metered) return;
		if (state.stopped) throw new MeteredConnectionApprovalError(target, "approval unavailable");
		const liveSessionId = state.options.getSessionId();
		const current = state.options.getSettings();
		const policy = current.safety.meteredCalls;
		const latestFacts = resolveMeteredRouteFacts(current, target);
		if (!latestFacts.metered || policy === "allow") return;
		if (policy === "deny") throw new MeteredConnectionApprovalError(target, "policy deny");
		if (
			receipt.generation !== state.generation ||
			liveSessionId !== receipt.ownerSessionId ||
			latestFacts.connectionIdentity !== receipt.connectionIdentity
		) {
			throw new MeteredConnectionApprovalError(target, "approval unavailable");
		}
	}

	return {
		admit,
		reverifyAfterWait,
		invalidateAll: (reason) => invalidateAllGrants(state, reason),
		invalidateConnection: (connectionId, reason) => invalidateOneConnection(state, connectionId, reason),
		onSettingsChanged: (previous, next) => applyGuardSettingsChange(state, previous, next),
		stop: () => {
			state.stopped = true;
			invalidateAllGrants(state, "approval unavailable");
		},
	};
}
