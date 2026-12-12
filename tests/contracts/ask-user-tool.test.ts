// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ToolNames } from "../../src/core/tool-names.js";
import {
	AWAY_ASK_WINDOW_MS,
	askUserWindowMs,
	YOLO_ASK_WINDOW_FLOOR_SECONDS,
} from "../../src/domains/safety/unattended.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createAskUserToolPolicy } from "../../src/session-control/chat-loop/messages.js";
import { type AskUserResult, UNATTENDED_ESCAPE_ANSWER } from "../../src/tools/ask-user.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

/**
 * ask_user through the session registry with the interview policy the chat
 * loop creates for a turn. The operator is the only stand-in: a handler that
 * answers from a script.
 */
function fixture(replies: AskUserResult[]) {
	const registry = createRegistry({ safety: createWorkerSafety(), autonomy: () => "default" });
	registerAllTools(registry, {
		mcpCapabilities: false,
		askUser: async () => {
			const reply = replies.shift();
			if (reply === undefined) throw new Error("the operator was asked more rounds than the test scripted");
			return reply;
		},
	});
	const policy = createAskUserToolPolicy([{ name: ToolNames.AskUser }]);
	if (!policy) throw new Error("the chat loop creates no interview policy for ask_user");
	return {
		async call(args: Record<string, unknown>): Promise<ToolResult> {
			const verdict = await registry.invoke(
				{ tool: ToolNames.AskUser, args },
				{ askUserPolicy: policy, sessionId: "session-1", turnId: "turn-1" },
			);
			if (verdict.kind !== "ok") throw new Error(`ask_user was not admitted: ${JSON.stringify(verdict)}`);
			return verdict.result;
		},
	};
}

function interviewOf(result: ToolResult): Record<string, unknown> {
	if (result.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(result)}`);
	return result.details?.interview as Record<string, unknown>;
}

describe("ask_user tool", () => {
	let scratch: IsolatedPancodeEnv;
	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-ask-user-tool-");
	});
	afterEach(() => scratch.restore());

	it("declines, not picks, a recommended option that leaves the workspace when nobody answers (bt-21)", async () => {
		const f = fixture([{ answers: [], timedOut: { afterSeconds: 300 } }]);
		const question = "Append the line to ~/notes.txt?";
		const result = await f.call({
			questions: [{ question, options: [{ label: "Append outside workspace (Recommended)" }, { label: "Skip it" }] }],
		});
		deepStrictEqual(interviewOf(result).latest_answers, [{ question, answer: UNATTENDED_ESCAPE_ANSWER, auto: true }]);
		if (result.kind !== "ok") throw new Error("expected ok");
		match(result.output, /leaves the workspace was declined, not picked: do not take that step/);
	});
});

describe("ask_user: how long a round waits", () => {
	it("bounds a yolo round's window, and shortens it once the operator was seen away", () => {
		strictEqual(askUserWindowMs(300_000, { yolo: false, away: false }), 300_000);
		strictEqual(askUserWindowMs(0, { yolo: false, away: false }), 0, "default honors wait-forever");
		strictEqual(askUserWindowMs(0, { yolo: true, away: false }), YOLO_ASK_WINDOW_FLOOR_SECONDS * 1000);
		strictEqual(askUserWindowMs(300_000, { yolo: true, away: true }), AWAY_ASK_WINDOW_MS);
		strictEqual(askUserWindowMs(10_000, { yolo: false, away: true }), 10_000);
		strictEqual(askUserWindowMs(0, { yolo: false, away: true }), 0);
		// F-C1: an operator_only question stays open past the unattended window at every autonomy level.
		for (const yolo of [false, true])
			for (const away of [false, true])
				strictEqual(askUserWindowMs(300_000, { yolo, away, operatorOnly: true }), 0, `yolo ${yolo}, away ${away}`);
	});
});
