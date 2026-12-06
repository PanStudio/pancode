// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Semantic session titles generated asynchronously on the `memory` role model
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
	readonly currentTitle?: string | null;
}

const MAX_TITLE_CHARS = 48;
const MAX_STATE_CHARS = 20;

const TITLE_SYSTEM_PROMPT = `You write ultra-concise live titles for an engineering agent session shown in a terminal tab and footer.
Given the user's latest prompt and optional active task titles, return ONLY one JSON object:
{"title":"4 to 7 word action title","state":"optional 1 to 3 word phase"}
Rules:
- Start "title" with a capitalized gerund or action verb (e.g. "Fixing tile contrast on mid-gray grounds", "Auditing Pi SDK breaking changes").
- Never include file paths with home directories, secrets, quotes, markdown, or trailing punctuation.
- Keep "title" under 48 characters and "state" under 20 characters (omit "state" if nothing specific).`;

function sanitizeSingleLine(raw: string, maxChars: number): string {
	const cleaned = sanitizeCallTargetText(redactForMemoryRoute(raw))
		.replace(/```[\s\S]*?```/gu, " ")
		.replace(/`([^`]+)`/gu, "$1")
		.replace(/\[modal:[^\]]*\]/giu, " ")
		.replace(/\p{Cc}+/gu, " ")
		.replace(/^["'`#\-\s]+|["'`.\s]+$/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (cleaned.length <= maxChars) return cleaned;
	const slice = cleaned.slice(0, maxChars - 1);
	const boundary = slice.lastIndexOf(" ");
	return `${(boundary >= Math.floor(maxChars * 0.55) ? slice.slice(0, boundary) : slice).trim()}...`;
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
 * Ask the background `memory` role route for a crisp 4–7 word semantic title.
 * Returns null on any error, cancellation, or malformed JSON so the caller keeps
 * its existing title without affecting the main chat turn.
 */
export async function generateSemanticSessionTitle(
	client: TaskMemoryModelClient,
	input: SemanticTitleInput,
	signal: AbortSignal,
): Promise<SemanticSessionTitle | null> {
	const lines: string[] = [];
	if (input.currentTitle) lines.push(`Current title: ${input.currentTitle}`);
	if (input.activeTasks && input.activeTasks.length > 0) {
		lines.push(`Active tasks: ${input.activeTasks.slice(0, 3).join(" | ")}`);
	}
	lines.push(`Latest prompt: ${input.prompt.slice(0, 600)}`);
	try {
		const response = await client.complete({
			purpose: "memory.classify",
			systemPrompt: TITLE_SYSTEM_PROMPT,
			userPrompt: redactForMemoryRoute(lines.join("\n")),
			maxTokens: 48,
			signal,
		});
		return parseSemanticTitle(response.text);
	} catch {
		return null;
	}
}
