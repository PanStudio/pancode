// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure terminal key-host detection and layout/Option input aliasing.
 *
 * Identifies the outer terminal emulator and any enclosing multiplexers from
 * environment signals, derives leader keys, menu-routed Alt letters, CSI-u
 * capability and setting hints, and rewrites Greek-layout and macOS Option
 * key sequences into their Latin equivalents.
 */

import { detectEditorTerminal } from "./editor-terminal.js";
import { terminalHost } from "./terminal-host.js";

export type TerminalKeyLayerId =
	| "panterm"
	| "vscode"
	| "jetbrains"
	| "zed"
	| "windows-terminal"
	| "conhost"
	| "apple-terminal"
	| "iterm2"
	| "ghostty"
	| "kitty"
	| "wezterm"
	| "alacritty"
	| "gnome-terminal"
	| "vte"
	| "konsole"
	| "warp"
	| "tmux"
	| "screen"
	| "zellij"
	| "panes";

export type TerminalLeaderKey = "ctrl+g" | "ctrl+\\";

export interface TerminalKeyLayer {
	readonly id: TerminalKeyLayerId;
	readonly name: string;
	readonly signal: string;
}

export interface TerminalKeyHost {
	/** Terminal emulator first, followed by enclosing multiplexers. */
	readonly layers: ReadonlyArray<TerminalKeyLayer>;
	readonly name: string;
	/** macOS host whose Option key composes characters by default. */
	readonly optionTypesText: boolean;
	readonly leaderKeys: ReadonlyArray<TerminalLeaderKey>;
	/** Alt letters whose hint spells the leader route instead of Alt+<letter>. */
	readonly menuLetters: ReadonlySet<string>;
	readonly supportsCsiU: boolean;
	/** One-line setting hint across colliding layers, or null when none applies. */
	readonly hint: string | null;
}

type TerminalEmulatorId = Exclude<TerminalKeyLayerId, "tmux" | "screen" | "zellij" | "panes">;

const ALL_ALT_LETTERS: ReadonlyArray<string> = "abcdefghijklmnopqrstuvwxyz".split("");
const DEFAULT_LEADER_KEYS: ReadonlyArray<TerminalLeaderKey> = ["ctrl+g"];
const ALT_LEADER_KEYS: ReadonlyArray<TerminalLeaderKey> = ["ctrl+\\", "ctrl+g"];

interface LayerSpec {
	readonly layer: TerminalKeyLayer;
	readonly takesCtrlG?: boolean;
	readonly optionTypesText?: boolean;
	readonly menuLetters?: ReadonlyArray<string>;
	/** Tri-state so multiplexers that preserve outer CSI-u leave it untouched. */
	readonly supportsCsiU?: boolean;
	readonly hint?: string;
}

interface TerminalProfile {
	readonly name: string;
	readonly csiU?: boolean;
	readonly takesCtrlG?: boolean;
	readonly macHint?: string;
	readonly otherMenu?: ReadonlyArray<string>;
	readonly otherHint?: string;
}

function envVal(env: Readonly<Record<string, string | undefined>>, key: string): string {
	return env[key]?.trim() ?? "";
}

function hasEnv(env: Readonly<Record<string, string | undefined>>, key: string): boolean {
	return envVal(env, key).length > 0;
}

const TERMINAL_PROFILES: Readonly<Record<TerminalEmulatorId, TerminalProfile>> = {
	// PanTerm answers the Kitty keyboard protocol (`?0u`, then `?9u` after a push, at the fork gate) and its generated
	// config sets Option as Alt on macOS, so no hint applies.
	panterm: { name: "PanCode window", csiU: true },
	vscode: {
		name: "VS Code",
		takesCtrlG: true,
		macHint: '"terminal.integrated.macOptionIsMeta": true',
		otherHint: "Ctrl+\\ opens the menu",
	},
	jetbrains: {
		name: "JetBrains",
		macHint: "Settings › Tools › Terminal › Use Option as Meta key",
		otherMenu: ["e", "u", "w", "g"],
		otherHint: "Settings › Tools › Terminal › Override IDE shortcuts",
	},
	zed: { name: "Zed", csiU: true, macHint: '"terminal": { "option_as_meta": true }' },
	"windows-terminal": { name: "Windows Terminal" },
	conhost: { name: "conhost / PowerShell" },
	"apple-terminal": {
		name: "Terminal.app",
		macHint: "Settings › Profiles › Keyboard › Use Option as Meta key",
	},
	iterm2: {
		name: "iTerm2",
		csiU: true,
		macHint: "Settings › Profiles › Keys › General › Left Option key: Esc+",
	},
	ghostty: { name: "Ghostty", csiU: true, macHint: "macos-option-as-alt = true" },
	kitty: { name: "kitty", csiU: true, macHint: "macos_option_as_alt yes in kitty.conf" },
	wezterm: { name: "WezTerm", csiU: true },
	alacritty: { name: "Alacritty", csiU: true, macHint: '[window] option_as_alt = "Both"' },
	warp: { name: "Warp", csiU: true, macHint: "Settings › Features › Keys › Left Option key is Meta" },
	konsole: { name: "Konsole", otherMenu: ["e", "s"], otherHint: "hide the menu bar (Ctrl+Shift+M)" },
	"gnome-terminal": {
		name: "GNOME Terminal",
		otherHint: "Preferences › General: turn off Enable mnemonics and the menu accelerator key",
	},
	vte: { name: "VTE" },
};

const EXPLICIT_TERM_PROGRAMS: Readonly<Record<string, readonly [TerminalEmulatorId, string]>> = {
	apple_terminal: ["apple-terminal", "TERM_PROGRAM=Apple_Terminal"],
	"iterm.app": ["iterm2", "TERM_PROGRAM=iTerm.app"],
	ghostty: ["ghostty", "TERM_PROGRAM=ghostty"],
	wezterm: ["wezterm", "TERM_PROGRAM=WezTerm"],
	warpterminal: ["warp", "TERM_PROGRAM=WarpTerminal"],
};

function matchTerminal(
	env: Readonly<Record<string, string | undefined>>,
	platform: NodeJS.Platform,
): readonly [TerminalEmulatorId, string] | null {
	const panterm = terminalHost(env).panterm;
	if (panterm !== null) return ["panterm", panterm];
	const editor = detectEditorTerminal(env);
	if (editor !== null) return [editor.id, editor.signal];

	const termProgram = envVal(env, "TERM_PROGRAM");
	// Explicit TERM_PROGRAM matches take priority over inherited outer-terminal env vars.
	const explicit = EXPLICIT_TERM_PROGRAMS[termProgram.toLowerCase()];
	if (explicit !== undefined) return explicit;

	// Inherited signals recover the outer terminal when tmux >= 3.2 or herdr overwrites TERM_PROGRAM.
	if (hasEnv(env, "VSCODE_INJECTION")) return ["vscode", "VSCODE_INJECTION"];
	if (hasEnv(env, "VSCODE_IPC_HOOK_CLI")) return ["vscode", "VSCODE_IPC_HOOK_CLI"];
	if (hasEnv(env, "WT_SESSION")) return ["windows-terminal", "WT_SESSION"];
	if (hasEnv(env, "WT_PROFILE_ID")) return ["windows-terminal", "WT_PROFILE_ID"];
	const bundle = envVal(env, "__CFBundleIdentifier").toLowerCase();
	if (bundle === "com.apple.terminal") return ["apple-terminal", "__CFBundleIdentifier=com.apple.Terminal"];
	if (bundle === "com.googlecode.iterm2") return ["iterm2", "__CFBundleIdentifier=com.googlecode.iterm2"];
	if (envVal(env, "LC_TERMINAL").toLowerCase() === "iterm2") return ["iterm2", "LC_TERMINAL=iTerm2"];
	const term = envVal(env, "TERM");
	const termLower = term.toLowerCase();
	if (hasEnv(env, "GHOSTTY_RESOURCES_DIR")) return ["ghostty", "GHOSTTY_RESOURCES_DIR"];
	if (termLower === "xterm-ghostty") return ["ghostty", `TERM=${term}`];
	if (hasEnv(env, "KITTY_WINDOW_ID")) return ["kitty", "KITTY_WINDOW_ID"];
	if (termLower.includes("kitty")) return ["kitty", `TERM=${term}`];
	if (hasEnv(env, "ALACRITTY_WINDOW_ID")) return ["alacritty", "ALACRITTY_WINDOW_ID"];
	if (termLower === "alacritty" || termLower.startsWith("alacritty-")) return ["alacritty", `TERM=${term}`];
	if (hasEnv(env, "KONSOLE_VERSION")) return ["konsole", "KONSOLE_VERSION"];
	if (hasEnv(env, "GNOME_TERMINAL_SCREEN")) return ["gnome-terminal", "GNOME_TERMINAL_SCREEN"];
	if (hasEnv(env, "VTE_VERSION")) return ["vte", "VTE_VERSION"];
	if (platform === "win32" && termProgram.length === 0) return ["conhost", "platform=win32"];
	return null;
}

function detectTerminalLayer(
	env: Readonly<Record<string, string | undefined>>,
	platform: NodeJS.Platform,
	isMac: boolean,
): LayerSpec | null {
	const matched = matchTerminal(env, platform);
	if (matched === null) return null;
	const [id, signal] = matched;
	const profile = TERMINAL_PROFILES[id];
	const macOpt = profile.macHint !== undefined && isMac;
	return {
		layer: { id, name: profile.name, signal },
		supportsCsiU: profile.csiU === true,
		...(profile.takesCtrlG ? { takesCtrlG: true } : {}),
		...(macOpt ? { optionTypesText: true, menuLetters: ALL_ALT_LETTERS, hint: profile.macHint } : {}),
		...(!macOpt && profile.otherMenu !== undefined ? { menuLetters: profile.otherMenu } : {}),
		...(!macOpt && profile.otherHint !== undefined ? { hint: profile.otherHint } : {}),
	};
}

function detectMultiplexerLayers(env: Readonly<Record<string, string | undefined>>): LayerSpec[] {
	const specs: LayerSpec[] = [];
	const term = envVal(env, "TERM");
	const termLower = term.toLowerCase();

	if (hasEnv(env, "TMUX") || (!hasEnv(env, "STY") && termLower.startsWith("tmux"))) {
		specs.push({
			layer: { id: "tmux", name: "tmux", signal: hasEnv(env, "TMUX") ? "TMUX" : `TERM=${term}` },
			supportsCsiU: false,
		});
	}
	if (hasEnv(env, "STY") || (!hasEnv(env, "TMUX") && termLower.startsWith("screen"))) {
		specs.push({
			layer: { id: "screen", name: "screen", signal: hasEnv(env, "STY") ? "STY" : `TERM=${term}` },
			supportsCsiU: false,
		});
	}
	// Zellij exports ZELLIJ=0 inside panes, so presence (not truthiness) is the signal.
	if (hasEnv(env, "ZELLIJ")) {
		specs.push({
			layer: { id: "zellij", name: "zellij", signal: "ZELLIJ" },
			takesCtrlG: true,
			hint: "Ctrl+\\ opens the menu, or choose zellij's Unlock-First preset",
		});
	}
	const herdr = terminalHost(env).herdr;
	if (herdr !== null) specs.push({ layer: { id: "panes", name: "terminal panes", signal: herdr } });
	return specs;
}

export function detectTerminalKeyHost(
	env: Readonly<Record<string, string | undefined>> = process.env,
	platform: NodeJS.Platform = process.platform,
): TerminalKeyHost {
	const termProgram = envVal(env, "TERM_PROGRAM");
	const termProgramLower = termProgram.toLowerCase();
	const lcTerminal = envVal(env, "LC_TERMINAL").toLowerCase();
	const bundle = envVal(env, "__CFBundleIdentifier").toLowerCase();
	const isMac =
		platform === "darwin" ||
		termProgramLower === "apple_terminal" ||
		termProgramLower === "iterm.app" ||
		lcTerminal === "iterm2" ||
		bundle === "com.apple.terminal" ||
		bundle === "com.googlecode.iterm2";

	const terminal = detectTerminalLayer(env, platform, isMac);
	const specs: LayerSpec[] = [...(terminal ? [terminal] : []), ...detectMultiplexerLayers(env)];

	let takesCtrlG = false;
	let optionTypesText = false;
	let supportsCsiU = false;
	const hints: string[] = [];

	for (const spec of specs) {
		if (spec.takesCtrlG) takesCtrlG = true;
		if (spec.optionTypesText) optionTypesText = true;
		if (spec.supportsCsiU !== undefined) supportsCsiU = spec.supportsCsiU;
		if (spec.hint !== undefined) hints.push(`${spec.layer.name}: ${spec.hint}`);
	}

	const layers = specs.map((spec) => spec.layer);
	return {
		layers,
		name:
			layers.length > 0 ? layers.map((layer) => layer.name).join(" › ") : termProgram || envVal(env, "TERM") || "terminal",
		optionTypesText,
		leaderKeys: takesCtrlG ? ALT_LEADER_KEYS : DEFAULT_LEADER_KEYS,
		menuLetters: new Set(specs.flatMap((spec) => spec.menuLetters ?? [])),
		supportsCsiU,
		hint: hints.length > 0 ? hints.join("; ") : null,
	};
}

/** Greek QWERTY layout letters mapped to their Latin QWERTY positions. `;` is only applied under a modifier or in the menu. */
const GREEK_KEYS = ";ςερτυθιοπασδφγηξκλζχψωβνμ";
const LATIN_KEYS = "qwertyuiopasdfghjklzxcvbnm";
const GREEK_TO_LATIN: Readonly<Record<string, string>> = Object.fromEntries(
	[...GREEK_KEYS].map((greek, index) => [greek, LATIN_KEYS[index] ?? ""]),
);

/**
 * macOS US Option characters for non-submitting, non-discarding Alt shortcuts
 * on the card and permission prompt. Option+E and Option+U are dead keys; ß
 * (Alt+S, Send now) and ≈ (Alt+X, Stop turn) are excluded so an Option alias
 * never submits or discards.
 */
const MACOS_OPTION_TO_LATIN: Readonly<Record<string, string>> = {
	"\u00b5": "m", // µ (Option+M)
	"\u00f8": "o", // ø (Option+O)
	"\u00ac": "l", // ¬ (Option+L)
	"\u2211": "w", // ∑ (Option+W)
	"\u02da": "k", // ˚ (Option+K)
	"\u0153": "q", // œ (Option+Q)
	"\u00a9": "g", // © (Option+G)
	"\u2020": "t", // † (Option+T, permission terms)
	"\u221a": "v", // √ (Option+V, mutation preview)
};

// Matches modifyOtherKeys payload after CSI (`\x1b[`): `27 ; <mod> ; <cp> ~`
const MODIFY_OTHER_KEYS_RE = /^27;(\d+);(\d+)~$/u;
// Matches kitty CSI u payload after CSI (`\x1b[`) with a modifier and no base-layout key (at most one colon before `;`).
const KITTY_CSI_U_NO_BASE_RE = /^(\d+)(?::\d*)?;(\d+)(:\d+)?u$/u;
// Alt=2, Ctrl=4, Super=8; Shift alone is typed text (e.g. Greek uppercase Μ or :) and lock bits are excluded.
const ACTIVE_MODIFIER_MASK = 2 | 4 | 8;

/** Map a single Greek-layout letter (including `;` -> `q`, case-insensitive) to its Latin letter, or null. */
export function mapGreekKeyLetter(char: string): string | null {
	if (char.length !== 1) return null;
	return GREEK_TO_LATIN[char.toLowerCase()] ?? null;
}

function greekCodepointToLatinCodepoint(codepoint: number): number | null {
	if (codepoint === 59) return 113; // `;` -> `q`
	if (codepoint < 0x0370 || codepoint > 0x03ff) return null;
	const latin = GREEK_TO_LATIN[String.fromCodePoint(codepoint).toLowerCase()];
	return latin !== undefined ? latin.charCodeAt(0) : null;
}

/**
 * Rewrite a bare macOS US Option character into its CSI-u Alt form (`CSI <latin>;3u`),
 * which matches `alt+<latin>` in both legacy and Kitty protocol modes. Returns null
 * for ASCII, multi-char input, and unmapped characters.
 */
export function optionAliasInput(data: string): string | null {
	if (data.length !== 1 || data.charCodeAt(0) < 0x80) return null;
	const latin = MACOS_OPTION_TO_LATIN[data];
	return latin !== undefined ? `\x1b[${latin.charCodeAt(0)};3u` : null;
}

/**
 * Rewrite non-Latin (Greek) modified sequences into their Latin equivalents.
 * Returns null when no alias applies, with an O(1) reject for non-ESC input.
 */
export function rewriteTerminalKeyInput(data: string): string | null {
	if (data.length === 0 || data.charCodeAt(0) !== 0x1b) return null;

	// Legacy ESC + <greek> (or ESC + `;` -> ESC + q).
	if (data.length === 2) {
		const second = data.charCodeAt(1);
		if (second === 59) return "\x1bq";
		if (second < 0x80) return null;
		const ch = data[1];
		const latin = ch !== undefined ? GREEK_TO_LATIN[ch.toLowerCase()] : undefined;
		return latin !== undefined ? `\x1b${latin}` : null;
	}
	if (data.charCodeAt(1) !== 0x5b) return null;
	const last = data.charCodeAt(data.length - 1);
	if (last === 0x7e) {
		// modifyOtherKeys: CSI 27 ; <mod> ; <cp> ~
		const match = MODIFY_OTHER_KEYS_RE.exec(data.slice(2));
		if (!match) return null;
		const mod = Number(match[1]);
		if (((mod - 1) & ACTIVE_MODIFIER_MASK) === 0) return null;
		const latinCp = greekCodepointToLatinCodepoint(Number(match[2]));
		return latinCp !== null ? `\x1b[27;${match[1]};${latinCp}~` : null;
	}
	if (last === 0x75) {
		// Kitty CSI <cp>[:<shifted>];<mod>[:<event>]u (no base-layout key).
		const match = KITTY_CSI_U_NO_BASE_RE.exec(data.slice(2));
		if (!match) return null;
		const mod = Number(match[2]);
		if (((mod - 1) & ACTIVE_MODIFIER_MASK) === 0) return null;
		const latinCp = greekCodepointToLatinCodepoint(Number(match[1]));
		return latinCp !== null ? `\x1b[${latinCp};${match[2]}${match[3] ?? ""}u` : null;
	}
	return null;
}
