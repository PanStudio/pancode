// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { basename, isAbsolute, join } from "node:path";
import { clockLocal, formatCount } from "../../core/format-time.js";
import type { SessionMeta } from "../../domains/session/contract.js";
import type {
	ProtectedArtifactEntry,
	TaskLedgerEntry,
	TaskLedgerGoal,
	TaskLedgerValidationEvidence,
} from "../../domains/session/entries.js";
import { foldMessagePaths } from "../../domains/session/message-path-view.js";
import type { SessionPromptCompileRecord } from "../../domains/session/prompt-manifest.js";
import { readPromptCompileManifest } from "../../domains/session/prompt-manifest.js";
import { telemetryJournalPath, telemetrySessionDirectory } from "../../domains/telemetry/index.js";
import { callsReport } from "../../domains/telemetry/read-model-reports.js";
import { timeline } from "../../domains/telemetry/read-model-timeline.js";
import type { ArtifactProvider, ArtifactProviderDeps, ViewArtifact } from "../view-artifacts.js";
import {
	isNonEmptyString,
	maybeSizeBytes,
	parseTime,
	safeTitle,
	sessionEntries,
	shortValue,
	splitLinesCapped,
} from "./shared.js";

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

export class TaskLedgerArtifactProvider implements ArtifactProvider {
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

export class ProtectedArtifactProvider implements ArtifactProvider {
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

export class CompactionArtifactProvider implements ArtifactProvider {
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

export class PromptManifestArtifactProvider implements ArtifactProvider {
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

const MESSAGE_PATH_ARTIFACT_LIMIT = 200;

/** What became of each operator message in this session, newest first, from its journal; no message text is in there. */
export class MessagePathArtifactProvider implements ArtifactProvider {
	readonly category = "message-path" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const sessionId = this.deps.sessionMeta?.id;
		if (!sessionId) return [];
		// The journal loader reaches run records and dispatch; the /view list loads it only when opened.
		const { loadSessionTelemetrySourceAsync } = await import("../../domains/telemetry/index.js");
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
