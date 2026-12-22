// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { BudgetInspection } from "../budget/inspection.js";

/**
 * The two questions ContextFold §3.4 keeps apart. Economic pressure asks
 * whether context is large enough to be worth reducing; it reads the live
 * estimate against the trigger window and may be answered early. Physical fit
 * asks whether one finalized attempt can be sent at all; it reads that
 * attempt's input against the real window. Neither answers for the other.
 */

interface FoldTriggerReserveInput {
	/** The route's real context window, the one its turn reserve is bounded by; zero or less when it reports none. */
	window: number;
	/** The summary's output reserve; it shares the window with the context it reads. */
	summaryReserve: () => number;
	/** The turn's own output reserve, the one admission checks. */
	turnReserve: () => number;
	/** The fit line the trigger must sit below on a window under 52,428 tokens (ContextFold A5). */
	fit: { triggerWindow: number; fitReserve: () => number };
}

/**
 * The reserve the trigger counts: on a known window the larger of the summary's
 * and the turn's, so the trigger fires before admission would refuse the next
 * request; on an unknown window the summary's alone. The turn reserve is read
 * only when the window is known. On a known window the summary's share is
 * bounded at half the window, as the turn reserve is: a reasoning route's 26K
 * summary reserve put a 28K window's trigger at 1,786 tokens, below the static
 * prefix, so a summary fired nearly every round (bt-47 cf1j-b, ContextFold A1).
 */
export function foldTriggerReserve(input: FoldTriggerReserveInput): number {
	if (!(input.window > 0)) return input.summaryReserve();
	const reserve = Math.max(Math.min(input.summaryReserve(), Math.floor(input.window / 2)), input.turnReserve());
	if (input.window >= SMALL_WINDOW_TOKENS) return reserve;
	// Under 52,428 a route whose turn reserve is no more than the admissible one fits at the turn reserve, so its
	// trigger landed on the fit line: the post-tool guard took the overflow path first, every fold was forced and no
	// automatic pass, pause or rearm band ever ran. The trigger stays a tenth of the window under the
	// fit line, the margin an overflow eviction leaves (`overflowEvictionInputLimit`); a lower trigger keeps its reserve.
	const { triggerWindow, fitReserve } = input.fit;
	const ceiling = input.window - fitReserve() - Math.ceil(input.window / 10);
	return Math.max(reserve, triggerWindow - ceiling);
}

/** Twice a reasoning route's default 26,214 summary reserve: below this known window A1 bounds the trigger's share. */
export const SMALL_WINDOW_TOKENS = 52_428;

interface EvictionPressureInput {
	/** The automatic checkpoint; `/compact`, overflow recovery and the worker guard are not. */
	automatic: boolean;
	/** The route's real context window; zero or less when it reports none. */
	window: number;
	/** The configured threshold, as the route's compaction budget clamps it. */
	threshold: number;
	/** The working-set target fraction. */
	target: number;
	/** The fraction the automatic trigger fires at, counting its reserve; read only when it applies. */
	triggerFraction: () => number;
	/** The static prefix (system prompt and tool schemas) the request carries whatever S1 evicts. */
	prefixTokens?: number;
}

/**
 * S1's threshold and target. Whenever the automatic trigger sits below S1's own gate, S1 takes the trigger's
 * fraction and scales its target by the same ratio, as notice and prepare do (0.75 x the trigger at the defaults),
 * so the age rung acts before the fold falls through to a summary (bt-47 tui-cf1 D6, cf1h-D5, ContextFold A3).
 * A nonpositive trigger or one already filled by the fixed prefix has no history band to scale.
 *
 * That ratio applies to the history below the trigger, not to the static prefix S1 cannot evict: counted over the
 * whole trigger, an 8K prefix left the 40K route's history about half its space (bt-18 item 8).
 */
export function evictionPressure(input: EvictionPressureInput): { threshold: number; target: number } {
	if (!input.automatic || !(input.window > 0) || !(input.threshold > 0))
		return { threshold: input.threshold, target: input.target };
	const threshold = input.triggerFraction();
	const prefix = (input.prefixTokens ?? 0) / input.window;
	if (!(threshold > 0 && threshold < input.threshold) || prefix >= threshold)
		return { threshold: input.threshold, target: input.target };
	const ratio = input.target / input.threshold;
	if (!(prefix > 0)) return { threshold, target: input.target * (threshold / input.threshold) };
	return { threshold, target: prefix + ratio * (threshold - prefix) };
}

/** XR-40: seven main calls was the median interval between overflow evictions on the reseeding route. */
const EXPECTED_CALLS_BEFORE_NEXT_OVERFLOW = 7;

/**
 * The greatest projected input worth committing before an overflow summary. Leave a tenth of the physical window
 * free beyond the admission reserve. On a full reseed, charge the whole retained request as an upper bound on the
 * prefix rewrite: (before - after) × calls must be strictly greater than after.
 */
export function overflowEvictionInputLimit(input: {
	window: number;
	reserve: number;
	tokens: number;
	fullReseed: boolean;
}): number {
	const headroomLimit = input.window - input.reserve - Math.ceil(input.window / 10);
	if (!input.fullReseed) return headroomLimit;
	const calls = EXPECTED_CALLS_BEFORE_NEXT_OVERFLOW;
	return Math.min(headroomLimit, Math.ceil((input.tokens * calls) / (calls + 1)) - 1);
}

/**
 * One tool batch larger than all the room a known window leaves past the fixed prompt and the reply's reserve: even
 * with every message before it summarized away the batch would not fit, so an overflow summary cannot spare it a cut.
 */
export function batchOutgrowsRoom(input: {
	window: number;
	reserve: number;
	fixedTokens: number;
	batchTokens: number;
}): boolean {
	return input.window > 0 && input.batchTokens > input.window - input.reserve - input.fixedTokens;
}

interface FitOutputReserveInput {
	/** The route's real context window; zero or less when it reports none. */
	window: number;
	/** The turn's own output reserve, the one the automatic trigger counts. */
	turnReserve: number;
	/** The reserve that still leaves the wire a usable response on this window and route; see `admissibleOutputReserve`. */
	admissibleReserve: number;
	/** A configured chat.maxOutputTokens: the operator's reserve, refused by name rather than shrunk (bt-13). */
	hardReserve: boolean;
}

/**
 * The output reserve physical fit counts. Under 52,428 tokens an uncapped turn reserve is half the window, the figure
 * the automatic trigger counts too, so fit failed exactly where the trigger fired: every pass took the overflow path,
 * A1's no-gain skip and A3's S1 never ran, and the post-tool guard stopped requests the provider accepts (bt3 m2a).
 * There fit counts the admissible reserve, never more than the turn's, so it fails only above the trigger. A
 * configured chat.maxOutputTokens and every other window keep the turn reserve (ContextFold A5).
 */
export function fitOutputReserve(input: FitOutputReserveInput): number {
	if (input.hardReserve || !(input.window > 0) || input.window >= SMALL_WINDOW_TOKENS) return input.turnReserve;
	return Math.min(input.turnReserve, input.admissibleReserve);
}

/**
 * The cap on a chat-route compaction summary call's own output. Under 52,428 tokens it is the admissible reserve, or
 * a configured chat.maxOutputTokens above it, as fit counts (A5): a reasoning route asked its whole output limit, and
 * the summary request kept that much of a small window from the history it reads (bt-18). Every other window has
 * no cap, as today.
 */
export function summaryOutputCap(input: {
	window: number;
	admissibleReserve: number;
	configured: number | null;
}): number | undefined {
	if (!(input.window > 0) || input.window >= SMALL_WINDOW_TOKENS) return undefined;
	return Math.max(input.admissibleReserve, input.configured ?? 0);
}

/**
 * Where the next automatic fold would send the history it reads. `live` asks the summary inside the main route's
 * cached prefix, `portable` sends history to a separate summary request, `native` is the provider's own compaction,
 * `none` means no automatic fold fires.
 */
type FoldPath = "live" | "portable" | "native" | "none";

/** The fold planner's projection: the path, and pressure against the trigger in the same units (shares of the window). */
interface FoldProjection {
	readonly path: FoldPath;
	/** The next request's input as a share of the route's window, or of the compaction ceiling while that is unknown. */
	readonly pressure: number;
	/** The share at which the automatic fold fires, counting its reserve. */
	readonly trigger: number;
}

/** What the chat loop publishes that the projection reads: its live budget and its context ledger. */
export interface FoldPlannerView {
	inspectLiveBudget(): BudgetInspection;
	contextLedger(): {
		readonly compactionAuto: boolean;
		readonly compactionThreshold: number | null;
		readonly compactionCeilingTokens?: number | null;
		readonly compactionTrigger?: number | null;
	};
}

/**
 * Project the next automatic fold from the chat loop's published live budget, its context ledger's trigger and the
 * compaction settings. Null while the live budget is unavailable or only a persisted capture exists: the projection
 * is unknown. The path is the planner's own: native as the compaction flow enables it, live only when the live budget
 * reports the live-prefix request available. A live request the fold later refuses on price or fit, which cannot be
 * known ahead, takes the portable path then; this projection cannot see that and names it live.
 */
export function foldProjection(
	planner: FoldPlannerView,
	compaction: { readonly provider?: string | undefined; readonly slotted?: boolean },
): FoldProjection | null {
	const budget = planner.inspectLiveBudget();
	if (budget.status !== "available") return null;
	const { view } = budget;
	if (view.historical || view.inputTokens === null) return null;
	const ledger = planner.contextLedger();
	// Without a known window the fold fires under the compaction token ceiling, by the reserve its trigger counts.
	const window = view.effectiveWindow ?? ledger.compactionCeilingTokens ?? 0;
	const pressure = window > 0 ? view.inputTokens / window : 0;
	const unknown = view.effectiveWindow === null;
	const trigger = unknown ? (ledger.compactionTrigger ?? 1) : ledger.compactionThreshold;
	// On a known window a trigger of 0 (threshold 0 turns automatic compaction off, and a clamp can reach it) is no fold
	// either. On an unknown one it is a reserve larger than the ceiling, and the fold fires at any size.
	if (!ledger.compactionAuto || !(window > 0) || trigger === null || !(unknown || trigger > 0))
		return { path: "none", pressure, trigger: trigger ?? 1 };
	if (compaction.provider === "native" && !compaction.slotted && view.runtimeId === "openai-codex")
		return { path: "native", pressure, trigger };
	return { path: budget.livePrefixSummary?.() === true ? "live" : "portable", pressure, trigger };
}
