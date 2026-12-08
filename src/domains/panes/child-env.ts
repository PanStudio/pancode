// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The environment a PanCode that PanCode starts in a pane is given explicitly.
 *
 * A pane is spawned by the pane host's server, so without this it runs under
 * the environment that server was started with, which may be another terminal's
 * or an earlier launch's. A parent running against its own directories or with
 * a key exported in its shell would then open a peer that resolves the default
 * home, cannot see the key, and reads a different state directory from the one
 * the peer inbox is written under.
 *
 * Only what decides where PanCode keeps its files and how its configured connections
 * authenticate is passed: PanCode's own variables, the temp and XDG base
 * directories when the parent defines them, and the credential variables its
 * connections name. Nothing else is set, so the pane's HOME, PATH and shell stay
 * the host's. The parent's `HERDR_*` coordinates are never passed: the host
 * gives the new pane its own identity, and a forwarded pane id would make the
 * child report and listen as its parent.
 */

import { LAUNCHER_NOTICE_ENV } from "../../core/launcher-notice.js";
import { APPROVED_WORKSPACE_ENV } from "../../core/pane-host-socket.js";
import { findBuiltinRuntimeBootMetadata } from "../../core/runtimes/boot-manifest.js";
import { LAUNCHER_WINDOW_ENV } from "../../core/terminal-host.js";

const BASE_DIRECTORY_VARS = ["TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];
/** Marks a child PanCode pane opened by PanCode so its terminal notifications stay muted (D2). */
const MANAGED_PANE_ENV = "PANCODE_MANAGED_PANE";
/** One-shot launcher handover keys that never propagate to sibling panes. */
const NEVER_FORWARD_PANCODE_ENV = new Set<string>([
	MANAGED_PANE_ENV,
	APPROVED_WORKSPACE_ENV,
	LAUNCHER_WINDOW_ENV,
	LAUNCHER_NOTICE_ENV,
]);

export function pancodePaneEnv(
	env: NodeJS.ProcessEnv,
	connections: ReadonlyArray<{ runtime: string; auth?: { apiKeyEnvVar?: string } }>,
	options: { managedPane?: boolean } = {},
): Record<string, string> {
	const names = new Set<string>(BASE_DIRECTORY_VARS);
	for (const name of Object.keys(env)) {
		if (name.startsWith("PANCODE_")) names.add(name);
	}
	for (const connection of connections) {
		const declared = connection.auth?.apiKeyEnvVar?.trim();
		if (declared) names.add(declared);
		const runtimeDefault = findBuiltinRuntimeBootMetadata(connection.runtime)?.credentialsEnvVar;
		if (runtimeDefault) names.add(runtimeDefault);
	}
	const out: Record<string, string> = {};
	for (const name of names) {
		if (NEVER_FORWARD_PANCODE_ENV.has(name)) continue;
		const value = env[name];
		if (typeof value === "string" && value.length > 0 && !name.startsWith("HERDR_")) out[name] = value;
	}
	if (options.managedPane === true) out[MANAGED_PANE_ENV] = "1";
	return out;
}
