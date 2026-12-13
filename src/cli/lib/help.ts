// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Light command metadata (spec stubs) and the help request test (CLI
 * convention C1). A spec under `src/cli/specs/` holds what root help and
 * `help --json` need without importing the command's implementation.
 *
 * Leaf of the CLI lib: imports nothing.
 */
/** What a command may touch when it runs, declared on its spec for `help --json`. */
export type CommandEffect = "read" | "write-local" | "network" | "model" | "destructive";

/** One output surface a command can write, with its published schema name when it has one. */
export interface CommandOutput {
	readonly format: "text" | "json" | "stream-json";
	readonly schema?: string;
}

export interface CommandSpec {
	/** The command path after `pancode`, such as `["fleet"]` or `["session", "history"]`. */
	readonly path: readonly [string, ...string[]];
	/** One line, lower case, no trailing period. */
	readonly summary: string;
	/** Absent from the default root help; the command still resolves. */
	readonly hidden: boolean;
	/**
	 * The leaf's synopsis without the `pancode` prefix. A group that lists its leaves in its own `--help` renders
	 * that list from these, so its help, root `--help --all` and `help --json` read one tree.
	 */
	readonly usage?: string;
	readonly effects?: readonly CommandEffect[];
	readonly outputs?: readonly CommandOutput[];
	readonly exit?: { readonly codes: readonly number[]; readonly exitCodeMap?: Readonly<Record<string, number>> };
	readonly longRunning?: boolean;
	readonly stdin?: "none" | "task" | "secret" | "data";
	readonly successMeans?: "completed" | "accepted" | "allChildrenPassed";
	readonly defaultAction?: boolean;
	readonly exempt?: string;
	readonly source?: "spec";
}

/** How a flag carries its value in `help --json`: a switch, free text, a number, a duration (C11), a path or one of a set. */
export type ManifestValue = "boolean" | "string" | "number" | "duration" | "path" | readonly string[];

/** A positional operand row in `help --json`. */
export interface ManifestPositional {
	readonly name: string;
	readonly required: boolean;
	readonly variadic: boolean;
}

/** A flag row in `help --json`: name, aliases, value, repeatable, `both` when the root side is accepted too (C18). */
export interface ManifestFlag {
	readonly name: string;
	readonly aliases?: readonly string[];
	readonly value: ManifestValue;
	readonly repeatable?: boolean;
	readonly placement?: "leaf" | "both";
	readonly appliesTo?: "main" | "agent" | "both";
	readonly conflicts?: readonly string[];
}

/**
 * One flag a spec curates for `help --json` (SPEC 6.4, review R08). `placement` says where the flag may stand;
 * `persistence` says how long what it carries lives: `persisted` when the command writes it to disk, `ephemeral` when
 * it lives in memory for this process. Absent means the spec does not say.
 */
export interface FlagSpec {
	readonly name: string;
	readonly aliases?: readonly string[];
	readonly value: ManifestValue;
	readonly repeatable?: boolean;
	readonly placement?: "leaf" | "both";
	readonly persistence?: "ephemeral" | "persisted";
	readonly conflicts?: readonly string[];
}

/**
 * Curated flags for one leaf path, exported by a spec module as `leafFlags`. `help --json` lays each row over the flag
 * of the same name it reads from the leaf's synopsis and adds the rows the synopsis does not name.
 */
export interface LeafFlagsSpec {
	readonly path: readonly [string, ...string[]];
	readonly flags: readonly FlagSpec[];
}

/** Shape of a light command spec module under `src/cli/specs/`. */
export interface CommandSpecModule {
	readonly spec: CommandSpec;
	readonly leaves?: ReadonlyArray<CommandSpec>;
	readonly leafFlags?: ReadonlyArray<LeafFlagsSpec>;
	/** Explicit positionals when the top-level command's synopsis is not parsed by `help --json`. */
	readonly positionals?: ReadonlyArray<ManifestPositional>;
	/** Explicit full flag list when the top-level command's synopsis is not parsed by `help --json`. */
	readonly flags?: ReadonlyArray<ManifestFlag>;
}

export type CommandSpecLoader = () => Promise<CommandSpecModule>;

export type CommandSpecLoaders = ReadonlyMap<string, CommandSpecLoader>;

export function defineCommandSpec(spec: CommandSpec): CommandSpec {
	return Object.freeze({ ...spec, path: Object.freeze([...spec.path]) as CommandSpec["path"] });
}

/** `--help` or `-h` among a command's own arguments, before any `--`. */
export function helpRequested(args: ReadonlyArray<string>): boolean {
	const end = args.indexOf("--");
	const options = end === -1 ? args : args.slice(0, end);
	return options.includes("--help") || options.includes("-h");
}

/** Look up a leaf synopsis by its space-joined command path, failing loudly if renamed or omitted. */
export function leafUsage(leaves: ReadonlyArray<CommandSpec>, path: string): string {
	const usage = leaves.find((leaf) => leaf.path.join(" ") === path)?.usage;
	if (usage === undefined) throw new Error(`missing spec usage for ${path}`);
	return usage;
}
