// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { flushDeferredWrites } from "./deferred-writes.js";

export function createDurableWriteTracker() {
	const durableWrites = new Set<Promise<unknown>>();

	function trackDurableWrite<T>(operation: Promise<T>): Promise<T> {
		durableWrites.add(operation);
		operation.finally(() => durableWrites.delete(operation)).catch(() => {});
		return operation;
	}

	/** A settlement can queue a reservation release as it lands, so loop until none is pending (#428). */
	async function flushDurableWrites(): Promise<void> {
		while (durableWrites.size > 0) await Promise.allSettled([...durableWrites]);
		await flushDeferredWrites();
	}

	return { trackDurableWrite, flushDurableWrites };
}
