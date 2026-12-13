// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Local launcher coordinator for remote-tab lane requests (`lane-ssh` / `lane-result`).
 *
 * Owns creator-bound opaque handle lifetime scoped strictly to one live launch generation and one unified
 * cancellation path for pending requests (including already-pending native consent modals) on mode, link, peer
 * identity, or generation changes. Delegates peer verification and lane policy evaluation directly to Worker B's
 * trust boundary (`remote-tab-trust.ts`), passing fresh local user registrations, full typed actions, exact
 * handle-to-target bindings, and fresh local authorization.
 */

import { randomBytes } from "node:crypto";
import { yoloConfinementPinned } from "../autonomy/autonomy.js";
import { type PantermLaneControlOptions, requestPantermLane } from "./control.js";
import type { PantermLaneRequest, PantermLaneResult } from "./control-types.js";
import {
	isValidRemoteLaneHandle,
	isValidRemoteLaneSendText,
	isValidRemoteLaneTicket,
	REMOTE_LANE_PROTOCOL_VERSION,
	type RemoteLaneActionPayload,
	type RemoteLaneRequestMessage,
	type RemoteLaneResponseMessage,
} from "./remote-lane-protocol.js";
import {
	type BoundTargetSnapshot,
	type ChildTargetDeliverResult,
	createPendingChildRendezvous,
	type PendingChildRendezvous,
} from "./remote-lane-rendezvous.js";
import type { RemoteTabSshEndpoint } from "./remote-tab.js";
import {
	evaluateRemoteTabLanePolicy,
	type RemoteTabDestination,
	type RemoteTabLaneAction,
	type RemoteTabLocalAuthorization,
	type RemoteTabOwnedHandleTarget,
	revalidateRemoteTabEndpoint,
	type VerifiedRemoteTabPeer,
	type VerifyRemoteTabEndpointOptions,
	verifyRemoteTabEndpoint,
} from "./remote-tab-trust.js";

const DEFAULT_MODE_WATCH_INTERVAL_MS = 500;
const LOCAL_SEND_REFUSAL = "local PanCode targets do not have a verified remote-lane input owner binding";

export interface OwnedRemoteLaneHandle {
	readonly handle: string;
	readonly generation: string;
	readonly target: RemoteTabOwnedHandleTarget;
	readonly cwd: string;
	readonly createdAt: string;
}

interface OwnedRemoteLaneRecord extends OwnedRemoteLaneHandle {
	readonly rendezvous: PendingChildRendezvous | null;
}

export interface AuthorizedSendDeliveryContext {
	readonly deliveryId: string;
	readonly handle: OwnedRemoteLaneHandle;
	readonly origin: VerifiedRemoteTabPeer;
	readonly destination: "local" | VerifiedRemoteTabPeer;
	readonly capturedTarget: BoundTargetSnapshot;
	readonly text: string;
	readonly signal: AbortSignal;
	/** Commit once over the bound child launcher's private rendezvous channel after rechecking binding and lease. */
	readonly deliverToBoundTarget: (originLabel: string) => Promise<ChildTargetDeliverResult>;
}

export type AuthorizedSendDeliveryResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: string; readonly outcome?: "denied" | "failed" };

export interface RemoteLaneCoordinatorOptions {
	readonly paneId: string;
	readonly capability: string;
	readonly generation: string;
	/** Locally resolved user-settings endpoint for the originating remote pane (kept separate from `originPeer`). */
	readonly originEndpoint: RemoteTabSshEndpoint;
	/** Previously verified peer binding established when this remote pane launched. */
	readonly originPeer: VerifiedRemoteTabPeer;
	/** Fresh local user `fleet.hosts` registrations (never project overrides). */
	readonly readUserFleetEndpoints: () => ReadonlyArray<RemoteTabSshEndpoint>;
	/** Fresh local authorization state; polled while requests are pending so mode changes cancel live modals. */
	readonly readLocalAuth: () => RemoteTabLocalAuthorization;
	readonly verifyOptions?: Omit<
		VerifyRemoteTabEndpointOptions,
		"endpointSource" | "registeredEndpoints" | "expectedBinding" | "signal"
	>;
	/** Private `lane-ssh` transport; defaults to `requestPantermLane`. */
	readonly sendLaneRequest?: (
		request: PantermLaneRequest,
		options?: PantermLaneControlOptions,
	) => Promise<PantermLaneResult>;
	readonly controlOptions?: PantermLaneControlOptions;
	/**
	 * Target admission and delivery hook run only AFTER `lane-ssh` returns `allowed` and ownership, peer identity,
	 * local mode, and policy are rechecked. Never injects PTY input; defaults to refusing when no safe non-PTY
	 * target admission channel exists.
	 */
	readonly deliverAuthorizedSend?: (context: AuthorizedSendDeliveryContext) => Promise<AuthorizedSendDeliveryResult>;
	readonly onInvalidate?: (reason: string) => void;
	readonly modeWatchIntervalMs?: number;
}

export interface RemoteLaneCoordinator {
	readonly generation: string;
	readonly invalidated: boolean;
	handleRequest(request: RemoteLaneRequestMessage): Promise<RemoteLaneResponseMessage>;
	ownedHandles(): ReadonlyArray<OwnedRemoteLaneHandle>;
	/** Cancel all currently pending requests (e.g. on local mode change) without tearing down valid peer ownership. */
	cancelPending(reason: string): void;
	/**
	 * Cancel all pending requests and deny new actions while fresh peer proof or link transport is temporarily
	 * unavailable, preserving generation handle bindings only if a matching fresh peer later resumes.
	 */
	suspend(reason: string): void;
	/** Resume after fresh matching peer revalidation; invalidates immediately if peer identity changed. */
	resume(verifiedOrigin: VerifiedRemoteTabPeer): boolean;
	/** Cancel all pending requests and permanently invalidate this generation's handle state. */
	invalidate(reason: string): void;
}

/**
 * True for transient verification failures (e.g. offline DNS or temporary lack of fresh tailnet evidence after
 * sleep) that must deny actions and cancel pending consent without aborting reconnect retries.
 */
export function isTemporaryRemoteTabVerificationFailure(code: string): boolean {
	return code === "unresolvable-destination" || code === "verification-unavailable";
}

function sameTargetSnapshot(a: BoundTargetSnapshot | null, b: BoundTargetSnapshot): boolean {
	return (
		a !== null &&
		a.childGeneration === b.childGeneration &&
		a.ref === b.ref &&
		a.incarnation === b.incarnation &&
		a.sessionId === b.sessionId &&
		a.viewerPid === b.viewerPid &&
		a.fencingSeq === b.fencingSeq
	);
}

function defaultDeliverAuthorizedSend(context: AuthorizedSendDeliveryContext): Promise<AuthorizedSendDeliveryResult> {
	return context.deliverToBoundTarget(`remote lane ${context.origin.fleetId} (${context.handle.generation})`);
}

function toPublicHandle(record: OwnedRemoteLaneRecord): OwnedRemoteLaneHandle {
	return {
		handle: record.handle,
		generation: record.generation,
		target: record.target,
		cwd: record.cwd,
		createdAt: record.createdAt,
	};
}

function openRendezvousFor(
	destination: RemoteTabOwnedHandleTarget,
	mailLaunchToken: string,
): PendingChildRendezvous | null {
	if (destination.kind !== "remote") return null;
	return createPendingChildRendezvous({
		expectedFleetId: destination.fleetId,
		expectedPeer: destination.peer,
		mailLaunchToken,
	});
}

interface SendExecutionEnv {
	readonly options: RemoteLaneCoordinatorOptions;
	readonly ownedMeta: Map<string, OwnedRemoteLaneRecord>;
	readonly ownedTargets: Map<string, RemoteTabOwnedHandleTarget>;
	readonly deliverSend: (context: AuthorizedSendDeliveryContext) => Promise<AuthorizedSendDeliveryResult>;
	readonly getInvalidatedReason: () => string | null;
	readonly onAuthChanged: (nextKey: string, reason: string) => void;
	readonly verifyOrigin: (
		registeredEndpoints: ReadonlyArray<RemoteTabSshEndpoint>,
		signal: AbortSignal,
	) => Promise<VerifiedRemoteTabPeer | string>;
	readonly verifyDestinationPeer: (
		fleetId: string,
		registeredEndpoints: ReadonlyArray<RemoteTabSshEndpoint>,
		signal: AbortSignal,
		expectedBinding?: { readonly fleetId: string; readonly peer: string },
	) => Promise<VerifiedRemoteTabPeer | string>;
}

async function executeRemoteLaneSend(
	env: SendExecutionEnv,
	requestId: string,
	payload: Extract<RemoteLaneActionPayload, { readonly op: "send" }>,
	freshOrigin: VerifiedRemoteTabPeer,
	registeredEndpoints: ReadonlyArray<RemoteTabSshEndpoint>,
	localAuth: RemoteTabLocalAuthorization,
	wireRequestId: string,
	callLane: (req: PantermLaneRequest) => Promise<PantermLaneResult>,
	signal: AbortSignal,
): Promise<RemoteLaneResponseMessage> {
	const { options, ownedMeta, ownedTargets } = env;
	const targetMeta = isValidRemoteLaneHandle(payload.handle) ? ownedMeta.get(payload.handle) : undefined;
	if (targetMeta === undefined || targetMeta.generation !== options.generation) {
		return response(requestId, "denied", "send target is not owned by this live generation");
	}
	if (!isValidRemoteLaneSendText(payload.text)) {
		return response(requestId, "denied", "send text must be non-empty plain text without controls within 200 chars");
	}
	if (targetMeta.target.kind === "local") {
		return response(requestId, "denied", LOCAL_SEND_REFUSAL);
	}
	// Capture the exact bound target incarnation and active host input lease before requesting window consent.
	const capturedTarget = targetMeta.rendezvous?.snapshotTarget() ?? null;
	if (capturedTarget === null) {
		return response(requestId, "denied", "target pane has no proven live owner binding or active host input lease");
	}
	let admissionTargetPeer: VerifiedRemoteTabPeer | undefined;
	if (targetMeta.target.fleetId !== freshOrigin.fleetId) {
		const verifiedTarget = await env.verifyDestinationPeer(
			targetMeta.target.fleetId,
			registeredEndpoints,
			signal,
			targetMeta.target,
		);
		if (typeof verifiedTarget === "string") return response(requestId, "denied", verifiedTarget);
		admissionTargetPeer = verifiedTarget;
	}
	const admissionDecision = evaluateRemoteTabLanePolicy({
		origin: freshOrigin,
		expectedOrigin: options.originPeer,
		localAuth,
		action: {
			op: "send",
			handle: targetMeta.handle,
			text: payload.text,
			...(admissionTargetPeer !== undefined ? { targetPeer: admissionTargetPeer } : {}),
		},
		ownedHandles: ownedTargets,
	});
	if (!admissionDecision.ok) return response(requestId, "denied", admissionDecision.reason);

	const reply = await callLane({
		paneId: options.paneId,
		capability: options.capability,
		generation: options.generation,
		requestId: wireRequestId,
		policy: admissionDecision.policy,
		op: "send",
		handle: targetMeta.handle,
		text: payload.text,
	});
	if (!reply.ok) return response(requestId, "failed", reply.error);
	if (reply.outcome !== "allowed") {
		return response(requestId, reply.outcome === "denied" ? "denied" : "failed", reply.value || "send refused");
	}

	// Recheck ownership, generation, bound target incarnation/lease, local mode, peer identity, and policy at delivery.
	const invalidated = env.getInvalidatedReason();
	if (invalidated !== null || signal.aborted) {
		return response(requestId, "denied", invalidated ?? "lane invalidated before delivery");
	}
	const liveMeta = ownedMeta.get(targetMeta.handle);
	if (liveMeta !== targetMeta || liveMeta.generation !== options.generation) {
		return response(requestId, "denied", "send target ownership changed before delivery");
	}
	if (!sameTargetSnapshot(liveMeta.rendezvous?.snapshotTarget() ?? null, capturedTarget)) {
		return response(requestId, "denied", "target session incarnation or host input lease changed during consent");
	}
	const deliveryAuth = options.readLocalAuth();
	if (localAuthKey(deliveryAuth) !== localAuthKey(localAuth)) {
		env.onAuthChanged(localAuthKey(deliveryAuth), "local authorization mode changed before delivery");
		return response(requestId, "denied", "local authorization mode changed before delivery");
	}
	const deliveryEndpoints = options.readUserFleetEndpoints();
	const deliveryOrigin = await env.verifyOrigin(deliveryEndpoints, signal);
	if (typeof deliveryOrigin === "string") return response(requestId, "denied", deliveryOrigin);

	let deliveryTargetPeer: VerifiedRemoteTabPeer | undefined;
	let deliveryDestination: VerifiedRemoteTabPeer;
	if (
		liveMeta.target.kind === "remote" &&
		liveMeta.target.fleetId === deliveryOrigin.fleetId &&
		liveMeta.target.peer === deliveryOrigin.peer
	) {
		deliveryDestination = deliveryOrigin;
	} else if (liveMeta.target.kind === "remote") {
		const verifiedDest = await env.verifyDestinationPeer(
			liveMeta.target.fleetId,
			deliveryEndpoints,
			signal,
			liveMeta.target,
		);
		if (typeof verifiedDest === "string") return response(requestId, "denied", verifiedDest);
		deliveryTargetPeer = verifiedDest;
		deliveryDestination = verifiedDest;
	} else {
		return response(requestId, "denied", LOCAL_SEND_REFUSAL);
	}

	const deliveryDecision = evaluateRemoteTabLanePolicy({
		origin: deliveryOrigin,
		expectedOrigin: options.originPeer,
		localAuth: deliveryAuth,
		action: {
			op: "send",
			handle: liveMeta.handle,
			text: payload.text,
			...(deliveryTargetPeer !== undefined ? { targetPeer: deliveryTargetPeer } : {}),
		},
		ownedHandles: ownedTargets,
	});
	if (!deliveryDecision.ok) return response(requestId, "denied", deliveryDecision.reason);

	const deliveryId = `dlv-${options.generation}-${randomBytes(6).toString("hex")}`;
	const deliverToBoundTarget = async (originLabel: string): Promise<ChildTargetDeliverResult> => {
		const latestInvalid = env.getInvalidatedReason();
		if (latestInvalid !== null || signal.aborted) {
			return { ok: false, reason: latestInvalid ?? "lane invalidated before target commit" };
		}
		const currentMeta = ownedMeta.get(targetMeta.handle);
		if (currentMeta !== liveMeta || currentMeta.rendezvous === null) {
			return { ok: false, reason: "send target binding was removed before commit" };
		}
		if (!sameTargetSnapshot(currentMeta.rendezvous.snapshotTarget(), capturedTarget)) {
			return { ok: false, reason: "target session incarnation or host input lease changed before commit" };
		}
		return await currentMeta.rendezvous.deliver({
			deliveryId,
			target: capturedTarget,
			origin: originLabel,
			text: payload.text,
			signal,
		});
	};

	const delivered = await env.deliverSend({
		deliveryId,
		handle: toPublicHandle(liveMeta),
		origin: deliveryOrigin,
		destination: deliveryDestination,
		capturedTarget,
		text: payload.text,
		signal,
		deliverToBoundTarget,
	});
	if (delivered.ok) return response(requestId, "allowed", "");
	return response(requestId, delivered.outcome === "failed" ? "failed" : "denied", delivered.reason);
}

function response(
	requestId: string,
	outcome: RemoteLaneResponseMessage["outcome"],
	value: string,
): RemoteLaneResponseMessage {
	return { v: REMOTE_LANE_PROTOCOL_VERSION, type: "lane.response", requestId, outcome, value };
}

function localAuthKey(auth: RemoteTabLocalAuthorization): string {
	const pin = yoloConfinementPinned(auth.env) ? "pinned" : "unpinned";
	return `${auth.source}:${auth.autonomy}:${auth.ceiling ?? "none"}:${pin}`;
}

export function createRemoteLaneCoordinator(options: RemoteLaneCoordinatorOptions): RemoteLaneCoordinator {
	const sendLane = options.sendLaneRequest ?? requestPantermLane;
	const deliverSend = options.deliverAuthorizedSend ?? defaultDeliverAuthorizedSend;
	const ownedMeta = new Map<string, OwnedRemoteLaneRecord>();
	const ownedTargets = new Map<string, RemoteTabOwnedHandleTarget>();
	const inFlight = new Map<string, AbortController>();
	const seenRequestIds = new Set<string>();
	const modeWatchMs = Math.max(50, options.modeWatchIntervalMs ?? DEFAULT_MODE_WATCH_INTERVAL_MS);
	let nextWireSeq = 1;
	let invalidatedReason: string | null = null;
	let suspendedReason: string | null = null;
	let lastAuthKey = localAuthKey(options.readLocalAuth());
	let modeWatchTimer: ReturnType<typeof setInterval> | null = null;

	const stopModeWatcher = (): void => {
		if (modeWatchTimer !== null) {
			clearInterval(modeWatchTimer);
			modeWatchTimer = null;
		}
	};

	const cancelPending = (reason: string): void => {
		stopModeWatcher();
		for (const controller of inFlight.values()) {
			if (!controller.signal.aborted) controller.abort(reason);
		}
		inFlight.clear();
	};

	const suspend = (reason: string): void => {
		if (invalidatedReason !== null) return;
		suspendedReason = reason;
		cancelPending(reason);
	};

	const invalidate = (reason: string): void => {
		if (invalidatedReason !== null) return;
		invalidatedReason = reason;
		suspendedReason = null;
		cancelPending(reason);
		for (const entry of ownedMeta.values()) entry.rendezvous?.dispose(reason);
		ownedMeta.clear();
		ownedTargets.clear();
		try {
			options.onInvalidate?.(reason);
		} catch {
			// Invalidation listener errors must not prevent cleanup.
		}
	};

	const resume = (verifiedOrigin: VerifiedRemoteTabPeer): boolean => {
		if (invalidatedReason !== null) return false;
		if (verifiedOrigin.fleetId !== options.originPeer.fleetId || verifiedOrigin.peer !== options.originPeer.peer) {
			invalidate("origin peer identity changed before resume");
			return false;
		}
		suspendedReason = null;
		lastAuthKey = localAuthKey(options.readLocalAuth());
		return true;
	};

	const syncLocalAuth = (): RemoteTabLocalAuthorization => {
		const auth = options.readLocalAuth();
		const key = localAuthKey(auth);
		if (key !== lastAuthKey) {
			lastAuthKey = key;
			cancelPending("local authorization mode changed");
		}
		return auth;
	};

	const ensureModeWatcher = (): void => {
		if (modeWatchTimer !== null || inFlight.size === 0 || invalidatedReason !== null) return;
		modeWatchTimer = setInterval(() => {
			if (inFlight.size === 0 || invalidatedReason !== null) {
				stopModeWatcher();
				return;
			}
			syncLocalAuth();
		}, modeWatchMs);
		modeWatchTimer.unref?.();
	};

	const verifyOrigin = async (
		registeredEndpoints: ReadonlyArray<RemoteTabSshEndpoint>,
		signal: AbortSignal,
	): Promise<VerifiedRemoteTabPeer | string> => {
		const rechecked = await revalidateRemoteTabEndpoint(options.originEndpoint, options.originPeer, {
			...(options.verifyOptions ?? {}),
			endpointSource: "user-settings",
			registeredEndpoints,
			signal,
		});
		if (!rechecked.ok) {
			if (isTemporaryRemoteTabVerificationFailure(rechecked.code)) {
				suspend(`origin peer verification temporarily unavailable: ${rechecked.reason}`);
			} else {
				invalidate(`origin peer revalidation failed: ${rechecked.reason}`);
			}
			return rechecked.reason;
		}
		return rechecked.verified;
	};

	const verifyDestinationPeer = async (
		fleetId: string,
		registeredEndpoints: ReadonlyArray<RemoteTabSshEndpoint>,
		signal: AbortSignal,
		expectedBinding?: { readonly fleetId: string; readonly peer: string },
	): Promise<VerifiedRemoteTabPeer | string> => {
		const endpoint = registeredEndpoints.find((entry) => entry.id === fleetId);
		if (endpoint === undefined) {
			return `destination '${fleetId}' is not registered in local user fleet.hosts`;
		}
		const verified =
			expectedBinding !== undefined
				? await revalidateRemoteTabEndpoint(endpoint, expectedBinding, {
						...(options.verifyOptions ?? {}),
						endpointSource: "user-settings",
						registeredEndpoints,
						signal,
					})
				: await verifyRemoteTabEndpoint(endpoint, {
						...(options.verifyOptions ?? {}),
						endpointSource: "user-settings",
						registeredEndpoints,
						signal,
					});
		if (!verified.ok) return verified.reason;
		return verified.verified;
	};

	const nextWireRequestId = (): string => {
		const seq = nextWireSeq;
		nextWireSeq += 1;
		return `ln-${options.generation}-${seq}-${randomBytes(4).toString("hex")}`;
	};

	const recordOwned = (
		handle: string,
		target: RemoteTabOwnedHandleTarget,
		cwd: string,
		rendezvous: PendingChildRendezvous | null,
	): void => {
		ownedTargets.set(handle, target);
		ownedMeta.set(handle, {
			handle,
			generation: options.generation,
			target,
			cwd,
			createdAt: new Date().toISOString(),
			rendezvous,
		});
	};

	const forgetOwned = (handle: string, reason = "surface closed"): void => {
		ownedMeta.get(handle)?.rendezvous?.dispose(reason);
		ownedTargets.delete(handle);
		ownedMeta.delete(handle);
	};

	const sendEnv: SendExecutionEnv = {
		options,
		ownedMeta,
		ownedTargets,
		deliverSend,
		getInvalidatedReason: () => invalidatedReason,
		onAuthChanged: (nextKey, reason) => {
			lastAuthKey = nextKey;
			cancelPending(reason);
		},
		verifyOrigin,
		verifyDestinationPeer,
	};

	const handlePayload = async (
		requestId: string,
		payload: RemoteLaneActionPayload,
		localAuth: RemoteTabLocalAuthorization,
		signal: AbortSignal,
	): Promise<RemoteLaneResponseMessage> => {
		const registeredEndpoints = options.readUserFleetEndpoints();
		const freshOrigin = await verifyOrigin(registeredEndpoints, signal);
		if (typeof freshOrigin === "string") return response(requestId, "denied", freshOrigin);
		if (invalidatedReason !== null || signal.aborted) {
			return response(requestId, "failed", invalidatedReason ?? "lane request cancelled");
		}

		const wireRequestId = nextWireRequestId();
		const callLane = (req: PantermLaneRequest) => sendLane(req, { ...(options.controlOptions ?? {}), signal });

		switch (payload.op) {
			case "open": {
				const destHostId = payload.destination.length === 0 ? freshOrigin.fleetId : payload.destination;
				if (payload.ticket.length > 0 && destHostId !== freshOrigin.fleetId) {
					return response(requestId, "denied", "cross-host task mail tickets are not permitted");
				}
				if (!isValidRemoteLaneTicket(payload.ticket)) {
					return response(requestId, "denied", "invalid child launch ticket");
				}
				let destination: RemoteTabDestination;
				if (destHostId === "local") {
					destination = { kind: "local" };
				} else if (destHostId === freshOrigin.fleetId) {
					destination = { kind: "remote", peer: freshOrigin };
				} else {
					const verifiedDest = await verifyDestinationPeer(destHostId, registeredEndpoints, signal);
					if (typeof verifiedDest === "string") return response(requestId, "denied", verifiedDest);
					destination = { kind: "remote", peer: verifiedDest };
				}

				const action: RemoteTabLaneAction = {
					op: "open",
					destination,
					handle: "",
					...(payload.cwd.length > 0 ? { cwd: payload.cwd } : {}),
					...(payload.ticket.length > 0 ? { ticket: payload.ticket } : {}),
				};
				const decision = evaluateRemoteTabLanePolicy({
					origin: freshOrigin,
					expectedOrigin: options.originPeer,
					localAuth,
					action,
					ownedHandles: ownedTargets,
				});
				if (!decision.ok) return response(requestId, "denied", decision.reason);

				const rendezvous = openRendezvousFor(decision.destination, payload.ticket);
				const reply = await callLane({
					paneId: options.paneId,
					capability: options.capability,
					generation: options.generation,
					requestId: wireRequestId,
					policy: decision.policy,
					op: "open",
					destination: destHostId,
					cwd: payload.cwd,
					ticket: rendezvous !== null ? rendezvous.rendezvousTicket : payload.ticket,
				});
				if (!reply.ok) {
					rendezvous?.dispose(reply.error);
					return response(requestId, "failed", reply.error);
				}
				if (reply.outcome !== "opened") {
					rendezvous?.dispose(reply.value || "open refused");
					return response(requestId, reply.outcome === "denied" ? "denied" : "failed", reply.value || "open refused");
				}
				if (invalidatedReason !== null || signal.aborted) {
					rendezvous?.dispose(invalidatedReason ?? "lane request invalidated");
					return response(requestId, "failed", invalidatedReason ?? "lane request invalidated");
				}
				recordOwned(reply.value, decision.destination, payload.cwd, rendezvous);
				return response(requestId, "opened", reply.value);
			}

			case "split": {
				if (!isValidRemoteLaneTicket(payload.ticket)) {
					return response(requestId, "denied", "invalid child launch ticket");
				}
				if (payload.handle.length > 0) {
					const targetMeta = ownedMeta.get(payload.handle);
					if (targetMeta === undefined || targetMeta.generation !== options.generation) {
						return response(requestId, "denied", "split target is not owned by this live generation");
					}
				}
				const action: RemoteTabLaneAction = {
					op: "split",
					handle: payload.handle,
					direction: payload.direction,
					destination: { kind: "remote", peer: freshOrigin },
					...(payload.cwd.length > 0 ? { cwd: payload.cwd } : {}),
					...(payload.ticket.length > 0 ? { ticket: payload.ticket } : {}),
				};
				const decision = evaluateRemoteTabLanePolicy({
					origin: freshOrigin,
					expectedOrigin: options.originPeer,
					localAuth,
					action,
					ownedHandles: ownedTargets,
				});
				if (!decision.ok) return response(requestId, "denied", decision.reason);

				const rendezvous = openRendezvousFor(decision.destination, payload.ticket);
				const reply = await callLane({
					paneId: options.paneId,
					capability: options.capability,
					generation: options.generation,
					requestId: wireRequestId,
					policy: decision.policy,
					op: "split",
					handle: payload.handle,
					direction: payload.direction,
					cwd: payload.cwd,
					ticket: rendezvous !== null ? rendezvous.rendezvousTicket : payload.ticket,
				});
				if (!reply.ok) {
					rendezvous?.dispose(reply.error);
					return response(requestId, "failed", reply.error);
				}
				if (reply.outcome !== "opened") {
					rendezvous?.dispose(reply.value || "split refused");
					return response(requestId, reply.outcome === "denied" ? "denied" : "failed", reply.value || "split refused");
				}
				if (invalidatedReason !== null || signal.aborted) {
					rendezvous?.dispose(invalidatedReason ?? "lane request invalidated");
					return response(requestId, "failed", invalidatedReason ?? "lane request invalidated");
				}
				recordOwned(reply.value, decision.destination, payload.cwd, rendezvous);
				return response(requestId, "opened", reply.value);
			}

			case "close": {
				const targetMeta = isValidRemoteLaneHandle(payload.handle) ? ownedMeta.get(payload.handle) : undefined;
				if (targetMeta === undefined || targetMeta.generation !== options.generation) {
					return response(requestId, "denied", "close target is not owned by this live generation");
				}
				let targetPeer: VerifiedRemoteTabPeer | undefined;
				if (targetMeta.target.kind === "remote" && targetMeta.target.fleetId !== freshOrigin.fleetId) {
					const verifiedTarget = await verifyDestinationPeer(
						targetMeta.target.fleetId,
						registeredEndpoints,
						signal,
						targetMeta.target,
					);
					if (typeof verifiedTarget === "string") return response(requestId, "denied", verifiedTarget);
					targetPeer = verifiedTarget;
				}
				const action: RemoteTabLaneAction = {
					op: "close",
					handle: targetMeta.handle,
					...(targetPeer !== undefined ? { targetPeer } : {}),
				};
				const decision = evaluateRemoteTabLanePolicy({
					origin: freshOrigin,
					expectedOrigin: options.originPeer,
					localAuth,
					action,
					ownedHandles: ownedTargets,
				});
				if (!decision.ok) return response(requestId, "denied", decision.reason);

				const reply = await callLane({
					paneId: options.paneId,
					capability: options.capability,
					generation: options.generation,
					requestId: wireRequestId,
					policy: decision.policy,
					op: "close",
					handle: targetMeta.handle,
				});
				if (!reply.ok) return response(requestId, "failed", reply.error);
				if (reply.outcome !== "allowed") {
					return response(requestId, reply.outcome === "denied" ? "denied" : "failed", reply.value || "close refused");
				}
				forgetOwned(targetMeta.handle);
				return response(requestId, "allowed", "");
			}

			case "send":
				return await executeRemoteLaneSend(
					sendEnv,
					requestId,
					payload,
					freshOrigin,
					registeredEndpoints,
					localAuth,
					wireRequestId,
					callLane,
					signal,
				);
		}
	};

	return {
		generation: options.generation,
		get invalidated() {
			return invalidatedReason !== null;
		},
		ownedHandles() {
			return [...ownedMeta.values()].map(toPublicHandle);
		},
		cancelPending,
		suspend,
		resume,
		invalidate,
		async handleRequest(request) {
			if (invalidatedReason !== null) {
				return response(request.requestId, "failed", `remote lane invalidated: ${invalidatedReason}`);
			}
			if (suspendedReason !== null) {
				return response(request.requestId, "denied", `remote lane suspended: ${suspendedReason}`);
			}
			if (seenRequestIds.has(request.requestId)) {
				return response(request.requestId, "denied", "duplicate lane request id");
			}
			seenRequestIds.add(request.requestId);
			if (seenRequestIds.size > 4096) {
				const oldest = seenRequestIds.values().next().value;
				if (oldest !== undefined) seenRequestIds.delete(oldest);
			}
			const localAuth = syncLocalAuth();
			const controller = new AbortController();
			inFlight.set(request.requestId, controller);
			ensureModeWatcher();
			try {
				return await handlePayload(request.requestId, request.payload, localAuth, controller.signal);
			} catch (error) {
				return response(request.requestId, "failed", error instanceof Error ? error.message : String(error));
			} finally {
				inFlight.delete(request.requestId);
				if (inFlight.size === 0) stopModeWatcher();
			}
		},
	};
}
