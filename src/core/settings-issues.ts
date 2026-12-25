// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Settings issues: the collector the validators fill, its scalar checks and repairs, and the text an operator reads. */

import { join } from "node:path";
import { routeKeyOf } from "./routes.js";
import { SETTINGS_LEAVES, settingsLeaf } from "./settings-schema.js";
import { isRecord } from "./type-guards.js";
import { resolvePancodeDirs } from "./xdg.js";

/**
 * What kind of failure produced a {@link SettingsIssue}. `"schema"` (the
 * default when the field is absent) means a key violates the one schema, so
 * the issue path names the key at fault. `"unreadable"` and `"syntax"` are
 * whole-file failures where no key is at fault and remedies that talk about
 * keys do not apply; they are kept apart because a permission error announced
 * as invalid YAML sends the operator after the wrong problem.
 */
type SettingsIssueKind = "unreadable" | "syntax" | "schema";

export interface SettingsIssue {
	/** Dotted key path, e.g. `chat.connection` or `connections[2].runtime`. */
	path: string;
	message: string;
	kind?: SettingsIssueKind;
	/** Settings file that holds the offending key, when known from a file read. */
	file?: string;
	/** 1-based line number of the offending key in `file`, when known. */
	line?: number;
	/** True when reported by `Issues.unknownKeys`. */
	unknownKey?: true;
	/** Closest valid dotted key path when an unknown key looks like a typo. */
	suggestedKey?: string;
	/** The connection id the value names and the settings do not define. */
	unknownConnection?: string;
	/** True when the offending entry was skipped with a notice instead of rejecting the whole file. */
	notice?: true;
}

/**
 * The failure kind of an issue list. Only the first issue can be a file-level
 * failure: a read or a parse that fails returns exactly one issue and never
 * reaches the schema walk, so a mixed list is always schema issues.
 */
export function issuesKind(issues: ReadonlyArray<SettingsIssue>): SettingsIssueKind {
	return issues[0]?.kind ?? "schema";
}

/** An issue about the file as a whole, which leaves none of its keys to go by. */
export function isWholeFileIssue({ path }: Pick<SettingsIssue, "path">): boolean {
	return path === "(root)" || path === "version";
}

/** What another version in a file PanCode saves means, and the step that reads a newer one. */
export function otherVersionText(version: unknown): string {
	return typeof version === "number" && version > 2
		? `${version} is from a newer PanCode, and this one reads version 2; update PanCode with \`pancode upgrade\``
		: `expected 2, got ${describe(version)}, and only version 2 is read`;
}

function settingsRemedy(issues: ReadonlyArray<SettingsIssue>, path: string): string {
	const kind = issuesKind(issues);
	if (issues[0]?.path === "version") return "Then run `pancode doctor` to re-check.";
	if (kind === "unreadable") return `Restore read access to ${path}, then run \`pancode doctor\` to re-check.`;
	if (kind === "syntax") return `Fix the YAML in ${path}, then run \`pancode doctor\` to re-check.`;
	return `Fix the named keys in ${path}, then run \`pancode doctor\` to re-check.`;
}

/** Keys no value fits in a user file: the route table's own words, and the id only a project's tracked file sets. */
const UNSETTABLE = new Set(["routes.off", "routes.task", "routes.description", "store.projectId"]);

/**
 * The `config` commands that repair the key at fault, only those that accept it. A map, a list entry, a route set and a
 * key with a command of its own have none, so their reader edits the line the issue names.
 */
function keyCommands({ path, line }: SettingsIssue): string {
	const leaf = settingsLeaf(path);
	if (routeKeyOf(path) === null && (leaf === undefined || leaf.flags?.includes("noControl") || path === "fleet.hosts"))
		return "";
	const settable =
		!UNSETTABLE.has(path) &&
		!leaf?.flags?.some((flag) => flag === "structured" || flag === "readOnly") &&
		!Array.isArray(leaf?.default);
	const commands = [
		...(settable ? [`\`pancode config set ${path} <value>\` to replace the value`] : []),
		// Only a key the file holds has a line, and only that one can be dropped.
		...(line !== undefined ? [`\`pancode config unset ${path}\` to drop it`] : []),
	];
	return commands.length > 0 ? `Run ${commands.join(", or ")}.` : "";
}

const SAFETY_KEYS = [
	...new Set(SETTINGS_LEAVES.flatMap(({ path }) => (path.startsWith("safety.") ? [path.split(".")[1] ?? ""] : []))),
];

/** `sandboxMode` and `sandbox_mode` as ` sandbox mode `, so one key is found in another only as whole words. */
function keyWords(key: string): string {
	return ` ${key.replace(/(?<=[a-z0-9])(?=[A-Z])|[^A-Za-z0-9]+/gu, " ").toLowerCase()} `;
}

/** An unknown key at the top of the file with the safety key's words in its name, such as `sandboxMode`. */
function namesSafetyKey({ path }: SettingsIssue): boolean {
	return !/[.[]/u.test(path) && ["safety", ...SAFETY_KEYS].some((key) => keyWords(path).includes(keyWords(key)));
}

/** The safety key an unknown key at the top of the file stands for, such as `sandbox` outside its `safety` block. */
function misplacedSafetyKey({ path, suggestedKey }: SettingsIssue): string | null {
	return suggestedKey === undefined && !/[.[]/u.test(path) ? closestKnownKey(path, SAFETY_KEYS) : null;
}

/**
 * An unknown key under `safety`, one that belongs there, or one that looks like a mistyped `safety`. A guess at what it
 * meant could switch off the sandbox or the approvals, and dropping it could undo a limit the person set, so no repair
 * touches it.
 */
export function isUnknownSafetyKey(issue: SettingsIssue): boolean {
	return (
		issue.unknownKey === true &&
		(issue.path.startsWith("safety.") ||
			issue.suggestedKey === "safety" ||
			misplacedSafetyKey(issue) !== null ||
			namesSafetyKey(issue))
	);
}

/** What to type for each unknown safety key, with its line. */
export function safetyKeyRemedy(keys: ReadonlyArray<SettingsIssue>): string {
	const leaf = (path: string): string => `\`${path.slice(path.lastIndexOf(".") + 1)}\``;
	const edits = keys.map((issue) => {
		const { path, line, suggestedKey } = issue;
		const where = line !== undefined ? `line ${line}, ` : "";
		const misplaced = misplacedSafetyKey(issue);
		if (misplaced !== null)
			return `${where}move ${leaf(path)} under \`safety:\`${misplaced === path ? "" : ` as ${leaf(misplaced)}`}`;
		return suggestedKey !== undefined
			? `${where}type ${leaf(suggestedKey)} instead of ${leaf(path)}`
			: `${where}type the key you meant ${path.startsWith("safety.") ? "" : "under `safety:` "}instead of ${leaf(path)}, or delete it`;
	});
	return `No repair changes a safety key. Edit the file: ${edits.join("; ")}.`;
}

function repairCommands(issues: ReadonlyArray<SettingsIssue>): string {
	if (issuesKind(issues) !== "schema") return "";
	const safetyKeys = issues.filter(isUnknownSafetyKey);
	const repairable = issues.some((issue) => issue.unknownKey === true && !isUnknownSafetyKey(issue));
	const unknown = [
		...(safetyKeys.length > 0 ? [safetyKeyRemedy(safetyKeys)] : []),
		...(repairable
			? [`Run \`pancode doctor --fix --yes\` to repair the ${safetyKeys.length > 0 ? "other " : ""}unknown keys.`]
			: []),
	].join(" ");
	// A broken connections list breaks every route that names it, and no route command repairs the list.
	const brokenList = issues.some((issue) => issue.path.startsWith("connections"));
	const faults = brokenList ? issues.filter((issue) => issue.unknownConnection === undefined) : issues;
	const named = faults.map(keyCommands).find((commands) => commands !== "") ?? "";
	return `${unknown} ${named}`.trim();
}

function formatSchemaIssue(issue: SettingsIssue, fallbackFile: string): string {
	const location = issue.line !== undefined ? `${issue.file ?? fallbackFile}:${issue.line}: ` : "";
	return `${location}${issue.path}: ${issue.message}`;
}

/**
 * The headline and the remedy both follow the failure kind. A file that cannot
 * be read has no key at fault, so telling its reader to fix a key named a
 * repair that does not exist for the problem they have.
 */
function fileFailureText(issues: ReadonlyArray<SettingsIssue>): string {
	const path = join(resolvePancodeDirs().config, "settings.yaml");
	const kind = issuesKind(issues);
	// File-level issues all carry the same `(root)` path, which says nothing;
	// their message already names what failed.
	const lines =
		kind === "schema"
			? issues.map((issue) => `  ${formatSchemaIssue(issue, path)}`)
			: issues.map((issue) => `  ${issue.message}`);
	const headline = kind === "schema" ? "settings.yaml failed validation:" : "settings.yaml cannot be loaded:";
	return `${headline}\n${lines.join("\n")}\n\n${settingsRemedy(issues, path)}\n${repairCommands(issues)}`.trimEnd();
}

export class SettingsValidationError extends Error {
	readonly issues: ReadonlyArray<SettingsIssue>;

	constructor(issues: ReadonlyArray<SettingsIssue>, message = fileFailureText(issues)) {
		super(message);
		this.name = "SettingsValidationError";
		this.issues = issues;
	}
}

/** A change refused before anything was written. The file on disk is as it was, so the text never sends anyone to it. */
export class SettingsChangeError extends SettingsValidationError {
	constructor(issues: ReadonlyArray<SettingsIssue>) {
		super(issues, `nothing was saved: ${issues.map(refusedIssue).join("; ")}`);
	}
}

/** One issue of a refused value, with the step after it when the message alone names none. */
export function refusedIssue(issue: SettingsIssue): string {
	const next = issue.unknownConnection !== undefined ? "; `pancode connections` lists the configured ones" : "";
	return `${issue.path}: ${issue.message}${next}`;
}

function foldToOneLine(text: string): string {
	return text.replace(/\s*\n\s*/g, " ").trim();
}

/**
 * The summary line of a YAML parse error, without the source excerpt it carries.
 *
 * The `yaml` package formats an error as a summary, then a blank line, then the
 * offending source, then a caret diagram. Folding all of that into one line
 * dragged the raw fragment into the middle of the notice, so a settings file
 * containing `\t\t: : :` reported "at line 1, column 1: : : : ^^", where the
 * tail reads as corruption of the message rather than a quote of the file. The
 * summary already names the line and the column, which is what locates the
 * fault; the excerpt is the operator's own file and they are being sent to it.
 *
 * The summary ends on the colon that introduced the excerpt, so dropping the
 * excerpt leaves it dangling in front of whatever follows. `linesBefore` is
 * how many lines of the file stand above the parsed text, so a frontmatter
 * mistake is named by its line in the file. An unresolved alias is reported
 * without a position and with its name from the file, which goes as well.
 */
export function yamlErrorSummary(error: unknown, linesBefore = 0): string {
	const raw = error instanceof Error ? error.message : String(error);
	return (raw.split("\n")[0] ?? raw)
		.trim()
		.replace(/:$|(?<=^Unresolved alias .*): .*$/u, "")
		.replace(
			/ at line (\d+)(, column \d+)$/u,
			(_, line: string, column: string) => ` at line ${Number(line) + linesBefore}${column}`,
		);
}

/** The failure in three words, for a line whose tail may not survive clamping. */
export function settingsFailureHeadline(kind: SettingsIssueKind): string {
	if (kind === "unreadable") return "settings.yaml cannot be read";
	if (kind === "syntax") return "settings.yaml is not valid YAML";
	return "settings.yaml failed validation";
}

/**
 * One operator-facing line for a settings file that will not load, carrying
 * the exact key paths for a schema failure and the remedy that fits whatever
 * actually failed. Doctor renders it as its settings row and the runtime
 * reload path renders it as a TUI notice, so both speak with one voice.
 *
 * Order: kind, then the failing keys and their cause, then the remedy, which
 * names the file once. The cause leads because it decides which remedy is
 * right: a remedy read before the key it applies to sent the operator to the
 * wrong one (M-30). A surface that clamps keeps the key through
 * {@link settingsReloadFailure}'s headline.
 */
export function formatSettingsIssues(issues: ReadonlyArray<SettingsIssue>): string {
	if (issues.length === 0) return "";
	const path = join(resolvePancodeDirs().config, "settings.yaml");
	const kind = issuesKind(issues);
	// A file-level issue message repeats the kind because the thrown multi-line
	// error has no headline of its own. Here the headline says it already.
	const detail =
		kind === "schema"
			? issues.map((issue) => formatSchemaIssue(issue, path)).join("; ")
			: issues.map((issue) => issue.message.replace(/^(?:invalid YAML|unreadable): /u, "")).join("; ");
	return foldToOneLine(
		`${settingsFailureHeadline(kind)}: ${detail.replace(/\.$/u, "")}. ${settingsRemedy(issues, path)} ${repairCommands(issues)}`,
	);
}

/**
 * {@link formatSettingsIssues} for a caught error, for callers that hold the
 * throw rather than the issue list.
 *
 * Live surfaces render this instead of the error object. Handing an error to
 * `console.error` inside a running TUI prints a `util.inspect` dump: the
 * `issues` array with its `\n` escapes, a stack trace naming a dist chunk, and
 * a YAML excerpt whose newlines walk straight over the live frame.
 */
export function formatSettingsFailure(error: unknown): string {
	if (error instanceof SettingsValidationError && !(error instanceof SettingsChangeError) && error.issues.length > 0)
		return formatSettingsIssues(error.issues);
	return foldToOneLine(error instanceof Error ? error.message : String(error));
}

/** A scalar `doctor --fix` rewrites in place, supplied by the validator so the repair cannot drift from its advice. */
export interface SettingsScalarRepair {
	path: string;
	from: boolean | string;
	to: string;
}

/** YAML 1.1 boolean repairs remain separate because loading already accepts their on/off meaning. */
export interface SettingsCoercion extends SettingsScalarRepair {
	from: boolean;
	to: "on" | "off";
}

export function levenshtein(a: string, b: string): number {
	const m = a.length;
	const n = b.length;
	if (m === 0) return n;
	if (n === 0) return m;
	let prev = Array.from({ length: n + 1 }, (_, i) => i);
	for (let i = 1; i <= m; i += 1) {
		const curr = new Array<number>(n + 1);
		curr[0] = i;
		for (let j = 1; j <= n; j += 1) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			curr[j] = Math.min((prev[j] ?? i) + 1, (curr[j - 1] ?? j) + 1, (prev[j - 1] ?? i) + cost);
		}
		prev = curr;
	}
	return prev[n] ?? m;
}

export function closestKnownKey(unknown: string, known: ReadonlyArray<string>): string | null {
	const target = unknown.toLowerCase();
	if (target.length < 2) return null;
	const maxDistance = Math.max(2, Math.floor(target.length / 3));
	let best: string | null = null;
	let bestDistance = maxDistance + 1;
	for (const candidate of known) {
		const dist = levenshtein(target, candidate.toLowerCase());
		if (dist < bestDistance) {
			bestDistance = dist;
			best = candidate;
		}
	}
	return bestDistance <= maxDistance ? best : null;
}

export class Issues {
	readonly list: SettingsIssue[] = [];
	readonly coercions: SettingsCoercion[] = [];

	add(path: string, message: string): void {
		this.list.push({ path, message });
	}

	unknownConnection(path: string, id: string): void {
		this.list.push({ path, message: `unknown connection '${id}'`, unknownConnection: id });
	}

	addNotice(path: string, message: string): void {
		this.list.push({ path, message, notice: true });
	}

	coerced(coercion: SettingsCoercion): void {
		this.coercions.push(coercion);
	}

	unknownKeys(path: string, raw: Record<string, unknown>, known: ReadonlyArray<string>): void {
		const knownSet = new Set<string>(known);
		for (const key of Object.keys(raw)) {
			if (!knownSet.has(key)) {
				const suggestion = closestKnownKey(key, known);
				const suggestedKey = suggestion !== null ? (path ? `${path}.${suggestion}` : suggestion) : undefined;
				this.list.push({
					path: path ? `${path}.${key}` : key,
					message: suggestedKey !== undefined ? `unknown key (did you mean '${suggestedKey}'?)` : "unknown key",
					unknownKey: true,
					...(suggestedKey !== undefined ? { suggestedKey } : {}),
				});
			}
		}
	}
}

export function expectString(issues: Issues, path: string, value: unknown): string | undefined {
	if (typeof value !== "string") {
		issues.add(path, `expected a string, got ${describe(value)}`);
		return undefined;
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		issues.add(path, "expected a non-empty string");
		return undefined;
	}
	return trimmed;
}

export function expectBoolean(issues: Issues, path: string, value: unknown): boolean | undefined {
	if (typeof value !== "boolean") {
		issues.add(path, `expected a boolean, got ${describe(value)}`);
		return undefined;
	}
	return value;
}

function expectBoundNumber(
	issues: Issues,
	path: string,
	value: unknown,
	check: (n: number) => boolean,
	label: string,
	opts?: { min?: number; max?: number },
): number | undefined {
	if (typeof value !== "number" || !check(value)) {
		issues.add(path, `expected ${label}, got ${describe(value)}`);
		return undefined;
	}
	if (opts?.min !== undefined && value < opts.min) {
		issues.add(path, `expected ${label} >= ${opts.min}, got ${value}`);
		return undefined;
	}
	if (opts?.max !== undefined && value > opts.max) {
		issues.add(path, `expected ${label} <= ${opts.max}, got ${value}`);
		return undefined;
	}
	return value;
}

export function expectNumber(
	issues: Issues,
	path: string,
	value: unknown,
	opts?: { min?: number; max?: number },
): number | undefined {
	return expectBoundNumber(issues, path, value, Number.isFinite, "a number", opts);
}

export function expectInteger(
	issues: Issues,
	path: string,
	value: unknown,
	opts?: { min?: number; max?: number },
): number | undefined {
	return expectBoundNumber(issues, path, value, Number.isInteger, "an integer", opts);
}

export function expectEnum<T extends string>(
	issues: Issues,
	path: string,
	value: unknown,
	allowed: ReadonlyArray<T>,
): T | undefined {
	if (typeof value === "string" && (allowed as ReadonlyArray<string>).includes(value)) return value as T;
	// PyYAML and other YAML 1.1 tools write a bare `off` or `on` as a boolean, and
	// hand edits often say `false`. This covers those two booleans only, and only
	// where the field really has that level, so `thinkingLevel: true` still fails.
	if (typeof value === "boolean") {
		const spelled = value ? "on" : "off";
		if ((allowed as ReadonlyArray<string>).includes(spelled)) {
			issues.coerced({ path, from: value, to: spelled });
			return spelled as T;
		}
	}
	issues.add(path, `expected one of ${allowed.join(" | ")}, got ${describe(value)}`);
	return undefined;
}

export function expectStringArray(issues: Issues, path: string, value: unknown): string[] | undefined {
	if (!Array.isArray(value)) {
		issues.add(path, `expected a list of strings, got ${describe(value)}`);
		return undefined;
	}
	const seen = new Set<string>();
	const out: string[] = [];
	for (let i = 0; i < value.length; i += 1) {
		const entry = expectString(issues, `${path}[${i}]`, value[i]);
		if (entry === undefined) continue;
		if (seen.has(entry)) continue;
		seen.add(entry);
		out.push(entry);
	}
	return out;
}

export function expectStringRecord(issues: Issues, path: string, value: unknown): Record<string, string> | undefined {
	if (!isRecord(value)) {
		issues.add(path, `expected a string map, got ${describe(value)}`);
		return undefined;
	}
	const out: Record<string, string> = {};
	for (const [key, raw] of Object.entries(value)) {
		const entry = expectString(issues, `${path}.${key}`, raw);
		if (entry !== undefined) out[key] = entry;
	}
	return out;
}

export function expectMap(
	issues: Issues,
	path: string,
	value: unknown,
	known?: ReadonlyArray<string>,
): Record<string, unknown> | undefined {
	if (!isRecord(value)) {
		issues.add(path, `expected a map, got ${describe(value)}`);
		return undefined;
	}
	if (known !== undefined) issues.unknownKeys(path, value, known);
	return value;
}

type KeysAssignableFrom<T, V> = {
	[K in keyof T & string]-?: V extends Exclude<T[K], undefined> ? K : never;
}[keyof T & string];

/** Scoped helper that validates present keys from `raw` and assigns valid values onto `target`. */
export function fieldReader<T extends object>(issues: Issues, path: string, raw: Record<string, unknown>, target: T) {
	const fieldPath = (key: string): string => (path ? `${path}.${key}` : key);
	function assign<K extends keyof T & string>(key: K, parsed: Exclude<T[K], undefined> | undefined): void;
	function assign<V>(key: KeysAssignableFrom<T, V>, parsed: V | undefined): void;
	function assign(key: keyof T & string, parsed: unknown): void {
		if (parsed !== undefined) Object.assign(target, { [key]: parsed });
	}
	return {
		str(...keys: ReadonlyArray<KeysAssignableFrom<T, string>>): void {
			for (const key of keys) if (key in raw) assign(key, expectString(issues, fieldPath(key), raw[key]));
		},
		bool(...keys: ReadonlyArray<KeysAssignableFrom<T, boolean>>): void {
			for (const key of keys) if (key in raw) assign(key, expectBoolean(issues, fieldPath(key), raw[key]));
		},
		int(key: KeysAssignableFrom<T, number>, opts?: { min?: number; max?: number }): void {
			if (key in raw) assign(key, expectInteger(issues, fieldPath(key), raw[key], opts));
		},
		num(key: KeysAssignableFrom<T, number>, opts?: { min?: number; max?: number }): void {
			if (key in raw) assign(key, expectNumber(issues, fieldPath(key), raw[key], opts));
		},
		oneOf<K extends keyof T & string, V extends string & Exclude<T[K], undefined>>(
			key: K,
			allowed: ReadonlyArray<V>,
		): void {
			if (key in raw) assign(key, expectEnum(issues, fieldPath(key), raw[key], allowed));
		},
		strArray(key: KeysAssignableFrom<T, string[]>): void {
			if (key in raw) assign(key, expectStringArray(issues, fieldPath(key), raw[key]));
		},
		custom<K extends keyof T & string>(
			key: K,
			parse: (keyPath: string, value: unknown) => Exclude<T[K], undefined> | undefined,
		): void {
			if (key in raw) assign(key, parse(fieldPath(key), raw[key]));
		},
	};
}

export function describe(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "a list";
	if (typeof value === "object") return "a map";
	if (typeof value === "string") return value.trim().length === 0 ? "an empty string" : JSON.stringify(value);
	return String(value);
}
