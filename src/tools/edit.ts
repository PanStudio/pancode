// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFile, stat } from "node:fs/promises";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import { Type } from "typebox";
import { isSameOrDescendant } from "../core/path-containment.js";
import { ToolNames } from "../core/tool-names.js";
import { DIFF_SKIPPED_NOTE } from "../core/views/diff-rows.js";
import { StringEnum } from "../engine/ai.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import {
	applyEditsToNormalizedContent,
	applyLargeExactEdits,
	type Edit,
	type EditDiffDocumentResult,
	formatDiffFilePath,
	generateEditDiffDocument,
	normalizeToLF,
	prepareEditArguments,
	restoreLineEndings,
	stripBom,
	UNREADABLE_EDITS,
} from "./edit-diff.js";
import { PublishError, publishFileAtomically, withFileMutationQueue } from "./file-mutation-queue.js";
import { harnessRecipeWriteNote } from "./harness-note.js";
import {
	CELL_OPERATIONS,
	editNotebook,
	isNotebookPath,
	NOTEBOOK_CELL_TYPES,
	NOTEBOOK_MAX_BYTES,
	readCellOperations,
} from "./notebook-edit.js";
import { resolveMutationTarget } from "./path-utils.js";
import { hookLandingRefusal, publishTargetAdmission } from "./tool-landing.js";
import type { ToolResult } from "./tool-spec.js";

const DIFF_LIMIT = 1024 * 1024;
const VALIDATION_CHUNK = 64 * 1024;

async function invalidUtf8Offset(bytes: Buffer): Promise<number> {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let failingStart = 0;
	for (let start = 0; start < bytes.length; start += VALIDATION_CHUNK) {
		try {
			decoder.decode(bytes.subarray(start, start + VALIDATION_CHUNK), { stream: true });
		} catch {
			failingStart = start;
			break;
		}
		failingStart = Math.min(start + VALIDATION_CHUNK, bytes.length);
		await yieldImmediate();
	}
	// Include the previous code point when a sequence crosses the chunk boundary.
	let start = Math.max(0, failingStart - 4);
	while (start > 0 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start -= 1;
	const narrow = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let sequenceStart = start;
	const end = Math.min(bytes.length, failingStart + VALIDATION_CHUNK);
	for (let i = start; i < end; i += 1) {
		try {
			if (narrow.decode(bytes.subarray(i, i + 1), { stream: true }).length > 0) sequenceStart = i + 1;
		} catch {
			return sequenceStart;
		}
		if ((i - start + 1) % 1024 === 0) await yieldImmediate();
	}
	return sequenceStart;
}

async function classifyEndings(bytes: Buffer): Promise<"\n" | "\r\n"> {
	let crlf = false;
	let lf = false;
	let nextYield = VALIDATION_CHUNK;
	for (let i = 0; i < bytes.length; i += 1) {
		if (bytes[i] === 0) throw new Error(`NUL byte at byte offset ${i}; refusing binary input`);
		if (bytes[i] === 13) {
			if (bytes[i + 1] !== 10) throw new Error("Mixed or bare-CR line endings are unsupported; nothing was normalized");
			crlf = true;
			i += 1;
		} else if (bytes[i] === 10) lf = true;
		if (crlf && lf) throw new Error("Mixed or bare-CR line endings are unsupported; nothing was normalized");
		if (i >= nextYield) {
			nextYield = i + VALIDATION_CHUNK;
			await yieldImmediate();
		}
	}
	return crlf ? "\r\n" : "\n";
}

const editEntrySchema = Type.Object({
	oldText: Type.String({ description: "Exact unique text to replace; must not overlap other edits." }),
	newText: Type.String({ description: "Replacement text." }),
});

const cellOperationSchema = Type.Object({
	op: StringEnum(CELL_OPERATIONS),
	cell: Type.Union([Type.Integer(), Type.String()], {
		description: "Cell number as read shows it, or its id; insert goes after it, 0 at the top.",
	}),
	source: Type.Optional(Type.String({ description: "Whole cell source." })),
	type: Type.Optional(StringEnum(NOTEBOOK_CELL_TYPES, { description: "Default code on insert." })),
});

const CELLS_SHAPE_REFUSAL =
	'edit: nothing changed. cells must be an array of objects: [{"op":"replace"|"insert"|"delete","cell":<number as read shows it, or the cell id>,"source":"<whole cell source>","type":"code"|"markdown"|"raw"}]. Example: {"path":"lab.ipynb","cells":[{"op":"insert","cell":3,"source":"df.describe()"}]}.';

/** The one shape `edits` takes, shown in every refusal of another shape. */
const EDITS_SHAPE_REFUSAL =
	'edit: nothing changed. edits must be an array of objects, each with exactly two string fields: [{"oldText":"<exact text now in the file>","newText":"<replacement>"}]. Example: {"path":"src/app.py","edits":[{"oldText":"retries = 3","newText":"retries = 5"}]}. Send the array itself, with every oldText and newText inside its own object.';

export const editTool: BuiltinToolSurface = {
	name: ToolNames.Edit,
	description:
		"Edit one file with exact text replacements. Each oldText must match a unique region of the original file; matching tries exact text first, then quote/dash/NFKC and trailing-space normalization, then indentation relaxation. Several non-overlapping edits to one file go in one call. Files above 1 MiB require exact matches and skip diffs to bound allocation. Refuses NUL bytes, invalid UTF-8, and mixed or bare-CR line endings. LF replacement text adopts the file's LF or CRLF endings; the UTF-8 BOM is preserved. On a .ipynb notebook oldText matches cell source as read shows it, cells replaces, inserts or deletes whole cells, and a changed code cell loses its stale outputs. Publishes atomically through symlinks with mode bits preserved. External writers are not locked; the last rename wins. Returned file identities describe publication, not a precondition on an earlier model read.",
	parameters: Type.Object({
		path: Type.String({ description: "File path (relative or absolute)." }),
		edits: Type.Optional(Type.Array(editEntrySchema, { description: "One or more targeted replacements." })),
		cells: Type.Optional(Type.Array(cellOperationSchema, { description: "Notebook cell changes." })),
	}),
	prepareArguments: prepareEditArguments,
	async run(rawArgs, options): Promise<ToolResult> {
		// Normalize here too so direct run() callers (not just registry-admitted
		// calls) accept the top-level and JSON-string shapes. Idempotent.
		const args = prepareEditArguments(rawArgs);
		const pathArg = typeof args.path === "string" ? args.path : null;
		if (!pathArg) return { kind: "error", message: "edit: missing path argument" };
		if (args[UNREADABLE_EDITS] === true || (args.edits !== undefined && !Array.isArray(args.edits))) {
			return { kind: "error", message: EDITS_SHAPE_REFUSAL };
		}
		const edits: Edit[] = Array.isArray(args.edits) ? (args.edits as Edit[]) : [];
		const cells = args.cells === undefined ? [] : readCellOperations(args.cells);
		if (!cells) return { kind: "error", message: CELLS_SHAPE_REFUSAL };
		const notebook = isNotebookPath(pathArg);
		if (cells.length > 0 && !notebook) {
			return { kind: "error", message: "edit: nothing changed. cells applies to a Jupyter notebook (.ipynb); use edits." };
		}
		if (edits.length === 0 && cells.length === 0) return { kind: "error", message: EDITS_SHAPE_REFUSAL };
		const { path: filePath, physical } = resolveMutationTarget(pathArg);
		const moved = hookLandingRefusal("edit", options?.hookLanding, filePath);
		if (moved !== null) return { kind: "error", message: moved };
		const admitTarget = publishTargetAdmission("edit", options?.hookLanding, options?.writeTargetViolation);

		try {
			return await withFileMutationQueue(
				filePath,
				async () => {
					const info = await stat(filePath);
					if (!info.isFile()) throw new Error("Refusing directory or non-file target");
					if (notebook && info.size > NOTEBOOK_MAX_BYTES) {
						throw new Error(`notebook is above the ${NOTEBOOK_MAX_BYTES / 1024 / 1024} MiB parse limit`);
					}
					const bytes = await readFile(filePath);
					const originalEnding = await classifyEndings(bytes);
					let rawContent: string;
					try {
						rawContent = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
					} catch {
						throw new Error(`Invalid UTF-8 at byte offset ${await invalidUtf8Offset(bytes)}`);
					}
					const { bom, text: content } = stripBom(rawContent);
					let finalContent: string;
					let diff: EditDiffDocumentResult | undefined;
					let summary = `${edits.length} replacement(s)`;
					if (notebook) {
						const result = editNotebook(normalizeToLF(content), edits, cells, pathArg, filePath);
						finalContent = bom + restoreLineEndings(result.content, originalEnding);
						diff = result.diff;
						summary = result.summary;
					} else if (bytes.length > DIFF_LIMIT) {
						finalContent = bom + applyLargeExactEdits(content, edits, originalEnding);
					} else {
						const applied = applyEditsToNormalizedContent(normalizeToLF(content), edits, pathArg);
						finalContent = bom + restoreLineEndings(applied.newContent, originalEnding);
						if (Buffer.byteLength(finalContent, "utf8") <= DIFF_LIMIT) {
							diff = generateEditDiffDocument(applied.baseContent, applied.newContent, {
								filePath: formatDiffFilePath(process.cwd(), filePath),
							});
						}
					}
					const file = await publishFileAtomically(filePath, finalContent, admitTarget ? { admitTarget } : {});
					const harnessNote = await harnessRecipeWriteNote(filePath);
					// The validation nudge is point-of-failure conditioning: measured on
					// a live 35B coder worker, the model edited correctly and then spent
					// its remaining calls "validating" with navigation tools (code_nav
					// deps) until the loop guard aborted the run. Naming the real
					// validation path on the mutation result is the deterministic channel
					// every agent sees at exactly the moment it matters. A file outside
					// the workspace has no check to rerun, so it gets no nudge.
					const validate = isSameOrDescendant(filePath, process.cwd())
						? ` Validate now: ${
								notebook ? "run the notebook" : "rerun the failing test or verify"
							}; navigation tools do not validate edits.`
						: "";
					return {
						kind: "ok",
						output: `edited ${pathArg}: ${summary}.${validate}${!diff ? `\nnote: ${DIFF_SKIPPED_NOTE}` : ""}${file.durabilityWarning ? `\n${file.durabilityWarning}` : ""}${harnessNote !== null ? `\n${harnessNote}` : ""}`,
						details: {
							file: { before: file.before, after: file.after },
							...(diff ? { diffDoc: diff.diffDoc, textHunks: diff.textHunks } : {}),
							firstChangedLine: diff?.firstChangedLine,
							paths: [filePath],
						},
					};
				},
				physical,
			);
		} catch (err) {
			const msg = err instanceof PublishError ? err.detail : err instanceof Error ? err.message : String(err);
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT") {
				return {
					kind: "error",
					message: `edit: Nothing was published. ${msg}. File not found at ${pathArg}. The path may be wrong. Try: code_nav, find, glob, or ls to locate it.`,
				};
			}
			return { kind: "error", message: `edit: Nothing was published. ${msg}` };
		}
	},
};
