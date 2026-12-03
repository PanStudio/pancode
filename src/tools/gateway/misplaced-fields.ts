// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A long nested object argument that the model closed one brace early leaves
 * its last fields at the top level, where a closed schema rejects them as
 * unknown. The validator names each field but not where it belongs, so a model
 * resent the same shape until the loop guard locked its tools (WTF-P campaign,
 * an extension's `record` call). This reads the schema, not the error text, so
 * it holds for any extension, MCP server or builtin with a closed object schema.
 */

import { isRecord } from "../../core/type-guards.js";

type JsonSchema = Record<string, unknown>;

function properties(schema: JsonSchema): Record<string, unknown> | null {
	return isRecord(schema.properties) ? schema.properties : null;
}

function admitsObject(schema: unknown): boolean {
	if (!isRecord(schema)) return false;
	const type = schema.type;
	if (type === "object" || (Array.isArray(type) && type.includes("object"))) return true;
	for (const key of ["anyOf", "oneOf"] as const) {
		const branches = schema[key];
		if (Array.isArray(branches) && branches.some(admitsObject)) return true;
	}
	return false;
}

function declaresField(schema: unknown, field: string): boolean {
	if (!isRecord(schema)) return false;
	const own = properties(schema);
	if (own !== null && Object.hasOwn(own, field)) return true;
	for (const key of ["anyOf", "oneOf"] as const) {
		const branches = schema[key];
		if (Array.isArray(branches) && branches.some((branch) => declaresField(branch, field))) return true;
	}
	return false;
}

const quote = (name: string): string => `\`${name}\``;

/**
 * One line naming top-level fields the schema does not declare that sit beside
 * an object argument the call did send, or null when there are none. A field
 * the nested schema declares is named as belonging there; an opaque object
 * only gets the conditional advice, since the host cannot know its shape.
 */
export function misplacedFieldHint(schema: unknown, args: Readonly<Record<string, unknown>>): string | null {
	if (!isRecord(schema) || schema.additionalProperties !== false) return null;
	const declared = properties(schema);
	if (declared === null) return null;
	const unknown = Object.keys(args).filter((key) => !Object.hasOwn(declared, key));
	if (unknown.length === 0) return null;
	const containers = Object.keys(args).filter(
		(key) => Object.hasOwn(declared, key) && isRecord(args[key]) && admitsObject(declared[key]),
	);
	if (containers.length === 0) return null;
	const parts: string[] = [];
	const unplaced: string[] = [];
	for (const container of containers) {
		const fits = unknown.filter((field) => declaresField(declared[container], field));
		if (fits.length > 0)
			parts.push(`${fits.map(quote).join(", ")} ${fits.length === 1 ? "belongs" : "belong"} inside ${quote(container)}`);
	}
	for (const field of unknown) {
		if (!containers.some((container) => declaresField(declared[container], field))) unplaced.push(field);
	}
	if (unplaced.length > 0) {
		const beside =
			containers.length === 1
				? `${quote(containers[0] as string)} (an object)`
				: `${containers.map(quote).join(", ")} (objects)`;
		const one = unplaced.length === 1;
		const target = containers.length === 1 ? "inside it" : "inside one of them";
		parts.push(
			`${unplaced.map(quote).join(", ")} ${one ? "is not a top-level argument but sits" : "are not top-level arguments but sit"} beside ${beside}; if ${one ? "it belongs" : "they belong"} ${target}, move ${one ? "it" : "them"} there`,
		);
	}
	return `Misplaced fields: ${parts.join("; ")}. A nested object closed too early leaves its last fields at the top level.`;
}

const MAX_WALK_DEPTH = 16;
const MAX_NULLED_PATHS = 8;

function collectNestedNulls(value: unknown, prefix: string, depth: number, out: string[]): void {
	if (depth > MAX_WALK_DEPTH) return;
	const entries = Array.isArray(value)
		? value.map((elem, i) => [String(i), elem] as const)
		: isRecord(value)
			? Object.entries(value)
			: null;
	if (entries === null) return;
	for (const [segment, child] of entries) {
		const key = prefix.length === 0 ? segment : `${prefix}.${segment}`;
		if (child === null) {
			if (depth >= 1) out.push(key);
		} else if (Array.isArray(child) || isRecord(child)) {
			collectNestedNulls(child, key, depth + 1, out);
		}
	}
}

function errorPathsFromMessage(message: string): Set<string> {
	const head = message.split("\n\nReceived arguments:")[0] ?? message;
	const paths = new Set<string>();
	for (const line of head.split("\n")) {
		const match =
			/^\s*-\s+([^\s:]+):/u.exec(line) ??
			/^(?:gateway:\s*invalid chain:\s*)?(steps\[\d+\](?:\.[A-Za-z0-9_]+)*)(?=\s|$)/u.exec(line.trim());
		if (!match?.[1]) continue;
		paths.add(
			match[1]
				.replace(/^\//u, "")
				.replaceAll("/", ".")
				.replace(/\[(\d+)\]/gu, ".$1"),
		);
	}
	return paths;
}

function matchesErrorPath(key: string, errorPaths: ReadonlySet<string>): boolean {
	if (errorPaths.has(key)) return true;
	for (const path of errorPaths) {
		if (path.endsWith(".args") && key.startsWith(`${path}.`)) return true;
	}
	return false;
}

/**
 * One line naming nested fields inside objects or arrays that arrived as `null`
 * and were rejected by validation, or null when there are none.
 */
export function nulledNestedFieldHint(errorMessage: string, args: Readonly<Record<string, unknown>>): string | null {
	const errorPaths = errorPathsFromMessage(errorMessage);
	if (errorPaths.size === 0) return null;
	const nestedNulls: string[] = [];
	collectNestedNulls(args, "", 0, nestedNulls);
	const matched = nestedNulls
		.filter((key) => matchesErrorPath(key, errorPaths))
		.map((key) => key.replace(/\.(\d+)(?=\.|$)/gu, "[$1]"));
	if (matched.length === 0) return null;
	const shown = matched.slice(0, MAX_NULLED_PATHS).map(quote).join(", ");
	const more = matched.length > MAX_NULLED_PATHS ? ` (+${matched.length - MAX_NULLED_PATHS} more)` : "";
	return `Nulled nested fields: ${shown}${more} arrived as null. Nested free-form objects under gateway args can be nulled by the model or route; retry with explicit non-null values, or use a direct tool or non-Gemini route.`;
}
