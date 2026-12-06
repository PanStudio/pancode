// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Short temporary directories for Unix domain sockets in tests.
 *
 * `tests/harness/tmp-root.ts` puts each test file under `<TMPDIR>/ct-XXXXXX`.
 * When the caller passes a long `TMPDIR`, Unix domain sockets inside that root
 * exceed `sun_path` (104 bytes on macOS, 108 on Linux) or the pane host's
 * 100-byte socket budget. This helper keeps the directory inside `tmpdir()`
 * when it fits, otherwise walks up safe writable ancestors of `tmpdir()` first
 * (never touching `$HOME`, `/tmp`, `/var/tmp`, or a `.git` root) and only then
 * falls back to `XDG_RUNTIME_DIR` or `/run/user/<uid>`.
 */
import { existsSync, lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";

const SYSTEM_TMP_DIRS = new Set(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]);

/** Create a temporary directory short enough for Unix domain sockets without touching /tmp or $HOME directly. */
export function makeShortSocketDir(prefix: string, maxSuffixBytes: number, budget = 100): string {
	const fits = (base: string): boolean => Buffer.byteLength(join(base, `${prefix}XXXXXX`)) + maxSuffixBytes <= budget;
	const currentTmp = tmpdir();
	if (process.platform === "win32" || fits(currentTmp)) {
		return realpathSync(mkdtempSync(join(currentTmp, prefix)));
	}
	const candidates: string[] = [];
	const uid = process.getuid?.();
	const add = (dir: string | undefined, requireOwner = false): void => {
		if (!dir || !isAbsolute(dir)) return;
		let real: string;
		try {
			real = realpathSync(dir);
			if (SYSTEM_TMP_DIRS.has(real)) return;
			const stat = lstatSync(real);
			if (!stat.isDirectory()) return;
			if (requireOwner && uid !== undefined && stat.uid !== uid) return;
		} catch {
			return;
		}
		if (!candidates.includes(real) && fits(real)) candidates.push(real);
	};
	const home = homedir();
	let ancestor = dirname(currentTmp);
	while (ancestor !== dirname(ancestor)) {
		if (
			ancestor === home ||
			home.startsWith(`${ancestor}${sep}`) ||
			SYSTEM_TMP_DIRS.has(ancestor) ||
			existsSync(join(ancestor, ".git"))
		) {
			break;
		}
		add(ancestor);
		ancestor = dirname(ancestor);
	}
	add(process.env.XDG_RUNTIME_DIR);
	if (process.platform === "linux" && uid !== undefined) add(`/run/user/${uid}`, true);
	for (const base of candidates) {
		try {
			return realpathSync(mkdtempSync(join(base, prefix)));
		} catch {
			// Unwritable candidate; try the next short base.
		}
	}
	return realpathSync(mkdtempSync(join(currentTmp, prefix)));
}
