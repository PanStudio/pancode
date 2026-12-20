// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Cryptographic primitives, canonical encoding, closed wire codecs, and
 * diagnostic redaction for Single-Host SSH Recovery v1 (#41).
 *
 * Shared between `src/worker/` and `src/domains/dispatch/` via
 * `src/lib/worker-wire/` so both ends enforce identical canonical JSON,
 * AEAD AAD, MAC domains, Ed25519 receipt verification, and closed schemas.
 */

import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	hkdfSync,
	type KeyObject,
	randomBytes,
	sign,
	timingSafeEqual,
	verify,
} from "node:crypto";
import { canonicalJsonStrict } from "../../core/canonical-json.js";
import { sha256Hex } from "../../core/hash.js";
import { isRecord } from "../../core/type-guards.js";
import { EMPTY_SHA256_HEX, parseWorkSummary, type WorkSummary } from "./delivery-work.js";

/** Run id regex matching `DETACH_RUN_ID_RE` without creating a module cycle with `spec-contract.ts`. */
const DELIVERY_RUN_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/u;
/** 16 random bytes encoded as 32 lowercase hex characters. */
export const DELIVERY_ID_RE = /^[0-9a-f]{32}$/u;
/** 32 random bytes encoded as 64 lowercase hex characters. */
export const DELIVERY_TOKEN_RE = /^[0-9a-f]{64}$/u;
/** Lowercase hex SHA-256 digest. */
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
/** Exact retention horizon for finalized remote spools: 8 hours in milliseconds. */
export const DELIVERY_TTL_MS = 8 * 60 * 60 * 1000;

export const DELIVERY_LANES = ["bulk", "stderr", "inbox", "work"] as const;
export type DeliveryLane = (typeof DELIVERY_LANES)[number];

export const DELIVERY_FILE_NAMES = [
	"bulk.ndjson",
	"stderr.log",
	"inbox.ndjson",
	"work.bundle.enc",
	"work-files.enc",
] as const;
export type DeliveryFileName = (typeof DELIVERY_FILE_NAMES)[number];

export const DELIVERY_FILE_TO_LANE: Readonly<Record<DeliveryFileName, DeliveryLane>> = Object.freeze({
	"bulk.ndjson": "bulk",
	"stderr.log": "stderr",
	"inbox.ndjson": "inbox",
	"work.bundle.enc": "work",
	"work-files.enc": "work",
});

export const DELIVERY_STATUS_STATES = [
	"running",
	"finished",
	"expired",
	"incomplete",
	"conflict",
	"receipted",
] as const;
export type DeliveryStatusState = (typeof DELIVERY_STATUS_STATES)[number];

const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const BOOT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;
const PROCESS_START_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const ED25519_SIGNATURE_BYTES = 64;
const MAX_ENVELOPE_CIPHERTEXT_BYTES = 16 * 1024 * 1024;
const DIAGNOSTIC_MAX_CHARS = 2048;

export interface DeliveryKeys {
	bulk: Buffer;
	stderr: Buffer;
	inbox: Buffer;
	work: Buffer;
	metaMac: Buffer;
}

export interface FileSpan {
	bytes: number;
	sha256: string;
	count: number;
	firstSeq: number | null;
	lastSeq: number | null;
}

export interface EncryptedRecordEnvelope {
	seq: number;
	iv: string;
	ciphertext: string;
	tag: string;
}

export interface DeliveryRecordWireFrame {
	type: "delivery_record";
	deliveryId: string;
	lane: DeliveryLane;
	file: DeliveryFileName;
	record: EncryptedRecordEnvelope;
}

export interface HomeReceiptPayload {
	kind: "home";
	deliveryId: string;
	root: string;
}

export interface RunningSpoolMeta {
	version: 1;
	runId: string;
	deliveryId: string;
	attempt: number;
	specDigest: string;
	receiptPublicKey: string;
	pid: number;
	processGroupId: number | null;
	processStartId: string | null;
	startBootId: string;
	startElapsedMs: number;
	mac: string;
}

export interface FinalSpoolMeta {
	version: 1;
	runId: string;
	deliveryId: string;
	attempt: number;
	specDigest: string;
	receiptPublicKey: string;
	exitCode: number;
	finalBulkSeq: number;
	finalControlSeq: number;
	lanes: {
		bulk: FileSpan;
		stderr: FileSpan;
		inbox: FileSpan;
		work: { bundle: FileSpan; files: FileSpan } | null;
	};
	work: WorkSummary | null;
	finishedBootId: string;
	finishedMonotonicMs: number;
	expiresAfterMs: typeof DELIVERY_TTL_MS;
	rootDigest: string;
	mac: string;
}

export interface ReceiptTombstone {
	version: 1;
	runId: string;
	deliveryId: string;
	root: string;
	receiptPublicKey: string;
	signature: string;
	finishedBootId: string;
	finishedMonotonicMs: number;
	expiresAfterMs: typeof DELIVERY_TTL_MS;
	mac: string;
}

export interface QuarantineConflict {
	version: 1;
	runId: string;
	deliveryId: string;
	expectedRoot: string;
	observedRoot: string;
	reason: string;
	finishedBootId: string;
	finishedMonotonicMs: number;
	expiresAfterMs: typeof DELIVERY_TTL_MS;
	recordedAtMs: number;
}

export type AttachHandshakeRequest =
	| {
			type: "attach";
			runId: string;
			deliveryId: string;
			token: string;
			fromSeq: number;
			fromControlSeq: number;
	  }
	| {
			type: "status";
			runId: string;
			deliveryId: string;
			token: string;
	  }
	| {
			type: "receipt";
			runId: string;
			deliveryId: string;
			token: string;
			receipt: HomeReceiptPayload;
			signature: string;
	  };

export interface DeliveryStatusResponse {
	type: "delivery_status";
	deliveryId: string;
	state: DeliveryStatusState;
	remainingMs: number | null;
	bulkCount: number | null;
	controlCount: number | null;
	bytes: number | null;
	rootDigest: string | null;
	mac: string;
}

export interface ReceiptConfirmedResponse {
	type: "receipt_confirmed";
	deliveryId: string;
	root: string;
	mac: string;
}

export interface RootDigestInput {
	deliveryId: string;
	runId: string;
	attempt: number;
	specDigest: string;
	exitCode: number;
	finalBulkSeq: number;
	finalControlSeq: number;
	lanes: FinalSpoolMeta["lanes"];
	work: WorkSummary | null;
}

function assertExactKeys(record: Record<string, unknown>, allowed: ReadonlyArray<string>, source: string): void {
	for (const key of Object.keys(record)) {
		if (!allowed.includes(key)) throw new Error(`${source}.${key} is unknown`);
	}
}

function assertNonNegSafeInt(value: unknown, source: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
		throw new Error(`${source} must be a non-negative safe integer`);
	}
	return value;
}

function assertPositiveSafeInt(value: unknown, source: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new Error(`${source} must be a positive safe integer`);
	}
	return value;
}

function assertSafeNumbers(value: unknown, path: string): void {
	if (value === null || typeof value === "string" || typeof value === "boolean") return;
	if (typeof value === "number") {
		if (!Number.isFinite(value) || !Number.isSafeInteger(value) || Object.is(value, -0)) {
			throw new Error(`canonicalDeliveryJson: unsafe or non-integer number at ${path}`);
		}
		return;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) {
			if (value[i] === undefined) throw new Error(`canonicalDeliveryJson: undefined array entry at ${path}[${i}]`);
			assertSafeNumbers(value[i], `${path}[${i}]`);
		}
		return;
	}
	if (typeof value === "object") {
		const rec = value as Record<string, unknown>;
		for (const key of Object.keys(rec)) {
			const child = rec[key];
			if (child === undefined) continue;
			assertSafeNumbers(child, `${path}.${key}`);
		}
		return;
	}
	throw new Error(`canonicalDeliveryJson: unsupported value type ${typeof value} at ${path}`);
}

/**
 * Deterministic UTF-8 sorted-key JSON with no whitespace, safe-integer checks,
 * and strict rejection of non-finite or non-JSON values (`json-sorted-v1`).
 */
export function canonicalDeliveryJson(value: unknown): string {
	assertSafeNumbers(value, "$");
	return canonicalJsonStrict(value);
}

/**
 * Scan raw JSON text for duplicate keys in any object before `JSON.parse`
 * collapses them. Assumes syntactically valid JSON is subsequently parsed.
 */
function hasDuplicateJsonKeys(raw: string): boolean {
	if (raw.charCodeAt(0) === 0xfeff) return true;
	const stack: Array<{ kind: "obj"; keys: Set<string>; expectKey: boolean } | { kind: "arr" }> = [];
	let i = 0;
	const n = raw.length;
	const skipWs = (): void => {
		while (i < n && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\r" || raw[i] === "\n")) i += 1;
	};
	const readString = (): string | null => {
		if (raw[i] !== '"') return null;
		const start = i;
		i += 1;
		while (i < n) {
			const ch = raw[i];
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === '"') {
				i += 1;
				try {
					return JSON.parse(raw.slice(start, i)) as string;
				} catch {
					return null;
				}
			}
			i += 1;
		}
		return null;
	};
	while (i < n) {
		skipWs();
		if (i >= n) break;
		const ch = raw[i];
		const top = stack[stack.length - 1];
		if (ch === "{") {
			stack.push({ kind: "obj", keys: new Set(), expectKey: true });
			i += 1;
			continue;
		}
		if (ch === "}") {
			stack.pop();
			i += 1;
			continue;
		}
		if (ch === "[") {
			stack.push({ kind: "arr" });
			i += 1;
			continue;
		}
		if (ch === "]") {
			stack.pop();
			i += 1;
			continue;
		}
		if (ch === ",") {
			if (top?.kind === "obj") top.expectKey = true;
			i += 1;
			continue;
		}
		if (ch === ":") {
			if (top?.kind === "obj") top.expectKey = false;
			i += 1;
			continue;
		}
		if (ch === '"') {
			const str = readString();
			if (str === null) return true;
			if (top?.kind === "obj" && top.expectKey) {
				if (top.keys.has(str)) return true;
				top.keys.add(str);
				top.expectKey = false;
			}
			continue;
		}
		i += 1;
	}
	return false;
}

/** Parse a JSON text line strictly: no BOM, no duplicate keys, must yield an object. */
export function parseStrictJsonObject(raw: string, source: string): Record<string, unknown> {
	if (raw.length === 0 || raw.charCodeAt(0) === 0xfeff) {
		throw new Error(`${source} must be non-empty UTF-8 JSON without BOM`);
	}
	if (hasDuplicateJsonKeys(raw)) {
		throw new Error(`${source} contains duplicate JSON keys or malformed encoding`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`${source} is not valid JSON`);
	}
	if (!isRecord(parsed)) {
		throw new Error(`${source} must be a JSON object`);
	}
	return parsed;
}

function decodeCanonicalBase64(value: unknown, source: string, maxBytes: number): Buffer {
	if (typeof value !== "string") throw new Error(`${source} must be a base64 string`);
	if (value.length > Math.ceil(maxBytes / 3) * 4 + 4 || !CANONICAL_BASE64_RE.test(value)) {
		throw new Error(`${source} must be canonical base64`);
	}
	const decoded = Buffer.from(value, "base64");
	if (decoded.toString("base64") !== value) {
		throw new Error(`${source} must be canonical base64`);
	}
	if (decoded.byteLength > maxBytes) {
		throw new Error(`${source} exceeds ${maxBytes} bytes`);
	}
	return decoded;
}

function decodeExactBase64(value: unknown, source: string, exactBytes: number): Buffer {
	const decoded = decodeCanonicalBase64(value, source, exactBytes);
	if (decoded.byteLength !== exactBytes) {
		throw new Error(`${source} must decode to exactly ${exactBytes} bytes`);
	}
	return decoded;
}

/** Validate canonical padded DER SPKI base64 for an Ed25519 public key via strict round-trip. */
export function validateEd25519PublicKeyBase64(value: unknown, source = "receiptPublicKey"): string {
	const der = decodeCanonicalBase64(value, source, 256);
	let keyObject: KeyObject;
	try {
		keyObject = createPublicKey({ key: der, format: "der", type: "spki" });
	} catch {
		throw new Error(`${source} is not a valid DER SPKI public key`);
	}
	if (keyObject.asymmetricKeyType !== "ed25519") {
		throw new Error(`${source} must be an Ed25519 public key`);
	}
	const roundTripped = keyObject.export({ format: "der", type: "spki" });
	if (!Buffer.isBuffer(roundTripped) || roundTripped.toString("base64") !== value) {
		throw new Error(`${source} must be canonical DER SPKI base64`);
	}
	return value as string;
}

/** Generate a fresh Ed25519 key pair for one delivery's home receipt authority. */
export function generateReceiptKeyPair(): { publicKeyBase64: string; privateKeyPem: string } {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
		publicKeyEncoding: { format: "der", type: "spki" },
		privateKeyEncoding: { format: "pem", type: "pkcs8" },
	});
	return {
		publicKeyBase64: publicKey.toString("base64"),
		privateKeyPem: privateKey,
	};
}

function parseHomeReceiptPayload(value: unknown, source = "receipt"): HomeReceiptPayload {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["kind", "deliveryId", "root"], source);
	if (value.kind !== "home") throw new Error(`${source}.kind must be 'home'`);
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId must be a 32-char lowercase hex delivery id`);
	}
	if (typeof value.root !== "string" || !SHA256_HEX_RE.test(value.root)) {
		throw new Error(`${source}.root must be a lowercase sha256 hex digest`);
	}
	return { kind: "home", deliveryId: value.deliveryId, root: value.root };
}

/** Sign canonical `J({ kind: "home", deliveryId, root })` with the home Ed25519 private key. */
export function signHomeReceipt(privateKeyPem: string | KeyObject, payload: HomeReceiptPayload): string {
	const validated = parseHomeReceiptPayload(payload, "homeReceipt");
	const keyObject =
		typeof privateKeyPem === "string"
			? createPrivateKey({ key: privateKeyPem, format: "pem", type: "pkcs8" })
			: privateKeyPem;
	if (keyObject.asymmetricKeyType !== "ed25519") {
		throw new Error("signHomeReceipt requires an Ed25519 private key");
	}
	const message = Buffer.from(canonicalDeliveryJson(validated), "utf8");
	return sign(null, message, keyObject).toString("base64");
}

/** Verify an Ed25519 signature over canonical `J({ kind: "home", deliveryId, root })` against pinned SPKI. */
export function verifyHomeReceiptSignature(
	publicKeyBase64: string,
	payload: HomeReceiptPayload,
	signatureBase64: string,
): boolean {
	try {
		const validKey = validateEd25519PublicKeyBase64(publicKeyBase64, "receiptPublicKey");
		const validatedPayload = parseHomeReceiptPayload(payload, "homeReceipt");
		const sigBytes = decodeExactBase64(signatureBase64, "signature", ED25519_SIGNATURE_BYTES);
		const keyObject = createPublicKey({
			key: Buffer.from(validKey, "base64"),
			format: "der",
			type: "spki",
		});
		const message = Buffer.from(canonicalDeliveryJson(validatedPayload), "utf8");
		return verify(null, message, keyObject, sigBytes);
	} catch {
		return false;
	}
}

/** Derive distinct 32-byte HKDF-SHA256 lane and metadata-MAC keys from the delivery token and id. */
export function deriveDeliveryKeys(tokenHex: string, deliveryId: string): DeliveryKeys {
	if (!DELIVERY_TOKEN_RE.test(tokenHex)) {
		throw new Error("deriveDeliveryKeys: token must be 64 lowercase hex characters");
	}
	if (!DELIVERY_ID_RE.test(deliveryId)) {
		throw new Error("deriveDeliveryKeys: deliveryId must be 32 lowercase hex characters");
	}
	const ikm = Buffer.from(tokenHex, "hex");
	const salt = Buffer.from(deliveryId, "hex");
	const derive = (lane: string): Buffer =>
		Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from(`pancode/ssh-delivery/v1/${lane}`, "utf8"), 32));
	return {
		bulk: derive("bulk"),
		stderr: derive("stderr"),
		inbox: derive("inbox"),
		work: derive("work"),
		metaMac: derive("meta-mac"),
	};
}

/** Return the 32-byte encryption key for one data lane (never the MAC key). */
export function laneKeyFor(keys: DeliveryKeys, lane: DeliveryLane): Buffer {
	switch (lane) {
		case "bulk":
			return keys.bulk;
		case "stderr":
			return keys.stderr;
		case "inbox":
			return keys.inbox;
		case "work":
			return keys.work;
	}
}

function recordAad(deliveryId: string, lane: DeliveryLane, seq: number): Buffer {
	return Buffer.from(canonicalDeliveryJson([deliveryId, lane, seq]), "utf8");
}

function assertValidLane(lane: unknown, source: string): DeliveryLane {
	if (typeof lane !== "string" || !(DELIVERY_LANES as ReadonlyArray<string>).includes(lane)) {
		throw new Error(`${source} must be one of: ${DELIVERY_LANES.join(", ")}`);
	}
	return lane as DeliveryLane;
}

function assertValidFileName(file: unknown, source: string): DeliveryFileName {
	if (typeof file !== "string" || !(DELIVERY_FILE_NAMES as ReadonlyArray<string>).includes(file)) {
		throw new Error(`${source} must be one of: ${DELIVERY_FILE_NAMES.join(", ")}`);
	}
	return file as DeliveryFileName;
}

/** Parse and validate one `EncryptedRecordEnvelope` object strictly. */
export function parseEncryptedRecordEnvelope(value: unknown, source = "record"): EncryptedRecordEnvelope {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["seq", "iv", "ciphertext", "tag"], source);
	const seq = assertPositiveSafeInt(value.seq, `${source}.seq`);
	decodeExactBase64(value.iv, `${source}.iv`, AES_GCM_IV_BYTES);
	decodeExactBase64(value.tag, `${source}.tag`, AES_GCM_TAG_BYTES);
	decodeCanonicalBase64(value.ciphertext, `${source}.ciphertext`, MAX_ENVELOPE_CIPHERTEXT_BYTES);
	return {
		seq,
		iv: value.iv as string,
		ciphertext: value.ciphertext as string,
		tag: value.tag as string,
	};
}

/** Parse one canonical envelope line (without trailing LF) and require exact canonical encoding. */
export function parseEncryptedRecordEnvelopeLine(line: string, source = "recordLine"): EncryptedRecordEnvelope {
	const parsed = parseStrictJsonObject(line, source);
	const envelope = parseEncryptedRecordEnvelope(parsed, source);
	if (canonicalDeliveryJson(envelope) !== line) {
		throw new Error(`${source} is not canonical JSON`);
	}
	return envelope;
}

/**
 * Encrypt one delivery record using AES-256-GCM with fresh 12-byte random IV,
 * 16-byte tag, and AAD = UTF-8 `J([deliveryId, lane, seq])`.
 */
export function encryptDeliveryRecord(input: {
	key: Buffer;
	deliveryId: string;
	lane: DeliveryLane;
	seq: number;
	plaintext: string | Uint8Array;
}): { envelope: EncryptedRecordEnvelope; line: string } {
	if (!Buffer.isBuffer(input.key) || input.key.byteLength !== 32) {
		throw new Error("encryptDeliveryRecord: key must be a 32-byte Buffer");
	}
	if (!DELIVERY_ID_RE.test(input.deliveryId)) {
		throw new Error("encryptDeliveryRecord: invalid deliveryId");
	}
	assertValidLane(input.lane, "encryptDeliveryRecord.lane");
	const seq = assertPositiveSafeInt(input.seq, "encryptDeliveryRecord.seq");
	const iv = randomBytes(AES_GCM_IV_BYTES);
	const aad = recordAad(input.deliveryId, input.lane, seq);
	const cipher = createCipheriv("aes-256-gcm", input.key, iv, { authTagLength: AES_GCM_TAG_BYTES });
	cipher.setAAD(aad);
	const plaintextBytes =
		typeof input.plaintext === "string" ? Buffer.from(input.plaintext, "utf8") : Buffer.from(input.plaintext);
	const ciphertext = Buffer.concat([cipher.update(plaintextBytes), cipher.final()]);
	const tag = cipher.getAuthTag();
	const envelope: EncryptedRecordEnvelope = {
		seq,
		iv: iv.toString("base64"),
		ciphertext: ciphertext.toString("base64"),
		tag: tag.toString("base64"),
	};
	return { envelope, line: `${canonicalDeliveryJson(envelope)}\n` };
}

/**
 * Decrypt and authenticate one delivery record envelope. Refuses wrong seq,
 * malformed base64/tag/IV lengths, or AEAD tag mismatch; no plaintext fallback.
 */
export function decryptDeliveryRecord(input: {
	key: Buffer;
	deliveryId: string;
	lane: DeliveryLane;
	expectedSeq: number;
	envelope: unknown;
}): Buffer {
	if (!Buffer.isBuffer(input.key) || input.key.byteLength !== 32) {
		throw new Error("decryptDeliveryRecord: key must be a 32-byte Buffer");
	}
	if (!DELIVERY_ID_RE.test(input.deliveryId)) {
		throw new Error("decryptDeliveryRecord: invalid deliveryId");
	}
	assertValidLane(input.lane, "decryptDeliveryRecord.lane");
	const expectedSeq = assertPositiveSafeInt(input.expectedSeq, "decryptDeliveryRecord.expectedSeq");
	const envelope = parseEncryptedRecordEnvelope(input.envelope, "decryptDeliveryRecord.envelope");
	if (envelope.seq !== expectedSeq) {
		throw new Error(`decryptDeliveryRecord: expected seq ${expectedSeq}, got ${envelope.seq}`);
	}
	const iv = Buffer.from(envelope.iv, "base64");
	const tag = Buffer.from(envelope.tag, "base64");
	const ciphertext = Buffer.from(envelope.ciphertext, "base64");
	const aad = recordAad(input.deliveryId, input.lane, expectedSeq);
	const decipher = createDecipheriv("aes-256-gcm", input.key, iv, { authTagLength: AES_GCM_TAG_BYTES });
	decipher.setAAD(aad);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function hmacHex(macKey: Buffer, domainPrefix: string, body: unknown): string {
	if (!Buffer.isBuffer(macKey) || macKey.byteLength !== 32) {
		throw new Error("delivery MAC key must be a 32-byte Buffer");
	}
	return createHmac("sha256", macKey)
		.update(domainPrefix, "utf8")
		.update(canonicalDeliveryJson(body), "utf8")
		.digest("hex");
}

function constantTimeHexEqual(actualHex: string, expectedHex: string): boolean {
	if (!SHA256_HEX_RE.test(actualHex) || !SHA256_HEX_RE.test(expectedHex)) return false;
	return timingSafeEqual(Buffer.from(actualHex, "hex"), Buffer.from(expectedHex, "hex"));
}

/**
 * Compute the committed root digest over the canonical metadata root body:
 * `H(J({deliveryId,runId,attempt,specDigest,exitCode,bulkCount,controlCount,lanes,work}))`.
 */
export function computeRootDigest(input: RootDigestInput): string {
	return sha256Hex(
		canonicalDeliveryJson({
			deliveryId: input.deliveryId,
			runId: input.runId,
			attempt: input.attempt,
			specDigest: input.specDigest,
			exitCode: input.exitCode,
			bulkCount: input.finalBulkSeq,
			controlCount: input.finalControlSeq,
			lanes: input.lanes,
			work: input.work,
		}),
	);
}

const DOMAIN_FINAL_META = "pancode/ssh-delivery/v1/final-meta:";
const DOMAIN_RUNNING_META = "pancode/ssh-delivery/v1/running-meta:";
const DOMAIN_STATUS = "pancode/ssh-delivery/v1/status:";
const DOMAIN_RECEIPT_CONFIRM = "pancode/ssh-delivery/v1/receipt-confirm:";
const DOMAIN_TOMBSTONE = "pancode/ssh-delivery/v1/receipt-tombstone:";

export function computeMetaMac(metaMacKey: Buffer, metaWithoutMac: Omit<FinalSpoolMeta, "mac">): string {
	return hmacHex(metaMacKey, DOMAIN_FINAL_META, metaWithoutMac);
}

export function verifyMetaMac(metaMacKey: Buffer, meta: FinalSpoolMeta): boolean {
	try {
		const { mac, ...withoutMac } = meta;
		return constantTimeHexEqual(mac, computeMetaMac(metaMacKey, withoutMac));
	} catch {
		return false;
	}
}

export function computeRunningMetaMac(metaMacKey: Buffer, metaWithoutMac: Omit<RunningSpoolMeta, "mac">): string {
	return hmacHex(metaMacKey, DOMAIN_RUNNING_META, metaWithoutMac);
}

export function verifyRunningMetaMac(metaMacKey: Buffer, meta: RunningSpoolMeta): boolean {
	try {
		const { mac, ...withoutMac } = meta;
		return constantTimeHexEqual(mac, computeRunningMetaMac(metaMacKey, withoutMac));
	} catch {
		return false;
	}
}

export function computeStatusMac(metaMacKey: Buffer, statusWithoutMac: Omit<DeliveryStatusResponse, "mac">): string {
	return hmacHex(metaMacKey, DOMAIN_STATUS, statusWithoutMac);
}

export function verifyStatusMac(metaMacKey: Buffer, status: DeliveryStatusResponse): boolean {
	try {
		const { mac, ...withoutMac } = status;
		return constantTimeHexEqual(mac, computeStatusMac(metaMacKey, withoutMac));
	} catch {
		return false;
	}
}

export function computeReceiptConfirmMac(
	metaMacKey: Buffer,
	confirmWithoutMac: Omit<ReceiptConfirmedResponse, "mac">,
): string {
	return hmacHex(metaMacKey, DOMAIN_RECEIPT_CONFIRM, confirmWithoutMac);
}

export function verifyReceiptConfirmMac(metaMacKey: Buffer, confirm: ReceiptConfirmedResponse): boolean {
	try {
		const { mac, ...withoutMac } = confirm;
		return constantTimeHexEqual(mac, computeReceiptConfirmMac(metaMacKey, withoutMac));
	} catch {
		return false;
	}
}

export function computeTombstoneMac(metaMacKey: Buffer, tombstoneWithoutMac: Omit<ReceiptTombstone, "mac">): string {
	return hmacHex(metaMacKey, DOMAIN_TOMBSTONE, tombstoneWithoutMac);
}

export function verifyTombstoneMac(metaMacKey: Buffer, tombstone: ReceiptTombstone): boolean {
	try {
		const { mac, ...withoutMac } = tombstone;
		return constantTimeHexEqual(mac, computeTombstoneMac(metaMacKey, withoutMac));
	} catch {
		return false;
	}
}

function parseFileSpan(value: unknown, source: string): FileSpan {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["bytes", "sha256", "count", "firstSeq", "lastSeq"], source);
	const bytes = assertNonNegSafeInt(value.bytes, `${source}.bytes`);
	const count = assertNonNegSafeInt(value.count, `${source}.count`);
	if (typeof value.sha256 !== "string" || !SHA256_HEX_RE.test(value.sha256)) {
		throw new Error(`${source}.sha256 must be a lowercase sha256 hex digest`);
	}
	const firstSeq = value.firstSeq === null ? null : assertPositiveSafeInt(value.firstSeq, `${source}.firstSeq`);
	const lastSeq = value.lastSeq === null ? null : assertPositiveSafeInt(value.lastSeq, `${source}.lastSeq`);
	if (count === 0) {
		if (bytes !== 0 || value.sha256 !== EMPTY_SHA256_HEX || firstSeq !== null || lastSeq !== null) {
			throw new Error(`${source} empty span must have bytes=0, empty sha256, and null endpoints`);
		}
	} else {
		if (bytes === 0 || firstSeq === null || lastSeq === null || lastSeq !== firstSeq + count - 1) {
			throw new Error(`${source} non-empty span endpoints disagree with count`);
		}
	}
	return { bytes, sha256: value.sha256, count, firstSeq, lastSeq };
}

/** Create an empty `FileSpan` representing a lane file with zero records. */
export function emptyFileSpan(): FileSpan {
	return { bytes: 0, sha256: EMPTY_SHA256_HEX, count: 0, firstSeq: null, lastSeq: null };
}

/** Encode a `DeliveryRecordWireFrame` as canonical single-line JSON (without trailing LF). */
export function encodeDeliveryRecordWireFrame(frame: DeliveryRecordWireFrame): string {
	if (DELIVERY_FILE_TO_LANE[frame.file] !== frame.lane) {
		throw new Error(`delivery_record lane '${frame.lane}' disagrees with file '${frame.file}'`);
	}
	return canonicalDeliveryJson(frame);
}

/** Parse and validate one `DeliveryRecordWireFrame` object. */
export function parseDeliveryRecordWireFrame(value: unknown, source = "delivery_record"): DeliveryRecordWireFrame {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["type", "deliveryId", "lane", "file", "record"], source);
	if (value.type !== "delivery_record") throw new Error(`${source}.type must be 'delivery_record'`);
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId must be a 32-char lowercase hex delivery id`);
	}
	const lane = assertValidLane(value.lane, `${source}.lane`);
	const file = assertValidFileName(value.file, `${source}.file`);
	if (DELIVERY_FILE_TO_LANE[file] !== lane) {
		throw new Error(`${source}.file '${file}' does not belong to lane '${lane}'`);
	}
	const record = parseEncryptedRecordEnvelope(value.record, `${source}.record`);
	return { type: "delivery_record", deliveryId: value.deliveryId, lane, file, record };
}

/** Strictly parse `RunningSpoolMeta` from `running.json`. */
export function parseRunningSpoolMeta(value: unknown, source = "runningMeta"): RunningSpoolMeta {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"version",
			"runId",
			"deliveryId",
			"attempt",
			"specDigest",
			"receiptPublicKey",
			"pid",
			"processGroupId",
			"processStartId",
			"startBootId",
			"startElapsedMs",
			"mac",
		],
		source,
	);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (typeof value.runId !== "string" || !DELIVERY_RUN_ID_RE.test(value.runId)) {
		throw new Error(`${source}.runId is invalid`);
	}
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	const attempt = assertNonNegSafeInt(value.attempt, `${source}.attempt`);
	if (typeof value.specDigest !== "string" || !SHA256_HEX_RE.test(value.specDigest)) {
		throw new Error(`${source}.specDigest must be a sha256 hex digest`);
	}
	const receiptPublicKey = validateEd25519PublicKeyBase64(value.receiptPublicKey, `${source}.receiptPublicKey`);
	const pid = assertPositiveSafeInt(value.pid, `${source}.pid`);
	if (pid <= 1) throw new Error(`${source}.pid must be > 1`);
	const processGroupId =
		value.processGroupId === null ? null : assertPositiveSafeInt(value.processGroupId, `${source}.processGroupId`);
	if (processGroupId !== null && processGroupId <= 1) throw new Error(`${source}.processGroupId must be > 1`);
	const processStartId =
		value.processStartId === null
			? null
			: typeof value.processStartId === "string" && PROCESS_START_ID_RE.test(value.processStartId)
				? value.processStartId
				: (() => {
						throw new Error(`${source}.processStartId is invalid`);
					})();
	if (typeof value.startBootId !== "string" || !BOOT_ID_RE.test(value.startBootId)) {
		throw new Error(`${source}.startBootId is invalid`);
	}
	const startElapsedMs = assertNonNegSafeInt(value.startElapsedMs, `${source}.startElapsedMs`);
	if (typeof value.mac !== "string" || !SHA256_HEX_RE.test(value.mac)) {
		throw new Error(`${source}.mac must be a sha256 hex digest`);
	}
	return {
		version: 1,
		runId: value.runId,
		deliveryId: value.deliveryId,
		attempt,
		specDigest: value.specDigest,
		receiptPublicKey,
		pid,
		processGroupId,
		processStartId,
		startBootId: value.startBootId,
		startElapsedMs,
		mac: value.mac,
	};
}

/** Strictly parse and validate `FinalSpoolMeta` including span continuity and root digest agreement. */
export function parseFinalSpoolMeta(value: unknown, source = "finalMeta"): FinalSpoolMeta {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"version",
			"runId",
			"deliveryId",
			"attempt",
			"specDigest",
			"receiptPublicKey",
			"exitCode",
			"finalBulkSeq",
			"finalControlSeq",
			"lanes",
			"work",
			"finishedBootId",
			"finishedMonotonicMs",
			"expiresAfterMs",
			"rootDigest",
			"mac",
		],
		source,
	);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (typeof value.runId !== "string" || !DELIVERY_RUN_ID_RE.test(value.runId)) {
		throw new Error(`${source}.runId is invalid`);
	}
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	const attempt = assertNonNegSafeInt(value.attempt, `${source}.attempt`);
	if (typeof value.specDigest !== "string" || !SHA256_HEX_RE.test(value.specDigest)) {
		throw new Error(`${source}.specDigest must be a sha256 hex digest`);
	}
	const receiptPublicKey = validateEd25519PublicKeyBase64(value.receiptPublicKey, `${source}.receiptPublicKey`);
	const exitCode = assertNonNegSafeInt(value.exitCode, `${source}.exitCode`);
	if (exitCode > 255) throw new Error(`${source}.exitCode must be between 0 and 255`);
	const finalBulkSeq = assertNonNegSafeInt(value.finalBulkSeq, `${source}.finalBulkSeq`);
	const finalControlSeq = assertNonNegSafeInt(value.finalControlSeq, `${source}.finalControlSeq`);

	if (!isRecord(value.lanes)) throw new Error(`${source}.lanes must be an object`);
	assertExactKeys(value.lanes, ["bulk", "stderr", "inbox", "work"], `${source}.lanes`);
	const bulk = parseFileSpan(value.lanes.bulk, `${source}.lanes.bulk`);
	const stderr = parseFileSpan(value.lanes.stderr, `${source}.lanes.stderr`);
	const inbox = parseFileSpan(value.lanes.inbox, `${source}.lanes.inbox`);
	if (bulk.count !== finalBulkSeq) throw new Error(`${source}.lanes.bulk.count must equal finalBulkSeq`);
	if (bulk.count > 0 && bulk.firstSeq !== 1) throw new Error(`${source}.lanes.bulk.firstSeq must be 1`);
	if (stderr.count !== finalControlSeq) throw new Error(`${source}.lanes.stderr.count must equal finalControlSeq`);
	if (stderr.count > 0 && stderr.firstSeq !== 1) throw new Error(`${source}.lanes.stderr.firstSeq must be 1`);
	if (inbox.count > 0 && inbox.firstSeq !== 1) throw new Error(`${source}.lanes.inbox.firstSeq must be 1`);

	let workSpans: { bundle: FileSpan; files: FileSpan } | null = null;
	if (value.lanes.work !== null) {
		if (!isRecord(value.lanes.work)) throw new Error(`${source}.lanes.work must be an object or null`);
		assertExactKeys(value.lanes.work, ["bundle", "files"], `${source}.lanes.work`);
		const bundle = parseFileSpan(value.lanes.work.bundle, `${source}.lanes.work.bundle`);
		const files = parseFileSpan(value.lanes.work.files, `${source}.lanes.work.files`);
		if (files.count < 1) {
			throw new Error(`${source}.lanes.work.files must contain at least the encrypted manifest`);
		}
		if (bundle.count > 0) {
			if (bundle.firstSeq !== 1) throw new Error(`${source}.lanes.work.bundle.firstSeq must be 1`);
			if (files.firstSeq !== (bundle.lastSeq as number) + 1) {
				throw new Error(`${source}.lanes.work.files.firstSeq must immediately continue work.bundle`);
			}
		} else if (files.firstSeq !== 1) {
			throw new Error(`${source}.lanes.work.files.firstSeq must be 1 when work.bundle is empty`);
		}
		workSpans = { bundle, files };
	}

	const work = value.work === null ? null : parseWorkSummary(value.work, `${source}.work`);
	if ((workSpans === null) !== (work === null)) {
		throw new Error(`${source}.lanes.work and ${source}.work must either both be null or both be present`);
	}
	if (typeof value.finishedBootId !== "string" || !BOOT_ID_RE.test(value.finishedBootId)) {
		throw new Error(`${source}.finishedBootId is invalid`);
	}
	const finishedMonotonicMs = assertNonNegSafeInt(value.finishedMonotonicMs, `${source}.finishedMonotonicMs`);
	if (value.expiresAfterMs !== DELIVERY_TTL_MS) {
		throw new Error(`${source}.expiresAfterMs must be ${DELIVERY_TTL_MS}`);
	}
	if (typeof value.rootDigest !== "string" || !SHA256_HEX_RE.test(value.rootDigest)) {
		throw new Error(`${source}.rootDigest must be a sha256 hex digest`);
	}
	if (typeof value.mac !== "string" || !SHA256_HEX_RE.test(value.mac)) {
		throw new Error(`${source}.mac must be a sha256 hex digest`);
	}
	const lanes: FinalSpoolMeta["lanes"] = { bulk, stderr, inbox, work: workSpans };
	const computedRoot = computeRootDigest({
		deliveryId: value.deliveryId,
		runId: value.runId,
		attempt,
		specDigest: value.specDigest,
		exitCode,
		finalBulkSeq,
		finalControlSeq,
		lanes,
		work,
	});
	if (computedRoot !== value.rootDigest) {
		throw new Error(`${source}.rootDigest does not match canonical root body`);
	}
	return {
		version: 1,
		runId: value.runId,
		deliveryId: value.deliveryId,
		attempt,
		specDigest: value.specDigest,
		receiptPublicKey,
		exitCode,
		finalBulkSeq,
		finalControlSeq,
		lanes,
		work,
		finishedBootId: value.finishedBootId,
		finishedMonotonicMs,
		expiresAfterMs: DELIVERY_TTL_MS,
		rootDigest: value.rootDigest,
		mac: value.mac,
	};
}

/** Strictly parse `ReceiptTombstone` stored at `<stateDir>/runs/<runId>/receipt-<deliveryId>.json`. */
export function parseReceiptTombstone(value: unknown, source = "receiptTombstone"): ReceiptTombstone {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"version",
			"runId",
			"deliveryId",
			"root",
			"receiptPublicKey",
			"signature",
			"finishedBootId",
			"finishedMonotonicMs",
			"expiresAfterMs",
			"mac",
		],
		source,
	);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (typeof value.runId !== "string" || !DELIVERY_RUN_ID_RE.test(value.runId)) {
		throw new Error(`${source}.runId is invalid`);
	}
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	if (typeof value.root !== "string" || !SHA256_HEX_RE.test(value.root)) {
		throw new Error(`${source}.root must be a sha256 hex digest`);
	}
	const receiptPublicKey = validateEd25519PublicKeyBase64(value.receiptPublicKey, `${source}.receiptPublicKey`);
	decodeExactBase64(value.signature, `${source}.signature`, ED25519_SIGNATURE_BYTES);
	if (typeof value.finishedBootId !== "string" || !BOOT_ID_RE.test(value.finishedBootId)) {
		throw new Error(`${source}.finishedBootId is invalid`);
	}
	const finishedMonotonicMs = assertNonNegSafeInt(value.finishedMonotonicMs, `${source}.finishedMonotonicMs`);
	if (value.expiresAfterMs !== DELIVERY_TTL_MS) {
		throw new Error(`${source}.expiresAfterMs must be ${DELIVERY_TTL_MS}`);
	}
	if (typeof value.mac !== "string" || !SHA256_HEX_RE.test(value.mac)) {
		throw new Error(`${source}.mac must be a sha256 hex digest`);
	}
	return {
		version: 1,
		runId: value.runId,
		deliveryId: value.deliveryId,
		root: value.root,
		receiptPublicKey,
		signature: value.signature as string,
		finishedBootId: value.finishedBootId,
		finishedMonotonicMs,
		expiresAfterMs: DELIVERY_TTL_MS,
		mac: value.mac,
	};
}

/** Strictly parse `QuarantineConflict` stored at `quarantine-conflict.json`. */
export function parseQuarantineConflict(value: unknown, source = "quarantineConflict"): QuarantineConflict {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"version",
			"runId",
			"deliveryId",
			"expectedRoot",
			"observedRoot",
			"reason",
			"finishedBootId",
			"finishedMonotonicMs",
			"expiresAfterMs",
			"recordedAtMs",
		],
		source,
	);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (typeof value.runId !== "string" || !DELIVERY_RUN_ID_RE.test(value.runId)) {
		throw new Error(`${source}.runId is invalid`);
	}
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	if (typeof value.expectedRoot !== "string" || !SHA256_HEX_RE.test(value.expectedRoot)) {
		throw new Error(`${source}.expectedRoot must be a sha256 hex digest`);
	}
	if (typeof value.observedRoot !== "string" || !SHA256_HEX_RE.test(value.observedRoot)) {
		throw new Error(`${source}.observedRoot must be a sha256 hex digest`);
	}
	if (typeof value.reason !== "string" || value.reason.length === 0 || value.reason.length > 512) {
		throw new Error(`${source}.reason must be a bounded non-empty string`);
	}
	if (typeof value.finishedBootId !== "string" || !BOOT_ID_RE.test(value.finishedBootId)) {
		throw new Error(`${source}.finishedBootId is invalid`);
	}
	const finishedMonotonicMs = assertNonNegSafeInt(value.finishedMonotonicMs, `${source}.finishedMonotonicMs`);
	if (value.expiresAfterMs !== DELIVERY_TTL_MS) {
		throw new Error(`${source}.expiresAfterMs must be ${DELIVERY_TTL_MS}`);
	}
	const recordedAtMs = assertNonNegSafeInt(value.recordedAtMs, `${source}.recordedAtMs`);
	return {
		version: 1,
		runId: value.runId,
		deliveryId: value.deliveryId,
		expectedRoot: value.expectedRoot,
		observedRoot: value.observedRoot,
		reason: value.reason,
		finishedBootId: value.finishedBootId,
		finishedMonotonicMs,
		expiresAfterMs: DELIVERY_TTL_MS,
		recordedAtMs,
	};
}

/** Strictly parse the closed first-line handshake union for `pancode worker --attach`. */
export function parseAttachHandshakeRequest(value: unknown, source = "attachHandshake"): AttachHandshakeRequest {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	const type = value.type;
	if (type !== "attach" && type !== "status" && type !== "receipt") {
		throw new Error(`${source}.type must be 'attach', 'status', or 'receipt'`);
	}
	if (typeof value.runId !== "string" || !DELIVERY_RUN_ID_RE.test(value.runId)) {
		throw new Error(`${source}.runId is invalid`);
	}
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	if (typeof value.token !== "string" || !DELIVERY_TOKEN_RE.test(value.token)) {
		throw new Error(`${source}.token must be a 64-char lowercase hex token`);
	}
	if (type === "attach") {
		assertExactKeys(value, ["type", "runId", "deliveryId", "token", "fromSeq", "fromControlSeq"], source);
		const fromSeq = assertNonNegSafeInt(value.fromSeq, `${source}.fromSeq`);
		const fromControlSeq = assertNonNegSafeInt(value.fromControlSeq, `${source}.fromControlSeq`);
		return {
			type: "attach",
			runId: value.runId,
			deliveryId: value.deliveryId,
			token: value.token,
			fromSeq,
			fromControlSeq,
		};
	}
	if (type === "status") {
		assertExactKeys(value, ["type", "runId", "deliveryId", "token"], source);
		return {
			type: "status",
			runId: value.runId,
			deliveryId: value.deliveryId,
			token: value.token,
		};
	}
	assertExactKeys(value, ["type", "runId", "deliveryId", "token", "receipt", "signature"], source);
	const receipt = parseHomeReceiptPayload(value.receipt, `${source}.receipt`);
	if (receipt.deliveryId !== value.deliveryId) {
		throw new Error(`${source}.receipt.deliveryId must match ${source}.deliveryId`);
	}
	decodeExactBase64(value.signature, `${source}.signature`, ED25519_SIGNATURE_BYTES);
	return {
		type: "receipt",
		runId: value.runId,
		deliveryId: value.deliveryId,
		token: value.token,
		receipt,
		signature: value.signature as string,
	};
}

/** Strictly parse one `delivery_status` NDJSON response. */
export function parseDeliveryStatusResponse(value: unknown, source = "delivery_status"): DeliveryStatusResponse {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		["type", "deliveryId", "state", "remainingMs", "bulkCount", "controlCount", "bytes", "rootDigest", "mac"],
		source,
	);
	if (value.type !== "delivery_status") throw new Error(`${source}.type must be 'delivery_status'`);
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	const state = value.state;
	if (typeof state !== "string" || !(DELIVERY_STATUS_STATES as ReadonlyArray<string>).includes(state)) {
		throw new Error(`${source}.state must be one of: ${DELIVERY_STATUS_STATES.join(", ")}`);
	}
	const remainingMs =
		value.remainingMs === null ? null : assertNonNegSafeInt(value.remainingMs, `${source}.remainingMs`);
	const bulkCount = value.bulkCount === null ? null : assertNonNegSafeInt(value.bulkCount, `${source}.bulkCount`);
	const controlCount =
		value.controlCount === null ? null : assertNonNegSafeInt(value.controlCount, `${source}.controlCount`);
	const bytes = value.bytes === null ? null : assertNonNegSafeInt(value.bytes, `${source}.bytes`);
	const rootDigest =
		value.rootDigest === null
			? null
			: typeof value.rootDigest === "string" && SHA256_HEX_RE.test(value.rootDigest)
				? value.rootDigest
				: (() => {
						throw new Error(`${source}.rootDigest must be null or a sha256 hex digest`);
					})();
	if (typeof value.mac !== "string" || !SHA256_HEX_RE.test(value.mac)) {
		throw new Error(`${source}.mac must be a sha256 hex digest`);
	}
	return {
		type: "delivery_status",
		deliveryId: value.deliveryId,
		state: state as DeliveryStatusState,
		remainingMs,
		bulkCount,
		controlCount,
		bytes,
		rootDigest,
		mac: value.mac,
	};
}

/** Strictly parse one `receipt_confirmed` NDJSON response. */
export function parseReceiptConfirmedResponse(value: unknown, source = "receipt_confirmed"): ReceiptConfirmedResponse {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["type", "deliveryId", "root", "mac"], source);
	if (value.type !== "receipt_confirmed") throw new Error(`${source}.type must be 'receipt_confirmed'`);
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	if (typeof value.root !== "string" || !SHA256_HEX_RE.test(value.root)) {
		throw new Error(`${source}.root must be a sha256 hex digest`);
	}
	if (typeof value.mac !== "string" || !SHA256_HEX_RE.test(value.mac)) {
		throw new Error(`${source}.mac must be a sha256 hex digest`);
	}
	return {
		type: "receipt_confirmed",
		deliveryId: value.deliveryId,
		root: value.root,
		mac: value.mac,
	};
}

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 _-]+-----[\s\S]*?-----END [A-Z0-9 _-]+-----/gu;
const AUTH_HEADER_RE =
	/\b(authorization|proxy-authorization|x-api-key|api-key|cookie|set-cookie)\s*[:=]\s*[^\r\n,;"]+/giu;
const BEARER_TOKEN_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/giu;
const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+(?::[^/\s@]*)?)@/giu;
const SECRET_KV_RE =
	/(["']?(?:token|api[_-]?key|password|passwd|secret|private[_-]?key|attemptToken|ownerToken|devRootOwner|credential)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/giu;
const KNOWN_API_TOKEN_RE =
	/\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|glpat-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/gu;

/**
 * Redact tokens, PEM private keys, headers, URL credentials, API keys, and
 * explicit secret strings before writing any diagnostic, status, or quarantine text.
 */
export function maskDeliveryDiagnostics(text: string, secrets?: ReadonlyArray<string>): string {
	let masked = text;
	if (secrets !== undefined) {
		const ordered = [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= 6))].sort(
			(a, b) => b.length - a.length,
		);
		for (const secret of ordered) {
			masked = masked.split(secret).join("[REDACTED]");
		}
	}
	masked = masked
		.replace(PEM_BLOCK_RE, "[REDACTED_PEM]")
		.replace(URL_CREDENTIALS_RE, "$1[REDACTED]@")
		.replace(AUTH_HEADER_RE, "$1: [REDACTED]")
		.replace(BEARER_TOKEN_RE, "$1 [REDACTED]")
		.replace(SECRET_KV_RE, "$1[REDACTED]")
		.replace(KNOWN_API_TOKEN_RE, "[REDACTED_KEY]");
	// Strip ASCII control characters other than tab/LF so diagnostics stay safe on stderr/JSON.
	let cleaned = "";
	for (let i = 0; i < masked.length; i += 1) {
		const code = masked.charCodeAt(i);
		if (code === 0x09 || code === 0x0a || (code >= 0x20 && code !== 0x7f)) {
			cleaned += masked[i];
		} else {
			cleaned += " ";
		}
	}
	const trimmed = cleaned.trim();
	return trimmed.length <= DIAGNOSTIC_MAX_CHARS ? trimmed : `${trimmed.slice(0, DIAGNOSTIC_MAX_CHARS - 3)}...`;
}
