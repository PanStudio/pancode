// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { CheckpointDefect, CompactionFailureCause } from "../../../core/telemetry/context-schemas.js";

/** Why a compaction failed and, for a refused checkpoint, what the validator refused (FX-6). */
type CompactionFailure = { cause: CompactionFailureCause; defect?: CheckpointDefect };
const compactionFailures = new WeakMap<object, CompactionFailure>();

/** Mark an error with its compaction failure cause; the first mark stands. Returns the error for `throw`. */
export function tagCompactionFailure<T>(error: T, cause: CompactionFailureCause, defect?: CheckpointDefect): T {
	if (typeof error === "object" && error !== null && !compactionFailures.has(error))
		compactionFailures.set(error, defect === undefined ? { cause } : { cause, defect });
	return error;
}

/**
 * Errors the provider reported as a context overflow. They keep their `provider` cause, so a session without
 * `context.compaction.model` behaves as before; the flow reads the mark to fall back from an override to the chat route.
 */
const providerOverflowFailures = new WeakSet<object>();

/** Mark a provider-reported context overflow without changing its compaction failure cause. Returns the error. */
export function markProviderOverflowFailure<T>(error: T): T {
	if (typeof error === "object" && error !== null) providerOverflowFailures.add(error);
	return error;
}

/** Whether the provider reported this compaction failure as a context overflow. */
export function isProviderOverflowFailure(error: unknown): boolean {
	return typeof error === "object" && error !== null && providerOverflowFailures.has(error);
}

/** The cause a failed `compaction.settled` journals; a stop wins, and an unmarked error is `internal`. */
export function compactionFailureOf(error: unknown, aborted: boolean): CompactionFailure {
	if (aborted || (error instanceof Error && error.name === "AbortError")) return { cause: "aborted" };
	return (
		(typeof error === "object" && error !== null ? compactionFailures.get(error) : undefined) ?? { cause: "internal" }
	);
}

const HISTORY_HEADINGS = [
	"## Goal",
	"## Constraints & Preferences",
	"## Progress",
	"### Done",
	"### In Progress",
	"### Blocked",
	"## Key Decisions",
	"## Next Steps",
	"## Critical Context",
];

/**
 * Validate the history checkpoint, never the intentionally different split-turn prompt. A checkpoint with every
 * required heading once, outside code fences, but out of order is repaired: each heading's section, through the line
 * before the next required heading, moves into the required order, so a paid summary is not discarded for its order
 * alone (FX-6). A fence still open at the end is closed there, which costs no call (CLI-P5); a missing or repeated
 * heading, including one the closed fence holds, is refused.
 */
export function checkedHistorySummary(summary: string): string {
	let text = summary;
	const lines = text.split(/\r?\n/);
	const found: Array<{ heading: string; line: number }> = [];
	let fence: { character: string; length: number } | undefined;
	for (const [index, line] of lines.entries()) {
		const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1] ?? "";
			if (!fence) fence = { character: marker[0] ?? "", length: marker.length };
			else if (marker[0] === fence.character && marker.length >= fence.length && !fenceMatch[2]?.trim()) fence = undefined;
			continue;
		}
		if (fence) continue;
		const heading = /^ {0,3}(#{2,3})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
		if (heading) {
			const normalized = `${heading[1]} ${heading[2]}`;
			if (HISTORY_HEADINGS.includes(normalized)) found.push({ heading: normalized, line: index });
		}
	}
	const refuse = (defect: CheckpointDefect): never => {
		throw tagCompactionFailure(
			new Error(
				"compaction returned an incomplete history checkpoint: required headings must appear in order outside code fences; checkpoint was not saved",
			),
			"checkpoint_format",
			defect,
		);
	};
	const closed = fence !== undefined;
	if (fence) {
		const marker = fence.character.repeat(fence.length);
		lines.push(marker);
		text = `${text}\n${marker}`;
	}
	if (found.length !== HISTORY_HEADINGS.length || new Set(found.map((entry) => entry.heading)).size !== found.length)
		refuse(closed ? "unclosed_fence" : "heading_set");
	if (found.every((entry, index) => entry.heading === HISTORY_HEADINGS[index])) return text;
	const sections = new Map(
		found.map((entry, index) => [entry.heading, lines.slice(entry.line, found[index + 1]?.line ?? lines.length)]),
	);
	return [
		...lines.slice(0, found[0]?.line ?? 0),
		...HISTORY_HEADINGS.flatMap((heading) => sections.get(heading) ?? []),
	].join("\n");
}

/** The request a refused checkpoint is asked for again with: the original request and what the validator said. */
export function checkpointRetryText(userText: string, error: unknown, history: boolean): string {
	const reason = (error instanceof Error ? error.message : String(error)).replace(/[.\s]+$/u, "");
	const format = history
		? ` Use each of these headings exactly once, in this order, outside code fences: ${HISTORY_HEADINGS.join(", ")}.`
		: "";
	return `${userText}\n\n<checkpoint-rejected>\nYour previous reply to this request was rejected: ${reason}. Write the complete checkpoint again.${format}\n</checkpoint-rejected>`;
}
