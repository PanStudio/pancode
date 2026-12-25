// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Permission card view model: risk scale, decision presentation, choice consequences, and rail title/hint formatting.
 */

import {
	BROWSER_ATTACH_RULE_ID,
	BROWSER_OUTWARD_HOST_RULE_ID,
	BROWSER_PROVISION_RULE_ID,
	SESSION_CODE_CONSENT_RULE_ID,
	SHELL_EGRESS_RULE_ID,
	STANDING_GRANT_RULE_IDS,
	workerAuthorityWords,
} from "../core/views/approval-words.js";
import {
	classifyDecisionPresentation,
	type DecisionPresentation,
	decisionFactsForPermission,
} from "../domains/safety/decision-presentation.js";
import { ESCAPE_SCOPE_OPTION_PREFIX } from "../domains/safety/escape-scope.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import { approvalRisk, approvalRiskInputs } from "../session-control/permission-history.js";
import type { IslandRisk } from "./decision-island.js";
import { approvedWorkers, readDispatchPlan } from "./dispatch-plan-summary.js";
import { fitHintEntries } from "./overlay-frame.js";
import {
	PERMISSION_STOP_KEY,
	type PermissionInspectionHint,
	type PermissionTermsHint,
	permissionHintEntries,
	permissionKeyLabel,
	permissionSessionMenuLabel,
	REVIEW_CONFIRM_KEY,
} from "./permission-hint.js";
import { type choiceRows, GLYPH } from "./theme/index.js";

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

/**
 * The card's row of keys while its answers are not on screen: a view is open over the face, or the face is scrolled away
 * from them. With the answers in view the card's own row says it all.
 */
export function permissionOverlayHint(
	innerWidth: number,
	inspection: PermissionInspectionHint = "none",
	terms: PermissionTermsHint = "closed",
	scrollable = false,
	choicesShown = true,
	stopVerb?: string | null,
	commandUnread = false,
	copyable = false,
	reviewed = false,
): string {
	const layer = inspection === "open" || terms === "open";
	if (choicesShown && !layer) return "";
	// Terms hold Enter until the whole command has been on screen, so the row offers the way down instead.
	const unread = inspection !== "open" && terms === "open" && commandUnread;
	// With no main turn a worker card's stop key only denies, as Esc does, so the row names deny once.
	const entries = permissionHintEntries(
		inspection,
		terms,
		scrollable,
		stopVerb ?? undefined,
		layer ? undefined : "below",
		copyable,
		reviewed,
	).flatMap((entry) =>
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
	return fitHintEntries(entries, innerWidth - 3);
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

/**
 * Whether allowing this card keeps authority past the call (keys spec row A): a standing-grant rail or an MCP skill
 * version recorded as approved. Enter then opens a review of that consequence and only `y` there commits. A worker's
 * approval is never remembered (F8), so its card answers in one press.
 */
export function reviewsStandingGrant(view: ApprovalRequestView): boolean {
	if (view.origin.kind === "worker") return false;
	return (
		view.artifact?.kind === "mcp-skill" || (view.axis.kind === "net" && STANDING_GRANT_RULE_IDS.has(view.axis.ruleId))
	);
}

/** What allowing a reviewed card keeps, in the card's own words, or null when Enter answers this call only. */
export function standingGrantWords(view: ApprovalRequestView, presentation: DecisionPresentation): string | null {
	if (!reviewsStandingGrant(view)) return null;
	return answerChoices(view, presentation).find((choice) => choice.key === "Enter")?.consequence ?? null;
}

/** The card's answers; on a standing-grant card Enter reviews and the consequence moves behind the review's `y`. */
export function permissionChoices(
	view: ApprovalRequestView,
	presentation: DecisionPresentation,
	mainTurn?: boolean,
): PermissionChoiceList {
	const choices = answerChoices(view, presentation, mainTurn);
	if (!reviewsStandingGrant(view)) return choices;
	return choices.map((choice) =>
		choice.key === "Enter"
			? { ...choice, verb: "review", consequence: `then ${REVIEW_CONFIRM_KEY}: ${choice.consequence}` }
			: choice,
	);
}

function answerChoices(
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
	if (
		view.axis.kind === "net" &&
		(view.axis.ruleId === BROWSER_PROVISION_RULE_ID ||
			view.axis.ruleId === BROWSER_ATTACH_RULE_ID ||
			view.axis.ruleId === BROWSER_OUTWARD_HOST_RULE_ID)
	) {
		return choiceList(
			"runs it; an install stays, and an attachment or hosts named above last until this session ends",
			"skips it; nothing is installed, attached or granted",
		);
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
						key: permissionSessionMenuLabel(),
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
