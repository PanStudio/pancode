// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A compiled prompt as the units it is made of (#115). The units cut the compiled text itself, so together they are
 * the whole prompt: text no fragment, rule or catalog accounts for is listed by its heading, never left out.
 */

import { ceilChars } from "../../core/token-split.js";
import type { CompiledSessionPrompt, PromptPiece } from "./compiler.js";

export interface PromptUnit {
	section: string;
	unit: string;
	source: string;
	bytes: number;
	estimatedTokens: number;
}

interface UnitStart {
	at: number;
	section: string;
	unit: string;
	source: string;
}

/** Sections that carry the project's and the operator's text, where a match with a fragment would be a coincidence. */
const AUTHORED_SECTIONS: ReadonlySet<string> = new Set(["project-context", "memory"]);
const GENERATED = "generated";

/** Where `piece` stands in `text`. A fragment's `{PLACEHOLDER}` stands for whatever the compiler put there. */
function findPiece(piece: PromptPiece, text: string): { at: number; end: number } | null {
	if (piece.text.length === 0) return null;
	if (piece.section === undefined && /\{[A-Z_]+\}/.test(piece.text)) {
		const literals = piece.text.split(/\{[A-Z_]+\}/).map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
		const match = new RegExp(literals.join("[^]*?")).exec(text);
		return match === null ? null : { at: match.index, end: match.index + match[0].length };
	}
	const at = text.indexOf(piece.text);
	return at === -1 ? null : { at, end: at + piece.text.length };
}

/** Text without a piece, cut at its headings; inside a handbook's wrapper the source is that file. */
function headedStarts(section: string, text: string, offset: number): UnitStart[] {
	const starts: UnitStart[] = [];
	let source = section === "memory" ? "memory records" : GENERATED;
	let fence: string | null = null;
	let bare = false;
	let at = offset;
	for (const line of text.split("\n")) {
		const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
		if (marker !== undefined) {
			if (fence === null) fence = marker;
			else if (marker.startsWith(fence)) fence = null;
		}
		const file =
			section === "project-context" ? /^<(?:project|user)-context path="([^"]+)">$/.exec(line)?.[1] : undefined;
		const heading = fence === null ? /^#{1,3}\s+(.+)$/.exec(line)?.[1] : undefined;
		if (file !== undefined) {
			source = file;
			starts.push({ at, section, unit: file, source });
			bare = true;
		} else if (heading !== undefined) {
			const open = starts.at(-1);
			// A heading right after the wrapper names the unit the wrapper opened.
			if (bare && open !== undefined) open.unit = heading;
			else starts.push({ at, section, unit: heading, source });
			bare = false;
		} else if (line.trim().length > 0) {
			if (starts.length === 0) starts.push({ at, section, unit: section, source });
			bare = false;
			if (section === "project-context" && /^<\/(?:project|user)-context>$/.test(line)) source = GENERATED;
		}
		at += line.length + 1;
	}
	return starts;
}

export function promptUnits({ systemPrompt, sections, parts }: CompiledSessionPrompt): PromptUnit[] {
	if (parts === undefined) throw new Error("promptUnits needs a prompt compiled withParts");
	const unplaced = new Set(parts.pieces);
	const starts: UnitStart[] = [];
	let from = 0;
	for (const [index, text] of parts.sections.entries()) {
		const section = sections[index]?.id ?? "";
		const base = systemPrompt.indexOf(text, from);
		from = base + text.length;
		const placed: Array<{ at: number; end: number; piece: PromptPiece }> = [];
		for (const piece of unplaced) {
			if (piece.section === undefined ? AUTHORED_SECTIONS.has(section) : piece.section !== section) continue;
			const span = findPiece(piece, text);
			if (span === null || placed.some((other) => span.at < other.end && other.at < span.end)) continue;
			placed.push({ ...span, piece });
			unplaced.delete(piece);
		}
		let cursor = 0;
		for (const { at, end, piece } of placed.sort((a, b) => a.at - b.at)) {
			starts.push(...headedStarts(section, text.slice(cursor, at), base + cursor));
			starts.push({ at: base + at, section, unit: piece.id, source: piece.source });
			cursor = end;
		}
		starts.push(...headedStarts(section, text.slice(cursor), base + cursor));
	}
	// A unit runs to the start of the next one, so the blank lines between them are counted and the bytes add up. Its
	// tokens are its share of the running estimate, so they add up to the whole prompt's estimate too.
	return starts.map(({ at, section, unit, source }, index) => {
		const end = starts[index + 1]?.at ?? systemPrompt.length;
		return {
			section,
			unit,
			source,
			bytes: Buffer.byteLength(systemPrompt.slice(at, end), "utf8"),
			estimatedTokens: ceilChars(end) - ceilChars(at),
		};
	});
}
