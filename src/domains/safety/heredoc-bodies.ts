// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basenameToken, commandTokenIndex } from "./command-token.js";
import { gitCommitReadsStdinAsMessage } from "./heredoc-data.js";
import type { ShellToken } from "./shell-scan.js";
import {
	COMMAND_SEPARATORS,
	heredocFeedsShell,
	heredocSubstitutions,
	MAX_HEREDOCS,
	SHELL_WRITE_REDIRECTIONS,
	scanShellLike,
	shellCommandArguments,
} from "./shell-scan.js";
import { pathArgs } from "./validation-check-match.js";

/** Commands that copy a here-document to their output as text and run none of it. */
const HEREDOC_DATA_CONSUMERS: ReadonlySet<string> = new Set(["cat", "tee"]);

const HEREDOC_NON_READERS: ReadonlySet<string> = new Set([":", "true", "false", "echo", "printf", "pwd"]);

export type HeredocDataMode = "all" | "stdin-only";

/** Who reads a here-document: the safety rails, trust-authority (prose-only copies), or base readers (row 261, item 223). */
export type HeredocReader = "rails" | "trust" | "base";

/** XR-43: only direct commands with known stdin semantics can make a body inert without copying it. */
function isHeredocStdinData(head: ReadonlyArray<ShellToken>): boolean {
	if (head.some((token) => token.operator || token.hiddenContent || (token.substitutions?.length ?? 0) > 0))
		return false;
	if (HEREDOC_NON_READERS.has(head[0]?.value ?? "")) return true;
	if (head[0]?.value !== "git" || head[1]?.value !== "commit") return false;
	return gitCommitReadsStdinAsMessage(head.slice(2).map((token) => token.value));
}

/**
 * The files a quoted here-document's command copies it into, or null unless
 * the command copies data to a file or is a known stdin sink.
 */
export function heredocDataOutputs(
	tokens: ReadonlyArray<ShellToken>,
	operatorIndex: number,
	dataMode?: HeredocDataMode,
	rejectIncomingPipe = false,
): string[] | null {
	const separator = (token: ShellToken | undefined): boolean =>
		token?.operator === true && COMMAND_SEPARATORS.has(token.value);
	let start = operatorIndex;
	while (start > 0 && !separator(tokens[start - 1])) start -= 1;
	let end = operatorIndex;
	while (end < tokens.length && !separator(tokens[end])) end += 1;
	const segment = tokens.slice(start, end);
	if (segment.some((token) => (token.substitutions?.length ?? 0) > 0)) return null;
	if (
		isHeredocStdinData(tokens.slice(start, operatorIndex)) &&
		!segment.slice(operatorIndex - start + 1).some((token) => token.operator) &&
		tokens[end]?.value !== "|" &&
		tokens[start - 1]?.value !== "|" &&
		!heredocFeedsShell(tokens, operatorIndex)
	)
		return [];
	if (dataMode === "stdin-only") return null;
	if (tokens[end]?.value === "|") return null;
	if (rejectIncomingPipe) {
		let prev = start - 1;
		while (prev >= 0 && tokens[prev]?.operator && tokens[prev]?.value === ";") prev -= 1;
		if (
			tokens[prev]?.operator === true &&
			(tokens[prev]?.value === "|" ||
				(tokens[prev]?.value === "&" && tokens[prev - 1]?.operator === true && tokens[prev - 1]?.value === "|"))
		)
			return null;
	}
	const argv = shellCommandArguments(segment);
	const commandIndex = commandTokenIndex(argv);
	if (commandIndex === null) return null;
	const consumer = basenameToken(argv[commandIndex]);
	if (!HEREDOC_DATA_CONSUMERS.has(consumer)) return null;
	let stdout: string | null = null;
	const otherWrites: string[] = [];
	for (let index = 0; index < segment.length - 1; index += 1) {
		const operator = segment[index];
		const target = segment[index + 1];
		if (operator === undefined || target === undefined || !operator.operator || target.operator) continue;
		const previous = segment[index - 1];
		const fd =
			previous !== undefined &&
			!previous.operator &&
			!previous.quoted &&
			previous.end === operator.start &&
			/^\d+$/u.test(previous.value)
				? previous.value
				: null;
		if (operator.value === "<&") {
			if (fd === "1") stdout = null;
			continue;
		}
		if (!SHELL_WRITE_REDIRECTIONS.has(operator.value)) continue;
		const isDup = operator.value === ">&" && /^(?:\d+-?|-)$/u.test(target.value);
		const both = operator.value === "&>" || operator.value === "&>>";
		if (!both && (fd ?? (operator.value === "<>" ? "0" : "1")) !== "1") {
			if (!isDup && target.value !== "/dev/null") otherWrites.push(target.value);
			continue;
		}
		stdout = isDup ? null : target.value;
	}
	const teeOutputs = consumer === "tee" ? pathArgs(argv, commandIndex) : [];
	if (stdout === null && teeOutputs.length === 0) return null;
	const allOutputs = [...(stdout === null ? [] : [stdout]), ...teeOutputs, ...otherWrites];
	if (allOutputs.some((output) => output.startsWith("/dev/") && output !== "/dev/null")) return null;
	return allOutputs.filter((output) => output !== "/dev/null");
}

/**
 * The command with each top-level here-document body removed and its `<<WORD`
 * blanked, so what is left reads as the commands bash runs. A body starts on
 * the line after its operator and ends at the line that is exactly its word
 * (tabs stripped first for `<<-`), or at the end of the command, as in bash.
 * Several here-documents on one line take their bodies in order.
 */
export function withoutHeredocBodies(command: string, keepSubstitutions = false): string {
	return removeHeredocBodies(command, keepSubstitutions).text;
}

/** True when the simple command owning `<<` at `operatorIndex` spells its command word with a `/`. */
function hasPathSpelledHeredocCommand(tokens: ReadonlyArray<ShellToken>, operatorIndex: number): boolean {
	const separator = (token: ShellToken | undefined): boolean =>
		token?.operator === true && COMMAND_SEPARATORS.has(token.value);
	let start = operatorIndex;
	while (start > 0 && !separator(tokens[start - 1])) start -= 1;
	let end = operatorIndex;
	while (end < tokens.length && !separator(tokens[end])) end += 1;
	const argv = shellCommandArguments(tokens.slice(start, end));
	const commandIndex = commandTokenIndex(argv);
	return commandIndex === null || (argv[commandIndex] ?? "").includes("/");
}

/** True when an unquoted here-document body can neither execute commands nor mutate shell variables or splice lines. */
function isInertUnquotedHeredocBody(body: string): boolean {
	return !/\$\(|`|\\\r?\n|\$\{(?![A-Za-z_]\w*\})/u.test(body);
}

/**
 * {@link withoutHeredocBodies}, with the files its here-documents are copied
 * into as data ({@link heredocDataOutputs}), or null when any one is not.
 * With `allowInertUnquoted`, a closed unquoted here-document with a plain
 * delimiter and no substitutions, line continuations, or complex `${...}`
 * expansions also qualifies as data (F1 / pnutvfixfu5y).
 */
export function removeHeredocBodies(
	command: string,
	keepSubstitutions: boolean,
	dataMode?: HeredocDataMode,
	allowInertUnquoted = false,
): { text: string; dataOutputs: string[] | null; bodyHasShebang: boolean; hadUnquoted: boolean } {
	let text = command;
	let dataOutputs: string[] | null = [];
	let bodyHasShebang = false;
	let hadUnquoted = false;
	for (let pass = 0; pass < MAX_HEREDOCS; pass += 1) {
		const tokens = scanShellLike(text);
		const first = tokens.findIndex((token) => token.operator && token.value === "<<");
		if (first === -1) return { text, dataOutputs, bodyHasShebang, hadUnquoted };
		const lineEnd = tokens.findIndex(
			(token, index) => index > first && token.operator && token.value === ";" && text[token.start] === "\n",
		);
		const lineEndOffset = lineEnd === -1 ? text.length : (tokens[lineEnd]?.start ?? text.length);
		const headLine = text.slice(0, lineEndOffset);
		const headHasContinuation = /\\\r?\n/u.test(headLine);
		const docs: Array<{ start: number; end: number; word: string; stripTabs: boolean; quoted: boolean }> = [];
		for (let index = first; index < (lineEnd === -1 ? tokens.length : lineEnd); index += 1) {
			const operator = tokens[index];
			if (operator === undefined || !operator.operator || operator.value !== "<<") continue;
			let word = tokens[index + 1];
			let stripTabs = false;
			if (word !== undefined && !word.operator && word.start === operator.end && text[word.start] === "-") {
				stripTabs = true;
				if (word.value === "-") word = tokens[index + 2];
			}
			// `<<` with no word is a syntax error: bash runs nothing, so leave it as written.
			if (word === undefined || word.operator) return { text, dataOutputs: null, bodyHasShebang, hadUnquoted };
			const rawWord = text.slice(word.start, word.end);
			const plainUnquoted =
				allowInertUnquoted &&
				!word.quoted &&
				!headHasContinuation &&
				(stripTabs && text[word.start] === "-" ? /^-[A-Za-z_][\w-]*$/u : /^[A-Za-z_][\w-]*$/u).test(rawWord);
			const rawOutputs = word.quoted || plainUnquoted ? heredocDataOutputs(tokens, index, dataMode, plainUnquoted) : null;
			// Unquoted data sinks must name bare commands (never `./cat <<EOF >/dev/null` or `./tee`).
			const outputs =
				rawOutputs !== null && plainUnquoted && hasPathSpelledHeredocCommand(tokens, index) ? null : rawOutputs;
			// One physical line can introduce several bodies. If one is unknown,
			// none of that line's bodies may be dropped from the data projection.
			if (dataMode !== undefined && outputs === null) return { text, dataOutputs: null, bodyHasShebang, hadUnquoted };
			if (plainUnquoted) hadUnquoted = true;
			dataOutputs = outputs === null || dataOutputs === null ? null : [...dataOutputs, ...outputs];
			const delimiter = stripTabs && text[word.start] === "-" ? word.value.slice(1) : word.value;
			docs.push({ start: operator.start, end: word.end, word: delimiter, stripTabs, quoted: word.quoted });
		}
		let head = text;
		for (const doc of [...docs].reverse()) {
			head = `${head.slice(0, doc.start)}${" ".repeat(doc.end - doc.start)}${head.slice(doc.end)}`;
		}
		if (lineEnd === -1) {
			if (docs.some((doc) => !doc.quoted)) {
				if (dataMode !== undefined) return { text, dataOutputs: null, bodyHasShebang, hadUnquoted };
				dataOutputs = null;
			}
			text = head;
			continue;
		}
		const bodyStart = (tokens[lineEnd]?.start ?? text.length) + 1;
		let cursor = bodyStart;
		const substitutions: string[] = [];
		for (const doc of docs) {
			const start = cursor;
			let bodyEnd = cursor;
			let closed = false;
			while (cursor < text.length) {
				bodyEnd = cursor;
				const newline = text.indexOf("\n", cursor);
				const line = text.slice(cursor, newline === -1 ? text.length : newline);
				cursor = newline === -1 ? text.length : newline + 1;
				const effective = doc.stripTabs ? line.replace(/^\t+/u, "") : line;
				if (effective === doc.word) {
					closed = true;
					break;
				}
				if (bodyEnd === start && effective.startsWith("#!")) bodyHasShebang = true;
				bodyEnd = cursor;
			}
			const body = text.slice(start, bodyEnd);
			if (!doc.quoted && (!closed || !isInertUnquotedHeredocBody(body))) {
				if (dataMode !== undefined) return { text, dataOutputs: null, bodyHasShebang, hadUnquoted };
				dataOutputs = null;
			}
			if (keepSubstitutions && !doc.quoted) substitutions.push(...heredocSubstitutions(body).map((found) => found.text));
		}
		text = `${head.slice(0, bodyStart)}${substitutions.length > 0 ? `${substitutions.join("\n")}\n` : ""}${text.slice(cursor)}`;
	}
	return { text, dataOutputs: null, bodyHasShebang, hadUnquoted };
}
