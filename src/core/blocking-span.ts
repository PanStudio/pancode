// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** A span the event loop spent waiting synchronously, named by what it waited on. */
export interface BlockingSpan {
	label: string;
	ms: number;
}

let longest: BlockingSpan | null = null;

/**
 * Note a synchronous wait so the process's health window can name the longest one it saw: an unattributed stall
 * costs a profiling session to explain. Keeping only the longest costs one comparison per call.
 */
export function noteBlockingSpan(label: string, ms: number): void {
	if (longest === null || ms > longest.ms) longest = { label, ms: Math.round(ms * 1e3) / 1e3 };
}

/** The longest span noted since the last call, or null, and start the next window empty. */
export function takeLongestBlockingSpan(): BlockingSpan | null {
	const span = longest;
	longest = null;
	return span;
}
