// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Cross-host agent mail relay v2 (`src/lib/mailbox/relay.ts`): NDJSON wire frames (<= 256 KiB),
 * isolated per-pair outbox pump, authenticated local delivery with receipt-first replay, and the
 * remote host helper (`pancode worker --mail`).
 *
 * Single-pipe authentication model:
 *   - OpenSSH authenticates the operator's OS account and remote host key on the outbound pipe.
 *   - Both ends exchange random 32-byte nonces (`leadNonce` and `challenge`) in `hello`.
 *   - No wire-claimed `host`, `workspace`, `cwd`, `createdBy`, or `kin` is ever trusted.
 *   - `creator`/`child` pairs authenticate via mutual challenge-response HMAC-SHA256 over the
 *     ledger-recorded 128-bit launch token.
 *   - `peer` pairs authenticate via mutual challenge-response HMAC-SHA256 over each side's
 *     locally derived `crossHostWorkspaceKeyOf(cwd)`.
 *   - `worker --mail` stays pure `src/lib/**` (no domain imports) and bridges to local running
 *     sessions solely via owner-fenced control requests (`control.ts`).
 */
import { randomBytes } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { isRecord } from "../../core/type-guards.js";
import { listLiveSessions, ownerOnThisHost } from "../heartbeat/heartbeat.js";
import { sendControlRequest } from "./control.js";
import {
	addressedSession,
	type Envelope,
	isSessionAddress,
	type LaunchRecord,
	type MailReceipt,
	parseEnvelope,
	parseLaunchRecord,
	parseMailReceipt,
	type SessionAddress,
	sessionAddress,
} from "./envelope.js";
import {
	awaitReceipt,
	expectRoutedLaunch,
	isMailboxOwnerAlive,
	isSafeMailboxId,
	launchedSession,
	type MailRouteSide,
	mailboxRoot,
	mailRoute,
	markRoutedOutboxAttempted,
	postRelayedEnvelope,
	RETURN_ROUTE_HOST_ID,
	type RelayedProvenance,
	readMailboxOwner,
	readReceipt,
	routedLaunches,
	routedOutboxForPair,
	settleRouted,
	settleRoutedLaunch,
	stageLaunch,
	sweepMailRoutes,
	touchMailRoutes,
	UNCONFIRMED_DELIVERY_REASON,
	writeMailRoute,
} from "./store.js";
import {
	chunkRowsByBytes,
	parseRemoteSessionCard,
	parseSessionView,
	type RemoteSessionCard,
	type SessionView,
	sessionViewSignature,
	WATCH_CHUNK_MAX_BYTES,
	WATCH_MAX_LIST_CARDS,
} from "./watch.js";

/** Bumped to v3 for the `routes` mail and a launch record's team table, which a v2 end cannot parse (#99). */
export const RELAY_PROTOCOL = 3;
const RELAY_LINE_MAX_BYTES = 256 * 1024;
/** How often an end pumps its outbox and pending launch claims. */
export const RELAY_TICK_MS = 500;
/** Resend interval for an unanswered envelope or claim. */
const RELAY_RESEND_MS = 20_000;
/** How long `deliverRelayed` waits for local admission before leaving retries to the sender. */
const RELAY_ADMISSION_WAIT_MS = 15_000;
/** How often active routes are touched so the 7-day sweep keeps them alive. */
const RELAY_KEEP_MS = 60 * 60 * 1000;
/** Periodic housekeeping interval for settling expired outbox entries on the host side. */
const RELAY_SWEEP_MS = 30_000;
/** Maximum lifetime of a provisional open waiting for `confirm`. */
const PROVISIONAL_OPEN_TTL_MS = 30_000;
/** Sampling interval for live watch subscriptions. */
const WATCH_SAMPLE_MS = 1_000;
const WATCH_MAX_CONCURRENT = 16;
const LIST_FANOUT_CONCURRENCY = 8;
const LIST_MAX_LIVE_TARGETS = 128;
const MAX_CHILD_PROOFS = 128;
const MAX_CHUNK_PART = 64;

const LAUNCH_TOKEN_RE = /^[0-9a-f]{32}$/u;
const HEX_64_RE = /^[0-9a-f]{64}$/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export type RelayDenyCode = "unavailable" | "invalid";
export type RelayWatchEndCode = "done" | "unwatched" | "unavailable" | "closed";
export type RelayPairKind = "launch" | "peer";

export type RelayFrame =
	| { t: "hello"; proto: number; lead?: SessionAddress; leadNonce?: string; host?: string; challenge?: string }
	| { t: "list"; q: string; peerProof?: string; childProofs?: Record<SessionAddress, string> }
	| { t: "listed"; q: string; part: number; last: boolean; rows: RemoteSessionCard[] }
	| { t: "open"; q: string; to: SessionAddress; kind: RelayPairKind; proof: string }
	| { t: "opened"; q: string; to: SessionAddress; kind: RelayPairKind; proof: string }
	| { t: "confirm"; q: string; to: SessionAddress }
	| { t: "denied"; q: string; code: RelayDenyCode }
	| { t: "launch"; record: LaunchRecord }
	| { t: "staged"; token: string }
	| { t: "claim"; token: string; child: SessionAddress }
	| { t: "claimed"; token: string }
	| { t: "mail"; env: Envelope }
	| { t: "receipt"; receipt: MailReceipt }
	| { t: "watch"; q: string; to: SessionAddress; seconds: number; proof: string }
	| { t: "snapshot"; q: string; to: SessionAddress; seq: number; part: number; last: boolean; view: SessionView }
	| { t: "unwatch"; q: string }
	| { t: "end"; q: string; code: RelayWatchEndCode }
	| { t: "error"; reason: string; ref?: string };

function onlyKeys(record: Record<string, unknown>, allowed: ReadonlyArray<string>): boolean {
	for (const key of Object.keys(record)) {
		if (key !== "t" && !allowed.includes(key)) return false;
	}
	return true;
}

function parseChildProofs(value: unknown): Record<SessionAddress, string> | null {
	if (!isRecord(value)) return null;
	const entries = Object.entries(value);
	if (entries.length > MAX_CHILD_PROOFS) return null;
	const out: Record<SessionAddress, string> = {};
	for (const [key, proof] of entries) {
		if (!isSessionAddress(key) || typeof proof !== "string" || !HEX_64_RE.test(proof)) return null;
		out[key] = proof;
	}
	return out;
}

/** Strict parser for one NDJSON line off the v2 relay wire; returns null for any malformed frame. */
export function parseRelayFrame(line: string): RelayFrame | null {
	if (Buffer.byteLength(line, "utf8") > RELAY_LINE_MAX_BYTES) return null;
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(value) || typeof value.t !== "string") return null;

	const token = typeof value.token === "string" && LAUNCH_TOKEN_RE.test(value.token) ? value.token : null;
	const q = typeof value.q === "string" && UUID_RE.test(value.q) ? value.q : null;

	switch (value.t) {
		case "hello": {
			if (!onlyKeys(value, ["proto", "lead", "leadNonce", "host", "challenge"])) return null;
			if (typeof value.proto !== "number" || !Number.isSafeInteger(value.proto) || value.proto < 1) return null;
			const lead =
				value.lead === undefined
					? undefined
					: typeof value.lead === "string" && isSessionAddress(value.lead)
						? value.lead
						: null;
			const leadNonce =
				value.leadNonce === undefined
					? undefined
					: typeof value.leadNonce === "string" && HEX_64_RE.test(value.leadNonce)
						? value.leadNonce
						: null;
			const host =
				value.host === undefined
					? undefined
					: typeof value.host === "string" && value.host.length > 0 && value.host.length <= 255
						? value.host
						: null;
			const challenge =
				value.challenge === undefined
					? undefined
					: typeof value.challenge === "string" && HEX_64_RE.test(value.challenge)
						? value.challenge
						: null;
			if (lead === null || leadNonce === null || host === null || challenge === null) return null;
			return {
				t: "hello",
				proto: value.proto,
				...(lead !== undefined ? { lead } : {}),
				...(leadNonce !== undefined ? { leadNonce } : {}),
				...(host !== undefined ? { host } : {}),
				...(challenge !== undefined ? { challenge } : {}),
			};
		}
		case "list": {
			if (!onlyKeys(value, ["q", "peerProof", "childProofs"]) || q === null) return null;
			const peerProof =
				value.peerProof === undefined
					? undefined
					: typeof value.peerProof === "string" && HEX_64_RE.test(value.peerProof)
						? value.peerProof
						: null;
			if (peerProof === null) return null;
			const childProofs = value.childProofs === undefined ? undefined : parseChildProofs(value.childProofs);
			if (childProofs === null) return null;
			return {
				t: "list",
				q,
				...(peerProof !== undefined ? { peerProof } : {}),
				...(childProofs !== undefined ? { childProofs } : {}),
			};
		}
		case "listed": {
			if (!onlyKeys(value, ["q", "part", "last", "rows"]) || q === null) return null;
			if (typeof value.part !== "number" || !Number.isInteger(value.part) || value.part < 0 || value.part > MAX_CHUNK_PART)
				return null;
			if (typeof value.last !== "boolean" || !Array.isArray(value.rows) || value.rows.length > WATCH_MAX_LIST_CARDS)
				return null;
			const rows: RemoteSessionCard[] = [];
			for (const entry of value.rows) {
				const card = parseRemoteSessionCard(entry);
				if (card === null) return null;
				rows.push(card);
			}
			return { t: "listed", q, part: value.part, last: value.last, rows };
		}
		case "open":
		case "opened": {
			if (!onlyKeys(value, ["q", "to", "kind", "proof"]) || q === null) return null;
			if (typeof value.to !== "string" || !isSessionAddress(value.to)) return null;
			if (value.kind !== "launch" && value.kind !== "peer") return null;
			if (typeof value.proof !== "string" || !HEX_64_RE.test(value.proof)) return null;
			return { t: value.t, q, to: value.to, kind: value.kind, proof: value.proof };
		}
		case "confirm": {
			if (!onlyKeys(value, ["q", "to"]) || q === null) return null;
			if (typeof value.to !== "string" || !isSessionAddress(value.to)) return null;
			return { t: "confirm", q, to: value.to };
		}
		case "denied": {
			if (!onlyKeys(value, ["q", "code"]) || q === null) return null;
			if (value.code !== "unavailable" && value.code !== "invalid") return null;
			return { t: "denied", q, code: value.code };
		}
		case "launch": {
			if (!onlyKeys(value, ["record"])) return null;
			const record = parseLaunchRecord(value.record);
			return record === null ? null : { t: "launch", record };
		}
		case "staged":
			return onlyKeys(value, ["token"]) && token !== null ? { t: "staged", token } : null;
		case "claimed":
			return onlyKeys(value, ["token"]) && token !== null ? { t: "claimed", token } : null;
		case "claim":
			return onlyKeys(value, ["token", "child"]) &&
				token !== null &&
				typeof value.child === "string" &&
				isSessionAddress(value.child)
				? { t: "claim", token, child: value.child }
				: null;
		case "mail": {
			if (!onlyKeys(value, ["env"])) return null;
			const parsed = parseEnvelope(value.env);
			return parsed.ok ? { t: "mail", env: parsed.value } : null;
		}
		case "receipt": {
			if (!onlyKeys(value, ["receipt"])) return null;
			const receipt = parseMailReceipt(value.receipt);
			return receipt === null ? null : { t: "receipt", receipt };
		}
		case "watch": {
			if (!onlyKeys(value, ["q", "to", "seconds", "proof"]) || q === null) return null;
			if (typeof value.to !== "string" || !isSessionAddress(value.to)) return null;
			if (typeof value.seconds !== "number" || !Number.isInteger(value.seconds) || value.seconds < 0 || value.seconds > 60)
				return null;
			if (typeof value.proof !== "string" || !HEX_64_RE.test(value.proof)) return null;
			return { t: "watch", q, to: value.to, seconds: value.seconds, proof: value.proof };
		}
		case "snapshot": {
			if (!onlyKeys(value, ["q", "to", "seq", "part", "last", "view"]) || q === null) return null;
			if (typeof value.to !== "string" || !isSessionAddress(value.to)) return null;
			if (typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 1) return null;
			if (typeof value.part !== "number" || !Number.isInteger(value.part) || value.part < 0 || value.part > MAX_CHUNK_PART)
				return null;
			if (typeof value.last !== "boolean") return null;
			const view = parseSessionView(value.view);
			if (view === null || view.address !== value.to) return null;
			return { t: "snapshot", q, to: value.to, seq: value.seq, part: value.part, last: value.last, view };
		}
		case "unwatch":
			return onlyKeys(value, ["q"]) && q !== null ? { t: "unwatch", q } : null;
		case "end": {
			if (!onlyKeys(value, ["q", "code"]) || q === null) return null;
			if (value.code !== "done" && value.code !== "unwatched" && value.code !== "unavailable" && value.code !== "closed")
				return null;
			return { t: "end", q, code: value.code };
		}
		case "error": {
			if (!onlyKeys(value, ["reason", "ref"])) return null;
			if (typeof value.reason !== "string") return null;
			if (value.ref !== undefined && (typeof value.ref !== "string" || !LAUNCH_TOKEN_RE.test(value.ref))) return null;
			return {
				t: "error",
				reason: value.reason.slice(0, 400),
				...(value.ref !== undefined ? { ref: value.ref } : {}),
			};
		}
		default:
			return null;
	}
}

/**
 * Split a byte stream into bounded NDJSON lines; invokes `onOverflow` once and stops on any oversized line.
 */
export function relayLineReader(onLine: (line: string) => void, onOverflow: () => void): (chunk: Buffer) => void {
	let pending: Buffer[] = [];
	let size = 0;
	let dead = false;
	return (chunk) => {
		let rest = chunk;
		while (!dead) {
			const end = rest.indexOf(0x0a);
			if (size + (end === -1 ? rest.length : end) > RELAY_LINE_MAX_BYTES) {
				dead = true;
				pending = [];
				onOverflow();
				return;
			}
			if (end === -1) {
				if (rest.length > 0) {
					pending.push(rest);
					size += rest.length;
				}
				return;
			}
			const line = Buffer.concat([...pending, rest.subarray(0, end)]).toString("utf8");
			pending = [];
			size = 0;
			rest = rest.subarray(end + 1);
			if (line.trim().length > 0) onLine(line);
		}
	};
}

function refusedReceipt(id: string, reason: string): MailReceipt {
	return { v: 1, id, status: "refused", reason: reason.slice(0, 400), at: new Date().toISOString() };
}

/**
 * Deliver one incoming relayed envelope strictly to a local mailbox with authenticated provenance.
 * Checks `readReceipt` BEFORE posting (and again on post failure) so an already-admitted envelope is never
 * turned into a false refusal if the receiver exited after admission. Never recursively routes!
 */
export async function deliverRelayed(
	envelope: Envelope,
	expectedPeerId: string,
	side: MailRouteSide,
	provenance: Omit<RelayedProvenance, "side">,
	root: string,
): Promise<MailReceipt | null> {
	const to = addressedSession(envelope.to);
	if (envelope.operator === true) {
		return refusedReceipt(envelope.id, "a relay carries agent mail only, never operator mail");
	}
	if (addressedSession(envelope.from) !== expectedPeerId) {
		return refusedReceipt(envelope.id, `sender ${envelope.from} does not match authenticated relay peer`);
	}
	const route = mailRoute(expectedPeerId, to, root, side);
	if (
		route === null ||
		route.side !== side ||
		route.kind !== provenance.kind ||
		route.hostId !== provenance.hostId ||
		route.endpointHash !== provenance.endpointHash
	) {
		return refusedReceipt(envelope.id, `no authenticated mail route between ${envelope.from} and ${envelope.to}`);
	}
	// Return prior durable receipt BEFORE touching the live mailbox owner check.
	const prior = readReceipt(to, envelope.id, root);
	if (prior !== null) return prior;

	const stampedProvenance: RelayedProvenance = { ...provenance, side };
	const problem = postRelayedEnvelope(envelope, stampedProvenance, root);
	if (problem !== null) {
		const late = readReceipt(to, envelope.id, root);
		if (late !== null) return late;
		return refusedReceipt(envelope.id, problem);
	}
	return awaitReceipt(to, envelope.id, RELAY_ADMISSION_WAIT_MS, root);
}

/** One active authenticated outbound pair served by `createRelayPump`. */
export interface RelayPumpPair {
	readonly localId: string;
	readonly peerId: string;
	readonly hostId: string;
	readonly endpointHash: string;
}

export interface RelayPump {
	/** Send the oldest waiting envelope for each active pair that has none in flight. */
	tick(): void;
	/** Settle the matching in-flight envelope for this connection generation. */
	receipt(receipt: MailReceipt): void;
	/** Link dropped: clear in-flight tracking without touching outbox files. */
	reset(): void;
}

/**
 * Isolated per-`(localId, peerId, hostId, endpointHash)` FIFO outbox pump.
 * Accepts receipts ONLY for this generation's matching in-flight UUID and marks `attempted: true`
 * durably before transmitting each envelope.
 */
export function createRelayPump(options: {
	root: string;
	side: MailRouteSide;
	pairs(): ReadonlyArray<RelayPumpPair>;
	send(frame: RelayFrame): boolean;
	canSend?(): boolean;
}): RelayPump {
	const { root, side } = options;
	const inflight = new Map<string, { localId: string; peerId: string; id: string; at: number }>();

	const tick = (): void => {
		const now = Date.now();
		for (const pair of options.pairs()) {
			const pairKey = `${pair.localId}\n${pair.peerId}`;
			const flying = inflight.get(pairKey);
			if (flying !== undefined && now - flying.at < RELAY_RESEND_MS) continue;
			for (const item of routedOutboxForPair(pair.peerId, pair.localId, root, side)) {
				if (item.entry === null) {
					settleRouted(pair.peerId, pair.localId, refusedReceipt(item.id, "malformed routed outbox entry"), root, side);
					continue;
				}
				const { entry } = item;
				const expiresAt = Date.parse(entry.expiresAt);
				if (!Number.isFinite(expiresAt) || expiresAt <= now) {
					const reason = entry.attempted
						? UNCONFIRMED_DELIVERY_REASON
						: `mail to session:${pair.peerId} expired before delivery to its remote host`;
					settleRouted(pair.peerId, pair.localId, refusedReceipt(item.id, reason), root, side);
					continue;
				}
				const route = mailRoute(pair.peerId, pair.localId, root, side);
				const refusal =
					entry.env.id !== item.id ||
					entry.env.from !== `session:${pair.localId}` ||
					entry.env.to !== `session:${pair.peerId}`
						? "the envelope does not match this route pair"
						: entry.env.operator === true
							? "a relay carries agent mail only, never operator mail"
							: entry.hostId !== pair.hostId || entry.endpointHash !== pair.endpointHash
								? "the envelope's route pin does not match the active relay"
								: route === null ||
										route.side !== side ||
										route.hostId !== pair.hostId ||
										route.endpointHash !== pair.endpointHash
									? `no valid mail route between ${entry.env.from} and ${entry.env.to}`
									: null;
				if (refusal !== null) {
					const finalReason = entry.attempted ? UNCONFIRMED_DELIVERY_REASON : refusal;
					settleRouted(pair.peerId, pair.localId, refusedReceipt(item.id, finalReason), root, side);
					continue;
				}
				if (options.canSend?.() === false) return;
				// Mark attempted before transmitting so a lost ACK after transmission is reported honestly.
				markRoutedOutboxAttempted(pair.peerId, pair.localId, item.id, root, side);
				if (options.send({ t: "mail", env: entry.env })) {
					inflight.set(pairKey, { localId: pair.localId, peerId: pair.peerId, id: item.id, at: Date.now() });
				}
				break;
			}
		}
	};

	return {
		tick,
		receipt(receipt) {
			for (const [pairKey, flying] of [...inflight]) {
				if (flying.id !== receipt.id) continue;
				if (settleRouted(flying.peerId, flying.localId, receipt, root, side)) {
					inflight.delete(pairKey);
				}
			}
			tick();
		},
		reset() {
			inflight.clear();
		},
	};
}

interface HostProvisionalOpen {
	to: SessionAddress;
	kind: RelayPairKind;
	returnHash: string;
	expiresAt: number;
}

interface HostActivePair {
	localId: string;
	to: SessionAddress;
	kind: RelayPairKind;
	returnHash: string;
	verifiedAt: string;
}

interface HostWatch {
	q: string;
	to: SessionAddress;
	localId: string;
	ownerToken: string;
	proof: string;
	deadlineMs: number;
	seq: number;
	lastSig: string | null;
	sampling: boolean;
	timer: NodeJS.Timeout | null;
}

function sendChunkedSnapshot(
	send: (frame: RelayFrame) => boolean,
	q: string,
	to: SessionAddress,
	seq: number,
	view: SessionView,
): void {
	const taskChunks = chunkRowsByBytes(view.tasks, WATCH_CHUNK_MAX_BYTES, 2048);
	const lastIndex = taskChunks.length - 1;
	for (let part = 0; part < taskChunks.length; part += 1) {
		const chunk = taskChunks[part] ?? [];
		send({
			t: "snapshot",
			q,
			to,
			seq,
			part,
			last: part === lastIndex,
			view: {
				address: view.address,
				...(view.name !== undefined ? { name: view.name } : {}),
				state: view.state,
				...(view.surface !== undefined ? { surface: view.surface } : {}),
				...(view.activeTool !== undefined ? { activeTool: view.activeTool } : {}),
				tasks: chunk,
			},
		});
	}
}

async function handleHostList(
	frame: Extract<RelayFrame, { t: "list" }>,
	ctx: {
		leadId: string;
		leadAddr: SessionAddress;
		leadNonce: string;
		challenge: string;
		root: string;
		isDone: () => boolean;
		send: (frame: RelayFrame) => boolean;
	},
): Promise<void> {
	const candidates = listLiveSessions()
		.sessions.filter(
			(view) =>
				!view.stale &&
				ownerOnThisHost(view) === "alive" &&
				isSafeMailboxId(view.record.id) &&
				view.record.id !== ctx.leadId &&
				isSessionAddress(`session:${view.record.id}`),
		)
		.slice(0, LIST_MAX_LIVE_TARGETS);

	const cards: RemoteSessionCard[] = [];
	let index = 0;
	const worker = async (): Promise<void> => {
		while (!ctx.isDone()) {
			const current = index;
			index += 1;
			if (current >= candidates.length) return;
			const view = candidates[current];
			if (view === undefined) return;
			const sid = view.record.id;
			const owner = readMailboxOwner(sid, ctx.root);
			if (
				owner === null ||
				owner.sessionId !== sid ||
				owner.host !== view.record.host ||
				owner.pid !== view.record.pid ||
				owner.birth !== view.record.birth ||
				!isMailboxOwnerAlive(owner)
			) {
				continue;
			}
			const addr = sessionAddress(sid);
			const childProof = frame.childProofs?.[addr];
			const reply = await sendControlRequest(
				sid,
				owner.token,
				{
					op: "list",
					lead: ctx.leadAddr,
					leadNonce: ctx.leadNonce,
					challenge: ctx.challenge,
					...(frame.peerProof !== undefined ? { peerProof: frame.peerProof } : {}),
					...(childProof !== undefined ? { launchProof: childProof } : {}),
				},
				ctx.root,
				4_000,
			);
			if (reply !== null && reply.op === "list" && reply.ok && reply.card.address === addr) {
				cards.push(reply.card);
			}
		}
	};
	const concurrency = Math.min(LIST_FANOUT_CONCURRENCY, Math.max(1, candidates.length));
	await Promise.all(Array.from({ length: concurrency }, () => worker()));
	if (ctx.isDone()) return;
	cards.sort((a, b) => a.address.localeCompare(b.address));
	const chunks = chunkRowsByBytes(cards, WATCH_CHUNK_MAX_BYTES, 1024);
	const lastIndex = chunks.length - 1;
	for (let part = 0; part < chunks.length; part += 1) {
		ctx.send({ t: "listed", q: frame.q, part, last: part === lastIndex, rows: chunks[part] ?? [] });
	}
}

async function handleHostOpen(
	frame: Extract<RelayFrame, { t: "open" }>,
	ctx: {
		leadAddr: SessionAddress;
		leadNonce: string;
		challenge: string;
		root: string;
		provisionalOpens: Map<string, HostProvisionalOpen>;
		isDone: () => boolean;
		send: (frame: RelayFrame) => boolean;
	},
): Promise<void> {
	const toId = addressedSession(frame.to);
	const owner = readMailboxOwner(toId, ctx.root);
	if (owner === null || owner.sessionId !== toId || !isMailboxOwnerAlive(owner)) {
		ctx.send({ t: "denied", q: frame.q, code: "unavailable" });
		return;
	}
	const reply = await sendControlRequest(
		toId,
		owner.token,
		{
			op: "open",
			lead: ctx.leadAddr,
			leadNonce: ctx.leadNonce,
			challenge: ctx.challenge,
			openKind: frame.kind,
			...(frame.kind === "peer" ? { peerProof: frame.proof } : { launchProof: frame.proof }),
		},
		ctx.root,
		5_000,
	);
	if (ctx.isDone()) return;
	if (reply === null || reply.op !== "open" || !reply.ok || reply.kind !== frame.kind) {
		ctx.send({ t: "denied", q: frame.q, code: "unavailable" });
		return;
	}
	ctx.provisionalOpens.set(frame.q, {
		to: frame.to,
		kind: reply.kind,
		returnHash: reply.returnHash,
		expiresAt: Date.now() + PROVISIONAL_OPEN_TTL_MS,
	});
	ctx.send({ t: "opened", q: frame.q, to: frame.to, kind: reply.kind, proof: reply.proof });
}

async function handleHostWatch(
	frame: Extract<RelayFrame, { t: "watch" }>,
	ctx: {
		leadAddr: SessionAddress;
		leadNonce: string;
		challenge: string;
		root: string;
		watches: Map<string, HostWatch>;
		stopWatch: (q: string, code: RelayWatchEndCode | null) => void;
		isDone: () => boolean;
		send: (frame: RelayFrame) => boolean;
	},
): Promise<void> {
	if (ctx.watches.has(frame.q) || ctx.watches.size >= WATCH_MAX_CONCURRENT) {
		ctx.send({ t: "denied", q: frame.q, code: "unavailable" });
		return;
	}
	const toId = addressedSession(frame.to);
	const owner = readMailboxOwner(toId, ctx.root);
	if (owner === null || owner.sessionId !== toId || !isMailboxOwnerAlive(owner)) {
		ctx.send({ t: "denied", q: frame.q, code: "unavailable" });
		return;
	}
	const reply = await sendControlRequest(
		toId,
		owner.token,
		{
			op: "watch",
			lead: ctx.leadAddr,
			leadNonce: ctx.leadNonce,
			challenge: ctx.challenge,
			launchProof: frame.proof,
			watchQ: frame.q,
		},
		ctx.root,
		5_000,
	);
	if (ctx.isDone()) return;
	if (reply === null || reply.op !== "watch" || !reply.ok || reply.view.address !== frame.to) {
		ctx.send({ t: "denied", q: frame.q, code: "unavailable" });
		return;
	}
	sendChunkedSnapshot(ctx.send, frame.q, frame.to, 1, reply.view);
	if (frame.seconds === 0) {
		ctx.send({ t: "end", q: frame.q, code: "done" });
		return;
	}
	const watch: HostWatch = {
		q: frame.q,
		to: frame.to,
		localId: toId,
		ownerToken: owner.token,
		proof: frame.proof,
		deadlineMs: Date.now() + frame.seconds * 1_000,
		seq: 1,
		lastSig: sessionViewSignature(reply.view),
		sampling: false,
		timer: null,
	};
	ctx.watches.set(frame.q, watch);
	watch.timer = setInterval(() => {
		if (ctx.isDone() || ctx.watches.get(frame.q) !== watch) return;
		if (Date.now() >= watch.deadlineMs) {
			ctx.stopWatch(frame.q, "done");
			return;
		}
		if (watch.sampling) return;
		watch.sampling = true;
		void sendControlRequest(
			watch.localId,
			watch.ownerToken,
			{
				op: "watch",
				lead: ctx.leadAddr,
				leadNonce: ctx.leadNonce,
				challenge: ctx.challenge,
				launchProof: watch.proof,
				watchQ: watch.q,
			},
			ctx.root,
			3_000,
		)
			.then((next) => {
				watch.sampling = false;
				if (ctx.isDone() || ctx.watches.get(frame.q) !== watch) return;
				if (next === null || next.op !== "watch" || !next.ok || next.view.address !== watch.to) {
					ctx.stopWatch(frame.q, "unavailable");
					return;
				}
				const sig = sessionViewSignature(next.view);
				if (sig !== watch.lastSig) {
					watch.lastSig = sig;
					watch.seq += 1;
					sendChunkedSnapshot(ctx.send, watch.q, watch.to, watch.seq, next.view);
				}
				if (Date.now() >= watch.deadlineMs) ctx.stopWatch(frame.q, "done");
			})
			.catch(() => {
				watch.sampling = false;
				if (!ctx.isDone() && ctx.watches.get(frame.q) === watch) ctx.stopWatch(frame.q, "unavailable");
			});
	}, WATCH_SAMPLE_MS);
	watch.timer.unref();
}

/**
 * The host end of a v2 relay, run by `pancode worker --mail`: frames on stdin, NDJSON frames on stdout.
 */
export function runMailRelayHost(
	io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream } = process,
	root: string = mailboxRoot(),
): Promise<number> {
	return new Promise((resolve) => {
		const challenge = randomBytes(32).toString("hex");
		let leadId: string | null = null;
		let leadAddr: SessionAddress | null = null;
		let leadNonce: string | null = null;
		let done = false;
		const claimsSent = new Map<string, number>();
		const provisionalOpens = new Map<string, HostProvisionalOpen>();
		const activePairs = new Map<string, HostActivePair>();
		const watches = new Map<string, HostWatch>();
		let kept = Date.now();
		let lastSweep = Date.now();

		const send = (frame: RelayFrame): boolean => {
			if (done) return false;
			io.stdout.write(`${JSON.stringify(frame)}\n`);
			return true;
		};
		const stopWatch = (q: string, code: RelayWatchEndCode | null): void => {
			const watch = watches.get(q);
			if (watch === undefined) return;
			watches.delete(q);
			if (watch.timer !== null) clearInterval(watch.timer);
			if (code !== null && !done) send({ t: "end", q, code });
		};
		const pump = createRelayPump({
			root,
			side: "return",
			pairs: () =>
				leadId === null
					? []
					: [...activePairs.values()].map((pair) => ({
							localId: pair.localId,
							peerId: leadId as string,
							hostId: RETURN_ROUTE_HOST_ID,
							endpointHash: pair.returnHash,
						})),
			send,
			canSend: () => !done,
		});
		let launchWatcher: FSWatcher | null = null;
		const finish = (code: number): void => {
			if (done) return;
			done = true;
			clearInterval(timer);
			launchWatcher?.close();
			launchWatcher = null;
			for (const q of [...watches.keys()]) stopWatch(q, null);
			resolve(code);
		};
		const fail = (reason: string): void => {
			send({ t: "error", reason: reason.slice(0, 400) });
			finish(1);
		};

		const tick = (): void => {
			if (leadId === null || done) return;
			const now = Date.now();
			try {
				for (const [q, open] of [...provisionalOpens]) {
					if (open.expiresAt <= now) provisionalOpens.delete(q);
				}
				if (now - kept > RELAY_KEEP_MS) {
					kept = now;
					// Touch ONLY currently active authenticated routes (never keep dead routes fresh).
					const liveRoutes = [...activePairs.values()]
						.map((pair) => mailRoute(leadId as string, pair.localId, root, "return"))
						.filter((route): route is NonNullable<typeof route> => route !== null);
					touchMailRoutes(liveRoutes, root);
				}
				if (now - lastSweep > RELAY_SWEEP_MS) {
					lastSweep = now;
					sweepMailRoutes(root);
				}
				for (const token of routedLaunches(leadId, root)) {
					const child = launchedSession(token, root);
					const last = claimsSent.get(token);
					if (child === null || (last !== undefined && now - last < RELAY_RESEND_MS)) continue;
					const address: SessionAddress = `session:${child}`;
					if (!isSessionAddress(address)) continue;
					claimsSent.set(token, now);
					send({ t: "claim", token, child: address });
				}
				pump.tick();
			} catch {
				// Retry on next tick.
			}
		};
		const timer = setInterval(tick, RELAY_TICK_MS);

		const serve = (lead: string, addr: SessionAddress, nonce: string, frame: RelayFrame): void => {
			switch (frame.t) {
				case "list":
					void handleHostList(frame, {
						leadId: lead,
						leadAddr: addr,
						leadNonce: nonce,
						challenge,
						root,
						isDone: () => done,
						send,
					}).catch(() => undefined);
					return;
				case "open":
					void handleHostOpen(frame, {
						leadAddr: addr,
						leadNonce: nonce,
						challenge,
						root,
						provisionalOpens,
						isDone: () => done,
						send,
					}).catch(() => undefined);
					return;
				case "confirm": {
					const pending = provisionalOpens.get(frame.q);
					provisionalOpens.delete(frame.q);
					if (pending === undefined || pending.to !== frame.to || pending.expiresAt <= Date.now()) {
						send({ t: "denied", q: frame.q, code: "unavailable" });
						return;
					}
					const toId = addressedSession(frame.to);
					const nowIso = new Date().toISOString();
					writeMailRoute(
						{
							v: 2,
							local: frame.to,
							peer: addr,
							hostId: RETURN_ROUTE_HOST_ID,
							endpointHash: pending.returnHash,
							side: "return",
							kind: pending.kind,
							createdAt: nowIso,
						},
						root,
					);
					activePairs.set(toId, {
						localId: toId,
						to: frame.to,
						kind: pending.kind,
						returnHash: pending.returnHash,
						verifiedAt: nowIso,
					});
					pump.tick();
					return;
				}
				case "watch":
					void handleHostWatch(frame, {
						leadAddr: addr,
						leadNonce: nonce,
						challenge,
						root,
						watches,
						stopWatch,
						isDone: () => done,
						send,
					}).catch(() => undefined);
					return;
				case "unwatch":
					stopWatch(frame.q, "unwatched");
					return;
				case "launch": {
					const { record } = frame;
					if (record.createdBy !== addr) {
						send({ t: "error", reason: "a relay stages only its own lead's launches", ref: record.token });
						return;
					}
					if (record.first !== undefined) {
						send({
							t: "error",
							reason: "remote launch staging carries metadata only; send first mail after opening the pair",
							ref: record.token,
						});
						return;
					}
					try {
						if (launchedSession(record.token, root) === null) stageLaunch(record, root);
						expectRoutedLaunch(lead, record.token, root);
					} catch (err) {
						const reason = err instanceof Error ? err.message : String(err);
						send({ t: "error", reason: reason.slice(0, 400), ref: record.token });
						return;
					}
					send({ t: "staged", token: record.token });
					return;
				}
				case "claimed":
					claimsSent.delete(frame.token);
					settleRoutedLaunch(lead, frame.token, root);
					return;
				case "mail": {
					const toId = addressedSession(frame.env.to);
					const active = activePairs.get(toId);
					if (active === undefined) {
						// Receipt-only replay for a previously bound pair whose target exited after admitting; NEVER posts new mail.
						if (frame.env.operator !== true && frame.env.from === addr && mailRoute(lead, toId, root, "return") !== null) {
							const prior = readReceipt(toId, frame.env.id, root);
							if (prior !== null) {
								send({ t: "receipt", receipt: prior });
								return;
							}
							const targetOwner = readMailboxOwner(toId, root);
							if (targetOwner === null || !isMailboxOwnerAlive(targetOwner)) {
								send({ t: "receipt", receipt: refusedReceipt(frame.env.id, UNCONFIRMED_DELIVERY_REASON) });
								return;
							}
						}
						send({
							t: "receipt",
							receipt: refusedReceipt(
								frame.env.id,
								`no active authenticated mail route between ${frame.env.from} and ${frame.env.to}`,
							),
						});
						return;
					}
					void deliverRelayed(
						frame.env,
						lead,
						"return",
						{
							kind: active.kind,
							hostId: RETURN_ROUTE_HOST_ID,
							endpointHash: active.returnHash,
							verifiedAt: active.verifiedAt,
						},
						root,
					).then(
						(receipt) => {
							if (receipt !== null) send({ t: "receipt", receipt });
						},
						() => undefined,
					);
					return;
				}
				case "receipt":
					pump.receipt(frame.receipt);
					return;
				default:
					return;
			}
		};

		const onLine = (line: string): void => {
			if (done) return;
			const frame = parseRelayFrame(line);
			if (frame === null) {
				fail(`not a valid mail relay v${RELAY_PROTOCOL} frame`);
				return;
			}
			if (leadId === null || leadAddr === null || leadNonce === null) {
				if (frame.t !== "hello" || frame.lead === undefined || frame.leadNonce === undefined) {
					fail(`a mail relay v${RELAY_PROTOCOL} session starts with hello carrying lead and leadNonce`);
					return;
				}
				send({ t: "hello", proto: RELAY_PROTOCOL, host: hostname(), challenge });
				if (frame.proto !== RELAY_PROTOCOL) {
					fail(`this host speaks mail relay protocol ${RELAY_PROTOCOL}, the lead speaks ${frame.proto}`);
					return;
				}
				leadAddr = frame.lead;
				leadId = addressedSession(frame.lead);
				leadNonce = frame.leadNonce;
				try {
					sweepMailRoutes(root);
				} catch {
					// Housekeeping only.
				}
				try {
					launchWatcher = watch(join(root, ".launch"), { persistent: false }, () => tick());
					launchWatcher.on("error", () => {
						launchWatcher?.close();
						launchWatcher = null;
					});
				} catch {
					// Polling timer still picks up launch claims promptly.
				}
				tick();
				return;
			}
			try {
				serve(leadId, leadAddr, leadNonce, frame);
			} catch (err) {
				send({ t: "error", reason: (err instanceof Error ? err.message : String(err)).slice(0, 400) });
			}
		};

		const read = relayLineReader(onLine, () => fail(`a mail relay frame is at most ${RELAY_LINE_MAX_BYTES} bytes`));
		io.stdin.on("data", (chunk: Buffer | string) => read(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
		io.stdin.on("end", () => finish(0));
		io.stdin.on("error", () => finish(1));
		io.stdout.on("error", () => finish(1));
	});
}
