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
		"WT › herdr",
		{ WT_SESSION: "abc", HERDR_ENV: "1" },
		"win32",
		{ layers: ["windows-terminal", "herdr"], name: "Windows Terminal › herdr" },
	],
	[
		"VS Code › tmux",
		{ TERM_PROGRAM: "tmux", VSCODE_INJECTION: "1", TMUX: "/tmp/t,1,0" },
		"linux",
		{ layers: ["vscode", "tmux"], name: "VS Code › tmux", leader: ALT, hint: H.vsc },
	],
	[
		"VS Code › herdr",
		{ TERM_PROGRAM: "herdr", VSCODE_IPC_HOOK_CLI: "/tmp/ipc", HERDR_ENV: "1" },
		"darwin",
		{ layers: ["vscode", "herdr"], name: "VS Code › herdr", ...MAC, leader: ALT, hint: H.vscMac },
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
	["\x1b[27;2;956~", false, null],
	["\x1b[27;2;59~", false, null],
	["\x1b[27;1;59~", false, null],
	["\x1b[27;3;109~", false, null],
	// Kitty CSI <cp>;<mod>u without base-layout key
	["\x1b[956;3u", false, "\x1b[109;3u"],
	["\x1b[956;4u", false, "\x1b[109;4u"],
	["\x1b[967;5u", false, "\x1b[120;5u"],
	["\x1b[967;6u", false, "\x1b[120;6u"],
	["\x1b[967;5:1u", false, "\x1b[120;5:1u"],
	["\x1b[956:924;3u", false, "\x1b[109;3u"],
	["\x1b[59;3u", false, "\x1b[113;3u"],
	["\x1b[956;2u", false, null],
	["\x1b[59:58;2u", false, null],
	["\x1b[956::109;3u", false, null],
	["\x1b[956:924:109;3u", false, null],
	["\x1b[956;1u", false, null],
	["\x1b[59;1u", false, null],
	// macOS Option chars (on and off; ß and ≈ excluded as submit/discard)
	["\u00b5", true, "\x1bm"],
	["\u00f8", true, "\x1bo"],
	["\u00ac", true, "\x1bl"],
	["\u2211", true, "\x1bw"],
	["\u02da", true, "\x1bk"],
	["\u0153", true, "\x1bq"],
	["\u00a9", true, "\x1bg"],
	["\u2020", true, "\x1bt"],
	["\u221a", true, "\x1bv"],
	["\u00df", true, null],
	["\u2248", true, null],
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
