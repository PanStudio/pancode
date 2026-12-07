// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The configuration PanCode owns for PanTerm, written into the directory PanTerm is started with (`--config-dir`).
 *
 * PanTerm compiles its own defaults in; the files here carry only what PanCode decides (contract agreed with the
 * PanTerm lane, 2026-12-06): the `[shell]` that runs PanCode, and PanCode's light and dark themes (the brand ground and
 * ink, the palette's ANSI 16) that PanTerm switches between with the system appearance (`[adaptive-theme]`, resolved
 * as `themes/<name>.toml`). Window geometry and fonts are PanTerm's.
 */

import { join } from "node:path";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import {
	BRAND_GROUND,
	type PaletteColor,
	paletteProjection,
	type ThemeBackground,
} from "../../core/theme-token-hex.js";
import { stringifyTomlDocument } from "../../core/toml.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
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
const PANTERM_CHILD_ENV = ["TERM_PROGRAM=PanTerm", "COLORTERM=truecolor"] as const;

export function pantermShell(target: PantermLaunchTarget): PantermShell {
	const [program, ...args] = target.command;
	if (program === undefined) throw new Error("PanTerm needs a PanCode command to run.");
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

/** The files to write under PanTerm's config directory, by relative path. */
export function pantermConfigFiles(shell: PantermShell): Record<string, string> {
	return {
		"config.toml": stringifyTomlDocument({
			theme: THEME_NAMES.dark,
			shell: { program: shell.program, args: shell.args },
			"adaptive-theme": { light: THEME_NAMES.light, dark: THEME_NAMES.dark },
		}),
		[join("themes", `${THEME_NAMES.dark}.toml`)]: stringifyTomlDocument({ colors: themeColors("dark") }),
		[join("themes", `${THEME_NAMES.light}.toml`)]: stringifyTomlDocument({ colors: themeColors("light") }),
	};
}

/** Write PanCode's PanTerm configuration into `dir`, replacing what an earlier PanCode wrote there; returns the paths. */
export function writePantermConfig(dir: string, shell: PantermShell): string[] {
	return Object.entries(pantermConfigFiles(shell)).map(([relative, content]) => {
		const path = join(dir, relative);
		safeResourceWrite(path, content, { mode: 0o644 });
		return path;
	});
}

/** The `--config-dir` of this home's PanTerm: PanCode writes its files there, and PanTerm keeps its window state there. */
export function pantermConfigDir(): string {
	return join(resolvePancodeDirs().state, "panterm");
}

/** The PanTerm executable PanCode's desktop entry starts, through the programs ladder; null when none is installed. */
export function findPanterm(): string | null {
	return resolveProgramBinary("panterm").binaryPath;
}

/**
 * Under WSL, the Windows PanTerm on the Windows PATH that WSL appends to its own, as a Windows path; null when there is
 * none or it lies outside a drive WSL mounts under /mnt.
 */
export function findWindowsPanterm(env: NodeJS.ProcessEnv = process.env): string | null {
	const found = findExecutableOnPath("panterm.exe", { platform: "linux", env });
	const mounted = found === null ? null : /^\/mnt\/([a-z])\/(.+)$/u.exec(found);
	return mounted?.[1] && mounted[2] ? `${mounted[1].toUpperCase()}:\\${mounted[2].replaceAll("/", "\\")}` : null;
}
