// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The Collectives view's words (agentives spec 8, V2): a session's collectives as list rows and one collective's
 * detail, read from the session-control view contract only. Pure over a snapshot, so the overlay, a test and a pane
 * draw the same rows.
 *
 * The snapshot passes `displaySafe` here, the one seam where it enters, and every worker-authored string is bounded
 * to one line. The contract already leaves out directive text, grant arguments and restriction details; this view
 * adds none of them back.
 */

import { truncateToWidth, wrapTextWithAnsi } from "../engine/tui.js";
import type {
	CollectiveStatus,
	CollectivesSnapshot,
	ScopedCollectiveView,
} from "../session-control/collectives-view.js";
import { displaySafe } from "./display-safe.js";
import type { HintEntry } from "./overlay-frame.js";
import { chip, chipRow, GLYPH, type PancodeTheme, sectionRule, selectionRow, type Tone } from "./theme/index.js";

const NAME_MAX = 80;
const TEXT_MAX = 400;

type Author = ScopedCollectiveView["board"]["claims"][number]["author"];
type Policy = ScopedCollectiveView["policy"];

/** What the reader may do beyond reading, as the row's badge says it; null when it has full control. */
export type CollectiveRightsBadge = "read only" | "collect" | null;

export interface CollectiveRow {
	readonly id: string;
	readonly form: string;
	readonly status: CollectiveStatus;
	readonly statusTone: Tone;
	/** The round in progress, for a round audience only. */
	readonly round: number | null;
	readonly tasksDone: number;
	readonly tasksTotal: number;
	readonly tasksFailed: number;
	readonly seatsLive: number;
	readonly seatsTotal: number;
	readonly audience: string;
	readonly isolationUnenforced: boolean;
	readonly inherited: boolean;
	readonly rights: CollectiveRightsBadge;
}

export interface CollectivesModel {
	readonly ledger: string;
	/** Own collectives first, then inherited ones, each group in the contract's order. */
	readonly collectives: ReadonlyArray<ScopedCollectiveView>;
	readonly rows: ReadonlyArray<CollectiveRow>;
	readonly damage: ReadonlyArray<{ readonly ledger: string; readonly reason: string }>;
}

/** One line of at most `max` characters, whitespace collapsed. */
export function boundedText(value: string, max: number = TEXT_MAX): string {
	const flat = value.replace(/\s+/gu, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}${GLYPH.ellipsis}`;
}

/** Spec 13: a council is the peers form with round audiences. */
export function collectiveFormLabel(policy: Pick<Policy, "form" | "audience">): string {
	return policy.form === "peers" && policy.audience === "round" ? "council" : policy.form;
}

export function collectiveStatusTone(collective: Pick<ScopedCollectiveView, "status" | "close">): Tone {
	switch (collective.status) {
		case "open":
			return "action";
		case "settling":
			return "info";
		case "closed":
			switch (collective.close?.outcome) {
				case "succeeded":
					return "success";
				case "failed":
					return "error";
				case "partial":
					return "warning";
				default:
					return "muted";
			}
		case "collected":
		case "told":
			return "muted";
	}
}

export function collectiveRightsBadge(rights: ScopedCollectiveView["rights"]): CollectiveRightsBadge {
	if (rights.control) return null;
	return rights.collect ? "collect" : "read only";
}

export function collectiveRow(collective: ScopedCollectiveView): CollectiveRow {
	const tasks = collective.tasks.filter((task) => task.state !== "superseded");
	return {
		id: collective.id,
		form: collectiveFormLabel(collective.policy),
		status: collective.status,
		statusTone: collectiveStatusTone(collective),
		round: collective.policy.audience === "round" ? collective.round : null,
		tasksDone: tasks.filter((task) => task.state === "done").length,
		tasksTotal: tasks.length,
		tasksFailed: tasks.filter((task) => task.state === "failed").length,
		seatsLive: collective.members.filter((member) => member.live).length,
		seatsTotal: collective.members.length,
		audience: collective.policy.audience,
		isolationUnenforced: collective.policy.isolation === "unenforced",
		inherited: collective.inheritedFrom !== undefined,
		rights: collectiveRightsBadge(collective.rights),
	};
}

export function collectivesModel(snapshot: CollectivesSnapshot): CollectivesModel {
	const safe = displaySafe(snapshot);
	const collectives = [
		...safe.collectives.filter((collective) => collective.inheritedFrom === undefined),
		...safe.collectives.filter((collective) => collective.inheritedFrom !== undefined),
	];
	return {
		ledger: safe.ledger,
		collectives,
		rows: collectives.map(collectiveRow),
		damage: Object.entries(safe.damage ?? {}).map(([ledger, reason]) => ({ ledger, reason: boundedText(reason) })),
	};
}

/** The list row: id and form on the left; status, progress and the flags a reader must not miss on the right. */
export function collectiveRowLines(
	theme: PancodeTheme,
	row: CollectiveRow,
	options: { focused: boolean; width: number },
): string[] {
	const chips = [
		chip(theme, row.status, row.statusTone),
		row.round === null ? null : chip(theme, `round ${row.round}`, "muted"),
		chip(theme, `tasks ${row.tasksDone}/${row.tasksTotal}`, "neutral"),
		row.tasksFailed > 0 ? chip(theme, `${row.tasksFailed} failed`, "error") : null,
		chip(theme, `seats ${row.seatsLive} live/${row.seatsTotal}`, row.seatsLive > 0 ? "action" : "muted"),
		chip(theme, `aud ${row.audience}`, "muted"),
		row.isolationUnenforced ? chip(theme, "isolation unenforced", "warning", GLYPH.warn) : null,
		row.inherited ? chip(theme, "inherited", "info") : null,
		row.rights === null ? null : chip(theme, row.rights, "muted"),
	];
	return selectionRow(theme, {
		focused: options.focused,
		label: `${row.id}  ${row.form}`,
		meta: chipRow(theme, chips, Math.max(1, options.width - 16)),
		width: options.width,
	});
}

/** The lines above the list: the ledger, how the view keeps up, and any damage, which fails closed. */
export function collectivesHeaderLines(
	theme: PancodeTheme,
	model: Pick<CollectivesModel, "ledger" | "rows" | "damage">,
	options: { live: boolean; width: number },
): string[] {
	const count = model.rows.length;
	const head = chipRow(
		theme,
		[
			theme.fg("annotation", `session ${model.ledger}`),
			chip(theme, `${count} ${count === 1 ? "collective" : "collectives"}`, "neutral"),
			chip(theme, options.live ? "live" : "polling", options.live ? "success" : "muted"),
		],
		options.width,
	);
	const damage = model.damage.flatMap(({ ledger, reason }) =>
		wrapTextWithAnsi(
			theme.fg(
				"error",
				`${GLYPH.warn} ledger ${ledger} is damaged: ${reason}. Entries after the damage are left out; this view is read only until it reads clean.`,
			),
			options.width,
		),
	);
	return [head, ...damage];
}

function authorText(author: Author): string {
	return [author.principal, author.member, author.run === undefined ? undefined : `run ${author.run}`]
		.filter((part): part is string => part !== undefined)
		.join("/");
}

function settleText(settle: Policy["settle"]): string {
	switch (settle.kind) {
		case "all":
			return "all";
		case "gate":
			return `gate, ${settle.cycles} cycles`;
		case "winner":
			return `winner, confirm ${settle.confirm}`;
		case "synthesis":
			return `synthesis ${settle.synthesis}`;
	}
}

function yesNo(name: string, value: boolean): string {
	return `${name} ${value ? "yes" : "no"}`;
}

/**
 * One collective in full, by section, each section left out when it has nothing: policy, rights, tasks, seats,
 * attempts, barriers, verdicts, directives, grants, stops, the board under its untrusted label, then how it ended.
 */
export function collectiveDetailLines(theme: PancodeTheme, collective: ScopedCollectiveView, width: number): string[] {
	const safeWidth = Math.max(20, Math.floor(width));
	const lines: string[] = [];
	const item = (text: string, role: Parameters<PancodeTheme["fg"]>[0] = "body"): void => {
		lines.push(...wrapTextWithAnsi(theme.fg(role, `  ${text}`), safeWidth));
	};
	const section = (label: string, count?: number): void => {
		lines.push(sectionRule(theme, safeWidth, label, count === undefined ? {} : { meta: String(count) }));
	};
	const policy = collective.policy;

	section(`${collective.id} ${collectiveFormLabel(policy)}`);
	item(
		[
			`audience ${policy.audience}`,
			`settle ${settleText(policy.settle)}`,
			`failure ${policy.failure}`,
			`carry ${policy.carry}`,
			`workers ${policy.limits.workers}, writers ${policy.limits.writers}`,
		].join(` ${GLYPH.sep} `),
	);
	if (policy.isolation === "unenforced")
		item(`${GLYPH.warn} isolation unenforced: the host recorded that members share the workspace`, "warning");
	item(`origin ${boundedText(policy.origin, NAME_MAX)} ${GLYPH.sep} opened ${collective.opened}`, "annotation");
	if (collective.inheritedFrom !== undefined) {
		const from = collective.inheritedFrom;
		const cutoff = from.cutoffAt ?? (from.cutoffSeq === undefined ? undefined : `seq ${from.cutoffSeq}`);
		item(`inherited from ${from.ledger}${cutoff === undefined ? "" : ` at ${cutoff}`}, frozen at the fork`, "info");
	}
	if (!collective.rights.control) {
		item(
			collective.rights.collect
				? "you can read and collect this collective; control stays with the session that opened it"
				: "you can read this collective; it is already collected or not yours to collect or control",
			"annotation",
		);
	}

	if (collective.tasks.length > 0) {
		section("tasks", collective.tasks.length);
		for (const task of collective.tasks) {
			const deps = task.def.dependsOn.length > 0 ? ` ${GLYPH.sep} after ${task.def.dependsOn.join(", ")}` : "";
			const attempts = task.attempts.length > 0 ? ` ${GLYPH.sep} ${task.attempts.length} attempts` : "";
			const skipped = task.skipped === undefined ? "" : ` ${GLYPH.sep} skipped, ${task.skipped}`;
			item(`${task.id} r${task.rev} ${task.state}  ${boundedText(task.def.title, NAME_MAX)}${deps}${attempts}${skipped}`);
		}
	}

	if (collective.members.length > 0) {
		section("seats", collective.members.length);
		for (const member of collective.members) {
			const state = member.live ? "live" : "idle";
			const join = member.join;
			if (join === undefined) {
				item(`${member.id} ${state} ${GLYPH.sep} not joined`);
				continue;
			}
			item(
				`${member.id} ${state}  ${boundedText(join.agent, NAME_MAX)} as ${boundedText(join.role, 40)} ${GLYPH.sep} ${boundedText(join.route.model, NAME_MAX)}`,
			);
			const caps = join.capabilities;
			item(
				`  ${[
					yesNo("host facts", caps.hostFacts),
					yesNo("read board", caps.readBoard),
					yesNo("propose", caps.propose),
					yesNo("peer data", caps.peerData),
					yesNo("directive", caps.directive),
					yesNo("abort", caps.abort),
				].join(", ")}`,
				"annotation",
			);
		}
	}

	if (collective.attempts.length > 0) {
		section("attempts", collective.attempts.length);
		for (const attempt of collective.attempts) {
			const task =
				attempt.task === undefined ? "" : ` on ${attempt.task}${attempt.rev === undefined ? "" : ` r${attempt.rev}`}`;
			const slot = attempt.slot === undefined ? "" : ` slot ${attempt.slot}`;
			const runId = attempt.run ?? attempt.end?.run;
			const lifecycle = runId === undefined ? undefined : collective.runLifecycles?.[runId];
			const run =
				runId === undefined ? "" : ` ${GLYPH.sep} run ${runId}${lifecycle === undefined ? "" : ` ${lifecycle.view}`}`;
			const end = attempt.end;
			const state =
				end === undefined
					? attempt.joined
						? "running"
						: "assigned"
					: `${end.outcome}${end.noRun === undefined ? "" : ` (${end.noRun})`}`;
			item(`${attempt.id} ${attempt.member}${task}${slot} ${state}${run}`);
			if (end?.preview !== undefined) item(`  ${boundedText(end.preview)}`, "annotation");
		}
	}

	if (collective.barriers.length > 0) {
		section("barriers", collective.barriers.length);
		for (const barrier of collective.barriers) {
			const missing = barrier.missing.map((seat) => `${seat.member} (${boundedText(seat.reason, NAME_MAX)})`);
			item(
				`round ${barrier.round} ${GLYPH.sep} present ${barrier.present.join(", ") || "none"}${missing.length > 0 ? ` ${GLYPH.sep} missing ${missing.join(", ")}` : ""}`,
			);
		}
	}

	if (collective.verdicts.length > 0) {
		section("verdicts", collective.verdicts.length);
		for (const verdict of collective.verdicts) {
			const winner = verdict.winner === undefined ? "" : ` ${GLYPH.sep} winner ${verdict.winner}`;
			const task = verdict.task === undefined ? "" : ` on ${verdict.task}`;
			const decisions =
				verdict.decisions.length > 0
					? ` ${GLYPH.sep} ${verdict.decisions.map((decision) => decision.act).join(", ")}`
					: ` ${GLYPH.sep} undecided`;
			item(
				`${verdict.id} ${verdict.outcome}${task} cycle ${verdict.cycle}${winner}${decisions}  ${boundedText(verdict.decision, NAME_MAX)}`,
			);
		}
	}

	if (collective.directives.length > 0) {
		section("directives", collective.directives.length);
		for (const directive of collective.directives) {
			const reason = directive.reason === undefined ? "" : `: ${boundedText(directive.reason, NAME_MAX)}`;
			item(
				`${directive.id} to ${directive.target} #${directive.sequence} ${GLYPH.sep} ${directive.bytes} bytes ${GLYPH.sep} ${directive.status}${reason}`,
			);
		}
	}

	if (collective.grants.length > 0) {
		section("grants", collective.grants.length);
		for (const grant of collective.grants) {
			item(
				`${grant.request} ${grant.member} ${boundedText(grant.tool, NAME_MAX)} (${boundedText(grant.actionClass, 40)}) ${grant.state}`,
			);
		}
	}

	if (collective.stops.length > 0) {
		section("stops", collective.stops.length);
		for (const stop of collective.stops) {
			item(`${stop.id} ${stop.target} by ${authorText(stop.author)}: ${boundedText(stop.reason)}`);
		}
	}

	const board = collective.board;
	const posts =
		board.claims.length + board.findings.length + board.reviews.length + board.messages.length + board.proposals.length;
	if (posts > 0) {
		lines.push(
			sectionRule(theme, safeWidth, "board", {
				meta: "untrusted peer data; PanCode has not verified it",
				token: "warning",
			}),
		);
		for (const claim of board.claims) {
			const state = claim.active ? "active" : claim.released === undefined ? "inactive" : "released";
			item(
				`claim ${claim.id} ${state} ${authorText(claim.author)} on ${claim.scope.map((scope) => boundedText(scope, NAME_MAX)).join(", ")}: ${boundedText(claim.intent)}`,
			);
		}
		for (const finding of board.findings) {
			const at =
				finding.path === undefined
					? ""
					: ` at ${boundedText(finding.path, NAME_MAX)}${finding.line === undefined ? "" : `:${finding.line}`}`;
			item(`finding ${finding.id} ${authorText(finding.author)}${at}: ${boundedText(finding.claim)}`);
		}
		for (const review of board.reviews) {
			item(
				`review ${review.id} ${authorText(review.author)} of ${review.target} ${review.passed ? "passed" : "failed"}: ${boundedText(review.evidence)}`,
			);
		}
		for (const message of board.messages) {
			const to = message.to !== undefined && message.to.length > 0 ? ` to ${message.to.join(", ")}` : "";
			item(`message ${message.id} ${authorText(message.author)}${to}: ${boundedText(message.text)}`);
		}
		for (const proposal of board.proposals) {
			const tasks = proposal.tasks.map((task) => boundedText(task.title, 40)).join("; ");
			item(`proposal ${proposal.id} ${authorText(proposal.author)}: ${tasks}`);
		}
	}

	if (collective.close !== undefined || collective.collectedBy !== undefined || collective.told) {
		section("end");
		if (collective.close !== undefined) item(`closed ${collective.close.outcome}`);
		if (collective.collectedBy !== undefined) item(`collected by ${collective.collectedBy}`);
		if (collective.told) item("the owning session was told");
	}
	return lines.map((line) => truncateToWidth(line, safeWidth, GLYPH.ellipsis, false));
}

/**
 * The keys the view offers, as Fleet Runs lists its own: select, the detail, the swap back to Fleet Runs. No key
 * acts on a collective yet; when one does, it is offered only to a reader with the right it needs.
 */
export function collectivesHintEntries(view: {
	readonly count: number;
	readonly detailOpen: boolean;
	readonly canSwapToRuns: boolean;
}): HintEntry[] {
	const entries: HintEntry[] = [];
	if (view.count > 0) {
		entries.push({ key: `${GLYPH.up}${GLYPH.down}`, verb: "select" });
		if (view.detailOpen) entries.push({ key: "PgUp/PgDn", verb: "detail", critical: true });
		entries.push({ key: "Enter", verb: view.detailOpen ? "hide detail" : "detail", critical: true });
	}
	if (view.canSwapToRuns) entries.push({ key: "f", verb: "Fleet Runs", short: "runs" });
	return entries;
}

export function collectivesEscapeEntry(view: { readonly detailOpen: boolean }): HintEntry {
	return view.detailOpen ? { key: "Esc", verb: "back to collectives", short: "back" } : { key: "Esc", verb: "close" };
}
