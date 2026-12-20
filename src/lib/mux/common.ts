// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared validation, bounded CLI execution, minimal environment preservation,
 * and private one-shot Node `--env-file` staging for terminal multiplexer adapters
 * (herdr, tmux, Zellij).
 */

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, openSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeDirectorySync } from "../../core/make-directory.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { pancodeStateDir, stateRootRemoved } from "../../core/xdg.js";
import type {
	PantermControlErrorKind,
	PantermControlFailure,
	PantermControlResult,
	PantermEvent,
	PantermLaunch,
	PantermOpenTabRequest,
	PantermPaneRect,
	PantermSplitRequest,
	PantermSurface,
} from "../panterm/control-types.js";

export type MuxBackend = "herdr" | "tmux" | "zellij";

export type MuxSurface = PantermSurface & { readonly label?: string };

/**
 * Polling multiplexer client shape structurally compatible with `PantermClient`
 * (`src/session-control/terminal-host.ts`) without upward imports from `src/lib/`.
 */
export interface MuxClient {
	readonly mux: MuxBackend;
	list(): Promise<PantermControlResult<{ surfaces: ReadonlyArray<MuxSurface> }>>;
	layout(): Promise<PantermControlResult<{ panes: ReadonlyArray<PantermPaneRect> }>>;
	open(request: PantermOpenTabRequest): Promise<PantermControlResult<{ tabId: string; paneId: string }>>;
	split(request: PantermSplitRequest): Promise<PantermControlResult<{ paneId: string }>>;
	close(id: string): Promise<PantermControlResult>;
	hide(id: string): Promise<PantermControlResult>;
	show(id: string): Promise<PantermControlResult>;
	focus(id: string): Promise<PantermControlResult>;
	title(id: string, text: string): Promise<PantermControlResult>;
	titlePane?(id: string, text: string): Promise<PantermControlResult>;
	resize(id: string, ratio: number): Promise<PantermControlResult>;
	send(id: string, text: string): Promise<PantermControlResult>;
	subscribe(onEvent: (event: PantermEvent) => void, onEnd: (failure: PantermControlFailure | null) => void): () => void;
	dispose?(): void;
}

export interface MuxSelf {
	readonly tabId: string | null;
	readonly paneId: string | null;
}

export interface MuxBoundClient {
	readonly client: MuxClient;
	readonly self: MuxSelf;
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const SENSITIVE_LAUNCH_KEYS: ReadonlySet<string> = new Set(["PANCODE_MAIL_LAUNCH", "PANCODE_WORKER_CONTROL_TOKEN"]);
const SENSITIVE_TOKEN_PATTERN = /^[A-Za-z0-9._:-]{8,256}$/u;
const FORBIDDEN_LAUNCH_ENV_KEYS: ReadonlySet<string> = new Set([
	"TMUX",
	"TMUX_PANE",
	"ZELLIJ",
	"ZELLIJ_SESSION_NAME",
	"ZELLIJ_PANE_ID",
	"WSLENV",
]);

/** Keys preserved in CLI subprocess `baseEnv` before `safe-exec` runs `applyToolEnvControls`. */
const CLI_BASE_ENV_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TMPDIR",
	"TEMP",
	"TMP",
	"TERM",
	"NO_COLOR",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"XDG_RUNTIME_DIR",
	"ZELLIJ_RUNTIME_DIR",
	"ZELLIJ_CONFIG_DIR",
	"ZELLIJ_CONFIG_FILE",
	"APPDATA",
	"LOCALAPPDATA",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
] as const;

const DEFAULT_CLI_TIMEOUT_MS = 5_000;
const DEFAULT_CLI_MAX_OUTPUT_BYTES = 512 * 1024;
const STALE_ENV_FILE_MS = 5 * 60_000;
const ENV_FILE_RETENTION_MS = 60_000;
const MAX_TAG_LENGTH = 256;
const MAX_TITLE_LENGTH = 512;
const MAX_ERROR_LENGTH = 240;

export function muxFailure(kind: PantermControlErrorKind, error: string): PantermControlFailure {
	return { ok: false, kind, error };
}

export function muxUnsupported(mux: MuxBackend, action: string): PantermControlFailure {
	return muxFailure("refused", `this window does not support ${action} on ${mux}`);
}

function hasNulOrLineBreak(value: string): boolean {
	return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

function sanitizeCliError(raw: string, fallback: string): string {
	const cleaned = raw
		.replace(/[\r\n\t]+/gu, " ")
		.replace(/\p{Cc}/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (cleaned.length === 0) return fallback;
	return cleaned.length <= MAX_ERROR_LENGTH ? cleaned : `${cleaned.slice(0, MAX_ERROR_LENGTH - 1)}…`;
}

export function isNodeProgram(program: string): boolean {
	const base = path.basename(program).toLowerCase();
	return base === "node" || base === "node.exe";
}

function isSensitiveLaunchEnvKey(key: string): boolean {
	return SENSITIVE_LAUNCH_KEYS.has(key);
}

export interface ValidatedLaunch {
	readonly program: string;
	readonly args: ReadonlyArray<string>;
	readonly cwd: string;
	readonly tag: string | undefined;
	readonly publicEnv: ReadonlyArray<readonly [string, string]>;
	readonly sensitiveEnv: ReadonlyArray<readonly [string, string]>;
}

export function validateLaunch(
	launch: PantermLaunch,
): { readonly ok: true; readonly launch: ValidatedLaunch } | PantermControlFailure {
	if (typeof launch.program !== "string" || launch.program.length === 0 || launch.program.includes("\0")) {
		return muxFailure("refused", "launch requires a valid program executable");
	}
	const args: string[] = [];
	if (launch.args !== undefined) {
		for (const arg of launch.args) {
			if (typeof arg !== "string" || arg.includes("\0")) {
				return muxFailure("refused", "launch arguments cannot contain NUL bytes");
			}
			args.push(arg);
		}
	}
	const cwd = launch.cwd ?? "";
	if (cwd.length > 0) {
		if (hasNulOrLineBreak(cwd) || !path.isAbsolute(cwd)) {
			return muxFailure("refused", "launch cwd must be an absolute path without control characters");
		}
	}
	let tag: string | undefined;
	if (launch.tag !== undefined && launch.tag.length > 0) {
		if (launch.tag.length > MAX_TAG_LENGTH || /\p{Cc}/u.test(launch.tag)) {
			return muxFailure("refused", "launch tag contains invalid characters");
		}
		tag = launch.tag;
	}
	const publicEnv: Array<readonly [string, string]> = [];
	const sensitiveEnv: Array<readonly [string, string]> = [];
	if (launch.env !== undefined) {
		for (const [key, value] of Object.entries(launch.env)) {
			if (!ENV_KEY_PATTERN.test(key)) {
				return muxFailure("refused", `invalid environment variable name '${key}'`);
			}
			const upper = key.toUpperCase();
			if (
				FORBIDDEN_LAUNCH_ENV_KEYS.has(upper) ||
				upper.startsWith("PANTERM_") ||
				upper.startsWith("HERDR_") ||
				upper.startsWith("__PC_MUX_ARG_")
			) {
				return muxFailure("refused", `environment variable '${key}' cannot be set on launch`);
			}
			if (typeof value !== "string" || value.includes("\0")) {
				return muxFailure("refused", `environment variable '${key}' contains invalid bytes`);
			}
			if (isSensitiveLaunchEnvKey(key)) {
				if (!SENSITIVE_TOKEN_PATTERN.test(value)) {
					return muxFailure("refused", `sensitive launch variable '${key}' failed token validation`);
				}
				sensitiveEnv.push([key, value] as const);
			} else {
				publicEnv.push([key, value] as const);
			}
		}
	}
	return {
		ok: true,
		launch: { program: launch.program, args, cwd, tag, publicEnv, sensitiveEnv },
	};
}

export function validateSplitRatio(
	ratio: number | undefined,
): { readonly ok: true; readonly ratio: number } | PantermControlFailure {
	if (ratio === undefined) return { ok: true, ratio: 0.5 };
	if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
		return muxFailure("refused", "split ratio must be a finite number between 0.1 and 0.9");
	}
	return { ok: true, ratio: Math.min(0.9, Math.max(0.1, ratio)) };
}

export function validateTitle(text: string): { readonly ok: true; readonly text: string } | PantermControlFailure {
	if (typeof text !== "string" || hasNulOrLineBreak(text) || text.length > MAX_TITLE_LENGTH) {
		return muxFailure("refused", "title cannot contain NUL or newline characters");
	}
	return { ok: true, text };
}

export function validateSendText(text: string): { readonly ok: true; readonly text: string } | PantermControlFailure {
	if (typeof text !== "string" || text.length === 0 || text.includes("\0")) {
		return muxFailure("refused", "send text must be non-empty and cannot contain NUL bytes");
	}
	return { ok: true, text };
}

/**
 * Minimal environment forwarded as `baseEnv` to `runCommandVector`.
 * `safe-exec.ts` applies `applyToolEnvControls` afterwards, stripping host mux
 * coordinates (`TMUX`, `ZELLIJ*`, `HERDR_*`, etc.) while keeping PATH, HOME,
 * locale, and XDG/Zellij runtime paths needed to talk to the explicitly targeted server.
 */
function minimalCliBaseEnv(
	sourceEnv: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const base: NodeJS.ProcessEnv = {};
	for (const key of CLI_BASE_ENV_KEYS) {
		const direct = sourceEnv[key];
		const value =
			direct !== undefined
				? direct
				: platform === "win32"
					? sourceEnv[Object.keys(sourceEnv).find((candidate) => candidate.toUpperCase() === key.toUpperCase()) ?? ""]
					: undefined;
		if (value !== undefined) base[key] = value;
	}
	return base;
}

export interface MuxCliOptions {
	readonly env: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly timeoutMs?: number;
	readonly maxOutputBytes?: number;
	readonly signal?: AbortSignal;
}

export type MuxCliResult =
	| { readonly ok: true; readonly stdout: string; readonly stderr: string }
	| {
			readonly ok: false;
			readonly kind: PantermControlErrorKind;
			readonly error: string;
			readonly exitCode: number | null;
			readonly stderr: string;
	  };

export async function runMuxCli(
	command: string,
	args: ReadonlyArray<string>,
	options: MuxCliOptions,
): Promise<MuxCliResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_CLI_MAX_OUTPUT_BYTES;
	const result = await runCommandVector(command, args, {
		baseEnv: minimalCliBaseEnv(options.env, options.platform),
		timeoutMs,
		maxOutputBytes,
		...(options.signal !== undefined ? { signal: options.signal } : {}),
	});
	if (result.launched === false) {
		const reason = `${result.failure ?? ""} ${result.stderr}`.trim();
		const kind: PantermControlErrorKind = /\bENOENT\b|not found/iu.test(reason) ? "not-found" : "failed";
		return {
			ok: false,
			kind,
			error: sanitizeCliError(reason, `${command} failed to start`),
			exitCode: result.exitCode,
			stderr: result.stderr,
		};
	}
	if (result.aborted) {
		return {
			ok: false,
			kind: "failed",
			error: `${command} was cancelled`,
			exitCode: result.exitCode,
			stderr: result.stderr,
		};
	}
	if (result.timedOut) {
		return {
			ok: false,
			kind: "timeout",
			error: `${command} timed out after ${timeoutMs}ms`,
			exitCode: result.exitCode,
			stderr: result.stderr,
		};
	}
	if (result.outputCapped) {
		return {
			ok: false,
			kind: "failed",
			error: `${command} output exceeded ${maxOutputBytes} bytes`,
			exitCode: result.exitCode,
			stderr: result.stderr,
		};
	}
	if (result.exitCode !== 0) {
		const fallback = `${command} exited with status ${String(result.exitCode)}`;
		return {
			ok: false,
			kind: "failed",
			error: sanitizeCliError(result.stderr || result.stdout, fallback),
			exitCode: result.exitCode,
			stderr: result.stderr,
		};
	}
	return { ok: true, stdout: result.stdout, stderr: result.stderr };
}

function isPrivateOwnedDir(dir: string): boolean {
	try {
		const info = lstatSync(dir);
		if (info.isSymbolicLink() || !info.isDirectory()) return false;
		const uid = process.getuid?.();
		if (uid === undefined) return true;
		return info.uid === uid && (info.mode & 0o077) === 0;
	} catch {
		return false;
	}
}

function resolvePrivateLaunchDir(subdir: string): string | null {
	const candidates: string[] = [];
	if (!stateRootRemoved()) {
		try {
			candidates.push(path.join(pancodeStateDir(), "run", subdir));
		} catch {
			// Fall back to TMPDIR when state root is unavailable or read-only.
		}
	}
	const uidPart = String(process.getuid?.() ?? "user");
	candidates.push(path.join(tmpdir(), `pancode-${subdir}-${uidPart}`));
	for (const dir of candidates) {
		try {
			makeDirectorySync(dir, 0o700);
			if (process.platform !== "win32") {
				const info = lstatSync(dir);
				if (!info.isSymbolicLink() && info.isDirectory() && (info.mode & 0o077) !== 0) {
					chmodSync(dir, 0o700);
				}
			}
			if (isPrivateOwnedDir(dir)) return dir;
		} catch {
			// Try next candidate.
		}
	}
	return null;
}

function sweepStaleFiles(dir: string, prefix: string, maxAgeMs: number): void {
	try {
		const cutoff = Date.now() - maxAgeMs;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
			const full = path.join(dir, entry.name);
			try {
				const info = lstatSync(full);
				if (info.isFile() && !info.isSymbolicLink() && info.mtimeMs < cutoff) unlinkSync(full);
			} catch {
				// Best-effort sweep.
			}
		}
	} catch {
		// Directory unreadable or already cleaned.
	}
}

export interface PrivateTempFileStore {
	write(
		prefix: string,
		ext: string,
		content: string,
	): { readonly ok: true; readonly filePath: string } | PantermControlFailure;
	removeNow(filePath: string): void;
	dispose(): void;
}

/**
 * Manages private 0700/0600 one-shot files (Node `--env-file` for sensitive launch
 * tokens and Zellij single-pane KDL layouts) with stale-file sweeping on startup,
 * unref'd delayed cleanup so spawned children have time to read them, and explicit
 * teardown on spawn failure or disposal.
 */
export function createPrivateTempFileStore(subdir = "mux-launch"): PrivateTempFileStore {
	const tracked = new Map<string, ReturnType<typeof setTimeout>>();
	let initializedDir: string | null = null;
	let swept = false;

	const ensureDir = (): string | null => {
		if (initializedDir !== null && isPrivateOwnedDir(initializedDir)) return initializedDir;
		initializedDir = resolvePrivateLaunchDir(subdir);
		if (initializedDir !== null && !swept) {
			swept = true;
			sweepStaleFiles(initializedDir, "pc-", STALE_ENV_FILE_MS);
		}
		return initializedDir;
	};

	const removeNow = (filePath: string): void => {
		const timer = tracked.get(filePath);
		if (timer !== undefined) {
			clearTimeout(timer);
			tracked.delete(filePath);
		}
		try {
			unlinkSync(filePath);
		} catch {
			// Already removed.
		}
	};

	return {
		write(prefix, ext, content) {
			const dir = ensureDir();
			if (dir === null) {
				return muxFailure("failed", "could not create private 0700 directory for mux launch handoff");
			}
			const name = `pc-${prefix}-${randomBytes(16).toString("hex")}${ext}`;
			const filePath = path.join(dir, name);
			try {
				const fd = openSync(filePath, "wx", 0o600);
				try {
					writeFileSync(fd, content, { encoding: "utf8" });
				} finally {
					closeSync(fd);
				}
				if (process.platform !== "win32") chmodSync(filePath, 0o600);
			} catch (error) {
				removeNow(filePath);
				return muxFailure(
					"failed",
					`could not write private launch handoff file: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			const timer = setTimeout(() => removeNow(filePath), ENV_FILE_RETENTION_MS);
			timer.unref?.();
			tracked.set(filePath, timer);
			return { ok: true, filePath };
		},
		removeNow,
		dispose() {
			for (const filePath of [...tracked.keys()]) removeNow(filePath);
		},
	};
}

/**
 * Formats validated sensitive `KEY=VALUE` entries for Node's `--env-file`.
 * Every value already passed `SENSITIVE_TOKEN_PATTERN`, so no quoting or escaping is needed.
 */
export function formatSensitiveEnvFile(entries: ReadonlyArray<readonly [string, string]>): string {
	return `${entries.map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
}

/**
 * Builds the `["/usr/bin/env", ...]` command vector when launching a Node program
 * with a private `--env-file`, unsetting any stale inherited sensitive keys first
 * so Node's `--env-file` always applies the fresh staged token.
 */
export function buildNodeEnvFileVector(
	program: string,
	args: ReadonlyArray<string>,
	envFilePath: string,
	sensitiveKeys: ReadonlyArray<string>,
	publicEnv: ReadonlyArray<readonly [string, string]> = [],
): [string, ...string[]] {
	const unsetArgs: string[] = [];
	for (const key of sensitiveKeys) unsetArgs.push("-u", key);
	const nodeArgs = [`--env-file=${envFilePath}`, ...args];
	if (publicEnv.length === 0) {
		return ["/usr/bin/env", ...unsetArgs, "--", program, ...nodeArgs];
	}
	const assignments = publicEnv.map(([key, value]) => `${key}=${value}`);
	return ["/usr/bin/env", ...unsetArgs, ...assignments, program, ...nodeArgs];
}
