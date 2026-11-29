// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { pancodeStateDir } from "../../core/xdg.js";

/** The admission store. The file itself keys its one cross-process transaction lock (capacity-lease.ts). */
export function capacityStatePath(): string {
	return join(pancodeStateDir(), "dispatch-admission.json");
}

/**
 * Whether the admission store exists, decided under its transaction lock, so a reader waits out a writer that is
 * creating it (the first drain) rather than reading the gate as open mid-transaction. A lock error surfaces as it
 * does from the store's own locked reads. Loads no store code, so `pancode fleet status` with no store stays small.
 */
export function capacityStateExistsLocked(): boolean {
	const path = capacityStatePath();
	return withStateFileLockSync(path, () => existsSync(path));
}
