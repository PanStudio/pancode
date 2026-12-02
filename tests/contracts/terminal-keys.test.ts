// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
	detectTerminalKeyHost,
	mapGreekKeyLetter,
	optionAliasInput,
	rewriteTerminalKeyInput,
	type TerminalKeyLayerId,
	type TerminalLeaderKey,
} from "../../src/core/terminal-keys.js";

const ALL = "abcdefghijklmnopqrstuvwxyz".split("");
const ALT: ReadonlyArray<TerminalLeaderKey> = ["ctrl+\\", "ctrl+g"];
const MAC = { option: true, menu: ALL } as const;
const H = {
	vsc: "VS Code: Ctrl+\\ opens the menu",
	vscMac: 'VS Code: "terminal.integrated.macOptionIsMeta": true',
	jb: "JetBrains: Settings › Tools › Terminal › Override IDE shortcuts",
	jbMac: "JetBrains: Settings › Tools › Terminal › Use Option as Meta key",
	zedMac: 'Zed: "terminal": { "option_as_meta": true }',
	term: "Terminal.app: Settings › Profiles › Keyboard › Use Option as Meta key",
	iterm: "iTerm2: Settings › Profiles › Keys › General › Left Option key: Esc+",
	ghostty: "Ghostty: macos-option-as-alt = true",
	kitty: "kitty: macos_option_as_alt yes in kitty.conf",
	alacritty: 'Alacritty: [window] option_as_alt = "Both"',
	gnome: "GNOME Terminal: Preferences › General: turn off Enable mnemonics and the menu accelerator key",
	konsole: "Konsole: hide the menu bar (Ctrl+Shift+M)",
	warp: "Warp: Settings › Features › Keys › Left Option key is Meta",
	zellij: "zellij: Ctrl+\\ opens the menu, or choose zellij's Unlock-First preset",
} as const;

interface HostExpect {
	readonly layers: ReadonlyArray<TerminalKeyLayerId>;
	readonly name: string;
	readonly option?: boolean;
	readonly leader?: ReadonlyArray<TerminalLeaderKey>;
	readonly menu?: ReadonlyArray<string>;
	readonly csiU?: boolean;
	readonly hint?: string | null;
}

const HOST_CASES: ReadonlyArray<
	readonly [label: string, env: Readonly<Record<string, string>>, platform: NodeJS.Platform, expect: HostExpect]
> = [
	[
		"VS Code Linux",
		{ TERM_PROGRAM: "vscode" },
		"linux",
		{ layers: ["vscode"], name: "VS Code", leader: ALT, hint: H.vsc },
	],
	[
		"VS Code macOS",
		{ TERM_PROGRAM: "vscode" },
		"darwin",
		{ layers: ["vscode"], name: "VS Code", ...MAC, leader: ALT, hint: H.vscMac },
	],
	[
		"JetBrains Linux",
		{ TERMINAL_EMULATOR: "JetBrains-JediTerm" },
		"linux",
		{ layers: ["jetbrains"], name: "JetBrains", menu: ["e", "g", "u", "w"], hint: H.jb },
	],
	[
		"JetBrains macOS",
		{ TERMINAL_EMULATOR: "JetBrains-JediTerm" },
		"darwin",
		{ layers: ["jetbrains"], name: "JetBrains", ...MAC, hint: H.jbMac },
	],
	["Zed Linux", { ZED_TERM: "true" }, "linux", { layers: ["zed"], name: "Zed", csiU: true }],
	["Zed macOS", { ZED_TERM: "true" }, "darwin", { layers: ["zed"], name: "Zed", ...MAC, csiU: true, hint: H.zedMac }],
	["Windows Terminal", { WT_SESSION: "abc" }, "win32", { layers: ["windows-terminal"], name: "Windows Terminal" }],
	["conhost", {}, "win32", { layers: ["conhost"], name: "conhost / PowerShell" }],
	[
		"Terminal.app",
		{ TERM_PROGRAM: "Apple_Terminal" },
		"linux",
		{ layers: ["apple-terminal"], name: "Terminal.app", ...MAC, hint: H.term },
	],
	[
		"iTerm2",
		{ TERM_PROGRAM: "iTerm.app" },
		"linux",
		{ layers: ["iterm2"], name: "iTerm2", ...MAC, csiU: true, hint: H.iterm },
	],
	[
		"iTerm2 SSH",
		{ LC_TERMINAL: "iTerm2" },
		"linux",
		{ layers: ["iterm2"], name: "iTerm2", ...MAC, csiU: true, hint: H.iterm },
	],
	["Ghostty Linux", { TERM_PROGRAM: "ghostty" }, "linux", { layers: ["ghostty"], name: "Ghostty", csiU: true }],
	["Ghostty SSH", { TERM: "xterm-ghostty" }, "linux", { layers: ["ghostty"], name: "Ghostty", csiU: true }],
	[
		"Ghostty macOS",
		{ TERM_PROGRAM: "ghostty" },
		"darwin",
		{ layers: ["ghostty"], name: "Ghostty", ...MAC, csiU: true, hint: H.ghostty },
	],
	["kitty Linux", { KITTY_WINDOW_ID: "1" }, "linux", { layers: ["kitty"], name: "kitty", csiU: true }],
	[
		"kitty macOS",
		{ TERM: "xterm-kitty" },
		"darwin",
		{ layers: ["kitty"], name: "kitty", ...MAC, csiU: true, hint: H.kitty },
	],
	["WezTerm macOS", { TERM_PROGRAM: "WezTerm" }, "darwin", { layers: ["wezterm"], name: "WezTerm", csiU: true }],
	[
		"Explicit wins",
		{ TERM_PROGRAM: "WezTerm", VSCODE_IPC_HOOK_CLI: "/s" },
		"linux",
		{ layers: ["wezterm"], name: "WezTerm", csiU: true },
	],
	[
		"Alacritty macOS",
		{ ALACRITTY_WINDOW_ID: "42" },
		"darwin",
		{ layers: ["alacritty"], name: "Alacritty", ...MAC, csiU: true, hint: H.alacritty },
	],
	[
		"GNOME Terminal",
		{ GNOME_TERMINAL_SCREEN: "/s/1", VTE_VERSION: "7600" },
		"linux",
		{ layers: ["gnome-terminal"], name: "GNOME Terminal", hint: H.gnome },
	],
	["Generic VTE", { VTE_VERSION: "7600" }, "linux", { layers: ["vte"], name: "VTE" }],
	[
		"Konsole",
		{ KONSOLE_VERSION: "240800" },
		"linux",
		{ layers: ["konsole"], name: "Konsole", menu: ["e", "s"], hint: H.konsole },
	],
	[
		"Warp macOS",
		{ TERM_PROGRAM: "WarpTerminal" },
		"darwin",
		{ layers: ["warp"], name: "Warp", ...MAC, csiU: true, hint: H.warp },
	],
	["tmux", { TMUX: "/tmp/t,1,0" }, "linux", { layers: ["tmux"], name: "tmux" }],
	["screen", { STY: "1234.pts" }, "linux", { layers: ["screen"], name: "screen" }],
	["zellij", { ZELLIJ: "0" }, "linux", { layers: ["zellij"], name: "zellij", leader: ALT, hint: H.zellij }],
	[
		"WT › terminal panes",
		{ WT_SESSION: "abc", HERDR_ENV: "1" },
		"win32",
		{ layers: ["windows-terminal", "panes"], name: "Windows Terminal › terminal panes" },
	],
	[
		"VS Code › tmux",
		{ TERM_PROGRAM: "tmux", VSCODE_INJECTION: "1", TMUX: "/tmp/t,1,0" },
		"linux",
		{ layers: ["vscode", "tmux"], name: "VS Code › tmux", leader: ALT, hint: H.vsc },
	],
	[
		"VS Code › terminal panes",
		{ TERM_PROGRAM: "herdr", VSCODE_IPC_HOOK_CLI: "/tmp/ipc", HERDR_ENV: "1" },
		"darwin",
		{ layers: ["vscode", "panes"], name: "VS Code › terminal panes", ...MAC, leader: ALT, hint: H.vscMac },
	],
	[
		"Terminal.app › tmux",
		{ TERM_PROGRAM: "tmux", __CFBundleIdentifier: "com.apple.Terminal", TMUX: "/tmp/t,1,0" },
		"linux",
		{ layers: ["apple-terminal", "tmux"], name: "Terminal.app › tmux", ...MAC, hint: H.term },
	],
	[
		"iTerm2 › tmux",
		{ TERM_PROGRAM: "tmux", __CFBundleIdentifier: "com.googlecode.iterm2", TMUX: "/tmp/t,1,0" },
		"linux",
		{ layers: ["iterm2", "tmux"], name: "iTerm2 › tmux", ...MAC, hint: H.iterm },
	],
	[
		"kitty › tmux macOS",
		{ KITTY_WINDOW_ID: "7", TMUX: "/tmp/t,1,0" },
		"darwin",
		{ layers: ["kitty", "tmux"], name: "kitty › tmux", ...MAC, hint: H.kitty },
	],
	[
		"Konsole › zellij",
		{ KONSOLE_VERSION: "240800", ZELLIJ: "0" },
		"linux",
		{
			layers: ["konsole", "zellij"],
			name: "Konsole › zellij",
			leader: ALT,
			menu: ["e", "s"],
			hint: `${H.konsole}; ${H.zellij}`,
		},
	],
	["unknown", {}, "linux", { layers: [], name: "terminal" }],
];

test("detectTerminalKeyHost classifies terminals, multiplexers and macOS signals", () => {
	for (const [label, env, platform, want] of HOST_CASES) {
		const host = detectTerminalKeyHost(env, platform);
		deepStrictEqual(
			host.layers.map((layer) => layer.id),
			want.layers,
			`${label}: layers`,
		);
		strictEqual(host.name, want.name, `${label}: name`);
		strictEqual(host.optionTypesText, want.option ?? false, `${label}: optionTypesText`);
		deepStrictEqual(host.leaderKeys, want.leader ?? ["ctrl+g"], `${label}: leaderKeys`);
		deepStrictEqual([...host.menuLetters].sort(), want.menu ?? [], `${label}: menuLetters`);
		strictEqual(host.supportsCsiU, want.csiU ?? false, `${label}: supportsCsiU`);
		strictEqual(host.hint, want.hint ?? null, `${label}: hint`);
	}
});

const GREEK_ALIAS_CASES: ReadonlyArray<readonly [input: string, expected: string | null]> = [
	// Legacy ESC + Greek
	["\x1bμ", "\x1bm"],
	["\x1bΜ", "\x1bm"],
	["\x1bς", "\x1bw"],
	["\x1b;", "\x1bq"],
	["\x1bχ", "\x1bx"],
	// modifyOtherKeys CSI 27;<mod>;<cp>~
	["\x1b[27;3;956~", "\x1b[27;3;109~"],
	["\x1b[27;5;967~", "\x1b[27;5;120~"],
	["\x1b[27;3;59~", "\x1b[27;3;113~"],
	["\x1b[27;2;956~", null],
	["\x1b[27;2;59~", null],
	["\x1b[27;1;59~", null],
	["\x1b[27;3;109~", null],
	// Kitty CSI <cp>;<mod>u without base-layout key
	["\x1b[956;3u", "\x1b[109;3u"],
	["\x1b[956;4u", "\x1b[109;4u"],
	["\x1b[967;5u", "\x1b[120;5u"],
	["\x1b[967;6u", "\x1b[120;6u"],
	["\x1b[967;5:1u", "\x1b[120;5:1u"],
	["\x1b[956:924;3u", "\x1b[109;3u"],
	["\x1b[59;3u", "\x1b[113;3u"],
	["\x1b[956;2u", null],
	["\x1b[59:58;2u", null],
	["\x1b[956::109;3u", null],
	["\x1b[956:924:109;3u", null],
	["\x1b[956;1u", null],
	["\x1b[59;1u", null],
	// ASCII, bare Greek and Option chars pass through untouched
	["\u00b5", null],
	["\u221a", null],
	["m", null],
	[";", null],
	["\x07", null],
	["\x1bm", null],
	["μ", null],
];

const OPTION_ALIAS_CASES: ReadonlyArray<readonly [input: string, expected: string | null]> = [
	// macOS Option chars (ß and ≈ excluded as submit/discard)
	["\u00b5", "\x1b[109;3u"],
	["\u00f8", "\x1b[111;3u"],
	["\u00ac", "\x1b[108;3u"],
	["\u2211", "\x1b[119;3u"],
	["\u02da", "\x1b[107;3u"],
	["\u0153", "\x1b[113;3u"],
	["\u00a9", "\x1b[103;3u"],
	["\u2020", "\x1b[116;3u"],
	["\u221a", "\x1b[118;3u"],
	["\u00df", null],
	["\u2248", null],
	["\u2202", null],
	["\u00a5", null],
	["m", null],
	[";", null],
	["\x07", null],
	["\x1bm", null],
	["μ", null],
];

test("rewriteTerminalKeyInput rewrites Greek sequences and passes ASCII/bare input through", () => {
	for (const [input, expected] of GREEK_ALIAS_CASES) {
		strictEqual(rewriteTerminalKeyInput(input), expected, JSON.stringify(input));
	}
});

test("optionAliasInput rewrites macOS Option chars to CSI-u Alt form", () => {
	for (const [input, expected] of OPTION_ALIAS_CASES) {
		strictEqual(optionAliasInput(input), expected, JSON.stringify(input));
	}
});

test("mapGreekKeyLetter maps Greek layout letters and semicolon for leader lookup", () => {
	for (const [input, expected] of [
		[";", "q"],
		["ς", "w"],
		["ε", "e"],
		["μ", "m"],
		["Μ", "m"],
		["χ", "x"],
		["ω", "v"],
		["m", null],
		["ab", null],
	] as const) {
		strictEqual(mapGreekKeyLetter(input), expected, JSON.stringify(input));
	}
});
