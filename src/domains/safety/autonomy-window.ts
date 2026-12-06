// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The autonomous window (ob-yolo D6): how far yolo runs on its own before it
 * pauses for the operator. It counts tool calls, active turn time and cap tokens
 * (prompt growth and output in full, carried prefix at one tenth, `callCapUsage`)
 * since the operator last spoke, across every continuation PanCode sends itself,
 * and latches a halt when one passes its cap or the safety judge escalates.
 * The latch holds until the operator speaks or resumes; until then every
 * automatic continuation is refused.
 *
 * Counting happens only while `caps()` is non-null, which the host makes true
 * at yolo alone. The window is in memory and per session: a new session, or a
 * new operator prompt, starts a fresh one.
 */

import { formatCount } from "../../core/format-time.js";
import type { EventPayload } from "../../core/telemetry/events.js";
import { describeCallTarget } from "../../lib/call-target/call-target.js";
import { createRedactionTally, redactSecretsText } from "../../lib/secrets/redact.js";
import { isSecretArgKey, redactQuotedSecrets, redactSecretString } from "../../lib/secrets/redaction.js";
import type { ClassifierCall } from "./action-classifier.js";
import type { SafetyDecision } from "./contract.js";

/** The `outcomeDetail` and abort reason prefix of a cap halt. */
export const AUTONOMOUS_CAP_REASON = "autonomous-cap";
/** The `outcomeDetail` and abort reason prefix of a judge-streak halt. */
const JUDGE_STREAK_REASON = "judge-streak";
/**
 * The `outcomeDetail`, abort reason prefix and run cause of a decision-gate halt (exploration design X7): an
 * unattended streak of read-only calls that kept reading after every note and two refused rounds.
 */
export const EXPLORATION_STALLED_REASON = "exploration_stalled";
/** The abort reason carried when a yolo turn rolls over at its per-turn call or observation budget (item 286). */
export const BUDGET_ROLL_REASON = "budget-roll";
/** Typed abort reasons carried on tool-boundary autonomy/budget halts (items 238, 247, 286). */
export type AutonomyBoundaryAbortReason =
	| typeof AUTONOMOUS_CAP_REASON
	| typeof EXPLORATION_STALLED_REASON
	| typeof BUDGET_ROLL_REASON;
/** A headless run a cap paused exits as a spend ceiling does. */
export const AUTONOMOUS_CAP_EXIT_CODE = 4;
/** A headless run the judge's block streak ended exits as a permission refusal does. */
export const AUTONOMY_JUDGE_STREAK_EXIT_CODE = 3;

type AutonomousCapKind = "calls" | "minutes" | "tokens";
type AutonomyHaltKind = AutonomousCapKind | "judge" | "exploration";

/** Each cap is a positive limit or 0 for off. */
export interface AutonomousCaps {
	toolCalls: number;
	minutes: number;
	tokens: number;
}

interface AutonomyUsage {
	toolCalls: number;
	activeMs: number;
	/** Cap tokens: prompt growth and output in full, carried prefix at one tenth (`callCapUsage`). */
	tokens: number;
}

export interface AutonomyHalt {
	kind: AutonomyHaltKind;
	/** The cap that tripped; absent for a judge streak or a decision-gate stall. */
	limit?: number;
	/** One clause naming what stopped the run, for notices and summaries. */
	detail: string;
	usage: AutonomyUsage;
}

export type OpenDecisionKind = EventPayload<"autonomy.open_decision">["kind"];

/** A call yolo refused because it needed the operator (ob-yolo D7), kept for the end of the run. */
export interface OpenDecision {
	seq: number;
	tool: string;
	/** The command or target, clipped and with credentials scrubbed, as worker refusals name it. */
	command: string;
	kind: OpenDecisionKind;
	rule?: string;
}

/** Open decisions a session keeps; older ones are counted, not listed. */
export const OPEN_DECISION_LIMIT = 50;
const OPEN_DECISION_COMMAND_MAX_CHARS = 200;

/** The audit `run --output-format stream-json` (its `autonomy` frame) and the exit summary read: the window, its halt and the open decisions. */
export interface AutonomyReport {
	confinement: "contained" | "unconfined";
	caps: AutonomousCaps;
	usage: AutonomyUsage;
	halted: { kind: AutonomyHaltKind; detail: string } | null;
	openDecisions: OpenDecision[];
	openDecisionsOmitted: number;
}

type AutonomyEventName =
	| "autonomy.entered"
	| "autonomy.open_decision"
	| "autonomy.cap_reached"
	| "autonomy.resumed"
	| "autonomy.ended";
type AutonomyEmit = <K extends AutonomyEventName>(name: K, payload: EventPayload<K>, sessionId: string | null) => void;

/** What the footer shows of the window at yolo. */
export interface AutonomyStatus {
	usage: AutonomyUsage;
	/** Tool calls the running turn made against the per-turn soft budget, which the window's cap does not show. */
	turn?: { toolCalls: number; budget: number };
	caps: AutonomousCaps;
	halted: AutonomyHalt | null;
	/** Whether the main session's shell runs under an OS sandbox backend. */
	osSandbox: boolean;
}

export interface AutonomyWindow {
	/** One settled main-session tool call. A call excluded from the cap still counts toward this turn's meter. */
	toolCall(options?: { countTowardsCap?: boolean }): void;
	/** Settled main-session tool calls since the turn started, counted at yolo only. */
	turnToolCalls(): number;
	/** Usage one settled main-session model call reported (`call.settled` payload.usage). */
	tokens(usage: unknown): void;
	turnStarted(): void;
	turnSettled(): void;
	/**
	 * Halt for a reason outside the caps: the judge's escalation, or the read-streak decision gate's stall (X7). With
	 * `afterBlock` the halt waits for the block that crossed the line to be recorded as an open decision, or for that
	 * call to settle, so the notice names it; the turn settling, the operator speaking or a new session drops it.
	 */
	haltFor(kind: "judge" | "exploration", detail: string, afterBlock?: boolean): void;
	halted(): AutonomyHalt | null;
	/** The operator spoke or resumed: a fresh window, and the halt it cleared if any. */
	reopen(): AutonomyHalt | null;
	/** Usage so far, with the open turn's time included. */
	usage(): AutonomyUsage;
	/** The caps that apply now, or null when nothing is counted. */
	caps(): AutonomousCaps | null;
	/** A call refused because it needed the operator; ignored below yolo. */
	openDecision(entry: Omit<OpenDecision, "seq">): void;
	/** The session's open decisions; `sinceReopen` keeps those since the operator last spoke. */
	openDecisions(sinceReopen?: boolean): OpenDecision[];
	/**
	 * The audit so far, or null when yolo never ran in this session; `sinceReopen` as for `openDecisions`. Its usage is
	 * the current window's since a reopen, and otherwise every window this process ran, across reopens and sessions.
	 */
	report(sinceReopen?: boolean): AutonomyReport | null;
	/** The process is ending, its turns settled: journal how the yolo stretch ended. Nothing reopens it after. */
	end(): void;
}

export interface AutonomyWindowDeps {
	caps: () => AutonomousCaps | null;
	onHalt: (halt: AutonomyHalt) => void;
	/** The session the counts belong to; a change starts a fresh window. */
	session?: () => string | null;
	now?: () => number;
	confinement?: () => "contained" | "unconfined";
	/** Journals the `autonomy.*` events for the session they belong to. */
	emit?: AutonomyEmit;
}

const MINUTE_MS = 60_000;

export function createAutonomyWindow(deps: AutonomyWindowDeps): AutonomyWindow {
	const now = deps.now ?? (() => performance.now());
	let session: string | null = deps.session?.() ?? null;
	let toolCalls = 0;
	let turnToolCalls = 0;
	let tokens = 0;
	let previousPrompt: number | null = null;
	let activeMs = 0;
	let turnStart: number | null = null;
	/** What earlier windows of this process spent: an operator's word or a session change starts a window, not a visit. */
	const banked: AutonomyUsage = { toolCalls: 0, activeMs: 0, tokens: 0 };
	let halt: AutonomyHalt | null = null;
	let entered = false;
	let seq = 0;
	let reopenedAt = 0;
	let omitted = 0;
	let pendingJudge: string | null = null;
	// A halt latched mid-turn, journaled once the stop it raised lands: a cap stop lets the round's started tool
	// calls finish, so the record counts them as the run's report does (bt-26 N2f).
	let unjournaled: AutonomyHalt | null = null;
	let closed = false;
	const decisions: OpenDecision[] = [];
	const emit: AutonomyEmit = (name, payload, sessionId) => {
		if (!closed) deps.emit?.(name, payload, sessionId);
	};
	const confinement = (): "contained" | "unconfined" => deps.confinement?.() ?? "contained";
	const ended = (reason: EventPayload<"autonomy.ended">["reason"], sessionId: string | null): void => {
		journalHalt();
		if (!entered) return;
		entered = false;
		emit("autonomy.ended", { reason, ...usage(), openDecisions: seq }, sessionId);
	};

	const clear = (): void => {
		const spent = usage();
		banked.toolCalls += spent.toolCalls;
		banked.activeMs += spent.activeMs;
		banked.tokens += spent.tokens;
		toolCalls = 0;
		tokens = 0;
		previousPrompt = null;
		activeMs = 0;
		turnStart = turnStart === null ? null : now();
		halt = null;
		pendingJudge = null;
		unjournaled = null;
	};
	const follow = (): void => {
		if (deps.session === undefined) return;
		const current = deps.session();
		if (current === session) return;
		ended("session-changed", session);
		session = current;
		clear();
		decisions.length = 0;
		seq = reopenedAt = omitted = 0;
	};
	const usage = (): AutonomyUsage => ({
		toolCalls,
		tokens,
		activeMs: Math.round(activeMs + (turnStart === null ? 0 : Math.max(0, now() - turnStart))),
	});
	function journalHalt(): void {
		const next = unjournaled;
		if (next === null) return;
		unjournaled = null;
		emit(
			"autonomy.cap_reached",
			{ kind: next.kind, ...(next.limit !== undefined ? { limit: next.limit } : {}), ...usage(), openDecisions: seq },
			session,
		);
	}
	const latch = (next: AutonomyHalt): void => {
		if (halt !== null) return;
		halt = next;
		unjournaled = next;
		if (turnStart === null) journalHalt();
		deps.onHalt(next);
	};
	const check = (caps: AutonomousCaps): void => {
		if (halt !== null) return;
		const used = usage();
		if (caps.toolCalls > 0 && used.toolCalls >= caps.toolCalls) {
			latch({ kind: "calls", limit: caps.toolCalls, detail: `${caps.toolCalls}-call cap`, usage: used });
		} else if (caps.tokens > 0 && used.tokens >= caps.tokens) {
			latch({ kind: "tokens", limit: caps.tokens, detail: `${formatCount(caps.tokens)}-token cap`, usage: used });
		} else if (caps.minutes > 0 && used.activeMs >= caps.minutes * MINUTE_MS) {
			latch({ kind: "minutes", limit: caps.minutes, detail: `${caps.minutes}-minute cap`, usage: used });
		}
	};
	const counting = (): AutonomousCaps | null => {
		follow();
		const caps = deps.caps();
		if (caps === null) ended("left-yolo", session);
		// Session-scoped events need their session; the first turn opens one.
		else if (!entered && !closed && session !== null) {
			entered = true;
			emit(
				"autonomy.entered",
				{ confinement: confinement(), capToolCalls: caps.toolCalls, capMinutes: caps.minutes, capTokens: caps.tokens },
				session,
			);
		}
		return caps;
	};
	const flushJudge = (): void => {
		if (pendingJudge === null) return;
		const detail = pendingJudge;
		pendingJudge = null;
		latch({ kind: "judge", detail, usage: usage() });
	};

	return {
		toolCall({ countTowardsCap = true } = {}) {
			const caps = counting();
			if (caps === null) return;
			turnToolCalls += 1;
			if (countTowardsCap) toolCalls += 1;
			flushJudge();
			if (countTowardsCap) check(caps);
		},
		turnToolCalls: () => turnToolCalls,
		tokens(callUsage) {
			const caps = counting();
			if (caps === null) return;
			const { tokens: count, prompt } = callCapUsage(callUsage, previousPrompt);
			if (prompt !== null) previousPrompt = prompt;
			if (count <= 0) return;
			tokens += count;
			check(caps);
		},
		turnStarted() {
			counting();
			turnToolCalls = 0;
			if (turnStart === null) turnStart = now();
		},
		// Time accrues here but is checked at the next call event, so a pause
		// always cancels a running turn and never lands between turns.
		turnSettled() {
			follow();
			pendingJudge = null;
			if (turnStart === null) return;
			if (deps.caps() !== null) activeMs += Math.max(0, now() - turnStart);
			turnStart = null;
			journalHalt();
		},
		haltFor(kind, detail, afterBlock = false) {
			if (counting() === null || halt !== null) return;
			if (afterBlock) pendingJudge = detail;
			else latch({ kind, detail, usage: usage() });
		},
		halted() {
			follow();
			return deps.caps() === null ? null : halt;
		},
		reopen() {
			follow();
			journalHalt();
			const cleared = halt;
			clear();
			reopenedAt = seq;
			if (cleared !== null) emit("autonomy.resumed", { cleared: cleared.kind }, session);
			return cleared;
		},
		usage() {
			follow();
			return usage();
		},
		caps: () => counting(),
		openDecision(entry) {
			if (counting() === null) return;
			seq += 1;
			const recorded: OpenDecision = { ...entry, seq };
			decisions.push(recorded);
			if (decisions.length > OPEN_DECISION_LIMIT) {
				decisions.shift();
				omitted += 1;
			}
			emit(
				"autonomy.open_decision",
				{
					tool: recorded.tool,
					kind: recorded.kind,
					...(recorded.rule !== undefined ? { rule: recorded.rule } : {}),
					seq,
					command: recorded.command,
				},
				session,
			);
			if (recorded.kind === "judge-block") flushJudge();
		},
		openDecisions(sinceReopen = false) {
			follow();
			return decisions.filter((entry) => !sinceReopen || entry.seq > reopenedAt);
		},
		report(sinceReopen = false) {
			follow();
			const caps = deps.caps();
			if (caps === null && !entered && seq === 0) return null;
			const window = usage();
			return {
				confinement: confinement(),
				caps: caps ?? { toolCalls: 0, minutes: 0, tokens: 0 },
				usage: sinceReopen
					? window
					: {
							toolCalls: banked.toolCalls + window.toolCalls,
							activeMs: banked.activeMs + window.activeMs,
							tokens: banked.tokens + window.tokens,
						},
				halted: halt === null ? null : { kind: halt.kind, detail: halt.detail },
				openDecisions: decisions.filter((entry) => !sinceReopen || entry.seq > reopenedAt),
				openDecisionsOmitted: sinceReopen ? Math.max(0, omitted - reopenedAt) : omitted,
			};
		},
		end() {
			follow();
			pendingJudge = null;
			ended(halt === null ? "shutdown" : autonomyHaltReason(halt), session);
			closed = true;
		},
	};
}

/** The reason a halt is journaled, aborted and reported under, by kind. */
export function autonomyHaltReason(
	halt: Pick<AutonomyHalt, "kind">,
): typeof AUTONOMOUS_CAP_REASON | typeof JUDGE_STREAK_REASON | typeof EXPLORATION_STALLED_REASON {
	return halt.kind === "judge"
		? JUDGE_STREAK_REASON
		: halt.kind === "exploration"
			? EXPLORATION_STALLED_REASON
			: AUTONOMOUS_CAP_REASON;
}

/** Settings to caps: the window runs at yolo alone, contained or unconfined; all caps 0 still latches a judge halt. */
export function autonomousCaps(
	level: string,
	limits: { autonomousToolCalls: number; autonomousMinutes: number; autonomousTokens: number },
): AutonomousCaps | null {
	if (level !== "yolo") return null;
	return { toolCalls: limits.autonomousToolCalls, minutes: limits.autonomousMinutes, tokens: limits.autonomousTokens };
}

/** Weight of carried prefix tokens in the autonomous token cap (cw-2, item 291). */
const CARRIED_PREFIX_CAP_WEIGHT = 0.1;

/**
 * Cap tokens for one settled call: growth over `previousPrompt` and output in full, carried prefix at
 * `CARRIED_PREFIX_CAP_WEIGHT` (first call without `previousPrompt` carries `cacheRead`; total-only counts in full).
 */
function callCapUsage(usage: unknown, previousPrompt: number | null): { tokens: number; prompt: number | null } {
	if (usage === null || typeof usage !== "object") return { tokens: 0, prompt: null };
	const read = (field: string): number => {
		const fact = (usage as Record<string, unknown>)[field];
		const n = fact !== null && typeof fact === "object" ? (fact as { value?: unknown }).value : undefined;
		return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
	};
	const input = read("input");
	const cacheRead = read("cacheRead");
	const cacheWrite = read("cacheWrite");
	const output = read("output");
	const prompt = input + cacheRead + cacheWrite;
	if (prompt === 0 && output === 0) return { tokens: Math.round(read("total")), prompt: null };
	const carried = Math.min(prompt, previousPrompt ?? cacheRead);
	return {
		tokens: Math.round(prompt - carried + carried * CARRIED_PREFIX_CAP_WEIGHT + output),
		prompt: prompt > 0 ? prompt : null,
	};
}

/** Name a refused call for the operator: credentials scrubbed by key and by value shape, then clipped to 200 characters. */
export function describeOpenDecision(
	call: ClassifierCall,
	decision: SafetyDecision,
	kind: OpenDecisionKind,
	rule?: string,
): Omit<OpenDecision, "seq"> {
	const args =
		call.args === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(call.args).map(([key, value]) => [
						key,
						typeof value === "string" ? redactQuotedSecrets(value, isSecretArgKey) : value,
					]),
				);
	const policyCommand = decision.policy?.command;
	const raw =
		policyCommand !== undefined
			? redactQuotedSecrets(policyCommand, isSecretArgKey)
			: describeCallTarget(call.tool, args);
	const scrubbed = redactSecretsText(redactSecretString(raw.trim()), createRedactionTally());
	const clipped =
		scrubbed.length <= OPEN_DECISION_COMMAND_MAX_CHARS
			? scrubbed
			: `${scrubbed.slice(0, OPEN_DECISION_COMMAND_MAX_CHARS)}…`;
	const named =
		rule ??
		(decision.kind === "ask" ? decision.confirmationRuleId : undefined) ??
		decision.policy?.ruleId ??
		decision.policy?.reasonCode;
	return {
		tool: call.tool,
		command: clipped.length > 0 ? clipped : "(no command)",
		kind,
		...(named !== undefined ? { rule: named } : {}),
	};
}

/** One numbered line per open decision, for notices and summaries. */
export function formatOpenDecision(entry: OpenDecision): string {
	return `${entry.seq}) ${entry.tool} \`${entry.command}\` (${entry.kind}${entry.rule !== undefined ? `, rule ${entry.rule}` : ""})`;
}

/** The decisions a halt notice lists, then how many it left out. */
function openDecisionsClause(open: ReadonlyArray<OpenDecision>, list: boolean): string {
	if (open.length === 0) return "";
	const noun = open.length === 1 ? "open decision" : "open decisions";
	if (!list) return ` ${open.length} ${noun} left for you.`;
	const shown = open.slice(-10);
	const more = open.length > shown.length ? `; ${open.length - shown.length} more` : "";
	return ` Left for you (${open.length} ${noun}): ${shown.map(formatOpenDecision).join("; ")}${more}.`;
}

/**
 * The pause notice names the way to resume on the operator's surface. A judge-streak
 * end lists the open decisions it leaves (ob-yolo D4); a cap counts them.
 */
export function autonomyHaltNotice(
	halt: AutonomyHalt,
	surface: "interactive" | "headless" | "acp" = "interactive",
	open: ReadonlyArray<OpenDecision> = [],
): string {
	const left = openDecisionsClause(open, halt.kind === "judge");
	const used = halt.usage;
	const spent = `${used.toolCalls} tool calls, ${Math.round(used.activeMs / MINUTE_MS)} min, ${formatCount(used.tokens)} cap tokens`;
	if (surface === "headless") {
		const what =
			halt.kind === "judge"
				? `${JUDGE_STREAK_REASON}: the safety judge blocked too many calls (${halt.detail}), so YOLO ended the run`
				: halt.kind === "exploration"
					? `${EXPLORATION_STALLED_REASON}: ${halt.detail}, so YOLO ended the run`
					: `${AUTONOMOUS_CAP_REASON}: YOLO paused at the ${halt.detail}`;
		return `${what} after ${spent}; review it, then \`pancode run --continue "<prompt>"\` resumes with a fresh window${left === "" ? "" : `.${left}`}`;
	}
	if (halt.kind === "judge") {
		if (surface === "acp")
			return `YOLO paused: the safety judge blocked too many calls (${halt.detail}). A new message continues and turns review back on.${left}`;
		return `YOLO paused: the safety judge blocked too many calls (${halt.detail}). Enter on an empty prompt continues and turns review back on; a new message also continues.${left}`;
	}
	if (halt.kind === "exploration") {
		if (surface === "acp")
			return `YOLO paused: ${halt.detail} (${spent}). Send the decision or the next step; a new message continues with a fresh streak.${left}`;
		return `YOLO paused: ${halt.detail} (${spent}). Send the decision or the next step; Enter on an empty prompt continues with a fresh streak.${left}`;
	}
	const again =
		halt.kind === "calls"
			? `another ${halt.limit} calls`
			: halt.kind === "tokens"
				? `another ${formatCount(halt.limit ?? 0)} cap tokens`
				: `another ${halt.limit} minutes`;
	if (surface === "acp") return `YOLO paused: ${halt.detail} (${spent}). A new message continues for ${again}.${left}`;
	return `YOLO paused: ${halt.detail} (${spent}). Enter on an empty prompt continues for ${again}; a new message also continues.${left}`;
}

/**
 * The headless run's closing notice. The halt's usage was taken when it latched, before the call that crossed the line
 * (or calls already in flight) settled, so the notice counts from the report the run ends with.
 */
export function headlessHaltNotice(halt: AutonomyHalt, report: AutonomyReport | null): string {
	return autonomyHaltNotice(
		report === null ? halt : { ...halt, usage: report.usage },
		"headless",
		report?.openDecisions,
	);
}
