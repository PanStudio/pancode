// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Local sealed-telemetry read-back verification, Ed25519 home receipt signing,
 * and durable receipt outbox delivery for Single-Host SSH Recovery v1 (#41).
 *
 * Deletion authority NEVER rests on an in-memory flag or stream EOF: every
 * receipt is signed ONLY after reading the sealed telemetry journal,
 * `sealed.json`, `bundle.json`, and unique `run.settled` binding directly from
 * disk through the public telemetry barrel (`../telemetry/index.js`).
 */

import { lstatSync, readFileSync } from "node:fs";
import { telemetrySealMarkerPath } from "../../core/telemetry/paths.js";
import { isRecord } from "../../core/type-guards.js";
import {
	type AttachHandshakeRequest,
	DELIVERY_ID_RE,
	deriveDeliveryKeys,
	parseReceiptConfirmedResponse,
	parseStrictJsonObject,
	type ReceiptConfirmedResponse,
	SHA256_HEX_RE,
	signHomeReceipt,
	verifyReceiptConfirmMac,
} from "../../lib/worker-wire/delivery-codec.js";
import { DETACH_RUN_ID_RE } from "../../lib/worker-wire/spec-contract.js";
import {
	readRunJournalRecords,
	readVerifiedRun,
	type SettledRunRecord,
	telemetryBundlePath,
	telemetryJournalPath,
	telemetryRunDirectory,
} from "../telemetry/index.js";
import {
	type DeliveryClaimHandle,
	type HomeDeliveryOptions,
	type HomeDeliveryPhase,
	type HomeDeliveryRecord,
	homeDeliveryPaths,
	readHomeDeliveryRecord,
	readHomeReceiptPrivateKeyPem,
	readOwnedRegularFileSync,
	unwrapHomeToken,
	updateHomeDeliveryRecord,
	verifyDeliveryClaim,
} from "./delivery-state.js";
import { type DeliveryStatusProjection, projectDeliveryStatus, syncDeliveryStatusSnapshot } from "./delivery-status.js";

export type VerifyLocalSealedDeliveryResult =
	| {
			ok: true;
			settlementDigest: string;
			sealDigest: string;
			rootDigest: string;
			deliveryId: string;
			verifiedRun: SettledRunRecord;
	  }
	| {
			ok: false;
			reason: string;
	  };

export type BuildSignedHomeReceiptResult =
	| {
			ok: true;
			request: Extract<AttachHandshakeRequest, { type: "receipt" }>;
			verification: Extract<VerifyLocalSealedDeliveryResult, { ok: true }>;
	  }
	| {
			ok: false;
			reason: string;
	  };

export type SendHomeReceiptFn = (
	frame: Extract<AttachHandshakeRequest, { type: "receipt" }>,
) => Promise<ReceiptConfirmedResponse | unknown>;

export interface DeliverSignedHomeReceiptInput {
	stateDir: string;
	runId: string;
	sendReceipt: SendHomeReceiptFn;
	claim?: DeliveryClaimHandle;
	otherActiveJobsOnHost?: ReadonlyArray<string> | null;
	opts?: HomeDeliveryOptions;
}

export type DeliverSignedHomeReceiptResult =
	| {
			ok: true;
			delivery: HomeDeliveryRecord;
			status: DeliveryStatusProjection;
	  }
	| {
			ok: false;
			phase: HomeDeliveryPhase | null;
			reason: string;
	  };

function readRegularJsonFile(filePath: string, label: string): Record<string, unknown> | null {
	try {
		const stat = lstatSync(filePath);
		if (!stat.isFile()) return null;
		const text = readFileSync(filePath, "utf8").trim();
		return parseStrictJsonObject(text, label);
	} catch {
		return null;
	}
}

/**
 * Re-read and verify the locally sealed telemetry run strictly from disk:
 *   1. `readVerifiedRun` verifies the full journal hash chain, segments, objects, and seal.
 *   2. `journal.jsonl`, `sealed.json`, and `bundle.json` exist as regular files and agree on scope, recordId, and head.
 *   3. `run.settled` is unique in the journal and carries matching `deliveryId` and the sole declared
 *      `ssh-delivery` R7 hash matching `expectedRootDigest`.
 *   4. The referenced `run-result` object is resolved and present on disk.
 */
export function verifyLocalSealedDelivery(
	stateDir: string,
	runId: string,
	expectedDeliveryId: string,
	expectedRootDigest: string,
): VerifyLocalSealedDeliveryResult {
	if (!DETACH_RUN_ID_RE.test(runId)) {
		return { ok: false, reason: "invalid runId" };
	}
	if (!DELIVERY_ID_RE.test(expectedDeliveryId)) {
		return { ok: false, reason: "invalid expectedDeliveryId" };
	}
	if (!SHA256_HEX_RE.test(expectedRootDigest)) {
		return { ok: false, reason: "invalid expectedRootDigest" };
	}

	const verifiedRun = readVerifiedRun(stateDir, runId);
	const sealVerdict = verifiedRun?.seal ?? null;
	if (verifiedRun === null || sealVerdict === null || sealVerdict.status !== "verified") {
		return { ok: false, reason: "run telemetry is missing, unsettled, or seal failed verification on disk" };
	}
	const verifiedSeal = sealVerdict.seal;
	if (verifiedRun.result?.state !== "resolved") {
		return { ok: false, reason: "run-result object is missing from verified telemetry scope" };
	}

	const runDir = telemetryRunDirectory(stateDir, runId);
	const journalPath = telemetryJournalPath(runDir);
	const sealMarkerPath = telemetrySealMarkerPath(runDir);
	const bundlePath = telemetryBundlePath(runDir);

	try {
		if (!lstatSync(journalPath).isFile()) {
			return { ok: false, reason: "telemetry journal.jsonl is missing or not a regular file" };
		}
	} catch {
		return { ok: false, reason: "telemetry journal.jsonl is missing on disk" };
	}

	const markerObj = readRegularJsonFile(sealMarkerPath, "sealed.json");
	if (
		markerObj === null ||
		markerObj.format !== "pancode.telemetry.seal-marker" ||
		markerObj.version !== 1 ||
		!isRecord(markerObj.scope) ||
		markerObj.scope.kind !== "run" ||
		markerObj.scope.id !== runId ||
		!isRecord(markerObj.seal) ||
		markerObj.seal.recordId !== verifiedSeal.recordId ||
		markerObj.seal.head !== verifiedSeal.head
	) {
		return { ok: false, reason: "telemetry sealed.json is missing or disagrees with verified seal" };
	}

	const bundleObj = readRegularJsonFile(bundlePath, "bundle.json");
	if (
		bundleObj === null ||
		bundleObj.format !== "pancode.telemetry.bundle" ||
		bundleObj.version !== 1 ||
		!isRecord(bundleObj.scope) ||
		bundleObj.scope.kind !== "run" ||
		bundleObj.scope.id !== runId ||
		!isRecord(bundleObj.seal) ||
		bundleObj.seal.recordId !== verifiedSeal.recordId ||
		bundleObj.seal.head !== verifiedSeal.head
	) {
		return { ok: false, reason: "telemetry bundle.json is missing or disagrees with verified seal" };
	}

	const records = readRunJournalRecords(stateDir, runId);
	const settledRecords = records.filter((rec) => rec.k === "run.settled");
	if (settledRecords.length !== 1) {
		return {
			ok: false,
			reason: `expected exactly 1 run.settled record in journal, found ${settledRecords.length}`,
		};
	}
	const sealedRecords = records.filter((rec) => rec.k === "run.sealed" && rec.id === verifiedSeal.recordId);
	if (sealedRecords.length !== 1) {
		return { ok: false, reason: "verified run.sealed record is missing or duplicated in journal" };
	}

	if (verifiedRun.settled.deliveryId !== expectedDeliveryId) {
		return {
			ok: false,
			reason: `run.settled deliveryId '${String(verifiedRun.settled.deliveryId)}' disagrees with expected '${expectedDeliveryId}'`,
		};
	}

	const deliveryHashes = verifiedRun.settled.hashes.filter((entry) => entry.subject === "ssh-delivery");
	if (deliveryHashes.length !== 1) {
		return {
			ok: false,
			reason: `expected exactly 1 ssh-delivery R7 hash in run.settled, found ${deliveryHashes.length}`,
		};
	}
	const rootHash = deliveryHashes[0];
	if (
		rootHash === undefined ||
		rootHash.field !== "delivery.rootDigest" ||
		rootHash.label !== "commitment" ||
		rootHash.function !== "sha256" ||
		rootHash.canonicalization !== "json-sorted-v1" ||
		rootHash.hash !== expectedRootDigest
	) {
		return {
			ok: false,
			reason: "run.settled ssh-delivery R7 hash disagrees with expected rootDigest",
		};
	}

	return {
		ok: true,
		settlementDigest: verifiedRun.settled.digest,
		sealDigest: verifiedSeal.head,
		rootDigest: expectedRootDigest,
		deliveryId: expectedDeliveryId,
		verifiedRun,
	};
}

/**
 * Re-verify the local seal on disk FIRST, then sign canonical
 * `J({ kind: "home", deliveryId, root })` with `runs/<runId>/receipt-key.pem`
 * and construct the exact `AttachHandshakeRequest` (`type: "receipt"`).
 */
function buildSignedHomeReceipt(
	stateDir: string,
	runId: string,
	delivery: HomeDeliveryRecord,
): BuildSignedHomeReceiptResult {
	if (delivery.runId !== runId) {
		return { ok: false, reason: "delivery record runId disagrees with requested runId" };
	}
	if (delivery.rootDigest === null) {
		return { ok: false, reason: "cannot sign home receipt before rootDigest is verified" };
	}
	const verification = verifyLocalSealedDelivery(stateDir, runId, delivery.deliveryId, delivery.rootDigest);
	if (!verification.ok) {
		return { ok: false, reason: `local seal verification failed before signing: ${verification.reason}` };
	}

	let privateKeyPem: string;
	let token: string;
	try {
		const paths = homeDeliveryPaths(stateDir, runId);
		privateKeyPem = readHomeReceiptPrivateKeyPem(stateDir, runId);
		const wrappedText = readOwnedRegularFileSync(paths.tokenPath).toString("utf8");
		token = unwrapHomeToken({ privateKeyPem, runId, deliveryId: delivery.deliveryId, wrappedText });
	} catch (error) {
		return {
			ok: false,
			reason: `cannot load home receipt credentials: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	const receiptPayload = {
		kind: "home" as const,
		deliveryId: delivery.deliveryId,
		root: verification.rootDigest,
	};
	const signature = signHomeReceipt(privateKeyPem, receiptPayload);
	return {
		ok: true,
		request: {
			type: "receipt",
			runId,
			deliveryId: delivery.deliveryId,
			token,
			receipt: receiptPayload,
			signature,
		},
		verification,
	};
}

/**
 * Durable signed home receipt outbox:
 *   1. Verifies local seal strictly from disk and gates on complete work staging.
 *   2. Persists `phase: "receipt-pending"` durably BEFORE sending over SSH.
 *   3. Verifies authenticated `receipt_confirmed` MAC matching `deliveryId` and `rootDigest`.
 *   4. ONLY THEN persists `phase: "confirmed"` and projects honest `safeToStop` status.
 *
 * Fully idempotent on crash/retry from `sealed` or `receipt-pending`.
 */
export async function deliverSignedHomeReceipt(
	input: DeliverSignedHomeReceiptInput,
): Promise<DeliverSignedHomeReceiptResult> {
	const { stateDir, runId, sendReceipt, claim, otherActiveJobsOnHost, opts } = input;
	if (claim !== undefined && !verifyDeliveryClaim(claim)) {
		return { ok: false, phase: null, reason: "delivery claim is no longer held by this process" };
	}

	const current = readHomeDeliveryRecord(stateDir, runId);
	if (current === null) {
		return { ok: false, phase: null, reason: `home delivery record missing for run '${runId}'` };
	}
	if (current.phase === "conflict" || current.phase === "expired") {
		return { ok: false, phase: current.phase, reason: `delivery is in terminal '${current.phase}' state` };
	}
	if (current.work.state === "awaiting") {
		return { ok: false, phase: current.phase, reason: "cannot send deletion receipt while work staging is incomplete" };
	}

	opts?.fault?.("seal.readback", { runId, deliveryId: current.deliveryId });
	const built = buildSignedHomeReceipt(stateDir, runId, current);
	if (!built.ok) {
		return { ok: false, phase: current.phase, reason: built.reason };
	}
	opts?.fault?.("receipt.sign", { runId, deliveryId: current.deliveryId, root: built.verification.rootDigest });

	// Persist `receipt-pending` durably BEFORE sending the receipt across SSH.
	const pendingDelivery = updateHomeDeliveryRecord(
		stateDir,
		runId,
		(record) => {
			const next: HomeDeliveryRecord = {
				...record,
				phase: "receipt-pending",
				settlementDigest: built.verification.settlementDigest,
				sealDigest: built.verification.sealDigest,
				receipt: {
					state: "pending",
					root: built.verification.rootDigest,
					confirmedAtMs: null,
				},
			};
			const { snapshot } = syncDeliveryStatusSnapshot(next, {
				...(otherActiveJobsOnHost !== undefined ? { otherActiveJobsOnHost } : {}),
			});
			return { ...next, status: snapshot };
		},
		opts,
		"receipt.pending",
	);

	let rawReply: unknown;
	try {
		opts?.fault?.("receipt.send", { runId, deliveryId: pendingDelivery.deliveryId });
		rawReply = await sendReceipt(built.request);
	} catch (error) {
		return {
			ok: false,
			phase: "receipt-pending",
			reason: `receipt delivery failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	opts?.fault?.("receipt.reply", { runId, deliveryId: pendingDelivery.deliveryId });
	let confirmed: ReceiptConfirmedResponse;
	try {
		confirmed = parseReceiptConfirmedResponse(rawReply, "receipt_confirmed");
	} catch (error) {
		return {
			ok: false,
			phase: "receipt-pending",
			reason: `malformed receipt confirmation: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	const keys = deriveDeliveryKeys(built.request.token, pendingDelivery.deliveryId);
	if (
		confirmed.deliveryId !== pendingDelivery.deliveryId ||
		confirmed.root !== built.verification.rootDigest ||
		!verifyReceiptConfirmMac(keys.metaMac, confirmed)
	) {
		return {
			ok: false,
			phase: "receipt-pending",
			reason: "receipt confirmation MAC or identity verification failed",
		};
	}

	const confirmedAtMs = Math.max(0, Math.floor(opts?.clock?.wallNowMs() ?? Date.now()));
	const confirmedDelivery = updateHomeDeliveryRecord(
		stateDir,
		runId,
		(record) => {
			const next: HomeDeliveryRecord = {
				...record,
				phase: "confirmed",
				settlementDigest: built.verification.settlementDigest,
				sealDigest: built.verification.sealDigest,
				receipt: {
					state: "confirmed",
					root: built.verification.rootDigest,
					confirmedAtMs,
				},
			};
			const { snapshot } = syncDeliveryStatusSnapshot(next, {
				...(otherActiveJobsOnHost !== undefined ? { otherActiveJobsOnHost } : {}),
			});
			return { ...next, status: snapshot };
		},
		opts,
		"receipt.homeSync",
	);

	return {
		ok: true,
		delivery: confirmedDelivery,
		status: projectDeliveryStatus(confirmedDelivery, {
			...(otherActiveJobsOnHost !== undefined ? { otherActiveJobsOnHost } : {}),
		}),
	};
}
