// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Permission card view model: risk scale, decision presentation, choice consequences, and rail title/hint formatting.
 */

import {
	PANES_KEYBOARD_FOCUS_RULE_ID,
	SESSION_CODE_CONSENT_RULE_ID,
	SHELL_EGRESS_RULE_ID,
	workerAuthorityWords,
} from "../core/views/approval-words.js";
import {
	classifyDecisionPresentation,
	type DecisionPresentation,
	decisionFactsForPermission,
} from "../domains/safety/decision-presentation.js";
import { ESCAPE_SCOPE_OPTION_PREFIX } from "../domains/safety/escape-scope.js";
import { visibleWidth } from "../engine/tui.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import { approvalRisk, approvalRiskInputs } from "../session-control/permission-history.js";
import { type IslandRisk, RISK_MARK } from "./decision-island.js";
import { approvedWorkers, readDispatchPlan } from "./dispatch-plan-summary.js";
import { fitHintEntries } from "./overlay-frame.js";
import {
	MUTATION_PREVIEW_KEY,
	PERMISSION_SESSION_SCOPE_KEY,
	PERMISSION_STOP_KEY,
	PERMISSION_TERMS_KEY,
	type PermissionChoicesHint,
	type PermissionInspectionHint,
	type PermissionTermsHint,
	permissionCopyKeyLabel,
	permissionHintEntries,
	permissionKeyLabel,
} from "./permission-hint.js";
import type { PancodeToken } from "./theme/index.js";
import { type choiceRows, GLYPH, pancodeTheme, toneRole } from "./theme/index.js";

/** Milliseconds before an unanswered card denies itself (#421), `held` once present, null without a window. */
export type PermissionCountdown = number | "held" | null;

/** A worker ask whose window dispatch runs, so a key can hold it; a bare number runs inside the worker where no key reaches. */
export interface WorkerWindowCountdown {
	remainingMs: number;
	held: boolean;
}

export type CardCountdown = PermissionCountdown | WorkerWindowCountdown;

export function isWorkerWindow(countdown: CardCountdown): countdown is WorkerWindowCountdown {
	return typeof countdown === "object" && countdown !== null;
}

/** Three-step risk scale: error (escape/destructive/outward/credentials), info (read/sandboxed/previewable workspace write), warning otherwise. */
export function permissionRiskTone(view: ApprovalRequestView): IslandRisk {
	return approvalRisk(approvalRiskInputs(view));
}

export function workerGrantAuthority(view: ApprovalRequestView): string | null {
	const grant = view.workerGrant;
	if (grant === undefined && view.origin.kind !== "worker") return null;
	return workerAuthorityWords(grant?.authority, grant?.forwardedByMain === true, grant?.fromJudge === true);
}

export function permissionDecisionPresentation(view: ApprovalRequestView): DecisionPresentation {
	return classifyDecisionPresentation(
		decisionFactsForPermission({
			tool: view.tool,
			actionClass: view.actionClass,
			axis:
				view.axis.kind === "net"
					? { kind: "safety-net", ruleId: view.axis.ruleId }
					: { kind: "autonomy", level: view.axis.level },
			origin: view.origin,
			...(view.exposure !== undefined ? { exposure: view.exposure } : {}),
			...(view.sandboxed === true ? { sandboxed: true as const } : {}),
			...(view.reach !== undefined ? { reach: view.reach } : {}),
			...(view.egressOriginCount !== undefined && view.egressOriginCount > 1
				? { egressOriginCount: view.egressOriginCount }
				: {}),
			workers: approvedWorkers(view),
		}),
	);
}

/** Who a waiting decision is from and, unless `short`, what kind it is. */
function chipWords(view: ApprovalRequestView, short: boolean): string {
	const origin = view.origin.kind === "worker" ? view.origin.agentId : "main";
	const kind = view.escapeReason !== undefined ? "shell escape" : view.tool === "bash" ? "shell" : view.tool;
	return short ? origin : `${origin} ${GLYPH.sep} ${kind}`;
}

/**
 * The rail's decision dock while more than one decision waits: one chip per waiting decision, its risk mark and hue,
 * the card on screen inverse, then the rest. The chips give up their kind words before any chip goes, and what does
 * not fit is counted as `+N`. One waiting decision is the island itself, so the rail then says nothing.
 */
export function permissionRailTitle(
	view: ApprovalRequestView,
	context: { room: number; waiting?: ReadonlyArray<ApprovalRequestView> },
): string {
	const waiting = context.waiting ?? [view];
	if (waiting.length <= 1) return "";
	const theme = pancodeTheme();
	const row = (texts: string[], shown: number): string => {
		const chips = waiting.slice(0, shown).map((entry, index) => {
			const risk = permissionRiskTone(entry);
			const text = texts[index] ?? "";
			if (entry.requestId !== view.requestId) return theme.fg(toneRole(risk), text);
			// Without color an inverse cell reads as nothing, so the card on screen carries the cursor, as the answer bar does.
			return theme.depth === "none"
				? theme.style("body", `[${GLYPH.cursor}${text}]`, { bold: true })
				: theme.paint(` ${text} `, { fg: toneRole(risk), inverse: true, bold: true });
		});
		const more = waiting.length - shown;
		return [...chips, ...(more > 0 ? [theme.fg("annotation", `+${more}`)] : [])].join("  ");
	};
	for (const short of [false, true]) {
		// Twin chips are numbered in queue order so each names one decision.
		const plain = waiting.map((entry) => `${RISK_MARK[permissionRiskTone(entry)].glyph} ${chipWords(entry, short)}`);
		const texts = plain.map((text, i) =>
			plain.indexOf(text) === plain.lastIndexOf(text)
				? text
				: `${text} ${plain.slice(0, i + 1).filter((t) => t === text).length}`,
		);
		for (let shown = waiting.length; shown >= (short ? 1 : waiting.length); shown -= 1) {
			const candidate = row(texts, shown);
			if (visibleWidth(candidate) <= context.room) return candidate;
		}
	}
	// The card's keys always win the rail: when not even one chip fits, the queue shrinks to its count, then to nothing.
	const count = `1/${waiting.length}`;
	return visibleWidth(count) <= context.room ? theme.fg("annotation", count) : "";
}

export function permissionOverlayTone(_view: ApprovalRequestView): PancodeToken {
	return "pendingAnswer";
}

/** While the island's buttons are on screen they are the keys; with a view open or buttons scrolled away the rail carries them. */
export function permissionOverlayHint(
	innerWidth: number,
	inspection: PermissionInspectionHint = "none",
	terms: PermissionTermsHint = "closed",
	scrollable = false,
	choicesShown = true,
	stopVerb?: string | null,
	readingKeysShown = false,
	commandUnread = false,
	copyable = false,
): string {
	const layer = inspection === "open" || terms === "open";
	const choices: PermissionChoicesHint | undefined = layer ? undefined : choicesShown ? "on-card" : "below";
	// Terms hold Enter until the whole command has been on screen, so the rail offers the way down instead.
	const unread = inspection !== "open" && terms === "open" && commandUnread;
	// With no main turn a worker card's stop key only denies, as Esc does, so the rail names deny once.
	const entries = permissionHintEntries(inspection, terms, scrollable, stopVerb ?? undefined, choices, copyable).flatMap(
		(entry) =>
			stopVerb === null && entry.key === permissionKeyLabel(PERMISSION_STOP_KEY)
				? []
				: commandUnread && entry.key === "Enter" && layer
					? unread
						? [{ key: GLYPH.down, verb: "read command", critical: true }]
						: []
					: unread && entry.key === GLYPH.upDown
						? []
						: [entry],
	);
	const copyKey = copyable ? permissionCopyKeyLabel() : null;
	const onCard = new Set<string>([
		// The island's bottom edge names the terms key on the card face in every form, the reading form included.
		...(layer ? [] : [permissionKeyLabel(PERMISSION_TERMS_KEY)]),
		...(choices === "on-card"
			? [
					"Enter",
					"Esc",
					permissionKeyLabel(PERMISSION_STOP_KEY),
					GLYPH.upDown,
					...(readingKeysShown ? [permissionKeyLabel(MUTATION_PREVIEW_KEY), ...(copyKey !== null ? [copyKey] : [])] : []),
				]
			: []),
	]);
	return fitHintEntries(
		entries.filter((entry) => !onCard.has(entry.key)),
		innerWidth - 3,
	);
}

/** Mutating file tools; a card for one without a preview owes the operator a reason. */
export function isFileMutationTool(tool: string): boolean {
	return tool === "write" || tool === "edit";
}

export const STOP_VERB = "deny and end turn";

export function actionConsequence(presentation: DecisionPresentation, id: "deny" | "stop"): string {
	return presentation.requiredActions.find((action) => action.id === id)?.consequence ?? "";
}

type PermissionChoiceList = Parameters<typeof choiceRows>[1];

function choiceList(
	allow: string,
	deny: string,
	stop: string | null = "ends the turn",
	extra: PermissionChoiceList = [],
): PermissionChoiceList {
	return [
		{ key: "Enter", verb: "allow", consequence: allow },
		...extra,
		{ key: "Esc", verb: "deny", consequence: deny },
		...(stop === null
			? []
			: [{ key: permissionKeyLabel(PERMISSION_STOP_KEY), verb: STOP_VERB, consequence: stop, tone: "error" as const }]),
	];
}

/** Strips the session-option prefix from an escape scope label so the scope words read directly on the card. */
export function escapeScopeWords(label: string): string {
	return label.startsWith(ESCAPE_SCOPE_OPTION_PREFIX)
		? label.slice(ESCAPE_SCOPE_OPTION_PREFIX.length).trimStart()
		: label;
}

export function permissionChoices(
	view: ApprovalRequestView,
	presentation: DecisionPresentation,
	mainTurn?: boolean,
): PermissionChoiceList {
	// Approving leaves the sandbox as it is: a write outside its roots fails all the same.
	const runs =
		view.sandboxed === true ? "runs this one call in the sandbox; outside writes still fail" : "runs this one call";
	if (presentation.tier === "worker") {
		// An approval is never remembered, only a denial (F8); stop reaches the worker only when the main turn waits on it.
		const endsWithTurn = mainTurn !== false && view.origin.kind === "worker" && view.origin.endsWithTurn === true;
		const stop =
			mainTurn === false
				? null
				: endsWithTurn
					? "denies it and ends the main turn, which also stops this worker"
					: mainTurn === undefined
						? "denies it and ends any main turn; this worker keeps running"
						: "denies it and ends the main turn; this worker keeps running";
		return choiceList(
			`${runs}; an identical call asks again`,
			"skips it; an identical call in this run is refused without asking",
			stop,
		);
	}
	if (view.axis.kind === "net" && view.axis.ruleId === SHELL_EGRESS_RULE_ID) {
		const count = view.egressOriginCount ?? 1;
		const target = count > 1 ? `these ${count} origins` : "it";
		return choiceList(
			`sandboxed commands reach ${target} until this session ends or restarts`,
			`refuses ${target} until this session ends or restarts`,
		);
	}
	if (view.axis.kind === "net" && view.axis.ruleId === SESSION_CODE_CONSENT_RULE_ID) {
		return choiceList("runs it, and later test runners this session", "skips it; the next test runner asks again");
	}
	if (view.axis.kind === "net" && view.axis.ruleId === PANES_KEYBOARD_FOCUS_RULE_ID) {
		return choiceList("moves your keyboard for this one call", "leaves your keyboard where it is");
	}
	if (view.artifact?.kind === "mcp-skill") {
		return choiceList(
			"records this skill version as approved and loads it",
			"skips it; the skill stays listed and unloaded",
		);
	}
	if (view.artifact?.kind === "settings-change") {
		return choiceList("saves this change to your settings", "skips it; nothing is saved");
	}
	if (view.artifact !== undefined) {
		const plan = view.artifact.kind === "dispatch-plan" ? readDispatchPlan(view.artifact.text) : null;
		if (plan?.winnerConfirmation !== undefined) {
			const c = plan.winnerConfirmation;
			return choiceList(
				`lands ${c.branch} onto ${c.destination ?? "the current branch"} (${c.mergeMode ?? "merge"})`,
				`keeps ${c.branch} unmerged`,
				"denies this land and ends the turn",
			);
		}
		const count = plan?.members.length ?? 0;
		const firstAgent = plan?.members[0]?.agent;
		const serial = plan?.topology === "pipeline" || plan?.topology === "sequential";
		const workers =
			plan?.topology === "pipeline" && count > 1
				? firstAgent
					? `the pipeline (${firstAgent} first)`
					: "the pipeline"
				: plan?.topology === "sequential" && count > 1
					? firstAgent
						? `the ${count} workers in sequence (${firstAgent} first)`
						: `the ${count} workers in sequence`
					: count === 1
						? "the worker"
						: count === 2
							? "both workers"
							: count > 2
								? `all ${count} workers`
								: "every worker in the plan";
		return choiceList(
			`starts ${workers}${serial ? "" : " now"}`,
			"PanCode continues without this dispatch",
			"denies this call and ends the turn",
		);
	}
	// A sandbox escape's session option names the scope it grants in full (M-7).
	const sessionGrant: PermissionChoiceList =
		view.escapeScope === undefined
			? []
			: [
					{
						key: permissionKeyLabel(PERMISSION_SESSION_SCOPE_KEY),
						verb: "allow for this session",
						consequence: `${escapeScopeWords(view.escapeScope.label)}; reruns of these unchanged files run without asking`,
					},
				];
	return choiceList(runs, "skips it", "ends the turn", sessionGrant);
}

/** The task row's value: the operator's words are theirs; a dispatch read-root ask names the dispatched task (CLI-P35). */
export function taskRowValue(task: NonNullable<ApprovalRequestView["task"]>): string {
	if (task.dispatch !== undefined) {
		const { position, count } = task.dispatch;
		if (/^\(\d+ tasks read this root\)/u.test(task.text)) return `dispatch: "${task.text}"`;
		return `dispatch${count > 1 ? ` task ${position} of ${count}` : ""}: "${task.text}"`;
	}
	return `"${task.text}" ${GLYPH.sep} you${task.via === undefined ? "" : ` ${GLYPH.sep} via ${task.via}`}`;
}
