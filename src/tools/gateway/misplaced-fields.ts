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

function resolveRef(root: JsonSchema, node: unknown, seen = new Set<string>()): unknown {
	let current = node;
	while (isRecord(current) && typeof current.$ref === "string") {
		const ref = current.$ref;
		if (!ref.startsWith("#/") || seen.has(ref)) return current;
		seen.add(ref);
		let target: unknown = root;
		for (const part of ref.slice(2).split("/")) {
			const segment = part.replace(/~1/gu, "/").replace(/~0/gu, "~");
			if (!isRecord(target) || !Object.hasOwn(target, segment)) return current;
			target = target[segment];
		}
		current = target;
	}
	return current;
}

function admitsNull(root: JsonSchema, raw: unknown, seen = new Set<string>()): boolean {
	if (raw === false) return false;
	const schema = resolveRef(root, raw, new Set(seen));
	if (!isRecord(schema)) return true;
	if (schema.nullable === true) return true;
	if (Object.hasOwn(schema, "const")) return schema.const === null;
	if (Array.isArray(schema.enum)) return schema.enum.includes(null);
	const type = schema.type;
	if (type === "null") return true;
	if (Array.isArray(type)) return type.includes("null");
	if (typeof type === "string") return false;
	if (Array.isArray(schema.anyOf)) return schema.anyOf.some((branch) => admitsNull(root, branch, seen));
	if (Array.isArray(schema.oneOf)) return schema.oneOf.some((branch) => admitsNull(root, branch, seen));
	if (Array.isArray(schema.allOf)) return schema.allOf.every((branch) => admitsNull(root, branch, seen));
	return true;
}

function branchConstConflicts(root: JsonSchema, raw: unknown, value: Readonly<Record<string, unknown>>): boolean {
	const schema = resolveRef(root, raw);
	if (!isRecord(schema)) return false;
	const props = properties(schema);
	if (props === null) return false;
	for (const [key, propSchema] of Object.entries(props)) {
		if (!Object.hasOwn(value, key) || value[key] === null) continue;
		const resolved = resolveRef(root, propSchema);
		if (!isRecord(resolved)) continue;
		if (Object.hasOwn(resolved, "const") && resolved.const !== value[key]) return true;
		if (Array.isArray(resolved.enum) && !resolved.enum.includes(value[key])) return true;
	}
	return false;
}

function objectBranches(root: JsonSchema, raw: unknown, value: Readonly<Record<string, unknown>>): JsonSchema[] {
	const out: JsonSchema[] = [];
	const collect = (node: unknown, depth: number): void => {
		if (depth > MAX_WALK_DEPTH) return;
		const resolved = resolveRef(root, node);
		if (!isRecord(resolved)) return;
		if (
			resolved.type === "object" ||
			(Array.isArray(resolved.type) && resolved.type.includes("object")) ||
			isRecord(resolved.properties) ||
			isRecord(resolved.patternProperties) ||
			isRecord(resolved.additionalProperties)
		) {
			out.push(resolved);
		}
		if (Array.isArray(resolved.allOf)) {
			for (const branch of resolved.allOf) collect(branch, depth + 1);
		}
		for (const key of ["anyOf", "oneOf"] as const) {
			const branches = resolved[key];
			if (!Array.isArray(branches)) continue;
			const matching = branches.filter((branch) => !branchConstConflicts(root, branch, value));
			const candidates = matching.length > 0 ? matching : branches;
			for (const branch of candidates) collect(branch, depth + 1);
		}
	};
	collect(raw, 0);
	return out;
}

function arrayBranches(root: JsonSchema, raw: unknown): JsonSchema[] {
	const out: JsonSchema[] = [];
	const collect = (node: unknown, depth: number): void => {
		if (depth > MAX_WALK_DEPTH) return;
		const resolved = resolveRef(root, node);
		if (!isRecord(resolved)) return;
		if (
			resolved.type === "array" ||
			(Array.isArray(resolved.type) && resolved.type.includes("array")) ||
			resolved.items !== undefined ||
			Array.isArray(resolved.prefixItems)
		) {
			out.push(resolved);
		}
		for (const key of ["allOf", "anyOf", "oneOf"] as const) {
			const branches = resolved[key];
			if (!Array.isArray(branches)) continue;
			for (const branch of branches) collect(branch, depth + 1);
		}
	};
	collect(raw, 0);
	return out;
}

function fieldSchemasForKey(branches: ReadonlyArray<JsonSchema>, key: string): unknown[] {
	const out: unknown[] = [];
	for (const branch of branches) {
		const props = properties(branch);
		if (props !== null && Object.hasOwn(props, key)) {
			out.push(props[key]);
			continue;
		}
		let matchedPattern = false;
		if (isRecord(branch.patternProperties)) {
			for (const [pattern, patSchema] of Object.entries(branch.patternProperties)) {
				try {
					if (new RegExp(pattern, "u").test(key)) {
						out.push(patSchema);
						matchedPattern = true;
					}
				} catch {
					// Ignore invalid regex patterns in third-party MCP schemas.
				}
			}
		}
		if (!matchedPattern && isRecord(branch.additionalProperties)) out.push(branch.additionalProperties);
	}
	return out;
}

function elementSchemasAt(branches: ReadonlyArray<JsonSchema>, index: number): unknown[] {
	const out: unknown[] = [];
	for (const branch of branches) {
		if (Array.isArray(branch.prefixItems) && index < branch.prefixItems.length) {
			out.push(branch.prefixItems[index]);
			continue;
		}
		if (Array.isArray(branch.items)) {
			if (index < branch.items.length) out.push(branch.items[index]);
		} else if (branch.items !== undefined) {
			out.push(branch.items);
		}
	}
	return out;
}

function walkNulledNested(
	root: JsonSchema,
	schema: unknown,
	value: unknown,
	prefix: string,
	depth: number,
	found: Set<string>,
): void {
	if (depth > MAX_WALK_DEPTH) return;
	if (Array.isArray(value)) {
		const branches = arrayBranches(root, schema);
		if (branches.length === 0) return;
		for (let i = 0; i < value.length; i += 1) {
			const elem = value[i];
			const elemPath = `${prefix}[${i}]`;
			const elemSchemas = elementSchemasAt(branches, i);
			if (elemSchemas.length === 0) continue;
			if (elem === null) {
				if (elemSchemas.every((s) => !admitsNull(root, s))) found.add(elemPath);
			} else if (Array.isArray(elem) || isRecord(elem)) {
				for (const elemSchema of elemSchemas) walkNulledNested(root, elemSchema, elem, elemPath, depth + 1, found);
			}
		}
		return;
	}
	if (!isRecord(value)) return;
	const branches = objectBranches(root, schema, value);
	if (branches.length === 0) return;
	for (const [key, child] of Object.entries(value)) {
		const childPath = prefix.length === 0 ? key : `${prefix}.${key}`;
		const fieldSchemas = fieldSchemasForKey(branches, key);
		if (fieldSchemas.length === 0) continue;
		if (child === null) {
			if (depth >= 1 && fieldSchemas.every((s) => !admitsNull(root, s))) found.add(childPath);
		} else if (Array.isArray(child) || isRecord(child)) {
			for (const fieldSchema of fieldSchemas) walkNulledNested(root, fieldSchema, child, childPath, depth + 1, found);
		}
	}
}

/**
 * One line naming nested fields inside objects or arrays that arrived as `null`
 * where the capability schema rejects `null`, or null when there are none.
 * Because `gateway` declares `args` as an open record, some model/route stacks
 * (such as Gemini over Copilot) null out nested fields inside free-form objects
 * on the wire before PanCode validates them against the capability's schema.
 */
export function nulledNestedFieldHint(schema: unknown, args: Readonly<Record<string, unknown>>): string | null {
	if (!isRecord(schema)) return null;
	const found = new Set<string>();
	walkNulledNested(schema, schema, args, "", 0, found);
	if (found.size === 0) return null;
	const paths = [...found];
	const shown = paths.slice(0, MAX_NULLED_PATHS).map(quote).join(", ");
	const more = paths.length > MAX_NULLED_PATHS ? ` (+${paths.length - MAX_NULLED_PATHS} more)` : "";
	return `Nulled nested fields: ${shown}${more} arrived as null. Nested free-form objects under gateway args can be nulled by the model or route; retry with explicit non-null values, or use a direct tool or non-Gemini route.`;
}
