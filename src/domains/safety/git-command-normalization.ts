// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { GIT_GLOBAL_VALUE_OPTIONS } from "../../core/internal-git.js";
import { scanShellLike } from "./shell-scan.js";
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

/** Index of the command word once shell wrappers and assignments are stripped. */
function commandWordIndex(words: ReadonlyArray<string>): number {
	let index = 0;
	while (index < words.length) {
		const word = words[index] ?? "";
		if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word)) {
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
	"restore",
	"branch",
	"stash",
	"reflog",
	"gc",
	"filter-branch",
]);

const MAX_NESTED_GIT_SHELL_DEPTH = 3;
const MAX_GIT_CONFIG_ENV_COUNT = 1024;
const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su;

interface SegmentCommandContext {
	start: number;
	env: Map<string, string>;
	unset: Set<string>;
	cleared: boolean;
}

/** Locate the command word while collecting inline and `env`-wrapper variable assignments. */
function segmentCommandContext(
	words: ReadonlyArray<string>,
	inheritedEnv: ReadonlyMap<string, string>,
): SegmentCommandContext {
	const env = new Map<string, string>(inheritedEnv);
	const unset = new Set<string>();
	let cleared = false;
	let index = 0;
	while (index < words.length) {
		const word = words[index] ?? "";
		const assign = ENV_ASSIGNMENT.exec(word);
		if (assign?.[1] !== undefined) {
			env.set(assign[1], assign[2] ?? "");
			unset.delete(assign[1]);
			index++;
			continue;
		}
		const wrapper = word.split("/").pop() ?? "";
		const valueOptions = Object.hasOwn(WRAPPER_VALUE_OPTIONS, wrapper) ? WRAPPER_VALUE_OPTIONS[wrapper] : undefined;
		if (valueOptions === undefined) return { start: index, env, unset, cleared };
		index++;
		while (index < words.length) {
			const option = words[index] ?? "";
			if (option === "--") {
				index++;
				break;
			}
			if (wrapper === "env") {
				const envAssign = ENV_ASSIGNMENT.exec(option);
				if (envAssign?.[1] !== undefined) {
					env.set(envAssign[1], envAssign[2] ?? "");
					unset.delete(envAssign[1]);
					index++;
					continue;
				}
				if (option === "-" || option === "-i" || option === "--ignore-environment") {
					env.clear();
					unset.clear();
					cleared = true;
					index++;
					continue;
				}
				if (option === "-u" || option === "--unset") {
					const name = words[index + 1];
					if (name !== undefined) {
						env.delete(name);
						unset.add(name);
					}
					index += 2;
					continue;
				}
				if (option.startsWith("--unset=")) {
					const name = option.slice("--unset=".length);
					env.delete(name);
					unset.add(name);
					index++;
					continue;
				}
			}
			if (!option.startsWith("-")) break;
			index += valueOptions.includes(option) ? 2 : 1;
		}
		// timeout names its duration, taskset its CPU mask and chrt its priority before the command.
		if (wrapper === "timeout" || wrapper === "taskset" || wrapper === "chrt") index++;
	}
	return { start: index, env, unset, cleared };
}

function lookupEnvValue(ctx: SegmentCommandContext, name: string): string | undefined {
	if (ctx.env.has(name)) return ctx.env.get(name);
	if (ctx.cleared || ctx.unset.has(name)) return undefined;
	return process.env[name];
}

function recordScriptEnvAssignments(words: ReadonlyArray<string>, scriptEnv: Map<string, string>): void {
	if (words.length === 0) return;
	if (words[0] === "export") {
		for (const word of words.slice(1)) {
			if (word === "-p" || word === "-n" || word === "--") continue;
			const assign = ENV_ASSIGNMENT.exec(word);
			if (assign?.[1] !== undefined) scriptEnv.set(assign[1], assign[2] ?? "");
		}
		return;
	}
	if (words.every((word) => ENV_ASSIGNMENT.test(word))) {
		for (const word of words) {
			const assign = ENV_ASSIGNMENT.exec(word);
			if (assign?.[1] !== undefined) scriptEnv.set(assign[1], assign[2] ?? "");
		}
	}
}

function recordGitConfigAlias(spec: string, aliases: Map<string, string>): void {
	const eq = spec.indexOf("=");
	if (eq <= 0) return;
	const key = spec.slice(0, eq).trim();
	if (!/^alias\./iu.test(key)) return;
	const name = key.slice("alias.".length).trim().toLowerCase();
	if (name.length === 0) return;
	aliases.set(name, spec.slice(eq + 1));
}

function loadGitEnvConfigAliases(
	ctx: SegmentCommandContext,
	aliases: Map<string, string>,
	opaqueAliases: Set<string>,
): void {
	const rawCount = lookupEnvValue(ctx, "GIT_CONFIG_COUNT");
	if (rawCount === undefined) return;
	const count = Number(rawCount.trim());
	if (!Number.isInteger(count) || count <= 0) return;
	const limit = Math.min(count, MAX_GIT_CONFIG_ENV_COUNT);
	for (let i = 0; i < limit; i += 1) {
		const key = lookupEnvValue(ctx, `GIT_CONFIG_KEY_${i}`);
		if (key === undefined || !/^alias\./iu.test(key.trim())) continue;
		const aliasName = key.trim().slice("alias.".length).trim().toLowerCase();
		if (aliasName.length === 0) continue;
		const value = lookupEnvValue(ctx, `GIT_CONFIG_VALUE_${i}`);
		if (value === undefined) {
			opaqueAliases.add(aliasName);
		} else {
			opaqueAliases.delete(aliasName);
			aliases.set(aliasName, value);
		}
	}
}

function recordGitConfigEnvAlias(
	spec: string,
	ctx: SegmentCommandContext,
	aliases: Map<string, string>,
	opaqueAliases: Set<string>,
): void {
	const eq = spec.indexOf("=");
	if (eq <= 0) return;
	const key = spec.slice(0, eq).trim();
	if (!/^alias\./iu.test(key)) return;
	const aliasName = key.slice("alias.".length).trim().toLowerCase();
	const envName = spec.slice(eq + 1).trim();
	if (aliasName.length === 0 || envName.length === 0) return;
	const value = lookupEnvValue(ctx, envName);
	if (value === undefined) {
		aliases.delete(aliasName);
		opaqueAliases.add(aliasName);
		return;
	}
	opaqueAliases.delete(aliasName);
	aliases.set(aliasName, value);
}

interface ParsedGitSegment {
	subcommandIndex: number;
	subcommand: string;
	aliasTarget: string | undefined;
	opaqueAlias: boolean;
}

function parseGitSegment(words: ReadonlyArray<string>, ctx: SegmentCommandContext): ParsedGitSegment | null {
	if (!isGitExecutable(words[ctx.start] ?? "")) return null;
	const aliases = new Map<string, string>();
	const opaqueAliases = new Set<string>();
	loadGitEnvConfigAliases(ctx, aliases, opaqueAliases);
	let index = ctx.start + 1;
	while (index < words.length) {
		const word = words[index] ?? "";
		if (word === "-c") {
			const spec = words[index + 1];
			if (spec !== undefined) {
				recordGitConfigAlias(spec, aliases);
				const eq = spec.indexOf("=");
				if (eq > 0 && /^alias\./iu.test(spec.slice(0, eq).trim())) {
					opaqueAliases.delete(spec.slice(0, eq).trim().slice("alias.".length).trim().toLowerCase());
				}
			}
			index += 2;
			continue;
		}
		if (word.startsWith("-c") && word.length > 2) {
			const spec = word.slice(2);
			recordGitConfigAlias(spec, aliases);
			const eq = spec.indexOf("=");
			if (eq > 0 && /^alias\./iu.test(spec.slice(0, eq).trim())) {
				opaqueAliases.delete(spec.slice(0, eq).trim().slice("alias.".length).trim().toLowerCase());
			}
			index++;
			continue;
		}
		if (word === "--config-env") {
			const spec = words[index + 1];
			if (spec !== undefined) recordGitConfigEnvAlias(spec, ctx, aliases, opaqueAliases);
			index += 2;
			continue;
		}
		if (word.startsWith("--config-env=")) {
			recordGitConfigEnvAlias(word.slice("--config-env=".length), ctx, aliases, opaqueAliases);
			index++;
			continue;
		}
		if (GIT_GLOBAL_VALUE_OPTIONS.has(word)) {
			index += 2;
			continue;
		}
		// Every other word Git reads as a global option is one word: `-C.`,
		// `-ck=v`, `--git-dir=.git`, `--no-pager` and options this list has
		// never heard of. Skipping an unknown one can only expose a subcommand.
		if (word.startsWith("-") && word !== "-" && word !== "--") {
			index++;
			continue;
		}
		break;
	}
	const subcommand = words[index] ?? "";
	const key = subcommand.toLowerCase();
	return {
		subcommandIndex: index,
		subcommand,
		aliasTarget: aliases.get(key),
		opaqueAlias: opaqueAliases.has(key),
	};
}

/** True when a command invokes a git alias sourced from an unknown `--config-env` or `GIT_CONFIG_VALUE_n` variable. */
export function hasOpaqueGitConfigAlias(
	command: string,
	depth = 0,
	inheritedEnv: ReadonlyMap<string, string> = new Map(),
): boolean {
	const scriptEnv = new Map<string, string>(inheritedEnv);
	let words: string[] = [];
	const check = (): boolean => {
		recordScriptEnvAssignments(words, scriptEnv);
		const ctx = segmentCommandContext(words, scriptEnv);
		const commandWords = words.slice(ctx.start);
		if (depth < MAX_NESTED_GIT_SHELL_DEPTH) {
			const nested = segmentShellScript(commandWords);
			if (typeof nested === "string" && nested.trim().length > 0) {
				if (hasOpaqueGitConfigAlias(nested, depth + 1, ctx.env)) return true;
			}
		}
		const git = parseGitSegment(words, ctx);
		if (git !== null) {
			if (git.opaqueAlias) return true;
			if (git.aliasTarget?.trim().startsWith("!") && depth < MAX_NESTED_GIT_SHELL_DEPTH) {
				const restArgs = words.slice(git.subcommandIndex + 1).join(" ");
				const body =
					restArgs.length > 0 ? `${git.aliasTarget.trim().slice(1)} ${restArgs}` : git.aliasTarget.trim().slice(1);
				if (hasOpaqueGitConfigAlias(body, depth + 1, ctx.env)) return true;
			}
		}
		words = [];
		return false;
	};
	for (const token of scanShellLike(command.replace(/\\\r?\n/gu, ""))) {
		if (token.operator) {
			if (check()) return true;
		} else words.push(token.value);
	}
	return check();
}

/** True when nested `sh/bash -c` scripts or `!shell` git aliases exceed `MAX_NESTED_GIT_SHELL_DEPTH` (fail closed). */
export function exceedsGitShellNestingDepth(
	command: string,
	depth = 0,
	inheritedEnv: ReadonlyMap<string, string> = new Map(),
): boolean {
	const scriptEnv = new Map<string, string>(inheritedEnv);
	let words: string[] = [];
	const check = (): boolean => {
		recordScriptEnvAssignments(words, scriptEnv);
		const ctx = segmentCommandContext(words, scriptEnv);
		const commandWords = words.slice(ctx.start);
		const nested = segmentShellScript(commandWords);
		if (typeof nested === "string" && nested.trim().length > 0) {
			if (depth >= MAX_NESTED_GIT_SHELL_DEPTH) return true;
			if (exceedsGitShellNestingDepth(nested, depth + 1, ctx.env)) return true;
		}
		const git = parseGitSegment(words, ctx);
		if (git?.aliasTarget?.trim().startsWith("!")) {
			if (depth >= MAX_NESTED_GIT_SHELL_DEPTH) return true;
			const restArgs = words.slice(git.subcommandIndex + 1).join(" ");
			const body =
				restArgs.length > 0 ? `${git.aliasTarget.trim().slice(1)} ${restArgs}` : git.aliasTarget.trim().slice(1);
			if (exceedsGitShellNestingDepth(body, depth + 1, ctx.env)) return true;
		}
		words = [];
		return false;
	};
	for (const token of scanShellLike(command.replace(/\\\r?\n/gu, ""))) {
		if (token.operator) {
			if (check()) return true;
		} else words.push(token.value);
	}
	return check();
}

/** Canonical Git scans cover alternate spellings, `-c`/`--config-env`/`GIT_CONFIG_*` aliases, and nested `sh/bash -c` scripts. */
export function normalizedGitCommands(
	command: string,
	depth = 0,
	inheritedEnv: ReadonlyMap<string, string> = new Map(),
): string[] {
	const candidates: string[] = [];
	const scriptEnv = new Map<string, string>(inheritedEnv);
	let words: string[] = [];
	const flush = (): void => {
		recordScriptEnvAssignments(words, scriptEnv);
		const ctx = segmentCommandContext(words, scriptEnv);
		const commandWords = words.slice(ctx.start);
		if (depth < MAX_NESTED_GIT_SHELL_DEPTH) {
			const nested = segmentShellScript(commandWords);
			if (typeof nested === "string" && nested.trim().length > 0) {
				candidates.push(...normalizedGitCommands(nested, depth + 1, ctx.env));
			}
		}
		const git = parseGitSegment(words, ctx);
		if (git !== null) {
			let resolvedWords = words.slice(git.subcommandIndex);
			if (git.aliasTarget !== undefined) {
				const trimmed = git.aliasTarget.trim();
				if (trimmed.startsWith("!")) {
					if (depth < MAX_NESTED_GIT_SHELL_DEPTH) {
						const restArgs = words.slice(git.subcommandIndex + 1).join(" ");
						const body = restArgs.length > 0 ? `${trimmed.slice(1)} ${restArgs}` : trimmed.slice(1);
						candidates.push(...normalizedGitCommands(body, depth + 1, ctx.env));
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
		words = [];
	};
	for (const token of scanShellLike(command.replace(/\\\r?\n/gu, ""))) {
		if (token.operator) flush();
		else words.push(token.value);
	}
	flush();
	return candidates;
}

/** Git parses combined flags and unique long-option prefixes before acting. */
function normalizeGitFlags(words: string[]): string[] {
	const subcommand = words[0] ?? "";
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
