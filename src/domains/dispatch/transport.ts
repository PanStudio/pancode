// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Worker transport ladder.
 *
 * One interface, one wire protocol: a WorkerSpec JSON line into the worker's
 * stdin, NDJSON events out of its stdout, stderr tail for diagnostics. The
 * `local` tier is today's subprocess fork; the `ssh` tier launches the same
 * worker entry on a remote host over an SSH-tunneled channel.
 *
 * Single-Host SSH Recovery v1 (#41) invariants:
 *   - One admitted worker, one immutable delivery (`deliveryId`), and one
 *     durable home owner (`runs/<runId>/recovery.claim`).
 *   - `delivery.json` (`prepared -> admitting`) is durably fsynced strictly
 *     BEFORE sending `admit` (0 model calls on pre-sync or attestation refusal).
 *   - Every incoming encrypted record is authenticated and staged durably
 *     before advancing cursors or forwarding to event/control consumers.
 *   - A disconnected SSH link is a lost transport, never a failed execution
 *     or deletion authority: NEVER sends `attach_ack`, NEVER deletes remote
 *     spools from `transport.ts`, and NEVER kills/relaunches on link loss.
 *   - Deletion authority belongs exclusively to `delivery.sendSignedReceipt()`
 *     after local verification, settlement, and disk-verified sealing.
 */

import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { AI_AGENT_NAME } from "../../core/agent-environment.js";
import { type RunCommandVectorOptions, runCommandVector } from "../../core/safe-exec.js";
import { shellQuote } from "../../core/shell-quote.js";
import { pancodeStateDir } from "../../core/xdg.js";
import {
	type AttachHandshakeRequest,
	canonicalDeliveryJson,
	type DeliveryKeys,
	type DeliveryRecordWireFrame,
	type DeliveryStatusResponse,
	deriveDeliveryKeys,
	type FinalSpoolMeta,
	generateReceiptKeyPair,
	maskDeliveryDiagnostics,
	parseDeliveryStatusResponse,
	parseReceiptConfirmedResponse,
	parseStrictJsonObject,
	type ReceiptConfirmedResponse,
	SHA256_HEX_RE,
	verifyReceiptConfirmMac,
	verifyStatusMac,
} from "../../lib/worker-wire/delivery-codec.js";
import {
	type WorkerAttestation,
	type WorkerGrantRequestFrame,
	type WorkerHookRequest,
	workerSpecDigest,
} from "../../lib/worker-wire/protocol.js";
import { validWorkerProcessId, type WorkerSpec } from "../../lib/worker-wire/spec-contract.js";
import {
	markDeliveryControlConsumed,
	markDeliveryControlExecuting,
	readPendingDeliveryControls,
	recordDeliveryControlAnswer,
	recordDeliveryControlRequest,
} from "./delivery-controls.js";
import { deliverSignedHomeReceipt } from "./delivery-receipt.js";
import { reconstructContiguousCursors, stageAndVerifyFinalMeta, stageDeliveryRecord } from "./delivery-stage.js";
import {
	acquireDeliveryClaim,
	type DeliveryClaimHandle,
	type HomeDeliveryHostSnapshot,
	type HomeDeliveryOptions,
	type HomeDeliveryRecord,
	type HomeRecoverySeed,
	homeDeliveryPaths,
	initializeHomeDelivery,
	readHomeDeliveryRecord,
	releaseDeliveryClaim,
	resolveHomeDeliveryIo,
	updateHomeDeliveryRecord,
	verifyDeliveryClaim,
	wrapHomeToken,
} from "./delivery-state.js";
import { syncDeliveryStatusSnapshot } from "./delivery-status.js";
import type { RemoteOrphanTarget } from "./orphan-recovery.js";
import {
	nextRemoteWorkerState,
	type RemoteWorkerEvent,
	type RemoteWorkerState,
	remoteEndFacts,
	SSH_ANSWER_BOUND_MS,
} from "./remote-worker-state.js";
import type { RunLimits } from "./run-limits.js";
import type { RunHostIdentity } from "./types.js";
import {
	type DeliveryRecordStageOutcome,
	type SpawnedWorker,
	type SpawnedWorkerDeliveryHandle,
	type SpawnedWorkerResult,
	type SshDeliverySpawnContext,
	spawnWorkerProcess,
	type VerifiedDeliverySnapshot,
	type WorkerProcessOptions,
} from "./worker-spawn.js";
import { buildWorkReturnPolicy } from "./worker-spec.js";

export type WorkerTransportKind = "local" | "ssh";

/**
 * What a placement hands a transport: every process option except the env,
 * which each transport owns. This is derived from WorkerProcessOptions rather
 * than restated, because a restated subset is how a placed worker's
 * ledger callback went missing.
 */
export type WorkerTransportSpawnOptions = Omit<WorkerProcessOptions, "env" | "admitClock">;

export interface WorkerTransport {
	readonly kind: WorkerTransportKind;
	readonly host: RunHostIdentity;
	spawn(spec: WorkerSpec, opts?: WorkerTransportSpawnOptions): SpawnedWorker;
}

/** Connection facts for one SSH-reachable fleet host. */
export interface SshHostEndpoint {
	id: string;
	host: string;
	user?: string;
	port?: number;
	identityFile?: string;
	/**
	 * Remote worker-entry invocation. Defaults to `pancode worker`, which requires
	 * a version-matched pancode on the remote PATH (the doctor fleet preflight
	 * verifies both).
	 */
	pancodeEntry?: string;
	pancodeVersionCommand?: string;
	/**
	 * Residency posture projected into the remote worker's connection lifecycle.
	 * Defaults to "observe": remote workers must never evict models resident on
	 * their host. "manage" is an explicit per-host opt-in.
	 */
	residency?: "observe" | "manage";
	connectTimeoutSec?: number;
	/**
	 * Operator-declared capability labels for this host, exported to the remote
	 * worker so its announcement attests the configured labels alongside the
	 * resource values it observes.
	 */
	labels?: ReadonlyArray<string>;
}

export interface SshTransportOptions {
	/** ssh client binary; contract tests substitute a fake shim. */
	sshBinary?: string;
	shutdownGraceMs?: number;
	/** Total reconnect budget after a post-announce SSH drop before returning (default 5 min). */
	reconnectBudgetMs?: number;
	/** Initial reconnect backoff delay in ms (default 1000 ms). */
	reconnectInitialDelayMs?: number;
	/** Maximum reconnect backoff delay in ms (default 30000 ms). */
	reconnectMaxDelayMs?: number;
	/** Override home state directory for isolated testing. Defaults to `pancodeStateDir()`. */
	stateDir?: string;
	/** Injectable IO, fault, and clock hooks for home delivery persistence. */
	deliveryOptions?: HomeDeliveryOptions;
	/** Optional preflight-pinned remote machine fingerprint checked before admission. */
	pinnedMachineFingerprint?: string | null;
	/** Optional preflight-pinned SSH host key fingerprint recorded in `delivery.json`. */
	pinnedHostKeyFingerprint?: string | null;
}

export const LOCAL_HOST_ID = "local";

export function localHostIdentity(): RunHostIdentity {
	return { id: LOCAL_HOST_ID, kind: "local" };
}

const DEFAULT_SSH_CONNECT_TIMEOUT_SEC = 10;
const DEFAULT_SSH_SERVER_ALIVE_INTERVAL_SEC = 15;
const DEFAULT_SSH_SERVER_ALIVE_COUNT_MAX = 3;
/**
 * Goes before the other arguments, since ssh keeps the first value of an option. ssh ends a silent link after
 * interval * (count + 1), 9 s here: a detachable worker's link must end before the heartbeat watchdog
 * (`DEFAULT_HEARTBEAT_SPEC`, 15 s) takes the silence for a dead worker, because a lost link reconnects and a dead
 * worker is stopped.
 */
const DETACHABLE_LINK_ALIVE = ["-o", "ServerAliveInterval=3", "-o", "ServerAliveCountMax=2"];
/** Well above the time a silent link takes to end, so a frame sent before that had arrived. */
const RESEND_WINDOW_MS = 30_000;
const DEFAULT_REMOTE_PANCODE_ENTRY = "pancode worker";
const DEFAULT_RECONNECT_BUDGET_MS = 5 * 60_000;
const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const ATTACH_EXIT_REFUSED = 2;
const ATTACH_EXIT_CONFLICT = 3;
const ATTACH_EXIT_STALE = 75;
const ATTACH_EXIT_SPOOL_GONE = 76;
const ATTACH_EXIT_UNEXPECTED = 77;
const ATTACH_EXIT_EXPIRED = 78;
const ZERO_SHA256_HEX = "0".repeat(64);
const DEFAULT_FALLBACK_RUN_LIMITS: RunLimits = {
	version: 1,
	context: { workShare: 0.75, noteShare: 0.65 },
	time: { wallMs: 0, deadlineAt: 0, handbackAt: 0, responseMs: 0 },
	tools: { ceiling: 0 },
	retries: { max: 0 },
	refusals: 0,
	depth: 1,
};

function validDigestOrZero(digest: unknown): string {
	return typeof digest === "string" && SHA256_HEX_RE.test(digest) ? digest : ZERO_SHA256_HEX;
}

/** OpenSSH stderr messages that establish a transport/link drop rather than a remote command signal exit. */
const SSH_LINK_LOSS_STDERR =
	/^(?!\[worker\]|kex_exchange_identification:)(?!.*no matching host key)(?:.*\b(?:timeout,\s*server\b.*not responding|closed by remote host|broken pipe|connection reset|software caused connection abort|connection timed out|operation timed out|connection closed by|connection to \S+(?:\s+port\s+\d+)?\s+(?:closed|timed out)|network is unreachable|network is down|host is down|host is unreachable|no route to host|packet_write_wait|ssh_packet_write_poll|ssh_dispatch_run_fatal|corrupted mac|mux_client_read_packet)|disconnected from\b)/iu;

function isSshLinkLossStderr(stderrTail: string | undefined): boolean {
	if (!stderrTail) return false;
	for (const rawLine of stderrTail.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (line.length === 0) continue;
		if (line.startsWith("[worker]")) continue;
		if (SSH_LINK_LOSS_STDERR.test(line)) return true;
	}
	return false;
}

function remoteEnvAssignments(host: SshHostEndpoint): string {
	const labels = (host.labels ?? []).map((label) => label.trim()).filter((label) => label.length > 0);
	const labelAssignment = labels.length > 0 ? ` PANCODE_WORKER_LABELS=${shellQuote(labels.join(","))}` : "";
	return `AI_AGENT=${AI_AGENT_NAME} PANCODE_WORKER_PGID=$$${labelAssignment}`;
}

type ConnectionLifecycle = NonNullable<WorkerSpec["connection"]["lifecycle"]>;

function resolveSshConnectionLifecycle(
	residency: SshHostEndpoint["residency"],
	connectionLifecycle: WorkerSpec["connection"]["lifecycle"],
): ConnectionLifecycle {
	return connectionLifecycle === "user-managed" || residency !== "manage" ? "user-managed" : "pancode-managed";
}

function workerSpecForSshHost(
	host: SshHostEndpoint,
	spec: WorkerSpec,
	detach?: NonNullable<WorkerSpec["detach"]>,
): WorkerSpec {
	// A dev-root owner token means nothing on another host's registry and must not leave this machine.
	const { devRootOwner: _local, ...portable } = spec;
	return {
		...portable,
		...(detach !== undefined ? { detach } : {}),
		connection: {
			...spec.connection,
			lifecycle: resolveSshConnectionLifecycle(host.residency, spec.connection.lifecycle),
		},
	};
}

function remoteWorkerEntry(host: SshHostEndpoint): string {
	return host.pancodeEntry?.trim() || DEFAULT_REMOTE_PANCODE_ENTRY;
}

function buildRemoteWorkerCommand(host: SshHostEndpoint, cwd: string): string {
	return `cd ${shellQuote(cwd)} && exec env ${remoteEnvAssignments(host)} ${remoteWorkerEntry(host)}`;
}

/** `tty` is for a tab a person looks at (`host-tab.ts`); every worker and control channel stays a byte pipe. */
export function buildSshArgs(host: SshHostEndpoint, remoteCommand: string, tty = false): string[] {
	if (host.host.length === 0 || /[\p{Cc}\s]/u.test(host.host)) {
		throw new Error("ssh endpoint host must be non-empty without control characters or whitespace");
	}
	const connectTimeout = host.connectTimeoutSec ?? DEFAULT_SSH_CONNECT_TIMEOUT_SEC;
	const args: string[] = [
		"-o",
		"BatchMode=yes",
		"-o",
		`ConnectTimeout=${connectTimeout}`,
		"-o",
		`ServerAliveInterval=${DEFAULT_SSH_SERVER_ALIVE_INTERVAL_SEC}`,
		"-o",
		`ServerAliveCountMax=${DEFAULT_SSH_SERVER_ALIVE_COUNT_MAX}`,
		tty ? "-t" : "-T",
	];
	if (host.port !== undefined) args.push("-p", String(host.port));
	if (host.identityFile) args.push("-i", host.identityFile);
	if (host.user) args.push("-l", host.user);
	args.push("--", host.host, remoteCommand);
	return args;
}

/**
 * For a link that must notice its own loss, and for a call that may follow one. With `ControlMaster` in the person's
 * ssh config, ssh is a client of a shared connection: it ignores its own ServerAlive settings, and a call made after
 * the loss waits on the lost connection. Every other short call has its own time limit and may share.
 */
export function buildOwnSshArgs(host: SshHostEndpoint, remoteCommand: string): string[] {
	const args = buildSshArgs(host, remoteCommand);
	// A silent loss of a shared connection is noticed late, as it was before PanCode had a connection of its own.
	return sharedLoginHosts.has(loginKey(host)) ? args : ["-o", "ControlPath=none", ...args];
}

/** Hosts that refused PanCode a login, as one behind a second factor does, but serve it over the person's connection. */
const sharedLoginHosts = new Set<string>();

function loginKey(host: SshHostEndpoint): string {
	return JSON.stringify([host.user, host.host, host.port, host.identityFile]);
}

/** ssh's own words before it runs anything on the host, so the refused call can be repeated. */
export function isRefusedLogin(exitCode: number | null, stderr = ""): boolean {
	return exitCode === 255 && stderr.includes(": Permission denied (");
}

/**
 * After a refused login: whether the person has a shared connection to this host open, which then serves it for the
 * life of this process. ssh answers that on this machine, so asking logs in nowhere.
 */
export async function sharedLoginOpen(host: SshHostEndpoint, sshBinary = "ssh"): Promise<boolean> {
	const open = await runCommandVector(sshBinary, ["-O", "check", ...buildSshArgs(host, "")], {
		timeoutMs: SSH_ANSWER_BOUND_MS,
		baseEnv: process.env,
	}).then(
		(check) => check.exitCode === 0,
		() => false,
	);
	if (open) sharedLoginHosts.add(loginKey(host));
	return open;
}

/** Make a call that builds its arguments with {@link buildOwnSshArgs}, once more if only the shared login serves it. */
export async function withSharedLogin<T extends { exitCode: number | null; stderr?: string; stderrTail?: string }>(
	host: SshHostEndpoint,
	sshBinary: string,
	call: () => Promise<T>,
): Promise<T> {
	const own = !sharedLoginHosts.has(loginKey(host));
	const result = await call();
	const refused = own && isRefusedLogin(result.exitCode, result.stderr ?? result.stderrTail);
	return refused && (await sharedLoginOpen(host, sshBinary)) ? call() : result;
}

/** One bounded call on a login of its own, with the person's environment, so that their ssh agent answers for it. */
export function runOwnSsh(
	host: SshHostEndpoint,
	sshBinary: string,
	remoteCommand: string,
	options: RunCommandVectorOptions,
) {
	return withSharedLogin(host, sshBinary, () =>
		runCommandVector(sshBinary, buildOwnSshArgs(host, remoteCommand), {
			timeoutMs: SSH_ANSWER_BOUND_MS,
			baseEnv: process.env,
			...options,
		}),
	);
}

function runSshControl(
	sshBinary: string,
	host: SshHostEndpoint,
	remoteCommand: string,
	label: string,
	input?: string,
): Promise<string | null> {
	return runOwnSsh(host, sshBinary, remoteCommand, {
		maxOutputBytes: 4096,
		killGraceMs: 200,
		...(input !== undefined ? { input } : {}),
	}).then(
		(result) =>
			result.exitCode === 0 && !result.timedOut && !result.cleanupIncomplete ? null : `${label} could not be completed`,
		() => `${label} channel could not be started`,
	);
}

const SAFE_CUSTOM_WORKER_ENTRY_RE = /^[A-Za-z0-9/._+@-]+(?: [A-Za-z0-9/._+@-]+)* worker$/u;
const SAFE_ABS_WORKER_ENTRY_RE = /^\/[A-Za-z0-9/._+@-]+ worker$/u;

function workerIdentityCheck(entry: string): string {
	const checks = [`case "$cmd" in *pancode-worker*|*pancode*worker*|*worker/entry.*) ok=1 ;; esac`];
	if (SAFE_CUSTOM_WORKER_ENTRY_RE.test(entry)) {
		checks.push(`[ "$cmd" = ${shellQuote(entry)} ] && ok=1`);
		const absEntry = SAFE_ABS_WORKER_ENTRY_RE.test(entry)
			? entry
			: entry.startsWith("node ") && SAFE_ABS_WORKER_ENTRY_RE.test(entry.slice(5))
				? entry.slice(5)
				: null;
		if (absEntry !== null) {
			checks.push(`case "\${cmd%% *}" in node|/*/node) [ "\${cmd#* }" = ${shellQuote(absEntry)} ] && ok=1 ;; esac`);
		}
	}
	return `ok=0; ${checks.join("; ")}; [ "$ok" -eq 1 ] || refuse`;
}

/** Terminate a remote worker process group over SSH (TERM with bounded grace, then KILL). Returns null on verified exit. */
export function killRemoteWorkerGroup(
	host: SshHostEndpoint,
	pid: number | null,
	processGroupId: number | null,
	sshBinary = "ssh",
	attestedHost?: string,
): Promise<string | null> {
	if (
		(processGroupId !== null && validWorkerProcessId(processGroupId) === null) ||
		(pid !== null && validWorkerProcessId(pid) === null)
	) {
		return Promise.resolve("remote worker cleanup refused: invalid remote pid or process group");
	}
	const target = processGroupId !== null ? -processGroupId : pid;
	if (target === null) return Promise.resolve(null);
	const checkPid = pid ?? processGroupId;
	const script = [
		// A worker that ends by itself while this runs is gone, not refused; the pause lets its parent reap it.
		`refuse() { sleep 1; kill -0 ${target} 2>/dev/null || exit 0; exit 1; }`,
		// An address may lead to another machine than the worker's, and there the process is always missing.
		...(attestedHost === undefined ? [] : [`[ "$(uname -n)" = ${shellQuote(attestedHost)} ] || exit 1`]),
		`kill -0 ${target} 2>/dev/null || exit 0`,
		`cmd=$(tr '\\0' ' ' 2>/dev/null </proc/${checkPid}/cmdline || ps -ww -p ${checkPid} -o args= 2>/dev/null) || refuse`,
		`cmd=\${cmd#"\${cmd%%[! ]*}"}; cmd=\${cmd%"\${cmd##*[! ]}"}`,
		workerIdentityCheck(remoteWorkerEntry(host)),
		// pgrep answers 1 for no commands; any other failure leaves them unknown.
		`kids=$(pgrep -P ${checkPid} 2>/dev/null); [ $? -le 1 ] || kids=unknown`,
		`kill -TERM ${target} 2>/dev/null || refuse`,
		`for attempt in 1 2 3; do kill -0 ${target} 2>/dev/null || exit 0; sleep 1; done`,
		// A worker that ignored TERM did not end its commands either, and each of them leads its own group.
		`kill -KILL ${target} 2>/dev/null; [ "$kids" != unknown ] || exit 1`,
		`for kid in $kids; do kill -KILL -$kid 2>/dev/null; done; sleep 1`,
		`for kid in $kids; do kill -0 -$kid 2>/dev/null && exit 1; done; kill -0 ${target} 2>/dev/null && exit 1; exit 0`,
	].join("; ");
	// sshd hands the command to the login shell, and zsh does not split `$kids`.
	return runSshControl(sshBinary, host, `exec sh -c ${shellQuote(script)}`, "remote worker cleanup");
}

/** Reap an abandoned legacy remote SSH worker through `pancode worker --reap` (refuses v1 deliveries). */
export function reapRemoteOrphan(
	host: SshHostEndpoint,
	orphan: RemoteOrphanTarget,
	sshBinary = "ssh",
): Promise<string | null> {
	const input = `${JSON.stringify({ type: "reap", runId: orphan.runId, pid: orphan.pid, processGroupId: orphan.processGroupId })}\n`;
	return runSshControl(sshBinary, host, `exec ${remoteWorkerEntry(host)} --reap`, "remote orphan reap", input);
}

async function invokeSshAttachSingleResponse(
	host: SshHostEndpoint,
	request: Extract<AttachHandshakeRequest, { type: "receipt" | "status" }>,
	sshBinary: string,
	label: string,
): Promise<Record<string, unknown>> {
	const result = await runOwnSsh(host, sshBinary, `exec ${remoteWorkerEntry(host)} --attach`, {
		input: `${canonicalDeliveryJson(request)}\n`,
		maxOutputBytes: 16 * 1024,
		killGraceMs: 200,
	});
	if (result.timedOut) {
		throw new Error(`${label} timed out contacting pinned host '${host.id}'`);
	}
	if (result.cleanupIncomplete || result.exitCode !== 0) {
		const detail = maskDeliveryDiagnostics(result.stderr || `exit ${String(result.exitCode)}`, [request.token]);
		throw new Error(`${label} failed on host '${host.id}': ${detail}`);
	}
	const lines = result.stdout
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.length !== 1) {
		throw new Error(`${label} returned ${lines.length} NDJSON lines (expected 1)`);
	}
	return parseStrictJsonObject(lines[0] as string, label);
}

/**
 * Send one signed Ed25519 home receipt over pinned SSH via `exec <entry> --attach`
 * and verify the authenticated `receipt_confirmed` response MAC.
 */
export async function sendSshDeliveryReceipt(
	host: SshHostEndpoint,
	request: Extract<AttachHandshakeRequest, { type: "receipt" }>,
	sshBinary = "ssh",
): Promise<ReceiptConfirmedResponse> {
	const obj = await invokeSshAttachSingleResponse(host, request, sshBinary, "ssh delivery receipt");
	const confirmed = parseReceiptConfirmedResponse(obj, "receipt_confirmed");
	const keys = deriveDeliveryKeys(request.token, request.deliveryId);
	if (
		confirmed.deliveryId !== request.deliveryId ||
		confirmed.root !== request.receipt.root ||
		!verifyReceiptConfirmMac(keys.metaMac, confirmed)
	) {
		throw new Error("ssh delivery receipt confirmation failed MAC or identity verification");
	}
	return confirmed;
}

/**
 * Query authenticated delivery retention/completion status over pinned SSH via
 * `exec <entry> --attach` and verify the `delivery_status` response MAC.
 */
export async function querySshDeliveryStatus(
	host: SshHostEndpoint,
	request: Extract<AttachHandshakeRequest, { type: "status" }>,
	sshBinary = "ssh",
): Promise<DeliveryStatusResponse> {
	const obj = await invokeSshAttachSingleResponse(host, request, sshBinary, "ssh delivery status");
	const status = parseDeliveryStatusResponse(obj, "delivery_status");
	const keys = deriveDeliveryKeys(request.token, request.deliveryId);
	if (status.deliveryId !== request.deliveryId || !verifyStatusMac(keys.metaMac, status)) {
		throw new Error("ssh delivery status response failed MAC or identity verification");
	}
	return status;
}

interface ActiveDeliveryContext {
	readonly stateDir: string;
	readonly runId: string;
	readonly deliveryId: string;
	readonly attempt: number;
	readonly token: string;
	readonly privateKeyPem: string;
	readonly receiptPublicKey: string;
	readonly keys: DeliveryKeys;
	readonly sshSpec: WorkerSpec;
	readonly specDigest: string;
	readonly permitDigest: string;
	readonly envelopeDigest: string;
	readonly hostSnapshot: HomeDeliveryHostSnapshot;
	readonly claim: DeliveryClaimHandle;
	readonly deliveryOpts: HomeDeliveryOptions | undefined;
	readonly secretsToMask: ReadonlyArray<string>;
}

function prepareDetachableDelivery(input: {
	host: SshHostEndpoint;
	spec: WorkerSpec;
	runId: string;
	cwd: string;
	opts?: SshTransportOptions;
	deliveryContext?: SshDeliverySpawnContext;
	nowMs: number;
}): ActiveDeliveryContext {
	const { host, spec, runId, cwd, opts, deliveryContext, nowMs } = input;
	const stateDir = opts?.stateDir ?? pancodeStateDir();
	const deliveryOpts = opts?.deliveryOptions;
	const deliveryId = randomBytes(16).toString("hex");
	const token = randomBytes(32).toString("hex");
	const { publicKeyBase64: receiptPublicKey, privateKeyPem } = generateReceiptKeyPair();
	const keys = deriveDeliveryKeys(token, deliveryId);
	const attempt = deliveryContext?.attempt ?? spec.escalation?.grant?.attempt ?? 0;

	const workReturn =
		deliveryContext?.workReturn ??
		(spec.taskWorktree !== undefined && spec.envelope?.write?.mode !== "none"
			? buildWorkReturnPolicy({
					taskWorktree: spec.taskWorktree,
					writeRoots: spec.envelope.write.roots,
					protectedPaths:
						deliveryContext?.protectedPaths ?? spec.protectedArtifactState?.artifacts.map((artifact) => artifact.path) ?? [],
				})
			: undefined);
	const taskWorktree = deliveryContext?.taskWorktree ?? spec.taskWorktree;

	const detach: NonNullable<WorkerSpec["detach"]> = {
		runId,
		deliveryId,
		token,
		receiptPublicKey,
		...(workReturn !== undefined ? { workReturn } : {}),
	};
	const sshSpec = workerSpecForSshHost(host, spec, detach);
	const specDigest = workerSpecDigest(sshSpec);

	const claimResult = acquireDeliveryClaim({
		stateDir,
		runId,
		deliveryId,
		...(deliveryOpts !== undefined ? { opts: deliveryOpts } : {}),
	});
	if (!claimResult.acquired) {
		throw new Error(`SSH delivery claim unavailable for run '${runId}' (${claimResult.reason})`);
	}
	const claim = claimResult.claim;

	const hostSnapshot: HomeDeliveryHostSnapshot = {
		id: host.id,
		address: host.host,
		port: host.port ?? null,
		user: host.user ?? null,
		identityFile: host.identityFile ?? null,
		pancodeEntry: remoteWorkerEntry(host),
		hostKeyFingerprint: opts?.pinnedHostKeyFingerprint ?? null,
		machineFingerprint: opts?.pinnedMachineFingerprint ?? deliveryContext?.pinnedMachineFingerprint ?? null,
		workerCommandId: remoteWorkerEntry(host),
	};

	const projectSnapshot = deliveryContext?.project ?? {
		id: taskWorktree?.runId ?? runId,
		root: taskWorktree?.root ?? cwd,
		kind: taskWorktree !== undefined ? "git-worktree" : "workspace",
		baseline: taskWorktree?.base ?? null,
	};
	const rawLimits = deliveryContext?.limits ?? spec.limits;
	const limits: RunLimits = rawLimits?.time !== undefined ? rawLimits : DEFAULT_FALLBACK_RUN_LIMITS;
	const deadlineMs =
		rawLimits?.time !== undefined && Number.isSafeInteger(rawLimits.time.deadlineAt) && rawLimits.time.deadlineAt >= 0
			? rawLimits.time.deadlineAt
			: null;
	const sessionId = deliveryContext?.sessionId ?? spec.telemetryContext?.sessionId ?? spec.sessionId ?? null;
	const agentId =
		deliveryContext?.agentId ?? (typeof spec.agentId === "string" && spec.agentId.length > 0 ? spec.agentId : "worker");
	const settingsFingerprint = validDigestOrZero(spec.settingsFingerprint);
	const permitDigest = validDigestOrZero(spec.permit?.digest);
	const envelopeDigest = validDigestOrZero(spec.envelope?.digest);

	const initialRecord: HomeDeliveryRecord = {
		version: 1,
		runId,
		deliveryId,
		attempt,
		sessionId,
		project: projectSnapshot,
		host: hostSnapshot,
		attestation: null,
		specDigest,
		limits,
		deadlineMs,
		cancelRequested: false,
		tokenRef: "token.enc",
		keyRef: "receipt-key.pem",
		receiptPublicKey,
		stageDir: "stage",
		bulkSeq: 0,
		controlSeq: 0,
		inboxSeq: 0,
		workSeq: 0,
		seedRef: "stage/seed.enc",
		finalMetaRef: null,
		rootDigest: null,
		work: {
			policyRef: workReturn !== undefined ? "stage/return.enc" : null,
			intentRef: null,
			state: workReturn !== undefined ? "awaiting" : "none",
			unaccountedWork: null,
			unreturnedCount: null,
		},
		phase: "prepared",
		settlementDigest: null,
		sealDigest: null,
		receipt: { state: "none", root: null, confirmedAtMs: null },
		status: {
			kind: "running",
			reasonCode: null,
			nextStep: "awaiting remote worker attestation and admission",
			receivedBytes: 0,
			expectedBytes: null,
			remainingMs: null,
			remainingObservedAtMs: null,
			checks: "pending",
			safeToStop: false,
		},
		revision: 1,
	};

	const seed: HomeRecoverySeed = {
		version: 1,
		runId,
		deliveryId,
		attempt,
		sessionId,
		agentId,
		role: deliveryContext?.executionRole ?? spec.role ?? null,
		requestOrigin: deliveryContext?.origin ?? null,
		connectionId: spec.connection.id,
		runtimeId: spec.runtimeId,
		wireModelId: spec.wireModelId,
		startedAt: new Date(nowMs).toISOString(),
		cwd,
		limits,
		deadlineMs,
		cancelRequested: false,
		resultContractKind: spec.resultContract?.kind ?? null,
		checkIds: [],
		baseline: projectSnapshot.baseline,
		parentRunId: spec.telemetryContext?.parentRunId ?? null,
		settingsFingerprint,
		permitDigest,
		envelopeDigest,
	};

	try {
		const priorRecord = readHomeDeliveryRecord(stateDir, runId);
		if (
			priorRecord !== null &&
			priorRecord.phase === "incomplete" &&
			priorRecord.rootDigest === null &&
			priorRecord.finalMetaRef === null &&
			priorRecord.receipt.state === "none"
		) {
			const paths = homeDeliveryPaths(stateDir, runId);
			const io = resolveHomeDeliveryIo(deliveryOpts?.io);
			try {
				io.unlinkSync(paths.receiptKeyPath);
				io.fsyncDirSync(paths.runDir);
			} catch (unlinkErr) {
				if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkErr;
			}
		}
		const wrappedToken = wrapHomeToken({
			privateKeyPem,
			runId,
			deliveryId,
			token,
		});
		initializeHomeDelivery({
			stateDir,
			privateKeyPem,
			wrappedToken,
			record: initialRecord,
			seed,
			...(workReturn !== undefined && taskWorktree !== undefined
				? {
						workReturn: {
							version: 1,
							runId,
							deliveryId,
							policy: workReturn,
							taskWorktree: {
								root: taskWorktree.root,
								runId: taskWorktree.runId,
								path: taskWorktree.path,
								branch: taskWorktree.branch,
								base: taskWorktree.base,
								ownerToken: taskWorktree.ownerToken,
							},
						},
					}
				: {}),
			...(deliveryOpts !== undefined ? { opts: deliveryOpts } : {}),
		});
	} catch (error) {
		releaseDeliveryClaim(claim, deliveryOpts);
		throw error;
	}

	return {
		stateDir,
		runId,
		deliveryId,
		attempt,
		token,
		privateKeyPem,
		receiptPublicKey,
		keys,
		sshSpec,
		specDigest,
		permitDigest,
		envelopeDigest,
		hostSnapshot,
		claim,
		deliveryOpts,
		secretsToMask: [token, privateKeyPem],
	};
}

function totalMetaBytes(meta: FinalSpoolMeta): number {
	const workBytes = meta.lanes.work === null ? 0 : meta.lanes.work.bundle.bytes + meta.lanes.work.files.bytes;
	return meta.lanes.bulk.bytes + meta.lanes.stderr.bytes + meta.lanes.inbox.bytes + workBytes;
}

function computeReconnectDelayWithJitter(baseDelayMs: number, maxDelayMs: number): number {
	const capped = Math.min(maxDelayMs, Math.max(50, baseDelayMs));
	const jitter = Math.floor(Math.random() * Math.min(500, Math.max(1, Math.floor(capped * 0.25))));
	return Math.min(maxDelayMs, capped + jitter);
}

function spawnNonDetachableSshWorker(
	host: SshHostEndpoint,
	sshBinary: string,
	spec: WorkerSpec,
	spawnOpts: WorkerTransportSpawnOptions | undefined,
	opts: SshTransportOptions | undefined,
): SpawnedWorker {
	const cwd = spawnOpts?.cwd ?? process.cwd();
	const sshSpec = workerSpecForSshHost(host, spec);
	let remoteAttestation: WorkerAttestation | null = null;
	let remoteCleanup: Promise<string | null> | null = null;
	let cancellationRequested = false;
	let abortedByHost = false;
	let channelFailureTriggeredCleanup = false;
	let settled = false;

	const killRemote = (): void => {
		if (settled || remoteCleanup !== null) return;
		cancellationRequested = true;
		if (remoteAttestation === null) return;
		remoteCleanup = killRemoteWorkerGroup(host, remoteAttestation.pid, remoteAttestation.processGroupId, sshBinary);
	};

	const {
		cwd: _consumedCwd,
		onAnnounce,
		onForcedKill: _ignoredForcedKill,
		onChannelFailure,
		...forwarded
	} = spawnOpts ?? {};

	const worker = spawnWorkerProcess(sshBinary, buildSshArgs(host, buildRemoteWorkerCommand(host, cwd)), sshSpec, {
		...(opts?.shutdownGraceMs !== undefined ? { shutdownGraceMs: opts.shutdownGraceMs } : {}),
		...forwarded,
		env: process.env,
		admitClock: spawnOpts?.now ?? Date.now,
		onAnnounce: (attestation) => {
			remoteAttestation = attestation;
			if (cancellationRequested) killRemote();
			onAnnounce?.(attestation);
		},
		onForcedKill: () => {
			abortedByHost = true;
			killRemote();
		},
		onChannelFailure: (fact) => {
			if (!fact.afterExit) {
				channelFailureTriggeredCleanup = true;
				killRemote();
			}
			onChannelFailure?.(fact);
		},
	});

	const promise = worker.promise.then(async (result) => {
		const unrequested = !abortedByHost && !channelFailureTriggeredCleanup && (result.hostSignals?.length ?? 0) === 0;
		const preStartFailure =
			unrequested && remoteAttestation === null && (result.exitCode === 255 || result.signal !== null);
		const isLinkLoss =
			unrequested &&
			remoteAttestation !== null &&
			(result.signal !== null || (result.exitCode === 255 && isSshLinkLossStderr(result.stderrTail)));
		if (isLinkLoss) killRemote();
		settled = true;
		const failure = await remoteCleanup;
		if (!failure && !preStartFailure && !isLinkLoss) return result;
		const cause = result.signal !== null ? `ssh signal ${result.signal}` : "ssh exit 255";
		const [channelFailure, note] = isLinkLoss
			? [
					"ssh_link" as const,
					`[worker] SSH link to host '${host.id}' (${host.host}) lost (${cause}); ${failure === null ? "remote worker group terminated" : `${failure} (remote worker may still be running)`}`,
				]
			: preStartFailure
				? [
						"ssh_connect" as const,
						`[worker] SSH connection to host '${host.id}' (${host.host}) failed before worker started (${cause})`,
					]
				: [undefined, `[worker] ${failure}`];
		return {
			...result,
			exitCode: result.exitCode === 0 ? 1 : result.exitCode,
			...(channelFailure !== undefined ? { channelFailure: result.channelFailure ?? channelFailure } : {}),
			...(failure !== null ? { remoteCleanupIncomplete: true } : {}),
			stderrTail: [result.stderrTail, note].filter(Boolean).join("\n"),
		};
	});

	return {
		...worker,
		abort() {
			if (settled) return;
			abortedByHost = true;
			killRemote();
			worker.abort();
		},
		promise,
	};
}

function buildDeliveryHandle(input: {
	ctx: ActiveDeliveryContext;
	host: SshHostEndpoint;
	sshBinary: string;
	getVerified: () => VerifiedDeliverySnapshot | null;
	releaseClaimOnce: () => void;
}): SpawnedWorkerDeliveryHandle {
	const { ctx, host, sshBinary, getVerified, releaseClaimOnce } = input;
	return {
		runId: ctx.runId,
		deliveryId: ctx.deliveryId,
		stateDir: ctx.stateDir,
		host: ctx.hostSnapshot,
		claim: ctx.claim,
		sshBinary,
		getVerifiedMeta: () => getVerified(),
		sendSignedReceipt(receiptOpts) {
			return deliverSignedHomeReceipt({
				stateDir: ctx.stateDir,
				runId: ctx.runId,
				claim: ctx.claim,
				sendReceipt: (frame) => sendSshDeliveryReceipt(host, frame, sshBinary),
				...(receiptOpts?.otherActiveJobsOnHost !== undefined
					? { otherActiveJobsOnHost: receiptOpts.otherActiveJobsOnHost }
					: {}),
				...(ctx.deliveryOpts !== undefined ? { opts: ctx.deliveryOpts } : {}),
			});
		},
		releaseClaim: releaseClaimOnce,
	};
}

interface DetachableRuntimeState {
	/** Persisted before the admit frame, so a worker that may work can always be stopped. */
	attestation: WorkerAttestation | null;
	remote: RemoteWorkerState;
	/** Moves `remote`; false when the event is refused. */
	move(event: RemoteWorkerEvent): boolean;
	/** Ends the worker on its host, not only the link to it; false when it is already ending. */
	stopRemote(by: "request" | "stale"): boolean;
	/** Settles once the host answered the stop. */
	hostAnswer: Promise<void> | null;
	/** What the current link may take along when it is lost. The next link sends it again; the worker drops repeats. */
	recentFrames: Array<{ readonly frame: unknown; readonly at: number }>;
	observedFinalMeta: FinalSpoolMeta | null;
	verifiedSnapshot: VerifiedDeliverySnapshot | null;
	stageConflictReason: string | null;
	bulkSeq: number;
	controlSeq: number;
	inboxSeq: number;
	workSeq: number;
	receivedBytes: number;
	readonly sleepAbort: AbortController;
	readonly controlLogCtx: {
		stateDir: string;
		runId: string;
		deliveryId: string;
		privateKeyPem: string;
		opts?: HomeDeliveryOptions;
	};
	safeUpdateRecord(
		updater: (current: HomeDeliveryRecord) => HomeDeliveryRecord,
		faultPrefix?: string,
	): HomeDeliveryRecord | null;
	releaseClaimOnce(): void;
}

/** The home record's phase once this side stops receiving, with the reason its status shows. */
function closeDeliveryRecord(
	state: DetachableRuntimeState,
	phase: "conflict" | "expired" | "incomplete",
	reasonCode: string,
): void {
	state.safeUpdateRecord((current) => {
		const next: HomeDeliveryRecord = { ...current, phase };
		const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode });
		return { ...next, status: snapshot };
	});
}

function createDeliveryRecordStager(
	ctx: ActiveDeliveryContext,
	state: DetachableRuntimeState,
): (frame: DeliveryRecordWireFrame) => DeliveryRecordStageOutcome {
	return (frame) => {
		if (frame.deliveryId !== ctx.deliveryId) {
			return { ok: false, reason: "deliveryId mismatch on incoming wire record" };
		}
		if (!verifyDeliveryClaim(ctx.claim)) {
			return { ok: false, reason: "home delivery claim is no longer held" };
		}
		try {
			const staged = stageDeliveryRecord({
				stateDir: ctx.stateDir,
				runId: ctx.runId,
				deliveryId: ctx.deliveryId,
				keys: ctx.keys,
				lane: frame.lane,
				file: frame.file,
				envelope: frame.record,
				...(ctx.deliveryOpts?.io !== undefined ? { io: ctx.deliveryOpts.io } : {}),
				...(ctx.deliveryOpts?.fault !== undefined ? { fault: ctx.deliveryOpts.fault } : {}),
			});
			if (staged.status === "conflict") {
				state.stageConflictReason = staged.reason;
				closeDeliveryRecord(state, "conflict", "conflict");
				return { ok: false, reason: staged.reason, conflict: true };
			}
			if (staged.status === "staged") {
				state.receivedBytes += staged.rawBytes.byteLength;
			}
			if (frame.lane === "bulk" && staged.seq === state.bulkSeq + 1) state.bulkSeq = staged.seq;
			else if (frame.lane === "stderr" && staged.seq === state.controlSeq + 1) state.controlSeq = staged.seq;
			else if (frame.lane === "inbox" && staged.seq === state.inboxSeq + 1) state.inboxSeq = staged.seq;
			else if (frame.lane === "work" && staged.seq === state.workSeq + 1) state.workSeq = staged.seq;

			return {
				ok: true,
				plaintextLine: staged.plaintext.toString("utf8"),
				duplicate: staged.status === "duplicate",
			};
		} catch (error) {
			return {
				ok: false,
				reason: maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error), ctx.secretsToMask),
			};
		}
	};
}

function verifyAndPersistFinalMeta(
	ctx: ActiveDeliveryContext,
	state: DetachableRuntimeState,
	meta: FinalSpoolMeta,
): { verified: boolean; conflict: boolean; reason?: string } {
	const current = readHomeDeliveryRecord(ctx.stateDir, ctx.runId);
	if (current === null) return { verified: false, conflict: false, reason: "delivery.json missing" };
	const result = stageAndVerifyFinalMeta({
		stateDir: ctx.stateDir,
		runId: ctx.runId,
		delivery: current,
		keys: ctx.keys,
		meta,
		...(ctx.deliveryOpts?.io !== undefined ? { io: ctx.deliveryOpts.io } : {}),
		...(ctx.deliveryOpts?.fault !== undefined ? { fault: ctx.deliveryOpts.fault } : {}),
	});
	if (!result.ok) {
		if (result.conflict) {
			state.stageConflictReason = result.reason;
			closeDeliveryRecord(state, "conflict", "conflict");
		}
		return { verified: false, conflict: result.conflict, reason: result.reason };
	}
	const expectedBytes = totalMetaBytes(result.meta);
	state.verifiedSnapshot = {
		meta: result.meta,
		rootDigest: result.rootDigest,
		workManifest: result.workManifest,
	};
	state.bulkSeq = result.reconstructed.bulkSeq;
	state.controlSeq = result.reconstructed.controlSeq;
	state.inboxSeq = result.reconstructed.inboxSeq;
	state.workSeq = result.reconstructed.workSeq;
	state.receivedBytes = result.reconstructed.totalStagedBytes;

	state.safeUpdateRecord((record) => {
		const next: HomeDeliveryRecord = {
			...record,
			phase: "verified",
			bulkSeq: result.reconstructed.bulkSeq,
			controlSeq: result.reconstructed.controlSeq,
			inboxSeq: result.reconstructed.inboxSeq,
			workSeq: result.reconstructed.workSeq,
			finalMetaRef: "stage/meta.json",
			rootDigest: result.rootDigest,
			work: {
				...record.work,
				state: result.workManifest !== null ? "staged" : "none",
				unaccountedWork: result.workManifest?.unaccountedWork ?? (record.work.policyRef === null ? false : null),
				unreturnedCount: result.workManifest?.unreturned.length ?? (record.work.policyRef === null ? 0 : null),
			},
		};
		const { snapshot } = syncDeliveryStatusSnapshot(next, {
			receivedBytes: result.reconstructed.totalStagedBytes,
			expectedBytes,
			checks: "pending",
		});
		return { ...next, status: snapshot };
	});
	return { verified: true, conflict: false };
}

function wrapDetachControlCallbacks(input: {
	state: DetachableRuntimeState;
	spawnOpts: WorkerTransportSpawnOptions | undefined;
	nowFn: () => number;
	sendFrame: () => (value: unknown) => boolean;
}): {
	onGrantRequest?: (request: WorkerGrantRequestFrame) => void;
	onHookRequest?: (request: WorkerHookRequest) => void;
} {
	const { state, spawnOpts, nowFn, sendFrame } = input;
	const onGrantRequest =
		spawnOpts?.onGrantRequest !== undefined
			? (request: WorkerGrantRequestFrame): void => {
					const recorded = recordDeliveryControlRequest({
						...state.controlLogCtx,
						kind: "grant_request",
						requestId: request.requestId,
						requestBody: request,
						controlSeq: state.controlSeq,
						deadlineAtMs: Math.max(0, Math.floor(nowFn() + request.timeoutMs)),
					});
					if (recorded.action === "reuse") {
						sendFrame()(recorded.decision);
						return;
					}
					if (recorded.action === "conflict" || recorded.action === "uncertain") return;
					markDeliveryControlExecuting({
						...state.controlLogCtx,
						kind: "grant_request",
						requestId: request.requestId,
					});
					spawnOpts.onGrantRequest?.(request);
				}
			: undefined;

	const onHookRequest =
		spawnOpts?.onHookRequest !== undefined
			? (request: WorkerHookRequest): void => {
					const recorded = recordDeliveryControlRequest({
						...state.controlLogCtx,
						kind: "hook_request",
						requestId: request.requestId,
						requestBody: request,
						controlSeq: state.controlSeq,
						deadlineAtMs: Math.max(0, Math.floor(nowFn() + 60_000)),
					});
					if (recorded.action === "reuse") {
						sendFrame()(recorded.decision);
						return;
					}
					if (recorded.action === "conflict" || recorded.action === "uncertain") return;
					markDeliveryControlExecuting({
						...state.controlLogCtx,
						kind: "hook_request",
						requestId: request.requestId,
					});
					spawnOpts.onHookRequest?.(request);
				}
			: undefined;

	return {
		...(onGrantRequest !== undefined ? { onGrantRequest } : {}),
		...(onHookRequest !== undefined ? { onHookRequest } : {}),
	};
}

function createPreAdmitBarrier(
	ctx: ActiveDeliveryContext,
	state: DetachableRuntimeState,
	callerOnBeforeAdmit: WorkerProcessOptions["onBeforeAdmit"],
	getPrimaryWorker: () => SpawnedWorker,
): NonNullable<WorkerProcessOptions["onBeforeAdmit"]> {
	return async (attestation) => {
		if (!verifyDeliveryClaim(ctx.claim)) {
			return { ok: false as const, reason: "home delivery claim lost before admission" };
		}
		const pinnedMachine = ctx.hostSnapshot.machineFingerprint;
		if (pinnedMachine !== null && attestation.machine !== undefined && attestation.machine !== pinnedMachine) {
			return {
				ok: false as const,
				reason: `attested machine '${attestation.machine}' disagrees with pinned host '${pinnedMachine}'`,
			};
		}
		if (callerOnBeforeAdmit !== undefined) {
			const callerVerdict = await callerOnBeforeAdmit(attestation);
			if (callerVerdict === false) return { ok: false as const, reason: "caller pre-admission barrier refused" };
			if (typeof callerVerdict === "object" && callerVerdict !== null && callerVerdict.ok === false) {
				return callerVerdict;
			}
		}
		if (state.remote.phase !== "launching") return { ok: false as const, reason: "the run was stopped" };
		// Durably persist attested identity and `phase: "admitting"` STRICTLY BEFORE sending `admit`.
		try {
			updateHomeDeliveryRecord(
				ctx.stateDir,
				ctx.runId,
				(current) => {
					const next: HomeDeliveryRecord = {
						...current,
						phase: "admitting",
						host: {
							...current.host,
							machineFingerprint: current.host.machineFingerprint ?? attestation.machine ?? null,
						},
						attestation: {
							protocolVersion: 5,
							specVersion: 13,
							pid: attestation.pid,
							processGroupId: attestation.processGroupId,
							hostname: attestation.host,
							machineFingerprint: attestation.machine ?? null,
							settingsFingerprint: validDigestOrZero(attestation.settingsFingerprint),
							permitDigest: ctx.permitDigest,
							envelopeDigest: ctx.envelopeDigest,
						},
					};
					const { snapshot } = syncDeliveryStatusSnapshot(next);
					return { ...next, status: snapshot };
				},
				ctx.deliveryOpts,
				"delivery.sync",
			);
		} catch (error) {
			return {
				ok: false as const,
				reason: maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error), ctx.secretsToMask),
			};
		}
		state.attestation = attestation;
		state.move({ type: "admitted", channel: getPrimaryWorker() });
		ctx.deliveryOpts?.fault?.("announce.validated", { runId: ctx.runId, deliveryId: ctx.deliveryId });
		return { ok: true as const, deliveryId: ctx.deliveryId, attempt: ctx.attempt };
	};
}

function sendRemembered(state: DetachableRuntimeState, link: SpawnedWorker, frame: unknown): boolean {
	if (link.send?.(frame) !== true) return false;
	const at = performance.now();
	state.recentFrames = [...state.recentFrames.filter((sent) => at - sent.at < RESEND_WINDOW_MS), { frame, at }];
	return true;
}

function createDetachableSendFn(
	state: DetachableRuntimeState,
	getPrimaryWorker: () => SpawnedWorker,
): (value: unknown) => boolean {
	return (value: unknown): boolean => {
		const { remote } = state;
		if (remote.phase === "stopping" || remote.phase === "settled") return false;
		let controlKind: "grant_request" | "hook_request" | null = null;
		let controlRequestId: string | null = null;
		if (typeof value === "object" && value !== null) {
			const rec = value as Record<string, unknown>;
			if (rec.type === "permission_decision" && typeof rec.requestId === "string") {
				controlKind = "grant_request";
				controlRequestId = rec.requestId;
			} else if (rec.type === "hook_result" && typeof rec.requestId === "string") {
				controlKind = "hook_request";
				controlRequestId = rec.requestId;
			}
			if (controlKind !== null && controlRequestId !== null) {
				try {
					recordDeliveryControlAnswer({
						...state.controlLogCtx,
						kind: controlKind,
						requestId: controlRequestId,
						decision: rec,
					});
				} catch {
					// If no prior control entry existed, allow send to continue.
				}
			}
		}
		if (remote.phase === "reconnecting") return state.move({ type: "hold", frame: value });
		const sent = sendRemembered(state, remote.phase === "live" ? remote.channel : getPrimaryWorker(), value);
		if (sent && controlKind !== null && controlRequestId !== null) {
			try {
				markDeliveryControlConsumed({
					...state.controlLogCtx,
					kind: controlKind,
					requestId: controlRequestId,
				});
			} catch {
				// Best-effort consumed transition.
			}
		}
		return sent;
	};
}

interface ReconnectLoopResult {
	confirmedResult: SpawnedWorkerResult | null;
	lastAttachErr: string;
	failedAttach: SpawnedWorkerResult | undefined;
	terminalPhaseReason: string | null;
}

async function runDetachableReconnectLoop(input: {
	host: SshHostEndpoint;
	sshBinary: string;
	ctx: ActiveDeliveryContext;
	state: DetachableRuntimeState;
	initialResult: SpawnedWorkerResult;
	baseSpawnOpts: WorkerProcessOptions;
	onChannelFailure: WorkerProcessOptions["onChannelFailure"];
	stageIncomingRecord: (frame: DeliveryRecordWireFrame) => DeliveryRecordStageOutcome;
	handoffEvents: (iter: AsyncIterable<unknown> | null) => void;
	nowFn: () => number;
	monotonicNow: () => number;
	reconnectBudgetMs: number;
	reconnectInitialDelayMs: number;
	reconnectMaxDelayMs: number;
	runDeadlineAt: number;
}): Promise<ReconnectLoopResult> {
	const {
		host,
		sshBinary,
		ctx,
		state,
		initialResult,
		baseSpawnOpts,
		onChannelFailure,
		stageIncomingRecord,
		handoffEvents,
		nowFn,
		monotonicNow,
		reconnectBudgetMs,
		reconnectInitialDelayMs,
		reconnectMaxDelayMs,
		runDeadlineAt,
	} = input;

	let confirmedResult: SpawnedWorkerResult | null = null;
	let lastAttachErr = "";
	let failedAttach: SpawnedWorkerResult | undefined;
	let terminalPhaseReason: string | null = state.stageConflictReason;
	const pinnedAttestation = state.attestation;
	const reconnecting = (): boolean => state.remote.phase === "reconnecting";

	if (state.stageConflictReason !== null || pinnedAttestation === null || !state.move({ type: "link-lost" })) {
		return { confirmedResult, lastAttachErr, failedAttach, terminalPhaseReason };
	}

	state.safeUpdateRecord((current) => {
		const next: HomeDeliveryRecord = {
			...current,
			phase: "reconnecting",
			bulkSeq: state.bulkSeq,
			controlSeq: state.controlSeq,
			inboxSeq: state.inboxSeq,
			workSeq: state.workSeq,
		};
		const { snapshot } = syncDeliveryStatusSnapshot(next, {
			receivedBytes: state.receivedBytes,
			nextRetryMs: reconnectInitialDelayMs,
		});
		return { ...next, status: snapshot };
	});

	let budgetDeadline: number | null = null;
	let delayMs = reconnectInitialDelayMs;

	for (let attemptIdx = 0; reconnecting() && state.stageConflictReason === null; attemptIdx += 1) {
		if (attemptIdx > 0) {
			if (budgetDeadline !== null && monotonicNow() >= budgetDeadline) break;
			const waitMs =
				budgetDeadline === null
					? computeReconnectDelayWithJitter(delayMs, reconnectMaxDelayMs)
					: Math.min(
							computeReconnectDelayWithJitter(delayMs, reconnectMaxDelayMs),
							Math.max(0, budgetDeadline - monotonicNow()),
						);
			if (waitMs > 0) {
				await sleep(waitMs, undefined, { signal: state.sleepAbort.signal }).catch(() => undefined);
			}
			if (!reconnecting()) break;
		}

		const before = reconstructContiguousCursors(ctx.stateDir, ctx.runId, ctx.deliveryId, ctx.keys);
		if (before.corrupt !== null) {
			state.stageConflictReason = `corrupt local stage (${before.corrupt.lane}#${before.corrupt.seq}): ${before.corrupt.reason}`;
			closeDeliveryRecord(state, "conflict", "conflict");
			break;
		}

		state.bulkSeq = before.bulkSeq;
		state.controlSeq = before.controlSeq;
		state.inboxSeq = before.inboxSeq;
		state.workSeq = before.workSeq;
		state.receivedBytes = before.totalStagedBytes;

		const attachWorker = spawnWorkerProcess(
			sshBinary,
			[...DETACHABLE_LINK_ALIVE, ...buildOwnSshArgs(host, `exec ${remoteWorkerEntry(host)} --attach`)],
			ctx.sshSpec,
			{
				...baseSpawnOpts,
				announceDeadlineMs: Math.min(SSH_ANSWER_BOUND_MS, reconnectBudgetMs),
				attachHandshake: {
					initialFrame: {
						type: "attach",
						runId: ctx.runId,
						deliveryId: ctx.deliveryId,
						token: ctx.token,
						fromSeq: before.bulkSeq,
						fromControlSeq: before.controlSeq,
					},
					attestation: pinnedAttestation,
				},
				onDeliveryRecord: stageIncomingRecord,
				onDetachFinalMeta: (meta) => {
					state.observedFinalMeta = meta;
				},
				...(onChannelFailure !== undefined ? { onChannelFailure } : {}),
				onFrame: () => {
					const held = state.remote.phase === "reconnecting" ? state.remote.held : [];
					if (!state.move({ type: "attached" })) return;
					try {
						const pendingControls = readPendingDeliveryControls(state.controlLogCtx);
						for (const entry of pendingControls.answered) {
							if (entry.decision !== null && attachWorker.send?.(entry.decision) === true) {
								markDeliveryControlConsumed({
									...state.controlLogCtx,
									kind: entry.kind,
									requestId: entry.requestId,
								});
							}
						}
					} catch {
						// Best-effort control replay; the held frames still go out.
					}
					const lost = state.recentFrames.map((sent) => sent.frame);
					state.recentFrames = [];
					for (const frame of [...lost, ...held]) sendRemembered(state, attachWorker, frame);
				},
			},
		);
		state.move({ type: "dialing", channel: attachWorker });
		handoffEvents(attachWorker.events);
		const reattached = await attachWorker.promise;
		state.move({ type: "link-lost" });
		if (reattached.stderrTail) {
			lastAttachErr = maskDeliveryDiagnostics(reattached.stderrTail, ctx.secretsToMask);
		}

		// Read before the stop check: a result that arrived in full stands, whatever was asked since.
		if (state.observedFinalMeta !== null && state.stageConflictReason === null) {
			const check = verifyAndPersistFinalMeta(ctx, state, state.observedFinalMeta);
			if (check.verified && state.verifiedSnapshot !== null) {
				const { evidenceIncomplete: _ei, channelFailure: _cf, ...kept } = reattached;
				const combinedStderr = [initialResult.stderrTail, lastAttachErr].filter(Boolean).join("\n");
				confirmedResult = {
					...kept,
					exitCode: state.verifiedSnapshot.meta.exitCode,
					signal: null,
					...(combinedStderr ? { stderrTail: combinedStderr } : {}),
				};
				break;
			}
			if (check.conflict) {
				state.move({ type: "ended", fate: "finished" });
				terminalPhaseReason = check.reason ?? "staged delivery conflict";
				break;
			}
		}
		if (!reconnecting()) break;

		failedAttach = reattached;
		if (reattached.exitCode === ATTACH_EXIT_STALE) {
			state.stopRemote("stale");
			terminalPhaseReason = "detached remote worker heartbeat stale";
			closeDeliveryRecord(state, "incomplete", "stale_worker");
			break;
		}
		if (reattached.exitCode === ATTACH_EXIT_UNEXPECTED) {
			state.move({ type: "ended", fate: "dead" });
			terminalPhaseReason = "detached remote worker exited unexpectedly before finalization";
			closeDeliveryRecord(state, "incomplete", "worker_exited_unexpectedly");
			break;
		}
		if (reattached.exitCode === ATTACH_EXIT_EXPIRED) {
			state.move({ type: "ended", fate: "dead" });
			terminalPhaseReason = "remote delivery retention expired";
			closeDeliveryRecord(state, "expired", "ttl_elapsed");
			break;
		}
		if (reattached.exitCode === ATTACH_EXIT_CONFLICT) {
			terminalPhaseReason = "remote delivery quarantined due to conflict";
			closeDeliveryRecord(state, "conflict", "conflict");
			break;
		}
		if (reattached.exitCode === ATTACH_EXIT_REFUSED || reattached.exitCode === ATTACH_EXIT_SPOOL_GONE) {
			let remoteState: DeliveryStatusResponse | null = null;
			try {
				remoteState = await querySshDeliveryStatus(
					host,
					{ type: "status", runId: ctx.runId, deliveryId: ctx.deliveryId, token: ctx.token },
					sshBinary,
				);
			} catch {
				remoteState = null;
			}
			if (remoteState?.state === "expired") {
				state.move({ type: "ended", fate: "dead" });
				terminalPhaseReason = "remote delivery retention expired";
				closeDeliveryRecord(state, "expired", "ttl_elapsed");
				break;
			}
			if (remoteState === null && before.totalStagedBytes === 0 && attemptIdx < 2) {
				delayMs = Math.min(reconnectMaxDelayMs, delayMs * 2);
				continue;
			}
			terminalPhaseReason = "remote spool refused or unavailable";
			closeDeliveryRecord(state, "incomplete", "remote_spool_unavailable");
			break;
		}

		const after = reconstructContiguousCursors(ctx.stateDir, ctx.runId, ctx.deliveryId, ctx.keys);
		const madeProgress = after.totalStagedBytes > before.totalStagedBytes;
		if (madeProgress) {
			budgetDeadline = null;
			delayMs = reconnectInitialDelayMs;
		} else {
			if (budgetDeadline === null) {
				const remainingRunMs =
					Number.isSafeInteger(runDeadlineAt) && runDeadlineAt > nowFn()
						? Math.max(reconnectBudgetMs, runDeadlineAt - nowFn())
						: reconnectBudgetMs;
				budgetDeadline = monotonicNow() + Math.min(reconnectBudgetMs, remainingRunMs);
			}
			delayMs = Math.min(reconnectMaxDelayMs, delayMs * 2);
		}
		state.safeUpdateRecord((current) => {
			const next: HomeDeliveryRecord = {
				...current,
				phase: "reconnecting",
				bulkSeq: after.bulkSeq,
				controlSeq: after.controlSeq,
				inboxSeq: after.inboxSeq,
				workSeq: after.workSeq,
			};
			const { snapshot } = syncDeliveryStatusSnapshot(next, {
				receivedBytes: after.totalStagedBytes,
				nextRetryMs: delayMs,
			});
			return { ...next, status: snapshot };
		});
	}

	return { confirmedResult, lastAttachErr, failedAttach, terminalPhaseReason };
}

function spawnDetachableSshWorker(
	host: SshHostEndpoint,
	sshBinary: string,
	spec: WorkerSpec,
	runId: string,
	spawnOpts: WorkerTransportSpawnOptions | undefined,
	opts: SshTransportOptions | undefined,
): SpawnedWorker {
	const cwd = spawnOpts?.cwd ?? process.cwd();
	const nowFn = spawnOpts?.now ?? (() => opts?.deliveryOptions?.clock?.wallNowMs() ?? Date.now());
	const monotonicNow = spawnOpts?.monotonicNow ?? (() => performance.now());
	const reconnectBudgetMs = opts?.reconnectBudgetMs ?? DEFAULT_RECONNECT_BUDGET_MS;
	const reconnectInitialDelayMs = opts?.reconnectInitialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS;
	const reconnectMaxDelayMs = opts?.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;

	const ctx = prepareDetachableDelivery({
		host,
		spec,
		runId,
		cwd,
		...(opts !== undefined ? { opts } : {}),
		...(spawnOpts?.deliveryContext !== undefined ? { deliveryContext: spawnOpts.deliveryContext } : {}),
		nowMs: nowFn(),
	});

	let claimReleased = false;
	const releaseClaimOnce = (): void => {
		if (claimReleased) return;
		claimReleased = true;
		releaseDeliveryClaim(ctx.claim, ctx.deliveryOpts);
	};

	const state: DetachableRuntimeState = {
		attestation: null,
		remote: { phase: "launching" },
		move(event) {
			const previous = state.remote;
			state.remote = nextRemoteWorkerState(previous, event);
			return state.remote !== previous;
		},
		stopRemote(by) {
			if (!state.move({ type: "stop", by })) return false;
			if (state.attestation !== null) {
				const { pid, processGroupId, host: attestedHost } = state.attestation;
				state.hostAnswer = killRemoteWorkerGroup(host, pid, processGroupId, sshBinary, attestedHost).then((failure) => {
					state.move({ type: "host-answered", gone: failure === null });
				});
			}
			return true;
		},
		hostAnswer: null,
		recentFrames: [],
		observedFinalMeta: null,
		verifiedSnapshot: null,
		stageConflictReason: null,
		bulkSeq: 0,
		controlSeq: 0,
		inboxSeq: 0,
		workSeq: 0,
		receivedBytes: 0,
		sleepAbort: new AbortController(),
		controlLogCtx: {
			stateDir: ctx.stateDir,
			runId: ctx.runId,
			deliveryId: ctx.deliveryId,
			privateKeyPem: ctx.privateKeyPem,
			...(ctx.deliveryOpts !== undefined ? { opts: ctx.deliveryOpts } : {}),
		},
		safeUpdateRecord(updater, faultPrefix = "delivery.sync") {
			if (!verifyDeliveryClaim(ctx.claim)) return null;
			try {
				return updateHomeDeliveryRecord(ctx.stateDir, ctx.runId, updater, ctx.deliveryOpts, faultPrefix);
			} catch {
				return null;
			}
		},
		releaseClaimOnce,
	};

	let sendFrame: (value: unknown) => boolean = () => false;
	const stageIncomingRecord = createDeliveryRecordStager(ctx, state);
	const wrappedControls = wrapDetachControlCallbacks({
		state,
		spawnOpts,
		nowFn,
		sendFrame: () => sendFrame,
	});

	const {
		cwd: _consumedCwd,
		deliveryContext: _consumedDeliveryContext,
		onAnnounce,
		onForcedKill: _ignoredForcedKill,
		onChannelFailure,
		onBeforeAdmit: callerOnBeforeAdmit,
		onGrantRequest: _wrappedGrant,
		onHookRequest: _wrappedHook,
		...forwarded
	} = spawnOpts ?? {};

	const baseSpawnOpts: WorkerProcessOptions = {
		...(opts?.shutdownGraceMs !== undefined ? { shutdownGraceMs: opts.shutdownGraceMs } : {}),
		...forwarded,
		...wrappedControls,
		env: process.env,
	};

	const launchArgs = [...DETACHABLE_LINK_ALIVE, ...buildOwnSshArgs(host, buildRemoteWorkerCommand(host, cwd))];
	const worker = spawnWorkerProcess(sshBinary, launchArgs, ctx.sshSpec, {
		...baseSpawnOpts,
		admitClock: nowFn,
		onDeliveryRecord: stageIncomingRecord,
		onDetachFinalMeta: (meta) => {
			state.observedFinalMeta = meta;
		},
		onBeforeAdmit: createPreAdmitBarrier(ctx, state, callerOnBeforeAdmit, () => worker),
		onAnnounce: (attestation) => {
			state.safeUpdateRecord((current) => {
				if (current.phase !== "admitting" && current.phase !== "prepared") return current;
				const next: HomeDeliveryRecord = { ...current, phase: "live" };
				const { snapshot } = syncDeliveryStatusSnapshot(next);
				return { ...next, status: snapshot };
			});
			onAnnounce?.(attestation);
		},
		onForcedKill: () => {
			state.stopRemote("request");
		},
		onChannelFailure: (fact) => {
			onChannelFailure?.(fact);
		},
	});

	sendFrame = createDetachableSendFn(state, () => worker);

	const iterQueue: Array<AsyncIterable<unknown> | null> = [worker.events];
	let wakeIter: (() => void) | null = null;
	const handoffEvents = (iter: AsyncIterable<unknown> | null): void => {
		iterQueue.push(iter);
		wakeIter?.();
		wakeIter = null;
	};
	const splicedEvents: AsyncIterableIterator<unknown> = (async function* () {
		while (true) {
			if (iterQueue.length === 0) await new Promise<void>((r) => (wakeIter = r));
			const iter = iterQueue.shift() ?? null;
			if (iter === null) return;
			for await (const frame of iter) yield frame;
		}
	})();

	const settle = (event: RemoteWorkerEvent) => {
		state.move(event);
		handoffEvents(null);
		return remoteEndFacts(state.remote, host.id);
	};

	const promise = worker.promise.then(async (result): Promise<SpawnedWorkerResult> => {
		if (state.attestation === null) {
			const stopped = state.remote.phase === "stopping";
			const remoteEnd = settle({ type: "settle" });
			state.safeUpdateRecord((current) => {
				const next: HomeDeliveryRecord = { ...current, phase: "incomplete" };
				const { snapshot } = syncDeliveryStatusSnapshot(next, {
					reasonCode: "pre_admit_failed",
					nextStepOverride: `inspect SSH connectivity and preflight for pinned host '${host.id}'`,
				});
				return { ...next, status: snapshot };
			});
			state.releaseClaimOnce();
			const preStartFailure = !stopped && (result.exitCode === 255 || result.signal !== null);
			if (!preStartFailure) return { ...result, ...remoteEnd };
			const cause = result.signal !== null ? `ssh signal ${result.signal}` : "ssh exit 255";
			const note = `[worker] SSH connection to host '${host.id}' (${host.host}) failed before worker started (${cause})`;
			return {
				...result,
				exitCode: result.exitCode === 0 ? 1 : result.exitCode,
				channelFailure: result.channelFailure ?? "ssh_connect",
				stderrTail: [result.stderrTail, note].filter(Boolean).join("\n"),
			};
		}

		if (state.observedFinalMeta !== null && state.stageConflictReason === null) {
			const liveCheck = verifyAndPersistFinalMeta(ctx, state, state.observedFinalMeta);
			if (liveCheck.verified && state.verifiedSnapshot !== null) {
				const { evidenceIncomplete: _ei, ...kept } = result;
				const remoteEnd = settle({ type: "ended", fate: "finished" });
				return { ...kept, ...remoteEnd, exitCode: state.verifiedSnapshot.meta.exitCode, signal: null };
			}
			if (liveCheck.conflict) {
				state.releaseClaimOnce();
				return {
					...result,
					...settle({ type: "ended", fate: "finished" }),
					exitCode: result.exitCode === 0 ? 1 : result.exitCode,
					evidenceIncomplete: state.stageConflictReason ?? liveCheck.reason ?? "staged delivery conflict",
				};
			}
		}

		const reconnect = await runDetachableReconnectLoop({
			host,
			sshBinary,
			ctx,
			state,
			initialResult: result,
			baseSpawnOpts,
			onChannelFailure,
			stageIncomingRecord,
			handoffEvents,
			nowFn,
			monotonicNow,
			reconnectBudgetMs,
			reconnectInitialDelayMs,
			reconnectMaxDelayMs,
			runDeadlineAt: spec.limits?.time?.deadlineAt ?? Number.POSITIVE_INFINITY,
		});

		// A stop is reported with the host's answer, never before it.
		await state.hostAnswer;
		const by = state.remote.phase === "stopping" ? state.remote.by : null;
		const remoteEnd = settle(
			reconnect.confirmedResult === null ? { type: "settle" } : { type: "ended", fate: "finished" },
		);
		if (reconnect.confirmedResult !== null) return { ...reconnect.confirmedResult, ...remoteEnd };
		if (by === "stale" && remoteEnd.remoteCleanupIncomplete !== true && state.attestation !== null) {
			const { pid, processGroupId } = state.attestation;
			await reapRemoteOrphan(host, { runId: ctx.runId, hostId: host.id, pid, processGroupId }, sshBinary);
		}

		state.releaseClaimOnce();

		const detail =
			reconnect.terminalPhaseReason ??
			(by === "request"
				? "host aborted SSH channel; remote spool retained for recovery"
				: `SSH link to host '${host.id}' (${host.host}) lost before full delivery verification; remote spool retained`);
		const note = `[worker] ${maskDeliveryDiagnostics(detail, ctx.secretsToMask)}`;
		const channelFailure =
			by === "request"
				? result.channelFailure
				: (reconnect.failedAttach?.channelFailure ?? result.channelFailure ?? "ssh_link");
		return {
			...result,
			exitCode: result.exitCode === 0 ? 1 : result.exitCode,
			...(reconnect.failedAttach?.evidenceIncomplete !== undefined
				? { evidenceIncomplete: reconnect.failedAttach.evidenceIncomplete }
				: state.stageConflictReason !== null
					? { evidenceIncomplete: state.stageConflictReason }
					: {}),
			...(channelFailure !== undefined ? { channelFailure } : {}),
			...remoteEnd,
			stderrTail: [result.stderrTail, reconnect.lastAttachErr, note].filter(Boolean).join("\n"),
		};
	});

	const channel = (): SpawnedWorker => {
		const { remote } = state;
		return (remote.phase === "live" ? remote.channel : remote.phase === "reconnecting" ? remote.dialing : null) ?? worker;
	};
	const heartbeatAt = {
		get current() {
			return channel().heartbeatAt.current;
		},
		get monotonic() {
			const stamp = channel().heartbeatAt;
			return stamp.monotonic ?? stamp.current;
		},
	};

	const deliveryHandle = buildDeliveryHandle({
		ctx,
		host,
		sshBinary,
		getVerified: () => state.verifiedSnapshot,
		releaseClaimOnce,
	});

	return {
		...worker,
		heartbeatAt,
		events: splicedEvents,
		isDetached: () => state.remote.phase === "reconnecting",
		send: sendFrame,
		delivery: deliveryHandle,
		abort() {
			const link = channel();
			if (!state.stopRemote("request")) return;
			state.sleepAbort.abort();
			state.safeUpdateRecord((current) => ({ ...current, cancelRequested: true }));
			link.abort();
			worker.abort();
		},
		promise,
	};
}

export function createSshWorkerTransport(host: SshHostEndpoint, opts?: SshTransportOptions): WorkerTransport {
	const sshBinary = opts?.sshBinary ?? "ssh";
	const identity: RunHostIdentity = { id: host.id, kind: "ssh", host: host.host };
	return {
		kind: "ssh",
		host: identity,
		spawn(spec, spawnOpts) {
			const detachRunId = spec.telemetryContext?.runId;
			if (detachRunId === undefined) {
				return spawnNonDetachableSshWorker(host, sshBinary, spec, spawnOpts, opts);
			}
			return spawnDetachableSshWorker(host, sshBinary, spec, detachRunId, spawnOpts, opts);
		},
	};
}
