// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type JsPackageManager, resolveJsPackageManager } from "../../core/js-toolchain.js";

/** Handbook generation and live orientation must name the same executable. */
export function packageManager(cwd: string): JsPackageManager {
	return resolveJsPackageManager(cwd);
}
