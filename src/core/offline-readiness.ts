// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson } from "./canonical-json.js";
import { cwdHash } from "./cwd-hash.js";
import { sha256Hex } from "./hash.js";
import { pancodeWorkspaceRoot } from "./project-root.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { isRecord } from "./type-guards.js";
import { pancodeStatePath } from "./xdg.js";

export const OFFLINE_READINESS_VERSION = 1 as const;
const OFFLINE_READINESS_MAX_BYTES = 256 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

export type OfflineNetworkIsolation = "sandbox" | "env-only";

export interface OfflineReadyPython {
	pythonVersion: string | null;
	uvLockSha256: string;
	pyprojectSha256: string | null;
	proved: boolean;
	networkIsolation: OfflineNetworkIsolation;
}

export interface OfflineReadyMcpServer {
	id: string;
	command: string;
	args: string[];
	spec: string;
	specDigest: string;
	proved: boolean;
	networkIsolation: OfflineNetworkIsolation;
}

export interface OfflineReadyRecord {
	version: typeof OFFLINE_READINESS_VERSION;
	preparedAt: string;
	platform: NodeJS.Platform;
	uvCacheDir: string | null;
	uvPythonDir: string | null;
	python: OfflineReadyPython | null;
	mcpServers: OfflineReadyMcpServer[];
}

export type OfflineReadinessRead =
	| { status: "missing" }
	| { status: "ok"; record: OfflineReadyRecord }
	| { status: "invalid"; reason: string };

export interface ParsedUvToolCommand {
	kind: "uvx" | "uv-tool-run";
	/** The pinned package requirement to fetch (from `--from` or the first positional token). */
	spec: string;
	/** The executable token invoked by uvx/uv tool run. */
	commandToken: string;
	/** Resolution-affecting flags forwarded when pre-fetching the package into uv's cache. */
	uvFlags: string[];
	/** `uv` argv that populates uv's cache for `spec` and `uvFlags` without modifying global tools. */
	prefetchArgs: string[];
	/** SHA-256 over the canonical package spec and resolution flags, independent of workspace paths. */
	specDigest: string;
}

/** Host uv location variables preserved across safe-exec allowlists for uv and uvx launches. */
const UV_PASSTHROUGH_ENV_KEYS = [
	"UV_CACHE_DIR",
	"UV_PYTHON_INSTALL_DIR",
	"UV_TOOL_DIR",
	"XDG_DATA_HOME",
	"USERPROFILE",
] as const;

const UV_GLOBAL_VALUE_FLAGS = new Set([
	"--cache-dir",
	"--config-file",
	"--directory",
	"--project",
	"--color",
	"--allow-insecure-host",
	"--python-preference",
	"--python-fetch",
]);

const UV_TOOL_RESOLUTION_VALUE_FLAGS = new Set([
	"-w",
	"--with",
	"--with-editable",
	"--with-requirements",
	"-c",
	"--constraints",
	"-b",
	"--build-constraints",
	"--overrides",
	"-p",
	"--python",
	"--python-platform",
	"--index",
	"--default-index",
	"-i",
	"--index-url",
	"--extra-index-url",
	"-f",
	"--find-links",
	"--index-strategy",
	"--resolution",
	"--prerelease",
	"--exclude-newer",
	"--fork-strategy",
	"--link-mode",
	"--python-preference",
	"--keyring-provider",
	"--exclude-newer-package",
	"-C",
	"--config-setting",
	"--config-settings-package",
	"--no-build-isolation-package",
	"--no-build-package",
	"--no-binary-package",
]);

const UV_TOOL_SKIP_VALUE_FLAGS = new Set([
	"--cache-dir",
	"--config-file",
	"--directory",
	"--project",
	"--env-file",
	"--refresh-package",
	"--reinstall-package",
	"-P",
	"--upgrade-package",
	"--allow-insecure-host",
	"--color",
]);

function envValue(source: NodeJS.ProcessEnv, key: string): string | undefined {
	if (source[key] !== undefined) return source[key];
	const upper = key.toUpperCase();
	const match = Object.keys(source).find((candidate) => candidate.toUpperCase() === upper);
	return match === undefined ? undefined : source[match];
}

function hasEnvKey(env: Readonly<Record<string, string | undefined>> | undefined, key: string): boolean {
	if (env === undefined) return false;
	const upper = key.toUpperCase();
	return Object.keys(env).some((candidate) => candidate.toUpperCase() === upper && env[candidate] !== undefined);
}

/** Platform install command shown when `uv` is absent; PanCode never installs `uv` silently. */
export function uvInstallHint(platform: NodeJS.Platform = process.platform): string {
	return platform === "win32"
		? 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"'
		: "curl -LsSf https://astral.sh/uv/install.sh | sh";
}

/**
 * Copy operator-configured uv directory variables from `source` when absent from `existing`,
 * so `uv` and `uvx` read the same cache and Python directories as the operator's shell.
 */
export function uvPassthroughEnv(
	source: NodeJS.ProcessEnv = process.env,
	existing: Readonly<Record<string, string>> = {},
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of UV_PASSTHROUGH_ENV_KEYS) {
		if (hasEnvKey(existing, key)) continue;
		const value = envValue(source, key);
		if (value !== undefined && value.length > 0) out[key] = value;
	}
	return out;
}

function executableStem(command: string): string {
	const slash = Math.max(command.lastIndexOf("/"), command.lastIndexOf("\\"));
	const name = (slash === -1 ? command : command.slice(slash + 1)).toLowerCase();
	return name.replace(/\.(?:exe|cmd|bat|com)$/u, "");
}

function splitOptionToken(token: string): { flag: string; inlineValue?: string } {
	const eq = token.indexOf("=");
	if (eq === -1) return { flag: token };
	return { flag: token.slice(0, eq), inlineValue: token.slice(eq + 1) };
}

/**
 * Recognize a stdio MCP server launched through `uvx` or `uv tool run` and extract the
 * package specification and resolution flags needed to pre-fetch it into uv's cache.
 */
export function parseUvToolCommand(command: string, args: ReadonlyArray<string>): ParsedUvToolCommand | null {
	const stem = executableStem(command.trim());
	let kind: "uvx" | "uv-tool-run";
	let index = 0;
	if (stem === "uvx") {
		kind = "uvx";
	} else if (stem === "uv") {
		kind = "uv-tool-run";
		while (index < args.length) {
			const token = args[index] ?? "";
			if (!token.startsWith("-")) break;
			const { flag, inlineValue } = splitOptionToken(token);
			index += 1;
			if (inlineValue === undefined && UV_GLOBAL_VALUE_FLAGS.has(flag)) index += 1;
		}
		if (args[index] !== "tool" || args[index + 1] !== "run") return null;
		index += 2;
	} else {
		return null;
	}

	let fromSpec: string | null = null;
	const uvFlags: string[] = [];
	let commandToken: string | null = null;
	while (index < args.length) {
		const token = args[index] ?? "";
		if (token === "--") {
			commandToken = args[index + 1] ?? null;
			break;
		}
		if (!token.startsWith("-") || token === "-") {
			commandToken = token;
			break;
		}
		const { flag, inlineValue } = splitOptionToken(token);
		index += 1;
		if (flag === "--from") {
			const value = inlineValue ?? args[index];
			if (inlineValue === undefined) index += 1;
			if (value !== undefined && value.length > 0) fromSpec = value;
			continue;
		}
		if (UV_TOOL_RESOLUTION_VALUE_FLAGS.has(flag)) {
			const value = inlineValue ?? args[index];
			if (inlineValue === undefined) index += 1;
			if (value !== undefined) uvFlags.push(flag, value);
			continue;
		}
		if (UV_TOOL_SKIP_VALUE_FLAGS.has(flag)) {
			if (inlineValue === undefined) index += 1;
		}
	}

	const spec = fromSpec ?? commandToken;
	if (spec === null || spec.length === 0 || commandToken === null || commandToken.length === 0) return null;
	const prefetchArgs = ["tool", "run", "--from", spec, ...uvFlags, "python", "-c", "pass"];
	const specDigest = sha256Hex(canonicalJson({ spec, uvFlags }));
	return { kind, spec, commandToken, uvFlags, prefetchArgs, specDigest };
}

/**
 * Where this machine's readiness record for `projectRoot` lives: PanCode's state dir, keyed by the workspace root as
 * session state is. Readiness describes this machine's uv cache, never the folder, so a copied or shipped project
 * reads as never prepared until prepare runs on it.
 */
function offlineReadinessPath(projectRoot: string): string {
	return join(pancodeStatePath(), "offline-readiness", `${cwdHash(projectRoot)}.json`);
}

export function hashFileSha256(filePath: string): string | null {
	try {
		if (!statSync(filePath).isFile()) return null;
		return sha256Hex(readFileSync(filePath));
	} catch {
		return null;
	}
}

export function readPythonVersionFile(projectRoot: string): string | null {
	try {
		const text = readFileSync(join(projectRoot, ".python-version"), "utf8").trim();
		return text.length > 0 ? text : null;
	} catch {
		return null;
	}
}

export function venvPythonPath(projectRoot: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32"
		? join(projectRoot, ".venv", "Scripts", "python.exe")
		: join(projectRoot, ".venv", "bin", "python");
}

export function hasUvProject(projectRoot: string): boolean {
	return existsSync(join(projectRoot, "pyproject.toml")) && existsSync(join(projectRoot, "uv.lock"));
}

function isIsolation(value: unknown): value is OfflineNetworkIsolation {
	return value === "sandbox" || value === "env-only";
}

function parsePythonRecord(raw: unknown): OfflineReadyPython | null | Error {
	if (raw === null) return null;
	if (!isRecord(raw)) return new Error("python must be an object or null");
	if (raw.pythonVersion !== null && typeof raw.pythonVersion !== "string")
		return new Error("python.pythonVersion must be a string or null");
	if (typeof raw.uvLockSha256 !== "string" || !SHA256_HEX.test(raw.uvLockSha256))
		return new Error("python.uvLockSha256 must be a SHA-256 hex digest");
	if (raw.pyprojectSha256 !== null && (typeof raw.pyprojectSha256 !== "string" || !SHA256_HEX.test(raw.pyprojectSha256)))
		return new Error("python.pyprojectSha256 must be a SHA-256 hex digest or null");
	if (typeof raw.proved !== "boolean") return new Error("python.proved must be a boolean");
	if (!isIsolation(raw.networkIsolation)) return new Error("python.networkIsolation must be sandbox or env-only");
	return {
		pythonVersion: raw.pythonVersion,
		uvLockSha256: raw.uvLockSha256,
		pyprojectSha256: raw.pyprojectSha256,
		proved: raw.proved,
		networkIsolation: raw.networkIsolation,
	};
}

function parseMcpServerRecord(raw: unknown, index: number): OfflineReadyMcpServer | Error {
	const at = `mcpServers[${index}]`;
	if (!isRecord(raw)) return new Error(`${at} must be an object`);
	if (typeof raw.id !== "string" || raw.id.length === 0) return new Error(`${at}.id must be a non-empty string`);
	if (typeof raw.command !== "string" || raw.command.length === 0)
		return new Error(`${at}.command must be a non-empty string`);
	if (!Array.isArray(raw.args) || !raw.args.every((item) => typeof item === "string"))
		return new Error(`${at}.args must be an array of strings`);
	if (typeof raw.spec !== "string" || raw.spec.length === 0) return new Error(`${at}.spec must be a non-empty string`);
	if (typeof raw.specDigest !== "string" || !SHA256_HEX.test(raw.specDigest))
		return new Error(`${at}.specDigest must be a SHA-256 hex digest`);
	if (typeof raw.proved !== "boolean") return new Error(`${at}.proved must be a boolean`);
	if (!isIsolation(raw.networkIsolation)) return new Error(`${at}.networkIsolation must be sandbox or env-only`);
	return {
		id: raw.id,
		command: raw.command,
		args: [...(raw.args as string[])],
		spec: raw.spec,
		specDigest: raw.specDigest,
		proved: raw.proved,
		networkIsolation: raw.networkIsolation,
	};
}

export function readOfflineReadiness(projectRoot: string): OfflineReadinessRead {
	const filePath = offlineReadinessPath(projectRoot);
	let text: string;
	try {
		const stat = statSync(filePath);
		if (!stat.isFile()) return { status: "invalid", reason: "the readiness record is not a regular file" };
		if (stat.size > OFFLINE_READINESS_MAX_BYTES)
			return { status: "invalid", reason: `the readiness record exceeds ${OFFLINE_READINESS_MAX_BYTES} bytes` };
		text = readFileSync(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
		return { status: "invalid", reason: error instanceof Error ? error.message : String(error) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text) as unknown;
	} catch (error) {
		return { status: "invalid", reason: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!isRecord(parsed) || parsed.version !== OFFLINE_READINESS_VERSION)
		return { status: "invalid", reason: `expected version ${OFFLINE_READINESS_VERSION}` };
	// The hash is a short key; a record names the workspace it describes.
	if (parsed.workspaceRoot !== resolve(projectRoot)) return { status: "missing" };
	if (typeof parsed.preparedAt !== "string" || parsed.preparedAt.length === 0)
		return { status: "invalid", reason: "preparedAt must be a non-empty string" };
	if (typeof parsed.platform !== "string" || parsed.platform.length === 0)
		return { status: "invalid", reason: "platform must be a non-empty string" };
	if (parsed.uvCacheDir !== null && typeof parsed.uvCacheDir !== "string")
		return { status: "invalid", reason: "uvCacheDir must be a string or null" };
	if (parsed.uvPythonDir !== null && typeof parsed.uvPythonDir !== "string")
		return { status: "invalid", reason: "uvPythonDir must be a string or null" };
	const python = parsePythonRecord(parsed.python);
	if (python instanceof Error) return { status: "invalid", reason: python.message };
	if (!Array.isArray(parsed.mcpServers)) return { status: "invalid", reason: "mcpServers must be an array" };
	const mcpServers: OfflineReadyMcpServer[] = [];
	for (const [index, entry] of parsed.mcpServers.entries()) {
		const parsedServer = parseMcpServerRecord(entry, index);
		if (parsedServer instanceof Error) return { status: "invalid", reason: parsedServer.message };
		mcpServers.push(parsedServer);
	}
	return {
		status: "ok",
		record: {
			version: OFFLINE_READINESS_VERSION,
			preparedAt: parsed.preparedAt,
			platform: parsed.platform as NodeJS.Platform,
			uvCacheDir: parsed.uvCacheDir,
			uvPythonDir: parsed.uvPythonDir,
			python,
			mcpServers,
		},
	};
}

export function writeOfflineReadiness(projectRoot: string, record: OfflineReadyRecord): string {
	const workspaceRoot = resolve(projectRoot);
	const filePath = offlineReadinessPath(workspaceRoot);
	safeResourceWrite(filePath, `${JSON.stringify({ ...record, workspaceRoot }, null, 2)}\n`, { encoding: "utf8" });
	return filePath;
}

/**
 * Whether the recorded uv cache is still present and matches any explicit `UV_CACHE_DIR`
 * in the current process environment.
 */
export function uvCacheMatchesRecord(
	record: Pick<OfflineReadyRecord, "uvCacheDir">,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (record.uvCacheDir === null) return true;
	const explicit = envValue(env, "UV_CACHE_DIR");
	if (explicit !== undefined && explicit.length > 0 && resolve(explicit) !== resolve(record.uvCacheDir)) return false;
	return existsSync(record.uvCacheDir);
}

/** Fast, spawn-free check used by `projectPythonLine` to choose `uv run --offline` for a prepared project. */
export function isPythonProjectOfflineReady(
	projectRoot: string,
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!hasUvProject(projectRoot) || !existsSync(venvPythonPath(projectRoot, platform))) return false;
	const read = readOfflineReadiness(projectRoot);
	if (read.status !== "ok" || read.record.python === null || !read.record.python.proved) return false;
	if (!uvCacheMatchesRecord(read.record, env)) return false;
	const lockHash = hashFileSha256(join(projectRoot, "uv.lock"));
	if (lockHash === null || lockHash !== read.record.python.uvLockSha256) return false;
	return readPythonVersionFile(projectRoot) === read.record.python.pythonVersion;
}

/**
 * Environment additions for a stdio MCP server launched through `uvx` or `uv tool run`.
 * Preserves host uv directory variables and sets `UV_OFFLINE=1` whenever the project's
 * offline readiness record matches this server's pinned spec and cache directory, so
 * session start never blocks on PyPI revalidation after cache headers expire.
 */
export function offlineMcpLaunchEnv(
	cwd: string,
	server: {
		id: string;
		command: string;
		args: ReadonlyArray<string>;
		env?: Readonly<Record<string, string>>;
	},
	sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const parsed = parseUvToolCommand(server.command, server.args);
	if (parsed === null) return {};
	const env = uvPassthroughEnv(sourceEnv, server.env ?? {});
	if (hasEnvKey(server.env, "UV_OFFLINE") || hasEnvKey(sourceEnv, "UV_OFFLINE")) return env;
	const root = pancodeWorkspaceRoot(cwd);
	const read = readOfflineReadiness(root);
	if (read.status !== "ok" || !uvCacheMatchesRecord(read.record, sourceEnv)) return env;
	const recorded = read.record.mcpServers.find((entry) => entry.id === server.id);
	if (recorded === undefined || !recorded.proved || recorded.specDigest !== parsed.specDigest) return env;
	env.UV_OFFLINE = "1";
	if (!hasEnvKey(server.env, "UV_PYTHON_DOWNLOADS") && !hasEnvKey(sourceEnv, "UV_PYTHON_DOWNLOADS")) {
		env.UV_PYTHON_DOWNLOADS = "never";
	}
	return env;
}
