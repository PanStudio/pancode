// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Worker transport ladder.
 *
 * One interface, one wire protocol: a WorkerSpec JSON line into the worker's
 * stdin, NDJSON events out of its stdout, stderr tail for diagnostics. The
 * `local` tier is today's subprocess fork; the `ssh` tier launches the same
 * worker entry on a remote node over an SSH-tunneled channel. Container and
 * cloud tiers are future implementors of this same interface, not variations
 * of the protocol.
 *
 * SSH tier invariants:
 *   - The remote environment is a whitelist, never the orchestrator's
 *     process.env. Remote workers default to a user-managed connection lifecycle
 *     so a worker on a node that serves models for the operator can never
 *     evict a resident model.
 *   - The orchestrator cwd is entered on the remote node (shared-filesystem
 *     assumption; path parity is a doctor preflight, and placement refuses
 *     nodes that have not passed it).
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
import type { WorkerAttestation } from "../../lib/worker-wire/protocol.js";
import { DETACH_RUN_ID_RE, type WorkerSpec } from "../../lib/worker-wire/spec-contract.js";
import type { RemoteOrphanTarget } from "./orphan-recovery.js";
import type { RunNodeIdentity } from "./types.js";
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
 * fleet node was dropped at the seam. Assigning the wider option literal to the
 * narrower parameter is legal, so nothing complained.
 */
export type WorkerTransportSpawnOptions = Omit<WorkerProcessOptions, "env">;

export interface WorkerTransport {
	readonly kind: WorkerTransportKind;
	readonly node: RunNodeIdentity;
	spawn(spec: WorkerSpec, opts?: WorkerTransportSpawnOptions): SpawnedWorker;
}

/** Connection facts for one SSH-reachable fleet node. */
export interface SshNodeEndpoint {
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
	 * their node. "manage" is an explicit per-node opt-in.
	 */
	residency?: "observe" | "manage";
	connectTimeoutSec?: number;
	/**
	 * Operator-declared capability labels for this node, exported to the remote
	 * worker so its announcement attests the configured labels alongside the
	 * resource values it observes.
	 */
	labels?: ReadonlyArray<string>;
}

export interface SshTransportOptions {
	/** ssh client binary; contract tests substitute a fake shim. */
	sshBinary?: string;
	shutdownGraceMs?: number;
	/** Total reconnect budget after a post-announce SSH drop before failing the run (default 5 min). */
	reconnectBudgetMs?: number;
	/** Initial reconnect backoff delay in ms (default 2000 ms). */
	reconnectInitialDelayMs?: number;
}

export const LOCAL_NODE_ID = "local";

export function localNodeIdentity(): RunNodeIdentity {
	return { id: LOCAL_NODE_ID, kind: "local" };
}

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
	/timeout,\s*server\b.*not responding|closed by remote host|broken pipe|connection reset by peer|connection timed out|connection closed by|network is unreachable|no route to host|packet_write_wait/iu;

/**
 * The env whitelist exported to the remote worker. Nothing from the
 * orchestrator's process.env crosses the wire; the WorkerSpec already carries
 * the resolved connection (whose URL resolves on the remote node, so a
 * localhost-served model plane is per-node by construction) and any
 * orchestrator-supplied credential.
 */
function remoteEnvAssignments(node: SshNodeEndpoint): string {
	// `$$` is the login shell's pid, and it leads the process group the remote
	// command runs in. `exec` replaces that shell in place, so the worker
	// inherits both the pid and the group leadership, and the value it announces
	// is the group an abort must signal.
	const labels = (node.labels ?? []).map((label) => label.trim()).filter((label) => label.length > 0);
	const labelAssignment = labels.length > 0 ? ` PANCODE_WORKER_LABELS=${shellQuote(labels.join(","))}` : "";
	return `AI_AGENT=${AI_AGENT_NAME} PANCODE_WORKER_PGID=$$${labelAssignment}`;
}

type ConnectionLifecycle = NonNullable<WorkerSpec["connection"]["lifecycle"]>;

export function resolveSshConnectionLifecycle(
	residency: SshNodeEndpoint["residency"],
	connectionLifecycle: WorkerSpec["connection"]["lifecycle"],
): ConnectionLifecycle {
	if (connectionLifecycle === "user-managed" || residency !== "manage") return "user-managed";
	return "pancode-managed";
}

function workerSpecForSshNode(
	node: SshNodeEndpoint,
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
			lifecycle: resolveSshConnectionLifecycle(node.residency, spec.connection.lifecycle),
		},
	};
}

function remoteWorkerEntry(node: SshNodeEndpoint): string {
	return node.pancodeEntry !== undefined && node.pancodeEntry.trim().length > 0
		? node.pancodeEntry.trim()
		: DEFAULT_REMOTE_PANCODE_ENTRY;
}

function buildRemoteWorkerCommand(node: SshNodeEndpoint, cwd: string): string {
	return `cd ${shellQuote(cwd)} && exec env ${remoteEnvAssignments(node)} ${remoteWorkerEntry(node)}`;
}

function buildRemoteAttachCommand(node: SshNodeEndpoint): string {
	return `exec ${remoteWorkerEntry(node)} --attach`;
}

function buildRemoteReapCommand(node: SshNodeEndpoint): string {
	return `exec ${remoteWorkerEntry(node)} --reap`;
}

export function buildSshArgs(node: SshNodeEndpoint, remoteCommand: string): string[] {
	const connectTimeout = node.connectTimeoutSec ?? DEFAULT_SSH_CONNECT_TIMEOUT_SEC;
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
		"-T",
	];
	if (node.port !== undefined) args.push("-p", String(node.port));
	if (node.identityFile !== undefined && node.identityFile.length > 0) args.push("-i", node.identityFile);
	if (node.user !== undefined && node.user.length > 0) args.push("-l", node.user);
	args.push(node.host, "--", remoteCommand);
	return args;
}

function validRemoteId(value: number | null): number | null {
	return value !== null && Number.isSafeInteger(value) && value > 1 ? value : null;
}

/** Terminate a remote worker process group over SSH (TERM with bounded grace, then KILL). Returns null on verified exit. */
export function killRemoteWorkerGroup(
	node: SshNodeEndpoint,
	pid: number | null,
	processGroupId: number | null,
	sshBinary = "ssh",
): Promise<string | null> {
	if (
		(processGroupId !== null && validRemoteId(processGroupId) === null) ||
		(pid !== null && validRemoteId(pid) === null)
	) {
		return Promise.resolve("remote worker cleanup refused: invalid remote pid or process group");
	}
	const target = processGroupId !== null ? -processGroupId : pid;
	if (target === null) return Promise.resolve(null);
	const command = [
		`kill -0 ${target} 2>/dev/null || exit 0`,
		`kill -TERM ${target} 2>/dev/null || exit 1`,
		`for attempt in 1 2 3; do kill -0 ${target} 2>/dev/null || exit 0; sleep 1; done`,
		`kill -KILL ${target} 2>/dev/null || { kill -0 ${target} 2>/dev/null && exit 1; exit 0; }`,
		`sleep 1; kill -0 ${target} 2>/dev/null && exit 1; exit 0`,
	].join("; ");
	return runCommandVector(sshBinary, buildSshArgs(node, command), {
		timeoutMs: 15_000,
		maxOutputBytes: 4096,
		killGraceMs: 200,
	}).then(
		(result) =>
			result.exitCode === 0 && !result.timedOut && !result.cleanupIncomplete
				? null
				: "remote worker cleanup could not be completed",
		() => "remote worker cleanup channel could not be started",
	);
}

/** Reap an abandoned remote SSH worker at startup through `pancode worker --reap` (verifies meta.json + args, cleans spool). */
export function reapRemoteOrphan(
	node: SshNodeEndpoint,
	orphan: RemoteOrphanTarget,
	sshBinary = "ssh",
): Promise<string | null> {
	if (
		!DETACH_RUN_ID_RE.test(orphan.runId) ||
		validRemoteId(orphan.pid) === null ||
		(orphan.processGroupId !== null && validRemoteId(orphan.processGroupId) === null)
	) {
		return Promise.resolve("remote orphan reap refused: invalid runId, pid or process group");
	}
	return runCommandVector(sshBinary, buildSshArgs(node, buildRemoteReapCommand(node)), {
		input: `${JSON.stringify({ type: "reap", runId: orphan.runId, pid: orphan.pid, processGroupId: orphan.processGroupId })}\n`,
		timeoutMs: 15_000,
		maxOutputBytes: 4096,
		killGraceMs: 200,
	}).then(
		(result) =>
			result.exitCode === 0 && !result.timedOut && !result.cleanupIncomplete
				? null
				: "remote orphan reap could not be completed",
		() => "remote orphan reap channel could not be started",
	);
}

/** Ask `pancode worker --attach` to remove the spool directory in its own `pancodeStateDir()` after verified kill. */
function removeRemoteSpoolViaAttach(
	sshBinary: string,
	node: SshNodeEndpoint,
	detach: { runId: string; token: string },
): Promise<void> {
	return runCommandVector(sshBinary, buildSshArgs(node, buildRemoteAttachCommand(node)), {
		input: `${JSON.stringify({ type: "attach", runId: detach.runId, token: detach.token, fromSeq: 0, fromControlSeq: 0, removeOnly: true })}\n`,
		timeoutMs: 10_000,
		maxOutputBytes: 1024,
	}).then(
		() => undefined,
		() => undefined,
	);
}

function linkLossResult(
	node: SshNodeEndpoint,
	result: SpawnedWorkerResult,
	cleanupFailure: string | null,
	label: string,
	extraStderr?: string,
): SpawnedWorkerResult {
	const note =
		cleanupFailure === null
			? `[worker] SSH link to node '${node.id}' (${node.host}) ${label}; remote worker group terminated`
			: `[worker] SSH link to node '${node.id}' (${node.host}) ${label}; ${cleanupFailure} (remote worker may still be running)`;
	return {
		...result,
		exitCode: result.exitCode === 0 ? 1 : result.exitCode,
		channelFailure: result.channelFailure ?? ("ssh_link" as const),
		...(cleanupFailure !== null ? { remoteCleanupIncomplete: true } : {}),
		stderrTail: [result.stderrTail, extraStderr, note].filter(Boolean).join("\n"),
	};
}

export function createSshWorkerTransport(node: SshNodeEndpoint, opts?: SshTransportOptions): WorkerTransport {
	const sshBinary = opts?.sshBinary ?? "ssh";
	const identity: RunNodeIdentity = { id: node.id, kind: "ssh", host: node.host };
	return {
		kind: "ssh",
		node: identity,
		spawn(spec, spawnOpts) {
			const cwd = spawnOpts?.cwd ?? process.cwd();
			const detachRunId = spec.telemetryContext?.runId;
			const detach =
				detachRunId !== undefined ? { runId: detachRunId, token: randomBytes(16).toString("hex") } : undefined;
			const sshSpec = workerSpecForSshNode(node, spec, detach);
			const reconnectBudgetMs = opts?.reconnectBudgetMs ?? DEFAULT_RECONNECT_BUDGET_MS;
			const reconnectInitialDelayMs = opts?.reconnectInitialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS;
			const remote: { pid: number | null; processGroupId: number | null; attestation: WorkerAttestation | null } = {
				pid: null,
				processGroupId: null,
				attestation: null,
			};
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
			const killRemote = (): void => {
				if (settled || remoteCleanup !== null) return;
				cancellationRequested = true;
				if (remote.processGroupId === null && remote.pid === null) return;
				remoteCleanup = killRemoteWorkerGroup(node, remote.pid, remote.processGroupId, sshBinary);
			};
			const { cwd: _consumedCwd, onAnnounce, onForcedKill, onChannelFailure, ...forwarded } = spawnOpts ?? {};
			const worker = spawnWorkerProcess(sshBinary, buildSshArgs(node, buildRemoteWorkerCommand(node, cwd)), sshSpec, {
				...(opts?.shutdownGraceMs !== undefined ? { shutdownGraceMs: opts.shutdownGraceMs } : {}),
				...forwarded,
				env: process.env,
				onFrame: (kind) => {
					if (kind === "bulk") bulkSeq += 1;
				},
				onAnnounce: (attestation) => {
					remote.pid = attestation.pid;
					remote.processGroupId = attestation.processGroupId;
					remote.attestation = attestation;
					if (cancellationRequested) killRemote();
					onAnnounce?.(attestation);
				},
				onForcedKill: () => {
					abortedByHost = true;
					killRemote();
					onForcedKill?.();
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
			const iterQueue: Array<AsyncIterable<unknown> | null> = [];
			let wakeIter: (() => void) | null = null;
			const handoffEvents = (iter: AsyncIterable<unknown> | null): void => {
				iterQueue.push(iter);
				wakeIter?.();
				wakeIter = null;
			};
			let firstDrained: Promise<void> | null = null;
			const splicedEvents: AsyncIterableIterator<unknown> = (async function* () {
				let doneFirst!: () => void;
				firstDrained = new Promise<void>((resolve) => {
					doneFirst = resolve;
				});
				try {
					for await (const frame of worker.events) yield frame;
				} finally {
					doneFirst();
				}
				while (true) {
					while (iterQueue.length === 0) {
						await new Promise<void>((resolve) => {
							wakeIter = resolve;
						});
					}
					const iter = iterQueue.shift() ?? null;
					if (iter === null) return;
					for await (const frame of iter) yield frame;
				}
			})();

			const promise = worker.promise.then(async (result) => {
				const unrequested = !abortedByHost && !channelFailureTriggeredCleanup && (result.hostSignals?.length ?? 0) === 0;
				const preStartFailure = unrequested && remote.pid === null && (result.exitCode === 255 || result.signal !== null);
				const linkLost =
					unrequested &&
					remote.pid !== null &&
					(result.signal !== null || (result.exitCode === 255 && SSH_LINK_LOSS_STDERR.test(result.stderrTail ?? "")));

				let lastAttachErr = "";
				if (linkLost && detach !== undefined && remote.attestation !== null) {
					detachedReconnecting = true;
					await firstDrained;
					let deadline: number | null = null;
					let delayMs = reconnectInitialDelayMs;
					for (let attempt = 0; !abortedByHost; attempt += 1) {
						if (attempt > 0) {
							if (deadline !== null && monotonicNow() >= deadline) break;
							const waitMs = deadline === null ? delayMs : Math.min(delayMs, Math.max(0, deadline - monotonicNow()));
							if (waitMs > 0) await sleep(waitMs, undefined, { signal: sleepAbort.signal }).catch(() => undefined);
							if (abortedByHost) break;
						}
						let sawLive = false;
						let confirmedExited = false;
						attachReady = false;
						const attachWorker = spawnWorkerProcess(sshBinary, buildSshArgs(node, buildRemoteAttachCommand(node)), sshSpec, {
							...(opts?.shutdownGraceMs !== undefined ? { shutdownGraceMs: opts.shutdownGraceMs } : {}),
							...forwarded,
							env: process.env,
							announceDeadlineMs: Math.min(ATTACH_CONNECT_TIMEOUT_MS, reconnectBudgetMs),
							attachHandshake: {
								initialFrame: {
									type: "attach",
									runId: detach.runId,
									token: detach.token,
									fromSeq: bulkSeq,
									fromControlSeq: controlSeq,
								},
								attestation: remote.attestation,
							},
							onFrame: (kind) => {
								sawLive = true;
								detachedReconnecting = false;
								if (kind === "bulk") bulkSeq += 1;
								else if (kind === "control") controlSeq += 1;
								else if (kind === "exited") {
									confirmedExited = true;
									attachWorker.send?.({ type: "attach_ack" });
									return;
								}
								if (!attachReady) {
									attachReady = true;
									for (const queued of pendingSends.splice(0)) attachWorker.send?.(queued);
								}
							},
						});
						activeAttachWorker = attachWorker;
						handoffEvents(attachWorker.events);
						const reattached = await attachWorker.promise;
						activeAttachWorker = null;
						attachReady = false;
						if (reattached.stderrTail) lastAttachErr = reattached.stderrTail;
						if (abortedByHost) break;
						if (confirmedExited) {
							detachedReconnecting = false;
							settled = true;
							pendingSends.length = 0;
							handoffEvents(null);
							const { channelFailure: _cf, evidenceIncomplete: _ei, ...kept } = result;
							const combinedStderr = [result.stderrTail, reattached.stderrTail].filter(Boolean).join("\n");
							return {
								...kept,
								...reattached,
								exitCode: reattached.exitCode ?? 1,
								signal: null,
								...(combinedStderr ? { stderrTail: combinedStderr } : {}),
							};
						}
						if (reattached.exitCode === 255 || reattached.signal !== null) {
							detachedReconnecting = true;
							if (sawLive) {
								deadline = null;
								delayMs = reconnectInitialDelayMs;
							} else if (deadline === null) deadline = monotonicNow() + reconnectBudgetMs;
							else delayMs = Math.min(MAX_RECONNECT_DELAY_MS, delayMs * 2);
							continue;
						}
						// Any non-255 attach exit without confirmed state:"exited" (stale, spool-gone, refused, shell error)
						// breaks to killRemote() before settling so a live remote worker is never orphaned.
						break;
					}
					detachedReconnecting = false;
				}

				if (linkLost && !abortedByHost) killRemote();
				settled = true;
				pendingSends.length = 0;
				handoffEvents(null);
				const failure = await remoteCleanup;
				// Only remove the remote spool when cleanup verified the worker is dead; never delete a live worker's spool.
				if (linkLost && detach !== undefined && failure === null) void removeRemoteSpoolViaAttach(sshBinary, node, detach);
				if (!failure && !preStartFailure && (!linkLost || abortedByHost)) return result;
				const cause = result.signal !== null ? `ssh signal ${result.signal}` : "ssh exit 255";
				if (linkLost && !abortedByHost) {
					return linkLossResult(
						node,
						result,
						failure,
						detach !== undefined ? "lost and reattach failed" : `lost (${cause})`,
						lastAttachErr || undefined,
					);
				}
				const note = preStartFailure
					? `[worker] SSH connection to node '${node.id}' (${node.host}) failed before worker started (${cause})`
					: `[worker] ${failure}`;
				return {
					...result,
					exitCode: result.exitCode === 0 ? 1 : result.exitCode,
					...(preStartFailure ? { channelFailure: result.channelFailure ?? ("ssh_connect" as const) } : {}),
					...(failure !== null ? { remoteCleanupIncomplete: true } : {}),
					stderrTail: [result.stderrTail, note].filter(Boolean).join("\n"),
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
