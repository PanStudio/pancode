// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The lead end of the cross-host mail relay v2 (`src/lib/mailbox/relay.ts`): one outbound
 * `ssh -T <host> <pancodeEntry> --mail` pipe per lead session and user-registered fleet host.
 *
 * Security invariants:
 *   - Every outbound dial, launch, discovery, pair open, watch, and boot resume looks up the host
 *     exclusively from user settings (`registeredEndpoint(id)`), pinning `{ hostId, endpointHash }`.
 *   - Deleting or modifying a host registration immediately fences that relay generation, stops SSH
 *     and backoff timers, cancels waiters/watchers, invalidates routes, and explicitly settles all
 *     queued outbox mail.
 *   - On the single SSH pipe, no wire-claimed `host`, `workspace`, `cwd`, `createdBy`, or `kin` is
 *     trusted; every pair authenticates via mutual challenge-response HMAC over its launch token or
 *     locally computed `crossHostWorkspaceKeyOf(cwd)`.
 *   - Protocol mismatches are terminal (never retried infinitely).
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
	computeChildListProof,
	computeOpenProof,
	computePeerListProof,
	computeWatchProof,
	verifyProofHex,
} from "../../lib/mailbox/control.js";
import {
	addressedSession,
	type LaunchRecord,
	parseLaunchRecord,
	type SessionAddress,
	sessionAddress,
} from "../../lib/mailbox/envelope.js";
import {
	DEFAULT_PANCODE_ENTRY,
	endpointsMatch,
	type HostPin,
	isValidHostPin,
	normalizeRelayEndpoint,
	type RelayEndpoint,
	registeredEndpoint,
} from "../../lib/mailbox/registered.js";
import {
	createRelayPump,
	deliverRelayed,
	parseRelayFrame,
	RELAY_PROTOCOL,
	RELAY_TICK_MS,
	type RelayFrame,
	type RelayPairKind,
	type RelayPump,
	relayLineReader,
} from "../../lib/mailbox/relay.js";
import {
	LAUNCH_TTL_MS,
	type MailRoute,
	mailRoutes,
	readRelayRecord,
	recordLaunchClaim,
	relayHosts,
	removeHostRoutes,
	removeMailRoute,
	removeRelayRecord,
	routedOutboxForPair,
	settleOutboxPair,
	settleRouted,
	sweepMailRoutes,
	touchMailRoutes,
	writeMailRoute,
	writeRelayRecord,
} from "../../lib/mailbox/store.js";
import {
	type RemoteSessionCard,
	type SessionView,
	WATCH_MAX_LIST_CARDS,
	WATCH_MAX_TASKS,
} from "../../lib/mailbox/watch.js";
import { PEER_LEASE_MS, verifyWatchedSessionView } from "./mail-remote.js";

export type { RelayEndpoint };

const RECONNECT_INITIAL_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
/** A host may ban an address whose logins it keeps refusing: until this is over the relay redials only a shared login. */
const REFUSED_LOGIN_WAIT_MS = 30 * 60_000;
const STAGE_WAIT_MS = 20_000;
const HELLO_WAIT_MS = 15_000;
const OP_WAIT_MS = 15_000;
const STDERR_TAIL_MAX = 200;
const KEEP_MS = 60 * 60 * 1000;
const SWEEP_MS = 30_000;
const IDLE_RETIRE_MS = 10_000;
const MAX_CHUNKS = 64;

/** In-process callbacks registered by the lead session's `mailHost` for auth secrets and claim flushing. */
export interface LeadRelayHooks {
	getWorkspaceKey(): string | null;
	getLaunchToken(peer: SessionAddress): string | null;
	getChildTokens(hostId?: string): ReadonlyMap<SessionAddress, string>;
	onPeerVerified(peer: SessionAddress, pin: HostPin, workspaceKey: string): void;
	onLaunchClaimed(input: { token: string; child: SessionAddress; pin: HostPin }): Promise<boolean>;
	onLaunchOpened(input: { token: string; child: SessionAddress; pin: HostPin }): Promise<void>;
	onRouteReopened?(peer: SessionAddress, pin: HostPin): void;
}

class RelayDeniedError extends Error {
	readonly denied = true;
}

interface ActiveLeadPair {
	peerId: string;
	peer: SessionAddress;
	kind: RelayPairKind;
	verifiedAt: string;
	peerLeaseExpiresAt: number;
}

interface PendingListWaiter {
	expectedPart: number;
	rows: RemoteSessionCard[];
	resolve(cards: RemoteSessionCard[]): void;
	reject(error: Error): void;
	timer: NodeJS.Timeout;
}

interface PendingOpenWaiter {
	to: SessionAddress;
	kind: RelayPairKind;
	secret: string;
	leadNonce: string;
	challenge: string;
	resolve(route: MailRoute): void;
	reject(error: Error): void;
	timer: NodeJS.Timeout;
}

interface PendingWatchSub {
	q: string;
	to: SessionAddress;
	launchToken: string;
	deadlineMs: number;
	seconds: number;
	onSnapshot(view: SessionView, stale?: boolean): void;
	latest: SessionView | null;
	seq: number;
	expectedPart: number;
	accView: SessionView | null;
	signal?: AbortSignal;
	resolve(result: { view: SessionView | null; endCode: string; stale: boolean }): void;
	reject(error: Error): void;
	timer: NodeJS.Timeout;
	onAbort?: () => void;
}

interface RelayHandle {
	readonly pin: HostPin;
	stage(record: LaunchRecord): Promise<void>;
	list(signal?: AbortSignal): Promise<RemoteSessionCard[]>;
	openPair(to: SessionAddress, kind: RelayPairKind, secret: string, signal?: AbortSignal): Promise<MailRoute>;
	watch(
		to: SessionAddress,
		launchToken: string,
		seconds: number,
		onSnapshot: (view: SessionView, stale?: boolean) => void,
		signal?: AbortSignal,
	): Promise<{ view: SessionView | null; endCode: string; stale: boolean }>;
	nudgePump(): void;
	stop(reason?: string): void;
}

interface LeadRelayCtx {
	readonly leadId: string;
	readonly lead: SessionAddress;
	readonly pin: HostPin;
	readonly key: string;
	readonly root: string;
	readonly fix: string;
	readonly launches: Map<string, LaunchRecord>;
	readonly stageWaiters: Map<string, { resolve(): void; reject(error: Error): void }>;
	readonly readyWaiters: Set<{ resolve(): void; reject(error: Error): void; timer: NodeJS.Timeout }>;
	readonly listWaiters: Map<string, PendingListWaiter>;
	readonly openWaiters: Map<string, PendingOpenWaiter>;
	readonly watchSubs: Map<string, PendingWatchSub>;
	readonly activePairs: Map<string, ActiveLeadPair>;
	readonly openingPeers: Set<string>;
	readonly replayedDeadIds: Map<string, string>;
	child: ChildProcessWithoutNullStreams | null;
	ready: boolean;
	stopped: boolean;
	generation: number;
	leadNonce: string;
	challenge: string;
	delay: number;
	refusedUntil: number;
	retry: NodeJS.Timeout | null;
	problem: string | null;
	lastActivityMs: number;
	kept: number;
	lastSweep: number;
	pump: RelayPump;
	handle: RelayHandle;
	timer: NodeJS.Timeout;
	checkRegistration(): { ok: true; endpoint: RelayEndpoint } | { ok: false; reason: string };
	leadRoutes(): MailRoute[];
	save(): void;
	saveBestEffort(): void;
	send(frame: RelayFrame): boolean;
	fenceAndStop(reason: string, settleQueued: boolean): void;
	retireIfUnwanted(): void;
	keep(): void;
	openPairInternal(to: SessionAddress, kind: RelayPairKind, secret: string, signal?: AbortSignal): Promise<MailRoute>;
	/** `redial` is the relay's own retry, which spares a host that refused the login; an operation dials at once. */
	connect(redial?: boolean): Promise<void>;
}

const relays = new Map<string, RelayHandle>();
const leadHooks = new Map<string, LeadRelayHooks>();

/** Register a live lead session's hooks so its relays can obtain launch tokens, workspace keys, and flush claims. */
export function registerLeadRelayHooks(leadId: string, hooks: LeadRelayHooks): void {
	leadHooks.set(leadId, hooks);
}

/** Unregister a closing lead session's hooks. */
function unregisterLeadRelayHooks(leadId: string): void {
	leadHooks.delete(leadId);
}

function isFreshLaunch(launch: LaunchRecord, now: number): boolean {
	const created = Date.parse(launch.createdAt);
	return Number.isFinite(created) && now - created < LAUNCH_TTL_MS;
}

function loadSavedRelay(
	leadId: string,
	hostId: string,
	currentPin: HostPin,
	root: string,
): { pin: HostPin; launches: LaunchRecord[] } | null {
	const raw = readRelayRecord(leadId, hostId, root) as {
		v?: unknown;
		pin?: unknown;
		endpoint?: unknown;
		launches?: unknown;
	} | null;
	if (raw === null || typeof raw !== "object") return null;
	if (raw.v === 2) {
		if (
			!isValidHostPin(raw.pin) ||
			raw.pin.hostId !== currentPin.hostId ||
			raw.pin.endpointHash !== currentPin.endpointHash
		) {
			return null;
		}
	} else if (raw.v === 1) {
		const savedEp = normalizeRelayEndpoint(raw.endpoint);
		const reg = registeredEndpoint(hostId);
		if (savedEp === null || !reg.ok || !endpointsMatch(savedEp, reg.value.endpoint)) return null;
	} else {
		return null;
	}
	const now = Date.now();
	const launches = (Array.isArray(raw.launches) ? raw.launches : [])
		.map(parseLaunchRecord)
		.filter(
			(launch): launch is LaunchRecord =>
				launch !== null &&
				launch.createdBy === `session:${leadId}` &&
				launch.first === undefined &&
				isFreshLaunch(launch, now),
		);
	return { pin: currentPin, launches };
}

/** Invalidate lead routes and explicitly settle all queued lead outbox mail for `(leadId, hostId)`. */
function fenceHostState(leadId: string, hostId: string, reason: string, root: string): void {
	const removedRoutes = removeHostRoutes(leadId, hostId, root);
	for (const route of removedRoutes) {
		settleOutboxPair(addressedSession(route.peer), leadId, reason, root, "lead");
	}
	removeRelayRecord(leadId, hostId, root);
	try {
		sweepMailRoutes(root);
	} catch {
		// Best-effort sweep.
	}
}

function rejectRelayWaiters(ctx: LeadRelayCtx, reason: string, failWatches: boolean): void {
	const err = new Error(reason);
	for (const [token, waiter] of [...ctx.stageWaiters]) {
		ctx.stageWaiters.delete(token);
		waiter.reject(err);
	}
	for (const waiter of [...ctx.readyWaiters]) {
		ctx.readyWaiters.delete(waiter);
		clearTimeout(waiter.timer);
		waiter.reject(err);
	}
	for (const [q, waiter] of [...ctx.listWaiters]) {
		ctx.listWaiters.delete(q);
		clearTimeout(waiter.timer);
		waiter.reject(err);
	}
	for (const [q, waiter] of [...ctx.openWaiters]) {
		ctx.openWaiters.delete(q);
		clearTimeout(waiter.timer);
		waiter.reject(err);
	}
	if (failWatches) {
		for (const [q, sub] of [...ctx.watchSubs]) {
			ctx.watchSubs.delete(q);
			clearTimeout(sub.timer);
			if (sub.onAbort) sub.signal?.removeEventListener("abort", sub.onAbort);
			if (sub.latest !== null) sub.resolve({ view: sub.latest, endCode: "closed", stale: true });
			else sub.reject(err);
		}
	}
}

function pruneExpiredRelayLaunches(ctx: LeadRelayCtx, now: number): boolean {
	let expired = false;
	for (const [token, launch] of ctx.launches) {
		if (ctx.stageWaiters.has(token) || isFreshLaunch(launch, now)) continue;
		ctx.launches.delete(token);
		expired = true;
	}
	return expired;
}

function isRelayWanted(ctx: LeadRelayCtx): boolean {
	return (
		!ctx.stopped &&
		(ctx.launches.size > 0 ||
			ctx.leadRoutes().length > 0 ||
			ctx.stageWaiters.size > 0 ||
			ctx.readyWaiters.size > 0 ||
			ctx.listWaiters.size > 0 ||
			ctx.openWaiters.size > 0 ||
			ctx.watchSubs.size > 0)
	);
}

function triggerLeadPeerRenewal(ctx: LeadRelayCtx, peer: SessionAddress): void {
	const peerId = addressedSession(peer);
	if (!ctx.ready || ctx.stopped || ctx.openingPeers.has(peerId)) return;
	const workspaceKey = leadHooks.get(ctx.leadId)?.getWorkspaceKey() ?? null;
	if (workspaceKey === null) {
		ctx.activePairs.delete(peerId);
		removeMailRoute(peerId, ctx.leadId, ctx.root, "lead");
		settleOutboxPair(
			peerId,
			ctx.leadId,
			"local cross-host workspace identity is no longer valid for peer mail",
			ctx.root,
			"lead",
		);
		return;
	}
	ctx.openingPeers.add(peerId);
	void ctx
		.openPairInternal(peer, "peer", workspaceKey)
		.catch(() => {
			ctx.activePairs.delete(peerId);
		})
		.finally(() => {
			ctx.openingPeers.delete(peerId);
		});
}

function reopenExistingLeadRoutes(ctx: LeadRelayCtx): void {
	const hooks = leadHooks.get(ctx.leadId);
	for (const route of ctx.leadRoutes()) {
		const peerId = addressedSession(route.peer);
		if (ctx.openingPeers.has(peerId)) continue;
		const secret =
			route.kind === "launch" ? (hooks?.getLaunchToken(route.peer) ?? null) : (hooks?.getWorkspaceKey() ?? null);
		if (secret === null) {
			removeMailRoute(peerId, ctx.leadId, ctx.root, "lead");
			settleOutboxPair(
				peerId,
				ctx.leadId,
				route.kind === "launch"
					? `no recorded launch token for ${route.peer}; refusing queued mail`
					: "cross-host workspace identity could not be verified; refusing queued peer mail",
				ctx.root,
				"lead",
			);
			continue;
		}
		ctx.openingPeers.add(peerId);
		void ctx
			.openPairInternal(route.peer, route.kind, secret)
			.then(() => {
				if (!ctx.stopped) hooks?.onRouteReopened?.(route.peer, ctx.pin);
			})
			.catch((err: unknown) => {
				if (!(err instanceof RelayDeniedError) || !ctx.ready) return;
				const waiting = routedOutboxForPair(peerId, ctx.leadId, ctx.root, "lead");
				for (const item of waiting) {
					if (item.entry?.attempted === true && !ctx.replayedDeadIds.has(item.id)) {
						ctx.replayedDeadIds.set(item.id, peerId);
						ctx.send({ t: "mail", env: item.entry.env });
					}
				}
				if (waiting.length > 0) {
					const settleTimer = setTimeout(() => {
						if (ctx.stopped || ctx.activePairs.has(peerId)) return;
						settleOutboxPair(
							peerId,
							ctx.leadId,
							`remote session ${route.peer} on ${ctx.pin.hostId} is unavailable`,
							ctx.root,
							"lead",
						);
					}, 2_500);
					settleTimer.unref();
				}
			})
			.finally(() => {
				ctx.openingPeers.delete(peerId);
			});
	}
}

function resubscribeLeadWatches(ctx: LeadRelayCtx): void {
	const now = Date.now();
	for (const [oldQ, sub] of [...ctx.watchSubs]) {
		const remainingSec = Math.ceil((sub.deadlineMs - now) / 1_000);
		if (remainingSec <= 0) {
			ctx.watchSubs.delete(oldQ);
			clearTimeout(sub.timer);
			if (sub.onAbort) sub.signal?.removeEventListener("abort", sub.onAbort);
			sub.resolve({ view: sub.latest, endCode: "done", stale: true });
			continue;
		}
		const newQ = randomUUID();
		ctx.watchSubs.delete(oldQ);
		sub.q = newQ;
		sub.seq = 0;
		sub.expectedPart = 0;
		sub.accView = null;
		ctx.watchSubs.set(newQ, sub);
		const proof = computeWatchProof(sub.launchToken, ctx.leadNonce, ctx.challenge, ctx.lead, sub.to, newQ);
		ctx.send({ t: "watch", q: newQ, to: sub.to, seconds: Math.min(60, Math.max(1, remainingSec)), proof });
	}
}

async function handleLeadClaimFrame(
	ctx: LeadRelayCtx,
	frame: Extract<RelayFrame, { t: "claim" }>,
	gen: number,
): Promise<void> {
	const reg = ctx.checkRegistration();
	if (!reg.ok) {
		ctx.fenceAndStop(reg.reason, true);
		return;
	}
	const hooks = leadHooks.get(ctx.leadId);
	const knownToken = ctx.launches.has(frame.token) || hooks?.getLaunchToken(frame.child) === frame.token;
	if (!knownToken) return;
	const childId = addressedSession(frame.child);
	let flushed = false;
	if (hooks !== undefined) {
		flushed = await hooks.onLaunchClaimed({ token: frame.token, child: frame.child, pin: ctx.pin });
	} else {
		recordLaunchClaim(frame.token, childId, ctx.leadId, ctx.root);
		flushed = true;
	}
	if (!flushed || ctx.stopped || gen !== ctx.generation) return;
	if (ctx.launches.delete(frame.token)) ctx.saveBestEffort();
	ctx.send({ t: "claimed", token: frame.token });
	try {
		await ctx.openPairInternal(frame.child, "launch", frame.token);
		if (ctx.stopped || gen !== ctx.generation) return;
		await hooks?.onLaunchOpened({ token: frame.token, child: frame.child, pin: ctx.pin });
	} catch {
		// Reconnect/boot recovery retries opening and sending `first` once by original UUID.
	}
}

function handleLeadFrame(ctx: LeadRelayCtx, frame: RelayFrame, gen: number): void {
	const reg = ctx.checkRegistration();
	if (!reg.ok) {
		ctx.fenceAndStop(reg.reason, true);
		return;
	}
	ctx.lastActivityMs = Date.now();
	switch (frame.t) {
		case "staged":
			ctx.stageWaiters.get(frame.token)?.resolve();
			ctx.stageWaiters.delete(frame.token);
			return;
		case "claim":
			void handleLeadClaimFrame(ctx, frame, gen).catch(() => undefined);
			return;
		case "listed": {
			const waiter = ctx.listWaiters.get(frame.q);
			if (waiter === undefined) return;
			if (frame.part !== waiter.expectedPart || frame.part > MAX_CHUNKS) {
				ctx.listWaiters.delete(frame.q);
				clearTimeout(waiter.timer);
				waiter.reject(new Error(`fleet host ${ctx.pin.hostId} sent out-of-order discovery chunks`));
				return;
			}
			waiter.expectedPart += 1;
			for (const row of frame.rows) {
				if (waiter.rows.length < WATCH_MAX_LIST_CARDS) waiter.rows.push(row);
			}
			if (frame.last) {
				ctx.listWaiters.delete(frame.q);
				clearTimeout(waiter.timer);
				waiter.resolve(waiter.rows);
				ctx.retireIfUnwanted();
			}
			return;
		}
		case "opened": {
			const waiter = ctx.openWaiters.get(frame.q);
			if (waiter === undefined) return;
			ctx.openWaiters.delete(frame.q);
			clearTimeout(waiter.timer);
			if (frame.to !== waiter.to || frame.kind !== waiter.kind) {
				waiter.reject(new Error(`remote session ${waiter.to} on ${ctx.pin.hostId} is unavailable`));
				return;
			}
			const expectedReply = computeOpenProof(
				waiter.secret,
				waiter.kind,
				"host->lead",
				waiter.leadNonce,
				waiter.challenge,
				ctx.lead,
				waiter.to,
			);
			if (!verifyProofHex(expectedReply, frame.proof)) {
				waiter.reject(new Error(`authentication failed when opening ${waiter.to} on ${ctx.pin.hostId}`));
				return;
			}
			const nowIso = new Date().toISOString();
			const route: MailRoute = {
				v: 2,
				local: ctx.lead,
				peer: waiter.to,
				hostId: ctx.pin.hostId,
				endpointHash: ctx.pin.endpointHash,
				side: "lead",
				kind: waiter.kind,
				createdAt: nowIso,
			};
			writeMailRoute(route, ctx.root);
			const peerId = addressedSession(waiter.to);
			ctx.activePairs.set(peerId, {
				peerId,
				peer: waiter.to,
				kind: waiter.kind,
				verifiedAt: nowIso,
				peerLeaseExpiresAt: waiter.kind === "peer" ? Date.now() + PEER_LEASE_MS : Number.POSITIVE_INFINITY,
			});
			if (waiter.kind === "peer") {
				leadHooks.get(ctx.leadId)?.onPeerVerified(waiter.to, ctx.pin, waiter.secret);
			}
			ctx.saveBestEffort();
			ctx.send({ t: "confirm", q: frame.q, to: waiter.to });
			waiter.resolve(route);
			ctx.pump.tick();
			return;
		}
		case "denied": {
			const listW = ctx.listWaiters.get(frame.q);
			if (listW !== undefined) {
				ctx.listWaiters.delete(frame.q);
				clearTimeout(listW.timer);
				listW.reject(new Error(`discovery on fleet host ${ctx.pin.hostId} is unavailable`));
				return;
			}
			const openW = ctx.openWaiters.get(frame.q);
			if (openW !== undefined) {
				ctx.openWaiters.delete(frame.q);
				clearTimeout(openW.timer);
				openW.reject(new RelayDeniedError(`session ${openW.to} on ${ctx.pin.hostId} is unavailable or not reachable`));
				return;
			}
			const watchSub = ctx.watchSubs.get(frame.q);
			if (watchSub !== undefined) {
				ctx.watchSubs.delete(frame.q);
				clearTimeout(watchSub.timer);
				if (watchSub.onAbort) watchSub.signal?.removeEventListener("abort", watchSub.onAbort);
				watchSub.reject(new Error(`session ${watchSub.to} on ${ctx.pin.hostId} is unavailable or not a direct child`));
			}
			return;
		}
		case "snapshot": {
			const sub = ctx.watchSubs.get(frame.q);
			if (sub === undefined || frame.to !== sub.to) return;
			if (frame.part === 0) {
				if (frame.seq <= sub.seq) return;
				sub.seq = frame.seq;
				sub.expectedPart = 1;
				sub.accView = { ...frame.view, tasks: [...frame.view.tasks] };
			} else if (
				frame.seq === sub.seq &&
				frame.part === sub.expectedPart &&
				sub.accView !== null &&
				frame.part <= MAX_CHUNKS
			) {
				sub.expectedPart += 1;
				for (const task of frame.view.tasks) {
					if (sub.accView.tasks.length < WATCH_MAX_TASKS) sub.accView.tasks.push(task);
				}
			} else {
				sub.accView = null;
				return;
			}
			if (frame.last && sub.accView !== null) {
				const complete = sub.accView;
				sub.accView = null;
				if (
					leadHooks.get(ctx.leadId)?.getLaunchToken(sub.to) === sub.launchToken &&
					verifyWatchedSessionView(complete, ctx.lead, sub.to)
				) {
					sub.latest = complete;
					sub.onSnapshot(complete, false);
				}
			}
			return;
		}
		case "end": {
			const sub = ctx.watchSubs.get(frame.q);
			if (sub === undefined) return;
			ctx.watchSubs.delete(frame.q);
			clearTimeout(sub.timer);
			if (sub.onAbort) sub.signal?.removeEventListener("abort", sub.onAbort);
			if (sub.latest !== null) sub.resolve({ view: sub.latest, endCode: frame.code, stale: false });
			else sub.reject(new Error(`watch on ${sub.to}@${ctx.pin.hostId} ended (${frame.code}) without a snapshot`));
			ctx.retireIfUnwanted();
			return;
		}
		case "mail": {
			const fromId = addressedSession(frame.env.from);
			const active = ctx.activePairs.get(fromId);
			if (frame.env.to !== ctx.lead || active === undefined) {
				ctx.send({
					t: "receipt",
					receipt: {
						v: 1,
						id: frame.env.id,
						status: "refused",
						reason:
							`no active authenticated mail route between ${frame.env.from} and ${frame.env.to} through ${ctx.pin.hostId}`.slice(
								0,
								400,
							),
						at: new Date().toISOString(),
					},
				});
				return;
			}
			void deliverRelayed(
				frame.env,
				fromId,
				"lead",
				{
					kind: active.kind,
					hostId: ctx.pin.hostId,
					endpointHash: ctx.pin.endpointHash,
					verifiedAt: active.verifiedAt,
				},
				ctx.root,
			).then(
				(receipt) => {
					if (receipt !== null && gen === ctx.generation) ctx.send({ t: "receipt", receipt });
				},
				() => undefined,
			);
			return;
		}
		case "receipt": {
			const deadPeerId = ctx.replayedDeadIds.get(frame.receipt.id);
			if (deadPeerId !== undefined) {
				if (settleRouted(deadPeerId, ctx.leadId, frame.receipt, ctx.root, "lead")) {
					ctx.replayedDeadIds.delete(frame.receipt.id);
				}
				return;
			}
			ctx.pump.receipt(frame.receipt);
			return;
		}
		case "error": {
			if (frame.ref === undefined) return;
			const waiter = ctx.stageWaiters.get(frame.ref);
			if (waiter === undefined) return;
			ctx.stageWaiters.delete(frame.ref);
			waiter.reject(new Error(`${ctx.pin.hostId} refused the launch: ${frame.reason}`));
		}
	}
}

function handleLeadDrop(
	ctx: LeadRelayCtx,
	proc: ChildProcessWithoutNullStreams,
	reason: string,
	terminal: boolean,
): void {
	if (ctx.child !== proc) return;
	ctx.child = null;
	ctx.ready = false;
	ctx.challenge = "";
	ctx.leadNonce = "";
	ctx.activePairs.clear();
	ctx.openingPeers.clear();
	ctx.pump.reset();
	proc.kill();
	ctx.problem = reason;

	if (terminal) {
		ctx.fenceAndStop(reason, true);
		return;
	}
	for (const sub of ctx.watchSubs.values()) {
		if (sub.latest !== null && sub.seconds > 0 && Date.now() < sub.deadlineMs) {
			sub.onSnapshot(sub.latest, true);
		}
	}
	rejectRelayWaiters(ctx, reason, false);
	if (pruneExpiredRelayLaunches(ctx, Date.now())) ctx.saveBestEffort();

	const reg = ctx.checkRegistration();
	if (!reg.ok) {
		ctx.fenceAndStop(reg.reason, true);
		return;
	}
	if (!isRelayWanted(ctx)) {
		ctx.handle.stop(reason);
		return;
	}
	redialLater(ctx);
}

function redialLater(ctx: LeadRelayCtx): void {
	if (ctx.retry !== null) clearTimeout(ctx.retry);
	ctx.retry = setTimeout(() => void ctx.connect(true), ctx.delay);
	ctx.retry.unref();
	ctx.delay = Math.min(ctx.delay * 2, RECONNECT_MAX_MS);
}

async function connectLeadProcess(ctx: LeadRelayCtx, redial: boolean): Promise<void> {
	if (ctx.stopped || ctx.child !== null) return;
	const regBefore = ctx.checkRegistration();
	if (!regBefore.ok) {
		ctx.fenceAndStop(regBefore.reason, true);
		return;
	}
	let args: string[];
	let dispatch: typeof import("../dispatch/index.js");
	try {
		dispatch = await import("../dispatch/index.js");
		if (redial && Date.now() < ctx.refusedUntil && !(await dispatch.sharedLoginOpen(regBefore.endpoint))) {
			if (!ctx.stopped && ctx.child === null) redialLater(ctx);
			return;
		}
		const regAfter = ctx.checkRegistration();
		if (!regAfter.ok) {
			ctx.fenceAndStop(regAfter.reason, true);
			return;
		}
		const entry = regAfter.endpoint.pancodeEntry?.trim() || DEFAULT_PANCODE_ENTRY;
		// The relay dials again when its ssh ends, so ssh has to notice a silent loss.
		args = dispatch.buildOwnSshArgs(regAfter.endpoint, `${entry} --mail`);
	} catch (err) {
		ctx.problem = err instanceof Error ? err.message : String(err);
		rejectRelayWaiters(ctx, ctx.problem, true);
		ctx.retireIfUnwanted();
		return;
	}
	if (ctx.stopped || ctx.child !== null) return;
	if (ctx.retry !== null) clearTimeout(ctx.retry);
	ctx.retry = null;
	ctx.generation += 1;
	const gen = ctx.generation;
	const nonce = randomBytes(32).toString("hex");
	const proc = spawn("ssh", args, { env: process.env, windowsHide: true });
	ctx.child = proc;
	let stderr = "";
	let greeted = false;
	const greet = setTimeout(() => {
		if (!greeted) {
			handleLeadDrop(
				ctx,
				proc,
				`fleet host ${ctx.pin.hostId} did not answer the mail relay v${RELAY_PROTOCOL} hello; update it: ${ctx.fix}`,
				false,
			);
		}
	}, HELLO_WAIT_MS);
	greet.unref();

	const read = relayLineReader(
		(line) => {
			if (ctx.child !== proc || gen !== ctx.generation) return;
			const frame = parseRelayFrame(line);
			if (!greeted) {
				clearTimeout(greet);
				if (frame === null || frame.t !== "hello") {
					handleLeadDrop(
						ctx,
						proc,
						`fleet host ${ctx.pin.hostId} does not speak mail relay protocol v${RELAY_PROTOCOL}; update it: ${ctx.fix}`,
						true,
					);
					return;
				}
				if (frame.proto !== RELAY_PROTOCOL) {
					handleLeadDrop(
						ctx,
						proc,
						`mail relay protocol mismatch with ${ctx.pin.hostId} (local v${RELAY_PROTOCOL}, remote v${frame.proto}); update it: ${ctx.fix}`,
						true,
					);
					return;
				}
				if (frame.challenge === undefined) {
					handleLeadDrop(ctx, proc, `fleet host ${ctx.pin.hostId} omitted handshake challenge; update it: ${ctx.fix}`, true);
					return;
				}
				greeted = true;
				ctx.leadNonce = nonce;
				ctx.challenge = frame.challenge;
				ctx.ready = true;
				ctx.problem = null;
				ctx.delay = RECONNECT_INITIAL_MS;
				ctx.lastActivityMs = Date.now();
				ctx.keep();
				if (ctx.stopped) return;
				for (const waiter of [...ctx.readyWaiters]) {
					ctx.readyWaiters.delete(waiter);
					waiter.resolve();
				}
				for (const launch of ctx.launches.values()) ctx.send({ t: "launch", record: launch });
				reopenExistingLeadRoutes(ctx);
				resubscribeLeadWatches(ctx);
				ctx.pump.tick();
				return;
			}
			if (frame === null) {
				handleLeadDrop(ctx, proc, `fleet host ${ctx.pin.hostId} sent an invalid mail relay frame`, false);
				return;
			}
			try {
				handleLeadFrame(ctx, frame, gen);
			} catch {
				// Transient local I/O error retried next tick.
			}
		},
		() => handleLeadDrop(ctx, proc, `fleet host ${ctx.pin.hostId} sent an oversized mail relay frame`, false),
	);
	proc.stdout.on("data", read);
	proc.stderr.on("data", (chunk: Buffer) => {
		stderr = `${stderr}${chunk.toString("utf8")}`.slice(-STDERR_TAIL_MAX);
	});
	proc.stdin.on("error", () => undefined);
	proc.on("error", (err) => handleLeadDrop(ctx, proc, `ssh to ${ctx.pin.hostId} failed: ${err.message}`, false));
	proc.on("close", async (code) => {
		clearTimeout(greet);
		if (!greeted && dispatch.isRefusedLogin(code, stderr)) {
			ctx.refusedUntil = Date.now() + REFUSED_LOGIN_WAIT_MS;
			const own = args.includes("ControlPath=none");
			if (own && (await dispatch.sharedLoginOpen(regBefore.endpoint)) && ctx.child === proc) {
				ctx.child = null;
				return void ctx.connect();
			}
		}
		const tail = stderr.replace(/\p{Cc}+/gu, " ").trim();
		const detail = tail.length > 0 ? tail : `exit ${code ?? "by signal"}`;
		const terminal = !greeted && code !== null && code !== 255;
		handleLeadDrop(
			ctx,
			proc,
			greeted
				? `the mail relay to ${ctx.pin.hostId} dropped: ${detail}`
				: code === 255
					? `ssh to ${ctx.pin.hostId} failed: ${detail}`
					: `fleet host ${ctx.pin.hostId} runs no mail relay v${RELAY_PROTOCOL} (${detail}); update it: ${ctx.fix}`,
			terminal,
		);
	});
	proc.stdin.write(
		`${JSON.stringify({ t: "hello", proto: RELAY_PROTOCOL, lead: ctx.lead, leadNonce: nonce } satisfies RelayFrame)}\n`,
	);
}

function waitUntilRelayReady(ctx: LeadRelayCtx, timeoutMs: number, signal?: AbortSignal): Promise<void> {
	const reg = ctx.checkRegistration();
	if (!reg.ok) {
		ctx.fenceAndStop(reg.reason, true);
		return Promise.reject(new Error(reg.reason));
	}
	if (ctx.stopped) return Promise.reject(new Error(ctx.problem ?? `mail relay to ${ctx.pin.hostId} is stopped`));
	if (ctx.ready) return Promise.resolve();
	if (signal?.aborted === true) return Promise.reject(new Error("aborted"));
	return new Promise<void>((resolve, reject) => {
		const onAbort = (): void => {
			ctx.readyWaiters.delete(entry);
			clearTimeout(entry.timer);
			reject(new Error("aborted"));
		};
		const entry = {
			resolve: () => {
				signal?.removeEventListener("abort", onAbort);
				clearTimeout(entry.timer);
				resolve();
			},
			reject: (err: Error) => {
				signal?.removeEventListener("abort", onAbort);
				clearTimeout(entry.timer);
				reject(err);
			},
			timer: setTimeout(() => {
				ctx.readyWaiters.delete(entry);
				signal?.removeEventListener("abort", onAbort);
				reject(
					new Error(ctx.problem ?? `fleet host ${ctx.pin.hostId} did not answer in ${Math.round(timeoutMs / 1000)} s`),
				);
			}, timeoutMs),
		};
		entry.timer.unref();
		ctx.readyWaiters.add(entry);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (ctx.child === null) void ctx.connect();
	});
}

function startRelay(leadId: string, initialPin: HostPin, pending: LaunchRecord[], root: string): RelayHandle {
	const lead = sessionAddress(leadId);
	const key = `${leadId}\n${initialPin.hostId}`;
	const ctx: LeadRelayCtx = {
		leadId,
		lead,
		pin: initialPin,
		key,
		root,
		fix: `pancode fleet hosts install ${initialPin.hostId} --yes`,
		launches: new Map(pending.map((launch) => [launch.token, launch])),
		stageWaiters: new Map(),
		readyWaiters: new Set(),
		listWaiters: new Map(),
		openWaiters: new Map(),
		watchSubs: new Map(),
		activePairs: new Map(),
		openingPeers: new Set(),
		replayedDeadIds: new Map(),
		child: null,
		ready: false,
		stopped: false,
		generation: 0,
		leadNonce: "",
		challenge: "",
		delay: RECONNECT_INITIAL_MS,
		refusedUntil: 0,
		retry: null,
		problem: null,
		lastActivityMs: Date.now(),
		kept: 0,
		lastSweep: 0,
		pump: undefined as unknown as RelayPump,
		handle: undefined as unknown as RelayHandle,
		timer: undefined as unknown as NodeJS.Timeout,
		checkRegistration() {
			const reg = registeredEndpoint(initialPin.hostId);
			if (!reg.ok) return reg;
			if (reg.value.pin.endpointHash !== initialPin.endpointHash) {
				return {
					ok: false,
					reason: `fleet host "${initialPin.hostId}" registration changed; stopping previous relay generation`,
				};
			}
			return { ok: true, endpoint: reg.value.endpoint };
		},
		leadRoutes() {
			return mailRoutes(root).filter(
				(route) =>
					route.side === "lead" &&
					route.local === lead &&
					route.hostId === initialPin.hostId &&
					route.endpointHash === initialPin.endpointHash,
			);
		},
		save() {
			writeRelayRecord(leadId, initialPin.hostId, { v: 2, pin: initialPin, launches: [...ctx.launches.values()] }, root);
		},
		saveBestEffort() {
			try {
				ctx.save();
			} catch {
				// Best-effort persist.
			}
		},
		send(frame) {
			if (!ctx.ready || ctx.stopped || ctx.child === null || ctx.child.stdin.destroyed) return false;
			const reg = ctx.checkRegistration();
			if (!reg.ok) {
				ctx.fenceAndStop(reg.reason, true);
				return false;
			}
			ctx.child.stdin.write(`${JSON.stringify(frame)}\n`);
			ctx.lastActivityMs = Date.now();
			return true;
		},
		fenceAndStop(reason, settleQueued) {
			if (settleQueued) fenceHostState(leadId, initialPin.hostId, reason, root);
			ctx.handle.stop(reason);
		},
		retireIfUnwanted() {
			if (ctx.stopped || isRelayWanted(ctx)) return;
			if (Date.now() - ctx.lastActivityMs < IDLE_RETIRE_MS && ctx.ready) return;
			ctx.handle.stop(`idle mail relay to ${initialPin.hostId} retired`);
		},
		keep() {
			const now = Date.now();
			ctx.kept = now;
			const expired = pruneExpiredRelayLaunches(ctx, now);
			if (!isRelayWanted(ctx)) {
				if (expired) ctx.saveBestEffort();
				ctx.retireIfUnwanted();
				return;
			}
			try {
				const active = ctx.leadRoutes().filter((route) => ctx.activePairs.has(addressedSession(route.peer)));
				touchMailRoutes(active, root);
				if (ctx.launches.size > 0 || ctx.leadRoutes().length > 0) ctx.save();
			} catch {
				// Retried later.
			}
		},
		async openPairInternal(to, kind, secret, signal) {
			await waitUntilRelayReady(ctx, OP_WAIT_MS, signal);
			const reg = ctx.checkRegistration();
			if (!reg.ok) {
				ctx.fenceAndStop(reg.reason, true);
				throw new Error(reg.reason);
			}
			const q = randomUUID();
			const nonce = ctx.leadNonce;
			const challenge = ctx.challenge;
			const proof = computeOpenProof(secret, kind, "lead->host", nonce, challenge, lead, to);
			return new Promise<MailRoute>((resolve, reject) => {
				const onAbort = (): void => {
					ctx.openWaiters.delete(q);
					clearTimeout(waiter.timer);
					reject(new Error("aborted"));
				};
				const waiter: PendingOpenWaiter = {
					to,
					kind,
					secret,
					leadNonce: nonce,
					challenge,
					resolve: (route) => {
						signal?.removeEventListener("abort", onAbort);
						resolve(route);
					},
					reject: (err) => {
						signal?.removeEventListener("abort", onAbort);
						reject(err);
					},
					timer: setTimeout(() => {
						ctx.openWaiters.delete(q);
						signal?.removeEventListener("abort", onAbort);
						reject(new Error(`fleet host ${initialPin.hostId} did not open session ${to} in time`));
					}, OP_WAIT_MS),
				};
				waiter.timer.unref();
				ctx.openWaiters.set(q, waiter);
				signal?.addEventListener("abort", onAbort, { once: true });
				if (!ctx.send({ t: "open", q, to, kind, proof })) {
					ctx.openWaiters.delete(q);
					clearTimeout(waiter.timer);
					signal?.removeEventListener("abort", onAbort);
					reject(new Error(ctx.problem ?? `mail relay to ${initialPin.hostId} is not connected`));
				}
			});
		},
		connect: (redial = false) => connectLeadProcess(ctx, redial),
	};

	ctx.pump = createRelayPump({
		root,
		side: "lead",
		pairs: () => {
			const now = Date.now();
			const result: Array<{ localId: string; peerId: string; hostId: string; endpointHash: string }> = [];
			for (const pair of ctx.activePairs.values()) {
				if (pair.kind === "peer" && pair.peerLeaseExpiresAt <= now) {
					triggerLeadPeerRenewal(ctx, pair.peer);
					continue;
				}
				result.push({
					localId: leadId,
					peerId: pair.peerId,
					hostId: initialPin.hostId,
					endpointHash: initialPin.endpointHash,
				});
			}
			return result;
		},
		send: (frame) => ctx.send(frame),
		canSend: () => !ctx.stopped && ctx.ready && ctx.child !== null && !ctx.child.stdin.destroyed,
	});

	ctx.handle = {
		pin: initialPin,
		stage(record) {
			const reg = ctx.checkRegistration();
			if (!reg.ok) {
				ctx.fenceAndStop(reg.reason, true);
				return Promise.reject(new Error(reg.reason));
			}
			if (record.first !== undefined) return Promise.reject(new Error("remote launch staging carries metadata only"));
			ctx.launches.set(record.token, record);
			ctx.save();
			return new Promise<void>((resolve, reject) => {
				const wait = setTimeout(() => {
					ctx.stageWaiters.delete(record.token);
					ctx.launches.delete(record.token);
					reject(
						new Error(ctx.problem ?? `fleet host ${initialPin.hostId} did not stage the launch in ${STAGE_WAIT_MS / 1000} s`),
					);
					ctx.saveBestEffort();
					ctx.retireIfUnwanted();
				}, STAGE_WAIT_MS);
				wait.unref();
				ctx.stageWaiters.set(record.token, {
					resolve() {
						clearTimeout(wait);
						resolve();
					},
					reject(error) {
						clearTimeout(wait);
						ctx.launches.delete(record.token);
						reject(error);
						ctx.saveBestEffort();
						ctx.retireIfUnwanted();
					},
				});
				if (ctx.ready) {
					ctx.send({ t: "launch", record });
					return;
				}
				if (ctx.child === null) void ctx.connect();
			});
		},
		async list(signal) {
			await waitUntilRelayReady(ctx, OP_WAIT_MS, signal);
			const reg = ctx.checkRegistration();
			if (!reg.ok) {
				ctx.fenceAndStop(reg.reason, true);
				throw new Error(reg.reason);
			}
			const hooks = leadHooks.get(leadId);
			const workspaceKey = hooks?.getWorkspaceKey() ?? null;
			const peerProof =
				workspaceKey !== null ? computePeerListProof(workspaceKey, ctx.leadNonce, ctx.challenge, lead) : undefined;
			const childTokens = hooks?.getChildTokens(initialPin.hostId);
			const childProofs: Record<SessionAddress, string> = {};
			let childCount = 0;
			if (childTokens !== undefined) {
				for (const [childAddr, token] of childTokens) {
					if (childCount >= 128) break;
					childProofs[childAddr] = computeChildListProof(token, ctx.leadNonce, ctx.challenge, lead, childAddr);
					childCount += 1;
				}
			}
			const q = randomUUID();
			return new Promise<RemoteSessionCard[]>((resolve, reject) => {
				const onAbort = (): void => {
					ctx.listWaiters.delete(q);
					clearTimeout(waiter.timer);
					reject(new Error("aborted"));
				};
				const waiter: PendingListWaiter = {
					expectedPart: 0,
					rows: [],
					resolve: (rows) => {
						signal?.removeEventListener("abort", onAbort);
						resolve(rows);
					},
					reject: (err) => {
						signal?.removeEventListener("abort", onAbort);
						reject(err);
					},
					timer: setTimeout(() => {
						ctx.listWaiters.delete(q);
						signal?.removeEventListener("abort", onAbort);
						reject(new Error(`fleet host ${initialPin.hostId} did not answer discovery in time`));
					}, OP_WAIT_MS),
				};
				waiter.timer.unref();
				ctx.listWaiters.set(q, waiter);
				signal?.addEventListener("abort", onAbort, { once: true });
				if (
					!ctx.send({
						t: "list",
						q,
						...(peerProof !== undefined ? { peerProof } : {}),
						...(childCount > 0 ? { childProofs } : {}),
					})
				) {
					ctx.listWaiters.delete(q);
					clearTimeout(waiter.timer);
					signal?.removeEventListener("abort", onAbort);
					reject(new Error(ctx.problem ?? `mail relay to ${initialPin.hostId} is not connected`));
				}
			});
		},
		openPair: (to, kind, secret, signal) => ctx.openPairInternal(to, kind, secret, signal),
		async watch(to, launchToken, seconds, onSnapshot, signal) {
			const clamped = Math.max(0, Math.min(60, Math.floor(seconds)));
			await waitUntilRelayReady(ctx, OP_WAIT_MS, signal);
			const reg = ctx.checkRegistration();
			if (!reg.ok) {
				ctx.fenceAndStop(reg.reason, true);
				throw new Error(reg.reason);
			}
			const q = randomUUID();
			const deadlineMs = Date.now() + (clamped === 0 ? OP_WAIT_MS : clamped * 1_000 + 2_000);
			const proof = computeWatchProof(launchToken, ctx.leadNonce, ctx.challenge, lead, to, q);
			return new Promise((resolve, reject) => {
				const finishSub = (result: { view: SessionView | null; endCode: string; stale: boolean }): void => {
					ctx.watchSubs.delete(sub.q);
					clearTimeout(sub.timer);
					if (sub.onAbort) signal?.removeEventListener("abort", sub.onAbort);
					resolve(result);
					ctx.retireIfUnwanted();
				};
				const onAbort = (): void => {
					if (ctx.ready) ctx.send({ t: "unwatch", q: sub.q });
					finishSub({ view: sub.latest, endCode: "unwatched", stale: false });
				};
				const sub: PendingWatchSub = {
					q,
					to,
					launchToken,
					deadlineMs,
					seconds: clamped,
					onSnapshot,
					latest: null,
					seq: 0,
					expectedPart: 0,
					accView: null,
					...(signal !== undefined ? { signal } : {}),
					resolve,
					reject,
					onAbort,
					timer: setTimeout(
						() => {
							if (ctx.ready) ctx.send({ t: "unwatch", q: sub.q });
							if (sub.latest !== null) finishSub({ view: sub.latest, endCode: "done", stale: !ctx.ready });
							else {
								ctx.watchSubs.delete(sub.q);
								if (sub.onAbort) signal?.removeEventListener("abort", sub.onAbort);
								reject(new Error(`watch on ${to}@${initialPin.hostId} timed out before a snapshot arrived`));
							}
						},
						Math.max(OP_WAIT_MS, clamped * 1_000 + 5_000),
					),
				};
				sub.timer.unref();
				ctx.watchSubs.set(q, sub);
				signal?.addEventListener("abort", onAbort, { once: true });
				if (!ctx.send({ t: "watch", q, to, seconds: clamped, proof })) {
					ctx.watchSubs.delete(q);
					clearTimeout(sub.timer);
					signal?.removeEventListener("abort", onAbort);
					reject(new Error(ctx.problem ?? `mail relay to ${initialPin.hostId} is not connected`));
				}
			});
		},
		nudgePump() {
			if (ctx.ready) ctx.pump.tick();
		},
		stop(reason) {
			if (ctx.stopped) return;
			ctx.stopped = true;
			ctx.generation += 1;
			clearInterval(ctx.timer);
			if (ctx.retry !== null) {
				clearTimeout(ctx.retry);
				ctx.retry = null;
			}
			if (relays.get(key) === ctx.handle) relays.delete(key);
			rejectRelayWaiters(ctx, reason ?? `the mail relay to ${initialPin.hostId} stopped`, true);
			ctx.activePairs.clear();
			const proc = ctx.child;
			ctx.child = null;
			ctx.ready = false;
			proc?.stdin.end();
			proc?.kill();
		},
	};

	ctx.timer = setInterval(() => {
		if (ctx.stopped) return;
		const reg = ctx.checkRegistration();
		if (!reg.ok) {
			ctx.fenceAndStop(reg.reason, true);
			return;
		}
		const now = Date.now();
		if (now - ctx.lastSweep > SWEEP_MS) {
			ctx.lastSweep = now;
			try {
				sweepMailRoutes(root);
			} catch {
				// Housekeeping only.
			}
		}
		if (!isRelayWanted(ctx)) {
			ctx.retireIfUnwanted();
			return;
		}
		if (!ctx.ready) return;
		try {
			if (now - ctx.kept > KEEP_MS) ctx.keep();
			if (ctx.stopped) return;
			for (const pair of ctx.activePairs.values()) {
				if (pair.kind === "peer" && pair.peerLeaseExpiresAt - now <= 10_000) {
					triggerLeadPeerRenewal(ctx, pair.peer);
				}
			}
			ctx.pump.tick();
		} catch {
			// Retried next tick.
		}
	}, RELAY_TICK_MS);
	ctx.timer.unref();
	void ctx.connect();
	return ctx.handle;
}

function ensureRelay(
	root: string,
	leadId: string,
	hostId: string,
): { ok: true; relay: RelayHandle } | { ok: false; reason: string } {
	const reg = registeredEndpoint(hostId);
	const key = `${leadId}\n${hostId}`;
	const existing = relays.get(key);
	if (!reg.ok) {
		if (existing !== undefined) {
			relays.delete(key);
			existing.stop(reg.reason);
		}
		fenceHostState(leadId, hostId, reg.reason, root);
		return reg;
	}
	if (existing !== undefined) {
		if (existing.pin.endpointHash === reg.value.pin.endpointHash) return { ok: true, relay: existing };
		relays.delete(key);
		const reason = `fleet host "${hostId}" registration changed; stopping previous relay generation`;
		existing.stop(reason);
		fenceHostState(leadId, hostId, reason, root);
	}
	const saved = loadSavedRelay(leadId, hostId, reg.value.pin, root);
	const relay = startRelay(leadId, reg.value.pin, saved?.launches ?? [], root);
	relays.set(key, relay);
	return { ok: true, relay };
}

/** Stage launch metadata on a user-registered fleet host (rejecting unregistered or mismatched caller endpoints). */
export async function stageHostLaunch(
	leadId: string,
	endpoint: RelayEndpoint,
	record: LaunchRecord,
	root: string,
): Promise<HostPin> {
	const checked = normalizeRelayEndpoint(endpoint);
	if (checked === null)
		throw new Error(`fleet host "${endpoint.id}" cannot carry agent mail: its endpoint is malformed`);
	const reg = registeredEndpoint(checked.id);
	if (!reg.ok) throw new Error(reg.reason);
	if (!endpointsMatch(checked, reg.value.endpoint)) {
		throw new Error(`fleet host "${checked.id}" endpoint does not match user settings (fleet.hosts)`);
	}
	const ensured = ensureRelay(root, leadId, checked.id);
	if (!ensured.ok) throw new Error(ensured.reason);
	await ensured.relay.stage(record);
	return reg.value.pin;
}

/** Discover allowed (direct child or verified same-workspace peer) sessions on a registered fleet host. */
export async function discoverRemoteSessions(
	leadId: string,
	hostId: string,
	root: string,
	signal?: AbortSignal,
): Promise<RemoteSessionCard[]> {
	const ensured = ensureRelay(root, leadId, hostId);
	if (!ensured.ok) throw new Error(ensured.reason);
	return ensured.relay.list(signal);
}

/** Open and verify a cross-host pair (`launch` or `peer`) on a registered fleet host. */
export async function openRemotePair(
	leadId: string,
	hostId: string,
	to: SessionAddress,
	kind: RelayPairKind,
	secret: string,
	root: string,
	signal?: AbortSignal,
): Promise<MailRoute> {
	const ensured = ensureRelay(root, leadId, hostId);
	if (!ensured.ok) throw new Error(ensured.reason);
	return ensured.relay.openPair(to, kind, secret, signal);
}

/** Watch one verified direct child's tasks and active tool on a registered fleet host. */
export async function watchRemoteSession(
	leadId: string,
	hostId: string,
	to: SessionAddress,
	launchToken: string,
	seconds: number,
	onSnapshot: (view: SessionView, stale?: boolean) => void,
	root: string,
	signal?: AbortSignal,
): Promise<{ view: SessionView | null; endCode: string; stale: boolean }> {
	const ensured = ensureRelay(root, leadId, hostId);
	if (!ensured.ok) throw new Error(ensured.reason);
	return ensured.relay.watch(to, launchToken, seconds, onSnapshot, signal);
}

/** Ensure the lead's relay to a registered fleet host is running and nudge its outbox pump. */
export function ensureHostRelay(
	leadId: string,
	hostId: string,
	root: string,
): { ok: true } | { ok: false; reason: string } {
	const ensured = ensureRelay(root, leadId, hostId);
	if (!ensured.ok) return ensured;
	ensured.relay.nudgePump();
	return { ok: true };
}

/** Nudge an active relay pump after enqueuing a routed envelope. */
export function nudgeHostRelay(leadId: string, hostId: string): void {
	relays.get(`${leadId}\n${hostId}`)?.nudgePump();
}

/** At boot: verify registrations, settle invalidated backlog, and resume valid relays for this lead. */
export function resumeMailRelays(leadId: string, root: string): void {
	try {
		sweepMailRoutes(root);
	} catch {
		// Housekeeping only.
	}
	const lead = sessionAddress(leadId);
	const routeHosts = new Set<string>();
	for (const route of mailRoutes(root)) {
		if (route.side === "lead" && route.local === lead) routeHosts.add(route.hostId);
	}
	const candidates = new Set<string>([...relayHosts(leadId, root), ...routeHosts]);
	for (const hostId of candidates) {
		const reg = registeredEndpoint(hostId);
		if (!reg.ok) {
			fenceHostState(leadId, hostId, reg.reason, root);
			continue;
		}
		const saved = loadSavedRelay(leadId, hostId, reg.value.pin, root);
		const validRoutes = mailRoutes(root).filter(
			(route) =>
				route.side === "lead" &&
				route.local === lead &&
				route.hostId === hostId &&
				route.endpointHash === reg.value.pin.endpointHash,
		);
		for (const route of mailRoutes(root)) {
			if (
				route.side === "lead" &&
				route.local === lead &&
				route.hostId === hostId &&
				route.endpointHash !== reg.value.pin.endpointHash
			) {
				removeMailRoute(addressedSession(route.peer), leadId, root, "lead");
				settleOutboxPair(
					addressedSession(route.peer),
					leadId,
					`fleet host "${hostId}" registration changed; refusing queued mail`,
					root,
					"lead",
				);
			}
		}
		if ((saved === null || saved.launches.length === 0) && validRoutes.length === 0) {
			if (saved === null) removeRelayRecord(leadId, hostId, root);
			continue;
		}
		void ensureRelay(root, leadId, hostId);
	}
}

/** Stop all active relays owned by `leadId` on session close (routes and outboxes stay on disk for next boot). */
export function closeMailRelays(leadId: string): void {
	unregisterLeadRelayHooks(leadId);
	for (const [key, relay] of [...relays]) {
		if (!key.startsWith(`${leadId}\n`)) continue;
		relays.delete(key);
		relay.stop();
	}
}
