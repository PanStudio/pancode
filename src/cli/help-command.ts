// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode help [<path>...] [--json]` (SPEC 6.15, review R09).
 *
 * `help --json` prints the command manifest: one entry per canonical leaf path, built from the light specs in
 * `src/cli/specs/` alone, so it loads no command implementation. `help <path>` prints that path's own help by running
 * `pancode <path> --help` in a child, which keeps this module free of every command graph too.
 *
 * Behavioral facts (`effects`, `outputs`, `exit`, `longRunning`, `stdin`, `successMeans`, `defaultAction`, `exempt`,
 * `source`) are read from each spec with defaults when absent; `positionals` and `flags` are derived from the leaf's
 * synopsis unless the spec module supplies them directly, then overlaid with any curated `leafFlags`.
 */
import { spawnSync } from "node:child_process";
import { EXIT_CODES } from "../core/exit-codes.js";
import { parseCommandFlags } from "./lib/flags.js";
import type {
	CommandEffect,
	CommandOutput,
	CommandSpec,
	CommandSpecLoaders,
	FlagSpec,
	ManifestFlag,
	ManifestPositional,
	ManifestValue,
} from "./lib/help.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import { ERROR_SLUGS } from "./lib/slugs.js";
import { specTree } from "./lib/spec-tree.js";
import { SCHEMA_NAMES } from "./specs/schema.js";

const HELP_PATH = ["help"] as const;

const HELP = `pancode help [<command> [<subcommand>...]] [--all]
pancode help --json [<command> [<subcommand>...]]
pancode help run --topics

Print a command's help, as pancode <command> --help does. With no command, the root help;
--all adds every command path.

--json prints the command manifest as one JSON document (version 1, schema: pancode schema help):
every canonical leaf path with its aliases, summary, positionals, stdin use, flags (value type,
placement, which run mode a flag applies to, conflicts, deprecation), effects, outputs and the
schema of each, exit codes, whether it runs long, and what a zero exit means. A path narrows it
to that path and the leaves under it. Reading the manifest loads no command implementation.

--topics prints run's full reference prose.
`;

/** A leaf's flag row; `persistence` comes only from a spec's curated `leafFlags` (SPEC 6.4, review R08). */
type LeafFlag = ManifestFlag & { readonly persistence?: FlagSpec["persistence"] };

interface ManifestLeaf {
	path: string[];
	aliases: string[][];
	hidden: boolean;
	kind: "leaf" | "group";
	/** C2: a group that runs a read when given no subcommand. */
	defaultAction?: boolean;
	/** C1: a private wire entry that need not answer `--help`. */
	exempt?: string;
	summary: string;
	usage?: string;
	positionals: ManifestPositional[];
	stdin: NonNullable<CommandSpec["stdin"]>;
	flags: LeafFlag[];
	effects: CommandEffect[];
	outputs: CommandOutput[];
	exit: { codes: number[]; exitCodeMap?: Record<string, number> };
	longRunning: boolean;
	successMeans: NonNullable<CommandSpec["successMeans"]>;
	source: "spec" | "usage";
}

const DEFAULT_EFFECTS: readonly CommandEffect[] = ["read", "write-local"];
const DEFAULT_EXIT_CODES: readonly number[] = [0, 1, 2];

function defaultOutputs(usage: string | undefined): CommandOutput[] {
	return usage?.includes("--json") === true ? [{ format: "text" }, { format: "json" }] : [{ format: "text" }];
}

/**
 * Synopsis tokens. A space-free `a|b` word run stays one token, so a value set after a flag (`--method browser|device`)
 * reaches the flag as its choices; a `|` with spaces around it, or before a flag (`[--json|--text]`), stays its own
 * token and separates alternatives as before. `(` and `)` group alternatives that share what follows them
 * (`(--session | --verify) <id|path>`). An inline `=value` stops at a closing bracket.
 */
const TOKEN =
	/\[|\]|\(|\)|\||--[a-z][a-z0-9-]*(?:=[^\s\]]+)?|<[^>]+>(?:\.\.\.)?|\.\.\.|[^\s[\]|()]+(?:\|[^\s[\]|()-][^\s[\]|()]*)*/gu;
/** A value set word: `a|b|c`, each choice a plain word such as `user-managed`. */
const VALUE_SET = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\|[A-Za-z0-9][A-Za-z0-9-]*)+$/u;
/** A metavariable spelled in capitals, such as `SHA256` or `N`. */
const CAPS_VALUE = /^[A-Z][A-Z0-9_]*$/u;

function synopsisValue(valueText: string): ManifestValue {
	const bare = valueText.replace(/^<|>(?:\.\.\.)?$/gu, "");
	return bare.includes("|") ? bare.split("|") : "string";
}

/**
 * Positionals and flags read from a synopsis such as `store put <tag> <file> [--blob <name>] [--json]`. A `( a | b )`
 * group's flags conflict with each other and take the value that follows the group; a positional on either side of
 * a top-level ` | ` is one alternative, so it is not required (`<session> | --run <run-id>`).
 */
function fromUsage(usage: string, pathLength: number): { positionals: ManifestPositional[]; flags: ManifestFlag[] } {
	const tokens = usage.split(/\s+/u).slice(pathLength).join(" ").match(TOKEN) ?? [];
	const positionals: Array<{ name: string; required: boolean; variadic: boolean }> = [];
	const flags = new Map<string, ManifestFlag>();
	const groups: Array<{ names: string[]; alternatives: boolean }> = [];
	let depth = 0;
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i] ?? "";
		if (token === "[") depth += 1;
		else if (token === "]") depth = Math.max(0, depth - 1);
		else if (token === "(") groups.push({ names: [], alternatives: false });
		else if (token === ")") {
			const group = groups.pop();
			if (group === undefined) continue;
			const next = tokens[i + 1];
			const shared = next?.startsWith("<") ? synopsisValue(next) : undefined;
			if (shared !== undefined) i += 1;
			for (const name of group.names) {
				const flag = flags.get(name);
				if (flag === undefined) continue;
				const conflicts = group.alternatives ? group.names.filter((other) => other !== name) : [];
				flags.set(name, {
					...flag,
					...(shared !== undefined && flag.value === "boolean" ? { value: shared } : {}),
					...(conflicts.length > 0 ? { conflicts } : {}),
				});
			}
			groups.at(-1)?.names.push(...group.names);
		} else if (token === "|") {
			const group = groups.at(-1);
			if (group !== undefined) group.alternatives = true;
			else if (depth === 0 && tokens[i - 1]?.startsWith("<")) {
				const last = positionals.at(-1);
				if (last !== undefined) last.required = false;
			}
		} else if (token === "...") {
			const last = positionals.at(-1);
			if (last !== undefined) last.variadic = true;
		} else if (/^--?[a-z]/u.test(token)) {
			const [name = token, inline] = token.split("=", 2);
			let value: ManifestValue = "boolean";
			const next = tokens[i + 1];
			const valueText =
				inline ??
				(next !== undefined && (next.startsWith("<") || VALUE_SET.test(next) || CAPS_VALUE.test(next)) ? next : undefined);
			if (valueText !== undefined) {
				if (inline === undefined) i += 1;
				value = synopsisValue(valueText);
			}
			if (!flags.has(name)) flags.set(name, { name, value });
			groups.at(-1)?.names.push(name);
		} else if (token.startsWith("<")) {
			positionals.push({
				name: token.replace(/^<|>(?:\.\.\.)?$/gu, ""),
				required: depth === 0 && !(groups.length === 0 && tokens[i - 1] === "|"),
				variadic: token.endsWith("..."),
			});
		}
	}
	flags.set("--help", { name: "--help", aliases: ["-h"], value: "boolean" });
	return { positionals, flags: [...flags.values()] };
}

function leafEntry(
	path: string[],
	spec: CommandSpec,
	options: {
		hidden: boolean;
		kind: "leaf" | "group";
		inheritedEffects: readonly CommandEffect[];
		positionals?: ReadonlyArray<ManifestPositional>;
		flags?: ReadonlyArray<ManifestFlag>;
	},
): ManifestLeaf {
	const usage = spec.usage !== undefined && spec.usage.length > 0 ? spec.usage : undefined;
	const derived =
		options.positionals !== undefined && options.flags !== undefined
			? null
			: usage !== undefined
				? fromUsage(usage, path.length)
				: { positionals: [], flags: [{ name: "--help", aliases: ["-h"], value: "boolean" as const }] };
	const positionals = options.positionals ?? derived?.positionals ?? [];
	const flags = options.flags ?? derived?.flags ?? [];
	const exit =
		spec.exit !== undefined
			? {
					codes: [...spec.exit.codes],
					...(spec.exit.exitCodeMap !== undefined ? { exitCodeMap: { ...spec.exit.exitCodeMap } } : {}),
				}
			: { codes: [...DEFAULT_EXIT_CODES] };
	return {
		path,
		aliases: [],
		hidden: options.hidden,
		kind: options.kind,
		...(options.kind === "group" ? { defaultAction: path.length === 1 && spec.defaultAction === true } : {}),
		...(spec.exempt !== undefined ? { exempt: spec.exempt } : {}),
		summary: spec.summary,
		...(usage !== undefined ? { usage } : {}),
		positionals: [...positionals],
		stdin: spec.stdin ?? "none",
		flags: [...flags],
		effects: [...(spec.effects ?? options.inheritedEffects)],
		outputs: spec.outputs !== undefined ? [...spec.outputs] : defaultOutputs(usage),
		exit,
		longRunning: spec.longRunning ?? false,
		successMeans: spec.successMeans ?? "completed",
		source: spec.source ?? "usage",
	};
}

/** A spec's curated rows over the flags read from the synopsis: a named flag is refined, a new one goes before `--help`. */
function withCuratedFlags(derived: ReadonlyArray<LeafFlag>, curated: ReadonlyArray<FlagSpec>): LeafFlag[] {
	const flags = new Map(derived.map((flag) => [flag.name, flag]));
	const help = flags.get("--help");
	flags.delete("--help");
	for (const flag of curated) flags.set(flag.name, { ...flags.get(flag.name), ...flag });
	return help !== undefined ? [...flags.values(), help] : [...flags.values()];
}

/** Every canonical leaf, top-level commands first in declaration order, then nested leaves by path. */
async function buildManifest(specs: CommandSpecLoaders): Promise<ManifestLeaf[]> {
	const { tops, nested, leafFlags } = await specTree(specs);
	const hiddenTop = new Set(tops.filter((top) => top.spec.hidden).map((top) => top.name));
	const topEffects = new Map<string, readonly CommandEffect[]>(
		tops.map((top) => [top.name, top.spec.effects ?? DEFAULT_EFFECTS]),
	);
	const parents = new Set<string>();
	for (const key of nested.keys()) {
		const words = key.split(" ");
		for (let end = 1; end < words.length; end += 1) parents.add(words.slice(0, end).join(" "));
	}
	const entries: ManifestLeaf[] = tops.map((top) =>
		leafEntry([top.name], top.spec, {
			hidden: top.spec.hidden,
			kind: parents.has(top.name) ? "group" : "leaf",
			inheritedEffects: DEFAULT_EFFECTS,
			...(top.positionals !== undefined ? { positionals: top.positionals } : {}),
			...(top.flags !== undefined ? { flags: top.flags } : {}),
		}),
	);
	for (const key of [...nested.keys()].sort()) {
		const leaf = nested.get(key);
		if (leaf === undefined) continue;
		const path = key.split(" ");
		entries.push(
			leafEntry(path, leaf, {
				hidden: hiddenTop.has(path[0] ?? ""),
				kind: parents.has(key) ? "group" : "leaf",
				inheritedEffects: topEffects.get(path[0] ?? "") ?? DEFAULT_EFFECTS,
			}),
		);
	}
	const byKey = new Map(entries.map((entry) => [entry.path.join(" "), entry]));
	for (const [key, flags] of leafFlags) {
		const entry = byKey.get(key);
		if (entry !== undefined) entry.flags = withCuratedFlags(entry.flags, flags);
	}
	return entries;
}

/** The flags the root accepts before a subcommand (SPEC 6.4, C18): where each goes and how long it lives. */
const ROOT_FLAGS = [
	{ name: "--api-key", value: "string", placement: "root", persistence: "ephemeral", appliesTo: ["run", "acp"] },
	{
		name: "--no-context-files",
		aliases: ["-nc"],
		value: "boolean",
		placement: "root",
		persistence: "ephemeral",
		appliesTo: ["run", "acp"],
	},
	{ name: "--skill", value: "string", placement: "both", persistence: "ephemeral", appliesTo: ["run", "acp"] },
	{ name: "--no-skills", value: "boolean", placement: "both", persistence: "ephemeral", appliesTo: ["run", "acp"] },
	{ name: "--no-mcp", value: "boolean", placement: "root", persistence: "ephemeral", appliesTo: ["run", "acp"] },
] as const;

function runChildHelp(path: ReadonlyArray<string>, extra: ReadonlyArray<string>): number {
	const entry = process.argv[1];
	if (entry === undefined) return EXIT_CODES.failed;
	const child = spawnSync(process.execPath, [...process.execArgv, entry, ...path, "--help", ...extra], {
		stdio: "inherit",
	});
	if (child.error !== undefined) {
		writeCliFailure({ path: HELP_PATH, slug: "io", message: child.error.message, json: false });
		return EXIT_CODES.failed;
	}
	return child.status ?? EXIT_CODES.failed;
}

const HELP_FLAGS = {
	json: { kind: "boolean" },
	all: { kind: "boolean" },
	topics: { kind: "boolean" },
	help: { kind: "boolean", short: "h" },
} as const;

/**
 * The leaves `help <words>` means: the command itself with everything under it, or, when its last word is one of the
 * choices the command's own usage lists (`config trust hooks`), that command. Empty for anything else.
 */
function leavesNamed(manifest: ReadonlyArray<ManifestLeaf>, words: ReadonlyArray<string>): ManifestLeaf[] {
	const key = words.join(" ");
	const named = manifest.filter(
		(entry) => `${entry.path.join(" ")} `.startsWith(`${key} `) || entry.aliases.some((alias) => alias.join(" ") === key),
	);
	if (named.length > 0) return named;
	const at = words.length - 1;
	const command = words.slice(0, at).join(" ");
	return manifest.filter(
		(entry) =>
			entry.path.join(" ") === command &&
			entry.usage
				?.split(" ")
				[at]?.split("|")
				.includes(words[at] as string) === true,
	);
}

export async function runHelpCommand(args: ReadonlyArray<string>, specs: CommandSpecLoaders): Promise<number> {
	const parsed = parseCommandFlags(args, HELP_FLAGS);
	if (!parsed.ok) {
		writeCliFailure({ path: HELP_PATH, slug: parsed.slug, message: parsed.message, json: args.includes("--json") });
		return EXIT_CODES.notStarted;
	}
	const words = parsed.positional;
	const json = parsed.flags.json === true;
	const all = parsed.flags.all === true;
	const topics = parsed.flags.topics === true;
	if (parsed.flags.help === true && words.length === 0) {
		process.stdout.write(HELP);
		return EXIT_CODES.success;
	}
	if (topics && (words.join(" ") !== "run" || json)) {
		writeCliFailure({ path: HELP_PATH, slug: "usage", message: "--topics applies only to help run", json });
		return EXIT_CODES.notStarted;
	}
	if (all && (json || words.length > 0)) {
		writeCliFailure({ path: HELP_PATH, slug: "usage", message: "--all applies only to the root help", json });
		return EXIT_CODES.notStarted;
	}
	const manifest = words.length > 0 || json ? await buildManifest(specs) : [];
	const key = words.join(" ");
	const leaves = words.length > 0 ? leavesNamed(manifest, words) : manifest;
	if (words.length > 0 && leaves.length === 0) {
		writeCliFailure({ path: HELP_PATH, slug: "unknown_command", message: `unknown command: ${key}`, json });
		return EXIT_CODES.notStarted;
	}
	if (topics) {
		process.stdout.write((await import("./run-help.js")).RUN_TOPICS);
		return EXIT_CODES.success;
	}
	if (json) {
		writeJson(
			process.stdout,
			jsonDocument({
				schema: "help",
				leaves,
				rootFlags: ROOT_FLAGS,
				errorSlugs: ERROR_SLUGS,
				exitCodes: EXIT_CODES,
				schemas: SCHEMA_NAMES,
			}),
		);
		return EXIT_CODES.success;
	}
	if (words.length === 0) return runChildHelp([], all ? ["--all"] : []);
	return runChildHelp(words, []);
}
