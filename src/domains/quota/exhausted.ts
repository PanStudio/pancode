// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { STREAM_QUOTA_TTL_MS } from "./observed.js";
import type { UsageSnapshot } from "./types.js";

/** Whether a window's stated model scope covers this model; a window without a scope covers every model. */
export function windowAppliesToModel(window: { scope?: string | undefined }, wireModelId: string): boolean {
	const rawScope = window.scope?.trim();
	if (rawScope === undefined || rawScope.length === 0) return true;
	const model = wireModelId.trim().toLowerCase();
	if (model.length === 0) return false;
	const scope = rawScope.toLowerCase();
	if (model === scope) return true;
	const scopeTokens = scope.split(/[^a-z0-9]+/u).filter((token) => token.length > 0);
	if (scopeTokens.length === 0) return false;
	const modelTokens = new Set(model.split(/[^a-z0-9]+/u).filter((token) => token.length > 0));
	return scopeTokens.every((token) => modelTokens.has(token));
}

/** The model family a response-header window names only in its key ("7d_opus"); a usage poll states a scope. */
const HEADER_FAMILY = /_(opus|sonnet|haiku|fable|mythos)$/u;

/**
 * Whether the readings held for one account say it refuses this model now, for a surface that shows it. Admission and
 * route order judge fresh readings by their own stricter rules.
 *
 * The newest reading decides, and its refusal stands until the reset it names, or for the stream TTL when it names none.
 * A window measured full refuses only where the provider gave no verdict and neither credits nor overage pay past it.
 */
export function isQuotaExhausted(readings: ReadonlyArray<UsageSnapshot>, wireModelId: string, nowMs: number): boolean {
	const newestFirst = [...readings].sort((left, right) => (right.fetchedAt ?? "").localeCompare(left.fetchedAt ?? ""));
	for (const [index, reading] of newestFirst.entries()) {
		const stands = (resetsAt: string | null | undefined): boolean =>
			resetsAt ? Date.parse(resetsAt) > nowMs : nowMs - Date.parse(reading.fetchedAt ?? "") < STREAM_QUOTA_TTL_MS;
		const windows = reading.windows.map((window) => ({
			...window,
			scope: window.scope ?? HEADER_FAMILY.exec(window.key)?.[1],
		}));
		const denied = windows.filter((window) => window.access === "denied");
		const binding =
			denied.length > 0 ? denied : windows.filter((window) => window.usedPct >= 100 && window.access !== "allowed");
		const paid = reading.overage === "permitted" || (reading.credits?.usedPct ?? 100) < 100;
		if (reading.access === "denied" || (!paid && (denied.length > 0 || reading.access !== "allowed"))) {
			const refused = binding.some(
				(window) =>
					(index === 0 || window.scope) &&
					windowAppliesToModel(window, wireModelId) &&
					stands(window.resetsAt ?? reading.resetsAt),
			);
			if (refused || (index === 0 && binding.length === 0 && reading.access === "denied" && stands(reading.resetsAt)))
				return true;
		}
		// Another model's response never names this model's own window, so an older reading still speaks for that one.
		if (paid || windows.some((window) => window.scope && windowAppliesToModel(window, wireModelId))) return false;
	}
	return false;
}
