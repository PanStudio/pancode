// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The herdr configuration PanCode's private pane host runs under.
 *
 * PanCode never edits the operator's own herdr config. The private host reads its
 * config from the path the platform layout chose (src/domains/panes/workspace/
 * platform.ts), so an operator who already uses herdr keeps their keys, theme
 * and sessions exactly as they were, and everybody else gets a pane host that
 * looks and reads like part of PanCode without having configured anything.
 *
 * The file is PanCode's output, not a place to keep edits. It is rewritten on
 * every launch, and again by the PanCode in the pane when the operator changes
 * the output style; `pancode-workspace.json` beside it records that a PanCode
 * launch wrote this config.
 */

import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { OutputStyle } from "../../../core/defaults.js";
import { sha256Hex } from "../../../core/hash.js";
import { safeResourceWrite } from "../../../core/safe-resource-write.js";
import { terminalBackground } from "../../../core/terminal-background.js";
import { roleHex, type SemanticRole } from "../../../core/theme-roles.js";
import type { ThemeBackground } from "../../../core/theme-token-hex.js";
import { pancodeHostSessionOf } from "./exit-marker.js";
import { type MuxHostPlatform, muxHostPlatform, type PaneShellSettings } from "./platform.js";

export interface WorkspaceTerminalSize {
	columns: number;
	rows: number;
}

interface WorkspaceConfigInput {
	shell: PaneShellSettings;
	outputStyle: OutputStyle;
	/** Outer terminal dimensions so herdr spawns the first pane at the real size before the client attaches. */
	terminalSize?: WorkspaceTerminalSize;
}

function validTerminalSize(size: WorkspaceTerminalSize | undefined): WorkspaceTerminalSize | null {
	if (size === undefined) return null;
	const { columns, rows } = size;
	return Number.isInteger(columns) && columns > 0 && Number.isInteger(rows) && rows > 0 ? { columns, rows } : null;
}

/** The prefix for PanCode's private pane host: tmux's and herdr's own default. */
const PREFIX = "ctrl+b";

/**
 * herdr's own screens, which belong to herdr's UX rather than to PanCode's panes:
 * its help and settings, workspace and worktree management, the goto picker,
 * config reload, notification jumps and the host sidebar toggle. PanCode drives
 * those surfaces itself. Detach, pane and tab keys, copy mode and scrollback
 * editing stay bound.
 */
const UNBOUND_KEYS = [
	"help",
	"settings",
	"new_workspace",
	"new_worktree",
	"open_worktree",
	"remove_worktree",
	"rename_workspace",
	"close_workspace",
	"workspace_picker",
	"goto",
	"reload_config",
	"open_notification_target",
	"toggle_sidebar",
] as const;

/** Pane chrome per PanCode output style: compact stays bare, detailed frames everything. */
const CHROME: Readonly<
	Record<
		OutputStyle,
		{ borders: "auto" | "always" | "off"; outer: boolean; gaps: boolean; labels: boolean; scrollbars: boolean }
	>
> = {
	compact: { borders: "auto", outer: false, gaps: false, labels: false, scrollbars: false },
	standard: { borders: "auto", outer: false, gaps: true, labels: true, scrollbars: true },
	detailed: { borders: "always", outer: true, gaps: true, labels: true, scrollbars: true },
};

const toml = (value: string): string => JSON.stringify(value);

/**
 * PanCode's palette as a `[theme.custom]` block for PanCode's managed pane host
 * config, drawn for the terminal background PanCode detected (dark when unknown).
 */
function renderHerdrThemeBlock(background: ThemeBackground = terminalBackground() ?? "dark"): string {
	const hex = (role: SemanticRole) => roleHex(role, background);
	return `[theme.custom]
accent = "${hex("selectedOption")}"
green = "${hex("success")}"
red = "${hex("error")}"
yellow = "${hex("warning")}"
selection_bg = "${hex("selectionBackground")}"
active_row_bg = "${hex("raisedSurface")}"
`;
}

/**
 * The managed config, as text.
 *
 * Update checks are off because the binary is PanCode's pin: herdr offering to
 * replace itself would move the host off the version PanCode was verified
 * against. Onboarding, sounds, agent resumption, the host sidebar toggle and
 * the narrow mobile switcher are off because PanCode owns app chrome and
 * Settings. Mouse capture stays on so top process tabs, pane focus and split
 * dividers keep working.
 */
export function renderWorkspaceConfig(input: WorkspaceConfigInput): string {
	const chrome = CHROME[input.outputStyle];
	const size = validTerminalSize(input.terminalSize);
	const serverBlock = size === null ? "" : `\n[server]\nheadless_cols = ${size.columns}\nheadless_rows = ${size.rows}\n`;
	const terminal = [
		"[terminal]",
		...(input.shell.defaultShell === null ? [] : [`default_shell = ${toml(input.shell.defaultShell)}`]),
		`shell_mode = ${toml(input.shell.shellMode)}`,
	];
	return `# Written by PanCode for its private pane host. Edits here are overwritten.
# Your own herdr config and sessions are never touched.
onboarding = false

[update]
version_check = false
manifest_check = false

[session]
resume_agents_on_restore = false
${serverBlock}
${terminal.join("\n")}

[keys]
prefix = ${toml(PREFIX)}
${UNBOUND_KEYS.map((key) => `${key} = ""`).join("\n")}

[ui]
window_title = "PanCode: {workspace}"
prompt_new_tab_name = false
hide_tab_bar_when_single_tab = true
sidebar_start_collapsed = true
sidebar_collapsed_mode = "hidden"
mobile_width_threshold = 0
mouse_capture = true
pane_borders = ${toml(chrome.borders)}
pane_outer_borders = ${chrome.outer}
pane_gaps = ${chrome.gaps}
show_agent_labels_on_pane_borders = ${chrome.labels}
pane_scrollbars = ${chrome.scrollbars}

[ui.toast]
delivery = "off"

[ui.sound]
enabled = false

[theme]
name = "terminal"

${renderHerdrThemeBlock()}`;
}

function launchInputsPath(configPath: string): string {
	return join(dirname(configPath), "pancode-workspace.json");
}

function loadedConfigHashPath(configPath: string): string {
	return join(dirname(configPath), "config-loaded.sha256");
}

function readTextOrNull(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

/** Whether the live host for `configPath` is recorded as having loaded these exact config bytes. */
export function isWorkspaceConfigLoaded(configPath: string, configHash: string): boolean {
	return readTextOrNull(loadedConfigHashPath(configPath))?.trim() === configHash;
}

/** Record that the live host for `configPath` started on or successfully reloaded these config bytes. */
export function recordLoadedWorkspaceConfig(configPath: string, configHash: string): void {
	safeResourceWrite(loadedConfigHashPath(configPath), `${configHash}\n`, { mode: 0o600 });
}

/** Drop any loaded-config record, e.g. before starting a fresh server or after rewriting `config.toml`. */
export function clearLoadedWorkspaceConfig(configPath: string): void {
	rmSync(loadedConfigHashPath(configPath), { force: true });
}

/**
 * Write the managed config and the launch inputs a later re-render needs. Atomic, because a host starting or reloading
 * while another launcher rewrites this must read the whole file or the previous whole file; identical bytes are left
 * alone. Returns the SHA-256 digest of the config bytes on disk.
 */
export function writeWorkspaceConfig(configPath: string, input: WorkspaceConfigInput): string {
	const configText = renderWorkspaceConfig(input);
	const configHash = sha256Hex(configText);
	if (readTextOrNull(configPath) !== configText) {
		clearLoadedWorkspaceConfig(configPath);
		safeResourceWrite(configPath, configText, { mode: 0o644 });
	}
	const size = validTerminalSize(input.terminalSize);
	const inputsPath = launchInputsPath(configPath);
	const inputsText = `${JSON.stringify(
		{ version: 1, outputStyle: input.outputStyle, ...(size !== null ? { terminalSize: size } : {}) },
		null,
		2,
	)}\n`;
	if (readTextOrNull(inputsPath) !== inputsText) safeResourceWrite(inputsPath, inputsText, { mode: 0o600 });
	return configHash;
}

/**
 * Re-render the managed config for a new output style. False when the launch
 * inputs file is missing or unreadable, in which case the config is left as it
 * is rather than overwritten.
 */
export function rerenderWorkspaceConfig(
	configPath: string,
	shell: PaneShellSettings,
	outputStyle: OutputStyle,
): boolean {
	let terminalSize: WorkspaceTerminalSize | undefined;
	try {
		const parsed = JSON.parse(readFileSync(launchInputsPath(configPath), "utf8")) as {
			version?: unknown;
			terminalSize?: { columns?: unknown; rows?: unknown };
		} | null;
		if (parsed === null || typeof parsed !== "object" || parsed.version !== 1) return false;
		const cols = parsed.terminalSize?.columns;
		const rows = parsed.terminalSize?.rows;
		if (typeof cols === "number" && typeof rows === "number") {
			terminalSize = validTerminalSize({ columns: cols, rows }) ?? undefined;
		}
	} catch {
		return false;
	}
	writeWorkspaceConfig(configPath, {
		shell,
		outputStyle,
		...(terminalSize !== undefined ? { terminalSize } : {}),
	});
	return true;
}

/**
 * Called by the PanCode inside its own private host when the output style
 * changes: re-render the host's config for the new style and make the server
 * re-read it, so pane chrome follows the style without a restart. Anywhere
 * else (a plain terminal, the operator's own herdr) it does nothing and
 * returns false.
 */
export async function reloadHostChrome(
	outputStyle: OutputStyle,
	reload: () => Promise<void>,
	env: NodeJS.ProcessEnv = process.env,
	platform: MuxHostPlatform = muxHostPlatform(),
): Promise<boolean> {
	const session = pancodeHostSessionOf(env.HERDR_SOCKET_PATH);
	if (session === null) return false;
	const layout = platform.hostLayout({ session, env });
	// The layout must name the socket this pane is on, or the config it points
	// at belongs to some other host.
	if (layout.socketPath !== env.HERDR_SOCKET_PATH) return false;
	if (!rerenderWorkspaceConfig(layout.configPath, layout.shell, outputStyle)) return false;
	await reload();
	return true;
}
