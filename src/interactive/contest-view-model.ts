// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The rows of the contest screen, drawn from the facts `show` and `list` print (`src/cli/contest.ts`). Until a round has
 * its vote those facts leave out who built what, so nothing here has to hide it.
 */
import type { ContestFacts, RoundFacts, standingsOf } from "../cli/contest.js";
import { heldOutLine, roundLine, stateLine } from "../cli/contest.js";
import { formatCountdown, formatElapsed, formatWaitClock } from "../core/format-time.js";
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
	releaseSpaces,
	type StatusKind,
	sectionRule,
	selectionRow,
	statusChip,
	type TableCell,
	type TableColumn,
	tableRows,
	titleRow,
	wrapPaths,
} from "./theme/index.js";

type Coder = RoundFacts["candidates"][number];
type Standings = ReturnType<typeof standingsOf>;
/** One coder of one round: what the cursor of the right side stands on. */
export type CoderRow = { round: RoundFacts; coder: Coder };
/** `cursor` is -1 while the list has the keys. */
type DetailView = { cursor: number; changeOf: (coder: Coder) => string | null; width: number };

const TASK_ROWS = 3;
/** The column names and the line under them. */
const TABLE_HEAD = 2;
/** Keeps one step of the kept line on one row. */
const HELD_SPACE = "\u00a0";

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
function roundsShown(facts: ContestFacts): RoundFacts[] {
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
	/** `mark` keeps the chosen row told apart while the coders have the keys. */
	options: { focused: boolean; mark?: string; width: number },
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
			finished: { text: "done", tone: "success" as const },
			failed: { text: "did not finish", tone: "error" as const },
		}[coder.work ?? "working"];
	if (coder.failed === "candidate") return { text: "did not finish", tone: "error" };
	if (coder.failed !== undefined)
		return { text: round.state === "compared" ? "did not pass" : "cannot win", tone: "error" };
	if (coder.commit === undefined) return { text: "no change", tone: "muted" };
	if (round.state === "compared") return { text: "passed", tone: "success" };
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

function gateCell(coder: Coder): TableCell {
	if (coder.failed !== undefined && coder.failed !== "candidate")
		return { text: `${GLYPH.error} ${coder.failed}`, tone: "error" };
	if (coder.commit === undefined || coder.failed !== undefined) return { text: "" };
	return { text: `${GLYPH.ok} passed`, tone: "success" };
}

/** The coders of every round as one table, so a column stands in one place all the way down. */
function coderTable(theme: PancodeTheme, facts: ContestFacts, view: DetailView): string[] {
	const rows = coderRows(facts);
	const time = ({ ms, work }: Coder): string =>
		ms === undefined ? "" : (work === "working" ? formatWaitClock : formatElapsed)(ms);
	const columns: Array<[TableColumn, (row: CoderRow) => TableCell]> = [
		[{ label: "", priority: 9 }, ({ coder }) => ({ text: `  ${coder.name}` })],
		[{ label: "coder", priority: 8 }, ({ coder }) => ({ text: coder.route ?? "" })],
		// As wide as its longest word, so the columns hold still while a coder goes on.
		[{ label: "state".padEnd(14), priority: 7 }, coderState],
		[{ label: "time", align: "right", priority: 3 }, ({ coder }) => ({ text: time(coder), tone: "muted" })],
		[
			{ label: "change", priority: 4 },
			({ coder }) => ({
				// The column keeps its place while git counts.
				text: changeText(view.changeOf(coder)) || (coder.commit === undefined ? "" : " "),
			}),
		],
		[
			{ label: facts.score?.metric ?? "", align: "right", priority: 6 },
			({ coder }) => ({ text: coder.score === undefined ? "" : String(Number(coder.score.toPrecision(6))) }),
		],
		[{ label: "gates", priority: 5 }, ({ coder }) => (facts.gates.length > 0 ? gateCell(coder) : { text: "" })],
	];
	const told = columns.filter(([, cell]) => rows.some((row) => cell(row).text !== ""));
	const lines = tableRows(
		theme,
		{ header: true, columns: told.map(([column]) => column), rows: rows.map((row) => told.map(([, cell]) => cell(row))) },
		view.width,
	);
	const name = rows[view.cursor]?.coder.name;
	const chosen = { bold: true, bg: "selectionBackground" } as const;
	return lines.map((line, at) =>
		at === view.cursor + TABLE_HEAD && name !== undefined
			? line.replace(`  ${name}`, theme.style("selectedOption", `${GLYPH.cursor} ${name}`, chosen))
			: line,
	);
}

/** What is left of the limits a contest runs under, and what it spent. */
function limitsText({ deadlineAt, costCapUsd, spentUsd, state, playing }: ContestFacts): string {
	const cap = costCapUsd === undefined ? "" : ` of ${renderUsdLimit(costCapUsd)}`;
	return [
		...(deadlineAt !== undefined && state === "running" ? [`${formatCountdown(deadlineAt - Date.now())} left`] : []),
		// What the round in progress costs is known once it ends.
		`${renderUsdSpend(spentUsd, undefined)}${cap} spent${playing === undefined ? "" : " before this round"}`,
		...(deadlineAt === undefined && costCapUsd === undefined && state === "running" ? ["no limit set"] : []),
	].join(` ${GLYPH.sep} `);
}

function takeLines(theme: PancodeTheme, branch: string, width: number): string[] {
	return commandBlock(theme, `git merge ${branch}`, width, { tone: "success" });
}

/** A climb's result: each change it kept, the gain over the first commit, and how to take it. */
function climbLines(theme: PancodeTheme, facts: ContestFacts, width: number): string[] {
	const kept = facts.rounds.filter((round) => round.gain !== undefined);
	if (facts.branch === undefined) return [];
	const steps = kept.map((round) => {
		const gain = round.gain?.median ?? 0;
		const score = round.candidates.find((each) => each.name === round.winner)?.score;
		const number = score === undefined ? "" : ` ${facts.score?.metric} ${Number(score.toPrecision(6))}`;
		return `round ${round.round}:${number} ${gain >= 0 ? "+" : ""}${(gain * 100).toFixed(1)}%`.replaceAll(
			" ",
			HELD_SPACE,
		);
	});
	const { holdout } = facts;
	const heldOut = holdout === undefined ? null : heldOutLine(holdout);
	const rows: Fact[] = [
		{ label: "kept", value: ["start", ...steps].join(` ${GLYPH.next} `) },
		...(facts.gain !== undefined
			? [{ label: "total", value: `${formatGain(facts.gain)} against the start`, tone: "success" as const }]
			: []),
		...(heldOut !== null
			? [
					{
						label: "held out",
						value: `${holdout?.check}: ${heldOut}`,
						tone: holdout?.carried ? ("success" as const) : ("warning" as const),
					},
				]
			: []),
		{ label: "branch", value: facts.branch },
	];
	return [
		sectionRule(theme, width, "Result"),
		...factRows(theme, rows, width).map(releaseSpaces),
		...takeLines(theme, facts.branch, width),
		"",
	];
}

/** What a contest that picks no winner found, in the words and cells `show` prints. */
function answerRows(theme: PancodeTheme, { answer }: ContestFacts, width: number): string[] {
	if (answer === undefined) return [];
	const [header = [], ...rows] = answer.table;
	const columns = header.map((label, at) => ({ label, priority: header.length - at }));
	return [
		sectionRule(theme, width, "Result"),
		...(answer.verdict === undefined ? [] : wrapPaths(theme.fg("body", answer.verdict), width)),
		...tableRows(theme, { header: true, columns, rows }, width),
		"",
	];
}

/** What an open round waits for. */
function roundMeta({ state, candidates }: RoundFacts): string | undefined {
	if (state === "vote") return "waits for your vote";
	if (state !== "running") return undefined;
	const done = candidates.every(({ work }) => work === "finished" || work === "failed");
	return done ? "checking what they built" : "coders at work";
}

/** What a reader must know of a contest's state beyond its name, or null. */
function stateNote(facts: ContestFacts): string | null {
	const { form, state, rounds, playing } = facts;
	if (state === "finished") return null;
	if (state === "running") {
		// The two measurements a climb makes outside its rounds take a while and show nothing else.
		if (form === "arena" || playing !== undefined) return null;
		if (rounds.length === 0) return "First the start is measured against itself, to see how steady the number is.";
		return rounds.length === facts.roundsPlanned ? "Last, the result is measured against the start." : null;
	}
	if (state === "canceled" || state === "interrupted")
		return `Stopped in round ${rounds.length + 1}; r plays that round again from its start.`;
	return stateLine(facts, `/${form}`);
}

/** The chosen contest in full, and the row its cursor stands on. */
export function contestDetail(
	theme: PancodeTheme,
	facts: ContestFacts,
	view: DetailView,
): { lines: string[]; cursorRow: number } {
	const { width } = view;
	const { score, gates, form, playing, roundsPlanned } = facts;
	const best = score?.direction === "min" ? "lowest" : "highest";
	const pick = {
		vote: "your vote, before you know who built what",
		judge: "a judge model",
		score: `the ${best} ${score?.metric} from ${score?.check}`,
		none: "nobody; it compares how the coders did",
	}[facts.pick];
	const played = playing === undefined ? `${facts.rounds.length} of ${roundsPlanned} played` : undefined;
	const task = wrapPaths(flat(facts.task), width);
	const cut = task.length > TASK_ROWS ? [cutRowWithEllipsis(task[TASK_ROWS - 1] ?? "", width)] : [];
	const note = stateNote(facts);
	const lines = [
		titleRow(theme, form === "arena" ? "Arena" : "Climb", width, { meta: facts.id }),
		...task.slice(0, TASK_ROWS - cut.length),
		...cut,
		...factRows(
			theme,
			[
				{ label: "rounds", value: played ?? `${playing?.round} of ${roundsPlanned} is running` },
				{ label: "decided by", value: pick },
				...(facts.without !== undefined ? [{ label: "without", value: facts.without }] : []),
				...(gates.length > 0 ? [{ label: "gates", value: gates.join(", ") }] : []),
				{ label: "budget", value: limitsText(facts) },
			],
			width,
		),
		...(note === null ? [] : wrapPaths(theme.fg("warning", note), width)),
		"",
		...climbLines(theme, facts, width),
		...answerRows(theme, facts, width),
	];
	const table = coderTable(theme, facts, view);
	let cursorRow = 0;
	let at = 0;
	const rounds = roundsShown(facts);
	if (rounds.length > 0) lines.push(...table.slice(0, TABLE_HEAD));
	for (const round of rounds) {
		const meta = roundMeta(round);
		lines.push(sectionRule(theme, width, `Round ${round.round}`, meta === undefined ? {} : { meta }));
		for (const _coder of round.candidates) {
			if (at === view.cursor) cursorRow = lines.length;
			lines.push(table[TABLE_HEAD + at] ?? "");
			at += 1;
		}
		if (meta !== undefined) continue;
		const tone = round.state === "kept" ? "success" : "annotation";
		lines.push(...wrapPaths(theme.fg(tone, roundLine(round, form)), Math.max(1, width - 2)).map((row) => `  ${row}`));
		if (form === "arena" && round.branch !== undefined)
			lines.push(...takeLines(theme, round.branch, width - 2).map((row) => `  ${row}`));
	}
	// The table's own last line names the columns a narrow width dropped.
	lines.push(...table.slice(TABLE_HEAD + at));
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
