// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	carriesToolResultNote,
	recordedToolResultNotes,
	TOOL_RESULT_HOST_NOTES_KEY,
} from "../../core/reminder-framing.js";
import { skillActivationFromToolDetails } from "../../core/skill-activation.js";
import { ToolNames } from "../../core/tool-names.js";
import { CHAIN_OUTPUT_TRUNCATED_MARKER } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import { withoutTextHunks } from "../gateway-display.js";
import {
	registerChainObservationSteps,
	settleObservationCharge,
	shrinkPendingObservationHold,
} from "../observation.js";
import type { ToolInvokeOptions } from "../registry/contract.js";
import { boundedToolResultExcerpt, toolResultContextText } from "../result-disposition.js";
import type { ToolResult, ToolSpec } from "../tool-spec.js";
import { byteLength, truncateUtf8 } from "../truncate-utf8.js";
import { nulledNestedFieldHint } from "./misplaced-fields.js";

const CHAIN_MAX_STEPS = 16;
const CHAIN_RESULT_BYTES = 32 * 1024;

interface Step {
	id: string;
	capability: string;
	args: Record<string, unknown>;
	after: string[];
}

interface ChainDeps {
	getSpec(name: string): ToolSpec | undefined;
	call(name: string, args: Record<string, unknown>, options?: ToolInvokeOptions): Promise<ToolResult>;
}

type ChainStatus = "complete" | "paused" | "failed";

/**
 * Each step's byte allowance from the aggregate budget, by max-min fairness:
 * a step under an equal share of what is left keeps its whole text and its
 * unused bytes go to the larger steps. Every step fits whole when the sizes
 * sum within the budget, and the allowances never sum past it.
 */
function chainStepAllowances(sizes: ReadonlyArray<number>, budget: number): number[] {
	const allowances = [...sizes];
	const order = sizes.map((_, index) => index).sort((a, b) => (sizes[a] ?? 0) - (sizes[b] ?? 0) || a - b);
	let remaining = budget;
	order.forEach((index, rank) => {
		const share = Math.floor(remaining / (order.length - rank));
		const allowance = Math.min(sizes[index] ?? 0, share);
		allowances[index] = allowance;
		remaining -= allowance;
	});
	return allowances;
}

/**
 * Compute each settled non-exempt step's max-min fair text share of `CHAIN_RESULT_BYTES`.
 * Reused before scheduling each next wave to shrink deferred mixed-media holds and at final projection (#66).
 */
function budgetedStepAllowances(
	steps: ReadonlyArray<Step>,
	results: ReadonlyMap<string, ToolResult>,
	activationDetails: Record<string, unknown> | undefined,
): Map<string, number> {
	const budgeted = steps.flatMap((step) => {
		const result = results.get(step.id);
		if (result === undefined) return [];
		if (step.capability === ToolNames.Context && activationDetails === result.details) return [];
		return [step.id];
	});
	const allowances = chainStepAllowances(
		budgeted.map((id) => {
			const result = results.get(id);
			return result === undefined ? 0 : byteLength(toolResultContextText(result));
		}),
		CHAIN_RESULT_BYTES,
	);
	return new Map(budgeted.map((id, index) => [id, allowances[index] ?? 0]));
}

/** One settled step as the model reads it: raw output under its header, never JSON-escaped. */
interface ChainStepRow {
	id: string;
	capability: string;
	kind: ToolResult["kind"];
	/** The step's output after the per-step allowance, or the whole activation projection. */
	output: string;
	truncated: boolean;
}

/**
 * The line a settled step's raw output follows. Compaction proves a chained
 * skill load was fully visible by finding the child body directly under this
 * header (`historicalSkillReceipt` in src/domains/memory/compaction/compact.ts),
 * so a format change here must move there too.
 */
function chainStepHeader(row: Pick<ChainStepRow, "id" | "capability" | "kind" | "truncated">): string {
	// Step ids are validated; a capability is free text, and a line break in it
	// would open a forged section.
	const capability = row.capability.replace(/\s+/gu, " ");
	return `### step ${row.id} (${capability}): ${row.kind}${row.truncated ? ", truncated" : ""}`;
}

/**
 * The aggregate text: a status line, the boundary that stopped scheduling,
 * then every settled step in plan order. File contents and command output
 * stay byte-exact so the model can read them and quote them into an edit.
 * Also returns each row's exact UTF-8 byte span `[startByte, endByte)` inside
 * the rendered output so chain observation settlement excludes wrapper framing (#66).
 */
function renderChainOutput(input: {
	status: ChainStatus;
	total: number;
	rows: ReadonlyArray<ChainStepRow>;
	pending: ReadonlyArray<string>;
	boundary?: string;
}): { output: string; spans: ReadonlyMap<string, { startByte: number; endByte: number }> } {
	const noun = input.total === 1 ? "step" : "steps";
	const pending = input.pending.length > 0 ? ` Pending: ${input.pending.join(", ")}.` : "";
	const head = [`Chain ${input.status}: ${input.rows.length} of ${input.total} ${noun} settled.${pending}`];
	if (input.boundary !== undefined) head.push(`Boundary: ${input.boundary}`);
	const headerBlock = head.join("\n");
	const parts: string[] = [headerBlock];
	let offsetBytes = byteLength(headerBlock);
	const spans = new Map<string, { startByte: number; endByte: number }>();
	for (const row of input.rows) {
		const sectionHeader = `${chainStepHeader(row)}\n`;
		// `join("\n\n")` inserts two newline bytes before each step section.
		offsetBytes += 2 + byteLength(sectionHeader);
		const startByte = offsetBytes;
		offsetBytes += byteLength(row.output);
		spans.set(row.id, { startByte, endByte: offsetBytes });
		parts.push(`${sectionHeader}${row.output}`);
	}
	return { output: parts.join("\n\n"), spans };
}

function references(value: unknown, depth = 0): string[] {
	if (depth > 32) throw new Error("argument nesting exceeds 32");
	if (Array.isArray(value)) return value.flatMap((entry) => references(entry, depth + 1));
	if (!isRecord(value)) return [];
	if ("$from" in value) {
		if (
			typeof value.$from !== "string" ||
			!Array.isArray(value.path) ||
			value.path.some((part) => typeof part !== "string") ||
			Object.keys(value).some((key) => key !== "$from" && key !== "path")
		) {
			throw new Error("a result reference must be {$from:<step id>,path:[<keys>]}");
		}
		return [value.$from];
	}
	return Object.values(value).flatMap((entry) => references(entry, depth + 1));
}

const STEP_KEYS = ["id", "capability", "args", "after"];
const STEP_ID = /^[a-z][a-z0-9_-]{0,31}$/u;

/** An all-digit step id (`"1"`) is read as `s1`, the id an unnamed first step gets (C-8). */
function stepId(value: unknown): unknown {
	return typeof value === "string" && /^\d{1,31}$/u.test(value) ? `s${value}` : value;
}

/** The step's args with every all-digit `$from` read as {@link stepId} reads the id it names. */
function withStepIdRefs(value: unknown, depth = 0): unknown {
	if (depth > 32) return value;
	if (Array.isArray(value)) return value.map((entry) => withStepIdRefs(entry, depth + 1));
	if (!isRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [
			key,
			key === "$from" ? stepId(entry) : withStepIdRefs(entry, depth + 1),
		]),
	);
}

function shapeOf(value: unknown): string {
	return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

function parseSteps(value: unknown): Step[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > CHAIN_MAX_STEPS) {
		throw new Error(`steps must contain 1..${CHAIN_MAX_STEPS} operations`);
	}
	const parsed = value.map((entry, index): Omit<Step, "id"> & { id: string | undefined } => {
		const at = `steps[${index}]`;
		if (!isRecord(entry)) throw new Error(`${at} must be an object (got ${shapeOf(entry)})`);
		const unknown = Object.keys(entry).find((key) => !STEP_KEYS.includes(key));
		if (unknown !== undefined)
			throw new Error(`${at} has unknown key "${unknown}"; a step takes id, capability, args, after`);
		const id = stepId(entry.id);
		if (id !== undefined && (typeof id !== "string" || !STEP_ID.test(id)))
			throw new Error(`${at}.id must match ${STEP_ID.source}`);
		if (typeof entry.capability !== "string" || !entry.capability.trim())
			throw new Error(`${at}.capability must be a non-empty string`);
		// The envelope normalizer has already read a JSON-string args as its object.
		if (entry.args === undefined) throw new Error(`${at}.args is missing`);
		if (!isRecord(entry.args)) throw new Error(`${at}.args must be an object (got ${shapeOf(entry.args)})`);
		const args = withStepIdRefs(entry.args) as Record<string, unknown>;
		if (entry.after !== undefined && (!Array.isArray(entry.after) || entry.after.some((id) => typeof id !== "string")))
			throw new Error(`${at}.after must be an array of step ids`);
		if (entry.capability.trim() === ToolNames.Gateway) throw new Error("nested gateways are not chain steps");
		if (entry.capability.trim() === ToolNames.SelfCompact)
			throw new Error("self_compact must be called alone with gateway op=call");
		if (entry.capability.trim() === ToolNames.Finish)
			throw new Error("finish is never a chain step: call it directly as the only tool call in its response");
		return {
			id: id as string | undefined,
			capability: entry.capability.trim(),
			args,
			after: [...new Set([...((entry.after as string[]) ?? []).map((ref) => stepId(ref) as string), ...references(args)])],
		};
	});
	// A step without an id gets one by position that no explicit id or reference uses, so nothing can depend on it.
	const used = new Set(parsed.flatMap((step) => (step.id === undefined ? step.after : [step.id, ...step.after])));
	const steps = parsed.map((step, index): Step => {
		if (step.id !== undefined) return { ...step, id: step.id };
		let id = `s${index + 1}`;
		for (let n = 2; used.has(id); n++) id = `s${index + 1}_${n}`;
		used.add(id);
		return { ...step, id };
	});
	const seen = new Map<string, number>();
	steps.forEach((step, index) => {
		const first = seen.get(step.id);
		if (first !== undefined) throw new Error(`steps[${index}].id "${step.id}" repeats steps[${first}].id`);
		seen.set(step.id, index);
	});
	steps.forEach((step, index) => {
		const unknown = step.after.find((id) => !seen.has(id));
		if (unknown !== undefined) throw new Error(`steps[${index}] depends on unknown step id "${unknown}"`);
	});
	const visited = new Set<string>();
	while (visited.size < steps.length) {
		const ready = steps.filter((step) => !visited.has(step.id) && step.after.every((id) => visited.has(id)));
		if (ready.length === 0) throw new Error("dependency cycle");
		for (const step of ready) visited.add(step.id);
	}
	return steps;
}

function resultValue(result: ToolResult): Record<string, unknown> {
	const output = toolResultContextText(result);
	let json: unknown;
	try {
		json = JSON.parse(output);
	} catch {
		/* Text results are still addressable as output. */
	}
	return { output, details: result.details ?? {}, ...(json !== undefined ? { json } : {}) };
}

function bind(value: unknown, results: ReadonlyMap<string, ToolResult>): unknown {
	if (Array.isArray(value)) return value.map((entry) => bind(entry, results));
	if (!isRecord(value)) return value;
	if (typeof value.$from === "string") {
		const result = results.get(value.$from);
		if (result?.kind !== "ok") throw new Error(`no successful result for ${value.$from}`);
		let selected: unknown = resultValue(result);
		for (const key of value.path as string[]) {
			if (
				(!isRecord(selected) && !Array.isArray(selected)) ||
				["__proto__", "prototype", "constructor"].includes(key) ||
				!Object.hasOwn(selected, key)
			)
				throw new Error(`missing result path for ${value.$from}`);
			selected = (selected as Record<string, unknown>)[key];
		}
		return structuredClone(selected);
	}
	return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, bind(entry, results)]));
}

/** A bounded dependency plan. Every operation retains its own validation, admission, and hooks. */
export async function runGatewayChain(
	value: unknown,
	deps: ChainDeps,
	options?: ToolInvokeOptions,
): Promise<ToolResult> {
	let steps: Step[];
	try {
		steps = parseSteps(value);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const hint = nulledNestedFieldHint(reason, { steps: value });
		return {
			kind: "error",
			message: `gateway: invalid chain: ${reason}${hint !== null ? `\n${hint}` : ""}`,
		};
	}
	const results = new Map<string, ToolResult>();
	const executedArgs = new Map<string, Record<string, unknown>>();
	/** Steps whose `$from` binding failed: they settled as failures without ever running. */
	const bindingErrors = new Map<string, string>();
	let boundary: string | undefined;
	let terminal = false;
	let activationDetails: Record<string, unknown> | undefined;
	const parallel = (step: Step): boolean => {
		const spec = deps.getSpec(step.capability);
		// Unknown/MCP operations stay serial. Activation changes the next step's
		// permission surface; it must not race other operations, even though the
		// context tool's ordinary observation modes support concurrency.
		return (
			spec?.executionMode === "parallel" &&
			spec.baseActionClass === "read" &&
			spec.safetyCall === undefined &&
			step.capability !== ToolNames.Context
		);
	};
	/** Each step's own span, so `run --json` gives a chain step's end frame the duration a direct call's carries. */
	const durations = new Map<string, number>();
	const execute = async (step: Step): Promise<void> => {
		let args: Record<string, unknown>;
		try {
			args = bind(step.args, results) as Record<string, unknown>;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			bindingErrors.set(step.id, message);
			results.set(step.id, { kind: "error", message });
			boundary = `step ${step.id} failed; review its evidence before continuing`;
			return;
		}
		const started = performance.now();
		try {
			executedArgs.set(step.id, args);
			const result = await deps.call(step.capability, args, {
				...options,
				// Each step is a distinct operation, so loop/budget accounting must
				// count it even though the outer gateway was already counted.
				nested: false,
				...(options?.toolCallId ? { toolCallId: `${options.toolCallId}:${step.id}` } : {}),
			});
			results.set(step.id, result);
			if (result.kind === "error") boundary = `step ${step.id} failed; review its evidence before continuing`;
			if (result.kind === "ok" && result.terminate === true) {
				terminal = true;
				boundary = `step ${step.id} completed the turn`;
			}
			if (
				step.capability === ToolNames.Context &&
				result.kind === "ok" &&
				skillActivationFromToolDetails(result.details)
			) {
				activationDetails = result.details;
				boundary = `skill loaded by ${step.id}; apply its instructions before continuing`;
			}
			if (step.capability === ToolNames.AskUser && result.kind === "ok")
				boundary = `operator replied to ${step.id}; reason from the answer before continuing`;
		} catch (error) {
			results.set(step.id, { kind: "error", message: error instanceof Error ? error.message : String(error) });
			boundary = `step ${step.id} failed; review its evidence before continuing`;
		} finally {
			durations.set(step.id, Math.round(Math.max(0, performance.now() - started)));
		}
	};
	try {
		while (results.size < steps.length && boundary === undefined) {
			if (options?.signal?.aborted) {
				boundary = "chain cancelled";
				break;
			}
			const ready = steps.filter(
				(step) => !results.has(step.id) && step.after.every((id) => results.get(id)?.kind === "ok"),
			);
			const first = ready[0];
			if (!first) break;
			if (results.size > 0) {
				// Before scheduling the next wave, shrink each deferred mixed-media text hold to its current
				// share of CHAIN_RESULT_BYTES (keeping pending image bytes) so oversized text cannot starve
				// later steps before final outer settlement (#66).
				const currentAllowances = budgetedStepAllowances(steps, results, activationDetails);
				for (const [id, allowance] of currentAllowances) {
					const settled = results.get(id);
					if (settled !== undefined) shrinkPendingObservationHold(settled, allowance);
				}
			}
			if (parallel(first)) await Promise.all(ready.filter(parallel).slice(0, 4).map(execute));
			else await execute(first);
		}
		// The context tool already budgets activation instructions. Preserve that
		// projection so it can be read before another operation; the other settled
		// steps share the aggregate budget, measured before anything is cut.
		const allowanceOf = budgetedStepAllowances(steps, results, activationDetails);
		const markerBytes = byteLength(CHAIN_OUTPUT_TRUNCATED_MARKER);
		const projectedOutput = (step: Step, result: ToolResult): string => {
			const output = toolResultContextText(result);
			const allowance = allowanceOf.get(step.id);
			if (allowance === undefined || byteLength(output) <= allowance) return output;
			// A failure's diagnostic (the assertion, the file and line) sits at its end.
			if (result.kind === "error") return boundedToolResultExcerpt(output, allowance);
			return truncateUtf8(output, Math.max(0, allowance - markerBytes), CHAIN_OUTPUT_TRUNCATED_MARKER);
		};
		const rows = steps.flatMap((step): ChainStepRow[] => {
			const result = results.get(step.id);
			if (result === undefined) return [];
			const output = projectedOutput(step, result);
			const truncated = output !== toolResultContextText(result);
			return [
				{
					id: step.id,
					capability: step.capability,
					kind: result.kind,
					output,
					truncated,
				},
			];
		});
		const pending = steps.filter((step) => !results.has(step.id)).map((step) => step.id);
		const failed = rows.some((row) => row.kind === "error");
		const rendered = renderChainOutput({
			status: failed ? "failed" : terminal ? "complete" : boundary ? "paused" : "complete",
			total: steps.length,
			rows,
			pending,
			...(boundary ? { boundary } : {}),
		});
		const { output, spans } = rendered;
		// Each step's notes were appended and recorded by its own nested registry
		// call; the chain hands on those its projected section still carries, and
		// the registry keeps them only because it delegated this chain itself.
		const hostNotes = rows.flatMap((row) =>
			recordedToolResultNotes(results.get(row.id)?.details).filter((note) => carriesToolResultNote(row.output, note)),
		);
		const details = {
			...activationDetails,
			...(activationDetails ? { capability: ToolNames.Context } : {}),
			...(hostNotes.length > 0 ? { [TOOL_RESULT_HOST_NOTES_KEY]: hostNotes } : {}),
			op: "chain",
			// `truncated` lets a consumer tell a complete step from a cut one
			// without reading the model-facing text.
			steps: rows.map(({ id, capability, kind, truncated }) => ({ id, capability, kind, truncated })),
			pending,
			chainResults: [...results].flatMap(([id, result]): Array<Record<string, unknown>> => {
				const step = steps.find((candidate) => candidate.id === id);
				if (!step) return [];
				const bindingError = bindingErrors.get(step.id);
				if (bindingError !== undefined) {
					// A failed binding is a settled failure that never ran. It carries no
					// `args`, because no arguments were ever resolved or executed, so every
					// consumer that counts executed operations skips it; displays and
					// eviction still see the failure through `bindingError`.
					return [
						{
							id: step.id,
							capability: step.capability,
							isError: true,
							bindingError,
							durationMs: 0,
							requestedArgs: step.args,
							result: {
								content: [{ type: "text", text: projectedOutput(step, result) }],
								details: { kind: "error" },
							},
						},
					];
				}
				const args = executedArgs.get(step.id);
				if (!result || !args) return [];
				return [
					{
						id: step.id,
						capability: step.capability,
						args,
						isError: result.kind === "error",
						durationMs: durations.get(step.id) ?? 0,
						result: {
							content: [{ type: "text", text: projectedOutput(step, result) }],
							details: { ...withoutTextHunks(result).details, kind: result.kind },
						},
					},
				];
			}),
		};
		// Preserve original completion-order image enumeration so greedy image acceptance keeps its order (#66).
		const chainImages = failed
			? []
			: [...results.values()].flatMap((result) => (result.kind === "ok" ? (result.images ?? []) : []));
		// Reconcile every step's observation once in the outer registry against its exact retained row byte span,
		// row truncation fact and surviving images matched by identity (#66).
		const observationSteps = rows.flatMap((row) => {
			const result = results.get(row.id);
			const span = spans.get(row.id);
			if (result === undefined || span === undefined) return [];
			return [
				{
					result,
					startByte: span.startByte,
					endByte: span.endByte,
					truncated: row.truncated,
					images: !failed && result.kind === "ok" ? (result.images ?? []) : [],
				},
			];
		});
		const chainResult: ToolResult = failed
			? { kind: "error", message: output, details }
			: {
					kind: "ok",
					output,
					details,
					images: chainImages,
					...(terminal ? { terminate: true } : {}),
				};
		return registerChainObservationSteps(chainResult, output, observationSteps);
	} catch (error) {
		// Release any deferred step observation holds if aggregation threw unexpectedly (#66).
		for (const result of results.values()) settleObservationCharge(result, 0);
		throw error;
	}
}
