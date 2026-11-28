// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { runEvidence } from "../domains/evidence/run-evidence.js";
import { readRunGateIndex } from "../domains/evidence/run-trust.js";
import type { RunEvidence } from "../domains/evidence/types.js";
import type { SessionMeta } from "../domains/session/contract.js";
import type { SessionEntry } from "../domains/session/entries.js";
import type { MessagePathTone } from "../domains/session/message-path-view.js";
import { type DecisionRow, decisionRow } from "../domains/telemetry/fact-folds.js";
import type { AccountabilitySummary } from "../domains/telemetry/index.js";
import {
	readRunRecordAsync,
	summarizeRunAccountability,
	telemetryJournalPath,
	telemetrySessionDirectory,
} from "../domains/telemetry/index.js";
import { accountabilityRecords, sessionJournals } from "../domains/telemetry/read-model-runs.js";
import type { JournalSource, SessionSource } from "../domains/telemetry/read-model-sources.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import { DispatchArtifactProvider } from "./view-artifacts/dispatch-results.js";
import { listRunEnvelopes, retainedRunEvidence } from "./view-artifacts/run-ledger.js";
import { EvidenceArtifactProvider, RunRecordArtifactProvider } from "./view-artifacts/run-records.js";
import {
	CompactionArtifactProvider,
	MessagePathArtifactProvider,
	PromptManifestArtifactProvider,
	ProtectedArtifactProvider,
	TaskLedgerArtifactProvider,
} from "./view-artifacts/session-records.js";
import { isNonEmptyString, parseTime, safeTitle, shortValue, splitLinesCapped } from "./view-artifacts/shared.js";
import {
	ScreenshotArtifactProvider,
	ToolOutputArtifactProvider,
	WorkspaceArtifactProvider,
} from "./view-artifacts/workspace-files.js";

export type ViewArtifactCategory =
	| "changes"
	| "transcript"
	| "message-path"
	| "accountability"
	| "evidence"
	| "run"
	| "dispatch"
	| "task-ledger"
	| "workspace"
	| "tool-output"
	| "screenshots"
	| "protected-artifact"
	| "compaction"
	| "prompt-manifest"
	| "audit";
export type ViewArtifactFormat = "markdown" | "text" | "json" | "image";

/** The picture an `image` artifact shows; its `lines` describe it for a surface that draws no images. */
export interface ViewArtifactImage {
	mimeType: string;
	data: string;
	path: string;
}

export interface ViewArtifactLoadResult {
	lines: string[];
	format: ViewArtifactFormat;
	image?: ViewArtifactImage;
	details?: { lines: string[]; format: ViewArtifactFormat };
	/**
	 * The same content laid out by its own renderer at a given width. A
	 * transcript block's rows carry a hanging indent and a `│` rail, which a
	 * re-wrap of the rows rendered for another width loses, so the preview
	 * renders the block at its own width instead.
	 */
	render?: (width: number) => string[];
}

export interface ViewArtifact {
	id: string;
	category: ViewArtifactCategory;
	title: string;
	timestamp: number;
	sizeBytes?: number | undefined;
	/** Absolute backing path when one exists. Session-entry artifacts point at current.jsonl. */
	path?: string | undefined;
	description?: string;
	runId?: string;
	sessionId?: string;
	correlationId?: string;
	toolName?: string;
	searchText?: readonly string[];
	/** How the list row reads at a glance. The title carries the same word for a surface that draws no glyph. */
	tone?: MessagePathTone;
	/**
	 * Set on a protected artifact. Its load renders the protection record and
	 * never the file, and a client read states this reason instead of bytes.
	 */
	refusal?: string;
	load(): Promise<ViewArtifactLoadResult>;
	verify?(): Promise<ViewArtifactVerification>;
}

export interface ArtifactProvider {
	category: ViewArtifactCategory;
	list(): Promise<ViewArtifact[]>;
}

export interface ArtifactProviderDeps {
	readTranscript?: (() => ViewArtifact[]) | undefined;
	stateDir: string;
	dataDir?: string | undefined;
	dispatch?: Pick<DispatchContract, "listRuns" | "getRun"> | undefined;
	sessionMeta?: SessionMeta | null | undefined;
	readSessionEntries?: (() => ReadonlyArray<SessionEntry>) | undefined;
	/** The messages in the live queue; absent where no queue can be read, so a path says only what was last recorded. */
	queuedMessageIds?: (() => ReadonlySet<string>) | undefined;
	/**
	 * Label for a model id in a dispatch body. The terminal fits it to its cell
	 * budget; a surface without one keeps the full id. Absent means the full id.
	 */
	formatModelId?: ((modelId: string) => string) | undefined;
	/**
	 * A dispatch run's whole recorded answer in the words the Fleet Runs card shows, or null to keep it verbatim.
	 * The terminal supplies it; a surface without one shows the answer as recorded.
	 */
	presentAgentOutput?: ((runId: string, text: string) => string[] | null) | undefined;
}

/**
 * The one sanitizer every surface runs on an artifact's title and provenance
 * before display: control sequences stripped, then secrets redacted. Bodies are
 * shown as loaded, on the terminal and over ACP alike.
 */
export function viewArtifactDisplayText(text: string): string {
	return redactSecretString(sanitizeCallTargetText(text));
}

export const VIEW_ARTIFACT_CATEGORIES: readonly ViewArtifactCategory[] = [
	"changes",
	"transcript",
	"message-path",
	"accountability",
	"evidence",
	"run",
	"dispatch",
	"task-ledger",
	"workspace",
	"tool-output",
	"screenshots",
	"protected-artifact",
	"compaction",
	"prompt-manifest",
	"audit",
] as const;

/** Cap on failure-cause tags rendered in the accountability artifact. */
const ACCOUNTABILITY_TOP_CAUSES = 8;

export const VIEW_ARTIFACT_LINE_CAP = 50_000;

/**
 * What a verify action reports: the run seal verified, or why it did not.
 */
export type ViewArtifactVerification =
	| { ok: true; detail: string; compromised?: boolean }
	| { ok: false; detail: string };

export function workspaceArtifactFormat(path: string): ViewArtifactFormat {
	const lower = path.toLowerCase();
	return lower.endsWith(".md") || lower.endsWith(".markdown") ? "markdown" : "text";
}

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
class SafetyAuditArtifactProvider implements ArtifactProvider {
	readonly category = "audit" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const sessionId = this.deps.sessionMeta?.id;
		if (!sessionId) return [];
		let source: SessionSource | null;
		try {
			// The journal loader reaches run records and dispatch; the /view list loads it only when opened.
			const { loadSessionTelemetrySourceAsync } = await import("../domains/telemetry/index.js");
			source = await loadSessionTelemetrySourceAsync(this.deps.stateDir, sessionId);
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

export function createDefaultArtifactProviders(deps: ArtifactProviderDeps): ArtifactProvider[] {
	return [
		{ category: "transcript", list: async () => deps.readTranscript?.() ?? [] },
		new MessagePathArtifactProvider(deps),
		new AccountabilityArtifactProvider(deps),
		new EvidenceArtifactProvider(deps),
		new RunRecordArtifactProvider(deps),
		new DispatchArtifactProvider(deps),
		new TaskLedgerArtifactProvider(deps),
		new WorkspaceArtifactProvider(deps),
		new ToolOutputArtifactProvider(deps),
		new ScreenshotArtifactProvider(deps),
		new ProtectedArtifactProvider(deps),
		new CompactionArtifactProvider(deps),
		new PromptManifestArtifactProvider(deps),
		new SafetyAuditArtifactProvider(deps),
	];
}

function sortViewArtifacts(artifacts: ReadonlyArray<ViewArtifact>): ViewArtifact[] {
	return [...artifacts].sort((a, b) => {
		const time = b.timestamp - a.timestamp;
		if (time !== 0) return time;
		const category = VIEW_ARTIFACT_CATEGORIES.indexOf(a.category) - VIEW_ARTIFACT_CATEGORIES.indexOf(b.category);
		if (category !== 0) return category;
		return a.id.localeCompare(b.id);
	});
}

export async function listViewArtifacts(providers: ReadonlyArray<ArtifactProvider>): Promise<ViewArtifact[]> {
	const groups = await Promise.all(
		providers.map(async (provider) => {
			try {
				return await provider.list();
			} catch {
				return [];
			}
		}),
	);
	return sortViewArtifacts(groups.flat());
}
