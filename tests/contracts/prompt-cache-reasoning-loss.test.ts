// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { MiddlewareToolChoiceControl } from "../../src/domains/middleware/index.js";
import type { PromptsContract } from "../../src/domains/prompts/contract.js";
import type { ProvidersContract } from "../../src/domains/providers/index.js";
import type { SessionContract, TurnInput } from "../../src/domains/session/contract.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import type { AgentMessage } from "../../src/engine/types.js";
import { createTurnContext } from "../../src/session-control/turn-context.js";
import type { TurnMiddleware } from "../../src/session-control/turn-middleware.js";
import { createTurnPersistence } from "../../src/session-control/turn-persistence.js";
import { createTurnState } from "../../src/session-control/turn-state.js";

describe("prompt cache correctness", () => {
	it("a provider's newly dropped reasoning is one warning per loss and names the cache break it caused (R07, C124)", () => {
		const state = createTurnState("off");
		const context = createTurnContext({
			state,
			getSettings: () =>
				({ safety: { autonomy: "default" }, context: { semantic: { enabled: false } }, chat: {} }) as never,
			providers: { getRuntime: () => undefined } as unknown as ProvidersContract,
			prompts: {} as PromptsContract,
			middleware: {} as TurnMiddleware,
			emitNotice: () => {},
			emitCacheNotice: () => {},
		});
		const entries: SessionEntry[] = [];
		const notices: Array<[string, string | undefined]> = [];
		const persistence = createTurnPersistence({
			state,
			session: {
				append: (turn: TurnInput & { parentId?: string | null }) => {
					const turnId = `assistant-${entries.length}`;
					entries.push({
						kind: "message",
						role: "assistant",
						turnId,
						parentTurnId: turn.parentId ?? null,
						timestamp: new Date().toISOString(),
						payload: turn.payload,
					} as unknown as SessionEntry);
					return { id: turnId };
				},
			} as unknown as SessionContract,
			readSessionEntries: () => entries,
			getSettings: () => ({}) as never,
			middlewareToolChoice: {} as MiddlewareToolChoiceControl,
			consumePersistedEcho: () => false,
			removeQueuedMirrorEntry: () => undefined,
			promptCachePayloadForAssistant: (...args) => context.promptCachePayloadForAssistant(...args),
			emitNotice: (text, level) => notices.push([text, level]),
		});
		const removed = (...ids: string[]) => [
			{
				type: "openai_input_transformations",
				details: {
					transformations: ids.map((id) => ({ type: "reasoning", id, action: "removed", reason: "prefix_mismatch" })),
				},
			},
		];
		const reply = (input: number, cacheRead: number, diagnostics?: unknown) =>
			persistence.appendAssistantTurn({
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				stopReason: "stop",
				timestamp: Date.now(),
				usage: { input, output: 5, cacheRead, cacheWrite: 0, totalTokens: input + cacheRead + 5 },
				...(diagnostics === undefined ? {} : { diagnostics }),
			} as unknown as AgentMessage);
		const observation = () =>
			(
				(entries.at(-1) as { payload?: unknown } | undefined)?.payload as {
					promptCache: { observation: { cause: string; causeBasis: string } };
				}
			).promptCache.observation;

		reply(100, 9_000);
		reply(9_200, 0, removed("rs_1", "rs_2"));
		deepStrictEqual(notices, [
			[
				"OpenAI dropped 2 earlier reasoning items from this request (prefix_mismatch); the model answered without them.",
				"warning",
			],
		]);
		deepStrictEqual([observation().cause, observation().causeBasis], ["input_changed", "provider"]);
		// Every later request that replays those items reports them again; only a new loss is news.
		reply(100, 9_300, removed("rs_1", "rs_2"));
		strictEqual(notices.length, 1);
		reply(150, 9_400, removed("rs_1", "rs_2", "rs_3"));
		deepStrictEqual(notices.at(-1), [
			"OpenAI dropped 1 earlier reasoning item from this request (prefix_mismatch); the model answered without it.",
			"warning",
		]);
		context.dispose();
	});
});
