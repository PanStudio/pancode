// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { fenceTracker } from "./request-prose.js";

/**
 * Four habits written for older models that current ones pay for without a gain in accuracy. Report only: the rule
 * around a phrase may well be right, so a finding says how to word it and nothing here changes the text.
 */
interface InstructionHabit {
	name: string;
	why: string;
	phrases: readonly RegExp[];
}

const EMPHASIS = "(?:IMPORTANT|MUST|CRITICAL|NEVER|ALWAYS)";
const REASONING = "(?:reasoning|thinking|thoughts?(?: process)?|chain[-\\s]of[-\\s]thought)";
const REASONING_TAG = "<(?:thinking|thoughts?|reasoning|brainstorm(?:ing)?|scratch_?pad)>";
/** "No need to double-check" forbids the habit; "never finish before you double-check" asks for it. */
const NEGATED = /(?:\b(?:not|never|avoid|stop|no)\b|n't\b)(?:(?!\b(?:before|until|unless|without)\b)[^.;:\n]){0,40}$/iu;

/** A space in `source` stands for blanks with at most one line break, since prose wraps. */
function phrase(source: string): RegExp {
	return new RegExp(source.replaceAll(" ", "(?:[ \\t]+|[ \\t]*\\r?\\n[ \\t]*)"), "giu");
}

const HABITS: readonly InstructionHabit[] = [
	{
		name: "capitalized emphasis",
		why: "Current models follow a plain sentence, and capitals make them over-apply the rule at the cost of extra steps; keep the rule in lower case and give its reason.",
		// Joined to a sign or another word it is a constant, a flag, a path or a GitHub alert.
		phrases: [new RegExp(`(?<![\\w$./=:!-])${EMPHASIS}(?![\\w=(/-]|\\.\\w)`, "gu")],
	},
	{
		name: "verification ritual",
		why: "Current models already check their work, so a reminder to check again buys repeated passes; name the command or the fact that settles it instead.",
		phrases: [
			phrase("(?<!\\b(?:an?|the|final|quick|ready) (?:[\\w-]+ )?)\\b(?:double|triple)[-\\s]check(?:ing)?\\b"),
			phrase("\\b(?:verify|check|review) (?:all )?(?:of )?your (?:own )?(?:work|answers?)\\b"),
			phrase("\\bre-?(?:check|verify|read|validate)\\b[^.;:\\n]{0,40} after (?:every|each)\\b"),
		],
	},
	{
		name: "scripted reasoning",
		why: "Current models plan their own reasoning, so a script adds tokens, and a request to write the reasoning out can be refused; say what the answer must contain.",
		phrases: [
			phrase("\\b(?:think|reason)\\b[^.;:\\n]{0,30} step[-\\s]by[-\\s]step\\b"),
			phrase(
				`\\b(?:(?:write|spell|lay) out|show|output|print|include) (?:all )?(?:of )?your (?:\\w+ )?${REASONING}(?! (?:level|effort|budget))\\b`,
			),
			phrase(`\\b(?:in|inside|within|use|using|wrap|open|write|put|output)\\b[^.;\\n]{0,40}${REASONING_TAG}\`?`),
			new RegExp(`^[ \\t]*${REASONING_TAG}`, "gimu"),
		],
	},
	{
		name: "mandatory delegation",
		why: "A worker starts without this context, so sending it small work costs more tokens than doing the work; say when delegation pays instead.",
		phrases: [phrase("\\b(?:always|you must(?: always)?) (?:dispatch|delegate|spawn)\\b")],
	},
];

const MAX_LINES_SHOWN = 8;
const MAX_PHRASES_SHOWN = 3;

const NOT_PROSE = /^ {0,3}#{1,6}\s|^\s*\||\b(?:all[- ]caps|capitali[sz]ed|in capitals)\b/iu;
const COMMENT = /<!--[\s\S]*?(?:-->|$)/gu;
/** Code, unless it is a reasoning tag: a prompt that asks for one usually writes it as code. */
const INLINE_CODE = new RegExp(`(\`+)(?!\`)(?!${REASONING_TAG}\`)(.+?)(?<!\`)\\1(?!\`)`, "giu");
/** A quotation names the phrase. A quoted YAML value (`description: "..."`) is the text itself. */
const QUOTATION = /(?<!^[\w-]+:[ \t]*)"(?:[^"\n]|\n(?![ \t]*\r?\n)){1,200}"|“[^”]{1,200}”/gmu;
/** "MUST, NEVER or ALWAYS" lists the words, which is how a file forbids them. */
const WORD_LIST = new RegExp(`\\b${EMPHASIS}(?:(?:,|/|,? (?:or|and|nor)) *${EMPHASIS}\\b)+`, "gu");

const blank = (text: string): string => text.replace(/[^\n]/gu, " ");

/** The running prose of a markdown file, every other character blanked so offsets still give the file's lines. */
function runningProse(text: string): string {
	const fenced = fenceTracker();
	return text
		.split("\n")
		.map((line) => (fenced(line) || NOT_PROSE.test(line) ? blank(line) : line))
		.join("\n")
		.replace(COMMENT, blank)
		.replace(INLINE_CODE, blank)
		.replace(QUOTATION, blank)
		.replace(WORD_LIST, blank);
}

/** One message per habit found in an instruction file, with its lines, so a file with many hits stays readable. */
export function instructionFindings(text: string): string[] {
	const prose = runningProse(text);
	// Beside HIGH, MEDIUM or LOW the word is a grade.
	const graded = /\b(?:HIGH|MEDIUM|LOW)\b/u.test(text);
	return HABITS.flatMap(({ name, why, phrases }) => {
		const hits = phrases
			.flatMap((pattern) => [...prose.matchAll(pattern)])
			.filter((hit) =>
				/[a-z]/u.test(hit[0])
					? !NEGATED.test(prose.slice(Math.max(0, hit.index - 60), hit.index))
					: !graded || hit[0] !== "CRITICAL",
			)
			.sort((a, b) => a.index - b.index);
		if (hits.length === 0) return [];
		const lines = [...new Set(hits.map((hit) => prose.slice(0, hit.index).split("\n").length))];
		const more = lines.length - MAX_LINES_SHOWN;
		const where = `${lines.length === 1 ? "line" : "lines"} ${lines.slice(0, MAX_LINES_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
		const shown = [...new Set(hits.map((hit) => hit[0].replace(/[^!-~]+/gu, " ").trim()))].slice(0, MAX_PHRASES_SHOWN);
		const count = hits.length === 1 ? "" : ` (${hits.length} times)`;
		return [`${where}: ${name}${count}, ${shown.map((text) => `"${text}"`).join(", ")}. ${why}`];
	});
}
