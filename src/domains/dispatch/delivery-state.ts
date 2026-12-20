// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Durable home-side delivery state, encrypted secret sidecars, and exclusive
 * process-owner recovery claims for Single-Host SSH Recovery v1 (#41).
 *
 * All persisted home files live strictly under `<stateDir>/runs/<runId>/`:
 *   - `delivery.json`    closed versioned snapshot (mode 0600, atomic fsync)
 *   - `receipt-key.pem`  Ed25519 PKCS#8 private key (mode 0600, exclusive)
 *   - `token.enc`        AES-256-GCM wrapped delivery token (mode 0600)
 *   - `recovery.claim`   exclusive process-owner lock (`O_CREAT | O_EXCL`)
 *   - `stage/seed.enc`   whitelisted non-secret recovery seed (mode 0600)
 *   - `stage/return.enc` immutable work-return policy & worktree identity (mode 0600)
 */

import { createCipheriv, createDecipheriv, createPrivateKey, hkdfSync, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type OwnerIdentity, ownerIdentity, ownerState, processIdentityAlive } from "../../core/process-identity.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import {
	canonicalDeliveryJson,
	DELIVERY_ID_RE,
	DELIVERY_TOKEN_RE,
	type DeliveryLane,
	parseStrictJsonObject,
	SHA256_HEX_RE,
	validateEd25519PublicKeyBase64,
} from "../../lib/worker-wire/delivery-codec.js";
import { validateWorkReturnPolicy, type WorkReturnPolicy } from "../../lib/worker-wire/delivery-work.js";
import { DETACH_RUN_ID_RE } from "../../lib/worker-wire/spec-contract.js";
import type { RunLimits } from "./run-limits.js";

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const NONCE_HEX_RE = /^[0-9a-f]{32}$/u;

const HOME_TOKEN_PURPOSE = "pancode/ssh-home-token/v1";
const HOME_SEED_PURPOSE = "pancode/ssh-home-seed/v1";
const HOME_RETURN_PURPOSE = "pancode/ssh-home-return/v1";
export const HOME_CONTROLS_PURPOSE = "pancode/ssh-home-controls/v1";

const HOME_DELIVERY_PHASES = [
	"prepared",
	"admitting",
	"live",
	"reconnecting",
	"staged",
	"verified",
	"grading",
	"settled",
	"sealed",
	"receipt-pending",
	"confirmed",
	"expired",
	"incomplete",
	"conflict",
] as const;
export type HomeDeliveryPhase = (typeof HOME_DELIVERY_PHASES)[number];

const HOME_DELIVERY_WORK_STATES = ["none", "awaiting", "staged", "intent", "applied", "held"] as const;
export type HomeDeliveryWorkState = (typeof HOME_DELIVERY_WORK_STATES)[number];

const HOME_DELIVERY_STATUS_KINDS = [
	"running",
	"reconnecting",
	"worker-only",
	"received",
	"expired-incomplete",
] as const;
export type HomeDeliveryStatusKind = (typeof HOME_DELIVERY_STATUS_KINDS)[number];

const HOME_DELIVERY_CHECKS_STATES = ["pending", "passed", "failed", "not-run"] as const;
export type HomeDeliveryChecksState = (typeof HOME_DELIVERY_CHECKS_STATES)[number];

const HOME_DELIVERY_RECEIPT_STATES = ["none", "pending", "confirmed"] as const;
export type HomeDeliveryReceiptState = (typeof HOME_DELIVERY_RECEIPT_STATES)[number];

export interface HomeDeliveryIo {
	openSync(path: string, flags: number, mode?: number): number;
	writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
	fsyncFileSync(fd: number): void;
	closeSync(fd: number): void;
	renameSync(oldPath: string, newPath: string): void;
	fsyncDirSync(dirPath: string): void;
	unlinkSync(path: string): void;
	mkdirSync(dirPath: string, mode: number): void;
}

export type DeliveryFaultHook = (point: string, context?: Record<string, unknown>) => void;

export interface HomeDeliveryClock {
	wallNowMs(): number;
}

export interface HomeDeliveryOptions {
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
	clock?: HomeDeliveryClock;
}

export interface HomeDeliveryPaths {
	readonly stateDir: string;
	readonly runsDir: string;
	readonly runDir: string;
	readonly deliveryPath: string;
	readonly receiptKeyPath: string;
	readonly tokenPath: string;
	readonly claimPath: string;
	readonly stageDir: string;
	readonly seedPath: string;
	readonly returnPath: string;
	readonly controlsPath: string;
	readonly finalMetaPath: string;
	readonly applyIntentPath: string;
	deliveryStageDir(deliveryId: string): string;
	laneStageDir(deliveryId: string, lane: DeliveryLane): string;
	recordPath(deliveryId: string, lane: DeliveryLane, seq: number): string;
	conflictMarkerPath(deliveryId: string): string;
}

export interface HomeDeliveryProjectSnapshot {
	id: string;
	root: string;
	kind: string;
	baseline: string | null;
}

export interface HomeDeliveryHostSnapshot {
	id: string;
	address: string;
	port: number | null;
	user: string | null;
	identityFile: string | null;
	pancodeEntry: string;
	hostKeyFingerprint: string | null;
	machineFingerprint: string | null;
	workerCommandId: string;
}

export interface HomeDeliveryAttestation {
	protocolVersion: 5;
	specVersion: 13;
	pid: number;
	processGroupId: number | null;
	hostname: string;
	machineFingerprint: string | null;
	settingsFingerprint: string;
	permitDigest: string;
	envelopeDigest: string;
}

export interface HomeDeliveryWorkSnapshot {
	policyRef: "stage/return.enc" | null;
	intentRef: "apply-intent.json" | null;
	state: HomeDeliveryWorkState;
	unaccountedWork: boolean | null;
	unreturnedCount: number | null;
}

export interface HomeDeliveryReceiptSnapshot {
	state: HomeDeliveryReceiptState;
	root: string | null;
	confirmedAtMs: number | null;
}

export interface HomeDeliveryStatusSnapshot {
	kind: HomeDeliveryStatusKind;
	reasonCode: string | null;
	nextStep: string;
	receivedBytes: number;
	expectedBytes: number | null;
	remainingMs: number | null;
	remainingObservedAtMs: number | null;
	checks: HomeDeliveryChecksState;
	safeToStop: boolean;
}

export interface HomeDeliveryRecord {
	version: 1;
	runId: string;
	deliveryId: string;
	attempt: number;
	sessionId: string | null;
	project: HomeDeliveryProjectSnapshot;
	host: HomeDeliveryHostSnapshot;
	attestation: HomeDeliveryAttestation | null;
	specDigest: string;
	limits: RunLimits;
	deadlineMs: number | null;
	cancelRequested: boolean;
	tokenRef: "token.enc";
	keyRef: "receipt-key.pem";
	receiptPublicKey: string;
	stageDir: "stage";
	bulkSeq: number;
	controlSeq: number;
	inboxSeq: number;
	workSeq: number;
	seedRef: "stage/seed.enc";
	finalMetaRef: "stage/meta.json" | null;
	rootDigest: string | null;
	work: HomeDeliveryWorkSnapshot;
	phase: HomeDeliveryPhase;
	settlementDigest: string | null;
	sealDigest: string | null;
	receipt: HomeDeliveryReceiptSnapshot;
	status: HomeDeliveryStatusSnapshot;
	revision: number;
}

/**
 * Whitelisted non-secret recovery seed stored encrypted at `stage/seed.enc`.
 * Never carries a full `WorkerSpec`, provider credentials, prompt text, or private keys.
 */
export interface HomeRecoverySeed {
	version: 1;
	runId: string;
	deliveryId: string;
	attempt: number;
	sessionId: string | null;
	agentId: string;
	role: string | null;
	requestOrigin: string | null;
	connectionId: string;
	runtimeId: string;
	wireModelId: string;
	startedAt: string;
	cwd: string;
	limits: RunLimits;
	deadlineMs: number | null;
	cancelRequested: boolean;
	resultContractKind: string | null;
	checkIds: ReadonlyArray<string>;
	baseline: string | null;
	parentRunId: string | null;
	settingsFingerprint: string;
	permitDigest: string;
	envelopeDigest: string;
}

/** Immutable approved work-return policy and local task worktree identity stored encrypted at `stage/return.enc`. */
export interface HomeWorkReturnSidecar {
	version: 1;
	runId: string;
	deliveryId: string;
	policy: WorkReturnPolicy;
	taskWorktree: {
		root: string;
		runId: string;
		path: string;
		branch: string;
		base: string;
		ownerToken: string;
	};
}

export interface DeliveryClaimRecord {
	version: 1;
	runId: string;
	deliveryId: string;
	pid: number;
	host: string;
	env: string;
	bootId: string | null;
	pidNs: string | null;
	birthToken: string | null;
	nonce: string;
	acquiredAtMs: number;
}

export interface DeliveryClaimHandle {
	readonly stateDir: string;
	readonly runId: string;
	readonly deliveryId: string;
	readonly claimPath: string;
	readonly nonce: string;
	readonly record: DeliveryClaimRecord;
}

export type AcquireDeliveryClaimResult =
	| { acquired: true; claim: DeliveryClaimHandle }
	| { acquired: false; reason: "busy" | "corrupt" | "in-process"; holder: DeliveryClaimRecord | null };

export interface DiscoveredHomeDelivery {
	runId: string;
	deliveryPath: string;
	record: HomeDeliveryRecord | null;
	corruptReason: string | null;
}

interface EncryptedHomeSidecarEnvelope {
	version: 1;
	purpose: string;
	iv: string;
	ciphertext: string;
	tag: string;
}

/** In-process deduplication map keyed by canonical claim file path -> active claim nonce. */
const activeInProcessClaims = new Map<string, string>();
let homeTempCounter = 0;

export function resolveHomeDeliveryIo(overrides?: Partial<HomeDeliveryIo>): HomeDeliveryIo {
	return {
		openSync: overrides?.openSync ?? ((target, flags, mode) => openSync(target, flags, mode)),
		writeSync: overrides?.writeSync ?? ((fd, buffer, offset, length) => writeSync(fd, buffer, offset, length)),
		fsyncFileSync: overrides?.fsyncFileSync ?? ((fd) => fsyncSync(fd)),
		closeSync: overrides?.closeSync ?? ((fd) => closeSync(fd)),
		renameSync: overrides?.renameSync ?? ((oldPath, newPath) => renameSync(oldPath, newPath)),
		fsyncDirSync:
			overrides?.fsyncDirSync ??
			((dirPath) => {
				const fd = openSync(dirPath, fsConstants.O_RDONLY | O_NOFOLLOW);
				try {
					fsyncSync(fd);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code !== "EINVAL" && code !== "EROFS") throw error;
				} finally {
					closeSync(fd);
				}
			}),
		unlinkSync: overrides?.unlinkSync ?? ((target) => unlinkSync(target)),
		mkdirSync: overrides?.mkdirSync ?? ((dirPath, mode) => mkdirSync(dirPath, { mode })),
	};
}

export function homeDeliveryPaths(stateDir: string, runId: string): HomeDeliveryPaths {
	if (!DETACH_RUN_ID_RE.test(runId)) {
		throw new Error(`invalid home delivery runId '${runId}'`);
	}
	const runsDir = join(stateDir, "runs");
	const runDir = join(runsDir, runId);
	const stageDir = join(runDir, "stage");
	return {
		stateDir,
		runsDir,
		runDir,
		deliveryPath: join(runDir, "delivery.json"),
		receiptKeyPath: join(runDir, "receipt-key.pem"),
		tokenPath: join(runDir, "token.enc"),
		claimPath: join(runDir, "recovery.claim"),
		stageDir,
		seedPath: join(stageDir, "seed.enc"),
		returnPath: join(stageDir, "return.enc"),
		controlsPath: join(stageDir, "controls.enc"),
		finalMetaPath: join(stageDir, "meta.json"),
		applyIntentPath: join(runDir, "apply-intent.json"),
		deliveryStageDir(deliveryId: string): string {
			if (!DELIVERY_ID_RE.test(deliveryId)) throw new Error("invalid deliveryId for stage path");
			return join(stageDir, deliveryId);
		},
		laneStageDir(deliveryId: string, lane: DeliveryLane): string {
			if (!DELIVERY_ID_RE.test(deliveryId)) throw new Error("invalid deliveryId for lane stage path");
			return join(stageDir, deliveryId, lane);
		},
		recordPath(deliveryId: string, lane: DeliveryLane, seq: number): string {
			if (!DELIVERY_ID_RE.test(deliveryId)) throw new Error("invalid deliveryId for record path");
			if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("invalid record seq for stage path");
			return join(stageDir, deliveryId, lane, `${seq}.rec`);
		},
		conflictMarkerPath(deliveryId: string): string {
			if (!DELIVERY_ID_RE.test(deliveryId)) throw new Error("invalid deliveryId for conflict marker path");
			return join(stageDir, `conflict-${deliveryId}.json`);
		},
	};
}

function assertOwnedHomeDir(dirPath: string): void {
	const stat = lstatSync(dirPath);
	if (!stat.isDirectory()) throw new Error(`home delivery path '${dirPath}' is not a real directory`);
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new Error(`home delivery directory '${dirPath}' is owned by another user`);
	}
	if ((stat.mode & 0o077) !== 0) chmodSync(dirPath, 0o700);
}

function assertOwnedHomeFile(filePath: string): void {
	const stat = lstatSync(filePath);
	if (!stat.isFile()) throw new Error(`home delivery path '${filePath}' is not a regular file`);
	if (stat.nlink > 1) throw new Error(`home delivery file '${filePath}' must not be hardlinked`);
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new Error(`home delivery file '${filePath}' is owned by another user`);
	}
}

/**
 * Create `dirPath` and any missing ancestors with mode 0700, fsyncing every parent
 * directory that gained a new entry, and verify the leaf is an owner-checked real directory.
 */
export function ensureOwnedPrivateDirSync(dirPath: string, io: HomeDeliveryIo): void {
	const resolved = resolve(dirPath);
	const missing: string[] = [];
	let cursor = resolved;
	while (!existsSync(cursor)) {
		missing.push(cursor);
		const parent = dirname(cursor);
		if (parent === cursor) break;
		cursor = parent;
	}
	for (let i = missing.length - 1; i >= 0; i -= 1) {
		const target = missing[i] as string;
		try {
			io.mkdirSync(target, 0o700);
			io.fsyncDirSync(dirname(target));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	assertOwnedHomeDir(resolved);
}

function writeAllSync(io: HomeDeliveryIo, fd: number, data: Buffer): void {
	let offset = 0;
	while (offset < data.byteLength) {
		const written = io.writeSync(fd, data, offset, data.byteLength - offset);
		if (written <= 0) throw new Error("home delivery write made zero progress");
		offset += written;
	}
}

/**
 * Publish a mode-0600 file atomically: exclusive temp in same dir, full write loop,
 * fsync fd, close, rename, fsync parent dir. Never best-effort at commit boundaries.
 */
export function writeAtomicHomeFileSync(
	targetPath: string,
	contents: string | Buffer,
	io: HomeDeliveryIo,
	fault?: DeliveryFaultHook,
	faultPrefix?: string,
): void {
	const dir = dirname(targetPath);
	ensureOwnedPrivateDirSync(dir, io);
	const base = basename(targetPath);
	homeTempCounter += 1;
	const tempPath = join(dir, `.${base}.tmp-${process.pid}-${homeTempCounter}-${randomBytes(6).toString("hex")}`);
	const buf = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
	let tempCreated = false;
	try {
		const fd = io.openSync(tempPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o600);
		tempCreated = true;
		try {
			if (faultPrefix !== undefined) fault?.(`${faultPrefix}.write`, { path: targetPath, bytes: buf.byteLength });
			writeAllSync(io, fd, buf);
			if (faultPrefix !== undefined) fault?.(`${faultPrefix}.fsync`, { path: targetPath });
			io.fsyncFileSync(fd);
		} finally {
			io.closeSync(fd);
		}
		if (faultPrefix !== undefined) fault?.(`${faultPrefix}.rename`, { path: targetPath });
		io.renameSync(tempPath, targetPath);
		tempCreated = false;
		io.fsyncDirSync(dir);
		if (faultPrefix !== undefined) fault?.(`${faultPrefix}.dirsync`, { dir });
	} catch (error) {
		if (tempCreated) {
			try {
				io.unlinkSync(tempPath);
			} catch {
				// Best-effort temp cleanup on error.
			}
		}
		throw error;
	}
}

/** Create a mode-0600 file exclusively (`O_CREAT | O_EXCL`), fsyncing file and parent dir. */
function writeExclusiveHomeFileSync(
	targetPath: string,
	contents: string | Buffer,
	io: HomeDeliveryIo,
	fault?: DeliveryFaultHook,
	faultPoint?: string,
): void {
	const dir = dirname(targetPath);
	ensureOwnedPrivateDirSync(dir, io);
	const buf = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
	let created = false;
	try {
		const fd = io.openSync(
			targetPath,
			fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW,
			0o600,
		);
		created = true;
		try {
			writeAllSync(io, fd, buf);
			if (faultPoint !== undefined) fault?.(faultPoint, { path: targetPath });
			io.fsyncFileSync(fd);
		} finally {
			io.closeSync(fd);
		}
		io.fsyncDirSync(dir);
	} catch (error) {
		if (created) {
			try {
				io.unlinkSync(targetPath);
			} catch {
				// Best-effort cleanup of incomplete exclusive file.
			}
		}
		throw error;
	}
}

/** Read an owner-checked regular file without following symlinks. */
export function readOwnedRegularFileSync(filePath: string): Buffer {
	assertOwnedHomeFile(filePath);
	const fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
	try {
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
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

function assertEnum<T extends string>(value: unknown, allowed: ReadonlyArray<T>, source: string): T {
	if (typeof value !== "string" || !(allowed as ReadonlyArray<string>).includes(value)) {
		throw new Error(`${source} must be one of: ${allowed.join(", ")}`);
	}
	return value as T;
}

function assertNonEmptyString(value: unknown, source: string, maxChars = 4096): string {
	if (typeof value !== "string" || value.length === 0 || value.length > maxChars) {
		throw new Error(`${source} must be a non-empty string`);
	}
	return value;
}

function assertNullableString(value: unknown, source: string, maxChars = 4096): string | null {
	if (value === null) return null;
	return assertNonEmptyString(value, source, maxChars);
}

function assertNullableDigest(value: unknown, source: string): string | null {
	if (value === null) return null;
	if (typeof value !== "string" || !SHA256_HEX_RE.test(value)) {
		throw new Error(`${source} must be null or a lowercase sha256 hex digest`);
	}
	return value;
}

function decodeExactBase64(value: unknown, source: string, exactBytes: number): Buffer {
	if (typeof value !== "string" || !CANONICAL_BASE64_RE.test(value)) {
		throw new Error(`${source} must be canonical base64`);
	}
	const decoded = Buffer.from(value, "base64");
	if (decoded.toString("base64") !== value || decoded.byteLength !== exactBytes) {
		throw new Error(`${source} must decode to exactly ${exactBytes} bytes`);
	}
	return decoded;
}

function decodeBoundedBase64(value: unknown, source: string, maxBytes: number): Buffer {
	if (typeof value !== "string" || !CANONICAL_BASE64_RE.test(value)) {
		throw new Error(`${source} must be canonical base64`);
	}
	const decoded = Buffer.from(value, "base64");
	if (decoded.toString("base64") !== value || decoded.byteLength > maxBytes) {
		throw new Error(`${source} must be canonical base64 within ${maxBytes} bytes`);
	}
	return decoded;
}

function deriveHomePurposeKey(privateKeyPem: string, deliveryId: string, purpose: string): Buffer {
	if (!DELIVERY_ID_RE.test(deliveryId)) {
		throw new Error("deriveHomePurposeKey: invalid deliveryId");
	}
	const keyObject = createPrivateKey({ key: privateKeyPem, format: "pem", type: "pkcs8" });
	if (keyObject.asymmetricKeyType !== "ed25519") {
		throw new Error("deriveHomePurposeKey requires an Ed25519 private key");
	}
	const pkcs8Der = keyObject.export({ format: "der", type: "pkcs8" });
	return Buffer.from(hkdfSync("sha256", pkcs8Der, Buffer.from(deliveryId, "hex"), Buffer.from(purpose, "utf8"), 32));
}

/** Encrypt a sensitive home-only JSON sidecar with a purpose-separated key derived from `receipt-key.pem`. */
export function encryptHomeSidecar(input: {
	privateKeyPem: string;
	runId: string;
	deliveryId: string;
	purpose: string;
	aadKind: string;
	plaintext: string | Buffer;
}): string {
	if (!DETACH_RUN_ID_RE.test(input.runId)) throw new Error("encryptHomeSidecar: invalid runId");
	if (!DELIVERY_ID_RE.test(input.deliveryId)) throw new Error("encryptHomeSidecar: invalid deliveryId");
	const key = deriveHomePurposeKey(input.privateKeyPem, input.deliveryId, input.purpose);
	const iv = randomBytes(AES_GCM_IV_BYTES);
	const aad = Buffer.from(canonicalDeliveryJson([input.runId, input.deliveryId, input.aadKind]), "utf8");
	const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: AES_GCM_TAG_BYTES });
	cipher.setAAD(aad);
	const plainBuf = typeof input.plaintext === "string" ? Buffer.from(input.plaintext, "utf8") : input.plaintext;
	const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
	const tag = cipher.getAuthTag();
	const envelope: EncryptedHomeSidecarEnvelope = {
		version: 1,
		purpose: input.purpose,
		iv: iv.toString("base64"),
		ciphertext: ciphertext.toString("base64"),
		tag: tag.toString("base64"),
	};
	return `${canonicalDeliveryJson(envelope)}\n`;
}

/** Decrypt and authenticate a purpose-separated home-only sidecar. */
export function decryptHomeSidecar(input: {
	privateKeyPem: string;
	runId: string;
	deliveryId: string;
	purpose: string;
	aadKind: string;
	wrappedText: string;
	maxPlaintextBytes?: number;
}): Buffer {
	if (!DETACH_RUN_ID_RE.test(input.runId)) throw new Error("decryptHomeSidecar: invalid runId");
	if (!DELIVERY_ID_RE.test(input.deliveryId)) throw new Error("decryptHomeSidecar: invalid deliveryId");
	const parsed = parseStrictJsonObject(input.wrappedText.trim(), `${input.aadKind}.enc`);
	assertExactKeys(parsed, ["version", "purpose", "iv", "ciphertext", "tag"], `${input.aadKind}.enc`);
	if (parsed.version !== 1) throw new Error(`${input.aadKind}.enc.version must be 1`);
	if (parsed.purpose !== input.purpose) {
		throw new Error(`${input.aadKind}.enc.purpose mismatch`);
	}
	const iv = decodeExactBase64(parsed.iv, `${input.aadKind}.enc.iv`, AES_GCM_IV_BYTES);
	const tag = decodeExactBase64(parsed.tag, `${input.aadKind}.enc.tag`, AES_GCM_TAG_BYTES);
	const ciphertext = decodeBoundedBase64(
		parsed.ciphertext,
		`${input.aadKind}.enc.ciphertext`,
		input.maxPlaintextBytes ?? 4 * 1024 * 1024,
	);
	const key = deriveHomePurposeKey(input.privateKeyPem, input.deliveryId, input.purpose);
	const aad = Buffer.from(canonicalDeliveryJson([input.runId, input.deliveryId, input.aadKind]), "utf8");
	const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: AES_GCM_TAG_BYTES });
	decipher.setAAD(aad);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Wrap the 64-hex delivery token for storage at `runs/<runId>/token.enc`. */
export function wrapHomeToken(input: {
	privateKeyPem: string;
	runId: string;
	deliveryId: string;
	token: string;
}): string {
	if (!DELIVERY_TOKEN_RE.test(input.token)) {
		throw new Error("wrapHomeToken: token must be 64 lowercase hex characters");
	}
	return encryptHomeSidecar({
		privateKeyPem: input.privateKeyPem,
		runId: input.runId,
		deliveryId: input.deliveryId,
		purpose: HOME_TOKEN_PURPOSE,
		aadKind: "token",
		plaintext: input.token,
	});
}

/** Unwrap the 64-hex delivery token from `runs/<runId>/token.enc`. */
export function unwrapHomeToken(input: {
	privateKeyPem: string;
	runId: string;
	deliveryId: string;
	wrappedText: string;
}): string {
	const token = decryptHomeSidecar({
		privateKeyPem: input.privateKeyPem,
		runId: input.runId,
		deliveryId: input.deliveryId,
		purpose: HOME_TOKEN_PURPOSE,
		aadKind: "token",
		wrappedText: input.wrappedText,
		maxPlaintextBytes: 128,
	}).toString("utf8");
	if (!DELIVERY_TOKEN_RE.test(token)) {
		throw new Error("unwrapHomeToken: decrypted token has invalid format");
	}
	return token;
}

/** Read the home Ed25519 private key PEM from `runs/<runId>/receipt-key.pem` and verify it is Ed25519. */
export function readHomeReceiptPrivateKeyPem(stateDir: string, runId: string): string {
	const paths = homeDeliveryPaths(stateDir, runId);
	const pem = readOwnedRegularFileSync(paths.receiptKeyPath).toString("utf8");
	const keyObject = createPrivateKey({ key: pem, format: "pem", type: "pkcs8" });
	if (keyObject.asymmetricKeyType !== "ed25519") {
		throw new Error(`receipt key at '${paths.receiptKeyPath}' is not an Ed25519 private key`);
	}
	return pem;
}

function parseRunLimits(value: unknown, source: string): RunLimits {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["version", "context", "time", "tools", "retries", "refusals", "depth", "resources"], source);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (value.depth !== 1) throw new Error(`${source}.depth must be 1`);
	if (!isRecord(value.context)) throw new Error(`${source}.context must be an object`);
	assertExactKeys(value.context, ["workShare", "noteShare"], `${source}.context`);
	if (
		typeof value.context.workShare !== "number" ||
		!Number.isFinite(value.context.workShare) ||
		typeof value.context.noteShare !== "number" ||
		!Number.isFinite(value.context.noteShare)
	) {
		throw new Error(`${source}.context shares must be finite numbers`);
	}
	if (!isRecord(value.time)) throw new Error(`${source}.time must be an object`);
	assertExactKeys(value.time, ["wallMs", "deadlineAt", "handbackAt", "responseMs"], `${source}.time`);
	const wallMs = assertNonNegSafeInt(value.time.wallMs, `${source}.time.wallMs`);
	const deadlineAt = assertNonNegSafeInt(value.time.deadlineAt, `${source}.time.deadlineAt`);
	const handbackAt = assertNonNegSafeInt(value.time.handbackAt, `${source}.time.handbackAt`);
	const responseMs = assertNonNegSafeInt(value.time.responseMs, `${source}.time.responseMs`);
	if (!isRecord(value.tools)) throw new Error(`${source}.tools must be an object`);
	assertExactKeys(value.tools, ["ceiling"], `${source}.tools`);
	const ceiling = assertNonNegSafeInt(value.tools.ceiling, `${source}.tools.ceiling`);
	if (!isRecord(value.retries)) throw new Error(`${source}.retries must be an object`);
	assertExactKeys(value.retries, ["max"], `${source}.retries`);
	const maxRetries = assertNonNegSafeInt(value.retries.max, `${source}.retries.max`);
	const refusals = assertNonNegSafeInt(value.refusals, `${source}.refusals`);
	const resources = value.resources === undefined ? undefined : (value.resources as RunLimits["resources"]);
	return {
		version: 1,
		context: { workShare: value.context.workShare, noteShare: value.context.noteShare },
		time: { wallMs, deadlineAt, handbackAt, responseMs },
		tools: { ceiling },
		retries: { max: maxRetries },
		refusals,
		depth: 1,
		...(resources !== undefined ? { resources } : {}),
	};
}

function parseProjectSnapshot(value: unknown, source: string): HomeDeliveryProjectSnapshot {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["id", "root", "kind", "baseline"], source);
	return {
		id: assertNonEmptyString(value.id, `${source}.id`, 256),
		root: assertNonEmptyString(value.root, `${source}.root`, 2048),
		kind: assertNonEmptyString(value.kind, `${source}.kind`, 64),
		baseline: assertNullableString(value.baseline, `${source}.baseline`, 128),
	};
}

function parseHostSnapshot(value: unknown, source: string): HomeDeliveryHostSnapshot {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"id",
			"address",
			"port",
			"user",
			"identityFile",
			"pancodeEntry",
			"hostKeyFingerprint",
			"machineFingerprint",
			"workerCommandId",
		],
		source,
	);
	const port = value.port === null ? null : assertPositiveSafeInt(value.port, `${source}.port`);
	if (port !== null && port > 65535) throw new Error(`${source}.port must be <= 65535`);
	return {
		id: assertNonEmptyString(value.id, `${source}.id`, 256),
		address: assertNonEmptyString(value.address, `${source}.address`, 512),
		port,
		user: assertNullableString(value.user, `${source}.user`, 256),
		identityFile: assertNullableString(value.identityFile, `${source}.identityFile`, 2048),
		pancodeEntry: assertNonEmptyString(value.pancodeEntry, `${source}.pancodeEntry`, 512),
		hostKeyFingerprint: assertNullableString(value.hostKeyFingerprint, `${source}.hostKeyFingerprint`, 256),
		machineFingerprint: assertNullableString(value.machineFingerprint, `${source}.machineFingerprint`, 128),
		workerCommandId: assertNonEmptyString(value.workerCommandId, `${source}.workerCommandId`, 256),
	};
}

function parseAttestationSnapshot(value: unknown, source: string): HomeDeliveryAttestation | null {
	if (value === null) return null;
	if (!isRecord(value)) throw new Error(`${source} must be an object or null`);
	assertExactKeys(
		value,
		[
			"protocolVersion",
			"specVersion",
			"pid",
			"processGroupId",
			"hostname",
			"machineFingerprint",
			"settingsFingerprint",
			"permitDigest",
			"envelopeDigest",
		],
		source,
	);
	if (value.protocolVersion !== 5) throw new Error(`${source}.protocolVersion must be 5`);
	if (value.specVersion !== 13) throw new Error(`${source}.specVersion must be 13`);
	const pid = assertPositiveSafeInt(value.pid, `${source}.pid`);
	const processGroupId =
		value.processGroupId === null ? null : assertPositiveSafeInt(value.processGroupId, `${source}.processGroupId`);
	if (typeof value.settingsFingerprint !== "string" || !SHA256_HEX_RE.test(value.settingsFingerprint)) {
		throw new Error(`${source}.settingsFingerprint must be a sha256 hex digest`);
	}
	if (typeof value.permitDigest !== "string" || !SHA256_HEX_RE.test(value.permitDigest)) {
		throw new Error(`${source}.permitDigest must be a sha256 hex digest`);
	}
	if (typeof value.envelopeDigest !== "string" || !SHA256_HEX_RE.test(value.envelopeDigest)) {
		throw new Error(`${source}.envelopeDigest must be a sha256 hex digest`);
	}
	return {
		protocolVersion: 5,
		specVersion: 13,
		pid,
		processGroupId,
		hostname: assertNonEmptyString(value.hostname, `${source}.hostname`, 256),
		machineFingerprint: assertNullableString(value.machineFingerprint, `${source}.machineFingerprint`, 128),
		settingsFingerprint: value.settingsFingerprint,
		permitDigest: value.permitDigest,
		envelopeDigest: value.envelopeDigest,
	};
}

function parseWorkSnapshot(value: unknown, source: string): HomeDeliveryWorkSnapshot {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["policyRef", "intentRef", "state", "unaccountedWork", "unreturnedCount"], source);
	if (value.policyRef !== null && value.policyRef !== "stage/return.enc") {
		throw new Error(`${source}.policyRef must be 'stage/return.enc' or null`);
	}
	if (value.intentRef !== null && value.intentRef !== "apply-intent.json") {
		throw new Error(`${source}.intentRef must be 'apply-intent.json' or null`);
	}
	const state = assertEnum(value.state, HOME_DELIVERY_WORK_STATES, `${source}.state`);
	if (value.unaccountedWork !== null && typeof value.unaccountedWork !== "boolean") {
		throw new Error(`${source}.unaccountedWork must be boolean or null`);
	}
	const unreturnedCount =
		value.unreturnedCount === null ? null : assertNonNegSafeInt(value.unreturnedCount, `${source}.unreturnedCount`);
	return {
		policyRef: value.policyRef,
		intentRef: value.intentRef,
		state,
		unaccountedWork: value.unaccountedWork,
		unreturnedCount,
	};
}

function parseReceiptSnapshot(value: unknown, source: string): HomeDeliveryReceiptSnapshot {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["state", "root", "confirmedAtMs"], source);
	const state = assertEnum(value.state, HOME_DELIVERY_RECEIPT_STATES, `${source}.state`);
	const root = assertNullableDigest(value.root, `${source}.root`);
	const confirmedAtMs =
		value.confirmedAtMs === null ? null : assertNonNegSafeInt(value.confirmedAtMs, `${source}.confirmedAtMs`);
	return { state, root, confirmedAtMs };
}

function parseStatusSnapshot(value: unknown, source: string): HomeDeliveryStatusSnapshot {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"kind",
			"reasonCode",
			"nextStep",
			"receivedBytes",
			"expectedBytes",
			"remainingMs",
			"remainingObservedAtMs",
			"checks",
			"safeToStop",
		],
		source,
	);
	const kind = assertEnum(value.kind, HOME_DELIVERY_STATUS_KINDS, `${source}.kind`);
	const reasonCode = assertNullableString(value.reasonCode, `${source}.reasonCode`, 128);
	if (typeof value.nextStep !== "string" || value.nextStep.length > 1024) {
		throw new Error(`${source}.nextStep must be a bounded string`);
	}
	const receivedBytes = assertNonNegSafeInt(value.receivedBytes, `${source}.receivedBytes`);
	const expectedBytes =
		value.expectedBytes === null ? null : assertNonNegSafeInt(value.expectedBytes, `${source}.expectedBytes`);
	const remainingMs =
		value.remainingMs === null ? null : assertNonNegSafeInt(value.remainingMs, `${source}.remainingMs`);
	const remainingObservedAtMs =
		value.remainingObservedAtMs === null
			? null
			: assertNonNegSafeInt(value.remainingObservedAtMs, `${source}.remainingObservedAtMs`);
	const checks = assertEnum(value.checks, HOME_DELIVERY_CHECKS_STATES, `${source}.checks`);
	if (typeof value.safeToStop !== "boolean") throw new Error(`${source}.safeToStop must be a boolean`);
	return {
		kind,
		reasonCode,
		nextStep: value.nextStep,
		receivedBytes,
		expectedBytes,
		remainingMs,
		remainingObservedAtMs,
		checks,
		safeToStop: value.safeToStop,
	};
}

/** Strictly parse and validate a closed versioned `HomeDeliveryRecord` (`delivery.json`). */
function parseHomeDeliveryRecord(value: unknown, source = "delivery.json"): HomeDeliveryRecord {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"version",
			"runId",
			"deliveryId",
			"attempt",
			"sessionId",
			"project",
			"host",
			"attestation",
			"specDigest",
			"limits",
			"deadlineMs",
			"cancelRequested",
			"tokenRef",
			"keyRef",
			"receiptPublicKey",
			"stageDir",
			"bulkSeq",
			"controlSeq",
			"inboxSeq",
			"workSeq",
			"seedRef",
			"finalMetaRef",
			"rootDigest",
			"work",
			"phase",
			"settlementDigest",
			"sealDigest",
			"receipt",
			"status",
			"revision",
		],
		source,
	);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (typeof value.runId !== "string" || !DETACH_RUN_ID_RE.test(value.runId)) {
		throw new Error(`${source}.runId is invalid`);
	}
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	const attempt = assertNonNegSafeInt(value.attempt, `${source}.attempt`);
	const sessionId = assertNullableString(value.sessionId, `${source}.sessionId`, 256);
	const project = parseProjectSnapshot(value.project, `${source}.project`);
	const host = parseHostSnapshot(value.host, `${source}.host`);
	const attestation = parseAttestationSnapshot(value.attestation, `${source}.attestation`);
	if (typeof value.specDigest !== "string" || !SHA256_HEX_RE.test(value.specDigest)) {
		throw new Error(`${source}.specDigest must be a sha256 hex digest`);
	}
	const limits = parseRunLimits(value.limits, `${source}.limits`);
	const deadlineMs = value.deadlineMs === null ? null : assertNonNegSafeInt(value.deadlineMs, `${source}.deadlineMs`);
	if (typeof value.cancelRequested !== "boolean") {
		throw new Error(`${source}.cancelRequested must be a boolean`);
	}
	if (value.tokenRef !== "token.enc") throw new Error(`${source}.tokenRef must be 'token.enc'`);
	if (value.keyRef !== "receipt-key.pem") throw new Error(`${source}.keyRef must be 'receipt-key.pem'`);
	const receiptPublicKey = validateEd25519PublicKeyBase64(value.receiptPublicKey, `${source}.receiptPublicKey`);
	if (value.stageDir !== "stage") throw new Error(`${source}.stageDir must be 'stage'`);
	const bulkSeq = assertNonNegSafeInt(value.bulkSeq, `${source}.bulkSeq`);
	const controlSeq = assertNonNegSafeInt(value.controlSeq, `${source}.controlSeq`);
	const inboxSeq = assertNonNegSafeInt(value.inboxSeq, `${source}.inboxSeq`);
	const workSeq = assertNonNegSafeInt(value.workSeq, `${source}.workSeq`);
	if (value.seedRef !== "stage/seed.enc") throw new Error(`${source}.seedRef must be 'stage/seed.enc'`);
	if (value.finalMetaRef !== null && value.finalMetaRef !== "stage/meta.json") {
		throw new Error(`${source}.finalMetaRef must be 'stage/meta.json' or null`);
	}
	const rootDigest = assertNullableDigest(value.rootDigest, `${source}.rootDigest`);
	const work = parseWorkSnapshot(value.work, `${source}.work`);
	const phase = assertEnum(value.phase, HOME_DELIVERY_PHASES, `${source}.phase`);
	const settlementDigest = assertNullableDigest(value.settlementDigest, `${source}.settlementDigest`);
	const sealDigest = assertNullableDigest(value.sealDigest, `${source}.sealDigest`);
	const receipt = parseReceiptSnapshot(value.receipt, `${source}.receipt`);
	const status = parseStatusSnapshot(value.status, `${source}.status`);
	const revision = assertPositiveSafeInt(value.revision, `${source}.revision`);
	return {
		version: 1,
		runId: value.runId,
		deliveryId: value.deliveryId,
		attempt,
		sessionId,
		project,
		host,
		attestation,
		specDigest: value.specDigest,
		limits,
		deadlineMs,
		cancelRequested: value.cancelRequested,
		tokenRef: "token.enc",
		keyRef: "receipt-key.pem",
		receiptPublicKey,
		stageDir: "stage",
		bulkSeq,
		controlSeq,
		inboxSeq,
		workSeq,
		seedRef: "stage/seed.enc",
		finalMetaRef: value.finalMetaRef,
		rootDigest,
		work,
		phase,
		settlementDigest,
		sealDigest,
		receipt,
		status,
		revision,
	};
}

function parseRecoverySeed(value: unknown, source = "seed.enc"): HomeRecoverySeed {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"version",
			"runId",
			"deliveryId",
			"attempt",
			"sessionId",
			"agentId",
			"role",
			"requestOrigin",
			"connectionId",
			"runtimeId",
			"wireModelId",
			"startedAt",
			"cwd",
			"limits",
			"deadlineMs",
			"cancelRequested",
			"resultContractKind",
			"checkIds",
			"baseline",
			"parentRunId",
			"settingsFingerprint",
			"permitDigest",
			"envelopeDigest",
		],
		source,
	);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (typeof value.runId !== "string" || !DETACH_RUN_ID_RE.test(value.runId)) {
		throw new Error(`${source}.runId is invalid`);
	}
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	if (!Array.isArray(value.checkIds) || !value.checkIds.every((item) => typeof item === "string" && item.length > 0)) {
		throw new Error(`${source}.checkIds must be an array of non-empty strings`);
	}
	if (typeof value.cancelRequested !== "boolean") throw new Error(`${source}.cancelRequested must be a boolean`);
	if (typeof value.settingsFingerprint !== "string" || !SHA256_HEX_RE.test(value.settingsFingerprint)) {
		throw new Error(`${source}.settingsFingerprint must be a sha256 hex digest`);
	}
	if (typeof value.permitDigest !== "string" || !SHA256_HEX_RE.test(value.permitDigest)) {
		throw new Error(`${source}.permitDigest must be a sha256 hex digest`);
	}
	if (typeof value.envelopeDigest !== "string" || !SHA256_HEX_RE.test(value.envelopeDigest)) {
		throw new Error(`${source}.envelopeDigest must be a sha256 hex digest`);
	}
	return {
		version: 1,
		runId: value.runId,
		deliveryId: value.deliveryId,
		attempt: assertNonNegSafeInt(value.attempt, `${source}.attempt`),
		sessionId: assertNullableString(value.sessionId, `${source}.sessionId`, 256),
		agentId: assertNonEmptyString(value.agentId, `${source}.agentId`, 256),
		role: assertNullableString(value.role, `${source}.role`, 64),
		requestOrigin: assertNullableString(value.requestOrigin, `${source}.requestOrigin`, 64),
		connectionId: assertNonEmptyString(value.connectionId, `${source}.connectionId`, 256),
		runtimeId: assertNonEmptyString(value.runtimeId, `${source}.runtimeId`, 256),
		wireModelId: assertNonEmptyString(value.wireModelId, `${source}.wireModelId`, 256),
		startedAt: assertNonEmptyString(value.startedAt, `${source}.startedAt`, 64),
		cwd: assertNonEmptyString(value.cwd, `${source}.cwd`, 2048),
		limits: parseRunLimits(value.limits, `${source}.limits`),
		deadlineMs: value.deadlineMs === null ? null : assertNonNegSafeInt(value.deadlineMs, `${source}.deadlineMs`),
		cancelRequested: value.cancelRequested,
		resultContractKind: assertNullableString(value.resultContractKind, `${source}.resultContractKind`, 128),
		checkIds: [...value.checkIds],
		baseline: assertNullableString(value.baseline, `${source}.baseline`, 128),
		parentRunId: assertNullableString(value.parentRunId, `${source}.parentRunId`, 128),
		settingsFingerprint: value.settingsFingerprint,
		permitDigest: value.permitDigest,
		envelopeDigest: value.envelopeDigest,
	};
}

function parseWorkReturnSidecar(value: unknown, source = "return.enc"): HomeWorkReturnSidecar {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["version", "runId", "deliveryId", "policy", "taskWorktree"], source);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (typeof value.runId !== "string" || !DETACH_RUN_ID_RE.test(value.runId)) {
		throw new Error(`${source}.runId is invalid`);
	}
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	const policy = validateWorkReturnPolicy(value.policy, `${source}.policy`);
	if (!isRecord(value.taskWorktree)) throw new Error(`${source}.taskWorktree must be an object`);
	assertExactKeys(
		value.taskWorktree,
		["root", "runId", "path", "branch", "base", "ownerToken"],
		`${source}.taskWorktree`,
	);
	return {
		version: 1,
		runId: value.runId,
		deliveryId: value.deliveryId,
		policy,
		taskWorktree: {
			root: assertNonEmptyString(value.taskWorktree.root, `${source}.taskWorktree.root`, 2048),
			runId: assertNonEmptyString(value.taskWorktree.runId, `${source}.taskWorktree.runId`, 128),
			path: assertNonEmptyString(value.taskWorktree.path, `${source}.taskWorktree.path`, 2048),
			branch: assertNonEmptyString(value.taskWorktree.branch, `${source}.taskWorktree.branch`, 256),
			base: assertNonEmptyString(value.taskWorktree.base, `${source}.taskWorktree.base`, 128),
			ownerToken: assertNonEmptyString(value.taskWorktree.ownerToken, `${source}.taskWorktree.ownerToken`, 256),
		},
	};
}

/** Read and validate `runs/<runId>/delivery.json`, returning null if absent. Throws on corruption. */
export function readHomeDeliveryRecord(stateDir: string, runId: string): HomeDeliveryRecord | null {
	const paths = homeDeliveryPaths(stateDir, runId);
	if (!existsSync(paths.deliveryPath)) return null;
	const raw = readOwnedRegularFileSync(paths.deliveryPath).toString("utf8").trim();
	const parsed = parseStrictJsonObject(raw, "delivery.json");
	const record = parseHomeDeliveryRecord(parsed, "delivery.json");
	if (record.runId !== runId) {
		throw new Error(`delivery.json runId '${record.runId}' disagrees with directory runId '${runId}'`);
	}
	return record;
}

/** Atomically persist a validated `HomeDeliveryRecord` to `runs/<runId>/delivery.json` with fsync + dir fsync. */
function writeHomeDeliveryRecord(
	stateDir: string,
	record: HomeDeliveryRecord,
	opts?: HomeDeliveryOptions,
	faultPrefix = "delivery.sync",
): HomeDeliveryRecord {
	const validated = parseHomeDeliveryRecord(record, "delivery.json");
	const paths = homeDeliveryPaths(stateDir, validated.runId);
	const io = resolveHomeDeliveryIo(opts?.io);
	const json = `${JSON.stringify(validated, null, "\t")}\n`;
	writeAtomicHomeFileSync(paths.deliveryPath, json, io, opts?.fault, faultPrefix);
	return validated;
}

/** Read, mutate, bump `revision`, and durably persist `runs/<runId>/delivery.json`. */
export function updateHomeDeliveryRecord(
	stateDir: string,
	runId: string,
	updater: (current: HomeDeliveryRecord) => HomeDeliveryRecord,
	opts?: HomeDeliveryOptions,
	faultPrefix = "delivery.sync",
): HomeDeliveryRecord {
	const current = readHomeDeliveryRecord(stateDir, runId);
	if (current === null) {
		throw new Error(`home delivery record missing for run '${runId}'`);
	}
	const next = updater(current);
	const withRevision: HomeDeliveryRecord = {
		...next,
		runId: current.runId,
		deliveryId: current.deliveryId,
		revision: current.revision + 1,
	};
	return writeHomeDeliveryRecord(stateDir, withRevision, opts, faultPrefix);
}

/** Persist the encrypted whitelisted recovery seed to `runs/<runId>/stage/seed.enc`. */
function writeHomeRecoverySeed(input: {
	stateDir: string;
	privateKeyPem: string;
	seed: HomeRecoverySeed;
	opts?: HomeDeliveryOptions;
}): void {
	const validated = parseRecoverySeed(input.seed, "seed.enc");
	const paths = homeDeliveryPaths(input.stateDir, validated.runId);
	const io = resolveHomeDeliveryIo(input.opts?.io);
	ensureOwnedPrivateDirSync(paths.stageDir, io);
	const encrypted = encryptHomeSidecar({
		privateKeyPem: input.privateKeyPem,
		runId: validated.runId,
		deliveryId: validated.deliveryId,
		purpose: HOME_SEED_PURPOSE,
		aadKind: "seed",
		plaintext: JSON.stringify(validated),
	});
	writeAtomicHomeFileSync(paths.seedPath, encrypted, io, input.opts?.fault, "seed.sync");
}

/** Read and decrypt `runs/<runId>/stage/seed.enc`. */
export function readHomeRecoverySeed(
	stateDir: string,
	runId: string,
	deliveryId: string,
	privateKeyPem?: string,
): HomeRecoverySeed {
	const paths = homeDeliveryPaths(stateDir, runId);
	const pem = privateKeyPem ?? readHomeReceiptPrivateKeyPem(stateDir, runId);
	const wrappedText = readOwnedRegularFileSync(paths.seedPath).toString("utf8");
	const plain = decryptHomeSidecar({
		privateKeyPem: pem,
		runId,
		deliveryId,
		purpose: HOME_SEED_PURPOSE,
		aadKind: "seed",
		wrappedText,
	}).toString("utf8");
	const parsed = parseStrictJsonObject(plain, "seed.enc");
	const seed = parseRecoverySeed(parsed, "seed.enc");
	if (seed.runId !== runId || seed.deliveryId !== deliveryId) {
		throw new Error("seed.enc identity mismatch");
	}
	return seed;
}

/** Persist the encrypted immutable work-return policy & worktree identity to `runs/<runId>/stage/return.enc`. */
function writeHomeWorkReturnSidecar(input: {
	stateDir: string;
	privateKeyPem: string;
	sidecar: HomeWorkReturnSidecar;
	opts?: HomeDeliveryOptions;
}): void {
	const validated = parseWorkReturnSidecar(input.sidecar, "return.enc");
	const paths = homeDeliveryPaths(input.stateDir, validated.runId);
	const io = resolveHomeDeliveryIo(input.opts?.io);
	ensureOwnedPrivateDirSync(paths.stageDir, io);
	const encrypted = encryptHomeSidecar({
		privateKeyPem: input.privateKeyPem,
		runId: validated.runId,
		deliveryId: validated.deliveryId,
		purpose: HOME_RETURN_PURPOSE,
		aadKind: "return",
		plaintext: JSON.stringify(validated),
	});
	writeAtomicHomeFileSync(paths.returnPath, encrypted, io, input.opts?.fault, "return.sync");
}

/** Read and decrypt `runs/<runId>/stage/return.enc`, returning null if absent. */
export function readHomeWorkReturnSidecar(
	stateDir: string,
	runId: string,
	deliveryId: string,
	privateKeyPem?: string,
): HomeWorkReturnSidecar | null {
	const paths = homeDeliveryPaths(stateDir, runId);
	if (!existsSync(paths.returnPath)) return null;
	const pem = privateKeyPem ?? readHomeReceiptPrivateKeyPem(stateDir, runId);
	const wrappedText = readOwnedRegularFileSync(paths.returnPath).toString("utf8");
	const plain = decryptHomeSidecar({
		privateKeyPem: pem,
		runId,
		deliveryId,
		purpose: HOME_RETURN_PURPOSE,
		aadKind: "return",
		wrappedText,
	}).toString("utf8");
	const parsed = parseStrictJsonObject(plain, "return.enc");
	const sidecar = parseWorkReturnSidecar(parsed, "return.enc");
	if (sidecar.runId !== runId || sidecar.deliveryId !== deliveryId) {
		throw new Error("return.enc identity mismatch");
	}
	return sidecar;
}

/**
 * Initialize all pre-admission durable home state for a new v1 SSH delivery:
 * 0700 run/stage directories, exclusive 0600 `receipt-key.pem`, wrapped
 * `token.enc`, encrypted `stage/seed.enc`, optional `stage/return.enc`, and
 * `delivery.json` in `prepared` phase.
 */
export function initializeHomeDelivery(input: {
	stateDir: string;
	privateKeyPem: string;
	wrappedToken: string;
	record: HomeDeliveryRecord;
	seed: HomeRecoverySeed;
	workReturn?: HomeWorkReturnSidecar;
	opts?: HomeDeliveryOptions;
}): HomeDeliveryRecord {
	const io = resolveHomeDeliveryIo(input.opts?.io);
	const paths = homeDeliveryPaths(input.stateDir, input.record.runId);
	ensureOwnedPrivateDirSync(paths.runDir, io);
	ensureOwnedPrivateDirSync(paths.stageDir, io);
	ensureOwnedPrivateDirSync(paths.deliveryStageDir(input.record.deliveryId), io);

	writeExclusiveHomeFileSync(paths.receiptKeyPath, input.privateKeyPem, io, input.opts?.fault, "key.sync");
	writeAtomicHomeFileSync(paths.tokenPath, input.wrappedToken, io, input.opts?.fault, "token.sync");
	writeHomeRecoverySeed({
		stateDir: input.stateDir,
		privateKeyPem: input.privateKeyPem,
		seed: input.seed,
		...(input.opts !== undefined ? { opts: input.opts } : {}),
	});
	if (input.workReturn !== undefined) {
		writeHomeWorkReturnSidecar({
			stateDir: input.stateDir,
			privateKeyPem: input.privateKeyPem,
			sidecar: input.workReturn,
			...(input.opts !== undefined ? { opts: input.opts } : {}),
		});
	}
	return writeHomeDeliveryRecord(input.stateDir, input.record, input.opts, "delivery.sync");
}

function parseClaimRecord(value: unknown, source = "recovery.claim"): DeliveryClaimRecord {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		["version", "runId", "deliveryId", "pid", "host", "env", "bootId", "pidNs", "birthToken", "nonce", "acquiredAtMs"],
		source,
	);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (typeof value.runId !== "string" || !DETACH_RUN_ID_RE.test(value.runId)) {
		throw new Error(`${source}.runId is invalid`);
	}
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	const pid = assertPositiveSafeInt(value.pid, `${source}.pid`);
	const host = assertNonEmptyString(value.host, `${source}.host`, 256);
	const env = assertNonEmptyString(value.env, `${source}.env`, 64);
	const bootId = assertNullableString(value.bootId, `${source}.bootId`, 128);
	const pidNs = assertNullableString(value.pidNs, `${source}.pidNs`, 128);
	const birthToken = assertNullableString(value.birthToken, `${source}.birthToken`, 128);
	if (typeof value.nonce !== "string" || !NONCE_HEX_RE.test(value.nonce)) {
		throw new Error(`${source}.nonce must be a 32-char hex nonce`);
	}
	const acquiredAtMs = assertNonNegSafeInt(value.acquiredAtMs, `${source}.acquiredAtMs`);
	return {
		version: 1,
		runId: value.runId,
		deliveryId: value.deliveryId,
		pid,
		host,
		env,
		bootId,
		pidNs,
		birthToken,
		nonce: value.nonce,
		acquiredAtMs,
	};
}

function readClaimFileSync(claimPath: string): DeliveryClaimRecord | null {
	if (!existsSync(claimPath)) return null;
	const raw = readOwnedRegularFileSync(claimPath).toString("utf8").trim();
	const parsed = parseStrictJsonObject(raw, "recovery.claim");
	return parseClaimRecord(parsed, "recovery.claim");
}

function claimOwnerIsProvenDead(claim: DeliveryClaimRecord): boolean {
	const identity: OwnerIdentity = {
		host: claim.host,
		env: claim.env,
		pid: claim.pid,
		birthToken: claim.birthToken,
		pidNs: claim.pidNs,
		bootId: claim.bootId,
	};
	const state = ownerState(identity);
	if (state === "gone") return true;
	if (state === "unknown") return false;
	const alive = processIdentityAlive({ host: claim.host, pid: claim.pid, birthToken: claim.birthToken });
	return alive === false;
}

/**
 * Acquire the exclusive `runs/<runId>/recovery.claim` under `withStateFileLockSync`.
 * Reclaims ONLY when the recorded owner is proven dead and its nonce matches on re-read;
 * unknown identity or corrupt claim is treated as busy (never stolen by TTL or mtime).
 */
export function acquireDeliveryClaim(input: {
	stateDir: string;
	runId: string;
	deliveryId: string;
	opts?: HomeDeliveryOptions;
}): AcquireDeliveryClaimResult {
	if (!DELIVERY_ID_RE.test(input.deliveryId)) {
		throw new Error("acquireDeliveryClaim: invalid deliveryId");
	}
	const paths = homeDeliveryPaths(input.stateDir, input.runId);
	const io = resolveHomeDeliveryIo(input.opts?.io);
	const nowMs = Math.max(0, Math.floor(input.opts?.clock?.wallNowMs() ?? Date.now()));
	ensureOwnedPrivateDirSync(paths.runDir, io);
	const canonicalClaimPath = resolve(paths.claimPath);

	if (activeInProcessClaims.has(canonicalClaimPath)) {
		let holder: DeliveryClaimRecord | null = null;
		try {
			holder = readClaimFileSync(paths.claimPath);
		} catch {
			holder = null;
		}
		return { acquired: false, reason: "in-process", holder };
	}

	return withStateFileLockSync(
		paths.claimPath,
		() => {
			if (activeInProcessClaims.has(canonicalClaimPath)) {
				return { acquired: false, reason: "in-process", holder: null };
			}
			const self = ownerIdentity();
			const nonce = randomBytes(16).toString("hex");
			const record: DeliveryClaimRecord = {
				version: 1,
				runId: input.runId,
				deliveryId: input.deliveryId,
				pid: self.pid,
				host: self.host,
				env: self.env ?? process.platform,
				bootId: self.bootId,
				pidNs: self.pidNs,
				birthToken: self.birthToken,
				nonce,
				acquiredAtMs: nowMs,
			};
			const payload = `${canonicalDeliveryJson(record)}\n`;

			const tryCreate = (): boolean => {
				try {
					writeExclusiveHomeFileSync(paths.claimPath, payload, io, input.opts?.fault, "claim.create");
					return true;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
					throw error;
				}
			};

			if (!tryCreate()) {
				let existing: DeliveryClaimRecord | null;
				try {
					existing = readClaimFileSync(paths.claimPath);
				} catch {
					return { acquired: false, reason: "corrupt", holder: null };
				}
				if (existing === null) {
					if (!tryCreate()) return { acquired: false, reason: "busy", holder: null };
				} else {
					if (!claimOwnerIsProvenDead(existing)) {
						return { acquired: false, reason: "busy", holder: existing };
					}
					// Re-read to confirm nonce still matches before unlinking a dead owner's claim.
					let reRead: DeliveryClaimRecord | null;
					try {
						reRead = readClaimFileSync(paths.claimPath);
					} catch {
						return { acquired: false, reason: "corrupt", holder: null };
					}
					if (reRead === null || reRead.nonce !== existing.nonce) {
						return { acquired: false, reason: "busy", holder: reRead };
					}
					input.opts?.fault?.("claim.reclaim", { runId: input.runId, previousNonce: existing.nonce });
					io.unlinkSync(paths.claimPath);
					io.fsyncDirSync(paths.runDir);
					if (!tryCreate()) {
						return { acquired: false, reason: "busy", holder: null };
					}
				}
			}

			activeInProcessClaims.set(canonicalClaimPath, nonce);
			return {
				acquired: true,
				claim: {
					stateDir: input.stateDir,
					runId: input.runId,
					deliveryId: input.deliveryId,
					claimPath: paths.claimPath,
					nonce,
					record,
				},
			};
		},
		{ note: `ssh-delivery-claim:${input.runId}` },
	);
}

/** Verify this process still holds `claim` on disk with matching nonce and delivery identity. */
export function verifyDeliveryClaim(claim: DeliveryClaimHandle): boolean {
	const canonicalClaimPath = resolve(claim.claimPath);
	if (activeInProcessClaims.get(canonicalClaimPath) !== claim.nonce) return false;
	try {
		const onDisk = readClaimFileSync(claim.claimPath);
		return (
			onDisk !== null &&
			onDisk.nonce === claim.nonce &&
			onDisk.runId === claim.runId &&
			onDisk.deliveryId === claim.deliveryId &&
			onDisk.pid === process.pid
		);
	} catch {
		return false;
	}
}

/** Release `claim` only when on-disk nonce still matches our own handle. */
export function releaseDeliveryClaim(claim: DeliveryClaimHandle, opts?: HomeDeliveryOptions): void {
	const io = resolveHomeDeliveryIo(opts?.io);
	const canonicalClaimPath = resolve(claim.claimPath);
	try {
		withStateFileLockSync(
			claim.claimPath,
			() => {
				try {
					const onDisk = readClaimFileSync(claim.claimPath);
					if (onDisk !== null && onDisk.nonce === claim.nonce) {
						opts?.fault?.("claim.release", { runId: claim.runId, nonce: claim.nonce });
						io.unlinkSync(claim.claimPath);
						io.fsyncDirSync(dirname(claim.claimPath));
					}
				} catch {
					// Claim file already gone or unreadable.
				}
			},
			{ note: `ssh-delivery-release:${claim.runId}` },
		);
	} finally {
		if (activeInProcessClaims.get(canonicalClaimPath) === claim.nonce) {
			activeInProcessClaims.delete(canonicalClaimPath);
		}
	}
}

/**
 * Enumerate all `<stateDir>/runs/<runId>/delivery.json` records (including corrupt
 * ones) so startup recovery reserves their run IDs before legacy orphan cleanup.
 */
export function listHomeDeliveries(stateDir: string): DiscoveredHomeDelivery[] {
	const runsDir = join(stateDir, "runs");
	if (!existsSync(runsDir)) return [];
	let entries: string[];
	try {
		assertOwnedHomeDir(runsDir);
		entries = readdirSync(runsDir).sort();
	} catch {
		return [];
	}
	const discovered: DiscoveredHomeDelivery[] = [];
	for (const name of entries) {
		if (!DETACH_RUN_ID_RE.test(name)) continue;
		const runDir = join(runsDir, name);
		try {
			const stat = lstatSync(runDir);
			if (!stat.isDirectory()) continue;
		} catch {
			continue;
		}
		const deliveryPath = join(runDir, "delivery.json");
		const hasDeliveryMarkers =
			existsSync(deliveryPath) ||
			existsSync(join(runDir, "receipt-key.pem")) ||
			existsSync(join(runDir, "token.enc")) ||
			existsSync(join(runDir, "recovery.claim"));
		if (!hasDeliveryMarkers) continue;
		if (!existsSync(deliveryPath)) {
			discovered.push({
				runId: name,
				deliveryPath,
				record: null,
				corruptReason: "delivery markers exist without delivery.json",
			});
			continue;
		}
		try {
			const record = readHomeDeliveryRecord(stateDir, name);
			discovered.push({
				runId: name,
				deliveryPath,
				record,
				corruptReason: record === null ? "delivery.json disappeared during scan" : null,
			});
		} catch (error) {
			discovered.push({
				runId: name,
				deliveryPath,
				record: null,
				corruptReason: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return discovered;
}
