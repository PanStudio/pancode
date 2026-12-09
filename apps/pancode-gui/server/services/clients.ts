// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ClientCredential, ClientIdentity } from "../../contracts/auth.js";
import { sha256Hex } from "../launcher/fs-util.js";

/**
 * Credentials live only in this process, so a restart or a stop revokes every one of them. A window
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
	/** Ends each event stream this client holds open, so a revoked credential stops hearing the server at once. */
	enders: Set<() => void>;
	/** How long a credential issued to this client lives. */
	ttl: number;
	credential: { hash: string; expiresAt: number };
	previous: { hash: string; expiresAt: number } | null;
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
	constructor(private readonly now: () => number = Date.now) {}

	/** Issue a credential to a client that presented a launch ticket, a launch proof or a live credential. */
	open(label: string | undefined, resume?: string, ttl = CREDENTIAL_TTL_MS): ClientCredential {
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
			// The same window, so it keeps the name other windows already know it by.
			return this.issue(held, now);
		}
		this.prune(now);
		const record: ClientRecord = {
			clientId: resumable ? resume : randomBytes(9).toString("base64url"),
			label: this.distinct(label?.trim() || "Client"),
			lastSeen: now,
			streams: 0,
			enders: new Set(),
			ttl,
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
		const valid =
			(record.credential.hash === hash && record.credential.expiresAt > now) ||
			(record.previous?.hash === hash && record.previous.expiresAt > now);
		if (!valid) return null;
		record.lastSeen = now;
		return record;
	}

	rotate(record: ClientRecord): ClientCredential {
		const now = this.now();
		if (record.previous) this.byCredential.delete(record.previous.hash);
		record.previous = {
			hash: record.credential.hash,
			expiresAt: Math.min(record.credential.expiresAt, now + ROTATION_GRACE_MS),
		};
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
		record.streams += 1;
		record.enders.add(end);
		let open = true;
		return () => {
			if (!open) return;
			open = false;
			record.streams -= 1;
			record.enders.delete(end);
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
	}

	identity(id: string): ClientIdentity | null {
		const record = this.clients.get(id);
		return record ? { clientId: record.clientId, label: record.label } : null;
	}

	/** Present: an event stream is open, or a request arrived within the presence window. */
	present(id: string) {
		const record = this.clients.get(id);
		return !!record && (record.streams > 0 || this.now() - record.lastSeen < PRESENCE_MS);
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
		return record.credential.expiresAt <= now && (record.previous?.expiresAt ?? 0) <= now;
	}

	private drop(record: ClientRecord) {
		this.byCredential.delete(record.credential.hash);
		if (record.previous) this.byCredential.delete(record.previous.hash);
		this.clients.delete(record.clientId);
	}

	/** Forget expired clients without a stream, then the least recently seen idle ones past the bound. */
	private prune(now: number) {
		for (const record of this.clients.values()) if (record.streams === 0 && this.expired(record, now)) this.drop(record);
		if (this.clients.size < MAX_CLIENTS) return;
		const idle = [...this.clients.values()].filter((record) => record.streams === 0);
		idle.sort((a, b) => a.lastSeen - b.lastSeen);
		for (const record of idle.slice(0, this.clients.size - MAX_CLIENTS + 1)) this.drop(record);
	}
}
