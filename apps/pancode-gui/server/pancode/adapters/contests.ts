// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostname } from "node:os";
import { parseRouteTarget } from "../../../../../src/core/routes.js";
import { readDispatchHistory, readRunInspection } from "../../../../../src/domains/dispatch/index.js";
import {
	awaitsVote,
	type ContestView,
	ledgerDir,
	ledgerFilesVersion,
	readContest as readContestRecord,
	readContests,
} from "../../../../../src/session-control/collectives-view.js";
import type { ContestAnswer, ContestCoder, ContestLive, ContestRequest } from "../../../contracts/contests.js";
import { AppProblem } from "../../services/problem.js";
import { processAlive } from "../http-shims.js";

const groupOf = ({ policy }: ContestView["collectives"][number]) => policy.origin.slice(policy.origin.indexOf(":") + 1);

/**
 * The rounds whose coders nobody may tell apart yet: those that wait for the operator's vote and the one being played.
 * A round that was interrupted never gets a vote, so it is one of them only as long as another is.
 */
function blindRounds(view: ContestView): ContestView["collectives"] {
	const { settings, stop, rounds, collectives } = view;
	const { pick, owner } = settings;
	const waiting = rounds.filter((round) => awaitsVote(view, round));
	const played = stop === undefined && (owner.host !== hostname() || processAlive(owner.pid));
	if (pick !== "vote" || (waiting.length === 0 && !played)) return [];
	const told = rounds.filter((round) => !waiting.includes(round)).map(({ collective }) => collective);
	return collectives.filter((each) => !told.includes(each));
}

/**
 * What `pancode arena|climb show --json` leaves out: the round in progress, how long each coder worked, and what it
 * answered. As the command does, it leaves out the time of a coder that is done until the vote: the operator who saw
 * the last round's votes would know the slow model by it.
 */
export function readContest(input: ContestRequest): ContestLive | ContestAnswer {
	const view = readContestRecord(input.id);
	if (view === null) throw new AppProblem("not_found", `There is no contest ${input.id}.`);
	const { rows } = readDispatchHistory();
	const blind = blindRounds(view);
	const coders = view.settings.routes.map((_route, index) => `m${index + 1}`);
	if (input.kind === "rounds") {
		const runs = new Map(rows.map((row) => [row.id, row]));
		return {
			version: ledgerFilesVersion(ledgerDir(input.id)),
			rounds: view.collectives
				.filter(({ close }) => close?.outcome !== "canceled")
				.map((round) =>
					coders.map((member, index): ContestCoder => {
						const own = round.attempts.filter((each) => each.member === member);
						const [first, last] = [own[0], own.at(-1)].map((each) => runs.get(each?.run ?? ""));
						const outcome = own.at(-1)?.end?.outcome;
						const ended = outcome === "succeeded" || outcome === "canceled" ? outcome : "failed";
						const timed = outcome === undefined || !blind.includes(round);
						return {
							name: "ABCD"[index] as ContestCoder["name"],
							state: outcome !== undefined ? ended : own.length === 0 ? "waiting" : "running",
							...(timed && first !== undefined ? { startedAt: first.startedAt } : {}),
							...(timed && outcome !== undefined && last?.endedAt ? { endedAt: last.endedAt } : {}),
						};
					}),
				),
		};
	}
	const round = view.rounds.find((each) => each.round === input.round)?.collective;
	const member = coders["ABCD".indexOf(input.coder)];
	const run = round?.attempts.filter((each) => each.member === member).at(-1)?.run;
	const result = run === undefined ? undefined : readRunInspection(run).record?.result;
	const output = result?.state === "resolved" ? result.value.output : null;
	const report = output?.structured?.data as { summary?: unknown } | undefined;
	const models =
		round !== undefined && blind.includes(round)
			? [
					...view.settings.routes.map((route) => parseRouteTarget(route)?.model ?? route),
					...rows.filter(({ gate }) => gate?.group === groupOf(round)).map(({ wireModelId }) => wireModelId),
				]
			: [];
	return {
		answer: typeof report?.summary === "string" ? report.summary : (output?.text ?? null),
		names: models.flatMap((model) => [model, model.split("/").at(-1) as string]),
	};
}

/** What names the coders of the blind rounds in another read: each round's dispatch group and its runs. */
export function blindNames(): Set<string> {
	const rounds = readContests("arena").flatMap(blindRounds);
	const names = new Set(rounds.map(groupOf));
	if (rounds.length === 0) return names;
	// A run is in the dispatch history before its round's ledger names it, and may leave the history while it waits.
	for (const { id, gate } of readDispatchHistory().rows) if (gate && names.has(gate.group)) names.add(id);
	for (const { run } of rounds.flatMap(({ attempts }) => attempts)) if (run !== undefined) names.add(run);
	return names;
}

/**
 * Keeps the coders of a blind round out of every other read, as a session keeps them out of its worker views: the
 * operator votes without knowing who built what, and these reads name each run's model, time and cost.
 */
export function withoutBlindRuns(params: object, read: unknown): unknown {
	const blind = [...blindNames()];
	if (blind.length === 0) return read;
	const names = (value: unknown): boolean => {
		const text = JSON.stringify(value);
		return blind.some((name) => text.includes(name));
	};
	if (names(params))
		throw new AppProblem("conflict", "An arena coder built this run. Arena & Climb shows who it was after your vote.");
	return Object.fromEntries(
		Object.entries(read as object).map(([key, value]) => [
			key,
			Array.isArray(value) ? value.filter((item) => !names(item)) : value,
		]),
	);
}
