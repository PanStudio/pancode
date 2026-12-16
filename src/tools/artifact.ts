// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { artifactDefaultPath, PANCODE_ARTIFACT_DIR, PANCODE_PROJECT_DIR } from "../core/artifact-paths.js";
import { isSameOrDescendant } from "../core/path-containment.js";
import { ensureProjectIgnore } from "../core/project-ignore.js";
import { ToolNames } from "../core/tool-names.js";
import type { DiffDocument } from "../core/views/diff-model.js";
import { StringEnum } from "../engine/ai.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { generateDiffDocument } from "./diff-engine.js";
import { formatDiffFilePath } from "./edit-diff.js";
import { type AtomicPublishResult, publishFileAtomically, withFileMutationQueue } from "./file-mutation-queue.js";
import { resolveToCwd } from "./path-utils.js";
import type { ToolInvokeOptions } from "./registry/contract.js";
import { artifactToolLanding, hookLandingRefusal, publishTargetAdmission } from "./tool-landing.js";
import type { ToolResult } from "./tool-spec.js";

/**
 * The artifact tool: named document writers. kind=plan|review|report writes
 * a Markdown artifact and leaves the turn open so the model writes a reply
 * the operator can read (one line is enough).
 *
 * Placement: gateway. The gateway propagates `details.kind` and `details.paths`
 * from this result unchanged so `/views` still lists the document. The agent-tool
 * adapter then sets an event's `details.kind` to the result kind ("ok"), so a
 * reader of tool events takes the artifact's kind from the call's arguments.
 * The write is an atomic publish (temp file, fsync, rename) so a failed write
 * never leaves a half-written artifact behind.
 *
 * A pathless call lands under `.pancode/artifacts/`, not in the repo working
 * tree. A turn nobody asked for a file from used to drop REPORT.md into the
 * project root, which the operator then had to notice and delete; the working
 * tree holds files a human asked for, and everything PanCode generates on its own
 * belongs in the gitignored project directory. An explicit `path` still writes
 * wherever the caller says, inside the workspace. See core/artifact-paths.ts
 * and docs/architecture/artifact-placement.md.
 *
 * Skills are not artifacts: a skill is a SKILL.md folder written with the
 * ordinary write tool and validated by the skills loader on load. The
 * skill-authoring shipped skill documents the format.
 */

const ARTIFACT_KINDS = ["plan", "review", "report"] as const;
type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

interface ArtifactToolDeps {
	getCwd?: () => string;
}

function cwdFromDeps(deps?: ArtifactToolDeps): string {
	return deps?.getCwd?.() ?? process.cwd();
}

async function writeArtifact(
	kind: ArtifactKind,
	args: Record<string, unknown>,
	cwd: string,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const content = typeof args.content === "string" ? args.content : "";
	if (content.length === 0) return { kind: "error", message: `artifact: kind=${kind} requires non-empty content` };
	const rawPath =
		typeof args.path === "string" && args.path.trim().length > 0 ? args.path.trim() : artifactDefaultPath(kind);
	const target = resolveToCwd(rawPath, cwd);
	if (!isSameOrDescendant(target, cwd)) {
		return { kind: "error", message: `artifact: path escapes workspace root: ${target}` };
	}
	const moved = hookLandingRefusal("artifact", options?.hookLanding, target, cwd);
	if (moved !== null) return { kind: "error", message: moved };
	const admitTarget = publishTargetAdmission("artifact", options?.hookLanding, options?.writeTargetViolation);
	const title = typeof args.title === "string" ? args.title.trim() : "";
	const body = title.length > 0 && !content.trimStart().startsWith("#") ? `# ${title}\n\n${content}` : content;
	if (target.startsWith(`${path.join(cwd, PANCODE_PROJECT_DIR)}${path.sep}`)) ensureProjectIgnore(cwd);
	const bytes = Buffer.byteLength(body, "utf8");
	let published: AtomicPublishResult;
	let diffDoc: DiffDocument | undefined;
	try {
		const result = await withFileMutationQueue(target, async () => {
			const previous = await stat(target).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
			if (previous && !previous.isFile()) throw new Error("Refusing directory or non-file target");
			let skipDiff = Math.max(previous?.size ?? 0, bytes) > 1024 * 1024;
			let previousContent = "";
			if (previous && !skipDiff) {
				const handle = await open(target, "r");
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
			const nextDiffDoc = skipDiff
				? undefined
				: generateDiffDocument({
						filePath: formatDiffFilePath(cwd, target),
						before: previousContent,
						after: body,
						newFile: previous === null,
					});
			const file = await publishFileAtomically(target, body, admitTarget ? { admitTarget } : {});
			return { file, diffDoc: nextDiffDoc };
		});
		published = result.file;
		diffDoc = result.diffDoc;
	} catch (err) {
		return { kind: "error", message: `artifact: ${err instanceof Error ? err.message : String(err)}` };
	}
	const rel = path.relative(cwd, target) || rawPath;
	return {
		kind: "ok",
		output: `wrote ${kind} artifact (${bytes}B) to ${rel}${published.durabilityWarning ? `\n${published.durabilityWarning}` : ""}`,
		// shownBytes is the artifact's real size; the ledger otherwise measures
		// this confirmation sentence (a 4753B plan rendered as "60B", #76).
		details: {
			kind,
			paths: [target],
			observation: { shownBytes: bytes },
			file: { before: published.before, after: published.after },
			...(diffDoc ? { diffDoc } : {}),
		},
	};
}

export function createArtifactTool(deps: ArtifactToolDeps = {}): BuiltinToolSurface {
	return {
		name: ToolNames.Artifact,
		description: `Write a named artifact: kind=plan|review|report writes a Markdown document and leaves the turn open so you can reply to the operator (one line is enough). Without an explicit path it lands in ${PANCODE_ARTIFACT_DIR}/ (PLAN.md, REVIEW.md, REPORT.md); pass path only when the user asked for a file at a specific place.`,
		parameters: Type.Object({
			kind: StringEnum(ARTIFACT_KINDS, { description: "Artifact kind." }),
			content: Type.String({ description: "Full Markdown body." }),
			title: Type.Optional(Type.String({ description: "Heading added when content does not start with #." })),
			path: Type.Optional(
				Type.String({ description: "Override the default artifact path; must stay inside the workspace." }),
			),
		}),
		describeHookLanding: (args) => artifactToolLanding(args, cwdFromDeps(deps)),
		async run(args, options): Promise<ToolResult> {
			const kind = typeof args.kind === "string" ? args.kind : "";
			if (!(ARTIFACT_KINDS as ReadonlyArray<string>).includes(kind)) {
				return { kind: "error", message: `artifact: kind must be plan, review, or report; got '${kind}'` };
			}
			return writeArtifact(kind as ArtifactKind, args, cwdFromDeps(deps), options);
		},
	};
}
