// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Sealed-result reader for worker transcript blocks. The projection lives in
 * the dispatch domain (`src/domains/dispatch/run-result-facts.ts`) so ACP terminal
 * fleet frames report the same facts the TUI footer renders (#ACP-02).
 */

export type { RunResultRead } from "../domains/dispatch/run-result-facts.js";
export {
	readRunResultFacts as readWorkerRunResultFacts,
	readRunResultFactsForReplay as readWorkerRunResultFactsForReplay,
	runResultReader as workerRunResultReader,
} from "../domains/dispatch/run-result-facts.js";
