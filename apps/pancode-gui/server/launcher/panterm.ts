// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { resolvePackageRoot } from "../pancode/http-shims.js";
import type { LaunchPaths } from "./desktop-entry.js";
import { resolveStableLauncher } from "./macos-app.js";

/**
 * The command PanTerm runs for PanCode's terminal app: an installer-managed PanCode's launcher, which follows upgrades,
 * else the checkout's built CLI under the same Node; null when neither exists, and the entry stays the GUI's.
 */
export async function terminalCommand(launch: LaunchPaths): Promise<string[] | null> {
	const stable = await resolveStableLauncher(await realpath(launch.entry));
	if (stable !== null) return [stable];
	const cli = join(resolvePackageRoot(), "dist/cli/index.js");
	const built = await stat(cli).then(
		(info) => info.isFile(),
		() => false,
	);
	return built ? [await realpath(launch.node), cli] : null;
}
