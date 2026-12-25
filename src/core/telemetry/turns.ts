// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Journal work long enough to hold the input thread is written once as a generator that yields between its parts. A
 * caller that needs the answer now runs it whole; every other caller runs it in turns, so keys and frames pass between.
 */
export type Parts<T> = Generator<void, T>;

export function runWhole<T>(work: Parts<T>): T {
	let step = work.next();
	while (!step.done) step = work.next();
	return step.value;
}

/** How long all work in turns may hold the thread before the event loop goes round again. */
const TURN_MS = 6;
/** Callers that need their answer and wait for the next turn; background work leaves it to them. */
let waiting = 0;
let turn: { began: number; timer: NodeJS.Timeout; over: Promise<void> } | null = null;

function openTurn() {
	let end = () => {};
	const over = new Promise<void>((resolve) => {
		end = resolve;
	});
	// A timer wakes an idle loop, which an unref'd immediate does not.
	const timer = setTimeout(() => {
		turn = null;
		end();
	}, 1).unref();
	return { began: performance.now(), timer, over };
}

/**
 * Run `work` to its end in turns every such caller shares. `background` work never keeps the process alive and gives up
 * its turn while another caller waits: it began waiting first, so it would resume first and spend every turn itself.
 */
export async function runInTurns<T>(work: Parts<T>, background = false): Promise<T> {
	for (;;) {
		turn ??= openTurn();
		if (performance.now() - turn.began >= TURN_MS || (background && waiting > 0)) {
			if (background) await turn.over;
			else {
				turn.timer.ref();
				waiting += 1;
				try {
					await turn.over;
				} finally {
					waiting -= 1;
				}
			}
			continue;
		}
		const step = work.next();
		if (step.done) return step.value;
	}
}
