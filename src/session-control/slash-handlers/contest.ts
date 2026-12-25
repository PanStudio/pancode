// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `/arena` and `/climb`: the grammar `pancode arena` and `pancode climb` read too (`parseSlashArgv`), and a contest that
 * runs beside the chat. What a contest says is `src/cli/contest.ts`; the shell's side is `src/cli/contest-command.ts`.
 */
import type { ContestRequest } from "../../cli/contest.js";
import { didYouMean } from "../../cli/lib/did-you-mean.js";
import { readSettings } from "../../core/config.js";
import { parseDuration } from "../../core/duration.js";
import { parseRouteTarget } from "../../core/routes.js";
import { sandboxIsolation } from "../../core/sandbox/availability.js";
import { getTerminationCoordinator, writeShutdownNotice } from "../../core/termination.js";
import type { BuiltinSlashCommand, SlashCommand, SlashCommandContext } from "../slash-command-types.js";
import type { CommandArgsSpec, CommandFlagSpec, ParsedArgs } from "../slash-spec.js";
import { standingLimits } from "./run.js";
import { usageError } from "./usage-error.js";

type ContestForm = ContestRequest["form"];
type ContestLimits = Pick<Extract<ContestRequest, { act: "start" }>, "maxTimeMs" | "maxCostUsd">;

const LIMIT_FLAGS: ReadonlyArray<CommandFlagSpec> = [
	{ name: "--max-time", takesValue: true, valueName: "30m" },
	{ name: "--max-cost-usd", takesValue: true, valueName: "amount" },
];
const JSON_FLAG: CommandFlagSpec = { name: "--json" };
const ID = { name: "id", required: true };
/** The most coders a round may have, one letter each. */
const LETTERS = "ABCD";
/** Every resample of the pairs is taken, and past seven pairs there are too many (`pairedGain`). */
const MAX_TRIALS = 7;

function contestArgs(
	own: ReadonlyArray<CommandFlagSpec>,
	acts: Record<string, CommandArgsSpec>,
	resumeFlags: ReadonlyArray<CommandFlagSpec> = [],
): CommandArgsSpec {
	return {
		strictFlags: true,
		parseFlagsInRest: true,
		completeFlagsInRest: true,
		flags: [
			{ name: "--coder", takesValue: true, repeatable: true, valueName: "connection/model" },
			{ name: "--rounds", takesValue: true, valueName: "n" },
			...own,
			{ name: "--check", takesValue: true, valueName: "id" },
			{ name: "--metric", takesValue: true, valueName: "key" },
			{ name: "--direction", takesValue: true, values: ["min", "max"] },
			{ name: "--gate", takesValue: true, repeatable: true, valueName: "id" },
			...LIMIT_FLAGS,
			JSON_FLAG,
		],
		positionals: [{ name: "task", required: false, rest: true }],
		subcommands: {
			...acts,
			list: { strictFlags: true, flags: [JSON_FLAG] },
			show: { strictFlags: true, flags: [JSON_FLAG], positionals: [ID] },
			resume: { strictFlags: true, flags: [...resumeFlags, ...LIMIT_FLAGS, JSON_FLAG], positionals: [ID] },
			cancel: { strictFlags: true, flags: [JSON_FLAG], positionals: [ID] },
		},
	};
}

/** The grammar's own refusal, ending in what to type instead. */
function withFix(reason: string, flags: ReadonlyArray<CommandFlagSpec>): string {
	const unknown = /^Unknown flag: (\S+)/u.exec(reason)?.[1];
	if (unknown !== undefined) {
		const names = flags.map((flag) => flag.name);
		return `unknown flag ${unknown}${didYouMean(unknown, names) || `; use ${names.join(", ")}`}`;
	}
	const [, name, value] = /^Invalid value for (\S+): (.*)$/su.exec(reason) ?? [];
	const values = flags.find((flag) => flag.name === name)?.values;
	return values === undefined ? reason : `${name} takes ${values.join(" or ")}, not ${value}`;
}

function contestRequest(form: ContestForm, parsed: ParsedArgs, args: CommandArgsSpec): ContestRequest {
	const flags = (parsed.subcommand === undefined ? args : args.subcommands?.[parsed.subcommand])?.flags ?? [];
	if (parsed.error !== undefined) throw new Error(withFix(parsed.error, flags));
	const value = (flag: string): string | undefined => parsed.flagValues.get(flag)?.[0];
	const count = (flag: string, min: number, max: number): number | undefined => {
		const raw = value(flag);
		if (raw === undefined) return undefined;
		const number = Number(raw);
		if (Number.isInteger(number) && number >= min && number <= max) return number;
		throw new Error(`${flag} takes a whole number from ${min} to ${max}, not ${raw}`);
	};
	const limits = (): ContestLimits => {
		const time = value("--max-time");
		const cost = value("--max-cost-usd");
		const parsedTime = time === undefined ? undefined : parseDuration(time, { bareUnit: "m" });
		if (parsedTime?.ok === false) throw new Error(`--max-time takes a time such as 30m or 2h, not ${time}`);
		if (cost !== undefined && !(Number.isFinite(Number(cost)) && Number(cost) > 0))
			throw new Error(`--max-cost-usd takes dollars above 0, such as 2.50, not ${cost}`);
		return {
			...(parsedTime !== undefined ? { maxTimeMs: parsedTime.ms } : {}),
			...(cost !== undefined ? { maxCostUsd: Number(cost) } : {}),
		};
	};
	const base = { form, json: parsed.flags.has("--json") };
	const [id = "", choice = ""] = parsed.positionals;
	switch (parsed.subcommand) {
		case "list":
		case "standings":
			return { ...base, act: parsed.subcommand };
		case "show":
		case "cancel":
			return { ...base, act: parsed.subcommand, id };
		case "resume": {
			const hint = value("--hint")?.trim();
			return { ...base, act: "resume", id, ...limits(), ...(hint !== undefined ? { hint } : {}) };
		}
		case "vote": {
			const round = count("--round", 1, 100);
			const letter = choice.length === 1 ? LETTERS.indexOf(choice.toUpperCase()) : -1;
			if (letter < 0 && choice !== "tie" && choice !== "none")
				throw new Error(`vote A, B, C, D, tie or none, not ${choice}`);
			return {
				...base,
				act: "vote",
				id,
				...(round !== undefined ? { round } : {}),
				candidate: letter < 0 ? null : letter + 1,
				tie: choice === "tie",
			};
		}
	}
	// A session line keeps its quotes; a shell has already taken them off.
	const task = (parsed.rest ?? "").replace(/^(["'])([^"']*)\1$/su, "$2").trim();
	if (task.length === 0) {
		if (parsed.flags.size > 0 && !(parsed.flags.size === 1 && base.json))
			throw new Error(`say what to build: ${form} "<task>" ...`);
		return { ...base, act: "list" };
	}
	const routes = parsed.flagValues.get("--coder") ?? [];
	for (const route of routes) {
		const target = parseRouteTarget(route);
		if (target === null || target.model === null)
			throw new Error(`--coder takes <connection>/<model>, not ${route}; pancode models lists them`);
	}
	const [check, metric, direction] = [value("--check"), value("--metric"), value("--direction")];
	const score =
		check !== undefined && metric !== undefined && direction !== undefined
			? { check, metric, direction: direction as "min" | "max" }
			: undefined;
	const wantsScore = check !== undefined || metric !== undefined || direction !== undefined;
	const pick = value("--pick") ?? (wantsScore ? "check" : value("--without") !== undefined ? "none" : "vote");
	const without = value("--without");
	const rounds = count("--rounds", 1, without === undefined ? 100 : 20);
	const minGain = value("--min-gain");
	const gain = minGain === undefined ? undefined : Number(/^(\d+(?:\.\d+)?)%$/u.exec(minGain)?.[1]) / 100;
	if (form === "climb" || pick === "check") {
		if (score === undefined)
			throw new Error("name the number to go by with all of --check <id>, --metric <key> and --direction min|max");
	} else if (wantsScore) throw new Error("--check, --metric and --direction need --pick check");
	if (form === "climb" && rounds === undefined) throw new Error("say how many rounds to try with --rounds <n>");
	if (gain !== undefined && !(gain > 0)) throw new Error(`--min-gain takes a percentage such as 5%, not ${minGain}`);
	if (without !== undefined && pick !== "none")
		throw new Error("--without compares how often each coder passes and picks no winner");
	if (pick === "none" && !parsed.flagValues.has("--gate"))
		throw new Error(
			`${without === undefined ? "--pick none" : "--without"} needs a --gate <id>: the check that decides whether a coder passed`,
		);
	if (without !== undefined) {
		if (routes.length > 1)
			throw new Error(`--without runs one coder with it and without it; got ${routes.length} --coder`);
	} else if (form === "climb" ? routes.length > LETTERS.length : routes.length < 2 || routes.length > LETTERS.length)
		throw new Error(
			`${form === "climb" ? "a climb takes at most" : "an arena needs 2 to"} ${LETTERS.length} coders, each as --coder <connection>/<model>; got ${routes.length}`,
		);
	if (form === "arena" && new Set(routes).size < routes.length)
		throw new Error("an arena compares different coders; name each --coder once");
	const gates = [...new Set(parsed.flagValues.get("--gate") ?? [])];
	if (gates.length > 8) throw new Error(`at most 8 --gate checks; got ${gates.length}`);
	const holdout = value("--holdout");
	if (holdout !== undefined && (holdout === check || gates.includes(holdout)))
		throw new Error(`--holdout takes a check the climb does not already run, and ${holdout} is its --check or a --gate`);
	const trials = count("--trials", 3, MAX_TRIALS);
	return {
		...base,
		act: "start",
		settings: {
			form,
			task,
			agent: "coder",
			routes,
			pick: form === "climb" || pick === "check" ? "score" : (pick as "vote" | "judge" | "none"),
			gates,
			...(score !== undefined ? { score } : {}),
			...(holdout !== undefined ? { holdout } : {}),
			writes: [],
			rounds: rounds ?? (without === undefined ? 1 : 8),
			...(trials !== undefined ? { trials } : {}),
			...(gain !== undefined ? { minGain: gain } : {}),
			...(without !== undefined ? { without: { unit: without } } : {}),
		},
		...limits(),
	};
}

/** Time a contest gets to record its stop and clear its worktrees once its workers are gone. */
const STOP_ALLOWANCE_MS = 15_000;

/** Play a contest beside the chat. Leaving the session stops it cleanly and says how to go on with it. */
async function playInSession(
	request: Extract<ContestRequest, { act: "start" | "resume" }>,
	ctx: SlashCommandContext,
): Promise<void> {
	const [{ contestText, playContest }, { createDispatchRunEventRegistry }] = await Promise.all([
		import("../../cli/contest.js"),
		import("../../tools/dispatch-run-events.js"),
	]);
	const stop = new AbortController();
	const unsubscribe = ctx.bus.subscribe("shutdown.requested", () => stop.abort());
	let open = true;
	const played = playContest(request, {
		deps: {
			dispatch: ctx.dispatch,
			bus: ctx.bus,
			runEvents: createDispatchRunEventRegistry({ journal: null }),
			getAgentSpecs: () => ctx.listAgents?.() ?? [],
			...(ctx.getAgentRoleFacts !== undefined ? { getAgentRoleFacts: ctx.getAgentRoleFacts } : {}),
			...(ctx.getAutonomy !== undefined ? { getAutonomy: ctx.getAutonomy } : {}),
			getSandboxIsolation: () => sandboxIsolation(readSettings().safety.sandbox),
		},
		...standingLimits(ctx),
		stop,
		words: `/${request.form}`,
		on: (event) => {
			ctx.notice(event.type === "warning" ? "warn" : "info", event.text);
			ctx.render?.();
		},
	}).finally(() => {
		open = false;
		unsubscribe();
	});
	getTerminationCoordinator().onDrain(
		async () => {
			if (!open) return;
			const view = await played.catch(() => null);
			if (view?.stop?.reason === "canceled")
				writeShutdownNotice(`${view.id} stopped; go on with: pancode ${request.form} resume ${view.id}`);
		},
		{ timeoutMs: (ctx.dispatch.drainAllowanceMs?.() ?? 0) + STOP_ALLOWANCE_MS },
	);
	const view = await played;
	const good = view.stop?.reason === "finished" || view.stop?.reason === "canceled";
	ctx.notice(good ? "info" : "warn", contestText(view, `/${request.form}`));
}

function contestCommand(
	form: ContestForm,
	about: Pick<BuiltinSlashCommand, "description" | "kinds"> & { acts: Record<string, string> },
	args: CommandArgsSpec,
): BuiltinSlashCommand {
	return {
		name: form,
		rank: 2,
		acp: false,
		group: "Work",
		description: about.description,
		kinds: about.kinds,
		subcommandDescriptions: {
			...about.acts,
			list: `List this repository's ${form}s`,
			show: "Show its rounds, what was kept and where the result is",
			resume: "Go on with one that stopped early",
			cancel: "Stop a running one; it can be resumed",
		},
		args,
		fromArgs(parsed, trimmed): SlashCommand {
			try {
				return { kind: "contest", request: contestRequest(form, parsed, args), source: trimmed };
			} catch (error) {
				return usageError(form, error instanceof Error ? error.message : String(error), parsed.subcommand);
			}
		},
		handle(command, ctx) {
			if (command.kind !== "contest") return;
			const { request } = command;
			// One handler serves both commands, so the form is the request's.
			if (command.source === `/${request.form}` && ctx.openContests !== undefined) {
				ctx.openContests(request.form, (resumed) => playInSession(resumed, ctx));
				return;
			}
			void (async () => {
				if (request.act === "start" || request.act === "resume") {
					ctx.echoOperatorCommand?.(command.source);
					await playInSession(request, ctx);
				} else {
					const { answerContest } = await import("../../cli/contest.js");
					ctx.notice("info", (await answerContest(request, `/${request.form}`)).text);
				}
			})()
				.catch((error: unknown) =>
					ctx.notice("error", `${request.form}: ${error instanceof Error ? error.message : String(error)}`),
				)
				.finally(() => ctx.render?.());
		},
	};
}

export const CONTEST_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	contestCommand(
		"arena",
		{
			description: "Give 2 to 4 models one task, vote blind on what each built, and keep the best on a branch",
			kinds: ["contest"],
			acts: {
				vote: "Pick a round's winner before you know who built what",
				standings: "Rank the coders by the rounds they won here",
			},
		},
		contestArgs(
			[
				{ name: "--pick", takesValue: true, values: ["vote", "judge", "check", "none"] },
				{ name: "--without", takesValue: true, valueName: "file#section" },
			],
			{
				vote: {
					strictFlags: true,
					flags: [{ name: "--round", takesValue: true, valueName: "n" }, JSON_FLAG],
					positionals: [ID, { name: "choice", required: true, values: [...LETTERS, "tie", "none"] }],
				},
				standings: { strictFlags: true, flags: [JSON_FLAG] },
			},
		),
	),
	contestCommand(
		"climb",
		{ description: "Improve one measured number round by round, keeping only real gains", kinds: [], acts: {} },
		contestArgs(
			[
				{ name: "--trials", takesValue: true, valueName: "5" },
				{ name: "--min-gain", takesValue: true, valueName: "5%" },
				{ name: "--holdout", takesValue: true, valueName: "id" },
			],
			{},
			[{ name: "--hint", takesValue: true, valueName: "text" }],
		),
	),
];
