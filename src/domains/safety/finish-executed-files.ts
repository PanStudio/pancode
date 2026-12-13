// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { scanShellLike, shellCommandWords, splitSegments } from "../../core/shell-scan.js";
import { ToolNames } from "../../core/tool-names.js";
import { SHELL_ASSIGNMENT } from "./declared-checks.js";
import { asRecord, capabilityEntries, stringFromFirst, successfulToolResultId, turnIdOf } from "./finish-entries.js";
import { bashExecutionMutationPaths, mutatingToolCall } from "./finish-mutations.js";
import { runScriptCommand } from "./run-script-command.js";

/** A changed file a command ran after its last edit, and the command that ran it. */
interface ChangedFileRun {
	path: string;
	command: string;
}

/**
 * The changed files a successful command ran after their last edit: the
 * script of an interpreter (`python3 -B src/clean.py`, also under `uv run`), a
 * notebook a notebook executor ran (`jupyter nbconvert --execute lab.ipynb`, `papermill`), a
 * command word with a path (`./run.sh`), or the manifest a project runner
 * reads (`make`'s makefile, `npm run`'s `package.json`). A call that both edits and runs a file does not count, so
 * the run is known to postdate the edit.
 */
export function changedFilesRunAfterEdit(
	window: ReadonlyArray<unknown>,
	mutatedPaths: ReadonlyArray<string>,
	workspaceRoot: string | undefined,
): ChangedFileRun[] {
	const root = resolve(workspaceRoot ?? ".");
	const lastEdit = new Map<string, number>();
	const lastRun = new Map<string, { index: number; command: string }>();
	const edits = new Map<string, string[]>();
	const runs = new Map<string, { files: string[]; command: string }>();
	const markEdit = (paths: ReadonlyArray<string>, index: number) => {
		for (const path of paths) lastEdit.set(resolve(root, path), index);
	};
	const markRun = (paths: ReadonlyArray<string>, index: number, command: string) => {
		for (const path of paths) lastRun.set(resolve(root, path), { index, command });
	};
	for (const [index, entry] of capabilityEntries(window).entries()) {
		const bashMutation = bashExecutionMutationPaths(entry);
		if (bashMutation !== null) {
			const record = asRecord(entry);
			const command = String(record?.command);
			markEdit(bashMutation.paths, index);
			markRun(executedFiles(command, record?.cwd, root), index, command);
			continue;
		}
		const call = mutatingToolCall(entry);
		if (call !== null) edits.set(call.toolCallId, call.paths);
		const record = asRecord(entry);
		const payload = record?.kind === "message" && record.role === "tool_call" ? asRecord(record.payload) : null;
		const tool = payload === null ? null : stringFromFirst(payload, ["name", "toolName", "tool"]);
		if (payload !== null && (tool === ToolNames.Bash || tool === ToolNames.RunScript)) {
			const args = asRecord(payload.args ?? payload.arguments ?? payload.input);
			const toolCallId = stringFromFirst(payload, ["toolCallId", "tool_call_id", "id"]) ?? turnIdOf(entry);
			if (toolCallId !== null) {
				if (tool === ToolNames.Bash && typeof args?.command === "string") {
					runs.set(toolCallId, { files: executedFiles(args.command, args.cwd, root), command: args.command });
				} else if (tool === ToolNames.RunScript && typeof args?.script === "string" && args.script.trim().length > 0) {
					const directory = resolve(root, typeof args.cwd === "string" ? args.cwd : ".");
					runs.set(toolCallId, {
						files: [resolve(directory, args.script.trim())],
						command: runScriptCommand(args) ?? args.script.trim(),
					});
				}
			}
			continue;
		}
		const resultId = successfulToolResultId(entry);
		if (resultId === null) continue;
		markEdit(edits.get(resultId) ?? [], index);
		const run = runs.get(resultId);
		if (run !== undefined) markRun(run.files, index, run.command);
	}
	return mutatedPaths.flatMap((path) => {
		const run = lastRun.get(resolve(root, path));
		return run !== undefined && run.index > (lastEdit.get(resolve(root, path)) ?? Number.POSITIVE_INFINITY)
			? [{ path, command: run.command }]
			: [];
	});
}

const SCRIPT_INTERPRETERS =
	/^(?:python[0-9.]*|pypy[0-9.]*|node|bash|sh|zsh|dash|ruby|perl|php|Rscript|deno|bun|tsx|ts-node|lua|julia)$/u;

/** Interpreter options that run inline code or a module rather than a script file. */
const INLINE_CODE_FLAGS = new Set(["-c", "-e", "-m", "-p", "--eval", "--print"]);

const RUN_PREFIX_WORDS = new Set(["command", "env", "exec", "nice", "nohup", "time"]);

/** Environment runners whose `run` executes the command after it: `uv run src/clean.py`, `poetry run python x.py`. */
const ENV_RUNNERS = new Set(["uv", "poetry", "pipenv", "pdm"]);

/** Runner options that take the next word as their value. */
const RUNNER_VALUE_OPTIONS = new Set([
	"--with",
	"-w",
	"--with-requirements",
	"--with-editable",
	"--python",
	"-p",
	"--project",
	"--directory",
	"--package",
	"--env-file",
	"--extra",
	"--group",
	"--only-group",
	"--index",
	"--from",
]);

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn"]);

/** Package-manager subcommands that run a script `package.json` declares. */
const PACKAGE_SCRIPT_COMMANDS = new Set(["run", "run-script", "test", "t", "start"]);

const PACKAGE_DIRECTORY_OPTIONS = new Set(["--prefix", "-C", "--dir", "--cwd"]);

const MAKEFILE_NAMES = ["GNUmakefile", "makefile", "Makefile"];

/** nbconvert options that take the next word as their value, so that word is not a notebook it runs. */
const NBCONVERT_VALUE_OPTIONS = new Set([
	"--to",
	"--output",
	"--output-dir",
	"--template",
	"--ExecutePreprocessor.timeout",
]);

/**
 * The notebooks a notebook executor runs, or null when `words[from]` starts none: `jupyter nbconvert --execute`
 * (or `jupyter-nbconvert`, `python -m nbconvert`) runs every notebook it names, `jupyter execute` runs its
 * notebooks, `papermill` runs its input notebook. An nbconvert without `--execute` only converts and runs nothing.
 */
function notebooksRun(words: ReadonlyArray<string>, from: number): string[] | null {
	const program = words[from];
	const notebooks = (start: number, values: ReadonlySet<string>) => {
		const found: string[] = [];
		for (let index = start; index < words.length; index += 1) {
			const word = words[index] as string;
			if (values.has(word)) index += 1;
			else if (!word.startsWith("-") && word.toLowerCase().endsWith(".ipynb")) found.push(word);
		}
		return found;
	};
	const nbconvert = (start: number) =>
		words.slice(start).includes("--execute") ? notebooks(start, NBCONVERT_VALUE_OPTIONS) : [];
	if (program === "jupyter-nbconvert" || program === "nbconvert") return nbconvert(from + 1);
	if (program === "jupyter" && words[from + 1] === "nbconvert") return nbconvert(from + 2);
	if (program === "jupyter" && words[from + 1] === "execute") return notebooks(from + 2, new Set());
	if (program === "papermill") return notebooks(from + 1, new Set()).slice(0, 1);
	return null;
}

/** The makefiles a `make` invocation reads: `-f` names them, otherwise the default names in its `-C` directory. */
function makefilesRead(words: ReadonlyArray<string>, from: number, directory: string): string[] {
	let dir = directory;
	const named: string[] = [];
	for (let index = from; index < words.length; index += 1) {
		const word = words[index] as string;
		const value = (long: string, short: string): string | undefined => {
			if (word === short || word === long) {
				index += 1;
				return words[index];
			}
			if (word.startsWith(`${long}=`)) return word.slice(long.length + 1);
			if (word.startsWith(short) && word.length > short.length) return word.slice(short.length);
			return undefined;
		};
		const cd = value("--directory", "-C");
		if (cd !== undefined) {
			dir = resolve(dir, cd);
			continue;
		}
		const file = value("--file", "-f") ?? (word.startsWith("--makefile=") ? word.slice(11) : undefined);
		if (file !== undefined) named.push(file);
	}
	return (named.length > 0 ? named : MAKEFILE_NAMES).map((name) => resolve(dir, name));
}

/** The `package.json` a package manager reads to run one of its scripts, or null when the command runs none. */
function packageScriptManifest(words: ReadonlyArray<string>, from: number, directory: string): string | null {
	let dir = directory;
	for (let index = from; index < words.length; index += 1) {
		const word = words[index] as string;
		if (PACKAGE_DIRECTORY_OPTIONS.has(word)) {
			const value = words[index + 1];
			if (value !== undefined) dir = resolve(dir, value);
			index += 1;
			continue;
		}
		if (word.startsWith("-")) continue;
		return PACKAGE_SCRIPT_COMMANDS.has(word) ? resolve(dir, "package.json") : null;
	}
	return null;
}

/** The files a shell command executes by name, resolved against its cwd and any literal `cd` before them. */
export function executedFiles(command: string, cwd: unknown, root: string): string[] {
	let directory = resolve(root, typeof cwd === "string" ? cwd : ".");
	const files: string[] = [];
	for (const segment of splitSegments(scanShellLike(command, true))) {
		const words = shellCommandWords(segment)
			.filter((token) => !token.substitutions?.length && !token.homeRelative && !/[$`]/u.test(token.value))
			.map((token) => token.value);
		let at = 0;
		while (at < words.length) {
			const word = words[at] as string;
			if (SHELL_ASSIGNMENT.test(word) || RUN_PREFIX_WORDS.has(word)) at += 1;
			else if (word === "timeout") at += 2;
			else break;
		}
		let head = words[at];
		if (head === undefined) continue;
		if (head === "cd") {
			if (words[at + 1] !== undefined) directory = resolve(directory, words[at + 1] as string);
			continue;
		}
		const program = head.slice(head.lastIndexOf("/") + 1);
		if (program === "make" || program === "gmake") {
			files.push(...makefilesRead(words, at + 1, directory));
			continue;
		}
		if (PACKAGE_MANAGERS.has(program)) {
			const manifest = packageScriptManifest(words, at + 1, directory);
			if (manifest !== null) files.push(manifest);
			continue;
		}
		let underRunner = false;
		if (ENV_RUNNERS.has(program) && words[at + 1] === "run") {
			at += 2;
			while (at < words.length && (words[at] as string).startsWith("-")) {
				const option = words[at] as string;
				at += RUNNER_VALUE_OPTIONS.has(option) ? 2 : 1;
			}
			head = words[at];
			if (head === undefined) continue;
			underRunner = true;
		}
		const notebooks = notebooksRun(
			words.map((word, index) => (index === at ? word.slice(word.lastIndexOf("/") + 1) : word)),
			at,
		);
		if (notebooks !== null) {
			files.push(...notebooks.map((notebook) => resolve(directory, notebook)));
			continue;
		}
		let script: string | undefined;
		if (SCRIPT_INTERPRETERS.test(head.slice(head.lastIndexOf("/") + 1))) {
			for (let index = at + 1; index < words.length; index += 1) {
				const word = words[index] as string;
				if (word === "-m") {
					const module = notebooksRun(words, index + 1);
					if (module !== null) files.push(...module.map((notebook) => resolve(directory, notebook)));
					break;
				}
				if (INLINE_CODE_FLAGS.has(word)) break;
				if (word.startsWith("-") || (index === at + 1 && word === "run")) continue;
				script = word;
				break;
			}
		} else if (head.includes("/") || (underRunner && /\.[A-Za-z]+$/u.test(head))) script = head;
		if (script !== undefined) files.push(resolve(directory, script));
	}
	return files;
}
