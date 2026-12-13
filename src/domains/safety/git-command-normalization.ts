// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { GIT_GLOBAL_VALUE_OPTIONS } from "../../core/internal-git.js";
import { scanShellLike, shellCommandArguments, splitSegments } from "../../core/shell-scan.js";
import { segmentShellScript } from "./shell-segments.js";

/**
 * Words a shell runs as a wrapper around the command that follows them, with
 * the options each wrapper reads before that command. A wrapped or path-spelled
 * Git (`/usr/bin/git -C . push --force`, `env git -C . reset --hard`) used to
 * reach ordinary unrecognized execution and was admitted at yolo (F2). The
 * list only adds candidates, so an unrecognized wrapper option can make a scan
 * stricter but never hides a raw match.
 */
const WRAPPER_VALUE_OPTIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
	env: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
	command: [],
	exec: ["-a"],
	nice: ["-n", "--adjustment"],
	nohup: [],
	time: ["-f", "--format", "-o", "--output"],
	sudo: [
		"-u",
		"--user",
		"-g",
		"--group",
		"-h",
		"--host",
		"-p",
		"--prompt",
		"-C",
		"--close-from",
		"-D",
		"--chdir",
		"-R",
		"--chroot",
		"-T",
		"--command-timeout",
		"-r",
		"--role",
		"-t",
		"--type",
		"-U",
		"--other-user",
	],
	doas: ["-u", "-C"],
	timeout: ["-s", "--signal", "-k", "--kill-after"],
	stdbuf: ["-i", "--input", "-o", "--output", "-e", "--error"],
	ionice: ["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"],
	taskset: [],
	chrt: ["-T", "--sched-runtime", "-P", "--sched-period", "-D", "--sched-deadline"],
	xargs: [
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
	],
};

/** Git named bare, by path, or as the Windows executable. */
export function isGitExecutable(word: string): boolean {
	return /^git(?:\.exe)?$/iu.test(word.split(/[\\/]/u).pop() ?? "");
}

/** Shell control-flow prefix words that can immediately precede a command in one segment. */
const SHELL_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
	"if",
	"then",
	"elif",
	"else",
	"do",
	"while",
	"until",
	"!",
	"{",
]);

/** Index of the command word once shell keywords, wrappers and assignments are stripped. */
function commandWordIndex(words: ReadonlyArray<string>): number {
	let index = 0;
	while (index < words.length) {
		const word = words[index] ?? "";
		if (SHELL_PREFIX_KEYWORDS.has(word) || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(word)) {
			index++;
			continue;
		}
		const wrapper = word.split("/").pop() ?? "";
		const valueOptions = Object.hasOwn(WRAPPER_VALUE_OPTIONS, wrapper) ? WRAPPER_VALUE_OPTIONS[wrapper] : undefined;
		if (valueOptions === undefined) return index;
		index++;
		while (index < words.length) {
			const option = words[index] ?? "";
			if (option === "--") {
				index++;
				break;
			}
			if (wrapper === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(option)) {
				index++;
				continue;
			}
			// A lone `-` is env's spelling of -i.
			if (wrapper === "env" && option === "-") {
				index++;
				continue;
			}
			if (!option.startsWith("-")) break;
			index += valueOptions.includes(option) ? 2 : 1;
		}
		// timeout names its duration, taskset its CPU mask and chrt its priority before the command.
		if (wrapper === "timeout" || wrapper === "taskset" || wrapper === "chrt") index++;
	}
	return index;
}

/**
 * The argv Git reads after its executable in one shell segment's words, or
 * null when the segment does not run Git. `bare` is true only when the segment
 * is exactly `git ...`: no assignment, no wrapper, and no path spelling, so the
 * executable is whatever PATH names `git` rather than a file the command chose.
 */
export function gitCommandArgv(words: ReadonlyArray<string>): { argv: string[]; bare: boolean } | null {
	const start = commandWordIndex(words);
	const executable = words[start] ?? "";
	if (!isGitExecutable(executable)) return null;
	return { argv: words.slice(start + 1), bare: start === 0 && executable === "git" };
}

const GIT_NORMALIZED_SUBCOMMANDS = new Set([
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
const KNOWN_GIT_BUILTINS = new Set([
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

const MAX_NESTED_GIT_SHELL_DEPTH = 3;

function recordGitConfigAlias(spec: string, aliases: Map<string, string>): void {
	const eq = spec.indexOf("=");
	if (eq <= 0) return;
	const key = spec.slice(0, eq).trim();
	if (!/^alias\./iu.test(key)) return;
	const name = key.slice("alias.".length).trim().toLowerCase();
	if (name.length === 0) return;
	aliases.set(name, spec.slice(eq + 1));
}

function parseGitSegment(
	words: ReadonlyArray<string>,
	start: number,
): { subcommandIndex: number; subcommand: string; aliasTarget: string | undefined } | null {
	if (!isGitExecutable(words[start] ?? "")) return null;
	const aliases = new Map<string, string>();
	let index = start + 1;
	while (index < words.length) {
		const word = words[index] ?? "";
		if (word === "-c") {
			const spec = words[index + 1];
			if (spec !== undefined) recordGitConfigAlias(spec, aliases);
			index += 2;
			continue;
		}
		if (word.startsWith("-c") && word.length > 2) {
			recordGitConfigAlias(word.slice(2), aliases);
			index++;
			continue;
		}
		if (word === "--config-env" || GIT_GLOBAL_VALUE_OPTIONS.has(word)) {
			index += 2;
			continue;
		}
		// Every other word Git reads as a global option is one word: `-C.`,
		// `-ck=v`, `--git-dir=.git`, `--no-pager`, `--config-env=k=v`, etc.
		if (word.startsWith("-") && word !== "-" && word !== "--") {
			index++;
			continue;
		}
		break;
	}
	const subcommand = words[index] ?? "";
	return { subcommandIndex: index, subcommand, aliasTarget: aliases.get(subcommand.toLowerCase()) };
}

function someShellSegment(
	command: string,
	visit: (words: string[], substitutions: ReadonlyArray<string>) => boolean,
): boolean {
	const tokens = scanShellLike(command.replace(/\\\r?\n/gu, ""));
	for (const segment of splitSegments(tokens)) {
		const substitutions: string[] = [];
		for (const token of segment) {
			if (token.substitutions !== undefined) substitutions.push(...token.substitutions);
		}
		if (visit(shellCommandArguments(segment), substitutions)) return true;
	}
	return false;
}

function gitShellAliasBody(words: ReadonlyArray<string>, subcommandIndex: number, trimmedAlias: string): string {
	const restArgs = words.slice(subcommandIndex + 1).join(" ");
	return restArgs.length > 0 ? `${trimmedAlias.slice(1)} ${restArgs}` : trimmedAlias.slice(1);
}

/** True when any Git segment (including inside nested `sh/bash -c` or `!shell` aliases) runs a non-builtin subcommand. */
export function invokesUnknownGitSubcommand(command: string, depth = 0): boolean {
	return someShellSegment(command, (words) => {
		const start = commandWordIndex(words);
		const commandWords = words.slice(start);
		if (depth < MAX_NESTED_GIT_SHELL_DEPTH) {
			const nested = segmentShellScript(commandWords);
			if (typeof nested === "string" && nested.trim().length > 0 && invokesUnknownGitSubcommand(nested, depth + 1)) {
				return true;
			}
		}
		const git = parseGitSegment(words, start);
		if (git !== null) {
			const sub = git.subcommand;
			if (sub.length > 0 && !sub.startsWith("-") && !KNOWN_GIT_BUILTINS.has(sub.toLowerCase())) return true;
			const trimmed = git.aliasTarget?.trim();
			if (
				trimmed?.startsWith("!") &&
				depth < MAX_NESTED_GIT_SHELL_DEPTH &&
				invokesUnknownGitSubcommand(gitShellAliasBody(words, git.subcommandIndex, trimmed), depth + 1)
			) {
				return true;
			}
		}
		return false;
	});
}

/** True when nested `sh/bash -c` scripts or `!shell` git aliases exceed `MAX_NESTED_GIT_SHELL_DEPTH` (fail closed). */
export function exceedsGitShellNestingDepth(command: string, depth = 0): boolean {
	return someShellSegment(command, (words) => {
		const start = commandWordIndex(words);
		const commandWords = words.slice(start);
		const nested = segmentShellScript(commandWords);
		if (typeof nested === "string" && nested.trim().length > 0) {
			if (depth >= MAX_NESTED_GIT_SHELL_DEPTH) return true;
			if (exceedsGitShellNestingDepth(nested, depth + 1)) return true;
		}
		const git = parseGitSegment(words, start);
		if (git !== null) {
			const trimmed = git.aliasTarget?.trim();
			if (trimmed?.startsWith("!")) {
				if (depth >= MAX_NESTED_GIT_SHELL_DEPTH) return true;
				if (exceedsGitShellNestingDepth(gitShellAliasBody(words, git.subcommandIndex, trimmed), depth + 1)) return true;
			}
		}
		return false;
	});
}

/** Canonical Git scans cover alternate spellings, inline `-c alias.*` definitions, command substitutions, and nested `sh/bash -c` scripts. */
export function normalizedGitCommands(command: string, depth = 0): string[] {
	const candidates: string[] = [];
	someShellSegment(command, (words, substitutions) => {
		if (depth < MAX_NESTED_GIT_SHELL_DEPTH) {
			for (const sub of substitutions) {
				if (sub.trim().length > 0) candidates.push(...normalizedGitCommands(sub, depth + 1));
			}
		}
		const start = commandWordIndex(words);
		const commandWords = words.slice(start);
		if (depth < MAX_NESTED_GIT_SHELL_DEPTH) {
			const nested = segmentShellScript(commandWords);
			if (typeof nested === "string" && nested.trim().length > 0) {
				candidates.push(...normalizedGitCommands(nested, depth + 1));
			}
		}
		const git = parseGitSegment(words, start);
		if (git !== null) {
			let resolvedWords = words.slice(git.subcommandIndex);
			if (git.aliasTarget !== undefined) {
				const trimmed = git.aliasTarget.trim();
				if (trimmed.startsWith("!")) {
					if (depth < MAX_NESTED_GIT_SHELL_DEPTH) {
						candidates.push(...normalizedGitCommands(gitShellAliasBody(words, git.subcommandIndex, trimmed), depth + 1));
					}
					resolvedWords = [];
				} else {
					const expanded = scanShellLike(trimmed)
						.filter((token) => !token.operator)
						.map((token) => token.value);
					resolvedWords = [...expanded, ...words.slice(git.subcommandIndex + 1)];
				}
			}
			if (GIT_NORMALIZED_SUBCOMMANDS.has(resolvedWords[0] ?? "")) {
				candidates.push(["git", ...normalizeGitFlags(resolvedWords)].join(" "));
			}
		}
		return false;
	});
	return candidates;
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
function normalizeGitFlags(words: string[]): string[] {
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
