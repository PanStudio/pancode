// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared write-only operator clipboard seam for copying suggested commands.
 *
 * Recording suggested commands from transcript prose, notices, command output, or approval cards is
 * strictly passive: nothing in this module copies automatically, reads the clipboard, or executes a
 * command. Only an explicit operator input handler calls `copy` or `copyLatest`.
 */

import { GLYPH } from "../core/glyphs.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import { stripTerminalSequences } from "../engine/tui.js";
import { redactToolArgs } from "../lib/secrets/redaction.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";

/** Write-only clipboard writer matching `src/engine/clipboard.ts` (`true` or a user-facing fallback). */
export type ClipboardCopyWriter = (text: string) => Promise<boolean | string>;

export type SuggestedCommandSource = "assistant" | "notice" | "approval" | "command-output";

export interface SuggestedCommandEntry {
	readonly command: string;
	readonly source: SuggestedCommandSource;
}

export interface SuggestedCommandClipboard {
	/** Passively record a structured command without writing the clipboard. */
	record(command: string, source: SuggestedCommandSource): SuggestedCommandEntry | null;
	/** Passively scan operator-visible text for a suggested command without writing the clipboard. */
	observeText(text: string, source: SuggestedCommandSource): SuggestedCommandEntry | null;
	/** Most recently observed suggested command, if any. */
	latest(): SuggestedCommandEntry | null;
	/** Write `command` to the system clipboard in response to an explicit operator action. */
	copy(command: string, options?: { onStatus?: (message: string) => void }): Promise<boolean | string>;
	/** Write the latest observed suggested command to the system clipboard on explicit operator action. */
	copyLatest(): Promise<boolean | string | null>;
}

/** Notice key used for clipboard confirmation/fallback alerts so they are never re-recorded as suggestions. */
export const CLIPBOARD_NOTICE_KEY = "clipboard:copy";

const SHELL_FENCE_LANGS = new Set([
	"bash",
	"sh",
	"shell",
	"zsh",
	"fish",
	"console",
	"pwsh",
	"powershell",
	"cmd",
	"bat",
]);

/** Words that follow lowercase `pancode` in English prose rather than naming a CLI subcommand. */
const PANCODE_PROSE_STOPWORDS = new Set([
	"already",
	"always",
	"and",
	"blocked",
	"can",
	"cannot",
	"could",
	"did",
	"does",
	"failed",
	"found",
	"has",
	"have",
	"in",
	"is",
	"keeps",
	"may",
	"must",
	"needs",
	"never",
	"now",
	"on",
	"only",
	"or",
	"reads",
	"runs",
	"saved",
	"should",
	"still",
	"to",
	"uses",
	"wants",
	"was",
	"will",
	"with",
	"writes",
]);

/** Truncation suffix added by `describeCallTarget`; never copy a truncated shell string. */
const CUT_MARK = /\s(?:\u2026|\.\.\.) \+\d+ more characters(?:, .*)?$/u;
const SHELL_FIELD_PART = /^[\w.-]+=/u;
const INTERNAL_SLASH_COMMAND = /^\/[a-z][a-z0-9-]*(?:\s|$)/iu;

function hasDisallowedControlChars(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) return true;
	}
	return false;
}
const MAX_INLINE_COMMAND_CHARS = 1_000;
const NOTICE_PREVIEW_MAX_CHARS = 72;

const SUGGESTED_BACKTICK_RE =
	/(?:(?:\b(?:run|use|execute|try|re-?run|install with|join with|attach with|resume with)\b|(?:run|attach|resume|join with|command)\s*:)\s*)`([^`\r\n]+)`/giu;
const PANCODE_BACKTICK_RE = /`(pancode[ \t]+[^`\r\n]+)`/gu;
const PANCODE_UNQUOTED_RE =
	/\bpancode[ \t]+([a-z][a-z0-9-]*(?:[ \t]+(?:--?[a-z0-9][a-z0-9=._/-]*|[^\s`'".,;!?()]+))*)/gu;
const TRAILING_PROSE_RE =
	/[ \t]+(?:from[ \t]+(?:a|your|another)[ \t]+shell\b|to[ \t]+[a-z]+\b|prints?[ \t]+it\b|in[ \t]+(?:a|your|another)[ \t]+(?:terminal|shell)\b|and[ \t]+|or[ \t]+|before[ \t]+|after[ \t]+|first\b|instead\b).*$/iu;

/** Single shared write-only system clipboard adapter backed by `src/engine/clipboard.ts`. */
export function createTerminalClipboardCopy(writeOsc52: (sequence: string) => void): ClipboardCopyWriter {
	return (text) =>
		import("../engine/clipboard.js")
			.then(({ copyToSystemClipboard }) => copyToSystemClipboard(text, writeOsc52))
			.catch(() => "Copy failed: clipboard module did not load");
}

function normalizeMultilineCommand(raw: string): string | null {
	const cleaned = stripTerminalSequences(raw).replace(/\r\n?/gu, "\n");
	const lines = cleaned.split("\n");
	let start = 0;
	while (start < lines.length && (lines[start]?.trim().length ?? 0) === 0) start += 1;
	let end = lines.length;
	while (end > start && (lines[end - 1]?.trim().length ?? 0) === 0) end -= 1;
	if (start >= end) return null;
	const trimmed = lines.slice(start, end).join("\n");
	if (hasDisallowedControlChars(trimmed)) return null;
	return trimmed;
}

function normalizeInlineCommand(raw: string): string | null {
	let text = stripTerminalSequences(raw).trim();
	if (text.startsWith("$ ") && text.length > 2) text = text.slice(2).trimStart();
	if (text.length === 0 || text.length > MAX_INLINE_COMMAND_CHARS) return null;
	if (hasDisallowedControlChars(text)) return null;
	if (text.startsWith("<")) return null;
	// Internal PanCode slash commands (e.g. `/view`, `/context compact`) stay inside the app, not the system shell.
	if (INTERNAL_SLASH_COMMAND.test(text)) return null;
	return text;
}

function isPancodeCliCommand(candidate: string): boolean {
	const parts = candidate.split(/\s+/u);
	if (parts[0] !== "pancode") return false;
	const sub = parts[1];
	if (sub === undefined || sub.length === 0) return false;
	if (sub.startsWith("-")) return true;
	return !PANCODE_PROSE_STOPWORDS.has(sub.toLowerCase());
}

function cleanConsoleBlock(lines: ReadonlyArray<string>): string | null {
	const promptLines: string[] = [];
	let continuing = false;
	for (const line of lines) {
		const trimmedStart = line.trimStart();
		if (trimmedStart.startsWith("$ ") && trimmedStart.length > 2) {
			const cmd = trimmedStart.slice(2);
			promptLines.push(cmd);
			continuing = cmd.trimEnd().endsWith("\\");
		} else if (continuing) {
			promptLines.push(line);
			continuing = line.trimEnd().endsWith("\\");
		}
	}
	const chosen = promptLines.length > 0 ? promptLines : lines;
	return normalizeMultilineCommand(chosen.join("\n"));
}

function isOnlyShellComments(command: string): boolean {
	return command.split("\n").every((line) => line.trim().length === 0 || line.trimStart().startsWith("#"));
}

function extractLastShellFence(text: string): string | null {
	const lines = text.replace(/\r\n?/gu, "\n").split("\n");
	let openChar: "`" | "~" | null = null;
	let openLength = 0;
	let openLang = "";
	let body: string[] = [];
	let lastCommand: string | null = null;

	for (const line of lines) {
		if (openChar === null) {
			const open = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)/u.exec(line);
			const fence = open?.[1];
			if (fence !== undefined) {
				openChar = fence[0] === "~" ? "~" : "`";
				openLength = fence.length;
				openLang = (open?.[2] ?? "").toLowerCase();
				body = [];
			}
			continue;
		}
		const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line);
		const closeFence = close?.[1];
		if (closeFence !== undefined && closeFence[0] === openChar && closeFence.length >= openLength) {
			if (SHELL_FENCE_LANGS.has(openLang)) {
				const candidate = openLang === "console" ? cleanConsoleBlock(body) : normalizeMultilineCommand(body.join("\n"));
				if (candidate !== null && !isOnlyShellComments(candidate)) {
					lastCommand = candidate;
				}
			}
			openChar = null;
			openLength = 0;
			openLang = "";
			body = [];
			continue;
		}
		body.push(line);
	}
	return lastCommand;
}

function extractSuggestedCommand(text: string): string | null {
	const cleaned = stripTerminalSequences(text);
	if (cleaned.trim().length === 0) return null;
	const fenced = extractLastShellFence(cleaned);
	if (fenced !== null) return fenced;

	let best: { index: number; priority: number; command: string } | null = null;
	const consider = (index: number, priority: number, command: string | null): void => {
		if (command === null) return;
		if (best === null || index > best.index || (index === best.index && priority > best.priority)) {
			best = { index, priority, command };
		}
	};

	for (const match of cleaned.matchAll(SUGGESTED_BACKTICK_RE)) {
		const raw = match[1];
		if (raw !== undefined && match.index !== undefined) {
			consider(match.index, 3, normalizeInlineCommand(raw));
		}
	}
	for (const match of cleaned.matchAll(PANCODE_BACKTICK_RE)) {
		const raw = match[1];
		if (raw !== undefined && match.index !== undefined) {
			const candidate = normalizeInlineCommand(raw);
			if (candidate !== null && isPancodeCliCommand(candidate)) {
				consider(match.index, 2, candidate);
			}
		}
	}
	for (const match of cleaned.matchAll(PANCODE_UNQUOTED_RE)) {
		if (match.index === undefined) continue;
		const prev = match.index > 0 ? (cleaned[match.index - 1] ?? "") : "";
		if (prev === "`" || prev === "/" || prev === "-" || prev === "_") continue;
		const tail = match[1];
		if (tail === undefined) continue;
		const stripped = `pancode ${tail}`.replace(TRAILING_PROSE_RE, "").replace(/[.,;:!?)]+$/u, "");
		const candidate = normalizeInlineCommand(stripped);
		if (candidate !== null && isPancodeCliCommand(candidate)) {
			consider(match.index, 1, candidate);
		}
	}

	return best === null ? null : (best as { command: string }).command;
}

function shellQuoteIfNeeded(arg: string): string {
	if (arg.length === 0) return "''";
	if (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(arg)) return arg;
	return `'${arg.replace(/'/gu, "'\\''")}'`;
}

function stripShellFieldParts(target: string): string {
	const parts = target.split(` ${GLYPH.sep} `);
	let at = parts.length;
	while (at > 1 && SHELL_FIELD_PART.test(parts[at - 1] ?? "")) at -= 1;
	return parts.slice(0, at).join(` ${GLYPH.sep} `);
}

/**
 * Derive the runnable shell command from a command-bearing approval card (`bash`, `verify`, `run_script`),
 * or null when the parked call is not a shell command or its target was truncated without raw args.
 */
export function extractApprovalCommand(view: ApprovalRequestView, invocation?: () => unknown): string | null {
	if (view.tool === "bash") {
		const raw = invocation?.();
		const safe = raw !== undefined ? redactToolArgs(raw) : undefined;
		if (safe && typeof safe === "object" && !Array.isArray(safe)) {
			const command = (safe as Record<string, unknown>).command;
			if (typeof command === "string") {
				return normalizeMultilineCommand(command);
			}
		}
		if (typeof view.target !== "string" || view.target.length === 0 || CUT_MARK.test(view.target)) return null;
		const command = stripShellFieldParts(view.target).replace(/ \u23ce /gu, "\n");
		return normalizeMultilineCommand(command);
	}
	if (view.tool === "verify") {
		if (typeof view.target !== "string" || view.target.length === 0 || CUT_MARK.test(view.target)) return null;
		const runsPart = view.target.split(` ${GLYPH.sep} `).find((part) => part.startsWith("runs "));
		if (runsPart === undefined) return null;
		return normalizeMultilineCommand(runsPart.slice("runs ".length).replace(/ \u23ce /gu, "\n"));
	}
	if (view.tool === "run_script") {
		const raw = invocation?.();
		const safe = raw !== undefined ? redactToolArgs(raw) : undefined;
		if (safe && typeof safe === "object" && !Array.isArray(safe)) {
			const record = safe as Record<string, unknown>;
			if (
				typeof record.interpreter === "string" &&
				record.interpreter.trim().length > 0 &&
				typeof record.script === "string" &&
				record.script.trim().length > 0
			) {
				const argv = [record.interpreter.trim(), record.script.trim()];
				if (Array.isArray(record.args)) {
					for (const item of record.args) {
						if (typeof item === "string") argv.push(item);
					}
				}
				return normalizeMultilineCommand(argv.map(shellQuoteIfNeeded).join(" "));
			}
		}
		return null;
	}
	return null;
}

function formatCopiedCommandNotice(command: string): string {
	const singleLine = command.replace(/\s+/gu, " ").trim();
	const preview =
		singleLine.length > NOTICE_PREVIEW_MAX_CHARS
			? `${singleLine.slice(0, NOTICE_PREVIEW_MAX_CHARS - 1)}${GLYPH.ellipsis}`
			: singleLine;
	return `Copied command: ${preview}`;
}

export function createSuggestedCommandClipboard(options: {
	copyText: ClipboardCopyWriter;
	notify: (level: NotificationLevel, text: string, key?: string, ttlMs?: number) => void;
	onChange?: () => void;
}): SuggestedCommandClipboard {
	let latestEntry: SuggestedCommandEntry | null = null;
	let copyGeneration = 0;

	const record = (command: string, source: SuggestedCommandSource): SuggestedCommandEntry | null => {
		const normalized = normalizeMultilineCommand(command);
		if (normalized === null) return null;
		latestEntry = { command: normalized, source };
		options.onChange?.();
		return latestEntry;
	};

	const observeText = (text: string, source: SuggestedCommandSource): SuggestedCommandEntry | null => {
		const extracted = extractSuggestedCommand(text);
		return extracted === null ? null : record(extracted, source);
	};

	const copy = async (
		command: string,
		copyOptions?: { onStatus?: (message: string) => void },
	): Promise<boolean | string> => {
		const normalized = normalizeMultilineCommand(command);
		if (normalized === null) {
			const message = "No command to copy";
			options.notify("info", message, CLIPBOARD_NOTICE_KEY, 3_000);
			copyOptions?.onStatus?.(message);
			return message;
		}
		const generation = ++copyGeneration;
		copyOptions?.onStatus?.("Copying command...");
		let result: boolean | string;
		try {
			result = await options.copyText(normalized);
		} catch (err) {
			result = `Copy failed: ${err instanceof Error ? err.message : String(err)}`;
		}
		if (generation !== copyGeneration) return "Copy superseded by a newer selection";
		if (result === true) {
			options.notify("info", formatCopiedCommandNotice(normalized), CLIPBOARD_NOTICE_KEY, 4_000);
			copyOptions?.onStatus?.("Command copied to clipboard");
			return true;
		}
		const fallback =
			typeof result === "string" && result.trim().length > 0 ? result.trim() : "Could not copy command to clipboard";
		if (fallback !== "Copy superseded by a newer selection") {
			options.notify("warning", fallback, CLIPBOARD_NOTICE_KEY, 5_000);
			copyOptions?.onStatus?.(fallback);
		}
		return fallback;
	};

	const copyLatest = async (): Promise<boolean | string | null> => {
		if (latestEntry === null) {
			options.notify("info", "No suggested command to copy", CLIPBOARD_NOTICE_KEY, 3_000);
			return null;
		}
		return copy(latestEntry.command);
	};

	return {
		record,
		observeText,
		latest: () => latestEntry,
		copy,
		copyLatest,
	};
}
