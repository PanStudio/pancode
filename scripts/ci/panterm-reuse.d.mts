// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export interface PantermArchivePin {
	group: "macos" | "linux-win";
	artifact: string;
	file: string;
	sha256: string;
}
export interface PantermPins {
	schema: 1;
	pantermVersion: string;
	treeSha: string;
	sourceRunId: number;
	sourceCommit: string;
	sourceBranch: string;
	sourceReleaseTag?: string;
	archives: Record<string, PantermArchivePin>;
}
export function readPantermPins(path?: string): PantermPins;
export function classifyChangedPaths(paths: ReadonlyArray<string>): "full" | "site-only" | "docs-only";
