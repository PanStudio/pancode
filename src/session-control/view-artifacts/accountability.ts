// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { runEvidence } from "../../domains/evidence/run-evidence.js";
import { readRunGateIndex } from "../../domains/evidence/run-trust.js";
import type { RunEvidence } from "../../domains/evidence/types.js";
import type { DecisionRow } from "../../domains/telemetry/fact-folds.js";
import { decisionRow } from "../../domains/telemetry/fact-folds.js";
import type { AccountabilitySummary } from "../../domains/telemetry/index.js";
import {
	readRunRecordAsync,
	summarizeRunAccountability,
	telemetryJournalPath,
	telemetrySessionDirectory,
} from "../../domains/telemetry/index.js";
import { accountabilityRecords, sessionJournals } from "../../domains/telemetry/read-model-runs.js";
import type { JournalSource, SessionSource } from "../../domains/telemetry/read-model-sources.js";
import type { ArtifactProvider, ArtifactProviderDeps, ViewArtifact } from "../view-artifacts.js";
import { blindRunsOf, listRunEnvelopes, retainedRunEvidence } from "./run-ledger.js";
import { isNonEmptyString, parseTime, safeTitle, shortValue, splitLinesCapped } from "./shared.js";

/** Cap on failure-cause tags rendered in the accountability artifact. */
const ACCOUNTABILITY_TOP_CAUSES = 8;

function renderAccountabilitySummary(summary: AccountabilitySummary): string[] {
	const pct = Math.round(summary.firstPassRate * 100);
	const lines = [
		"# Accountability",
		"",
		`first-pass success: ${summary.firstPassRuns}/${summary.totalRuns} (${pct}%)`,
		`unverified successes: ${summary.unverifiedSuccesses}`,
		`ungrounded claims: ${summary.ungroundedClaims}`,
		"",
		"## Top failure causes",
		"",
	];
	if (summary.failureCauses.length === 0) {
		lines.push("none");
		return lines;
	}
	for (const { tag, count } of summary.failureCauses.slice(0, ACCOUNTABILITY_TOP_CAUSES)) {
		lines.push(`- ${tag}: ${count}`);
	}
	return lines;
}

export class AccountabilityArtifactProvider implements ArtifactProvider {
	readonly category = "accountability" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const stateDir = this.deps.stateDir;
		return [
			{
				id: "session",
				category: this.category,
				title: "Session accountability",
				timestamp: Date.now(),
				load: async () => {
					// Fold only the runs this view lists, each from its own sealed assessment (#434).
					const gates = readRunGateIndex(stateDir);
					const runs: RunEvidence[] = [];
					for (const env of listRunEnvelopes(this.deps)) {
						if (env.endedAt === null) continue;
						const record = await readRunRecordAsync(stateDir, env.id).catch(() => null);
						runs.push(runEvidence(env.id, record, gates(env.id)));
					}
					runs.push(...(await retainedRunEvidence(this.deps)));
					return { format: "markdown" as const, lines: renderAccountabilitySummary(summarizeRunAccountability(runs)) };
				},
			},
		];
	}
}

const SAFETY_AUDIT_ARTIFACT_LIMIT = 200;

function accountabilityTitle(row: DecisionRow): string {
	const parts = [
		row.tool,
		row.actionClass,
		row.outcome,
		row.runId !== null ? `run ${shortValue(row.runId)}` : null,
	].filter(isNonEmptyString);
	return safeTitle(`Audit · ${row.kind}${parts.length > 0 ? ` · ${parts.join(" · ")}` : ""}`, "Audit record");
}

function auditReadErrorsArtifact(path: string, journals: ReadonlyArray<JournalSource>): ViewArtifact | null {
	const unreadable = journals.reduce((total, journal) => total + journal.skipped + journal.damaged, 0);
	if (unreadable === 0) return null;
	return {
		id: "audit:read-errors",
		category: "audit",
		title: `Audit · ${unreadable} unreadable journal record${unreadable === 1 ? "" : "s"}`,
		timestamp: Date.now(),
		path,
		load: async () => ({
			format: "markdown" as const,
			lines: [
				"# Unreadable Journal Records",
				"",
				`- ${unreadable} record(s) in this session's journals could not be read; the decisions listed are partial.`,
			],
		}),
	};
}

/**
 * The current session's safety and lifecycle decisions, newest first, from its journal and the run journals it
 * references (#434). A view with no session lists none: the journals are per scope, never machine-wide.
 */
export class SafetyAuditArtifactProvider implements ArtifactProvider {
	readonly category = "audit" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const sessionId = this.deps.sessionMeta?.id;
		if (!sessionId) return [];
		let source: SessionSource | null;
		try {
			// The journal loader reaches run records and dispatch; the /views list loads it only when opened.
			const { loadSessionTelemetrySourceAsync, withoutRuns } = await import("../../domains/telemetry/index.js");
			source = await loadSessionTelemetrySourceAsync(this.deps.stateDir, sessionId);
			if (source !== null) source = withoutRuns(source, blindRunsOf(this.deps));
		} catch {
			return [];
		}
		if (source === null) return [];
		const journals = sessionJournals(source);
		const path = telemetryJournalPath(telemetrySessionDirectory(this.deps.stateDir, sessionId));
		const selected = accountabilityRecords(journals).reverse().slice(0, SAFETY_AUDIT_ARTIFACT_LIMIT);
		const artifacts: ViewArtifact[] = selected.map((record) => {
			const row = decisionRow(record);
			const { runId, tool, actionClass, outcome } = row;
			return {
				id: `audit:${record.id}`,
				category: this.category,
				title: accountabilityTitle(row),
				timestamp: parseTime(record.t),
				path,
				...(runId ? { runId } : {}),
				...(record.ctx.sessionId ? { sessionId: record.ctx.sessionId } : {}),
				...(tool ? { toolName: tool } : {}),
				searchText: [record.k, record.id, runId ?? "", tool ?? "", actionClass ?? "", outcome ?? ""].filter(
					isNonEmptyString,
				),
				load: async () => ({
					format: "json" as const,
					lines: splitLinesCapped(
						JSON.stringify({ kind: record.k, at: record.t, ctx: record.ctx, data: record.data }, null, 2),
						path,
					),
				}),
			};
		});
		const errors = auditReadErrorsArtifact(path, journals);
		return errors ? [...artifacts, errors] : artifacts;
	}
}
