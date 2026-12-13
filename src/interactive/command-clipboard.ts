// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared write-only operator clipboard seam for copying structured approval commands.
 *
 * Recording an approval card's redacted command is strictly passive: nothing in this module
 * copies automatically, reads the clipboard, executes a command, or scrapes model prose.
 * Only an explicit operator input action calls `copy` or `copyLatest`.
 */

import { GLYPH } from "../core/glyphs.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import { stripTerminalSequences } from "../engine/tui.js";
import { redactCommandOutputSecrets } from "../lib/secrets/redact.js";
import { redactSecretString, redactToolArgs } from "../lib/secrets/redaction.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";

/** Write-only clipboard writer matching `src/engine/clipboard.ts` (`true` or a user-facing fallback). */
export type ClipboardCopyWriter = (text: string) => Promise<boolean | string>;

export interface CommandClipboard {
	/** Passively remember a structured, redacted approval command without writing the clipboard. */
	recordApproval(command: string): string | null;
	/** Most recently recorded approval command, if any. */
	latest(): string | null;
	/** Write `command` to the system clipboard in response to an explicit operator action. */
	copy(command: string, options?: { onStatus?: (message: string) => void }): Promise<boolean | string>;
	/** Write the most recently recorded approval command to the system clipboard on explicit operator action. */
	copyLatest(): Promise<boolean | string | null>;
}

const CLIPBOARD_NOTICE_KEY = "clipboard:copy";

/** Truncation suffix added by `describeCallTarget`; never copy a truncated shell string. */
const CUT_MARK = /\s(?:\u2026|\.\.\.) \+\d+ more characters(?:, .*)?$/u;
const SHELL_FIELD_PART = /^[\w.-]+=/u;
const NOTICE_PREVIEW_MAX_CHARS = 72;

function hasDisallowedControlChars(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) return true;
	}
	return false;
}

/** Single shared write-only system clipboard adapter backed by `src/engine/clipboard.ts`. */
export function createTerminalClipboardCopy(writeOsc52: (sequence: string) => void): ClipboardCopyWriter {
	return (text) =>
		import("../engine/clipboard.js")
			.then(({ copyToSystemClipboard }) => copyToSystemClipboard(text, writeOsc52))
			.catch(() => "Copy failed: clipboard module did not load");
}

function normalizeCommandText(raw: string): string | null {
	const cleaned = stripTerminalSequences(raw).replace(/\r\n?/gu, "\n");
	const lines = cleaned.split("\n");
	let start = 0;
	while (start < lines.length && (lines[start]?.trim().length ?? 0) === 0) start += 1;
	let end = lines.length;
	while (end > start && (lines[end - 1]?.trim().length ?? 0) === 0) end -= 1;
	if (start >= end) return null;
	const trimmed = lines.slice(start, end).join("\n");
	if (hasDisallowedControlChars(trimmed)) return null;
	return redactCommandOutputSecrets(redactSecretString(trimmed));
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
 * Derive the redacted runnable shell command from a command-bearing approval card (`bash`, `verify`,
 * `run_script`), or null when the parked call is not a shell command or its target was truncated
 * without raw arguments.
 */
export function extractApprovalCommand(view: ApprovalRequestView, invocation?: () => unknown): string | null {
	if (view.tool === "bash") {
		const raw = invocation?.();
		const safe = raw !== undefined ? redactToolArgs(raw) : undefined;
		if (safe && typeof safe === "object" && !Array.isArray(safe)) {
			const command = (safe as Record<string, unknown>).command;
			if (typeof command === "string") {
				return normalizeCommandText(command);
			}
		}
		if (typeof view.target !== "string" || view.target.length === 0 || CUT_MARK.test(view.target)) return null;
		const command = stripShellFieldParts(view.target).replace(/ \u23ce /gu, "\n");
		return normalizeCommandText(command);
	}
	if (view.tool === "verify") {
		if (typeof view.target !== "string" || view.target.length === 0 || CUT_MARK.test(view.target)) return null;
		const runsPart = view.target.split(` ${GLYPH.sep} `).find((part) => part.startsWith("runs "));
		if (runsPart === undefined) return null;
		return normalizeCommandText(runsPart.slice("runs ".length).replace(/ \u23ce /gu, "\n"));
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
				const argv = [record.interpreter.trim()];
				if (Array.isArray(record.interpreter_args)) {
					for (const item of record.interpreter_args) {
						if (typeof item === "string") argv.push(item);
					}
				}
				argv.push(record.script.trim());
				if (Array.isArray(record.args)) {
					for (const item of record.args) {
						if (typeof item === "string") argv.push(item);
					}
				}
				return normalizeCommandText(argv.map(shellQuoteIfNeeded).join(" "));
			}
		}
		return null;
	}
	return null;
}

function sanitizeNoticeText(raw: string): string {
	const stripped = stripTerminalSequences(raw);
	let safe = "";
	for (let i = 0; i < stripped.length; i += 1) {
		const code = stripped.charCodeAt(i);
		if (code === 0x7f || (code >= 0x80 && code <= 0x9f)) continue;
		if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
		safe += stripped.charAt(i);
	}
	return safe.replace(/\s+/gu, " ").trim();
}

function formatCopiedNotice(label: "command" | "path", raw: string): string {
	const singleLine = sanitizeNoticeText(raw);
	const preview =
		singleLine.length > NOTICE_PREVIEW_MAX_CHARS
			? `${singleLine.slice(0, NOTICE_PREVIEW_MAX_CHARS - 1)}${GLYPH.ellipsis}`
			: singleLine;
	return preview.length > 0 ? `Copied ${label}: ${preview}` : `Copied ${label}`;
}

export function createCommandClipboard(options: {
	copyText: ClipboardCopyWriter;
	notify: (level: NotificationLevel, text: string, key?: string, ttlMs?: number) => void;
}): CommandClipboard {
	let latestCommand: string | null = null;
	let copyGeneration = 0;

	const recordApproval = (command: string): string | null => {
		const normalized = normalizeCommandText(command);
		if (normalized === null) return null;
		latestCommand = normalized;
		return latestCommand;
	};

	const copy = async (
		command: string,
		copyOptions?: { onStatus?: (message: string) => void },
	): Promise<boolean | string> => {
		const normalized = normalizeCommandText(command);
		if (normalized === null) {
			const message = "No approval command to copy";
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
			options.notify("info", formatCopiedNotice("command", normalized), CLIPBOARD_NOTICE_KEY, 4_000);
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
		if (latestCommand === null) {
			options.notify("info", "No approval command to copy", CLIPBOARD_NOTICE_KEY, 3_000);
			return null;
		}
		return copy(latestCommand);
	};

	return {
		recordApproval,
		latest: () => latestCommand,
		copy,
		copyLatest,
	};
}

/**
 * Copy a literal filesystem path to the system clipboard without secret redaction,
 * control-character refusal, or interfering with approval-command copy generations.
 */
export async function copyPlainPath(
	pathText: string,
	options: {
		copyText: ClipboardCopyWriter;
		notify: (level: NotificationLevel, text: string, key?: string, ttlMs?: number) => void;
	},
): Promise<boolean | string> {
	let result: boolean | string;
	try {
		result = await options.copyText(pathText);
	} catch (err) {
		result = `Copy failed: ${err instanceof Error ? err.message : String(err)}`;
	}
	if (result === true) {
		options.notify("info", formatCopiedNotice("path", pathText), CLIPBOARD_NOTICE_KEY, 4_000);
		return true;
	}
	const fallback =
		typeof result === "string" && result.trim().length > 0 ? result.trim() : "Could not copy path to clipboard";
	options.notify("error", fallback, CLIPBOARD_NOTICE_KEY, 5_000);
	return fallback;
}
