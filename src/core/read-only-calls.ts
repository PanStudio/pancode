// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { awkOnlyPrints, commandName, sedOnlyPrints, wrappedCommand } from "./command-words.js";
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
export const READ_ONLY_SHELL_COMMAND_PATTERN = /^\s*(?:awk|cat|fd|find|git|grep|head|jq|ls|rg|sed|tail|tree|wc)\b/;

const READ_ONLY_SHELL_PROGRAMS = new Set([
	"awk",
	"cat",
	"fd",
	"find",
	"grep",
	"head",
	"jq",
	"ls",
	"rg",
	"sed",
	"tail",
	"tree",
	"wc",
]);
const GIT_TOOL_INSPECT_OPS = new Set(["status", "diff", "log", "show"]);
const GIT_CLI_INSPECTIONS = new Set([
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
const GIT_BRANCH_LIST_FLAGS = new Set(["-a", "-r", "-v", "-vv", "--all", "--remotes", "--verbose", "--show-current"]);
const READ_PROGRAM_WRITES: Readonly<Record<string, (args: ReadonlyArray<string>) => boolean>> = {
	find: (args) => args.some((word) => /^-(?:delete|exec(?:dir)?|ok(?:dir)?|fprint\w*|fls)$/.test(word)),
	fd: (args) => args.some((word) => /^(?:-[A-Za-z]*[xX]|--exec(?:-batch)?)(?:=|$)/.test(word)),
	rg: (args) => args.some((word) => /^--(?:pre|hostname-bin)/.test(word)),
	tree: (args) => args.some((word) => word.startsWith("-o")),
	sed: (args) => !sedOnlyPrints(args),
	awk: (args) => !awkOnlyPrints(args),
};

interface ShellToken {
	readonly value: string;
	readonly kind: "word" | "sep" | "read-redir" | "write-redir" | "dup-write-redir";
}

function tokenizeReadOnlyShell(command: string): ShellToken[] | null {
	if (command.trim().length === 0 || command.includes("\n") || command.includes("\r")) return null;
	const tokens: ShellToken[] = [];
	let word = "";
	let started = false;
	let quoted = false;
	let quote: "single" | "double" | null = null;
	const flushWord = (): void => {
		if (!started) return;
		tokens.push({ value: word, kind: "word" });
		word = "";
		started = false;
		quoted = false;
	};
	const consumeFdPrefix = (): void => {
		if (started && !quoted && /^\d+$/u.test(word)) {
			word = "";
			started = false;
		} else {
			flushWord();
		}
	};
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i] ?? "";
		if (quote === "single") {
			if (ch === "'") quote = null;
			else word += ch;
			started = true;
			continue;
		}
		if (quote === "double") {
			if (ch === '"') {
				quote = null;
				continue;
			}
			if (ch === "\\") {
				const next = command[i + 1];
				if (next === undefined) return null;
				word += next;
				i += 1;
			} else if (ch === "$" || ch === "`") {
				return null;
			} else {
				word += ch;
			}
			started = true;
			continue;
		}
		if (/\s/u.test(ch)) {
			flushWord();
			continue;
		}
		if (ch === "'") {
			quote = "single";
			started = true;
			quoted = true;
			continue;
		}
		if (ch === '"') {
			quote = "double";
			started = true;
			quoted = true;
			continue;
		}
		if (ch === "\\") {
			const next = command[i + 1];
			if (next === undefined) return null;
			word += next;
			started = true;
			quoted = true;
			i += 1;
			continue;
		}
		if (ch === "#" && !started) return null;
		if ("$`(){}".includes(ch)) return null;
		const next = command[i + 1] ?? "";
		if (ch === "|") {
			flushWord();
			if (next === "|") i += 1;
			tokens.push({ value: next === "|" ? "||" : "|", kind: "sep" });
			continue;
		}
		if (ch === ";") {
			flushWord();
			if (next === ";") return null;
			tokens.push({ value: ";", kind: "sep" });
			continue;
		}
		if (ch === "&") {
			if (next === "&") {
				flushWord();
				i += 1;
				tokens.push({ value: "&&", kind: "sep" });
				continue;
			}
			if (next === ">") {
				flushWord();
				i += command[i + 2] === ">" ? 2 : 1;
				tokens.push({ value: "&>", kind: "write-redir" });
				continue;
			}
			return null;
		}
		if (ch === "<") {
			if (next === "<") return null;
			consumeFdPrefix();
			if (next === ">") {
				i += 1;
				tokens.push({ value: "<>", kind: "write-redir" });
			} else if (next === "&") {
				i += 1;
				tokens.push({ value: "<&", kind: "read-redir" });
			} else {
				tokens.push({ value: "<", kind: "read-redir" });
			}
			continue;
		}
		if (ch === ">") {
			consumeFdPrefix();
			if (next === "&") {
				i += 1;
				tokens.push({ value: ">&", kind: "dup-write-redir" });
			} else if (next === ">" || next === "|") {
				i += 1;
				tokens.push({ value: `>${next}`, kind: "write-redir" });
			} else {
				tokens.push({ value: ">", kind: "write-redir" });
			}
			continue;
		}
		word += ch;
		started = true;
	}
	if (quote !== null) return null;
	flushWord();
	return tokens;
}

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
	if (GIT_CLI_INSPECTIONS.has(sub)) return true;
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

const INPUT_OR_PRIVILEGE_WRAPPERS = new Set(["xargs", "sudo", "doas"]);

function segmentOnlyReads(input: ReadonlyArray<string>): boolean {
	if (input.length === 0) return false;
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
		if (inner.length === 0) return false;
		words = inner;
	}
	const program = commandName(words[0] ?? "");
	const args = words.slice(1);
	if (program === "git") return gitSegmentOnlyReads(["git", ...args]);
	return READ_ONLY_SHELL_PROGRAMS.has(program) && READ_PROGRAM_WRITES[program]?.(args) !== true;
}

function bashCommandOnlyReads(command: unknown): boolean {
	if (typeof command !== "string") return false;
	const tokens = tokenizeReadOnlyShell(command);
	if (tokens === null || tokens.length === 0) return false;
	let words: string[] = [];
	let segmentCount = 0;
	let lastSep: string | null = null;
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token === undefined) continue;
		if (token.kind === "sep") {
			if (!segmentOnlyReads(words)) return false;
			segmentCount += 1;
			lastSep = token.value;
			words = [];
			continue;
		}
		if (token.kind === "word") {
			words.push(token.value);
			continue;
		}
		const target = tokens[i + 1];
		if (target === undefined || target.kind !== "word") return false;
		if (token.kind === "write-redir" && target.value !== "/dev/null") return false;
		if (token.kind === "dup-write-redir" && target.value !== "/dev/null" && !/^(?:\d+|-)$/u.test(target.value))
			return false;
		i += 1;
	}
	if (words.length === 0) return segmentCount > 0 && lastSep === ";";
	return segmentOnlyReads(words);
}

function gitToolCallOnlyReads(args: Readonly<Record<string, unknown>> | undefined): boolean {
	if (args === undefined) return false;
	const ops = (["op", "mode", "action"] as const)
		.map((key) => args[key])
		.filter((value): value is string => typeof value === "string");
	if (ops.length > 0) return ops.every((op) => op === ops[0] && GIT_TOOL_INSPECT_OPS.has(op));
	if (Array.isArray(args.args) && args.args.every((item) => typeof item === "string")) {
		const first = args.args[0];
		return typeof first === "string" && GIT_TOOL_INSPECT_OPS.has(first);
	}
	return false;
}

export function isReadOnlyCall(toolName: string, args: Readonly<Record<string, unknown>> | undefined): boolean {
	if (toolName === ToolNames.Git) return gitToolCallOnlyReads(args);
	if (EXPLORATION_TOOL_NAMES.has(toolName)) return true;
	return toolName === ToolNames.Bash && bashCommandOnlyReads(args?.command);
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
