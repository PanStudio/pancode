// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { open, stat } from "node:fs/promises";
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import { DIFF_SKIPPED_NOTE } from "../core/views/diff-rows.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { type EditDiffDocumentResult, formatDiffFilePath, generateEditDiffDocument } from "./edit-diff.js";
import { PublishError, publishFileAtomically, withFileMutationQueue } from "./file-mutation-queue.js";
import { harnessRecipeWriteNote } from "./harness-note.js";
import { absolutePathMissingRoot, resolveMutationTarget } from "./path-utils.js";
import { hookLandingRefusal, publishTargetAdmission } from "./tool-landing.js";
import type { ToolResult } from "./tool-spec.js";

/** Below this many lines a whole-file rewrite costs about as much as an edit. */
const PARTIAL_REWRITE_MIN_LINES = 20;

/**
 * A rewrite that left at least two thirds of an existing file in place was a
 * partial change sent as the whole file. A local model trimming a notes file
 * rewrote it with write six times in one run and never called edit, resending
 * every line each time. The note steers the next change to edit without
 * refusing this write: a deliberate full rewrite stays legitimate.
 */
function partialRewriteNote(previousContent: string, diff: EditDiffDocumentResult): string | null {
	const oldLines = previousContent.split("\n").length - (previousContent.endsWith("\n") ? 1 : 0);
	if (oldLines < PARTIAL_REWRITE_MIN_LINES) return null;
	const kept = oldLines - diff.removedLines;
	if (kept * 3 < (kept + Math.max(diff.removedLines, diff.addedLines)) * 2) return null;
	return `${kept} of ${oldLines} lines were unchanged. For a partial change to an existing file use edit, which sends only the replaced text; keep write for new files and full rewrites.`;
}

export const writeTool: BuiltinToolSurface = {
	name: ToolNames.Write,
	description:
		"Write a UTF-8 text file, creating parent directories and overwriting an existing file. Use edit for a partial change. Publishes atomically through symlinks, preserving mode bits. External writers are not locked and the last rename wins.",
	parameters: Type.Object({
		path: Type.String({ description: "File path (relative or absolute)." }),
		content: Type.String({ description: "Full UTF-8 file contents." }),
	}),
	async run(args, options): Promise<ToolResult> {
		const pathArg = typeof args.path === "string" ? args.path : null;
		if (!pathArg) return { kind: "error", message: "write: missing path argument" };
		const content =
			typeof args.content === "string" ? args.content : args.content === undefined ? null : String(args.content);
		if (content === null) return { kind: "error", message: "write: missing content argument" };
		const intended = absolutePathMissingRoot(pathArg);
		if (intended !== null) {
			return {
				kind: "error",
				message: `write: ${pathArg} is relative and repeats this workspace's own path; use ${intended}`,
			};
		}
		const { path: filePath, physical } = resolveMutationTarget(pathArg);
		const moved = hookLandingRefusal("write", options?.hookLanding, filePath);
		if (moved !== null) return { kind: "error", message: moved };
		const admitTarget = publishTargetAdmission("write", options?.hookLanding, options?.writeTargetViolation);
		try {
			const bytes = Buffer.byteLength(content, "utf8");
			const { file, diff, previousEndedWithNewline, skipDiff, unchanged, partialRewrite } = await withFileMutationQueue(
				filePath,
				async () => {
					const previous = await stat(filePath).catch((error: NodeJS.ErrnoException) => {
						if (error.code === "ENOENT") return null;
						throw error;
					});
					if (previous && !previous.isFile()) throw new Error("Refusing directory or non-file target");
					let skipDiff = Math.max(previous?.size ?? 0, bytes) > 1024 * 1024;
					let previousContent = "";
					if (previous && !skipDiff) {
						const handle = await open(filePath, "r");
						try {
							// The sentinel bounds the actual read even if an external writer
							// grows or replaces the file after the earlier metadata check.
							const buffer = Buffer.allocUnsafe(1024 * 1024 + 1);
							let total = 0;
							while (total < buffer.length) {
								const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
								if (bytesRead === 0) break;
								total += bytesRead;
							}
							skipDiff = total > 1024 * 1024;
							if (!skipDiff) previousContent = buffer.toString("utf8", 0, total);
						} finally {
							await handle.close();
						}
					}
					const diffResult = skipDiff
						? undefined
						: generateEditDiffDocument(previousContent, content, {
								filePath: formatDiffFilePath(process.cwd(), filePath),
								newFile: previous === null,
							});
					const file = await publishFileAtomically(filePath, content, admitTarget ? { admitTarget } : {});
					// Only a diffed overwrite can prove the bytes did not change.
					const unchanged = previous !== null && !skipDiff && previousContent === content;
					return {
						file,
						diff: diffResult,
						previousEndedWithNewline: previousContent.endsWith("\n"),
						skipDiff,
						unchanged,
						partialRewrite:
							previous !== null && diffResult !== undefined && !unchanged
								? partialRewriteNote(previousContent, diffResult)
								: null,
					};
				},
				physical,
			);
			let output = `wrote ${bytes}B to ${pathArg}`;
			if (skipDiff) output += `\nnote: ${DIFF_SKIPPED_NOTE}`;
			if (file.durabilityWarning) output += `\n${file.durabilityWarning}`;
			if (previousEndedWithNewline && !content.endsWith("\n")) {
				output += `\nnote: ${pathArg} no longer ends with a newline; the previous content did`;
			}
			if (partialRewrite !== null) output += `\nnote: ${partialRewrite}`;
			const harnessNote = await harnessRecipeWriteNote(filePath);
			if (harnessNote !== null) output += `\n${harnessNote}`;
			// The transcript ledger sizes a call from details.observation.shownBytes
			// before it falls back to the length of the returned text. A write's
			// text is a confirmation sentence, so without this the ledger printed
			// the sentence's length as the file size.
			return {
				kind: "ok",
				output,
				details: {
					file: { before: file.before, after: file.after },
					...(diff ? { diffDoc: diff.diffDoc, textHunks: diff.textHunks } : {}),
					paths: [filePath],
					...(unchanged ? { unchanged: true } : {}),
					observation: { shownBytes: bytes },
				},
			};
		} catch (err) {
			const msg = err instanceof PublishError ? err.detail : err instanceof Error ? err.message : String(err);
			return { kind: "error", message: `write: Nothing was published. ${msg}` };
		}
	},
};
