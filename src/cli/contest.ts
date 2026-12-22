// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What a contest says on every surface, and playing and answering one. `/arena` and `/climb` use it in a session, their
 * screen (`src/interactive/contest-overlay.ts`) included, and `contest-command.ts` in a shell.
 *
 * Until the operator has voted on a round, nothing here says who built what: its coders are A, B, C and D.
 */
import { parseRouteTarget } from "../core/routes.js";
import { renderUsdLimit, renderUsdSpend } from "../core/telemetry/render.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { ContestSettings, ContestView } from "../domains/agentives/index.js";
import { ledgerDir, ledgerFilesVersion, listHostLedgerIds, readContest } from "../domains/agentives/index.js";
import { withRunRole } from "../domains/dispatch/execution-role.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { isGitRepository } from "../tools/compete-worktrees.js";
import { newGateGroupId, type RegisteredDispatchToolDeps } from "../tools/dispatch-call.js";
import { resumeContest, runContest, voteContest } from "../tools/dispatch-contest.js";
import { dispatchRoleFacts } from "../tools/dispatch-gate-runs.js";
import { ownerIsAlive } from "../tools/process-lease.js";
import { formatGain } from "../tools/verify/paired-grade.js";
import { git } from "../tools/worktree-git.js";

type ContestForm = ContestSettings["form"];
type ContestLimits = { maxTimeMs?: number; maxCostUsd?: number };

/** One contest command as typed, whichever surface it was typed on. */
export type ContestRequest = { form: ContestForm; json: boolean } & (
	| ({ act: "start"; settings: Omit<ContestSettings, "root" | "start" | "owner" | "checks"> } & ContestLimits)
	| ({ act: "resume"; id: string } & ContestLimits)
	/** `candidate` is 1 for A; null keeps none of them, and `tie` says why. */
	| { act: "vote"; id: string; round?: number; candidate: number | null; tie: boolean }
	| { act: "show" | "cancel"; id: string }
	| { act: "list" }
	| { act: "standings" }
);
export type PlayRequest = Extract<ContestRequest, { act: "start" | "resume" }>;

/** The contests this process runs, so `cancel` stops the one it names. */
const running = new Map<string, AbortController>();

const letterOf = (member: string): string => String.fromCharCode(64 + Number(member.slice(1)));
const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
const listed = (items: ReadonlyArray<string>, last: "and" | "or" = "and"): string =>
	items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${last} ${items.at(-1)}`;

function findContest(form: ContestForm, id: string, words: string): ContestView {
	const view = listHostLedgerIds().includes(id) ? readContest(id) : null;
	if (view?.settings.form !== form) throw new Error(`there is no ${form} ${id}; ${words} list shows them`);
	return view;
}

export function contestRoot(): string {
	if (!isGitRepository(process.cwd())) throw new Error(`${process.cwd()} is not in a git repository`);
	return git(process.cwd(), ["rev-parse", "--show-toplevel"]);
}

/** Contests as last read, by the version of their files: a screen asks every second and nearly every one is over. */
const reads = new Map<string, { version: string; view: ContestView | null }>();

/** This repository's contests, newest first: an id starts with its form and the time it was made. */
export function contestsHere(root: string, form?: ContestForm): ContestView[] {
	return listHostLedgerIds()
		.filter((id) => (form === undefined ? /^(?:arena|climb)-/u.test(id) : id.startsWith(`${form}-`)))
		.sort((a, b) => madeAt(b) - madeAt(a) || b.localeCompare(a))
		.flatMap((id) => {
			if (running.has(id)) return readContest(id) ?? [];
			const version = ledgerFilesVersion(ledgerDir(id));
			const last = reads.get(id);
			const read = last?.version === version ? last : { version, view: readContest(id) };
			reads.set(id, read);
			return read.view ?? [];
		})
		.filter((view) => view.settings.root === root);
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
function roundFacts(
	{ id, settings }: ContestView,
	round: ContestView["rounds"][number],
	runsOf?: RunsOf,
	live = false,
) {
	const { collective, vote, kept } = round;
	const submissions = collective?.board.submissions ?? [];
	const waiting =
		settings.pick === "vote" &&
		vote === undefined &&
		(live || submissions.some((each) => each.check?.status !== "failed"));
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
			name: letterOf(member),
			...(!waiting && route !== undefined ? { route: `${route.connection}/${route.model}` } : {}),
			...workFacts(own, waiting),
			...(submission !== undefined ? { base: submission.base, commit: submission.commit } : {}),
			...(submission?.check?.status === "failed" ? { failed: submission.check.id } : {}),
			...(score !== undefined ? { score: score.value } : {}),
		};
	});
	const winner = vote?.member ?? kept?.member;
	const commit = vote?.commit ?? kept?.commit;
	const routeOf = (name: string): string => candidates.find((each) => each.name === name)?.route ?? name;
	// The engine numbers the candidates; a person reads who they were.
	const why =
		settings.pick === "vote"
			? "no coder left a change that can win"
			: round.detail.replace(/\bcandidate (\d)\b/gu, (_match, n: string) => routeOf(letterOf(`m${n}`)));
	const best = settings.score?.direction === "min" ? "lowest" : "highest";
	const by = { vote: "your vote", judge: "the judge's pick", score: `on the ${best} ${settings.score?.metric}` }[
		settings.pick
	];
	return {
		round: round.round,
		state: live ? "running" : waiting ? "vote" : winner !== undefined ? "kept" : vote?.tie === true ? "tie" : "none",
		candidates,
		...(winner !== undefined ? { winner: letterOf(winner), by } : {}),
		...(commit !== undefined
			? { commit, branch: settings.form === "climb" ? `pancode/climb/${id}` : `pancode/arena/${id}/${round.round}` }
			: {}),
		...(kept?.gain !== undefined ? { gain: kept.gain } : {}),
		...(!live && !waiting && winner === undefined && vote === undefined ? { why } : {}),
	};
}
export type RoundFacts = ReturnType<typeof roundFacts>;
export type ContestFacts = ReturnType<typeof contestFacts>;

export function contestFacts(view: ContestView, runsOf?: RunsOf) {
	const { id, settings, stop } = view;
	const { form, task, pick, score, gates, owner, deadlineAt, costCapUsd } = settings;
	const rounds = view.rounds.map((round) => roundFacts(view, round, runsOf));
	const branch = form === "climb" ? rounds.find((round) => round.branch !== undefined)?.branch : undefined;
	const alive = running.has(id) || ownerIsAlive({ ...owner, birthToken: owner.birth });
	const last = view.collectives.at(-1);
	// A resumed contest's interrupted round is closed as canceled and plays again under a new collective.
	const playing =
		stop === undefined &&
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
		rounds,
		...(playing ? { playing: roundFacts(view, next, runsOf, true) } : {}),
		...(branch !== undefined ? { branch } : {}),
		...(stop?.gain !== undefined ? { gain: stop.gain } : {}),
		spentUsd: stop?.spentUsd ?? view.rounds.at(-1)?.spentUsd ?? 0,
		...(costCapUsd !== undefined ? { costCapUsd } : {}),
		...(deadlineAt !== undefined ? { deadlineAt } : {}),
	};
}

/** How a round ended, on one line. */
export function roundLine(facts: RoundFacts, form: ContestForm): string {
	const { state, winner, candidates } = facts;
	if (state === "running") return "running";
	if (state === "vote") return `waits for your vote on ${listed(candidates.map((each) => each.name))}`;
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
				? [`${each.failed === "candidate" ? "did not finish" : `failed the check ${each.failed}`}, so it cannot win`]
				: []),
			...(facts.state === "vote" && each.commit !== undefined && each.base !== undefined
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
			return `stopped before round 1, because the number moves on its own: ${detail}. Make the check steadier or ask for a larger --min-gain`;
		case "interrupted":
			return `interrupted; go on with: ${resume}`;
		case "canceled":
			return `canceled; go on with: ${resume}`;
		case "deadline":
			return `out of time; go on with: ${resume} --max-time 30m`;
		case "cost-cap":
			return `reached its cost cap; go on with: ${resume} --max-cost-usd <a higher amount>`;
		case "failed":
			return `failed${detail === undefined ? "" : `: ${detail}`}; try again with: ${resume}`;
	}
}

/** One contest for a person: how it stands, each round, and where the result is. */
export function contestText(view: ContestView, words: string): string {
	const facts = contestFacts(view);
	const { id, form, score, gates, rounds, spentUsd } = facts;
	const lines = [
		`${id}: ${stateLine(facts, words)}`,
		`  task: ${facts.task}`,
		...(score !== undefined
			? [`  number: ${score.metric} from ${score.check}, ${score.direction === "min" ? "lower" : "higher"} is better`]
			: []),
		...(gates.length > 0 ? [`  gates: ${gates.join(", ")}`] : []),
	];
	for (const round of rounds) {
		lines.push(`  round ${round.round} of ${facts.roundsPlanned}: ${roundLine(round, form)}`);
		if (form === "climb") continue;
		lines.push(...candidateLines(round, view));
		if (round.state === "vote")
			lines.push(`    vote with: ${words} vote ${id} --round ${round.round} ${candidateChoices(round)}`);
		if (round.branch !== undefined) lines.push(`    branch: ${round.branch}; take it with: git merge ${round.branch}`);
	}
	if (spentUsd > 0) lines.push(`  spent: ${renderUsdSpend(spentUsd, undefined)}`);
	if (facts.branch !== undefined) {
		const gain = facts.gain === undefined ? "" : `, ${formatGain(facts.gain)} against the start`;
		lines.push(`  result: branch ${facts.branch}${gain}; take it with: git merge ${facts.branch}`);
	} else if (form === "climb" && facts.state === "finished") lines.push("  result: no change was good enough to keep");
	return lines.join("\n");
}

const candidateChoices = (round: RoundFacts): string =>
	[
		...round.candidates.filter((each) => each.commit !== undefined && each.failed === undefined).map((each) => each.name),
		"tie",
		"none",
	].join("|");

/** The coders of the arenas in `views` by the rounds they won, and how many rounds still wait for a vote. */
export function standingsOf(views: ReadonlyArray<ContestView>) {
	const rows = new Map<string, { coder: string; won: number; tied: number; rounds: number }>();
	let waiting = 0;
	for (const view of views.filter((each) => each.settings.form === "arena")) {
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
		report: (line: string): void => {
			const view = readContest(id);
			if (line.startsWith("warning: ")) on({ type: "warning", text: line.slice("warning: ".length) });
			else if (view?.stop === undefined && view?.rounds.length === told) {
				const verb = request.act === "resume" ? "goes on" : "started";
				const next = `round ${told + 1} of ${view.settings.rounds} is running`;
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
			const { settings, stop: ended, rounds } = findContest(form, id, words);
			if (maxTimeMs === undefined && settings.deadlineAt !== undefined && settings.deadlineAt <= Date.now())
				throw new Error(`${id} has no time left; give it more with --max-time 30m`);
			const spent = ended?.spentUsd ?? rounds.at(-1)?.spentUsd ?? 0;
			if (maxCostUsd === undefined && settings.costCapUsd !== undefined && spent >= settings.costCapUsd)
				throw new Error(
					`${id} spent its ${renderUsdLimit(settings.costCapUsd)}; raise the cap with --max-cost-usd <amount>`,
				);
			return await resumeContest({ ...common, id, limits });
		}
		const { settings } = request;
		const cwd = process.cwd();
		// Without --coder a climb goes to the model a coder runs on here. A named one must be the one that runs.
		const routes = (settings.routes.length > 0 ? settings.routes : [undefined]).map((route) => {
			const planned = deps.dispatch.preview?.(
				withRunRole(
					{ agentId: settings.agent, task: settings.task, cwd, ...(route !== undefined ? { route } : {}) },
					dispatchRoleFacts(deps),
				),
			);
			const target = planned === undefined ? undefined : `${planned.connectionId}/${planned.wireModelId}`;
			if (route !== undefined && planned?.connectionId !== parseRouteTarget(route)?.connection)
				throw new Error(
					`--coder ${route} cannot run here${target === undefined ? "" : `, ${target} would take its place`}; pancode models lists what can`,
				);
			if (target === undefined) throw new Error("name who writes the changes with --coder <connection>/<model>");
			return route ?? target;
		});
		return await runContest({ ...common, cwd, id, settings: { ...settings, routes, ...limits } });
	} finally {
		running.delete(id);
	}
}
