// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Nonempty NO_COLOR or a terminal declaring no capabilities disables color. */
export function colorDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return (env.NO_COLOR?.length ?? 0) > 0 || env.TERM === "dumb" || env.TERM === "unknown";
}

/** How many colors PanCode may paint with. `none` keeps bold, dim, underline and inverse only. */
export type ColorDepth = "truecolor" | "256" | "16" | "none";

const SIXTEEN_COLOR_TERMS = new Set(["linux", "ansi", "xterm-color", "cons25"]);

/** The color capability the terminal declares, detected the same way for every surface; `none` wins over every hint. */
export function colorDepth(env: NodeJS.ProcessEnv = process.env): ColorDepth {
	if (colorDisabled(env)) return "none";
	const colorTerm = (env.COLORTERM ?? "").toLowerCase();
	const term = (env.TERM ?? "").toLowerCase();
	// GNU screen drops 24-bit color unless its own `truecolor` option is on, which an inherited COLORTERM cannot
	// tell, so under screen only a `-direct` TERM counts (the rule pi-tui 1.11.0 applies). tmux often sets a screen
	// TERM and does pass truecolor through, so its hint stands.
	if (term.startsWith("screen") && !env.TMUX) {
		if (term.endsWith("-direct")) return "truecolor";
	} else if ([colorTerm, term].some((value) => value.includes("truecolor") || value.includes("24bit"))) {
		return "truecolor";
	}
	if (SIXTEEN_COLOR_TERMS.has(term) || term.endsWith("-16color") || term.startsWith("vt")) return "16";
	return "256";
}

/** Only the bare portable locales imply ASCII. C.UTF-8 still supports Unicode. */
export function asciiOnly(env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.PANCODE_ASCII === "1" || env.TERM === "dumb" || env.TERM === "unknown") return true;
	const locale = env.LC_ALL || env.LC_CTYPE || env.LANG;
	return locale === "C" || locale === "POSIX";
}

/** Screen-reader mode disables animations, rich welcome art, and glyph meters. */
export function screenReaderMode(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PANCODE_SCREEN_READER === "1";
}

/** Shared by every terminal animation; static labels still convey active work. */
export function motionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PANCODE_REDUCE_MOTION !== "1" && !screenReaderMode(env) && !asciiOnly(env) && !colorDisabled(env);
}

/** Font coverage cannot be inferred from TERM, SSH, or color support. */
export function nerdFontEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PANCODE_NERD_FONT === "1" && !screenReaderMode(env) && !asciiOnly(env);
}
