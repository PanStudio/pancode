// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Whether a project has had its first launchpad. First boot per project shows the full wordmark at every tier; every
 * later launch picks its brand form by fit. The launchpad paints at Stage 0, so this module stays a leaf: one
 * `existsSync` to answer, one empty marker file to record, and nothing else.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "./hash.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { resolvePancodeDirs } from "./xdg.js";

const answers = new Map<string, boolean>();

function marker(root?: string): string {
	return join(resolvePancodeDirs().state, "welcome", root ? join("seen", sha256Hex(root)) : "tour-seen");
}

/**
 * First-seen state for a project (`root` given) or the user-wide onboarding tour (`root` omitted).
 * An unreadable state dir counts as seen so a misread never repeats first-boot UI.
 */
export function welcomeSeen(root?: string): boolean {
	const path = marker(root);
	const known = answers.get(path);
	if (known !== undefined) return known;
	let seen = true;
	try {
		seen = existsSync(path);
	} catch {
		seen = true;
	}
	answers.set(path, seen);
	return seen;
}

/** Records a project launchpad (`root` given) or the onboarding tour (`root` omitted). */
export function markWelcomeSeen(root?: string): void {
	const path = marker(root);
	if (!root) answers.set(path, true);
	try {
		if (!existsSync(path)) safeResourceWrite(path, "", { durable: false });
	} catch {
		// The marker is a courtesy, never a reason to disturb the session.
	}
}
