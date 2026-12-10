import type { RosterEntry } from "./types.ts";

/**
 * A campaign roster: the models one fixture is run across. The file is
 *
 *   roster:
 *     - connection: openai-codex
 *       model: gpt-6-luna
 *       thinking: high          # optional, one run's --thinking
 *       label: luna-high        # optional, defaults to <connection>/<model>[@<thinking>]
 *
 * Labels name each entry's rows and directory, so they must be unique.
 */

/** The thinking levels `pancode run --thinking` takes. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** The host parses YAML text up to this size. */
const ROSTER_MAX_BYTES = 64 * 1024;
const ENTRY_KEYS = new Set(["connection", "model", "thinking", "routeSet", "label"]);
export const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@/:+-]{0,79}$/u;
const ROUTE_SET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/u;
const RESERVED_ROUTE_SET_NAMES = new Set(["use", "__proto__", "constructor", "prototype"]);

export function isValidRouteSetName(value: string): boolean {
	return ROUTE_SET_PATTERN.test(value) && !RESERVED_ROUTE_SET_NAMES.has(value);
}

export class RosterError extends Error {}

function fail(where: string, reason: string): never {
	throw new RosterError(`${where}: ${reason}`);
}

function text(value: unknown, where: string): string {
	if (typeof value !== "string" || value.trim().length === 0) fail(where, "expected a non-empty string");
	return value.trim();
}

function parseEntry(raw: unknown, index: number): RosterEntry {
	const where = `roster[${index}]`;
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) fail(where, "expected a mapping");
	const entry = raw as Record<string, unknown>;
	for (const key of Object.keys(entry))
		if (!ENTRY_KEYS.has(key))
			fail(`${where}.${key}`, "unknown key; an entry takes connection, model, thinking, routeSet and label");
	const connection = text(entry.connection, `${where}.connection`);
	const model = text(entry.model, `${where}.model`);
	let thinking: string | null = null;
	if (entry.thinking !== undefined) {
		thinking = text(entry.thinking, `${where}.thinking`);
		if (!(THINKING_LEVELS as ReadonlyArray<string>).includes(thinking))
			fail(`${where}.thinking`, `expected one of ${THINKING_LEVELS.join(", ")}`);
	}
	let routeSet: string | undefined;
	if (entry.routeSet !== undefined) {
		routeSet = text(entry.routeSet, `${where}.routeSet`);
		if (!isValidRouteSetName(routeSet))
			fail(`${where}.routeSet`, "expected a valid route set name (not a reserved name such as use)");
	}
	const label =
		entry.label === undefined
			? `${connection}/${model}${thinking === null ? "" : `@${thinking}`}`
			: text(entry.label, `${where}.label`);
	if (!LABEL_PATTERN.test(label))
		fail(`${where}.label`, "use at most 80 letters, digits and . _ @ / : + -, starting with a letter or digit");
	return { connection, model, thinking, ...(routeSet !== undefined ? { routeSet } : {}), label };
}

/** Check a parsed roster document; a bad one throws a RosterError naming the offending entry. */
export function parseRoster(document: unknown): RosterEntry[] {
	if (document === null || typeof document !== "object" || Array.isArray(document))
		fail("roster", "expected a mapping with one key, roster");
	for (const key of Object.keys(document)) if (key !== "roster") fail(key, "unknown key; the file takes roster");
	const list = (document as { roster?: unknown }).roster;
	if (!Array.isArray(list) || list.length === 0) fail("roster", "expected a non-empty list of entries");
	const entries = list.map(parseEntry);
	const seen = new Set<string>();
	for (const [index, entry] of entries.entries()) {
		if (seen.has(entry.label))
			fail(`roster[${index}].label`, `"${entry.label}" names an earlier entry too; give each entry its own label`);
		seen.add(entry.label);
	}
	return entries;
}

/** Parse roster YAML through `yaml` (the host's parser); a bad file throws a RosterError. */
export async function readRoster(source: string, yaml: (text: string) => Promise<unknown>): Promise<RosterEntry[]> {
	if (Buffer.byteLength(source) > ROSTER_MAX_BYTES) fail("roster", "the file is larger than 64 KiB");
	let document: unknown;
	try {
		document = await yaml(source);
	} catch (error) {
		fail("roster", `not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
	}
	return parseRoster(document);
}
