// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A session transcript as a file a person can read without a terminal.
 *
 * The terminal's `/export` renders through its chat panel and converts the
 * panel's ANSI frame, which a host with no terminal cannot do. This renderer
 * reads the ledger directly: the active branch the session is on (issue #107,
 * #109), each request, reply, tool call and result, compaction summaries and
 * handoff records, in order. Reasoning is summarized as present rather than
 * copied, since it is not part of the answer. Everything is escaped; the HTML
 * carries no script and loads nothing.
 */

import { join, relative, resolve } from "node:path";
import { assistantModelLabel } from "../../core/assistant-model.js";
import type { OutputStyle } from "../../core/defaults.js";
import { clockLocal, dateLocal } from "../../core/format-time.js";
import { pageColorVars } from "../../core/page-palette.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { ensureProjectIgnore } from "../../core/project-ignore.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { ToolNames } from "../../core/tool-names.js";
import { expandChainMessages } from "../../core/tool-surface.js";
import { selfSentHeading } from "../../core/turn-origin.js";
import { isRecord } from "../../core/type-guards.js";
import { type DiffDocument, fromPlainTextDiff } from "../../core/views/diff-model.js";
import { projectDiff, renderDiffViewModelPlain } from "../../core/views/diff-presentation.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import { hideEchoedSecrets, hideFileSecrets } from "../../tools/diff-engine/keyed-secrets.js";
import { displayToolCall } from "../../tools/gateway-display.js";
import type { MessageEntry, SessionEntry } from "./entries.js";
import { HANDOFF_NOTE_CUSTOM_TYPE, HANDOFF_SEED_CUSTOM_TYPE, isHandoffNoteData, isHandoffSeedData } from "./handoff.js";
import { filterEntriesToActivePath } from "./tree/active-path.js";

const MAX_ARGS_CHARS = 4000;
const MAX_RESULT_CHARS = 8000;
const DEFAULT_DIFF_OUTPUT_DETAIL: OutputStyle = "standard";
const DEFAULT_DIFF_WIDTH = 100;
const FILE_CHANGE_TOOLS: ReadonlySet<string> = new Set([ToolNames.Write, ToolNames.Edit]);

interface TranscriptDiffOptions {
	outputDetail?: OutputStyle;
	diffWidth?: number;
}

type TranscriptBlock =
	/** `heading` is set on a message PanCode sent by itself, which is not one of the person's requests. */
	| { kind: "request"; text: string; at: string; heading?: string }
	| { kind: "response"; text: string; reasoning: boolean; model: string | null }
	/** `changed` is the file a `write` or `edit` call named, as the call named it. */
	| { kind: "tool"; name: string; args: string; viaGateway: boolean; changed: string | null }
	| { kind: "result"; name: string; text: string; failed: boolean; viaGateway: boolean }
	| { kind: "note"; title: string; text: string };

interface TranscriptExportInput {
	sessionId: string;
	/** ISO instant, the machine-readable half of when the export ran. */
	exportedAt: string;
	entries: ReadonlyArray<SessionEntry>;
	/** The leaf the session is on; null replays the whole file. */
	leafTurnId: string | null;
}

function clip(text: string, max: number, cut = 0): string {
	return text.length <= max ? text : `${text.slice(0, max)}\n… ${text.length - max + cut} more characters`;
}

const charsIn = (value: unknown): number =>
	typeof value === "string"
		? value.length
		: value !== null && typeof value === "object"
			? Object.values(value).reduce((sum: number, item) => sum + charsIn(item), 0)
			: 0;

const shownArgs = new WeakMap<object, string>();
/** A call's arguments without the secrets it writes into a file. An attached terminal reads every call again on each change. */
function argsText(args: object): string {
	let text = shownArgs.get(args);
	if (text === undefined) {
		const safe = hideFileSecrets(args, MAX_ARGS_CHARS);
		text = clip(JSON.stringify(safe, null, 2), MAX_ARGS_CHARS, charsIn(args) - charsIn(safe));
		shownArgs.set(args, text);
	}
	return text;
}

function messageText(entry: MessageEntry): { text: string; reasoning: boolean } {
	const payload = entry.payload;
	if (typeof payload === "string") return { text: payload, reasoning: false };
	if (!isRecord(payload)) return { text: "", reasoning: false };
	const typed = payload.displayText ?? payload.operatorText;
	if (entry.role === "user" && typeof typed === "string") return { text: typed, reasoning: false };
	let reasoning = false;
	if (Array.isArray(payload.content) && payload.content.length > 0) {
		const parts: string[] = [];
		for (const block of payload.content) {
			if (!isRecord(block)) continue;
			if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
			if (block.type === "thinking") reasoning = true;
		}
		return { text: parts.join("\n\n"), reasoning };
	}
	return { text: typeof payload.text === "string" ? payload.text : "", reasoning };
}

function explicitResultText(result: unknown): string | null {
	if (typeof result === "string") return result;
	if (isRecord(result) && Array.isArray(result.content)) {
		return result.content
			.flatMap((block) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []))
			.join("\n");
	}
	if (isRecord(result) && typeof result.output === "string") return result.output;
	return null;
}

function resultText(result: unknown): string {
	const explicit = explicitResultText(result);
	if (explicit !== null) return hideEchoedSecrets(explicit);
	return result === undefined ? "" : JSON.stringify(result, null, 2);
}

function isDiffBody(value: unknown): boolean {
	if (!isRecord(value) || typeof value.kind !== "string") return false;
	switch (value.kind) {
		case "code":
			return Array.isArray(value.rows);
		case "prose":
			return Array.isArray(value.blocks);
		case "structured":
			return Array.isArray(value.entries);
		case "table":
			return Array.isArray(value.headers) && Array.isArray(value.rows);
		case "fallback":
			return value.rows === undefined || Array.isArray(value.rows);
		default:
			return false;
	}
}

function isDiffDocument(value: unknown): value is DiffDocument {
	return (
		isRecord(value) &&
		value.version === 1 &&
		typeof value.kind === "string" &&
		isRecord(value.summary) &&
		typeof value.summary.addedLines === "number" &&
		Number.isFinite(value.summary.addedLines) &&
		typeof value.summary.removedLines === "number" &&
		Number.isFinite(value.summary.removedLines) &&
		isDiffBody(value.body)
	);
}

function extractLegacyPlainDiff(result: unknown): DiffDocument | null {
	if (!isRecord(result) || !isRecord(result.details)) return null;
	if (typeof result.details.diff === "string" && result.details.diff.length > 0) {
		return fromPlainTextDiff(redactSecretString(result.details.diff));
	}
	return null;
}

function renderDiffSafely(doc: DiffDocument, outputDetail: OutputStyle, diffWidth: number): string | null {
	try {
		const view = projectDiff(doc, outputDetail);
		const rendered = renderDiffViewModelPlain(view, diffWidth).join("\n");
		return rendered.length > 0 ? rendered : null;
	} catch {
		// Persisted JSONL may hold malformed diffDoc rows or shapes inside an otherwise
		// valid body array; degrade safely to legacy details.diff or plain result text so
		// session show, session export, session prompts, and attach-host never abort.
		return null;
	}
}

function stripEmbeddedUnifiedDiff(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		const isBanner =
			/^={10,}$/u.test(line) && (lines[i + 1] ?? "").startsWith("--- ") && (lines[i + 2] ?? "").startsWith("+++ ");
		const isHeader =
			line.startsWith("--- ") && (lines[i + 1] ?? "").startsWith("+++ ") && (lines[i + 2] ?? "").startsWith("@@ ");
		if (isBanner || isHeader) {
			i += isBanner ? 3 : 2;
			while (i < lines.length) {
				const cur = lines[i] ?? "";
				if (
					cur.startsWith("@@ ") ||
					cur.startsWith("+") ||
					cur.startsWith("-") ||
					cur.startsWith(" ") ||
					cur.startsWith("\\ No newline")
				) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		out.push(line);
		i += 1;
	}
	return out.join("\n").replace(/\n{3,}/gu, "\n\n");
}

function formatToolResultBody(result: unknown, outputDetail: OutputStyle, diffWidth: number): string {
	let renderedDiff: string | null = null;
	if (isRecord(result) && isRecord(result.details) && isDiffDocument(result.details.diffDoc)) {
		renderedDiff = renderDiffSafely(result.details.diffDoc, outputDetail, diffWidth);
	}
	if (renderedDiff === null) {
		const legacyDoc = extractLegacyPlainDiff(result);
		if (legacyDoc !== null) {
			renderedDiff = renderDiffSafely(legacyDoc, outputDetail, diffWidth);
		}
	}
	if (renderedDiff === null) return resultText(result);
	const statusText = explicitResultText(result);
	const trimmedStatus = statusText !== null ? stripEmbeddedUnifiedDiff(statusText).trim() : "";
	return trimmedStatus.length > 0 ? `${trimmedStatus}\n\n${renderedDiff}` : renderedDiff;
}

/**
 * The branch the session is on, as blocks a renderer lays out. A gateway
 * op=call reads as the capability it ran, marked as reached through the
 * gateway, and a chain's settled steps follow its aggregate result as their own
 * call and result. The ledger keeps the wire record; only the reading changes.
 */
export function transcriptBlocks(
	input: TranscriptExportInput,
	options?: TranscriptDiffOptions,
): {
	blocks: TranscriptBlock[];
	keys: string[];
	turns: number;
} {
	const outputDetail = options?.outputDetail ?? DEFAULT_DIFF_OUTPUT_DETAIL;
	const diffWidth = options?.diffWidth ?? DEFAULT_DIFF_WIDTH;
	const blocks: TranscriptBlock[] = [];
	const keys: string[] = [];
	let turns = 0;
	const seenKeys = new Map<string, number>();
	const nextKey = (base: string): string => {
		const count = seenKeys.get(base) ?? 0;
		seenKeys.set(base, count + 1);
		return count === 0 ? base : `${base}#${count}`;
	};
	const insertBlock = (block: TranscriptBlock, baseKey: string, after?: TranscriptBlock): void => {
		const key = nextKey(baseKey);
		const at = after === undefined ? -1 : blocks.lastIndexOf(after);
		if (at < 0) {
			blocks.push(block);
			keys.push(key);
		} else {
			blocks.splice(at + 1, 0, block);
			keys.splice(at + 1, 0, key);
		}
	};
	// A refused capability's result carries no capability name of its own, so
	// a result takes the name its call was shown under.
	const shownCalls = new Map<string, { name: string; viaGateway: boolean }>();
	// The last block of each shown call, so a parallel call's result lands under its own call rather than in the
	// order the results completed (row 362).
	const callTail = new Map<string, TranscriptBlock>();
	const branch = filterEntriesToActivePath(input.entries, input.leafTurnId ?? undefined);
	const recorded = new Set<SessionEntry>(branch);
	for (const entry of expandChainMessages(branch)) {
		if (entry.kind === "compactionSummary") {
			insertBlock(
				{ kind: "note", title: "Earlier turns were compacted", text: entry.summary },
				`${entry.turnId}:compaction`,
			);
			continue;
		}
		if (entry.kind === "custom") {
			const custom = entry as SessionEntry & { customType?: string; data?: unknown };
			if (custom.customType === HANDOFF_SEED_CUSTOM_TYPE && isHandoffSeedData(custom.data))
				insertBlock(
					{
						kind: "note",
						title: `Handed off from session ${custom.data.fromSessionId}`,
						text: custom.data.document,
					},
					`${entry.turnId}:handoff-seed`,
				);
			if (custom.customType === HANDOFF_NOTE_CUSTOM_TYPE && isHandoffNoteData(custom.data))
				insertBlock(
					{
						kind: "note",
						title: "Handed off",
						text: `The work continued in session ${custom.data.toSessionId}: ${custom.data.goal}`,
					},
					`${entry.turnId}:handoff-note`,
				);
			continue;
		}
		if (entry.kind === "modelChange") {
			insertBlock(
				{
					kind: "note",
					title: "Model changed",
					text: `${entry.connection ? `${entry.connection} · ` : ""}${entry.provider} · ${entry.modelId}`,
				},
				`${entry.turnId}:model`,
			);
			continue;
		}
		if (entry.kind !== "message") continue;
		const payload = isRecord(entry.payload) ? entry.payload : null;
		if (entry.role === "user") {
			// Middleware continuations are provider context, not the operator's words.
			if (payload?.synthetic === true) continue;
			const heading = selfSentHeading(typeof payload?.origin === "string" ? payload.origin : undefined);
			if (heading === undefined) turns += 1;
			insertBlock(
				{
					kind: "request",
					text: messageText(entry).text,
					at: entry.timestamp,
					...(heading === undefined ? {} : { heading }),
				},
				`${entry.turnId}:request`,
			);
			continue;
		}
		if (entry.role === "assistant") {
			const { text, reasoning } = messageText(entry);
			const model = assistantModelLabel(entry.payload);
			if (text.trim().length > 0 || reasoning || model !== null)
				insertBlock({ kind: "response", text, reasoning, model }, `${entry.turnId}:response`);
			continue;
		}
		const toolCallId = typeof payload?.toolCallId === "string" ? payload.toolCallId : null;
		// An entry the ledger never recorded is a chain step expanded after its aggregate.
		const chainStep = !recorded.has(entry);
		if (entry.role === "tool_call") {
			const wireName =
				typeof payload?.name === "string"
					? payload.name
					: typeof payload?.toolName === "string"
						? payload.toolName
						: "tool";
			const call = displayToolCall(wireName, payload?.args);
			const shown = { name: call.toolName, viaGateway: call.viaGateway || chainStep };
			const callArgs = call.viaGateway ? call.args : payload?.args;
			const block: TranscriptBlock = {
				kind: "tool",
				...shown,
				args: argsText(isRecord(callArgs) ? callArgs : {}),
				changed:
					FILE_CHANGE_TOOLS.has(call.toolName) && isRecord(callArgs) && typeof callArgs.path === "string"
						? callArgs.path
						: null,
			};
			if (toolCallId !== null) {
				shownCalls.set(toolCallId, shown);
				callTail.set(toolCallId, block);
			}
			insertBlock(block, chainStep ? `${entry.turnId}:chain-tool:${toolCallId ?? ""}` : `${entry.turnId}:tool`);
			continue;
		}
		if (entry.role === "tool_result") {
			const result = isRecord(payload?.result) ? payload.result : undefined;
			const wireName = typeof payload?.toolName === "string" ? payload.toolName : "tool";
			const call = displayToolCall(wireName, undefined, result?.details);
			const shown = (toolCallId === null ? undefined : shownCalls.get(toolCallId)) ?? {
				name: call.toolName,
				viaGateway: call.viaGateway || chainStep,
			};
			const failed = payload?.isError === true || payload?.outcome === "error" || payload?.outcome === "blocked";
			const block: TranscriptBlock = {
				kind: "result",
				...shown,
				text: clip(formatToolResultBody(payload?.result, outputDetail, diffWidth), MAX_RESULT_CHARS),
				failed,
			};
			const tail = toolCallId === null ? undefined : callTail.get(toolCallId);
			insertBlock(block, chainStep ? `${entry.turnId}:chain-result:${toolCallId ?? ""}` : `${entry.turnId}:result`, tail);
			if (toolCallId !== null) callTail.set(toolCallId, block);
		}
	}
	return { blocks, keys, turns };
}

function longestBacktickRun(text: string): number {
	let longest = 0;
	for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
	return longest;
}

function fenced(text: string, info = ""): string {
	const fence = "`".repeat(Math.max(3, longestBacktickRun(text) + 1));
	return `${fence}${info}\n${text}\n${fence}`;
}

export function renderTranscriptMarkdown(
	input: TranscriptExportInput,
	options?: TranscriptDiffOptions,
): { text: string; turns: number } {
	const { blocks, turns } = transcriptBlocks(input, options);
	const lines = [`# PanCode session ${input.sessionId}`, "", `Exported ${input.exportedAt}`, ""];
	for (const block of blocks) {
		if (block.kind === "request") lines.push(`## ${block.heading ?? "Request"}`, "", fenced(block.text, "text"), "");
		if (block.kind === "response") {
			lines.push("## PanCode", "");
			if (block.model !== null) lines.push(fenced(`Model: ${block.model}`, "text"), "");
			if (block.reasoning) lines.push("_Reasoning was reported for this reply and is not included._", "");
			if (block.text.trim().length > 0) lines.push(block.text, "");
		}
		const via = (block.kind === "tool" || block.kind === "result") && block.viaGateway ? " via gateway" : "";
		if (block.kind === "tool") lines.push(`**Tool call:** \`${block.name}\`${via}`, "", fenced(block.args, "json"), "");
		if (block.kind === "result")
			lines.push(`**${block.failed ? "Failed" : "Result"}:** \`${block.name}\`${via}`, "", fenced(block.text, "text"), "");
		if (block.kind === "note") lines.push(`> **${block.title}**`, "", fenced(block.text, "text"), "");
	}
	return { text: `${lines.join("\n")}\n`, turns };
}

interface PromptListSession {
	sessionId: string;
	name: string | null;
	entries: ReadonlyArray<SessionEntry>;
	/** The leaf the session is on; null replays the whole file. */
	leafTurnId: string | null;
}

/** The operator's calendar date, `YYYY-MM-DD`, honoring `process.env.TZ`. */
function localDate(at: Date): string {
	return dateLocal(at);
}

function localMinute(iso: string): string {
	if (!Number.isFinite(Date.parse(iso))) return iso;
	return `${dateLocal(iso)} ${clockLocal(iso).slice(0, 5)}`;
}

/**
 * The operator's own requests on each session's active branch, numbered across sessions so an appendix can cite
 * "P7": when it was asked, the model that answered and the files that turn wrote or edited. Replies, tool output and
 * reasoning stay out, which is what a project deliverable or a review of how work was steered needs. A path inside
 * `cwd` shows relative to it, so the file carries no home directory.
 */
function renderPromptList(input: { exportedAt: string; cwd: string; sessions: ReadonlyArray<PromptListSession> }): {
	text: string;
	prompts: number;
	sessions: number;
} {
	const body: string[] = [];
	let prompts = 0;
	let sessions = 0;
	for (const session of input.sessions) {
		const { blocks } = transcriptBlocks({
			sessionId: session.sessionId,
			exportedAt: input.exportedAt,
			entries: session.entries,
			leafTurnId: session.leafTurnId,
		});
		const requests = blocks.flatMap((block) => (block.kind === "request" && block.heading === undefined ? [block] : []));
		if (requests.length === 0) continue;
		sessions += 1;
		body.push(`## Session ${session.name ?? session.sessionId} · ${localMinute(requests[0]?.at ?? "").slice(0, 10)}`, "");
		for (let index = 0; index < blocks.length; index += 1) {
			const block = blocks[index];
			if (block?.kind !== "request" || block.heading !== undefined) continue;
			prompts += 1;
			let model: string | null = null;
			const changed = new Set<string>();
			for (let next = index + 1; next < blocks.length && blocks[next]?.kind !== "request"; next += 1) {
				const later = blocks[next];
				if (later?.kind === "response" && model === null) model = later.model;
				if (later?.kind === "tool" && later.changed !== null) {
					const shown = relative(input.cwd, resolve(input.cwd, later.changed));
					changed.add(relativePathEscapes(shown) ? later.changed : shown);
				}
			}
			body.push(`### P${prompts} · ${localMinute(block.at)}${model === null ? "" : ` · ${model}`}`, "");
			body.push(fenced(block.text, "text"), "");
			if (changed.size > 0) body.push(`Files changed: ${[...changed].map((path) => `\`${path}\``).join(", ")}`, "");
		}
	}
	const header = [
		"# PanCode prompts",
		"",
		`Exported ${input.exportedAt} · ${prompts} ${prompts === 1 ? "prompt" : "prompts"} from ${sessions} ${sessions === 1 ? "session" : "sessions"}`,
		"",
	];
	return { text: `${[...header, ...body].join("\n")}\n`, prompts, sessions };
}

/**
 * `/export --prompts` and `pancode session prompts`: write {@link renderPromptList} where a transcript export goes,
 * `.pancode/exports/`, unless a path is named. One session names the file after itself; several share the day.
 */
export function writePromptExport(input: {
	sessions: ReadonlyArray<PromptListSession>;
	cwd: string;
	path?: string;
	now?: () => Date;
}): { level: "success" | "error"; text: string; path: string | null; prompts: number } {
	const only = input.sessions.length === 1 ? input.sessions[0] : undefined;
	if (input.sessions.length === 0) return { level: "error", text: "no session to export", path: null, prompts: 0 };
	const exportedAt = input.now?.() ?? new Date();
	const requested = input.path?.trim() ?? "";
	const projectRoot = requested.length === 0 ? pancodeProjectRoot(input.cwd, "exports") : null;
	const filename = only
		? `${only.sessionId}-${localDate(exportedAt)}-prompts.md`
		: `prompts-${localDate(exportedAt)}.md`;
	const target =
		projectRoot !== null ? join(projectRoot, ".pancode", "exports", filename) : resolve(input.cwd, requested);
	const rendered = renderPromptList({ exportedAt: exportedAt.toISOString(), cwd: input.cwd, sessions: input.sessions });
	if (projectRoot !== null) ensureProjectIgnore(projectRoot);
	// Prompts are as private as the session files they come from.
	safeResourceWrite(target, rendered.text, { encoding: "utf8", mode: 0o600 });
	const shown = relative(input.cwd, target);
	return {
		level: "success",
		text: `wrote ${rendered.prompts} ${rendered.prompts === 1 ? "prompt" : "prompts"} from ${rendered.sessions} ${
			rendered.sessions === 1 ? "session" : "sessions"
		} to ${relativePathEscapes(shown) ? target : shown}`,
		path: target,
		prompts: rendered.prompts,
	};
}

const escapeHtml = (text: string): string =>
	text.replace(/[&<>"']/g, (character) =>
		character === "&"
			? "&amp;"
			: character === "<"
				? "&lt;"
				: character === ">"
					? "&gt;"
					: character === '"'
						? "&quot;"
						: "&#39;",
	);

const TRANSCRIPT_COLORS = {
	paper: "ground",
	ink: "ink",
	muted: "muted",
	line: "line",
	well: "well",
	fail: "alert",
} as const;

const HTML_STYLE = `
:root{color-scheme:light dark;${pageColorVars(TRANSCRIPT_COLORS, "light")}}
@media (prefers-color-scheme:dark){:root{${pageColorVars(TRANSCRIPT_COLORS, "dark")}}}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main,header{max-width:52rem;margin:0 auto;padding:1.5rem 1rem}
header{border-bottom:1px solid var(--line)}
h1{font-size:1.4rem;margin:0 0 .25rem}h2{font-size:1rem;margin:1.5rem 0 .5rem}
.meta,.note-title,.tool-name{color:var(--muted);font-size:.85rem}
pre{background:var(--well);border:1px solid var(--line);border-radius:6px;padding:.75rem;overflow-x:auto;white-space:pre-wrap;font:13px/1.45 ui-monospace,"Cascadia Code",Consolas,monospace}
.request{background:var(--well);border-radius:10px;padding:.75rem 1rem;white-space:pre-wrap}
.response{white-space:pre-wrap}.failed{color:var(--fail)}
details{margin:.5rem 0}summary{cursor:pointer;color:var(--muted);font-size:.9rem}
`;

function renderTranscriptHtml(
	input: TranscriptExportInput,
	options?: TranscriptDiffOptions,
): { text: string; turns: number } {
	const { blocks, turns } = transcriptBlocks(input, options);
	const body: string[] = [];
	for (const block of blocks) {
		if (block.kind === "request")
			body.push(`<h2>${escapeHtml(block.heading ?? "Request")}</h2><div class="request">${escapeHtml(block.text)}</div>`);
		if (block.kind === "response") {
			body.push("<h2>PanCode</h2>");
			if (block.model !== null) body.push(`<p class="meta">Model: ${escapeHtml(block.model)}</p>`);
			if (block.reasoning) body.push('<p class="meta">Reasoning was reported for this reply and is not included.</p>');
			if (block.text.trim().length > 0) body.push(`<div class="response">${escapeHtml(block.text)}</div>`);
		}
		const via =
			(block.kind === "tool" || block.kind === "result") && block.viaGateway
				? ' <span class="tool-name">via gateway</span>'
				: "";
		if (block.kind === "tool")
			body.push(
				`<details><summary>Tool call · <span class="tool-name">${escapeHtml(block.name)}</span>${via}</summary><pre>${escapeHtml(block.args)}</pre></details>`,
			);
		if (block.kind === "result")
			body.push(
				`<details${block.failed ? " open" : ""}><summary class="${block.failed ? "failed" : ""}">${block.failed ? "Failed" : "Result"} · <span class="tool-name">${escapeHtml(block.name)}</span>${via}</summary><pre>${escapeHtml(block.text)}</pre></details>`,
			);
		if (block.kind === "note")
			body.push(`<p class="note-title">${escapeHtml(block.title)}</p><pre>${escapeHtml(block.text)}</pre>`);
	}
	const title = `PanCode session ${escapeHtml(input.sessionId)}`;
	const text = [
		"<!doctype html>",
		'<html lang="en">',
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		`<title>${title}</title>`,
		`<style>${HTML_STYLE}</style>`,
		`<header><h1>${title}</h1><p class="meta">Exported ${escapeHtml(input.exportedAt)} · ${turns} ${turns === 1 ? "request" : "requests"}</p></header>`,
		`<main>${body.join("\n")}</main>`,
		"</html>",
		"",
	].join("\n");
	return { text, turns };
}

/**
 * `/export` for a host with no terminal: render the branch the session is on
 * and write it where the terminal writes it, `.pancode/exports/<id>-<date>.html`
 * unless a path is named, and Markdown when that path ends in `.md`. The date
 * is the operator's calendar date; the file carries the ISO instant.
 */
export function writeTranscriptExport(input: {
	sessionId: string | null;
	leafTurnId: (sessionId: string) => string | null;
	readEntries: (sessionId: string) => ReadonlyArray<SessionEntry>;
	cwd: string;
	path?: string;
	/** `session export --format`: wins over the path's extension and names the default file's extension. */
	format?: "md" | "html";
	outputDetail?: OutputStyle;
	diffWidth?: number;
	now?: () => Date;
}): { level: "success" | "error"; text: string } {
	const { sessionId } = input;
	if (sessionId === null) return { level: "error", text: "no active session to export" };
	const exportedAt = input.now?.() ?? new Date();
	const date = localDate(exportedAt);
	const requested = input.path?.trim() ?? "";
	const projectRoot = requested.length === 0 ? pancodeProjectRoot(input.cwd, "exports") : null;
	const target =
		projectRoot !== null
			? join(projectRoot, ".pancode", "exports", `${sessionId}-${date}.${input.format ?? "html"}`)
			: resolve(input.cwd, requested);
	const source = {
		sessionId,
		exportedAt: exportedAt.toISOString(),
		entries: input.readEntries(sessionId),
		leafTurnId: input.leafTurnId(sessionId),
	};
	const diffOptions: TranscriptDiffOptions = {
		...(input.outputDetail !== undefined ? { outputDetail: input.outputDetail } : {}),
		...(input.diffWidth !== undefined ? { diffWidth: input.diffWidth } : {}),
	};
	const markdown = input.format !== undefined ? input.format === "md" : target.toLowerCase().endsWith(".md");
	const rendered = markdown ? renderTranscriptMarkdown(source, diffOptions) : renderTranscriptHtml(source, diffOptions);
	if (projectRoot !== null) ensureProjectIgnore(projectRoot);
	// A transcript is as private as the session file it copies.
	safeResourceWrite(target, rendered.text, { encoding: "utf8", mode: 0o600 });
	const shown = relative(input.cwd, target);
	return {
		level: "success",
		text: `wrote ${rendered.turns} ${rendered.turns === 1 ? "request" : "requests"} to ${
			relativePathEscapes(shown) ? target : shown
		}`,
	};
}
