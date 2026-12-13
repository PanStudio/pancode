// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { PROJECT_IGNORE } from "./project-ignore.js";

const GENERATED_STATE_FILES: ReadonlySet<string> = new Set([
	"compiled-handbook.md",
	"compiled-handbook.json",
	"compiled-handbook-timeout.json",
]);

function isRegularFile(target: string): boolean {
	const stat = lstatSync(target);
	return !stat.isSymbolicLink() && stat.isFile();
}

function isRealDirectory(target: string): boolean {
	const stat = lstatSync(target);
	return !stat.isSymbolicLink() && stat.isDirectory();
}

function isEmptyInstallStateFile(file: string): boolean {
	if (!isRegularFile(file)) return false;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return false;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
	const record = parsed as Record<string, unknown>;
	if (!Object.keys(record).every((key) => key === "version" || key === "disabled" || key === "installed")) return false;
	return (
		record.version === 1 &&
		Array.isArray(record.disabled) &&
		record.disabled.length === 0 &&
		typeof record.installed === "object" &&
		record.installed !== null &&
		!Array.isArray(record.installed) &&
		Object.keys(record.installed).length === 0
	);
}

/** Resolve `<projectRoot>` from a project package base directory (`<projectRoot>/.pancode/<extensions|plugins>`). */
export function projectRootFromPackageBase(projectBase: string): string {
	return dirname(dirname(projectBase));
}

/**
 * Remove PanCode-generated bookkeeping under `<projectRoot>/.pancode/` and prune the
 * directory when nothing user-authored remains: verbatim `PROJECT_IGNORE`,
 * compiled-handbook cache files under `state/`, and empty `plugins/` or
 * `extensions/` directories (or an empty v1 `state.json` inside them).
 * Never removes anything if any user-authored, unknown, symlinked, or
 * non-empty file or directory is present.
 */
export function pruneGeneratedProjectDir(projectRoot: string): void {
	const dir = join(projectRoot, ".pancode");
	try {
		if (!existsSync(dir) || !isRealDirectory(dir)) return;
		const entries = readdirSync(dir);
		const childFilesToUnlink: string[] = [];
		const dirsToRemove: string[] = [];
		let hasGeneratedIgnore = false;
		for (const entry of entries) {
			const target = join(dir, entry);
			if (entry === ".gitignore") {
				if (!isRegularFile(target) || readFileSync(target, "utf8") !== PROJECT_IGNORE) return;
				hasGeneratedIgnore = true;
			} else if (entry === "state") {
				if (!isRealDirectory(target)) return;
				for (const child of readdirSync(target)) {
					const childPath = join(target, child);
					if (!GENERATED_STATE_FILES.has(child) || !isRegularFile(childPath)) return;
					childFilesToUnlink.push(childPath);
				}
				dirsToRemove.push(target);
			} else if (entry === "plugins" || entry === "extensions") {
				if (!isRealDirectory(target)) return;
				for (const child of readdirSync(target)) {
					const childPath = join(target, child);
					if (child !== "state.json" || !isEmptyInstallStateFile(childPath)) return;
					childFilesToUnlink.push(childPath);
				}
				dirsToRemove.push(target);
			} else {
				return;
			}
		}
		// Remove generated child files and their parent dirs first; only unlink `.gitignore` once nothing else remains.
		for (const file of childFilesToUnlink) unlinkSync(file);
		for (const sub of dirsToRemove) rmdirSync(sub);
		if (hasGeneratedIgnore) {
			const remaining = readdirSync(dir);
			if (remaining.length !== 1 || remaining[0] !== ".gitignore") return;
			unlinkSync(join(dir, ".gitignore"));
		}
		rmdirSync(dir);
	} catch {
		// Best-effort hygiene only.
	}
}
