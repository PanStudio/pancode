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
	OTHER_COMPUTER_RULE_ID,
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
import {
	MUTATION_PREVIEW_KEY,
	PERMISSION_TERMS_KEY,
	permissionCopyKeyLabel,
	permissionKeyLabel,
} from "./permission-hint.js";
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

const SIMPLE_PRINTABLE_ASCII = /^[\x20-\x7e]*$/u;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function fitOversizedUnit(unit: string, room: number): string {
	const ellipsis =
		visibleWidth(GLYPH.ellipsis) <= room ? GLYPH.ellipsis : truncateToWidth(GLYPH.ellipsis, room, "", false);
	if (room <= 1) return ellipsis.length > 0 ? ellipsis : truncateToWidth(unit, 1, "", false);
	const fitted = truncateToWidth(unit, room, ellipsis, false);
	return visibleWidth(fitted) > 0 ? fitted : ellipsis;
}

function wrapSimpleAsciiPlanLine(value: string, maxWidth: number, indent: string): string[] {
	if (value.length <= maxWidth) return [value];
	const lines: string[] = [];
	const half = Math.floor(maxWidth / 2);
	let cursor = 0;
	let first = true;
	while (cursor < value.length) {
		const prefix = first ? "" : indent;
		const room = maxWidth - prefix.length;
		if (value.length - cursor <= room) {
			lines.push(`${prefix}${value.slice(cursor)}`);
			break;
		}
		const minSpaceIdx = cursor + Math.max(1, half - prefix.length);
		const searchEnd = Math.min(value.length, cursor + room + 1);
		let spaceAt = -1;
		for (let i = searchEnd - 1; i >= minSpaceIdx; i -= 1) {
			if (value.charCodeAt(i) === 32) {
				spaceAt = i;
				break;
			}
		}
		const offset = spaceAt !== -1 ? spaceAt - cursor : room;
		lines.push(`${prefix}${value.slice(cursor, cursor + offset)}`);
		cursor += offset;
		while (cursor < value.length && value.charCodeAt(cursor) === 32) cursor += 1;
		first = false;
	}
	return lines;
}

function wrapGraphemePlanLine(value: string, maxWidth: number, indent: string): string[] {
	if (visibleWidth(value) <= maxWidth) return [value];
	const segments: Array<{ text: string; width: number; isSpace: boolean }> = [];
	for (const { segment } of GRAPHEME_SEGMENTER.segment(value)) {
		segments.push({
			text: segment,
			width: visibleWidth(segment),
			isSpace: /^\s+$/u.test(segment),
		});
	}
	const lines: string[] = [];
	const half = Math.floor(maxWidth / 2);
	let idx = 0;
	let first = true;
	while (idx < segments.length) {
		const prefix = first ? "" : indent;
		const room = maxWidth - prefix.length;
		const minBreakWidth = Math.max(1, half - prefix.length);
		let end = idx;
		let used = 0;
		let lastSpaceEnd = -1;
		while (end < segments.length) {
			const seg = segments[end];
			if (seg === undefined) break;
			if (used + seg.width > room) {
				if (seg.isSpace && used >= minBreakWidth) lastSpaceEnd = end;
				break;
			}
			if (seg.isSpace && used >= minBreakWidth) lastSpaceEnd = end;
			used += seg.width;
			end += 1;
		}
		if (end === segments.length) {
			let chunk = "";
			for (let k = idx; k < end; k += 1) chunk += segments[k]?.text ?? "";
			lines.push(`${prefix}${chunk}`);
			break;
		}
		if (lastSpaceEnd > idx) {
			let chunk = "";
			for (let k = idx; k < lastSpaceEnd; k += 1) chunk += segments[k]?.text ?? "";
			lines.push(`${prefix}${chunk}`);
			idx = lastSpaceEnd + 1;
			while (idx < segments.length && segments[idx]?.isSpace === true) idx += 1;
			first = false;
			continue;
		}
		if (end === idx) {
			const oversized = segments[idx]?.text ?? "";
			lines.push(`${prefix}${fitOversizedUnit(oversized, room)}`);
			idx += 1;
			while (idx < segments.length && segments[idx]?.isSpace === true) idx += 1;
			first = false;
			continue;
		}
		let chunk = "";
		for (let k = idx; k < end; k += 1) chunk += segments[k]?.text ?? "";
		lines.push(`${prefix}${chunk}`);
		idx = end;
		while (idx < segments.length && segments[idx]?.isSpace === true) idx += 1;
		first = false;
	}
	return lines;
}

/** The sealed plan text as rows, each field line wrapped on its own. */
export function planTextRows(text: string, width: number): string[] {
	const maxWidth = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
	const indent = " ".repeat(Math.min(4, Math.max(0, maxWidth - 2)));
	return text
		.split(/\r?\n/u)
		.flatMap((value) =>
			SIMPLE_PRINTABLE_ASCII.test(value)
				? wrapSimpleAsciiPlanLine(value, maxWidth, indent)
				: wrapGraphemePlanLine(value, maxWidth, indent),
		);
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
	const safeWidth = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
	const omitTask = headlineNamesTask(plan);
	const names = plan.members.map((member) => member.label ?? member.agent);
	const nameWidths = names.map((name) => visibleWidth(name));
	const routes = routesDiffer ? plan.members.map(planRoute) : [];
	const routeWidths = routesDiffer ? routes.map((route) => visibleWidth(route)) : [];
	const indexWidth = String(plan.members.length).length;
	const nameWidth = nameWidths.reduce((max, w) => Math.max(max, w), 0);
	const routeWidth = routeWidths.reduce((max, w) => Math.max(max, w), 0);
	const hang = " ".repeat(Math.min(2, Math.max(0, safeWidth - 2)));
	const ellipsis = visibleWidth(GLYPH.ellipsis) <= safeWidth ? GLYPH.ellipsis : "";
	const rows: string[] = [];
	for (let index = 0; index < plan.members.length; index += 1) {
		const member = plan.members[index];
		if (member === undefined) continue;
		// A task every seat shares is the card's headline; the seat rows would only say it again.
		const task = omitTask ? "" : (member.task ?? plan.sharedTask ?? "").replace(/\s+/gu, " ").trim();
		const taskWidth = task.length > 0 ? visibleWidth(task) : 0;
		const minTaskCells = taskWidth > 0 ? Math.min(12, taskWidth) : 0;
		const indexStr = String(index + 1);
		const name = names[index] ?? "";
		const memberNameWidth = nameWidths[index] ?? 0;
		const routeText = routesDiffer ? (routes[index] ?? "") : "";
		const memberRouteWidth = routesDiffer ? (routeWidths[index] ?? 0) : 0;
		const alignedPrefixWidth = indexWidth + 1 + nameWidth + (routesDiffer ? 2 + routeWidth : 0);
		const alignedRowWidth = alignedPrefixWidth + (taskWidth > 0 ? 2 + taskWidth : 0);
		if (alignedRowWidth <= safeWidth || (taskWidth > 0 && safeWidth - alignedPrefixWidth - 2 >= minTaskCells)) {
			const lead = `${theme.fg("annotation", indexStr.padStart(indexWidth))} ${padAnsi(name, nameWidth)}`;
			const route = routesDiffer ? `  ${theme.fg("annotation", padAnsi(routeText, routeWidth))}` : "";
			const row = `${lead}${route}${task.length > 0 ? `  ${task}` : ""}`;
			rows.push(alignedRowWidth <= safeWidth ? row : truncateToWidth(row, safeWidth, ellipsis, false));
			continue;
		}
		const unpaddedLead = `${theme.fg("annotation", indexStr)} ${name}`;
		const unpaddedLeadWidth = indexStr.length + 1 + memberNameWidth;
		const hasRoute = routesDiffer && routeText.length > 0;
		const unpaddedRoute = hasRoute ? `  ${theme.fg("annotation", routeText)}` : "";
		const unpaddedPrefixWidth = unpaddedLeadWidth + (hasRoute ? 2 + memberRouteWidth : 0);
		if (taskWidth === 0) {
			if (unpaddedPrefixWidth <= safeWidth) {
				rows.push(`${unpaddedLead}${unpaddedRoute}`);
				continue;
			}
			if (hasRoute) {
				for (const part of wrapTextWithAnsi(unpaddedLead, safeWidth)) {
					rows.push(visibleWidth(part) <= safeWidth ? part : truncateToWidth(part, safeWidth, ellipsis, false));
				}
				const routeRoom = Math.max(1, safeWidth - hang.length);
				const routeEllipsis = visibleWidth(GLYPH.ellipsis) <= routeRoom ? GLYPH.ellipsis : "";
				for (const part of wrapTextWithAnsi(theme.fg("annotation", routeText), routeRoom)) {
					const fitted = visibleWidth(part) <= routeRoom ? part : truncateToWidth(part, routeRoom, routeEllipsis, false);
					rows.push(`${hang}${fitted}`);
				}
				continue;
			}
			const lead = `${theme.fg("annotation", indexStr.padStart(indexWidth))} ${padAnsi(name, nameWidth)}`;
			const route = routesDiffer ? `  ${theme.fg("annotation", padAnsi(routeText, routeWidth))}` : "";
			rows.push(truncateToWidth(`${lead}${route}`, safeWidth, ellipsis, false));
			continue;
		}
		if (safeWidth - unpaddedPrefixWidth - 2 >= minTaskCells) {
			const unpaddedRow = `${unpaddedLead}${unpaddedRoute}  ${task}`;
			const unpaddedRowWidth = unpaddedPrefixWidth + 2 + taskWidth;
			rows.push(unpaddedRowWidth <= safeWidth ? unpaddedRow : truncateToWidth(unpaddedRow, safeWidth, ellipsis, false));
			continue;
		}
		for (const part of wrapTextWithAnsi(unpaddedLead, safeWidth)) {
			rows.push(visibleWidth(part) <= safeWidth ? part : truncateToWidth(part, safeWidth, ellipsis, false));
		}
		if (hasRoute) {
			const routeRoom = Math.max(1, safeWidth - hang.length);
			const routeEllipsis = visibleWidth(GLYPH.ellipsis) <= routeRoom ? GLYPH.ellipsis : "";
			for (const part of wrapTextWithAnsi(theme.fg("annotation", routeText), routeRoom)) {
				const fitted = visibleWidth(part) <= routeRoom ? part : truncateToWidth(part, routeRoom, routeEllipsis, false);
				rows.push(`${hang}${fitted}`);
			}
		}
		const taskRoom = Math.max(1, safeWidth - hang.length);
		const taskEllipsis = visibleWidth(GLYPH.ellipsis) <= taskRoom ? GLYPH.ellipsis : "";
		const fittedTask = taskWidth <= taskRoom ? task : truncateToWidth(task, taskRoom, taskEllipsis, false);
		rows.push(`${hang}${fittedTask}`);
	}
	return rows;
}

/** Card-face warning when changed git hooks kept the safety judge from deciding a worker's git call. */
const WORKER_HOOK_DRIFT_FACE_TEXT = "git hooks changed; only you decide this call; allowing accepts them";

/** The island face: who asks for what at what risk, the exact call, the agent's reason, and the answer buttons. */
interface IslandParts {
	callRows: string[];
	verdict: string[];
	/** The call and the facts that change per call, in reading order: the window when the island is short. */
	body: string[];
	/** The answers as buttons, with the reading keys beside them. */
	buttons: string[];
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

export function verdictAct(
	view: ApprovalRequestView,
	plan: PlanSummary | null = cachedDispatchPlan(view, process.cwd()).plan,
): string {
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

/** What stands around a card: how many decisions wait, this one among them, and the draft below while it has the keyboard. */
export interface CardDesk {
	waiting: number;
	draft: "typed" | "empty" | null;
}
export const ALONE: CardDesk = { waiting: 1, draft: null };

/** The card's row of keys under a draft that has the keyboard: what they do now. An empty draft sends nothing. */
export function draftKeyRow(draft: CardDesk["draft"], width: number): string {
	const send = { key: "Enter", label: ["send note", "send"], tone: "body" } as const;
	const back = { key: "Esc", label: ["back to the answers", "back"] } as const;
	return islandButtons(pancodeTheme(), draft === "typed" ? [send, back] : [back], "info", [], width).join("");
}

/**
 * Who wants what, at which risk, and what the call is known to do. Under a draft that has the keyboard the sentence goes
 * quiet with the rest of the card; the risk and the effects keep their hue.
 */
export function verdictRows(
	theme: PancodeTheme,
	view: ApprovalRequestView,
	width: number,
	{ waiting, draft }: CardDesk,
): string[] {
	const { plan } = cachedDispatchPlan(view, process.cwd());
	const tone = permissionRiskTone(view);
	const who = view.origin.kind === "worker" ? `Worker ${view.origin.agentId}` : "Panos";
	const said = `${who} wants ${verdictAct(view, plan)}.`;
	const left = draft === null ? theme.style("heading", said, { bold: true }) : theme.fg("annotation", said);
	const verdict = islandVerdict(theme, left, tone, width, waiting);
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
	desk: CardDesk = ALONE,
): IslandParts {
	const theme = pancodeTheme();
	const inner = Math.max(8, Math.floor(width));
	const presentation = permissionDecisionPresentation(view);
	const policy = tierPolicy();
	const { plan, scope } = cachedDispatchPlan(view, process.cwd());
	const callRows = islandCallRows(theme, view, inner, invocation);
	// The agent's own account quoted directly in its voice; PanCode's net reason when the agent gave none.
	const hasEscapeReason = view.escapeReason !== undefined && view.escapeReason.length > 0;
	const netReason = view.netReason ?? "";
	const reasonRows = hasEscapeReason
		? [theme.style("annotation", wordCut(view.escapeReason ?? "", inner, true), { italic: true })]
		: netReason.length === 0
			? []
			: view.axis.kind === "net" && view.axis.ruleId === OTHER_COMPUTER_RULE_ID
				? // The computer's name comes last and is what the card is about, so it is never the part cut.
					wrapTextWithAnsi(theme.style("annotation", netReason), inner)
				: [theme.style("annotation", wordCut(netReason, inner))];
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
		...reasonRows,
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
	const verdict = verdictRows(theme, view, inner, desk);
	if (desk.draft !== null) return { callRows, verdict, body, buttons: [draftKeyRow(desk.draft, inner)] };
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
			{ key: permissionKeyLabel(PERMISSION_TERMS_KEY), verb: "terms" },
		],
		inner,
	);
	return { callRows, verdict, body, buttons };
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
