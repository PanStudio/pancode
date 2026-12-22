// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { Id, Sha256 } from "../contracts/common.js";
import { ContestForm, ContestId, ContestLimits, ContestStart, ContestVote } from "../contracts/contests.js";
import { HostAdd, HostId } from "../contracts/hosts.js";
import { USAGE_WINDOW_DAYS } from "../contracts/reports.js";
import { MemoryDecision, MemoryId, TrustSurface } from "../contracts/review.js";
import { AppProblem } from "./services/problem.js";

const closed = { additionalProperties: false };
export const CliCommand = Type.Union([
	Type.Object({ kind: Type.Literal("hosts.list") }, closed),
	Type.Object({ kind: Type.Literal("hosts.discover") }, closed),
	Type.Object({ kind: Type.Literal("hosts.add"), machine: HostAdd }, closed),
	Type.Object({ kind: Type.Literal("hosts.remove"), id: HostId }, closed),
	Type.Object({ kind: Type.Literal("hosts.check"), id: HostId }, closed),
	Type.Object({ kind: Type.Literal("hub.agents") }, closed),
	Type.Object({ kind: Type.Literal("hub.verifiers") }, closed),
	Type.Object({ kind: Type.Literal("usage.report"), installation: Type.Optional(Type.Literal(true)) }, closed),
	Type.Object({ kind: Type.Literal("run.verify"), id: Id }, closed),
	Type.Object({ kind: Type.Literal("contest.list"), form: ContestForm }, closed),
	Type.Object({ kind: Type.Literal("contest.show"), form: ContestForm, id: ContestId }, closed),
	Type.Object({ kind: Type.Literal("contest.standings") }, closed),
	Type.Object({ kind: Type.Literal("contest.vote"), id: ContestId, ...ContestVote.properties }, closed),
	Type.Object({ kind: Type.Literal("contest.start"), request: ContestStart }, closed),
	Type.Object({ kind: Type.Literal("contest.resume"), id: ContestId, limits: ContestLimits }, closed),
	Type.Object({ kind: Type.Literal("connections.use"), id: Id }, closed),
	Type.Object({ kind: Type.Literal("connections.remove"), id: Id }, closed),
	Type.Object({ kind: Type.Literal("connections.signout"), id: Id }, closed),
	Type.Object({ kind: Type.Literal("routing.models") }, closed),
	Type.Object({ kind: Type.Literal("trust.preview"), surface: TrustSurface }, closed),
	Type.Object({ kind: Type.Literal("trust.approve"), surface: TrustSurface, hash: Sha256 }, closed),
	Type.Object({ kind: Type.Literal("memory.list") }, closed),
	Type.Object({ kind: Type.Literal("memory.decide"), id: MemoryId, decision: MemoryDecision }, closed),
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
const limitFlags = ({ maxMinutes, maxCostUsd }: ContestLimits) => [
	...(maxMinutes !== undefined ? ["--max-time", `${maxMinutes}m`] : []),
	...(maxCostUsd !== undefined ? ["--max-cost-usd", String(maxCostUsd)] : []),
];
/** The only admitted CLI argv. There is no generic command or extra-arguments escape hatch. */
export function commandPlan(input: unknown, cwd?: string): { argv: string[]; output: "json" | "exit" } {
	if (!Value.Check(CliCommand, input))
		throw new AppProblem("validation", "CLI command is outside the supported command table.");
	switch (input.kind) {
		case "hosts.list":
			return { argv: ["fleet", "hosts", "list", "--json"], output: "json" };
		case "hosts.discover":
			return { argv: ["fleet", "hosts", "discover", "--json"], output: "json" };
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
			if (input.installation)
				return { argv: ["usage", "report", "--days", String(USAGE_WINDOW_DAYS), "--json"], output: "json" };
			if (!cwd) throw new AppProblem("validation", "A canonical workspace is required for usage.");
			return {
				argv: ["usage", "report", "--repo", cwd, "--days", String(USAGE_WINDOW_DAYS), "--json"],
				output: "json",
			};
		case "run.verify":
			return { argv: ["fleet", "verify", input.id, "--json"], output: "json" };
		case "contest.list":
			return { argv: [input.form, "list", "--json"], output: "json" };
		case "contest.show":
			return { argv: [input.form, "show", input.id, "--json"], output: "json" };
		case "contest.standings":
			return { argv: ["arena", "standings", "--json"], output: "json" };
		case "contest.vote":
			return { argv: ["arena", "vote", input.id, input.choice, "--round", String(input.round), "--json"], output: "json" };
		case "contest.start": {
			const { form, task, coders, rounds, pick, score, gates } = input.request;
			return {
				argv: [
					form,
					...coders.flatMap((route) => ["--coder", route]),
					"--rounds",
					String(rounds),
					...(form === "arena" ? ["--pick", pick] : []),
					...(score ? ["--check", score.check, "--metric", score.metric, "--direction", score.direction] : []),
					...gates.flatMap((gate) => ["--gate", gate]),
					...limitFlags(input.request),
					"--json",
					// What follows is the task, whatever it starts with.
					"--",
					task,
				],
				output: "json",
			};
		}
		case "contest.resume":
			return {
				argv: [
					input.id.startsWith("arena-") ? "arena" : "climb",
					"resume",
					input.id,
					...limitFlags(input.limits),
					"--json",
				],
				output: "json",
			};
		case "connections.use":
			return { argv: ["connections", "use", input.id], output: "exit" };
		case "connections.remove":
			return { argv: ["connections", "remove", input.id], output: "exit" };
		case "connections.signout":
			return { argv: ["auth", "logout", input.id], output: "exit" };
		case "routing.models":
			return { argv: ["models", "--json", "--offline"], output: "json" };
		case "trust.preview":
			return { argv: ["config", "trust", input.surface, "--json"], output: "json" };
		// Approval names the digest of the preview the operator saw; the CLI refuses it if the bytes moved since.
		case "trust.approve":
			return { argv: ["config", "trust", input.surface, "--hash", input.hash], output: "exit" };
		case "memory.list":
			return { argv: ["memory", "list", "--json"], output: "json" };
		case "memory.decide":
			return { argv: ["memory", input.decision, input.id], output: "exit" };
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
