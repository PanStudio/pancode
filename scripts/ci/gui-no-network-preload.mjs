// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread } from "node:worker_threads";

// Load the GUI no-network guard only for GUI test files; root contract tests use loopback fetch().
const guiTestsDir = `${resolve(fileURLToPath(new URL("../../apps/pancode-gui/tests", import.meta.url)))}${sep}`;
if (isMainThread && process.argv.slice(1).some((arg) => !arg.startsWith("-") && resolve(arg).startsWith(guiTestsDir))) {
	await import("../../apps/pancode-gui/tests/harness/no-network.ts");
}
