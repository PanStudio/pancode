// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
type Triple = [number, number, number];

export function versionTriple(version: string): Triple | null {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version.trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareTriples(a: Triple, b: Triple): number {
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export interface ChangelogSection {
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
	const from = versionTriple(range.from);
	const to = versionTriple(range.to);
	if (from === null || to === null) return [];
	return sections.filter(
		(section) => compareTriples(section.triple, from) > 0 && compareTriples(section.triple, to) <= 0,
	);
}
