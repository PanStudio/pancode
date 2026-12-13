// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	ENV_VALUE_OPTIONS,
	isEnvAssignment,
	PRIVILEGE_VALUE_OPTIONS,
	SHELL_RESERVED_PREFIXES,
	TRANSPARENT_WRAPPERS,
} from "../../core/command-token.js";
import { GIT_GLOBAL_VALUE_OPTIONS } from "../../core/internal-git.js";

/**
 * Global options that change nothing a verdict depends on. Every other global
 * option can name another repository, working tree, configuration, executable
 * directory, namespace or pager, so it lifts the verdict to at least
 * other-local-mutation: `-C`, `-c` (core.hooksPath among others), `--git-dir`,
 * `--work-tree`, `--exec-path`, `--namespace`, `--config-env`, `-p`.
 */
const NEUTRAL_GLOBAL_OPTIONS = new Set([
	"--no-pager",
	"-P",
	"--no-optional-locks",
	"--no-replace-objects",
	"--literal-pathspecs",
	"--no-advice",
]);

/** Parsed leading global options and subcommand of a Git argv (words after the executable). */
export interface GitArgv {
	argv: string[];
	/**
	 * Directories named by leading `-C <dir>` options in order; empty or missing
	 * values are omitted and set `invalidChdir`.
	 */
	chdirs: string[];
	/** True when any leading `-C` had a missing or empty value. */
	invalidChdir: boolean;
	/** First non-neutral, non-`-C` global option before the subcommand, or null. */
	redirect: string | null;
	/** Inline `-c alias.<name>=<value>` definitions, keyed by lowercase alias name. */
	aliases: Map<string, string>;
	/** Index in `argv` where the subcommand stands, or where the global-option walk stopped. */
	subcommandAt: number;
	/** The Git subcommand, or null when absent, `--`, `-`, `--version`, `--help` or `-h`. */
	subcommand: string | null;
	/** Everything in `argv` after `subcommandAt`. */
	rest: string[];
}

/**
 * Words a shell runs as a wrapper around the command that follows them, with
 * the options each wrapper reads before that command. Built from the shared
 * tables in `src/core/command-token.ts` with Git-only deltas kept local so
 * non-Git callers of `commandTokenIndex` keep their existing readings:
 * path-spelled basenames, `command` without `-v`/`-V` short-circuit, `env`
 * stopping on `--`, `sudo` `-R`/`--chroot`, narrower `doas` (`-u`, `-C`),
 * `stdbuf` long options, `ionice` target selectors, and `exec`/`time`/`taskset`/`chrt`/`xargs`.
 */
const GIT_WRAPPER_VALUE_OPTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["env", ENV_VALUE_OPTIONS],
	["command", new Set<string>()],
	["exec", new Set(["-a"])],
	["nice", TRANSPARENT_WRAPPERS.get("nice") ?? new Set<string>()],
	["nohup", TRANSPARENT_WRAPPERS.get("nohup") ?? new Set<string>()],
	["time", new Set(["-f", "--format", "-o", "--output"])],
	["sudo", new Set([...PRIVILEGE_VALUE_OPTIONS, "-R", "--chroot"])],
	["doas", new Set(["-u", "-C"])],
	["timeout", TRANSPARENT_WRAPPERS.get("timeout") ?? new Set<string>()],
	["stdbuf", new Set([...(TRANSPARENT_WRAPPERS.get("stdbuf") ?? []), "--input", "--output", "--error"])],
	["ionice", new Set([...(TRANSPARENT_WRAPPERS.get("ionice") ?? []), "-p", "--pid", "-P", "--pgid", "-u", "--uid"])],
	["taskset", new Set<string>()],
	["chrt", new Set(["-T", "--sched-runtime", "-P", "--sched-period", "-D", "--sched-deadline"])],
	[
		"xargs",
		new Set([
			"-a",
			"--arg-file",
			"-d",
			"--delimiter",
			"-E",
			"-I",
			"-L",
			"-n",
			"--max-args",
			"-P",
			"--max-procs",
			"-s",
			"--max-chars",
		]),
	],
]);

/** Git named bare, by path, or as the Windows executable. */
export function isGitExecutable(word: string): boolean {
	return /^git(?:\.exe)?$/iu.test(word.split(/[\\/]/u).pop() ?? "");
}

/** Index of the command word once shell keywords, wrappers and assignments are stripped. */
export function commandWordIndex(words: ReadonlyArray<string>): number {
	let index = 0;
	while (index < words.length) {
		const word = words[index] ?? "";
		// `time` is handled as a wrapper below so GNU `-f`/`--format`/`-o`/`--output` values are skipped.
		if ((word !== "time" && SHELL_RESERVED_PREFIXES.has(word)) || isEnvAssignment(word)) {
			index++;
			continue;
		}
		const wrapper = word.split("/").pop() ?? "";
		const valueOptions = GIT_WRAPPER_VALUE_OPTIONS.get(wrapper);
		if (valueOptions === undefined) return index;
		index++;
		while (index < words.length) {
			const option = words[index] ?? "";
			if (option === "--") {
				index++;
				break;
			}
			if (wrapper === "env" && isEnvAssignment(option)) {
				index++;
				continue;
			}
			// A lone `-` is env's spelling of -i.
			if (wrapper === "env" && option === "-") {
				index++;
				continue;
			}
			if (!option.startsWith("-")) break;
			index += valueOptions.has(option) ? 2 : 1;
		}
		// timeout names its duration, taskset its CPU mask and chrt its priority before the command.
		if (wrapper === "timeout" || wrapper === "taskset" || wrapper === "chrt") index++;
	}
	return index;
}

export const GIT_NORMALIZED_SUBCOMMANDS = new Set([
	"clean",
	"reset",
	"push",
	"checkout",
	"switch",
	"restore",
	"branch",
	"stash",
	"reflog",
	"gc",
	"filter-branch",
]);

/** Standard Git builtin subcommands; any other subcommand is treated as an alias of unknown meaning. */
export const KNOWN_GIT_BUILTINS = new Set([
	"add",
	"am",
	"annotate",
	"apply",
	"archive",
	"backfill",
	"bisect",
	"blame",
	"branch",
	"bugreport",
	"bundle",
	"cat-file",
	"check-attr",
	"check-ignore",
	"check-mailmap",
	"check-ref-format",
	"checkout",
	"cherry",
	"cherry-pick",
	"clean",
	"clone",
	"column",
	"commit",
	"commit-graph",
	"commit-tree",
	"config",
	"count-objects",
	"credential",
	"describe",
	"diagnose",
	"diff",
	"diff-files",
	"diff-index",
	"diff-tree",
	"difftool",
	"fast-export",
	"fast-import",
	"fetch",
	"fetch-pack",
	"filter-branch",
	"fmt-merge-msg",
	"for-each-ref",
	"for-each-repo",
	"format-patch",
	"fsck",
	"gc",
	"get-tar-commit-id",
	"grep",
	"hash-object",
	"help",
	"hook",
	"imap-send",
	"index-pack",
	"init",
	"interpret-trailers",
	"log",
	"ls-files",
	"ls-remote",
	"ls-tree",
	"mailinfo",
	"mailsplit",
	"maintenance",
	"merge",
	"merge-base",
	"merge-file",
	"merge-index",
	"merge-one-file",
	"merge-tree",
	"mergetool",
	"mktag",
	"mktree",
	"multi-pack-index",
	"mv",
	"name-rev",
	"notes",
	"pack-objects",
	"pack-redundant",
	"pack-refs",
	"patch-id",
	"prune",
	"prune-packed",
	"pull",
	"push",
	"range-diff",
	"read-tree",
	"rebase",
	"receive-pack",
	"reflog",
	"remote",
	"repack",
	"replace",
	"replay",
	"request-pull",
	"rerere",
	"reset",
	"restore",
	"rev-list",
	"rev-parse",
	"revert",
	"rm",
	"scalar",
	"send-email",
	"send-pack",
	"shortlog",
	"show",
	"show-branch",
	"show-index",
	"show-ref",
	"sparse-checkout",
	"stage",
	"stash",
	"status",
	"stripspace",
	"submodule",
	"switch",
	"symbolic-ref",
	"tag",
	"unpack-file",
	"unpack-objects",
	"update-index",
	"update-ref",
	"update-server-info",
	"upload-archive",
	"upload-pack",
	"var",
	"verify-commit",
	"verify-pack",
	"verify-tag",
	"version",
	"whatchanged",
	"worktree",
	"write-tree",
]);

function recordGitConfigAlias(spec: string, aliases: Map<string, string>): void {
	const eq = spec.indexOf("=");
	if (eq <= 0) return;
	const key = spec.slice(0, eq).trim();
	if (!/^alias\./iu.test(key)) return;
	const name = key.slice("alias.".length).trim().toLowerCase();
	if (name.length === 0) return;
	aliases.set(name, spec.slice(eq + 1));
}

/**
 * Walk the leading global options of a Git argv (everything after the `git`
 * executable) using `GIT_GLOBAL_VALUE_OPTIONS`, collecting `-C` directories,
 * inline `-c alias.*` definitions, the first redirecting global option, and
 * the subcommand with its trailing arguments.
 */
export function readGitArgv(argv: ReadonlyArray<string>): GitArgv {
	const chdirs: string[] = [];
	let invalidChdir = false;
	let redirect: string | null = null;
	const aliases = new Map<string, string>();
	let index = 0;
	while (index < argv.length) {
		const word = argv[index] ?? "";
		if (!word.startsWith("-") || word === "-" || word === "--") break;
		if (word === "--version" || word === "--help" || word === "-h") {
			return {
				argv: [...argv],
				chdirs,
				invalidChdir,
				redirect,
				aliases,
				subcommandAt: index,
				subcommand: null,
				rest: argv.slice(index + 1),
			};
		}
		if (word === "-C") {
			const dir = argv[index + 1];
			if (dir === undefined || dir.length === 0) invalidChdir = true;
			else chdirs.push(dir);
		} else {
			if (!NEUTRAL_GLOBAL_OPTIONS.has(word)) redirect ??= word;
			// Git refuses an attached `-C..`, yet a reader must still see the directory it names.
			if (word.startsWith("-C")) chdirs.push(word.slice(2));
			if (word === "-c") {
				const spec = argv[index + 1];
				if (spec !== undefined) recordGitConfigAlias(spec, aliases);
			} else if (word.startsWith("-c") && word.length > 2) {
				recordGitConfigAlias(word.slice(2), aliases);
			}
		}
		index += GIT_GLOBAL_VALUE_OPTIONS.has(word) ? 2 : 1;
	}
	const subcommandAt = Math.min(index, argv.length);
	const raw = argv[subcommandAt] ?? null;
	const subcommand = raw === null || raw === "--" || raw === "-" ? null : raw;
	return {
		argv: [...argv],
		chdirs,
		invalidChdir,
		redirect,
		aliases,
		subcommandAt,
		subcommand,
		rest: argv.slice(subcommandAt + 1),
	};
}

const SWITCH_LONG_OPTIONS: ReadonlyArray<string> = [
	"--create",
	"--no-create",
	"--force-create",
	"--no-force-create",
	"--guess",
	"--no-guess",
	"--discard-changes",
	"--no-discard-changes",
	"--quiet",
	"--no-quiet",
	"--recurse-submodules",
	"--no-recurse-submodules",
	"--progress",
	"--no-progress",
	"--merge",
	"--no-merge",
	"--conflict",
	"--no-conflict",
	"--detach",
	"--no-detach",
	"--track",
	"--no-track",
	"--force",
	"--no-force",
	"--orphan",
	"--no-orphan",
	"--overwrite-ignore",
	"--no-overwrite-ignore",
	"--ignore-other-worktrees",
	"--no-ignore-other-worktrees",
];

const SWITCH_VALUE_LONG_OPTIONS: ReadonlySet<string> = new Set([
	"--create",
	"--force-create",
	"--orphan",
	"--conflict",
]);

/** Keep a single argv value/operand intact as one whitespace-free token when joined into a canonical string. */
function singleArgToken(word: string): string {
	return /\s/u.test(word) ? word.replace(/\s+/gu, "_") : word;
}

/** Normalize `git switch` short clusters and unique long-option prefixes without touching branch values or operands after `--`. */
function normalizeSwitchFlags(words: string[]): string[] {
	const result: string[] = [words[0] ?? "switch"];
	let operands = false;
	let skipNextValue = false;
	for (let index = 1; index < words.length; index++) {
		const word = words[index] ?? "";
		if (operands) {
			result.push(singleArgToken(word));
			continue;
		}
		if (skipNextValue) {
			skipNextValue = false;
			result.push(singleArgToken(word));
			continue;
		}
		if (word === "--") {
			operands = true;
			result.push(word);
			continue;
		}
		if (word.startsWith("--")) {
			const [name = "", ...value] = word.split("=");
			let canonical = name;
			if (!SWITCH_LONG_OPTIONS.includes(name)) {
				const matches = SWITCH_LONG_OPTIONS.filter((option) => option.startsWith(name));
				if (matches.length === 1 && matches[0] !== undefined) canonical = matches[0];
			}
			result.push(singleArgToken(`${canonical}${value.length > 0 ? `=${value.join("=")}` : ""}`));
			if (value.length === 0 && SWITCH_VALUE_LONG_OPTIONS.has(canonical)) skipNextValue = true;
			continue;
		}
		if (word.startsWith("-") && word.length >= 2) {
			for (let j = 1; j < word.length; j++) {
				const flag = word[j] ?? "";
				if (flag === "c" || flag === "C") {
					if (j < word.length - 1) {
						result.push(singleArgToken(`-${word.slice(j)}`));
					} else {
						result.push(`-${flag}`);
						skipNextValue = true;
					}
					break;
				}
				result.push(`-${flag}`);
			}
			continue;
		}
		result.push(singleArgToken(word));
	}
	return result;
}

/** Git parses combined flags and unique long-option prefixes before acting. */
export function normalizeGitFlags(words: string[]): string[] {
	const subcommand = words[0] ?? "";
	if (subcommand === "switch") return normalizeSwitchFlags(words);
	// Clean and checkout each have one --f... option, so Git accepts its force prefixes.
	const options =
		subcommand === "reset"
			? [
					"--soft",
					"--mixed",
					"--hard",
					"--merge",
					"--keep",
					"--recurse-submodules",
					"--no-recurse-submodules",
					"--pathspec-from-file",
					"--pathspec-file-nul",
				]
			: subcommand === "push"
				? ["--force", "--force-with-lease", "--force-if-includes", "--follow-tags", "--delete", "--dry-run"]
				: subcommand === "clean" || subcommand === "checkout"
					? ["--force"]
					: [];
	let operands = false;
	return words.flatMap((word, index) => {
		if (index === 0 || operands) return [word];
		if (word === "--") {
			operands = true;
			return [word];
		}
		if (/^-[a-zA-Z]{2,}$/u.test(word) && ["clean", "push", "checkout"].includes(subcommand))
			return [...word.slice(1)]
				.sort((left, right) => Number(right === "f" || right === "d") - Number(left === "f" || left === "d"))
				.map((flag) => `-${flag}`);
		const [name, ...value] = word.split("=");
		if (subcommand === "push" && name === "--forc") return ["--force"];
		const matches = options.filter((option) => option.startsWith(name ?? ""));
		if (word.startsWith("--") && matches.length === 1)
			return [`${matches[0]}${value.length > 0 ? `=${value.join("=")}` : ""}`];
		return [word];
	});
}
