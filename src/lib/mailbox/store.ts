// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The session mailbox: durable local transport and isolated per-pair cross-host outbox.
 * Policy (who may send, what an envelope means) belongs to each session's mail host; this module
 * moves owner-only files, enforces strict bounds and first-wins receipts, and wakes owners.
 *
 * Layout under `<state>/mailbox` (0700 directories, 0600 files):
 *   <sessionId>/owner.json                  live owner pid, birth token, host, opening token
 *   <sessionId>/incoming/<id>.json          bare local Envelope or relayed local wrapper
 *   <sessionId>/claimed/<id>.json           hard-linked claim until the receiver's ledger records it
 *   <sessionId>/receipts/<id>.json          first-wins admission receipt (retained 48 h)
 *   <sessionId>/control/req/<id>.json       owner-fenced local control request from worker --mail
 *   <sessionId>/control/res/<id>.json       owner-fenced local control reply from session mail host
 *   <sessionId>.sock                        nudge socket (named pipe on Windows)
 *   .launch/<token>.{json,taken,child}      one-time staged launch and claim
 *   .routes/<peer>/<local>.<side>.json      v2 pinned route (transport only, never kin)
 *   .routes/<lead>/<token>.launch           pending remote launch staged on this host
 *   .outbox/<peer>/<local>/<side>/<id>.json per-(local, peer, side) isolated durable v2 outbox (24 h TTL)
 *   .relay/<lead>/<host>.json               pinned lead relay record (no executable authority)
 */
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	type FSWatcher,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	watch,
	writeFileSync,
} from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { makeDirectorySync } from "../../core/make-directory.js";
import { processAlive, processBirthToken } from "../../core/process-identity.js";
import { isSafeId } from "../../core/safe-id.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeStateDir } from "../../core/xdg.js";
import {
	addressedSession,
	ENVELOPE_MAX_BYTES,
	type Envelope,
	isSessionAddress,
	type LaunchRecord,
	type MailReceipt,
	parseEnvelope,
	parseLaunchRecord,
	parseMailReceipt,
	type SessionAddress,
} from "./envelope.js";
import { isValidHostId, registeredEndpoint } from "./registered.js";

/** Envelopes one mailbox or one per-pair outbox may hold unclaimed/waiting. */
const INCOMING_MAX = 256;
/** Routed and local receipts outlive the 24 h sender retry TTL so late reconciliation always finds them. */
export const RECEIPT_TTL_MS = 48 * 60 * 60 * 1000;
/** Absolute sender retry TTL for queued routed mail (never renewed). */
export const ROUTED_OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;
/** A launch nobody claimed within a day is a child that never started. */
export const LAUNCH_TTL_MS = 24 * 60 * 60 * 1000;
/** Stepped receipt poll: catches nudged answers quickly without spinning CPU. */
const RECEIPT_BACKOFF_MS = [2, 4, 8, 15, 20] as const;
/** sun_path holds 108 bytes on Linux and 104 on macOS, the terminating NUL included. */
const SOCKET_PATH_MAX_BYTES = 103;
const ENVELOPE_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/u;
const LAUNCH_TOKEN = /^[0-9a-f]{32}$/u;
const HEX_64 = /^[0-9a-f]{64}$/u;
/** A route or relay record untouched for a week belongs to sessions that are gone. */
const ROUTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ROUTED_LAUNCH_FILE = /^([0-9a-f]{32})\.launch$/u;
const RELAY_RECORD_MAX_BYTES = 256 * 1024;
const WRAPPED_ENVELOPE_MAX_BYTES = ENVELOPE_MAX_BYTES + 2048;

/** Sentinel `hostId` on return-side v2 routes that ride an active inbound SSH pipe without dialing back. */
export const RETURN_ROUTE_HOST_ID = "_return";
/** Reported when an envelope was already transmitted over SSH and retries stopped without confirmation. */
export const UNCONFIRMED_DELIVERY_REASON = "delivery unconfirmed; retries stopped; may already have been admitted";

export type MailRouteSide = "lead" | "return";
const ROUTE_SIDES: readonly MailRouteSide[] = ["lead", "return"];

export interface MailboxOwner {
	v: 1;
	sessionId: string;
	pid: number;
	birth: string | null;
	host: string;
	openedAt: string;
	token: string;
}

/** Authenticated local provenance written by a relay beside an incoming relayed envelope (never from wire). */
export interface RelayedProvenance {
	readonly kind: "launch" | "peer";
	readonly side: MailRouteSide;
	readonly hostId: string;
	readonly endpointHash: string;
	readonly verifiedAt: string;
}

interface RelayedIncomingWrapper {
	__pancodeRelayed: 1;
	env: Envelope;
	provenance: RelayedProvenance;
}

/** One v2 transport route between `local` on this machine and `peer` on another machine. Route is transport, never kin. */
export interface MailRoute {
	v: 2;
	local: SessionAddress;
	peer: SessionAddress;
	hostId: string;
	endpointHash: string;
	side: MailRouteSide;
	kind: "launch" | "peer";
	createdAt: string;
}

/** One durable v2 outbox record waiting to cross a relay for one `(local, peer)` pair. */
export interface RoutedOutboxEntry {
	v: 2;
	env: Envelope;
	hostId: string;
	endpointHash: string;
	queuedAt: string;
	expiresAt: string;
	attempted: boolean;
}

export function mailboxRoot(): string {
	return join(pancodeStateDir(), "mailbox");
}

export function isSafeMailboxId(sessionId: string): boolean {
	return isSafeId(sessionId) && !sessionId.startsWith(".");
}

function mailboxDir(sessionId: string, root: string): string {
	if (!isSafeMailboxId(sessionId)) throw new Error(`session id ${sessionId} names no mailbox`);
	return join(root, sessionId);
}

/** Where a session's nudge listens, or null when this platform and path cannot carry one. */
function nudgeAddress(sessionId: string, root: string): string | null {
	if (process.platform === "win32") {
		const scope = createHash("sha256").update(root).digest("hex").slice(0, 12);
		return `\\\\.\\pipe\\pancode-mail-${scope}-${sessionId}`;
	}
	const path = join(root, `${sessionId}.sock`);
	return Buffer.byteLength(path, "utf8") > SOCKET_PATH_MAX_BYTES ? null : path;
}

/** Owner-only directory, refusing one another account owns. */
export function ownerOnlyDir(dir: string): void {
	makeDirectorySync(dir, 0o700);
	const stat = lstatSync(dir);
	if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
	const uid = process.getuid?.();
	if (uid !== undefined && stat.uid !== uid) throw new Error(`${dir} belongs to another account`);
	if (uid !== undefined && (stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/**
 * Parse one small JSON file without following symlinks, bounding bytes read from the open descriptor.
 * Every failure returns null.
 */
export function readBoundedJsonFile(path: string, maxBytes: number): unknown {
	let fd: number | null = null;
	try {
		fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > maxBytes) return null;
		const buffer = Buffer.alloc(maxBytes + 1);
		let length = 0;
		for (;;) {
			const read = readSync(fd, buffer, length, buffer.length - length, null);
			if (read === 0) break;
			length += read;
			if (length > maxBytes) return null;
		}
		return JSON.parse(buffer.subarray(0, length).toString("utf8"));
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Descriptor close error cannot be acted on.
			}
		}
	}
}

function readOwnerFromDir(dir: string): MailboxOwner | null {
	const value = readBoundedJsonFile(join(dir, "owner.json"), 4096) as Partial<MailboxOwner> | null;
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value.v !== 1 ||
		typeof value.sessionId !== "string" ||
		!Number.isSafeInteger(value.pid) ||
		typeof value.host !== "string" ||
		!(value.birth === null || typeof value.birth === "string") ||
		typeof value.openedAt !== "string" ||
		typeof value.token !== "string" ||
		value.token.length === 0
	) {
		return null;
	}
	return value as MailboxOwner;
}

/** Read the current `owner.json` record for `sessionId`, or null when missing/malformed. */
export function readMailboxOwner(sessionId: string, root: string = mailboxRoot()): MailboxOwner | null {
	if (!isSafeMailboxId(sessionId)) return null;
	return readOwnerFromDir(join(root, sessionId));
}

/** An owner on this host whose process still runs with the birth token it recorded. */
export function isMailboxOwnerAlive(owner: MailboxOwner): boolean {
	if (owner.host !== hostname() || !processAlive(owner.pid)) return false;
	const birth = processBirthToken(owner.pid);
	return owner.birth === null || birth === null || birth === owner.birth;
}

function entryNames(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

function removeQuietly(path: string): void {
	try {
		rmSync(path, { recursive: true, force: true, maxRetries: 2 });
	} catch {
		// Retried by the next sweep.
	}
}

function isIsoDate(value: unknown): value is string {
	return typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
}

function parseRelayedProvenance(value: unknown): RelayedProvenance | null {
	if (!isRecord(value)) return null;
	const keys = Object.keys(value);
	if (keys.length !== 5) return null;
	const kind = value.kind;
	const side = value.side;
	const hostId = value.hostId;
	const endpointHash = value.endpointHash;
	const verifiedAt = value.verifiedAt;
	if (kind !== "launch" && kind !== "peer") return null;
	if (side !== "lead" && side !== "return") return null;
	if (typeof hostId !== "string") return null;
	if (side === "lead" ? !isValidHostId(hostId) : hostId !== RETURN_ROUTE_HOST_ID) return null;
	if (typeof endpointHash !== "string" || !HEX_64.test(endpointHash)) return null;
	if (!isIsoDate(verifiedAt)) return null;
	return { kind, side, hostId, endpointHash, verifiedAt };
}

/** Deterministic 64-char hex binding for a return-side v2 route. */
export function returnRouteHash(
	lead: SessionAddress,
	local: SessionAddress,
	kind: "launch" | "peer",
	secret?: string,
): string {
	return createHash("sha256")
		.update(`pancode-return-route-v2\0${lead}\0${local}\0${kind}\0${secret ?? ""}`)
		.digest("hex");
}

/** One envelope the receiver took, still unparsed: the admission decides what it is. */
export interface ClaimedMail {
	id: string;
	value: unknown;
	/** True when already in `claimed/` before this wake moved `incoming/` (left by a prior crash or failed flush). */
	recovered: boolean;
	/** Present only when delivered by a verified local relay wrapper; never taken from wire fields. */
	relayed?: RelayedProvenance;
}

export interface OpenMailbox {
	readonly sessionId: string;
	readonly ownerToken: string;
	isCurrentOwner(): boolean;
	/** Take every envelope waiting in `incoming/`, plus any a crashed predecessor claimed and never released. */
	take(): ClaimedMail[];
	/** The ledger recorded it: forget the claim. */
	release(id: string): void;
	/** Answer the sender. */
	answer(receipt: MailReceipt): void;
	/** Stop listening; `remove` deletes owner/incoming/claimed/control while keeping receipts until TTL. */
	close(remove: boolean): void;
}

interface WakeOptions {
	nudge?: boolean;
	watch?: boolean;
	pollMs?: number;
}

function unpackClaimedFile(id: string, raw: unknown): { value: unknown; relayed?: RelayedProvenance; order: string } {
	if (isRecord(raw) && raw.__pancodeRelayed === 1) {
		const keys = Object.keys(raw);
		const provenance = keys.length === 3 ? parseRelayedProvenance(raw.provenance) : null;
		const env = raw.env;
		if (provenance === null || !isRecord(env) || env.id !== id) {
			return { value: null, order: "" };
		}
		const order = typeof env.createdAt === "string" ? env.createdAt : "";
		return { value: env, relayed: provenance, order };
	}
	const order = isRecord(raw) && typeof raw.createdAt === "string" ? raw.createdAt : "";
	return { value: raw, order };
}

/**
 * Open this session's mailbox and call `wake` whenever mail or a local control request may be waiting.
 */
export function openMailbox(
	sessionId: string,
	wake: () => void,
	options: WakeOptions = {},
	root: string = mailboxRoot(),
): OpenMailbox {
	ownerOnlyDir(root);
	const dir = mailboxDir(sessionId, root);
	ownerOnlyDir(dir);
	for (const part of ["incoming", "claimed", "receipts", "control", join("control", "req"), join("control", "res")]) {
		ownerOnlyDir(join(dir, part));
	}
	const owner: MailboxOwner = {
		v: 1,
		sessionId,
		pid: process.pid,
		birth: processBirthToken(),
		host: hostname(),
		openedAt: new Date().toISOString(),
		token: randomBytes(8).toString("hex"),
	};
	safeResourceWrite(join(dir, "owner.json"), `${JSON.stringify(owner)}\n`, { mode: 0o600, durable: false });
	const isCurrentOwner = (): boolean => {
		const current = readOwnerFromDir(dir);
		return (
			current !== null &&
			current.pid === process.pid &&
			current.openedAt === owner.openedAt &&
			current.token === owner.token
		);
	};
	const stops: Array<() => void> = [];
	let closed = false;
	let queued = false;
	const signal = (): void => {
		if (closed || queued) return;
		queued = true;
		setImmediate(() => {
			queued = false;
			if (!closed) wake();
		});
	};
	if (options.nudge !== false) {
		const stop = listenForNudges(nudgeAddress(sessionId, root), signal, isCurrentOwner);
		if (stop !== null) stops.push(stop);
	}
	if (options.watch !== false) {
		for (const watchPath of [join(dir, "incoming"), join(dir, "control", "req")]) {
			let watcher: FSWatcher | null = null;
			try {
				watcher = watch(watchPath, { persistent: false }, signal);
				watcher.on("error", () => watcher?.close());
			} catch {
				// Nudge and poll still deliver.
			}
			if (watcher !== null) stops.push(() => watcher?.close());
		}
	}
	const poll = setInterval(signal, options.pollMs ?? 2000);
	poll.unref();
	stops.push(() => clearInterval(poll));
	signal();

	const take = (): ClaimedMail[] => {
		if (closed || !isCurrentOwner()) return [];
		const taken: Array<ClaimedMail & { order: string; mtimeMs: number }> = [];
		const claimed = join(dir, "claimed");
		const priorClaimed = new Set(entryNames(claimed).filter((name) => ENVELOPE_FILE.test(name)));
		for (const name of entryNames(join(dir, "incoming"))) {
			if (ENVELOPE_FILE.exec(name) === null) continue;
			const from = join(dir, "incoming", name);
			try {
				linkSync(from, join(claimed, name));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") continue;
			}
			try {
				unlinkSync(from);
			} catch {
				// Claim already stands.
			}
		}
		for (const name of entryNames(claimed)) {
			const id = ENVELOPE_FILE.exec(name)?.[1];
			if (id === undefined) continue;
			const full = join(claimed, name);
			const raw = readBoundedJsonFile(full, WRAPPED_ENVELOPE_MAX_BYTES);
			const { value, relayed, order } = unpackClaimedFile(id, raw);
			let mtimeMs = 0;
			try {
				mtimeMs = lstatSync(full).mtimeMs;
			} catch {
				// Gone concurrently.
			}
			taken.push({
				id,
				value,
				recovered: priorClaimed.has(name),
				...(relayed !== undefined ? { relayed } : {}),
				order,
				mtimeMs,
			});
		}
		taken.sort((a, b) => a.order.localeCompare(b.order) || a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id));
		return taken.map(({ id, value, recovered, relayed }) => ({
			id,
			value,
			recovered,
			...(relayed !== undefined ? { relayed } : {}),
		}));
	};

	const answer = (receipt: MailReceipt): void => {
		const receipts = join(dir, "receipts");
		writeFirstWinsReceipt(receipts, receipt);
		const cutoff = Date.now() - RECEIPT_TTL_MS;
		for (const name of entryNames(receipts)) {
			if (!ENVELOPE_FILE.test(name)) continue;
			try {
				if (statSync(join(receipts, name)).mtimeMs < cutoff) unlinkSync(join(receipts, name));
			} catch {
				// Removed concurrently.
			}
		}
	};

	return {
		sessionId,
		ownerToken: owner.token,
		isCurrentOwner,
		take,
		release(id) {
			removeQuietly(join(dir, "claimed", `${id}.json`));
		},
		answer,
		close(remove) {
			if (closed) return;
			const stillOwned = remove && isCurrentOwner();
			closed = true;
			for (const stop of stops) stop();
			if (!stillOwned) return;
			// Remove owner.json first so no new local or relayed post lands while unread envelopes are refused.
			removeQuietly(join(dir, "owner.json"));
			const at = new Date().toISOString();
			const reason = `session ${sessionId} closed before admitting the envelope`;
			for (const folder of ["claimed", "incoming"]) {
				for (const name of entryNames(join(dir, folder))) {
					const id = ENVELOPE_FILE.exec(name)?.[1];
					if (id === undefined || lstatSync(join(dir, "receipts", name), { throwIfNoEntry: false }) !== undefined) continue;
					answer({ v: 1, id, status: "refused", reason, at });
				}
				removeQuietly(join(dir, folder));
			}
			removeQuietly(join(dir, "control"));
			// Keep receipts/ for senders and cross-host replay until RECEIPT_TTL_MS expires.
			if (entryNames(join(dir, "receipts")).length === 0) removeQuietly(dir);
		},
	};
}

function listenForNudges(address: string | null, wake: () => void, stillOwner: () => boolean): (() => void) | null {
	if (address === null) return null;
	if (process.platform !== "win32") {
		const existing = lstatSync(address, { throwIfNoEntry: false });
		if (existing !== undefined) {
			if (!existing.isSocket()) return null;
			rmSync(address, { force: true });
		}
	}
	const server: Server = createServer((socket) => {
		socket.on("error", () => undefined);
		socket.destroy();
		wake();
	});
	let inode: number | null = null;
	let stopped = false;
	server.on("error", () => server.close());
	server.listen(address, () => {
		if (stopped) {
			server.close();
			if (process.platform !== "win32" && stillOwner()) {
				const now = lstatSync(address, { throwIfNoEntry: false });
				if (now?.isSocket()) rmSync(address, { force: true });
			}
			return;
		}
		if (process.platform === "win32") return;
		try {
			chmodSync(address, 0o600);
			inode = lstatSync(address).ino;
		} catch {
			// Mode guarded by 0700 parent directory.
		}
	});
	server.unref();
	return () => {
		stopped = true;
		server.close();
		if (process.platform === "win32" || inode === null) return;
		const now = lstatSync(address, { throwIfNoEntry: false });
		if (now !== undefined && now.ino === inode) rmSync(address, { force: true });
	};
}

/** Atomically install one durable first-wins receipt file; returns true when the target receipt exists on disk. */
function writeFirstWinsReceipt(receiptsDir: string, receipt: MailReceipt): boolean {
	const target = join(receiptsDir, `${receipt.id}.json`);
	if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) return true;
	const tmp = join(receiptsDir, `.tmp-${receipt.id}-${process.pid}-${randomBytes(4).toString("hex")}`);
	let fd: number | null = null;
	try {
		ownerOnlyDir(receiptsDir);
		const payload = `${JSON.stringify(receipt)}\n`;
		fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
		writeFileSync(fd, payload, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = null;
		try {
			linkSync(tmp, target);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		return lstatSync(target, { throwIfNoEntry: false }) !== undefined;
	} catch {
		return false;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close.
			}
		}
		removeQuietly(tmp);
	}
}

/** Why a local session's mailbox cannot take mail now, or null when it can. */
function mailboxProblem(sessionId: string, root: string): string | null {
	let dir: string;
	try {
		dir = mailboxDir(sessionId, root);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	const owner = readOwnerFromDir(dir);
	if (owner === null || owner.sessionId !== sessionId) return `session ${sessionId} is not running; it has no mailbox`;
	if (owner.host !== hostname()) return `session ${sessionId} runs on ${owner.host}; mail reaches this machine only`;
	if (!isMailboxOwnerAlive(owner)) return `session ${sessionId} is not running; its mailbox owner exited`;
	if (entryNames(join(dir, "incoming")).length >= INCOMING_MAX) {
		return `session ${sessionId}'s mailbox is full (${INCOMING_MAX} unread envelopes)`;
	}
	return null;
}

/** Wake a local mailbox owner over its nudge socket. */
export function nudgeMailbox(sessionId: string, root: string = mailboxRoot()): void {
	const address = nudgeAddress(sessionId, root);
	if (address === null) return;
	const socket = connect(address);
	socket.on("error", () => undefined);
	socket.on("connect", () => socket.end());
	socket.unref();
}

/**
 * Post one envelope strictly to a local session's mailbox (NEVER routes to an outbox).
 * Returns null on success, or the refusal reason when nothing was written.
 */
export function postLocalEnvelope(envelope: Envelope, root: string = mailboxRoot()): string | null {
	const sessionId = addressedSession(envelope.to);
	const problem = mailboxProblem(sessionId, root);
	if (problem !== null) return problem;
	try {
		safeResourceWrite(join(mailboxDir(sessionId, root), "incoming", `${envelope.id}.json`), JSON.stringify(envelope), {
			mode: 0o600,
			durable: false,
		});
	} catch (error) {
		return `could not write to session ${sessionId}'s mailbox: ${error instanceof Error ? error.message : String(error)}`;
	}
	nudgeMailbox(sessionId, root);
	return null;
}

/**
 * Post one relayed envelope with locally constructed authenticated provenance into a local mailbox (NEVER routes).
 * Blocks operator mail unconditionally.
 */
export function postRelayedEnvelope(
	envelope: Envelope,
	provenance: RelayedProvenance,
	root: string = mailboxRoot(),
): string | null {
	if (envelope.operator === true) return "a relay carries agent mail only, never operator mail";
	const checkedProvenance = parseRelayedProvenance(provenance);
	if (checkedProvenance === null) return "malformed relayed provenance";
	const sessionId = addressedSession(envelope.to);
	const problem = mailboxProblem(sessionId, root);
	if (problem !== null) return problem;
	const wrapper: RelayedIncomingWrapper = { __pancodeRelayed: 1, env: envelope, provenance: checkedProvenance };
	try {
		safeResourceWrite(join(mailboxDir(sessionId, root), "incoming", `${envelope.id}.json`), JSON.stringify(wrapper), {
			mode: 0o600,
			durable: false,
		});
	} catch (error) {
		return `could not write to session ${sessionId}'s mailbox: ${error instanceof Error ? error.message : String(error)}`;
	}
	nudgeMailbox(sessionId, root);
	return null;
}

/**
 * Queue one envelope explicitly onto an existing verified v2 route's isolated per-pair, per-side outbox.
 * Returns null on success, or the refusal reason when nothing was queued.
 */
export function enqueueRoutedEnvelope(
	envelope: Envelope,
	route: MailRoute,
	root: string = mailboxRoot(),
): string | null {
	if (envelope.operator === true) {
		return `session ${addressedSession(envelope.to)} runs on another host; a relay carries agent mail only, never operator mail`;
	}
	const checkedRoute = parseRoute(route);
	if (checkedRoute === null || checkedRoute.local !== envelope.from || checkedRoute.peer !== envelope.to) {
		return `no mail route between ${envelope.from} and ${envelope.to}`;
	}
	const peerId = addressedSession(envelope.to);
	const localId = addressedSession(envelope.from);
	const pairBase = outboxPairBaseDir(peerId, localId, root);
	const dir = outboxPairDir(peerId, localId, checkedRoute.side, root);
	try {
		ownerOnlyDir(root);
		ownerOnlyDir(outboxDir(root));
		ownerOnlyDir(join(outboxDir(root), peerId));
		ownerOnlyDir(pairBase);
		ownerOnlyDir(dir);
		if (entryNames(dir).length >= INCOMING_MAX) {
			return `mail to session ${peerId} is backed up (${INCOMING_MAX} envelopes wait for its host)`;
		}
		const nowMs = Date.now();
		const entry: RoutedOutboxEntry = {
			v: 2,
			env: envelope,
			hostId: checkedRoute.hostId,
			endpointHash: checkedRoute.endpointHash,
			queuedAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + ROUTED_OUTBOX_TTL_MS).toISOString(),
			attempted: false,
		};
		safeResourceWrite(join(dir, `${envelope.id}.json`), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	} catch (error) {
		return `could not queue mail for session ${peerId}: ${error instanceof Error ? error.message : String(error)}`;
	}
	return null;
}

/** The receiver's recorded receipt for one envelope, or null when no receipt file is present. */
export function readReceipt(sessionId: string, id: string, root: string = mailboxRoot()): MailReceipt | null {
	try {
		const path = join(mailboxDir(sessionId, root), "receipts", `${id}.json`);
		const receipt = parseMailReceipt(readBoundedJsonFile(path, 4096));
		return receipt !== null && receipt.id === id ? receipt : null;
	} catch {
		return null;
	}
}

function outboxPairHasEnvelope(pairBase: string, id: string): boolean {
	for (const side of ROUTE_SIDES) {
		if (lstatSync(join(pairBase, side, `${id}.json`), { throwIfNoEntry: false }) !== undefined) return true;
	}
	return lstatSync(join(pairBase, `${id}.json`), { throwIfNoEntry: false }) !== undefined;
}

function outboxHasEnvelope(peerId: string, id: string, root: string, senderId?: string): boolean {
	if (!isSafeMailboxId(peerId)) return false;
	if (senderId !== undefined) {
		if (!isSafeMailboxId(senderId)) return false;
		return outboxPairHasEnvelope(join(outboxDir(root), peerId, senderId), id);
	}
	const peerDir = join(outboxDir(root), peerId);
	for (const localName of entryNames(peerDir)) {
		if (!isSafeMailboxId(localName)) continue;
		if (outboxPairHasEnvelope(join(peerDir, localName), id)) return true;
	}
	return false;
}

/** The receiver's answer to one envelope, waiting up to `timeoutMs`; null when still waiting. */
export async function awaitReceipt(
	sessionId: string,
	id: string,
	timeoutMs: number,
	root: string = mailboxRoot(),
	senderId?: string,
): Promise<MailReceipt | null> {
	const dir = mailboxDir(sessionId, root);
	const path = join(dir, "receipts", `${id}.json`);
	const deadline = performance.now() + timeoutMs;
	let step = 0;
	for (;;) {
		const receipt = parseMailReceipt(readBoundedJsonFile(path, 4096));
		if (receipt !== null && receipt.id === id) return receipt;
		if (
			readOwnerFromDir(dir) === null &&
			lstatSync(join(dir, "incoming", `${id}.json`), { throwIfNoEntry: false }) === undefined &&
			lstatSync(join(dir, "claimed", `${id}.json`), { throwIfNoEntry: false }) === undefined &&
			!outboxHasEnvelope(sessionId, id, root, senderId)
		) {
			const late = parseMailReceipt(readBoundedJsonFile(path, 4096));
			if (late !== null && late.id === id) return late;
			return {
				v: 1,
				id,
				status: "refused",
				reason: `session ${sessionId} closed before admitting the envelope`,
				at: new Date().toISOString(),
			};
		}
		const left = deadline - performance.now();
		if (left <= 0) return null;
		const waitMs = RECEIPT_BACKOFF_MS[Math.min(step, RECEIPT_BACKOFF_MS.length - 1)] ?? 20;
		step += 1;
		await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, left)));
	}
}

function launchDir(root: string): string {
	return join(root, ".launch");
}

export function newLaunchToken(): string {
	return randomBytes(16).toString("hex");
}

/** Stage a launch for a child the creator is about to start. */
export function stageLaunch(record: LaunchRecord, root: string = mailboxRoot()): void {
	ownerOnlyDir(root);
	ownerOnlyDir(launchDir(root));
	safeResourceWrite(join(launchDir(root), `${record.token}.json`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** A staged launch as its creator wrote it, left in place for the child's mail host to take. */
export function readStagedLaunch(token: string, root: string = mailboxRoot()): LaunchRecord | null {
	if (!LAUNCH_TOKEN.test(token)) return null;
	return parseLaunchRecord(readBoundedJsonFile(join(launchDir(root), `${token}.json`), ENVELOPE_MAX_BYTES * 2));
}

/**
 * Atomically take a staged launch once (hard-link to `.taken` and unlink `.json`) WITHOUT writing `.child` yet,
 * so the child can record and flush its `creator` + `token` ledger line before publishing the claim.
 */
export function takeLaunch(token: string, sessionId: string, root: string = mailboxRoot()): LaunchRecord | null {
	if (!isSafeMailboxId(sessionId)) return null;
	const record = join(launchDir(root), `${token}.json`);
	const parsed = readStagedLaunch(token, root);
	if (parsed === null || parsed.token !== token || parsed.createdBy === `session:${sessionId}`) return null;
	try {
		linkSync(record, join(launchDir(root), `${token}.taken`));
	} catch {
		return null;
	}
	removeQuietly(record);
	return parsed;
}

/** Publish a child's `.child` claim file after its own `creator` ledger record has flushed, and nudge the creator. */
export function publishLaunchClaim(
	token: string,
	sessionId: string,
	creatorId: string,
	root: string = mailboxRoot(),
): void {
	if (!LAUNCH_TOKEN.test(token) || !isSafeMailboxId(sessionId)) throw new Error("not a launch claim");
	ownerOnlyDir(root);
	ownerOnlyDir(launchDir(root));
	safeResourceWrite(join(launchDir(root), `${token}.child`), sessionId, { mode: 0o600 });
	if (isSafeMailboxId(creatorId)) nudgeMailbox(creatorId, root);
}

/** The session that claimed a launch this creator staged, or null while nobody has. */
export function launchedSession(token: string, root: string = mailboxRoot()): string | null {
	if (!LAUNCH_TOKEN.test(token)) return null;
	let fd: number | null = null;
	try {
		fd = openSync(join(launchDir(root), `${token}.child`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		const buffer = Buffer.alloc(129);
		const read = readSync(fd, buffer, 0, buffer.length, null);
		const sessionId = buffer.subarray(0, read).toString("utf8");
		return read <= 128 && isSafeMailboxId(sessionId) ? sessionId : null;
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close.
			}
		}
	}
}

/** The creator resolved the launch: its files go. */
export function forgetLaunch(token: string, root: string = mailboxRoot()): void {
	if (!LAUNCH_TOKEN.test(token)) return;
	for (const suffix of [".json", ".taken", ".child"]) removeQuietly(join(launchDir(root), `${token}${suffix}`));
}

/** Write a remote claim file into local `.launch/` and nudge the creator. */
export function recordLaunchClaim(
	token: string,
	childId: string,
	creatorId: string,
	root: string = mailboxRoot(),
): void {
	if (!LAUNCH_TOKEN.test(token) || !isSafeMailboxId(childId)) throw new Error("not a launch claim");
	ownerOnlyDir(root);
	ownerOnlyDir(launchDir(root));
	safeResourceWrite(join(launchDir(root), `${token}.child`), childId, { mode: 0o600 });
	if (isSafeMailboxId(creatorId)) nudgeMailbox(creatorId, root);
}

function routesDir(root: string): string {
	return join(root, ".routes");
}

function outboxDir(root: string): string {
	return join(root, ".outbox");
}

function outboxPairBaseDir(peerId: string, localId: string, root: string): string {
	return mailboxDir(localId, mailboxDir(peerId, outboxDir(root)));
}

function outboxPairDir(peerId: string, localId: string, side: MailRouteSide, root: string): string {
	return join(outboxPairBaseDir(peerId, localId, root), side);
}

function routeFilePath(peerId: string, localId: string, side: MailRouteSide, root: string): string {
	const dir = mailboxDir(peerId, routesDir(root));
	return `${mailboxDir(localId, dir)}.${side}.json`;
}

function parseRouteFilename(name: string): { local: string; side: MailRouteSide } | null {
	for (const side of ROUTE_SIDES) {
		const suffix = `.${side}.json`;
		if (!name.endsWith(suffix)) continue;
		const local = name.slice(0, -suffix.length);
		return isSafeMailboxId(local) ? { local, side } : null;
	}
	return null;
}

function parseRoute(value: unknown): MailRoute | null {
	if (!isRecord(value)) return null;
	const keys = Object.keys(value);
	if (keys.length !== 8) return null;
	if (value.v !== 2) return null;
	if (typeof value.local !== "string" || !isSessionAddress(value.local)) return null;
	if (typeof value.peer !== "string" || !isSessionAddress(value.peer)) return null;
	if (value.local === value.peer) return null;
	if (value.side !== "lead" && value.side !== "return") return null;
	if (value.kind !== "launch" && value.kind !== "peer") return null;
	if (typeof value.hostId !== "string") return null;
	if (value.side === "lead" ? !isValidHostId(value.hostId) : value.hostId !== RETURN_ROUTE_HOST_ID) return null;
	if (typeof value.endpointHash !== "string" || !HEX_64.test(value.endpointHash)) return null;
	if (!isIsoDate(value.createdAt)) return null;
	return {
		v: 2,
		local: value.local,
		peer: value.peer,
		hostId: value.hostId,
		endpointHash: value.endpointHash,
		side: value.side,
		kind: value.kind,
		createdAt: value.createdAt,
	};
}

export function writeMailRoute(route: MailRoute, root: string = mailboxRoot()): void {
	const validated = parseRoute(route);
	if (validated === null) throw new Error("malformed v2 mail route");
	ownerOnlyDir(root);
	ownerOnlyDir(routesDir(root));
	const dir = mailboxDir(addressedSession(validated.peer), routesDir(root));
	ownerOnlyDir(dir);
	const file = `${mailboxDir(addressedSession(validated.local), dir)}.${validated.side}.json`;
	safeResourceWrite(file, `${JSON.stringify(validated)}\n`, { mode: 0o600 });
}

function readMailRouteSide(peerId: string, localId: string, side: MailRouteSide, root: string): MailRoute | null {
	let file: string;
	try {
		file = routeFilePath(peerId, localId, side, root);
	} catch {
		return null;
	}
	const route = parseRoute(readBoundedJsonFile(file, 4096));
	if (route === null) return null;
	return route.peer === `session:${peerId}` && route.local === `session:${localId}` && route.side === side
		? route
		: null;
}

/** Read one verified v2 route between `localId` on this machine and `peerId` elsewhere, or null. */
export function mailRoute(
	peerId: string,
	localId: string,
	root: string = mailboxRoot(),
	side?: MailRouteSide,
): MailRoute | null {
	if (side !== undefined) return readMailRouteSide(peerId, localId, side, root);
	return readMailRouteSide(peerId, localId, "lead", root) ?? readMailRouteSide(peerId, localId, "return", root);
}

/** Every valid v2 route on this machine (filename validated against `peer`, `local`, and `side`). */
export function mailRoutes(root: string = mailboxRoot()): MailRoute[] {
	const routes: MailRoute[] = [];
	for (const peer of entryNames(routesDir(root))) {
		if (!isSafeMailboxId(peer)) continue;
		for (const name of entryNames(join(routesDir(root), peer))) {
			const parsedName = parseRouteFilename(name);
			if (parsedName === null) continue;
			const route = parseRoute(readBoundedJsonFile(join(routesDir(root), peer, name), 4096));
			if (
				route !== null &&
				route.peer === `session:${peer}` &&
				route.local === `session:${parsedName.local}` &&
				route.side === parsedName.side
			) {
				routes.push(route);
			}
		}
	}
	return routes;
}

/** Remove one route file without silently deleting queued outbox entries (caller settles outbox explicitly). */
export function removeMailRoute(
	peerId: string,
	localId: string,
	root: string = mailboxRoot(),
	side?: MailRouteSide,
): void {
	if (!isSafeMailboxId(peerId) || !isSafeMailboxId(localId)) return;
	const dir = join(routesDir(root), peerId);
	if (side !== undefined) {
		removeQuietly(join(dir, `${localId}.${side}.json`));
	} else {
		removeQuietly(join(dir, `${localId}.lead.json`));
		removeQuietly(join(dir, `${localId}.return.json`));
		removeQuietly(join(dir, `${localId}.json`));
	}
	if (entryNames(dir).length === 0) removeQuietly(dir);
}

/** Remove every lead-side route owned by `localId` targeting `hostId`. */
export function removeHostRoutes(localId: string, hostId: string, root: string = mailboxRoot()): MailRoute[] {
	const removed: MailRoute[] = [];
	const local = `session:${localId}`;
	for (const route of mailRoutes(root)) {
		if (route.side === "lead" && route.local === local && route.hostId === hostId) {
			removeMailRoute(addressedSession(route.peer), localId, root, "lead");
			removed.push(route);
		}
	}
	return removed;
}

/** Mark routes as actively served so the weekly sweep keeps them. */
export function touchMailRoutes(routes: readonly MailRoute[], root: string = mailboxRoot()): void {
	const now = new Date();
	for (const route of routes) {
		try {
			const dir = join(routesDir(root), addressedSession(route.peer));
			utimesSync(join(dir, `${addressedSession(route.local)}.${route.side}.json`), now, now);
		} catch {
			// Removed concurrently.
		}
	}
}

/** A fleet host expects a child to claim `token`, staged by `leadId` over the relay. */
export function expectRoutedLaunch(leadId: string, token: string, root: string = mailboxRoot()): void {
	if (!LAUNCH_TOKEN.test(token)) throw new Error("not a launch token");
	ownerOnlyDir(root);
	ownerOnlyDir(routesDir(root));
	const dir = mailboxDir(leadId, routesDir(root));
	ownerOnlyDir(dir);
	safeResourceWrite(join(dir, `${token}.launch`), "", { mode: 0o600 });
}

/** Pending launches staged on this host for `leadId`. */
export function routedLaunches(leadId: string, root: string = mailboxRoot()): string[] {
	if (!isSafeMailboxId(leadId)) return [];
	const tokens: string[] = [];
	for (const name of entryNames(join(routesDir(root), leadId))) {
		const token = ROUTED_LAUNCH_FILE.exec(name)?.[1];
		if (token !== undefined) tokens.push(token);
	}
	return tokens;
}

/** Lead recorded and flushed the claim: remove pending launch markers on this host. */
export function settleRoutedLaunch(leadId: string, token: string, root: string = mailboxRoot()): void {
	if (!LAUNCH_TOKEN.test(token) || !isSafeMailboxId(leadId)) return;
	removeQuietly(join(routesDir(root), leadId, `${token}.launch`));
	forgetLaunch(token, root);
}

function parseOutboxEntry(value: unknown, expectedId: string): RoutedOutboxEntry | null {
	if (!isRecord(value)) return null;
	const keys = Object.keys(value);
	if (keys.length !== 7 || value.v !== 2) return null;
	const parsedEnv = parseEnvelope(value.env);
	if (!parsedEnv.ok || parsedEnv.value.id !== expectedId) return null;
	if (typeof value.hostId !== "string" || (value.hostId !== RETURN_ROUTE_HOST_ID && !isValidHostId(value.hostId))) {
		return null;
	}
	if (typeof value.endpointHash !== "string" || !HEX_64.test(value.endpointHash)) return null;
	if (!isIsoDate(value.queuedAt) || !isIsoDate(value.expiresAt)) return null;
	if (typeof value.attempted !== "boolean") return null;
	return {
		v: 2,
		env: parsedEnv.value,
		hostId: value.hostId,
		endpointHash: value.endpointHash,
		queuedAt: value.queuedAt,
		expiresAt: value.expiresAt,
		attempted: value.attempted,
	};
}

export interface RoutedOutboxItem {
	id: string;
	entry: RoutedOutboxEntry | null;
	raw: unknown;
}

/** Waiting outbox items for one isolated `(localId, peerId)` pair (one side or merged), oldest first. */
export function routedOutboxForPair(
	peerId: string,
	localId: string,
	root: string = mailboxRoot(),
	side?: MailRouteSide,
): RoutedOutboxItem[] {
	if (!isSafeMailboxId(peerId) || !isSafeMailboxId(localId)) return [];
	const sides: readonly MailRouteSide[] = side !== undefined ? [side] : ROUTE_SIDES;
	const waiting: Array<RoutedOutboxItem & { order: string }> = [];
	for (const currentSide of sides) {
		const dir = outboxPairDir(peerId, localId, currentSide, root);
		for (const name of entryNames(dir)) {
			const id = ENVELOPE_FILE.exec(name)?.[1];
			if (id === undefined) continue;
			const raw = readBoundedJsonFile(join(dir, name), WRAPPED_ENVELOPE_MAX_BYTES);
			const entry = parseOutboxEntry(raw, id);
			const order = entry?.queuedAt ?? entry?.env.createdAt ?? "";
			waiting.push({ id, entry, raw, order });
		}
	}
	waiting.sort((a, b) => a.order.localeCompare(b.order) || a.id.localeCompare(b.id));
	return waiting.map(({ id, entry, raw }) => ({ id, entry, raw }));
}

/** All `(peerId, localId)` outbox pairs currently present on disk. */
export function listOutboxPairs(root: string = mailboxRoot()): Array<{ peerId: string; localId: string }> {
	const pairs: Array<{ peerId: string; localId: string }> = [];
	for (const peerId of entryNames(outboxDir(root))) {
		if (!isSafeMailboxId(peerId)) continue;
		const peerPath = join(outboxDir(root), peerId);
		for (const localName of entryNames(peerPath)) {
			if (!isSafeMailboxId(localName) || ENVELOPE_FILE.test(localName)) continue;
			try {
				if (lstatSync(join(peerPath, localName)).isDirectory()) pairs.push({ peerId, localId: localName });
			} catch {
				// Gone concurrently.
			}
		}
	}
	return pairs;
}

/** Mark one waiting outbox envelope as `attempted: true` before wire transmission. */
export function markRoutedOutboxAttempted(
	peerId: string,
	localId: string,
	id: string,
	root: string,
	side: MailRouteSide,
): boolean {
	if (!isSafeMailboxId(peerId) || !isSafeMailboxId(localId)) return false;
	const file = join(outboxPairDir(peerId, localId, side, root), `${id}.json`);
	const raw = readBoundedJsonFile(file, WRAPPED_ENVELOPE_MAX_BYTES);
	const entry = parseOutboxEntry(raw, id);
	if (entry === null) return false;
	if (entry.attempted) return true;
	try {
		safeResourceWrite(file, `${JSON.stringify({ ...entry, attempted: true })}\n`, { mode: 0o600 });
		return true;
	} catch {
		return false;
	}
}

/**
 * Atomically settle one routed envelope with first-wins durable receipt installation before unlinking the outbox file.
 * Returns true when settled; false if the durable receipt write failed (leaving the outbox file intact to retry).
 */
export function settleRouted(
	peerId: string,
	localId: string,
	receipt: MailReceipt,
	root: string = mailboxRoot(),
	side?: MailRouteSide,
): boolean {
	const dir = mailboxDir(peerId, root);
	ownerOnlyDir(root);
	ownerOnlyDir(dir);
	const receiptsDir = join(dir, "receipts");
	ownerOnlyDir(receiptsDir);
	if (!writeFirstWinsReceipt(receiptsDir, receipt)) return false;
	if (isSafeMailboxId(localId)) {
		const pairBase = outboxPairBaseDir(peerId, localId, root);
		const sides: readonly MailRouteSide[] = side !== undefined ? [side] : ROUTE_SIDES;
		for (const currentSide of sides) {
			const sideDir = join(pairBase, currentSide);
			removeQuietly(join(sideDir, `${receipt.id}.json`));
			if (entryNames(sideDir).length === 0) removeQuietly(sideDir);
		}
		if (side === undefined) removeQuietly(join(pairBase, `${receipt.id}.json`));
		if (entryNames(pairBase).length === 0) removeQuietly(pairBase);
	}
	const peerOutbox = join(outboxDir(root), peerId);
	if (entryNames(peerOutbox).length === 0) removeQuietly(peerOutbox);
	return true;
}

function refusedReceipt(id: string, reason: string): MailReceipt {
	return { v: 1, id, status: "refused", reason: reason.slice(0, 400), at: new Date().toISOString() };
}

/** Explicitly settle every queued outbox envelope for one `(localId, peerId)` pair (one side or both) with a durable refusal receipt. */
export function settleOutboxPair(
	peerId: string,
	localId: string,
	reasonWhenUnattempted: string,
	root: string = mailboxRoot(),
	side?: MailRouteSide,
): number {
	let settled = 0;
	const sides: readonly MailRouteSide[] = side !== undefined ? [side] : ROUTE_SIDES;
	for (const currentSide of sides) {
		for (const item of routedOutboxForPair(peerId, localId, root, currentSide)) {
			const reason = item.entry?.attempted === true ? UNCONFIRMED_DELIVERY_REASON : reasonWhenUnattempted;
			if (settleRouted(peerId, localId, refusedReceipt(item.id, reason), root, currentSide)) settled += 1;
		}
	}
	return settled;
}

function relayDir(root: string): string {
	return join(root, ".relay");
}

/** What a lead's relay to one fleet host resumes from, unparsed; null when there is none. */
export function readRelayRecord(leadId: string, hostId: string, root: string = mailboxRoot()): unknown {
	try {
		const file = mailboxDir(hostId, mailboxDir(leadId, relayDir(root)));
		return readBoundedJsonFile(`${file}.json`, RELAY_RECORD_MAX_BYTES);
	} catch {
		return null;
	}
}

export function writeRelayRecord(leadId: string, hostId: string, value: object, root: string = mailboxRoot()): void {
	ownerOnlyDir(root);
	ownerOnlyDir(relayDir(root));
	const dir = mailboxDir(leadId, relayDir(root));
	ownerOnlyDir(dir);
	safeResourceWrite(`${mailboxDir(hostId, dir)}.json`, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

export function removeRelayRecord(leadId: string, hostId: string, root: string = mailboxRoot()): void {
	if (!isSafeMailboxId(leadId) || !isSafeMailboxId(hostId)) return;
	const dir = join(relayDir(root), leadId);
	removeQuietly(join(dir, `${hostId}.json`));
	if (entryNames(dir).length === 0) removeQuietly(dir);
}

/** The fleet hosts a lead session has a relay record for. */
export function relayHosts(leadId: string, root: string = mailboxRoot()): string[] {
	if (!isSafeMailboxId(leadId)) return [];
	return entryNames(join(relayDir(root), leadId))
		.filter((name) => name.endsWith(".json"))
		.map((name) => name.slice(0, -".json".length));
}

function settleLegacyFlatOutbox(peerId: string, root: string): void {
	const peerPath = join(outboxDir(root), peerId);
	for (const name of entryNames(peerPath)) {
		const id = ENVELOPE_FILE.exec(name)?.[1];
		if (id === undefined) continue;
		const full = join(peerPath, name);
		try {
			if (!lstatSync(full).isFile()) continue;
		} catch {
			continue;
		}
		const dir = mailboxDir(peerId, root);
		ownerOnlyDir(root);
		ownerOnlyDir(dir);
		const receiptsDir = join(dir, "receipts");
		ownerOnlyDir(receiptsDir);
		if (
			writeFirstWinsReceipt(receiptsDir, refusedReceipt(id, "legacy unpinned routed outbox entry cannot be verified"))
		) {
			removeQuietly(full);
		}
	}
	if (entryNames(peerPath).length === 0) removeQuietly(peerPath);
}

function settleLegacyFlatPairOutbox(peerId: string, localId: string, root: string): void {
	const pairBase = outboxPairBaseDir(peerId, localId, root);
	for (const name of entryNames(pairBase)) {
		const id = ENVELOPE_FILE.exec(name)?.[1];
		if (id === undefined) continue;
		const full = join(pairBase, name);
		try {
			if (!lstatSync(full).isFile()) continue;
		} catch {
			continue;
		}
		const raw = readBoundedJsonFile(full, WRAPPED_ENVELOPE_MAX_BYTES);
		const entry = parseOutboxEntry(raw, id);
		const reason =
			entry?.attempted === true
				? UNCONFIRMED_DELIVERY_REASON
				: "legacy routed outbox entry without route side cannot be verified";
		const dir = mailboxDir(peerId, root);
		ownerOnlyDir(root);
		ownerOnlyDir(dir);
		const receiptsDir = join(dir, "receipts");
		ownerOnlyDir(receiptsDir);
		if (writeFirstWinsReceipt(receiptsDir, refusedReceipt(id, reason))) {
			removeQuietly(full);
		}
	}
}

/**
 * Reconcile expired routes/relay records and explicitly settle any outbox item whose route is missing,
 * malformed, stale, expired, unregistered, or changed. Never silently deletes queued outbox mail.
 */
export function sweepMailRoutes(root: string = mailboxRoot()): void {
	const now = Date.now();
	const routeCutoff = now - ROUTE_TTL_MS;
	for (const base of [routesDir(root), relayDir(root)]) {
		for (const name of entryNames(base)) {
			const dir = join(base, name);
			for (const file of entryNames(dir)) {
				try {
					if (statSync(join(dir, file)).mtimeMs < routeCutoff) unlinkSync(join(dir, file));
				} catch {
					// Removed concurrently.
				}
			}
			if (entryNames(dir).length === 0) removeQuietly(dir);
		}
	}

	// Explicitly settle any legacy flat v1 outbox files before scanning v2 isolated pairs.
	for (const peerId of entryNames(outboxDir(root))) {
		if (isSafeMailboxId(peerId)) settleLegacyFlatOutbox(peerId, root);
	}

	for (const { peerId, localId } of listOutboxPairs(root)) {
		settleLegacyFlatPairOutbox(peerId, localId, root);
		for (const side of ROUTE_SIDES) {
			const items = routedOutboxForPair(peerId, localId, root, side);
			if (items.length === 0) {
				const sideDir = outboxPairDir(peerId, localId, side, root);
				if (lstatSync(sideDir, { throwIfNoEntry: false }) !== undefined && entryNames(sideDir).length === 0) {
					removeQuietly(sideDir);
				}
				continue;
			}
			const route = mailRoute(peerId, localId, root, side);
			let routeInvalidReason: string | null = null;
			if (route === null) {
				routeInvalidReason = `no valid mail route between session:${localId} and session:${peerId}`;
			} else if (side === "lead") {
				const reg = registeredEndpoint(route.hostId);
				if (!reg.ok) {
					removeMailRoute(peerId, localId, root, "lead");
					routeInvalidReason = reg.reason;
				} else if (reg.value.pin.endpointHash !== route.endpointHash) {
					removeMailRoute(peerId, localId, root, "lead");
					routeInvalidReason = `fleet host "${route.hostId}" registration changed; refusing queued mail`;
				}
			}

			for (const item of items) {
				if (item.entry === null) {
					settleRouted(peerId, localId, refusedReceipt(item.id, "malformed routed outbox entry"), root, side);
					continue;
				}
				const expiresAt = Date.parse(item.entry.expiresAt);
				if (!Number.isFinite(expiresAt) || expiresAt <= now) {
					const reason = item.entry.attempted
						? UNCONFIRMED_DELIVERY_REASON
						: `mail to session:${peerId} expired before delivery to its remote host`;
					settleRouted(peerId, localId, refusedReceipt(item.id, reason), root, side);
					continue;
				}
				if (routeInvalidReason !== null) {
					const reason = item.entry.attempted ? UNCONFIRMED_DELIVERY_REASON : routeInvalidReason;
					settleRouted(peerId, localId, refusedReceipt(item.id, reason), root, side);
					continue;
				}
				if (route !== null && (route.hostId !== item.entry.hostId || route.endpointHash !== item.entry.endpointHash)) {
					const reason = item.entry.attempted
						? UNCONFIRMED_DELIVERY_REASON
						: `mail route for session:${peerId} changed before delivery`;
					settleRouted(peerId, localId, refusedReceipt(item.id, reason), root, side);
				}
			}
		}
		const pairBase = outboxPairBaseDir(peerId, localId, root);
		if (lstatSync(pairBase, { throwIfNoEntry: false }) !== undefined && entryNames(pairBase).length === 0) {
			removeQuietly(pairBase);
		}
		const peerOutbox = join(outboxDir(root), peerId);
		if (lstatSync(peerOutbox, { throwIfNoEntry: false }) !== undefined && entryNames(peerOutbox).length === 0) {
			removeQuietly(peerOutbox);
		}
	}
}

function hasUnreadMail(dir: string): boolean {
	return (
		entryNames(join(dir, "incoming")).some((entry) => ENVELOPE_FILE.test(entry)) ||
		entryNames(join(dir, "claimed")).some((entry) => ENVELOPE_FILE.test(entry))
	);
}

/**
 * Remove expired dead mailboxes, nudge sockets, and launches while retaining receipts for RECEIPT_TTL_MS (48 h).
 */
export function sweepMailboxes(root: string = mailboxRoot()): void {
	const now = Date.now();
	const launchCutoff = now - LAUNCH_TTL_MS;
	const receiptCutoff = now - RECEIPT_TTL_MS;
	for (const name of entryNames(root)) {
		if (name.startsWith(".") || name.endsWith(".sock")) continue;
		const dir = join(root, name);
		const owner = readOwnerFromDir(dir);
		if (owner === null) {
			if (hasUnreadMail(dir)) continue;
			try {
				const receipts = join(dir, "receipts");
				const fresh = entryNames(receipts).some((file) => {
					try {
						return statSync(join(receipts, file)).mtimeMs >= receiptCutoff;
					} catch {
						return false;
					}
				});
				if (!fresh && statSync(dir).mtimeMs < receiptCutoff) removeQuietly(dir);
			} catch {
				// Gone concurrently.
			}
			continue;
		}
		if (owner.host !== hostname() || isMailboxOwnerAlive(owner)) continue;
		if (process.platform !== "win32") removeQuietly(join(root, `${name}.sock`));
		if (hasUnreadMail(dir)) {
			try {
				if (statSync(join(dir, "owner.json")).mtimeMs >= launchCutoff) continue;
			} catch {
				continue;
			}
		}
		// Keep receipts/ when dead owner still has fresh routed receipts within 48 h!
		const receipts = join(dir, "receipts");
		const freshReceipts = entryNames(receipts).some((file) => {
			try {
				return statSync(join(receipts, file)).mtimeMs >= receiptCutoff;
			} catch {
				return false;
			}
		});
		if (freshReceipts) {
			removeQuietly(join(dir, "owner.json"));
			removeQuietly(join(dir, "incoming"));
			removeQuietly(join(dir, "claimed"));
			removeQuietly(join(dir, "control"));
			continue;
		}
		removeQuietly(dir);
	}
	for (const name of entryNames(launchDir(root))) {
		try {
			if (statSync(join(launchDir(root), name)).mtimeMs < launchCutoff) unlinkSync(join(launchDir(root), name));
		} catch {
			// Removed concurrently.
		}
	}
}
