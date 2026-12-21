// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Which repository a read-only guardian may observe, and the grant file that says so (#103). */

import { closeSync, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { canonicalProjectRoot, repositoryRoot } from "./project-root.js";
import { isRecord } from "./type-guards.js";

/** The repository holding `path`, with a linked worktree folded into its main checkout; null outside any repository. */
export function repositoryOf(path: string): string | null {
	const root = repositoryRoot(path);
	return root === null ? null : canonicalProjectRoot(root);
}

/**
 * The repository `cwd` sits in when `grantFile` grants it, else null. Every refusal is the same null, so an ungranted
 * repository answers as a missing one does. A grant holds exactly `{"repository": "<absolute path>"}` in a file only
 * its owner can open; any other field refuses it, so a limit this reader does not know never widens access.
 */
export function grantedRepository(grantFile: string, cwd: string): string | null {
	try {
		const grant: unknown = JSON.parse(readOwnerOnlyFile(grantFile));
		if (!isRecord(grant) || Object.keys(grant).length !== 1) return null;
		if (typeof grant.repository !== "string" || !isAbsolute(grant.repository)) return null;
		// `repositoryOf` climbs past a missing path, so a removed nested clone would resolve to the repository around it.
		if (!existsSync(join(grant.repository, ".git"))) return null;
		const repository = repositoryOf(cwd);
		return repository === repositoryOf(grant.repository) ? repository : null;
	} catch {
		// A missing, unreadable, shared or malformed grant grants nothing.
		return null;
	}
}

function readOwnerOnlyFile(path: string): string {
	const fd = openSync(path, "r");
	try {
		const stat = fstatSync(fd);
		const uid = process.getuid?.();
		// Windows has no uid or mode bits to check.
		if (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0)) {
			throw new Error("a grant file must belong to this user and be closed to everyone else");
		}
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}
