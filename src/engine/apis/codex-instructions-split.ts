// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { sha256Hex } from "../../core/hash.js";
import { isRecord } from "../../core/type-guards.js";
import type { PinnedPromptPrefix } from "./anthropic-system-split.js";

type Payload = Record<string, unknown>;

function pinnedSplit(text: unknown, prefix: PinnedPromptPrefix): [string, string] | null {
	if (typeof text !== "string" || text.length <= prefix.chars) return null;
	const pinned = text.slice(0, prefix.chars);
	return sha256Hex(pinned) === prefix.hash ? [pinned, text.slice(prefix.chars)] : null;
}

/**
 * Keep the install prefix reusable on the Codex backend when the rest of the system prompt changes. The backend reuses
 * its cache at input-item granularity and pays a changed item in full from its first byte, so the pinned part becomes
 * an item of its own and the rest follows it as a second developer item, ahead of the whole history. Pi 1.11.0 sends
 * the system prompt as the first `{ role: "developer", content: <string> }` input item (after the leading
 * `additional_tools` item, when there is one) and no top-level `instructions`.
 *
 * Measured on gpt-6-luna, 2026-11-11: with the whole prompt in one block, a changed tail after an unchanged
 * 4.6k-token prefix read 0 of 5,645 prompt tokens; split at the prefix it read 4,608 of 5,654. The backend rejects
 * `prompt_cache_breakpoint` on that model. Through PanCode, a turn after a project handbook edit read 0 of 5,947 prompt
 * tokens before the split and 4,352 of 5,955 after it. Native compaction sends the same split, so it reads the
 * prefix its session's turns cached (#423). Anything that does not match is returned unchanged.
 */
export function splitCodexInstructions(payload: unknown, prefix: PinnedPromptPrefix): unknown {
	if (!isRecord(payload) || !Array.isArray(payload.input) || !Number.isSafeInteger(prefix.chars) || prefix.chars <= 0) {
		return payload;
	}
	const input: unknown[] = payload.input;
	const leading = input.findIndex((item) => !(isRecord(item) && item.role === "developer"));
	const prompts = leading < 0 ? input : input.slice(0, leading);
	const index = prompts.findIndex(
		(item) => isRecord(item) && item.type === undefined && pinnedSplit(item.content, prefix) !== null,
	);
	if (index < 0) return payload;
	const item = input[index] as Payload & { content: string };
	const [pinned, rest] = pinnedSplit(item.content, prefix) as [string, string];
	return {
		...payload,
		input: [
			...input.slice(0, index),
			{ ...item, content: pinned },
			{ ...item, content: rest },
			...input.slice(index + 1),
		],
	};
}
