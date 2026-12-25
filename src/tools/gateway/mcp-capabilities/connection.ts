// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { DynamicToolName } from "../../../core/tool-names.js";
import { mcpToolName } from "../../../core/tool-names.js";
import { errorText } from "../../../core/type-guards.js";
import type {
	McpClient,
	McpClientOptions,
	McpElicitationContext,
	McpElicitationRequest,
	McpServerSpec,
	McpTeardownOutcome,
	McpToolListing,
} from "../../../domains/mcp/index.js";
import {
	createMcpOAuthAuthorizer,
	listMcpSkills,
	McpError,
	mcpClientSkills,
	mcpOAuthGrantFor,
	mcpPassedEnvironment,
	mcpSurface,
	pluginServerRevocation,
	resolveMcpHeaders,
	resolveMcpServers,
	writeMcpSkillCatalog,
} from "../../../domains/mcp/index.js";
import type { ServerState } from "../mcp-capability-types.js";
import { catalogChangeLine } from "../mcp-catalog-change.js";
import { abortable } from "../mcp-file-transfer.js";
import { refreshPrompts, refreshResources, resourceCapabilitySpecs } from "../mcp-resources.js";
import { judgeServedSurfaceFor, publishMcpCatalog } from "./catalog-view.js";
import { type McpCapabilityScope, preparePluginDataDir, sameMcpAdmission } from "./scope.js";
import { countedMcpClient, type McpLaunch } from "./server-connection.js";
import { type BuildMcpToolSpecScope, buildMcpToolSpec } from "./tool-spec.js";

/**
 * List the event types of a server that offers MCP Events, before its
 * catalog is published, so the recording carries them. A failed events/list
 * leaves the tools serving and names the failure in discovery.
 */
async function listEventsOf(state: ServerState, client: McpClient, signal?: AbortSignal): Promise<void> {
	// A change notified during events/list stays dirty for the next discovery.
	client.acknowledgeEventsChanged();
	if (client.eventsOffered() === null) {
		delete state.events;
		delete state.eventsFailure;
		return;
	}
	try {
		state.events = await client.listEvents(signal);
		delete state.eventsFailure;
	} catch (error) {
		delete state.events;
		state.eventsFailure = errorText(error);
	}
}

type InstallMcpListingScope = BuildMcpToolSpecScope &
	Pick<McpCapabilityScope, "registry" | "cachedCatalog" | "catalogIdentity" | "isClosed" | "ownerOf" | "resourceHost">;

export function installMcpListing(
	scope: InstallMcpListingScope,
	state: ServerState,
	listing: McpToolListing,
	first = false,
): void {
	for (const name of state.registered) scope.registry.unregister?.(name);
	state.registered = [];
	state.unregistrable = [];
	state.dropped = listing.dropped ?? [];
	// Only the first listing is compared with the recording; a later change
	// on a live server already fails the stale spec's call with its own reason.
	if (first) {
		try {
			const recorded = scope.cachedCatalog(state);
			const change = recorded === null ? null : catalogChangeLine(state.declaration.id, recorded, listing);
			if (change !== null) state.catalogChange = change;
		} catch {
			// An unreadable cache has no recording to compare; the listing still installs.
		}
	}
	state.tools = listing.tools;
	state.truncated = listing.truncated;
	state.listing = listing;
	state.listingObservedAt = Date.now();
	const { declaration } = state;
	if (declaration.scope !== "client") {
		const served = mcpSurface(listing.tools);
		state.surface = { served, status: judgeServedSurfaceFor(scope, declaration, served) };
	}
	// The memo is read before the write replaces it, so a recorded prompt list carries over.
	if (declaration.scope !== "client") scope.cachedCatalog(state);
	publishMcpCatalog(scope, state);
	if (scope.isClosed() || state.connection.client() === null) return;
	for (const tool of listing.tools) {
		const name = mcpToolName(state.declaration.id, tool.name);
		if (name === null || scope.ownerOf(name) !== state || scope.registry.get(name) !== undefined) {
			state.unregistrable.push(tool.name);
			continue;
		}
		scope.registry.register(buildMcpToolSpec(scope, state, tool, name));
		state.registered.push(name);
	}
	for (const spec of resourceCapabilitySpecs(scope.resourceHost, state)) {
		const name = spec.name as DynamicToolName;
		if (scope.ownerOf(name) !== state || scope.registry.get(name) !== undefined) continue;
		scope.registry.register(spec);
		state.registered.push(name);
	}
	void refreshPrompts(scope.resourceHost, state);
	void refreshResources(scope.resourceHost, state);
}

/**
 * List the skills of a connected server that serves the extension and
 * record them. Listing reads entries only, never a skill file. A failed
 * listing leaves the tools alone and is reported when a skill is asked for.
 * Everyone who asks shares it, so it runs under no caller's signal.
 */
export function listSkillsFor(
	scope: Pick<McpCapabilityScope, "isClosed" | "options" | "catalogIdentity">,
	state: ServerState,
): Promise<void> {
	const client = state.connection.client();
	if (client === null) return Promise.resolve();
	const offered = mcpClientSkills(client, client.serverInfo()?.capabilities);
	if (offered.transport === null) return Promise.resolve();
	const { transport } = offered;
	state.skillsListing ??= (async () => {
		try {
			const listing = await listMcpSkills(transport);
			if (scope.isClosed() || state.connection.client() !== client) return;
			state.skills = { listing, listedAtMs: performance.now() };
			if (state.declaration.scope !== "client" && scope.options.persistCatalog !== false) {
				writeMcpSkillCatalog(scope.catalogIdentity(state.declaration), listing);
			}
		} catch (error) {
			if (state.connection.client() === client)
				state.skills = { failure: errorText(error), listedAtMs: performance.now() };
		}
	})().finally(() => {
		delete state.skillsListing;
	});
	return state.skillsListing;
}

type ConnectionScope = InstallMcpListingScope &
	Pick<
		McpCapabilityScope,
		| "elicitationHost"
		| "attestedNetwork"
		| "headerCredentials"
		| "oauthStorage"
		| "clientFactory"
		| "installExitHook"
		| "watchIdle"
		| "teardowns"
	>;

function startMcpConnection(scope: ConnectionScope, state: ServerState): void {
	const { options, elicitationHost } = scope;
	const { connection } = state;
	let acquired: McpClient | null = null;
	const open = (spec: McpServerSpec, clientOptions: McpClientOptions): McpClient =>
		countedMcpClient(scope.clientFactory(spec, clientOptions), connection, () => launch);
	const controller = new AbortController();
	const { declaration } = state;
	const placement = scope.launchPlacement(declaration);
	// Only the attestation grants network; a worker never reads it from the declaration it re-resolves.
	const sandboxNetwork = scope.attestedNetwork(declaration.id);
	const acquire = (): McpClient => {
		// Rehash immediately before acquisition.
		// The snapshot remains the authority; a fresh trust decision cannot
		// silently replace its digest, classes, or network grant.
		if (declaration.scope !== "client") {
			const current = resolveMcpServers(scope.trustOptions).servers.find((entry) => entry.id === declaration.id);
			if (current?.trust.status !== "trusted" || !sameMcpAdmission(current, declaration)) {
				throw new Error(
					`MCP server '${declaration.id}' changed or is no longer trusted since this session admitted it; review its declaration and entry files, then ${options.admitted === undefined ? "run /reload mcp" : "dispatch again"}`,
				);
			}
		}
		preparePluginDataDir(declaration);
		const placed = scope.launches.clientLaunch(declaration, state);
		const clientOptions: McpClientOptions = {
			workspaceRoot: placement.workspaceRoot,
			...(sandboxNetwork ? { sandboxNetwork: true } : {}),
			...placed,
			...(scope.fileTransfersPermitted(declaration.id) ? { fileTransfers: true } : {}),
			...(elicitationHost !== undefined
				? {
						elicitation: (request: McpElicitationRequest, context: McpElicitationContext) =>
							elicitationHost(declaration.id, request, context),
					}
				: {}),
			onFailure: (error) => connection.send({ type: "fail", launch, error }),
			...(declaration.timeoutMs !== null
				? { requestTimeoutMs: declaration.timeoutMs }
				: options.requestTimeoutMs !== undefined
					? { requestTimeoutMs: options.requestTimeoutMs }
					: {}),
		};
		if (declaration.url !== undefined) {
			// Read at acquire, for this server's own origin only; nothing is cached across launches.
			// An ACP client's server carries the values the client sent for it.
			const resolved =
				declaration.scope === "client"
					? { headers: state.clientHeaders ?? {} }
					: resolveMcpHeaders(declaration, scope.headerCredentials());
			if ("missing" in resolved) throw new McpError("auth", resolved.missing);
			// A server that sends no headers is sent its OAuth grant, if the operator signed in to it.
			const signedIn =
				declaration.scope !== "client" && Object.keys(declaration.headers).length === 0
					? mcpOAuthGrantFor(declaration, scope.oauthStorage())
					: null;
			return open(
				{
					id: declaration.id,
					url: declaration.url,
					headers: resolved.headers,
					...(signedIn !== null
						? {
								authorizer: createMcpOAuthAuthorizer(signedIn.ref, signedIn.grant, options.oauth?.fetch, scope.oauthStorage()),
							}
						: {}),
				},
				clientOptions,
			);
		}
		return open(
			{
				id: declaration.id,
				command: declaration.command,
				args: declaration.args,
				cwd: placement.cwd,
				...(declaration.plugin !== undefined ? { ownNodeFirst: true as const } : {}),
				// A plugin's envVars names pass from this process; no other scope gains any.
				env: {
					...mcpPassedEnvironment(declaration.envVars ?? []),
					...declaration.env,
				},
			},
			clientOptions,
		);
	};
	let closing: Promise<McpTeardownOutcome> | null = null;
	const close = (): Promise<McpTeardownOutcome> => {
		closing ??= (async () => {
			controller.abort();
			const outcome = (await acquired?.close()) ?? { complete: true };
			scope.teardowns.push({ id: declaration.id, outcome });
			connection.send({ type: "closed", launch });
			if (!outcome.complete) {
				process.stderr.write(
					`[gateway] mcp server ${declaration.id}: process group ${outcome.pgid} survived SIGKILL for ${outcome.boundMs}ms; recorded, not signalled again\n`,
				);
			}
			return outcome;
		})();
		return closing;
	};
	const serve = async (): Promise<void> => {
		try {
			// A launch the connection refused, or has already ended, never gets a client.
			const held = connection.now();
			if (held.kind !== "connecting" || held.launch !== launch) return;
			const client = acquire();
			acquired = client;
			scope.installExitHook();
			if (declaration.url !== undefined) scope.watchIdle();
			// The slash menu reads prompts synchronously, so a change is listed when it is announced;
			// one announced during a listing is listed again after it.
			client.onListChanged((primitive) => {
				if (primitive !== "prompts") return;
				void (state.promptsListing ?? Promise.resolve()).then(() => {
					if (connection.client() === client && client.listChanged("prompts"))
						return refreshPrompts(scope.resourceHost, state);
				});
			});
			await client.initialize(controller.signal);
			const listing = await client.listTools(controller.signal);
			await listEventsOf(state, client, controller.signal);
			connection.send({ type: "ready", launch, client, at: performance.now() });
			if (connection.client() !== client) return;
			installMcpListing(scope, state, listing, true);
			// Listed beside the tools, not before them: a slow skills/list never holds a tool call back.
			void listSkillsFor(scope, state);
		} catch (error) {
			connection.send({ type: "fail", launch, error });
			await close();
		}
	};
	// The owner holds the launch before its client exists, so a close can still prevent the client.
	const launch: McpLaunch = {
		ready: Promise.resolve().then(serve),
		close,
		killOnExit: () => acquired?.killOwnedOnExit(),
	};
	connection.send({ type: "start", launch });
}

/** Forget what the last launch listed, so the next one is discovered afresh. */
function forgetListing(scope: Pick<McpCapabilityScope, "registry">, state: ServerState): void {
	for (const name of state.registered) scope.registry.unregister?.(name);
	state.registered = [];
	state.unregistrable = [];
	state.refused.clear();
	delete state.skills;
	delete state.prompts;
	delete state.promptsObservedAt;
	delete state.listingObservedAt;
	delete state.resourceList;
	delete state.events;
	delete state.eventsFailure;
}

/** List a live server's tools and events again, for everyone who asks meanwhile and under no caller's signal. */
async function relistMcpServer(
	scope: ConnectionScope,
	state: ServerState,
	client: McpClient,
	launch: McpLaunch,
	withSkills: boolean,
): Promise<void> {
	// A notification received during tools/list stays dirty for the next
	// discovery; acknowledging after the response would lose it.
	client.acknowledgeToolsChanged();
	try {
		const listing = await client.listTools();
		await listEventsOf(state, client);
		if (state.connection.client() !== client) return;
		installMcpListing(scope, state, listing);
		if (withSkills) await listSkillsFor(scope, state);
	} catch (error) {
		state.connection.send({ type: "fail", launch, error });
		forgetListing(scope, state);
	} finally {
		state.connection.send({ type: "relist", launch, relist: null });
	}
}

/** Wait on work callers share. A caller's cancel ends its own wait and leaves the work to the others. */
export async function waitForShared(work: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
	await abortable(work, signal).catch((error: unknown) => {
		if (signal?.aborted !== true) throw error;
	});
	if (signal?.aborted) throw new McpError("aborted", "MCP discovery aborted");
}

export async function discoverMcpServer(
	scope: ConnectionScope,
	state: ServerState,
	signal?: AbortSignal,
	refresh = false,
): Promise<void> {
	if (signal?.aborted) throw new McpError("aborted", "MCP discovery aborted");
	if (scope.isClosed() || state.declaration.trust.status !== "trusted") return;
	const { connection } = state;
	// Declarations are a session snapshot, but a plugin's servers serve only
	// while the plugin still loads the content they were declared from.
	const plugin = state.declaration.plugin;
	const revoked = plugin !== undefined ? pluginServerRevocation(plugin, scope.options.cwd) : null;
	if (revoked !== null) {
		connection.send({ type: "revoke", reason: revoked });
		forgetListing(scope, state);
		return waitForShared(connection.ended(), signal);
	}
	const found = connection.now();
	// Never two process groups of one server: the last launch is gone before the next one starts.
	if (found.kind === "closing" || found.kind === "failed") await waitForShared(connection.ended(), signal);
	const settled = connection.now();
	if (settled.kind === "down" || (settled.kind === "failed" && settled === found)) {
		forgetListing(scope, state);
		startMcpConnection(scope, state);
	}
	// A caller whose launch crashed waits out the teardown too, so it finds the launch that a caller already waiting there
	// starts next. It joins that one, but no third, so a server that crashes at every launch still gets an answer.
	for (let joins = 0; joins < 2; joins += 1) {
		const joined = connection.now();
		connection.send({ type: "want", at: performance.now() });
		if (joined.kind !== "connecting") break;
		try {
			await waitForShared(joined.launch.ready.then(connection.ended), signal);
		} catch (error) {
			connection.send({ type: "cancel", launch: joined.launch });
			throw error;
		}
	}
	const live = connection.now();
	if (live.kind !== "up") return;
	const { client, launch } = live;
	const refreshLive = refresh && found.kind === "up";
	if (live.relist === null && !refreshLive && !client.toolsChanged() && !client.eventsChanged()) return;
	const relist = live.relist ?? relistMcpServer(scope, state, client, launch, refreshLive);
	connection.send({ type: "relist", launch, relist });
	await waitForShared(relist, signal);
}
