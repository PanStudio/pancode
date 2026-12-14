// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	createCipheriv,
	createDecipheriv,
	createHash,
	createPrivateKey,
	createPublicKey,
	decapsulate,
	diffieHellman,
	encapsulate,
	generateKeyPairSync,
	hkdfSync,
	type KeyObject,
	randomBytes,
} from "node:crypto";
import { sha256Hex } from "../../../core/hash.js";
import { isRecord } from "../../../core/type-guards.js";

/**
 * Sealing a share to the PanCode maintainers (share intake contract v2): X-Wing
 * (`draft-connolly-cfrg-xwing-kem-11` §5, X25519 + ML-KEM-768) encapsulates a
 * 32-byte hybrid shared secret to the maintainers' 1216-byte public key,
 * HKDF-SHA256 derives an AES-256-GCM key, and the envelope is plain JSON text
 * that fits in a gist. Only the holder of the maintainers' 32-byte X-Wing seed
 * can open it; nothing in the sealing path ever sees that seed.
 */

interface ShareRecipient {
	readonly publicKey: string;
	readonly notAfter?: string;
}

/**
 * The maintainers' X-Wing intake key. Stays unset until the maintainer supplies
 * a real public key and `notAfter`; never commit a development or placeholder
 * key here. After `notAfter` (a UTC day, inclusive) this build seals nothing to
 * it (SF-20, R-18).
 */
const SHARE_RECIPIENT: Required<ShareRecipient> | undefined = undefined;

const SHARE_NO_RECIPIENT = "no share recipient key is configured in this build; report sharing is turned off";
const SHARE_KEY_EXPIRED =
	"this PanCode is too old to share a bundle: the maintainers' key it carries has expired; upgrade, or send the report without one";

const SHARE_PLAIN_FORMAT = "pancode.share.plain";
const SHARE_SEALED_FORMAT = "pancode.share.sealed";
const SHARE_ID = /^shr_[0-9a-f]{16}$/u;
const SHARE_KINDS = ["report-bundle", "telemetry-share"] as const;
type ShareKind = (typeof SHARE_KINDS)[number];
const HKDF_INFO = "pancode share v2";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;

const XWING_SEED_BYTES = 32;
const ML_KEM_768_PK_BYTES = 1184;
const ML_KEM_768_CT_BYTES = 1088;
const X25519_BYTES = 32;
const XWING_PK_BYTES = ML_KEM_768_PK_BYTES + X25519_BYTES; // 1216
const XWING_CT_BYTES = ML_KEM_768_CT_BYTES + X25519_BYTES; // 1120
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;

/** `draft-connolly-cfrg-xwing-kem-11` §5.3 6-byte domain label (`\./` + `/^\`). */
const XWING_LABEL = Buffer.from("5c2e2f2f5e5c", "hex");
/** DER SPKI prefix for ML-KEM-768 (OID 2.16.840.1.101.3.4.4.2); 1184 raw public-key bytes follow. */
const ML_KEM_768_SPKI_PREFIX = Buffer.from("308204b2300b0609608648016503040402038204a100", "hex");
/** RFC 9935 seed-only PKCS#8 DER prefix for ML-KEM-768; 64 seed bytes (`d || z`) follow. */
const ML_KEM_768_PKCS8_SEED_PREFIX = Buffer.from("3054020100300b060960864801650304040204428040", "hex");
/** PKCS#8 DER prefix for an X25519 private key; 32 raw scalar bytes follow. */
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

export interface SharePlaintext {
	format: typeof SHARE_PLAIN_FORMAT;
	v: 1;
	kind: ShareKind;
	shareId: string;
	day: string;
	pancode: string;
	consent: string[];
	digest: unknown;
	archiveFormat: string;
	/** Base64 of the bundle or share archive bytes. */
	archive: string;
}

export interface SealedShare {
	format: typeof SHARE_SEALED_FORMAT;
	v: 2;
	kid: string;
	shareId: string;
	kind: ShareKind;
	/** Base64 of the 1120-byte X-Wing encapsulation (`ct_M || ct_X`). */
	enc: string;
	nonce: string;
	ct: string;
}

/** Strict canonical base64 decoding without regex recursion, safe for multi-MiB archives. */
function decodeStrictBase64(text: string, label: string): Buffer {
	if (text.length === 0 || text.length % 4 !== 0) throw new Error(`${label} is not canonical base64`);
	const bytes = Buffer.from(text, "base64");
	if (bytes.toString("base64") !== text) throw new Error(`${label} is not canonical base64`);
	return bytes;
}

/** End of an inclusive UTC calendar day (`YYYY-MM-DD`), or NaN for malformed or impossible dates (e.g. 2026-02-29). */
function utcDayEndMs(day: string): number {
	if (!ISO_DAY.test(day)) return Number.NaN;
	const end = Date.parse(`${day}T23:59:59.999Z`);
	return Number.isFinite(end) && new Date(end).toISOString().slice(0, 10) === day ? end : Number.NaN;
}

function shareKid(rawPublicKey: Buffer): string {
	return sha256Hex(rawPublicKey).slice(0, 16);
}

function x25519PublicKeyFromRaw(raw: Buffer): KeyObject {
	if (raw.length !== X25519_BYTES) throw new Error("an X25519 public key is 32 bytes");
	return createPublicKey({ key: { kty: "OKP", crv: "X25519", x: raw.toString("base64url") }, format: "jwk" });
}

function rawX25519PublicKey(key: KeyObject): Buffer {
	const x = key.export({ format: "jwk" }).x;
	if (typeof x !== "string") throw new Error("not an X25519 key");
	return Buffer.from(x, "base64url");
}

function x25519PrivateKey(raw: Buffer): KeyObject {
	if (raw.length !== X25519_BYTES) throw new Error("an X25519 private key is 32 bytes");
	return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
}

function mlKem768PublicKeyFromRaw(raw: Buffer): KeyObject {
	if (raw.length !== ML_KEM_768_PK_BYTES) throw new Error("an ML-KEM-768 public key is 1184 bytes");
	return createPublicKey({ key: Buffer.concat([ML_KEM_768_SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

function expandXWingSeed(seed: Buffer): { skM: KeyObject; skX: KeyObject; pkX: Buffer; publicKey: Buffer } {
	if (seed.length !== XWING_SEED_BYTES) throw new Error("an X-Wing private key seed is 32 bytes");
	const expanded = createHash("shake256", { outputLength: 96 }).update(seed).digest();
	const skM = createPrivateKey({
		key: Buffer.concat([ML_KEM_768_PKCS8_SEED_PREFIX, expanded.subarray(0, 64)]),
		format: "der",
		type: "pkcs8",
	});
	const spkiM = createPublicKey(skM).export({ format: "der", type: "spki" });
	if (
		spkiM.length !== ML_KEM_768_SPKI_PREFIX.length + ML_KEM_768_PK_BYTES ||
		!spkiM.subarray(0, ML_KEM_768_SPKI_PREFIX.length).equals(ML_KEM_768_SPKI_PREFIX)
	) {
		throw new Error("unexpected ML-KEM-768 SPKI encoding");
	}
	const pkM = spkiM.subarray(ML_KEM_768_SPKI_PREFIX.length);
	const skX = x25519PrivateKey(expanded.subarray(64, 96));
	const pkX = rawX25519PublicKey(createPublicKey(skX));
	return { skM, skX, pkX, publicKey: Buffer.concat([pkM, pkX]) };
}

function x25519SharedSecret(privateKey: KeyObject, peerPublicRaw: Buffer): Buffer {
	const shared = diffieHellman({ privateKey, publicKey: x25519PublicKeyFromRaw(peerPublicRaw) });
	// A low-order X25519 point agrees an all-zero secret; reject it even under hybrid combination.
	if (shared.every((byte) => byte === 0)) throw new Error("the X25519 agreement produced no secret");
	return shared;
}

function xwingCombine(ssM: Buffer, ssX: Buffer, ctX: Buffer, pkX: Buffer): Buffer {
	return createHash("sha3-256")
		.update(Buffer.concat([ssM, ssX, ctX, pkX, XWING_LABEL]))
		.digest();
}

function xwingEncapsulate(recipientPk: Buffer): { sharedSecret: Buffer; encapsulation: Buffer } {
	const pkM = recipientPk.subarray(0, ML_KEM_768_PK_BYTES);
	const pkX = recipientPk.subarray(ML_KEM_768_PK_BYTES, XWING_PK_BYTES);
	const ekX = generateKeyPairSync("x25519").privateKey;
	const ctX = rawX25519PublicKey(createPublicKey(ekX));
	const ssX = x25519SharedSecret(ekX, pkX);
	const { sharedKey: ssM, ciphertext: ctM } = encapsulate(mlKem768PublicKeyFromRaw(pkM));
	return {
		sharedSecret: xwingCombine(ssM, ssX, ctX, pkX),
		encapsulation: Buffer.concat([ctM, ctX]),
	};
}

function xwingDecapsulate(encapsulation: Buffer, seed: Buffer): { sharedSecret: Buffer; publicKey: Buffer } {
	const { skM, skX, pkX, publicKey } = expandXWingSeed(seed);
	const ctM = encapsulation.subarray(0, ML_KEM_768_CT_BYTES);
	const ctX = encapsulation.subarray(ML_KEM_768_CT_BYTES, XWING_CT_BYTES);
	const ssX = x25519SharedSecret(skX, ctX);
	const ssM = decapsulate(skM, ctM);
	return { sharedSecret: xwingCombine(ssM, ssX, ctX, pkX), publicKey };
}

function aad(kid: string, shareId: string, kind: ShareKind): Buffer {
	return Buffer.from(`${SHARE_SEALED_FORMAT}/2/${kid}/${shareId}/${kind}`, "utf8");
}

function deriveContentKey(sharedSecret: Buffer, encapsulation: Buffer, recipientPk: Buffer): Buffer {
	return Buffer.from(hkdfSync("sha256", sharedSecret, Buffer.concat([encapsulation, recipientPk]), HKDF_INFO, 32));
}

interface SealOptions {
	/** Recipient X-Wing public key (base64 1216 bytes) and optional inclusive UTC expiry (`YYYY-MM-DD`). */
	recipient?: ShareRecipient;
	/** The clock the key's expiry is read against; now when absent. */
	now?: Date;
}

/** Encrypt a share's plaintext to the maintainers with X-Wing + HKDF-SHA256 + AES-256-GCM. */
export function sealShare(plain: SharePlaintext, options: SealOptions = {}): SealedShare {
	if (!SHARE_ID.test(plain.shareId)) throw new Error(`not a share id: ${plain.shareId}`);
	const recipient = options.recipient ?? SHARE_RECIPIENT;
	if (recipient === undefined) throw new Error(SHARE_NO_RECIPIENT);
	if (recipient.notAfter !== undefined) {
		// An unreadable or impossible calendar day fails closed, like a passed one.
		if (!(utcDayEndMs(recipient.notAfter) >= (options.now ?? new Date()).getTime())) throw new Error(SHARE_KEY_EXPIRED);
	}
	const recipientRaw = decodeStrictBase64(recipient.publicKey, "recipient public key");
	if (recipientRaw.length !== XWING_PK_BYTES) throw new Error("an X-Wing public key is 1216 bytes");
	const kid = shareKid(recipientRaw);
	const { sharedSecret, encapsulation } = xwingEncapsulate(recipientRaw);
	const key = deriveContentKey(sharedSecret, encapsulation, recipientRaw);
	const nonce = randomBytes(NONCE_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(aad(kid, plain.shareId, plain.kind));
	const ct = Buffer.concat([cipher.update(JSON.stringify(plain), "utf8"), cipher.final(), cipher.getAuthTag()]);
	return {
		format: SHARE_SEALED_FORMAT,
		v: 2,
		kid,
		shareId: plain.shareId,
		kind: plain.kind,
		enc: encapsulation.toString("base64"),
		nonce: nonce.toString("base64"),
		ct: ct.toString("base64"),
	};
}

/**
 * Open a v2 sealed share with the maintainers' 32-byte X-Wing private key seed
 * (raw Uint8Array or canonical base64 string). Every field is strictly checked,
 * AES-GCM AAD authenticates format, version, key id, share id and kind, and
 * the plaintext must name the same share and kind as its envelope.
 */
export function openShare(envelope: unknown, privateKeySeed: string | Uint8Array): SharePlaintext {
	if (
		!isRecord(envelope) ||
		envelope.format !== SHARE_SEALED_FORMAT ||
		envelope.v !== 2 ||
		typeof envelope.kid !== "string" ||
		!/^[0-9a-f]{16}$/u.test(envelope.kid) ||
		typeof envelope.shareId !== "string" ||
		!SHARE_ID.test(envelope.shareId) ||
		!(SHARE_KINDS as ReadonlyArray<unknown>).includes(envelope.kind) ||
		typeof envelope.enc !== "string" ||
		typeof envelope.nonce !== "string" ||
		typeof envelope.ct !== "string"
	)
		throw new Error("not a version 2 sealed share");
	const seed =
		typeof privateKeySeed === "string"
			? decodeStrictBase64(privateKeySeed.trim(), "private key seed")
			: Buffer.from(privateKeySeed);
	const encapsulation = decodeStrictBase64(envelope.enc, "encapsulation");
	const nonce = decodeStrictBase64(envelope.nonce, "nonce");
	const ct = decodeStrictBase64(envelope.ct, "ciphertext");
	if (encapsulation.length !== XWING_CT_BYTES || nonce.length !== NONCE_BYTES || ct.length < AUTH_TAG_BYTES)
		throw new Error("the sealed share is truncated or has invalid field lengths");
	const { sharedSecret, publicKey: recipientRaw } = xwingDecapsulate(encapsulation, seed);
	const kid = shareKid(recipientRaw);
	if (envelope.kid !== kid) throw new Error(`the share is sealed to key ${envelope.kid}, not ${kid}`);
	const key = deriveContentKey(sharedSecret, encapsulation, recipientRaw);
	const kind = envelope.kind as ShareKind;
	const decipher = createDecipheriv("aes-256-gcm", key, nonce);
	decipher.setAAD(aad(kid, envelope.shareId, kind));
	decipher.setAuthTag(ct.subarray(ct.length - AUTH_TAG_BYTES));
	let text: string;
	try {
		text = Buffer.concat([decipher.update(ct.subarray(0, ct.length - AUTH_TAG_BYTES)), decipher.final()]).toString(
			"utf8",
		);
	} catch {
		throw new Error("the sealed share does not authenticate: it was altered or sealed to another key");
	}
	const plain: unknown = JSON.parse(text);
	if (!isRecord(plain) || plain.format !== SHARE_PLAIN_FORMAT || plain.v !== 1 || typeof plain.archive !== "string")
		throw new Error("the sealed share holds no version 1 plaintext");
	if (plain.shareId !== envelope.shareId || plain.kind !== envelope.kind)
		throw new Error("the plaintext names another share than its envelope");
	return plain as unknown as SharePlaintext;
}
