// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { sha256Hex } from "../core/hash.js";
import type { EventPayload } from "../core/telemetry/events.js";
import { createTracedList } from "../core/value-trace.js";
import type { CompiledSessionPrompt } from "../domains/prompts/compiler.js";

/** Blocks past this many are counted, not named, so a long session's record stays bounded (#434). */
const MAX_BLOCKS = 4096;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const estimate = (text: string): number => Math.ceil(text.length / 4);

const commit = (value: unknown): { hash: string; tokens: number } => {
	const json = JSON.stringify(value) ?? "null";
	return { hash: sha256Hex(json), tokens: estimate(json) };
};

export function createPrefixCommitments() {
	return { tools: createTracedList(commit), messages: createTracedList(commit) };
}
type PrefixCommitments = ReturnType<typeof createPrefixCommitments>;

/**
 * The request's prefix as commitment hashes, in send order: the compiled sections when the sent system prompt is
 * the compiled one (one block for any other), the tool set, then each message. Research capture only (#423, #434). One
 * runtime's requests share `commitments`, so a request serializes and hashes only what it adds to the one before.
 */
export function prefixBlocksOf(
	commitments: PrefixCommitments,
	compiled: Pick<CompiledSessionPrompt, "systemPrompt" | "sections"> | null,
	sent: { systemPrompt?: string; messages: ReadonlyArray<unknown>; tools?: ReadonlyArray<unknown> },
): EventPayload<"prompt.prefix_captured"> | undefined {
	const blocks: EventPayload<"prompt.prefix_captured">["blocks"] = [];
	let omitted = 0;
	const add = (block: EventPayload<"prompt.prefix_captured">["blocks"][number]): void => {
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
	if (sent.tools && sent.tools.length > 0)
		for (const commitment of commitments.tools([sent.tools])) add({ kind: "tools", ...commitment });
	for (const [index, commitment] of commitments.messages(sent.messages).entries()) {
		const role = (sent.messages[index] as { role?: unknown } | null)?.role;
		add({ kind: "message", ...(typeof role === "string" && role.length > 0 ? { id: role } : {}), ...commitment });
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
