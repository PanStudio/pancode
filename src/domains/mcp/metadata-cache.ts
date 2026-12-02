// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Persisted tool catalogs for declared local MCP servers.
 *
 * A server's tool list is machine state, not operator policy: it costs a
 * process launch and a handshake to learn, and it is the same answer every
 * session until the declaration or the server changes. Keeping the last
 * successful listing on disk lets the gateway answer find and describe without
 * launching anything, which is the only way an unrestricted find can stay
 * honest about what a session offers without spawning every trusted server to
 * produce that answer.
 *
 * A catalog is a snapshot and nothing more. It confers no authority: trust is
 * resolved from the trust file on every session, never read back from here, and
 * a call still validates against the live listing. Nothing that runs a server
 * is written here either, so a readable cache file cannot reconstruct a launch.
 */

import path from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeCacheDir } from "../../core/xdg.js";
import { MCP_INSTRUCTIONS_BYTES } from "./client-init.js";
import { MCP_TOOL_LIST_CAP } from "./client-tools.js";
import type { McpServerScope } from "./config.js";
import { readBoundedFileText } from "./config.js";
import { MCP_EVENT_LIST_CAP, type McpEventDescriptor } from "./events.js";
import { MCP_PROMPT_LIST_CAP } from "./resources.js";
import type { McpToolDescriptor } from "./tool-results.js";

const MCP_METADATA_CACHE_VERSION = 1;

/**
 * How long a catalog is used before a live listing has to produce it again.
 * A day matches `CONNECTION_MODEL_CACHE_TTL_MS`, which solves the same problem for
 * provider model lists, and keeps a server that quietly gained or lost tools
 * from staying wrong across a week of sessions. A modern server's own `ttlMs`
 * only marks the catalog stale sooner (`mcpCatalogStale`); it never lengthens this.
 */
export const MCP_METADATA_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;

/** Public decode limits; a file past any of them is a miss, never a partial read. */
export const MCP_METADATA_CACHE_CAPS = Object.freeze({
	/** 500 tools at a generous 2 KiB of schema each, with headroom. */
	fileBytes: 2 * 1024 * 1024,
	tools: MCP_TOOL_LIST_CAP,
	events: MCP_EVENT_LIST_CAP,
	toolNameBytes: 512,
	descriptionBytes: 8 * 1024,
	schemaBytes: 64 * 1024,
	/** The client keeps at most MCP_INSTRUCTIONS_BYTES plus its truncation marker. */
	instructionsBytes: MCP_INSTRUCTIONS_BYTES + 64,
	prompts: MCP_PROMPT_LIST_CAP,
	promptArguments: 32,
	promptTextBytes: 1024,
});

const CACHE_SUBDIRECTORY = "mcp-catalogs";

/**
 * What a catalog belongs to. `mcpServerDigest()` covers the declaration's own
 * fields but a project-scope `cwd` is repository-relative, so two checkouts of
 * one repository produce identical digests for different processes on disk.
 * Binding the canonical project root and the resolved execution directory as
 * well keeps those two checkouts from sharing a catalog.
 */
export interface McpCatalogIdentity {
	projectRoot: string;
	scope: McpServerScope;
	/** The config file that declares the server. */
	declarationPath: string;
	serverId: string;
	/** sha256 of the canonical declaration, from `mcpServerDigest()`. */
	digest: string;
	/** Absolute working directory the server would start in. */
	cwd: string;
}

/** One tool as the gateway needs it offline: enough to list and to describe, never to authorize. */
export interface McpCachedTool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	annotations?: Record<string, unknown> | null;
}

/** One prompt as a slash command needs it before the server runs: its name, its words and its arguments. */
export interface McpCachedPrompt {
	name: string;
	title?: string;
	description: string;
	arguments: Array<{ name: string; description: string; required: boolean }>;
}

/** The server's prompt list as of its listing. */
export interface McpCachedPrompts {
	prompts: McpCachedPrompt[];
	truncated: boolean;
	/** When this prompt list was observed; defaults to the catalog's `observedAt` when omitted. */
	observedAt?: string;
	/** The freshness `prompts/list` gave, modern era only; past it the list is stale, never a miss. */
	ttlMs?: number;
}

/** One MCP Events event type as discovery shows it offline; subscribing always lists it live again. */
export interface McpCachedEvent {
	name: string;
	description: string;
	delivery: string[];
	inputSchema: Record<string, unknown>;
}
export interface McpServerCatalog extends McpCatalogIdentity {
	version: typeof MCP_METADATA_CACHE_VERSION;
	/**
	 * The listing that produced this catalog stopped at the client's tool or
	 * page cap, so the server offers more than is recorded here. Carried so a
	 * known-partial catalog never reads back as a complete one.
	 */
	truncated: boolean;
	observedAt: string;
	/**
	 * The freshness the server gave the listing, modern era only. Absent for a
	 * legacy listing, which is fresh until MCP_METADATA_CACHE_TTL_MS; 0 means
	 * the catalog is stale at once (MCP 2026-07-28 server/utilities/caching).
	 */
	ttlMs?: number;
	/** The server's own guidance, shown as server-written text beside its tools. */
	instructions?: string;
	/** The server declared the resources capability. */
	resources?: true;
	/** How many resources and templates its last resources/list gave. */
	resourceCount?: McpResourceCount;
	/** The server declared the completions capability. */
	completions?: true;
	/** The server offered the experimental MCP files extension. */
	files?: true;
	/** Present when the server declared prompts and listed them. */
	prompts?: McpCachedPrompts;
	tools: McpCachedTool[];
	/** Event types the server listed through MCP Events; absent when it offers none. */
	events?: McpCachedEvent[];
}

export interface McpCatalogOptions {
	/** Override of the PanCode cache directory. */
	cacheDir?: string;
	nowMs?: number;
	ttlMs?: number;
}

/**
 * The file name covers only the parts of the identity that say *which server in
 * which project*. The digest and cwd are verified from the file body instead,
 * so a changed declaration replaces its own catalog rather than stranding the
 * old one on disk forever.
 */
function catalogKey(identity: McpCatalogIdentity): string {
	const canonical = JSON.stringify([identity.projectRoot, identity.scope, identity.declarationPath, identity.serverId]);
	return sha256Hex(canonical).slice(0, 32);
}

export function mcpCatalogFilePath(identity: McpCatalogIdentity, subdirectory: string, cacheDir?: string): string {
	return path.join(cacheDir ?? pancodeCacheDir(), subdirectory, `${catalogKey(identity)}.json`);
}

/** One file per declared server, so two sessions refreshing different servers never overwrite each other. */
export function mcpCatalogPath(identity: McpCatalogIdentity, cacheDir?: string): string {
	return mcpCatalogFilePath(identity, CACHE_SUBDIRECTORY, cacheDir);
}

/** Build the identity, version, truncation, and timestamp envelope shared by MCP server and skill catalogs. */
export function mcpCatalogEnvelope<V extends number>(
	identity: McpCatalogIdentity,
	version: V,
	truncated: boolean,
	nowMs?: number,
): McpCatalogIdentity & { version: V; truncated: boolean; observedAt: string } {
	return {
		version,
		projectRoot: identity.projectRoot,
		scope: identity.scope,
		declarationPath: identity.declarationPath,
		serverId: identity.serverId,
		digest: identity.digest,
		cwd: identity.cwd,
		truncated,
		observedAt: new Date(nowMs ?? Date.now()).toISOString(),
	};
}

/** Decode the identity, version, truncation, and timestamp envelope shared by MCP server and skill catalogs. */
export function decodeMcpCatalogEnvelope<V extends number>(
	value: Record<string, unknown>,
	expectedVersion: V,
): (McpCatalogIdentity & { version: V; truncated: boolean; observedAt: string }) | null {
	if (value.version !== expectedVersion) return null;
	for (const field of ["projectRoot", "declarationPath", "serverId", "digest", "cwd", "observedAt"]) {
		const entry = value[field];
		if (typeof entry !== "string" || entry.length === 0) return null;
	}
	if (value.scope !== "user" && value.scope !== "project" && value.scope !== "plugin") return null;
	if (typeof value.truncated !== "boolean") return null;
	if (!Number.isFinite(Date.parse(value.observedAt as string))) return null;
	return {
		version: expectedVersion,
		projectRoot: value.projectRoot as string,
		scope: value.scope,
		declarationPath: value.declarationPath as string,
		serverId: value.serverId as string,
		digest: value.digest as string,
		cwd: value.cwd as string,
		truncated: value.truncated,
		observedAt: value.observedAt as string,
	};
}

/** Read, decode, identity-check, and TTL-check one cached MCP catalog file, or return null on any miss. */
export function readMcpCatalogFile<T extends McpCatalogIdentity & { observedAt: string }>(
	file: string,
	identity: McpCatalogIdentity,
	maxBytes: number,
	decode: (value: unknown) => T | null,
	options: Pick<McpCatalogOptions, "nowMs" | "ttlMs"> = {},
): T | null {
	const read = readBoundedFileText(file, maxBytes);
	if (!read.ok) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(read.text) as unknown;
	} catch {
		// Malformed catalog JSON is treated as a cache miss.
		return null;
	}
	const catalog = decode(parsed);
	if (catalog === null) return null;
	if (
		catalog.projectRoot !== identity.projectRoot ||
		catalog.scope !== identity.scope ||
		catalog.declarationPath !== identity.declarationPath ||
		catalog.serverId !== identity.serverId ||
		catalog.digest !== identity.digest ||
		catalog.cwd !== identity.cwd
	) {
		return null;
	}
	const observedMs = Date.parse(catalog.observedAt);
	const nowMs = options.nowMs ?? Date.now();
	const ttlMs = options.ttlMs ?? MCP_METADATA_CACHE_TTL_MS;
	if (observedMs > nowMs || nowMs - observedMs >= ttlMs) return null;
	return catalog;
}

/** Serialize, size-check, and atomically write one cached MCP catalog file; returns false on cap or I/O failure. */
export function writeMcpCatalogFile(
	identity: McpCatalogIdentity,
	subdirectory: string,
	maxBytes: number,
	catalog: unknown,
	cacheDir?: string,
): boolean {
	const text = `${JSON.stringify(catalog, null, 2)}\n`;
	if (Buffer.byteLength(text, "utf8") > maxBytes) return false;
	try {
		safeResourceWrite(mcpCatalogFilePath(identity, subdirectory, cacheDir), text, { encoding: "utf8", mode: 0o600 });
		return true;
	} catch {
		// A cache write failure must never fail the live listing that produced it.
		return false;
	}
}

function decodeTool(value: unknown): McpCachedTool | null {
	if (!isRecord(value)) return null;
	const { name, description, inputSchema } = value;
	if (typeof name !== "string" || name.length === 0) return null;
	if (Buffer.byteLength(name, "utf8") > MCP_METADATA_CACHE_CAPS.toolNameBytes) return null;
	if (typeof description !== "string") return null;
	if (Buffer.byteLength(description, "utf8") > MCP_METADATA_CACHE_CAPS.descriptionBytes) return null;
	if (!isRecord(inputSchema)) return null;
	if (Buffer.byteLength(JSON.stringify(inputSchema), "utf8") > MCP_METADATA_CACHE_CAPS.schemaBytes) return null;
	const annotations = value.annotations;
	if (annotations !== undefined && annotations !== null && !isRecord(annotations)) return null;
	if (
		isRecord(annotations) &&
		Buffer.byteLength(JSON.stringify(annotations), "utf8") > MCP_METADATA_CACHE_CAPS.schemaBytes
	)
		return null;
	const hints = isRecord(annotations)
		? Object.fromEntries(
				["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"].flatMap((key) =>
					typeof annotations[key] === "boolean" ? [[key, annotations[key]]] : [],
				),
			)
		: {};
	return { name, description, inputSchema, ...(Object.keys(hints).length === 0 ? {} : { annotations: hints }) };
}

function boundedText(value: unknown, required: boolean): value is string {
	if (typeof value !== "string") return false;
	if (required && value.length === 0) return false;
	return Buffer.byteLength(value, "utf8") <= MCP_METADATA_CACHE_CAPS.promptTextBytes;
}

function decodePrompt(value: unknown): McpCachedPrompt | null {
	if (!isRecord(value) || !boundedText(value.name, true) || !boundedText(value.description, false)) return null;
	if (value.title !== undefined && !boundedText(value.title, true)) return null;
	if (!Array.isArray(value.arguments) || value.arguments.length > MCP_METADATA_CACHE_CAPS.promptArguments) return null;
	const args: McpCachedPrompt["arguments"] = [];
	for (const entry of value.arguments) {
		if (!isRecord(entry) || !boundedText(entry.name, true) || !boundedText(entry.description, false)) return null;
		if (typeof entry.required !== "boolean") return null;
		args.push({ name: entry.name, description: entry.description, required: entry.required });
	}
	return {
		name: value.name,
		...(typeof value.title === "string" ? { title: value.title } : {}),
		description: value.description,
		arguments: args,
	};
}

/** Decode a bounded array of catalog items, rejecting any invalid entry or duplicate key. */
export function decodeUniqueList<T>(
	raw: unknown,
	max: number,
	decode: (entry: unknown) => T | null,
	keyOf: (item: T) => string,
): T[] | null {
	if (!Array.isArray(raw) || raw.length > max) return null;
	const items: T[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const item = decode(entry);
		if (item === null) return null;
		const key = keyOf(item);
		if (seen.has(key)) return null;
		seen.add(key);
		items.push(item);
	}
	return items;
}

function decodePrompts(value: unknown): McpCachedPrompts | null {
	if (!isRecord(value) || typeof value.truncated !== "boolean") return null;
	const { ttlMs, observedAt } = value;
	if (ttlMs !== undefined && (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 0)) return null;
	if (observedAt !== undefined && (typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))))
		return null;
	const prompts = decodeUniqueList(value.prompts, MCP_METADATA_CACHE_CAPS.prompts, decodePrompt, (p) => p.name);
	if (prompts === null) return null;
	return {
		prompts,
		truncated: value.truncated,
		...(observedAt === undefined ? {} : { observedAt }),
		...(ttlMs === undefined ? {} : { ttlMs }),
	};
}

function decodeEvent(value: unknown): McpCachedEvent | null {
	if (!isRecord(value)) return null;
	const { name, description, delivery, inputSchema } = value;
	if (typeof name !== "string" || name.length === 0) return null;
	if (Buffer.byteLength(name, "utf8") > MCP_METADATA_CACHE_CAPS.toolNameBytes) return null;
	if (typeof description !== "string") return null;
	if (Buffer.byteLength(description, "utf8") > MCP_METADATA_CACHE_CAPS.descriptionBytes) return null;
	if (!Array.isArray(delivery) || delivery.length === 0 || delivery.length > 3) return null;
	if (!delivery.every((mode) => mode === "poll" || mode === "push" || mode === "webhook")) return null;
	if (!isRecord(inputSchema)) return null;
	if (Buffer.byteLength(JSON.stringify(inputSchema), "utf8") > MCP_METADATA_CACHE_CAPS.schemaBytes) return null;
	return { name, description, delivery: [...delivery] as string[], inputSchema };
}
/** Decode a whole file or reject it. A single bad tool fails the catalog: half a listing is not a listing. */
export interface McpResourceCount {
	resources: number;
	templates: number;
	truncated?: true;
}

function decodeResourceCount(value: unknown): McpResourceCount | null {
	if (!isRecord(value)) return null;
	const { resources, templates, truncated } = value;
	const count = (entry: unknown): entry is number => Number.isSafeInteger(entry) && (entry as number) >= 0;
	if (!count(resources) || !count(templates) || (truncated !== undefined && truncated !== true)) return null;
	return { resources, templates, ...(truncated === true ? { truncated } : {}) };
}

function decodeCatalog(value: unknown): McpServerCatalog | null {
	if (!isRecord(value)) return null;
	const envelope = decodeMcpCatalogEnvelope(value, MCP_METADATA_CACHE_VERSION);
	if (envelope === null) return null;
	const { ttlMs, instructions } = value;
	if (ttlMs !== undefined && (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 0)) return null;
	if (
		instructions !== undefined &&
		(typeof instructions !== "string" ||
			Buffer.byteLength(instructions, "utf8") > MCP_METADATA_CACHE_CAPS.instructionsBytes)
	)
		return null;
	if (value.resources !== undefined && value.resources !== true) return null;
	if (value.completions !== undefined && value.completions !== true) return null;
	if (value.files !== undefined && value.files !== true) return null;
	const resourceCount = value.resourceCount === undefined ? undefined : decodeResourceCount(value.resourceCount);
	if (resourceCount === null) return null;
	const prompts = value.prompts === undefined ? undefined : decodePrompts(value.prompts);
	if (prompts === null) return null;
	const tools = decodeUniqueList(value.tools, MCP_METADATA_CACHE_CAPS.tools, decodeTool, (t) => t.name);
	if (tools === null) return null;
	const events =
		value.events === undefined
			? undefined
			: decodeUniqueList(value.events, MCP_METADATA_CACHE_CAPS.events, decodeEvent, (e) => e.name);
	if (events === null) return null;
	return {
		...envelope,
		...(ttlMs === undefined ? {} : { ttlMs }),
		...(instructions === undefined ? {} : { instructions }),
		...(value.resources === true ? { resources: true as const } : {}),
		...(resourceCount === undefined ? {} : { resourceCount }),
		...(value.completions === true ? { completions: true as const } : {}),
		...(value.files === true ? { files: true as const } : {}),
		...(prompts === undefined ? {} : { prompts }),
		tools,
		...(events === undefined ? {} : { events }),
	};
}

/**
 * The last recorded catalog for this exact declaration, or null.
 *
 * Malformed, oversized, version-mismatched, identity-mismatched, future-dated
 * and expired files are all the same answer: a miss. There is no degraded hit,
 * because every caller of a degraded hit would have to decide separately
 * whether to trust it.
 */
export function readMcpServerCatalog(
	identity: McpCatalogIdentity,
	options: McpCatalogOptions = {},
): McpServerCatalog | null {
	let file: string;
	try {
		file = mcpCatalogFilePath(identity, CACHE_SUBDIRECTORY, options.cacheDir);
	} catch {
		// A cache root that cannot be made is a missing catalog, as an unwritable one is a skipped write.
		return null;
	}
	return readMcpCatalogFile(file, identity, MCP_METADATA_CACHE_CAPS.fileBytes, decodeCatalog, options);
}

/**
 * The server's own `ttlMs` has passed. A stale catalog still answers discovery,
 * labelled stale, because discovery never launches a server to fetch it again;
 * the next live connection lists the tools again, and a call is checked against
 * that live listing, never against this catalog.
 */
export function mcpCatalogStale(catalog: McpServerCatalog, nowMs: number = Date.now()): boolean {
	return catalog.ttlMs !== undefined && nowMs - Date.parse(catalog.observedAt) >= catalog.ttlMs;
}

/** The prompt list's own `ttlMs` (or the cache TTL for carried-over prompts) has passed: still shown, labelled stale. */
export function mcpPromptsStale(catalog: McpServerCatalog, nowMs: number = Date.now()): boolean {
	if (catalog.prompts === undefined) return false;
	const observedAt = catalog.prompts.observedAt ?? catalog.observedAt;
	const ttlMs = catalog.prompts.ttlMs ?? MCP_METADATA_CACHE_TTL_MS;
	return nowMs - Date.parse(observedAt) >= ttlMs;
}

function cappedTtl(ttlMs: number | undefined): { ttlMs?: number } {
	return ttlMs === undefined ? {} : { ttlMs: Math.min(MCP_METADATA_CACHE_TTL_MS, Math.max(0, Math.floor(ttlMs))) };
}

/** A prompt as the writer takes it: a live descriptor, or the recorded one carried over. */
interface McpPromptRecord {
	name: string;
	title?: string | null;
	description: string;
	arguments: ReadonlyArray<{ name: string; description: string; required: boolean }>;
}

/** A prompt the decoder would reject is dropped and the list marked truncated, as with tools. */
function encodePrompts(listing: {
	prompts: ReadonlyArray<McpPromptRecord>;
	truncated: boolean;
	observedAt?: string;
	ttlMs?: number;
}): McpCachedPrompts {
	const prompts: McpCachedPrompt[] = [];
	const seen = new Set<string>();
	for (const prompt of listing.prompts.slice(0, MCP_METADATA_CACHE_CAPS.prompts)) {
		const encoded = decodePrompt({
			name: prompt.name,
			...(typeof prompt.title === "string" ? { title: prompt.title } : {}),
			description: prompt.description,
			arguments: prompt.arguments.map((entry) => ({
				name: entry.name,
				description: entry.description,
				required: entry.required,
			})),
		});
		if (encoded === null || seen.has(encoded.name)) continue;
		seen.add(encoded.name);
		prompts.push(encoded);
	}
	return {
		prompts,
		truncated: listing.truncated || prompts.length !== listing.prompts.length,
		...(typeof listing.observedAt === "string" && Number.isFinite(Date.parse(listing.observedAt))
			? { observedAt: listing.observedAt }
			: {}),
		...cappedTtl(listing.ttlMs),
	};
}

/**
 * Replace one server's catalog atomically. Returns false rather than throwing:
 * a cache that cannot be written must never fail the live tool listing that
 * produced it.
 */
export function writeMcpServerCatalog(
	identity: McpCatalogIdentity,
	listing: {
		tools: ReadonlyArray<McpToolDescriptor>;
		truncated: boolean;
		ttlMs?: number;
		instructions?: string | null;
		resources?: boolean;
		resourceCount?: McpResourceCount | null;
		completions?: boolean;
		files?: boolean;
		prompts?: {
			prompts: ReadonlyArray<McpPromptRecord>;
			truncated: boolean;
			observedAt?: string;
			ttlMs?: number;
		} | null;
		events?: ReadonlyArray<McpEventDescriptor>;
	},
	options: Pick<McpCatalogOptions, "cacheDir" | "nowMs"> = {},
): boolean {
	if (listing.tools.length > MCP_METADATA_CACHE_CAPS.tools) return false;
	const tools: McpCachedTool[] = [];
	for (const tool of listing.tools) {
		const encoded = decodeTool({
			name: tool.name,
			description: tool.description,
			inputSchema: tool.inputSchema,
			annotations: tool.annotations,
		});
		// A tool the decoder would reject on the way back in is dropped rather
		// than written, so a round trip is never the thing that invalidates a file.
		if (encoded !== null) tools.push(encoded);
	}
	const events = (listing.events ?? []).slice(0, MCP_METADATA_CACHE_CAPS.events).flatMap((event) => {
		const encoded = decodeEvent({
			name: event.name,
			description: event.description,
			delivery: event.delivery,
			inputSchema: event.inputSchema,
		});
		return encoded === null ? [] : [encoded];
	});
	const catalog: McpServerCatalog = {
		// A tool dropped above is as much missing catalog as one the client's cap cut.
		...mcpCatalogEnvelope(
			identity,
			MCP_METADATA_CACHE_VERSION,
			listing.truncated || tools.length !== listing.tools.length,
			options.nowMs,
		),
		...cappedTtl(listing.ttlMs),
		...(typeof listing.instructions === "string" &&
		Buffer.byteLength(listing.instructions, "utf8") <= MCP_METADATA_CACHE_CAPS.instructionsBytes
			? { instructions: listing.instructions }
			: {}),
		...(listing.resources === true ? { resources: true as const } : {}),
		...(listing.resources === true && listing.resourceCount ? { resourceCount: listing.resourceCount } : {}),
		...(listing.completions === true ? { completions: true as const } : {}),
		...(listing.files === true ? { files: true as const } : {}),
		...(listing.prompts ? { prompts: encodePrompts(listing.prompts) } : {}),
		tools,
		...(events.length > 0 ? { events } : {}),
	};
	return writeMcpCatalogFile(identity, CACHE_SUBDIRECTORY, MCP_METADATA_CACHE_CAPS.fileBytes, catalog, options.cacheDir);
}
