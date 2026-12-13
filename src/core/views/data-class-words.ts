// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared data-class words for every surface (terminal, CLI, refusal text and the GUI client).
 * Pure and browser-safe: imports no Node builtins (#50).
 */

import type { DataClassFact } from "../data-class.js";

/** One-line reminder shown beside free pricing so zero cost is never read as local (#50). */
export const NO_CHARGE_NOTE = "No charge says nothing about where the data goes.";

/** Human-readable data-class label, marking operator-declared statements explicitly (#50). */
export function dataClassWord(fact: DataClassFact): string {
	const base = fact.class === "yours" ? "Yours" : fact.class === "no-retention" ? "Hosted, nothing kept" : "Hosted";
	return fact.source === "declared" ? `${base} (your statement)` : base;
}
