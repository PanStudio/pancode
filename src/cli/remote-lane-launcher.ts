// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Local launcher entry for marked PanTerm remote-tab panes (`PANTERM_REMOTE`).
 *
 * Runs before local workspace recovery and ordinary project selection, never falls back to local on a marked pane,
 * resolves destinations only from local user `fleet.hosts` (no project overrides), verifies endpoints and builds
 * constrained OpenSSH arguments for both control (`-T`) and viewer (`-tt`) legs through Worker B's trust boundary
 * (`src/lib/panterm/remote-tab-trust.ts`), verifies protocol/version/build parity before releasing saved targets,
 * bridges `lane-ssh` / `lane-result` over a private `-T` control stream, and supervises the `-tt` PTY viewer loop.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { runningBuildId } from "../core/build-info.js";
import { validateSettingsFile } from "../core/config.js";
import type { FleetHostSettings } from "../core/defaults.js";
import { readPancodeVersion, readPantermVersion } from "../core/package-root.js";
import { asRecord } from "../core/type-guards.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import {
	hasControlChars,
	isSafeRemoteTabRef,
	REMOTE_TAB_EXIT_CODES,
	REMOTE_TAB_PROTOCOL_VERSION,
	type RemoteTabHostIdentity,
	type RemoteTabLifecycleState,
} from "../lib/herdr/remote-tab-host.js";
import {
	bindPantermSshWorkspace,
	queryPantermRemoteAction,
	queryPantermSshWorkspaceTarget,
	reportPantermAttachmentState,
} from "../lib/panterm/control.js";
import type {
	PantermAttachmentActivity,
	PantermAttachmentState,
	PantermRemoteActionResult,
	PantermSshWorkspaceTarget,
} from "../lib/panterm/control-types.js";
import {
	type AuthorizedSendDeliveryContext,
	type AuthorizedSendDeliveryResult,
	createRemoteLaneCoordinator,
	isTemporaryRemoteTabVerificationFailure,
	type RemoteLaneCoordinator,
} from "../lib/panterm/remote-lane-bridge.js";
import {
	parseRemoteLaneHostMessage,
	REMOTE_LANE_MAX_FRAME_BYTES,
	REMOTE_LANE_PROTOCOL_VERSION,
	type RemoteLaneDeliverMessage,
	type RemoteLaneLocalToHostMessage,
} from "../lib/panterm/remote-lane-protocol.js";
import {
	type ChildRendezvousChannel,
	type ChildTargetDeliverResult,
	isRendezvousTicket,
	redeemChildRendezvous,
} from "../lib/panterm/remote-lane-rendezvous.js";
import {
	buildRemoteTabHostCommand,
	type RemoteTabHostAction,
	type RemoteTabSshEndpoint,
	type RemoteTabViewerState,
	runRemoteTabViewerLoop,
} from "../lib/panterm/remote-tab.js";
import {
	buildConstrainedRemoteTabSshArgs,
	type RemoteTabLocalAuthorization,
	revalidateRemoteTabEndpoint,
	type VerifiedRemoteTabPeer,
	verifyRemoteTabEndpoint,
} from "../lib/panterm/remote-tab-trust.js";
import { directPantermWorkspacePaneId } from "../lib/panterm/workspace-recovery.js";

const SSH_CONTROL_TIMEOUT_MS = 15_000;
const SSH_CONTROL_MAX_OUTPUT_BYTES = 256 * 1024;
const SAFE_MANAGED_BINARY_RE = /^[A-Za-z0-9/._+@-]+$/u;
const BRIDGE_RECOVERY_MAX_ATTEMPTS = 5;
const BRIDGE_RECOVERY_INITIAL_DELAY_MS = 500;
const BRIDGE_RECOVERY_MAX_DELAY_MS = 5_000;
const BRIDGE_RECOVERY_BUDGET_MS = 30_000;
const BRIDGE_RECOVERY_HEALTHY_MS = 10_000;
/** How often a running launcher reads the End or Manage orphans a person picked in the tab menu meanwhile. */
const TAB_ACTION_POLL_MS = 2_000;
const ESC = "\u001b";
/**
 * A viewer stopped by the launcher never lets the remote program restore this terminal: leave the alternate
 * screen, show the cursor and turn off mouse, bracketed paste and keyboard modes before the tab prints again.
 */
const VIEWER_TERMINAL_RESET = `${ESC}[0m${ESC}[?1049l${ESC}[?25h${ESC}[?1000l${ESC}[?1002l${ESC}[?1003l${ESC}[?1006l${ESC}[?2004l${ESC}[<u`;

interface RemoteTabLauncherOptions {
	/** Consumed 128-bit lowercase hex capability from `PANTERM_REMOTE`, or null if malformed. */
	readonly capability: string | null;
	readonly env?: NodeJS.ProcessEnv;
}

function readLocalUserFleetHosts(): ReadonlyArray<FleetHostSettings> {
	return validateSettingsFile().settings.fleet.hosts;
}

function readLocalSettingsAuth(env: NodeJS.ProcessEnv): RemoteTabLocalAuthorization {
	const { safety } = validateSettingsFile().settings;
	return {
		autonomy: safety.autonomy === "yolo" && safety.yoloAccepted === true ? "yolo" : "default",
		source: "local-settings",
		env,
	};
}

function fleetHostToEndpoint(host: FleetHostSettings): RemoteTabSshEndpoint {
	const entry = host.pancodeEntry?.trim();
	const pancodeBinary = entry !== undefined && SAFE_MANAGED_BINARY_RE.test(entry) ? entry : undefined;
	return {
		id: host.id,
		host: host.host,
		...(host.user !== undefined ? { user: host.user } : {}),
		...(host.port !== undefined ? { port: host.port } : {}),
		...(host.identityFile !== undefined ? { identityFile: host.identityFile } : {}),
		...(pancodeBinary !== undefined ? { pancodeBinary } : {}),
	};
}

/** Strip PanTerm control handles, capability markers, and local mail launch tokens from SSH subprocess env. */
function sanitizeSshChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (
			upper.startsWith("PANTERM_") ||
			upper === "WSLENV" ||
			upper === "PANCODE_MAIL_LAUNCH" ||
			upper === "PANCODE_LAUNCHER_WINDOW"
		) {
			continue;
		}
		out[key] = value;
	}
	return out;
}

function verifyBuildParity(hostId: string, remote: RemoteTabHostIdentity): string | null {
	const localVersion = readPancodeVersion();
	const localBuildId = runningBuildId;
	if (remote.protocol !== REMOTE_TAB_PROTOCOL_VERSION) {
		return `remote host '${hostId}' speaks remote-tab protocol ${remote.protocol}, expected ${REMOTE_TAB_PROTOCOL_VERSION}`;
	}
	if (
		remote.pancodeVersion.length === 0 ||
		remote.pancodeVersion !== localVersion ||
		localBuildId === null ||
		localBuildId.length === 0 ||
		remote.buildId === null ||
		remote.buildId !== localBuildId
	) {
		return `remote host '${hostId}' PanCode build (${remote.pancodeVersion}/${remote.buildId ?? "unknown"}) does not match local (${localVersion}/${localBuildId ?? "unknown"}); upgrade local PanCode or run \`pancode fleet hosts install ${hostId} --yes\``;
	}
	return null;
}

function validateRemoteReplyIdentity(hostId: string, data: Record<string, unknown>): string | null {
	if (
		data.protocol !== REMOTE_TAB_PROTOCOL_VERSION ||
		typeof data.pancodeVersion !== "string" ||
		(data.buildId !== null && typeof data.buildId !== "string")
	) {
		return `remote host '${hostId}' returned malformed host identity`;
	}
	return verifyBuildParity(hostId, {
		protocol: REMOTE_TAB_PROTOCOL_VERSION,
		pancodeVersion: data.pancodeVersion,
		buildId: data.buildId,
	});
}

type SshJsonControlResult =
	| { readonly ok: true; readonly data: Record<string, unknown> }
	| { readonly ok: false; readonly error: string };

async function runSshJsonControl(
	endpoint: RemoteTabSshEndpoint,
	peer: VerifiedRemoteTabPeer,
	action: RemoteTabHostAction,
	env: NodeJS.ProcessEnv,
	stdinText?: string,
): Promise<SshJsonControlResult> {
	let args: string[];
	try {
		args = buildConstrainedRemoteTabSshArgs(peer, {
			leg: "control",
			remoteCommand: buildRemoteTabHostCommand(endpoint, action),
		});
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	return await new Promise((resolveRun) => {
		let settled = false;
		let stdout = "";
		let stderr = "";
		let capped = false;
		const child = spawn("ssh", args, {
			stdio: "pipe",
			env: sanitizeSshChildEnv(env),
		});
		const finish = (result: SshJsonControlResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolveRun(result);
		};
		const timer = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
			finish({ ok: false, error: `ssh ${action.kind} timed out on '${peer.fleetId}'` });
		}, SSH_CONTROL_TIMEOUT_MS);

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (stdout.length + chunk.length > SSH_CONTROL_MAX_OUTPUT_BYTES) {
				capped = true;
				child.kill("SIGTERM");
				return;
			}
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
		});
		child.once("error", (error) => finish({ ok: false, error: error.message }));
		child.once("close", (code) => {
			if (capped) {
				finish({ ok: false, error: `ssh ${action.kind} reply exceeded output limit` });
				return;
			}
			const trimmed = stdout.trim();
			if (trimmed.length > 0) {
				try {
					const parsed = asRecord(JSON.parse(trimmed));
					if (parsed !== null) {
						finish({ ok: true, data: parsed });
						return;
					}
				} catch {
					// Fall through to structured error reporting below.
				}
			}
			finish({
				ok: false,
				error: stderr.trim() || `ssh ${action.kind} exited with code ${code ?? -1}`,
			});
		});

		if (stdinText !== undefined && stdinText.length > 0) {
			child.stdin.write(`${stdinText}\n`);
		}
		child.stdin.end();
	});
}

function writeBridgeMessage(child: ChildProcessWithoutNullStreams, message: RemoteLaneLocalToHostMessage): void {
	if (child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed) return;
	try {
		child.stdin.write(`${JSON.stringify(message)}\n`);
	} catch {
		// Bridge stdin closed while writing a response.
	}
}

interface ActiveLaneBridge {
	readonly isRunning: () => boolean;
	readonly deliverToTarget: (frame: RemoteLaneDeliverMessage, signal?: AbortSignal) => Promise<ChildTargetDeliverResult>;
	readonly stop: (reason: string, permanent?: boolean) => void;
}

interface ObservedTargetOwner {
	readonly ref: string;
	readonly incarnation: string;
	readonly sessionId: string;
	readonly viewerPid: number | null;
	readonly fencingSeq: number | null;
}

function startSshLaneBridge(
	endpoint: RemoteTabSshEndpoint,
	peer: VerifiedRemoteTabPeer,
	ref: string,
	coordinator: RemoteLaneCoordinator,
	env: NodeJS.ProcessEnv,
	callbacks: {
		readonly onTransientDrop: (reason: string, wasHealthy: boolean) => void;
		readonly onFatalError: (reason: string) => void;
		readonly onTargetReady: (owner: ObservedTargetOwner) => void;
		readonly onTargetUnready: (reason: string) => void;
	},
): ActiveLaneBridge {
	const args = buildConstrainedRemoteTabSshArgs(peer, {
		leg: "control",
		remoteCommand: buildRemoteTabHostCommand(endpoint, { kind: "lane-bridge", ref }),
	});
	const child = spawn("ssh", args, {
		stdio: "pipe",
		env: sanitizeSshChildEnv(env),
	});
	let stopped = false;
	let readyVerified = false;
	let readyAt: number | null = null;
	let buffered = "";
	const retiredDeliveryIds = new Set<string>();
	const pendingDeliveries = new Map<
		string,
		{ readonly resolve: (result: ChildTargetDeliverResult) => void; readonly cleanup: () => void }
	>();

	const rememberRetiredDeliveryId = (id: string): void => {
		retiredDeliveryIds.add(id);
		if (retiredDeliveryIds.size > 1024) {
			const oldest = retiredDeliveryIds.values().next().value;
			if (oldest !== undefined) retiredDeliveryIds.delete(oldest);
		}
	};

	const failBridgeDeliveries = (reason: string, sendCancel: boolean): void => {
		const entries = [...pendingDeliveries.entries()];
		pendingDeliveries.clear();
		for (const [deliveryId, entry] of entries) {
			if (sendCancel) {
				writeBridgeMessage(child, {
					v: REMOTE_LANE_PROTOCOL_VERSION,
					type: "lane.deliver.cancel",
					deliveryId,
					reason,
				});
			}
			entry.cleanup();
			entry.resolve({
				ok: false,
				outcome: "failed",
				reason: `target send delivery outcome unknown: ${reason}`,
			});
		}
	};

	const stop = (reason: string, permanent = false): void => {
		if (stopped) return;
		stopped = true;
		failBridgeDeliveries(reason, true);
		callbacks.onTargetUnready(reason);
		if (permanent) coordinator.invalidate(reason);
		else coordinator.suspend(reason);
		writeBridgeMessage(child, { v: REMOTE_LANE_PROTOCOL_VERSION, type: "lane.invalidate", reason });
		try {
			child.stdin.end();
		} catch {
			// Best-effort EOF when stopping lane bridge.
		}
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
	};

	const failFatal = (reason: string): void => {
		stop(reason, true);
		callbacks.onFatalError(reason);
	};

	const dropTransient = (reason: string): void => {
		if (stopped) return;
		const wasHealthy = readyAt !== null && performance.now() - readyAt >= BRIDGE_RECOVERY_HEALTHY_MS;
		stop(reason, false);
		callbacks.onTransientDrop(reason, wasHealthy);
	};

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		if (stopped) return;
		buffered += chunk;
		if (Buffer.byteLength(buffered, "utf8") > REMOTE_LANE_MAX_FRAME_BYTES * 2) {
			dropTransient("lane bridge frame overflow");
			return;
		}
		for (;;) {
			const nl = buffered.indexOf("\n");
			if (nl < 0) break;
			const line = buffered.slice(0, nl).replace(/\r$/u, "");
			buffered = buffered.slice(nl + 1);
			if (line.length === 0) continue;
			const msg = parseRemoteLaneHostMessage(line);
			if (msg === null) {
				dropTransient("malformed lane bridge message");
				return;
			}
			if (msg.type === "bridge.ready") {
				if (msg.ref !== ref) {
					failFatal("lane bridge ref mismatch");
					return;
				}
				const skew = verifyBuildParity(peer.fleetId, {
					protocol: REMOTE_TAB_PROTOCOL_VERSION,
					pancodeVersion: msg.pancodeVersion,
					buildId: msg.buildId,
				});
				if (skew !== null) {
					failFatal(skew);
					return;
				}
				readyVerified = true;
				readyAt = performance.now();
				continue;
			}
			if (!readyVerified) {
				dropTransient("lane message arrived before verified bridge.ready");
				return;
			}
			if (msg.type === "target.ready") {
				if (msg.ref !== ref) {
					failFatal("lane bridge target.ready ref mismatch");
					return;
				}
				callbacks.onTargetReady({
					ref: msg.ref,
					incarnation: msg.incarnation,
					sessionId: msg.sessionId,
					viewerPid: msg.viewerPid,
					fencingSeq: msg.fencingSeq,
				});
				continue;
			}
			if (msg.type === "target.unready") {
				if (msg.ref === ref) {
					failBridgeDeliveries(msg.reason, false);
					callbacks.onTargetUnready(msg.reason);
				}
				continue;
			}
			if (msg.type === "lane.deliver.ack") {
				const entry = pendingDeliveries.get(msg.deliveryId);
				if (entry === undefined) continue;
				pendingDeliveries.delete(msg.deliveryId);
				entry.cleanup();
				entry.resolve(
					msg.accepted && msg.via !== undefined
						? { ok: true, via: msg.via }
						: {
								ok: false,
								outcome: msg.outcome ?? "denied",
								reason: msg.reason ?? "target refused send admission",
							},
				);
				continue;
			}
			void coordinator.handleRequest(msg).then((reply) => {
				if (!stopped) writeBridgeMessage(child, reply);
			});
		}
	});

	child.once("error", () => dropTransient("lane bridge ssh error"));
	child.once("close", () => dropTransient("lane bridge disconnected"));

	return {
		isRunning: () => !stopped && child.exitCode === null && child.signalCode === null,
		deliverToTarget(frame, signal): Promise<ChildTargetDeliverResult> {
			if (stopped || !readyVerified || child.exitCode !== null || child.signalCode !== null) {
				return Promise.resolve({ ok: false, outcome: "denied", reason: "target lane bridge is not connected" });
			}
			if (signal?.aborted) return Promise.resolve({ ok: false, outcome: "denied", reason: "send delivery cancelled" });
			if (retiredDeliveryIds.has(frame.deliveryId) || pendingDeliveries.has(frame.deliveryId)) {
				return Promise.resolve({ ok: false, outcome: "denied", reason: "duplicate delivery id" });
			}
			const remainingMs = Math.min(10_000, Math.floor(frame.deadlineMs));
			if (remainingMs <= 0) {
				return Promise.resolve({ ok: false, outcome: "denied", reason: "target delivery deadline expired" });
			}
			rememberRetiredDeliveryId(frame.deliveryId);
			const deadlineAt = performance.now() + remainingMs;
			return new Promise<ChildTargetDeliverResult>((resolveDeliver) => {
				let done = false;
				let cancelSent = false;
				let graceTimer: ReturnType<typeof setTimeout> | null = null;
				const finish = (result: ChildTargetDeliverResult): void => {
					if (done) return;
					done = true;
					pendingDeliveries.delete(frame.deliveryId);
					cleanup();
					resolveDeliver(result);
				};
				const requestCancel = (cancelReason: string): void => {
					if (done || cancelSent) return;
					cancelSent = true;
					clearTimeout(timer);
					writeBridgeMessage(child, {
						v: REMOTE_LANE_PROTOCOL_VERSION,
						type: "lane.deliver.cancel",
						deliveryId: frame.deliveryId,
						reason: cancelReason,
					});
					const leftMs = Math.floor(deadlineAt - performance.now());
					const graceMs = Math.min(1_500, Math.max(400, leftMs + 400));
					graceTimer = setTimeout(() => {
						finish({
							ok: false,
							outcome: "failed",
							reason: `target send delivery outcome unknown: ${cancelReason}`,
						});
					}, graceMs);
				};
				const onAbort = (): void => {
					const raw = signal?.reason;
					const reason =
						typeof raw === "string" && raw.length > 0 && raw.length <= 256 && !hasControlChars(raw)
							? raw
							: "send delivery cancelled";
					requestCancel(reason);
				};
				const timer = setTimeout(() => requestCancel("target delivery deadline expired"), remainingMs + 400);
				const cleanup = (): void => {
					clearTimeout(timer);
					if (graceTimer !== null) {
						clearTimeout(graceTimer);
						graceTimer = null;
					}
					signal?.removeEventListener("abort", onAbort);
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				pendingDeliveries.set(frame.deliveryId, { resolve: finish, cleanup });
				writeBridgeMessage(child, { ...frame, deadlineMs: remainingMs });
			});
		},
		stop,
	};
}

function parsePositiveInt(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

interface ChildTargetState {
	setOwner(owner: ObservedTargetOwner): void;
	clearOwner(reason: string): void;
	updateLease(viewerPid: number | null, fencingSeq: number | null): void;
	setViewerAttached(attached: boolean, reason?: string): void;
	handleDeliver(
		bridge: ActiveLaneBridge | null,
		invalidated: boolean,
		aborted: boolean,
		req: {
			readonly deliveryId: string;
			readonly incarnation: string;
			readonly sessionId: string;
			readonly expectedViewerPid: number;
			readonly expectedFencingSeq: number;
			readonly origin: string;
			readonly text: string;
			readonly deadlineMs: number;
			readonly signal: AbortSignal;
		},
		signal: AbortSignal,
	): Promise<ChildTargetDeliverResult>;
	dispose(reason: string): void;
}

function createChildTargetState(childChannel: ChildRendezvousChannel | null): ChildTargetState {
	let owner: { readonly ref: string; readonly incarnation: string; readonly sessionId: string } | null = null;
	let lease: { readonly viewerPid: number; readonly fencingSeq: number } | null = null;
	let viewerAttached = false;
	const activeDeliveryAborts = new Set<AbortController>();

	const abortActiveDeliveries = (reason: string): void => {
		for (const controller of activeDeliveryAborts) {
			if (!controller.signal.aborted) controller.abort(reason);
		}
	};

	const sync = (unreadyReason?: string): void => {
		if (childChannel === null) return;
		if (viewerAttached && owner !== null && lease !== null) {
			childChannel.reportTargetReady({
				ref: owner.ref,
				incarnation: owner.incarnation,
				sessionId: owner.sessionId,
				viewerPid: lease.viewerPid,
				fencingSeq: lease.fencingSeq,
			});
		} else {
			childChannel.reportTargetUnready(unreadyReason ?? "target owner or host input lease is not attached");
		}
	};

	return {
		setOwner(next) {
			if (owner !== null && (owner.incarnation !== next.incarnation || owner.sessionId !== next.sessionId)) {
				abortActiveDeliveries("target session incarnation changed");
			}
			owner = { ref: next.ref, incarnation: next.incarnation, sessionId: next.sessionId };
			if (next.viewerPid !== null && next.fencingSeq !== null) {
				lease = { viewerPid: next.viewerPid, fencingSeq: next.fencingSeq };
			}
			sync();
		},
		clearOwner(reason) {
			owner = null;
			abortActiveDeliveries(reason);
			sync(reason);
		},
		updateLease(viewerPid, fencingSeq) {
			const nextLease = viewerPid !== null && fencingSeq !== null ? { viewerPid, fencingSeq } : null;
			if (
				lease !== null &&
				(nextLease === null || nextLease.viewerPid !== lease.viewerPid || nextLease.fencingSeq !== lease.fencingSeq)
			) {
				abortActiveDeliveries("target host input lease changed");
			}
			lease = nextLease;
			sync("target host input lease is not active");
		},
		setViewerAttached(attached, reason) {
			viewerAttached = attached;
			if (!attached) {
				lease = null;
				abortActiveDeliveries(reason ?? "target viewer detached");
			}
			sync(reason);
		},
		async handleDeliver(bridge, invalidated, aborted, req, viewerSignal): Promise<ChildTargetDeliverResult> {
			if (req.signal.aborted) return { ok: false, outcome: "denied", reason: "send delivery cancelled" };
			if (aborted || viewerSignal.aborted || invalidated || !viewerAttached || bridge === null || !bridge.isRunning()) {
				return { ok: false, outcome: "denied", reason: "target launcher or control bridge is not attached" };
			}
			if (owner === null || owner.incarnation !== req.incarnation || owner.sessionId !== req.sessionId) {
				return { ok: false, outcome: "denied", reason: "target session incarnation changed or is unready" };
			}
			if (lease === null || lease.viewerPid !== req.expectedViewerPid || lease.fencingSeq !== req.expectedFencingSeq) {
				return { ok: false, outcome: "denied", reason: "target host input lease changed before delivery" };
			}
			const remainingMs = Math.min(10_000, Math.floor(req.deadlineMs));
			if (remainingMs <= 0) {
				return { ok: false, outcome: "denied", reason: "target delivery deadline expired" };
			}
			const deliveryAbort = new AbortController();
			const onReqAbort = (): void => {
				if (!deliveryAbort.signal.aborted) deliveryAbort.abort(req.signal.reason ?? "send delivery cancelled");
			};
			const onViewerAbort = (): void => {
				if (!deliveryAbort.signal.aborted) deliveryAbort.abort("target launcher stopped");
			};
			req.signal.addEventListener("abort", onReqAbort, { once: true });
			viewerSignal.addEventListener("abort", onViewerAbort, { once: true });
			activeDeliveryAborts.add(deliveryAbort);
			try {
				return await bridge.deliverToTarget(
					{
						v: REMOTE_LANE_PROTOCOL_VERSION,
						type: "lane.deliver",
						deliveryId: req.deliveryId,
						incarnation: req.incarnation,
						sessionId: req.sessionId,
						expectedViewerPid: req.expectedViewerPid,
						expectedFencingSeq: req.expectedFencingSeq,
						origin: req.origin,
						text: req.text,
						deadlineMs: remainingMs,
					},
					deliveryAbort.signal,
				);
			} finally {
				activeDeliveryAborts.delete(deliveryAbort);
				req.signal.removeEventListener("abort", onReqAbort);
				viewerSignal.removeEventListener("abort", onViewerAbort);
			}
		},
		dispose(reason) {
			owner = null;
			lease = null;
			viewerAttached = false;
			abortActiveDeliveries(reason);
			if (childChannel !== null) {
				childChannel.reportTargetUnready(reason);
				childChannel.dispose();
			}
		},
	};
}

function mapViewerStateToAttachment(state: RemoteTabViewerState): {
	readonly state: PantermAttachmentState;
	readonly activity: PantermAttachmentActivity;
} {
	switch (state) {
		case "attaching":
		case "reconnecting":
			return { state: "connecting", activity: "unknown" };
		case "attached":
			return { state: "attached", activity: "idle" };
		case "detached":
			return { state: "detached", activity: "unknown" };
		case "ended":
			return { state: "ended", activity: "done" };
		case "disconnected":
		case "busy":
		case "unknown":
			return { state: "disconnected", activity: "unknown" };
	}
}

function parseLifecycleState(value: unknown): RemoteTabLifecycleState {
	return value === "attached" || value === "detached" || value === "ended" ? value : "unknown";
}

type ResolvedSessionOutcome =
	| {
			readonly ok: true;
			readonly activeRef: string;
			readonly boundCwd: string;
			readonly boundMember: string;
			readonly childChannel: ChildRendezvousChannel | null;
	  }
	| {
			readonly ok: false;
			readonly message: string;
			readonly exitCode: number;
			readonly state: PantermAttachmentState;
			readonly activity: PantermAttachmentActivity;
	  };

async function openOrInspectRemoteTabSession(
	target: PantermSshWorkspaceTarget,
	endpoint: RemoteTabSshEndpoint,
	verifiedPeer: VerifiedRemoteTabPeer,
	env: NodeJS.ProcessEnv,
): Promise<ResolvedSessionOutcome> {
	if (target.ref.length === 0) {
		// Redeem any launcher-local rendezvous ticket strictly after peer and build parity verification.
		// Never forward rendezvous tokens to SSH, launch env, logs, or disk; release only the separate mail token.
		let childChannel: ChildRendezvousChannel | null = null;
		let createMailToken = "";
		if (isRendezvousTicket(target.ticket)) {
			childChannel = await redeemChildRendezvous({
				ticket: target.ticket,
				childGeneration: target.generation,
				fleetId: verifiedPeer.fleetId,
				peer: verifiedPeer.peer,
			});
			if (childChannel !== null) {
				createMailToken = childChannel.mailLaunchToken;
			} else {
				process.stderr.write(
					"pancode: remote child rendezvous ticket could not be redeemed; continuing without send binding\n",
				);
			}
		} else {
			createMailToken = target.ticket;
		}
		const hasTicket = createMailToken.length > 0;
		const created = await runSshJsonControl(
			endpoint,
			verifiedPeer,
			{
				kind: "create",
				...(target.cwd.length > 0 ? { cwd: target.cwd } : {}),
				...(target.member.length > 0 ? { memberId: target.member } : {}),
				...(hasTicket ? { ticketStdin: true } : {}),
			},
			env,
			hasTicket ? createMailToken : undefined,
		);
		if (!created.ok) {
			childChannel?.dispose();
			return {
				ok: false,
				message: created.error,
				exitCode: REMOTE_TAB_EXIT_CODES.failed,
				state: "disconnected",
				activity: "failed",
			};
		}
		const identityError = validateRemoteReplyIdentity(target.hostId, created.data);
		if (identityError !== null) {
			childChannel?.dispose();
			return {
				ok: false,
				message: identityError,
				exitCode: REMOTE_TAB_EXIT_CODES.failed,
				state: "disconnected",
				activity: "failed",
			};
		}
		if (created.data.ok !== true || typeof created.data.ref !== "string" || !isSafeRemoteTabRef(created.data.ref)) {
			childChannel?.dispose();
			const errMsg = typeof created.data.error === "string" ? created.data.error : "remote session creation failed";
			return {
				ok: false,
				message: errMsg,
				exitCode: REMOTE_TAB_EXIT_CODES.failed,
				state: "disconnected",
				activity: "failed",
			};
		}
		return {
			ok: true,
			activeRef: created.data.ref,
			boundCwd: typeof created.data.cwd === "string" ? created.data.cwd : target.cwd,
			boundMember: typeof created.data.memberId === "string" ? created.data.memberId : target.member,
			childChannel,
		};
	}

	if (!isSafeRemoteTabRef(target.ref)) {
		return {
			ok: false,
			message: `saved remote tab ref '${target.ref}' is invalid`,
			exitCode: REMOTE_TAB_EXIT_CODES.usage,
			state: "disconnected",
			activity: "failed",
		};
	}
	const inspected = await runSshJsonControl(endpoint, verifiedPeer, { kind: "status", ref: target.ref }, env);
	if (!inspected.ok) {
		return {
			ok: false,
			message: inspected.error,
			exitCode: REMOTE_TAB_EXIT_CODES.failed,
			state: "disconnected",
			activity: "failed",
		};
	}
	const identityError = validateRemoteReplyIdentity(target.hostId, inspected.data);
	if (identityError !== null) {
		return {
			ok: false,
			message: identityError,
			exitCode: REMOTE_TAB_EXIT_CODES.failed,
			state: "disconnected",
			activity: "failed",
		};
	}
	const status = parseLifecycleState(inspected.data.status);
	if (status === "ended" || status === "unknown") {
		return {
			ok: false,
			message: `saved remote tab '${target.ref}' is ${status}; refusing to create a duplicate session`,
			exitCode: status === "ended" ? REMOTE_TAB_EXIT_CODES.ended : REMOTE_TAB_EXIT_CODES.unknown,
			state: status === "ended" ? "ended" : "disconnected",
			activity: status === "ended" ? "done" : "unknown",
		};
	}
	return {
		ok: true,
		activeRef: target.ref,
		boundCwd: typeof inspected.data.cwd === "string" ? inspected.data.cwd : target.cwd,
		boundMember: typeof inspected.data.memberId === "string" ? inspected.data.memberId : target.member,
		childChannel: null,
	};
}

interface HostActionContext {
	readonly endpoint: RemoteTabSshEndpoint;
	readonly verifiedPeer: VerifiedRemoteTabPeer;
	readonly env: NodeJS.ProcessEnv;
	readonly target: PantermSshWorkspaceTarget;
	readonly paneId: string;
	readonly capability: string;
	readonly nextSeq: () => number;
	readonly pushAttachmentState: (state: PantermAttachmentState, activity: PantermAttachmentActivity) => Promise<void>;
	readonly fail: (message: string, code?: number) => number;
}

interface HostSessionRef {
	readonly ref: string;
	readonly cwd: string;
	readonly member: string;
}

/**
 * The one End path, for an End picked before the launcher started and one picked while its viewer ran:
 * stop the verified remote host owner (history is saved) and mark the tab ended.
 */
async function endHostSession(ctx: HostActionContext, session: HostSessionRef): Promise<number> {
	const { endpoint, verifiedPeer, env, target } = ctx;
	if (!isSafeRemoteTabRef(session.ref)) {
		await ctx.pushAttachmentState("disconnected", "failed");
		return ctx.fail("cannot stop remote session: no valid bound host ref on this tab", REMOTE_TAB_EXIT_CODES.usage);
	}
	const beforeEnd = await runSshJsonControl(endpoint, verifiedPeer, { kind: "status", ref: session.ref }, env);
	const discoveredMember =
		beforeEnd.ok && typeof beforeEnd.data.memberId === "string" && beforeEnd.data.memberId.length > 0
			? beforeEnd.data.memberId
			: session.member;
	const ended = await runSshJsonControl(endpoint, verifiedPeer, { kind: "end", ref: session.ref }, env);
	if (!ended.ok || ended.data.ok !== true || parseLifecycleState(ended.data.status) !== "ended") {
		const remoteError = !ended.ok
			? sanitizeCallTargetText(ended.error)
			: typeof ended.data.error === "string"
				? sanitizeCallTargetText(ended.data.error)
				: "";
		const msg = remoteError.length > 0 ? remoteError : `remote host did not confirm end of '${session.ref}'`;
		await ctx.pushAttachmentState("disconnected", "failed");
		return ctx.fail(msg, REMOTE_TAB_EXIT_CODES.failed);
	}
	if (discoveredMember.length > 0 && discoveredMember !== session.member) {
		await bindPantermSshWorkspace(
			{
				paneId: ctx.paneId,
				capability: ctx.capability,
				generation: target.generation,
				seq: ctx.nextSeq(),
				hostId: target.hostId,
				peer: verifiedPeer.peer,
				ref: session.ref,
				cwd: session.cwd,
				member: discoveredMember,
			},
			{ env },
		);
	}
	await ctx.pushAttachmentState("ended", "done");
	process.stdout.write(`Stopped remote session ${session.ref} on ${target.hostId}.\n`);
	return REMOTE_TAB_EXIT_CODES.ended;
}

/** The one Manage orphans path: list the PanCode-managed sessions on the remote host. */
async function listHostSessions(ctx: HostActionContext): Promise<number> {
	const listed = await runSshJsonControl(ctx.endpoint, ctx.verifiedPeer, { kind: "list" }, ctx.env);
	if (!listed.ok) {
		return ctx.fail(sanitizeCallTargetText(listed.error) || "remote session list failed", REMOTE_TAB_EXIT_CODES.failed);
	}
	const entries = Array.isArray(listed.data.entries) ? listed.data.entries : [];
	if (entries.length === 0) {
		process.stdout.write(`No managed PanCode sessions found on ${ctx.target.hostId}.\n`);
	} else {
		for (const entry of entries) {
			const rec = asRecord(entry);
			if (rec === null) continue;
			const refStr = typeof rec.ref === "string" ? sanitizeCallTargetText(rec.ref) || "?" : "?";
			const stStr = typeof rec.status === "string" ? sanitizeCallTargetText(rec.status) || "unknown" : "unknown";
			const cwdStr = typeof rec.cwd === "string" ? sanitizeCallTargetText(rec.cwd) : "";
			process.stdout.write(`${refStr}  ${stStr}  ${cwdStr}\n`);
		}
	}
	return REMOTE_TAB_EXIT_CODES.ok;
}

type AttachedTabAction = "end" | "orphans";

/**
 * PanTerm queues End and Manage orphans on a tab whose launcher still runs, and reading the action clears it.
 * Read it every TAB_ACTION_POLL_MS while the viewer runs, and once more when `finish` is called after the
 * viewer stopped, so an End picked now is carried out now and never stays queued for a later launch of the tab.
 */
function watchTabAction(
	read: () => Promise<PantermRemoteActionResult>,
	onPicked: (action: AttachedTabAction) => void,
): { finish(): Promise<AttachedTabAction | null> } {
	const stop = new AbortController();
	const watching = (async (): Promise<AttachedTabAction | null> => {
		for (;;) {
			let lastRead = false;
			try {
				await sleep(TAB_ACTION_POLL_MS, undefined, { signal: stop.signal });
			} catch {
				lastRead = true;
			}
			const polled = await read();
			if (polled.ok && (polled.action === "end" || polled.action === "orphans")) {
				if (!lastRead) onPicked(polled.action);
				return polled.action;
			}
			if (lastRead) return null;
		}
	})();
	return {
		finish: () => {
			stop.abort();
			return watching;
		},
	};
}

/** Carry out an End or Manage orphans picked while the viewer was attached, after the launcher stopped the viewer. */
async function carryOutAttachedTabAction(
	ctx: HostActionContext,
	action: AttachedTabAction,
	session: HostSessionRef,
): Promise<number> {
	if (process.stdout.isTTY) process.stdout.write(VIEWER_TERMINAL_RESET);
	if (action === "end") {
		process.stdout.write(`End picked in the tab menu; stopping remote session ${session.ref}.\n`);
		return endHostSession(ctx, session);
	}
	// The list cannot be drawn over the remote screen, so the tab leaves the viewer first; the session keeps running.
	process.stdout.write(
		`Left remote session ${session.ref} to list the sessions on ${ctx.target.hostId}; it keeps running.\n`,
	);
	const listedCode = await listHostSessions(ctx);
	process.stdout.write("Pick Reattach in this tab's menu to return to it.\n");
	return listedCode;
}

/**
 * Entry point for marked remote-tab panes. Always fails closed (never falls back to local) when the capability,
 * window target, user fleet registration, peer verification, or build parity fails.
 */
export async function runRemoteTabLauncher(options: RemoteTabLauncherOptions): Promise<number> {
	const env = options.env ?? process.env;
	const controlOpts = { env };
	const fail = (message: string, code: number = REMOTE_TAB_EXIT_CODES.usage): number => {
		process.stderr.write(`pancode: remote tab launch refused: ${message}\n`);
		return code;
	};

	if (options.capability === null) {
		return fail("PANTERM_REMOTE capability is missing or malformed; refusing local fallback");
	}
	const capability = options.capability;
	const paneId = directPantermWorkspacePaneId(env);
	if (paneId === null) {
		return fail("marked remote tab pane lacks direct PanTerm control channel or decimal PANTERM_PANE");
	}

	const targetReply = await queryPantermSshWorkspaceTarget(paneId, capability, controlOpts);
	if (!targetReply.ok) {
		return fail(`workspace-target-ssh failed: ${targetReply.error}`);
	}
	const target = targetReply.target;

	let expectedWindowVersion: string;
	try {
		expectedWindowVersion = readPantermVersion();
	} catch (error) {
		return fail(
			`could not determine expected PanTerm window version: ${error instanceof Error ? error.message : String(error)}`,
			REMOTE_TAB_EXIT_CODES.failed,
		);
	}
	if (target.windowVersion !== expectedWindowVersion) {
		return fail(
			`PanTerm window version (${target.windowVersion}) does not match local PanCode (${expectedWindowVersion}); upgrade the local PanCode window before opening '${target.hostId}'`,
			REMOTE_TAB_EXIT_CODES.failed,
		);
	}

	const readUserFleetEndpoints = (): ReadonlyArray<RemoteTabSshEndpoint> =>
		readLocalUserFleetHosts().map(fleetHostToEndpoint);
	const initialEndpoints = readUserFleetEndpoints();
	const endpoint = initialEndpoints.find((entry) => entry.id === target.hostId);
	if (endpoint === undefined) {
		return fail(`fleet host '${target.hostId}' is not registered in local user fleet.hosts`);
	}

	let seq = 0;
	const nextSeq = (): number => {
		seq += 1;
		return seq;
	};
	const pushAttachmentState = async (
		state: PantermAttachmentState,
		activity: PantermAttachmentActivity,
	): Promise<void> => {
		await reportPantermAttachmentState(
			{
				paneId,
				capability,
				generation: target.generation,
				seq: nextSeq(),
				state,
				activity,
			},
			controlOpts,
		);
	};

	await pushAttachmentState("connecting", "unknown");

	const verifyBase = { env };
	const verifiedResult =
		target.peer.length > 0
			? await revalidateRemoteTabEndpoint(
					endpoint,
					{ fleetId: target.hostId, peer: target.peer },
					{
						...verifyBase,
						endpointSource: "user-settings",
						registeredEndpoints: initialEndpoints,
					},
				)
			: await verifyRemoteTabEndpoint(endpoint, {
					...verifyBase,
					endpointSource: "user-settings",
					registeredEndpoints: initialEndpoints,
				});
	if (!verifiedResult.ok) {
		await pushAttachmentState("disconnected", "failed");
		return fail(`peer verification failed for '${target.hostId}': ${verifiedResult.reason}`);
	}
	const verifiedPeer = verifiedResult.verified;

	// Verify remote protocol, version, and nonempty build parity via an identity-only read before releasing any saved
	// ref/cwd/member, ticket, or create call.
	const preflight = await runSshJsonControl(endpoint, verifiedPeer, { kind: "identity" }, env);
	if (!preflight.ok) {
		await pushAttachmentState("disconnected", "failed");
		return fail(preflight.error, REMOTE_TAB_EXIT_CODES.failed);
	}
	const preflightIdentityError = validateRemoteReplyIdentity(target.hostId, preflight.data);
	if (preflightIdentityError !== null) {
		await pushAttachmentState("disconnected", "failed");
		return fail(preflightIdentityError, REMOTE_TAB_EXIT_CODES.failed);
	}

	// Execute one-shot explicit host actions queued by the PanTerm window tab menu or recovery card
	// (`end` stops the verified remote host owner and saves history; `orphans` lists managed host refs;
	// `detach` and `reattach` need no extra branch here because the default attach/reconnect path handles them).
	// Reading the action clears it; while the viewer runs, the poll below reads the actions picked meanwhile.
	const pendingAction = await queryPantermRemoteAction(paneId, capability, target.generation, controlOpts);
	const hostActions: HostActionContext = {
		endpoint,
		verifiedPeer,
		env,
		target,
		paneId,
		capability,
		nextSeq,
		pushAttachmentState,
		fail,
	};
	if (pendingAction.ok && pendingAction.action === "end") {
		return endHostSession(hostActions, { ref: target.ref, cwd: target.cwd, member: target.member });
	}
	if (pendingAction.ok && pendingAction.action === "orphans") return listHostSessions(hostActions);

	const resolvedSession = await openOrInspectRemoteTabSession(target, endpoint, verifiedPeer, env);
	if (!resolvedSession.ok) {
		await pushAttachmentState(resolvedSession.state, resolvedSession.activity);
		return fail(resolvedSession.message, resolvedSession.exitCode);
	}
	const { activeRef, boundCwd, boundMember, childChannel } = resolvedSession;

	const bound = await bindPantermSshWorkspace(
		{
			paneId,
			capability,
			generation: target.generation,
			seq: nextSeq(),
			hostId: target.hostId,
			peer: verifiedPeer.peer,
			ref: activeRef,
			cwd: boundCwd,
			member: boundMember,
		},
		controlOpts,
	);
	if (!bound.ok) {
		process.stderr.write(`pancode: remote workspace-bind-ssh warning: ${bound.error}\n`);
	}

	const deliverAuthorizedSend = async (
		context: AuthorizedSendDeliveryContext,
	): Promise<AuthorizedSendDeliveryResult> => {
		// Retain origin host lease verification before target delivery; target admission is proven separately via childChannel.
		const originStatus = await runSshJsonControl(endpoint, context.origin, { kind: "status", ref: activeRef }, env);
		if (!originStatus.ok) return { ok: false, reason: originStatus.error };
		const originIdentityErr = validateRemoteReplyIdentity(target.hostId, originStatus.data);
		if (originIdentityErr !== null) return { ok: false, reason: originIdentityErr };
		if (parseLifecycleState(originStatus.data.status) !== "attached") {
			return { ok: false, reason: `origin remote tab '${activeRef}' no longer holds an active host input lease` };
		}
		if (context.signal.aborted) return { ok: false, reason: "send delivery cancelled" };
		return await context.deliverToBoundTarget(`remote lane ${context.origin.fleetId} (${context.handle.generation})`);
	};

	const viewerAbort = new AbortController();
	const childTarget = createChildTargetState(childChannel);
	let activeBridge: ActiveLaneBridge | null = null;
	let bridgeRecoveryAbort: AbortController | null = null;
	let bridgeGeneration = 0;
	let bridgeConsecutiveFailures = 0;
	let fatalError: string | null = null;
	let viewerAttached = false;
	const coordinator = createRemoteLaneCoordinator({
		paneId,
		capability,
		generation: target.generation,
		originEndpoint: endpoint,
		originPeer: verifiedPeer,
		readUserFleetEndpoints,
		readLocalAuth: () => readLocalSettingsAuth(env),
		verifyOptions: verifyBase,
		controlOptions: controlOpts,
		deliverAuthorizedSend,
	});
	childChannel?.onDeliverRequest((req) =>
		childTarget.handleDeliver(activeBridge, coordinator.invalidated, viewerAbort.signal.aborted, req, viewerAbort.signal),
	);

	const cancelBridgeRecovery = (): void => {
		bridgeGeneration += 1;
		if (bridgeRecoveryAbort !== null) {
			if (!bridgeRecoveryAbort.signal.aborted) bridgeRecoveryAbort.abort();
			bridgeRecoveryAbort = null;
		}
	};

	const suspendForReconnect = (reason: string): void => {
		cancelBridgeRecovery();
		childTarget.clearOwner(reason);
		coordinator.suspend(reason);
		const existing = activeBridge;
		activeBridge = null;
		existing?.stop(reason, false);
	};

	const stopAll = (reason: string, fatal = false): void => {
		if (fatal && fatalError === null) fatalError = reason;
		cancelBridgeRecovery();
		childTarget.dispose(reason);
		const existing = activeBridge;
		activeBridge = null;
		existing?.stop(reason, true);
		coordinator.invalidate(reason);
		if (!viewerAbort.signal.aborted) viewerAbort.abort(reason);
	};

	const scheduleBridgeRecovery = (): void => {
		if (
			bridgeRecoveryAbort !== null ||
			activeBridge?.isRunning() ||
			!viewerAttached ||
			coordinator.invalidated ||
			viewerAbort.signal.aborted ||
			bridgeConsecutiveFailures >= BRIDGE_RECOVERY_MAX_ATTEMPTS
		) {
			return;
		}
		const recoveryAbort = new AbortController();
		bridgeRecoveryAbort = recoveryAbort;
		bridgeGeneration += 1;
		const myGen = bridgeGeneration;
		const onViewerAbort = (): void => recoveryAbort.abort();
		viewerAbort.signal.addEventListener("abort", onViewerAbort, { once: true });

		const stillValid = (): boolean =>
			!recoveryAbort.signal.aborted &&
			!viewerAbort.signal.aborted &&
			!coordinator.invalidated &&
			viewerAttached &&
			myGen === bridgeGeneration &&
			!activeBridge?.isRunning();

		void (async () => {
			let attempt = 0;
			let delayMs = BRIDGE_RECOVERY_INITIAL_DELAY_MS;
			const deadline = performance.now() + BRIDGE_RECOVERY_BUDGET_MS;
			try {
				while (attempt < BRIDGE_RECOVERY_MAX_ATTEMPTS && stillValid()) {
					const remaining = deadline - performance.now();
					if (remaining <= 0) return;
					try {
						await sleep(Math.min(delayMs, remaining), undefined, { signal: recoveryAbort.signal });
					} catch {
						// Cancelled on stop, replacement, fatal mismatch, or viewer loss.
						return;
					}
					if (!stillValid()) return;
					attempt += 1;
					const rechecked = await revalidateRemoteTabEndpoint(endpoint, verifiedPeer, {
						...verifyBase,
						endpointSource: "user-settings",
						registeredEndpoints: readUserFleetEndpoints(),
						signal: recoveryAbort.signal,
					});
					if (!stillValid()) return;
					if (!rechecked.ok) {
						if (isTemporaryRemoteTabVerificationFailure(rechecked.code)) {
							coordinator.suspend(`waiting for fresh peer verification: ${rechecked.reason}`);
							delayMs = Math.min(BRIDGE_RECOVERY_MAX_DELAY_MS, delayMs * 2);
							continue;
						}
						stopAll(`origin peer identity changed during control bridge recovery: ${rechecked.reason}`, true);
						return;
					}
					if (!coordinator.resume(rechecked.verified)) {
						stopAll("origin peer identity changed before control bridge resume", true);
						return;
					}
					if (bridgeRecoveryAbort === recoveryAbort) bridgeRecoveryAbort = null;
					ensureFreshLaneBridge(rechecked.verified);
					return;
				}
			} finally {
				viewerAbort.signal.removeEventListener("abort", onViewerAbort);
				if (bridgeRecoveryAbort === recoveryAbort) bridgeRecoveryAbort = null;
			}
		})();
	};

	const ensureFreshLaneBridge = (freshPeer: VerifiedRemoteTabPeer): void => {
		if (activeBridge?.isRunning()) return;
		cancelBridgeRecovery();
		let created: ActiveLaneBridge | null = null;
		created = startSshLaneBridge(endpoint, freshPeer, activeRef, coordinator, env, {
			onTransientDrop: (reason, wasHealthy) => {
				if (activeBridge !== created) return;
				activeBridge = null;
				coordinator.suspend(reason);
				bridgeConsecutiveFailures = wasHealthy ? 0 : bridgeConsecutiveFailures + 1;
				if (viewerAttached && !coordinator.invalidated && !viewerAbort.signal.aborted) {
					scheduleBridgeRecovery();
				}
			},
			onFatalError: (reason) => {
				if (activeBridge !== created) return;
				stopAll(reason, true);
			},
			onTargetReady: (owner) => {
				if (activeBridge !== created) return;
				childTarget.setOwner(owner);
			},
			onTargetUnready: (reason) => {
				if (activeBridge !== created) return;
				childTarget.clearOwner(reason);
			},
		});
		activeBridge = created;
	};

	const viewerSpawnSpecFor = (peer: VerifiedRemoteTabPeer) => ({
		file: "ssh",
		args: buildConstrainedRemoteTabSshArgs(peer, {
			leg: "viewer",
			remoteCommand: buildRemoteTabHostCommand(endpoint, { kind: "attach", ref: activeRef }),
		}),
		env: sanitizeSshChildEnv(env),
	});

	const onSignal = (): void => stopAll("remote tab launcher terminated");
	process.on("SIGTERM", onSignal);
	process.on("SIGINT", onSignal);

	ensureFreshLaneBridge(verifiedPeer);
	const initialViewerSpawnSpec = viewerSpawnSpecFor(verifiedPeer);

	// Read End and Manage orphans picked while the viewer runs, and once more when it stops (see watchTabAction).
	const tabActions = watchTabAction(
		() => queryPantermRemoteAction(paneId, capability, target.generation, controlOpts),
		(action) => stopAll(`${action === "end" ? "End" : "Manage orphans"} picked in the tab menu`),
	);

	try {
		const loopResult = await runRemoteTabViewerLoop({
			ref: activeRef,
			spawnSpec: initialViewerSpawnSpec,
			signal: viewerAbort.signal,
			onViewerDrop: async () => {
				viewerAttached = false;
				childTarget.setViewerAttached(false, "remote viewer link dropped");
				suspendForReconnect("remote viewer link dropped; awaiting fresh peer verification");
			},
			prepareAttempt: async (attempt) => {
				if (attempt === 1) {
					ensureFreshLaneBridge(verifiedPeer);
					return { ok: true, spawnSpec: initialViewerSpawnSpec };
				}
				// Reconnect attempts never reuse stale SSH argv: require a fresh matching binding before both legs.
				viewerAttached = false;
				childTarget.setViewerAttached(false, "revalidating remote peer before reconnect");
				suspendForReconnect("revalidating remote peer before reconnect");
				const rechecked = await revalidateRemoteTabEndpoint(endpoint, verifiedPeer, {
					...verifyBase,
					endpointSource: "user-settings",
					registeredEndpoints: readUserFleetEndpoints(),
					signal: viewerAbort.signal,
				});
				if (!rechecked.ok) {
					if (isTemporaryRemoteTabVerificationFailure(rechecked.code)) {
						suspendForReconnect(`waiting for fresh peer verification: ${rechecked.reason}`);
						return { ok: false, retryable: true };
					}
					stopAll(`origin peer identity changed during reconnect: ${rechecked.reason}`, true);
					return { ok: false, retryable: false };
				}
				if (!coordinator.resume(rechecked.verified)) {
					stopAll("origin peer identity changed before reconnect resume", true);
					return { ok: false, retryable: false };
				}
				bridgeConsecutiveFailures = 0;
				ensureFreshLaneBridge(rechecked.verified);
				return { ok: true, spawnSpec: viewerSpawnSpecFor(rechecked.verified) };
			},
			inspectStatus: async () => {
				const rechecked = await revalidateRemoteTabEndpoint(endpoint, verifiedPeer, {
					...verifyBase,
					endpointSource: "user-settings",
					registeredEndpoints: readUserFleetEndpoints(),
					signal: viewerAbort.signal,
				});
				if (!rechecked.ok) {
					if (isTemporaryRemoteTabVerificationFailure(rechecked.code)) {
						suspendForReconnect(`waiting for fresh peer verification: ${rechecked.reason}`);
						return "unknown";
					}
					stopAll(`origin peer identity changed during status check: ${rechecked.reason}`, true);
					return "unknown";
				}
				const statusReply = await runSshJsonControl(endpoint, rechecked.verified, { kind: "status", ref: activeRef }, env);
				if (!statusReply.ok) return "unknown";
				const identityError = validateRemoteReplyIdentity(target.hostId, statusReply.data);
				if (identityError !== null) {
					stopAll(identityError, true);
					return "unknown";
				}
				const status = parseLifecycleState(statusReply.data.status);
				if (status === "attached") {
					childTarget.updateLease(
						parsePositiveInt(statusReply.data.viewerPid),
						parsePositiveInt(statusReply.data.fencingSeq),
					);
				} else {
					childTarget.updateLease(null, null);
				}
				return status;
			},
			onStateChange: (viewerState) => {
				viewerAttached = viewerState === "attached";
				childTarget.setViewerAttached(viewerAttached, `viewer state is ${viewerState}`);
				if (viewerAttached) {
					if (!activeBridge?.isRunning() && !coordinator.invalidated && !viewerAbort.signal.aborted) {
						scheduleBridgeRecovery();
					}
				} else {
					cancelBridgeRecovery();
				}
				const mapped = mapViewerStateToAttachment(viewerState);
				void pushAttachmentState(mapped.state, mapped.activity);
			},
		});
		const picked = await tabActions.finish();
		if (fatalError !== null) return fail(fatalError, REMOTE_TAB_EXIT_CODES.failed);
		if (picked !== null) {
			return await carryOutAttachedTabAction(hostActions, picked, {
				ref: activeRef,
				cwd: boundCwd,
				member: boundMember,
			});
		}
		if (loopResult.outcome === "unknown") return REMOTE_TAB_EXIT_CODES.unknown;
		if (loopResult.outcome === "ended") return REMOTE_TAB_EXIT_CODES.ended;
		if (loopResult.outcome === "busy") return REMOTE_TAB_EXIT_CODES.busy;
		if (loopResult.outcome === "disconnected") return REMOTE_TAB_EXIT_CODES.viewerDropped;
		return REMOTE_TAB_EXIT_CODES.ok;
	} finally {
		void tabActions.finish();
		process.off("SIGTERM", onSignal);
		process.off("SIGINT", onSignal);
		stopAll("remote tab viewer ended");
	}
}
