// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS, type OutputStyle } from "../../src/core/defaults.js";
import { createFrameClock } from "../../src/core/frame-clock.js";
import { setPresentationTier } from "../../src/core/presentation-tier.js";
import type { TelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { makeTelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { reportTerminalColors, terminalBackground } from "../../src/core/terminal-background.js";
import { finishRunResult } from "../../src/domains/dispatch/run-settlement.js";
import { buildContextLedger } from "../../src/domains/session/context-ledger.js";
import type { WorkerRunEntry } from "../../src/domains/session/index.js";
import type { TelemetryView } from "../../src/domains/telemetry/contract.js";
import {
	createWorkerProgressFold,
	WORKER_ACTION_TRAIL_LIMIT,
	WORKER_TOOL_NAME_LIMIT,
} from "../../src/domains/telemetry/worker-progress.js";
import {
	type ApplicationInputTui,
	getCapabilities,
	getKeybindings,
	InstrumentedTuiAltScreen,
	InstrumentedTuiMainScreen,
	ScrollView,
	setCapabilities,
	setKeybindings,
	stripTerminalSequences,
	type Terminal,
	Text,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
	VStack,
	visibleWidth,
} from "../../src/engine/tui.js";
import { budgetAlertNotice, safetyBlockedNotice } from "../../src/interactive/bus-notices.js";
import { type ChatPanel, createChatPanel } from "../../src/interactive/chat-panel.js";
import { appendNotice } from "../../src/interactive/command-output.js";
import { openContextOverlay } from "../../src/interactive/context-overlay.js";
import { dockTop } from "../../src/interactive/dock.js";
import { createEditorSubmitController, type EditorSubmitDeps } from "../../src/interactive/editor-submit.js";
import { healthData, healthLines } from "../../src/interactive/health-overlay.js";
import { createProcessInteractiveShell, fullscreenTuiOptions } from "../../src/interactive/interactive-shell.js";
import {
	createInteractiveSlashRuntime,
	type InteractiveSlashRuntimeDeps,
} from "../../src/interactive/interactive-slash-runtime.js";
import {
	createKeybindingManager,
	createKeybindingManagerForTesting,
} from "../../src/interactive/keybinding-manager.js";
import { buildLayout, releaseRegularDock, returnToLiveEdge } from "../../src/interactive/layout.js";
import { showPancodeOverlayFrame } from "../../src/interactive/overlay-frame.js";
import { openAskUserOverlay } from "../../src/interactive/overlays/ask-user.js";
import type { ToolExecutionFinished } from "../../src/interactive/renderers/tool-call-model.js";
import {
	renderBashTranscriptExecution,
	renderToolExecution,
	renderToolPreview,
} from "../../src/interactive/renderers/tool-execution.js";
import { VSCODE_IMAGES_OFF_HINT } from "../../src/interactive/renderers/tool-images.js";
import { renderToolSubline } from "../../src/interactive/renderers/tool-subline.js";
import { renderWorkerEntryLines } from "../../src/interactive/renderers/worker-entry.js";
import { createStreamPacer, type StreamPacerSlice } from "../../src/interactive/stream-pacer.js";
import {
	assistantMarkerGlyph,
	createPancodeTheme,
	formatContextPercent,
	GLYPH,
	pancodeTheme,
} from "../../src/interactive/theme/index.js";
import { transcriptDetail } from "../../src/interactive/transcript-detail.js";
import {
	workerEntriesFromRunEntries,
	workerRunEntryFields,
	workerSettledFields,
	workerSettledFromData,
} from "../../src/interactive/worker-replay.js";
import { middlewareHookFailedSessionNotice } from "../../src/session-control/session-notices.js";
import {
	createWorkerStream,
	type WorkerEntryState,
	type WorkerRunResultFacts,
} from "../../src/session-control/worker-stream.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { settledRunTrust } from "../harness/settled-run.js";
import { telemetryCall, telemetryViewOf } from "../harness/telemetry-view.js";

function plainRender(panel: ChatPanel, width = 120): string {
	return panel.render(width).map(stripTerminalSequences).join("\n");
}

function startCall(panel: ChatPanel, toolCallId: string, toolName: string, args: unknown) {
	panel.applyEvent({ type: "tool_execution_start", toolCallId, toolName, args } as never);
}
function endCall(
	panel: ChatPanel,
	toolCallId: string,
	toolName: string,
	result: unknown,
	isError = false,
	durationMs?: number,
) {
	panel.applyEvent({
		type: "tool_execution_end",
		toolCallId,
		toolName,
		result,
		isError,
		...(durationMs === undefined ? {} : { durationMs }),
	} as never);
}

function startTool(panel: ChatPanel, id = "tool-1"): void {
	startCall(panel, id, "bash", { command: "printf tool-command" });
}

function updateTool(panel: ChatPanel, text: string, id = "tool-1"): void {
	panel.applyEvent({ type: "tool_execution_update", toolCallId: id, partialResult: text } as never);
}

function endTool(panel: ChatPanel, text: string, id = "tool-1"): void {
	endCall(panel, id, "bash", text, false, 25);
}

describe("PanCode rendering invariants", () => {
	it("keeps reasoning, prose, and tools in stream order", () => {
		const panel = createChatPanel({ now: () => 1_000 });
		const message = (thinking: string, text: string) => {
			panel.applyEvent({ type: "message_start", message: { role: "assistant" } } as never);
			panel.applyEvent({ type: "thinking_delta", contentIndex: 0, delta: thinking, partialThinking: thinking });
			panel.applyEvent({ type: "text_delta", contentIndex: 1, delta: text, partialText: text });
			panel.applyEvent({
				type: "message_end",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking },
						{ type: "text", text },
					],
				},
			} as never);
		};
		message("reason one", "before tool");
		startTool(panel);
		endTool(panel, "tool result");
		message("reason two", "after tool");
		panel.applyEvent({ type: "agent_end", messages: [] } as never);

		const rendered = plainRender(panel);
		const firstReasoning = rendered.indexOf("reason one");
		const before = rendered.indexOf("before tool");
		const tool = rendered.indexOf("tool-command");
		const secondReasoning = rendered.indexOf("reason two", firstReasoning + 1);
		const after = rendered.indexOf("after tool");
		ok(firstReasoning >= 0, "first reasoning marker should render");
		ok(firstReasoning < before && before < tool && tool < secondReasoning && secondReasoning < after, rendered);
	});

	it("keeps every bullet of a list that follows a paragraph with no blank line", () => {
		// A list with no blank line above it is still a list: its first bullet stays on its own row.
		const text =
			"Gateway capabilities (reached through gateway on demand)\n- Inspect: read files\n- Search: grep the tree";
		const panel = createChatPanel({ now: () => 1_000 });
		panel.applyEvent({ type: "message_start", message: { role: "assistant" } } as never);
		panel.applyEvent({ type: "text_delta", contentIndex: 0, delta: text, partialText: text });
		panel.applyEvent({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text }] },
		} as never);
		panel.applyEvent({ type: "agent_end", messages: [] } as never);
		const rows = plainRender(panel, 80).split("\n");
		ok(!rows.some((row) => /\S -\s*$/u.test(row)), rows.join("\n"));
		ok(
			rows.some((row) => /^\s*- Inspect: read files/u.test(row)),
			rows.join("\n"),
		);
		ok(
			rows.some((row) => /^\s*- Search: grep the tree/u.test(row)),
			rows.join("\n"),
		);
	});

	it("states a skill suggestion the model wrote after its narration as a § row ahead of the answer", () => {
		const panel = createChatPanel({ now: () => 1_000 });
		panel.applyEvent({ type: "message_start", message: { role: "assistant" } } as never);
		const partial = "I checked the tests first.\nSuggested skill: /sk";
		panel.applyEvent({ type: "text_delta", contentIndex: 0, delta: partial, partialText: partial });
		// A half-streamed line is ordinary prose until it is whole. The prose filter holds the
		// unfinished last grapheme back, so the streamed row stops one character short.
		const streaming = plainRender(panel);
		ok(streaming.indexOf("I checked the tests first.") < streaming.indexOf("Suggested skill: /s"), streaming);
		const full = "I checked the tests first.\nSuggested skill: /skill tdd\nNow the failing test.";
		panel.applyEvent({ type: "text_delta", contentIndex: 0, delta: full.slice(partial.length), partialText: full });
		panel.applyEvent({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: full }] },
		} as never);
		panel.applyEvent({ type: "agent_end", messages: [] } as never);
		const rendered = plainRender(panel);
		const lines = rendered.split("\n");
		// The suggestion is advice for the operator: its own row under the
		// knowledge mark, never the agent's prose, and never repeated.
		strictEqual(lines[0], `${GLYPH.classKnowledge} suggests /skill tdd`, rendered);
		doesNotMatch(rendered, /Suggested skill:/u);
		strictEqual(rendered.split("/skill tdd").length, 2, rendered);
		ok(
			lines.some((line) => line === `${assistantMarkerGlyph()} I checked the tests first.`),
			rendered,
		);
		ok(rendered.indexOf("I checked the tests first.") < rendered.indexOf("Now the failing test."), rendered);
		const styled = panel.render(120).join("\n");
		ok(styled.includes(pancodeTheme().fg("accent", "/skill tdd")), "the command reads in the slash-command accent");
	});

	it("changes the preset while a tool remains live", () => {
		let style: OutputStyle = "standard";
		const panel = createChatPanel({ getOutputStyle: () => style, now: () => 1_000 });
		panel.applyEvent({
			type: "thinking_delta",
			contentIndex: 0,
			delta: "private reasoning body",
			partialThinking: "private reasoning body",
		});
		startTool(panel);

		style = "detailed";
		const expanded = plainRender(panel);
		match(expanded, /private reasoning body/u);
		match(expanded, /tool-command/u);

		style = "compact";
		const folded = plainRender(panel);
		doesNotMatch(folded, /private reasoning body/u);
		match(folded, /^│ Thinking$/mu);
		match(folded, /tool-command/u);
	});

	/** A thinking model's turn: reasoning before every call, then reasoning before the answer. */
	const thinkingTurn = (
		style: OutputStyle,
		steps: ReadonlyArray<readonly [thinking: string | null, call: string | null]>,
	) => {
		// The turn's reasoning count is the read model's, one call per message (#434 §11.3).
		let view: TelemetryView | null = null;
		const panel = createChatPanel({ getOutputStyle: () => style, now: () => 1_000, getTelemetry: () => view });
		panel.appendUser("Find the flaky test");
		panel.applyEvent({ type: "agent_start", turnId: "think" } as never);
		const messages: unknown[] = [];
		const message = (thinking: string | null, text?: string) => {
			panel.applyEvent({ type: "message_start", message: { role: "assistant" } } as never);
			if (thinking !== null)
				panel.applyEvent({ type: "thinking_delta", contentIndex: 0, delta: thinking, partialThinking: thinking });
			const content = [
				...(thinking === null ? [] : [{ type: "thinking", thinking }]),
				...(text === undefined ? [] : [{ type: "text", text }]),
			];
			const settled = {
				role: "assistant",
				content,
				stopReason: text === undefined ? "toolUse" : "stop",
				usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 40 },
			};
			panel.applyEvent({ type: "message_end", message: settled } as never);
			messages.push(settled);
		};
		const observed = (unit: string, count: number) => ({
			content: [{ type: "text", text: "x" }],
			details: { observation: { unit, shownCount: count, totalCount: count } },
		});
		const calls: Record<string, [string, unknown, unknown]> = {
			read: ["read", { path: "src/retry.js" }, observed("lines", 3)],
			grep: ["grep", { pattern: "Math.random" }, observed("matches", 1)],
			test: ["read", { path: "tests/retry.test.js" }, observed("lines", 3)],
			bash: ["bash", { command: "npm test" }, { content: [{ type: "text", text: "ok" }], details: { exitCode: 0 } }],
		};
		steps.forEach(([thinking, call], index) => {
			if (thinking !== null) message(thinking);
			// A model call that returned only reasoning leaves two stretches side by side.
			if (call === null) return;
			const action = calls[call];
			ok(action, `unknown tool fixture ${call}`);
			const [toolName, args, result] = action;
			const id = `c${index}`;
			act(panel, id, toolName, args, result);
		});
		message("summarize the cause", "The jitter was real randomness.");
		view = telemetryViewOf(
			"thinking-turn",
			messages.flatMap(() =>
				telemetryCall("thinking-turn", { turnId: "think", usage: { input: 100, output: 20, reasoning: 40 }, usd: null }),
			),
		);
		panel.applyEvent({ type: "agent_end", messages } as never);
		return plainRender(panel, 100);
	};
	const markerRows = (rendered: string) =>
		rendered.split("\n").filter((row) => /^│ Thinking(?: · \d+ tokens)?$/u.test(row));

	it("folds a thinking model's explorations across its reasoning in Compact, one marker per run", () => {
		const rendered = thinkingTurn("compact", [
			["read the module", "read"],
			["search for the jitter", "grep"],
			["check the test", "test"],
			["run it", "bash"],
		]);
		// One fold for the three explorations: the reasoning between them does not split it.
		strictEqual(rendered.match(/explored/gu)?.length, 1, rendered);
		match(rendered, /^▸ explored 2 files, 1 search {2,}✓$/mu);
		// A marker ahead of the fold, one ahead of the command, and one ahead of the answer.
		deepStrictEqual(markerRows(rendered), ["│ Thinking", "│ Thinking", "│ Thinking · 200 tokens"]);
		ok(rendered.indexOf("· 200 tokens") < rendered.indexOf("The jitter was real randomness."), rendered);
	});

	it("keeps a Compact fold's inner reasoning as the one marker ahead of it, with the turn's count", () => {
		const rendered = thinkingTurn("compact", [
			[null, "read"],
			["search for the jitter", "grep"],
		]);
		strictEqual(rendered.match(/explored/gu)?.length, 1, rendered);
		const rows = rendered.split("\n");
		const marker = rows.indexOf("│ Thinking");
		ok(marker >= 0 && marker < rows.findIndex((row) => row.startsWith("▸ explored")), rendered);
		// The answer's own reasoning keeps its marker, which carries the turn's count.
		deepStrictEqual(markerRows(rendered), ["│ Thinking", "│ Thinking · 80 tokens"]);
	});

	it("shows Standard's unified reasoning rail before actions and PanCode's words", () => {
		const rendered = thinkingTurn("standard", [
			["read the module", "read"],
			["the test is next", null],
			["run it", "bash"],
		]);
		// Reasoning ahead of an action keeps its words, never the bare marker (bt-11 b).
		deepStrictEqual(markerRows(rendered), []);
		match(rendered, /│ Thinking · read the module\n\n▸ read src\/retry\.js/u);
		// Stretches of reasoning that nothing visible separates merge under one thinking rail.
		match(rendered, /\n│ Thinking · the test is next\n│ run it\n\n\$ Panos ran `npm test`/u);
		match(
			rendered,
			new RegExp(`│ Thinking · summarize the cause\\n\\n${assistantMarkerGlyph()} The jitter was real randomness\\.`, "u"),
		);
		// A cut stretch after an action keeps its label on the hint row that replaced its first row (bt-11 i).
		const cut = thinkingTurn("standard", [
			["read the module", "read"],
			[Array.from({ length: 12 }, (_, line) => `step ${line} of the plan`).join("\n"), null],
		]);
		match(cut, /\n│ Thinking · … \d+ rows\n│ step/u);
		const detailed = thinkingTurn("detailed", [["read the module", "read"]]);
		match(detailed, /│ Thinking · read the module\n\n▸ read src\/retry\.js/u);
	});

	it("replaces cumulative partials and re-expands at the latest state", () => {
		let style: OutputStyle = "detailed";
		const panel = createChatPanel({ getOutputStyle: () => style, now: () => 1_000 });
		startTool(panel);
		updateTool(panel, "obsolete snapshot");
		match(plainRender(panel), /obsolete snapshot/u);

		updateTool(panel, "replacement snapshot");
		const replaced = plainRender(panel);
		doesNotMatch(replaced, /obsolete snapshot/u);
		match(replaced, /replacement snapshot/u);

		style = "compact";
		updateTool(panel, "latest while folded");
		const folded = plainRender(panel);
		doesNotMatch(folded, /replacement snapshot|latest while folded/u);

		style = "detailed";
		const reExpanded = plainRender(panel);
		doesNotMatch(reExpanded, /replacement snapshot/u);
		match(reExpanded, /latest while folded/u);
	});

	it("keeps captured live output across preset changes", () => {
		let style: OutputStyle = "detailed";
		const panel = createChatPanel({ getOutputStyle: () => style, now: () => 1_000 });
		startTool(panel);
		updateTool(panel, "visible before pause");

		style = "standard";
		updateTool(panel, "accepted while paused");
		const paused = plainRender(panel);
		doesNotMatch(paused, /visible before pause/u);
		match(paused, /accepted while paused/u);

		style = "detailed";
		const resumed = plainRender(panel);
		match(resumed, /accepted while paused/u);
		doesNotMatch(resumed, /visible before pause/u);
	});

	it("renders one physical row per line for a multi-line bash command and cursor-moving output", () => {
		// pi-tui's diff renderer treats each array element as one terminal row. A
		// raw newline or cursor movement inside one shifts every row below it, and
		// the composer border kept residue from a bash row after a tool batch.
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the control bytes are the subject
		const control = /[\x00-\x08\x0a-\x1f\x7f]/u;
		for (const style of ["compact", "standard", "detailed"] as const) {
			const panel = createChatPanel({ getOutputStyle: () => style, now: () => 1_000 });
			startCall(panel, "tool-1", "bash", { command: "cd /var/tmp &&\nls -la\r\n\x1b[2Aecho done" });
			const assertRows = (phase: string): void => {
				for (const line of panel.render(80)) {
					// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR is the one sequence a row may carry
					const unstyled = line.replace(/\x1b\[[0-9;]*m/gu, "").replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/gu, "");
					doesNotMatch(unstyled, control, `${style} ${phase}: ${JSON.stringify(line)}`);
				}
			};
			assertRows("live");
			updateTool(panel, "Progress 1\x1b[1A\x1b[2K\rProgress 2\b\b");
			assertRows("partial");
			endTool(panel, "Progress 1\x1b[1A\x1b[2K\rProgress 2\b\b\x07");
			assertRows("settled");
		}
	});

	it("advances a running tool clock while worker time requires a read-model DTO", () => {
		let clock = 10_000;
		const panel = createChatPanel({ now: () => clock });
		panel.applyEvent({ type: "agent_start" } as never);
		startTool(panel);
		panel.applyWorkerState({
			assignmentId: "helper-1",
			runId: "h1lp3r",
			origin: "agent",
			helper: true,
			agentId: "context-scout",
			task: "Summarize prior probe benchmarks.",
			runtime: { kind: "pancode", connectionId: "node-b", wireModelId: "qwen3.8-27b" },
			text: "",
			droppedLines: 0,
			tools: [],
			attempts: [{ runId: "h1lp3r", connectionLabel: "node-b/qwen3.8-27b" }],
			pending: true,
			startedAtMs: clock,
		});
		const before = plainRender(panel);
		clock += 2_300;
		// No invalidate between the frames: only the clock moved.
		const after = plainRender(panel);
		// A running row's verb is progressive; its tail is the live mark and the elapsed.
		// A sub-second live elapsed shows only where the tier states every duration.
		match(before, /running `printf tool-command` ●\n/u);
		match(after, /running `printf tool-command` ● 2\.3s/u);
		strictEqual(after.match(/2\.3s/gu)?.length, 1, "worker elapsed requires a journal DTO");
	});

	it("clears partial state at terminal settlement and ignores late updates", () => {
		const panel = createChatPanel({ getOutputStyle: () => "detailed", now: () => 1_000 });
		startTool(panel);
		updateTool(panel, "partial-only text");
		endTool(panel, "sealed final text");
		updateTool(panel, "late partial text");

		const rendered = plainRender(panel);
		match(rendered, /sealed final text/u);
		doesNotMatch(rendered, /partial-only text|late partial text|live output/u);
	});
});

function workerCard(runId: string): WorkerEntryState {
	return {
		assignmentId: "a",
		runId,
		origin: "user",
		agentId: "verifier",
		runtime: { kind: "pancode", connectionId: "node-a", wireModelId: "m" },
		text: "",
		droppedLines: 0,
		tools: [],
		attempts: [{ runId, connectionLabel: "node-a" }],
		pending: false,
	};
}

describe("worker rendering invariants", () => {
	it("keeps identified concurrent calls pending after unmatched or duplicate finishes", () => {
		const progress = createWorkerProgressFold();
		for (const toolCallId of ["first", "second"]) {
			progress.observe({
				type: "pancode_tool_start",
				payload: { tool: "read", toolCallId, action: { verb: "reading", object: `${toolCallId}.ts` } },
			});
		}
		progress.observe({ type: "pancode_tool_finish", payload: { tool: "read", toolCallId: "unknown" } });
		strictEqual(progress.snapshot().currentAction?.toolCallId, "second");
		strictEqual(progress.snapshot().phase, "tool");
		for (let index = 0; index < 2; index += 1) {
			progress.observe({ type: "pancode_tool_finish", payload: { tool: "read", toolCallId: "first" } });
			strictEqual(progress.snapshot().currentAction?.toolCallId, "second");
			strictEqual(progress.snapshot().phase, "tool");
		}
		progress.observe({ type: "pancode_tool_finish", payload: { tool: "read", toolCallId: "second" } });
		strictEqual(progress.snapshot().currentAction, null);
		strictEqual(progress.snapshot().phase, "waiting");

		progress.observe({ type: "pancode_tool_start", payload: { tool: "read" } });
		progress.observe({ type: "pancode_tool_finish", payload: { tool: "read", toolCallId: "legacy" } });
		strictEqual(progress.snapshot().currentAction, null);
		strictEqual(progress.snapshot().phase, "waiting");
	});

	it("discards worker reasoning content", () => {
		const progress = createWorkerProgressFold();
		strictEqual(
			progress.observe({
				type: "message_update",
				assistantMessageEvent: { type: "thinking_delta", delta: "worker chain of thought" },
			}),
			true,
		);

		const thinking = progress.snapshot();
		strictEqual(thinking.phase, "thinking");
		strictEqual(thinking.tailText, "");
		doesNotMatch(JSON.stringify(thinking), /worker chain of thought/u);
	});

	it("keeps only redacted and bounded worker tool activity", () => {
		const progress = createWorkerProgressFold();
		for (let index = 0; index < WORKER_TOOL_NAME_LIMIT + 4; index += 1) {
			const tool = `tool-${index}`;
			const toolCallId = `call-${index}`;
			progress.observe({
				type: "pancode_tool_start",
				payload: {
					tool,
					toolCallId,
					action: { verb: "read", object: `redacted-target-${index}` },
					args: { credential: `raw-secret-${index}` },
				},
			});
			progress.observe({ type: "pancode_tool_finish", payload: { tool, toolCallId } });
		}

		const snapshot = progress.snapshot();
		strictEqual(snapshot.toolNames.length, WORKER_TOOL_NAME_LIMIT);
		strictEqual(snapshot.recentActions.length, WORKER_ACTION_TRAIL_LIMIT);
		deepStrictEqual(
			snapshot.recentActions.map((action) => action.tool),
			["tool-11", "tool-10", "tool-9", "tool-8"],
		);
		match(JSON.stringify(snapshot), /redacted-target-11/u);
		doesNotMatch(JSON.stringify(snapshot), /raw-secret/u);
	});

	it("keeps blocked and failed outcomes on finished calls without treating them as completed work", () => {
		const progress = createWorkerProgressFold();
		for (const [toolCallId, outcome] of [
			["blocked-call", "blocked"],
			["failed-call", "error"],
		] as const) {
			progress.observe({
				type: "pancode_tool_start",
				payload: { tool: "read", toolCallId, action: { verb: "reading", object: `${toolCallId}.ts` } },
			});
			progress.observe({ type: "pancode_tool_finish", payload: { tool: "read", toolCallId, outcome } });
		}
		deepStrictEqual(
			progress.snapshot().recentActions.map((action) => action.outcome),
			["error", "blocked"],
		);
		const entry = {
			...workerCard("run-outcomes"),
			tools: ["read"],
			result: { outcome: "failed", durationMs: 1000, toolCalls: 2 },
			progress: progress.snapshot(),
		} as unknown as WorkerEntryState;
		const settled = workerSettledFields(entry);
		ok(settled);
		deepStrictEqual(
			workerSettledFromData(settled)?.calls?.map((call) => call.outcome),
			["error", "blocked"],
		);
		const rows = renderWorkerEntryLines(entry, 90, { detail: transcriptDetail("detailed") })
			.map(stripTerminalSequences)
			.join("\n");
		match(rows, /read blocked-call\.ts ✗ blocked/u);
		match(rows, /read failed-call\.ts ✗ failed/u);
	});

	it("neutralizes dead tool-call markup in a worker's live answer tail", () => {
		const entry = {
			...workerCard("run-markup"),
			text: 'Evidence found. <tool_call>{"name":"read","arguments":{"path":"secrets"}}</tool_call> Reporting now.',
			pending: true,
		} as unknown as WorkerEntryState;
		const live = renderWorkerEntryLines(entry, 100, { unbounded: true }).map(stripTerminalSequences).join("\n");
		// The live row states the phase; the answer tail reads in /views, with dead markup neutralized.
		match(live, /Evidence found\.\s+Reporting now\./u);
		doesNotMatch(live, /<tool_call>|"secrets"/u);
	});

	it("fits execution and validation failures at narrow widths", () => {
		const envelope = fixtureEnvelope("width-run");
		const draft = fixtureReceiptDraft(envelope);
		draft.quality.resultContract = {
			sourceId: "agent-result-contract:mutation-report:fixture",
			validatorDigest: "a".repeat(64),
			conformance: "pass",
			quality: "fail",
		};
		const receipt = finishRunResult(draft, envelope, {
			terminal: { terminalReason: draft.terminalReason ?? "completed" },
			processExitCode: envelope.exitCode,
			frameType: null,
			usage: undefined,
		}).result;
		const entry: WorkerEntryState = {
			assignmentId: envelope.id,
			runId: envelope.id,
			origin: "user",
			agentId: "coder",
			runtime: { kind: "pancode", connectionId: "codex", wireModelId: "gpt-5.6-luna" },
			text: "",
			droppedLines: 0,
			tools: [],
			attempts: [],
			pending: false,
			result: { outcome: "succeeded", durationMs: 21000, trust: settledRunTrust(receipt) },
		};
		for (const width of [24, 44, 76]) {
			const lines = renderWorkerEntryLines(entry, width, {});
			ok(
				lines.every((line) => visibleWidth(line) <= width),
				`width ${width}: ${lines.map(visibleWidth)}`,
			);
			const plain = lines.map(stripTerminalSequences).join(" ").replace(/│/gu, " ").replace(/\s+/gu, " ");
			// The failure leads the row in place of the task; a failed validation never reads as done.
			match(plain, /✗ ◇ coder validation failed/u);
			doesNotMatch(plain, /✓|\bdone\b/u);
			match(plain, /(?<!recorded )validation failed/u);
			doesNotMatch(plain, /Ctrl\+O/u);
		}
	});

	it("renders the same sealed outcome facts live and on replay", () => {
		const facts: WorkerRunResultFacts = {
			outcome: "succeeded",
			exitCode: 0,
			tokenCount: 42,
			durationMs: 900,
			toolCalls: 3,
			contract: "pass",
			text: "sealed worker answer",
		};
		const readResult = (): WorkerRunResultFacts => facts;
		const stream = createWorkerStream({ readResult });
		const started = stream.started({
			runId: "run-1",
			assignmentId: "assignment-1",
			attempt: 0,
			requestOrigin: "user",
			agentId: "scout",
			connectionId: "local",
			wireModelId: "worker-model",
			runtimeId: "openai",
			runtimeKind: "http",
			pid: 123,
		} as never);
		if (started === null) throw new Error("worker did not start");
		const completed = stream.completed({
			runId: "run-1",
			outcome: "succeeded",
			outcomeCode: null,
			outcomeDetail: null,
			tokenCount: 1,
			durationMs: 1,
			exitCode: 0,
			toolActivity: null,
		} as never);
		if (completed === null) throw new Error("worker did not settle");

		const entry: WorkerRunEntry = {
			kind: "workerRun",
			turnId: "turn-1",
			parentTurnId: null,
			timestamp: "2026-09-01T00:00:00.000Z",
			assignmentId: "assignment-1",
			runId: "run-1",
			origin: "user",
			agentId: "scout",
			runtime: { kind: "pancode", connectionId: "local", wireModelId: "worker-model" },
		};
		const replayed = workerEntriesFromRunEntries([entry], readResult).get("assignment-1");
		if (replayed === undefined) throw new Error("worker did not replay");

		deepStrictEqual(completed.entry.result, replayed.result);
		strictEqual(completed.entry.text, replayed.text);
		strictEqual(completed.entry.pending, false);
		strictEqual(replayed.pending, false);
		deepStrictEqual(renderWorkerEntryLines(completed.entry, 120, {}), renderWorkerEntryLines(replayed, 120, {}));
	});
});

// Exercise the public renderer and input path without a PTY or private engine fields.
class RenderingTerminal implements Terminal {
	constructor(
		public columns = 80,
		public rows = 24,
	) {}
	kittyProtocolActive = false;
	writes: string[] = [];
	input: (data: string) => void = () => {};
	start(onInput: (data: string) => void): void {
		this.input = onInput;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

const silentObserver = { beginFrame() {}, endFrame() {}, beginPhase() {}, endPhase() {} };

function layoutParts(
	chat: Parameters<typeof buildLayout>[0]["chat"],
	banner = "banner",
	editor = "editor",
	footer = "footer",
) {
	return { banner: new Text(banner, 0, 0), chat, editor: new Text(editor, 0, 0), footer: new Text(footer, 0, 0) };
}

function mountTranscript(tui: TuiAltScreen, root: ReturnType<typeof buildLayout>) {
	ok(root instanceof VStack);
	const scroll = root.children[0];
	ok(scroll instanceof ScrollView);
	tui.setLayoutRoot(root);
	return scroll;
}

const act = (panel: ChatPanel, id: string, toolName: string, args: unknown, result: unknown, isError = false) => {
	startCall(panel, id, toolName, args);
	endCall(panel, id, toolName, result, isError, 5);
};

const STREAMED_ANSWER = [
	"## Retry design",
	"",
	"The loop owns **how many** attempts and **how long** to wait.",
	"",
	...Array.from({ length: 12 }, (_, i) => `- step ${i} uses \`backoff(${i})\``),
	"",
	"```ts",
	...Array.from({ length: 12 }, (_, i) => `const delay${i} = backoff(${i});`),
	"```",
	"",
	"Tests drive the clock directly.",
].join("\n");

function streamAnswer(panel: ChatPanel, text: string): void {
	panel.applyEvent({ type: "agent_start" } as never);
	panel.applyEvent({ type: "message_start", message: { role: "assistant" } } as never);
	for (let at = 0; at < text.length; at += 4) {
		panel.applyEvent({ type: "text_delta", contentIndex: 0, delta: text.slice(at, at + 4) } as never);
	}
}

function settleAnswer(panel: ChatPanel, text: string): void {
	const message = {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		usage: { input: 900, output: 120, cacheRead: 0, cacheWrite: 0 },
	};
	panel.applyEvent({ type: "message_end", message } as never);
	panel.applyEvent({ type: "agent_end", messages: [message] } as never);
}

describe("streamed answers settle in place", () => {
	it("keeps every streamed row byte-stable when the answer finalizes", () => {
		const panel = createChatPanel({ now: () => 0 });
		panel.appendUser("Explain the retry design.");
		streamAnswer(panel, STREAMED_ANSWER);
		const streamed = panel.render(80);
		settleAnswer(panel, STREAMED_ANSWER);
		const settled = panel.render(80);
		// Only the receipt is added below; rows the operator already saw never change. The one
		// exception is the open tail row, which gains the last grapheme the prose filter held back.
		ok(settled.length > streamed.length, "the settled turn gains its receipt");
		deepStrictEqual(settled.slice(0, streamed.length - 1), streamed.slice(0, -1));
		const tail = streamed.at(-1) ?? "";
		const settledTail = settled[streamed.length - 1] ?? "";
		ok(stripTerminalSequences(settledTail).startsWith(stripTerminalSequences(tail)), settledTail);
		strictEqual(stripTerminalSequences(settledTail), `${stripTerminalSequences(tail)}.`);
	});

	it("never restyles a row above the open trailing block while the answer streams", () => {
		const panel = createChatPanel({ now: () => 0 });
		panel.appendUser("Explain the retry design.");
		panel.applyEvent({ type: "agent_start" } as never);
		panel.applyEvent({ type: "message_start", message: { role: "assistant" } } as never);
		let previous = panel.render(80);
		for (let at = 0; at < STREAMED_ANSWER.length; at += 4) {
			panel.applyEvent({ type: "text_delta", contentIndex: 0, delta: STREAMED_ANSWER.slice(at, at + 4) } as never);
			const frame = panel.render(80);
			let changed = 0;
			while (changed < previous.length && changed < frame.length && previous[changed] === frame[changed]) changed += 1;
			// Stock Markdown renders top-level blocks independently, so only the open block may change.
			// Measured at width 80 on STREAMED_ANSWER, the deepest restyle reaches 3 rows from the end
			// (the open fence). The bound is 4 so a whole-answer restyle, which touches rows far above
			// the open block, fails instead of hiding inside a window sized for the tallest block.
			ok(changed >= frame.length - 4, `delta at ${at} restyled row ${changed} of ${frame.length}`);
			previous = frame;
		}
	});

	it("streams against one settled run array and keeps the regular root equal to the frame", () => {
		const panel = createChatPanel({ now: () => 0 });
		for (let turn = 0; turn < 3; turn += 1) {
			panel.appendUser(`Question ${turn}.`);
			streamAnswer(panel, `Answer ${turn} with **bold** text.`);
			settleAnswer(panel, `Answer ${turn} with **bold** text.`);
		}
		const banner = new Text("banner", 0, 0);
		const editor = new Text("editor", 0, 0);
		const footer = new Text("footer", 0, 0);
		const root = buildLayout({ banner, chat: panel, editor, footer });
		const expected = (): string[] => [
			...banner.render(80),
			"",
			...panel.render(80),
			"",
			...editor.render(80),
			...footer.render(80),
		];
		deepStrictEqual(root.render(80), expected());
		panel.appendUser("Explain the retry design.");
		streamAnswer(panel, STREAMED_ANSWER.slice(0, 40));
		// This frame freezes the new prompt row; from here on only the answer streams.
		deepStrictEqual(root.render(80), expected());
		panel.applyEvent({ type: "text_delta", contentIndex: 0, delta: " " } as never);
		const first = panel.renderRegions(80);
		ok(first.pieces.length > 1, "settled turns form a run ahead of the streaming answer");
		ok((first.pieces.at(-1)?.length ?? 0) > 0, "the streaming answer renders after the run");
		deepStrictEqual(root.render(80), expected());
		for (let at = 40; at < 200; at += 8) {
			panel.applyEvent({ type: "text_delta", contentIndex: 0, delta: STREAMED_ANSWER.slice(at, at + 8) } as never);
			const frame = panel.renderRegions(80);
			// The settled rows are the same array every streamed frame; only the answer's pieces are new.
			strictEqual(frame.pieces[0], first.pieces[0]);
			deepStrictEqual(root.render(80), expected());
		}
		// A taller banner moves the run down a row: the root rewrites it rather than trusting stale rows.
		banner.setText("banner\nsecond banner row");
		banner.invalidate();
		deepStrictEqual(root.render(80), expected());
		banner.setText("banner");
		banner.invalidate();
		deepStrictEqual(root.render(80), expected());
		settleAnswer(panel, STREAMED_ANSWER.slice(0, 200));
		deepStrictEqual(root.render(80), expected());
		// The frame after a settle serves the grown run, which now covers the answer.
		panel.appendUser("Next question.");
		const settled = panel.renderRegions(80);
		ok((settled.pieces[0]?.length ?? 0) > (first.pieces[0]?.length ?? 0), "a settled entry joins the run");
		deepStrictEqual(settled.pieces.flat(), panel.render(80));
		deepStrictEqual(root.render(80), expected());
	});

	it("renders settled entries ahead in the other styles so a first Alt+O renders nothing", () => {
		let style: OutputStyle = "standard";
		let rendered = 0;
		const steps: Array<() => boolean> = [];
		const panel = createChatPanel({
			now: () => 0,
			getOutputStyle: () => style,
			onRenderMetrics: (metrics) => {
				rendered = metrics.entriesRendered;
			},
			scheduleIdle: (step) => steps.push(step),
		});
		const idle = () => {
			while (steps.length > 0) {
				const step = steps.shift();
				if (step?.()) steps.push(step);
			}
		};
		for (let turn = 0; turn < 6; turn += 1) {
			panel.appendUser(`Question ${turn}.`);
			streamAnswer(panel, `Answer ${turn}.`);
			settleAnswer(panel, `Answer ${turn}.`);
		}
		panel.render(80);
		// A streaming answer holds the job at its entry instead of being skipped.
		panel.appendUser("Still streaming.");
		streamAnswer(panel, "Partial");
		panel.render(80);
		idle();
		settleAnswer(panel, "Partial answer.");
		panel.render(80);
		idle();
		for (const next of ["detailed", "compact"] as const) {
			style = next;
			panel.render(80);
			strictEqual(rendered, 0, `the first switch to ${next} renders every entry from the cache`);
		}
	});

	it("caches a settled replay block per render key and re-renders a live one until it settles", () => {
		let style: OutputStyle = "standard";
		let clock = 0;
		const panel = createChatPanel({ now: () => clock, getOutputStyle: () => style });
		let settledCalls = 0;
		panel.appendReplayBlock((width) => {
			settledCalls += 1;
			return [`notice at ${width}`];
		});
		let running = true;
		let liveCalls = 0;
		panel.appendReplayBlock(
			() => {
				liveCalls += 1;
				return [running ? "running" : "done"];
			},
			() => running,
		);
		for (const next of ["standard", "detailed", "standard", "detailed"] as const) {
			style = next;
			panel.render(80);
			clock += 150;
		}
		strictEqual(settledCalls, 2, "one render per style, then served from the cache");
		ok(liveCalls >= 4, "a live block renders on every frame that asks");
		running = false;
		clock += 150;
		match(plainRender(panel, 80), /done/u);
		const settledLive = liveCalls;
		style = "standard";
		panel.render(80);
		style = "detailed";
		panel.render(80);
		strictEqual(liveCalls, settledLive + 1, "once settled, the formerly live block caches too");
	});

	it("drops the regular dock from the exit frame so the summary follows the transcript", () => {
		const parts = {
			banner: new Text("banner", 0, 0),
			chat: new Text("reply", 0, 0),
			editor: new Text("editor", 0, 0),
			footer: new Text("footer\nCtrl+C again to quit (3s)", 0, 0),
		};
		const root = buildLayout(parts);
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiMainScreen(terminal, silentObserver);
		tui.addChild(root);
		tui.start();
		try {
			tui.renderNow();
			const redraws = tui.fullRedraws;
			strictEqual(releaseRegularDock(root), true);
			terminal.writes = [];
			tui.renderNow();
			deepStrictEqual(
				root
					.render(terminal.columns)
					.map((row) => stripTerminalSequences(row).trim())
					.filter(Boolean),
				["banner", "reply"],
			);
			strictEqual(tui.fullRedraws, redraws, "the transcript above is not rewritten");
			strictEqual(terminal.writes.join("").split("\x1b[2K").length - 1, 3, "the dock's three rows are erased on screen");
		} finally {
			tui.stop();
		}
		strictEqual(releaseRegularDock(buildLayout(parts, { mode: "fullscreen" })), false, "fullscreen keeps its root");
	});

	it("never full-redraws the regular screen when an answer taller than it finalizes", () => {
		const terminal = new RenderingTerminal();
		terminal.rows = 12;
		const panel = createChatPanel({ now: () => 0, getTerminalRows: () => terminal.rows });

		const tui = new InstrumentedTuiMainScreen(terminal, silentObserver);
		tui.addChild(buildLayout(layoutParts(panel)));
		tui.start();
		try {
			panel.appendUser("Explain the retry design.");
			tui.renderNow();
			streamAnswer(panel, STREAMED_ANSWER);
			tui.renderNow();
			const redraws = tui.fullRedraws;
			settleAnswer(panel, STREAMED_ANSWER);
			tui.renderNow();
			strictEqual(tui.fullRedraws, redraws, "finalize rewrote rows already in scrollback");
		} finally {
			tui.stop();
		}
	});
});

describe("stream presentation timing", () => {
	it("emits an idle request with no timer, coalesces inside a period, and holds an exact 120 Hz grid", () => {
		let now = 1_000;
		const ticks: Array<() => void> = [];
		const timers: Array<{ callback: () => void; due: number; cancelled: boolean }> = [];
		const emittedAt: number[] = [];
		const clock = createFrameClock({
			frameRate: 60,
			now: () => now,
			scheduleNextTick: (callback) => {
				ticks.push(callback);
			},
			setTimeout: (callback, delayMs) => {
				const handle = { callback, due: now + delayMs, cancelled: false, unref: () => {} };
				timers.push(handle);
				return handle;
			},
			clearTimeout: (handle) => {
				(handle as { cancelled: boolean }).cancelled = true;
			},
		});
		clock.setSink((at) => emittedAt.push(at));

		// Idle request emits via nextTick with no timer delay.
		clock.requestFrame();
		strictEqual(timers.length, 0);
		strictEqual(ticks.length, 1);
		ticks.shift()?.();
		deepStrictEqual(emittedAt, [1_000]);

		// Multiple requests inside one period share a single scheduled frame.
		now += 5;
		clock.requestFrame();
		clock.requestFrame();
		strictEqual(ticks.length, 0);
		strictEqual(timers.length, 1);
		strictEqual(timers[0]?.due, 1_017);
		const firstTimer = timers.shift();
		now = firstTimer?.due ?? now;
		firstTimer?.callback();
		deepStrictEqual(emittedAt, [1_000, 1_017]);

		// Sustained demand at 120 Hz emits exactly rate * window (120) frames over a 1 s window.
		emittedAt.length = 0;
		clock.setRate(120);
		now += 100;
		const windowStart = now;
		const windowEnd = windowStart + 1_000;
		clock.setSink((at) => {
			emittedAt.push(at);
			if (at < windowEnd) clock.requestFrame();
		});
		clock.requestFrame();
		while (ticks.length > 0 || timers.some((entry) => !entry.cancelled)) {
			const tick = ticks.shift();
			if (tick) {
				tick();
				continue;
			}
			const next = timers.shift();
			if (!next || next.cancelled) continue;
			now = next.due;
			next.callback();
		}
		const sustainedFrames = emittedAt.filter((at) => at > windowStart && at <= windowEnd);
		strictEqual(sustainedFrames.length, 120);
		strictEqual(clock.overrunCount, 0);
		// `/doctor` reads the busiest second as the achieved rate; a new target starts it over.
		strictEqual(clock.peakRate, 120);
		clock.setRate(60);
		strictEqual(clock.peakRate, 0);
	});

	it("yields to timers and setImmediate when 60 Hz microtask demand overruns the frame period", async () => {
		const clock = createFrameClock({ frameRate: 60 });
		let frames = 0;
		let timers = 0;
		let immediates = 0;
		let stopped = false;
		const timer = setInterval(() => {
			timers += 1;
		}, 5);
		const pump = () => {
			if (stopped) return;
			immediates += 1;
			setImmediate(pump);
		};
		setImmediate(pump);
		try {
			await new Promise<void>((resolve) => {
				clock.setSink(() => {
					frames += 1;
					if (frames >= 8) {
						clock.cancel();
						resolve();
						return;
					}
					queueMicrotask(() => {
						const until = performance.now() + 19;
						while (performance.now() < until) {
							// Exceed the 16.67 ms 60 Hz frame period before requesting the next frame.
						}
						clock.requestFrame();
					});
				});
				clock.requestFrame();
			});
		} finally {
			stopped = true;
			clearInterval(timer);
			clock.cancel();
		}
		ok(timers > 0, `expected timers to run during overrunning 60 Hz microtask loop, got ${timers}`);
		ok(immediates > 0, `expected setImmediate to run during overrunning 60 Hz microtask loop, got ${immediates}`);
	});

	it("shows the whole first delta of a paced stream at once", () => {
		const slices: StreamPacerSlice[] = [];
		const ticks: Array<() => void> = [];
		const pacer = createStreamPacer({
			mode: "on",
			frameClock: createFrameClock({
				now: () => 0,
				scheduleNextTick: (callback) => {
					ticks.push(callback);
				},
			}),
			onSlice: (slice) => slices.push(slice),
		});
		pacer.enqueue({ sequence: 1, generation: 1, kind: "text", contentIndex: 0, text: "Hello there" });
		strictEqual(ticks.length, 1);
		ticks[0]?.();
		strictEqual(slices[0]?.text, "Hello there");
		strictEqual(slices[0]?.reason, "first");
		strictEqual(slices[0]?.finalForItem, true);
	});
});

describe("Pi TUI compatibility", () => {
	it("draws a tool's screenshot inline on a graphics terminal, from its image or its file, and adds nothing elsewhere", () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const dir = mkdtempSync(join(tmpdir(), "pancode-card-shot-"));
		const shot = join(dir, "001-look-1280x800.png");
		writeFileSync(shot, Buffer.from(png, "base64"));
		const previous = getCapabilities();
		const text = { type: "text", text: `browser look page p1\nscreenshots:\n  ${shot} (1280x800)` };
		const withImage: ToolExecutionFinished = {
			toolName: "browser",
			toolCallId: "shot-inline",
			args: { op: "look", screenshot: true },
			result: { content: [text, { type: "image", mimeType: "image/png", data: png }], details: { shots: [shot] } },
			isError: false,
		};
		// A text-only route sent the model no image; the card reads the file the result names.
		const pathOnly: ToolExecutionFinished = {
			...withImage,
			toolCallId: "shot-path",
			result: { content: [text], details: { shots: [shot] } },
		};
		const kittyRows = (call: ToolExecutionFinished, opts = {}) =>
			renderToolExecution(call, 100, opts).filter((row) => row.includes("\u001b_G"));
		try {
			setCapabilities({ ...previous, images: "kitty" });
			strictEqual(kittyRows(withImage).length, 1);
			strictEqual(kittyRows(pathOnly).length, 1);
			strictEqual(kittyRows(withImage, { unbounded: true }).length, 0, "an export writes no image escapes");
			// The live panel draws a settled card through the preview: Standard shows the screenshot, Compact keeps one row.
			const preview = (style: "compact" | "standard") =>
				renderToolPreview(pathOnly, 100, transcriptDetail(style)).filter((row) => row.includes("\u001b_G")).length;
			strictEqual(preview("standard"), 1);
			strictEqual(preview("compact"), 0);
			setCapabilities({ ...previous, images: "iterm2" });
			ok(renderToolExecution(pathOnly, 100).some((row) => row.includes("\u001b]1337;File=")));
			setCapabilities({ ...previous, images: null });
			const plain = renderToolExecution(withImage, 100);
			ok(!plain.some((row) => row.includes("\u001b_G") || row.includes("\u001b]1337;")));
			match(stripTerminalSequences(plain.join("\n")), /screenshots:[\s\S]*\[image image\/png · 70B\]/u);
		} finally {
			setCapabilities(previous);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("demotes herdr's Kitty images unless the outer terminal draws them, and shows an undrawable image as one text line", () => {
		const envKeys = [
			"TERM_PROGRAM",
			"TERM_PROGRAM_VERSION",
			"TERMINAL_EMULATOR",
			"HERDR_ENV",
			"PI_IMAGE_PROTOCOL",
			"PI_TUI_ESC_TIMEOUT",
			"PI_PROGRAM_STATUS",
			"PANCODE_PROGRAM_STATUS",
			"PANCODE_RENDER_TRACE",
			"WT_SESSION",
			"WT_PROFILE_ID",
			"SSH_CONNECTION",
			"SSH_TTY",
			"SSH_CLIENT",
			"VSCODE_INJECTION",
			"VSCODE_IPC_HOOK_CLI",
			"ZED_TERM",
			"KITTY_WINDOW_ID",
			"KITTY_INSTALLATION_DIR",
			"KITTY_PID",
			"GHOSTTY_RESOURCES_DIR",
			"WEZTERM_PANE",
			"WEZTERM_EXECUTABLE",
			"WARP_SESSION_ID",
			"WARP_TERMINAL_SESSION_UUID",
			"WSL_DISTRO_NAME",
			"WSL_INTEROP",
			"TMUX",
			"STY",
			"ZELLIJ",
		] as const;
		const previous = getCapabilities();
		// Every case runs against only the variables it names, and restores the host's afterwards.
		const withEnv = <T>(overrides: Partial<Record<(typeof envKeys)[number], string>>, run: () => T): T => {
			const saved = new Map(envKeys.map((key) => [key, process.env[key]] as const));
			try {
				for (const key of envKeys) Reflect.deleteProperty(process.env, key);
				Object.assign(process.env, overrides);
				return run();
			} finally {
				for (const [key, value] of saved) {
					if (value === undefined) Reflect.deleteProperty(process.env, key);
					else process.env[key] = value;
				}
				setCapabilities(previous);
			}
		};
		// pi-tui reports Kitty inside herdr; the shell's terminal decides what survives before the first frame.
		const shellImages = (overrides: Partial<Record<(typeof envKeys)[number], string>>) =>
			withEnv(overrides, () => {
				setCapabilities({ ...previous, images: "kitty" });
				const shell = createProcessInteractiveShell({
					testing: {
						createTui: () =>
							({ addChild() {}, setFocus() {}, start() {}, stop() {}, requestRender() {} }) as unknown as ApplicationInputTui,
					},
				});
				shell.stop();
				return getCapabilities().images;
			});
		const ssh = "1.2.3.4 22 5.6.7.8 54321";
		for (const env of [
			{ TERM_PROGRAM: "herdr" },
			{ TERM_PROGRAM: "herdr", WT_SESSION: "wt-1" },
			{ HERDR_ENV: "1", WT_PROFILE_ID: "prof-1" },
			{ TERM_PROGRAM: "herdr", SSH_CONNECTION: ssh, GHOSTTY_RESOURCES_DIR: "/usr/share/ghostty" },
			{ TERM_PROGRAM: "herdr", VSCODE_INJECTION: "1", KITTY_WINDOW_ID: "1" },
		]) {
			strictEqual(shellImages(env), null, `herdr leaves blank image rows under ${JSON.stringify(env)}`);
		}
		for (const env of [
			{ TERM_PROGRAM: "herdr", GHOSTTY_RESOURCES_DIR: "/usr/share/ghostty" },
			{ TERM_PROGRAM: "herdr", KITTY_WINDOW_ID: "1" },
			{ TERM_PROGRAM: "herdr", WEZTERM_PANE: "0" },
			{ TERM_PROGRAM: "herdr", WARP_SESSION_ID: "warp-1" },
			{ TERM_PROGRAM: "herdr", WT_SESSION: "wt-1", PI_IMAGE_PROTOCOL: "kitty" },
		]) {
			strictEqual(shellImages(env), "kitty", `a Kitty-capable outer terminal keeps images under ${JSON.stringify(env)}`);
		}

		const u32be = (n: number) => {
			const bytes = Buffer.alloc(4);
			bytes.writeUInt32BE(n);
			return bytes;
		};
		const u32le = (n: number) => {
			const bytes = Buffer.alloc(4);
			bytes.writeUInt32LE(n);
			return bytes;
		};
		const u16le = (n: number) => {
			const bytes = Buffer.alloc(2);
			bytes.writeUInt16LE(n);
			return bytes;
		};
		const u24le = (n: number) => Buffer.from([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff]);
		const pngData = Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			u32be(13),
			Buffer.from("IHDR", "ascii"),
			u32be(640),
			u32be(480),
			Buffer.from([8, 2, 0, 0, 0]),
		]).toString("base64");
		const jpegData = Buffer.from([
			0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0xc8, 0x01, 0x40, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
		]).toString("base64");
		const gifData = Buffer.concat([Buffer.from("GIF89a", "ascii"), u16le(160), u16le(90)]).toString("base64");
		const webpData = Buffer.concat([
			Buffer.from("RIFF", "ascii"),
			u32le(22),
			Buffer.from("WEBP", "ascii"),
			Buffer.from("VP8X", "ascii"),
			u32le(10),
			Buffer.alloc(4),
			u24le(799),
			u24le(599),
		]).toString("base64");
		const readCall = (
			id: string,
			mimeType: string,
			data: string,
			path: string | undefined,
			details: Record<string, unknown> = {},
		): ToolExecutionFinished => ({
			toolName: "read",
			toolCallId: id,
			args: path === undefined ? {} : { path },
			result: {
				content: [
					{ type: "text", text: `Read image file [${mimeType}]` },
					{ type: "image", mimeType, data },
				],
				details,
			},
			isError: false,
		});
		const pngCall = readCall("img-png", "image/png", pngData, "docs/diagram.png", { file: { bytes: 2048 } });
		const jpegCall = readCall("img-jpeg", "image/jpeg", jpegData, "photo.jpg");
		const graphics = (rows: readonly string[]) =>
			rows.filter((row) => row.includes("\u001b_G") || row.includes("\u001b]1337;")).length;
		// A fallback line names the image, or at a narrow width in VS Code is the whole setting hint alone.
		const fallbackLines = (rows: readonly string[]) =>
			rows.filter((row) => {
				const text = stripTerminalSequences(row);
				return text.includes("[image] ") || text.includes(VSCODE_IMAGES_OFF_HINT);
			});
		// The image draws as no escapes and no reserved rows: exactly one fallback line that fits the card.
		const onlyFallback = (rows: readonly string[], width: number): string => {
			strictEqual(graphics(rows), 0, "no graphics escapes where the terminal cannot draw them");
			const lines = fallbackLines(rows);
			strictEqual(lines.length, 1, `one fallback line, got ${JSON.stringify(rows.map(stripTerminalSequences))}`);
			const line = lines[0] ?? "";
			ok(visibleWidth(line) <= width, "the fallback line fits the card");
			return stripTerminalSequences(line);
		};
		const includesAll = (line: string, parts: readonly string[]) => {
			for (const part of parts) ok(line.includes(part), `${JSON.stringify(line)} names ${part}`);
		};
		const underImages = <T>(
			images: "kitty" | null,
			overrides: Partial<Record<(typeof envKeys)[number], string>>,
			run: () => T,
		): T =>
			withEnv(overrides, () => {
				setCapabilities({ ...previous, images });
				return run();
			});

		includesAll(
			underImages(null, { WSL_DISTRO_NAME: "Ubuntu" }, () => onlyFallback(renderToolExecution(pngCall, 120), 120)),
			["docs/diagram.png", "640x480", "2.0KB", "no inline images; open with wslview or explorer.exe"],
		);
		includesAll(
			underImages(null, { SSH_CONNECTION: ssh }, () => onlyFallback(renderToolExecution(pngCall, 120), 120)),
			["docs/diagram.png", "no inline images over SSH; open locally"],
		);
		for (const { call, parts } of [
			{ call: jpegCall, parts: ["photo.jpg", "320x200", "17B"] },
			{ call: readCall("img-gif", "image/gif", gifData, "anim.gif"), parts: ["anim.gif", "160x90", "10B"] },
			{ call: readCall("img-webp", "image/webp", webpData, "hero.webp"), parts: ["hero.webp", "800x600", "30B"] },
		]) {
			const line = underImages(null, {}, () => onlyFallback(renderToolExecution(call, 120), 120));
			includesAll(line, parts);
			match(line, /no inline images; open with (?:xdg-open|macOS open|start)/u);
		}
		const pathless = readCall("img-pathless", "image/png", pngData, undefined, { file: { bytes: 2048 } });
		includesAll(
			underImages(null, {}, () => onlyFallback(renderToolExecution(pathless, 120), 120)),
			["image/png", "640x480", "no inline images in this terminal"],
		);
		includesAll(
			underImages(null, { TERM_PROGRAM: "vscode" }, () => onlyFallback(renderToolExecution(pngCall, 140), 140)),
			["/views (o)", VSCODE_IMAGES_OFF_HINT],
		);
		includesAll(
			underImages(null, { TERM_PROGRAM: "vscode" }, () => onlyFallback(renderToolExecution(pngCall, 80), 80)),
			[VSCODE_IMAGES_OFF_HINT],
		);
		underImages(null, {}, () => {
			strictEqual(fallbackLines(renderToolPreview(pngCall, 120, transcriptDetail("standard"))).length, 1);
			strictEqual(fallbackLines(renderToolPreview(pngCall, 120, transcriptDetail("compact"))).length, 0);
			strictEqual(fallbackLines(renderToolExecution(pngCall, 120, { unbounded: true })).length, 0, "an export adds none");
		});
		// Kitty cannot encode a JPEG: the card says so on one line instead of reserving blank rows.
		includesAll(
			underImages("kitty", {}, () => onlyFallback(renderToolExecution(jpegCall, 120), 120)),
			["photo.jpg", "320x200", "17B", "format not drawn inline"],
		);
	});
	const contextTui = () => ({ showOverlay: () => ({ hide() {} }), requestRender() {} }) as unknown as TUI;
	const contextRows = (tui: TUI, width: number) => dockTop(tui)?.frame.renderDockBody(width, 60) ?? [];
	const fixtureBudget = {
		contextWindow: 32768,
		systemPromptTokens: 1200,
		toolSchemaTokens: 800,
		messageTokens: 1000,
		compactionThreshold: 0.9,
	};
	const contextLedger = (
		budget: Omit<Parameters<typeof buildContextLedger>[0], "provider" | "model" | "compactionAuto">,
	) => buildContextLedger({ provider: "fixture", model: "fixture", compactionAuto: true, ...budget });

	it("keeps context legend percentages on their row through frame resizing and refresh", () => {
		let onEvent!: (event: { type: string }) => void;
		let messageTokens = 1000;
		const ledger = () =>
			contextLedger({
				...fixtureBudget,
				messageTokens,
			});
		const tui = contextTui();
		const handle = openContextOverlay(tui, ledger, {
			chat: {
				isStreaming: () => false,
				onEvent: (handler) => {
					onEvent = handler;
					return () => {};
				},
			},
		});
		try {
			for (const width of [86, 86, 60, 40, 86]) {
				// The overlay paints in the composer's dock. A body row budget tall enough for every row keeps the
				// dock's windowing from hiding a group at a narrow width.
				const rows = contextRows(tui, width);
				ok(rows.length > 0, "the ledger renders in the dock");
				ok(rows.every((row) => visibleWidth(row) <= width));
				const plain = rows.map(stripTerminalSequences);
				for (const group of ledger().meter) {
					const row = plain.find((line) => line.includes(group.label.slice(0, 6)));
					ok(row?.includes(formatContextPercent(group.percent)), `${width}: ${group.label}\n${plain.join("\n")}`);
				}
				messageTokens += 1000;
				onEvent({ type: "message_end" });
			}
		} finally {
			handle.hide();
		}
	});

	it("names the cleanup ceiling only when it fires before the window does", () => {
		const footer = (compactionCeilingTokens: number): string => {
			const ledger = () =>
				contextLedger({
					contextWindow: 200_000,
					messageTokens: 1000,
					compactionThreshold: 0.8,
					compactionCeilingTokens,
				});
			const tui = contextTui();
			const handle = openContextOverlay(tui, ledger);
			try {
				return contextRows(tui, 120).map(stripTerminalSequences).join("\n");
			} finally {
				handle.hide();
			}
		};
		doesNotMatch(footer(400_000), /ceiling/u);
		match(footer(100_000), /autocompact at 80% \(auto\) · cleanup ceiling 100k tokens/u);
	});

	it("paints the autocompact facts' figures as values and fits the next request at 48 columns (W2-6)", () => {
		const ledger = () =>
			contextLedger({
				contextWindow: 272_000,
				messageTokens: 1000,
				toolCount: 12,
				compactionThreshold: 0.8,
				compactionCeilingTokens: 267_000,
			});
		const inspectLiveBudget = () =>
			({
				status: "available",
				capability: "native",
				view: {
					phase: "idle",
					inputTokens: 11_532,
					outputReserveTokens: 32_768,
					headroomTokens: 227_700,
					pendingHandoff: null,
					lastOutcome: null,
				},
			}) as never;
		const tui = contextTui();
		const handle = openContextOverlay(tui, ledger, {
			chat: { isStreaming: () => false, onEvent: () => () => {}, inspectLiveBudget },
		});
		const theme = pancodeTheme();
		// The counter role is a value role: without color it paints no SGR 2, while the label role still dims.
		const noColor = createPancodeTheme({ color: false });
		ok(!noColor.fg("counter", "80%").includes("\u001b[2m"));
		ok(noColor.fg("annotation", "autocompact at").includes("\u001b[2m"));
		try {
			for (const [tier, ceiling] of [
				["standard", "267k"],
				["detailed", "267,000"],
			] as const) {
				setPresentationTier(tier);
				const raw = contextRows(tui, 116).join("\n");
				for (const figure of ["80%", ceiling, "12"])
					ok(raw.includes(theme.fg("counter", figure)), `${tier}: ${figure} paints as a value\n${JSON.stringify(raw)}`);
				doesNotMatch(raw, /autocompact at 80%/u, `${tier}: the threshold is not painted inside its label`);
				// 48 columns: the dock body is 44 wide. Every fact stays whole and no row ends on `·` or `…`.
				const narrow = contextRows(tui, 44).map((row) => stripTerminalSequences(row).trimEnd());
				ok(
					narrow.every((row) => visibleWidth(row) <= 44 && !/[·…]$/u.test(row)),
					`${tier}\n${narrow.join("\n")}`,
				);
				const [input, reserve, headroom] =
					tier === "standard" ? ["11.5k", "32.8k", "228k"] : ["11,532", "32,768", "227,700"];
				ok(narrow.includes(`input ${input} · output reserve ${reserve}`), `${tier}\n${narrow.join("\n")}`);
				ok(narrow.includes(`window left ${headroom}`), `${tier}\n${narrow.join("\n")}`);
			}
		} finally {
			handle.hide();
			setPresentationTier("standard");
		}
	});

	it("words a partial cache reuse with the re-prefilled count the call's journal records", () => {
		const ledger = () => contextLedger(fixtureBudget);
		const view = telemetryViewOf(
			"partial-cache",
			telemetryCall("partial-cache", {
				usage: { input: 3000, cacheRead: 9000 },
				cache: { verdict: "partial", rePrefilledTokens: { kind: "measured", value: 3000, source: "local-count" } },
			}),
		);
		const tui = contextTui();
		// Prompt cache rows are provenance: `/context` shows them at detailed only.
		setPresentationTier("detailed");
		const handle = openContextOverlay(tui, ledger, { telemetry: { live: () => view, subscribe: () => () => {} } });
		try {
			const plain = contextRows(tui, 120).map(stripTerminalSequences).join("\n");
			match(plain, /backend partly reused · re-prefilled up to 3,000 · cache read 9,000/u);
			doesNotMatch(plain, /backend reused/u);
		} finally {
			handle.hide();
			setPresentationTier("standard");
		}
	});

	it("words a server's own cache read when its usage omits one, and labels the server's prefill timing (#434)", () => {
		const ledger = () =>
			contextLedger({
				...fixtureBudget,
				promptCache: {
					shellReused: true,
					cacheReadTokens: null,
					cacheWriteTokens: null,
					uncachedInputTokens: 10_000,
					backend: {
						promptTokens: 10_000,
						cachedTokens: 6_000,
						predictedTokens: 10,
						promptMs: 120,
						predictedMs: 50,
						source: "llamacpp-timings",
					},
					uncachedPrefillTokens: 4_000,
					backendVerdict: "partial",
				},
			});
		const view = telemetryViewOf(
			"server-cache",
			telemetryCall("server-cache", {
				usage: { input: 10_000, cacheRead: null },
				cache: {
					verdict: "partial",
					rePrefilledTokens: { kind: "measured", value: 3_000, source: "local-count" },
					uncachedPrefillTokens: { kind: "measured", value: 4_000, source: "provider" },
				},
			}),
		);
		const tui = contextTui();
		// Prompt cache rows are provenance: `/context` shows them at detailed only.
		setPresentationTier("detailed");
		const handle = openContextOverlay(tui, ledger, { telemetry: { live: () => view, subscribe: () => () => {} } });
		try {
			const plain = contextRows(tui, 140).map(stripTerminalSequences).join("\n");
			match(plain, /backend partly reused · re-prefilled up to 3,000 · server cache read 6,000 · uncached prefill 4,000/u);
			match(plain, /server prefill: 4,000 evaluated · 6,000 cached · 120 ms/u);
			doesNotMatch(plain, /does not report cache reads/u);
		} finally {
			handle.hide();
			setPresentationTier("standard");
		}
	});

	it("lists System One's engine breakers on the Health tab beside the route breakers", () => {
		const data = healthData(undefined, {
			getSystemOneBreakers: () => [{ engine: "local-small", state: "open", failures: 3, remainingMs: 120_000 }],
		});
		const plain = healthLines(data, 120, "standard").map(stripTerminalSequences).join("\n");
		match(plain, /System One engines/u);
		match(plain, /local-small paused 120s after 3 consecutive timeouts/u);
	});

	it("keeps framed bounds live through visibility, resize, and removal", () => {
		const terminal = new RenderingTerminal();
		const tui = new TuiAltScreen(terminal);
		let visible = true;
		const handle = showPancodeOverlayFrame(tui, new Text("body", 0, 0), {
			title: "Frame",
			markerId: "test",
			visible: () => visible,
		});
		strictEqual(handle.getBounds(), undefined);
		tui.start();
		try {
			tui.renderNow(true);
			const bounds = handle.getBounds();
			ok(bounds);
			strictEqual(bounds.width, 80, "frame owns the full row around the box");
			handle.setHidden(true);
			strictEqual(handle.getBounds(), undefined);
			handle.setHidden(false);
			terminal.columns = 60;
			tui.renderNow(true);
			strictEqual(handle.getBounds()?.width, 60);
			visible = false;
			strictEqual(handle.getBounds(), undefined);
			visible = true;
			tui.renderNow(true);
			ok(handle.getBounds());
			handle.hide();
			strictEqual(handle.getBounds(), undefined);
		} finally {
			tui.stop();
		}
	});

	it("keeps the interview docked across background updates and restores mouse tracking on close", async () => {
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(terminal, silentObserver);
		tui.start();
		const session = openAskUserOverlay(tui, { onCancel() {} });
		ok(terminal.writes.at(-1)?.includes("?1006l"), "native text selection is enabled");
		try {
			tui.renderNow(true);
			const entry = dockTop(tui);
			ok(entry, "the interview mounts in the composer's dock");
			const initial = session.getBounds();
			ok(initial);
			const answer = session.ask([{ question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }]);
			strictEqual(dockTop(tui), entry, "one frame serves every round; nothing is remounted");
			deepStrictEqual(session.getBounds(), initial);
			tui.renderNow(true);
			const compact = session.getBounds();
			ok(compact);
			strictEqual(compact.width, terminal.columns);
			strictEqual(compact.height, 0, "the engine overlay paints nothing, so the transcript keeps its rows");
			const body = entry.frame.renderDockBody(terminal.columns - 4, 16);
			ok(body.some((row) => stripTerminalSequences(row).includes("Continue?")));
			tui.addChild(new Text("background agent update", 0, 0));
			tui.renderNow();
			deepStrictEqual(session.getBounds(), compact, "background work cannot move the interview");
			strictEqual(dockTop(tui), entry);
			terminal.columns = 120;
			tui.renderNow(true);
			strictEqual(session.getBounds()?.width, 120);
			terminal.columns = compact.width;
			tui.renderNow(true);
			session.setHidden(true);
			ok(terminal.writes.at(-1)?.includes("?1006h"));
			strictEqual(session.getBounds(), undefined);
			strictEqual(dockTop(tui), null, "a hidden interview leaves the dock");
			session.setHidden(false);
			tui.renderNow(true);
			deepStrictEqual(session.getBounds(), compact);
			strictEqual(dockTop(tui), entry);
			session.close();
			ok(terminal.writes.at(-1)?.includes("?1006h"), "mouse tracking restored");
			strictEqual(session.getBounds(), undefined);
			strictEqual(dockTop(tui), null);
			await answer;
		} finally {
			session.close();
			tui.stop();
		}
	});

	it("keeps the transcript's last column for a scrollbar that can appear, so the bar never covers content", () => {
		for (const [scrollbar, reserved] of [
			["auto", true],
			["always", true],
			["hidden", false],
		] as const) {
			const widths: number[] = [];
			// Every row fills the width it is given and ends in a marker cell.
			const chat = {
				render: (width: number) => {
					widths.push(width);
					return Array.from({ length: 60 }, () => `${"x".repeat(Math.max(0, width - 1))}Z`);
				},
				invalidate() {},
			};
			const terminal = new RenderingTerminal();
			const tui = new TuiAltScreen(terminal);
			const root = buildLayout(layoutParts(chat, ""), { mode: "fullscreen", fullscreenScrollbar: scrollbar });
			tui.setLayoutRoot(root);
			tui.start();
			try {
				tui.renderNow(true);
				// Scrolling shows an auto bar; the marker cell must survive it.
				terminal.input("\x1b[<64;2;2M");
				tui.renderNow(true);
				strictEqual(widths.at(-1), reserved ? 79 : 80, scrollbar);
				const screen = stripTerminalSequences(terminal.writes.join(""));
				ok(screen.includes(`${"x".repeat(reserved ? 78 : 79)}Z`), `${scrollbar}: a content row lost its last cell`);
			} finally {
				tui.stop();
			}
		}
	});

	it("steps the wheel past an overlay as far as the viewport's own wheel step", () => {
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(terminal, silentObserver, undefined, undefined, { wheelScrollLines: 3 });
		const text = Array.from({ length: 200 }, (_, row) => `row ${row}`).join("\n");
		tui.setLayoutRoot(new ScrollView(new Text(text, 0, 0), { primary: true, follow: "end" }));
		tui.start();
		const moved = (report: string) => {
			const before = tui.viewportTop;
			terminal.input(report);
			tui.renderNow(true);
			return before - tui.viewportTop;
		};
		try {
			tui.renderNow(true);
			strictEqual(moved("\x1b[<64;2;2M"), 3, "the viewport's own step");
			tui.showOverlay(new Text("overlay", 0, 0));
			tui.renderNow(true);
			strictEqual(moved("\x1b[<64;2;2M"), 3, "the same step past an overlay");
			strictEqual(moved("\x1b[<72;2;2M"), 15, "Alt moves five steps");
			tui.setWheelScrollLines(2);
			strictEqual(moved("\x1b[<64;2;2M"), 2, "a changed step reaches the overlay path");
		} finally {
			tui.stop();
		}
	});

	it("labels a scrolled-up fullscreen transcript with a themed latest marker that returns to the live edge", () => {
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(
			terminal,
			silentObserver,
			undefined,
			undefined,
			fullscreenTuiOptions(terminal),
		);
		let transcript: { isFollowingEnd: boolean } | undefined;
		const chat = new Text(Array.from({ length: 80 }, (_, row) => `row ${row}`).join("\n"), 0, 0);
		const parts = layoutParts(chat, "");
		tui.setLayoutRoot(
			buildLayout(parts, {
				mode: "fullscreen",
				onTranscript: (view) => {
					transcript = view;
				},
			}),
		);
		tui.start();
		const frame = () => {
			terminal.writes = [];
			tui.renderNow(true);
			return terminal.writes.join("");
		};
		const label = `${GLYPH.down} latest`;
		try {
			ok(!stripTerminalSequences(frame()).includes(label), "no marker while the view follows the end");
			terminal.input("\x1b[<64;2;2M");
			const painted = frame();
			ok(painted.includes(pancodeTheme().paint(` ${label} `, { fg: "guidance", bg: "raisedSurface" })), "themed marker");
			// A full frame paints every row after a cursor move to its first column.
			const rows = painted
				// biome-ignore lint/suspicious/noControlCharactersInRegex: the cursor move is the row separator
				.split(/\x1b\[\d+;1H/u)
				.slice(1)
				.map(stripTerminalSequences);
			const row = rows.findIndex((line) => line.includes(label));
			ok(row > 0, "the marker sits on a transcript row");
			ok(!rows[row + 1]?.includes("row "), "on the transcript's last row");
			strictEqual(transcript?.isFollowingEnd, false);
			const column = (rows[row] ?? "").indexOf(label);
			terminal.input(`\x1b[<0;${column + 2};${row + 1}M`);
			terminal.input(`\x1b[<0;${column + 2};${row + 1}m`);
			strictEqual(transcript?.isFollowingEnd, true, "a click on the marker returns to the live edge");
			ok(!stripTerminalSequences(frame()).includes(label));
		} finally {
			tui.stop();
		}
	});

	it("returns to the live edge from the latest marker while a modal overlay owns the pointer", () => {
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(
			terminal,
			silentObserver,
			undefined,
			undefined,
			fullscreenTuiOptions(terminal),
		);
		let transcript: { isFollowingEnd: boolean } | undefined;
		const parts = layoutParts(new Text(Array.from({ length: 80 }, (_, row) => `row ${row}`).join("\n"), 0, 0), "");
		tui.setLayoutRoot(
			buildLayout(parts, {
				mode: "fullscreen",
				onTranscript: (view) => {
					transcript = view;
				},
			}),
		);
		tui.start();
		const label = `${GLYPH.down} latest`;
		const marker = () => {
			terminal.writes = [];
			tui.renderNow(true);
			const rows = terminal.writes
				.join("")
				// biome-ignore lint/suspicious/noControlCharactersInRegex: the cursor move is the row separator
				.split(/\x1b\[\d+;1H/u)
				.slice(1)
				.map(stripTerminalSequences);
			const row = rows.findIndex((line) => line.includes(label));
			return row < 0 ? undefined : { row, column: (rows[row] ?? "").indexOf(label) };
		};
		const click = (at: { row: number; column: number }) => {
			// The application controller hands every pointer report here while an overlay owns input.
			tui.selectPastOverlay(`\x1b[<0;${at.column + 2};${at.row + 1}M`);
			tui.selectPastOverlay(`\x1b[<0;${at.column + 2};${at.row + 1}m`);
		};
		try {
			strictEqual(marker(), undefined, "no marker while the view follows the end");
			tui.scrollBy(-20);
			const card = tui.showOverlay(new Text("card", 0, 0), { anchor: "top-center" });
			const shown = marker();
			ok(shown, "the marker shows beside the card");
			click(shown);
			strictEqual(transcript?.isFollowingEnd, true, "a click on the marker returns to the live edge");
			strictEqual(marker(), undefined);
			tui.scrollBy(-20);
			const under = marker();
			ok(under, "the marker shows again once scrolled up");
			card.hide();
			tui.showOverlay(new Text("cover", 0, 0), { row: under.row, col: under.column, width: label.length + 2 });
			marker();
			click(under);
			strictEqual(transcript?.isFollowingEnd, false, "a card painted over the marker takes the click");
		} finally {
			tui.stop();
		}
	});

	it("paints fullscreen search matches with theme roles and names the leader action in PanCode's words", () => {
		strictEqual(createKeybindingManagerForTesting().getLabel("tui.altScreen.search"), "Search transcript");
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(
			terminal,
			silentObserver,
			undefined,
			undefined,
			fullscreenTuiOptions(terminal),
		);
		const text = Array.from({ length: 40 }, (_, row) => `row ${row} needle`).join("\n");
		tui.setLayoutRoot(new ScrollView(new Text(text, 0, 0), { primary: true, follow: "end" }));
		tui.start();
		const opening = (style: Parameters<ReturnType<typeof pancodeTheme>["paint"]>[1]) => {
			const painted = pancodeTheme().paint("needle", style);
			return painted.slice(0, painted.indexOf("needle"));
		};
		try {
			tui.renderNow(true);
			terminal.input("\x1b[102;6u"); // pi's default search key, Ctrl+Shift+F
			terminal.input("needle");
			terminal.writes = [];
			tui.renderNow(true);
			const frame = terminal.writes.join("");
			const current = opening({ fg: "onSelection", bg: "selectionBadge", bold: true });
			const other = opening({ bg: "selectionBackground", underline: true });
			ok(current.length > 0 && other.length > 0, "the test theme paints colour");
			strictEqual(frame.split(`${current}needle`).length - 1, 1, "one current match in the badge pair");
			ok(frame.includes(`${other}needle`), "other matches on the selection background");
			// On an unknown background the badge pair is itself bold inverse; its own close tells it from pi's default.
			const { close } = pancodeTheme().sgr({ fg: "onSelection", bg: "selectionBadge", bold: true });
			ok(frame.includes(`${current}needle\x1b[${close}m`), "the current match closes the theme's own pair");
			ok(!frame.includes("\x1b[1;7mneedle\x1b[22;27m"), "not pi's default current-match style");
		} finally {
			tui.stop();
		}
	});

	it("keeps button-motion mouse tracking inside Herdr and any-motion outside a multiplexer", () => {
		const keys = ["HERDR_ENV", "TMUX", "ZELLIJ", "STY", "TERM"] as const;
		const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
		// The tracking a terminal ends up in, read the way xterm reads it: setting 1000, 1002 or 1003 picks that mode,
		// and resetting any of them turns mouse reporting off.
		const tracking = (writes: string[]) => {
			let mode = "none";
			for (const match of writes
				.join("")
				.matchAll(new RegExp(`${String.fromCharCode(27)}\\[\\?(1000|1002|1003)([hl])`, "g")))
				mode = match[2] === "l" ? "none" : match[1] === "1000" ? "click" : match[1] === "1002" ? "drag" : "any";
			return mode;
		};
		const anyMotion = (writes: string[]) => tracking(writes) === "any";
		const run = (herdr: boolean) => {
			for (const key of keys) delete process.env[key];
			process.env.TERM = "xterm-256color";
			if (herdr) process.env.HERDR_ENV = "1";
			const terminal = new RenderingTerminal();
			const tui = new InstrumentedTuiAltScreen(
				terminal,
				silentObserver,
				undefined,
				undefined,
				fullscreenTuiOptions(terminal),
			);
			tui.start();
			try {
				const started = anyMotion(terminal.writes);
				ok(tracking(terminal.writes) !== "none", "the started TUI still receives clicks, drags and selections");
				ok(terminal.writes.join("").includes("\x1b[?1002h"), "button motion keeps drags and selections");
				const release = tui.useTerminalSelection();
				terminal.writes = [];
				release();
				ok(terminal.writes.join("").includes("\x1b[?1002h"), "a released lease restores tracking");
				return { started, restored: anyMotion(terminal.writes) };
			} finally {
				tui.stop();
			}
		};
		try {
			deepStrictEqual(run(true), { started: false, restored: false }, "Herdr is a multiplexer");
			deepStrictEqual(run(false), { started: true, restored: true }, "hover still reaches the auto scrollbar");
		} finally {
			for (const key of keys) {
				const value = saved[key];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("renews a copy flash that is repeated while it still shows", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(terminal, silentObserver);
		tui.setLayoutRoot(new ScrollView(new Text("transcript", 0, 0), { primary: true, follow: "end" }));
		tui.start();
		const rows = () => {
			terminal.writes = [];
			tui.renderNow(true);
			return stripTerminalSequences(terminal.writes.join("")).split("Copied!").length - 1;
		};
		try {
			tui.flash("Copied!");
			t.mock.timers.tick(900);
			tui.flash("Copied!");
			strictEqual(rows(), 1, "a repeat keeps one row");
			t.mock.timers.tick(900);
			strictEqual(rows(), 1, "the repeat shows for its whole duration");
			t.mock.timers.tick(200);
			strictEqual(rows(), 0, "and then leaves");
		} finally {
			tui.stop();
		}
	});

	it("keeps a URL's scheme when a double-click selects it", async () => {
		const copies: string[] = [];
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(terminal, silentObserver, undefined, undefined, {
			copySelection: async (text) => {
				copies.push(text);
				return true;
			},
		});
		tui.setLayoutRoot(new ScrollView(new Text("see https://example.com/path now", 0, 0), { primary: true }));
		tui.start();
		try {
			tui.renderNow(true);
			const screen = tui.getScreenLines().map(stripTerminalSequences);
			const row = screen.findIndex((line) => line.includes("example")) + 1;
			const column = (screen[row - 1] ?? "").indexOf("example") + 1;
			for (let click = 0; click < 2; click++) {
				terminal.input(`\x1b[<0;${column};${row}M`);
				terminal.input(`\x1b[<0;${column};${row}m`);
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
			strictEqual(copies.at(-1), "https://example.com/path");
		} finally {
			tui.stop();
		}
	});

	it("stops a fullscreen selection highlight before the scrollbar column", () => {
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(terminal, silentObserver);
		const text = Array.from({ length: 60 }, (_, row) => `row ${row} ${"x".repeat(60)}`).join("\n");
		tui.setLayoutRoot(new ScrollView(new Text(text, 0, 0), { primary: true, follow: "end", scrollbar: "always" }));
		tui.start();
		try {
			tui.renderNow(true);
			terminal.input("\x1b[<0;1;3M");
			terminal.input(`\x1b[<32;${terminal.columns};8M`);
			tui.renderNow();
			for (const row of tui.getScreenLines().slice(3, 7)) {
				const bar = Math.max(row.lastIndexOf("│"), row.lastIndexOf("┃"), row.lastIndexOf("█"));
				ok(row.includes("\x1b[7m"), "the row is selected");
				ok(bar > row.lastIndexOf("\x1b[27m"), `the bar is outside the highlight: ${JSON.stringify(row)}`);
			}
		} finally {
			tui.stop();
		}
	});

	it("lets a drag end on the last transcript row without scrolling, and scrolls once it leaves", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(terminal, silentObserver);
		const chat = new Text(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"), 0, 0);
		const chrome = {
			banner: new Text("banner", 0, 0),
			editor: new Text("editor", 0, 0),
			footer: new Text("footer", 0, 0),
		};
		const root = buildLayout({ ...chrome, chat }, { mode: "fullscreen" });
		const scroll = mountTranscript(tui, root);
		tui.start();
		try {
			tui.renderNow(true);
			scroll.scrollTo(scroll.scrollTop - 30, { disableFollow: true });
			tui.renderNow();
			const screen = tui.getScreenLines().map(stripTerminalSequences);
			let last = screen.length;
			while (last > 0 && !/line \d/u.test(screen[last - 1] ?? "")) last--;
			ok(last < terminal.rows, "the composer sits below the transcript");
			const top = scroll.scrollTop;
			terminal.input(`\x1b[<0;1;${last - 3}M`);
			terminal.input(`\x1b[<32;4;${last}M`);
			t.mock.timers.tick(500);
			strictEqual(scroll.scrollTop, top, "held on the last transcript row");
			terminal.input(`\x1b[<32;4;${last + 1}M`);
			t.mock.timers.tick(500);
			ok(scroll.scrollTop > top, "past the edge it scrolls");
		} finally {
			tui.stop();
		}
	});

	it("keeps one neutral copy flash over SSH however many selections land", async () => {
		const saved = { SSH_CONNECTION: process.env.SSH_CONNECTION, DISPLAY: process.env.DISPLAY };
		process.env.SSH_CONNECTION = "client 0 server 0";
		delete process.env.DISPLAY;
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(
			terminal,
			silentObserver,
			undefined,
			undefined,
			fullscreenTuiOptions(terminal),
		);
		const text = Array.from({ length: 40 }, (_, row) => `row ${row} alpha beta`).join("\n");
		tui.setLayoutRoot(new ScrollView(new Text(text, 0, 0), { primary: true, follow: "end" }));
		tui.start();
		const osc52 = () => terminal.writes.filter((write) => write.includes("\x1b]52;c;")).length;
		try {
			tui.renderNow(true);
			for (const row of [3, 5, 7]) {
				const sent = osc52();
				terminal.input(`\x1b[<0;1;${row}M`);
				terminal.input(`\x1b[<32;12;${row}M`);
				terminal.input(`\x1b[<0;12;${row}m`);
				for (let wait = 0; wait < 200 && osc52() === sent; wait++) await new Promise((resolve) => setTimeout(resolve, 10));
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			strictEqual(osc52(), 3, "every selection still goes out as OSC 52");
			terminal.writes = [];
			tui.renderNow(true);
			const screen = stripTerminalSequences(terminal.writes.join(""));
			strictEqual(screen.split("Sent to terminal clipboard (OSC 52)").length - 1, 1, "one flash row, not one per copy");
			ok(!screen.includes("Copy unconfirmed"), "over SSH the terminal is the expected path, not a failure");
			ok(!screen.includes("Copied!"), "#437: OSC 52 is never reported as a confirmed copy");
		} finally {
			tui.stop();
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	/** Exercise a real selection through the fullscreen renderer, not the copy formatter alone. */
	async function copyTranscript(
		text: string,
		{
			columns = 72,
			prompt,
			beforeAnswer,
			search,
		}: { columns?: number; prompt?: string; beforeAnswer?: (panel: ChatPanel) => void; search?: string },
		check: (
			rows: string[],
			drag: (first: number, last: number) => Promise<string | undefined>,
			terminal: RenderingTerminal,
		) => Promise<void>,
	) {
		const terminal = new RenderingTerminal(columns, 30);
		const copies: string[] = [];
		const tui = new InstrumentedTuiAltScreen(terminal, silentObserver, undefined, undefined, {
			copySelection: async (value) => {
				copies.push(value);
				return true;
			},
		});
		const panel = createChatPanel({ now: () => 1_000, getTerminalRows: () => terminal.rows, copyMarks: true });
		if (prompt !== undefined) panel.appendUser(prompt);
		panel.applyEvent({ type: "agent_start" } as never);
		beforeAnswer?.(panel);
		const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
		panel.applyEvent({ type: "message_end", message } as never);
		panel.applyEvent({ type: "agent_end", messages: [message] } as never);
		tui.setLayoutRoot(buildLayout(layoutParts(panel, "", "draft", "ready"), { mode: "fullscreen" }));
		tui.start();
		try {
			if (search) {
				tui.toggleSearch();
				for (const key of search) terminal.input(key);
			}
			tui.renderNow(true);
			await check(
				tui.getScreenLines().map(stripTerminalSequences),
				async (first, last) => {
					ok(first > 0 && last >= first, `selection from row ${first} to ${last}`);
					terminal.input(`\x1b[<0;1;${first}M`);
					terminal.input(`\x1b[<32;${columns};${last}M`);
					terminal.input(`\x1b[<0;${columns};${last}m`);
					await new Promise((resolve) => setTimeout(resolve, 10));
					return copies.at(-1);
				},
				terminal,
			);
		} finally {
			tui.stop();
		}
	}

	it("copies a wrapped fullscreen paragraph as one line without the turn glyph or the gutter (#453)", async () => {
		const paragraph =
			"Each graph shows two GPU memory pools of fixed size: the KV pool (attention key/value cache) and the recurrent pool (Mamba/SSM state). On every logged row, each pool's capacity is split into three bands.";
		const code = "const result = await runTool(input);\nreturn result;";
		await copyTranscript(
			`${paragraph}\n\n\`\`\`ts\n${code}\n\`\`\``,
			{ prompt: "Explain the graphs" },
			async (screen, drag, terminal) => {
				const first = screen.findIndex((row) => row.includes("Each graph")) + 1;
				const last = screen.findIndex((row) => row.includes("return result")) + 1;
				ok(screen.findIndex((row) => row.includes("three bands")) > first, "the paragraph wraps");
				strictEqual(await drag(first, last), `${paragraph}\n\n${GLYPH.innerDivider}${GLYPH.innerDivider} ts\n${code}`);
				ok(!terminal.writes.join("").includes("\x1b_pancode"), "copy marks never reach the terminal");
			},
		);
	});

	it("copies a fullscreen prompt, action row and wrapped code line as their source text", async () => {
		const prompt =
			"Read the notes file and then summarise every section of it in two short sentences for the release log";
		const code = `const target = "${"x".repeat(90)}";`;
		const beforeAnswer = (panel: ChatPanel) =>
			act(panel, "t1", "read", { path: "notes.txt" }, { content: [{ type: "text", text: "one" }] });
		await copyTranscript(`\`\`\`ts\n${code}\n\`\`\``, { prompt, beforeAnswer }, async (screen, drag) => {
			const first = screen.findIndex((row) => row.includes("Read the notes")) + 1;
			const last = screen.findIndex((row) => row.includes('";')) + 1;
			strictEqual(screen.filter((row) => row.includes("↪")).length, 2, "code wraps at a space and inside a token");
			const lines = (await drag(first, last))?.split("\n") ?? [];
			strictEqual(lines[0], prompt);
			ok(
				lines.some((line) => line.startsWith("read notes.txt")),
				"the action row copies without its glyph",
			);
			strictEqual(lines.at(-1), code);
		});
	});

	for (const [label, text, widths, firstWord, lastWord, search] of [
		[
			"Japanese",
			"日本語のテキストは空白なしで折り返されます。これは長い段落で、七十二桁の端末幅では一行に収まらないため、複数の行に分かれます終わり。",
			[72],
			"日本語",
			"終わり",
			"",
		],
		[
			"Chinese",
			"这是一个很长的中文段落，没有空格，用全角逗号分隔，目的是让它在终端里换行，然后检查复制出来的文本是否和原文完全一致，结束。",
			[50, 51, 52, 54],
			"这是一",
			"。",
			"",
		],
		[
			"Korean",
			"이것은 한국어로 된 긴 문단입니다 단어 사이에 공백이 있고 터미널 너비를 넘어 여러 줄로 나뉘어야 합니다 끝.",
			[50, 51, 52, 54],
			"이것은",
			".",
			"",
		],
		[
			"prose beside the open search box",
			"Each graph shows two GPU memory pools of fixed size: the KV pool (attention key/value cache) and the recurrent pool (Mamba/SSM state) END.",
			[72],
			"Each graph",
			"END.",
			"pool",
		],
	] as const) {
		for (const columns of widths)
			it(`copies wrapped ${label} as its source at ${columns} columns`, async () => {
				await copyTranscript(text, { columns, search }, async (screen, drag) => {
					const first = screen.findIndex((row) => row.includes(firstWord)) + 1;
					const found = [...screen].reverse().findIndex((row) => row.includes(lastWord));
					ok(found >= 0, `missing ${lastWord}:\n${screen.join("\n")}`);
					const last = screen.length - found;
					ok(last > first, "the paragraph wraps");
					strictEqual(await drag(first, last), text);
				});
			});
	}
	it("drops a fullscreen selection when the width changes and keeps it across a height change", () => {
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiAltScreen(terminal, silentObserver, undefined, undefined, {
			copySelection: async () => true,
		});
		const text = Array.from({ length: 12 }, (_, row) => `row ${row} ${"word ".repeat(20)}`).join("\n");
		tui.setLayoutRoot(new ScrollView(new Text(text, 0, 0), { primary: true }));
		tui.start();
		try {
			tui.renderNow(true);
			terminal.input("\x1b[<0;1;2M");
			terminal.input("\x1b[<32;9;2M");
			terminal.input("\x1b[<0;9;2m");
			tui.renderNow();
			ok(tui.hasActiveSelection());
			terminal.rows -= 4;
			tui.renderNow(true);
			ok(tui.hasActiveSelection(), "a height-only change keeps the selection");
			terminal.columns -= 30;
			tui.renderNow(true);
			strictEqual(tui.hasActiveSelection(), false, "a re-wrap would move the highlight onto other text");
		} finally {
			tui.stop();
		}
	});

	it("re-wraps a window-edge drag once it pauses and paints a height-only change at once", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		t.mock.method(performance, "now", () => Date.now());
		const terminal = new RenderingTerminal();
		const painted: number[] = [];
		const observer = {
			beginFrame: (fields: { columns: number }) => fields.columns,
			endFrame: (columns: unknown) => void painted.push(columns as number),
			beginPhase() {},
			endPhase() {},
		};
		const tui = new InstrumentedTuiAltScreen(terminal, observer);
		tui.setLayoutRoot(new ScrollView(new Text("word ".repeat(200), 0, 0), { primary: true }));
		const frame = async (change: () => void) => {
			change();
			tui.requestRender();
			await new Promise<void>((resolve) => process.nextTick(resolve));
			t.mock.timers.tick(20);
		};
		tui.start();
		try {
			tui.renderNow(true);
			await frame(() => {
				terminal.columns = 70;
			});
			deepStrictEqual(painted, [80, 70], "the first width change after a quiet spell paints at once");
			await frame(() => {
				terminal.columns = 60;
			});
			await frame(() => {
				terminal.columns = 50;
			});
			deepStrictEqual(painted, [80, 70], "a drag skips the re-wraps between its steps");
			t.mock.timers.tick(100);
			await frame(() => {});
			deepStrictEqual(painted, [80, 70, 50], "the drag re-wraps once at its last width");
			await frame(() => {
				terminal.rows -= 4;
			});
			deepStrictEqual(painted, [80, 70, 50, 50]);
		} finally {
			tui.stop();
		}
	});

	it("preserves themed scrollbars, wheel scrolling, follow-end, and the fixed dock", () => {
		const terminal = new RenderingTerminal();
		const tui = new TuiAltScreen(terminal);
		const root = buildLayout(layoutParts(new Text(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"), 0, 0)), {
			mode: "fullscreen",
			fullscreenScrollbar: "always",
		});
		const scroll = mountTranscript(tui, root);
		tui.start();
		try {
			tui.renderNow(true);
			const end = scroll.scrollTop;
			ok(end > 0);
			strictEqual(scroll.isFollowingEnd, true);
			const output = terminal.writes.join("");
			ok(output.includes(pancodeTheme().fg("frameStrong", GLYPH.barFull)));
			ok(output.includes(pancodeTheme().fg("frame", "│")));
			match(output, /editor/u);
			match(output, /footer/u);
			terminal.input("\x1b[<64;2;2M");
			strictEqual(scroll.scrollTop, end - 1);
			strictEqual(scroll.isFollowingEnd, false);
			terminal.input("\x1b[<72;2;2M");
			strictEqual(scroll.scrollTop, end - 6, "Alt-wheel uses Pi's five-line step");
			scroll.scrollToEnd();
			strictEqual(scroll.isFollowingEnd, true);
			strictEqual(scroll.scrollTop, end);
		} finally {
			tui.stop();
		}
	});

	it("scrolls the terminal for a one-row transcript scroll and paints only the rows that differ", () => {
		const terminal = new RenderingTerminal();
		const tui = new TuiAltScreen(terminal);
		const root = buildLayout(layoutParts(new Text(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"), 0, 0)), {
			mode: "fullscreen",
			fullscreenScrollbar: "always",
		});
		tui.setLayoutRoot(root);
		// A terminal that knows only what the renderer writes: row moves, row clears, scroll regions and scrolls.
		const rows = Array.from({ length: terminal.rows }, () => "");
		let cursor = 0;
		let top = 0;
		let bottom = terminal.rows - 1;
		const replay = (output: string) => {
			// biome-ignore lint/suspicious/noControlCharactersInRegex: the control sequences are the subject
			const tokens = /\x1b\[(\d*)(?:;(\d*))?([rSTHJK])|\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|[^\x1b]+/gu;
			for (const [token, first, second, final] of output.matchAll(tokens)) {
				if (final === "H") cursor = Number(first) - 1;
				else if (final === "r") {
					top = first ? Number(first) - 1 : 0;
					bottom = second ? Number(second) - 1 : terminal.rows - 1;
					cursor = 0;
				} else if (final === "S" || final === "T") {
					const count = Number(first || 1);
					const region = rows.splice(top, bottom - top + 1);
					const blank = Array.from({ length: count }, () => "");
					const moved = final === "S" ? [...region.slice(count), ...blank] : [...blank, ...region.slice(0, -count)];
					rows.splice(top, 0, ...moved);
				} else if (final === "J") rows.fill("");
				else if (final === "K") rows[cursor] = "";
				else if (!token.startsWith("\x1b")) rows[cursor] = `${rows[cursor]}${token}`;
			}
		};
		const painted = () => tui.getScreenLines().map((line) => stripTerminalSequences(line).trimEnd());
		tui.start();
		try {
			tui.renderNow(true);
			replay(terminal.writes.join(""));
			for (const wheel of ["\x1b[<64;2;2M", "\x1b[<64;2;2M", "\x1b[<72;2;2M", "\x1b[<65;2;2M"]) {
				terminal.writes.length = 0;
				terminal.input(wheel);
				tui.renderNow();
				const frame = terminal.writes.join("");
				replay(frame);
				deepStrictEqual(
					rows.map((row) => row.trimEnd()),
					painted(),
				);
				if (wheel === "\x1b[<64;2;2M") {
					ok(frame.includes("\x1b[1T"), "one notch up scrolls the transcript rows down one");
					ok(frame.split("\x1b[2K").length - 1 < 5, "only the exposed row and changed bar cells repaint");
				}
			}
		} finally {
			tui.stop();
		}
	});

	function fillHistory(panel: ChatPanel, count: number, words = 5, first = 0) {
		for (let turn = first; turn < count; turn++) {
			const text = `Row-${String(turn).padStart(4, "0")} ${"lorem ipsum dolor sit amet ".repeat(words)}END`;
			panel.appendUser(`Question ${turn}`);
			streamAnswer(panel, text);
			settleAnswer(panel, text);
		}
	}

	function historySession(
		deferRelayout: boolean,
		populate = (panel: ChatPanel) => fillHistory(panel, 150),
		columns = 100,
		rows = 30,
	) {
		const terminal = new RenderingTerminal(columns, rows);
		const tui = new TuiAltScreen(terminal);
		const idle: Array<() => boolean> = [];
		const rendered: number[] = [];
		const panel = createChatPanel({
			now: () => 0,
			getTerminalRows: () => terminal.rows,
			copyMarks: true,
			deferRelayout,
			scheduleIdle: (step) => idle.push(step),
			onRenderMetrics: (metrics) => rendered.push(metrics.entriesRendered),
		});
		populate(panel);
		const scroll = mountTranscript(tui, buildLayout(layoutParts(panel), { mode: "fullscreen" }));
		tui.start();
		rendered.length = 0;
		tui.renderNow(true);
		return {
			terminal,
			tui,
			panel,
			scroll,
			idle,
			rendered,
			screen: () => tui.getScreenLines().map(stripTerminalSequences).join("\n"),
			drain() {
				for (let step = idle[0]; step !== undefined; step = idle[0]) if (!step()) idle.shift();
			},
		};
	}

	it("keeps a scrolled-up reader on their row through a viewport-first re-layout and its idle swap", () => {
		const { terminal, tui, scroll, idle, drain, screen } = historySession(true, undefined, 120);
		const top = () => Number(/Row-(\d+)/u.exec(screen())?.[1] ?? Number.NaN);
		try {
			drain();
			// The frame the last idle step asks for, which joins the history the first frame left to it.
			tui.renderNow(true);
			scroll.scrollTo(scroll.scrollTop - 400, { disableFollow: true });
			tui.renderNow(true);
			const reading = top();
			ok(Number.isFinite(reading) && reading < 140, `the reader is scrolled up, at Row-${reading}`);
			for (const columns of [70, 120]) {
				terminal.columns = columns;
				tui.renderNow(true);
				ok(idle.length > 0, `${columns} columns: the rows away from the viewport wait for idle steps`);
				strictEqual(top(), reading, `${columns} columns: the re-layout kept the reader on their row`);
				drain();
				tui.renderNow(true);
				strictEqual(top(), reading, `${columns} columns: the swap kept the reader on their row`);
				strictEqual(scroll.isFollowingEnd, false);
			}
			scroll.scrollToEnd();
			terminal.columns = 90;
			tui.renderNow(true);
			drain();
			tui.renderNow(true);
			strictEqual(scroll.isFollowingEnd, true, "a view that follows the end keeps following");
			ok(/Row-0149/u.test(tui.getScreenLines().map(stripTerminalSequences).join("\n")), "the last answer is in view");
		} finally {
			tui.stop();
		}
	});

	it("paints a long transcript's first fullscreen frame from its end and joins the history in idle steps", () => {
		const eager = historySession(false);
		const expected = eager.screen();
		eager.scroll.scrollTo(eager.scroll.scrollTop - 5, { disableFollow: true });
		eager.tui.renderNow(true);
		const expectedScrolled = eager.screen();
		eager.tui.stop();

		const cold = historySession(true);
		try {
			ok(Math.max(...cold.rendered) < 100, `the first frame rendered ${Math.max(...cold.rendered)} of 300 entries`);
			strictEqual(cold.screen(), expected, "the first frame shows what an eager layout shows");
			cold.drain();
			cold.tui.renderNow(true);
			strictEqual(cold.screen(), expected, "the history joined without moving the view");
			strictEqual(cold.scroll.isFollowingEnd, true);
			cold.scroll.scrollTo(0, { disableFollow: true });
			cold.tui.renderNow(true);
			ok(/Row-0000/u.test(cold.screen()), "the whole history is there after the idle steps");
		} finally {
			cold.tui.stop();
		}

		const scrolled = historySession(true);
		try {
			scrolled.scroll.scrollTo(scrolled.scroll.scrollTop - 5, { disableFollow: true });
			scrolled.tui.renderNow(true);
			strictEqual(scrolled.screen(), expectedScrolled, "scrolling before idle joins history on the exact rows seen");
			scrolled.tui.renderNow(true);
			strictEqual(scrolled.screen(), expectedScrolled, "the reader stays on their rows after the join");
			scrolled.scroll.scrollTo(0, { disableFollow: true });
			scrolled.tui.renderNow(true);
			ok(/Row-0000/u.test(scrolled.screen()), "scrolling away from the end laid the history out without idle steps");
		} finally {
			scrolled.tui.stop();
		}

		const changed = historySession(true);
		try {
			changed.panel.appendUser("One more question");
			changed.tui.renderNow(true);
			ok(/One more question/u.test(changed.screen()), "the end-of-stream user append is visible immediately");
			changed.scroll.scrollTo(0, { disableFollow: true });
			changed.tui.renderNow(true);
			ok(/Row-0000/u.test(changed.screen()), "a user append laid the history out without idle steps");
		} finally {
			changed.tui.stop();
		}

		const streamed = historySession(true);
		try {
			streamAnswer(streamed.panel, "Late-arriving streamed reply.");
			streamed.tui.renderNow(true);
			ok(/Late-arriving streamed reply/u.test(streamed.screen()), "the end-of-stream assistant append is visible");
			settleAnswer(streamed.panel, "Late-arriving streamed reply.");
			streamed.tui.renderNow(true);
			ok(/Late-arriving streamed reply\./u.test(streamed.screen()), "the settled assistant append stays visible");
			streamed.scroll.scrollTo(0, { disableFollow: true });
			streamed.tui.renderNow(true);
			ok(/Row-0000/u.test(streamed.screen()), "an end-of-stream assistant append laid the history out without idle steps");
		} finally {
			streamed.tui.stop();
		}
	});

	it("counts actual rendered rows in coldTail so empty trailing entries still fill the first fullscreen frame", () => {
		const build = (defer: boolean) => {
			const session = historySession(defer, (panel) => {
				fillHistory(panel, 60, 3);
				// These entries emit zero rows and gaps: coldTail must still find the last visible turn.
				for (let i = 0; i < 65; i++) panel.appendReplayBlock(() => []);
			});
			try {
				return session.screen();
			} finally {
				session.tui.stop();
			}
		};
		const expected = build(false);
		ok(/Row-0059/u.test(expected), "eager layout shows the last visible turn above empty trailing entries");
		strictEqual(build(true), expected, "coldTail skips empty entries' zero row height and matches the eager frame");
	});

	it("joins a deferred cold tail on layout change, full render, and post-ready invalidation", () => {
		const startSession = (defer: boolean, columns: number, rows: number) =>
			historySession(defer, (panel) => fillHistory(panel, 120, 6), columns, rows);
		// 1. Widening + growing the terminal before idle finishes must fill the full screen instead of leaving blank top rows.
		const eagerResize = startSession(false, 60, 24);
		eagerResize.terminal.columns = 180;
		eagerResize.terminal.rows = 48;
		eagerResize.tui.renderNow(true);
		const expectedResized = eagerResize.screen();
		eagerResize.tui.stop();

		const coldResize = startSession(true, 60, 24);
		try {
			coldResize.terminal.columns = 180;
			coldResize.terminal.rows = 48;
			coldResize.tui.renderNow(true);
			strictEqual(coldResize.screen(), expectedResized, "resizing before idle fills the wider/taller screen");
		} finally {
			coldResize.tui.stop();
		}

		// 2. Full-transcript render(width) (without a viewport) before idle finishes must return the entire history.
		const coldFull = startSession(true, 100, 30);
		try {
			const lines = coldFull.panel.render(100).map(stripTerminalSequences);
			ok(
				lines.some((line) => line.includes("Row-0000")),
				"panel.render(width) before idle includes the start of history",
			);
		} finally {
			coldFull.tui.stop();
		}

		// 3. Invalidating an entry inside the deferred cold range after idle completes (ready=true) and before the swap frame.
		const { tui, panel, scroll, drain } = historySession(true, (panel) => {
			panel.appendUser("Question 0");
			streamAnswer(panel, "Row-0000 start");
			settleAnswer(panel, "Row-0000 start");
			act(panel, "call-early", "read", { path: "a.ts" }, "ok");
			fillHistory(panel, 120, 5, 1);
		});
		try {
			// Drain idle so relayout.ready becomes true while COLD_KEY is still in runs.list.
			drain();
			// Mutate an entry inside [0, tail) before the swap frame runs, splitting the COLD_KEY run.
			ok(panel.markToolReplayed, "panel exposes markToolReplayed");
			panel.markToolReplayed("call-early");
			tui.renderNow(true);
			const fullLines = panel.render(100).map(stripTerminalSequences);
			ok(
				fullLines.some((line) => line.includes("Row-0000")),
				"post-ready invalidation inside the cold range still joins earlier history on the swap frame",
			);
			scroll.scrollTo(0, { disableFollow: true });
			tui.renderNow(true);
			ok(
				/Row-0000/u.test(tui.getScreenLines().map(stripTerminalSequences).join("\n")),
				"scrolling to top reaches Row-0000",
			);
		} finally {
			tui.stop();
		}
	});

	it("renders every entry in a regular-mode first frame, where history above the screen is terminal scrollback", () => {
		const fill = () => {
			const rendered: number[] = [];
			const panel = createChatPanel({
				now: () => 0,
				getTerminalRows: () => 30,
				deferRelayout: true,
				scheduleIdle: () => {},
				onRenderMetrics: (metrics) => rendered.push(metrics.entriesRendered),
			});
			for (let turn = 0; turn < 150; turn += 1) {
				panel.appendUser(`Question ${turn}`);
				streamAnswer(panel, `Answer ${turn}`);
				settleAnswer(panel, `Answer ${turn}`);
			}
			return { panel, rendered };
		};
		const direct = fill();
		ok(direct.panel.render(100).some((row) => row.includes("Question 0")));
		strictEqual(direct.rendered.at(-1), 300);

		const viaLayout = fill();
		const root = buildLayout(layoutParts(viaLayout.panel), { mode: "regular" });
		ok(root.render(100).some((row) => row.includes("Question 0")));
		strictEqual(viaLayout.rendered.at(-1), 300);
	});

	it("keeps a scrolled-up reader at their place when the width changes", () => {
		const terminal = new RenderingTerminal(120, 30);
		const tui = new TuiAltScreen(terminal);
		const paragraphs = Array.from(
			{ length: 150 },
			(_, i) => `Row-${String(i).padStart(4, "0")} ${"lorem ipsum dolor sit amet ".repeat(5)}END`,
		);
		const root = buildLayout(layoutParts(new Text(paragraphs.join("\n\n"), 0, 0)), { mode: "fullscreen" });
		const scroll = mountTranscript(tui, root);
		tui.start();
		const top = () =>
			Number(/Row-(\d+)/u.exec(tui.getScreenLines().map(stripTerminalSequences).join("\n"))?.[1] ?? Number.NaN);
		try {
			tui.renderNow(true);
			scroll.scrollTo(scroll.scrollTop - 150, { disableFollow: true });
			tui.renderNow(true);
			const reading = top();
			terminal.columns = 70;
			tui.renderNow(true);
			ok(Math.abs(top() - reading) <= 2, `narrowing kept the reader near Row-${reading}, not at Row-${top()}`);
			terminal.columns = 120;
			tui.renderNow(true);
			strictEqual(top(), reading);
			strictEqual(scroll.isFollowingEnd, false);
			scroll.scrollToEnd();
			terminal.columns = 90;
			tui.renderNow(true);
			strictEqual(scroll.isFollowingEnd, true, "a view that follows the end keeps following");
		} finally {
			tui.stop();
		}
	});

	it("keeps every regular-mode frame equal to a fresh render while rows in place skip measuring", () => {
		const rows = Array.from({ length: 40 }, (_, i) => `\x1b[1mrow ${i}\x1b[22m ${"w".repeat(70 + (i % 9))}`);
		const chat = {
			render: () => rows,
			// A settled turn hands back a new run array of the same rows.
			renderRegions: () => ({ pieces: [rows.slice()], rows: rows.length }),
			invalidate() {},
		};
		const parts = () => layoutParts(chat, "");
		const root = buildLayout(parts(), { mode: "regular" });
		const frame = (width: number): string[] => {
			const out = root.render(width).slice();
			deepStrictEqual(out, buildLayout(parts(), { mode: "regular" }).render(width), `frame at ${width} columns`);
			for (const row of out) ok(visibleWidth(row) <= width, `a row fits ${width} columns`);
			return out;
		};
		frame(100);
		frame(100);
		rows[5] = "y".repeat(140);
		ok(
			frame(100).some((row) => row.startsWith("y".repeat(90)) && visibleWidth(row) === 100),
			"a row replaced at the same width by an overwide one is cut",
		);
		const shrunk = frame(60).filter((row) => row.includes("row "));
		ok(
			shrunk.length === 39 && shrunk.every((row) => visibleWidth(row) === 60),
			"a width shrink cuts rows that fit before",
		);
		frame(60);
		frame(100);
	});

	it("keeps the complete regular frame equal to a fresh paint after composer edits and resizes", () => {
		const prefix = Array.from({ length: 80 }, (_, i) => `\x1b[36mTranscript ${i}\x1b[39m ${"x".repeat(55)}`);
		const parts = (draft: string) => ({
			banner: new Text("banner", 0, 0),
			chat: {
				render: () => prefix,
				renderRegions: () => ({ pieces: [prefix, ["reply"]], rows: prefix.length + 1 }),
				invalidate() {},
			},
			editor: new Text(draft, 0, 0),
			footer: new Text("footer", 0, 0),
		});
		const terminal = new RenderingTerminal();
		const tui = new InstrumentedTuiMainScreen(terminal, silentObserver);
		const live = parts("draft");
		tui.addChild(buildLayout(live));
		tui.start();
		const check = (draft: string) => {
			live.editor.setText(draft);
			tui.renderNow();
			const freshTerminal = new RenderingTerminal();
			freshTerminal.columns = terminal.columns;
			freshTerminal.rows = terminal.rows;
			const fresh = new TuiMainScreen(freshTerminal);
			fresh.addChild(buildLayout(parts(draft)));
			fresh.start();
			try {
				fresh.renderNow();
				deepStrictEqual(tui.captureRenderState().previousLines, fresh.captureRenderState().previousLines);
			} finally {
				fresh.stop();
			}
		};
		try {
			// Cycle the pool, including an idle frame where the baseline is older than the reset memo.
			for (const draft of ["draft", "draf", "draf", "d", "edited", "e"]) check(draft);
			terminal.columns = 46;
			terminal.rows = 31;
			check("e");
			check("edited after resize");
		} finally {
			tui.stop();
		}
	});

	it("invalidates fullscreen bottomAnchored cache when a pooled document slot is reused after tall frames", () => {
		const terminal = new RenderingTerminal(80, 24);
		const tui = new TuiAltScreen(terminal);
		let chatRows = ["FIRST SHORT TURN"];
		const chat = {
			render: () => chatRows,
			invalidate() {},
		};
		let scrollView: ScrollView | undefined;
		const root = buildLayout(layoutParts(chat, "BANNER"), {
			mode: "fullscreen",
			onTranscript: (view) => {
				scrollView = view;
			},
		});
		tui.setLayoutRoot(root);
		tui.start();
		try {
			// Frame 1 (slot 1): short doc -> bottomAnchored caches padded copy keyed on slot 1.
			tui.renderNow(true);
			ok(scrollView !== undefined);
			const doc = scrollView.children[0];
			ok(doc !== undefined);
			const firstScreen = scrollView.render(80).join("\n");
			ok(firstScreen.includes("FIRST SHORT TURN"), "initial short turn renders");

			// Frames 2 & 3 (slots 2 and 0): two tall frames (>= viewport) take bottomAnchored's early return.
			chatRows = Array.from({ length: 40 }, (_, i) => `tall-a-${i}`);
			tui.renderNow(true);
			chatRows = Array.from({ length: 42 }, (_, i) => `tall-b-${i}`);
			tui.renderNow(true);

			// Frame 4 (back on slot 1): short doc again (like /clear) must NOT serve slot 1's stale cached rows.
			chatRows = [];
			tui.renderNow(true);
			const clearedScreen = scrollView.render(80).join("\n");
			strictEqual(
				clearedScreen.includes("FIRST SHORT TURN"),
				false,
				"cleared screen must not render stale padded rows from 3 changes back",
			);
			ok(clearedScreen.includes("BANNER"), "cleared screen renders the banner");

			// Idle re-render keeps the exact memoized array identity on the document child.
			const idle1 = doc.render(80);
			const idle2 = doc.render(80);
			strictEqual(idle1, idle2, "idle frames preserve bottomAnchored array memoization");

			// Repeat with a new short turn landing on the same slot after another 3-change cycle.
			chatRows = ["SECOND SHORT TURN"];
			tui.renderNow(true);
			chatRows = Array.from({ length: 40 }, (_, i) => `tall-c-${i}`);
			tui.renderNow(true);
			chatRows = Array.from({ length: 41 }, (_, i) => `tall-d-${i}`);
			tui.renderNow(true);
			chatRows = ["THIRD SHORT TURN"];
			tui.renderNow(true);
			const thirdScreen = scrollView.render(80).join("\n");
			strictEqual(thirdScreen.includes("SECOND SHORT TURN"), false, "new short turn must not show stale rows");
			ok(thirdScreen.includes("THIRD SHORT TURN"), "new short turn renders its current content");
		} finally {
			tui.stop();
		}
	});

	it("returns a scrolled-up fullscreen transcript to its live edge when the operator submits", async () => {
		const terminal = new RenderingTerminal();
		const tui = new TuiAltScreen(terminal);
		const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
		const chat = new Text(lines.join("\n"), 0, 0);
		const root = buildLayout(layoutParts(chat), { mode: "fullscreen", fullscreenScrollbar: "auto" });
		mountTranscript(tui, root);
		tui.start();
		const noop = (): void => undefined;
		const liveEdge = (): void => returnToLiveEdge(tui);
		const runtime = createInteractiveSlashRuntime({
			bus: createTelemetryHub(),
			io: { stdout: noop, stderr: noop },
			chat: { isStreaming: () => false, submit: async () => undefined },
			chatPanel: { appendReplayBlock: noop, appendUser: noop },
			requestRender: noop,
			refreshFooter: noop,
			recordSubmittedTurn: noop,
			returnToLiveEdge: liveEdge,
		} as unknown as InteractiveSlashRuntimeDeps);
		const editor = createEditorSubmitController({
			editor: { getText: () => "", getTextForSubmit: () => "", setText: noop, addToHistory: noop },
			ui: { start: noop, stop: noop, requestRender: noop },
			io: { stdout: noop, stderr: noop },
			chat: { isStreaming: () => false },
			dispatch: {},
			sessionTranscript: {
				ensureSessionForLocalEntry: noop,
				refreshChatContextFromSession: noop,
				recordSubmittedTurn: noop,
			},
			chatPanel: { appendReplayBlock: noop },
			dispatchCommand: noop,
			expandSubmit: async (text: string) => ({ text, images: [] }),
			notify: noop,
			runBash: async () => ({ output: "", exitCode: 0 }),
			returnToLiveEdge: liveEdge,
		} as unknown as EditorSubmitDeps);
		const scrollUp = (): void => {
			terminal.input("\x1b[<64;2;2M");
			tui.renderNow(true);
			strictEqual(tui.isFollowingOutput, false);
		};
		try {
			tui.renderNow(true);
			strictEqual(tui.isFollowingOutput, true);
			scrollUp();
			// New output alone keeps the operator where they scrolled.
			chat.setText([...lines, "more output"].join("\n"));
			tui.renderNow(true);
			strictEqual(tui.isFollowingOutput, false);
			const submits: Array<[string, () => unknown]> = [
				["a prompt", () => runtime.context.submitOperatorNote?.("what next?")],
				["a /run echo", () => runtime.context.echoOperatorCommand?.("/run scout map the retry module")],
				["a local ! command", () => editor.runEditorBash("!ls")],
				["a typed /doctor", () => editor.submitEditorText("/doctor")],
			];
			for (const [name, submit] of submits) {
				scrollUp();
				await submit();
				tui.renderNow(true);
				strictEqual(tui.isFollowingOutput, true, name);
			}
			await editor.shutdownEditorBash();
		} finally {
			tui.stop();
		}
		// The regular screen has no viewport to move.
		returnToLiveEdge(new TuiMainScreen(new RenderingTerminal()));
	});

	it("keeps a scrolled-up fullscreen reader detached through a shrink under them, new output, and a steer", async () => {
		const terminal = new RenderingTerminal();
		const tui = new TuiAltScreen(terminal);
		const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
		const chat = new Text(lines.join("\n"), 0, 0);
		const parts = layoutParts(chat, "banner", Array.from({ length: 8 }, (_, i) => `editor ${i}`).join("\n"));
		const scroll = mountTranscript(tui, buildLayout(parts, { mode: "fullscreen" }));
		const wheel = (button: 64 | 65): void => {
			terminal.input(`\x1b[<${button};2;2M`);
			tui.renderNow(true);
		};
		const noop = (): void => undefined;
		let streaming = true;
		let liveEdgeCalls = 0;
		const runtime = createInteractiveSlashRuntime({
			bus: createTelemetryHub(),
			io: { stdout: noop, stderr: noop },
			chat: { isStreaming: () => streaming, submit: async () => undefined },
			chatPanel: { appendReplayBlock: noop, appendUser: noop },
			requestRender: noop,
			refreshFooter: noop,
			recordSubmittedTurn: noop,
			returnToLiveEdge: () => {
				liveEdgeCalls += 1;
				returnToLiveEdge(tui);
			},
		} as unknown as InteractiveSlashRuntimeDeps);
		tui.start();
		try {
			tui.renderNow(true);
			const end = scroll.scrollTop;
			strictEqual(scroll.isFollowingEnd, true);
			wheel(64);
			wheel(64);
			strictEqual(scroll.scrollTop, end - 2);
			strictEqual(scroll.isFollowingEnd, false, "wheeling up detaches the view");
			// The dock gives rows back, so the transcript's end moves above the reader's row.
			parts.editor.setText("editor");
			tui.renderNow(true);
			ok(scroll.scrollTop < end - 2, "the taller viewport clamped the reader to the new end");
			strictEqual(scroll.isFollowingEnd, false, "a clamp to the end does not re-engage following");
			wheel(64);
			wheel(64);
			const reading = scroll.scrollTop;
			// A fold shrinks the transcript past the reader's row.
			chat.setText(lines.slice(0, 95).join("\n"));
			tui.renderNow(true);
			const clamped = scroll.scrollTop;
			ok(clamped < reading, "the shorter transcript clamped the reader to the new end");
			strictEqual(scroll.isFollowingEnd, false, "a shrink under the reader does not re-engage following");
			// The stream goes on writing below the reader.
			chat.setText([...lines, ...Array.from({ length: 10 }, (_, i) => `streamed ${i}`)].join("\n"));
			tui.renderNow(true);
			strictEqual(scroll.isFollowingEnd, false);
			strictEqual(scroll.scrollTop, clamped, "new output does not snap the reader to the bottom");
			// A steer corrects the live run and leaves the reader where they are.
			runtime.context.submitOperatorNote?.("steer the run");
			tui.renderNow(true);
			strictEqual(liveEdgeCalls, 0, "a steer does not return to the live edge");
			strictEqual(scroll.isFollowingEnd, false);
			strictEqual(scroll.scrollTop, clamped);
			// Scrolling back down to the end follows the output again.
			for (let notch = 0; notch < 40 && !scroll.isFollowingEnd; notch++) wheel(65);
			strictEqual(scroll.isFollowingEnd, true, "scrolling down to the end re-engages following");
			ok(scroll.scrollTop > clamped);
			// A new prompt once the run settles returns a scrolled-up reader to the live edge.
			wheel(64);
			strictEqual(scroll.isFollowingEnd, false);
			streaming = false;
			runtime.context.submitOperatorNote?.("what next?");
			tui.renderNow(true);
			strictEqual(liveEdgeCalls, 1, "a new prompt returns to the live edge");
			strictEqual(scroll.isFollowingEnd, true);
		} finally {
			tui.stop();
		}
	});

	it("paints the six transcript verb categories in distinct non-teal colours on dark and light", () => {
		const prevTheme = process.env.PANCODE_THEME;
		const prevBg = terminalBackground();
		delete process.env.PANCODE_THEME;
		const esc = String.fromCharCode(27);
		const calls: ReadonlyArray<[string, Record<string, unknown>, string]> = [
			["read", { path: "src/index.ts" }, "read"],
			["edit", { path: "src/index.ts" }, "edited"],
			["bash", { command: "echo hi" }, "ran"],
			["monitor", { run_id: "r_1", mode: "status" }, "checked"],
			["pancode_docs", { query: "keys" }, "consulted"],
			["web_fetch", { url: "https://example.com" }, "fetched"],
		];
		try {
			for (const scheme of ["dark", "light"] as const) {
				reportTerminalColors({ scheme });
				const theme = pancodeTheme();
				const teal = new Set(
					(["selectedOption", "link", "commandHint", "wordmark"] as const).map((role) => theme.fgSequence(role)),
				);
				const inks = calls.map(([toolName, args, verb]) => {
					const row = renderToolSubline({ toolCallId: toolName, toolName, args, result: "ok", isError: false }, 120)[0];
					const matchVerb = new RegExp(`(${esc}\\[[0-9;]+m)${verb}\\b`, "u").exec(row ?? "");
					ok(matchVerb?.[1], `${scheme}: expected coloured verb ${verb} in ${JSON.stringify(row)}`);
					const ink = matchVerb[1].replace(/\b1;/u, "");
					ok(!teal.has(ink), `${scheme}: ${toolName} verb must not use teal (${ink})`);
					return ink;
				});
				strictEqual(new Set(inks).size, 6, `${scheme}: expected six distinct verb colours, got ${inks.join(", ")}`);
			}
		} finally {
			if (prevTheme !== undefined) process.env.PANCODE_THEME = prevTheme;
			if (prevBg !== null) reportTerminalColors({ scheme: prevBg });
		}
	});
});

it("renders aligned helper rows with Standard activity and keeps their identity on replay", () => {
	const stream = createWorkerStream({ readResult: () => null });
	const started = stream.started({
		runId: "helper-run",
		assignmentId: "helper-task",
		attempt: 0,
		requestOrigin: "agent",
		agentAudience: "shadow",
		agentId: "scout",
		task: "Explore the source architecture",
		runtimeKind: "http",
		runtimeId: "openai-compat",
		connectionId: "node-a",
		wireModelId: "model",
		pid: null,
	});
	ok(started);
	const state = started.entry;
	state.startedAtMs = 1000;
	doesNotMatch(stripTerminalSequences(renderWorkerEntryLines(state, 100, { nowMs: 7000 }).join("\n")), /6.0s/);
	doesNotMatch(stripTerminalSequences(renderWorkerEntryLines(state, 100, { nowMs: 13000 }).join("\n")), /12s/);
	const lines = renderWorkerEntryLines(state, 100, { nowMs: 1000 });
	deepStrictEqual(lines.map(stripTerminalSequences), [
		`${GLYPH.running} ${GLYPH.workerAgent} ${GLYPH.subProcess} scout         starting ${GLYPH.sep} Explore the source architecture`,
	]);
	ok(lines.every((line) => visibleWidth(line) <= 100));
	for (const style of ["compact", "standard", "detailed"] as const) {
		for (const width of [32, 80, 120]) {
			const rendered = renderWorkerEntryLines(state, width, {
				detail: transcriptDetail(style),
				terminalRows: 24,
				nowMs: 7000,
			});
			ok(rendered.every((line) => visibleWidth(line) <= width));
			if (style === "compact" && width >= 80)
				match(stripTerminalSequences(rendered.join("\n")), /↳ scout +starting · Explore/u);
		}
	}
	const call = renderToolSubline(
		{
			toolName: "dispatch",
			toolCallId: "helper-call",
			args: { agent: "scout", task: "Explore the source architecture" },
		},
		100,
	);
	match(stripTerminalSequences(call.join("\n")), /delegating to scout: Explore the source architecture/);
	doesNotMatch(stripTerminalSequences(call.join("\n")), /tool action/);
	const fields = workerRunEntryFields(state);
	const entry: WorkerRunEntry = {
		...fields,
		parentTurnId: null,
		turnId: "helper-entry",
		timestamp: new Date().toISOString(),
	};
	const replayed = workerEntriesFromRunEntries([entry], () => ({
		outcome: "succeeded",
		contract: "pass",
		text: "full findings",
	})).get("helper-task");
	ok(replayed);
	const done = stripTerminalSequences(renderWorkerEntryLines(replayed, 100, {}).join("\n"));
	// The replayed record is unverified, so the row leads with that word before the task.
	match(
		done,
		new RegExp(`^! ${GLYPH.workerAgent} ${GLYPH.subProcess} scout +unverified · Explore the source architecture`, "u"),
	);
	doesNotMatch(done, /full findings|\n/u);
	const expanded = stripTerminalSequences(renderWorkerEntryLines(replayed, 100, { unbounded: true }).join("\n"));
	match(expanded, /full findings/);
	match(expanded, new RegExp(`^! ${GLYPH.workerAgent} ${GLYPH.subProcess} scout`, "u"));
	const detailed = stripTerminalSequences(
		renderWorkerEntryLines(replayed, 100, { detail: transcriptDetail("detailed") }).join("\n"),
	);
	// Detailed keeps the settled card whole: the task, the route and its evidence status, and the answer.
	match(detailed, /^! ◆ ↳ scout +unverified · Explore the source architecture\n/u);
	match(detailed, /\n {2}│ node-a · model · record: unverified; raw output, not admitted as evidence\n/u);
	match(detailed, /\n {2}│ full findings/u);

	replayed.result = { outcome: "failed", failureMessage: "Invalid helper result" };
	const failed = stripTerminalSequences(renderWorkerEntryLines(replayed, 100, {}).join("\n"));
	match(failed, new RegExp(`^✗ ${GLYPH.workerAgent} ${GLYPH.subProcess} scout +Invalid helper result`, "u"));
	doesNotMatch(failed, /Explore the source architecture/u);
});

it("preserves complete invocation arguments in inspection and meaningful intent in every style", () => {
	const command = `printf '%s\\n' ${"long-command-argument ".repeat(30)}FINAL_ARGUMENT`;
	const call = {
		toolName: "bash",
		toolCallId: "transparent",
		args: { command, cwd: "/tmp/project", api_key: "do-not-display-me" },
		result: "done",
		isError: false,
	};
	const full = stripTerminalSequences(renderToolExecution(call, 72).join("\n"));
	match(full, /FINAL_ARGUMENT/);
	match(full, /cwd.*project/);
	doesNotMatch(full, /do-not-display-me/);
	for (const style of ["compact", "standard", "detailed"] as const) {
		const rows = renderToolPreview(call, 72, transcriptDetail(style));
		const text = stripTerminalSequences(rows.join("\n"));
		if (style === "compact") {
			strictEqual(rows.length, 1);
			match(text, /ran `printf/u);
		} else {
			match(text, /command/);
			match(text, /long-command-argument/);
			if (style === "standard") match(text, /\/view/);
		}
		doesNotMatch(text, /do-not-display-me/);
		ok(rows.every((row) => visibleWidth(row) <= 72));
	}
	const nested = {
		toolName: "gateway",
		toolCallId: "nested",
		args: { payload: { prompt: `start\n${"line\n".repeat(30)}END_OF_PROMPT` } },
		result: "ok",
		isError: false,
	};
	match(stripTerminalSequences(renderToolExecution(nested, 72).join("\n")), /END_OF_PROMPT/);
});

it("keeps helper context occupancy separate from cumulative tokens and counts observed tool invocations", () => {
	const fold = createWorkerProgressFold();
	strictEqual(fold.snapshot().processedTokens, undefined);
	strictEqual(fold.snapshot().contextTokens, undefined);
	for (const input of [100, 200])
		fold.observe({
			type: "message_end",
			message: { role: "assistant", usage: { input, output: 20, cacheRead: 50, cacheWrite: 10 } },
		});
	fold.observe({ type: "pancode_tool_start", payload: { tool: "read", toolCallId: "one" } });
	fold.observe({ type: "pancode_tool_start", payload: { tool: "read", toolCallId: "one" } });
	fold.observe({ type: "pancode_tool_finish", payload: { tool: "read", toolCallId: "one" } });
	strictEqual(fold.snapshot().processedTokens, 460);
	strictEqual(fold.snapshot().contextTokens, 280);
	strictEqual(fold.snapshot().toolCalls, 1);
	fold.restart();
	strictEqual(fold.snapshot().processedTokens, undefined);
	strictEqual(fold.snapshot().toolCalls, undefined);
});

describe("transcript block grammar", () => {
	const assistantMessage = (text: string) => ({
		role: "assistant",
		content: [{ type: "text", text }],
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
		stopReason: "stop",
	});
	const say = (panel: ChatPanel, text: string) => {
		panel.applyEvent({ type: "message_start", message: { role: "assistant", content: [] } } as never);
		panel.applyEvent({ type: "text_delta", contentIndex: 0, delta: text } as never);
		panel.applyEvent({ type: "message_end", message: assistantMessage(text) } as never);
	};
	const observed = (text: string) => ({
		content: [{ type: "text", text }],
		details: { observation: { shownCount: 3, totalCount: 3, unit: "lines" } },
	});

	const child = (assignmentId: string, parentToolCallId: string, runId = `run-${assignmentId}`): WorkerEntryState => ({
		assignmentId,
		runId,
		parentToolCallId,
		origin: "agent",
		agentId: "coder",
		runtime: { kind: "pancode", connectionId: "node-a", wireModelId: "coder" },
		text: "",
		droppedLines: 0,
		tools: [],
		attempts: [{ runId, connectionLabel: "node-a" }],
		pending: true,
		startedAtMs: 0,
	});
	const reviewer = (assignmentId: string, parentToolCallId: string, runId = `run-${assignmentId}`): WorkerEntryState => {
		const { startedAtMs: _start, ...entry } = child(assignmentId, parentToolCallId, runId);
		return { ...entry, agentId: "reviewer", text: "looks fine", pending: false, result: { outcome: "succeeded" } };
	};

	it("marks every operator prompt row with the bar and keeps its words bold only once committed", () => {
		let status: "pending" | "committed" = "pending";
		const panel = createChatPanel();
		panel.appendUser("first line of the prompt\nsecond line", () => status);
		const pending = panel.render(60);
		ok(pending.every((row) => stripTerminalSequences(row).startsWith(`${GLYPH.userBar} `)));
		ok(!pending.join("\n").includes("\u001b[1m"));
		match(stripTerminalSequences(pending.join("\n")), /· sending/u);
		status = "committed";
		panel.invalidate();
		const committed = panel.render(60);
		deepStrictEqual(committed.map(stripTerminalSequences), [
			`${GLYPH.userBar} first line of the prompt`,
			`${GLYPH.userBar} second line`,
		]);
		ok(committed[0]?.startsWith("\u001b]133;A\u0007"));
		ok(committed.every((row) => row.includes("\u001b[1m")));
	});

	for (const style of ["compact", "standard", "detailed"] as const) {
		it(`separates prose, reasoning, and actions and stacks one-row actions in ${style}`, () => {
			const panel = createChatPanel({ getOutputStyle: () => style, getTerminalRows: () => 60 });
			panel.appendUser("Fix it");
			panel.applyEvent({ type: "agent_start" } as never);
			panel.applyEvent({ type: "message_start", message: { role: "assistant", content: [] } } as never);
			panel.applyEvent({ type: "thinking_delta", contentIndex: 0, delta: "Plan the reads." } as never);
			panel.applyEvent({ type: "text_delta", contentIndex: 1, delta: "Reading first." } as never);
			panel.applyEvent({ type: "message_end", message: assistantMessage("Reading first.") } as never);
			act(panel, "r1", "grep", { pattern: "needle", path: "src" }, observed("a\nb\nc"));
			act(panel, "r2", "git", { op: "status" }, { details: { exitCode: 0 } });
			say(panel, "Found it.");
			panel.applyEvent({ type: "agent_end", messages: [assistantMessage("Found it.")] } as never);
			const rows = panel.render(100).map(stripTerminalSequences);
			const at = (pattern: RegExp) => rows.findIndex((row) => pattern.test(row));
			const reading = at(/Reading first\./u);
			const grep = at(/searched for `needle` in src/u);
			const git = at(/git status/u);
			const found = at(/Found it\./u);
			ok(reading > 0 && grep > reading && found > git, rows.join("\n"));
			strictEqual(rows[reading - 1], "", "reasoning and prose are separated");
			strictEqual(rows[grep - 1], "", "prose and the first action are separated");
			// A lone search renders flat rather than wrapping, so Compact and Standard stack it right ahead of git status.
			strictEqual(git, grep + (style === "detailed" ? 5 : 1), rows.join("\n"));
			strictEqual(rows[found - 1], "", "resumed prose is separated from the actions");
			ok(rows[reading]?.startsWith(`${assistantMarkerGlyph()} `));
			ok(rows[found]?.startsWith(`${assistantMarkerGlyph()} `), "every prose block carries the agent glyph");
			doesNotMatch(rows.join("\n"), /path ›|pattern ›/u);
		});
	}

	it("marks every transcript notice in the gutter by level, one row each, with its subsystem tag at detailed", () => {
		const transcript = (tier: OutputStyle): string[] => {
			setPresentationTier(tier);
			try {
				const panel = createChatPanel({ now: () => 1_000 });
				const notice = (level: "info" | "success" | "warning" | "error", text: string) =>
					panel.applyEvent({ type: "notice", level, surface: "transcript", text } as never);
				notice("info", "[PanCode] interrupt refused: a dispatch is attached. Queued for the next slot instead.");
				notice("warning", "[/context compact] auto-compaction failed: the summary exceeded its budget");
				notice("error", "[PanCode] context overflow persisted after compaction");
				notice("success", "session saved");
				// A footer notice is the footer's; the transcript never shows it.
				panel.applyEvent({ type: "notice", level: "info", surface: "footer", text: "cache may be cold" } as never);
				return panel.render(40).map(stripTerminalSequences);
			} finally {
				setPresentationTier("standard");
			}
		};
		const rows = transcript("standard");
		const plain = rows.join("\n");
		doesNotMatch(plain, /\[PanCode\]|cache may be cold/u);
		match(plain, /^i interrupt refused: a dispatch is/mu);
		match(plain, /^! auto-compaction failed: the summary/mu, "standard drops the subsystem tag");
		match(plain, /^✗ context overflow persisted after/mu);
		match(plain, /^✓ session saved$/mu);
		for (const row of rows.filter((line) => line.length > 0)) {
			ok(/^[i!✗✓] /u.test(row), `a notice took a second row: ${row}`);
			if (visibleWidth(row) === 40) ok(row.endsWith(GLYPH.ellipsis), `a cut notice ends in an ellipsis: ${row}`);
		}
		for (const row of rows) ok(visibleWidth(row) <= 40, row);
		match(transcript("detailed").join("\n"), /^! \[\/context compact\] auto-compaction/mu, "detailed keeps the tag");
		const compact = transcript("compact").join("\n");
		doesNotMatch(compact, /^[i✓] /mu, "compact suppresses info and success");
		match(compact, /^! auto-compaction failed/mu);
		match(compact, /^✗ context overflow/mu);
	});

	it("hangs a wrapped command reply in the content column beside its mark", () => {
		const blocks: Array<(width: number) => string[]> = [];
		appendNotice(
			"success",
			"[/export] wrote 2301 lines to /tmp/scratchpad/demo-repo/.pancode/exports/1t6ygqmc7kuu-2026-09-23.html",
			{ appendReplayBlock: (block) => blocks.push(block), requestRender() {} },
		);
		const rows = (blocks[0]?.(40) ?? []).map(stripTerminalSequences);
		ok(rows[0]?.startsWith("✓ [/export] wrote 2301 lines"), rows.join("\n"));
		ok(rows.length > 1, rows.join("\n"));
		for (const row of rows.slice(1)) ok(row.startsWith("  "), `continuation left the gutter: ${row}`);
	});

	// The emitter names the source, so a two-sentence bus notice is a titled callout and a
	// one-line event keeps its gutter row at every width.
	it("renders multi-sentence bus notices as titled callouts and leaves one-line events in the gutter", () => {
		const notices = [
			[budgetAlertNotice({ level: "over", currentUsd: 5.12, ceilingUsd: 5 }), "Budget"],
			[
				safetyBlockedNotice({
					tool: "bash",
					actionClass: "execute",
					ruleId: "R1",
					policySource: "safety.yaml",
					reasonCode: "R1",
				}),
				"Safety",
			],
			[
				{
					level: "warn" as const,
					text:
						"Worker scout asks to run bash, which runs a command: autonomy default asks. Approve once, or Esc denies this call. /views dispatch:run-9",
					source: "fleet" as const,
				},
				"Fleet",
			],
			[
				middlewareHookFailedSessionNotice(
					{ kind: "hook_failed", registrationId: "guard", hook: "turn_end", message: "boom" },
					new Set(),
				),
				"Hooks",
			],
		] as const;
		for (const [notice, title] of notices) {
			ok(notice?.source !== undefined, `${title} has an explicit source`);
			const blocks: Array<(width: number) => string[]> = [];
			appendNotice(
				notice.level,
				notice.text,
				{ appendReplayBlock: (block) => blocks.push(block), requestRender() {} },
				notice.source,
			);
			for (const width of [40, 60, 120]) {
				const rows = (blocks[0]?.(width) ?? []).map(stripTerminalSequences);
				match(rows[0] ?? "", new RegExp(`^[!✗] ${title} ─+$`, "u"), rows.join("\n"));
				doesNotMatch(rows.join("\n"), /\[(approval|budget|safety-net|middleware)\]/u);
				for (const row of rows) ok(visibleWidth(row) <= width, row);
			}
		}
		// The formatter writes the capital; display never changes a source's own text.
		const budget = budgetAlertNotice({ level: "over", currentUsd: 5.12, ceilingUsd: 5 });
		ok(budget);
		match(budget.text, /^\[budget\] Session priced spend/u);
		const budgetBlocks: Array<(width: number) => string[]> = [];
		appendNotice(
			budget.level,
			budget.text,
			{ appendReplayBlock: (block) => budgetBlocks.push(block), requestRender() {} },
			budget.source,
		);
		match((budgetBlocks[0]?.(80) ?? []).map(stripTerminalSequences).join("\n"), /^ {2}Session priced spend/mu);
		// A reminder that opens with a command keeps it verbatim; only a memory note is capitalized on display.
		for (const [source, text, shown] of [
			["reminder", "npm run test before claiming done.", "Reminder to the model · npm run test before"],
			["memory", "Memory: you already tried the retry.", "  You already tried"],
		] as const) {
			const commandBlocks: Array<(width: number) => string[]> = [];
			appendNotice("warn", text, { appendReplayBlock: (block) => commandBlocks.push(block), requestRender() {} }, source);
			ok((commandBlocks[0]?.(80) ?? []).map(stripTerminalSequences).join("\n").includes(shown), source);
		}
		const event: Array<(width: number) => string[]> = [];
		appendNotice("warn", "Worker approval request req-1 for scout (run-9) expired; fallback deny applied.", {
			appendReplayBlock: (block) => event.push(block),
			requestRender() {},
		});
		doesNotMatch((event[0]?.(60) ?? []).map(stripTerminalSequences).join("\n"), /─/u);
	});

	it("states guidance middleware attached for the model as one note, never as tool output", () => {
		const listing = {
			toolCallId: "l",
			toolName: "ls",
			args: { path: "." },
			result:
				"README.md\nsrc\n\n[middleware:info] Demo guidance: use the evidence you are gathering to identify one useful next step.\n[middleware:warn] Second note.",
			isError: false,
		};
		const detailed = stripTerminalSequences(renderToolPreview(listing, 100, transcriptDetail("detailed")).join("\n"));
		match(detailed, /│ README\.md\n {2}│ src\n {2}│ note to model · Demo guidance: use the evidence/u);
		match(detailed, /· \+1 more$/u);
		doesNotMatch(detailed, /\[middleware:/u);
		// The full result in /views is what the model read, notes included.
		const full = stripTerminalSequences(renderToolExecution(listing, 100, { unbounded: true }).join("\n"));
		match(full, /\[middleware:info\] Demo guidance/u);
		// Output that only quotes the tag mid-line stays output.
		const quoting = { ...listing, result: 'const warning = "[middleware:warn] " + TEXT;\nexport {}' };
		match(
			stripTerminalSequences(renderToolPreview(quoting, 100, transcriptDetail("detailed")).join("\n")),
			/const warning = "\[middleware:warn\] "/u,
		);
	});

	it("marks a verify that found no check declared as that fact, not as a failure", () => {
		const call = {
			toolCallId: "v",
			toolName: "verify",
			args: { check: "d11" },
			result: {
				content: [{ type: "text", text: "verify: no check named d11. No checks declared is a fact about this workspace." }],
				details: { unresolved: true, noChecksDeclared: true },
			},
			isError: true,
		};
		for (const rows of [renderToolExecution(call, 100), renderToolPreview(call, 100, transcriptDetail("detailed"))]) {
			const text = stripTerminalSequences(rows.join("\n"));
			match(text, /no checks declared/u);
			doesNotMatch(text, /✗|failed/u);
		}
	});

	it("describes a settled notebook edit by its diff, not by its cells argument", () => {
		const edit = {
			toolCallId: "n",
			toolName: "edit",
			args: { path: "eda.ipynb", cells: [{ op: "replace", cell: "c13", source: "print(len(orders))" }] },
			result: {
				content: [{ type: "text", text: "edited eda.ipynb: changed cell 14 (code, id c13)" }],
				details: { diff: "-82 # E3\n+82 print(len(orders))" },
			},
			isError: false,
		};
		const text = stripTerminalSequences(renderToolPreview(edit, 80, transcriptDetail("standard")).join("\n"));
		match(text, /\+82 print\(len\(orders\)\)/u);
		doesNotMatch(text, /cells ›|"op"/u);
	});

	it("hangs a wrapped diff row under its content, past the sign and line number", () => {
		const edit = {
			toolCallId: "e",
			toolName: "edit",
			args: { path: "src/net/retry.js" },
			result: {
				content: [{ type: "text", text: "ok" }],
				details: {
					diff:
						'-24       console.debug("retry " + (attempt + 1) + " after " + Math.round(jitter) + "ms jitter");\n+24       console.debug(formatRetryMessage(attempt + 1, Math.round(jitter), "ms jitter", options));',
				},
			},
			isError: false,
		};
		for (const width of [40, 65]) {
			const rows = renderToolPreview(edit, width, transcriptDetail("standard")).map(stripTerminalSequences).slice(1);
			const removed = rows.findIndex((row) => row.startsWith("  │ -24 "));
			// A continuation keeps its sign and marks the number column, so it never reads as a context line.
			ok(removed >= 0 && rows[removed + 1]?.startsWith("  │ - ↪ "), rows.join("\n"));
			for (const row of rows) ok(visibleWidth(row) <= width, row);
			for (const row of rows.filter((line) => !/^ {2}│ ([-+]24 |… \d+ more lines?)/u.test(line)))
				ok(/^ {2}│ [-+] ↪ \S/u.test(row), `a continuation left the content column: ${row}`);
		}
	});

	it("ends a compact turn with one row: its outcome word and elapsed time, and no spend", () => {
		const view = telemetryViewOf(
			"brief",
			telemetryCall("brief", { turnId: "brief", usage: { input: 10, output: 5 }, usd: null }),
		);
		const panel = createChatPanel({ getOutputStyle: () => "compact", getTelemetry: () => view });
		panel.appendUser("Say hi");
		panel.applyEvent({ type: "agent_start", turnId: "brief" } as never);
		say(panel, "Hi.");
		panel.applyEvent({ type: "agent_end", messages: [assistantMessage("Hi.")] } as never);
		const rows = plainRender(panel, 100).split("\n");
		const ends = rows.filter((row) => row.startsWith(`${GLYPH.ok} `));
		strictEqual(ends.length, 1, rows.join("\n"));
		ok(/^\S+\sDone\s·\s\d[\d.]*(ms|s|m)\b/u.test(ends[0] ?? "") && !/in 10|out 5/u.test(ends[0] ?? ""), ends[0]);
		ok(rows.indexOf(ends[0] ?? "") > rows.findIndex((row) => row.includes("Hi.")), rows.join("\n"));
	});

	it("closes a run split by a worker with exactly one receipt, after the last output", () => {
		for (const style of ["standard", "detailed"] as const) {
			const view = telemetryViewOf(
				"worker-split",
				telemetryCall("worker-split", { turnId: "review", usage: { input: 10, output: 5 }, usd: null }),
			);
			const panel = createChatPanel({ getOutputStyle: () => style, getTelemetry: () => view });
			panel.appendUser("Delegate the review");
			panel.applyEvent({ type: "agent_start", turnId: "review" } as never);
			say(panel, "Dispatching a reviewer.");
			act(panel, "d1", "dispatch", { agent: "reviewer", task: "review" }, "1 task dispatched");
			panel.applyWorkerState(reviewer("a1", "d1", "run-1"));
			say(panel, "The reviewer found nothing.");
			panel.applyEvent({ type: "agent_end", messages: [assistantMessage("The reviewer found nothing.")] } as never);
			const plain = plainRender(panel, 100);
			const receipt = style === "standard" ? /Done/gu : /Done · \S+ · in 10 · out 5/gu;
			strictEqual((plain.match(receipt) ?? []).length, 1, plain);
			ok(plain.lastIndexOf("found nothing") < plain.search(receipt), plain);
		}
	});

	it("ends a turn whose detached workers still run as ended with them running, never as done", () => {
		const view = telemetryViewOf(
			"detached",
			telemetryCall("detached", { turnId: "fanout", usage: { input: 10, output: 5 }, usd: null }),
		);
		const panel = createChatPanel({ getOutputStyle: () => "standard", getTelemetry: () => view });
		panel.appendUser("Fan out the fixes");
		panel.applyEvent({ type: "agent_start", turnId: "fanout" } as never);
		act(panel, "d1", "dispatch", { tasks: ["a", "b"], detach: true }, "2 tasks dispatched");
		for (const id of ["a1", "a2"]) panel.applyWorkerState(child(id, "d1"));
		say(panel, "Two workers are fixing it.");
		panel.applyEvent({ type: "agent_end", messages: [assistantMessage("Two workers are fixing it.")] } as never);
		const plain = plainRender(panel, 100);
		doesNotMatch(plain, /Done/u, plain);
		doesNotMatch(plain, new RegExp(`^${GLYPH.ok} `, "mu"), plain);
		match(plain, /Turn ended · 2 workers running/u, plain);
	});

	it("states the ended turn's own calls, tokens and cost apart from its detached worker's, which settle live (ns:49-50)", () => {
		const main = [1, 2].flatMap(() =>
			telemetryCall("frozen", { turnId: "fanout", usage: { input: 10, output: 5 }, usd: 0.02 }),
		);
		const first = main[0];
		if (!first) throw new Error("fixture call missing");
		const linked = makeTelemetryRecord("run.linked", { runId: "run-a1" }, first.ctx, { t: first.t, mono: 0 });
		const workerCalls = (count: number) =>
			Array.from({ length: count }, () =>
				telemetryCall("frozen", { role: "worker", usage: { input: 3, output: 1 }, usd: 0.01 }).map(
					(record) =>
						({
							...record,
							ctx: { ...record.ctx, runId: "run-a1", agent: { role: "worker", id: "run-a1" } },
						}) as TelemetryRecord,
				),
			).flat();
		const viewWith = (count: number) =>
			telemetryViewOf("frozen", [...main, linked], new Map([["run-a1", workerCalls(count)]]));
		let view = viewWith(1);
		const panel = createChatPanel({ getOutputStyle: () => "standard", getTelemetry: () => view });
		panel.appendUser("Fan out the fix");
		panel.applyEvent({ type: "agent_start", turnId: "fanout" } as never);
		act(panel, "d1", "dispatch", { agent: "coder", task: "a", detach: true }, "1 task dispatched");
		panel.applyWorkerState(child("a1", "d1"));
		say(panel, "A worker is fixing it.");
		panel.applyEvent({ type: "agent_end", messages: [assistantMessage("A worker is fixing it.")] } as never);
		const row = () =>
			plainRender(panel, 160)
				.split("\n")
				.find((line) => line.includes("Turn ended")) ?? "";
		match(row(), / · 2 calls · in 20 · out 10 · \$0\.04 · workers 1 running \$0\.01\b/u, row());
		// The worker goes on calling after the turn ended; the turn's own figures hold and the worker's spend grows.
		view = viewWith(31);
		match(row(), / · 2 calls · in 20 · out 10 · \$0\.04 · workers 1 running \$0\.31\b/u, row());
	});

	it("puts a card that arrives after its dispatch settled under that call, and one from an earlier turn at the tail", () => {
		const panel = createChatPanel({ getOutputStyle: () => "detailed" });
		panel.appendUser("Delegate the review");
		panel.applyEvent({ type: "agent_start" } as never);
		act(panel, "d1", "dispatch", { agent: "reviewer", task: "review the diff", detach: true }, "1 task dispatched");
		act(panel, "d2", "dispatch", { agent: "reviewer", task: "audit the docs", detach: true }, "1 task dispatched");
		appendNotice("info", "a notice between the call and its card", {
			appendReplayBlock: (block) => panel.appendReplayBlock(block),
			requestRender: () => undefined,
		});
		panel.applyWorkerState(reviewer("a1", "d1"));
		say(panel, "The reviewer found nothing.");
		panel.applyEvent({ type: "agent_end", messages: [assistantMessage("The reviewer found nothing.")] } as never);
		const rows = plainRender(panel, 100).split("\n");
		const call = rows.findIndex((row) => row.startsWith(`${GLYPH.workerAgent} delegated`));
		const card = rows.findIndex((row) => row.includes(`${GLYPH.workerAgent} reviewer`));
		const notice = rows.findIndex((row) => row.includes("a notice between the call and its card"));
		ok(call >= 0 && card > call && card < notice, rows.join("\n"));
		// The card states the run, so the call drops its task and its receipt body.
		match(rows[call] ?? "", new RegExp(`^${GLYPH.workerAgent} delegated to reviewer {2,}5ms$`, "u"), rows.join("\n"));
		doesNotMatch(rows.join("\n"), /review the diff/u);
		// A call from an earlier turn keeps its row; a card for it lands at the tail.
		panel.appendUser("Something else");
		panel.applyWorkerState(reviewer("a2", "d2"));
		const later = plainRender(panel, 100).split("\n");
		match(later.join("\n"), /delegated to reviewer: audit the docs/u);
		const lastCard = later.flatMap((row, index) => (row.includes(`${GLYPH.workerAgent} reviewer`) ? [index] : [])).at(-1);
		ok((lastCard ?? -1) > later.indexOf("▌ Something else"), later.join("\n"));
	});

	it("keeps header facts off argument rows, hides settled mutation payloads, and states change facts", () => {
		const policy = transcriptDetail("standard");
		const output = ["one", "two", "three", "four", "five", "six"];
		const bash = renderToolPreview(
			{ toolCallId: "b", toolName: "bash", args: { command: "pnpm test" }, result: output.join("\n"), isError: false },
			80,
			policy,
		).map(stripTerminalSequences);
		match(bash[0] ?? "", /^\$ ran `pnpm test` {2,}6 lines ✓$/u);
		deepStrictEqual(
			bash.slice(1),
			output.map((line) => `  │ ${line}`),
		);
		const edit = {
			toolCallId: "e",
			toolName: "edit",
			args: { path: "src/a.ts", edits: [{ oldText: "OLD_PAYLOAD", newText: "NEW_PAYLOAD" }] },
			result: { content: [{ type: "text", text: "ok" }], details: { diff: "-1 old\n+1 new\n+2 more\n 3 same" } },
			isError: false,
		};
		for (const style of ["compact", "standard", "detailed"] as const) {
			const plain = stripTerminalSequences(renderToolPreview(edit, 80, transcriptDetail(style)).join("\n"));
			match(plain, /edited src\/a\.ts {2,}\+2 -1/u);
			doesNotMatch(plain, /OLD_PAYLOAD|NEW_PAYLOAD/u);
		}
		const formingEdit = {
			toolCallId: edit.toolCallId,
			toolName: edit.toolName,
			args: edit.args,
			phase: "forming" as const,
		};
		match(
			stripTerminalSequences(renderToolPreview(formingEdit, 80, transcriptDetail("detailed")).join("\n")),
			/NEW_PAYLOAD/u,
		);
		match(
			stripTerminalSequences(renderToolPreview(formingEdit, 80, policy).join("\n")),
			/^ {2}│ \+ NEW_PAYLOAD$/mu,
			"a forming edit streams its replacement as + rows",
		);
		doesNotMatch(
			stripTerminalSequences(renderToolPreview(formingEdit, 80, transcriptDetail("compact")).join("\n")),
			/NEW_PAYLOAD/u,
		);
		const failed = stripTerminalSequences(
			renderToolPreview({ ...edit, result: "oldText not found", isError: true }, 80, policy).join("\n"),
		);
		match(failed, /OLD_PAYLOAD/u, "a failed mutation keeps the text that did not match");
	});

	it("names each write phase while its argument preview grows before execution", () => {
		const panel = createChatPanel({ getOutputStyle: () => "standard", now: () => 1_000 });
		const args = (content: string) => ({ path: "example.txt", content });
		const update = (type: "toolcall_delta" | "toolcall_end", content: string) => {
			const block = { type: "toolCall", id: "w", name: "write", arguments: args(content) };
			panel.applyEvent({
				type: "message_update",
				assistantMessageEvent: { type, contentIndex: 0, partial: { content: [block] } },
			} as never);
			return plainRender(panel);
		};
		match(update("toolcall_delta", "alpha"), /receiving arguments[^\n]*1 line[\s\S]*alpha/u);
		match(update("toolcall_delta", "alpha\nbeta"), /receiving arguments[^\n]*2 lines[\s\S]*beta/u);
		match(update("toolcall_end", "alpha\nbeta"), /arguments ready/u);
		panel.applyEvent({ type: "tool_execution_start", toolCallId: "w", toolName: "write", args: args("alpha\nbeta") });
		match(plainRender(panel), /writing example\.txt/u);
	});

	it("hangs a wrapped action row and nests its body in the content column", () => {
		const rows = renderToolPreview(
			{
				toolCallId: "w",
				toolName: "bash",
				args: { command: `echo ${"x".repeat(50)}` },
				result: "line one\nline two",
				isError: true,
			},
			48,
			transcriptDetail("standard"),
		).map(stripTerminalSequences);
		ok(rows[0]?.startsWith(`${GLYPH.classExecute} `), rows.join("\n"));
		ok(rows.length > 2, rows.join("\n"));
		for (const row of rows.slice(1)) ok(row.startsWith("  "), `continuation or body left the gutter: ${row}`);
		ok(
			rows.some((row) => row.startsWith("  │ line one")),
			rows.join("\n"),
		);
	});

	it("states a skill load's identity, who asked for it, and what it is for", () => {
		const load = {
			toolCallId: "s",
			toolName: "context",
			args: { scope: "skills", name: "test-hygiene" },
			result: {
				content: [{ type: "text", text: "# test-hygiene" }],
				details: {
					name: "test-hygiene",
					description: "Keep tests deterministic.",
					activation: "model",
					allowedTools: ["read"],
					drift: "mismatch",
					observation: { shownCount: 1, totalCount: 1, unit: "sections" },
				},
			},
			isError: false,
		};
		const render = (style: OutputStyle) =>
			stripTerminalSequences(renderToolPreview(load, 90, transcriptDetail(style)).join("\n"));
		match(render("compact"), /loaded skill test-hygiene {2,}by model · drifted ✓$/mu);
		const gatewayLoad = {
			...load,
			toolName: "gateway",
			args: { op: "call", capability: "context", args: load.args },
			result: { ...load.result, details: { ...load.result.details, capability: "context" } },
		};
		const viaGateway = stripTerminalSequences(
			renderToolPreview(gatewayLoad, 110, transcriptDetail("standard")).join("\n"),
		);
		match(viaGateway, /loaded skill test-hygiene {2,}by model · drifted/u);
		match(viaGateway, /narrows tools to read/u);
		doesNotMatch(viaGateway, /via gateway/u);
		doesNotMatch(render("compact"), /narrows|Keep tests deterministic|1 section/u);
		// Standard nests the surface the skill declares, then what it is for.
		for (const style of ["standard", "detailed"] as const) {
			match(render(style), /by model · drifted ✓\n {2}│ narrows tools to read\n {2}│ Keep tests deterministic\./u);
			doesNotMatch(render(style).split("\n")[0] ?? "", /narrows/u);
		}
		const excluding = {
			...load,
			result: {
				...load.result,
				details: { ...load.result.details, allowedTools: [], disallowedTools: ["bash", "write"] },
			},
		};
		match(
			stripTerminalSequences(renderToolPreview(excluding, 90, transcriptDetail("standard")).join("\n")),
			/\n {2}│ narrows tools to all but bash, write\n/u,
		);
		// Until it settles, the row says the load is in progress.
		match(
			stripTerminalSequences(renderToolSubline({ toolCallId: "s", toolName: "context", args: load.args }, 90).join("")),
			/loading skill test-hygiene/u,
		);
	});

	it("states a refused skill load as plainly as a load, from the refusal in its details", () => {
		const message =
			'context: skill "tech-spec" requires explicit operator activation with /skill tech-spec; it disables model invocation. Do not retry this load.';
		const refused = (refusal: Record<string, string>) => ({
			toolCallId: "r",
			toolName: "context",
			args: { scope: "skills", name: "tech-spec" },
			result: {
				content: [{ type: "text", text: message }],
				details: { refusal: { subject: "skill", name: "tech-spec", ...refusal } },
			},
			isError: true,
		});
		const cases: Array<[Record<string, string>, string]> = [
			[{ kind: "manual-only" }, "manual-only: /skill tech-spec"],
			[{ kind: "untrusted" }, "untrusted: review it in /hub"],
			[{ kind: "not-imported", source: "claude", scope: "project" }, "not imported: found in claude/project"],
			[{ kind: "not-installed" }, "not installed: /skill tech-spec"],
			[{ kind: "not-ready", scope: "user", state: "disabled" }, "installed but disabled: /hub"],
			[{ kind: "operator-only" }, "only you can load it: /skill tech-spec"],
			[{ kind: "recipe-bound" }, "not declared for this run"],
			[{ kind: "not-requested" }, "not requested this turn"],
			[{ kind: "unknown" }, "unknown skill"],
		];
		for (const [refusal, reason] of cases) {
			for (const style of ["compact", "standard", "detailed"] as const) {
				// One row and no body: the message is the model's instruction and stays in /view.
				const rows = renderToolPreview(refused(refusal), 100, transcriptDetail(style));
				deepStrictEqual(rows.map(stripTerminalSequences), [`§ skill tech-spec not loaded · ${reason} ✗ failed`]);
			}
		}
		// CLI-P56: a skill already in context is a no-op, so its row is neutral, never `not loaded · … ✗`.
		for (const style of ["compact", "standard", "detailed"] as const) {
			const rows = renderToolPreview(refused({ kind: "already-loaded" }), 100, transcriptDetail(style));
			deepStrictEqual(rows.map(stripTerminalSequences), ["§ skill tech-spec already loaded"]);
		}
		const [row] = renderToolPreview(refused({ kind: "manual-only" }), 100, transcriptDetail("standard"));
		ok(row?.includes(pancodeTheme().fg("accent", "/skill tech-spec")), "the move reads in the slash-command accent");
		// Narrow terminals hang the reason in the content column.
		const narrow = renderToolPreview(
			refused({ kind: "not-imported", source: "claude", scope: "project" }),
			40,
			transcriptDetail("standard"),
		).map(stripTerminalSequences);
		ok(narrow.length > 1, narrow.join("\n"));
		for (const line of narrow) ok(visibleWidth(line) <= 40, line);
		for (const line of narrow.slice(1)) ok(line.startsWith("  "), `continuation left the gutter: ${line}`);
		// An error without a refusal is still an ordinary failed load with its message.
		const failed = stripTerminalSequences(
			renderToolPreview({ ...refused({ kind: "manual-only" }), result: message }, 100, transcriptDetail("standard")).join(
				"\n",
			),
		);
		doesNotMatch(failed, /not loaded/u);
		match(failed, /requires explicit operator activation/u);
	});

	it("leads an explicit /skill prompt with the command in the accent token", () => {
		const panel = createChatPanel();
		panel.appendUser("/skill test-hygiene make the test deterministic");
		const [row] = panel.render(80);
		ok(row?.includes(pancodeTheme().style("accent", "/skill test-hygiene", { bold: true })), row);
		strictEqual(stripTerminalSequences(row ?? ""), `${GLYPH.userBar} /skill test-hygiene make the test deterministic`);
	});

	it("shows a running worker's latest action on one Detailed telemetry row", () => {
		const entry = {
			...workerCard("run-2"),
			agentId: "scout",
			pending: true,
			progress: {
				revision: 1,
				phase: "tool",
				tailText: "",
				droppedLines: 0,
				droppedBytes: 0,
				currentAction: { tool: "grep", descriptor: { verb: "searching", object: "retry(" } },
				recentActions: [{ tool: "read", descriptor: { verb: "read", object: "a.ts" } }],
				toolNames: ["grep", "read"],
				settled: false,
			},
		} as unknown as WorkerEntryState;
		const render = (style: OutputStyle) =>
			renderWorkerEntryLines(entry, 80, { detail: transcriptDetail(style) })
				.map(stripTerminalSequences)
				.join("\n");
		// The row states the live call; detailed adds one telemetry row: route, calls, tokens and the last call.
		for (const style of ["compact", "standard", "detailed"] as const) {
			match(render(style), /^● ◇ scout +searching retry\(/u);
		}
		strictEqual(render("compact").split("\n").length, 1);
		strictEqual(render("standard").split("\n").length, 1);
		strictEqual(render("detailed").split("\n").length, 2);
		match(render("detailed"), /\n {2}│ node-a · m · last: read a\.ts$/u);
		doesNotMatch(render("standard"), /last: read/u);
		doesNotMatch(render("detailed"), /state |\?/u);
		doesNotMatch(render("compact"), /last:/u);
		ok(entry.progress);
		entry.toolCallLimit = 150;
		entry.progress = { ...entry.progress, toolCalls: 12, processedTokens: 1200 };
		match(render("detailed"), /node-a · m · 12 calls · last: read a\.ts/u);
		const unknownRoute = { ...entry, runtime: { kind: "acp" as const } };
		delete unknownRoute.toolCallLimit;
		const partial = renderWorkerEntryLines(unknownRoute, 80, { detail: transcriptDetail("detailed") });
		match(stripTerminalSequences(partial[1] ?? ""), /^ {2}│ 12 calls · last: read a\.ts/u);
		doesNotMatch(partial.map(stripTerminalSequences).join("\n"), /unknown|\?|\/150/u);
	});

	it("lists a settled card's calls oldest first in the past tense, and a running card's last call alone", () => {
		const recentActions = [
			{ tool: "limitation" },
			{ tool: "read", descriptor: { verb: "reading", object: "docs/retry.md" } },
			{ tool: "grep", descriptor: { verb: "searching", object: "retry|options" } },
			{ tool: "git", descriptor: { verb: "git" } },
		];
		const entry = (pending: boolean) =>
			({
				...workerCard("run-3"),
				origin: "agent",
				agentId: "scout",
				text: "Found it.",
				tools: ["git", "grep", "read", "limitation"],
				pending,
				...(pending ? {} : { result: { outcome: "succeeded", durationMs: 9_000, toolCalls: 4 } }),
				progress: {
					revision: 1,
					phase: "tool",
					tailText: "",
					droppedLines: 0,
					droppedBytes: 0,
					currentAction: pending ? { tool: "bash", descriptor: { verb: "running", object: "npm test" } } : null,
					recentActions,
					toolNames: ["git", "grep", "read", "limitation"],
					settled: !pending,
				},
			}) as unknown as WorkerEntryState;
		const trail = (pending: boolean) =>
			renderWorkerEntryLines(entry(pending), 80, { detail: transcriptDetail("detailed") })
				.map(stripTerminalSequences)
				.filter((row) => row.startsWith(`  │ ${GLYPH.phaseTool}`));
		// Detailed keeps three trail rows: the last calls, oldest first, then how many came before them.
		deepStrictEqual(trail(false), [
			`  │ ${GLYPH.phaseTool} read docs/retry.md`,
			`  │ ${GLYPH.phaseTool} limitation`,
			`  │ ${GLYPH.phaseTool} … 2 earlier calls · /views dispatch:run-3`,
		]);
		deepStrictEqual(trail(true), []);
		const live = stripTerminalSequences(
			renderWorkerEntryLines(entry(true), 80, { detail: transcriptDetail("detailed") }).join("\n"),
		);
		match(live, /^● ◆ scout +running npm test/u);
		match(live, /\n {2}│ node-a · m · last: limitation$/u);
	});

	it("states a run of one repeated call once, counted, and marks a call object the safety layer cut", () => {
		const evidence = { tool: "gateway", descriptor: { verb: "gateway", object: "evidence" } };
		const entry = {
			...workerCard("run-5"),
			tools: ["gateway", "read"],
			result: { outcome: "succeeded", durationMs: 9_000, toolCalls: 5 },
			// Newest first, as the worker progress fold keeps them.
			recentActions: [
				evidence,
				evidence,
				evidence,
				{ tool: "read", descriptor: { verb: "reading", object: "docs/a-long-name", truncated: true } },
			],
		} as unknown as WorkerEntryState;
		const trail = renderWorkerEntryLines(entry, 80, { detail: transcriptDetail("detailed") })
			.map(stripTerminalSequences)
			.filter((row) => row.startsWith(`  │ ${GLYPH.phaseTool}`));
		deepStrictEqual(trail, [
			`  │ ${GLYPH.phaseTool} read docs/a-long-name${GLYPH.ellipsis}`,
			`  │ ${GLYPH.phaseTool} used evidence ${GLYPH.times}3`,
			`  │ ${GLYPH.phaseTool} … 1 earlier call · /views dispatch:run-5`,
		]);
	});

	it("inspects a card in /views and /export as the Detailed card states it, with the answer whole and raw", () => {
		const answer = `{"verdict":"pass","checks":[{"name":"docs match","passed":true,"evidence":"${"read both files. ".repeat(40)}"}]}`;
		const entry = {
			...workerCard("run-4"),
			text: answer,
			tools: ["read"],
			contextTokens: 3_164,
			result: { outcome: "succeeded", durationMs: 8_200, toolCalls: 1, tokenCount: 19_100, contract: "pass" },
			progress: {
				revision: 1,
				phase: "writing",
				tailText: "",
				droppedLines: 0,
				droppedBytes: 0,
				currentAction: null,
				recentActions: [{ tool: "read", descriptor: { verb: "reading", object: "docs/retry.md" } }],
				toolNames: ["read"],
				settled: true,
			},
		} as unknown as WorkerEntryState;
		const detailed = renderWorkerEntryLines(entry, 80, { detail: transcriptDetail("detailed") }).map(
			stripTerminalSequences,
		);
		const inspected = renderWorkerEntryLines(entry, 80, { unbounded: true }).map(stripTerminalSequences);
		// The same run row, facts, trail and record, in the same words.
		strictEqual(inspected[0], detailed[0]);
		strictEqual(inspected[0], "! ◇ verifier         unverified");
		strictEqual(inspected[1], "  │ validation unknown · 1 call · contract pass");
		strictEqual(detailed[1], "  │ validation unknown · 1 call");
		ok(
			detailed.slice(3).some((row) => /verdict/u.test(row)),
			detailed.join("\n"),
		);
		for (const row of detailed.filter((line) => /│ (▹|node-a )/u.test(line))) ok(inspected.includes(row), row);
		doesNotMatch(inspected.join("\n"), /└|\btok\b|… \d+ rows/u);
		// The answer is whole and as the run returned it.
		const body = inspected
			.map((row) => row.replace(/^ {2}│ /u, ""))
			.join(" ")
			.replace(/\s+/gu, " ");
		match(body, /\{"verdict":"pass","checks":/u);
		strictEqual(body.split("read both files.").length - 1, 40, body);
		match(detailed.join("\n"), /… \d+ rows · \/view/u, "the transcript bounds what inspection shows whole");
	});
});

describe("tool classes", () => {
	const text = (body: string, details: Record<string, unknown> = {}) => ({
		content: [{ type: "text", text: body }],
		details,
	});
	const settled = (toolName: string, args: unknown, result: unknown, extra: Partial<ToolExecutionFinished> = {}) =>
		({
			toolCallId: `${toolName}-1`,
			toolName,
			args,
			result,
			isError: false,
			durationMs: 42,
			...extra,
		}) as ToolExecutionFinished;
	const rows = (call: Parameters<typeof renderToolPreview>[0], style: OutputStyle = "standard", width = 100) =>
		renderToolPreview(call, width, transcriptDetail(style)).map(stripTerminalSequences);

	it("marks each class in the gutter, running rows progressive and settled rows past tense", () => {
		const cases: Array<[string, Record<string, unknown>, string, string, string]> = [
			["read", { path: "a.ts" }, GLYPH.toolHeader, "reading a.ts", "read a.ts"],
			["grep", { pattern: "needle" }, GLYPH.toolHeader, "searching for `needle`", "searched for `needle`"],
			["context", { scope: "docs", query: "q" }, GLYPH.classKnowledge, "consulting docs", "consulted docs"],
			["edit", { path: "a.ts" }, GLYPH.classMutate, "editing a.ts", "edited a.ts"],
			["write", { path: "a.ts" }, GLYPH.classMutate, "writing a.ts", "wrote a.ts"],
			["bash", { command: "ls" }, GLYPH.classExecute, "running `ls`", "ran `ls`"],
			[
				"web_fetch",
				{ url: "https://example.com/a" },
				GLYPH.classNetwork,
				"fetching example.com/a",
				"fetched example.com/a",
			],
			["dispatch", { agent: "scout", task: "map" }, GLYPH.workerAgent, "delegating to scout", "delegated to scout"],
			// The docked card states the waiting question, so the running row keeps its head alone.
			["ask_user", { questions: [{ question: "Keep it?" }] }, GLYPH.classInteraction, "asking", "asked Keep it?"],
			[
				"mcp_github__search_issues",
				{},
				GLYPH.classExternal,
				"calling github › search_issues",
				"called github › search_issues",
			],
		];
		for (const [toolName, args, mark, running, done] of cases) {
			const live = renderToolSubline({ toolCallId: toolName, toolName, args }, 100).map(stripTerminalSequences);
			ok(live[0]?.startsWith(`${mark} ${running}`), `${toolName} running: ${live[0]}`);
			const row = renderToolSubline(settled(toolName, args, text("ok")), 100).map(stripTerminalSequences);
			ok(row[0]?.startsWith(`${mark} ${done}`), `${toolName} settled: ${row[0]}`);
		}
	});

	it("names the operation a call performs and what it acts on", () => {
		const head = (toolName: string, args: Record<string, unknown>) =>
			stripTerminalSequences(renderToolSubline(settled(toolName, args, text("ok")), 200)[0] ?? "");
		const cases: Array<[string, Record<string, unknown>, string]> = [
			["steer", { run_id: "r1", action: "cancel" }, `${GLYPH.workerAgent} canceled run r1`],
			["monitor", { mode: "wait", run_id: "r1" }, `${GLYPH.workerAgent} waited on run r1`],
			["monitor", { mode: "collect", batch_id: "b7" }, `${GLYPH.workerAgent} collected batch b7`],
			["dispatch", { list: true }, `${GLYPH.workerAgent} listed fleet agents`],
			[
				"dispatch",
				{ mode: "council", roster: "design", task: "Own the clock?" },
				`${GLYPH.workerAgent} delegated a council of design: Own the clock?`,
			],
			[
				"dispatch",
				{ tasks: ["a", "b", "c"], mode: "pipeline", detach: true },
				`${GLYPH.workerAgent} delegated 3 tasks as a pipeline`,
			],
			["data", { op: "select", path: "runs.csv", limit: 5 }, `${GLYPH.toolHeader} selected from runs.csv`],
			[
				"web_fetch",
				{ url: "https://api.example.com/v1/items", method: "POST" },
				`${GLYPH.classNetwork} sent api.example.com/v1/items`,
			],
			["verify", {}, `${GLYPH.classExecute} listed checks`],
			["git", { op: "diff", path: "src/a.ts", cached: true }, `${GLYPH.classExecute} ran git diff src/a.ts`],
			[
				"run_script",
				{ interpreter: "python3", script: "probe.py", args: ["--n", "5"] },
				`${GLYPH.classExecute} ran \`python3 probe.py --n 5\``,
			],
			[
				"ledger",
				{ action: "post", kind: "finding", path: "src/a.ts", line: 12 },
				`${GLYPH.classKnowledge} consulted ledger post finding src/a.ts:12`,
			],
			["context", { scope: "skills", query: "profiling" }, `${GLYPH.classKnowledge} consulted skills \`profiling\``],
			["grep", { pattern: "x", ignore_case: true }, `${GLYPH.toolHeader} searched for \`x\``],
			[
				"artifact",
				{ kind: "plan", title: "Retry design", path: "docs/plan.md", content: "…" },
				`${GLYPH.classMutate} wrote plan "Retry design" to docs/plan.md`,
			],
		];
		for (const [toolName, args, expected] of cases) strictEqual(head(toolName, args), `${expected} ✓ · 42ms`, toolName);
	});

	it("never marks a monitor wait or collect that timed out as a success", () => {
		for (const args of [
			{ mode: "wait", run_id: "r1" },
			{ mode: "collect", batch_id: "b7" },
		]) {
			const call = settled("monitor", args, text("wait timed out after 30000ms", { mode: args.mode, timedOut: true }));
			const head = stripTerminalSequences(renderToolSubline(call, 200)[0] ?? "");
			doesNotMatch(head, /✓/u, head);
			ok(head.endsWith(` · timed out ${GLYPH.warn} · 42ms`), head);
		}
	});

	it("does not repeat a monitor run id at the start of its result preview", () => {
		const call = settled("monitor", { run_id: "k2m9x4" }, text("k2m9x4 · completed · 7 tool calls"));
		const preview = rows(call, "detailed").join("\n");
		match(preview, /checked run k2m9x4/u);
		match(preview, /│ completed · 7 tool calls/u);
		doesNotMatch(preview, /│ k2m9x4 · completed/u);
		const inspected = renderToolExecution(call, 100, { unbounded: true }).map(stripTerminalSequences).join("\n");
		match(inspected, /k2m9x4 · completed · 7 tool calls/u, "inspection retains the model-facing result");
	});

	it("gives a running row the live mark and elapsed, never the verb twice", () => {
		const live = renderToolSubline(
			{ toolCallId: "b", toolName: "bash", args: { command: "sleep 5" }, elapsedMs: 1_200 },
			100,
		);
		strictEqual(
			stripTerminalSequences(live.join("\n")),
			`${GLYPH.classExecute} running \`sleep 5\` ${GLYPH.running} 1.2s`,
		);
	});

	it("states a failed command's exit once and keeps its output without the status line", () => {
		const failed = rows(
			settled(
				"bash",
				{ command: "pnpm run lint" },
				text("src/a.ts:1:1 lint/style/useTemplate prefer a template\n\nCommand exited with code 1"),
				{ isError: true, durationMs: 4_100 },
			),
		);
		match(failed[0] ?? "", new RegExp(`^\\${GLYPH.classExecute} ran \`pnpm run lint\` {2,}exit 1 · 4\\.1s ✗$`, "u"));
		strictEqual(failed.join("\n").match(/exit 1|exited with code|command failed/gu)?.length, 1, failed.join("\n"));
		match(failed.join("\n"), /│ src\/a\.ts:1:1 lint\/style\/useTemplate/u);
		// The main agent's error path delivers only text; a status that carries the diagnosis keeps it.
		const missing = rows(
			settled("bash", { command: "pnpm lint" }, text("bash: command failed (exit 127): pnpm: not found"), {
				isError: true,
			}),
		);
		match(missing[0] ?? "", / {2,}exit 127 ✗$/u);
		deepStrictEqual(missing.slice(1), ["  │ pnpm: not found"]);
		// A silent command's status says only the exit again, and its size is the status text's, not output's.
		const silent = rows(
			settled(
				"bash",
				{ command: "node -e 'process.exit(3)'" },
				text("bash: command failed (exit 3): command exited with code 3", {
					exitCode: 3,
					outputBytes: 0,
					resultSize: { bytes: 57, shownBytes: 57 },
				}),
				{ isError: true, durationMs: 73 },
			),
		);
		strictEqual(silent.length, 1);
		match(
			silent[0] ?? "",
			new RegExp(`^\\${GLYPH.classExecute} ran \`node -e 'process\\.exit\\(3\\)'\` {2,}exit 3 ✗$`, "u"),
		);
	});

	it("states an exit code only when the result carries one", () => {
		const unknown = rows(settled("deploy_preview", { stage: "staging" }, text("deployed"), { actionClass: "execute" }));
		ok(unknown[0]?.startsWith(`${GLYPH.classExecute} ran deploy_preview`), unknown[0]);
		doesNotMatch(unknown[0] ?? "", /stage/u, "an argument the row does not consume leaves the header");
		doesNotMatch(unknown[0] ?? "", /exit/u);
	});

	it("keeps a failed edit's error once, in its body, beside the text that did not match", () => {
		const failed = rows(
			settled(
				"edit",
				{ path: "src/a.ts", edits: [{ oldText: "OLD", newText: "NEW" }] },
				text("edit: oldText not found in src/a.ts."),
				{ isError: true },
			),
		);
		match(failed[0] ?? "", new RegExp(`^${GLYPH.classMutate} edit failed src/a\\.ts {2,}✗ failed$`, "u"));
		deepStrictEqual(failed.slice(1), [
			"  │ oldText › OLD",
			"  │ newText › NEW",
			"  │ edit: oldText not found in src/a.ts.",
		]);
		const failedTask = rows(
			settled("tasks", { action: "done", id: "t1", summary: "x" }, text('tasks: unknown key "summary"; use note'), {
				isError: true,
			}),
		);
		match(failedTask[0] ?? "", /completing task t1 {2,}✗ failed$/u);
	});

	it("names a web row's host and path tail, never the whole URL, and states its format once", () => {
		const fetched = rows(
			settled(
				"web_fetch",
				{ url: "https://nodejs.org/api/globals.html#abortsignaltimeoutdelay", format: "markdown" },
				text("## AbortSignal", { status: 200, format: "markdown", bytesRead: 12_431 }),
			),
		);
		strictEqual(fetched.length, 1);
		match(
			fetched[0] ?? "",
			new RegExp(`^${GLYPH.classNetwork} fetched nodejs\\.org/api/globals\\.html {2,}200 · markdown · 12\\.1KB ✓$`, "u"),
		);
		const issue = settled("web_fetch", { url: "https://github.com/PanStudio/pancode/issues/412" }, text("# issue"));
		match(rows(issue, "standard", 100)[0] ?? "", /fetched github\.com\/PanStudio\/pancode\/issues\/412 {2,}✓$/u);
		// At 40 columns the label shortens to the path tail instead of splitting mid-token.
		const narrow = rows(issue, "standard", 40);
		match(narrow.join("\n"), /github\.com\/…\/(?:issues\/)?412/u);
		ok(
			narrow.every((row) => !/https?:/u.test(row) && visibleWidth(row) <= 40),
			narrow.join("\n"),
		);
	});

	it("reads a gateway or MCP call as its capability, with no op, capability or args rows", () => {
		for (const style of ["compact", "standard", "detailed"] as const) {
			const mcp = rows(
				settled(
					"gateway",
					{ op: "call", capability: "mcp_github__search_issues", args: { query: "flaky retry test", state: "open" } },
					text("#412", { capability: "mcp_github__search_issues" }),
				),
				style,
			);
			match(
				mcp[0] ?? "",
				new RegExp(
					`^${GLYPH.classExternal} called github › search_issues {2,}✓${style === "detailed" ? " · 42ms" : ""}$`,
					"u",
				),
			);
			doesNotMatch(mcp.join("\n"), /op ›|capability ›|args ›/u);
			const builtin = rows(
				settled(
					"gateway",
					{ op: "call", capability: "web_fetch", args: { url: "https://github.com/PanStudio/pancode/issues/412" } },
					text("# issue", { capability: "web_fetch", status: 200 }),
				),
				style,
			);
			match(builtin[0] ?? "", new RegExp(`^${GLYPH.classNetwork} fetched github\\.com/.* {2,}200`, "u"));
			const find = rows(
				settled("gateway", { op: "find", query: "github issues" }, text("…", { op: "find", count: 3, total: 7 })),
				style,
			);
			match(
				find[0] ?? "",
				new RegExp(
					`^${GLYPH.classExternal} searched capabilities for \`github issues\` {2,}3 of 7 found ✓${style === "detailed" ? " · 42ms" : ""}$`,
					"u",
				),
			);
		}
	});

	it("reads an extension tool as server › tool with its scalar arguments inline", () => {
		const row = rows(settled("extension_hpc__queue_status", { partition: "gpu" }, text("gpu: 3 pending")));
		match(row.join("\n"), new RegExp(`^${GLYPH.classExternal} called hpc › queue_status {2,}✓$`, "u"));
	});

	it("reads an operator question as question → answer and never renders the model's copy", () => {
		const interview = (answers: unknown[], decisions: unknown[] = []) =>
			text('ask_user result: answered\n\n{ "interview": {} }', { interview: {}, answers, decisions });
		for (const style of ["compact", "standard", "detailed"] as const) {
			const one = rows(
				settled(
					"ask_user",
					{ questions: [{ question: "Keep it deprecated?", options: [{ label: "Yes" }, { label: "No" }] }] },
					interview([{ question: "Keep it deprecated?", answer: "Yes" }]),
				),
				style,
			);
			strictEqual(one.length, 1);
			match(
				one[0] ?? "",
				new RegExp(
					`^\\${GLYPH.classInteraction} asked Keep it deprecated\\? → Yes {2,}✓${style === "detailed" ? " · 42ms" : ""}$`,
					"u",
				),
			);
			const round = rows(
				settled(
					"ask_user",
					{ questions: [{ question: "Jitter?" }, { question: "Alias?" }] },
					interview([
						{ question: "Jitter?", answer: "50" },
						{ question: "Alias?", answer: "Yes" },
					]),
				),
				style,
			);
			match(
				round[0] ?? "",
				new RegExp(`^\\${GLYPH.classInteraction} asked 2 questions {2,}✓${style === "detailed" ? " · 42ms" : ""}$`, "u"),
			);
			deepStrictEqual(round.slice(1), ["  │ Jitter? → 50", "  │ Alias? → Yes"]);
			const complete = rows(
				settled(
					"ask_user",
					{ action: "complete", decisions: [{ key: "jitter_ms", value: "50", label: "Jitter" }], summary: "Jitter 50." },
					interview([], [{ key: "jitter_ms", value: "50", label: "Jitter" }]),
				),
				style,
			);
			match(
				complete[0] ?? "",
				new RegExp(
					`^\\${GLYPH.classInteraction} completed the interview {2,}✓${style === "detailed" ? " · 42ms" : ""}$`,
					"u",
				),
			);
			deepStrictEqual(complete.slice(1), ["  │ Jitter → 50"]);
		}
	});

	it("states evidence and run_script calls on their rows instead of as JSON", () => {
		match(
			rows(settled("evidence", { mode: "list" }, text("{}"))).join("\n"),
			new RegExp(`^${GLYPH.classKnowledge} consulted evidence list {2,}✓$`, "u"),
		);
		const scriptRows = rows(
			settled("run_script", { script: "scripts/check-flaky.ts", args: ["--runs", "50"] }, text("50/50", { exitCode: 0 })),
		);
		match(
			scriptRows[0] ?? "",
			new RegExp(`^\\${GLYPH.classExecute} ran \`scripts/check-flaky\\.ts --runs 50\` {2,}exit 0 ✓$`, "u"),
		);
		deepStrictEqual(scriptRows.slice(1), ["  │ 50/50"]);
	});

	it("summarizes dispatch intent and omits an empty intent", () => {
		const call = {
			toolCallId: "d",
			toolName: "dispatch",
			args: { agent: "scout", task: "map", intent: { read_roots: [], write_roots: [], expected_outputs: [] } },
		};
		const empty = rows(call, "standard", 100).join("\n");
		doesNotMatch(empty, /intent|read_roots/u);
		const summary = rows(
			{
				...call,
				args: { ...call.args, intent: { write_roots: ["a", "b", "c", "d"], verification: [{ check: "test" }] } },
			},
			"standard",
			100,
		).join("\n");
		match(summary, /intent › write: a, b, c \(\+1\); checks: test/u);
		doesNotMatch(summary, /write_roots|"check"/u);
	});

	it("repeats under a row only the argument the row had to cut", () => {
		const task = "List every call site of retry() and the options each one passes to it.";
		const body = rows({ toolCallId: "d", toolName: "dispatch", args: { agent: "scout", task } }, "standard", 80);
		match(body[0] ?? "", /delegating to scout: List every call site/u);
		deepStrictEqual(
			body
				.slice(1)
				.join(" ")
				.replace(/\s*│\s*/gu, " ")
				.trim(),
			`task › ${task}`,
		);
		const fits = rows({ toolCallId: "d", toolName: "dispatch", args: { agent: "scout", task } }, "standard", 200);
		strictEqual(fits.length, 1, fits.join("\n"));
		// A multiline command is flattened on its row, so its body states it whole.
		const call = { toolCallId: "b", toolName: "bash", args: { command: "cd src\nls" } };
		const command = ["  │ command › cd src", "  │   ls"];
		deepStrictEqual(rows(call, "standard", 100).slice(1), command);
		const done = { ...call, result: "file.ts", isError: false };
		deepStrictEqual(rows(done, "standard", 100).slice(1), ["  │ full command · /views", "  │ file.ts"]);
		deepStrictEqual(rows({ ...done, isError: true }, "standard", 100).slice(1, 3), command);
		deepStrictEqual(rows(done, "detailed", 100).slice(1, 3), command);
	});

	it("points an offloaded result at /views instead of printing its scratch path", () => {
		const offloadPath = `/home/operator/.local/state/pancode/scratch/1t6ygq/${"a".repeat(64)}.txt`;
		const fetched = {
			toolCallId: "f",
			toolName: "web_fetch",
			args: { url: "https://nodejs.org/api/test.html", format: "markdown" },
			result: {
				content: [{ type: "text", text: "# Test runner" }],
				details: { status: 200, format: "markdown", resultSize: { truncated: true, offloadPath } },
			},
			isError: false,
			durationMs: 377,
		};
		for (const style of ["compact", "standard", "detailed"] as const) {
			const rows = renderToolPreview(fetched, 100, transcriptDetail(style)).map(stripTerminalSequences);
			match(rows[0] ?? "", /· full output · \/views$/u, style);
			doesNotMatch(rows.join("\n"), /scratch\/1t6ygq|a{64}/u);
		}
		// The full body in /views states where the rest is.
		match(
			stripTerminalSequences(renderToolExecution(fetched, 140, { unbounded: true }).join("\n")),
			new RegExp(`full output {2}${offloadPath.replaceAll(".", "\\.")}`, "u"),
		);
	});

	it("states the command a bash call ran, not a cd into the workspace it already runs in", () => {
		const cwd = process.cwd();
		const rows = (args: Record<string, unknown>, result: unknown = "ok", isError = false) =>
			renderToolPreview({ toolCallId: "b", toolName: "bash", args, result, isError }, 100, transcriptDetail("standard"))
				.map(stripTerminalSequences)
				// A settled check sits alone on the row's right rail.
				.map((row) => row.replace(/ {2,}✓$/u, " ✓"));
		deepStrictEqual(rows({ command: `cd ${cwd} && npm test 2>&1`, timeout_ms: 30_000 }), [
			"$ ran `npm test 2>&1` ✓",
			"  │ ok",
		]);
		deepStrictEqual(rows({ command: `cd "${cwd}"; npm run lint` }), ["$ ran `npm run lint` ✓", "  │ ok"]);
		// A cd into a subdirectory, or an explicit cwd, is where the command ran.
		deepStrictEqual(rows({ command: `cd ${cwd}/src && ls` }), ["$ ran `ls` in src ✓", "  │ ok"]);
		deepStrictEqual(rows({ command: "npm test", cwd: `${cwd}/tests` }), ["$ ran `npm test` in tests ✓", "  │ ok"]);
		// A cd anywhere else is part of what ran.
		deepStrictEqual(rows({ command: "cd /etc && cat hosts" }), ["$ ran `cd /etc && cat hosts` ✓", "  │ ok"]);
		// A command too long for its row is cut with the ellipsis glyph, never three dots.
		const long = rows({ command: `node scripts/${"x".repeat(200)}.js --flag` });
		match(long[0] ?? "", /^\$ ran `node scripts\/x+…` ✓$/u);
		// A timeout the command hit is the fact; one it stayed under is not stated.
		const timedOut = rows(
			{ command: "npm test", timeout_ms: 30_000 },
			{ content: [{ type: "text", text: "bash: command timed out after 30000ms" }], details: { timedOut: true } },
			true,
		);
		match(timedOut[0] ?? "", /^\$ ran `npm test` {2,}timed out after 30s ✗/u);
		// An idle stop states the idle figure, never the timeout budget it stopped short of (FX-40). The status is the
		// text bash writes for an idle stop; the row states it, so the body does not repeat it.
		const idleStatus =
			"bash: this command printed nothing and used no CPU for 20 s and was stopped as idle (safety.limits.bashIdleTimeoutMs), before the 650 s timeout ran out. The bash tool still works; the next call runs normally. Validation did not finish. Narrow the test selection or enable verbose test names before another bounded run.";
		const idleResult = (details?: Record<string, unknown>) => ({
			content: [{ type: "text", text: `> jest\n\n${idleStatus}` }],
			...(details !== undefined ? { details } : {}),
		});
		const idleDetails = { timedOut: true, timedOutBy: "idle", idleMs: 20_000 };
		const idled = rows({ command: "npm test", timeout_ms: 650_000 }, idleResult(idleDetails), true);
		match(idled[0] ?? "", /^\$ ran `npm test` {2,}stopped idle after 20s ✗/u);
		doesNotMatch(idled[0] ?? "", /timed out/u);
		match(idled.join("\n"), /> jest/u);
		doesNotMatch(idled.slice(1).join("\n"), /stopped as idle|timeout ran out|bash tool still works/u);
		// The full body's output facts say the same, never "timed out".
		const idleBody = stripTerminalSequences(
			renderToolExecution(
				{
					toolCallId: "b",
					toolName: "bash",
					args: { command: "npm test", timeout_ms: 650_000 },
					result: idleResult(idleDetails),
					isError: true,
				},
				140,
				{ unbounded: true },
			).join("\n"),
		);
		match(idleBody, /output · .*stopped idle/u);
		doesNotMatch(idleBody, /timed out/u);
		// A missing or zero idle figure, or details a bridge dropped, still read as an idle stop.
		for (const details of [
			{ timedOut: true, timedOutBy: "idle" },
			{ timedOut: true, timedOutBy: "idle", idleMs: 0 },
			undefined,
		]) {
			const bare = rows({ command: "npm test", timeout_ms: 650_000 }, idleResult(details), true);
			match(bare[0] ?? "", /^\$ ran `npm test` {2,}stopped idle ✗/u, JSON.stringify(details));
			doesNotMatch(bare.join("\n"), /timed out|stopped as idle/u, JSON.stringify(details));
		}
		// timedOutBy idle on a result that did not time out is no idle stop.
		const notIdle = rows(
			{ command: "npm test" },
			{ content: [{ type: "text", text: "ok" }], details: { timedOutBy: "idle" } },
		);
		deepStrictEqual(notIdle, ["$ ran `npm test` ✓", "  │ ok"]);
	});

	it("keeps every character of a command the full body echoes, a lone & included", () => {
		for (const command of ["npm test 2>&1 | tail -5", "sleep 5 & wait", "make >out.log 2>&1 && echo ok"]) {
			const body = renderToolExecution(
				{ toolCallId: "b", toolName: "bash", args: { command }, result: "done", isError: false },
				160,
				{ unbounded: true },
			)
				.map(stripTerminalSequences)
				.join("\n");
			ok(body.includes(`$ ${command}`), body);
		}
	});

	it("states on the folded browser row a host the session's grant refused, with the grant that admits it", () => {
		const grant = 'browser open with allow_hosts ["cdn.example.com"]';
		const folded = renderToolExecution(
			{
				toolCallId: "w",
				toolName: "browser",
				args: { op: "run", page: "p1", script: "await page.reload()" },
				result: {
					content: [{ type: "text", text: `browser run page p1\nblocked: cdn.example.com not granted; to admit: ${grant}` }],
					details: { op: "run", blockedHosts: ["cdn.example.com"], blockedGrant: grant },
				},
				isError: false,
			},
			240,
		)
			.map(stripTerminalSequences)
			.join("\n");
		match(
			folded.split("\n")[0] ?? "",
			/blocked cdn\.example\.com; to admit: browser open with allow_hosts \["cdn\.example\.com"\]/u,
		);
	});

	it("states the operator's local command as not sent to the model once", () => {
		for (const running of [true, false]) {
			const plain = renderBashTranscriptExecution(
				{ command: "cat notes.txt", output: "notes", running, exitCode: 0, excludeFromContext: true },
				100,
			)
				.map(stripTerminalSequences)
				.join("\n");
			strictEqual(plain.match(/not sent to model/gu)?.length, 1, plain);
			doesNotMatch(plain, /context/u);
		}
	});

	it("counts a listing's entries and never its bytes, while a read keeps the size it returned", () => {
		// The ls tool's own observation: a count of entries and the bytes of the listing text.
		const listing = text("a.ts\nb.ts\nsrc/\ntests/\nREADME.md\npackage.json\n.git/", {
			observation: { unit: "entries", shownCount: 7, totalCount: 7, shownBytes: 55, totalBytes: 55 },
		});
		const listed = rows(settled("ls", {}, listing));
		strictEqual(listed.length, 1);
		match(listed[0] ?? "", new RegExp(`^${GLYPH.toolHeader} listed workspace {2,}7 entries ✓$`, "u"));
		const read = text("x", {
			observation: { unit: "lines", shownCount: 40, totalCount: 120, shownBytes: 1_434, totalBytes: 4_403 },
		});
		const readRows = rows(settled("read", { path: "src/net/retry.ts" }, read));
		strictEqual(readRows.length, 1);
		match(
			readRows[0] ?? "",
			new RegExp(`^${GLYPH.toolHeader} read src/net/retry\\.ts {2,}lines 1-40 of 120 · 1\\.4KB of 4\\.3KB ✓$`, "u"),
		);
	});

	it("wraps a narrow row of facts between the facts, never inside one, on rows, cards and receipts", () => {
		const output = Array.from({ length: 18 }, (_, index) => `line ${index}`).join("\n");
		const command = "npm test -- --test-reporter spec --test-concurrency 1 --test-timeout 60000";
		const card = {
			...workerCard("run-6"),
			contextTokens: 3_164,
			result: { outcome: "succeeded", durationMs: 8_200, toolCalls: 6, tokenCount: 19_100 },
		} as unknown as WorkerEntryState;
		const usage = { input: 47_200, output: 465, cacheRead: 0, cacheWrite: 0, reasoning: 138, totalTokens: 47_665 };
		const call = () =>
			telemetryCall("narrow-row", { turnId: "q", usage: { ...usage, totalTokens: undefined } as never, usd: null });
		const view = telemetryViewOf("narrow-row", [...call(), ...call()]);
		const panel = createChatPanel({ getOutputStyle: () => "detailed", getTelemetry: () => view });
		const message = { role: "assistant", content: [{ type: "text", text: "Done." }], usage, stopReason: "stop" };
		panel.appendUser("Q");
		panel.applyEvent({ type: "agent_start", turnId: "q" } as never);
		panel.applyEvent({ type: "message_start", message: { role: "assistant", content: [] } } as never);
		panel.applyEvent({ type: "message_end", message } as never);
		panel.applyEvent({ type: "agent_end", messages: [message, message] } as never);
		for (const width of [40, 60, 95]) {
			const row = rows(settled("bash", { command }, text(output, { exitCode: 0 })), "standard", width);
			const spend = renderWorkerEntryLines(card, width, { detail: transcriptDetail("standard") }).map(
				stripTerminalSequences,
			);
			const receipt = panel.render(width).map(stripTerminalSequences);
			for (const [rendered, facts] of [
				[row, ["exit 0", "18 lines"]],
				[spend, ["validation unknown", "6 calls"]],
				[receipt, ["in 94.4k", "out 930", "reasoning 276"]],
			] as const) {
				for (const fact of facts)
					ok(
						rendered.some((line) => line.includes(fact)),
						`${width}: "${fact}" split\n${rendered.join("\n")}`,
					);
			}
		}
	});

	it("states a refusal once: on the blocked row's tail, not again as its body's first line", () => {
		const rejection = [
			"bash blocked: system_modify",
			"PanCode refused to run bash.",
			"- matched rm-recursive-or-force: rm with recursive or force flags",
			"rule: rm-recursive-or-force",
		].join("\n");
		for (const style of ["compact", "standard", "detailed"] as const) {
			const plain = rows(
				settled("bash", { command: "rm -rf ./build" }, text(rejection), {
					isError: true,
					outcome: "blocked",
					blockReason: "bash blocked: system_modify",
				}),
				style,
			).join("\n");
			strictEqual(plain.split("bash blocked: system_modify").length - 1, 0, plain);
			match(plain, /^\$ bash `rm -rf \.\/build` · changes the system {2,}(?:42ms )?✗ blocked/u);
			strictEqual(plain.split("blocked").length - 1, 1, plain);
			match(plain, /rule: rm-recursive-or-force/u, "the rest of the rejection stays");
		}
	});

	it("states a path inside the workspace relative to it and keeps the tail of one it must cut", () => {
		const cwd = process.cwd();
		// A settled check sits alone on the row's right rail.
		const flat = (rendered: string[]): string[] => rendered.map((row) => row.replace(/ {2,}✓$/u, " ✓"));
		const listing = text("a.ts", { observation: { unit: "entries", shownCount: 7, totalCount: 7, shownBytes: 55 } });
		// A model that sends absolute paths reads the same as one that sends
		// relative ones: no cut prefix, no `path ›` row repeating it.
		const lsRows = rows(settled("ls", { path: cwd }, listing));
		strictEqual(lsRows.length, 1);
		match(lsRows[0] ?? "", new RegExp(`^${GLYPH.toolHeader} listed workspace {2,}7 entries ✓$`, "u"));
		deepStrictEqual(flat(rows(settled("read", { path: `${cwd}/docs/retry.md` }, text("x")))), [
			`${GLYPH.toolHeader} read docs/retry.md ✓`,
		]);
		deepStrictEqual(flat(rows(settled("grep", { pattern: "needle", path: `${cwd}/src` }, text("x")))), [
			`${GLYPH.toolHeader} searched for \`needle\` in src ✓`,
		]);
		deepStrictEqual(flat(rows(settled("edit", { path: `${cwd}/src/a.ts` }, text("ok")))), [
			`${GLYPH.classMutate} edited src/a.ts ✓`,
		]);
		// A resource read the path already names carries no second label.
		deepStrictEqual(flat(rows(settled("read", { path: "docs/retry.md" }, text("x")))), [
			`${GLYPH.toolHeader} read docs/retry.md ✓`,
		]);
		match(rows(settled("read", { path: "PANCODE.md" }, text("x")))[0] ?? "", /read PANCODE\.md · handbook {2,}✓$/u);
		// A path leaves room for the outcome on the same row and keeps its file name.
		const whole = rows(settled("read", { path: "hub/packs/skills/ui/SKILL.md" }, text("x")), "standard", 40);
		match(whole[0] ?? "", /^▸ read (?:…|hub\/packs\/skills)\/ui\/SKILL\.md {2,}✓$/u, whole.join("\n"));
		doesNotMatch(whole.join("\n"), /path ›/u);
		// A path outside the workspace that must be cut keeps its file name, on
		// the row's first line with its outcome, and repeats in full beneath it.
		const outside = `/opt/${"deep/".repeat(20)}src/net/retry.js`;
		for (const width of [40, 60, 100]) {
			const cut = rows(settled("read", { path: outside }, text("x")), "standard", width);
			match(cut[0] ?? "", /^▸ read …\/[^ ]*\/net\/retry\.js {2,}✓$/u, `${width}: ${cut.join("\n")}`);
			match(cut.join("\n"), /path ›/u);
		}
	});

	it("folds clean explorations and lookups by class in Compact and never folds changes, commands or failures", () => {
		const panel = createChatPanel({ getOutputStyle: () => "compact" });
		const lines = (count: number) => text("x", { observation: { shownCount: count, totalCount: count, unit: "lines" } });
		act(panel, "r1", "read", { path: "a.ts" }, lines(3));
		act(panel, "r2", "grep", { pattern: "needle", path: "src" }, lines(1));
		act(panel, "r3", "ls", { path: "src" }, lines(2));
		act(panel, "m1", "edit", { path: "a.ts" }, text("ok", { diff: "-1 a\n+1 b" }));
		act(panel, "m2", "write", { path: "b.ts" }, text("ok", { diff: "+1 c" }));
		act(panel, "b1", "bash", { command: "pnpm test" }, text("ok", { exitCode: 0 }));
		act(panel, "b2", "bash", { command: "pnpm lint" }, text("ok", { exitCode: 0 }));
		act(panel, "f1", "read", { path: "gone.ts" }, text("read: no such file"), true);
		act(panel, "f2", "read", { path: "c.ts" }, lines(1));
		const plain = plainRender(panel, 100);
		match(plain, new RegExp(`^${GLYPH.toolHeader} explored 1 file, 1 search, 1 directory {2,}✓$`, "mu"));
		match(
			plain,
			new RegExp(
				`${GLYPH.classMutate} edited a\\.ts {2,}\\+1 -1 ✓\\n${GLYPH.classMutate} wrote b\\.ts {2,}\\+1 -0 ✓`,
				"u",
			),
		);
		strictEqual(plain.match(new RegExp(`^\\${GLYPH.classExecute} Panos ran`, "gmu"))?.length, 2, plain);
		match(plain, new RegExp(`${GLYPH.toolHeader} reading gone\\.ts {2,}✗`, "u"));
		match(plain, new RegExp(`^${GLYPH.toolHeader} read c\\.ts {2,}lines 1-1 of 1 ✓$`, "mu"));
	});
});

describe("agent invocations", () => {
	/** A settled card by default; a running one passes `pending: true` and gets no receipt. */
	const card = (
		overrides: Partial<Omit<WorkerEntryState, "result">> &
			Pick<WorkerEntryState, "assignmentId" | "agentId"> & { result?: WorkerEntryState["result"] | undefined },
	) => {
		const state = {
			runId: `${overrides.assignmentId}-r1`,
			origin: "agent",
			runtime: { kind: "pancode", connectionId: "node-b", wireModelId: "qwen" },
			text: "Found 4 call sites.",
			droppedLines: 0,
			tools: [],
			attempts: [{ runId: `${overrides.assignmentId}-r1`, connectionLabel: "node-b/qwen" }],
			pending: false,
			result: { outcome: "succeeded", durationMs: 38_000, tokenCount: 18_200, toolCalls: 7 },
			...overrides,
		} as WorkerEntryState;
		if (state.pending) delete state.result;
		return state;
	};
	const dispatchStart = (panel: ChatPanel, id: string, args: unknown) =>
		panel.applyEvent({ type: "tool_execution_start", toolCallId: id, toolName: "dispatch", args } as never);
	const dispatchEnd = (panel: ChatPanel, id: string, runCount: number, failedCount = 0) =>
		panel.applyEvent({
			type: "tool_execution_end",
			toolCallId: id,
			toolName: "dispatch",
			result: {
				content: [{ type: "text", text: `${runCount} tasks -> done` }],
				details: { runCount, failedCount, runs: [] },
			},
			isError: false,
			durationMs: 38_000,
		} as never);

	it("aligns sibling clocks and keeps live worker rows fixed while actions and prose stream", () => {
		for (const style of ["compact", "standard", "detailed"] as const) {
			for (const width of [32, 80, 120, 200]) {
				let clock = 9_900;
				const panel = createChatPanel({ getOutputStyle: () => style, now: () => clock });
				panel.appendUser("Keep this row stable.");
				const siblings = ["scout", "研究-scout", "longer-scout", "scout"].map((agentId, index) =>
					card({
						assignmentId: `aligned-${index}`,
						agentId,
						helper: true,
						pending: true,
						startedAtMs: 0,
						parentToolCallId: "aligned",
						task: `${index} ${"Audit the repository. ".repeat(index * 8 + 1)}`,
						toolCallLimit: 150,
						text: "",
					}),
				);
				for (const sibling of siblings) panel.applyWorkerState(sibling);
				const initial = panel.render(width);
				if (style === "detailed") {
					for (const sibling of siblings) {
						const rows = renderWorkerEntryLines(sibling, width, { detail: transcriptDetail(style), nowMs: clock });
						strictEqual(rows.length, 2);
						doesNotMatch(rows.map(stripTerminalSequences).join("\n"), /\?|state |tools |tokens/u);
					}
				}
				// Live rows under a dispatch nest two cells in; compact shows none while none failed or waits on the operator.
				const isRow = (row: string) => row.startsWith(`  ${GLYPH.running} ${GLYPH.workerAgent} ${GLYPH.subProcess}`);
				const textColumn = (row: string) => {
					const lead = row.match(/^ {2}● ◆ ↳ \S+\s+/u)?.[0];
					ok(lead, row);
					return visibleWidth(lead);
				};
				const initialHeaders = initial.map(stripTerminalSequences).filter(isRow);
				strictEqual(initialHeaders.length, style === "compact" ? 0 : 4);
				if (style !== "compact") strictEqual(new Set(initialHeaders.map(textColumn)).size, 1);
				const live = siblings[1];
				ok(live);
				const fold = createWorkerProgressFold();
				fold.observe({
					type: "pancode_tool_start",
					payload: { tool: "read", action: { verb: "reading", object: "very/long/path/".repeat(20) } },
				});
				for (const elapsed of [10_000, 59_000, 61_000, 600_000]) {
					clock = elapsed;
					live.text += `${"Streamed prose. ".repeat(100)}\n`;
					live.progress = fold.snapshot();
					panel.applyWorkerState(live);
					const frame = panel.render(width);
					strictEqual(frame.length, initial.length, `${style} at ${width}: no reflow`);
					strictEqual(frame[0], initial[0], "the settled prefix stays byte-stable");
					ok(frame.every((row) => visibleWidth(row) <= width));
					const headers = frame.map(stripTerminalSequences).filter(isRow);
					strictEqual(headers.length, initialHeaders.length);
					if (style !== "compact")
						strictEqual(new Set(headers.map(textColumn)).size, 1, "text columns survive timer format changes");
					if (style === "detailed" && width >= 80) {
						// The dispatch tool row is the group's header; no worker card draws a tally of its own.
						doesNotMatch(frame.map(stripTerminalSequences).join("\n"), /4 workers ·|tools 1\/150/u);
					}
				}
				const first = siblings[0];
				ok(first);
				first.pending = false;
				first.result = { outcome: "succeeded", durationMs: 7000, toolCalls: 1 };
				panel.applyWorkerState(first);
				if (style === "detailed") {
					const rows = renderWorkerEntryLines(first, width, { detail: transcriptDetail(style), siblings });
					ok(rows.length >= 2, "a settled sibling keeps its card in Detailed");
					ok(rows.every((row) => visibleWidth(row) <= width));
				}
				if (style === "detailed" && width >= 80) doesNotMatch(plainRender(panel, width), /4 workers ·/u);
			}
		}
	});

	it("lets a card under a dispatch call be the run's row: no task, no tally, no body", () => {
		for (const style of ["compact", "standard", "detailed"] as const) {
			const panel = createChatPanel({ getOutputStyle: () => style, now: () => 50_000 });
			panel.applyEvent({ type: "agent_start" } as never);
			const task = "List every call site of retry() and the options each one passes.";
			dispatchStart(panel, "d1", { agent: "scout", task });
			panel.applyWorkerState(
				card({
					assignmentId: "a1",
					agentId: "scout",
					parentToolCallId: "d1",
					pending: true,
					startedAtMs: 40_000,
				}),
			);
			const running = plainRender(panel, 100);
			match(running, new RegExp(`^${GLYPH.workerAgent} delegating to scout ${GLYPH.running}`, "mu"));
			doesNotMatch(running, /List every call site|task ›/u);
			dispatchEnd(panel, "d1", 1);
			const settledRows = plainRender(panel, 100).split("\n");
			match(settledRows[0] ?? "", new RegExp(`^${GLYPH.workerAgent} delegated to scout {2,}38s$`, "u"), style);
			doesNotMatch(settledRows.join("\n"), /1 ok|quality .*\n.*quality|tasks -> done/u);
		}
	});

	it("lets a shadow helper the model dispatched be the dispatch's row, stating its task once", () => {
		for (const style of ["compact", "standard", "detailed"] as const) {
			const panel = createChatPanel({ getOutputStyle: () => style, now: () => 50_000 });
			panel.applyEvent({ type: "agent_start" } as never);
			const task = "Map every caller of the retry function exported from src/net/retry.js in this repository.";
			dispatchStart(panel, "d1", { agent: "scout", task, connection: "gateway", model: "node-b/qwopus" });
			panel.applyWorkerState(
				card({ assignmentId: "s1", agentId: "scout", parentToolCallId: "d1", helper: true, task, startedAtMs: 39_000 }),
			);
			dispatchEnd(panel, "d1", 1);
			const plain = plainRender(panel, 130);
			match(
				plain.split("\n")[0] ?? "",
				new RegExp(`^${GLYPH.workerAgent} delegated to scout {2,}38s$`, "u"),
				`${style}\n${plain}`,
			);
			strictEqual(plain.split("Map every caller").length, 2, `${style}: the task must appear once\n${plain}`);
			doesNotMatch(plain, /task ›/u);
		}
		// Under a call that is not a dispatch, a helper that ran during the call
		// stays beside the call's own output.
		const panel = createChatPanel({ getOutputStyle: () => "detailed" });
		startCall(panel, "c1", "context", { scope: "docs", query: "retry" });
		panel.applyWorkerState(card({ assignmentId: "h1", agentId: "context-scout", parentToolCallId: "c1", helper: true }));
		endCall(panel, "c1", "context", "Retry docs section body");
		match(plainRender(panel, 100), /Retry docs section body/u);
	});

	it("keeps one tally row over a fan-out's stacked cards and quality on each card", () => {
		const panel = createChatPanel({ getOutputStyle: () => "standard" });
		panel.applyEvent({ type: "agent_start" } as never);
		dispatchStart(panel, "fan", { tasks: [{ task: "a" }, { task: "b" }, { task: "c" }] });
		for (const index of [0, 1, 2]) {
			panel.applyWorkerState(
				card({
					assignmentId: `f${index}`,
					agentId: "scout",
					parentToolCallId: "fan",
					...(index === 2 ? { result: { outcome: "failed", failureMessage: "context overflow", durationMs: 9_000 } } : {}),
				}),
			);
		}
		dispatchEnd(panel, "fan", 3, 1);
		const rows = plainRender(panel, 100).split("\n");
		match(rows[0] ?? "", new RegExp(`^${GLYPH.workerAgent} delegated 3 tasks {2,}1 failed · 2 ok · 38s$`, "u"));
		const cardRow = new RegExp(`^ {2}\\S ${GLYPH.workerAgent} scout`, "u");
		ok(cardRow.test(rows[1] ?? ""), `the cards nest under the call that spawned them\n${rows.join("\n")}`);
		const cards = rows.filter((row) => cardRow.test(row));
		strictEqual(cards.length, 3);
		const lastCard = rows.lastIndexOf(cards[2] ?? "");
		ok(!rows.slice(2, lastCard).includes(""), "sibling cards stack with no blank row between them");
		// Each row leads with its own state: the failed run's reason replaces its task.
		ok(
			cards.some((row) => row.startsWith(`  ${GLYPH.error} `) && row.includes("context overflow")),
			rows.join("\n"),
		);
		strictEqual(cards.filter((row) => row.startsWith(`  ${GLYPH.warn} `)).length, 2, rows.join("\n"));
	});

	it("keeps the run tally and elapsed on a failed fan-out at every tier, ending on the failed state", () => {
		const verifiedAxes = { artifactIntegrity: "verified", validationGrounding: "validated" };
		for (const style of ["compact", "standard", "detailed"] as const) {
			const panel = createChatPanel({ getOutputStyle: () => style });
			panel.applyEvent({ type: "agent_start" } as never);
			dispatchStart(panel, "fail", { tasks: [{ task: "a" }, { task: "b" }, { task: "c" }] });
			for (const index of [0, 1, 2]) {
				panel.applyWorkerState(
					card({
						assignmentId: `x${index}`,
						agentId: "scout",
						parentToolCallId: "fail",
						...(index === 1 ? { result: { outcome: "failed", failureMessage: "no model", durationMs: 2_000 } } : {}),
					}),
				);
			}
			panel.applyEvent({
				type: "tool_execution_end",
				toolCallId: "fail",
				toolName: "dispatch",
				result: {
					content: [{ type: "text", text: "dispatch (parallel) total=3 failed=1" }],
					details: {
						runCount: 3,
						failedCount: 1,
						runs: [
							{ agentId: "scout", exitCode: 0, trust: { axes: verifiedAxes } },
							{ agentId: "scout", exitCode: 1, outcome: "failed" },
							{ agentId: "scout", exitCode: 0, trust: { axes: verifiedAxes } },
						],
					},
				},
				isError: true,
				durationMs: 15_000,
			} as never);
			const first = plainRender(panel, 120).split("\n")[0];
			match(
				first ?? "",
				new RegExp(`^${GLYPH.workerAgent} delegated 3 tasks {2,}1 failed · 2 ok · 15s ✗ failed$`, "u"),
				style,
			);
		}
	});

	it("counts a review's failing verdict as a finished run in the fan-out tally", () => {
		const panel = createChatPanel({ getOutputStyle: () => "standard" });
		panel.applyEvent({ type: "agent_start" } as never);
		dispatchStart(panel, "rev", { tasks: [{ task: "a" }, { task: "b" }] });
		for (const index of [0, 1]) {
			panel.applyWorkerState(card({ assignmentId: `r${index}`, agentId: "verifier", parentToolCallId: "rev" }));
		}
		const reviewAxes = { artifactIntegrity: "verified", validationGrounding: "failed" };
		panel.applyEvent({
			type: "tool_execution_end",
			toolCallId: "rev",
			toolName: "dispatch",
			result: {
				content: [{ type: "text", text: "dispatch (parallel) total=2 failed=0" }],
				details: {
					runCount: 2,
					failedCount: 0,
					runs: [
						{ agentId: "scout", exitCode: 0, trust: { axes: { ...reviewAxes, validationGrounding: "validated" } } },
						{ agentId: "verifier", exitCode: 0, trust: { axes: reviewAxes }, reviewFindings: 1 },
					],
				},
			},
			isError: false,
			durationMs: 10_000,
		} as never);
		match(
			plainRender(panel, 120).split("\n")[0] ?? "",
			new RegExp(`^${GLYPH.workerAgent} delegated 2 tasks {2,}2 ok · 10s$`, "u"),
		);
	});

	it("groups a council round under one header with each member's roster label", () => {
		const panel = createChatPanel({ getOutputStyle: () => "standard" });
		panel.appendUser("/council should retry() own its clock?");
		const members: Array<[string, string, number]> = [
			["Architect", "#7fb2e5", 1],
			["Skeptic", "warning", 1],
			["Architect", "#7fb2e5", 2],
		];
		for (const [index, [label, color, round]] of members.entries()) {
			panel.applyWorkerState(
				card({
					assignmentId: `c${index}`,
					agentId: label.toLowerCase(),
					origin: "user",
					council: { group: "g1", label, color, round },
				}),
			);
		}
		const styled = panel.render(100);
		const rows = styled.map(stripTerminalSequences);
		deepStrictEqual(
			rows.filter((row) => row.startsWith(GLYPH.workerHuman)),
			[`${GLYPH.workerHuman} council · round 1`, `${GLYPH.workerHuman} council · round 2`],
		);
		ok(
			rows.some((row) => /^ {2}! ◇ Architect · node-b · qwen +unverified · Found 4 call sites\./u.test(row)),
			rows.join("\n"),
		);
		ok(
			rows.some((row) => row.startsWith("  ! ◇ Skeptic · node-b · qwen")),
			rows.join("\n"),
		);
		doesNotMatch(rows.join("\n"), /^. architect|^. skeptic/mu);
		const round1 = rows.indexOf(`${GLYPH.workerHuman} council · round 1`);
		const round2 = rows.indexOf(`${GLYPH.workerHuman} council · round 2`);
		ok(!rows.slice(round1, round2 - 1).includes(""), "one round's members stack under its header");
		// The label is painted in the member's roster color, or its token.
		ok(
			styled.some((row) => row.includes("\u001b[38;2;127;178;229mArchitect") || row.includes("38;5;")),
			styled.join("\n"),
		);
	});

	it("reads a settled council member's typed answer in words, not raw JSON", () => {
		const member = card({
			assignmentId: "m1",
			agentId: "scout",
			origin: "user",
			council: { group: "g1", label: "fast", round: 1 },
			text: '{"findings":[{"claim":"calc.py defines add and mul with no input checks"}]}',
		});
		const memberRows = renderWorkerEntryLines(member, 160, {
			detail: transcriptDetail("standard"),
			siblings: [member],
		}).map(stripTerminalSequences);
		const memberRow = memberRows.find((row) => row.includes("◇ fast")) ?? "";
		match(memberRow, /calc\.py defines add and mul with no input checks/u);
		doesNotMatch(memberRow, /\{"findings"/u);
		const detailed = renderWorkerEntryLines(member, 160, { detail: transcriptDetail("detailed") })
			.map(stripTerminalSequences)
			.join("\n");
		match(detailed, /calc\.py defines add and mul with no input checks/u);
		doesNotMatch(detailed, /\{"findings"/u);
	});

	it("reads a settled poll member's ballot in words, not raw JSON", () => {
		const member = card({
			assignmentId: "p1",
			agentId: "scout",
			origin: "user",
			council: { group: "g1", label: "p1", round: 1 },
			text: '{"verdict":"no","text":"91 is 7 times 13"}',
		});
		const rows = renderWorkerEntryLines(member, 160, { detail: transcriptDetail("standard"), siblings: [member] }).map(
			stripTerminalSequences,
		);
		const row = rows.find((line) => line.includes("◇ p1")) ?? "";
		match(row, /no: 91 is 7 times 13/u);
		doesNotMatch(row, /\{"verdict"/u);
	});

	it("a read-only poll member that answered reads done, without a no-tools or no-check defect row", () => {
		const member = card({
			assignmentId: "p2",
			agentId: "scout",
			origin: "user",
			council: { group: "g1", label: "p2", round: 1 },
			text: '{"verdict":"yes","text":"97 is prime"}',
			result: {
				outcome: "succeeded",
				durationMs: 4_000,
				toolCalls: 0,
				trust: settledRunTrust(fixtureReceiptDraft(fixtureEnvelope("p2"))),
			},
		});
		const plain = renderWorkerEntryLines(member, 160, { detail: transcriptDetail("standard"), siblings: [member] })
			.map(stripTerminalSequences)
			.join("\n");
		match(plain, /^ {2}✓ ◇ p2 · node-b · qwen +yes: 97 is prime/mu, plain);
		doesNotMatch(plain, /no tools|no check ran/u, plain);
	});

	it("names the passing check a worker ran instead of saying PanCode recognized no test", () => {
		const worker = card({
			assignmentId: "v1",
			agentId: "coder",
			origin: "user",
			text: JSON.stringify({
				mutatedPaths: [],
				validations: [{ name: "python3 -c import calc", passed: true, evidence: "exitCode=0" }],
				summary: "checked calc",
			}),
			result: {
				outcome: "succeeded",
				durationMs: 4_000,
				toolCalls: 1,
				trust: settledRunTrust(fixtureReceiptDraft(fixtureEnvelope("v1"))),
			},
		});
		strictEqual(worker.result?.trust?.validationGrounding.state, "absent");
		const plain = renderWorkerEntryLines(worker, 160, { detail: transcriptDetail("standard") })
			.map(stripTerminalSequences)
			.join("\n");
		doesNotMatch(plain, /recognized no test|no check ran/u, plain);
		match(plain, /python3 -c import calc passed on the worker's own report/u, plain);
	});

	it("a compact council round says which key shows the answers its one-line rows cut", () => {
		// The operator's /council admits its dispatch with no tool call id, so its cards carry no parent call.
		let style: OutputStyle = "compact";
		const panel = createChatPanel({ getOutputStyle: () => style, now: () => 1_000 });
		panel.appendUser("/council should retry() own its clock?");
		const member = (id: string, label: string, round: number, text: string, pending = false) =>
			card({
				assignmentId: id,
				agentId: label.toLowerCase(),
				origin: "user",
				council: { group: "g1", label, round },
				text,
				pending,
			});
		const settle = (state: WorkerEntryState, text: string) => {
			Object.assign(state, {
				pending: false,
				text,
				result: { outcome: "succeeded", durationMs: 38_000, tokenCount: 18_200, toolCalls: 7 },
			});
			panel.applyWorkerState(state);
		};
		const headers = () =>
			plainRender(panel, 80)
				.split("\n")
				.filter((row) => row.startsWith(GLYPH.workerHuman));
		const hinted = (round: number) => `${GLYPH.workerHuman} council · round ${round} · Alt+O shows the answers`;
		const plain = (round: number) => `${GLYPH.workerHuman} council · round ${round}`;
		const previous = getKeybindings();
		createKeybindingManager(DEFAULT_SETTINGS, {});
		try {
			panel.applyWorkerState(member("a1", "Architect", 1, "Yes."));
			panel.applyWorkerState(member("s1", "Skeptic", 1, "No."));
			panel.applyWorkerState(member("a2", "Architect", 2, "Yes."));
			const late = member("s2", "Skeptic", 2, "", true);
			panel.applyWorkerState(late);
			deepStrictEqual(headers(), [plain(1), plain(2)], "whole answers and a running member need no hint");
			match(
				plainRender(panel, 80),
				/! ◇ Architect · node-b · qwen +unverified · Yes\./u,
				"each member's row shows its answer",
			);
			// One line of 36 columns, wider than what the aligned row leaves for it at 80 columns.
			settle(late, "Keep the retry clock inside retry().");
			deepStrictEqual(headers(), [plain(1), hinted(2)], "the round whose row was cut says so, and only that round");
			style = "standard";
			deepStrictEqual(headers(), [plain(1), plain(2)], "Standard previews the answer");
		} finally {
			setKeybindings(previous);
		}
	});

	it("names a council's sealed report by its size, never by a member's route, whatever the synthesis", () => {
		// The sealed report runs no model; its record carries the first member's route, which the header must not show.
		for (const synthesis of [
			{ kind: "none" },
			{ kind: "vote", verdict: "yes", tally: { yes: 2 } },
			{ kind: "judge", text: "both agree", verdict: "yes", judgeRunId: "j1" },
		]) {
			const report = {
				members: [
					{ label: "fast", runId: "m1-r1", round: 1, answer: "a" },
					{ label: "slow", runId: "m2-r1", round: 1, answer: "b" },
				],
				synthesis,
			};
			const sealed = card({
				assignmentId: "s1",
				agentId: "council-synthesis",
				origin: "user",
				council: { group: "g1", label: "synthesis", round: 1 },
				text: JSON.stringify(report),
			});
			const head = renderWorkerEntryLines(sealed, 160, { detail: transcriptDetail("standard") })
				.map(stripTerminalSequences)
				.find((row) => row.includes("◇ council of"));
			match(head ?? "", /^ {2}\S ◇ council of 2 /u, synthesis.kind);
			doesNotMatch(head ?? "", /node-b\/qwen/u, `${synthesis.kind}: ${head}`);
		}
	});

	it("a council whose members failed does not head its card with a plain done", () => {
		const report = {
			members: [
				{ label: "p1", runId: "m1-r1", round: 1, answer: "", failed: { reason: "outcome=failed" } },
				{ label: "p2", runId: "m2-r1", round: 1, answer: "red" },
			],
			synthesis: { kind: "vote", verdict: "red" },
		};
		const synthesis = card({
			assignmentId: "s2",
			agentId: "council-synthesis",
			origin: "user",
			council: { group: "g2", label: "synthesis", round: 1 },
			text: JSON.stringify(report),
		});
		const head = renderWorkerEntryLines(synthesis, 160, { detail: transcriptDetail("standard") })
			.map(stripTerminalSequences)
			.find((row) => row.includes("◇ council of"));
		match(head ?? "", /^ {2}✗ ◇ council of 2 +partial: 1 member gave no answer/u);
		doesNotMatch(head ?? "", /✓/u);
	});

	it("names a failover's attempt on its rail row and, at detailed, on the route row", () => {
		const entry = card({
			assignmentId: "b1",
			agentId: "benchmarker",
			attempts: [
				{ runId: "b1-r0", connectionLabel: "node-a/qwen", outcome: "failed" },
				{ runId: "b1-r1", connectionLabel: "node-b/qwen" },
			],
		});
		const rows = renderWorkerEntryLines(entry, 120, { detail: transcriptDetail("standard") }).map(stripTerminalSequences);
		match(rows[0] ?? "", /^! ◆ benchmarker/u);
		ok(
			rows.some((row) => row.includes("↻ failed over → attempt 2 on node-b/qwen")),
			rows.join("\n"),
		);
		const detailed = renderWorkerEntryLines(entry, 120, { detail: transcriptDetail("detailed") }).map(
			stripTerminalSequences,
		);
		ok(
			detailed.some((row) => /│ node-b · qwen · run b1-r1 · attempt 2 · record:/u.test(row)),
			detailed.join("\n"),
		);
	});
});
