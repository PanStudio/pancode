// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Semantic session titles generated asynchronously on a dedicated `memory` role model
 * (never the chat model), with a deterministic zero-LLM fallback so Turn 1 and
 * offline/unconfigured sessions still get a clean, concise session label.
 */

import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactForMemoryRoute } from "../../lib/secrets/memory-route.js";
import type { TaskMemoryModelClient } from "./task-memory-policy.js";

export interface SemanticSessionTitle {
	readonly title: string;
	readonly state?: string;
	readonly source: "memory" | "fallback";
}

export interface SemanticTitleInput {
	readonly prompt: string;
	readonly activeTasks?: readonly string[];
	readonly recentTools?: readonly string[];
	readonly currentTitle?: string | null;
}

export interface PreparedSemanticTitleInput {
	readonly userPrompt: string;
	readonly inputKey: string;
}

const MAX_TITLE_CHARS = 48;
const MAX_STATE_CHARS = 20;
const MAX_PROMPT_INPUT_CHARS = 600;
const MAX_TASK_INPUT_CHARS = 120;
const MAX_TOOL_INPUT_CHARS = 40;
const ELLIPSIS = "...";

const TITLE_SYSTEM_PROMPT = `You write ultra-concise live titles for an engineering agent session shown in a terminal tab and footer.
Given the user's latest prompt and optional active task titles and recent tools, return ONLY one JSON object:
{"title":"4 to 7 word action title","state":"optional 1 to 3 word phase"}
Rules:
- Start "title" with a capitalized gerund or action verb (e.g. "Fixing tile contrast on mid-gray grounds", "Auditing Pi SDK breaking changes").
- Never include file paths with home directories, secrets, quotes, markdown, or trailing punctuation.
- Keep "title" under 48 characters and "state" under 20 characters (omit "state" if nothing specific).`;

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
	if (cleaned.length <= maxChars) return cleaned;
	return cleaned.slice(0, maxChars).trim();
}

/** Sanitize and cap a single-line output so the returned string (including `...`) never exceeds `maxChars`. */
function sanitizeSingleLine(raw: string, maxChars: number): string {
	const cleaned = redactForMemoryRoute(sanitizeCallTargetText(raw))
		.replace(/```[\s\S]*?```/gu, " ")
		.replace(/`([^`]+)`/gu, "$1")
		.replace(/\[modal:[^\]]*\]/giu, " ")
		.replace(/\p{Cc}+/gu, " ")
		.replace(/^["'`#\-\s]+|["'`.\s]+$/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (cleaned.length <= maxChars) return cleaned;
	const bodyMax = Math.max(1, maxChars - ELLIPSIS.length);
	const slice = cleaned.slice(0, bodyMax);
	const boundary = slice.lastIndexOf(" ");
	const head = (boundary >= Math.floor(bodyMax * 0.55) ? slice.slice(0, boundary) : slice).trim();
	return `${head}${ELLIPSIS}`;
}

/** Clean, redact, and cap every input field before building the model prompt and dedupe key. */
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
	const cleanCurrent = input.currentTitle ? cleanFieldForModel(input.currentTitle, MAX_TITLE_CHARS) : "";

	const keyLines: string[] = [];
	if (cleanTasks.length > 0) keyLines.push(`Active tasks: ${cleanTasks.join(" | ")}`);
	if (cleanTools.length > 0) keyLines.push(`Recent tools: ${cleanTools.join(", ")}`);
	keyLines.push(`Latest prompt: ${cleanPrompt}`);

	const promptLines: string[] = [];
	if (cleanCurrent.length > 0) promptLines.push(`Current title: ${cleanCurrent}`);
	promptLines.push(...keyLines);

	return {
		userPrompt: promptLines.join("\n"),
		inputKey: keyLines.join("\n"),
	};
}

/** Deterministic, zero-LLM session title from the active task board or user prompt. */
export function fallbackSemanticTitle(prompt: string, activeTasks?: readonly string[]): SemanticSessionTitle | null {
	const taskLead = activeTasks?.find((t) => t.trim().length >= 3);
	const sourceText = taskLead ?? prompt.replace(/^\/[a-z0-9_-]+\s*/iu, "");
	const title = sanitizeSingleLine(sourceText, MAX_TITLE_CHARS);
	if (title.length < 3) return null;
	const capitalized = title.charAt(0).toUpperCase() + title.slice(1);
	return { title: capitalized, source: "fallback" };
}

function parseSemanticTitle(raw: string): SemanticSessionTitle | null {
	const match = /\{[^{}]*\}/u.exec(raw);
	if (match === null) return null;
	try {
		const parsed = JSON.parse(match[0]) as { title?: unknown; state?: unknown };
		if (typeof parsed.title !== "string") return null;
		const title = sanitizeSingleLine(parsed.title, MAX_TITLE_CHARS);
		if (title.length < 3) return null;
		const state = typeof parsed.state === "string" ? sanitizeSingleLine(parsed.state, MAX_STATE_CHARS) : "";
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
 * Returns null on any error, cancellation, or malformed JSON so the caller keeps
 * its existing title without affecting the main chat turn.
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
