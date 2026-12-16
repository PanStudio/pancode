// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Quick interactive user shell pane in local PanTerm (`Alt+~`): toggles a 50/50 split beside
 * Panos's own tiled pane (to the right when wider than tall, or below otherwise), parking it when
 * hidden so the shell keeps running without restarting.
 */

import { userInfo } from "node:os";
import { errorText } from "../core/type-guards.js";
import { isKeyRelease, isKeyRepeat, type KeyId } from "../engine/tui.js";
import { isManagedRemoteTabSession } from "../lib/herdr/remote-tab-host.js";
import {
	closePantermSurface,
	focusPantermTab,
	isPantermControlAvailable,
	isPantermDecimalPaneId,
	layoutPantermPanes,
	listPantermWindow,
	PANTERM_PANE_ENV,
	PANTERM_REMOTE_ENV,
	type PantermControlOptions,
	placePantermPane,
} from "../lib/panterm/control.js";
import type { PantermSplitDirection, PantermSurface } from "../lib/panterm/control-types.js";
import { pantermTabLaunch } from "../lib/panterm/thread-tabs.js";
import { directPantermWorkspacePaneId } from "../lib/panterm/workspace-recovery.js";

const BRACKETED_PASTE_START = `${String.fromCharCode(27)}[200~`;
const NOTICE_KEY = "panterm:shell";
const PANTERM_SHELL_KEYS: ReadonlyArray<KeyId> = ["alt+~", "alt+`", "alt+shift+`", "alt+shift+~"];

/**
 * Tag for the quick shell pane: non-empty with `"shell"` as the second `/`-segment (not `"command"`),
 * so PanTerm closes it cleanly on exit 0, skips "Still running" on idle close, and TerminalRegistry
 * does not count it against Panos's owned-surface cap.
 */
function quickShellTag(targetPaneId: string): string {
	return `panterm/shell/${targetPaneId}`;
}

function findLiveQuickShell(
	surfaces: ReadonlyArray<PantermSurface>,
	tag: string,
	trackedPaneId: string | null,
): PantermSurface | null {
	const byTag = surfaces.find(
		(surface) => surface.kind === "pane" && surface.exited === undefined && surface.tag === tag,
	);
	if (byTag !== undefined) return byTag;
	if (trackedPaneId === null) return null;
	return (
		surfaces.find((surface) => surface.kind === "pane" && surface.exited === undefined && surface.id === trackedPaneId) ??
		null
	);
}

function isPaneHidden(pane: PantermSurface, surfaces: ReadonlyArray<PantermSurface>): boolean {
	if (pane.hidden === true) return true;
	return surfaces.some((surface) => surface.kind === "tab" && surface.id === pane.tabId && surface.hidden === true);
}

async function resolveSplitDirection(
	targetPaneId: string,
	controlOptions: PantermControlOptions,
): Promise<
	| { readonly ok: true; readonly direction: PantermSplitDirection }
	| { readonly ok: false; readonly level: "warning" | "error"; readonly error: string }
> {
	const layout = await layoutPantermPanes(controlOptions);
	if (!layout.ok) {
		return { ok: false, level: layout.kind === "unavailable" ? "warning" : "error", error: layout.error };
	}
	const selfRect = layout.panes.find((pane) => pane.paneId === targetPaneId);
	if (!selfRect || selfRect.width <= 0 || selfRect.height <= 0) {
		return {
			ok: false,
			level: "warning",
			error: `Could not open shell pane: PanTerm pane ${targetPaneId} was not found in the active layout.`,
		};
	}
	return { ok: true, direction: selfRect.width > selfRect.height ? "right" : "down" };
}

/**
 * Resolve an explicit interactive user shell executable for the host OS.
 * PanTerm's configured `[shell]` starts PanCode, so an explicit shell prevents nesting another PanCode.
 */
function resolveUserShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
	if (platform === "win32") {
		const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim();
		return comspec && comspec.length > 0 ? comspec : "cmd.exe";
	}
	const fromEnv = env.SHELL?.trim();
	if (fromEnv && fromEnv.length > 0) return fromEnv;
	try {
		const fromPasswd = userInfo().shell?.trim();
		if (fromPasswd && fromPasswd.length > 0) return fromPasswd;
	} catch {
		// Fall back to the OS default shell when passwd lookup is unavailable.
	}
	return platform === "darwin" ? "/bin/zsh" : "/bin/sh";
}

function isRemoteSession(env: NodeJS.ProcessEnv): boolean {
	if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return true;
	const remoteToken = env[PANTERM_REMOTE_ENV];
	if (typeof remoteToken === "string" && remoteToken.trim().length > 0) return true;
	return isManagedRemoteTabSession(env);
}

function resolveTargetPane(
	env: NodeJS.ProcessEnv,
): { readonly ok: true; readonly paneId: string } | { readonly ok: false; readonly error: string } {
	if (isRemoteSession(env)) {
		return { ok: false, error: "Quick shell pane is only available in a local PanTerm window." };
	}
	if (process.stdout.isTTY !== true || !isPantermControlAvailable(env)) {
		return { ok: false, error: "Quick shell pane requires a local PanTerm window." };
	}
	const paneId = directPantermWorkspacePaneId(env);
	if (paneId === null) {
		const rawPane = env[PANTERM_PANE_ENV];
		if (typeof rawPane !== "string" || !isPantermDecimalPaneId(rawPane)) {
			return { ok: false, error: "Could not open shell pane: PanTerm pane id is missing." };
		}
		return { ok: false, error: "Quick shell pane requires a direct local PanTerm pane." };
	}
	return { ok: true, paneId };
}

/** Single-flight `Alt+~` shortcut handler that toggles or closes a focused 50/50 interactive user shell pane in local PanTerm. */
export function createPantermShellShortcut(deps: {
	readonly canHandle: () => boolean;
	readonly matchesKey: (data: string, keyId: KeyId) => boolean;
	readonly getCwd: () => string;
	readonly notify: (level: "info" | "warning" | "error", text: string, key?: string) => void;
}): {
	readonly handleInput: (data: string) => { readonly consume: true } | undefined;
	readonly toggle: () => void;
	readonly close: () => void;
	readonly dispose: () => void;
} {
	let inFlight = false;
	let disposed = false;
	let trackedPaneId: string | null = null;

	const togglePane = async (): Promise<void> => {
		inFlight = true;
		try {
			const env = process.env;
			const platform = process.platform;
			const target = resolveTargetPane(env);
			if (!target.ok) {
				if (!disposed) deps.notify("warning", target.error, NOTICE_KEY);
				return;
			}

			const controlOptions: PantermControlOptions = { env, platform };
			const tag = quickShellTag(target.paneId);
			const listed = await listPantermWindow(controlOptions);
			if (disposed) return;
			if (!listed.ok) {
				deps.notify(listed.kind === "unavailable" ? "warning" : "error", listed.error, NOTICE_KEY);
				return;
			}

			const existing = findLiveQuickShell(listed.surfaces, tag, trackedPaneId);
			if (existing !== null) {
				trackedPaneId = existing.id;
				if (!isPaneHidden(existing, listed.surfaces)) {
					const parked = await placePantermPane({ source: existing.id, where: "parked", focus: false }, controlOptions);
					if (disposed) return;
					if (!parked.ok) {
						deps.notify(parked.kind === "unavailable" ? "warning" : "error", parked.error, NOTICE_KEY);
						return;
					}
					const focused = await focusPantermTab(target.paneId, controlOptions);
					if (!disposed && !focused.ok) {
						deps.notify(focused.kind === "unavailable" ? "warning" : "error", focused.error, NOTICE_KEY);
					}
					return;
				}

				const split = await resolveSplitDirection(target.paneId, controlOptions);
				if (disposed) return;
				if (!split.ok) {
					deps.notify(split.level, split.error, NOTICE_KEY);
					return;
				}
				const restored = await placePantermPane(
					{
						source: existing.id,
						where: split.direction,
						target: target.paneId,
						ratio: 0.5,
						focus: true,
					},
					controlOptions,
				);
				if (!disposed && !restored.ok) {
					deps.notify(restored.kind === "unavailable" ? "warning" : "error", restored.error, NOTICE_KEY);
				}
				return;
			}

			trackedPaneId = null;
			const split = await resolveSplitDirection(target.paneId, controlOptions);
			if (disposed) return;
			if (!split.ok) {
				deps.notify(split.level, split.error, NOTICE_KEY);
				return;
			}

			const rawCwd = deps.getCwd().trim();
			const targetCwd = rawCwd.length > 0 ? rawCwd : process.cwd();
			const shell = resolveUserShell(env, platform);
			// `place-pane` splits reject any non-empty title (`0010-control.patch`), so omit `title`.
			const { program, args, cwd } = pantermTabLaunch(
				[],
				{ cwd: targetCwd, title: "" },
				{ env, platform, execPath: shell },
			);

			const placed = await placePantermPane(
				{
					source: "new",
					where: split.direction,
					target: target.paneId,
					ratio: 0.5,
					focus: true,
					launch: { cwd, program, args, tag },
				},
				controlOptions,
			);
			if (disposed) return;
			if (!placed.ok) {
				deps.notify(placed.kind === "unavailable" ? "warning" : "error", placed.error, NOTICE_KEY);
				return;
			}
			trackedPaneId = placed.paneId;
		} catch (error) {
			if (!disposed) deps.notify("error", errorText(error), NOTICE_KEY);
		} finally {
			inFlight = false;
		}
	};

	const closePane = async (): Promise<void> => {
		inFlight = true;
		try {
			const env = process.env;
			const platform = process.platform;
			const target = resolveTargetPane(env);
			if (!target.ok) {
				if (!disposed) deps.notify("warning", target.error, NOTICE_KEY);
				return;
			}

			const controlOptions: PantermControlOptions = { env, platform };
			const tag = quickShellTag(target.paneId);
			const listed = await listPantermWindow(controlOptions);
			if (disposed) return;
			if (!listed.ok) {
				deps.notify(listed.kind === "unavailable" ? "warning" : "error", listed.error, NOTICE_KEY);
				return;
			}

			const existing =
				findLiveQuickShell(listed.surfaces, tag, trackedPaneId) ??
				listed.surfaces.find(
					(surface) =>
						surface.kind === "pane" && (surface.tag === tag || (trackedPaneId !== null && surface.id === trackedPaneId)),
				) ??
				null;
			if (existing === null) {
				trackedPaneId = null;
				deps.notify("info", "No quick shell is open.", NOTICE_KEY);
				return;
			}

			const closed = await closePantermSurface(existing.id, controlOptions);
			if (disposed) return;
			if (!closed.ok) {
				deps.notify(closed.kind === "unavailable" ? "warning" : "error", closed.error, NOTICE_KEY);
				return;
			}
			if (trackedPaneId === existing.id) trackedPaneId = null;
		} catch (error) {
			if (!disposed) deps.notify("error", errorText(error), NOTICE_KEY);
		} finally {
			inFlight = false;
		}
	};

	return {
		handleInput(data: string): { readonly consume: true } | undefined {
			if (
				disposed ||
				!deps.canHandle() ||
				data.length === 0 ||
				data.includes(BRACKETED_PASTE_START) ||
				isKeyRelease(data) ||
				isKeyRepeat(data) ||
				!PANTERM_SHELL_KEYS.some((keyId) => deps.matchesKey(data, keyId))
			) {
				return undefined;
			}
			if (!inFlight) void togglePane();
			return { consume: true };
		},
		toggle(): void {
			if (!disposed && !inFlight) void togglePane();
		},
		close(): void {
			if (!disposed && !inFlight) void closePane();
		},
		dispose(): void {
			disposed = true;
		},
	};
}
