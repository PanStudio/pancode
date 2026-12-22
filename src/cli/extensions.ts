// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { startedUnderPancodeAgent } from "../core/agent-environment.js";
import { isDirectoryReadOnly } from "../core/agent-scratch-dirs.js";
import { type LoadResult, loadDomains } from "../core/domain-loader.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import {
	assignExtensionModel,
	discoverExtensionPackages,
	type ExtensionDiagnostic,
	type ExtensionScope,
	listExtensionEntries,
	listInstalledExtensions,
	readExtensionInstallRecord,
} from "../domains/extensions/index.js";
import { extensionInvocation } from "../domains/extensions/operator-commands.js";
import { OperatorExtensions } from "../domains/extensions/operator-extensions.js";
import { bundledPackBehindNotice } from "../domains/hub/index.js";
import { readServedPlugins } from "../domains/plugins/index.js";
import type { ProvidersContract } from "../domains/providers/contract.js";
import { assignExtensionServiceModel, createExtensionHostServices } from "../tools/extension-host-services.js";
import { printError, printOk } from "./argv.js";
import { leaves as extensionLeaves } from "./specs/extensions.js";

const HELP = `pancode extensions <command>

Author, discover, validate, test, run, and configure PanCode extensions.

Commands:
${extensionLeaves.map((leaf) => `  pancode ${leaf.usage}`).join("\n")}

services shows or sets the model an extension's completions go to. --model records the endpoint the connection
resolves to now; a call made after it changes is refused until the model is assigned again. --session-tokens
lowers the token budget the extension declared for one session.
`;

interface Parsed {
	command?: string;
	positional: string[];
	scope?: ExtensionScope;
	json: boolean;
	help: boolean;
	model?: string;
	sessionTokens?: number;
	clear: boolean;
}

function parse(argv: ReadonlyArray<string>): Parsed {
	const out: Parsed = { positional: [], json: false, help: false, clear: false };
	let argumentsOnly = false;
	let valueFor: "--model" | "--session-tokens" | undefined;
	for (const arg of argv) {
		if (valueFor === "--model") {
			out.model = arg;
			valueFor = undefined;
			continue;
		}
		if (valueFor === "--session-tokens") {
			const tokens = Number(arg);
			if (!Number.isSafeInteger(tokens) || tokens < 1) throw new Error("--session-tokens takes a positive integer");
			out.sessionTokens = tokens;
			valueFor = undefined;
			continue;
		}
		if (argumentsOnly) {
			out.positional.push(arg);
			continue;
		}
		if (arg === "--") {
			argumentsOnly = true;
			continue;
		}
		if (!out.command && !arg.startsWith("-")) {
			out.command = arg;
			continue;
		}
		switch (arg) {
			case "--json":
				out.json = true;
				break;
			case "--user":
				if (out.scope && out.scope !== "user") throw new Error("--user and --project are mutually exclusive");
				out.scope = "user";
				break;
			case "--project":
				if (out.scope && out.scope !== "project") throw new Error("--user and --project are mutually exclusive");
				out.scope = "project";
				break;
			case "--help":
			case "-h":
				out.help = true;
				break;
			case "--model":
			case "--session-tokens":
				valueFor = arg;
				break;
			case "--clear":
				out.clear = true;
				break;
			default:
				if (arg.startsWith("-")) throw new Error(`unknown flag: ${arg}`);
				out.positional.push(arg);
		}
	}
	if (valueFor) throw new Error(`${valueFor} needs a value`);
	return out;
}

function hasErrors(diagnostics: ReadonlyArray<ExtensionDiagnostic>): boolean {
	return diagnostics.some((diag) => diag.type === "error");
}

function printDiagnostics(diagnostics: ReadonlyArray<ExtensionDiagnostic>): void {
	for (const diag of diagnostics) {
		const detail = diag.path ? `${diag.message}: ${diag.path}` : diag.message;
		if (diag.type === "error") printError(detail);
		else process.stderr.write(`warning: ${detail}\n`);
	}
}

export function runExtensionsCommand(argv: ReadonlyArray<string>): number | Promise<number> {
	if (argv[0] === "init" || argv[0] === "validate" || argv[0] === "test") return authoringCommand(argv);
	let parsed: Parsed;
	try {
		parsed = parse(argv);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		process.stderr.write(HELP);
		return 2;
	}
	if (parsed.help) {
		process.stdout.write(HELP);
		return 0;
	}
	// A bare `pancode extensions` is a missing required argument, which the
	// exit-code contract puts at 2 with the usage on stderr. It used to print the
	// same help `--help` prints and exit 0, so a CI step gated on it went on to
	// the next line; `memory`, `evidence`, and `usage` all already answered 2
	// here.
	if (!parsed.command) {
		process.stderr.write(HELP);
		return 2;
	}
	switch (parsed.command) {
		case "run":
			return runOperatorCommand(parsed);
		case "services":
			return servicesCommand(parsed);
		case "discover": {
			const root = parsed.positional[0];
			if (
				!root ||
				parsed.positional.length !== 1 ||
				parsed.scope ||
				parsed.model !== undefined ||
				parsed.sessionTokens !== undefined ||
				parsed.clear
			) {
				process.stderr.write("usage: pancode extensions discover <path> [--json]\n");
				return 2;
			}
			const candidates = discoverExtensionPackages(resolve(root));
			if (parsed.json) process.stdout.write(`${JSON.stringify({ candidates }, null, 2)}\n`);
			else {
				for (const candidate of candidates) {
					const label = candidate.manifest ? `${candidate.manifest.id}@${candidate.manifest.version}` : candidate.path;
					process.stdout.write(`${candidate.valid ? "ok" : "invalid"}  ${label}  ${candidate.path}\n`);
					printDiagnostics(candidate.diagnostics);
				}
			}
			return candidates.some((candidate) => !candidate.valid) ? 1 : 0;
		}
		default:
			printError(`unknown extensions command: ${parsed.command}`);
			process.stderr.write(HELP);
			return 2;
	}
}

async function runOperatorCommand(parsed: Parsed): Promise<number> {
	const [id, command, ...args] = parsed.positional;
	if (!id || !command || parsed.scope || parsed.model || parsed.sessionTokens !== undefined || parsed.clear) {
		process.stderr.write("usage: pancode extensions run <id> <command> [--json] -- [arguments]\n");
		return 2;
	}
	const selected = listExtensionEntries(process.cwd(), { all: true }).find((entry) => entry.id === id && entry.loadable);
	if (!selected?.runtimeV2?.commands.some((entry) => entry.name === command)) {
		printError(`extension ${id} has no eligible operator command '${command}'`);
		return 1;
	}
	return runHeadlessCommand(id, command, args, parsed.json);
}

/** Run one extension operator command with no session; `json` wraps the output in its provenance. */
async function runHeadlessCommand(id: string, command: string, args: string[], json: boolean): Promise<number> {
	const workspace = process.cwd();
	const services = cliServiceDomains();
	// A parent PanCode's sandbox can mount the project read-only, where a declared write root cannot be created: the
	// runtime starts read-only, so a command that only reads still answers (#110).
	const projectReadOnly = startedUnderPancodeAgent() && isDirectoryReadOnly(workspace);
	const runtime = new OperatorExtensions({
		list: (root) => listInstalledExtensions(readServedPlugins, root, { all: true }),
		readOnly: () => projectReadOnly,
		services: createExtensionHostServices({
			providers: services.providers,
			getSettings: () => readLayeredSettings(workspace).settings,
		}),
		// The layered read keeps a broken user file from failing the command; the key is user-layer only.
		sandboxUnixSockets: () => readLayeredSettings(workspace).settings.safety.sandboxUnixSockets,
		context: () => ({ workspace, sessionId: null, mode: "headless" }),
		isIdle: () => true,
		onlyId: id,
		onDiagnostic: (line) => process.stderr.write(`pancode: ${line}\n`),
		behindBundledNotice: bundledPackBehindNotice,
	});
	const controller = new AbortController();
	const cancel = (): void => {
		controller.abort();
		void runtime.dispose();
	};
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	try {
		const reload = await runtime.reload("startup");
		if (reload.status !== "committed") throw new Error(reload.message);
		const provenance = runtime.entries().find((entry) => entry.id === id && entry.state === "ready")?.provenance;
		const output = await runtime.invoke(extensionInvocation(id, command), args.join(" "), [], controller.signal);
		if (!provenance) throw new Error("extension result has no activated provenance");
		if (json) {
			const generation = runtime.entries().find((entry) => entry.id === id)?.generation ?? reload.generation;
			process.stdout.write(`${JSON.stringify({ extensionId: id, command, generation, provenance, output })}\n`);
		} else process.stdout.write(`${output.text}\n`);
		return 0;
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
		await runtime.dispose();
		await services.stop();
	}
}

/** The domains a model call from a shell needs, loaded on first use: config, routes and the process journal. */
function cliServiceDomains(): { providers: () => Promise<ProvidersContract>; stop(): Promise<void> } {
	let loaded: Promise<LoadResult> | undefined;
	return {
		providers: async () => {
			loaded ??= (async () => {
				const [
					{ ConfigDomainModule },
					{ ProvidersDomainModule },
					{ SessionDomainModule },
					{ createTelemetryDomainModule },
					{ retentionPruners },
					{ ensurePancodeState },
				] = await Promise.all([
					import("../domains/config/module.js"),
					import("../domains/providers/module.js"),
					import("../domains/session/module.js"),
					import("../domains/telemetry/module.js"),
					import("../entry/retention-pruners.js"),
					import("../domains/install/index.js"),
				]);
				ensurePancodeState();
				return loadDomains([
					ConfigDomainModule,
					ProvidersDomainModule,
					createTelemetryDomainModule({ retention: retentionPruners }),
					SessionDomainModule,
				]);
			})();
			const providers = (await loaded).getContract("providers");
			if (!providers) throw new Error("model routes are unavailable: the providers domain did not load");
			return providers;
		},
		stop: async () => {
			if (loaded) await (await loaded).stop();
		},
	};
}

async function servicesCommand(parsed: Parsed): Promise<number> {
	const [id] = parsed.positional;
	if (
		!id ||
		parsed.positional.length !== 1 ||
		(parsed.clear && parsed.model !== undefined) ||
		(parsed.sessionTokens !== undefined && parsed.model === undefined)
	) {
		process.stderr.write(
			"usage: pancode extensions services <id> [--model <connection>/<model> [--session-tokens <n>] | --clear] [--user|--project] [--json]\n",
		);
		return 2;
	}
	const cwd = process.cwd();
	const extension = listExtensionEntries(cwd, { all: true }).find(
		(entry) => entry.id === id && (parsed.scope ? entry.scope === parsed.scope : entry.effective),
	);
	if (!extension || extension.scope === "dev") {
		printError(`extension ${id} is not installed${parsed.scope ? ` in ${parsed.scope} scope` : ""}`);
		return 1;
	}
	const declared = extension.runtimeV2?.services?.model;
	const location = { cwd, scope: extension.scope };
	if (parsed.model !== undefined) {
		const slash = parsed.model.indexOf("/");
		if (slash <= 0 || slash === parsed.model.length - 1) {
			printError("--model takes <connection>/<model>");
			return 2;
		}
		if (!declared) {
			printError(`extension ${id} declares no runtime.services.model`);
			return 1;
		}
		const domains = cliServiceDomains();
		try {
			const result = assignExtensionServiceModel(
				await domains.providers(),
				{
					id,
					connection: parsed.model.slice(0, slash),
					model: parsed.model.slice(slash + 1),
					declared: declared.sessionTokens,
					...(parsed.sessionTokens !== undefined ? { sessionTokens: parsed.sessionTokens } : {}),
				},
				location,
			);
			if (parsed.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			else {
				printDiagnostics(result.diagnostics);
				if (!hasErrors(result.diagnostics))
					printOk(
						`${id} completions go to ${parsed.model} at ${result.endpoint}, up to ${parsed.sessionTokens ?? declared.sessionTokens} tokens a session`,
					);
			}
			return hasErrors(result.diagnostics) ? 1 : 0;
		} catch (error) {
			printError(error instanceof Error ? error.message : String(error));
			return 1;
		} finally {
			await domains.stop();
		}
	}
	if (parsed.clear) {
		const result = assignExtensionModel(id, null, location);
		if (parsed.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		else {
			printDiagnostics(result.diagnostics);
			if (!hasErrors(result.diagnostics)) printOk(`${id} has no model assigned; its completions are refused`);
		}
		return hasErrors(result.diagnostics) ? 1 : 0;
	}
	const assigned = readExtensionInstallRecord(id, location)?.services?.model;
	const store = extension.runtimeV2?.services?.store;
	if (parsed.json) {
		process.stdout.write(
			`${JSON.stringify({ id, scope: extension.scope, model: declared ?? null, assigned: assigned ?? null, store: store ?? null }, null, 2)}\n`,
		);
		return 0;
	}
	process.stdout.write(
		`${[
			`embedding: ${extension.runtimeV2?.services?.embedding ? "declared" : "not declared"}`,
			declared
				? assigned
					? `model: ${assigned.connection}/${assigned.model} at ${assigned.endpoint}, up to ${Math.min(declared.sessionTokens, assigned.sessionTokens ?? declared.sessionTokens)} tokens a session, ${declared.maxOutputTokens} a reply (assigned ${assigned.assignedAt})`
					: `model: none assigned, so its completions are refused; assign one with pancode extensions services ${id} --model <connection>/<model>`
				: "model: not declared",
			store
				? `store: reads ${[...store.read, ...store.write].join(", ")}; writes ${store.write.join(", ") || "none"}`
				: "store: not declared",
		].join("\n")}\n`,
	);
	return 0;
}

async function authoringCommand(argv: ReadonlyArray<string>): Promise<number> {
	const { runExtensionsAuthoring } = await import("./extensions-authoring.js");
	return runExtensionsAuthoring(argv);
}
