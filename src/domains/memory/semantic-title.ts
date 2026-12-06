// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Semantic session titles generated asynchronously on a dedicated `memory` role model
 * (never the chat model). When no dedicated memory route is configured, or inference
 * fails/returns unusable output, callers emit nothing and leave the session name untouched.
 */

import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactForMemoryRoute } from "../../lib/secrets/memory-route.js";
import type { TaskMemoryModelClient } from "./task-memory-policy.js";

export interface SemanticSessionTitle {
	readonly title: string;
	readonly state?: string;
	readonly source: "memory";
}

export interface SemanticTitleInput {
	readonly prompt: string;
	readonly activeTasks?: readonly string[];
	readonly recentTools?: readonly string[];
}

export interface PreparedSemanticTitleInput {
	readonly userPrompt: string;
	/** Exact outbound prompt string so equal dedup keys guarantee identical outbound bytes. */
	readonly inputKey: string;
}

const MAX_TITLE_CHARS = 48;
const MAX_STATE_CHARS = 20;
const MAX_PROMPT_INPUT_CHARS = 600;
const MAX_TASK_INPUT_CHARS = 120;
const MAX_TOOL_INPUT_CHARS = 40;
const ELLIPSIS = "...";
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const TITLE_SYSTEM_PROMPT = `You write ultra-concise live titles for an engineering agent session shown in a terminal tab and footer.
Given the user's latest prompt and optional active task titles and recent tools, return ONLY one JSON object:
{"title":"4 to 7 word action title","state":"optional 1 to 3 word phase"}
Rules:
- Start "title" with a capitalized gerund or action verb (e.g. "Fixing tile contrast on mid-gray grounds", "Auditing Pi SDK breaking changes").
- Never include file paths with home directories, secrets, quotes, markdown, or trailing punctuation.
- Keep "title" under 48 characters and "state" under 20 characters (omit "state" if nothing specific).`;

function toGraphemes(text: string): string[] {
	return Array.from(GRAPHEME_SEGMENTER.segment(text), ({ segment }) => segment);
}

/** Cap a string by grapheme clusters AND Unicode code points so neither ever exceeds `maxChars`. */
function takeWithinCap(graphemes: readonly string[], maxChars: number): string {
	let out = "";
	let codePoints = 0;
	let count = 0;
	for (const grapheme of graphemes) {
		const cp = [...grapheme].length;
		if (count + 1 > maxChars || codePoints + cp > maxChars) break;
		out += grapheme;
		count += 1;
		codePoints += cp;
	}
	return out;
}

/**
 * Strip terminal sequences and redact secrets on the COMPLETE field BEFORE capping length,
 * matching `src/lib/secrets/memory-route.ts` ordering so truncation never splits a secret or SGR/OSC sequence.
 */
function cleanFieldForModel(raw: string, maxChars: number): string {
	const cleaned = redactForMemoryRoute(sanitizeCallTargetText(raw))
		.replace(/\[modal:[^\]]*\]/giu, " ")
		.replace(/\p{Cc}+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	const graphemes = toGraphemes(cleaned);
	if (graphemes.length <= maxChars && [...cleaned].length <= maxChars) return cleaned;
	return takeWithinCap(graphemes, maxChars).trim();
}

/**
 * Sanitize, apply leading capitalization FIRST (so multi-char uppercase expansions like `ß` -> `SS`
 * happen before measuring), and apply the final grapheme/code-point cap including `...`.
 */
function sanitizeSemanticOutput(raw: string, maxChars: number, capitalizeFirst: boolean): string {
	const cleaned = redactForMemoryRoute(sanitizeCallTargetText(raw))
		.replace(/```[\s\S]*?```/gu, " ")
		.replace(/`([^`]+)`/gu, "$1")
		.replace(/\[modal:[^\]]*\]/giu, " ")
		.replace(/\p{Cc}+/gu, " ")
		.replace(/^["'`#\-\s]+|["'`.\s]+$/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (cleaned.length === 0) return "";
	let cased = cleaned;
	if (capitalizeFirst) {
		const parts = toGraphemes(cleaned);
		const first = parts[0];
		if (first !== undefined) {
			cased = `${first.toUpperCase()}${parts.slice(1).join("")}`;
		}
	}
	const graphemes = toGraphemes(cased);
	let result: string;
	if (graphemes.length <= maxChars && [...cased].length <= maxChars) {
		result = cased;
	} else {
		const bodyMax = Math.max(1, maxChars - ELLIPSIS.length);
		const prefix = takeWithinCap(graphemes, bodyMax);
		const boundary = prefix.lastIndexOf(" ");
		const head = (boundary >= Math.floor(prefix.length * 0.55) ? prefix.slice(0, boundary) : prefix).trim();
		if (head.length === 0 || !/[\p{L}\p{N}]/u.test(head)) return "";
		result = `${head}${ELLIPSIS}`;
	}
	// Reject bare ellipses, punctuation-only, or whitespace-only output as unusable junk.
	if (!/[\p{L}\p{N}]/u.test(result)) return "";
	return result;
}

/** Clean, redact, and cap every input field before building the model prompt and dedup key. */
export function prepareSemanticTitleInput(input: SemanticTitleInput): PreparedSemanticTitleInput {
	const cleanPrompt = cleanFieldForModel(input.prompt, MAX_PROMPT_INPUT_CHARS);
	const cleanTasks = (input.activeTasks ?? [])
		.map((task) => cleanFieldForModel(task, MAX_TASK_INPUT_CHARS))
		.filter((task) => task.length > 0)
		.slice(0, 3);
	const cleanTools = (input.recentTools ?? [])
		.map((tool) => cleanFieldForModel(tool, MAX_TOOL_INPUT_CHARS))
		.filter((tool) => tool.length > 0)
		.slice(0, 3);

	const lines: string[] = [];
	if (cleanTasks.length > 0) lines.push(`Active tasks: ${cleanTasks.join(" | ")}`);
	if (cleanTools.length > 0) lines.push(`Recent tools: ${cleanTools.join(", ")}`);
	lines.push(`Latest prompt: ${cleanPrompt}`);

	const userPrompt = lines.join("\n");
	return { userPrompt, inputKey: userPrompt };
}

function parseSemanticTitle(raw: string): SemanticSessionTitle | null {
	const match = /\{[^{}]*\}/u.exec(raw);
	if (match === null) return null;
	try {
		const parsed = JSON.parse(match[0]) as { title?: unknown; state?: unknown };
		if (typeof parsed.title !== "string") return null;
		const title = sanitizeSemanticOutput(parsed.title, MAX_TITLE_CHARS, true);
		if (toGraphemes(title).length < 3) return null;
		const state = typeof parsed.state === "string" ? sanitizeSemanticOutput(parsed.state, MAX_STATE_CHARS, false) : "";
		return {
			title,
			...(state.length > 0 ? { state } : {}),
			source: "memory",
		};
	} catch {
		return null;
	}
}

/**
 * Ask the dedicated background `memory` role route for a crisp 4–7 word semantic title.
 * Returns null on any error, cancellation, or malformed JSON so the caller leaves
 * the existing session name untouched without affecting the main chat turn.
 */
export async function generateSemanticSessionTitle(
	client: TaskMemoryModelClient,
	input: SemanticTitleInput,
	signal: AbortSignal,
): Promise<SemanticSessionTitle | null> {
	const prepared = prepareSemanticTitleInput(input);
	try {
		const response = await client.complete({
			purpose: "memory.classify",
			systemPrompt: TITLE_SYSTEM_PROMPT,
			userPrompt: redactForMemoryRoute(prepared.userPrompt),
			maxTokens: 48,
			signal,
		});
		return parseSemanticTitle(response.text);
	} catch {
		return null;
	}
}
