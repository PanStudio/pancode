// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure, zero-I/O startup workspace classification shared by the pre-boot CLI and home screen.
 *
 * Kept separate from `workspace-check.ts` so plain project launches can classify a directory without loading
 * `select.js`, `chalk`, or `node:readline`.
 */
import path from "node:path";

export type WorkspaceConcern = "home" | "system" | null;

const WINDOWS_DRIVE_RE = /^[A-Za-z]:(?:[\\/]|$)/u;
const WINDOWS_UNC_SHARE_ROOT_RE = /^\\\\[^\\]+\\[^\\]+\\?$/u;

const WINDOWS_SHARED_USER_DIRS = new Set(["public", "default", "default user", "all users"]);
const WINDOWS_SYSTEM_ROOTS = new Set([
	"windows",
	"program files",
	"program files (x86)",
	"programdata",
	"recovery",
	"$recycle.bin",
	"system volume information",
	"perflogs",
	"msocache",
	"boot",
]);

function normalizeWindowsDrivePath(value: string): string {
	const slashes = value.replaceAll("\\", "/").replace(/\/+/gu, "/");
	const stripped = slashes.length > 3 ? slashes.replace(/\/+$/u, "") : slashes;
	return stripped.length === 2 ? `${stripped.toLowerCase()}/` : stripped.toLowerCase();
}

function windowsWorkspaceConcern(cwd: string, home: string): WorkspaceConcern {
	if (WINDOWS_UNC_SHARE_ROOT_RE.test(cwd)) return "system";
	const normCwd = normalizeWindowsDrivePath(cwd);
	const normHome = WINDOWS_DRIVE_RE.test(home) ? normalizeWindowsDrivePath(home) : null;
	if (normHome !== null && normCwd === normHome) return "home";
	if (/^[a-z]:\/$/u.test(normCwd)) return "system";
	const rest = normCwd.slice(3);
	const firstSlash = rest.indexOf("/");
	const top = firstSlash === -1 ? rest : rest.slice(0, firstSlash);
	if (top === "users") {
		if (firstSlash === -1) return "system";
		const afterUsers = rest.slice(firstSlash + 1);
		const nextSlash = afterUsers.indexOf("/");
		const userEntry = nextSlash === -1 ? afterUsers : afterUsers.slice(0, nextSlash);
		if (WINDOWS_SHARED_USER_DIRS.has(userEntry)) return "system";
		if (nextSlash === -1) return "home";
		return null;
	}
	return WINDOWS_SYSTEM_ROOTS.has(top) ? "system" : null;
}

/** Inputs are canonical paths so a symlink cannot hide a broad workspace. */
export function workspaceConcern(cwd: string, home: string): WorkspaceConcern {
	if (WINDOWS_DRIVE_RE.test(cwd) || WINDOWS_UNC_SHARE_ROOT_RE.test(cwd)) {
		return windowsWorkspaceConcern(cwd, home);
	}
	if (cwd === home || ["/home", "/Users"].includes(path.posix.dirname(cwd)) || cwd === "/root") return "home";
	// macOS keeps /etc, /tmp and /var in /private behind links from the root, so
	// their canonical paths start there. Judge them by the names the lists use.
	const named = /^\/private\/(?:etc|tmp|var)(?:\/|$)/u.test(cwd) ? cwd.slice("/private".length) : cwd;
	const under = (root: string) => named === root || named.startsWith(`${root}/`);
	const shared = ["/home", "/Users", "/private", "/tmp", "/var/tmp", "/opt", "/srv", "/mnt", "/media"];
	if (named === path.posix.parse(named).root || shared.includes(named)) return "system";
	if (["/var/tmp", "/var/folders", "/usr/local/src"].some(under)) return null;
	return [
		"/etc",
		"/usr",
		"/bin",
		"/sbin",
		"/lib",
		"/lib64",
		"/boot",
		"/dev",
		"/proc",
		"/sys",
		"/run",
		"/var",
		"/System",
		"/Library",
	].some(under)
		? "system"
		: null;
}
