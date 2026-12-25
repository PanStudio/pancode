// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClientCredential, ClientIdentity, TailnetDevice } from "../../contracts/auth.js";
import { sha256Hex } from "../launcher/fs-util.js";
import { safeResourceWrite } from "../pancode/http-shims.js";
import { AppProblem } from "./problem.js";

/**
 * Only remembered tailnet browsers survive a restart. A window
 * rotates its credential every few minutes, and the one it replaced stops working a minute later. The
 * lifetime bounds how long a window may stay silent and still come back signed in: a laptop that slept
 * overnight or a phone locked over a weekend (#2) cannot rotate, and on another machine a fresh launch
 * link means a shell on the server. One that slept past it signs in again and asks to resume its old id,
 * which it gets back because no live credential holds it.
 */
export const CREDENTIAL_TTL_MS = 7 * 24 * 60 * 60_000;
/**
 * A launcher proves the launch token again whenever it likes, and every CLI process that asks the app
 * anything opens a client. With a browser's lifetime those would fill the client bound within days and
 * push out the browser that is asleep, so they keep the short one.
 */
export const LAUNCHER_TTL_MS = 15 * 60_000;
const ROTATE_AFTER_MS = 7.5 * 60_000;
/** A request already in flight with the old credential when the window rotated still lands. */
export const ROTATION_GRACE_MS = 60_000;
export const TICKET_TTL_MS = 30_000;
/** A launch ticket rides in the URL handed to a browser opener, so it opens one client, once, briefly. */
const LAUNCH_TICKET_TTL_MS = 60_000;
/**
 * A link for the `--listen` address is printed for a person to carry to another machine by hand, which takes
 * longer than a minute (#2). It still opens one client, once.
 */
const NETWORK_LAUNCH_TICKET_TTL_MS = 10 * 60_000;
const MAX_LAUNCH_TICKETS = 64;
const LAUNCH_CHALLENGE_TTL_MS = 60_000;
/** A challenge is 32 bytes, 43 base64url characters: a nonce, its expiry in whole seconds and their truncated MAC. */
const CHALLENGE_NONCE_BYTES = 12;
const CHALLENGE_MAC_BYTES = 16;
/** A client with no open event stream still counts as present this long after its last request. */
export const PRESENCE_MS = 30_000;
const MAX_CLIENTS = 256;
const MAX_TICKETS = 1024;

export interface ClientRecord extends ClientIdentity {
	lastSeen: number;
	streams: number;
	/** Requests still to be answered. They count as presence too, but only `streams` decides when its links close. */
	requests: number;
	/** Ends each event stream this client holds open, so a revoked credential stops hearing the server at once. */
	enders: Set<() => void>;
	/** How long a credential issued to this client lives. */
	ttl: number;
	/** True for browsers signed in at the tailnet address, which persist across restarts. */
	persistent: boolean;
	credential: { hash: string; expiresAt: number };
	previous: { hash: string; expiresAt: number } | null;
}

interface PersistedTailnetDevice {
	id: string;
	label: string;
	lastSeen: string;
	credential: { hash: string; expiresAt: number };
	previous?: { hash: string; expiresAt: number };
}

const MAX_TAILNET_DEVICES_BYTES = 128 * 1024;
const HASH_RE = /^[a-f0-9]{64}$/u;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/u;
const LAST_SEEN_PERSIST_MS = 60_000;

/** Path to the private 0600 file holding persisted tailnet browser hashes, labels and last-seen times. */
export function tailnetDevicesFile(stateRoot: string): string {
	return join(stateRoot, "gui", "tailnet-devices.json");
}

function readPersistedTailnetDevices(file: string, now: number): PersistedTailnetDevice[] {
	try {
		const info = lstatSync(file);
		if (
			!info.isFile() ||
			info.isSymbolicLink() ||
			// None is left when the app replaces the file during the lstat; the read below opens the new one.
			info.nlink > 1 ||
			info.size > MAX_TAILNET_DEVICES_BYTES ||
			(process.platform !== "win32" && (info.mode & 0o077) !== 0) ||
			(process.getuid && info.uid !== process.getuid())
		)
			return [];
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
		const doc = parsed as { v?: unknown; devices?: unknown };
		if (doc.v !== 1 || !Array.isArray(doc.devices)) return [];
		const valid: PersistedTailnetDevice[] = [];
		for (const item of doc.devices.slice(0, MAX_CLIENTS)) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const row = item as Record<string, unknown>;
			if (
				typeof row.id !== "string" ||
				!CLIENT_ID_RE.test(row.id) ||
				typeof row.label !== "string" ||
				row.label.length < 1 ||
				row.label.length > 80 ||
				typeof row.lastSeen !== "string"
			)
				continue;
			const lastSeenMs = Date.parse(row.lastSeen);
			if (!Number.isFinite(lastSeenMs) || now - lastSeenMs >= CREDENTIAL_TTL_MS) continue;
			const cred = row.credential as { hash?: unknown; expiresAt?: unknown } | undefined;
			if (
				!cred ||
				typeof cred.hash !== "string" ||
				!HASH_RE.test(cred.hash) ||
				typeof cred.expiresAt !== "number" ||
				!Number.isFinite(cred.expiresAt)
			)
				continue;
			const prev = row.previous as { hash?: unknown; expiresAt?: unknown } | undefined;
			const previous =
				prev &&
				typeof prev.hash === "string" &&
				HASH_RE.test(prev.hash) &&
				typeof prev.expiresAt === "number" &&
				Number.isFinite(prev.expiresAt) &&
				prev.expiresAt > now
					? { hash: prev.hash, expiresAt: prev.expiresAt }
					: undefined;
			if (cred.expiresAt <= now && !previous) continue;
			valid.push({
				id: row.id,
				label: row.label,
				lastSeen: new Date(lastSeenMs).toISOString(),
				credential: { hash: cred.hash, expiresAt: cred.expiresAt },
				...(previous ? { previous } : {}),
			});
		}
		return valid;
	} catch {
		// Missing or unreadable device state starts with no remembered tailnet browsers.
		return [];
	}
}

/** Public summary of persisted tailnet browsers for `pancode gui background status`. */
export function readTailnetDeviceSummaries(
	stateRoot: string,
	now: () => number = Date.now,
): Array<{ id: string; label: string; lastSeen: string }> {
	return readPersistedTailnetDevices(tailnetDevicesFile(stateRoot), now()).map(({ id, label, lastSeen }) => ({
		id,
		label,
		lastSeen,
	}));
}

const secret = () => randomBytes(32).toString("base64url");

export class ClientRegistry {
	private readonly clients = new Map<string, ClientRecord>();
	private readonly byCredential = new Map<string, string>();
	private readonly tickets = new Map<string, { clientId: string; expiresAt: number }>();
	private readonly launchTickets = new Map<string, number>();
	/** Signs this process's launch challenges, so issuing one stores nothing an unauthenticated caller can fill. */
	private readonly challengeKey = randomBytes(32);
	/** Challenges a valid proof has spent, until they expire. Only a holder of the launch token adds one. */
	private readonly spentChallenges = new Map<string, number>();
	private persistAfter = 0;
	private dirty = false;
	constructor(
		private readonly now: () => number = Date.now,
		private readonly tailnetStateFile?: string,
	) {
		if (tailnetStateFile) this.loadPersisted(tailnetStateFile);
	}

	/** Issue a credential to a client that presented a launch ticket, a launch proof or a live credential. */
	open(label: string | undefined, resume?: string, ttl = CREDENTIAL_TTL_MS, persistent = false): ClientCredential {
		const now = this.now();
		const held = resume === undefined ? undefined : this.clients.get(resume);
		// A live credential still holds the id: a duplicated tab or a second process gets its own.
		const resumable = resume !== undefined && (!held || this.expired(held, now));
		if (held && resumable) {
			// The same record, so an event stream it still holds keeps counting as its presence.
			this.byCredential.delete(held.credential.hash);
			if (held.previous) this.byCredential.delete(held.previous.hash);
			held.previous = null;
			held.lastSeen = now;
			held.ttl = ttl;
			if (persistent) held.persistent = true;
			// The same window, so it keeps the name other windows already know it by.
			return this.issue(held, now);
		}
		this.prune(now);
		const record: ClientRecord = {
			clientId: resumable ? resume : randomBytes(9).toString("base64url"),
			label: this.distinct(label?.trim() || "Client"),
			lastSeen: now,
			streams: 0,
			requests: 0,
			enders: new Set(),
			ttl,
			persistent,
			credential: { hash: "", expiresAt: 0 },
			previous: null,
		};
		this.clients.set(record.clientId, record);
		return this.issue(record, now);
	}

	/** The client a bearer credential belongs to, or null when no live credential matches it. */
	authenticate(credential: string): ClientRecord | null {
		const now = this.now();
		const hash = sha256Hex(credential);
		const id = this.byCredential.get(hash);
		const record = id === undefined ? undefined : this.clients.get(id);
		if (!record) return null;
		if (now - record.lastSeen >= record.ttl) return null;
		const valid =
			(record.credential.hash === hash && record.credential.expiresAt > now) ||
			(record.previous?.hash === hash && record.previous.expiresAt > now);
		if (!valid) return null;
		record.lastSeen = now;
		if (record.persistent && this.tailnetStateFile) this.dirty = true;
		if (this.dirty && now >= this.persistAfter) this.persist(now);
		return record;
	}

	rotate(record: ClientRecord): ClientCredential {
		const now = this.now();
		if (record.previous) this.byCredential.delete(record.previous.hash);
		record.previous = {
			hash: record.credential.hash,
			expiresAt: Math.min(record.credential.expiresAt, now + ROTATION_GRACE_MS),
		};
		record.lastSeen = now;
		return this.issue(record, now);
	}

	ticket(record: ClientRecord) {
		const now = this.now();
		for (const [hash, entry] of this.tickets) if (entry.expiresAt <= now) this.tickets.delete(hash);
		// Oldest first: a client that floods tickets loses its own unused ones, not the bound.
		while (this.tickets.size >= MAX_TICKETS) this.tickets.delete(this.tickets.keys().next().value as string);
		const ticket = secret();
		this.tickets.set(sha256Hex(ticket), { clientId: record.clientId, expiresAt: now + TICKET_TTL_MS });
		return { ticket, expiresIn: TICKET_TTL_MS / 1000 };
	}

	/** Single use: a ticket read from a log or a history entry opens nothing. */
	redeem(ticket: string): ClientRecord | null {
		const hash = sha256Hex(ticket);
		const entry = this.tickets.get(hash);
		this.tickets.delete(hash);
		const now = this.now();
		if (!entry || entry.expiresAt <= now) return null;
		const record = this.clients.get(entry.clientId);
		if (!record) return null;
		record.lastSeen = now;
		return record;
	}

	/**
	 * A single-use ticket that opens one new client, minted for a URL a launcher opens instead of the launch token;
	 * `network` mints one for the `--listen` address.
	 */
	launchTicket(network = false) {
		const now = this.now();
		for (const [hash, expiresAt] of this.launchTickets) if (expiresAt <= now) this.launchTickets.delete(hash);
		while (this.launchTickets.size >= MAX_LAUNCH_TICKETS)
			this.launchTickets.delete(this.launchTickets.keys().next().value as string);
		const ttl = network ? NETWORK_LAUNCH_TICKET_TTL_MS : LAUNCH_TICKET_TTL_MS;
		const ticket = secret();
		this.launchTickets.set(sha256Hex(ticket), now + ttl);
		return { ticket, expiresIn: ttl / 1000 };
	}

	redeemLaunch(ticket: string) {
		const hash = sha256Hex(ticket);
		const expiresAt = this.launchTickets.get(hash);
		this.launchTickets.delete(hash);
		return expiresAt !== undefined && expiresAt > this.now();
	}

	/**
	 * A challenge for a launcher's proof of the launch token; anyone may ask, and it opens nothing alone. It is
	 * signed rather than stored, so no number of requests can push out the one a launcher is about to answer.
	 */
	launchChallenge() {
		const nonce = randomBytes(CHALLENGE_NONCE_BYTES);
		const expiry = Buffer.alloc(4);
		expiry.writeUInt32BE(Math.ceil((this.now() + LAUNCH_CHALLENGE_TTL_MS) / 1000));
		const body = Buffer.concat([nonce, expiry]);
		const challenge = Buffer.concat([body, this.challengeMac(body)]).toString("base64url");
		return { challenge, expiresIn: LAUNCH_CHALLENGE_TTL_MS / 1000 };
	}

	/**
	 * True when `challenge` is one this process issued, unexpired and unspent, and `prove` accepts the proof over
	 * it; the challenge is then spent. A wrong proof spends nothing: a caller can ask for any number of
	 * challenges, so a spent one would not limit guesses, and a guess at the proof's MAC cannot succeed.
	 */
	redeemChallenge(challenge: string, prove: () => boolean) {
		const now = this.now();
		for (const [hash, expiresAt] of this.spentChallenges) if (expiresAt <= now) this.spentChallenges.delete(hash);
		const raw = Buffer.from(challenge, "base64url");
		if (raw.length !== CHALLENGE_NONCE_BYTES + 4 + CHALLENGE_MAC_BYTES || raw.toString("base64url") !== challenge)
			return false;
		const body = raw.subarray(0, CHALLENGE_NONCE_BYTES + 4);
		if (!timingSafeEqual(raw.subarray(body.length), this.challengeMac(body))) return false;
		const expiresAt = body.readUInt32BE(CHALLENGE_NONCE_BYTES) * 1000;
		const hash = sha256Hex(challenge);
		if (expiresAt <= now || this.spentChallenges.has(hash) || !prove()) return false;
		this.spentChallenges.set(hash, expiresAt);
		return true;
	}

	private challengeMac(body: Buffer) {
		return createHmac("sha256", this.challengeKey)
			.update("pancode-gui/challenge/v1|")
			.update(body)
			.digest()
			.subarray(0, CHALLENGE_MAC_BYTES);
	}

	/** Count an open event stream as presence; the returned function ends it. `end` closes it from this side. */
	stream(record: ClientRecord, end: () => void = () => {}) {
		record.enders.add(end);
		const release = this.hold(record, "streams");
		return () => {
			record.enders.delete(end);
			release();
		};
	}

	/** Count a request as presence until the returned function says it was answered, or its connection closes. */
	request(record: ClientRecord, closed: AbortSignal) {
		const release = this.hold(record, "requests");
		closed.addEventListener("abort", release, { once: true });
		return release;
	}

	private hold(record: ClientRecord, kind: "streams" | "requests") {
		record[kind] += 1;
		let open = true;
		return () => {
			if (!open) return;
			open = false;
			record[kind] -= 1;
			record.lastSeen = this.now();
		};
	}

	/**
	 * A client that signs out: its credential, the one still in rotation grace and its unspent tickets
	 * stop working now rather than at expiry, and its event streams close. Its id is free to be issued again.
	 */
	revoke(record: ClientRecord) {
		this.drop(record);
		for (const [hash, entry] of this.tickets) if (entry.clientId === record.clientId) this.tickets.delete(hash);
		for (const end of [...record.enders]) end();
		if (record.persistent && !this.persist(this.now()))
			throw new AppProblem(
				"unavailable",
				"The device was disconnected, but PanCode could not save the sign-out. Check the state directory before restarting.",
			);
	}

	/** Remembered tailnet browsers that survive restarts, newest activity first. */
	tailnetDevices(currentClientId?: string): TailnetDevice[] {
		const now = this.now();
		this.prune(now);
		return [...this.clients.values()]
			.filter((record) => record.persistent && !this.expired(record, now))
			.sort((left, right) => right.lastSeen - left.lastSeen)
			.map((record) => ({
				id: record.clientId,
				label: record.label,
				lastSeen: new Date(record.lastSeen).toISOString(),
				current: record.clientId === currentClientId,
				active: record.streams > 0,
			}));
	}

	tailnetDevice(id: string): ClientRecord | null {
		const record = this.clients.get(id);
		return record?.persistent ? record : null;
	}

	/** Flush throttled last-seen updates and any failed device writes before server shutdown. */
	flush(): void {
		if (this.dirty) this.persist(this.now());
	}

	identity(id: string): ClientIdentity | null {
		const record = this.clients.get(id);
		return record ? { clientId: record.clientId, label: record.label } : null;
	}

	/** Present: an event stream is open, a request waits for its answer, or one did within the presence window. */
	present(id: string) {
		const record = this.clients.get(id);
		return !!record && (record.streams + record.requests > 0 || this.now() - record.lastSeen < PRESENCE_MS);
	}

	/**
	 * Clients other than `except` holding an event stream open: a window that can hear a launch. A window
	 * of a server that restarted holds none, since its credential died with that server.
	 *
	 * The count does not say which window is live or where it is: a background browser tab and another
	 * machine's window that reaches this app through a fleet proxy count too. The launcher therefore raises
	 * only a window whose title says it is connected (`DISCONNECTED_TITLE` marks one that is not); when no
	 * such window is on this desktop, it opens the fresh link.
	 */
	liveWindows(except: ClientRecord) {
		let count = 0;
		for (const record of this.clients.values()) if (record !== except && record.streams > 0) count += 1;
		return count;
	}

	get size() {
		return this.clients.size;
	}

	private issue(record: ClientRecord, now: number): ClientCredential {
		const credential = secret();
		const hash = sha256Hex(credential);
		record.credential = { hash, expiresAt: now + record.ttl };
		this.byCredential.set(hash, record.clientId);
		if (record.persistent) this.persist(now);
		return {
			clientId: record.clientId,
			label: record.label,
			credential,
			expiresAt: new Date(record.credential.expiresAt).toISOString(),
			expiresIn: record.ttl / 1000,
			rotateIn: Math.min(ROTATE_AFTER_MS, record.ttl / 2) / 1000,
		};
	}

	/** A sleeping window can return under its old credential and must still have its own name. */
	private distinct(label: string) {
		const taken = new Set(Array.from(this.clients.values(), (record) => record.label));
		if (!taken.has(label)) return label;
		const base = label.slice(0, 74);
		for (let n = 2; ; n += 1) if (!taken.has(`${base} ${n}`)) return `${base} ${n}`;
	}

	private expired(record: ClientRecord, now: number) {
		return (
			now - record.lastSeen >= record.ttl ||
			(record.credential.expiresAt <= now && (record.previous?.expiresAt ?? 0) <= now)
		);
	}

	private drop(record: ClientRecord) {
		this.byCredential.delete(record.credential.hash);
		if (record.previous) this.byCredential.delete(record.previous.hash);
		this.clients.delete(record.clientId);
	}

	/** Forget expired clients without a stream or a request, then the least recently seen idle ones past the bound. */
	private prune(now: number) {
		let droppedPersistent = false;
		for (const record of this.clients.values())
			if (record.streams + record.requests === 0 && this.expired(record, now)) {
				if (record.persistent) droppedPersistent = true;
				this.drop(record);
			}
		if (this.clients.size >= MAX_CLIENTS) {
			const idle = [...this.clients.values()].filter((record) => record.streams + record.requests === 0);
			idle.sort((a, b) => a.lastSeen - b.lastSeen);
			for (const record of idle.slice(0, this.clients.size - MAX_CLIENTS + 1)) {
				if (record.persistent) droppedPersistent = true;
				this.drop(record);
			}
		}
		if (droppedPersistent) this.persist(now);
	}

	private loadPersisted(file: string): void {
		const now = this.now();
		for (const entry of readPersistedTailnetDevices(file, now)) {
			const record: ClientRecord = {
				clientId: entry.id,
				label: entry.label,
				lastSeen: Date.parse(entry.lastSeen),
				streams: 0,
				requests: 0,
				enders: new Set(),
				ttl: CREDENTIAL_TTL_MS,
				persistent: true,
				credential: { ...entry.credential },
				previous: entry.previous ? { ...entry.previous } : null,
			};
			this.clients.set(record.clientId, record);
			this.byCredential.set(record.credential.hash, record.clientId);
			if (record.previous) this.byCredential.set(record.previous.hash, record.clientId);
		}
		this.persistAfter = now + LAST_SEEN_PERSIST_MS;
	}

	private persist(now: number): boolean {
		if (!this.tailnetStateFile) return true;
		this.dirty = true;
		const devices: PersistedTailnetDevice[] = [];
		for (const record of this.clients.values()) {
			if (!record.persistent || this.expired(record, now)) continue;
			devices.push({
				id: record.clientId,
				label: record.label,
				lastSeen: new Date(record.lastSeen).toISOString(),
				credential: { ...record.credential },
				...(record.previous && record.previous.expiresAt > now ? { previous: { ...record.previous } } : {}),
			});
		}
		try {
			safeResourceWrite(this.tailnetStateFile, `${JSON.stringify({ v: 1, devices }, null, 2)}\n`, { mode: 0o600 });
			this.persistAfter = now + LAST_SEEN_PERSIST_MS;
			this.dirty = false;
			return true;
		} catch (error) {
			// The next request, even from a local window, must retry a failed write without the last-seen throttle.
			this.persistAfter = 0;
			console.error(
				"[pancode:gui] Could not save signed-in devices:",
				error instanceof Error ? error.message : String(error),
			);
			return false;
		}
	}
}
