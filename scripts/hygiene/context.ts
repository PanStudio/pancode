// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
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

export function collectFiles(dirs: string[], extensions: string[]): string[] {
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
				walk(full);
				continue;
			}
			if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) found.push(full);
		}
	};
	for (const dir of dirs) walk(dir);
	return found;
}

export function sourceFiles(dir: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) {
			found.push(...sourceFiles(full));
			continue;
		}
		if (full.endsWith(".ts") || full.endsWith(".mts")) found.push(full);
	}
	return found;
}

export function typescriptSources(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const abs = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...typescriptSources(abs));
		else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
			out.push(abs);
		}
	}
	return out;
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

export const TIER_EXEMPT = new Set([
	"src/core/presentation-tier.ts",
	"src/interactive/transcript-detail.ts",
	"src/interactive/overlays/settings-presentation.ts",
]);

export function tierScanFiles(): string[] {
	const walk = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) return walk(full);
			return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
		});
	const cli = join(root, "src/cli");
	return [
		...walk(join(root, "src/interactive")),
		...readdirSync(cli)
			.filter((name) => /^fleet-.*\.ts$/u.test(name))
			.map((name) => join(cli, name)),
	].filter((file) => !TIER_EXEMPT.has(relative(root, file)));
}
