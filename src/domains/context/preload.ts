// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { relative } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import type { ProjectPreloadMode } from "../../core/telemetry/session-vocabulary.js";
import type { ProjectPromptContext } from "./contract.js";
import { renderProjectContextFragment, renderUserContextFragment } from "./pancode-md.js";
import { safePrefixOffsets, sourceLineCount } from "./preload-prefix.js";

/**
 * Full-preload limits, in UTF-16 code units and rendered lines. The line cap
 * leaves room for a handbook written to the 200-line guideline plus its support
 * fragments; the character cap admits those lines at ~160 units each, the density of
 * a handbook written one rule per line, and only stops pathological line lengths. A partial preload is not a safe
 * fallback: small models rarely follow the omission notice to read the rest, so
 * the rules past the cut never reach them.
 */
export const FULL_PROJECT_CONTEXT_MAX_CHARS = 36_000;
export const FULL_PROJECT_CONTEXT_MAX_LINES = 220;
export type ProjectPreloadReason = "size" | "lines" | "no-pancode-md";
export interface ProjectPreloadSource {
	path: string;
	contentHash: string;
	availableChars: number;
	availableLines: number;
	includedChars: number;
	includedLines: number;
	includedRange: [number, number] | null;
	omittedRange: [number, number] | null;
	omissionReason: "budget" | null;
}
export interface ProjectPreloadClass {
	mode: ProjectPreloadMode;
	/** Available rendered UTF-16 code units; retained for historical readers. */
	chars: number;
	/** Available rendered lines, including the final split segment. */
	lines: number;
	reason: ProjectPreloadReason | null;
	nearLimit: boolean;
	label: string;
	/** Additive snapshot accounting; absent in historical full/synopsis records. */
	includedChars?: number;
	includedLines?: number;
	sources?: ProjectPreloadSource[];
	omittedSupportFragments?: number;
	providerSupportsTools?: boolean | null;
}
const renderedLines = (text: string): number => (text.length === 0 ? 0 : text.split("\n").length);

function coverage(path: string, source: string, included: string): ProjectPreloadSource {
	const availableLines = sourceLineCount(source);
	const includedLines = sourceLineCount(included);
	return {
		path,
		contentHash: sha256Hex(source),
		availableChars: source.length,
		availableLines,
		includedChars: included.length,
		includedLines,
		includedRange: includedLines === 0 ? null : [1, includedLines],
		omittedRange: included.length === source.length ? null : [includedLines + 1, availableLines],
		omissionReason: included.length === source.length ? null : "budget",
	};
}

/** One selector owns delivered text and reporting; it never re-parses authored markers. */
export function selectProjectPreload(
	context: ProjectPromptContext,
	providerSupportsTools: boolean | null = null,
	options: { maxChars?: number; maxBytes?: number; externalReadTools?: boolean; cwd?: string } = {},
): { text: string; classification: ProjectPreloadClass } {
	const maxChars = options.maxChars ?? FULL_PROJECT_CONTEXT_MAX_CHARS;
	const maxBytes = options.maxBytes;
	const exceedsSize = (text: string): boolean =>
		text.length > maxChars || (maxBytes !== undefined && Buffer.byteLength(text, "utf8") > maxBytes);
	const fits = (text: string): boolean => !exceedsSize(text) && renderedLines(text) <= FULL_PROJECT_CONTEXT_MAX_LINES;
	// Delivery follows explicit source ownership on the prompt context: callers
	// that exclude the user handbook (workers, external peers) omit `userHandbook`.
	const preloadSources: Array<{ path: string; source: string; kind: "user" | "project" }> = [
		...(context.userHandbook !== undefined ? [{ ...context.userHandbook, kind: "user" as const }] : []),
		...context.handbookSources.map((entry) => ({ ...entry, kind: "project" as const })),
	];
	const hasUserSource = context.userHandbook !== undefined;
	const hasProjectSources = context.handbookSources.length > 0;
	const chars = context.text.length;
	const lines = renderedLines(context.text);
	let bindingReason: ProjectPreloadReason | null = null;
	const classify = (
		text: string,
		mode: ProjectPreloadMode,
		sources: ProjectPreloadSource[],
		omittedSupportFragments: number,
	): ProjectPreloadClass => {
		const includedChars = text.length;
		const includedLines = renderedLines(text);
		const omittedIndices = sources
			.map((source, index) => (source.omissionReason !== null ? index : -1))
			.filter((index) => index !== -1);
		const omittedFiles = omittedIndices.flatMap((index) => {
			const source = sources[index];
			return source !== undefined ? [source] : [];
		});
		const omittedUser = omittedIndices.some((index) => preloadSources[index]?.kind === "user");
		const omittedProject = omittedIndices.some((index) => preloadSources[index]?.kind === "project");
		const reason =
			mode === "none"
				? "no-pancode-md"
				: mode !== "partial"
					? null
					: (bindingReason ?? (exceedsSize(context.text) ? "size" : "lines"));
		const coverageLabel = omittedFiles
			.map((source) => {
				const rel = relative(options.cwd ?? process.cwd(), source.path);
				const path = !rel ? "PANCODE.md" : relativePathEscapes(rel) ? source.path : rel;
				const loaded =
					reason === "size"
						? `${source.includedChars.toLocaleString("en-US")} of ${source.availableChars.toLocaleString("en-US")} characters`
						: `${source.includedLines} of ${source.availableLines} lines`;
				return `${path}: first ${loaded} loaded; lines ${source.omittedRange?.join("-")} left out`;
			})
			.join("; ");
		const shortenAdvice =
			omittedUser && !omittedProject
				? "Shorten the user handbook."
				: omittedUser && omittedProject
					? "Shorten the user and project instructions."
					: !hasProjectSources && hasUserSource
						? "Shorten the user handbook."
						: "Shorten the project instructions.";
		return {
			mode,
			chars,
			lines,
			includedChars,
			includedLines,
			sources,
			omittedSupportFragments,
			providerSupportsTools,
			reason,
			nearLimit: mode === "full" && (chars > maxChars * 0.9 || lines > FULL_PROJECT_CONTEXT_MAX_LINES * 0.9),
			label:
				mode === "full"
					? `all ${lines} lines loaded`
					: mode === "none"
						? "none found"
						: `${coverageLabel || "Project support instructions left out"}${omittedSupportFragments > 0 ? `; ${omittedSupportFragments} support fragments left out` : ""} (${reason === "size" ? `${maxChars.toLocaleString("en-US")}-character` : `${FULL_PROJECT_CONTEXT_MAX_LINES}-line`} preload limit, including supporting instructions). ${shortenAdvice}`,
		};
	};
	if (fits(context.text)) {
		const sources = preloadSources.map(({ path, source }) => coverage(path, source, source));
		// Support fragments and the user handbook keep `context.text` nonempty without a project handbook;
		// the project preload class reports the project handbook, so it stays `none` when none loaded (FW-7).
		return {
			text: context.text,
			classification: classify(context.text, context.handbookSources.length === 0 ? "none" : "full", sources, 0),
		};
	}
	const projectRetrieval =
		providerSupportsTools === false
			? "Remaining source text is unavailable to this connection and cannot be recovered with tools in this session. Paths are source references."
			: options.externalReadTools
				? "External read tools are unknown. If available and permitted, read the listed omitted physical lines with your file-reading tool. Otherwise report the missing guidance to the parent. Reads use current disk content, which may differ from the captured source."
				: `${providerSupportsTools === null ? "If tools are available, read" : "Read"} each omitted suffix with read({path: ABSOLUTE_PATH, offset: FIRST_OMITTED_LINE, limit: 200}); continue as needed. Reads use current disk content, which may differ from the captured source.`;
	const mixedRetrieval =
		providerSupportsTools === false
			? "Remaining source text is unavailable to this connection and cannot be recovered with tools in this session. Paths are source references."
			: options.externalReadTools
				? "External read tools are unknown. If available and permitted, read only omitted project handbook physical lines with your file-reading tool (remaining user handbook text lies outside the workspace; shorten it to load in full). Otherwise report the missing guidance to the parent. Reads use current disk content, which may differ from the captured source."
				: `${providerSupportsTools === null ? "If tools are available, read" : "Read"} only omitted project handbook suffixes with read({path: ABSOLUTE_PATH, offset: FIRST_OMITTED_LINE, limit: 200}); continue as needed. Remaining user handbook text lies outside the workspace and cannot be recovered with workspace read tools; shorten the user handbook to load it in full. Reads use current disk content, which may differ from the captured source.`;
	const userOnlyRetrieval =
		"Remaining user handbook text lies outside the workspace and cannot be recovered with workspace read tools. Shorten the user handbook to load it in full.";
	const headerLines = (omittedUser: boolean, omittedProject: boolean): [string, string, string] => {
		if (omittedUser && omittedProject) {
			return [
				"<project-preload>",
				"Incomplete authored prefixes/excerpts: omitted guidance is not known from this preload. Read omitted project handbook sources before relying on project guidance.",
				mixedRetrieval,
			];
		}
		if (omittedUser) {
			return [
				"<project-preload>",
				"Incomplete user handbook prefix/excerpt: omitted user guidance is not known from this preload.",
				userOnlyRetrieval,
			];
		}
		if (!hasProjectSources && hasUserSource) {
			return [
				"<project-preload>",
				"Incomplete preload: omitted support fragments are not known from this preload.",
				"Shorten the user handbook to leave room for all supporting instructions.",
			];
		}
		return [
			"<project-preload>",
			"Incomplete authored prefixes/excerpts: omitted guidance is not known from this preload. Read the selected sources before relying on project guidance.",
			projectRetrieval,
		];
	};
	const reachableHeaders: Array<[string, string, string]> = !hasUserSource
		? [headerLines(false, hasProjectSources)]
		: hasProjectSources
			? [headerLines(false, true), headerLines(true, false), headerLines(true, true)]
			: [headerLines(true, false), headerLines(false, false)];
	const reservedHeader = ([0, 1, 2] as const).map((lineIndex) =>
		reachableHeaders.reduce((longest, candidate) => {
			const next = candidate[lineIndex];
			return Buffer.byteLength(next, "utf8") > Buffer.byteLength(longest, "utf8") || next.length > longest.length
				? next
				: longest;
		}, reachableHeaders[0]?.[lineIndex] ?? ""),
	);
	const totals = preloadSources.map(({ source }) => sourceLineCount(source));
	const sourceRecord = (path: string, kind: "user" | "project", included: string, omitted: string): string =>
		kind === "user"
			? `User handbook ${JSON.stringify(path)} (${omitted === "none" ? "outside workspace" : "outside workspace; shorten to load in full"}): included physical lines ${included}; omitted physical lines ${omitted}.`
			: `${JSON.stringify(path)}: included physical lines ${included}; omitted physical lines ${omitted}.`;
	const reservedRecords = preloadSources.map(({ path, kind }, index) =>
		sourceRecord(path, kind, `none/${totals[index]}-${totals[index]}`, `none/${totals[index]}-${totals[index]} (budget)`),
	);
	const notice = (header: readonly string[], records: string[], omitted: number): string =>
		[...header, ...records, `Support fragments omitted: ${omitted}.`, "</project-preload>"].join("\n");
	const reservedNotice = notice(reservedHeader, reservedRecords, context.supportFragments.length);
	if (!fits(reservedNotice))
		throw new Error(`project preload metadata-budget overflow for ${preloadSources.length} handbook sources`);
	const excerpts = preloadSources.map(() => "");
	const fragments = preloadSources.map(() => "");
	const assemble = (metadata: string, support: readonly string[] = []): string =>
		[metadata, ...fragments.filter(Boolean), ...support].join("\n\n");
	// Allocate nearest first, while fragments retain the original user-then-ancestor order.
	for (let index = preloadSources.length - 1; index >= 0; index--) {
		const entry = preloadSources[index];
		if (!entry) continue;
		const { path, source, kind } = entry;
		for (const offset of safePrefixOffsets(source, maxChars).slice(1)) {
			const previous = fragments[index] ?? "";
			const slice = source.slice(0, offset);
			fragments[index] =
				kind === "user" ? renderUserContextFragment(slice, path) : renderProjectContextFragment(slice, path);
			if (!fits(assemble(reservedNotice))) {
				bindingReason ??= exceedsSize(assemble(reservedNotice)) ? "size" : "lines";
				fragments[index] = previous;
				break;
			}
			excerpts[index] = slice;
		}
	}
	const support: string[] = [];
	for (const fragment of context.supportFragments) {
		if (fits(assemble(reservedNotice, [...support, fragment]))) support.push(fragment);
	}
	const sources = preloadSources.map(({ path, source }, index) => coverage(path, source, excerpts[index] ?? ""));
	const omittedUser = sources.some(
		(source, index) => source.omissionReason !== null && preloadSources[index]?.kind === "user",
	);
	const omittedProject = sources.some(
		(source, index) => source.omissionReason !== null && preloadSources[index]?.kind === "project",
	);
	const records = sources.map((source, index) =>
		sourceRecord(
			source.path,
			preloadSources[index]?.kind ?? "project",
			source.includedRange?.join("-") ?? "none",
			source.omittedRange ? `${source.omittedRange.join("-")} (budget)` : "none",
		),
	);
	const omitted = context.supportFragments.length - support.length;
	const text = assemble(notice(headerLines(omittedUser, omittedProject), records, omitted), support);
	if (!fits(text)) throw new Error("project preload budget postcondition failed");
	return { text, classification: classify(text, "partial", sources, omitted) };
}
