// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
	detectTerminalKeyHost,
	mapGreekKeyLetter,
	rewriteTerminalKeyInput,
	type TerminalKeyLayerId,
	type TerminalLeaderKey,
} from "../../src/core/terminal-keys.js";

const ALL = "abcdefghijklmnopqrstuvwxyz".split("");
const ALT_LEADER: ReadonlyArray<TerminalLeaderKey> = ["ctrl+\\", "ctrl+g"];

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
		{ layers: ["vscode"], name: "VS Code", leader: ALT_LEADER, hint: "VS Code: Ctrl+\\ opens the menu" },
	],
	[
		"VS Code macOS",
		{ TERM_PROGRAM: "vscode" },
		"darwin",
		{
			layers: ["vscode"],
			name: "VS Code",
			option: true,
			leader: ALT_LEADER,
			menu: ALL,
			hint: 'VS Code: "terminal.integrated.macOptionIsMeta": true',
		},
	],
	[
		"JetBrains Linux",
		{ TERMINAL_EMULATOR: "JetBrains-JediTerm" },
		"linux",
		{
			layers: ["jetbrains"],
			name: "JetBrains",
			menu: ["e", "g", "u", "w"],
			hint: "JetBrains: Settings › Tools › Terminal › Override IDE shortcuts",
		},
	],
	[
		"JetBrains macOS",
		{ TERMINAL_EMULATOR: "JetBrains-JediTerm" },
		"darwin",
		{
			layers: ["jetbrains"],
			name: "JetBrains",
			option: true,
			menu: ALL,
			hint: "JetBrains: Settings › Tools › Terminal › Use Option as Meta key",
		},
	],
	["Zed Linux", { ZED_TERM: "true" }, "linux", { layers: ["zed"], name: "Zed", csiU: true }],
	[
		"Zed macOS",
		{ ZED_TERM: "true" },
		"darwin",
		{
			layers: ["zed"],
			name: "Zed",
			option: true,
			menu: ALL,
			csiU: true,
			hint: 'Zed: "terminal": { "option_as_meta": true }',
		},
	],
	["Windows Terminal", { WT_SESSION: "abc" }, "win32", { layers: ["windows-terminal"], name: "Windows Terminal" }],
	["conhost", {}, "win32", { layers: ["conhost"], name: "conhost / PowerShell" }],
	[
		"Terminal.app",
		{ TERM_PROGRAM: "Apple_Terminal" },
		"linux",
		{
			layers: ["apple-terminal"],
			name: "Terminal.app",
			option: true,
			menu: ALL,
			hint: "Terminal.app: Settings › Profiles › Keyboard › Use Option as Meta key",
		},
	],
	[
		"iTerm2",
		{ TERM_PROGRAM: "iTerm.app" },
		"linux",
		{
			layers: ["iterm2"],
			name: "iTerm2",
			option: true,
			menu: ALL,
			csiU: true,
			hint: "iTerm2: Settings › Profiles › Keys › General › Left Option key: Esc+",
		},
	],
	[
		"iTerm2 SSH",
		{ LC_TERMINAL: "iTerm2" },
		"linux",
		{
			layers: ["iterm2"],
			name: "iTerm2",
			option: true,
			menu: ALL,
			csiU: true,
			hint: "iTerm2: Settings › Profiles › Keys › General › Left Option key: Esc+",
		},
	],
	["Ghostty Linux", { TERM_PROGRAM: "ghostty" }, "linux", { layers: ["ghostty"], name: "Ghostty", csiU: true }],
	[
		"Ghostty macOS",
		{ TERM_PROGRAM: "ghostty" },
		"darwin",
		{
			layers: ["ghostty"],
			name: "Ghostty",
			option: true,
			menu: ALL,
			csiU: true,
			hint: "Ghostty: macos-option-as-alt = true",
		},
	],
	["kitty Linux", { KITTY_WINDOW_ID: "1" }, "linux", { layers: ["kitty"], name: "kitty", csiU: true }],
	[
		"kitty macOS",
		{ TERM: "xterm-kitty" },
		"darwin",
		{
			layers: ["kitty"],
			name: "kitty",
			option: true,
			menu: ALL,
			csiU: true,
			hint: "kitty: macos_option_as_alt yes in kitty.conf",
		},
	],
	["WezTerm macOS", { TERM_PROGRAM: "WezTerm" }, "darwin", { layers: ["wezterm"], name: "WezTerm", csiU: true }],
	[
		"Alacritty macOS",
		{ ALACRITTY_WINDOW_ID: "42" },
		"darwin",
		{
			layers: ["alacritty"],
			name: "Alacritty",
			option: true,
			menu: ALL,
			csiU: true,
			hint: 'Alacritty: [window] option_as_alt = "Both"',
		},
	],
	[
		"GNOME Terminal",
		{ GNOME_TERMINAL_SCREEN: "/s/1", VTE_VERSION: "7600" },
		"linux",
		{
			layers: ["gnome-terminal"],
			name: "GNOME Terminal",
			hint: "GNOME Terminal: Preferences › General: turn off Enable mnemonics and the menu accelerator key",
		},
	],
	["Generic VTE", { VTE_VERSION: "7600" }, "linux", { layers: ["vte"], name: "VTE" }],
	[
		"Konsole",
		{ KONSOLE_VERSION: "240800" },
		"linux",
		{ layers: ["konsole"], name: "Konsole", menu: ["e", "s"], hint: "Konsole: hide the menu bar (Ctrl+Shift+M)" },
	],
	[
		"Warp macOS",
		{ TERM_PROGRAM: "WarpTerminal" },
		"darwin",
		{
			layers: ["warp"],
			name: "Warp",
			option: true,
			menu: ALL,
			csiU: true,
			hint: "Warp: Settings › Features › Keys › Left Option key is Meta",
		},
	],
	["tmux", { TMUX: "/tmp/t,1,0" }, "linux", { layers: ["tmux"], name: "tmux" }],
	["screen", { STY: "1234.pts" }, "linux", { layers: ["screen"], name: "screen" }],
	[
		"zellij",
		{ ZELLIJ: "0" },
		"linux",
		{
			layers: ["zellij"],
			name: "zellij",
			leader: ALT_LEADER,
			hint: "zellij: Ctrl+\\ opens the menu, or choose zellij's Unlock-First preset",
		},
	],
	[
		"WT › herdr",
		{ WT_SESSION: "abc", HERDR_ENV: "1" },
		"win32",
		{ layers: ["windows-terminal", "herdr"], name: "Windows Terminal › herdr" },
	],
	[
		"VS Code › tmux",
		{ TERM_PROGRAM: "vscode", TMUX: "/tmp/t,1,0" },
		"linux",
		{ layers: ["vscode", "tmux"], name: "VS Code › tmux", leader: ALT_LEADER, hint: "VS Code: Ctrl+\\ opens the menu" },
	],
	[
		"kitty › tmux macOS",
		{ KITTY_WINDOW_ID: "7", TMUX: "/tmp/t,1,0" },
		"darwin",
		{
			layers: ["kitty", "tmux"],
			name: "kitty › tmux",
			option: true,
			menu: ALL,
			hint: "kitty: macos_option_as_alt yes in kitty.conf",
		},
	],
	[
		"Konsole › zellij",
		{ KONSOLE_VERSION: "240800", ZELLIJ: "0" },
		"linux",
		{
			layers: ["konsole", "zellij"],
			name: "Konsole › zellij",
			leader: ALT_LEADER,
			menu: ["e", "s"],
			hint:
				"Konsole: hide the menu bar (Ctrl+Shift+M); zellij: Ctrl+\\ opens the menu, or choose zellij's Unlock-First preset",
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

const ALIAS_CASES: ReadonlyArray<readonly [input: string, optionAliases: boolean, expected: string | null]> = [
	// Legacy ESC + Greek
	["\x1bμ", false, "\x1bm"],
	["\x1bΜ", false, "\x1bm"],
	["\x1bς", false, "\x1bw"],
	["\x1b;", false, "\x1bq"],
	["\x1bχ", false, "\x1bx"],
	// modifyOtherKeys CSI 27;<mod>;<cp>~
	["\x1b[27;3;956~", false, "\x1b[27;3;109~"],
	["\x1b[27;5;967~", false, "\x1b[27;5;120~"],
	["\x1b[27;3;59~", false, "\x1b[27;3;113~"],
	["\x1b[27;1;59~", false, null],
	["\x1b[27;3;109~", false, null],
	// Kitty CSI <cp>;<mod>u without base-layout key
	["\x1b[956;3u", false, "\x1b[109;3u"],
	["\x1b[967;5u", false, "\x1b[120;5u"],
	["\x1b[967;5:1u", false, "\x1b[120;5:1u"],
	["\x1b[956:924;3u", false, "\x1b[109;3u"],
	["\x1b[59;3u", false, "\x1b[113;3u"],
	["\x1b[956::109;3u", false, null],
	["\x1b[956:924:109;3u", false, null],
	["\x1b[956;1u", false, null],
	["\x1b[59;1u", false, null],
	// macOS Option chars (on and off)
	["\u00b5", true, "\x1bm"],
	["\u00f8", true, "\x1bo"],
	["\u00ac", true, "\x1bl"],
	["\u2211", true, "\x1bw"],
	["\u02da", true, "\x1bk"],
	["\u00df", true, "\x1bs"],
	["\u0153", true, "\x1bq"],
	["\u00a9", true, "\x1bg"],
	["\u2020", true, "\x1bt"],
	["\u2248", true, "\x1bx"],
	["\u221a", true, "\x1bv"],
	["\u2202", true, null],
	["\u00a5", true, null],
	["\u00b5", false, null],
	["\u221a", false, null],
	// ASCII and bare Greek passthrough
	["m", true, null],
	[";", true, null],
	["\x07", true, null],
	["\x1bm", true, null],
	["μ", true, null],
];

test("rewriteTerminalKeyInput rewrites Greek sequences and optional macOS Option chars", () => {
	for (const [input, optionAliases, expected] of ALIAS_CASES) {
		strictEqual(rewriteTerminalKeyInput(input, optionAliases), expected, `${JSON.stringify(input)} (${optionAliases})`);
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
