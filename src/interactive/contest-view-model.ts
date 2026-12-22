// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The rows of the contest screen, drawn from the facts `show` and `list` print (`src/cli/contest.ts`). Until a round has
 * its vote those facts leave out who built what, so nothing here has to hide it.
 */
import type { ContestFacts, RoundFacts, standingsOf } from "../cli/contest.js";
import { roundLine, stateLine } from "../cli/contest.js";
import { formatCountdown, formatElapsed } from "../core/format-time.js";
import { renderUsdLimit, renderUsdSpend } from "../core/telemetry/render.js";
import { formatGain } from "../tools/verify/paired-grade.js";
import { cutRowWithEllipsis, type HintEntry } from "./overlay-frame.js";
import {
	commandBlock,
	emptyState,
	type Fact,
	factRows,
	GLYPH,
	type PancodeTheme,
	type StatusKind,
	sectionRule,
	selectionRow,
	statusChip,
	type TableCell,
	tableRows,
	titleRow,
	wrapPaths,
} from "./theme/index.js";

type Coder = RoundFacts["candidates"][number];
type Standings = ReturnType<typeof standingsOf>;
/** One coder of one round: what the cursor of the right side stands on. */
export type CoderRow = { round: RoundFacts; coder: Coder };

const TASK_ROWS = 3;

const STATE: Record<ContestFacts["state"], [StatusKind, string]> = {
	running: ["running", "running"],
	finished: ["ok", "finished"],
	canceled: ["cancelled", "canceled"],
	interrupted: ["warning", "interrupted"],
	deadline: ["warning", "out of time"],
	"cost-cap": ["warning", "cost cap reached"],
	"noisy-measure": ["warning", "unsteady number"],
	failed: ["error", "failed"],
};

const flat = (text: string): string => text.replace(/\s+/gu, " ").trim();
const waitingRound = (facts: ContestFacts): RoundFacts | undefined =>
	facts.rounds.find((each) => each.state === "vote");

/** Every round of a contest, the one being played first. */
export function roundsShown(facts: ContestFacts): RoundFacts[] {
	return [...(facts.playing !== undefined ? [facts.playing] : []), ...[...facts.rounds].reverse()];
}

export function coderRows(facts: ContestFacts): CoderRow[] {
	return roundsShown(facts).flatMap((round) => round.candidates.map((coder) => ({ round, coder })));
}

/** Whether `r` can go on with it: a finished contest and one whose number never held still are over. */
export const resumable = (facts: ContestFacts): boolean =>
	!["running", "finished", "noisy-measure"].includes(facts.state);

/** The round a vote goes to: the one under the cursor while it waits, else the first that does. */
export function roundToVote(facts: ContestFacts, at: CoderRow | undefined): RoundFacts | undefined {
	return at?.round.state === "vote" ? at.round : waitingRound(facts);
}

export function contestRowLines(
	theme: PancodeTheme,
	facts: ContestFacts,
	options: { focused: boolean; width: number },
): string[] {
	const [kind, label] = waitingRound(facts) !== undefined ? (["pending", "your vote"] as const) : STATE[facts.state];
	const meta = `${statusChip(theme, kind, label)}${theme.fg("annotation", ` ${GLYPH.sep} ${facts.form}`)}`;
	return selectionRow(theme, { ...options, label: flat(facts.task), meta });
}

export function standingsLines(theme: PancodeTheme, { coders, waiting }: Standings, width: number): string[] {
	if (coders.length === 0) return [];
	const table = tableRows(
		theme,
		{
			header: true,
			columns: [
				{ label: "coder", priority: 3 },
				{ label: "won", align: "right", priority: 2 },
				{ label: "tied", align: "right", priority: 1 },
				{ label: "rounds", align: "right", priority: 2 },
			],
			rows: coders.map((each) => [each.coder, String(each.won), String(each.tied), String(each.rounds)]),
		},
		width,
	);
	return [
		sectionRule(theme, width, "Arena standings", waiting > 0 ? { meta: `${waiting} still to vote on` } : {}),
		...table,
	];
}

export function emptyLines(theme: PancodeTheme, width: number): string[] {
	const one = (says: string, how: string): string[] => [
		...emptyState(theme, says, width),
		...commandBlock(theme, how, width),
		"",
	];
	return [
		...one(
			"An arena gives 2 to 4 models one task, and you vote blind on what each built.",
			'/arena "<task>" --coder <connection>/<model> --coder <connection>/<model>',
		),
		...one(
			"A climb improves one measured number round by round and keeps only real gains.",
			'/climb "<task>" --check <id> --metric <key> --direction min --rounds 5',
		),
	];
}

/** What a coder is doing, or how its round ended for it. */
function coderState({ round, coder }: CoderRow): TableCell {
	if (round.state === "running")
		return {
			queued: { text: "queued", tone: "muted" as const },
			working: { text: "working", tone: "accent" as const },
			finished: { text: "done, waits", tone: "neutral" as const },
			failed: { text: "did not finish", tone: "error" as const },
		}[coder.work ?? "working"];
	if (coder.failed === "candidate") return { text: "did not finish", tone: "error" };
	if (coder.failed !== undefined) return { text: "cannot win", tone: "error" };
	if (coder.commit === undefined) return { text: "no change", tone: "muted" };
	if (round.state === "vote") return { text: "ready", tone: "action" };
	if (round.winner === coder.name) return { text: round.by === undefined ? "kept" : "won", tone: "success" };
	return { text: round.state === "tie" ? "tied" : "not kept", tone: "muted" };
}

/** `1 file +12 −3` from git's own count. */
function changeText(change: string | null): string {
	const [files, added, removed] = [/(\d+) file/u, /(\d+) insertion/u, /(\d+) deletion/u].map(
		(count) => count.exec(change ?? "")?.[1],
	);
	if (files === undefined) return "";
	return `${files} ${files === "1" ? "file" : "files"} +${added ?? 0} ${GLYPH.minus}${removed ?? 0}`;
}

function gateText(coder: Coder): TableCell {
	if (coder.failed !== undefined && coder.failed !== "candidate")
		return { text: `${GLYPH.error} ${coder.failed}`, tone: "error" };
	if (coder.commit === undefined || coder.failed !== undefined) return { text: "" };
	return { text: `${GLYPH.ok} passed`, tone: "success" };
}

/** The coders of every round as one table, so a column stands in one place all the way down. */
function coderTable(
	theme: PancodeTheme,
	facts: ContestFacts,
	view: { cursor: number; changeOf: (coder: Coder) => string | null; width: number },
): string[] {
	const rows = coderRows(facts);
	const some = (has: (row: CoderRow) => boolean): boolean => rows.some(has);
	const columns: Array<[boolean, { label: string; align?: "right"; priority: number }, (row: CoderRow) => TableCell]> = [
		[true, { label: "  ", priority: 9 }, (row) => ({ text: `  ${row.coder.name}` })],
		[
			some(({ coder }) => coder.route !== undefined),
			{ label: "coder", priority: 8 },
			({ coder }) => (coder.route === undefined ? { text: "hidden", tone: "muted" } : { text: coder.route }),
		],
		[true, { label: "state", priority: 7 }, coderState],
		[
			some(({ coder }) => coder.ms !== undefined),
			{ label: "time", align: "right", priority: 3 },
			({ coder }) => ({ text: coder.ms === undefined ? "" : formatElapsed(coder.ms), tone: "muted" }),
		],
		[
			some(({ coder }) => coder.commit !== undefined),
			{ label: "change", priority: 4 },
			({ coder }) => ({ text: changeText(view.changeOf(coder)) }),
		],
		[
			facts.score !== undefined && some(({ coder }) => coder.score !== undefined),
			{ label: facts.score?.metric ?? "", align: "right", priority: 6 },
			({ coder }) => ({ text: coder.score === undefined ? "" : String(Number(coder.score.toPrecision(6))) }),
		],
		[
			facts.gates.length > 0 && some(({ coder }) => coder.commit !== undefined),
			{ label: "gates", priority: 5 },
			({ coder }) => gateText(coder),
		],
	];
	const kept = columns.filter(([shown]) => shown);
	const lines = tableRows(
		theme,
		{
			header: true,
			columns: kept.map(([, column]) => column),
			rows: rows.map((row) => kept.map(([, , cell]) => cell(row))),
		},
		view.width,
	);
	return lines.map((line, at) =>
		at === view.cursor + 2
			? line.replace(
					`  ${rows[view.cursor]?.coder.name}`,
					theme.style("selectedOption", `${GLYPH.cursor} ${rows[view.cursor]?.coder.name}`, {
						bold: true,
						bg: "selectionBackground",
					}),
				)
			: line,
	);
}

/** What is left of the limits a contest runs under, and what it spent. */
function limitsText({ deadlineAt, costCapUsd, spentUsd, state }: ContestFacts): string {
	const spent = renderUsdSpend(spentUsd, undefined);
	return [
		...(deadlineAt !== undefined && state === "running" ? [`${formatCountdown(deadlineAt - Date.now())} left`] : []),
		...(costCapUsd !== undefined ? [`${spent} of ${renderUsdLimit(costCapUsd)} spent`] : [`${spent} spent`]),
		...(deadlineAt === undefined && costCapUsd === undefined && state === "running" ? ["no limit set"] : []),
	].join(` ${GLYPH.sep} `);
}

function takeLines(theme: PancodeTheme, branch: string, width: number): string[] {
	return [
		...factRows(theme, [{ label: "branch", value: branch }], width),
		...commandBlock(theme, `git merge ${branch}`, width, { tone: "success" }),
	];
}

/** A climb's result: each change it kept, the gain over the first commit, and how to take it. */
function climbLines(theme: PancodeTheme, facts: ContestFacts, width: number): string[] {
	const kept = facts.rounds.filter((round) => round.gain !== undefined);
	if (facts.branch === undefined) return [];
	const steps = kept.map((round) => {
		const gain = round.gain?.median ?? 0;
		const score = round.candidates.find((each) => each.name === round.winner)?.score;
		const number = score === undefined ? "" : ` ${facts.score?.metric} ${Number(score.toPrecision(6))}`;
		return `round ${round.round}${number} ${gain >= 0 ? "+" : ""}${(gain * 100).toFixed(1)}%`;
	});
	const rows: Fact[] = [
		{ label: "kept", value: ["start", ...steps].join(` ${GLYPH.next} `) },
		...(facts.gain !== undefined
			? [{ label: "total", value: `${formatGain(facts.gain)} against the start`, tone: "success" as const }]
			: []),
	];
	return [
		sectionRule(theme, width, "Result"),
		...factRows(theme, rows, width),
		...takeLines(theme, facts.branch, width),
		"",
	];
}

/** The chosen contest in full, and the row its cursor stands on. */
export function contestDetail(
	theme: PancodeTheme,
	facts: ContestFacts,
	/** `cursor` is -1 while the list has the keys. */
	view: { cursor: number; changeOf: (coder: Coder) => string | null; width: number },
): { lines: string[]; cursorRow: number } {
	const { width } = view;
	const { score, gates, form, state } = facts;
	const task = wrapPaths(flat(facts.task), width);
	const last = task[TASK_ROWS - 1];
	const pick = {
		vote: "your vote, before you know who built what",
		judge: "a judge model",
		score:
			score === undefined
				? ""
				: `the ${score.direction === "min" ? "lowest" : "highest"} ${score.metric} from ${score.check}`,
	}[facts.pick];
	const done = facts.rounds.length;
	const measures = state === "running" && form === "climb" && done === 0 && facts.playing === undefined;
	const rows: Fact[] = [
		{
			label: "rounds",
			value: `${facts.playing !== undefined ? `${facts.playing.round} of ${facts.roundsPlanned} is running` : `${done} of ${facts.roundsPlanned} played`}`,
		},
		{ label: form === "climb" ? "number" : "decided by", value: pick },
		...(gates.length > 0 ? [{ label: "gates", value: gates.join(", ") }] : []),
		{ label: "budget", value: limitsText(facts) },
	];
	const stopped = !["running", "finished", "canceled", "interrupted"].includes(state);
	const lines = [
		titleRow(theme, form === "arena" ? "Arena" : "Climb", width, { meta: facts.id }),
		...(task.length > TASK_ROWS && last !== undefined
			? [...task.slice(0, TASK_ROWS - 1), cutRowWithEllipsis(last, width)]
			: task),
		...factRows(theme, rows, width),
		...(stopped ? wrapPaths(theme.fg("warning", stateLine(facts, `/${form}`)), width) : []),
		...(measures
			? wrapPaths(theme.fg("annotation", "Measures the first commit against itself before round 1."), width)
			: []),
		"",
		...climbLines(theme, facts, width),
	];
	const table = coderTable(theme, facts, view);
	let cursorRow = 0;
	let at = 0;
	const rounds = roundsShown(facts);
	if (rounds.length > 0) lines.push(...table.slice(0, 2));
	for (const round of rounds) {
		const waits = round.state === "vote";
		lines.push(sectionRule(theme, width, `Round ${round.round}`, waits ? { meta: "waits for your vote" } : {}));
		for (const _coder of round.candidates) {
			if (at === view.cursor) cursorRow = lines.length;
			lines.push(table[2 + at] ?? "");
			at += 1;
		}
		if (waits || round.state === "running") continue;
		const tone = round.state === "kept" ? "success" : "annotation";
		lines.push(...wrapPaths(theme.fg(tone, roundLine(round, form)), Math.max(1, width - 2)).map((row) => `  ${row}`));
		if (form === "arena" && round.branch !== undefined) lines.push(...takeLines(theme, round.branch, width));
	}
	// The table's own last line names the columns a narrow width dropped.
	lines.push(...table.slice(2 + at));
	return { lines, cursorRow };
}

/** The keys that do something now, in the order a reader needs them. */
export function contestHints(
	facts: ContestFacts | undefined,
	view: { focus: "list" | "coders" | "answer"; at: CoderRow | undefined },
): HintEntry[] {
	if (facts === undefined) return [];
	const round = roundToVote(facts, view.at);
	return [
		...(view.focus === "answer"
			? [
					{ key: "↑↓", verb: "scroll" },
					{ key: "tab", verb: "next coder" },
				]
			: [
					{ key: "↑↓", verb: "select" },
					...(coderRows(facts).length > 0
						? [{ key: "enter", verb: view.focus === "list" ? "coders" : "answer and diff" }]
						: []),
				]),
		...(round !== undefined
			? [
					{ key: `a-${round.candidates.at(-1)?.name.toLowerCase()}`, verb: "vote", critical: true },
					{ key: "t", verb: "tie" },
					{ key: "n", verb: "none" },
				]
			: []),
		...(facts.state === "running" ? [{ key: "x", verb: "cancel" }] : []),
		...(resumable(facts) ? [{ key: "r", verb: "resume" }] : []),
	];
}
