// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Keeps private development material out of tracked files (#66): scratch and worktree paths, the running
 * user's own home directory, the legacy product name, personal local-model aliases and personal contact
 * addresses. Host names never live here; a maintainer lists them, one regex per line, in
 * PANCODE_HYGIENE_DENY.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fail, root } from "./context.js";

const SELF = "scripts/hygiene/private-leaks.ts";
/** A tracked text file larger than this is media or generated data; reading it whole buys nothing. */
const MAX_SCAN_BYTES = 8 * 1024 * 1024;

const BUILTIN_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/pancode-gym|pancode-wt\//iu, "a private development path"],
	[/clio[-_ ]?coder/iu, "the legacy product name"],
	[/qwopus|gemopus|ornith/iu, "a personal local-model alias"],
	[/a\.kougkas@/iu, "a personal contact address"],
];

function denyLines(text: string): string[] {
	return text
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"));
}

function localPatterns(): Array<readonly [RegExp, string]> {
	const sources = denyLines(process.env.PANCODE_HYGIENE_DENY ?? "");
	const patterns: Array<readonly [RegExp, string]> = [];
	for (const source of sources) {
		try {
			patterns.push([new RegExp(source, "iu"), "a machine-local deny pattern"]);
		} catch (error) {
			fail("private-leaks", `deny pattern ${JSON.stringify(source)} is not a regex: ${String(error)}`);
		}
	}
	// The home of whoever runs the check is private to them, whatever its name.
	const home = homedir();
	if (home.split("/").filter(Boolean).length >= 2) {
		patterns.push([new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:/|\\b)`, "u"), "this machine's home"]);
	}
	return patterns;
}

export function checkPrivateLeaks(): void {
	let listed: string;
	try {
		listed = execFileSync("git", ["ls-files", "-z", "--cached"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer: 64 * 1024 * 1024,
		});
	} catch {
		// Outside a checkout (a packed install) there is no tracked set to scan.
		return;
	}
	const patterns = [...BUILTIN_PATTERNS, ...localPatterns()];
	const hits: string[] = [];
	for (const path of listed.split("\0")) {
		if (path.length === 0 || path === SELF) continue;
		const full = join(root, path);
		let stat: ReturnType<typeof lstatSync>;
		try {
			// lstat, never stat: a tracked symlink is scanned as itself, never followed out of the checkout.
			stat = lstatSync(full);
		} catch {
			// A tracked path deleted in the working tree has nothing to leak.
			continue;
		}
		if (!stat.isFile() || stat.size > MAX_SCAN_BYTES) continue;
		const bytes = readFileSync(full);
		if (bytes.subarray(0, 8192).includes(0)) continue;
		const text = bytes.toString("utf8");
		for (const [pattern, label] of patterns) {
			const match = pattern.exec(text);
			if (match === null) continue;
			const line = text.slice(0, match.index).split("\n").length;
			hits.push(`${path}:${line}: ${label}`);
		}
	}
	if (hits.length > 0) {
		const shown = hits.slice(0, 30);
		const more = hits.length > shown.length ? `\n  ...and ${hits.length - shown.length} more` : "";
		fail("private-leaks", `tracked files carry private development material:\n  ${shown.join("\n  ")}${more}`);
	}
}
