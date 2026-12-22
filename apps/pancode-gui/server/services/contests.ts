// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import {
	type Contest,
	type ContestAnswer,
	type ContestCoder,
	ContestFacts,
	type ContestForm,
	type ContestLive,
	ContestStandings,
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
	/** The operation of each contest this server runs. */
	private readonly own = new Map<string, string>();
	private readonly facts = new Map<string, { version: string; at: number; value: ContestFacts }>();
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
			(["arena", "climb"] as const).map((form) => this.ask({ kind: "contest.list", form }, path)),
		);
		const made = ({ id }: ContestFacts) => id.slice(id.indexOf("-") + 1);
		return {
			contests: lists
				.flatMap((raw) => projected(FactsList, raw, "unavailable", "PanCode returned an invalid contest list.").contests)
				.sort((a, b) => (made(a) < made(b) ? 1 : -1))
				// Why a contest stopped may name a model; `show` tells it once no round waits for a vote.
				.map(({ detail: _detail, spentUsd: _spent, costCapUsd: _cap, deadlineAt: _deadline, ...each }) => ({
					...each,
					rounds: each.rounds.length,
					waiting: each.rounds.filter(({ state }) => state === "vote").length,
				})),
		};
	}

	async show(workspaceId: string, id: string, voted?: ContestFacts): Promise<Contest> {
		const { path } = await this.workspaces.get(workspaceId);
		const live = (await this.reads.call("contest.read", { kind: "rounds", id })) as ContestLive;
		const facts = voted ?? (await this.read(path, id, live.version));
		const rounds: Contest["rounds"] = [];
		for (const [index, { candidates, ...round }] of facts.rounds.entries()) {
			const coders = candidates.map(async ({ base, commit, ...coder }): Promise<ContestCoder> => {
				const size = base === undefined || commit === undefined ? undefined : await this.size(path, base, commit);
				return {
					state: "failed",
					...live.rounds[index]?.find(({ name }) => name === coder.name),
					...coder,
					changed: commit !== undefined,
					...(size && { size }),
				};
			});
			rounds.push({ ...round, coders: await Promise.all(coders) });
		}
		const next = live.rounds[rounds.length];
		if (facts.state === "running" && next !== undefined)
			rounds.push({ round: rounds.length + 1, state: "running", coders: next });
		const { detail, spentUsd, costCapUsd, deadlineAt, ...rest } = facts;
		const operationId = this.own.get(facts.id);
		// Why a contest failed may name a model, and a round of it may still wait for a vote.
		const open = facts.rounds.some(({ state }) => state === "vote");
		return {
			...rest,
			...(detail !== undefined && !open ? { detail } : {}),
			rounds,
			...(spentUsd > 0 ? { spent: renderUsdSpend(spentUsd, undefined) } : {}),
			...(costCapUsd !== undefined ? { costLimit: renderUsdLimit(costCapUsd) } : {}),
			...(deadlineAt !== undefined && facts.state === "running" ? { deadlineAt } : {}),
			...(operationId !== undefined ? { operationId } : {}),
		};
	}

	async work(workspaceId: string, id: string, round: number, coder: string): Promise<ContestWork> {
		const { path } = await this.workspaces.get(workspaceId);
		const played = (await this.read(path, id)).rounds.find((each) => each.round === round);
		const candidate = played?.candidates.find(({ name }) => name === coder);
		if (played === undefined || candidate === undefined)
			throw new AppProblem("not_found", `${id} has no finished round ${round} with a coder ${coder}.`);
		const asked = { kind: "answer", id, round, coder } as const;
		const { answer, names } = (await this.reads.call("contest.read", asked)) as ContestAnswer;
		const { base, commit } = candidate;
		const patch = base === undefined || commit === undefined ? null : await gitDiff(path, base, commit, "patch");
		return {
			answer: withoutNames(answer, names),
			diff: withoutNames(patch?.text ?? null, names),
			truncated: patch?.truncated ?? false,
		};
	}

	async standings(workspaceId: string): Promise<ContestStandings> {
		const { path } = await this.workspaces.get(workspaceId);
		const raw = await this.ask({ kind: "contest.standings" }, path);
		return projected(ContestStandings, raw, "unavailable", "PanCode returned invalid standings.");
	}

	async vote(workspaceId: string, id: string, vote: ContestVote): Promise<Contest> {
		const { path } = await this.workspaces.get(workspaceId);
		const voted = await this.ask({ kind: "contest.vote", id, ...vote }, path);
		this.facts.delete(`${path} ${id}`);
		const facts = projected(ContestFacts, voted, "operation_failed", "PanCode returned an invalid contest.");
		return this.show(workspaceId, id, facts);
	}

	/** Start or resume a contest, and follow it to its end as an operation. */
	async play(workspaceId: string, command: CliCommand, key: string): Promise<{ operationId: string }> {
		const { path } = await this.workspaces.get(workspaceId);
		const operationId = this.operations.create({
			kind: "contest",
			scope: workspaceId,
			key,
			fingerprint: fingerprint({ workspaceId, command }),
			cancellable: true,
			run: async (progress, signal) => {
				let id: string | undefined;
				try {
					const ended = await this.runner.run(command, path, signal, (line) => {
						id ??= CONTEST_ID.exec(line)?.[0];
						if (id === undefined || this.own.has(id)) return;
						this.own.set(id, operationId);
						// The page follows the contest by its id; its lines may name a model.
						progress(id);
					});
					const facts = projected(ContestFacts, ended, "operation_failed", "PanCode returned an invalid contest.");
					return { id: facts.id, message: `${facts.id} ended: ${facts.state}` };
				} finally {
					// A start or resume that was refused names a contest another operation runs.
					if (id !== undefined && this.own.get(id) === operationId) this.own.delete(id);
					if (id !== undefined) this.facts.delete(`${path} ${id}`);
				}
			},
		});
		return { operationId };
	}

	private async read(path: string, id: string, version?: string): Promise<ContestFacts> {
		const known = this.facts.get(`${path} ${id}`);
		if (known !== undefined && (version ?? known.version) === known.version && Date.now() - known.at < FACTS_MS)
			return known.value;
		const raw = await this.ask({ kind: "contest.show", form: formOf(id), id }, path);
		const value = projected(ContestFacts, raw, "unavailable", "PanCode returned an invalid contest.");
		if (version !== undefined) this.facts.set(`${path} ${id}`, { version, at: Date.now(), value });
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

/** A coder may sign its work; every name of the contest goes, so what is left out tells nothing either. */
function withoutNames(text: string | null, names: readonly string[]): string | null {
	const longest = [...new Set(names)].sort((a, b) => b.length - a.length);
	if (text === null || longest.length === 0) return text;
	const spelled = longest.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
	return text.replace(new RegExp(`(?<![\\w-])(?:${spelled})(?![\\w-])`, "giu"), "[a coder's name]");
}
