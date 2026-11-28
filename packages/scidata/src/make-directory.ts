// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Bounded `mkdirSync -p` for `@pancode/scidata`, mirroring `src/core/make-directory.ts` so the package stays
 * standalone without hitting Node < 26.12's unbounded ENOENT retry below a dead directory (nodejs/node#66340).
 */

function isDirectorySync(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function attemptSync(path: string, mode: number | undefined, parentMayHelp: boolean): boolean {
	try {
		mkdirSync(path, { mode });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
			if (parentMayHelp) return false;
		} else if (isDirectorySync(path)) return true;
		throw error;
	}
}

export function makeDirectorySync(path: string, mode?: number): void {
	const parent = dirname(path);
	if (attemptSync(path, mode, parent !== path)) return;
	makeDirectorySync(parent, mode);
	attemptSync(path, mode, false);
}
