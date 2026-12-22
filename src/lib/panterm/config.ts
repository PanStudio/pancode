// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Single source of PanCode's configuration for PanTerm, materialized by `pantermConfigFiles` into the `--config-dir`
 * passed to PanTerm on Linux, macOS, and Windows.
 *
 * `config.toml` carries every PanCode-owned brand setting (behavior, `[title]`, `[window]`, `[panel]`, `[navigation]`,
 * `[renderer]`, `[fonts]`, `[cursor]`, `[adaptive-theme]`, and `[bindings]`) alongside the dynamic `[shell]` that
 * starts PanCode.
 * Omitted keys intentionally inherit PanTerm binary defaults (notably `target-fps` left unset and first-launch
 * maximized window geometry persisted in `<config-dir>/window-state.toml`). Color palettes come exclusively from the
 * generated `themes/pancode-dark.toml` and `themes/pancode-light.toml` files built from `src/core/theme-token-hex.ts`.
 */

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	type ContrastMode,
	type PantermAppearanceOptions,
	type ResolvedPantermAppearance,
	resolveAppearanceOptions,
} from "../../core/appearance-settings.js";
import { readUserOptionAsAlt } from "../../core/option-as-alt.js";
import { readPantermVersion } from "../../core/package-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { LAUNCHER_WINDOW_ENV } from "../../core/terminal-host.js";
import {
	BUILTIN_THEMES,
	effectiveContrastMode,
	projectThemePalette,
	resolveBuiltinTheme,
	type ThemeSpec,
} from "../../core/theme-catalog.js";
import { contrastFloors, mixRgb, solveContrast } from "../../core/theme-contrast.js";
import { hexRgb } from "../../core/theme-sgr.js";
import {
	type Hex,
	type PaletteColor,
	type Rgb,
	relativeLuminance,
	type ThemeBackground,
} from "../../core/theme-token-hex.js";
import { stringifyTomlDocument } from "../../core/toml.js";
import { resolvePancodeDirs, xdgBaseDir } from "../../core/xdg.js";
import { programsRoot, statOrNull } from "../programs/paths.js";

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

/**
 * PanTerm #86 status strip fills: Waiting (`warning`), Done (`orangeFocal`), and Failed (`error`) composite over
 * `colors.background` in sRGB at 0.24 alpha for the active tab and 0.16 alpha for inactive tabs; Working has no
 * status fill or ring.
 */
const STATUS_SLOT_COLORS: ReadonlyArray<PaletteColor> = ["warning", "orangeFocal", "error"];
const STATUS_FILL_ACTIVE_ALPHA = 0.24;
const STATUS_FILL_INACTIVE_ALPHA = 0.16;

function rgbHex([r, g, b]: Rgb): Hex {
	const byte = (value: number): string =>
		Math.max(0, Math.min(255, Math.round(value)))
			.toString(16)
			.padStart(2, "0");
	return `#${byte(r)}${byte(g)}${byte(b)}`;
}

function themeColors(spec: ThemeSpec, contrast: ContrastMode = "normal"): Record<string, string> {
	const effective = effectiveContrastMode(spec, contrast);
	const bgRgb = hexRgb(spec.ground.paper);
	const isDefaultBrandNormal =
		effective === "normal" && (spec.id === "pancode-dark" || spec.id === "pancode-light") && spec.overrides === undefined;
	const projected = projectThemePalette(spec, contrast, isDefaultBrandNormal ? null : bgRgb);
	const hex = (color: PaletteColor): string => rgbHex(projected[color].rgb);
	const bgLum = relativeLuminance(bgRgb);
	const inactiveGrounds = [
		bgLum,
		...STATUS_SLOT_COLORS.map((slot) =>
			relativeLuminance(mixRgb(bgRgb, projected[slot].rgb, STATUS_FILL_INACTIVE_ALPHA)),
		),
	];
	const activeGrounds = [
		bgLum,
		...STATUS_SLOT_COLORS.map((slot) => relativeLuminance(mixRgb(bgRgb, projected[slot].rgb, STATUS_FILL_ACTIVE_ALPHA))),
	];
	const textLevel = contrastFloors(effective).text;
	const tabs = rgbHex(solveContrast(projected.neutralReading.rgb, inactiveGrounds, textLevel).rgb);
	const tabsActive = rgbHex(solveContrast(projected.neutralStrong.rgb, activeGrounds, textLevel).rgb);
	const colors: Record<string, string> = {
		background: spec.ground.paper,
		foreground: spec.ground.ink,
		cursor: hex("cyanFocal"),
		"selection-background": hex("selectionSurface"),
		// Tab titles (#67, #86). Unset, the window falls back to its own #424040, 1.65:1 on the dark strip. Solved in
		// sRGB over the strip ground and every status tab fill (alpha 0.16 inactive, 0.24 active).
		tabs,
		"tabs-active": tabsActive,
		// Black stays the darkest slot on either ground; bright black is the subdued gray. White is the reading ink and
		// bright white the stronger one; on a light ground the strongest ink is black's, so bright white takes the next.
		black: hex(spec.mode === "dark" ? "surface" : "neutralStrong"),
		"light-black": hex("neutralSubdued"),
		white: hex("neutralReading"),
		"light-white": hex(spec.mode === "dark" ? "neutralStrong" : "neutralFocal"),
	};
	for (const [hue, normal, bright] of ANSI_SLOTS) {
		colors[hue] = hex(normal);
		colors[`light-${hue}`] = hex(bright);
	}
	return colors;
}

export type { PantermAppearanceOptions };

/** Which host PanTerm runs on; `platform` defaults to this process's. */
export interface PantermConfigOptions {
	platform?: NodeJS.Platform;
	readonly appearance?: PantermAppearanceOptions;
}

function tomlField(key: string, value: string | number): string {
	return stringifyTomlDocument({ [key]: value }).trimEnd();
}

type PantermKeyOs = "linux" | "win32" | "darwin";

/**
 * Window-owned key allowlist per OS (read by both config generation and the build-time TUI collision check in
 * `scripts/ci/check-hygiene.ts`). Every other default binding of PanTerm is unbound via `ReceiveChar` so the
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
	toggleSidebar: {
		action: "ToggleSidebar",
		keys: { linux: ["ctrl+shift+b"], win32: ["ctrl+shift+b"], darwin: ["ctrl+shift+b"] },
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
		// Rio matches shifted keys by their unmodified character. On a US keyboard "+" is Shift+=.
		keys: {
			linux: ["ctrl+=", "ctrl++", "ctrl+shift+="],
			win32: ["ctrl+=", "ctrl++", "ctrl+shift+="],
			darwin: ["super+=", "super++", "super+shift+="],
		},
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
} as const satisfies Record<
	string,
	{ readonly action: string; readonly keys: Readonly<Record<PantermKeyOs, ReadonlyArray<string>>> }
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
		"super+d",
		"super+shift+d",
		"super+q",
		"super+h",
		"super+alt+h",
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

function renderPantermConfigToml(
	shell: PantermShell,
	targetOs: PantermKeyOs,
	appearance: ResolvedPantermAppearance,
): string {
	const optionAsAlt = targetOs === "darwin" ? readUserOptionAsAlt().value : "both";
	const shellSection = stringifyTomlDocument({ shell: { program: shell.program, args: shell.args } }).trimEnd();
	const defaultTheme = appearance.theme === "auto" ? THEME_NAMES.dark : appearance.theme;
	const lightTheme = appearance.theme === "auto" ? THEME_NAMES.light : appearance.theme;
	const darkTheme = appearance.theme === "auto" ? THEME_NAMES.dark : appearance.theme;
	return [
		"# Managed by PanCode (src/lib/panterm/config.ts); omitted keys such as target-fps inherit PanTerm defaults.",
		"# Default fallback theme generated from PanCode's dark palette in themes/pancode-dark.toml.",
		tomlField("theme", defaultTheme),
		...(appearance.contrast === "high" ? ["# contrast = high"] : []),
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
		"[panel]",
		"# Tab creation reapplies panel margins. Keep the outer grid flush and the 4px gaps between splits.",
		"margin = [0]",
		"row-gap = 4",
		"column-gap = 4",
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
		tomlField("family", appearance.fontFamily),
		"# 15 logical px lands on exact integer cell widths (9 px at 1x, 18 px at 2x) for JetBrains Mono.",
		tomlField("size", appearance.fontSize),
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
		tomlField("light", lightTheme),
		tomlField("dark", darkTheme),
		...renderPantermBindingsSection(targetOs),
		"",
	].join("\n");
}

/** The files to write under PanTerm's config directory, by relative path. */
export function pantermConfigFiles(shell: PantermShell, options: PantermConfigOptions = {}): Record<string, string> {
	const targetOs = pantermTargetOs(shell, options.platform);
	const appearance = resolveAppearanceOptions(options.appearance);
	const files: Record<string, string> = {};
	// Publish theme files before config.toml so a live reload never sees config.toml referencing an unwritten theme file.
	if (appearance.theme === "auto") {
		files[join("themes", `${THEME_NAMES.dark}.toml`)] = stringifyTomlDocument({
			colors: themeColors(resolveBuiltinTheme("auto", "dark"), appearance.contrast),
		});
		files[join("themes", `${THEME_NAMES.light}.toml`)] = stringifyTomlDocument({
			colors: themeColors(resolveBuiltinTheme("auto", "light"), appearance.contrast),
		});
	} else {
		files[join("themes", `${appearance.theme}.toml`)] = stringifyTomlDocument({
			colors: themeColors(BUILTIN_THEMES[appearance.theme], appearance.contrast),
		});
	}
	files["config.toml"] = renderPantermConfigToml(shell, targetOs, appearance);
	return files;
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

function findMacBundle(versionDir: string): string | null {
	try {
		const dirInfo = lstatSync(versionDir);
		if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return null;
		const receiptInfo = lstatSync(join(versionDir, "pancode-install.json"));
		if (!receiptInfo.isFile() || receiptInfo.isSymbolicLink()) return null;
	} catch {
		return null;
	}
	const candidate = join(versionDir, "bundle.noindex", "PanTerm.app", "Contents", "MacOS", "panterm");
	return isExecutableCandidate(candidate, "darwin") ? candidate : null;
}

/** The newest installed Mac window: only x.y.0 releases build one, so other releases ship an earlier version. */
function newestMacBundle(dir: string): string | null {
	let versions: string[];
	try {
		versions = readdirSync(dir);
	} catch {
		return null;
	}
	versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
	for (const version of versions) {
		const found = findMacBundle(join(dir, version));
		if (found !== null) return found;
	}
	return null;
}

function findInProgramsDir(rootDir: string | undefined, platform: NodeJS.Platform): string | null {
	const root = rootDir?.trim();
	if (!root || (!isAbsolute(root) && !/^[A-Za-z]:[\\/]/u.test(root))) return null;
	const versionDir = join(root, "panterm", readPantermVersion());
	if (platform === "darwin") {
		if (!isAbsolute(root)) return null;
		return findMacBundle(versionDir) ?? newestMacBundle(join(root, "panterm"));
	}
	const candidate = join(versionDir, platform === "win32" ? "panterm.exe" : "panterm");
	return isExecutableCandidate(candidate, platform) ? candidate : null;
}

function hasMatchingPantermReceipt(dir: string): boolean {
	try {
		const receiptPath = join(dir, "pancode-install.json");
		const info = lstatSync(receiptPath);
		if (!info.isFile() || info.isSymbolicLink() || info.size > 65_536) return false;
		const parsed = JSON.parse(readFileSync(receiptPath, "utf8")) as {
			owner?: unknown;
			id?: unknown;
			version?: unknown;
		};
		return parsed.owner === "pancode" && parsed.id === "panterm" && parsed.version === readPantermVersion();
	} catch {
		return false;
	}
}

interface PantermLocation {
	path: string;
	source: "programs-dir" | "vendored" | "contract";
}

function parseWindowsDrivePath(value: string): { drive: string; rest: string } | null {
	const match = /^([A-Za-z]):[\\/](.*)$/u.exec(value.trim());
	if (!match?.[1]) return null;
	const rest = (match[2] ?? "").replaceAll("/", "\\").replace(/\\+$/u, "");
	return { drive: match[1].toUpperCase(), rest };
}

function dataToolsDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
	if (platform === process.platform && env === process.env) return programsRoot();
	const data = env.PANCODE_DATA_DIR?.trim();
	if (data) return join(data, "tools");
	const root = env.PANCODE_HOME?.trim();
	if (root) return join(root, "data", "tools");
	const home = env.HOME?.trim();
	if (platform === "darwin")
		return home ? join(home, "Library", "Application Support", "pancode", "data", "tools") : undefined;
	if (platform === "win32") {
		const roaming = env.APPDATA?.trim();
		return roaming ? join(roaming, "pancode", "data", "tools") : undefined;
	}
	const base = xdgBaseDir(env.XDG_DATA_HOME, home ? join(home, ".local", "share") : "");
	return base ? join(base, "pancode", "tools") : undefined;
}

/**
 * Resolve this build's exact shipped PanTerm version together with where it was found; null when absent.
 * Never falls back to PATH.
 *
 * Precedence on Windows:
 * 1. Explicit programs-dir override (`PANCODE_PROGRAMS_DIR/panterm/<version>/panterm.exe`),
 * 2. Vendored copy under `<data>/tools/panterm/<version>/panterm.exe`,
 * 3. Install-location contract (`%LOCALAPPDATA%\PanCode\PanTerm\panterm.exe`) with a matching `pancode-install.json`.
 *
 * On Linux, checks `PANCODE_PROGRAMS_DIR` and `<data>/tools/panterm/<version>/panterm`.
 * On macOS, checks `PANCODE_PROGRAMS_DIR` and `<data>/tools/panterm/<version>/bundle.noindex/PanTerm.app/...` with a receipt,
 * then the newest other version there.
 */
export function resolvePantermLocation(options?: {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	localAppData?: string;
}): PantermLocation | null {
	const platform = options?.platform ?? process.platform;
	const env = options?.env ?? process.env;
	const fromOverride = findInProgramsDir(env.PANCODE_PROGRAMS_DIR, platform);
	if (fromOverride !== null) return { path: fromOverride, source: "programs-dir" };
	const fromDataTools = findInProgramsDir(dataToolsDir(platform, env), platform);
	if (fromDataTools !== null) return { path: fromDataTools, source: "vendored" };
	if (platform === "win32") {
		const local = (options?.localAppData ?? env.LOCALAPPDATA)?.trim();
		if (local) {
			const contractDir = join(local, "PanCode", "PanTerm");
			const contract = join(contractDir, "panterm.exe");
			if (isExecutableCandidate(contract, "win32") && hasMatchingPantermReceipt(contractDir)) {
				return { path: contract, source: "contract" };
			}
		}
	}
	return null;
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
 * Under WSL, resolve Windows PanTerm at `%LOCALAPPDATA%\PanCode\PanTerm\panterm.exe` via WSL's drive mount,
 * accepting it only when its `pancode-install.json` receipt names this build's shipped window version. Never checks PATH.
 */
export function resolveWindowsPantermLocation(
	env: NodeJS.ProcessEnv = process.env,
	localAppData?: string,
	mountRoot = "/mnt",
): (PantermLocation & { localPath: string }) | null {
	const root = mountRoot.replace(/\/+$/u, "");
	const local = (localAppData ?? env.LOCALAPPDATA)?.trim();
	if (!local) return null;
	const parsed = parseWindowsDrivePath(local);
	if (parsed === null) return null;
	const relDir = parsed.rest.length > 0 ? `${parsed.rest}\\PanCode\\PanTerm` : "PanCode\\PanTerm";
	const wslDir = `${root}/${parsed.drive.toLowerCase()}/${relDir.replaceAll("\\", "/")}`;
	const wslPath = `${wslDir}/panterm.exe`;
	if (!isExecutableCandidate(wslPath, "win32") || !hasMatchingPantermReceipt(wslDir)) return null;
	return { path: `${parsed.drive}:\\${relDir}\\panterm.exe`, localPath: wslPath, source: "contract" };
}

/**
 * Under WSL, the Windows PanTerm as a Windows path from `%LOCALAPPDATA%\PanCode\PanTerm\panterm.exe` when its install
 * receipt matches this build's shipped window version. Null when missing, unreceipted, or mismatched.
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
