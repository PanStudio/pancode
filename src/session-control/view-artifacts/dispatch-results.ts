// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import type { RunTelemetryV1 } from "../../core/telemetry/dto.js";
import { renderCompactCount, renderPricing } from "../../core/telemetry/render.js";
import { isRecord } from "../../core/type-guards.js";
import { runRecordWord } from "../../core/views/run-lifecycle.js";
import { BLIND_RUNS_NOTE } from "../../domains/agentives/index.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import { readRunRecordAsync, telemetryJournalPath, telemetryRunDirectory } from "../../domains/telemetry/index.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import type { ArtifactProvider, ArtifactProviderDeps, ViewArtifact } from "../view-artifacts.js";
import { blindRunsOf, listRunEnvelopes } from "./run-ledger.js";
import { formatLocalTime, renderRunChanges, runTitle, settledRunView } from "./run-records.js";
import {
	maybeSizeBytes,
	messagePayload,
	parseTime,
	resultDetails,
	sessionEntries,
	splitLinesCapped,
} from "./shared.js";

function resultText(result: unknown): string {
	if (!isRecord(result)) return "";
	if (result.kind === "ok" && typeof result.output === "string") return result.output;
	if (result.kind === "error" && typeof result.message === "string") return result.message;
	return "";
}

function dispatchResultForRun(entries: ReadonlyArray<SessionEntry>, runId: string): string | null {
	for (const entry of entries) {
		const payload = messagePayload(entry);
		if (!payload) continue;
		const toolName = typeof payload.toolName === "string" ? payload.toolName : "";
		if (toolName !== "dispatch") continue;
		const details = resultDetails(payload.result);
		const detailRunId = details?.runId;
		const runIds = details?.runIds;
		const matches =
			detailRunId === runId ||
			(Array.isArray(runIds) && runIds.some((item) => item === runId)) ||
			(Array.isArray(details?.runs) && details.runs.some((item) => isRecord(item) && item.runId === runId));
		if (!matches) continue;
		const text = resultText(payload.result);
		if (text.length > 0) return text;
	}
	return null;
}

export class DispatchArtifactProvider implements ArtifactProvider {
	readonly category = "dispatch" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const runs = listRunEnvelopes(this.deps);
		const entries = sessionEntries(this.deps);
		const ledgerPath = join(this.deps.stateDir, "runs.json");
		const listed = runs.map((env): ViewArtifact => {
			const journalPath = telemetryJournalPath(telemetryRunDirectory(this.deps.stateDir, env.id));
			const path = maybeSizeBytes(journalPath) !== undefined ? journalPath : ledgerPath;
			return {
				id: env.id,
				category: this.category,
				title: runTitle(env),
				timestamp: parseTime(env.endedAt ?? env.startedAt),
				sizeBytes: maybeSizeBytes(path),
				path,
				description: env.task,
				runId: env.id,
				...(env.sessionId ? { sessionId: env.sessionId } : {}),
				searchText: [env.id, env.agentId, env.task, env.connectionId, env.runtimeId, env.runtimeKind, env.cwd],
				load: async () => {
					let record: RunTelemetryV1 | null = null;
					try {
						record = await readRunRecordAsync(this.deps.stateDir, env.id);
					} catch {
						// A run whose record cannot be read can still have session tool output to show.
					}
					const run = settledRunView(env.id, record);
					// An open row's spend on disk is only as new as its last lifecycle write; its journal is live (FL-24).
					const live = env.endedAt === null ? record : null;
					const output = run?.result?.output;
					const text = output?.text ?? dispatchResultForRun(entries, env.id);
					const worded =
						output?.text && output.state !== "partial" && !output.truncated
							? (this.deps.presentAgentOutput?.(env.id, output.text) ?? null)
							: null;
					const lines = [
						`Dispatch run ${env.id}`,
						`agent: ${env.agentId}`,
						`task: ${env.task}`,
						`status: ${runRecordWord(env)}`,
						// Primary rows say this in words, so the exact code stays readable here.
						...(run?.settled.outcomeCode ? [`outcome code: ${run.settled.outcomeCode}`] : []),
						`exit: ${env.exitCode ?? "?"}`,
						`connection: ${env.connectionId}`,
						`model: ${this.deps.formatModelId?.(env.wireModelId) ?? sanitizeCallTargetText(env.wireModelId)}`,
						`runtime: ${env.runtimeKind}:${env.runtimeId}`,
						`started: ${formatLocalTime(env.startedAt)}`,
						`ended: ${env.endedAt ? formatLocalTime(env.endedAt) : "running"}`,
						`tokens: ${live ? live.row.tokens.display : renderCompactCount(env.spend.totalTokens)}`,
						`cost: ${live ? live.row.usd.display : renderPricing(env.spend.pricing)}`,
						`run journal: ${journalPath}`,
						"",
						"## What changed",
						...(run ? renderRunChanges(run) : ["Changed paths were not recorded."]),
						"",
						output?.state === "partial" ? "agent output (partial):" : "agent output:",
						...(worded ?? (text ? text.split(/\r?\n/) : ["(no recorded agent output found)"])),
						...(output?.truncated ? ["Stored result was truncated."] : []),
					];
					return { lines: splitLinesCapped(lines.join("\n"), path), format: "text" };
				},
			};
		});
		if (blindRunsOf(this.deps).size > 0)
			listed.push({
				id: "arena-coders",
				category: this.category,
				title: BLIND_RUNS_NOTE,
				timestamp: Date.now(),
				load: async () => ({ lines: [BLIND_RUNS_NOTE], format: "text" }),
			});
		return listed;
	}
}
