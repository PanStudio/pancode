// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readPancodeVersion, resolvePackageRoot } from "./package-root.js";

type Triple = [number, number, number];

export function versionTriple(version: string): Triple | null {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version.trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareTriples(a: Triple, b: Triple): number {
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

interface ParsedVersion {
	triple: Triple;
	prerelease: readonly string[];
}

function parseVersion(version: string): ParsedVersion | null {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?/u.exec(version.trim());
	if (!match) return null;
	return {
		triple: [Number(match[1]), Number(match[2]), Number(match[3])],
		prerelease: match[4] ? match[4].split(".") : [],
	};
}

function compareParsedVersions(a: ParsedVersion, b: ParsedVersion): number {
	const byTriple = compareTriples(a.triple, b.triple);
	if (byTriple !== 0) return byTriple;
	if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
	if (a.prerelease.length === 0) return 1;
	if (b.prerelease.length === 0) return -1;
	const shared = Math.min(a.prerelease.length, b.prerelease.length);
	for (let i = 0; i < shared; i++) {
		const idA = a.prerelease[i] ?? "";
		const idB = b.prerelease[i] ?? "";
		if (idA === idB) continue;
		const numA = /^\d+$/u.test(idA);
		const numB = /^\d+$/u.test(idB);
		if (numA && numB) return Number(idA) - Number(idB);
		if (numA !== numB) return numA ? -1 : 1;
		return idA < idB ? -1 : 1;
	}
	return a.prerelease.length - b.prerelease.length;
}

function compareVersions(a: string, b: string): number {
	const parsedA = parseVersion(a);
	const parsedB = parseVersion(b);
	if (parsedA === null || parsedB === null) return 0;
	return compareParsedVersions(parsedA, parsedB);
}

interface ChangelogSection {
	heading: string;
	version: string;
	triple: Triple;
	date: string | null;
	lines: string[];
}

/**
 * Each `## 1.2.3 - 2026-01-02` or Keep a Changelog `## [1.2.3] - 2026-01-02` section, newest first as written.
 * With a range, only the sections newer than `from` up to `to`; none when either bound is not a version.
 */
export function changelogSections(changelog: string, range?: { from: string; to: string }): ChangelogSection[] {
	const sections: ChangelogSection[] = [];
	for (const line of changelog.split("\n")) {
		const heading = /^##\s+\[?v?(\d+\.\d+\.\d+[^\s\]]*)\]?(?:\s+-\s+(\d{4}-\d{2}-\d{2}))?/u.exec(line);
		const triple = heading ? versionTriple(heading[1] ?? "") : null;
		if (heading && triple)
			sections.push({ heading: line, version: heading[1] ?? "", triple, date: heading[2] ?? null, lines: [] });
		else sections.at(-1)?.lines.push(line);
	}
	if (!range) return sections;
	if (parseVersion(range.from) === null || parseVersion(range.to) === null) return [];
	return sections.filter(
		(section) => compareVersions(section.version, range.from) > 0 && compareVersions(section.version, range.to) <= 0,
	);
}

/** One release's user-facing `### What's new` Markdown body from CHANGELOG.md (#54). */
export interface WhatsNewSection {
	version: string;
	date: string | null;
	markdown: string;
}

const WHATS_NEW_HEADING = /^###\s+What['’]s new\s*$/iu;
const SUBSECTION_HEADING = /^###\s+/u;

function extractWhatsNew(lines: readonly string[]): string | null {
	let start = -1;
	for (let i = 0; i < lines.length; i++) {
		if (WHATS_NEW_HEADING.test(lines[i] ?? "")) {
			start = i + 1;
			break;
		}
	}
	if (start === -1) return null;
	const body: string[] = [];
	for (let i = start; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (SUBSECTION_HEADING.test(line)) break;
		body.push(line);
	}
	const trimmed = body.join("\n").trim();
	return trimmed.length > 0 ? trimmed : null;
}

/** Read the shipped CHANGELOG.md beside package.json, or null when absent (#54). */
export function readPackagedChangelog(): string | null {
	try {
		return readFileSync(join(resolvePackageRoot(), "CHANGELOG.md"), "utf8");
	} catch {
		// An install without its changelog has neither What's new pages nor fixed-report entries (#54).
		return null;
	}
}

/**
 * The `### What's new` Markdown body of each matching release section, newest first (#54).
 * With a range, every section newer than `from` up to `to` that carries a block; without a
 * range, the running version's own section (or empty when that section carries no block),
 * falling back to the newest section at or below the running version only when the running
 * version has no section in the changelog.
 */
export function whatsNewSections(changelog: string, range?: { from: string; to: string }): WhatsNewSection[] {
	if (range !== undefined) {
		const result: WhatsNewSection[] = [];
		for (const section of changelogSections(changelog, range)) {
			const markdown = extractWhatsNew(section.lines);
			if (markdown !== null) result.push({ version: section.version, date: section.date, markdown });
		}
		return result;
	}
	const runningVersion = readPancodeVersion();
	const running = versionTriple(runningVersion);
	const sections = changelogSections(changelog);
	if (running !== null) {
		const current =
			sections.find((section) => compareVersions(section.version, runningVersion) === 0) ??
			sections.find((section) => compareTriples(section.triple, running) === 0);
		if (current !== undefined) {
			const markdown = extractWhatsNew(current.lines);
			return markdown !== null ? [{ version: current.version, date: current.date, markdown }] : [];
		}
	}
	for (const section of sections) {
		if (running !== null && compareVersions(section.version, runningVersion) > 0) continue;
		const markdown = extractWhatsNew(section.lines);
		if (markdown !== null) return [{ version: section.version, date: section.date, markdown }];
	}
	return [];
}
