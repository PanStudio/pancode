// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { ordinal } from "../../session-control/retry-status-text.js";
import type { RetryOverlay } from "../../session-control/status-types.js";

/**
 * Where a retry stands, as the count that means something. PanCode's own retries read against the limit they spend; a
 * wait the provider asked for spends none and no limit applies, so it counts up alone, and the first says nothing.
 */
export function retryCountLabel(retry: RetryOverlay | undefined): string | null {
	if (retry?.onProviderWait === true) {
		const waits = retry.providerWaits ?? 1;
		return waits > 1 ? `${ordinal(waits)} wait` : null;
	}
	return `${(retry?.attempt ?? 0) - (retry?.providerWaits ?? 0)}/${retry?.maxAttempts ?? 0}`;
}
