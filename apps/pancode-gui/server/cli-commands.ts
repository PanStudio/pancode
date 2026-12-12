// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { ArenaChoice, ArenaMatchId, ArenaNote, ArenaStartRequest } from "../contracts/arena.js";
import { Id, Sha256 } from "../contracts/common.js";
import { HostAdd, HostId } from "../contracts/hosts.js";
import { ResearchCampaignId, ResearchStartRequest } from "../contracts/research.js";
import { MemoryDecision, MemoryId, TrustSurface } from "../contracts/review.js";
import { AppProblem } from "./services/problem.js";

const closed = { additionalProperties: false };
export const CliCommand = Type.Union([
	Type.Object({ kind: Type.Literal("hosts.list") }, closed),
	Type.Object({ kind: Type.Literal("hosts.add"), machine: HostAdd }, closed),
	Type.Object({ kind: Type.Literal("hosts.remove"), id: HostId }, closed),
	Type.Object({ kind: Type.Literal("hosts.check"), id: HostId }, closed),
	Type.Object({ kind: Type.Literal("hub.agents") }, closed),
	Type.Object({ kind: Type.Literal("hub.verifiers") }, closed),
	Type.Object({ kind: Type.Literal("usage.report"), installation: Type.Optional(Type.Literal(true)) }, closed),
	Type.Object({ kind: Type.Literal("run.verify"), id: Id }, closed),
	Type.Object({ kind: Type.Literal("connections.use"), id: Id }, closed),
	Type.Object({ kind: Type.Literal("connections.remove"), id: Id }, closed),
	Type.Object({ kind: Type.Literal("connections.signout"), id: Id }, closed),
	Type.Object({ kind: Type.Literal("routing.models") }, closed),
	Type.Object({ kind: Type.Literal("arena.list") }, closed),
	Type.Object({ kind: Type.Literal("arena.standings"), suite: Type.Optional(Id) }, closed),
	Type.Object({ kind: Type.Literal("arena.show"), matchId: ArenaMatchId }, closed),
	Type.Object(
		{
			kind: Type.Literal("arena.vote"),
			matchId: ArenaMatchId,
			choice: ArenaChoice,
			note: Type.Optional(ArenaNote),
			replace: Type.Boolean(),
		},
		closed,
	),
	Type.Object({ kind: Type.Literal("arena.run"), request: ArenaStartRequest }, closed),
	Type.Object({ kind: Type.Literal("research.list") }, closed),
	Type.Object({ kind: Type.Literal("research.status"), id: ResearchCampaignId }, closed),
	Type.Object({ kind: Type.Literal("research.report"), id: ResearchCampaignId }, closed),
	Type.Object({ kind: Type.Literal("research.start"), request: ResearchStartRequest }, closed),
	Type.Object({ kind: Type.Literal("trust.preview"), surface: TrustSurface }, closed),
	Type.Object({ kind: Type.Literal("trust.approve"), surface: TrustSurface, hash: Sha256 }, closed),
	Type.Object({ kind: Type.Literal("memory.list") }, closed),
	Type.Object({ kind: Type.Literal("memory.decide"), id: MemoryId, decision: MemoryDecision }, closed),
	Type.Object({ kind: Type.Literal("session.terminate"), id: Id, force: Type.Boolean() }, closed),
	Type.Object(
		{
			kind: Type.Literal("session.start"),
			resume: Type.Optional(Id),
			requestId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: "^[\\x21-\\x7e]+$" })),
		},
		closed,
	),
	Type.Object({ kind: Type.Literal("session.list"), includeSaved: Type.Optional(Type.Boolean()) }, closed),
]);
export type CliCommand = Static<typeof CliCommand>;
/** The only admitted CLI argv. There is no generic command or extra-arguments escape hatch. */
export function commandPlan(input: unknown, cwd?: string): { argv: string[]; output: "json" | "exit" } {
	if (!Value.Check(CliCommand, input))
		throw new AppProblem("validation", "CLI command is outside the supported command table.");
	switch (input.kind) {
		case "hosts.list":
			return { argv: ["fleet", "hosts", "list", "--json"], output: "json" };
		case "hosts.add": {
			const host = input.machine;
			return {
				argv: [
					"fleet",
					"hosts",
					"add",
					host.id,
					"--host",
					host.host,
					"--max-workers",
					String(host.maxWorkers),
					...(host.user ? ["--user", host.user] : []),
					...(host.port !== undefined ? ["--port", String(host.port)] : []),
					...(host.labels.length ? ["--labels", host.labels.join(",")] : []),
				],
				output: "exit",
			};
		}
		case "hosts.remove":
			return { argv: ["fleet", "hosts", "remove", input.id], output: "exit" };
		case "hosts.check":
			return { argv: ["fleet", "hosts", "test", input.id, "--record", "--json"], output: "json" };
		case "hub.agents":
			return { argv: ["agents", "--json"], output: "json" };
		case "hub.verifiers":
			return { argv: ["verifiers", "inspect", "--json"], output: "json" };
		case "usage.report":
			if (input.installation) return { argv: ["usage", "report", "--days", "30", "--json"], output: "json" };
			if (!cwd) throw new AppProblem("validation", "A canonical workspace is required for usage.");
			return { argv: ["usage", "report", "--repo", cwd, "--days", "30", "--json"], output: "json" };
		case "run.verify":
			return { argv: ["fleet", "verify", input.id, "--json"], output: "json" };
		case "connections.use":
			return { argv: ["connections", "use", input.id], output: "exit" };
		case "connections.remove":
			return { argv: ["connections", "remove", input.id], output: "exit" };
		case "connections.signout":
			return { argv: ["auth", "logout", input.id], output: "exit" };
		case "routing.models":
			return { argv: ["models", "--json", "--offline"], output: "json" };
		case "arena.list":
			return { argv: ["arena", "list", "--json"], output: "json" };
		case "arena.standings":
			return { argv: ["arena", "standings", "--json", ...(input.suite ? ["--suite", input.suite] : [])], output: "json" };
		case "arena.show":
			return { argv: ["arena", "show", input.matchId, "--json"], output: "json" };
		case "arena.vote":
			return {
				argv: [
					"arena",
					"vote",
					input.matchId,
					input.choice,
					"--json",
					...(input.note ? ["--note", input.note] : []),
					...(input.replace ? ["--replace"] : []),
				],
				output: "json",
			};
		case "arena.run": {
			const request = input.request;
			// The prompt follows "--", so text that starts with a dash can never read as an option.
			return {
				argv: [
					"arena",
					"run",
					"--json",
					"--timeout",
					String(request.timeoutSeconds),
					...request.contenders.flatMap((contender) => ["--contender", `${contender.connection}/${contender.model}`]),
					...(request.suite ? ["--suite", request.suite] : []),
					...(request.check ? ["--check", request.check] : []),
					"--",
					request.prompt,
				],
				output: "json",
			};
		}
		case "research.list":
			return { argv: ["research", "list", "--json"], output: "json" };
		case "research.status":
			return { argv: ["research", "status", input.id, "--json"], output: "json" };
		case "research.report":
			return { argv: ["research", "report", input.id, "--json"], output: "json" };
		case "research.start": {
			const request = input.request;
			// Every value follows its own option; the contract keeps scope globs and the goal from starting with a dash.
			return {
				argv: [
					"research",
					"start",
					"--json",
					"--check",
					request.check,
					"--metric",
					request.metric,
					"--direction",
					request.direction,
					"--max-iterations",
					String(request.maxIterations),
					...(request.minImprovement !== undefined ? ["--min-improvement", String(request.minImprovement)] : []),
					...(request.trials !== undefined ? ["--trials", String(request.trials)] : []),
					...request.gates.flatMap((gate) => ["--gate", gate]),
					...request.scope.flatMap((glob) => ["--scope", glob]),
					...(request.maxWallMinutes !== undefined ? ["--max-wall-minutes", String(request.maxWallMinutes)] : []),
					...(request.maxCostUsd !== undefined ? ["--max-cost-usd", String(request.maxCostUsd)] : []),
					...(request.allowUnpriced ? ["--allow-unpriced"] : []),
					...(request.goal ? ["--goal", request.goal] : []),
					...(request.connection ? ["--connection", request.connection] : []),
					...(request.model ? ["--model", request.model] : []),
				],
				output: "json",
			};
		}
		case "trust.preview":
			return { argv: ["config", "trust", input.surface, "--json"], output: "json" };
		// Approval names the digest of the preview the operator saw; the CLI refuses it if the bytes moved since.
		case "trust.approve":
			return { argv: ["config", "trust", input.surface, "--hash", input.hash], output: "exit" };
		case "memory.list":
			return { argv: ["memory", "list", "--json"], output: "json" };
		case "memory.decide":
			return { argv: ["memory", input.decision, input.id], output: "exit" };
		case "session.terminate":
			// The holder ends itself and says who asked; --force only for a stale owner, which a request never reaches.
			return {
				argv: [
					"session",
					"terminate",
					input.id,
					...(input.force ? ["--force"] : []),
					"--reason",
					"taken over in PanCode on the desktop",
					"--json",
				],
				output: "json",
			};
		case "session.start":
			if (!cwd) throw new AppProblem("validation", "A canonical workspace is required to start a host session.");
			return {
				argv: [
					"session",
					"start",
					"--cwd",
					cwd,
					...(input.resume ? ["--resume", input.resume] : []),
					...(input.requestId ? ["--request-id", input.requestId] : []),
					"--json",
				],
				output: "json",
			};
		case "session.list":
			if (!cwd) throw new AppProblem("validation", "A canonical workspace is required to list workspace sessions.");
			return {
				argv: ["session", "list", "--cwd", cwd, ...(input.includeSaved ? ["--include-saved"] : []), "--json"],
				output: "json",
			};
	}
}
