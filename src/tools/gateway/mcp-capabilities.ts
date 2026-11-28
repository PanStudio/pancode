// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { neutralizeFraming, neutralizeFramingValue } from "../../core/reminder-framing.js";
import type { DynamicToolName } from "../../core/tool-names.js";
import { isMcpResourceCapability, mcpToolName } from "../../core/tool-names.js";
import { mcpToolActionClass, mcpToolConfirmationRule, mcpToolOwner } from "../../domains/mcp/action-classes.js";
import type {
	McpCatalogIdentity,
	McpResourceCount,
	McpServerCatalog,
	McpSurface,
	McpSurfaceStatus,
	McpTeardownOutcome,
	McpToolDescriptor,
	McpToolListing,
	McpTrustActionClass,
	ResolvedMcpServer,
} from "../../domains/mcp/index.js";
import {
	approveMcpSurface,
	canonicalProjectRoot,
	createMcpClient,
	currentMcpSurfaceApproval,
	judgeMcpSurface,
	McpError,
	mcpCatalogDigest,
	mcpCatalogStale,
	mcpClientSkills,
	mcpFileSchema,
	mcpOriginOf,
	mcpSurfaceRemedy,
	openMcpHeaderCredentialStore,
	pluginServerRevocation,
	readMcpServerCatalog,
	resolveMcpServers,
	writeMcpServerCatalog,
} from "../../domains/mcp/index.js";
import { openAuthStorage } from "../../domains/providers/auth/index.js";
import { mcpRemoteTransportIdentity, mcpTransportIdentity } from "../../domains/safety/information-flow.js";
import type { WorkerMcpAttestation } from "../../domains/safety/worker-permit.js";
import type { StoreBackend } from "../../domains/store/index.js";
import { contextSkillLoadInput, createMcpSkillActivation, mcpSkillConfirmation } from "../context/mcp-skills.js";
import type { ToolSpec } from "../tool-spec.js";
import { errorMessage, serverHintOf } from "./mcp-call-results.js";
import {
	discoverMcpServer,
	installMcpListing,
	listSkillsFor,
	startMcpConnection,
} from "./mcp-capabilities/connection.js";
import {
	actionClassFor,
	closeReport,
	createMcpDeclarationReloader,
	freshServerState,
	MCP_REMOTE_IDLE_MS,
	MCP_REMOTE_IDLE_SWEEP_MS,
	type McpCapabilityScope,
	mcpTrustRemedy,
	readOnlyLaunchRefusal,
	resolvedDiagnostics,
	toolFilePresentation,
} from "./mcp-capabilities/scope.js";
import { buildMcpToolSpec } from "./mcp-capabilities/tool-spec.js";
import type {
	GatewayMcpServer,
	McpCapabilitySource,
	McpCapabilitySourceOptions,
	McpCatalogEntry,
	McpCloseReport,
	McpServerEventListing,
	McpServerListing,
	McpServerSurfaceListing,
	McpTeardownReport,
	OwnedConnection,
	ServerState,
} from "./mcp-capability-types.js";
import { catalogRemedy } from "./mcp-catalog-change.js";
import { createMcpLaunchPlanner, launchConfinement } from "./mcp-launch.js";
import {
	declares,
	getPromptFor,
	listResourcesFor,
	type McpResourceHost,
	promptCommandsOf,
	readResourceFor,
	resourceCapabilityShape,
	visibleResources,
} from "./mcp-resources.js";
import { defaultOpenStoreBackend } from "./mcp-store-references.js";

/**
 * Local stdio MCP servers as gateway capabilities. The source reads the
 * declared servers once per session, launches a server only when it is
 * trusted and only when the first find, describe, or call needs it, registers
 * each of its tools in the registry as `mcp_<id>__<tool>` (placement gateway,
 * action class from operator policy or advisory hints), and closes every client it opened at
 * session end. In the orchestrator launching a server does not sandbox it
 * unless the operator names it in `safety.confine` (P8, D11), and the trust
 * record is the operator's explicit acceptance of that; a worker's servers
 * start under the worker's OS sandbox when one applies. Every stdio server's
 * tools and calls say which.
 */

export function createMcpCapabilitySource(options: McpCapabilitySourceOptions): McpCapabilitySource {
	const registry = options.registry;
	const clientFactory = options.clientFactory ?? createMcpClient;
	const elicitationHost = options.elicitation;
	const headerCredentials = options.headerCredentials ?? openMcpHeaderCredentialStore;
	const oauthStorage = options.oauth?.storage ?? openAuthStorage;
	const openStoreBackend = options.openStoreBackend ?? defaultOpenStoreBackend;
	/** The project's store backend, opened once for whoever asks first. */
	const storeBackend = (): (() => Promise<StoreBackend>) => {
		let opened: Promise<StoreBackend> | undefined;
		return () => {
			opened ??= openStoreBackend(options.cwd);
			return opened;
		};
	};
	let states: Map<string, ServerState> | null = null;
	let diagnostics: string[] = [];
	let exitHookInstalled = false;
	let closed = false;
	let closePromise: Promise<McpCloseReport> | null = null;
	const teardowns: McpTeardownReport[] = [];

	// A detached child can outlive a parent that never reaches close(). Only
	// the client knows whether its group is still owned during pending cleanup.
	const killLaunchedOnExit = (): void => {
		for (const state of states?.values() ?? []) state.client?.killOwnedOnExit();
	};
	const installExitHook = (): void => {
		if (exitHookInstalled) return;
		exitHookInstalled = true;
		process.once("exit", killLaunchedOnExit);
	};

	const closeClient = (state: ServerState): Promise<McpTeardownOutcome> | undefined => state.connection?.close();

	/** Record why a server stopped; the first reason stands, and a credential refusal reads as needs-auth. */
	const failWith = (state: ServerState, error: unknown): void => {
		if (state.failure !== null) return;
		state.failure = errorMessage(error);
		if (error instanceof McpError && error.code === "auth") state.needsAuth = true;
	};

	/**
	 * A remote server holds no process, but a legacy one holds a session the
	 * server may expire. One left idle closes, and the next discovery
	 * connects afresh, reading its credentials again.
	 */
	let idleSweep: ReturnType<typeof setInterval> | null = null;
	const watchIdle = (state: ServerState): void => {
		state.lastUsed = performance.now();
		if (idleSweep !== null) return;
		idleSweep = setInterval(() => {
			const now = performance.now();
			for (const each of states?.values() ?? []) {
				if (each.declaration.url === undefined || each.client === null || (each.inflight ?? 0) > 0) continue;
				if (now - (each.lastUsed ?? now) < MCP_REMOTE_IDLE_MS) continue;
				each.relaunch = true;
				void closeClient(each);
			}
		}, MCP_REMOTE_IDLE_SWEEP_MS);
		idleSweep.unref();
	};

	const trustOptions = {
		cwd: options.cwd,
		...(options.configDir ? { configDir: options.configDir } : {}),
	};
	const attended = options.attended ?? (process.env.PANCODE_INTERACTIVE === "1" && process.stdin.isTTY === true);

	const surfaceListing = (
		declaration: GatewayMcpServer,
		status: McpSurfaceStatus,
		recorded = false,
	): McpServerSurfaceListing => ({
		...status,
		...(status.status !== "approved" ? { remedy: mcpSurfaceRemedy(declaration.id) } : {}),
		...(recorded ? { recorded: true as const } : {}),
	});

	/**
	 * Judge a served surface against the approval the trust state holds now. An
	 * attended session records a user-scope server's surface the first time it
	 * sees one, and any session records a core plugin's, its files being the
	 * ones PanCode pins; a project or plugin server's surface is otherwise only
	 * ever approved by the operator's own command, and a changed surface is never recorded over.
	 */
	const judgeServedSurface = (declaration: ResolvedMcpServer, served: McpSurface): McpServerSurfaceListing => {
		if (options.admitted !== undefined) return judgeAttestedSurface(declaration, served, options.admitted);
		const status = judgeMcpSurface(declaration, currentMcpSurfaceApproval(declaration, trustOptions), served);
		const recordsFirst = (declaration.scope === "user" && attended) || declaration.plugin?.core === true;
		if (status.status !== "unapproved" || !recordsFirst || options.persistCatalog === false) {
			return surfaceListing(declaration, status);
		}
		const recorded = approveMcpSurface({ ...trustOptions, id: declaration.id, surface: served });
		if (!recorded.ok) {
			return surfaceListing(declaration, {
				...status,
				reason: `${status.reason}; recording it failed: ${recorded.message}`,
			});
		}
		return surfaceListing(declaration, judgeMcpSurface(declaration, recorded.surface, served), true);
	};

	/**
	 * A worker judges a served surface against the digest admission attested,
	 * never against the trust file it may not see. A mismatch means the server
	 * changed what it serves after the operator approved it, or since dispatch.
	 */
	const judgeAttestedSurface = (
		declaration: ResolvedMcpServer,
		served: McpSurface,
		admitted: WorkerMcpAttestation,
	): McpServerSurfaceListing => {
		const attested = admitted.tools.find((entry) => entry.serverId === declaration.id)?.surfaceDigest ?? null;
		if (attested === served.digest) return { status: "approved", digest: served.digest, approvedDigest: attested };
		return surfaceListing(declaration, {
			status: attested === null ? "unapproved" : "changed",
			digest: served.digest,
			approvedDigest: attested,
			reason: `the tool surface MCP server '${declaration.id}' serves (${served.digest}) is not the one this run was admitted with (${attested ?? "none"}); review it, run ${mcpSurfaceRemedy(declaration.id)}, and dispatch again`,
		});
	};

	/** The surface a server's listing shows: the live judgement once listed, else the session snapshot's approval. */
	const surfaceOf = (state: ServerState): McpServerSurfaceListing | null => {
		const { declaration } = state;
		if (declaration.scope === "client" || declaration.trust.status !== "trusted") return null;
		return (
			state.surface?.status ?? surfaceListing(declaration, judgeMcpSurface(declaration, declaration.trust.surface, null))
		);
	};

	/**
	 * Why a call to one of this server's tools is refused for its surface, or
	 * null when the surface is approved. An approval recorded since the listing
	 * counts at once; a refused call never reaches the server.
	 */
	const surfaceRefusal = (state: ServerState, name: string): string | null => {
		const { declaration } = state;
		if (declaration.scope === "client") return null;
		const surface = state.surface;
		if (surface === undefined) return `${name}: mcp server ${declaration.id} has not listed its tools this session`;
		if (surface.status.status === "approved") return null;
		surface.status = judgeServedSurface(declaration, surface.served);
		if (surface.status.status === "approved") return null;
		return `${name}: ${surface.status.reason}`;
	};

	const launchPlacement = (declaration: GatewayMcpServer): { cwd: string; workspaceRoot: string } => {
		if (options.launchRoot === undefined || declaration.scope !== "project") {
			return { cwd: declaration.cwd, workspaceRoot: declaration.cwdRoot };
		}
		const relative = path.relative(declaration.cwdRoot, declaration.cwd);
		return { cwd: path.join(options.launchRoot, relative), workspaceRoot: options.launchRoot };
	};

	/**
	 * A worker keeps every declaration so the owner rule routes exactly as
	 * admission did, but only an attested one at its attested digest can
	 * launch. The others read as untrusted for this run and are never started.
	 */
	const admittedDeclaration = (declaration: ResolvedMcpServer): ResolvedMcpServer => {
		const admitted = options.admitted;
		if (admitted === undefined || declaration.trust.status !== "trusted") return declaration;
		// A server the run binds only skills of launches too; its tools stay uncallable, no surface being attested.
		const attested =
			admitted.tools.find((entry) => entry.serverId === declaration.id) ??
			admitted.skills?.find((entry) => entry.serverId === declaration.id);
		if (attested === undefined) {
			return {
				...declaration,
				trust: {
					status: "untrusted",
					actionClass: "unknown",
					reason: `MCP server '${declaration.id}' was not admitted for this run`,
				},
			};
		}
		if (attested.digest !== declaration.digest) {
			return {
				...declaration,
				trust: {
					status: "stale",
					actionClass: "unknown",
					reason: `declaration of '${declaration.id}' changed since this run was admitted; review it, run pancode mcp trust ${declaration.id}, and dispatch again`,
				},
			};
		}
		return declaration;
	};

	const resolveStates = (): Map<string, ServerState> => {
		if (states !== null) return states;
		const resolved = resolveMcpServers(trustOptions);
		diagnostics = resolvedDiagnostics(resolved);
		states = new Map(
			resolved.servers.map((declaration) => [declaration.id, freshServerState(admittedDeclaration(declaration))]),
		);
		return states;
	};

	// realpathSync touches disk, and every catalog identity in this session must
	// resolve to the same project the trust record bound to.
	let projectRoot: string | null = null;
	const catalogIdentity = (declaration: GatewayMcpServer): McpCatalogIdentity => {
		projectRoot ??= canonicalProjectRoot(options.cwd);
		return {
			projectRoot,
			scope: declaration.scope === "client" ? "user" : declaration.scope,
			declarationPath: declaration.path,
			serverId: declaration.id,
			digest: mcpCatalogDigest(declaration, headerCredentials, oauthStorage),
			cwd: declaration.cwd,
		};
	};

	/**
	 * The recorded catalog for a trusted declaration, read once per session for
	 * the same reason the declarations themselves are snapshotted: one session
	 * answers discovery from one consistent view. An untrusted or stale
	 * declaration never reads one, because a catalog is not an authority record
	 * and listing its tools would suggest they are reachable.
	 */
	const cachedCatalog = (state: ServerState): McpServerCatalog | null => {
		if (state.declaration.scope === "client") return null;
		if (state.catalog !== undefined) return state.catalog;
		state.catalog =
			state.declaration.trust.status === "trusted" ? readMcpServerCatalog(catalogIdentity(state.declaration)) : null;
		return state.catalog;
	};

	/**
	 * Record a live listing so a later session answers find and describe without
	 * launching this server. Best effort by design: a cache that cannot be
	 * written must never fail the connection that produced it.
	 */
	const resourceCountOf = (state: ServerState): McpResourceCount | undefined => {
		if (state.resourceList === undefined) return undefined;
		const listed = visibleResources(state.resourceList.listing);
		return {
			resources: listed.resources.length,
			templates: listed.templates.length,
			...(listed.truncated ? { truncated: true as const } : {}),
		};
	};

	const publishCatalog = (state: ServerState): void => {
		const listing = state.listing;
		if (listing === undefined || state.declaration.scope === "client" || options.persistCatalog === false) return;
		const client = state.client;
		const prior = cachedCatalog(state);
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
			catalogIdentity(state.declaration),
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
	};

	const launches = createMcpLaunchPlanner(options);
	const attestedNetwork = (serverId: string): boolean =>
		options.admitted?.tools.some((entry) => entry.serverId === serverId && entry.network === true) === true;
	/** The main session transfers files out of band; a worker only with the server's attested network grant. */
	const fileTransfersPermitted = (serverId: string): boolean =>
		options.admitted === undefined || attestedNetwork(serverId);

	const makeSpec = (state: ServerState, tool: McpToolDescriptor, name: DynamicToolName): ToolSpec =>
		buildMcpToolSpec(scope, state, tool, name);

	const installListing = (state: ServerState, listing: McpToolListing): void => installMcpListing(scope, state, listing);

	const listSkills = (state: ServerState, signal?: AbortSignal): Promise<void> => listSkillsFor(scope, state, signal);

	const startConnection = (state: ServerState): OwnedConnection => startMcpConnection(scope, state);

	const discover = (state: ServerState, signal?: AbortSignal, refresh = false): Promise<void> =>
		discoverMcpServer(scope, state, signal, refresh);

	const listingFor = (state: ServerState): McpServerListing => {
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
		if (state.failure !== null) {
			if (state.needsAuth === true) {
				return { ...base, status: "needs-auth", reason: state.failure, remedy: `pancode mcp login ${declaration.id}` };
			}
			return { ...base, status: "failed", reason: state.failure };
		}
		const surface = surfaceOf(state);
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
		if (state.client !== null) {
			const tools = state.registered.filter(
				(name) => !isMcpResourceCapability(name.slice(`mcp_${declaration.id}__`.length)),
			);
			const prompts = state.prompts?.prompts.length ?? cachedCatalog(state)?.prompts?.prompts.length;
			const resourceCount = resourceCountOf(state) ?? cachedCatalog(state)?.resourceCount;
			const live = state.events;
			return {
				...base,
				status: "connected",
				catalog: "live",
				catalogCount: tools.length,
				tools,
				...(declares(state.client, "resources") ? { resources: true as const } : {}),
				...(declares(state.client, "resources") && resourceCount !== undefined ? { resourceCount } : {}),
				...(declares(state.client, "prompts") && prompts !== undefined ? { prompts } : {}),
				...(state.truncated ? { truncated: true } : {}),
				...(state.unregistrable.length > 0 ? { unregistrable: [...state.unregistrable] } : {}),
				...(state.dropped !== undefined && state.dropped.length > 0 ? { dropped: [...state.dropped] } : {}),
				...guided(state.client.serverInfo()?.instructions),
				...surfaced,
				...(live !== undefined && live.events.length > 0 ? { events: eventsOf(live.events) } : {}),
				...(live?.truncated === true ? { eventsTruncated: true as const } : {}),
				...(state.eventsFailure !== undefined ? { eventsFailure: neutralizeFraming(state.eventsFailure) } : {}),
			};
		}
		// A trusted server that was never launched is still only trusted. Its
		// catalog provenance is a separate field precisely so a cache hit can
		// never read as a running process.
		const catalog = cachedCatalog(state);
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
	};

	// The owner rule is shared with worker admission, so a dispatch and the
	// session it runs in can never route one name to two servers.
	const ownerOf = (name: string): ServerState | null => {
		const all = resolveStates();
		const owner = mcpToolOwner(
			[...all.values()].map((state) => state.declaration),
			name,
		);
		return owner === null ? null : (all.get(owner.declaration.id) ?? null);
	};

	/**
	 * Every capability a server's metadata records, live or cached. A cached
	 * name goes through the same ownership rule a live one does, so a tool whose
	 * composed name belongs to a longer-named server is dropped here exactly as
	 * discovery drops it, and cache load order can never decide routing.
	 */
	const entriesFor = (state: ServerState): McpCatalogEntry[] => {
		const { declaration } = state;
		if (declaration.trust.status !== "trusted" || state.failure !== null) return [];
		if (state.client !== null) {
			return state.registered.flatMap((name) => {
				const spec = registry.get(name);
				return spec === undefined
					? []
					: [{ name, description: spec.description, actionClass: spec.baseActionClass as McpTrustActionClass }];
			});
		}
		const catalog = cachedCatalog(state);
		if (catalog === null) return [];
		const entries: McpCatalogEntry[] = [];
		for (const tool of catalog.tools) {
			const name = mcpToolName(declaration.id, tool.name);
			// A name the registry already holds is served by that live spec instead;
			// a cached descriptor must never shadow a connected one.
			if (name === null || ownerOf(name) !== state || registry.get(name) !== undefined) continue;
			const presentation = toolFilePresentation(declaration, tool, catalog.files === true, launches.decide(declaration));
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
				if (name === null || ownerOf(name) !== state || registry.get(name) !== undefined) continue;
				const shape = resourceCapabilityShape(declaration.id, which);
				entries.push({
					name,
					description: shape.description,
					actionClass: actionClassFor(declaration, { ...shape, name: tool }),
				});
			}
		}
		return entries;
	};

	const resourceHost: McpResourceHost = {
		admitted: options.admitted,
		discover: (state, signal) => discover(state, signal),
		surfaceRefusal: (state, name) => surfaceRefusal(state, name),
		launchRefusal: (state, launch) => readOnlyLaunchRefusal(state.declaration, launch?.readOnly),
		closeClient: (state) => closeClient(state),
		publish: (state) => {
			cachedCatalog(state);
			publishCatalog(state);
		},
	};

	const scope: McpCapabilityScope = {
		options,
		registry,
		trustOptions,
		attended,
		clientFactory,
		elicitationHost,
		headerCredentials,
		oauthStorage,
		launches,
		resourceHost,
		teardowns,
		isClosed: () => closed,
		getStates: () => states,
		resolveStates,
		ownerOf,
		storeBackend,
		installExitHook,
		closeClient,
		failWith,
		watchIdle,
		launchPlacement,
		attestedNetwork,
		fileTransfersPermitted,
		catalogIdentity,
		cachedCatalog,
		surfaceOf,
		surfaceRefusal,
		judgeServedSurface,
		publishCatalog,
		makeSpec,
		installListing,
		listSkills,
		startConnection,
		discover,
		listingFor,
	};

	const checkEventAuthority = (id: string, launch?: { readOnly?: boolean }): string | null => {
		const state = resolveStates().get(id);
		if (state === undefined) {
			const declared = [...resolveStates().keys()].sort();
			return `no MCP server named '${id}' is declared${declared.length > 0 ? `; declared servers: ${declared.join(", ")}` : ""}`;
		}
		const { declaration } = state;
		if (declaration.scope === "client") {
			return `MCP server '${id}' was supplied by the ACP client for this session only; an event job subscribes only to a server declared in PanCode's MCP config`;
		}
		if (declaration.trust.status !== "trusted") {
			const remedy = mcpTrustRemedy(id);
			return `MCP server '${id}' is ${declaration.trust.status} (${declaration.trust.reason}); run ${remedy.remedy} (${remedy.interactiveRemedy} in an interactive session)`;
		}
		const revoked = declaration.plugin !== undefined ? pluginServerRevocation(declaration.plugin, options.cwd) : null;
		if (revoked !== null) return revoked;
		const readOnly = readOnlyLaunchRefusal(declaration, launch?.readOnly);
		if (readOnly !== null && state.client === null) return readOnly;
		if (state.surface !== undefined) {
			const surface = surfaceRefusal(state, `MCP server '${id}'`);
			if (surface !== null) return surface;
		}
		return null;
	};
	return {
		async attachClientServers(servers, attachOptions) {
			if (closed) throw new Error("MCP capability source is closed");
			if (servers.length > 0 && !registry.unregister) {
				throw new Error("MCP registry cannot remove session scoped tools");
			}
			const all = resolveStates();
			const added: ServerState[] = [];
			for (const server of servers) {
				const slug = server.name
					.toLowerCase()
					.replace(/[^a-z0-9_-]+/g, "_")
					.replace(/^_+|_+$/g, "")
					.slice(0, 24);
				const base = `acp_${slug || "server"}`;
				let id = base;
				for (let suffix = 2; all.has(id); suffix += 1) id = `${base.slice(0, 28)}_${suffix}`;
				const common = {
					id,
					scope: "client" as const,
					path: "ACP client session",
					cwd: options.cwd,
					cwdRoot: options.cwd,
					timeoutMs: null,
					actionClass: "unknown" as const,
					toolActionClasses: {},
					digest: "session-only",
					trust: { status: "trusted" as const, actionClass: "unknown" as const },
				};
				const declaration: GatewayMcpServer =
					"url" in server
						? { ...common, url: server.url, headers: {} }
						: { ...common, command: server.command, args: [...server.args], env: { ...server.env } };
				const state: ServerState = {
					...freshServerState(declaration),
					...("url" in server ? { clientHeaders: { ...server.headers } } : {}),
				};
				all.set(id, state);
				added.push(state);
			}
			if (attachOptions?.start === false) return;
			await Promise.all(added.map((state) => discover(state)));
		},
		async detachClientServers() {
			if (states === null) return;
			const all = states;
			const clients = [...all.values()].filter((state) => state.declaration.scope === "client");
			await Promise.all(clients.map(closeClient));
			await Promise.all(clients.map((state) => state.connection?.ready));
			for (const state of clients) {
				for (const name of state.registered) registry.unregister?.(name);
				all.delete(state.declaration.id);
			}
		},
		reloadDeclarations: createMcpDeclarationReloader({
			isClosed: () => closed,
			trustOptions,
			states: resolveStates,
			close: closeClient,
			unregister: (name) => registry.unregister?.(name),
			admit: admittedDeclaration,
			setDiagnostics: (next) => {
				diagnostics = next;
			},
		}),
		async list(invokeOptions) {
			if (invokeOptions?.signal?.aborted) throw new McpError("aborted", "MCP discovery aborted");
			const all = [...resolveStates().values()];
			const results = await Promise.allSettled(all.map((state) => discover(state, invokeOptions?.signal)));
			for (const result of results) {
				if (result.status === "rejected") throw result.reason;
			}
			// Wait for initial prompt and resource listings so `mcp list --refresh` records them before closing.
			if (!invokeOptions?.signal?.aborted) {
				await Promise.allSettled(
					all.flatMap((state) => [state.promptsListing, state.resourcesListing].filter((p) => p !== undefined)),
				);
			}
			return { servers: all.map(listingFor), diagnostics: [...diagnostics] };
		},
		catalog() {
			const all = [...resolveStates().values()];
			const servers = all.map(listingFor);
			return {
				servers,
				entries: all.flatMap(entriesFor),
				diagnostics: [...diagnostics],
				missing: servers.filter((server) => server.catalog === "missing").map((server) => server.id),
				changed: all
					.filter((state) => state.client?.toolsChanged() === true || state.client?.eventsChanged() === true)
					.map((state) => state.declaration.id),
			};
		},
		metadata(name) {
			const owner = ownerOf(name);
			if (owner === null) return { metadata: null, reason: `no declared MCP server owns ${name}` };
			const { declaration } = owner;
			const toolName = name.slice(`mcp_${declaration.id}__`.length);

			if (declaration.trust.status !== "trusted") {
				const remedy = mcpTrustRemedy(declaration.id);
				return {
					metadata: null,
					reason: `mcp server ${declaration.id} is ${declaration.trust.status} (${declaration.trust.reason}); it is never launched until trusted: run ${remedy.remedy} (${remedy.interactiveRemedy} in an interactive session)`,
				};
			}
			const registered = registry.get(name as DynamicToolName);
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
			if (owner.failure !== null) {
				return { metadata: null, reason: `mcp server ${declaration.id} failed: ${owner.failure}` };
			}
			// A connected server's own listing is the session's answer; its
			// catalog file describes the same connection and adds nothing.
			if (owner.client !== null) {
				const offered = owner.tools.find((entry) => entry.name === toolName);
				return {
					metadata: null,
					reason:
						offered === undefined
							? `mcp server ${declaration.id} offers no tool named ${toolName}`
							: `mcp server ${declaration.id} offers ${toolName}, but ${name} is not carried as a capability name; another declared server owns that name`,
				};
			}
			const catalog = cachedCatalog(owner);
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
			const presentation = toolFilePresentation(declaration, tool, catalog.files === true, launches.decide(declaration));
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
		},
		async refresh(id, invokeOptions) {
			if (invokeOptions?.signal?.aborted) throw new McpError("aborted", "MCP discovery aborted");
			const state = resolveStates().get(id);
			if (state === undefined) return { listing: null, reason: `no MCP server named '${id}' is declared` };
			const trust = state.declaration.trust;
			if (trust.status !== "trusted") {
				const remedy = mcpTrustRemedy(id);
				return {
					listing: listingFor(state),
					reason: `mcp server ${id} is ${trust.status} (${trust.reason}); it is never launched until trusted: run ${remedy.remedy} (${remedy.interactiveRemedy} in an interactive session)`,
				};
			}
			// Re-listing an already running server sends tools/list without launching anything.
			const refusal = state.client !== null ? null : readOnlyLaunchRefusal(state.declaration, invokeOptions?.readOnly);
			if (refusal !== null) return { listing: listingFor(state), reason: refusal };
			await discover(state, invokeOptions?.signal, true);
			await Promise.allSettled(
				[state.skillsListing, state.promptsListing, state.resourcesListing].filter((p) => p !== undefined),
			);
			return {
				listing: listingFor(state),
				...(state.failure !== null ? { reason: `mcp server ${id} failed: ${state.failure}` } : {}),
			};
		},
		declaredIds() {
			return [...resolveStates().keys()];
		},
		async ensure(name, invokeOptions) {
			if (invokeOptions?.signal?.aborted) throw new McpError("aborted", "MCP discovery aborted");
			const owner = ownerOf(name);
			if (owner === null) return { spec: null, reason: `no declared MCP server owns ${name}` };
			const trust = owner.declaration.trust;
			if (trust.status !== "trusted") {
				const remedy = mcpTrustRemedy(owner.declaration.id);
				return {
					spec: null,
					reason: `mcp server ${owner.declaration.id} is ${trust.status} (${trust.reason}); it is never launched until trusted: run ${remedy.remedy} (${remedy.interactiveRemedy} in an interactive session)`,
				};
			}
			// Resource capabilities are read by PanCode's rule, not the operator's, so they never start a server read-only.
			const toolName = name.slice(`mcp_${owner.declaration.id}__`.length);
			const refusal = readOnlyLaunchRefusal(
				owner.declaration,
				invokeOptions?.readOnly,
				isMcpResourceCapability(toolName) ? undefined : toolName,
			);
			if (refusal !== null) return { spec: null, reason: refusal };
			await discover(owner, invokeOptions?.signal);
			const spec = registry.get(name as DynamicToolName);
			if (spec !== undefined && owner.registered.includes(spec.name as DynamicToolName)) return { spec };
			return {
				spec: null,
				reason:
					owner.failure !== null
						? `mcp server ${owner.declaration.id} failed: ${owner.failure}`
						: isMcpResourceCapability(toolName)
							? `mcp server ${owner.declaration.id} declares no resources`
							: `mcp server ${owner.declaration.id} offers no tool named ${toolName}`,
			};
		},
		serverInstructions(name) {
			const owner = ownerOf(name);
			return owner === null ? null : (listingFor(owner).instructions ?? null);
		},
		takeCatalogChange(name) {
			const owner = ownerOf(name);
			const line = owner?.catalogChange;
			if (owner === null || line === undefined) return null;
			delete owner.catalogChange;
			return line;
		},
		authorityNote(name, shownClass) {
			const owner = ownerOf(name);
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
			const toolName = name.slice(`mcp_${declaration.id}__`.length);
			const listed =
				owner.tools.find((entry) => entry.name === toolName) ??
				cachedCatalog(owner)?.tools.find((entry) => entry.name === toolName);
			const actionClass =
				shownClass ?? mcpToolActionClass(declaration, { name: toolName, annotations: listed?.annotations ?? null });
			if (isMcpResourceCapability(toolName)) {
				const surface = surfaceOf(owner);
				const unapproved =
					surface === null || surface.status === "approved" ? "" : ` Reads are refused for now: ${surface.reason}.`;
				return `Resources of local stdio MCP server ${declaration.id} (${declaration.scope} scope, declared in ${declaration.path}), trusted with action class ${declaration.trust.actionClass}; listing and reading resources runs as ${actionClass}, and needs the server's tool surface approved; ${launchConfinement(launches.decide(declaration))}.${unapproved}`;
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
			const surface = surfaceOf(owner);
			const unapproved =
				surface === null || surface.status === "approved" ? "" : ` Calls are refused for now: ${surface.reason}.`;
			const serverLabel = remote
				? `Remote MCP server ${declaration.id} at ${mcpOriginOf(declaration.url)}`
				: `Local stdio MCP server ${declaration.id}`;
			const confinement = remote
				? "it runs off this machine, and what a call sends leaves it"
				: launchConfinement(launches.decide(declaration));
			const filesOffered =
				owner.client !== null ? owner.client.filesOffered() !== null : cachedCatalog(owner)?.files === true;
			const sendsFiles =
				listed !== undefined && filesOffered && mcpFileSchema(listed.inputSchema).kind === "files"
					? " A call that names a file sends it to the server and storage it names, so that call is an outward action run as at least execute: the safety judge reviews it against the operator's messages, yolo runs it only when those messages name it, and read-only denies it."
					: "";
			return `${serverLabel} (${declaration.scope} scope, declared in ${declaration.path}), trusted with action class ${serverClass}${
				actionClass === serverClass ? "" : `; this tool runs as ${actionClass}`
			}: ${effect}${confirmation}; ${confinement}.${sendsFiles}${unapproved}`;
		},
		ownerIdOf(name) {
			return ownerOf(name)?.declaration.id ?? null;
		},
		discoveryNote(name) {
			const state = ownerOf(name);
			if (state === null) return null;
			const toolName = name.slice(`mcp_${state.declaration.id}__`.length);
			const tool =
				state.tools.find((entry) => entry.name === toolName) ??
				cachedCatalog(state)?.tools.find((entry) => entry.name === toolName);
			const hint = tool === undefined ? undefined : serverHintOf(tool);
			const refused = state.refused.get(toolName);
			return {
				...(hint !== undefined ? { serverHint: hint } : {}),
				...(refused !== undefined
					? { unavailable: `refused by MCP server ${state.declaration.id} policy (${refused}) this session` }
					: {}),
			};
		},
		transportOf(name) {
			const declaration = ownerOf(name)?.declaration;
			if (declaration === undefined) return null;
			if (declaration.url !== undefined) return mcpRemoteTransportIdentity(declaration.id, declaration.url);
			return mcpTransportIdentity(declaration.id, declaration.command, declaration.args, declaration.cwd, declaration.env);
		},
		servedSurface(id) {
			return resolveStates().get(id)?.surface?.served ?? null;
		},
		promptCommands() {
			return [...resolveStates().values()].flatMap((state) =>
				promptCommandsOf(resourceHost, state, state.declaration.trust.status === "trusted" ? cachedCatalog(state) : null),
			);
		},
		resourceServerIds() {
			return [...resolveStates().values()]
				.filter(
					(state) =>
						state.declaration.trust.status === "trusted" &&
						(state.client !== null ? declares(state.client, "resources") : cachedCatalog(state)?.resources === true),
				)
				.map((state) => state.declaration.id);
		},
		async listResources(id, launch) {
			const state = resolveStates().get(id);
			if (state === undefined) return { ok: false, error: `no MCP server named '${id}' is declared` };
			return listResourcesFor(resourceHost, state, launch);
		},
		async readResource(id, uri, launch) {
			const state = resolveStates().get(id);
			if (state === undefined) return { ok: false, error: `no MCP server named '${id}' is declared` };
			return readResourceFor(resourceHost, state, uri, launch);
		},
		async getPrompt(id, name, args, launch) {
			const state = resolveStates().get(id);
			if (state === undefined) return { ok: false, error: `no MCP server named '${id}' is declared` };
			return getPromptFor(resourceHost, state, name, args, launch);
		},
		async complete(id, ref, argument, context, signal) {
			const state = states?.get(id);
			const client = state?.client ?? null;
			if (state === undefined || client === null || !declares(client, "completions")) return null;
			if (state.surface?.status.status !== "approved" && state.declaration.scope !== "client") return null;
			try {
				return await client.complete(ref, argument, context, signal);
			} catch {
				// Completion is a hint; a server that cannot give one leaves the operator typing.
				return null;
			}
		},
		eventAuthorityRefusal(id, launch) {
			return checkEventAuthority(id, launch);
		},
		async eventServer(id, launch) {
			const authorityRefusal = checkEventAuthority(id, launch);
			if (authorityRefusal !== null) return { refusal: authorityRefusal };
			const state = resolveStates().get(id);
			if (state === undefined) return { refusal: `no MCP server named '${id}' is declared` };
			// A subscriber reconnecting after the server exited gets a relaunch, the way a failed tool call's next call does.
			const exited = state.client?.state().status;
			if (state.failure === null && (exited === "failed" || exited === "closed")) {
				const reason = state.client?.state();
				state.failure = reason?.status === "failed" ? reason.reason : "the server exited";
			}
			try {
				await discover(state, launch?.signal);
			} catch (error) {
				return { refusal: `MCP server '${id}' could not be reached: ${errorMessage(error)}` };
			}
			if (state.failure !== null) return { refusal: `MCP server '${id}' failed: ${state.failure}` };
			const client = state.client;
			if (client === null) return { refusal: `MCP server '${id}' is not running` };
			const surface = surfaceRefusal(state, `MCP server '${id}'`);
			if (surface !== null) return { refusal: surface };
			if (client.eventsOffered() === null) {
				return {
					refusal: `MCP server '${id}' does not offer MCP Events (io.modelcontextprotocol/events) in its server/discover capabilities`,
				};
			}
			if (state.eventsFailure !== undefined) {
				return { refusal: `MCP server '${id}' could not list its event types: ${state.eventsFailure}` };
			}
			return { client, events: state.events?.events ?? [] };
		},
		async skillAccess(id, invokeOptions) {
			if (invokeOptions?.signal?.aborted) throw new McpError("aborted", "MCP discovery aborted");
			const state = resolveStates().get(id);
			if (state === undefined) return { transport: null, reason: `no MCP server named '${id}' is declared` };
			const prior = state.skills;
			const { declaration } = state;
			if (declaration.scope === "client") {
				return { transport: null, reason: `skills of ACP client server ${id} are not loaded` };
			}
			if (declaration.trust.status !== "trusted") {
				const remedy = mcpTrustRemedy(id);
				return {
					transport: null,
					reason: `mcp server ${id} is ${declaration.trust.status} (${declaration.trust.reason}); it is never launched until trusted: run ${remedy.remedy} (${remedy.interactiveRemedy} in an interactive session)`,
				};
			}
			const refusal = readOnlyLaunchRefusal(declaration, invokeOptions?.readOnly);
			if (refusal !== null) return { transport: null, reason: refusal };
			await discover(state, invokeOptions?.signal);
			const client = state.client;
			if (state.failure !== null || client === null) {
				return { transport: null, reason: `mcp server ${id} failed: ${state.failure ?? "it is not connected"}` };
			}
			const offered = mcpClientSkills(client, client.serverInfo()?.capabilities);
			if (offered.transport === null) {
				return { transport: null, reason: `mcp server ${id} serves no skills: ${offered.reason}` };
			}
			if (state.skillsListing !== undefined) await state.skillsListing;
			const held = state.skills;
			// Listed again lazily, at the first access after the server's ttlMs passed, never on a timer.
			// A listing produced during this access (cold connect or in-flight listSkills) satisfies it without a second RPC.
			if (
				held === undefined ||
				"failure" in held ||
				(held === prior && (invokeOptions?.relist === true || Date.now() - held.listedAtMs >= held.listing.ttlMs))
			) {
				await listSkills(state, invokeOptions?.signal);
			}
			const listed = state.skills;
			if (listed === undefined) return { transport: null, reason: `mcp server ${id} has not listed its skills` };
			if ("failure" in listed) {
				return { transport: null, reason: `mcp server ${id} could not list its skills: ${listed.failure}` };
			}
			return { transport: offered.transport, listing: listed.listing, declaration };
		},
		servedSkills(id) {
			const held = resolveStates().get(id)?.skills;
			return held !== undefined && "listing" in held ? held.listing : null;
		},
		skillLoading: { contextSkillLoadInput, createMcpSkillActivation, mcpSkillConfirmation },
		connectedIds(options) {
			return [...(states?.values() ?? [])]
				.filter((state) => state.client !== null && (!options?.readyOnly || state.client.state().status === "ready"))
				.map((state) => state.declaration.id);
		},
		teardownReports() {
			return [...teardowns];
		},
		close() {
			if (closePromise !== null) return closePromise;
			closed = true;
			if (idleSweep !== null) clearInterval(idleSweep);
			closePromise = (async () => {
				const all = [...(states?.values() ?? [])];
				await Promise.all(all.map(closeClient));
				await Promise.all(all.map((state) => state.connection?.ready));
				const report = closeReport(teardowns);
				if (exitHookInstalled) {
					process.removeListener("exit", killLaunchedOnExit);
					exitHookInstalled = false;
				}
				return report;
			})();
			return closePromise;
		},
	};
}
