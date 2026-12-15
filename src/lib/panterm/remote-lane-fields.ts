// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Lexical field rules shared by the lane protocol and PanTerm control client; kept free of herdr for control.ts. */

export const LANE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
export const LANE_INCARNATION_RE = /^[0-9a-f]{16,64}$/u;
export const LANE_HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export function isPositiveSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
