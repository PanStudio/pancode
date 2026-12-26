// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What a contest says on every surface, and playing and answering one. `/arena` and `/climb` use it in a session, their
 * screen (`src/interactive/contest-overlay.ts`) included, and `contest-command.ts` in a shell.
 *
 * Until the operator has voted on a round, nothing here says who built what: its coders are A, B, C and D.
 */
import { noRepository } from "../core/internal-git-run.js";
import { renderUsdLimit, renderUsdSpend } from "../core/telemetry/render.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { ContestSettings, ContestStop, ContestView } from "../domains/agentives/index.js";
import { awaitsVote, listHostLedgerIds, readContest, readContests, seatName } from "../domains/agentives/index.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { isGitRepository } from "../tools/compete-worktrees.js";
import { newGateGroupId, type RegisteredDispatchToolDeps } from "../tools/dispatch-call.js";
import { type ContestInput, resumeContest, runContest, voteContest } from "../tools/dispatch-contest.js";
import { ownerIsAlive } from "../tools/process-lease.js";
import { formatGain, type PairedGain } from "../tools/verify/paired-grade.js";
import { git } from "../tools/worktree-git.js";
import { contestAnswer, hasPassed } from "./contest-answer.js";

type ContestForm = ContestSettings["form"];
type ContestLimits = { maxTimeMs?: number; maxCostUsd?: number };

/** One contest command as typed, whichever surface it was typed on. */
export type ContestRequest = { form: ContestForm; json: boolean } & (
	| ({ act: "start"; settings: ContestInput["settings"] } & ContestLimits)
	| ({ act: "resume"; id: string; hint?: string } & ContestLimits)
	/** `candidate` is 1 for A; null keeps none of them, and `tie` says why. */
	| { act: "vote"; id: string; round?: number; candidate: number | null; tie: boolean }
	| { act: "show" | "cancel"; id: string }
	| { act: "list" }
	| { act: "standings" }
);
export type PlayRequest = Extract<ContestRequest, { act: "start" | "resume" }>;

/** The contests this process runs, so `cancel` stops the one it names. */
const running = new Map<string, AbortController>();

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
const listed = (items: ReadonlyArray<string>, last: "and" | "or" = "and"): string =>
	items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${last} ${items.at(-1)}`;

function findContest(form: ContestForm, id: string, words: string): ContestView {
	const view = listHostLedgerIds().includes(id) ? readContest(id) : null;
	if (view?.settings.form !== form) throw new Error(`there is no ${form} ${id}; ${words} list shows them`);
	if (view.settings.root !== contestRoot()) throw new Error(`${id} belongs to ${view.settings.root}; ask for it there`);
	return view;
}

export function contestRoot(): string {
	if (!isGitRepository(process.cwd())) throw new Error(noRepository(process.cwd()));
	return git(process.cwd(), ["rev-parse", "--show-toplevel"]);
}

/** This repository's contests, newest first: an id starts with its form and the time it was made. */
export function contestsHere(root: string, form?: ContestForm): ContestView[] {
	return readContests(...(form === undefined ? (["arena", "climb"] as const) : [form]))
		.filter((view) => view.settings.root === root)
		.sort((a, b) => madeAt(b.id) - madeAt(a.id) || b.id.localeCompare(a.id));
}
const madeAt = (id: string): number => Number.parseInt(id.split("-")[1] ?? "", 36);

/** The runs of one round's coders, by its compete group, as dispatch has them now: the ledger names a coder only once its round settles. */
export type RunsOf = (group: string) => ReadonlyArray<RunEnvelope>;

/**
 * How a coder's work stands, how long it took, its retries included, and the run its answer is in. A `blind` coder that
 * is done has no time: who saw the last round's votes would know the slow model by it.
 */
function workFacts(
	runs: ReadonlyArray<RunEnvelope>,
	blind: boolean,
): {
	run?: string;
	work?: "queued" | "working" | "finished" | "failed";
	ms?: number;
} {
	const [first] = runs;
	const last = runs.at(-1);
	if (first === undefined || last === undefined) return {};
	const state = { queued: "queued", running: "working", completed: "finished" } as const;
	const work = last.status in state ? state[last.status as keyof typeof state] : ("failed" as const);
	const ms = Math.max(0, (last.endedAt === null ? Date.now() : Date.parse(last.endedAt)) - Date.parse(first.startedAt));
	return { run: last.id, work, ...(work === "working" || (work !== "queued" && !blind) ? { ms } : {}) };
}

/** What one round may say, which before its vote leaves out every route. A `live` round is still being played. */
function roundFacts(view: ContestView, round: ContestView["rounds"][number], runsOf?: RunsOf, live = false) {
	const { id, settings } = view;
	const { collective, vote, kept } = round;
	const nameOf = (member: string): string => seatName(settings, round.round, Number(member.slice(1)));
	const submissions = collective?.board.submissions ?? [];
	const waiting = live ? settings.pick === "vote" : awaitsVote(view, round);
	const group = collective?.policy.origin.replace("compete:", "") ?? "";
	const runs = [...(runsOf?.(group) ?? [])].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
	const candidates = settings.routes.map((_route, index) => {
		const member = `m${index + 1}`;
		const own = runs.filter((run) => run.gate?.cycle === index + 1);
		const run = own.at(-1);
		const route =
			collective?.members.find((each) => each.id === member)?.join?.route ??
			(run !== undefined ? { connection: run.connectionId, model: run.wireModelId } : undefined);
		const submission = submissions.find((each) => each.member === member);
		const score = collective?.verdicts.at(-1)?.scores?.find((each) => each.member === member);
		return {
			name: nameOf(member),
			...(!waiting && route !== undefined ? { route: `${route.connection}/${route.model}` } : {}),
			...workFacts(own, waiting),
			...(submission !== undefined ? { base: submission.base, commit: submission.commit } : {}),
			...(submission?.check?.status === "failed" ? { failed: submission.check.id } : {}),
			...(score !== undefined ? { score: score.value } : {}),
		};
	});
	const winner = vote?.member ?? kept?.member;
	const commit = vote?.commit ?? kept?.commit;
	const routeOf = (name: string): string =>
		(settings.without === undefined ? candidates.find((each) => each.name === name)?.route : undefined) ?? name;
	// The engine numbers the candidates; a person reads who they were.
	const why =
		settings.pick === "vote"
			? "no coder left a change that can win"
			: round.detail
					.replace(/^picks no winner(?:; )?/u, "")
					.replace(/\bcandidate (\d)\b/gu, (_match, n: string) => routeOf(nameOf(`m${n}`)));
	const number = `on the ${settings.score?.direction === "min" ? "lowest" : "highest"} ${settings.score?.metric}`;
	const by = { vote: "your vote", judge: "the judge's pick", score: number, none: "" }[settings.pick];
	const unkept = vote?.tie === true ? "tie" : settings.pick === "none" ? "compared" : "none";
	return {
		round: round.round,
		state: live ? "running" : waiting ? "vote" : winner !== undefined ? "kept" : unkept,
		candidates,
		...(winner !== undefined ? { winner: nameOf(winner), by } : {}),
		...(commit !== undefined
			? { commit, branch: settings.form === "climb" ? `pancode/climb/${id}` : `pancode/arena/${id}/${round.round}` }
			: {}),
		...(kept?.gain !== undefined ? { gain: kept.gain } : {}),
		...(!live && !waiting && winner === undefined && vote === undefined && why !== "" ? { why } : {}),
	};
}
export type RoundFacts = ReturnType<typeof roundFacts>;
export type ContestFacts = ReturnType<typeof contestFacts>;

export function contestFacts(view: ContestView, runsOf?: RunsOf) {
	const { id, settings, stop } = view;
	const { form, task, pick, score, holdout, gates, owner, deadlineAt, costCapUsd } = settings;
	const rounds = view.rounds.map((round) => roundFacts(view, round, runsOf));
	const branch = form === "climb" ? rounds.find((round) => round.branch !== undefined)?.branch : undefined;
	const alive = stop === undefined && (running.has(id) || ownerIsAlive(owner));
	const answer = alive ? undefined : contestAnswer(view, rounds);
	const last = view.collectives.at(-1);
	// A resumed contest's interrupted round is closed as canceled and plays again under a new collective.
	const playing =
		alive &&
		last !== undefined &&
		last.close?.outcome !== "canceled" &&
		view.rounds.every((round) => round.collective !== last);
	const next = { round: rounds.length + 1, detail: "", spentUsd: 0, collective: last };
	return {
		id,
		form,
		state: stop?.reason ?? (alive ? ("running" as const) : ("interrupted" as const)),
		...(stop?.detail !== undefined ? { detail: stop.detail } : {}),
		task,
		pick,
		...(score !== undefined ? { score } : {}),
		gates,
		start: settings.start,
		roundsPlanned: settings.rounds,
		...(view.hint !== undefined ? { hint: view.hint } : {}),
		rounds,
		...(playing ? { playing: roundFacts(view, next, runsOf, true) } : {}),
		...(settings.without !== undefined ? { without: settings.without.unit } : {}),
		...(answer !== undefined ? { answer } : {}),
		...(branch !== undefined ? { branch } : {}),
		...(stop?.gain !== undefined ? { gain: stop.gain } : {}),
		...(holdout !== undefined ? { holdout: { check: holdout, ...heldOutFacts(stop?.holdout) } } : {}),
		spentUsd: view.spentUsd,
		...(costCapUsd !== undefined ? { costCapUsd } : {}),
		...(deadlineAt !== undefined ? { deadlineAt } : {}),
	};
}

/** What the held-out check found once a climb stopped with a result. `carried` says whether the gain shows there too. */
function heldOutFacts(found: ContestStop["holdout"]): { gain?: PairedGain; carried?: boolean; detail?: string } {
	if (found === undefined) return {};
	return typeof found === "string" ? { detail: found } : { gain: found, carried: found.low > 0 };
}

/** The same on one line, or null while there is nothing to say. */
export function heldOutLine({ gain, carried, detail }: NonNullable<ContestFacts["holdout"]>): string | null {
	if (gain === undefined) return detail === undefined ? null : `not measured: ${detail}`;
	const verdict = gain.high < 0 ? "; the result is worse there" : "; the gain did not carry to this check";
	return `${formatGain(gain)} against the start${carried ? "" : verdict}`;
}

/** How a round ended, on one line. */
export function roundLine(facts: RoundFacts, form: ContestForm): string {
	const { state, winner, candidates } = facts;
	if (state === "running") return "running";
	if (state === "vote") return `waits for your vote on ${listed(candidates.map((each) => each.name))}`;
	if (state === "compared") {
		// One that never started has no route, and the detail says why.
		const played = candidates.filter((each) => each.route !== undefined);
		const ended = played.map((each) => `${each.name}: ${hasPassed(each) ? "passed" : "did not pass"}`).join(", ");
		return [ended, facts.why].filter(Boolean).join("; ");
	}
	const who = candidates.find((each) => each.name === winner);
	if (state === "kept") {
		const gain = facts.gain === undefined ? "" : `, ${formatGain(facts.gain)}`;
		return form === "climb"
			? `kept the change by ${who?.route}${gain}`
			: `${winner} won ${facts.by}, built by ${who?.route}`;
	}
	return state === "tie"
		? "a tie, so nothing was kept"
		: `nothing was kept${facts.why === undefined ? "" : `: ${facts.why}`}`;
}

const changes = new Map<string, string>();

/** What a coder changed, as git counts it, or null when it changed nothing. Commits never change, so git counts once. */
export function changeOf(root: string, { base, commit }: { base?: string; commit?: string }): string | null {
	if (base === undefined || commit === undefined) return null;
	const pair = `${base} ${commit}`;
	let change = changes.get(pair);
	if (change === undefined) {
		try {
			change = git(root, ["diff", "--shortstat", base, commit]);
		} catch {
			// Someone pruned the refs that kept it, and a listing still has to list the contest.
			change = "its commit is gone";
		}
		changes.set(pair, change);
	}
	return change || null;
}

/** The candidates of an arena round: what a vote needs before it, and who was who after it. */
function candidateLines(facts: RoundFacts, view: ContestView): string[] {
	return facts.candidates.map((each) => {
		const change = changeOf(view.settings.root, each) ?? "no change";
		const notes = [
			...(each.route !== undefined ? [each.route] : []),
			change,
			...(each.score !== undefined ? [`${view.settings.score?.metric} ${Number(each.score.toPrecision(6))}`] : []),
			...(each.failed !== undefined
				? [
						`${each.failed === "candidate" ? "did not finish" : `failed the check ${each.failed}`}${facts.state === "compared" ? "" : ", so it cannot win"}`,
					]
				: []),
			...(view.settings.form === "arena" && each.commit !== undefined && each.base !== undefined
				? [`git diff ${each.base.slice(0, 12)} ${each.commit.slice(0, 12)}`]
				: []),
		];
		return `    ${each.name}  ${notes.join(" · ")}`;
	});
}

/** Why a contest is over or how to go on with it. */
export function stateLine({ id, state, detail, rounds }: ContestFacts, words: string): string {
	const resume = `${words} resume ${id}`;
	switch (state) {
		case "running":
			return "running";
		case "finished":
			return rounds.some((round) => round.state === "vote") ? "finished, and waits for your vote" : "finished";
		case "noisy-measure":
			return `stopped before round 1, because the number moves on its own: ${detail}. Make the check steadier or start again with that --min-gain`;
		case "interrupted":
			return `interrupted; go on with: ${resume}`;
		case "canceled":
			return `canceled; go on with: ${resume}`;
		case "deadline":
			return `out of time${detail === undefined ? "" : `: ${detail}`}; go on with: ${resume} --max-time 30m`;
		case "cost-cap":
			return `reached its cost cap; go on with: ${resume} --max-cost-usd <a higher amount>`;
		case "failed":
			return `failed${detail === undefined ? "" : `: ${detail}`}; try again with: ${resume}`;
	}
}

/** Where a round's result is and what to merge for it: its branch, or the kept commit while the branch lacks it. */
function resultLine(root: string, { branch, commit }: RoundFacts, gain = ""): string {
	try {
		git(root, ["merge-base", "--is-ancestor", `${commit}`, `refs/heads/${branch}`]);
	} catch {
		return `commit ${commit}${gain}, which branch ${branch} does not hold; take it with: git merge ${commit}`;
	}
	return `branch ${branch}${gain}; take it with: git merge ${branch}`;
}

/** One contest for a person: how it stands, each round, and where the result is. */
export function contestText(view: ContestView, words: string): string {
	const facts = contestFacts(view);
	const { id, form, score, gates, rounds, spentUsd, answer } = facts;
	const [header = [], ...sides] = answer?.table ?? [];
	const lines = [
		`${id}: ${stateLine(facts, words)}`,
		// The answer comes first: a notice in the terminal shows only the head of a long text, and joins its columns.
		...(answer?.verdict !== undefined ? [`  result: ${answer.verdict}`] : []),
		...sides.map((side) => `    ${side.map((cell, at) => `${header[at]} ${cell}`.trim()).join(" · ")}`),
		`  task: ${facts.task}`,
		...(facts.without !== undefined ? [`  one coder of each round works without: ${facts.without}`] : []),
		...(score !== undefined
			? [`  number: ${score.metric} from ${score.check}, ${score.direction === "min" ? "lower" : "higher"} is better`]
			: []),
		...(facts.holdout !== undefined ? [`  held out: ${facts.holdout.check}, measured only when the climb stops`] : []),
		...(gates.length > 0 ? [`  gates: ${gates.join(", ")}`] : []),
		...(facts.hint !== undefined ? [`  your hint to its coders: ${facts.hint}`] : []),
	];
	for (const round of rounds) {
		lines.push(`  round ${round.round} of ${facts.roundsPlanned}: ${roundLine(round, form)}`);
		if (form === "climb") continue;
		lines.push(...candidateLines(round, view));
		if (round.state === "vote")
			lines.push(`    vote with: ${words} vote ${id} --round ${round.round} ${candidateChoices(round)}`);
		if (round.branch !== undefined) lines.push(`    ${resultLine(view.settings.root, round)}`);
	}
	if (spentUsd > 0) lines.push(`  spent: ${renderUsdSpend(spentUsd, undefined)}`);
	const result = form === "climb" ? rounds.filter((round) => round.commit !== undefined).at(-1) : undefined;
	if (result !== undefined) {
		const gain = facts.gain === undefined ? "" : `, ${formatGain(facts.gain)} against the start`;
		lines.push(`  result: ${resultLine(view.settings.root, result, gain)}`);
		const heldOut = facts.holdout === undefined ? null : heldOutLine(facts.holdout);
		if (heldOut !== null) lines.push(`  held-out check ${facts.holdout?.check}: ${heldOut}`);
	} else if (form === "climb" && facts.state === "finished") lines.push("  result: no change was good enough to keep");
	return lines.join("\n");
}

const candidateChoices = (round: RoundFacts): string =>
	[
		...round.candidates.filter((each) => each.commit !== undefined && each.failed === undefined).map((each) => each.name),
		"tie",
		"none",
	].join("|");

/** The coders of the arenas in `views` that pick winners by the rounds they won, and how many rounds wait for a vote. */
export function standingsOf(views: ReadonlyArray<ContestView>) {
	const rows = new Map<string, { coder: string; won: number; tied: number; rounds: number }>();
	let waiting = 0;
	for (const view of views.filter(({ settings }) => settings.form === "arena" && settings.pick !== "none")) {
		for (const round of view.rounds.map((each) => roundFacts(view, each))) {
			if (round.state === "vote") waiting += 1;
			else
				for (const { name, route } of round.candidates) {
					if (route === undefined) continue;
					const row = rows.get(route) ?? { coder: route, won: 0, tied: 0, rounds: 0 };
					row.rounds += 1;
					if (round.winner === name) row.won += 1;
					if (round.state === "tie") row.tied += 1;
					rows.set(route, row);
				}
		}
	}
	return {
		coders: [...rows.values()].sort((a, b) => b.won / b.rounds - a.won / a.rounds || b.rounds - a.rounds),
		waiting,
	};
}

function standings(words: string) {
	const { coders, waiting } = standingsOf(contestsHere(contestRoot(), "arena"));
	const width = Math.max(0, ...coders.map((each) => each.coder.length));
	const text = [
		...(coders.length === 0 ? ["no arena round here has a winner yet"] : []),
		...coders.map(
			(each) =>
				`${each.coder.padEnd(width)}  won ${each.won} of ${plural(each.rounds, "round")}${each.tied > 0 ? `, tied ${each.tied}` : ""}`,
		),
		...(waiting > 0 ? [`${plural(waiting, "round")} still to vote on; ${words} list shows them`] : []),
	].join("\n");
	return { text, document: { coders, waiting } };
}

function contestList(form: ContestForm, words: string) {
	const contests = contestsHere(contestRoot(), form).map((view) => contestFacts(view));
	const text = contests.map((each) => {
		const votes = each.rounds.filter((round) => round.state === "vote").length;
		const task = each.task.split("\n", 1)[0] ?? "";
		return `${each.id}  ${each.state}, ${each.rounds.length} of ${plural(each.roundsPlanned, "round")}${votes > 0 ? `, ${votes} to vote on` : ""}  ${task.length > 60 ? `${task.slice(0, 59)}…` : task}`;
	});
	return {
		text: text.join("\n") || `no ${form} in this repository yet; ${words} "<task>" starts one`,
		document: { contests },
	};
}

/** Do what a request that runs no coder asks, and say it: as text and as the fields of a JSON document. */
export async function answerContest(
	request: Exclude<ContestRequest, PlayRequest>,
	words: string,
): Promise<{ text: string; document: object }> {
	const { form } = request;
	if (request.act === "list" || request.act === "standings")
		return request.act === "list" ? contestList(form, words) : standings(words);
	const view = findContest(form, request.id, words);
	if (request.act === "vote") {
		const waiting = view.rounds.map((round) => roundFacts(view, round)).find((round) => round.state === "vote");
		const round = request.round ?? waiting?.round;
		if (round === undefined) throw new Error(`no round of ${view.id} waits for a vote`);
		const voted = await voteContest({ id: view.id, round, candidate: request.candidate, tie: request.tie });
		return { text: contestText(voted, words), document: contestFacts(voted) };
	}
	if (request.act === "show") return { text: contestText(view, words), document: contestFacts(view) };
	if (contestFacts(view).state !== "running") throw new Error(`${view.id} is not running`);
	const stop = running.get(view.id);
	const { pid, host } = view.settings.owner;
	if (stop === undefined)
		throw new Error(
			`${view.id} runs in process ${pid} on ${host}; press Ctrl+C there, or use /${form} cancel in its session`,
		);
	stop.abort();
	return { text: `stopping ${view.id}`, document: { id: view.id, stopping: true } };
}

/** Run or resume a contest to its end. `stop` cancels it cleanly, and `on` hears one line at each step. */
export async function playContest(
	request: PlayRequest,
	run: {
		deps: RegisteredDispatchToolDeps;
		turnConstraints?: TurnConstraints;
		stop: AbortController;
		/** How the operator types this command here: `/arena` or `pancode arena`. */
		words: string;
		on: (event: { type: "progress" | "warning"; text: string }) => void;
	},
): Promise<ContestView> {
	const { deps, stop, words, on } = run;
	const { form, maxTimeMs, maxCostUsd } = request;
	const id = request.act === "resume" ? request.id : newGateGroupId(form);
	const limits = {
		...(maxTimeMs !== undefined ? { deadlineAt: Date.now() + maxTimeMs } : {}),
		...(maxCostUsd !== undefined ? { costCapUsd: maxCostUsd } : {}),
	};
	let told = request.act === "resume" ? findContest(form, id, words).rounds.length : 0;
	const common = {
		deps,
		signal: stop.signal,
		...(run.turnConstraints !== undefined ? { turnConstraints: run.turnConstraints } : {}),
		warn: (text: string): void => on({ type: "warning", text }),
		changed: (): void => {
			const view = readContest(id);
			if (view?.stop === undefined && view?.rounds.length === told) {
				const verb = request.act === "resume" ? "goes on" : "started";
				const next =
					told < view.settings.rounds ? `round ${told + 1} of ${view.settings.rounds} is running` : "the result is measured";
				on({ type: "progress", text: `${id} ${verb}; ${next}` });
			}
			for (const round of view?.rounds.slice(told) ?? []) {
				const text = roundLine(roundFacts(view as ContestView, round), form);
				on({ type: "progress", text: `${id} round ${round.round} of ${view?.settings.rounds}: ${text}` });
			}
			told = view?.rounds.length ?? told;
		},
	};
	if (running.has(id)) throw new Error(`${id} is running here already`);
	running.set(id, stop);
	try {
		if (request.act === "resume") {
			const { settings, spentUsd } = findContest(form, id, words);
			if (maxTimeMs === undefined && settings.deadlineAt !== undefined && settings.deadlineAt <= Date.now())
				throw new Error(`${id} has no time left; give it more with --max-time 30m`);
			if (maxCostUsd === undefined && settings.costCapUsd !== undefined && spentUsd >= settings.costCapUsd)
				throw new Error(
					`${id} spent its ${renderUsdLimit(settings.costCapUsd)}; raise the cap with --max-cost-usd <amount>`,
				);
			const { hint } = request;
			return await resumeContest({ ...common, id, limits, ...(hint !== undefined ? { hint } : {}) });
		}
		return await runContest({ ...common, cwd: process.cwd(), id, settings: { ...request.settings, ...limits } });
	} finally {
		running.delete(id);
	}
}
