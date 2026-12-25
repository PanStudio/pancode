// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Bounded in-memory diff engine entrypoint (`generateDiffDocument`).
 *
 * Classifies inputs by extension/language, applies binary and 1 MiB size
 * guards, dispatches to structured / table / prose / code analyzers with
 * lossless fallback to `code`, redacts secrets before inline spans, and
 * enforces the 18 KiB serialized `DiffDocument` byte budget.
 */

import { type DiffDocument, keepOwnDiff } from "../core/views/diff-model.js";
import { DIFF_SKIPPED_NOTE } from "../core/views/diff-rows.js";
import {
	createSpanBudget,
	enforceDiffDocumentBudget,
	exceedsSingleLineFastPath,
	hasBinaryNul,
	MAX_DIFF_INPUT_BYTES,
	redactMultilinePemBlocks,
} from "./diff-engine/budget.js";
import { diffCode } from "./diff-engine/code.js";
import { hideKeyedSecrets } from "./diff-engine/keyed-secrets.js";
import { diffProse } from "./diff-engine/prose.js";
import { diffStructured, type StructuredFormat } from "./diff-engine/structured.js";
import { diffTable } from "./diff-engine/table.js";

export interface DiffEngineInput {
	readonly filePath?: string;
	readonly before: string;
	readonly after: string;
	readonly language?: string;
	readonly newFile?: boolean;
}

const PROSE_EXTENSIONS: ReadonlySet<string> = new Set([".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc", ".tex"]);

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, string>> = {
	".ts": "typescript",
	".tsx": "tsx",
	".mts": "typescript",
	".cts": "typescript",
	".js": "javascript",
	".jsx": "jsx",
	".mjs": "javascript",
	".cjs": "javascript",
	".json": "json",
	".jsonc": "jsonc",
	".yaml": "yaml",
	".yml": "yaml",
	".toml": "toml",
	".csv": "csv",
	".tsv": "tsv",
	".md": "markdown",
	".markdown": "markdown",
	".mdx": "mdx",
	".txt": "text",
	".rst": "rst",
	".adoc": "asciidoc",
	".tex": "latex",
	".py": "python",
	".rs": "rust",
	".go": "go",
	".java": "java",
	".c": "c",
	".h": "c",
	".cpp": "cpp",
	".cc": "cpp",
	".hpp": "cpp",
	".sh": "shell",
	".bash": "shell",
	".zsh": "shell",
	".css": "css",
	".html": "html",
	".sql": "sql",
	".xml": "xml",
};

function fileExtension(filePath: string | undefined): string {
	if (filePath === undefined) return "";
	const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
	const base = filePath.slice(slash + 1).toLowerCase();
	const dot = base.lastIndexOf(".");
	return dot <= 0 ? "" : base.slice(dot);
}

function inferLanguage(filePath: string | undefined): string | undefined {
	const ext = fileExtension(filePath);
	return ext.length > 0 ? EXTENSION_LANGUAGE_MAP[ext] : undefined;
}

function detectStructuredFormat(ext: string, language: string | undefined): StructuredFormat | null {
	if (ext === ".jsonc" || language === "jsonc") return "jsonc";
	if (ext === ".json" || language === "json") return "json";
	if (ext === ".yaml" || ext === ".yml" || language === "yaml" || language === "yml") return "yaml";
	if (ext === ".toml" || language === "toml") return "toml";
	return null;
}

function detectTableFormat(ext: string, language: string | undefined): "csv" | "tsv" | null {
	if (ext === ".csv" || language === "csv") return "csv";
	if (ext === ".tsv" || language === "tsv") return "tsv";
	return null;
}

function isProseFile(ext: string, language: string | undefined): boolean {
	if (PROSE_EXTENSIONS.has(ext)) return true;
	return (
		language === "markdown" ||
		language === "md" ||
		language === "mdx" ||
		language === "rst" ||
		language === "asciidoc" ||
		language === "latex"
	);
}

function normalizeLineEndings(text: string): string {
	return text.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

function withNewFile(doc: DiffDocument, isNewFile: boolean): DiffDocument {
	if (!isNewFile) return doc;
	return {
		...doc,
		summary: { ...doc.summary, newFile: true },
	};
}

/**
 * Generate a bounded, redacted `DiffDocument` from in-memory `before` and `after` strings.
 * Never includes raw original file contents in the returned document. It goes to clients, streams and the ledger, so it
 * hides the values of secret names; `ownDiff` gives the terminal of the person who ran the edit the one that shows them.
 */
export function generateDiffDocument(input: DiffEngineInput): DiffDocument {
	const filePath = input.filePath;
	const language = input.language ?? inferLanguage(filePath);
	const isEmptyCreation = input.newFile === true && input.before.length === 0 && input.after.length === 0;
	const isNewFile =
		input.newFile === true || (input.newFile !== false && input.before.length === 0 && input.after.length > 0);

	if (input.before === input.after) {
		return {
			version: 1,
			kind: "empty",
			...(filePath !== undefined ? { filePath } : {}),
			...(language !== undefined ? { language } : {}),
			summary: { addedLines: 0, removedLines: 0, ...(isEmptyCreation ? { newFile: true } : {}) },
			body: {
				kind: "fallback",
				reason: "empty",
				message: isEmptyCreation ? "Empty file created" : "No changes",
			},
			truncated: false,
		};
	}

	if (hasBinaryNul(input.before) || hasBinaryNul(input.after)) {
		return {
			version: 1,
			kind: "binary",
			...(filePath !== undefined ? { filePath } : {}),
			...(language !== undefined ? { language } : {}),
			summary: { addedLines: 0, removedLines: 0, binary: true, ...(isNewFile ? { newFile: true } : {}) },
			body: { kind: "fallback", reason: "binary", message: "Binary file differs" },
			truncated: false,
		};
	}

	if (
		Buffer.byteLength(input.before, "utf8") > MAX_DIFF_INPUT_BYTES ||
		Buffer.byteLength(input.after, "utf8") > MAX_DIFF_INPUT_BYTES
	) {
		return {
			version: 1,
			kind: "code",
			...(filePath !== undefined ? { filePath } : {}),
			...(language !== undefined ? { language } : {}),
			summary: {
				addedLines: 0,
				removedLines: 0,
				skippedReason: DIFF_SKIPPED_NOTE,
				...(isNewFile ? { newFile: true } : {}),
			},
			body: { kind: "fallback", reason: "too-large", message: DIFF_SKIPPED_NOTE },
			truncated: true,
			truncationNote: DIFF_SKIPPED_NOTE,
		};
	}

	const normBefore = normalizeLineEndings(input.before);
	const normAfter = normalizeLineEndings(input.after);
	if (normBefore === normAfter) {
		return {
			version: 1,
			kind: "text",
			...(filePath !== undefined ? { filePath } : {}),
			...(language !== undefined ? { language } : {}),
			summary: { addedLines: 0, removedLines: 0, ...(isNewFile ? { newFile: true } : {}) },
			body: {
				kind: "fallback",
				reason: "text",
				message: "Line endings changed",
			},
			truncated: false,
		};
	}

	const safeBefore = redactMultilinePemBlocks(normBefore);
	const safeAfter = redactMultilinePemBlocks(normAfter);

	const spanBudget = createSpanBudget();
	const commonOpts = {
		...(filePath !== undefined ? { filePath } : {}),
		...(language !== undefined ? { language } : {}),
		spanBudget,
	};
	const asCode = (): DiffDocument => diffCode(safeBefore, safeAfter, { ...commonOpts, spanBudget: createSpanBudget() });
	const finalize = (doc: DiffDocument): DiffDocument => {
		const own = enforceDiffDocumentBudget(withNewFile(doc, isNewFile));
		const shared = hideKeyedSecrets(own, safeBefore, safeAfter, asCode);
		return shared === own ? own : keepOwnDiff(enforceDiffDocumentBudget(withNewFile(shared, isNewFile)), own);
	};

	// Fast-path huge single lines (e.g. 500 KiB minified bundle) directly to bounded code diff.
	if (exceedsSingleLineFastPath(safeBefore) || exceedsSingleLineFastPath(safeAfter)) {
		return finalize(diffCode(safeBefore, safeAfter, commonOpts));
	}

	const ext = fileExtension(filePath);
	const structuredFormat = detectStructuredFormat(ext, language);
	if (structuredFormat !== null) {
		// Empty YAML parses to `null`, which would collapse a new file into a single `$: null -> {...}` change.
		const structured =
			structuredFormat === "yaml" && safeBefore.length === 0
				? null
				: diffStructured(safeBefore, safeAfter, structuredFormat, commonOpts);
		if (structured !== null) return finalize(structured);
		return finalize(diffCode(safeBefore, safeAfter, commonOpts));
	}

	const tableFormat = detectTableFormat(ext, language);
	if (tableFormat !== null) {
		const table = diffTable(safeBefore, safeAfter, tableFormat, commonOpts);
		if (table !== null) return finalize(table);
		return finalize(diffCode(safeBefore, safeAfter, commonOpts));
	}

	if (isProseFile(ext, language)) {
		const prose = diffProse(safeBefore, safeAfter, commonOpts);
		if (prose !== null) return finalize(prose);
		return finalize(diffCode(safeBefore, safeAfter, commonOpts));
	}

	return finalize(diffCode(safeBefore, safeAfter, commonOpts));
}
