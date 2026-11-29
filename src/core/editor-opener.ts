// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Open workspace files and `/view` artifacts in the enclosing VS Code family editor
 * (VS Code, VS Code Insiders, Cursor, Windsurf, VSCodium) on explicit operator action.
 *
 * Every path lookup and process launch goes through injectable seams so tests never
 * start a real editor window. On Windows, VS Code family `.cmd` shims are resolved to
 * their underlying Electron binary + `cli.js` with `ELECTRON_RUN_AS_NODE=1`, avoiding
 * both Node 22/24's `EINVAL` on direct `.cmd` spawns and `cmd.exe` argument parsing.
 */

import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import path, { win32 } from "node:path";
import { detectEditorTerminal } from "./editor-terminal.js";
import { launchDetached } from "./safe-exec.js";

/** Session and VS Code IPC variables passed to the editor CLI; provider keys stay behind. */
const VSCODE_OPENER_ENV = [
	"VSCODE_IPC_HOOK_CLI",
	"TERM_PROGRAM",
	"TERM_PROGRAM_VERSION",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"XAUTHORITY",
	"DBUS_SESSION_BUS_ADDRESS",
	"XDG_RUNTIME_DIR",
	"WSL_DISTRO_NAME",
	"WSL_INTEROP",
] as const;

const CLI_LABELS: Readonly<Record<string, string>> = {
	code: "VS Code",
	"code-insiders": "VS Code Insiders",
	cursor: "Cursor",
	windsurf: "Windsurf",
	codium: "VSCodium",
};

const DEFAULT_VSCODE_CLIS = ["code", "code-insiders", "cursor", "windsurf", "codium"] as const;

export interface EditorCli {
	readonly name: string;
	readonly label: string;
	readonly command: string;
	readonly argsPrefix: ReadonlyArray<string>;
	readonly extraEnv: Readonly<Record<string, string>>;
}

export type EditorOpenResult =
	| { readonly ok: true; readonly editor: string; readonly path: string }
	| { readonly ok: false; readonly reason: string; readonly path: string };

/**
 * Candidate CLI names ordered by the VS Code fork's own environment signals so
 * Cursor, Windsurf, VSCodium and Insiders prefer their own CLI before `code`.
 */
export function vscodeCliCandidates(
	env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlyArray<string> {
	const hints = [
		env.CURSOR_TRACE_ID ? "cursor" : "",
		env.VSCODE_GIT_ASKPASS_NODE ?? "",
		env.VSCODE_GIT_ASKPASS_MAIN ?? "",
		env.VSCODE_IPC_HOOK_CLI ?? "",
		env.VSCODE_CWD ?? "",
	]
		.join(" ")
		.toLowerCase();
	const preferred = hints.includes("cursor")
		? "cursor"
		: hints.includes("windsurf")
			? "windsurf"
			: hints.includes("codium")
				? "codium"
				: hints.includes("insiders")
					? "code-insiders"
					: "code";
	return [preferred, ...DEFAULT_VSCODE_CLIS.filter((candidate) => candidate !== preferred)];
}

function pathVariable(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string {
	if (platform !== "win32") return env.PATH ?? "";
	const direct = env.PATH ?? env.Path;
	if (direct !== undefined) return direct;
	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() === "PATH" && value !== undefined) return value;
	}
	return "";
}

/** Locate an executable on PATH without spawning a shell. */
export function findExecutableOnPath(
	command: string,
	env: Readonly<Record<string, string | undefined>> = process.env,
	platform: NodeJS.Platform = process.platform,
	canAccess: (candidate: string, mode: number) => boolean = defaultCanAccess,
): string | null {
	const delimiter = platform === "win32" ? ";" : ":";
	const joinPath = platform === "win32" ? win32.join : path.posix.join;
	const extensions = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
	const mode = platform === "win32" ? constants.F_OK : constants.X_OK;
	for (const rawDir of pathVariable(env, platform).split(delimiter)) {
		const dir = rawDir.trim().replace(/^"(.*)"$/u, "$1");
		if (dir.length === 0) continue;
		for (const ext of extensions) {
			const candidate = joinPath(dir, `${command}${ext}`);
			if (canAccess(candidate, mode)) return candidate;
		}
	}
	return null;
}

function defaultCanAccess(candidate: string, mode: number): boolean {
	try {
		accessSync(candidate, mode);
		return true;
	} catch {
		// Absent or non-executable in this PATH directory.
		return false;
	}
}

/**
 * Parse a Windows VS Code family `.cmd` shim (`"%~dp0..\Code.exe" "%~dp0..\...\cli.js" %*`)
 * into a direct executable + argument pair so we never invoke `cmd.exe`.
 */
function resolveWindowsShim(
	cmdPath: string,
	readText: (file: string) => string | null,
	fileExists: (file: string) => boolean,
): { command: string; argsPrefix: ReadonlyArray<string>; extraEnv: Readonly<Record<string, string>> } | null {
	const text = readText(cmdPath);
	if (text === null) return null;
	const match = /"%~dp0([^"\r\n]+\.exe)"\s+"%~dp0([^"\r\n]+\.js)"\s+%\*/iu.exec(text);
	if (match === null) return null;
	const cmdDir = win32.dirname(cmdPath);
	const exe = win32.resolve(cmdDir, match[1] ?? "");
	const cliJs = win32.resolve(cmdDir, match[2] ?? "");
	if (!fileExists(exe) || !fileExists(cliJs)) return null;
	return {
		command: exe,
		argsPrefix: [cliJs],
		extraEnv: { ELECTRON_RUN_AS_NODE: "1", VSCODE_DEV: "" },
	};
}

function defaultReadText(file: string): string | null {
	try {
		return readFileSync(file, "utf8");
	} catch {
		// Unreadable shim is treated as absent.
		return null;
	}
}

export interface ResolveEditorCliOptions {
	findOnPath?: (command: string) => string | null;
	readText?: (file: string) => string | null;
	fileExists?: (file: string) => boolean;
}

/** Resolve the enclosing VS Code family editor CLI, or null outside VS Code or when absent from PATH. */
export function resolveEditorCli(
	env: Readonly<Record<string, string | undefined>> = process.env,
	platform: NodeJS.Platform = process.platform,
	options: ResolveEditorCliOptions = {},
): EditorCli | null {
	if (detectEditorTerminal(env)?.id !== "vscode") return null;
	const find = options.findOnPath ?? ((command: string) => findExecutableOnPath(command, env, platform));
	const readText = options.readText ?? defaultReadText;
	const fileExists = options.fileExists ?? existsSync;
	for (const name of vscodeCliCandidates(env)) {
		const resolved = find(name);
		if (resolved === null) continue;
		const label = CLI_LABELS[name] ?? "VS Code";
		if (platform === "win32" && resolved.toLowerCase().endsWith(".cmd")) {
			const shim = resolveWindowsShim(resolved, readText, fileExists);
			if (shim === null) continue;
			return { name, label, ...shim };
		}
		if (platform === "win32" && resolved.toLowerCase().endsWith(".bat")) continue;
		return { name, label, command: resolved, argsPrefix: [], extraEnv: {} };
	}
	return null;
}

export type EditorLaunchSeam = (
	file: string,
	args: ReadonlyArray<string>,
	options: {
		source?: NodeJS.ProcessEnv;
		passThrough?: ReadonlyArray<string>;
		extraEnv?: Readonly<Record<string, string>>;
	},
) => boolean;

export interface OpenFileInEditorOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	cli?: EditorCli | null;
	fileExists?: (file: string) => boolean;
	launch?: EditorLaunchSeam;
}

/**
 * Open `filePath` in the running VS Code family window (`--reuse-window`). Call only on
 * an explicit operator action; tests inject `launch` so no editor window ever spawns.
 */
export function openFileInEditor(filePath: string, options: OpenFileInEditorOptions = {}): EditorOpenResult {
	const trimmed = filePath.trim();
	if (trimmed.length === 0 || /[\0\r\n]/u.test(trimmed)) {
		return { ok: false, reason: "invalid file path", path: filePath };
	}
	const fileExists = options.fileExists ?? existsSync;
	if (!fileExists(trimmed)) {
		return { ok: false, reason: "file not found", path: trimmed };
	}
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const cli = options.cli !== undefined ? options.cli : resolveEditorCli(env, platform);
	if (cli === null) {
		return { ok: false, reason: "no VS Code CLI found on PATH", path: trimmed };
	}
	const launch = options.launch ?? launchDetached;
	const launched = launch(cli.command, [...cli.argsPrefix, "--reuse-window", trimmed], {
		source: env,
		passThrough: VSCODE_OPENER_ENV,
		extraEnv: cli.extraEnv,
	});
	if (!launched) {
		return { ok: false, reason: `failed to start ${cli.name}`, path: trimmed };
	}
	return { ok: true, editor: cli.label, path: trimmed };
}
