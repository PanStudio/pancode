// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { chmodSync, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
	autonomyRank,
	isAutonomyLevel,
	YOLO_CONFINEMENT_PIN_ENV,
	yoloConfinementPinned,
} from "../lib/autonomy/autonomy.js";
import { sha256Hex } from "./hash.js";
import { LAUNCHER_NOTICE_ENV } from "./launcher-notice.js";
import { makeDirectorySync } from "./make-directory.js";
import { resolvePackageRoot } from "./package-root.js";
import { relaunchScript } from "./relaunch-script.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { LAUNCHER_WINDOW_ENV } from "./terminal-host.js";
import { pancodeStateDir, pancodeStatePath, stateRootRemoved } from "./xdg.js";

/**
 * Names the autonomy a `pancode` started from a tool command may take at most, so a delegated run never gets more
 * autonomy than the session that started it. `run` and an extension's run service refuse `--autonomy yolo` under it.
 */
export const AUTONOMY_CEILING_ENV = "PANCODE_AUTONOMY_CEILING";

/** How many extension-started `pancode run` invocations deep this process sits; `ctx.runs.start` stops at 2. */
export const EXTENSION_RUN_DEPTH_ENV = "PANCODE_EXTENSION_RUN_DEPTH";
export const MAX_EXTENSION_RUN_DEPTH = 2;

// Non-interactive bash sources BASH_ENV before the script admission read, and
// an inherited CDPATH sends a relative cd somewhere the command does not name,
// while admission resolves cds from the command's text alone. ENV stays: no
// non-interactive shell sources it, and apps read it as ENV=production.
const PANCODE_CONTROL_ENV_KEYS = [
	"PANCODE_INTERACTIVE",
	"PANCODE_MAIL_LAUNCH",
	LAUNCHER_WINDOW_ENV,
	LAUNCHER_NOTICE_ENV,
	"BASH_ENV",
	"CDPATH",
] as const;

/** The keys PanCode writes into a command's environment from its live state; only `process.env` may carry inherited ones. */
export const GENERATED_TOOL_ENV_KEYS = [
	AUTONOMY_CEILING_ENV,
	YOLO_CONFINEMENT_PIN_ENV,
	EXTENSION_RUN_DEPTH_ENV,
] as const;

/**
 * Coordinates of the terminal that hosts this PanCode: its pane host's socket and pane (herdr, tmux, screen, zellij), the
 * terminal emulator's remote-control socket (kitty, WezTerm) and the tty path pinentry draws on. A tool command that
 * inherits them addresses the operator's own terminal: a nested interactive pancode writes this pane's exit marker
 * and the launcher closes the workspace, `tmux send-keys` types into the composer, `tmux kill-server` hangs it up (M-12).
 */
const HOST_TERMINAL_ENV_KEYS = [
	"TMUX",
	"TMUX_PANE",
	"STY",
	"ZELLIJ",
	"ZELLIJ_SESSION_NAME",
	"ZELLIJ_PANE_ID",
	"KITTY_LISTEN_ON",
	"KITTY_WINDOW_ID",
	"WEZTERM_UNIX_SOCKET",
	"WEZTERM_PANE",
	"PANTERM_CONTROL",
	"PANTERM_TAB",
	"PANTERM_PANE",
	"GPG_TTY",
	"SSH_TTY",
] as const;

let cachedTmuxDir: { stateDir: string; dir: string } | undefined;

/**
 * True when `dir` is a real directory owned by this user with no group or other bits, matching `ownSlotDir`
 * (`src/domains/dispatch/verification-slot.ts`). On platforms without uids (Windows), only the directory check runs.
 */
function isOwnTmuxDir(dir: string): boolean {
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

/**
 * The canonical path for this user's private tmux socket directory under `stateDir`, without creating it.
 */
function toolTmuxDirPath(stateDir: string = pancodeStatePath()): string {
	return path.join(stateDir, "run", `pancode-tool-tmux-${process.getuid?.() ?? "user"}`);
}

/**
 * Non-existing path under the state run directory so a bare `tmux` fails closed rather than falling back to the
 * host's default server when the private socket directory cannot be created or verified as owner-only.
 */
function unavailableToolTmuxDir(): string {
	return path.join(pancodeStatePath(), "run", "pancode-tool-tmux-unavailable", "socket");
}

/** The private socket directory a tool command's tmux uses so a bare `tmux` never reaches the host server. */
function toolTmuxDir(): string | null {
	const removed = stateRootRemoved();
	let stateDir: string;
	let writable = !removed;
	if (removed) {
		stateDir = pancodeStatePath();
	} else {
		try {
			stateDir = pancodeStateDir();
		} catch {
			// Unwritable state root: cannot create the private socket directory.
			stateDir = pancodeStatePath();
			writable = false;
		}
	}
	const dir = toolTmuxDirPath(stateDir);
	if (cachedTmuxDir?.stateDir === stateDir && isOwnTmuxDir(cachedTmuxDir.dir)) return cachedTmuxDir.dir;
	cachedTmuxDir = undefined;
	if (writable) {
		try {
			makeDirectorySync(dir, 0o700);
		} catch {
			return null;
		}
	}
	if (!isOwnTmuxDir(dir)) return null;
	cachedTmuxDir = { stateDir, dir };
	return dir;
}

/**
 * The private tmux socket directory the main sandbox binds writable when running under tmux, without creating it
 * while describing policy. Returns undefined outside tmux, when the state root was removed, or when an existing
 * entry fails the owner-only directory check.
 */
export function toolEnvTmuxDirectory(): string | undefined {
	if (process.env.TMUX === undefined || process.env.TMUX === "") return undefined;
	const dir = toolTmuxDirPath();
	try {
		const info = lstatSync(dir, { throwIfNoEntry: false });
		if (info !== undefined) return isOwnTmuxDir(dir) ? dir : undefined;
	} catch {
		return undefined;
	}
	return stateRootRemoved() ? undefined : dir;
}

/**
 * Drops the host terminal's coordinates from a tool command's environment, in place. Under tmux, a private socket
 * directory stops a bare `tmux` from reaching the host server.
 */
export function dropHostTerminalEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	for (const key of Object.keys(env)) if (key.startsWith("HERDR_")) Reflect.deleteProperty(env, key);
	for (const key of HOST_TERMINAL_ENV_KEYS) Reflect.deleteProperty(env, key);
	if (process.env.TMUX !== undefined && process.env.TMUX !== "") {
		env.TMUX_TMPDIR = toolTmuxDir() ?? unavailableToolTmuxDir();
	}
	return env;
}

/**
 * Spawn options that start a child in a session of its own, so it has no controlling terminal: it cannot open the TUI's
 * terminal as `/dev/tty`, read its keys or receive its hangup. Spread into the options of a call whose typings omit
 * `detached` (spawnSync, execFileSync); Node honors it there too.
 */
export const TOOL_SESSION_SPAWN: { detached?: boolean } = process.platform === "win32" ? {} : { detached: true };

let toolEnvAutonomy: (() => string) | null = null;
let toolEnvContainedYolo: (() => boolean) | null = null;
let toolEnvBoardFacts: (() => string) | null = null;

/**
 * Registers where this main session's tool commands write board fact files, read on every command so it follows the
 * working directory. A worker registers none, so its commands get no `PANCODE_BOARD_FACTS`.
 */
export function setToolEnvBoardFacts(read: (() => string) | null): void {
	toolEnvBoardFacts = read;
}

/** The board facts directory this process's tool commands get, or undefined when none is registered. */
export function toolEnvBoardFactsDirectory(): string | undefined {
	return toolEnvBoardFacts?.();
}

/**
 * Registers the live autonomy of this process's session, and whether it runs contained yolo, read on every command so
 * a level change lands at once.
 */
export function setToolEnvAutonomy(read: (() => string) | null, containedYolo: (() => boolean) | null = null): void {
	toolEnvAutonomy = read;
	toolEnvContainedYolo = containedYolo;
}

/** A session below yolo sets its own level; one at yolo passes on only a ceiling it inherited itself. */
function toolEnvAutonomyCeiling(): string | undefined {
	const live = toolEnvAutonomy?.();
	if (live !== undefined && live !== "yolo") return live;
	const inherited = process.env[AUTONOMY_CEILING_ENV];
	return inherited !== undefined && inherited !== "" ? inherited : undefined;
}

/** The stricter of two ceilings: a caller's is kept only when it names a level below the live one. */
function stricterCeiling(live: string | undefined, given: string | undefined): string | undefined {
	if (given === undefined || !isAutonomyLevel(given)) return live;
	if (live === undefined) return given;
	if (isAutonomyLevel(live) && autonomyRank(given) < autonomyRank(live)) return given;
	return live;
}

/** Parses `PANCODE_EXTENSION_RUN_DEPTH`: empty is 0, non-negative decimal integer is its count, anything else is invalid. */
export function parseExtensionRunDepth(raw: string | undefined): number | "invalid" {
	if (raw === undefined) return 0;
	const trimmed = raw.trim();
	if (trimmed.length === 0) return 0;
	if (!/^\d+$/u.test(trimmed)) return "invalid";
	const parsed = Number.parseInt(trimmed, 10);
	return Number.isSafeInteger(parsed) ? parsed : "invalid";
}

/** The stricter of two nesting depths: never lower than the process's own, and any malformed value fails closed. */
function stricterRunDepth(live: string | undefined, given: string | undefined): string | undefined {
	const liveDepth = parseExtensionRunDepth(live);
	const givenDepth = parseExtensionRunDepth(given);
	if (liveDepth === "invalid") return String(MAX_EXTENSION_RUN_DEPTH);
	if (givenDepth === "invalid") return String(Math.max(liveDepth, MAX_EXTENSION_RUN_DEPTH));
	const effective = Math.max(liveDepth, givenDepth);
	return effective > 0 ? String(effective) : undefined;
}

const SELF_BIN_DIR_PATTERN = /[\\/]self-bin[\\/][a-f0-9]{16}[\\/]?$/iu;
let cachedSelfBin: { stateRoot: string; key: string; dir: string; marker: string } | null = null;

function shSingleQuote(value: string): string {
	return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function realOrResolved(file: string): string {
	const abs = path.resolve(file);
	try {
		return realpathSync(abs);
	} catch {
		return abs;
	}
}

function resolveRunningPancodeEntry(): string | null {
	const invoked = process.argv[1];
	if (typeof invoked !== "string" || invoked.length === 0) return null;
	try {
		const root = resolvePackageRoot();
		const distEntry = path.join(root, "dist", "cli", "index.js");
		if (!existsSync(distEntry)) return null;
		const launcher = path.join(root, "bin", "pancode.cjs");
		const actual = realOrResolved(invoked);
		if (actual !== realOrResolved(distEntry) && (!existsSync(launcher) || actual !== realOrResolved(launcher))) {
			return null;
		}
		return relaunchScript(distEntry);
	} catch {
		return null;
	}
}

/**
 * Directory containing a `pancode` shim pointing at this running build's Node
 * and CLI entrypoint, or null when no built entrypoint exists or state is
 * read-only. Keyed by `(execPath, entry)` so two builds sharing a state dir do
 * not overwrite each other's shim.
 */
export function selfPancodeBinDir(create = true): string | null {
	const entry = resolveRunningPancodeEntry();
	if (entry === null) return null;
	const stateRoot = pancodeStatePath();
	const key = sha256Hex(JSON.stringify([process.execPath, entry])).slice(0, 16);
	const dir = path.join(stateRoot, "self-bin", key);
	const posixFile = path.join(dir, "pancode");
	const cmdFile = path.join(dir, "pancode.cmd");
	const marker = process.platform === "win32" ? cmdFile : posixFile;
	if (
		cachedSelfBin !== null &&
		cachedSelfBin.stateRoot === stateRoot &&
		cachedSelfBin.key === key &&
		existsSync(cachedSelfBin.marker)
	) {
		return cachedSelfBin.dir;
	}
	if (!create) return existsSync(marker) ? dir : null;
	const posixScript = `#!/bin/sh\nexec ${shSingleQuote(process.execPath)} ${shSingleQuote(entry)} "$@"\n`;
	const quoteCmd = (value: string): string => `"${value.replace(/%/gu, "%%")}"`;
	const cmdScript = `@echo off\r\n${quoteCmd(process.execPath)} ${quoteCmd(entry)} %*\r\nexit /b %ERRORLEVEL%\r\n`;
	try {
		// Ensure the state root exists with PanCode's own mode before creating self-bin beneath it.
		pancodeStateDir();
		makeDirectorySync(dir, 0o700);
		if (!existsSync(posixFile) || readFileSync(posixFile, "utf8") !== posixScript) {
			safeResourceWrite(posixFile, posixScript, { encoding: "utf8", mode: 0o755, durable: false });
		}
		chmodSync(posixFile, 0o755);
		if (process.platform === "win32" && (!existsSync(cmdFile) || readFileSync(cmdFile, "utf8") !== cmdScript)) {
			safeResourceWrite(cmdFile, cmdScript, { encoding: "utf8", durable: false });
		}
		cachedSelfBin = { stateRoot, key, dir, marker };
		return dir;
	} catch {
		// Read-only state dir (e.g. a nested sandboxed process): fail open and keep existing PATH.
		return null;
	}
}

export function prependSelfPancodeBin(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const pathKey = process.platform === "win32" ? Object.keys(env).find((key) => key.toUpperCase() === "PATH") : "PATH";
	if (pathKey === undefined) return env;
	const current = env[pathKey];
	if (typeof current !== "string" || current.length === 0) return env;
	const dir = selfPancodeBinDir(true);
	if (dir === null) return env;
	const parts = current.split(path.delimiter).filter((item) => item !== dir && !SELF_BIN_DIR_PATTERN.test(item));
	env[pathKey] = [dir, ...parts].join(path.delimiter);
	return env;
}

/**
 * Drops the keys that steer a shell or PanCode itself from a tool command's environment, then sets the autonomy ceiling,
 * contained-yolo pin, extension run depth and board facts directory from the live state. The environment given may only
 * tighten them: its ceiling stays when it is stricter than the live one, its pin stays (any value reads as contained),
 * and its run depth stays only when higher than the process's own. Bash commands, run_script, verify and every other
 * safe-exec child share it.
 */
export function applyToolEnvControls(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const givenCeiling = env[AUTONOMY_CEILING_ENV];
	const givenPin = yoloConfinementPinned(env);
	const givenDepth = env[EXTENSION_RUN_DEPTH_ENV];
	for (const key of PANCODE_CONTROL_ENV_KEYS) Reflect.deleteProperty(env, key);
	for (const key of GENERATED_TOOL_ENV_KEYS) Reflect.deleteProperty(env, key);
	dropHostTerminalEnv(env);
	const ceiling = stricterCeiling(toolEnvAutonomyCeiling(), givenCeiling);
	if (ceiling !== undefined) env[AUTONOMY_CEILING_ENV] = ceiling;
	// A contained-yolo session, one launched pinned, or a caller pinning its child holds every pancode to contained yolo.
	if (givenPin || toolEnvContainedYolo?.() === true || yoloConfinementPinned())
		env[YOLO_CONFINEMENT_PIN_ENV] = "contained";
	const depth = stricterRunDepth(process.env[EXTENSION_RUN_DEPTH_ENV], givenDepth);
	if (depth !== undefined) env[EXTENSION_RUN_DEPTH_ENV] = depth;
	// An inherited value names another session's project; only this session's registration sets it.
	Reflect.deleteProperty(env, "PANCODE_BOARD_FACTS");
	const boardFacts = toolEnvBoardFactsDirectory();
	if (boardFacts !== undefined) env.PANCODE_BOARD_FACTS = boardFacts;
	return env;
}
