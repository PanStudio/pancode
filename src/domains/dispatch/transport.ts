// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Worker transport ladder.
 *
 * One interface, one wire protocol: a WorkerSpec JSON line into the worker's
 * stdin, NDJSON events out of its stdout, stderr tail for diagnostics. The
 * `local` tier is today's subprocess fork; the `ssh` tier launches the same
 * worker entry on a remote host over an SSH-tunneled channel. Container and
 * cloud tiers are future implementors of this same interface, not variations
 * of the protocol.
 *
 * SSH tier invariants:
 *   - The remote environment is a whitelist, never the orchestrator's
 *     process.env. Remote workers default to a user-managed connection lifecycle
 *     so a worker on a host that serves models for the operator can never
 *     evict a resident model.
 *   - The orchestrator cwd is entered on the remote host (shared-filesystem
 *     assumption; path parity is a doctor preflight, and placement refuses
 *     hosts that have not passed it).
 *   - Abort closes the channel (the worker's parent monitor aborts on stdin
 *     EOF) and escalates to a remote `kill` fallback using the pid the worker
 *     announced, so no remote process is stranded.
 */

import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { AI_AGENT_NAME } from "../../core/agent-environment.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { shellQuote } from "../../core/shell-quote.js";
import { WORKER_STDOUT_DETACHED_REPLAY_EXIT, type WorkerAttestation } from "../../lib/worker-wire/protocol.js";
import { validWorkerProcessId, type WorkerSpec } from "../../lib/worker-wire/spec-contract.js";
import type { RemoteOrphanTarget } from "./orphan-recovery.js";
import type { RunHostIdentity } from "./types.js";
import {
	type SpawnedWorker,
	type SpawnedWorkerResult,
	spawnWorkerProcess,
	type WorkerProcessOptions,
} from "./worker-spawn.js";

export type WorkerTransportKind = "local" | "ssh";

/**
 * What a placement hands a transport: every process option except the env,
 * which each transport owns. This is derived from WorkerProcessOptions rather
 * than restated, because a restated subset is how a placed worker's
 * ledger callback went missing: this type once listed only cwd, both transports
 * forwarded exactly that, and every callback dispatch passed for a worker on a
 * fleet host was dropped at the seam. Assigning the wider option literal to the
 * narrower parameter is legal, so nothing complained.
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
	 * verifies both). Operators with non-PATH installs point this at their
	 * entry, e.g. `/opt/pancode/bin/pancode worker`.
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

interface SshTransportOptions {
	/** ssh client binary; contract tests substitute a fake shim. */
	sshBinary?: string;
	shutdownGraceMs?: number;
	/** Total reconnect budget after a post-announce SSH drop before failing the run (default 5 min). */
	reconnectBudgetMs?: number;
	/** Initial reconnect backoff delay in ms (default 2000 ms). */
	reconnectInitialDelayMs?: number;
}

export const LOCAL_HOST_ID = "local";

export function localHostIdentity(): RunHostIdentity {
	return { id: LOCAL_HOST_ID, kind: "local" };
}

// Transport-only defaults (#66), not `fleet.hosts` YAML keys: callers override `connectTimeoutSec` on
// `SshHostEndpoint` and `reconnectBudgetMs` / `reconnectInitialDelayMs` on `SshTransportOptions`; doubled reconnect
// delays cap at `MAX_RECONNECT_DELAY_MS`, attach announce waits `min(15000, reconnectBudgetMs)` ms, and keepalive
// values (`ServerAliveInterval`, `ServerAliveCountMax`) are fixed.
const DEFAULT_SSH_CONNECT_TIMEOUT_SEC = 10;
const DEFAULT_SSH_SERVER_ALIVE_INTERVAL_SEC = 15;
const DEFAULT_SSH_SERVER_ALIVE_COUNT_MAX = 3;
const DEFAULT_REMOTE_PANCODE_ENTRY = "pancode worker";
const DEFAULT_RECONNECT_BUDGET_MS = 5 * 60_000;
const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 2_000;
const MAX_RECONNECT_DELAY_MS = 15_000;
const ATTACH_CONNECT_TIMEOUT_MS = 15_000;
const MAX_QUEUED_SENDS = 64;

/** OpenSSH stderr messages that establish a transport/link drop rather than a remote command signal exit. */
const SSH_LINK_LOSS_STDERR =
	/^(?!\[worker\]|kex_exchange_identification:)(?!.*no matching host key)(?:.*\b(?:timeout,\s*server\b.*not responding|closed by remote host|broken pipe|connection reset|software caused connection abort|connection timed out|operation timed out|connection closed by|connection to \S+(?:\s+port\s+\d+)?\s+(?:closed|timed out)|network is unreachable|network is down|host is down|host is unreachable|no route to host|packet_write_wait|ssh_packet_write_poll|ssh_dispatch_run_fatal|corrupted mac|mux_client_read_packet)|disconnected from\b)/iu;

function isSshLinkLossStderr(stderrTail: string | undefined): boolean {
	if (!stderrTail) return false;
	for (const rawLine of stderrTail.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (line.length === 0) continue;
		// Worker-origin diagnostic lines are never OpenSSH transport disconnects.
		if (line.startsWith("[worker]")) continue;
		if (SSH_LINK_LOSS_STDERR.test(line)) return true;
	}
	return false;
}

/**
 * The env whitelist exported to the remote worker. Nothing from the
 * orchestrator's process.env crosses the wire; the WorkerSpec already carries
 * the resolved connection (whose URL resolves on the remote host, so a
 * localhost-served model plane is per-host by construction) and any
 * orchestrator-supplied credential.
 */
function remoteEnvAssignments(host: SshHostEndpoint): string {
	// `$$` is the login shell's pid, and it leads the process group the remote
	// command runs in. `exec` replaces that shell in place, so the worker
	// inherits both the pid and the group leadership, and the value it announces
	// is the group an abort must signal.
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
	detach?: { runId: string; token: string },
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
		// Probe the link so a silent drop exits 255 promptly instead of hanging on TCP retransmit timeouts.
		"-o",
		`ServerAliveInterval=${DEFAULT_SSH_SERVER_ALIVE_INTERVAL_SEC}`,
		"-o",
		`ServerAliveCountMax=${DEFAULT_SSH_SERVER_ALIVE_COUNT_MAX}`,
		// The channel is a byte pipe, never a terminal: a pty would translate
		// newlines and inject control sequences into the NDJSON stream.
		tty ? "-t" : "-T",
	];
	if (host.port !== undefined) args.push("-p", String(host.port));
	if (host.identityFile) args.push("-i", host.identityFile);
	if (host.user) args.push("-l", host.user);
	// Terminate OpenSSH options before destination so host cannot be parsed as a flag and `--` is not sent to remote sh.
	args.push("--", host.host, remoteCommand);
	return args;
}

function runSshControl(
	sshBinary: string,
	host: SshHostEndpoint,
	remoteCommand: string,
	label: string,
	input?: string,
): Promise<string | null> {
	return runCommandVector(sshBinary, buildSshArgs(host, remoteCommand), {
		timeoutMs: 15_000,
		maxOutputBytes: 4096,
		killGraceMs: 200,
		baseEnv: process.env,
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
	return `ok=0; ${checks.join("; ")}; [ "$ok" -eq 1 ] || exit 1`;
}

/** Terminate a remote worker process group over SSH (TERM with bounded grace, then KILL). Returns null on verified exit. */
export function killRemoteWorkerGroup(
	host: SshHostEndpoint,
	pid: number | null,
	processGroupId: number | null,
	sshBinary = "ssh",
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
	const command = [
		`kill -0 ${target} 2>/dev/null || exit 0`,
		// Verify the live pid is still a PanCode worker before signalling so PID reuse cannot kill an unrelated process.
		// BusyBox ps has no -p, so Linux reads /proc and macOS falls back to wide ps.
		`cmd=$(tr '\\0' ' ' 2>/dev/null </proc/${checkPid}/cmdline || ps -ww -p ${checkPid} -o args= 2>/dev/null) || exit 1`,
		`cmd=\${cmd#"\${cmd%%[! ]*}"}; cmd=\${cmd%"\${cmd##*[! ]}"}`,
		workerIdentityCheck(remoteWorkerEntry(host)),
		`kill -TERM ${target} 2>/dev/null || exit 1`,
		`for attempt in 1 2 3; do kill -0 ${target} 2>/dev/null || exit 0; sleep 1; done`,
		`kill -KILL ${target} 2>/dev/null || { kill -0 ${target} 2>/dev/null && exit 1; exit 0; }`,
		`sleep 1; kill -0 ${target} 2>/dev/null && exit 1; exit 0`,
	].join("; ");
	return runSshControl(sshBinary, host, command, "remote worker cleanup");
}

/** Reap an abandoned remote SSH worker through `pancode worker --reap` (verifies meta.json freshness, removes spool). */
export function reapRemoteOrphan(
	host: SshHostEndpoint,
	orphan: RemoteOrphanTarget,
	sshBinary = "ssh",
): Promise<string | null> {
	const input = `${JSON.stringify({ type: "reap", runId: orphan.runId, pid: orphan.pid, processGroupId: orphan.processGroupId })}\n`;
	return runSshControl(sshBinary, host, `exec ${remoteWorkerEntry(host)} --reap`, "remote orphan reap", input);
}

export function createSshWorkerTransport(host: SshHostEndpoint, opts?: SshTransportOptions): WorkerTransport {
	const sshBinary = opts?.sshBinary ?? "ssh";
	const identity: RunHostIdentity = { id: host.id, kind: "ssh", host: host.host };
	return {
		kind: "ssh",
		host: identity,
		spawn(spec, spawnOpts) {
			const cwd = spawnOpts?.cwd ?? process.cwd();
			const detachRunId = spec.telemetryContext?.runId;
			const detach =
				detachRunId !== undefined ? { runId: detachRunId, token: randomBytes(16).toString("hex") } : undefined;
			const sshSpec = workerSpecForSshHost(host, spec, detach);
			const reconnectBudgetMs = opts?.reconnectBudgetMs ?? DEFAULT_RECONNECT_BUDGET_MS;
			const reconnectInitialDelayMs = opts?.reconnectInitialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS;
			let remoteAttestation: WorkerAttestation | null = null;
			let remoteCleanup: Promise<string | null> | null = null;
			let cancellationRequested = false;
			let abortedByHost = false;
			let channelFailureTriggeredCleanup = false;
			let settled = false;
			let detachedReconnecting = false;
			let attachReady = false;
			let activeAttachWorker: SpawnedWorker | null = null;
			const pendingSends: unknown[] = [];
			const sleepAbort = new AbortController();
			let bulkSeq = 0;
			let controlSeq = 0;
			let evidenceGap = false;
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
			const baseSpawnOpts = {
				...(opts?.shutdownGraceMs !== undefined ? { shutdownGraceMs: opts.shutdownGraceMs } : {}),
				...forwarded,
				env: process.env,
			};
			const worker = spawnWorkerProcess(sshBinary, buildSshArgs(host, buildRemoteWorkerCommand(host, cwd)), sshSpec, {
				...baseSpawnOpts,
				admitClock: spawnOpts?.now ?? Date.now,
				onFrame: (kind) => {
					if (kind === "bulk") bulkSeq += 1;
					else if (kind === "gap") evidenceGap = true;
				},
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

			const monotonicNow = spawnOpts?.monotonicNow ?? (() => performance.now());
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

			const promise = worker.promise.then(async (result) => {
				const unrequested = !abortedByHost && !channelFailureTriggeredCleanup && (result.hostSignals?.length ?? 0) === 0;
				const preStartFailure =
					unrequested && remoteAttestation === null && (result.exitCode === 255 || result.signal !== null);
				const detachedReplay =
					detach !== undefined && result.exitCode === WORKER_STDOUT_DETACHED_REPLAY_EXIT && result.signal === null;
				const linkLost =
					unrequested &&
					remoteAttestation !== null &&
					(result.signal !== null || detachedReplay || (result.exitCode === 255 && isSshLinkLossStderr(result.stderrTail)))
						? remoteAttestation
						: null;

				let lastAttachErr = "";
				let failedAttach: SpawnedWorkerResult | undefined;
				let confirmedResult: SpawnedWorkerResult | null = null;
				let sawExit = false;
				if (linkLost !== null && detach !== undefined && !evidenceGap && !result.channelFailure) {
					detachedReconnecting = true;
					let deadline: number | null = null;
					let delayMs = reconnectInitialDelayMs;
					for (let attempt = 0; !abortedByHost; attempt += 1) {
						if (attempt > 0) {
							if (deadline !== null && monotonicNow() >= deadline) break;
							const waitMs = deadline === null ? delayMs : Math.min(delayMs, Math.max(0, deadline - monotonicNow()));
							if (waitMs > 0) await sleep(waitMs, undefined, { signal: sleepAbort.signal }).catch(() => undefined);
							if (abortedByHost) break;
						}
						const fromSeq = bulkSeq;
						let completion: { exitCode: number; seq: number } | undefined;
						let acknowledged = false;
						let failedBeforeAck = false;
						attachReady = false;
						const attachWorker = spawnWorkerProcess(
							sshBinary,
							buildSshArgs(host, `exec ${remoteWorkerEntry(host)} --attach`),
							sshSpec,
							{
								...baseSpawnOpts,
								announceDeadlineMs: Math.min(ATTACH_CONNECT_TIMEOUT_MS, reconnectBudgetMs),
								attachHandshake: {
									initialFrame: {
										type: "attach",
										runId: detach.runId,
										token: detach.token,
										fromSeq,
										fromControlSeq: controlSeq,
									},
									attestation: linkLost,
								},
								...(onChannelFailure !== undefined ? { onChannelFailure } : {}),
								onFrame: (kind) => {
									detachedReconnecting = false;
									if (kind === "bulk") bulkSeq += 1;
									else if (kind === "control") controlSeq += 1;
									else if (kind === "gap") evidenceGap = true;
									else if (typeof kind === "object") {
										sawExit = true;
										completion = kind;
									}
									if (!attachReady) {
										attachReady = true;
										for (const queued of pendingSends.splice(0)) attachWorker.send?.(queued);
									}
									// stderr can overtake the last stdout frame (#15).
									if (!acknowledged && !evidenceGap && !abortedByHost && completion?.seq === bulkSeq) {
										// A parent slower than the attach's ack window writes this ack to an attach already gone.
										failedBeforeAck = attachWorker.lastChannelFailure?.() != null;
										acknowledged = attachWorker.send?.({ type: "attach_ack", seq: bulkSeq }) === true;
									}
								},
							},
						);
						activeAttachWorker = attachWorker;
						handoffEvents(attachWorker.events);
						const reattached = await attachWorker.promise;
						activeAttachWorker = null;
						if (reattached.stderrTail) lastAttachErr = reattached.stderrTail;
						if (abortedByHost) break;
						const linkDroppedAfterAck = reattached.exitCode === 255 || reattached.signal !== null;
						const cleanAttachExit =
							reattached.signal === null && reattached.exitCode === completion?.exitCode && !reattached.evidenceIncomplete;
						if (
							acknowledged &&
							!evidenceGap &&
							completion !== undefined &&
							completion.seq === bulkSeq &&
							!failedBeforeAck &&
							(cleanAttachExit || (linkDroppedAfterAck && (reattached.signal !== null || !reattached.evidenceIncomplete)))
						) {
							const { evidenceIncomplete: _ei, channelFailure: _ackWrite, ...reattachedKept } = reattached;
							const combinedStderr = [result.stderrTail, reattached.stderrTail].filter(Boolean).join("\n");
							confirmedResult = {
								...reattachedKept,
								exitCode: completion.exitCode,
								signal: null,
								...(combinedStderr ? { stderrTail: combinedStderr } : {}),
							};
							break;
						}
						failedAttach = reattached;
						if (evidenceGap || reattached.channelFailure || acknowledged) break;
						if (reattached.exitCode === 255 || reattached.signal !== null) {
							detachedReconnecting = true;
							if (bulkSeq > fromSeq) {
								deadline = null;
								delayMs = reconnectInitialDelayMs;
							} else if (deadline === null) deadline = monotonicNow() + reconnectBudgetMs;
							else delayMs = Math.min(MAX_RECONNECT_DELAY_MS, delayMs * 2);
							continue;
						}
						// Any non-255 attach exit without confirmed state:"exited" breaks to killRemote() before settling.
						break;
					}
					detachedReconnecting = false;
				}

				const isLinkLoss = linkLost !== null && !abortedByHost;
				if (confirmedResult === null && isLinkLoss && !sawExit) killRemote();
				settled = true;
				pendingSends.length = 0;
				handoffEvents(null);
				if (confirmedResult !== null) return confirmedResult;
				const failure = await remoteCleanup;
				// After verified kill, remove the dead worker's spool via --reap (uses remote pancodeStateDir).
				if (linkLost !== null && detach !== undefined && failure === null && !sawExit) {
					await reapRemoteOrphan(
						host,
						{ runId: detach.runId, hostId: host.id, pid: linkLost.pid, processGroupId: linkLost.processGroupId },
						sshBinary,
					);
				}
				if (!failure && !preStartFailure && !isLinkLoss) return result;
				const cause = result.signal !== null ? `ssh signal ${result.signal}` : "ssh exit 255";
				const [channelFailure, note] = isLinkLoss
					? [
							"ssh_link" as const,
							`[worker] SSH link to host '${host.id}' (${host.host}) ${detach !== undefined ? "lost and reattach failed" : `lost (${cause})`}; ${sawExit ? "remote replay not confirmed" : failure === null ? "remote worker group terminated" : `${failure} (remote worker may still be running)`}`,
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
					...(failedAttach?.evidenceIncomplete ? { evidenceIncomplete: failedAttach.evidenceIncomplete } : {}),
					...(channelFailure !== undefined
						? { channelFailure: failedAttach?.channelFailure ?? result.channelFailure ?? channelFailure }
						: {}),
					...(failure !== null ? { remoteCleanupIncomplete: true } : {}),
					stderrTail: [result.stderrTail, isLinkLoss ? lastAttachErr : "", note].filter(Boolean).join("\n"),
				};
			});

			const heartbeatAt = {
				get current() {
					return (activeAttachWorker ?? worker).heartbeatAt.current;
				},
				get monotonic() {
					const stamp = (activeAttachWorker ?? worker).heartbeatAt;
					return stamp.monotonic ?? stamp.current;
				},
			};

			return {
				...worker,
				heartbeatAt,
				events: splicedEvents,
				isDetached: () => detachedReconnecting,
				send(value: unknown): boolean {
					if (settled) return false;
					if (activeAttachWorker !== null && attachReady) return activeAttachWorker.send?.(value) ?? false;
					if (detachedReconnecting || activeAttachWorker !== null) {
						if (pendingSends.length < MAX_QUEUED_SENDS) {
							pendingSends.push(value);
							return true;
						}
						return false;
					}
					return worker.send?.(value) ?? false;
				},
				abort() {
					if (settled) return;
					abortedByHost = true;
					sleepAbort.abort();
					activeAttachWorker?.abort();
					killRemote();
					worker.abort();
				},
				promise,
			};
		},
	};
}
