// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import {
	type Contest,
	type ContestAnswer,
	type ContestCoder,
	ContestFacts,
	type ContestForm,
	type ContestLimits,
	type ContestLive,
	ContestStandings,
	type ContestStart,
	type ContestSummary,
	type ContestVote,
	type ContestWork,
} from "../../contracts/contests.js";
import type { CliCommand } from "../cli-commands.js";
import { renderUsdLimit, renderUsdSpend } from "../pancode/http-shims.js";
import { gitDiff } from "../process-policy.js";
import type { WorkerHost } from "../worker/host.js";
import type { CliRunner } from "./cli-runner.js";
import { fingerprint, type OperationRegistry } from "./operations.js";
import { AppProblem, projected } from "./problem.js";
import type { WorkspaceService } from "./workspaces.js";

const FactsList = Type.Object({ contests: Type.Array(ContestFacts) }, { additionalProperties: false });
const CONTEST_ID = /\b(?:arena|climb)-[a-z0-9]+-[0-9a-f]+\b/u;
/** A contest whose process died changes nothing in its record, so its state is asked for again after this. */
const FACTS_MS = 15_000;
const formOf = (id: string) => id.slice(0, id.indexOf("-")) as ContestForm;

/**
 * Arena and climb over the same commands a person types. A start or a resume is one long command under a cancellable
 * operation; canceling it is Ctrl+C. Before a vote the commands leave out who built what, and this adds nothing back.
 */
export class ContestService {
	/** The contests this server runs, with the operation and the limits of each. */
	private readonly own = new Map<string, Pick<Contest, "operationId" | "deadlineAt" | "costLimit">>();
	private readonly facts = new Map<string, { seq: number; at: number; value: ContestFacts }>();
	private readonly sizes = new Map<string, ContestCoder["size"]>();
	private readonly asked = new Map<string, Promise<unknown>>();
	private lanes: [Promise<unknown>, Promise<unknown>] = [Promise.resolve(), Promise.resolve()];
	constructor(
		private readonly reads: WorkerHost,
		private readonly runner: CliRunner,
		private readonly workspaces: WorkspaceService,
		private readonly operations: OperationRegistry,
	) {}

	/** Pages that ask the same at once share the answer, and two commands run at a time, so other pages find a free place. */
	private ask(command: CliCommand, path: string): Promise<unknown> {
		const key = JSON.stringify([path, command]);
		const known = this.asked.get(key);
		if (known !== undefined) return known;
		const [next, other] = this.lanes;
		const answer = next.then(() => this.runner.run(command, path)).finally(() => this.asked.delete(key));
		this.lanes = [other, answer.catch(() => undefined)];
		this.asked.set(key, answer);
		return answer;
	}

	async list(workspaceId: string): Promise<{ contests: ContestSummary[] }> {
		const { path } = await this.workspaces.get(workspaceId);
		const lists = await Promise.all(
			(["arena", "climb"] as const).map(async (form) =>
				projected(
					FactsList,
					await this.ask({ kind: "contest.list", form }, path),
					"unavailable",
					`PanCode returned an invalid ${form} list.`,
				),
			),
		);
		const made = ({ id }: ContestFacts) => id.slice(id.indexOf("-") + 1);
		return {
			contests: lists
				.flatMap(({ contests }) => contests)
				.sort((a, b) => (made(a) < made(b) ? 1 : -1))
				.map(({ spentUsd: _spent, ...each }) => ({
					...each,
					rounds: each.rounds.length,
					waiting: each.rounds.filter(({ state }) => state === "vote").length,
				})),
		};
	}

	async show(workspaceId: string, id: string): Promise<Contest> {
		const { path } = await this.workspaces.get(workspaceId);
		const live = await this.live(id);
		return this.contest(path, live, await this.read(path, id, live.seq));
	}

	private async live(id: string): Promise<ContestLive> {
		return (await this.reads.call("contest.read", { kind: "rounds", id })) as ContestLive;
	}

	private async contest(path: string, live: ContestLive, facts: ContestFacts): Promise<Contest> {
		const rounds: Contest["rounds"] = [];
		for (const [index, { candidates, ...round }] of facts.rounds.entries()) {
			const seen = live.rounds[index]?.coders ?? [];
			const coders = candidates.map(async ({ base, commit, ...coder }): Promise<ContestCoder> => {
				const size = base === undefined || commit === undefined ? undefined : await this.size(path, base, commit);
				return {
					state: "failed",
					...seen.find(({ name }) => name === coder.name),
					...coder,
					changed: commit !== undefined,
					...(size && { size }),
				};
			});
			rounds.push({ ...round, coders: await Promise.all(coders) });
		}
		const next = live.rounds[rounds.length];
		if (facts.state === "running" && next !== undefined)
			rounds.push({ round: rounds.length + 1, state: "running", coders: next.coders });
		const { detail, spentUsd, ...rest } = facts;
		// Why a contest failed may name a model, and a round of it may still wait for a vote.
		const open = facts.rounds.some(({ state }) => state === "vote");
		return {
			...rest,
			...(detail !== undefined && !open ? { detail } : {}),
			rounds,
			...(spentUsd > 0 ? { spent: renderUsdSpend(spentUsd, undefined) } : {}),
			...this.own.get(facts.id),
		};
	}

	async work(workspaceId: string, id: string, round: number, coder: string): Promise<ContestWork> {
		const { path } = await this.workspaces.get(workspaceId);
		const played = (await this.read(path, id)).rounds.find((each) => each.round === round);
		const candidate = played?.candidates.find(({ name }) => name === coder);
		if (played === undefined || candidate === undefined)
			throw new AppProblem("not_found", `${id} has no finished round ${round} with a coder ${coder}.`);
		const { answer, names } = (await this.reads.call("contest.read", {
			kind: "answer",
			id,
			round,
			coder,
		})) as ContestAnswer;
		const { base, commit } = candidate;
		const patch = base === undefined || commit === undefined ? null : await gitDiff(path, base, commit, "patch");
		const shown = (text: string | null) => (text !== null && played.state === "vote" ? withoutNames(text, names) : text);
		return { answer: shown(answer), diff: shown(patch?.text ?? null), truncated: patch?.truncated ?? false };
	}

	async standings(workspaceId: string): Promise<ContestStandings> {
		const { path } = await this.workspaces.get(workspaceId);
		const raw = await this.ask({ kind: "contest.standings" }, path);
		return projected(ContestStandings, raw, "unavailable", "PanCode returned invalid standings.");
	}

	async vote(workspaceId: string, id: string, vote: ContestVote): Promise<Contest> {
		const { path } = await this.workspaces.get(workspaceId);
		const voted = await this.ask({ kind: "contest.vote", id, ...vote }, path);
		this.facts.delete(id);
		const facts = projected(ContestFacts, voted, "operation_failed", "PanCode returned an invalid contest.");
		return this.contest(path, await this.live(id), facts);
	}

	start(workspaceId: string, request: ContestStart, key: string): Promise<string> {
		return this.play(workspaceId, { kind: "contest.start", request }, request, key);
	}

	resume(workspaceId: string, id: string, limits: ContestLimits, key: string): Promise<string> {
		return this.play(workspaceId, { kind: "contest.resume", id, limits }, limits, key);
	}

	private async play(
		workspaceId: string,
		command: CliCommand,
		{ maxMinutes, maxCostUsd }: ContestLimits,
		key: string,
	): Promise<string> {
		const { path } = await this.workspaces.get(workspaceId);
		const operationId = this.operations.create({
			kind: "contest",
			scope: workspaceId,
			key,
			fingerprint: fingerprint({ workspaceId, command }),
			cancellable: true,
			run: async (progress, signal) => {
				let id: string | undefined;
				const limits = {
					...(maxMinutes !== undefined ? { deadlineAt: new Date(Date.now() + maxMinutes * 60_000).toISOString() } : {}),
					...(maxCostUsd !== undefined ? { costLimit: renderUsdLimit(maxCostUsd) } : {}),
				};
				try {
					const ended = await this.runner.run(command, path, signal, (line) => {
						id ??= CONTEST_ID.exec(line)?.[0];
						if (id === undefined || this.own.has(id)) return;
						this.own.set(id, { operationId, ...limits });
						// The page follows the contest by its id; its lines may name a model.
						progress(id);
					});
					const facts = projected(ContestFacts, ended, "operation_failed", "PanCode returned an invalid contest.");
					return { id: facts.id, message: `${facts.id} ended: ${facts.state}` };
				} finally {
					if (id !== undefined) {
						this.own.delete(id);
						this.facts.delete(id);
					}
				}
			},
		});
		return operationId;
	}

	private async read(path: string, id: string, seq?: number): Promise<ContestFacts> {
		const known = this.facts.get(id);
		if (known !== undefined && (seq ?? known.seq) === known.seq && Date.now() - known.at < FACTS_MS) return known.value;
		const raw = await this.ask({ kind: "contest.show", form: formOf(id), id }, path);
		const value = projected(ContestFacts, raw, "unavailable", "PanCode returned an invalid contest.");
		if (seq !== undefined) this.facts.set(id, { seq, at: Date.now(), value });
		return value;
	}

	private async size(path: string, base: string, commit: string): Promise<ContestCoder["size"]> {
		const key = `${base} ${commit}`;
		const known = this.sizes.get(key);
		if (known !== undefined) return known;
		const text = (await gitDiff(path, base, commit, "shortstat"))?.text;
		if (text === undefined) return undefined;
		const count = (noun: string) => Number(new RegExp(`(\\d+) ${noun}`, "u").exec(text)?.[1] ?? 0);
		const size = { files: count("file"), added: count("insertion"), removed: count("deletion") };
		this.sizes.set(key, size);
		return size;
	}
}

/** A coder may sign its work; every name of the round goes, so what is left out tells nothing either. */
function withoutNames(text: string, names: readonly string[]): string {
	const longest = [...new Set(names)].sort((a, b) => b.length - a.length);
	if (longest.length === 0) return text;
	const spelled = longest.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
	return text.replace(new RegExp(`(?<![\\w-])(?:${spelled})(?![\\w-])`, "giu"), "[a coder's name]");
}
