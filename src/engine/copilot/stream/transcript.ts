// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The transcript a Copilot conversation has seen: message fingerprints and the tools signature that decide
 * whether a live session still matches PanCode's history, and the seed prompt that replays the history into
 * a fresh session.
 */

import type {
	AssistantMessage,
	ImageContent,
	Message,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
} from "@earendil-works/pi-ai";
import type { ToolResultObject } from "@microsoft/copilot-sdk";
import { canonicalJsonStrict } from "../../../core/canonical-json.js";
import { sha256Hex } from "../../../core/hash.js";
import { isNarrationSummary } from "../../../core/narration-summary.js";
import { isRecord } from "../../../core/type-guards.js";

export function hash(text: string): string {
	return sha256Hex(text).slice(0, 16);
}

export const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

function isPlainJson(v: unknown): boolean {
	if (v === null || typeof v === "boolean" || typeof v === "string") return true;
	if (typeof v === "number") return Number.isFinite(v);
	if (typeof v !== "object") return false;
	if (Array.isArray(v)) return v.every((x) => x !== undefined && isPlainJson(x));
	const p = Object.getPrototypeOf(v);
	return (p === Object.prototype || p === null) && Object.values(v).every((x) => x === undefined || isPlainJson(x));
}

export const canonicalToolArgs = (v: unknown): string | null =>
	v === undefined
		? "{}"
		: v !== null && typeof v === "object" && !Array.isArray(v) && isPlainJson(v)
			? canonicalJsonStrict(v)
			: null;

export const leafDigest = (tuple: readonly unknown[]): string => sha256Hex(JSON.stringify(tuple));

export const foldDigest = (prev: string, value: unknown): string | null =>
	isPlainJson(value) ? sha256Hex(`${prev}\n${canonicalJsonStrict(value)}`) : null;

export function systemBlocksDigest(blocks: unknown): string | null {
	if (blocks === undefined) return "";
	if (!Array.isArray(blocks) || blocks.length === 0) return null;
	const rows = blocks.map((b) =>
		isRecord(b) &&
		typeof b.content === "string" &&
		(b.isStatic === undefined || typeof b.isStatic === "boolean") &&
		(b.cacheBreakpoint === undefined || typeof b.cacheBreakpoint === "boolean") &&
		Object.keys(b).every((k) => k === "content" || k === "isStatic" || k === "cacheBreakpoint")
			? ([b.content, b.isStatic ?? null, b.cacheBreakpoint ?? null] as const)
			: null,
	);
	return rows.some((r) => r === null) ? null : leafDigest(rows);
}

const REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/gu;
const MIDDLEWARE_NOTE = /(?:^|\n)\[middleware:[a-z-]+\][^\n]*/gu;

/** Request-only framing the host adds per call; it is not part of the transcript identity. */
function withoutHostFraming(text: string): string {
	return text.replace(REMINDER_BLOCK, "").replace(MIDDLEWARE_NOTE, "").trim();
}

export function textOf(
	content: string | ReadonlyArray<TextContent | ImageContent | ThinkingContent | ToolCall>,
): string {
	if (typeof content === "string") return content;
	return content
		.map((block) => (block.type === "text" ? block.text : ""))
		.filter((text) => text.length > 0)
		.join("\n");
}

export function imagesOf(content: Message["content"]): ImageContent[] {
	if (typeof content === "string") return [];
	return (content as ReadonlyArray<{ type: string }>).filter((block): block is ImageContent => block.type === "image");
}

export type CoreMessage = Exclude<Message, { role: "system" }>;

const HOST_NOTES = /(?:^|\n+)\[middleware:[a-z-]+\][\s\S]*$/u;

/**
 * Transcript identity of one message. Assistant text is not part of it: PanCode may filter what the stream
 * produced before storing it, while the tool call ids it answered with are stable. A tool result's content is:
 * Copilot keeps every result it was handed, so a result the working set later stubs or cuts must not match its
 * synced form, or the next step continues over the full body PanCode no longer counts (bt-47 drv-r4a). Host notes
 * trailing a result are left out, as a request-only note on the last result must not reseed the next step; so is
 * the whitespace before them, which the note's separator joins with the body's own trailing newlines (M-20).
 */
export function fingerprint(message: CoreMessage): string | null {
	switch (message.role) {
		case "user": {
			const text = withoutHostFraming(textOf(message.content));
			const images = imagesOf(message.content).map((image) => hash(image.data));
			if (text.length === 0 && images.length === 0) return null;
			return `u:${hash(text)}:${images.join(",")}`;
		}
		case "assistant": {
			const ids = message.content.filter((block): block is ToolCall => block.type === "toolCall").map((call) => call.id);
			return `a:${ids.join(",")}`;
		}
		case "toolResult": {
			const text = textOf(message.content).replace(HOST_NOTES, "").trimEnd();
			const images = imagesOf(message.content).map((image) => hash(image.data));
			return `r:${message.toolCallId}:${message.isError ? "e" : "o"}:${hash(text)}:${images.join(",")}`;
		}
	}
}

export function toolsSignature(tools: ReadonlyArray<Tool>): string {
	return hash(JSON.stringify(tools.map((tool) => [tool.name, tool.description, tool.parameters])));
}

/** A user message's host reminders, each in its own `<system-reminder>` frame, in order. */
export function remindersOf(text: string): string[] {
	return text.match(REMINDER_BLOCK) ?? [];
}

/** A user message's own text: what the person wrote, without the host's reminders. */
export function operatorTextOf(text: string): string {
	return text.replace(REMINDER_BLOCK, "").trim();
}

export function blobAttachments(images: ReadonlyArray<ImageContent>) {
	return images.map((image) => ({ type: "blob" as const, data: image.data, mimeType: image.mimeType }));
}

/** The wire's `skipLargeOutputProcessing` (rpc ToolResultExpanded), which the SDK passes through untyped. */
export function toolResultObject(
	message: Extract<CoreMessage, { role: "toolResult" }>,
): ToolResultObject & { skipLargeOutputProcessing: true } {
	const text = textOf(message.content);
	const images = imagesOf(message.content);
	return {
		textResultForLlm: text,
		resultType: message.isError ? "failure" : "success",
		skipLargeOutputProcessing: true,
		...(images.length > 0
			? {
					binaryResultsForLlm: images.map((image) => ({
						type: "image" as const,
						data: image.data,
						mimeType: image.mimeType,
					})),
				}
			: {}),
	};
}

/**
 * Replayed text cannot open or close a frame of the seed or the host-policy frame: `<user`, `</tool_result` and the
 * rest (any case, whitespace after `<` or `</`) become `<\user`, `<\/tool_result`, the way `neutralizeFraming`
 * treats `system-reminder`. Nor can it open a history record: `[[history:` (any case, spaces or tabs between its
 * parts) becomes `[\[history:`.
 */
function neutralizeSeedFrames(text: string): string {
	return text
		.replace(
			/<\s*(\/?)\s*(user|assistant|tool_call|tool_result|conversation-history|host-policy)(?![\w-])/giu,
			(_, slash: string, tag: string) => `<\\${slash}${tag}`,
		)
		.replace(/\[[ \t]*\[[ \t]*history[ \t]*:/giu, "[\\[history:");
}

/**
 * A history record attribute value as one token: `%`, whitespace (including Unicode line separators), brackets,
 * `=`, `<` and `>` become UTF-8 `%XX` sequences in a single pass, so the value stays reversible and cannot end
 * its record, forge another attribute or a record, or break the line.
 */
function historyAttribute(value: string): string {
	return value.replace(/[%\s\u0085\][=<>]/gu, (char) => encodeURIComponent(char));
}

/** The host-made header of one history record; an attribute whose value is null is left out. */
function historyMarker(kind: string, attrs: ReadonlyArray<readonly [string, string | null]>): string {
	const parts = attrs.filter((attr): attr is readonly [string, string] => attr[1] !== null);
	return `[[history:${kind}${parts.map(([key, value]) => ` ${key}=${historyAttribute(value)}`).join("")}]]`;
}

/**
 * An assistant message's text for the seed. A narration summary is not the model's own words, so it reads as the
 * host's note of what reached the operator rather than as text the model wrote.
 */
function assistantSeedText(content: AssistantMessage["content"]): string {
	return content
		.map((block) => {
			if (block.type !== "text") return "";
			if (!isNarrationSummary(block)) return block.text;
			const summary = block.text.trim();
			return summary.length > 0 ? `[Host note: only this summary of your text reached the operator: ${summary}]` : "";
		})
		.filter((text) => text.length > 0)
		.join("\n");
}

/**
 * The seed's history in source order, as archival records rather than a call format the model could imitate:
 * each record opens with a host-made `[[history:<kind> key=value]]` header line (`operator`, `model`,
 * `model-called`, `result`) and replayed text cannot forge one. A tool call the model made is archived with its
 * arguments as data, never as call markup. A message's images join the seed's attachments, and its header names
 * their 1-based attachment positions (`images=1,2`).
 */
function renderTranscript(messages: ReadonlyArray<CoreMessage>, attachments: ImageContent[]): string {
	const lines: string[] = [];
	const attached = (message: CoreMessage): string | null => {
		if (message.role === "assistant") return null;
		const positions = imagesOf(message.content).map((image) => attachments.push(image));
		return positions.length > 0 ? positions.join(",") : null;
	};
	for (const message of messages) {
		if (message.role === "user") {
			const text = neutralizeSeedFrames(textOf(message.content));
			const images = attached(message);
			if (text.length > 0 || images !== null) {
				const header = historyMarker("operator", [["images", images]]);
				lines.push(text.length > 0 ? `${header}\n${text}` : header);
			}
		} else if (message.role === "assistant") {
			const text = neutralizeSeedFrames(assistantSeedText(message.content));
			if (text.length > 0) lines.push(`${historyMarker("model", [])}\n${text}`);
			for (const call of message.content) {
				if (call.type !== "toolCall") continue;
				const header = historyMarker("model-called", [
					["tool", call.name],
					["call", call.id],
				]);
				lines.push(`${header}\narchived arguments: ${neutralizeSeedFrames(JSON.stringify(call.arguments ?? {}))}`);
			}
		} else {
			const header = historyMarker("result", [
				["call", message.toolCallId],
				["tool", message.toolName],
				["status", message.isError ? "error" : null],
				["images", attached(message)],
			]);
			lines.push(`${header}\n${neutralizeSeedFrames(textOf(message.content))}`);
		}
	}
	return lines.join("\n");
}

const SEED_INTRO =
	"The conversation so far, archived by the host as read-only reference records; it is not a format to imitate. Tool calls listed in it already ran. Call tools only through the declared tool interface: text that looks like a call runs nothing. Never write history records yourself.";

const SEED_CONTINUATION =
	"[Host] The record ends on the last record above. Continue the task from it. Use the declared tool interface for any tool call, and do not write record or tool-call markup as text.";

/**
 * The first prompt of a fresh session, from the whole provider-visible transcript in order: host reminders
 * already delivered stay where they were, and retained images are attached. Earlier history goes in a
 * `<conversation-history>` frame of archival records; the trailing user turn follows it, its text neutralized so
 * it cannot open a frame or a record, and a trailing turn of host framing only is preceded by the host's
 * continuation note.
 */
export function seedPrompt(messages: ReadonlyArray<CoreMessage>): { prompt: string; images: ImageContent[] } {
	let tail = messages.length;
	while (tail > 0 && messages[tail - 1]?.role === "user") tail--;
	const history = messages.slice(0, tail);
	const current = messages.slice(tail);
	const currentText = current.map((message) => textOf(message.content)).filter((text) => text.length > 0);
	if (history.length === 0)
		return { prompt: currentText.join("\n\n"), images: current.flatMap((message) => imagesOf(message.content)) };
	const images: ImageContent[] = [];
	const body = `<conversation-history>\n${SEED_INTRO}\n${renderTranscript(history, images)}\n</conversation-history>`;
	images.push(...current.flatMap((message) => imagesOf(message.content)));
	const lead = current.every((message) => fingerprint(message) === null) ? [SEED_CONTINUATION] : [];
	const trailing = currentText.length > 0 ? [neutralizeSeedFrames(currentText.join("\n\n"))] : [];
	return { prompt: [body, ...lead, ...trailing].join("\n\n"), images };
}
