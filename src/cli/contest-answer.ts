// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What a contest that picks no winner found: how often each side passed its gates and what a run of it took. `show`,
 * `--json`, the session's screen and the web GUI all print this one answer. Passes are in the contest's own record; the
 * rest is in the run records, which PanCode drops after a while. What they no longer hold is "gone" or "not known" here,
 * and never 0.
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
import { localClock } from "../domains/telemetry/read-model/primitives.js";
import { median } from "../tools/verify/paired-grade.js";
import type { RoundFacts } from "./contest.js";

type Without = NonNullable<ContestSettings["without"]>;
/** One coder in one round. Its attempts are oldest first, and null once the run ledger no longer holds every one. */
type CoderRun = { name: string; passed: boolean; attempts: RunEnvelope[] | null };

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
const HEADING = { always: "in prompt", "on-read": "read", offered: "loaded" };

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

function verdictOf({ unit, given: when }: Without, row: AnswerRow, without: number): [ContestAnswer["result"], string] {
	const { passed, runs, given } = row;
	if (runs === 0) return ["too-few-runs", "Nothing to compare: in no round did both coders start."];
	const touched = when === "offered" ? "loaded it" : "read a file it is for";
	if (given?.yes === 0 && given.known === runs) {
		const how = when === "offered" ? `offered in ${runs} of ${runs} runs, loaded in none` : `no run ${touched}`;
		return ["never-touched", `The run never touched ${unit}: ${how}. The numbers below say nothing about it.`];
	}
	const [high, low] = [Math.max(passed, without), Math.min(passed, without)];
	if (high === 0) {
		const why = "the task or the check is too hard";
		return ["never-passes", `Neither side ever passed, so this says nothing about ${unit}: ${why}.`];
	}
	const counts = `${passed} of ${runs} passed with it, ${without} of ${runs} without`;
	if (differs(high, low, runs)) {
		const result = passed > without ? "helps" : "hurts";
		// Once run records are gone, this is all that is left of a unit no run ever touched.
		return [result, `${unit} ${result}: ${counts}.${given?.yes === 0 ? ` No record says that a run ${touched}.` : ""}`];
	}
	const gap = smallestGap(high, low, runs);
	const shows = gap
		? `${runs} rounds show only a gap of ${gap} or more`
		: "3 rounds or fewer can never show a difference";
	return runs < ENOUGH_ROUNDS
		? ["too-few-runs", `Too few runs to tell: ${counts}. ${shows}; the default is ${ENOUGH_ROUNDS}.`]
		: ["no-difference", `No difference shown: ${counts}. ${shows}; a smaller effect may still be there.`];
}

/** Whether any of them is true; undefined when none is and one cannot tell. */
const any = (each: ReadonlyArray<boolean | undefined>): boolean | undefined =>
	each.includes(true) || (each.includes(undefined) ? undefined : false);

/** Whether a coder got the unit, as its runs' own records tell. A rule for some files comes with the first one it touches. */
function unitReached({ unit, given, paths = [] }: Without): (coder: CoderRun) => boolean | undefined {
	if (given === "always") return () => true;
	const read = runResultReader();
	const { rules } = compileScopedRules([{ id: unit, sourcePath: unit, paths, body: unit, enabled: true }]);
	const got = ({ id, cwd }: RunEnvelope): boolean | undefined => {
		if (given === "offered") return read(id).record?.settled?.skills.some(({ name }) => `skill:${name}` === unit);
		const { present, truncated, lines } = readRunFeed(id, { tailBytes: Number.MAX_SAFE_INTEGER });
		const touched = lines.flatMap((line) => {
			if (line.kind !== "event" || line.outcome !== "ok" || line.notExecuted !== undefined) return [];
			if (![ToolNames.Read, ToolNames.Edit, ToolNames.Write].some((name) => name === line.tool)) return [];
			// A read of several files keeps no path.
			if (line.callFacts === undefined) return [undefined];
			const path = relative(cwd, resolve(cwd, line.callFacts.target)).replaceAll("\\", "/");
			return rules.some(({ matchers }) => matchers.some((each) => each.test(path)));
		});
		return any([present && !truncated && rules.length > 0 ? false : undefined, ...touched]);
	};
	return ({ attempts }) => any(attempts?.map(got) ?? [undefined]);
}

function rowOf(name: string, all: ReadonlyArray<CoderRun>, reached?: ReturnType<typeof unitReached>) {
	const coders = all.filter((each) => each.name === name);
	const runs = coders.length;
	const held = coders.flatMap(({ attempts }) => (attempts === null ? [] : [attempts]));
	const lost = held.length === 0 ? "gone" : "not known";
	const row: AnswerRow = { name, runs, passed: coders.filter((each) => each.passed).length };
	const cells = [name];
	if (reached !== undefined) {
		const told = coders.flatMap((each) => reached(each) ?? []);
		row.given = { yes: told.filter(Boolean).length, known: told.length };
		const rest = told.length < runs ? `, ${runs - told.length} ${lost}` : "";
		cells.push(told.length === 0 ? lost : `${row.given.yes} of ${told.length}${rest}`);
	}
	cells.push(`${row.passed} of ${runs}`);
	const took = (each: RunEnvelope[]): FactSum => {
		const [start, end] = [each[0]?.startedAt, each.at(-1)?.endedAt];
		return sumFacts(start && end ? [localClock(Date.parse(end) - Date.parse(start))] : []);
	};
	const price = (usd: FactSum): string => renderPricingSum({ ...sumRunSpend(held.flat()), usd });
	/** The middle run's, shown as a sum so that it reads as one. A run whose own sum has a gap does not count. */
	const measure = (key: "tokens" | "ms" | "usd", of: typeof took, show: typeof price) => {
		const whole = held
			.map(of)
			.filter((each) => each.unknownCount === 0 && each.coverage.measured + each.coverage.estimated > 0);
		if (whole.length === 0) return void cells.push(lost);
		row[key] = median(whole.map(factKnownValue));
		const shown = show({ ...sumFactSums(whole), measured: row[key], estimated: 0 });
		cells.push(whole.length < runs ? `${shown} (${whole.length} of ${runs})` : shown);
	};
	measure("tokens", (each) => sumRunTokens(each).total, renderCompactCount);
	measure("ms", took, (sum) => formatElapsed(factKnownValue(sum)));
	measure("usd", (each) => sumRunSpend(each).usd, price);
	return { row, cells };
}

export const hasPassed = ({ commit, failed }: RoundFacts["candidates"][number]): boolean =>
	commit !== undefined && failed === undefined;

/** A contest is read again only once its files change, and its screen asks every second. */
const kept = new WeakMap<ContestView, ContestAnswer>();

/** The answer of a contest that has stopped; `facts` are its rounds as `show` has them. */
export function contestAnswer(view: ContestView, facts: ReadonlyArray<RoundFacts>): ContestAnswer | undefined {
	const { pick, without } = view.settings;
	if (pick !== "none" || facts.length === 0) return undefined;
	const last = kept.get(view);
	if (last !== undefined) return last;
	const ledger = [...readLedgerSnapshot(null).runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
	const played = facts.map(({ candidates }, at) => {
		const collective = view.rounds[at]?.collective;
		return candidates.flatMap((coder, index): CoderRun[] => {
			const joined = (view.runs ?? []).filter(
				(each) => each.collective === collective?.id && each.member === `m${index + 1}`,
			);
			const own = ledger.filter(
				({ gate }) => gate?.cycle === index + 1 && collective?.policy.origin === `compete:${gate.group}`,
			);
			// A coder that never started says nothing of the unit or its model.
			if (joined.length + own.length === 0) return [];
			const whole = joined.every(({ run }) => own.some((each) => each.id === run));
			const name = without === undefined ? (coder.route ?? coder.name) : coder.name;
			return [{ name, passed: hasPassed(coder), attempts: whole ? own : null }];
		});
	});
	// With and without are compared over the same rounds.
	const compared = without === undefined ? played : played.filter((coders) => coders.length === 2);
	const coders = compared.flat();
	const names = without === undefined ? [...new Set(coders.map(({ name }) => name))].sort() : ["with", "without"];
	const sides = names.map((name) =>
		rowOf(name, coders, without && (name === "with" ? unitReached(without) : () => false)),
	);
	const [first, second] = sides;
	const [result, verdict] = without && first && second ? verdictOf(without, first.row, second.row.passed) : [];
	const leftOut = compared.length > 0 ? played.length - compared.length : 0;
	const rest = leftOut > 0 ? ` Left out: ${leftOut} of ${played.length} rounds, where a coder did not start.` : "";
	const header = ["", ...(without === undefined ? [] : [HEADING[without.given]]), "passed", "tokens", "time", "cost"];
	const answer: ContestAnswer = {
		...(result !== undefined ? { result, verdict: `${verdict}${rest}` } : {}),
		rows: sides.map(({ row }) => row),
		table: compared.length === 0 ? [] : [header, ...sides.map(({ cells }) => cells)],
	};
	kept.set(view, answer);
	return answer;
}
