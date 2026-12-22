// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import chalk from "chalk";
import { loadDomains } from "../core/domain-loader.js";
import { formatCount } from "../core/format-time.js";
import { ConfigDomainModule } from "../domains/config/module.js";
import { ensurePancodeState } from "../domains/install/index.js";
import type { ConnectionStatus, ProvidersContract } from "../domains/providers/contract.js";
import type { PassiveLocalCandidate } from "../domains/providers/index.js";
import {
	modelCandidatesForStatus,
	modelListNoteForStatus,
	readPassiveLocalModels,
	resolveModelCapabilities,
	resolveRouteLimits,
	resolveRuntimeConnection,
} from "../domains/providers/index.js";
import { ProvidersDomainModule } from "../domains/providers/module.js";
import type { CapabilityFlags } from "../domains/providers/types/capability-flags.js";
import { printError } from "./argv.js";
import { parseCommandFlags } from "./lib/flags.js";
import { helpRequested } from "./lib/help.js";

interface ModelRow {
	connectionId: string;
	runtimeId: string;
	modelId: string | null;
	label?: string;
	createdAt?: string;
	source: string;
	caps: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	/** The thinking levels the route offers, from the resolution ACP advertises; absent when the route does not resolve. */
	thinkingLevels?: string[];
	state: string | null;
	/** Present when this connection's list is not the provider's live answer: what it is instead, and why. */
	note?: string;
}

const HELP = `pancode models [<search>] [--connection <id>] [--json] [--offline]

List the models each configured connection serves. A connection whose provider lists
its models live is asked; when it cannot be asked or does not answer, the list
is the cached list or the provider catalog, with a note saying why. In an attended
terminal without --json, --offline, or --connection, also show candidate IDs from
detected unconfigured local servers.

Options:
  --offline   use cached/configured/catalog model hints without probing connections
`;

interface ModelArgs {
	json: boolean;
	offline: boolean;
	connection?: string;
	search?: string;
}

function parseModelArgs(args: ReadonlyArray<string>): ModelArgs {
	const parsed = parseCommandFlags(args, {
		json: { kind: "boolean" },
		offline: { kind: "boolean" },
		connection: { kind: "value" },
	});
	if (!parsed.ok) throw new Error(parsed.message);
	if (parsed.flags.connection !== undefined && parsed.flags.connection.length === 0) {
		throw new Error("--connection requires a value");
	}
	if (parsed.positional.length > 1) throw new Error("models accepts at most one search term");
	return {
		json: parsed.flags.json === true,
		offline: parsed.flags.offline === true,
		...(parsed.flags.connection !== undefined ? { connection: parsed.flags.connection } : {}),
		...(parsed.positional[0] !== undefined ? { search: parsed.positional[0] } : {}),
	};
}

export async function runModelsCommand(args: ReadonlyArray<string>): Promise<number> {
	if (helpRequested(args)) {
		process.stdout.write(HELP);
		return 0;
	}
	let parsed: ModelArgs;
	try {
		parsed = parseModelArgs(args);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		process.stderr.write(HELP);
		return 2;
	}

	ensurePancodeState();
	const loaded = await loadDomains([ConfigDomainModule, ProvidersDomainModule]);
	const providers = loaded.getContract("providers");
	if (!providers) {
		process.stderr.write("models: provider domain not loaded\n");
		await loaded.stop();
		return 1;
	}
	// Run the passive loopback scan in parallel with configured probes only in attended table listings (#66).
	const passivePromise: Promise<PassiveLocalCandidate[]> = shouldScanPassiveLocal(parsed)
		? readPassiveLocalModels(providers.list().map((entry) => entry.connection.url)).catch(() => [])
		: Promise.resolve([]);
	if (!parsed.offline) {
		try {
			await providers.probeAllLive();
		} catch (err) {
			process.stderr.write(`models: live probe failed: ${err instanceof Error ? err.message : String(err)}\n`);
		}
	}
	const entries = providers.list();
	if (parsed.connection !== undefined && !entries.some((e) => e.connection.id === parsed.connection)) {
		printError(`no connection with id ${parsed.connection}. ${connectionCount(entries.length)} configured.`);
		await loaded.stop();
		return 2;
	}
	const filtered = parsed.connection ? entries.filter((e) => e.connection.id === parsed.connection) : entries;
	const rows = collectRows(filtered, providers).filter((row) => matchesSearch(row, parsed.search));
	const detected = (await passivePromise).filter((row) => matchesDetectedSearch(row, parsed.search));

	if (parsed.json) {
		process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
	} else if (rows.length === 0 && detected.length === 0) {
		process.stdout.write(`${emptyModelsMessage(parsed, entries.length, filtered.length)}\n`);
	} else {
		if (rows.length > 0) renderRows(rows);
		if (detected.length > 0) {
			if (rows.length > 0) process.stdout.write("\n");
			renderDetectedRows(detected);
		}
	}
	await loaded.stop();
	return 0;
}

function shouldScanPassiveLocal(parsed: ModelArgs): boolean {
	if (parsed.json || parsed.offline || parsed.connection !== undefined) return false;
	if (process.env.PANCODE_INTERACTIVE === "0") return false;
	return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

function collectRows(entries: ReadonlyArray<ConnectionStatus>, providers: ProvidersContract): ModelRow[] {
	const rows: ModelRow[] = [];
	for (const status of entries) {
		const runtimeId = status.runtime?.id ?? status.connection.runtime;
		const candidates = modelCandidatesForStatus(status);
		const note = modelListNoteForStatus(status);
		if (candidates.length === 0) {
			const caps = resolveRowCapabilities(status, status.connection.defaultModel ?? null, providers);
			rows.push({
				connectionId: status.connection.id,
				runtimeId,
				modelId: null,
				source: status.discoveredModelsSource ?? "none",
				state: null,
				...formatCapabilities(caps),
			});
			continue;
		}
		for (const candidate of candidates) {
			const modelId = candidate.id;
			const caps = resolveRowCapabilities(status, modelId, providers);
			const thinkingLevels = routeThinkingLevels(status, modelId, providers);
			rows.push({
				connectionId: status.connection.id,
				runtimeId,
				modelId,
				...(candidate.label ? { label: candidate.label } : {}),
				...(candidate.createdAt ? { createdAt: candidate.createdAt } : {}),
				source: candidate.source,
				state: candidate.loadState ?? null,
				...formatCapabilities(caps),
				...(thinkingLevels ? { thinkingLevels } : {}),
				...(note ? { note } : {}),
			});
		}
	}
	return rows;
}

/** What a run on this model resolves: a limit nothing reports is unknown here too, never the runtime's default. */
function resolveRowCapabilities(
	status: ConnectionStatus,
	modelId: string | null,
	providers: ProvidersContract,
): CapabilityFlags {
	const { connection, runtime } = status;
	const caps = resolveModelCapabilities(status, modelId, providers.knowledgeBase, {
		detectedReasoning: modelId ? providers.getDetectedReasoning(connection.id, modelId) : null,
	});
	if (!runtime) return caps;
	return { ...caps, ...resolveRouteLimits(connection, status, runtime, modelId ?? "", providers.knowledgeBase).limits };
}

/**
 * The thinking levels a route offers, resolved as ACP resolves its thinking options (bt-20 papercut 1); a connection only
 * dispatch can drive resolves for dispatch.
 */
function routeThinkingLevels(
	status: ConnectionStatus,
	modelId: string,
	providers: ProvidersContract,
): string[] | undefined {
	for (const use of ["orchestrator", "dispatch"] as const) {
		const resolved = resolveRuntimeConnection(providers, {
			connectionId: status.connection.id,
			wireModelId: modelId,
			use,
		});
		if (resolved.ok) return [...resolved.connection.modelRuntime.thinking.supportedLevels];
	}
	return undefined;
}

function formatCapabilities(c: CapabilityFlags): Pick<ModelRow, "caps" | "contextWindow" | "maxTokens" | "reasoning"> {
	return {
		caps: capabilityBadges(c),
		contextWindow: c.contextWindow,
		maxTokens: c.maxTokens,
		reasoning: c.reasoning,
	};
}

export function capabilityBadges(caps: CapabilityFlags): string {
	const badge = (on: boolean, letter: string): string => (on ? letter : "-");
	return [
		badge(caps.chat, "C"),
		badge(caps.tools, "T"),
		badge(caps.reasoning, "R"),
		badge(caps.vision, "V"),
		badge(caps.embeddings, "E"),
		badge(caps.rerank, "K"),
		badge(caps.fim, "F"),
	].join("");
}

function compactTokenCount(value: number): string {
	return Number.isFinite(value) && value > 0 ? formatCount(value) : "-";
}

function emptyModelsMessage(
	args: Pick<ModelArgs, "search" | "connection">,
	configuredConnections: number,
	matchedConnections: number,
): string {
	if (configuredConnections === 0) {
		return "no connections configured; run `pancode configure` to add one.";
	}
	if (args.connection !== undefined && matchedConnections === 0) {
		return `no connection with id ${args.connection}. ${connectionCount(configuredConnections)} configured.`;
	}
	if (args.search !== undefined) {
		return `no models matched "${args.search}" across ${connectionCount(matchedConnections)}.`;
	}
	return `no models found across ${connectionCount(matchedConnections)}.`;
}

function connectionCount(n: number): string {
	return `${n} connection${n === 1 ? "" : "s"}`;
}

const MODEL_ID_WIDTH_CAP = 56;
const COLUMN_GAP = "  ";

function truncateModelId(id: string): string {
	if (id.length <= MODEL_ID_WIDTH_CAP) return id;
	return `${id.slice(0, MODEL_ID_WIDTH_CAP - 3)}...`;
}

function modelTableLines(rows: ReadonlyArray<ModelRow>): string[] {
	const includeState = rows.some((row) => row.state !== null && row.state !== "");
	const includeLabel = rows.some((row) => row.label && row.label !== row.modelId);
	const headers = includeState
		? [
				"connection",
				"runtime",
				"model",
				...(includeLabel ? ["label"] : []),
				"source",
				"state",
				"caps",
				"ctx",
				"max",
				"thinking",
			]
		: ["connection", "runtime", "model", ...(includeLabel ? ["label"] : []), "source", "caps", "ctx", "max", "thinking"];
	const cells = rows.map((row) => {
		const base = [row.connectionId, row.runtimeId, truncateModelId(row.modelId ?? "(no models)")];
		if (includeLabel) base.push(row.label ?? "-");
		base.push(row.source);
		if (includeState) base.push(row.state ?? "-");
		base.push(
			row.caps,
			compactTokenCount(row.contextWindow),
			compactTokenCount(row.maxTokens),
			row.thinkingLevels?.join(",") || "-",
		);
		return base;
	});
	const widths = headers.map((h, col) => Math.max(h.length, ...cells.map((cell) => cell[col]?.length ?? 0)));
	const formatLine = (values: ReadonlyArray<string>): string =>
		values
			.map((value, col) => value.padEnd(widths[col] ?? 0))
			.join(COLUMN_GAP)
			.trimEnd();
	const notes = new Map<string, string>();
	for (const row of rows) if (row.note && !notes.has(row.connectionId)) notes.set(row.connectionId, row.note);
	const noteLines = [...notes].map(([connectionId, note]) => `${connectionId}: ${note}`);
	return [formatLine(headers), ...cells.map(formatLine), ...(noteLines.length > 0 ? ["", ...noteLines] : [])];
}

function renderRows(rows: ReadonlyArray<ModelRow>): void {
	const [header, ...body] = modelTableLines(rows);
	process.stdout.write(`${chalk.bold(header ?? "")}\n`);
	for (const line of body) {
		process.stdout.write(`${line}\n`);
	}
}

function detectedTableLines(rows: ReadonlyArray<PassiveLocalCandidate>): string[] {
	const headers = ["URL", "RUNTIME", "MODEL"];
	const cells = rows.map((row) => [row.url, row.runtimeId, row.modelId]);
	const widths = headers.map((h, col) => Math.max(h.length, ...cells.map((cell) => cell[col]?.length ?? 0)));
	const formatLine = (values: ReadonlyArray<string>): string =>
		values
			.map((value, col) => value.padEnd(widths[col] ?? 0))
			.join(COLUMN_GAP)
			.trimEnd();
	return [formatLine(headers), ...cells.map(formatLine)];
}

function renderDetectedRows(rows: ReadonlyArray<PassiveLocalCandidate>): void {
	const [header, ...body] = detectedTableLines(rows);
	process.stdout.write(`${chalk.bold("Detected, not configured")}\n`);
	process.stdout.write(`${chalk.bold(header ?? "")}\n`);
	for (const line of body) {
		process.stdout.write(`${line}\n`);
	}
}

function matchesSearch(row: ModelRow, search: string | undefined): boolean {
	if (!search) return true;
	const needle = search.toLowerCase();
	return (
		row.connectionId.toLowerCase().includes(needle) ||
		row.runtimeId.toLowerCase().includes(needle) ||
		(row.modelId ?? "").toLowerCase().includes(needle) ||
		(row.state ?? "").toLowerCase().includes(needle)
	);
}

function matchesDetectedSearch(row: PassiveLocalCandidate, search: string | undefined): boolean {
	if (!search) return true;
	const needle = search.toLowerCase();
	return (
		row.url.toLowerCase().includes(needle) ||
		row.runtimeId.toLowerCase().includes(needle) ||
		row.modelId.toLowerCase().includes(needle)
	);
}
