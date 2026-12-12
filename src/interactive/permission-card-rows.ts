// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The approval island's rows: the identity and target rows the reading views keep, the island face (verdict, exact
 * call, reason, facts, buttons), and the back of the island the terms key turns to.
 */

import { formatCountdown } from "../core/format-time.js";
import { tierPolicy } from "../core/presentation-tier.js";
import {
	actionClassWords,
	dispatchPlanAct,
	dispatchPlanHeadline,
	MCP_SKILL_APPROVAL_RULE_ID,
	reversibilityWords,
	SESSION_CODE_CONSENT_RULE_ID,
	SHELL_EGRESS_RULE_ID,
	safetyNetRailText,
	TERMINAL_SURFACE_RULE_ID,
	UNREAD_COMMAND_EFFECT,
	unansweredWords,
} from "../core/views/approval-words.js";
import { SANDBOX_ESCAPE_RULE_ID } from "../domains/safety/sandbox-escape.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../engine/tui.js";
import { describeCallTarget } from "../lib/call-target/call-target.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import { COUNCIL_SYNTHESIS_LABEL } from "../session-control/council.js";
import { islandButtons, islandVerdict, wordCut } from "./decision-island.js";
import {
	headlineNamesTask,
	type PlanScope,
	type PlanSummary,
	planLimits,
	planRoute,
	planRouteSources,
	planScope,
	readDispatchPlan,
} from "./dispatch-plan-summary.js";
import { shellCommandRows, targetRows } from "./island-command.js";
import { mutationFactsLine, targetWithoutPayloadSize } from "./mutation-preview.js";
import { MUTATION_PREVIEW_KEY, permissionCopyKeyLabel, permissionKeyLabel } from "./permission-hint.js";
import type { CardCountdown } from "./permission-overlay-model.js";
import {
	escapeScopeWords,
	isFileMutationTool,
	isWorkerWindow,
	permissionChoices,
	permissionDecisionPresentation,
	permissionRiskTone,
	STOP_VERB,
	taskRowValue,
	workerGrantAuthority,
} from "./permission-overlay-model.js";
import type { Fact, PancodeTheme } from "./theme/index.js";
import { choiceRows, factRows, GLYPH, padAnsi, pancodeTheme, sectionRule, toneRole } from "./theme/index.js";

/** Cached parsed dispatch plan and write-boundary scope per card view so countdown ticks skip repeated realpathSync walks. */
const dispatchPlanCache = new WeakMap<
	ApprovalRequestView,
	{ text: string; cwd: string; plan: PlanSummary | null; scope: PlanScope | null }
>();

function cachedDispatchPlan(
	view: ApprovalRequestView,
	cwd: string,
): { plan: PlanSummary | null; scope: PlanScope | null } {
	if (view.artifact?.kind !== "dispatch-plan") return { plan: null, scope: null };
	const text = view.artifact.text;
	const hit = dispatchPlanCache.get(view);
	if (hit !== undefined && hit.text === text && hit.cwd === cwd) return { plan: hit.plan, scope: hit.scope };
	const plan = readDispatchPlan(text);
	const scope = plan === null ? null : planScope(plan, cwd);
	dispatchPlanCache.set(view, { text, cwd, plan, scope });
	return { plan, scope };
}

/** The sealed plan text as rows, each field line wrapped on its own. */
export function planTextRows(text: string, width: number): string[] {
	return text.split(/\r?\n/u).flatMap((value) => {
		if (value.length <= width) return [value];
		const lines: string[] = [];
		let remaining = value;
		while (remaining.length > width) {
			const whitespace = remaining.slice(0, width + 1).lastIndexOf(" ");
			const cut = whitespace >= Math.floor(width / 2) ? whitespace : width;
			lines.push(remaining.slice(0, cut));
			remaining = `    ${remaining.slice(cut).trimStart()}`;
		}
		lines.push(remaining);
		return lines;
	});
}

/** A label keeps its value's row at every width so a window edge never strands a lone label on a 40-column card. */
export const CARD_FACT_ROWS = { stack: "never" } as const;

export const ARTIFACT_TITLES: Readonly<Record<NonNullable<ApprovalRequestView["artifact"]>["kind"], string>> = {
	"dispatch-plan": "Resolved dispatch plan",
	"fleet-run": "Playbook run plan",
	"settings-change": "Settings change",
	"mcp-skill": "MCP skill",
};

function alignedFacts(theme: PancodeTheme, facts: ReadonlyArray<Fact>, width: number): string[] {
	if (facts.length === 0) return [];
	const labelWidth = facts.reduce((max, fact) => Math.max(max, visibleWidth(fact.label)), 0);
	return factRows(
		theme,
		facts.map((fact) => ({ ...fact, label: fact.label.padEnd(labelWidth) })),
		width,
		CARD_FACT_ROWS,
	);
}

function pushPlanSeries(
	facts: Fact[],
	label: string,
	series: { shared: string | null; perTask: ReadonlyArray<string | null> } | null,
): void {
	if (series === null) return;
	if (series.shared !== null) {
		facts.push({ label, value: series.shared });
		return;
	}
	for (const [index, value] of series.perTask.entries()) {
		if (value !== null) facts.push({ label: `${label} ${index + 1}`, value });
	}
}

/** One row per task: index, agent, the route when routes differ, and the task, cut with `…` to the row. */
function planTaskRows(theme: PancodeTheme, plan: PlanSummary, routesDiffer: boolean, width: number): string[] {
	const names = plan.members.map((member) => member.label ?? member.agent);
	const routes = plan.members.map(planRoute);
	const indexWidth = String(plan.members.length).length;
	const nameWidth = names.reduce((max, name) => Math.max(max, visibleWidth(name)), 0);
	const routeWidth = routesDiffer ? routes.reduce((max, route) => Math.max(max, visibleWidth(route)), 0) : 0;
	return plan.members.map((member, index) => {
		// A task every seat shares is the card's headline; the seat rows would only say it again.
		const task = headlineNamesTask(plan) ? "" : (member.task ?? plan.sharedTask ?? "").replace(/\s+/gu, " ").trim();
		const lead = `${theme.fg("annotation", String(index + 1).padStart(indexWidth))} ${padAnsi(names[index] ?? "", nameWidth)}`;
		const route = routesDiffer ? `  ${theme.fg("annotation", padAnsi(routes[index] ?? "", routeWidth))}` : "";
		const row = `${lead}${route}${task.length > 0 ? `  ${task}` : ""}`;
		return visibleWidth(row) <= width ? row : truncateToWidth(row, width, GLYPH.ellipsis, false);
	});
}

/** Card-face warning when changed git hooks kept the safety judge from deciding a worker's git call. */
const WORKER_HOOK_DRIFT_FACE_TEXT = "git hooks changed; only you decide this call; allowing accepts them";

/** The island face: who asks for what at what risk, the exact call, the agent's reason, and the answer buttons. */
export interface IslandParts {
	callRows: string[];
	verdict: string[];
	/** The call and the facts that change per call, in reading order: the window when the island is short. */
	body: string[];
	/** The answers as buttons, with the reading keys beside them when they fit. */
	buttons: string[];
	/** Whether the terms and inspect keys are on the button row, so the rail does not name them again. */
	readingOnCard: boolean;
}

/** `… +236 more characters, Alt+V shows all`: the cap `describeCallTarget` puts on a target that crosses the seam. */
const CUT_MARK = /\s(?:\u2026|\.\.\.) \+(\d+) more characters(?:, .*)?$/u;
/** A shell target's trailing `field=value` parts; the sandbox fields are what the verdict and the reason already say. */
const FIELD_PART = /^[\w.-]+=/u;
const SAID_ELSEWHERE = /^unsandboxed(?:_reason)?=/u;

/**
 * The exact call the island shows: the view's target whole. A main card's target is capped where it crosses the seam,
 * so the island reads the operator's own copy of the call through the same redacting formatter, uncapped.
 */
function islandTarget(view: ApprovalRequestView, invocation: (() => unknown) | undefined): string {
	const target = targetWithoutPayloadSize(view.target, view.mutation) ?? "";
	const args = CUT_MARK.test(target) ? invocation?.() : undefined;
	if (typeof args !== "object" || args === null || Array.isArray(args)) return target;
	const full = describeCallTarget(view.tool, args as Record<string, unknown>, undefined, Number.POSITIVE_INFINITY);
	return targetWithoutPayloadSize(full, view.mutation) ?? full;
}

/** A shell target split into the command and the call's other fields (`cwd=…`), which read as a quiet row under it. */
function splitShellFields(text: string): { command: string; fields: string[] } {
	const parts = text.split(` ${GLYPH.sep} `);
	let at = parts.length;
	while (at > 1 && FIELD_PART.test(parts[at - 1] ?? "")) at -= 1;
	return {
		command: parts.slice(0, at).join(` ${GLYPH.sep} `),
		fields: parts.slice(at).filter((part) => !SAID_ELSEWHERE.test(part)),
	};
}

function verdictAct(view: ApprovalRequestView, plan: PlanSummary | null): string {
	const ruleId = view.axis.kind === "net" ? view.axis.ruleId : null;
	if (view.escapeReason !== undefined || ruleId === SANDBOX_ESCAPE_RULE_ID)
		return "to run a command outside the sandbox";
	if (ruleId === SHELL_EGRESS_RULE_ID) return "network access for this session";
	if (ruleId === SESSION_CODE_CONSENT_RULE_ID) return "to run project test code this session";
	if (ruleId === TERMINAL_SURFACE_RULE_ID) return "to act on your terminal tabs";
	if (view.artifact?.kind === "mcp-skill" || ruleId === MCP_SKILL_APPROVAL_RULE_ID) {
		return "to approve and load an MCP skill";
	}
	if (view.artifact?.kind === "settings-change") return "to save a settings change";
	if (view.artifact?.kind === "fleet-run") return "to start a playbook run";
	if (view.artifact?.kind === "dispatch-plan") return dispatchPlanAct(plan);
	if (view.tool === "write" || view.tool === "edit") {
		const place =
			view.reach === "outside-workspace"
				? " outside this workspace"
				: view.reach === "workspace"
					? " in this workspace"
					: "";
		return `to ${view.tool} a file${place}`;
	}
	if (view.tool === "bash" || view.tool === "run_script" || view.tool === "verify") {
		if (view.actionClass === "destructive") return "to run a destructive command";
		if (view.actionClass === "git_destructive") return "to run a destructive git command";
		if (view.actionClass === "system_modify") return "to change system state";
		if (view.sandboxed === true) return "to run a sandboxed command";
		if (view.reach === "outside-workspace") return "to run a command outside this workspace";
		return "to run a command";
	}
	if (view.actionClass === "read") {
		return view.reach === "outside-workspace" ? "to read outside this workspace" : "to read files";
	}
	const infinitive = actionClassWords(view.actionClass, plan?.members.length ?? 1).replace(
		/^(runs|writes|reads|starts|changes|discards|deletes) /u,
		(_m, verb: string) => `${verb.slice(0, -1)} `,
	);
	return `to ${infinitive}`;
}

export function verdictRows(theme: PancodeTheme, view: ApprovalRequestView, width: number): string[] {
	const { plan } = cachedDispatchPlan(view, process.cwd());
	const tone = permissionRiskTone(view);
	const who = view.origin.kind === "worker" ? `Worker ${view.origin.agentId}` : "Panos";
	const left = theme.style("heading", `${who} wants ${verdictAct(view, plan)}.`, { bold: true });
	const verdict = islandVerdict(theme, left, tone, width);
	// What this call is known to do is why it earns its mark, so it stays beside the verdict in every view.
	const effects = (view.consequence ?? []).flatMap((line) => wrapTextWithAnsi(theme.fg(toneRole(tone), line), width));
	return [...verdict, ...effects];
}

/** Conversational answer-bar verbs, plus compact fallbacks for narrow widths. */
const BUTTON_LABEL: Readonly<Record<string, readonly [string, string]>> = {
	allow: ["Allow", "Allow"],
	// Enter on a standing grant opens its review; the ellipsis says another step follows.
	review: [`Allow${GLYPH.ellipsis}`, `Allow${GLYPH.ellipsis}`],
	"allow for this session": ["session", "session"],
	deny: ["deny", "deny"],
	[STOP_VERB]: ["end turn", "stop"],
};

/** The verdict and the exact call, which every view of the island keeps on top so no key answers an unnamed call. */
export function islandCallRows(
	theme: PancodeTheme,
	view: ApprovalRequestView,
	width: number,
	invocation?: () => unknown,
): string[] {
	const { plan } = cachedDispatchPlan(view, process.cwd());
	if (plan !== null) return targetRows(theme, dispatchPlanHeadline(plan), width);
	const target = islandTarget(view, invocation);
	const shell = view.tool === "bash";
	const { command, fields } = shell ? splitShellFields(target) : { command: target, fields: [] };
	return [
		...(command.length === 0 ? [] : shell ? shellCommandRows(theme, command, width) : targetRows(theme, command, width)),
		...(fields.length === 0 ? [] : wrapTextWithAnsi(theme.fg("annotation", fields.join(` ${GLYPH.sep} `)), width)),
	];
}

/**
 * The island face for the width inside its frame. Only what changes per call is here: the verdict, the exact call,
 * the agent's reason in one row, the facts of this call, and the answers. What every card of a kind says (the
 * standing warning, what each key does, the timer's terms) is on the back, behind the terms key.
 */
export function islandParts(
	view: ApprovalRequestView,
	width: number,
	advisory: string,
	mainTurn: boolean | undefined,
	inspectable: boolean,
	settling: boolean,
	invocation?: () => unknown,
	copyable = false,
	copyStatus: string | null = null,
): IslandParts {
	const theme = pancodeTheme();
	const inner = Math.max(8, Math.floor(width));
	const presentation = permissionDecisionPresentation(view);
	const policy = tierPolicy();
	const { plan, scope } = cachedDispatchPlan(view, process.cwd());
	const callRows = islandCallRows(theme, view, inner, invocation);
	// The agent's own account quoted directly in its voice; PanCode's net reason when the agent gave none.
	const hasEscapeReason = view.escapeReason !== undefined && view.escapeReason.length > 0;
	const reasonLine = hasEscapeReason
		? theme.style("annotation", wordCut(view.escapeReason ?? "", inner, true), { italic: true })
		: view.netReason !== undefined && view.netReason.length > 0
			? theme.style("annotation", wordCut(view.netReason, inner))
			: "";
	const facts: Fact[] = [];
	if (view.escapeScope !== undefined) {
		facts.push({ label: "session", value: escapeScopeWords(view.escapeScope.label) });
	}
	if (view.workerGrant?.authority !== "operator" && view.workerGrant?.fromJudge === true) {
		facts.push({ label: "hooks", value: WORKER_HOOK_DRIFT_FACE_TEXT, tone: "warning" });
	}
	if (view.mutation !== undefined) facts.push({ label: "change", value: mutationFactsLine(view.mutation) });
	else if (view.origin.kind === "worker" && isFileMutationTool(view.tool)) {
		facts.push({
			label: "mutation",
			value:
				"no local preview: this call's arguments stay inside the worker, so you are approving the target without inspecting the change.",
		});
	}
	if (scope !== null)
		facts.push({ label: "scope", value: scope.text, ...(scope.outside ? { tone: "error" as const } : {}) });
	if (plan !== null) {
		const routeSources = planRouteSources(plan);
		// Council plans include one entry per round plus the synthesis judge; count distinct debating seats only (#62).
		const councilSeats =
			plan.topology === "council"
				? [
						...new Map(
							plan.members
								.filter((member) => member.label !== COUNCIL_SYNTHESIS_LABEL)
								.map((member) => [member.label ?? member.agent, member]),
						).values(),
					]
				: [];
		const resolvedRoutes = councilSeats.map(planRoute).filter((route) => route.length > 0);
		const allSameModel =
			councilSeats.length > 1 && resolvedRoutes.length === councilSeats.length && new Set(resolvedRoutes).size === 1;
		if (allSameModel) {
			const sameModelNote = `all ${councilSeats.length} seats resolve to the same model (${resolvedRoutes[0]})`;
			facts.push({
				label: "route",
				value: routeSources.shared !== null ? `${sameModelNote}; ${routeSources.shared}` : sameModelNote,
				tone: "warning",
			});
		}
		if (!allSameModel || routeSources.shared === null) {
			pushPlanSeries(facts, "route", routeSources);
		}
		pushPlanSeries(facts, "limits", planLimits(plan));
		if (plan.cost != null) facts.push({ label: "cost", value: plan.cost });
		if (plan.deadline != null) facts.push({ label: "deadline", value: plan.deadline });
		if (policy.toolArgRow) {
			for (const [index, member] of plan.members.entries()) {
				for (const value of member.forecasts) facts.push({ label: `forecast ${index + 1}`, value });
			}
		}
	} else if (view.task?.dispatch !== undefined) {
		facts.push({ label: "task", value: taskRowValue(view.task) });
	}
	// The one line no part of the harness acted on, dimmed and last.
	if (advisory.length > 0) facts.push({ label: "advisory", value: advisory, tone: "muted" });
	const details = [
		...(reasonLine.length > 0 ? [reasonLine] : []),
		...alignedFacts(theme, facts, inner),
		...(plan === null ? [] : planTaskRows(theme, plan, scope?.routesDiffer === true, inner)),
		...(view.artifact !== undefined && plan === null
			? [sectionRule(theme, inner, ARTIFACT_TITLES[view.artifact.kind]), ...planTextRows(view.artifact.text, inner)]
			: []),
		...(copyStatus !== null ? wrapTextWithAnsi(theme.fg("annotation", copyStatus), inner) : []),
	];
	const body = [...callRows, ...(callRows.length && details.length ? [""] : []), ...details];
	// Enter does nothing for a moment after the island opens.
	const choices = permissionChoices(view, presentation, mainTurn).map((choice) =>
		settling && choice.key === "Enter" ? { ...choice, dimmed: true } : choice,
	);
	const copyKey = copyable ? permissionCopyKeyLabel() : null;
	const buttons = islandButtons(
		theme,
		choices.map((choice) => ({
			label: BUTTON_LABEL[choice.verb] ?? [choice.verb, choice.verb],
			key: choice.key,
			...(choice.dimmed === true ? { dimmed: true } : {}),
			...(choice.tone === "error" ? { tone: "error" as const } : {}),
		})),
		permissionRiskTone(view),
		[
			...(copyKey !== null ? [{ key: copyKey, verb: "copy" }] : []),
			...(inspectable
				? [{ key: permissionKeyLabel(MUTATION_PREVIEW_KEY), verb: view.mutation !== undefined ? "diff" : "raw" }]
				: []),
		],
		inner,
	);
	return {
		callRows,
		verdict: verdictRows(theme, view, inner),
		body,
		buttons: buttons.rows,
		readingOnCard: buttons.readingOnCard,
	};
}

/**
 * What the timer on the island's edge does, in words, from the same deadline the edge drains this frame. It says only
 * what is true: a held main call has no limit, a held worker window still ends at its ceiling, and a window that runs
 * inside the worker is one no key here reaches.
 */
function timerWords(view: ApprovalRequestView, countdown: CardCountdown): string {
	if (countdown === null) return "";
	if (countdown === "held") return "No time limit now.";
	const worker = view.workerFallback === "fail" ? "worker-fail" : "worker-deny";
	if (isWorkerWindow(countdown)) {
		const unanswered = unansweredWords(formatCountdown(countdown.remainingMs), worker);
		return countdown.held ? `Extended for you. ${unanswered}` : `${unanswered} Any key holds the card.`;
	}
	if (view.origin.kind === "worker") return `${unansweredWords(formatCountdown(countdown), worker)} No key pauses this.`;
	return `${unansweredWords(formatCountdown(countdown), "deny-continue")} Any key holds the card.`;
}

/**
 * The back of the island, above the standing terms: what each key does and the facts every card of a kind repeats,
 * which the face leaves out.
 */
export function islandBackRows(
	theme: PancodeTheme,
	view: ApprovalRequestView,
	width: number,
	mainTurn: boolean | undefined,
	countdown: CardCountdown,
): string[] {
	const presentation = permissionDecisionPresentation(view);
	const facts: Fact[] = [];
	if (
		(view.tool === "bash" || view.tool === "run_script") &&
		view.artifact === undefined &&
		view.consequence === undefined
	) {
		facts.push({ label: "effect", value: UNREAD_COMMAND_EFFECT });
	}
	if (view.netReason !== undefined && view.netReason.length > 0) facts.push({ label: "why", value: view.netReason });
	if (view.escapeReason !== undefined) facts.push({ label: "agent says", value: view.escapeReason, tone: "muted" });
	facts.push({
		label: "asked under",
		value: view.axis.kind === "net" ? safetyNetRailText(view.axis.ruleId) : `${view.axis.level} autonomy`,
	});
	if (presentation.reversibility === "limited" || presentation.reversibility === "unknown") {
		facts.push({ label: "undo", value: reversibilityWords(presentation.reversibility) });
	}
	if (view.origin.kind === "worker") {
		facts.push({ label: "asked by", value: `worker ${view.origin.agentId} (run ${view.origin.runId})` });
	}
	const authority = workerGrantAuthority(view);
	if (authority !== null) facts.push({ label: "authority", value: authority });
	// The first Esc closes these terms. Only the next Esc reaches the call.
	const choices = permissionChoices(view, presentation, mainTurn).map((choice) =>
		choice.key === "Esc" ? { ...choice, key: "Esc twice" } : choice,
	);
	return [
		...choiceRows(theme, choices, width),
		...wrapTextWithAnsi(theme.fg("decisionExplanation", timerWords(view, countdown)), width),
		...alignedFacts(theme, facts, width),
	];
}
