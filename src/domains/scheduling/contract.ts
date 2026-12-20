// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { TelemetryContext } from "../../core/telemetry/context.js";
import type { BudgetAlertPayload } from "../../core/telemetry/live-events.js";
import type { BudgetSpendPricing, BudgetVerdict, RouteCostFunding, RunCostCap } from "./budget.js";
import type { FleetRegistry } from "./cluster.js";
import type { LocalCapacity } from "./local-capacity.js";
import type { MeteredTarget } from "./metered-approval.js";

export interface BudgetPreflight {
	verdict: BudgetVerdict;
	currentUsd: number;
	ceilingUsd: number;
	/** How `currentUsd` was priced, from the read model's spend fold; absent only on a caller that cannot say. */
	pricing?: BudgetSpendPricing;
}

export interface SchedulingContract {
	/** The session ceiling in USD from the session's effective settings; 0 means no ceiling. */
	ceilingUsd(): number;
	/**
	 * Evaluate the running session cost against the ceiling. Scheduling owns the
	 * telemetry lookup so callers (notably dispatch) don't need to import it.
	 * Dispatch records this session budget without denying reservations
	 * from the verdict; callers gate paid requests through admitPaidRequest.
	 */
	preflight(route?: RouteCostFunding): BudgetPreflight;
	/**
	 * Enforce `safety.meteredCalls` consent for a resolved destination (#90).
	 * Used directly for isolated/budget-exempt sends; `admitPaidRequest` runs the
	 * same guard once at entry when `target` is supplied.
	 */
	admitMeteredCall?(target: MeteredTarget): Promise<void>;
	/** Park an interactive paid request until the operator raises the ceiling, or reject a headless one. */
	admitPaidRequest?(options: {
		waitForRaise: boolean;
		/** Resolved destination for metered-call consent and connection-specific budget funding (#90). */
		target?: MeteredTarget;
		/**
		 * Cost counted ahead of its settlement. A function is read after admission's settled spend on every retry, so it
		 * can subtract what that same fold already holds (#434).
		 */
		additionalUsd?: number | (() => number);
		/** How `additionalUsd` was priced, so a stop that counts it marks it (#434 §6.3). */
		additionalPricing?: BudgetSpendPricing;
		getCeilingUsd?: () => number;
		/** Route funding metadata; subscription-funded and local routes carry no spend ceiling. */
		route?: RouteCostFunding;
		/** Connection id the call actually uses, so funding resolves against that connection even on fallback. */
		connectionId?: string;
		/** Estimated input tokens the parked request sends, so a ceiling stop shows what each call costs (#423). */
		contextTokens?: number;
		/** Record the first block before either waiting or rejecting (#424). */
		onBlocked?: (block: BudgetAlertPayload) => void;
		/** The held call's telemetry context; with it the crossing and the hold are journaled for that call (#424, #434). */
		telemetry?: TelemetryContext;
		signal?: AbortSignal;
	}): Promise<void>;
	/**
	 * While `refuse` reads true, a paid request at the ceiling is refused as a
	 * headless one is, whatever its caller asked: contained yolo never waits
	 * for an operator to raise the ceiling.
	 */
	setNeverWaitForRaise?(refuse: () => boolean): void;
	/** Arm a `pancode run --max-cost-usd` cap, so a stop at it names the flag. */
	setRunCostCap?(cap: RunCostCap): void;
	/** The armed run cap, or null outside a capped run. */
	runCostCap?(): RunCostCap | null;
	/** Configured global worker capacity; durable leases own active usage. */
	maxWorkers(): number;
	/**
	 * Worker limit for the implicit local host and the input that bound it.
	 * Under `auto` this follows host CPU and memory; optional so minimal
	 * scheduling stubs remain valid, and dispatch then uses `maxWorkers`.
	 */
	localCapacity?(): LocalCapacity;
	/**
	 * Fleet host registry backing multi-host placement: per-host states,
	 * capacity accounting, and channel-failure classification. Optional so
	 * minimal scheduling stubs remain valid; dispatch treats absence as a
	 * local-only fleet.
	 */
	fleet?: FleetRegistry;
}
