// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Canonical workspace identity for cross-session ledger and mail sharing.
 *
 * - `workspaceKeyOf(cwd)` (local same-machine sharing, unchanged): linked worktrees the main repository vouches for
 *   fold into their main checkout's project key; missing, blank, or forged `.git` pointers fail closed (`null`).
 * - `crossHostWorkspaceKeyOf(cwd)` (cross-host peer authentication): hashes ONLY the strictly normalized network
 *   origin URL plus sorted root commit hash(es) from `git rev-list --max-parents=0 HEAD` via bounded offline
 *   `internal-git-run.ts` reads. Local directory paths are intentionally excluded so replicas of the same repository at
 *   different directories across machines match, while non-Git directories, untrusted/forged worktrees, local/file
 *   remotes, URLs with credentials/query/fragment, ambiguous origins, shallow clones, and empty repositories fail
 *   closed (`null`).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gitExecFileSync } from "../../core/internal-git-run.js";
import { canonicalizeExistingPath } from "../../core/path-canonical.js";
import { canonicalCheckout } from "../../core/project-root.js";

/** Maximum byte/character bound matching `SegmentHeader.workspace` validation in `segment.ts`. */
const WORKSPACE_KEY_MAX_CHARS = 1024;
/** Upper bound on each offline Git read used for cross-host workspace key derivation. */
const GIT_PROBE_TIMEOUT_MS = 5_000;
const GIT_PROBE_MAX_BYTES = 64 * 1024;
const COMMIT_HASH_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const SCP_REMOTE_RE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):([^\s]+)$/u;
const HOSTNAME_RE =
	/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])$/u;

const DEFAULT_PORTS: Readonly<Record<string, string>> = {
	"http:": "80",
	"https:": "443",
	"ssh:": "22",
	"git:": "9418",
};

/** Canonical workspace key for `cwd`, or `null` when missing, blank, oversized, or untrusted. */
export function workspaceKeyOf(cwd: string | null | undefined): string | null {
	if (cwd === null || cwd === undefined) return null;
	const trimmed = cwd.trim();
	if (trimmed.length === 0) return null;
	try {
		const checkout = canonicalCheckout(trimmed);
		if (!checkout.trusted || checkout.project.length === 0 || checkout.project.length > WORKSPACE_KEY_MAX_CHARS) {
			return null;
		}
		return checkout.project;
	} catch {
		return null;
	}
}

/**
 * Normalize a network Git remote URL to `<lowercase-host>[:<nondefault-port>]/<case-preserved-repo-path>`.
 * Returns null for local/file paths, credentials, query/fragment components, unsupported schemes, or malformed URLs.
 */
function normalizeNetworkOriginUrl(raw: string): string | null {
	const trimmed = raw.trim();
	// Reject blank, control chars, whitespace, query strings, fragments, or Windows backslashes.
	if (
		trimmed.length === 0 ||
		trimmed.length > 2048 ||
		/[\p{Cc}\s?#\\]/u.test(trimmed) ||
		trimmed.startsWith("/") ||
		trimmed.startsWith(".") ||
		/^[A-Za-z]:[/\\]/u.test(trimmed)
	) {
		return null;
	}

	let host: string;
	let port = "";
	let repoPath: string;

	if (trimmed.includes("://")) {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			return null;
		}
		const protocol = parsed.protocol.toLowerCase();
		if (protocol !== "https:" && protocol !== "http:" && protocol !== "ssh:" && protocol !== "git:") {
			// Rejects file:, ftp:, ext:, local schemes, etc.
			return null;
		}
		// Reject credentials: never allow passwords on any scheme, and never allow username on http/https/git.
		if (parsed.password.length > 0) return null;
		if (protocol !== "ssh:" && parsed.username.length > 0) return null;
		if (parsed.search.length > 0 || parsed.hash.length > 0) return null;
		host = parsed.hostname.toLowerCase();
		if (host.length === 0 || !HOSTNAME_RE.test(host)) return null;
		const defaultPort = DEFAULT_PORTS[protocol];
		if (parsed.port.length > 0 && parsed.port !== defaultPort) {
			const portNum = Number(parsed.port);
			if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
			port = `:${portNum}`;
		}
		repoPath = parsed.pathname;
	} else {
		// SCP-like SSH remote, e.g. `git@github.com:Org/Repo.git` (must not contain `:` in user part).
		const scp = SCP_REMOTE_RE.exec(trimmed);
		if (scp === null) return null;
		const rawHost = scp[2] ?? "";
		const rawPath = scp[3] ?? "";
		host = rawHost.toLowerCase();
		if (host.length === 0 || !HOSTNAME_RE.test(host)) return null;
		// Reject `ssh://`-like accidental port colons or empty/traversal paths.
		if (rawPath.startsWith(":")) return null;
		repoPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
	}

	// Preserve repository path case; strip trailing slashes and a single trailing `.git` suffix (and trailing slashes before/after).
	if (repoPath.includes("//") || repoPath.split("/").some((segment) => segment === "." || segment === "..")) {
		return null;
	}
	let cleanPath = repoPath.replace(/\/+$/u, "");
	if (cleanPath.endsWith(".git")) {
		cleanPath = cleanPath.slice(0, -".git".length).replace(/\/+$/u, "");
	}
	cleanPath = cleanPath.replace(/^\/+/u, "");
	if (cleanPath.length === 0) return null;

	return `${host}${port}/${cleanPath}`;
}

const STRIPPED_GIT_ENV_VARS: ReadonlySet<string> = new Set([
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_PREFIX",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_SYSTEM",
]);

function sanitizedGitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !STRIPPED_GIT_ENV_VARS.has(key.toUpperCase())) {
			env[key] = value;
		}
	}
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_ASKPASS = "";
	env.SSH_ASKPASS = "";
	return env;
}

function runOfflineGit(args: ReadonlyArray<string>, cwd: string): string | null {
	try {
		return gitExecFileSync(args, {
			cwd,
			encoding: "utf8",
			timeout: GIT_PROBE_TIMEOUT_MS,
			maxBuffer: GIT_PROBE_MAX_BYTES,
			stdio: ["ignore", "pipe", "ignore"],
			env: sanitizedGitEnv(),
		});
	} catch {
		return null;
	}
}

/**
 * Derive a cross-host peer workspace key for `cwd`, or `null` when `cwd` is not a trusted non-shallow Git repository
 * with a single unambiguous network `origin` remote and at least one root commit.
 *
 * The returned 64-character lowercase hex digest excludes local directory paths so clones/worktrees of the same
 * repository at different directories across registered machines derive identical keys.
 */
export function crossHostWorkspaceKeyOf(cwd: string | null | undefined): string | null {
	if (cwd === null || cwd === undefined) return null;
	const trimmed = cwd.trim();
	if (trimmed.length === 0) return null;

	let checkoutRoot: string;
	try {
		const checkout = canonicalCheckout(trimmed);
		if (!checkout.trusted || checkout.project.length === 0 || checkout.project.length > WORKSPACE_KEY_MAX_CHARS) {
			return null;
		}
		checkoutRoot = checkout.checkout;
	} catch {
		return null;
	}

	// Must be a genuine Git checkout (either main `.git` directory or vouched linked worktree `.git` file).
	if (!existsSync(join(checkoutRoot, ".git"))) return null;

	// Confirm Git agrees on the checkout toplevel so nested non-Git/untrusted dirs never piggyback on an ancestor.
	const topLevelRaw = runOfflineGit(["rev-parse", "--show-toplevel"], checkoutRoot);
	if (topLevelRaw === null) return null;
	const topLevel = topLevelRaw.trim();
	if (topLevel.length === 0) return null;
	try {
		if (canonicalizeExistingPath(topLevel) !== canonicalizeExistingPath(checkoutRoot)) return null;
	} catch {
		return null;
	}

	// Reject shallow clones: truncated history cannot prove full root commit ancestry.
	const shallowRaw = runOfflineGit(["rev-parse", "--is-shallow-repository"], checkoutRoot);
	if (shallowRaw === null || shallowRaw.trim() !== "false") return null;

	// Read local-only `remote.origin.url` without includes; require exactly one unambiguous URL.
	const originsRaw = runOfflineGit(
		["config", "--local", "--no-includes", "--get-all", "remote.origin.url"],
		checkoutRoot,
	);
	if (originsRaw === null) return null;
	const originLines = originsRaw
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (originLines.length !== 1) return null;
	const normalizedOrigin = normalizeNetworkOriginUrl(originLines[0] ?? "");
	if (normalizedOrigin === null) return null;

	// Read root commit hash(es) reachable from HEAD; reject empty/unborn repos or malformed hashes.
	const rootsRaw = runOfflineGit(["rev-list", "--max-parents=0", "HEAD"], checkoutRoot);
	if (rootsRaw === null) return null;
	const rootLines = rootsRaw
		.split(/\r?\n/u)
		.map((line) => line.trim().toLowerCase())
		.filter((line) => line.length > 0);
	if (rootLines.length === 0) return null;
	const uniqueRoots = [...new Set(rootLines)].sort((a, b) => a.localeCompare(b));
	if (!uniqueRoots.every((hash) => COMMIT_HASH_RE.test(hash))) return null;

	return createHash("sha256")
		.update(`pancode-cross-host-workspace-v1\0${normalizedOrigin}\0${uniqueRoots.join(",")}`)
		.digest("hex");
}
