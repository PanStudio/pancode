// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ShellToken } from "../../core/shell-scan.js";
import { scanShellLike, shellCommandArguments, splitSegments } from "../../core/shell-scan.js";
import { readCommand } from "./command-reading.js";
import type { GitArgv } from "./git-command-normalization.js";
import {
	commandWordIndex,
	GIT_NORMALIZED_SUBCOMMANDS,
	isGitExecutable,
	KNOWN_GIT_BUILTINS,
	normalizeGitFlags,
	readGitArgv,
} from "./git-command-normalization.js";
import { inertQuotedMatch } from "./literal-exemption.js";
import { segmentShellScript } from "./shell-segments.js";

export type { GitArgv } from "./git-command-normalization.js";
export { readGitArgv } from "./git-command-normalization.js";

/**
 * The one Git classifier (Codex review, "Task-worktree Git contract"). Bash
 * parsing and the typed git tool both reduce a call to the argv Git reads
 * after its executable and classify that argv here, so the same argv reaches
 * the same verdict whichever surface carried it.
 *
 * Classes, least to most consequential:
 *   inspect               reads repository state and invokes no configured helper;
 *   task-mutation         the narrow set a worker may run in its owned, attested
 *                         task worktree: `add` of literal paths and an ordinary
 *                         `commit -m` on the current branch;
 *   other-local-mutation  every other local change, and every form this module
 *                         does not recognize (unknown fails conservative);
 *   outward               reaches or reconfigures a remote;
 *   destructive           the existing damage-control hard blocks, unchanged.
 *
 * Only the class is decided here. Who may run which class is the admission
 * evaluator's business.
 */

export type GitCommandClass = "inspect" | "task-mutation" | "other-local-mutation" | "outward" | "destructive";

export interface GitArgvVerdict {
	class: GitCommandClass;
	/** The Git subcommand, or null when the argv names none. */
	subcommand: string | null;
	reason: string;
}

export interface GitEffects {
	pushes: boolean;
	discards: boolean;
	cleansIgnored: boolean;
	deletedBranches: string[] | null;
	movesHead: boolean;
	losesStash: boolean;
	leavesWorktree: boolean;
}

export type GitCommandVerdict = GitArgvVerdict & { argv: string[]; effects: GitEffects };

export interface GitInvocation {
	argv: GitArgv;
	/** Exactly `git ...` at top level with no wrapper, assignment, keyword or path-spelled executable. */
	bare: boolean;
	depth: number;
	viaAlias: boolean;
	normalized: string | null;
}

const SEVERITY: Readonly<Record<GitCommandClass, number>> = {
	inspect: 0,
	"task-mutation": 1,
	"other-local-mutation": 2,
	outward: 3,
	destructive: 4,
};

const MAX_NESTED_GIT_SHELL_DEPTH = 3;

const GIT_DESTRUCTIVE_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
	{ name: "git-push-force-long", re: /\bgit\s+push\s+--force(?![\w-])/i },
	{ name: "git-push-force-short", re: /\bgit\s+push\s+-f(?![\w-])/i },
	{ name: "git-reset-hard", re: /\bgit\s+reset\s+--hard\b/i },
	// Preview flags can follow force flags; the damage-control rule checks the whole clean command.
	{ name: "git-checkout-dot", re: /\bgit\s+checkout\s+--\s+\./i },
	{ name: "git-branch-D", re: /\bgit\s+branch\s+-D\b/i },
	// A source ref changes which content is restored; whole-tree pathspecs own the confirmation rail.
];

/**
 * Discard commands read from normalized Git invocations, so a project policy or
 * a confirmed rail that admitted the call under another rule id still snapshots.
 * Deliberately wider than the rules: any checkout or restore with a pathspec
 * overwrites worktree files, and a snapshot that turns out unneeded is reused.
 */
const GIT_DISCARD_COMMANDS: ReadonlyArray<RegExp> = [
	/^git checkout\b.*\s(?:--\s|\.|:\/|-f\b|--force\b)/u,
	// Match `git switch` discard flags only among options before `--`, skipping values of `-c`/`-C`/`--create`/`--force-create`/`--orphan`/`--conflict`.
	/^git switch(?:\s+(?:(?:-[cC]|--(?:create|force-create|orphan|conflict))\s+\S+|(?!(?:--|-c|-C|--create|--force-create|--orphan|--conflict)(?:\s|$))\S+))*\s+(?:-f|--force|--discard-changes)(?:\s|$)/u,
	/^git restore\b/u,
	/^git clean\b/u,
	/^git reset\b.*\s--(?:hard|merge|keep)\b/u,
	/^git stash\s+(?:drop|clear|pop)\b/u,
];

/** Subcommands that only read. Helper-invoking flags still lift them (see {@link helperFlag}). */
const INSPECT_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"rev-parse",
	"rev-list",
	"ls-files",
	"ls-tree",
	"cat-file",
	"blame",
	"annotate",
	"shortlog",
	"describe",
	"grep",
	"show-ref",
	"merge-base",
	"name-rev",
	"whatchanged",
	"show-branch",
	"for-each-ref",
	"count-objects",
	"check-ignore",
	"check-attr",
	"check-ref-format",
	"diff-tree",
	"diff-files",
	"diff-index",
	"range-diff",
	"cherry",
	"var",
	"help",
	"version",
]);

/** Subcommands that reach a remote or change where one is. */
const OUTWARD_SUBCOMMANDS = new Set([
	"push",
	"fetch",
	"pull",
	"clone",
	"ls-remote",
	"send-email",
	"send-pack",
	"fetch-pack",
	"request-pull",
	"svn",
	"p4",
	"cvsimport",
	"cvsexportcommit",
	"lfs",
]);

/**
 * Long flags that make an otherwise read-only command run a configured helper
 * (external diff, text conversion, a pager, a signature verifier), write a
 * file, or read outside the repository. Git's parse-options accepts any
 * unambiguous prefix of a long option, so `--open-f=cmd` is
 * `--open-files-in-pager=cmd`: {@link helperFlag} matches every prefix, with or
 * without `=value`. An ambiguous prefix is an error in Git, so refusing it
 * costs an ask at worst.
 */
const HELPER_LONG_FLAGS: ReadonlyArray<string> = [
	"--ext-diff",
	"--textconv",
	"--filters",
	"--show-signature",
	"--output",
	"--open-files-in-pager",
	"--no-index",
	"--contents",
	"--upload-pack",
	"--exec",
	// Options whose value names a file Git then reads: a revs file, an exclude list, a pattern file.
	"--ignore-revs-file",
	"--exclude-from",
	"--exclude-per-directory",
	"--file",
];
/** Short flags whose value is a file, only in the subcommands where the letter means that (`log -S` is a pickaxe string). */
const FILE_SHORT_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["-S", new Set(["blame", "annotate"])],
	["-X", new Set(["ls-files"])],
	["-f", new Set(["grep"])],
]);

function helperFlag(subcommand: string, arg: string): boolean {
	if (arg.startsWith("--")) {
		const name = (arg.split("=", 1)[0] ?? "").slice(2);
		return name.length > 0 && HELPER_LONG_FLAGS.some((flag) => flag.slice(2).startsWith(name));
	}
	// -O[<pager>] runs a pager; an attached value (-Ocmd) is the same flag.
	if (arg.startsWith("-O")) return true;
	if (!/^-[^-]/u.test(arg)) return false;
	for (const [flag, subcommands] of FILE_SHORT_FLAGS) {
		if (!subcommands.has(subcommand)) continue;
		// The value attaches (-Sfile) or follows; grep also takes -f inside a cluster (-nf FILE).
		if (arg.startsWith(flag) || (flag === "-f" && /^-[A-Za-z]*f/u.test(arg))) return true;
	}
	return false;
}

/** Options `add` accepts in the task set; paths follow `--`. */
const TASK_ADD_OPTIONS = new Set(["-A", "--all", "-u", "--update"]);
/** Flags `commit` accepts in the task set besides its message. */
const TASK_COMMIT_FLAGS = new Set(["-a", "--all", "-q", "--quiet", "-s", "--signoff"]);

/**
 * Why a pathspec is not a literal path inside the working tree, or null when
 * it is one. Magic (`:(...)`, `:/`), globs, brace and variable expansion,
 * absolute paths and `..` segments are refused: each can name more, or other,
 * files than the words say.
 */
export function literalGitPathError(path: string): string | null {
	if (path.length === 0) return "an empty path";
	if (/[\0\r\n]/u.test(path)) return `path ${JSON.stringify(path)} contains a control character`;
	if (path.startsWith(":")) return `path ${JSON.stringify(path)} is a magic pathspec`;
	if (/[*?[\]{}$`\\]/u.test(path)) return `path ${JSON.stringify(path)} contains a glob or expansion character`;
	if (path.startsWith("~")) return `path ${JSON.stringify(path)} starts with ~`;
	if (path.startsWith("/") || /^[A-Za-z]:/u.test(path)) return `path ${JSON.stringify(path)} is absolute`;
	if (path.split("/").includes("..")) return `path ${JSON.stringify(path)} leaves the working tree`;
	return null;
}

function literalPathsError(paths: ReadonlyArray<string>): string | null {
	for (const path of paths) {
		const error = literalGitPathError(path);
		if (error !== null) return error;
	}
	return null;
}

/** Null when `add <args>` is in the task set, else why not. */
function taskAddError(args: ReadonlyArray<string>): string | null {
	const separator = args.indexOf("--");
	const options = separator === -1 ? args : args.slice(0, separator);
	const paths = separator === -1 ? [] : args.slice(separator + 1);
	for (const option of options) {
		if (!option.startsWith("-")) return `git add names path ${JSON.stringify(option)} before --; literal paths follow --`;
		if (!TASK_ADD_OPTIONS.has(option)) return `git add option ${option} is outside the task set`;
	}
	if (paths.length === 0 && options.length === 0) return "git add names no path";
	return literalPathsError(paths);
}

/** Null when `commit <args>` is an ordinary message commit on the current branch, else why not. */
function taskCommitError(args: ReadonlyArray<string>): string | null {
	let messages = 0;
	for (let index = 0; index < args.length; index += 1) {
		const word = args[index] ?? "";
		if (word === "-m" || word === "--message") {
			if (index + 1 >= args.length) return `git commit ${word} has no message`;
			messages += 1;
			index += 1;
			continue;
		}
		if (word.startsWith("--message=")) {
			messages += 1;
			continue;
		}
		if (TASK_COMMIT_FLAGS.has(word)) continue;
		// A short bundle of task flags, optionally ending in m with its message
		// attached (`-am"msg"`) or in the next word (`-am msg`).
		const bundle = /^-([aqs]*)(m?)(.*)$/u.exec(word);
		if (bundle !== null && word.length > 1 && !word.startsWith("--") && (bundle[1] !== "" || bundle[2] !== "")) {
			if (bundle[2] === "m") {
				messages += 1;
				if (bundle[3] === "") {
					if (index + 1 >= args.length) return `git commit ${word} has no message`;
					index += 1;
				}
				continue;
			}
			if (bundle[3] === "") continue;
		}
		if (word === "--") return "git commit of named paths is outside the task set";
		if (!word.startsWith("-")) return `git commit names path ${JSON.stringify(word)}; the task set commits the index`;
		// --amend, --no-verify, -F/--file, -C/-c, --fixup, --squash, -S, --author,
		// --date, -e and every other option change what is committed, where the
		// message comes from, or whether hooks and helpers run.
		return `git commit option ${word} is outside the task set`;
	}
	if (messages === 0) return "git commit without -m would open an editor";
	return null;
}

function everyArgIn(args: ReadonlyArray<string>, allowed: ReadonlyArray<string>): boolean {
	return args.every((arg) => allowed.includes(arg));
}

const BRANCH_LISTING_FLAGS: ReadonlySet<string> = new Set([
	"-a",
	"--all",
	"-r",
	"--remotes",
	"-v",
	"-vv",
	"--verbose",
	"--list",
	"-l",
	"--show-current",
	"--no-color",
]);

function isTagListingArgs(args: ReadonlyArray<string>): boolean {
	if (args.length === 0) return true;
	let hasExplicitList = false;
	let sawOperand = false;
	for (const arg of args) {
		if (arg === "-l" || arg === "--list") {
			if (sawOperand) return false;
			hasExplicitList = true;
			continue;
		}
		if (/^-n\d*$/u.test(arg)) {
			if (sawOperand) return false;
			continue;
		}
		if (arg.startsWith("-")) return false;
		if (!hasExplicitList) return false;
		sawOperand = true;
	}
	return true;
}

function subcommandClass(subcommand: string, args: ReadonlyArray<string>): { class: GitCommandClass; reason: string } {
	const other = (reason: string) => ({ class: "other-local-mutation" as const, reason });
	if (OUTWARD_SUBCOMMANDS.has(subcommand)) return { class: "outward", reason: `git ${subcommand} reaches a remote` };
	if (subcommand === "add") {
		const error = taskAddError(args);
		return error === null
			? { class: "task-mutation", reason: "git add of literal paths" }
			: other(`${error}; only git add [-A|-u] -- <literal paths> is in the task set`);
	}
	if (subcommand === "commit") {
		const error = taskCommitError(args);
		return error === null
			? { class: "task-mutation", reason: "git commit -m on the current branch" }
			: other(`${error}; only git commit -m <message> is in the task set`);
	}
	const helper = args.find((arg) => helperFlag(subcommand, arg));
	const inspect = (reason: string) =>
		helper === undefined
			? { class: "inspect" as const, reason }
			: other(`git ${subcommand} ${helper} runs a configured helper, writes a file, or reads outside the repository`);
	if (INSPECT_SUBCOMMANDS.has(subcommand)) return inspect(`git ${subcommand} reads repository state`);
	switch (subcommand) {
		case "branch":
			if (args.every((arg) => BRANCH_LISTING_FLAGS.has(arg) || /^-[arv]+$/u.test(arg)))
				return inspect("git branch lists branches");
			break;
		case "tag":
			if (isTagListingArgs(args)) return inspect("git tag lists tags");
			break;
		case "stash":
			if (args[0] === "list" || args[0] === "show") return inspect(`git stash ${args[0]} reads the stash`);
			break;
		case "worktree":
			if (args[0] === "list") return inspect("git worktree list reads worktrees");
			break;
		case "reflog":
			if (args.length === 0 || args[0] === "show") return inspect("git reflog reads the reflog");
			break;
		case "notes":
			if (args[0] === "list" || args[0] === "show") return inspect(`git notes ${args[0]} reads notes`);
			break;
		case "config":
			if (["--get", "--get-all", "--get-regexp", "--list", "-l", "--get-urlmatch", "get", "list"].includes(args[0] ?? ""))
				return inspect("git config reads configuration");
			break;
		case "remote":
			if (everyArgIn(args, ["-v", "--verbose"]) || args[0] === "get-url") return inspect("git remote lists remotes");
			return { class: "outward", reason: "git remote changes where the repository publishes or fetches" };
		case "submodule":
			if (args.length === 0 || args[0] === "status") return inspect("git submodule status reads submodules");
			return { class: "outward", reason: `git submodule ${args[0] ?? ""} can fetch or reconfigure submodules`.trim() };
		case "symbolic-ref":
			if (everyArgIn(args, ["HEAD", "-q", "--quiet", "--short"])) return inspect("git symbolic-ref reads HEAD");
			break;
	}
	return other(`git ${subcommand} changes local repository state outside the task set`);
}

/** POSIX spelling of `git <argv>` for the shell-string safety net. Quoting only; never executed. */
export function gitArgvCommand(argv: ReadonlyArray<string>): string {
	return [
		"git",
		...argv.map((word) => (/^[A-Za-z0-9_./:=@%+,-]+$/u.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`)),
	].join(" ");
}

/**
 * Classify the argv Git reads after its executable. `-C <dir>` only moves
 * where Git runs, so it leaves an inspection an inspection: the worker Git
 * gate then defers to command recognition, whose {@link readGitArgv} caller
 * holds every `-C` directory to the workspace, instead of asking for
 * `git -C . diff` as a repository mutation. A task mutation behind `-C` still
 * escalates, since the task set is judged in the run's own cwd.
 */
export function classifyGitArgv(argv: ReadonlyArray<string>): GitArgvVerdict {
	const parsed = readGitArgv(argv);
	const stoppedAt = parsed.argv[parsed.subcommandAt];
	if (stoppedAt === "--version" || stoppedAt === "--help" || stoppedAt === "-h") {
		return { class: "inspect", subcommand: null, reason: `git ${stoppedAt} prints information` };
	}
	let verdict: GitArgvVerdict;
	if (parsed.subcommand === null) {
		verdict = { class: "inspect", subcommand: null, reason: "git with no subcommand prints usage" };
	} else {
		verdict = { subcommand: parsed.subcommand, ...subcommandClass(parsed.subcommand, parsed.rest) };
	}
	let redirect = parsed.redirect;
	if (redirect === null && (parsed.chdirs.length > 0 || parsed.invalidChdir) && verdict.class === "task-mutation") {
		redirect = "-C";
	}
	if (redirect !== null && SEVERITY[verdict.class] < SEVERITY["other-local-mutation"]) {
		verdict = {
			...verdict,
			class: "other-local-mutation",
			reason: `global option ${redirect} can change the repository, configuration, executable path, hooks or destination`,
		};
	}
	// The damage-control hard blocks stay the classifier's, read on the same spelling.
	const spelled = gitArgvCommand(argv);
	const hit = gitDestructiveHit(spelled, spelled);
	if (hit !== null) {
		return { ...verdict, class: "destructive", reason: `damage control: pattern:${hit}` };
	}
	return verdict;
}

function normalizeCandidate(words: string[]): string | null {
	return GIT_NORMALIZED_SUBCOMMANDS.has(words[0] ?? "") ? ["git", ...normalizeGitFlags(words)].join(" ") : null;
}

function gitShellAliasBody(rest: ReadonlyArray<string>, trimmedAlias: string): string {
	const restArgs = rest.join(" ");
	return restArgs.length > 0 ? `${trimmedAlias.slice(1)} ${restArgs}` : trimmedAlias.slice(1);
}

function walkGitNest(
	command: string,
	depth: number,
	viaAlias: boolean,
	invocations: GitInvocation[],
	initialTokens?: ReadonlyArray<ShellToken>,
): boolean {
	let exceededDepth = false;
	const tokens =
		depth === 0 && initialTokens !== undefined ? initialTokens : scanShellLike(command.replace(/\\\r?\n/gu, ""));
	for (const segment of splitSegments(tokens)) {
		for (const token of segment) {
			for (const sub of token.substitutions ?? []) {
				if (sub.trim().length === 0) continue;
				if (depth >= MAX_NESTED_GIT_SHELL_DEPTH) {
					exceededDepth = true;
				} else if (walkGitNest(sub, depth + 1, viaAlias, invocations)) {
					exceededDepth = true;
				}
			}
		}
		const words = shellCommandArguments(segment);
		const start = commandWordIndex(words);
		const commandWords = words.slice(start);
		const nested = segmentShellScript(commandWords);
		if (typeof nested === "string" && nested.trim().length > 0) {
			if (depth >= MAX_NESTED_GIT_SHELL_DEPTH) {
				exceededDepth = true;
			} else if (walkGitNest(nested, depth + 1, viaAlias, invocations)) {
				exceededDepth = true;
			}
		}
		const executable = words[start] ?? "";
		if (!isGitExecutable(executable)) continue;
		const parsed = readGitArgv(words.slice(start + 1));
		const bare = depth === 0 && !viaAlias && start === 0 && executable === "git";
		const aliasTarget = parsed.subcommand === null ? undefined : parsed.aliases.get(parsed.subcommand.toLowerCase());
		if (aliasTarget === undefined) {
			const resolvedWords = parsed.subcommand === null ? [] : [parsed.subcommand, ...parsed.rest];
			invocations.push({
				argv: parsed,
				bare,
				depth,
				viaAlias,
				normalized: normalizeCandidate(resolvedWords),
			});
			continue;
		}
		invocations.push({
			argv: parsed,
			bare,
			depth,
			viaAlias,
			normalized: null,
		});
		const trimmed = aliasTarget.trim();
		if (trimmed.startsWith("!")) {
			if (depth >= MAX_NESTED_GIT_SHELL_DEPTH) {
				exceededDepth = true;
			} else if (walkGitNest(gitShellAliasBody(parsed.rest, trimmed), depth + 1, true, invocations)) {
				exceededDepth = true;
			}
		} else {
			const expanded = scanShellLike(trimmed)
				.filter((token) => !token.operator)
				.map((token) => token.value);
			const resolvedWords = [...expanded, ...parsed.rest];
			if (resolvedWords.length > 0) {
				invocations.push({
					argv: readGitArgv(resolvedWords),
					bare: false,
					depth,
					viaAlias: true,
					normalized: normalizeCandidate(resolvedWords),
				});
			}
		}
	}
	return exceededDepth;
}

/**
 * Every Git invocation a bash command runs, walking `sh/bash -c` scripts,
 * command substitutions and inline `-c alias.*` definitions up to depth 3.
 */
export function gitInvocations(command: string, initialTokens?: ReadonlyArray<ShellToken>): GitInvocation[] {
	const invocations: GitInvocation[] = [];
	walkGitNest(command, 0, false, invocations, initialTokens);
	return invocations;
}

/**
 * True when any Git invocation (including inside nested `sh/bash -c`,
 * substitutions or inline aliases) runs a non-builtin subcommand.
 */
export function invokesUnknownGitSubcommand(command: string): boolean {
	return readCommand(command).git.some(
		(invocation) =>
			invocation.argv.subcommand !== null && !KNOWN_GIT_BUILTINS.has(invocation.argv.subcommand.toLowerCase()),
	);
}

/** True when nested `sh/bash -c` scripts or `!shell` git aliases exceed `MAX_NESTED_GIT_SHELL_DEPTH` (fail closed). */
export function exceedsGitShellNestingDepth(command: string): boolean {
	const reading = readCommand(command);
	return walkGitNest(command, 0, false, [], /\\\r?\n/u.test(command) ? undefined : reading.tokens);
}

function matchGitDestructive(haystack: string, command = haystack): string | null {
	for (const pattern of GIT_DESTRUCTIVE_PATTERNS) {
		if (pattern.re.test(haystack) && !inertQuotedMatch(command, pattern.re)) return pattern.name;
	}
	return null;
}

/**
 * First destructive Git pattern matching `scan` (with the quoted-argument
 * exemption on `command`) or any normalized Git invocation of `command`, or null.
 */
export function gitDestructiveHit(scan: string, command: string): string | null {
	const rawHit = matchGitDestructive(scan, command);
	if (rawHit !== null) return rawHit;
	for (const invocation of readCommand(command).git) {
		if (invocation.normalized === null) continue;
		const hit = matchGitDestructive(invocation.normalized);
		if (hit !== null) return hit;
	}
	return null;
}

/**
 * Local branches a `git branch` delete names (`-d`, `-D`, `--delete`, alone or
 * in a flag cluster), or null when no segment deletes a branch. A deleted
 * branch takes its reflog with it, so nothing but a pin keeps its commits. A
 * remote-tracking delete (`-r`) is still a ref delete but pins nothing: the
 * next fetch brings those refs back.
 */
function deletedBranches(candidates: ReadonlyArray<string>): string[] | null {
	let found: string[] | null = null;
	for (const candidate of candidates) {
		const words = candidate.split(/\s+/u);
		if (words[1] !== "branch") continue;
		let deletes = false;
		let remote = false;
		let operands = false;
		const names: string[] = [];
		for (const word of words.slice(2)) {
			if (operands || !word.startsWith("-") || word === "-") {
				names.push(word);
			} else if (word === "--") {
				operands = true;
			} else if (word.startsWith("--")) {
				// Git takes any unique prefix: `--d` is already --delete, while `--r`
				// and `--re` could still be --recurse-submodules.
				const option = word.split("=")[0] ?? word;
				if (option.length >= 3 && "--delete".startsWith(option)) deletes = true;
				if (option.length >= 5 && "--remotes".startsWith(option)) remote = true;
			} else {
				if (/[dD]/u.test(word)) deletes = true;
				if (word.includes("r")) remote = true;
			}
		}
		if (deletes) found = [...(found ?? []), ...(remote ? [] : names)];
	}
	return found;
}

/**
 * A reset whose first operand is not HEAD moves the branch tip. A path
 * operand reads as a commit here; the only cost of that is a pin.
 */
function movesBranchTip(candidate: string): boolean {
	const words = candidate.split(/\s+/u);
	if (words[1] !== "reset") return false;
	for (const word of words.slice(2)) {
		if (word === "--") return false;
		if (word.startsWith("-")) continue;
		return word !== "HEAD" && word !== "@";
	}
	return false;
}

function computeGitEffects(candidates: ReadonlyArray<string>, leavesWorktree: boolean): GitEffects {
	return {
		pushes: candidates.some(
			(candidate) => /^git push(?:\s|$)/u.test(candidate) && !/(?:^|\s)--dry-run(?:\s|$)/u.test(candidate),
		),
		discards: candidates.some((candidate) => GIT_DISCARD_COMMANDS.some((re) => re.test(candidate))),
		cleansIgnored: candidates.some(
			(candidate) => /^git clean\b/u.test(candidate) && /\s-(?!-)[A-Za-z]*[xX]/u.test(candidate),
		),
		deletedBranches: deletedBranches(candidates),
		movesHead: candidates.some(movesBranchTip),
		losesStash: candidates.some((candidate) => /^git stash\s+(?:drop|clear|pop)\b/u.test(candidate)),
		leavesWorktree,
	};
}

/**
 * The verdict for everything Git a bash command runs, or null when it runs no
 * Git. The strictest invocation decides. The task set is only ever one bare,
 * simple `git` command: a task mutation inside a compound command, behind a
 * wrapper, or through a path-spelled executable is other-local-mutation.
 */
export function classifyBashGit(command: string): GitCommandVerdict | null {
	const reading = readCommand(command);
	const joined = command.replace(/\\\r?\n/gu, "");
	const surface = joined === command ? reading.tokens : scanShellLike(joined);
	const simple = !surface.some((token) => token.operator || (token.substitutions?.length ?? 0) > 0);
	const invocations = reading.git;
	if (invocations.length === 0) return null;
	let strictest: (GitArgvVerdict & { argv: string[] }) | null = null;
	for (const invocation of invocations) {
		let verdict: GitArgvVerdict & { argv: string[] } = {
			...classifyGitArgv(invocation.argv.argv),
			argv: [...invocation.argv.argv],
		};
		if (verdict.class === "task-mutation" && (!simple || !invocation.bare || invocations.length > 1)) {
			verdict = {
				...verdict,
				class: "other-local-mutation",
				reason: `${verdict.reason} is in the task set only as one plain git command, not inside a compound command or behind a wrapper`,
			};
		}
		if (strictest === null || SEVERITY[verdict.class] > SEVERITY[strictest.class]) strictest = verdict;
	}
	if (strictest === null) return null;
	const candidates = invocations.flatMap((invocation) =>
		invocation.normalized === null ? [] : [invocation.normalized],
	);
	return {
		...strictest,
		effects: computeGitEffects(candidates, strictest.class === "inspect"),
	};
}
