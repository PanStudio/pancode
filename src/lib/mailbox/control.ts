// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Owner-fenced local control bridge between the standalone `pancode worker --mail` helper process
 * and each running session's in-process mail host on the same machine, plus the shared challenge-response
 * HMAC proof functions used by both ends of the v2 cross-host relay.
 *
 * No control request is an envelope, model delivery, remote ledger read, or attach join.
 * Every request is bound to the target mailbox's live `owner.json` token and bounded in size, queue depth, and time.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { isRecord } from "../../core/type-guards.js";
import { isSessionAddress, type SessionAddress } from "./envelope.js";
import {
	isMailboxOwnerAlive,
	isSafeMailboxId,
	mailboxRoot,
	nudgeMailbox,
	ownerOnlyDir,
	readBoundedJsonFile,
	readMailboxOwner,
} from "./store.js";
import { parseRemoteSessionCard, parseSessionView, type RemoteSessionCard, type SessionView } from "./watch.js";

const CONTROL_MAX_PENDING = 64;
const CONTROL_REQ_MAX_BYTES = 16 * 1024;
const CONTROL_RES_MAX_BYTES = 256 * 1024;
const CONTROL_DEFAULT_TIMEOUT_MS = 5_000;
const CONTROL_REPLY_TTL_MS = 30_000;
const CONTROL_BACKOFF_MS = [2, 4, 8, 15, 20] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const UUID_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/u;
const HEX_64_RE = /^[0-9a-f]{64}$/u;

export type ControlOp = "list" | "open" | "watch";

export interface ControlRequest {
	v: 1;
	id: string;
	ownerToken: string;
	op: ControlOp;
	lead: SessionAddress;
	leadNonce: string;
	challenge: string;
	expiresAt: number;
	peerProof?: string;
	launchProof?: string;
	openKind?: "launch" | "peer";
	watchQ?: string;
}

export type ControlReply =
	| { v: 1; id: string; ownerToken: string; op: "list"; ok: true; card: RemoteSessionCard }
	| { v: 1; id: string; ownerToken: string; op: "list"; ok: false }
	| {
			v: 1;
			id: string;
			ownerToken: string;
			op: "open";
			ok: true;
			kind: "launch" | "peer";
			proof: string;
			returnHash: string;
	  }
	| { v: 1; id: string; ownerToken: string; op: "open"; ok: false; code: "unavailable" }
	| { v: 1; id: string; ownerToken: string; op: "watch"; ok: true; view: SessionView }
	| { v: 1; id: string; ownerToken: string; op: "watch"; ok: false; code: "unavailable" };

/** Domain-separated HMAC-SHA256 hex digest over a secret (launch token or cross-host workspace key). */
function hmacHex(secret: string, domain: string): string {
	return createHmac("sha256", secret).update(domain).digest("hex");
}

/** Constant-time equality check for two 64-char hex HMAC proofs. */
export function verifyProofHex(expected: string, actual: string | undefined): boolean {
	if (actual === undefined || !HEX_64_RE.test(expected) || !HEX_64_RE.test(actual)) return false;
	return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));
}

/** Proof sent by lead on `list` to discover same-workspace peers without revealing its workspace key. */
export function computePeerListProof(
	workspaceKey: string,
	leadNonce: string,
	challenge: string,
	lead: SessionAddress,
): string {
	return hmacHex(workspaceKey, `pancode-mail-v2:peer-list:${leadNonce}:${challenge}:${lead}`);
}

/** Proof sent by lead on `list` for one known direct child using its ledger-recorded 128-bit launch token. */
export function computeChildListProof(
	launchToken: string,
	leadNonce: string,
	challenge: string,
	lead: SessionAddress,
	child: SessionAddress,
): string {
	return hmacHex(launchToken, `pancode-mail-v2:child-list:${leadNonce}:${challenge}:${lead}:${child}`);
}

/** Mutual challenge-response proof for `open` (direction separates lead->host and host->lead so reflection fails). */
export function computeOpenProof(
	secret: string,
	kind: "launch" | "peer",
	direction: "lead->host" | "host->lead",
	leadNonce: string,
	challenge: string,
	lead: SessionAddress,
	to: SessionAddress,
): string {
	return hmacHex(secret, `pancode-mail-v2:open:${kind}:${direction}:${leadNonce}:${challenge}:${lead}:${to}`);
}

/** Direct-creator-only proof for `watch` bound to the connection nonces, pair, and request correlation id `q`. */
export function computeWatchProof(
	launchToken: string,
	leadNonce: string,
	challenge: string,
	lead: SessionAddress,
	to: SessionAddress,
	q: string,
): string {
	return hmacHex(launchToken, `pancode-mail-v2:watch:${leadNonce}:${challenge}:${lead}:${to}:${q}`);
}

function controlReqDir(sessionId: string, root: string): string {
	return join(root, sessionId, "control", "req");
}

function controlResDir(sessionId: string, root: string): string {
	return join(root, sessionId, "control", "res");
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
		rmSync(path, { force: true, maxRetries: 2 });
	} catch {
		// Best-effort cleanup.
	}
}

const REQ_KEYS: ReadonlySet<string> = new Set([
	"v",
	"id",
	"ownerToken",
	"op",
	"lead",
	"leadNonce",
	"challenge",
	"expiresAt",
	"peerProof",
	"launchProof",
	"openKind",
	"watchQ",
]);

function parseControlRequest(value: unknown, expectedId: string): ControlRequest | null {
	if (!isRecord(value)) return null;
	for (const key of Object.keys(value)) {
		if (!REQ_KEYS.has(key)) return null;
	}
	if (value.v !== 1 || value.id !== expectedId || !UUID_RE.test(expectedId)) return null;
	if (typeof value.ownerToken !== "string" || value.ownerToken.length === 0 || value.ownerToken.length > 64) return null;
	if (value.op !== "list" && value.op !== "open" && value.op !== "watch") return null;
	if (typeof value.lead !== "string" || !isSessionAddress(value.lead)) return null;
	if (typeof value.leadNonce !== "string" || !HEX_64_RE.test(value.leadNonce)) return null;
	if (typeof value.challenge !== "string" || !HEX_64_RE.test(value.challenge)) return null;
	if (typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt)) return null;
	if (value.peerProof !== undefined && (typeof value.peerProof !== "string" || !HEX_64_RE.test(value.peerProof)))
		return null;
	if (value.launchProof !== undefined && (typeof value.launchProof !== "string" || !HEX_64_RE.test(value.launchProof)))
		return null;
	if (value.openKind !== undefined && value.openKind !== "launch" && value.openKind !== "peer") return null;
	if (value.watchQ !== undefined && (typeof value.watchQ !== "string" || !UUID_RE.test(value.watchQ))) return null;
	return {
		v: 1,
		id: expectedId,
		ownerToken: value.ownerToken,
		op: value.op,
		lead: value.lead,
		leadNonce: value.leadNonce,
		challenge: value.challenge,
		expiresAt: value.expiresAt,
		...(value.peerProof !== undefined ? { peerProof: value.peerProof } : {}),
		...(value.launchProof !== undefined ? { launchProof: value.launchProof } : {}),
		...(value.openKind !== undefined ? { openKind: value.openKind } : {}),
		...(value.watchQ !== undefined ? { watchQ: value.watchQ } : {}),
	};
}

function parseControlReply(
	value: unknown,
	expectedId: string,
	expectedOwnerToken: string,
	expectedOp: ControlOp,
): ControlReply | null {
	if (!isRecord(value)) return null;
	if (value.v !== 1 || value.id !== expectedId || value.ownerToken !== expectedOwnerToken || value.op !== expectedOp) {
		return null;
	}
	if (typeof value.ok !== "boolean") return null;
	switch (expectedOp) {
		case "list":
			if (!value.ok)
				return Object.keys(value).length === 5
					? { v: 1, id: expectedId, ownerToken: expectedOwnerToken, op: "list", ok: false }
					: null;
			if (Object.keys(value).length !== 6) return null;
			{
				const card = parseRemoteSessionCard(value.card);
				return card === null ? null : { v: 1, id: expectedId, ownerToken: expectedOwnerToken, op: "list", ok: true, card };
			}
		case "open":
			if (!value.ok) {
				return Object.keys(value).length === 6 && value.code === "unavailable"
					? { v: 1, id: expectedId, ownerToken: expectedOwnerToken, op: "open", ok: false, code: "unavailable" }
					: null;
			}
			if (Object.keys(value).length !== 8) return null;
			if (
				(value.kind !== "launch" && value.kind !== "peer") ||
				typeof value.proof !== "string" ||
				!HEX_64_RE.test(value.proof) ||
				typeof value.returnHash !== "string" ||
				!HEX_64_RE.test(value.returnHash)
			) {
				return null;
			}
			return {
				v: 1,
				id: expectedId,
				ownerToken: expectedOwnerToken,
				op: "open",
				ok: true,
				kind: value.kind,
				proof: value.proof,
				returnHash: value.returnHash,
			};
		case "watch":
			if (!value.ok) {
				return Object.keys(value).length === 6 && value.code === "unavailable"
					? { v: 1, id: expectedId, ownerToken: expectedOwnerToken, op: "watch", ok: false, code: "unavailable" }
					: null;
			}
			if (Object.keys(value).length !== 6) return null;
			{
				const view = parseSessionView(value.view);
				return view === null ? null : { v: 1, id: expectedId, ownerToken: expectedOwnerToken, op: "watch", ok: true, view };
			}
	}
}

export type ControlRequestInput = Omit<ControlRequest, "v" | "id" | "ownerToken" | "expiresAt">;

function isAborted(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
}

/**
 * Send one owner-fenced local control request from `worker --mail` to a live local session's mail host
 * and await its bounded reply. Returns null on timeout, dead/changed owner, queue full, or abort.
 */
export async function sendControlRequest(
	sessionId: string,
	ownerToken: string,
	input: ControlRequestInput,
	root: string = mailboxRoot(),
	timeoutMs: number = CONTROL_DEFAULT_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<ControlReply | null> {
	if (!isSafeMailboxId(sessionId) || ownerToken.length === 0 || isAborted(signal)) return null;
	const owner = readMailboxOwner(sessionId, root);
	if (owner === null || owner.sessionId !== sessionId || owner.token !== ownerToken || !isMailboxOwnerAlive(owner)) {
		return null;
	}
	const reqDir = controlReqDir(sessionId, root);
	const resDir = controlResDir(sessionId, root);
	const id = randomUUID();
	const reqPath = join(reqDir, `${id}.json`);
	const resPath = join(resDir, `${id}.json`);
	const boundedTimeout = Math.max(50, Math.min(timeoutMs, 15_000));
	const request: ControlRequest = {
		v: 1,
		id,
		ownerToken,
		...input,
		expiresAt: Date.now() + boundedTimeout,
	};
	try {
		ownerOnlyDir(join(root, sessionId, "control"));
		ownerOnlyDir(reqDir);
		ownerOnlyDir(resDir);
		if (entryNames(reqDir).length >= CONTROL_MAX_PENDING) return null;
		const serialized = JSON.stringify(request);
		if (Buffer.byteLength(serialized, "utf8") > CONTROL_REQ_MAX_BYTES) return null;
		safeResourceWrite(reqPath, serialized, { mode: 0o600, durable: false });
		nudgeMailbox(sessionId, root);
	} catch {
		removeQuietly(reqPath);
		return null;
	}

	const deadline = performance.now() + boundedTimeout;
	let step = 0;
	try {
		for (;;) {
			if (isAborted(signal)) return null;
			const raw = readBoundedJsonFile(resPath, CONTROL_RES_MAX_BYTES);
			if (raw !== null) {
				return parseControlReply(raw, id, ownerToken, input.op);
			}
			const current = readMailboxOwner(sessionId, root);
			if (current === null || current.token !== ownerToken || !isMailboxOwnerAlive(current)) return null;
			const left = deadline - performance.now();
			if (left <= 0) return null;
			const waitMs = CONTROL_BACKOFF_MS[Math.min(step, CONTROL_BACKOFF_MS.length - 1)] ?? 20;
			step += 1;
			await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, left)));
		}
	} finally {
		removeQuietly(reqPath);
		removeQuietly(resPath);
	}
}

/**
 * Drain valid, unexpired local control requests addressed to this mailbox's current owner token.
 * Removes malformed, mismatched, or expired files as it scans.
 */
export function takeControlRequests(
	sessionId: string,
	expectedOwnerToken: string,
	root: string = mailboxRoot(),
): ControlRequest[] {
	if (!isSafeMailboxId(sessionId)) return [];
	const reqDir = controlReqDir(sessionId, root);
	const now = Date.now();
	const taken: ControlRequest[] = [];
	for (const name of entryNames(reqDir)) {
		const id = UUID_FILE_RE.exec(name)?.[1];
		const full = join(reqDir, name);
		if (id === undefined) {
			removeQuietly(full);
			continue;
		}
		const parsed = parseControlRequest(readBoundedJsonFile(full, CONTROL_REQ_MAX_BYTES), id);
		removeQuietly(full);
		if (parsed === null || parsed.ownerToken !== expectedOwnerToken || parsed.expiresAt <= now) continue;
		taken.push(parsed);
	}
	return taken;
}

/** Write one owner-fenced control reply and prune stale replies older than 30 s. */
export function writeControlReply(sessionId: string, reply: ControlReply, root: string = mailboxRoot()): void {
	if (!isSafeMailboxId(sessionId)) return;
	const resDir = controlResDir(sessionId, root);
	try {
		ownerOnlyDir(resDir);
		const serialized = JSON.stringify(reply);
		if (Buffer.byteLength(serialized, "utf8") > CONTROL_RES_MAX_BYTES) return;
		safeResourceWrite(join(resDir, `${reply.id}.json`), serialized, { mode: 0o600, durable: false });
	} catch {
		return;
	}
	const cutoff = Date.now() - CONTROL_REPLY_TTL_MS;
	for (const name of entryNames(resDir)) {
		try {
			if (statSync(join(resDir, name)).mtimeMs < cutoff) removeQuietly(join(resDir, name));
		} catch {
			// Removed concurrently by requester.
		}
	}
}
