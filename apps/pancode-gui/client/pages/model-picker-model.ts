// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ModelSelectionRefusal } from "../../contracts/common.js";

// Refused-model recovery choices and connection capability labels. Pure, so node:test covers it.

/** A refusal's replacements belong only to the exact connection that refused the request. */
export function modelRefusalChoices(refusal: ModelSelectionRefusal | null | undefined, connection: string): string[] {
	return refusal?.connectionId === connection ? refusal.availableModels : [];
}

/** Expand only capability marks the runtime reports; cached capabilities do not imply health. */
export function capabilityLabels(marks: string): string[] {
	const labels: Record<string, string> = {
		C: "Chat",
		T: "Tools",
		R: "Reasoning",
		V: "Vision",
		E: "Embeddings",
		K: "Rerank",
		F: "Fill in the middle",
	};
	return Object.entries(labels).flatMap(([mark, label]) => (marks.includes(mark) ? [label] : []));
}
