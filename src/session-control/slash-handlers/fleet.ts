// SPDX-License-Identifier: LicenseRef-PanCode-1.0 AND MIT
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Split from slash-commands.ts, which adapts pi-coding-agent's BUILTIN_SLASH_COMMANDS registry.
import { bindPlaybookTask } from "../../domains/agents/playbook-task.js";
import { acceptanceFromTaskFlags } from "../../domains/dispatch/task-acceptance.js";
import { formatUserTaskHandoff } from "../../domains/user-tasks/handoff.js";
import type { UserTaskEdit, UserTaskPlacement } from "../../domains/user-tasks/store.js";
import { isArenaChoice, isArenaMatchId } from "../../lib/arena/store.js";
import {
	ARENA_MAX_CONTENDERS,
	ARENA_MIN_CONTENDERS,
	type ArenaAutonomy,
	type ArenaContenderSpec,
	type ArenaOpenRequest,
} from "../../lib/arena/types.js";
import { isValidCampaignLabel } from "../../lib/campaign/store.js";
import {
	CAMPAIGN_MAX_REPEAT,
	CAMPAIGN_THINKING_LEVELS,
	type CampaignAutonomy,
	type CampaignOpenRequest,
	type CampaignProbe,
	type CampaignRosterEntry,
} from "../../lib/campaign/types.js";
import { isResearchCampaignId } from "../../lib/research/store.js";
import type {
	ResearchAutonomy,
	ResearchDirection,
	ResearchOpenRequest,
	ResearchStartRequest,
} from "../../lib/research/types.js";
import { invokeExtensionCommand } from "../extension-line.js";
import type { BuiltinSlashCommand, SlashCommand, SlashCommandContext } from "../slash-command-types.js";
import type { ParsedArgs } from "../slash-spec.js";
import { shareWorkerRun } from "./run.js";
import { usageError } from "./usage-error.js";

export const FLEET_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{
		name: "fleet",
		rank: 2,
		// Only `share` crosses ACP; bare /fleet and /fleet run stay TUI-only.
		acp: { subcommands: ["share"], injectsUserTurn: true },
		description: "Show live fleet runs or collectives, share a worker result, or preview and run a playbook",
		group: "Work",
		kinds: ["fleet", "fleet-run", "fleet-collectives", "share"],
		subcommandDescriptions: {
			collectives: "Show the session's collectives beside Fleet Runs",
			run: "Preview and run a repo-owned playbook",
			share: "Share a finished worker result with the main agent",
		},
		args: {
			subcommands: {
				collectives: {},
				share: { positionals: [{ name: "run-id", required: false }] },
				run: {
					flags: [
						{ name: "--var", takesValue: true, repeatable: true, valueName: "key=value" },
						{ name: "--resume", takesValue: true, valueName: "runId" },
					],
					// Words after the playbook name are its task, as `pancode fleet run <name> "<task>"` takes one.
					positionals: [
						{ name: "playbook", required: true },
						{ name: "task", required: false, rest: true },
					],
					parseFlagsInRest: true,
				},
			},
		},
		fromArgs(parsed) {
			if (parsed.subcommand === "share") {
				if (parsed.error) return { kind: "usage-error", command: "fleet", reason: parsed.error };
				return { kind: "share", ...(parsed.positionals[0] ? { runId: parsed.positionals[0] } : {}) };
			}
			if (parsed.subcommand === "collectives") {
				return parsed.error ? usageError("fleet", parsed.error, "collectives") : { kind: "fleet-collectives" };
			}
			if (parsed.subcommand !== "run") {
				return parsed.error ? { kind: "usage-error", command: "fleet", reason: parsed.error } : { kind: "fleet" };
			}
			if (parsed.error) return usageError("fleet", parsed.error, "run");
			const name = parsed.positionals[0] ?? "";
			if (name.length === 0) return usageError("fleet", "Missing required argument: playbook", "run");
			const vars: Record<string, string> = {};
			for (const pair of parsed.flagValues.get("--var") ?? []) {
				const eq = pair.indexOf("=");
				const key = eq < 0 ? "" : pair.slice(0, eq).trim();
				if (key.length === 0) return usageError("fleet", "--var requires key=value", "run");
				vars[key] = pair.slice(eq + 1);
			}
			const task = parsed.positionals[1];
			const bound = bindPlaybookTask(vars, task);
			if ("error" in bound) return usageError("fleet", bound.error, "run");
			const resume = parsed.flagValues.get("--resume")?.[0];
			if (resume !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(resume)) {
				return usageError("fleet", "--resume requires a fleet run id", "run");
			}
			return {
				kind: "fleet-run",
				name,
				vars: bound.vars,
				...(task !== undefined ? { task } : {}),
				...(resume !== undefined ? { resume } : {}),
			};
		},
		handle(command, ctx) {
			if (command.kind === "share") {
				shareWorkerRun(command.runId, ctx);
				return;
			}
			if (command.kind === "fleet") {
				if (ctx.openFleetRuns) ctx.openFleetRuns();
				else ctx.notice("error", "Fleet Runs is not wired in this session");
				return;
			}
			if (command.kind === "fleet-collectives") {
				if (ctx.openCollectives) ctx.openCollectives();
				else ctx.notice("error", "Collectives is not wired in this session");
				return;
			}
			if (command.kind !== "fleet-run") return;
			if (!ctx.startFleetRun) {
				ctx.notice("error", "/fleet run is not wired in this session");
				return;
			}
			ctx.startFleetRun(command.name, command.vars, {
				...(command.resume !== undefined ? { resume: command.resume } : {}),
				...(command.task !== undefined ? { task: command.task } : {}),
			});
		},
	},
	{
		name: "arena",
		rank: 2,
		acp: false,
		description: "Run one prompt on 2-4 models side by side in blind PanCode panes, vote, and view standings",
		group: "Work",
		kinds: ["arena"],
		subcommandDescriptions: {
			new: "Compose a new side-by-side blind arena match",
			run: "Start a live side-by-side blind match across 2-4 contenders",
			show: "Open a recorded match side by side",
			vote: "Record a blind vote and reveal identities",
			list: "Browse recorded arena matches",
			standings: "View Elo standings from your recorded votes",
		},
		args: {
			subcommands: {
				new: {},
				list: { flags: [{ name: "--suite", takesValue: true, valueName: "name" }] },
				standings: { flags: [{ name: "--suite", takesValue: true, valueName: "name" }] },
				show: { positionals: [{ name: "match-id", required: true }] },
				vote: {
					flags: [{ name: "--note", takesValue: true, valueName: "text" }, { name: "--replace" }],
					positionals: [
						{ name: "match-id", required: true },
						{ name: "choice", required: true, values: ["A", "B", "C", "D", "tie", "both-bad"] },
					],
				},
				run: {
					parseFlagsBeforeRest: true,
					flags: [
						{ name: "--contender", takesValue: true, repeatable: true, valueName: "connection/model" },
						{ name: "--check", takesValue: true, valueName: "verifier-id" },
						{ name: "--suite", takesValue: true, valueName: "name" },
						{ name: "--read-only" },
						{ name: "--autonomy", takesValue: true, valueName: "default|yolo", values: ["default", "yolo"] },
						{ name: "--timeout", takesValue: true, valueName: "seconds" },
						{ name: "--max-cost-usd", takesValue: true, valueName: "amount" },
					],
					positionals: [{ name: "prompt", required: true, rest: true }],
				},
			},
		},
		fromArgs: arenaFromArgs,
		handle(command, ctx) {
			if (command.kind !== "arena") return;
			if (ctx.openArena) ctx.openArena(command.request);
			else ctx.notice("error", "/arena is available only in the interactive terminal");
		},
	},
	{
		name: "campaign",
		rank: 2,
		acp: false,
		description: "Inspect or launch a roster campaign with matrix view, side-by-side comparison, gates and context facts",
		group: "Work",
		kinds: ["campaign"],
		subcommandDescriptions: {
			new: "Open the new campaign composer",
			run: "Run a campaign across a roster of models live in the TUI",
			show: "Inspect a campaign output directory (--out)",
			list: "Browse discovered campaigns",
		},
		args: {
			subcommands: {
				new: { positionals: [{ name: "prompt", required: false, rest: true }] },
				list: {},
				show: { positionals: [{ name: "dir", required: true }] },
				run: {
					parseFlagsBeforeRest: true,
					flags: [
						{ name: "--contender", takesValue: true, repeatable: true, valueName: "conn/model[@thinking]" },
						{ name: "--roster", takesValue: true, valueName: "file" },
						{ name: "--fixture", takesValue: true, valueName: "dir" },
						{ name: "--answers", takesValue: true, valueName: "file" },
						{ name: "--grader", takesValue: true, valueName: "dir" },
						{ name: "--out", takesValue: true, valueName: "dir" },
						{ name: "--repeat", takesValue: true, valueName: "N" },
						{ name: "--timeout", takesValue: true, valueName: "seconds" },
						{ name: "--probe", takesValue: true, valueName: "ext:cmd" },
						{ name: "--arm", takesValue: true, valueName: "label" },
						{ name: "--preset", takesValue: true, valueName: "name" },
						{ name: "--autonomy", takesValue: true, valueName: "default|yolo", values: ["default", "yolo"] },
					],
					positionals: [{ name: "prompt", required: true, rest: true }],
				},
			},
			positionals: [{ name: "dir", required: false }],
		},
		fromArgs: campaignFromArgs,
		handle(command, ctx) {
			if (command.kind !== "campaign") return;
			if (ctx.openCampaign) ctx.openCampaign(command.request);
			else ctx.notice("error", "/campaign is available only in the interactive terminal");
		},
	},
	{
		name: "research",
		rank: 2,
		acp: false,
		description: "Hill-climb metric trajectory, kept/rejected runs, bootstrap audit, or start/resume",
		group: "Work",
		kinds: ["research"],
		subcommandDescriptions: {
			new: "Configure and launch a new research hill-climb campaign",
			start: "Start a hill-climb campaign live in the TUI",
			status: "Show research campaign status via extension:research",
			show: "Open a research campaign by id",
			report: "Open a campaign and run a deterministic bootstrap regrade audit",
			resume: "Resume a stopped or interrupted research campaign",
			list: "Browse recorded research campaigns",
		},
		args: {
			subcommands: {
				new: {},
				list: { flags: [{ name: "--json" }] },
				status: {
					flags: [{ name: "--json" }],
					positionals: [{ name: "id", required: false }],
				},
				show: { positionals: [{ name: "id", required: true }] },
				report: {
					flags: [{ name: "--json" }],
					positionals: [{ name: "id", required: true }],
				},
				resume: {
					flags: [{ name: "--json" }],
					positionals: [{ name: "id", required: true }],
				},
				start: {
					flags: [
						{ name: "--check", takesValue: true, valueName: "verifier-id" },
						{ name: "--metric", takesValue: true, valueName: "key" },
						{ name: "--direction", takesValue: true, valueName: "min|max", values: ["min", "max"] },
						{ name: "--max-iterations", takesValue: true, valueName: "N" },
						{ name: "--gate", takesValue: true, repeatable: true, valueName: "verifier-id" },
						{ name: "--scope", takesValue: true, repeatable: true, valueName: "glob" },
						{ name: "--trials", takesValue: true, valueName: "N" },
						{ name: "--min-improvement", takesValue: true, valueName: "fraction" },
						{ name: "--max-wall-minutes", takesValue: true, valueName: "minutes" },
						{ name: "--max-cost-usd", takesValue: true, valueName: "usd" },
						{ name: "--allow-unpriced" },
						{ name: "--allow-noisy" },
						{ name: "--keep" },
						{ name: "--autonomy", takesValue: true, valueName: "default|yolo", values: ["default", "yolo"] },
						{ name: "--connection", takesValue: true, valueName: "id" },
						{ name: "--model", takesValue: true, valueName: "id" },
						{ name: "--goal", takesValue: true, valueName: "text" },
						{ name: "--json" },
					],
				},
			},
			positionals: [{ name: "id", required: false }],
		},
		fromArgs: researchFromArgs,
		handle(command, ctx) {
			if (command.kind !== "research") return;
			if (command.extensionArgs !== undefined) {
				invokeExtensionCommand("research", "research", command.extensionArgs, ctx);
				return;
			}
			if (ctx.openResearch) ctx.openResearch(command.request);
			else ctx.notice("error", "/research is available only in the interactive terminal");
		},
	},
	{
		name: "decisions",
		rank: 3,
		acp: false,
		description: "Show settled interview decisions and operator revisions",
		group: "Work",
		kinds: ["decisions"],
		fromArgs(parsed) {
			if (parsed.error) return { kind: "usage-error", command: "decisions", reason: parsed.error };
			return { kind: "decisions" };
		},
		handle(_command, ctx) {
			ctx.openDecisions?.();
		},
	},
	{
		name: "tasks",
		rank: 1,
		acp: {
			subcommands: ["add", "hand", "edit", "reorder", "block", "unblock", "done", "remove"],
			injectsUserTurn: true,
			injectsUserTurnExcept: ["edit", "reorder", "block", "unblock"],
			readOnlyRefuses: ["add", "hand", "edit", "reorder", "block", "unblock", "done", "remove"],
		},
		description: "Show the session task board, or manage project tasks",
		group: "Work",
		kinds: [
			"tasks",
			"tasks-add",
			"tasks-hand",
			"tasks-edit",
			"tasks-reorder",
			"tasks-block",
			"tasks-unblock",
			"tasks-done",
			"tasks-remove",
		],
		subcommandDescriptions: {
			add: "Log a project task without notifying the agent",
			hand: "Hand an operator task to the agent",
			edit: "Edit an operator task's title, note or acceptance",
			reorder: "Move an operator task in the project list",
			block: "Mark an operator task blocked with a reason",
			unblock: "Clear a blocked operator task",
			done: "Mark an operator task done",
			remove: "Remove an operator task",
		},
		args: {
			subcommands: {
				add: {
					parseFlagsInRest: true,
					completeFlagsInRest: true,
					strictFlags: true,
					flags: [
						{ name: "--note", takesValue: true, valueName: "text" },
						{ name: "--expect", takesValue: true, repeatable: true, valueName: "path" },
						{ name: "--verify", takesValue: true, repeatable: true, valueName: "checkId[:<duration>]" },
					],
					positionals: [{ name: "text", required: true, rest: true }],
				},
				hand: {
					strictFlags: true,
					flags: [{ name: "--session", takesValue: true, valueName: "id" }],
					positionals: [{ name: "id", required: true }],
				},
				edit: {
					parseFlagsInRest: true,
					completeFlagsInRest: true,
					strictFlags: true,
					flags: [
						{ name: "--title", takesValue: true, valueName: "text" },
						{ name: "--note", takesValue: true, valueName: "text" },
						{ name: "--clear-note" },
						{ name: "--expect", takesValue: true, repeatable: true, valueName: "path" },
						{ name: "--verify", takesValue: true, repeatable: true, valueName: "checkId[:<duration>]" },
						{ name: "--clear-acceptance" },
					],
					positionals: [
						{ name: "id", required: true },
						{ name: "title", required: false, rest: true },
					],
				},
				reorder: {
					strictFlags: true,
					flags: [
						{ name: "--before", takesValue: true, valueName: "uM" },
						{ name: "--after", takesValue: true, valueName: "uM" },
						{ name: "--top" },
						{ name: "--bottom" },
					],
					positionals: [{ name: "id", required: true }],
				},
				block: {
					strictFlags: true,
					positionals: [
						{ name: "id", required: true },
						{ name: "reason", required: true, rest: true },
					],
				},
				unblock: { positionals: [{ name: "id", required: true }] },
				done: { positionals: [{ name: "id", required: true }] },
				remove: { positionals: [{ name: "id", required: true }] },
			},
		},
		fromArgs: userTasksFromArgs,
		handle(command, ctx) {
			if (command.kind === "tasks") {
				ctx.openTasks?.();
				return;
			}
			if (!ctx.userTasks) {
				ctx.notice("error", "operator task inbox is not wired in this session");
				return;
			}
			try {
				runUserTaskCommand(command, ctx.userTasks, ctx);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.notice("error", message);
			}
		},
	},
];

const USER_TASK_ID = /^u[1-9]\d*$/u;

function parseArenaContender(value: string): ArenaContenderSpec | null {
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) return null;
	return { connection: value.slice(0, slash), model: value.slice(slash + 1) };
}

function arenaFromArgs(parsed: ParsedArgs): SlashCommand {
	if (parsed.error) return usageError("arena", parsed.error, parsed.subcommand);
	const sub = parsed.subcommand;
	if (sub === undefined) {
		if (parsed.positionals.length > 0) return usageError("arena", `Unexpected argument: ${parsed.positionals[0]}`);
		return { kind: "arena", request: { mode: "home" } };
	}
	if (sub === "new") return { kind: "arena", request: { mode: "new" } };
	if (sub === "list" || sub === "standings") {
		const suite = parsed.flagValues.get("--suite")?.[0];
		return { kind: "arena", request: { mode: sub, ...(suite !== undefined ? { suite } : {}) } };
	}
	if (sub === "show") {
		const matchId = parsed.positionals[0] ?? "";
		if (!isArenaMatchId(matchId)) return usageError("arena", `'${matchId}' is not an arena match id`, "show");
		return { kind: "arena", request: { mode: "show", matchId } };
	}
	if (sub === "vote") {
		const matchId = parsed.positionals[0] ?? "";
		const choice = parsed.positionals[1] ?? "";
		if (!isArenaMatchId(matchId)) return usageError("arena", `'${matchId}' is not an arena match id`, "vote");
		if (!isArenaChoice(choice)) {
			return usageError("arena", "choice must be A, B, C, D, tie, or both-bad", "vote");
		}
		const note = parsed.flagValues.get("--note")?.[0];
		const replace = parsed.flags.has("--replace");
		return {
			kind: "arena",
			request: {
				mode: "vote",
				matchId,
				choice,
				...(note !== undefined ? { note } : {}),
				...(replace ? { replace: true } : {}),
			},
		};
	}
	if (sub !== "run") return usageError("arena", `Unknown subcommand: ${sub}`);
	const rawContenders = parsed.flagValues.get("--contender") ?? [];
	const contenders: ArenaContenderSpec[] = [];
	for (const raw of rawContenders) {
		const spec = parseArenaContender(raw);
		if (spec === null) return usageError("arena", `--contender takes <connection>/<model>, got '${raw}'`, "run");
		contenders.push(spec);
	}
	if (contenders.length < ARENA_MIN_CONTENDERS || contenders.length > ARENA_MAX_CONTENDERS) {
		return usageError(
			"arena",
			`--contender must be given ${ARENA_MIN_CONTENDERS} to ${ARENA_MAX_CONTENDERS} times (got ${contenders.length})`,
			"run",
		);
	}
	const prompt = (parsed.rest ?? parsed.positionals[0] ?? "").trim();
	if (prompt.length === 0) return usageError("arena", "arena run requires a prompt", "run");
	const autonomyRaw = parsed.flagValues.get("--autonomy")?.[0];
	if (autonomyRaw !== undefined && autonomyRaw !== "default" && autonomyRaw !== "yolo") {
		return usageError("arena", "--autonomy takes default or yolo", "run");
	}
	const timeoutRaw = parsed.flagValues.get("--timeout")?.[0];
	const timeoutSeconds = timeoutRaw === undefined ? undefined : Number(timeoutRaw);
	if (
		timeoutSeconds !== undefined &&
		(!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 86_400)
	) {
		return usageError("arena", "--timeout must be a whole number from 1 to 86400", "run");
	}
	const costRaw = parsed.flagValues.get("--max-cost-usd")?.[0];
	const maxCostUsd = costRaw === undefined ? undefined : Number(costRaw);
	if (maxCostUsd !== undefined && (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0 || maxCostUsd > 1000)) {
		return usageError("arena", "--max-cost-usd must be a positive number up to 1000", "run");
	}
	const suite = parsed.flagValues.get("--suite")?.[0];
	const check = parsed.flagValues.get("--check")?.[0];
	const request: ArenaOpenRequest = {
		mode: "run",
		contenders,
		prompt,
		...(suite !== undefined ? { suite } : {}),
		...(check !== undefined ? { check } : {}),
		...(parsed.flags.has("--read-only") ? { readOnly: true } : {}),
		...(autonomyRaw !== undefined ? { autonomy: autonomyRaw as ArenaAutonomy } : {}),
		...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
		...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
	};
	return { kind: "arena", request };
}

function parseCampaignContender(raw: string): CampaignRosterEntry | null {
	const trimmed = raw.trim();
	const at = trimmed.lastIndexOf("@");
	let base = trimmed;
	let thinking: string | null = null;
	if (at > 0 && at < trimmed.length - 1) {
		const candidateThinking = trimmed.slice(at + 1);
		if ((CAMPAIGN_THINKING_LEVELS as ReadonlyArray<string>).includes(candidateThinking)) {
			thinking = candidateThinking;
			base = trimmed.slice(0, at);
		}
	}
	const slash = base.indexOf("/");
	if (slash <= 0 || slash === base.length - 1) return null;
	const connection = base.slice(0, slash);
	const model = base.slice(slash + 1);
	const label = `${connection}/${model}${thinking === null ? "" : `@${thinking}`}`;
	return { connection, model, thinking, label };
}

function campaignFromArgs(parsed: ParsedArgs): SlashCommand {
	if (parsed.error) return usageError("campaign", parsed.error, parsed.subcommand);
	const sub = parsed.subcommand;
	if (sub === undefined) {
		const dir = parsed.positionals[0]?.trim();
		if (dir) return { kind: "campaign", request: { mode: "show", dir } };
		return { kind: "campaign", request: { mode: "home" } };
	}
	if (sub === "list") return { kind: "campaign", request: { mode: "list" } };
	if (sub === "new") {
		const prompt = (parsed.rest ?? parsed.positionals[0] ?? "").trim();
		return { kind: "campaign", request: { mode: "new", ...(prompt.length > 0 ? { prompt } : {}) } };
	}
	if (sub === "show") {
		const dir = parsed.positionals[0]?.trim() ?? "";
		if (dir.length === 0) return usageError("campaign", "show requires a campaign output directory", "show");
		return { kind: "campaign", request: { mode: "show", dir } };
	}
	if (sub !== "run") return usageError("campaign", `Unknown subcommand: ${sub}`);

	const contenders: CampaignRosterEntry[] = [];
	for (const raw of parsed.flagValues.get("--contender") ?? []) {
		const entry = parseCampaignContender(raw);
		if (entry === null) {
			return usageError("campaign", `--contender takes <connection>/<model>[@<thinking>], got '${raw}'`, "run");
		}
		contenders.push(entry);
	}
	const rosterFile = parsed.flagValues.get("--roster")?.[0];
	const prompt = (parsed.rest ?? parsed.positionals[0] ?? "").trim();
	if (prompt.length === 0) return usageError("campaign", "campaign run requires a prompt", "run");

	const repeatRaw = parsed.flagValues.get("--repeat")?.[0];
	const repeat = repeatRaw === undefined ? undefined : Number(repeatRaw);
	if (repeat !== undefined && (!Number.isInteger(repeat) || repeat <= 0 || repeat > CAMPAIGN_MAX_REPEAT)) {
		return usageError("campaign", `--repeat must be a whole number from 1 to ${CAMPAIGN_MAX_REPEAT}`, "run");
	}
	const timeoutRaw = parsed.flagValues.get("--timeout")?.[0];
	const timeoutSeconds = timeoutRaw === undefined ? undefined : Number(timeoutRaw);
	if (
		timeoutSeconds !== undefined &&
		(!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 86_400)
	) {
		return usageError("campaign", "--timeout must be a whole number from 1 to 86400", "run");
	}
	const autonomyRaw = parsed.flagValues.get("--autonomy")?.[0];
	if (autonomyRaw !== undefined && autonomyRaw !== "default" && autonomyRaw !== "yolo") {
		return usageError("campaign", "--autonomy takes default or yolo", "run");
	}
	const arm = parsed.flagValues.get("--arm")?.[0];
	if (arm !== undefined && !isValidCampaignLabel(arm)) {
		return usageError("campaign", `--arm '${arm}' is not a valid campaign label`, "run");
	}
	const preset = parsed.flagValues.get("--preset")?.[0]?.trim();
	if (
		preset !== undefined &&
		(preset.length === 0 ||
			!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/u.test(preset) ||
			preset === "use" ||
			preset === "__proto__" ||
			preset === "constructor" ||
			preset === "prototype")
	) {
		return usageError("campaign", `--preset '${preset}' is not a valid preset name`, "run");
	}
	const probeRaw = parsed.flagValues.get("--probe")?.[0];
	let probe: CampaignProbe | undefined;
	if (probeRaw !== undefined) {
		const colon = probeRaw.indexOf(":");
		if (colon <= 0 || colon === probeRaw.length - 1) {
			return usageError("campaign", `--probe takes <extension>:<command>, got '${probeRaw}'`, "run");
		}
		probe = { extension: probeRaw.slice(0, colon), command: probeRaw.slice(colon + 1) };
	}
	const fixture = parsed.flagValues.get("--fixture")?.[0];
	const answersFile = parsed.flagValues.get("--answers")?.[0];
	const grader = parsed.flagValues.get("--grader")?.[0];
	const out = parsed.flagValues.get("--out")?.[0];
	const request: CampaignOpenRequest = {
		mode: "run",
		prompt,
		contenders,
		...(fixture !== undefined ? { fixture } : {}),
		...(rosterFile !== undefined ? { rosterFile } : {}),
		...(answersFile !== undefined ? { answersFile } : {}),
		...(grader !== undefined ? { grader } : {}),
		...(out !== undefined ? { out } : {}),
		...(repeat !== undefined ? { repeat } : {}),
		...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
		...(autonomyRaw !== undefined ? { autonomy: autonomyRaw as CampaignAutonomy } : {}),
		...(probe !== undefined ? { probe } : {}),
		...(arm !== undefined ? { arm } : {}),
		...(preset !== undefined ? { preset } : {}),
	};
	return { kind: "campaign", request };
}

function researchFromArgs(parsed: ParsedArgs, trimmed: string): SlashCommand {
	if (parsed.error) return usageError("research", parsed.error, parsed.subcommand);
	const rawArgs = trimmed.slice("/research".length).trim();
	const sub = parsed.subcommand;
	if (sub === undefined) {
		const id = parsed.positionals[0]?.trim();
		if (id) {
			if (!isResearchCampaignId(id)) return usageError("research", `'${id}' is not a research campaign id`);
			return { kind: "research", request: { mode: "show", id } };
		}
		return { kind: "research", request: { mode: "home" } };
	}
	if (sub === "status") {
		const id = parsed.positionals[0]?.trim();
		if (id !== undefined && id.length > 0 && !isResearchCampaignId(id)) {
			return usageError("research", `'${id}' is not a research campaign id`, sub);
		}
		return { kind: "research", extensionArgs: rawArgs };
	}
	if (sub === "list") {
		if (parsed.flags.has("--json")) return { kind: "research", extensionArgs: rawArgs };
		return { kind: "research", request: { mode: "list" } };
	}
	if (sub === "new") return { kind: "research", request: { mode: "new" } };
	if (sub === "show" || sub === "report" || sub === "resume") {
		const id = parsed.positionals[0]?.trim() ?? "";
		if (!isResearchCampaignId(id)) return usageError("research", `'${id}' is not a research campaign id`, sub);
		if (parsed.flags.has("--json") && (sub === "report" || sub === "resume")) {
			return { kind: "research", extensionArgs: rawArgs };
		}
		if (sub === "resume") return { kind: "research", request: { mode: "resume", id } };
		return { kind: "research", request: { mode: "show", id, ...(sub === "report" ? { regrade: true } : {}) } };
	}
	if (sub !== "start") return usageError("research", `Unknown subcommand: ${sub}`);
	if (parsed.flags.has("--json")) return { kind: "research", extensionArgs: rawArgs };

	const check = parsed.flagValues.get("--check")?.[0]?.trim() ?? "";
	const metric = parsed.flagValues.get("--metric")?.[0]?.trim() ?? "";
	const direction = parsed.flagValues.get("--direction")?.[0]?.trim() ?? "";
	const maxIterRaw = parsed.flagValues.get("--max-iterations")?.[0];
	const maxIterations = maxIterRaw === undefined ? Number.NaN : Number(maxIterRaw);
	if (!check) return usageError("research", "research start requires --check <id>", "start");
	if (!metric) return usageError("research", "research start requires --metric <key>", "start");
	if (direction !== "min" && direction !== "max") {
		return usageError("research", "--direction must be min or max", "start");
	}
	if (!Number.isInteger(maxIterations) || maxIterations <= 0) {
		return usageError("research", "--max-iterations must be a positive whole number", "start");
	}
	const trialsRaw = parsed.flagValues.get("--trials")?.[0];
	const trials = trialsRaw === undefined ? undefined : Number(trialsRaw);
	if (trials !== undefined && (!Number.isInteger(trials) || trials < 2)) {
		return usageError("research", "--trials must be an integer of at least 2", "start");
	}
	const minImpRaw = parsed.flagValues.get("--min-improvement")?.[0];
	const minImprovement = minImpRaw === undefined ? undefined : Number(minImpRaw);
	if (
		minImprovement !== undefined &&
		(!Number.isFinite(minImprovement) || minImprovement <= 0 || (direction === "min" && minImprovement >= 1))
	) {
		return usageError(
			"research",
			direction === "min"
				? "--min-improvement must be a positive fraction less than 1 for min"
				: "--min-improvement must be a positive number",
			"start",
		);
	}
	const wallRaw = parsed.flagValues.get("--max-wall-minutes")?.[0];
	const maxWallMinutes = wallRaw === undefined ? undefined : Number(wallRaw);
	if (maxWallMinutes !== undefined && (!Number.isFinite(maxWallMinutes) || maxWallMinutes <= 0)) {
		return usageError("research", "--max-wall-minutes must be a positive number", "start");
	}
	const costRaw = parsed.flagValues.get("--max-cost-usd")?.[0];
	const maxCostUsd = costRaw === undefined ? undefined : Number(costRaw);
	if (maxCostUsd !== undefined && (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0)) {
		return usageError("research", "--max-cost-usd must be a positive number", "start");
	}
	const autonomyRaw = parsed.flagValues.get("--autonomy")?.[0];
	if (autonomyRaw !== undefined && autonomyRaw !== "default" && autonomyRaw !== "yolo") {
		return usageError("research", "--autonomy takes default or yolo", "start");
	}
	const connection = parsed.flagValues.get("--connection")?.[0];
	const model = parsed.flagValues.get("--model")?.[0];
	if ((connection !== undefined) !== (model !== undefined)) {
		return usageError("research", "pass both --connection and --model or neither", "start");
	}
	const goal = parsed.flagValues.get("--goal")?.[0];
	const startReq: ResearchStartRequest = {
		check,
		metric,
		direction: direction as ResearchDirection,
		maxIterations,
		gates: [...(parsed.flagValues.get("--gate") ?? [])],
		scope: [...(parsed.flagValues.get("--scope") ?? [])],
		...(trials !== undefined ? { trials } : {}),
		...(minImprovement !== undefined ? { minImprovement } : {}),
		...(maxWallMinutes !== undefined ? { maxWallMinutes } : {}),
		...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
		...(parsed.flags.has("--allow-unpriced") ? { allowUnpriced: true } : {}),
		...(parsed.flags.has("--allow-noisy") ? { allowNoisy: true } : {}),
		...(parsed.flags.has("--keep") ? { keep: true } : {}),
		...(autonomyRaw !== undefined ? { autonomy: autonomyRaw as ResearchAutonomy } : {}),
		...(connection !== undefined && model !== undefined ? { connection, model } : {}),
		...(goal !== undefined ? { goal } : {}),
	};
	const request: ResearchOpenRequest = { mode: "start", request: startReq };
	return { kind: "research", request };
}

type UserTaskCommands = NonNullable<SlashCommandContext["userTasks"]>;

function tasksUsage(reason: string, subcommand?: string): SlashCommand {
	return usageError("tasks", reason, subcommand);
}

/** `/tasks edit`: the same conflicts and required change as `pancode tasks edit`. */
function editFromArgs(parsed: ParsedArgs, id: string): SlashCommand {
	const text = parsed.positionals[1];
	const title = parsed.flagValues.get("--title")?.[0];
	const note = parsed.flagValues.get("--note")?.[0];
	const clearNote = parsed.flags.has("--clear-note");
	const expectedOutputs = parsed.flagValues.get("--expect");
	const verification = parsed.flagValues.get("--verify");
	const clearAcceptance = parsed.flags.has("--clear-acceptance");
	if (text !== undefined && title !== undefined) {
		return tasksUsage("give the new title as text or with --title, not both", "edit");
	}
	if (note !== undefined && clearNote) return tasksUsage("--note and --clear-note are exclusive", "edit");
	if ((expectedOutputs !== undefined || verification !== undefined) && clearAcceptance) {
		return tasksUsage("--expect and --verify are exclusive with --clear-acceptance", "edit");
	}
	const newTitle = text ?? title;
	if (
		newTitle === undefined &&
		note === undefined &&
		!clearNote &&
		expectedOutputs === undefined &&
		verification === undefined &&
		!clearAcceptance
	) {
		return tasksUsage(
			"tasks edit requires a change: --title, --note, --clear-note, --expect, --verify or --clear-acceptance",
			"edit",
		);
	}
	return {
		kind: "tasks-edit",
		id,
		...(newTitle !== undefined ? { title: newTitle } : {}),
		...(note !== undefined ? { note } : {}),
		...(clearNote ? { clearNote: true as const } : {}),
		...(expectedOutputs !== undefined ? { expectedOutputs } : {}),
		...(verification !== undefined ? { verification } : {}),
		...(clearAcceptance ? { clearAcceptance: true as const } : {}),
	};
}

/** `/tasks reorder`: exactly one of --before, --after, --top or --bottom. */
function reorderFromArgs(parsed: ParsedArgs, id: string): SlashCommand {
	const before = parsed.flagValues.get("--before")?.[0];
	const after = parsed.flagValues.get("--after")?.[0];
	const placements: UserTaskPlacement[] = [
		...(before !== undefined ? [{ before }] : []),
		...(after !== undefined ? [{ after }] : []),
		...(parsed.flags.has("--top") ? [{ position: "top" as const }] : []),
		...(parsed.flags.has("--bottom") ? [{ position: "bottom" as const }] : []),
	];
	const [placement] = placements;
	if (placements.length > 1) return tasksUsage("choose one of --before, --after, --top or --bottom", "reorder");
	if (!placement) return tasksUsage("tasks reorder requires --before <uM>, --after <uM>, --top or --bottom", "reorder");
	const anchor = before ?? after;
	if (anchor !== undefined && !USER_TASK_ID.test(anchor)) {
		return tasksUsage(
			`${before !== undefined ? "--before" : "--after"} requires a task id (uN), not ${anchor}`,
			"reorder",
		);
	}
	return { kind: "tasks-reorder", id, placement };
}

function userTasksFromArgs(parsed: ParsedArgs): SlashCommand {
	if (parsed.error) return { kind: "usage-error", command: "tasks", reason: parsed.error };
	const subcommand = parsed.subcommand;
	if (subcommand === "add") {
		if (!parsed.rest) return { kind: "usage-error", command: "tasks", reason: "add requires task text" };
		const note = parsed.flagValues.get("--note")?.[0];
		return {
			kind: "tasks-add",
			text: parsed.rest,
			...(note !== undefined ? { note } : {}),
			...(parsed.flagValues.has("--expect") ? { expectedOutputs: parsed.flagValues.get("--expect") ?? [] } : {}),
			...(parsed.flagValues.has("--verify") ? { verification: parsed.flagValues.get("--verify") ?? [] } : {}),
		};
	}
	if (
		subcommand === undefined ||
		!["hand", "edit", "reorder", "block", "unblock", "done", "remove"].includes(subcommand)
	) {
		return { kind: "tasks" };
	}
	const id = parsed.positionals[0];
	if (!id || !USER_TASK_ID.test(id)) {
		return { kind: "usage-error", command: "tasks", reason: `${subcommand} requires a uN id` };
	}
	if (subcommand === "edit") return editFromArgs(parsed, id);
	if (subcommand === "reorder") return reorderFromArgs(parsed, id);
	if (subcommand === "block") {
		const reason = parsed.positionals[1]?.trim() ?? "";
		if (reason.length === 0) return tasksUsage("block requires a reason", "block");
		return { kind: "tasks-block", id, reason };
	}
	if (subcommand === "unblock") return { kind: "tasks-unblock", id };
	if (subcommand === "done") return { kind: "tasks-done", id };
	if (subcommand === "remove") return { kind: "tasks-remove", id };
	const session = parsed.flagValues.get("--session")?.[0]?.trim();
	if (session !== undefined && (session.length === 0 || /\s/u.test(session))) {
		return tasksUsage("--session requires a session id without whitespace", "hand");
	}
	return { kind: "tasks-hand", id, ...(session !== undefined ? { sessionId: session } : {}) };
}

function placementWords(placement: UserTaskPlacement): string {
	if ("before" in placement) return `before ${placement.before}`;
	if ("after" in placement) return `after ${placement.after}`;
	return `to ${placement.position}`;
}

function editPatch(command: Extract<SlashCommand, { kind: "tasks-edit" }>): UserTaskEdit {
	const acceptance = command.clearAcceptance
		? null
		: acceptanceFromTaskFlags(process.cwd(), command.expectedOutputs ?? [], command.verification ?? []);
	return {
		...(command.title !== undefined ? { title: command.title } : {}),
		...(command.note !== undefined ? { note: command.note } : command.clearNote ? { note: null } : {}),
		...(acceptance !== undefined ? { acceptance } : {}),
	};
}

function runUserTaskCommand(command: SlashCommand, tasks: UserTaskCommands, ctx: SlashCommandContext): void {
	if (command.kind === "tasks-add") {
		const acceptance = acceptanceFromTaskFlags(process.cwd(), command.expectedOutputs ?? [], command.verification ?? []);
		const task = tasks.add(command.text, {
			...(command.note !== undefined ? { note: command.note } : {}),
			...(acceptance !== undefined ? { acceptance } : {}),
		});
		ctx.notice("success", `logged operator task ${task.id}: ${task.title}`);
	} else if (command.kind === "tasks-hand") {
		const current = tasks.currentSessionId();
		const task = tasks.hand(command.id, command.sessionId);
		// A hand to another session is delivered by that session's terminal, not as a turn here.
		if (command.sessionId !== undefined && command.sessionId !== current) {
			ctx.notice(
				"success",
				`handed operator task ${task.id} to session ${command.sessionId}; that session's terminal delivers it`,
			);
			return;
		}
		ctx.submitChat(formatUserTaskHandoff(task));
	} else if (command.kind === "tasks-edit") {
		const task = tasks.edit(command.id, editPatch(command));
		ctx.notice("success", `edited operator task ${task.id}`);
	} else if (command.kind === "tasks-reorder") {
		tasks.reorder(command.id, command.placement);
		ctx.notice("success", `moved ${command.id} ${placementWords(command.placement)}`);
	} else if (command.kind === "tasks-block") {
		const task = tasks.block(command.id, command.reason);
		ctx.notice("success", `blocked operator task ${task.id}: ${task.blockedReason}`);
	} else if (command.kind === "tasks-unblock") {
		const task = tasks.unblock(command.id);
		ctx.notice("success", `unblocked operator task ${task.id} (${task.status})`);
	} else if (command.kind === "tasks-done") {
		const task = tasks.done(command.id);
		ctx.notice("success", `marked operator task ${task.id} done`);
	} else if (command.kind === "tasks-remove") {
		const task = tasks.drop(command.id);
		ctx.notice("success", `dropped operator task ${task.id}`);
	}
}
