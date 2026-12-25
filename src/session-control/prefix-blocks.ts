// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { sha256Hex } from "../core/hash.js";
import type { EventPayload } from "../core/telemetry/events.js";
import type { CompiledSessionPrompt } from "../domains/prompts/compiler.js";

/** Blocks past this many are counted, not named, so a long session's record stays bounded (#434). */
const MAX_BLOCKS = 4096;
/** A lost record breaks every list built on it, so a list is rebuilt from at most this many records. */
const MAX_LINKS = 64;
const SHA256_HEX = /^[0-9a-f]{64}$/;

type PrefixCaptured = EventPayload<"prompt.prefix_captured">;

/** The last prefix a session journaled, which its next record is written against. */
export interface CapturedPrefix {
	sessionId: string | null;
	attemptId: string;
	blocks: PrefixCaptured["blocks"];
	/** How many records this list is rebuilt from, its own included. */
	links: number;
}

/**
 * The record of a capture, with the leading blocks another attempt's record already holds named by that attempt.
 * The whole list in every request was most of a long session's journal, and filled its research budget.
 */
export function prefixSince(captured: PrefixCaptured, last: CapturedPrefix | null): PrefixCaptured {
	const { blocks } = captured;
	const moved = blocks.findIndex(({ kind, id, hash }, index) => {
		const prior = last?.blocks[index];
		return prior?.hash !== hash || prior.kind !== kind || prior.id !== id;
	});
	const shared = moved < 0 ? blocks.length : moved;
	return last === null || last.links >= MAX_LINKS || shared === 0
		? captured
		: { ...captured, base: { attemptId: last.attemptId, blocks: shared }, blocks: blocks.slice(shared) };
}

const estimate = (text: string): number => Math.ceil(text.length / 4);

/**
 * The request's prefix as commitment hashes, in send order: the compiled sections when the sent system prompt is
 * the compiled one (one block for any other), the tool set, then each message. Research capture only, since every
 * message is serialized and hashed once per request (#423, #434).
 */
export function prefixBlocksOf(
	compiled: Pick<CompiledSessionPrompt, "systemPrompt" | "sections"> | null,
	sent: { systemPrompt?: string; messages: ReadonlyArray<unknown>; tools?: ReadonlyArray<unknown> },
): PrefixCaptured | undefined {
	const blocks: PrefixCaptured["blocks"] = [];
	let omitted = 0;
	const add = (block: PrefixCaptured["blocks"][number]): void => {
		if (blocks.length < MAX_BLOCKS) blocks.push(block);
		else omitted += 1;
	};
	const system = sent.systemPrompt ?? "";
	if (
		compiled !== null &&
		compiled.systemPrompt === system &&
		compiled.sections.length > 0 &&
		compiled.sections.every((section) => section.contentHash !== undefined && SHA256_HEX.test(section.contentHash))
	) {
		for (const section of compiled.sections)
			add({
				kind: "system-section",
				id: section.id,
				hash: section.contentHash as string,
				tokens: Math.max(0, Math.round(section.tokenEstimate)),
			});
	} else if (system.length > 0) {
		add({ kind: "system-section", id: "system-prompt", hash: sha256Hex(system.trim()), tokens: estimate(system) });
	}
	if (sent.tools && sent.tools.length > 0) {
		const tools = JSON.stringify(sent.tools);
		add({ kind: "tools", hash: sha256Hex(tools), tokens: estimate(tools) });
	}
	for (const message of sent.messages) {
		const json = JSON.stringify(message) ?? "null";
		const role = (message as { role?: unknown } | null)?.role;
		add({
			kind: "message",
			...(typeof role === "string" && role.length > 0 ? { id: role } : {}),
			hash: sha256Hex(json),
			tokens: estimate(json),
		});
	}
	if (blocks.length === 0) return undefined;
	return {
		label: "commitment",
		function: "sha256",
		canonicalization: "pancode-prefix-v1",
		blocks,
		...(omitted > 0 ? { omitted } : {}),
	};
}
