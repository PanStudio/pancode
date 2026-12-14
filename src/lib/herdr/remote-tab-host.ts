// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Host-owned persistent remote-tab session lifetime backed by native Linux `herdr`.
 *
 * Each remote tab pane owns a private named herdr session (`pc-<ref>`) whose
 * `default_shell` is a host-generated launcher script invoking PanCode directly
 * (never an interactive shell, never remote-supplied commands or environment).
 * An exclusive host input lease (`lease.json` under `withStateFileLock`) enforces
 * one active viewer at a time, refuses simultaneous live attaches without stealing
 * live leases, and fences stale or dead viewers by monotonic sequence before
 * permitting reattach.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import * as net from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { runningBuildId } from "../../core/build-info.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { readPancodeVersion, resolvePackageRoot } from "../../core/package-root.js";
import {
	BIRTH_TOKEN_SOURCE_AVAILABLE,
	type OwnerIdentity,
	type OwnerState,
	ownerIdentity,
	ownerIsThisProcess,
	ownerState,
	processAlive,
	processBirthToken,
	processIsZombie,
} from "../../core/process-identity.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { isSafeId } from "../../core/safe-id.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { shellQuote } from "../../core/shell-quote.js";
import { withStateFileLock, withStateFileLockSection } from "../../core/state-file-lock.js";
import { managedHerdrRef } from "../../core/terminal-host.js";
import { asRecord, errorText } from "../../core/type-guards.js";
import { pancodeStateDir, pancodeStatePath, xdgBaseDir } from "../../core/xdg.js";
import { findLiveSessionForManagedPid, gracefullyStopLiveSessionForManagedPid } from "../heartbeat/session-stop.js";

export const REMOTE_TAB_PROTOCOL_VERSION = 1 as const;
const HERDR_MANAGED_SESSION_PREFIX = "pc-";

/** Process exit codes for `pancode remote-tab attach <ref>` so the reconnect supervisor classifies drops accurately. */
export const REMOTE_TAB_EXIT_CODES = {
	ok: 0,
	failed: 1,
	usage: 2,
	unknown: 3,
	ended: 4,
	busy: 5,
	viewerDropped: 6,
} as const;

const REMOTE_TAB_REF_RE = /^[a-z0-9]{12,24}$/u;
const MAX_CWD_BYTES = 4096;
const MAX_MEMBER_ID_BYTES = 256;
const MAX_UNIX_SOCKET_BYTES = 107;
const HERDR_RPC_TIMEOUT_MS = 4_000;
const HERDR_SERVER_READY_TIMEOUT_MS = 5_000;
const HERDR_SERVER_POLL_MS = 50;
const HERDR_CLI_TIMEOUT_MS = 10_000;
const LEASE_HEARTBEAT_INTERVAL_MS = 3_000;
const DETACH_WAIT_MS = 2_000;
const END_CONFIRM_WAIT_MS = 2_000;

export type RemoteTabActivity = "idle" | "working" | "blocked" | "unknown";
export type RemoteTabLifecycleState = "attached" | "detached" | "ended" | "unknown";

interface HerdrServerIdentity {
	readonly process: OwnerIdentity;
	readonly apiSocketDev: string;
	readonly apiSocketIno: string;
}

interface RemoteTabHostMetadata {
	readonly version: typeof REMOTE_TAB_PROTOCOL_VERSION;
	readonly ref: string;
	readonly herdrSession: string;
	readonly paneId: string;
	readonly cwd: string;
	readonly memberId?: string;
	readonly ownerPid: number;
	readonly ownerBirthToken: string | null;
	readonly ownerHost?: string;
	readonly ownerEnv?: string;
	readonly ownerPidNs?: string | null;
	readonly ownerBootId?: string | null;
	readonly ownerAuthHash?: string;
	readonly creator?: OwnerIdentity;
	readonly herdrServer?: HerdrServerIdentity;
	readonly createdAt: string;
	readonly state: "creating" | "live" | "ended";
	readonly endedAt?: string;
}

interface RemoteTabLeaseRecord {
	readonly active: boolean;
	readonly clientId: string | null;
	readonly fencingSeq: number;
	readonly holder: OwnerIdentity | null;
	readonly viewerChild?: OwnerIdentity | null;
	readonly attachedAt: string | null;
	readonly heartbeatAt: number;
	readonly detachRequested?: boolean;
}

interface ActiveLeaseRecord extends RemoteTabLeaseRecord {
	readonly active: true;
	readonly clientId: string;
	readonly holder: OwnerIdentity;
	readonly attachedAt: string;
}

export interface RemoteTabHostIdentity {
	readonly protocol: typeof REMOTE_TAB_PROTOCOL_VERSION;
	readonly pancodeVersion: string;
	readonly buildId: string | null;
}

export interface RemoteTabStatusReport extends RemoteTabHostIdentity {
	readonly ref: string;
	readonly status: RemoteTabLifecycleState;
	readonly herdrSession: string | null;
	readonly paneId: string | null;
	readonly cwd: string | null;
	readonly memberId: string | null;
	readonly livePid: number | null;
	readonly viewerPid: number | null;
	readonly fencingSeq: number | null;
	readonly activity: RemoteTabActivity;
	readonly createdAt: string | null;
	readonly endedAt: string | null;
	readonly reason?: string;
}

export interface RemoteTabCreateOptions {
	readonly cwd?: string;
	readonly memberId?: string;
	/**
	 * Optional one-use same-host `PANCODE_MAIL_LAUNCH` token delivered over stdin on creation, written to a mode-0600
	 * one-shot file consumed and deleted by `launch.sh` before `exec`, and never persisted in metadata or logs.
	 */
	readonly mailLaunchToken?: string;
	readonly herdrBinary?: string;
	readonly env?: NodeJS.ProcessEnv;
	/**
	 * Fixed local PanCode launch for --persist or controlled integration probes.
	 * A remote request never supplies a launcher.
	 */
	readonly managedLaunchArgv?: readonly [string, ...string[]];
}

type RemoteTabCreateErrorCode =
	| "unsupported-platform"
	| "invalid-target"
	| "herdr-unavailable"
	| "socket-path-too-long"
	| "failed";

export type RemoteTabCreateResult =
	| ({
			readonly ok: true;
			readonly ref: string;
			readonly herdrSession: string;
			readonly paneId: string;
			readonly cwd: string;
			readonly memberId: string | null;
			readonly livePid: number;
			readonly status: "detached";
	  } & RemoteTabHostIdentity)
	| ({
			readonly ok: false;
			readonly code: RemoteTabCreateErrorCode;
			readonly error: string;
	  } & RemoteTabHostIdentity);

export interface RemoteTabAttachOptions {
	readonly herdrBinary?: string;
	readonly env?: NodeJS.ProcessEnv;
}

export interface RemoteTabAttachResult {
	readonly ok: boolean;
	readonly outcome: "detached" | "ended" | "busy" | "unknown" | "viewer-dropped" | "failed";
	readonly exitCode: number;
	readonly ref: string;
	readonly fencingSeq?: number;
	readonly holderPid?: number;
	readonly error?: string;
}

export interface RemoteTabOrphanEntry {
	readonly ref: string;
	readonly herdrSession: string;
	readonly status: RemoteTabLifecycleState;
	readonly orphan: boolean;
	readonly livePid: number | null;
	readonly viewerPid: number | null;
	readonly cwd: string | null;
	readonly activity: RemoteTabActivity;
	readonly createdAt: string | null;
}

export interface RemoteTabCleanupResult {
	readonly removedRefs: readonly string[];
	readonly stoppedSessions: readonly string[];
	readonly preservedLiveRefs: readonly string[];
}

export interface RemoteTabActionResult {
	readonly ok: boolean;
	readonly ref: string;
	readonly status: RemoteTabLifecycleState;
	readonly livePid: number | null;
	readonly error?: string;
}

export function isSafeRemoteTabRef(ref: string): boolean {
	return REMOTE_TAB_REF_RE.test(ref);
}

/**
 * Whether `env` runs inside a PanCode-managed private `pc-<ref>` herdr pane
 * backed by active host metadata under our state dir, never matching ordinary
 * terminals or user herdr panes.
 */
export function isManagedRemoteTabSession(env: NodeJS.ProcessEnv = process.env): boolean {
	const ref = managedHerdrRef(env);
	if (ref === null) return false;
	const metaState = readMetadataState(ref);
	return metaState.kind === "valid" && (metaState.meta.state === "creating" || metaState.meta.state === "live");
}

export function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
	}
	return false;
}

export function resolveManagedPancodeCliEntry(): string {
	const builtCli = join(resolvePackageRoot(), "dist", "cli", "index.js");
	return existsSync(builtCli) ? builtCli : resolve(process.argv[1] ?? builtCli);
}

function herdrSessionNameForRef(ref: string): string {
	if (!isSafeRemoteTabRef(ref)) throw new Error(`invalid remote-tab ref: ${ref}`);
	return `${HERDR_MANAGED_SESSION_PREFIX}${ref}`;
}

function hostIdentity(): RemoteTabHostIdentity {
	return {
		protocol: REMOTE_TAB_PROTOCOL_VERSION,
		pancodeVersion: readPancodeVersion(),
		buildId: runningBuildId,
	};
}

/** Public host build/protocol identity reported by the remote-tab control and lane-bridge endpoints. */
export function remoteTabHostIdentity(): RemoteTabHostIdentity {
	return hostIdentity();
}

function remoteTabsRoot(create: boolean): string {
	const root = join(create ? pancodeStateDir() : pancodeStatePath(), "remote-tabs");
	if (create) makeDirectorySync(root, 0o700);
	return root;
}

function remoteTabDir(ref: string, create: boolean): string {
	if (!isSafeRemoteTabRef(ref)) throw new Error(`invalid remote-tab ref: ${ref}`);
	const dir = join(remoteTabsRoot(create), ref);
	if (create) makeDirectorySync(dir, 0o700);
	return dir;
}

/** Private Unix domain socket path for host-local lane IPC inside the ref's mode-0700 state directory. */
export function remoteTabLaneSocketPath(ref: string): string {
	return join(remoteTabDir(ref, false), "l.sock");
}

function mailLaunchTokenPathFor(ref: string): string {
	return join(remoteTabDir(ref, false), "mail-launch.token");
}

function ownerAuthTokenPathFor(ref: string): string {
	return join(remoteTabDir(ref, false), "owner-auth.token");
}

function metaPathFor(ref: string): string {
	return join(remoteTabDir(ref, false), "meta.json");
}

function leasePathFor(ref: string): string {
	return join(remoteTabDir(ref, false), "lease.json");
}

function herdrSocketPaths(ref: string, env: NodeJS.ProcessEnv = process.env): { api: string; client: string } {
	const home = env.HOME?.trim() || homedir();
	const sessionDir = join(
		xdgBaseDir(env.XDG_CONFIG_HOME, join(home, ".config")),
		"herdr",
		"sessions",
		herdrSessionNameForRef(ref),
	);
	return { api: join(sessionDir, "herdr.sock"), client: join(sessionDir, "herdr-client.sock") };
}

/**
 * Strip outer PanTerm, herdr, and launcher markers so the private managed herdr
 * server and its hosted PanCode never inherit an outer terminal's control handles.
 */
function buildHerdrHostEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		if (key.startsWith("PANTERM_") || key.startsWith("HERDR_") || key === "PANCODE_LAUNCHER_WINDOW") continue;
		env[key] = value;
	}
	return Object.assign(env, extra);
}

function validateCreateTarget(
	cwd: string | undefined,
	memberId: string | undefined,
	env: NodeJS.ProcessEnv,
): { ok: true; cwd: string; memberId?: string } | { ok: false; error: string } {
	if (memberId !== undefined) {
		if (Buffer.byteLength(memberId, "utf8") > MAX_MEMBER_ID_BYTES || hasControlChars(memberId) || !isSafeId(memberId)) {
			return { ok: false, error: `invalid session member id '${memberId}'` };
		}
	}
	const rawCwd = cwd ?? (env.HOME?.trim() || homedir());
	if (rawCwd.length === 0 || Buffer.byteLength(rawCwd, "utf8") > MAX_CWD_BYTES || hasControlChars(rawCwd)) {
		return { ok: false, error: "working directory must be a non-empty path without control characters" };
	}
	if (!rawCwd.startsWith("/")) {
		return { ok: false, error: `working directory must be an absolute path: ${rawCwd}` };
	}
	try {
		const real = realpathSync(rawCwd);
		if (!statSync(real).isDirectory()) return { ok: false, error: `working directory is not a directory: ${rawCwd}` };
		return { ok: true, cwd: real, ...(memberId !== undefined ? { memberId } : {}) };
	} catch (error) {
		return {
			ok: false,
			error: `working directory is not accessible: ${errorText(error)}`,
		};
	}
}

type HerdrRpcReply =
	| { readonly ok: true; readonly result: Record<string, unknown> }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

function herdrSocketRpc(
	socketPath: string,
	method: string,
	params: Record<string, unknown> = {},
	timeoutMs = HERDR_RPC_TIMEOUT_MS,
): Promise<HerdrRpcReply> {
	return new Promise<HerdrRpcReply>((resolveReply) => {
		const id = `pcrt-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
		const socket = net.connect({ path: socketPath });
		let buffer = "";
		let settled = false;
		const finish = (reply: HerdrRpcReply): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolveReply(reply);
		};
		const fail = (code: string, message: string): void => finish({ ok: false, error: { code, message } });
		const timer = setTimeout(() => fail("timeout", `herdr ${method} timed out`), timeoutMs);
		timer.unref?.();
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
		socket.on("error", (error: NodeJS.ErrnoException) => {
			fail(
				error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "server_not_running" : "socket_error",
				error.message,
			);
		});
		socket.on("close", () => fail("closed", `herdr ${method} closed before reply`));
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (line.length === 0) continue;
				let parsed: Record<string, unknown> | null = null;
				try {
					parsed = asRecord(JSON.parse(line));
				} catch {
					// Ignore non-JSON preamble if any.
				}
				const err = asRecord(parsed?.error);
				if (parsed === null || (parsed.id !== id && !(parsed.id === "" && err !== null))) continue;
				if (err !== null) {
					fail(
						typeof err.code === "string" ? err.code : "failed",
						typeof err.message === "string" ? err.message : "herdr request failed",
					);
					return;
				}
				finish({ ok: true, result: asRecord(parsed.result) ?? {} });
				return;
			}
		});
	});
}

type JsonRecordReadResult =
	| { readonly kind: "missing" }
	| { readonly kind: "ok"; readonly raw: Record<string, unknown> }
	| { readonly kind: "malformed"; readonly error: string };

function readJsonRecordFile(path: string, nullError: string): JsonRecordReadResult {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
		return { kind: "malformed", error: errorText(error) };
	}
	let raw: Record<string, unknown> | null;
	try {
		raw = asRecord(JSON.parse(text));
	} catch (error) {
		return { kind: "malformed", error: errorText(error) };
	}
	return raw === null ? { kind: "malformed", error: nullError } : { kind: "ok", raw };
}

type MetadataReadResult =
	| { readonly kind: "missing" }
	| { readonly kind: "valid"; readonly meta: RemoteTabHostMetadata }
	| { readonly kind: "malformed"; readonly error: string };

function readMetadataState(ref: string): MetadataReadResult {
	const parsed = readJsonRecordFile(metaPathFor(ref), "invalid remote-tab metadata schema");
	if (parsed.kind !== "ok") return parsed;
	const { raw } = parsed;
	const expectedSession = herdrSessionNameForRef(ref);
	if (
		raw.version !== REMOTE_TAB_PROTOCOL_VERSION ||
		raw.ref !== ref ||
		raw.herdrSession !== expectedSession ||
		typeof raw.paneId !== "string" ||
		typeof raw.cwd !== "string" ||
		typeof raw.ownerPid !== "number" ||
		!Number.isInteger(raw.ownerPid) ||
		raw.ownerPid < 0 ||
		typeof raw.createdAt !== "string" ||
		(raw.state !== "creating" && raw.state !== "live" && raw.state !== "ended")
	) {
		return { kind: "malformed", error: "invalid remote-tab metadata schema" };
	}
	const creator = raw.creator !== undefined ? parseOwnerRecord(raw.creator) : null;
	const herdrServer = raw.herdrServer !== undefined ? parseHerdrServerIdentity(raw.herdrServer) : null;
	if (raw.herdrServer !== undefined && herdrServer === null) {
		return { kind: "malformed", error: "invalid herdrServer identity" };
	}
	return {
		kind: "valid",
		meta: {
			version: REMOTE_TAB_PROTOCOL_VERSION,
			ref: raw.ref,
			herdrSession: raw.herdrSession,
			paneId: raw.paneId,
			cwd: raw.cwd,
			...(typeof raw.memberId === "string" ? { memberId: raw.memberId } : {}),
			ownerPid: raw.ownerPid,
			ownerBirthToken: typeof raw.ownerBirthToken === "string" ? raw.ownerBirthToken : null,
			...(typeof raw.ownerHost === "string" ? { ownerHost: raw.ownerHost } : {}),
			...(typeof raw.ownerEnv === "string" ? { ownerEnv: raw.ownerEnv } : {}),
			...(typeof raw.ownerPidNs === "string" || raw.ownerPidNs === null ? { ownerPidNs: raw.ownerPidNs } : {}),
			...(typeof raw.ownerBootId === "string" || raw.ownerBootId === null ? { ownerBootId: raw.ownerBootId } : {}),
			...(typeof raw.ownerAuthHash === "string" && /^[0-9a-f]{64}$/u.test(raw.ownerAuthHash)
				? { ownerAuthHash: raw.ownerAuthHash }
				: {}),
			...(creator !== null ? { creator } : {}),
			...(herdrServer !== null ? { herdrServer } : {}),
			createdAt: raw.createdAt,
			state: raw.state,
			...(typeof raw.endedAt === "string" ? { endedAt: raw.endedAt } : {}),
		},
	};
}

function writeMetadata(meta: RemoteTabHostMetadata): void {
	remoteTabDir(meta.ref, true);
	safeResourceWrite(metaPathFor(meta.ref), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600, durable: true });
}

function parseOwnerRecord(value: unknown): OwnerIdentity | null {
	const rec = asRecord(value);
	if (rec === null || typeof rec.host !== "string" || typeof rec.pid !== "number") return null;
	return {
		host: rec.host,
		...(typeof rec.env === "string" ? { env: rec.env } : {}),
		pid: rec.pid,
		birthToken: typeof rec.birthToken === "string" ? rec.birthToken : null,
		pidNs: typeof rec.pidNs === "string" ? rec.pidNs : null,
		bootId: typeof rec.bootId === "string" ? rec.bootId : null,
	};
}

function parseHerdrServerIdentity(value: unknown): HerdrServerIdentity | null {
	const rec = asRecord(value);
	if (rec === null) return null;
	const proc = parseOwnerRecord(rec.process);
	if (
		proc === null ||
		!Number.isInteger(proc.pid) ||
		proc.pid <= 0 ||
		typeof rec.apiSocketDev !== "string" ||
		!/^\d+$/u.test(rec.apiSocketDev) ||
		typeof rec.apiSocketIno !== "string" ||
		!/^\d+$/u.test(rec.apiSocketIno)
	) {
		return null;
	}
	return { process: proc, apiSocketDev: rec.apiSocketDev, apiSocketIno: rec.apiSocketIno };
}

function readSocketIdentity(socketPath: string): { readonly dev: string; readonly ino: string } | null {
	try {
		const st = lstatSync(socketPath, { bigint: true });
		if (!st.isSocket()) return null;
		return { dev: st.dev.toString(), ino: st.ino.toString() };
	} catch {
		return null;
	}
}

/** True only when this host has a real kernel birth-token source and `token` is a non-synthetic token. */
function hasVerifiedBirthToken(token: string | null): token is string {
	return BIRTH_TOKEN_SOURCE_AVAILABLE && token !== null && !token.startsWith("pid-");
}

function captureSpawnedHerdrServerIdentity(serverPid: number | undefined): HerdrServerIdentity | undefined {
	if (serverPid === undefined || !Number.isInteger(serverPid) || serverPid <= 0) return undefined;
	const birthToken = processBirthToken(serverPid);
	if (!hasVerifiedBirthToken(birthToken)) return undefined;
	const proc: OwnerIdentity = { ...ownerIdentity(), pid: serverPid, birthToken };
	if (liveOwnerState(proc) !== "alive") return undefined;
	return { process: proc, apiSocketDev: "0", apiSocketIno: "0" };
}

function captureHerdrServerIdentity(
	serverPid: number | undefined,
	apiSocketPath: string,
): HerdrServerIdentity | undefined {
	if (serverPid === undefined || !Number.isInteger(serverPid) || serverPid <= 0) return undefined;
	const birthToken = processBirthToken(serverPid);
	if (!hasVerifiedBirthToken(birthToken)) return undefined;
	const proc: OwnerIdentity = { ...ownerIdentity(), pid: serverPid, birthToken };
	if (liveOwnerState(proc) !== "alive") return undefined;
	const socketId = readSocketIdentity(apiSocketPath);
	if (socketId === null) return undefined;
	return { process: proc, apiSocketDev: socketId.dev, apiSocketIno: socketId.ino };
}

function verifyManagedHerdrServerIdentity(meta: RemoteTabHostMetadata, env: NodeJS.ProcessEnv): string | null {
	const expected = meta.herdrServer;
	if (expected === undefined) return "managed herdr server identity is unavailable";
	if (!hasVerifiedBirthToken(expected.process.birthToken)) {
		return "managed herdr server birth token is unavailable";
	}
	const serverState = liveOwnerState(expected.process);
	if (serverState !== "alive") {
		return serverState === "gone"
			? "managed herdr server is no longer the original instance"
			: "managed herdr server identity could not be verified";
	}
	const currentSocket = readSocketIdentity(herdrSocketPaths(meta.ref, env).api);
	if (currentSocket === null) return "managed herdr API socket is unavailable";
	if (currentSocket.dev !== expected.apiSocketDev || currentSocket.ino !== expected.apiSocketIno) {
		return "managed herdr API socket does not match original server instance";
	}
	return null;
}

/** True when a `creating` metadata record's recorded herdr server matches the live process with a verified birth token. */
function abandonedCreationServerVerified(meta: RemoteTabHostMetadata, env: NodeJS.ProcessEnv): boolean {
	const expected = meta.herdrServer;
	if (expected === undefined || !hasVerifiedBirthToken(expected.process.birthToken)) return false;
	if (expected.apiSocketDev !== "0" || expected.apiSocketIno !== "0") {
		return verifyManagedHerdrServerIdentity(meta, env) === null;
	}
	return liveOwnerState(expected.process) === "alive";
}

function findHostPidInNamespace(
	pidNs: string,
	innerPid: number,
): { readonly visible: boolean; readonly hostPid: number | null } {
	let entries: string[];
	try {
		entries = readdirSync("/proc");
	} catch {
		return { visible: false, hostPid: null };
	}
	let visible = false;
	for (const entry of entries) {
		if (!/^\d+$/u.test(entry)) continue;
		try {
			if (readlinkSync(`/proc/${entry}/ns/pid`) !== pidNs) continue;
			const status = readFileSync(`/proc/${entry}/status`, "utf8");
			const nspid = /^NSpid:\s+(.+)$/mu.exec(status)?.[1]?.trim().split(/\s+/u);
			if (nspid === undefined) continue;
			visible = true;
			if (Number(nspid[nspid.length - 1]) === innerPid) return { visible, hostPid: Number(entry) };
		} catch {
			// Process exited or became unreadable between readdir and read.
		}
	}
	return { visible, hostPid: null };
}

function resolveLiveOwner(identity: OwnerIdentity): { readonly state: OwnerState; readonly hostPid: number | null } {
	const state = ownerState(identity);
	if (state !== "alive") return { state, hostPid: null };
	const local = ownerIdentity();
	let hostPid: number;
	if (!identity.pidNs || local.pidNs === null || identity.pidNs === local.pidNs) {
		hostPid = identity.pid;
	} else {
		const found = findHostPidInNamespace(identity.pidNs, identity.pid);
		if (found.hostPid === null) return { state: found.visible ? "gone" : "unknown", hostPid: null };
		hostPid = found.hostPid;
	}
	if (!Number.isInteger(hostPid) || hostPid <= 0 || !processAlive(hostPid) || processIsZombie(hostPid)) {
		return { state: "gone", hostPid: null };
	}
	if (identity.birthToken !== null) {
		const current = processBirthToken(hostPid);
		if (current !== identity.birthToken) {
			if (current !== null) return { state: "gone", hostPid: null };
			if (BIRTH_TOKEN_SOURCE_AVAILABLE) return { state: "unknown", hostPid: null };
		}
	}
	return { state: "alive", hostPid };
}

function resolveVerifiedSignalPid(identity: OwnerIdentity): number | null {
	if (ownerIsThisProcess(identity)) return null;
	if (!hasVerifiedBirthToken(identity.birthToken)) return null;
	const resolved = resolveLiveOwner(identity);
	if (resolved.state !== "alive" || resolved.hostPid === null || resolved.hostPid === process.pid) return null;
	return resolved.hostPid;
}

function signalVerifiedOwner(identity: OwnerIdentity, signal: "SIGTERM" | "SIGKILL"): boolean {
	const pid = resolveVerifiedSignalPid(identity);
	if (pid === null) return false;
	try {
		process.kill(pid, signal);
		return true;
	} catch {
		return false;
	}
}

async function pollUntil(
	timeoutMs: number,
	intervalMs: number,
	check: () => boolean | Promise<boolean>,
): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (await check()) return true;
		await sleep(intervalMs);
	}
	return await check();
}

function liveOwnerState(identity: OwnerIdentity): OwnerState {
	return resolveLiveOwner(identity).state;
}

function storedOwnerIdentity(meta: RemoteTabHostMetadata): OwnerIdentity {
	const local = ownerIdentity();
	const env = meta.ownerEnv ?? local.env;
	return {
		host: meta.ownerHost ?? local.host,
		...(env !== undefined ? { env } : {}),
		pid: meta.ownerPid,
		birthToken: meta.ownerBirthToken,
		pidNs: meta.ownerPidNs !== undefined ? meta.ownerPidNs : local.pidNs,
		bootId: meta.ownerBootId !== undefined ? meta.ownerBootId : local.bootId,
	};
}

type LeaseReadResult =
	| { readonly kind: "missing" }
	| { readonly kind: "valid"; readonly lease: RemoteTabLeaseRecord }
	| { readonly kind: "malformed"; readonly error: string };

function releasedLeaseRecord(fencingSeq: number): RemoteTabLeaseRecord {
	return { active: false, clientId: null, fencingSeq, holder: null, attachedAt: null, heartbeatAt: 0 };
}

function readLeaseState(ref: string): LeaseReadResult {
	const parsed = readJsonRecordFile(leasePathFor(ref), "invalid fencingSeq");
	if (parsed.kind !== "ok") return parsed;
	const { raw } = parsed;
	if (typeof raw.fencingSeq !== "number" || !Number.isInteger(raw.fencingSeq) || raw.fencingSeq < 0) {
		return { kind: "malformed", error: "invalid fencingSeq" };
	}
	if (raw.active === false) {
		return { kind: "valid", lease: releasedLeaseRecord(raw.fencingSeq) };
	}
	if (raw.active !== true) return { kind: "malformed", error: "invalid active flag" };
	const holder = parseOwnerRecord(raw.holder);
	if (
		holder === null ||
		typeof raw.clientId !== "string" ||
		raw.clientId.length === 0 ||
		typeof raw.attachedAt !== "string" ||
		typeof raw.heartbeatAt !== "number" ||
		!Number.isFinite(raw.heartbeatAt)
	) {
		return { kind: "malformed", error: "incomplete active lease record" };
	}
	const viewerChild =
		raw.viewerChild === undefined || raw.viewerChild === null ? null : parseOwnerRecord(raw.viewerChild);
	if (raw.viewerChild !== undefined && raw.viewerChild !== null && viewerChild === null) {
		return { kind: "malformed", error: "invalid viewerChild record" };
	}
	return {
		kind: "valid",
		lease: {
			active: true,
			clientId: raw.clientId,
			fencingSeq: raw.fencingSeq,
			holder,
			...(viewerChild !== null ? { viewerChild } : {}),
			attachedAt: raw.attachedAt,
			heartbeatAt: raw.heartbeatAt,
			...(raw.detachRequested === true ? { detachRequested: true } : {}),
		},
	};
}

function evaluateLeaseState(lease: RemoteTabLeaseRecord): "released" | "live" | "dead" | "unknown" {
	if (!lease.active || lease.holder === null) return "released";
	const holderState = liveOwnerState(lease.holder);
	if (holderState === "alive") return "live";
	if (holderState === "gone") return "dead";
	return "unknown";
}

function writeLeaseRecord(leasePath: string, lease: RemoteTabLeaseRecord): void {
	safeResourceWrite(leasePath, `${JSON.stringify(lease, null, 2)}\n`, { mode: 0o600, durable: false });
}

function writeLeaseReleased(leasePath: string, fencingSeq: number): void {
	writeLeaseRecord(leasePath, releasedLeaseRecord(fencingSeq));
}

function removeQuietly(path: string, recursive = false): void {
	try {
		rmSync(path, { recursive, force: true });
	} catch {
		// Best-effort cleanup of transient lease/runtime files or partial creation dirs.
	}
}

type LeaseAcquireResult =
	| {
			readonly acquired: true;
			readonly lease: ActiveLeaseRecord;
			readonly fencedStale: boolean;
			readonly staleViewerChild: OwnerIdentity | null;
	  }
	| { readonly acquired: false; readonly reason: "busy"; readonly holderPid: number; readonly fencingSeq: number }
	| { readonly acquired: false; readonly reason: "malformed" | "unknown-holder"; readonly error: string };

async function acquireRemoteTabLease(ref: string): Promise<LeaseAcquireResult> {
	const leasePath = leasePathFor(ref);
	return withStateFileLock(
		leasePath,
		() => {
			const existingState = readLeaseState(ref);
			if (existingState.kind === "malformed") {
				return {
					acquired: false,
					reason: "malformed",
					error: `remote tab '${ref}' lease record is malformed (${existingState.error})`,
				};
			}
			const existing = existingState.kind === "valid" ? existingState.lease : null;
			if (existing !== null) {
				const liveness = evaluateLeaseState(existing);
				if (liveness === "live" && existing.holder !== null) {
					return { acquired: false, reason: "busy", holderPid: existing.holder.pid, fencingSeq: existing.fencingSeq };
				}
				if (liveness === "unknown") {
					return {
						acquired: false,
						reason: "unknown-holder",
						error: `remote tab '${ref}' active lease holder cannot be verified`,
					};
				}
			}
			const nowMs = Date.now();
			const fencedStale = existing?.active === true;
			const staleViewerChild = fencedStale ? (existing?.viewerChild ?? null) : null;
			const lease: ActiveLeaseRecord = {
				active: true,
				clientId: randomBytes(12).toString("hex"),
				fencingSeq: (existing?.fencingSeq ?? 0) + 1,
				holder: ownerIdentity(),
				attachedAt: new Date(nowMs).toISOString(),
				heartbeatAt: nowMs,
			};
			writeLeaseRecord(leasePath, lease);
			return { acquired: true, lease, fencedStale, staleViewerChild };
		},
		{ note: `remote-tab lease ${ref}` },
	);
}

function withOwnedLeaseLock<T>(
	ref: string,
	clientId: string,
	fencingSeq: number,
	note: string,
	fallback: T,
	fn: (leasePath: string, current: RemoteTabLeaseRecord) => T,
): Promise<T> {
	const leasePath = leasePathFor(ref);
	return withStateFileLock(
		leasePath,
		() => {
			const currentState = readLeaseState(ref);
			if (currentState.kind !== "valid") return fallback;
			const current = currentState.lease;
			if (!current.active || current.clientId !== clientId || current.fencingSeq !== fencingSeq) return fallback;
			return fn(leasePath, current);
		},
		{ timeoutMs: 2_000, note },
	);
}

async function recordViewerChildOnLease(
	ref: string,
	clientId: string,
	fencingSeq: number,
	childPid: number,
): Promise<void> {
	const childIdentity: OwnerIdentity = {
		...ownerIdentity(),
		pid: childPid,
		birthToken: processBirthToken(childPid),
	};
	await withOwnedLeaseLock(ref, clientId, fencingSeq, `remote-tab viewer-child ${ref}`, undefined, (leasePath, cur) => {
		writeLeaseRecord(leasePath, { ...cur, viewerChild: childIdentity });
	}).catch(() => {
		// Best-effort recording; lease ownership still protects against concurrent attaches.
	});
}

async function fenceStaleViewerChild(staleChild: OwnerIdentity | null): Promise<void> {
	if (staleChild === null || !signalVerifiedOwner(staleChild, "SIGTERM")) return;
	await pollUntil(500, 25, () => resolveLiveOwner(staleChild).state !== "alive");
	if (signalVerifiedOwner(staleChild, "SIGKILL")) await sleep(25);
}

function refreshRemoteTabLease(ref: string, clientId: string, fencingSeq: number): Promise<boolean> {
	return withOwnedLeaseLock(ref, clientId, fencingSeq, `remote-tab heartbeat ${ref}`, false, (leasePath, cur) => {
		if (cur.detachRequested) return false;
		writeLeaseRecord(leasePath, { ...cur, heartbeatAt: Date.now() });
		return true;
	});
}

async function releaseRemoteTabLease(ref: string, clientId: string, fencingSeq: number): Promise<boolean> {
	if (!existsSync(leasePathFor(ref))) return false;
	return withOwnedLeaseLock(ref, clientId, fencingSeq, `remote-tab release ${ref}`, false, (leasePath, cur) => {
		const wasDeliberate = cur.detachRequested === true;
		writeLeaseReleased(leasePath, cur.fencingSeq);
		return wasDeliberate;
	});
}

interface StopDeleteHerdrResult {
	readonly confirmed: boolean;
	readonly stopped: boolean;
	readonly deleted: boolean;
	readonly error?: string;
}

async function stopAndDeleteManagedHerdrSession(
	ref: string,
	herdrBinary: string,
	env: NodeJS.ProcessEnv,
): Promise<StopDeleteHerdrResult> {
	const sessionName = herdrSessionNameForRef(ref);
	const cleanEnv = buildHerdrHostEnv(env);
	const fail = (error: string, stopped = false): StopDeleteHerdrResult => ({
		confirmed: false,
		stopped,
		deleted: false,
		error,
	});
	const runHerdrSessionCmd = (verb: "stop" | "delete") =>
		runCommandVector(herdrBinary, ["session", verb, sessionName, "--json"], {
			baseEnv: cleanEnv,
			timeoutMs: HERDR_CLI_TIMEOUT_MS,
		});

	let stopped = false;
	try {
		const stopRes = await runHerdrSessionCmd("stop");
		if (stopRes.timedOut) return fail(`herdr session stop timed out for ${sessionName}`);
		stopped = stopRes.exitCode === 0;
	} catch (error) {
		return fail(`herdr session stop failed: ${errorText(error)}`);
	}
	try {
		const delRes = await runHerdrSessionCmd("delete");
		if (delRes.timedOut || delRes.exitCode !== 0) {
			const detail = delRes.stderr.trim() || delRes.stdout.trim() || `exit ${delRes.exitCode}`;
			return fail(`herdr session delete failed for ${sessionName}: ${detail}`, stopped);
		}
	} catch (error) {
		return fail(`herdr session delete failed: ${errorText(error)}`, stopped);
	}
	if ((await herdrSocketRpc(herdrSocketPaths(ref, env).api, "ping", {}, 1_000)).ok) {
		return fail(`herdr server for ${sessionName} is still running after stop/delete`);
	}
	return { confirmed: true, stopped, deleted: true };
}

type PaneProbeResult =
	| { readonly kind: "live"; readonly shellPid: number; readonly activity: RemoteTabActivity }
	| { readonly kind: "pane-gone"; readonly reason: string }
	| { readonly kind: "rpc-error"; readonly code: string; readonly message: string };

async function probeHerdrPane(ref: string, paneId: string, env: NodeJS.ProcessEnv): Promise<PaneProbeResult> {
	const { api } = herdrSocketPaths(ref, env);
	const procReply = await herdrSocketRpc(api, "pane.process_info", { pane_id: paneId }, 1_500);
	if (!procReply.ok) {
		if (procReply.error.code === "pane_not_found") return { kind: "pane-gone", reason: "pane-not-found" };
		return { kind: "rpc-error", code: procReply.error.code, message: procReply.error.message };
	}
	const info = asRecord(procReply.result.process_info);
	const shellPid = typeof info?.shell_pid === "number" && info.shell_pid > 0 ? info.shell_pid : null;
	if (shellPid === null) return { kind: "pane-gone", reason: "no-shell-pid" };
	if (!processAlive(shellPid) || processIsZombie(shellPid)) return { kind: "pane-gone", reason: "shell-exited" };
	let activity: RemoteTabActivity = "unknown";
	const agentReply = await herdrSocketRpc(api, "agent.list", {}, 1_500);
	if (agentReply.ok && Array.isArray(agentReply.result.agents)) {
		const match = agentReply.result.agents.find((entry) => asRecord(entry)?.pane_id === paneId);
		const status = asRecord(match)?.agent_status;
		if (status === "idle" || status === "working" || status === "blocked" || status === "unknown") {
			activity = status;
		}
	}
	return { kind: "live", shellPid, activity };
}

function statusReport(
	identity: RemoteTabHostIdentity,
	ref: string,
	status: RemoteTabLifecycleState,
	fields: {
		meta?: RemoteTabHostMetadata;
		livePid?: number | null;
		viewerPid?: number | null;
		fencingSeq?: number | null;
		activity?: RemoteTabActivity;
		endedAt?: string | null;
		reason?: string;
	} = {},
): RemoteTabStatusReport {
	const meta = fields.meta;
	return {
		...identity,
		ref,
		status,
		herdrSession: meta?.herdrSession ?? null,
		paneId: meta?.paneId ?? null,
		cwd: meta?.cwd ?? null,
		memberId: meta?.memberId ?? null,
		livePid: fields.livePid ?? null,
		viewerPid: fields.viewerPid ?? null,
		fencingSeq: fields.fencingSeq ?? null,
		activity: fields.activity ?? "unknown",
		createdAt: meta?.createdAt ?? null,
		endedAt: fields.endedAt !== undefined ? fields.endedAt : (meta?.endedAt ?? null),
		...(fields.reason !== undefined ? { reason: fields.reason } : {}),
	};
}

/**
 * Explicitly create a fresh host-owned persistent session inside a private named
 * `herdr` instance (`pc-<ref>`). This is the ONLY code path that creates a new
 * managed session.
 */
export async function createRemoteTabHostSession(options: RemoteTabCreateOptions = {}): Promise<RemoteTabCreateResult> {
	const identity = hostIdentity();
	const failCreate = (code: RemoteTabCreateErrorCode, error: string): RemoteTabCreateResult => ({
		...identity,
		ok: false,
		code,
		error,
	});
	if (process.platform !== "linux") {
		return failCreate(
			"unsupported-platform",
			`remote-tab host sessions require native Linux herdr; current platform is ${process.platform}`,
		);
	}
	const env = options.env ?? process.env;
	const herdrBinary = options.herdrBinary ?? "herdr";
	const validated = validateCreateTarget(options.cwd, options.memberId, env);
	if (!validated.ok) return failCreate("invalid-target", validated.error);
	const mailLaunchToken = options.mailLaunchToken?.trim();
	if (
		mailLaunchToken !== undefined &&
		mailLaunchToken.length > 0 &&
		(Buffer.byteLength(mailLaunchToken, "utf8") > MAX_MEMBER_ID_BYTES || !/^[A-Za-z0-9._:-]+$/u.test(mailLaunchToken))
	) {
		return failCreate("invalid-target", "invalid mail launch ticket");
	}

	const probe = await runCommandVector(herdrBinary, ["--version"], {
		baseEnv: buildHerdrHostEnv(env),
		timeoutMs: 3_000,
	}).catch(() => null);
	if (probe === null || probe.exitCode !== 0) {
		return failCreate(
			"herdr-unavailable",
			`herdr is not available on this host (${probe?.stderr.trim() || "binary not found"})`,
		);
	}

	const ref = randomBytes(6).toString("hex");
	const herdrSession = herdrSessionNameForRef(ref);
	const sockets = herdrSocketPaths(ref, env);
	if (Buffer.byteLength(sockets.client, "utf8") > MAX_UNIX_SOCKET_BYTES) {
		return failCreate(
			"socket-path-too-long",
			`herdr client socket path exceeds ${MAX_UNIX_SOCKET_BYTES} bytes (${sockets.client})`,
		);
	}

	const dir = remoteTabDir(ref, true);
	const launcherPath = join(dir, "launch.sh");
	const herdrConfigPath = join(dir, "herdr.toml");
	const cliEntry = resolveManagedPancodeCliEntry();
	const launchArgv: readonly [string, ...string[]] =
		options.managedLaunchArgv ??
		(validated.memberId !== undefined
			? [process.execPath, cliEntry, "--resume", validated.memberId]
			: [process.execPath, cliEntry]);
	let tokenPrelude = "";
	if (mailLaunchToken !== undefined && mailLaunchToken.length > 0) {
		const tokenPath = mailLaunchTokenPathFor(ref);
		safeResourceWrite(tokenPath, `${mailLaunchToken}\n`, { mode: 0o600, durable: true });
		chmodSync(tokenPath, 0o600);
		const quotedTokenPath = shellQuote(tokenPath);
		tokenPrelude = `if [ -f ${quotedTokenPath} ]; then\n  PANCODE_MAIL_LAUNCH=$(cat ${quotedTokenPath})\n  rm -f ${quotedTokenPath}\n  export PANCODE_MAIL_LAUNCH\nfi\n`;
	}
	safeResourceWrite(launcherPath, `#!/bin/sh\n${tokenPrelude}exec ${launchArgv.map(shellQuote).join(" ")}\n`, {
		mode: 0o700,
		durable: true,
	});
	// Enforce exec bit regardless of restrictive process umask.
	chmodSync(launcherPath, 0o700);
	const escapedLauncher = `"${launcherPath.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
	safeResourceWrite(
		herdrConfigPath,
		`onboarding = false\n[terminal]\ndefault_shell = ${escapedLauncher}\nshell_mode = "non_login"\n`,
		{ mode: 0o600, durable: true },
	);

	const ownerAuthToken = randomBytes(32).toString("hex");
	const ownerAuthHash = createHash("sha256").update(ownerAuthToken, "utf8").digest("hex");
	const ownerAuthPath = ownerAuthTokenPathFor(ref);
	safeResourceWrite(ownerAuthPath, `${ownerAuthToken}\n`, { mode: 0o600, durable: true });
	chmodSync(ownerAuthPath, 0o600);

	const createdAt = new Date().toISOString();
	const creatingMetaBase: RemoteTabHostMetadata = {
		version: REMOTE_TAB_PROTOCOL_VERSION,
		ref,
		herdrSession,
		paneId: "",
		cwd: validated.cwd,
		...(validated.memberId !== undefined ? { memberId: validated.memberId } : {}),
		ownerPid: 0,
		ownerBirthToken: null,
		creator: ownerIdentity(),
		createdAt,
		state: "creating",
	};
	writeMetadata(creatingMetaBase);

	const abortCreate = async (error: string): Promise<RemoteTabCreateResult> => {
		const stopped = await stopAndDeleteManagedHerdrSession(ref, herdrBinary, env);
		if (stopped.confirmed) removeQuietly(dir, true);
		return failCreate("failed", error);
	};

	try {
		const serverChild = spawn(herdrBinary, ["--session", herdrSession, "server"], {
			cwd: validated.cwd,
			env: buildHerdrHostEnv(env, { HERDR_CONFIG_PATH: herdrConfigPath }),
			detached: true,
			stdio: "ignore",
		});
		serverChild.on("error", () => {
			// Readiness poll reports startup failure.
		});
		serverChild.unref();
		const spawnedServer = captureSpawnedHerdrServerIdentity(serverChild.pid);
		if (spawnedServer !== undefined) writeMetadata({ ...creatingMetaBase, herdrServer: spawnedServer });

		const ready = await pollUntil(
			HERDR_SERVER_READY_TIMEOUT_MS,
			HERDR_SERVER_POLL_MS,
			async () => (await herdrSocketRpc(sockets.api, "ping", {}, 500)).ok,
		);
		if (!ready) return await abortCreate(`herdr server for ${herdrSession} did not become ready`);
		const herdrServer = captureHerdrServerIdentity(serverChild.pid, sockets.api);
		if (herdrServer !== undefined) writeMetadata({ ...creatingMetaBase, herdrServer });

		const created = await herdrSocketRpc(sockets.api, "workspace.create", {
			cwd: validated.cwd,
			label: ref,
			focus: true,
		});
		const paneId = created.ok ? asRecord(created.result.root_pane)?.pane_id : null;
		if (!created.ok || typeof paneId !== "string") {
			return await abortCreate(
				`herdr workspace.create failed: ${created.ok ? "missing root_pane" : created.error.message}`,
			);
		}

		// Register initial agent identity so `herdr agent attach <paneId>` works immediately;
		// PanCode's outer-reporter uses seq = Date.now() * 1000 and cleanly supersedes seq = 1.
		await herdrSocketRpc(sockets.api, "pane.report_agent", {
			pane_id: paneId,
			source: "pancode",
			agent: "pancode",
			state: "idle",
			seq: 1,
		});

		const paneInfo = await probeHerdrPane(ref, paneId, env);
		if (paneInfo.kind !== "live") {
			return await abortCreate(
				paneInfo.kind === "rpc-error"
					? `managed session ${ref} probe failed during startup (${paneInfo.code}: ${paneInfo.message})`
					: `managed session ${ref} exited before startup completed (${paneInfo.reason})`,
			);
		}

		const localOwner = ownerIdentity();
		writeMetadata({
			version: REMOTE_TAB_PROTOCOL_VERSION,
			ref,
			herdrSession,
			paneId,
			cwd: validated.cwd,
			...(validated.memberId !== undefined ? { memberId: validated.memberId } : {}),
			ownerPid: paneInfo.shellPid,
			ownerBirthToken: processBirthToken(paneInfo.shellPid),
			ownerHost: localOwner.host,
			...(localOwner.env !== undefined ? { ownerEnv: localOwner.env } : {}),
			ownerPidNs: localOwner.pidNs,
			ownerBootId: localOwner.bootId,
			ownerAuthHash,
			...(herdrServer !== undefined ? { herdrServer } : {}),
			createdAt,
			state: "live",
		});

		return {
			...identity,
			ok: true,
			ref,
			herdrSession,
			paneId,
			cwd: validated.cwd,
			memberId: validated.memberId ?? null,
			livePid: paneInfo.shellPid,
			status: "detached",
		};
	} catch (error) {
		return await abortCreate(errorText(error));
	}
}

/**
 * Read-only inspection of one managed remote-tab ref, distinguishing `attached`,
 * `detached`, `ended`, and `unknown`. Never creates a session, never mutates
 * metadata, and never acts destructively on `unknown`.
 */
export async function inspectRemoteTabHostSession(
	ref: string,
	options: { readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabStatusReport> {
	const identity = hostIdentity();
	const env = options.env ?? process.env;
	if (!isSafeRemoteTabRef(ref)) return statusReport(identity, ref, "unknown", { reason: "invalid-ref" });
	const metaState = readMetadataState(ref);
	if (metaState.kind === "missing") return statusReport(identity, ref, "unknown", { reason: "not-found" });
	if (metaState.kind === "malformed") return statusReport(identity, ref, "unknown", { reason: "malformed-metadata" });
	const meta = metaState.meta;
	if (meta.state === "ended") return statusReport(identity, ref, "ended", { meta });
	if (meta.state === "creating") {
		if (meta.creator !== undefined && liveOwnerState(meta.creator) === "gone") {
			if (meta.herdrServer !== undefined && !hasVerifiedBirthToken(meta.herdrServer.process.birthToken)) {
				return statusReport(identity, ref, "unknown", { meta, reason: "abandoned-creation" });
			}
			const ping = await herdrSocketRpc(herdrSocketPaths(ref, env).api, "ping", {}, 1_000);
			const serverGone = !ping.ok && ping.error.code === "server_not_running";
			const state = serverGone || abandonedCreationServerVerified(meta, env) ? "ended" : "unknown";
			return statusReport(identity, ref, state, { meta, reason: "abandoned-creation" });
		}
		return statusReport(identity, ref, "unknown", { meta, reason: "creating" });
	}

	const storedOwner = storedOwnerIdentity(meta);
	const ownerLiveness = liveOwnerState(storedOwner);
	const probe = await probeHerdrPane(ref, meta.paneId, env);

	if (probe.kind === "rpc-error") {
		const localBootId = ownerIdentity().bootId;
		if (probe.code === "server_not_running" && ownerLiveness === "gone") {
			if (typeof meta.ownerBootId === "string" && localBootId !== null && meta.ownerBootId !== localBootId) {
				return statusReport(identity, ref, "ended", { meta, reason: "host-rebooted" });
			}
			if (meta.herdrServer !== undefined && liveOwnerState(meta.herdrServer.process) === "gone") {
				return statusReport(identity, ref, "ended", { meta, reason: "herdr-server-exited" });
			}
		}
		return statusReport(identity, ref, "unknown", { meta, reason: `herdr-rpc-${probe.code}` });
	}

	if (probe.kind === "pane-gone") {
		return statusReport(identity, ref, ownerLiveness === "gone" ? "ended" : "unknown", {
			meta,
			reason: ownerLiveness === "gone" ? probe.reason : "pane-gone-owner-alive",
		});
	}

	// Verify actual stored owner identity (pid + birth token) rather than accepting any replacement process.
	const birthTokenVerified = !BIRTH_TOKEN_SOURCE_AVAILABLE || meta.ownerBirthToken !== null;
	if (probe.shellPid !== meta.ownerPid || ownerLiveness !== "alive" || !birthTokenVerified) {
		return statusReport(identity, ref, "unknown", { meta, reason: "owner-identity-mismatch" });
	}

	const discoveredMemberId = findLiveSessionForManagedPid(meta.ownerPid, meta.ownerBirthToken, meta.cwd);
	const effectiveMeta =
		discoveredMemberId !== null && discoveredMemberId !== meta.memberId
			? { ...meta, memberId: discoveredMemberId }
			: meta;
	const liveFields = { meta: effectiveMeta, livePid: meta.ownerPid, activity: probe.activity, endedAt: null };
	const leaseState = readLeaseState(ref);
	if (leaseState.kind === "malformed") {
		return statusReport(identity, ref, "unknown", { ...liveFields, reason: "malformed-lease" });
	}
	if (leaseState.kind === "valid") {
		const liveness = evaluateLeaseState(leaseState.lease);
		if (liveness === "unknown") {
			return statusReport(identity, ref, "unknown", { ...liveFields, reason: "lease-holder-unknown" });
		}
		if (liveness === "live" && leaseState.lease.holder !== null) {
			return statusReport(identity, ref, "attached", {
				...liveFields,
				viewerPid: leaseState.lease.holder.pid,
				fencingSeq: leaseState.lease.fencingSeq,
			});
		}
	}
	return statusReport(identity, ref, "detached", { ...liveFields, viewerPid: null, fencingSeq: null });
}

/**
 * Attach a single interactive viewer to an existing managed session under the
 * exclusive host input lease. Never creates a session, refuses simultaneous live
 * viewers, and fences stale/dead leases before reattaching with resize/redraw
 * and zero keystroke replay.
 */
export async function attachRemoteTabHostSession(
	ref: string,
	options: RemoteTabAttachOptions = {},
): Promise<RemoteTabAttachResult> {
	const env = options.env ?? process.env;
	const herdrBinary = options.herdrBinary ?? "herdr";
	let activeFencingSeq: number | undefined;
	const reply = (
		ok: boolean,
		outcome: RemoteTabAttachResult["outcome"],
		exitCode: number,
		error?: string,
		extra?: { readonly holderPid?: number; readonly fencingSeq?: number },
	): RemoteTabAttachResult => ({
		ok,
		outcome,
		exitCode,
		ref,
		...(extra?.holderPid !== undefined ? { holderPid: extra.holderPid } : {}),
		...(extra?.fencingSeq !== undefined
			? { fencingSeq: extra.fencingSeq }
			: activeFencingSeq !== undefined
				? { fencingSeq: activeFencingSeq }
				: {}),
		...(error !== undefined ? { error } : {}),
	});

	const status = await inspectRemoteTabHostSession(ref, { env });
	if (status.status === "unknown") {
		return reply(
			false,
			"unknown",
			REMOTE_TAB_EXIT_CODES.unknown,
			status.reason ? `remote tab '${ref}' is unknown (${status.reason})` : `remote tab '${ref}' is unknown`,
		);
	}
	if (status.status === "ended" || status.herdrSession === null || status.paneId === null || status.livePid === null) {
		return reply(false, "ended", REMOTE_TAB_EXIT_CODES.ended, `remote tab '${ref}' has ended`);
	}
	const metaSnapshot = readMetadataState(ref);
	const owner = {
		host: metaSnapshot.kind === "valid" ? (metaSnapshot.meta.ownerHost ?? ownerIdentity().host) : ownerIdentity().host,
		pid: status.livePid,
		birth: metaSnapshot.kind === "valid" ? metaSnapshot.meta.ownerBirthToken : processBirthToken(status.livePid),
	};

	const leaseResult = await acquireRemoteTabLease(ref);
	if (!leaseResult.acquired) {
		if (leaseResult.reason === "busy") {
			return reply(
				false,
				"busy",
				REMOTE_TAB_EXIT_CODES.busy,
				`remote tab '${ref}' is already attached by pid ${leaseResult.holderPid}`,
				{ holderPid: leaseResult.holderPid, fencingSeq: leaseResult.fencingSeq },
			);
		}
		return reply(false, "failed", REMOTE_TAB_EXIT_CODES.failed, leaseResult.error);
	}
	const { lease, fencedStale, staleViewerChild } = leaseResult;
	activeFencingSeq = lease.fencingSeq;

	let fenced = false;
	let signalReceived: NodeJS.Signals | null = null;
	let childExit: { code: number | null; signal: NodeJS.Signals | null; error?: Error };
	let deliberateDetach = false;

	try {
		// Fence any orphaned stale herdr attach process before spawning the replacement viewer so it cannot race on the PTY.
		await fenceStaleViewerChild(staleViewerChild);

		const attachArgs = [
			"--session",
			status.herdrSession,
			"agent",
			"attach",
			status.paneId,
			...(fencedStale ? ["--takeover"] : []),
		];
		const configPath = join(remoteTabDir(ref, false), "herdr.toml");
		const childEnv = buildHerdrHostEnv(env, existsSync(configPath) ? { HERDR_CONFIG_PATH: configPath } : {});

		const child = spawn(herdrBinary, attachArgs, { env: childEnv, stdio: "inherit" });
		// Attach exit and signal listeners synchronously before awaiting lease lock I/O so an early child exit cannot hang.
		const childExitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(
			(resolveExit) => {
				child.once("error", (error) => resolveExit({ code: null, signal: null, error }));
				child.once("exit", (code, signal) => resolveExit({ code, signal }));
			},
		);

		const stopViewerChild = (): void => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		};

		const onTerm = (): void => {
			signalReceived = "SIGTERM";
			stopViewerChild();
		};
		const onHup = (): void => {
			signalReceived = "SIGHUP";
			stopViewerChild();
		};
		process.on("SIGTERM", onTerm);
		process.on("SIGHUP", onHup);

		const heartbeat = setInterval(() => {
			void refreshRemoteTabLease(ref, lease.clientId, lease.fencingSeq)
				.then((stillOwned) => {
					if (!stillOwned) {
						fenced = true;
						stopViewerChild();
					}
				})
				.catch(() => {
					// Transient lock contention retries on next tick.
				});
		}, LEASE_HEARTBEAT_INTERVAL_MS);
		heartbeat.unref();

		try {
			if (child.pid !== undefined) await recordViewerChildOnLease(ref, lease.clientId, lease.fencingSeq, child.pid);
			childExit = await childExitPromise;
		} finally {
			clearInterval(heartbeat);
			process.off("SIGTERM", onTerm);
			process.off("SIGHUP", onHup);
		}
	} finally {
		deliberateDetach = await releaseRemoteTabLease(ref, lease.clientId, lease.fencingSeq).catch(() => false);
	}
	if (childExit.error !== undefined) {
		return reply(false, "failed", REMOTE_TAB_EXIT_CODES.failed, childExit.error.message);
	}

	const after = await inspectRemoteTabHostSession(ref, { env });
	if (after.status === "ended") {
		// Normal TUI quit leaves no live pane for endRemoteTabHostSession to verify (#73).
		const ended = await finalizeManagedRemoteTabForOwner(ref, owner, { herdrBinary, env });
		if (!ended.ok) return reply(false, "failed", REMOTE_TAB_EXIT_CODES.failed, ended.error);
		return reply(true, "ended", REMOTE_TAB_EXIT_CODES.ok);
	}
	if (deliberateDetach) return reply(true, "detached", REMOTE_TAB_EXIT_CODES.ok);
	if (signalReceived === "SIGHUP") {
		return reply(false, "viewer-dropped", 129, "viewer disconnected on SIGHUP while host session remains live");
	}
	if (signalReceived === "SIGTERM" || fenced) {
		return reply(
			false,
			"viewer-dropped",
			fenced ? REMOTE_TAB_EXIT_CODES.viewerDropped : 143,
			fenced ? "viewer lease was fenced" : "viewer terminated while host session remains live",
		);
	}
	if (childExit.code === 0 && childExit.signal === null) {
		if (after.status === "unknown") {
			return reply(
				false,
				"unknown",
				REMOTE_TAB_EXIT_CODES.unknown,
				after.reason ?? "host session status unknown after viewer exit",
			);
		}
		return reply(true, "detached", REMOTE_TAB_EXIT_CODES.ok);
	}
	return reply(
		false,
		"viewer-dropped",
		REMOTE_TAB_EXIT_CODES.viewerDropped,
		`viewer exited (${childExit.signal ?? childExit.code ?? "unknown"}) while host session remains live`,
	);
}

/**
 * Immediately fence any orphaned viewer child recorded on a dead lease so it
 * cannot continue reading PTY input while a reconnect supervisor is in backoff.
 * Leaves the dead lease record intact so the next attach still passes `--takeover`.
 */
export async function fenceDeadRemoteTabViewer(ref: string): Promise<void> {
	if (!isSafeRemoteTabRef(ref)) return;
	const leasePath = leasePathFor(ref);
	if (!existsSync(leasePath)) return;
	const staleChild = await withStateFileLock(
		leasePath,
		() => {
			const currentState = readLeaseState(ref);
			if (currentState.kind !== "valid" || !currentState.lease.active) return null;
			if (evaluateLeaseState(currentState.lease) !== "dead") return null;
			const child = currentState.lease.viewerChild ?? null;
			if (child !== null) writeLeaseRecord(leasePath, { ...currentState.lease, viewerChild: null });
			return child;
		},
		{ timeoutMs: 2_000, note: `remote-tab fence-dead ${ref}` },
	).catch(() => null);
	await fenceStaleViewerChild(staleChild);
}

/**
 * Deliberately detach any active viewer on `ref`, leaving the owned host session
 * running untouched (`status: "detached"`). Fails unless detached state is confirmed.
 */
function actionFailure(
	ref: string,
	status: RemoteTabLifecycleState,
	livePid: number | null,
	error: string,
): RemoteTabActionResult {
	return { ok: false, ref, status, livePid, error };
}

function listRemoteTabRefs(): string[] {
	const root = remoteTabsRoot(false);
	if (!existsSync(root)) return [];
	const refs: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (entry.isDirectory() && isSafeRemoteTabRef(entry.name)) refs.push(entry.name);
	}
	return refs.sort();
}

export async function detachRemoteTabHostSession(
	ref: string,
	options: { readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabActionResult> {
	const env = options.env ?? process.env;
	const status = await inspectRemoteTabHostSession(ref, { env });
	if (status.status === "unknown" || status.status === "ended") {
		return actionFailure(ref, status.status, null, `remote tab '${ref}' is ${status.status}`);
	}

	const leasePath = leasePathFor(ref);
	const emptyPrep: {
		readonly targetHolder: OwnerIdentity | null;
		readonly staleViewerChild: OwnerIdentity | null;
		readonly leaseError: string | null;
	} = { targetHolder: null, staleViewerChild: null, leaseError: null };
	const detachPrep = existsSync(leasePath)
		? await withStateFileLock(
				leasePath,
				() => {
					const currentState = readLeaseState(ref);
					if (currentState.kind === "missing") return emptyPrep;
					if (currentState.kind === "malformed") {
						return { ...emptyPrep, leaseError: `remote tab '${ref}' lease record is malformed (${currentState.error})` };
					}
					const current = currentState.lease;
					if (!current.active) return emptyPrep;
					const liveness = evaluateLeaseState(current);
					if (liveness === "live" && current.holder !== null) {
						writeLeaseRecord(leasePath, { ...current, detachRequested: true });
						return { ...emptyPrep, targetHolder: current.holder };
					}
					if (liveness === "dead") {
						writeLeaseReleased(leasePath, current.fencingSeq);
						return { ...emptyPrep, staleViewerChild: current.viewerChild ?? null };
					}
					if (liveness === "unknown") {
						return { ...emptyPrep, leaseError: `remote tab '${ref}' active lease holder cannot be verified` };
					}
					return emptyPrep;
				},
				{ timeoutMs: 2_000, note: `remote-tab detach ${ref}` },
			)
		: emptyPrep;
	if (detachPrep.leaseError !== null) {
		return actionFailure(ref, "unknown", status.livePid, detachPrep.leaseError);
	}

	await fenceStaleViewerChild(detachPrep.staleViewerChild);

	const holderToSignal = detachPrep.targetHolder;
	if (holderToSignal !== null && !ownerIsThisProcess(holderToSignal)) {
		signalVerifiedOwner(holderToSignal, "SIGTERM");
		await pollUntil(DETACH_WAIT_MS, 40, () => {
			if (!existsSync(leasePath)) return true;
			const currentState = readLeaseState(ref);
			if (currentState.kind !== "valid") return true;
			const liveness = evaluateLeaseState(currentState.lease);
			return liveness === "released" || liveness === "dead";
		});
		const postWaitStaleChild = existsSync(leasePath)
			? await withStateFileLock(
					leasePath,
					() => {
						const currentState = readLeaseState(ref);
						if (
							currentState.kind === "valid" &&
							currentState.lease.active &&
							evaluateLeaseState(currentState.lease) === "dead"
						) {
							writeLeaseReleased(leasePath, currentState.lease.fencingSeq);
							return currentState.lease.viewerChild ?? null;
						}
						return null;
					},
					{ timeoutMs: 2_000, note: `remote-tab detach-clean ${ref}` },
				).catch(() => null)
			: null;
		await fenceStaleViewerChild(postWaitStaleChild);
	}

	const after = await inspectRemoteTabHostSession(ref, { env });
	if (after.status !== "detached") {
		return actionFailure(
			ref,
			after.status,
			after.livePid,
			after.status === "attached"
				? `remote tab '${ref}' viewer remained attached after detach request`
				: `remote tab '${ref}' could not confirm detached state (status: ${after.status})`,
		);
	}
	return { ok: true, ref, status: "detached", livePid: after.livePid };
}

async function waitForOwnerGone(meta: RemoteTabHostMetadata): Promise<boolean> {
	if (meta.ownerPid <= 0) return true;
	const storedOwner = storedOwnerIdentity(meta);
	return pollUntil(END_CONFIRM_WAIT_MS, 40, () => liveOwnerState(storedOwner) === "gone");
}

function markRemoteTabEnded(meta: RemoteTabHostMetadata): void {
	const dir = remoteTabDir(meta.ref, false);
	for (const name of ["lease.json", "launch.sh", "herdr.toml"]) removeQuietly(join(dir, name));
	removeQuietly(remoteTabLaneSocketPath(meta.ref));
	removeQuietly(mailLaunchTokenPathFor(meta.ref));
	removeQuietly(ownerAuthTokenPathFor(meta.ref));
	writeMetadata({ ...meta, state: "ended", endedAt: meta.endedAt ?? new Date().toISOString() });
}

interface VerifiedSessionOwner {
	readonly host: string;
	readonly pid: number;
	readonly birth: string | null;
}

function metaMatchesVerifiedOwner(
	meta: RemoteTabHostMetadata,
	owner: VerifiedSessionOwner,
	localHost: string,
): boolean {
	if (meta.state !== "live" || meta.ownerPid <= 0 || meta.ownerPid !== owner.pid) return false;
	if ((meta.ownerHost ?? localHost) !== owner.host) return false;
	if (!BIRTH_TOKEN_SOURCE_AVAILABLE) return true;
	return meta.ownerBirthToken !== null && owner.birth !== null && meta.ownerBirthToken === owner.birth;
}

/**
 * Find the single PanCode-managed remote-tab ref whose metadata owns `owner`.
 * Reads only metadata under our state root; never discovers sessions by name.
 */
export function findManagedRemoteTabForOwner(owner: VerifiedSessionOwner): string | null {
	const localHost = ownerIdentity().host;
	for (const ref of listRemoteTabRefs()) {
		const metaState = readMetadataState(ref);
		if (metaState.kind === "valid" && metaMatchesVerifiedOwner(metaState.meta, owner, localHost)) {
			return metaState.meta.ref;
		}
	}
	return null;
}

/**
 * Lazy once-per-command lookup of live managed remote-tab refs by verified owner identity,
 * avoiding an O(sessions * remote-tabs) metadata rescan in `pancode session list`.
 */
export function createManagedRemoteTabOwnerLookup(): (owner: VerifiedSessionOwner) => string | null {
	let byOwner: Map<string, string> | null = null;
	const keyOf = (host: string, pid: number, birth: string | null): string =>
		BIRTH_TOKEN_SOURCE_AVAILABLE ? `${host}\0${pid}\0${birth ?? ""}` : `${host}\0${pid}`;
	const load = (): Map<string, string> => {
		if (byOwner !== null) return byOwner;
		byOwner = new Map();
		const localHost = ownerIdentity().host;
		for (const ref of listRemoteTabRefs()) {
			const metaState = readMetadataState(ref);
			if (metaState.kind !== "valid") continue;
			const meta = metaState.meta;
			if (meta.state !== "live" || meta.ownerPid <= 0) continue;
			if (BIRTH_TOKEN_SOURCE_AVAILABLE && meta.ownerBirthToken === null) continue;
			const key = keyOf(meta.ownerHost ?? localHost, meta.ownerPid, meta.ownerBirthToken);
			if (!byOwner.has(key)) byOwner.set(key, meta.ref);
		}
		return byOwner;
	};
	return (owner) => {
		if (owner.pid <= 0) return null;
		if (BIRTH_TOKEN_SOURCE_AVAILABLE && owner.birth === null) return null;
		return load().get(keyOf(owner.host, owner.pid, owner.birth)) ?? null;
	};
}

/**
 * Tear down only the private `pc-<ref>` herdr host owned by a verified owner
 * after that owner was terminated or exited. Delegates to the live-owner end
 * path if the owner is still alive, and refuses on any identity mismatch or
 * unverified state.
 */
export async function finalizeManagedRemoteTabForOwner(
	ref: string,
	owner: VerifiedSessionOwner,
	options: { readonly herdrBinary?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabActionResult> {
	const env = options.env ?? process.env;
	const herdrBinary = options.herdrBinary ?? "herdr";
	const fail = (error: string): RemoteTabActionResult => actionFailure(ref, "unknown", null, error);
	if (!isSafeRemoteTabRef(ref)) return fail(`invalid remote-tab ref '${ref}'`);
	const metaState = readMetadataState(ref);
	if (metaState.kind !== "valid") return fail(`remote tab '${ref}' is unknown`);
	const meta = metaState.meta;
	if (meta.state === "ended") return { ok: true, ref, status: "ended", livePid: null };
	if (!metaMatchesVerifiedOwner(meta, owner, ownerIdentity().host)) {
		return fail(`remote tab '${ref}' owner identity does not match`);
	}

	await waitForOwnerGone(meta);
	const liveness = liveOwnerState(storedOwnerIdentity(meta));
	if (liveness === "alive") return endRemoteTabHostSession(ref, options);
	if (liveness !== "gone") return fail(`remote tab '${ref}' owner liveness could not be verified`);

	const serverAlreadyGone = meta.herdrServer !== undefined && liveOwnerState(meta.herdrServer.process) === "gone";
	if (serverAlreadyGone) {
		const ping = await herdrSocketRpc(herdrSocketPaths(ref, env).api, "ping", {}, 1_000);
		if (ping.ok || ping.error.code !== "server_not_running") {
			return fail(`remote tab '${ref}' managed herdr server is no longer the original instance`);
		}
		await fenceDeadRemoteTabViewer(ref);
		const stopped = await stopAndDeleteManagedHerdrSession(ref, herdrBinary, env);
		if (!stopped.confirmed) return fail(stopped.error ?? `failed to delete ended herdr session for '${ref}'`);
		markRemoteTabEnded(meta);
		return { ok: true, ref, status: "ended", livePid: null };
	}

	const checkServer = (): RemoteTabActionResult | null => {
		const mismatch = verifyManagedHerdrServerIdentity(meta, env);
		return mismatch === null ? null : fail(`remote tab '${ref}' ${mismatch}`);
	};
	let serverErr = checkServer();
	if (serverErr !== null) return serverErr;

	const probe = await probeHerdrPane(ref, meta.paneId, env);
	if (probe.kind !== "pane-gone") {
		return fail(`remote tab '${ref}' pane state could not be confirmed ended`);
	}

	serverErr = checkServer();
	if (serverErr !== null) return serverErr;

	await fenceDeadRemoteTabViewer(ref);

	serverErr = checkServer();
	if (serverErr !== null) return serverErr;

	const stopped = await stopAndDeleteManagedHerdrSession(ref, herdrBinary, env);
	if (!stopped.confirmed) return fail(stopped.error ?? `failed to stop managed herdr session for '${ref}'`);

	markRemoteTabEnded(meta);
	return { ok: true, ref, status: "ended", livePid: null };
}

/**
 * Explicitly end a PanCode-owned remote-tab session: require verified live
 * owner identity and confirmed detach before stopping and deleting only its
 * private `pc-<ref>` herdr session, retaining all state on any refusal or
 * unconfirmed termination.
 */
export async function endRemoteTabHostSession(
	ref: string,
	options: { readonly herdrBinary?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabActionResult> {
	const env = options.env ?? process.env;
	const herdrBinary = options.herdrBinary ?? "herdr";
	if (!isSafeRemoteTabRef(ref)) return actionFailure(ref, "unknown", null, `invalid remote-tab ref '${ref}'`);
	const metaState = readMetadataState(ref);
	if (metaState.kind !== "valid") {
		return actionFailure(
			ref,
			"unknown",
			null,
			metaState.kind === "malformed"
				? `remote tab '${ref}' metadata is malformed (${metaState.error})`
				: `remote tab '${ref}' is unknown`,
		);
	}
	const meta = metaState.meta;
	if (meta.state === "ended") return { ok: true, ref, status: "ended", livePid: null };
	if (meta.state !== "live" || meta.ownerPid <= 0) {
		return actionFailure(ref, "unknown", null, `remote tab '${ref}' cannot be ended while in state '${meta.state}'`);
	}

	const currentBefore = await inspectRemoteTabHostSession(ref, { env });
	if (
		(currentBefore.status !== "attached" && currentBefore.status !== "detached") ||
		currentBefore.livePid !== meta.ownerPid
	) {
		return actionFailure(
			ref,
			currentBefore.status,
			currentBefore.livePid,
			currentBefore.status === "ended"
				? `remote tab '${ref}' owner is no longer live (${currentBefore.reason ?? "ended"}); refusing to stop session by name`
				: `remote tab '${ref}' owner identity could not be verified (${currentBefore.reason ?? "unknown"})`,
		);
	}

	const detached = await detachRemoteTabHostSession(ref, { env });
	if (!detached.ok || detached.status !== "detached" || detached.livePid !== meta.ownerPid) {
		return actionFailure(
			ref,
			detached.status,
			detached.livePid,
			detached.error ?? `failed to detach remote tab '${ref}' before ending`,
		);
	}

	// Gracefully stop the verified PanCode session running inside this managed herdr pane first
	// so conversation history flushes and `endedAt` stamps cleanly before container teardown.
	const stoppedMemberId = await gracefullyStopLiveSessionForManagedPid(
		meta.ownerPid,
		meta.ownerBirthToken,
		meta.cwd,
		"remote-tab end",
	);

	const stopped = await stopAndDeleteManagedHerdrSession(ref, herdrBinary, env);
	const ownerGone = stopped.confirmed ? await waitForOwnerGone(meta) : false;
	if (!stopped.confirmed || !ownerGone) {
		const current = await inspectRemoteTabHostSession(ref, { env });
		return actionFailure(
			ref,
			current.status,
			current.livePid,
			!stopped.confirmed
				? (stopped.error ?? `failed to stop managed herdr session for '${ref}'`)
				: `managed owner pid ${meta.ownerPid} is still running after stop`,
		);
	}

	const finalMemberId = stoppedMemberId ?? meta.memberId;
	markRemoteTabEnded(finalMemberId !== undefined ? { ...meta, memberId: finalMemberId } : meta);
	return { ok: true, ref, status: "ended", livePid: null };
}

/**
 * List PanCode-managed remote-tab sessions owned by metadata in our state root.
 * Never discovers or claims unrelated herdr sessions by name.
 */
export async function listManagedRemoteTabs(
	options: { readonly herdrBinary?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabOrphanEntry[]> {
	const env = options.env ?? process.env;
	const entries: RemoteTabOrphanEntry[] = [];
	for (const ref of listRemoteTabRefs()) {
		const status = await inspectRemoteTabHostSession(ref, { env });
		entries.push({
			ref,
			herdrSession: status.herdrSession ?? herdrSessionNameForRef(ref),
			status: status.status,
			orphan: status.status === "detached",
			livePid: status.livePid,
			viewerPid: status.viewerPid,
			cwd: status.cwd,
			activity: status.activity,
			createdAt: status.createdAt,
		});
	}
	return entries;
}

/**
 * Clean up confirmed-ended PanCode-managed remote-tab state without ever pruning
 * a live owner, acting destructively on `unknown`, or touching unrelated herdr
 * sessions by name.
 */
export async function cleanupManagedRemoteTabs(
	options: { readonly herdrBinary?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabCleanupResult> {
	const env = options.env ?? process.env;
	const herdrBinary = options.herdrBinary ?? "herdr";
	const entries = await listManagedRemoteTabs({ herdrBinary, env });

	const removedRefs: string[] = [];
	const stoppedSessions: string[] = [];
	const preservedLiveRefs: string[] = [];

	for (const entry of entries) {
		if (entry.status === "attached" || entry.status === "detached") {
			preservedLiveRefs.push(entry.ref);
			continue;
		}
		// Never act destructively on unknown (unreachable herdr RPC, malformed state, identity mismatch, pending creation).
		if (entry.status !== "ended") continue;

		const metaState = readMetadataState(entry.ref);
		if (metaState.kind !== "valid") continue;
		const meta = metaState.meta;
		if (meta.ownerPid > 0 && liveOwnerState(storedOwnerIdentity(meta)) !== "gone") continue;

		const herdrSessionDir = dirname(herdrSocketPaths(entry.ref, env).api);
		if (meta.state !== "ended" || existsSync(herdrSessionDir)) {
			let stopped = await stopAndDeleteManagedHerdrSession(entry.ref, herdrBinary, env);
			if (!stopped.confirmed && meta.state === "creating" && abandonedCreationServerVerified(meta, env)) {
				const serverProc = meta.herdrServer?.process;
				if (serverProc !== undefined && signalVerifiedOwner(serverProc, "SIGTERM")) {
					await pollUntil(1_000, 40, () => liveOwnerState(serverProc) === "gone");
					if (signalVerifiedOwner(serverProc, "SIGKILL")) {
						await pollUntil(500, 25, () => liveOwnerState(serverProc) === "gone");
					}
					stopped = await stopAndDeleteManagedHerdrSession(entry.ref, herdrBinary, env);
				}
			}
			if (!stopped.confirmed) continue;
			if (stopped.stopped) stoppedSessions.push(entry.herdrSession);
		}

		const dir = remoteTabDir(entry.ref, false);
		if (existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
			removedRefs.push(entry.ref);
		}
	}

	return { removedRefs, stoppedSessions, preservedLiveRefs };
}

export type RemoteTabOwnerVerificationResult =
	| {
			readonly ok: true;
			readonly status: "attached" | "detached";
			readonly livePid: number;
			readonly viewerPid: number | null;
			readonly fencingSeq: number | null;
	  }
	| { readonly ok: false; readonly reason: string };

const OWNER_AUTH_HEX_RE = /^[0-9a-f]{64}$/u;

function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashesEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	return bufA.byteLength === bufB.byteLength && timingSafeEqual(bufA, bufB);
}

function checkThisProcessMatchesMetaOwner(meta: RemoteTabHostMetadata): boolean {
	if (meta.state !== "live") return false;
	const storedOwner = storedOwnerIdentity(meta);
	if (!ownerIsThisProcess(storedOwner)) return false;
	const self = ownerIdentity();
	if (BIRTH_TOKEN_SOURCE_AVAILABLE) {
		if (meta.ownerBirthToken === null || self.birthToken === null || meta.ownerBirthToken !== self.birthToken) {
			return false;
		}
	}
	if (storedOwner.bootId && self.bootId !== null && storedOwner.bootId !== self.bootId) {
		return false;
	}
	return true;
}

export type RemoteTabOwnerAuthClaim =
	| { readonly kind: "claimed"; readonly token: string | null }
	| { readonly kind: "creating" }
	| { readonly kind: "denied"; readonly reason: string };

/**
 * Verify that this process is the recorded live managed owner for `ref`, then read and unlink the one-time
 * `owner-auth.token` file once so post-startup same-UID readers of `meta.json` cannot forge owner registration.
 */
export function claimRemoteTabOwnerAuthToken(ref: string): RemoteTabOwnerAuthClaim {
	if (!isSafeRemoteTabRef(ref)) return { kind: "denied", reason: "invalid remote-tab ref" };
	const metaState = readMetadataState(ref);
	if (metaState.kind !== "valid") return { kind: "denied", reason: "managed remote-tab metadata unavailable" };
	const meta = metaState.meta;
	if (meta.state === "creating") return { kind: "creating" };
	if (!checkThisProcessMatchesMetaOwner(meta)) {
		return { kind: "denied", reason: "target process does not match the live managed owner" };
	}
	if (meta.ownerAuthHash === undefined) return { kind: "claimed", token: null };
	const tokenPath = ownerAuthTokenPathFor(ref);
	let token: string;
	try {
		token = readFileSync(tokenPath, "utf8").trim();
	} catch {
		return { kind: "denied", reason: "managed owner auth token is absent or already consumed" };
	}
	if (!OWNER_AUTH_HEX_RE.test(token) || !hashesEqual(sha256Hex(token), meta.ownerAuthHash)) {
		return { kind: "denied", reason: "managed owner auth token does not match metadata hash" };
	}
	removeQuietly(tokenPath);
	return { kind: "claimed", token };
}

/**
 * Verify that an owner registration claiming `(ownerPid, ownerBirthToken)` matches the exact live managed owner
 * recorded in `meta.json` (plus its one-time owner auth token hash when recorded) and confirmed by
 * `inspectRemoteTabHostSession(ref)`.
 */
export async function verifyRemoteTabOwnerRegistration(
	ref: string,
	ownerPid: number,
	ownerBirthToken: string | null,
	options: { readonly env?: NodeJS.ProcessEnv; readonly ownerAuthToken?: string } = {},
): Promise<RemoteTabOwnerVerificationResult> {
	if (!isSafeRemoteTabRef(ref)) return { ok: false, reason: "invalid remote-tab ref" };
	if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return { ok: false, reason: "invalid owner pid" };
	const metaState = readMetadataState(ref);
	if (metaState.kind !== "valid") return { ok: false, reason: "managed remote-tab metadata unavailable" };
	const meta = metaState.meta;
	if (meta.state !== "live" || meta.ownerPid !== ownerPid) {
		return { ok: false, reason: "registering process is not the live managed owner" };
	}
	if (BIRTH_TOKEN_SOURCE_AVAILABLE) {
		const liveBirth = processBirthToken(ownerPid);
		if (meta.ownerBirthToken === null || ownerBirthToken !== meta.ownerBirthToken || liveBirth !== meta.ownerBirthToken) {
			return { ok: false, reason: "registering process birth token does not match managed owner" };
		}
	}
	if (meta.ownerAuthHash !== undefined) {
		const presented = options.ownerAuthToken;
		if (typeof presented !== "string" || !OWNER_AUTH_HEX_RE.test(presented)) {
			return { ok: false, reason: "registering process did not present a valid owner auth token" };
		}
		if (!hashesEqual(sha256Hex(presented), meta.ownerAuthHash)) {
			return { ok: false, reason: "registering process owner auth token does not match managed owner" };
		}
	}
	if (liveOwnerState(storedOwnerIdentity(meta)) !== "alive") {
		return { ok: false, reason: "managed owner process is no longer live" };
	}
	const report = await inspectRemoteTabHostSession(ref, options);
	if ((report.status !== "attached" && report.status !== "detached") || report.livePid !== meta.ownerPid) {
		return { ok: false, reason: `managed remote tab '${ref}' is ${report.status}` };
	}
	return {
		ok: true,
		status: report.status,
		livePid: report.livePid,
		viewerPid: report.viewerPid,
		fencingSeq: report.fencingSeq,
	};
}

function checkThisProcessOwnerAndLeaseSync(
	ref: string,
	expectedViewerPid: number,
	expectedFencingSeq: number,
): string | null {
	if (!isSafeRemoteTabRef(ref)) return "invalid remote-tab ref";
	const metaState = readMetadataState(ref);
	if (metaState.kind !== "valid") return "managed remote-tab metadata unavailable";
	const meta = metaState.meta;
	if (!checkThisProcessMatchesMetaOwner(meta)) {
		return "target process does not match the live managed owner";
	}
	const leaseState = readLeaseState(ref);
	if (leaseState.kind !== "valid") return "target host input lease is unavailable or malformed";
	const lease = leaseState.lease;
	if (!lease.active || lease.detachRequested === true || lease.holder === null) {
		return "target host input lease is not active";
	}
	if (evaluateLeaseState(lease) !== "live") return "target host input lease holder is not live";
	if (lease.holder.pid !== expectedViewerPid || lease.fencingSeq !== expectedFencingSeq) {
		return "target host input lease or fencing sequence changed";
	}
	return null;
}

/**
 * Synchronous check inside the target TUI process that this process is still the exact live managed owner and that
 * the target host input lease still matches `(expectedViewerPid, expectedFencingSeq)`. Never mutates the lease.
 */
export function verifyRemoteTabOwnerLeaseNow(
	ref: string,
	expectedViewerPid: number,
	expectedFencingSeq: number,
): boolean {
	return checkThisProcessOwnerAndLeaseSync(ref, expectedViewerPid, expectedFencingSeq) === null;
}

/**
 * Serialize target-side send admission under the same per-ref lease lock used by attach and detach. Re-reads owner
 * metadata and live lease inside the lock without acquiring, taking over, or refreshing any viewer lease, then runs
 * `commit` synchronously with no intervening await.
 */
export async function withRemoteTabTargetSendLock<T>(
	ref: string,
	expected: { readonly viewerPid: number; readonly fencingSeq: number },
	commit: () => T & (T extends PromiseLike<unknown> ? never : unknown),
	options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
): Promise<{ readonly ok: true; readonly result: T } | { readonly ok: false; readonly reason: string }> {
	if (!isSafeRemoteTabRef(ref)) return { ok: false, reason: "invalid remote-tab ref" };
	if (options.signal?.aborted) return { ok: false, reason: "target send cancelled" };
	if (options.timeoutMs !== undefined && options.timeoutMs <= 0) {
		return { ok: false, reason: "target delivery deadline expired" };
	}
	const leasePath = leasePathFor(ref);
	if (!existsSync(leasePath)) return { ok: false, reason: "target host input lease is absent" };
	try {
		return await withStateFileLockSection(
			leasePath,
			() => {
				if (options.signal?.aborted) return { ok: false as const, reason: "target send cancelled" };
				const problem = checkThisProcessOwnerAndLeaseSync(ref, expected.viewerPid, expected.fencingSeq);
				if (problem !== null) return { ok: false as const, reason: problem };
				return { ok: true as const, result: commit() };
			},
			{
				timeoutMs: Math.min(2_000, Math.max(1, Math.floor(options.timeoutMs ?? 2_000))),
				...(options.signal !== undefined ? { signal: options.signal } : {}),
				note: `remote-tab target-send ${ref}`,
			},
		);
	} catch (error) {
		if (options.signal?.aborted) return { ok: false, reason: "target send cancelled" };
		return { ok: false, reason: `target lease lock failed: ${errorText(error)}` };
	}
}
