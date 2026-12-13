// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { PancodeSettings, updateSettings } from "../core/config.js";
import { semanticEmbedTarget } from "../core/config.js";
import { SEMANTIC_MODALITIES, type SemanticModality } from "../core/defaults.js";
import { detachRouteLayers } from "../core/route-layers.js";
import { formatRouteTarget } from "../core/routes.js";
import { SEMANTIC_SOURCE_KINDS, type SemanticSourceKind } from "../domains/semantic/types.js";
import { type FlagDeclarations, parseCommandFlags } from "./lib/flags.js";
import { helpRequested } from "./lib/help.js";
import { leaves as semanticLeaves } from "./specs/semantic.js";

/** Look up one leaf's synopsis and strip the trailing `[--json]` that SEMANTIC_HELP factors into its footer note. */
function semanticHelpLine(path: string): string {
	const usage = semanticLeaves.find((leaf) => leaf.path.join(" ") === path)?.usage;
	if (usage === undefined) throw new Error(`missing spec usage for ${path}`);
	return `pancode ${usage.replace(/ \[--json\]$/u, "")}`;
}

const SEMANTIC_HELP = `pancode semantic configure --connection <id> --model <id> --asset-identity <identity>
                            [--projector-identity <identity>] [--profile <id>] [--modality text|image|audio|mixed ...]
                            [--qualify] [--background]
${semanticHelpLine("semantic inbox add")}
${semanticHelpLine("semantic inbox list")}
${semanticHelpLine("semantic inbox remove")}
${semanticHelpLine("semantic inbox preview")}
${semanticHelpLine("semantic refresh")}
${semanticHelpLine("semantic reembed")}
pancode semantic search <query> [--limit <1..20>] [filters]
${semanticHelpLine("semantic status")}
${semanticHelpLine("semantic qualify")}

Opt-in semantic indexing beta. Configure pins an explicit connection, model and asset
identity. Prefer sha256:<hash> for the GGUF/checkpoint and multimodal projector.
Inbox add previews bounded workload and registers a root; refresh explicitly
extracts and indexes registered sources. No command enables scans on startup.
Reembed is an explicit offline job; changing profiles never migrates live data.
Search returns attributed candidates; inspect original sources before making claims.

Search filters:
  --kind <kind>       code, wiki, memory, evidence, inbox or recording; repeatable
  --project <id>      authorized project identity
  --run <id>          parent run identity
  --since <ISO date>  earliest source date (inclusive)
  --until <ISO date>  latest source date (inclusive)
  --media-type <MIME> media type

All commands accept --json for compact JSON output and --help, -h for this help.
Search defaults to five results. Inbox scope defaults to project.
Ctrl-C cancels active work; interrupted indexing retains its last complete generation.
`;

type SemanticCliRequest =
	| {
			command: "configure";
			connection: string;
			model: string;
			assetIdentity: string;
			projectorIdentity?: string;
			profile?: string;
			modalities?: SemanticModality[];
			qualify: boolean;
			background?: boolean;
	  }
	| { command: "inbox-add"; root: string; id: string; scope: "project" | "user" }
	| { command: "inbox-list" }
	| { command: "inbox-remove"; id: string }
	| { command: "inbox-preview"; root: string }
	| { command: "refresh"; rebuild: boolean }
	| { command: "reembed"; profile: string; from?: string }
	| {
			command: "search";
			query: string;
			limit: number;
			kinds?: string[];
			project?: string;
			run?: string;
			since?: string;
			until?: string;
			mediaType?: string;
	  }
	| { command: "status" }
	| { command: "qualify" };

interface SemanticCliContext {
	cwd: string;
	settings: PancodeSettings;
	updateSettings: typeof updateSettings;
	signal: AbortSignal;
}
type SemanticCliExecutor = (request: SemanticCliRequest, context: SemanticCliContext) => Promise<unknown>;
interface Dependencies {
	execute?: SemanticCliExecutor;
	loadContext?: () => Promise<Omit<SemanticCliContext, "signal">>;
	writeOut?: (text: string) => void;
	writeError?: (text: string) => void;
}

const JSON_ONLY_FLAGS = { json: { kind: "boolean" } } as const satisfies FlagDeclarations;

const COMMAND_FLAGS: Readonly<Record<SemanticCliRequest["command"], FlagDeclarations>> = {
	configure: {
		...JSON_ONLY_FLAGS,
		connection: { kind: "value" },
		model: { kind: "value" },
		"asset-identity": { kind: "value" },
		"projector-identity": { kind: "value" },
		profile: { kind: "value" },
		modality: { kind: "value", repeatable: true },
		qualify: { kind: "boolean" },
		background: { kind: "boolean" },
	},
	"inbox-add": {
		...JSON_ONLY_FLAGS,
		id: { kind: "value" },
		scope: { kind: "value" },
	},
	"inbox-list": JSON_ONLY_FLAGS,
	"inbox-remove": JSON_ONLY_FLAGS,
	"inbox-preview": JSON_ONLY_FLAGS,
	refresh: {
		...JSON_ONLY_FLAGS,
		rebuild: { kind: "boolean" },
	},
	reembed: {
		...JSON_ONLY_FLAGS,
		profile: { kind: "value" },
		from: { kind: "value" },
	},
	search: {
		...JSON_ONLY_FLAGS,
		limit: { kind: "value" },
		kind: { kind: "value", repeatable: true },
		project: { kind: "value" },
		run: { kind: "value" },
		since: { kind: "value" },
		until: { kind: "value" },
		"media-type": { kind: "value" },
	},
	status: JSON_ONLY_FLAGS,
	qualify: JSON_ONLY_FLAGS,
};

function parseSemanticArgs(argv: readonly string[], cwd: string): { request: SemanticCliRequest; json: boolean } {
	const args = [...argv];
	let command = args.shift() ?? "status";
	// `inbox-<verb>` is the internal request name; the command line spells it `inbox <verb>`.
	if (command.startsWith("inbox-")) throw new Error(`Unknown semantic command: ${command}`);
	if (command === "inbox") command = `inbox-${args.shift() ?? "list"}`;
	if (!Object.hasOwn(COMMAND_FLAGS, command)) throw new Error(`Unknown semantic command: ${command}`);
	const parsed = parseCommandFlags(args, COMMAND_FLAGS[command as SemanticCliRequest["command"]]);
	if (!parsed.ok) throw new Error(parsed.message);
	const { flags, positional } = parsed;
	for (const [key, value] of Object.entries(flags)) {
		if (value === "" || (Array.isArray(value) && value.some((item) => item === ""))) {
			throw new Error(`--${key} requires a value`);
		}
	}
	const json = flags.json === true;
	const rebuild = flags.rebuild === true;
	const qualify = flags.qualify === true;
	const background = flags.background === true;
	const get = (key: string): string | undefined => {
		const value = flags[key];
		return typeof value === "string" ? value : undefined;
	};
	const list = (key: string): string[] | undefined => {
		const value = flags[key];
		return Array.isArray(value) ? value : undefined;
	};
	const required = (key: string) => {
		const value = get(key);
		if (!value?.trim()) throw new Error(`--${key} is required`);
		return value;
	};
	const one = () => {
		if (positional.length !== 1 || !positional[0]?.trim())
			throw new Error(`${command} requires exactly one ${command === "search" ? "quoted query" : "argument"}`);
		return positional[0];
	};
	const none = () => {
		if (positional.length > 0) throw new Error(`${command} does not accept positional arguments`);
	};
	const modalities = list("modality");
	if (modalities?.some((value) => !(SEMANTIC_MODALITIES as readonly string[]).includes(value)))
		throw new Error("Unknown --modality; expected text, image, audio or mixed");
	const kinds = list("kind");
	if (kinds?.some((value) => !(SEMANTIC_SOURCE_KINDS as readonly string[]).includes(value)))
		throw new Error("Unknown --kind; expected code, wiki, memory, evidence, inbox or recording");
	let request: SemanticCliRequest;
	switch (command) {
		case "configure":
			none();
			request = {
				command,
				connection: required("connection"),
				model: required("model"),
				assetIdentity: required("asset-identity"),
				qualify,
				...(background ? { background } : {}),
				...(modalities !== undefined ? { modalities: modalities as SemanticModality[] } : {}),
				...(get("projector-identity") ? { projectorIdentity: get("projector-identity") as string } : {}),
				...(get("profile") ? { profile: get("profile") as string } : {}),
			};
			break;
		case "inbox-add": {
			const scope = get("scope") ?? "project";
			if (scope !== "project" && scope !== "user") throw new Error("--scope must be project or user");
			request = { command, root: resolve(cwd, one()), id: required("id"), scope };
			break;
		}
		case "inbox-remove":
			request = { command, id: one() };
			break;
		case "inbox-preview":
			request = { command, root: resolve(cwd, one()) };
			break;
		case "refresh":
			none();
			request = { command, rebuild };
			break;
		case "reembed":
			none();
			request = { command, profile: required("profile"), ...(get("from") ? { from: get("from") as string } : {}) };
			break;
		case "search": {
			const rawLimit = get("limit") ?? "5";
			if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 20)
				throw new Error("--limit must be an integer from 1 to 20");
			const dates: { since?: string; until?: string } = {};
			for (const key of ["since", "until"] as const) {
				const date = get(key);
				if (date !== undefined) {
					if (
						!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(date) ||
						!Number.isFinite(Date.parse(date)) ||
						new Date(`${date.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== date.slice(0, 10)
					)
						throw new Error(`--${key} requires a valid ISO date`);
					// The index compares canonical UTC strings, and a date-only --until includes its whole UTC day.
					dates[key] = key === "until" && !date.includes("T") ? `${date}T23:59:59.999Z` : new Date(date).toISOString();
				}
			}
			if (dates.since && dates.until && Date.parse(dates.since) > Date.parse(dates.until))
				throw new Error("--since must not be after --until");
			request = {
				command,
				query: one(),
				limit: Number(rawLimit),
				...dates,
				...(kinds !== undefined ? { kinds } : {}),
				...(get("project") ? { project: get("project") as string } : {}),
				...(get("run") ? { run: get("run") as string } : {}),
				...(get("media-type") ? { mediaType: get("media-type") as string } : {}),
			};
			break;
		}
		default:
			none();
			request = { command: command as "status" | "inbox-list" | "qualify" };
	}
	return { request, json };
}

async function defaultContext(): Promise<Omit<SemanticCliContext, "signal">> {
	const [{ readStrictLayeredSettings }, { updateSettings }] = await Promise.all([
		import("../core/settings-layers.js"),
		import("../core/config.js"),
	]);
	const cwd = process.cwd();
	return { cwd, settings: readStrictLayeredSettings(cwd).settings, updateSettings };
}

type SemanticConfiguration = PancodeSettings["context"]["semantic"];
type AppOptions = { projectRoot: string; settings: PancodeSettings };
interface SemanticCliBridge {
	openSemanticApp(options: AppOptions): Promise<{ profile: { id: string }; profileIdentity: string }>;
	previewSemanticInbox(options: AppOptions, id: string): Promise<unknown>;
	refreshSemantic(options: AppOptions, signal?: AbortSignal): Promise<unknown>;
	reembedSemantic(options: AppOptions, signal?: AbortSignal): Promise<unknown>;
	reembedSemanticFrom?(options: AppOptions, oldProfileIdentity: string, signal?: AbortSignal): Promise<unknown>;
	searchSemantic(
		options: AppOptions,
		query: string,
		filters: {
			limit: number;
			kinds?: readonly SemanticSourceKind[];
			runId?: string;
			after?: string;
			before?: string;
			mediaType?: string;
		},
		signal?: AbortSignal,
	): Promise<unknown>;
	statusSemantic(options: AppOptions): Promise<unknown>;
	qualifySemantic(options: AppOptions): Promise<{ canaryFingerprint: string | null }>;
}

async function executeSemanticRequest(
	request: SemanticCliRequest,
	context: SemanticCliContext,
	bridge: SemanticCliBridge,
): Promise<unknown> {
	const projectRoot = realpathSync(context.cwd);
	const options = { projectRoot, settings: context.settings };
	const config = context.settings.context.semantic;
	context.signal.throwIfAborted();
	if (request.command === "configure") {
		const connection = context.settings.connections.find((entry) => entry.id === request.connection);
		if (!connection || !["llamacpp-embed", "litellm"].includes(connection.runtime))
			throw new Error("--connection must name a configured llama.cpp embedding or LiteLLM connection");
		if (request.profile && request.profile !== "embeddinggemma-2-q8-768")
			throw new Error("Only profile embeddinggemma-2-q8-768 is supported by this bridge");
		const modalities = [...new Set<SemanticModality>(request.modalities ?? ["text"])];
		if (!modalities.includes("text") || modalities.some((value) => !SEMANTIC_MODALITIES.includes(value)))
			throw new Error("--modality requires text and only qualified text/image/audio/mixed values");
		const currentEmbed = semanticEmbedTarget(context.settings);
		const embedTarget = formatRouteTarget({
			connection: request.connection,
			model: request.model,
			thinkingLevel: null,
		});
		const next: SemanticConfiguration = {
			enabled: true,
			assetIdentity: request.assetIdentity,
			projectorIdentity: request.projectorIdentity ?? null,
			// The canary is part of the profile identity: an unchanged recipe keeps its namespace and
			// qualification, while --qualify measures afresh.
			canaryFingerprint:
				!request.qualify &&
				currentEmbed?.connection === request.connection &&
				currentEmbed?.model === request.model &&
				config.assetIdentity === request.assetIdentity &&
				config.projectorIdentity === (request.projectorIdentity ?? null)
					? config.canaryFingerprint
					: null,
			modalities,
			background: request.background === true,
			inboxes: config.inboxes,
		};
		const proposed = structuredClone(context.settings);
		proposed.context.semantic = next;
		proposed.routes.embed = embedTarget;
		detachRouteLayers(proposed);
		if (request.qualify) {
			const qualified = await bridge.qualifySemantic({ projectRoot, settings: proposed });
			context.signal.throwIfAborted();
			next.canaryFingerprint = qualified.canaryFingerprint;
		}
		const saved = context.updateSettings((draft) => {
			draft.context.semantic = { ...next, inboxes: draft.context.semantic.inboxes };
			draft.routes.embed = embedTarget;
			detachRouteLayers(draft);
		});
		return { configuration: saved.context.semantic, route: embedTarget, qualified: request.qualify };
	}
	if (request.command === "status" && !config.enabled)
		return { enabled: false, configured: false, inboxes: config.inboxes };
	if (!config.enabled) throw new Error("Semantic indexing is disabled. Run pancode semantic configure first.");
	if (request.command === "inbox-list")
		return { inboxes: config.inboxes.filter((inbox) => inbox.scope === "global" || inbox.project === projectRoot) };
	if (request.command === "inbox-remove") {
		if (
			!config.inboxes.some(
				(inbox) => inbox.id === request.id && (inbox.scope === "global" || inbox.project === projectRoot),
			)
		)
			throw new Error("Inbox is not registered for this project");
		context.updateSettings((draft) => {
			const current = draft.context.semantic;
			const kept = current.inboxes.filter(
				(inbox) => !(inbox.id === request.id && (inbox.scope === "global" || inbox.project === projectRoot)),
			);
			// The check above reads the layered view, but only the user file is editable here.
			if (kept.length === current.inboxes.length)
				throw new Error(
					`Inbox ${request.id} is not in the user settings file; remove it from the project settings layer that defines it`,
				);
			current.inboxes = kept;
		});
		return { removed: request.id, refreshRequired: true };
	}
	if (request.command === "inbox-preview" || request.command === "inbox-add") {
		const root = realpathSync(request.root);
		if (!statSync(root).isDirectory()) throw new Error("Inbox root must be a directory");
		const id = request.command === "inbox-add" ? request.id : "pancode-cli-preview";
		if (request.command === "inbox-add" && config.inboxes.some((inbox) => inbox.id === id))
			throw new Error("Inbox id is already registered; remove it explicitly before replacing it");
		const registration: SemanticConfiguration["inboxes"][number] = {
			id,
			root,
			scope: request.command === "inbox-add" && request.scope === "user" ? "global" : "project",
			project: request.command === "inbox-add" && request.scope === "user" ? null : projectRoot,
		};
		const proposed = structuredClone(context.settings);
		proposed.context.semantic = { ...config, inboxes: [registration] };
		const preview = await bridge.previewSemanticInbox({ projectRoot, settings: proposed }, id);
		context.signal.throwIfAborted();
		if (request.command === "inbox-preview") return { preview };
		context.updateSettings((draft) => {
			const current = draft.context.semantic;
			if (current.inboxes.some((inbox) => inbox.id === id)) throw new Error("Inbox id was registered concurrently");
			current.inboxes.push(registration);
		});
		return { registration, preview, indexed: false };
	}
	if (request.command === "qualify") {
		const currentEmbed = semanticEmbedTarget(context.settings);
		const pinnedRecipe = JSON.stringify([
			currentEmbed?.connection ?? null,
			currentEmbed?.model ?? null,
			config.assetIdentity,
			config.projectorIdentity,
		]);
		const qualified = await bridge.qualifySemantic(options);
		context.signal.throwIfAborted();
		const saved = context.updateSettings((draft) => {
			const current = draft.context.semantic;
			const nextEmbed = semanticEmbedTarget(draft);
			if (
				JSON.stringify([
					nextEmbed?.connection ?? null,
					nextEmbed?.model ?? null,
					current.assetIdentity,
					current.projectorIdentity,
				]) !== pinnedRecipe
			)
				throw new Error("Semantic configuration changed during qualification; qualify the new recipe explicitly");
			current.canaryFingerprint = qualified.canaryFingerprint;
		});
		return { qualified: true, canaryFingerprint: saved.context.semantic.canaryFingerprint };
	}
	if (request.command === "refresh") {
		const refreshed = await bridge.refreshSemantic(options, context.signal);
		return request.rebuild && !semanticOperationIncomplete(refreshed)
			? { refresh: refreshed, reembed: await bridge.reembedSemantic(options, context.signal) }
			: refreshed;
	}
	if (request.command === "reembed") {
		const app = await bridge.openSemanticApp(options);
		if (request.profile !== app.profile.id && request.profile !== app.profileIdentity)
			throw new Error(
				"--profile must match the explicitly configured profile id or exact identity; configure a new recipe before offline reembedding",
			);
		if (request.from) {
			if (!/^[a-f0-9]{64}$/.test(request.from)) throw new Error("--from requires the old SHA-256 profile identity");
			if (!bridge.reembedSemanticFrom) throw new Error("Offline profile transfer is unavailable in this build");
			return bridge.reembedSemanticFrom(options, request.from, context.signal);
		}
		return bridge.reembedSemantic(options, context.signal);
	}
	if (request.command === "search") {
		if (request.project && request.project !== projectRoot)
			throw new Error("--project must match the current canonical project identity");
		const kinds = request.kinds as SemanticSourceKind[] | undefined;
		if (kinds?.some((kind) => !SEMANTIC_SOURCE_KINDS.includes(kind)))
			throw new Error("Unknown --kind; expected code, wiki, memory, evidence, inbox or recording");
		return bridge.searchSemantic(
			options,
			request.query,
			{
				limit: request.limit,
				...(kinds ? { kinds } : {}),
				...(request.run ? { runId: request.run } : {}),
				...(request.since ? { after: request.since } : {}),
				...(request.until ? { before: request.until } : {}),
				...(request.mediaType ? { mediaType: request.mediaType } : {}),
			},
			context.signal,
		);
	}
	return bridge.statusSemantic(options);
}

async function defaultExecutor(): Promise<SemanticCliExecutor> {
	// The composition bridge is loaded only for an explicit operation, keeping startup and help scan-free.
	const bridge = await import("../domains/semantic/index.js");
	return (request, context) => executeSemanticRequest(request, context, bridge);
}

function semanticOperationIncomplete(result: unknown): boolean {
	if (result === null || typeof result !== "object") return false;
	const value = result as Record<string, unknown>;
	return (
		value.complete === false || ["result", "refresh", "reembed"].some((key) => semanticOperationIncomplete(value[key]))
	);
}

export async function runSemanticCommand(argv: readonly string[], dependencies: Dependencies = {}): Promise<number> {
	const out = dependencies.writeOut ?? ((text: string) => process.stdout.write(text));
	const errorOut = dependencies.writeError ?? ((text: string) => process.stderr.write(text));
	if (helpRequested(argv)) {
		out(SEMANTIC_HELP);
		return 0;
	}
	let parsed: ReturnType<typeof parseSemanticArgs>;
	try {
		parsed = parseSemanticArgs(argv, process.cwd());
	} catch (error) {
		errorOut(`error: ${error instanceof Error ? error.message : String(error)}\n${SEMANTIC_HELP}`);
		return 2;
	}
	const controller = new AbortController();
	const cancel = () => controller.abort();
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	try {
		const context = await (dependencies.loadContext ?? defaultContext)();
		const execute = dependencies.execute ?? (await defaultExecutor());
		controller.signal.throwIfAborted();
		// A resolved execute already committed its effect, such as a saved configure, so only a
		// rejection reports cancellation.
		const result = await execute(parsed.request, { ...context, signal: controller.signal });
		out(`${JSON.stringify(result ?? null, null, parsed.json ? undefined : 2)}\n`);
		if (semanticOperationIncomplete(result)) {
			errorOut(
				"error: Semantic indexing incomplete; inspect failed, pending and unsupported source states in the result.\n",
			);
			return 1;
		}
		return 0;
	} catch (error) {
		errorOut(
			`error: ${controller.signal.aborted ? "Semantic operation canceled" : error instanceof Error ? error.message : String(error)}\n`,
		);
		return controller.signal.aborted ? 130 : 1;
	} finally {
		process.removeListener("SIGINT", cancel);
		process.removeListener("SIGTERM", cancel);
	}
}
