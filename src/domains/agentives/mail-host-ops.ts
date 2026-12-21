// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Comms operations (`list`, `send`, `assign`, `reply`, `withdraw`, `report`, `tasks`, `operatorSend`,
 * `listRemote`, `watchRemote`, `registeredHosts`) and durable send/routing pipeline for one session's mail host.
 */
import { randomUUID } from "node:crypto";
import type { TeamRouting } from "../../core/session-routing.js";
import { type LiveSessionView, ownerOnThisHost } from "../../lib/heartbeat/heartbeat.js";
import {
	addressedSession,
	type Envelope,
	type EnvelopeDraft,
	isSessionAddress,
	type LaunchRecord,
	parseEnvelope,
	type SessionAddress,
	sessionAddress,
	TASK_RECEIPT_STATES,
	TASK_TERMINAL_STATES,
} from "../../lib/mailbox/envelope.js";
import { type HostPin, listRegisteredHostIds, registeredEndpoint, sameHostPin } from "../../lib/mailbox/registered.js";
import {
	awaitReceipt,
	enqueueRoutedEnvelope,
	type MailRoute,
	mailRoute,
	mailRoutes,
	postLocalEnvelope,
	RETURN_ROUTE_HOST_ID,
} from "../../lib/mailbox/store.js";
import type { AgentLedger } from "./ledger.js";
import type { MailHost } from "./mail-host.js";
import type { AssignedTask, HeldTask, MailRecord, MailState } from "./mail-lines.js";
import type {
	AgentCommsOps,
	AgentListing,
	AgentRelation,
	AssignInput,
	MailSendResult,
	MailTaskState,
	MailTaskView,
	MailWithdrawResult,
	RemoteListResult,
	RemoteWatchResult,
} from "./mail-ops.js";
import { type CreationTree, kinOf, type ReachOp, reachRefusal } from "./mail-reach.js";
import {
	discoverRemoteSessions,
	ensureHostRelay,
	nudgeHostRelay,
	openRemotePair,
	watchRemoteSession,
} from "./mail-relay.js";
import {
	createRoutedCreationTree,
	displayAddress,
	hasLocalLiveSession,
	parseQualifiedTarget,
	resolveSessionCwd,
	type VerifiedPeerLease,
	verifyWatchedSessionView,
} from "./mail-remote.js";
import { readActiveToolSidecar } from "./mail-tool-activity.js";
import { crossHostWorkspaceKeyOf } from "./workspace.js";

/** How long a send waits for the receiver's admission before it reports the envelope as pending. */
const RECEIPT_WAIT_MS = 3000;

/** Resolved transport target for an outbound envelope; local and remote paths never fall through to each other. */
export type ResolvedTarget =
	| { kind: "local"; address: SessionAddress }
	| { kind: "remote-lead"; address: SessionAddress; hostId: string; pin: HostPin }
	| { kind: "remote-return"; address: SessionAddress; pin: HostPin }
	| { kind: "refused"; to: string; hostId?: string; reason: string };

export interface PostOptions {
	opHint?: ReachOp;
	preserveEnvelope?: { id: string; createdAt: string };
}

export type MailOpsPost = (
	target: ResolvedTarget,
	draftOrBuild: EnvelopeDraft | (() => Promise<EnvelopeDraft | MailSendResult> | EnvelopeDraft | MailSendResult),
	postOptions?: PostOptions,
) => Promise<MailSendResult>;

export interface MailOpsCore {
	takeTeamRoutes(team: TeamRouting): string | null;
	me: SessionAddress;
	sessionId: string;
	mailRoot: string;
	explicitCwd: string | undefined;
	state: MailState;
	peerLeases: Map<SessionAddress, VerifiedPeerLease>;
	isClosed(): boolean;
	allLive(): LiveSessionView[];
	live(): LiveSessionView[];
	treeOf(children?: ReadonlySet<SessionAddress>, views?: readonly LiveSessionView[]): CreationTree;
	sendRefusal(tree: CreationTree, to: SessionAddress, op: ReachOp): string | null;
	peekClaimedLaunches(): Array<{
		token: string;
		child: SessionAddress;
		first: NonNullable<LaunchRecord["first"]> | null;
		via?: HostPin;
	}>;
	serial<T>(work: () => Promise<T> | T): Promise<T>;
	record(rec: MailRecord): Promise<void>;
	writer(): Promise<AgentLedger>;
	resolveLaunches(): Promise<void>;
	move(task: HeldTask, next: MailTaskState, note?: string): Promise<{ sent: Promise<MailSendResult> } | null>;
	openGates(): Promise<void>;
	forwardSettledDeps(to: SessionAddress, dependsOn: readonly string[], via?: HostPin): void;
	recordAccepted(envelopeId: string): Promise<void>;
	recordForegroundRefusal(envelopeId: string, reason: string): Promise<void>;
	watchReceipt(receiverId: string, envelopeId: string, hostId?: string): void;
}

/** What an envelope does to its receiver; a `task.status` from the task's own assigner is that assigner's notice. */
export function reachOp(kind: Envelope["kind"], body: Envelope["body"], sender: SessionAddress): ReachOp {
	if (kind === "message" || kind === "reply") return kind;
	if (kind === "withdraw") return "message";
	if (kind === "task.assign" || kind === "routes") return "assign";
	return (body as Extract<Envelope, { kind: "task.status" }>["body"]).assigner === sender ? "assign" : "receipt";
}

function relationOf(tree: CreationTree, address: SessionAddress): AgentRelation {
	const kin = kinOf(tree, address);
	if (kin === "peer") return "team";
	return kin === "unrelated" ? "foreign" : kin;
}

function assignedState(task: AssignedTask): MailTaskState {
	return task.state === "sent" ? "waiting" : task.state === "refused" ? "failed" : task.state;
}

function heldView(task: HeldTask, me: SessionAddress): MailTaskView {
	return {
		assigner: task.assigner,
		assignee: me,
		taskId: task.taskId,
		title: task.def.title,
		state: task.state,
		dependsOn: [...task.def.dependsOn],
		...(task.deadline !== undefined ? { deadlineAt: new Date(task.deadline).toISOString() } : {}),
		note: task.note ?? task.def.note,
		assignmentNote: task.def.note,
		...(task.def.acceptance !== undefined ? { acceptance: task.def.acceptance } : {}),
		...(task.def.role !== undefined ? { role: task.def.role } : {}),
		updatedAt: task.updatedAt,
	};
}

function effectiveAssignedDeadline(def: AssignedTask["def"], sentAt: string | undefined): string | undefined {
	if (def.deadlineAt !== undefined) return def.deadlineAt;
	if (def.timeoutMs !== undefined && sentAt !== undefined) {
		const parsed = Date.parse(sentAt);
		if (Number.isFinite(parsed)) return new Date(parsed + def.timeoutMs).toISOString();
	}
	return undefined;
}

function resolveBareAddress(core: MailOpsCore, to: string): SessionAddress | string {
	const wanted = to.trim();
	if (wanted === "creator" || wanted === "parent") return core.state.creator ?? "this session has no creator";
	if (isSessionAddress(wanted)) return wanted;
	const candidates = new Map<SessionAddress, string | undefined>();
	for (const view of core.live()) candidates.set(sessionAddress(view.record.id), view.record.name);
	for (const known of [...(core.state.creator === null ? [] : [core.state.creator]), ...core.state.children.keys()]) {
		if (!candidates.has(known)) candidates.set(known, undefined);
	}
	const lower = wanted.toLowerCase();
	const byName = [...candidates].filter(([, name]) => name !== undefined && name.toLowerCase() === lower);
	if (byName.length === 1) return byName[0]?.[0] as SessionAddress;
	const byId =
		wanted.length >= 4 ? [...candidates.keys()].filter((address) => addressedSession(address).startsWith(wanted)) : [];
	if (byId.length === 1) return byId[0] as SessionAddress;
	if (byName.length + byId.length > 1) return `${to} names more than one session; use its session:<id> address`;
	return `no session on this machine matches ${to}; the agents list action shows who is reachable`;
}

/** Resolve a target from an explicit or bare address; local and remote bindings never fall back to each other. */
function resolveSendTarget(core: MailOpsCore, rawTo: string, isOperator: boolean): ResolvedTarget {
	const { me, sessionId, mailRoot, state } = core;
	const parsed = parseQualifiedTarget(rawTo, me);
	if (parsed.kind === "error") return { kind: "refused", to: rawTo, reason: parsed.reason };

	if (parsed.kind === "qualified") {
		if (isOperator) {
			return {
				kind: "refused",
				to: rawTo,
				hostId: parsed.hostId,
				reason: "a relay carries agent mail only, never operator mail",
			};
		}
		const reg = registeredEndpoint(parsed.hostId);
		if (!reg.ok) return { kind: "refused", to: rawTo, hostId: parsed.hostId, reason: reg.reason };

		const targetId = addressedSession(parsed.address);
		if (hasLocalLiveSession(targetId)) {
			return {
				kind: "refused",
				to: rawTo,
				hostId: parsed.hostId,
				reason: `session ${parsed.address} collides with a live local session on this machine`,
			};
		}
		if (
			(state.children.has(parsed.address) && !state.childVia.has(parsed.address)) ||
			(state.creator === parsed.address && state.creatorVia === null)
		) {
			return {
				kind: "refused",
				to: rawTo,
				hostId: parsed.hostId,
				reason: `session ${parsed.address} is already bound as a local session in this ledger`,
			};
		}
		const childPin = state.childVia.get(parsed.address);
		if (childPin !== undefined && !sameHostPin(childPin, reg.value.pin)) {
			return {
				kind: "refused",
				to: rawTo,
				hostId: parsed.hostId,
				reason: `session ${parsed.address} is bound to fleet host "${childPin.hostId}", not the current "${parsed.hostId}" registration`,
			};
		}
		if (
			state.creator === parsed.address &&
			state.creatorVia !== null &&
			state.creatorVia.hostId !== RETURN_ROUTE_HOST_ID &&
			!sameHostPin(state.creatorVia, reg.value.pin)
		) {
			return {
				kind: "refused",
				to: rawTo,
				hostId: parsed.hostId,
				reason: `creator ${parsed.address} is bound to fleet host "${state.creatorVia.hostId}", not "${parsed.hostId}"`,
			};
		}
		const existingRoute = mailRoute(targetId, sessionId, mailRoot, "lead");
		if (existingRoute !== null && existingRoute.hostId !== reg.value.pin.hostId) {
			return {
				kind: "refused",
				to: rawTo,
				hostId: parsed.hostId,
				reason: `session ${parsed.address} already has an active route via fleet host "${existingRoute.hostId}"`,
			};
		}
		return { kind: "remote-lead", address: parsed.address, hostId: parsed.hostId, pin: reg.value.pin };
	}

	const bare = resolveBareAddress(core, parsed.raw);
	if (!isSessionAddress(bare)) return { kind: "refused", to: rawTo, reason: bare };

	const childPin = state.childVia.get(bare);
	if (childPin !== undefined) {
		if (isOperator) {
			return {
				kind: "refused",
				to: bare,
				hostId: childPin.hostId,
				reason: "a relay carries agent mail only, never operator mail",
			};
		}
		return resolveProvenanceTarget(bare, childPin);
	}

	if (state.creator === bare && state.creatorVia !== null) {
		if (isOperator) {
			return {
				kind: "refused",
				to: bare,
				...(state.creatorVia.hostId !== RETURN_ROUTE_HOST_ID ? { hostId: state.creatorVia.hostId } : {}),
				reason: "a relay carries agent mail only, never operator mail",
			};
		}
		return resolveProvenanceTarget(bare, state.creatorVia);
	}

	const barePeerId = addressedSession(bare);
	const existingRoute =
		mailRoute(barePeerId, sessionId, mailRoot, "lead") ?? mailRoute(barePeerId, sessionId, mailRoot, "return");
	if (existingRoute !== null) {
		if (hasLocalLiveSession(barePeerId)) {
			return {
				kind: "refused",
				to: bare,
				reason: `session ${bare} collides between a local session and a remote route`,
			};
		}
		if (isOperator) {
			return {
				kind: "refused",
				to: bare,
				...(existingRoute.side === "lead" ? { hostId: existingRoute.hostId } : {}),
				reason: "a relay carries agent mail only, never operator mail",
			};
		}
		return resolveProvenanceTarget(bare, {
			hostId: existingRoute.hostId,
			endpointHash: existingRoute.endpointHash,
		});
	}

	return { kind: "local", address: bare };
}

/** Follow persisted provenance (`via` pin or local); never falls through between local and remote. */
export function resolveProvenanceTarget(address: SessionAddress, via: HostPin | undefined): ResolvedTarget {
	if (via === undefined) return { kind: "local", address };
	if (via.hostId === RETURN_ROUTE_HOST_ID) return { kind: "remote-return", address, pin: via };
	const reg = registeredEndpoint(via.hostId);
	if (!reg.ok) return { kind: "refused", to: address, hostId: via.hostId, reason: reg.reason };
	if (!sameHostPin(reg.value.pin, via)) {
		return {
			kind: "refused",
			to: address,
			hostId: via.hostId,
			reason: `fleet host "${via.hostId}" registration changed; refusing mail to ${address}`,
		};
	}
	return { kind: "remote-lead", address, hostId: via.hostId, pin: via };
}

/** Ensure a lead-side cross-host pair is mutually authenticated and routed BEFORE entering `serial`. */
async function ensureLeadRouteReady(
	core: MailOpsCore,
	target: Extract<ResolvedTarget, { kind: "remote-lead" }>,
	op: ReachOp | undefined,
): Promise<{ ok: true } | { ok: false; reason: string }> {
	const { me, sessionId, mailRoot, state, peerLeases, explicitCwd } = core;
	const { address: to, hostId, pin } = target;
	let pairKind: "launch" | "peer";
	let secret: string;

	if (state.children.has(to)) {
		const childPin = state.childVia.get(to);
		if (childPin === undefined || !sameHostPin(childPin, pin)) {
			return { ok: false, reason: `session ${to} is not pinned to fleet host "${hostId}"` };
		}
		pairKind = "launch";
		secret = state.children.get(to) as string;
	} else if (state.creator === to) {
		if (
			state.creatorToken === null ||
			state.creatorVia === null ||
			(state.creatorVia.hostId !== RETURN_ROUTE_HOST_ID && !sameHostPin(state.creatorVia, pin))
		) {
			return { ok: false, reason: `session ${to} is not pinned to fleet host "${hostId}"` };
		}
		pairKind = "launch";
		secret = state.creatorToken;
	} else {
		pairKind = "peer";
		if (op !== undefined) {
			const refusal = reachRefusal(me, to, "peer", op, null, state.creator);
			if (refusal !== null) return { ok: false, reason: refusal };
		}
		const workspaceKey = crossHostWorkspaceKeyOf(resolveSessionCwd(sessionId, explicitCwd));
		if (workspaceKey === null) {
			return {
				ok: false,
				reason:
					"this session's workspace is not a trusted non-shallow Git repository with a single network origin; cross-host peer mail requires matching repositories",
			};
		}
		secret = workspaceKey;
	}

	const existing = mailRoute(addressedSession(to), sessionId, mailRoot, "lead");
	const routeMatches =
		existing !== null &&
		existing.side === "lead" &&
		existing.kind === pairKind &&
		existing.hostId === pin.hostId &&
		existing.endpointHash === pin.endpointHash;

	if (pairKind === "launch" && routeMatches) {
		const ensured = ensureHostRelay(sessionId, hostId, mailRoot);
		return ensured.ok ? { ok: true } : { ok: false, reason: ensured.reason };
	}

	if (pairKind === "peer" && routeMatches) {
		const lease = peerLeases.get(to);
		if (lease !== undefined && lease.expiresAt > Date.now() && lease.workspaceKey === secret) {
			const ensured = ensureHostRelay(sessionId, hostId, mailRoot);
			return ensured.ok ? { ok: true } : { ok: false, reason: ensured.reason };
		}
	}

	try {
		await openRemotePair(sessionId, hostId, to, pairKind, secret, mailRoot);
		return { ok: true };
	} catch (err) {
		return { ok: false, reason: err instanceof Error ? err.message : String(err) };
	}
}

async function postMail(
	core: MailOpsCore,
	target: ResolvedTarget,
	draftOrBuild: EnvelopeDraft | (() => Promise<EnvelopeDraft | MailSendResult> | EnvelopeDraft | MailSendResult),
	postOptions?: PostOptions,
): Promise<MailSendResult> {
	const { me, sessionId, mailRoot, state, peerLeases, explicitCwd } = core;
	if (target.kind === "refused") {
		return {
			status: "refused",
			id: null,
			to: target.to,
			...(target.hostId !== undefined ? { hostId: target.hostId } : {}),
			reason: target.reason,
		};
	}

	if (target.kind === "remote-lead") {
		const op =
			postOptions?.opHint ??
			(typeof draftOrBuild === "function" ? undefined : reachOp(draftOrBuild.kind, draftOrBuild.body, me));
		const ready = await ensureLeadRouteReady(core, target, op);
		if (!ready.ok) {
			return { status: "refused", id: null, to: target.address, hostId: target.hostId, reason: ready.reason };
		}
	}

	const staged = await core.serial(
		async (): Promise<
			{ envelope: Envelope; problem: string | null; hostId?: string; routed: boolean } | MailSendResult
		> => {
			const draft = typeof draftOrBuild === "function" ? await draftOrBuild() : draftOrBuild;
			if ("status" in draft) return draft;
			const to = draft.to;
			const hostId = target.kind === "remote-lead" ? target.hostId : undefined;
			if (to === me) {
				return {
					status: "refused",
					id: null,
					to,
					...(hostId !== undefined ? { hostId } : {}),
					reason: "a session does not send mail to itself",
				};
			}

			if (target.kind === "local") {
				if (!(draft.kind === "message" && draft.operator === true)) {
					const unreachable = core.sendRefusal(core.treeOf(), to, reachOp(draft.kind, draft.body, me));
					if (unreachable !== null) return { status: "refused", id: null, to, reason: unreachable };
				}
				const envelope = {
					...draft,
					v: 1,
					id: postOptions?.preserveEnvelope?.id ?? randomUUID(),
					from: me,
					createdAt: postOptions?.preserveEnvelope?.createdAt ?? new Date().toISOString(),
				};
				const parsed = parseEnvelope(envelope);
				if (!parsed.ok) return { status: "refused", id: null, to, reason: parsed.reason };
				await core.record({ kind: "out", env: parsed.value });
				await (await core.writer()).flush();
				const why = postLocalEnvelope(parsed.value, mailRoot);
				if (why !== null) {
					await core.record({ kind: "refused", id: parsed.value.id, reason: why.slice(0, 400) });
					await (await core.writer()).flush();
				}
				return { envelope: parsed.value, problem: why, routed: false };
			}

			// Remote routed send (lead or return): never operator mail, never falls back to local mailbox.
			if (draft.operator === true) {
				return {
					status: "refused",
					id: null,
					to,
					...(hostId !== undefined ? { hostId } : {}),
					reason: "a relay carries agent mail only, never operator mail",
				};
			}
			if (target.kind === "remote-lead") {
				const reg = registeredEndpoint(target.hostId);
				if (!reg.ok) return { status: "refused", id: null, to, hostId: target.hostId, reason: reg.reason };
				if (!sameHostPin(reg.value.pin, target.pin)) {
					return {
						status: "refused",
						id: null,
						to,
						hostId: target.hostId,
						reason: `fleet host "${target.hostId}" registration changed; refusing mail to ${to}`,
					};
				}
			}

			const expectedSide = target.kind === "remote-lead" ? "lead" : "return";
			const route = mailRoute(addressedSession(to), sessionId, mailRoot, expectedSide);
			if (
				route === null ||
				route.side !== expectedSide ||
				route.hostId !== target.pin.hostId ||
				route.endpointHash !== target.pin.endpointHash
			) {
				return {
					status: "refused",
					id: null,
					to,
					...(hostId !== undefined ? { hostId } : {}),
					reason: `no active mail route to ${displayAddress(to, hostId)}`,
				};
			}

			const routedTree = createRoutedCreationTree({
				me,
				other: to,
				state,
				route,
				myCwd: resolveSessionCwd(sessionId, explicitCwd),
				peerLease: peerLeases.get(to),
			});
			const unreachable = reachRefusal(
				me,
				to,
				kinOf(routedTree, to),
				reachOp(draft.kind, draft.body, me),
				routedTree.creatorOf(to),
				state.creator,
			);
			if (unreachable !== null) {
				return {
					status: "refused",
					id: null,
					to,
					...(hostId !== undefined ? { hostId } : {}),
					reason: unreachable,
				};
			}

			const envelope = {
				...draft,
				v: 1,
				id: postOptions?.preserveEnvelope?.id ?? randomUUID(),
				from: me,
				createdAt: postOptions?.preserveEnvelope?.createdAt ?? new Date().toISOString(),
			};
			const parsed = parseEnvelope(envelope);
			if (!parsed.ok) {
				return {
					status: "refused",
					id: null,
					to,
					...(hostId !== undefined ? { hostId } : {}),
					reason: parsed.reason,
				};
			}

			await core.record({ kind: "out", env: parsed.value, via: target.pin });
			await (await core.writer()).flush();
			const why = enqueueRoutedEnvelope(parsed.value, route, mailRoot);
			if (why !== null) {
				await core.record({ kind: "refused", id: parsed.value.id, reason: why.slice(0, 400) });
				await (await core.writer()).flush();
			} else if (target.kind === "remote-lead") {
				nudgeHostRelay(sessionId, target.hostId);
			}
			return {
				envelope: parsed.value,
				problem: why,
				...(hostId !== undefined ? { hostId } : {}),
				routed: true,
			};
		},
	);

	if ("status" in staged) return staged;
	const { envelope, problem, hostId, routed } = staged;
	if (problem !== null) {
		return {
			status: "refused",
			id: envelope.id,
			to: envelope.to,
			...(hostId !== undefined ? { hostId } : {}),
			reason: problem,
		};
	}

	const receipt = await awaitReceipt(addressedSession(envelope.to), envelope.id, RECEIPT_WAIT_MS, mailRoot, sessionId);
	if (receipt === null) {
		core.watchReceipt(addressedSession(envelope.to), envelope.id, hostId);
		return {
			status: "pending",
			id: envelope.id,
			to: envelope.to,
			...(hostId !== undefined ? { hostId } : {}),
			reason: routed
				? "queued for remote host; its host admits or refuses the envelope once delivered"
				: "the receiver has not answered yet; it admits or refuses the envelope when its host next wakes",
		};
	}
	if (receipt.status === "refused") {
		const reason = receipt.reason ?? "refused";
		await core.recordForegroundRefusal(envelope.id, reason);
		return {
			status: "refused",
			id: envelope.id,
			to: envelope.to,
			...(hostId !== undefined ? { hostId } : {}),
			reason,
		};
	}
	if (routed) {
		await core.recordAccepted(envelope.id).catch(() => undefined);
	}
	return {
		status: "accepted",
		id: envelope.id,
		to: envelope.to,
		...(hostId !== undefined ? { hostId } : {}),
		...(receipt.outcome === undefined ? {} : { outcome: receipt.outcome }),
	};
}

/**
 * What a direct child made of the current team table. The child's own live record answers once it took the table; until
 * then only its host's refusal does. A child on a fleet host has no live record here.
 */
function teamRoutesOf(core: MailOpsCore, child: SessionAddress, record: LiveSessionView["record"] | undefined) {
	const rev = core.state.team.own?.rev;
	const remote = core.state.childVia.has(child);
	if (rev === undefined || (record === undefined && !remote)) return undefined;
	const live = record?.teamRoutes;
	if (live?.rev === rev) return live.pinned === undefined ? live.state : `${live.state} (${live.pinned.join(", ")})`;
	const sent = core.state.teamSent.get(child);
	if (sent?.rev !== rev) return "pending";
	if (sent.refusal !== undefined) return `refused: ${sent.refusal}`;
	return remote ? "sent, adoption unknown" : "pending";
}

function buildListings(core: MailOpsCore): AgentListing[] {
	const { me, mailRoot, state } = core;
	const claimed = core.peekClaimedLaunches();
	if (claimed.length > 0) void core.serial(core.resolveLaunches).catch(() => undefined);
	const all = core.allLive();
	const views = all.filter((view) => `session:${view.record.id}` !== me);
	const tree = core.treeOf(new Set(claimed.map((entry) => entry.child)), all);
	const latest = new Map<SessionAddress, AssignedTask>();
	for (const task of state.assigned.values()) {
		const prior = latest.get(task.to);
		if (prior === undefined || prior.updatedAt <= task.updatedAt) latest.set(task.to, task);
	}
	const byAddress = new Map(views.map((view) => [sessionAddress(view.record.id), view]));
	const routesByPeer = new Map<SessionAddress, MailRoute>();
	for (const route of mailRoutes(mailRoot)) {
		if (route.local !== me) continue;
		const existing = routesByPeer.get(route.peer);
		if (existing === undefined || (existing.side === "return" && route.side === "lead")) {
			routesByPeer.set(route.peer, route);
		}
	}

	const listing = (address: SessionAddress): AgentListing => {
		const childPin = state.childVia.get(address);
		const creatorPin = state.creator === address ? state.creatorVia : null;
		const route = routesByPeer.get(address) ?? null;
		const isKnownRemote = childPin !== undefined || creatorPin !== null || route !== null;
		const view = isKnownRemote ? undefined : byAddress.get(address);
		const remoteHostId =
			childPin !== undefined && childPin.hostId !== RETURN_ROUTE_HOST_ID
				? childPin.hostId
				: creatorPin !== null && creatorPin.hostId !== RETURN_ROUTE_HOST_ID
					? creatorPin.hostId
					: route?.side === "lead"
						? route.hostId
						: undefined;

		let relation: AgentRelation;
		let createdBy: SessionAddress | null;
		if (isKnownRemote && view === undefined) {
			if (state.children.has(address) || claimed.some((entry) => entry.child === address)) {
				relation = "child";
				createdBy = me;
			} else if (state.creator === address) {
				relation = "creator";
				createdBy = null;
			} else if (route?.kind === "peer") {
				relation = "team";
				createdBy = null;
			} else {
				relation = relationOf(tree, address);
				createdBy = tree.creatorOf(address);
			}
		} else {
			relation = relationOf(tree, address);
			createdBy = tree.creatorOf(address);
		}

		const task = latest.get(address);
		const orphaned = view !== undefined && createdBy !== null && createdBy !== me && !byAddress.has(createdBy);
		const activeTool =
			!isKnownRemote && relation === "child" && view !== undefined && !view.stale && ownerOnThisHost(view) === "alive"
				? readActiveToolSidecar(addressedSession(address), view.record, mailRoot)
				: null;
		const teamRoutes = relation === "child" ? teamRoutesOf(core, address, view?.record) : undefined;
		const heartbeatState = view?.record.activity?.state;
		const listingState: AgentListing["state"] =
			view === undefined
				? route === null && !isKnownRemote
					? "ended"
					: route === null && childPin === undefined && creatorPin === null
						? "ended"
						: undefined
				: activeTool !== null && (heartbeatState === undefined || heartbeatState === "idle")
					? "working"
					: heartbeatState;
		const hostField =
			view !== undefined
				? view.record.host
				: remoteHostId !== undefined
					? remoteHostId
					: route?.side === "return"
						? "remote"
						: undefined;

		return {
			address,
			relation,
			reachable: relation !== "foreign",
			...(createdBy !== null ? { createdBy } : {}),
			...(orphaned ? { orphaned: true as const } : {}),
			...(view?.record.name !== undefined ? { name: view.record.name } : {}),
			...(view !== undefined ? { cwd: view.record.cwd, surface: view.record.surface } : {}),
			...(hostField !== undefined ? { host: hostField } : {}),
			...(remoteHostId !== undefined ? { remoteHostId } : {}),
			...(listingState !== undefined ? { state: listingState } : {}),
			...(task !== undefined ? { task: { id: task.taskId, state: assignedState(task) } } : {}),
			...(activeTool !== null ? { activeTool } : {}),
			...(teamRoutes !== undefined ? { teamRoutes } : {}),
		};
	};

	const order = [
		...(state.creator === null ? [] : [state.creator]),
		...byAddress.keys(),
		...state.children.keys(),
		...claimed.map((entry) => entry.child),
		...routesByPeer.keys(),
	];
	return [...new Set(order)].filter((address) => address !== me).map(listing);
}

function resolveWatchChildTarget(
	core: MailOpsCore,
	rawTarget: string,
):
	| { ok: true; address: SessionAddress; hostId: string; pin: HostPin; token: string }
	| { ok: false; hostId?: string; reason: string } {
	const { me, state } = core;
	const parsed = parseQualifiedTarget(rawTarget, me);
	if (parsed.kind === "error") return { ok: false, reason: parsed.reason };

	let address: SessionAddress;
	let hostId: string;
	if (parsed.kind === "qualified") {
		address = parsed.address;
		hostId = parsed.hostId;
	} else {
		const trimmed = parsed.raw;
		if (isSessionAddress(trimmed)) {
			address = trimmed;
		} else {
			const matches =
				trimmed.length >= 4 ? [...state.childVia.keys()].filter((addr) => addressedSession(addr).startsWith(trimmed)) : [];
			if (matches.length !== 1) {
				return {
					ok: false,
					reason:
						matches.length === 0
							? `no known remote direct child matches ${JSON.stringify(rawTarget)}; pass session:<id>@<hostId>`
							: `${JSON.stringify(rawTarget)} matches multiple remote children; use its full session:<id>@<hostId> address`,
				};
			}
			address = matches[0] as SessionAddress;
		}
		const knownPin = state.childVia.get(address);
		if (knownPin === undefined || knownPin.hostId === RETURN_ROUTE_HOST_ID) {
			return {
				ok: false,
				reason: `session ${address} is not a remote direct child of ${me}; only a direct creator may watch a remote child`,
			};
		}
		hostId = knownPin.hostId;
	}

	const token = state.children.get(address);
	const pin = state.childVia.get(address);
	if (token === undefined || pin === undefined || pin.hostId !== hostId) {
		return {
			ok: false,
			hostId,
			reason: `session ${address} on ${hostId} is not a direct child of ${me}; only a direct creator may watch a child's tasks and active tool`,
		};
	}
	const reg = registeredEndpoint(hostId);
	if (!reg.ok) return { ok: false, hostId, reason: reg.reason };
	if (!sameHostPin(reg.value.pin, pin)) {
		return {
			ok: false,
			hostId,
			reason: `fleet host "${hostId}" registration changed; cannot watch ${address}`,
		};
	}
	return { ok: true, address, hostId, pin, token };
}

/** A lane is live before its mailbox is open, so a team table refused this early in its life is sent again. */
const LANE_START_MS = 10_000;

/** A lead's hold on its team table: change one key, and get the table to each direct child running without it (#99). */
function createTeamRouteOps(core: MailOpsCore, post: MailOpsPost) {
	const { me, sessionId, mailRoot, state } = core;
	const sendTeamRoutes = (): void => {
		const { own } = state.team;
		if (own === undefined || state.children.size === 0) return;
		const running = new Map(core.live().map((view) => [sessionAddress(view.record.id), view.record]));
		for (const child of state.children.keys()) {
			const via = state.childVia.get(child);
			const sent = state.teamSent.get(child);
			const lane = running.get(child);
			if (via === undefined) {
				if (lane === undefined || lane.teamRoutes?.rev === own.rev) continue;
				const settledAfter = Date.parse(lane.startedAt) + (sent?.refusal === undefined ? 0 : LANE_START_MS);
				if (sent?.rev === own.rev && sent.at >= settledAfter) continue;
			} else if (sent?.rev === own.rev || mailRoute(addressedSession(child), sessionId, mailRoot, "lead") === null)
				continue;
			const mail = post(resolveProvenanceTarget(child, via), { to: child, kind: "routes", body: own });
			void mail.catch(() => undefined);
		}
	};
	const setTeamRoute: MailHost["setTeamRoute"] = (key, value) => {
		const { [key]: _replaced, ...routes } = state.team.own?.routes ?? {};
		if (value !== null) routes[key] = value;
		const own = { rev: (state.team.own?.rev ?? 0) + 1, routes };
		const createdAt = new Date().toISOString();
		const mail = parseEnvelope({ v: 1, id: randomUUID(), from: me, to: me, kind: "routes", body: own, createdAt });
		if (!mail.ok) throw new Error(mail.reason);
		state.team.own = own;
		core.takeTeamRoutes({ ...state.team });
		const keep = core.serial(async () => {
			// Keys changed together are one change: only the last table is kept and sent.
			if (state.team.own !== own) return;
			await core.record({ kind: "routes", ...own });
			await (await core.writer()).flush();
			sendTeamRoutes();
		});
		void keep.catch(() => undefined);
	};
	return { sendTeamRoutes, setTeamRoute };
}

export interface MailOpsResult extends ReturnType<typeof createTeamRouteOps> {
	publicOps: AgentCommsOps;
	operatorSend: MailHost["operatorSend"];
	listRemote: MailHost["listRemote"];
	watchRemote: MailHost["watchRemote"];
	registeredHosts: MailHost["registeredHosts"];
	post: MailOpsPost;
}

export function createMailOps(core: MailOpsCore): MailOpsResult {
	const { me, sessionId, mailRoot, state } = core;
	const post: MailOpsPost = (target, draftOrBuild, postOptions) => postMail(core, target, draftOrBuild, postOptions);

	const operatorSend: MailHost["operatorSend"] = async (input) => {
		await core.serial(core.resolveLaunches);
		const target = resolveSendTarget(core, input.to, true);
		if (target.kind === "refused") {
			return {
				status: "refused",
				id: null,
				to: target.to,
				...(target.hostId !== undefined ? { hostId: target.hostId } : {}),
				reason: target.reason,
			};
		}
		return post(target, {
			to: target.address,
			kind: "message",
			body: { text: input.text },
			operator: true,
			...(input.urgent === true ? { urgent: true } : {}),
		});
	};

	const listRemote: MailHost["listRemote"] = async (hostId, signal): Promise<RemoteListResult> => {
		if (core.isClosed()) return { ok: false, hostId, reason: "mail host is closed" };
		const reg = registeredEndpoint(hostId);
		if (!reg.ok) return { ok: false, hostId, reason: reg.reason };
		try {
			const cards = await discoverRemoteSessions(sessionId, hostId, mailRoot, signal);
			const verified = cards.filter((card) => {
				if (card.address === me) return false;
				if (card.relation === "child") {
					const pin = state.childVia.get(card.address);
					return state.children.has(card.address) && pin !== undefined && sameHostPin(pin, reg.value.pin);
				}
				return !state.children.has(card.address) && state.creator !== card.address;
			});
			return { ok: true, hostId, sessions: verified };
		} catch (err) {
			return { ok: false, hostId, reason: err instanceof Error ? err.message : String(err) };
		}
	};

	const watchRemote: MailHost["watchRemote"] = async (
		targetRaw,
		seconds,
		onSnapshot,
		signal,
	): Promise<RemoteWatchResult> => {
		if (core.isClosed()) return { ok: false, target: targetRaw, reason: "mail host is closed" };
		if (!Number.isFinite(seconds) || seconds < 0 || seconds > 60) {
			return { ok: false, target: targetRaw, reason: "watch duration must be between 0 and 60 seconds" };
		}
		await core.serial(core.resolveLaunches);
		const resolved = resolveWatchChildTarget(core, targetRaw);
		if (!resolved.ok) {
			return {
				ok: false,
				...(resolved.hostId !== undefined ? { hostId: resolved.hostId } : {}),
				target: targetRaw,
				reason: resolved.reason,
			};
		}
		const { address, hostId, token } = resolved;
		try {
			const res = await watchRemoteSession(
				sessionId,
				hostId,
				address,
				token,
				Math.floor(seconds),
				(view, stale) => {
					if (!verifyWatchedSessionView(view, me, address)) return;
					onSnapshot?.({
						ok: true,
						hostId,
						target: address,
						view,
						...(stale === true ? { stale: true } : {}),
					});
				},
				mailRoot,
				signal,
			);
			if (res.view === null || !verifyWatchedSessionView(res.view, me, address)) {
				return {
					ok: false,
					hostId,
					target: targetRaw,
					reason: `no verified task snapshot arrived from ${displayAddress(address, hostId)} (${res.endCode})`,
				};
			}
			return {
				ok: true,
				hostId,
				target: address,
				view: res.view,
				...(res.stale ? { stale: true } : {}),
				endCode: res.endCode,
			};
		} catch (err) {
			return {
				ok: false,
				hostId,
				target: targetRaw,
				reason: err instanceof Error ? err.message : String(err),
			};
		}
	};

	const publicOps: AgentCommsOps = {
		list: () => buildListings(core),
		async send(input) {
			await core.serial(core.resolveLaunches);
			const target = resolveSendTarget(core, input.to, false);
			if (target.kind === "refused") {
				return {
					status: "refused",
					id: null,
					to: target.to,
					...(target.hostId !== undefined ? { hostId: target.hostId } : {}),
					reason: target.reason,
				};
			}
			return post(target, {
				to: target.address,
				kind: "message",
				body: { text: input.text },
				...(input.urgent === true ? { urgent: true } : {}),
			});
		},
		async assign(input: AssignInput) {
			await core.serial(core.resolveLaunches);
			const target = resolveSendTarget(core, input.to, false);
			if (target.kind === "refused") {
				return {
					status: "refused",
					id: null,
					to: target.to,
					...(target.hostId !== undefined ? { hostId: target.hostId } : {}),
					reason: target.reason,
				};
			}
			const hostId = target.kind === "remote-lead" ? target.hostId : undefined;
			if (input.reportTo !== undefined) {
				const parsedReport = parseQualifiedTarget(input.reportTo);
				const reportAddr =
					parsedReport.kind === "local"
						? resolveBareAddress(core, parsedReport.raw)
						: parsedReport.kind === "error"
							? parsedReport.reason
							: parsedReport.address;
				if (!isSessionAddress(reportAddr)) {
					return { status: "refused", id: null, to: input.reportTo, reason: reportAddr };
				}
				if (reportAddr !== me) {
					return {
						status: "refused",
						id: null,
						to: target.address,
						...(hostId !== undefined ? { hostId } : {}),
						reason: `task.assign reportTo ${reportAddr} must name the assigner ${me}; receipts go only to the assigner (one hop only)`,
					};
				}
			}

			let dependsOn: string[] = [];
			const result = await post(
				target,
				async (): Promise<EnvelopeDraft | MailSendResult> => {
					await core.resolveLaunches();
					let taskId = input.taskId;
					if (taskId === undefined) {
						let n = state.assigned.size + 1;
						while (state.assigned.has(`t${n}`)) n += 1;
						taskId = `t${n}`;
					} else if (state.assigned.has(taskId)) {
						return {
							status: "refused",
							id: null,
							to: target.address,
							...(hostId !== undefined ? { hostId } : {}),
							reason: `task id ${taskId} is already used by this session; pick another`,
						};
					}
					dependsOn = [...new Set(input.dependsOn ?? [])];
					const unknown = dependsOn.filter((dep) => !state.assigned.has(dep));
					if (unknown.length > 0) {
						return {
							status: "refused",
							id: null,
							to: target.address,
							...(hostId !== undefined ? { hostId } : {}),
							reason: `dependsOn names tasks this session never assigned: ${unknown.join(", ")}`,
						};
					}
					const refusedDeps = dependsOn.filter((dep) => state.assigned.get(dep)?.state === "refused");
					if (refusedDeps.length > 0) {
						return {
							status: "refused",
							id: null,
							to: target.address,
							...(hostId !== undefined ? { hostId } : {}),
							reason: `dependsOn names tasks that were refused: ${refusedDeps.join(", ")}`,
						};
					}
					const notifyOn = input.notifyOn === undefined ? [...TASK_RECEIPT_STATES] : [...new Set(input.notifyOn)];
					return {
						to: target.address,
						kind: "task.assign",
						body: {
							taskId,
							title: input.title,
							note: input.note,
							...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}),
							...(input.role !== undefined ? { role: input.role } : {}),
							dependsOn,
							...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}),
							...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
							reportTo: me,
							notifyOn,
						},
					};
				},
				{ opHint: "assign" },
			);

			if (result.status !== "refused") {
				const via = target.kind === "local" ? undefined : target.pin;
				core.forwardSettledDeps(target.address, dependsOn, via);
			}
			return result;
		},
		async reply(input) {
			await core.serial(core.resolveLaunches);
			const original = state.received.get(input.inReplyTo);
			if (original === undefined) {
				return {
					status: "refused",
					id: null,
					to: input.inReplyTo,
					reason: `no mail ${input.inReplyTo} reached this session; reply names the id a delivered mail shows`,
				};
			}
			const via = state.receivedVia.get(original.id);
			const target = resolveProvenanceTarget(original.from, via);
			return post(target, {
				to: original.from,
				kind: "reply",
				body: { text: input.text },
				inReplyTo: original.id,
				...(input.urgent === true ? { urgent: true } : {}),
			});
		},
		async withdraw(input): Promise<MailWithdrawResult> {
			await core.serial(core.resolveLaunches);
			const mailId = input.mailId.trim();
			const sent = state.sent.get(mailId);
			if (sent === undefined) {
				const task = [...state.assigned.values()].find((assigned) => assigned.envelope === mailId);
				return {
					status: "refused",
					mailId,
					to: task?.to ?? null,
					reason:
						task === undefined
							? `this session sent no message or reply ${mailId}; withdraw names the id a send or reply returned`
							: `mail ${mailId} assigned task ${task.taskId}; only a message or a reply can be withdrawn`,
				};
			}
			const { to } = sent;
			const target = resolveProvenanceTarget(to, sent.via);
			const hostId = target.kind === "remote-lead" ? target.hostId : target.kind === "refused" ? target.hostId : undefined;
			if (sent.operator) {
				return {
					status: "refused",
					mailId,
					to,
					...(hostId !== undefined ? { hostId } : {}),
					reason: `mail ${mailId} is the operator's message; an agent does not withdraw it`,
				};
			}
			const result = await post(target, { to, kind: "withdraw", body: { mailId } });
			if (result.status === "refused") {
				return {
					status: "refused",
					mailId,
					to,
					...(hostId !== undefined ? { hostId } : {}),
					reason: result.reason,
				};
			}
			if (result.status === "pending") {
				return {
					status: "pending",
					mailId,
					to,
					...(hostId !== undefined ? { hostId } : {}),
					reason: "the receiver has not answered yet; its host decides the withdraw when it next wakes",
				};
			}
			if (result.outcome === undefined) {
				return {
					status: "refused",
					mailId,
					to,
					...(hostId !== undefined ? { hostId } : {}),
					reason: "the receiver accepted the withdraw without saying whether the mail was still unread",
				};
			}
			return {
				status: result.outcome,
				mailId,
				to,
				...(hostId !== undefined ? { hostId } : {}),
			};
		},
		async report(input) {
			const matches = [...state.held.values()].filter(
				(task) =>
					task.taskId === input.taskId &&
					(input.assigner === undefined || task.assigner === input.assigner || task.assigner.startsWith(input.assigner)),
			);
			if (matches.length !== 1) {
				return {
					state: null,
					receipt: null,
					reason:
						matches.length === 0
							? `this session holds no task ${input.taskId}`
							: `more than one assigner gave this session a task ${input.taskId}; name its assigner`,
				};
			}
			const task = matches[0] as HeldTask;
			if (TASK_TERMINAL_STATES.has(task.state)) {
				return { state: task.state, receipt: null, reason: `task ${task.taskId} is already ${task.state}` };
			}
			if (task.state === "waiting") {
				return {
					state: task.state,
					receipt: null,
					reason: `task ${task.taskId} is waiting on dependencies (${task.def.dependsOn.join(", ")}) and has not started yet`,
				};
			}
			const moved = await core.serial(async () => {
				const sent = await core.move(task, input.state, input.note);
				if (TASK_TERMINAL_STATES.has(input.state)) await core.openGates();
				return sent;
			});
			return { state: input.state, receipt: moved === null ? null : await moved.sent, reason: null };
		},
		tasks() {
			const claimed = core.peekClaimedLaunches();
			if (claimed.length > 0) void core.serial(core.resolveLaunches).catch(() => undefined);
			const assigned: MailTaskView[] = [...state.assigned.values()].map((task) => {
				const sentAt = state.outMeta.get(task.envelope)?.at ?? task.updatedAt;
				const deadlineAt = effectiveAssignedDeadline(task.def, sentAt);
				return {
					assigner: me,
					assignee: task.to,
					taskId: task.taskId,
					title: task.def.title,
					state: assignedState(task),
					dependsOn: [...task.def.dependsOn],
					...(deadlineAt !== undefined ? { deadlineAt } : {}),
					...(task.note !== undefined ? { note: task.note } : {}),
					assignmentNote: task.def.note,
					...(task.def.acceptance !== undefined ? { acceptance: task.def.acceptance } : {}),
					...(task.def.role !== undefined ? { role: task.def.role } : {}),
					updatedAt: task.updatedAt,
				};
			});
			const seenAssigned = new Set(assigned.map((task) => task.taskId));
			for (const entry of claimed) {
				if (entry.first?.kind !== "task.assign" || seenAssigned.has(entry.first.body.taskId)) continue;
				const body = entry.first.body;
				const deadlineAt = effectiveAssignedDeadline(body, entry.first.createdAt);
				seenAssigned.add(body.taskId);
				assigned.push({
					assigner: me,
					assignee: entry.child,
					taskId: body.taskId,
					title: body.title,
					state: "waiting",
					dependsOn: [...body.dependsOn],
					...(deadlineAt !== undefined ? { deadlineAt } : {}),
					assignmentNote: body.note,
					...(body.acceptance !== undefined ? { acceptance: body.acceptance } : {}),
					...(body.role !== undefined ? { role: body.role } : {}),
					updatedAt: entry.first.createdAt,
				});
			}
			for (const pending of state.pendingRemoteFirsts.values()) {
				if (pending.first.kind !== "task.assign" || seenAssigned.has(pending.first.body.taskId)) continue;
				const body = pending.first.body;
				const deadlineAt = effectiveAssignedDeadline(body, pending.first.createdAt);
				seenAssigned.add(body.taskId);
				assigned.push({
					assigner: me,
					assignee: pending.child,
					taskId: body.taskId,
					title: body.title,
					state: "waiting",
					dependsOn: [...body.dependsOn],
					...(deadlineAt !== undefined ? { deadlineAt } : {}),
					assignmentNote: body.note,
					...(body.acceptance !== undefined ? { acceptance: body.acceptance } : {}),
					...(body.role !== undefined ? { role: body.role } : {}),
					updatedAt: pending.first.createdAt,
				});
			}
			return {
				assigned,
				held: [...state.held.values()].map((task) => heldView(task, me)),
			};
		},
	};

	return {
		...createTeamRouteOps(core, post),
		publicOps,
		operatorSend,
		listRemote,
		watchRemote,
		registeredHosts: () => listRegisteredHostIds(),
		post,
	};
}
