// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ACP_CONNECTION_MODEL_LIMIT } from "../../contracts/runtime.js";

export { ACP_CONNECTION_MODEL_LIMIT } from "../../contracts/runtime.js";
// The route picker's model decisions: a refused model's recovery choices, a cut catalog, and capability labels.
// Pure, so node:test covers it.

export interface ModelOption {
	readonly value: string;
	readonly label: string;
}

/** Older servers omit this detail; a generic failure must never invent recovery choices. */
export function modelSelectionRefusal(problem: unknown): {
	code: "model_not_declared";
	connectionId: string | null;
	requestedModel: string | null;
	availableModels: string[];
	remedy: string;
} | null {
	if (!problem || typeof problem !== "object" || !("modelSelection" in problem)) return null;
	const detail = problem.modelSelection;
	if (!detail || typeof detail !== "object") return null;
	if (
		!("code" in detail) ||
		detail.code !== "model_not_declared" ||
		!("connectionId" in detail) ||
		!(detail.connectionId === null || (typeof detail.connectionId === "string" && detail.connectionId.length <= 128)) ||
		!("requestedModel" in detail) ||
		!(
			detail.requestedModel === null ||
			(typeof detail.requestedModel === "string" && detail.requestedModel.length <= 256)
		) ||
		!("availableModels" in detail) ||
		!Array.isArray(detail.availableModels) ||
		detail.availableModels.length > ACP_CONNECTION_MODEL_LIMIT ||
		!detail.availableModels.every(
			(value): value is string => typeof value === "string" && value.length > 0 && value.length <= 256,
		) ||
		!("remedy" in detail) ||
		typeof detail.remedy !== "string" ||
		detail.remedy.length > 1024
	)
		return null;
	return {
		code: detail.code,
		connectionId: detail.connectionId,
		requestedModel: detail.requestedModel,
		availableModels: [...new Set(detail.availableModels)],
		remedy: detail.remedy,
	};
}

/** A refusal's replacements belong only to the exact connection that refused the request. */
export function modelRefusalChoices(refusal: ReturnType<typeof modelSelectionRefusal>, connection: string): string[] {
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
