#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The process table is the only place an integrator can identify a running PanCode
// without sniffing script paths, and the bin name never reaches it because
// the entry is a node script. Set it before anything can fail so `--version` and
// a crashed boot are both legible to `ps`, `pgrep -f`, and htop. The title
// carries the version and build commit (`pancode 0.8.0-dev@67b3247`), so an
// orchestrator can verify which build a pane runs from outside the process.
process.title = "pancode";
try {
	process.title = pancodeProcessTitle();
} catch {
	// An unreadable package.json fails the boot below with its own message.
}

/**
 * A reader that closes early (`pancode agents | head -1`) ends the command with SIGPIPE status instead of
 * an unhandled EPIPE stack trace. Without a listener the same error would crash the process anyway, so this
 * changes only how it ends. `acp` and `worker` own their stdout errors; `run` handles them in `runPancodeRun`
 * (`handleRunStdoutErrors`), which cancels the turn and settles the session before exiting the same way.
 * `fleet run` alone among the fleet leaves guards its own pipe (`createFleetReporter`) so it can seal the run.
 */
function ownsStdoutErrors(command: string, subArgs: ReadonlyArray<string>): boolean {
	if (command === "acp" || command === "worker" || command === "run") return true;
	return command === "fleet" && subArgs.find((arg) => !arg.startsWith("-")) === "run";
}

/**
 * The run output format from a lexical argv scan, read before any parser loads: `--output-format json|stream-json`
 * makes the run's failures JSON documents, so their usage errors stay with run.js. Words after `--` are task text.
 */
function runWantsJsonOutput(args: ReadonlyArray<string>): boolean {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] ?? "";
		if (arg === "--") return false;
		const format = arg === "--output-format" ? args[i + 1] : arg.startsWith("--output-format=") ? arg.slice(16) : null;
		if (format === "json" || format === "stream-json") return true;
	}
	return false;
}

function installHumanStdoutHandler(command: string, subArgs: ReadonlyArray<string>): void {
	if (ownsStdoutErrors(command, subArgs)) return;
	process.stdout.on("error", (error: NodeJS.ErrnoException) => {
		if (error.code === "EPIPE") process.exit(141);
		throw error;
	});
}

import { dropInheritedTerminalHandles, markPancodeAgentProcess } from "../core/agent-environment.js";
import { redirectNestedAgentScratchDirs } from "../core/agent-scratch-dirs.js";
import { pancodeProcessTitle } from "../core/build-info.js";
import { guardWorkingFolder } from "../core/unread-links.js";

// Pi and other agent-aware developer tools use this generic marker to
// attribute subprocess activity without knowing PanCode-specific variables.
// Set it unconditionally so every child inherits the actual spawning agent.
// The inherited value is kept for lifecycle receipts before it is overwritten.
markPancodeAgentProcess();
// Redirect only state and cache when a nested agent run sees a read-only state root.
redirectNestedAgentScratchDirs();
// Before anything spawns: no child may sign a terminal resume record for this tab.
dropInheritedTerminalHandles();
// Before anything of the project is read, and again in each folder a command changes to.
guardWorkingFolder();

// Only argument parsing, boot tracing and the compile cache switch load statically. Every subcommand is
// imported dynamically through the command registry (see `dispatch`), so a bare `pancode`
// (interactive) or `pancode --version` pays for its own module graph and nothing
// else — this is the highest-value cut of the cold module-load tax. Code
// splitting (scripts/build/tsup.config.ts) keeps each command's transitive heavy externals in
// its own chunk.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { traceBoot } from "../core/boot-trace.js";
import { enablePancodeCompileCache } from "../core/compile-cache.js";
import { incompleteInstallationAdvice } from "../core/incomplete-installation.js";
import { openStartFilesAhead } from "../core/open-ahead.js";
import { installProxyFromEnv } from "../core/proxy-env.js";
import { extractGlobalFlags, parseFlags, printError } from "./argv.js";
import { didYouMean } from "./lib/did-you-mean.js";
import { endWithOpenRequests } from "./lib/exit.js";
import type { CommandSpecLoader, CommandSpecLoaders } from "./lib/help.js";

const HELP = `PanCode command line

Systems software for coding agents.

Usage:
  pancode [options]            start interactive repository chat (options below)
  pancode run [flags] <task>   run one headless main-agent turn
  pancode arena <task>         give 2 to 4 models one task, vote blind and keep the best on a branch
  pancode climb <task>         improve one measured number round by round, keeping only real gains
  pancode acp                  serve PanCode as an ACP v1 agent over stdio
  pancode help [<command>] [--json]  one command's help, or the command manifest as JSON
  pancode schema <name>        print one published JSON schema
  pancode version [--json]     print the PanCode version (also --version, -v)

Sessions and fleet runs:
  pancode session <verb>       list, attach, reattach, inspect, show, export, fork, compact, rename, remove or terminate sessions
  pancode fleet <verb>         run playbooks; list, wait on, verify, land or cancel runs; admission
  pancode playbook <verb>      list, author, validate, and graph playbooks
  pancode evidence list|inspect <runId>  list runs or inspect one run's sealed evidence
  pancode telemetry <verb>     read session and run telemetry, cost, quota and health

Setup:
  pancode configure            guided setup for connections, models and settings
  pancode connections          list configured connections, health, auth, and capabilities
  pancode routes               inspect, edit, explain, and plan model-role routes
  pancode models [<search>]    list models for configured connections
  pancode auth <verb>          list, check, sign in to or sign out of connections and runtimes
  pancode config inspect [--json]  inspect effective customization and provenance
  pancode analytics <verb>     inspect or opt in to product analytics (off by default)
  pancode systemone <verb>     choose and check a System One engine (experimental)
  pancode doctor [--fix]       diagnose state; --fix creates or repairs it
  pancode paths|reset|uninstall|upgrade  directories, state recovery, removal, upgrade
  pancode gui                  open the alpha graphical application

Project and hub:
  pancode context <verb>       PANCODE.md, codemap, wiki and working set for this project
  pancode agents|tasks|verifiers|memory|claims|store  recipes, tasks, checks, memory, claims, store
  pancode hub|extensions|mcp|archive  packages, extension authoring, MCP servers, archives
  pancode programs|interop     pinned programs, external coding agents
  pancode semantic             search
  pancode report|usage         reports to the maintainers, cross-session usage facts

Interactive options:
  --persist  Keep the full terminal running after disconnect (Linux with herdr). Return with pancode session reattach <id>.
  --resume, -r [id]  --continue, -c  --fork  --session-file <path>  --no-context-files, -nc
  --attach observe|approve|pair  Open the owner-only attach socket at launch (Unix only; off by default).
  --autonomy default|yolo  --allow-tools|--deny-tools|--delegate-tools <names>  --max-context-tokens <N>
  --route <role=target>  --routes <set>  --model <ref>  --thinking <level>  --api-key <key>  --skill <path>  --no-skills  --no-mcp

Run 'pancode <command> --help' for one command, 'pancode --help --all' for every command path.
`;

/**
 * `--help --all`: the root help, then every non-hidden command path, read from the light specs alone so it loads
 * no command implementation.
 */
async function fullHelpText(): Promise<string> {
	const { tops, nested } = await (await import("./lib/spec-tree.js")).specTree(commandSpecs());
	const sortedNested = [...nested].sort(([a], [b]) => a.localeCompare(b));
	const listed: string[] = [];
	for (const top of tops) {
		if (top.spec.hidden) continue;
		const topUsage = top.spec.usage !== undefined && top.spec.usage.length > 0 ? top.spec.usage : undefined;
		const entries = [{ path: top.name, summary: top.spec.summary, usage: topUsage ?? top.name }];
		for (const [path, leaf] of sortedNested) {
			const words = path.split(" ");
			if (words[0] !== top.name) continue;
			const leafUsage = leaf.usage !== undefined && leaf.usage.length > 0 ? leaf.usage : undefined;
			entries.push({ path, summary: leaf.summary, usage: leafUsage ?? path });
		}
		// A group and its leaves can share one usage line (`config inspect`, `tasks hand|done|drop`); print it once.
		const printed = new Set<string>();
		for (const entry of entries) {
			if (printed.has(entry.usage)) continue;
			printed.add(entry.usage);
			listed.push(...wrapUsage(`  pancode ${entry.usage}`));
			if (entry.summary.length > 0) listed.push(`      ${entry.summary}`);
		}
	}
	return `${HELP}\nEvery command path:\n${listed.join("\n")}\n`;
}

const HELP_ALL_WIDTH = 100;

/** Breaks a long synopsis before a flag or bracket group so lines stay within HELP_ALL_WIDTH; continuations indent. */
function wrapUsage(line: string): string[] {
	if (line.length <= HELP_ALL_WIDTH) return [line];
	// A unit is a flag with its value, or a whole bracket group; a line only breaks between units.
	const units: string[] = [];
	let depth = 0;
	for (const word of line.trimStart().split(" ")) {
		if (units.length > 0 && depth === 0 && /^[[(-]/u.test(word)) units.push(word);
		else if (units.length > 0) units[units.length - 1] += ` ${word}`;
		else units.push(word);
		for (const char of word) {
			if (char === "[" || char === "(") depth += 1;
			else if ((char === "]" || char === ")") && depth > 0) depth -= 1;
		}
	}
	const lines: string[] = [];
	let current = "  ";
	for (const unit of units) {
		if (current.trim().length > 0 && current.length + 1 + unit.length > HELP_ALL_WIDTH) {
			lines.push(current);
			current = `          ${unit}`;
		} else current = current.trim().length > 0 ? `${current} ${unit}` : `${current}${unit}`;
	}
	lines.push(current);
	return lines;
}

/** Engines floor from package.json; npm only warns on EBADENGINE, so the CLI
 * states the requirement itself instead of failing with an arbitrary syntax
 * or API error on old Node versions. */
const MIN_NODE = [24, 7, 0] as const;

interface CliBootOptions {
	apiKey?: string;
	noContextFiles?: boolean;
	noSkills?: boolean;
	noMcp?: boolean;
	skillPaths?: string[];
}

/**
 * Commands whose handler reads the boot options. Every other command used to
 * receive them and drop them, so `pancode --api-key K fleet run` ran on the
 * configured key with no word said.
 */
const BOOT_OPTION_COMMANDS: ReadonlySet<string> = new Set(["run", "acp"]);

function formatUnhonoredBootFlag(command: string, bootFlags: ReadonlyArray<string>): string | null {
	for (const flag of bootFlags) {
		if (!BOOT_OPTION_COMMANDS.has(command)) {
			return `${flag} applies only to the interactive session, pancode run, and pancode acp; pancode ${command} does not honor it.`;
		}
	}
	return null;
}

/** The refusal for the first boot flag `command` cannot honor, or null when it honors them all. */
function unhonoredBootFlag(command: string | undefined, bootFlags: ReadonlyArray<string>): string | null {
	if (command === undefined || !COMMAND_HANDLERS.has(command)) return null;
	return formatUnhonoredBootFlag(command, bootFlags);
}

type CommandHandler = (subArgs: string[], bootOptions: CliBootOptions) => Promise<number>;

interface CommandEntry {
	readonly run: CommandHandler;
	readonly spec: CommandSpecLoader;
}

function nodeVersionError(): { message: string; detail: string } | null {
	const parts = process.versions.node.split(".").map((part) => Number.parseInt(part, 10));
	for (let i = 0; i < MIN_NODE.length; i += 1) {
		const actual = parts[i] ?? 0;
		const wanted = MIN_NODE[i] ?? 0;
		if (actual > wanted) return null;
		if (actual < wanted) {
			return {
				message: `PanCode requires Node.js >=${MIN_NODE.join(".")}; this is ${process.versions.node}.`,
				detail:
					"Distro and cluster module Node builds are often older. Install PanCode with its own Node, no root needed: curl -fsSL https://pancode.dev/install.sh | sh. Or upgrade Node to 24.7+ (nvm install 24, fnm install 24, or conda-forge nodejs) and reinstall with that Node's npm, or set PANCODE_NODE to a Node 24.7+ binary.",
			};
		}
	}
	return null;
}

/**
 * Node checks the disk and the package scope for every import statement, not once per file, which was 120 ms of an
 * interactive start. A `.js` file under the build output needs one look. A file that is missing, such as a chunk a
 * later build pruned, is left to Node, whose error `incompleteInstallationAdvice` explains.
 */
function resolveOwnChunksOnce(): void {
	const root = new URL("../", import.meta.url).href;
	const found = new Map<string, string>();
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.startsWith(root)) {
				const path = context.parentURL.slice(0, context.parentURL.lastIndexOf("/") + 1) + specifier;
				let url = found.get(path);
				if (url === undefined) {
					url = new URL(path).href;
					if (!url.startsWith(root) || !existsSync(fileURLToPath(url))) return nextResolve(specifier, context);
					found.set(path, url);
				}
				return { url, format: "module", shortCircuit: true };
			}
			return nextResolve(specifier, context);
		},
	});
}

async function main(argv: string[]): Promise<number> {
	// First application statement after the static import graph resolved: the
	// elapsed here is the cold module-load tax (see PANCODE_TRACE_BOOT).
	traceBoot("cli entry");
	resolveOwnChunksOnce();
	const versionError = nodeVersionError();
	if (versionError !== null) {
		printError(versionError.message, versionError.detail);
		return 1;
	}
	await installProxyFromEnv();
	const {
		apiKey,
		noContextFiles,
		noSkills,
		noMcp,
		skillPaths,
		autonomy,
		toolLimits,
		sessionFile,
		maxContextTokens,
		resume,
		attach,
		persistentArgs,
		route,
		bootFlags,
		rootFlags,
		rest,
		error: globalFlagError,
	} = extractGlobalFlags(argv, isCommandToken);
	if (globalFlagError) {
		printError(globalFlagError);
		return 2;
	}
	const { positional } = parseFlags(rest);
	const subcommand = positional[0];
	const subcommandIndex = rest.findIndex((arg) => !arg.startsWith("-"));
	// Only flags before the subcommand are global: `run -- -v` is a prompt and
	// `paths -v` is the command's own unknown flag, not a version request.
	const root = new Set(rootFlags);
	// The root answers write before `dispatch`, so they guard their own pipe; `help` reaches this path in a child.
	if (root.has("--help") || root.has("-h")) {
		installHumanStdoutHandler("help", []);
		process.stdout.write(root.has("--all") ? await fullHelpText() : HELP);
		return 0;
	}
	if (root.has("--version") || root.has("-v")) {
		installHumanStdoutHandler("version", []);
		const { runVersionCommand } = await import("./version.js");
		return runVersionCommand();
	}
	try {
		process.cwd();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		printError("the current working directory no longer exists; change to an existing directory and try again");
		return 1;
	}

	const subArgs = subcommandIndex === -1 ? [] : rest.slice(subcommandIndex + 1);
	if (persistentArgs && subcommand) {
		printError("--persist starts the interactive terminal only; start pancode without a subcommand.");
		return 2;
	}
	const bootOptions = {
		...(apiKey === undefined ? {} : { apiKey }),
		...(noContextFiles ? { noContextFiles: true } : {}),
		...(noSkills ? { noSkills: true } : {}),
		...(noMcp ? { noMcp: true } : {}),
		...(skillPaths.length > 0 ? { skillPaths } : {}),
	};
	if (autonomy !== undefined && subcommand) {
		// Silently dropping a safety level would be worse than refusing it.
		printError(
			subcommand === "acp"
				? `--autonomy before a subcommand applies to the interactive session only; pass it after it: pancode acp --autonomy ${autonomy}`
				: `--autonomy before a subcommand applies to the interactive session only. For a headless turn use: pancode run --autonomy ${autonomy} "<task>"`,
		);
		return 2;
	}
	if (toolLimits !== undefined && subcommand) {
		// A dropped tool limit would widen what the operator meant to allow.
		printError(
			subcommand === "run" || subcommand === "acp"
				? `--allow-tools, --deny-tools and --delegate-tools before a subcommand apply to the interactive session only; pass them after it: pancode ${subcommand} --allow-tools <names>`
				: `--allow-tools, --deny-tools and --delegate-tools apply to the interactive session, pancode run, and pancode acp; pancode ${subcommand} does not honor them.`,
		);
		return 2;
	}
	if (attach !== undefined && subcommand) {
		printError("--attach applies to the interactive session or goes after the run or acp subcommand.");
		return 2;
	}
	if (sessionFile !== undefined && subcommand) {
		printError("--session-file applies to the interactive session only; start pancode without a subcommand.");
		return 2;
	}
	if (resume !== undefined && subcommand) {
		printError(
			subcommand === "run"
				? "--resume and --continue apply to the interactive session only; for a headless turn pass them after run: pancode run --resume <id> or pancode run --continue"
				: "--resume and --continue apply to the interactive session only; start pancode without a subcommand.",
		);
		return 2;
	}
	if (maxContextTokens !== undefined && subcommand) {
		printError(
			subcommand === "run"
				? `--max-context-tokens before a subcommand applies to the interactive session only; pass it after it: pancode run --max-context-tokens ${maxContextTokens} "<task>"`
				: `--max-context-tokens applies to the interactive session and pancode run; pancode ${subcommand} does not honor it.`,
		);
		return 2;
	}
	if (route !== undefined && subcommand) {
		const flags = [
			...Object.entries(route.routes ?? {}).map(([role, target]) => `--route ${role}=${target}`),
			...(route.routeSet === undefined ? [] : [`--routes ${route.routeSet}`]),
			...(route.model === undefined ? [] : [`--model ${route.model}`]),
			...(route.thinking === undefined ? [] : [`--thinking ${route.thinking}`]),
		].join(" ");
		printError(
			subcommand === "run"
				? `${flags} before a subcommand applies to the interactive session only; pass it after it: pancode run ${flags} "<task>"`
				: `--route, --routes, --model and --thinking before a subcommand apply to the interactive session only; pancode ${subcommand} does not honor them.`,
		);
		return 2;
	}
	if (route?.routeSet !== undefined) {
		const { unknownRouteSetError } = await import("./route-validators.js");
		const setError = unknownRouteSetError(route.routeSet);
		if (setError !== null) {
			printError(setError);
			return 2;
		}
	}
	if (route?.routes !== undefined) {
		const { missingRouteConnectionError } = await import("./route-validators.js");
		const routeError = missingRouteConnectionError(route.routes);
		if (routeError !== null) {
			printError(routeError, "pancode connections lists the configured ones.");
			return 2;
		}
	}
	const refusal = unhonoredBootFlag(subcommand, bootFlags);
	if (refusal !== null) {
		printError(refusal);
		return 2;
	}
	if (!subcommand) {
		enableCompileCache();
		const { runPancodeCommand } = await import("./pancode.js");
		return runPancodeCommand({
			...bootOptions,
			...(autonomy === undefined ? {} : { autonomy }),
			...(toolLimits === undefined ? {} : { toolLimits }),
			...(sessionFile === undefined ? {} : { sessionFile }),
			...(maxContextTokens === undefined ? {} : { maxContextTokens }),
			...(resume === undefined ? {} : { resume }),
			...(attach === undefined ? {} : { attach }),
			...(persistentArgs ? { persistentArgs } : {}),
			...(route === undefined ? {} : { route }),
		});
	}

	return dispatch(subcommand, subArgs, bootOptions);
}

/**
 * Cache the bytecode of the module graph a command is about to load. Every command does, `paths` and bare `doctor`
 * included, and compile-cache.ts writes nothing to a home PanCode never set up. A help call and `acp --guardian`
 * write nothing anywhere, so they load uncached.
 */
function enableCompileCache(command?: string, subArgs: ReadonlyArray<string> = []): void {
	const end = subArgs.indexOf("--");
	const options = end === -1 ? subArgs : subArgs.slice(0, end);
	if (command === "help" || options.includes("--help") || options.includes("-h")) return;
	// `fleet help` and `fleet hosts help` answer help too; for `run` the word is the task.
	if (command !== "run" && options.includes("help")) return;
	if (command === "acp" && subArgs.includes("--guardian")) return;
	const compileCache = enablePancodeCompileCache();
	if (command === undefined || command === "run" || command === "acp") openStartFilesAhead(compileCache);
}

/**
 * The dispatcher is the single command registry: each row pairs a lazy handler with its lazy spec loader, and also
 * serves as the command-recognition source for top-level value flags and the order `--help --all` and `help --json`
 * list top-level commands. Every dynamic import stays a literal so tsup splits each command and spec into its own
 * chunk, while adding a command in one place keeps recognition, dispatch and help in sync.
 */
const COMMAND_HANDLERS = new Map<string, CommandEntry>([
	[
		"acp",
		{
			run: async (subArgs, bootOptions) => (await import("./acp.js")).runAcpCommand(subArgs, bootOptions),
			spec: () => import("./specs/acp.js"),
		},
	],
	[
		"auth",
		{
			run: async (subArgs) => (await import("./auth.js")).runAuthCommand(subArgs),
			spec: () => import("./specs/auth.js"),
		},
	],
	[
		"config",
		{
			run: async (subArgs) => (await import("./config.js")).runConfigCommand(subArgs),
			spec: () => import("./specs/config.js"),
		},
	],
	[
		"configure",
		{
			run: async (subArgs) => (await import("./configure.js")).runConfigureCommand(subArgs),
			spec: () => import("./specs/configure.js"),
		},
	],
	[
		"connections",
		{
			run: async (subArgs) => (await import("./connections.js")).runConnectionsCommand(subArgs),
			spec: () => import("./specs/connections.js"),
		},
	],
	[
		"routes",
		{
			run: async (subArgs) => (await import("./routes.js")).runRoutesCommand(subArgs),
			spec: () => import("./specs/routes.js"),
		},
	],
	[
		"models",
		{
			run: async (subArgs) => (await import("./models.js")).runModelsCommand(subArgs),
			spec: () => import("./specs/models.js"),
		},
	],
	[
		"agents",
		{
			run: async (subArgs) => (await import("./agents.js")).runAgentsCommand(subArgs),
			spec: () => import("./specs/agents.js"),
		},
	],
	[
		"evidence",
		{
			run: async (subArgs) => (await import("./evidence.js")).runEvidenceCommand(subArgs),
			spec: () => import("./specs/evidence.js"),
		},
	],
	[
		"memory",
		{
			run: async (subArgs) => (await import("./memory.js")).runMemoryCommand(subArgs),
			spec: () => import("./specs/memory.js"),
		},
	],
	[
		"claims",
		{
			run: async (subArgs) => (await import("./claims.js")).runClaimsCommand(subArgs),
			spec: () => import("./specs/claims.js"),
		},
	],
	[
		"semantic",
		{
			run: async (subArgs) => (await import("./semantic.js")).runSemanticCommand(subArgs),
			spec: () => import("./specs/semantic.js"),
		},
	],
	[
		"usage",
		{
			run: async (subArgs) => (await import("./usage.js")).runUsageCommand(subArgs),
			spec: () => import("./specs/usage.js"),
		},
	],
	[
		"analytics",
		{
			run: async (subArgs) => (await import("./analytics.js")).runAnalyticsCommand(subArgs),
			spec: () => import("./specs/analytics.js"),
		},
	],
	[
		"telemetry",
		{
			run: async (subArgs) => (await import("./telemetry.js")).runTelemetryCommand(subArgs),
			spec: () => import("./specs/telemetry.js"),
		},
	],
	[
		"report",
		{
			run: async (subArgs) => (await import("./report.js")).runReport(subArgs),
			spec: () => import("./specs/report.js"),
		},
	],
	[
		"session",
		{
			run: async (subArgs) => (await import("./session.js")).runSessionCommand(subArgs),
			spec: () => import("./specs/session.js"),
		},
	],
	[
		"systemone",
		{
			run: async (subArgs) => (await import("./system-one.js")).runSystemOneCommand(subArgs),
			spec: () => import("./specs/systemone.js"),
		},
	],
	[
		"extensions",
		{
			run: async (subArgs) => (await import("./extensions.js")).runExtensionsCommand(subArgs),
			spec: () => import("./specs/extensions.js"),
		},
	],
	[
		"fleet",
		{
			run: async (subArgs) => {
				if (subArgs[0] === "hosts") return (await import("./fleet-hosts.js")).runFleetHosts(subArgs.slice(1));
				if (subArgs[0] === "capacity") return (await import("./fleet-capacity.js")).runFleetCapacity(subArgs.slice(1));
				if (subArgs[0] === "land") return (await import("./fleet-land.js")).runFleetLand(subArgs.slice(1));
				if (subArgs[0] === "transfer") return (await import("./fleet-transfer.js")).runFleetTransfer(subArgs.slice(1));
				// The group help answers from a leaf, before fleet.js and its domain graph load.
				const help = (await import("./fleet-help.js")).answerFleetHelp(subArgs);
				if (help !== null) return help;
				// Status answers from a leaf too, ledger rows and their run journals included.
				if (subArgs[0] === "status") return (await import("./fleet-status.js")).runFleetStatus(subArgs.slice(1));
				return (await import("./fleet.js")).runFleetCommand(subArgs);
			},
			spec: () => import("./specs/fleet.js"),
		},
	],
	[
		"playbook",
		{
			run: async (subArgs) => (await import("./playbook.js")).runPlaybookCommand(subArgs),
			spec: () => import("./specs/playbook.js"),
		},
	],
	[
		"hub",
		{
			run: async (subArgs) => (await import("./hub.js")).runHubCommand(subArgs),
			spec: () => import("./specs/hub.js"),
		},
	],
	[
		"tasks",
		{
			run: async (subArgs) => (await import("./tasks.js")).runTasksCommand(subArgs),
			spec: () => import("./specs/tasks.js"),
		},
	],
	[
		"mcp",
		{
			run: async (subArgs) => (await import("./mcp.js")).runMcpCommand(subArgs),
			spec: () => import("./specs/mcp.js"),
		},
	],
	[
		"store",
		{
			run: async (subArgs) => (await import("./store.js")).runStoreCommand(subArgs),
			spec: () => import("./specs/store.js"),
		},
	],
	[
		"verifiers",
		{
			run: async (subArgs) => (await import("./verifiers.js")).runVerifiersCommand(subArgs),
			spec: () => import("./specs/verifiers.js"),
		},
	],
	[
		"gui",
		{
			run: async (subArgs) => (await import("./gui.js")).runGuiCommand(subArgs),
			spec: () => import("./specs/gui.js"),
		},
	],
	[
		"archive",
		{
			run: async (subArgs) => (await import("./archive.js")).runArchiveCommand(subArgs),
			spec: () => import("./specs/archive.js"),
		},
	],
	[
		"context",
		{
			run: async (subArgs) => (await import("./context.js")).runContextCommand(subArgs),
			spec: () => import("./specs/context.js"),
		},
	],
	[
		"run",
		{
			run: async (subArgs, bootOptions) => {
				const runHelp = await import("./run-help.js");
				const help = runHelp.answerRunHelp(subArgs);
				if (help !== null) return help;
				if (!runWantsJsonOutput(subArgs)) {
					// Text mode refuses usage errors here, from the light parser, before run.js and its graph load.
					// JSON modes go on to run.js, whose writer frames the same refusal as a result document.
					const { parseRunCliArgs } = await import("./args.js");
					const { diagnostics } = parseRunCliArgs(subArgs);
					if (diagnostics.some((diagnostic) => diagnostic.type === "error")) {
						for (const diagnostic of diagnostics) process.stderr.write(`pancode run: ${diagnostic.message}\n`);
						process.stderr.write(runHelp.RUN_USAGE);
						return 2;
					}
				}
				return (await import("./run.js")).runPancodeRun(subArgs, bootOptions);
			},
			spec: () => import("./specs/run.js"),
		},
	],
	[
		"arena",
		{
			run: async (subArgs) => (await import("./contest-command.js")).runContestCommand("arena", subArgs),
			spec: () => import("./specs/arena.js"),
		},
	],
	[
		"climb",
		{
			run: async (subArgs) => (await import("./contest-command.js")).runContestCommand("climb", subArgs),
			spec: () => import("./specs/climb.js"),
		},
	],
	[
		"programs",
		{
			run: async (subArgs) => (await import("./programs.js")).runProgramsCommand(subArgs),
			spec: () => import("./specs/programs.js"),
		},
	],
	[
		"interop",
		{
			run: async (subArgs) => (await import("./interop.js")).runInteropCommand(subArgs),
			spec: () => import("./specs/interop.js"),
		},
	],
	[
		"doctor",
		{
			run: async (subArgs) => (await import("./doctor.js")).runDoctorCommand(subArgs),
			spec: () => import("./specs/doctor.js"),
		},
	],
	[
		"paths",
		{
			run: async (subArgs) => (await import("./paths.js")).runPathsCommand(subArgs),
			spec: () => import("./specs/paths.js"),
		},
	],
	// Hidden: the installers' closing message.
	[
		"setup",
		{
			run: async (subArgs) => (await import("./setup-next.js")).runSetupCommand(subArgs),
			spec: () => import("./specs/setup.js"),
		},
	],
	[
		"reset",
		{
			run: async (subArgs) => (await import("./reset.js")).runResetCommand(subArgs),
			spec: () => import("./specs/reset.js"),
		},
	],
	[
		"uninstall",
		{
			run: async (subArgs) => (await import("./uninstall.js")).runUninstallCommand(subArgs),
			spec: () => import("./specs/uninstall.js"),
		},
	],
	[
		"upgrade",
		{
			run: async (subArgs) => (await import("./upgrade.js")).runUpgradeCommand(subArgs),
			spec: () => import("./specs/upgrade.js"),
		},
	],
	[
		"version",
		{
			run: async (subArgs) => (await import("./version.js")).runVersionCommand(subArgs),
			spec: () => import("./specs/version.js"),
		},
	],
	[
		"worker",
		{
			run: async (subArgs) => {
				if (subArgs.includes("--help") || subArgs.includes("-h")) {
					process.stdout.write(
						"usage: pancode worker\n  internal: reads one WorkerSpec on stdin and streams NDJSON events on stdout\n  --mail  internal: the host end of an agent mail relay, NDJSON frames on stdin and stdout\n",
					);
					return 0;
				}
				if (subArgs[0] === "--attach") {
					return (await import("../worker/detach-spool.js")).runWorkerAttach();
				}
				if (subArgs[0] === "--reap") {
					return (await import("../worker/detach-spool.js")).runWorkerReap();
				}
				if (subArgs[0] === "--mail") {
					return (await import("../lib/mailbox/relay.js")).runMailRelayHost();
				}
				// Internal: the native worker stream server (WorkerSpec on stdin,
				// NDJSON on stdout). The entry module runs main() on import and owns
				// process exit and its status, so this never settles.
				// This is how SSH placement launches a worker on the remote install,
				// where no local spawn boundary injected NODE_COMPILE_CACHE; `dispatch`
				// enabled the remote cache in-process, so the worker's own children
				// inherit nothing. Nothing on this path injected the provenance pair
				// either, so any marker present is foreign; strip it (and only it) so
				// the entry's consume can never match and delete an operator's own
				// NODE_COMPILE_CACHE.
				Reflect.deleteProperty(process.env, "PANCODE_INJECTED_COMPILE_CACHE");
				await import("../worker/entry.js");
				return new Promise<never>(() => {});
			},
			spec: () => import("./specs/worker.js"),
		},
	],
	// Hidden: internal host-owned persistent remote-tab session lifecycle.
	[
		"remote-tab",
		{
			run: async (subArgs) => (await import("./remote-tab.js")).runRemoteTabCommand(subArgs),
			spec: () => import("./specs/remote-tab.js"),
		},
	],
	[
		"help",
		{
			run: async (subArgs) => (await import("./help-command.js")).runHelpCommand(subArgs, commandSpecs()),
			spec: () => import("./specs/help.js"),
		},
	],
	[
		"schema",
		{
			run: async (subArgs) => (await import("./schema.js")).runSchemaCommand(subArgs),
			spec: () => import("./specs/schema.js"),
		},
	],
]);

function commandSpecs(): CommandSpecLoaders {
	return new Map([...COMMAND_HANDLERS.entries()].map(([name, entry]) => [name, entry.spec]));
}

function isCommandToken(token: string): boolean {
	return COMMAND_HANDLERS.has(token);
}

/**
 * Route a subcommand to its registered handler, importing only that command's
 * module. Unknown names fail before loading any command graph.
 */
async function dispatch(subcommand: string, subArgs: string[], bootOptions: CliBootOptions): Promise<number> {
	const entry = COMMAND_HANDLERS.get(subcommand);
	if (entry) {
		installHumanStdoutHandler(subcommand, subArgs);
		try {
			enableCompileCache(subcommand, subArgs);
			return await entry.run(subArgs, bootOptions);
		} catch (err) {
			const advice = incompleteInstallationAdvice(err);
			if (advice === null) throw err;
			printError(advice);
			return 1;
		}
	}
	// Task text where a command belongs (`pancode "fix the bug"`) is the common bare-text mistake.
	const bareText = /\s/.test(subcommand.trim());
	printError(
		bareText
			? `unknown subcommand: ${subcommand}; for one headless task use pancode run "<task>"`
			: `unknown subcommand: ${subcommand}${didYouMean(subcommand, COMMAND_HANDLERS.keys())}`,
	);
	process.stderr.write("Run 'pancode --help' for the commands.\n");
	return 2;
}

main(process.argv.slice(2))
	.then((code) => {
		process.exitCode = code;
	})
	.catch(async (err) => {
		const reported = (err as { reportedSummary?: unknown } | null)?.reportedSummary;
		printError(typeof reported === "string" ? reported : err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
		// A usage error is the caller's, not a crash; anything else leaves a record the next session can offer to report.
		if (!/UsageError$/u.test((err as { constructor?: { name?: string } } | null)?.constructor?.name ?? "")) {
			try {
				(await import("../domains/report/crash.js")).writeCrashRecord(err, "cli");
			} catch {
				// The record is best effort; the exit status above stands.
			}
		}
	})
	.finally(endWithOpenRequests);
