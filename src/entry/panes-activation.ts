// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Whether this boot activates the panes extension.
 *
 * The decision is made here, before any panes module loads, because the whole
 * point of the activation model is that a plain boot never pays for the
 * extension: no socket probe, no detection, and none of the mux domain's code
 * in the import closure. The orchestrator dynamically imports
 * `src/entry/with-panes.ts` only when this resolves to `auto`, and a
 * built-graph contract test (tests/extended/instant-shell-import-graph.test.ts)
 * pins that the default boot chunk carries no mux domain code.
 *
 * Hosting is the launcher's job (src/cli/workspace-launch.ts), which runs
 * before this process would boot and puts PanCode in a pane of its own host.
 * So the pane layer activates only when this process sits inside a pane of
 * PanCode's own host (`HERDR_ENV=1` and `isPancodeHostSocket(HERDR_SOCKET_PATH)`).
 */

import { isPancodeHostSocket } from "../core/pane-host-socket.js";

export function resolvePanesEnablement(
	env: Readonly<Record<string, string | undefined>> = process.env,
): "auto" | "off" {
	return env.HERDR_ENV === "1" && isPancodeHostSocket(env.HERDR_SOCKET_PATH) ? "auto" : "off";
}
