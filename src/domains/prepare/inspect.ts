// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import {
	hashFileSha256,
	hasUvProject,
	type ParsedUvToolCommand,
	parseUvToolCommand,
	readPythonVersionFile,
} from "../../core/offline-readiness.js";
import { pancodeWorkspaceRoot } from "../../core/project-root.js";
import { pancodeConfigPath } from "../../core/xdg.js";
import { loadPluginMcpFile, type McpStdioServerDeclaration, resolveMcpServers } from "../mcp/index.js";
import { bundledPluginCatalog, listInstalledPlugins } from "../plugins/index.js";

export interface PreparedMcpTarget {
	declaration: McpStdioServerDeclaration;
	parsed: ParsedUvToolCommand;
}

export interface SkippedMcpTarget {
	id: string;
	spec: string;
	specDigest: string;
	reason: string;
}

export interface ProjectOfflinePythonTarget {
	pythonVersion: string | null;
	uvLockSha256: string;
	pyprojectSha256: string | null;
}

export interface ProjectOfflineTargets {
	projectRoot: string;
	python: ProjectOfflinePythonTarget | null;
	mcpServers: PreparedMcpTarget[];
	skippedUntrusted: SkippedMcpTarget[];
}

export interface InspectOfflineTargetsOptions {
	/** Project plugin IDs just installed in the current `hub new` invocation. */
	admittedPluginIds?: ReadonlySet<string>;
}

/**
 * Inspect what `cwd`'s project needs for an offline first run, without creating any files or spawning subprocesses.
 * Standalone prepare admits only servers a session would start (trusted user, project and loadable-plugin servers);
 * every other declared uvx/uv-tool-run server is reported in `skippedUntrusted` with its trust command and never run.
 * Inside `hub new`, `admittedPluginIds` admits the catalog packs that same invocation just installed.
 */
export function inspectProjectOfflineTargets(
	cwd: string,
	options: InspectOfflineTargetsOptions = {},
): ProjectOfflineTargets {
	const projectRoot = pancodeWorkspaceRoot(cwd);
	const uvLockSha256 = hasUvProject(projectRoot) ? hashFileSha256(join(projectRoot, "uv.lock")) : null;
	const python: ProjectOfflinePythonTarget | null =
		uvLockSha256 !== null
			? {
					pythonVersion: readPythonVersionFile(projectRoot),
					uvLockSha256,
					pyprojectSha256: hashFileSha256(join(projectRoot, "pyproject.toml")),
				}
			: null;

	const mcpServers: PreparedMcpTarget[] = [];
	const skippedUntrusted: SkippedMcpTarget[] = [];
	const seenIds = new Set<string>();

	// Pass pancodeConfigPath() so read-only callers such as doctor create nothing on an untouched home.
	const resolved = resolveMcpServers({ cwd: projectRoot, configDir: pancodeConfigPath() });
	for (const server of resolved.servers) {
		seenIds.add(server.id);
		if ("url" in server) continue;
		const parsed = parseUvToolCommand(server.command, server.args);
		if (parsed === null) continue;
		if (server.trust.status === "trusted") {
			mcpServers.push({ declaration: server, parsed });
		} else {
			skippedUntrusted.push({
				id: server.id,
				spec: parsed.spec,
				specDigest: parsed.specDigest,
				reason: server.trust.reason,
			});
		}
	}

	let corePins: Map<string, string> | undefined;
	const corePin = (id: string): string | undefined => {
		corePins ??= new Map(
			bundledPluginCatalog([])
				.filter((row) => row.kind === "plugin" && row.tier === "core" && row.sha256 !== undefined)
				.map((row) => [row.name, row.sha256 as string]),
		);
		return corePins.get(id);
	};

	const projectPlugins = listInstalledPlugins(projectRoot, { scope: "project", all: true });
	for (const item of projectPlugins) {
		if (item.trustBlocked !== true || !item.valid || !item.compatible || !item.enabled || item.provenance === undefined)
			continue;
		const isCatalog = typeof item.origin === "object" && item.origin.kind === "catalog";
		const isCorePinned =
			item.kind === "plugin" &&
			item.trust === "trusted" &&
			isCatalog &&
			corePin(item.id) === item.provenance.contentDigest;
		const isAdmittedFromHubNew =
			isCatalog && item.trust === "trusted" && options.admittedPluginIds?.has(item.id) === true;
		const loaded = loadPluginMcpFile({
			id: item.id,
			scope: item.scope,
			rootPath: item.provenance.canonicalRoot,
			contentDigest: item.provenance.contentDigest,
			workspaceRoot: projectRoot,
			core: isCorePinned,
		});
		for (const server of loaded.servers) {
			if (seenIds.has(server.id)) continue;
			seenIds.add(server.id);
			if ("url" in server) continue;
			const parsed = parseUvToolCommand(server.command, server.args);
			if (parsed === null) continue;
			if (isAdmittedFromHubNew) {
				mcpServers.push({ declaration: server, parsed });
			} else {
				skippedUntrusted.push({
					id: server.id,
					spec: parsed.spec,
					specDigest: parsed.specDigest,
					reason: `project plugin '${item.id}' is not trusted for this workspace yet; review with /trust or run \`pancode config trust plugins\``,
				});
			}
		}
	}

	return { projectRoot, python, mcpServers, skippedUntrusted };
}
