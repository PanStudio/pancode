// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The host PanCode draws into: PanTerm (PanCode's own terminal), an operator's herdr pane, or neither. One owner for
 * those signals, so keys, pictures and links agree about where PanCode runs.
 *
 * PanTerm is recognized by `TERM_PROGRAM=PanTerm`, or by its XTVERSION reply (`PanTerm <version>`), which the startup
 * probe asks for and which reaches PanCode where the variable does not, across `wsl.exe` or SSH. herdr overwrites
 * `TERM_PROGRAM` in its panes and answers XTVERSION and private modes itself, so inside herdr PanTerm is not seen.
 *
 * A leaf with no I/O: the probe in terminal-background.ts reports the XTVERSION reply here.
 */

import type { PancodeSettings } from "./config.js";
import { detectEditorTerminal } from "./editor-terminal.js";
import { MAX_FRAME_RATE, MIN_FRAME_RATE } from "./frame-clock.js";

type Env = Readonly<Record<string, string | undefined>>;

/** PanTerm's product name: its `TERM_PROGRAM` and the first word of its XTVERSION reply. */
const PANTERM = "PanTerm";

/**
 * One-launch marker set only by PanCode's window launcher (desktop entry, macOS app, Start Menu launcher, and WSL
 * window shell) so a newly opened PanCode window lands on Home without trusting an inherited `TERM_PROGRAM=PanTerm`.
 * Consumed and deleted from `process.env` at boot and never forwarded to panes, tool commands, or restart handoffs.
 */
export const LAUNCHER_WINDOW_ENV = "PANCODE_LAUNCHER_WINDOW";

export interface TerminalHost {
	/** How PanTerm was recognized, or null when PanCode does not draw into PanTerm. */
	readonly panterm: string | null;
	/** How herdr was recognized, or null outside a herdr pane. */
	readonly herdr: string | null;
	/** True when this process booted straight into Panos at the home folder in a PanTerm launcher window. */
	readonly homeSession: boolean;
}

/** The image protocols pi-tui draws with; null draws pictures as text. */
type ImageProtocol = "kitty" | "iterm2" | null;

/**
 * The paths of the setting values a host supplies, and the origin the settings center names for them. PanTerm's: the
 * fullscreen transcript and a frame rate equal to its monitor's refresh rate (maintainer 2026-12-06, Q1 option A).
 */
export type HostSettingOrigin = "panterm";
type HostInterfaceValues = {
	"interface.mode"?: "fullscreen";
	"interface.frameRate"?: number;
};

/**
 * PanTerm's refresh report: PanCode sets this private mode (`CSI ? 7701 h`) once it knows it draws into PanTerm, and
 * PanTerm answers `CSI ? 7701 ; <millihertz> n` at once and again whenever the refresh rate of the monitor its window
 * is on changes; 0 millihertz when the platform does not say. Agreed with the PanTerm lane (u54), 2026-12-06.
 */
export const PANTERM_REFRESH_MODE = 7701;

/**
 * PanTerm's refresh ticks: each `CSI ? 7702 h` leases 250 ms of them, one `CSI ? 7702 ; <refresh count> n` just after
 * every refresh of its window, and `CSI ? 7702 l` ends the lease. PanCode renews it only while it draws, so an idle
 * session has no ticks and one that dies cannot leave them running into the shell.
 */
export const PANTERM_TICK_MODE = 7702;

let reportedVersion: string | null = null;
let reportedRefreshMilliHertz: number | null = null;
let homeSessionActive = false;
const hostInterfaceListeners = new Set<() => void>();

/** Record whether this process booted directly into Panos at the home folder (PanTerm launcher window). */
export function reportHomeSession(active: boolean): void {
	homeSessionActive = active;
}

/** Record the terminal's XTVERSION reply (`<name> <version>`), as the startup probe read it. */
export function reportTerminalVersion(text: string): void {
	reportedVersion = text.trim();
}

/** Record PanTerm's refresh report, and tell the listeners when the frame rate PanTerm supplies changed. */
export function reportRefreshRate(milliHertz: number): void {
	const next = Number.isFinite(milliHertz) && milliHertz > 0 ? milliHertz : null;
	if (next === reportedRefreshMilliHertz) return;
	reportedRefreshMilliHertz = next;
	for (const listener of hostInterfaceListeners) listener();
}

/** Run `listener` whenever the host's interface values may have changed. Returns the unsubscribe. */
export function onHostInterfaceChange(listener: () => void): () => void {
	hostInterfaceListeners.add(listener);
	return () => {
		hostInterfaceListeners.delete(listener);
	};
}

/**
 * The monitor refresh rate PanTerm reported for this host, in millihertz, or null when unavailable or outside PanTerm.
 * It comes from PanTerm's `CSI ? 7701` report (live or startup probe).
 */
export function terminalRefreshMilliHertz(env: Env = process.env): number | null {
	return terminalHost(env).panterm === null ? null : reportedRefreshMilliHertz;
}

/**
 * What PanTerm supplies for interface settings no layer sets: the fullscreen transcript wherever PanCode draws into
 * PanTerm, and one frame per refresh of PanTerm's monitor (from live `CSI ? 7701` reports) within the frame clock's
 * range. `isSet` says whether a settings layer sets a path.
 */
export function hostInterfaceValues(isSet: (path: string) => boolean, env: Env = process.env): HostInterfaceValues {
	const host = terminalHost(env);
	if (host.panterm === null) return {};
	const values: HostInterfaceValues = {};
	if (!isSet("interface.mode")) values["interface.mode"] = "fullscreen";
	const refreshMilliHertz = terminalRefreshMilliHertz(env);
	if (!isSet("interface.frameRate") && refreshMilliHertz !== null) {
		const perSecond = Math.round(refreshMilliHertz / 1000);
		values["interface.frameRate"] = Math.min(MAX_FRAME_RATE, Math.max(MIN_FRAME_RATE, perSecond));
	}
	return values;
}

/** `settings` with the host's interface values in place of the defaults no layer overrode. Never saved. */
export function withHostInterface(
	settings: PancodeSettings,
	isSet: (path: string) => boolean,
	env: Env = process.env,
): PancodeSettings {
	const values = hostInterfaceValues(isSet, env);
	const mode = values["interface.mode"];
	const frameRate = values["interface.frameRate"];
	if (mode === undefined && frameRate === undefined) {
		return settings;
	}
	return {
		...settings,
		interface: {
			...settings.interface,
			...(mode !== undefined ? { mode } : {}),
			...(frameRate !== undefined ? { frameRate } : {}),
		},
	};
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
	if (insideHerdr) return null;
	if (isPanTerm(env.TERM_PROGRAM)) return `TERM_PROGRAM=${PANTERM}`;
	if (reportedVersion !== null && isPanTerm(reportedVersion.split(" ")[0])) return `XTVERSION ${reportedVersion}`;
	return null;
}

export function terminalHost(env: Env = process.env): TerminalHost {
	const herdr = herdrSignal(env);
	const panterm = pantermSignal(env, herdr !== null);
	return { herdr, panterm, homeSession: panterm !== null && homeSessionActive };
}

/** Whether `env` runs inside a herdr pane (`TERM_PROGRAM=herdr` or truthy `HERDR_ENV`). */
export function isInsideHerdr(env: Env = process.env): boolean {
	return herdrSignal(env) !== null;
}

/** Coordinates of the operator's herdr pane this PanCode runs in. */
export interface OuterHerdrCoords {
	readonly socketPath: string;
	readonly paneId: string;
}

const MANAGED_HERDR_SOCKET_RE = /(?:^|[/\\])herdr[/\\]sessions[/\\]pc-([a-z0-9]{12,24})[/\\]herdr\.sock$/u;

/** Non-null when this process sits in an operator's herdr pane that it can report its state to. */
export function outerHerdrCoords(env: Env = process.env): OuterHerdrCoords | null {
	const socketPath = env.HERDR_SOCKET_PATH;
	const paneId = env.HERDR_PANE_ID;
	return env.HERDR_ENV === "1" && socketPath && paneId ? { socketPath, paneId } : null;
}

/**
 * Ref of a PanCode-managed private herdr pane (`pc-<ref>`), or null for ordinary terminals and user herdr panes.
 */
export function managedHerdrRef(env: Env = process.env): string | null {
	const coords = outerHerdrCoords(env);
	if (coords === null) return null;
	return MANAGED_HERDR_SOCKET_RE.exec(coords.socketPath)?.[1] ?? null;
}

const NON_KITTY_ENV = ["VSCODE_INJECTION", "VSCODE_IPC_HOOK_CLI", "WT_SESSION", "WT_PROFILE_ID"] as const;
const KITTY_ENV = [
	"KITTY_WINDOW_ID",
	"KITTY_INSTALLATION_DIR",
	"KITTY_PID",
	"GHOSTTY_RESOURCES_DIR",
	"WEZTERM_PANE",
	"WEZTERM_EXECUTABLE",
	"WARP_SESSION_ID",
	"WARP_TERMINAL_SESSION_UUID",
] as const;

/**
 * Whether this PanCode was started directly by PanCode's window launcher: carries the one-launch
 * `PANCODE_LAUNCHER_WINDOW=1` marker outside any pane host, multiplexer, editor integrated terminal (VS Code,
 * JetBrains, Zed), or SSH session. Inherited `TERM_PROGRAM=PanTerm` alone never qualifies, so a shell or plain
 * project launch inside or beneath a PanCode window skips Home. `env` is always the caller's, so a test run from a
 * PanCode window cannot leak its own variables in.
 */
export function isLauncherWindow(env: Env): boolean {
	if (herdrSignal(env) !== null) return false;
	if (env.TMUX || env.ZELLIJ || env.STY) return false;
	if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
	if (detectEditorTerminal(env) !== null) return false;
	return env[LAUNCHER_WINDOW_ENV] === "1";
}

/**
 * Read and immediately delete the one-launch window marker from `env` so only the launched PanCode process observes
 * it and no child shell, tool command, or `/restart` handoff inherits it.
 */
export function consumeLauncherWindowMarker(env: NodeJS.ProcessEnv = process.env): boolean {
	const active = isLauncherWindow(env);
	Reflect.deleteProperty(env, LAUNCHER_WINDOW_ENV);
	return active;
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
	if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT || detectEditorTerminal(env) !== null) return false;
	if (NON_KITTY_ENV.some((key) => Boolean(env[key]?.trim()))) return false;
	return KITTY_ENV.some((key) => Boolean(env[key]?.trim()));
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
