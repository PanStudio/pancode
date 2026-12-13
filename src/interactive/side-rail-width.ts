// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Remembered side rail width in the PanCode window (`<stateDir>/side-rail.json`, #46).
 *
 * Stored as runtime UI state rather than in `settings.yaml` so dragging the rail never fires the
 * settings watcher in other sessions. Missing, unreadable or non-integer files fall back to the
 * default width, and writes are best-effort last-writer-wins across windows.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { pancodeStateDir, stateRootRemoved } from "../core/xdg.js";

function sideRailWidthPath(): string {
	return join(pancodeStateDir(), "side-rail.json");
}

/** Read the remembered expanded rail width in columns, or `undefined` when absent or malformed. */
export function readSideRailWidth(): number | undefined {
	const path = sideRailWidthPath();
	if (!existsSync(path)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const width = (parsed as { width?: unknown }).width;
		return typeof width === "number" && Number.isInteger(width) && width > 0 ? width : undefined;
	} catch {
		// Unreadable or malformed state falls back to the default width (#46).
		return undefined;
	}
}

/** Persist a dragged rail width, or `{}` when `width` is `null` to restore the default width. */
export function rememberSideRailWidth(width: number | null): void {
	// A resize in a session outliving `pancode uninstall` must not recreate the state root.
	if (stateRootRemoved()) return;
	const payload = width !== null && Number.isInteger(width) && width > 0 ? { width } : {};
	try {
		safeResourceWrite(sideRailWidthPath(), `${JSON.stringify(payload, null, "\t")}\n`, {
			encoding: "utf8",
			durable: false,
		});
	} catch {
		// Best-effort persistence: a transient filesystem failure must not interrupt resizing (#46).
	}
}
