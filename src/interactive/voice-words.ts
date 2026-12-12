// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * User-owned saved words, corrections, and phrase expansions for final dictation.
 * Stored under `resolvePancodeDirs().data/voice/words.json` (mode 0600, atomic locked writes),
 * loaded lazily only when dictation or `/voice words` is used.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { GLYPH } from "../core/glyphs.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { withStateFileLockSync } from "../core/state-file-lock.js";
import { isRecord } from "../core/type-guards.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import type { AskUserHandler, AskUserQuestion } from "../tools/ask-user.js";

const WORDS_VERSION = 1;
const MAX_WORDS_BYTES = 256 * 1024;
const MAX_ENTRIES = 500;
const MAX_PHRASE_LEN = 200;
const MAX_TEXT_LEN = 400;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL/C1 control bytes in user voice words.
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/u;
const WORD_CHAR = /[\p{L}\p{N}_]/u;
const WHITESPACE = /\s/u;

interface VoiceWordEntry {
	readonly heard: string;
	readonly text: string;
}

type ReadWordsResult =
	| { readonly ok: true; readonly path: string; readonly entries: VoiceWordEntry[] }
	| { readonly ok: false; readonly path: string; readonly error: string };

type MutationResult =
	| { readonly ok: true; readonly entries: VoiceWordEntry[] }
	| {
			readonly ok: false;
			readonly kind: "malformed" | "duplicate" | "missing" | "limit" | "io";
			readonly error: string;
	  };

export interface VoiceWordsEditorHost {
	readonly ask: AskUserHandler;
	readonly notify: (level: "info" | "warning", text: string) => void;
	readonly isDisposed: () => boolean;
}

export interface AppliedVoiceWords {
	readonly text: string;
	readonly warning?: string;
}

function voiceWordsFilePath(): string {
	return join(resolvePancodeDirs().data, "voice", "words.json");
}

function normalizeHeard(raw: string): string | null {
	if (CONTROL_CHAR.test(raw)) return null;
	const collapsed = raw.trim().replace(/\s+/gu, " ");
	if (collapsed.length === 0 || collapsed.length > MAX_PHRASE_LEN) return null;
	return collapsed;
}

function normalizeReplacement(raw: string): string | null {
	if (CONTROL_CHAR.test(raw)) return null;
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_TEXT_LEN) return null;
	return trimmed;
}

function heardKey(heard: string): string {
	return heard.toLowerCase();
}

function readVoiceWordsFile(filePath: string): ReadWordsResult {
	if (!existsSync(filePath)) return { ok: true, path: filePath, entries: [] };
	try {
		const stat = statSync(filePath);
		if (!stat.isFile()) return { ok: false, path: filePath, error: "path is not a regular file" };
		if (stat.size > MAX_WORDS_BYTES) {
			return { ok: false, path: filePath, error: "file exceeds the 256 KiB size limit" };
		}
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		if (!isRecord(parsed) || parsed.version !== WORDS_VERSION || !Array.isArray(parsed.entries)) {
			return { ok: false, path: filePath, error: "expected version 1 JSON with an entries array" };
		}
		if (parsed.entries.length > MAX_ENTRIES) {
			return { ok: false, path: filePath, error: `exceeds the ${MAX_ENTRIES}-entry limit` };
		}
		const entries: VoiceWordEntry[] = [];
		const seen = new Set<string>();
		for (const item of parsed.entries) {
			if (!isRecord(item) || typeof item.heard !== "string" || typeof item.text !== "string") {
				return { ok: false, path: filePath, error: "contains an invalid entry" };
			}
			const heard = normalizeHeard(item.heard);
			const text = normalizeReplacement(item.text);
			if (heard === null || text === null) {
				return { ok: false, path: filePath, error: "contains an empty, oversized, or control-character entry" };
			}
			const key = heardKey(heard);
			if (seen.has(key)) return { ok: false, path: filePath, error: "contains duplicate heard phrases" };
			seen.add(key);
			entries.push({ heard, text });
		}
		return { ok: true, path: filePath, entries };
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { ok: true, path: filePath, entries: [] };
		const detail = error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : String(error);
		return { ok: false, path: filePath, error: detail };
	}
}

function mutateVoiceWords(filePath: string, transform: (entries: VoiceWordEntry[]) => MutationResult): MutationResult {
	try {
		return withStateFileLockSync(filePath, () => {
			const loaded = readVoiceWordsFile(filePath);
			if (!loaded.ok) return { ok: false, kind: "malformed", error: loaded.error };
			const next = transform([...loaded.entries]);
			if (!next.ok) return next;
			if (next.entries.length > MAX_ENTRIES) {
				return { ok: false, kind: "limit", error: `At most ${MAX_ENTRIES} saved words are supported.` };
			}
			safeResourceWrite(filePath, `${JSON.stringify({ version: WORDS_VERSION, entries: next.entries }, null, "\t")}\n`, {
				mode: 0o600,
			});
			return next;
		});
	} catch (error) {
		return { ok: false, kind: "io", error: error instanceof Error ? error.message : String(error) };
	}
}

function codePointBefore(input: string, index: number): string {
	const lo = input.charCodeAt(index - 1);
	if (lo >= 0xdc00 && lo <= 0xdfff && index >= 2) {
		const hi = input.charCodeAt(index - 2);
		if (hi >= 0xd800 && hi <= 0xdbff) return input.slice(index - 2, index);
	}
	return input[index - 1] ?? "";
}

function codePointAtIndex(input: string, index: number): string {
	const cp = input.codePointAt(index);
	return cp === undefined ? "" : String.fromCodePoint(cp);
}

function matchLiteralAt(input: string, start: number, lowerPattern: string): number {
	let pos = start;
	let patPos = 0;
	while (patPos < lowerPattern.length) {
		if (pos >= input.length) return -1;
		const ch = codePointAtIndex(input, pos);
		if (ch.length === 0) return -1;
		const lowerCh = ch.toLowerCase();
		if (!lowerPattern.startsWith(lowerCh, patPos)) return -1;
		pos += ch.length;
		patPos += lowerCh.length;
	}
	return pos;
}

interface CompiledWord {
	readonly parts: readonly string[];
	readonly text: string;
}

function matchCompiledWordAt(input: string, start: number, word: CompiledWord): number {
	const first = word.parts[0];
	if (first === undefined) return -1;
	let pos = matchLiteralAt(input, start, first);
	if (pos === -1) return -1;
	for (let p = 1; p < word.parts.length; p += 1) {
		const wsStart = pos;
		while (pos < input.length) {
			const ch = codePointAtIndex(input, pos);
			if (!WHITESPACE.test(ch)) break;
			pos += ch.length;
		}
		if (pos === wsStart) return -1;
		const part = word.parts[p];
		if (part === undefined) return -1;
		pos = matchLiteralAt(input, pos, part);
		if (pos === -1) return -1;
	}
	if (pos < input.length && WORD_CHAR.test(codePointAtIndex(input, pos))) return -1;
	return pos;
}

function applyVoiceWords(input: string, entries: ReadonlyArray<VoiceWordEntry>): string {
	if (input.length === 0 || entries.length === 0) return input;
	const compiled: CompiledWord[] = [...entries]
		.sort((a, b) => b.heard.length - a.heard.length)
		.map((entry) => ({
			parts: entry.heard.toLowerCase().split(" "),
			text: entry.text,
		}));
	let out = "";
	let i = 0;
	while (i < input.length) {
		const startOk = i === 0 || !WORD_CHAR.test(codePointBefore(input, i));
		if (startOk) {
			let bestEnd = -1;
			let bestText = "";
			for (const word of compiled) {
				const end = matchCompiledWordAt(input, i, word);
				if (end > bestEnd) {
					bestEnd = end;
					bestText = word.text;
				}
			}
			if (bestEnd > i) {
				out += bestText;
				i = bestEnd;
				continue;
			}
		}
		const ch = codePointAtIndex(input, i);
		out += ch;
		i += ch.length;
	}
	return out;
}

/**
 * Apply saved words to one final dictated transcript. Reads `words.json` freshly so edits take effect immediately;
 * if the file is malformed or unreadable, returns the unmodified text with a concise actionable warning.
 */
export function applySavedVoiceWords(text: string): AppliedVoiceWords {
	const loaded = readVoiceWordsFile(voiceWordsFilePath());
	if (!loaded.ok) {
		return {
			text,
			warning: `Saved voice words could not be read (${loaded.error}); inserted unmodified dictation. Fix or remove ${loaded.path}.`,
		};
	}
	return { text: applyVoiceWords(text, loaded.entries) };
}

async function askOne(
	host: VoiceWordsEditorHost,
	question: AskUserQuestion,
): Promise<{ status: "ok"; option?: string; text?: string } | { status: "cancelled" | "unavailable" }> {
	const result = await host.ask([{ ...question, operator_only: true }]);
	if (host.isDisposed()) return { status: "cancelled" };
	if (result.unavailable === true) {
		host.notify("info", "Close the active dialog before editing Voice words.");
		return { status: "unavailable" };
	}
	if (result.cancelled === true || result.answers.length === 0) return { status: "cancelled" };
	const answer = result.answers[0];
	const option = answer?.options?.[0];
	const text = answer?.value ?? answer?.answer;
	return {
		status: "ok",
		...(option !== undefined ? { option } : {}),
		...(text !== undefined ? { text } : {}),
	};
}

function reportMutationFailure(
	host: VoiceWordsEditorHost,
	result: Exclude<MutationResult, { ok: true }>,
	filePath: string,
): void {
	if (result.kind === "malformed") {
		host.notify("warning", `Saved voice words file was left untouched (${result.error}). Fix or remove ${filePath}.`);
	} else if (result.kind === "duplicate") {
		host.notify("warning", "A saved word for that phrase already exists; nothing was overwritten.");
	} else if (result.kind === "missing") {
		host.notify("info", "That saved word was already removed.");
	} else {
		host.notify("warning", `Could not save voice words: ${result.error}`);
	}
}

async function confirmReplaceExisting(host: VoiceWordsEditorHost, existing: VoiceWordEntry): Promise<boolean> {
	const choice = await askOne(host, {
		header: "Saved word exists",
		question: `A saved word already exists for "${existing.heard}" (${existing.heard} ${GLYPH.next} ${existing.text}). Replace it?`,
		fixedChoices: true,
		options: [
			{ label: "Keep existing", description: "Leave the current saved word unchanged" },
			{ label: "Replace existing", description: "Overwrite this saved word with your new mapping" },
		],
	});
	return choice.status === "ok" && choice.option === "Replace existing";
}

async function runAddFlow(
	host: VoiceWordsEditorHost,
	filePath: string,
	current: ReadonlyArray<VoiceWordEntry>,
): Promise<void> {
	const heardReply = await askOne(host, {
		header: "Add saved word",
		question: "Heard phrase to match (whole phrase, case-insensitive).\nExample: pan code",
	});
	if (heardReply.status !== "ok") return;
	const heard = normalizeHeard(heardReply.text ?? "");
	if (heard === null) {
		host.notify(
			"warning",
			`Heard phrase must be non-empty plain text (no control characters, max ${MAX_PHRASE_LEN} chars).`,
		);
		return;
	}
	const key = heardKey(heard);
	const existing = current.find((entry) => heardKey(entry.heard) === key);
	let replace = false;
	if (existing !== undefined) {
		replace = await confirmReplaceExisting(host, existing);
		if (!replace) return;
	}
	const textReply = await askOne(host, {
		header: "Replacement text",
		question: `Literal text to insert when "${heard}" is recognized.\nExample: PanCode`,
	});
	if (textReply.status !== "ok") return;
	const text = normalizeReplacement(textReply.text ?? "");
	if (text === null) {
		host.notify(
			"warning",
			`Replacement text must be non-empty plain text (no control characters, max ${MAX_TEXT_LEN} chars).`,
		);
		return;
	}
	const saved = mutateVoiceWords(filePath, (entries) => {
		const idx = entries.findIndex((entry) => heardKey(entry.heard) === key);
		if (idx >= 0) {
			if (!replace) return { ok: false, kind: "duplicate", error: "duplicate" };
			entries[idx] = { heard, text };
			return { ok: true, entries };
		}
		entries.push({ heard, text });
		return { ok: true, entries };
	});
	if (!saved.ok) return reportMutationFailure(host, saved, filePath);
	host.notify("info", replace ? "Saved word updated." : "Saved word added.");
}

async function runEditEntryFlow(
	host: VoiceWordsEditorHost,
	filePath: string,
	target: VoiceWordEntry,
	current: ReadonlyArray<VoiceWordEntry>,
): Promise<void> {
	const targetKey = heardKey(target.heard);
	const action = await askOne(host, {
		header: "Edit saved word",
		question: `Current mapping: ${target.heard} ${GLYPH.next} ${target.text}`,
		fixedChoices: true,
		options: [
			{ label: "Change replacement", description: "Edit the literal text inserted for this phrase" },
			{ label: "Change heard phrase", description: "Edit the recognized phrase that triggers this mapping" },
			{ label: "Remove saved word", description: "Delete this saved word after confirmation" },
			{ label: "Cancel", description: "Leave unchanged" },
		],
	});
	if (action.status !== "ok" || action.option === "Cancel" || action.option === undefined) return;
	if (action.option === "Change replacement") {
		const reply = await askOne(host, {
			header: "Change replacement",
			question: `New literal text for "${target.heard}" (current: "${target.text}").`,
		});
		if (reply.status !== "ok") return;
		const text = normalizeReplacement(reply.text ?? "");
		if (text === null) {
			host.notify(
				"warning",
				`Replacement text must be non-empty plain text (no control characters, max ${MAX_TEXT_LEN} chars).`,
			);
			return;
		}
		const saved = mutateVoiceWords(filePath, (entries) => {
			const idx = entries.findIndex((entry) => heardKey(entry.heard) === targetKey);
			const existing = idx >= 0 ? entries[idx] : undefined;
			if (existing === undefined) return { ok: false, kind: "missing", error: "missing" };
			entries[idx] = { heard: existing.heard, text };
			return { ok: true, entries };
		});
		if (!saved.ok) return reportMutationFailure(host, saved, filePath);
		host.notify("info", "Saved word updated.");
		return;
	}
	if (action.option === "Change heard phrase") {
		const reply = await askOne(host, {
			header: "Change heard phrase",
			question: `New heard phrase for "${target.text}" (current: "${target.heard}").`,
		});
		if (reply.status !== "ok") return;
		const heard = normalizeHeard(reply.text ?? "");
		if (heard === null) {
			host.notify(
				"warning",
				`Heard phrase must be non-empty plain text (no control characters, max ${MAX_PHRASE_LEN} chars).`,
			);
			return;
		}
		const newKey = heardKey(heard);
		let replaceConflict = false;
		if (newKey !== targetKey) {
			const conflict = current.find((entry) => heardKey(entry.heard) === newKey);
			if (conflict !== undefined) {
				replaceConflict = await confirmReplaceExisting(host, conflict);
				if (!replaceConflict) return;
			}
		}
		const saved = mutateVoiceWords(filePath, (entries) => {
			const idx = entries.findIndex((entry) => heardKey(entry.heard) === targetKey);
			const existing = idx >= 0 ? entries[idx] : undefined;
			if (existing === undefined) return { ok: false, kind: "missing", error: "missing" };
			const conflictIdx = newKey === targetKey ? -1 : entries.findIndex((entry) => heardKey(entry.heard) === newKey);
			if (conflictIdx >= 0 && !replaceConflict) return { ok: false, kind: "duplicate", error: "duplicate" };
			entries[idx] = { heard, text: existing.text };
			if (conflictIdx >= 0) entries.splice(conflictIdx, 1);
			return { ok: true, entries };
		});
		if (!saved.ok) return reportMutationFailure(host, saved, filePath);
		host.notify("info", "Saved word updated.");
		return;
	}
	if (action.option === "Remove saved word") {
		const confirm = await askOne(host, {
			header: "Remove saved word",
			question: `Remove "${target.heard} ${GLYPH.next} ${target.text}"?`,
			fixedChoices: true,
			options: [
				{ label: "Keep saved word", description: "Leave this saved word in place" },
				{ label: "Remove saved word", description: "Delete this saved word from words.json" },
			],
		});
		if (confirm.status !== "ok" || confirm.option !== "Remove saved word") return;
		const saved = mutateVoiceWords(filePath, (entries) => {
			const idx = entries.findIndex((entry) => heardKey(entry.heard) === targetKey);
			if (idx === -1) return { ok: false, kind: "missing", error: "missing" };
			entries.splice(idx, 1);
			return { ok: true, entries };
		});
		if (!saved.ok) return reportMutationFailure(host, saved, filePath);
		host.notify("info", "Saved word removed.");
	}
}

/** Local transient operator-only editor for `/voice words` and the Voice menu's `Words` action. */
export async function openVoiceWordsEditor(host: VoiceWordsEditorHost): Promise<void> {
	const filePath = voiceWordsFilePath();
	const loaded = readVoiceWordsFile(filePath);
	if (!loaded.ok) {
		await askOne(host, {
			header: "Voice words",
			question: [
				`Could not read saved words (${loaded.error}).`,
				`File: ${loaded.path}`,
				"Fix or remove the file manually; PanCode left it untouched.",
			].join("\n"),
			fixedChoices: true,
			options: [{ label: "Close", description: "Dismiss without modifying the file" }],
		});
		return;
	}
	const entryLabels = loaded.entries.map((entry) => `${entry.heard} ${GLYPH.next} ${entry.text}`);
	const question = [
		`Saved words (${loaded.entries.length}): applied after final dictation only.`,
		`Example: "pan code" ${GLYPH.next} "PanCode" (whole phrase, case-insensitive, literal text).`,
		...(loaded.entries.length === 0 ? ["No saved words yet."] : []),
	].join("\n");
	const reply = await askOne(host, {
		header: "Voice words",
		question,
		fixedChoices: true,
		options: [
			{
				label: "Add saved word",
				description: `Map a heard phrase to literal text (e.g. "pan code" ${GLYPH.next} "PanCode")`,
			},
			...entryLabels.map((label) => ({ label, description: "Select to change or remove" })),
			{ label: "Close", description: "Dismiss without changing saved words" },
		],
	});
	if (reply.status !== "ok" || reply.option === undefined || reply.option === "Close") return;
	if (reply.option === "Add saved word") {
		await runAddFlow(host, filePath, loaded.entries);
		return;
	}
	const pickedIndex = entryLabels.indexOf(reply.option);
	const pickedEntry = pickedIndex >= 0 ? loaded.entries[pickedIndex] : undefined;
	if (pickedEntry !== undefined) await runEditEntryFlow(host, filePath, pickedEntry, loaded.entries);
}
