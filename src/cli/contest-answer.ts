// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What a contest that picks no winner found: how often each side passed its gates and what a run of it took. `show`,
 * `--json`, the session's screen and the web GUI all print this one answer.
 *
 * Passes are in the contest's own record. The rest is read from the run records, which PanCode drops after a while: what
 * they no longer hold is "gone" or "not known" here, and never 0.
 */
import { relative, resolve } from "node:path";
import { formatElapsed } from "../core/format-time.js";
import type { FactSum } from "../core/telemetry/fact.js";
import { factKnownValue } from "../core/telemetry/known.js";
import { sumFactSums, sumFacts, sumRunSpend, sumRunTokens } from "../core/telemetry/pricing.js";
import { renderCompactCount, renderPricingSum } from "../core/telemetry/render.js";
import { ToolNames } from "../core/tool-names.js";
import type { ContestSettings, ContestView } from "../domains/agentives/index.js";
import { compileScopedRules } from "../domains/context/scoped-rule-reminder.js";
import { readRunFeed } from "../domains/dispatch/run-feed.js";
import { runResultReader } from "../domains/dispatch/run-result-facts.js";
import { readLedgerSnapshot } from "../domains/dispatch/state.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { median } from "../tools/verify/paired-grade.js";
import type { RoundFacts } from "./contest.js";

type Without = NonNullable<ContestSettings["without"]>;
/** The attempts of one coder in one round, oldest first, or null when the run ledger no longer holds every one. */
type Attempts = ReadonlyArray<RunEnvelope> | null;
interface CoderRun {
	name: string;
	passed: boolean;
	attempts: Attempts;
}

/** Medians per run; one that no run record tells is absent. */
interface AnswerRow {
	name: string;
	runs: number;
	passed: number;
	/** Runs that got the unit, out of those whose record says whether they did. */
	given?: { yes: number; known: number };
	tokens?: number;
	ms?: number;
	usd?: number;
}

export interface ContestAnswer {
	/** What the passes say of the unit. A contest between models has only the table. */
	result?: "helps" | "hurts" | "no-difference" | "too-few-runs" | "never-passes" | "never-touched";
	verdict?: string;
	rows: AnswerRow[];
	/** The rows as they are shown, under their header. */
	table: string[][];
}

/** From here on a result without a difference says something; it is the default too. */
const ENOUGH_ROUNDS = 8;
const HEADING = { always: "in prompt", "on-read": "read", offered: "loaded" } as const;

const choose = (from: number, count: number): number => {
	let ways = 1;
	for (let at = 1; at <= count; at += 1) ways = (ways * (from - count + at)) / at;
	return ways;
};

/** Whether `high` against `low` passes out of `runs` each is a difference at 5%, by Fisher's exact test on both sides. */
function differs(high: number, low: number, runs: number): boolean {
	const passes = high + low;
	let ways = 0;
	for (let count = high; count <= Math.min(runs, passes); count += 1)
		ways += choose(runs, count) * choose(runs, passes - count);
	return (2 * ways) / choose(2 * runs, passes) <= 0.05;
}

/** The smallest gap around the one seen that would have been a difference: a pair elsewhere may need less. */
function smallestGap(high: number, low: number, runs: number): number | undefined {
	for (let gap = high - low + 1; gap <= runs; gap += 1)
		for (let more = Math.max(high, gap); more <= Math.min(runs, low + gap); more += 1)
			if (differs(more, more - gap, runs)) return gap;
	return undefined;
}

function verdictOf(
	{ unit, given: when }: Without,
	{ passed, runs, given }: AnswerRow,
	without: number,
): Pick<ContestAnswer, "result" | "verdict"> {
	if (runs === 0) return { result: "too-few-runs", verdict: "Nothing to compare: in no round did both coders start." };
	if (given?.yes === 0 && given.known === runs) {
		const how =
			when === "offered" ? `offered in ${runs} of ${runs} runs, loaded in none` : "no run read a file it is for";
		const verdict = `The run never touched ${unit}: ${how}. The numbers below say nothing about it.`;
		return { result: "never-touched", verdict };
	}
	const [high, low] = [Math.max(passed, without), Math.min(passed, without)];
	if (high === 0)
		return {
			result: "never-passes",
			verdict: `Neither side ever passed, so this says nothing about ${unit}: the task or the check is too hard.`,
		};
	const counts = `${passed} of ${runs} passed with it, ${without} of ${runs} without`;
	if (differs(high, low, runs)) {
		const result = passed > without ? "helps" : "hurts";
		// Once run records are gone, this is all that is left of a unit no run ever touched.
		const untold = when === "offered" ? "loaded it" : "read a file it is for";
		const doubt = given?.yes === 0 ? ` No record says that a run ${untold}.` : "";
		return { result, verdict: `${unit} ${result}: ${counts}.${doubt}` };
	}
	const gap = smallestGap(high, low, runs);
	const shows =
		gap === undefined
			? "3 rounds or fewer can never show a difference"
			: `${runs} rounds show only a gap of ${gap} or more`;
	return runs < ENOUGH_ROUNDS
		? { result: "too-few-runs", verdict: `Too few runs to tell: ${counts}. ${shows}; the default is ${ENOUGH_ROUNDS}.` }
		: {
				result: "no-difference",
				verdict: `No difference shown: ${counts}. ${shows}; a smaller effect may still be there.`,
			};
}

/** Whether a run read or changed a file the rule is for, which is when it gets the rule; undefined when its feed cannot tell. */
function readsUnder(matchers: ReadonlyArray<RegExp>, { id, cwd }: RunEnvelope): boolean | undefined {
	if (matchers.length === 0) return undefined;
	const feed = readRunFeed(id, { tailBytes: Number.MAX_SAFE_INTEGER });
	let told = feed.present && !feed.truncated;
	for (const line of feed.lines) {
		if (line.kind !== "event" || line.outcome !== "ok" || line.notExecuted !== undefined) continue;
		if (![ToolNames.Read, ToolNames.Edit, ToolNames.Write].some((name) => name === line.tool)) continue;
		// A read of several files keeps no path.
		if (line.callFacts === undefined) told = false;
		else {
			const path = relative(cwd, resolve(cwd, line.callFacts.target)).replaceAll("\\", "/");
			if (matchers.some((each) => each.test(path))) return true;
		}
	}
	return told ? false : undefined;
}

/** Whether the coder that has the unit got it in a round, from the records of its attempts. */
function unitReached({ unit, given, paths = [] }: Without): (attempts: Attempts) => boolean | undefined {
	if (given === "always") return () => true;
	const { rules } = compileScopedRules([{ id: unit, sourcePath: unit, paths, body: unit, enabled: true }]);
	const matchers = rules.flatMap((rule) => rule.matchers);
	const read = runResultReader();
	const skill = unit.slice(unit.indexOf(":") + 1);
	const got = (run: RunEnvelope): boolean | undefined =>
		given === "on-read"
			? readsUnder(matchers, run)
			: read(run.id).record?.settled?.skills.some(({ name }) => name === skill);
	return (attempts) => {
		const each = attempts?.map(got) ?? [undefined];
		return each.includes(true) || (each.includes(undefined) ? undefined : false);
	};
}

/** What the middle run took, as a sum so that it reads as one. A run whose own sum has a gap does not count. */
function middle(sums: ReadonlyArray<FactSum>): { value: number; sum: FactSum; of: number } | null {
	const whole = sums.filter((each) => each.unknownCount === 0 && each.coverage.measured + each.coverage.estimated > 0);
	if (whole.length === 0) return null;
	const value = median(whole.map(factKnownValue));
	return { value, sum: { ...sumFactSums(whole), measured: value, estimated: 0 }, of: whole.length };
}

function timeOf(attempts: ReadonlyArray<RunEnvelope>): FactSum {
	const [start, end] = [attempts[0]?.startedAt, attempts.at(-1)?.endedAt];
	return sumFacts([
		start && end
			? { kind: "measured", value: Date.parse(end) - Date.parse(start), source: "local-clock" }
			: { kind: "unknown", reason: "not-observed" },
	]);
}

function rowOf(name: string, coders: ReadonlyArray<CoderRun>, reached?: ReturnType<typeof unitReached>) {
	const runs = coders.length;
	const row: AnswerRow = { name, runs, passed: coders.filter((each) => each.passed).length };
	const cells = [name];
	const lost = coders.every(({ attempts }) => attempts === null) ? "gone" : "not known";
	if (reached !== undefined) {
		const told = coders.flatMap(({ attempts }) => reached(attempts) ?? []);
		row.given = { yes: told.filter(Boolean).length, known: told.length };
		const rest = told.length < runs ? `, ${runs - told.length} ${lost}` : "";
		cells.push(told.length === 0 ? lost : `${row.given.yes} of ${told.length}${rest}`);
	}
	cells.push(`${row.passed} of ${runs}`);
	const held = coders.flatMap(({ attempts }) => (attempts === null ? [] : [attempts]));
	const spend = sumRunSpend(held.flat());
	const measures: ["tokens" | "ms" | "usd", FactSum[], (sum: FactSum) => string][] = [
		["tokens", held.map((each) => sumRunTokens(each).total), renderCompactCount],
		["ms", held.map(timeOf), (sum) => formatElapsed(factKnownValue(sum))],
		["usd", held.map((each) => sumRunSpend(each).usd), (usd) => renderPricingSum({ ...spend, usd })],
	];
	for (const [key, sums, show] of measures) {
		const found = middle(sums);
		if (found !== null) row[key] = found.value;
		const of = found !== null && found.of < runs ? ` (${found.of} of ${runs})` : "";
		cells.push(found === null ? lost : `${show(found.sum)}${of}`);
	}
	return { row, cells };
}

export const hasPassed = ({ commit, failed }: RoundFacts["candidates"][number]): boolean =>
	commit !== undefined && failed === undefined;

/** Answers by contest: once it has stopped only another round changes one, and its screen asks every second. */
const kept = new Map<string, { rounds: number; answer: ContestAnswer }>();

/** The answer of a contest that has stopped; `facts` are its rounds as `show` has them. */
export function contestAnswer(view: ContestView, facts: ReadonlyArray<RoundFacts>): ContestAnswer | undefined {
	const { id, rounds, settings } = view;
	const { pick, without } = settings;
	if (pick !== "none" || rounds.length === 0) return undefined;
	const last = kept.get(id);
	if (last?.rounds === rounds.length) return last.answer;
	const ledger = [...readLedgerSnapshot(null).runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
	const played = rounds.map(({ collective }, at) =>
		(facts[at]?.candidates ?? []).flatMap((candidate, index): CoderRun[] => {
			const seat = index + 1;
			const joined = (view.runs ?? []).filter((each) => each.collective === collective?.id && each.member === `m${seat}`);
			const own = ledger.filter(
				({ gate }) => gate?.cycle === seat && collective?.policy.origin === `compete:${gate.group}`,
			);
			// A coder that never started says nothing of the unit or its model.
			if (joined.length + own.length === 0) return [];
			const whole = joined.every(({ run }) => own.some((each) => each.id === run));
			const name = without === undefined ? (candidate.route ?? candidate.name) : candidate.name;
			return [{ name, passed: hasPassed(candidate), attempts: whole ? own : null }];
		}),
	);
	// With and without are compared over the same rounds.
	const compared = without === undefined ? played : played.filter((coders) => coders.length === settings.routes.length);
	const names =
		without === undefined ? [...new Set(compared.flat().map(({ name }) => name))].sort() : ["with", "without"];
	const lines = names.map((name) =>
		rowOf(
			name,
			compared.flat().filter((each) => each.name === name),
			without && (name === "with" ? unitReached(without) : () => false),
		),
	);
	const rows = lines.map(({ row }) => row);
	const [first, second] = rows;
	const answer: ContestAnswer = {
		...(without !== undefined && first && second ? verdictOf(without, first, second.passed) : {}),
		rows,
		table:
			compared.length === 0
				? []
				: [
						["", ...(without === undefined ? [] : [HEADING[without.given]]), "passed", "tokens", "time", "cost"],
						...lines.map(({ cells }) => cells),
					],
	};
	const leftOut = played.length - compared.length;
	if (leftOut > 0 && compared.length > 0)
		answer.verdict += ` Left out: ${leftOut} of ${played.length} rounds, where a coder did not start.`;
	kept.set(id, { rounds: rounds.length, answer });
	return answer;
}

/** The answer for a reader of plain text. */
export function answerLines({ verdict, table }: ContestAnswer): string[] {
	const widths = table[0]?.map((_cell, column) => Math.max(...table.map((row) => row[column]?.length ?? 0))) ?? [];
	return [
		...(verdict === undefined ? [] : [verdict]),
		...table.map((row) => `  ${row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ")}`.trimEnd()),
	];
}
