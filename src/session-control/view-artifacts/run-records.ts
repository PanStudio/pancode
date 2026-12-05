// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { clockLocal, formatCount, formatElapsed } from "../../core/format-time.js";
import { parseJsonObjectPayload } from "../../core/json-payload.js";
import type { RunTelemetryV1 } from "../../core/telemetry/dto.js";
import type { Fact } from "../../core/telemetry/fact.js";
import { renderCalls, renderPricing } from "../../core/telemetry/render.js";
import type { RunResultObject } from "../../core/telemetry/run-schemas.js";
import { plainOutcomeLabel } from "../../domains/dispatch/failure-headline.js";
import { hostCheckNotRunNote } from "../../domains/dispatch/host-verification-note.js";
import type { RunEnvelope } from "../../domains/dispatch/types.js";
import { runEvidence } from "../../domains/evidence/run-evidence.js";
import { readRunGateIndex } from "../../domains/evidence/run-trust.js";
import type { RunEvidence } from "../../domains/evidence/types.js";
import { readRunRecordAsync, telemetryJournalPath, telemetryRunDirectory } from "../../domains/telemetry/index.js";
import type {
	ArtifactProvider,
	ArtifactProviderDeps,
	ViewArtifact,
	ViewArtifactLoadResult,
} from "../view-artifacts.js";
import { viewArtifactDisplayText } from "../view-artifacts.js";
import { listRunEnvelopes, retainedRunEvidence } from "./run-ledger.js";
import type { RunRecordVerificationReport } from "./run-verification.js";
import { readableVerification, verifyRunRecordReport } from "./run-verification.js";
import { maybeSizeBytes, parseTime, safeTitle } from "./shared.js";

export function formatLocalTime(value: string | null | undefined): string {
	const timestamp = parseTime(value);
	return timestamp <= 0 ? "unknown time" : clockLocal(timestamp);
}

function formatOptionalString(value: string | null | undefined, fallback = "none"): string {
	return typeof value === "string" && value.length > 0 ? value : fallback;
}

function formatDurationMs(value: number): string {
	return Number.isFinite(value) && value >= 0 ? formatElapsed(value) : "unknown";
}

function renderEvidenceDetails(evidence: RunEvidence, path: string): string[] {
	const settled = evidence.settled;
	const totals = evidence.totals;
	return [
		"# Run evidence",
		"",
		`- run id: ${evidence.runId}`,
		`- session id: ${formatOptionalString(evidence.sessionId)}`,
		`- seal: ${evidence.integrity.state === "verified" ? "verified" : evidence.integrity.reason}`,
		`- assessed: ${evidence.assessedAt ?? "no"}`,
		...(settled
			? [
					`- outcome: ${settled.outcome} (exit ${settled.exitCode ?? "?"})`,
					`- agent: ${settled.agentId}`,
					`- connection: ${settled.connectionId}`,
					`- runtime: ${settled.runtimeId}`,
					`- model: ${settled.wireModelId}`,
				]
			: []),
		"",
		"## Totals",
		"",
		...(totals
			? [
					`- tool calls: ${totals.toolCalls}`,
					`- tool errors: ${totals.toolErrors}`,
					`- blocked tool calls: ${totals.blockedToolCalls}`,
					`- tokens: ${totals.tokens.display}`,
					`- cost: ${totals.usd.display}`,
					`- wall time: ${formatDurationMs(totals.wallTimeMs)}`,
				]
			: ["- not stated: the run's seal does not vouch for its record"]),
		"",
		"## Tags",
		...(evidence.tags.length === 0 ? ["- none"] : evidence.tags.map((tag) => `- ${tag}`)),
		"",
		"## Findings",
		...(evidence.findings.length === 0
			? ["- none"]
			: evidence.findings.map((finding) => `- ${finding.severity} ${finding.tag}: ${finding.message}`)),
		...(evidence.verdicts.length === 0
			? []
			: [
					"",
					"## Gate verdicts",
					...evidence.verdicts.map((verdict) => `- ${verdict.decisionId}: ${verdict.outcome} (${verdict.review})`),
				]),
		"",
		"## Files",
		"",
		`- run scope: ${path}`,
	];
}

/** A settled run as the `/view` summaries read it: its settled facts and the result object they name. */
interface SettledRunView {
	runId: string;
	settled: NonNullable<RunTelemetryV1["settled"]>;
	result: RunResultObject | null;
}

export function settledRunView(runId: string, record: RunTelemetryV1 | null): SettledRunView | null {
	if (record?.settled == null) return null;
	return {
		runId,
		settled: record.settled,
		result: record.result?.state === "resolved" ? record.result.value : null,
	};
}

function factValue(fact: Fact<number>): number | null {
	return fact.kind === "measured" || fact.kind === "estimated" ? fact.value : null;
}

function renderEvidenceSummary(evidence: RunEvidence, run: SettledRunView | null): string[] {
	const settled = evidence.settled;
	const totals = evidence.totals;
	return [
		`Agent: ${settled?.agentId ?? "not recorded"}`,
		`Run: ${evidence.runId}`,
		`Model: ${settled?.wireModelId ?? "not recorded"}`,
		"",
		`Recorded verification: ${readableVerification(evidence.trust)}`,
		"",
		"## What changed",
		...(run ? renderRunChanges(run) : ["Changed paths were not recorded."]),
		"",
		"## Checks and findings",
		...(run ? renderRunChecks(run) : []),
		...(evidence.findings.length > 0
			? evidence.findings.map((finding) => `- ${finding.message}`)
			: ["No additional findings recorded."]),
		"",
		"## What happened",
		...(totals
			? [
					`${renderCalls(String(totals.toolCalls))} · ${totals.toolErrors} errors · ${totals.blockedToolCalls} blocked`,
					`${formatDurationMs(totals.wallTimeMs)} · ${totals.tokens.display} tokens · ${totals.usd.display}`,
				]
			: ["Not stated: the run's seal does not vouch for its record."]),
		"",
		"Press i for all evidence details.",
	];
}

function runVerificationLine(report: RunRecordVerificationReport): string {
	if (!report.ok) return `Verification: failed. ${report.reason}`;
	return `Verification: ${report.verificationSummary ?? "run seal verified; result validation unknown"}`;
}

export function renderRunChanges(run: SettledRunView): string[] {
	const result = run.result;
	const observed = result?.worktree?.changedPaths ?? result?.checkoutChanges?.changedPaths;
	const output = result?.output;
	const contract = run.settled.quality?.resultContract;
	const kind =
		output?.structured?.kind ?? (contract?.conformance === "pass" ? contract.sourceId.split(":")[1] : undefined);
	const parsed =
		output?.state === "final" && !output.truncated && kind === "mutation-report"
			? output.structured
				? { ok: true as const, value: output.structured.data }
				: parseJsonObjectPayload(output.text)
			: null;
	const reported =
		parsed?.ok && Array.isArray(parsed.value.mutatedPaths)
			? parsed.value.mutatedPaths.filter((path): path is string => typeof path === "string" && path.trim().length > 0)
			: undefined;
	const changed = observed ?? (reported?.length ? reported : undefined);
	const worktree = run.settled.worktree;
	return [
		...(observed === undefined && changed !== undefined ? ["Paths reported by the worker:"] : []),
		...(changed === undefined
			? ["Changed paths were not recorded."]
			: changed.length === 0
				? ["No changed paths recorded."]
				: changed.map((path) => {
						const clean = viewArtifactDisplayText(path);
						let longest = 0;
						for (const match of clean.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
						const fence = "`".repeat(longest + 1);
						// CommonMark needs padding only when the code span would otherwise merge with the
						// fence or lose an edge space; anything else reads cleanly on plain-text surfaces.
						const pad = /^`|`$/.test(clean) || (/^ .* $/s.test(clean) && clean.trim().length > 0) ? " " : "";
						return `- ${fence}${pad}${clean}${pad}${fence}`;
					})),
		...(worktree
			? [
					worktree.applied
						? "Changes applied to the source checkout."
						: `Changes kept in the worktree${result?.worktree?.reason ? `: ${result.worktree.reason}` : "."}`,
				]
			: []),
		...(result?.checkoutChanges ? ["Observed checkout changes; concurrent edits may be included."] : []),
	];
}

function renderRunChecks(run: SettledRunView): string[] {
	const checks = run.result?.hostVerification?.checks ?? [];
	const failedOnBase = run.settled.hostVerification?.failedOnBase ?? 0;
	return [
		...(checks.length > 0
			? checks.map(
					(check) =>
						`- ${check.notRun !== undefined ? `Did not run: ${check.check} (${hostCheckNotRunNote(check.notRun)})` : `${check.exitCode === 0 ? "Passed" : "Failed"}: ${check.check} (exit ${check.exitCode})`}${check.memo ? `; reused a pass from run ${check.evidenceRunId ?? "unrecorded"}` : ""}`,
				)
			: ["No host-run checks recorded."]),
		...(failedOnBase > 0 ? [`${failedOnBase} failing check(s) also failed on the task base.`] : []),
		...(run.result?.hostVerification?.reason ? [run.result.hostVerification.reason] : []),
		...run.settled.tools.map(
			(stat) =>
				`- ${stat.tool}: ${stat.ok} succeeded, ${stat.errors} failed, ${stat.blocked} blocked${(stat.withheld ?? 0) > 0 ? `, ${stat.withheld} withheld by the observation budget` : ""}`,
		),
	];
}

/** A run's settled spend in the canonical cost wording. */
function renderRunCost(settled: SettledRunView["settled"]): string {
	return renderPricing(settled.pricing);
}

function renderRunSummary(run: SettledRunView, report: RunRecordVerificationReport): string[] {
	const { settled, result } = run;
	const tokens = factValue(settled.totalTokens);
	return [
		`Agent: ${settled.agentId} · Run: ${run.runId}`,
		`Model: ${settled.route.wireModelId} (${settled.route.connectionId})`,
		...(result?.failureMessage ? [result.failureMessage] : []),
		...(result?.outcomeDetail ? [result.outcomeDetail] : []),
		"",
		runVerificationLine(report),
		...(!report.ok ? ["The recorded claims below could not be verified."] : []),
		"",
		"## What changed",
		...renderRunChanges(run),
		...(result?.readPaths && result.readPaths.count > 0
			? [
					"",
					"## Paths read",
					...result.readPaths.paths.map((entry) => `- ${entry}`),
					...(result.readPaths.count > result.readPaths.paths.length
						? [`- … (+${result.readPaths.count - result.readPaths.paths.length} more)`]
						: []),
				]
			: []),
		"",
		"## Checks",
		...renderRunChecks(run),
		"",
		`${formatDurationMs(parseTime(settled.endedAt) - parseTime(settled.startedAt))} · ${tokens === null ? "unknown" : formatCount(tokens)} tokens · ${renderRunCost(settled)}`,
		"",
		...(result?.output
			? [
					result.output.state === "partial" ? "## Partial result" : "## Result",
					result.output.text,
					...(result.output.truncated ? ["Stored result was truncated."] : []),
					"",
				]
			: []),
		"Press i for the full run record and verification checks. Press v to verify again.",
	];
}

async function loadRunRecordSummary(stateDir: string, runId: string): Promise<ViewArtifactLoadResult> {
	try {
		const record = await readRunRecordAsync(stateDir, runId);
		const run = settledRunView(runId, record);
		if (run === null)
			return { format: "text", lines: [`Run ${runId} has not settled; it has no run record to summarize.`] };
		const report = verifyRunRecordReport(stateDir, runId);
		return {
			format: "markdown",
			lines: renderRunSummary(run, report),
			details: {
				format: "text",
				lines: [
					runVerificationLine(report),
					...(report.trustSummary ? [report.trustSummary] : []),
					...report.checks.map((check) => `${check.ok ? "Passed" : "Failed"}: ${check.name}: ${check.evidence}`),
					"",
					"Full run record",
					"",
					...JSON.stringify({ settled: record?.settled, seal: record?.seal, result: record?.result }, null, 2).split("\n"),
				],
			},
		};
	} catch (err) {
		return {
			format: "text",
			lines: [`Run record summary unavailable: ${err instanceof Error ? err.message : String(err)}`],
		};
	}
}

/** Finished runs by their sealed evidence: the run's seal verdict and the assessment it sealed with (#434). */
export class EvidenceArtifactProvider implements ArtifactProvider {
	readonly category = "evidence" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const stateDir = this.deps.stateDir;
		const gates = readRunGateIndex(stateDir);
		const artifact = (
			runId: string,
			sessionId: string | null,
			title: string,
			timestamp: number,
			searchText: string[],
		): ViewArtifact => {
			const directory = telemetryRunDirectory(stateDir, runId);
			return {
				id: runId,
				category: this.category,
				title,
				timestamp,
				searchText,
				path: directory,
				runId,
				...(sessionId !== null ? { sessionId } : {}),
				load: async () => {
					try {
						const record = await readRunRecordAsync(stateDir, runId);
						const evidence = runEvidence(runId, record, gates(runId));
						const run = evidence.integrity.state === "verified" ? settledRunView(runId, record) : null;
						return {
							format: "markdown" as const,
							lines: renderEvidenceSummary(evidence, run),
							details: {
								format: "markdown",
								lines: [
									...renderEvidenceDetails(evidence, directory),
									"",
									"## Recorded verification",
									"",
									"```json",
									JSON.stringify(evidence.trust, null, 2),
									"```",
								],
							},
						};
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						return { format: "markdown" as const, lines: [`unable to read run evidence: ${message}`] };
					}
				},
			};
		};
		const artifacts: ViewArtifact[] = [];
		// A ledger row decides whether this session may see its run; everything shown comes from each run's scope.
		for (const env of listRunEnvelopes(this.deps)) {
			if (env.endedAt === null) continue;
			if (maybeSizeBytes(telemetryJournalPath(telemetryRunDirectory(stateDir, env.id))) === undefined) continue;
			artifacts.push(
				artifact(
					env.id,
					env.sessionId,
					safeTitle(`${plainOutcomeLabel(env.outcome ?? env.status)} · ${env.task}`, "Run evidence"),
					parseTime(env.endedAt),
					[
						env.id,
						...(env.sessionId ? [env.sessionId] : []),
						env.agentId,
						env.connectionId,
						env.runtimeId,
						env.wireModelId,
						env.status,
					],
				),
			);
		}
		for (const run of await retainedRunEvidence(this.deps)) {
			const settled = run.settled;
			artifacts.push(
				artifact(
					run.runId,
					run.sessionId,
					safeTitle(settled ? `${settled.outcome} · ${settled.agentId}` : "seal failed", "Run evidence"),
					settled ? parseTime(settled.endedAt) : 0,
					[
						run.runId,
						...(run.sessionId ? [run.sessionId] : []),
						...(settled
							? [settled.agentId, settled.connectionId, settled.runtimeId, settled.wireModelId, settled.outcome]
							: []),
					],
				),
			);
		}
		return artifacts;
	}
}

function runTitle(env: RunEnvelope): string {
	// The list leads with the outcome in the words the board and card use: `cancelled`, not the ledger's `canceled`.
	return safeTitle(`${plainOutcomeLabel(env.outcome ?? env.status)} · ${env.agentId} · ${env.task}`, env.id);
}

export function runArtifact(
	env: RunEnvelope,
	provider: Pick<ArtifactProvider, "category">,
	path: string,
	load: ViewArtifact["load"],
	verify?: ViewArtifact["verify"],
): ViewArtifact {
	return {
		id: env.id,
		category: provider.category,
		title: runTitle(env),
		timestamp: parseTime(env.endedAt ?? env.startedAt),
		sizeBytes: maybeSizeBytes(path),
		path,
		description: env.task,
		runId: env.id,
		...(env.sessionId ? { sessionId: env.sessionId } : {}),
		searchText: [env.id, env.agentId, env.task, env.connectionId, env.runtimeId, env.runtimeKind, env.cwd],
		load,
		...(verify !== undefined ? { verify } : {}),
	};
}

/** Finished runs by their sealed run record: the `run` category, whose id `/view verify` names (#434). */
export class RunRecordArtifactProvider implements ArtifactProvider {
	readonly category = "run" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const runs = listRunEnvelopes(this.deps);
		return runs
			.filter(
				(env) =>
					env.endedAt !== null &&
					maybeSizeBytes(telemetryJournalPath(telemetryRunDirectory(this.deps.stateDir, env.id))) !== undefined,
			)
			.map((env) => {
				const path = telemetryJournalPath(telemetryRunDirectory(this.deps.stateDir, env.id));
				return runArtifact(
					env,
					this,
					path,
					() => loadRunRecordSummary(this.deps.stateDir, env.id),
					async () => {
						const result = verifyRunRecordReport(this.deps.stateDir, env.id);
						if (!result.ok) return { ok: false, detail: result.reason };
						// A valid seal and a checked result are separate facts.
						return {
							ok: true,
							detail: result.verificationSummary ?? "run seal valid; result validation unknown",
							compromised: result.compromised,
						};
					},
				);
			});
	}
}
