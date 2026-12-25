// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../core/config.js";
import { detachRouteLayers } from "../core/route-layers.js";
import {
	readStrictLayeredSettings,
	updateLayeredSettings,
	updateProjectLocalSettings,
} from "../core/settings-layers.js";
import type { OneShotPort } from "../domains/providers/one-shot.js";
import { printError } from "./argv.js";
import { leafUsage } from "./lib/help.js";
import { leaves as systemOneLeaves } from "./specs/systemone.js";

const SYSTEM_ONE_HELP = `pancode ${leafUsage(systemOneLeaves, "systemone status")}
pancode ${leafUsage(systemOneLeaves, "systemone use")}
pancode ${leafUsage(systemOneLeaves, "systemone off")}
pancode ${leafUsage(systemOneLeaves, "systemone check")}

System One is experimental and off until you set routes.decide to a target or
ordered list of targets: a connection id (or connection/model), main, or off. From
the next start a named route answers the consult tool. A route that declares real
probabilities also reads web and MCP results when the safety judge reviews a call,
and a route answers steering triage when chat.steering.triage is on. On a hosted
route, what these send leaves the machine: file digests and heads, web and MCP
result text and queued messages. Keys may change between releases.

status   whether System One is on, and why not when it cannot run
use      set routes.decide; the default scope is user, and a project write goes to
         .pancode/settings.local.yaml. run --systemone sets one run
off      turn System One off
check    send one content-free decision to an engine and report the build that answered

Flags:
  --scope <scope>     user or project
  --live              required by check, because it sends a request
`;

interface ParsedArgs {
	command?: string;
	name?: string;
	scope?: "user" | "project";
	live?: boolean;
	help: boolean;
}

function flagValue(argv: ReadonlyArray<string>, index: number, flag: string, what: string): string {
	const value = argv[index + 1];
	if (value === undefined || value.startsWith("-")) throw new Error(`${flag} requires ${what}`);
	return value;
}

function parseArgs(argv: ReadonlyArray<string>): ParsedArgs {
	const out: ParsedArgs = { help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === undefined) continue;
		if (out.command === undefined && !arg.startsWith("-")) {
			out.command = arg;
			continue;
		}
		if ((out.command === "use" || out.command === "check") && out.name === undefined && !arg.startsWith("-")) {
			out.name = arg;
			continue;
		}
		switch (arg) {
			case "--help":
			case "-h":
				out.help = true;
				break;
			case "--live":
				out.live = true;
				break;
			case "--scope": {
				const scope = flagValue(argv, i, arg, "user or project");
				if (scope === "task" || scope === "session")
					throw new Error(`${scope} scope is gone: run --systemone sets one run`);
				if (scope !== "user" && scope !== "project") throw new Error(`--scope expects user or project, got ${scope}`);
				out.scope = scope;
				i += 1;
				break;
			}
			default:
				throw new Error(arg.startsWith("-") ? `unknown flag: ${arg}` : `unexpected argument: ${arg}`);
		}
	}
	return out;
}

async function runStatus(): Promise<number> {
	const { settings } = readStrictLayeredSettings(process.cwd());
	const { describeStatus, formatStatus } = await import("../domains/system-one/status.js");
	const { credentialAvailable } = await import("../domains/providers/credentials.js");
	const lines = formatStatus(
		describeStatus({
			settings,
			hasCredential: credentialAvailable,
		}),
	);
	process.stdout.write(`${lines.join("\n")}\n`);
	return 0;
}

/** Writes `routes.decide` to a settings layer. A project write goes to the trust-gated local project file. */
function writeSystemOneUse(cwd: string, scope: "user" | "project", use: string | string[]): void {
	const write = scope === "user" ? updateLayeredSettings : updateProjectLocalSettings;
	write(cwd, (settings) => {
		settings.routes.decide = use;
		detachRouteLayers(settings);
		return settings;
	});
}

async function runUse(text: string, scope: "user" | "project"): Promise<number> {
	const { parseRouteList } = await import("../domains/system-one/selection.js");
	const use = parseRouteList(text);
	writeSystemOneUse(process.cwd(), scope, use);
	process.stdout.write(`System One ${Array.isArray(use) ? use.join(", then ") : use} at ${scope} scope\n`);
	return runStatus();
}

/** The deps a process with no running session builds a System One from: settings in hand, no registered runtimes. */
async function offlineSystemOneDeps(live: Readonly<PancodeSettings>) {
	const { BUILTIN_RUNTIMES } = await import("../domains/providers/runtimes/builtins.js");
	const { openAuthStorage, resolveAuthConnection } = await import("../domains/providers/auth/index.js");
	const { credentialAvailable } = await import("../domains/providers/credentials.js");
	const { resolveSideCallAuth } = await import("../domains/providers/side-call-auth.js");
	const { oneShotTokens } = await import("../domains/providers/one-shot.js");
	const { runOutOfTurnRound } = await import("../session-control/side-question.js");
	const auth = openAuthStorage();
	const getConnection = (id: string) => live.connections.find((entry) => entry.id === id) ?? null;
	const getRuntime = (id: string) => BUILTIN_RUNTIMES.find((runtime) => runtime.id === id) ?? null;
	const authPort = {
		resolveForConnection: (
			connection: Parameters<typeof resolveAuthConnection>[0],
			runtime: Parameters<typeof resolveAuthConnection>[1],
			options?: { signal?: AbortSignal },
		) => auth.resolveForConnection(resolveAuthConnection(connection, runtime), options ?? {}),
	};
	// A subscription connection has no chat wire, so a check reaches it the way a session's engine does.
	const oneShot: OneShotPort = async (request) => {
		const connection = getConnection(request.connectionId);
		const runtime = connection === null ? null : getRuntime(connection.runtime);
		const wireModelId = request.model ?? connection?.defaultModel ?? null;
		if (connection === null || runtime === null || wireModelId === null) {
			throw new Error(`connection '${request.connectionId}' names no model to ask`);
		}
		const result = await runOutOfTurnRound({
			model: runtime.synthesizeModel(connection, wireModelId, null),
			messages: [],
			systemPrompt: request.system,
			userText: request.user,
			maxTokens: request.maxTokens,
			thinkingLevel: "off",
			signal: request.signal,
			runtimeId: runtime.id,
			...(await resolveSideCallAuth(authPort as never, connection, runtime, "pancode-local-connection", request.signal)),
		});
		if (result.aborted) throw new Error("the one-shot round was aborted");
		return {
			text: result.text,
			...(result.usage !== null ? { usage: oneShotTokens(result.usage) } : {}),
			...(result.reportedModel !== undefined ? { model: result.reportedModel } : {}),
		};
	};
	return {
		settings: () => live,
		providers: { getConnection, getRuntime, auth: authPort } as never,
		oneShot,
		// This process registers no runtime, so the set holds exactly the keys this runtime declares.
		credentialsPresent: () =>
			new Set(
				BUILTIN_RUNTIMES.flatMap((runtime) =>
					runtime.credentialsEnvVar !== undefined && credentialAvailable(runtime.id, runtime.credentialsEnvVar)
						? [runtime.credentialsEnvVar]
						: [],
				),
			),
	};
}

/** One content-free decision. A passive check proves an endpoint answers, never which build would answer. */
async function runCheck(name: string): Promise<number> {
	const { settings } = readStrictLayeredSettings(process.cwd());
	const { attachRouteLayers, buildRouteLayer, overlayRouteLayer, routeLayersOf } = await import(
		"../core/route-layers.js"
	);
	const { resolveDecideRoutes } = await import("../domains/system-one/selection.js");
	const live = structuredClone(settings);
	const callLayer = buildRouteLayer("call", { decide: name }, live.routeSets);
	attachRouteLayers(live, overlayRouteLayer(routeLayersOf(settings, { includeDefault: false }), callLayer));
	const resolved = resolveDecideRoutes(live, undefined, "decide", { announce: false });
	// Resolution falls through to the saved route when the named engine cannot serve, and a check vouches for that one.
	const refused = resolved.resolution.resolution.steps.find((step) => step.scope === "call" && step.skipped !== null);
	if (refused !== undefined) {
		printError(`${name}: ${refused.skipped}; nothing was sent. \`pancode connections\` lists what you can name.`);
		return 1;
	}
	const first = resolved.engines[0];
	if (first === undefined) {
		printError(resolved.resolution.explanation[0] ?? `'${name}' is not a valid decide target`);
		return 1;
	}
	const { createSystemOne, pointQuestion, yesNo } = await import("../domains/system-one/index.js");
	const { consultPoint } = await import("../domains/system-one/points/index.js");
	const systemOne = createSystemOne(await offlineSystemOneDeps(live));
	let failure = "the engine gave no answer";
	const verdict = await systemOne.ask(
		// The state settles the question, because an engine told to read only the state abstains otherwise.
		consultPoint({ check: pointQuestion(yesNo("Is left greater than right?", "It is greater", "It is not greater")) }),
		{ state: { left: 2, right: 1 }, files: {} },
		{ onFailure: (reason) => (failure = reason) },
	);
	const requested = first.engine.model ?? "connection default";
	if (verdict === null) {
		printError(`${name} (${requested}): ${failure}; nothing is verified`);
		return 1;
	}
	process.stdout.write(`${name}: requested ${requested}, answered as ${verdict.build} in ${verdict.latencyMs} ms\n`);
	return 0;
}

export async function runSystemOneCommand(argv: ReadonlyArray<string>): Promise<number> {
	let parsed: ParsedArgs;
	try {
		parsed = parseArgs(argv);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		process.stderr.write(SYSTEM_ONE_HELP);
		return 2;
	}
	if (parsed.help) {
		process.stdout.write(SYSTEM_ONE_HELP);
		return 0;
	}
	const known = ["status", "use", "off", "check"];
	if (parsed.command === undefined || !known.includes(parsed.command)) {
		if (parsed.command !== undefined) printError(`unknown systemone command: ${parsed.command}`);
		process.stderr.write(SYSTEM_ONE_HELP);
		return 2;
	}
	if ((parsed.command === "use" || parsed.command === "check") && parsed.name === undefined) {
		printError(parsed.command === "use" ? "use requires a route" : "check requires an engine");
		process.stderr.write(SYSTEM_ONE_HELP);
		return 2;
	}
	if (parsed.command === "check" && parsed.live !== true) {
		printError("check sends a request, so it requires --live");
		return 2;
	}
	try {
		if (parsed.command === "use") return await runUse(parsed.name as string, parsed.scope ?? "user");
		if (parsed.command === "off") return await runUse("off", parsed.scope ?? "user");
		if (parsed.command === "check") return await runCheck(parsed.name as string);
		return await runStatus();
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 1;
	}
}
