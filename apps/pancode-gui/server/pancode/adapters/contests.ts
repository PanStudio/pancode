// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pancodeStateDir } from "../../../../../src/core/xdg.js";
import { readDispatchHistory, readRunInspection } from "../../../../../src/domains/dispatch/index.js";
import { createCollectivesViewService } from "../../../../../src/session-control/collectives-view.js";
import type { ContestAnswer, ContestCoder, ContestLive, ContestRequest } from "../../../contracts/contests.js";
import { AppProblem } from "../../services/problem.js";

/**
 * What `pancode arena|climb show --json` leaves out: the round in progress, when each coder started and ended, and what
 * it answered. Everything a contest decided comes from the command, which also knows what is hidden before a vote.
 */
export function readContest(input: ContestRequest): ContestLive | ContestAnswer {
	const views = createCollectivesViewService({ root: join(pancodeStateDir(), "agentives") });
	const { collectives, cursor } = views.snapshot({ ledger: input.id, reader: { role: "coord" } });
	const rounds = collectives.filter((each) => each.close?.outcome !== "canceled");
	if (input.kind === "rounds") {
		const rows = new Map(readDispatchHistory().rows.map((row) => [row.id, row]));
		return {
			seq: cursor.seq,
			rounds: rounds.map(({ attempts, close, policy }) => ({
				open: close === undefined,
				coders: Array.from({ length: policy.limits.workers }, (_, index): ContestCoder => {
					const own = attempts.filter((each) => each.member === `m${index + 1}`);
					const [first, last] = [own[0], own.at(-1)].map((each) => rows.get(each?.run ?? ""));
					const outcome = own.at(-1)?.end?.outcome;
					return {
						name: "ABCD"[index] as ContestCoder["name"],
						state:
							outcome === undefined
								? own.length === 0
									? "waiting"
									: "running"
								: outcome === "succeeded" || outcome === "canceled"
									? outcome
									: "failed",
						...(first !== undefined ? { startedAt: first.startedAt } : {}),
						...(outcome !== undefined && last?.endedAt ? { endedAt: last.endedAt } : {}),
					};
				}),
			})),
		};
	}
	const { round: number, coder } = input;
	const round = rounds[number - 1];
	const member = `m${"ABCD".indexOf(coder) + 1}`;
	const run = round?.attempts.filter((each) => each.member === member).at(-1)?.run;
	const result = run === undefined ? undefined : readRunInspection(run).record?.result;
	const output = result?.state === "resolved" ? result.value.output : null;
	const report = output?.structured?.data as { summary?: unknown } | undefined;
	return {
		answer: typeof report?.summary === "string" ? report.summary : (output?.text ?? null),
		names: (round?.members ?? []).flatMap(({ join }) =>
			join === undefined ? [] : [join.route.model, join.route.model.split("/").at(-1) as string],
		),
	};
}

/** What names a blind arena round in another read: its dispatch group and its coders' runs, by ledger file state. */
const blindNames = new Map<string, { state: string; names: string[] }>();
function blindArenas(): string[] {
	const root = join(pancodeStateDir(), "agentives");
	const arenas = existsSync(root) ? readdirSync(root).filter((name) => name.startsWith("arena-")) : [];
	return arenas.flatMap((ledger) => {
		const files = readdirSync(join(root, ledger)).map((name) => statSync(join(root, ledger, name)));
		const state = files.map(({ mtimeMs, size }) => `${mtimeMs} ${size}`).join();
		const known = blindNames.get(ledger);
		if (known?.state === state) return known.names;
		const { collectives } = createCollectivesViewService({ root }).snapshot({ ledger, reader: { role: "coord" } });
		// A judge or a check leaves a verdict; a round without one is the operator's to vote on.
		const names = collectives
			.filter(({ verdicts }) => verdicts.length === 0)
			.flatMap(({ policy, attempts }) => [
				policy.origin.slice(policy.origin.indexOf(":") + 1),
				...attempts.flatMap(({ run }) => run ?? []),
			]);
		blindNames.set(ledger, { state, names });
		return names;
	});
}

/**
 * Keeps the coders of a blind arena out of every other read, as a session keeps them out of its worker views: the
 * operator votes without knowing who built what, and these reads name each run's model and cost.
 */
export function withoutBlindRuns(params: object, read: unknown): unknown {
	const blind = blindArenas();
	if (blind.length === 0) return read;
	// A run is in the dispatch history before its round's ledger names it.
	for (const { id, gate } of readDispatchHistory().rows) if (gate && blind.includes(gate.group)) blind.push(id);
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
