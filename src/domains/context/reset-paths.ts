// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { realpathInside } from "./contained-path.js";

export type ResetPathKind = "file" | "dir";
type ResetPathOwner = "cwd" | "projectRoot" | "both";

/**
 * What `/context reset` removes: context PanCode generated for this project,
 * with expected entry kind and owning root (`compiled-handbook*` always lives
 * at `pancodeProjectRoot(cwd)`; `handbook-ledger.json` is written at `cwd` by
 * `context init` and at `pancodeProjectRoot(cwd)` by `context init --verify`).
 * `.pancode/proposals` stays scoped to `cwd` because proposals written at a
 * parent root (`--propose` there or `--verify --apply`, which instructs
 * `--accept` from that root) belong to the parent root, not subdirectories.
 */
const ACCUMULATED_CONTEXT_SPECS = [
	{ path: ".pancode/codemap.json", kind: "file", owner: "cwd" },
	{ path: ".pancode/codewiki.json", kind: "file", owner: "cwd" },
	{ path: ".pancode/state.json", kind: "file", owner: "cwd" },
	{ path: ".pancode/state/compiled-handbook.md", kind: "file", owner: "projectRoot" },
	{ path: ".pancode/state/compiled-handbook.json", kind: "file", owner: "projectRoot" },
	{ path: ".pancode/state/compiled-handbook-timeout.json", kind: "file", owner: "projectRoot" },
	{ path: ".pancode/state/handbook-ledger.json", kind: "file", owner: "both" },
	{ path: ".pancode/handoffs", kind: "dir", owner: "cwd" },
	{ path: ".pancode/proposals", kind: "dir", owner: "cwd" },
] as const satisfies ReadonlyArray<{ path: string; kind: ResetPathKind; owner: ResetPathOwner }>;

/** What `/context reset` removes: context PanCode generated for this project. */
export const ACCUMULATED_CONTEXT_PATHS = [
	".pancode/codemap.json",
	".pancode/codewiki.json",
	".pancode/state.json",
	".pancode/state/compiled-handbook.md",
	".pancode/state/compiled-handbook.json",
	".pancode/state/compiled-handbook-timeout.json",
	".pancode/state/handbook-ledger.json",
	".pancode/handoffs",
	".pancode/proposals",
] as const;

/**
 * Kept, and said to be kept. `.pancode/wiki` and `.pancode/artifacts` are
 * PanCode-written rather than operator-authored, so they do not belong with the
 * handbooks and overlay directories on merit; they are listed because the reset
 * reports exactly two categories and a reader takes anything absent from both to
 * be gone. The wiki is the most expensive artifact in `.pancode` (one model
 * dispatch per page), and leaving preserved authored/artifact paths unnamed made
 * a reset look like it had discarded files it had not touched.
 */
export const PRESERVED_CONTEXT_PATHS = [
	"PANCODE.md",
	"PANCODE.override.md",
	".pancode/rules",
	".pancode/profile.yaml",
	".pancode/agents",
	".pancode/skills",
	".pancode/prompts",
	".pancode/playbooks",
	".pancode/wiki",
	".pancode/artifacts",
] as const;

export function contextPathIn(cwd: string, relPath: string): string {
	return join(cwd, ...relPath.split("/"));
}

/**
 * Resolve `relPath` under `cwd` for reset only when every parent directory
 * component below `cwd` is a non-symlink directory inside `cwd` and the leaf
 * itself is a non-symlink entry of the expected kind inside `cwd`. Never
 * traverses linked parents and preserves unexpected entry types.
 */
export function resolveRemovableContextPath(cwd: string, relPath: string, kind: ResetPathKind): string | null {
	const segments = relPath.split("/").filter((segment) => segment.length > 0);
	if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) return null;
	let current = cwd;
	for (let index = 0; index < segments.length - 1; index += 1) {
		current = join(current, segments[index] as string);
		try {
			const stat = lstatSync(current);
			if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
			if (!realpathInside(current, cwd)) return null;
		} catch {
			return null;
		}
	}
	const target = join(current, segments[segments.length - 1] as string);
	try {
		const stat = lstatSync(target);
		if (stat.isSymbolicLink()) return null;
		if (kind === "file" ? !stat.isFile() : !stat.isDirectory()) return null;
		if (!realpathInside(target, cwd)) return null;
		return target;
	} catch {
		return null;
	}
}

interface RemovableContextTarget {
	ownerRoot: string;
	relPath: string;
	displayPath: string;
	absPath: string;
	kind: ResetPathKind;
}

/**
 * Resolve every removable accumulated context entry for `cwd`, matching each
 * entry's actual owning root (`cwd` vs `pancodeProjectRoot(cwd)`) so reset
 * previews and execution stay aligned from subdirectories too.
 */
export function resolveAccumulatedContextTargets(cwd: string): RemovableContextTarget[] {
	const resolvedCwd = resolve(cwd);
	const projectRoot = resolve(pancodeProjectRoot(resolvedCwd));
	const sameRoot = projectRoot === resolvedCwd;
	const seen = new Set<string>();
	const targets: RemovableContextTarget[] = [];
	for (const entry of ACCUMULATED_CONTEXT_SPECS) {
		const roots =
			entry.owner === "cwd"
				? [resolvedCwd]
				: entry.owner === "projectRoot"
					? [projectRoot]
					: sameRoot
						? [resolvedCwd]
						: [resolvedCwd, projectRoot];
		for (const ownerRoot of roots) {
			const absPath = resolveRemovableContextPath(ownerRoot, entry.path, entry.kind);
			if (absPath === null) continue;
			let key = absPath;
			try {
				key = realpathSync(absPath);
			} catch {
				// `resolveRemovableContextPath` already checked `realpathInside`; fall back to lexical path.
			}
			if (seen.has(key)) continue;
			seen.add(key);
			const displayPath = ownerRoot === resolvedCwd ? entry.path : relative(resolvedCwd, absPath).split(sep).join("/");
			targets.push({ ownerRoot, relPath: entry.path, displayPath, absPath, kind: entry.kind });
		}
	}
	return targets;
}

/** What a reset in `cwd` would touch right now, measured on disk, for the chooser that asks first. */
export function contextResetPreview(cwd: string): { removes: string[]; keeps: string[]; handbook: boolean } {
	const present = (relPath: string): boolean => existsSync(contextPathIn(cwd, relPath));
	return {
		removes: resolveAccumulatedContextTargets(cwd).map((target) => target.displayPath),
		keeps: PRESERVED_CONTEXT_PATHS.filter((relPath) => relPath !== "PANCODE.md" && present(relPath)),
		handbook: resolveRemovableContextPath(cwd, "PANCODE.md", "file") !== null,
	};
}
