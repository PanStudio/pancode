// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { match, strictEqual } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { createUnbackedWorkerClaimRegistration } from "../../src/domains/dispatch/nudges/dispatch-nudge.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { sessionStartFacts } from "../../src/domains/prompts/extension.js";
import { latestPriorSession } from "../../src/domains/session/history.js";
import { emptyWorkspaceSnapshot } from "../../src/domains/session/workspace/index.js";
import { CURRENT_SESSION_FORMAT_VERSION, cwdHash } from "../../src/engine/session.js";
import type { AgentEvent, AgentMessage } from "../../src/engine/types.js";
import type { CreateChatLoopDeps } from "../../src/session-control/chat-loop.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";
import { createSessionLoopFixture } from "../harness/session-loop-fixture.js";

type CreateAgentFn = NonNullable<CreateChatLoopDeps["createAgent"]>;
type CreateAgentOpts = Parameters<CreateAgentFn>[0];
type ScriptedState = Partial<NonNullable<NonNullable<CreateAgentOpts>["initialState"]>> & { messages: AgentMessage[] };

const textMsg = (text: string, extra?: Record<string, unknown>): AgentMessage =>
	({
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		timestamp: Date.now(),
		...extra,
	}) as AgentMessage;

const writeJsonl = (filePath: string, rows: ReadonlyArray<unknown>): void =>
	writeFileSync(filePath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);

function scriptedAgent(
	onPrompt: (
		ctx: {
			options: CreateAgentOpts;
			state: ScriptedState;
			emit: (event: AgentEvent | Record<string, unknown>) => Promise<unknown>;
			push: (message: AgentMessage) => Promise<void>;
			agent: { finishTurn?: (turn: { message: AgentMessage; toolResults: AgentMessage[] }) => Promise<unknown> };
		},
		input?: unknown,
	) => Promise<void>,
	extra?: { init?: (options: CreateAgentOpts) => void; agentProps?: Record<string, unknown> },
): CreateAgentFn {
	return ((options: CreateAgentOpts) => {
		extra?.init?.(options);
		let listener: (event: AgentEvent) => unknown = () => {};
		const state: ScriptedState = { ...options?.initialState, messages: [] };
		const emit = async (event: AgentEvent | Record<string, unknown>) => listener(event as AgentEvent);
		const push = async (message: AgentMessage) => {
			state.messages.push(message);
			await emit({ type: "message_end", message });
		};
		const agent = {
			state,
			subscribe: (next: typeof listener) => {
				listener = next;
				return () => {};
			},
			abort() {},
			clearAllQueues() {},
			...extra?.agentProps,
			prompt: (input?: unknown) => onPrompt({ options, state, emit, push, agent }, input),
		} as {
			finishTurn?: (turn: { message: AgentMessage; toolResults: AgentMessage[] }) => Promise<unknown>;
		} & Record<string, unknown>;
		return { requestCorrelationId: () => undefined, agent };
	}) as unknown as CreateAgentFn;
}

describe("turn-outcome-settlement", () => {
	it("the worker honesty rail exempts detached collection but still warns on ordinary turns", async () => {
		const scratch = await isolatePancodeEnv("pancode-collection-rail-");
		let source: "injected" | "monitor" | "pending" | "ordinary" = "injected";
		const warnings: string[] = [];
		const fx = createSessionLoopFixture({
			deps: {
				middleware: createMiddlewareBundle({ registrations: [createUnbackedWorkerClaimRegistration()] }).contract,
				turnControl: {
					async run() {
						const block = source === "injected" ? "[Collected]\nThe scout found the fixture." : null;
						return { block, runIds: block === null ? [] : ["scout"] };
					},
				},
				createAgent: scriptedAgent(async ({ state, emit, push }) => {
					state.tools = [{ name: "dispatch" }] as NonNullable<typeof state.tools>;
					await emit({ type: "agent_start" });
					await emit({ type: "turn_start" });
					if (source === "monitor" || source === "pending") {
						const args = { op: "call", capability: "monitor", args: { mode: "collect", batch_id: "fixture" } };
						await emit({ type: "tool_execution_start", toolName: "gateway", toolCallId: "collect", args });
						await emit({
							type: "tool_execution_end",
							toolName: "gateway",
							toolCallId: "collect",
							isError: false,
							result: {
								content: [],
								details: {
									capability: "monitor",
									mode: "collect",
									batchId: "fixture",
									complete: source === "monitor",
									collected: source === "monitor",
								},
							},
						});
					}
					const message = textMsg("The scout found the fixture.");
					await push(message);
					await emit({ type: "agent_end", messages: [message] });
				}),
			},
		});
		fx.loop.onEvent((event) => {
			if (event.type === "notice" && event.text.includes("No dispatch ran this turn")) warnings.push(event.text);
		});
		try {
			for (const mode of ["injected", "monitor", "pending", "ordinary"] as const) {
				source = mode;
				warnings.length = 0;
				await fx.loop.submit("Summarize the fixture.");
				strictEqual(warnings.length, mode === "pending" || mode === "ordinary" ? 1 : 0, mode);
			}
		} finally {
			await fx.dispose();
			scratch.restore();
		}
	});
});

describe("prior-session-hint", () => {
	let env: IsolatedPancodeEnv;
	beforeEach(async () => {
		env = await isolatePancodeEnv("pancode-prior-session-");
	});
	afterEach(() => env.restore());

	function writePrior(
		cwd: string,
		id: string,
		createdAt: string,
		endedAt: string | null,
		rows: ReadonlyArray<Record<string, unknown>>,
		extraMeta: Record<string, unknown> = {},
	): void {
		const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd), id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "meta.json"),
			JSON.stringify({
				id,
				cwd,
				cwdHash: cwdHash(cwd),
				createdAt,
				endedAt,
				pancodeVersion: "0.9.2",
				sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
				...extraMeta,
			}),
		);
		writeJsonl(dirJoin(dir, "current.jsonl"), [
			{ type: "session", version: CURRENT_SESSION_FORMAT_VERSION, id, timestamp: createdAt, cwd },
			...rows,
		]);
	}
	const dirJoin = join;

	it("selects a recent closed session with two operator turns, excluding fork ancestors", () => {
		const cwd = join(env.dir, "project");
		const now = Date.now();
		const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
		for (const [id, parent, minutesAgo, count] of [
			["grandparent", null, 3, 2],
			["parent", "grandparent", 4, 2],
			["independent", null, 5, 2],
			["one-turn", null, 1, 1],
			["current", "parent", 0, 0],
			["future-closed", null, -5, 2],
		] as const) {
			writePrior(
				cwd,
				id,
				at(30),
				id === "current" ? null : at(minutesAgo),
				Array.from({ length: count }, (_, i) => ({
					kind: "message",
					turnId: `${id}-${i}`,
					parentTurnId: null,
					timestamp: at(30 - i),
					role: "user",
					payload: { text: `task ${id}` },
				})),
				{ parentSessionId: parent },
			);
		}
		strictEqual(
			latestPriorSession(cwd, "", now)?.id,
			"grandparent",
			"a closed session is eligible without a ten-minute wait",
		);
		strictEqual(latestPriorSession(cwd, "current", now)?.id, "independent", "neither fork ancestor is prior");
		strictEqual(latestPriorSession(cwd, "", now, 1)?.id, "one-turn", "the TUI's last here counts a one-question session");
		const facts = sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n");
		match(facts, new RegExp(at(1).replaceAll(".", "\\.")));
		match(facts, /Answer "last time" from this record; git log is not session history/);
	});
});
