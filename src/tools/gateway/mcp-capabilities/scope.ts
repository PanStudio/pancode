// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { makeDirectorySync } from "../../../core/make-directory.js";
import type { DynamicToolName } from "../../../core/tool-names.js";
import { mcpToolActionClass } from "../../../domains/mcp/action-classes.js";
import type {
	McpCatalogIdentity,
	McpClient,
	McpClientOptions,
	McpFileArgument,
	McpServerCatalog,
	McpServerSpec,
	McpSurface,
	McpTeardownOutcome,
	McpToolDescriptor,
	McpToolListing,
	McpTrustActionClass,
	ResolvedMcpServer,
} from "../../../domains/mcp/index.js";
import { mcpFileModelSchema, mcpFileSchema, mcpOriginOf, resolveMcpServers } from "../../../domains/mcp/index.js";
import type { openAuthStorage } from "../../../domains/providers/auth/index.js";
import type { StoreBackend } from "../../../domains/store/index.js";
import type { ToolSpec } from "../../tool-spec.js";
import { errorMessage } from "../mcp-call-results.js";
import type {
	GatewayMcpServer,
	McpCapabilitySourceOptions,
	McpCloseReport,
	McpDeclarationReload,
	McpServerListing,
	McpServerSurfaceListing,
	McpTeardownReport,
	OwnedConnection,
	ServerState,
} from "../mcp-capability-types.js";
import { type createMcpLaunchPlanner, launchConfinement, type McpLaunchDecision } from "../mcp-launch.js";
import type { McpResourceHost } from "../mcp-resources.js";

/** How long a remote server's client stays open with no call, and how often that is checked. */
export const MCP_REMOTE_IDLE_MS = 5 * 60_000;
export const MCP_REMOTE_IDLE_SWEEP_MS = 30_000;

export interface NamedTool {
	name: string;
	description: string;
	annotations?: Record<string, unknown> | null;
}

export interface McpCapabilityScope {
	readonly options: McpCapabilitySourceOptions;
	readonly registry: McpCapabilitySourceOptions["registry"];
	readonly trustOptions: Parameters<typeof resolveMcpServers>[0];
	readonly attended: boolean;
	readonly clientFactory: (spec: McpServerSpec, options: McpClientOptions) => McpClient;
	readonly elicitationHost: McpCapabilitySourceOptions["elicitation"];
	readonly headerCredentials: NonNullable<McpCapabilitySourceOptions["headerCredentials"]>;
	readonly oauthStorage: () => ReturnType<typeof openAuthStorage>;
	readonly launches: ReturnType<typeof createMcpLaunchPlanner>;
	readonly resourceHost: McpResourceHost;
	readonly teardowns: McpTeardownReport[];
	readonly isClosed: () => boolean;
	readonly getStates: () => Map<string, ServerState> | null;
	readonly resolveStates: () => Map<string, ServerState>;
	readonly ownerOf: (name: string) => ServerState | null;
	readonly storeBackend: () => () => Promise<StoreBackend>;
	readonly installExitHook: () => void;
	readonly closeClient: (state: ServerState) => Promise<McpTeardownOutcome> | undefined;
	readonly failWith: (state: ServerState, error: unknown) => void;
	readonly watchIdle: (state: ServerState) => void;
	readonly launchPlacement: (declaration: GatewayMcpServer) => { cwd: string; workspaceRoot: string };
	readonly attestedNetwork: (serverId: string) => boolean;
	readonly fileTransfersPermitted: (serverId: string) => boolean;
	readonly catalogIdentity: (declaration: GatewayMcpServer) => McpCatalogIdentity;
	readonly cachedCatalog: (state: ServerState) => McpServerCatalog | null;
	readonly surfaceOf: (state: ServerState) => McpServerSurfaceListing | null;
	readonly surfaceRefusal: (state: ServerState, name: string) => string | null;
	readonly judgeServedSurface: (declaration: ResolvedMcpServer, served: McpSurface) => McpServerSurfaceListing;
	readonly publishCatalog: (state: ServerState) => void;
	readonly makeSpec: (state: ServerState, tool: McpToolDescriptor, name: DynamicToolName) => ToolSpec;
	readonly installListing: (state: ServerState, listing: McpToolListing) => void;
	readonly listSkills: (state: ServerState, signal?: AbortSignal) => Promise<void>;
	readonly startConnection: (state: ServerState) => OwnedConnection;
	readonly discover: (state: ServerState, signal?: AbortSignal, refresh?: boolean) => Promise<void>;
	readonly listingFor: (state: ServerState) => McpServerListing;
}

export function actionClassFor(declaration: GatewayMcpServer, tool: NamedTool): McpTrustActionClass {
	return mcpToolActionClass(declaration, { name: tool.name, annotations: tool.annotations ?? null });
}

/**
 * Why a read-only turn may not start `declaration`'s server, or null when it
 * may. A call to a tool the operator classes read, through toolActionClasses,
 * may start it too: admission would admit that call by the same rule
 * (f1cae16c5), and the server's own readOnlyHint is unknown before launch.
 */
export function readOnlyLaunchRefusal(
	declaration: GatewayMcpServer,
	readOnly: boolean | undefined,
	toolName?: string,
): string | null {
	if (readOnly !== true || declaration.trust.actionClass === "read") return null;
	if (
		toolName !== undefined &&
		mcpToolActionClass(declaration, { name: toolName, annotations: null }, { readOnly: true }) === "read"
	) {
		return null;
	}
	return `mcp server ${declaration.id} is trusted as ${declaration.trust.actionClass}, and a read-only turn starts only servers trusted as read or for a tool the operator classes read`;
}

export function objectiveOf(tool: NamedTool): string {
	return tool.description.trim().length > 0 ? tool.description.trim() : `MCP tool ${tool.name}`;
}

/**
 * The description a registered spec and a cached descriptor both carry, so
 * discovery reads identically whether the metadata came off a live listing or
 * off disk and a caller can never tell the two apart by shape alone.
 */
export function describeTool(
	declaration: GatewayMcpServer,
	tool: NamedTool,
	decision: McpLaunchDecision | null,
): string {
	if (declaration.url !== undefined) {
		const where =
			declaration.scope === "client" ? "supplied by the ACP client for this session" : `${declaration.scope} scope`;
		return `${objectiveOf(tool)}\nRemote MCP server ${declaration.id} at ${mcpOriginOf(declaration.url)} (${where}), trusted with action class ${actionClassFor(declaration, tool)}; it runs off this machine, and what a call sends leaves it.`;
	}
	if (declaration.scope === "client") {
		return `${objectiveOf(tool)}\nLocal MCP server ${declaration.id}, supplied by the ACP client for this session. Its calls use the gateway's unknown action class and session autonomy.`;
	}
	return `${objectiveOf(tool)}\nLocal MCP server ${declaration.id} (${declaration.scope} scope), trusted with action class ${actionClassFor(declaration, tool)}${decision !== null ? `; ${launchConfinement(decision)}` : ""}.`;
}

/** A tool's description and parameters as the model sees them, with its file arguments when the server takes files. */
export function toolFilePresentation(
	declaration: GatewayMcpServer,
	tool: { name: string; description: string; inputSchema: Record<string, unknown> },
	filesOffered: boolean,
	launch: McpLaunchDecision | null,
): {
	description: string;
	parameters: Record<string, unknown>;
	fileArguments: ReadonlyArray<McpFileArgument> | null;
} {
	const fileSchema = filesOffered ? mcpFileSchema(tool.inputSchema) : null;
	const fileArguments = fileSchema?.kind === "files" ? fileSchema.arguments : null;
	const described = describeTool(declaration, tool, launch);
	const description =
		fileSchema?.kind === "unsupported"
			? `${described}\nPanCode does not send files to this tool: ${fileSchema.reason}.`
			: described;
	const parameters = fileArguments !== null ? mcpFileModelSchema(tool.inputSchema, fileArguments) : tool.inputSchema;
	return { description, parameters, fileArguments };
}

/** Remedies name the CLI first: it exists in every session, interactive or not. */
export function mcpTrustRemedy(id: string): { remedy: string; interactiveRemedy: string } {
	return { remedy: `pancode mcp trust ${id}`, interactiveRemedy: `/mcp trust ${id}` };
}

/** Create the `${PLUGIN_DATA}` directory (and any declared subdirectory cwd under it) before launch. */
export function preparePluginDataDir(declaration: GatewayMcpServer): void {
	if (declaration.plugin === undefined || declaration.command === undefined) return;
	const { dataDir, id } = declaration.plugin;
	try {
		makeDirectorySync(dataDir, 0o700);
		if (declaration.cwdRoot !== dataDir || declaration.cwd === undefined || declaration.cwd === dataDir) return;
		const relative = path.relative(dataDir, declaration.cwd);
		if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) return;
		let cursor = realpathSync(dataDir);
		for (const segment of relative.split(path.sep)) {
			if (segment.length === 0 || segment === ".") continue;
			const next = path.join(cursor, segment);
			let stat: ReturnType<typeof lstatSync> | undefined;
			try {
				stat = lstatSync(next);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			if (stat === undefined) {
				mkdirSync(next, { mode: 0o700 });
			} else if (stat.isSymbolicLink() || !stat.isDirectory()) {
				// Leave symlink or non-directory refusal to containedCwd at spawn.
				return;
			}
			cursor = next;
		}
	} catch (error) {
		throw new Error(`the data directory of plugin ${id} cannot be created: ${errorMessage(error)}`);
	}
}

/** Serialize an argv vector for the shell classifier only. No shell executes this text. */
export function quoted(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function createMcpDeclarationReloader(deps: {
	isClosed: () => boolean;
	trustOptions: Parameters<typeof resolveMcpServers>[0];
	states: () => Map<string, ServerState>;
	close: (state: ServerState) => Promise<unknown> | undefined;
	unregister: (name: DynamicToolName) => void;
	admit: (declaration: ResolvedMcpServer) => GatewayMcpServer;
	setDiagnostics: (next: string[]) => void;
}): () => Promise<McpDeclarationReload | null> {
	let tail: Promise<unknown> = Promise.resolve();
	const run = async (): Promise<McpDeclarationReload | null> => {
		if (deps.isClosed()) throw new Error("MCP capability source is closed");
		const resolved = resolveMcpServers(deps.trustOptions);
		const reload = await swapMcpDeclarations(deps.states(), resolved.servers, deps);
		if (reload === null) return null;
		const nextDiagnostics = resolvedDiagnostics(resolved);
		deps.setDiagnostics(nextDiagnostics);
		return { ...reload, diagnostics: [...nextDiagnostics] };
	};
	return () => {
		const next = tail.then(run, run);
		tail = next.catch(() => undefined);
		return next;
	};
}

function sameStringList(a: ReadonlyArray<string> | undefined, b: ReadonlyArray<string> | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
	return true;
}

/** Whether `current` admits what the session's snapshot `admitted` did: same file, digest, trust, classes, network grant and file targets. */
export function sameMcpAdmission(current: ResolvedMcpServer, admitted: GatewayMcpServer): boolean {
	return (
		current.scope === admitted.scope &&
		current.path === admitted.path &&
		current.digest === admitted.digest &&
		current.trust.status === admitted.trust.status &&
		current.trust.actionClass === admitted.trust.actionClass &&
		(current.trust.status === "trusted" ? current.trust.network : undefined) ===
			(admitted.trust.status === "trusted" ? admitted.trust.network : undefined) &&
		sameStringList(
			current.trust.status === "trusted" ? current.trust.allow : undefined,
			admitted.trust.status === "trusted" ? admitted.trust.allow : undefined,
		) &&
		sameStringList(current.fileTargets, admitted.fileTargets)
	);
}

export function resolvedDiagnostics(resolved: ReturnType<typeof resolveMcpServers>): string[] {
	return [
		...resolved.diagnostics.map((entry) => `${entry.scope} ${entry.path}: ${entry.message}`),
		...resolved.trustDiagnostics,
	];
}

/** A server not yet launched this session. An ACP client's server has no catalog to read. */
export function freshServerState(declaration: GatewayMcpServer): ServerState {
	return {
		declaration,
		client: null,
		connection: null,
		tools: [],
		truncated: false,
		registered: [],
		unregistrable: [],
		refused: new Map(),
		failure: null,
		catalog: declaration.scope === "client" ? null : undefined,
	};
}

/**
 * The swap `/reload mcp` makes: the session's declared servers against a fresh resolve. A removed or changed
 * server closes and its tools unregister; an added or changed one enters unlaunched, with the trust its
 * declaration holds now. Every declared server left untrusted is named, changed or not. Nothing is swapped while
 * a server it would close has a call in flight.
 */
async function swapMcpDeclarations(
	states: Map<string, ServerState>,
	resolved: ReadonlyArray<ResolvedMcpServer>,
	host: {
		close(state: ServerState): Promise<unknown> | undefined;
		unregister(name: DynamicToolName): void;
		admit(declaration: ResolvedMcpServer): GatewayMcpServer;
	},
): Promise<Omit<McpDeclarationReload, "diagnostics"> | null> {
	const reload: Omit<McpDeclarationReload, "diagnostics"> = {
		added: [],
		removed: [],
		changed: [],
		unchanged: [],
		needsTrust: [],
	};
	const retired: ServerState[] = [];
	const entering: ResolvedMcpServer[] = [];
	for (const state of states.values()) {
		if (state.declaration.scope === "client") continue;
		const next = resolved.find((declaration) => declaration.id === state.declaration.id);
		if (next !== undefined && sameMcpAdmission(next, state.declaration)) {
			reload.unchanged.push(next.id);
			continue;
		}
		retired.push(state);
		if (next === undefined) reload.removed.push(state.declaration.id);
		else {
			reload.changed.push(next.id);
			entering.push(next);
		}
	}
	if (retired.some((state) => (state.inflight ?? 0) > 0)) return null;
	for (const declaration of resolved) {
		if (states.has(declaration.id)) continue;
		reload.added.push(declaration.id);
		entering.push(declaration);
	}
	await Promise.all(retired.map((state) => host.close(state)));
	await Promise.all(retired.map((state) => state.connection?.ready));
	for (const state of retired) {
		for (const name of state.registered) host.unregister(name);
		states.delete(state.declaration.id);
	}
	for (const declaration of entering) states.set(declaration.id, freshServerState(host.admit(declaration)));
	for (const state of states.values()) {
		if (state.declaration.scope !== "client" && state.declaration.trust.status !== "trusted")
			reload.needsTrust.push(state.declaration.id);
	}
	for (const ids of Object.values(reload)) ids.sort();
	return reload;
}

/** The servers whose process group outlived its teardown. */
export function closeReport(teardowns: ReadonlyArray<McpTeardownReport>): McpCloseReport {
	return {
		incomplete: teardowns.flatMap(({ id, outcome }) =>
			outcome.complete ? [] : [{ id, pgid: outcome.pgid, boundMs: outcome.boundMs }],
		),
	};
}
