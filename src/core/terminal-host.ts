// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The host PanCode draws into: PanTerm (PanCode's own terminal), herdr (the pane host), both (herdr inside a PanTerm
 * window), or neither. One owner for those signals, so keys, pictures and links agree about where PanCode runs.
 *
 * PanTerm is recognized by `TERM_PROGRAM=PanTerm`, or by its XTVERSION reply (`PanTerm <version>`), which the startup
 * probe asks for and which reaches PanCode where the variable does not, across `wsl.exe` or SSH. herdr overwrites
 * `TERM_PROGRAM` in its panes and answers XTVERSION itself, so inside herdr PanTerm is known only from
 * `PANCODE_OUTER_TERMINAL`, which PanCode's pane launcher hands to the session it starts when it opens herdr in a
 * PanTerm window, and which every PanCode that session opens in a pane inherits.
 *
 * A leaf with no I/O: the probe in terminal-background.ts reports the XTVERSION reply here.
 */

import { detectEditorTerminal } from "./editor-terminal.js";

type Env = Readonly<Record<string, string | undefined>>;

/** PanTerm's product name: its `TERM_PROGRAM` and the first word of its XTVERSION reply. */
const PANTERM = "PanTerm";
const OUTER_TERMINAL_VAR = "PANCODE_OUTER_TERMINAL";

export interface TerminalHost {
	/** How PanTerm was recognized, or null when PanCode does not draw into PanTerm. */
	readonly panterm: string | null;
	/** How herdr was recognized, or null outside a herdr pane. */
	readonly herdr: string | null;
}

/** The image protocols pi-tui draws with; null draws pictures as text. */
type ImageProtocol = "kitty" | "iterm2" | null;

let reportedVersion: string | null = null;

/** Record the terminal's XTVERSION reply (`<name> <version>`), as the startup probe read it. */
export function reportTerminalVersion(text: string): void {
	reportedVersion = text.trim();
}

function isPanTerm(name: string | undefined): boolean {
	return (name ?? "").trim().toLowerCase() === PANTERM.toLowerCase();
}

function herdrSignal(env: Env): string | null {
	const herdrEnv = (env.HERDR_ENV ?? "").trim().toLowerCase();
	if (herdrEnv.length > 0 && herdrEnv !== "0" && herdrEnv !== "false") return "HERDR_ENV";
	return (env.TERM_PROGRAM ?? "").trim().toLowerCase() === "herdr" ? "TERM_PROGRAM=herdr" : null;
}

function pantermSignal(env: Env, insideHerdr: boolean): string | null {
	if (insideHerdr) return isPanTerm(env[OUTER_TERMINAL_VAR]) ? `${OUTER_TERMINAL_VAR}=${PANTERM}` : null;
	if (isPanTerm(env.TERM_PROGRAM)) return `TERM_PROGRAM=${PANTERM}`;
	if (reportedVersion !== null && isPanTerm(reportedVersion.split(" ")[0])) return `XTVERSION ${reportedVersion}`;
	return null;
}

export function terminalHost(env: Env = process.env): TerminalHost {
	const herdr = herdrSignal(env);
	return { herdr, panterm: pantermSignal(env, herdr !== null) };
}

/** Whether `env` runs inside a herdr pane (`TERM_PROGRAM=herdr` or truthy `HERDR_ENV`). */
export function isInsideHerdr(env: Env = process.env): boolean {
	return herdrSignal(env) !== null;
}

/**
 * What PanCode's pane launcher hands the session it starts in herdr about the window herdr runs in. Empty unless that
 * window is PanTerm, which herdr's panes cannot see for themselves.
 */
export function outerTerminalHandover(env: Env = process.env): Record<string, string> {
	return terminalHost(env).panterm !== null ? { [OUTER_TERMINAL_VAR]: PANTERM } : {};
}

function hasEnvValue(value: string | undefined): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Whether the terminal hosting herdr is known to display Kitty graphics forwarded from a pane. herdr's embedded
 * `libghostty` answers Kitty queries itself, while herdr only forwards placements to outer terminals that speak Kitty;
 * Windows Terminal, VS Code, SSH sessions, and unknown terminals leave reserved rows blank.
 *
 * herdr strips `KITTY_WINDOW_ID`, `WEZTERM_PANE`, and `WT_SESSION` when spawning panes, so sibling signals that survive
 * pane spawn are checked too while explicit non-Kitty hosts (`WT_SESSION`, `WT_PROFILE_ID`, editor terminals) and
 * remote sessions are rejected. PanTerm draws Kitty graphics.
 */
function herdrOuterTerminalSupportsKitty(env: Env): boolean {
	// The SSH check `open-browser.ts` `isSshSession` makes, inlined: this module runs before the first frame and
	// stays off that module's process-spawning import closure.
	if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
	if (isPanTerm(env[OUTER_TERMINAL_VAR])) return true;
	if (detectEditorTerminal(env) !== null) return false;
	if (
		hasEnvValue(env.VSCODE_INJECTION) ||
		hasEnvValue(env.VSCODE_IPC_HOOK_CLI) ||
		hasEnvValue(env.WT_SESSION) ||
		hasEnvValue(env.WT_PROFILE_ID)
	) {
		return false;
	}
	return (
		hasEnvValue(env.KITTY_WINDOW_ID) ||
		hasEnvValue(env.KITTY_INSTALLATION_DIR) ||
		hasEnvValue(env.KITTY_PID) ||
		hasEnvValue(env.GHOSTTY_RESOURCES_DIR) ||
		hasEnvValue(env.WEZTERM_PANE) ||
		hasEnvValue(env.WEZTERM_EXECUTABLE) ||
		hasEnvValue(env.WARP_SESSION_ID) ||
		hasEnvValue(env.WARP_TERMINAL_SESSION_UUID)
	);
}

/**
 * The image protocol that reaches the screen, given the one pi-tui detected from the environment. Inside herdr pi-tui
 * reports Kitty because herdr answers Kitty queries itself, so a picture shows only when the terminal around herdr
 * draws it. PanTerm draws Kitty graphics, which pi-tui cannot tell from `TERM_PROGRAM=PanTerm`. A `PI_IMAGE_PROTOCOL`
 * override is the caller's to honour before asking.
 */
export function hostImageProtocol(detected: ImageProtocol, env: Env = process.env): ImageProtocol {
	const host = terminalHost(env);
	if (host.herdr !== null) return detected !== null && herdrOuterTerminalSupportsKitty(env) ? detected : null;
	return host.panterm !== null ? "kitty" : detected;
}

/**
 * Whether OSC 8 hyperlinks reach the screen, given what pi-tui detected from the environment. PanTerm draws them, which
 * pi-tui cannot tell from `TERM_PROGRAM=PanTerm`; inside herdr pi-tui already knows herdr forwards them. A
 * `PI_HYPERLINKS` override is the caller's to honour before asking.
 */
export function hostHyperlinks(detected: boolean, env: Env = process.env): boolean {
	return detected || terminalHost(env).panterm !== null;
}
