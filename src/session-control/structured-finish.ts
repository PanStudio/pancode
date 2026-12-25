// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `run --output-schema` (SPEC 6.8): the host's structured finish. The schema is checked at preflight, the final
 * answer is parsed and validated by the host with no prose mining, and the main agent gets one repair turn that may
 * call no tool. The validator (TypeBox `Value`) loads by dynamic import only when a run gives a schema, so nothing
 * here widens the instant shell's Stage 0 closure.
 */
import { readFileSync, statSync } from "node:fs";
import { RESPONSE_SCHEMA_MAX_SERIALIZED_BYTES } from "../core/response-schema.js";
import type { TurnConstraints } from "../core/turn-constraints.js";

/** Every `--output-schema` refusal starts with this, which the v2 envelope reads as cause `schema_unsupported`. */
export const OUTPUT_SCHEMA_REFUSAL_PREFIX = "pancode run: --output-schema: ";

/** A refused schema is C17 `schema_unsupported` (SPEC 6.8), refused before any model call. */
type OutputSchemaLoad =
	| { ok: true; schema: Record<string, unknown> }
	| { ok: false; slug: "schema_unsupported"; reason: string };

export type StructuredVerdict =
	| { ok: true; value: Record<string, unknown>; json: string }
	| { ok: false; errors: string[] };

const MAX_ERRORS = 20;

/**
 * Read and check the schema file: JSON, at most 64 KiB, an object root (`type: "object"`), `$ref` only into this
 * document's `#/$defs/`, and valid under the meta-schema of the draft it names, since the host validator lets every
 * value pass a keyword it cannot read. No provider dialect subset applies here: the host, not the provider, enforces the
 * schema. A task envelope's inline `output.schema` (SPEC 6.3) takes the same checks, its serialized size standing in for
 * the file's.
 */
export async function loadOutputSchema(
	source: string | { readonly inline: unknown; readonly label: string },
): Promise<OutputSchemaLoad> {
	if (typeof source !== "string") {
		const size = Buffer.byteLength(JSON.stringify(source.inline) ?? "", "utf8");
		if (size > RESPONSE_SCHEMA_MAX_SERIALIZED_BYTES)
			return {
				ok: false,
				slug: "schema_unsupported",
				reason: `${source.label} is larger than ${RESPONSE_SCHEMA_MAX_SERIALIZED_BYTES} bytes`,
			};
		return checkOutputSchema(source.inline);
	}
	const file = source;
	let raw: string;
	try {
		if (statSync(file).size > RESPONSE_SCHEMA_MAX_SERIALIZED_BYTES)
			return {
				ok: false,
				slug: "schema_unsupported",
				reason: `${file} is larger than ${RESPONSE_SCHEMA_MAX_SERIALIZED_BYTES} bytes`,
			};
		raw = readFileSync(file, "utf8");
	} catch (error) {
		return {
			ok: false,
			slug: "schema_unsupported",
			reason: `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (error) {
		return {
			ok: false,
			slug: "schema_unsupported",
			reason: `${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return checkOutputSchema(value);
}

async function checkOutputSchema(value: unknown): Promise<OutputSchemaLoad> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return {
			ok: false,
			slug: "schema_unsupported",
			reason: 'the schema must be a JSON object whose root type is "object"',
		};
	const root = (value as Record<string, unknown>).type;
	if (root !== "object")
		return {
			ok: false,
			slug: "schema_unsupported",
			reason: `the schema root type must be "object" (got ${root === undefined ? "none" : JSON.stringify(root)})`,
		};
	const schema = value as Record<string, unknown>;
	const [{ Value }, { Errors, Meta }] = await Promise.all([import("typebox/value"), import("typebox/schema")]);
	let reason: string | null = null;
	try {
		const ref = unresolvedRef(schema, (pointer) => Value.Pointer.Has(schema, decodeURIComponent(pointer)));
		const { $schema: draft, ...body } = schema;
		const wrong = Errors(metaSchema(Meta, draft), body)[1][0];
		if (ref !== null) reason = `$ref ${JSON.stringify(ref)} names nothing under #/$defs/ in this schema`;
		else if (wrong !== undefined) {
			const allowed = "allowedValues" in wrong.params ? `: ${wrong.params.allowedValues.join(", ")}` : "";
			reason = `the schema is wrong at ${wrong.instancePath || "/"}: it ${wrong.message}${allowed}`;
		} else Value.Check(schema, {});
	} catch (error) {
		reason = `the host validator cannot use this schema: ${error instanceof Error ? error.message : String(error)}`;
	}
	return reason === null ? { ok: true, schema } : { ok: false, slug: "schema_unsupported", reason };
}

/**
 * The meta-schema of the draft an address names, 2020-12 for one that names none or none known here. Files write the
 * scheme and the empty fragment either way. Draft-03 is left out: it admits any `type`, and the host validator does not
 * read its boolean `required`.
 */
function metaSchema(known: Readonly<Record<string, object>>, draft: unknown): object {
	const bare = (address: unknown) => String(address).replace(/^https?:|#$/gu, "");
	const named = Object.keys(known).find((address) => !address.includes("draft-03") && bare(address) === bare(draft));
	return known[named ?? "https://json-schema.org/draft/2020-12/schema"] ?? {};
}

/** The first `$ref` (or `$dynamicRef`) that names nothing in this document's `#/$defs/`, else null. */
function unresolvedRef(value: unknown, defined: (pointer: string) => boolean): string | null {
	if (typeof value !== "object" || value === null) return null;
	for (const [key, child] of Object.entries(value)) {
		if (
			(key === "$ref" || key === "$dynamicRef") &&
			(typeof child !== "string" || !child.startsWith("#/$defs/") || !defined(child.slice(1)))
		)
			return typeof child === "string" ? child : JSON.stringify(child);
		const found = unresolvedRef(child, defined);
		if (found !== null) return found;
	}
	return null;
}

/** The one line and the schema appended to the task text; no tool or system fragment varies (D8). */
export function outputSchemaInstruction(schema: Record<string, unknown>): string {
	return [
		"Finish with your final answer as one JSON object, and nothing else, that validates against this JSON Schema:",
		"```json",
		JSON.stringify(schema),
		"```",
	].join("\n");
}

/**
 * The task line for a worker that seals a mutation report: the report keeps its own shape, and its `summary`, the
 * contract's deliverable field, carries the caller's object as a JSON string the host validates.
 */
export function outputSchemaSummaryInstruction(schema: Record<string, unknown>): string {
	return [
		"Your result report keeps its own shape. Set its summary field to one JSON object, serialized as a string and nothing else, that validates against this JSON Schema:",
		"```json",
		JSON.stringify(schema),
		"```",
	].join("\n");
}

/**
 * The text the host parses: the whole trimmed answer, or the body of its single fenced block when the answer is
 * exactly one fenced block. Nothing is mined out of surrounding prose.
 */
function structuredAnswerBody(answer: string): string {
	const trimmed = answer.trim();
	const fenced = /^```[A-Za-z0-9_-]*[ \t]*\n([\s\S]*?)\n?```$/u.exec(trimmed);
	if (fenced === null) return trimmed;
	const body = fenced[1] ?? "";
	return body.includes("```") ? trimmed : body.trim();
}

/** Parse the answer as one JSON object and validate it against the schema. */
export async function validateStructuredAnswer(
	schema: Record<string, unknown>,
	answer: string,
): Promise<StructuredVerdict> {
	const body = structuredAnswerBody(answer);
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		return { ok: false, errors: ["the answer is not one JSON object (it does not parse as JSON)"] };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return { ok: false, errors: ["the answer must be a JSON object"] };
	const { Value } = await import("typebox/value");
	if (Value.Check(schema, value)) return { ok: true, value: value as Record<string, unknown>, json: body };
	const errors: string[] = [];
	for (const error of Value.Errors(schema, value)) {
		const at = error.instancePath.length > 0 ? error.instancePath : "/";
		errors.push(`${at}: ${error.message}`);
		if (errors.length >= MAX_ERRORS) break;
	}
	return { ok: false, errors: errors.length > 0 ? errors : ["the answer does not match the schema"] };
}

/** The repair turn's text: the validator's errors and the same demand once more. */
export function structuredRepairPrompt(errors: ReadonlyArray<string>): string {
	return [
		"Your last answer did not validate against the required JSON Schema:",
		...errors.map((error) => `- ${error}`),
		"Reply again with only the corrected JSON object. Do not call any tool.",
	].join("\n");
}

/** The repair turn's scope: the run's own scope under a tool ceiling of none, in answer mode. */
export function structuredRepairConstraints(base: TurnConstraints | undefined): TurnConstraints {
	return {
		...base,
		mode: "answer",
		allowedTools: [],
		toolSurfaceSources: [
			...(base?.toolSurfaceSources ?? []),
			{
				tools: [],
				source: "--output-schema repair turn",
				remedy: "The repair turn answers from what the run already found; it calls no tool.",
			},
		],
	};
}

/** The exit-1 sentence for an answer that still does not match. */
export function schemaMismatchMessage(errors: ReadonlyArray<string>): string {
	return `pancode run: schema_mismatch: the final answer does not match --output-schema: ${errors.join("; ")}`;
}
