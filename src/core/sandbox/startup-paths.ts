// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { makeDirectorySync } from "../make-directory.js";
import { type OwnerIdentity, ownerIdentity, ownerIsThisProcess, ownerState } from "../process-identity.js";
import { safeResourceWrite } from "../safe-resource-write.js";
import { withStateFileLockSync } from "../state-file-lock.js";
import { pancodeStatePath } from "../xdg.js";
import type { SandboxBackend, SandboxMaskedPath } from "./types.js";

/**
 * Editor and agent configuration a host program loads, and may run code from, when it opens a writable root:
 * VS Code tasks and settings, JetBrains, Cursor and Zed project files, dev containers, husky hooks, Claude Code
 * (whole `.claude`, which carries executable hooks in `settings.json`/`settings.local.json`, plus commands, agents,
 * skills and project instructions), Codex and Gemini project config, direnv, project MCP servers, submodules,
 * git and ripgrep config.
 */
const PROTECTED_STARTUP_NAMES = [
	".vscode",
	".idea",
	".cursor",
	".zed",
	".devcontainer",
	".husky",
	".claude",
	".codex",
	".gemini",
	".envrc",
	".mcp.json",
	".gitmodules",
	".gitconfig",
	".ripgreprc",
] as const;

/** Shell startup files, protected when a writable root is the home directory. */
const PROTECTED_HOME_NAMES = [".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile"] as const;

const PROTECTED_STARTUP_SET: ReadonlySet<string> = new Set(PROTECTED_STARTUP_NAMES.map((name) => name.toLowerCase()));
const PROTECTED_HOME_SET: ReadonlySet<string> = new Set(PROTECTED_HOME_NAMES.map((name) => name.toLowerCase()));

function splitNormalizedSegments(location: string): string[] {
	return location
		.replace(/\\/gu, "/")
		.split("/")
		.filter((part) => part.length > 0);
}

function relativeIfUnder(location: string, root: string): string | null {
	const rel = path.relative(root, location);
	if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
	return rel;
}

/**
 * Pure: the protected startup path `location` lands on, or null. Shares
 * {@link PROTECTED_STARTUP_NAMES} and {@link PROTECTED_HOME_NAMES} with
 * {@link startupPathProtection}. Segments strictly above the deepest containing
 * workspace/scratch root are ignored so a project hosted under a directory such
 * as `~/.claude/worktrees/app` is not flagged on ordinary files.
 */
export function protectedStartupPath(
	location: string,
	roots: ReadonlyArray<string>,
	homeForms: ReadonlyArray<string>,
): string | null {
	const folded = location.toLowerCase();
	for (const home of homeForms) {
		const rel = relativeIfUnder(folded, home.toLowerCase());
		if (rel === null) continue;
		const first = splitNormalizedSegments(rel)[0];
		if (first !== undefined && PROTECTED_HOME_SET.has(first)) return `~/${first}`;
	}
	let bestRoot: string | null = null;
	let bestRel: string | null = null;
	for (const root of roots) {
		const rel = relativeIfUnder(folded, root.toLowerCase());
		if (rel !== null && (bestRoot === null || root.length > bestRoot.length)) {
			bestRoot = root;
			bestRel = rel;
		}
	}
	if (bestRel === null) {
		for (const home of homeForms) {
			const rel = relativeIfUnder(folded, home.toLowerCase());
			if (rel !== null && (bestRoot === null || home.length > bestRoot.length)) {
				bestRoot = home;
				bestRel = rel;
			}
		}
	}
	const segments = splitNormalizedSegments(bestRel ?? folded);
	for (const segment of segments) {
		if (PROTECTED_STARTUP_SET.has(segment)) return segment;
	}
	return null;
}

export interface StartupPathProtection {
	/** Startup paths that exist with content or as non-directories, bound read-only; under seatbelt absent ones too. */
	readOnlyPaths: string[];
	/**
	 * Bubblewrap only: each absent startup path (or existing empty directory) as an empty read-only tmpfs. Its mount
	 * point is an empty directory, which git does not list, so a command's `git add -A` stages nothing;
	 * {@link holdStartupMountPoints} removes only paths it owns under the holder lock.
	 */
	masks: SandboxMaskedPath[];
	/** Bubblewrap only: every masked startup path whose ownership is decided under the lock in holdStartupMountPoints. */
	mountPoints: string[];
}

type StartupMountHolders = Record<string, OwnerIdentity[]>;

/**
 * Shared holder record for PanCode-created bubblewrap startup-path mount points.
 * Limit: the lock coordinates only processes sharing one resolved PanCode state dir
 * (`src/core/xdg.ts:425-439`), so two homes or different `PANCODE_STATE_DIR` values
 * acting on one project keep the cross-process rmdir race.
 */
function startupMountsRecordPath(): string {
	return path.join(pancodeStatePath(), "sandbox", "startup-mounts.json");
}

function isNullableString(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

function isStartupMountHolder(value: unknown): value is OwnerIdentity {
	if (typeof value !== "object" || value === null) return false;
	if (!("host" in value) || !("pid" in value) || !("birthToken" in value) || !("pidNs" in value) || !("bootId" in value))
		return false;
	return (
		typeof value.host === "string" &&
		typeof value.pid === "number" &&
		Number.isInteger(value.pid) &&
		value.pid > 0 &&
		isNullableString(value.birthToken) &&
		isNullableString(value.pidNs) &&
		isNullableString(value.bootId)
	);
}

/** Unknown state (another host on shared NFS, or an invisible PID namespace) counts as live and is never reaped. */
function isHolderLive(holder: OwnerIdentity): boolean {
	return ownerState(holder) !== "gone";
}

function isErrnoCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function readStartupMountHolders(recordPath: string): StartupMountHolders | "corrupt" {
	let raw: string;
	try {
		raw = readFileSync(recordPath, "utf8");
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) return {};
		// Present but unreadable record: fail closed so live holders are never overwritten or dropped.
		return "corrupt";
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "corrupt";
		const holders: StartupMountHolders = {};
		for (const [mountPath, entries] of Object.entries(parsed)) {
			if (!Array.isArray(entries) || !entries.every(isStartupMountHolder)) return "corrupt";
			if (entries.length > 0) holders[mountPath] = entries;
		}
		return holders;
	} catch {
		// Present but unparseable record: fail closed so live holders are never overwritten or dropped.
		return "corrupt";
	}
}

function writeStartupMountHolders(recordPath: string, holders: StartupMountHolders): void {
	safeResourceWrite(recordPath, `${JSON.stringify(holders, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

/**
 * Rename an unreadable or unparseable holder record to a sibling backup under the state file lock (never deleting it)
 * so later bwrap launches can record holds again without touching any pre-existing directories.
 */
function moveCorruptRecordAside(recordPath: string): boolean {
	try {
		renameSync(recordPath, `${recordPath}.corrupt-${Date.now()}`);
		return true;
	} catch {
		// Leave the record alone if renaming fails; callers fail closed without overwriting or deleting it.
		return false;
	}
}

function isDirectory(entry: string): boolean {
	try {
		return statSync(entry, { throwIfNoEntry: false })?.isDirectory() === true;
	} catch {
		return false;
	}
}

function present(entry: string): boolean {
	try {
		return lstatSync(entry, { throwIfNoEntry: false }) !== undefined;
	} catch {
		return false;
	}
}

function isEmptyDirectory(entry: string): boolean {
	try {
		const stat = lstatSync(entry, { throwIfNoEntry: false });
		return stat?.isDirectory() === true && readdirSync(entry).length === 0;
	} catch {
		return false;
	}
}

/**
 * Impure: the startup paths in each writable directory root, present or absent. A root that is not a directory
 * yet is skipped: bubblewrap leaves it unwritable, and a mount point under it could not be created.
 */
export function startupPathProtection(
	roots: ReadonlyArray<string>,
	backend: SandboxBackend,
	home: string = homedir(),
): StartupPathProtection {
	let realHome: string;
	try {
		realHome = realpathSync(home);
	} catch {
		realHome = home;
	}
	const readOnlyPaths: string[] = [];
	const masks: SandboxMaskedPath[] = [];
	const mountPoints: string[] = [];
	for (const root of new Set(roots)) {
		if (!isDirectory(root)) continue;
		const names =
			root === home || root === realHome ? [...PROTECTED_STARTUP_NAMES, ...PROTECTED_HOME_NAMES] : PROTECTED_STARTUP_NAMES;
		for (const name of names) {
			const entry = path.join(root, name);
			if (backend !== "bwrap") {
				readOnlyPaths.push(entry);
				continue;
			}
			if (!present(entry) || isEmptyDirectory(entry)) {
				// Ownership (PanCode-created vs operator's empty dir) is decided under the lock in holdStartupMountPoints.
				masks.push({ path: entry, kind: "directory", readOnly: true, createIfAbsent: true });
				mountPoints.push(entry);
			} else {
				readOnlyPaths.push(entry);
			}
		}
	}
	return { readOnlyPaths, masks, mountPoints };
}

/**
 * Decide ownership of each masked startup path under the state file lock before bwrap spawns: absent paths (which
 * bwrap's `createIfAbsent` will create) and present empty directories listed in the record are held; an operator's
 * own empty directory (even one created between plan and hold) is never held or removed. Returns a non-throwing
 * release callback that drops the hold and removes empty mount points with no live holder left under the same lock.
 */
export function holdStartupMountPoints(points: ReadonlyArray<string>): () => void {
	const uniquePoints = [...new Set(points)];
	if (uniquePoints.length === 0) return () => {};
	const recordPath = startupMountsRecordPath();
	const self = ownerIdentity();
	makeDirectorySync(path.dirname(recordPath), 0o700);
	const heldPoints: string[] = [];
	withStateFileLockSync(recordPath, () => {
		const read = readStartupMountHolders(recordPath);
		let holders: StartupMountHolders;
		if (read === "corrupt") {
			if (!moveCorruptRecordAside(recordPath)) return;
			holders = {};
		} else {
			holders = read;
		}
		for (const point of uniquePoints) {
			if (!present(point) || (holders[point] !== undefined && isEmptyDirectory(point))) heldPoints.push(point);
		}
		if (heldPoints.length === 0) return;
		for (const point of heldPoints) {
			const live = (holders[point] ?? []).filter(isHolderLive);
			live.push(self);
			holders[point] = live;
		}
		writeStartupMountHolders(recordPath, holders);
	});
	if (heldPoints.length === 0) return () => {};
	let released = false;
	return () => {
		if (released) return;
		released = true;
		try {
			withStateFileLockSync(recordPath, () => {
				const holders = readStartupMountHolders(recordPath);
				if (holders === "corrupt") {
					// Move aside without removing any directory so the next launch can hold again cleanly.
					moveCorruptRecordAside(recordPath);
					return;
				}
				// Only remove points whose entry actually lived in this record: if a corrupt record was moved aside
				// after hold, a missing entry must leave the directory alone so another live mask is not detached.
				for (const point of heldPoints) {
					const list = holders[point];
					if (!list) continue;
					const idx = list.findIndex((entry) => ownerIsThisProcess(entry) && entry.birthToken === self.birthToken);
					if (idx !== -1) list.splice(idx, 1);
				}
				const next: StartupMountHolders = {};
				const toRemove = new Set<string>();
				for (const [point, list] of Object.entries(holders)) {
					const live = list.filter(isHolderLive);
					if (live.length > 0) next[point] = live;
					else toRemove.add(point);
				}
				writeStartupMountHolders(recordPath, next);
				// Remove inside the lock so no concurrent launch can register a hold and spawn bwrap before rmdir runs.
				for (const point of toRemove) {
					try {
						rmdirSync(point);
					} catch {
						// Runs from a child's exit listener; a missing or non-empty directory (operator created files) stays.
					}
				}
			});
		} catch {
			// Release runs from child exit listeners; leave any unremoved mount point for the next sweep instead of throwing.
		}
	};
}
