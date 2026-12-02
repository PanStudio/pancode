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
	dispatchPlanHeadline,
	MCP_SKILL_APPROVAL_EFFECT_TEXT,
	MCP_SKILL_APPROVAL_RULE_ID,
	reversibilityWords,
	SHELL_EGRESS_EFFECT_TEXT,
	SHELL_EGRESS_RULE_ID,
	safetyNetRailText,
	UNREAD_COMMAND_EFFECT,
	unansweredWords,
} from "../core/views/approval-words.js";
import type { DecisionPresentation } from "../domains/safety/decision-presentation.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../engine/tui.js";
import { describeCallTarget } from "../lib/call-target/call-target.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import { CARD_GUTTER } from "./card.js";
import {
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
import { MUTATION_PREVIEW_KEY, PERMISSION_TERMS_KEY, permissionKeyLabel } from "./permission-hint.js";
import type { CardCountdown } from "./permission-overlay-model.js";
import {
	FUNCTION_GLYPH,
	HELD_WINDOW_WARNING_MS,
	isFileMutationTool,
	isWorkerWindow,
	permissionChoices,
	permissionDecisionPresentation,
	permissionRiskTone,
	RISK_MARK,
	workerGrantAuthority,
} from "./permission-overlay-model.js";
import type { Choice, Fact, PancodeTheme, Tone } from "./theme/index.js";
import {
	chip,
	chipRow,
	chipRows,
	choiceRows,
	commandBlock,
	factRows,
	functionText,
	GLYPH,
	padAnsi,
	pancodeTheme,
	sectionRule,
	toneRole,
	toolFunction,
} from "./theme/index.js";
import { keyName } from "./theme/labels.js";

/** The tool as the transcript draws it: its function glyph and its function color. */
function toolChip(theme: PancodeTheme, tool: string): string {
	const kind = toolFunction(tool);
	return functionText(theme, kind, `${FUNCTION_GLYPH[kind]} ${tool}`);
}

/** The axis that asked, in the words the parked row and the notice use. */
function axisText(view: ApprovalRequestView): string {
	return view.axis.kind === "net" ? safetyNetRailText(view.axis.ruleId) : `${view.axis.level} autonomy`;
}

/** What the call does, in words (`runs a command`), not its class name (`execute action`). */
function actionWords(view: ApprovalRequestView, workers = 1): string {
	if (view.axis.kind === "net" && view.axis.ruleId === SHELL_EGRESS_RULE_ID) return SHELL_EGRESS_EFFECT_TEXT;
	if (view.axis.kind === "net" && view.axis.ruleId === MCP_SKILL_APPROVAL_RULE_ID) return MCP_SKILL_APPROVAL_EFFECT_TEXT;
	return actionClassWords(view.actionClass, workers);
}

/**
 * The first row: the tool, the action class in its risk tone, and the rule
 * that fired. Everything an operator needs to place the ask before reading
 * the command. When the three do not fit the row, the rule moves to its own
 * fact row below rather than being clipped, and the tool and class wrap, so
 * nothing that explains the ask is ever cut.
 */
export function identityRow(
	theme: PancodeTheme,
	view: ApprovalRequestView,
	presentation: DecisionPresentation,
	width: number,
): { rows: string[]; ruleFact: Fact | null } {
	const risk = permissionRiskTone(view);
	const axisTone: Tone = presentation.semanticToken === "warning" ? "warning" : "muted";
	const kind = toolFunction(view.tool);
	const classWords = actionWords(view);
	// `write · write action` said the word twice. When the tool and its class
	// share the word, the tool chip alone carries it, in the risk tone, behind
	// the function glyph the transcript uses for that tool.
	const shared = view.actionClass === view.tool;
	const tool = shared
		? `${functionText(theme, kind, FUNCTION_GLYPH[kind])} ${theme.style(toneRole(risk), view.tool, { bold: true })}`
		: toolChip(theme, view.tool);
	const action = shared ? null : theme.style(toneRole(risk), classWords, { bold: true });
	const axis = chip(theme, axisText(view), axisTone);
	const full = chipRow(theme, [tool, action, axis], Number.POSITIVE_INFINITY);
	if (visibleWidth(full) <= width) return { rows: [full], ruleFact: null };
	// Tool and class wrap rather than clip when even they do not fit: in the
	// open inspection view nothing else names the class.
	return {
		rows: chipRows(theme, [tool, action], width),
		ruleFact: { label: "asked under", value: axisText(view), tone: axisTone },
	};
}

/**
 * The target in a gutter: the command or path in the strongest reading
 * color, folded at spaces and then at separators, never clipped, because the
 * last token of a path is the one that says what is touched.
 */
export function targetBlock(theme: PancodeTheme, target: string, risk: Tone, width: number): string[] {
	return commandBlock(theme, target, width, { tone: risk });
}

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

/** A sentence led by a status glyph, its later rows indented under the text rather than under the glyph. */
function hangingWrap(text: string, width: number): string[] {
	const rows = wrapTextWithAnsi(text, width);
	if (rows.length <= 1 || width < 12) return rows;
	return wrapTextWithAnsi(text, width - CARD_GUTTER.length).map((row, index) =>
		index === 0 ? row : `${CARD_GUTTER}${row}`,
	);
}

/** A target row whose next row is out of view, marked so it cannot be read as the end of the command. */
export function markContinued(row: string, width: number): string {
	return visibleWidth(row) + 1 + visibleWidth(GLYPH.ellipsis) <= width
		? `${row} ${GLYPH.ellipsis}`
		: truncateToWidth(row, width, GLYPH.ellipsis, false);
}

/** The sealed plan text as rows, each field line wrapped on its own. */
export function planTextRows(text: string, width: number): string[] {
	return text.split(/\r?\n/u).flatMap((line) => wrapArtifactLine(line, width));
}

function wrapArtifactLine(value: string, max: number): string[] {
	if (value.length <= max) return [value];
	const lines: string[] = [];
	let remaining = value;
	while (remaining.length > max) {
		const candidate = remaining.slice(0, max + 1);
		const whitespace = candidate.lastIndexOf(" ");
		const cut = whitespace >= Math.floor(max / 2) ? whitespace : max;
		lines.push(remaining.slice(0, cut));
		remaining = `    ${remaining.slice(cut).trimStart()}`;
	}
	lines.push(remaining);
	return lines;
}

/**
 * A label keeps its value's row at every width: a window edge between a label
 * and the value under it left a lone `rule` on the 40-column card.
 */
export const CARD_FACT_ROWS = { stack: "never" } as const;

/** The section title over each approval artifact's text. */
export const ARTIFACT_TITLES: Readonly<Record<NonNullable<ApprovalRequestView["artifact"]>["kind"], string>> = {
	"dispatch-plan": "Resolved dispatch plan",
	"fleet-run": "Playbook run plan",
	"settings-change": "Settings change",
	"mcp-skill": "MCP skill",
};

/**
 * The timer row, from the one deadline record the top rule also reads. It says only what is true: a held main call
 * has no limit, a held worker window still ends, and a window inside the worker is one no key reaches.
 */
function timerRows(
	theme: PancodeTheme,
	view: ApprovalRequestView,
	countdown: CardCountdown,
	hasDraft: boolean,
	width: number,
): string[] {
	if (countdown === null) return [];
	const answer = hasDraft ? "Enter allows once the composer draft is empty" : "Enter allows";
	// The card is the outermost layer, so its Esc is the one that denies.
	const escWords = "Esc denies";
	const workerOutcome = view.workerFallback === "fail" ? "worker-fail" : "worker-deny";
	if (countdown === "held") {
		return hangingWrap(theme.fg("annotation", `No time limit now. ${answer}, ${escWords}.`), width);
	}
	if (isWorkerWindow(countdown)) {
		const unanswered = unansweredWords(formatCountdown(countdown.remainingMs), workerOutcome);
		const sentence = countdown.held
			? `Extended for you. ${unanswered} ${answer}, ${escWords}.`
			: `${GLYPH.warn} ${unanswered} Any key holds the card.`;
		const tone = !countdown.held || countdown.remainingMs <= HELD_WINDOW_WARNING_MS ? "warning" : "annotation";
		return hangingWrap(theme.fg(tone, sentence), width);
	}
	if (view.origin.kind === "worker") {
		// The window runs inside the worker's process, so no key here can hold it.
		return hangingWrap(
			theme.fg(
				"warning",
				`${GLYPH.warn} ${unansweredWords(formatCountdown(countdown), workerOutcome)} No key pauses this.`,
			),
			width,
		);
	}
	return hangingWrap(
		theme.fg(
			"warning",
			`${GLYPH.warn} ${unansweredWords(formatCountdown(countdown), "deny-continue")} Any key holds the card.`,
		),
		width,
	);
}

/** One row per task: index, agent, the route when routes differ, and the task, cut with `…` to the row. */
function planTaskRows(theme: PancodeTheme, plan: PlanSummary, routesDiffer: boolean, width: number): string[] {
	const names = plan.members.map((member) => member.label ?? member.agent);
	const routes = plan.members.map(planRoute);
	const indexWidth = String(plan.members.length).length;
	const nameWidth = names.reduce((max, name) => Math.max(max, visibleWidth(name)), 0);
	const routeWidth = routesDiffer ? routes.reduce((max, route) => Math.max(max, visibleWidth(route)), 0) : 0;
	return plan.members.map((member, index) => {
		const task = (member.task ?? plan.sharedTask ?? "").replace(/\s+/gu, " ").trim();
		const lead = `${theme.fg("annotation", String(index + 1).padStart(indexWidth))} ${padAnsi(names[index] ?? "", nameWidth)}`;
		const route = routesDiffer ? `  ${theme.fg("annotation", padAnsi(routes[index] ?? "", routeWidth))}` : "";
		const row = `${lead}${route}${task.length > 0 ? `  ${task}` : ""}`;
		return visibleWidth(row) <= width ? row : truncateToWidth(row, width, GLYPH.ellipsis, false);
	});
}

/** The island face: who asks for what at what risk, the exact call, the agent's reason, and the answer buttons. */
export interface IslandParts {
	verdict: string[];
	/** The call and the facts that change per call, in reading order: the window when the island is short. */
	body: string[];
	/** The answers as buttons, the reading keys beside them when they fit, a note when Enter is held back, the timer. */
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

/** Where the ask came from, in the verdict's words: the rule that fired, or how far the call reaches. */
function verdictWhere(view: ApprovalRequestView): string {
	if (view.axis.kind === "net") return safetyNetRailText(view.axis.ruleId).replace(/^safety net: /u, "");
	if (view.escapeReason !== undefined) return "outside the sandbox";
	if (view.sandboxed === true) return "in the sandbox";
	if (view.reach === "workspace") return "in the workspace";
	if (view.reach === "outside-workspace") return "outside the workspace";
	if (view.exposure === "outward") return "beyond this machine";
	return "";
}

export function verdictRows(theme: PancodeTheme, view: ApprovalRequestView, width: number): string[] {
	const workers = cachedDispatchPlan(view, process.cwd()).plan?.members.length ?? 1;
	const who = view.origin.kind === "worker" ? `worker ${view.origin.agentId}` : "Panos";
	const where = verdictWhere(view);
	const tone = permissionRiskTone(view);
	const said = theme.style("heading", `${who} ${actionWords(view, workers)}`, { bold: true });
	const left =
		where.length === 0 ? said : `${said}${theme.fg("separator", ` ${GLYPH.sep} `)}${theme.fg("annotation", where)}`;
	const mark = theme.style(toneRole(tone), `${RISK_MARK[tone].glyph} ${RISK_MARK[tone].word}`, { bold: true });
	const gap = width - visibleWidth(left) - visibleWidth(mark);
	const verdict = gap >= 2 ? [`${left}${" ".repeat(gap)}${mark}`] : wrapTextWithAnsi(`${mark}  ${left}`, width);
	// What this call is known to do is why it earns its mark, so it stays beside the verdict in every view.
	const effects = (view.consequence ?? []).flatMap((line) => wrapTextWithAnsi(theme.fg(toneRole(tone), line), width));
	return [...verdict, ...effects];
}

/** One row of prose, cut after the last whole word that fits; the full text is on the back of the island. */
function wordCut(text: string, width: number): string {
	if (visibleWidth(text) <= width) return text;
	const head = truncateToWidth(text, Math.max(1, width - visibleWidth(GLYPH.ellipsis)), "", false);
	const space = head.lastIndexOf(" ");
	return `${space > 0 ? head.slice(0, space) : head}${GLYPH.ellipsis}`;
}

/** The button words; the keys beside them say how to press them. */
const BUTTON_LABEL: Readonly<Record<string, string>> = {
	allow: "Allow",
	"allow for this session": "Allow session",
	deny: "Deny",
	"deny and stop": "Stop",
};

/**
 * One answer as a button. The one Enter presses is lit by its background, never by a brighter word, so the default
 * reads as the default without any answer looking safer than another. A button Enter cannot press yet goes quiet.
 */
function button(theme: PancodeTheme, choice: Choice, lit: boolean): string {
	const label = BUTTON_LABEL[choice.verb] ?? choice.verb;
	const key = keyName(choice.key);
	if (theme.depth === "none")
		return theme.style("body", `[${lit ? GLYPH.cursor : " "}${label}  ${key} ]`, { bold: lit });
	const bg = lit ? "selectionBadge" : "selectionBackground";
	const quiet = choice.dimmed === true;
	return `${theme.paint(` ${label}  `, { fg: lit ? "onSelection" : quiet ? "annotation" : "body", bg, bold: !quiet })}${theme.paint(`${key} `, { fg: lit ? "onSelection" : "annotation", bg })}`;
}

function islandButtons(
	theme: PancodeTheme,
	choices: ReadonlyArray<Choice>,
	inspectable: boolean,
	held: string | null,
	width: number,
): { rows: string[]; readingOnCard: boolean } {
	const buttons = choices.map((choice) => button(theme, choice, choice.key === "Enter" && choice.dimmed !== true));
	const rows: string[] = [];
	let row = "";
	for (const part of buttons) {
		const joined = row.length === 0 ? part : `${row}  ${part}`;
		if (row.length > 0 && visibleWidth(joined) > width) {
			rows.push(row);
			row = part;
		} else row = joined;
	}
	rows.push(row);
	const reading = [
		`${theme.fg("decisionKey", keyName(permissionKeyLabel(PERMISSION_TERMS_KEY)))} ${theme.fg("keyboardHint", "terms")}`,
		...(inspectable
			? [
					`${theme.fg("decisionKey", keyName(permissionKeyLabel(MUTATION_PREVIEW_KEY)))} ${theme.fg("keyboardHint", "inspect")}`,
				]
			: []),
	].join(theme.fg("separator", ` ${GLYPH.sep} `));
	const last = rows[rows.length - 1] ?? "";
	const gap = width - visibleWidth(last) - visibleWidth(reading);
	const readingOnCard = gap >= 3;
	if (readingOnCard) rows[rows.length - 1] = `${last}${" ".repeat(gap)}${reading}`;
	return {
		rows: [...rows, ...(held === null ? [] : wrapTextWithAnsi(theme.fg("annotation", held), width))],
		readingOnCard,
	};
}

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
	// Until worker-full-cmd lands a worker's target can still arrive cut at the seam; the island says it is a prefix.
	const cut = CUT_MARK.exec(target);
	const text = cut === null ? target : target.slice(0, cut.index);
	const shell = view.tool === "bash";
	const { command, fields } = shell ? splitShellFields(text) : { command: text, fields: [] };
	return [
		...(command.length === 0 ? [] : shell ? shellCommandRows(theme, command, width) : targetRows(theme, command, width)),
		...(fields.length === 0 ? [] : wrapTextWithAnsi(theme.fg("annotation", fields.join(` ${GLYPH.sep} `)), width)),
		...(cut === null
			? []
			: wrapTextWithAnsi(theme.fg("annotation", `first ${cut.index} of ${cut.index + Number(cut[1])} characters`), width)),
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
	countdown: CardCountdown,
	hasDraft: boolean,
	mainTurn: boolean | undefined,
	inspectable: boolean,
	settling: boolean,
	invocation?: () => unknown,
): IslandParts {
	const theme = pancodeTheme();
	const inner = Math.max(8, Math.floor(width));
	const presentation = permissionDecisionPresentation(view);
	const policy = tierPolicy();
	const { plan, scope } = cachedDispatchPlan(view, process.cwd());
	const body = islandCallRows(theme, view, inner, invocation);
	// The agent's own account, in its words and marked as such; PanCode's reason when the agent gave none.
	const reason =
		view.escapeReason !== undefined && view.escapeReason.length > 0
			? `because ${GLYPH.quoteOpen}${view.escapeReason}${GLYPH.quoteClose}`
			: view.netReason !== undefined && view.netReason.length > 0
				? `why: ${view.netReason}`
				: "";
	const facts: Fact[] = [];
	if (view.mutation !== undefined) facts.push({ label: "change", value: mutationFactsLine(view.mutation) });
	if (scope !== null)
		facts.push({ label: "scope", value: scope.text, ...(scope.outside ? { tone: "error" as const } : {}) });
	const limits = plan === null ? null : planLimits(plan);
	const routes = plan === null ? null : planRouteSources(plan);
	if (routes !== null) {
		if (routes.shared !== null) facts.push({ label: "route", value: routes.shared });
		else
			for (const [index, value] of routes.perTask.entries())
				if (value !== null) facts.push({ label: `route ${index + 1}`, value });
	}
	if (limits !== null) {
		if (limits.shared !== null) facts.push({ label: "limits", value: limits.shared });
		else
			for (const [index, value] of limits.perTask.entries())
				if (value !== null) facts.push({ label: `limits ${index + 1}`, value });
	}
	if (plan?.cost != null) facts.push({ label: "cost", value: plan.cost });
	if (plan?.deadline != null) facts.push({ label: "deadline", value: plan.deadline });
	if (plan !== null && policy.toolArgRow) {
		for (const [index, member] of plan.members.entries()) {
			for (const value of member.forecasts) facts.push({ label: `forecast ${index + 1}`, value });
		}
	}
	// The one line no part of the harness acted on, dimmed and last.
	if (advisory.length > 0) facts.push({ label: "advisory", value: advisory, tone: "muted" });
	const labelWidth = facts.reduce((max, fact) => Math.max(max, visibleWidth(fact.label)), 0);
	const details = [
		...(reason.length > 0 ? [theme.style("quotation", wordCut(reason, inner), { italic: true })] : []),
		...(facts.length === 0
			? []
			: factRows(
					theme,
					facts.map((fact) => ({ ...fact, label: fact.label.padEnd(labelWidth) })),
					inner,
					CARD_FACT_ROWS,
				)),
		...(plan === null ? [] : planTaskRows(theme, plan, scope?.routesDiffer === true, inner)),
		...(view.artifact !== undefined && plan === null
			? [sectionRule(theme, inner, ARTIFACT_TITLES[view.artifact.kind]), ...planTextRows(view.artifact.text, inner)]
			: []),
	];
	if (body.length > 0 && details.length > 0) body.push("");
	body.push(...details);
	// Enter does nothing for a moment after the island opens, and nothing while a draft waits under it.
	const choices = permissionChoices(view, presentation, hasDraft, mainTurn).map((choice) =>
		(settling || hasDraft) && choice.key === "Enter" ? { ...choice, dimmed: true } : choice,
	);
	const held = hasDraft ? "Enter waits while the composer below holds a draft." : null;
	const buttons = islandButtons(theme, choices, inspectable, held, inner);
	return {
		verdict: verdictRows(theme, view, inner),
		body,
		buttons: [...buttons.rows, ...timerRows(theme, view, countdown, hasDraft, inner)],
		readingOnCard: buttons.readingOnCard,
	};
}

/**
 * The back of the island, above the standing terms: what each key does and the facts every card of a kind repeats,
 * which the face leaves out.
 */
export function islandBackRows(
	theme: PancodeTheme,
	view: ApprovalRequestView,
	width: number,
	hasDraft: boolean,
	mainTurn: boolean | undefined,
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
	facts.push({ label: "asked under", value: axisText(view) });
	if (presentation.reversibility === "limited" || presentation.reversibility === "unknown") {
		facts.push({ label: "undo", value: reversibilityWords(presentation.reversibility) });
	}
	if (view.mutation === undefined && view.origin.kind === "worker" && isFileMutationTool(view.tool)) {
		facts.push({
			label: "mutation",
			value:
				"no local preview: this call's arguments stay inside the worker, so you are approving the target without inspecting the change.",
		});
	}
	if (view.origin.kind === "worker") {
		facts.push({ label: "asked by", value: `worker ${view.origin.agentId} (run ${view.origin.runId})` });
	}
	const authority = workerGrantAuthority(view);
	if (authority !== null) facts.push({ label: "authority", value: authority });
	const labelWidth = facts.reduce((max, fact) => Math.max(max, visibleWidth(fact.label)), 0);
	return [
		...choiceRows(theme, permissionChoices(view, presentation, hasDraft, mainTurn), width),
		...factRows(
			theme,
			facts.map((fact) => ({ ...fact, label: fact.label.padEnd(labelWidth) })),
			width,
			CARD_FACT_ROWS,
		),
	];
}
