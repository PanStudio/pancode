// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** Per-million rates, the shape of a catalog model's `cost` (Pi `ModelCost`). */
export interface CatalogRowRates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/**
 * What a connection's own listing priced one model at, and the limits it published (R52: OpenRouter `/models/user`
 * for the connection's key). It stands in for the public catalog row of that model on that connection.
 */
export interface CatalogRow {
	cost: CatalogRowRates & { tiers?: Array<CatalogRowRates & { inputTokensAbove: number }> };
	contextWindow?: number;
	maxTokens?: number;
}

const CATALOG_ROW_MAX_TIERS = 16;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rate(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function rates(value: unknown): CatalogRowRates | null {
	if (!isRecord(value)) return null;
	const { input, output, cacheRead, cacheWrite } = value;
	if (!rate(input) || !rate(output) || !rate(cacheRead) || !rate(cacheWrite)) return null;
	return { input, output, cacheRead, cacheWrite };
}

function limit(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A well-formed copy of `value`, or null when any rate or limit is malformed. */
export function parseCatalogRow(value: unknown): CatalogRow | null {
	if (!isRecord(value) || !isRecord(value.cost)) return null;
	const base = rates(value.cost);
	if (base === null) return null;
	const row: CatalogRow = { cost: base };
	const tiers = value.cost.tiers;
	if (tiers !== undefined) {
		if (!Array.isArray(tiers) || tiers.length > CATALOG_ROW_MAX_TIERS) return null;
		const parsed: Array<CatalogRowRates & { inputTokensAbove: number }> = [];
		for (const tier of tiers) {
			const tierRates = rates(tier);
			const above = isRecord(tier) ? tier.inputTokensAbove : undefined;
			if (tierRates === null || typeof above !== "number" || !Number.isSafeInteger(above) || above < 0) return null;
			parsed.push({ ...tierRates, inputTokensAbove: above });
		}
		if (parsed.length > 0) row.cost.tiers = parsed;
	}
	if (value.contextWindow !== undefined) {
		if (!limit(value.contextWindow)) return null;
		row.contextWindow = value.contextWindow;
	}
	if (value.maxTokens !== undefined) {
		if (!limit(value.maxTokens)) return null;
		row.maxTokens = value.maxTokens;
	}
	return row;
}
