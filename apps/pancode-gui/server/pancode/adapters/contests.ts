// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parseRouteTarget } from "../../../../../src/core/routes.js";
import { readDispatchHistory, readRunInspection } from "../../../../../src/domains/dispatch/index.js";
import {
	blindRounds,
	blindRuns,
	type ContestView,
	ledgerDir,
	ledgerFilesVersion,
	readContest as readContestRecord,
	seatName,
} from "../../../../../src/session-control/collectives-view.js";
import type { ContestAnswer, ContestCoder, ContestLive, ContestRequest } from "../../../contracts/contests.js";
import { AppProblem } from "../../services/problem.js";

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
	const runsOf = (round: ContestView["collectives"][number], member?: string): string[] =>
		(view.runs ?? [])
			.filter((each) => each.collective === round.id && each.member === (member ?? each.member))
			.map((each) => each.run);
	const coders = view.settings.routes.map((_route, index) => `m${index + 1}`);
	if (input.kind === "rounds") {
		const runs = new Map(rows.map((row) => [row.id, row]));
		return {
			version: ledgerFilesVersion(ledgerDir(input.id)),
			rounds: view.collectives
				.filter(({ close }) => close?.outcome !== "canceled")
				.map((round, at) =>
					coders.map((member, index): ContestCoder => {
						const own = round.attempts.filter((each) => each.member === member);
						const ids = runsOf(round, member);
						const [first, last] = [ids[0], ids.at(-1)].map((id) => runs.get(id ?? ""));
						const outcome = own.at(-1)?.end?.outcome;
						const ended = outcome === "succeeded" || outcome === "canceled" ? outcome : "failed";
						const timed = outcome === undefined || !blind.includes(round);
						return {
							name: seatName(view.settings, at + 1, index + 1) as ContestCoder["name"],
							state: outcome !== undefined ? ended : own.length === 0 ? "waiting" : "running",
							...(timed && first !== undefined ? { startedAt: first.startedAt } : {}),
							...(timed && outcome !== undefined && last?.endedAt ? { endedAt: last.endedAt } : {}),
						};
					}),
				),
		};
	}
	const round = view.rounds.find((each) => each.round === input.round)?.collective;
	const member = coders.find((_member, index) => seatName(view.settings, input.round, index + 1) === input.coder);
	const run = round === undefined || member === undefined ? undefined : runsOf(round, member).at(-1);
	const result = run === undefined ? undefined : readRunInspection(run).record?.result;
	const output = result?.state === "resolved" ? result.value.output : null;
	const report = output?.structured?.data as { summary?: unknown } | undefined;
	const models =
		round !== undefined && blind.includes(round)
			? [
					...view.settings.routes.map((route) => parseRouteTarget(route)?.model ?? route),
					...rows.filter(({ id }) => runsOf(round).includes(id)).map(({ wireModelId }) => wireModelId),
				]
			: [];
	return {
		answer: typeof report?.summary === "string" ? report.summary : (output?.text ?? null),
		names: models.flatMap((model) => [model, model.split("/").at(-1) as string]),
	};
}

/** What names the coders of the blind rounds in another read: each round's dispatch group and its runs. */
export const blindNames = (): ReadonlySet<string> => blindRuns(() => readDispatchHistory().rows);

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
