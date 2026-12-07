// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Stats, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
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

/**
 * The operator's toolchain root, set by the extension runs service for a run started with its own home. A vendored
 * tool is an installation artifact, not session data, so a run whose own data root starts empty resolves the
 * operator's vendored tools from here, read-only: nothing installs into it.
 */
export const OPERATOR_PROGRAMS_ENV = "PANCODE_PROGRAMS_DIR";

function borrowedToolchainRoot(): string | null {
	const dir = process.env[OPERATOR_PROGRAMS_ENV];
	return dir && isAbsolute(dir) ? dir : null;
}

/** The toolchain root the operator's `pancode programs install` fills. */
export function operatorProgramsRoot(): string {
	return borrowedToolchainRoot() ?? programsRoot();
}

/** Every toolchain root to search, this process's own `<data>/tools` before the operator's read-only root. */
export function programRoots(): string[] {
	const own = programsRoot();
	const borrowed = borrowedToolchainRoot();
	return borrowed === null || borrowed === own ? [own] : [own, borrowed];
}

/** Every place a vendored binary at this pin may already be: this process's own `<data>/tools`, then the operator's. */
export function vendoredBinaryCandidates(id: string, version: string, binary: string): string[] {
	const file = process.platform === "win32" ? `${binary}.exe` : binary;
	return programRoots().map((root) => join(root, id, version, file));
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
