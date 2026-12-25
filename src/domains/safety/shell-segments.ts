// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { basenameToken, commandTokenIndex } from "../../core/command-token.js";
import { RAW_SEPARATORS } from "../../core/path-canonical.js";
import type { ShellToken } from "../../core/shell-scan.js";
import {
	BARE_WRAPPER_SHELLS,
	SHELL_REDIRECTIONS,
	scanShellLike,
	shellCommandArguments,
	shellCommandWords,
	splitSegments,
} from "../../core/shell-scan.js";
import { readCommand } from "./command-reading.js";

/** Shells whose `-c` argument is a script this scanner has to read as a command line. */
const INNER_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);

function shellName(token: string | undefined): string {
	return basenameToken(token).replace(/\.exe$/iu, "");
}

/** Depth cap for `sh -c 'sh -c "..."'`; three levels is far past anything real. */
export const INNER_SHELL_MAX_DEPTH = 3;

/**
 * The script a segment hands a shell through `-c`, or null when the segment is
 * not that shape. The tokenizer keeps a quoted script as one token, so without
 * this every scanner here is blind one `sh -c` deep: `sh -c 'echo x >
 * /etc/foo'` exposed no redirect target at all, which is how a recorded drive
 * got a write past the gate that refused the same redirect written plainly
 * (REPORT-dispatch-drive-1.md S1). Flag clusters (`-lc`, `-ec`) count, since
 * the shell reads them the same way.
 */
export function segmentShellScript(segment: ReadonlyArray<string>): string | null | undefined {
	const invocation = segmentShellInvocation(segment);
	if (invocation.kind === "none") return null;
	return invocation.kind === "inline" ? invocation.script : undefined;
}

/** The commands of cmd and PowerShell that change a file, by the name the scanners know them under. */
const WINDOWS_WRITERS = new Map(
	Object.entries({
		"rm -r": "del erase rd rmdir ri remove-item",
		mv: "move ren mi move-item rni rename-item",
		cp: "copy xcopy cpi copy-item",
		tee: "sc set-content ac add-content clc clear-content out-file ni new-item",
	}).flatMap(([known, names]) => names.split(" ").map((name) => [name, known] as const)),
);

/** What `powershell` is told to run: after `-Command`, decoded after `-EncodedCommand`, or from its first word that is no option. */
function powershellScriptWords(words: ReadonlyArray<string>): string[] | null {
	for (let index = 0; index < words.length; index += 1) {
		const word = words[index] ?? "";
		if (/^[-/]{1,2}c(?:o(?:m[a-z]*)?)?$/iu.test(word)) return words.slice(index + 1);
		if (/^[-/]{1,2}e(?:c|n[a-z]*)?$/iu.test(word))
			return [Buffer.from(words[index + 1] ?? "", "base64").toString("utf16le")];
		if (/^[-/]{1,2}f/iu.test(word)) return null;
		if (!/^[-/]/u.test(word)) return words.slice(index);
		if (/^[-/]{1,2}(?:ex|ep|v|w|in|if|o|ps|config|custom|settings)/iu.test(word)) index += 1;
	}
	return null;
}

/**
 * The script a segment hands `cmd /c` or PowerShell, written the way the scanners read a shell script: `/` between
 * folders, the variables that name a folder filled in from the environment the command inherits, and the commands that
 * change a file under their POSIX names. It shows what such a command touches and never makes one safe: no recognizer
 * reads it. Null for anything else.
 */
export function windowsShellScript(segment: ReadonlyArray<string>): string | null {
	if (process.platform !== "win32") return null;
	const commandIndex = commandTokenIndex(segment);
	if (commandIndex === null) return null;
	const shell = shellName(segment[commandIndex]).toLowerCase();
	const words = segment.slice(commandIndex + 1);
	let given: string[] | null = null;
	if (shell === "cmd") {
		const start = words.findIndex((word) => /^\/{1,2}[ckr]/iu.test(word));
		if (start !== -1) given = [(words[start] ?? "").replace(/^\/{1,2}[ckr]/iu, ""), ...words.slice(start + 1)];
	} else if (shell === "powershell" || shell === "pwsh") given = powershellScriptWords(words);
	if (given === null) return null;
	const script = given
		.filter((word) => word !== "")
		.map((word, _index, all) => (all.length > 1 && /\s/u.test(word) ? `"${word}"` : word))
		.join(" ")
		// Out go the marks that take the next character as it is; a list of files and `-Path:x` come apart into words.
		.replace(shell === "cmd" ? /\^/gu : /'[^']*'|"[^"]*"|`|,|(?<=\s-\w+):/gu, (mark) =>
			mark === "," || mark === ":" ? " " : mark.replace(/^\^$|`/gu, ""),
		);
	const variable =
		shell === "cmd" ? /%(?<name>[^%\s]+)%/gu : /\$(?:\{?env:(?<name>\w+)\}?|(?<own>HOME|PWD)\b(?:\.Path)?)/giu;
	let read = "";
	let from = 0;
	for (const match of script.matchAll(variable)) {
		const name = (match.groups?.name ?? match.groups?.own ?? "").toUpperCase();
		const value = name === "CD" || name === "PWD" ? "." : process.env[name === "HOME" ? "USERPROFILE" : name];
		if (value === undefined) continue;
		read += script.slice(from, match.index).replaceAll("\\", "/");
		const quoted = (read.match(/["']/gu)?.length ?? 0) % 2 === 1;
		const folder = value.replaceAll("\\", "/");
		read += quoted ? folder : folder.replaceAll(" ", "\\ ");
		from = match.index + match[0].length;
	}
	read += script.slice(from).replaceAll("\\", "/");
	if (shell === "cmd") read = read.replace(/(?<=\s)\/[a-z?](?::\S*)?(?=\s|$)/giu, "");
	return read.replace(/(?<=^|[&|;({\n]\s*)[\w-]+(?=\s|$)/gu, (name) => WINDOWS_WRITERS.get(name.toLowerCase()) ?? name);
}

/**
 * How a segment hands a shell its script: not a shell at all, inline through
 * `-c`, from a named file operand, from standard input, or through a startup
 * option this scanner does not model.
 */
type ShellInvocation =
	| { kind: "none" }
	| { kind: "inline"; script: string | undefined }
	| { kind: "file"; path: string }
	| { kind: "stdin" }
	| { kind: "opaque" };

/**
 * Shells whose `-o` and `-O`, alone or anywhere in a flag cluster, take the next word as the option name. zsh reads
 * `-opipefail` inline and takes no word for `-O`; ksh is not modelled, so a cluster naming an option there is opaque.
 */
const NEXT_WORD_OPTION_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "dash"]);

export function segmentShellInvocation(segment: ReadonlyArray<string>): ShellInvocation {
	const commandIndex = commandTokenIndex(segment);
	if (commandIndex === null) return { kind: "none" };
	const shell = shellName(segment[commandIndex]);
	if (!INNER_SHELLS.has(shell)) return { kind: "none" };
	const nextWordOptions = NEXT_WORD_OPTION_SHELLS.has(shell);
	for (let index = commandIndex + 1; index < segment.length; index += 1) {
		const token = segment[index];
		if (token === undefined) return { kind: "opaque" };
		if (token === "-o" || token === "+o" || (nextWordOptions && (token === "-O" || token === "+O"))) {
			const option = segment[++index];
			if (option === undefined || option.startsWith("-") || option.startsWith("+")) return { kind: "opaque" };
			continue;
		}
		if (["--norc", "--noprofile", "--posix", "--login", "--restricted", "--verbose"].includes(token)) continue;
		// `bash --version` prints and exits without running a script.
		if (token === "--version" || token === "--help") return { kind: "none" };
		if (token === "--rcfile" || token === "--init-file") return { kind: "opaque" };
		if (/^[-+][a-zA-Z]+$/u.test(token)) {
			const cluster = token.slice(1);
			let flags = cluster;
			let named = 0;
			if (nextWordOptions) {
				// bash and dash: each `o` or `O` in a cluster (`-euo pipefail`) takes the next word as its option name.
				named = cluster.replace(/[^oO]/gu, "").length;
			} else if (shell === "zsh") {
				// zsh: `-o` takes the rest of its cluster as the option name (`-opipefail`), or the next word when it ends
				// the cluster (`-eo pipefail`); `-O` is a flag (row 215).
				const inline = cluster.indexOf("o");
				if (inline >= 0) {
					flags = cluster.slice(0, inline);
					named = inline === cluster.length - 1 ? 1 : 0;
				}
			} else if (/[oO]/u.test(cluster)) return { kind: "opaque" };
			if (!/^[abCefhiklmnoprstuvxBDEHILOPTXc]*$/u.test(flags)) return { kind: "opaque" };
			if (named > 0 && flags.includes("c")) return { kind: "opaque" };
			for (let taken = 0; taken < named; taken += 1) {
				const option = segment[++index];
				if (option === undefined || option.startsWith("-") || option.startsWith("+")) return { kind: "opaque" };
			}
			if (token.startsWith("-") && flags.includes("c")) return { kind: "inline", script: segment[index + 1] };
			// `-s` reads the script from standard input even with operands.
			if (token.startsWith("-") && flags.includes("s")) return { kind: "stdin" };
			continue;
		}
		if (token === "--")
			return segment[index + 1] === undefined ? { kind: "stdin" } : { kind: "file", path: segment[index + 1] as string };
		return token.startsWith("-") ? { kind: "opaque" } : { kind: "file", path: token };
	}
	return { kind: "stdin" };
}

/** The script files a command or line runs, and whether it also runs a script it does not name. */
interface ShellScriptRuns {
	sources: ScriptSource[];
	/** A script fed through a pipe, a here-document or here-string, `-s` or a startup option, or nested past the parse. */
	unnamed: boolean;
}

/**
 * Script files a command runs through a shell, for the operator's yolo to scan
 * (#419): `bash x.sh`, `sh -e x.sh` and `bash < x.sh`, also inside an `sh -c`
 * script or a substitution. A script it cannot name never hides one it names
 * beside it (row 215). `home` stands in for a leading `~`, `$HOME` or
 * `${HOME}` the shell expands, so a quoted `'$HOME/x'` stays literal.
 */
export function shellScriptSources(command: string, home?: string): ShellScriptRuns {
	const sources: ScriptSource[] = [];
	const named = collectScriptSources(command, 0, false, sources, home);
	return { sources, unnamed: !named };
}

/**
 * A file one line of a script hands the shell; `program` marks an `exec`
 * target, which may be a binary, `sourced` one that `source` or `.` runs in
 * the script's own shell, and `stdin` one fed to the shell on standard input,
 * where `$0` names the shell rather than the file.
 */
export interface ScriptSource {
	path: string;
	program: boolean;
	stdin: boolean;
	sourced: boolean;
}

/**
 * The files one line of a scanned script runs (#419): what
 * {@link shellScriptSources} names, plus `source x`, `. x` and `exec` of a
 * shell or of a path, with `unnamed` set when the line also runs a script it cannot name.
 */
export function scriptLineSources(line: string): ShellScriptRuns {
	const sources: ScriptSource[] = [];
	const named = collectScriptSources(line, 0, true, sources);
	return { sources, unnamed: !named };
}

/** Options of `exec` that take the next word: `-a name`. */
const EXEC_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-a"]);

/**
 * Adds the scripts a command names to `sources`; false when it also runs one it does not name. Every segment is
 * read either way, so `bash x.sh && cat y | bash` still names `x.sh` (row 215).
 */
function collectScriptSources(
	command: string,
	depth: number,
	sourced: boolean,
	sources: ScriptSource[],
	home?: string,
): boolean {
	let named = true;
	const nested = (script: string | undefined): void => {
		if (script === undefined || depth >= INNER_SHELL_MAX_DEPTH) named = false;
		else if (!collectScriptSources(script, depth + 1, sourced, sources, home)) named = false;
	};
	const tokens = depth === 0 ? readCommand(command).tokens : scanShellLike(command);
	for (const segment of splitSegments(tokens)) {
		for (const token of segment) {
			for (const substitution of token.substitutions ?? []) nested(substitution);
		}
		let argv = shellCommandWords(segment).map((token) => homeExpanded(token, home));
		if (sourced) {
			const commandIndex = commandTokenIndex(argv);
			const executable = commandIndex === null ? "" : basenameToken(argv[commandIndex]);
			if (commandIndex !== null && (executable === "source" || executable === ".")) {
				const operands = argv.slice(commandIndex + 1);
				const target = operands[0] === "--" ? operands[1] : operands[0];
				if (target === undefined || target.startsWith("-")) {
					named = false;
					continue;
				}
				sources.push({ path: target, program: false, sourced: true, stdin: false });
				continue;
			}
			if (commandIndex !== null && executable === "exec") {
				let next = commandIndex + 1;
				while (argv[next]?.startsWith("-") === true) next += EXEC_VALUE_OPTIONS.has(argv[next] ?? "") ? 2 : 1;
				const target = argv[next];
				// `exec >log` only redirects; `exec node app.js` runs a program found on PATH.
				if (target === undefined) continue;
				if (!INNER_SHELLS.has(shellName(target))) {
					if (RAW_SEPARATORS.test(target)) sources.push({ path: target, program: true, sourced: false, stdin: false });
					continue;
				}
				argv = argv.slice(next);
			}
		}
		const invocation = segmentShellInvocation(argv);
		if (invocation.kind === "none") continue;
		if (invocation.kind === "opaque") named = false;
		else if (invocation.kind === "file")
			sources.push({ path: invocation.path, program: false, sourced: false, stdin: false });
		else if (invocation.kind === "inline") nested(invocation.script);
		else {
			// A shell reading standard input runs a named script only when fd 0 last comes from `< file`; a pipe, a
			// here-document or here-string, or a duplicated descriptor is a script the floor does not place (row 215).
			const input = standardInputFile(segment);
			if (input === null) named = false;
			else sources.push({ path: homeExpanded(input, home), program: false, sourced: false, stdin: true });
		}
	}
	return named;
}

/** File descriptor targeted by the redirection operator at `index` in `segment`. */
function redirectFd(segment: ReadonlyArray<ShellToken>, index: number, operator: ShellToken): string {
	const previous = segment[index - 1];
	return previous !== undefined &&
		!previous.operator &&
		!previous.quoted &&
		previous.end === operator.start &&
		/^\d+$/u.test(previous.value)
		? previous.value
		: operator.value.startsWith("<")
			? "0"
			: "1";
}

/** True when `segment` redirects fd 0 (`<`, `<<`, `<<<`, `<&`), ignoring nonzero fds like `3<f`. */
export function hasStandardInputRedirect(segment: ReadonlyArray<ShellToken>): boolean {
	return segment.some(
		(op, i) => op.operator && op.value.startsWith("<") && op.value !== "<>" && redirectFd(segment, i, op) === "0",
	);
}

/** The word a segment's last redirect of descriptor 0 opens when that redirect is `< file`, else null. */
function standardInputFile(segment: ReadonlyArray<ShellToken>): ShellToken | null {
	let input: ShellToken | null = null;
	for (const [i, op] of segment.entries()) {
		if (!op.operator || !SHELL_REDIRECTIONS.has(op.value) || redirectFd(segment, i, op) !== "0") continue;
		const target = segment[i + 1];
		input = op.value === "<" && target !== undefined && !target.operator ? target : null;
	}
	return input;
}

/**
 * The script when the whole command is one `sh -c '<script>'` invocation and
 * nothing else. The policy engine recognizes such a command by its inner
 * script rather than treating `sh` as an unrecognized executable.
 */
export function inlineShellScript(command: string): string | null {
	const segments = splitSegments(readCommand(command).tokens);
	if (segments.length !== 1) return null;
	const segment = segments[0];
	if (segment === undefined) return null;
	return segmentShellScript(shellCommandArguments(segment)) ?? null;
}

/**
 * The script when the command is exactly `<shell> [options] -c '<script>'`
 * and nothing else: no leading assignment or `env`, no pathful shell, no
 * operand after the script, no redirect, and no option that runs other code
 * first (`-x` with `PS4`, `-i`, `-l`, `--rcfile`, `--init-file`). Only this
 * form may be judged by its script alone; anything else on the wrapper's line
 * would run unexamined.
 */
export function bareInlineShellScript(command: string): string | null {
	const segments = splitSegments(readCommand(command).tokens);
	if (segments.length !== 1) return null;
	const segment = segments[0];
	if (segment === undefined || segment.some((token) => token.operator)) return null;
	const words = segment.map((token) => token.value);
	if (!BARE_WRAPPER_SHELLS.has(words[0] ?? "")) return null;
	for (let index = 1; index < words.length; index += 1) {
		const word = words[index] as string;
		if (word === "--norc" || word === "--noprofile") continue;
		if (!/^-[ceufv]+$/u.test(word)) return null;
		if (word.includes("c")) return index === words.length - 2 ? (words[index + 1] as string) : null;
	}
	return null;
}

/**
 * Shell setup that changes the shell, not the tree (x3-1). `source` and `.` run a script, but the one sourced before a
 * check is an environment activation by convention; reading it as a change would let `source .venv/bin/activate &&
 * pytest tests/one.py` clear a standing red.
 */
export const SHELL_SETUP_STEPS: ReadonlySet<string> = new Set(["cd", "pushd", "popd", "source", ".", "export", "set"]);

/** A word with its leading home reference replaced by `home`, when the shell would expand it. */
export function homeExpanded(token: ShellToken, home: string | undefined): string {
	if (home === undefined || token.homeRelative !== true) return token.value;
	const reference = /^(?:\$\{HOME\}|\$HOME|~)/u.exec(token.value)?.[0] ?? "";
	// HOME=/ leaves an empty base, and `~` alone would then expand to nothing.
	return `${home.replace(/\/+$/u, "")}${token.value.slice(reference.length)}` || "/";
}
