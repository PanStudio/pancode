// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { chmod, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
	makeDirectory,
	pantermConfigDir,
	pantermConfigFiles,
	pantermShell,
	resolvePackageRoot,
	resolvePancodeDirs,
	writePantermConfig,
} from "../pancode/http-shims.js";
import type { LaunchPaths } from "./desktop-entry.js";
import { missing, sha256Hex } from "./fs-util.js";
import { resolveStableLauncher } from "./macos-app.js";
import { recentProjectFolders } from "./recent-folders.js";

/**
 * The command PanTerm runs for PanCode's terminal app: an installer-managed PanCode's launcher, which follows upgrades,
 * else the checkout's built CLI under the same Node; null when neither exists, and the entry stays the GUI's.
 */
export async function terminalCommand(launch: LaunchPaths): Promise<string[] | null> {
	const stable = await resolveStableLauncher(await realpath(launch.entry));
	if (stable !== null) return [stable];
	const cli = join(resolvePackageRoot(), "dist/cli/index.js");
	const built = await stat(cli).then(
		(info) => info.isFile(),
		() => false,
	);
	return built ? [await realpath(launch.node), cli] : null;
}

function posixShellQuote(value: string): string {
	if ([...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
		throw new Error("Launcher paths cannot contain control characters.");
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Canonicalize a path's existing prefix so symlinked temp/home roots match `realpath` without requiring the leaf yet. */
export async function canonicalizePrefix(path: string): Promise<string> {
	let current = resolve(path);
	const tail: string[] = [];
	for (;;) {
		try {
			const real = await realpath(current);
			return join(real, ...tail.reverse());
		} catch (error) {
			if (!missing(error)) return resolve(path);
			const parent = dirname(current);
			if (parent === current) return resolve(path);
			tail.push(basename(current));
			current = parent;
		}
	}
}

/**
 * Stable POSIX `/bin/sh` launcher for the Linux desktop entry: resolves the embedded terminal dynamically at launch
 * time (`PANCODE_PROGRAMS_DIR`, `PATH`, `<data>/tools/panterm/<version>/panterm`), so version bumps and prunes never
 * break the entry, and falls back to the user's default terminal emulator running PanCode when the embedded terminal
 * is absent, unsupported, or removed (I-6 d/e) without reinstalling.
 */
export function linuxPantermLauncherScript(
	configDir: string,
	command: readonly string[],
	dataToolsDir: string,
): string {
	if (!isAbsolute(configDir) || !isAbsolute(dataToolsDir)) throw new Error("Launcher paths must be absolute.");
	if (command.length === 0) throw new Error("The embedded terminal needs a PanCode command to run.");
	const quotedConfig = posixShellQuote(configDir);
	const quotedTools = posixShellQuote(dataToolsDir);
	const quotedCommand = command.map(posixShellQuote).join(" ");
	return `${[
		"#!/bin/sh",
		"set -eu",
		"find_in_root() {",
		'  root="$1"',
		'  [ -n "$root" ] || return 1',
		'  case "$root" in /*) ;; *) return 1 ;; esac',
		'  if [ -d "$root/panterm" ]; then',
		"    found=$(",
		'      ls -1 "$root/panterm" 2>/dev/null | while IFS= read -r v; do',
		'        case "$v" in ""|.*|*[!0-9A-Za-z._-]*) continue ;; esac',
		'        case "$v" in',
		"          [0-9]*)",
		'            old_ifs="$IFS"',
		"            IFS='.-'",
		"            set -f",
		"            set -- $v",
		"            set +f",
		'            IFS="$old_ifs"',
		`            printf '%s.%s.%s.%s.:%s\\n' "\${1:-0}" "\${2:-0}" "\${3:-0}" "\${4:-0}" "$v"`,
		"            ;;",
		"        esac",
		"      done | sort -t. -k1,1nr -k2,2nr -k3,3nr -k4,4nr | while IFS=: read -r _ v; do",
		'        cand="$root/panterm/$v/panterm"',
		'        if [ -f "$cand" ] && [ -x "$cand" ]; then',
		"          printf '%s\\n' \"$cand\"",
		"          break",
		"        fi",
		"      done",
		"    )",
		'    if [ -n "$found" ]; then',
		"      printf '%s\\n' \"$found\"",
		"      return 0",
		"    fi",
		"  fi",
		'  for c in "$root/panterm/panterm" "$root/panterm"; do',
		'    if [ -f "$c" ] && [ -x "$c" ]; then',
		"      printf '%s\\n' \"$c\"",
		"      return 0",
		"    fi",
		"  done",
		"  return 1",
		"}",
		"run_terminal() {",
		'  t="$1"; shift',
		`  case "\${t##*/}" in`,
		'    xdg-terminal-exec|gnome-terminal|kgx|kitty|foot) exec "$t" -- "$@" ;;',
		'    wezterm) exec "$t" start -- "$@" ;;',
		'    xfce4-terminal|mate-terminal|terminator|tilix) exec "$t" -x "$@" ;;',
		"    lxterminal)",
		'      cmd=""',
		'      for arg in "$@"; do',
		'        q="\'"',
		'        rest="$arg"',
		"        while :; do",
		'          case "$rest" in',
		`            *"'"*) q="$q\${rest%%"'"*}'\\\\''"; rest="\${rest#*"'"}" ;;`,
		'            *) q="$q$rest\'"; break ;;',
		"          esac",
		"        done",
		`        cmd="\${cmd:+$cmd }$q"`,
		"      done",
		'      exec "$t" -e "$cmd"',
		"      ;;",
		'    *) exec "$t" -e "$@" ;;',
		"  esac",
		"}",
		`cfg_dir=${quotedConfig}`,
		'target_dir=""',
		"pick_folder=0",
		`case "\${1:-}" in`,
		'  ""|--new-window)',
		"    ;;",
		"  --pick-folder)",
		"    pick_folder=1",
		"    ;;",
		"  --dir)",
		`    if [ "$#" -lt 2 ] || [ -z "\${2:-}" ]; then`,
		"      printf '%s\\n' 'Missing folder path for --dir.' >&2",
		"      exit 2",
		"    fi",
		'    target_dir="$2"',
		"    ;;",
		"  *)",
		"    printf '%s\\n' \"Unsupported launcher option: $1\" >&2",
		"    exit 2",
		"    ;;",
		"esac",
		'if [ "$pick_folder" -eq 1 ]; then',
		'  picked=""',
		"  if command -v zenity >/dev/null 2>&1; then",
		`    picked=$(zenity --file-selection --directory --title='Open a folder in PanCode' --filename="\${HOME:-/}/" 2>/dev/null) || exit 0`,
		"  elif command -v kdialog >/dev/null 2>&1; then",
		`    picked=$(kdialog --title 'Open a folder in PanCode' --getexistingdirectory "\${HOME:-/}" 2>/dev/null) || exit 0`,
		"  else",
		"    msg='Install zenity or kdialog to choose a folder for PanCode.'",
		"    printf '%s\\n' \"$msg\" >&2",
		"    if command -v notify-send >/dev/null 2>&1; then",
		"      notify-send 'PanCode' \"$msg\" 2>/dev/null || true",
		"    fi",
		"    exit 1",
		"  fi",
		'  [ -n "$picked" ] || exit 0',
		'  target_dir="$picked"',
		"fi",
		'notice_msg=""',
		"unset PANCODE_LAUNCHER_NOTICE",
		'if [ -n "$target_dir" ]; then',
		'  if [ -d "$target_dir" ]; then',
		'    cd "$target_dir"',
		"  else",
		'    notice_msg="Folder no longer exists: $target_dir -- opening PanCode in your home folder."',
		"    printf '%s\\n' \"$notice_msg\" >&2",
		"    if command -v notify-send >/dev/null 2>&1; then",
		"      notify-send 'PanCode' \"$notice_msg\" 2>/dev/null || true",
		"    fi",
		'    export PANCODE_LAUNCHER_NOTICE="$notice_msg"',
		'    target_dir=""',
		"  fi",
		"fi",
		'pt=""',
		`if [ -n "\${PANCODE_PROGRAMS_DIR:-}" ]; then`,
		'  pt=$(find_in_root "$PANCODE_PROGRAMS_DIR" || true)',
		"fi",
		'if [ -z "$pt" ]; then',
		"  cand=$(command -v panterm 2>/dev/null || true)",
		'  if [ -n "$cand" ] && [ -f "$cand" ] && [ -x "$cand" ]; then',
		'    pt="$cand"',
		"  fi",
		"fi",
		`if [ -z "$pt" ] && [ -n "\${PANCODE_DATA_DIR:-}" ]; then`,
		'  pt=$(find_in_root "$PANCODE_DATA_DIR/tools" || true)',
		"fi",
		'if [ -z "$pt" ]; then',
		`  pt=$(find_in_root ${quotedTools} || true)`,
		"fi",
		'if [ -n "$pt" ] && [ -f "$cfg_dir/config.toml" ]; then',
		"  unset HERDR_ENV HERDR_PANE_ID HERDR_TAB_ID HERDR_WORKSPACE_ID HERDR_SOCKET_PATH HERDR_BIN_PATH TMUX TMUX_PANE ZELLIJ ZELLIJ_SESSION_NAME STY",
		'  if [ -n "$target_dir" ]; then',
		"    unset PANCODE_LAUNCHER_WINDOW",
		'    exec "$pt" --config-dir "$cfg_dir" --working-dir "$target_dir"',
		"  fi",
		`  if [ -n "\${HOME:-}" ] && [ -d "$HOME" ]; then`,
		'    cd "$HOME" 2>/dev/null || true',
		"  fi",
		"  export PANCODE_LAUNCHER_WINDOW=1",
		'  exec "$pt" --config-dir "$cfg_dir"',
		"fi",
		`set -- ${quotedCommand}`,
		'if [ -n "$notice_msg" ]; then',
		'  set -- env "PANCODE_LAUNCHER_NOTICE=$notice_msg" "$@"',
		"fi",
		`if [ -n "\${TERMINAL:-}" ]; then`,
		'  t=$(command -v "$TERMINAL" 2>/dev/null || true)',
		'  if [ -n "$t" ] && [ -x "$t" ]; then',
		'    run_terminal "$t" "$@"',
		"  fi",
		"fi",
		"for name in xdg-terminal-exec x-terminal-emulator gnome-terminal kgx konsole xfce4-terminal mate-terminal kitty alacritty wezterm ghostty foot tilix terminator lxterminal urxvt xterm; do",
		'  t=$(command -v "$name" 2>/dev/null || true)',
		'  if [ -n "$t" ] && [ -x "$t" ]; then',
		'    run_terminal "$t" "$@"',
		"  fi",
		"done",
		"msg='PanCode could not find a terminal emulator to open.'",
		"printf '%s\\n' \"$msg\" >&2",
		"if command -v notify-send >/dev/null 2>&1; then",
		"  notify-send 'PanCode' \"$msg\" 2>/dev/null || true",
		"elif command -v zenity >/dev/null 2>&1; then",
		"  zenity --error --title='PanCode' --text=\"$msg\" 2>/dev/null || true",
		"elif command -v kdialog >/dev/null 2>&1; then",
		"  kdialog --title 'PanCode' --error \"$msg\" 2>/dev/null || true",
		"fi",
		"exit 127",
	].join("\n")}\n`;
}

async function writeLinuxPantermLauncher(
	scriptPath: string,
	configDir: string,
	command: readonly string[],
	dataToolsDir: string,
): Promise<void> {
	const dir = dirname(scriptPath);
	await makeDirectory(dir);
	const content = linuxPantermLauncherScript(configDir, command, dataToolsDir);
	const temp = join(dir, `.${basename(scriptPath)}.${randomUUID()}.tmp`);
	try {
		await writeFile(temp, content, { flag: "wx", mode: 0o755 });
		await chmod(temp, 0o755);
		await rename(temp, scriptPath);
	} finally {
		await rm(temp, { force: true });
	}
}

/** One managed file written alongside a Linux desktop entry when publishing launcher targets. */
export interface LauncherTargetFile {
	path: string;
	content: string;
	mode: number;
	exactMode: boolean;
}

/**
 * Target publisher passed to `installLauncher`; when `targets` is attached, `installLauncher` writes each target
 * atomically itself so rollback touches only files this publish proves it actually wrote.
 */
export type PublishTargets = (() => void | Promise<void>) & {
	readonly targets?: readonly LauncherTargetFile[];
};

/**
 * Whether `configDir` is the private per-prefix launcher directory for `canonicalPrefix`.
 * Standalone `--prefix` installs own `<state>/panterm/prefixes/<16-hex>/panterm`, so two prefixes never share files.
 */
export async function isPrivatePrefixLauncherDir(configDir: string, canonicalPrefix: string): Promise<boolean> {
	const baseConfigDir = await canonicalizePrefix(pantermConfigDir());
	const expectedPrefixDir = join(baseConfigDir, "prefixes", sha256Hex(canonicalPrefix).slice(0, 16), "panterm");
	return configDir === expectedPrefixDir;
}

/**
 * Prepares the Linux desktop entry targets: points `dev.pancode.PanCode.desktop` at a stable `launch.sh` wrapper
 * (private per `--prefix` under `<state>/panterm/prefixes/<id>/panterm`, private per background directory under
 * `<state>/panterm/instances/<id>/panterm`, or `<state>/panterm` when called without either) that opens the embedded
 * terminal when installed and falls back to the default terminal running PanCode when absent, unsupported, or later
 * removed. Returns plain `paths` only when no terminal command exists (unbuilt checkout).
 */
export async function linuxDesktopEntryConfig(
	paths: LaunchPaths,
	options: { recentFolders?: readonly string[]; stateDir?: string; prefix?: string } = {},
): Promise<{ paths: LaunchPaths; recentFolders?: readonly string[]; publish?: PublishTargets }> {
	const command = await terminalCommand(paths);
	if (command === null) return { paths };
	const baseConfigDir = await canonicalizePrefix(pantermConfigDir());
	const configDir = options.prefix
		? join(baseConfigDir, "prefixes", sha256Hex(await canonicalizePrefix(options.prefix)).slice(0, 16), "panterm")
		: paths.background
			? join(baseConfigDir, "instances", sha256Hex(await canonicalizePrefix(paths.background)).slice(0, 16), "panterm")
			: baseConfigDir;
	const dataToolsDir = await canonicalizePrefix(join(resolvePancodeDirs().data, "tools"));
	const launcherScript = join(configDir, "launch.sh");
	const shell = pantermShell({ kind: "host", command });
	const configFiles = pantermConfigFiles(shell);
	const launcherContent = linuxPantermLauncherScript(configDir, command, dataToolsDir);
	const targets: LauncherTargetFile[] = [
		...Object.entries(configFiles).map(([relative, content]) => ({
			path: join(configDir, relative),
			content,
			mode: 0o644,
			exactMode: false,
		})),
		{ path: launcherScript, content: launcherContent, mode: 0o755, exactMode: true },
	];
	const publish: PublishTargets = Object.assign(
		async () => {
			writePantermConfig(configDir, shell);
			await writeLinuxPantermLauncher(launcherScript, configDir, command, dataToolsDir);
		},
		{ targets },
	);
	const recentFolders =
		options.recentFolders ?? (await recentProjectFolders(options.stateDir ? { stateDir: options.stateDir } : undefined));
	return {
		paths: { ...paths, pantermLauncher: launcherScript },
		...(recentFolders.length > 0 ? { recentFolders } : {}),
		publish,
	};
}
