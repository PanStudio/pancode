// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Quick interactive user shell pane in local PanTerm (`Alt+~`): splits Panos's own tiled pane 50/50
 * to the right when wider than tall, or below otherwise, running the user's shell in Panos's cwd.
 */

import { userInfo } from "node:os";
import { errorText } from "../core/type-guards.js";
import { isKeyRelease, isKeyRepeat, type KeyId } from "../engine/tui.js";
import { isManagedRemoteTabSession } from "../lib/herdr/remote-tab-host.js";
import {
	isPantermControlAvailable,
	isPantermDecimalPaneId,
	layoutPantermPanes,
	PANTERM_PANE_ENV,
	PANTERM_REMOTE_ENV,
	placePantermPane,
} from "../lib/panterm/control.js";
import { pantermTabLaunch } from "../lib/panterm/thread-tabs.js";
import { directPantermWorkspacePaneId } from "../lib/panterm/workspace-recovery.js";

const BRACKETED_PASTE_START = `${String.fromCharCode(27)}[200~`;
const NOTICE_KEY = "panterm:shell";
const PANTERM_SHELL_KEYS: ReadonlyArray<KeyId> = ["alt+~", "alt+`", "alt+shift+`", "alt+shift+~"];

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

/** Single-flight `Alt+~` shortcut handler that opens a focused 50/50 interactive user shell pane in local PanTerm. */
export function createPantermShellShortcut(deps: {
	readonly canHandle: () => boolean;
	readonly matchesKey: (data: string, keyId: KeyId) => boolean;
	readonly getCwd: () => string;
	readonly notify: (level: "info" | "warning" | "error", text: string, key?: string) => void;
}): {
	readonly handleInput: (data: string) => { readonly consume: true } | undefined;
	readonly dispose: () => void;
} {
	let inFlight = false;
	let disposed = false;

	const openPane = async (): Promise<void> => {
		inFlight = true;
		try {
			const env = process.env;
			const platform = process.platform;
			const target = resolveTargetPane(env);
			if (!target.ok) {
				if (!disposed) deps.notify("warning", target.error, NOTICE_KEY);
				return;
			}

			const controlOptions = { env, platform };
			const layout = await layoutPantermPanes(controlOptions);
			if (disposed) return;
			if (!layout.ok) {
				deps.notify(layout.kind === "unavailable" ? "warning" : "error", layout.error, NOTICE_KEY);
				return;
			}

			const selfRect = layout.panes.find((pane) => pane.paneId === target.paneId);
			if (!selfRect || selfRect.width <= 0 || selfRect.height <= 0) {
				deps.notify(
					"warning",
					`Could not open shell pane: PanTerm pane ${target.paneId} was not found in the active layout.`,
					NOTICE_KEY,
				);
				return;
			}

			const direction = selfRect.width > selfRect.height ? "right" : "down";
			const rawCwd = deps.getCwd().trim();
			const targetCwd = rawCwd.length > 0 ? rawCwd : process.cwd();
			const shell = resolveUserShell(env, platform);
			// `place-pane` splits reject any non-empty title (`0010-control.patch`), so omit `title` and any ownership tag.
			const { program, args, cwd } = pantermTabLaunch(
				[],
				{ cwd: targetCwd, title: "" },
				{ env, platform, execPath: shell },
			);

			const placed = await placePantermPane(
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
			if (!disposed && !placed.ok) {
				deps.notify(placed.kind === "unavailable" ? "warning" : "error", placed.error, NOTICE_KEY);
			}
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
			if (!inFlight) void openPane();
			return { consume: true };
		},
		dispose(): void {
			disposed = true;
		},
	};
}
