// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { endianness, homedir, machine, tmpdir } from "node:os";
import path from "node:path";
import { linuxInstallCommand } from "../install-command.js";
import { isSameOrDescendant } from "../path-containment.js";
import { buildBwrapInvocation, DEFAULT_BWRAP_PATH, SECCOMP_FILTER_STDIN } from "./bwrap.js";
import { buildSeatbeltProfile, SEATBELT_EXECUTABLE } from "./seatbelt.js";
import { SECCOMP_COVERED_MACHINES, sandboxFilterProgram } from "./seccomp.js";
import type {
	ProbedSandboxBackend,
	SandboxAvailability,
	SandboxBackend,
	SandboxInvocation,
	SandboxMode,
} from "./types.js";

const PROBE_TIMEOUT_MS = 5000;
const APPARMOR_BWRAP_PROFILE = "/etc/apparmor.d/bwrap-userns-restrict";
const MISSING_BWRAP_PREFIX = "bubblewrap (bwrap) is not installed; install it with: ";
const APPARMOR_LOAD_PREFIX =
	"AppArmor restricts unprivileged user namespaces and its bwrap profile is not loaded; load it with: ";
const APPARMOR_CREATE_PREFIX =
	"AppArmor restricts unprivileged user namespaces; create and load a bwrap profile with: ";

function apparmorRestrictsUnprivilegedUserns(): boolean {
	try {
		return readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1";
	} catch {
		return false;
	}
}

function apparmorShippedBwrapProfileExists(): boolean {
	try {
		accessSync(APPARMOR_BWRAP_PROFILE, constants.F_OK);
		return true;
	} catch {
		// Absent on older AppArmor releases (e.g. Ubuntu 24.04) and non-AppArmor hosts; write a profile instead.
		return false;
	}
}

function apparmorBwrapCause(bwrap: string): string {
	if (bwrap === DEFAULT_BWRAP_PATH && apparmorShippedBwrapProfileExists()) {
		return `${APPARMOR_LOAD_PREFIX}sudo apparmor_parser -r ${APPARMOR_BWRAP_PROFILE}`;
	}
	const command = `printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile bwrap ${bwrap} flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee /etc/apparmor.d/bwrap && sudo apparmor_parser -r /etc/apparmor.d/bwrap`;
	return `${APPARMOR_CREATE_PREFIX}${command}`;
}

/**
 * Next-step text for a doctor sandbox row whose backend is missing bwrap or AppArmor-blocked, else null.
 * Includes `pancode doctor` so `withDoctorCommand` keeps this step instead of appending `pancode config inspect --json`.
 */
export function sandboxAvailabilityNextStep(reason: string | null): string | null {
	if (reason === null) return null;
	if (reason.startsWith(MISSING_BWRAP_PREFIX)) {
		const command = reason.slice(MISSING_BWRAP_PREFIX.length);
		if (command.startsWith("your package manager's install for ")) {
			return "install bubblewrap, then `pancode doctor`";
		}
		return `\`${command}\`, then \`pancode doctor\``;
	}
	for (const prefix of [APPARMOR_LOAD_PREFIX, APPARMOR_CREATE_PREFIX]) {
		const marker = `(${prefix}`;
		const start = reason.indexOf(marker);
		if (start !== -1 && reason.endsWith(")")) {
			return `\`${reason.slice(start + marker.length, -1)}\`, then \`pancode doctor\``;
		}
	}
	return null;
}

let cached: SandboxAvailability | null = null;
let cachedNetIsolation: string | null | undefined;
let cachedPdeathsigHelper: string | null | undefined;
/** A full pass {@link prewarmSandboxAvailability} found, for the first host read to take; never read as `cached`. */
let prewarmed: SandboxAvailability | null = null;
let prewarming: Promise<void> | null = null;

function executable(candidate: string): boolean {
	try {
		accessSync(candidate, constants.X_OK);
		return true;
	} catch {
		// Missing or not executable; the caller tries the next candidate.
		return false;
	}
}

/**
 * Why a bwrap binary cannot be trusted to build the sandbox, else null. The
 * file and every directory above its real path must be root's and closed to
 * writes by group and others (a sticky directory, such as /nix/store, only
 * lets its root-owned entries be replaced by root). Anything else lets a
 * process of the operator's uid, a sandboxed one included where the path is
 * a writable root, swap in a binary that builds no sandbox at all. Running as
 * root, every path is root's, so a binary under the home, the working
 * directory or a temp directory is refused as well.
 */
export function untrustedBwrapReason(candidate: string, uid: number = process.getuid?.() ?? -1): string | null {
	let real: string;
	try {
		real = realpathSync(candidate);
	} catch (error) {
		return `${candidate} cannot be resolved: ${error instanceof Error ? error.message : String(error)}`;
	}
	for (let entry = real; ; entry = path.dirname(entry)) {
		let stat: ReturnType<typeof statSync>;
		try {
			stat = statSync(entry);
		} catch (error) {
			return `${entry} cannot be read: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (stat.uid !== 0) return `${entry} is owned by uid ${stat.uid}, not root`;
		if ((Number(stat.mode) & 0o022) !== 0 && !(stat.isDirectory() && (Number(stat.mode) & 0o1000) !== 0)) {
			return `${entry} is writable by group or others`;
		}
		if (entry === path.dirname(entry)) break;
	}
	if (uid === 0) {
		const open = [homedir(), process.cwd(), tmpdir(), "/tmp", "/var/tmp"].find((root) => isSameOrDescendant(real, root));
		if (open !== undefined) return `${real} is under ${open}, which sandboxed commands may write`;
	}
	return null;
}

function pathCandidates(name: string, defaults: readonly string[], env: NodeJS.ProcessEnv): string[] {
	const dirs = (env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0 && path.isAbsolute(dir));
	return [...defaults, ...dirs.map((dir) => path.join(dir, name))];
}

/** The first trusted bwrap, /usr/bin/bwrap before PATH order, or why none was taken. */
function findBwrap(env: NodeJS.ProcessEnv): { path: string } | { skipped: string[] } {
	const skipped: string[] = [];
	const seen = new Set<string>();
	for (const candidate of pathCandidates("bwrap", [DEFAULT_BWRAP_PATH], env)) {
		if (seen.has(candidate) || !executable(candidate)) continue;
		seen.add(candidate);
		const untrusted = untrustedBwrapReason(candidate);
		if (untrusted === null) {
			// Return the verified real path so a symlink in a writable PATH directory cannot be swapped before launch.
			return { path: realpathSync(candidate) };
		}
		if (!skipped.includes(untrusted)) skipped.push(untrusted);
	}
	return { skipped };
}

/**
 * Resolve and probe `setpriv --pdeathsig KILL` once per process on Linux.
 * Older util-linux (< 2.33) and busybox setpriv lack `--pdeathsig`.
 */
export function pdeathsigHelperPath(): string | null {
	if (process.platform !== "linux") return null;
	if (cachedPdeathsigHelper !== undefined) return cachedPdeathsigHelper;
	const seen = new Set<string>();
	let resolved: string | null = null;
	for (const candidate of pathCandidates("setpriv", ["/usr/bin/setpriv", "/bin/setpriv"], process.env)) {
		if (seen.has(candidate) || !executable(candidate)) continue;
		seen.add(candidate);
		if (untrustedBwrapReason(candidate) !== null) continue;
		let real: string;
		try {
			real = realpathSync(candidate);
		} catch {
			continue;
		}
		const check = probeSpawn(real, ["--pdeathsig", "KILL", "/bin/true"], {
			encoding: "utf8",
			timeout: PROBE_TIMEOUT_MS,
		});
		if (!check.error && check.status === 0) {
			resolved = real;
			break;
		}
	}
	cachedPdeathsigHelper = resolved;
	return resolved;
}

/** The kind of Windows Subsystem for Linux kernel this is, read from its release string; null off WSL. */
export function wslKind(osrelease?: string): "wsl1" | "wsl2" | null {
	let release = osrelease;
	if (release === undefined) {
		try {
			release = readFileSync("/proc/sys/kernel/osrelease", "utf8");
		} catch {
			return null;
		}
	}
	// WSL1 reports "<build>-Microsoft"; every WSL2 kernel is "<version>-microsoft-standard[-WSL2]".
	if (/microsoft-standard/iu.test(release)) return "wsl2";
	return /Microsoft/u.test(release) ? "wsl1" : null;
}

/**
 * Run the probe directly rather than through safe-exec: safe-exec is the seam
 * that consults this module, and the probe is a fixed argv with no model
 * input and a hard timeout. A timed-out probe is retried once and says nothing
 * about the host, so callers must not cache it.
 */
type ProbeSpawn = (
	file: string,
	args: readonly string[],
	options: SpawnSyncOptionsWithStringEncoding,
) => SpawnSyncReturns<string>;

const probeSpawn: ProbeSpawn = spawnSync;

function probeOnce(invocation: SandboxInvocation, input?: Buffer): { failure: string | null; timedOut: boolean } {
	const result = probeSpawn(invocation.file, invocation.args, {
		stdio: [input === undefined ? "ignore" : "pipe", "ignore", "pipe"],
		...(input !== undefined ? { input } : {}),
		timeout: PROBE_TIMEOUT_MS,
		encoding: "utf8",
	});
	if (result.error) {
		return { failure: result.error.message, timedOut: (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT" };
	}
	if (result.status === 0) return { failure: null, timedOut: false };
	const stderr = (result.stderr ?? "").trim().split("\n").slice(-1)[0] ?? "";
	return {
		failure: stderr.length > 0 ? stderr : `probe exited with ${result.status ?? result.signal ?? "unknown status"}`,
		timedOut: false,
	};
}

function probe(invocation: SandboxInvocation, input?: Buffer): { failure: string | null; timedOut: boolean } {
	const first = probeOnce(invocation, input);
	return first.timedOut ? probeOnce(invocation, input) : first;
}

function bwrapProbe(bwrap: string, network: boolean, seccomp = false): SandboxInvocation {
	return buildBwrapInvocation(
		{
			command: { argv: ["/bin/true"] },
			cwd: "/",
			writableRoots: [],
			network,
			maskedPaths: [],
			...(seccomp ? { seccompFilter: SECCOMP_FILTER_STDIN } : {}),
		},
		bwrap,
	);
}

/** A backend whose probes all passed, as {@link detect} and an adopted probe both state it. */
function fullBackend(backend: SandboxBackend, executable: string): SandboxAvailability {
	return {
		available: true,
		backend,
		executable,
		reason: backend === "seatbelt" ? "seatbelt profile is unverified on macOS" : null,
	};
}

function unavailable(reason: string, extra?: { found?: string; timedOut?: boolean }): Detected {
	const timedOut = extra?.timedOut === true;
	return {
		availability: {
			available: false,
			backend: null,
			executable: null,
			reason,
			...(extra?.found !== undefined ? { found: extra.found } : {}),
			...(timedOut ? { timedOut: true } : {}),
		},
		timedOut,
	};
}

/** Probe that bwrap loads the seccomp program on stdin (and unshares network when `network` is false). */
function seccompProbe(bwrap: string, network = true): { invocation: SandboxInvocation; program: Buffer } | null {
	const program = sandboxFilterProgram({ unixSockets: true });
	if (program === null || !SECCOMP_COVERED_MACHINES.has(machine())) return null;
	return { invocation: bwrapProbe(bwrap, network, true), program };
}

type Detected = {
	availability: SandboxAvailability;
	timedOut: boolean;
	/** Null when a passing probe already proved network isolation; absent leaves it to its own probe. */
	networkIsolation?: null;
};

/**
 * Every launch with masks, which is every main-session and worker launch, passes `--json-status-fd`
 * (bwrap.ts), which bubblewrap gained in 0.3.2; the probes below pass no mask, so they would pass on an older
 * one whose every real launch then fails. Its usage text names its options. Null when it names this one, or
 * when `--help` says nothing usable and the probes decide.
 */
function bwrapLacksLaunchOptions(bwrap: string): string | null {
	const help = probeSpawn(bwrap, ["--help"], {
		stdio: ["ignore", "pipe", "pipe"],
		timeout: PROBE_TIMEOUT_MS,
		encoding: "utf8",
	});
	const text = `${help.stdout ?? ""}${help.stderr ?? ""}`;
	if (help.error !== undefined || !text.includes("--ro-bind")) return null;
	return text.includes("--json-status-fd")
		? null
		: "bubblewrap is too old: it has no --json-status-fd, which every PanCode launch passes; install bubblewrap 0.3.2 or newer";
}

/**
 * Combined bwrap shortcut: probes namespaces, seccomp and network isolation in one launch on working hosts;
 * any failure or timeout falls back to the base probe (with retry) and seccomp probe so verdicts stay identical.
 */
function bwrapVerdict(bwrap: string): Detected {
	const tooOld = bwrapLacksLaunchOptions(bwrap);
	if (tooOld !== null) return unavailable(tooOld, { found: bwrap });
	const combined = seccompProbe(bwrap, false);
	if (combined !== null && probeOnce(combined.invocation, combined.program).failure === null)
		return { availability: fullBackend("bwrap", bwrap), timedOut: false, networkIsolation: null };
	// Probe base namespaces without --unshare-net so network-on main sessions keep their sandbox.
	const { failure, timedOut } = probe(bwrapProbe(bwrap, true));
	if (failure !== null) {
		if (timedOut) return unavailable(`sandbox probe timed out: ${failure}`, { found: bwrap, timedOut: true });
		// EPERM/EACCES is policy (container mount/userns restriction or Ubuntu 24.04 AppArmor userns), not a broken install.
		const cause =
			/Permission denied/u.test(failure) && apparmorRestrictsUnprivilegedUserns()
				? ` (${apparmorBwrapCause(bwrap)})`
				: /Operation not permitted/u.test(failure)
					? " (the kernel or an enclosing container forbids the namespaces or mounts bubblewrap needs)"
					: "";
		return unavailable(`bubblewrap cannot create a sandbox here: ${failure}${cause}`, { found: bwrap });
	}
	const filter = seccompProbe(bwrap);
	if (filter === null) {
		return {
			availability: { ...fullBackend("bwrap", bwrap), degraded: `no seccomp filter for ${machine()} (${endianness()})` },
			timedOut: false,
		};
	}
	const seccomp = probe(filter.invocation, filter.program);
	if (seccomp.failure === null) return { availability: fullBackend("bwrap", bwrap), timedOut: false };
	return {
		availability: {
			...fullBackend("bwrap", bwrap),
			degraded: seccomp.timedOut
				? `sandbox probe timed out: ${seccomp.failure}`
				: `bubblewrap did not load the seccomp filter: ${seccomp.failure}`,
			...(seccomp.timedOut ? { timedOut: true } : {}),
		},
		timedOut: seccomp.timedOut,
	};
}

function detect(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, osrelease?: string): Detected {
	if (platform === "linux") {
		if (wslKind(osrelease) === "wsl1") {
			return unavailable(
				"WSL1 is unsupported: its kernel has no user namespaces for bubblewrap; convert the distribution to WSL2",
			);
		}
		const found = findBwrap(env);
		if (!("path" in found)) {
			return unavailable(
				found.skipped.length === 0
					? `${MISSING_BWRAP_PREFIX}${linuxInstallCommand("bubblewrap")}`
					: `no trusted bubblewrap (bwrap): ${found.skipped.join("; ")}`,
			);
		}
		return bwrapVerdict(found.path);
	}
	if (platform === "darwin") {
		if (!executable(SEATBELT_EXECUTABLE)) return unavailable("sandbox-exec is not present");
		// Probe the restricted mach-lookup, loopback proxy address and unix-socket
		// rules directly without loopbackSetupArgv so a kernel rejecting any launch
		// rule reports unavailable while the probe still exits 0 with no host bridge (#32).
		const { profile, params } = buildSeatbeltProfile({
			command: { argv: ["/usr/bin/true"] },
			cwd: "/",
			writableRoots: ["/private/tmp"],
			readOnlyPaths: ["/private/tmp/.pancode-probe"],
			network: false,
			egressBridge: { kind: "loopback", port: 49152 },
			maskedPaths: [],
			denyUnixSockets: true,
		});
		const { failure, timedOut } = probe({
			file: SEATBELT_EXECUTABLE,
			args: ["-p", profile, ...params, "/usr/bin/true"],
		});
		if (failure !== null) {
			return unavailable(
				timedOut ? `sandbox probe timed out: ${failure}` : `sandbox-exec rejected the worker profile: ${failure}`,
				{ found: SEATBELT_EXECUTABLE, timedOut },
			);
		}
		return { availability: fullBackend("seatbelt", SEATBELT_EXECUTABLE), timedOut: false };
	}
	return unavailable(`no worker sandbox backend for platform '${platform}'`);
}

/**
 * Probe once per process; a definite answer does not change while it runs.
 * A probe that timed out is not cached: this call reports unavailable and the
 * next one probes again.
 */
export function sandboxAvailability(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
	osrelease?: string,
): SandboxAvailability {
	// Only the real host answer is cached; an explicit platform, env or kernel
	// release is a one-off question and must not poison the process-wide probe.
	if (platform !== process.platform || env !== process.env || osrelease !== undefined)
		return detect(platform, env, osrelease).availability;
	if (cached !== null) return cached;
	const early = prewarmed;
	prewarmed = null;
	// The prewarm probed the binary the trusted lookup took then; it answers only while the lookup still takes it.
	if (early !== null) {
		const found = findBwrap(env);
		if ("path" in found && found.path === early.executable) {
			cached = early;
			cachedNetIsolation = null;
			return cached;
		}
	}
	const detected = detect(platform, env);
	if (!detected.timedOut) {
		cached = detected.availability;
		if (detected.networkIsolation === null) cachedNetIsolation = null;
	}
	return detected.availability;
}

/** One passing probe's stdout, run off the event loop; null leaves a failure or a timeout for the synchronous probe. */
function passesAsync(invocation: SandboxInvocation, input?: Buffer): Promise<string | null> {
	return new Promise((resolve) => {
		try {
			const child = spawn(invocation.file, invocation.args, {
				stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
				timeout: PROBE_TIMEOUT_MS,
			});
			let stdout = "";
			child.stdout?.setEncoding("utf8").on("data", (text: string) => {
				stdout += text;
			});
			child.once("error", () => resolve(null));
			child.once("close", (code, signal) => resolve(code === 0 && signal === null ? stdout : null));
			if (input !== undefined) {
				child.stdin?.once("error", () => {
					// A probe that exits before reading its filter fails by its exit status.
				});
				child.stdin?.end(input);
			}
		} catch {
			resolve(null);
		}
	});
}

/**
 * Run the host's combined bwrap probe off the event loop ahead of its first reader, so a headless run's first prompt
 * does not wait on a synchronous launch. Only a pass is kept, the answer {@link bwrapVerdict} gives when that probe
 * passes (a full backend that can isolate the network); the first host read takes it if the trusted lookup still
 * finds the same binary. Anything else leaves that read to probe as before, so every other verdict and reason is
 * unchanged. Linux only.
 */
export function prewarmSandboxAvailability(): Promise<void> {
	if (prewarming !== null) return prewarming;
	if (process.platform !== "linux" || cached !== null || wslKind() === "wsl1") return Promise.resolve();
	const found = findBwrap(process.env);
	const all = "path" in found ? seccompProbe(found.path, false) : null;
	if (!("path" in found) || all === null) return Promise.resolve();
	const bwrap = found.path;
	// The combined probe passes no mask, so the launch option every real launch needs is checked beside it.
	prewarming = Promise.all([
		passesAsync(all.invocation, all.program),
		passesAsync({ file: bwrap, args: ["--help"] }),
	]).then(([passed, help]) => {
		if (passed !== null && help?.includes("--json-status-fd") && cached === null) prewarmed = fullBackend("bwrap", bwrap);
	});
	return prewarming;
}

/**
 * An isolated worker's answer, from the host's probe (D14). Inside the worker's user namespace the root-owned bwrap
 * reads as owned by nobody, so the process's own probe would refuse the bwrap its host launched it under.
 */
export function adoptHostSandboxAvailability(executable: string): void {
	cached = fullBackend("bwrap", executable);
	cachedNetIsolation = null;
}

/** The host answer once a probe has landed, else null. Never probes, so a render path can read it. */
export function probedSandboxAvailability(): SandboxAvailability | null {
	return cached;
}

/**
 * The full backend this process's probes found, for a local worker to adopt (`WorkerSandboxSpec.probedBackend`);
 * null before any probe, or when the backend is missing or partial. Never probes.
 */
export function probedSandboxBackend(): ProbedSandboxBackend | null {
	if (cached === null || !cached.available || cached.backend === null || cached.executable === null) return null;
	if (cached.degraded !== undefined) return null;
	return {
		backend: cached.backend,
		executable: cached.executable,
		...(cached.backend === "bwrap" && cachedNetIsolation === null ? { networkIsolation: true as const } : {}),
	};
}

/**
 * Take a local orchestrator's probe as this process's answer, when nothing here has probed yet. The binary must
 * still match this host's own trusted bwrap lookup and seccomp support; anything else leaves the process to probe
 * for itself. A working backend only adds confinement, so a stale answer fails a launch rather than widening one.
 * True when adopted.
 */
export function adoptProbedSandboxBackend(probed: ProbedSandboxBackend): boolean {
	if (cached !== null) return false;
	if (probed.backend === "bwrap") {
		if (process.platform !== "linux" || wslKind() === "wsl1") return false;
		const found = findBwrap(process.env);
		if (!("path" in found) || found.path !== probed.executable) return false;
		if (sandboxFilterProgram({ unixSockets: true }) === null || !SECCOMP_COVERED_MACHINES.has(machine())) return false;
		cached = fullBackend("bwrap", found.path);
		cachedNetIsolation = probed.networkIsolation === true ? null : undefined;
		return true;
	}
	if (process.platform !== "darwin" || probed.executable !== SEATBELT_EXECUTABLE || !executable(SEATBELT_EXECUTABLE))
		return false;
	cached = fullBackend("seatbelt", SEATBELT_EXECUTABLE);
	return true;
}

/**
 * Null failure when bubblewrap can also isolate the network (`--unshare-net`),
 * which a network-off sandbox needs; else why not and whether the probe timed
 * out. Cached like the base probe, a timeout excepted. Other backends answer null.
 */
export function sandboxNetworkIsolationProbe(availability: SandboxAvailability = sandboxAvailability()): {
	failure: string | null;
	timedOut: boolean;
} {
	if (!availability.available || availability.backend !== "bwrap" || availability.executable === null) {
		return { failure: null, timedOut: false };
	}
	const cacheable = availability === cached;
	if (cacheable && cachedNetIsolation !== undefined) return { failure: cachedNetIsolation, timedOut: false };
	const { failure, timedOut } = probe(bwrapProbe(availability.executable, false));
	const result =
		failure === null
			? null
			: timedOut
				? `sandbox probe timed out: ${failure}`
				: `bubblewrap cannot isolate the network here: ${failure}`;
	if (cacheable && !timedOut) cachedNetIsolation = result;
	return { failure: result, timedOut };
}

/**
 * Null when bubblewrap can also isolate the network (`--unshare-net`), which
 * a network-off sandbox needs; else why not. Cached like the base probe, a
 * timeout excepted. Other backends answer null.
 */
export function sandboxNetworkIsolation(availability: SandboxAvailability = sandboxAvailability()): string | null {
	return sandboxNetworkIsolationProbe(availability).failure;
}

/**
 * Whether launches under `mode` may use this backend. `required` takes only a
 * full sandbox, so a partial one (the baseline seccomp filter cannot load)
 * counts as none; `auto` uses it and says what is missing.
 */
export function sandboxUsable(mode: SandboxMode, availability: SandboxAvailability): boolean {
	if (!availability.available || availability.backend === null) return false;
	return mode !== "required" || availability.degraded === undefined;
}

/** Whether launches under `mode` are sandboxed on this host, as a contest, council or review records it. */
export function sandboxIsolation(mode: SandboxMode): "enforced" | "unenforced" {
	return mode !== "off" && sandboxUsable(mode, sandboxAvailability()) ? "enforced" : "unenforced";
}
