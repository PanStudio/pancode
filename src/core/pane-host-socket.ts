// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basename, dirname } from "node:path";

const HOST_HASH = /^pancode-[0-9a-f]{12}$/u;

/**
 * True when a pane host socket path is one of PanCode's own hosts, on either
 * layout: POSIX `<runtime>/pancode-<hash>.sock`, Windows
 * `<herdr config>/sessions/pancode-<hash>/herdr.sock`. Both separators are
 * accepted so a Windows path is recognised from tests on any host.
 */
export function isPancodeHostSocket(socketPath: string | undefined): socketPath is string {
	if (!socketPath) return false;
	const normalized = socketPath.replace(/\\/gu, "/");
	const name = basename(normalized);
	if (name.endsWith(".sock") && HOST_HASH.test(name.slice(0, -".sock".length))) return true;
	return name === "herdr.sock" && HOST_HASH.test(basename(dirname(normalized)));
}

/** True when this process sits in a pane of PanCode's own pane host. */
export function isInsidePancodePaneHost(
	env: Readonly<Record<string, string | undefined>> = process.env,
): env is Readonly<Record<string, string | undefined>> & { readonly HERDR_SOCKET_PATH: string } {
	return env.HERDR_ENV === "1" && isPancodeHostSocket(env.HERDR_SOCKET_PATH);
}
