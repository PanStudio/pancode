// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { isRecord } from "../../core/type-guards.js";

/** Model-facing hard routing bounds. Every numeric value is a hard bound, never a score. */
export interface RoutingIntent {
	maxCostUsd: number | null;
	deadlineMs: number | null;
	requiredCapabilities: ReadonlyArray<string>;
}

type RoutingIntentResult = { ok: true; intent: RoutingIntent } | { ok: false; errors: ReadonlyArray<string> };

const KEYS = new Set(["maxCostUsd", "deadlineMs", "requiredCapabilities"]);

export function isRoutingIntent(value: unknown): value is RoutingIntent {
	if (!isRecord(value) || Object.keys(value).some((key) => !KEYS.has(key))) return false;
	return (
		(value.maxCostUsd === null ||
			(typeof value.maxCostUsd === "number" && Number.isFinite(value.maxCostUsd) && value.maxCostUsd > 0)) &&
		(value.deadlineMs === null ||
			(typeof value.deadlineMs === "number" && Number.isInteger(value.deadlineMs) && value.deadlineMs > 0)) &&
		Array.isArray(value.requiredCapabilities) &&
		value.requiredCapabilities.every((entry) => typeof entry === "string" && entry.length > 0)
	);
}

/** Strictly parse hard routing bounds (`maxCostUsd`, `deadlineMs`, `requiredCapabilities`). */
export function parseRoutingIntent(value: unknown): RoutingIntentResult {
	const errors: string[] = [];
	if (value !== undefined && !isRecord(value)) return { ok: false, errors: ["routing must be an object"] };
	const input = value === undefined ? {} : value;
	for (const key of Object.keys(input)) if (!KEYS.has(key)) errors.push(`routing unknown key: ${key}`);
	const positive = (key: "maxCostUsd" | "deadlineMs"): number | null => {
		const candidate = input[key];
		if (candidate === undefined) return null;
		if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate <= 0) {
			errors.push(`routing.${key} must be a finite number greater than zero`);
			return null;
		}
		if (key === "deadlineMs" && !Number.isInteger(candidate)) errors.push("routing.deadlineMs must be an integer");
		return candidate;
	};
	const maxCostUsd = positive("maxCostUsd");
	const deadlineMs = positive("deadlineMs");
	const requiredCapabilities = input.requiredCapabilities ?? [];
	if (
		!Array.isArray(requiredCapabilities) ||
		requiredCapabilities.some((entry) => typeof entry !== "string" || entry.trim().length === 0) ||
		new Set(requiredCapabilities).size !== requiredCapabilities.length
	)
		errors.push("routing.requiredCapabilities must be an array of unique non-empty strings");
	if (errors.length > 0) return { ok: false, errors };
	return {
		ok: true,
		intent: {
			maxCostUsd,
			deadlineMs,
			requiredCapabilities: [...(requiredCapabilities as string[])],
		},
	};
}

export function defaultRoutingIntent(): RoutingIntent {
	return { maxCostUsd: null, deadlineMs: null, requiredCapabilities: [] };
}
