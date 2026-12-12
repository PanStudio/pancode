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
	isValidRemoteLaneTicket,
	REMOTE_LANE_MAX_SEND_CHARS,
	REMOTE_LANE_PROTOCOL_VERSION,
	type RemoteLaneActionPayload,
	type RemoteLaneRequestMessage,
	type RemoteLaneResponseMessage,
} from "./remote-lane-protocol.js";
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

export interface OwnedRemoteLaneHandle {
	readonly handle: string;
	readonly generation: string;
	readonly target: RemoteTabOwnedHandleTarget;
	readonly cwd: string;
	readonly createdAt: string;
}

export interface AuthorizedSendDeliveryContext {
	readonly handle: OwnedRemoteLaneHandle;
	readonly origin: VerifiedRemoteTabPeer;
	readonly destination: "local" | VerifiedRemoteTabPeer;
	readonly text: string;
	readonly signal: AbortSignal;
}

export type AuthorizedSendDeliveryResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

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

function defaultDeliverAuthorizedSend(): Promise<AuthorizedSendDeliveryResult> {
	return Promise.resolve({
		ok: false,
		reason:
			"target PanCode session cannot safely admit raw send text without PTY key injection; use the agents tool for PanCode sessions",
	});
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
	const ownedMeta = new Map<string, OwnedRemoteLaneHandle>();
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

	const recordOwned = (handle: string, target: RemoteTabOwnedHandleTarget, cwd: string): void => {
		ownedTargets.set(handle, target);
		ownedMeta.set(handle, {
			handle,
			generation: options.generation,
			target,
			cwd,
			createdAt: new Date().toISOString(),
		});
	};

	const forgetOwned = (handle: string): void => {
		ownedTargets.delete(handle);
		ownedMeta.delete(handle);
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

				const reply = await callLane({
					paneId: options.paneId,
					capability: options.capability,
					generation: options.generation,
					requestId: wireRequestId,
					policy: decision.policy,
					op: "open",
					destination: destHostId,
					cwd: payload.cwd,
					ticket: payload.ticket,
				});
				if (!reply.ok) return response(requestId, "failed", reply.error);
				if (reply.outcome !== "opened") {
					return response(requestId, reply.outcome === "denied" ? "denied" : "failed", reply.value || "open refused");
				}
				if (invalidatedReason !== null || signal.aborted) {
					return response(requestId, "failed", invalidatedReason ?? "lane request invalidated");
				}
				recordOwned(reply.value, decision.destination, payload.cwd);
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
					ticket: payload.ticket,
				});
				if (!reply.ok) return response(requestId, "failed", reply.error);
				if (reply.outcome !== "opened") {
					return response(requestId, reply.outcome === "denied" ? "denied" : "failed", reply.value || "split refused");
				}
				if (invalidatedReason !== null || signal.aborted) {
					return response(requestId, "failed", invalidatedReason ?? "lane request invalidated");
				}
				recordOwned(reply.value, decision.destination, payload.cwd);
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

			case "send": {
				const targetMeta = isValidRemoteLaneHandle(payload.handle) ? ownedMeta.get(payload.handle) : undefined;
				if (targetMeta === undefined || targetMeta.generation !== options.generation) {
					return response(requestId, "denied", "send target is not owned by this live generation");
				}
				if (payload.text.length === 0 || payload.text.length > REMOTE_LANE_MAX_SEND_CHARS || payload.text.includes("\0")) {
					return response(requestId, "denied", "send text is invalid or exceeds the allowed limit");
				}
				let admissionTargetPeer: VerifiedRemoteTabPeer | undefined;
				if (targetMeta.target.kind === "remote" && targetMeta.target.fleetId !== freshOrigin.fleetId) {
					const verifiedTarget = await verifyDestinationPeer(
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

				// Recheck ownership, generation, local mode, peer identity, and policy at delivery.
				if (invalidatedReason !== null || signal.aborted) {
					return response(requestId, "denied", invalidatedReason ?? "lane invalidated before delivery");
				}
				const liveMeta = ownedMeta.get(targetMeta.handle);
				if (liveMeta === undefined || liveMeta.generation !== options.generation) {
					return response(requestId, "denied", "send target ownership changed before delivery");
				}
				const deliveryAuth = options.readLocalAuth();
				if (localAuthKey(deliveryAuth) !== localAuthKey(localAuth)) {
					lastAuthKey = localAuthKey(deliveryAuth);
					cancelPending("local authorization mode changed before delivery");
					return response(requestId, "denied", "local authorization mode changed before delivery");
				}
				const deliveryEndpoints = options.readUserFleetEndpoints();
				const deliveryOrigin = await verifyOrigin(deliveryEndpoints, signal);
				if (typeof deliveryOrigin === "string") return response(requestId, "denied", deliveryOrigin);

				let deliveryTargetPeer: VerifiedRemoteTabPeer | undefined;
				let deliveryDestination: "local" | VerifiedRemoteTabPeer;
				if (liveMeta.target.kind === "local") {
					deliveryDestination = "local";
				} else if (liveMeta.target.fleetId === deliveryOrigin.fleetId && liveMeta.target.peer === deliveryOrigin.peer) {
					deliveryDestination = deliveryOrigin;
				} else {
					const verifiedDest = await verifyDestinationPeer(
						liveMeta.target.fleetId,
						deliveryEndpoints,
						signal,
						liveMeta.target,
					);
					if (typeof verifiedDest === "string") return response(requestId, "denied", verifiedDest);
					deliveryTargetPeer = verifiedDest;
					deliveryDestination = verifiedDest;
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

				const delivered = await deliverSend({
					handle: liveMeta,
					origin: deliveryOrigin,
					destination: deliveryDestination,
					text: payload.text,
					signal,
				});
				return delivered.ok ? response(requestId, "allowed", "") : response(requestId, "denied", delivered.reason);
			}
		}
	};

	return {
		generation: options.generation,
		get invalidated() {
			return invalidatedReason !== null;
		},
		ownedHandles() {
			return [...ownedMeta.values()];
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
