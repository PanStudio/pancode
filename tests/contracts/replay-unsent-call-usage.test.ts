// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { normalizeContext } from "../../src/engine/context.js";
import { lockedSynthesisRepromptMessages } from "../../src/engine/loop-guard-synthesis.js";
import type { AgentMessage } from "../../src/engine/types.js";
import { INTERRUPTED_TURN_NOTICE, UNRECORDED_TOOL_RESULT } from "../../src/engine/unrecorded-tool-call.js";
import { assistantSessionPayload } from "../../src/session-control/chat-loop/messages.js";
import { buildReplayAgentMessagesFromTurns } from "../../src/session-control/session-replay-messages.js";

const usage = {
	input: 900,
	output: 40,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 940,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function entry(index: number, role: "user" | "assistant", payload: unknown): SessionEntry {
	return {
		kind: "message",
		turnId: `t${index}`,
		parentTurnId: index === 0 ? null : `t${index - 1}`,
		timestamp: `2026-11-07T14:10:${String(index).padStart(2, "0")}Z`,
		role,
		payload,
	} as SessionEntry;
}

// A turn the loop guard locked into synthesis, then a resumed turn (afterF-1).
// The re-prompt PanCode wrote is persisted with `usage: null` (#434: no synthetic
// usage on disk for an unsent call), so the replay rebuilt every later turn
// around an assistant `toolUse` message whose usage was null, and pi-ai's
// request sizing threw on `totalTokens` before any call went out.
test("a resumed session sizes its context past a persisted synthesis re-prompt", async () => {
	const [reprompt] = lockedSynthesisRepromptMessages(1, {
		provider: "litellm",
		api: "openai-completions",
		model: "m",
	});
	const persisted = assistantSessionPayload(reprompt as AgentMessage, null);
	assert.equal(persisted.usage, null);
	const entries = [
		entry(0, "user", { text: "Read the files." }),
		entry(1, "assistant", { text: "Partial answer.", stopReason: "stop", usage }),
		entry(2, "assistant", persisted),
		entry(3, "assistant", { text: "Final answer.", stopReason: "stop", usage }),
		entry(4, "user", { text: "Now the next question." }),
	];
	const messages = buildReplayAgentMessagesFromTurns(entries);
	assert.equal((messages[2] as { usage?: unknown }).usage, null, "the record keeps the never-sent contract");
	const { agent } = createEngineAgent({
		initialState: { systemPrompt: "", tools: [], messages: [], thinkingLevel: "off" },
	});
	const wire = await agent.convertToLlm(messages);
	const estimate = estimateContextTokens(wire);
	// The re-prompt adds no usage of its own: the anchor stays the last real call.
	assert.equal(estimate.usageTokens, 940);
	assert.equal(estimate.lastUsageIndex, wire.length - 2);
});

// The first turn after a working-set eviction under `--max-context-tokens 28000`
// went out with max_tokens 1 and ended at stopReason=length. The projection
// stamps every earlier assistant `contextUsageInvalidated`, but pi-ai's
// request-time clamp ignored the stamp and anchored on the pre-eviction prompt.
test("a usage anchor invalidated by an eviction does not size the next request", async () => {
	const preEviction = { ...usage, input: 24_500, totalTokens: 24_540 };
	const entries = [
		entry(0, "user", { text: "Read the files." }),
		entry(1, "assistant", { text: "Read them.", stopReason: "stop", usage: preEviction, contextUsageInvalidated: true }),
		entry(2, "user", { text: "List them." }),
	];
	const messages = buildReplayAgentMessagesFromTurns(entries);
	const { agent } = createEngineAgent({
		initialState: { systemPrompt: "", tools: [], messages: [], thinkingLevel: "off" },
	});
	const wire = await agent.convertToLlm(messages);
	assert.equal(estimateContextTokens(wire).lastUsageIndex, null, "the stale anchor is dropped");
	assert.equal((messages[1] as { usage?: { totalTokens?: number } }).usage?.totalTokens, 24_540, "the record keeps it");
	const maxTokens = clampMaxTokensToContext(
		{ contextWindow: 28_000 } as never,
		normalizeContext({ messages: wire }),
		14_000,
	);
	assert.equal(maxTokens, 14_000);
});

// A process stopped while a tool ran (GAP 1): the ledger holds the call and no result, and a resumed session read
// pi-ai's failed "No result provided" in its place, so the model could repeat a half-run command.
test("a resumed session answers a tool call with no recorded result as possibly partly run, once per turn", () => {
	const calls = [
		{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } },
		{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "git push" } },
	];
	const read = { toolCallId: "c1", toolName: "read", result: { content: [{ type: "text", text: "a" }] } };
	const push = { toolCallId: "c2", toolName: "bash", result: { content: [{ type: "text", text: "pushed" }] } };
	const ledger = (results: unknown[]): SessionEntry[] =>
		[
			["user", { text: "Push it." }],
			["assistant", { content: calls, stopReason: "toolUse", usage }],
			["tool_call", { toolCallId: "c1", name: "read", args: { path: "a" } }],
			["tool_call", { toolCallId: "c2", name: "bash", args: { command: "git push" } }],
			...results.map((result) => ["tool_result", result] as const),
			["user", { text: "Did it land?" }],
		].map(([role, payload], index) => ({ ...entry(index, "user", payload), role }) as SessionEntry);
	const text = (message: AgentMessage): string => JSON.stringify(message.content);

	const resumed = buildReplayAgentMessagesFromTurns(ledger([read]));
	const results = resumed.flatMap((message) => (message.role === "toolResult" ? [message] : []));
	assert.deepEqual(
		results.map((message) => [message.toolCallId, message.isError]),
		[
			["c1", false],
			["c2", true],
		],
	);
	assert.deepEqual(results[0]?.content, [{ type: "text", text: "a" }], "the recorded result is unchanged");
	assert.deepEqual(results[1]?.content, [{ type: "text", text: UNRECORDED_TOOL_RESULT }]);
	const notices = resumed.filter(
		(message) => message.role === "user" && text(message).includes(INTERRUPTED_TURN_NOTICE),
	);
	assert.equal(notices.length, 1, "one notice for the interrupted turn");
	assert.equal(resumed.indexOf(notices[0] as AgentMessage), resumed.indexOf(results[1] as AgentMessage) + 1);

	const complete = buildReplayAgentMessagesFromTurns(ledger([read, push]));
	assert.equal(
		complete.some((message) =>
			[UNRECORDED_TOOL_RESULT, INTERRUPTED_TURN_NOTICE].some((said) => text(message).includes(said)),
		),
		false,
		"a fully recorded batch gets nothing",
	);
});
