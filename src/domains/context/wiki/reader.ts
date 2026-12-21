// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readWikiSnapshotInWorker } from "../codewiki/coordinator.js";
import type { ReadWikiSnapshotOptions, WikiSnapshot } from "./reader-types.js";

export { formatWikiRead, resolveWikiPage } from "./reader-format.js";
export type { WikiSnapshot, WikiSnapshotPage } from "./reader-types.js";

/**
 * Read a bounded, strictly read-only snapshot of `.pancode/wiki` and live
 * workspace source evidence in a dedicated short-lived worker thread.
 */
export function readWikiSnapshot(cwd: string, options?: ReadWikiSnapshotOptions): Promise<WikiSnapshot> {
	return readWikiSnapshotInWorker(cwd, options);
}
