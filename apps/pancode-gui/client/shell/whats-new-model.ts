// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** One release's user-facing `### What's new` Markdown body from `/api/whats-new` (#54). */
export interface WhatsNewSection {
	readonly version: string;
	readonly date: string | null;
	readonly markdown: string;
}

type VersionTriple = readonly [number, number, number];

function versionTriple(version: string): VersionTriple | null {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version.trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareTriples(a: VersionTriple, b: VersionTriple): number {
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * The previous version to query release notes since, or null when no automatic dialog should open (#54).
 * A browser with no stored version is a fresh visit rather than an upgrade, so the caller records
 * `running` immediately and shows nothing; a stored version older than `running` is returned; the same
 * or a newer version returns null.
 */
export function whatsNewSince(seen: string | null, running: string): string | null {
	if (seen === null) return null;
	const seenTriple = versionTriple(seen);
	const runningTriple = versionTriple(running);
	if (seenTriple === null || runningTriple === null) return null;
	return compareTriples(seenTriple, runningTriple) < 0 ? seen.trim() : null;
}
