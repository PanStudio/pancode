// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** Default post-abort grace before cutting an async stream whose transport ignores AbortSignal. */
export const ABORT_CUT_GRACE_MS = 1_500;

/**
 * Pass `events` through, racing each pending `next()` against `signal` staying aborted past `graceMs`.
 * A cooperative source still closes on its own within the grace window; an unresponsive one rejects with
 * `AbortError` and skips `return()` so callers unwind cleanly through their own `finally` blocks.
 */
export async function* cutAfterAbort<T>(
	events: AsyncIterable<T>,
	signal: AbortSignal | undefined,
	graceMs = ABORT_CUT_GRACE_MS,
): AsyncGenerator<T> {
	if (signal === undefined) {
		yield* events;
		return;
	}
	const iterator = events[Symbol.asyncIterator]();
	let cutError: Error | undefined;
	let onCut: ((error: Error) => void) | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let done = false;
	const armCut = (): void => {
		if (timer !== undefined || cutError !== undefined || done) return;
		timer = setTimeout(() => {
			timer = undefined;
			if (done || cutError !== undefined) return;
			cutError = new DOMException("Stream aborted", "AbortError");
			onCut?.(cutError);
		}, graceMs);
		timer.unref?.();
	};
	if (signal.aborted) armCut();
	else signal.addEventListener("abort", armCut, { once: true });
	try {
		while (true) {
			if (cutError !== undefined) throw cutError;
			const next = await new Promise<IteratorResult<T>>((resolve, reject) => {
				onCut = reject;
				iterator.next().then(resolve, reject);
			});
			onCut = undefined;
			if (next.done) {
				done = true;
				return;
			}
			yield next.value;
		}
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		signal.removeEventListener("abort", armCut);
		if (!done && cutError === undefined) await iterator.return?.();
	}
}
