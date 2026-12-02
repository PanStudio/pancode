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
	check: string;
	metric: string;
	signal?: AbortSignal;
	shellSandbox?: MainSandboxPolicy;
}

export type MeasureDeclaredCheckOutcome =
	| {
			ok: true;
			value: number;
			receipt: string;
			checkKind: DeclaredCheck["kind"];
			execution: "succeeded";
	  }
	| {
			ok: false;
			reason: string;
			receipt?: string;
			checkKind?: DeclaredCheck["kind"];
			execution?: "aborted" | "timed-out" | "failed";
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

/** Run one declared catalog check in `cwd`, extract `metric`, and return its value and sha256 receipt. */
export async function measureDeclaredCheck(options: MeasureDeclaredCheckOptions): Promise<MeasureDeclaredCheckOutcome> {
	const { cwd, check: name, metric, signal, shellSandbox } = options;
	if (typeof metric !== "string" || metric.length === 0 || metric.length > 200) {
		return { ok: false, reason: "a metric is a non-empty key" };
	}
	const resolution = resolveVerifyCall(cwd, { check: name });
	if (resolution.kind !== "catalog") {
		return {
			ok: false,
			reason: resolution.kind === "unresolved" ? resolution.message : `'${name}' is not a check the project declares`,
		};
	}
	const check = resolution.check;
	const [file, ...args] = check.command;
	if (file === undefined) return { ok: false, reason: `check '${check.id}' has an empty argv` };
	const at = resolveProjectVerifierExecutionCwd(check.cwd, cwd);
	if (at instanceof Error) return { ok: false, reason: at.message };
	const result = await runCommandVector(file, args, {
		cwd: at,
		workspaceRoot: cwd,
		timeoutMs: check.timeoutMs,
		maxOutputBytes: JUDGED_CHECK_MAX_OUTPUT_BYTES,
		...(signal !== undefined ? { signal } : {}),
		...(shellSandbox !== undefined ? { shellSandbox } : {}),
	});
	const measured: { ok: true; value: number } | { ok: false; reason: string } = result.aborted
		? { ok: false, reason: "aborted" }
		: result.timedOut
			? { ok: false, reason: `timed out after ${check.timeoutMs}ms` }
			: result.outputCapped
				? { ok: false, reason: "output exceeded the judged-check ceiling" }
				: result.exitCode !== 0
					? {
							ok: false,
							reason: `exited with code ${result.exitCode ?? "?"}${measureTail(result.stdout, result.stderr)}`,
						}
					: objectiveFromOutput(check, metric, result.stdout, result.durationMs);
	const failureExecution: "aborted" | "timed-out" | "failed" = result.aborted
		? "aborted"
		: result.timedOut
			? "timed-out"
			: "failed";
	const execution = measured.ok ? "succeeded" : failureExecution;
	const receipt = sha256Hex(
		JSON.stringify({
			contract: "pancode.measure.receipt",
			check: name,
			metric,
			kind: check.kind,
			execution,
			exitCode: result.exitCode,
			...(measured.ok ? { value: measured.value } : { reason: measured.reason }),
			stdoutDigest: sha256Hex(result.stdout),
		}),
	);
	if (measured.ok) {
		return { ok: true, value: measured.value, receipt, checkKind: check.kind, execution: "succeeded" };
	}
	return { ok: false, reason: measured.reason, receipt, checkKind: check.kind, execution: failureExecution };
}
