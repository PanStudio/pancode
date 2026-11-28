// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { mkdirSync, statSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Bounded `mkdir -p` for `@pancode/store`, mirroring `src/core/make-directory.ts` so the package stays standalone
 * without hitting Node < 26.12's unbounded ENOENT retry below a dead directory (nodejs/node#66340).
 */

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | null)?.code;
}

function isDirectorySync(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

function attemptSync(path: string, mode: number | undefined, parentMayHelp: boolean): boolean {
	try {
		mkdirSync(path, { mode });
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			if (parentMayHelp) return false;
		} else if (isDirectorySync(path)) return true;
		throw error;
	}
}

async function attempt(path: string, mode: number | undefined, parentMayHelp: boolean): Promise<boolean> {
	try {
		await mkdir(path, { mode });
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			if (parentMayHelp) return false;
		} else if (await isDirectory(path)) return true;
		throw error;
	}
}

export function makeDirectorySync(path: string, mode?: number): void {
	const parent = dirname(path);
	if (attemptSync(path, mode, parent !== path)) return;
	makeDirectorySync(parent, mode);
	attemptSync(path, mode, false);
}

export async function makeDirectory(path: string, mode?: number): Promise<void> {
	const parent = dirname(path);
	if (await attempt(path, mode, parent !== path)) return;
	await makeDirectory(parent, mode);
	await attempt(path, mode, false);
}
