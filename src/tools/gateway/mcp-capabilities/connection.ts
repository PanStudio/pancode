// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { offlineMcpLaunchEnv } from "../../../core/offline-readiness.js";
import type { DynamicToolName } from "../../../core/tool-names.js";
import { mcpToolName } from "../../../core/tool-names.js";
import type {
	McpClient,
	McpClientOptions,
	McpElicitationContext,
	McpElicitationRequest,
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
import { errorMessage } from "../mcp-call-results.js";
import type { OwnedConnection, ServerState } from "../mcp-capability-types.js";
import { catalogChangeLine } from "../mcp-catalog-change.js";
import { refreshPrompts, refreshResources, resourceCapabilitySpecs } from "../mcp-resources.js";
import { judgeServedSurfaceFor, publishMcpCatalog } from "./catalog-view.js";
import { type McpCapabilityScope, preparePluginDataDir, sameMcpAdmission } from "./scope.js";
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
		state.eventsFailure = errorMessage(error);
	}
}

export type InstallMcpListingScope = BuildMcpToolSpecScope &
	Pick<McpCapabilityScope, "registry" | "cachedCatalog" | "catalogIdentity" | "isClosed" | "ownerOf" | "resourceHost">;

export function installMcpListing(scope: InstallMcpListingScope, state: ServerState, listing: McpToolListing): void {
	for (const name of state.registered) scope.registry.unregister?.(name);
	state.registered = [];
	state.unregistrable = [];
	state.dropped = listing.dropped ?? [];
	// Only the first listing is compared with the recording; a later change
	// on a live server already fails the stale spec's call with its own reason.
	if (state.listed !== true) {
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
	state.listed = true;
	const { declaration } = state;
	if (declaration.scope !== "client") {
		const served = mcpSurface(listing.tools);
		state.surface = { served, status: judgeServedSurfaceFor(scope, declaration, served) };
	}
	// The memo is read before the write replaces it, so a recorded prompt list carries over.
	if (declaration.scope !== "client") scope.cachedCatalog(state);
	publishMcpCatalog(scope, state);
	for (const tool of listing.tools) {
		if (scope.isClosed() || state.client === null || state.failure !== null) return;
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
 */
export function listSkillsFor(
	scope: Pick<McpCapabilityScope, "isClosed" | "options" | "catalogIdentity">,
	state: ServerState,
	signal?: AbortSignal,
): Promise<void> {
	const client = state.client;
	if (client === null) return Promise.resolve();
	const offered = mcpClientSkills(client, client.serverInfo()?.capabilities);
	if (offered.transport === null) return Promise.resolve();
	const { transport } = offered;
	state.skillsListing ??= (async () => {
		try {
			const listing = await listMcpSkills(transport, signal);
			if (scope.isClosed() || state.client !== client) return;
			state.skills = { listing, listedAtMs: Date.now() };
			if (state.declaration.scope !== "client" && scope.options.persistCatalog !== false) {
				writeMcpSkillCatalog(scope.catalogIdentity(state.declaration), listing);
			}
		} catch (error) {
			if (state.client === client) state.skills = { failure: errorMessage(error), listedAtMs: Date.now() };
		}
	})().finally(() => {
		delete state.skillsListing;
	});
	return state.skillsListing;
}

export type ConnectionScope = InstallMcpListingScope &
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

function startMcpConnection(scope: ConnectionScope, state: ServerState): OwnedConnection {
	const { options, elicitationHost } = scope;
	const controller = new AbortController();
	const { declaration } = state;
	const placement = scope.launchPlacement(declaration);
	// Only the attestation grants network; a worker never reads it from the declaration it re-resolves.
	const sandboxNetwork = scope.attestedNetwork(declaration.id);
	// PERF W3: reserve ownership before the lazy import, so close can fence acquisition.
	const loaded = (async () => {
		const { createMcpConnection } = await import("../../../domains/mcp/connection-lifecycle.js");
		return createMcpConnection({
			signal: controller.signal,
			acquire: () => {
				// Rehash after the lazy import, immediately before acquisition.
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
					onFailure: (error) => {
						scope.failWith(state, error);
						void scope.closeClient(state);
					},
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
					return scope.clientFactory(
						{
							id: declaration.id,
							url: declaration.url,
							headers: resolved.headers,
							...(signedIn !== null
								? {
										authorizer: createMcpOAuthAuthorizer(
											signedIn.ref,
											signedIn.grant,
											options.oauth?.fetch,
											scope.oauthStorage(),
										),
									}
								: {}),
						},
						clientOptions,
					);
				}
				const baseEnv = {
					...mcpPassedEnvironment(declaration.envVars ?? []),
					...declaration.env,
				};
				const offlineEnv = offlineMcpLaunchEnv(scope.options.cwd, {
					id: declaration.id,
					command: declaration.command,
					args: declaration.args,
					env: baseEnv,
				});
				return scope.clientFactory(
					{
						id: declaration.id,
						command: declaration.command,
						args: declaration.args,
						cwd: placement.cwd,
						...(declaration.plugin !== undefined ? { ownNodeFirst: true as const } : {}),
						// A plugin's envVars names pass from this process; no other scope gains any.
						env: {
							...baseEnv,
							...offlineEnv,
						},
					},
					clientOptions,
				);
			},
			onAcquired: (client) => {
				state.client = client;
				scope.installExitHook();
				// The slash menu reads prompts synchronously, so a change is listed when it is announced;
				// one announced during a listing is listed again after it.
				client.onListChanged((primitive) => {
					if (primitive !== "prompts") return;
					void (state.promptsListing ?? Promise.resolve()).then(() => {
						if (state.client === client && client.listChanged("prompts")) return refreshPrompts(scope.resourceHost, state);
					});
				});
				if (declaration.url !== undefined) scope.watchIdle(state);
			},
		});
	})();
	let closing: Promise<McpTeardownOutcome> | null = null;
	const close = (): Promise<McpTeardownOutcome> => {
		controller.abort();
		closing ??= loaded
			.then((connection) => connection.close())
			.then((outcome) => {
				scope.teardowns.push({ id: declaration.id, outcome });
				state.client = null;
				if (!outcome.complete) {
					process.stderr.write(
						`[gateway] mcp server ${declaration.id}: process group ${outcome.pgid} survived SIGKILL for ${outcome.boundMs}ms; recorded, not signalled again\n`,
					);
				}
				return outcome;
			});
		return closing;
	};
	const ready = (async () => {
		try {
			const connection = await loaded;
			const { client, listing } = await connection.ready;
			if (scope.isClosed() || controller.signal.aborted || state.client !== client || state.failure !== null) return;
			await listEventsOf(state, client, controller.signal);
			if (scope.isClosed() || controller.signal.aborted || state.client !== client || state.failure !== null) return;
			installMcpListing(scope, state, listing);
			// Listed beside the tools, not before them: a slow skills/list never holds a tool call back.
			void listSkillsFor(scope, state);
		} catch (error) {
			scope.failWith(state, error);
			await close();
		}
	})();
	return { ready, close };
}

export async function discoverMcpServer(
	scope: ConnectionScope,
	state: ServerState,
	signal?: AbortSignal,
	refresh = false,
): Promise<void> {
	const aborted = () => new McpError("aborted", "MCP discovery aborted");
	if (signal?.aborted) throw aborted();
	if (scope.isClosed() || state.declaration.trust.status !== "trusted") return;
	// Declarations are a session snapshot, but a plugin's servers serve only
	// while the plugin still loads the content they were declared from.
	const plugin = state.declaration.plugin;
	const revoked = plugin !== undefined ? pluginServerRevocation(plugin, scope.options.cwd) : null;
	if (revoked !== null || state.failure !== null || state.recovery !== undefined || state.relaunch === true) {
		// Concurrent callers share recovery; never overlap process groups or
		// replay the failed call. Discovery revalidates the live tool list.
		state.recovery ??= (async () => {
			state.relaunch = false;
			await scope.closeClient(state);
			state.connection = null;
			state.client = null;
			state.listed = false;
			state.failure = null;
			delete state.needsAuth;
			delete state.skills;
			for (const name of state.registered) scope.registry.unregister?.(name);
			state.registered = [];
			state.unregistrable = [];
			state.refused.clear();
			delete state.prompts;
			delete state.promptsObservedAt;
			delete state.listingObservedAt;
			delete state.resourceList;
			delete state.events;
			delete state.eventsFailure;
		})();
		await state.recovery;
		delete state.recovery;
		if (revoked !== null) {
			state.failure = revoked;
			return;
		}
		if (scope.isClosed() || signal?.aborted) return;
	}
	const refreshLive = refresh && state.listed === true;
	state.connection ??= startMcpConnection(scope, state);
	const connection = state.connection;
	const onAbort = (): void => {
		state.failure = errorMessage(aborted());
		void connection.close();
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		await connection.ready;
		if (signal?.aborted) {
			await connection.close();
			throw aborted();
		}
		const client = state.client;
		if (scope.isClosed() || client === null || state.failure !== null) return;
		if (refreshLive || client.toolsChanged() || client.eventsChanged() || state.refreshing !== undefined) {
			state.refreshing ??= (async () => {
				// A notification received during tools/list stays dirty for the next
				// discovery; acknowledging after the response would lose it.
				client.acknowledgeToolsChanged();
				try {
					const listing = await client.listTools(signal);
					if (scope.isClosed() || signal?.aborted || state.client !== client || state.failure !== null) return;
					await listEventsOf(state, client, signal);
					if (scope.isClosed() || signal?.aborted || state.client !== client || state.failure !== null) return;
					installMcpListing(scope, state, listing);
					if (refreshLive) await listSkillsFor(scope, state, signal);
				} catch (error) {
					state.failure ??= errorMessage(error);
					await scope.closeClient(state);
					for (const name of state.registered) scope.registry.unregister?.(name);
					state.registered = [];
					state.listed = false;
				}
			})().finally(() => {
				delete state.refreshing;
			});
			await state.refreshing;
			if (signal?.aborted) throw aborted();
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}
