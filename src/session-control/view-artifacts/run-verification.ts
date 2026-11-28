// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { RunTelemetryV1 } from "../../core/telemetry/dto.js";
import {
	formatTrustSummaryLine,
	trustStateWord,
	unexecutedHostChecksClause,
} from "../../domains/evidence/trust-projection.js";
import type { CanonicalTrustStatus, TrustStatusAxis } from "../../domains/evidence/trust-status.js";
import { inspectRunTrustStatus, TRUST_STATUS_AXES } from "../../domains/evidence/trust-status.js";
import { readRunRecord, telemetryRunDirectory } from "../../domains/telemetry/index.js";

export interface RunRecordVerificationCheck {
	name: string;
	ok: boolean;
	evidence: string;
}

/** What `/view verify` reports for a run: its seal verdict, the checks behind it and the trust it supports (#434). */
export type RunRecordVerificationReport = ({ ok: true } | { ok: false; reason: string }) & {
	runDirectory: string;
	/** The run's identity: the digest of its run.settled; null before it settles. */
	sealedDigest: string | null;
	trustSummary: string | null;
	verificationSummary: string | null;
	compromised: boolean;
	checks: RunRecordVerificationCheck[];
};

function trustCheckEvidence(status: CanonicalTrustStatus, axis: string): string {
	const entry = status[axis as keyof typeof status];
	if (typeof entry !== "object" || entry === null || !("state" in entry)) return "canonical trust projection";
	if (entry.state === "absent") return `reason=${entry.reason}`;
	const refs = entry.artifacts.map((artifact) => `${artifact.kind}:${artifact.id}`);
	return refs.length > 0 ? refs.join(", ") : `${entry.authority.kind}:${entry.authority.id}`;
}

function compromisedTrustAxes(status: CanonicalTrustStatus): TrustStatusAxis[] {
	return TRUST_STATUS_AXES.filter((axis) => {
		const state = status[axis].state;
		if (axis === "artifactIntegrity") return state === "failed";
		if (axis === "validationGrounding") return state === "failed" || state === "ungrounded";
		if (axis === "independentReview") return state === "failed" || state === "not_independent";
		if (axis === "contextProvenance") return state === "invalid";
		return false;
	});
}

/** Actionable `/view verify` report: the run's sealed scope checked again from its own files (#434). */
export function verifyRunRecordReport(stateDir: string, runId: string): RunRecordVerificationReport {
	const runDirectory = telemetryRunDirectory(stateDir, runId);
	let record: RunTelemetryV1 | null = null;
	let readError: string | null = null;
	try {
		record = readRunRecord(stateDir, runId);
	} catch (error) {
		readError = error instanceof Error ? error.message : String(error);
	}
	const inspection = inspectRunTrustStatus(record);
	const checks: RunRecordVerificationCheck[] = [];
	if (record === null) {
		checks.push({ name: "run journal", ok: false, evidence: `${runDirectory}: ${readError ?? "no run journal"}` });
	} else {
		checks.push({ name: "run journal", ok: true, evidence: runDirectory });
		if (record.settled === null) {
			checks.push({ name: "run settled", ok: false, evidence: "the run has not settled" });
		} else {
			checks.push({ name: "run settled", ok: true, evidence: `run.settled at ${record.settled.at}` });
			const seal = record.seal;
			checks.push(
				seal?.status === "verified"
					? {
							name: "run seal",
							ok: true,
							evidence: `sealed at ${seal.sealedAt}; ${seal.records} records, ${seal.segments} segments and ${seal.objects} objects verify`,
						}
					: {
							name: "run seal",
							ok: false,
							evidence: inspection.integrity.state === "verified" ? "verified" : inspection.integrity.reason,
						},
			);
		}
	}
	const settled = record?.settled ?? null;
	const compromiseAxes = settled === null ? [] : compromisedTrustAxes(inspection.status);
	for (const axis of compromiseAxes) {
		checks.push({
			name: `trust ${axis}`,
			ok: false,
			evidence: `${trustStateWord(axis, inspection.status[axis].state)}; ${trustCheckEvidence(inspection.status, axis)}`,
		});
	}
	const outcome =
		inspection.integrity.state === "verified"
			? ({ ok: true } as const)
			: ({ ok: false, reason: record === null ? (readError ?? "no run journal") : inspection.integrity.reason } as const);
	return {
		...outcome,
		runDirectory,
		sealedDigest: settled === null ? null : `sha256:${settled.digest}`,
		trustSummary: settled === null ? null : formatTrustSummaryLine(inspection.status),
		verificationSummary: settled === null ? null : readableVerification(inspection.status),
		compromised: compromiseAxes.length > 0,
		checks,
	};
}

export function readableVerification(status: CanonicalTrustStatus): string {
	const validation = status.validationGrounding;
	const authority = "authority" in validation ? validation.authority.id : null;
	const checkLabel = authority === "host-verification" ? "host checks" : "recorded checks";
	const validationText =
		validation.state === "validated"
			? `${checkLabel} passed`
			: validation.state === "failed"
				? `${checkLabel} failed`
				: authority === "host-verification-baseline-failed"
					? "check also failed on the task base; change validation unknown"
					: ((authority === null ? undefined : unexecutedHostChecksClause(authority)) ??
						trustStateWord("validationGrounding", validation.state));
	return [
		status.artifactIntegrity.state === "verified"
			? "run seal valid"
			: trustStateWord("artifactIntegrity", status.artifactIntegrity.state),
		validationText,
		trustStateWord("independentReview", status.independentReview.state),
		...(status.contextProvenance.state === "invalid" ? ["context record invalid"] : []),
	].join("; ");
}
