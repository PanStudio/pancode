// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Cross-host addressing, restricted routed reachability, verified peer leases, and owner-side
 * control request handling (`list`, `open`, `watch`) for registered fleet hosts.
 */
import { hostname } from "node:os";
import { listLiveSessions, ownerOnThisHost } from "../../lib/heartbeat/heartbeat.js";
import {
	type ControlReply,
	type ControlRequest,
	computeChildListProof,
	computeOpenProof,
	computePeerListProof,
	computeWatchProof,
	verifyProofHex,
} from "../../lib/mailbox/control.js";
import { isSessionAddress, isWorkerAddress, type SessionAddress } from "../../lib/mailbox/envelope.js";
import { isValidHostId, registeredEndpoint, sameHostPin } from "../../lib/mailbox/registered.js";
import { type MailRoute, RETURN_ROUTE_HOST_ID, returnRouteHash } from "../../lib/mailbox/store.js";
import type { RemoteSessionCard, SessionView, TaskView, WatchSessionState } from "../../lib/mailbox/watch.js";
import type { HeldTask, MailState } from "./mail-lines.js";
import type { CreationTree } from "./mail-reach.js";
import { readActiveToolSidecar } from "./mail-tool-activity.js";
import { crossHostWorkspaceKeyOf } from "./workspace.js";

/** Peer authorization lease duration; renewed via fresh mutual challenge-response HMAC. */
export const PEER_LEASE_MS = 60_000;

/** Active in-memory proof that a remote session passed mutual challenge-response peer authentication. */
export interface VerifiedPeerLease {
	readonly workspaceKey: string;
	readonly expiresAt: number;
}

export type ParsedQualifiedTarget =
	| { kind: "qualified"; address: SessionAddress; hostId: string }
	| { kind: "local"; raw: string }
	| { kind: "error"; reason: string };

/**
 * Parse `session:<full-id>@<hostId>` strictly before any local name/prefix fallback.
 * Rejects malformed qualifiers, multiple `@`, `@local`, self, and qualified worker addresses.
 */
export function parseQualifiedTarget(raw: string, selfAddress?: SessionAddress): ParsedQualifiedTarget {
	const trimmed = raw.trim();
	if (!trimmed.includes("@")) return { kind: "local", raw: trimmed };
	const parts = trimmed.split("@");
	if (parts.length !== 2) {
		return {
			kind: "error",
			reason: `malformed cross-host address ${JSON.stringify(raw)}; expected session:<id>@<hostId>`,
		};
	}
	const [addrPart = "", hostId = ""] = parts;
	if (isWorkerAddress(addrPart)) {
		return {
			kind: "error",
			reason: `worker addresses cannot carry @host qualifiers (${JSON.stringify(raw)}); reach workers directly through their dispatcher`,
		};
	}
	if (!isSessionAddress(addrPart)) {
		return {
			kind: "error",
			reason: `cross-host target ${JSON.stringify(raw)} must use a full session:<id>@<hostId> address`,
		};
	}
	if (hostId.toLowerCase() === "local") {
		return {
			kind: "error",
			reason: 'host "local" is reserved for this machine; address local sessions as session:<id> without @local',
		};
	}
	if (!isValidHostId(hostId)) {
		return { kind: "error", reason: `invalid fleet host id ${JSON.stringify(hostId)} in ${JSON.stringify(raw)}` };
	}
	if (selfAddress !== undefined && addrPart === selfAddress) {
		return { kind: "error", reason: "a session does not address itself across a relay" };
	}
	return { kind: "qualified", address: addrPart, hostId };
}

/** Parse `@<hostId>` for remote discovery (`agents list to="@gpu"`). */
export function parseHostSelector(raw: string): { ok: true; hostId: string } | { ok: false; reason: string } {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("@")) {
		return { ok: false, reason: `remote host selector must be "@<hostId>", got ${JSON.stringify(raw)}` };
	}
	const hostId = trimmed.slice(1);
	if (hostId.length === 0 || hostId.includes("@")) {
		return { ok: false, reason: `malformed host selector ${JSON.stringify(raw)}; expected "@<hostId>"` };
	}
	if (hostId.toLowerCase() === "local") {
		return { ok: false, reason: 'host "local" is reserved for this machine; call list without `to` for local sessions' };
	}
	if (!isValidHostId(hostId)) {
		return { ok: false, reason: `invalid fleet host id ${JSON.stringify(hostId)}` };
	}
	const reg = registeredEndpoint(hostId);
	if (!reg.ok) return { ok: false, reason: reg.reason };
	return { ok: true, hostId };
}

/** Format a session address with `@hostId` for UI/tool display when `hostId` is present. */
export function displayAddress(address: SessionAddress, hostId?: string): string {
	return hostId !== undefined && hostId !== RETURN_ROUTE_HOST_ID ? `${address}@${hostId}` : address;
}

/** Convert one held task into the full read-only `TaskView` DTO. */
function heldTaskToWatchView(task: HeldTask, me: SessionAddress): TaskView {
	return {
		taskId: task.taskId,
		title: task.def.title,
		state: task.state,
		assigner: task.assigner,
		assignee: me,
		note: task.note ?? task.def.note,
		assignmentNote: task.def.note,
		...(task.def.acceptance !== undefined ? { acceptance: task.def.acceptance } : {}),
		...(task.def.role !== undefined ? { role: task.def.role } : {}),
		dependsOn: [...task.def.dependsOn],
		...(task.deadline !== undefined ? { deadlineAt: new Date(task.deadline).toISOString() } : {}),
		updatedAt: task.updatedAt,
	};
}

/**
 * Build a strictly restricted `CreationTree` for a routed pair.
 * Never reads heartbeat `createdBy` or heartbeat `cwd`; relies exclusively on this session's own ledger
 * (pin + token matched creator/children) and a freshly verified cross-host peer lease.
 */
export function createRoutedCreationTree(input: {
	me: SessionAddress;
	other: SessionAddress;
	state: MailState;
	route: MailRoute;
	myCwd: string | undefined;
	peerLease: VerifiedPeerLease | undefined;
}): CreationTree {
	const { me, other, state, route, myCwd, peerLease } = input;
	const routePin = route.side === "lead" ? { hostId: route.hostId, endpointHash: route.endpointHash } : null;

	const verifiedCreator = (): SessionAddress | null => {
		if (route.kind !== "launch") return null;
		if (state.creator !== other || state.creatorToken === null || state.creatorVia === null) return null;
		if (
			routePin !== null &&
			state.creatorVia.hostId !== RETURN_ROUTE_HOST_ID &&
			!sameHostPin(state.creatorVia, routePin)
		) {
			return null;
		}
		return other;
	};

	const isVerifiedChild = (): boolean => {
		if (route.kind !== "launch") return false;
		if (!state.children.has(other)) return false;
		if (routePin !== null) {
			const childPin = state.childVia.get(other);
			if (childPin === undefined || !sameHostPin(childPin, routePin)) return false;
		}
		return true;
	};

	const isVerifiedPeer = (): boolean => {
		if (route.kind !== "peer") return false;
		// Never downgrade a known direct creator/child id to peer.
		if (state.creator === other || state.children.has(other)) return false;
		if (peerLease === undefined || peerLease.expiresAt <= Date.now()) return false;
		const freshKey = crossHostWorkspaceKeyOf(myCwd);
		return freshKey !== null && freshKey === peerLease.workspaceKey;
	};

	const creator = verifiedCreator();
	const childMatch = isVerifiedChild();
	const peerMatch = isVerifiedPeer();

	return {
		self: me,
		creator,
		creatorOf(address) {
			if (address === me) return creator;
			if (address === other && childMatch) return me;
			return null;
		},
		sameWorkspace(address) {
			return address === other && peerMatch;
		},
	};
}

/** Look up this session's own live heartbeat (verified to belong to this process on this host). */
function ownLiveHeartbeat(sessionId: string) {
	const host = hostname();
	return (
		listLiveSessions().sessions.find(
			(view) =>
				!view.stale &&
				view.record.id === sessionId &&
				view.record.host === host &&
				view.record.pid === process.pid &&
				ownerOnThisHost(view) === "alive",
		) ?? null
	);
}

/**
 * Resolve this session's trusted working directory for cross-host peer verification:
 * `options.cwd` if supplied, else this session's own live process-matched heartbeat cwd.
 */
export function resolveSessionCwd(sessionId: string, explicitCwd?: string): string | undefined {
	if (explicitCwd !== undefined && explicitCwd.trim().length > 0) return explicitCwd;
	return ownLiveHeartbeat(sessionId)?.record.cwd;
}

/**
 * Serve one owner-fenced control request (`list`, `open`, `watch`) inside this session's `mailHost` serial queue.
 * Enforces mutual challenge-response HMAC verification and direct-creator-only task visibility before serialization.
 */
export function serveControlRequest(
	req: ControlRequest,
	ctx: {
		me: SessionAddress;
		sessionId: string;
		mailRoot: string;
		state: MailState;
		explicitCwd: string | undefined;
		peerLeases: Map<SessionAddress, VerifiedPeerLease>;
	},
): ControlReply {
	const { me, sessionId, mailRoot, state, explicitCwd, peerLeases } = ctx;
	const base = { v: 1 as const, id: req.id, ownerToken: req.ownerToken };
	const selfCwd = resolveSessionCwd(sessionId, explicitCwd);
	const beat = ownLiveHeartbeat(sessionId);
	const activeTool = beat !== null ? readActiveToolSidecar(sessionId, beat.record, mailRoot) : null;
	const rawState = beat?.record.activity?.state ?? "idle";
	const sessionState: WatchSessionState = activeTool !== null && rawState === "idle" ? "working" : rawState;
	const surface = beat?.record.surface;
	const name = beat?.record.name;

	switch (req.op) {
		case "list": {
			let relation: RemoteSessionCard["relation"] | null = null;
			if (
				state.creator === req.lead &&
				state.creatorToken !== null &&
				verifyProofHex(
					computeChildListProof(state.creatorToken, req.leadNonce, req.challenge, req.lead, me),
					req.launchProof,
				)
			) {
				relation = "child";
			} else if (state.creator !== req.lead && !state.children.has(req.lead) && req.peerProof !== undefined) {
				const workspaceKey = crossHostWorkspaceKeyOf(selfCwd);
				if (
					workspaceKey !== null &&
					verifyProofHex(computePeerListProof(workspaceKey, req.leadNonce, req.challenge, req.lead), req.peerProof)
				) {
					relation = "peer";
				}
			}
			if (relation === null) return { ...base, op: "list", ok: false };
			return {
				...base,
				op: "list",
				ok: true,
				card: {
					address: me,
					...(name !== undefined ? { name: name.slice(0, 200) } : {}),
					state: sessionState,
					...(surface !== undefined ? { surface } : {}),
					relation,
				},
			};
		}

		case "open": {
			if (req.openKind === "launch") {
				// Direct launch pair: requires recorded creator + 128-bit launch token HMAC match.
				if (state.creator === req.lead && state.creatorToken !== null) {
					const expected = computeOpenProof(
						state.creatorToken,
						"launch",
						"lead->host",
						req.leadNonce,
						req.challenge,
						req.lead,
						me,
					);
					if (verifyProofHex(expected, req.launchProof)) {
						const proof = computeOpenProof(
							state.creatorToken,
							"launch",
							"host->lead",
							req.leadNonce,
							req.challenge,
							req.lead,
							me,
						);
						return {
							...base,
							op: "open",
							ok: true,
							kind: "launch",
							proof,
							returnHash: returnRouteHash(req.lead, me, "launch", state.creatorToken),
						};
					}
				}
				// Also support a child on A opening back to its creator on B if the child initiated outbound.
				const childToken = state.children.get(req.lead);
				if (childToken !== undefined) {
					const expected = computeOpenProof(childToken, "launch", "lead->host", req.leadNonce, req.challenge, req.lead, me);
					if (verifyProofHex(expected, req.launchProof)) {
						const proof = computeOpenProof(childToken, "launch", "host->lead", req.leadNonce, req.challenge, req.lead, me);
						return {
							...base,
							op: "open",
							ok: true,
							kind: "launch",
							proof,
							returnHash: returnRouteHash(req.lead, me, "launch", childToken),
						};
					}
				}
				return { ...base, op: "open", ok: false, code: "unavailable" };
			}

			if (req.openKind === "peer") {
				// Never downgrade a direct creator/child id to peer.
				if (state.creator === req.lead || state.children.has(req.lead)) {
					return { ...base, op: "open", ok: false, code: "unavailable" };
				}
				const workspaceKey = crossHostWorkspaceKeyOf(selfCwd);
				if (workspaceKey === null) return { ...base, op: "open", ok: false, code: "unavailable" };
				const expected = computeOpenProof(workspaceKey, "peer", "lead->host", req.leadNonce, req.challenge, req.lead, me);
				if (!verifyProofHex(expected, req.peerProof)) {
					return { ...base, op: "open", ok: false, code: "unavailable" };
				}
				peerLeases.set(req.lead, { workspaceKey, expiresAt: Date.now() + PEER_LEASE_MS });
				const proof = computeOpenProof(workspaceKey, "peer", "host->lead", req.leadNonce, req.challenge, req.lead, me);
				return {
					...base,
					op: "open",
					ok: true,
					kind: "peer",
					proof,
					returnHash: returnRouteHash(req.lead, me, "peer"),
				};
			}

			return { ...base, op: "open", ok: false, code: "unavailable" };
		}

		case "watch": {
			// Strictly direct creator ONLY — verify launch-token HMAC BEFORE serializing any task or active tool!
			if (
				state.creator !== req.lead ||
				state.creatorToken === null ||
				req.watchQ === undefined ||
				!verifyProofHex(
					computeWatchProof(state.creatorToken, req.leadNonce, req.challenge, req.lead, me, req.watchQ),
					req.launchProof,
				)
			) {
				return { ...base, op: "watch", ok: false, code: "unavailable" };
			}
			const tasks: TaskView[] = [];
			for (const task of state.held.values()) {
				if (task.assigner !== req.lead) continue;
				tasks.push(heldTaskToWatchView(task, me));
			}
			tasks.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.taskId.localeCompare(b.taskId));
			const view: SessionView = {
				address: me,
				...(name !== undefined ? { name: name.slice(0, 200) } : {}),
				state: sessionState,
				...(surface !== undefined ? { surface } : {}),
				...(activeTool !== null ? { activeTool } : {}),
				tasks: tasks.slice(0, 256),
			};
			return { ...base, op: "watch", ok: true, view };
		}
	}
}

/** Verify a received remote `SessionView` on the lead side before displaying it. */
export function verifyWatchedSessionView(
	view: SessionView,
	expectedLead: SessionAddress,
	expectedChild: SessionAddress,
): boolean {
	if (view.address !== expectedChild) return false;
	for (const task of view.tasks) {
		if (task.assigner !== expectedLead || task.assignee !== expectedChild) return false;
	}
	return true;
}

/** Check whether `sessionId` currently has a live local mailbox or heartbeat (collision guard). */
export function hasLocalLiveSession(sessionId: string): boolean {
	return listLiveSessions().sessions.some(
		(view) => !view.stale && ownerOnThisHost(view) === "alive" && view.record.id === sessionId,
	);
}
