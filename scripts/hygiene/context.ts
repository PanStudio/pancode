// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePackageRoot } from "../../src/core/package-root.js";

export const root = resolvePackageRoot(import.meta.url);
export const errors: string[] = [];

export function fail(rule: string, message: string): void {
	errors.push(`${rule}: ${message}`);
}

export function readRoot(relPath: string): string {
	return readFileSync(join(root, relPath), "utf8");
}

export function runProcess(
	command: string,
	args: string[],
	env: Record<string, string>,
): Promise<{ status: number | null; output: string }> {
	return new Promise((resolvePromise) => {
		const child = spawn(command, args, {
			cwd: root,
			env: { ...process.env, ...env },
		});
		let output = "";
		child.stdout.on("data", (chunk) => (output += chunk));
		child.stderr.on("data", (chunk) => (output += chunk));
		child.on("close", (status) => resolvePromise({ status, output }));
	});
}

export function collectFiles(dirs: string[], extensions: string[], skipDirs?: ReadonlySet<string>): string[] {
	const found: string[] = [];
	const walk = (dir: string): void => {
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!skipDirs?.has(entry.name)) walk(full);
				continue;
			}
			if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) found.push(full);
		}
	};
	for (const dir of dirs) walk(dir);
	return found;
}

export function typescriptSources(dir: string): string[] {
	return collectFiles([dir], [".ts"]).filter((file) => !file.endsWith(".d.ts"));
}

export function gitIgnored(paths: ReadonlyArray<string>): Set<string> {
	if (paths.length === 0) return new Set();
	try {
		const out = execFileSync("git", ["check-ignore", "--", ...paths], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		return new Set(out.split("\n").filter((line) => line.length > 0));
	} catch {
		// `git check-ignore` exits 1 when nothing matched, which is the clean case.
		return new Set();
	}
}
