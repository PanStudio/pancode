// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { GLYPH } from "../core/glyphs.js";
import { activatedNativeSwitch, runningBuildIsStale } from "../core/running-build.js";

/** One footer notice; `ttlMs: 0` pins it until the process ends. */
export type StaleBuildNotify = (notice: { level: "warning"; text: string; key: string; ttlMs?: number }) => void;

/**
 * Checks at a turn boundary whether the build this session loaded was
 * replaced on disk or superseded by a newly activated native version.
 * The first time it says what that means; a short pinned line then stays
 * in the footer, and `/restart` clears it with the process.
 * No timer: the check runs only when called.
 */
export function createStaleBuildNotice(
	notify: StaleBuildNotify,
	check: () => { stale: boolean; nativeVersion?: string | null } = () => {
		if (runningBuildIsStale().stale) return { stale: true };
		const next = activatedNativeSwitch();
		return next !== null ? { stale: true, nativeVersion: next.version } : { stale: false };
	},
): () => void {
	let told = false;
	return () => {
		if (told) return;
		const state = check();
		if (!state.stale) return;
		told = true;
		if (state.nativeVersion !== undefined) {
			const label = state.nativeVersion ? `PanCode ${state.nativeVersion}` : "A new PanCode version";
			notify({
				level: "warning",
				text: `${label} is installed. Run /restart to resume this session on the new version.`,
				key: "build:stale",
			});
			notify({ level: "warning", text: `update ready ${GLYPH.sep} /restart`, key: "build:stale:pin", ttlMs: 0 });
			return;
		}
		notify({
			level: "warning",
			text:
				"The build this session runs was replaced on disk. Loaded code is unchanged, features not yet loaded may fail, and /restart resumes this session on the new build.",
			key: "build:stale",
		});
		notify({ level: "warning", text: `build replaced ${GLYPH.sep} /restart`, key: "build:stale:pin", ttlMs: 0 });
	};
}
