// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

const SAFE_RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Run, fleet, gate and grant ids are generated base36 or prefixed hex. They become file or directory names under
 * state roots, so anything outside the safe id alphabet is refused before a path is built from it.
 */
export function isSafeRunId(runId: string): boolean {
	return SAFE_RUN_ID_PATTERN.test(runId);
}
