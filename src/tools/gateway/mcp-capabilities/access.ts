// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DynamicToolName } from "../../../core/tool-names.js";
import { isMcpResourceCapability } from "../../../core/tool-names.js";
import { errorText } from "../../../core/type-guards.js";
import { McpError, mcpClientSkills, pluginServerRevocation } from "../../../domains/mcp/index.js";
import { withPluginDiscoveryPass } from "../../../domains/plugins/index.js";
import type {
	GatewayMcpServer,
	McpCapabilitySource,
	McpClientServerSpec,
	McpEventServer,
	McpLaunchOptions,
	McpSkillAccess,
	McpSkillAccessOptions,
	ServerState,
} from "../mcp-capability-types.js";
import { listingForMcpServer, surfaceRefusalFor } from "./catalog-view.js";
import { listSkillsFor } from "./connection.js";
import {
	freshServerState,
	type McpCapabilityScope,
	mcpToolBaseName,
	mcpTrustRemedy,
	readOnlyLaunchRefusal,
	untrustedServerMessage,
} from "./scope.js";

export async function attachMcpClientServers(
	scope: Pick<McpCapabilityScope, "isClosed" | "registry" | "resolveStates" | "options" | "discover">,
	servers: ReadonlyArray<McpClientServerSpec>,
	attachOptions?: { start?: boolean },
): Promise<void> {
	if (scope.isClosed()) throw new Error("MCP capability source is closed");
	if (servers.length > 0 && !scope.registry.unregister) {
		throw new Error("MCP registry cannot remove session scoped tools");
	}
	const all = scope.resolveStates();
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
			cwd: scope.options.cwd,
			cwdRoot: scope.options.cwd,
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
	await Promise.all(added.map((state) => scope.discover(state)));
}

export async function detachMcpClientServers(
	scope: Pick<McpCapabilityScope, "getStates" | "closeClient" | "registry">,
): Promise<void> {
	const all = scope.getStates();
	if (all === null) return;
	const clients = [...all.values()].filter((state) => state.declaration.scope === "client");
	await Promise.all(clients.map((state) => scope.closeClient(state)));
	await Promise.all(clients.map((state) => state.connection?.ready));
	for (const state of clients) {
		for (const name of state.registered) scope.registry.unregister?.(name);
		all.delete(state.declaration.id);
	}
}

export async function refreshMcpServer(
	scope: Pick<McpCapabilityScope, "resolveStates" | "cachedCatalog" | "discover">,
	id: string,
	invokeOptions?: McpLaunchOptions,
): ReturnType<McpCapabilitySource["refresh"]> {
	if (invokeOptions?.signal?.aborted) throw new McpError("aborted", "MCP discovery aborted");
	const state = scope.resolveStates().get(id);
	if (state === undefined) return { listing: null, reason: `no MCP server named '${id}' is declared` };
	const trust = state.declaration.trust;
	if (trust.status !== "trusted") {
		return {
			listing: listingForMcpServer(scope, state),
			reason: untrustedServerMessage(id, trust),
		};
	}
	// Re-listing an already running server sends tools/list without launching anything.
	const refusal = state.client !== null ? null : readOnlyLaunchRefusal(state.declaration, invokeOptions?.readOnly);
	if (refusal !== null) return { listing: listingForMcpServer(scope, state), reason: refusal };
	await scope.discover(state, invokeOptions?.signal, true);
	await Promise.allSettled(
		[state.skillsListing, state.promptsListing, state.resourcesListing].filter((p) => p !== undefined),
	);
	return {
		listing: listingForMcpServer(scope, state),
		...(state.failure !== null ? { reason: `mcp server ${id} failed: ${state.failure}` } : {}),
	};
}

export async function ensureMcpCapability(
	scope: Pick<McpCapabilityScope, "ownerOf" | "discover" | "registry">,
	name: string,
	invokeOptions?: McpLaunchOptions,
): ReturnType<McpCapabilitySource["ensure"]> {
	if (invokeOptions?.signal?.aborted) throw new McpError("aborted", "MCP discovery aborted");
	const owner = scope.ownerOf(name);
	if (owner === null) return { spec: null, reason: `no declared MCP server owns ${name}` };
	const trust = owner.declaration.trust;
	if (trust.status !== "trusted") {
		return {
			spec: null,
			reason: untrustedServerMessage(owner.declaration.id, trust),
		};
	}
	// Resource capabilities are read by PanCode's rule, not the operator's, so they never start a server read-only.
	const toolName = mcpToolBaseName(owner.declaration.id, name);
	const refusal = readOnlyLaunchRefusal(
		owner.declaration,
		invokeOptions?.readOnly,
		isMcpResourceCapability(toolName) ? undefined : toolName,
	);
	if (refusal !== null) return { spec: null, reason: refusal };
	await scope.discover(owner, invokeOptions?.signal);
	const spec = scope.registry.get(name as DynamicToolName);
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
}

export function checkMcpEventAuthority(
	scope: Pick<McpCapabilityScope, "resolveStates" | "options" | "trustOptions" | "attended">,
	id: string,
	launch?: { readOnly?: boolean },
): string | null {
	const state = scope.resolveStates().get(id);
	if (state === undefined) {
		const declared = [...scope.resolveStates().keys()].sort();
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
	const revoked =
		declaration.plugin !== undefined ? pluginServerRevocation(declaration.plugin, scope.options.cwd) : null;
	if (revoked !== null) return revoked;
	const readOnly = readOnlyLaunchRefusal(declaration, launch?.readOnly);
	if (readOnly !== null && state.client === null) return readOnly;
	if (state.surface !== undefined) {
		const surface = surfaceRefusalFor(scope, state, `MCP server '${id}'`);
		if (surface !== null) return surface;
	}
	return null;
}

export async function resolveMcpEventServer(
	scope: Pick<McpCapabilityScope, "resolveStates" | "options" | "trustOptions" | "attended" | "discover">,
	id: string,
	launch?: McpLaunchOptions,
): Promise<McpEventServer> {
	const started = withPluginDiscoveryPass(
		(): { refusal: string } | { state: ServerState; discovery: Promise<void> } => {
			const authorityRefusal = checkMcpEventAuthority(scope, id, launch);
			if (authorityRefusal !== null) return { refusal: authorityRefusal };
			const state = scope.resolveStates().get(id);
			if (state === undefined) return { refusal: `no MCP server named '${id}' is declared` };
			// A subscriber reconnecting after the server exited gets a relaunch, the way a failed tool call's next call does.
			const exited = state.client?.state().status;
			if (state.failure === null && (exited === "failed" || exited === "closed")) {
				const reason = state.client?.state();
				state.failure = reason?.status === "failed" ? reason.reason : "the server exited";
			}
			try {
				return { state, discovery: scope.discover(state, launch?.signal) };
			} catch (error) {
				return { refusal: `MCP server '${id}' could not be reached: ${errorText(error)}` };
			}
		},
	);
	if ("refusal" in started) return started;
	const { state, discovery } = started;
	try {
		await discovery;
	} catch (error) {
		return { refusal: `MCP server '${id}' could not be reached: ${errorText(error)}` };
	}
	if (state.failure !== null) return { refusal: `MCP server '${id}' failed: ${state.failure}` };
	const client = state.client;
	if (client === null) return { refusal: `MCP server '${id}' is not running` };
	const surface = surfaceRefusalFor(scope, state, `MCP server '${id}'`);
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
}

export async function resolveMcpSkillAccess(
	scope: Pick<McpCapabilityScope, "resolveStates" | "discover" | "isClosed" | "options" | "catalogIdentity">,
	id: string,
	invokeOptions?: McpSkillAccessOptions,
): Promise<McpSkillAccess> {
	if (invokeOptions?.signal?.aborted) throw new McpError("aborted", "MCP discovery aborted");
	const state = scope.resolveStates().get(id);
	if (state === undefined) return { transport: null, reason: `no MCP server named '${id}' is declared` };
	const prior = state.skills;
	const { declaration } = state;
	if (declaration.scope === "client") {
		return { transport: null, reason: `skills of ACP client server ${id} are not loaded` };
	}
	if (declaration.trust.status !== "trusted") {
		return {
			transport: null,
			reason: untrustedServerMessage(id, declaration.trust),
		};
	}
	const refusal = readOnlyLaunchRefusal(declaration, invokeOptions?.readOnly);
	if (refusal !== null) return { transport: null, reason: refusal };
	await scope.discover(state, invokeOptions?.signal);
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
		(held === prior && (invokeOptions?.relist === true || performance.now() - held.listedAtMs >= held.listing.ttlMs))
	) {
		await listSkillsFor(scope, state, invokeOptions?.signal);
	}
	const listed = state.skills;
	if (listed === undefined) return { transport: null, reason: `mcp server ${id} has not listed its skills` };
	if ("failure" in listed) {
		return { transport: null, reason: `mcp server ${id} could not list its skills: ${listed.failure}` };
	}
	return { transport: offered.transport, listing: listed.listing, declaration };
}
