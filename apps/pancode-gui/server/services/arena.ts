// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ArenaStartRequest, ArenaVoteRequest } from "../../contracts/arena.js";
import { ArenaMatch, ArenaMatches, ArenaStandings, ArenaVote } from "../../contracts/arena.js";
import type { CliRunner } from "./cli-runner.js";
import { packProblem } from "./cli-runner.js";
import type { OperationRegistry } from "./operations.js";
import { fingerprint } from "./operations.js";
import type { ProgramResult } from "./owned-run.js";
import { checked, OwnedRun, parseStdoutJson } from "./owned-run.js";
import { AppProblem } from "./problem.js";
import type { WorkspaceService } from "./workspaces.js";

/** Past the match's own timeout, the CLI still diffs, checks and removes worktrees before it exits. */
const SETTLE_MS = 120_000;
const STARTED = /^pancode arena: match ([0-9]{8}-[0-9]{6}-[0-9a-f]{4}) started$/;

/**
 * Reads go through the shared CLI runner. A match outlives its 60-second ceiling, so `arena run`
 * is its own owned child: started and stopped only through process policy, bounded by the match
 * timeout, cancelled with its operation, and stopped by `close()` when the GUI shuts down.
 */
export class ArenaService {
	private readonly owned: OwnedRun;
	constructor(
		private readonly runner: CliRunner,
		private readonly workspaces: WorkspaceService,
		private readonly operations: OperationRegistry,
		env: NodeJS.ProcessEnv = process.env,
	) {
		this.owned = new OwnedRun(env);
	}
	async list(workspaceId: string, signal?: AbortSignal): Promise<ArenaMatches> {
		const workspace = await this.workspaces.get(workspaceId);
		return checked(
			ArenaMatches,
			await this.runner.run({ kind: "arena.list" }, workspace.path, signal),
			"arena match list",
		);
	}
	async show(workspaceId: string, matchId: string, signal?: AbortSignal): Promise<ArenaMatch> {
		const workspace = await this.workspaces.get(workspaceId);
		return checked(
			ArenaMatch,
			await this.runner.run({ kind: "arena.show", matchId }, workspace.path, signal),
			"arena match",
		);
	}
	async standings(workspaceId: string, suite: string | undefined, signal?: AbortSignal): Promise<ArenaStandings> {
		const workspace = await this.workspaces.get(workspaceId);
		const command = suite ? { kind: "arena.standings" as const, suite } : { kind: "arena.standings" as const };
		return checked(ArenaStandings, await this.runner.run(command, workspace.path, signal), "arena standings");
	}
	async vote(workspaceId: string, matchId: string, request: ArenaVoteRequest): Promise<ArenaVote> {
		const workspace = await this.workspaces.get(workspaceId);
		try {
			const vote = await this.runner.run({ kind: "arena.vote", matchId, ...request }, workspace.path);
			return checked(ArenaVote, vote, "arena vote");
		} catch (error) {
			// The runner keeps no stderr, so the reasons `arena vote` exits 1 are named here.
			if (error instanceof AppProblem && /exit code 1\b/.test(error.message))
				throw new AppProblem(
					"conflict",
					request.replace
						? "PanCode refused the vote: the match is missing, still running, or has fewer contenders than that label."
						: "PanCode refused the vote: the match already has one (replace it explicitly), is still running, or has fewer contenders than that label.",
				);
			throw error;
		}
	}
	async start(workspaceId: string, request: ArenaStartRequest, key: string): Promise<string> {
		const workspace = await this.workspaces.get(workspaceId);
		if (this.owned.closed) throw new AppProblem("unavailable", "PanCode is stopping; no new arena match starts.");
		return this.operations.create({
			kind: "arena.run",
			scope: workspaceId,
			key,
			fingerprint: fingerprint({ workspaceId, request }),
			cancellable: true,
			run: (progress, signal) => this.execute(workspace.path, request, progress, signal),
		});
	}
	private execute(
		cwd: string,
		request: ArenaStartRequest,
		progress: (message: string) => void,
		signal: AbortSignal,
	): Promise<ProgramResult> {
		let matchId: string | undefined;
		return this.owned.execute({ kind: "arena.run", request }, cwd, {
			signal,
			timeoutMs: request.timeoutSeconds * 1000 + SETTLE_MS,
			messages: {
				abortedBeforeStart: "Arena match was canceled before it started.",
				canceled: "Arena match was canceled.",
				timedOut: "Arena match exceeded its time limit.",
				outputExceeded: "Arena output exceeded 8 MiB.",
				startFailed: "Arena run could not start.",
			},
			onStart: () => progress(`PanCode is running ${request.contenders.length} contenders on one prompt.`),
			onStderrLine: (line) => {
				const started = STARTED.exec(line);
				if (started?.[1]) matchId = started[1];
				if (line.startsWith("pancode arena: ")) progress(line.slice("pancode arena: ".length).slice(0, 2000));
			},
			onClose: ({ code, termination, stdout, stderrHead }) => {
				const match = parseStdoutJson(ArenaMatch, stdout);
				// A failed match still exits 1 with its record, which stays viewable under its id.
				if (match && (code === 0 || code === 1)) {
					return {
						id: match.id,
						message:
							match.status === "complete"
								? `Match ${match.id} is ready for a blind vote.`
								: `Match ${match.id} ended ${match.status}${match.error ? `: ${match.error}` : ""}.`,
					};
				}
				if (code === 2) {
					const pack = packProblem("arena", stderrHead);
					if (pack) throw pack;
				}
				throw new AppProblem(
					"operation_failed",
					`Arena run exited with ${code === null ? `signal ${termination ?? "unknown"}` : `exit code ${code}`}${matchId ? ` (match ${matchId})` : ""}.`,
				);
			},
		});
	}
	/** Stops every live match child and waits for it to settle, so shutdown leaves no orphan run. */
	close() {
		return this.owned.close();
	}
}
