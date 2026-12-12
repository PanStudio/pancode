// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isRecord } from "../../core/type-guards.js";

export const HOST_INSERT_CUSTOM_TYPE = "pancode.host-insert";

/** The same commit proof for the current session and a fork recovering a stopped collector (#16). */
export function committedCollections(entries: ReadonlyArray<unknown>): Map<string, string> {
	const delivered = new Map<string, string>();
	for (const entry of entries) {
		if (!isRecord(entry) || typeof entry.timestamp !== "string") continue;
		const row =
			entry.kind === "message" && entry.role === "user"
				? entry.payload
				: entry.kind === "custom" && entry.customType === HOST_INSERT_CUSTOM_TYPE
					? entry.data
					: null;
		if (!isRecord(row) || !isRecord(row.collection)) continue;
		const { batchIds, notices } = row.collection;
		if (!Array.isArray(batchIds) || !Array.isArray(notices)) continue;
		for (const id of [...batchIds, ...notices]) if (typeof id === "string") delivered.set(id, entry.timestamp);
	}
	return delivered;
}

/** Collect already fitted each result, including the pointers needed to recover anything it cut. */
export function renderCollectedBlock(rendered: string): string {
	return [
		"[Collected]",
		"These detached runs finished and PanCode collected them; their sealed run records are the durable record. Use these results for synthesis and do not call monitor to collect them again.",
		"",
		rendered,
	].join("\n");
}

/** One short line per batch; complete lines are kept within the cap. */
export function renderCollectedElsewhereBlock(lines: ReadonlyArray<string>): { block: string; count: number } {
	let block =
		"[Collected elsewhere]\nA session forked from this one collected these detached batches this session dispatched, so they will not be collected here.";
	let count = 0;
	for (const line of lines) {
		if (block.length + 1 + line.length > 4000) break;
		block += `\n${line}`;
		count++;
	}
	return { block, count };
}
