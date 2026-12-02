// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The call under decision as the island draws it: every byte, one shell list step per row, each word in its role. */

import { parseShellScript, type ShellSimpleCommand } from "../domains/safety/shell-syntax.js";
import { type PancodeTheme, wrapPaths } from "./theme/index.js";
import type { SemanticRole } from "./theme/tokens.js";

/** The operator column (`&& ` and its space) aligns every step's command; a step's later rows hang 2 further in. */
const LEAD = 3;
const HANG = LEAD + 2;

type Word = { text: string; role: SemanticRole };
type Step = { op: string; words: Word[] };

/** An argument's role by its shape: a flag reads as supporting text, a quoted string as a quotation. */
const ARGUMENT_ROLES: ReadonlyArray<readonly [RegExp, SemanticRole]> = [
	[/^-/u, "secondaryDescription"],
	[/^['"]/u, "quotation"],
];

/**
 * A simple command's words in source order: assignments and redirects quiet, the command itself strong. Null when
 * any text between them is not blank, because the island would then show less than the operator approves.
 */
function commandWords(source: string, command: ShellSimpleCommand): Word[] | null {
	const quiet = new Set<object>([...command.assignments, ...command.redirects]);
	const parts = [...command.assignments, ...command.words, ...command.redirects].sort((a, b) => a.start - b.start);
	let at = command.start;
	const words: Word[] = [];
	for (const part of parts) {
		if (source.slice(at, part.start).trim().length > 0) return null;
		at = part.end;
		const text = source.slice(part.start, part.end);
		const role: SemanticRole = quiet.has(part)
			? "metadata"
			: part === command.words[0]
				? "heading"
				: (ARGUMENT_ROLES.find(([shape]) => shape.test(text))?.[1] ?? "inputText");
		words.push({ text, role });
	}
	return source.slice(at, command.end).trim().length > 0 ? null : words;
}

/**
 * The steps of a command the shell grammar reads, or null when the steps could not show every byte: a heredoc's
 * body, a comment, or any other text outside the words and the list operators between them.
 */
function shellSteps(source: string): Step[] | null {
	const script = parseShellScript(source);
	if (script === null || script.heredocs.length > 0) return null;
	const commands = script.items.flatMap((item) => item.andOr.pipelines.flatMap((pipeline) => pipeline.commands));
	let end = 0;
	const steps: Step[] = [];
	// Each step is led by the exact text between it and the one before (`&&`, `|`, `;`, a `!`), never a guess at it.
	for (const command of commands) {
		const op = source.slice(end, command.start).replace(/\s+/gu, " ").trim();
		const words = commandWords(source, command);
		if (words === null || !/^[&|;! ]*$/u.test(op)) return null;
		end = command.end;
		steps.push({ op, words });
	}
	return steps.length === 0 || source.slice(end).trim().length > 0 ? null : steps;
}

function layout(theme: PancodeTheme, steps: ReadonlyArray<Step>, width: number): string[] {
	const room = Math.max(4, Math.floor(width) - HANG);
	return steps.flatMap((step) => {
		const text = step.words
			.map((word) =>
				theme.style(word.role, word.text, { bold: word.role === "heading", italic: word.role === "quotation" }),
			)
			.join(" ");
		// The operator column always leaves one space before the command, however long the operator is.
		const lead = theme.style("annotation", step.op.length < LEAD ? step.op.padEnd(LEAD) : `${step.op} `, { bold: true });
		return wrapPaths(text, room).map((row, index) => `${index === 0 ? lead : " ".repeat(HANG)}${row}`);
	});
}

/** A shell command as island rows, one list step per row; text outside the grammar lays out as plain words. */
export function shellCommandRows(theme: PancodeTheme, command: string, width: number): string[] {
	// A call target shows each newline as ` ⏎ `; the shell reads a newline there.
	return layout(theme, shellSteps(command.replace(/ \u23ce /gu, "\n")) ?? plainSteps(command), width);
}

function plainSteps(text: string): Step[] {
	return [{ op: "", words: text.split(/ +/u).flatMap((word) => (word ? [{ text: word, role: "inputText" }] : [])) }];
}

/** A path or other call target as island rows, in the command column, folded between its parts and never cut. */
export function targetRows(theme: PancodeTheme, target: string, width: number): string[] {
	return layout(theme, plainSteps(target), width);
}
