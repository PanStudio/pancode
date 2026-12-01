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

export type TerminalKeyLayerId =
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
	| "herdr";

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

const ALL_ALT_LETTERS: ReadonlyArray<string> = [
	"a",
	"b",
	"c",
	"d",
	"e",
	"f",
	"g",
	"h",
	"i",
	"j",
	"k",
	"l",
	"m",
	"n",
	"o",
	"p",
	"q",
	"r",
	"s",
	"t",
	"u",
	"v",
	"w",
	"x",
	"y",
	"z",
];

const EMPTY_LETTERS: ReadonlySet<string> = new Set();
const ALL_LETTERS_SET: ReadonlySet<string> = new Set(ALL_ALT_LETTERS);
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

function envVal(env: Readonly<Record<string, string | undefined>>, key: string): string {
	return env[key]?.trim() ?? "";
}

function hasEnv(env: Readonly<Record<string, string | undefined>>, key: string): boolean {
	return envVal(env, key).length > 0;
}

function isTruthyEnv(value: string | undefined): boolean {
	if (value === undefined) return false;
	const trimmed = value.trim().toLowerCase();
	return trimmed.length > 0 && trimmed !== "0" && trimmed !== "false";
}

function detectTerminalLayer(
	env: Readonly<Record<string, string | undefined>>,
	platform: NodeJS.Platform,
	isMac: boolean,
): LayerSpec | null {
	const editor = detectEditorTerminal(env);
	if (editor !== null) {
		switch (editor.id) {
			case "vscode":
				return {
					layer: { id: "vscode", name: editor.name, signal: editor.signal },
					takesCtrlG: true,
					optionTypesText: isMac,
					...(isMac ? { menuLetters: ALL_ALT_LETTERS } : {}),
					supportsCsiU: false,
					hint: isMac ? '"terminal.integrated.macOptionIsMeta": true' : "Ctrl+\\ opens the menu",
				};
			case "jetbrains":
				return {
					layer: { id: "jetbrains", name: editor.name, signal: editor.signal },
					optionTypesText: isMac,
					menuLetters: isMac ? ALL_ALT_LETTERS : ["e", "u", "w", "g"],
					supportsCsiU: false,
					hint: isMac
						? "Settings › Tools › Terminal › Use Option as Meta key"
						: "Settings › Tools › Terminal › Override IDE shortcuts",
				};
			case "zed":
				return {
					layer: { id: "zed", name: editor.name, signal: editor.signal },
					optionTypesText: isMac,
					...(isMac ? { menuLetters: ALL_ALT_LETTERS } : {}),
					supportsCsiU: true,
					...(isMac ? { hint: '"terminal": { "option_as_meta": true }' } : {}),
				};
		}
	}

	const termProgram = envVal(env, "TERM_PROGRAM");
	const termProgramLower = termProgram.toLowerCase();
	const term = envVal(env, "TERM");
	const termLower = term.toLowerCase();
	const lcTerminal = envVal(env, "LC_TERMINAL").toLowerCase();

	if (hasEnv(env, "WT_SESSION") || hasEnv(env, "WT_PROFILE_ID")) {
		return {
			layer: {
				id: "windows-terminal",
				name: "Windows Terminal",
				signal: hasEnv(env, "WT_SESSION") ? "WT_SESSION" : "WT_PROFILE_ID",
			},
			supportsCsiU: false,
		};
	}
	if (termProgramLower === "apple_terminal") {
		return {
			layer: { id: "apple-terminal", name: "Terminal.app", signal: "TERM_PROGRAM=Apple_Terminal" },
			optionTypesText: true,
			menuLetters: ALL_ALT_LETTERS,
			supportsCsiU: false,
			hint: "Settings › Profiles › Keyboard › Use Option as Meta key",
		};
	}
	if (termProgramLower === "iterm.app" || lcTerminal === "iterm2") {
		return {
			layer: {
				id: "iterm2",
				name: "iTerm2",
				signal: termProgramLower === "iterm.app" ? "TERM_PROGRAM=iTerm.app" : "LC_TERMINAL=iTerm2",
			},
			optionTypesText: true,
			menuLetters: ALL_ALT_LETTERS,
			supportsCsiU: true,
			hint: "Settings › Profiles › Keys › General › Left Option key: Esc+",
		};
	}
	if (termProgramLower === "ghostty" || hasEnv(env, "GHOSTTY_RESOURCES_DIR")) {
		return {
			layer: {
				id: "ghostty",
				name: "Ghostty",
				signal: termProgramLower === "ghostty" ? "TERM_PROGRAM=ghostty" : "GHOSTTY_RESOURCES_DIR",
			},
			optionTypesText: isMac,
			...(isMac ? { menuLetters: ALL_ALT_LETTERS } : {}),
			supportsCsiU: true,
			...(isMac ? { hint: "macos-option-as-alt = true" } : {}),
		};
	}
	if (hasEnv(env, "KITTY_WINDOW_ID") || termLower === "xterm-kitty" || termLower.includes("kitty")) {
		return {
			layer: {
				id: "kitty",
				name: "kitty",
				signal: hasEnv(env, "KITTY_WINDOW_ID") ? "KITTY_WINDOW_ID" : `TERM=${term}`,
			},
			optionTypesText: isMac,
			...(isMac ? { menuLetters: ALL_ALT_LETTERS } : {}),
			supportsCsiU: true,
			...(isMac ? { hint: "macos_option_as_alt yes in kitty.conf" } : {}),
		};
	}
	if (termProgramLower === "wezterm") {
		return {
			layer: { id: "wezterm", name: "WezTerm", signal: "TERM_PROGRAM=WezTerm" },
			supportsCsiU: true,
		};
	}
	if (hasEnv(env, "ALACRITTY_WINDOW_ID") || termLower === "alacritty" || termLower.startsWith("alacritty-")) {
		return {
			layer: {
				id: "alacritty",
				name: "Alacritty",
				signal: hasEnv(env, "ALACRITTY_WINDOW_ID") ? "ALACRITTY_WINDOW_ID" : `TERM=${term}`,
			},
			optionTypesText: isMac,
			...(isMac ? { menuLetters: ALL_ALT_LETTERS } : {}),
			supportsCsiU: true,
			...(isMac ? { hint: '[window] option_as_alt = "Both"' } : {}),
		};
	}
	if (termProgramLower === "warpterminal") {
		return {
			layer: { id: "warp", name: "Warp", signal: "TERM_PROGRAM=WarpTerminal" },
			optionTypesText: isMac,
			...(isMac ? { menuLetters: ALL_ALT_LETTERS } : {}),
			supportsCsiU: true,
			...(isMac ? { hint: "Settings › Features › Keys › Left Option key is Meta" } : {}),
		};
	}
	if (hasEnv(env, "KONSOLE_VERSION")) {
		return {
			layer: { id: "konsole", name: "Konsole", signal: "KONSOLE_VERSION" },
			menuLetters: ["e", "s"],
			supportsCsiU: false,
			hint: "hide the menu bar (Ctrl+Shift+M)",
		};
	}
	if (hasEnv(env, "GNOME_TERMINAL_SCREEN")) {
		return {
			layer: { id: "gnome-terminal", name: "GNOME Terminal", signal: "GNOME_TERMINAL_SCREEN" },
			supportsCsiU: false,
			hint: "Preferences › General: turn off Enable mnemonics and the menu accelerator key",
		};
	}
	if (hasEnv(env, "VTE_VERSION")) {
		return {
			layer: { id: "vte", name: "VTE", signal: "VTE_VERSION" },
			supportsCsiU: false,
		};
	}
	if (platform === "win32" && termProgram.length === 0) {
		return {
			layer: { id: "conhost", name: "conhost / PowerShell", signal: "platform=win32" },
			supportsCsiU: false,
		};
	}
	return null;
}

function detectMultiplexerLayers(env: Readonly<Record<string, string | undefined>>): LayerSpec[] {
	const specs: LayerSpec[] = [];
	const term = envVal(env, "TERM");
	const termLower = term.toLowerCase();
	const termProgramLower = envVal(env, "TERM_PROGRAM").toLowerCase();

	if (hasEnv(env, "TMUX") || (!hasEnv(env, "STY") && termLower.startsWith("tmux"))) {
		specs.push({
			layer: { id: "tmux", name: "tmux", signal: hasEnv(env, "TMUX") ? "TMUX" : `TERM=${term}` },
			supportsCsiU: false,
			hint: "set -s extended-keys on",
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
	if (isTruthyEnv(env.HERDR_ENV) || termProgramLower === "herdr") {
		specs.push({
			layer: { id: "herdr", name: "herdr", signal: isTruthyEnv(env.HERDR_ENV) ? "HERDR_ENV" : "TERM_PROGRAM=herdr" },
		});
	}
	return specs;
}

export function detectTerminalKeyHost(
	env: Readonly<Record<string, string | undefined>> = process.env,
	platform: NodeJS.Platform = process.platform,
): TerminalKeyHost {
	const termProgram = envVal(env, "TERM_PROGRAM");
	const termProgramLower = termProgram.toLowerCase();
	const lcTerminal = envVal(env, "LC_TERMINAL").toLowerCase();
	const isMac =
		platform === "darwin" ||
		termProgramLower === "apple_terminal" ||
		termProgramLower === "iterm.app" ||
		lcTerminal === "iterm2";

	const terminal = detectTerminalLayer(env, platform, isMac);
	const muxes = detectMultiplexerLayers(env);
	const specs: LayerSpec[] = [...(terminal ? [terminal] : []), ...muxes];

	if (specs.length === 0) {
		const fallbackName = termProgram || envVal(env, "TERM") || "terminal";
		return {
			layers: [],
			name: fallbackName,
			optionTypesText: false,
			leaderKeys: DEFAULT_LEADER_KEYS,
			menuLetters: EMPTY_LETTERS,
			supportsCsiU: false,
			hint: null,
		};
	}

	let takesCtrlG = false;
	let optionTypesText = false;
	let supportsCsiU = false;
	let allMenuLetters = false;
	let customMenuLetters: Set<string> | null = null;
	const hints: string[] = [];

	for (const spec of specs) {
		if (spec.takesCtrlG) takesCtrlG = true;
		if (spec.optionTypesText) optionTypesText = true;
		if (spec.supportsCsiU !== undefined) supportsCsiU = spec.supportsCsiU;
		if (spec.menuLetters !== undefined) {
			if (spec.menuLetters === ALL_ALT_LETTERS) {
				allMenuLetters = true;
			} else if (!allMenuLetters) {
				customMenuLetters ??= new Set();
				for (const letter of spec.menuLetters) customMenuLetters.add(letter);
			}
		}
		if (spec.hint !== undefined) hints.push(spec.hint);
	}

	const layers = specs.map((spec) => spec.layer);
	return {
		layers,
		name: layers.map((layer) => layer.name).join(" › "),
		optionTypesText,
		leaderKeys: takesCtrlG ? ALT_LEADER_KEYS : DEFAULT_LEADER_KEYS,
		menuLetters: allMenuLetters ? ALL_LETTERS_SET : (customMenuLetters ?? EMPTY_LETTERS),
		supportsCsiU,
		hint: hints.length > 0 ? hints.join("; ") : null,
	};
}

/** Greek QWERTY layout letters mapped to their Latin QWERTY positions. `;` is only applied under a modifier or in the menu. */
const GREEK_TO_LATIN: Readonly<Record<string, string>> = {
	";": "q",
	ς: "w",
	ε: "e",
	ρ: "r",
	τ: "t",
	υ: "y",
	θ: "u",
	ι: "i",
	ο: "o",
	π: "p",
	α: "a",
	σ: "s",
	δ: "d",
	φ: "f",
	γ: "g",
	η: "h",
	ξ: "j",
	κ: "k",
	λ: "l",
	ζ: "z",
	χ: "x",
	ψ: "c",
	ω: "v",
	β: "b",
	ν: "n",
	μ: "m",
};

/**
 * macOS US Option characters for letters bound to Alt shortcuts on the card and
 * permission prompt. Option+E and Option+U are dead keys and send nothing usable.
 */
const MACOS_OPTION_TO_LATIN: Readonly<Record<string, string>> = {
	"\u00b5": "m", // µ (Option+M)
	"\u00f8": "o", // ø (Option+O)
	"\u00ac": "l", // ¬ (Option+L)
	"\u2211": "w", // ∑ (Option+W)
	"\u02da": "k", // ˚ (Option+K)
	"\u00df": "s", // ß (Option+S)
	"\u0153": "q", // œ (Option+Q)
	"\u00a9": "g", // © (Option+G)
	"\u2020": "t", // † (Option+T, permission terms)
	"\u2248": "x", // ≈ (Option+X, permission stop)
	"\u221a": "v", // √ (Option+V, mutation preview)
};

// Matches modifyOtherKeys payload after CSI (`\x1b[`): `27 ; <mod> ; <cp> ~`
const MODIFY_OTHER_KEYS_RE = /^27;(\d+);(\d+)~$/u;
// Matches kitty CSI u payload after CSI (`\x1b[`) with a modifier and no base-layout key (at most one colon before `;`).
const KITTY_CSI_U_NO_BASE_RE = /^(\d+)(?::\d*)?;(\d+)(:\d+)?u$/u;
// Shift=1, Alt=2, Ctrl=4, Super=8; excludes lock bits (CapsLock=64, NumLock=128).
const ACTIVE_MODIFIER_MASK = 1 | 2 | 4 | 8;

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
 * Rewrite non-Latin (Greek) modified sequences and, when `optionAliases` is set,
 * bare macOS US Option characters into their Latin key sequences. Returns null
 * when no alias applies, with an O(1) reject for plain ASCII non-CSI input.
 */
export function rewriteTerminalKeyInput(data: string, options?: { readonly optionAliases?: boolean }): string | null {
	if (data.length === 0) return null;
	const first = data.charCodeAt(0);

	if (first === 0x1b) {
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

	// Fast reject for plain ASCII input (not ESC/CSI, and Option chars are all non-ASCII).
	if (first < 0x80) return null;

	if (options?.optionAliases === true && data.length === 1) {
		const latin = MACOS_OPTION_TO_LATIN[data];
		return latin !== undefined ? `\x1b${latin}` : null;
	}
	return null;
}
