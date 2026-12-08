// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Open a PanCode workspace: the private pane host PanCode starts for itself.
 *
 * The process that runs here is a launcher and never boots PanCode. It starts
 * (or finds) this project's private herdr host, makes a
 * workspace for the project, runs PanCode in that workspace's first pane, and then
 * hands the terminal to herdr's client until the operator leaves. Inside that pane,
 * PanCode detects its own host and connects to it.
 *
 * Three ownership rules. The host is PanCode's own, one per project and PanCode state directory
 * and named for it, laid out by the platform (src/domains/panes/workspace/
 * platform.ts) so the operator's own herdr, its sessions and its socket are
 * never listed, touched or stopped. The host always runs PanCode's vendored herdr
 * pin, never a copy on PATH. And the host outlives the launcher only while it
 * still holds a workspace: when the last one closes, the launcher stops the
 * server and deletes what the platform marked disposable rather than leaving a
 * daemon nobody asked for.
 *
 * Two launchers using the same PanCode state root share one host per project.
 * A launch reattaches only to a PanCode whose own launcher is gone, which is a
 * workspace the operator detached from. While another terminal still holds
 * that PanCode, a second launch never joins it: it falls back to the plain
 * terminal, where PanCode starts its own session (#420). Everything that changes the session's shape, which is
 * starting the server, creating a workspace, closing one and stopping the
 * server, happens under one cross-process lock keyed by the session. A launcher that finds the session empty and stops it
 * cannot do so between another launcher's server check and its workspace.
 *
 * Leaving is a handshake rather than a pane closing. herdr replaces the last
 * workspace with a fresh one the moment it closes under an attached client, so
 * "the session is empty" never becomes true while the operator is looking at
 * it. Instead the PanCode in the pane drops a marker when it quits cleanly
 * (`markWorkspaceExit`), and the launcher detaches its client. When this is
 * the last workspace it stops the server directly, so a delayed co-attached
 * client cannot trigger a replacement; otherwise it closes only this workspace. A PanCode
 * that crashed records its exit status too, so its utility panes cannot outlive it. The
 * marker carries the exit summary PanCode printed in its pane, and the launcher
 * prints it in the operator's terminal once the host is gone, so the summary
 * and its `/resume <id>` line outlive the pane. And every failure before the terminal is handed
 * over returns `fallback`, which the caller answers by booting PanCode in the
 * plain terminal, because a pane host that will not start must never be the
 * reason PanCode does not.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { relaunchPancodeProcessEnv } from "../../../core/agent-environment.js";
import type { OutputStyle } from "../../../core/defaults.js";
import { LAUNCHER_NOTICE_ENV } from "../../../core/launcher-notice.js";
import {
	APPROVED_WORKSPACE_ENV,
	issueApprovedWorkspaceToken,
	PANCODE_PRIVATE_HOST_ENV,
} from "../../../core/pane-host-socket.js";
import { processBirthToken, processIdentityAlive } from "../../../core/process-identity.js";
import { StateFileLockTimeoutError, withStateFileLock } from "../../../core/state-file-lock.js";
import { TERMINAL_HANDOVER_VARS } from "../../../core/terminal-background.js";
import { LAUNCHER_WINDOW_ENV } from "../../../core/terminal-host.js";
import { pancodeStateDir } from "../../../core/xdg.js";
import type { MuxClient } from "../socket-client.js";
import { createMuxClient } from "../socket-client.js";
import { MuxError, type MuxPane, type MuxServerInfo, type MuxWorkspace } from "../types.js";
import {
	clearLoadedWorkspaceConfig,
	isWorkspaceConfigLoaded,
	recordLoadedWorkspaceConfig,
	type WorkspaceTerminalSize,
	writeWorkspaceConfig,
} from "./config.js";
import {
	exitMarkerPath,
	exitMarkerStem,
	markWorkspaceExit,
	readWorkspaceExitResult,
	readWorkspacePid,
	WORKSPACE_HOST_SLOTS,
	WORKSPACE_SESSION_PREFIX,
	workspacePidStem,
	workspaceSessionFor,
} from "./exit-marker.js";
import { type HostLayout, type MuxHostPlatform, muxHostPlatform } from "./platform.js";
import { PaneHostRuntimeDirError } from "./platform-posix.js";

/** How long a freshly spawned server gets to answer its first ping. */
const SERVER_START_TIMEOUT_MS = 8_000;
/** How long a server told to stop gets to let go of its socket. */
const SERVER_STOP_TIMEOUT_MS = 5_000;
const SERVER_POLL_MS = 100;
/** A startup connect before the socket listens fails at connect, so a short gap costs little and finds it sooner. */
const SERVER_START_POLL_MS = 15;
/** The agent name PanCode reports for its own pane (src/domains/panes/contract.ts). */
const PANCODE_AGENT = "pancode";
const WORKSPACE_TOKEN = "pancode_workspace";
/**
 * `<pid>:<birth token>[:ssh|:local]` of the launcher whose terminal shows this PanCode. The suffix names the signal
 * that detaches it: SIGHUP for `ssh`, SIGUSR2 for `local`. No suffix is a launcher no signal detaches.
 */
const LAUNCHER_TOKEN = "pancode_launcher";
const WORKSPACE_METADATA_SOURCE = "pancode:workspace";
const WORKSPACE_NONCE = /^[0-9a-f-]{36}$/u;
const EXIT_POLL_MS = 200;
/** Every this many exit polls, also ask whether the workspace still exists. */
const WORKSPACE_CHECK_EVERY = 5;
/** Grace for a hosted PanCode to stop its running command and exit before the host tears down its pane. */
const HOSTED_PANCODE_STOP_TIMEOUT_MS = 6_000;
/** How long an SSH relaunch waits for the launcher holding the session to detach after its signal before refusing. */
const LAUNCHER_DETACH_TIMEOUT_MS = 2_000;
const PROCESS_POLL_MS = 50;

export interface WorkspaceLaunchOptions {
	/** Absolute path of PanCode's vendored herdr pin. */
	herdrPath: string;
	/** That binary's version when it could be read; a running server must match it to be reused. */
	herdrVersion: string | null;
	/** True when this launcher is attached over SSH, so the terminal holding the session is detached for rejoin instead of spawning a second host. */
	ssh?: boolean;
	/** PanCode's output style, which decides the host's pane chrome. */
	outputStyle: OutputStyle;
	/** Platform seam override for tests. */
	platform?: MuxHostPlatform;
	cwd: string;
	/** The command line that starts PanCode inside the pane, one word per element. */
	pancodeArgv: ReadonlyArray<string>;
	/**
	 * What the PanCode in the pane needs from this launch's environment
	 * (src/domains/panes/child-env.ts). The server may be an earlier launch's, so
	 * its own environment says nothing about this one.
	 */
	pancodeEnv?: Readonly<Record<string, string>>;
	env?: NodeJS.ProcessEnv;
	/**
	 * Whether to reattach to a live detached PanCode pane in the same folder. Defaults to true; set to false when
	 * launching an explicit `--resume`, `--continue`, or Home screen action so a different detached session is never shown instead.
	 */
	reattach?: boolean;
	/**
	 * Canonical broad workspace path explicitly approved in the outer launcher. Issued as a short-lived, socket-bound
	 * one-shot approval token only if this launch creates a new PanCode pane (never on reattach or early refusal).
	 */
	approvedWorkspace?: string;
	/** One line for the operator's terminal, written before herdr takes it over. */
	notice?: (line: string) => void;
	/** Outer terminal dimensions written to herdr's `[server]` headless size so the first pane starts at the real size. */
	terminalSize?: WorkspaceTerminalSize;
	/**
	 * The outer terminal probe, started by the CLI launcher so its round trip overlaps the host probe. Awaited before
	 * the server starts, a pane is created, or anything is written to the terminal.
	 */
	prepareTerminalEnv?: () => Promise<{ outerEnv: Record<string, string>; paneEnv: Record<string, string> }>;
}

type WorkspaceLaunchResult =
	/**
	 * The terminal was handed to the workspace and has come back. `exitSummary`
	 * is the summary the PanCode in the pane printed on a clean quit, for the
	 * caller to print in the operator's terminal now that the pane is gone.
	 */
	| {
			status: "closed";
			exitCode: number;
			workspaceLeftRunning: boolean;
			exitSummary: string | null;
			failure?: string;
			/** An SSH launch took the session over and detached this local terminal; the session keeps running. */
			takenOver?: true;
	  }
	/** Nothing was handed over; boot PanCode in this terminal instead. */
	| { status: "fallback"; reason: string }
	/** Another live launcher still holds this folder's session and could not be detached; do not start a second host. */
	| { status: "refused"; reason: string };

/**
 * The environment herdr's own processes run under: the caller's, minus any
 * herdr coordinates it inherited, plus the platform layout's. Stripping matters
 * because an inherited `HERDR_SOCKET_PATH` would send every command below to
 * the operator's own host, and an inherited `HERDR_ENV` would make herdr refuse
 * to start nested inside it.
 */
function workspaceHostEnv(env: NodeJS.ProcessEnv, layout: HostLayout): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (
			!key.startsWith("HERDR_") &&
			key !== "PANCODE_MANAGED_PANE" &&
			key !== PANCODE_PRIVATE_HOST_ENV &&
			key !== LAUNCHER_WINDOW_ENV &&
			key !== APPROVED_WORKSPACE_ENV
		)
			out[key] = value;
	}
	return { ...out, ...layout.hostEnv, [PANCODE_PRIVATE_HOST_ENV]: "1" };
}

/**
 * The lifecycle lock's target. It sits outside every directory the platform
 * may delete with the host, because a lock that can vanish under its holder
 * serializes nothing.
 */
function workspaceLockTarget(session: string): string {
	return join(pancodeStateDir(), "mux", "locks", session.slice(WORKSPACE_SESSION_PREFIX.length));
}

/** The sidebar label for a project: its directory name. */
function workspaceLabel(cwd: string): string {
	return basename(cwd) || cwd;
}

/**
 * Everything one launch knows about where it runs, computed once from the
 * project directory and carried through every step, so the server that is
 * started, the socket that is pinged, the client that attaches, the lock and
 * the exit marker can never disagree about which session they mean.
 */
interface Host {
	options: WorkspaceLaunchOptions;
	platform: MuxHostPlatform;
	layout: HostLayout;
	hostEnv: NodeJS.ProcessEnv;
	/** The session name, keyed by canonical PanCode state root and project directory. */
	session: string;
	/** The project directory with every symlink resolved. */
	cwd: string;
	socketPath: string;
	/** SHA-256 digest of the `config.toml` bytes prepared for this launch. */
	configHash: string;
}

/**
 * Lay the host out and write its config. Call under the session lock: a
 * launcher stopping an empty host deletes the platform's disposable
 * directories, and this must not run between that and the server start.
 */
function resolveHost(
	options: WorkspaceLaunchOptions,
	identity: { session: string; cwd: string },
	platform: MuxHostPlatform,
): Host {
	const env = options.env ?? process.env;
	const layout = platform.hostLayout({ session: identity.session, env });
	const configHash = writeWorkspaceConfig(layout.configPath, {
		shell: layout.shell,
		outputStyle: options.outputStyle,
		...(options.terminalSize !== undefined ? { terminalSize: options.terminalSize } : {}),
	});
	return {
		options,
		platform,
		layout,
		hostEnv: workspaceHostEnv(relaunchPancodeProcessEnv(env), layout),
		session: identity.session,
		cwd: identity.cwd,
		socketPath: layout.socketPath,
		configHash,
	};
}

function openClient(host: Host, timeouts?: { requestTimeoutMs?: number; connectTimeoutMs?: number }): MuxClient {
	return createMuxClient({
		socketPath: host.socketPath,
		...(timeouts?.requestTimeoutMs !== undefined ? { requestTimeoutMs: timeouts.requestTimeoutMs } : {}),
		...(timeouts?.connectTimeoutMs !== undefined ? { connectTimeoutMs: timeouts.connectTimeoutMs } : {}),
		// The launcher polls; the client's own backoff would turn a server that
		// is 200ms from listening into a multi-second wait.
		backoff: { initialDelayMs: 0, maxDelayMs: 0, factor: 1 },
	});
}

async function pingOnce(host: Host): Promise<{ client: MuxClient; server: MuxServerInfo } | null> {
	const client = openClient(host);
	try {
		return { client, server: await client.ping({ timeoutMs: 500 }) };
	} catch {
		await client.close();
		return null;
	}
}

interface RunningServerProbe {
	client: MuxClient;
	server: MuxServerInfo;
	/** Every pane from `session.snapshot`, or null when the server answered only `ping`. */
	panes: ReadonlyArray<MuxPane> | null;
}

/**
 * A running server and its pane table from one `session.snapshot`. herdr's idle server answers API requests on a
 * ~100 ms tick, and `ping`, `workspace.list` and one `pane.list` per workspace cost a tick each. Only a snapshot from
 * the herdr release this PanCode runs is trusted for its pane table. Anything less, from another release, a timeout,
 * a dropped connection or a malformed reply, falls back to `ping`, which every release answers and which alone says
 * there is no server.
 */
async function probeRunningServer(host: Host): Promise<RunningServerProbe | null> {
	const probe = openClient(host, { requestTimeoutMs: 500, connectTimeoutMs: 500 });
	try {
		const snap = await probe.snapshot();
		if (
			snap.server.version.length > 0 &&
			host.options.herdrVersion !== null &&
			snap.server.version === host.options.herdrVersion
		) {
			return { client: openClient(host), server: snap.server, panes: snap.panes };
		}
	} catch {
		// No snapshot to trust; `ping` below decides whether a server is there at all.
	} finally {
		await probe.close();
	}
	const pinged = await pingOnce(host);
	return pinged === null ? null : { client: pinged.client, server: pinged.server, panes: null };
}

/** Why a running server cannot host this launch, or null when it can. */
function serverMismatch(server: MuxServerInfo, wantedVersion: string | null): string | null {
	// herdr's client and server negotiate a private protocol of their own, and
	// the only pairing known to work is a binary with the server it started.
	if (wantedVersion !== null && server.version !== wantedVersion) {
		return `it is version ${server.version} and this PanCode runs ${wantedVersion}`;
	}
	return null;
}

/** Ask the server to stop and wait until its socket stops answering. True when it is gone. */
async function stopServer(host: Host, client: MuxClient): Promise<boolean> {
	await client.serverStop().catch(() => undefined);
	const deadline = performance.now() + SERVER_STOP_TIMEOUT_MS;
	while (performance.now() < deadline) {
		await sleep(SERVER_POLL_MS);
		const again = await pingOnce(host);
		if (again === null) return true;
		await again.client.close();
	}
	return false;
}

type RunningServerCheck =
	| { kind: "running"; client: MuxClient; panes: ReadonlyArray<MuxPane> | null }
	| { kind: "cold" }
	| { kind: "refused"; refused: string };

/**
 * Check for a reachable, compatible server under the session lock. A running server that does not match is replaced
 * only when it holds nothing; one with live workspaces is somebody's work and is left alone.
 */
async function ensureRunningServer(host: Host): Promise<RunningServerCheck> {
	const running = await probeRunningServer(host);
	if (running === null) return { kind: "cold" };
	const mismatch = serverMismatch(running.server, host.options.herdrVersion);
	if (mismatch === null) {
		return { kind: "running", client: running.client, panes: running.panes };
	}
	let live: number;
	try {
		live = (await running.client.workspaceList()).length;
	} catch {
		// A server that will not say what it holds is treated as holding something.
		live = -1;
	}
	if (live !== 0) {
		await running.client.close();
		const held = live < 0 ? "workspaces it would not list" : `${live} open workspace${live === 1 ? "" : "s"}`;
		return {
			kind: "refused",
			refused: `this project's PanCode workspace is already running with ${held}, and ${mismatch}; quit PanCode there first`,
		};
	}
	const stopped = await stopServer(host, running.client);
	await running.client.close();
	if (!stopped) return { kind: "refused", refused: `an idle pane host that does not match did not stop (${mismatch})` };
	return { kind: "cold" };
}

async function reapSpawnedServer(
	host: Host,
	server: ChildProcess,
	isExited: () => boolean,
	serverExited: Promise<void>,
	hadSocket: boolean,
): Promise<void> {
	if (!isExited()) {
		// This child has not been handed over to any workspace. Reap it before
		// releasing the lifecycle lock, or it can become ready behind plain PanCode.
		const signal = (name: NodeJS.Signals): void => {
			try {
				if (process.platform !== "win32" && server.pid !== undefined) process.kill(-server.pid, name);
				else server.kill(name);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		};
		server.ref();
		signal("SIGTERM");
		await Promise.race([serverExited, sleep(1_000, undefined, { ref: false })]);
		if (!isExited()) signal("SIGKILL");
		await serverExited;
	}
	if (!hadSocket) {
		rmSync(host.socketPath, { force: true });
		cleanupHostFiles(host);
	}
}

/**
 * Reload the host's config before creating or reattaching a pane unless this host is already recorded as having loaded
 * these exact bytes. A failed reload leaves the record absent so the next launch retries.
 */
async function ensureConfigLoaded(host: Host, client: MuxClient): Promise<void> {
	if (isWorkspaceConfigLoaded(host.layout.configPath, host.configHash)) return;
	try {
		await client.serverReloadConfig();
		recordLoadedWorkspaceConfig(host.layout.configPath, host.configHash);
	} catch {
		// A host that refuses to reload keeps its previous look, which is harmless; leaving the record absent ensures
		// a later launch retries.
	}
}

/**
 * Start a fresh server and send `workspace.create` as its very first RPC. herdr binds its API socket before its
 * headless main loop finishes bootstrapping and then drains queued API requests on tick 0; sending `workspace.create`
 * directly instead of `ping` avoids waiting an extra ~100 ms idle tick before spawning the pane.
 */
async function startServerAndCreateWorkspace(
	host: Host,
	createParams: { cwd: string; label: string; focus: true; env?: Readonly<Record<string, string>> },
): Promise<{ client: MuxClient; created: { workspace: MuxWorkspace; rootPane: MuxPane } } | { refused: string }> {
	// No server is running, so whatever an earlier one saved is dead panes.
	rmSync(host.layout.sessionFile, { force: true });
	clearLoadedWorkspaceConfig(host.layout.configPath);
	// Pane ids begin again on a freshly started server, so sweep stale markers before creating the pane.
	sweepExitMarkers(host);
	const hadSocket = existsSync(host.socketPath);
	const server = spawn(host.options.herdrPath, [...host.layout.herdrArgs, "server"], {
		cwd: host.cwd,
		env: host.hostEnv,
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});
	let exited = false;
	const serverExited = new Promise<void>((resolve) => {
		server.once("exit", () => {
			exited = true;
			resolve();
		});
		server.once("error", () => {
			exited = true;
			resolve();
		});
	});
	server.unref();

	const deadline = performance.now() + SERVER_START_TIMEOUT_MS;
	let failure: unknown = null;
	while (performance.now() < deadline && !exited) {
		// Retry only a connect failure before any request bytes are sent: once connected, a lost reply may already have
		// created the workspace, so keep the rest of the startup budget on that single attempt.
		const remaining = Math.max(250, Math.ceil(deadline - performance.now()));
		const startupClient = openClient(host, {
			requestTimeoutMs: remaining,
			connectTimeoutMs: Math.min(500, remaining),
		});
		try {
			const created = await startupClient.workspaceCreate(createParams);
			try {
				recordLoadedWorkspaceConfig(host.layout.configPath, host.configHash);
			} catch {
				// Best-effort record; a missing record only causes one conservative reload on the next warm launch.
			}
			return { client: openClient(host), created };
		} catch (error) {
			if (error instanceof MuxError && error.kind === "transport" && error.beforeSend) {
				if (!exited) await Promise.race([serverExited, sleep(SERVER_START_POLL_MS)]);
				continue;
			}
			failure = error;
			break;
		} finally {
			await startupClient.close();
		}
	}
	await reapSpawnedServer(host, server, () => exited, serverExited, hadSocket);
	return {
		refused:
			failure instanceof MuxError && failure.kind !== "timeout"
				? workspaceOpenFailureReason(failure)
				: "the pane host did not start",
	};
}

/**
 * A live PanCode already running in this project's session. A pane whose exit
 * marker exists is a PanCode that has quit and whose agent record the host has
 * not cleared yet, not a running one.
 */
function findRunningPancodeInPanes(host: Host, panes: ReadonlyArray<MuxPane>): MuxPane | null {
	return (
		panes.find(
			(pane) =>
				(pane.agent === PANCODE_AGENT || WORKSPACE_NONCE.test(pane.tokens[WORKSPACE_TOKEN] ?? "")) &&
				pane.cwd === host.cwd &&
				!existsSync(exitMarkerPath(host.socketPath, pane.paneId)),
		) ?? null
	);
}

async function findRunningPancode(host: Host, client: MuxClient): Promise<MuxPane | null> {
	for (const workspace of await client.workspaceList()) {
		const pancode = findRunningPancodeInPanes(host, await client.paneList(workspace.workspaceId));
		if (pancode) return pancode;
	}
	return null;
}

function removeMarkerOlderThan(marker: string, epochMs: number): void {
	try {
		// A second of slack for file systems that keep whole seconds: a marker this pane's PanCode wrote is never older.
		if (statSync(marker).mtimeMs < epochMs - 1_000) rmSync(marker, { force: true });
	} catch {
		// No marker is the usual case.
	}
}

function runHerdr(host: Host, args: ReadonlyArray<string>): boolean {
	const result = spawnSync(host.options.herdrPath, [...host.layout.herdrArgs, ...args], {
		cwd: host.cwd,
		env: host.hostEnv,
		stdio: "ignore",
		timeout: 10_000,
		windowsHide: true,
	});
	return result.status === 0;
}

/**
 * Whether any workspace still holds a PanCode some launcher opened: a pane carrying a launcher's nonce or reporting
 * PanCode. herdr replaces the last workspace the moment it closes under an attached client, so the operator ending the
 * PanCode pane's shell leaves a fresh shell workspace that carries neither. The managed config unbinds herdr's own
 * workspace keys and launchers tag their workspace under the session lock, so nothing else makes one.
 */
async function holdsClaimedWorkspace(client: MuxClient): Promise<boolean> {
	for (const workspace of await client.workspaceList()) {
		const panes = await client.paneList(workspace.workspaceId);
		if (panes.some((pane) => pane.agent === PANCODE_AGENT || WORKSPACE_NONCE.test(pane.tokens[WORKSPACE_TOKEN] ?? ""))) {
			return true;
		}
	}
	return false;
}

/**
 * Stop the session's server when it holds nothing. Call under the session lock. True when no server is left.
 * `replaced` is for a launcher whose own workspace closed under it: herdr's replacement then holds the host, and a
 * host holding nothing but untagged workspaces is unreachable, since no launch ever attaches to one.
 */
async function stopServerIfEmpty(host: Host, client: MuxClient, replaced = false): Promise<boolean> {
	try {
		if (replaced ? await holdsClaimedWorkspace(client) : (await client.workspaceList()).length > 0) return false;
	} catch {
		return (await pingOnce(host)) === null;
	}
	return stopServerAndClean(host, client);
}

/** Pane ids start over with each server, so with no server running, or one just started, every marker is stale. */
function sweepExitMarkers(host: Host): void {
	const exitStem = basename(exitMarkerStem(host.socketPath));
	const pidStem = basename(workspacePidStem(host.socketPath));
	try {
		for (const name of readdirSync(dirname(host.socketPath))) {
			if (name.startsWith(exitStem) || name.startsWith(pidStem))
				rmSync(join(dirname(host.socketPath), name), { force: true });
		}
	} catch {
		// A marker left behind is cleared by the next PanCode in that pane.
	}
}

/** Ask a still-running PanCode inside `paneId` to stop its running command and exit before the host kills the pane. */
async function stopHostedPancode(host: Host, paneId: string): Promise<void> {
	const hosted = readWorkspacePid(host.socketPath, paneId);
	if (hosted === null) return;
	const identity = { host: hostname(), pid: hosted.pid, birthToken: hosted.birthToken };
	const marker = exitMarkerPath(host.socketPath, paneId);
	// The pane can exit and its pid be reused between reading the pid file and signalling, so check the marker and liveness right before SIGTERM.
	if (existsSync(marker) || processIdentityAlive(identity) !== true) return;
	try {
		process.kill(hosted.pid, "SIGTERM");
	} catch {
		return;
	}
	const deadline = performance.now() + HOSTED_PANCODE_STOP_TIMEOUT_MS;
	while (performance.now() < deadline) {
		if (existsSync(marker) || processIdentityAlive(identity) !== true) return;
		await sleep(PROCESS_POLL_MS);
	}
}

async function stopServerAndClean(host: Host, client: MuxClient): Promise<boolean> {
	if (!(await stopServer(host, client))) return false;
	sweepExitMarkers(host);
	cleanupHostFiles(host);
	return true;
}

function cleanupHostFiles(host: Host): void {
	// One host per project would otherwise leave one stopped host behind for
	// every directory PanCode was ever run in. It holds nothing, it is PanCode's own
	// by name, and the lock that guards this lives outside it.
	for (const dir of host.layout.disposableDirs) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of disposable host files.
		}
	}
	if (host.layout.cleanupArgs !== null) runHerdr(host, host.layout.cleanupArgs);
}

/**
 * What a launch opened, and which of it is this launch's own. Only what a
 * launch made itself is ever undone when the launch fails: a workspace it
 * reattached to and a server it found running belong to an earlier launch.
 */
interface LauncherHolder {
	pid: number;
	birthToken: string | null;
	/** What detaches this launcher's client and leaves the session running, or null when nothing does. */
	detachSignal: "SIGHUP" | "SIGUSR2" | null;
}

type Opened =
	| {
			client: MuxClient;
			pancodePane: MuxPane;
			workspaceId: string;
			createdWorkspace: boolean;
			startedServer: boolean;
			workspaceNonce: string;
			cleanupApproval?: () => void;
	  }
	/**
	 * `heldBy` is set when another live terminal shows this host's PanCode; `skipSlot` is set when a detached session
	 * occupies this slot and the launch asked not to reattach (e.g. resuming a specific session). Either tries the next slot.
	 */
	| { refused: string; heldBy?: number; skipSlot?: true }
	/** A detachable launcher holds this pane and this launch is over SSH; caller detaches it outside the lock and retries once. */
	| { detachHolder: LauncherHolder };

/** Pane ids restart with the server; the nonce identifies the workspace this launcher actually opened. */
async function stillOwnsWorkspace(
	client: MuxClient,
	opened: Exclude<Opened, { refused: string } | { detachHolder: LauncherHolder }>,
): Promise<boolean> {
	if (!(await client.workspaceList()).some((workspace) => workspace.workspaceId === opened.workspaceId)) return false;
	const panes = await client.paneList(opened.workspaceId);
	return panes.some(
		(pane) => pane.paneId === opened.pancodePane.paneId && pane.tokens[WORKSPACE_TOKEN] === opened.workspaceNonce,
	);
}

/**
 * Another live launcher whose terminal shows this pane, or null when nobody holds it (the operator detached)
 * or the pane never recorded one.
 */
function heldByLauncher(pane: MuxPane): LauncherHolder | null {
	const match = /^(\d+):([^:]*)(?::(ssh|local))?$/u.exec(pane.tokens[LAUNCHER_TOKEN] ?? "");
	if (match === null) return null;
	const pid = Number(match[1]);
	const birthToken = match[2] || null;
	const alive = processIdentityAlive({ host: hostname(), pid, birthToken });
	if (alive !== true) return null;
	const detachSignal = match[3] === "ssh" ? "SIGHUP" : match[3] === "local" ? "SIGUSR2" : null;
	return { pid, birthToken, detachSignal };
}

/** Whether a local launcher listens for SIGUSR2 to hand its session to an SSH launch. Windows has no such signal. */
function localTakeoverSupported(ssh: boolean): boolean {
	return !ssh && process.platform !== "win32";
}

/** Tag the workspace once and record this launcher as the terminal that shows it. */
async function tagWorkspace(client: MuxClient, pane: MuxPane, ssh = false): Promise<string> {
	const existing = pane.tokens[WORKSPACE_TOKEN];
	const nonce = existing !== undefined && WORKSPACE_NONCE.test(existing) ? existing : randomUUID();
	const mode = ssh ? ":ssh" : localTakeoverSupported(ssh) ? ":local" : "";
	const launcher = `${process.pid}:${processBirthToken() ?? ""}${mode}`;
	await client.paneReportMetadata({
		paneId: pane.paneId,
		source: WORKSPACE_METADATA_SOURCE,
		tokens: { [WORKSPACE_TOKEN]: nonce, [LAUNCHER_TOKEN]: launcher },
	});
	return nonce;
}

/** Undo this launch's own resources and nothing else. Call under the session lock. */
async function undoLaunch(
	host: Host,
	client: MuxClient,
	own: { workspaceId: string | null; startedServer: boolean },
): Promise<void> {
	if (own.workspaceId !== null) await client.workspaceClose(own.workspaceId).catch(() => undefined);
	if (own.startedServer) await stopServerIfEmpty(host, client);
}

/** Build the workspace creation inputs once we know a fresh PanCode pane is being opened. */
async function prepareWorkspaceCreation(host: Host): Promise<{
	approval: { token: string; cleanup: () => void } | null;
	launch: { env: Record<string, string>; line: string | null };
	createParams: { cwd: string; label: string; focus: true; env?: Readonly<Record<string, string>> };
}> {
	const terminalEnv = host.options.prepareTerminalEnv ? await host.options.prepareTerminalEnv() : null;
	if (terminalEnv !== null) Object.assign(host.hostEnv, terminalEnv.outerEnv);
	// The one-shot broad-workspace approval is issued only once we know a fresh PanCode pane is being created, bound to
	// this exact private host socket so it is never created on reattach or early refusal, and after the last step that
	// can throw before the caller holds it to clean up.
	const approvedCwd =
		host.options.approvedWorkspace !== undefined && realpathSync(host.cwd) === host.options.approvedWorkspace
			? host.options.approvedWorkspace
			: null;
	const clearEnv = [
		...TERMINAL_HANDOVER_VARS,
		LAUNCHER_WINDOW_ENV,
		LAUNCHER_NOTICE_ENV,
		...(approvedCwd !== null ? [APPROVED_WORKSPACE_ENV] : []),
	];
	const launch = host.platform.paneLaunch(host.options.pancodeArgv, { clearEnv });
	const approval =
		approvedCwd === null ? null : issueApprovedWorkspaceToken(approvedCwd, { socketPath: host.socketPath });
	const paneEnv = {
		[PANCODE_PRIVATE_HOST_ENV]: "1",
		...host.options.pancodeEnv,
		...(terminalEnv !== null ? terminalEnv.paneEnv : {}),
		...(approval !== null ? { [APPROVED_WORKSPACE_ENV]: approval.token } : {}),
		...launch.env,
	};
	return {
		approval,
		launch,
		createParams: {
			cwd: host.cwd,
			label: workspaceLabel(host.cwd),
			focus: true,
			...(Object.keys(paneEnv).length > 0 ? { env: paneEnv } : {}),
		},
	};
}

/** Tag a freshly created workspace and start PanCode in it when the pane does not start it itself. */
async function finishCreatedWorkspace(
	host: Host,
	client: MuxClient,
	created: { workspace: MuxWorkspace; rootPane: MuxPane },
	startedServer: boolean,
	createdAt: number,
	launch: { env: Record<string, string>; line: string | null },
	approval: { token: string; cleanup: () => void } | null,
): Promise<Opened> {
	const pancodePane = created.rootPane;
	const createdWorkspaceId = created.workspace.workspaceId;
	// On a server that was already running, only a marker older than the pane can be a leftover from an earlier
	// lifecycle: a newer one is this pane's own PanCode, already gone.
	if (!startedServer) removeMarkerOlderThan(exitMarkerPath(host.socketPath, pancodePane.paneId), createdAt);
	try {
		// Tag before starting PanCode: another launcher must see the pending child even before its first self-report.
		// Each request has its own connection, so the rename rides the same server tick; its failure is ignored.
		const [workspaceNonce] = await Promise.all([
			tagWorkspace(client, pancodePane, host.options.ssh),
			client.tabRename(pancodePane.tabId, "pancode").catch(() => undefined),
		]);
		// `pane run` is herdr's own "type this and press enter", so the launcher
		// inherits whatever shell-readiness handling the installed release has.
		// A null line means the pane's first process starts PanCode from its environment.
		if (launch.line !== null && !runHerdr(host, ["pane", "run", pancodePane.paneId, launch.line])) {
			approval?.cleanup();
			await undoLaunch(host, client, { workspaceId: createdWorkspaceId, startedServer });
			await client.close();
			return { refused: "the pane host refused to start PanCode in the new workspace" };
		}
		return {
			client,
			pancodePane,
			workspaceId: createdWorkspaceId,
			createdWorkspace: true,
			startedServer,
			workspaceNonce,
			...(approval !== null ? { cleanupApproval: approval.cleanup } : {}),
		};
	} catch (error) {
		approval?.cleanup();
		await undoLaunch(host, client, { workspaceId: createdWorkspaceId, startedServer });
		await client.close();
		return { refused: workspaceOpenFailureReason(error) };
	}
}

/** Server, workspace and PanCode, as one step under the session lock. */
async function openWorkspace(host: Host): Promise<Opened> {
	const serverState = await ensureRunningServer(host);
	if (serverState.kind === "refused") return { refused: serverState.refused };

	if (serverState.kind === "running") {
		const client = serverState.client;
		let approval: { token: string; cleanup: () => void } | null = null;
		try {
			const running =
				serverState.panes !== null
					? findRunningPancodeInPanes(host, serverState.panes)
					: await findRunningPancode(host, client);
			if (running) {
				if (host.options.reattach === false) {
					await client.close();
					return {
						refused: "this folder's pane host already holds another PanCode session; starting this session in its own panes",
						skipSlot: true,
					};
				}
				// Another terminal still shows that PanCode. Joining it would share one
				// conversation and steering queue between two terminals (#420).
				const holder = heldByLauncher(running);
				if (holder !== null) {
					await client.close();
					// Only an SSH launch takes a session over, from an SSH holder (SIGHUP) or a local terminal (SIGUSR2), so a
					// session started at the machine can continue from another one. A local launch never takes a session and
					// keeps multi-slot separation (#420). Windows has neither signal, so there a held session is never taken.
					if (holder.detachSignal !== null && host.options.ssh && process.platform !== "win32") {
						return { detachHolder: holder };
					}
					return {
						refused: `this folder's pane host is in use by another terminal, pid ${holder.pid}, so this terminal starts its own session`,
						heldBy: holder.pid,
					};
				}
				await ensureConfigLoaded(host, client);
				// Focus only a workspace whose tag was accepted.
				const workspaceNonce = await tagWorkspace(client, running, host.options.ssh);
				await client.workspaceFocus(running.workspaceId);
				return {
					client,
					pancodePane: running,
					workspaceId: running.workspaceId,
					createdWorkspace: false,
					startedServer: false,
					workspaceNonce,
				};
			}
			await ensureConfigLoaded(host, client);
			const prepared = await prepareWorkspaceCreation(host);
			approval = prepared.approval;
			const createdAt = Date.now();
			const created = await client.workspaceCreate(prepared.createParams);
			return await finishCreatedWorkspace(host, client, created, false, createdAt, prepared.launch, approval);
		} catch (error) {
			approval?.cleanup();
			await client.close();
			return { refused: workspaceOpenFailureReason(error) };
		}
	}

	// Cold server: prepare creation inputs (awaiting any in-flight outer terminal probe first so the server inherits
	// `PANCODE_OUTER_TERMINAL`), then spawn the server and send `workspace.create` as tick 0.
	let approval: { token: string; cleanup: () => void } | null = null;
	try {
		const prepared = await prepareWorkspaceCreation(host);
		approval = prepared.approval;
		const createdAt = Date.now();
		const started = await startServerAndCreateWorkspace(host, prepared.createParams);
		if ("refused" in started) {
			approval?.cleanup();
			return started;
		}
		return await finishCreatedWorkspace(
			host,
			started.client,
			started.created,
			true,
			createdAt,
			prepared.launch,
			approval,
		);
	} catch (error) {
		approval?.cleanup();
		return { refused: workspaceOpenFailureReason(error) };
	}
}

/** Path-free likely cause when the pane host fails while opening or starting a workspace. */
function workspaceOpenFailureReason(error: unknown): string {
	if (error instanceof MuxError) {
		if (error.kind === "timeout") return "the pane host timed out while opening the workspace";
		if (error.kind === "transport") return "the pane host exited or closed its connection while opening the workspace";
		return "the pane host rejected the new workspace";
	}
	return launchFailureReason(
		error,
		"the pane host could not open the workspace (check directory permissions or free space)",
	);
}

/** Path-free cause and remedy for a workspace preparation or lock failure. */
function launchFailureReason(error: unknown, fallback: string): string {
	if (error instanceof PaneHostRuntimeDirError) return error.message;
	if (error instanceof StateFileLockTimeoutError) {
		return "workspace session lock timed out; another PanCode launch may be starting, retry or run `pancode doctor`";
	}
	const code = (error as NodeJS.ErrnoException | null)?.code;
	if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
		return "workspace state directory is not writable; check permissions or run `pancode doctor`";
	}
	if (code === "ENOSPC" || code === "EDQUOT") {
		return "disk is full; free space and retry";
	}
	if (code === "ENOENT" || code === "ENOTDIR") {
		return "workspace or state directory is missing or not a directory; check the folders and retry";
	}
	return fallback;
}

/** Signal the launcher holding the session to detach, outside the session lock, and wait for it to exit. */
async function detachHolder(holder: LauncherHolder): Promise<boolean> {
	const identity = { host: hostname(), pid: holder.pid, birthToken: holder.birthToken };
	// Re-verify identity after releasing the lock so a recycled PID is never signalled.
	if (processIdentityAlive(identity) !== true) return true;
	if (holder.detachSignal === null) return false;
	try {
		process.kill(holder.pid, holder.detachSignal);
	} catch {
		return processIdentityAlive(identity) !== true;
	}
	const deadline = performance.now() + LAUNCHER_DETACH_TIMEOUT_MS;
	while (performance.now() < deadline) {
		if (processIdentityAlive(identity) !== true) return true;
		await sleep(PROCESS_POLL_MS);
	}
	return processIdentityAlive(identity) !== true;
}

/**
 * A local launcher's SIGUSR2 listener. It is set up before any pane records this launcher as `:local`, so a takeover
 * that arrives before herdr's client starts is kept for it rather than ending the process by default.
 */
interface TakeoverListener {
	onRequest(handler: () => void): void;
	dispose(): void;
}

function listenForTakeover(): TakeoverListener {
	let requested = false;
	let handler: (() => void) | null = null;
	const listener = (): void => {
		requested = true;
		handler?.();
	};
	process.on("SIGUSR2", listener);
	return {
		onRequest(next) {
			handler = next;
			if (requested) next();
		},
		dispose() {
			process.off("SIGUSR2", listener);
		},
	};
}

export async function launchWorkspace(options: WorkspaceLaunchOptions): Promise<WorkspaceLaunchResult> {
	const takeover = localTakeoverSupported(options.ssh === true) ? listenForTakeover() : null;
	try {
		return await launchWorkspaceSlots(options, takeover);
	} finally {
		takeover?.dispose();
	}
}

async function launchWorkspaceSlots(
	options: WorkspaceLaunchOptions,
	takeover: TakeoverListener | null,
): Promise<WorkspaceLaunchResult> {
	const platform = options.platform ?? muxHostPlatform();
	let refusal = "could not prepare the workspace; run `pancode doctor` to diagnose";
	// Take the first slot no live terminal shows; each slot's lock is taken alone, never nested.
	for (let slot = 0; slot < WORKSPACE_HOST_SLOTS; slot += 1) {
		let identity: { session: string; cwd: string };
		let lockTarget: string;
		try {
			identity = workspaceSessionFor(options.cwd, slot);
			lockTarget = workspaceLockTarget(identity.session);
		} catch (error) {
			return {
				status: "fallback",
				reason: launchFailureReason(error, "could not prepare the workspace; check directory permissions and retry"),
			};
		}

		const tryOpen = async (): Promise<{ host: Host | null; opened: Opened } | WorkspaceLaunchResult> => {
			let resolvedHost: Host | null = null;
			try {
				const opened = await withStateFileLock(lockTarget, async (): Promise<Opened> => {
					try {
						resolvedHost = resolveHost(options, identity, platform);
					} catch (error) {
						return {
							refused: launchFailureReason(error, "could not prepare the workspace; run `pancode doctor` to diagnose"),
						};
					}
					return openWorkspace(resolvedHost);
				});
				return { host: resolvedHost, opened };
			} catch (error) {
				return {
					status: "fallback",
					reason: launchFailureReason(error, "could not open the workspace; run `pancode doctor` to diagnose"),
				};
			}
		};

		let attempt = await tryOpen();
		if ("status" in attempt) return attempt;
		if ("detachHolder" in attempt.opened) {
			const holder = attempt.opened.detachHolder;
			if (await detachHolder(holder)) attempt = await tryOpen();
			if ("status" in attempt) return attempt;
			if ("detachHolder" in attempt.opened) {
				const { pid, detachSignal } = attempt.opened.detachHolder;
				return {
					status: "refused",
					reason:
						detachSignal === "SIGUSR2"
							? `this folder's PanCode session is still shown in a local terminal, pid ${pid}, which did not detach; run \`kill -USR2 ${pid}\` to detach it before rejoining`
							: `this folder's PanCode session is still held by SSH client pid ${pid} and did not detach; run \`kill -HUP ${pid}\` to detach it before rejoining`,
				};
			}
		}
		const { host, opened } = attempt;
		if ("refused" in opened) {
			if (opened.heldBy === undefined && opened.skipSlot !== true) return { status: "fallback", reason: opened.refused };
			refusal = opened.refused;
			continue;
		}
		if (host === null) return { status: "fallback", reason: refusal };
		try {
			// A reattach never awaited the outer terminal probe; it must give the terminal back before anything is written.
			if (!opened.createdWorkspace && options.prepareTerminalEnv !== undefined) {
				const terminalEnv = await options.prepareTerminalEnv().catch(() => null);
				if (terminalEnv !== null) Object.assign(host.hostEnv, terminalEnv.outerEnv);
			}
			if (slot > 0) {
				options.notice?.(
					options.reattach === false
						? "this folder already has a running PanCode session; this one has its own panes"
						: "this folder already has a PanCode in another terminal; this one has its own panes",
				);
			}
			return await attachWorkspace(host, opened, lockTarget, takeover);
		} finally {
			opened.cleanupApproval?.();
		}
	}
	return { status: "fallback", reason: refusal };
}

/**
 * Clear persisted client-shell chrome preferences inside PanCode's own private disposable POSIX state root before
 * attach. Every field in herdr's client-shell preferences belongs to its sidebar, and a saved `sidebar_collapsed:
 * false` from an earlier build would override `sidebar_start_collapsed = true` on reattach.
 */
function clearPrivateHostChromePreferences(host: Host): void {
	const stateHome = host.layout.hostEnv.XDG_STATE_HOME;
	if (typeof stateHome !== "string" || stateHome.length === 0) return;
	let realStateHome: string;
	try {
		const stateInfo = lstatSync(stateHome);
		if (stateInfo.isSymbolicLink() || !stateInfo.isDirectory()) return;
		realStateHome = realpathSync(stateHome);
	} catch {
		return;
	}
	const insideDisposable = host.layout.disposableDirs.some((dir) => {
		try {
			const rel = relative(realpathSync(dir), realStateHome);
			return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
		} catch {
			return false;
		}
	});
	if (!insideDisposable) return;
	const herdrDir = join(realStateHome, "herdr");
	const clientShellDir = join(herdrDir, "client-shell");
	try {
		const herdrInfo = lstatSync(herdrDir);
		if (herdrInfo.isSymbolicLink() || !herdrInfo.isDirectory()) return;
		const targetInfo = lstatSync(clientShellDir);
		if (targetInfo.isSymbolicLink() || !targetInfo.isDirectory()) return;
		rmSync(clientShellDir, { recursive: true, force: true });
	} catch {
		// Missing directory is the normal case; best-effort cleanup of stale private host sidebar preferences.
	}
}

/** Hand the terminal to herdr's client, wait for the operator to leave, and clean up. */
async function attachWorkspace(
	host: Host,
	opened: Exclude<Opened, { refused: string } | { detachHolder: LauncherHolder }>,
	lockTarget: string,
	takeover: TakeoverListener | null,
): Promise<WorkspaceLaunchResult> {
	const options = host.options;
	const { client, pancodePane, workspaceId } = opened;
	const marker = exitMarkerPath(host.socketPath, pancodePane.paneId);

	clearPrivateHostChromePreferences(host);
	// From here the terminal belongs to herdr's client until it exits.
	const attach = spawn(options.herdrPath, [...host.layout.herdrArgs], {
		cwd: host.cwd,
		env: host.hostEnv,
		stdio: "inherit",
		windowsHide: true,
	});

	// Two reasons to hang up for the operator: this pane's PanCode quit, or another
	// launcher on the same workspace saw that first and has closed it.
	let pancodeQuit = false;
	let workspaceGone = false;
	let ticks = 0;
	let asking = false;
	let signalExitCode: number | null = null;
	const poll = setInterval(() => {
		if (existsSync(marker)) {
			pancodeQuit = true;
			clearInterval(poll);
			host.platform.detach(attach);
			return;
		}
		ticks += 1;
		if (ticks % WORKSPACE_CHECK_EVERY !== 0 || asking) return;
		asking = true;
		stillOwnsWorkspace(client, opened).then(
			(owned) => {
				asking = false;
				if (owned) return;
				workspaceGone = true;
				clearInterval(poll);
				host.platform.detach(attach);
			},
			() => {
				// An unanswered question is not an answer; ask again next time.
				asking = false;
			},
		);
	}, EXIT_POLL_MS);

	// The client owns the terminal, so Ctrl+C belongs to the pane it is typed in.
	const ignore = (): void => undefined;
	let termination: Promise<void> | null = null;
	// Over SSH, SIGHUP (dropped link) detaches the client so the hosted PanCode keeps running for rejoin.
	// On a local terminal, SIGHUP ends the workspace as SIGTERM does so closing a window does not leave an unattended session.
	const detachOnHangup = (): void => {
		signalExitCode = 129;
		clearInterval(poll);
		host.platform.detach(attach);
	};
	const terminate = (signal: NodeJS.Signals): void => {
		const code = signal === "SIGHUP" ? 129 : 143;
		signalExitCode = code;
		clearInterval(poll);
		termination ??= (async () => {
			// A reattached launcher owns its client, not the earlier launch's workspace.
			if (opened.createdWorkspace) {
				try {
					if (await stillOwnsWorkspace(client, opened)) {
						pancodeQuit = true;
						await stopHostedPancode(host, pancodePane.paneId);
						if (!existsSync(marker)) {
							markWorkspaceExit(
								{
									HERDR_ENV: "1",
									HERDR_SOCKET_PATH: host.socketPath,
									HERDR_PANE_ID: pancodePane.paneId,
								},
								code,
							);
						}
					}
				} catch {
					// Best-effort ownership check during termination.
				}
			}
			host.platform.detach(attach);
		})();
	};
	const hangupHandler = host.options.ssh ? detachOnHangup : terminate;
	// An SSH launch took this local terminal's session over: detach the client as a dropped link does, and keep the session.
	let takenOver = false;
	process.on("SIGINT", ignore);
	process.on("SIGTERM", terminate);
	process.on("SIGHUP", hangupHandler);
	takeover?.onRequest(() => {
		if (termination !== null || pancodeQuit || workspaceGone) return;
		takenOver = true;
		clearInterval(poll);
		host.platform.detach(attach);
	});
	const exit = await new Promise<{ code: number } | { spawnError: Error }>((resolve) => {
		attach.once("error", (error) => resolve({ spawnError: error }));
		attach.once("exit", (code) => resolve({ code: code ?? 0 }));
	});
	await termination;
	process.off("SIGINT", ignore);
	clearInterval(poll);
	host.platform.afterClientExit();

	if ("spawnError" in exit) {
		// The client never ran, so the terminal was never handed over and PanCode
		// boots here instead. The PanCode this launch started in a pane nobody can
		// see would otherwise run on unattended, so what this launch made is
		// undone; a workspace it reattached to is another launch's and stays.
		// Stop the hosted PanCode outside the lock so the 6 s drain grace does not block peer launches.
		if (opened.createdWorkspace) {
			try {
				if (await stillOwnsWorkspace(client, opened)) await stopHostedPancode(host, pancodePane.paneId);
			} catch {
				// Best-effort stop before undo.
			}
		}
		try {
			await withStateFileLock(lockTarget, async () => {
				if (!(await stillOwnsWorkspace(client, opened))) return;
				await undoLaunch(host, client, {
					workspaceId: opened.createdWorkspace ? workspaceId : null,
					startedServer: opened.startedServer,
				});
			});
		} catch {
			// Best-effort undo after client spawn failure.
		}
		await client.close();
		process.off("SIGTERM", terminate);
		process.off("SIGHUP", hangupHandler);
		const spawnCode = (exit.spawnError as NodeJS.ErrnoException).code;
		const reason =
			spawnCode === "ENOENT" || spawnCode === "EACCES"
				? "the pane host binary could not be executed; run `pancode panes install --force`"
				: "the pane host client did not start; run `pancode doctor` to diagnose";
		return { status: "fallback", reason };
	}
	const exitCode = signalExitCode ?? exit.code;

	// Read before the workspace and its marker are cleaned up below.
	const markedExit = pancodeQuit ? readWorkspaceExitResult(marker) : null;
	const exitSummary = markedExit?.summary ?? null;
	let workspaceLeftRunning = true;
	try {
		workspaceLeftRunning = await withStateFileLock(lockTarget, async () => {
			// A co-attached launcher may already have removed our workspace and a new server may reuse its ids.
			// Gone because the operator ended the PanCode pane's shell, it left herdr's replacement behind, which would
			// keep the server and a shell running for nobody.
			if (!(await stillOwnsWorkspace(client, opened))) return !(await stopServerIfEmpty(host, client, true));
			if (pancodeQuit) {
				// Closing the last workspace under any attached client creates a
				// replacement. Stop the host instead: delayed co-attached clients
				// cannot race this into an unowned replacement shell.
				const workspaces = await client.workspaceList();
				if (workspaces.length === 1 && workspaces[0]?.workspaceId === workspaceId) {
					return !(await stopServerAndClean(host, client));
				}
				// Another workspace keeps this host alive; close only the one whose
				// nonce we verified, leaving every unrelated workspace untouched.
				try {
					await client.workspaceClose(workspaceId);
					rmSync(marker, { force: true });
				} catch {
					// Best-effort workspace cleanup.
				}
			}
			return !(await stopServerIfEmpty(host, client));
		});
	} catch {
		// Best-effort session cleanup.
	}
	await client.close();
	process.off("SIGTERM", terminate);
	process.off("SIGHUP", hangupHandler);
	// A hangup the launcher sent is the clean way out, not a failure to report.
	return {
		status: "closed",
		exitCode: takenOver ? 0 : (signalExitCode ?? markedExit?.exitCode ?? (pancodeQuit || workspaceGone ? 0 : exitCode)),
		workspaceLeftRunning,
		exitSummary,
		...(markedExit?.failure !== undefined ? { failure: markedExit.failure } : {}),
		...(takenOver ? { takenOver: true as const } : {}),
	};
}
