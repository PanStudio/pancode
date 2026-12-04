// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Session choices are operator answers, never inferred from host registration or model prose. */
const choices = new Map<string, string>();
export const FLEET_PLACEMENT_HEADER = "Fleet host";

export function sessionFleetHost(sessionId: string | null | undefined): string | null {
	return sessionId ? (choices.get(sessionId) ?? null) : null;
}

export function rememberSessionFleetHost(sessionId: string, hostId: string): void {
	// Bound process memory across long-lived applications with many sessions.
	if (!choices.has(sessionId) && choices.size >= 128) {
		const oldest = choices.keys().next().value;
		if (oldest) choices.delete(oldest);
	}
	choices.set(sessionId, hostId);
}
