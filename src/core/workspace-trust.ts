// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Operator consent for privilege-bearing project files. The settings loader
 * runs before domains start, so this authority store is a core leaf shared by
 * startup and the safety domain. Reading trust never creates state or grants it.
 * Approval pins one surface's captured bytes in one canonical workspace, never
 * a blanket permission for all content in a repository. Package surfaces pin
 * package identities instead, so reinstalls, disables and removals keep consent.
 */

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { startedUnderPancodeAgent } from "./agent-environment.js";
import { canonicalJson } from "./canonical-json.js";
import { sha256Hex } from "./hash.js";
import { canonicalizeExistingPath } from "./path-canonical.js";
import { relativePathEscapes } from "./path-containment.js";
import { pancodeProjectRoot, projectLookupDirs } from "./project-root.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { withStateFileLockSync } from "./state-file-lock.js";
import { taskWorktreeOrigin } from "./task-worktree-claim.js";
import { isRecord } from "./type-guards.js";
import { unreadLinkError } from "./unread-links.js";
import { PROJECT_TRUST_SURFACES, type ProjectTrustSurface } from "./views/trust-words.js";
import { configRootRemoved, pancodeConfigDir, resolvePancodeDirs } from "./xdg.js";

export type WorkspaceTrustVerdict = "trusted" | "untrusted" | "changed";
export type { ProjectTrustSurface };

export interface ProjectSurfaceFile {
	path: string;
	/** Exact captured text, or null for an absent/unreadable file. */
	text: string | null;
	hash: string | null;
	error?: string;
}

export interface ProjectSurfaceSnapshot {
	workspaceRoot: string;
	surface: ProjectTrustSurface;
	files: ProjectSurfaceFile[];
	/** Null if any file could not be read. Missing files are part of the digest. */
	contentHash: string | null;
	verdict: WorkspaceTrustVerdict;
	/** Hooks only: the repository scripts the hooks files name, captured with the bytes their hashes pin. */
	scripts?: ProjectSurfaceFile[];
}

type PackageTrustSurface = "extensions" | "plugins";
type PackageIdentityApproval = { identities: string[] };
type RevokedSurfaceApproval = { revoked: true };
/** A digest approves exact bytes; an identity set approves enabled package identities; a revocation blocks inheritance. */
type SurfaceApproval = string | PackageIdentityApproval | RevokedSurfaceApproval;

interface WorkspaceTrustRecord {
	workspaceRoot: string;
	surfaces: Partial<Record<ProjectTrustSurface, SurfaceApproval>>;
}

interface PackageIdentities {
	/** Every installed record's identity, enabled or disabled, sorted and unique. */
	all: string[];
	enabled: string[];
	/** Each install-state id's identity, or null when its record pins no content. */
	byId: Map<string, string | null>;
	/** Each install-state id's recorded content digest, absent when its record has none. */
	digestById: Map<string, string>;
	/** False when a record carries no content digest, so its identity pins no content. */
	pinned: boolean;
}

const SHA256 = /^[a-f0-9]{64}$/;

/** The repository-root handbook files a `handbook` approval pins. */
const HANDBOOK_TRUST_FILES: ReadonlyArray<string> = ["PANCODE.override.md", "PANCODE.md", "PANCODE-DEV.md"];

function isPackageSurface(surface: ProjectTrustSurface): surface is PackageTrustSurface {
	return surface === "extensions" || surface === "plugins";
}

/**
 * installedAt and the disabled list stay out of a package identity, so a
 * reinstall of identical content or a disable never asks for consent again.
 * trust stays in, so a project flipping a plugin from foreign to trusted does.
 * envelopeDigest stays in, so a recorded capability envelope change does too.
 * A plugin record's kind stays in, since it moves the package between the
 * extension and plugin precedence namespaces.
 * Returns null for install state that cannot be parsed.
 */
function packageIdentities(surface: PackageTrustSurface, text: string | null): PackageIdentities | null {
	if (text === null) return { all: [], enabled: [], byId: new Map(), digestById: new Map(), pinned: true };
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isRecord(raw) || !isRecord(raw.installed) || !Array.isArray(raw.disabled)) return null;
	if (!raw.disabled.every((id) => typeof id === "string")) return null;
	const disabled = new Set<unknown>(raw.disabled);
	const all = new Set<string>();
	const enabled: string[] = [];
	const byId = new Map<string, string | null>();
	const digestById = new Map<string, string>();
	let pinned = true;
	for (const [id, entry] of Object.entries(raw.installed)) {
		if (!isRecord(entry)) return null;
		if (entry.contentDigest === undefined) pinned = false;
		else if (typeof entry.contentDigest !== "string" || !SHA256.test(entry.contentDigest)) return null;
		if (
			entry.envelopeDigest !== undefined &&
			(typeof entry.envelopeDigest !== "string" || !SHA256.test(entry.envelopeDigest))
		)
			return null;
		const identity = sha256Hex(
			canonicalJson({
				surface,
				id,
				contentDigest: entry.contentDigest ?? null,
				envelopeDigest: entry.envelopeDigest ?? null,
				source: entry.source ?? null,
				origin: entry.origin ?? null,
				trust: entry.trust ?? null,
				...(surface === "plugins" ? { kind: entry.kind ?? null } : {}),
			}),
		);
		all.add(identity);
		byId.set(id, entry.contentDigest === undefined ? null : identity);
		if (typeof entry.contentDigest === "string") digestById.set(id, entry.contentDigest);
		if (!disabled.has(id)) enabled.push(identity);
	}
	return { all: [...all].sort(), enabled, byId, digestById, pinned };
}

function isRevokedApproval(approval: SurfaceApproval | undefined): approval is RevokedSurfaceApproval {
	return typeof approval === "object" && approval !== null && "revoked" in approval && approval.revoked === true;
}

function isIdentityApproval(approval: SurfaceApproval | undefined): approval is PackageIdentityApproval {
	return typeof approval === "object" && approval !== null && "identities" in approval;
}

function identitiesApproved(packages: PackageIdentities, approval: SurfaceApproval | undefined): boolean {
	if (!isIdentityApproval(approval) || !packages.pinned) return false;
	const approved = new Set(approval.identities);
	return packages.enabled.every((identity) => approved.has(identity));
}

export function workspaceTrustDirectory(): string {
	return join(resolvePancodeDirs().config, "workspace-trust");
}

/** The `.pancode/` entries each surface reads, so one lookup decides whose surface this is. */
function surfaceEntries(surface: ProjectTrustSurface): string[] {
	if (isPackageSurface(surface)) return [join(surface, "state.json")];
	// The handbook lives at the repository root, outside `.pancode/`.
	if (surface === "handbook") return [];
	return surface === "safety" ? ["safety.yaml"] : [`${surface}.yaml`, `${surface}.local.yaml`];
}

/**
 * The canonical directory an approval is recorded against: where this surface's
 * files resolve from `workspaceRoot`. A session in a repository's subdirectory
 * reads the root's settings under the root's approval, not one of its own.
 */
function surfaceRoot(workspaceRoot: string, surface: ProjectTrustSurface): string {
	return pancodeProjectRoot(realpathSync(resolve(workspaceRoot)), ...surfaceEntries(surface));
}

/**
 * An approval is kept under the folder behind a mapped drive or a network name, because the safety policy is found
 * there. The operator still reads the path they opened.
 */
function recordPath(root: string): string {
	return join(workspaceTrustDirectory(), `${sha256Hex(canonicalizeExistingPath(root))}.json`);
}

function readRecord(root: string): WorkspaceTrustRecord | null {
	try {
		const canonicalRoot = canonicalizeExistingPath(root);
		const raw: unknown = JSON.parse(readFileSync(recordPath(root), "utf8"));
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
		const record = raw as Record<string, unknown>;
		if (record.version !== 2 || record.workspaceRoot !== canonicalRoot) return null;
		if (!isRecord(record.surfaces)) return null;
		const surfaces: WorkspaceTrustRecord["surfaces"] = {};
		for (const surface of PROJECT_TRUST_SURFACES) {
			const approval = record.surfaces[surface];
			if (approval === undefined) continue;
			if (typeof approval === "string" && SHA256.test(approval)) {
				// A digest approves exact bytes, for a package surface whose state pins no content too.
				surfaces[surface] = approval;
				continue;
			}
			if (
				surface === "settings" &&
				isRecord(approval) &&
				approval.revoked === true &&
				Object.keys(approval).length === 1
			) {
				surfaces[surface] = { revoked: true };
				continue;
			}
			if (
				!isPackageSurface(surface) ||
				!isRecord(approval) ||
				!Array.isArray(approval.identities) ||
				!approval.identities.every((identity) => typeof identity === "string" && SHA256.test(identity))
			)
				return null;
			surfaces[surface] = { identities: [...(approval.identities as string[])] };
		}
		return { workspaceRoot: canonicalRoot, surfaces };
	} catch {
		// Missing, corrupt, or unreadable authority is never implicit consent.
		return null;
	}
}

/** Whether this workspace still carries an operator pin for the named surface. */
export function hasProjectSurfaceTrust(workspaceRoot: string, surface: ProjectTrustSurface): boolean {
	try {
		const approval = readRecord(surfaceRoot(workspaceRoot, surface))?.surfaces[surface];
		return approval !== undefined && !isRevokedApproval(approval);
	} catch {
		// A missing workspace cannot carry consent.
		return false;
	}
}

/**
 * Whether this workspace carries a safety approval for its own canonical
 * `.pancode/safety.yaml` at `policyPath` (any content hash, used when the file
 * exists on disk but cannot be read). A moved, symlinked or ancestor file
 * outside the workspace's safety root does not match.
 */
export function hasApprovedSafetyPolicyPath(workspaceRoot: string, policyPath: string): boolean {
	try {
		const root = surfaceRoot(workspaceRoot, "safety");
		if (readRecord(root)?.surfaces.safety === undefined) return false;
		return resolve(policyPath) === join(root, ".pancode", "safety.yaml");
	} catch {
		return false;
	}
}

/**
 * Package surfaces approve identity sets that a digest cannot be checked
 * against, so they are refused here; read them through captureProjectSurface.
 */
export function projectSurfaceTrust(
	workspaceRoot: string,
	surface: Exclude<ProjectTrustSurface, PackageTrustSurface>,
	contentHash: string,
): WorkspaceTrustVerdict {
	if (isPackageSurface(surface)) throw new Error(`project ${surface} trust needs captureProjectSurface, not a digest`);
	if (!PROJECT_TRUST_SURFACES.includes(surface) || !SHA256.test(contentHash)) return "untrusted";
	try {
		const root = surfaceRoot(workspaceRoot, surface);
		const approved = readRecord(root)?.surfaces[surface];
		return typeof approved !== "string" ? "untrusted" : approved === contentHash ? "trusted" : "changed";
	} catch {
		return "untrusted";
	}
}

const AGENT_TRUST_WRITE_ERROR =
	"project trust grants are operator-only and cannot be recorded from a process started under a PanCode agent; ask the operator to run /trust or pancode config trust";

/** Throws when running under a PanCode agent process so callers can refuse before mutating trusted project files. */
export function assertOperatorTrustWriter(): void {
	if (startedUnderPancodeAgent()) throw new Error(AGENT_TRUST_WRITE_ERROR);
}

/** Operator-only writer. Callers must present the reviewed digest, never auto-approve on load. */
export function recordProjectSurfaceTrust(
	workspaceRoot: string,
	surface: ProjectTrustSurface,
	contentHash: string,
): void {
	assertOperatorTrustWriter();
	if (!PROJECT_TRUST_SURFACES.includes(surface) || !SHA256.test(contentHash))
		throw new Error("trust requires a full SHA-256 digest");
	writeSurfaceApproval(workspaceRoot, surface, contentHash);
}

/**
 * Operator-only writer for a reviewed package snapshot. The identities come
 * from the snapshot's captured bytes, so approval covers exactly what was
 * reviewed. State with a record that pins no content falls back to its bytes.
 */
export function recordProjectPackageTrust(snapshot: ProjectSurfaceSnapshot): void {
	assertOperatorTrustWriter();
	const surface = snapshot.surface;
	if (!isPackageSurface(surface)) throw new Error(`project ${surface} is not a package surface`);
	if (snapshot.contentHash === null || !SHA256.test(snapshot.contentHash))
		throw new Error("trust requires a full SHA-256 digest");
	const packages = packageIdentities(surface, snapshot.files[0]?.text ?? null);
	if (packages === null) throw new Error(`project ${surface} install state cannot be parsed; trust was not recorded`);
	writeSurfaceApproval(
		snapshot.workspaceRoot,
		surface,
		packages.pinned ? { identities: packages.all } : snapshot.contentHash,
	);
}

function writeRecord(record: WorkspaceTrustRecord): void {
	safeResourceWrite(
		recordPath(record.workspaceRoot),
		`${JSON.stringify({ version: 2, workspaceRoot: canonicalizeExistingPath(record.workspaceRoot), surfaces: record.surfaces }, null, 2)}\n`,
		{ mode: 0o600 },
	);
}

function writeSurfaceApproval(workspaceRoot: string, surface: ProjectTrustSurface, approval: SurfaceApproval): void {
	const root = surfaceRoot(workspaceRoot, surface);
	if (configRootRemoved()) throw new Error("PanCode config was removed; trust was not recorded");
	pancodeConfigDir();
	withStateFileLockSync(recordPath(root), () => {
		if (configRootRemoved()) throw new Error("PanCode config was removed; trust was not recorded");
		const record: WorkspaceTrustRecord = readRecord(root) ?? { workspaceRoot: root, surfaces: {} };
		record.surfaces[surface] = approval;
		writeRecord(record);
	});
}

export function revokeProjectSurfaceTrust(workspaceRoot: string, surface: ProjectTrustSurface): void {
	const root = surfaceRoot(workspaceRoot, surface);
	if (configRootRemoved()) return;
	const optOut = surface === "settings" && linkedWorktreeOrigin(root) !== null;
	if (!optOut && !readRecord(root)) return;
	if (optOut) pancodeConfigDir();
	withStateFileLockSync(recordPath(root), () => {
		if (configRootRemoved()) return;
		const existing = readRecord(root);
		if (!optOut && existing === null) return;
		const record: WorkspaceTrustRecord = existing ?? { workspaceRoot: root, surfaces: {} };
		if (optOut) record.surfaces[surface] = { revoked: true };
		else delete record.surfaces[surface];
		writeRecord(record);
	});
}

function surfacePaths(root: string, surface: ProjectTrustSurface): string[] {
	if (surface === "extensions" || surface === "plugins") {
		// The install state records every project package's content digest and the
		// loaders reverify each tree against it, so the identities parsed from this
		// one file pin the project packages the operator reviewed.
		return [join(root, ".pancode", surface, "state.json")];
	}
	if (surface === "handbook") {
		// Pinned for a repository a session did not start in, whose handbook
		// would otherwise reach a prompt only as rules its tree verifies.
		return HANDBOOK_TRUST_FILES.map((name) => join(root, name));
	}
	if (surface !== "safety") {
		return [join(root, ".pancode", `${surface}.yaml`), join(root, ".pancode", `${surface}.local.yaml`)];
	}
	// Match safety policy discovery. An ancestor's policy still needs consent
	// for this workspace; trusting the parent never implicitly trusts a child.
	for (const dir of projectLookupDirs(root)) {
		const candidate = join(dir, ".pancode", "safety.yaml");
		if (existsSync(candidate)) return [candidate];
	}
	return [join(root, ".pancode", "safety.yaml")];
}

/**
 * Repository files a hook declaration names by relative path (`./scripts/lint.sh`,
 * `scripts/check.py`), resolved from the workspace root and from each declared
 * `cwd`, with their content hashes: approving the hooks file then pins the
 * scripts it runs, so an edit to one asks again. Only regular files inside
 * the root count; a declaration naming none keeps its plain hash.
 */
function hookScripts(root: string, files: ReadonlyArray<ProjectSurfaceFile>): ProjectSurfaceFile[] {
	const entries = new Map<string, ProjectSurfaceFile>();
	let realRoot = root;
	try {
		realRoot = realpathSync(root);
	} catch {
		// Keep the spelled root.
	}
	for (const file of files) {
		if (file.text === null) continue;
		const bases = [root];
		for (const match of file.text.matchAll(/^\s*-?\s*cwd\s*:\s*["']?([^"'#\s]+)/gmu)) {
			if (match[1] !== undefined) bases.push(resolve(root, match[1]));
		}
		for (const match of file.text.matchAll(/[\w.@+~-]*\/[\w./@+~-]*/gu)) {
			const word = match[0];
			if (word.startsWith("/") || word.includes("://")) continue;
			for (const base of bases) {
				const target = resolve(base, word);
				if (entries.has(target)) continue;
				try {
					const real = realpathSync(target);
					const rel = relative(realRoot, real);
					if (relativePathEscapes(rel) || !statSync(real).isFile()) continue;
					const bytes = readFileSync(real);
					entries.set(target, { path: target, text: bytes.toString("utf8"), hash: sha256Hex(bytes) });
				} catch {
					// A word that names no readable file pins nothing.
				}
			}
		}
	}
	return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Safety entries resolve relative to their canonical source, so provenance is authority too. */
export function safetySurfaceTrustHash(sourcePath: string, contentHash: string): string {
	// Behind a link left unread the path is the resolved one an earlier approval recorded, and the link itself leads
	// somewhere else, so only the very path and hash the user approved match.
	const source = unreadLinkError(sourcePath) === null ? canonicalizeExistingPath(sourcePath) : sourcePath;
	return sha256Hex(JSON.stringify([[source, contentHash]]));
}

function resolveLinkedCommonDir(linkedGitDir: string): string | null {
	const commonFile = join(linkedGitDir, "commondir");
	try {
		if (lstatSync(commonFile).isFile()) {
			const raw = readFileSync(commonFile, "utf8").trim();
			if (raw.length > 0) return realpathSync(resolve(linkedGitDir, raw));
		}
	} catch {
		// Fall through to the `<main>/.git/worktrees/<name>` layout check below.
	}
	const parent = dirname(linkedGitDir);
	const grandParent = dirname(parent);
	return basename(parent) === "worktrees" && basename(grandParent) === ".git" ? realpathSync(grandParent) : null;
}

/**
 * The canonical main checkout root for a linked git worktree, read solely from
 * Git's on-disk files (`.git` pointer, `commondir` or `<main>/.git/worktrees/<name>`,
 * and the main repository's `<common>/worktrees/<name>/gitdir` back-link), never
 * spawning git. Returns null when `workspace` is not a vouched-for linked worktree.
 */
function linkedWorktreeOrigin(workspace: string): string | null {
	try {
		const worktree = realpathSync(resolve(workspace));
		const dotGit = join(worktree, ".git");
		// A linked worktree's `.git` is a regular file; a primary checkout's is a directory.
		if (!lstatSync(dotGit).isFile()) return null;
		const gitdir = /^gitdir:\s*(.+?)\s*$/mu.exec(readFileSync(dotGit, "utf8"))?.[1];
		if (gitdir === undefined) return null;
		const linkedGitDir = realpathSync(resolve(worktree, gitdir));
		if (!statSync(linkedGitDir).isDirectory()) return null;
		const commonDir = resolveLinkedCommonDir(linkedGitDir);
		if (commonDir === null || basename(commonDir) !== ".git" || !statSync(commonDir).isDirectory()) return null;
		// Verify the main repository's own admin directory vouches back for this exact worktree,
		// so an unrelated directory cannot forge a `.git` file pointing at a trusted checkout.
		const adminDir = realpathSync(join(commonDir, "worktrees", basename(linkedGitDir)));
		if (adminDir !== linkedGitDir) return null;
		const backLinkPath = join(adminDir, "gitdir");
		if (!lstatSync(backLinkPath).isFile()) return null;
		const backLink = readFileSync(backLinkPath, "utf8").trim();
		if (backLink.length === 0) return null;
		const resolvedBackLink = resolve(adminDir, backLink.replaceAll("\\", "/"));
		if (basename(resolvedBackLink) !== ".git" || realpathSync(dirname(resolvedBackLink)) !== worktree) return null;
		const mainRoot = realpathSync(dirname(commonDir));
		return mainRoot === worktree ? null : mainRoot;
	} catch {
		// Not a linked worktree, or an unreadable pointer/admin directory: nothing is inherited.
		return null;
	}
}

/**
 * Root-relative digest of a `"settings"` snapshot's captured files after
 * verifying that every existing file's physical target stays inside the
 * canonical workspace root. Returns null if any file could not be read,
 * escapes its workspace root, or cannot be resolved via `realpathSync`.
 */
function settingsRelativeDigest(snapshot: ProjectSurfaceSnapshot): string | null {
	if (snapshot.contentHash === null) return null;
	let canonicalWorktreeRoot: string;
	try {
		canonicalWorktreeRoot = realpathSync(snapshot.workspaceRoot);
	} catch {
		return null;
	}
	const entries: Array<[string, string | null]> = [];
	for (const file of snapshot.files) {
		const rel = relative(snapshot.workspaceRoot, file.path).replaceAll("\\", "/");
		if (file.text !== null) {
			if (relativePathEscapes(rel)) return null;
			try {
				if (relativePathEscapes(relative(canonicalWorktreeRoot, realpathSync(file.path)))) return null;
			} catch {
				return null;
			}
		}
		entries.push([rel, file.hash]);
	}
	return sha256Hex(JSON.stringify(entries));
}

/**
 * A task worktree PanCode created inherits its trusted origin's approval of the
 * package surfaces while its enabled package identities are within the origin's
 * approved set, or its install state is byte-identical to the origin's. A
 * linked git worktree vouched for by its main checkout inherits `"settings"`
 * approval while its contained settings files are byte-for-byte identical to
 * the main checkout's. Either way the worktree runs nothing the operator did
 * not approve. Returns the origin approval it inherits.
 */
function inheritedOriginApproval(snapshot: ProjectSurfaceSnapshot): SurfaceApproval | undefined {
	if (snapshot.contentHash === null) return undefined;
	if (isPackageSurface(snapshot.surface)) {
		const file = snapshot.files[0];
		if (file?.hash === undefined || file.hash === null) return undefined;
		const origin = taskWorktreeOrigin(snapshot.workspaceRoot);
		if (origin === null) return undefined;
		const { snapshot: approved, approval } = captureOwnProjectSurfaceWithApproval(origin, snapshot.surface);
		if (approved.verdict !== "trusted" || approval === undefined || isRevokedApproval(approval)) return undefined;
		if (approved.files[0]?.hash === file.hash) return approval;
		const packages = packageIdentities(snapshot.surface, file.text);
		return packages !== null && identitiesApproved(packages, approval) ? approval : undefined;
	}
	if (snapshot.surface !== "settings") return undefined;
	const origin = linkedWorktreeOrigin(snapshot.workspaceRoot);
	if (origin === null) return undefined;
	const { snapshot: approved, approval } = captureOwnProjectSurfaceWithApproval(origin, "settings");
	if (approved.verdict !== "trusted" || typeof approval !== "string" || approval !== approved.contentHash)
		return undefined;
	const snapshotDigest = settingsRelativeDigest(snapshot);
	const approvedDigest = settingsRelativeDigest(approved);
	return snapshotDigest !== null && snapshotDigest === approvedDigest ? approval : undefined;
}

/** Removals and disables never need consent; unparseable state is never trusted. */
function ownSurfaceVerdict(
	surface: ProjectTrustSurface,
	files: ReadonlyArray<ProjectSurfaceFile>,
	contentHash: string | null,
	approval: SurfaceApproval | undefined,
): WorkspaceTrustVerdict {
	if (contentHash === null || approval === undefined || isRevokedApproval(approval)) return "untrusted";
	if (isPackageSurface(surface)) {
		const packages = packageIdentities(surface, files[0]?.text ?? null);
		if (packages === null) return "untrusted";
		if (typeof approval === "string") return approval === contentHash ? "trusted" : "changed";
		return identitiesApproved(packages, approval) ? "trusted" : "changed";
	}
	return typeof approval !== "string" ? "untrusted" : approval === contentHash ? "trusted" : "changed";
}

/** Capture once, hash once, and let loaders parse exactly the admitted bytes. */
export function captureProjectSurface(workspaceRoot: string, surface: ProjectTrustSurface): ProjectSurfaceSnapshot {
	return captureWithApproval(workspaceRoot, surface).snapshot;
}

/** The snapshot and the approval its trusted verdict rests on, own or inherited. */
function captureWithApproval(
	workspaceRoot: string,
	surface: ProjectTrustSurface,
): { snapshot: ProjectSurfaceSnapshot; approval: SurfaceApproval | undefined } {
	const { snapshot: own, approval: ownApproval } = captureOwnProjectSurfaceWithApproval(workspaceRoot, surface);
	if (own.verdict === "trusted") return { snapshot: own, approval: ownApproval };
	if (isRevokedApproval(ownApproval)) return { snapshot: own, approval: undefined };
	const inherited = inheritedOriginApproval(own);
	return inherited === undefined
		? {
				snapshot: own,
				approval: own.verdict === "changed" ? ownApproval : undefined,
			}
		: { snapshot: { ...own, verdict: "trusted" }, approval: inherited };
}

function captureOwnProjectSurfaceWithApproval(
	workspaceRoot: string,
	surface: ProjectTrustSurface,
): { snapshot: ProjectSurfaceSnapshot; approval: SurfaceApproval | undefined } {
	let root = resolve(workspaceRoot);
	try {
		root = surfaceRoot(root, surface);
	} catch {
		// A missing workspace has no authority; keep inspection best-effort.
	}
	const files = surfacePaths(root, surface).map((path): ProjectSurfaceFile => {
		try {
			const capturedPath = surface === "safety" ? realpathSync(path) : path;
			const bytes = readFileSync(capturedPath);
			return { path: capturedPath, text: bytes.toString("utf8"), hash: sha256Hex(bytes) };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, text: null, hash: null };
			return { path, text: null, hash: null, error: `cannot read ${path}` };
		}
	});
	const scripts = surface === "hooks" ? hookScripts(root, files) : [];
	const contentHash = files.some((file) => file.error !== undefined)
		? null
		: surface === "safety"
			? files[0]?.hash
				? safetySurfaceTrustHash(files[0].path, files[0].hash)
				: null
			: sha256Hex(
					JSON.stringify([
						...files.map((file) => [file.path, file.hash]),
						...scripts.map((script) => [script.path, script.hash]),
					]),
				);
	const approval = readRecord(root)?.surfaces[surface];
	return {
		snapshot: {
			workspaceRoot: root,
			surface,
			files,
			contentHash,
			...(surface === "hooks" ? { scripts } : {}),
			verdict: ownSurfaceVerdict(surface, files, contentHash, approval),
		},
		approval,
	};
}

function captureOwnProjectSurface(workspaceRoot: string, surface: ProjectTrustSurface): ProjectSurfaceSnapshot {
	return captureOwnProjectSurfaceWithApproval(workspaceRoot, surface).snapshot;
}

/** Whether the operator approved this workspace's project-scoped extensions or plugins. */
export function projectPackagesTrusted(workspaceRoot: string, surface: "extensions" | "plugins"): boolean {
	try {
		return captureProjectSurface(workspaceRoot, surface).verdict === "trusted";
	} catch {
		// Authority that cannot be read is never consent.
		return false;
	}
}

interface ProjectPackageTrust {
	verdict: WorkspaceTrustVerdict;
	/** Install-state ids whose own record is approved. Empty unless the surface is trusted. */
	approvedIds: ReadonlySet<string>;
}

/**
 * Per-record consent for a package surface. The surface verdict checks only
 * enabled identities, so a trusted surface can still hold a disabled record
 * nobody approved. Loaders block every record outside approvedIds, so such a
 * record neither loads nor shadows a user copy of the same id.
 */
export function projectPackageTrust(workspaceRoot: string, surface: PackageTrustSurface): ProjectPackageTrust {
	try {
		const { snapshot, approval } = captureWithApproval(workspaceRoot, surface);
		const packages = packageIdentities(surface, snapshot.files[0]?.text ?? null);
		if (packages === null || approval === undefined || isRevokedApproval(approval))
			return { verdict: snapshot.verdict === "trusted" ? "changed" : snapshot.verdict, approvedIds: new Set() };
		// A matching byte digest approved every record the operator reviewed in those bytes.
		if (typeof approval === "string") {
			if (snapshot.verdict !== "trusted") return { verdict: snapshot.verdict, approvedIds: new Set() };
			return { verdict: "trusted", approvedIds: new Set(packages.byId.keys()) };
		}
		// Per-package identity approval: an approved package stays trusted only while its current
		// identity hash equals an approved one; an unrelated install marks the surface "changed"
		// without revoking unchanged already-approved packages, and a modified hash stays blocked.
		if (!packages.pinned)
			return { verdict: snapshot.verdict === "trusted" ? "changed" : snapshot.verdict, approvedIds: new Set() };
		const approved = new Set(approval.identities);
		const approvedIds = new Set<string>();
		for (const [id, identity] of packages.byId) if (identity !== null && approved.has(identity)) approvedIds.add(id);
		return { verdict: snapshot.verdict, approvedIds };
	} catch {
		// Authority that cannot be read is never consent.
		return { verdict: "untrusted", approvedIds: new Set() };
	}
}

/** What an operator install may approve, captured before the install runs. */
export interface ProjectInstallBaseline {
	surface: PackageTrustSurface;
	/** This workspace's own approval before the install, so a revoke in the window is seen. */
	approval: SurfaceApproval | null;
	/** Identities approved, or enabled under an approved surface, before the install. */
	approved: string[];
}

/**
 * Call before an operator install. The surface may be approved after the
 * install only when it had no install state or its state was trusted, so an
 * install never launders packages nobody approved. Returns null otherwise.
 */
export function captureProjectInstallBaseline(
	workspaceRoot: string,
	surface: PackageTrustSurface,
): ProjectInstallBaseline | null {
	try {
		const { snapshot, approval: effective } = captureWithApproval(workspaceRoot, surface);
		const approval = readRecord(snapshot.workspaceRoot)?.surfaces[surface] ?? null;
		const text = snapshot.files[0]?.text ?? null;
		if (text === null) return snapshot.files[0]?.error === undefined ? { surface, approval, approved: [] } : null;
		if (snapshot.verdict !== "trusted") return null;
		const packages = packageIdentities(surface, text);
		if (packages === null) return null;
		// A trusted surface approves its enabled identities. A matching byte digest
		// also approved the disabled ones, which the operator reviewed with them.
		const approved = new Set(packages.enabled);
		if (isIdentityApproval(effective)) for (const identity of effective.identities) approved.add(identity);
		else if (typeof effective === "string") for (const identity of packages.all) approved.add(identity);
		return { surface, approval, approved: [...approved] };
	} catch {
		// Authority that cannot be read is never consent.
		return null;
	}
}

/**
 * The identities approved right before an install's approval is written,
 * read under the trust record lock. Null when the surface lost the approval
 * the baseline saw, so a revoke in the install window is never undone.
 */
function approvedAtCommit(current: SurfaceApproval | undefined, baseline: ProjectInstallBaseline): string[] | null {
	if (current === undefined || isRevokedApproval(current)) return baseline.approval === null ? baseline.approved : null;
	if (isIdentityApproval(current))
		return baseline.approval === null ? [...current.identities, ...baseline.approved] : current.identities;
	return current === baseline.approval ? baseline.approved : null;
}

/**
 * Approves the operator's own install into a project: the identities of the
 * records this install wrote, added to the surface's approved set as it stands
 * under the lock. A record is approved only while it still carries the content
 * digest the install wrote, so a record another writer added or replaced in the
 * install window (an interop import with --force) stays unapproved. It records identities, never a byte digest. Archive
 * imports and imports from other tools never call it, and enable or later
 * changes by anyone else need `config trust`. Returns whether the new state
 * was approved.
 */
export function approveOperatorProjectInstall(
	workspaceRoot: string,
	baseline: ProjectInstallBaseline,
	written: ReadonlyArray<{ id: string; contentDigest: string }>,
): boolean {
	if (startedUnderPancodeAgent()) return false;
	try {
		const root = surfaceRoot(workspaceRoot, baseline.surface);
		if (configRootRemoved()) return false;
		pancodeConfigDir();
		return withStateFileLockSync(recordPath(root), () => {
			if (configRootRemoved()) return false;
			const snapshot = captureOwnProjectSurface(root, baseline.surface);
			const packages = packageIdentities(baseline.surface, snapshot.files[0]?.text ?? null);
			if (packages === null) return false;
			const record: WorkspaceTrustRecord = readRecord(root) ?? { workspaceRoot: root, surfaces: {} };
			const before = approvedAtCommit(record.surfaces[baseline.surface], baseline);
			if (before === null) return false;
			// Records without a content digest pin no content, so only a review approves them.
			const ours = written.flatMap(({ id, contentDigest }) => {
				const identity = packages.byId.get(id);
				return typeof identity === "string" && packages.digestById.get(id) === contentDigest ? [identity] : [];
			});
			const approval = { identities: [...new Set([...before, ...ours])].sort() };
			record.surfaces[baseline.surface] = approval;
			writeRecord(record);
			return identitiesApproved(packages, approval);
		});
	} catch {
		// The install already succeeded; without the record the package stays
		// unloaded and the trust notice names the command that approves it.
		return false;
	}
}

export interface ProjectPackageEntry {
	id: string;
	source: string | null;
	/** Canonical JSON of the recorded origin, which is part of the identity. */
	origin: string | null;
	trust: string | null;
	/** A plugin record's kind; extension records carry none. */
	kind: string | null;
	contentDigest: string | null;
	envelopeDigest: string | null;
	enabled: boolean;
	/** The packs whose `requires` brought this record in, as the record states them; not part of the identity. */
	requiredBy: string[];
}

/**
 * The packages a package surface snapshot approves, so `config trust` can
 * show identities instead of install-state text. Null when the state cannot be
 * parsed, which approval refuses too.
 */
export function projectPackageEntries(snapshot: ProjectSurfaceSnapshot): ProjectPackageEntry[] | null {
	if (!isPackageSurface(snapshot.surface)) return null;
	const text = snapshot.files[0]?.text ?? null;
	if (text === null) return [];
	if (packageIdentities(snapshot.surface, text) === null) return null;
	const raw = JSON.parse(text) as { installed: Record<string, Record<string, unknown>>; disabled: string[] };
	return Object.entries(raw.installed)
		.map(([id, entry]) => ({
			id,
			source: typeof entry.source === "string" ? entry.source : null,
			origin: entry.origin === undefined ? null : canonicalJson(entry.origin),
			trust: typeof entry.trust === "string" ? entry.trust : null,
			kind: typeof entry.kind === "string" ? entry.kind : null,
			contentDigest: typeof entry.contentDigest === "string" ? entry.contentDigest : null,
			envelopeDigest: typeof entry.envelopeDigest === "string" ? entry.envelopeDigest : null,
			enabled: !raw.disabled.includes(id),
			requiredBy: Array.isArray(entry.requiredBy)
				? entry.requiredBy.filter((ref): ref is string => typeof ref === "string")
				: [],
		}))
		.sort((a, b) => a.id.localeCompare(b.id));
}

export function projectSurfaceTrustNotice(snapshot: ProjectSurfaceSnapshot, filePath: string): string {
	// A hooks approval pins the scripts it runs too; name them, since the edit may be in one of them.
	const scripts =
		snapshot.verdict === "changed" && snapshot.scripts !== undefined && snapshot.scripts.length > 0
			? ` (or a script it runs: ${snapshot.scripts.map((script) => relative(snapshot.workspaceRoot, script.path)).join(", ")})`
			: "";
	return `${filePath}${scripts} is ${snapshot.verdict}; project ${snapshot.surface} ignored. Review with pancode config trust ${snapshot.surface}.`;
}
