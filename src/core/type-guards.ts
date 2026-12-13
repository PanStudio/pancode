// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Stage 0 modules import this file, so it imports nothing.

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
	return isRecord(value) ? value : null;
}

export function errorText(error: unknown): string {
	if (typeof error === "string") return error;
	try {
		return error instanceof Error ? error.message : String(error);
	} catch {
		return "unknown error";
	}
}
