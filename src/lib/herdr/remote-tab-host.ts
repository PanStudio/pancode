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
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import * as net from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runningBuildId } from "../../core/build-info.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { readPancodeVersion, resolvePackageRoot } from "../../core/package-root.js";
import {
	type OwnerIdentity,
	ownerIdentity,
	ownerState,
	processAlive,
	processBirthToken,
} from "../../core/process-identity.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { isSafeId } from "../../core/safe-id.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { shellQuote } from "../../core/shell-quote.js";
import { withStateFileLock } from "../../core/state-file-lock.js";
import { asRecord } from "../../core/type-guards.js";
import { pancodeStateDir, pancodeStatePath, xdgBaseDir } from "../../core/xdg.js";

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
const LEASE_STALE_MS = 15_000;
const DETACH_WAIT_MS = 2_000;

export type RemoteTabActivity = "idle" | "working" | "blocked" | "unknown";
export type RemoteTabLifecycleState = "attached" | "detached" | "ended" | "unknown";

interface RemoteTabHostMetadata {
	readonly version: typeof REMOTE_TAB_PROTOCOL_VERSION;
	readonly ref: string;
	readonly herdrSession: string;
	readonly paneId: string;
	readonly cwd: string;
	readonly memberId?: string;
	readonly ownerPid: number;
	readonly ownerBirthToken: string | null;
	readonly createdAt: string;
	readonly state: "live" | "ended";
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
	readonly herdrBinary?: string;
	readonly env?: NodeJS.ProcessEnv;
	/**
	 * In-process override for controlled host integration probes; never exposed
	 * on any CLI flag, wire request, or environment variable.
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

function refFromHerdrSessionName(name: string): string | null {
	if (!name.startsWith(HERDR_MANAGED_SESSION_PREFIX)) return null;
	const ref = name.slice(HERDR_MANAGED_SESSION_PREFIX.length);
	return isSafeRemoteTabRef(ref) ? ref : null;
}

function hostIdentity(): RemoteTabHostIdentity {
	return {
		protocol: REMOTE_TAB_PROTOCOL_VERSION,
		pancodeVersion: readPancodeVersion(),
		buildId: runningBuildId,
	};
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
			error: `working directory is not accessible: ${error instanceof Error ? error.message : String(error)}`,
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
		const timer = setTimeout(
			() => finish({ ok: false, error: { code: "timeout", message: `herdr ${method} timed out` } }),
			timeoutMs,
		);
		timer.unref?.();
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
		socket.on("error", (error: NodeJS.ErrnoException) => {
			finish({
				ok: false,
				error: {
					code: error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "server_not_running" : "socket_error",
					message: error.message,
				},
			});
		});
		socket.on("close", () =>
			finish({ ok: false, error: { code: "closed", message: `herdr ${method} closed before reply` } }),
		);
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
					finish({
						ok: false,
						error: {
							code: typeof err.code === "string" ? err.code : "failed",
							message: typeof err.message === "string" ? err.message : "herdr request failed",
						},
					});
					return;
				}
				finish({ ok: true, result: asRecord(parsed.result) ?? {} });
				return;
			}
		});
	});
}

function readMetadata(ref: string): RemoteTabHostMetadata | null {
	try {
		const raw = asRecord(JSON.parse(readFileSync(metaPathFor(ref), "utf8")));
		if (
			raw === null ||
			raw.version !== REMOTE_TAB_PROTOCOL_VERSION ||
			raw.ref !== ref ||
			typeof raw.herdrSession !== "string" ||
			typeof raw.paneId !== "string" ||
			typeof raw.cwd !== "string" ||
			typeof raw.ownerPid !== "number" ||
			typeof raw.createdAt !== "string" ||
			(raw.state !== "live" && raw.state !== "ended")
		) {
			return null;
		}
		return {
			version: REMOTE_TAB_PROTOCOL_VERSION,
			ref: raw.ref,
			herdrSession: raw.herdrSession,
			paneId: raw.paneId,
			cwd: raw.cwd,
			...(typeof raw.memberId === "string" ? { memberId: raw.memberId } : {}),
			ownerPid: raw.ownerPid,
			ownerBirthToken: typeof raw.ownerBirthToken === "string" ? raw.ownerBirthToken : null,
			createdAt: raw.createdAt,
			state: raw.state,
			...(typeof raw.endedAt === "string" ? { endedAt: raw.endedAt } : {}),
		};
	} catch {
		return null;
	}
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

function readLeaseUnsafe(ref: string): RemoteTabLeaseRecord | null {
	try {
		const raw = asRecord(JSON.parse(readFileSync(leasePathFor(ref), "utf8")));
		if (raw === null || typeof raw.fencingSeq !== "number") return null;
		if (raw.active !== true) {
			return {
				active: false,
				clientId: null,
				fencingSeq: raw.fencingSeq,
				holder: null,
				attachedAt: null,
				heartbeatAt: 0,
			};
		}
		const holder = parseOwnerRecord(raw.holder);
		if (
			holder === null ||
			typeof raw.clientId !== "string" ||
			typeof raw.attachedAt !== "string" ||
			typeof raw.heartbeatAt !== "number"
		) {
			return null;
		}
		const viewerChild = parseOwnerRecord(raw.viewerChild);
		return {
			active: true,
			clientId: raw.clientId,
			fencingSeq: raw.fencingSeq,
			holder,
			...(viewerChild !== null ? { viewerChild } : {}),
			attachedAt: raw.attachedAt,
			heartbeatAt: raw.heartbeatAt,
			...(raw.detachRequested === true ? { detachRequested: true } : {}),
		};
	} catch {
		return null;
	}
}

function isLeaseLive(lease: RemoteTabLeaseRecord, nowMs = Date.now()): boolean {
	if (!lease.active || lease.holder === null) return false;
	if (nowMs - lease.heartbeatAt > LEASE_STALE_MS) return false;
	return ownerState(lease.holder) === "alive";
}

function writeLeaseRecord(leasePath: string, lease: RemoteTabLeaseRecord): void {
	safeResourceWrite(leasePath, `${JSON.stringify(lease, null, 2)}\n`, { mode: 0o600, durable: false });
}

function writeLeaseReleased(leasePath: string, fencingSeq: number): void {
	writeLeaseRecord(leasePath, {
		active: false,
		clientId: null,
		fencingSeq,
		holder: null,
		attachedAt: null,
		heartbeatAt: 0,
	});
}

function removeFileQuietly(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// Best-effort cleanup of transient lease/runtime files.
	}
}

type LeaseAcquireResult =
	| {
			readonly acquired: true;
			readonly lease: ActiveLeaseRecord;
			readonly fencedStale: boolean;
			readonly staleViewerChild: OwnerIdentity | null;
	  }
	| { readonly acquired: false; readonly holderPid: number; readonly fencingSeq: number };

async function acquireRemoteTabLease(ref: string): Promise<LeaseAcquireResult> {
	const leasePath = leasePathFor(ref);
	return withStateFileLock(
		leasePath,
		() => {
			const existing = readLeaseUnsafe(ref);
			const nowMs = Date.now();
			if (existing !== null && isLeaseLive(existing, nowMs) && existing.holder !== null) {
				return { acquired: false, holderPid: existing.holder.pid, fencingSeq: existing.fencingSeq };
			}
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

async function recordViewerChildOnLease(
	ref: string,
	clientId: string,
	fencingSeq: number,
	childPid: number,
): Promise<void> {
	const leasePath = leasePathFor(ref);
	const childIdentity: OwnerIdentity = {
		...ownerIdentity(),
		pid: childPid,
		birthToken: processBirthToken(childPid),
	};
	await withStateFileLock(
		leasePath,
		() => {
			const current = readLeaseUnsafe(ref);
			if (current === null || !current.active || current.clientId !== clientId || current.fencingSeq !== fencingSeq) {
				return;
			}
			writeLeaseRecord(leasePath, { ...current, viewerChild: childIdentity });
		},
		{ timeoutMs: 2_000, note: `remote-tab viewer-child ${ref}` },
	).catch(() => {
		// Best-effort recording; lease ownership still protects against concurrent attaches.
	});
}

async function fenceStaleViewerChild(staleChild: OwnerIdentity | null): Promise<void> {
	if (staleChild === null || ownerState(staleChild) !== "alive") return;
	try {
		process.kill(staleChild.pid, "SIGTERM");
	} catch {
		return;
	}
	const deadline = Date.now() + 500;
	while (Date.now() < deadline && ownerState(staleChild) === "alive") await sleep(25);
	if (ownerState(staleChild) === "alive") {
		try {
			process.kill(staleChild.pid, "SIGKILL");
		} catch {
			// Already exited.
		}
		await sleep(25);
	}
}

async function refreshRemoteTabLease(ref: string, clientId: string, fencingSeq: number): Promise<boolean> {
	const leasePath = leasePathFor(ref);
	return withStateFileLock(
		leasePath,
		() => {
			const current = readLeaseUnsafe(ref);
			if (current === null || !current.active || current.clientId !== clientId || current.fencingSeq !== fencingSeq) {
				return false;
			}
			if (current.detachRequested) return false;
			writeLeaseRecord(leasePath, { ...current, heartbeatAt: Date.now() });
			return true;
		},
		{ timeoutMs: 2_000, note: `remote-tab heartbeat ${ref}` },
	);
}

async function releaseRemoteTabLease(ref: string, clientId: string, fencingSeq: number): Promise<boolean> {
	const leasePath = leasePathFor(ref);
	if (!existsSync(leasePath)) return false;
	return withStateFileLock(
		leasePath,
		() => {
			const current = readLeaseUnsafe(ref);
			if (current === null || !current.active || current.clientId !== clientId || current.fencingSeq !== fencingSeq) {
				return false;
			}
			const wasDeliberate = current.detachRequested === true;
			writeLeaseReleased(leasePath, current.fencingSeq);
			return wasDeliberate;
		},
		{ timeoutMs: 2_000, note: `remote-tab release ${ref}` },
	);
}

async function waitForHerdrReady(socketPath: string): Promise<boolean> {
	const deadline = Date.now() + HERDR_SERVER_READY_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if ((await herdrSocketRpc(socketPath, "ping", {}, 500)).ok) return true;
		await sleep(HERDR_SERVER_POLL_MS);
	}
	return false;
}

async function stopAndDeleteManagedHerdrSession(
	ref: string,
	herdrBinary: string,
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	const sessionName = herdrSessionNameForRef(ref);
	const cleanEnv = buildHerdrHostEnv(env);
	const stopped = await runCommandVector(herdrBinary, ["session", "stop", sessionName, "--json"], {
		baseEnv: cleanEnv,
		timeoutMs: HERDR_CLI_TIMEOUT_MS,
	}).catch(() => null);
	await runCommandVector(herdrBinary, ["session", "delete", sessionName, "--json"], {
		baseEnv: cleanEnv,
		timeoutMs: HERDR_CLI_TIMEOUT_MS,
	}).catch(() => null);
	return stopped?.exitCode === 0;
}

async function probeHerdrPane(
	ref: string,
	paneId: string,
	env: NodeJS.ProcessEnv,
): Promise<{ readonly livePid: number | null; readonly activity: RemoteTabActivity }> {
	const { api } = herdrSocketPaths(ref, env);
	const procReply = await herdrSocketRpc(api, "pane.process_info", { pane_id: paneId }, 1_500);
	if (!procReply.ok) return { livePid: null, activity: "unknown" };
	const info = asRecord(procReply.result.process_info);
	const shellPid = typeof info?.shell_pid === "number" && info.shell_pid > 0 ? info.shell_pid : null;
	const livePid = shellPid !== null && processAlive(shellPid) ? shellPid : null;
	let activity: RemoteTabActivity = "unknown";
	if (livePid !== null) {
		const agentReply = await herdrSocketRpc(api, "agent.list", {}, 1_500);
		if (agentReply.ok && Array.isArray(agentReply.result.agents)) {
			const match = agentReply.result.agents.find((entry) => asRecord(entry)?.pane_id === paneId);
			const status = asRecord(match)?.agent_status;
			if (status === "idle" || status === "working" || status === "blocked" || status === "unknown") {
				activity = status;
			}
		}
	}
	return { livePid, activity };
}

interface ManagedHerdrSession {
	readonly ref: string;
	readonly name: string;
	readonly running: boolean;
}

async function listManagedHerdrSessions(herdrBinary: string, env: NodeJS.ProcessEnv): Promise<ManagedHerdrSession[]> {
	const result = await runCommandVector(herdrBinary, ["session", "list", "--json"], {
		baseEnv: buildHerdrHostEnv(env),
		timeoutMs: HERDR_CLI_TIMEOUT_MS,
	}).catch(() => null);
	if (result === null || result.exitCode !== 0) return [];
	try {
		const parsed = asRecord(JSON.parse(result.stdout));
		if (!Array.isArray(parsed?.sessions)) return [];
		const managed: ManagedHerdrSession[] = [];
		for (const item of parsed.sessions) {
			const rec = asRecord(item);
			if (typeof rec?.name !== "string") continue;
			const ref = refFromHerdrSessionName(rec.name);
			if (ref !== null) managed.push({ ref, name: rec.name, running: rec.running === true });
		}
		return managed;
	} catch {
		return [];
	}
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
	safeResourceWrite(launcherPath, `#!/bin/sh\nexec ${launchArgv.map(shellQuote).join(" ")}\n`, {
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

	const cleanupPartial = async (): Promise<void> => {
		await stopAndDeleteManagedHerdrSession(ref, herdrBinary, env);
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of failed creation dir.
		}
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

		if (!(await waitForHerdrReady(sockets.api))) {
			await cleanupPartial();
			return failCreate("failed", `herdr server for ${herdrSession} did not become ready`);
		}

		const created = await herdrSocketRpc(sockets.api, "workspace.create", {
			cwd: validated.cwd,
			label: ref,
			focus: true,
		});
		const paneId = created.ok ? asRecord(created.result.root_pane)?.pane_id : null;
		if (!created.ok || typeof paneId !== "string") {
			await cleanupPartial();
			return failCreate(
				"failed",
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
		if (paneInfo.livePid === null) {
			await cleanupPartial();
			return failCreate("failed", `managed session ${ref} exited before startup completed`);
		}

		writeMetadata({
			version: REMOTE_TAB_PROTOCOL_VERSION,
			ref,
			herdrSession,
			paneId,
			cwd: validated.cwd,
			...(validated.memberId !== undefined ? { memberId: validated.memberId } : {}),
			ownerPid: paneInfo.livePid,
			ownerBirthToken: processBirthToken(paneInfo.livePid),
			createdAt: new Date().toISOString(),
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
			livePid: paneInfo.livePid,
			status: "detached",
		};
	} catch (error) {
		await cleanupPartial();
		return failCreate("failed", error instanceof Error ? error.message : String(error));
	}
}

/**
 * Inspect one managed remote-tab ref, distinguishing `attached`, `detached`,
 * `ended`, and `unknown`. Never creates a session.
 */
export async function inspectRemoteTabHostSession(
	ref: string,
	options: { readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabStatusReport> {
	const identity = hostIdentity();
	const env = options.env ?? process.env;
	if (!isSafeRemoteTabRef(ref)) return statusReport(identity, ref, "unknown", { reason: "invalid-ref" });
	const meta = readMetadata(ref);
	if (meta === null) return statusReport(identity, ref, "unknown", { reason: "not-found" });
	if (meta.state === "ended") return statusReport(identity, ref, "ended", { meta });
	const probe = await probeHerdrPane(ref, meta.paneId, env);
	if (probe.livePid === null) {
		const endedAt = new Date().toISOString();
		writeMetadata({ ...meta, state: "ended", endedAt });
		return statusReport(identity, ref, "ended", { meta, endedAt });
	}
	const lease = readLeaseUnsafe(ref);
	const activeLease = lease !== null && isLeaseLive(lease) ? lease : null;
	return statusReport(identity, ref, activeLease !== null ? "attached" : "detached", {
		meta,
		livePid: probe.livePid,
		viewerPid: activeLease?.holder?.pid ?? null,
		fencingSeq: activeLease?.fencingSeq ?? null,
		activity: probe.activity,
		endedAt: null,
	});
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
	const status = await inspectRemoteTabHostSession(ref, { env });
	if (status.status === "unknown") {
		return {
			ok: false,
			outcome: "unknown",
			exitCode: REMOTE_TAB_EXIT_CODES.unknown,
			ref,
			error: `remote tab '${ref}' is unknown`,
		};
	}
	if (status.status === "ended" || status.herdrSession === null || status.paneId === null) {
		return {
			ok: false,
			outcome: "ended",
			exitCode: REMOTE_TAB_EXIT_CODES.ended,
			ref,
			error: `remote tab '${ref}' has ended`,
		};
	}

	const leaseResult = await acquireRemoteTabLease(ref);
	if (!leaseResult.acquired) {
		return {
			ok: false,
			outcome: "busy",
			exitCode: REMOTE_TAB_EXIT_CODES.busy,
			ref,
			holderPid: leaseResult.holderPid,
			fencingSeq: leaseResult.fencingSeq,
			error: `remote tab '${ref}' is already attached by pid ${leaseResult.holderPid}`,
		};
	}
	const { lease, fencedStale, staleViewerChild } = leaseResult;
	const reply = (
		ok: boolean,
		outcome: RemoteTabAttachResult["outcome"],
		exitCode: number,
		error?: string,
	): RemoteTabAttachResult => ({
		ok,
		outcome,
		exitCode,
		ref,
		fencingSeq: lease.fencingSeq,
		...(error !== undefined ? { error } : {}),
	});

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

	let fenced = false;
	let signalReceived: NodeJS.Signals | null = null;

	const child = spawn(herdrBinary, attachArgs, { env: childEnv, stdio: "inherit" });
	if (child.pid !== undefined) void recordViewerChildOnLease(ref, lease.clientId, lease.fencingSeq, child.pid);

	const stopViewerChild = (): void => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
	};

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

	const childExit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(
		(resolveExit) => {
			child.once("error", (error) => resolveExit({ code: null, signal: null, error }));
			child.once("exit", (code, signal) => resolveExit({ code, signal }));
		},
	);

	clearInterval(heartbeat);
	process.off("SIGTERM", onTerm);
	process.off("SIGHUP", onHup);

	const deliberateDetach = await releaseRemoteTabLease(ref, lease.clientId, lease.fencingSeq).catch(() => false);
	if (childExit.error !== undefined) {
		return reply(false, "failed", REMOTE_TAB_EXIT_CODES.failed, childExit.error.message);
	}

	const after = await inspectRemoteTabHostSession(ref, { env });
	if (after.status === "ended") {
		await stopAndDeleteManagedHerdrSession(ref, herdrBinary, env);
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
	if (childExit.code === 0 && childExit.signal === null) return reply(true, "detached", REMOTE_TAB_EXIT_CODES.ok);
	return reply(
		false,
		"viewer-dropped",
		REMOTE_TAB_EXIT_CODES.viewerDropped,
		`viewer exited (${childExit.signal ?? childExit.code ?? "unknown"}) while host session remains live`,
	);
}

/**
 * Deliberately detach any active viewer on `ref`, leaving the owned host session
 * running untouched (`status: "detached"`).
 */
export async function detachRemoteTabHostSession(
	ref: string,
	options: { readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabActionResult> {
	const env = options.env ?? process.env;
	const status = await inspectRemoteTabHostSession(ref, { env });
	if (status.status === "unknown" || status.status === "ended") {
		return { ok: false, ref, status: status.status, livePid: null, error: `remote tab '${ref}' is ${status.status}` };
	}

	const leasePath = leasePathFor(ref);
	let targetPid: number | null = null;
	if (existsSync(leasePath)) {
		await withStateFileLock(
			leasePath,
			() => {
				const current = readLeaseUnsafe(ref);
				if (current === null || !current.active) return;
				if (isLeaseLive(current) && current.holder !== null) {
					targetPid = current.holder.pid;
					writeLeaseRecord(leasePath, { ...current, detachRequested: true });
				} else {
					writeLeaseReleased(leasePath, current.fencingSeq);
				}
			},
			{ timeoutMs: 2_000, note: `remote-tab detach ${ref}` },
		);
	}

	if (targetPid !== null && targetPid !== process.pid) {
		try {
			process.kill(targetPid, "SIGTERM");
		} catch {
			// Viewer already exited.
		}
		const deadline = Date.now() + DETACH_WAIT_MS;
		while (Date.now() < deadline && existsSync(leasePath)) {
			const current = readLeaseUnsafe(ref);
			if (current === null || !isLeaseLive(current)) break;
			await sleep(40);
		}
		if (existsSync(leasePath)) {
			await withStateFileLock(
				leasePath,
				() => {
					const current = readLeaseUnsafe(ref);
					if (current?.active && !isLeaseLive(current)) {
						writeLeaseReleased(leasePath, current.fencingSeq);
					}
				},
				{ timeoutMs: 2_000, note: `remote-tab detach-clean ${ref}` },
			).catch(() => {
				// Best-effort stale lease cleanup.
			});
		}
	}

	const after = await inspectRemoteTabHostSession(ref, { env });
	return { ok: true, ref, status: after.status, livePid: after.livePid };
}

/**
 * Explicitly end a managed remote-tab session: detach any viewer, stop and delete
 * only its private `pc-<ref>` herdr session, and write an `ended` tombstone so
 * stale references report `ended` rather than `unknown` or creating duplicates.
 */
export async function endRemoteTabHostSession(
	ref: string,
	options: { readonly herdrBinary?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabActionResult> {
	const env = options.env ?? process.env;
	const herdrBinary = options.herdrBinary ?? "herdr";
	if (!isSafeRemoteTabRef(ref)) {
		return { ok: false, ref, status: "unknown", livePid: null, error: `invalid remote-tab ref '${ref}'` };
	}
	const meta = readMetadata(ref);
	const herdrSessions = await listManagedHerdrSessions(herdrBinary, env);
	const matchedHerdr = herdrSessions.find((entry) => entry.ref === ref) ?? null;
	if (meta === null && matchedHerdr === null) {
		return { ok: false, ref, status: "unknown", livePid: null, error: `remote tab '${ref}' is unknown` };
	}

	if (meta !== null && meta.state === "live") await detachRemoteTabHostSession(ref, { env });
	await stopAndDeleteManagedHerdrSession(ref, herdrBinary, env);

	const dir = remoteTabDir(ref, false);
	removeFileQuietly(join(dir, "lease.json"));
	removeFileQuietly(join(dir, "launch.sh"));
	removeFileQuietly(join(dir, "herdr.toml"));
	if (meta !== null) writeMetadata({ ...meta, state: "ended", endedAt: meta.endedAt ?? new Date().toISOString() });
	return { ok: true, ref, status: "ended", livePid: null };
}

async function listManagedRemoteTabsWithHerdr(
	herdrBinary: string,
	env: NodeJS.ProcessEnv,
): Promise<{ entries: RemoteTabOrphanEntry[]; herdrByRef: Map<string, ManagedHerdrSession> }> {
	const refs = new Set<string>();
	const root = remoteTabsRoot(false);
	if (existsSync(root)) {
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (entry.isDirectory() && isSafeRemoteTabRef(entry.name)) refs.add(entry.name);
		}
	}
	const herdrSessions = await listManagedHerdrSessions(herdrBinary, env);
	const herdrByRef = new Map(herdrSessions.map((entry) => [entry.ref, entry]));
	for (const session of herdrSessions) refs.add(session.ref);

	const entries: RemoteTabOrphanEntry[] = [];
	for (const ref of [...refs].sort()) {
		const status = await inspectRemoteTabHostSession(ref, { env });
		const herdrSession = status.herdrSession ?? herdrSessionNameForRef(ref);
		const orphan =
			status.status === "detached" || ((status.status === "unknown" || status.status === "ended") && herdrByRef.has(ref));
		entries.push({
			ref,
			herdrSession,
			status: status.status,
			orphan,
			livePid: status.livePid,
			viewerPid: status.viewerPid,
			cwd: status.cwd,
			activity: status.activity,
			createdAt: status.createdAt,
		});
	}
	return { entries, herdrByRef };
}

/**
 * List PanCode-managed remote-tab sessions and managed orphans only. Unrelated
 * user herdr sessions (such as `default` or custom names) are never included.
 */
export async function listManagedRemoteTabs(
	options: { readonly herdrBinary?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabOrphanEntry[]> {
	return (await listManagedRemoteTabsWithHerdr(options.herdrBinary ?? "herdr", options.env ?? process.env)).entries;
}

/**
 * Clean up dead/ended/stopped PanCode-managed remote-tab orphans without ever
 * pruning a live owner or touching unrelated herdr sessions.
 */
export async function cleanupManagedRemoteTabs(
	options: { readonly herdrBinary?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<RemoteTabCleanupResult> {
	const env = options.env ?? process.env;
	const herdrBinary = options.herdrBinary ?? "herdr";
	const { entries, herdrByRef } = await listManagedRemoteTabsWithHerdr(herdrBinary, env);

	const removedRefs: string[] = [];
	const stoppedSessions: string[] = [];
	const preservedLiveRefs: string[] = [];

	for (const entry of entries) {
		if (entry.status === "attached" || entry.status === "detached") {
			preservedLiveRefs.push(entry.ref);
			continue;
		}
		const herdrEntry = herdrByRef.get(entry.ref);
		if (herdrEntry !== undefined) {
			// An untracked running `pc-<ref>` without metadata may still own a live pane; check before stopping.
			if (entry.status === "unknown" && herdrEntry.running) {
				const { api } = herdrSocketPaths(entry.ref, env);
				const panes = await herdrSocketRpc(api, "pane.list", {}, 1_500);
				if (panes.ok && Array.isArray(panes.result.panes) && panes.result.panes.length > 0) {
					preservedLiveRefs.push(entry.ref);
					continue;
				}
			}
			const stopped = await stopAndDeleteManagedHerdrSession(entry.ref, herdrBinary, env);
			if (stopped || herdrEntry.running) stoppedSessions.push(entry.herdrSession);
		}
		const dir = remoteTabDir(entry.ref, false);
		if (existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
			removedRefs.push(entry.ref);
		}
	}

	return { removedRefs, stoppedSessions, preservedLiveRefs };
}
