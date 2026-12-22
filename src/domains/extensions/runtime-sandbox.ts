// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, mkdirSync, rmdirSync } from "node:fs";
import path from "node:path";
import type { ExtensionRuntimeDeclarationV2 } from "@pancode/sdk/pack";
import { canonicalizeExistingPath } from "../../core/path-canonical.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { repositoryRoot } from "../../core/project-root.js";
import { sandboxAvailability } from "../../core/sandbox/availability.js";
import { discoverSecretMasks } from "../../core/sandbox/secret-files.js";
import {
	type SandboxAvailability,
	type SandboxBackend,
	type SandboxMaskedPath,
	type SandboxMode,
	type UnixSocketMode,
	WORKER_SANDBOX_SPEC_VERSION,
} from "../../core/sandbox/types.js";
import {
	composeWorkerSandboxInvocation,
	settingsFileMasks,
	workerSandboxMasks,
} from "../../core/sandbox/worker-process.js";
import { taskWorktreeClaimParent } from "../../core/task-worktree-claim.js";
import { workspaceTrustDirectory } from "../../core/workspace-trust.js";
import { pancodeConfigDir } from "../../core/xdg.js";

/**
 * The declaration a runtime starts with in a read-only session, which leaves
 * every user file unchanged. Its workspace write roots are dropped, so none is
 * created or bound; its `store` root stays, being PanCode's own home. A runtime
 * that may run programs is refused unless bubblewrap confines them, since a
 * program escapes the Node flags and Seatbelt leaves the shared temp
 * directories writable.
 */
export function readOnlyRuntimeDeclaration(
	declaration: ExtensionRuntimeDeclarationV2,
	availability: SandboxAvailability = sandboxAvailability(),
): ExtensionRuntimeDeclarationV2 {
	if ((declaration.binaries?.length ?? 0) > 0)
		throw new Error("this session is read-only and the runtime declares external programs that run outside the sandbox");
	if (declaration.permissions.exec && !(availability.available && availability.backend === "bwrap"))
		throw new Error(
			"this session is read-only and the runtime may run programs, which only a bubblewrap sandbox keeps from changing user files",
		);
	const write = declaration.permissions.fs.write.filter((entry) => entry === "store");
	return { ...declaration, permissions: { ...declaration.permissions, fs: { ...declaration.permissions.fs, write } } };
}

/**
 * What confines one runtime beyond its Node permission flags, said the way
 * `/extensions` shows it. The flags are a seat belt against mistakes; the OS
 * sandbox is what actually refuses a socket or a write outside the roots.
 */
export interface ExtensionSandboxReport {
	/** The OS backend wrapping the child, or null when only the Node flags apply. */
	backend: SandboxBackend | null;
	/** `blocked` and `allowed` follow the declaration; `unenforced` is a declared `net: false` nothing enforces. */
	network: "blocked" | "allowed" | "unenforced";
	/** Why no OS sandbox wrapped the child, when none did. */
	reason?: string;
}

interface ExtensionLaunchRoots {
	workspace: string;
	/** The private package copy; its parent is the per-runtime temporary directory. */
	packageCopy: string;
	storeDir: string;
	bootstrap: string;
}

interface ExtensionLaunch {
	file: string;
	args: string[];
	report: ExtensionSandboxReport;
}

/** Paths a runtime tool or a subprocess it starts must never write: project and user installed trees, state, trust and policy. */
function managedPaths(workspace: string): string[] {
	return [path.join(workspace, ".pancode"), pancodeConfigDir(), workspaceTrustDirectory()].map((entry) =>
		canonicalizeExistingPath(entry),
	);
}

/**
 * Refuse a declared write root that reaches PanCode's own installed resources,
 * state, trust, policy or Git metadata, by name, as a broad ancestor or through an alias.
 * Roots resolve physically here, so a link inside the workspace cannot name
 * `.pancode` under another spelling, and a root that lands outside the
 * workspace is refused too.
 */
function assertDeclaredWriteRoots(declaration: ExtensionRuntimeDeclarationV2, workspace: string): void {
	const home = canonicalizeExistingPath(workspace);
	const managed = managedPaths(home);
	for (const entry of declaration.permissions.fs.write) {
		if (entry === "store") continue;
		const root = canonicalizeExistingPath(path.join(home, entry));
		if (!isSameOrDescendant(root, home)) throw new Error(`declared write root ${entry} resolves outside the workspace`);
		const hit = managed.find(
			(protectedPath) => isSameOrDescendant(root, protectedPath) || isSameOrDescendant(protectedPath, root),
		);
		if (hit) throw new Error(`declared write root ${entry} overlaps PanCode-managed path ${hit}`);
		// The sandbox keeps Git metadata read-only, and creating the root would plant a .git in a non-repository.
		if (isSameOrDescendant(root, path.join(home, ".git")))
			throw new Error(`declared write root ${entry} is inside Git metadata`);
	}
}

/**
 * Validate every declared workspace write root without creating any missing directory.
 * Refuses escapes, managed paths, Git metadata, and non-directory components on disk,
 * and returns which declared roots currently exist (and can be bound) vs which are absent.
 */
export function validateDeclaredWriteRoots(
	declaration: ExtensionRuntimeDeclarationV2,
	workspace: string,
): { existing: string[]; absent: string[] } {
	assertDeclaredWriteRoots(declaration, workspace);
	const home = canonicalizeExistingPath(workspace);
	const existing: string[] = [];
	const absent: string[] = [];
	for (const entry of declaration.permissions.fs.write) {
		if (entry === "store") continue;
		const full = path.join(home, entry);
		assertPlainDir(home, full, `declared write root ${entry}`);
		if (existsSync(full)) existing.push(entry);
		else absent.push(entry);
	}
	return { existing, absent };
}

/** Remove the write roots `prepareDeclaredWriteRoots` made that are still empty, deepest first; content is never removed. */
export function releaseCreatedRoots(created: ReadonlyArray<string>): void {
	for (const directory of [...created].reverse()) {
		try {
			rmdirSync(directory);
		} catch {
			/* Not empty, already gone, or replaced: leave it. */
		}
	}
}

/**
 * Create the declared write roots that do not exist yet, so the OS sandbox binds
 * exactly each declared directory and never a parent. This runs after
 * `assertDeclaredWriteRoots`, one component at a time from the physical
 * workspace, and refuses any component that is not a plain directory: a root
 * never exists through a link, and a link cannot be swapped in underneath it.
 * On any failure, removes any directories created during this call before rethrowing.
 */
export function prepareDeclaredWriteRoots(declaration: ExtensionRuntimeDeclarationV2, workspace: string): string[] {
	assertDeclaredWriteRoots(declaration, workspace);
	const home = canonicalizeExistingPath(workspace);
	const created: string[] = [];
	try {
		for (const entry of declaration.permissions.fs.write) {
			if (entry === "store") continue;
			createPlainDirectories(home, entry.split("/"), `declared write root ${entry}`, created);
		}
		return created;
	} catch (error) {
		releaseCreatedRoots(created);
		throw error;
	}
}

/** Create `segments` below `base` one component at a time, recording created paths in `created` for rollback. */
function createPlainDirectories(base: string, segments: ReadonlyArray<string>, label: string, created: string[]): void {
	let current = base;
	for (const segment of segments) {
		if (segment === ".") continue;
		current = path.join(current, segment);
		try {
			mkdirSync(current);
			created.push(current);
		} catch (error) {
			// An existing component is checked below; any other failure leaves the root unusable.
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		if (!lstatSync(current).isDirectory())
			throw new Error(`${label} passes through ${current}, which is not a plain directory`);
	}
}

/**
 * Verify that any existing components of `dir` below `root` are plain directories, without creating missing ones.
 */
function assertPlainDir(root: string, dir: string, label: string): void {
	let current = root;
	for (const segment of path.relative(root, dir).split(path.sep)) {
		if (segment === "" || segment === ".") continue;
		current = path.join(current, segment);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (!stat.isDirectory()) throw new Error(`${label} passes through ${current}, which is not a plain directory`);
	}
}

/**
 * Hide PanCode's settings.yaml, which can hold connection auth headers, and every copy beside it. The whole config directory is
 * masked: a settings save renames a new file over settings.yaml, which would drop a mask mounted on the old file, and a
 * backup written after launch would never have had one. The child reads nothing there, so only a config directory that
 * holds one of its own roots falls back to masking the files present at launch.
 */
function settingsMasks(roots: ExtensionLaunchRoots, writable: Iterable<string>): SandboxMaskedPath[] {
	const config = canonicalizeExistingPath(pancodeConfigDir());
	const needed = [roots.workspace, roots.packageCopy, roots.bootstrap, roots.storeDir, ...writable];
	if (needed.some((entry) => isSameOrDescendant(canonicalizeExistingPath(entry), config))) return settingsFileMasks();
	return [{ path: config, kind: "directory" }];
}

/** Hide `.pancode/data/`, where project data lives, and `.pancode/worktrees/`, where task worktrees live, behind empty tmpfs mounts. */
function projectMasks(workspace: string): SandboxMaskedPath[] {
	const root = repositoryRoot(workspace);
	const directories = [path.join(root ?? workspace, ".pancode", "data")];
	if (root !== null) directories.push(taskWorktreeClaimParent(root));
	return directories.flatMap((directory): SandboxMaskedPath[] => {
		try {
			return lstatSync(directory).isDirectory() ? [{ path: directory, kind: "directory" }] : [];
		} catch {
			// Nothing there to hide.
			return [];
		}
	});
}

/**
 * Secret files (`.env`, private keys, token files) in the workspace and in each other directory the manifest declares
 * readable, masked as a dispatched worker's are. `home` is left to the home credential masks; a scan of the whole home
 * would hit the scan cap long before it found anything those masks miss.
 */
function workspaceSecretMasks(
	declaration: ExtensionRuntimeDeclarationV2,
	workspace: string,
	base: ReadonlyArray<SandboxMaskedPath>,
): SandboxMaskedPath[] {
	const workspaceRoots = [workspace];
	for (const entry of declaration.permissions.fs.read)
		if (entry !== "workspace" && entry !== "home")
			workspaceRoots.push(path.isAbsolute(entry) ? entry : path.join(workspace, entry));
	return discoverSecretMasks({ workspaceRoots }, base).masks;
}

/**
 * Compose the child's launch. With an OS sandbox the child runs read-only
 * outside its declared write roots, with secrets masked, PanCode-managed paths
 * re-bound read-only, new Unix-domain sockets refused unless the operator
 * allowed them, and an empty network namespace unless `net` is declared.
 * Without one the child runs under the Node flags alone and the report says so,
 * so a declared `net: false` is never presented as enforced. Under
 * `safety.sandbox: required` it does not run at all, as a worker would not.
 */
export function planExtensionLaunch(input: {
	declaration: ExtensionRuntimeDeclarationV2;
	roots: ExtensionLaunchRoots;
	argv: ReadonlyArray<string>;
	availability?: SandboxAvailability;
	/** The operator's `safety.sandboxUnixSockets`; absent blocks them, as in every other sandbox. */
	unixSockets?: UnixSocketMode;
	/** The operator's `safety.sandbox`; `required` refuses a launch no OS sandbox confines. */
	sandboxMode?: SandboxMode;
}): ExtensionLaunch {
	const launch = planLaunch(input);
	if (input.sandboxMode === "required" && launch.report.backend === null)
		throw new Error(
			`safety.sandbox is "required" but no OS sandbox confines this extension runtime (${launch.report.reason ?? "unavailable"}); it was not started`,
		);
	return launch;
}

function planLaunch(input: {
	declaration: ExtensionRuntimeDeclarationV2;
	roots: ExtensionLaunchRoots;
	argv: ReadonlyArray<string>;
	availability?: SandboxAvailability;
	unixSockets?: UnixSocketMode;
}): ExtensionLaunch {
	const { declaration, roots, argv } = input;
	const net = declaration.permissions.net;
	const availability = input.availability ?? sandboxAvailability();
	const [file, ...args] = argv;
	if (file === undefined) throw new Error("extension launch has no command");
	const unenforced: ExtensionLaunch = {
		file,
		args,
		report: {
			backend: null,
			network: net ? "allowed" : "unenforced",
			reason: availability.reason ?? "no OS sandbox backend",
		},
	};
	if (!availability.available) return unenforced;
	const workspace = canonicalizeExistingPath(roots.workspace);
	const writable = new Set<string>();
	if (declaration.permissions.fs.write.includes("store")) writable.add(roots.storeDir);
	for (const entry of declaration.permissions.fs.write) {
		if (entry === "store") continue;
		const full = path.join(workspace, entry);
		if (existsSync(full)) writable.add(full);
	}
	let invocation: ReturnType<typeof composeWorkerSandboxInvocation>;
	try {
		// An extension never reads PanCode's settings, which can hold connection auth headers, so they are masked always.
		const base = [...workerSandboxMasks(), ...settingsMasks(roots, writable), ...projectMasks(workspace)];
		invocation = composeWorkerSandboxInvocation(
			{
				version: WORKER_SANDBOX_SPEC_VERSION,
				mode: "auto",
				writableRoots: [...writable],
				// Re-bound read-only after the writable roots, so a root that is a parent of the
				// project cannot rewrite Git metadata, installed resources, state or policy.
				readOnlyPaths: [path.join(workspace, ".git"), ...managedPaths(workspace)],
				gitWritablePaths: [],
				readableRoots: [workspace, path.dirname(roots.packageCopy), path.dirname(roots.bootstrap)],
				network: net,
				...(input.unixSockets !== undefined && input.unixSockets !== "block" ? { unixSockets: input.unixSockets } : {}),
			},
			{ argv },
			workspace,
			availability,
			[...base, ...workspaceSecretMasks(declaration, workspace, base)],
		);
	} catch (error) {
		return {
			...unenforced,
			report: { ...unenforced.report, reason: error instanceof Error ? error.message : String(error) },
		};
	}
	if (invocation === null) return unenforced;
	return {
		file: invocation.file,
		args: invocation.args,
		report: { backend: availability.backend, network: net ? "allowed" : "blocked" },
	};
}
