// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { awkOnlyPrints, commandName, sedOnlyPrints, wrappedCommand } from "./command-words.js";
import { gitCallIdentity } from "./git-inspect.js";
import {
	COMMAND_SEPARATORS,
	SHELL_WRITE_REDIRECTIONS,
	type ShellToken,
	scanShellLike,
	shellCommandWords,
	splitSegments,
} from "./shell-scan.js";
import { ToolNames } from "./tool-names.js";
import { asRecord } from "./type-guards.js";

export const EXPLORATION_TOOL_NAMES = new Set<string>([
	ToolNames.Read,
	ToolNames.Grep,
	ToolNames.Find,
	ToolNames.Ls,
	ToolNames.Count,
	ToolNames.CodeNav,
	ToolNames.Context,
	ToolNames.Git,
]);

/**
 * Programs that only inspect state unless given a writing option listed in {@link READ_PROGRAM_WRITES}.
 * `env` reads only bare; with words it runs a command (Astra r2-4).
 */
const READ_ONLY_SHELL_PROGRAMS: ReadonlySet<string> = new Set(
	"awk cat fd find grep head jq ls rg sed tail tree wc pwd whoami id uname date which stat file du df echo printenv test [ realpath readlink basename dirname".split(
		" ",
	),
);
/** Read-list programs with an option that writes a file or runs a command. */
const READ_PROGRAM_WRITES: Readonly<Record<string, (args: ReadonlyArray<string>) => boolean>> = {
	find: (args) => args.some((word) => /^-(?:delete|exec(?:dir)?|ok(?:dir)?|fprint\w*|fls)$/.test(word)),
	fd: (args) => args.some((word) => /^(?:-[A-Za-z]*[xX]|--exec(?:-batch)?)(?:=|$)/.test(word)),
	rg: (args) => args.some((word) => /^--(?:pre|hostname-bin)(?:=|$)/.test(word)),
	tree: (args) => args.some((word) => word.startsWith("-o")),
	sed: (args) => !sedOnlyPrints(args),
	awk: (args) => !awkOnlyPrints(args),
};
/** Git subcommands that only print, whatever their arguments, save `--output`. */
const GIT_INSPECTIONS = new Set([
	"status",
	"log",
	"diff",
	"show",
	"blame",
	"grep",
	"ls-files",
	"ls-tree",
	"rev-parse",
	"rev-list",
	"describe",
	"shortlog",
	"cat-file",
	"merge-base",
	"name-rev",
	"for-each-ref",
	"show-ref",
	"count-objects",
]);
const GIT_BRANCH_LIST_FLAGS = new Set([
	"-a",
	"-l",
	"-r",
	"-v",
	"-vv",
	"--all",
	"--list",
	"--remotes",
	"--verbose",
	"--show-current",
]);
/** Wrappers whose runtime arguments or privilege boundary cannot be proved read-only from static words alone. */
const INPUT_OR_PRIVILEGE_WRAPPERS = new Set(["xargs", "sudo", "doas"]);

/** Whether `git config` with these words only reads: a get or list action, or one key name with no value. */
function gitConfigOnlyReads(words: ReadonlyArray<string>): boolean {
	const operands: string[] = [];
	let read = false;
	for (let index = 0; index < words.length; index += 1) {
		const word = words[index] ?? "";
		if (["-f", "--file", "--blob", "--type", "--default"].includes(word)) index += 1;
		else if (/^--(?:get(?:-all|-regexp|-urlmatch)?|list)$|^-l$/.test(word)) read = true;
		else if (word.startsWith("-")) {
			const modifier =
				/^--(?:global|system|local|worktree|show-origin|show-scope|null|name-only|bool|int|bool-or-int|path|expiry-date|includes|no-includes|all|regexp|fixed-value)$|^-z$/;
			if (!modifier.test(word) && !/^--(?:file|blob|type|default|value|url)=/.test(word)) return false;
		} else operands.push(word);
	}
	if (operands[0] === "get" || operands[0] === "list") return true;
	return read || operands.length === 1;
}

/**
 * Whether a git segment only reads: its subcommand, past the global options, is an inspection or the list form of
 * branch, tag, remote, stash or worktree. Every other subcommand, and a `-c` that can configure what runs, may change
 * state (Astra r2-4).
 */
function gitSegmentOnlyReads(words: ReadonlyArray<string>): boolean {
	let index = 1;
	while (index < words.length && words[index]?.startsWith("-")) {
		const option = words[index] ?? "";
		if (option.startsWith("-c") || option.startsWith("--config-env")) return false;
		index += ["-C", "--git-dir", "--work-tree", "--namespace"].includes(option) ? 2 : 1;
	}
	const sub = words[index] ?? "";
	const rest = words.slice(index + 1);
	if (rest.some((word) => word.startsWith("--output"))) return false;
	if (GIT_INSPECTIONS.has(sub)) return true;
	if (sub === "config") return gitConfigOnlyReads(rest);
	if (sub === "branch") return rest.every((word) => GIT_BRANCH_LIST_FLAGS.has(word));
	if (sub === "tag") return rest.length === 0 || rest[0] === "-l" || rest[0] === "--list";
	if (sub === "remote") {
		let i = 0;
		while (i < rest.length && (rest[i] === "-v" || rest[i] === "--verbose")) i += 1;
		return i === rest.length || rest[i] === "get-url" || rest[i] === "show";
	}
	if (sub === "stash") return rest[0] === "list" || rest[0] === "show";
	return sub === "worktree" && rest[0] === "list";
}

/**
 * Whether one simple command only reads, read from its words after the shell split them: leading assignments and
 * wrappers are looked through, a program named by path is judged by its name, and a read-list program is judged by
 * its options (Astra r2-4, SF-4).
 */
function segmentOnlyReads(input: ReadonlyArray<string>): boolean {
	const cd = input[0] === "cd" ? 1 : (input[0] === "builtin" || input[0] === "command") && input[1] === "cd" ? 2 : 0;
	if (cd > 0) {
		const operand = input[cd] ?? "-";
		return input.length === cd + 1 && !operand.startsWith("-") && !operand.includes("$");
	}
	let words = input;
	while (/^[A-Za-z_]\w*=/.test(words[0] ?? "")) words = words.slice(1);
	for (let depth = 0; depth < 8; depth += 1) {
		if (INPUT_OR_PRIVILEGE_WRAPPERS.has(commandName(words[0] ?? ""))) return false;
		const inner = wrappedCommand(words);
		if (inner === undefined) break;
		if (inner === null) return false;
		if (inner.length === 0) return words.length === 1 && commandName(words[0] ?? "") === "env";
		words = inner;
	}
	const program = commandName(words[0] ?? "");
	const args = words.slice(1);
	if (program === "git") return gitSegmentOnlyReads(["git", ...args]);
	return READ_ONLY_SHELL_PROGRAMS.has(program) && READ_PROGRAM_WRITES[program]?.(args) !== true;
}

/** A `$` expands in POSIX/bash only before a parameter name, positional or special parameter, `{`, `(` or `[`. */
const ACTIVE_PARAMETER_EXPANSION = /\$[A-Za-z_0-9@*#?$!{([-]/;

function hasActiveParameterExpansion(token: ShellToken): boolean {
	if (token.operator) return false;
	if (token.spans !== undefined)
		return token.spans.some((span) => span.kind !== "literal" && ACTIVE_PARAMETER_EXPANSION.test(span.text));
	return ACTIVE_PARAMETER_EXPANSION.test(token.value);
}

/**
 * Bash expands unquoted `{...}` only when a balanced pair carries an unquoted comma or `..` sequence, so Git
 * revision spellings such as `HEAD^{commit}` and `HEAD@{0}` stay plain words.
 */
function hasBraceExpansion(token: ShellToken): boolean {
	if (token.unquotedBrace !== true) return false;
	const text = token.braceSafeValue ?? token.value;
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] !== "{") continue;
		let depth = 1;
		for (let j = i + 1; j < text.length; j += 1) {
			if (text[j] === "{") depth += 1;
			else if (text[j] === "}") {
				depth -= 1;
				if (depth === 0) {
					if (/,|\.\./u.test(text.slice(i + 1, j))) return true;
					break;
				}
			}
		}
	}
	return false;
}

function hasInvalidSeparators(tokens: ReadonlyArray<ShellToken>): boolean {
	let depth = 0;
	let expect: "command" | "in-command" | "after-semi" | "after-close" = "command";
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token === undefined) continue;
		if (token.operator && token.value === "(") {
			const previous = tokens[i - 1];
			// Adjacent `((` opens arithmetic evaluation rather than a subshell group.
			if (previous?.operator && previous.value === "(" && previous.end === token.start) return true;
			if (expect !== "command" && expect !== "after-semi") return true;
			depth += 1;
			expect = "command";
			continue;
		}
		if (token.operator && token.value === ")") {
			if (depth === 0 || expect === "command") return true;
			depth -= 1;
			expect = "after-close";
			continue;
		}
		if (token.operator && COMMAND_SEPARATORS.has(token.value)) {
			if (expect !== "in-command" && expect !== "after-close") return true;
			expect = token.value === ";" ? "after-semi" : "command";
			continue;
		}
		if (expect === "after-close") return true;
		expect = "in-command";
	}
	return depth !== 0 || expect === "command";
}

/**
 * Whether a bash command can only read: every simple command in it reads, by the words the shell would pass it, so an
 * operator inside quotes splits nothing, and no redirection writes a file. A substitution, an unquoted brace
 * expansion, an active parameter expansion, a here-document or a line the scanner cannot bound may have changed what a
 * later identical read returns.
 */
export function shellCommandOnlyReads(command: unknown): boolean {
	if (typeof command !== "string" || command.trim().length === 0 || command.includes("\n") || command.includes("\r"))
		return false;
	const tokens = scanShellLike(command);
	if (
		tokens.some(
			(token) =>
				token.unterminated ||
				token.hiddenContent ||
				token.substitutions !== undefined ||
				hasBraceExpansion(token) ||
				hasActiveParameterExpansion(token) ||
				(token.operator && token.value === "&"),
		) ||
		hasInvalidSeparators(tokens)
	)
		return false;
	const segments = splitSegments(tokens);
	if (segments.length === 0) return false;
	return segments.every((segment) => {
		for (const [index, token] of segment.entries()) {
			if (!token.operator) continue;
			if (token.value.startsWith("<<")) return false;
			if (!SHELL_WRITE_REDIRECTIONS.has(token.value)) continue;
			const target = segment[index + 1];
			if (target === undefined || target.operator) return false;
			if (target.value !== "/dev/null" && !(token.value === ">&" && /^(?:\d+|-)$/.test(target.value))) return false;
		}
		return segmentOnlyReads(shellCommandWords(segment).map((token) => token.value));
	});
}

export function isReadOnlyCall(toolName: string, args: Readonly<Record<string, unknown>> | undefined): boolean {
	if (toolName === ToolNames.Git) return args !== undefined && gitCallIdentity(args) !== null;
	if (EXPLORATION_TOOL_NAMES.has(toolName)) return true;
	return toolName === ToolNames.Bash && shellCommandOnlyReads(args?.command);
}

function stringValue(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Resolve the effective agents for an ordinary dispatch using the same weak-
 * model task normalization and agent aliases as the live dispatch parser.
 * Share this mirror between middleware guards without importing the tool layer.
 */
function ordinaryDispatchAgents(args: Readonly<Record<string, unknown>> | undefined): ReadonlyArray<string> | null {
	if (
		!args ||
		args.list === true ||
		args.apply_winner !== undefined ||
		args.land !== undefined ||
		args.discard !== undefined ||
		(args.review !== undefined && args.review !== false) ||
		args.mode === "compete"
	) {
		return null;
	}

	let tasks: unknown = args.tasks;
	if (typeof tasks === "string") {
		const raw = tasks.trim();
		if (raw.startsWith("[") || raw.startsWith("{")) {
			try {
				tasks = JSON.parse(raw) as unknown;
			} catch {
				// Leave malformed JSON in its original shape, as the tool does.
			}
		}
	}
	if (asRecord(tasks) !== null || typeof tasks === "string") tasks = [tasks];
	if (tasks === undefined && typeof args.task === "string") tasks = [{ task: args.task }];
	if (!Array.isArray(tasks) || tasks.length === 0) return null;

	const sharedAgent = stringValue(args.agent) ?? stringValue(args.agent_id) ?? "coder";
	const agents: string[] = [];
	for (const task of tasks) {
		if (typeof task === "string") {
			if (stringValue(task) === null) return null;
			agents.push(sharedAgent);
			continue;
		}
		const record = asRecord(task);
		if (!record || stringValue(record.task) === null) return null;
		// Task-local agent/agent_id overrides the shared default. `agentId` is
		// intentionally ignored because the production parser does not accept it.
		agents.push(stringValue(record.agent) ?? stringValue(record.agent_id) ?? sharedAgent);
	}
	return agents;
}

export function dispatchTargetsScout(args: Readonly<Record<string, unknown>> | undefined): boolean {
	return ordinaryDispatchAgents(args)?.some((agent) => agent.toLowerCase() === "scout") === true;
}
