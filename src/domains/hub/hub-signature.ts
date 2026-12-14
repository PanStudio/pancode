// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Signature formats and verification for the hub index.
 *
 * Two signed documents share one envelope:
 *
 *   { "payloadType": "<type>", "payload": "<base64 UTF-8 JSON>", "signatures": [{ "keyId", "sig" }] }
 *
 * A signature covers the UTF-8 of `payloadType`, one newline, then the decoded payload bytes, so it always
 * covers exact bytes and no canonical JSON is needed. A key id is the first 16 hex characters of the sha256 of
 * the raw 32-byte Ed25519 public key.
 *
 * The offline root key certifies CI signing keys (`pancode.hub.keys.v1`); a certified key signs an index
 * statement (`pancode.hub.index.v1`) that pins the index bytes, a sequence and an expiry.
 *
 * Pure: no file, network or clock access. Callers pass bytes, the trusted root keys, the current time and the
 * highest sequences already accepted. Every failure is a refusal value; nothing here throws. This module has no
 * relative imports, so the signing scripts load it directly under Node's type stripping.
 */
import type { KeyObject } from "node:crypto";
import { createHash, createPublicKey, sign, verify } from "node:crypto";

export const HUB_KEYS_PAYLOAD_TYPE = "pancode.hub.keys.v1";
export const HUB_INDEX_PAYLOAD_TYPE = "pancode.hub.index.v1";
export const HUB_PQ_KEYS_PAYLOAD_TYPE = "pancode.hub.keys.mldsa65.v1";
export const HUB_PQ_SIDECAR_FORMAT = "pancode.hub.index.mldsa65.v1";

export type HubRefusalReason =
	| "malformed"
	| "no-root-key"
	| "bad-root-signature"
	| "certificate-rollback"
	| "unknown-key"
	| "revoked-key"
	| "key-not-valid-now"
	| "bad-signature"
	| "index-hash-mismatch"
	| "index-rollback"
	| "expired";

interface HubRefusal {
	ok: false;
	reason: HubRefusalReason;
	message: string;
}

interface HubSignature {
	keyId: string;
	sig: string;
}

export interface HubEnvelope {
	payloadType: string;
	payload: string;
	signatures: HubSignature[];
}

export interface CertifiedKey {
	keyId: string;
	publicKey: string;
	notBefore: string;
	notAfter: string;
}

export interface HubKeyCertificate {
	sequence: number;
	keys: CertifiedKey[];
	revoked: string[];
}

interface HubIndexStatement {
	sequence: number;
	generatedAt: string;
	expires: string;
	commit: string;
	indexPath: string;
	indexSha256: string;
}

export interface CertifiedPqKey {
	keyId: string;
	ed25519KeyId: string;
	publicKey: string;
	notBefore: string;
	notAfter: string;
}

export interface HubPqKeyCertificate {
	sequence: number;
	ed25519CertSha256: string;
	keys: CertifiedPqKey[];
	revoked: string[];
}

export interface HubPqSidecar {
	format: typeof HUB_PQ_SIDECAR_FORMAT;
	certificate: HubEnvelope;
	signatures: HubSignature[];
}

export interface VerifiedPqSidecar {
	certificateSequence: number;
	keyId: string;
	ed25519KeyId: string;
}

export type HubVerification<T> = { ok: true; value: T } | HubRefusal;

type Bytes = Uint8Array | string;

const ED25519_RAW_LENGTH = 32;
const ED25519_SIGNATURE_LENGTH = 64;
const ML_DSA_65_RAW_LENGTH = 1952;
const ML_DSA_65_SIGNATURE_LENGTH = 3309;
/** DER SPKI prefix for ML-DSA-65 (OID 2.16.840.1.101.3.4.3.18); 1952 raw public-key bytes follow. */
const ML_DSA_65_SPKI_PREFIX = Buffer.from("308207b2300b0609608648016503040312038207a100", "hex");
const KEY_ID = /^[0-9a-f]{16}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refuse(reason: HubRefusalReason, message: string): HubRefusal {
	return { ok: false, reason, message };
}

/** Strict canonical base64 without regex recursion so large payloads never overflow the stack. */
function decodeBase64(text: unknown): Buffer | undefined {
	if (typeof text !== "string" || text.length % 4 !== 0) return undefined;
	const bytes = Buffer.from(text, "base64");
	return bytes.toString("base64") === text ? bytes : undefined;
}

function toBuffer(bytes: Bytes): Buffer {
	return typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
}

function instant(text: unknown): number | undefined {
	if (typeof text !== "string" || !ISO_INSTANT.test(text)) return undefined;
	const time = Date.parse(text);
	return Number.isFinite(time) ? time : undefined;
}

function isSequence(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The key id of a raw 32-byte Ed25519 public key given as base64, or undefined when it is not one. */
export function hubKeyId(publicKey: string): string | undefined {
	const raw = decodeBase64(publicKey);
	if (raw === undefined || raw.length !== ED25519_RAW_LENGTH) return undefined;
	return sha256Hex(raw).slice(0, 16);
}

function publicKeyObject(publicKey: string): KeyObject | undefined {
	const raw = decodeBase64(publicKey);
	if (raw === undefined || raw.length !== ED25519_RAW_LENGTH) return undefined;
	try {
		return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
	} catch {
		// A 32-byte string that is not a curve point is simply not a usable key.
		return undefined;
	}
}

/** The base64 raw public key of an Ed25519 key object (private or public). */
export function hubPublicKeyBase64(key: KeyObject): string {
	const jwk = (key.type === "public" ? key : createPublicKey(key)).export({ format: "jwk" });
	if (jwk.crv !== "Ed25519" || typeof jwk.x !== "string") throw new Error("not an Ed25519 key");
	return Buffer.from(jwk.x, "base64url").toString("base64");
}

/** The key id of a raw 1952-byte ML-DSA-65 public key given as base64, or undefined when it is not one. */
export function hubPqKeyId(publicKey: string): string | undefined {
	const raw = decodeBase64(publicKey);
	if (raw === undefined || raw.length !== ML_DSA_65_RAW_LENGTH) return undefined;
	return sha256Hex(raw).slice(0, 16);
}

function pqPublicKeyObject(publicKey: string): KeyObject | undefined {
	const raw = decodeBase64(publicKey);
	if (raw === undefined || raw.length !== ML_DSA_65_RAW_LENGTH) return undefined;
	try {
		return createPublicKey({ key: Buffer.concat([ML_DSA_65_SPKI_PREFIX, raw]), format: "der", type: "spki" });
	} catch {
		return undefined;
	}
}

/** The base64 raw 1952-byte public key of an ML-DSA-65 key object (private or public). */
export function hubPqPublicKeyBase64(key: KeyObject): string {
	const pub = key.type === "public" ? key : createPublicKey(key);
	if (pub.asymmetricKeyType !== "ml-dsa-65") throw new Error("not an ML-DSA-65 key");
	const spki = pub.export({ format: "der", type: "spki" });
	if (
		spki.length !== ML_DSA_65_SPKI_PREFIX.length + ML_DSA_65_RAW_LENGTH ||
		!spki.subarray(0, ML_DSA_65_SPKI_PREFIX.length).equals(ML_DSA_65_SPKI_PREFIX)
	) {
		throw new Error("unexpected ML-DSA-65 SPKI encoding");
	}
	return spki.subarray(ML_DSA_65_SPKI_PREFIX.length).toString("base64");
}

function signedBytes(payloadType: string, payload: Uint8Array): Buffer {
	return Buffer.concat([Buffer.from(`${payloadType}\n`, "utf8"), payload]);
}

/**
 * An envelope over `payload` signed by each Ed25519 private key. Used by the signing tools and tests; the
 * verifiers below never call it.
 */
export function signHubEnvelope(payloadType: string, payload: object, privateKeys: KeyObject[]): HubEnvelope {
	const bytes = Buffer.from(JSON.stringify(payload, null, "\t"), "utf8");
	const message = signedBytes(payloadType, bytes);
	return {
		payloadType,
		payload: bytes.toString("base64"),
		signatures: privateKeys.map((key) => {
			const keyId = hubKeyId(hubPublicKeyBase64(key));
			if (keyId === undefined) throw new Error("not an Ed25519 key");
			return { keyId, sig: sign(null, message, key).toString("base64") };
		}),
	};
}

/** An envelope over `payload` signed by each ML-DSA-65 private key (used for `signing.mldsa65.json`). */
export function signHubPqEnvelope(payloadType: string, payload: object, privateKeys: KeyObject[]): HubEnvelope {
	const bytes = Buffer.from(JSON.stringify(payload, null, "\t"), "utf8");
	const message = signedBytes(payloadType, bytes);
	return {
		payloadType,
		payload: bytes.toString("base64"),
		signatures: privateKeys.map((key) => {
			const keyId = hubPqKeyId(hubPqPublicKeyBase64(key));
			if (keyId === undefined) throw new Error("not an ML-DSA-65 key");
			return { keyId, sig: sign(null, message, key).toString("base64") };
		}),
	};
}

/**
 * Detached ML-DSA-65 sidecar signing the exact same typed statement bytes as `ed25519Envelope`
 * (`"pancode.hub.index.v1\n" + decodedPayload`), carrying the root-certified ML-DSA-65 key certificate.
 */
export function signHubPqSidecar(
	ed25519Envelope: HubEnvelope,
	pqCertificate: HubEnvelope,
	pqPrivateKeys: KeyObject[],
): HubPqSidecar {
	if (ed25519Envelope.payloadType !== HUB_INDEX_PAYLOAD_TYPE)
		throw new Error(`expected ${HUB_INDEX_PAYLOAD_TYPE} envelope`);
	const payload = decodeBase64(ed25519Envelope.payload);
	if (payload === undefined) throw new Error("Ed25519 envelope payload is not canonical base64");
	const message = signedBytes(HUB_INDEX_PAYLOAD_TYPE, payload);
	return {
		format: HUB_PQ_SIDECAR_FORMAT,
		certificate: pqCertificate,
		signatures: pqPrivateKeys.map((key) => {
			const keyId = hubPqKeyId(hubPqPublicKeyBase64(key));
			if (keyId === undefined) throw new Error("not an ML-DSA-65 key");
			return { keyId, sig: sign(null, message, key).toString("base64") };
		}),
	};
}

interface DecodedEnvelope {
	message: Buffer;
	payload: Buffer;
	signatures: Array<{ keyId: string; sig: Buffer }>;
}

function decodeEnvelope(input: Bytes, payloadType: string): DecodedEnvelope | HubRefusal {
	let parsed: unknown;
	try {
		parsed = JSON.parse(toBuffer(input).toString("utf8"));
	} catch {
		return refuse("malformed", "envelope is not JSON");
	}
	if (!isRecord(parsed)) return refuse("malformed", "envelope is not a JSON object");
	if (parsed.payloadType !== payloadType)
		return refuse("malformed", `envelope payloadType is ${JSON.stringify(parsed.payloadType)}, expected ${payloadType}`);
	const payload = decodeBase64(parsed.payload);
	if (payload === undefined) return refuse("malformed", "envelope payload is not base64");
	if (!Array.isArray(parsed.signatures) || parsed.signatures.length === 0)
		return refuse("malformed", "envelope carries no signatures");
	const signatures: DecodedEnvelope["signatures"] = [];
	for (const entry of parsed.signatures) {
		if (!isRecord(entry) || typeof entry.keyId !== "string" || !KEY_ID.test(entry.keyId))
			return refuse("malformed", "envelope signature has no 16-hex keyId");
		const sig = decodeBase64(entry.sig);
		if (sig === undefined || sig.length !== ED25519_SIGNATURE_LENGTH)
			return refuse("malformed", `signature by ${entry.keyId} is not a base64 Ed25519 signature`);
		signatures.push({ keyId: entry.keyId, sig });
	}
	return { message: signedBytes(payloadType, payload), payload, signatures };
}

function parsePayload(payload: Buffer): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function verifies(message: Buffer, sig: Buffer, key: KeyObject): boolean {
	try {
		return verify(null, message, key, sig);
	} catch {
		// node:crypto throws on a key or signature it cannot use; that is a failed verification.
		return false;
	}
}

function parseCertificate(payload: Buffer): HubKeyCertificate | HubRefusal {
	const body = parsePayload(payload);
	if (body === undefined) return refuse("malformed", "certificate payload is not a JSON object");
	if (!isSequence(body.sequence)) return refuse("malformed", "certificate sequence is not a non-negative integer");
	if (!Array.isArray(body.keys)) return refuse("malformed", "certificate keys is not a list");
	if (!Array.isArray(body.revoked) || !body.revoked.every((id) => typeof id === "string" && KEY_ID.test(id)))
		return refuse("malformed", "certificate revoked is not a list of key ids");
	const keys: CertifiedKey[] = [];
	for (const entry of body.keys) {
		if (!isRecord(entry)) return refuse("malformed", "certificate key entry is not an object");
		const { keyId, publicKey, notBefore, notAfter } = entry;
		if (typeof keyId !== "string" || typeof publicKey !== "string")
			return refuse("malformed", "certificate key entry lacks keyId or publicKey");
		if (hubKeyId(publicKey) !== keyId)
			return refuse("malformed", `certificate key ${keyId} does not match its public key`);
		const from = instant(notBefore);
		const until = instant(notAfter);
		if (from === undefined || until === undefined || from >= until)
			return refuse("malformed", `certificate key ${keyId} has no valid notBefore/notAfter window`);
		keys.push({ keyId, publicKey, notBefore: notBefore as string, notAfter: notAfter as string });
	}
	return { sequence: body.sequence, keys, revoked: [...(body.revoked as string[])] };
}

/**
 * The CI signing keys the root certifies, or a refusal. `rootKeys` are base64 raw Ed25519 public keys; one
 * signature by any of them suffices and signatures by other keys are ignored, so a root rotation can dual-sign.
 * `minSequence` is the highest certificate sequence already accepted; a lower one is a rollback.
 */
export function verifyKeyCertificate(input: {
	envelope: Bytes;
	rootKeys: ReadonlyArray<string>;
	minSequence: number;
}): HubVerification<HubKeyCertificate> {
	try {
		const decoded = decodeEnvelope(input.envelope, HUB_KEYS_PAYLOAD_TYPE);
		if ("ok" in decoded) return decoded;
		const roots = new Map<string, KeyObject>();
		for (const root of input.rootKeys) {
			const id = hubKeyId(root);
			const key = publicKeyObject(root);
			if (id !== undefined && key !== undefined) roots.set(id, key);
		}
		if (roots.size === 0) return refuse("no-root-key", "no trusted root key is configured, so no certificate verifies");
		const rootSigned = decoded.signatures.filter((signature) => roots.has(signature.keyId));
		if (rootSigned.length === 0)
			return refuse(
				"bad-root-signature",
				`certificate is signed by ${decoded.signatures.map((signature) => signature.keyId).join(", ")}, none a trusted root key`,
			);
		if (!rootSigned.some(({ keyId, sig }) => verifies(decoded.message, sig, roots.get(keyId) as KeyObject)))
			return refuse(
				"bad-root-signature",
				`certificate signature by root key ${rootSigned.map((signature) => signature.keyId).join(", ")} does not verify`,
			);
		const certificate = parseCertificate(decoded.payload);
		if ("ok" in certificate) return certificate;
		if (!isSequence(input.minSequence)) return refuse("malformed", "minimum certificate sequence is not an integer");
		if (certificate.sequence < input.minSequence)
			return refuse(
				"certificate-rollback",
				`certificate sequence ${certificate.sequence} is lower than the accepted ${input.minSequence}`,
			);
		return { ok: true, value: certificate };
	} catch (err) {
		return refuse("malformed", `certificate could not be read: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function parseStatement(payload: Buffer): HubIndexStatement | HubRefusal {
	const body = parsePayload(payload);
	if (body === undefined) return refuse("malformed", "index statement payload is not a JSON object");
	const { sequence, generatedAt, expires, commit, indexPath, indexSha256 } = body;
	if (!isSequence(sequence)) return refuse("malformed", "index statement sequence is not a non-negative integer");
	const generated = instant(generatedAt);
	const until = instant(expires);
	if (generated === undefined || until === undefined || generated >= until)
		return refuse("malformed", "index statement has no valid generatedAt/expires window");
	if (typeof commit !== "string" || !COMMIT.test(commit))
		return refuse("malformed", "index statement commit is not a 40-hex commit");
	if (typeof indexPath !== "string" || indexPath.length === 0)
		return refuse("malformed", "index statement has no indexPath");
	if (typeof indexSha256 !== "string" || !SHA256.test(indexSha256))
		return refuse("malformed", "index statement indexSha256 is not a sha256");
	return {
		sequence,
		generatedAt: generatedAt as string,
		expires: expires as string,
		commit,
		indexPath,
		indexSha256,
	};
}

/**
 * The index statement, or a refusal. `certificate` is the value `verifyKeyCertificate` returned; `now` is the
 * caller's clock; `minSequence` is the highest index sequence already accepted. One valid signature by a
 * certified, unrevoked key inside its validity window suffices; signatures by unknown keys are ignored.
 */
export function verifyIndexStatement(input: {
	envelope: Bytes;
	indexBytes: Bytes;
	certificate: HubKeyCertificate;
	now: Date;
	minSequence: number;
}): HubVerification<HubIndexStatement> {
	try {
		const decoded = decodeEnvelope(input.envelope, HUB_INDEX_PAYLOAD_TYPE);
		if ("ok" in decoded) return decoded;
		const now = input.now.getTime();
		if (!Number.isFinite(now)) return refuse("malformed", "current time is not a valid date");
		const revoked = new Set(input.certificate.revoked);
		const certified = new Map(input.certificate.keys.map((key) => [key.keyId, key]));
		let first: HubRefusal | undefined;
		let accepted = false;
		for (const { keyId, sig } of decoded.signatures) {
			let refusal: HubRefusal | undefined;
			const key = certified.get(keyId);
			if (revoked.has(keyId)) refusal = refuse("revoked-key", `signing key ${keyId} is revoked`);
			else if (key === undefined) continue;
			else {
				const from = instant(key.notBefore);
				const until = instant(key.notAfter);
				const object = publicKeyObject(key.publicKey);
				if (from === undefined || until === undefined || now < from || now >= until)
					refusal = refuse(
						"key-not-valid-now",
						`signing key ${keyId} is valid from ${key.notBefore} to ${key.notAfter}, not now`,
					);
				else if (object === undefined || !verifies(decoded.message, sig, object))
					refusal = refuse("bad-signature", `index statement signature by ${keyId} does not verify`);
			}
			if (refusal === undefined) {
				accepted = true;
				break;
			}
			first ??= refusal;
		}
		if (!accepted)
			return (
				first ??
				refuse(
					"unknown-key",
					`index statement is signed by ${decoded.signatures.map((signature) => signature.keyId).join(", ")}, none a certified key`,
				)
			);
		const statement = parseStatement(decoded.payload);
		if ("ok" in statement) return statement;
		const actual = sha256Hex(toBuffer(input.indexBytes));
		if (actual !== statement.indexSha256)
			return refuse(
				"index-hash-mismatch",
				`${statement.indexPath} has sha256 ${actual}, the statement pins ${statement.indexSha256}`,
			);
		if (!isSequence(input.minSequence)) return refuse("malformed", "minimum index sequence is not an integer");
		if (statement.sequence < input.minSequence)
			return refuse(
				"index-rollback",
				`index sequence ${statement.sequence} is lower than the accepted ${input.minSequence}`,
			);
		if (now >= (instant(statement.expires) as number))
			return refuse("expired", `index statement expired at ${statement.expires}`);
		return { ok: true, value: statement };
	} catch (err) {
		return refuse("malformed", `index statement could not be read: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function decodePqSignatures(raw: unknown, label: string): Array<{ keyId: string; sig: Buffer }> | HubRefusal {
	if (!Array.isArray(raw) || raw.length === 0) return refuse("malformed", `${label} carries no ML-DSA-65 signatures`);
	const out: Array<{ keyId: string; sig: Buffer }> = [];
	for (const entry of raw) {
		if (!isRecord(entry) || typeof entry.keyId !== "string" || !KEY_ID.test(entry.keyId))
			return refuse("malformed", `${label} ML-DSA-65 signature has no 16-hex keyId`);
		const sig = decodeBase64(entry.sig);
		if (sig === undefined || sig.length !== ML_DSA_65_SIGNATURE_LENGTH)
			return refuse("malformed", `ML-DSA-65 signature by ${entry.keyId} is not a 3309-byte canonical base64 signature`);
		out.push({ keyId: entry.keyId, sig });
	}
	return out;
}

function decodePqEnvelopeObject(parsed: unknown, payloadType: string): DecodedEnvelope | HubRefusal {
	if (!isRecord(parsed)) return refuse("malformed", "ML-DSA-65 envelope is not a JSON object");
	if (parsed.payloadType !== payloadType)
		return refuse(
			"malformed",
			`ML-DSA-65 envelope payloadType is ${JSON.stringify(parsed.payloadType)}, expected ${payloadType}`,
		);
	const payload = decodeBase64(parsed.payload);
	if (payload === undefined) return refuse("malformed", "ML-DSA-65 envelope payload is not canonical base64");
	const signatures = decodePqSignatures(parsed.signatures, "ML-DSA-65 envelope");
	if ("ok" in signatures) return signatures;
	return { message: signedBytes(payloadType, payload), payload, signatures };
}

function parsePqCertificate(payload: Buffer): HubPqKeyCertificate | HubRefusal {
	const body = parsePayload(payload);
	if (body === undefined) return refuse("malformed", "ML-DSA-65 certificate payload is not a JSON object");
	if (!isSequence(body.sequence))
		return refuse("malformed", "ML-DSA-65 certificate sequence is not a non-negative integer");
	if (typeof body.ed25519CertSha256 !== "string" || !SHA256.test(body.ed25519CertSha256))
		return refuse("malformed", "ML-DSA-65 certificate lacks a 64-hex ed25519CertSha256");
	if (!Array.isArray(body.keys)) return refuse("malformed", "ML-DSA-65 certificate keys is not a list");
	if (!Array.isArray(body.revoked) || !body.revoked.every((id) => typeof id === "string" && KEY_ID.test(id)))
		return refuse("malformed", "ML-DSA-65 certificate revoked is not a list of key ids");
	const keys: CertifiedPqKey[] = [];
	const seen = new Set<string>();
	for (const entry of body.keys) {
		if (!isRecord(entry)) return refuse("malformed", "ML-DSA-65 certificate key entry is not an object");
		const { keyId, ed25519KeyId, publicKey, notBefore, notAfter } = entry;
		if (typeof keyId !== "string" || typeof ed25519KeyId !== "string" || typeof publicKey !== "string")
			return refuse("malformed", "ML-DSA-65 certificate key entry lacks keyId, ed25519KeyId or publicKey");
		if (!KEY_ID.test(ed25519KeyId))
			return refuse("malformed", `ML-DSA-65 certificate key ${keyId} has invalid ed25519KeyId`);
		if (hubPqKeyId(publicKey) !== keyId)
			return refuse("malformed", `ML-DSA-65 certificate key ${keyId} does not match its public key`);
		if (seen.has(keyId)) return refuse("malformed", `ML-DSA-65 certificate lists key ${keyId} twice`);
		seen.add(keyId);
		const from = instant(notBefore);
		const until = instant(notAfter);
		if (from === undefined || until === undefined || from >= until)
			return refuse("malformed", `ML-DSA-65 certificate key ${keyId} has no valid notBefore/notAfter window`);
		keys.push({
			keyId,
			ed25519KeyId,
			publicKey,
			notBefore: notBefore as string,
			notAfter: notAfter as string,
		});
	}
	return {
		sequence: body.sequence,
		ed25519CertSha256: body.ed25519CertSha256,
		keys,
		revoked: [...(body.revoked as string[])],
	};
}

/**
 * Verify a root-signed ML-DSA-65 companion key certificate (`signing.mldsa65.json`), bound to the exact bytes of
 * `signing.json`. Accepts either raw JSON bytes/string or an already-parsed envelope object.
 */
export function verifyPqKeyCertificate(input: {
	envelope: Bytes | unknown;
	ed25519CertificateBytes: Bytes;
	pqRootKeys: ReadonlyArray<string>;
	minSequence: number;
}): HubVerification<HubPqKeyCertificate> {
	try {
		let parsed: unknown = input.envelope;
		if (typeof input.envelope === "string" || input.envelope instanceof Uint8Array) {
			try {
				parsed = JSON.parse(toBuffer(input.envelope).toString("utf8"));
			} catch {
				return refuse("malformed", "ML-DSA-65 certificate is not JSON");
			}
		}
		const decoded = decodePqEnvelopeObject(parsed, HUB_PQ_KEYS_PAYLOAD_TYPE);
		if ("ok" in decoded) return decoded;
		const roots = new Map<string, KeyObject>();
		for (const root of input.pqRootKeys) {
			const id = hubPqKeyId(root);
			const key = pqPublicKeyObject(root);
			if (id !== undefined && key !== undefined) roots.set(id, key);
		}
		if (roots.size === 0)
			return refuse("no-root-key", "no trusted ML-DSA-65 root key is configured, so no companion certificate verifies");
		const rootSigned = decoded.signatures.filter((signature) => roots.has(signature.keyId));
		if (rootSigned.length === 0)
			return refuse(
				"bad-root-signature",
				`ML-DSA-65 certificate is signed by ${decoded.signatures.map((signature) => signature.keyId).join(", ")}, none a trusted ML-DSA-65 root key`,
			);
		if (!rootSigned.some(({ keyId, sig }) => verifies(decoded.message, sig, roots.get(keyId) as KeyObject)))
			return refuse(
				"bad-root-signature",
				`ML-DSA-65 certificate signature by root key ${rootSigned.map((signature) => signature.keyId).join(", ")} does not verify`,
			);
		const certificate = parsePqCertificate(decoded.payload);
		if ("ok" in certificate) return certificate;
		const expectedEdCertSha = sha256Hex(toBuffer(input.ed25519CertificateBytes));
		if (certificate.ed25519CertSha256 !== expectedEdCertSha)
			return refuse(
				"bad-root-signature",
				`ML-DSA-65 certificate binds Ed25519 certificate sha256 ${certificate.ed25519CertSha256}, not ${expectedEdCertSha}`,
			);
		if (!isSequence(input.minSequence))
			return refuse("malformed", "minimum ML-DSA-65 certificate sequence is not an integer");
		if (certificate.sequence < input.minSequence)
			return refuse(
				"certificate-rollback",
				`ML-DSA-65 certificate sequence ${certificate.sequence} is lower than the accepted ${input.minSequence}`,
			);
		return { ok: true, value: certificate };
	} catch (err) {
		return refuse(
			"malformed",
			`ML-DSA-65 certificate could not be read: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/**
 * Verify the detached ML-DSA-65 sidecar (`index.mldsa65.json`) alongside the already-verified Ed25519 envelope
 * and Ed25519 certificate. Requires both chains to agree: the sidecar's ML-DSA-65 certificate must bind the exact
 * Ed25519 certificate bytes, and an unrevoked, currently-valid certified ML-DSA-65 key bound to a verified Ed25519
 * signer of `ed25519Envelope` must validly sign the exact same typed index statement bytes.
 */
export function verifyPqIndexSidecar(input: {
	sidecar: Bytes;
	ed25519Envelope: Bytes;
	ed25519CertificateBytes: Bytes;
	ed25519Certificate: HubKeyCertificate;
	pqRootKeys: ReadonlyArray<string>;
	now: Date;
	minPqCertificateSequence: number;
}): HubVerification<VerifiedPqSidecar> {
	try {
		let parsed: unknown;
		try {
			parsed = JSON.parse(toBuffer(input.sidecar).toString("utf8"));
		} catch {
			return refuse("malformed", "ML-DSA-65 sidecar is not JSON");
		}
		if (!isRecord(parsed) || parsed.format !== HUB_PQ_SIDECAR_FORMAT)
			return refuse("malformed", `ML-DSA-65 sidecar format is not ${HUB_PQ_SIDECAR_FORMAT}`);
		const pqCert = verifyPqKeyCertificate({
			envelope: parsed.certificate,
			ed25519CertificateBytes: input.ed25519CertificateBytes,
			pqRootKeys: input.pqRootKeys,
			minSequence: input.minPqCertificateSequence,
		});
		if (!pqCert.ok) return pqCert;
		const pqSigs = decodePqSignatures(parsed.signatures, "ML-DSA-65 sidecar");
		if ("ok" in pqSigs) return pqSigs;
		const edDecoded = decodeEnvelope(input.ed25519Envelope, HUB_INDEX_PAYLOAD_TYPE);
		if ("ok" in edDecoded) return edDecoded;
		const now = input.now.getTime();
		if (!Number.isFinite(now)) return refuse("malformed", "current time is not a valid date");

		// Collect every Ed25519 signer that validly signed ed25519Envelope under ed25519Certificate at `now`.
		const edRevoked = new Set(input.ed25519Certificate.revoked);
		const edCertified = new Map(input.ed25519Certificate.keys.map((key) => [key.keyId, key]));
		const verifiedEdSigners = new Set<string>();
		for (const { keyId, sig } of edDecoded.signatures) {
			if (edRevoked.has(keyId)) continue;
			const key = edCertified.get(keyId);
			if (key === undefined) continue;
			const from = instant(key.notBefore);
			const until = instant(key.notAfter);
			const obj = publicKeyObject(key.publicKey);
			if (from !== undefined && until !== undefined && now >= from && now < until && obj !== undefined) {
				if (verifies(edDecoded.message, sig, obj)) verifiedEdSigners.add(keyId);
			}
		}
		if (verifiedEdSigners.size === 0)
			return refuse("bad-signature", "Ed25519 index envelope has no currently valid verified signer");

		const pqRevoked = new Set(pqCert.value.revoked);
		const pqCertified = new Map(pqCert.value.keys.map((key) => [key.keyId, key]));
		let first: HubRefusal | undefined;
		for (const { keyId, sig } of pqSigs) {
			let refusal: HubRefusal | undefined;
			const key = pqCertified.get(keyId);
			if (pqRevoked.has(keyId)) refusal = refuse("revoked-key", `ML-DSA-65 signing key ${keyId} is revoked`);
			else if (key === undefined) continue;
			else {
				const from = instant(key.notBefore);
				const until = instant(key.notAfter);
				const obj = pqPublicKeyObject(key.publicKey);
				if (from === undefined || until === undefined || now < from || now >= until)
					refusal = refuse(
						"key-not-valid-now",
						`ML-DSA-65 signing key ${keyId} is valid from ${key.notBefore} to ${key.notAfter}, not now`,
					);
				else if (!verifiedEdSigners.has(key.ed25519KeyId))
					refusal = refuse(
						"bad-signature",
						`ML-DSA-65 signing key ${keyId} is bound to Ed25519 key ${key.ed25519KeyId}, which did not sign this index statement`,
					);
				else if (obj === undefined || !verifies(edDecoded.message, sig, obj))
					refusal = refuse("bad-signature", `ML-DSA-65 index statement signature by ${keyId} does not verify`);
			}
			if (refusal === undefined && key !== undefined) {
				return {
					ok: true,
					value: { certificateSequence: pqCert.value.sequence, keyId, ed25519KeyId: key.ed25519KeyId },
				};
			}
			if (refusal !== undefined) first ??= refusal;
		}
		return (
			first ??
			refuse(
				"unknown-key",
				`ML-DSA-65 sidecar is signed by ${pqSigs.map((s) => s.keyId).join(", ")}, none a certified ML-DSA-65 key`,
			)
		);
	} catch (err) {
		return refuse(
			"malformed",
			`ML-DSA-65 sidecar could not be read: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}
