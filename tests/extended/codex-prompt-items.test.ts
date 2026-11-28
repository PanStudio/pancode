// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type { Api, Context, Model, StreamOptions } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { sha256Hex } from "../../src/core/hash.js";
import openaiCodex from "../../src/domains/providers/runtimes/cloud/openai-codex.js";
import { streamSimple } from "../../src/engine/ai.js";
import { splitCodexInstructions } from "../../src/engine/apis/codex-instructions-split.js";
import { withCodexPromptItems } from "../../src/engine/apis/codex-prompt-items.js";

const route = { id: "openai-codex", runtime: "openai-codex" };
const token = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })).toString("base64url")}.sig`;
const system = "install prefix\nproject handbook";
const context: Context = {
	systemPrompt: system,
	messages: [{ role: "user", content: "task", timestamp: 1 }],
	tools: [{ name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) }],
};

/** The body Pi's Codex serializer builds, before PanCode's patches. */
async function piBody(model: Model<Api>, sessionId?: string): Promise<Record<string, unknown>> {
	let captured: unknown;
	const stream = streamSimple(model, context, {
		apiKey: token,
		...(sessionId ? { sessionId } : {}),
		onPayload(payload) {
			captured = structuredClone(payload);
			throw new Error("Captured provider request before network I/O");
		},
	});
	for await (const _event of stream) {
		/* Stop before I/O. */
	}
	ok(captured, "the real Codex serializer must reach the payload hook");
	return captured as Record<string, unknown>;
}

async function finish(model: Model<Api>, payload: Record<string, unknown>, transport?: "sse") {
	const options = withCodexPromptItems<StreamOptions>(model, transport ? { transport } : {});
	return ((await options?.onPayload?.(structuredClone(payload), model)) ?? payload) as Record<string, unknown>;
}

const namespaced = (tools: unknown) => [{ type: "namespace", name: "functions", description: "", tools }];

// DF-0 on Pi 1.7.0: the head additional_tools item Pi sends must carry the `functions` namespace Codex renders.
test("a continuable Pi 1.7.0 Codex body declares its tools in a namespaced head item ahead of the prompt", async () => {
	const luna = openaiCodex.synthesizeModel(route, "gpt-6-luna", null);
	const body = await piBody(luna, "s1");
	strictEqual("instructions" in body, false);
	strictEqual("tools" in body, false);
	const [head, prompt] = body.input as Array<Record<string, unknown>>;
	strictEqual(head?.type, "additional_tools");
	deepStrictEqual(prompt, { role: "developer", content: system });
	const out = await finish(luna, body);
	deepStrictEqual((out.input as unknown[]).slice(0, 2), [{ ...head, tools: namespaced(head?.tools) }, prompt]);

	// gpt-5.5 still gets top-level tools from Pi; they move into the same leading item so continuations chain them.
	const older = openaiCodex.synthesizeModel(route, "gpt-5.5", null);
	const top = await piBody(older, "s1");
	ok(Array.isArray(top.tools));
	const moved = await finish(older, top);
	strictEqual("tools" in moved, false);
	deepStrictEqual(moved.input, [
		{ type: "additional_tools", role: "developer", tools: namespaced(top.tools) },
		...(top.input as unknown[]),
	]);
});

test("a Codex body that cannot continue keeps its stock shape", async () => {
	const luna = openaiCodex.synthesizeModel(route, "gpt-6-luna", null);
	const keyed = await piBody(luna, "s1");
	const unkeyed = { ...keyed, prompt_cache_key: undefined };
	deepStrictEqual(await finish(luna, unkeyed), unkeyed);
	deepStrictEqual(await finish(luna, keyed, "sse"), keyed);
	const responses = { ...luna, api: "openai-responses" } as Model<Api>;
	deepStrictEqual(await finish(responses, keyed), keyed);
});

// The install prefix stays an item of its own when the rest of the system prompt changes (#423).
test("the pinned install prefix splits Pi 1.7.0's leading developer prompt item", async () => {
	const luna = openaiCodex.synthesizeModel(route, "gpt-6-luna", null);
	const body = await finish(luna, await piBody(luna, "s1"));
	const pinned = "install prefix\n";
	const split = splitCodexInstructions(body, { chars: pinned.length, hash: sha256Hex(pinned) }) as typeof body;
	const input = body.input as unknown[];
	deepStrictEqual(split.input, [
		input[0],
		{ role: "developer", content: pinned },
		{ role: "developer", content: "project handbook" },
		...input.slice(2),
	]);
	deepStrictEqual(splitCodexInstructions(body, { chars: pinned.length, hash: sha256Hex("other prefix\n") }), body);
});
