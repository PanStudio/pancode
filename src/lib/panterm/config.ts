// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Single source of PanCode's configuration for PanTerm, materialized by `pantermConfigFiles` into the `--config-dir`
 * passed to PanTerm on Linux, macOS, and Windows.
 *
 * `config.toml` carries every PanCode-owned brand setting (behavior, `[title]`, `[window]`, `[navigation]`,
 * `[renderer]`, `[fonts]`, `[cursor]`, `[adaptive-theme]`, and `[bindings]`) alongside the dynamic `[shell]` that
 * starts PanCode.
 * Omitted keys intentionally inherit PanTerm binary defaults (notably `target-fps` left unset and first-launch
 * maximized window geometry persisted in `<config-dir>/window-state.toml`). Color palettes come exclusively from the
 * generated `themes/pancode-dark.toml` and `themes/pancode-light.toml` files built from `src/core/theme-token-hex.ts`.
 */

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readUserOptionAsAlt } from "../../core/option-as-alt.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { LAUNCHER_WINDOW_ENV } from "../../core/terminal-host.js";
import {
	BRAND_GROUND,
	type PaletteColor,
	paletteProjection,
	type ThemeBackground,
} from "../../core/theme-token-hex.js";
import { stringifyTomlDocument } from "../../core/toml.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import { OPERATOR_PROGRAMS_ENV, programsRoot, statOrNull } from "../programs/paths.js";
import { findExecutableOnPath, resolveProgramBinary } from "../programs/resolve.js";

/** The program PanTerm starts in each window or tab, and its arguments. */
export interface PantermShell {
	program: string;
	args: string[];
}

/**
 * How PanTerm reaches PanCode. `host`: both run on this Linux, macOS or Windows host, and `command` is PanCode's
 * launcher (on Windows a `.cmd` launcher runs as the program itself; PanTerm starts it directly).
 * `wsl`: PanTerm runs on Windows and PanCode in a WSL distribution; `command` is the launcher inside it.
 */
export type PantermLaunchTarget =
	| { kind: "host"; command: ReadonlyArray<string> }
	| { kind: "wsl"; distro: string; user: string; command: ReadonlyArray<string> };

/** What PanTerm sets for its children on its own host, restated where `wsl.exe` does not carry it across. */
const PANTERM_CHILD_ENV = ["TERM_PROGRAM=PanTerm", "COLORTERM=truecolor", `${LAUNCHER_WINDOW_ENV}=1`] as const;

export function pantermShell(target: PantermLaunchTarget): PantermShell {
	const [program, ...args] = target.command;
	if (program === undefined) throw new Error("The embedded terminal needs a PanCode command to run.");
	if (target.kind === "host") return { program, args };
	if (!/^[\w.-]{1,64}$/u.test(target.distro) || !/^[\w.-]{1,64}$/u.test(target.user))
		throw new Error("Unsupported WSL distribution or user name.");
	// `--exec` runs the command without the distribution's login shell, so nothing re-splits or expands it.
	return {
		program: "wsl.exe",
		args: ["-d", target.distro, "-u", target.user, "--cd", "~", "--exec", "env", ...PANTERM_CHILD_ENV, ...target.command],
	};
}

const THEME_NAMES: Readonly<Record<ThemeBackground, string>> = { dark: "pancode-dark", light: "pancode-light" };

/**
 * One palette token per ANSI slot. PanCode's 16-color fallback paints its tokens with the normal hues on a light ground
 * and the bright hues on a dark one (`ANSI16` in theme-token-hex.ts), so both slots of a hue carry its token and a
 * program's colored output matches PanCode's own.
 */
const ANSI_SLOTS: ReadonlyArray<readonly [hue: string, normal: PaletteColor, bright: PaletteColor]> = [
	["red", "error", "error"],
	["green", "success", "success"],
	["yellow", "warning", "warning"],
	["blue", "orangeFocal", "turquoise"],
	["magenta", "cyanDeep", "cyanDeep"],
	["cyan", "cyanReading", "cyanStrong"],
];

function themeColors(mode: ThemeBackground): Record<string, string> {
	const hex = (color: PaletteColor): string => paletteProjection(color, mode)[0];
	const colors: Record<string, string> = {
		background: BRAND_GROUND[mode].paper,
		foreground: BRAND_GROUND[mode].ink,
		cursor: hex("cyanFocal"),
		"selection-background": hex("selectionSurface"),
		// Black stays the darkest slot on either ground; bright black is the subdued gray. White is the reading ink and
		// bright white the stronger one; on a light ground the strongest ink is black's, so bright white takes the next.
		black: hex(mode === "dark" ? "surface" : "neutralStrong"),
		"light-black": hex("neutralSubdued"),
		white: hex("neutralReading"),
		"light-white": hex(mode === "dark" ? "neutralStrong" : "neutralFocal"),
	};
	for (const [hue, normal, bright] of ANSI_SLOTS) {
		colors[hue] = hex(normal);
		colors[`light-${hue}`] = hex(bright);
	}
	return colors;
}

/** Which host PanTerm runs on; `platform` defaults to this process's. */
export interface PantermConfigOptions {
	platform?: NodeJS.Platform;
}

type PantermKeyOs = "linux" | "win32" | "darwin";

/**
 * Window-owned key allowlist per OS (read by both config generation and the build-time TUI collision check in
 * `scripts/ci/check-hygiene.ts`). Every other default binding of PanTerm 0.5.32-7 is unbound via `ReceiveChar` so the
 * key reaches PanCode.
 */
export const PANTERM_KEY_ALLOWLIST = {
	copy: {
		action: "Copy",
		keys: { linux: ["ctrl+shift+c"], win32: ["ctrl+shift+c"], darwin: ["super+c"] },
	},
	paste: {
		action: "Paste",
		keys: { linux: ["ctrl+shift+v"], win32: ["ctrl+shift+v", "ctrl+v", "shift+insert"], darwin: ["super+v"] },
	},
	newTab: {
		action: "CreateTab",
		keys: { linux: ["ctrl+shift+t"], win32: ["ctrl+shift+t"], darwin: ["super+t"] },
	},
	closeTab: {
		action: "CloseTab",
		keys: { linux: ["ctrl+shift+w"], win32: ["ctrl+shift+w"], darwin: ["super+w"] },
	},
	nextTab: {
		action: "SelectNextTab",
		keys: {
			linux: ["ctrl+tab", "ctrl+shift+]"],
			win32: ["ctrl+tab", "ctrl+shift+]"],
			darwin: ["ctrl+tab", "super+shift+]"],
		},
	},
	previousTab: {
		action: "SelectPrevTab",
		keys: {
			linux: ["ctrl+shift+tab", "ctrl+shift+["],
			win32: ["ctrl+shift+tab", "ctrl+shift+["],
			darwin: ["ctrl+shift+tab", "super+shift+["],
		},
	},
	fontSizeUp: {
		action: "IncreaseFontSize",
		keys: { linux: ["ctrl+=", "ctrl++"], win32: ["ctrl+=", "ctrl++"], darwin: ["super+=", "super++"] },
	},
	fontSizeDown: {
		action: "DecreaseFontSize",
		keys: { linux: ["ctrl+-"], win32: ["ctrl+-"], darwin: ["super+-"] },
	},
	fontSizeReset: {
		action: "ResetFontSize",
		keys: { linux: ["ctrl+0"], win32: ["ctrl+0"], darwin: ["super+0"] },
	},
	fullscreen: {
		action: "ToggleFullscreen",
		keys: { linux: ["f11"], win32: ["f11"], darwin: ["ctrl+super+f"] },
	},
	// macOS Tab menu items synthesize Cmd+D and Cmd+Shift+D via dispatch_hook; keep bound so menu clicks work.
	splitRight: {
		action: "SplitRight",
		keys: { linux: [], win32: [], darwin: ["super+d"] },
	},
	splitDown: {
		action: "SplitDown",
		keys: { linux: [], win32: [], darwin: ["super+shift+d"] },
	},
	// macOS OS-owned AppKit menu exceptions (terminate:, hide:, hideOtherApplications: run in NSApplication before rioterm).
	macosOsExceptions: {
		action: null,
		keys: { linux: [], win32: [], darwin: ["super+q", "super+h", "super+alt+h"] },
	},
} as const satisfies Record<
	string,
	{ readonly action: string | null; readonly keys: Readonly<Record<PantermKeyOs, ReadonlyArray<string>>> }
>;

const COMMON_UNBOUND_DEFAULTS: ReadonlyArray<string> = [
	"shift+home",
	"shift+end",
	"shift+pageup",
	"shift+pagedown",
	"super+up",
	"super+down",
	"super+left",
	"super+right",
	"ctrl+shift+pageup",
	"ctrl+shift+pagedown",
	"alt+enter",
];

const OS_UNBOUND_DEFAULTS: Readonly<Record<PantermKeyOs, ReadonlyArray<string>>> = {
	linux: ["shift+insert"],
	win32: ["ctrl+backspace"],
	darwin: [
		"super+k",
		"super+a",
		"super+m",
		"super+1",
		"super+2",
		"super+3",
		"super+4",
		"super+5",
		"super+6",
		"super+7",
		"super+8",
		"super+9",
		"super+]",
		"super+[",
		"ctrl+super+up",
		"ctrl+super+down",
		"ctrl+super+left",
		"ctrl+super+right",
	],
};

function formatPantermBinding(keySpec: string, action: string): string {
	const lower = keySpec.toLowerCase();
	const prefix = /^(?:(?:ctrl|alt|shift|super)\+)+/u.exec(lower)?.[0] ?? "";
	const withValue = prefix ? prefix.slice(0, -1).replaceAll("ctrl", "control").replaceAll("+", " | ") : "none";
	return `  { key = "${lower.slice(prefix.length)}", with = "${withValue}", action = "${action}" },`;
}

function renderPantermBindingsSection(os: PantermKeyOs): string[] {
	const entries: string[] = [];
	for (const { action, keys } of Object.values(PANTERM_KEY_ALLOWLIST)) {
		if (action === null) continue;
		for (const key of keys[os]) entries.push(formatPantermBinding(key, action));
	}
	for (const key of COMMON_UNBOUND_DEFAULTS) entries.push(formatPantermBinding(key, "ReceiveChar"));
	for (const key of OS_UNBOUND_DEFAULTS[os]) entries.push(formatPantermBinding(key, "ReceiveChar"));
	return [
		"",
		"[bindings]",
		"# Window-owned shortcut allowlist; all other PanTerm defaults are unbound via ReceiveChar so keys reach PanCode.",
		"keys = [",
		...entries,
		"]",
	];
}

function pantermTargetOs(shell: PantermShell, platform: NodeJS.Platform | undefined): PantermKeyOs {
	if (shell.program === "wsl.exe") return "win32";
	const target = platform ?? process.platform;
	if (target === "win32" || target === "darwin") return target;
	return "linux";
}

/** The first PanTerm whose macOS build resolves `option-as-alt = "auto"` from the active keyboard layout (patch 0011). */
const OPTION_AS_ALT_AUTO_SINCE = "0.5.32-4";

/**
 * macOS writes the operator's `interface.optionAsAlt`, except that `auto` falls back to `both` unless the installed
 * PanTerm understands it. Every other host keeps `both`: it has no Option key, and WSL's PanTerm runs on Windows.
 */
function pantermOptionAsAlt(targetOs: PantermKeyOs): string {
	if (targetOs !== "darwin") return "both";
	const value = readUserOptionAsAlt().value;
	if (value !== "auto") return value;
	const version = /([^/\\]+)[/\\]bundle\.noindex[/\\]/u.exec(
		resolvePantermLocation({ platform: "darwin" })?.path ?? "",
	)?.[1];
	return version !== undefined && comparePantermVersionDesc(version, OPTION_AS_ALT_AUTO_SINCE) <= 0 ? "auto" : "both";
}

function renderPantermConfigToml(shell: PantermShell, targetOs: PantermKeyOs, optionAsAlt: string): string {
	const shellSection = stringifyTomlDocument({ shell: { program: shell.program, args: shell.args } }).trimEnd();
	return [
		"# Managed by PanCode (src/lib/panterm/config.ts); omitted keys such as target-fps inherit PanTerm defaults.",
		"# Default fallback theme generated from PanCode's dark palette in themes/pancode-dark.toml.",
		`theme = "${THEME_NAMES.dark}"`,
		"# PanCode owns session exit and clean shutdown; suppress the terminal quit prompt.",
		"confirm-before-quit = false",
		"# PanTerm launches PanCode, not an interactive shell; skip shell-integration hook extraction.",
		"shell-integration = false",
		"# PanCode renders its own fullscreen TUI and scroll state; hide terminal scrollbar chrome.",
		"enable-scroll-bar = false",
		"# Preset DEC mode 2027 grapheme clustering so multi-codepoint emoji and PanCode glyphs align on first paint.",
		"grapheme-clustering = true",
		"# Keep the mouse pointer out of the way while typing in the PanCode composer.",
		"hide-mouse-cursor-when-typing = true",
		"# Bounded terminal scrollback when running PanCode in standard (non-alt-screen) mode.",
		"scrollback-history-limit = 10000",
		"# PanCode manages its own outer TUI framing; zero margin removes extra border strips.",
		"margin = [0]",
		"# macOS Option as Alt: both sides, left only (right Option types text), or auto (left only where Option types ASCII).",
		`option-as-alt = "${optionAsAlt}"`,
		"# JetBrains Mono's 1.32em hhea metrics already give symmetric line spacing at 1.0.",
		"line-height = 1.0",
		"",
		"[title]",
		"# Display the active PanCode session title emitted via OSC 0/2, never the host wrapper.",
		'content = "{{ TITLE }}"',
		"# Initial and fallback window title before any OSC title sequence arrives.",
		'placeholder = "PanCode"',
		"",
		"# Dynamic PanCode launch target populated by PanCode for this host or WSL session.",
		shellSection,
		"",
		"[window]",
		"# Retain native title bar and borders for drag, resize, snap, and full mouse support.",
		'decorations = "Enabled"',
		"# Opaque surface skips alpha-capable adapter negotiation and preserves contrast-solved themes.",
		"opacity = 1.0",
		"# Interpret hex and ANSI colors in sRGB to match src/core/theme-token-hex.ts.",
		'colorspace = "srgb"',
		"",
		"# Keep the top tab strip visible even with a single PanCode session open so new-tab controls stay reachable.",
		"[navigation]",
		"hide-if-single = false",
		"# Enable PanTerm's GPU-rendered tab strip; each tab or split runs [shell].",
		'mode = "Tab"',
		"",
		"[renderer]",
		"# Event-driven rendering holds display refresh cadence without Game mode's extra frame latency.",
		'strategy = "Events"',
		"# Keep live agent and worker output updating while PanCode is visible beside another window.",
		"disable-unfocused-render = false",
		"# Stop GPU work when the window is minimized or completely occluded.",
		"disable-occluded-render = true",
		"",
		"[fonts]",
		"# Embedded JetBrainsMono Nerd Font Mono v3.4.0 covers PanCode glyphs and Nerd Fonts icons.",
		'family = "JetBrainsMono Nerd Font Mono"',
		"# 15 logical px lands on exact integer cell widths (9 px at 1x, 18 px at 2x) for JetBrains Mono.",
		"size = 15",
		"# Keep vertical smooth TrueType hinting enabled so horizontal stems and baselines stay crisp.",
		"hinting = true",
		"# Enable JetBrains Mono contextual programming ligatures (->, =>, !=, ===, <=, >=, ::).",
		'features = ["calt", "liga"]',
		"# Geometrically draw box-drawing, block, braille, and Powerline characters at exact cell boundaries.",
		"use-drawable-chars = true",
		"",
		"[cursor]",
		"# Match PanCode's composer block cursor shape.",
		'shape = "Block"',
		"# Avoid idle wakeup frames while reading output.",
		"blinking = false",
		"",
		"[adaptive-theme]",
		"# Follow the system appearance using PanCode's generated light and dark theme files.",
		`light = "${THEME_NAMES.light}"`,
		`dark = "${THEME_NAMES.dark}"`,
		...renderPantermBindingsSection(targetOs),
		"",
	].join("\n");
}

/** The files to write under PanTerm's config directory, by relative path. */
export function pantermConfigFiles(shell: PantermShell, options: PantermConfigOptions = {}): Record<string, string> {
	const targetOs = pantermTargetOs(shell, options.platform);
	return {
		"config.toml": renderPantermConfigToml(shell, targetOs, pantermOptionAsAlt(targetOs)),
		[join("themes", `${THEME_NAMES.dark}.toml`)]: stringifyTomlDocument({ colors: themeColors("dark") }),
		[join("themes", `${THEME_NAMES.light}.toml`)]: stringifyTomlDocument({ colors: themeColors("light") }),
	};
}

/** Write PanCode's PanTerm configuration into `dir`, replacing what an earlier PanCode wrote there; returns the paths. */
export function writePantermConfig(
	dir: string,
	shell: PantermShell,
	options: PantermConfigOptions & { skipUnchanged?: boolean } = {},
): string[] {
	return Object.entries(pantermConfigFiles(shell, options)).map(([relative, content]) => {
		const path = join(dir, relative);
		const next = Buffer.from(content);
		let unchanged = false;
		if (options.skipUnchanged) {
			try {
				const info = lstatSync(path);
				if (info.isFile() && !info.isSymbolicLink() && info.size === next.byteLength) {
					unchanged = readFileSync(path).equals(next);
				}
			} catch {
				/* Missing or unreadable file is replaced via safeResourceWrite. */
			}
		}
		if (!unchanged) safeResourceWrite(path, next, { mode: 0o644 });
		return path;
	});
}

/** The `--config-dir` of this home's PanTerm: PanCode writes its files there, and PanTerm keeps its window state there. */
export function pantermConfigDir(): string {
	return join(resolvePancodeDirs().state, "panterm");
}

function isExecutableCandidate(filePath: string, platform: NodeJS.Platform): boolean {
	const info = statOrNull(filePath);
	if (info === null || !info.isFile()) return false;
	return platform === "win32" ? info.size > 0 : (info.mode & 0o111) !== 0;
}

const PANTERM_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-(\d+))?$/u;
const DARWIN_BUNDLE_REL = join("bundle.noindex", "PanTerm.app", "Contents", "MacOS", "panterm");

function comparePantermVersionDesc(left: string, right: string): number {
	const a = PANTERM_VERSION_RE.exec(left);
	const b = PANTERM_VERSION_RE.exec(right);
	if (a && b) {
		const aParts = [Number(a[1]), Number(a[2]), Number(a[3]), a[4] ? Number(a[4]) : 0];
		const bParts = [Number(b[1]), Number(b[2]), Number(b[3]), b[4] ? Number(b[4]) : 0];
		for (let i = 0; i < 4; i++) {
			const diff = (bParts[i] ?? 0) - (aParts[i] ?? 0);
			if (diff !== 0) return diff;
		}
		return 0;
	}
	return right.localeCompare(left, undefined, { numeric: true });
}

function hasInstallReceipt(versionDir: string): boolean {
	try {
		const info = lstatSync(join(versionDir, "pancode-install.json"));
		return info.isFile() && !info.isSymbolicLink();
	} catch {
		/* Missing or unreadable receipt means the directory is incomplete. */
		return false;
	}
}

function findInProgramsDir(rootDir: string | undefined, platform: NodeJS.Platform): string | null {
	const root = rootDir?.trim();
	if (!root || (!isAbsolute(root) && !/^[A-Za-z]:[\\/]/u.test(root))) return null;
	const pantermDir = join(root, "panterm");
	if (platform === "darwin") {
		if (!isAbsolute(root)) return null;
		try {
			const versions = readdirSync(pantermDir)
				.filter((entry) => PANTERM_VERSION_RE.test(entry))
				.sort(comparePantermVersionDesc);
			for (const version of versions) {
				const versionDir = join(pantermDir, version);
				try {
					const dirInfo = lstatSync(versionDir);
					if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) continue;
				} catch {
					continue;
				}
				if (!hasInstallReceipt(versionDir)) continue;
				const candidate = join(versionDir, DARWIN_BUNDLE_REL);
				if (isExecutableCandidate(candidate, "darwin")) return candidate;
			}
		} catch {
			/* No versioned macOS bundle directory under this root. */
		}
		return null;
	}
	const binary = platform === "win32" ? "panterm.exe" : "panterm";
	try {
		const versions = readdirSync(pantermDir)
			.filter((entry) => entry.length > 0 && !entry.startsWith("."))
			.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
		for (const version of versions) {
			const candidate = join(pantermDir, version, binary);
			if (isExecutableCandidate(candidate, platform)) return candidate;
		}
	} catch {
		// No versioned panterm directory under the override root; fall through to direct candidates.
	}
	for (const candidate of [join(pantermDir, binary), join(root, binary)]) {
		if (isExecutableCandidate(candidate, platform)) return candidate;
	}
	return null;
}

type PantermLocationSource = "programs-dir" | "vendored" | "contract" | "path";

interface PantermLocation {
	path: string;
	source: PantermLocationSource;
}

function parseWindowsDrivePath(value: string): { drive: string; rest: string } | null {
	const match = /^([A-Za-z]):[\\/](.*)$/u.exec(value.trim());
	if (!match?.[1]) return null;
	const rest = (match[2] ?? "").replaceAll("/", "\\").replace(/\\+$/u, "");
	return { drive: match[1].toUpperCase(), rest };
}

/**
 * Resolve PanTerm together with where it was found; null when none is installed.
 *
 * Precedence on Windows:
 * 1. Explicit programs-dir override (`PANCODE_PROGRAMS_DIR`),
 * 2. Vendored copy under `<data>/tools/panterm/<version>/panterm.exe` (or `resolveProgramBinary("panterm").vendoredPath`),
 * 3. Install-location contract (`%LOCALAPPDATA%\PanCode\PanTerm\panterm.exe`),
 * 4. PATH fallback.
 *
 * On Linux, checks an explicit `PANCODE_PROGRAMS_DIR` override first, then the programs ladder
 * (`resolveProgramBinary("panterm")`) and `<data>/tools/panterm/<version>/panterm`.
 * On macOS, checks only `PANCODE_PROGRAMS_DIR/panterm/<version>/bundle.noindex/PanTerm.app/Contents/MacOS/panterm`
 * and `<data>/tools/panterm/<version>/bundle.noindex/PanTerm.app/Contents/MacOS/panterm` with a receipt, never PATH.
 */
export function resolvePantermLocation(options?: {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	localAppData?: string;
}): PantermLocation | null {
	const platform = options?.platform ?? process.platform;
	const env = options?.env ?? process.env;
	const fromOverride = findInProgramsDir(env[OPERATOR_PROGRAMS_ENV], platform);
	if (fromOverride !== null) return { path: fromOverride, source: "programs-dir" };
	const useProcessLadder = platform === process.platform && (options?.env === undefined || options.env === process.env);
	if (platform === "darwin") {
		const darwinToolsDir = env.PANCODE_DATA_DIR?.trim()
			? join(env.PANCODE_DATA_DIR.trim(), "tools")
			: env.PANCODE_HOME?.trim()
				? join(env.PANCODE_HOME.trim(), "data", "tools")
				: useProcessLadder
					? programsRoot()
					: env.HOME?.trim()
						? join(env.HOME.trim(), "Library", "Application Support", "pancode", "data", "tools")
						: undefined;
		const fromDataTools = findInProgramsDir(darwinToolsDir, "darwin");
		return fromDataTools === null ? null : { path: fromDataTools, source: "vendored" };
	}
	const dataToolsDir = env.PANCODE_DATA_DIR?.trim()
		? join(env.PANCODE_DATA_DIR.trim(), "tools")
		: useProcessLadder
			? programsRoot()
			: platform === "linux" && env.XDG_DATA_HOME?.trim()
				? join(env.XDG_DATA_HOME.trim(), "pancode", "tools")
				: platform === "linux" && env.HOME?.trim()
					? join(env.HOME.trim(), ".local", "share", "pancode", "tools")
					: undefined;
	if (platform === "win32") {
		const ladder = useProcessLadder ? resolveProgramBinary("panterm") : null;
		if (ladder?.vendoredPath) return { path: ladder.vendoredPath, source: "vendored" };
		const fromDataTools = findInProgramsDir(dataToolsDir, "win32");
		if (fromDataTools !== null) return { path: fromDataTools, source: "vendored" };
		const local = (options?.localAppData ?? env.LOCALAPPDATA)?.trim();
		if (local) {
			const contract = join(local, "PanCode", "PanTerm", "panterm.exe");
			if (isExecutableCandidate(contract, "win32")) return { path: contract, source: "contract" };
		}
		if (ladder?.binaryPath)
			return { path: ladder.binaryPath, source: ladder.source === "vendored" ? "vendored" : "path" };
		const onPath = findExecutableOnPath("panterm", { platform: "win32", env });
		return onPath === null ? null : { path: onPath, source: "path" };
	}
	if (useProcessLadder) {
		const ladder = resolveProgramBinary("panterm");
		if (ladder.binaryPath !== null) {
			return { path: ladder.binaryPath, source: ladder.source === "vendored" ? "vendored" : "path" };
		}
	}
	const onPath = findExecutableOnPath("panterm", { platform, env });
	if (onPath !== null) return { path: onPath, source: "path" };
	const fromDataTools = findInProgramsDir(dataToolsDir, platform);
	return fromDataTools === null ? null : { path: fromDataTools, source: "vendored" };
}

/** The PanTerm executable PanCode's desktop entry starts; null when none is installed. */
export function findPanterm(options?: {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	localAppData?: string;
}): string | null {
	return resolvePantermLocation(options)?.path ?? null;
}

/**
 * Under WSL, resolve Windows PanTerm together with where it was found (`contract` at
 * `%LOCALAPPDATA%\PanCode\PanTerm\panterm.exe` via WSL's drive mount before Windows `PATH`).
 */
export function resolveWindowsPantermLocation(
	env: NodeJS.ProcessEnv = process.env,
	localAppData?: string,
	mountRoot = "/mnt",
): PantermLocation | null {
	const root = mountRoot.replace(/\/+$/u, "");
	const local = (localAppData ?? env.LOCALAPPDATA)?.trim();
	if (local) {
		const parsed = parseWindowsDrivePath(local);
		if (parsed !== null) {
			const rel =
				parsed.rest.length > 0 ? `${parsed.rest}\\PanCode\\PanTerm\\panterm.exe` : "PanCode\\PanTerm\\panterm.exe";
			const wslPath = `${root}/${parsed.drive.toLowerCase()}/${rel.replaceAll("\\", "/")}`;
			if (isExecutableCandidate(wslPath, "win32")) return { path: `${parsed.drive}:\\${rel}`, source: "contract" };
		}
	}
	const found = findExecutableOnPath("panterm.exe", { platform: "linux", env });
	if (found === null || !found.startsWith(`${root}/`)) return null;
	const mounted = /^([a-zA-Z])\/(.+)$/u.exec(found.slice(root.length + 1));
	return mounted?.[1] && mounted[2]
		? { path: `${mounted[1].toUpperCase()}:\\${mounted[2].replaceAll("/", "\\")}`, source: "path" }
		: null;
}

/**
 * Under WSL, the Windows PanTerm as a Windows path: checks the install-location contract
 * (`%LOCALAPPDATA%\PanCode\PanTerm\panterm.exe`) first via WSL's drive mount, then falls back to `panterm.exe` on the
 * Windows PATH that WSL appends to its own. Null when none is installed or it lies outside a drive WSL mounts.
 */
export function findWindowsPanterm(
	env: NodeJS.ProcessEnv = process.env,
	localAppData?: string,
	mountRoot = "/mnt",
): string | null {
	return resolveWindowsPantermLocation(env, localAppData, mountRoot)?.path ?? null;
}

/**
 * Derive a WSL drive mount root (e.g. `/mnt` or a custom `/etc/wsl.conf` automount root) from a paired Windows path
 * (`C:\Users\...`) and its local WSL path (`<mountRoot>/c/Users/...`). Falls back to `/mnt` when the paths do not match.
 */
export function deriveWslMountRoot(appDirectory: unknown, appLocalDirectory: unknown): string {
	if (typeof appDirectory !== "string" || typeof appLocalDirectory !== "string") return "/mnt";
	const parsed = parseWindowsDrivePath(appDirectory);
	if (parsed === null) return "/mnt";
	const tail = `/${parsed.drive.toLowerCase()}/${parsed.rest.replaceAll("\\", "/")}`;
	if (appLocalDirectory.endsWith(tail)) {
		return appLocalDirectory.slice(0, appLocalDirectory.length - tail.length) || "/";
	}
	return "/mnt";
}
