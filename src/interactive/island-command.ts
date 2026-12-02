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

/** A simple command's words in source order: assignments and redirects quiet, the command itself strong. */
function commandWords(source: string, command: ShellSimpleCommand): Word[] {
	const quiet = new Set<object>([...command.assignments, ...command.redirects]);
	return [...command.assignments, ...command.words, ...command.redirects]
		.sort((a, b) => a.start - b.start)
		.map((part) => {
			const text = source.slice(part.start, part.end);
			if (quiet.has(part)) return { text, role: "metadata" };
			if (part === command.words[0]) return { text, role: "heading" };
			return { text, role: ARGUMENT_ROLES.find(([shape]) => shape.test(text))?.[1] ?? "inputText" };
		});
}

/** The steps of a command the shell grammar reads, or null for text outside it. */
function shellSteps(source: string): Step[] | null {
	const commands = parseShellScript(source)?.items.flatMap((item) =>
		item.andOr.pipelines.flatMap((pipeline) => pipeline.commands),
	);
	if (commands === undefined || commands.length === 0) return null;
	let end = 0;
	// Each step is led by the exact text between it and the one before (`&&`, `|`, `;`, a `!`), never a guess at it.
	const steps = commands.map((command) => {
		const op = source.slice(end, command.start).replace(/\s+/gu, " ").trim();
		end = command.end;
		return { op, words: commandWords(source, command) };
	});
	const tail = source.slice(end).trim();
	if (tail.length > 0) steps.at(-1)?.words.push({ text: tail, role: "annotation" });
	return steps;
}

function layout(theme: PancodeTheme, steps: ReadonlyArray<Step>, width: number): string[] {
	const room = Math.max(4, Math.floor(width) - HANG);
	return steps.flatMap((step) => {
		const text = step.words
			.map((word) =>
				theme.style(word.role, word.text, { bold: word.role === "heading", italic: word.role === "quotation" }),
			)
			.join(" ");
		const lead = theme.style("annotation", step.op.padEnd(LEAD), { bold: true });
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
