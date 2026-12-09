// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Tap classification for the keys an extension declares. The first tap acts at
 * once; a second tap on the same key inside the window runs the `double`
 * handler instead. Work for one key is serialized, so a double tap that lands
 * while the first tap's action is still in flight runs after it settles.
 */

/** How soon after one tap a second one counts as a double tap. */
const DOUBLE_TAP_MS = 400;

export interface KeyGateHandlers {
	/** A first tap. */
	single: () => Promise<void> | void;
	/** A second tap inside the window. */
	double: () => Promise<void> | void;
}

export interface KeyGate {
	/** Classify this tap and run the matching handler after any earlier work for the key. */
	press(slot: string, handlers: KeyGateHandlers): Promise<void>;
}

export function createKeyGate(options: { now?: () => number; windowMs?: number } = {}): KeyGate {
	const now = options.now ?? Date.now;
	const windowMs = options.windowMs ?? DOUBLE_TAP_MS;
	const lastTapAt = new Map<string, number>();
	const tails = new Map<string, Promise<void>>();

	return {
		press(slot, handlers): Promise<void> {
			const at = now();
			const previous = lastTapAt.get(slot);
			const isDouble = previous !== undefined && at - previous <= windowMs;
			// A double tap spends both taps, so a third quick tap starts a fresh pair.
			if (isDouble) lastTapAt.delete(slot);
			else lastTapAt.set(slot, at);
			const handler = isDouble ? handlers.double : handlers.single;
			const run = (tails.get(slot) ?? Promise.resolve()).then(async () => {
				try {
					await handler();
				} catch {
					// Handlers report their own failures to the operator; a throw must not
					// wedge the key's queue for every later tap.
				}
			});
			tails.set(slot, run);
			return run;
		},
	};
}
