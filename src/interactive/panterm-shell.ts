// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Quick interactive user shell pane in local PanTerm (`Alt+~`): splits Panos's own tiled pane 50/50
 * to the right when wider than tall, or below otherwise, running the user's shell in Panos's cwd.
 */

import { userInfo } from "node:os";
import { errorText } from "../core/type-guards.js";
import { isKeyRelease, isKeyRepeat, type KeyId, matchesKey } from "../engine/tui.js";
import { isManagedRemoteTabSession } from "../lib/herdr/remote-tab-host.js";
import {
	isPantermControlAvailable,
	isPantermDecimalPaneId,
	layoutPantermPanes,
	PANTERM_PANE_ENV,
	PANTERM_REMOTE_ENV,
	type PantermControlOptions,
	placePantermPane,
} from "../lib/panterm/control.js";
import type {
	PantermControlErrorKind,
	PantermControlResult,
	PantermPaneRect,
	PantermPlaceRequest,
	PantermSplitDirection,
} from "../lib/panterm/control-types.js";
import { pantermTabLaunch } from "../lib/panterm/thread-tabs.js";
import { directPantermWorkspacePaneId } from "../lib/panterm/workspace-recovery.js";

const BRACKETED_PASTE_START = `${String.fromCharCode(27)}[200~`;
const PANTERM_SHELL_KEYS: ReadonlyArray<KeyId> = ["alt+~", "alt+`", "alt+shift+`", "alt+shift+~"];

export type PantermShellOpenErrorKind = PantermControlErrorKind | "remote" | "missing-target";

export type PantermShellOpenResult =
	| { readonly ok: true; readonly tabId: string; readonly paneId: string; readonly direction: PantermSplitDirection }
	| { readonly ok: false; readonly kind: PantermShellOpenErrorKind; readonly error: string };

export interface OpenPantermShellPaneOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly isTTY?: boolean;
	readonly getCwd?: () => string;
	readonly layoutPanes?: (
		options?: PantermControlOptions,
	) => Promise<PantermControlResult<{ panes: PantermPaneRect[] }>>;
	readonly placePane?: (
		input: PantermPlaceRequest,
		options?: PantermControlOptions,
	) => Promise<PantermControlResult<{ tabId: string; paneId: string }>>;
}

export interface PantermShellLauncherDeps extends OpenPantermShellPaneOptions {
	readonly notify: (level: "info" | "warning" | "error", text: string, key?: string) => void;
}

export interface PantermShellLauncher {
	/** Start opening one user shell pane asynchronously, ignoring duplicate calls while one is pending. */
	open(): Promise<PantermShellOpenResult> | null;
	isPending(): boolean;
	dispose(): void;
}

/** Match a fresh Alt+~ / Alt+` press (legacy ESC or Kitty CSI-u), rejecting unmodified keys, repeats, releases, and paste. */
export function isPantermShellShortcut(
	data: string,
	matchesKeyFn: (input: string, keyId: KeyId) => boolean = matchesKey,
): boolean {
	if (data.length === 0 || data.includes(BRACKETED_PASTE_START) || isKeyRelease(data) || isKeyRepeat(data)) {
		return false;
	}
	return PANTERM_SHELL_KEYS.some((keyId) => matchesKeyFn(data, keyId));
}

/** Wide panes split side-by-side (`right`); square or vertical panes split stacked (`down`). */
export function resolvePantermShellDirection(rect: Pick<PantermPaneRect, "width" | "height">): PantermSplitDirection {
	return rect.width > rect.height ? "right" : "down";
}

/**
 * Resolve an explicit interactive user shell executable for the host OS.
 * PanTerm's configured `[shell]` starts PanCode, so an explicit shell prevents nesting another PanCode.
 */
export function resolveUserShell(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform === "win32") {
		const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim();
		return comspec && comspec.length > 0 ? comspec : "cmd.exe";
	}
	const fromEnv = env.SHELL?.trim();
	if (fromEnv && fromEnv.length > 0) return fromEnv;
	if (platform === process.platform) {
		try {
			const fromPasswd = userInfo().shell?.trim();
			if (fromPasswd && fromPasswd.length > 0) return fromPasswd;
		} catch {
			// Fall back to the OS default shell when passwd lookup is unavailable.
		}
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
	isTTY: boolean,
):
	| { readonly ok: true; readonly paneId: string }
	| { readonly ok: false; readonly kind: "unavailable" | "remote" | "missing-target"; readonly error: string } {
	if (isRemoteSession(env)) {
		return { ok: false, kind: "remote", error: "Quick shell pane is only available in a local PanTerm window." };
	}
	if (!isTTY || !isPantermControlAvailable(env)) {
		return { ok: false, kind: "unavailable", error: "Quick shell pane requires a local PanTerm window." };
	}
	const paneId = directPantermWorkspacePaneId(env);
	if (paneId === null) {
		const rawPane = env[PANTERM_PANE_ENV];
		if (typeof rawPane !== "string" || !isPantermDecimalPaneId(rawPane)) {
			return { ok: false, kind: "missing-target", error: "Could not open shell pane: PanTerm pane id is missing." };
		}
		return { ok: false, kind: "unavailable", error: "Quick shell pane requires a direct local PanTerm pane." };
	}
	return { ok: true, paneId };
}

/** Query live PanTerm layout for this pane and open a focused 50/50 interactive user shell beside or below it. */
export async function openPantermShellPane(options: OpenPantermShellPaneOptions = {}): Promise<PantermShellOpenResult> {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const isTTY = options.isTTY ?? process.stdout.isTTY === true;
	const target = resolveTargetPane(env, isTTY);
	if (!target.ok) return target;

	const controlOptions: PantermControlOptions = { env, platform };
	const layoutPanes = options.layoutPanes ?? layoutPantermPanes;
	const layout = await layoutPanes(controlOptions);
	if (!layout.ok) return layout;

	const selfRect = layout.panes.find((pane) => pane.paneId === target.paneId);
	if (!selfRect || selfRect.width <= 0 || selfRect.height <= 0) {
		return {
			ok: false,
			kind: "missing-target",
			error: `Could not open shell pane: PanTerm pane ${target.paneId} was not found in the active layout.`,
		};
	}

	const direction = resolvePantermShellDirection(selfRect);
	const rawCwd = options.getCwd?.().trim();
	const targetCwd = rawCwd && rawCwd.length > 0 ? rawCwd : process.cwd();
	const shell = resolveUserShell(env, platform);
	// `place-pane` splits reject any non-empty title (`0010-control.patch`), so omit `title` and any ownership tag.
	const { program, args, cwd } = pantermTabLaunch([], { cwd: targetCwd, title: "" }, { env, platform, execPath: shell });

	const placePane = options.placePane ?? placePantermPane;
	const placed = await placePane(
		{
			source: "new",
			where: direction,
			target: target.paneId,
			ratio: 0.5,
			focus: true,
			launch: { cwd, program, args },
		},
		controlOptions,
	);
	if (!placed.ok) return placed;
	return { ok: true, tabId: placed.tabId, paneId: placed.paneId, direction };
}

/** Single-flight async launcher for the `Alt+~` quick shell shortcut, surfacing failures as TUI notices. */
export function createPantermShellLauncher(deps: PantermShellLauncherDeps): PantermShellLauncher {
	let inFlight: Promise<PantermShellOpenResult> | null = null;
	let disposed = false;

	return {
		open(): Promise<PantermShellOpenResult> | null {
			if (disposed || inFlight !== null) return null;
			const pending = openPantermShellPane(deps)
				.catch(
					(error: unknown): PantermShellOpenResult => ({
						ok: false,
						kind: "failed",
						error: errorText(error),
					}),
				)
				.then((result) => {
					if (!disposed && !result.ok) {
						const level =
							result.kind === "unavailable" || result.kind === "remote" || result.kind === "missing-target"
								? "warning"
								: "error";
						deps.notify(level, result.error, "panterm:shell");
					}
					return result;
				})
				.finally(() => {
					if (inFlight === pending) inFlight = null;
				});
			inFlight = pending;
			return pending;
		},
		isPending: () => inFlight !== null,
		dispose(): void {
			disposed = true;
		},
	};
}
