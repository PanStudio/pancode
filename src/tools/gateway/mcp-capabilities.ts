// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import type { DynamicToolName } from "../../core/tool-names.js";
import { mcpToolOwner } from "../../domains/mcp/action-classes.js";
import type {
	McpCatalogIdentity,
	McpServerCatalog,
	McpSurface,
	McpTeardownOutcome,
	McpToolDescriptor,
	McpToolListing,
	ResolvedMcpServer,
} from "../../domains/mcp/index.js";
import {
	canonicalProjectRoot,
	createMcpClient,
	McpError,
	mcpCatalogDigest,
	openMcpHeaderCredentialStore,
	readMcpServerCatalog,
	resolveMcpServers,
} from "../../domains/mcp/index.js";
import { openAuthStorage } from "../../domains/providers/auth/index.js";
import { mcpRemoteTransportIdentity, mcpTransportIdentity } from "../../domains/safety/information-flow.js";
import type { StoreBackend } from "../../domains/store/index.js";
import { contextSkillLoadInput, createMcpSkillActivation, mcpSkillConfirmation } from "../context/mcp-skills.js";
import type { ToolSpec } from "../tool-spec.js";
import { errorMessage } from "./mcp-call-results.js";
import {
	attachMcpClientServers,
	checkMcpEventAuthority,
	detachMcpClientServers,
	ensureMcpCapability,
	refreshMcpServer,
	resolveMcpEventServer,
	resolveMcpSkillAccess,
} from "./mcp-capabilities/access.js";
import {
	authorityNoteForMcpCapability,
	discoveryNoteForMcpCapability,
	entriesForMcpServer,
	judgeServedSurfaceFor,
	listingForMcpServer,
	metadataForMcpCapability,
	publishMcpCatalog,
	surfaceOfState,
	surfaceRefusalFor,
} from "./mcp-capabilities/catalog-view.js";
import {
	discoverMcpServer,
	installMcpListing,
	listSkillsFor,
	startMcpConnection,
} from "./mcp-capabilities/connection.js";
import {
	closeReport,
	createMcpDeclarationReloader,
	freshServerState,
	MCP_REMOTE_IDLE_MS,
	MCP_REMOTE_IDLE_SWEEP_MS,
	type McpCapabilityScope,
	readOnlyLaunchRefusal,
	resolvedDiagnostics,
} from "./mcp-capabilities/scope.js";
import { buildMcpToolSpec } from "./mcp-capabilities/tool-spec.js";
import type {
	GatewayMcpServer,
	McpCapabilitySource,
	McpCapabilitySourceOptions,
	McpCloseReport,
	McpServerListing,
	McpServerSurfaceListing,
	McpTeardownReport,
	OwnedConnection,
	ServerState,
} from "./mcp-capability-types.js";
import { createMcpLaunchPlanner } from "./mcp-launch.js";
import {
	declares,
	getPromptFor,
	listResourcesFor,
	type McpResourceHost,
	promptCommandsOf,
	readResourceFor,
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

	const judgeServedSurface = (declaration: ResolvedMcpServer, served: McpSurface): McpServerSurfaceListing =>
		judgeServedSurfaceFor(scope, declaration, served);

	const surfaceOf = (state: ServerState): McpServerSurfaceListing | null => surfaceOfState(state);

	const surfaceRefusal = (state: ServerState, name: string): string | null => surfaceRefusalFor(scope, state, name);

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

	const publishCatalog = (state: ServerState): void => publishMcpCatalog(scope, state);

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

	const listingFor = (state: ServerState): McpServerListing => listingForMcpServer(scope, state);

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

	return {
		attachClientServers: (servers, attachOptions) => attachMcpClientServers(scope, servers, attachOptions),
		detachClientServers: () => detachMcpClientServers(scope),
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
				entries: all.flatMap((state) => entriesForMcpServer(scope, state)),
				diagnostics: [...diagnostics],
				missing: servers.filter((server) => server.catalog === "missing").map((server) => server.id),
				changed: all
					.filter((state) => state.client?.toolsChanged() === true || state.client?.eventsChanged() === true)
					.map((state) => state.declaration.id),
			};
		},
		metadata: (name) => metadataForMcpCapability(scope, name),
		refresh: (id, invokeOptions) => refreshMcpServer(scope, id, invokeOptions),
		declaredIds() {
			return [...resolveStates().keys()];
		},
		ensure: (name, invokeOptions) => ensureMcpCapability(scope, name, invokeOptions),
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
		authorityNote: (name, shownClass) => authorityNoteForMcpCapability(scope, name, shownClass),
		ownerIdOf(name) {
			return ownerOf(name)?.declaration.id ?? null;
		},
		discoveryNote: (name) => discoveryNoteForMcpCapability(scope, name),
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
		eventAuthorityRefusal: (id, launch) => checkMcpEventAuthority(scope, id, launch),
		eventServer: (id, launch) => resolveMcpEventServer(scope, id, launch),
		skillAccess: (id, invokeOptions) => resolveMcpSkillAccess(scope, id, invokeOptions),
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
