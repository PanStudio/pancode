// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { aaLabel } from "./grader.ts";
import { renderUsdLimit, renderUsdSpend } from "./render.ts";
import { countedIterations, type ResearchCampaignView } from "./report.ts";
import type {
	ResearchAgentAutonomy,
	ResearchCost,
	ResearchDirection,
	ResearchGateResult,
	ResearchGateTally,
} from "./types.ts";

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "gu");
const SEPARATOR_LINE = /^[\s=\-_─━═*•·]+$/u;
const GATE_SUMMARY_MAX_CHARS = 240;
const GATE_DISPLAY_MAX_CHARS = 120;

function stripAnsi(text: string): string {
	return text.replace(ANSI_ESCAPE, "");
}

function matchCount(clause: string, pattern: RegExp): number | undefined {
	const match = pattern.exec(clause);
	return match?.[1] === undefined ? undefined : Number.parseInt(match[1], 10);
}

function parseNodeTestTally(lines: ReadonlyArray<string>): ResearchGateTally | undefined {
	let current: Record<string, number> = {};
	let last: Record<string, number> | undefined;
	const commit = (): void => {
		if (current.pass !== undefined || current.fail !== undefined) last = current;
		current = {};
	};
	for (const line of lines) {
		const match = /^(?:ℹ|#)\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)$/u.exec(line);
		if (match !== null) {
			const key = match[1] as string;
			const value = match[2] as string;
			if (key !== "duration_ms" && key !== "suites") current[key] = Number.parseInt(value, 10);
		} else if (line.length > 0) {
			commit();
		}
	}
	commit();
	if (last === undefined) return undefined;
	const passed = last.pass ?? 0;
	const failed = (last.fail ?? 0) + (last.cancelled ?? 0);
	const skipped = (last.skipped ?? 0) + (last.todo ?? 0);
	const total = last.tests ?? passed + failed + skipped;
	return { passed, failed, ...(skipped > 0 ? { skipped } : {}), total, runner: "node:test" };
}

function parseVitestTally(lines: ReadonlyArray<string>): ResearchGateTally | undefined {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const match = /^Tests\s+(.+?)\s*\((\d+)\)$/u.exec(lines[index] as string);
		if (match === null) continue;
		const clause = match[1] as string;
		const p = matchCount(clause, /\b(\d+)\s+passed\b/u);
		const f = matchCount(clause, /\b(\d+)\s+failed\b/u);
		const s = matchCount(clause, /\b(\d+)\s+skipped\b/u);
		const t = matchCount(clause, /\b(\d+)\s+todo\b/u);
		if (p === undefined && f === undefined && s === undefined && t === undefined) continue;
		const passed = p ?? 0;
		const failed = f ?? 0;
		const skipped = (s ?? 0) + (t ?? 0);
		return {
			passed,
			failed,
			...(skipped > 0 ? { skipped } : {}),
			total: Number.parseInt(match[2] as string, 10),
			runner: "vitest",
		};
	}
	return undefined;
}

function parseJestTally(lines: ReadonlyArray<string>): ResearchGateTally | undefined {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const match = /^Tests:\s+(.+?),\s*(\d+)\s+total$/u.exec(lines[index] as string);
		if (match === null) continue;
		const clause = match[1] as string;
		const p = matchCount(clause, /\b(\d+)\s+passed\b/u);
		const f = matchCount(clause, /\b(\d+)\s+failed\b/u);
		const s = matchCount(clause, /\b(\d+)\s+skipped\b/u);
		const pending = matchCount(clause, /\b(\d+)\s+pending\b/u);
		const todo = matchCount(clause, /\b(\d+)\s+todo\b/u);
		if (p === undefined && f === undefined && s === undefined && pending === undefined && todo === undefined) continue;
		const passed = p ?? 0;
		const failed = f ?? 0;
		const skipped = (s ?? 0) + (pending ?? 0) + (todo ?? 0);
		return {
			passed,
			failed,
			...(skipped > 0 ? { skipped } : {}),
			total: Number.parseInt(match[2] as string, 10),
			runner: "jest",
		};
	}
	return undefined;
}

function parseCargoTestTally(lines: ReadonlyArray<string>): ResearchGateTally | undefined {
	let matched = false;
	let passed = 0;
	let failed = 0;
	let ignored = 0;
	for (const line of lines) {
		const match = /^test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored\b/u.exec(line);
		if (match === null) continue;
		matched = true;
		passed += Number.parseInt(match[1] as string, 10);
		failed += Number.parseInt(match[2] as string, 10);
		ignored += Number.parseInt(match[3] as string, 10);
	}
	if (!matched) return undefined;
	return {
		passed,
		failed,
		...(ignored > 0 ? { skipped: ignored } : {}),
		total: passed + failed + ignored,
		runner: "cargo test",
	};
}

function parsePytestTally(lines: ReadonlyArray<string>): ResearchGateTally | undefined {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const match = /^=*\s*(.+?)\s+in\s+\d+(?:\.\d+)?s(?:\s+\([^)]*\))?\s*=*$/u.exec(lines[index] as string);
		if (match === null) continue;
		const clause = match[1] as string;
		const p = matchCount(clause, /\b(\d+)\s+passed\b/u);
		const f = matchCount(clause, /\b(\d+)\s+failed\b/u);
		const err = matchCount(clause, /\b(\d+)\s+errors?\b/u);
		const s = matchCount(clause, /\b(\d+)\s+skipped\b/u);
		const xf = matchCount(clause, /\b(\d+)\s+xfailed\b/u);
		const xp = matchCount(clause, /\b(\d+)\s+xpassed\b/u);
		if (p === undefined && f === undefined && err === undefined && s === undefined) continue;
		const passed = (p ?? 0) + (xp ?? 0);
		const failed = (f ?? 0) + (err ?? 0);
		const skipped = (s ?? 0) + (xf ?? 0);
		return {
			passed,
			failed,
			...(skipped > 0 ? { skipped } : {}),
			total: passed + failed + skipped,
			runner: "pytest",
		};
	}
	return undefined;
}

function parseGoTestTally(lines: ReadonlyArray<string>): ResearchGateTally | undefined {
	let passed = 0;
	let failed = 0;
	let skipped = 0;
	for (const line of lines) {
		const match = /^---\s+(PASS|FAIL|SKIP):\s+\S+/u.exec(line);
		if (match === null) continue;
		if (match[1] === "PASS") passed += 1;
		else if (match[1] === "FAIL") failed += 1;
		else skipped += 1;
	}
	if (passed + failed + skipped > 0) {
		return {
			passed,
			failed,
			...(skipped > 0 ? { skipped } : {}),
			total: passed + failed + skipped,
			runner: "go test",
		};
	}
	let pkgOk = 0;
	let pkgFail = 0;
	for (const line of lines) {
		const match = /^(ok|FAIL)\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))/u.exec(line);
		if (match === null) continue;
		if (match[1] === "ok") pkgOk += 1;
		else pkgFail += 1;
	}
	if (pkgOk + pkgFail > 0) {
		return { passed: pkgOk, failed: pkgFail, total: pkgOk + pkgFail, runner: "go test" };
	}
	return undefined;
}

function formatGateTally(tally: ResearchGateTally): string {
	const parts: string[] = [];
	if (tally.passed > 0 || tally.failed === 0) parts.push(`${tally.passed} passed`);
	if (tally.failed > 0 || (tally.passed === 0 && (tally.skipped ?? 0) === 0)) parts.push(`${tally.failed} failed`);
	if (tally.skipped !== undefined && tally.skipped > 0) parts.push(`${tally.skipped} skipped`);
	return parts.join(", ");
}

function clipText(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/**
 * Summarize a gate check's output into a parsed test-runner tally when recognized (node:test, vitest, jest,
 * pytest, cargo test, go test) or the last meaningful non-empty lines otherwise.
 */
export function summarizeGateOutput(text: string): { tally?: ResearchGateTally; summary: string } {
	const lines = stripAnsi(text)
		.split(/\r?\n/u)
		.map((line) => line.trim());
	const tally =
		parseNodeTestTally(lines) ??
		parseVitestTally(lines) ??
		parseJestTally(lines) ??
		parseCargoTestTally(lines) ??
		parsePytestTally(lines) ??
		parseGoTestTally(lines);
	if (tally !== undefined) return { tally, summary: formatGateTally(tally) };
	const meaningful = lines.filter((line) => line.length > 0 && !SEPARATOR_LINE.test(line));
	const summary = clipText(meaningful.slice(-2).join(" | "), GATE_SUMMARY_MAX_CHARS);
	return { summary };
}

function formatGateResult(gate: ResearchGateResult): string {
	const status = `${gate.check} ${gate.passed ? "pass" : "fail"}`;
	const details: string[] = [];
	if (gate.exitCode !== undefined && gate.exitCode !== null) details.push(`exit ${gate.exitCode}`);
	const note = gate.tally !== undefined ? formatGateTally(gate.tally) : clipText(gate.summary, GATE_DISPLAY_MAX_CHARS);
	if (note.length > 0) details.push(note);
	else if (gate.exitCode === null && gate.execution.length > 0) details.push(gate.execution);
	return details.length > 0 ? `${status} (${details.join(", ")})` : status;
}

/**
 * One line for a grade. Given the objective, an `unchanged` verdict whose interval excludes zero is named for what
 * it is: a real move smaller than the minimum improvement, toward better or worse. The verdict itself, and so the
 * archiving, stays `unchanged`.
 */
export function describeGrade(
	result: {
		verdict: string;
		delta: number | null;
		ci: { low: number; high: number } | null;
	},
	objective?: { direction: ResearchDirection; minImprovement: number },
): string {
	const delta = result.delta === null ? "delta n/a" : `median delta ${pct(result.delta)}`;
	const ci = result.ci === null ? "CI n/a" : `95% CI [${pct(result.ci.low)}, ${pct(result.ci.high)}]`;
	return `${gradeLabel(result, objective)}, ${delta}, ${ci}`;
}

function gradeLabel(
	result: { verdict: string; delta: number | null; ci: { low: number; high: number } | null },
	objective: { direction: ResearchDirection; minImprovement: number } | undefined,
): string {
	const { ci, delta } = result;
	if (result.verdict !== "unchanged" || objective === undefined || ci === null || delta === null) return result.verdict;
	if (ci.low <= 0 && ci.high >= 0) return result.verdict;
	const better = objective.direction === "min" ? ci.high < 0 : ci.low > 0;
	const required = objective.direction === "min" ? -objective.minImprovement : objective.minImprovement;
	return better
		? `below threshold (${pct(delta)} vs required ${pct(required)})`
		: `small regression (${pct(delta)}, inside the ±${(objective.minImprovement * 100).toFixed(2)}% threshold)`;
}

function pct(value: number | null): string {
	return value === null ? "n/a" : `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)}%`;
}

function costText(cost: ResearchCost | null): string {
	if (cost === null) return "-";
	if (cost.kind === "free") return "free";
	if (cost.kind === "unknown") return "unknown";
	return renderUsdSpend(cost.usd, { estimated: cost.kind === "estimated", unpriced: false });
}

function spendText(view: ResearchCampaignView): string {
	const spend = view.spend;
	const known = renderUsdSpend(spend.usd, { estimated: spend.estimated, unpriced: spend.unknownRuns > 0 });
	return spend.unknownRuns > 0 ? `${known}; ${spend.unknownRuns} run(s) had unknown spend` : known;
}

/** One clause naming a yolo run's pause and open decisions, or empty when there is nothing to say. */
function autonomyText(audit: ResearchAgentAutonomy | null): string {
	if (audit === null) return "";
	const open = audit.openDecisions.length + audit.openDecisionsOmitted;
	const parts = [
		...(audit.halted !== null ? [`yolo paused (${audit.halted.kind})`] : []),
		...(open > 0 ? [`${open} open decision${open === 1 ? "" : "s"}`] : []),
	];
	return parts.length > 0 ? `; ${parts.join(", ")}` : "";
}

function isAaInconclusive(aa: ResearchCampaignView["aa"]): boolean {
	return aa !== null && !aa.noisy && aa.grade.classification !== "unchanged";
}

export function campaignStatusLines(view: ResearchCampaignView): string[] {
	const { campaign } = view;
	const objective = campaign.objective;
	const aaInconclusive = isAaInconclusive(view.aa);
	const usedIterations = countedIterations(view.iterations);
	const interruptedIterations = view.iterations.filter((entry) => entry.outcome === "interrupted").length;
	const lines = [
		`campaign ${campaign.id} (${view.state}${view.stop !== null ? `: ${view.stop.reason}` : ""})`,
		`objective: ${objective.direction} ${objective.metric} from check ${objective.check}; min improvement ${pct(objective.minImprovement)}, ${objective.trials} pairs`,
		`gates: ${campaign.gates.length > 0 ? campaign.gates.join(", ") : "none"}; scope: ${campaign.scope.length > 0 ? campaign.scope.join(", ") : "any unprotected file"}`,
		`protected: ${campaign.protected.join(", ")}`,
		`agent: autonomy ${campaign.agent.autonomy === "yolo" ? "yolo (contained: sandbox, safety judge and autonomous caps on; a call that needs you is refused and recorded as an open decision)" : "default"}`,
		`branch: ${campaign.ref.replace("refs/heads/", "")} at ${view.best.slice(0, 12)} (base ${campaign.base.slice(0, 12)}, ${view.ratchets} ratchet${view.ratchets === 1 ? "" : "s"}${aaInconclusive && view.ratchets > 0 ? "; noise not measured" : ""})`,
		`budget: ${usedIterations}/${campaign.budget.maxIterations} iterations${interruptedIterations > 0 ? ` (${interruptedIterations} interrupted, not counted)` : ""}${campaign.budget.maxWallMinutes !== undefined ? `, ${campaign.budget.maxWallMinutes} min wall` : ""}${campaign.budget.maxCostUsd !== undefined ? `, ${renderUsdLimit(campaign.budget.maxCostUsd)} cap` : ""}; spend ${spendText(view)}`,
	];
	if (view.aa !== null)
		lines.push(
			`A/A: ${view.aa.noisy ? "noisy" : aaLabel(view.aa.grade)}${view.aa.noisy && view.aa.allowed ? " (allowed)" : ""}; ${describeGrade(view.aa.grade, objective)}`,
		);
	if (aaInconclusive)
		lines.push(
			"note: A/A check was inconclusive (baseline noise not measured); ratcheting was permitted and kept results are marked noise not measured",
		);
	for (const iteration of view.iterations) {
		const graded = iteration.grade !== null ? `; ${describeGrade(iteration.grade, objective)}` : "";
		const gates = iteration.gates.length > 0 ? `; gates ${iteration.gates.map(formatGateResult).join(", ")}` : "";
		const noiseNote = aaInconclusive && iteration.outcome === "ratcheted" ? " (noise not measured)" : "";
		lines.push(
			`  it-${String(iteration.iteration).padStart(4, "0")}  ${iteration.outcome}${noiseNote}${graded}${gates}${autonomyText(iteration.autonomy)}; cost ${costText(iteration.cost)}${iteration.outcome !== "ratcheted" && iteration.detail.length > 0 && iteration.grade === null ? `; ${iteration.detail}` : ""}`,
		);
	}
	const open = view.iterations.flatMap((iteration) =>
		(iteration.autonomy?.openDecisions ?? []).map(
			(decision) =>
				`  it-${String(iteration.iteration).padStart(4, "0")}  ${decision.tool} \`${decision.command}\` (${decision.kind}${decision.rule !== undefined ? `, rule ${decision.rule}` : ""})`,
		),
	);
	if (open.length > 0) lines.push("open decisions left for you:", ...open);
	if (view.stop !== null) lines.push(`stopped: ${view.stop.reason}: ${view.stop.detail}`);
	if (view.unreadableJournalLines > 0)
		lines.push(`note: ${view.unreadableJournalLines} journal line(s) were unreadable`);
	return lines;
}
