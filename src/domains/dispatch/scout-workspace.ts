// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { PATH_BOUNDARY_MAX_ENTRIES } from "../../core/path-boundary.js";
import { canonicalizeExistingPath } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { repositoryIdentity, repositoryRoot } from "../../core/project-root.js";
import { isRecord } from "../../core/type-guards.js";
import { defaultPancodePrivateDirs, resolvePancodeDirs } from "../../core/xdg.js";
import { HOME_SECRET_RELATIVE_PATHS, workerSecretPaths } from "../../lib/secrets/secret-paths.js";
import { OUTSIDE_READ_FORMS } from "./path-scope.js";

const SYSTEM_TREES = ["/proc", "/sys", "/dev", "/run", "/etc"];
/** Names of credential stores a directory tree may hold anywhere (`.ssh`, `.gnupg`, `.aws`, ...). */
const CREDENTIAL_NAMES = new Set(HOME_SECRET_RELATIVE_PATHS.map((entry) => entry.split("/")[0] ?? entry));
const CREDENTIAL_SCAN_DEPTH = 4;
const CREDENTIAL_SCAN_ENTRIES = 20_000;

/**
 * Whether `root` holds a credential store within a few levels. A tree too large
 * to scan counts as holding one, so the grant fails closed.
 */
function holdsCredentialStore(root: string): boolean {
	let budget = CREDENTIAL_SCAN_ENTRIES;
	const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
	for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
		let entries: Dirent[];
		try {
			entries = readdirSync(next.dir, { withFileTypes: true });
		} catch {
			return true;
		}
		budget -= entries.length;
		if (budget < 0) return true;
		for (const entry of entries) {
			if (CREDENTIAL_NAMES.has(entry.name)) return true;
			if (
				entry.isDirectory() &&
				next.depth + 1 < CREDENTIAL_SCAN_DEPTH &&
				entry.name !== "node_modules" &&
				entry.name !== ".git"
			)
				queue.push({ dir: path.join(next.dir, entry.name), depth: next.depth + 1 });
		}
	}
	return false;
}

/** Why a granted read root would expose the host or the operator's secrets, or null when it is fine. */
function sensitiveReadRoot(physical: string, workspace: string): string | null {
	if (physical === path.parse(physical).root) return "names the filesystem root";
	if (
		SYSTEM_TREES.some(
			(tree) => isSameOrDescendant(physical, canonicalizeExistingPath(tree)) || isSameOrDescendant(physical, tree),
		)
	)
		return "names a system tree (/proc, /sys, /dev, /run, /etc)";
	const home = canonicalizeExistingPath(process.env.HOME ?? homedir());
	if (physical === home) return "names the home directory";
	if (isSameOrDescendant(workspace, physical)) return "contains the workspace";
	const overlaps = (dir: string) => {
		const target = canonicalizeExistingPath(dir);
		return isSameOrDescendant(physical, target) || isSameOrDescendant(target, physical);
	};
	const { config, state } = resolvePancodeDirs();
	if (
		[config, state, ...defaultPancodePrivateDirs("config", home), ...defaultPancodePrivateDirs("state", home)].some(
			overlaps,
		)
	)
		return "overlaps PanCode config or state";
	return workerSecretPaths(home).some(overlaps) || holdsCredentialStore(physical)
		? "is or contains a credential store"
		: null;
}

function refuse(reason: string, message: string) {
	return { ok: false as const, reason, message: `${reason}: ${message}` };
}

/** Resolve and vet the same physical directory the host will ask the operator to approve. */
function outsideDirectory(target: string, label: string, workspace: string): string | ReturnType<typeof refuse> {
	let physical: string;
	try {
		physical = realpathSync(target);
		if (!statSync(physical).isDirectory()) throw new Error("not a directory");
	} catch {
		return refuse("external_read_root_invalid", `${label} ${target} must be an existing directory.`);
	}
	if (isSameOrDescendant(physical, workspace))
		return refuse("intent_path_absolute", `${label} ${target} lies inside the workspace; name it repository-relative.`);
	const sensitive = sensitiveReadRoot(physical, workspace);
	return sensitive === null ? physical : refuse("external_read_root_invalid", `${label} ${target} ${sensitive}.`);
}

/** Move absolute read roots out of the repo-relative intent and into the per-root approval path. */
function grantedReadRoots(
	raw: unknown,
	cwd: string,
	workspace: string,
): { ok: true; cwd: string; intent: unknown; extraReadRoots?: string[] } | ReturnType<typeof refuse> {
	if (!isRecord(raw) || !Array.isArray(raw.read_roots)) return { ok: true, cwd, intent: raw };
	if (raw.read_roots.length > PATH_BOUNDARY_MAX_ENTRIES)
		return refuse("intent_path_over_cap", `intent.read_roots exceeds the ${PATH_BOUNDARY_MAX_ENTRIES}-entry cap`);
	const roots = new Set<string>();
	const relative: unknown[] = [];
	for (const entry of raw.read_roots) {
		if (typeof entry !== "string" || !path.isAbsolute(entry.trim())) {
			relative.push(entry);
			continue;
		}
		const trimmed = entry.trim();
		if (Buffer.byteLength(trimmed, "utf8") > 512 || trimmed.includes("\\")) {
			return refuse("intent_path_malformed", "Read roots must be POSIX directory paths within the 512-byte cap.");
		}
		const root = outsideDirectory(trimmed, "intent.read_roots entry", workspace);
		if (typeof root !== "string") return root;
		roots.add(root);
	}
	return roots.size === 0
		? { ok: true, cwd, intent: raw }
		: { ok: true, cwd, intent: { ...raw, read_roots: relative }, extraReadRoots: [...roots] };
}

/** Only an explicit outside cwd moves a read-only Scout. A read root adds context without moving any worker. */
export function scoutReadWorkspace(input: {
	agentId: string;
	readOnlyScout: boolean;
	workspaceRoot: string;
	cwd?: string;
	intent: unknown;
	worktree: boolean;
	writeRoots: unknown;
}):
	| { ok: true; cwd: string; intent: unknown; externalReadRoot?: string; extraReadRoots?: string[] }
	| { ok: false; reason: string; message: string } {
	const raw = input.intent;
	const requested = path.resolve(input.workspaceRoot, input.cwd ?? ".");
	const workspace = canonicalizeExistingPath(input.workspaceRoot);
	if (isSameOrDescendant(canonicalizeExistingPath(requested), workspace))
		return grantedReadRoots(raw, requested, workspace);
	if (!input.readOnlyScout)
		return refuse(
			"intent_path_absolute",
			`${OUTSIDE_READ_FORMS} Write roots and outputs must remain repository-relative.`,
		);
	if (!isRecord(raw))
		return refuse("intent_path_malformed", "An outside Scout workspace requires typed read-only intent.");
	if (
		input.worktree ||
		[raw.write_roots, raw.expected_outputs, raw.verification, input.writeRoots].some(
			(value) => value !== undefined && (!Array.isArray(value) || value.length > 0),
		)
	) {
		return refuse(
			"external_read_write_scope",
			"An external Scout cannot declare writes, outputs, verification, or a task worktree.",
		);
	}
	const root = outsideDirectory(requested, "A Scout's outside cwd", workspace);
	if (typeof root !== "string") return root;
	const granted = grantedReadRoots(raw, root, root);
	return granted.ok ? { ...granted, externalReadRoot: root } : granted;
}

const DECLARED_PATH_FIELDS = ["read_roots", "write_roots", "relevant_paths", "expected_outputs"] as const;

/**
 * A task works in one repository: the one owning its cwd and every
 * repository-relative path it declares, which decides the rules its worker
 * receives. Absolute read roots granted to a worker in its own workspace are
 * read-only context and do not count. Returns the refusal, or null.
 */
export function repositorySpanRefusal(input: {
	cwd: string;
	intent: unknown;
	writeRoots: unknown;
}): { ok: false; reason: string; message: string } | null {
	const paths = [input.cwd];
	const add = (value: unknown): void => {
		if (!Array.isArray(value)) return;
		for (const entry of value) {
			const raw =
				typeof entry === "string" ? entry : isRecord(entry) && typeof entry.path === "string" ? entry.path : null;
			if (raw !== null && raw.trim().length > 0 && !path.isAbsolute(raw.trim()))
				paths.push(path.resolve(input.cwd, raw.trim()));
		}
	};
	if (isRecord(input.intent)) for (const field of DECLARED_PATH_FIELDS) add(input.intent[field]);
	add(input.writeRoots);
	const owners = new Map<string, string>();
	for (const target of paths) {
		const root = repositoryRoot(target);
		if (root === null) continue;
		const identity = repositoryIdentity(root);
		if (!owners.has(identity)) owners.set(identity, root);
	}
	if (owners.size < 2) return null;
	const roots = [...owners.values()];
	return {
		ok: false,
		reason: "task_spans_repositories",
		message: `task_spans_repositories: Use one repository per task; all declared paths must stay inside it. ${roots.join(" and ")} are separate repositories: dispatch one task per repository, with that repository as cwd, so each worker receives its own repository's rules.`,
	};
}
