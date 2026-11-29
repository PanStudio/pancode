// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import {
	type OfflineNetworkIsolation,
	readOfflineReadiness,
	uvCacheMatchesRecord,
	venvPythonPath,
} from "../../core/offline-readiness.js";
import { inspectProjectOfflineTargets } from "./inspect.js";

export type OfflineReadinessAssessment =
	| {
			status: "not-needed";
			projectRoot: string;
	  }
	| {
			status: "never-prepared";
			projectRoot: string;
			items: string[];
	  }
	| {
			status: "stale";
			projectRoot: string;
			reasons: string[];
			preparedAt?: string;
	  }
	| {
			status: "not-ready";
			projectRoot: string;
			reasons: string[];
			preparedAt: string;
	  }
	| {
			status: "ready";
			projectRoot: string;
			items: string[];
			preparedAt: string;
			networkIsolation: OfflineNetworkIsolation;
	  };

/**
 * Pure read-only assessment of the workspace's offline readiness for `pancode doctor`.
 * Creates no files and spawns no processes.
 */
export function assessProjectOfflineReadiness(
	cwd: string,
	options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): OfflineReadinessAssessment {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const targets = inspectProjectOfflineTargets(cwd);
	const declaredMcp = [
		...targets.mcpServers.map((target) => ({
			id: target.declaration.id,
			spec: target.parsed.spec,
			specDigest: target.parsed.specDigest,
		})),
		...targets.skippedUntrusted.map((skipped) => ({
			id: skipped.id,
			spec: skipped.spec,
			specDigest: skipped.specDigest,
		})),
	];
	const expectedItems = [
		...(targets.python !== null ? ["python"] : []),
		...declaredMcp.map((entry) => `mcp:${entry.id}`),
	];
	if (expectedItems.length === 0) {
		return { status: "not-needed", projectRoot: targets.projectRoot };
	}

	const read = readOfflineReadiness(targets.projectRoot);
	if (read.status === "missing") {
		return { status: "never-prepared", projectRoot: targets.projectRoot, items: expectedItems };
	}
	if (read.status === "invalid") {
		return {
			status: "stale",
			projectRoot: targets.projectRoot,
			reasons: [`readiness record is unreadable (${read.reason})`],
		};
	}

	const { record } = read;
	const staleReasons: string[] = [];
	const failedReasons: string[] = [];

	if (!uvCacheMatchesRecord(record, env)) {
		staleReasons.push(
			record.uvCacheDir !== null
				? `uv cache directory ${record.uvCacheDir} is missing or UV_CACHE_DIR changed`
				: "uv cache directory changed",
		);
	}

	if (targets.python !== null) {
		if (record.python === null) {
			staleReasons.push("uv.lock was added after the last prepare");
		} else {
			if (record.python.uvLockSha256 !== targets.python.uvLockSha256) {
				staleReasons.push("uv.lock changed since prepare");
			}
			if (record.python.pythonVersion !== targets.python.pythonVersion) {
				staleReasons.push(".python-version changed since prepare");
			}
			if (!existsSync(venvPythonPath(targets.projectRoot, platform))) {
				staleReasons.push(".venv is missing");
			}
			if (!record.python.proved) {
				failedReasons.push("python did not pass offline proof");
			}
		}
	}

	const recordedServers = new Map(record.mcpServers.map((entry) => [entry.id, entry]));
	for (const target of declaredMcp) {
		const recorded = recordedServers.get(target.id);
		if (recorded === undefined) {
			staleReasons.push(`MCP server ${target.id} (${target.spec}) was not prepared`);
			continue;
		}
		if (recorded.specDigest !== target.specDigest) {
			staleReasons.push(`MCP server ${target.id} spec changed (${recorded.spec} -> ${target.spec})`);
			continue;
		}
		if (!recorded.proved) {
			failedReasons.push(`MCP server ${target.id} did not pass offline proof`);
		}
	}

	if (staleReasons.length > 0) {
		return {
			status: "stale",
			projectRoot: targets.projectRoot,
			reasons: staleReasons,
			preparedAt: record.preparedAt,
		};
	}
	if (failedReasons.length > 0) {
		return {
			status: "not-ready",
			projectRoot: targets.projectRoot,
			reasons: failedReasons,
			preparedAt: record.preparedAt,
		};
	}

	const isolations = [
		...(record.python !== null ? [record.python.networkIsolation] : []),
		...declaredMcp.flatMap((target) => {
			const recorded = recordedServers.get(target.id);
			return recorded !== undefined ? [recorded.networkIsolation] : [];
		}),
	];
	const networkIsolation: OfflineNetworkIsolation =
		isolations.length > 0 && isolations.every((mode) => mode === "sandbox") ? "sandbox" : "env-only";

	return {
		status: "ready",
		projectRoot: targets.projectRoot,
		items: expectedItems,
		preparedAt: record.preparedAt,
		networkIsolation,
	};
}
