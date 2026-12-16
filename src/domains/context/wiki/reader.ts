// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readWikiSnapshotInWorker } from "../codewiki/coordinator.js";
import type { ReadWikiSnapshotOptions, WikiSnapshot } from "./reader-types.js";

export { formatWikiRead, resolveWikiPage, wikiPageId } from "./reader-format.js";
export type {
	ReadWikiSnapshotOptions,
	WikiCompletenessState,
	WikiDependencyChange,
	WikiDependencyChangeKind,
	WikiGitState,
	WikiGitStatus,
	WikiIntegrity,
	WikiIntegrityIssue,
	WikiIntegrityIssueCode,
	WikiIntegrityState,
	WikiPageResolution,
	WikiPublicationState,
	WikiReadPageStatus,
	WikiSnapshot,
	WikiSnapshotCompleteness,
	WikiSnapshotPage,
} from "./reader-types.js";

/**
 * Read a bounded, strictly read-only snapshot of `.pancode/wiki` and live
 * workspace source evidence in a dedicated short-lived worker thread.
 */
export function readWikiSnapshot(cwd: string, options?: ReadWikiSnapshotOptions): Promise<WikiSnapshot> {
	return readWikiSnapshotInWorker(cwd, options);
}
