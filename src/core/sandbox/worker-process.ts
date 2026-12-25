// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	closeSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { workerSecretPaths } from "../../lib/secrets/secret-paths.js";
import { PANCODE_ARTIFACT_DIR, PANCODE_PROJECT_DIR } from "../artifact-paths.js";
import { isDirectorySync } from "../make-directory.js";
import { canonicalizePath } from "../path-canonical.js";
import { isSameOrDescendant, isStrictDescendant, relativePathEscapes } from "../path-containment.js";
import { pancodeConfigPath } from "../xdg.js";
import { adoptProbedSandboxBackend, sandboxAvailability, sandboxNetworkIsolation, wslKind } from "./availability.js";
import type { EgressBridgePlan } from "./egress/bridge.js";
import { egressSetupHelper } from "./egress/helper.js";
import { egressGrants } from "./egress/policy.js";
import type { EgressBridgeSetup } from "./egress/setup.js";
import { EGRESS_PROXY_PORT, egressProxyEnv, loopbackEgressSetup } from "./egress/setup.js";
import { pancodeOwnPaths, planHomeReads } from "./home-reads.js";
import { buildSandboxInvocation } from "./invocation.js";
import type { SandboxPlanFacts } from "./launch-record.js";
import { withMountAliases } from "./mount-aliases.js";
import { missingBaselineLine } from "./seccomp.js";
import { discoverSecretMasks } from "./secret-files.js";
import { holdStartupMountPoints, type StartupPathProtection, startupPathProtection } from "./startup-paths.js";
import type {
	SandboxAvailability,
	SandboxBackend,
	SandboxCommand,
	SandboxEnvPolicy,
	SandboxInvocation,
	SandboxInvocationSpec,
	SandboxMaskedPath,
	SandboxReadRestriction,
	WorkerSandboxSpec,
} from "./types.js";
import { sandboxLaunchFilters, unixSocketHostState, unixSocketStateLine } from "./unix-sockets.js";
import { outsideRefusedGitDirs, readTaskWorktreeGitLayout } from "./worktree-git.js";

/**
 * Process-wide sandbox policy for a dispatched worker. The worker entry sets
 * it once from its WorkerSpec, the same way it sets commit attribution, and
 * both exec seams (bash-exec and safe-exec) consult it for every child they
 * spawn. The orchestrator never configures it, so main-agent commands keep
 * running unsandboxed.
 */
let active: WorkerSandboxSpec | null = null;
let envelopeConfinesWrites = false;
let unavailableReported = false;
let socketFallbackReported = false;

/**
 * Install this worker's sandbox policy and the host's word on whether it confines the worker's writes, which the
 * envelope sealed (`sandbox.confinesWrites`, fleet M7). The worker never re-derives that fact; a spec that expects a
 * backend this host lacks is refused before any command runs.
 */
export function configureWorkerProcessSandbox(spec: WorkerSandboxSpec | undefined, confinesWrites = false): void {
	active = spec ?? null;
	// The orchestrator probed this host moments ago; its working backend stands in for a second probe here.
	if (spec?.backendExpected === true && spec.probedBackend !== undefined) adoptProbedSandboxBackend(spec.probedBackend);
	envelopeConfinesWrites = spec !== undefined && confinesWrites;
	unavailableReported = false;
	socketFallbackReported = false;
}

/** Native edit/write tools run outside the child sandbox, so publication must honor its read-only paths. */
export function workerReadOnlyTargetViolation(
	target: string,
	requiredArtifact?: { cwd: string; path: string },
): string | null {
	if (active === null) return null;
	const candidate = canonicalizePath(target);
	if (candidate === null) return "sandbox: write target could not be resolved";
	// A required artifact is a host-admitted publication, not a writable policy tree.
	// Keep its exact physical destination pinned so a link cannot borrow the exception.
	let artifactPolicyRoot: string | null = null;
	const workspace = requiredArtifact === undefined ? null : canonicalizePath(requiredArtifact.cwd);
	if (workspace !== null && requiredArtifact !== undefined) {
		const artifact = path.resolve(workspace, requiredArtifact.path);
		const relative = path.relative(path.join(workspace, PANCODE_ARTIFACT_DIR), artifact);
		if (
			relative !== "" &&
			!relativePathEscapes(relative) &&
			candidate === artifact &&
			canonicalizePath(artifact) === artifact
		)
			artifactPolicyRoot = path.join(workspace, PANCODE_PROJECT_DIR);
	}
	if (!outsideRefusedGitDirs(candidate, active.refusedGitDirs)) return `sandbox: ${target} is read-only`;
	const writableRoots = active.writableRoots.map(physicalSandboxPath);
	for (const entry of active.readOnlyPaths) {
		const root = physicalSandboxPath(entry);
		if (root === artifactPolicyRoot) continue;
		const containedByOuterWritable = writableRoots.some(
			(writable) => !isSameOrDescendant(writable, root) && isStrictDescendant(root, writable),
		);
		if (
			isSameOrDescendant(candidate, root) &&
			(containedByOuterWritable ||
				!writableRoots.some((writable) => isStrictDescendant(writable, root) && isSameOrDescendant(candidate, writable)))
		) {
			return `sandbox: ${target} is read-only`;
		}
	}
	return null;
}

/**
 * The roots this worker's sandboxed commands may read beyond its workspace: the
 * parent checkout and the dependency trees a RAM task worktree links to. The
 * typed read tools take them as read-exempt so `read node_modules/ms/index.js`
 * reaches what `cat` in the sandbox already can (flywheel s5r2). Empty without
 * a configured sandbox, where no dependency links exist.
 */
export function workerSandboxReadableRoots(): string[] {
	return active === null ? [] : [...active.readableRoots];
}

/**
 * True when every command this worker spawns runs under bubblewrap bound to
 * the spec's writable roots: the envelope's `sandbox.confinesWrites`, the same
 * fact dispatch read before it offered shell and verify to a rooted worker.
 */
export function workerSandboxConfinesWrites(): boolean {
	return active !== null && envelopeConfinesWrites;
}

/**
 * True when every command this worker spawns runs under bubblewrap with no
 * writable root but its private /tmp, as a read-only permit's spec has: the
 * command can change no file outside the sandbox.
 */
export function workerSandboxWritesNothing(): boolean {
	return workerSandboxConfinesWrites() && active !== null && active.writableRoots.length === 0;
}

/** True when this process holds a worker sandbox policy, whether or not a backend can enforce it here. */
export function workerSandboxConfigured(): boolean {
	return active !== null;
}

/** True when this process is a worker whose children, MCP servers included, start under an OS sandbox. */
export function workerSandboxApplies(): boolean {
	return (
		active !== null &&
		withNetworkIsolation(sandboxAvailability(), active.network && active.egress === undefined).available
	);
}

/**
 * System daemon sockets that are root-equivalent for their group, reachable
 * under `safety.sandboxUnixSockets: owned` because another user owns them:
 * Docker, rootful Podman, containerd, LXD (snap and package), libvirt, Incus,
 * CRI-O, k3s's containerd and BuildKit. A runtime directory is masked where the
 * daemon keeps several sockets there (libvirt's modular daemons, containerd's
 * ttrpc socket).
 */
/** Variables naming a socket the sandbox masks; left set, they only produce confusing connection errors. */
export const SANDBOX_UNSET_ENV = ["SSH_AUTH_SOCK", "WSL_INTEROP"] as const;

const DAEMON_SOCKET_PATHS = [
	"run/docker.sock",
	"var/run/docker.sock",
	"run/podman",
	"var/run/podman",
	"run/containerd",
	"var/run/containerd",
	"var/snap/lxd/common/lxd/unix.socket",
	"var/lib/lxd/unix.socket",
	"run/libvirt",
	"var/run/libvirt",
	"var/lib/incus/unix.socket",
	"var/lib/incus/unix.socket.user",
	"run/incus",
	"var/run/incus",
	"run/crio",
	"var/run/crio",
	"run/k3s/containerd",
	"var/run/k3s/containerd",
	"run/buildkit",
	"var/run/buildkit",
];

/**
 * WSL2's Windows interop: the socket a Linux process asks to start a Windows
 * program through (`WSL_INTEROP`), and WSLg's directory, whose sockets reach
 * Windows-side services and whose `distro` entry is this distribution's root
 * again. The seccomp baseline denies the vsock interop also uses.
 */
const WSL2_INTEROP_PATHS = ["run/WSL", "mnt/wslg"];

/**
 * Sockets and runtime directories reachable through the read-only root that
 * would let a sandboxed command act outside it: the session bus, agent
 * sockets under the user runtime directory, the container and
 * virtualization daemons, and WSL2's Windows interop. `root` and `wsl` exist for tests.
 */
function runtimeEscapePaths(root = "/", wsl: "wsl1" | "wsl2" | null = hostWslKind()): string[] {
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	return [
		...(uid === null ? [] : [path.join(root, "run", "user", String(uid))]),
		...DAEMON_SOCKET_PATHS.map((entry) => path.join(root, entry)),
		...(wsl === "wsl2" ? WSL2_INTEROP_PATHS.map((entry) => path.join(root, entry)) : []),
	];
}

let hostWsl: "wsl1" | "wsl2" | null | undefined;
function hostWslKind(): "wsl1" | "wsl2" | null {
	hostWsl ??= process.platform === "linux" ? wslKind() : null;
	return hostWsl;
}

/** The escape masks for a filesystem rooted at `root`, without the credential paths. */
export function runtimeEscapeMasksUnder(root: string, wsl: "wsl1" | "wsl2" | null = null): SandboxMaskedPath[] {
	return workerSandboxMaskedPaths(runtimeEscapePaths(root, wsl));
}

/** Existing secret and escape paths, each with the mount kind that hides it. */
function workerSandboxMaskedPaths(candidates?: ReadonlyArray<string>): SandboxMaskedPath[] {
	const masks: SandboxMaskedPath[] = [];
	for (const entry of candidates ?? [...workerSecretPaths(), ...runtimeEscapePaths()]) {
		try {
			if (lstatSync(entry, { throwIfNoEntry: false }) === undefined) continue;
			// Mask the link's target: bwrap cannot mount over a symlink, and a
			// dotfile link such as ~/.aws -> /mnt/c/... otherwise failed every
			// sandboxed command. The target is what a read would reach.
			const target = realpathSync(entry);
			const stat = statSync(target, { throwIfNoEntry: false });
			if (stat === undefined) continue;
			masks.push({ path: target, kind: stat.isDirectory() ? "directory" : "file" });
		} catch {
			// Absent or inaccessible paths need no mask, and bwrap cannot mount over them anyway.
		}
	}
	return masks;
}

/**
 * The worker sandbox's credential and escape masks, which the main-session sandbox reuses as they are. Built at
 * every launch, since a credential path that appears mid-session (`gh auth login`, an installed desktop app) has
 * no mask in a list made earlier; it is a few dozen stat calls.
 */
export function workerSandboxMasks(): ReadonlyArray<SandboxMaskedPath> {
	return workerSandboxMaskedPaths();
}

/** Resolve the host's existing Corepack cache directory when it is safe to expose read-only in a no-network sandbox. */
export function hostCorepackHome(writableRoots: ReadonlyArray<string>, cwd: string): string | undefined {
	const candidate =
		process.env.COREPACK_HOME?.trim() ||
		path.join(
			process.env.XDG_CACHE_HOME || process.env.LOCALAPPDATA || path.join(homedir(), ".cache"),
			"node",
			"corepack",
		);
	if (!path.isAbsolute(candidate)) return undefined;
	let resolved: string;
	try {
		if (!statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) return undefined;
		resolved = realpathSync(candidate);
	} catch {
		return undefined;
	}
	if (resolved === path.parse(resolved).root) return undefined;
	const home = physicalSandboxPath(homedir());
	const roots = [cwd, ...writableRoots].map(physicalSandboxPath);
	if (
		isSameOrDescendant(home, resolved) ||
		roots.some((root) => isSameOrDescendant(root, resolved) || isSameOrDescendant(resolved, root))
	) {
		return undefined;
	}
	return resolved;
}

/**
 * Private writable tmpfs over `~/.cache` for worker commands and host verification:
 * hides host cache tokens and lets test suites that write `join(homedir(), ".cache", ...)`
 * directly succeed without touching the host. Discarded when the sandbox exits.
 */
export function privateHomeCacheMask(
	writableRoots: ReadonlyArray<string>,
	cwd: string,
	options: {
		home?: string;
		homeHidden?: boolean;
		revealWritable?: ReadonlyArray<string>;
		revealReadOnly?: ReadonlyArray<string>;
	} = {},
): SandboxMaskedPath | null {
	const rawCache = path.join(options.home ?? homedir(), ".cache");
	let target: string;
	try {
		const stat = statSync(rawCache, { throwIfNoEntry: false });
		if (stat !== undefined) {
			if (!stat.isDirectory()) return null;
			target = realpathSync(rawCache);
		} else if (options.homeHidden === true) {
			target = physicalSandboxPath(rawCache);
		} else {
			return null;
		}
	} catch {
		return null;
	}
	const roots = [physicalSandboxPath(cwd), ...writableRoots.map(physicalSandboxPath)];
	if (roots.some((root) => isSameOrDescendant(root, target))) return null;
	const reveal = [
		...(options.revealWritable ?? [])
			.map(physicalSandboxPath)
			.filter((entry) => isStrictDescendant(entry, target))
			.map((entry) => ({ source: entry, target: entry, writable: true as const })),
		...(options.revealReadOnly ?? [])
			.map(physicalSandboxPath)
			.filter((entry) => isStrictDescendant(entry, target))
			.map((entry) => ({ source: entry, target: entry })),
	];
	return {
		path: target,
		kind: "directory",
		...(options.homeHidden === true || reveal.length > 0 ? { createIfAbsent: true as const } : {}),
		...(reveal.length > 0 ? { reveal } : {}),
	};
}

/**
 * The config subtrees readable inside a masked config directory: those PanCode points the model at (read-scope.ts) and
 * the operator-written recipes a contained read-only `pancode` loads. None holds a secret.
 */
const CONFIG_READ_SUBTREES = [
	"skills",
	"plugins",
	"extensions",
	"agents",
	"playbooks",
	"prompts",
	"workspace-trust",
] as const;

/**
 * Under bubblewrap, PanCode's config directory as one empty tmpfs with the installed skills, plugins and extensions
 * bound back read-only. PanCode rewrites credentials.yaml and settings.yaml by renaming a new file over them, which
 * detaches a mask mounted on the old file inside a running sandbox and shows the new one; a mount on the directory
 * survives that and also hides mcp.yaml, the backups and every temp file a write leaves. With `revealSettings`,
 * settings.yaml is bound back too, for a launch that would not have masked it: the bind holds the inode it was made
 * from, so a host rewrite by rename leaves the command reading the old content, never the new file. Null when the
 * directory is absent or holds one of the run's roots, whose files the command needs; the file masks stand then.
 */
export function pancodeConfigDirMask(
	roots: ReadonlyArray<string>,
	options: { revealSettings: boolean },
): SandboxMaskedPath | null {
	let config: string;
	try {
		config = realpathSync(pancodeConfigPath());
		if (!statSync(config).isDirectory()) return null;
	} catch {
		return null;
	}
	const holdsRoot = roots.some((root) => {
		const rel = path.relative(config, canonicalizePath(root) ?? path.resolve(root));
		return !relativePathEscapes(rel);
	});
	if (holdsRoot) return null;
	const reveal: Array<{ source: string; target: string }> = [];
	for (const name of CONFIG_READ_SUBTREES) {
		const target = path.join(config, name);
		try {
			const source = realpathSync(target);
			if (statSync(source).isDirectory()) reveal.push({ source, target });
		} catch {
			// Nothing installed of this kind.
		}
	}
	if (options.revealSettings) {
		const target = path.join(config, "settings.yaml");
		try {
			const source = realpathSync(target);
			if (statSync(source).isFile()) reveal.push({ source, target });
		} catch {
			// No settings written yet.
		}
	}
	return { path: config, kind: "directory", ...(reveal.length > 0 ? { reveal } : {}) };
}

/**
 * Mount targets must be physical: bwrap would otherwise mount over whatever a
 * symlinked component points at inside the new root, and the /tmp re-exposure
 * compares spellings.
 */
export function physicalSandboxPath(entry: string): string {
	try {
		return realpathSync(entry);
	} catch {
		// Missing paths keep their spelling; the builder binds them with -try.
		return entry;
	}
}

/** Materialize admitted directory boundaries without creating through an escaping link. */
function writableRoot(entry: string, workspace: string): string {
	// Exact-file boundaries cannot be replaced with directories or widened to
	// their parent just to make the mount possible.
	if (!entry.endsWith("/")) return physicalSandboxPath(entry);
	const root = realpathSync(workspace);
	const target = canonicalizePath(entry);
	if (target === null || !isSameOrDescendant(target, root)) {
		throw new Error(`sandbox: writable directory ${entry} resolves outside the worker workspace`);
	}
	// Pin each parent while creating its child: a worker replacing an ancestor
	// with a link cannot redirect this host-side mkdir outside the workspace.
	const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
	let directory = openSync(root, flags);
	try {
		for (const component of path.relative(root, target).split(path.sep).filter(Boolean)) {
			const child = `/proc/self/fd/${directory}/${component}`;
			try {
				mkdirSync(child);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const next = openSync(child, flags);
			closeSync(directory);
			directory = next;
		}
		const created = realpathSync(`/proc/self/fd/${directory}`);
		if (!isSameOrDescendant(created, root))
			throw new Error(`sandbox: writable directory ${entry} escaped the worker workspace`);
		return created;
	} finally {
		closeSync(directory);
	}
}

/** Compose the invocation for one command under a worker policy and the probed backend. */
export function composeWorkerSandboxInvocation(
	policy: WorkerSandboxSpec,
	command: SandboxCommand,
	cwd: string,
	availability: SandboxAvailability,
	maskedPaths: ReadonlyArray<SandboxMaskedPath> = workerSandboxMasks(),
	/** Network off: egress bridge setup (`namespace` on bwrap, `loopback` on seatbelt, #32). */
	egressBridge: EgressBridgeSetup | null = null,
	startup: ((writableRoots: ReadonlyArray<string>, backend: SandboxBackend) => StartupPathProtection) | null = null,
	/**
	 * The isolated worker's own launch (D14): the setup also hands over these loopback listeners, and the seccomp
	 * program lets the worker start its children under their own bwrap.
	 */
	outer?: { extraPorts: ReadonlyArray<number> },
): SandboxInvocation | null {
	if (!availability.available || availability.backend === null || availability.executable === null) return null;
	const writableRoots = policy.writableRoots.map((entry) => {
		if (policy.refusedGitDirs && !outsideRefusedGitDirs(canonicalizePath(entry) ?? entry, policy.refusedGitDirs))
			throw new Error(`sandbox: Git directory is read-only: ${entry}`);
		return availability.backend === "bwrap"
			? writableRoot(entry, policy.readableRoots[0] ?? cwd)
			: physicalSandboxPath(entry);
	});
	// Every launch loads the baseline seccomp program and refuses new Unix-domain
	// sockets unless the operator allowed them: a socket the command can see may
	// run code outside the sandbox.
	const sockets = sandboxLaunchFilters(
		policy.unixSockets ?? "block",
		availability,
		{ workspaceRoots: [cwd, ...policy.readableRoots, ...writableRoots], privateTmp: true },
		maskedPaths,
		outer !== undefined,
	);
	const physCwd = physicalSandboxPath(cwd);
	const readableRoots = policy.readableRoots.map(physicalSandboxPath);
	// These grants already name physical directories. Following a new link here would grant a different directory.
	const gitWritablePaths = policy.gitWritablePaths.map((entry) => {
		const target = canonicalizePath(entry);
		if (!outsideRefusedGitDirs(entry, policy.refusedGitDirs))
			throw new Error(`sandbox: Git directory is read-only: ${entry}`);
		if (target !== entry) throw new Error(`sandbox: Git write path moved outside its grant: ${entry}`);
		return target;
	});
	const masks = [...maskedPaths, ...sockets.masks];
	const aliased =
		availability.backend === "bwrap"
			? withMountAliases(masks, undefined, [physCwd, ...readableRoots, ...writableRoots, ...gitWritablePaths])
			: masks;
	if (aliased instanceof Error)
		throw new Error(`sandbox: no worker sandbox is available (${aliased.message}); the command was not run`);
	const corepackHome =
		!policy.network && egressBridge === null
			? hostCorepackHome([...writableRoots, ...gitWritablePaths], physCwd)
			: undefined;
	const homeReads =
		policy.homeReads === undefined
			? undefined
			: planHomeReads({
					list: policy.homeReads,
					backend: availability.backend,
					admitted: [
						...new Set([
							...readableRoots,
							...writableRoots,
							...gitWritablePaths,
							...(corepackHome !== undefined ? [corepackHome] : []),
						]),
					],
					cwd: physCwd,
				});
	if (homeReads instanceof Error) throw new Error(`sandbox: ${homeReads.message}`);
	const bridge: EgressBridgeSetup | undefined =
		egressBridge === null
			? undefined
			: egressBridge.kind === "namespace" && outer !== undefined
				? { ...egressBridge, extraPorts: outer.extraPorts }
				: egressBridge;
	const protectedStartup = startup?.(writableRoots, availability.backend) ?? {
		readOnlyPaths: [],
		masks: [],
		mountPoints: [],
	};
	const homeCacheMask =
		availability.backend === "bwrap"
			? privateHomeCacheMask(writableRoots, cwd, {
					homeHidden: homeReads !== undefined,
					...(corepackHome !== undefined ? { revealReadOnly: [corepackHome] } : {}),
				})
			: null;
	const ancestorPlan = planAncestorWorktreeRestriction(
		policy,
		cwd,
		availability.backend,
		{
			physCwd,
			writableRoots,
			readableRoots,
			gitWritablePaths,
			extraKept: corepackHome !== undefined ? [corepackHome] : [],
		},
		homeReads?.restriction,
	);
	const readRestriction = ancestorPlan.restriction ?? homeReads?.restriction;
	const spec: SandboxInvocationSpec = {
		command,
		cwd: physCwd,
		writableRoots,
		readOnlyPaths: [...policy.readOnlyPaths.map(physicalSandboxPath), ...protectedStartup.readOnlyPaths],
		gitWritablePaths,
		readableRoots,
		network: policy.network,
		maskedPaths: [
			...aliased,
			...protectedStartup.masks,
			...(homeReads?.masks ?? []),
			...ancestorPlan.masks,
			...(homeCacheMask !== null ? [homeCacheMask] : []),
		],
		...sockets.fields,
		...(readRestriction !== undefined ? { readRestriction } : {}),
		unsetEnv: SANDBOX_UNSET_ENV,
		...(bridge !== undefined ? { egressBridge: bridge } : {}),
		// Under bubblewrap the private /tmp is the only scratch space outside the
		// writable roots, and inherited temp/tool cache paths under the read-only
		// home (such as ~/.cache/uv or ~/.config/matplotlib) fail with EROFS.
		// macOS keeps its per-user TMPDIR, which the seatbelt profile allows.
		...(availability.backend === "bwrap"
			? {
					setEnv: {
						TMPDIR: "/tmp",
						TMP: "/tmp",
						TEMP: "/tmp",
						XDG_CACHE_HOME: "/tmp/cache",
						COREPACK_HOME: corepackHome ?? "/tmp/cache/node/corepack",
						UV_CACHE_DIR: "/tmp/uv-cache",
						PIP_CACHE_DIR: "/tmp/pip-cache",
						npm_config_cache: "/tmp/npm-cache",
						BUN_INSTALL_CACHE_DIR: "/tmp/bun-cache",
						MPLCONFIGDIR: "/tmp/matplotlib",
						JUPYTER_CONFIG_DIR: "/tmp/jupyter",
						IPYTHONDIR: "/tmp/ipython",
						...(policy.sharedVenv === true ? { UV_OFFLINE: "1", UV_NO_SYNC: "1" } : {}),
						...(egressBridge?.kind === "namespace" ? egressProxyEnv(egressBridge.port) : {}),
					},
				}
			: {}),
	};
	return buildSandboxInvocation(spec, availability.backend, availability.executable);
}

type SandboxedSpawnPlan =
	/** `launch` is set when a worker policy let the command run unconfined; absent, no policy applied. */
	| { kind: "direct"; launch?: SandboxPlanFacts }
	| {
			kind: "sandboxed";
			launch: SandboxPlanFacts;
			file: string;
			args: string[];
			env: SandboxEnvPolicy;
			/** Proxied: spawn with `egressStdio` and serve the launch with `bridgeEgress`. */
			egress?: EgressBridgePlan;
			/** Removes the mount points of absent startup paths once the sandbox has exited. */
			afterExit: () => void;
	  }
	| { kind: "refused"; message: string; launch?: SandboxPlanFacts };

/** The worker's own directory write roots and readable roots (minus `.git`), defaulting to the active worker sandbox. */
export function workerOwnSecretRoots(policy: WorkerSandboxSpec | null = active): string[] | undefined {
	if (policy === null) return undefined;
	const roots = [
		...policy.writableRoots.filter((root) => root.endsWith("/") || isDirectorySync(root)),
		...policy.readableRoots,
	];
	return [...new Set(roots)].filter((root) => !root.split(path.sep).includes(".git"));
}

function normalizeSandboxPath(entry: string): string {
	const resolved = physicalSandboxPath(entry);
	return resolved.length > 1 ? resolved.replace(/\/+$/u, "") : resolved;
}

interface ResolvedWorkerPaths {
	physCwd: string;
	writableRoots: ReadonlyArray<string>;
	readableRoots: ReadonlyArray<string>;
	gitWritablePaths: ReadonlyArray<string>;
	extraKept?: ReadonlyArray<string>;
}

interface WorkerSiblingWorktrees {
	/** Disjoint unrelated sibling worktrees masked whole as read-only directories. */
	disjoint: string[];
	/**
	 * Ancestor checkouts (not in ownRoots, not equal to a keptRoot, and strict ancestors of a keptRoot such as
	 * `commonDir = <mainWorkTree>/.git` or a nested task worktree), hidden via `readRestriction`.
	 */
	ancestors: string[];
	/** Top-level kept roots strictly inside `ancestors`, exposed back through `readRestriction.exposed`. */
	ancestorExposed: string[];
	/**
	 * Non-own kept directories that remain reachable (siblings equal to a keptRoot, or non-`.git` directories
	 * exposed inside a hidden ancestor) and must therefore be secret-scanned alongside `ownRoots`.
	 */
	keptToScan: string[];
	/** Canonical kept roots used to classify siblings and compute mount aliases. */
	keptRoots: string[];
}

/**
 * Classify every linked worktree and main work tree discovered from the worker's
 * roots against the run's own and kept roots so unrelated sibling checkouts are
 * hidden whole in O(1) without secret-scanning them:
 * - Explicitly granted / own roots stay in `ownRoots` and are secret-scanned.
 * - Siblings equal to a non-own kept root (such as PanCode's own package root or
 *   `extraKept`) stay reachable and go into `keptToScan` for strict secret masking.
 * - Strict ancestors of kept roots (not equal to a kept root, e.g. a main checkout
 *   owning `.git` or a nested task worktree) go into `readRestriction.hidden` with
 *   kept subtrees exposed; any non-own, non-`.git` exposed directory also goes into
 *   `keptToScan`.
 * - Disjoint siblings become read-only directory masks.
 */
function classifyWorkerSiblingWorktrees(
	policy: WorkerSandboxSpec,
	cwd: string,
	resolved?: Partial<ResolvedWorkerPaths>,
): WorkerSiblingWorktrees {
	const physCwd = resolved?.physCwd ?? physicalSandboxPath(cwd);
	const writableRoots = resolved?.writableRoots ?? policy.writableRoots.map(physicalSandboxPath);
	const readableRoots = resolved?.readableRoots ?? policy.readableRoots.map(physicalSandboxPath);
	const gitWritablePaths = resolved?.gitWritablePaths ?? policy.gitWritablePaths.map(physicalSandboxPath);
	const commonDirSet = new Set<string>();
	for (const root of [cwd, ...policy.readableRoots, ...policy.writableRoots]) {
		const layout = readTaskWorktreeGitLayout(root);
		if (layout !== null) commonDirSet.add(normalizeSandboxPath(layout.commonDir));
	}
	const commonDirs = [...commonDirSet];
	const candidates = new Set<string>();
	for (const commonDir of commonDirs) {
		for (const entry of [...mainWorkTree(commonDir), ...linkedWorktrees(commonDir)]) {
			let real: string;
			try {
				real = realpathSync(entry);
				if (!statSync(real).isDirectory()) continue;
			} catch {
				continue;
			}
			if (real === path.parse(real).root || real.split(path.sep).includes(".git")) continue;
			candidates.add(real);
		}
	}
	const ownRoots = workerOwnSecretRoots(policy) ?? [];
	const ownPhysical = new Set(ownRoots.map(normalizeSandboxPath));
	const normCwd = normalizeSandboxPath(physCwd);
	if (isDirectorySync(normCwd) && !normCwd.split(path.sep).includes(".git")) ownPhysical.add(normCwd);
	const ownPhysicalList = [...ownPhysical];
	const keptRoots = [
		...new Set(
			[
				physCwd,
				...writableRoots,
				...readableRoots,
				...gitWritablePaths,
				...commonDirs,
				...pancodeOwnPaths(),
				...(resolved?.extraKept ?? []),
			].map(normalizeSandboxPath),
		),
	];
	const keptRootSet = new Set(keptRoots);
	const rawDisjoint: string[] = [];
	const rawAncestors: string[] = [];
	const keptExact: string[] = [];
	for (const dir of candidates) {
		if (ownPhysical.has(dir)) continue;
		if (keptRootSet.has(dir)) {
			keptExact.push(dir);
		} else if (keptRoots.some((kept) => isStrictDescendant(kept, dir))) {
			rawAncestors.push(dir);
		} else {
			rawDisjoint.push(dir);
		}
	}
	const disjoint = rawDisjoint.filter((dir) => !rawDisjoint.some((other) => isStrictDescendant(dir, other)));
	const ancestors = rawAncestors.filter((dir) => !rawAncestors.some((other) => isStrictDescendant(dir, other)));
	const rawExposed = keptRoots.filter((kept) => ancestors.some((dir) => isStrictDescendant(kept, dir)));
	const ancestorExposed = rawExposed.filter((entry) => !rawExposed.some((other) => isStrictDescendant(entry, other)));
	const isGitOrCommonDir = (entry: string): boolean =>
		entry.split(path.sep).includes(".git") || commonDirs.some((commonDir) => isSameOrDescendant(entry, commonDir));
	const exposedToScan = ancestorExposed.filter(
		(entry) =>
			isDirectorySync(entry) && !isGitOrCommonDir(entry) && !ownPhysicalList.some((own) => isSameOrDescendant(entry, own)),
	);
	const keptToScan = [...new Set([...keptExact, ...exposedToScan])];
	return { disjoint, ancestors, ancestorExposed, keptToScan, keptRoots };
}

/**
 * Merge ancestor sibling/main worktrees into `spec.readRestriction` (preserving
 * any `homeReads` restriction) so unrelated files in an enclosing checkout stay
 * hidden while kept subtrees such as `commonDir` (`<main>/.git`) and nested task
 * worktrees stay accessible.
 */
export function planAncestorWorktreeRestriction(
	policy: WorkerSandboxSpec,
	cwd: string,
	backend: SandboxBackend,
	resolved?: Partial<ResolvedWorkerPaths>,
	existing?: SandboxReadRestriction,
): { restriction: SandboxReadRestriction | undefined; masks: SandboxMaskedPath[] } {
	const { ancestors, ancestorExposed, keptRoots } = classifyWorkerSiblingWorktrees(policy, cwd, resolved);
	if (ancestors.length === 0) return { restriction: undefined, masks: [] };
	const hiddenMasks = ancestors.map((dir) => ({ path: dir, kind: "directory" as const }));
	const aliased =
		backend === "bwrap" ? withMountAliases(hiddenMasks, undefined, [...keptRoots, ...ancestorExposed]) : hiddenMasks;
	if (aliased instanceof Error) {
		throw new Error(`sandbox: no worker sandbox is available (${aliased.message}); the command was not run`);
	}
	const hiddenDirs = aliased.filter((mask) => mask.kind === "directory").map((mask) => mask.path);
	const fileMasks = aliased.filter((mask) => mask.kind === "file");
	const mergedHidden = [...new Set([...(existing?.hidden ?? []), ...hiddenDirs])];
	const mergedExposed = [...new Set([...(existing?.exposed ?? []), ...ancestorExposed])];
	return {
		restriction: {
			hidden: mergedHidden,
			exposed: mergedExposed,
			links: existing?.links ?? [],
		},
		masks: fileMasks,
	};
}

/**
 * The main work tree of a repository directory, read without spawning Git:
 * `core.worktree` when set (a submodule's `.git/modules/<name>`), none for a
 * bare repository, else the directory holding a `.git` directory.
 */
function mainWorkTree(commonDir: string): string[] {
	let config = "";
	try {
		config = readFileSync(path.join(commonDir, "config"), "utf8");
	} catch {
		// No config: Git falls back to the `.git` parent rule below.
	}
	const core = gitConfigSection(config, "core");
	const worktree = core.get("worktree");
	if (worktree !== undefined && worktree.length > 0) return [path.resolve(commonDir, worktree)];
	if (core.get("bare")?.toLowerCase() === "true") return [];
	return path.basename(commonDir) === ".git" ? [path.dirname(commonDir)] : [];
}

/** Lower-cased keys and unquoted values of one plain `[section]` of a Git config file; later entries win. */
function gitConfigSection(config: string, section: string): Map<string, string> {
	const values = new Map<string, string>();
	let inside = false;
	for (const raw of config.split(/\r?\n/u)) {
		const line = raw.trim();
		const header = /^\[\s*([A-Za-z0-9.-]+)\s*\]/u.exec(line);
		if (header !== null) {
			inside = header[1]?.toLowerCase() === section;
			continue;
		}
		if (!inside) continue;
		const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*?))?\s*(?:[#;].*)?$/u.exec(line);
		if (entry?.[1] === undefined) continue;
		values.set(entry[1].toLowerCase(), (entry[2] ?? "true").replace(/^"(.*)"$/u, "$1"));
	}
	return values;
}

/** The work trees linked to a repository, read from each `<common>/worktrees/<id>/gitdir` without spawning Git. */
function linkedWorktrees(commonDir: string): string[] {
	let ids: string[];
	try {
		ids = readdirSync(path.join(commonDir, "worktrees"));
	} catch {
		return [];
	}
	const trees: string[] = [];
	for (const id of ids) {
		try {
			const gitFile = readFileSync(path.join(commonDir, "worktrees", id, "gitdir"), "utf8").trim();
			if (gitFile.length > 0) trees.push(path.dirname(path.resolve(commonDir, "worktrees", id, gitFile)));
		} catch {
			// A pruned or half-made entry names no tree to scan.
		}
	}
	return trees;
}

/** Secret files under the worker's own trees, on top of home credential masks and whole-directory sibling hides. */
export function workerSpawnMasks(
	policy: WorkerSandboxSpec,
	backend: SandboxBackend | null,
	cwd: string,
	extraKept: ReadonlyArray<string> = [],
): SandboxMaskedPath[] {
	const config =
		backend === "bwrap"
			? pancodeConfigDirMask([cwd, ...policy.writableRoots, ...policy.readableRoots], {
					revealSettings: policy.maskSettings !== true,
				})
			: null;
	const corepackHome = !policy.network
		? hostCorepackHome(
				[...policy.writableRoots.map(physicalSandboxPath), ...policy.gitWritablePaths.map(physicalSandboxPath)],
				physicalSandboxPath(cwd),
			)
		: undefined;
	const effectiveExtraKept = corepackHome !== undefined ? [corepackHome, ...extraKept] : extraKept;
	const siblings = classifyWorkerSiblingWorktrees(
		policy,
		cwd,
		effectiveExtraKept.length > 0 ? { extraKept: effectiveExtraKept } : undefined,
	);
	const disjointMasks: SandboxMaskedPath[] = siblings.disjoint.map((dir) => ({
		path: dir,
		kind: "directory",
		readOnly: true,
	}));
	const base = [
		...workerSandboxMasks(),
		...(config === null && policy.maskSettings === true ? settingsFileMasks() : []),
		...disjointMasks,
	];
	// The config mask goes after the scan, which drops a find inside a masked directory, even a revealed one.
	const ownRoots = workerOwnSecretRoots(policy) ?? [];
	const scan = discoverSecretMasks({ workspaceRoots: [...ownRoots, ...siblings.keptToScan] }, base);
	return [...base, ...(config !== null ? [config] : []), ...scan.masks];
}

/**
 * PanCode's settings.yaml and the copies PanCode leaves beside it (`settings.yaml.bak`, `settings.yaml.v1.bak`, an interrupted
 * write's `.settings.yaml.tmp-*`), which hold the same auth headers. Each regular file is masked at its link target,
 * since bubblewrap cannot mount over a symlink; an absent or unreadable config dir needs no mask.
 */
export function settingsFileMasks(): SandboxMaskedPath[] {
	const dir = pancodeConfigPath();
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const masks: SandboxMaskedPath[] = [];
	for (const name of names) {
		if (!name.startsWith("settings.yaml") && !name.startsWith(".settings.yaml.tmp-")) continue;
		try {
			const target = realpathSync(path.join(dir, name));
			if (statSync(target).isFile()) masks.push({ path: target, kind: "file" });
		} catch {
			// A file removed since the listing, or a dangling link, needs no mask.
		}
	}
	return masks;
}

/** Once per worker, on stderr like the unconfined line: the seccomp program could not load, so the sandbox is partial. */
function reportSocketFallback(policy: WorkerSandboxSpec, availability: SandboxAvailability): void {
	if (socketFallbackReported || availability.backend !== "bwrap" || availability.degraded === undefined) return;
	socketFallbackReported = true;
	process.stderr.write(`[worker] sandbox partial: ${missingBaselineLine(availability.degraded)}\n`);
	// Owned masks by choice, so only a blocking policy reports the socket fallback.
	if (policy.unixSockets !== undefined) return;
	const state = unixSocketHostState("block", availability);
	if (state.kind === "masks") process.stderr.write(`[worker] sandbox ${unixSocketStateLine(state)}\n`);
}

/**
 * How one worker launch reaches the network (#32). A proxied policy needs
 * a caller that serves the bridge; a synchronous caller gets no network, and
 * nothing here turns proxied into open on any backend.
 */
function launchNetwork(
	policy: WorkerSandboxSpec,
	options: { network?: boolean; bridge?: boolean },
): "off" | "proxied" | "open" {
	if (options.network === true) return "open";
	if (!policy.network) return "off";
	if (policy.egress === undefined) return "open";
	return options.bridge === true ? "proxied" : "off";
}

/**
 * The `open` worker egress admission: any origin by name. The proxy still refuses a local or private literal and a
 * name resolving to one; behind an upstream proxy the upstream screens what it resolves.
 */
export const admitPublicOrigin = async (): Promise<true> => true;

/** A proxied worker launch's grants: its sealed origins, with no asks (headless), or every public origin when open. */
function workerEgressPlan(policy: WorkerSandboxSpec, loopback?: { port: number; token: string }): EgressBridgePlan {
	return {
		grants: egressGrants(policy.egress?.origins ?? [], []),
		...(policy.egress?.open === true ? { ask: admitPublicOrigin } : {}),
		denyHint: "the operator grants it in safety.egress.workers.allow or presets",
		...(policy.egress?.upstreamProxy !== undefined ? { upstreamProxy: policy.egress.upstreamProxy } : {}),
		...(loopback !== undefined ? { loopback } : {}),
	};
}

/** A network-off command also needs `--unshare-net`; without it the backend counts as unavailable. */
function withNetworkIsolation(availability: SandboxAvailability, network: boolean): SandboxAvailability {
	if (network) return availability;
	const failure = sandboxNetworkIsolation(availability);
	return failure === null ? availability : { available: false, backend: null, executable: null, reason: failure };
}

/**
 * Decide how one worker child process spawns. No policy means the host runs
 * it directly (orchestrator, or `safety.sandbox: off`). Without a backend the
 * command runs directly only when admission sealed `unconfined` on the
 * policy, and says so once on stderr, which the dispatcher keeps as worker
 * diagnostics; otherwise it is refused. `required` also refuses a partial
 * sandbox, one whose baseline seccomp filter cannot load.
 */
export function planSandboxedSpawn(
	command: SandboxCommand,
	cwd: string,
	typedGitWritablePaths: ReadonlyArray<string> = [],
	options: {
		/** An attested MCP network grant: this process keeps the host's network. */
		network?: boolean;
		/**
		 * The caller spawns asynchronously and serves a returned `egress` plan.
		 * Without it a proxied policy runs the command with no network.
		 */
		bridge?: boolean;
	} = {},
): SandboxedSpawnPlan {
	const policy = active;
	if (policy === null) return { kind: "direct" };
	const probe = (): SandboxAvailability => {
		const found = sandboxAvailability();
		return withNetworkIsolation(found, launchNetwork(policy, options) === "open");
	};
	let availability = probe();
	// The orchestrator saw the backend work here; one failed local probe (a
	// timeout is not cached) gets one retry before the command is refused.
	if (!availability.available && policy.backendExpected === true) availability = probe();
	const mode = launchNetwork(policy, options);
	const network = mode === "open";
	const launch: SandboxPlanFacts = {
		caller: "worker",
		confinement: "sandboxed",
		why: "worker-policy",
		backend: availability.available ? availability.backend : null,
		network: mode,
	};
	if (policy.mode === "required" && availability.available && availability.degraded !== undefined) {
		return {
			kind: "refused",
			launch,
			message: `sandbox: safety.sandbox is "required" but the worker sandbox is partial (${missingBaselineLine(availability.degraded)}); the command was not run`,
		};
	}
	let egressBridge: EgressBridgeSetup | null = null;
	let loopback: { port: number; token: string } | undefined;
	if (mode === "proxied" && availability.available && availability.backend !== null) {
		if (availability.backend === "bwrap") {
			const helper = egressSetupHelper();
			if (helper instanceof Error) {
				return { kind: "refused", launch, message: `sandbox: ${helper.message}; the command was not run` };
			}
			egressBridge = { kind: "namespace", helper, port: EGRESS_PROXY_PORT };
		} else {
			const generated = loopbackEgressSetup();
			egressBridge = generated.setup;
			loopback = { port: generated.setup.port, token: generated.token };
		}
	}
	// v060 review F1: only the typed Git seam supplies metadata writes, scoped
	// to this invocation; ordinary commands cannot inherit them from a spec.
	let invocation: SandboxInvocation | null;
	let startup: StartupPathProtection = { readOnlyPaths: [], masks: [], mountPoints: [] };
	try {
		invocation = composeWorkerSandboxInvocation(
			// An attested MCP network grant opens only this one process's network;
			// the masks, read-only home and write roots stay as the policy sets them.
			{ ...policy, gitWritablePaths: typedGitWritablePaths, network },
			command,
			cwd,
			availability,
			availability.available ? workerSpawnMasks(policy, availability.backend, cwd) : workerSandboxMasks(),
			egressBridge,
			(roots, backend) => {
				const base = startupPathProtection(roots, backend);
				if (backend === "bwrap") {
					const masks = [...base.masks];
					const mountPoints = [...base.mountPoints];
					const writableDirs = policy.writableRoots.map(physicalSandboxPath).filter((root) => isDirectorySync(root));
					for (const ro of policy.readOnlyPaths.map(physicalSandboxPath)) {
						const name = path.basename(ro);
						if ((name !== ".pancode" && name !== "dist") || existsSync(ro) || mountPoints.includes(ro)) continue;
						if (name === "dist" && !writableDirs.some((root) => isStrictDescendant(ro, root))) continue;
						masks.push({ path: ro, kind: "directory", readOnly: true, createIfAbsent: true });
						mountPoints.push(ro);
					}
					startup = { ...base, masks, mountPoints };
				} else {
					startup = base;
				}
				return startup;
			},
		);
	} catch (error) {
		return { kind: "refused", launch, message: error instanceof Error ? error.message : String(error) };
	}
	if (invocation !== null) {
		reportSocketFallback(policy, availability);
		// Order: plan -> locked hold -> caller spawn -> afterExit release under the same lock.
		const releaseStartup = holdStartupMountPoints(startup.mountPoints);
		return {
			kind: "sandboxed",
			launch,
			file: invocation.file,
			args: invocation.args,
			env: { passEnv: policy.passEnv ?? [], secretNames: policy.secretEnv ?? [] },
			...(mode === "proxied" ? { egress: workerEgressPlan(policy, loopback) } : {}),
			afterExit: releaseStartup,
		};
	}
	const reason = availability.reason ?? "no sandbox backend";
	if (policy.mode === "required") {
		return {
			kind: "refused",
			launch,
			message: `sandbox: safety.sandbox is "required" but no worker sandbox is available (${reason}); the command was not run`,
		};
	}
	if (policy.backendExpected === true) {
		return {
			kind: "refused",
			launch,
			message: `sandbox: the orchestrator found a worker sandbox on this host but this worker cannot start it (${reason}); the command was not run`,
		};
	}
	if (policy.unconfined !== true) {
		return {
			kind: "refused",
			launch,
			message: `sandbox: no worker sandbox is available (${reason}) and admission did not allow this worker to run unconfined; the command was not run`,
		};
	}
	if (!unavailableReported) {
		unavailableReported = true;
		process.stderr.write(
			`[worker] sandbox unavailable (${reason}); worker commands run unconfined because the operator allowed it\n`,
		);
	}
	return {
		kind: "direct",
		launch: { caller: "worker", confinement: "unconfined", why: "unconfined-opt-in", backend: null, network: "open" },
	};
}
