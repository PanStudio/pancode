// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { neutralizeFraming, neutralizeFramingValue } from "../../../core/reminder-framing.js";
import type { DynamicToolName } from "../../../core/tool-names.js";
import { isMcpResourceCapability, mcpToolName } from "../../../core/tool-names.js";
import { mcpToolActionClass, mcpToolConfirmationRule } from "../../../domains/mcp/action-classes.js";
import type {
	McpResourceCount,
	McpSurface,
	McpSurfaceStatus,
	McpTrustActionClass,
	ResolvedMcpServer,
} from "../../../domains/mcp/index.js";
import {
	approveMcpSurface,
	currentMcpSurfaceApproval,
	judgeMcpSurface,
	mcpCatalogStale,
	mcpFileSchema,
	mcpOriginOf,
	mcpSurfaceRemedy,
	writeMcpServerCatalog,
} from "../../../domains/mcp/index.js";
import type { WorkerMcpAttestation } from "../../../domains/safety/worker-permit.js";
import { serverHintOf } from "../mcp-call-results.js";
import type {
	GatewayMcpServer,
	McpCapabilitySource,
	McpCatalogEntry,
	McpServerEventListing,
	McpServerListing,
	McpServerSurfaceListing,
	ServerState,
} from "../mcp-capability-types.js";
import { catalogRemedy } from "../mcp-catalog-change.js";
import { launchConfinement } from "../mcp-launch.js";
import { declares, resourceCapabilityShape, visibleResources } from "../mcp-resources.js";
import {
	actionClassFor,
	type McpCapabilityScope,
	mcpToolBaseName,
	mcpTrustRemedy,
	toolFilePresentation,
	untrustedServerMessage,
} from "./scope.js";

function surfaceListing(
	declaration: GatewayMcpServer,
	status: McpSurfaceStatus,
	recorded = false,
): McpServerSurfaceListing {
	return {
		...status,
		...(status.status !== "approved" ? { remedy: mcpSurfaceRemedy(declaration.id) } : {}),
		...(recorded ? { recorded: true as const } : {}),
	};
}

/**
 * A worker judges a served surface against the digest admission attested,
 * never against the trust file it may not see. A mismatch means the server
 * changed what it serves after the operator approved it, or since dispatch.
 */
function judgeAttestedSurface(
	declaration: ResolvedMcpServer,
	served: McpSurface,
	admitted: WorkerMcpAttestation,
): McpServerSurfaceListing {
	const attested = admitted.tools.find((entry) => entry.serverId === declaration.id)?.surfaceDigest ?? null;
	if (attested === served.digest) return { status: "approved", digest: served.digest, approvedDigest: attested };
	return surfaceListing(declaration, {
		status: attested === null ? "unapproved" : "changed",
		digest: served.digest,
		approvedDigest: attested,
		reason: `the tool surface MCP server '${declaration.id}' serves (${served.digest}) is not the one this run was admitted with (${attested ?? "none"}); review it, run ${mcpSurfaceRemedy(declaration.id)}, and dispatch again`,
	});
}

/**
 * Judge a served surface against the approval the trust state holds now. An
 * attended session records a user-scope server's surface the first time it
 * sees one, and any session records a core plugin's, its files being the
 * ones PanCode pins; a project or plugin server's surface is otherwise only
 * ever approved by the operator's own command, and a changed surface is never recorded over.
 */
export function judgeServedSurfaceFor(
	scope: Pick<McpCapabilityScope, "options" | "trustOptions" | "attended">,
	declaration: ResolvedMcpServer,
	served: McpSurface,
): McpServerSurfaceListing {
	if (scope.options.admitted !== undefined) return judgeAttestedSurface(declaration, served, scope.options.admitted);
	const status = judgeMcpSurface(declaration, currentMcpSurfaceApproval(declaration, scope.trustOptions), served);
	const recordsFirst = (declaration.scope === "user" && scope.attended) || declaration.plugin?.core === true;
	if (status.status !== "unapproved" || !recordsFirst || scope.options.persistCatalog === false) {
		return surfaceListing(declaration, status);
	}
	const recorded = approveMcpSurface({ ...scope.trustOptions, id: declaration.id, surface: served });
	if (!recorded.ok) {
		return surfaceListing(declaration, {
			...status,
			reason: `${status.reason}; recording it failed: ${recorded.message}`,
		});
	}
	return surfaceListing(declaration, judgeMcpSurface(declaration, recorded.surface, served), true);
}

/** The surface a server's listing shows: the live judgement once listed, else the session snapshot's approval. */
function surfaceOfState(state: ServerState): McpServerSurfaceListing | null {
	const { declaration } = state;
	if (declaration.scope === "client" || declaration.trust.status !== "trusted") return null;
	return (
		state.surface?.status ?? surfaceListing(declaration, judgeMcpSurface(declaration, declaration.trust.surface, null))
	);
}

/**
 * Why a call to one of this server's tools is refused for its surface, or
 * null when the surface is approved. An approval recorded since the listing
 * counts at once; a refused call never reaches the server.
 */
export function surfaceRefusalFor(
	scope: Pick<McpCapabilityScope, "options" | "trustOptions" | "attended">,
	state: ServerState,
	name: string,
): string | null {
	const { declaration } = state;
	if (declaration.scope === "client") return null;
	const surface = state.surface;
	if (surface === undefined) return `${name}: mcp server ${declaration.id} has not listed its tools this session`;
	if (surface.status.status === "approved") return null;
	surface.status = judgeServedSurfaceFor(scope, declaration, surface.served);
	if (surface.status.status === "approved") return null;
	return `${name}: ${surface.status.reason}`;
}

function resourceCountOf(state: ServerState): McpResourceCount | undefined {
	if (state.resourceList === undefined) return undefined;
	const listed = visibleResources(state.resourceList.listing);
	return {
		resources: listed.resources.length,
		templates: listed.templates.length,
		...(listed.truncated ? { truncated: true as const } : {}),
	};
}

/**
 * Record a live listing so a later session answers find and describe without
 * launching this server. Best effort by design: a cache that cannot be
 * written must never fail the connection that produced it.
 */
export function publishMcpCatalog(
	scope: Pick<McpCapabilityScope, "options" | "cachedCatalog" | "catalogIdentity">,
	state: ServerState,
): void {
	const listing = state.listing;
	if (listing === undefined || state.declaration.scope === "client" || scope.options.persistCatalog === false) return;
	const client = state.connection.client();
	const prior = scope.cachedCatalog(state);
	// Until this connection lists its prompts, the recorded list stands with its own observation time.
	const prompts = !declares(client, "prompts")
		? null
		: state.prompts !== undefined
			? {
					...state.prompts,
					...(state.promptsObservedAt !== undefined ? { observedAt: new Date(state.promptsObservedAt).toISOString() } : {}),
				}
			: prior?.prompts !== undefined
				? { ...prior.prompts, observedAt: prior.prompts.observedAt ?? prior.observedAt }
				: null;
	const resourceCount = resourceCountOf(state) ?? prior?.resourceCount ?? null;
	writeMcpServerCatalog(
		scope.catalogIdentity(state.declaration),
		{
			...listing,
			instructions: client?.serverInfo()?.instructions ?? null,
			resources: declares(client, "resources"),
			resourceCount,
			completions: declares(client, "completions"),
			files: client?.filesOffered() != null,
			prompts,
			...(state.events !== undefined ? { events: state.events.events } : {}),
		},
		state.listingObservedAt === undefined ? {} : { nowMs: state.listingObservedAt },
	);
	// Drop the memo of whatever the file said before this listing replaced it.
	state.catalog = undefined;
}

export function listingForMcpServer(
	scope: Pick<McpCapabilityScope, "cachedCatalog">,
	state: ServerState,
): McpServerListing {
	const { declaration } = state;
	const base = { id: declaration.id, scope: declaration.scope, actionClass: declaration.trust.actionClass };
	if (declaration.trust.status !== "trusted") {
		return {
			...base,
			status: declaration.trust.status,
			reason: declaration.trust.reason,
			...mcpTrustRemedy(declaration.id),
		};
	}
	const connection = state.connection.now();
	if (connection.kind === "failed") {
		const { reason } = connection;
		return connection.needsAuth
			? { ...base, status: "needs-auth", reason, remedy: `pancode mcp login ${declaration.id}` }
			: { ...base, status: "failed", reason };
	}
	const surface = surfaceOfState(state);
	const surfaced = surface !== null ? { surface } : {};
	// Server-written guidance, shown beside its tools and never in the system prompt.
	const guided = (instructions: string | null | undefined): { instructions?: string } =>
		typeof instructions === "string" && instructions.length > 0 ? { instructions: neutralizeFraming(instructions) } : {};
	// Server-written like the instructions, so its text can never open a host frame.
	const eventsOf = (
		events: ReadonlyArray<{
			name: string;
			description: string;
			delivery: string[];
			inputSchema: Record<string, unknown>;
		}>,
	): McpServerEventListing[] =>
		events.map((event) => ({
			name: neutralizeFraming(event.name),
			description: neutralizeFraming(event.description),
			delivery: [...event.delivery],
			arguments: neutralizeFramingValue(event.inputSchema) as Record<string, unknown>,
		}));
	if (connection.kind === "up") {
		const { client } = connection;
		const tools = state.registered.filter((name) => !isMcpResourceCapability(mcpToolBaseName(declaration.id, name)));
		const prompts = state.prompts?.prompts.length ?? scope.cachedCatalog(state)?.prompts?.prompts.length;
		const resourceCount = resourceCountOf(state) ?? scope.cachedCatalog(state)?.resourceCount;
		const live = state.events;
		return {
			...base,
			status: "connected",
			catalog: "live",
			catalogCount: tools.length,
			tools,
			...(declares(client, "resources") ? { resources: true as const } : {}),
			...(declares(client, "resources") && resourceCount !== undefined ? { resourceCount } : {}),
			...(declares(client, "prompts") && prompts !== undefined ? { prompts } : {}),
			...(state.truncated ? { truncated: true } : {}),
			...(state.unregistrable.length > 0 ? { unregistrable: [...state.unregistrable] } : {}),
			...(state.dropped !== undefined && state.dropped.length > 0 ? { dropped: [...state.dropped] } : {}),
			...guided(client.serverInfo()?.instructions),
			...surfaced,
			...(live !== undefined && live.events.length > 0 ? { events: eventsOf(live.events) } : {}),
			...(live?.truncated === true ? { eventsTruncated: true as const } : {}),
			...(state.eventsFailure !== undefined ? { eventsFailure: neutralizeFraming(state.eventsFailure) } : {}),
		};
	}
	// A trusted server that was never launched is still only trusted. Its
	// catalog provenance is a separate field precisely so a cache hit can
	// never read as a running process.
	const catalog = scope.cachedCatalog(state);
	if (catalog === null) {
		return { ...base, status: "trusted", catalog: "missing", catalogRemedy: catalogRemedy(declaration.id), ...surfaced };
	}
	return {
		...base,
		status: "trusted",
		catalog: "cached",
		catalogCount: catalog.tools.length,
		...(catalog.truncated ? { truncated: true } : {}),
		...(mcpCatalogStale(catalog) ? { catalogStale: true, catalogRemedy: catalogRemedy(declaration.id) } : {}),
		...(catalog.resources === true ? { resources: true as const } : {}),
		...(catalog.resources === true && catalog.resourceCount !== undefined
			? { resourceCount: catalog.resourceCount }
			: {}),
		...(catalog.prompts !== undefined ? { prompts: catalog.prompts.prompts.length } : {}),
		...guided(catalog.instructions),
		...surfaced,
		...(catalog.events !== undefined && catalog.events.length > 0 ? { events: eventsOf(catalog.events) } : {}),
	};
}

/**
 * Every capability a server's metadata records, live or cached. A cached
 * name goes through the same ownership rule a live one does, so a tool whose
 * composed name belongs to a longer-named server is dropped here exactly as
 * discovery drops it, and cache load order can never decide routing.
 */
export function entriesForMcpServer(
	scope: Pick<McpCapabilityScope, "registry" | "cachedCatalog" | "ownerOf" | "launches">,
	state: ServerState,
): McpCatalogEntry[] {
	const { declaration } = state;
	if (declaration.trust.status !== "trusted" || state.connection.failure() !== null) return [];
	if (state.connection.client() !== null) {
		return state.registered.flatMap((name) => {
			const spec = scope.registry.get(name);
			return spec === undefined
				? []
				: [{ name, description: spec.description, actionClass: spec.baseActionClass as McpTrustActionClass }];
		});
	}
	const catalog = scope.cachedCatalog(state);
	if (catalog === null) return [];
	const entries: McpCatalogEntry[] = [];
	for (const tool of catalog.tools) {
		const name = mcpToolName(declaration.id, tool.name);
		// A name the registry already holds is served by that live spec instead;
		// a cached descriptor must never shadow a connected one.
		if (name === null || scope.ownerOf(name) !== state || scope.registry.get(name) !== undefined) continue;
		const presentation = toolFilePresentation(
			declaration,
			tool,
			catalog.files === true,
			scope.launches.decide(declaration),
		);
		entries.push({
			name,
			description: presentation.description,
			actionClass: actionClassFor(declaration, tool),
		});
	}
	if (catalog.resources === true) {
		for (const which of ["list", "read"] as const) {
			const tool = which === "list" ? ":list_resources" : ":read_resource";
			const name = mcpToolName(declaration.id, tool);
			if (name === null || scope.ownerOf(name) !== state || scope.registry.get(name) !== undefined) continue;
			const shape = resourceCapabilityShape(declaration.id, which);
			entries.push({
				name,
				description: shape.description,
				actionClass: actionClassFor(declaration, { ...shape, name: tool }),
			});
		}
	}
	return entries;
}

export function metadataForMcpCapability(
	scope: Pick<McpCapabilityScope, "ownerOf" | "registry" | "cachedCatalog" | "launches">,
	name: string,
): ReturnType<McpCapabilitySource["metadata"]> {
	const owner = scope.ownerOf(name);
	if (owner === null) return { metadata: null, reason: `no declared MCP server owns ${name}` };
	const { declaration } = owner;
	const toolName = mcpToolBaseName(declaration.id, name);

	if (declaration.trust.status !== "trusted") {
		return {
			metadata: null,
			reason: untrustedServerMessage(declaration.id, declaration.trust),
		};
	}
	const registered = scope.registry.get(name as DynamicToolName);
	if (registered !== undefined && owner.registered.includes(registered.name as DynamicToolName)) {
		return {
			metadata: {
				name: registered.name,
				serverId: declaration.id,
				description: registered.description,
				parameters: registered.parameters as Record<string, unknown>,
				actionClass: registered.baseActionClass as McpTrustActionClass,
				provenance: "live",
				truncated: owner.truncated,
			},
		};
	}
	const failure = owner.connection.failure();
	if (failure !== null) {
		return { metadata: null, reason: `mcp server ${declaration.id} failed: ${failure}` };
	}
	// A connected server's own listing is the session's answer; its
	// catalog file describes the same connection and adds nothing.
	if (owner.connection.client() !== null) {
		const offered = owner.tools.find((entry) => entry.name === toolName);
		return {
			metadata: null,
			reason:
				offered === undefined
					? `mcp server ${declaration.id} offers no tool named ${toolName}`
					: `mcp server ${declaration.id} offers ${toolName}, but ${name} is not carried as a capability name; another declared server owns that name`,
		};
	}
	const catalog = scope.cachedCatalog(owner);
	if (catalog === null) {
		return {
			metadata: null,
			reason: `no recorded catalog for mcp server ${declaration.id}; list its tools with ${catalogRemedy(declaration.id)}`,
		};
	}
	if (isMcpResourceCapability(toolName) && catalog.resources === true) {
		const shape = resourceCapabilityShape(declaration.id, toolName === ":list_resources" ? "list" : "read");
		return {
			metadata: {
				name,
				serverId: declaration.id,
				description: shape.description,
				parameters: shape.parameters,
				actionClass: actionClassFor(declaration, { ...shape, name: toolName }),
				provenance: "cached",
				truncated: false,
				...(mcpCatalogStale(catalog) ? { catalogStale: true } : {}),
			},
		};
	}
	const tool = catalog.tools.find((entry) => entry.name === toolName);
	if (tool === undefined) {
		return {
			metadata: null,
			reason: `mcp server ${declaration.id} records no tool named ${toolName}${catalog.truncated ? `, and its catalog is incomplete: list it again with ${catalogRemedy(declaration.id)}` : ""}`,
		};
	}
	const presentation = toolFilePresentation(
		declaration,
		tool,
		catalog.files === true,
		scope.launches.decide(declaration),
	);
	return {
		metadata: {
			name,
			serverId: declaration.id,
			description: presentation.description,
			parameters: presentation.parameters,
			actionClass: actionClassFor(declaration, tool),
			provenance: "cached",
			truncated: catalog.truncated,
			...(mcpCatalogStale(catalog) ? { catalogStale: true } : {}),
		},
	};
}

export function authorityNoteForMcpCapability(
	scope: Pick<McpCapabilityScope, "ownerOf" | "cachedCatalog" | "launches">,
	name: string,
	shownClass?: Parameters<McpCapabilitySource["authorityNote"]>[1],
): string | null {
	const owner = scope.ownerOf(name);
	if (owner === null) return null;
	const { declaration } = owner;
	if (declaration.scope === "client") {
		return declaration.url !== undefined
			? `Remote MCP server ${declaration.id} at ${mcpOriginOf(declaration.url)}, supplied by the ACP client for this session. Calls use the unknown action class, ask at default autonomy, and run at yolo. What a call sends leaves this machine, and the connection closes with the session.`
			: `Local stdio MCP server ${declaration.id}, supplied by the ACP client for this session. Calls use the unknown action class, ask at default autonomy, and run at yolo. The server closes with the session.`;
	}
	// The server's trust class is only its default: toolActionClasses and
	// the Slurm defaults class tools one by one (K5), so the note names the
	// class this tool is admitted under and any confirmation rule it carries.
	const toolName = mcpToolBaseName(declaration.id, name);
	const listed =
		owner.tools.find((entry) => entry.name === toolName) ??
		scope.cachedCatalog(owner)?.tools.find((entry) => entry.name === toolName);
	const actionClass =
		shownClass ?? mcpToolActionClass(declaration, { name: toolName, annotations: listed?.annotations ?? null });
	if (isMcpResourceCapability(toolName)) {
		const surface = surfaceOfState(owner);
		const unapproved =
			surface === null || surface.status === "approved" ? "" : ` Reads are refused for now: ${surface.reason}.`;
		return `Resources of local stdio MCP server ${declaration.id} (${declaration.scope} scope, declared in ${declaration.path}), trusted with action class ${declaration.trust.actionClass}; listing and reading resources runs as ${actionClass}, and needs the server's tool surface approved; ${launchConfinement(scope.launches.decide(declaration))}.${unapproved}`;
	}
	const serverClass = declaration.trust.actionClass;
	const remote = declaration.url !== undefined;
	const effect =
		actionClass === "read"
			? "calls run as reads at every autonomy level"
			: actionClass === "execute"
				? remote
					? "calls run as executing actions (ask at default, run at yolo, and read-only denies them)"
					: "calls are admitted like an unrecognized shell command"
				: actionClass === "destructive"
					? "every call asks at default, runs at yolo, and read-only denies it"
					: "every call asks for approval and read-only denies it";
	const rule = mcpToolConfirmationRule(declaration, toolName);
	const confirmation =
		rule === null
			? ""
			: `; the ${rule} confirmation rule also asks the operator before every call below yolo, and read-only denies it`;
	const surface = surfaceOfState(owner);
	const unapproved =
		surface === null || surface.status === "approved" ? "" : ` Calls are refused for now: ${surface.reason}.`;
	const serverLabel = remote
		? `Remote MCP server ${declaration.id} at ${mcpOriginOf(declaration.url)}`
		: `Local stdio MCP server ${declaration.id}`;
	const confinement = remote
		? "it runs off this machine, and what a call sends leaves it"
		: launchConfinement(scope.launches.decide(declaration));
	const client = owner.connection.client();
	const filesOffered = client !== null ? client.filesOffered() !== null : scope.cachedCatalog(owner)?.files === true;
	const sendsFiles =
		listed !== undefined && filesOffered && mcpFileSchema(listed.inputSchema).kind === "files"
			? " A call that names a file sends it to the server and storage it names, so that call is an outward action run as at least execute: the safety judge reviews it against the operator's messages, yolo runs it only when those messages name it, and read-only denies it."
			: "";
	return `${serverLabel} (${declaration.scope} scope, declared in ${declaration.path}), trusted with action class ${serverClass}${
		actionClass === serverClass ? "" : `; this tool runs as ${actionClass}`
	}: ${effect}${confirmation}; ${confinement}.${sendsFiles}${unapproved}`;
}

export function discoveryNoteForMcpCapability(
	scope: Pick<McpCapabilityScope, "ownerOf" | "cachedCatalog">,
	name: string,
): ReturnType<McpCapabilitySource["discoveryNote"]> {
	const state = scope.ownerOf(name);
	if (state === null) return null;
	const toolName = mcpToolBaseName(state.declaration.id, name);
	const tool =
		state.tools.find((entry) => entry.name === toolName) ??
		scope.cachedCatalog(state)?.tools.find((entry) => entry.name === toolName);
	const hint = tool === undefined ? undefined : serverHintOf(tool);
	const refused = state.refused.get(toolName);
	return {
		...(hint !== undefined ? { serverHint: hint } : {}),
		...(refused !== undefined
			? { unavailable: `refused by MCP server ${state.declaration.id} policy (${refused}) this session` }
			: {}),
	};
}
