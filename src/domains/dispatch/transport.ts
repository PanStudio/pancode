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

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { AI_AGENT_NAME } from "../../core/agent-environment.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { shellQuote } from "../../core/shell-quote.js";
import {
	isControlLine,
	parseBulkFrame,
	parseControlFrame,
	WORKER_BULK_FRAME_MAX_BYTES,
} from "../../lib/worker-wire/protocol.js";
import type { WorkerSpec } from "../../lib/worker-wire/spec-contract.js";
import type { RunNodeIdentity } from "./types.js";
import { createLineReader } from "./worker-channel/line-reader.js";
import { type SpawnedWorker, spawnWorkerProcess, type WorkerProcessOptions } from "./worker-spawn.js";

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
const RECONNECT_SUSPEND_GAP_MS = 15_000;
const ATTACH_STDERR_TAIL_BYTES = 4096;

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

function buildRemoteAttachCommand(node: SshNodeEndpoint, cwd: string): string {
	return `cd ${shellQuote(cwd)} && exec ${remoteWorkerEntry(node)} --attach`;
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

/** Terminate a remote worker process group over SSH (TERM with bounded grace, then KILL). Returns null on verified exit. */
export function killRemoteWorkerGroup(
	node: SshNodeEndpoint,
	pid: number | null,
	processGroupId: number | null,
	sshBinary = "ssh",
): Promise<string | null> {
	const target = processGroupId !== null ? -processGroupId : pid !== null ? pid : null;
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

/** Splice an initial worker bulk stream with frames replayed across one or more SSH reattach attempts. */
function createSplicedEventStream(initial: AsyncIterable<unknown>) {
	let delivered = 0;
	let initialStarted = false;
	let resolveInitial!: () => void;
	const initialDrained = new Promise<void>((resolve) => {
		resolveInitial = resolve;
	});
	const queue: unknown[] = [];
	let ended = false;
	let wake: (() => void) | null = null;
	const notify = (): void => {
		wake?.();
		wake = null;
	};
	const events: AsyncIterableIterator<unknown> = (async function* () {
		initialStarted = true;
		try {
			for await (const frame of initial) {
				delivered += 1;
				yield frame;
			}
		} finally {
			resolveInitial();
		}
		while (true) {
			if (queue.length > 0) {
				yield queue.shift();
				continue;
			}
			if (ended) return;
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
		}
	})();
	return {
		events,
		delivered: () => delivered,
		awaitInitialDrain: () => (initialStarted ? initialDrained : Promise.resolve()),
		push(frame: unknown): void {
			delivered += 1;
			queue.push(frame);
			notify();
		},
		end(): void {
			ended = true;
			notify();
		},
	};
}

interface AttachAttemptResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stderr: string;
}

function runRemoteAttachAttempt(opts: {
	sshBinary: string;
	node: SshNodeEndpoint;
	cwd: string;
	detach: { runId: string; token: string };
	fromSeq: number;
	connectTimeoutMs: number;
	onChild: (child: ChildProcess | null) => void;
	onBulkFrame: (frame: unknown) => void;
	onHeartbeat: () => void;
	onControl?: (frame: { kind: "heartbeat" | "cancel_ack" }) => void;
}): Promise<AttachAttemptResult> {
	return new Promise((resolve) => {
		const child = spawn(opts.sshBinary, buildSshArgs(opts.node, buildRemoteAttachCommand(opts.node, opts.cwd)), {
			stdio: ["pipe", "pipe", "pipe"],
			env: process.env,
		});
		opts.onChild(child);
		let stderr = "";
		let done = false;
		let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
			connectTimer = null;
			appendErr(`[worker] reattach attempt timed out waiting for worker response (${opts.connectTimeoutMs} ms)\n`);
			try {
				child.kill("SIGKILL");
			} catch {
				// Already exited.
			}
			finish(255, null);
		}, opts.connectTimeoutMs);
		connectTimer.unref?.();
		const clearConnectTimer = (): void => {
			if (connectTimer === null) return;
			clearTimeout(connectTimer);
			connectTimer = null;
		};
		const appendErr = (text: string): void => {
			stderr = (stderr + text).slice(-ATTACH_STDERR_TAIL_BYTES);
		};
		const stdoutReader = createLineReader(
			WORKER_BULK_FRAME_MAX_BYTES,
			(line) => {
				const trimmed = line.trim();
				if (trimmed.length === 0) return;
				const parsed = parseBulkFrame(trimmed);
				if (!parsed.ok) return;
				clearConnectTimer();
				opts.onHeartbeat();
				opts.onBulkFrame(parsed.value);
			},
			() => appendErr("[worker] dropped an oversized bulk frame during reattach\n"),
		);
		const stderrReader = createLineReader(
			WORKER_BULK_FRAME_MAX_BYTES,
			(line) => {
				if (isControlLine(line)) {
					const parsed = parseControlFrame(line);
					if (parsed.ok) {
						clearConnectTimer();
						opts.onHeartbeat();
						if (parsed.value.kind === "heartbeat" || parsed.value.kind === "cancel_ack") {
							opts.onControl?.({ kind: parsed.value.kind });
						}
					}
					return;
				}
				appendErr(`${line}\n`);
			},
			() => undefined,
		);
		child.stdout?.on("data", (chunk: Buffer) => stdoutReader.write(chunk));
		child.stderr?.on("data", (chunk: Buffer) => stderrReader.write(chunk));
		child.stdin?.on("error", () => undefined);
		child.stdin?.write(
			`${JSON.stringify({ type: "attach", runId: opts.detach.runId, token: opts.detach.token, fromSeq: opts.fromSeq })}\n`,
		);
		const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
			if (done) return;
			done = true;
			clearConnectTimer();
			opts.onChild(null);
			const outRem = stdoutReader.takeRemainder()?.trim();
			if (outRem) {
				const parsed = parseBulkFrame(outRem);
				if (parsed.ok) {
					opts.onHeartbeat();
					opts.onBulkFrame(parsed.value);
				}
			}
			const rem = stderrReader.takeRemainder();
			if (rem && !isControlLine(rem)) appendErr(rem);
			resolve({ exitCode, signal, stderr: stderr.trim() });
		};
		child.once("error", (err) => {
			appendErr(`[worker] reattach spawn error: ${err.message}\n`);
			finish(255, null);
		});
		child.once("close", (code, signal) => finish(code, signal));
	});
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
			const reconnectBudgetMs = opts?.reconnectBudgetMs ?? DEFAULT_RECONNECT_BUDGET_MS;
			const reconnectInitialDelayMs = opts?.reconnectInitialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS;
			const remote: { pid: number | null; processGroupId: number | null } = { pid: null, processGroupId: null };
			let remoteCleanup: Promise<string | null> | null = null;
			let cancellationRequested = false;
			let abortedByHost = false;
			let channelFailureTriggeredCleanup = false;
			let settled = false;
			let detachedReconnecting = false;
			let activeAttachChild: ChildProcess | null = null;
			let cancelSleep: (() => void) | null = null;
			const killRemote = (): void => {
				if (settled || remoteCleanup !== null) return;
				cancellationRequested = true;
				if (remote.processGroupId === null && remote.pid === null) return;
				remoteCleanup = killRemoteWorkerGroup(node, remote.pid, remote.processGroupId, sshBinary);
			};
			const { cwd: _consumedCwd, onAnnounce, onForcedKill, onChannelFailure, ...forwarded } = spawnOpts ?? {};
			const worker = spawnWorkerProcess(
				sshBinary,
				buildSshArgs(node, buildRemoteWorkerCommand(node, cwd)),
				workerSpecForSshNode(node, spec, detach),
				{
					...(opts?.shutdownGraceMs !== undefined ? { shutdownGraceMs: opts.shutdownGraceMs } : {}),
					...forwarded,
					env: process.env,
					onAnnounce: (attestation) => {
						remote.pid = attestation.pid;
						remote.processGroupId = attestation.processGroupId;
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
				},
			);

			const now = spawnOpts?.now ?? Date.now;
			const monotonicNow = spawnOpts?.monotonicNow ?? (() => performance.now());
			const stampHeartbeat = (): void => {
				worker.heartbeatAt.monotonic = monotonicNow();
				worker.heartbeatAt.current = now();
			};
			const stream = createSplicedEventStream(worker.events);

			const abortableSleep = (ms: number): Promise<void> =>
				new Promise<void>((resolve) => {
					if (abortedByHost || ms <= 0) {
						resolve();
						return;
					}
					const timer = setTimeout(() => {
						cancelSleep = null;
						resolve();
					}, ms);
					cancelSleep = () => {
						clearTimeout(timer);
						cancelSleep = null;
						resolve();
					};
				});

			const promise = worker.promise.then(async (result) => {
				const unrequested = !abortedByHost && !channelFailureTriggeredCleanup && (result.hostSignals?.length ?? 0) === 0;
				const preStartFailure = unrequested && remote.pid === null && (result.exitCode === 255 || result.signal !== null);
				const linkLost =
					unrequested &&
					remote.pid !== null &&
					(result.signal !== null || (result.exitCode === 255 && SSH_LINK_LOSS_STDERR.test(result.stderrTail ?? "")));

				if (linkLost && detach !== undefined) {
					detachedReconnecting = true;
					await stream.awaitInitialDrain();
					// Window starts only after the first failed post-wake reconnect so a multi-hour host sleep never
					// exhausts the budget before attempting recovery.
					let deadline: number | null = null;
					let delayMs = reconnectInitialDelayMs;
					let attempt = 0;
					let lastErr = "";
					while (!abortedByHost) {
						if (attempt > 0) {
							if (deadline !== null && monotonicNow() >= deadline) break;
							const waitMs = deadline === null ? delayMs : Math.min(delayMs, Math.max(0, deadline - monotonicNow()));
							const beforeSleep = monotonicNow();
							await abortableSleep(waitMs);
							if (abortedByHost) break;
							const sleepGap = monotonicNow() - beforeSleep - waitMs;
							if (deadline !== null && sleepGap > RECONNECT_SUSPEND_GAP_MS) deadline += sleepGap;
						}
						attempt += 1;
						stampHeartbeat();
						let sawLiveActivity = false;
						const markReattachedLive = (): void => {
							sawLiveActivity = true;
							detachedReconnecting = false;
							stampHeartbeat();
						};
						const reattached = await runRemoteAttachAttempt({
							sshBinary,
							node,
							cwd,
							detach,
							fromSeq: stream.delivered(),
							connectTimeoutMs: Math.min(ATTACH_CONNECT_TIMEOUT_MS, reconnectBudgetMs),
							onChild: (child) => {
								activeAttachChild = child;
							},
							onBulkFrame: (frame) => {
								markReattachedLive();
								stream.push(frame);
							},
							onHeartbeat: markReattachedLive,
							...(forwarded.onControl !== undefined ? { onControl: forwarded.onControl } : {}),
						});
						if (reattached.stderr) lastErr = reattached.stderr;
						if (abortedByHost) break;
						if (reattached.exitCode === 2) break;
						if (reattached.exitCode === 255 || reattached.signal !== null) {
							detachedReconnecting = true;
							if (sawLiveActivity) {
								deadline = null;
								delayMs = reconnectInitialDelayMs;
							} else if (deadline === null) {
								deadline = monotonicNow() + reconnectBudgetMs;
							} else {
								delayMs = Math.min(MAX_RECONNECT_DELAY_MS, delayMs * 2);
							}
							continue;
						}
						detachedReconnecting = false;
						settled = true;
						stream.end();
						const { channelFailure: _cf, evidenceIncomplete: _ei, ...kept } = result;
						const combinedStderr = [result.stderrTail, reattached.stderr].filter(Boolean).join("\n");
						return {
							...kept,
							exitCode: reattached.exitCode ?? 1,
							signal: null,
							...(combinedStderr ? { stderrTail: combinedStderr } : {}),
						};
					}
					detachedReconnecting = false;
					if (!abortedByHost) killRemote();
					settled = true;
					stream.end();
					const cleanupFailure = await remoteCleanup;
					if (abortedByHost) {
						return {
							...result,
							exitCode: result.exitCode === 0 ? 1 : result.exitCode,
							...(cleanupFailure !== null
								? {
										remoteCleanupIncomplete: true,
										stderrTail: [result.stderrTail, `[worker] ${cleanupFailure}`].filter(Boolean).join("\n"),
									}
								: {}),
						};
					}
					const note =
						cleanupFailure === null
							? `[worker] SSH link to node '${node.id}' (${node.host}) lost and reattach failed; remote worker group terminated`
							: `[worker] SSH link to node '${node.id}' (${node.host}) lost and reattach failed; ${cleanupFailure} (remote worker may still be running)`;
					return {
						...result,
						exitCode: result.exitCode === 0 ? 1 : result.exitCode,
						channelFailure: result.channelFailure ?? ("ssh_link" as const),
						...(cleanupFailure !== null ? { remoteCleanupIncomplete: true } : {}),
						stderrTail: [result.stderrTail, lastErr, note].filter(Boolean).join("\n"),
					};
				}

				if (linkLost) killRemote();
				settled = true;
				stream.end();
				const failure = await remoteCleanup;
				if (!failure && !preStartFailure && !linkLost) return result;
				const notes: string[] = [];
				const cause = result.signal !== null ? `ssh signal ${result.signal}` : "ssh exit 255";
				if (preStartFailure) {
					notes.push(`[worker] SSH connection to node '${node.id}' (${node.host}) failed before worker started (${cause})`);
				} else if (linkLost) {
					notes.push(
						failure === null
							? `[worker] SSH link to node '${node.id}' (${node.host}) lost (${cause}); remote worker group terminated`
							: `[worker] SSH link to node '${node.id}' (${node.host}) lost (${cause}); ${failure} (remote worker may still be running)`,
					);
				}
				if (failure && !linkLost) notes.push(`[worker] ${failure}`);
				const stderrTail = [result.stderrTail, ...notes].filter(Boolean).join("\n");
				return {
					...result,
					exitCode: result.exitCode === 0 ? 1 : result.exitCode,
					...(preStartFailure
						? { channelFailure: result.channelFailure ?? ("ssh_connect" as const) }
						: linkLost
							? {
									channelFailure: result.channelFailure ?? ("ssh_link" as const),
									...(failure !== null ? { remoteCleanupIncomplete: true } : {}),
								}
							: {}),
					stderrTail,
				};
			});

			return {
				...worker,
				events: stream.events,
				isDetached: () => detachedReconnecting,
				send(value: unknown): boolean {
					if (activeAttachChild?.stdin && !activeAttachChild.stdin.destroyed) {
						try {
							activeAttachChild.stdin.write(`${JSON.stringify(value)}\n`);
							return true;
						} catch {
							return false;
						}
					}
					return worker.send?.(value) ?? false;
				},
				abort() {
					if (settled) return;
					abortedByHost = true;
					cancelSleep?.();
					if (activeAttachChild !== null) {
						try {
							activeAttachChild.kill("SIGTERM");
						} catch {
							// Already exited.
						}
					}
					killRemote();
					worker.abort();
				},
				promise,
			};
		},
	};
}
