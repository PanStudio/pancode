// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Production failover helpers for an already approved route envelope. */

import type { DispatchFailoverCandidate } from "./validation.js";

/** Whether one enveloped candidate can accept new work right now. */
export interface RouteAvailability {
	candidate: DispatchFailoverCandidate;
	/** Null when the candidate can take new work. */
	unavailable: string | null;
}

/**
 * Return the first currently available approved tuple, preserving the already sealed envelope order.
 */
export function firstAvailableRouteCandidate(
	probes: ReadonlyArray<RouteAvailability>,
): DispatchFailoverCandidate | null {
	const available = probes.find((probe) => probe.unavailable === null);
	return available ? { ...available.candidate } : null;
}
