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

/** Pi's Anthropic OAuth preamble, which Pi marks on its own: a fixed identity ahead of the prompt, not its install prefix. */
export const ANTHROPIC_OAUTH_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

/** The system prompt's parts in order: top-level `system` blocks (Anthropic), or system/developer messages' parts. */
function systemParts(system: unknown, messages: readonly unknown[]): unknown[] {
	const parts = [
		...(Array.isArray(system) ? system : [system]),
		...messages.flatMap((message) => (isRecord(message) && Array.isArray(message.content) ? message.content : [message])),
	];
	return parts.filter((part) => !(isRecord(part) && part.text === ANTHROPIC_OAUTH_IDENTITY));
}

export function cacheMarksOf(payload: unknown): CacheMark[] {
	if (!isRecord(payload)) return [];
	const conversation = Array.isArray(payload.messages)
		? payload.messages
		: Array.isArray(payload.input)
			? payload.input
			: [];
	const isSystem = (message: unknown): boolean => isRecord(message) && SYSTEM_ROLES.has(String(message.role));
	const system = systemParts(payload.system, conversation.filter(isSystem));
	const marks: CacheMark[] = [];
	// Named by position, since a route can mark either alone: PanCode splits the install prefix off the system prompt as
	// a marked part ahead of the rest (#423), and the prompt's own breakpoint is on its last part.
	if (system.slice(0, -1).some((part) => marked(part) > 0)) marks.push("install");
	if (marked(system.at(-1)) > 0) marks.push("system");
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
