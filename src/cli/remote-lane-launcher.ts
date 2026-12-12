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
import {
	isSafeRemoteTabRef,
	REMOTE_TAB_EXIT_CODES,
	REMOTE_TAB_PROTOCOL_VERSION,
	type RemoteTabHostIdentity,
	type RemoteTabLifecycleState,
} from "../lib/herdr/remote-tab-host.js";
import {
	bindPantermSshWorkspace,
	type PantermControlOptions,
	queryPantermSshWorkspaceTarget,
	reportPantermAttachmentState,
} from "../lib/panterm/control.js";
import type { PantermAttachmentActivity, PantermAttachmentState } from "../lib/panterm/control-types.js";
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
	type RemoteLaneLocalToHostMessage,
} from "../lib/panterm/remote-lane-protocol.js";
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
	type VerifyRemoteTabEndpointOptions,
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

export interface RemoteTabLauncherOptions {
	/** Consumed 128-bit lowercase hex capability from `PANTERM_REMOTE`, or null if malformed. */
	readonly capability: string | null;
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly readUserFleetHosts?: () => ReadonlyArray<FleetHostSettings>;
	readonly readLocalAuth?: () => RemoteTabLocalAuthorization;
	readonly verifyOptions?: Omit<
		VerifyRemoteTabEndpointOptions,
		"endpointSource" | "registeredEndpoints" | "expectedBinding" | "signal"
	>;
	readonly controlOptions?: PantermControlOptions;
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
	readonly stop: (reason: string, permanent?: boolean) => void;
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

	const stop = (reason: string, permanent = false): void => {
		if (stopped) return;
		stopped = true;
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
				dropTransient("lane request arrived before verified bridge.ready");
				return;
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
		stop,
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

/**
 * Entry point for marked remote-tab panes. Always fails closed (never falls back to local) when the capability,
 * window target, user fleet registration, peer verification, or build parity fails.
 */
export async function runRemoteTabLauncher(options: RemoteTabLauncherOptions): Promise<number> {
	const env = options.env ?? process.env;
	const controlOpts: PantermControlOptions = {
		env,
		...(options.platform !== undefined ? { platform: options.platform } : {}),
		...(options.controlOptions ?? {}),
	};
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

	const readHosts = options.readUserFleetHosts ?? readLocalUserFleetHosts;
	const readUserFleetEndpoints = (): ReadonlyArray<RemoteTabSshEndpoint> => readHosts().map(fleetHostToEndpoint);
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

	const verifyBase = {
		env,
		...(options.platform !== undefined ? { platform: options.platform } : {}),
		...(options.verifyOptions ?? {}),
	};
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

	let activeRef = target.ref;
	let boundCwd = target.cwd;
	let boundMember = target.member;

	if (activeRef.length === 0) {
		const hasTicket = target.ticket.length > 0;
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
			hasTicket ? target.ticket : undefined,
		);
		if (!created.ok) {
			await pushAttachmentState("disconnected", "failed");
			return fail(created.error, REMOTE_TAB_EXIT_CODES.failed);
		}
		const identityError = validateRemoteReplyIdentity(target.hostId, created.data);
		if (identityError !== null) {
			await pushAttachmentState("disconnected", "failed");
			return fail(identityError, REMOTE_TAB_EXIT_CODES.failed);
		}
		if (created.data.ok !== true || typeof created.data.ref !== "string" || !isSafeRemoteTabRef(created.data.ref)) {
			await pushAttachmentState("disconnected", "failed");
			const errMsg = typeof created.data.error === "string" ? created.data.error : "remote session creation failed";
			return fail(errMsg, REMOTE_TAB_EXIT_CODES.failed);
		}
		activeRef = created.data.ref;
		boundCwd = typeof created.data.cwd === "string" ? created.data.cwd : target.cwd;
		boundMember = typeof created.data.memberId === "string" ? created.data.memberId : target.member;
	} else {
		if (!isSafeRemoteTabRef(activeRef)) {
			await pushAttachmentState("disconnected", "failed");
			return fail(`saved remote tab ref '${activeRef}' is invalid`);
		}
		const inspected = await runSshJsonControl(endpoint, verifiedPeer, { kind: "status", ref: activeRef }, env);
		if (!inspected.ok) {
			await pushAttachmentState("disconnected", "failed");
			return fail(inspected.error, REMOTE_TAB_EXIT_CODES.failed);
		}
		const identityError = validateRemoteReplyIdentity(target.hostId, inspected.data);
		if (identityError !== null) {
			await pushAttachmentState("disconnected", "failed");
			return fail(identityError, REMOTE_TAB_EXIT_CODES.failed);
		}
		const status = parseLifecycleState(inspected.data.status);
		if (status === "ended" || status === "unknown") {
			await pushAttachmentState(status === "ended" ? "ended" : "disconnected", status === "ended" ? "done" : "unknown");
			return fail(
				`saved remote tab '${activeRef}' is ${status}; refusing to create a duplicate session`,
				status === "ended" ? REMOTE_TAB_EXIT_CODES.ended : REMOTE_TAB_EXIT_CODES.unknown,
			);
		}
		boundCwd = typeof inspected.data.cwd === "string" ? inspected.data.cwd : target.cwd;
		boundMember = typeof inspected.data.memberId === "string" ? inspected.data.memberId : target.member;
	}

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
		// Recheck the origin host's live owner and active host input lease at delivery before target admission.
		const originStatus = await runSshJsonControl(endpoint, context.origin, { kind: "status", ref: activeRef }, env);
		if (!originStatus.ok) return { ok: false, reason: originStatus.error };
		if (parseLifecycleState(originStatus.data.status) !== "attached") {
			return { ok: false, reason: `origin remote tab '${activeRef}' no longer holds an active host input lease` };
		}
		return {
			ok: false,
			reason:
				context.destination === "local"
					? "local PanCode target cannot safely admit raw remote send text without PTY key injection"
					: "target PanCode session cannot safely admit raw send text without PTY key injection; use the agents tool for PanCode sessions",
		};
	};

	const viewerAbort = new AbortController();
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
		readLocalAuth: options.readLocalAuth ?? (() => readLocalSettingsAuth(env)),
		verifyOptions: verifyBase,
		controlOptions: controlOpts,
		deliverAuthorizedSend,
	});

	const cancelBridgeRecovery = (): void => {
		bridgeGeneration += 1;
		if (bridgeRecoveryAbort !== null) {
			if (!bridgeRecoveryAbort.signal.aborted) bridgeRecoveryAbort.abort();
			bridgeRecoveryAbort = null;
		}
	};

	const suspendForReconnect = (reason: string): void => {
		cancelBridgeRecovery();
		coordinator.suspend(reason);
		const existing = activeBridge;
		activeBridge = null;
		existing?.stop(reason, false);
	};

	const stopAll = (reason: string, fatal = false): void => {
		if (fatal && fatalError === null) fatalError = reason;
		cancelBridgeRecovery();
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

	try {
		const loopResult = await runRemoteTabViewerLoop({
			ref: activeRef,
			spawnSpec: initialViewerSpawnSpec,
			signal: viewerAbort.signal,
			onViewerDrop: async () => {
				viewerAttached = false;
				suspendForReconnect("remote viewer link dropped; awaiting fresh peer verification");
			},
			prepareAttempt: async (attempt) => {
				if (attempt === 1) {
					ensureFreshLaneBridge(verifiedPeer);
					return { ok: true, spawnSpec: initialViewerSpawnSpec };
				}
				// Reconnect attempts never reuse stale SSH argv: require a fresh matching binding before both legs.
				viewerAttached = false;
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
				return parseLifecycleState(statusReply.data.status);
			},
			onStateChange: (viewerState) => {
				viewerAttached = viewerState === "attached";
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
		if (fatalError !== null) return fail(fatalError, REMOTE_TAB_EXIT_CODES.failed);
		if (loopResult.outcome === "unknown") return REMOTE_TAB_EXIT_CODES.unknown;
		if (loopResult.outcome === "ended") return REMOTE_TAB_EXIT_CODES.ended;
		if (loopResult.outcome === "busy") return REMOTE_TAB_EXIT_CODES.busy;
		if (loopResult.outcome === "disconnected") return REMOTE_TAB_EXIT_CODES.viewerDropped;
		return REMOTE_TAB_EXIT_CODES.ok;
	} finally {
		process.off("SIGTERM", onSignal);
		process.off("SIGINT", onSignal);
		stopAll("remote tab viewer ended");
	}
}
