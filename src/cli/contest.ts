// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode arena` and `pancode climb`, and what a contest says on every surface. Both commands read their words with the
 * grammar of `/arena` and `/climb`, and a session plays and answers its contests through this file.
 *
 * Until the operator has voted on a round, nothing here says who built what: its coders are A, B, C and D.
 */
import type { PancodeSettings } from "../core/config.js";
import { parseRouteTarget } from "../core/routes.js";
import { renderUsdLimit, renderUsdSpend } from "../core/telemetry/render.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { ContestSettings, ContestView } from "../domains/agentives/index.js";
import { listHostLedgerIds, readContest } from "../domains/agentives/index.js";
import { withRunRole } from "../domains/dispatch/execution-role.js";
import { isGitRepository } from "../tools/compete-worktrees.js";
import { newGateGroupId, type RegisteredDispatchToolDeps } from "../tools/dispatch-call.js";
import { resumeContest, runContest, voteContest } from "../tools/dispatch-contest.js";
import { dispatchRoleFacts } from "../tools/dispatch-gate-runs.js";
import { ownerIsAlive } from "../tools/process-lease.js";
import { formatGain } from "../tools/verify/paired-grade.js";
import { git } from "../tools/worktree-git.js";
import { helpRequested } from "./lib/help.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import { installStopSignals } from "./stop-signals.js";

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
type PlayRequest = Extract<ContestRequest, { act: "start" | "resume" }>;

/** The contests this process runs, so `cancel` stops the one it names. */
const running = new Map<string, AbortController>();

const letterOf = (member: string): string => String.fromCharCode(64 + Number(member.slice(1)));
const split = (flag: string): string[] => [flag.slice(0, flag.indexOf("=")), flag.slice(flag.indexOf("=") + 1)];
const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
const listed = (items: ReadonlyArray<string>, last: "and" | "or" = "and"): string =>
	items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${last} ${items.at(-1)}`;

function findContest(form: ContestForm, id: string, words: string): ContestView {
	const view = listHostLedgerIds().includes(id) ? readContest(id) : null;
	if (view?.settings.form !== form) throw new Error(`there is no ${form} ${id}; ${words} list shows them`);
	return view;
}

/** This repository's contests of one form, newest first: an id starts with its form and the time it was made. */
function contestsHere(form: ContestForm): ContestView[] {
	if (!isGitRepository(process.cwd())) throw new Error(`${process.cwd()} is not in a git repository`);
	const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
	return listHostLedgerIds()
		.filter((id) => id.startsWith(`${form}-`))
		.reverse()
		.flatMap((id) => readContest(id) ?? [])
		.filter((view) => view.settings.root === root);
}

/** What one finished round may say, which before its vote leaves out every route. */
function roundFacts({ id, settings }: ContestView, round: ContestView["rounds"][number]) {
	const { collective, vote, kept } = round;
	const submissions = collective?.board.submissions ?? [];
	const waiting =
		settings.pick === "vote" && vote === undefined && submissions.some((each) => each.check?.status !== "failed");
	const candidates = settings.routes.map((_route, index) => {
		const member = `m${index + 1}`;
		const route = collective?.members.find((each) => each.id === member)?.join?.route;
		const submission = submissions.find((each) => each.member === member);
		const score = collective?.verdicts.at(-1)?.scores?.find((each) => each.member === member);
		return {
			name: letterOf(member),
			...(!waiting && route !== undefined ? { route: `${route.connection}/${route.model}` } : {}),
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
		state: waiting ? "vote" : winner !== undefined ? "kept" : vote?.tie === true ? "tie" : "none",
		candidates,
		...(winner !== undefined ? { winner: letterOf(winner), by } : {}),
		...(commit !== undefined
			? { commit, branch: settings.form === "climb" ? `pancode/climb/${id}` : `pancode/arena/${id}/${round.round}` }
			: {}),
		...(kept?.gain !== undefined ? { gain: kept.gain } : {}),
		...(!waiting && winner === undefined && vote === undefined ? { why } : {}),
	};
}
type RoundFacts = ReturnType<typeof roundFacts>;

function contestFacts(view: ContestView) {
	const { id, settings, stop } = view;
	const { form, task, pick, score, gates, owner } = settings;
	const rounds = view.rounds.map((round) => roundFacts(view, round));
	const branch = form === "climb" ? rounds.find((round) => round.branch !== undefined)?.branch : undefined;
	const alive = running.has(id) || ownerIsAlive({ ...owner, birthToken: owner.birth });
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
		...(branch !== undefined ? { branch } : {}),
		...(stop?.gain !== undefined ? { gain: stop.gain } : {}),
		spentUsd: stop?.spentUsd ?? view.rounds.at(-1)?.spentUsd ?? 0,
	};
}

/** How a round ended, on one line. */
function roundLine(facts: RoundFacts, form: ContestForm): string {
	const { state, winner, candidates } = facts;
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

/** The candidates of an arena round: what a vote needs before it, and who was who after it. */
function candidateLines(facts: RoundFacts, view: ContestView): string[] {
	return facts.candidates.map((each) => {
		const change =
			each.commit === undefined || each.base === undefined
				? "no change"
				: git(view.settings.root, ["diff", "--shortstat", each.base, each.commit]) || "no change";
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
function stateLine({ id, state, detail, rounds }: ReturnType<typeof contestFacts>, words: string): string {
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
		`${form} ${id}: ${stateLine(facts, words)}`,
		`  task: ${facts.task}`,
		...(score !== undefined
			? [`  goes by ${score.metric} from ${score.check}, ${score.direction === "min" ? "lower" : "higher"} is better`]
			: []),
		...(gates.length > 0 ? [`  gates: ${gates.join(", ")}`] : []),
	];
	for (const round of rounds) {
		lines.push(`  round ${round.round} of ${facts.roundsPlanned}: ${roundLine(round, form)}`);
		if (form === "climb") continue;
		lines.push(...candidateLines(round, view));
		if (round.state === "vote")
			lines.push(`    vote with: ${words} vote ${id} --round ${round.round} ${candidateChoices(round)}`);
		if (round.branch !== undefined)
			lines.push(`    it is on branch ${round.branch}; take it with: git merge ${round.branch}`);
	}
	if (spentUsd > 0) lines.push(`  spent ${renderUsdSpend(spentUsd, undefined)}`);
	if (facts.branch !== undefined) {
		const gain = facts.gain === undefined ? "" : `, ${formatGain(facts.gain)} against the start`;
		lines.push(`  the result is on branch ${facts.branch}${gain}; take it with: git merge ${facts.branch}`);
	} else if (form === "climb" && facts.state === "finished") lines.push("  no change was good enough to keep");
	return lines.join("\n");
}

const candidateChoices = (round: RoundFacts): string =>
	[
		...round.candidates.filter((each) => each.commit !== undefined && each.failed === undefined).map((each) => each.name),
		"tie",
		"none",
	].join("|");

function standings(words: string) {
	const rows = new Map<string, { coder: string; won: number; tied: number; rounds: number }>();
	let waiting = 0;
	for (const view of contestsHere("arena")) {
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
	const coders = [...rows.values()].sort((a, b) => b.won / b.rounds - a.won / a.rounds || b.rounds - a.rounds);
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
	const contests = contestsHere(form).map(contestFacts);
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
		if (round === undefined) throw new Error(`no round of ${form} ${view.id} waits for a vote`);
		const voted = await voteContest({ id: view.id, round, candidate: request.candidate, tie: request.tie });
		return { text: contestText(voted, words), document: contestFacts(voted) };
	}
	if (request.act === "show") return { text: contestText(view, words), document: contestFacts(view) };
	if (contestFacts(view).state !== "running") throw new Error(`${form} ${view.id} is not running`);
	const stop = running.get(view.id);
	const { pid, host } = view.settings.owner;
	if (stop === undefined)
		throw new Error(
			`${form} ${view.id} runs in process ${pid} on ${host}; press Ctrl+C there, or use /${form} cancel in its session`,
		);
	stop.abort();
	return { text: `stopping ${form} ${view.id}`, document: { id: view.id, stopping: true } };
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
				on({ type: "progress", text: `${form} ${id} ${verb}; ${next}` });
			}
			for (const round of view?.rounds.slice(told) ?? []) {
				const text = roundLine(roundFacts(view as ContestView, round), form);
				on({ type: "progress", text: `${form} ${id} round ${round.round} of ${view?.settings.rounds}: ${text}` });
			}
			told = view?.rounds.length ?? told;
		},
	};
	if (running.has(id)) throw new Error(`${form} ${id} is running here already`);
	running.set(id, stop);
	try {
		if (request.act === "resume") {
			const { settings, stop: ended, rounds } = findContest(form, id, words);
			if (maxTimeMs === undefined && settings.deadlineAt !== undefined && settings.deadlineAt <= Date.now())
				throw new Error(`${form} ${id} has no time left; give it more with --max-time 30m`);
			const spent = ended?.spentUsd ?? rounds.at(-1)?.spentUsd ?? 0;
			if (maxCostUsd === undefined && settings.costCapUsd !== undefined && spent >= settings.costCapUsd)
				throw new Error(
					`${form} ${id} spent its ${renderUsdLimit(settings.costCapUsd)}; raise the cap with --max-cost-usd <amount>`,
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

/** What the shell reads: as `pancode run`, 124 for the deadline, 4 for a spend cap and 1 for a contest that failed. */
const EXIT = { finished: 0, deadline: 124, "cost-cap": 4, "noisy-measure": 1, failed: 1 } as const;

async function playInShell(request: PlayRequest): Promise<number> {
	const { form, json } = request;
	const say = (text: string): void => void process.stderr.write(`pancode ${form}: ${text}\n`);
	const [{ bootDispatchHost }, { createDispatchRunEventRegistry }] = await Promise.all([
		import("../entry/boot/dispatch-host.js"),
		import("../tools/dispatch-run-events.js"),
	]);
	let settings: PancodeSettings | undefined;
	const host = await bootDispatchHost({
		command: form,
		ensureState: true,
		promptsNoContextFiles: false,
		getSettings: () => settings,
		journalRunEvents: true,
		workerSteering: false,
	});
	// As `run --agent`: a settings file never hands a shell command yolo.
	settings = structuredClone(host.settings);
	settings.safety.autonomy = "default";
	const stop = new AbortController();
	const signals = installStopSignals(stop, () => say("stopping; this cleans up the round in progress"));
	let code = 1;
	try {
		const agents = host.loaded.getContract("agents");
		const refusal = await host.startWorkerHooks();
		if (host.dispatch === undefined || agents === undefined || refusal !== null)
			throw new Error(refusal ?? "dispatch is unavailable");
		const view = await playContest(request, {
			deps: {
				dispatch: host.dispatch,
				runEvents: createDispatchRunEventRegistry({ journal: null }),
				getAgentSpecs: () => agents.listSpecs(),
				getAutonomy: () => "default",
			},
			stop,
			words: `pancode ${form}`,
			on: (event) => say(`${event.type === "warning" ? "warning: " : ""}${event.text}`),
		});
		const reason = view.stop?.reason ?? "failed";
		code = reason === "canceled" ? signals.exitCode() : EXIT[reason];
		if (json) writeJson(process.stdout, jsonDocument({ ...contestFacts(view), exitCode: code }));
		else process.stdout.write(`${contestText(view, `pancode ${form}`)}\n`);
	} catch (error) {
		// Once a contest is open every end is in its record, so what throws is a refusal to start it.
		code = 2;
		const message = error instanceof Error ? error.message : String(error);
		writeCliFailure({ path: [form], slug: "admission_refused", message, json });
	} finally {
		signals.dispose();
		await host.stop({ exitCode: code });
	}
	return code;
}

export async function runContestCommand(form: ContestForm, argv: ReadonlyArray<string>): Promise<number> {
	if (helpRequested(argv)) {
		const { spec, leaves, notes } = await (form === "arena" ? import("./specs/arena.js") : import("./specs/climb.js"));
		const usage = [spec, ...leaves].map((each) => `pancode ${each.usage}`).join("\n       ");
		process.stdout.write(`usage: ${usage}\n\n${notes}`);
		return 0;
	}
	const { parseSlashArgv } = await import("../session-control/slash-commands.js");
	const end = argv.indexOf("--");
	// The session's grammar takes a flag's value as the next word; a shell also takes `--flag=value`.
	const words = argv.flatMap((arg, at) => ((end < 0 || at < end) && /^--[a-z-]+=/u.test(arg) ? split(arg) : [arg]));
	const command = parseSlashArgv(form, words);
	if (command.kind !== "contest") {
		const message = command.kind === "usage-error" ? (command.reason ?? "unknown words") : "unknown words";
		writeCliFailure({ path: [form], slug: "usage", message, json: argv.includes("--json") });
		return 2;
	}
	const { request } = command;
	if (request.act === "start" || request.act === "resume") return playInShell(request);
	try {
		const { text, document } = await answerContest(request, `pancode ${form}`);
		if (request.json) writeJson(process.stdout, jsonDocument(document));
		else process.stdout.write(`${text}\n`);
		return 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		writeCliFailure({ path: [form], slug: "not_found", message, json: request.json });
		return 1;
	}
}
