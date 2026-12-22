// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Stats, statSync } from "node:fs";
import { join } from "node:path";
import { pancodeDataDir, resolvePancodeDirs } from "../../core/xdg.js";

/**
 * Vendored tools are durable artifacts PanCode downloaded on request, so they live
 * under the data root beside memory and evidence, not under state (machine
 * output) or cache (disposable). The version is part of the path so a pin bump
 * installs beside the old copy instead of over it, and a rollback is a path
 * change rather than a re-download.
 *
 * Every reader resolves through `resolvePancodeDirs()` rather than `pancodeDataDir()`
 * because the latter creates the root, and doctor and the resolution ladder both
 * promise to create nothing. Only the installer creates.
 */

/** `<data>/tools`, without creating it. */
export function programsRoot(): string {
	return join(resolvePancodeDirs().data, "tools");
}

/** `<data>/tools/<id>/<version>`, without creating it. */
export function programVersionDir(id: string, version: string): string {
	return join(programsRoot(), id, version);
}

/** `<data>/tools`, creating the data root the way every other writer does. */
export function ensureProgramsRoot(): string {
	return join(pancodeDataDir(), "tools");
}

/**
 * stat that reports any failure as absent. `throwIfNoEntry: false` covers only
 * ENOENT and ENOTDIR; a path under an untraversable directory still throws
 * EACCES (ELOOP, ENAMETOOLONG likewise), which crashed TUI startup through the
 * fd PATH lookup (#437). Toolchain lookups never throw.
 */
export function statOrNull(file: string): Stats | null {
	try {
		return statSync(file, { throwIfNoEntry: false }) ?? null;
	} catch {
		return null;
	}
}
