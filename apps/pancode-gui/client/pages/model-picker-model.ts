// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ModelSelectionRefusal } from "../../contracts/common.js";
import { ACP_CONNECTION_MODEL_LIMIT } from "../../contracts/runtime.js";

// The route picker's model decisions: a refused model's recovery choices, a cut catalog, and capability labels.
// Pure, so node:test covers it.

export interface ModelOption {
	readonly value: string;
	readonly label: string;
}

/** A refusal's replacements belong only to the exact connection that refused the request. */
export function modelRefusalChoices(refusal: ModelSelectionRefusal | null | undefined, connection: string): string[] {
	return refusal?.connectionId === connection ? refusal.availableModels : [];
}

/** True when the catalog is as long as the wire allows, so a model the operator wants may be cut. */
export const catalogMayBeCut = (models: readonly string[], limit = ACP_CONNECTION_MODEL_LIMIT): boolean =>
	models.length >= limit;

/** After a connection change, keep the model only if the new connection lists it; otherwise use its default. */
export function modelAfterConnectionChange(model: string, models: readonly string[] | null): string {
	return model !== "" && models !== null && models.includes(model) ? model : "";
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
