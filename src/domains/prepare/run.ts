// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeDirectorySync } from "../../core/make-directory.js";
import {
	OFFLINE_READINESS_VERSION,
	type OfflineNetworkIsolation,
	type OfflineReadyMcpServer,
	type OfflineReadyPython,
	type OfflineReadyRecord,
	uvInstallHint,
	uvPassthroughEnv,
	writeOfflineReadiness,
} from "../../core/offline-readiness.js";
import { runCommandVector, type SafeCommandResult } from "../../core/safe-exec.js";
import { sandboxAvailability, sandboxNetworkIsolation } from "../../core/sandbox/availability.js";
import { type MainSandboxPolicy, resolveMainSandboxPolicy } from "../../core/sandbox/main-session.js";
import { pancodeCachePath, pancodeConfigPath, pancodeDataPath, pancodeStatePath } from "../../core/xdg.js";
import { findExecutableOnPath } from "../../lib/programs/resolve.js";
import { createMcpClient, mcpPassedEnvironment } from "../mcp/index.js";
import { inspectProjectOfflineTargets, type PreparedMcpTarget, type SkippedMcpTarget } from "./inspect.js";

const UV_PROBE_TIMEOUT_MS = 15_000;
const UV_PYTHON_INSTALL_TIMEOUT_MS = 300_000;
const UV_SYNC_TIMEOUT_MS = 600_000;
const UV_PREFETCH_TIMEOUT_MS = 300_000;
const PROOF_TIMEOUT_MS = 60_000;

/** Proxy and custom-CA variables preserved during the online fetch phase only. */
const ONLINE_PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"no_proxy",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
] as const;

export interface PrepareStepEvent {
	phase: "fetch" | "proof" | "skip";
	item: string;
	status: "running" | "ok" | "ready" | "failed" | "skipped";
	message: string;
}

export interface PrepareItemResult {
	item: string;
	kind: "python" | "mcp";
	spec?: string;
	fetched: boolean;
	proved: boolean;
	ready: boolean;
	networkIsolation?: OfflineNetworkIsolation;
	reason?: string;
}

export interface PrepareProjectOptions {
	cwd: string;
	admittedPluginIds?: ReadonlySet<string>;
	onStep?: (event: PrepareStepEvent) => void;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	signal?: AbortSignal;
}

export interface PrepareProjectResult {
	ok: boolean;
	projectRoot: string;
	nothingToPrepare: boolean;
	uvMissing?: { message: string; installCommand: string };
	uvCacheDir: string | null;
	uvPythonDir: string | null;
	networkIsolation: OfflineNetworkIsolation;
	items: PrepareItemResult[];
	skippedUntrusted: SkippedMcpTarget[];
	recordPath: string | null;
}

function summarizeFailure(result: SafeCommandResult): string {
	if (result.timedOut) return "command timed out";
	if (result.aborted) return "command aborted";
	if (result.failure) return result.failure;
	const lines = `${result.stderr}\n${result.stdout}`
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.length === 0) return `exited with code ${result.exitCode ?? "unknown"}`;
	return lines.slice(-3).join(" | ").slice(0, 400);
}

function onlineFetchEnv(source: NodeJS.ProcessEnv): Record<string, string> {
	const env = uvPassthroughEnv(source);
	for (const key of ONLINE_PROXY_ENV_KEYS) {
		const value = source[key];
		if (value !== undefined && value.length > 0) env[key] = value;
	}
	return env;
}

function offlineProofEnv(
	source: NodeJS.ProcessEnv,
	existing: Readonly<Record<string, string>> = {},
): Record<string, string> {
	return {
		...uvPassthroughEnv(source, existing),
		UV_OFFLINE: "1",
		UV_PYTHON_DOWNLOADS: "never",
	};
}

function buildProofSandbox(
	projectRoot: string,
	writableDirs: ReadonlyArray<string>,
): { policy?: MainSandboxPolicy; isolation: OfflineNetworkIsolation } {
	const availability = sandboxAvailability();
	if (!availability.available || sandboxNetworkIsolation(availability) !== null) {
		return { isolation: "env-only" };
	}
	const extra = [...new Set(writableDirs.filter((dir) => dir.length > 0).map((dir) => path.resolve(dir)))];
	const base = resolveMainSandboxPolicy({
		workspace: projectRoot,
		scratchRoots: [tmpdir()],
		pancodeDirs: [pancodeConfigPath(), pancodeDataPath(), pancodeStatePath(), pancodeCachePath()],
	});
	return {
		isolation: "sandbox",
		policy: {
			...base,
			network: false,
			...(extra.length > 0 ? { lateWritableRoots: extra } : {}),
		},
	};
}

async function queryUvDir(
	uvBinary: string,
	subcommand: "cache" | "python" | "tool",
	projectRoot: string,
	env: Record<string, string>,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	const result = await runCommandVector(uvBinary, [subcommand, "dir"], {
		cwd: projectRoot,
		workspaceRoot: projectRoot,
		env,
		timeoutMs: UV_PROBE_TIMEOUT_MS,
		...(signal !== undefined ? { signal } : {}),
	});
	if (result.exitCode !== 0) return null;
	const line = result.stdout
		.split(/\r?\n/u)
		.map((entry) => entry.trim())
		.find((entry) => entry.length > 0);
	return line ?? null;
}

async function proveMcpServerOffline(
	target: PreparedMcpTarget,
	options: {
		projectRoot: string;
		platform: NodeJS.Platform;
		sourceEnv: NodeJS.ProcessEnv;
		uvCacheDir: string | null;
		uvToolDir: string | null;
		signal: AbortSignal | undefined;
	},
): Promise<
	{ ok: true; isolation: OfflineNetworkIsolation } | { ok: false; isolation: OfflineNetworkIsolation; reason: string }
> {
	const { declaration } = target;
	if (declaration.plugin !== undefined) {
		try {
			makeDirectorySync(declaration.plugin.dataDir, 0o700);
		} catch (error) {
			return {
				ok: false,
				isolation: "env-only",
				reason: `cannot prepare plugin data directory: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
	const writableDirs = [
		...(options.uvCacheDir !== null ? [options.uvCacheDir] : []),
		...(options.uvToolDir !== null && existsSync(options.uvToolDir) ? [options.uvToolDir] : []),
		...(declaration.plugin !== undefined ? [declaration.plugin.dataDir] : []),
	];
	const sandbox = buildProofSandbox(options.projectRoot, writableDirs);
	const resolvedCommand =
		findExecutableOnPath(declaration.command, { platform: options.platform, env: options.sourceEnv }) ??
		declaration.command;
	const declaredEnv = {
		...mcpPassedEnvironment(declaration.envVars ?? []),
		...declaration.env,
	};
	const client = createMcpClient(
		{
			id: declaration.id,
			command: resolvedCommand,
			args: declaration.args,
			cwd: declaration.cwd,
			...(declaration.plugin !== undefined ? { ownNodeFirst: true as const } : {}),
			env: {
				...declaredEnv,
				...offlineProofEnv(options.sourceEnv, declaredEnv),
			},
		},
		{
			workspaceRoot: declaration.cwdRoot,
			initializeTimeoutMs: PROOF_TIMEOUT_MS,
			requestTimeoutMs: PROOF_TIMEOUT_MS,
			...(sandbox.policy !== undefined ? { hostSandbox: sandbox.policy } : {}),
			...(options.signal !== undefined ? { signal: options.signal } : {}),
		},
	);
	try {
		await client.initialize(options.signal);
		await client.listTools(options.signal);
		return { ok: true, isolation: sandbox.isolation };
	} catch (error) {
		return {
			ok: false,
			isolation: sandbox.isolation,
			reason: error instanceof Error ? error.message : String(error),
		};
	} finally {
		await client.close();
	}
}

function isolationDescription(isolation: OfflineNetworkIsolation): string {
	return isolation === "sandbox" ? "network denied by OS sandbox and UV_OFFLINE=1" : "UV_OFFLINE=1";
}

/**
 * Prepare a project while online so Python, every wheel in `uv.lock`, and each declared `uvx` / `uv tool run`
 * MCP server start and work with no network. Reports each step as it runs (no durations), proves every item
 * with the network denied, and records the result for this workspace in PanCode's state directory.
 */
export async function prepareProject(options: PrepareProjectOptions): Promise<PrepareProjectResult> {
	const platform = options.platform ?? process.platform;
	const sourceEnv = options.env ?? process.env;
	const emit = (event: PrepareStepEvent): void => options.onStep?.(event);
	const targets = inspectProjectOfflineTargets(options.cwd, {
		...(options.admittedPluginIds !== undefined ? { admittedPluginIds: options.admittedPluginIds } : {}),
	});
	const { projectRoot } = targets;

	for (const skipped of targets.skippedUntrusted) {
		emit({
			phase: "skip",
			item: `mcp:${skipped.id}`,
			status: "skipped",
			message: `skipped MCP server ${skipped.id} (${skipped.spec}): ${skipped.reason}`,
		});
	}

	const defaultIsolation = buildProofSandbox(projectRoot, []).isolation;
	if (targets.python === null && targets.mcpServers.length === 0) {
		const hasSkipped = targets.skippedUntrusted.length > 0;
		return {
			ok: !hasSkipped,
			projectRoot,
			nothingToPrepare: !hasSkipped,
			uvCacheDir: null,
			uvPythonDir: null,
			networkIsolation: defaultIsolation,
			items: [],
			skippedUntrusted: targets.skippedUntrusted,
			recordPath: null,
		};
	}

	const uvBinary = findExecutableOnPath("uv", { platform, env: sourceEnv });
	if (uvBinary === null) {
		const installCommand = uvInstallHint(platform);
		const message = `uv is not installed or not on PATH; install it with: ${installCommand}`;
		emit({ phase: "fetch", item: "uv", status: "failed", message });
		return {
			ok: false,
			projectRoot,
			nothingToPrepare: false,
			uvMissing: { message, installCommand },
			uvCacheDir: null,
			uvPythonDir: null,
			networkIsolation: defaultIsolation,
			items: [],
			skippedUntrusted: targets.skippedUntrusted,
			recordPath: null,
		};
	}

	const needsUvx = targets.mcpServers.some((target) => target.parsed.kind === "uvx");
	if (needsUvx && findExecutableOnPath("uvx", { platform, env: sourceEnv }) === null) {
		const installCommand = uvInstallHint(platform);
		const message = `uvx is not on PATH beside uv; reinstall or add uv's bin directory to PATH: ${installCommand}`;
		emit({ phase: "fetch", item: "uvx", status: "failed", message });
		return {
			ok: false,
			projectRoot,
			nothingToPrepare: false,
			uvMissing: { message, installCommand },
			uvCacheDir: null,
			uvPythonDir: null,
			networkIsolation: defaultIsolation,
			items: [],
			skippedUntrusted: targets.skippedUntrusted,
			recordPath: null,
		};
	}

	const fetchEnv = onlineFetchEnv(sourceEnv);
	const [uvCacheDir, uvPythonDir, uvToolDir] = await Promise.all([
		queryUvDir(uvBinary, "cache", projectRoot, fetchEnv, options.signal),
		queryUvDir(uvBinary, "python", projectRoot, fetchEnv, options.signal),
		queryUvDir(uvBinary, "tool", projectRoot, fetchEnv, options.signal),
	]);

	const items: PrepareItemResult[] = [];
	let pythonRecord: OfflineReadyPython | null = null;
	let pythonFetched = false;
	let pythonFetchFailure: string | undefined;

	if (targets.python !== null) {
		let pythonReadyToSync = true;
		if (targets.python.pythonVersion !== null) {
			emit({
				phase: "fetch",
				item: "python",
				status: "running",
				message: `provisioning pinned Python ${targets.python.pythonVersion} (uv python install)`,
			});
			const installed = await runCommandVector(uvBinary, ["python", "install"], {
				cwd: projectRoot,
				workspaceRoot: projectRoot,
				env: fetchEnv,
				timeoutMs: UV_PYTHON_INSTALL_TIMEOUT_MS,
				...(options.signal !== undefined ? { signal: options.signal } : {}),
			});
			if (installed.exitCode !== 0) {
				pythonReadyToSync = false;
				pythonFetchFailure = `uv python install failed: ${summarizeFailure(installed)}`;
				emit({ phase: "fetch", item: "python", status: "failed", message: pythonFetchFailure });
			} else {
				emit({
					phase: "fetch",
					item: "python",
					status: "ok",
					message: `pinned Python ${targets.python.pythonVersion} ready`,
				});
			}
		}

		if (pythonReadyToSync) {
			emit({
				phase: "fetch",
				item: "uv-sync",
				status: "running",
				message: "syncing project dependencies from uv.lock (uv sync --frozen)",
			});
			const synced = await runCommandVector(uvBinary, ["sync", "--frozen"], {
				cwd: projectRoot,
				workspaceRoot: projectRoot,
				env: fetchEnv,
				timeoutMs: UV_SYNC_TIMEOUT_MS,
				...(options.signal !== undefined ? { signal: options.signal } : {}),
			});
			if (synced.exitCode !== 0) {
				pythonFetchFailure = `uv sync --frozen failed: ${summarizeFailure(synced)}`;
				emit({ phase: "fetch", item: "uv-sync", status: "failed", message: pythonFetchFailure });
			} else {
				pythonFetched = true;
				emit({ phase: "fetch", item: "uv-sync", status: "ok", message: "project dependencies synced into .venv" });
			}
		}
	}

	const mcpFetched = new Map<string, { ok: boolean; reason?: string }>();
	for (const target of targets.mcpServers) {
		const item = `mcp:${target.declaration.id}`;
		emit({
			phase: "fetch",
			item,
			status: "running",
			message: `pre-fetching MCP server ${target.declaration.id} (${target.parsed.spec})`,
		});
		const fetched = await runCommandVector(uvBinary, target.parsed.prefetchArgs, {
			cwd: projectRoot,
			workspaceRoot: projectRoot,
			env: fetchEnv,
			timeoutMs: UV_PREFETCH_TIMEOUT_MS,
			...(options.signal !== undefined ? { signal: options.signal } : {}),
		});
		if (fetched.exitCode !== 0) {
			const reason = `pre-fetch failed for ${target.parsed.spec}: ${summarizeFailure(fetched)}`;
			mcpFetched.set(target.declaration.id, { ok: false, reason });
			emit({ phase: "fetch", item, status: "failed", message: reason });
		} else {
			mcpFetched.set(target.declaration.id, { ok: true });
			emit({
				phase: "fetch",
				item,
				status: "ok",
				message: `cached MCP server ${target.declaration.id} (${target.parsed.spec})`,
			});
		}
	}

	const proofWritableDirs = [
		...(uvCacheDir !== null ? [uvCacheDir] : []),
		...(uvToolDir !== null && existsSync(uvToolDir) ? [uvToolDir] : []),
	];
	const pythonSandbox = buildProofSandbox(projectRoot, proofWritableDirs);

	if (targets.python !== null) {
		if (!pythonFetched) {
			const reason = pythonFetchFailure ?? "Python preparation did not complete";
			pythonRecord = {
				pythonVersion: targets.python.pythonVersion,
				uvLockSha256: targets.python.uvLockSha256,
				pyprojectSha256: targets.python.pyprojectSha256,
				proved: false,
				networkIsolation: pythonSandbox.isolation,
			};
			items.push({
				item: "python",
				kind: "python",
				fetched: false,
				proved: false,
				ready: false,
				networkIsolation: pythonSandbox.isolation,
				reason,
			});
		} else {
			emit({
				phase: "proof",
				item: "python",
				status: "running",
				message: `verifying project Python offline (${isolationDescription(pythonSandbox.isolation)})`,
			});
			const proof = await runCommandVector(
				uvBinary,
				["run", "--offline", "--no-sync", "python", "-c", "import sys; print(sys.executable)"],
				{
					cwd: projectRoot,
					workspaceRoot: projectRoot,
					env: offlineProofEnv(sourceEnv),
					timeoutMs: PROOF_TIMEOUT_MS,
					...(pythonSandbox.policy !== undefined ? { shellSandbox: pythonSandbox.policy } : {}),
					...(options.signal !== undefined ? { signal: options.signal } : {}),
				},
			);
			const proved = proof.exitCode === 0;
			const reason = proved ? undefined : `offline Python check failed: ${summarizeFailure(proof)}`;
			pythonRecord = {
				pythonVersion: targets.python.pythonVersion,
				uvLockSha256: targets.python.uvLockSha256,
				pyprojectSha256: targets.python.pyprojectSha256,
				proved,
				networkIsolation: pythonSandbox.isolation,
			};
			items.push({
				item: "python",
				kind: "python",
				fetched: true,
				proved,
				ready: proved,
				networkIsolation: pythonSandbox.isolation,
				...(reason !== undefined ? { reason } : {}),
			});
			emit({
				phase: "proof",
				item: "python",
				status: proved ? "ready" : "failed",
				message: proved
					? `python: ready (${isolationDescription(pythonSandbox.isolation)})`
					: `python: not ready (${reason})`,
			});
		}
	}

	const mcpRecords: OfflineReadyMcpServer[] = [];
	for (const target of targets.mcpServers) {
		const item = `mcp:${target.declaration.id}`;
		const fetchState = mcpFetched.get(target.declaration.id);
		if (!fetchState?.ok) {
			const reason = fetchState?.reason ?? "pre-fetch did not complete";
			mcpRecords.push({
				id: target.declaration.id,
				command: target.declaration.command,
				args: [...target.declaration.args],
				spec: target.parsed.spec,
				specDigest: target.parsed.specDigest,
				proved: false,
				networkIsolation: pythonSandbox.isolation,
			});
			items.push({
				item,
				kind: "mcp",
				spec: target.parsed.spec,
				fetched: false,
				proved: false,
				ready: false,
				networkIsolation: pythonSandbox.isolation,
				reason,
			});
			continue;
		}
		emit({
			phase: "proof",
			item,
			status: "running",
			message: `verifying MCP server ${target.declaration.id} offline (${isolationDescription(pythonSandbox.isolation)})`,
		});
		const proof = await proveMcpServerOffline(target, {
			projectRoot,
			platform,
			sourceEnv,
			uvCacheDir,
			uvToolDir,
			signal: options.signal,
		});
		mcpRecords.push({
			id: target.declaration.id,
			command: target.declaration.command,
			args: [...target.declaration.args],
			spec: target.parsed.spec,
			specDigest: target.parsed.specDigest,
			proved: proof.ok,
			networkIsolation: proof.isolation,
		});
		items.push({
			item,
			kind: "mcp",
			spec: target.parsed.spec,
			fetched: true,
			proved: proof.ok,
			ready: proof.ok,
			networkIsolation: proof.isolation,
			...(!proof.ok ? { reason: proof.reason } : {}),
		});
		emit({
			phase: "proof",
			item,
			status: proof.ok ? "ready" : "failed",
			message: proof.ok
				? `mcp:${target.declaration.id}: ready (${isolationDescription(proof.isolation)})`
				: `mcp:${target.declaration.id}: not ready (${proof.reason})`,
		});
	}

	const record: OfflineReadyRecord = {
		version: OFFLINE_READINESS_VERSION,
		preparedAt: new Date().toISOString(),
		platform,
		uvCacheDir,
		uvPythonDir,
		python: pythonRecord,
		mcpServers: mcpRecords,
	};
	const recordPath = writeOfflineReadiness(projectRoot, record);
	const ok = items.every((item) => item.ready) && targets.skippedUntrusted.length === 0;
	return {
		ok,
		projectRoot,
		nothingToPrepare: false,
		uvCacheDir,
		uvPythonDir,
		networkIsolation: pythonSandbox.isolation,
		items,
		skippedUntrusted: targets.skippedUntrusted,
		recordPath,
	};
}
