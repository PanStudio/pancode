// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual } from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { setImmediate as nextLoop } from "node:timers/promises";
import { assistantError } from "../../src/cli/modes/headless-run-events.js";
import { classifyCallFailure } from "../../src/core/call-failure.js";
import type { JobRecord } from "../../src/core/job-types.js";
import { applyModelAdmission, type ModelAdmissionEvent } from "../../src/core/model-admission.js";
import { formatRateLimitResetHeader, parseProviderQuotaExhaustion } from "../../src/core/quota-exhaustion.js";
import {
	compareRuns,
	type RunCell,
	type RunFacts,
	runCountBuckets,
	runCountRow,
	runIdentityWidth,
	runRow,
	runSortRank,
} from "../../src/core/run-row.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { readTrailingWrittenCalls } from "../../src/core/tool-call-markup.js";
import { foregroundEndpointBlock } from "../../src/domains/dispatch/admission.js";
import { createGrantBroker } from "../../src/domains/dispatch/grant-broker.js";
import { typedValidationFactsFromVerifyCalls } from "../../src/domains/dispatch/run-findings.js";
import { blockedWriteAttempts } from "../../src/domains/dispatch/tool-stats.js";
import {
	createWorkerApprovalWindows,
	WORKER_APPROVAL_HOLD_CEILING_MS,
	workerApprovalBackstopMs,
} from "../../src/domains/dispatch/worker-approval-window.js";
import { type TrustSummaryProjection, trustFailureWords } from "../../src/domains/evidence/trust-projection.js";
import { credentialedCallKind, mainCallExposure } from "../../src/domains/safety/call-consequence.js";
import { outwardShellReason } from "../../src/domains/safety/containment.js";
import type { SafetyDecision } from "../../src/domains/safety/contract.js";
import { grantEffectDigest } from "../../src/domains/safety/grant-effect.js";
import { createRunEffectsRecorder } from "../../src/domains/safety/run-effects.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import {
	classifyRecoveryFailure,
	DEFAULT_RETRY_SETTINGS,
	formatStatedWait,
	isRateLimitErrorMessage,
	isRetryableErrorMessage,
	RATE_LIMIT_WAIT_BUDGET_MS,
	retryWaitCause,
	statedRetryWaitMs,
} from "../../src/domains/session/retry.js";
import { createWorkerProgressFold, type WorkerProgressSnapshot } from "../../src/domains/telemetry/worker-progress.js";
import { markPancodeLoaded, reconcileResidency } from "../../src/engine/apis/residency.js";
import { stripTerminalSequences, visibleWidth } from "../../src/engine/tui.js";
import { createChatPanel } from "../../src/interactive/chat-panel.js";
import { rehydrateChatPanelFromTurns } from "../../src/interactive/chat-renderer.js";
import { createDispatchBoardView } from "../../src/interactive/dispatch-board.js";
import { dispatchBoardItems } from "../../src/interactive/dispatch-board-items.js";
import { type DispatchBoardRow, isDispatchBoardRowSteerable } from "../../src/interactive/dispatch-row-model.js";
import { runTableRows } from "../../src/interactive/dispatch-run-table.js";
import { footerKeyHint } from "../../src/interactive/footer/key-hints.js";
import { besideCardDetail, railDetail } from "../../src/interactive/footer/live-work.js";
import {
	createNotificationCenter,
	formatNotificationPanel,
	type Notification,
	topNotification,
} from "../../src/interactive/footer/notifications.js";
import { silenceNoteForms } from "../../src/interactive/footer/silence-note.js";
import type { OverlayState } from "../../src/interactive/overlay-key-routing.js";
import { modelListTurnEffect, routeTurnEffect } from "../../src/interactive/overlay-model-selectors.js";
import { createOverlayPermissionLifecycle } from "../../src/interactive/overlay-permission-lifecycle.js";
import { createPermissionOverlayBody } from "../../src/interactive/permission-overlay.js";
import { permissionRailTitle } from "../../src/interactive/permission-overlay-model.js";
import {
	presentProviderError,
	providerFailureAdvice,
	providerFailureEvidence,
	providerFailureHeadline,
	providerFailureRailFacts,
} from "../../src/interactive/renderers/provider-error.js";
import { formatRetryStatus } from "../../src/interactive/renderers/retry-status.js";
import { renderWorkerEntryLines } from "../../src/interactive/renderers/worker-entry.js";
import { lastTurnSummaryFromLedger } from "../../src/interactive/session-last-turn.js";
import { createSilenceTranscriptRow } from "../../src/interactive/silence-row.js";
import {
	buildSummary,
	reduceStatus,
	resolveFooterVerb,
	type StatusInputEvent,
} from "../../src/interactive/status/index.js";
import {
	approvalWaitWords,
	bindWorkerResponseLimit,
	workerActivityWords,
	workerSilenceWords,
} from "../../src/interactive/worker-activity.js";
import {
	permissionHoldBackstopAt,
	WORKER_APPROVAL_BACKSTOP_MARGIN_MS,
	WORKER_PERMISSION_HOLD_LIMIT_MS,
	WORKER_PERMISSION_HOLD_VERSION,
	type WorkerPermissionHoldFrame,
} from "../../src/lib/worker-wire/protocol.js";
import type { ApprovalRequestView } from "../../src/session-control/approval-request-view.js";
import {
	classifyTurnEnding,
	noteWrittenCalls,
	proseBeforeWrittenCalls,
} from "../../src/session-control/chat-loop/messages.js";
import { loopTransitionNotices } from "../../src/session-control/loop-command.js";
import { type AgentStatus, INITIAL_STATUS, type ModelRequestFacts } from "../../src/session-control/status-types.js";
import type { RetryStatusPayload, TurnRecoveryDeps } from "../../src/session-control/turn-recovery.js";
import { createTurnRecovery } from "../../src/session-control/turn-recovery.js";
import { type AgentRuntime, createTurnState } from "../../src/session-control/turn-state.js";
import type { WorkerEntryState } from "../../src/session-control/worker-stream.js";
import { createWorkerStream } from "../../src/session-control/worker-stream.js";
import { createWorkerStdinDemux } from "../../src/worker/stdin-demux.js";

const STUCK_AFTER_MS = 180_000;
/** A run with no workspace mutation, where every check ran on the final tree. */
const unchanged = createRunEffectsRecorder(process.cwd()).checkFreshness();

function reducer(start = 1_000_000) {
	let now = start;
	let status: AgentStatus = INITIAL_STATUS;
	const apply = (event: StatusInputEvent | { type: string; [key: string]: unknown }): AgentStatus => {
		status = reduceStatus(status, event as StatusInputEvent, { now, localRuntime: false });
		return status;
	};
	return {
		apply,
		advance(ms: number): AgentStatus {
			for (let spent = 0; spent < ms; spent += 1_000) {
				now += 1_000;
				apply({ type: "watchdog_tick" });
			}
			return status;
		},
		current: () => status,
		now: () => now,
	};
}

function waitingOnModel(machine: ReturnType<typeof reducer>): void {
	machine.apply({ type: "agent_start" });
	machine.apply({ type: "turn_start" });
}

test("an open approval stays human-owned past the stuck threshold and the clock restarts when it resolves", () => {
	const machine = reducer();
	waitingOnModel(machine);
	machine.apply({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } });
	machine.apply({ type: "overlay_push", overlay: "tool_blocked" });
	const held = machine.advance(STUCK_AFTER_MS + 20_000);
	strictEqual(held.phase, "tool_blocked");
	strictEqual(held.watchdogTier, 0);
	strictEqual(held.watchdogPeak, 0);
	const resolved = machine.apply({ type: "overlay_pop", overlay: "tool_blocked" });
	strictEqual(resolved.phase, "tool_running");
	strictEqual(resolved.lastMeaningfulAt, machine.now());
	strictEqual(machine.advance(9_000).watchdogTier, 0);
	strictEqual(machine.advance(2_000).watchdogTier, 1);
});

test("an open interview stays human-owned past the stuck threshold and the wait is the operator's, not the turn's", () => {
	const machine = reducer();
	waitingOnModel(machine);
	machine.apply({ type: "tool_execution_start", toolCallId: "c1", toolName: "ask_user", args: {} });
	const held = machine.advance(STUCK_AFTER_MS + 20_000);
	strictEqual(held.phase, "tool_running");
	strictEqual(held.watchdogTier, 0);
	machine.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "ask_user", result: "", isError: false });
	const ended = machine.apply({ type: "agent_end", messages: [] });
	strictEqual(ended.phase, "ended");
	strictEqual(ended.summary?.humanWaitMs, STUCK_AFTER_MS + 20_000);
});

test("a model that goes silent with nobody waiting still reaches stuck", () => {
	const machine = reducer();
	waitingOnModel(machine);
	strictEqual(machine.advance(STUCK_AFTER_MS + 1_000).phase, "stuck");
});

function failedAttempt(attempt: number) {
	const retryPending = { attempt, maxAttempts: 3 };
	const message = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: '503: {"message":"overloaded"}',
		usage: { input: 0, output: 0, totalTokens: 0 },
	};
	return [
		{ type: "message_start", message },
		{ type: "message_end", message, retryPending },
		{ type: "agent_end", messages: [message], retryPending },
		{
			type: "retry_status",
			status: { phase: "scheduled", attempt, maxAttempts: 3, delayMs: 8_000, retryAfterMs: 8_000 },
		},
	] as const;
}

const retrying = (attempt: number) => ({
	type: "retry_status",
	status: { phase: "retrying", attempt, maxAttempts: 3 },
});
const screen = (panel: ReturnType<typeof createChatPanel>): string =>
	panel.render(100).map(stripTerminalSequences).join("\n");

test("a retry backoff stays retrying with no failed receipt until exhaustion", () => {
	const machine = reducer();
	const panel = createChatPanel({ now: () => machine.now() });
	const both = (event: { type: string; [key: string]: unknown }): void => {
		machine.apply(event);
		panel.applyEvent(event as never);
	};
	panel.appendUser("hello");
	both({ type: "agent_start" });
	both({ type: "turn_start" });
	for (const event of failedAttempt(1)) both(event);
	strictEqual(machine.current().phase, "retrying");
	strictEqual(machine.current().retry?.dueAt, machine.now() + 8_000);
	machine.advance(5_000);
	strictEqual(machine.current().phase, "retrying");
	strictEqual((screen(panel).match(/↻/gu) ?? []).length, 1);
	doesNotMatch(screen(panel), /Failed|✗|\[error\]/u);

	both(retrying(1));
	both({ type: "agent_start" });
	strictEqual(machine.current().retry?.stage, "attempt");
	for (const event of failedAttempt(2)) both(event);
	both(retrying(2));
	both({ type: "agent_start" });
	doesNotMatch(screen(panel), /Failed|✗|\[error\]/u);

	const last = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: '503: {"message":"overloaded"}',
		usage: { input: 0, output: 0, totalTokens: 0 },
	};
	both({ type: "message_start", message: last });
	both({ type: "message_end", message: last });
	both({ type: "agent_end", messages: [last] });
	both({ type: "retry_status", status: { phase: "exhausted", attempt: 2, maxAttempts: 2 } });
	strictEqual(machine.current().phase, "ended");
	strictEqual(machine.current().summary?.stopReason, "error");
	strictEqual((screen(panel).match(/✗ Failed/gu) ?? []).length, 1);
	// The failure row states the provider's words once, without the store's `[error]` marker beside its ✗.
	strictEqual((screen(panel).match(/overloaded/gu) ?? []).length, 1);
	doesNotMatch(screen(panel), /\[error\]/u);
	match(screen(panel), /✗ Failed · [^\n]*2 retries/u);
});

test("a retried run recovers into one receipt that notes the retries", () => {
	let now = 1_000;
	const panel = createChatPanel({ now: () => now });
	panel.appendUser("hello");
	panel.applyEvent({ type: "agent_start" } as never);
	for (const event of failedAttempt(1)) panel.applyEvent(event as never);
	now += 8_000;
	panel.applyEvent(retrying(1) as never);
	panel.applyEvent({ type: "agent_start" } as never);
	const answer = {
		role: "assistant",
		content: [{ type: "text", text: "Recovered answer." }],
		stopReason: "stop",
		usage: { input: 1, output: 1, totalTokens: 2 },
	};
	panel.applyEvent({ type: "message_start", message: answer } as never);
	panel.applyEvent({ type: "message_end", message: answer } as never);
	panel.applyEvent({ type: "agent_end", messages: [answer] } as never);
	panel.applyEvent({ type: "retry_status", status: { phase: "recovered", attempt: 1, maxAttempts: 3 } } as never);
	const output = screen(panel);
	strictEqual((output.match(/✓ Done/gu) ?? []).length, 1);
	match(output, /✓ Done · 8\.0s · 1 retry/u);
	match(output, /provider retry recovered after 1 attempt/u);
	doesNotMatch(output, /Failed/u);
});

test("Esc during a first-token wait puts the receipt under the cancelled prompt and leaves the last receipt intact", () => {
	let now = 1_000;
	const panel = createChatPanel({ now: () => now });
	panel.appendUser("first prompt");
	panel.applyEvent({ type: "agent_start" } as never);
	const answer = {
		role: "assistant",
		content: [{ type: "text", text: "First answer." }],
		stopReason: "stop",
		usage: { input: 1, output: 1, totalTokens: 2 },
	};
	panel.applyEvent({ type: "message_end", message: answer } as never);
	now += 3_000;
	panel.applyEvent({ type: "agent_end", messages: [answer] } as never);

	panel.appendUser("second prompt");
	panel.applyEvent({ type: "agent_start" } as never);
	now += 15_000;
	// The engine's abort arrives with no message_end: a synthetic window and nothing rendered.
	const aborted = {
		role: "assistant",
		content: [],
		stopReason: "aborted",
		usage: { input: 0, output: 0, totalTokens: 0 },
	};
	panel.applyEvent({ type: "agent_end", messages: [aborted] } as never);

	const output = screen(panel);
	const firstReceipt = output.indexOf("✓ Done · 3.0s");
	const prompt = output.indexOf("second prompt");
	const cancelled = output.indexOf("⊘ Canceled · 15s");
	ok(firstReceipt >= 0, output);
	ok(prompt > firstReceipt, output);
	ok(cancelled > prompt, output);
});

test("a backoff longer than the stuck threshold is PanCode's own countdown and never reads as silence", () => {
	const machine = reducer();
	waitingOnModel(machine);
	machine.apply({
		type: "retry_status",
		status: { phase: "scheduled", attempt: 1, maxAttempts: 3, delayMs: STUCK_AFTER_MS * 2 },
	});
	strictEqual(machine.advance(STUCK_AFTER_MS + 30_000).phase, "retrying");
});

test("reasoning a target's history dropped replays as streamed and not kept, with nothing to open", () => {
	const panel = createChatPanel();
	panel.appendUser("question");
	const message = {
		role: "assistant",
		content: [{ type: "text", text: "Answer." }],
		stopReason: "stop",
		usage: { input: 1, output: 1, totalTokens: 2 },
		pancodeReasoningNotRetained: true,
	};
	panel.applyEvent({ type: "message_start", message } as never);
	panel.applyEvent({ type: "message_end", message } as never);
	panel.applyEvent({ type: "agent_end", messages: [message], replayed: { elapsedMs: 5_000 } } as never);
	const rendered = screen(panel);
	match(rendered, /streamed live, not kept/u);
	doesNotMatch(rendered, /Thinking · \/view/u);
	// Reasoning the provider redacted says so, and offers no placeholder to open (bt-11 i22-think).
	const redacted = createChatPanel();
	redacted.appendUser("question");
	const hidden = {
		...message,
		content: [{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true }, ...message.content],
		pancodeReasoningNotRetained: undefined,
	};
	redacted.applyEvent({ type: "message_start", message: hidden } as never);
	redacted.applyEvent({ type: "message_end", message: hidden } as never);
	redacted.applyEvent({ type: "agent_end", messages: [hidden] } as never);
	match(screen(redacted), /│ Thinking · hidden by provider\n/u);
	doesNotMatch(screen(redacted), /Reasoning redacted|Thinking · \/view/u);
});

test("auth dialog strips terminal escape sequences and control characters from sign-in URLs and user codes (C377)", async () => {
	const { dockTop } = await import("../../src/interactive/dock.js");
	const { openAuthDialog } = await import("../../src/interactive/overlays/auth-dialog.js");
	const stubTui = {
		terminal: { columns: 100, rows: 30, write() {} },
		requestRender() {},
		showOverlay: () => ({ hide() {}, setHidden() {}, isHidden: () => false }),
	} as never;
	const dialog = openAuthDialog(stubTui, "Connect codex", () => {});
	try {
		dialog.controller.setLines([
			"Open: https://auth.example.com/device\x1b]52;c;AAAA\x07\x07?step=1",
			"Enter code: ABCD\x1b[2J-1234\x07\x9b31m",
			"\x1b]0;pwned\x07Complete sign-in\r\nfake",
		]);
		const frame = dockTop(stubTui)?.frame;
		ok(frame);
		const raw = frame.renderDockBody(96, 20).join("\n");
		doesNotMatch(raw, /\]52;|\]0;|\[2J/u);
		ok(!raw.includes("\x07") && !raw.includes("\x9b") && !raw.includes("\r"));
		const plain = stripTerminalSequences(raw);
		match(plain, /https:\/\/auth\.example\.com\/device\?step=1/u);
		match(plain, /ABCD-1234/u);
		doesNotMatch(plain, /pwned/u);
	} finally {
		dialog.handle.hide();
	}
});

test("device-code auth dialog confirms browser open and code copy on Enter per provider flags, once, and stays idle with none set (C339)", async () => {
	const { dockTop } = await import("../../src/interactive/dock.js");
	const { openAuthDialog } = await import("../../src/interactive/overlays/auth-dialog.js");
	let overlayInput: ((data: string) => void) | undefined;
	const stubTui = {
		terminal: { columns: 100, rows: 30, write() {} },
		requestRender() {},
		showOverlay: (component: { handleInput?: (data: string) => void }) => {
			overlayInput = (data) => component.handleInput?.(data);
			return { hide() {}, setHidden() {}, isHidden: () => false };
		},
	} as never;
	const dialog = openAuthDialog(stubTui, "Connect codex", () => {});
	try {
		const frame = dockTop(stubTui)?.frame;
		ok(frame);
		ok(overlayInput);
		const opened: string[] = [];
		const copied: string[] = [];
		const renderPlain = () =>
			stripTerminalSequences([...frame.renderDockBody(96, 20), frame.dockHint(96) ?? ""].join("\n"));

		// Both flags set: hint names both, Enter triggers each once.
		dialog.controller.setLines(["Open: https://auth.example.com/device", "Enter code: ABCD-1234"]);
		dialog.controller.setDeviceCodeAction?.({
			verificationUri: "https://auth.example.com/device",
			userCode: "ABCD-1234",
			openBrowserOnConfirm: true,
			copyCodeOnConfirm: true,
			openBrowser: (url) => opened.push(url),
			copyText: async (text) => {
				copied.push(text);
				return true;
			},
		});
		match(renderPlain(), /\[Enter\] open browser & copy code/u);
		overlayInput("\r");
		overlayInput("\r");
		await Promise.resolve();
		strictEqual(opened.length, 1);
		strictEqual(opened[0], "https://auth.example.com/device");
		strictEqual(copied.length, 1);
		strictEqual(copied[0], "ABCD-1234");
		doesNotMatch(renderPlain(), /\[Enter\]/u);

		// Browser only:
		dialog.controller.setDeviceCodeAction?.({
			verificationUri: "https://auth.example.com/browser-only",
			userCode: "ONLY-BROW",
			openBrowserOnConfirm: true,
			copyCodeOnConfirm: false,
			openBrowser: (url) => opened.push(url),
			copyText: async (text) => {
				copied.push(text);
				return true;
			},
		});
		match(renderPlain(), /\[Enter\] open browser\b/u);
		doesNotMatch(renderPlain(), /copy code/u);
		overlayInput("\r");
		strictEqual(opened.length, 2);
		strictEqual(copied.length, 1);

		// Copy only:
		dialog.controller.setDeviceCodeAction?.({
			verificationUri: "https://auth.example.com/copy-only",
			userCode: "ONLY-COPY",
			openBrowserOnConfirm: false,
			copyCodeOnConfirm: true,
			openBrowser: (url) => opened.push(url),
			copyText: async (text) => {
				copied.push(text);
				return true;
			},
		});
		match(renderPlain(), /\[Enter\] copy code\b/u);
		doesNotMatch(renderPlain(), /open browser/u);
		overlayInput("\r");
		await Promise.resolve();
		strictEqual(opened.length, 2);
		strictEqual(copied.length, 2);
		strictEqual(copied[1], "ONLY-COPY");

		// Neither flag set (omitted or false): no Enter hint, no action.
		dialog.controller.setDeviceCodeAction?.({
			verificationUri: "https://auth.example.com/none",
			userCode: "NONE-0000",
			openBrowser: (url) => opened.push(url),
			copyText: async (text) => {
				copied.push(text);
				return true;
			},
		});
		doesNotMatch(renderPlain(), /\[Enter\]/u);
		overlayInput("\r");
		strictEqual(opened.length, 2);
		strictEqual(copied.length, 2);

		// Prompt open suppresses device-code Enter action.
		dialog.controller.setDeviceCodeAction?.({
			verificationUri: "https://auth.example.com/prompted",
			userCode: "PROM-0000",
			openBrowserOnConfirm: true,
			copyCodeOnConfirm: true,
			openBrowser: (url) => opened.push(url),
			copyText: async (text) => {
				copied.push(text);
				return true;
			},
		});
		const pending = dialog.controller.prompt("Verification code");
		match(renderPlain(), /\[Enter\] submit/u);
		overlayInput("\r");
		strictEqual(await pending, "");
		strictEqual(opened.length, 2);
		strictEqual(copied.length, 2);
	} finally {
		dialog.handle.hide();
	}
});

test("auth dialog copies the displayed sign-in or verification URL on Ctrl+X and shows the hint only while a URL is shown (C728)", async () => {
	const { dockTop } = await import("../../src/interactive/dock.js");
	const { openAuthDialog } = await import("../../src/interactive/overlays/auth-dialog.js");
	let overlayInput: ((data: string) => void) | undefined;
	const stubTui = {
		terminal: { columns: 100, rows: 30, write() {} },
		requestRender() {},
		showOverlay: (component: { handleInput?: (data: string) => void }) => {
			overlayInput = (data) => component.handleInput?.(data);
			return { hide() {}, setHidden() {}, isHidden: () => false };
		},
	} as never;
	const dialog = openAuthDialog(stubTui, "Connect anthropic", () => {});
	try {
		const frame = dockTop(stubTui)?.frame;
		ok(frame);
		ok(overlayInput);
		const copied: string[] = [];
		const renderPlain = () =>
			stripTerminalSequences([...frame.renderDockBody(96, 20), frame.dockHint(96) ?? ""].join("\n"));

		// No URL shown yet: no Ctrl+X hint and Ctrl+X does nothing.
		dialog.controller.setLines(["Connection: anthropic", "Starting authorization flow..."]);
		doesNotMatch(renderPlain(), /Ctrl\+X/u);
		overlayInput("\x18");
		strictEqual(copied.length, 0);

		// Sign-in URL shown: footer shows Ctrl+X copy URL and Ctrl+X copies it.
		dialog.controller.setLines(["Open: https://auth.example.com/authorize?state=1"]);
		dialog.controller.setAuthUrl?.("https://auth.example.com/authorize?state=1", {
			copyText: async (text) => {
				copied.push(text);
				return true;
			},
		});
		match(renderPlain(), /\[Ctrl\+X\] copy URL/u);
		overlayInput("\x18");
		await Promise.resolve();
		strictEqual(copied.length, 1);
		strictEqual(copied[0], "https://auth.example.com/authorize?state=1");
		match(renderPlain(), /Sign-in URL copied to clipboard/u);

		// Still works when manual code prompt is open.
		const pending = dialog.controller.prompt("Verification code");
		match(renderPlain(), /\[Ctrl\+X\] copy URL/u);
		overlayInput("\x18");
		await Promise.resolve();
		strictEqual(copied.length, 2);
		overlayInput("\r");
		strictEqual(await pending, "");

		// Clearing the URL removes the hint and makes Ctrl+X a no-op.
		dialog.controller.setAuthUrl?.(null);
		doesNotMatch(renderPlain(), /Ctrl\+X/u);
		overlayInput("\x18");
		await Promise.resolve();
		strictEqual(copied.length, 2);
	} finally {
		dialog.handle.hide();
	}
});

test("a reply the provider sent only as a summary reads as the answer, with the summary noted on the reasoning rail", () => {
	const panel = createChatPanel();
	panel.appendUser("question");
	const message = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "" },
			{ type: "text", text: "Both workers are done and the 16 tests pass.\n\n", pancodeNarrationSummary: true },
			{ type: "toolCall", id: "call-1", name: "finish", arguments: { state: "done" } },
		],
		stopReason: "toolUse",
		usage: { input: 1, output: 1, totalTokens: 2 },
	};
	panel.applyEvent({ type: "message_start", message } as never);
	panel.applyEvent({ type: "message_end", message } as never);
	panel.applyEvent({ type: "agent_end", messages: [message] } as never);
	const rendered = screen(panel);
	const note = rendered.indexOf("│ Thinking · summarized by provider\n");
	ok(note >= 0, rendered);
	ok(rendered.indexOf("Both workers are done and the 16 tests pass.") > note, rendered);
	doesNotMatch(rendered, /Summary only/u);
});

test("a replayed receipt splits work from the operator wait the live run recorded", () => {
	const panel = createChatPanel();
	panel.appendUser("question");
	const message = {
		role: "assistant",
		content: [{ type: "text", text: "Answer." }],
		stopReason: "stop",
		usage: { input: 1, output: 1, totalTokens: 2 },
	};
	panel.applyEvent({ type: "message_start", message } as never);
	panel.applyEvent({ type: "message_end", message } as never);
	panel.applyEvent({
		type: "agent_end",
		messages: [message],
		replayed: { elapsedMs: 50_000, humanWaitMs: 30_000 },
	} as never);
	match(screen(panel), /20s work · 30s waiting on you/u);
});

test("a cold load keeps its admission start timestamp and closes cleanly when admitted", () => {
	const at = 1_000_000;
	const facts: ModelRequestFacts = {
		sentAt: at,
		modelId: "cold-a",
		firstByteAt: null,
		bytesObservable: true,
		probedResidency: "absent",
	};
	applyModelAdmission(facts, { stage: "loading", model: "cold-a", evidence: "requested" }, at);
	applyModelAdmission(facts, { stage: "loading", model: "cold-a", evidence: "reported" }, at + 500);
	strictEqual(facts.admission?.since, at);
	applyModelAdmission(facts, { stage: "admitted" }, at + 20_000);
	strictEqual(facts.admission, null);
	strictEqual(facts.sentAt, at + 20_000);
});

test("a reconcile that holds a request past the stuck threshold is not silence", () => {
	const machine = reducer();
	waitingOnModel(machine);
	const facts: ModelRequestFacts = {
		sentAt: machine.now(),
		firstByteAt: null,
		bytesObservable: true,
		admission: { stage: "lock", holder: null, since: machine.now() },
	};
	machine.apply({ type: "message_start" });
	const status = machine.current();
	const held = reduceStatus(
		{ ...status, modelRequest: facts },
		{ type: "watchdog_tick" },
		{
			now: machine.now() + STUCK_AFTER_MS + 1_000,
			localRuntime: false,
			modelRequest: facts,
		},
	);
	strictEqual(held.phase, "waiting_model");
	strictEqual(held.watchdogTier, 0);
});

test("a probe's word stands on a target PanCode only observes and yields to a reconcile that looked", () => {
	const at = 1_000_000;
	const fresh = (): ModelRequestFacts => ({
		sentAt: at,
		firstByteAt: null,
		bytesObservable: true,
		probedResidency: "absent",
	});
	const observed = fresh();
	applyModelAdmission(observed, { stage: "admitted" }, at + 1);
	strictEqual(observed.probedResidency, "absent");
	strictEqual(observed.sentAt, at);
	const looked = fresh();
	applyModelAdmission(looked, { stage: "resident" }, at + 1);
	applyModelAdmission(looked, { stage: "admitted" }, at + 2);
	strictEqual(looked.probedResidency, undefined);
});

test("retryWaitCause classifies provider wait reasons and leaves unknown 503 unclassified", () => {
	strictEqual(retryWaitCause({ kind: "model-loading", message: "Model is unloaded." }), "model-loading");
	strictEqual(retryWaitCause({ kind: "transient-provider", message: "503: server overloaded" }), "capacity");
	strictEqual(retryWaitCause({ kind: "transient-provider", message: "429 too many requests" }), "rate-limit");
	strictEqual(retryWaitCause({ kind: "transient-provider", message: "503: unavailable" }), null);
});

test("a reconcile reports the switch it makes and the restore a failed load forces, in order", async () => {
	const events: ModelAdmissionEvent[] = [];
	const connectionKey = "http://st2-reconcile.example";
	markPancodeLoaded(connectionKey, "old");
	await rejects(
		reconcileResidency({
			connectionKey,
			connectionId: "router",
			runtimeId: "llamacpp",
			keepModelId: "new",
			managed: true,
			strategy: "router",
			ttlMs: 0,
			capacity: async () => 1,
			listResident: async () => [{ modelId: "old" }],
			unload: async () => {},
			load: async () => {
				events.push({ stage: "loading", model: "new", evidence: "requested" });
				throw new Error("load refused");
			},
			reloadEvicted: async () => {},
			withLock: (_key, fn) => fn(),
			onAdmission: (event) => events.push(event),
		}),
		/load refused/,
	);
	deepStrictEqual(
		events.map((event) => event.stage),
		["switching", "loading", "restoring"],
	);
});

test("an outward call is not titled a workspace action", () => {
	const decision = (exposure?: "outward"): SafetyDecision =>
		({
			kind: "ask",
			classification: { actionClass: "execute", reasons: [], ...(exposure ? { exposure } : {}) },
		}) as never;
	const push = { tool: "bash", args: { command: "git push origin main" } };
	strictEqual(mainCallExposure(push, decision("outward")), "outward");
	strictEqual(mainCallExposure({ tool: "bash", args: { command: "npm publish" } }, decision()), "outward");
	strictEqual(mainCallExposure({ tool: "bash", args: { command: "npm test" } }, decision()), "local");
	const view: ApprovalRequestView = {
		requestId: "req",
		tool: "bash",
		actionClass: "execute",
		axis: { kind: "autonomy", level: "default" },
		origin: { kind: "main" },
		exposure: "outward",
		reason: "bash needs approval",
	};
	match(permissionRailTitle(view, { actor: "PanCode", room: 80 }), /outward consequence/u);
	doesNotMatch(permissionRailTitle(view, { actor: "PanCode", room: 80 }), /workspace action/u);
});

test("a 40x15 card shows the effect and every choice without scrolling, and leaves no label alone", () => {
	const view: ApprovalRequestView = {
		requestId: "req",
		tool: "bash",
		actionClass: "execute",
		axis: { kind: "autonomy", level: "default" },
		origin: { kind: "main" },
		exposure: "outward",
		reason: "bash needs approval",
		target: "git push origin main",
		consequence: ["Publishes to origin"],
	};
	const body = createPermissionOverlayBody(
		view,
		undefined,
		undefined,
		() => "PanCode's safety judge gave no verdict because its answer could not be read.",
		() => 298_000,
	);
	body.setBodyRows(8);
	const rows = body.render(36).map((row) => stripTerminalSequences(row).trimEnd());
	strictEqual(rows.length, 8);
	const card = rows.join("\n");
	match(card, /effect\s+Publishes to origin/u);
	match(card, /\[Enter\] allow/u);
	match(card, /\[Esc\] deny/u);
	match(card, /\[Alt\+X\] deny and stop/u);
	match(card, /4:58 denies/u, "the timer stays on screen beside the position");
	for (const row of rows) doesNotMatch(row, /^(?:rule|effect|advisory)$/u);
});

test("a worker card's stop does not promise to end a main turn that is not running", () => {
	const view: ApprovalRequestView = {
		requestId: "req",
		tool: "bash",
		actionClass: "execute",
		axis: { kind: "autonomy", level: "default" },
		origin: { kind: "worker", agentId: "coder", runId: "run" },
		reason: "bash needs approval",
	};
	const stopRow = (running: boolean): string => {
		const body = createPermissionOverlayBody(view, undefined, undefined, undefined, undefined, undefined, () => running);
		return body
			.render(200)
			.map((row) => stripTerminalSequences(row))
			.join("\n");
	};
	match(stopRow(false), /no main turn is running/u);
	doesNotMatch(stopRow(false), /ends the main/u);
	match(stopRow(true), /ends the main turn/u);
});

/** A chain of failures that each state their own wait, driven to its settle on a mocked clock. */
async function statedWaitChain(c: TestContext, waitsSeconds: ReadonlyArray<number>) {
	c.mock.timers.enable({ apis: ["setTimeout"] });
	let clock = 0;
	c.mock.method(performance, "now", () => clock);
	const failure = (seconds: number): Record<string, unknown> => ({
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "429 rate_limit_error: slow down",
		retryAfterMs: seconds * 1000,
		timestamp: Date.now(),
	});
	let sent = 0;
	const runtime = {
		runtimeId: "openai-compat",
		runtimeResolution: { contextWindowDetails: { effectiveContextWindow: 131072 } },
		agent: {
			state: { messages: [] as unknown[], errorMessage: undefined as string | undefined },
			async continue() {
				sent += 1;
				const next = waitsSeconds[sent];
				this.state.messages.push(
					next !== undefined
						? failure(next)
						: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: Date.now() },
				);
			},
		},
	} as unknown as AgentRuntime;
	const state = createTurnState();
	const statuses: RetryStatusPayload[] = [];
	const recovery = createTurnRecovery({
		state,
		isYolo: () => false,
		turnIdentity: () => state,
		persistence: { appendRetryStatus() {}, wasPersisted: () => true } as unknown as TurnRecoveryDeps["persistence"],
		context: {} as unknown as TurnRecoveryDeps["context"],
		retrySettings: () => ({ ...DEFAULT_RETRY_SETTINGS, maxDelayMs: 5000 }),
		markPersistedUserEcho: async (_text, prompt) => prompt(),
		emitRetryStatus: (status) => {
			statuses.push(status);
		},
		emitFailureMessage() {},
		emitNotice() {},
	});
	let done = false;
	void recovery
		.runTransientRetryChain(runtime, "request", {
			stopReason: "error",
			errorMessage: "429 rate_limit_error: slow down",
			message: failure(waitsSeconds[0] ?? 0) as never,
		})
		.then(() => {
			done = true;
		});
	for (let tick = 0; !done && tick < 20_000; tick++) {
		await nextLoop();
		clock += 1000;
		c.mock.timers.tick(1000);
	}
	strictEqual(done, true);
	const delays = statuses.filter((status) => status.phase === "scheduled").map((status) => status.delayMs);
	return { delays, sent, state, last: statuses.at(-1) };
}

test("a stated wait is sat out whole in attended mode, past maxDelayMs and without spending attempts", async (c) => {
	const { delays, sent, last, state } = await statedWaitChain(c, [12, 12, 12, 12, 12]);
	deepStrictEqual(delays, [12_000, 12_000, 12_000, 12_000, 12_000]);
	strictEqual(sent, 5);
	strictEqual(last?.phase, "recovered");
	strictEqual(last?.attempt, 5);
	strictEqual(state.continuation.stop, null);
});

test("stated waits that add up past the hour stop before the wait that would cross it, with no partial wait", async (c) => {
	const { delays, sent, last, state } = await statedWaitChain(c, [2400, 2400]);
	deepStrictEqual(delays, [2_400_000]);
	strictEqual(sent, 1);
	strictEqual(last?.phase, "exhausted");
	strictEqual(last?.waitBudgetMs, RATE_LIMIT_WAIT_BUDGET_MS);
	strictEqual(last?.waitedMs, 2_400_000);
	strictEqual(state.continuation.stop?.cause, "wait_past_budget");
	match(
		formatRetryStatus(last as RetryStatusPayload),
		/stopped without retrying: provider asked to wait 40m after waiting 40m/u,
	);
});

test("a wait of exactly the budget is honoured, and one past it sends nothing and claims no retries", async (c) => {
	const exact = await statedWaitChain(c, [3600]);
	deepStrictEqual(exact.delays, [RATE_LIMIT_WAIT_BUDGET_MS]);
	strictEqual(exact.last?.phase, "recovered");
	c.mock.timers.reset();
	const past = await statedWaitChain(c, [7200]);
	deepStrictEqual(past.delays, []);
	strictEqual(past.sent, 0);
	strictEqual(past.last?.attempt, 0);
	match(formatRetryStatus(past.last as RetryStatusPayload), /provider asked to wait 2h, and PanCode waits at most 1h/u);
	doesNotMatch(formatRetryStatus(past.last as RetryStatusPayload), /exhausted/u);
});

test("a provider's waits count up against no limit, and PanCode's own retries still read against theirs", async (c) => {
	const chain = await statedWaitChain(c, [1, 1, 1, 1, 1]);
	strictEqual(chain.last?.phase, "recovered");
	strictEqual(chain.last?.providerWaits, 5);
	strictEqual(formatRetryStatus(chain.last as RetryStatusPayload), "recovered after 5 provider waits");

	const third = { attempt: 3, maxAttempts: 3, providerWaits: 3, onProviderWait: true };
	const row = (status: Partial<RetryStatusPayload>) =>
		formatRetryStatus({ ...third, phase: "scheduled", delayMs: 8000, ...status } as RetryStatusPayload);
	match(row({ retryAfterMs: 8000 }), /^3rd provider wait: will retry in 8s, provider asked to wait 8s/u);
	match(row({ phase: "retrying" }), /^retrying after 3rd provider wait/u);
	match(row({ phase: "cancelled" }), /^cancelled during 3rd provider wait/u);

	// Two waits and one retry of PanCode's own: the limit counts only what it limits.
	const mixed = { attempt: 3, maxAttempts: 3, providerWaits: 2 };
	match(formatRetryStatus({ ...mixed, phase: "retrying" }), /^provider retry 1\/3 running/u);
	strictEqual(formatRetryStatus({ ...mixed, phase: "recovered" }), "recovered after 2 provider waits and 1 retry");
});

test("the receipt keeps a provider's waits apart from retries", () => {
	const panel = createChatPanel({ now: () => 1_000 });
	panel.appendUser("hello");
	panel.applyEvent({ type: "agent_start" } as never);
	for (const event of failedAttempt(1)) panel.applyEvent(event as never);
	const answer = {
		role: "assistant",
		content: [{ type: "text", text: "Recovered answer." }],
		stopReason: "stop",
		usage: { input: 1, output: 1, totalTokens: 2 },
	};
	panel.applyEvent({
		type: "retry_status",
		status: { phase: "retrying", attempt: 3, maxAttempts: 3, providerWaits: 2 },
	} as never);
	panel.applyEvent({ type: "agent_start" } as never);
	panel.applyEvent({ type: "message_start", message: answer } as never);
	panel.applyEvent({ type: "message_end", message: answer } as never);
	panel.applyEvent({ type: "agent_end", messages: [answer] } as never);
	const output = screen(panel);
	match(output, /2 provider waits, 1 retry/u);
	doesNotMatch(output, /3 retries/u);
});

test("formatStatedWait uses the units a person plans by", () => {
	deepStrictEqual([48_000, 60_000, 3_412_000, 3_600_000, 5_400_000, 7_200_000].map(formatStatedWait), [
		"48s",
		"1m",
		"56m52s",
		"1h",
		"1h30m",
		"2h",
	]);
});

test("Pi's fail-fast text for a wait past its cap still names the wait", () => {
	strictEqual(statedRetryWaitMs(null, "Server requested 7200s retry delay (max: 5s). 429 slow down"), 7_200_000);
	strictEqual(statedRetryWaitMs(null, "429 quota exceeded, retry-after: 60"), null);
	strictEqual(statedRetryWaitMs(null, "400 bad request, retry-after: 60"), null);
});

test("a run reads as no answer whenever nothing answers it, including after tools or bare finish", () => {
	const markup = '<tool_call>\n{"name": "edit", "arguments": {}}\n</tool_call>';
	const reply = (content: unknown[], stopReason = "stop") => ({ role: "assistant", content, stopReason }) as never;
	const thinking = (text: string) => ({ type: "thinking", thinking: text });
	const text = (value: string) => ({ type: "text", text: value });
	const worked = { role: "toolResult", toolName: "bash", isError: false } as never;
	const failed = { role: "toolResult", toolName: "bash", isError: true } as never;
	const cause = (messages: never[]) => {
		const ending = classifyTurnEnding(messages);
		return ending?.kind === "no_answer" ? ending.cause : (ending?.kind ?? null);
	};

	strictEqual(cause([reply([thinking(`Now the edit. ${markup}`)])]), "tool_call_in_reasoning");
	strictEqual(cause([worked, reply([thinking(markup)])]), "tool_call_in_reasoning");
	strictEqual(cause([reply([text(markup)])]), "tool_call_as_text");
	strictEqual(cause([reply([thinking("Nothing further to add.")])]), "reasoning_only");
	strictEqual(cause([reply([])]), "empty");
	strictEqual(cause([failed, reply([])]), "empty");
	strictEqual(cause([worked, reply([])]), "empty");
	strictEqual(
		cause([worked, reply([{ type: "toolCall", id: "f1", name: "finish", arguments: { state: "done" } }], "toolUse")]),
		"finish_without_reply",
	);
	// Reasoning may quote markup on the way to a real answer, and prose may quote it too.
	strictEqual(cause([reply([thinking(markup), text("Fixed it.")])]), null);
	strictEqual(cause([reply([text(`The model wrote ${markup} here.`)])]), null);
	// Every other stop has its own report.
	strictEqual(cause([reply([], "length")]), null);
	strictEqual(cause([reply([], "error")]), null);
	strictEqual(cause([reply([{ type: "toolCall", id: "a", name: "bash", arguments: {} }], "toolUse")]), null);
});

test("a reply that ended on a call to a session tool is told apart from one that quotes markup", () => {
	const markup = (tool: string) => `<tool_call>\n{"name": "${tool}", "arguments": {"path": "a"}}\n</tool_call>`;
	const onSurface = (tool: string) => tool === "edit" || tool === "read";
	const read = (text: string) => readTrailingWrittenCalls(text, onSurface)?.tools ?? null;

	deepStrictEqual(read(`I will apply the fix now. ${markup("edit")}`), ["edit"]);
	deepStrictEqual(read(`Reading both.\n${markup("read")}\n${markup("edit")}`), ["read", "edit"]);
	deepStrictEqual(read("Let me look.\n<function=read><parameter=path>a</parameter></function>"), ["read"]);
	deepStrictEqual(read("<tool_call><function=read><parameter=path>a</parameter></function></tool_call>"), ["read"]);
	// An opener carrying attributes names the tool itself (c2b-2b): haiku ended a turn on this and it sealed succeeded.
	const attributed = `Part 4 has no FACT 3. Reading part 5 next.\n\n<tool_call id="toolu_part5_read" name="read">{"path":"docs/part5.md","offset":1}</tool_call>`;
	deepStrictEqual(read(attributed), ["read"]);
	strictEqual(read(`Another agent uses this.\n<tool_call name="get_weather">{"city":"x"}</tool_call>`), null);
	// A quote: mid-text, finishing a sentence, inside a fence, not a tool here, or not a call at all.
	strictEqual(read(`The model wrote ${markup("edit")} here.`), null);
	strictEqual(read(`The model wrote ${markup("edit")}`), null);
	strictEqual(read(`Like this:\n\n\`\`\`\n${markup("edit")}\n\`\`\``), null);
	strictEqual(read(`Like this:\n\n\`\`\`\n${markup("edit")}`), null);
	strictEqual(read(`Another agent uses this.\n${markup("get_weather")}`), null);
	strictEqual(read("The opener is written <tool_call> in the template."), null);
	strictEqual(read("Done.\n<tool_call>\n{not json}\n</tool_call>"), null);

	const reply = (text: string) => {
		const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as never;
		noteWrittenCalls(message, onSurface);
		return message;
	};
	const announced = classifyTurnEnding([reply(`I will apply the fix now. ${markup("edit")}`)]);
	strictEqual(announced?.kind === "no_answer" ? announced.cause : announced?.kind, "tool_call_announced");
	const fake = classifyTurnEnding([reply(attributed)]);
	strictEqual(fake?.kind === "no_answer" ? fake.cause : fake?.kind, "tool_call_announced");
	const answered = reply(`The bug is on line 4, and nothing was changed.\n\n${markup("edit")}`);
	deepStrictEqual(classifyTurnEnding([answered]), { kind: "call_not_run", toolsRan: 0, writtenTools: ["edit"] });
	strictEqual(
		proseBeforeWrittenCalls(answered, `The bug is on line 4, and nothing was changed.\n\n${markup("edit")}`),
		"The bug is on line 4, and nothing was changed.",
	);
	strictEqual(classifyTurnEnding([reply(`The model wrote ${markup("edit")} here.`)]), null);
});

test("a no-answer receipt says why, with or without usage, and never wears the green check", () => {
	const message = {
		role: "assistant",
		content: [{ type: "thinking", thinking: "<tool_call>\n{}\n</tool_call>" }],
		stopReason: "stop",
	};
	const panel = createChatPanel({ now: () => 1_000 });
	panel.appendUser("fix it");
	panel.applyEvent({ type: "agent_start" } as never);
	panel.applyEvent({ type: "message_start", message } as never);
	panel.applyEvent({ type: "message_end", message } as never);
	panel.applyEvent({ type: "agent_end", messages: [message] } as never);
	const output = screen(panel);
	doesNotMatch(output, /✓/u);
	match(output, /No answer/u);
	match(output, /into its reasoning/u);
	strictEqual(
		buildSummary({
			startedAt: 0,
			endedAt: 1,
			modelId: "m",
			connectionId: "t",
			messages: [message] as never,
			watchdogPeak: 0,
			cancelled: false,
		}).stopReason,
		"no_answer",
	);
});

test("each provider failure names its own way out", () => {
	const route = { connectionId: "gw", url: "http://gw.test:4000" };
	const refused = providerFailureAdvice({ ...route, stage: "auth", errorClass: "http_401" });
	match(refused, /^pancode configure --id gw replaces it/u);
	const cut = providerFailureAdvice({ ...route, stage: "transport", errorClass: "stream_dropped", partialReply: true });
	match(cut, /Up recalls your message, Enter resends/u);
	match(cut, /The model will not see the partial reply\./u);
	doesNotMatch(cut, /configure/u);
	doesNotMatch(providerFailureAdvice({ ...route, stage: "provider", errorClass: "http_503" }), /configure/u);
	match(
		providerFailureAdvice({ ...route, stage: "provider", errorClass: "http_400" }),
		/pancode configure --id gw edits this connection/u,
	);
});

test("a provider failure leads with a plain sentence and the rail gives the block's way out", () => {
	const route = { connectionId: "gw", url: "http://gw.test:4000" };
	const dropped = { ...route, stage: "transport", errorClass: "stream_dropped", partialReply: true };
	strictEqual(providerFailureHeadline(dropped), "The connection dropped before the reply finished.");
	strictEqual(providerFailureRailFacts(dropped)?.cause.text, "connection dropped");
	const refused = { ...route, stage: "auth", errorClass: "http_401" };
	strictEqual(providerFailureHeadline(refused), "The provider refused the credential.");
	strictEqual(providerFailureRailFacts(refused)?.way?.text, "pancode configure --id gw");
	match(
		providerFailureEvidence(refused, '401 {"error":{"message":"bad key"}}'),
		/gw at http:\/\/gw\.test:4000 · HTTP 401; bad key/u,
	);
	strictEqual(providerFailureHeadline({ ...route, stage: "admission", errorClass: "admission_refused" }), null);
	doesNotMatch(presentProviderError("Provider stream ended before a finish reason was received."), /finish reason/u);
});

test("terminal provider quota exhaustion skips retries, reports reset and local continuation, and surfaces OpenRouter upstream metadata", () => {
	const dailyBody =
		'429: {"message":"Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day.","code":429,"metadata":{"headers":{"X-RateLimit-Reset":"1764460800000"}}}';
	strictEqual(
		classifyRecoveryFailure({ runtimeId: "openrouter", message: dailyBody, status: 429 }).kind,
		"terminal-provider",
	);
	strictEqual(isRetryableErrorMessage(dailyBody), false);
	strictEqual(isRateLimitErrorMessage(dailyBody), false);
	strictEqual(classifyCallFailure(dailyBody, { invoked: true, httpStatus: 429 }).errorClass, "usage_limit_reached");
	const parsed = parseProviderQuotaExhaustion(dailyBody);
	strictEqual(parsed?.kind, "free-daily");
	strictEqual(parsed?.resetAt, formatRateLimitResetHeader("1764460800000"));
	strictEqual(parseProviderQuotaExhaustion("Error: disk quota exhausted"), null);
	strictEqual(parseProviderQuotaExhaustion("inotify watch usage limit reached"), null);
	strictEqual(
		parseProviderQuotaExhaustion("Antigravity quota exhausted for gemini-x-high; resets at 2026-11-21T01:00:00.000Z"),
		null,
	);
	const perMinute =
		"429 Quota exceeded for quota metric 'Generate Content API requests per minute' and limit 'GenerateContent request limit per minute'";
	strictEqual(parseProviderQuotaExhaustion(perMinute), null);
	strictEqual(classifyCallFailure(perMinute, { invoked: true, httpStatus: 429 }).errorClass, "http_429");
	const quotaRoute = {
		connectionId: "openrouter",
		stage: "provider",
		errorClass: "usage_limit_reached",
		quotaKind: "free-daily" as const,
		quotaResetAt: "2025-11-30 00:00 UTC",
	};
	match(providerFailureHeadline(quotaRoute) ?? "", /free daily quota is used up\. Resets 2025-11-30 00:00 UTC\./u);
	match(providerFailureAdvice(quotaRoute), /did not switch routes.*locally without the agent/u);
	doesNotMatch(providerFailureRailFacts(quotaRoute)?.way?.text ?? "", /Up resends/u);
	const headlessQuota = assistantError({
		role: "assistant",
		stopReason: "error",
		errorMessage: dailyBody,
		failureRoute: quotaRoute,
	} as never);
	match(headlessQuota ?? "", /free daily quota is used up\. Resets 2025-11-30 00:00 UTC\./u);
	match(headlessQuota ?? "", /did not switch routes.*locally without the agent/u);

	const upstream429 =
		'429: {"message":"Provider returned error","code":429,"metadata":{"raw":"google/gemma-4-31b-it:free is temporarily rate-limited upstream. Please retry shortly, Bearer sk-secret-token-123456","provider_name":"Google AI Studio"}}';
	strictEqual(
		classifyRecoveryFailure({ runtimeId: "openrouter", message: upstream429, status: 429 }).kind,
		"transient-provider",
	);
	const tuiUpstream = presentProviderError(upstream429);
	match(tuiUpstream, /Google AI Studio: google\/gemma-4-31b-it:free is temporarily rate-limited upstream/u);
	doesNotMatch(tuiUpstream, /Provider returned error/u);
	doesNotMatch(tuiUpstream, /sk-secret-token-123456/u);
	const headlessUpstream = assistantError({
		role: "assistant",
		stopReason: "error",
		errorMessage: upstream429,
	} as never);
	match(headlessUpstream ?? "", /Google AI Studio: google\/gemma-4-31b-it:free is temporarily rate-limited upstream/u);
	doesNotMatch(headlessUpstream ?? "", /sk-secret-token-123456/u);
});

test("a standing warning keeps the footer slot over what just happened, and compact shows neither info nor success", () => {
	const notice = (
		id: string,
		level: Notification["level"],
		addedAt: number,
		expiresAt: number | null,
	): Notification => ({
		id,
		key: null,
		level,
		text: id,
		addedAt,
		expiresAt,
	});
	const standing = notice("standing", "warning", 1_000, 121_000);
	const applied = notice("applied", "success", 5_000, 17_000);
	strictEqual(topNotification([standing, applied], 6_000)?.id, "standing");
	strictEqual(topNotification([standing, applied], 18_000)?.id, "standing");
	strictEqual(topNotification([applied], 6_000, "info")?.id, "applied");
	strictEqual(topNotification([applied], 6_000, "warning"), undefined);
	strictEqual(topNotification([standing, notice("older", "info", 500, 12_000)], 6_000)?.id, "standing");
	strictEqual(topNotification([standing, notice("tip: keys", "info", 5_000, 17_000)], 6_000)?.id, "standing");
	strictEqual(topNotification([notice("fault", "error", 1_000, null), applied], 6_000)?.id, "fault");
});

function manualWindows(denyResult = true) {
	let at = 0;
	const timers = new Map<number, { fire: () => void; dueAt: number }>();
	let nextId = 0;
	const denials: string[] = [];
	const windows = createWorkerApprovalWindows({
		now: () => at,
		setTimer: (callback, ms) => {
			nextId += 1;
			timers.set(nextId, { fire: callback, dueAt: at + ms });
			return nextId;
		},
		clearTimer: (handle) => {
			timers.delete(handle as number);
		},
	});
	return {
		windows,
		denials,
		open(requestId: string, windowMs = 120_000, extend?: (holdMs: number) => boolean): void {
			windows.open({
				runId: "run",
				agentId: "coder",
				requestId,
				windowMs,
				fallback: "deny",
				deny: () => {
					denials.push(requestId);
					return denyResult;
				},
				...(extend !== undefined ? { extend } : {}),
			});
		},
		advance(ms: number): void {
			at += ms;
			for (const [id, timer] of [...timers]) {
				if (timer.dueAt > at) continue;
				timers.delete(id);
				timer.fire();
			}
		},
	};
}

test("a parent-owned worker window answers with a timeout at its end, and a late answer is known to be late", () => {
	const rig = manualWindows();
	rig.open("ask");
	rig.advance(119_000);
	deepStrictEqual(rig.denials, []);
	strictEqual(rig.windows.read("ask")?.remainingMs, 1_000);
	rig.advance(1_000);
	deepStrictEqual(rig.denials, ["ask"]);
	ok(rig.windows.isExpired("ask"), "an answer racing the denial reaches nothing");
	rig.windows.settle("ask");
	strictEqual(rig.windows.read("ask"), null);
});

test("a key holds a worker window until its ceiling, not forever, and the worker's backstop sits past that", () => {
	const rig = manualWindows();
	rig.open("ask");
	rig.advance(60_000);
	ok(rig.windows.hold("ask"));
	strictEqual(rig.windows.hold("ask"), false, "a second key cannot extend it");
	const held = rig.windows.read("ask");
	strictEqual(held?.held, true);
	strictEqual(held?.remainingMs, WORKER_APPROVAL_HOLD_CEILING_MS - 60_000);
	rig.advance(WORKER_APPROVAL_HOLD_CEILING_MS - 61_000);
	deepStrictEqual(rig.denials, [], "still held past the window it was given");
	rig.advance(1_000);
	deepStrictEqual(rig.denials, ["ask"]);
	ok(workerApprovalBackstopMs(120_000) > WORKER_APPROVAL_HOLD_CEILING_MS);
	ok(workerApprovalBackstopMs(3_600_000) > 3_600_000, "a window past the ceiling still ends before the backstop");
});

test("a person still at a held worker card renews it only through a worker that moves its backstop, never past the limit", () => {
	const rig = manualWindows();
	const sent: number[] = [];
	let honors = false;
	rig.open("ask", 120_000, (holdMs) => {
		if (honors) sent.push(holdMs);
		return honors;
	});
	ok(rig.windows.hold("ask"));
	rig.advance(5 * 60_000);
	strictEqual(rig.windows.hold("ask"), false, "a worker that cannot extend keeps the first ceiling");
	honors = true;
	ok(rig.windows.hold("ask"), "a key renews the hold a ceiling away from now");
	deepStrictEqual(sent, [WORKER_APPROVAL_HOLD_CEILING_MS], "the worker hears the new deadline before the window moves");
	strictEqual(rig.windows.read("ask")?.remainingMs, WORKER_APPROVAL_HOLD_CEILING_MS);
	strictEqual(rig.windows.read("ask")?.ceilingMs, 5 * 60_000 + WORKER_APPROVAL_HOLD_CEILING_MS);
	rig.advance(30_000);
	strictEqual(rig.windows.hold("ask"), false, "a renewal gaining under a minute sends nothing");
	strictEqual(sent.length, 1);
	let elapsed = 5 * 60_000 + 30_000;
	while (rig.denials.length === 0 && elapsed < 2 * WORKER_PERMISSION_HOLD_LIMIT_MS) {
		rig.advance(15_000);
		elapsed += 15_000;
		rig.windows.hold("ask");
	}
	deepStrictEqual(rig.denials, ["ask"], "however often renewed, the ask ends");
	strictEqual(elapsed, WORKER_PERMISSION_HOLD_LIMIT_MS, "at the hold limit counted from the ask opening");
	ok(
		sent.every((ms) => ms <= WORKER_APPROVAL_HOLD_CEILING_MS),
		"no renewal promises more than a ceiling from now",
	);
	ok(sent.length <= 60, `at most one hold frame a minute, sent ${sent.length}`);
});

test("an answered worker ask cannot be denied by its window afterwards", () => {
	const rig = manualWindows();
	rig.open("ask");
	rig.windows.settle("ask");
	rig.advance(WORKER_APPROVAL_HOLD_CEILING_MS);
	deepStrictEqual(rig.denials, []);
});

test("a queued worker ask starts its window again when the person shows up, never past its ceiling", () => {
	const rig = manualWindows();
	rig.open("queued");
	rig.advance(100_000);
	ok(rig.windows.restart("queued"));
	strictEqual(rig.windows.read("queued")?.remainingMs, 120_000);
	rig.advance(100_000);
	deepStrictEqual(rig.denials, []);
	ok(rig.windows.hold("queued"));
	strictEqual(rig.windows.restart("queued"), false, "a held window is not restarted");
});

test("only a denial on the permission_decision line can carry the timeout cause", () => {
	const demux = createWorkerStdinDemux();
	const seen: unknown[] = [];
	demux.feed(`${JSON.stringify({ not: "a spec" })}\n`);
	demux.readSpec().catch(() => {});
	demux.onPermissionDecision((decision) => seen.push(decision));
	demux.feed(`${JSON.stringify({ type: "permission_decision", requestId: "a", decision: "deny", cause: "timeout" })}\n`);
	demux.feed(
		`${JSON.stringify({ type: "permission_decision", requestId: "b", decision: "approve", cause: "timeout" })}\n`,
	);
	demux.feed(`${JSON.stringify({ type: "permission_decision", requestId: "c", decision: "deny" })}\n`);
	deepStrictEqual(seen, [
		{ requestId: "a", decision: "deny", cause: "timeout" },
		{ requestId: "b", decision: "approve" },
		{ requestId: "c", decision: "deny" },
	]);
});

test("a permission_hold frame round-trips at its version and a worker's backstop for it stays bounded", () => {
	const demux = createWorkerStdinDemux();
	const holds: unknown[] = [];
	demux.feed(`${JSON.stringify({ not: "a spec" })}\n`);
	demux.readSpec().catch(() => {});
	const frame: WorkerPermissionHoldFrame = {
		type: "permission_hold",
		version: WORKER_PERMISSION_HOLD_VERSION,
		requestId: "ask",
		holdMs: 900_000,
	};
	demux.feed(`${JSON.stringify(frame)}\n`);
	strictEqual(demux.droppedLineCount(), 1, "a hold before its handler is dropped, not buffered");
	demux.onPermissionHold((hold) => holds.push(hold));
	demux.feed(`${JSON.stringify(frame)}\n`);
	demux.feed(`${JSON.stringify({ ...frame, version: 2 })}\n`);
	demux.feed(`${JSON.stringify({ ...frame, holdMs: WORKER_PERMISSION_HOLD_LIMIT_MS + 1 })}\n`);
	demux.feed(`${JSON.stringify({ ...frame, holdMs: 0 })}\n`);
	demux.feed(`${JSON.stringify({ ...frame, requestId: "" })}\n`);
	deepStrictEqual(holds, [{ requestId: "ask", holdMs: 900_000 }]);
	strictEqual(demux.droppedLineCount(), 5);
	const margin = WORKER_APPROVAL_BACKSTOP_MARGIN_MS;
	strictEqual(
		permissionHoldBackstopAt({ openedAt: 0, now: 600_000, holdMs: 900_000, currentAt: 0 }),
		1_500_000 + margin,
	);
	strictEqual(
		permissionHoldBackstopAt({ openedAt: 0, now: 3_500_000, holdMs: 900_000, currentAt: 0 }),
		WORKER_PERMISSION_HOLD_LIMIT_MS + margin,
		"never past the limit counted from the ask opening",
	);
	strictEqual(
		permissionHoldBackstopAt({ openedAt: 0, now: 0, holdMs: 1_000, currentAt: 2_000_000 }),
		2_000_000,
		"a hold never brings the backstop forward",
	);
});

test("a worker's wait states when it ends, what happens then, and that it is held", () => {
	const fold = createWorkerProgressFold();
	fold.observe({ type: "pancode_permission_escalated", payload: { requestId: "ask", tool: "bash" } });
	strictEqual(workerActivityWords(fold.snapshot()), "needs approval", "no window, no claimed end");
	fold.observe({
		type: "pancode_permission_window",
		payload: { requestId: "ask", held: false, expiresAt: 119_000, fallback: "deny" },
	});
	strictEqual(workerActivityWords(fold.snapshot(), { now: 0 }), "needs approval · denied in 1:59");
	strictEqual(workerActivityWords(fold.snapshot(), { now: 0, room: 30 }), "your approval · denied in 1:59");
	fold.observe({
		type: "pancode_permission_window",
		payload: { requestId: "ask", held: true, expiresAt: 822_000, fallback: "fail" },
	});
	strictEqual(workerActivityWords(fold.snapshot(), { now: 0 }), "needs approval · held · run fails in 13:42");
	fold.observe({ type: "pancode_permission_resolved", payload: { requestId: "ask", tool: "bash" } });
	strictEqual(fold.snapshot().approvalWindow, undefined);
	strictEqual(fold.snapshot().awaitingApproval, undefined);
});

test("a worker card with a parent-owned window offers the hold, then says it is held and when it still ends", () => {
	const view: ApprovalRequestView = {
		requestId: "req",
		tool: "bash",
		actionClass: "execute",
		axis: { kind: "autonomy", level: "default" },
		origin: { kind: "worker", agentId: "coder", runId: "run" },
		reason: "bash needs approval",
	};
	const card = (window: { remainingMs: number; held: boolean } | null, seen: ApprovalRequestView = view): string =>
		createPermissionOverlayBody(
			seen,
			undefined,
			undefined,
			undefined,
			() => (window === null ? 119_000 : null),
			undefined,
			undefined,
			() => window,
		)
			.render(200)
			.map((row) => stripTerminalSequences(row).trim())
			.join(" ");
	match(card({ remainingMs: 119_000, held: false }), /No answer in 1:59 denies this call.*Any key holds the card\./u);
	const held = card({ remainingMs: 822_000, held: true });
	match(held, /Extended for you\. No answer in 13:42 denies this call/u);
	doesNotMatch(held, /Any key holds/u);
	match(card(null), /No key pauses this\./u, "a window inside the worker makes no promise a key can keep");
	const owned = card(null, { ...view, origin: { kind: "worker", agentId: "coder", runId: "run", endsWithTurn: true } });
	match(owned, /ends the main turn, which also stops this worker/u);
});

test("an approved worker shell call is not promised outside its sandbox: the card says writes there still fail", () => {
	const bus = createTelemetryHub();
	const views: ApprovalRequestView[] = [];
	let state: OverlayState = "closed";
	const lifecycle = createOverlayPermissionLifecycle({
		bus,
		dispatch: { workerRunShellConfined: (runId) => runId === "confined" },
		getAutonomy: () => "default",
		getOverlayState: () => state,
		openPermissionOverlay: (view) => {
			views.push(view);
			state = "permission-confirm";
			return true;
		},
		closeOverlay: () => {
			state = "closed";
			lifecycle.onPermissionOverlayClosed();
		},
		appendNotice: () => {},
		applyApprovalState: () => {},
		requestRender: () => {},
		stopActiveTurn: () => {},
	});
	const ask = (requestId: string, runId: string, tool: string): string => {
		bus.emit("approval.requested", {
			tool,
			actionClass: "system_modify",
			requestId,
			requestedBy: runId,
			origin: `worker:${runId}`,
			agentId: "coder",
			target: "touch ../outside-a.txt",
			timeoutMs: 120_000,
			fallback: "deny",
			escalation: true,
		});
		lifecycle.cancel();
		const view = views.at(-1);
		if (view === undefined) throw new Error("no card opened");
		return createPermissionOverlayBody(view)
			.render(200)
			.map((row) => stripTerminalSequences(row).trim())
			.join(" ");
	};
	match(ask("a", "confined", "bash"), /\[Enter\] allow\s+runs this one call in the sandbox; outside writes still fail/u);
	doesNotMatch(ask("b", "direct", "bash"), /sandbox/u, "a worker whose commands may run directly is promised nothing");
	doesNotMatch(ask("c", "confined", "write"), /sandbox/u, "a native write is not spawned through the sandbox");
	lifecycle.dispose();
});

test("a key on a worker card holds that ask, restarts the ones queued behind it, and the expiry says it was held", () => {
	const bus = createTelemetryHub();
	const holds: string[] = [];
	const restarts: string[] = [];
	const notices: string[] = [];
	const windows = new Map([
		[
			"first",
			{
				held: false,
				remainingMs: 100_000,
				ceilingMs: 900_000,
				ceilingRemainingMs: 880_000,
				fallback: "deny" as const,
				decider: "operator" as const,
			},
		],
		[
			"second",
			{
				held: false,
				remainingMs: 90_000,
				ceilingMs: 900_000,
				ceilingRemainingMs: 870_000,
				fallback: "deny" as const,
				decider: "operator" as const,
			},
		],
	]);
	const readers: Array<() => { remainingMs: number; held: boolean } | null> = [];
	let state: OverlayState = "closed";
	const lifecycle = createOverlayPermissionLifecycle({
		bus,
		dispatch: {
			workerPermissionWindow: (requestId) => windows.get(requestId) ?? null,
			holdWorkerPermission: (requestId) => {
				holds.push(requestId);
				const window = windows.get(requestId);
				if (window !== undefined) windows.set(requestId, { ...window, held: true });
				return true;
			},
			restartWorkerPermission: (requestId) => {
				restarts.push(requestId);
				return true;
			},
		},
		getAutonomy: () => "default",
		getOverlayState: () => state,
		openPermissionOverlay: (_view, _inspect, _invocation, _advisory, _countdown, workerWindow) => {
			if (state === "permission-confirm") return false;
			state = "permission-confirm";
			if (workerWindow !== undefined) readers.push(workerWindow);
			return true;
		},
		closeOverlay: () => {
			if (state !== "permission-confirm") return;
			state = "closed";
			lifecycle.onPermissionOverlayClosed();
		},
		appendNotice: (_level, text) => {
			notices.push(text);
		},
		applyApprovalState: () => {},
		requestRender: () => {},
		stopActiveTurn: () => {},
	});
	const ask = (requestId: string, runId: string): void => {
		bus.emit("approval.requested", {
			tool: "bash",
			actionClass: "execute",
			requestId,
			requestedBy: runId,
			origin: `worker:${runId}`,
			agentId: "coder",
			timeoutMs: 120_000,
			fallback: "deny",
			escalation: true,
		});
	};
	ask("first", "run-a");
	ask("second", "run-b");
	deepStrictEqual(readers[0]?.(), { remainingMs: 100_000, held: false });
	lifecycle.notePresence();
	deepStrictEqual(holds, ["first"]);
	deepStrictEqual(restarts, ["second"]);
	strictEqual(readers[0]?.()?.held, true);
	bus.emit("approval.resolved", {
		status: "denied",
		requestId: "first",
		decidedBy: "timeout",
		fallback: "deny",
		at: 0,
	} as never);
	match(notices.at(-1) ?? "", /nobody answered in the 15m00s it was held/u);
	lifecycle.dispose();
});

test("a session that no longer holds a worker's ask never answers it; the card returns when its holder is current", () => {
	const bus = createTelemetryHub();
	const notices: string[] = [];
	const opened: string[] = [];
	const answered: string[] = [];
	// The fork session-f adopted the parent's ask (bt-11), so the parent, resumed, only sees it.
	let current = "session-p";
	let state: OverlayState = "closed";
	const lifecycle = createOverlayPermissionLifecycle({
		bus,
		dispatch: {
			workerPermissionRefusal: (runId) =>
				current === "session-f"
					? null
					: `the ask is held by session session-f (run '${runId}'); only that session can answer it. /resume session-f to answer it`,
			resolveWorkerPermission: (_runId, requestId, decision) => {
				answered.push(`${requestId}:${decision}`);
			},
		},
		getAutonomy: () => "default",
		getOverlayState: () => state,
		openPermissionOverlay: (view) => {
			if (state === "permission-confirm") return false;
			state = "permission-confirm";
			opened.push(view.tool);
			return true;
		},
		closeOverlay: () => {
			if (state !== "permission-confirm") return;
			state = "closed";
			lifecycle.onPermissionOverlayClosed();
		},
		appendNotice: (_level, text) => {
			notices.push(text);
		},
		applyApprovalState: () => {},
		requestRender: () => {},
		stopActiveTurn: () => {},
	});
	bus.emit("approval.requested", {
		tool: "bash",
		actionClass: "execute",
		requestId: "ask-p",
		requestedBy: "run-p",
		origin: "worker:run-p",
		agentId: "coder",
		timeoutMs: 120_000,
		fallback: "deny",
		escalation: true,
	});
	deepStrictEqual(opened, [], "the parent's card never offers the ask the fork holds");
	strictEqual(notices.length, 1);
	match(notices[0] ?? "", /coder's bash call needs approval, but the ask is held by session session-f \(run 'run-p'\)/u);
	match(notices[0] ?? "", /\/resume session-f to answer it\. Unanswered, it is denied when its window ends\./u);
	lifecycle.cancel();
	deepStrictEqual(answered, [], "no key in the parent reaches the ask the fork holds");

	current = "session-f";
	bus.emit("session.reattached", { sessionId: "session-f", via: "resume", at: 0 } as never);
	deepStrictEqual(opened, ["bash"], "the fork, current again, gets the card");
	lifecycle.confirm();
	deepStrictEqual(answered, ["ask-p:approve"]);
	lifecycle.dispose();
});

test("the rail beside a worker's ask states its expiry, and a short rail keeps the time before the words", () => {
	const progress = {
		phase: "tool",
		currentAction: null,
		awaitingApproval: true,
		approvalWindow: { expiresAt: 119_000, held: false, fallback: "deny", decider: "operator" },
	} as unknown as WorkerProgressSnapshot;
	const facts = (width: number) =>
		railDetail(
			{
				actor: "Judge-model",
				status: INITIAL_STATUS,
				workers: [{ agentId: "coder", status: "running", progress } as DispatchBoardRow],
				workerActivity: (row, room) => workerActivityWords(row.progress ?? progress, { now: 0, room }),
				background: [],
				now: 0,
			},
			width,
		);
	match(facts(100) ?? "", /^coder needs approval · denied in 1:59/u);
	match(facts(40) ?? "", /^coder needs approval · denied in 1:59/u);
	// A session that does not hold the ask cannot answer it (bt-11 l): the worker reads as running and the ask as its holder's.
	Object.assign(progress, { approvalWindow: { ...progress.approvalWindow, owner: "session-p" } });
	match(facts(100) ?? "", /^coder running · approval held by session session-p · denied in 1:59/u);
	strictEqual((facts(100) ?? "").includes("your approval"), false);
	match(facts(20) ?? "", /^coder running/u);
	// /fleet at 64 columns picks the form its activity column holds instead of cutting the long one to `appro…`.
	const fleetRow = {
		runId: "run-p",
		agentId: "coder",
		status: "running",
		elapsedMs: 20_000,
		usage: { kind: "pending" },
		progress,
	} as unknown as DispatchBoardRow;
	const table = runTableRows(dispatchBoardItems([fleetRow]), 64, { now: 0 })
		.map(stripTerminalSequences)
		.join("\n");
	match(table, /running · held by session session-p/u, table);
	doesNotMatch(table, /appro…/u);
});

test("the rail names who is working beside the main turn and what a card is not holding up", () => {
	const row = (agentId: string, phase: string, awaitingApproval = false) =>
		({
			agentId,
			status: "running",
			progress: { phase, currentAction: null, awaitingApproval },
		}) as unknown as DispatchBoardRow;
	const writing: AgentStatus = { ...INITIAL_STATUS, phase: "writing" };
	const facts = (workers: DispatchBoardRow[], status: AgentStatus = writing) => ({
		actor: "Judge-model",
		status,
		workers,
		workerActivity: (worker: DispatchBoardRow) => worker.progress?.phase ?? "",
		background: [],
		now: 0,
	});
	const two = [row("verifier", "writing"), row("coder", "thinking")];
	strictEqual(railDetail(facts(two), 100), "verifier writing · coder thinking");
	// A short rail keeps the count, and three workers name two.
	strictEqual(railDetail(facts(two), 30), "verifier writing · +1 more");
	strictEqual(railDetail(facts([...two, row("reviewer", "tool")]), 100), "verifier writing · coder thinking · +1 more");
	// The worker asking is the card, so the rail says what else goes on, whole or not at all.
	const asking = [row("coder", "tool", true), row("verifier", "writing")];
	const running = { streaming: true, parked: false };
	const idle = { streaming: false, parked: false };
	strictEqual(besideCardDetail(facts(asking), 80, running), "the main turn keeps running · verifier writing");
	strictEqual(besideCardDetail(facts(asking), 20, running), "verifier writing");
	strictEqual(besideCardDetail(facts(asking), 5, running), null);
	strictEqual(besideCardDetail(facts([row("coder", "tool", true)]), 80, idle), null);
	// The main turn's own parked call is the card, even with a worker's ask queued behind it.
	strictEqual(besideCardDetail(facts(asking), 80, { streaming: true, parked: true }), "verifier writing");
	// The main turn's own question is not the main turn running.
	const interviewing = {
		...INITIAL_STATUS,
		phase: "tool_running" as const,
		tool: { toolName: "ask_user" },
	} as unknown as AgentStatus;
	strictEqual(besideCardDetail(facts([row("verifier", "writing")], interviewing), 80, running), "verifier writing");
});

test("a route pick says what it does to the running turn, and only what is still true", () => {
	match(modelListTurnEffect("first-output") ?? "", /moves the waiting request/u);
	match(modelListTurnEffect("retry-wait") ?? "", /sends the request now/u);
	match(modelListTurnEffect("output") ?? "", /next turn, because output has started/u);
	match(modelListTurnEffect("tool") ?? "", /next turn, because a tool is running/u);
	strictEqual(modelListTurnEffect("idle"), null);
	const fits = { kind: "fits" } as const;
	match(routeTurnEffect("first-output", fits, "second") ?? "", /moves the waiting request to second/u);
	match(routeTurnEffect("retry-wait", fits, "second") ?? "", /sends the request to second/u);
	// Output arriving while the dialog is open changes the line, whatever the route's size.
	match(routeTurnEffect("output", fits, "second") ?? "", /next turn, because output has started/u);
	match(
		routeTurnEffect("first-output", { kind: "too-large", neededTokens: 13000, window: 8000 }, "small") ?? "",
		/next turn, because this conversation needs about 13.0k tokens and that model's window is 8.0k/u,
	);
	strictEqual(routeTurnEffect("first-output", { kind: "same" }, "same"), null);
	strictEqual(routeTurnEffect("idle", fits, "second"), null);
});

test("a moved request reads as a move, and the same model on another target names the targets", () => {
	const movedFrom = { connectionId: "a", modelId: "lab/first-model" };
	const movedTo = { connectionId: "b", modelId: "lab/second-model" };
	const moved = { phase: "moved", attempt: 1, maxAttempts: 1, movedFrom, movedTo } as const;
	strictEqual(
		formatRetryStatus({ ...moved, movedAborted: true }),
		"moved to Second-model · First-model had sent no output",
	);
	strictEqual(
		formatRetryStatus({ ...moved, movedAborted: false }),
		"moved to Second-model instead of waiting on First-model",
	);
	strictEqual(
		formatRetryStatus({ ...moved, movedTo: { connectionId: "b", modelId: movedFrom.modelId }, movedAborted: true }),
		"moved to b · a had sent no output",
	);
});

/** A ladder whose agent answers at once, for what a pick does to it. */
function movableLadder(retries: { enabled: boolean; maxRetries: number }) {
	let sent = 0;
	const runtime = {
		runtimeId: "openai-compat",
		runtimeResolution: { contextWindowDetails: { effectiveContextWindow: 131072 } },
		agent: {
			state: { messages: [] as unknown[], errorMessage: undefined as string | undefined },
			async continue() {
				sent += 1;
				this.state.messages.push({
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					stopReason: "stop",
					timestamp: Date.now(),
				});
			},
		},
	} as unknown as AgentRuntime;
	const state = createTurnState();
	const statuses: RetryStatusPayload[] = [];
	const from = { connectionId: "a", modelId: "first" };
	const to = { connectionId: "a", modelId: "second" };
	let applied = 0;
	const recovery = createTurnRecovery({
		state,
		isYolo: () => false,
		turnIdentity: () => state,
		persistence: { appendRetryStatus() {}, wasPersisted: () => true } as unknown as TurnRecoveryDeps["persistence"],
		context: {} as unknown as TurnRecoveryDeps["context"],
		retrySettings: () => ({ ...DEFAULT_RETRY_SETTINGS, ...retries }),
		applyRouteMove: async () => {
			state.routeMove = null;
			applied += 1;
			return { from, to };
		},
		markPersistedUserEcho: async (_text, prompt) => prompt(),
		emitRetryStatus: (status) => {
			statuses.push(status);
		},
		emitFailureMessage() {},
		emitNotice() {},
	});
	return { recovery, runtime, state, statuses, sent: () => sent, applied: () => applied };
}

test("a pick during a stated wait goes now, on no wait of the old route's, and is no cancel or recovery", async () => {
	const ladder = movableLadder({ enabled: true, maxRetries: 3 });
	const errorMessage = "429 rate_limit_error: slow down";
	let done = false;
	void ladder.recovery
		.runTransientRetryChain(ladder.runtime, "request", {
			stopReason: "error",
			errorMessage,
			message: {
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage,
				retryAfterMs: 3_000_000,
				timestamp: Date.now(),
			} as never,
		})
		.then(() => {
			done = true;
		});
	await nextLoop();
	strictEqual(ladder.recovery.inRetryWait(), true);
	ladder.state.routeMove = {} as never;
	ladder.recovery.cancelRetryCountdown();
	for (let tick = 0; !done && tick < 50; tick++) await nextLoop();
	strictEqual(done, true);
	strictEqual(ladder.sent(), 1);
	strictEqual(ladder.applied(), 1);
	deepStrictEqual(
		ladder.statuses.map((status) => status.phase).filter((phase) => phase !== "waiting"),
		["scheduled", "moved"],
	);
});

test("a moved request needs no retry budget and its aborted call forecasts no failure", async () => {
	const ladder = movableLadder({ enabled: false, maxRetries: 0 });
	ladder.state.routeMove = {} as never;
	const aborted = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "aborted to move this request",
		timestamp: Date.now(),
	} as never;
	ok(ladder.recovery.forecastRetry(ladder.runtime, aborted) !== null);
	const handled = await ladder.recovery.runTransientRetryChain(ladder.runtime, "request", {
		stopReason: "error",
		errorMessage: "aborted to move this request",
		message: aborted,
	});
	strictEqual(handled, true);
	strictEqual(ladder.sent(), 1);
	deepStrictEqual(
		ladder.statuses.map((status) => status.phase),
		["moved"],
	);
});

test("the hint row says what Enter does with the draft and never offers exit or a key with no target", () => {
	const hint = (context: Parameters<typeof footerKeyHint>[3], now = 0): string =>
		footerKeyHint(now, false, Number.POSITIVE_INFINITY, context, { queued: 0, workers: 0, thinkingCycles: false }) ?? "";
	match(hint("run-command:/rewind"), /Enter runs \/rewind · Esc stops the run$/u);
	doesNotMatch(hint("run-command:/rewind"), /steers/u);
	match(hint("shell-refused"), /Esc stops what is running, then Enter runs this/u);
	match(hint("steer-empty"), /^Type to steer · Esc stops the run/u);
	const learned = Array.from({ length: 12 }, (_, slot) => hint("idle", slot * 60_000)).join("\n");
	doesNotMatch(learned, /Exit|Suspend|Files pane|Thinking effort/u);
	strictEqual(hint("idle", 0), hint("idle", 61_000), "a learning hint holds until its key is learned");
	strictEqual(hint("send", 0), hint("send", 600_000), "a draft silences the learning");
	const running = Array.from({ length: 12 }, (_, slot) => hint("steer-empty", slot * 60_000)).join("\n");
	doesNotMatch(running, /Workers dock|Queue navigator|Send now/u);
});

test("a resumed cancelled interview reads as cancelled, not as a turn with no answer", () => {
	const row = (turnId: string, parentTurnId: string | null, role: string, payload: object) => ({
		kind: "message",
		turnId,
		parentTurnId,
		timestamp: "2026-11-05T10:00:00.000Z",
		role,
		payload,
	});
	const summary = lastTurnSummaryFromLedger([
		row("t1", null, "user", { text: "go" }),
		row("t2", "t1", "assistant", { text: "", stopReason: "toolUse", content: [{ type: "toolCall", name: "ask_user" }] }),
		row("t3", "t2", "tool_result", { toolName: "ask_user", isError: false, result: { details: { cancelled: true } } }),
		row("t4", "t3", "assistant", { text: "", stopReason: "stop", terminalToolResult: true, toolName: "ask_user" }),
	] as never);
	strictEqual(summary?.stopReason, "cancelled");
});

test("a cancelled interview ends the turn as cancelled, not as a success", () => {
	strictEqual(
		buildSummary({
			startedAt: 0,
			endedAt: 1,
			modelId: "m",
			connectionId: "t",
			messages: [
				{ role: "assistant", stopReason: "toolUse", content: [], usage: {} },
				{ role: "toolResult", toolName: "ask_user", details: { cancelled: true }, content: [] },
			] as never,
			watchdogPeak: 0,
			cancelled: false,
		}).stopReason,
		"cancelled",
	);
});

test("a brokered ask's window hands the person the whole time, and running out says it timed out", () => {
	const fired: Array<() => void> = [];
	const delivered: Array<{ decision: string; cause: string | undefined }> = [];
	let at = 0;
	const broker = createGrantBroker({
		now: () => 1_000,
		deliver: (_record, decision, _reason, cause) => {
			delivered.push({ decision, cause });
			return true;
		},
	});
	const opened = broker.open({
		workerRequestId: "ask",
		runId: "run",
		rootRunId: "run",
		attempt: 0,
		attemptToken: "token",
		ownerSessionId: null,
		agentId: "coder",
		tool: "bash",
		actionClass: "execute",
		approvalAuthority: "main",
		argDigest: grantEffectDigest({ tool: "bash", args: { command: "true" } }),
		effect: { tool: "bash", args: { command: "true" } },
		cwd: "/w",
		permitTools: ["bash"],
		summary: "bash",
		reasons: [],
		deadlineAt: 900_000,
		windowMs: 20_000,
	});
	if (!opened.ok) throw new Error(opened.reason);
	const requestId = opened.record.requestId;
	const windows = createWorkerApprovalWindows({
		now: () => at,
		setTimer: (callback) => {
			fired.push(callback);
			return fired.length;
		},
		clearTimer: () => {},
	});
	windows.open({
		runId: "run",
		agentId: "coder",
		requestId,
		windowMs: 20_000,
		fallback: "fail",
		decider: "judge",
		deny: () => {
			broker.expire(requestId);
			return true;
		},
	});
	strictEqual(windows.read(requestId)?.decider, "judge");
	at = 15_000;
	strictEqual(windows.handToOperator(requestId), true);
	strictEqual(windows.read(requestId)?.decider, "operator");
	strictEqual(windows.read(requestId)?.remainingMs, 20_000, "the judge's time is not taken from the person");
	fired.at(-1)?.();
	deepStrictEqual(delivered, [{ decision: "deny", cause: "timeout" }]);
	strictEqual(broker.get(requestId)?.state, "expired");
	broker.dispose();
	windows.dispose();
});

test("a wait names who it is on and keeps its time left as the room shrinks", () => {
	const words = (
		decider: "operator" | "main" | "judge",
		room?: number,
		held = false,
		fallback: "deny" | "fail" = "fail",
	) =>
		approvalWaitWords(
			{ approvalWindow: { expiresAt: 119_000, held, fallback, decider } },
			{ now: 0, ...(room === undefined ? {} : { room }) },
		);
	strictEqual(words("operator"), "needs approval · run fails in 1:59");
	strictEqual(words("operator", 34), "needs approval · run fails in 1:59");
	strictEqual(words("operator", 26), "asks you · fails in 1:59");
	strictEqual(words("operator", 13), "fails in 1:59");
	strictEqual(words("operator", 20, true), "held · fails in 1:59");
	strictEqual(words("operator", 14, true), "fails in 1:59");
	strictEqual(words("judge", 80, false, "deny"), "waiting for the safety judge · denied in 1:59");
	strictEqual(words("main", 80, false, "deny"), "waiting for the main agent · denied in 1:59");
	strictEqual(words("operator", 14, false, "deny"), "1:59 to answer", "a narrow deny form never reads as denied");
});

test("a run's list row and a credentialed call's title say only what is known", () => {
	const summary = (axes: Partial<TrustSummaryProjection["axes"]>, verdict: TrustSummaryProjection["verdict"]) =>
		({ verdict, axes }) as Pick<TrustSummaryProjection, "verdict" | "axes">;
	strictEqual(trustFailureWords(summary({ validationGrounding: "failed" }, "compromised")), "validation failed");
	strictEqual(trustFailureWords(summary({ validationGrounding: "absent" }, "unverified")), null);
	strictEqual(outwardShellReason("gh pr list"), "gh reads with your credentials");
	strictEqual(outwardShellReason("gh pr merge 3"), "gh acts with your credentials");
	strictEqual(outwardShellReason("gh api repos/o/r/issues"), "gh acts with your credentials");
	strictEqual(credentialedCallKind(["gh reads with your credentials"]), "reads with your credentials");
	strictEqual(credentialedCallKind(["gh acts with your credentials"]), "uses your credentials");
	strictEqual(credentialedCallKind(["Publishes to origin"]), null);
});

test("a person's /run refused beside the main turn says why without a deadlock or a model's remedy", () => {
	const detail =
		foregroundEndpointBlock({
			endpointKey: "http://127.0.0.1:1",
			operatorStarted: true,
			limits: { endpoints: { "http://127.0.0.1:1": 1 } },
			usage: {
				endpoints: { "http://127.0.0.1:1": 1 },
				endpointHolders: {
					"http://127.0.0.1:1": { foregroundStreams: 1, workers: 0, background: 0 } as never,
				},
			},
		} as never) ?? "";
	match(detail, /the main turn is using the only slot/u);
	strictEqual(detail.includes("deadlock"), false);
});

test("a long silence states its evidence age, what is usual and the limit, and never that anything progressed", () => {
	const at = 1_000_000;
	const waiting = {
		phase: "waiting_model",
		since: at - 95_000,
		waitingSince: at - 95_000,
		lastMeaningfulAt: at - 95_000,
		watchdogTier: 3,
		watchdogPeak: 3,
		localRuntime: false,
		modelRequest: { sentAt: at - 95_000, firstByteAt: null, bytesObservable: true },
	} as never;
	const first = (history: { calls: number; slowestMs: number } | null) =>
		silenceNoteForms(waiting, at, DEFAULT_RETRY_SETTINGS, history)?.[0] ?? "";
	match(
		first(null),
		/No bytes for 1m35s, usual time for this route unknown\. PanCode ends this call after 10m of silence/u,
	);
	// One call is not a usual.
	match(first({ calls: 1, slowestMs: 8_000 }), /usual time for this route unknown/u);
	match(first({ calls: 3, slowestMs: 8_000 }), /longer than usual for this route \(slowest this session 8\.0s\)/u);
	match(first({ calls: 3, slowestMs: 180_000 }), /this route has taken up to 3m this session/u);
	const streaming = { ...(waiting as object), phase: "writing", lastMeaningfulAt: at - 95_000 } as never;
	match(
		silenceNoteForms(streaming, at, DEFAULT_RETRY_SETTINGS, null)?.[0] ?? "",
		/No new output for 1m35s.*after 3m of silence/u,
	);
	strictEqual(
		silenceNoteForms(
			{ ...(waiting as object), lastMeaningfulAt: at - 60_000 } as never,
			at,
			DEFAULT_RETRY_SETTINGS,
			null,
		),
		null,
	);
	strictEqual(
		silenceNoteForms({ ...(waiting as object), phase: "tool_running" } as never, at, DEFAULT_RETRY_SETTINGS, null),
		null,
	);
	// The route's history folds every recorded call, so only a sentence that states it reads it.
	const unread = () => {
		throw new Error("history read for a sentence that does not state it");
	};
	silenceNoteForms(
		{ ...(waiting as object), lastMeaningfulAt: at - 60_000 } as never,
		at,
		DEFAULT_RETRY_SETTINGS,
		unread,
	);
	silenceNoteForms(streaming, at, DEFAULT_RETRY_SETTINGS, unread);
	strictEqual(
		silenceNoteForms(waiting, at, DEFAULT_RETRY_SETTINGS, () => ({ calls: 3, slowestMs: 8_000 }))?.[0],
		first({ calls: 3, slowestMs: 8_000 }),
	);
});

test("a tool's run is not model silence: the next call's wait never counts from the last call's first byte", () => {
	// v071 TUI: `sleep 300` ran, then the next call's wait opened on the previous request, and the transcript read
	// "No output from Claude-haiku-5-5 for 5m2s after the response opened 14:23:25".
	const t0 = 1_000_000;
	const earlier: ModelRequestFacts = { sentAt: t0, modelId: "haiku", firstByteAt: t0 + 2_000, bytesObservable: true };
	let status: AgentStatus = INITIAL_STATUS;
	const at = (now: number, event: { type: string; [key: string]: unknown }) => {
		status = reduceStatus(status, event as StatusInputEvent, { now, localRuntime: false, modelRequest: earlier });
	};
	at(t0, { type: "agent_start" });
	at(t0, { type: "turn_start" });
	at(t0 + 3_000, { type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "sleep 300" } });
	at(t0 + 303_000, { type: "tool_execution_end", toolCallId: "b1", toolName: "bash", result: {}, isError: false });
	at(t0 + 303_000, { type: "turn_end" });
	at(t0 + 303_000, { type: "turn_start" });
	strictEqual(status.phase, "waiting_model");
	strictEqual(status.modelRequest, earlier, "the next request has not gone out yet");
	let clock = t0 + 304_000;
	const rows: Array<(width: number) => string[]> = [];
	const row = createSilenceTranscriptRow({
		append: (render) => rows.push(render),
		modelName: () => "Claude-haiku-5-5",
		now: () => clock,
	});
	row.observe(status, clock);
	strictEqual(rows.length, 0);
	// A minute into the new wait the row is owed, and counts from this wait.
	clock = t0 + 363_000;
	row.observe(status, clock);
	match(
		stripTerminalSequences(rows.flatMap((render) => render(200)).join("\n")),
		/No output from Claude-haiku-5-5 for 1m00s/u,
	);
	const quiet = { ...status, lastMeaningfulAt: t0 + 303_000 };
	const note = silenceNoteForms(quiet, t0 + 398_000, DEFAULT_RETRY_SETTINGS, null)?.[0] ?? "";
	match(note, /^No output for 1m35s/u);
	// The earlier call's first byte does not say how this wait ended either.
	clock = t0 + 370_000;
	row.observe({ ...status, phase: "tool_running" }, clock);
	const settled = stripTerminalSequences(rows.flatMap((render) => render(200)).join("\n"));
	match(settled, /then a tool call arrived/u);
	doesNotMatch(settled, /then output arrived/u);
});

test("a quiet tool past the stuck threshold reads as that tool running, never as no output", () => {
	const machine = reducer();
	waitingOnModel(machine);
	machine.apply({ type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "sleep 300" } });
	const quiet = machine.advance(STUCK_AFTER_MS + 1_000);
	strictEqual(quiet.phase, "stuck");
	strictEqual(quiet.resumePhase, "tool_running");
	strictEqual(resolveFooterVerb(quiet, machine.now(), 120)?.text, "Running bash · 3m01s");
});

test("a write refused beside a lint that changed nothing is a blocked change, and any changed path keeps the old reading", () => {
	const stats = new Map(
		[
			{ tool: "bash", count: 1, ok: 1, errors: 0, blocked: 0, totalDurationMs: 1 },
			{ tool: "write", count: 1, ok: 0, errors: 0, blocked: 1, totalDurationMs: 1 },
		].map((stat) => [stat.tool, stat]),
	);
	const classify = (tool: string) => (tool === "bash" ? "execute" : "write") as never;
	strictEqual(blockedWriteAttempts(stats, classify, 0), 1);
	strictEqual(blockedWriteAttempts(stats, classify, 2), null);
	strictEqual(blockedWriteAttempts(stats, classify), null);
});

test("a recorded validation failure reads as failed on the card and keeps its source in the detail view", () => {
	const trust = {
		artifactIntegrity: { state: "verified", authority: { kind: "host", id: "run-seal" }, artifacts: [] },
		validationGrounding: { state: "failed", authority: { kind: "host", id: "result-quality" }, artifacts: [] },
	} as unknown as NonNullable<NonNullable<WorkerEntryState["result"]>["trust"]>;
	const entry: WorkerEntryState = {
		assignmentId: "run-1",
		runId: "run-1",
		origin: "user",
		agentId: "coder",
		runtime: { kind: "pancode", connectionId: "mock", wireModelId: "mock/model" },
		text: "",
		droppedLines: 0,
		tools: [],
		attempts: [],
		pending: false,
		result: { outcome: "succeeded", durationMs: 21000, trust },
	};
	const rows = (options: { unbounded?: boolean }): string =>
		renderWorkerEntryLines(entry, 76, options).map(stripTerminalSequences).join("\n");
	match(rows({}), /validation failed/u);
	doesNotMatch(rows({}), /recorded validation failed/u);
	match(rows({ unbounded: true }), /quality recorded validation failed/u);
});

test("a loop's result notices name its task and leave the job id to the line that needs one to type", () => {
	const job = {
		id: "job-4f5ae5f1-0000-0000-0000-000000000000",
		revision: 2,
		state: "terminal",
		reason: "count",
		starts: 2,
		delivery: null,
		active: null,
		pending: null,
		cancelRequested: false,
		history: [],
		persistenceError: null,
		pendingReason: null,
		spec: { runner: { kind: "main", prompt: "check the build" } },
	} as unknown as JobRecord;
	const previous = {
		revision: 1,
		state: "active",
		complete: false,
		reason: null,
		deliveryId: null,
		deliveryState: null,
		persistenceError: null,
	} as const;
	const [finished] = loopTransitionNotices(previous, job);
	strictEqual(finished?.text, 'loop "check the build" finished: 2 runs done');
	const waited = { ...job, spec: { ...job.spec, until: { path: ["done"], op: "eq", value: true } } } as JobRecord;
	const [unmet] = loopTransitionNotices(previous, waited);
	deepStrictEqual(unmet, {
		level: "warn",
		text: 'loop "check the build" stopped: 2 runs used up before its condition matched',
	});
	const failing = {
		...job,
		history: [{ evidence: { outcome: "failed", summary: "provider down" } }],
	} as unknown as JobRecord;
	strictEqual(
		loopTransitionNotices(previous, failing)[0]?.text,
		'loop "check the build" ended after 2 runs; the last did not finish: provider down',
	);
	const [paused] = loopTransitionNotices(previous, { ...job, state: "paused", reason: null });
	strictEqual(paused?.text, `loop "check the build" is paused. /loop resume ${job.id} restarts its schedule`);
});

test("a warning states when it clears and ends within a minute; a pinned notice says it stays until resolved", () => {
	let now = 1_000;
	const center = createNotificationCenter({ now: () => now });
	center.add({ level: "warning", text: "cancel was refused", key: "refusal" });
	center.add({ level: "error", text: "route is down", key: "route", ttlMs: 0 });
	const panel = formatNotificationPanel(center.list(), 120, { now }).map(stripTerminalSequences).join("\n");
	match(panel, /cancel was refused · clears in 1m/);
	match(panel, /route is down · stays until resolved/);
	now += 60_000;
	deepStrictEqual(
		center.list().map((notice) => notice.key),
		["route"],
	);
});

test("a verify call naming an undeclared check ran nothing, so it seals no failing validation fact", () => {
	const stats = [{ tool: "verify", count: 2, ok: 1, errors: 1, blocked: 0 }];
	deepStrictEqual(
		typedValidationFactsFromVerifyCalls(stats, [{ check: "npm test", outcome: "unresolved" }], unchanged),
		[],
	);
	const mixed = typedValidationFactsFromVerifyCalls(
		stats,
		[
			{ check: "npm test", outcome: "unresolved" },
			{ check: "test", outcome: "ok" },
		],
		unchanged,
	);
	deepStrictEqual(
		mixed.map((fact) => fact.passed),
		[true],
	);
	// A declared check that ran and failed still seals a failure.
	deepStrictEqual(
		typedValidationFactsFromVerifyCalls(
			stats,
			[
				{ check: "npm test", outcome: "unresolved" },
				{ check: "test", outcome: "error" },
			],
			unchanged,
		).map((fact) => fact.passed),
		[false],
	);
});

test("a silent worker says whether its wait is usual for the route only from two or more of this session's calls", () => {
	const now = 1_000_000;
	const waiting = {
		phase: "waiting",
		currentAction: null,
		awaitingApproval: false,
		evidenceAtMs: now - 35_000,
		settled: false,
	} as const;
	const words = (history: { calls: number; slowestMs: number } | null, progress: object = waiting) =>
		workerSilenceWords(progress as typeof waiting, { now, history }) ?? "";
	match(words(null), /no output for 35s · usual time for this route unknown/u);
	match(words({ calls: 1, slowestMs: 2_000 }), /usual time for this route unknown/u);
	match(words({ calls: 4, slowestMs: 400 }), /longer than usual for this route \(slowest under 1s\)/u);
	match(words({ calls: 4, slowestMs: 60_000 }), /this route has taken up to 1m/u);
	doesNotMatch(words({ calls: 4, slowestMs: 60_000 }), /longer than usual/u);
	// A pause mid-answer is not a wait for first output, so first-output history says nothing about it.
	match(words({ calls: 4, slowestMs: 400 }, { ...waiting, phase: "writing" }), /usual pauses unknown/u);
	// Past the third tier the limit outranks `usual unknown` when the row is short.
	const late = { ...waiting, evidenceAtMs: now - 95_000 };
	strictEqual(
		workerSilenceWords(late, { now, history: null, room: 60 }),
		"no output for 1m35s · x in /fleet cancels it · usual unknown",
	);
	strictEqual(
		workerSilenceWords(late, { now, history: { calls: 4, slowestMs: 400 }, room: 40 }),
		"no output for 1m35s · longer than usual",
	);
	// A worker reply that runs past safety.limits.workerResponseSeconds is ended, so the words name that limit and
	// never claim the wait has none.
	bindWorkerResponseLimit(() => 600_000);
	try {
		const bounded = workerSilenceWords(late, { now, history: null });
		match(bounded ?? "", /PanCode ends a reply after 10m/u);
		doesNotMatch(bounded ?? "", /no time limit/u);
		strictEqual(workerSilenceWords(late, { now, history: null, room: 40 }), "no output for 1m35s · reply limit 10m");
	} finally {
		bindWorkerResponseLimit(() => null);
	}
});

test("an opened Fleet Runs detail keeps its trust row on screen and says how many runs it hides", () => {
	const rows: DispatchBoardRow[] = Array.from({ length: 12 }, (_, index) => ({
		runId: `run-${index}`,
		agentId: "verifier",
		runtimeKind: "http",
		runtimeId: "native",
		connectionId: "mock",
		wireModelId: "mock/model",
		status: "completed",
		elapsedMs: 1000,
		usage: { kind: "pending" },
		lastContextTokens: null,
		ttft: null,
		taskSummary: "Run the tests and report each gate.",
		outcomeDetail: "exit code 1; result contract failed after 2 bounded repair rounds",
		trust: {
			version: 1,
			verdict: "compromised",
			claimant: "worker",
			unknown: [],
			refs: [],
			axes: {
				artifactIntegrity: "verified",
				validationGrounding: "failed",
				independentReview: "absent",
				contextProvenance: "recorded",
				completionEvidence: "absent",
			},
			text: "sealed; recorded validation failed; not independently reviewed; context recorded; completion not recorded",
		},
	}));
	const board = createDispatchBoardView(
		() => rows,
		() => undefined,
	);
	board.setBodyRows(10);
	board.selectNext();
	board.selectNext();
	const folded = board.render(100).map(stripTerminalSequences);
	// The header row takes one of the ten rows, so the window holds four runs.
	match(folded.join("\n"), /1–4 of 12 runs/u);
	strictEqual(board.wantsGrowth(), false);
	board.toggleDetail();
	strictEqual(board.wantsGrowth(), true);
	const open = board.render(100).map(stripTerminalSequences);
	ok(open.length <= 10, `open detail used ${open.length} rows`);
	const text = open.join("\n");
	match(text, /trust\s+✗ not trusted/u);
	match(text, /3 of 12 runs · 11 hidden while the detail is open/u);
	// The table's header row takes one row, so the trust record's axes are one page down.
	board.scrollDetail(1);
	match(board.render(100).map(stripTerminalSequences).join("\n"), /completion not recorded/u);
	board.scrollDetail(-1);
	ok(
		open.some((line) => line.includes("❯")),
		"the selected run stays listed",
	);
});

test("Esc on a permission card folds open terms before it denies, and every rail word follows the layer", async () => {
	const { routeOverlayKey } = await import("../../src/interactive/overlay-key-routing.js");
	const { permissionOverlayHint } = await import("../../src/interactive/permission-overlay-model.js");
	let terms = true;
	let denied = 0;
	const noop = (): void => {};
	const deps = {
		cancelPermission: () => {
			denied += 1;
		},
		confirmPermission: noop,
		stopTurnFromPermission: noop,
		closeOverlay: noop,
		selectPreviousDispatch: noop,
		selectNextDispatch: noop,
		steerSelectedDispatch: noop,
		cancelSelectedDispatch: noop,
		toggleSelectedDispatchDetail: noop,
		watchSelectedDispatch: () => false,
		cancelAskUser: noop,
		togglePermissionTerms: () => {
			terms = !terms;
		},
		isShowingPermissionTerms: () => terms,
	};
	match(permissionOverlayHint(100, false, "closed", "open"), /\[Esc\] hide terms/u);
	routeOverlayKey("\x1b", "permission-confirm", deps, () => false);
	strictEqual(terms, false, "the first Esc folds the terms");
	strictEqual(denied, 0, "reading the terms never answers the call");
	match(permissionOverlayHint(100, false, "closed", "closed"), /\[Esc\] deny/u);
	routeOverlayKey("\x1b", "permission-confirm", deps, () => false);
	strictEqual(denied, 1, "from the card itself Esc denies");
});

test("a worker failure's primary words name what happened to the task, never the validator, repair loop or loop guard", async () => {
	const { workerFailureHeadline } = await import("../../src/domains/dispatch/failure-headline.js");
	const cases: Array<[string, RegExp]> = [
		[
			"exit code 1; result contract failed after 2 bounded repair rounds: the reply after the tool-call lockout held only tool-call markup and was removed; tools are off, so emit the required terminal result format; stderr: [worker] synthesis lock: reply was tool-call markup only",
			/^it gave no usable answer: it kept calling tools after they were turned off$/u,
		],
		[
			"exit code 1; result contract failed after 2 bounded repair rounds: Verifier result payload failed: result must be valid JSON",
			/^its answer was not in the format PanCode asked for$/u,
		],
		[
			"exit code 1; result contract failed after 2 bounded repair rounds: Scout citation cannot be read: tests/contracts directory",
			/^its answer cited tests\/contracts directory, which is not a file or folder here; try another scout model$/u,
		],
		[
			"exit code 1; result contract failed after 2 bounded repair rounds: Scout citation is not grounded in a live read: src/a.ts:9 (this run never read that file)",
			/^its answer cited source it could not back up; try another scout model$/u,
		],
		[
			"the operator denied the worker's permission request, so it changed nothing and the assignment was not done",
			/^you denied its permission request, so it changed nothing$/u,
		],
		["no worker activity within the stall window", /^stopped responding, so PanCode stopped it$/u],
		[
			"worker_turn_timeout: round 1 exceeded the 20 second response limit",
			/^its model gave no complete reply within the 20s worker response limit$/u,
		],
	];
	for (const [detail, words] of cases) {
		const headline = workerFailureHeadline(detail) ?? "";
		match(headline, words);
		doesNotMatch(headline, /result contract|bounded repair|lockout|synthesis lock|stall window|operator/u);
	}
});

test("a steer receipt says the worker's model has the message only once it joined the model's context", async () => {
	const { createSteerReceipts } = await import("../../src/interactive/steer-receipts.js");
	const bus = createTelemetryHub();
	const rows: Array<(width: number) => string[]> = [];
	const receipts = createSteerReceipts({ bus, append: (render) => rows.push(render), requestRender: () => {} });
	const run = { runId: "r1", agentId: "verifier" } as Parameters<typeof receipts.sent>[0];
	const head = (): string => stripTerminalSequences(rows[0]?.(120)[0] ?? "");
	receipts.sent(run, "also check the lint output");
	match(head(), /waiting for the worker to take it/u);
	bus.emit("run.progressed", { runId: "r1", agentId: "verifier", event: { type: "pancode_steer_received" } });
	match(head(), /verifier took your message · its model reads it at its next step/u);
	// A narrow transcript wraps the head under its words, never back to the mark's column.
	const narrow = (rows[0]?.(40) ?? []).map(stripTerminalSequences);
	match(narrow[1] ?? "", /^ {2}\S/u);
	bus.emit("run.progressed", {
		runId: "r1",
		agentId: "verifier",
		event: {
			type: "message_end",
			message: { role: "user", content: [{ type: "text", text: "also check the lint output" }] },
		},
	});
	match(head(), /verifier's model has your message/u);
	receipts.sent(run, "and the tests");
	bus.emit("run.progressed", { runId: "r1", agentId: "verifier", event: { type: "pancode_steer_received" } });
	bus.emit("run.aborted", { runId: "r1", agentId: "verifier" } as never);
	match(stripTerminalSequences(rows[1]?.(120)[0] ?? ""), /took your message but stopped before its model read it/u);
	receipts.dispose();
});

test("a submission that never became a turn settles idle, not into the previous turn's ended state", () => {
	const r = reducer();
	r.apply({ type: "agent_start", turnId: "t1" });
	r.apply({ type: "agent_end", messages: [] });
	strictEqual(r.apply({ type: "submit_accepted" }).phase, "preparing");
	strictEqual(r.apply({ type: "submit_settled" }).phase, "idle");
});

test("a turn's duration counts from the submit, so a compaction before its model call is inside it", () => {
	const r = reducer();
	const submitted = r.now();
	r.apply({ type: "submit_accepted" });
	r.advance(10_000);
	r.apply({ type: "submit_settled", admitted: true });
	strictEqual(r.apply({ type: "agent_start", turnId: "t1" }).since, submitted);
	r.advance(4_000);
	strictEqual(r.apply({ type: "agent_end", messages: [] }).summary?.elapsedMs, 14_000);
	r.apply({ type: "submit_accepted" });
	r.advance(3_000);
	r.apply({ type: "submit_settled" });
	r.advance(1_000);
	strictEqual(r.apply({ type: "agent_start", turnId: "t2" }).since, r.now());
});

test("an empty composer after a failed turn offers the receipt's and the rail's ways forward", () => {
	match(footerKeyHint(0, false, 120, "recover") ?? "", /^↑ recalls prompt/u);
});

test("each step of a plan opens its own worker card, though every step shares the plan's root at attempt 0", () => {
	const stream = createWorkerStream({ readResult: () => null });
	const step = (runId: string, task: string) =>
		stream.started({
			runId,
			assignmentId: "fleet-root",
			attempt: 0,
			requestOrigin: "user",
			agentId: "coder",
			task,
			connectionId: "local",
			wireModelId: "worker-model",
			runtimeId: "openai",
			runtimeKind: "http",
			pid: 1,
		} as never);
	const first = step("run-a", "map the stats");
	const second = step("run-b", "check the readme");
	strictEqual(first?.kind, "created");
	strictEqual(second?.kind, "created", "a sibling step is not a retry of the first");
	ok(first && second && first.entry !== second.entry);
	strictEqual(second?.entry.task, "check the readme");
	strictEqual(step("run-b", "check the readme"), null, "the same run started twice opens nothing new");
	const progressed = stream.progress({
		runId: "run-a",
		agentId: "coder",
		event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "mapped" } },
	});
	strictEqual(progressed?.entry, first?.entry, "the first step keeps streaming into its own card");
});

test("a start or progress frame that arrives after its run ended opens no card and streams into none", () => {
	const stream = createWorkerStream({ readResult: () => null });
	const started = {
		runId: "late",
		assignmentId: "late",
		attempt: 0,
		requestOrigin: "user",
		agentId: "coder",
		task: "map the stats",
		connectionId: "local",
		wireModelId: "worker-model",
		runtimeId: "openai",
		runtimeKind: "http",
		pid: 1,
	} as never;
	stream.completed({ runId: "late", agentId: "coder", outcome: "failed", durationMs: 10, exitCode: 1 } as never);
	strictEqual(stream.started(started), null, "a start after the run's end opens no card nothing would settle");
	const delta = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "late" } };
	strictEqual(stream.progress({ runId: "late", agentId: "coder", event: delta } as never), null);
});

test("a loop repair after a step that succeeded opens its own card, and a retry after a failure folds in", () => {
	const stream = createWorkerStream({ readResult: () => null });
	const start = (runId: string, attempt: number) =>
		stream.started({
			runId,
			assignmentId: "fleet-root",
			attempt,
			requestOrigin: "user",
			agentId: "coder",
			task: "add stdev",
			connectionId: "local",
			wireModelId: "worker-model",
			runtimeId: "openai",
			runtimeKind: "http",
			pid: 1,
		} as never);
	const settle = (runId: string, outcome: "succeeded" | "failed") =>
		stream.completed({
			runId,
			agentId: "coder",
			outcome,
			outcomeCode: null,
			outcomeDetail: null,
			durationMs: 10,
			exitCode: outcome === "succeeded" ? 0 : 1,
		} as never);
	const build = start("build", 0);
	settle("build", "succeeded");
	const repair = start("repair-1", 1);
	strictEqual(repair?.kind, "created", "a repair is its own step, not a failover of the build");
	strictEqual(build?.entry.attempts.length, 1);
	settle("repair-1", "failed");
	const lone = createWorkerStream({ readResult: () => null });
	const first = lone.started({
		runId: "w1",
		assignmentId: "a",
		attempt: 0,
		requestOrigin: "user",
		agentId: "coder",
		pid: 1,
	} as never);
	lone.failed({ runId: "w1", agentId: "coder", outcome: "failed", outcomeCode: null, outcomeDetail: null } as never);
	const retry = lone.started({
		runId: "w2",
		assignmentId: "a",
		attempt: 1,
		requestOrigin: "user",
		agentId: "coder",
		pid: 1,
	} as never);
	strictEqual(retry?.kind, "updated", "a retry after a failure stays on the same card");
	strictEqual(first?.entry.attempts.length, 2);
});

test("a resume replays a compaction's thinking baseline only when it changes the level shown", () => {
	const row = (turnId: string, extra: object) => ({
		kind: "thinkingLevelChange",
		turnId,
		parentTurnId: null,
		timestamp: "2026-11-26T11:24:51Z",
		...extra,
	});
	const entries = [
		row("t0", { thinkingLevel: "low", configurationInitial: true }),
		{
			kind: "message",
			role: "user",
			turnId: "ask",
			parentTurnId: "t0",
			timestamp: "2026-11-26T11:25:00Z",
			payload: "go",
		},
		row("t1", { parentTurnId: "ask", thinkingLevel: "medium" }),
		row("t2", { parentTurnId: "t1", thinkingLevel: "medium", configurationInitial: true }),
	] as unknown as SessionEntry[];
	const panel = createChatPanel();
	rehydrateChatPanelFromTurns(panel, entries, { readWorkerRunResult: () => null });
	const shown = stripTerminalSequences(panel.render(100).join("\n")).match(/Thinking effort \w+/gu);
	deepStrictEqual(shown, ["Thinking effort low", "Thinking effort medium"]);
});

test("a card replayed by /fork while its worker runs keeps streaming and settles, and one no stream follows never reads starting (bt-11 c)", () => {
	const stream = createWorkerStream({ readResult: () => null });
	const started = stream.started({
		runId: "run-a",
		assignmentId: "run-a",
		attempt: 0,
		requestOrigin: "agent",
		agentId: "coder",
		task: "write slugify",
		connectionId: "local",
		wireModelId: "worker-model",
		runtimeId: "openai",
		runtimeKind: "http",
		pid: 1,
	} as never);
	stream.reset();
	const entries = [
		{
			kind: "message",
			role: "user",
			turnId: "ask",
			parentTurnId: null,
			timestamp: "2026-09-17T00:00:00Z",
			payload: "go",
		},
		{
			kind: "workerRun",
			turnId: "worker",
			parentTurnId: "ask",
			timestamp: "2026-09-17T00:00:01Z",
			assignmentId: "run-a",
			runId: "run-a",
			origin: "agent",
			agentId: "coder",
			task: "write slugify",
			runtime: { kind: "pancode", connectionId: "local", wireModelId: "worker-model" },
		},
	] as unknown as SessionEntry[];
	const replay = { readWorkerRunResult: () => ({ outcome: "running" as const, stillRunning: true }) };
	const panel = createChatPanel({ adoptLiveWorker: (runId) => stream.adopt(runId) });
	rehydrateChatPanelFromTurns(panel, entries, replay);
	strictEqual(panel.workerStates()[0], started?.entry, "the replayed card is the live one");
	const progressed = stream.progress({
		runId: "run-a",
		agentId: "coder",
		event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "slug written" } },
	});
	strictEqual(progressed?.entry, started?.entry);
	const settled = stream.completed({
		runId: "run-a",
		agentId: "coder",
		outcome: "succeeded",
		outcomeCode: null,
		outcomeDetail: null,
		durationMs: 10,
		exitCode: 0,
	} as never);
	strictEqual(settled?.entry.pending, false, "the adopted card settles");
	const unfollowed = createChatPanel();
	rehydrateChatPanelFromTurns(unfollowed, entries, replay);
	const card = screen(unfollowed);
	match(card, /still running/u);
	doesNotMatch(card, /starting/u);
});

test("a worker that stopped answering takes no steer, and takes one again once it answers", () => {
	const row = { runtimeKind: "http", status: "stale" } as unknown as DispatchBoardRow;
	strictEqual(isDispatchBoardRowSteerable(row), false);
	strictEqual(isDispatchBoardRowSteerable({ ...row, status: "running" }), true);
});

test("every surface spells a key one way: modifiers title-cased in Ctrl, Alt, Shift order, Esc and PgUp short", async () => {
	const { keyName } = await import("../../src/interactive/theme/labels.js");
	const { fitHintEntries } = await import("../../src/interactive/overlay-frame.js");
	strictEqual(keyName("alt+t"), "Alt+T");
	strictEqual(keyName("shift+ctrl+p"), "Ctrl+Shift+P");
	strictEqual(keyName("escape"), "Esc");
	strictEqual(keyName("pageUp"), "PgUp");
	strictEqual(keyName("alt+right / ctrl+right"), "Alt+Right / Ctrl+Right");
	// An overlay's own letter keeps its case; only a chord's letter is a cap.
	strictEqual(keyName("r"), "r");
	strictEqual(keyName("R"), "R");
	strictEqual(fitHintEntries([{ key: "alt+x", verb: "stop" }], 80), "[Alt+X] stop");
});

test("a council card names the task in its pinned headline and does not repeat it in the plan section", async () => {
	const { planFacts, readDispatchPlan } = await import("../../src/interactive/dispatch-plan-summary.js");
	const { dispatchPlanHeadline } = await import("../../src/core/views/approval-words.js");
	const plan = readDispatchPlan(
		[
			"dispatch plan: topology=council tasks=2",
			'  1. role=fast agent=reviewer task_preview="review the mean function"',
			"     council label=fast",
			'  2. role=deep agent=reviewer task_preview="review the mean function"',
			"     council label=deep",
		].join("\n"),
	);
	ok(plan !== null);
	strictEqual(dispatchPlanHeadline(plan), "Council of 2 (fast, deep) answers: review the mean function");
	ok(!planFacts(plan).some((fact) => fact.label === "task"));
});

test("a plan step's worker card names its step, whether the step is announced before or after its run starts", () => {
	const stream = createWorkerStream({ readResult: () => null });
	const start = (runId: string) =>
		stream.started({
			runId,
			assignmentId: "fleet-root",
			attempt: 0,
			requestOrigin: "user",
			agentId: "coder",
			task: "map the stats",
			connectionId: "local",
			wireModelId: "worker-model",
			runtimeId: "openai",
			runtimeKind: "http",
			pid: 1,
		} as never);
	strictEqual(stream.tagPlanStep("run-a", "map-stats"), null, "a step named before its run waits for it");
	strictEqual(start("run-a")?.entry.planStep, "map-stats");
	const second = start("run-b")?.entry;
	strictEqual(second?.planStep, undefined);
	strictEqual(stream.tagPlanStep("run-b", "check-readme")?.entry, second);
	strictEqual(second?.planStep, "check-readme");
	const header = renderWorkerEntryLines(second as never, 100, {}).map(stripTerminalSequences)[0] ?? "";
	match(header, /coder · check-readme/u);
});

test("a summarizing compaction measures its written summary against the output cap and says when nothing is measurable", async () => {
	const { formatContextActivityRailLines } = await import("../../src/interactive/context-activity.js");
	const base = {
		kind: "compaction" as const,
		phase: "summarize" as const,
		status: "running" as const,
		startedAtMs: 0,
		phaseStartedAtMs: 0,
		updatedAtMs: 1000,
		completedAtMs: null,
		detail: null,
		stages: ["compact", "summarize", "state"] as const,
	};
	const reading = formatContextActivityRailLines(
		{ ...base, message: "reading 13.1k tokens of history", current: null, total: null, unit: "tokens" },
		40,
		1000,
	).map(stripTerminalSequences);
	match(reading[1] ?? "", / no output yet$/u, "a narrow rail keeps the measure on the bar row");
	const capped = formatContextActivityRailLines(
		{ ...base, message: "summarizing 13.1k tokens of history", current: 2000, total: 8000, unit: "tokens" },
		80,
		1000,
	).map(stripTerminalSequences);
	match(capped[1] ?? "", / 2\.0k of 8\.0k tokens$/u);
	const barCells = [...(capped[1] ?? "")].filter((cell) => "█▸░".includes(cell)).length;
	strictEqual(
		(capped[1] ?? "").split("█").length - 1,
		Math.floor(barCells / 4),
		"a quarter of the cap fills a quarter of the bar",
	);
	const open = formatContextActivityRailLines(
		{ ...base, message: "summarizing 13.1k tokens of history", current: 1, total: null, unit: "tokens" },
		80,
		1000,
	).map(stripTerminalSequences);
	match(open[1] ?? "", / 1 token, no limit$/u);
	doesNotMatch(open[1] ?? "", /█/u);
});

test("a tool preview keeps whole lines and counts the lines it holds back, never wrapped rows", async () => {
	const { previewLines } = await import("../../src/interactive/renderers/preview.js");
	const lines = [["a1", "a2"], ["b1"], ["c1", "c2", "c3"], ["d1"]];
	const head = previewLines(lines, 4, 40).map(stripTerminalSequences);
	deepStrictEqual(head.slice(0, 3), ["a1", "a2", "b1"], "the third line would be cut between its rows, so it waits");
	match(head[3] ?? "", /… 2 more lines · \/view/u);
	const tail = previewLines(lines, 3, 40, true).map(stripTerminalSequences);
	match(tail[0] ?? "", /… 3 earlier lines · \/view/u);
	deepStrictEqual(tail.slice(1), ["d1"]);
	const lone = previewLines([["e1", "e2", "e3", "e4"]], 3, 40).map(stripTerminalSequences);
	deepStrictEqual(lone.slice(0, 2), ["e1", "e2…"]);
	match(lone[2] ?? "", /… full line · \/view/u);
});

test("a folded test command keeps the runner's pass and fail lines, not the todo and duration under them (F21)", async () => {
	const { renderToolPreview } = await import("../../src/interactive/renderers/tool-execution.js");
	const { transcriptDetail } = await import("../../src/interactive/transcript-detail.js");
	const tally = ["tests 7", "suites 1", "pass 7", "fail 0", "cancelled 0", "skipped 0", "todo 0", "duration_ms 118.54"];
	const output = ["> node --test", "✔ parses a window (1ms)", ...tally.map((line) => `ℹ ${line}`)].join("\n");
	const call = { toolName: "bash", toolCallId: "b1", args: { command: "npm test" }, result: output, isError: false };
	const rows = renderToolPreview(call as never, 100, transcriptDetail("standard"), { terminalRows: 14 }).map(
		stripTerminalSequences,
	);
	const shown = rows.join("\n");
	match(shown, /ℹ pass 7/u, shown);
	match(shown, /ℹ fail 0/u, shown);
	match(shown, /… \d+ earlier lines · \/view/u, shown);
});

test("Connect asks for a replacement key when the target refused the stored one, and the refusal names Connect", async () => {
	const { createOverlayAuthLifecycle } = await import("../../src/interactive/overlay-auth-lifecycle.js");
	const connection = {
		id: "keyed",
		runtime: "openai-compat",
		url: "http://127.0.0.1:9",
		auth: { apiKeyRef: "connection:keyed" },
	};
	const runtime = { id: "openai-compat", auth: "api-key", tier: "protocol" };
	let accepted = false;
	let listedRefused = false;
	let probes = 0;
	const statusOf = (refused: boolean) => ({
		connection,
		runtime,
		available: !refused,
		reason: refused ? "HTTP 401: Unauthorized" : "",
		health: {
			status: refused ? "down" : "healthy",
			lastCheckAt: "2026-11-06T00:00:00.000Z",
			lastError: refused ? "HTTP 401: Unauthorized" : null,
			latencyMs: refused ? null : 4,
			...(refused ? { credentialRefused: true } : {}),
		},
	});
	const prompts: string[] = [];
	const lines: string[][] = [];
	const notices: string[] = [];
	const stored: string[] = [];
	let answer: (value: string) => void = () => {};
	let state = "closed";
	let handle: unknown = null;
	const life = createOverlayAuthLifecycle({
		tui: {} as never,
		providers: {
			getRuntime: () => runtime,
			probeConnection: async () => {
				probes += 1;
				return statusOf(!accepted);
			},
			list: () => [statusOf(listedRefused)],
			auth: {
				statusForConnection: () => ({
					providerId: "connection:keyed",
					available: true,
					credentialType: "api_key",
					source: "stored-api-key",
					detail: null,
				}),
				setApiKey: (_id: string, key: string) => {
					stored.push(key);
					accepted = key === "good";
				},
				login: async () => {},
				damageReason: () => null,
			},
		} as never,
		getSettings: () => ({ connections: [connection] }) as never,
		notify: (_level, text) => notices.push(text),
		refreshFooter() {},
		renderContextIsland() {},
		renderTaskIsland() {},
		requestRender() {},
		getOverlayState: () => state as never,
		setOverlayState: (next) => {
			state = next;
		},
		getOverlayHandle: () => handle as never,
		setOverlayHandle: (next) => {
			handle = next;
		},
		openAuthDialog: () =>
			({
				handle: { hide() {} },
				controller: {
					setLines: (next: ReadonlyArray<string>) => lines.push([...next]),
					appendLine() {},
					prompt: (label: string) => {
						prompts.push(label);
						return new Promise<string>((resolve) => {
							answer = resolve;
						});
					},
					cancel() {},
					dismiss() {},
				},
			}) as never,
	});

	// A stored key nobody refused yet is tried first; the refusal turns the same dialog into key input.
	const first = life.openConnectFlow("keyed");
	for (let i = 0; i < 5 && prompts.length === 0; i++) await nextLoop();
	strictEqual(probes, 1);
	deepStrictEqual(prompts, ["API key"]);
	match(notices.at(-1) ?? "", /^keyed refused the API key \(HTTP 401: Unauthorized\); Connect asks for a new one\.$/u);
	doesNotMatch(notices.at(-1) ?? "", /Edit URL/u, "a refused key is not an address to fix");
	match(lines.at(-1)?.at(-1) ?? "", /stored API key was refused \(HTTP 401: Unauthorized\)\. Enter a replacement key/u);
	answer("bad");
	await first;
	deepStrictEqual(stored, ["bad"]);

	// Once refused, Connect does not probe the refused key again: it asks for the replacement at once.
	listedRefused = true;
	const second = life.openConnectFlow("keyed");
	for (let i = 0; i < 5 && prompts.length === 1; i++) await nextLoop();
	strictEqual(probes, 2, "only the probe of the key just entered ran");
	deepStrictEqual(prompts, ["API key", "API key"]);
	answer("good");
	await second;
	deepStrictEqual(stored, ["bad", "good"]);
	strictEqual(probes, 3);
	match(notices.at(-1) ?? "", /^connected keyed \(healthy\)$/u);
});

test("Esc on a Connect sign-in aborts the login, so its callback listener closes and nothing reports an error", async () => {
	const { createOverlayAuthLifecycle } = await import("../../src/interactive/overlay-auth-lifecycle.js");
	const connection = { id: "codex", runtime: "openai-codex" };
	const runtime = { id: "openai-codex", auth: "oauth", tier: "cloud" };
	const signals: AbortSignal[] = [];
	const notices: string[] = [];
	let cancelDialog: () => void = () => {};
	let state = "closed";
	let handle: unknown = null;
	const life = createOverlayAuthLifecycle({
		tui: {} as never,
		providers: {
			getRuntime: () => runtime,
			probeConnection: async () => null,
			auth: {
				statusForConnection: () => ({
					providerId: "openai-codex",
					available: false,
					credentialType: null,
					source: "missing",
					detail: null,
				}),
				setApiKey() {},
				// Stands in for a flow waiting on its browser callback: it settles only when its signal aborts.
				login: (_id: string, callbacks: { signal?: AbortSignal }) => {
					const signal = callbacks.signal;
					if (signal) signals.push(signal);
					return new Promise<void>((_resolve, reject) => {
						signal?.addEventListener("abort", () => reject(new Error("Login cancelled")), { once: true });
					});
				},
				damageReason: () => null,
			},
		} as never,
		getSettings: () => ({ connections: [connection] }) as never,
		notify: (_level, text) => notices.push(text),
		refreshFooter() {},
		renderContextIsland() {},
		renderTaskIsland() {},
		requestRender() {},
		getOverlayState: () => state as never,
		setOverlayState: (next) => {
			state = next;
		},
		getOverlayHandle: () => handle as never,
		setOverlayHandle: (next) => {
			handle = next;
		},
		openAuthDialog: (_tui, _title, onCancel) => {
			cancelDialog = onCancel;
			return {
				handle: { hide() {} },
				controller: {
					setLines() {},
					appendLine() {},
					prompt: () => new Promise<string>(() => {}),
					cancel() {},
					dismiss() {},
				},
			} as never;
		},
	});

	const flow = life.openConnectFlow("codex");
	for (let i = 0; i < 5 && signals.length === 0; i++) await nextLoop();
	strictEqual(signals.length, 1, "the login received a signal");
	strictEqual(signals[0]?.aborted, false);
	cancelDialog();
	await flow;
	strictEqual(signals[0]?.aborted, true, "Esc aborted the login");
	strictEqual(state, "closed");
	for (let i = 0; i < 3; i++) await nextLoop();
	deepStrictEqual(notices, [], "a cancelled sign-in is not an error");

	// A second Connect in the same process starts a fresh login with its own live signal.
	const again = life.openConnectFlow("codex");
	for (let i = 0; i < 5 && signals.length === 1; i++) await nextLoop();
	strictEqual(signals.length, 2);
	strictEqual(signals[1]?.aborted, false);
	life.finish(true);
	await again;
	strictEqual(signals[1]?.aborted, true);
});

test("the interview rail names the option move key in a list, first among the keys a narrow rail gives up", async () => {
	const { createAskUserViewForTesting } = await import("../../src/interactive/overlays/ask-user.js");
	const { fitHintEntries } = await import("../../src/interactive/overlay-frame.js");
	const view = createAskUserViewForTesting({ rows: 40 });
	const pending = view.ask([
		{ header: "Depth", question: "Which depth?", options: [{ label: "Fast" }, { label: "Thorough" }] },
		{ header: "Summary", question: "Summary length?", options: [{ label: "Short" }, { label: "Long" }] },
	]);
	const hint = view.footerHint();
	match(hint, /^\[↑↓\] move · \[\?\] details · /u, hint);
	match(hint, /\[Enter\] record answer · \[Esc\] cancel interview$/u, hint);
	// The rail leads with the key that records, so the move key stands right after it and leaves before the others.
	const narrow = fitHintEntries(
		[
			{ key: "Enter", verb: "record" },
			{ key: "↑↓", verb: "move", critical: false },
			{ key: "?", verb: "details" },
			{ key: "Esc", verb: "cancel" },
		],
		44,
	);
	strictEqual(narrow, "[Enter] record · [?] details · [Esc] cancel");
	view.cancel();
	await pending.catch(() => {});
});

test("a worker run's calls that reached the provider count as sent beside the session's own", async () => {
	const { telemetryCall, telemetryViewOf } = await import("../harness/telemetry-view.js");
	const { sentCallCount } = await import("../../src/interactive/usage-words.js");
	const { factKnownValue } = await import("../../src/core/telemetry/known.js");
	const run = [
		...telemetryCall("session-1", { usage: { input: 10, output: 2 } }),
		...telemetryCall("session-1", { usage: { input: 12, output: 3 } }),
	];
	const view = telemetryViewOf("session-1", telemetryCall("session-1"), new Map([["run-1", run]]));
	const worker = view.cost("role").groups.find((group) => group.key === "worker");
	strictEqual(factKnownValue(worker?.calls.fact ?? { kind: "unknown", reason: "not-observed" }), 2);
	strictEqual(sentCallCount(view, { roles: ["worker"] }), 2, "both worker rounds went out");
	strictEqual(sentCallCount(view, { roles: ["main"] }), 1);
	strictEqual(sentCallCount(view), 3, "the model calls row reconciles with the Models tab");
	const { exitSpend } = await import("../../src/interactive/exit-summary-collector.js");
	const card = exitSpend(view, "1970-01-01T00:00:00.000Z");
	strictEqual(
		card.kind === "ready" ? card.visitCalls : null,
		3,
		"the exit card counts the workers' calls as /usage does",
	);
});

test("Reply from names only a route that replied; an admission that never sent prints no provenance", async () => {
	const { assistantModelLabel } = await import("../../src/core/assistant-model.js");
	const panel = createChatPanel({ getRunConnection: () => "mock-router" });
	panel.appendUser("two");
	panel.applyEvent({ type: "agent_start" } as never);
	const refused = {
		role: "assistant",
		provider: "openai-completions",
		model: "cold-b",
		content: [],
		stopReason: "error",
		errorMessage: "cannot load 'cold-b' on 'mock-router': the server holds 1 model at a time",
		usage: { input: 0, output: 0, totalTokens: 0 },
	};
	panel.applyEvent({ type: "message_start", message: { ...refused } } as never);
	const settled = {
		...refused,
		callInvoked: false,
		failure: { invoked: false, stage: "admission", httpStatus: null, errorClass: "admission_refused" },
	};
	panel.applyEvent({ type: "message_end", message: settled } as never);
	panel.applyEvent({ type: "agent_end", messages: [settled] } as never);
	const output = screen(panel);
	doesNotMatch(output, /Reply from/u, output);
	match(output, /cannot load 'cold-b'/u);
	const exported = assistantModelLabel(settled);
	strictEqual(exported, null, "the transcript export names no model for a call never sent");
	const answered = { ...refused, content: [{ type: "text", text: "Done." }], stopReason: "stop" };
	strictEqual(assistantModelLabel(answered, "mock-router"), "mock-router · cold-b");
});

test("Reply from stays off a first reply from the configured route and names one from elsewhere", () => {
	let model = "gpt-6-luna";
	const panel = createChatPanel({ getRunConnection: () => "copilot", getRunModel: () => model });
	const reply = (wire: string): void => {
		panel.appendUser("hi");
		panel.applyEvent({ type: "agent_start" } as never);
		const message = { role: "assistant", provider: "openai-completions", model: wire, content: [], usage: {} };
		panel.applyEvent({ type: "message_start", message } as never);
		const done = { ...message, content: [{ type: "text", text: "Done." }], stopReason: "stop" };
		panel.applyEvent({ type: "message_end", message: done } as never);
		panel.applyEvent({ type: "agent_end", messages: [done] } as never);
	};
	reply("gpt-6-luna");
	doesNotMatch(screen(panel), /Reply from/u, screen(panel));
	model = "gpt-6-sol";
	reply("gpt-6-sol");
	match(screen(panel), /Reply from copilot · gpt-6-sol/u, screen(panel));
});

test("the exit summary counts a finished worker whose validation failed as Fleet does, never as succeeded", async () => {
	const { composeTrustStatus } = await import("../../src/domains/evidence/trust-status.js");
	const { renderExitSummary } = await import("../../src/interactive/exit-summary.js");
	const { createExitSummaryCollector } = await import("../../src/interactive/exit-summary-collector.js");
	const { telemetryViewOf } = await import("../harness/telemetry-view.js");
	const bus = createTelemetryHub();
	const collector = createExitSummaryCollector({
		bus,
		telemetry: {
			subscribe: () => () => {},
			read: { live: () => telemetryViewOf("session-1", []), subscribe: () => () => {} },
		} as never,
		dispatch: {},
		session: { current: () => ({ id: "session-1", hasModelTurn: true }) } as never,
		getTurns: () => 1,
		getToolCounts: () => new Map(),
		getModel: () => null,
	});
	const trust = (state: "validated" | "failed") =>
		composeTrustStatus({
			artifactIntegrity: {
				state: "verified",
				source: { kind: "run_seal", id: "run" },
				authority: { kind: "pancode", id: "receipt-integrity" },
				artifacts: [],
			},
			validationGrounding: {
				state,
				source: { kind: "run_record", id: "run" },
				authority: { kind: "validator", id: "result-quality" },
				artifacts: [],
			},
		});
	for (const [runId, state] of [
		["run-a", "failed"],
		["run-b", "failed"],
		["run-c", "validated"],
	] as const) {
		bus.emit("run.started", { runId, agentId: "verifier", connectionId: "mini", wireModelId: "m" } as never);
		bus.emit("run.completed", { runId, agentId: "verifier", outcome: "succeeded" } as never);
		collector.observeRunResult(runId, { outcome: "succeeded", trust: trust(state), toolCalls: 3 });
	}
	bus.emit("run.started", { runId: "run-d", agentId: "verifier", connectionId: "mini", wireModelId: "m" } as never);
	bus.emit("run.failed", { runId: "run-d", agentId: "verifier", outcome: "canceled" } as never);
	const card = renderExitSummary(collector.snapshot(), "on", 120, false, "standard").join("\n");
	match(card, /^ {2}workers +2 validation failed · 1 succeeded · 1 cancelled$/mu, card);
	const detail = renderExitSummary(collector.snapshot(), "on", 120, false, "detailed").join("\n");
	match(
		detail,
		/^ {2}workers +(?=.*verifier run-a validation failed)(?=.*verifier run-b validation failed).*cancelled/mu,
		detail,
	);
	strictEqual(detail.match(/verifier validation failed/gu)?.length, 2, "the timeline says what each run's record says");
});

test("the exit summary reads a review's failing verdict as what it found, not as a failed validation", async () => {
	const { composeTrustStatus } = await import("../../src/domains/evidence/trust-status.js");
	const { renderExitSummary } = await import("../../src/interactive/exit-summary.js");
	const { createExitSummaryCollector } = await import("../../src/interactive/exit-summary-collector.js");
	const { telemetryViewOf } = await import("../harness/telemetry-view.js");
	const bus = createTelemetryHub();
	const collector = createExitSummaryCollector({
		bus,
		telemetry: {
			subscribe: () => () => {},
			read: { live: () => telemetryViewOf("session-1", []), subscribe: () => () => {} },
		} as never,
		dispatch: {},
		session: { current: () => ({ id: "session-1", hasModelTurn: true }) } as never,
		getTurns: () => 1,
		getToolCounts: () => new Map(),
		getModel: () => null,
	});
	const trust = composeTrustStatus({
		artifactIntegrity: {
			state: "verified",
			source: { kind: "run_seal", id: "run" },
			authority: { kind: "pancode", id: "receipt-integrity" },
			artifacts: [],
		},
		validationGrounding: {
			state: "failed",
			source: { kind: "run_record", id: "run" },
			authority: { kind: "validator", id: "result-quality" },
			artifacts: [],
		},
	});
	bus.emit("run.started", { runId: "run-r", agentId: "verifier", connectionId: "mini", wireModelId: "m" } as never);
	bus.emit("run.completed", { runId: "run-r", agentId: "verifier", outcome: "succeeded" } as never);
	collector.observeRunResult("run-r", { outcome: "succeeded", trust, toolCalls: 3, reviewFindings: 1 });
	const detail = renderExitSummary(collector.snapshot(), "on", 120, false, "detailed").join("\n");
	doesNotMatch(detail, /failed validation|validation failed/u, detail);
	match(detail, /verifier run-r review found 1 issue/u, detail);
});

test("the exit summary counts a failed-over council member once, by its last attempt, and the sealed report not at all", async () => {
	const { renderExitSummary } = await import("../../src/interactive/exit-summary.js");
	const { createExitSummaryCollector } = await import("../../src/interactive/exit-summary-collector.js");
	const { telemetryViewOf } = await import("../harness/telemetry-view.js");
	const bus = createTelemetryHub();
	const collector = createExitSummaryCollector({
		bus,
		telemetry: {
			subscribe: () => () => {},
			read: { live: () => telemetryViewOf("session-1", []), subscribe: () => () => {} },
		} as never,
		dispatch: {},
		session: { current: () => ({ id: "session-1", hasModelTurn: true }) } as never,
		getTurns: () => 1,
		getToolCounts: () => new Map(),
		getModel: () => null,
	});
	const start = (runId: string, assignmentId: string, attempt: number) =>
		bus.emit("run.started", {
			runId,
			agentId: "scout",
			connectionId: "mini",
			wireModelId: "m",
			assignmentId,
			attempt,
		} as never);
	for (const [attempt, runId] of ["broken-r0", "broken-r1", "broken-r2"].entries()) {
		start(runId, "broken", attempt);
		bus.emit("run.failed", { runId, agentId: "scout", outcome: "failed" } as never);
	}
	start("alpha-r0", "alpha", 0);
	bus.emit("run.completed", { runId: "alpha-r0", agentId: "scout", outcome: "succeeded" } as never);
	// The sealed report runs no model, so it is no worker, whatever synthesis the council was asked for.
	bus.emit("run.started", {
		runId: "seal-1",
		agentId: "council-synthesis",
		connectionId: "mini",
		wireModelId: "m",
		assignmentId: "seal-1",
		attempt: 0,
	} as never);
	bus.emit("run.completed", { runId: "seal-1", agentId: "council-synthesis", outcome: "succeeded" } as never);
	const snapshot = collector.snapshot();
	const card = renderExitSummary(snapshot, "on", 120, false, "standard").join("\n");
	match(card, /^ {2}workers +1 failed · 1 succeeded$/mu, card);
	deepStrictEqual(
		(snapshot?.workers ?? []).map((worker) => worker.runId),
		["broken-r2", "alpha-r0"],
	);
});

test("a chained verify step naming no declared check seals no failed validation and leaves an earlier pass standing", async () => {
	const { gatewayChainReceipts } = await import("../../src/core/tool-surface.js");
	const chained = (unresolved: boolean) => ({
		details: {
			op: "chain",
			chainResults: [
				{
					id: "v",
					capability: "verify",
					args: { check: "nosuch-check" },
					isError: true,
					result: {
						content: [{ type: "text", text: "verify: 'nosuch-check' is not a declared check." }],
						details: {
							...(unresolved ? { unresolved: true } : {}),
							chainAdmission: {
								outcome: "error",
								decision: "allowed",
								actionClass: "execute",
								...(unresolved ? { unresolved: true } : {}),
							},
						},
					},
				},
			],
		},
	});
	const [unknown] = gatewayChainReceipts("gateway", chained(true));
	strictEqual(unknown?.admission.unresolved, true, "the chain receipt keeps the fact that nothing ran");
	const [ranAndFailed] = gatewayChainReceipts("gateway", chained(false));
	strictEqual(ranAndFailed?.admission.unresolved, undefined);
	const stats = [{ tool: "verify", count: 2, ok: 1, errors: 1, blocked: 0 }];
	const facts = typedValidationFactsFromVerifyCalls(
		stats,
		[
			{ check: "lint", outcome: "ok" },
			{ check: "nosuch-check", outcome: unknown?.admission.unresolved === true ? "unresolved" : "error" },
		],
		unchanged,
	);
	deepStrictEqual(
		facts.map((fact) => fact.passed),
		[true],
		"only the check that ran is sealed, and it passed",
	);
});

test("the run row model gives the 6.2 and 6.6 rows, the run sort order and the count row (W0-5)", () => {
	const glyphs: Record<string, string> = {
		error: "✗",
		warn: "!",
		phaseBlocked: "‖",
		cancelled: "⊘",
		queued: "◌",
		running: "●",
		ok: "✓",
		workerAgent: "◆",
		subProcess: "↳",
		sep: "·",
		ellipsis: "…",
	};
	const plain = (cells: RunCell[]): string =>
		cells.map((cell) => cell.lead + (cell.glyph === undefined ? "" : glyphs[cell.glyph]) + cell.text).join("");
	const now = 1_000_000;
	const heldElsewhere = {
		expiresAt: now + 212_000,
		held: false,
		fallback: "deny" as const,
		decider: "operator" as const,
		owner: "s-7f3a",
	};
	const failed: RunFacts = {
		agent: "verifier",
		origin: "model",
		outcome: "succeeded",
		validation: "failed",
		integrity: "verified",
		reason: "validation failed: verify 'gate-1' exited with code 127",
		task: "Run the test suite with `python -m pytest -v`.",
		elapsed: "8.4s",
	};
	const unverified: RunFacts = {
		agent: "scout",
		helper: true,
		origin: "model",
		outcome: "succeeded",
		validation: "none",
		integrity: "unverified",
		task: "Map the modules under src/ and their functions.",
		elapsed: "9.1s",
	};
	const queued: RunFacts = {
		agent: "scout",
		helper: true,
		origin: "model",
		outcome: "queued",
		phase: "waiting for a slot · 3/4 copilot",
		elapsed: "1.0s",
	};
	const held: RunFacts = {
		agent: "verifier",
		origin: "model",
		outcome: "running",
		task: "Run the test suite with `python -m pytest -v`.",
		elapsed: "1m02s",
		approval: {
			decider: "operator",
			owner: "s-7f3a",
			cardDocked: true,
			words: (room) => approvalWaitWords({ approvalWindow: heldElsewhere }, { now, room }),
		},
	};
	const runs = [failed, unverified, queued, held];
	const identityWidth = runIdentityWidth(runs, visibleWidth);
	const rows = (width: number): string[] =>
		runs.map((run) => plain(runRow(run, { width, identityWidth, measure: visibleWidth }).cells));
	deepStrictEqual(rows(80), [
		"✗ ◆ verifier   8.4s  validation failed: verify 'gate-1' exited with code 127",
		"! ◆ ↳ scout    9.1s  unverified · Map the modules under src/ and their function…",
		"◌ ◆ ↳ scout          waiting for a slot · 3/4 copilot",
		"● ◆ verifier  1m02s  running · approval held by session s-7f3a · denied in 3:32",
	]);
	deepStrictEqual(rows(40), [
		"✗ ◆ verifier   8.4s  validation failed:…",
		"! ◆ ↳ scout    9.1s  unverified · Map t…",
		"◌ ◆ ↳ scout          waiting for a slot…",
		"● ◆ verifier  1m02s  running",
	]);
	for (const width of [80, 40]) {
		for (const row of rows(width)) ok(visibleWidth(row) <= width, `${row} fits ${width} cells`);
		doesNotMatch(rows(width)[0] as string, /pytest/u, "a failed run's text is its reason, not its task");
		doesNotMatch(rows(width)[3] as string, /\[Enter\]/u, "an ask another session owns names no key");
	}

	const mixed: RunFacts[] = [
		{ agent: "done", origin: "model", outcome: "succeeded", validation: "passed", integrity: "verified", startedAt: 1 },
		{ agent: "cancelled", origin: "model", outcome: "cancelled", startedAt: 1 },
		{ agent: "queued", origin: "model", outcome: "queued", startedAt: 1 },
		{ agent: "running", origin: "model", outcome: "running", startedAt: 1 },
		{ agent: "warning", origin: "model", outcome: "succeeded", integrity: "unverified", startedAt: 1 },
		{ agent: "failed", origin: "model", outcome: "failed", startedAt: 1 },
		{
			agent: "waiting",
			origin: "model",
			outcome: "running",
			approval: { decider: "operator", words: () => "needs approval" },
			startedAt: 1,
		},
	];
	const sorted = [...mixed].sort(compareRuns);
	deepStrictEqual(
		sorted.map((run) => run.agent),
		["waiting", "failed", "warning", "running", "queued", "cancelled", "done"],
	);
	deepStrictEqual(sorted.map(runSortRank), [0, 1, 2, 3, 4, 5, 6]);

	const runningRun = mixed[3] as RunFacts;
	const counts = runCountBuckets([
		mixed[5] as RunFacts,
		mixed[6] as RunFacts,
		runningRun,
		runningRun,
		mixed[2] as RunFacts,
	]);
	strictEqual(plain(runCountRow(counts, 80)), "✗ 1 failed · ‖ 1 waiting · ● 2 running · ◌ 1 queued");
	strictEqual(plain(runCountRow(counts, 24)), "✗ 1 failed · ‖ 1 waiting");
});
