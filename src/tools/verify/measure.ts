// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared scalar measurement core for declared catalog checks: runs the check once under the caller's sandbox policy,
 * extracts one finite numeric metric from its stdout (falling back to measured duration for `perf-budget` `wall_ms`),
 * and returns a content-addressed sha256 receipt of the run. Consumed by `services.verify.measure` and `compete`.
 */
import { sha256Hex } from "../../core/hash.js";
import { runCommandVector } from "../../core/safe-exec.js";
import type { MainSandboxPolicy } from "../../core/sandbox/main-session.js";
import { type DeclaredCheck, resolveProjectVerifierExecutionCwd } from "./catalog.js";
import { extractNumericPayloadText, parseNumericPayload } from "./numeric.js";
import { resolveVerifyCall } from "./resolve.js";
import { JUDGED_CHECK_MAX_OUTPUT_BYTES } from "./scripts.js";

export interface MeasureDeclaredCheckOptions {
	cwd: string;
	/** Catalog check id (resolved from `cwd`) or an admission-resolved `DeclaredCheck` whose `cwd` is remapped into `cwd`. */
	check: string | DeclaredCheck;
	/** Optional execution argv override (e.g. absolute repo paths remapped into a clean checkout); receipt still hashes `check.command`. */
	execCommand?: ReadonlyArray<string>;
	metric: string;
	/** Commit SHA bound into the measurement receipt (e.g. a candidate branch HEAD). */
	commit?: string;
	signal?: AbortSignal;
	shellSandbox?: MainSandboxPolicy;
	env?: Record<string, string>;
}

export interface RestoredScorerClosureSummary {
	count: number;
	sample: string[];
	truncated?: true;
}

export type MeasureDeclaredCheckOutcome =
	| {
			ok: true;
			ran: true;
			value: number;
			receipt: string;
			checkKind: DeclaredCheck["kind"];
			execution: "succeeded";
			restoredClosure?: RestoredScorerClosureSummary;
	  }
	| { ok: false; ran: false; reason: string }
	| {
			ok: false;
			ran: true;
			reason: string;
			receipt: string;
			checkKind: DeclaredCheck["kind"];
			execution: "aborted" | "timed-out" | "failed";
			restoredClosure?: RestoredScorerClosureSummary;
	  };

/** Read `metric` from a check's stdout; a perf-budget check's `wall_ms` falls back to the measured duration. */
function objectiveFromOutput(
	check: Pick<DeclaredCheck, "kind">,
	metric: string,
	stdout: string,
	durationMs: number,
): { ok: true; value: number } | { ok: false; reason: string } {
	const payload = parseNumericPayload(extractNumericPayloadText(stdout), "objective output");
	if (!(payload instanceof Error)) {
		const value = payload[metric];
		if (typeof value === "number" && Number.isFinite(value)) return { ok: true, value };
		if (value !== undefined) return { ok: false, reason: `'${metric}' is not one finite number` };
	}
	if (check.kind === "perf-budget" && metric === "wall_ms") return { ok: true, value: durationMs };
	return {
		ok: false,
		reason:
			payload instanceof Error
				? payload.message
				: `the payload has no '${metric}' key (${Object.keys(payload).join(", ")})`,
	};
}

function measureTail(stdout: string, stderr: string): string {
	const tail = `${stdout}${stderr}`.trim().slice(-400);
	return tail.length > 0 ? `: ${tail}` : "";
}

/** Validate a scalar measurement metric key; returns an error message or null when valid. */
export function validateMeasureMetric(metric: unknown): string | null {
	return typeof metric !== "string" || metric.length === 0 || metric.length > 200 ? "a metric is a non-empty key" : null;
}

/** Run one declared catalog check in `cwd`, extract `metric`, and return its value and sha256 receipt. */
export async function measureDeclaredCheck(options: MeasureDeclaredCheckOptions): Promise<MeasureDeclaredCheckOutcome> {
	const { cwd, check: target, execCommand, metric, commit, signal, shellSandbox, env } = options;
	const metricError = validateMeasureMetric(metric);
	if (metricError !== null) return { ok: false, ran: false, reason: metricError };
	let check: DeclaredCheck;
	if (typeof target === "string") {
		const resolution = resolveVerifyCall(cwd, { check: target });
		if (resolution.kind !== "catalog") {
			return {
				ok: false,
				ran: false,
				reason: resolution.kind === "unresolved" ? resolution.message : `'${target}' is not a check the project declares`,
			};
		}
		check = resolution.check;
	} else check = target;
	const [file, ...args] = execCommand ?? check.command;
	if (file === undefined) return { ok: false, ran: false, reason: `check '${check.id}' has an empty argv` };
	const at = resolveProjectVerifierExecutionCwd(check.cwd, cwd);
	if (at instanceof Error) return { ok: false, ran: false, reason: at.message };
	const result = await runCommandVector(file, args, {
		cwd: at,
		workspaceRoot: cwd,
		timeoutMs: check.timeoutMs,
		maxOutputBytes: JUDGED_CHECK_MAX_OUTPUT_BYTES,
		...(signal !== undefined ? { signal } : {}),
		...(shellSandbox !== undefined ? { shellSandbox } : {}),
		...(env !== undefined ? { env } : {}),
	});
	const measured = result.aborted
		? ({ ok: false, reason: "aborted" } as const)
		: result.timedOut
			? ({ ok: false, reason: `timed out after ${check.timeoutMs}ms` } as const)
			: result.outputCapped
				? ({ ok: false, reason: "output exceeded the judged-check ceiling" } as const)
				: result.exitCode !== 0
					? ({
							ok: false,
							reason: `exited with code ${result.exitCode ?? "?"}${measureTail(result.stdout, result.stderr)}`,
						} as const)
					: objectiveFromOutput(check, metric, result.stdout, result.durationMs);
	const failedExecution = result.aborted ? "aborted" : result.timedOut ? "timed-out" : "failed";
	const execution = measured.ok ? "succeeded" : failedExecution;
	const receipt = sha256Hex(
		JSON.stringify({
			contract: "pancode.measure.receipt",
			check: check.id,
			metric,
			kind: check.kind,
			argv: check.command,
			cwd: check.cwd,
			...(commit !== undefined ? { commit } : {}),
			execution,
			exitCode: result.exitCode,
			...(measured.ok ? { value: measured.value } : { reason: measured.reason }),
			stdoutDigest: sha256Hex(result.stdout),
		}),
	);
	return measured.ok
		? { ok: true, ran: true, value: measured.value, receipt, checkKind: check.kind, execution: "succeeded" }
		: { ok: false, ran: true, reason: measured.reason, receipt, checkKind: check.kind, execution: failedExecution };
}
