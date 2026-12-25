// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Contests: compete rounds in a row over one task. An arena starts every round from the same commit, and the judge, a
 * score or the operator's blind vote picks. A climb starts every round from the last winner and keeps a change only when
 * the measured number really improves.
 *
 * A contest never touches the operator's checkout. Its results are branches, `pancode/arena/<id>/<round>` and
 * `pancode/climb/<id>`, and its record is one agent ledger: a collective per round, as compete writes it, and the
 * contest's own entries beside them (`readContest`).
 */
import { randomInt } from "node:crypto";
import { join, parse } from "node:path";
import { canonicalJson } from "../core/canonical-json.js";
import { sha256Hex } from "../core/hash.js";
import { parseRouteTarget } from "../core/routes.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import { telemetryContext } from "../core/telemetry/context.js";
import { factKnownValue } from "../core/telemetry/known.js";
import { processTelemetryContext } from "../core/telemetry/producer.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { AgentLedger, ContestSettings, ContestStop, ContestView } from "../domains/agentives/index.js";
import {
	closeCollective,
	hostLedger,
	readContest,
	releaseHostLedger,
	withoutSeat,
} from "../domains/agentives/index.js";
import { AdmissionCanceledError } from "../domains/dispatch/admission-error.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { gateDeciderAgentId, withRunRole } from "../domains/dispatch/execution-role.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import {
	type BodyOf,
	CONTEST_HINT_MAX_CHARS,
	CONTEST_TASK_MAX_BYTES,
	LEDGER_ENTRY_MAX_BYTES,
} from "../lib/worker-wire/agentives.js";
import { climbRecord } from "./climb-record.js";
import {
	cleanupCompeteGroup,
	isGitRepository,
	loadCompeteGroup,
	markCompeteGroupCleanupReady,
	settleRecoveredCompeteDecision,
} from "./compete-worktrees.js";
import { type ContestUnit, resolveContestUnit } from "./contest-unit.js";
import { competeSelectFromArgs } from "./dispatch-admission/settings.js";
import { resolveDispatchIntent } from "./dispatch-admission.js";
import { newGateGroupId, type RegisteredDispatchToolDeps } from "./dispatch-call.js";
import { competeErrorMessage, runCompete } from "./dispatch-compete.js";
import { dispatchRoleFacts } from "./dispatch-gate-runs.js";
import { currentProcessLease, ownerIsAlive } from "./process-lease.js";
import { pathsNamedByCheck } from "./verify/catalog.js";
import { measureCommitsInTurn, pathsPresentInCommit, sweepStaleMeasureCheckouts } from "./verify/measure-commit.js";
import {
	formatGain,
	gainMoves,
	PAIRED_TRIALS,
	type PairedGain,
	pairedGain,
	steadyGainPercent,
} from "./verify/paired-grade.js";
import { git, gitFailureReason } from "./worktree-git.js";

type ContestLimits = Pick<ContestSettings, "deadlineAt" | "costCapUsd">;

interface ContestRun {
	deps: RegisteredDispatchToolDeps;
	signal?: AbortSignal | undefined;
	/** The session's standing tool limits, which every coder and the judge run under. */
	turnConstraints?: TurnConstraints | undefined;
	/** Hears what the operator must know and the contest's record does not say. */
	warn: (text: string) => void;
	/** Called after each entry of that record: opened or resumed, a finished round, the stop. */
	changed: () => void;
}

export interface ContestInput extends ContestRun {
	/** Any directory of the repository the contest runs in. */
	cwd: string;
	/** Defaults to a new one. */
	id?: string;
	/** `start` defaults to the checkout's HEAD, and no `routes` means the one model the agent runs on here. */
	settings: Omit<ContestSettings, "root" | "start" | "owner" | "checks" | "without"> & { start?: string };
	/** The unit, as the operator named it, that the second coder of each round does without. It takes one route. */
	without?: string;
}

type ContestEntry = BodyOf<"contest"> extends infer Body ? (Body extends unknown ? Omit<Body, "kind"> : never) : never;

/** Append one contest entry, durable before the contest goes on. */
async function append(ledger: AgentLedger, entry: ContestEntry, collective = "c1"): Promise<void> {
	ledger.record({ collective, body: { kind: "contest", ...entry } as BodyOf<"contest"> });
	await ledger.flush();
}

/**
 * Hold a contest's writer while `use` checks the contest and appends what the checks allow, with nothing awaited in
 * between: of two callers in this process the second then sees the first one's entry, and of two processes the ledger
 * refuses the one that appends second. Until its entry is durable, `use` changes nothing outside the ledger.
 */
async function holdContest(
	id: string,
	root: string | undefined,
	use: (ledger: AgentLedger, found: ContestView | null) => Promise<void>,
): Promise<ContestView> {
	const ledger = await hostLedger(id, undefined, root);
	try {
		await use(ledger, readContest(id));
	} finally {
		await releaseHostLedger(id);
	}
	const view = readContest(id);
	if (view === null) throw new Error(`contest ${id} left no record`);
	return view;
}

/** Refuse what only the process running a contest may do. */
function refuseWhileRunning({ id, stop, settings: { owner } }: ContestView, hint = ""): void {
	if (stop === undefined && ownerIsAlive(owner))
		throw new Error(`contest ${id} is still running in process ${owner.pid} on ${owner.host}${hint}`);
}

type ContestChoices = Omit<ContestSettings, "start" | "owner" | "checks">;

/** The coder's request with its gates sealed, the score rule and the held-out one, as the project's catalog declares them now. */
function resolveContest({ deps, turnConstraints }: ContestRun, settings: ContestChoices) {
	const { root, gates, score, holdout: heldOut, writes } = settings;
	const resolved = resolveDispatchIntent(
		deps,
		{ verification: gates.map((check) => ({ check })), ...(writes.length > 0 ? { write_roots: writes } : {}) },
		{ sessionWorkspace: root, cwd: root },
	);
	if (!resolved.ok) throw new Error(resolved.message);
	const selected = competeSelectFromArgs(score === undefined ? {} : { select: score }, root);
	if (!selected.ok) throw new Error(selected.message);
	// The held-out check answers for the score's number, so it takes its metric and direction.
	const held = competeSelectFromArgs(heldOut === undefined ? {} : { select: { ...score, check: heldOut } }, root);
	if (!held.ok) throw new Error(held.message);
	const base: DispatchRequest = withRunRole(
		{
			agentId: settings.agent,
			task: settings.task,
			cwd: root,
			intent: resolved.intent,
			rootRequestOrigin: "user",
			...(turnConstraints !== undefined ? { turnConstraints } : {}),
			...(gates.length > 0 ? { resolvedVerification: resolved.resolvedVerification } : {}),
		},
		dispatchRoleFacts(deps),
	);
	const checks = sha256Hex(
		canonicalJson({
			gates: resolved.resolvedVerification,
			score: selected.select?.resolved ?? null,
			...(held.select !== undefined ? { holdout: held.select.resolved } : {}),
		}),
	);
	const plan = (request: DispatchRequest, route: string | undefined): string =>
		plannedRoute(
			deps,
			{ ...request, ...(route !== undefined ? { route } : {}) },
			route,
			settings.costCapUsd !== undefined,
		);
	const routes = (settings.routes.length > 0 ? settings.routes : [undefined]).map((route) => plan(base, route));
	if (settings.form === "arena" && settings.pick !== "vote" && settings.pick !== "none") {
		const judge = { agentId: gateDeciderAgentId(undefined), executionRole: "judge", readOnly: true, cwd: root } as const;
		// A judge only reads; the coders' task would have it refused as an agent that cannot write.
		plan({ ...judge, task: "Judge the candidates." }, settings.judge);
	}
	return { base, select: selected.select, holdout: held.select, checks, routes };
}

/**
 * The route a request runs on: the one it names, or without one the agent's own. Refused when another connection would
 * take the place of the named one, and under a cost cap when it has no price, since a cap bounds only what has one.
 */
function plannedRoute(
	deps: ContestRun["deps"],
	request: DispatchRequest,
	route: string | undefined,
	capped: boolean,
): string {
	const planned = deps.dispatch.preview?.(request);
	const target = planned === undefined ? undefined : `${planned.connectionId}/${planned.wireModelId}`;
	if (route !== undefined && planned?.connectionId !== parseRouteTarget(route)?.connection)
		throw new Error(
			`${route} cannot run here${target === undefined ? "" : `, ${target} would take its place`}; pancode models lists what can`,
		);
	if (target === undefined) throw new Error("name who writes the changes with --coder <connection>/<model>");
	if (capped && planned?.costUpperBoundKnown !== true)
		throw new Error(
			`a cost cap cannot bound ${target}: its price is unknown. Declare \`pricing\` on its connection, or run without a cap`,
		);
	return route ?? target;
}

/** What one coder of a round does without, or a refusal; no model has run by then. */
function resolveWithout(
	{ deps }: ContestRun,
	{ root, start, routes }: Pick<ContestSettings, "root" | "start" | "routes">,
	base: DispatchRequest,
	name: string,
): Promise<ContestUnit> {
	const [route = ""] = routes;
	const runtimeId = deps.dispatch.preview?.({ ...base, route }).runtimeId ?? "";
	const kind = getRuntimeRegistry().get(runtimeId)?.kind;
	if (kind !== "http" && kind !== "sdk")
		throw new Error(`${route} runs in a harness that reads these files its own way; name a coder PanCode runs itself`);
	const spec = deps.getAgentSpecs?.().find(({ id }) => id === base.agentId);
	return resolveContestUnit({ name, root, start, base, spec });
}

/** Start a contest and run it to its end; every way it can end is in the returned view's `stop`. */
export async function runContest(input: ContestInput): Promise<ContestView> {
	const { cwd } = input;
	if (!isGitRepository(cwd)) throw new Error(`a contest needs a git repository; ${cwd} is not in one`);
	const root = git(cwd, ["rev-parse", "--show-toplevel"]);
	const { start, ...chosen } = input.settings;
	const taskBytes = Buffer.byteLength(JSON.stringify(chosen.task)) - 2;
	if (taskBytes > CONTEST_TASK_MAX_BYTES) {
		throw new Error(
			`a contest's task may take at most ${CONTEST_TASK_MAX_BYTES} bytes and this one takes ${taskBytes}; put the details in a file of the repository and name it in the task`,
		);
	}
	if (chosen.form === "climb" && chosen.pick !== "score") throw new Error("a climb picks by score");
	if (chosen.pick === "score" && chosen.score === undefined)
		throw new Error(`${chosen.form} by score needs a check, a metric and a direction`);
	const { checks, routes, ...resolved } = resolveContest(input, { ...chosen, root });
	const from = git(root, ["rev-parse", "--verify", `${start ?? "HEAD"}^{commit}`]);
	const unit =
		input.without === undefined
			? undefined
			: await resolveWithout(input, { root, start: from, routes }, resolved.base, input.without);
	const settings: ContestSettings = {
		...chosen,
		// Both coders of a round run on the one route.
		routes: unit === undefined ? routes : routes.flatMap((route) => [route, route]),
		...(unit !== undefined
			? { without: { unit: unit.unit, given: unit.given, ...(unit.paths !== undefined ? { paths: unit.paths } : {}) } }
			: {}),
		root,
		start: from,
		checks,
		owner: currentProcessLease(),
	};
	// Beside a long task many globs do not fit the entry. The contest runs without them, and its answer says "not known".
	if (settings.without && Buffer.byteLength(JSON.stringify(settings)) > LEDGER_ENTRY_MAX_BYTES - 500)
		delete settings.without.paths;
	const id = input.id ?? newGateGroupId(settings.form);
	return holdContest(id, root, async (ledger, found) => {
		if (found !== null) throw new Error(`contest ${id} already exists`);
		await append(ledger, { act: "open", ...settings });
		input.changed();
		if (settings.form === "climb" && settings.gates.length === 0) {
			input.warn("this climb has no gate, so a change that breaks the code is kept when its number improves");
		}
		for (const note of unit?.notes ?? []) input.warn(note);
		await runRounds(input, { id, settings, rounds: [], collectives: [], spentUsd: 0 }, resolved, unit);
	});
}

/**
 * Go on with a contest that stopped early or whose process died: the interrupted round runs again from its start.
 * `limits` replaces the deadline and the cost cap it ran under, and `hint` what the operator told a climb's coders.
 */
export async function resumeContest(
	input: ContestRun & { id: string; limits?: ContestLimits; hint?: string },
): Promise<ContestView> {
	const { deps, id, hint } = input;
	if (hint !== undefined && (hint.length === 0 || hint.length > CONTEST_HINT_MAX_CHARS))
		throw new Error(`a hint takes 1 to ${CONTEST_HINT_MAX_CHARS} characters, and this one has ${hint.length}`);
	// The interrupted round is settled below, and must not be while the boot still recovers the same group.
	await deps.dispatch.awaitStartupRecovery?.();
	return holdContest(id, undefined, async (ledger, contest) => {
		if (contest === null) throw new Error(`there is no contest ${id}`);
		if (contest.stop?.reason === "finished" || contest.stop?.reason === "noisy-measure")
			throw new Error(`contest ${id} is over; start a new one`);
		refuseWhileRunning(contest);
		const settings: ContestSettings = { ...contest.settings, ...input.limits, owner: currentProcessLease() };
		const { checks, ...resolved } = resolveContest(input, settings);
		if (checks !== settings.checks)
			throw new Error(`the checks contest ${id} started with changed since; start a new one from its last commit`);
		const unit = settings.without && (await resolveWithout(input, settings, resolved.base, settings.without.unit));
		await append(ledger, {
			act: "resume",
			owner: settings.owner,
			...input.limits,
			...(hint !== undefined ? { hint } : {}),
		});
		input.changed();
		await runRounds(input, { ...contest, settings }, resolved, unit);
	});
}

/** Clear what an owner that died left of its last round, and move the branch it may not have moved after a result. */
async function settleInterrupted(contest: ContestView, warn: ContestRun["warn"]): Promise<void> {
	const { id, settings, rounds } = contest;
	const last = contest.collectives.at(-1);
	if (last !== undefined && last.close === undefined) {
		// Closed first, so a leftover that cannot be removed fails this resume and not the ones after it.
		await closeCollective(id, last.id, true);
		const group = competeGroupOf(last);
		const ownership = loadCompeteGroup(settings.root, group);
		// Boot recovery may already have settled the judge's answer; the round runs again either way.
		if (ownership?.state === "winner-preserved") await cleanupCompeteGroup(markCompeteGroupCleanupReady(ownership));
		else await settleRecoveredCompeteDecision(settings.root, group, null);
	}
	const results = rounds.filter((each) => each.kept !== undefined || each.vote !== undefined);
	for (const { round, kept, vote } of settings.form === "climb" ? results.slice(-1) : results)
		moveBranch(contest, round, vote?.commit ?? kept?.commit, warn);
}

/**
 * Put what a round's record or its vote keeps on the round's branch, which a climb's rounds share. Commits the operator
 * added stay: an arena's branch is only created, and a climb's moves only from a commit the contest recorded. Git also
 * refuses while a worktree has the branch checked out; the result is on record by then, so `warn` hears why it stays.
 */
function moveBranch(
	{ id, settings }: Pick<ContestView, "id" | "settings">,
	round: number,
	commit: string | undefined,
	warn: ContestRun["warn"],
): void {
	if (commit === undefined) return;
	const climb = settings.form === "climb";
	const branch = climb ? `pancode/climb/${id}` : `pancode/arena/${id}/${round}`;
	const tip = (...where: string[]): string =>
		git(settings.root, ["for-each-ref", "--format=%(objectname)", ...where, `refs/heads/${branch}`]);
	let refusal = "it has commits this contest did not make";
	try {
		if (tip(`--contains=${commit}`) !== "") return;
		const old = tip();
		if (old === "" || (climb && readContest(id)?.rounds.some(({ kept }) => kept?.commit === old))) {
			git(settings.root, ["branch", "--force", branch, commit]);
			return;
		}
	} catch (error) {
		refusal = gitFailureReason(error, "git refused");
	}
	warn(`${branch} did not move to round ${round}'s result ${commit}: ${refusal}`);
}

/**
 * What holds the commits of a round that waits for its vote: the recovery refs compete leaves expire after two weeks, and
 * the vote may come later.
 */
function pinSubmissions({ id, settings }: ContestView, played: ContestView["rounds"][number], pinned: boolean): void {
	for (const { member, commit } of played.collective?.board.submissions ?? []) {
		const ref = `refs/pancode/arena/${id}/${played.round}/${member}`;
		git(settings.root, pinned ? ["update-ref", ref, commit] : ["update-ref", "-d", ref]);
	}
}

/** The compete group of a round, as `runCompete` names it in the collective's origin. */
function competeGroupOf(collective: ContestView["collectives"][number]): string {
	return collective.policy.origin.slice("compete:".length);
}

function shuffled<T>(items: ReadonlyArray<T>): T[] {
	const left = [...items];
	return items.map(() => left.splice(randomInt(left.length), 1)[0] as T);
}

/** Run what is left of `contest`, then record how it ended. */
async function runRounds(
	run: ContestRun,
	contest: ContestView,
	{ base, select, holdout }: Pick<ReturnType<typeof resolveContest>, "base" | "select" | "holdout">,
	unit?: ContestUnit,
): Promise<void> {
	const { deps, signal, warn, changed } = run;
	const { id, settings } = contest;
	const { root, start, deadlineAt, costCapUsd } = settings;
	const climb = settings.form === "climb";
	const heldOutPaths = holdout === undefined ? [] : pathsNamedByCheck(holdout.resolved, root);
	const scorePaths = select === undefined ? [] : pathsNamedByCheck(select.resolved, root);
	// What would tell a coder of the held-out check: its id, and its files in the coders' copies that the score's check
	// does not name too. They go without their ending, as a coder may write them.
	const copied = pathsPresentInCommit(root, start, heldOutPaths);
	const ownPaths = heldOutPaths.filter((path) => !scorePaths.includes(path) && (!copied.ok || copied.paths.has(path)));
	const secrets = holdout === undefined ? [] : [holdout.check, ...ownPaths.map((path) => parse(path).name)];
	const groups = new Set(contest.collectives.map(competeGroupOf));
	// Every attempt of every round counts, a retried or canceled one and the judge's included.
	const own = (run: Readonly<RunEnvelope>): boolean => run.gate !== undefined && groups.has(run.gate.group);
	// The run ledger keeps only so many runs, so what the contest recorded stands beside what they still add up to.
	const spent = (): number =>
		Math.max(
			contest.spentUsd,
			deps.dispatch.listRuns(undefined, own).reduce((sum, each) => sum + factKnownValue(each.spendSums.usd), 0),
		);
	const capReached = (): boolean => costCapUsd !== undefined && spent() >= costCapUsd;
	const interrupted = (): ContestStop["reason"] | null =>
		signal?.aborted === true ? "canceled" : deadlineAt !== undefined && Date.now() >= deadlineAt ? "deadline" : null;
	const compare = async (commit: string, rule = select): Promise<PairedGain> => {
		if (rule === undefined) throw new Error("a climb needs a score");
		const bounds = [
			...(signal !== undefined ? [signal] : []),
			...(deadlineAt !== undefined ? [AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()))] : []),
		];
		const [from, to] = await measureCommitsInTurn({
			root,
			commits: [start, commit],
			retryAll: true,
			trials: settings.trials ?? PAIRED_TRIALS,
			check: rule.resolved,
			metric: rule.metric,
			baseline: start,
			settings: readLayeredSettings(root).settings,
			signal: AbortSignal.any(bounds),
		});
		if (from?.ok !== true) throw new Error(`the first commit could not be measured: ${from?.reason ?? "no result"}`);
		if (to?.ok !== true) throw new Error(`the result could not be measured: ${to?.reason ?? "no result"}`);
		return pairedGain(rule.direction, from.values, to.values);
	};

	/** Each group opened one collective, so their count numbers the one of the last round. */
	const note = async (entry: ContestEntry): Promise<void> =>
		append(await hostLedger(id, undefined, root), entry, `c${Math.max(1, groups.size)}`);

	// A climb goes on from its last winner; an arena leaves this at the start, where every round of it begins.
	let result =
		(climb ? contest.rounds.filter((round) => round.kept !== undefined).at(-1)?.kept?.commit : undefined) ?? start;
	const playRound = async (round: number): Promise<boolean> => {
		const group = newGateGroupId("compete");
		groups.add(group);
		const admission = new AbortController();
		const closeAdmission = (): void => {
			if (capReached()) admission.abort(new AdmissionCanceledError("the contest reached its cost cap"));
		};
		const refused: string[] = [];
		const soFar = climb ? readContest(id) : null;
		const outcome = await runCompete({
			deps,
			base,
			compete: {
				candidates: settings.routes.length,
				// Numbered after the shuffle, so candidate 1 is A and no number says who built it.
				candidateRoutes: shuffled(settings.routes).map((route) => ({ route })),
				...(select !== undefined && settings.pick === "score" ? { select } : {}),
				...(settings.judge !== undefined ? { judge: { route: settings.judge } } : {}),
			},
			autonomy: deps.getAutonomy?.() ?? "default",
			signal,
			// A contest started outside a session's turn has no owner but this process.
			gateTelemetry: telemetryContext() ?? processTelemetryContext(),
			...(deadlineAt !== undefined ? { deadlineAt, timeoutMs: Math.max(0, deadlineAt - Date.now()) } : {}),
			contest: {
				id,
				group,
				start: result,
				tooling: start,
				protectedPaths: heldOutPaths.map((path) => join(root, path)),
				pick: climb ? "improve" : settings.pick,
				without: unit === undefined ? undefined : { ...unit, candidate: withoutSeat(round) },
				record: soFar === null ? undefined : climbRecord(soFar, secrets),
				trials: settings.trials,
				minGain: settings.minGain,
				admission: admission.signal,
				onSettled: closeAdmission,
				// The reason may name the connection, which a voter must not read beside a candidate.
				onRefused: (candidate, reason) =>
					refused.push(`${candidate} did not start${settings.pick === "vote" ? "" : `: ${reason}`}`),
			},
		});
		if (outcome.stopped === true) return false;
		const { kept, winner, others } = outcome;
		const picked =
			kept !== undefined
				? `kept candidate ${winner?.index}${kept.gain !== undefined ? ` ${formatGain(kept.gain)}` : ""}`
				: (outcome.needsDecision ?? (settings.pick === "none" ? "picks no winner" : "awaits the operator's vote"));
		const detail = [picked, ...(others ? [others] : []), ...refused].join("; ");
		await note({
			act: "round",
			round,
			...(kept !== undefined && winner !== null ? { kept: { member: `m${winner.index}`, ...kept } } : {}),
			detail: detail.slice(0, 400),
			spentUsd: spent(),
		});
		changed();
		moveBranch(contest, round, kept?.commit, warn);
		if (settings.pick === "vote") {
			const played = readContest(id)?.rounds.at(-1);
			if (played !== undefined) pinSubmissions(contest, played, true);
		}
		if (climb && kept !== undefined) result = kept.commit;
		return true;
	};

	let stop: Omit<ContestStop, "spentUsd">;
	try {
		stop = { reason: "finished" };
		// A session older than the owner's death still lists its runs as running, and their spend as unknown.
		if (contest.collectives.at(-1)?.close === undefined) await deps.dispatch.settleDeadRuns?.(own);
		await settleInterrupted(contest, warn);
		await sweepStaleMeasureCheckouts(root);
		let next = contest.rounds.length + 1;
		if (climb && next === 1) {
			// A number that moves on its own would reward noise in every round.
			const still = await compare(start);
			if (gainMoves(still, settings.minGain)) {
				stop = {
					reason: "noisy-measure",
					detail: `the first commit against itself measured ${formatGain(still)}, steady enough only for --min-gain ${steadyGainPercent(still)}%`,
				};
				next = Number.POSITIVE_INFINITY;
			}
		}
		for (; next <= settings.rounds; next += 1) {
			const reason = interrupted() ?? (capReached() ? "cost-cap" : null);
			if (reason !== null || !(await playRound(next))) {
				stop = { reason: reason ?? interrupted() ?? "failed" };
				break;
			}
		}
	} catch (error) {
		stop = { reason: interrupted() ?? "failed", detail: competeErrorMessage(error).slice(0, 400) };
	}
	if (result !== start && stop.reason !== "failed") {
		// The result stands whether or not its gain can still be measured.
		const measured = async (rule = select): Promise<PairedGain | string> => {
			const gain = interrupted() ?? (await compare(result, rule).catch(competeErrorMessage));
			return typeof gain === "string" && interrupted() !== null ? "the contest ended first" : gain;
		};
		const gain = await measured();
		const heldOut = holdout === undefined ? undefined : await measured(holdout);
		stop = {
			// Cut off while something was still to be measured, it can be resumed for that alone.
			reason: (typeof gain === "string" || typeof heldOut === "string" ? interrupted() : null) ?? stop.reason,
			...(typeof gain === "string" ? { detail: `its final gain was not measured: ${gain}`.slice(0, 400) } : { gain }),
			...(heldOut !== undefined ? { holdout: typeof heldOut === "string" ? heldOut.slice(0, 400) : heldOut } : {}),
		};
	}
	await note({ act: "stop", ...stop, spentUsd: spent() });
	changed();
}

/**
 * Record the operator's blind vote on an arena round and put the chosen commit on the round's branch. `candidate` is the
 * number the coder ran under, 1 for A; null means none of them, or that they tie. One vote per round.
 */
export async function voteContest(input: {
	id: string;
	round: number;
	candidate: number | null;
	tie?: boolean;
}): Promise<ContestView> {
	const { id, round, candidate } = input;
	return holdContest(id, undefined, async (ledger, contest) => {
		if (contest === null) throw new Error(`there is no contest ${id}`);
		const { pick, owner } = contest.settings;
		// Two processes writing one ledger would fence the one that runs the contest.
		if (owner.pid !== process.pid) refuseWhileRunning(contest, "; vote there");
		const played = contest.rounds.find((each) => each.round === round);
		if (pick !== "vote" || played?.collective === undefined)
			throw new Error(`contest ${id} has no round ${round} to vote on`);
		if (played.vote !== undefined) throw new Error(`round ${round} of contest ${id} already has its vote`);
		const { collective } = played;
		const chosen = collective.board.submissions.find((each) => each.member === `m${candidate}`);
		if (candidate !== null && chosen === undefined)
			throw new Error(`candidate ${candidate} of round ${round} has no change to keep`);
		if (chosen?.check?.status === "failed")
			throw new Error(`candidate ${candidate} of round ${round} failed ${chosen.check.id} and cannot win`);
		const tie = input.tie === true ? { tie: true as const } : {};
		const vote = chosen !== undefined ? { member: chosen.member, commit: chosen.commit } : tie;
		await append(ledger, { act: "vote", round, ...vote }, collective.id);
		moveBranch(contest, round, chosen?.commit, (refused) => {
			throw new Error(`the vote counts, but ${refused}`);
		});
		pinSubmissions(contest, played, false);
	});
}
