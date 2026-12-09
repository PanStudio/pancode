// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isRecord } from "../type-guards.js";

/**
 * The cache breakpoints a main call's request carried, in prefix order: the install prefix split off the system prompt,
 * the end of the system prompt, the end of the tool schemas, and the rolling mark on the conversation's last message.
 * Read off the body the provider was handed, so a route that marks nothing (automatic prefix caching) carries none.
 * The context board draws them and Panos's live cache audit reads them from `call.settled`.
 */
export const CACHE_MARKS = ["install", "system", "tools", "turn"] as const;
export type CacheMark = (typeof CACHE_MARKS)[number];

/** Anthropic and Anthropic-format chat completions mark `cache_control`; Responses marks `prompt_cache_breakpoint`. */
function marked(value: unknown): number {
	if (Array.isArray(value)) return value.reduce((total: number, child) => total + marked(child), 0);
	if (!isRecord(value)) return 0;
	// A schema or tool input can name cache_control without placing a breakpoint (#423): only blocks and content count.
	const own = Number(Object.hasOwn(value, "cache_control") || Object.hasOwn(value, "prompt_cache_breakpoint"));
	return own + marked(value.content);
}

const SYSTEM_ROLES = new Set(["system", "developer"]);

export function cacheMarksOf(payload: unknown): CacheMark[] {
	if (!isRecord(payload)) return [];
	const conversation = Array.isArray(payload.messages)
		? payload.messages
		: Array.isArray(payload.input)
			? payload.input
			: [];
	const isSystem = (message: unknown): boolean => isRecord(message) && SYSTEM_ROLES.has(String(message.role));
	// The system prompt is a top-level field (Anthropic) or the leading system/developer messages (chat, Responses).
	const system = marked(payload.system) + marked(conversation.filter(isSystem));
	const marks: CacheMark[] = [];
	// PanCode splits the install prefix off the system prompt as its own marked part (#423): a second system mark.
	if (system >= 2) marks.push("install");
	if (system >= 1) marks.push("system");
	if (marked(payload.tools) > 0) marks.push("tools");
	if (marked(conversation.filter((message) => !isSystem(message))) > 0) marks.push("turn");
	return marks;
}

const STAMP = "pancodeCacheMarks";

/** Stamp the marks on the call's terminal message, which carries them to `call.settled` and the transcript. */
export function stampCacheMarks(message: unknown, marks: readonly CacheMark[]): void {
	if (!isRecord(message) || !Object.isExtensible(message)) return;
	message[STAMP] = [...marks];
}

/** The marks a terminal message carries; absent when its call was no main call or sent no request. */
export function cacheMarksFact(message: unknown): { cacheMarks?: CacheMark[] } {
	const value = isRecord(message) ? message[STAMP] : undefined;
	if (!Array.isArray(value)) return {};
	return { cacheMarks: CACHE_MARKS.filter((mark) => value.includes(mark)) };
}
