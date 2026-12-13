// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Stage 0 safe leaf: imports nothing.

/** Escape regular expression metacharacters so `value` matches literally in `new RegExp(...)`. */
export function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
