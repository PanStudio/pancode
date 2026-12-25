// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Whether the operator has met PanCode's tour: one `existsSync` to answer, one empty marker file to record. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { safeResourceWrite } from "./safe-resource-write.js";
import { resolvePancodeDirs } from "./xdg.js";

let answer: boolean | undefined;
const marker = (): string => join(resolvePancodeDirs().state, "welcome", "tour-seen");

/** An unreadable state dir counts as seen, so a misread never repeats the tour's offer. */
export function welcomeSeen(): boolean {
	try {
		answer ??= existsSync(marker());
	} catch {
		answer = true;
	}
	return answer;
}

export function markWelcomeSeen(): void {
	answer = true;
	try {
		if (!existsSync(marker())) safeResourceWrite(marker(), "", { durable: false });
	} catch {
		// The marker is a courtesy, never a reason to disturb the session.
	}
}
