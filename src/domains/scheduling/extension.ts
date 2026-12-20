// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Scheduling domain wire-up. Seeds budget + concurrency state from settings and
 * checks priced spend before paid model requests and dispatches. Interactive
 * callers wait for an operator ceiling increase; headless callers reject.
 */

import { performance } from "node:perf_hooks";
import type { PancodeSettings } from "../../core/config.js";
import type { DomainBundle, DomainContext, DomainExtension } from "../../core/domain-loader.js";
import { mainRoute, routeOf } from "../../core/route-layers.js";
import type { TelemetryContext } from "../../core/telemetry/context.js";
import type { EventPayload } from "../../core/telemetry/events.js";
import { telemetryHub } from "../../core/telemetry/hub.js";
import type { BudgetAlertPayload, ConfigChangePayload, ConfigChangeSource } from "../../core/telemetry/live-events.js";
import { liveAttemptConnectionId } from "../../core/telemetry/producer.js";
import type { ConfigContract } from "../config/contract.js";
import { getRuntimeRegistry } from "../providers/index.js";
import type { SessionSpend } from "../telemetry/contract.js";
import { describePricedSpend } from "../telemetry/index.js";
import {
	type BudgetBlockView,
	type BudgetSpendPricing,
	type BudgetVerdict,
	budgetVerdict,
	combineBudgetPricing,
	type RouteCostFunding,
	type RunCostCap,
	routeCarriesSpendCeiling,
	SessionCostCeilingError,
	sanitizeBudgetBreakdown,
	sessionCeilingReached,
} from "./budget.js";
import { createFleetRegistry, LOCAL_HOST_ID } from "./cluster.js";
import type { SchedulingContract } from "./contract.js";
import {
	createLocalCapacitySampler,
	type LocalCapacitySamplerOptions,
	resolveGlobalConcurrency,
} from "./local-capacity.js";
import {
	createMeteredApprovalGuard,
	type MeteredApprovalReceipt,
	type MeteredOperatorAsk,
	resolveBudgetRouteForConnection,
	resolveMeteredRouteFacts,
} from "./metered-approval.js";

/** Priced spend so far and how it was priced (#434 §6.3). */
interface Spend {
	usd: number;
	pricing: BudgetSpendPricing;
}

const NOTHING_SPENT: SessionSpend = { usd: 0, estimated: false, unpriced: false, ref: null };

export interface SchedulingBundleOptions {
	/** Host sampling seams for `fleet.concurrency: auto`; tests inject facts and a clock. */
	localCapacity?: Omit<LocalCapacitySamplerOptions, "activeLocalWorkers">;
	/**
	 * The session's effective settings view. Session overrides such as the
	 * ceiling `pancode run --max-cost-usd` sets live there, not in the
	 * config snapshot, so the plan baseline and budget alerts read it.
	 */
	getSettings?: () => Readonly<PancodeSettings> | undefined;
	/** Live operator interview bridge (TUI overlay or ACP client with interviews); absent headless. */
	operatorAsk?: MeteredOperatorAsk;
	/** Live owner session id getter so session grants stay bound to the attached session. */
	getSessionId?: () => string | null;
}

export function createSchedulingBundle(
	context: DomainContext,
	options: SchedulingBundleOptions = {},
): DomainBundle<SchedulingContract> {
	const maybeConfig = context.getContract("config");
	if (!maybeConfig) throw new Error("scheduling domain requires 'config' contract");
	const config: ConfigContract = maybeConfig;
	const telemetry = context.getContract("telemetry");

	const localCapacity = createLocalCapacitySampler({
		...options.localCapacity,
		activeLocalWorkers: () => fleet.activeWorkers(LOCAL_HOST_ID),
	});
	const fleet = createFleetRegistry(() => config.get().fleet?.hosts ?? [], {
		localCapacity: () => localCapacity.resolve(config.get().fleet.concurrency),
		onStateChange: (change) => {
			telemetryHub().emit("host.state_changed", change);
		},
	});
	const unsubscribes: Array<() => void> = [];

	let runCap: RunCostCap | null = null;
	// The latest settings change to the session ceiling, so a hold it releases can say who raised it (#424).
	let ceilingChange: { ceilingUsd: number; source: ConfigChangeSource; at: number } | undefined;
	// Sessions and ceilings whose crossing is journaled; a crossing is one per ceiling value, not one per held call.
	const crossings = new Set<string>();

	const currentSettings = (): Readonly<PancodeSettings> => options.getSettings?.() ?? config.get();
	const ceilingNow = (): number => currentSettings().safety.limits.sessionCostUsd;
	const currentSessionId = (): string | null =>
		options.getSessionId ? options.getSessionId() : (context.getContract("session")?.current()?.id ?? null);

	let neverWaitForRaise: () => boolean = () => false;
	const meteredGuard = createMeteredApprovalGuard({
		getSettings: currentSettings,
		getTelemetry: () => telemetry,
		getSessionId: currentSessionId,
		operatorAsk: options.operatorAsk,
		isUnattended: () => neverWaitForRaise(),
	});

	const spendOf = (spend: SessionSpend): Spend => ({
		usd: spend.usd,
		pricing: { estimated: spend.estimated, unpriced: spend.unpriced },
	});
	/** The session's priced spend so far and how it was priced, from the read model's live session fold (#434). */
	function spendNow(): Spend {
		return spendOf(telemetry?.sessionSpend() ?? NOTHING_SPENT);
	}
	/** Admission's read: every queued settlement written and the live fold seeded first, so the gate never lags. */
	async function settledSpend(admitting?: string): Promise<Spend> {
		return spendOf((await telemetry?.settledSessionSpend(admitting)) ?? NOTHING_SPENT);
	}
	/** Bounded sanitized priced-spend breakdown captured once per stop (#90). */
	function captureStopBreakdown(): readonly string[] | undefined {
		const view = telemetry?.read?.live() ?? null;
		return sanitizeBudgetBreakdown(describePricedSpend(view, 4));
	}

	function resolveAdmissionRoute(
		explicit: RouteCostFunding | undefined,
		connectionId: string | undefined,
		callTelemetry: TelemetryContext | undefined,
		current: Readonly<PancodeSettings>,
	): RouteCostFunding | undefined {
		if (explicit !== undefined) return explicit;
		const actualConnectionId = connectionId ?? liveAttemptConnectionId(callTelemetry?.attemptId);
		if (actualConnectionId !== undefined) return resolveBudgetRouteForConnection(current, actualConnectionId);
		const role = callTelemetry?.agent.role;
		if (role === "main") return resolveBudgetRouteForConnection(current, mainRoute(current)?.connection ?? null);
		if (role === "compaction")
			return resolveBudgetRouteForConnection(current, routeOf(current, "compaction").targets[0]?.connection ?? null);
		if (role === "memory")
			return resolveBudgetRouteForConnection(current, routeOf(current, "memory").targets[0]?.connection ?? null);
		return undefined;
	}

	function evaluate(route?: RouteCostFunding): { ceilingUsd: number; verdict: BudgetVerdict; spend: Spend } {
		const ceilingUsd = ceilingNow();
		const spend = spendNow();
		return { ceilingUsd, verdict: budgetVerdict(ceilingUsd, spend.usd, route), spend };
	}

	const extension: DomainExtension = {
		async start() {
			const noteConfigChange = ({ diff, settings, previous, source }: ConfigChangePayload): void => {
				if (diff.hotReload.includes("safety.limits.sessionCostUsd")) {
					ceilingChange = {
						ceilingUsd: settings.safety.limits.sessionCostUsd,
						source,
						at: performance.now(),
					};
				}
				meteredGuard.onSettingsChanged(previous, settings);
			};
			// A raise saved to settings, or one made for this session alone, can release a hold (#424, #434).
			// Connection, funding, or metered policy edits also invalidate affected metered grants (#90).
			unsubscribes.push(
				config.onChange("hotReload", noteConfigChange),
				config.onChange("nextTurn", noteConfigChange),
				config.onChange("restartRequired", noteConfigChange),
				context.bus.subscribe("config.session_changed", noteConfigChange),
				context.bus.subscribe("session.started", () => meteredGuard.invalidateAll("approval unavailable")),
				context.bus.subscribe("session.created", () => meteredGuard.invalidateAll("approval unavailable")),
				context.bus.subscribe("session.parked", () => meteredGuard.invalidateAll("approval unavailable")),
				context.bus.subscribe("session.reattached", () => meteredGuard.invalidateAll("approval unavailable")),
				context.bus.subscribe("session.ended", () => meteredGuard.invalidateAll("approval unavailable")),
			);
			unsubscribes.push(
				context.bus.subscribe("run.enqueued", (payload) => {
					const ceilingUsd = ceilingNow();
					if (ceilingUsd <= 0) return;
					const route =
						resolveBudgetRouteForConnection(currentSettings(), payload?.connectionId) ??
						(payload?.runtimeId ? { runtime: getRuntimeRegistry().get(payload.runtimeId) ?? payload.runtimeId } : undefined);
					const spend = spendNow();
					const verdict = budgetVerdict(ceilingUsd, spend.usd, route);
					if (verdict !== "under") {
						const breakdown = captureStopBreakdown();
						const alert: BudgetAlertPayload & Pick<BudgetBlockView, "breakdown"> = {
							level: verdict,
							currentUsd: spend.usd,
							ceilingUsd,
							pricing: spend.pricing,
							...(breakdown ? { breakdown } : {}),
						};
						context.bus.emit("budget.alerted", alert);
					}
				}),
			);
		},
		async stop() {
			meteredGuard.stop();
			for (const off of unsubscribes) off();
			unsubscribes.length = 0;
		},
	};

	const contract: SchedulingContract = {
		ceilingUsd: ceilingNow,
		preflight: (route) => {
			const { ceilingUsd, verdict, spend } = evaluate(route);
			const effectiveCeiling = route !== undefined && !routeCarriesSpendCeiling(route) ? 0 : ceilingUsd;
			return { verdict, currentUsd: spend.usd, ceilingUsd: effectiveCeiling, pricing: spend.pricing };
		},
		admitMeteredCall: async (target) => {
			await meteredGuard.admit(target);
		},
		admitPaidRequest: async ({
			waitForRaise,
			target,
			additionalUsd: additional = 0,
			additionalPricing,
			getCeilingUsd,
			route,
			connectionId,
			contextTokens,
			onBlocked,
			telemetry: callTelemetry,
			signal,
		}) => {
			const effectiveSignal = signal ?? target?.signal;
			const targetWithSignal =
				target !== undefined
					? effectiveSignal !== undefined && target.signal === undefined
						? { ...target, signal: effectiveSignal }
						: target
					: undefined;
			let meteredReceipt: MeteredApprovalReceipt | undefined;
			if (targetWithSignal !== undefined) {
				// Enforce metered consent once before any ceiling or budget-exempt return; never re-ask in the ceiling poll loop.
				meteredReceipt = await meteredGuard.admit(targetWithSignal);
			}
			const effectiveConnectionId = connectionId ?? targetWithSignal?.connectionId;
			let held: { block: BudgetAlertPayload & Pick<BudgetBlockView, "breakdown">; since: number } | undefined;
			// The hold is journaled once, when it ends, for the call it held (#424).
			const recordHold = (outcome: EventPayload<"budget.held">["outcome"], ceilingUsd?: number): void => {
				if (!callTelemetry || !held) return;
				const { block, since } = held;
				const raised = outcome === "raised" && ceilingUsd !== undefined;
				const by = raised && ceilingChange?.ceilingUsd === ceilingUsd && ceilingChange.at >= since ? ceilingChange : null;
				telemetryHub().emit(
					"budget.held",
					{
						level: block.level,
						spendUsd: block.currentUsd,
						...(block.projectedUsd !== undefined ? { projectedUsd: block.projectedUsd } : {}),
						ceilingUsd: block.ceilingUsd,
						...(block.contextTokens !== undefined ? { contextTokens: block.contextTokens } : {}),
						outcome,
						waitedMs: Math.max(0, performance.now() - since),
						// A raise no settings change accounts for keeps no raisedBy rather than a placeholder source (#434, C3).
						...(raised ? { raisedToUsd: ceilingUsd, ...(by ? { raisedBy: by.source } : {}) } : {}),
					},
					callTelemetry,
				);
			};
			for (;;) {
				const current = currentSettings();
				const effectiveRoute =
					route !== undefined
						? route
						: targetWithSignal !== undefined
							? resolveMeteredRouteFacts(current, targetWithSignal).budgetRoute
							: resolveAdmissionRoute(undefined, effectiveConnectionId, callTelemetry, current);
				if (effectiveRoute !== undefined && !routeCarriesSpendCeiling(effectiveRoute)) {
					if (held) {
						if (targetWithSignal !== undefined && meteredReceipt !== undefined) {
							meteredGuard.reverifyAfterWait(targetWithSignal, meteredReceipt);
						}
						recordHold("cleared", 0);
					}
					return;
				}
				const ceilingUsd = getCeilingUsd?.() ?? ceilingNow();
				// No ceiling compares nothing, so an uncapped session's calls pay for no flush and no seed.
				const spent = ceilingUsd > 0 ? await settledSpend(callTelemetry?.attemptId) : null;
				// Read after the settled spend and against the same fold, on every retry, so a call that settled while
				// admission flushed is counted once: in the spend, not again in the projection (#434).
				const additionalUsd = typeof additional === "function" ? additional() : additional;
				const spend = (spent?.usd ?? 0) + additionalUsd;
				if (!sessionCeilingReached(spend, ceilingUsd)) {
					if (held) {
						if (targetWithSignal !== undefined && meteredReceipt !== undefined) {
							meteredGuard.reverifyAfterWait(targetWithSignal, meteredReceipt);
						}
						recordHold(ceilingUsd <= 0 ? "removed" : ceilingUsd > held.block.ceilingUsd ? "raised" : "cleared", ceilingUsd);
					}
					return;
				}
				if (effectiveSignal?.aborted) {
					recordHold("aborted");
					throw effectiveSignal.reason ?? new Error("budget wait aborted");
				}
				if (!held) {
					const pricing = combineBudgetPricing(spent?.pricing, additionalUsd > 0 ? additionalPricing : undefined);
					const breakdown = captureStopBreakdown();
					const block: BudgetAlertPayload & Pick<BudgetBlockView, "breakdown"> = {
						level: spend > ceilingUsd ? "over" : "at",
						currentUsd: spent?.usd ?? 0,
						...(additionalUsd > 0 ? { projectedUsd: additionalUsd } : {}),
						ceilingUsd,
						...(contextTokens !== undefined ? { contextTokens } : {}),
						...(pricing ? { pricing } : {}),
						...(breakdown ? { breakdown } : {}),
					};
					held = { block, since: performance.now() };
					onBlocked?.(block);
					context.bus.emit("budget.alerted", block);
					const crossing = JSON.stringify([callTelemetry?.sessionId, ceilingUsd]);
					if (callTelemetry && !crossings.has(crossing)) {
						const { currentUsd: spendUsd, pricing: _pricing, breakdown: _breakdown, ...rest } = block;
						if (telemetryHub().emit("budget.crossed", { ...rest, spendUsd }, callTelemetry)) crossings.add(crossing);
					}
				}
				if (!waitForRaise || neverWaitForRaise()) {
					recordHold("refused");
					throw new SessionCostCeilingError(spend, ceilingUsd, runCap ?? undefined, contextTokens, held.block.pricing);
				}
				try {
					await new Promise<void>((resolve, reject) => {
						const onAbort = (): void => {
							clearTimeout(timer);
							reject(effectiveSignal?.reason ?? new Error("budget wait aborted"));
						};
						const timer = setTimeout(() => {
							effectiveSignal?.removeEventListener("abort", onAbort);
							resolve();
						}, 250);
						effectiveSignal?.addEventListener("abort", onAbort, { once: true });
					});
				} catch (error) {
					recordHold("aborted");
					throw error;
				}
			}
		},
		setNeverWaitForRaise: (refuse) => {
			neverWaitForRaise = () => {
				try {
					return refuse();
				} catch {
					return false;
				}
			};
		},
		setRunCostCap: (cap) => {
			runCap = cap;
		},
		runCostCap: () => runCap,
		maxWorkers: () => resolveGlobalConcurrency(config.get().fleet.concurrency),
		localCapacity: () => localCapacity.resolve(config.get().fleet.concurrency),
		fleet,
	};

	return { extension, contract };
}
