// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basename, isAbsolute, join } from "node:path";
import { clockLocal, formatCount } from "../core/format-time.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { runEvidence } from "../domains/evidence/run-evidence.js";
import { readRunGateIndex } from "../domains/evidence/run-trust.js";
import type { RunEvidence } from "../domains/evidence/types.js";
import type { SessionMeta } from "../domains/session/contract.js";
import type {
	ProtectedArtifactEntry,
	SessionEntry,
	TaskLedgerEntry,
	TaskLedgerGoal,
	TaskLedgerValidationEvidence,
} from "../domains/session/entries.js";
import type { MessagePathTone } from "../domains/session/message-path-view.js";
import { foldMessagePaths } from "../domains/session/message-path-view.js";
import type { SessionPromptCompileRecord } from "../domains/session/prompt-manifest.js";
import { readPromptCompileManifest } from "../domains/session/prompt-manifest.js";
import { type DecisionRow, decisionRow } from "../domains/telemetry/fact-folds.js";
import type { AccountabilitySummary } from "../domains/telemetry/index.js";
import {
	readRunRecordAsync,
	summarizeRunAccountability,
	telemetryJournalPath,
	telemetrySessionDirectory,
} from "../domains/telemetry/index.js";
import { callsReport } from "../domains/telemetry/read-model-reports.js";
import { accountabilityRecords, sessionJournals } from "../domains/telemetry/read-model-runs.js";
import type { JournalSource, SessionSource } from "../domains/telemetry/read-model-sources.js";
import { timeline } from "../domains/telemetry/read-model-timeline.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import { DispatchArtifactProvider } from "./view-artifacts/dispatch-results.js";
import { listRunEnvelopes, retainedRunEvidence } from "./view-artifacts/run-ledger.js";
import { EvidenceArtifactProvider, RunRecordArtifactProvider } from "./view-artifacts/run-records.js";
import {
	isNonEmptyString,
	maybeSizeBytes,
	parseTime,
	safeTitle,
	sessionEntries,
	shortValue,
	splitLinesCapped,
} from "./view-artifacts/shared.js";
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

function sessionCurrentPath(stateDir: string, meta: SessionMeta | null | undefined): string | undefined {
	if (!meta) return undefined;
	return join(stateDir, "sessions", meta.cwdHash, meta.id, "current.jsonl");
}

function protectedArtifactPath(path: string): string | undefined {
	return isAbsolute(path) ? path : undefined;
}

function taskLedgerStatusSummary(entry: TaskLedgerEntry): string {
	const items = [...entry.goals, ...entry.subgoals];
	if (items.length === 0) return "no goals";
	const completed = items.filter((item) => item.status === "completed").length;
	const active = items.filter((item) => item.status === "active").length;
	const blocked = items.filter((item) => item.status === "blocked").length;
	const parts = [`${completed}/${items.length} done`];
	if (active > 0) parts.push(`${active} active`);
	if (blocked > 0) parts.push(`${blocked} blocked`);
	return parts.join(" · ");
}

function taskLedgerTitle(entry: TaskLedgerEntry): string {
	const boardTitle = entry.goals[0]?.title ?? "Task ledger";
	return safeTitle(`Task ledger · ${boardTitle} · ${taskLedgerStatusSummary(entry)}`, "Task ledger");
}

function renderTaskLedgerGoals(lines: string[], heading: string, goals: ReadonlyArray<TaskLedgerGoal>): void {
	lines.push("", heading);
	if (goals.length === 0) {
		lines.push("- none");
		return;
	}
	for (const goal of goals) {
		const parent = goal.parentGoalId ? ` parent ${goal.parentGoalId}` : "";
		lines.push(`- [${goal.status}] ${goal.id} ${goal.title}${parent}`);
		if (goal.origin) lines.push(`  - origin: ${goal.origin}`);
		if (goal.userTaskId) lines.push(`  - operator task: ${goal.userTaskId}`);
		if (goal.description) lines.push(`  - description: ${goal.description}`);
	}
}

function renderValidationEvidence(lines: string[], evidence: ReadonlyArray<TaskLedgerValidationEvidence>): void {
	lines.push("", "## Required Validation Evidence");
	if (evidence.length === 0) {
		lines.push("- none");
		return;
	}
	for (const item of evidence) {
		lines.push(`- [${item.status}] ${item.id} ${item.description}`);
		if (item.command) lines.push(`  - command: ${item.command}`);
		if (item.artifactPath) lines.push(`  - artifact: ${item.artifactPath}`);
		if (item.observedAt) lines.push(`  - observed: ${item.observedAt}`);
		if (item.notes) lines.push(`  - notes: ${item.notes}`);
	}
}

function renderTaskLedgerMarkdown(entry: TaskLedgerEntry): string[] {
	const lines = [
		"# Task Ledger",
		"",
		`- turn id: ${entry.turnId}`,
		`- timestamp: ${entry.timestamp}`,
		`- status: ${taskLedgerStatusSummary(entry)}`,
	];
	if (entry.boardId) lines.push(`- board id: ${entry.boardId}`);
	renderTaskLedgerGoals(lines, "## Board Goals", entry.goals);
	renderTaskLedgerGoals(lines, "## Subgoals", entry.subgoals);
	lines.push("", "## Active Runs");
	if (entry.activeRunIds.length === 0) {
		lines.push("- none");
	} else {
		for (const runId of entry.activeRunIds) lines.push(`- ${runId}`);
	}
	renderValidationEvidence(lines, entry.requiredValidationEvidence);
	return lines;
}

class TaskLedgerArtifactProvider implements ArtifactProvider {
	readonly category = "task-ledger" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const entries = sessionEntries(this.deps);
		const path = sessionCurrentPath(this.deps.stateDir, this.deps.sessionMeta);
		return entries
			.filter((entry): entry is TaskLedgerEntry => entry.kind === "taskLedger")
			.map((entry) => ({
				id: `task-ledger:${entry.turnId}`,
				category: this.category,
				title: taskLedgerTitle(entry),
				timestamp: parseTime(entry.timestamp),
				sizeBytes: Buffer.byteLength(JSON.stringify(entry), "utf8"),
				...(path ? { path } : {}),
				searchText: [
					entry.turnId,
					entry.boardId ?? "",
					...entry.activeRunIds,
					...entry.goals.flatMap((goal) => [
						goal.id,
						goal.title,
						goal.description ?? "",
						goal.parentGoalId ?? "",
						goal.origin ?? "agent",
						goal.userTaskId ?? "",
					]),
					...entry.subgoals.flatMap((goal) => [
						goal.id,
						goal.title,
						goal.description ?? "",
						goal.parentGoalId ?? "",
						goal.origin ?? "agent",
						goal.userTaskId ?? "",
					]),
					...entry.requiredValidationEvidence.flatMap((item) => [
						item.id,
						item.description,
						item.command ?? "",
						item.artifactPath ?? "",
						item.notes ?? "",
					]),
				].filter(isNonEmptyString),
				load: async () => ({
					format: "markdown" as const,
					lines: renderTaskLedgerMarkdown(entry),
				}),
			}));
	}
}

export function workspaceArtifactFormat(path: string): ViewArtifactFormat {
	const lower = path.toLowerCase();
	return lower.endsWith(".md") || lower.endsWith(".markdown") ? "markdown" : "text";
}

function protectedArtifactTitle(entry: ProtectedArtifactEntry): string {
	const name = basename(entry.artifact.path) || entry.artifact.path || entry.turnId;
	return safeTitle(`Protected · ${name}`, "Protected artifact");
}

function renderProtectedArtifactMarkdown(entry: ProtectedArtifactEntry): string[] {
	return [
		"# Protected Artifact",
		"",
		`- turn id: ${entry.turnId}`,
		`- action: ${entry.action}`,
		`- path: ${entry.artifact.path}`,
		`- source: ${entry.artifact.source}`,
		`- protectedAt: ${entry.artifact.protectedAt}`,
		`- reason: ${entry.artifact.reason}`,
		`- validation command: ${entry.artifact.validationCommand ?? "none"}`,
		`- validation exit code: ${entry.artifact.validationExitCode ?? "none"}`,
		`- tool name: ${entry.toolName ?? "none"}`,
		`- tool call id: ${entry.toolCallId ?? "none"}`,
		`- run id: ${entry.runId ?? "none"}`,
		`- correlation id: ${entry.correlationId ?? "none"}`,
	];
}

class ProtectedArtifactProvider implements ArtifactProvider {
	readonly category = "protected-artifact" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const entries = sessionEntries(this.deps);
		return entries
			.filter((entry): entry is ProtectedArtifactEntry => entry.kind === "protectedArtifact")
			.map((entry) => {
				const path = protectedArtifactPath(entry.artifact.path);
				const artifact: ViewArtifact = {
					id: `protected:${entry.turnId}`,
					category: this.category,
					title: protectedArtifactTitle(entry),
					timestamp: parseTime(entry.timestamp),
					sizeBytes: path ? maybeSizeBytes(path) : Buffer.byteLength(JSON.stringify(entry), "utf8"),
					description: entry.artifact.reason,
					refusal: `protected by ${entry.artifact.source}: ${entry.artifact.reason}; contents are not served`,
					...(entry.runId ? { runId: entry.runId } : {}),
					...(entry.correlationId ? { correlationId: entry.correlationId } : {}),
					...(entry.toolName ? { toolName: entry.toolName } : {}),
					searchText: [
						entry.turnId,
						entry.parentTurnId ?? "",
						entry.artifact.path,
						entry.artifact.source,
						entry.artifact.reason,
						entry.artifact.validationCommand ?? "",
						entry.toolName ?? "",
						entry.toolCallId ?? "",
						entry.runId ?? "",
						entry.correlationId ?? "",
					].filter(isNonEmptyString),
					load: async () => ({
						format: "markdown" as const,
						lines: renderProtectedArtifactMarkdown(entry),
					}),
				};
				if (path !== undefined) artifact.path = path;
				return artifact;
			});
	}
}

class CompactionArtifactProvider implements ArtifactProvider {
	readonly category = "compaction" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const entries = sessionEntries(this.deps);
		const path = sessionCurrentPath(this.deps.stateDir, this.deps.sessionMeta);
		return entries
			.filter((entry) => entry.kind === "compactionSummary")
			.map((entry) => ({
				id: `compaction:${entry.turnId}`,
				category: this.category,
				title: safeTitle(`Compaction · ${entry.trigger ?? "summary"}`, "Compaction summary"),
				timestamp: parseTime(entry.timestamp),
				sizeBytes: Buffer.byteLength(entry.summary, "utf8"),
				...(path ? { path } : {}),
				load: async () => ({
					format: "markdown" as const,
					lines: [
						"# Compaction Summary",
						"",
						`- trigger: ${entry.trigger ?? "unknown"}`,
						`- tokens before: ${formatCount(entry.tokensBefore)}`,
						...(entry.tokensAfter !== undefined ? [`- tokens after: ${formatCount(entry.tokensAfter)}`] : []),
						...(entry.messagesSummarized !== undefined ? [`- entries summarized: ${entry.messagesSummarized}`] : []),
						`- continues at turn: ${entry.firstKeptTurnId}`,
						"",
						entry.summary,
					],
				}),
			}));
	}
}

function promptManifestSearchText(record: SessionPromptCompileRecord): string[] {
	return [
		record.systemPromptHash,
		record.previousHash ?? "",
		record.thinkingLevel ?? "",
		record.projectPreload?.mode ?? "",
		record.projectPreload?.reason ?? "",
		record.projectPreload?.label ?? "",
		...record.sections.map((section) => section.id),
		...record.fragments.flatMap((fragment) => [fragment.id, fragment.relPath, fragment.contentHash]),
	].filter(isNonEmptyString);
}

class PromptManifestArtifactProvider implements ArtifactProvider {
	readonly category = "prompt-manifest" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const meta = this.deps.sessionMeta;
		if (!meta) return [];
		const path = telemetryJournalPath(telemetrySessionDirectory(this.deps.stateDir, meta.id));
		const read = readPromptCompileManifest(meta, this.deps.stateDir);
		const artifacts = read.records.map(
			(record, index): ViewArtifact => ({
				id: `prompt-manifest:${index + 1}:${shortValue(record.systemPromptHash)}`,
				category: this.category,
				title: `Prompt compile · ${shortValue(record.systemPromptHash)} · ${formatCount(record.tokenEstimate)}`,
				timestamp: parseTime(record.at),
				sizeBytes: Buffer.byteLength(JSON.stringify(record), "utf8"),
				path,
				sessionId: meta.id,
				description: `thinking ${record.thinkingLevel ?? "off"} · ${record.sections.length} sections · ${record.fragments.length} fragments`,
				searchText: promptManifestSearchText(record),
				load: async () => ({
					format: "json" as const,
					lines: splitLinesCapped(JSON.stringify(record, null, 2), path),
				}),
			}),
		);
		if (read.errors.length === 0) return artifacts;
		return [
			...artifacts,
			{
				id: "prompt-manifest:read-errors",
				category: this.category,
				title: `Prompt manifest · ${read.errors.length} read error${read.errors.length === 1 ? "" : "s"}`,
				timestamp: Date.now(),
				path,
				sessionId: meta.id,
				load: async () => ({
					format: "markdown" as const,
					lines: [
						"# Prompt Manifest Read Errors",
						"",
						...read.errors.map((error) =>
							error.line === null ? `- ${error.message}` : `- line ${error.line}: ${error.message}`,
						),
					],
				}),
			},
		];
	}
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

const MESSAGE_PATH_ARTIFACT_LIMIT = 200;

/** What became of each operator message in this session, newest first, from its journal; no message text is in there. */
class MessagePathArtifactProvider implements ArtifactProvider {
	readonly category = "message-path" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const sessionId = this.deps.sessionMeta?.id;
		if (!sessionId) return [];
		// The journal loader reaches run records and dispatch; the /view list loads it only when opened.
		const { loadSessionTelemetrySourceAsync } = await import("../domains/telemetry/index.js");
		const source = await loadSessionTelemetrySourceAsync(this.deps.stateDir, sessionId);
		if (source === null) return [];
		const now = new Date();
		const paths = foldMessagePaths(
			timeline(source, null, { now }),
			callsReport(source, {}, { now }).calls,
			this.deps.queuedMessageIds?.(),
			clockLocal,
		).slice(0, MESSAGE_PATH_ARTIFACT_LIMIT);
		const path = telemetryJournalPath(telemetrySessionDirectory(this.deps.stateDir, sessionId));
		return paths.map((view) => ({
			id: view.id,
			category: this.category,
			title: view.title,
			timestamp: view.submittedAt,
			path,
			sessionId,
			tone: view.tone,
			searchText: view.searchText,
			load: async () => ({
				format: "text" as const,
				lines: [view.summary, "", ...view.steps],
				details: { format: "text" as const, lines: view.record },
			}),
		}));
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
