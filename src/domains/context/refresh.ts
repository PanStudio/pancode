// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DecisionLedgerEntry } from "../session/entries.js";
import { detectProjectType } from "../session/workspace/project-type.js";
import { indexedSourceFileCount } from "./bootstrap-project.js";
import type { BootstrapIo, BootstrapProgressSink } from "./bootstrap-types.js";
import { coordinateCodewikiWrite } from "./codewiki/coordinator.js";
import type { Fingerprint } from "./fingerprint.js";
import { tryReadPancodeMd } from "./pancode-md.js";
import { indexProgressSink } from "./progress.js";
import { readPancodeState, updatePancodeState } from "./state.js";
import { type RunWikiGenerateResult, runWikiGenerate, type WikiGenerate } from "./wiki/generate.js";
import { readWikiMeta } from "./wiki/meta.js";
import { readWikiSnapshot, type WikiSnapshot } from "./wiki/reader.js";

/**
 * `/context refresh` and `pancode context refresh`: rebuild the codemap index and
 * `.pancode` state while preserving authored handbook bytes. Derived navigation
 * stays in codewiki and the optional Markdown wiki.
 */

export interface RunContextRefreshInput {
	signal?: AbortSignal;
	decisions?: ReadonlyArray<DecisionLedgerEntry>;
	cwd?: string;
	io?: BootstrapIo;
	now?: () => Date;
	onProgress?: BootstrapProgressSink;
	wiki?: boolean;
	wikiOnlyPages?: ReadonlyArray<string>;
	wikiGenerate?: WikiGenerate;
	/**
	 * Resolved wire model id of the documenter's connection, recorded on the wiki
	 * metadata when `--wiki` updates run. Supplied by the CLI, which can load the
	 * providers contract; absent for callers that never trigger wiki generation.
	 */
	wikiModel?: string;
}

/**
 * What refresh found at PANCODE.md. "absent" covers missing, empty, and unreadable
 * files: an unavailable handbook is never an error here, because a
 * repository must stay fully usable without one.
 */
export type PancodeMdCuration = "unchanged" | "absent";

export interface RunContextRefreshResult {
	action: "refreshed";
	codewikiEntries: number;
	fingerprint: Fingerprint;
	pancodeMd: PancodeMdCuration;
	wiki?: RunWikiGenerateResult;
	hint?: string;
}

const NO_WIKI_HINT = "no wiki exists, so --wiki had nothing to update; run pancode context wiki to build one";

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : plural}`;
}

function summarizeReasons(reasons: readonly string[], limit = 2): string {
	const unique: string[] = [];
	for (const raw of reasons) {
		const trimmed = raw.trim();
		if (trimmed.length > 0 && !unique.includes(trimmed)) unique.push(trimmed);
	}
	if (unique.length === 0) return "";
	const shown = unique.slice(0, limit).join("; ");
	return unique.length > limit ? `${shown} (+${unique.length - limit} more)` : shown;
}

function formatPlainWikiRefreshHint(snapshot: WikiSnapshot): string | undefined {
	if (snapshot.publication === "absent") return undefined;

	const datePart = snapshot.updatedAt !== null ? `published ${snapshot.updatedAt}` : null;
	const issueReasons = snapshot.integrity.issues.map((issue) => `${issue.code}: ${issue.message}`);

	if (snapshot.publication === "unindexed") {
		const pageUnit = snapshot.pages.length === 1 && !snapshot.pagesTruncated ? "page" : "pages";
		const details = [
			`${snapshot.pages.length}${snapshot.pagesTruncated ? "+" : ""} ${pageUnit} on disk`,
			...(issueReasons.length > 0 ? [summarizeReasons(issueReasons)] : []),
		];
		return `wiki is unindexed (${details.join("; ")}); run pancode context wiki --status to inspect or pancode context wiki to rebuild`;
	}

	if (snapshot.publication === "invalid" || snapshot.integrity.state === "invalid") {
		const details = [
			...(datePart ? [datePart] : []),
			`${pluralize(snapshot.integrity.issues.length, "integrity issue")}${issueReasons.length > 0 ? `: ${summarizeReasons(issueReasons)}` : ""}`,
		];
		return `wiki is corrupt (${details.join("; ")}); run pancode context wiki --status to inspect or pancode context wiki --replan to rebuild`;
	}

	const contentPages = snapshot.pages.filter((page) => !page.generated);
	const inspectedPages = contentPages.length > 0 ? contentPages : snapshot.pages;
	const changedPages = inspectedPages.filter((page) => page.status === "changed");
	const unknownPages = inspectedPages.filter((page) => page.status === "unknown");

	const { completeness } = snapshot;
	const owed = completeness.pagesPending;
	const missingWritten = completeness.missingWrittenPaths.length;
	const hasOwed = owed > 0 || missingWritten > 0 || completeness.state === "incomplete";
	const hasStale = changedPages.length > 0;
	const hasUnknown =
		unknownPages.length > 0 ||
		snapshot.integrity.state === "degraded" ||
		snapshot.git.state === "unavailable" ||
		snapshot.pagesTruncated;

	const clauses: string[] = [];

	if (hasOwed) {
		if (owed > 0 && completeness.pagesPlanned > 0) {
			const missingSuffix = missingWritten > 0 ? `, ${missingWritten} missing on disk` : "";
			clauses.push(
				`wiki is incomplete: ${completeness.pagesWritten} of ${completeness.pagesPlanned} planned pages written, ${owed} owed${missingSuffix}`,
			);
		} else if (missingWritten > 0) {
			clauses.push(`wiki is incomplete: ${pluralize(missingWritten, "written page")} missing on disk`);
		} else {
			clauses.push(
				`wiki is incomplete: ${completeness.pagesWritten} of ${completeness.pagesPlanned} planned pages written`,
			);
		}
	}

	if (hasStale) {
		const changedDeps = new Set<string>();
		let depsTruncated = false;
		for (const page of changedPages) {
			if (page.changedDependenciesTruncated) depsTruncated = true;
			for (const dep of page.changedDependencies) changedDeps.add(dep.path);
		}
		const depPart =
			changedDeps.size > 0
				? `, ${changedDeps.size}${depsTruncated ? "+" : ""} changed dep${changedDeps.size === 1 ? "" : "s"}`
				: "";
		clauses.push(
			`wiki is stale (${changedPages.length} of ${pluralize(inspectedPages.length, "page")} changed${depPart})`,
		);
	}

	if (hasUnknown) {
		const reasons = [
			...issueReasons,
			...(snapshot.git.state === "unavailable" ? [snapshot.git.reason ?? "git comparison unavailable"] : []),
			...(snapshot.pagesTruncated ? ["wiki inventory capped"] : []),
			...unknownPages.flatMap((page) => page.reasons),
		];
		const reasonSummary = summarizeReasons(reasons);
		const countPart =
			unknownPages.length > 0
				? `${unknownPages.length} of ${pluralize(inspectedPages.length, "page")} unverified`
				: "freshness unverified";
		clauses.push(`wiki freshness is unknown (${countPart}${reasonSummary ? `: ${reasonSummary}` : ""})`);
	}

	if (clauses.length === 0) return undefined;

	const action = hasStale
		? "run pancode context refresh --wiki or pancode context wiki --update"
		: hasOwed
			? "run pancode context wiki --update to resume"
			: "run pancode context wiki --status to inspect or pancode context wiki --update";
	const publishedSuffix = datePart ? `; ${datePart}` : "";
	return `${clauses.join("; ")}${publishedSuffix}; ${action}`;
}

export async function runContextRefresh(input: RunContextRefreshInput = {}): Promise<RunContextRefreshResult> {
	input.signal?.throwIfAborted();
	const cwd = input.cwd ?? process.cwd();
	const now = input.now ?? (() => new Date());
	const prev = readPancodeState(cwd);
	const hasWiki = readWikiMeta(cwd) !== null;
	const projectType = prev?.projectType ?? detectProjectType(cwd);
	const indexedAt = now().toISOString();

	input.onProgress?.({
		phase: "codewiki",
		status: "started",
		message: "reconciling codemap",
		stages: input.wiki && hasWiki ? ["codewiki", "generate", "state"] : ["codewiki", "state"],
	});
	let fingerprint: Fingerprint | undefined;
	let pancodeMd: PancodeMdCuration = "absent";
	const coordinated = await coordinateCodewikiWrite(
		cwd,
		(current) => ({
			kind: "ensure",
			cwd,
			language: projectType,
			current,
			previous: readPancodeState(cwd)?.fingerprint ?? null,
		}),
		{
			onProgress: indexProgressSink(input.onProgress),
			...(input.signal ? { signal: input.signal } : {}),
			afterCommit: (result, workspace) => {
				fingerprint = result.fingerprint;
				pancodeMd = tryReadPancodeMd(workspace)?.ok ? "unchanged" : "absent";
				const entries = indexedSourceFileCount(result.codewiki);
				input.onProgress?.({
					phase: "codewiki",
					status: "completed",
					message: `index current; ${entries} source files`,
					current: entries,
					total: entries,
				});
				updatePancodeState(
					workspace,
					(latest) => ({
						projectType,
						fingerprint: result.fingerprint,
						codewikiVersion: result.codewiki.version,
						lastSessionAt: latest?.lastSessionAt ?? indexedAt,
						lastIndexedAt: indexedAt,
					}),
					result.codewiki,
				);
			},
		},
	);
	if (!coordinated || !fingerprint) throw new Error("codewiki refresh transaction did not commit");
	const codewiki = coordinated.codewiki;

	const entries = indexedSourceFileCount(codewiki);
	let wikiResult: RunWikiGenerateResult | undefined;
	let hint: string | undefined;
	if (input.wiki === true && hasWiki) {
		wikiResult = await runWikiGenerate({
			cwd,
			mode: "update",
			...(input.decisions ? { decisions: input.decisions } : {}),
			model: input.wikiModel ?? "unresolved-documenter-connection",
			...(input.wikiOnlyPages && input.wikiOnlyPages.length > 0 ? { onlyPages: input.wikiOnlyPages } : {}),
			...(input.wikiGenerate ? { generate: input.wikiGenerate } : {}),
			...(input.onProgress ? { onProgress: input.onProgress } : {}),
		});
	} else if (input.wiki === true) {
		// --wiki with no wiki on disk used to return silently, so an operator who
		// asked for an update got a bare "codemap rebuilt" and no way to tell the
		// request had been dropped.
		hint = NO_WIKI_HINT;
	} else {
		hint = formatPlainWikiRefreshHint(await readWikiSnapshot(cwd));
	}

	const committedPancodeMd = pancodeMd as PancodeMdCuration;
	input.io?.stdout(`pancode context refresh: codemap reconciled (${entries} source file${entries === 1 ? "" : "s"})\n`);
	input.onProgress?.({ phase: "state", status: "completed", message: "project state saved" });
	input.onProgress?.({
		phase: "done",
		status: wikiResult?.status === "failed" ? "failed" : "completed",
		message: wikiResult?.status === "failed" ? "context refreshed; wiki update failed" : "context refreshed",
	});
	return {
		action: "refreshed",
		codewikiEntries: entries,
		fingerprint,
		pancodeMd: committedPancodeMd,
		...(wikiResult ? { wiki: wikiResult } : {}),
		...(hint ? { hint } : {}),
	};
}
