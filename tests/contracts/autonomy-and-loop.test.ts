// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { parseExtensionRuntimeV2 } from "@pancode/sdk/pack";
import { Type } from "typebox";
import { runHeadlessMainAgent } from "../../src/cli/modes/print.js";
import { resolveRunExit } from "../../src/cli/modes/run-json-schema-v2.js";
import { sealedFactsNotVerified } from "../../src/cli/run-output.js";
import type { PancodeSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { configureGuardrails, guardrailValuesFromSettings } from "../../src/core/guardrails.js";
import { readLayeredSettings } from "../../src/core/settings-layers.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { journalDefinition, validPayload } from "../../src/core/telemetry/events.js";
import { createTelemetryHub, telemetryHub } from "../../src/core/telemetry/hub.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import type { ToolName } from "../../src/core/tool-names.js";
import { ToolNames } from "../../src/core/tool-names.js";
import type { TurnConstraints } from "../../src/core/turn-constraints.js";
import { turnScopeGuidance } from "../../src/core/turn-constraints.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { createReadStreakRegistration } from "../../src/domains/middleware/read-streak.js";
import type { MiddlewareHookInput } from "../../src/domains/middleware/types.js";
import type { ProvidersContract, RuntimeDescriptor } from "../../src/domains/providers/index.js";
import { EMPTY_CAPABILITIES } from "../../src/domains/providers/index.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import type {
	AutonomousCaps,
	AutonomyHalt,
	AutonomyStatus,
	AutonomyWindow,
	AutonomyWindowDeps,
} from "../../src/domains/safety/autonomy-window.js";
import {
	autonomousCaps,
	autonomyHaltNotice,
	autonomyHaltReason,
	createAutonomyWindow,
	describeOpenDecision,
	headlessHaltNotice,
	OPEN_DECISION_LIMIT,
} from "../../src/domains/safety/autonomy-window.js";
import type { SafetyDecision } from "../../src/domains/safety/contract.js";
import { AUTONOMOUS_CAP_REASON, BUDGET_ROLL_REASON, callChangesTree } from "../../src/domains/safety/index.js";
import { hashToolCall } from "../../src/domains/safety/loop-detector.js";
import type { SafetyJudgeNote } from "../../src/domains/safety/safety-judge.js";
import type { SessionContract, TurnInput } from "../../src/domains/session/contract.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { readCallJournal } from "../../src/domains/telemetry/call-journal.js";
import type { TelemetryContract } from "../../src/domains/telemetry/contract.js";
import { whyStopped } from "../../src/domains/telemetry/read-model-why-stopped.js";
import { createSessionJournals } from "../../src/domains/telemetry/session-journals.js";
import { loadSessionTelemetrySource } from "../../src/domains/telemetry/telemetry-source.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { openAICompletionsApiProvider } from "../../src/engine/apis/openai-completions.js";
import type { CreateLoopGuardRegistrationOptions } from "../../src/engine/loop-guard.js";
import {
	callReadWidth,
	callRepeatsAsRead,
	createLoopGuardRegistration,
	INTERACTIVE_LOOP_BLOCK_BUDGET,
	INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
	readOrchTurnToolCallBudget,
} from "../../src/engine/loop-guard.js";
import { stripTerminalSequences, visibleWidth } from "../../src/engine/tui.js";
import type { AgentEvent, AgentMessage, Model } from "../../src/engine/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createSafetyJudgeHost } from "../../src/entry/safety-judge-host.js";
import { renderExitSummary } from "../../src/interactive/exit-summary.js";
import { createExitSummaryCollector } from "../../src/interactive/exit-summary-collector.js";
import { renderDeckDrawer } from "../../src/interactive/footer/deck-drawer.js";
import { renderCompactDashboard } from "../../src/interactive/footer/pages.js";
import {
	claimToolMarkupReprompt,
	EMPTY_ANSWER_REPROMPT_NOTICE_KEY,
	noAnswerReprompt,
	rebaseToolMarkupReprompt,
	TOOL_MARKUP_REPROMPT_CAP,
	TOOL_MARKUP_REPROMPT_NOTICE_KEY,
	toolCallLabel,
} from "../../src/session-control/chat-loop/messages.js";
import type { ChatLoop, ChatLoopEvent, CreateChatLoopDeps } from "../../src/session-control/chat-loop.js";
import { createChatLoop } from "../../src/session-control/chat-loop.js";
import {
	assessDraftLoop,
	assessRepetition,
	assessToolCallFlood,
	shouldAssessRepetition,
	thinkingOverrunReason,
} from "../../src/session-control/repetition-detector.js";
import {
	commitObservationReservation,
	finalizeObservation,
	observationBudgetExhausted,
	releaseObservation,
	reserveObservation,
	runObservationPool,
} from "../../src/tools/observation.js";
import type { ToolInvokeOptions } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { footerState } from "../harness/footer-fixture.js";
import type { GuardCall, GuardResult } from "../harness/loop-guard.js";
import { loopSafety, runGuardScenario } from "../harness/loop-guard.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

describe("autonomy window", () => {
	const NO_CAPS: AutonomousCaps = { toolCalls: 0, minutes: 0, tokens: 0 };

	function windowFixture(
		initial: Partial<AutonomousCaps> | null = {},
		options: Pick<AutonomyWindowDeps, "confinement" | "emit"> = {},
	) {
		let caps = initial === null ? null : { ...NO_CAPS, ...initial };
		let clock = 0;
		let session = "s1";
		const halts: AutonomyHalt[] = [];
		const events: Array<{ name: string; payload: Record<string, unknown>; session: string | null }> = [];
		const window = createAutonomyWindow({
			caps: () => caps,
			onHalt: (halt) => halts.push(halt),
			session: () => session,
			now: () => clock,
			...options,
			emit: (name, payload, session) => {
				options.emit?.(name, payload, session);
				events.push({ name, payload: payload as Record<string, unknown>, session });
			},
		});
		return {
			window,
			halts,
			events,
			advance: (ms: number) => {
				clock += ms;
			},
			setCaps: (next: AutonomousCaps | null) => {
				caps = next;
			},
			setSession: (next: string) => {
				session = next;
			},
		};
	}

	test("the autonomous window counts across continuations, latches once and reopens when the operator speaks", () => {
		const fx = windowFixture({ toolCalls: 3 });
		fx.window.turnStarted();
		fx.window.toolCall();
		fx.window.toolCall();
		fx.window.turnSettled();
		// A continuation is a new turn in the same window.
		fx.window.turnStarted();
		strictEqual(fx.window.halted(), null);
		fx.window.toolCall();
		strictEqual(fx.halts.length, 1);
		deepStrictEqual(
			{ kind: fx.halts[0]?.kind, limit: fx.halts[0]?.limit, calls: fx.halts[0]?.usage.toolCalls },
			{ kind: "calls", limit: 3, calls: 3 },
		);
		fx.window.toolCall();
		strictEqual(fx.halts.length, 1, "a halt latches once");
		fx.window.turnSettled();
		strictEqual(fx.window.reopen()?.kind, "calls");
		strictEqual(fx.window.halted(), null);
		strictEqual(fx.window.usage().toolCalls, 0);
		strictEqual(fx.window.reopen(), null);
		// The visit's report keeps what earlier windows ran, through a reopen and a session change such as /resume.
		fx.window.turnStarted();
		fx.window.toolCall();
		fx.advance(1500);
		fx.window.turnSettled();
		fx.setSession("s2");
		fx.window.turnStarted();
		fx.advance(500);
		fx.window.turnSettled();
		deepStrictEqual(
			{ calls: fx.window.report()?.usage.toolCalls, ms: fx.window.report()?.usage.activeMs },
			{ calls: 5, ms: 2000 },
		);
		deepStrictEqual(fx.window.report(true)?.usage, { toolCalls: 0, activeMs: 500, tokens: 0 });
	});

	test("token and minute caps trip on the next call event, never between turns", () => {
		const tokens = windowFixture({ tokens: 1000 });
		tokens.window.tokens({ total: { value: 600 } });
		tokens.window.tokens({ total: { value: Number.NaN } });
		strictEqual(tokens.halts.length, 0);
		tokens.window.tokens({ total: { value: 400 } });
		strictEqual(tokens.halts[0]?.kind, "tokens");

		const minutes = windowFixture({ minutes: 1 });
		minutes.window.turnStarted();
		minutes.advance(61_000);
		minutes.window.turnSettled();
		strictEqual(minutes.halts.length, 0, "a settled turn only accrues time");
		minutes.window.turnStarted();
		minutes.window.toolCall();
		strictEqual(minutes.halts[0]?.kind, "minutes");
		ok((minutes.halts[0]?.usage.activeMs ?? 0) >= 61_000);
	});

	test("a finish settling after the autonomousMinutes boundary triggers the pause without counting toward toolCalls", () => {
		const fx = windowFixture({ toolCalls: 1, minutes: 1 });
		fx.window.turnStarted();
		fx.advance(10_000);
		// Under the minute boundary, finish (countTowardsCap: false) must neither count toward nor trip toolCalls.
		fx.window.toolCall({ countTowardsCap: false });
		strictEqual(fx.window.usage().toolCalls, 0);
		strictEqual(fx.halts.length, 0);
		strictEqual(fx.window.halted(), null);

		// Once autonomousMinutes is crossed, finish settling still runs cap checks and latches the minute pause.
		fx.advance(51_000);
		fx.window.toolCall({ countTowardsCap: false });
		strictEqual(fx.window.usage().toolCalls, 0);
		strictEqual(fx.halts.length, 1);
		strictEqual(fx.halts[0]?.kind, "minutes");
		strictEqual(fx.window.halted()?.kind, "minutes");
		ok((fx.halts[0]?.usage.activeMs ?? 0) >= 61_000);
		fx.window.turnSettled();
		const capEvent = fx.events.find((entry) => entry.name === "autonomy.cap_reached");
		strictEqual(capEvent?.payload.kind, "minutes");
		strictEqual(capEvent?.payload.toolCalls, 0);
	});

	test("below yolo nothing counts; at yolo with every cap off a judge escalation still halts", () => {
		strictEqual(autonomousCaps("default", DEFAULT_SETTINGS.safety.limits), null);
		deepStrictEqual(autonomousCaps("yolo", DEFAULT_SETTINGS.safety.limits), {
			toolCalls: DEFAULT_SETTINGS.safety.limits.autonomousToolCalls,
			minutes: DEFAULT_SETTINGS.safety.limits.autonomousMinutes,
			tokens: DEFAULT_SETTINGS.safety.limits.autonomousTokens,
		});
		const off = windowFixture(null);
		off.window.toolCall();
		off.window.haltFor("judge", "3 blocks in a row");
		strictEqual(off.halts.length, 0);
		strictEqual(off.window.usage().toolCalls, 0);

		const zero = windowFixture();
		for (let i = 0; i < 50; i += 1) zero.window.toolCall();
		strictEqual(zero.halts.length, 0);
		zero.window.haltFor("judge", "3 blocks in a row");
		strictEqual(zero.window.halted()?.kind, "judge");
		// Leaving yolo hides the latch; nothing below yolo is paused.
		zero.setCaps(null);
		strictEqual(zero.window.halted(), null);
	});

	test("a new session starts a fresh window", () => {
		const fx = windowFixture({ toolCalls: 2 });
		fx.window.toolCall();
		fx.window.toolCall();
		strictEqual(fx.window.halted()?.kind, "calls");
		fx.setSession("s2");
		strictEqual(fx.window.halted(), null);
		fx.window.toolCall();
		strictEqual(fx.window.usage().toolCalls, 1);
	});

	test("settled call tokens weigh carried prefix at one tenth and the notices name the way back", () => {
		const countOne = (usage: unknown): number => {
			const fx = windowFixture();
			fx.window.tokens(usage);
			return fx.window.usage().tokens;
		};
		// A breakdown wins over the total, which counts cache reads in full; carried prefix weighs 0.1 (cw-2).
		strictEqual(
			countOne({
				total: { value: 91_300 },
				input: { value: 800 },
				cacheRead: { value: 90_000 },
				cacheWrite: { value: 300 },
				output: { value: 200 },
			}),
			10_300,
		);
		// A total alone cannot be weighted, so it counts in full.
		strictEqual(countOne({ total: { value: 90 } }), 90);
		strictEqual(countOne({ input: { value: 10 }, cacheRead: { value: 5 }, output: { value: 3 }, cacheWrite: {} }), 14);
		strictEqual(countOne(null), 0);
		const halt: AutonomyHalt = {
			kind: "calls",
			limit: 600,
			detail: "600-call cap",
			usage: { toolCalls: 600, activeMs: 38 * 60_000, tokens: 1_900_000 },
		};
		match(
			autonomyHaltNotice(halt),
			/600-call cap \(600 tool calls, 38 min, 1\.9M cap tokens\).*Enter on an empty prompt continues for another 600 calls/u,
		);
		match(autonomyHaltNotice(halt, "headless"), /^autonomous-cap: .*pancode run --continue/u);
		match(
			autonomyHaltNotice({ kind: "judge", detail: "3 blocks in a row", usage: halt.usage }, "headless"),
			/^judge-streak: /u,
		);
	});

	test("yolo journals entering, open decisions without their command, the halt, the resume and the end", () => {
		const { window, events } = windowFixture(
			{ toolCalls: 2 },
			{
				confinement: () => "contained",
				emit(name, payload) {
					const project = journalDefinition(name).project as ((p: unknown) => unknown) | undefined;
					ok(validPayload(name, project?.(payload) ?? payload), name);
				},
			},
		);
		window.turnStarted();
		window.openDecision({ tool: "bash", command: "git push origin main", kind: "operator-only", rule: "git-push" });
		window.toolCall();
		window.toolCall();
		window.reopen();
		window.end();
		deepStrictEqual(
			events.map((e) => e.name),
			["autonomy.entered", "autonomy.open_decision", "autonomy.cap_reached", "autonomy.resumed", "autonomy.ended"],
		);
		ok(events.every((e) => e.session === "s1"));
		deepStrictEqual(events[0]?.payload, { confinement: "contained", capToolCalls: 2, capMinutes: 0, capTokens: 0 });
		const project = journalDefinition("autonomy.open_decision").project as (p: unknown) => unknown;
		deepStrictEqual(project(events[1]?.payload), { tool: "bash", kind: "operator-only", rule: "git-push", seq: 1 });
		strictEqual(events[2]?.payload.openDecisions, 1);
		deepStrictEqual(events[4]?.payload, { reason: "shutdown", toolCalls: 0, tokens: 0, activeMs: 0, openDecisions: 1 });
		// Leaving yolo ends the stretch once; below yolo nothing is recorded.
		const { window: later, setCaps, events: laterEvents } = windowFixture({ toolCalls: 2 });
		later.turnStarted();
		later.openDecision({ tool: "bash", command: "git push", kind: "operator-only" });
		setCaps(null);
		later.turnStarted();
		later.openDecision({ tool: "bash", command: "ls", kind: "operator-only" });
		later.end();
		deepStrictEqual(
			laterEvents.map((e) => [e.name, e.payload.reason]),
			[
				["autonomy.entered", undefined],
				["autonomy.open_decision", undefined],
				["autonomy.ended", "left-yolo"],
			],
		);
		strictEqual(later.report()?.openDecisions.length, 1);
	});

	function executionAsk() {
		return {
			kind: "ask",
			classification: { actionClass: "execute", reasons: [] },
			rejection: { short: "", detail: "" },
		} as unknown as SafetyDecision;
	}

	test("open decisions are bounded, scrubbed and clipped, and a judge-streak end lists them", () => {
		const fx = windowFixture();
		for (let i = 0; i < OPEN_DECISION_LIMIT + 3; i += 1) {
			fx.window.openDecision({ tool: "bash", command: `echo ${i}`, kind: "no-verdict" });
		}
		const report = fx.window.report();
		strictEqual(report?.openDecisions.length, OPEN_DECISION_LIMIT);
		strictEqual(report?.openDecisionsOmitted, 3);
		strictEqual(report?.openDecisions[0]?.seq, 4);
		strictEqual(fx.window.openDecisions(true).length, OPEN_DECISION_LIMIT);
		fx.window.reopen();
		strictEqual(fx.window.openDecisions(true).length, 0, "the operator spoke since");

		const secret = ["sk-ant-api03", "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH"].join("-");
		const long = describeOpenDecision(
			{ tool: "bash", args: { command: `OPENAI_API_KEY=${secret} curl https://example.com/${"a".repeat(400)}` } },
			executionAsk(),
			"judge-block",
			"exfil",
		);
		ok(!long.command.includes(secret), long.command);
		ok(long.command.length <= 201);
		deepStrictEqual(
			{ tool: long.tool, kind: long.kind, rule: long.rule },
			{ tool: "bash", kind: "judge-block", rule: "exfil" },
		);

		const usage = { toolCalls: 4, activeMs: 0, tokens: 0 };
		const open = Array.from({ length: 12 }, (_, i) => ({
			seq: i + 1,
			tool: "bash",
			command: `rm -rf /tmp/x${i}`,
			kind: "judge-block" as const,
		}));
		const judge = autonomyHaltNotice({ kind: "judge", detail: "3 blocks in a row", usage }, "headless", open);
		match(judge, /Left for you \(12 open decisions\): 3\) bash `rm -rf \/tmp\/x2` \(judge-block\);.*12\) .*; 2 more\.$/u);
		match(
			autonomyHaltNotice({ kind: "calls", limit: 4, detail: "4-call cap", usage }, "interactive", open),
			/12 open decisions left for you\.$/u,
		);
		match(autonomyHaltNotice({ kind: "calls", limit: 4, detail: "4-call cap", usage }, "headless"), /fresh window$/u);
	});

	test("an open decision's command hides Authorization headers and bare provider tokens", () => {
		const github = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
		const anthropic = ["sk-ant-api03", "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH"].join("-");
		const opaque = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA";
		const entry = describeOpenDecision(
			{
				tool: "bash",
				args: {
					command: `curl -H 'Authorization: Bearer ${opaque}' -H "X-Token: ${github}" https://api.example.com && echo ${anthropic}`,
				},
			},
			executionAsk(),
			"judge-block",
		);
		for (const secret of [github, anthropic, opaque]) ok(!entry.command.includes(secret), entry.command);
		match(entry.command, /^curl -H 'Authorization: Bearer /u);
	});

	test("an open decision's command hides whole quoted credentials that hold spaces", () => {
		const ask = executionAsk();
		const command = (text: string): string =>
			describeOpenDecision({ tool: "bash", args: { command: text } }, ask, "judge-block").command;
		for (const quote of [`"`, `'`]) {
			const cases = [
				`PASSWORD=${quote}firstpart secondpart${quote} ./scripts/sync-assets`,
				`deploy --password ${quote}firstpart secondpart${quote} --token=${quote}firstpart secondpart${quote} now`,
				`curl -H ${quote}X-Api-Key: firstpart secondpart${quote} -H ${quote}Authorization: Basic firstpart secondpart${quote} x`,
			];
			for (const text of cases) {
				const shown = command(text);
				ok(!shown.includes("firstpart") && !shown.includes("secondpart"), shown);
			}
			match(command(cases[0] ?? ""), /\.\/scripts\/sync-assets$/u);
		}
	});

	test("a cache miss mid-window counts only prompt growth plus weighted prefix and output, and resets on reopen (291)", () => {
		const fx = windowFixture({ tokens: 5_000_000 });
		function settle(input: number, output: number, cacheRead = 0, cacheWrite = 0) {
			fx.window.tokens({
				input: { value: input },
				output: { value: output },
				cacheRead: { value: cacheRead },
				cacheWrite: { value: cacheWrite },
			});
		}
		// Call 1 (first in window): input 1,000 + cacheWrite 500 + cacheRead 100,000*0.1 + output 200 = 11,700 (prompt 101,500).
		settle(1_000, 200, 100_000, 500);
		// Call 2 (provider cache miss: whole 103,500 prefix sent as input): growth 2,000 + 101,500*0.1 + output 300 = 12,450.
		settle(103_500, 300);
		// Call 3 (cache hit, prompt grows by 1,500 to 105,000): growth 1,500 + 103,500*0.1 + output 250 = 12,100.
		settle(1_500, 250, 103_500);
		strictEqual(fx.window.usage().tokens, 11_700 + 12_450 + 12_100);
		// Compaction shrinks prompt (cold 20,000 input): growth 0 + 20,000*0.1 + output 400 = 2,400.
		settle(20_000, 400);
		strictEqual(fx.window.usage().tokens, 11_700 + 12_450 + 12_100 + 2_400);
		// Growth after compaction measures from the shrunken 20,000 baseline, not the pre-compaction peak:
		// prompt 25,000 -> growth 5,000 + 20,000*0.1 + output 100 = 7,100.
		settle(5_000, 100, 20_000);
		strictEqual(fx.window.usage().tokens, 11_700 + 12_450 + 12_100 + 2_400 + 7_100);
		// Operator speaks -> previousPrompt resets, so the next call falls back to first-call split.
		fx.window.reopen();
		settle(5_000, 100);
		strictEqual(fx.window.usage().tokens, 5_100);
	});

	test("an ended yolo audit stays ended: late settlements never reopen it", () => {
		const { window, events } = windowFixture();
		window.turnStarted();
		window.toolCall();
		window.end();
		window.toolCall();
		window.tokens({ total: { value: 10 } });
		window.turnStarted();
		window.openDecision({ tool: "bash", command: "ls", kind: "operator-only" });
		window.end();
		deepStrictEqual(
			events.map((event) => event.name),
			["autonomy.entered", "autonomy.ended"],
		);
		strictEqual(events[1]?.payload.toolCalls, 1);
	});

	test("a pending judge halt is dropped when its turn settles, the operator speaks or the session changes", () => {
		const fx = windowFixture();
		const block = { tool: "bash", command: "git push", kind: "judge-block" as const };
		fx.window.turnStarted();
		fx.window.haltFor("judge", "3 blocks in a row", true);
		strictEqual(fx.halts.length, 0, "nothing halts before the crossing block is recorded");
		fx.window.turnSettled();
		fx.window.reopen();
		fx.window.turnStarted();
		fx.window.openDecision(block);
		fx.window.toolCall();
		strictEqual(fx.halts.length, 0, "a settled turn's escalation never cancels the operator's next prompt");

		fx.window.haltFor("judge", "3 blocks in a row", true);
		fx.window.reopen();
		fx.window.openDecision(block);
		strictEqual(fx.halts.length, 0);

		fx.window.haltFor("judge", "3 blocks in a row", true);
		fx.setSession("s2");
		fx.window.openDecision(block);
		strictEqual(fx.halts.length, 0);

		fx.window.haltFor("judge", "3 blocks in a row", true);
		fx.window.toolCall();
		strictEqual(fx.halts.length, 1, "a block the registry never recorded still halts at the call's settlement");
		fx.window.reopen();
		fx.window.haltFor("judge", "4 blocks this session");
		strictEqual(fx.halts.length, 2, "a worker's escalation halts at once");
	});

	test("the headless halt notice and the journaled halt count the call that crossed the line, as the report does", () => {
		const fx = windowFixture();
		fx.window.turnStarted();
		fx.window.toolCall();
		fx.window.toolCall();
		fx.window.haltFor("judge", "3 blocks in a row", true);
		fx.window.openDecision({ tool: "bash", command: "git push", kind: "judge-block" });
		fx.window.toolCall();
		const [halt] = fx.halts;
		ok(halt !== undefined);
		// The journal records the halt once the stop lands, counting what the run's report and notice count (bt-26 N2f).
		strictEqual(fx.events.filter((event) => event.name === "autonomy.cap_reached").length, 0);
		fx.window.turnSettled();
		const report = fx.window.report(true);
		strictEqual(report?.usage.toolCalls, 3);
		deepStrictEqual(
			fx.events.filter((event) => event.name === "autonomy.cap_reached").map((event) => event.payload.toolCalls),
			[3],
		);
		match(headlessHaltNotice(halt, report), /after 3 tool calls,/u);
		match(headlessHaltNotice(halt, null), /after 2 tool calls,/u);
	});

	test("the exit summary closes a yolo session with its window, its halt and the decisions it left", () => {
		const fx = windowFixture({ toolCalls: 3 });
		fx.window.openDecision({ tool: "bash", command: "git push origin main", kind: "operator-only", rule: "git-push" });
		for (let i = 0; i < 3; i += 1) fx.window.toolCall();
		const collector = createExitSummaryCollector({
			bus: createTelemetryHub(),
			telemetry: { subscribe: () => () => {} } as unknown as TelemetryContract,
			dispatch: {},
			session: { current: () => ({ id: "session-1", hasModelTurn: true }) } as unknown as Pick<SessionContract, "current">,
			getTurns: () => 1,
			getToolCounts: () => new Map(),
			getModel: () => null,
			autonomy: () => fx.window.report(),
		});
		const compact = renderExitSummary(collector.snapshot(), "on", 200, false, "compact").join("\n");
		match(compact, /^ {2}autonomy +yolo for \S+ · 3 calls ran unasked · paused at the 3-call cap · 1 open decision$/mu);
		const standard = renderExitSummary(collector.snapshot(), "on", 200, false, "standard").join("\n");
		match(standard, /^ {2}autonomy +yolo .*1 open decision · contained · \S+ cap tokens$/mu);
		const detailed = renderExitSummary(collector.snapshot(), "on", 200, false, "detailed").join("\n");
		match(
			detailed,
			/^ {2}autonomy +.*1 open decision · .* · 1\) bash `git push origin main` \(operator-only, rule git-push\)/mu,
		);
		collector.dispose();
	});

	test("the exit summary folds a durable run.settled cancellation before post-seal events while keeping an unsettled worker running", () => {
		const bus = createTelemetryHub();
		const collector = createExitSummaryCollector({
			bus,
			telemetry: { subscribe: () => () => {} } as unknown as TelemetryContract,
			dispatch: {},
			session: { current: () => ({ id: "session-1", hasModelTurn: true }) } as unknown as Pick<SessionContract, "current">,
			getTurns: () => 1,
			getToolCounts: () => new Map(),
			getModel: () => null,
		});
		const start = (runId: string, agentId: string) =>
			bus.emit("run.started", {
				runId,
				agentId,
				task: `${agentId} task`,
				connectionId: "local",
				wireModelId: "model-a",
				runtimeId: "openai",
				runtimeKind: "http",
				sessionId: "session-1",
				pid: 1234,
				assignmentId: runId,
				attempt: 0,
				requestOrigin: "user",
			});
		start("run-canceled", "coder");
		start("run-running", "scout");
		// Durable cancellation settled in the run journal before post-seal run.failed/run.completed fires.
		bus.publish("run.settled", { outcome: "canceled" } as never, {
			agent: { role: "worker", id: "coder" },
			sessionId: "session-1",
			runId: "run-canceled",
		});

		const snap = collector.snapshot();
		ok(snap !== null);
		deepStrictEqual(
			snap.workers.map((worker) => ({ runId: worker.runId, outcome: worker.outcome })),
			[
				{ runId: "run-canceled", outcome: "canceled" },
				{ runId: "run-running", outcome: "running" },
			],
		);
		const standard = renderExitSummary(snap, "on", 200, false, "standard").join("\n");
		match(standard, /\b1 cancelled\b/u);
		match(standard, /\b1 stopped by quitting\b/u);
		const detailed = renderExitSummary(snap, "on", 200, false, "detailed").join("\n");
		match(detailed, /coder run-canceled cancelled/u);
		match(detailed, /scout run-running stopped by quitting/u);
		collector.dispose();
	});

	async function trustedSettingsFixture(t: TestContext, prefix: string) {
		const home = await isolatePancodeEnvForTest(t, prefix);
		const workspace = join(home.dir, "workspace");
		const projectDir = join(workspace, ".pancode");
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(join(home.dir, "config"), { recursive: true });
		return (userYaml: string, projectYaml: string) => {
			writeFileSync(join(home.dir, "config", "settings.yaml"), userYaml);
			writeFileSync(join(projectDir, "settings.yaml"), projectYaml);
			const snapshot = captureProjectSurface(workspace, "settings");
			if (!snapshot.contentHash) throw new Error("missing project settings hash");
			recordProjectSurfaceTrust(workspace, "settings", snapshot.contentHash);
			return readLayeredSettings(workspace);
		};
	}

	test("a project may tighten an autonomous cap but never loosen or disable it", async (t) => {
		const layer = await trustedSettingsFixture(t, "pancode-autonomy-caps-");
		const layered = layer(
			"version: 2\nsafety:\n  limits:\n    autonomousToolCalls: 100\n    autonomousTokens: 0\n",
			"safety:\n  limits:\n    autonomousToolCalls: 50\n    autonomousMinutes: 0\n    autonomousTokens: 9000000\n",
		);
		const limits = layered.settings.safety.limits;
		strictEqual(limits.autonomousToolCalls, 50, "tightening is kept");
		strictEqual(limits.autonomousMinutes, DEFAULT_SETTINGS.safety.limits.autonomousMinutes, "0 would disable it");
		// The operator turned the token cap off; a project may still set one.
		strictEqual(limits.autonomousTokens, 9_000_000);
		const flagged = layered.issues.filter((issue) => issue.origin === "project").map((issue) => issue.path);
		deepStrictEqual(flagged, ["safety.limits.autonomousMinutes"]);
	});

	test("a project may tighten any safety or fleet limit and switch review on, never loosen or switch them off", async (t) => {
		const layer = await trustedSettingsFixture(t, "pancode-project-limits-");
		const layered = layer(
			[
				"version: 2",
				"safety:",
				"  limits:",
				"    sessionCostUsd: 2",
				"    chatToolCallsPerTurn: 40",
				"  review:",
				"    enabled: true",
				"    cadenceToolCalls: 20",
				"fleet:",
				"  limits:",
				"    toolCallsPerRun: 50",
				"",
			].join("\n"),
			[
				"safety:",
				"  limits:",
				"    sessionCostUsd: 0",
				"    chatToolCallsPerTurn: 100000",
				"    readBytesPerCall: 1024",
				"  review:",
				"    enabled: false",
				"    cadenceToolCalls: 500",
				"fleet:",
				"  limits:",
				"    toolCallsPerRun: 100000",
				"    internalRunTimeoutMs: 1000",
				"",
			].join("\n"),
		);
		const { safety, fleet } = layered.settings;
		strictEqual(safety.limits.sessionCostUsd, 2, "0 would switch the cost ceiling off");
		strictEqual(safety.limits.chatToolCallsPerTurn, 40);
		strictEqual(safety.limits.readBytesPerCall, 1024, "tightening is kept");
		strictEqual(safety.review.enabled, true);
		strictEqual(safety.review.cadenceToolCalls, 20);
		strictEqual(fleet.limits.toolCallsPerRun, 50);
		strictEqual(fleet.limits.internalRunTimeoutMs, 1000, "tightening is kept");
		const flagged = layered.issues.filter((issue) => issue.origin === "project").map((issue) => issue.path);
		deepStrictEqual(flagged.sort(), [
			"fleet.limits.toolCallsPerRun",
			"safety.limits.chatToolCallsPerTurn",
			"safety.limits.sessionCostUsd",
			"safety.review.cadenceToolCalls",
			"safety.review.enabled",
		]);

		// With the operator's ceiling and review off, a project may still switch both on.
		const tightened = layer(
			"version: 2\nsafety:\n  limits:\n    sessionCostUsd: 0\n",
			"safety:\n  limits:\n    sessionCostUsd: 3\n  review:\n    enabled: true\n",
		).settings.safety;
		strictEqual(tightened.limits.sessionCostUsd, 3);
		strictEqual(tightened.review.enabled, true);
	});

	function footerAt(
		status: AutonomyStatus,
		width: number,
		tier: "compact" | "standard" | "deck" = "standard",
		busy = false,
	): string {
		const state = footerState();
		if (busy) {
			state.status = { ...state.status, phase: "thinking", since: state.now - 1_000, phaseSince: state.now - 1_000 };
		}
		state.outputStyle = tier === "deck" ? "standard" : tier;
		state.session.connectionId = "copilot";
		state.session.modelId = "claude-sonnet-4.6";
		state.session.autonomy = "yolo";
		state.session.yoloConfinement = "contained";
		state.session.autonomyWindow = status;
		const rows = tier === "deck" ? renderDeckDrawer(state, width, 40) : renderCompactDashboard(state, width);
		return rows.map(stripTerminalSequences).join("\n");
	}

	test("the deck names YOLO confinement; the footer only escalates ending and paused windows", () => {
		const status: AutonomyStatus = {
			usage: { toolCalls: 412, activeMs: 38 * 60_000, tokens: 1_900_000 },
			caps: { toolCalls: 600, minutes: 120, tokens: 5_000_000 },
			halted: null,
			osSandbox: true,
		};
		const text = footerAt(status, 160);
		doesNotMatch(text, /YOLO|contained/u);
		match(footerAt(status, 200, "deck"), /YOLO\s+.*os sandbox/u);
		for (const line of text.split("\n")) ok(visibleWidth(line) <= 160);
		const narrow = footerAt(status, 100);
		doesNotMatch(narrow, /YOLO/u);
		for (const line of narrow.split("\n")) ok(visibleWidth(line) <= 100);
		const narrowest = footerAt(status, 50);
		doesNotMatch(narrowest, /412\/600/u);
		doesNotMatch(narrowest, /YOLO/u);
		for (const line of narrowest.split("\n")) ok(visibleWidth(line) <= 50);
		// A window about to end is an alert: the dedicated alert row carries it above Row 1 at compact.
		const ending = footerAt({ ...status, usage: { ...status.usage, activeMs: 116 * 60_000 } }, 80, "compact").split("\n");
		strictEqual(ending.length, 2);
		match(ending[0] ?? "", /^\s*! 412\/600 calls · 116\/120 min/u);

		for (const width of [60, 74, 80, 86, 96, 104, 160]) {
			const deck = footerAt({ ...status, osSandbox: false }, width, "deck").split("\n");
			match(deck.join("\n"), /YOLO\s+.*no sandbox/u, `${width} columns`);
			strictEqual(
				deck[2],
				footerAt(status, width, "deck").split("\n")[2],
				"disclosure never competes with telemetry rows",
			);
			const statusRow = footerAt(status, width, "standard");
			if (width === 74 || width === 80) match(statusRow, /claude-sonnet-4\.6/u);
			if (width === 96) match(statusRow, /4\.6/u);
			ok(deck.every((row) => visibleWidth(row) === width));
		}
		const paused = footerAt(
			{ ...status, halted: { kind: "calls", limit: 600, detail: "600-call cap", usage: status.usage } },
			160,
		);
		match(paused, /YOLO paused · Enter continues/u);

		// At 70/73 an active turn's budget is nearly spent, so the window escalates to the alert row, narrow form when narrow.
		const turn = { ...status, turn: { toolCalls: 70, budget: 73 } };
		match(footerAt(turn, 160, "standard", true), /turn 70\/73 · 412\/600 calls · 38\/120 min/u);
		match(footerAt(turn, 50, "standard", true), /turn 70\/73/u);
		ok(!footerAt(turn, 50, "standard", true).includes("412/600"));
		const off = footerAt({ ...turn, caps: { toolCalls: 0, minutes: 0, tokens: 0 } }, 160, "standard", true);
		ok(!off.includes("turn 70/73"));
		// A settled turn's count is history at idle, while a genuine window cap still warns.
		ok(!footerAt(turn, 160).includes("turn 70/73"));
		ok(!footerAt(turn, 50).includes("turn 70/73"));
		match(footerAt({ ...status, usage: { ...status.usage, toolCalls: 520 } }, 160), /520\/600 calls/u);
	});

	test("the autonomous window counts the running turn's tool calls from its start", () => {
		const fx = windowFixture({ toolCalls: 100 });
		fx.window.turnStarted();
		fx.window.toolCall();
		fx.window.toolCall();
		strictEqual(fx.window.turnToolCalls(), 2);
		fx.window.turnSettled();
		fx.window.turnStarted();
		strictEqual(fx.window.turnToolCalls(), 0);
		fx.window.toolCall();
		strictEqual(fx.window.turnToolCalls(), 1);
		strictEqual(fx.window.usage().toolCalls, 3);
	});

	function gatedLoop(halt: { current: AutonomyHalt | null }) {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		const context = dispatchStubContext({ settings });
		const connection = settings.connections[0];
		if (!connection) throw new Error("fixture target missing");
		settings.chat.connection = connection.id;
		settings.chat.model = connection.defaultModel ?? "gpt-4o";
		const entries: SessionEntry[] = [];
		const session = {
			current: () => ({ id: "autonomy-session", cwd: process.cwd(), cwdHash: "autonomy-repo" }),
			pendingCreate: () => null,
			tree: () => ({ leafId: entries.at(-1)?.turnId ?? null }),
			leafId: () => entries.at(-1)?.turnId ?? null,
			append(turn: TurnInput) {
				const id = `turn-${entries.length + 1}`;
				entries.push({
					kind: "message",
					turnId: id,
					parentTurnId: turn.parentId,
					timestamp: new Date().toISOString(),
					role: turn.kind,
					payload: turn.payload,
				} as SessionEntry);
				return { id };
			},
			appendEntry(entry: Parameters<SessionContract["appendEntry"]>[0]) {
				const row = { ...entry, turnId: `entry-${entries.length + 1}`, timestamp: new Date().toISOString() };
				entries.push(row as SessionEntry);
				return row;
			},
		} as unknown as SessionContract;
		const prompts: string[] = [];
		const spoke: number[] = [];
		const loop = createChatLoop({
			getSettings: () => settings,
			providers: context.getContract("providers") as ProvidersContract,
			knownConnections: () => new Set([connection.id]),
			session,
			readSessionEntries: () => entries,
			autonomy: {
				halted: () => halt.current,
				operatorSpoke: () => {
					spoke.push(prompts.length);
					halt.current = null;
				},
				turnStarted: () => {},
				turnSettled: () => {},
			},
			createAgent: ((options: Parameters<NonNullable<CreateChatLoopDeps["createAgent"]>>[0]) => {
				let listener: (event: AgentEvent) => unknown = () => {};
				const state = { ...options?.initialState, messages: [] as AgentMessage[] };
				return {
					requestCorrelationId: () => undefined,
					agent: {
						state,
						subscribe: (next: typeof listener) => {
							listener = next;
							return () => {};
						},
						abort() {},
						async prompt(input: unknown) {
							prompts.push(typeof input === "string" ? input : JSON.stringify(input));
							await listener({ type: "agent_start" });
							await listener({ type: "turn_start" });
							const message = {
								role: "assistant",
								content: [{ type: "text", text: "ok" }],
								stopReason: "stop",
								timestamp: Date.now(),
								usage: {
									input: 1,
									output: 1,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 2,
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
								},
							} as AgentMessage;
							state.messages.push(message);
							await listener({ type: "message_end", message });
							await listener({ type: "agent_end", messages: [message] });
						},
					},
				};
			}) as unknown as NonNullable<CreateChatLoopDeps["createAgent"]>,
		});
		return { loop, prompts, spoke };
	}

	test("a paused window refuses PanCode's own continuations until the operator speaks or resumes", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-autonomy-gate-");
		const halt: { current: AutonomyHalt | null } = {
			current: { kind: "calls", limit: 5, detail: "5-call cap", usage: { toolCalls: 5, activeMs: 0, tokens: 0 } },
		};
		const { loop, prompts, spoke } = gatedLoop(halt);
		try {
			await loop.submit("continue the work", { yoloContinuation: true, origin: "yolo continuation" });
			await loop.submit("continue the work", { requestContinuation: true });
			await loop.whenSettled();
			strictEqual(prompts.length, 0, "no continuation runs while paused");
			ok(halt.current !== null);

			strictEqual(loop.resumeAutonomy(), true);
			// The resume submits on its own; wait for its prompt to land.
			for (let i = 0; i < 200 && prompts.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
			await loop.whenSettled();
			strictEqual(prompts.length, 1);
			deepStrictEqual(spoke, [0]);
			strictEqual(halt.current, null);
			strictEqual(loop.resumeAutonomy(), false, "nothing to resume once open");

			// An operator message reopens a paused window by itself.
			halt.current = { kind: "judge", detail: "3 blocks in a row", usage: { toolCalls: 0, activeMs: 0, tokens: 0 } };
			await loop.submit("please carry on");
			await loop.whenSettled();
			strictEqual(prompts.length, 2);
			strictEqual(halt.current, null);
		} finally {
			loop.dispose?.();
		}
	});

	test("the judge host reports its escalation, which a paused yolo window latches as a judge halt", async () => {
		const session = {
			current: () => ({ id: "session-1" }),
			readEntries: () => [],
			tree: () => ({ leafId: null }),
			leafId: () => null,
			appendEntry: (input: unknown) => input,
		} as unknown as SessionContract;
		const escalations: SafetyJudgeNote[] = [];
		const fx = windowFixture();
		const rules = ["remote-code", "publish", "unclear", "destroy-data"];
		const seat = createSafetyJudgeHost({
			settings: () =>
				({ ...DEFAULT_SETTINGS, chat: { ...DEFAULT_SETTINGS.chat, connection: "local", model: "m" } }) as PancodeSettings,
			// The pause counts blocks under distinct rules only (FX-36).
			complete: async () => ({
				text: JSON.stringify({ verdict: "block", rule: rules.shift(), reason: "Not asked for." }),
			}),
			session: () => session,
			safety: undefined,
			onEscalation: (note) => {
				escalations.push(note);
				fx.window.haltFor("judge", `${note.consecutiveBlocks} blocks in a row`);
			},
		});
		const decision = {
			kind: "ask",
			classification: { actionClass: "execute", reasons: [] },
			confirmationRuleId: "bash-unrecognized",
			rejection: { short: "asks", detail: "asks", hints: [] },
		} as const;
		for (let i = 0; i < 4; i += 1) {
			await seat.review({
				tool: ToolNames.Bash,
				args: { command: `./scripts/sync-assets --all ${i}` },
				decision,
				approvalAuthority: "operator",
				turnId: `u${i}`,
			});
		}
		strictEqual(escalations.length, 1);
		strictEqual(fx.window.halted()?.kind, "judge");
		strictEqual(fx.halts.length, 1);
	});
});

describe("autonomy cap tool boundary", () => {
	// F-C16: the yolo cap halt aborted an extension's record write in flight. A
	// stop deferred to the tool boundary lets the started call finish and ends
	// the turn before its next model request.

	const connection = { id: "cap-boundary-fixture", runtime: "litellm", url: "http://fixture.invalid:4000" };
	const model = litellm.synthesizeModel(connection, "cap-boundary-model", null) as Model<"openai-completions">;
	const CAP_REASON = "[PanCode] yolo paused: the 5M-token cap was reached.";

	let env: IsolatedPancodeEnv;
	let previousCwd: string;
	beforeEach(async () => {
		env = await isolatePancodeEnv("cap-boundary-");
		previousCwd = process.cwd();
		const project = join(env.dir, "project");
		mkdirSync(project);
		process.chdir(project);
	});
	afterEach(() => {
		process.chdir(previousCwd);
		env.restore();
	});

	/**
	 * The first `toolRounds` requests each ask for one tool call; any later request answers with `reply`, or with the
	 * next of a list of replies. Each request's tool count and tool_choice are kept.
	 */
	function transport(toolRounds = 1, reply: string | ReadonlyArray<string> = "PONG") {
		let calls = 0;
		const requests: Array<{ tools: number; toolChoice: unknown; messages: unknown[] }> = [];
		const fetch: typeof globalThis.fetch = async (_input, init) => {
			calls += 1;
			const sent = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
				tools?: unknown[];
				tool_choice?: unknown;
				messages?: unknown[];
			};
			requests.push({ tools: sent.tools?.length ?? 0, toolChoice: sent.tool_choice, messages: sent.messages ?? [] });
			const text = typeof reply === "string" ? reply : (reply[Math.min(calls - toolRounds - 1, reply.length - 1)] ?? "");
			const encoder = new TextEncoder();
			const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
				encoder.encode(
					`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: model.id, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
				);
			const first = calls <= toolRounds;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						chunk(
							first
								? {
										role: "assistant",
										tool_calls: [
											{ index: 0, id: `record-${calls}`, type: "function", function: { name: "read", arguments: "{}" } },
										],
									}
								: { role: "assistant", content: text },
						),
					);
					controller.enqueue(chunk({}, first ? "tool_calls" : "stop"));
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
					controller.close();
				},
			});
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		};
		return { fetch, calls: () => calls, requests };
	}

	/** A real engine and session journal over the fixture wire, with `run` standing in for the read tool. */
	function fixture(
		toolRounds: number,
		run: (loop: ChatLoop, signal: AbortSignal | undefined, options: ToolInvokeOptions | undefined) => Promise<void>,
		reply?: string | ReadonlyArray<string>,
		/** Keep the turn runtime's own stream (tool rounds and tool_choice) and swap only its fetch. */
		throughToolRounds = false,
		/** Compose the loop as `pancode run` does. */
		headless = false,
		/** Optional autonomy hook wired into the chat loop. */
		autonomy?: CreateChatLoopDeps["autonomy"],
	) {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		settings.chat.connection = connection.id;
		settings.chat.model = model.id;
		settings.chat.thinkingLevel = "off";
		settings.connections = [{ ...connection, defaultModel: model.id }];
		const runtime: RuntimeDescriptor = {
			...litellm,
			auth: "none",
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true, contextWindow: 131072, maxTokens: 4096 },
			synthesizeModel: () => ({ ...model, input: ["text"], contextWindow: 131072, maxTokens: 4096 }),
		};
		const context = dispatchStubContext({ settings, runtime });
		const session = createSessionBundle(context).contract;
		const safety = context.getContract("safety");
		ok(safety);
		const registry = createRegistry({ safety, autonomy: () => "yolo" });
		const wire = transport(toolRounds, reply);
		const journals = createSessionJournals(pancodeStateDir(), () => {
			throw new Error("fixture journal unavailable");
		});
		const loop: ChatLoop = createChatLoop({
			...(headless ? { headless: true } : {}),
			...(autonomy !== undefined ? { autonomy } : {}),
			telemetry: { acquireTelemetrySession: journals.acquire } as unknown as TelemetryContract,
			getSettings: () => settings,
			providers: context.getContract("providers") as ProvidersContract,
			knownConnections: () => new Set([connection.id]),
			session,
			readSessionEntries: () => session.readEntries(),
			toolRegistry: registry,
			bus: context.bus,
			createAgent: (options) =>
				createEngineAgent(
					throughToolRounds && options?.transcriptStreamFn !== undefined
						? {
								...options,
								transcriptStreamFn: (
									(stream) => (requestModel, requestContext, requestOptions) =>
										stream(requestModel, requestContext, {
											...requestOptions,
											apiKey: "fixture",
											fetch: (...args) => wire.fetch(...args),
										})
								)(options.transcriptStreamFn),
							}
						: {
								...options,
								streamFn: (requestModel, requestContext, requestOptions) =>
									openAICompletionsApiProvider.streamSimple(requestModel as Model<"openai-completions">, requestContext, {
										...requestOptions,
										apiKey: "fixture",
										fetch: (...args) => wire.fetch(...args),
									}),
							},
				),
		});
		registry.register({
			name: ToolNames.Read,
			description: "Stands in for an extension record write or a bash command a stop lands during",
			parameters: Type.Object({}),
			baseActionClass: "read",
			async run(_args, options) {
				await run(loop, options?.signal, options);
				return { kind: "ok", output: "recorded" };
			},
		});
		/** The session's journal once flushed, and the turns it settled. */
		const journal = async () => {
			await journals.flush();
			const sessionId = session.current()?.id;
			ok(sessionId);
			const read = await readCallJournal(telemetrySessionDirectory(pancodeStateDir(), sessionId));
			const settled = <K extends "turn.settled" | "call.settled">(k: K) =>
				read.records.flatMap(({ record }) =>
					record.k === k ? [record.data as Extract<typeof record, { k: K }>["data"]] : [],
				);
			return { sessionId, turns: settled("turn.settled"), calls: settled("call.settled") };
		};
		const close = async () => {
			loop.dispose();
			await loop.whenSettled();
			await session.close();
		};
		return { loop, wire, journal, close, settings, bus: context.bus };
	}

	it("a cap halt during a tool call lets the call finish and sends no further model request", {
		timeout: 10_000,
	}, async () => {
		const tool = { started: false, completed: false, sawAbort: false };
		const f = fixture(1, async (loop, signal) => {
			tool.started = true;
			// The window latches inside the call that crossed the line, as the orchestrator's onHalt does.
			loop.cancel({ reason: CAP_REASON, source: "autonomy", auditReason: "autonomous-cap", atToolBoundary: true });
			await new Promise((resolve) => setTimeout(resolve, 20));
			tool.sawAbort = signal?.aborted === true;
			tool.completed = true;
		});
		const events: ChatLoopEvent[] = [];
		f.loop.onEvent((event) => {
			events.push(event);
		});
		try {
			await f.loop.submit("Record the section.");
			await f.loop.whenSettled();
			ok(tool.started);
			ok(tool.completed);
			strictEqual(tool.sawAbort, false);
			const ended = events.find(
				(event) => event.type === "tool_execution_end" && (event as { toolCallId?: string }).toolCallId === "record-1",
			) as { isError?: boolean } | undefined;
			strictEqual(ended?.isError, false);
			strictEqual(f.wire.calls(), 1);
			ok(
				events.some((event) => event.type === "notice" && (event as { text?: string }).text === CAP_REASON),
				"the turn closes with the cap's notice",
			);
			// The cap is the harness's own stop, named on the turn's settlement (bt-26 N2d). It landed at the tool
			// boundary after the call ended, so no stage of that call reads as cut (bt-26 N2f), and why-stopped says
			// so from that call's toolUse though the turn itself settles aborted (bt-26 N2g).
			const { sessionId, turns } = await f.journal();
			deepStrictEqual(
				turns.map((turn) => [turn.stopReason, turn.terminal.cause, turn.terminal.stage]),
				[["aborted", "autonomy_stop", null]],
			);
			const source = loadSessionTelemetrySource(pancodeStateDir(), sessionId);
			ok(source);
			const findings = whyStopped(source).findings;
			ok(findings.includes("The last turn stopped (aborted) on autonomy_stop at the tool boundary."), findings.join("\n"));
		} finally {
			await f.close();
		}
	});

	it("a headless yolo run whose turn budget rolls at the tool boundary exits 0 on the continuation's answer (XR-6)", {
		timeout: 10_000,
	}, async () => {
		// The roll's deferred turn-budget stop closes the turn as interrupted; that closing record must not end the run.
		const f = fixture(1, async () => {
			f.bus.emit("safety.tool_budget_exceeded", {
				tool: "read",
				callsThisTurn: 9,
				softBudget: 8,
				hardCeiling: 23,
				interrupted: false,
				at: Date.now(),
				rolled: true,
			});
		});
		f.settings.safety.autonomy = "yolo";
		const events: ChatLoopEvent[] = [];
		f.loop.onEvent((event) => {
			events.push(event);
		});
		try {
			const code = await runHeadlessMainAgent(f.loop, {
				prompt: "Read the files.",
				mode: "text",
				shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
			});
			strictEqual(code, 0);
			strictEqual(f.wire.calls(), 2);
			const closing = events.find(
				(event) =>
					event.type === "notice" &&
					(event as { key?: string; surface?: string }).key === "turn.interrupted" &&
					(event as { surface?: string }).surface === "transcript",
			) as { text?: string; redirect?: true } | undefined;
			ok(closing?.text?.includes("Turn budget rolled"), JSON.stringify(closing));
			strictEqual(closing?.redirect, true);
			const rolledEnd = events.find((event) => event.type === "agent_end") as { pancodeAbortReason?: string } | undefined;
			strictEqual(rolledEnd?.pancodeAbortReason, BUDGET_ROLL_REASON);
			// The roll's stop is the guard's, landed between calls: no stage of the rolled turn's last call was cut (C-10).
			const { turns } = await f.journal();
			deepStrictEqual(
				turns.map((turn) => [turn.stopReason, turn.terminal.cause, turn.terminal.stage]),
				[
					["aborted", "loop_guard", null],
					["stop", null, "streaming"],
				],
			);
		} finally {
			await f.close();
		}
	});

	it("a turn-budget roll publishes its stop as tool_budget, not a loop-guard stop, and still continues in a fresh turn (item 314)", {
		timeout: 10_000,
	}, async () => {
		const f = fixture(1, async () => {
			f.bus.emit("safety.tool_budget_exceeded", {
				tool: "read",
				callsThisTurn: 9,
				softBudget: 8,
				hardCeiling: 23,
				interrupted: false,
				at: Date.now(),
				rolled: true,
			});
		});
		f.settings.safety.autonomy = "yolo";
		const sources: string[] = [];
		const unsubscribe = f.bus.subscribe("turn.aborted", (payload) => {
			sources.push(payload.source);
		});
		try {
			const code = await runHeadlessMainAgent(f.loop, {
				prompt: "Read the files.",
				mode: "text",
				shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
			});
			strictEqual(code, 0);
			// ACP marks a prompt guard-stopped only on a loop_guard abort, so the roll must publish its own source.
			deepStrictEqual(sources, ["tool_budget"]);
			strictEqual(f.wire.calls(), 2);
		} finally {
			unsubscribe();
			await f.close();
		}
	});

	function autonomyAdapter(window: AutonomyWindow): NonNullable<CreateChatLoopDeps["autonomy"]> {
		return {
			halted: () => window.halted(),
			operatorSpoke: () => {
				window.reopen();
			},
			turnStarted: () => window.turnStarted(),
			turnSettled: () => window.turnSettled(),
		};
	}

	for (const order of ["roll-then-cap", "cap-then-roll"] as const) {
		it(`budgetRoll vs autonomousToolCalls (${order}): the cap stop wins and emits no redirect notice`, {
			timeout: 15_000,
		}, async () => {
			let loopRef: ChatLoop | null = null;
			const autonomy = createAutonomyWindow({
				caps: () => ({ toolCalls: 1, minutes: 0, tokens: 0 }),
				onHalt: (halt) => {
					const prefix = autonomyHaltReason(halt);
					loopRef?.cancel({
						reason: `[PanCode] ${autonomyHaltNotice(halt, "headless")}`,
						source: "autonomy",
						auditReason: `${prefix}: ${halt.detail}`,
						...(prefix === "judge-streak" ? {} : { atToolBoundary: true, abortReason: prefix }),
					});
				},
			});
			const f = fixture(
				1,
				async () => {
					const emitRoll = () =>
						f.bus.emit("safety.tool_budget_exceeded", {
							tool: "read",
							callsThisTurn: 9,
							softBudget: 8,
							hardCeiling: 23,
							interrupted: false,
							at: Date.now(),
							rolled: true,
						});
					const emitCap = () => autonomy.toolCall();
					if (order === "roll-then-cap") {
						emitRoll();
						emitCap();
					} else {
						emitCap();
						emitRoll();
					}
				},
				undefined,
				false,
				false,
				autonomyAdapter(autonomy),
			);
			loopRef = f.loop;
			f.settings.safety.autonomy = "yolo";
			const events: ChatLoopEvent[] = [];
			f.loop.onEvent((event) => {
				events.push(event);
			});
			try {
				await f.loop.submit("Read the files.");
				await f.loop.whenSettled();
				strictEqual(f.wire.calls(), 1, `${order}: cap must prevent budget-roll continuation`);
				const end = events.find((event) => event.type === "agent_end") as { pancodeAbortReason?: string } | undefined;
				strictEqual(end?.pancodeAbortReason, AUTONOMOUS_CAP_REASON, order);
				const closing = events.find(
					(event) =>
						event.type === "notice" &&
						(event as { key?: string; surface?: string }).key === "turn.interrupted" &&
						(event as { surface?: string }).surface === "transcript",
				) as { text?: string; redirect?: true } | undefined;
				ok(closing?.text?.includes("1-call cap"), `${order}: ${JSON.stringify(closing)}`);
				strictEqual(closing?.redirect, undefined, `${order}: cap stop must not emit redirect notice`);
				strictEqual(
					events.some((event) => event.type === "notice" && (event as { redirect?: boolean }).redirect === true),
					false,
					`${order}: no redirect notice may be emitted`,
				);
				strictEqual(
					events.some(
						(event) => event.type === "notice" && (event as { text?: string }).text?.includes("Turn budget rolled"),
					),
					false,
					`${order}: cap stop must suppress budget-roll notice`,
				);
				const { turns } = await f.journal();
				deepStrictEqual(
					turns.map((turn) => [turn.stopReason, turn.terminal.cause, turn.terminal.stage]),
					[["aborted", "autonomy_stop", null]],
					order,
				);
			} finally {
				await f.close();
			}
		});
	}

	const tokenCapErrorScenarios: ReadonlyArray<{
		name: "rate-limit" | "auth-refresh" | "compact-on-overflow" | "terminal-400";
		errorMessage: string;
		oauth?: boolean;
	}> = [
		{ name: "rate-limit", errorMessage: "429 Too Many Requests: rate limit exceeded" },
		{
			name: "auth-refresh",
			errorMessage: "Your authentication token has expired. Please try refreshing it.",
			oauth: true,
		},
		{ name: "compact-on-overflow", errorMessage: "maximum context length exceeded" },
		{ name: "terminal-400", errorMessage: "400 Bad Request: invalid parameter" },
	];

	for (const scenario of tokenCapErrorScenarios) {
		it(`provider error crossing autonomousTokens (${scenario.name}): blocks automatic retry while terminal 400 keeps its own failure`, {
			timeout: 15_000,
		}, async () => {
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.chat.prewarm = false;
			settings.chat.connection = connection.id;
			settings.chat.model = model.id;
			settings.chat.thinkingLevel = "off";
			settings.chat.retry = { ...settings.chat.retry, enabled: true, maxRetries: 1, baseDelayMs: 1, maxDelayMs: 5 };
			settings.safety.autonomy = "yolo";
			settings.safety.limits.autonomousTokens = 500;
			settings.connections = [{ ...connection, defaultModel: model.id }];
			const runtime: RuntimeDescriptor = {
				...litellm,
				auth: scenario.oauth ? "oauth" : "none",
				defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true, contextWindow: 131072, maxTokens: 4096 },
				synthesizeModel: () => ({ ...model, input: ["text"], contextWindow: 131072, maxTokens: 4096 }),
			};
			const context = dispatchStubContext({ settings, runtime });
			const baseProviders = context.getContract("providers") as ProvidersContract;
			let authRefreshes = 0;
			const providers: ProvidersContract = scenario.oauth
				? {
						...baseProviders,
						auth: {
							...baseProviders.auth,
							resolveForConnection: async (_conn, _rt, options?: { rejectedApiKey?: string }) => {
								if (options?.rejectedApiKey !== undefined) {
									authRefreshes += 1;
									return {
										providerId: runtime.id,
										available: true,
										credentialType: "oauth",
										source: "stored-oauth",
										apiKey: "fresh",
										detail: null,
									};
								}
								return {
									providerId: runtime.id,
									available: true,
									credentialType: "oauth",
									source: "stored-oauth",
									apiKey: "stale",
									detail: null,
								};
							},
						},
					}
				: baseProviders;
			const session = createSessionBundle(context).contract;
			const safety = context.getContract("safety");
			ok(safety);
			const registry = createRegistry({ safety, autonomy: () => "yolo" });
			const journals = createSessionJournals(pancodeStateDir(), () => {
				throw new Error("fixture journal unavailable");
			});

			let loopRef: ChatLoop | null = null;
			const autonomy = createAutonomyWindow({
				caps: () => ({ toolCalls: 0, minutes: 0, tokens: 500 }),
				onHalt: (halt) => {
					const prefix = autonomyHaltReason(halt);
					loopRef?.cancel({
						reason: `[PanCode] ${autonomyHaltNotice(halt, "headless")}`,
						source: "autonomy",
						auditReason: `${prefix}: ${halt.detail}`,
						...(prefix === "judge-streak" ? {} : { atToolBoundary: true, abortReason: prefix }),
					});
				},
			});
			const unsubscribeCallSettled = telemetryHub().subscribe("call.settled", (payload, ctx) => {
				if (ctx?.agent.role === "main") autonomy.tokens(payload.usage);
			});

			let modelCalls = 0;
			let compactions = 0;
			const loop: ChatLoop = createChatLoop({
				autonomy: autonomyAdapter(autonomy),
				telemetry: { acquireTelemetrySession: journals.acquire } as unknown as TelemetryContract,
				getSettings: () => settings,
				providers,
				knownConnections: () => new Set([connection.id]),
				session,
				readSessionEntries: () => session.readEntries(),
				toolRegistry: registry,
				bus: context.bus,
				autoCompact: async () => {
					compactions += 1;
					return null;
				},
				createAgent: (options) =>
					createEngineAgent({
						...options,
						streamFn: (requestModel) => {
							modelCalls += 1;
							const stream = createAssistantMessageEventStream();
							queueMicrotask(() => {
								if (modelCalls === 1) {
									stream.push({
										type: "error",
										reason: "error",
										error: {
											role: "assistant",
											content: [],
											api: requestModel.api,
											provider: requestModel.provider,
											model: requestModel.id,
											usage: {
												input: 600,
												output: 0,
												cacheRead: 0,
												cacheWrite: 0,
												totalTokens: 600,
												cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
											},
											stopReason: "error",
											errorMessage: scenario.errorMessage,
											timestamp: Date.now(),
										},
									});
								} else {
									stream.push({
										type: "done",
										reason: "stop",
										message: {
											role: "assistant",
											content: [{ type: "text", text: "unexpected retry answer" }],
											api: requestModel.api,
											provider: requestModel.provider,
											model: requestModel.id,
											usage: {
												input: 10,
												output: 5,
												cacheRead: 0,
												cacheWrite: 0,
												totalTokens: 15,
												cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
											},
											stopReason: "stop",
											timestamp: Date.now(),
										},
									});
								}
								stream.end();
							});
							return stream;
						},
					}),
			});
			loopRef = loop;
			const events: ChatLoopEvent[] = [];
			loop.onEvent((event) => {
				events.push(event);
			});

			try {
				await loop.submit(`Trigger ${scenario.name}`);
				await loop.whenSettled();
				strictEqual(autonomy.halted()?.kind, "tokens", scenario.name);
				strictEqual(modelCalls, 1, `${scenario.name}: must send no automatic retry after autonomousTokens cap`);
				strictEqual(authRefreshes, 0, `${scenario.name}: must not refresh OAuth after cap`);
				strictEqual(compactions, 0, `${scenario.name}: must not compact-on-overflow after cap`);
				const retryPhases = events
					.filter((event) => event.type === "retry_status")
					.map((event) => (event as { status: { phase: string } }).status.phase);
				deepStrictEqual(retryPhases, [], `${scenario.name}: must emit no retry_status phases`);

				const interruptedNotice = events.find(
					(event) =>
						event.type === "notice" &&
						(event as { key?: string; surface?: string }).key === "turn.interrupted" &&
						(event as { surface?: string }).surface === "transcript",
				) as { text?: string } | undefined;
				await journals.flush();
				const sessionId = session.current()?.id;
				ok(sessionId);
				const read = await readCallJournal(telemetrySessionDirectory(pancodeStateDir(), sessionId));
				const turns = read.records.flatMap(({ record }) =>
					record.k === "turn.settled" ? [record.data as Extract<typeof record, { k: "turn.settled" }>["data"]] : [],
				);

				if (scenario.name === "terminal-400") {
					strictEqual(interruptedNotice, undefined, "terminal-400 must not be replaced by a cap interrupt notice");
					const terminalEnd = [...events]
						.reverse()
						.find((event) => event.type === "message_end" && (event.message as { role?: string }).role === "assistant") as
						| { message?: { stopReason?: string; errorMessage?: string } }
						| undefined;
					strictEqual(terminalEnd?.message?.stopReason, "error");
					ok(terminalEnd?.message?.errorMessage?.includes("400 Bad Request: invalid parameter"));
					deepStrictEqual(
						turns.map((turn) => [turn.stopReason, turn.terminal.cause]),
						[["error", null]],
						"terminal-400 keeps its own error turn settlement",
					);
				} else {
					ok(
						interruptedNotice?.text?.includes("500-token cap"),
						`${scenario.name}: expected cap pause notice, got ${JSON.stringify(interruptedNotice)}`,
					);
				}
			} finally {
				unsubscribeCallSettled();
				loop.dispose();
				await loop.whenSettled();
				await session.close();
			}
		});
	}

	it("a scheduled job's clock ending a turn mid-tool names job_clock as the stop, not an internal abort (SC-2)", {
		timeout: 10_000,
	}, async () => {
		const f = fixture(1, async (loop, signal) => {
			loop.cancel({ reason: "Scheduled job occurrence ended.", source: "job_clock", auditReason: "job occurrence ended" });
			await new Promise((resolve) => setTimeout(resolve, 20));
			ok(signal?.aborted === true);
		});
		try {
			await f.loop.submit("Record the section.");
			await f.loop.whenSettled();
			const { turns, calls } = await f.journal();
			deepStrictEqual(
				turns.map((turn) => turn.terminal.cause),
				["job_clock"],
			);
			ok(
				calls.every((call) => call.stop?.failure !== "internal"),
				JSON.stringify(calls.map((call) => call.stop)),
			);
		} finally {
			await f.close();
		}
	});

	it("an immediate loop-guard stop mid-tool settles the turn on loop_guard between calls, with no route failure (C-10)", {
		timeout: 10_000,
	}, async () => {
		// Unlike the budget roll, a loop_blocked or tool_budget interrupt cancels mid-tool, so the next call is admitted and refused.
		const f = fixture(1, async (loop, signal) => {
			loop.cancel({ reason: "Loop guard stopped a repeated call.", source: "loop_guard", auditReason: "loop blocked" });
			await new Promise((resolve) => setTimeout(resolve, 20));
			ok(signal?.aborted === true);
		});
		try {
			await f.loop.submit("Record the section.");
			await f.loop.whenSettled();
			const { turns, calls } = await f.journal();
			deepStrictEqual(
				turns.map((turn) => [turn.stopReason, turn.terminal.cause, turn.terminal.stage]),
				[["aborted", "loop_guard", null]],
			);
			ok(
				calls.every((call) => call.stop?.reason !== "aborted" || call.stop.failure === "loop_guard"),
				JSON.stringify(calls.map((call) => call.stop)),
			);
		} finally {
			await f.close();
		}
	});

	it("a headless --timeout during a tool after a steer settles the turn on shutdown with every call it opened", {
		timeout: 10_000,
	}, async () => {
		// The steer files its own user entry and moves the active turn id; the follow-up call the shutdown leaves unsent
		// was leased under it, and the run's turn still settles with that call and its cause (bt-26 N2h).
		let shuttingDown = false;
		let rounds = 0;
		const f = fixture(2, async (loop) => {
			rounds += 1;
			if (rounds === 1) ok(loop.steer("Also check the docs."));
			else {
				// A `run --timeout` deadline reaches the loop as the composition root's drain disposing it.
				shuttingDown = true;
				loop.dispose();
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		try {
			const code = await runHeadlessMainAgent(f.loop, {
				prompt: "Record the section.",
				mode: "text",
				shutdown: { onDrain() {}, getExitCode: () => (shuttingDown ? 124 : 0), isShuttingDown: () => shuttingDown },
			});
			strictEqual(code, 124);
			strictEqual(f.wire.calls(), 2);
			const { turns, calls } = await f.journal();
			strictEqual(calls.length, 3);
			deepStrictEqual(
				[calls.at(-1)?.disposition, calls.at(-1)?.stop],
				["never_sent", { reason: "aborted", failure: "shutdown" }],
			);
			deepStrictEqual(
				turns.map((turn) => [turn.stopReason, turn.terminal.cause, turn.terminal.callIds]),
				[["aborted", "shutdown", calls.map((call) => call.callId)]],
			);
		} finally {
			await f.close();
		}
	});

	it("a steer queued during a running tool waits for it to finish and is delivered at the next model step", {
		timeout: 10_000,
	}, async () => {
		const tool = { sawAbort: false };
		const f = fixture(
			1,
			async (loop, signal) => {
				ok(loop.steer("Stop waiting; read the log instead."));
				await new Promise((resolve) => setTimeout(resolve, 60));
				tool.sawAbort = signal?.aborted === true;
			},
			"PONG",
		);
		try {
			await f.loop.submit("Record the section.");
			await f.loop.whenSettled();
			strictEqual(tool.sawAbort, false, "a queued steer must not abort the running tool");
			strictEqual(f.wire.calls(), 2, "the run continues to the next model step");
			const texts = (f.wire.requests[1]?.messages ?? []).map((message) => {
				const { role, content } = message as { role: string; content: unknown };
				return { role, text: typeof content === "string" ? content : JSON.stringify(content) };
			});
			const toolIndex = texts.findIndex((message) => message.role === "tool");
			ok(toolIndex >= 0 && texts[toolIndex]?.text.includes("recorded"), JSON.stringify(texts));
			ok(
				texts.slice(toolIndex + 1).some((m) => m.role === "user" && m.text.includes("Stop waiting; read the log instead.")),
				JSON.stringify(texts),
			);
		} finally {
			await f.close();
		}
	});

	it("run --output-schema's repair turn goes out text-only with its tool list kept; an answer turn with tools does not", {
		timeout: 10_000,
	}, async () => {
		// SPEC L5: the second request carries no callable tool (tool_choice none) and the same tools for the cache prefix (D8).
		const f = fixture(0, async () => {}, ["not json", '{"fixed":true}', "plain answer"], true);
		try {
			const code = await runHeadlessMainAgent(f.loop, {
				prompt: "Is it fixed?",
				mode: "text",
				outputSchema: { type: "object", properties: { fixed: { type: "boolean" } }, required: ["fixed"] },
				shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
			});
			strictEqual(code, 0);
			strictEqual(f.wire.calls(), 2);
			const [first, repair] = f.wire.requests;
			ok(first && repair);
			ok(first.toolChoice !== "none", JSON.stringify(first));
			strictEqual(repair.toolChoice, "none", JSON.stringify(f.wire.requests));
			strictEqual(repair.tools, first.tools);
			ok(repair.tools > 0);
			// An ordinary answer-mode turn that keeps its tools is not locked.
			await f.loop.submit("Answer plainly.", { constraints: { mode: "answer" } });
			await f.loop.whenSettled();
			strictEqual(f.wire.calls(), 3);
			ok(f.wire.requests[2]?.toolChoice !== "none", JSON.stringify(f.wire.requests[2]));
		} finally {
			await f.close();
		}
	});

	it("a headless run the observation pool stopped keeps the sealed fact through run --output-schema's repair turn (CLI-P42)", {
		timeout: 10_000,
	}, async () => {
		// The run's one tool call spends the pool and is then refused by it, so what it would have read went unseen.
		const f = fixture(
			1,
			async (_loop, _signal, options) => {
				const read = reserveObservation(4 * 1024 * 1024, options);
				finalizeObservation({
					tool: "read",
					unit: "lines",
					output: "x".repeat(read.callCapBytes),
					shownCount: 1,
					totalCount: 1,
					truncated: false,
					reservation: read,
				});
				const refused = reserveObservation(1024, options);
				ok(refused.exhausted);
				observationBudgetExhausted({ tool: "read", unit: "lines", reservation: refused, subject: "notes.txt", hint: "" });
			},
			["not json", '{"fixed":true}'],
			false,
			true,
		);
		try {
			const code = await runHeadlessMainAgent(f.loop, {
				prompt: "Is it fixed?",
				mode: "text",
				outputSchema: { type: "object", properties: { fixed: { type: "boolean" } }, required: ["fixed"] },
				shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
			});
			strictEqual(code, 0);
			// The tool round, the answer that failed the schema, and the repair turn.
			strictEqual(f.wire.calls(), 3);
			const facts = f.loop.lastTurnCompletion?.()?.facts ?? [];
			deepStrictEqual(facts, ["observation_budget"]);
			ok(sealedFactsNotVerified(facts).startsWith("\nNot verified:\n- Observation budget: the per-turn observation pool"));
		} finally {
			await f.close();
		}
	});

	it("a turn that keeps writing its tool call as text settles failed with the reason, and why-stopped names it", {
		timeout: 10_000,
	}, async () => {
		// bt-session-res J1: past the re-prompt cap the run fails on tool-call markup; why-stopped read "ended normally".
		const f = fixture(
			0,
			async () => {},
			'Reading part 5 next. <tool_call id="x" name="read">{"path": "notes.txt"}</tool_call>',
		);
		try {
			await f.loop.submit("Read the notes.");
			await f.loop.whenSettled();
			strictEqual(f.wire.calls(), 4);
			const { sessionId, turns } = await f.journal();
			deepStrictEqual(
				turns.map((turn) => [turn.stopReason, turn.terminal.cause, turn.terminal.noAnswer]),
				[["stop", null, "tool_call_announced"]],
			);
			const source = loadSessionTelemetrySource(pancodeStateDir(), sessionId);
			ok(source);
			const why = whyStopped(source);
			strictEqual(why.lastTurn?.noAnswer, "tool_call_announced");
			ok(!why.findings.some((line) => line.includes("ended normally")), why.findings.join("\n"));
			ok(
				why.findings.includes(
					"The last turn failed without an answer (stop, tool_call_announced): the model said what it would do next and wrote the call as plain text (tool-call markup), so nothing ran.",
				),
				why.findings.join("\n"),
			);
		} finally {
			await f.close();
		}
	});
});

describe("loop guard scenarios", () => {
	// Each row replays one turn's tool calls through the loop guard and names the
	// fix it pins: #445 bash repeat credit, F-C13 result credit for a stateful
	// tool, WTF-P 0.8.3 A1 mutation reset and A2 batch siblings, the restated prior
	// failure, the per-tool budget breakdown, and WTF-P 0.8.3 B4 template budgets.

	interface Row {
		name: string;
		guard: Omit<CreateLoopGuardRegistrationOptions, "safety">;
		calls: GuardCall[];
		admitted: boolean[];
		/** Block reasons by index, or every one, that must (or with `false`, must not) match. */
		reasons?: ReadonlyArray<[at: number | "every", pattern: RegExp, matches?: false]>;
	}

	function check(row: Row): void {
		const run = runGuardScenario(row.guard, row.calls);
		deepStrictEqual(run.admitted, row.admitted, row.name);
		for (const [at, pattern, matches = true] of row.reasons ?? []) {
			for (const reason of at === "every" ? run.reasons : [run.reasons[at] ?? ""])
				strictEqual(pattern.test(reason), matches, `${row.name}: reason ${at} ${pattern}: ${reason}`);
		}
	}

	const times = (count: number, make: (index: number) => GuardCall): GuardCall[] =>
		Array.from({ length: count }, (_, index) => make(index));
	const each = (count: number, value: boolean): boolean[] => Array.from({ length: count }, () => value);
	/** Each group is one model response, so a group's calls share a batch. */
	const rounds = (...groups: GuardCall[][]): GuardCall[] =>
		groups.flatMap((group, index) => group.map((call) => ({ ...call, batch: `r${index}` })));

	const poll = (result: GuardResult): GuardCall => ({
		tool: "bash",
		args: { command: "sleep 300; gh pr checks 42", timeout_ms: 600_000 },
		result,
	});
	const stateful = (output: string): GuardCall => ({ tool: "extension_wtfp__next_step", args: {}, result: { output } });
	/** An unchanged peer board or run status, read `waitMs` after the previous read. */
	const shared = (tool: "ledger" | "monitor" | "bash", waitMs: number): GuardCall => ({
		tool,
		args: tool === "ledger" ? { action: "read" } : tool === "monitor" ? { run_id: "run-1" } : { command: "ls .board" },
		waitMs,
		result: { output: "board as of sequence 4 (open; delivered snapshot)" },
	});
	const pollGuard = { turnBlockBudget: 2, turnSynthesisLockout: true };

	test("loop guard repeat credit: a slow or changing repeat runs on, a fast identical one blocks (#445, F-C13)", () => {
		const rows: Row[] = [
			{
				name: "still blocks a fast identical command with an identical result on its third call",
				guard: pollGuard,
				calls: times(3, () => poll({ elapsedMs: 100, output: "pending" })),
				admitted: [true, true, false],
			},
			{
				name: "locks a worker's tools on the third block of one identical call, whatever run budget is left",
				guard: { ...pollGuard, turnBlockBudget: 15 },
				calls: times(5, () => poll({ elapsedMs: 100, output: "calc.py | 2 +" })),
				admitted: [true, true, false, false, false],
				reasons: [
					[1, /disabled/u, false],
					[2, /disabled/u],
				],
			},
			{
				name: "lets a slow identical command keep polling on an unchanged result",
				guard: pollGuard,
				calls: times(12, () => poll({ elapsedMs: 300_000, output: "pending" })),
				admitted: each(12, true),
			},
			{
				name: "counts a run of exactly 5 s as slow and one just under it as fast: 5,000 ms",
				guard: pollGuard,
				calls: times(6, () => poll({ elapsedMs: 5_000, output: "pending" })),
				admitted: each(6, true),
			},
			{
				name: "counts a run of exactly 5 s as slow and one just under it as fast: 4,999 ms",
				guard: pollGuard,
				calls: times(3, () => poll({ elapsedMs: 4_999, output: "pending" })),
				admitted: [true, true, false],
			},
			{
				name:
					"lets a fast identical command keep polling while its result changes, failing results included: changing output",
				guard: pollGuard,
				calls: times(10, (index) => poll({ elapsedMs: 100, output: `pending ${index}` })),
				admitted: each(10, true),
			},
			{
				name:
					"lets a fast identical command keep polling while its result changes, failing results included: failing output",
				guard: pollGuard,
				calls: times(10, (index) => poll({ elapsedMs: 100, output: `exit 8: ${index} pending`, failed: true })),
				admitted: each(10, true),
			},
			{
				name: "leaves the turn tool budget in force over a credited poll",
				guard: { ...pollGuard, turnToolCallBudget: () => ({ soft: 5, hard: 8 }) },
				calls: times(7, () => poll({ elapsedMs: 300_000, output: "pending" })),
				admitted: [...each(5, true), false, false],
			},
			{
				name: "admits identical-argument calls whose results differ",
				guard: pollGuard,
				calls: times(6, (index) => stateful(`step ${index + 1}: draft section ${index + 1}`)),
				admitted: each(6, true),
			},
			{
				name: "still blocks the third identical call when its results were identical, and says they matched",
				guard: pollGuard,
				calls: times(3, () => stateful("step 4: review the outline")),
				admitted: [true, true, false],
				reasons: [[0, /calling it again returns the same text/u]],
			},
			{
				// FX-48: bash takes no size arguments, so its stagnation refusal names the command, not limit/offset.
				name: "tells a fast poll that settled on one output to change the command, never naming size arguments",
				guard: pollGuard,
				calls: ["pending", "done", "done", "done"].map((output) => poll({ elapsedMs: 100, output })),
				admitted: [true, true, true, false],
				reasons: [
					[0, /the same bash command returned byte-identical output 2 times in a row\. Change the command or stop/u],
					[0, /limit|offset|size argument/u, false],
				],
			},
			...(["ledger", "monitor"] as const).map((tool) => ({
				name: `lets ${tool} poll shared state that stays unchanged while 5 s or more pass between reads (307)`,
				guard: pollGuard,
				calls: times(6, (index) => shared(tool, index === 0 ? 0 : 22_000 + index * 2_000)),
				admitted: each(6, true),
			})),
			{
				name: "still blocks a fast third read of an unchanged board and never claims the next read returns the same text",
				guard: pollGuard,
				calls: [0, 4_999, 4_999].map((waitMs) => shared("ledger", waitMs)),
				admitted: [true, true, false],
				reasons: [
					[0, /loop detected: ledger was called 3 times/u],
					[0, /returns the same text/u, false],
				],
			},
			{
				name: "gives a fast bash read no credit for the wall time between calls",
				guard: pollGuard,
				calls: [0, 25_000, 25_000].map((waitMs) => shared("bash", waitMs)),
				admitted: [true, true, false],
			},
			{
				name: "blocks once a changing tool settles on one result",
				guard: pollGuard,
				calls: ["step 1", "step 2", "done", "done", "done"].map(stateful),
				admitted: [true, true, true, true, false],
			},
		];
		for (const row of rows) check(row);
	});

	const READ_TRAITS = { readOnly: true, idempotent: true };
	const record = (uri: string): GuardCall => ({
		tool: "extension_wtfp__read_record",
		args: { uri },
		traits: READ_TRAITS,
	});
	const read = record("project://manifest");
	const write: GuardCall = {
		tool: "extension_wtfp__record",
		args: { uri: "project://manifest", record: {} },
		traits: { readOnly: false, idempotent: false },
	};
	const bash = (command: string): GuardCall => ({ tool: "bash", args: { command } });
	const nextStep = (after: string, output?: string): GuardCall => ({
		tool: "extension_wtfp__next_step",
		args: { after },
		traits: { readOnly: false, idempotent: false },
		...(output === undefined ? {} : { result: { output } }),
	});
	const gitStatus: GuardCall = { tool: "git", args: { op: "status" } };
	const gitAdd = { op: "add", paths: ["a.txt"] };
	const status: GuardCall = { tool: "extension_wtfp__status", args: {}, traits: READ_TRAITS };
	/** The orchestrator's guard, with its interactive budgets and the synthesis lockout. */
	const orchestrator = {
		turnBlockBudget: INTERACTIVE_LOOP_BLOCK_BUDGET,
		sameCallBlockLimit: INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
		turnSynthesisLockout: true,
	};

	test("loop guard resets identical-call counts on a mutation, and one block never disables its batch (WTF-P 0.8.3 A1, A2)", () => {
		// The traits the rows give the wtfp tools are the ones an api 2 runtime declares.
		const runtime = parseExtensionRuntimeV2({
			api: 2,
			entrypoint: "runtime/extension.ts",
			tools: [
				{ name: "read_record", description: "Read.", inputSchema: { type: "object" }, readOnly: true, idempotent: true },
				{ name: "record", description: "Write one record.", inputSchema: { type: "object" } },
			],
			permissions: { fs: { read: ["workspace"], write: [".planning"] }, exec: false, net: false },
		});
		deepStrictEqual(
			runtime.tools.map((tool) => [tool.name, { readOnly: tool.readOnly, idempotent: tool.idempotent }]),
			[
				["read_record", read.traits],
				["record", write.traits],
			],
			"parses readOnly and idempotent on an api 2 tool, and a read tool defaults to read-only",
		);
		const [a, b, c] = ["a", "b", "c"].map((family) => record(`project://${family}`)) as [GuardCall, GuardCall, GuardCall];
		const rows: Row[] = [
			{
				name: "admits read, read, write, read",
				guard: orchestrator,
				calls: rounds([read], [read], [write], [read]),
				admitted: each(4, true),
			},
			{
				name: "still blocks read, read, read with no write between",
				guard: orchestrator,
				calls: rounds([read], [read], [read]),
				admitted: [true, true, false],
				reasons: [[0, /loop detected/u]],
			},
			{
				name: "reads a bash command that may write as a mutation, and a plain read command as none: build",
				guard: orchestrator,
				calls: rounds([read], [read], [bash("pnpm run build")], [read]),
				admitted: each(4, true),
			},
			{
				name: "reads a bash command that may write as a mutation, and a plain read command as none: status",
				guard: orchestrator,
				calls: rounds([read], [read], [bash("git status --short 2>/dev/null")], [read]),
				admitted: [true, true, true, false],
			},
			{
				name: "counts a typed git add as a mutation and alternating shell inspections as none (Astra r2-4): git add",
				guard: orchestrator,
				calls: rounds([gitStatus], [gitStatus], [{ tool: "git", args: gitAdd }], [gitStatus]),
				admitted: each(4, true),
			},
			{
				name:
					"counts a typed git add as a mutation and alternating shell inspections as none (Astra r2-4): gateway git add",
				guard: orchestrator,
				calls: rounds(
					[gitStatus],
					[gitStatus],
					[{ tool: "gateway", args: { op: "call", capability: "git", args: gitAdd } }],
					[gitStatus],
				),
				admitted: each(4, true),
			},
			{
				name: "counts a typed git add as a mutation and alternating shell inspections as none (Astra r2-4): pwd, whoami",
				guard: orchestrator,
				calls: rounds([bash("pwd")], [bash("whoami")], [bash("pwd")], [bash("whoami")], [bash("pwd")]),
				admitted: [true, true, true, true, false],
			},
			{
				name: "never counts a tool declared neither read-only nor idempotent as a verbatim repeat",
				guard: orchestrator,
				calls: rounds(...[0, 1, 2, 3].map((index) => [nextStep("start", `step ${index}`)])),
				admitted: each(4, true),
			},
			{
				name: "leaves the other three calls of a parallel batch of four admitted",
				guard: orchestrator,
				calls: rounds([read], [read], [read, ...["sections", "sources", "evidence"].map((f) => record(`project://${f}`))]),
				admitted: [true, true, false, true, true, true],
				reasons: [[0, /disabled/u, false]],
			},
			{
				name: "keeps next_step running when two repeated reads share its batch, as in session 12a2ef54ae558d9f",
				guard: orchestrator,
				calls: rounds(
					[read, record("project://state")],
					[read, record("project://state")],
					[
						read,
						record("project://state"),
						record("project://validations/milestone-submission-01"),
						nextStep("submit-milestone"),
					],
				),
				admitted: [true, true, true, true, false, false, true, true],
				reasons: [["every", /disabled/u, false]],
			},
			{
				// Both copies of the repeat are blocked; the second locks the turn, but the
				// status call the same response emitted still runs.
				name: "locks only when the same call is blocked twice, and spares the siblings of the turn's first block",
				guard: orchestrator,
				calls: rounds([read], [read], [read, read, status], [status]),
				admitted: [true, true, false, false, true, false],
				reasons: [[1, /disabled for the rest of this turn/u]],
			},
			{
				name: "tolerates two blocks of different calls before the third locks the turn",
				guard: orchestrator,
				calls: rounds([a], [a], [b], [b], [c], [c], [a], [b], [c]),
				admitted: [...each(6, true), false, false, false],
				reasons: [
					[1, /disabled/u, false],
					[2, /disabled/u],
				],
			},
		];
		for (const row of rows) check(row);
	});

	test("loop guard block reasons restate a prior failure and name where the turn's calls went", () => {
		const record = (error: string): GuardCall => ({
			tool: "gateway",
			args: { op: "call", capability: "extension_desk__record", args: { uri: "project://state" } },
			result: { error },
		});
		const gateway = (capability: string, args: Record<string, unknown>): GuardCall => ({
			tool: "gateway",
			args: { op: "call", capability, args },
		});
		const read = (path: string): GuardCall => ({ tool: "read", args: { path } });
		const continues = { turnBudgetContinues: true };
		const rows: Row[] = [
			{
				name: "a blocked repeat of a failed call restates why the call failed",
				guard: { turnBlockBudget: 1, turnSynthesisLockout: true },
				calls: times(3, () =>
					record("Not written: project://state already exists; pass expect_revision.\nDetails follow."),
				),
				admitted: [true, true, false],
				reasons: [
					[0, /disabled for the rest of this turn/u],
					[
						0,
						/\nThe identical call failed earlier with:\nNot written: project:\/\/state already exists; pass expect_revision\. Details follow\.\nFix/u,
					],
				],
			},
			{
				name: "a restated validation failure keeps the fields it names and drops the echoed arguments",
				guard: { turnBlockBudget: 1, turnSynthesisLockout: true },
				calls: times(3, () =>
					record(
						'Validation failed for tool "extension_desk__record":\n  - issues: unknown field\n  - next_actions: unknown field\n\nReceived arguments:\n{"uri":"x"}',
					),
				),
				admitted: [true, true, false],
				reasons: [
					[
						0,
						/\nThe identical call failed earlier with:\nValidation failed for tool "extension_desk__record": issues: unknown field; next_actions: unknown field\nFix/u,
					],
				],
			},
			{
				name: "the soft tool budget refusal names where the turn's calls went",
				guard: { turnToolCallBudget: () => ({ soft: 3, hard: 18 }) },
				calls: [
					{ tool: "read", args: { path: "a.md" } },
					{ tool: "read", args: { path: "b.md" } },
					gateway("extension_desk__next_step", {}),
					gateway("extension_desk__record", { uri: "project://x" }),
				],
				admitted: [true, true, true, false],
				reasons: [
					[0, /soft budget 3/u],
					[0, /This turn's calls by tool: read 2, extension_desk__next_step 1, extension_desk__record 1\./u],
				],
			},
			{
				name:
					"a parallel batch that crosses the soft budget when a continuation follows runs whole and rolls the turn (XR-6)",
				guard: { turnToolCallBudget: () => ({ soft: 3, hard: 18 }) },
				calls: rounds(
					[read("a.md")],
					[read("b.md")],
					[
						{ tool: "verify", args: { check: "typecheck" }, metadata: continues },
						{ tool: "verify", args: { check: "lint" }, metadata: continues },
						{ ...read("c.md"), metadata: continues },
					],
					[{ ...read("d.md"), metadata: continues }],
				),
				admitted: [true, true, true, true, true, false],
				reasons: [
					[0, /this turn has made its 3 tool calls/u],
					[0, /continuation turn follows automatically/u],
					[0, /end your reply\./u, false],
				],
			},
			{
				name: "a wide-parallel route's measured width scales the soft budget and the refusal names the scaling (CLI-P26)",
				guard: { turnToolCallBudget: () => ({ soft: 3, hard: 18 }) },
				calls: times(7, (index) => ({ ...read(`${index}.md`), metadata: { turnBudgetScale: 2 } })),
				admitted: [true, true, true, true, true, true, false],
				reasons: [
					[
						0,
						/soft budget 6, safety\.limits\.chatToolCallsPerTurn 3 scaled x2\.0 for this route's measured calls per round/u,
					],
				],
			},
			{
				name: "a refused batch counts as one refused attempt, so its siblings never bring a later call to the hard ceiling",
				guard: { turnToolCallBudget: () => ({ soft: 3, hard: 5 }) },
				calls: rounds(
					[read("a.md")],
					[read("b.md")],
					times(3, (index) => read(`${index}.md`)),
					[read("d.md")],
					[read("e.md")],
				),
				admitted: [true, true, false, false, false, false, false],
				reasons: [
					[3, /this turn has made its 3 tool calls/u],
					[3, /hard ceiling/u, false],
					[4, /passed the hard ceiling \(5\); the turn is being stopped/u],
				],
			},
			{
				name:
					"a parallel batch that exactly fills the soft budget runs whole, and without a continuation the refusal asks for a summary",
				guard: { turnToolCallBudget: () => ({ soft: 3, hard: 18 }) },
				calls: rounds([read("a.md")], [read("b.md"), read("c.md")], [read("d.md"), read("e.md")]),
				admitted: [true, true, true, false, false],
				reasons: [
					["every", /continuation/u, false],
					["every", /state the single next step you propose, and end your reply\./u],
				],
			},
			{
				name:
					"a parallel batch wider than the whole soft budget keeps the per-call cut, so no continuation can refuse it again",
				guard: { turnToolCallBudget: () => ({ soft: 3, hard: 18 }) },
				calls: rounds(times(5, (index) => read(`${index}.md`))),
				admitted: [true, true, true, false, false],
				reasons: [["every", /this turn has made its 3 tool calls/u]],
			},
			{
				name:
					"two direct finish attempts called alone stay admitted past a spent budget; one beside an edit, a gateway-wrapped one or a third is refused (CLI-P43)",
				guard: { turnToolCallBudget: () => ({ soft: 2, hard: 3 }) },
				calls: [
					...times(5, (index) => read(`${index}.md`)),
					// One response: the finish would end the turn over its refused sibling.
					{ tool: "edit", args: { path: "a.ts", edits: [] }, batch: "b1" },
					{ tool: "finish", args: { state: "done" }, batch: "b1" },
					{ tool: "finish", args: { state: "partly_done" } },
					{ tool: "gateway", args: { op: "call", capability: "finish", args: { state: "done" } } },
					{ tool: "finish", args: { state: "done", remaining: ["a"] } },
					{ tool: "finish", args: { state: "done", remaining: ["b"] } },
				],
				// All finish calls share one repeat identity ({}), so once batched + standalone + gateway finish hit 3 attempts,
				// the repeat detector blocks further finish calls before the budget check.
				admitted: [true, true, false, false, false, false, false, true, false, false, false],
				reasons: [
					[1, /passed the hard ceiling \(3\)/u],
					[3, /passed the hard ceiling/u],
					[4, /passed the hard ceiling/u],
					[5, /loop detected: finish was called 3 times/u],
					[6, /loop detected: finish was called 4 times/u],
					[7, /loop detected: finish was called 5 times/u],
				],
			},
		];
		for (const row of rows) check(row);
	});

	interface BudgetRow {
		name: string;
		metric: "toolCalls" | "observationBytes";
		/** `safety.limits.chatToolCallsPerTurn` or `observationBytesPerTurn`. */
		operator: number;
		/** The matching `safety.limits.template*PerTurnMax`; 0 is refused and leaves it unset. */
		ceiling: number | null;
		template?: number;
		/** Calls that ran before the refusal, or the turn's observation pool in bytes. */
		limit: number;
		/** Substrings of the refusal. */
		reason?: string[];
		/** The observation pool reports the template as what bounded it. */
		named?: boolean;
		guidance?: string;
	}

	const TEMPLATE = "wtfp:advance";
	const OBSERVATION = DEFAULT_SETTINGS.safety.limits.observationBytesPerTurn;

	/** How many calls a turn under `template` ran before the loop guard's refusal, and its reason. */
	async function firstRefusal(template: number | undefined): Promise<{ ran: number; reason: string }> {
		const guard = createLoopGuardRegistration({ safety: loopSafety(), turnToolCallBudget: readOrchTurnToolCallBudget });
		const registry = createRegistry({
			safety: createWorkerSafety(),
			middleware: createMiddlewareBundle({ registrations: [guard] }).contract,
		});
		registry.register({
			name: "extension_desk__status" as ToolName,
			description: "status fixture",
			parameters: Type.Object({ n: Type.Number() }),
			baseActionClass: "read",
			run: async () => ({ kind: "ok", output: "fine" }),
		});
		const turnConstraints: TurnConstraints | undefined =
			template === undefined ? undefined : { budget: { toolCalls: template, template: TEMPLATE } };
		for (let n = 1; n <= 300; n++) {
			const verdict = await registry.invoke(
				{ tool: "extension_desk__status", args: { n } },
				{ sessionId: "s1", turnId: "t1", ...(turnConstraints ? { turnConstraints } : {}) },
			);
			if (verdict.kind === "blocked") return { ran: n - 1, reason: verdict.reason };
		}
		return { ran: -1, reason: "" };
	}

	test("template budget: min(template, max(operator, ceiling)) bounds the turn's calls and observation pool (WTF-P 0.8.3 B4)", async () => {
		const toolCalls = "lowers the turn's tool-call limit and names the template; above the cap it gets the cap";
		const ceiling120 = "a ceiling of 120 lets a budget of 100 through, clamps 200 to 120, and lowering still works";
		const pool = "lowers the turn's observation pool and names the template; above the cap it gets the cap";
		const poolCeiling = "applies the same ceiling to the observation pool";
		const rows: BudgetRow[] = [
			{
				name: `${toolCalls}: template below operator`,
				metric: "toolCalls",
				operator: 6,
				ceiling: null,
				template: 3,
				limit: 3,
				reason: [`soft budget 3, set by prompt template "${TEMPLATE}" budget.toolCalls`],
			},
			{
				name: "unset keeps a template budget lower-only",
				metric: "toolCalls",
				operator: 6,
				ceiling: null,
				template: 50,
				limit: 6,
				reason: ["soft budget 6, safety.limits.chatToolCallsPerTurn;", "templateToolCallsPerTurnMax is unset"],
			},
			{ name: `${toolCalls}: no template`, metric: "toolCalls", operator: 6, ceiling: null, limit: 6 },
			{
				name: "is an operator setting that defaults to unset and refuses a non-positive value",
				metric: "toolCalls",
				operator: 60,
				ceiling: 0,
				template: 100,
				limit: 60,
				reason: ["templateToolCallsPerTurnMax is unset"],
			},
			{
				name: `${ceiling120}: within the ceiling`,
				metric: "toolCalls",
				operator: 60,
				ceiling: 120,
				template: 100,
				limit: 100,
				reason: ["raised within safety.limits.templateToolCallsPerTurnMax 120"],
			},
			{
				name: `${ceiling120}: above the ceiling`,
				metric: "toolCalls",
				operator: 60,
				ceiling: 120,
				template: 200,
				limit: 120,
				reason: [`soft budget 120, safety.limits.templateToolCallsPerTurnMax; prompt template "${TEMPLATE}" asked for 200`],
				guidance: "at most 120 tool calls",
			},
			{
				name: `${ceiling120}: below the operator`,
				metric: "toolCalls",
				operator: 60,
				ceiling: 120,
				template: 20,
				limit: 20,
				reason: [`soft budget 20, set by prompt template "${TEMPLATE}" budget.toolCalls`],
			},
			{
				name: `${pool}: template below operator`,
				metric: "observationBytes",
				operator: OBSERVATION,
				ceiling: null,
				template: 4096,
				limit: 4096,
				named: true,
			},
			{
				name: `${pool}: template above operator`,
				metric: "observationBytes",
				operator: OBSERVATION,
				ceiling: null,
				template: 10_000_000,
				limit: OBSERVATION,
				named: false,
			},
			{
				name: `${pool}: operator below template`,
				metric: "observationBytes",
				operator: 2048,
				ceiling: null,
				template: 4096,
				limit: 2048,
			},
			{
				name: `${poolCeiling}: above the ceiling`,
				metric: "observationBytes",
				operator: OBSERVATION,
				ceiling: 400 * 1024,
				template: 512 * 1024,
				limit: 400 * 1024,
				named: true,
			},
			{
				name: `${poolCeiling}: within the ceiling`,
				metric: "observationBytes",
				operator: OBSERVATION,
				ceiling: 400 * 1024,
				template: 300 * 1024,
				limit: 300 * 1024,
			},
			{
				name: `${poolCeiling}: below the operator`,
				metric: "observationBytes",
				operator: OBSERVATION,
				ceiling: 400 * 1024,
				template: 4096,
				limit: 4096,
			},
		];
		const env = await isolatePancodeEnv("pancode-loop-guard-scenarios-");
		try {
			for (const [index, row] of rows.entries()) {
				const calls = row.metric === "toolCalls";
				const parsed = validateSettings({
					safety: {
						limits: {
							...DEFAULT_SETTINGS.safety.limits,
							[calls ? "chatToolCallsPerTurn" : "observationBytesPerTurn"]: row.operator,
							[calls ? "templateToolCallsPerTurnMax" : "templateObservationBytesPerTurnMax"]: row.ceiling,
						},
					},
				});
				const refused = row.ceiling !== null && row.ceiling < 1;
				strictEqual(
					parsed.issues.some((issue) => JSON.stringify(issue).includes("PerTurnMax")),
					refused,
					`${row.name}: ${JSON.stringify(parsed.issues)}`,
				);
				if (refused) strictEqual(parsed.settings.safety.limits.templateToolCallsPerTurnMax, null, row.name);
				configureGuardrails(guardrailValuesFromSettings(parsed.settings));
				if (calls) {
					const refusal = await firstRefusal(row.template);
					strictEqual(refusal.ran, row.limit, row.name);
					for (const text of row.reason ?? []) ok(refusal.reason.includes(text), `${row.name}: ${refusal.reason}`);
					if (row.guidance !== undefined && row.template !== undefined) {
						const guidance = turnScopeGuidance({ budget: { toolCalls: row.template, template: TEMPLATE } });
						ok(guidance.includes(row.guidance), `${row.name}: ${guidance}`);
					}
					continue;
				}
				const reservation = reserveObservation(16 * 1024, {
					sessionId: "s1",
					turnId: `t-${index}`,
					turnConstraints: { budget: { observationBytes: row.template ?? 0, template: TEMPLATE } },
				});
				strictEqual(reservation.limitBytes, row.limit, row.name);
				if (row.limit < 16 * 1024) strictEqual(reservation.callCapBytes, row.limit, row.name);
				if (row.named !== undefined)
					strictEqual(reservation.template, row.named ? TEMPLATE : undefined, `${row.name}: template`);
			}
		} finally {
			configureGuardrails(undefined);
			env.restore();
		}
	});

	test("loop guard read coverage: a grep between rereads keeps the count, a fold forgets what was shown (X5)", () => {
		const read = (args: Record<string, unknown> = {}, shownCount = 40): MiddlewareHookInput => ({
			hook: "after_tool",
			turnId: "turn-1",
			toolName: "read",
			toolArgs: { path: "coverage.ts", offset: 1, limit: shownCount, ...args },
			metadata: { resultKind: "ok", resultBytes: 1000 },
			toolResultDetails: {
				file: { bytes: 4000, mtimeMs: 1 },
				observation: { tool: "read", unit: "lines", format: "text", shownCount, truncated: false },
			},
		});
		const call = (toolName: string, toolArgs: Record<string, unknown>): MiddlewareHookInput => ({
			hook: "before_tool",
			turnId: "turn-1",
			toolName,
			toolArgs,
			metadata: { callFingerprint: JSON.stringify([toolName, toolArgs]) },
		});
		const grep: MiddlewareHookInput = {
			hook: "after_tool",
			turnId: "turn-1",
			toolName: "grep",
			toolArgs: { pattern: "coverage" },
			metadata: { resultKind: "ok", resultFingerprint: "coverage.ts:1" },
		};
		// Each keeps the file's size and mtime, so only the call itself can tell coverage it is stale.
		const bash = (command: string): MiddlewareHookInput => ({
			hook: "after_tool",
			turnId: "turn-1",
			toolName: "bash",
			toolArgs: { command },
			metadata: { resultKind: "ok" },
		});
		const fold = (stage: string): MiddlewareHookInput => ({
			hook: "on_compaction",
			turnId: "turn-1",
			metadata: { stage },
		});
		let locks = 0;
		// The main session's guard: block budget 3, same-call limit 2, synthesis lockout.
		const main: Omit<CreateLoopGuardRegistrationOptions, "safety"> = {
			readResultMaxBytes: () => 64 * 1024,
			turnBlockBudget: INTERACTIVE_LOOP_BLOCK_BUDGET,
			sameCallBlockLimit: INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
			turnSynthesisLockout: true,
			onSynthesisLockout: () => {
				locks += 1;
			},
		};
		const subranges = [5, 12, 30, 41, 77, 90, 120, 150].flatMap((offset) => [
			call("read", { path: "coverage.ts", offset, limit: 10 }),
			read({ offset }, 10),
		]);
		const rows: Array<{
			name: string;
			steps: MiddlewareHookInput[];
			annotations: number;
			guard?: Omit<CreateLoopGuardRegistrationOptions, "safety">;
			also?: RegExp;
		}> = [
			{
				name: "read, grep, read, grep, recall, read, grep, read of one range draws the annotation on the third reread",
				steps: [read(), grep, read(), grep, fold("working_set_recall"), read(), grep, read()],
				annotations: 1,
			},
			{
				name: "read, working-set fold, then three rereads of the same range draw none",
				steps: [read(), fold("working_set_evict"), read(), read(), read()],
				annotations: 0,
			},
			{
				name: "main session: one whole read then eight subranges annotates twice and never locks or blocks",
				steps: [call("read", { path: "coverage.ts" }), read({}, 200), ...subranges, call("read", { path: "other.ts" })],
				annotations: 2,
				guard: main,
			},
			{
				name: "four page ranges of one PDF are separate coverage",
				steps: ["1-2", "3-4", "5-6", "7-8"].map((pages) => read({ pages })),
				annotations: 0,
			},
			{
				name: "four members of one archive are separate coverage",
				steps: ["a.txt", "b.txt", "c.txt", "d.txt"].map((member) => read({ member })),
				annotations: 0,
			},
			{
				name: "a throwing cap getter turns coverage off and the rest of after_tool still runs",
				steps: [call("read", { path: "coverage.ts" }), read(), read(), read(), read()],
				annotations: 0,
				guard: {
					readResultMaxBytes: () => {
						throw new Error("settings unavailable");
					},
					toolCallSoftLimit: 1,
				},
				also: /Advisory tool estimate reached/,
			},
			...["sed -i 's/a/b/' coverage.ts", "cp -p backup.ts coverage.ts", "git checkout -- coverage.ts"].map((command) => ({
				name: `${command} between rereads forgets coverage`,
				steps: [read(), read(), bash(command), read(), read()],
				annotations: 0,
			})),
		];
		for (const row of rows) {
			locks = 0;
			// A getter cap, as the main session passes its live context.toolResultMaxBytes.
			const guard = createLoopGuardRegistration({
				safety: loopSafety(),
				...(row.guard ?? { readResultMaxBytes: () => 64 * 1024 }),
			});
			const effects = row.steps.flatMap((step) => guard.evaluate(step));
			const detail = `${row.name}: ${JSON.stringify(effects)}`;
			const shown = effects.filter(
				(effect) => effect.kind === "annotate_tool_result" && effect.message.includes("already shown"),
			);
			strictEqual(shown.length, row.annotations, detail);
			// Advice, not a block: a model reads "loop detected" or "blocked" as a refusal (ACP-H5).
			ok(
				shown.every((effect) => effect.kind === "annotate_tool_result" && !/loop detected|blocked/i.test(effect.message)),
				detail,
			);
			ok(!effects.some((effect) => effect.kind === "block_tool" || effect.kind === "lock_tools"), detail);
			strictEqual(locks, 0, detail);
			if (row.also !== undefined) {
				const also = row.also;
				ok(
					effects.some((effect) => effect.kind === "annotate_tool_result" && also.test(effect.message)),
					detail,
				);
			}
		}
	});

	test("read-streak decision gate: an unattended streak past every note refuses reads, then halts the run (X7)", () => {
		const stalls: string[] = [];
		const rule = createReadStreakRegistration({
			classifiers: { repeatsAsRead: callRepeatsAsRead, readWidth: callReadWidth, changesTree: callChangesTree },
			workspaceRoot: () => process.cwd(),
			stall: (detail) => stalls.push(detail),
		});
		const writer = [ToolNames.Gateway, ToolNames.Read, ToolNames.Edit, ToolNames.Tasks].join(",");
		const start = (turnOrigin: string, extra: NonNullable<MiddlewareHookInput["metadata"]> = {}) =>
			rule.evaluate({
				hook: "turn_start",
				sessionId: "s1",
				metadata: { turnOrigin, activeCapabilityNames: writer, ...extra },
			});
		const hook = (
			at: "before_tool" | "after_tool",
			toolName: string,
			toolArgs: Record<string, unknown>,
			batch: string,
			continues = true,
		) =>
			rule.evaluate({
				hook: at,
				sessionId: "s1",
				toolName,
				toolArgs,
				correlationId: batch,
				metadata: { turnBudgetContinues: continues, batchSize: 2, ...(at === "after_tool" ? { resultKind: "ok" } : {}) },
			});
		const reads = (count: number, from = 0) => {
			for (let index = 0; index < count; index += 1) {
				const args = { path: `src/f-${from + index}.ts` };
				deepStrictEqual(hook("before_tool", ToolNames.Read, args, `b${from + index}`), []);
				hook("after_tool", ToolNames.Read, args, `b${from + index}`);
			}
		};
		const gated = (batch: string, continues = true) =>
			hook("before_tool", ToolNames.Read, { path: `src/${batch}.ts` }, batch, continues);
		start("operator");
		// 79 reads with the three notes delivered: nothing is refused yet; the 80th read runs and arms the gate.
		reads(80);
		// An attended turn (no continuation without the operator) is never gated.
		deepStrictEqual(gated("attended", false), []);
		const first = gated("g1");
		strictEqual(first[0]?.kind, "block_tool");
		ok(first[0]?.kind === "block_tool" && first[0].reason.startsWith("[PanCode] 80 read-only calls in a row"));
		ok(first[0]?.kind === "block_tool" && !first[0].reason.includes("dispatch"));
		// A sibling in the same round is the same refused round; a check is no reset and keeps the gate armed.
		strictEqual(gated("g1")[0]?.kind, "block_tool");
		hook("after_tool", ToolNames.Bash, { command: "pnpm test" }, "c1");
		strictEqual(stalls.length, 0);
		// The second refused round hands the stall over, once.
		strictEqual(gated("g2")[0]?.kind, "block_tool");
		strictEqual(gated("g3")[0]?.kind, "block_tool");
		strictEqual(stalls.length, 1);
		ok(stalls[0]?.startsWith("80 read-only calls in a row"));
		// A turn admitted past the halt starts a fresh streak, even as a continuation; one that can dispatch is offered a scout.
		start("continuation", { activeCapabilityNames: `${writer},${ToolNames.Dispatch}` });
		deepStrictEqual(gated("fresh"), []);
		// A recorded plan disarms the gate until a new streak spends its notes again.
		reads(80, 100);
		const scout = gated("g4")[0];
		ok(scout?.kind === "block_tool" && scout.reason.includes("dispatch a scout for what is still unknown"));
		hook("after_tool", ToolNames.Tasks, { action: "plan" }, "p1");
		deepStrictEqual(gated("g5"), []);
		// A turn that cannot write is gated with its answer wording once its one note is spent.
		start("operator", { turnMode: "answer", activeCapabilityNames: ToolNames.Read });
		reads(80, 200);
		const answer = gated("a1");
		ok(answer[0]?.kind === "block_tool" && answer[0].reason.includes("Answer from what you have now"));
		// The main session's stop is the autonomy window's exploration halt; a headless run exits on its own cause.
		const halts: string[] = [];
		const window = createAutonomyWindow({
			caps: () => ({ toolCalls: 0, minutes: 0, tokens: 0 }),
			onHalt: (halt) => halts.push(autonomyHaltReason(halt)),
		});
		window.haltFor("exploration", stalls[0] ?? "");
		deepStrictEqual(halts, ["exploration_stalled"]);
		ok(autonomyHaltNotice(window.halted() ?? never(), "headless").startsWith("exploration_stalled: 80 read-only calls"));
		deepStrictEqual(resolveRunExit([{ code: "exploration_stalled" }, { code: "noop" }]).exitCode, 1);
		strictEqual(
			resolveRunExit([{ code: "exploration_stalled" }, { code: "noop" }]).causes[0]?.code,
			"exploration_stalled",
		);
	});

	function never(): never {
		throw new Error("expected a halt");
	}

	test("read-streak counts a multi-path read as one batched round, not a run of single reads (313)", async () => {
		const notes: Array<"ladder" | "serial" | null> = [];
		const streak = createReadStreakRegistration({
			classifiers: { repeatsAsRead: callRepeatsAsRead, readWidth: callReadWidth, changesTree: callChangesTree },
			workspaceRoot: () => process.cwd(),
			observer: {
				observeReadStreak: (step) => {
					if (step.kind === "call") notes.push(step.note);
				},
			},
		});
		const registry = createRegistry({
			safety: createWorkerSafety(),
			middleware: createMiddlewareBundle({ registrations: [streak] }).contract,
		});
		registry.register({
			name: ToolNames.Read,
			description: "read fixture",
			parameters: Type.Object({ path: Type.String() }),
			baseActionClass: "read",
			run: async () => ({ kind: "ok", output: "fine" }),
		});
		const read = (round: number, args: Record<string, unknown>) =>
			registry.invoke(
				{ tool: ToolNames.Read, args },
				{ sessionId: "s1", turnId: "t1", correlationId: `r${round}`, batchSize: 1 },
			);
		// A lone call reading three files is one batched round; only the fourth single-read round after it is a serial run.
		await read(0, { paths: ["a.ts", "b.ts", "c.ts"] });
		for (let round = 1; round <= 4; round += 1) await read(round, { path: `d${round}.ts` });
		deepStrictEqual(notes, [null, null, null, null, null, null, "serial"]);
	});

	test("a dispatched worker's observation pool is keyed by its run and sized from its work share (M8)", () => {
		// 100K usable tokens at a 0.6 work share hold 240 KB; 50K tokens already held leave 40 KB for one result.
		const pool = runObservationPool({ usableTokens: 100_000, workShare: 0.6, inputTokens: 50_000 });
		deepStrictEqual(pool, { limitBytes: 240_000, resultCapBytes: 40_000 });
		const options = (turnId: string) => ({ runId: "run-m8-pool", turnId, observationRunPool: pool });
		const first = reserveObservation(Number.MAX_SAFE_INTEGER, options("turn-1"));
		strictEqual(first.key, "run:run-m8-pool");
		strictEqual(first.limitBytes, 240_000);
		strictEqual(first.callCapBytes, 40_000);
		commitObservationReservation(first);
		// Another turn id of the same run charges the same pool: a worker's pool lives as long as its run.
		const second = reserveObservation(Number.MAX_SAFE_INTEGER, options("turn-2"));
		strictEqual(second.key, "run:run-m8-pool");
		strictEqual(second.reservedBeforeBytes, 40_000);
		releaseObservation(second);
		releaseObservation(first);
		// The main session keeps its per-turn pool.
		strictEqual(reserveObservation(1024, { runId: "run-m8-pool", turnId: "turn-1" }).key, "no-session:turn-1");
		// Nothing left in the share still lets one minimal slice run; the handback round takes over from there.
		strictEqual(runObservationPool({ usableTokens: 1000, workShare: 0.5, inputTokens: 900 }).resultCapBytes, 1024);
	});

	test("loop guard ignores zero-match greps for cross-argument substantial-result warnings (288)", () => {
		const guard = createLoopGuardRegistration({ safety: loopSafety() });
		const runGrep = (pattern: string, shownCount: number) =>
			guard.evaluate({
				hook: "after_tool",
				turnId: "t-288",
				toolName: ToolNames.Grep,
				toolArgs: { pattern, path: "src" },
				toolResultDetails: {
					observation: { tool: "grep", unit: "matches", format: "text", shownCount, truncated: false },
				},
				metadata: {
					actionClass: "read",
					resultKind: "ok",
					resultFingerprint: "no-match-footer-hash",
					resultBytes: 360,
				},
			});
		deepStrictEqual(runGrep("alpha", 0), []);
		deepStrictEqual(runGrep("beta", 0), []);
		deepStrictEqual(runGrep("gamma", 0), []);
		// Positive control: three distinct queries returning the same non-empty result still annotate.
		deepStrictEqual(runGrep("one", 2), []);
		deepStrictEqual(runGrep("two", 2), []);
		const hit = runGrep("three", 2);
		ok(hit.some((e) => e.kind === "annotate_tool_result" && e.message.includes("same substantial result")));
		// The exclusion is cross-argument only: a zero-match grep still anchors its success, so the
		// third identical one is refused as a redundant repeat of a call that already succeeded.
		const admit = (pattern: string) =>
			guard.evaluate({
				hook: "before_tool",
				turnId: "t-288",
				toolName: ToolNames.Grep,
				toolArgs: { pattern, path: "src" },
				metadata: { actionClass: "read", callFingerprint: hashToolCall(ToolNames.Grep, { pattern, path: "src" }) },
			});
		for (let attempt = 0; attempt < 2; attempt += 1) {
			ok(!admit("delta").some((e) => e.kind === "block_tool"));
			runGrep("delta", 0);
		}
		const repeat = admit("delta").find((e) => e.kind === "block_tool");
		ok(repeat?.kind === "block_tool" && repeat.redundantRepeat === true);
		match(repeat.reason, /This exact call already succeeded 2 times this run/u);
	});
});

describe("repetition detector", () => {
	test("a stream cycling a few sentences or paragraphs is repeating; varied long output is not", () => {
		const sentences =
			"I need to check the outline record before writing. The outline has seven sections. Let me read it again to be sure. ";
		strictEqual(assessRepetition(sentences.repeat(60)).kind, "repeating");
		const paragraphs = [
			"The background section frames delegation as a governance problem in agentic systems, and the claims rest on verified sources.",
			"Each claim maps to evidence records that the desk validates before the section can be marked ready for review.",
			"The writing plan allocates four hundred and fifty words across three tasks that cover settlement, admission and confinement.",
		].join("\n\n");
		const looping = assessRepetition(`${paragraphs}\n\n`.repeat(44));
		strictEqual(looping.kind, "repeating");
		const varied = Array.from(
			{ length: 200 },
			(_, row) => `| run-${row} | ${(row * 37) % 101} ms | target ${row % 7} | settled with ${row * 3} tokens |`,
		).join("\n");
		deepStrictEqual(assessRepetition(varied), { kind: "ok" });
		const prose = Array.from(
			{ length: 120 },
			(_, index) => `Step ${index} reads file number ${index * 13} and records its digest for the audit trail.`,
		).join(" ");
		deepStrictEqual(assessRepetition(prose), { kind: "ok" });
		strictEqual(shouldAssessRepetition(3_999, 0), false);
		strictEqual(shouldAssessRepetition(5_000, 4_500), false);
		strictEqual(shouldAssessRepetition(5_600, 4_500), true);
		const call = (name: string, args: Record<string, unknown>) => ({ type: "toolCall", id: name, name, arguments: args });
		const reads = { content: Array.from({ length: 12 }, (_, index) => call("read", { path: `src/file-${index}.ts` })) };
		deepStrictEqual(assessToolCallFlood(reads, 12), { kind: "ok" }, "distinct parallel reads are not a flood");
		const writes = { content: Array.from({ length: 6 }, () => call("write", { path: "src/format.ts", content: "x" })) };
		deepStrictEqual(assessToolCallFlood(writes, 4), { kind: "ok" }, "only complete calls are judged");
		deepStrictEqual(assessToolCallFlood(writes, 5), { kind: "flooding", toolName: "write", repeats: 5 });
		// Rewrites of one file whose content differs within the first 200 characters are the same loop (bt-39 b).
		const rewrites = {
			content: Array.from({ length: 5 }, (_, index) => call("write", { content: `v${index}`, path: "src/format.ts" })),
		};
		deepStrictEqual(assessToolCallFlood(rewrites, 5), {
			kind: "flooding",
			toolName: "write",
			repeats: 5,
			path: "src/format.ts",
		});
		const hunks = {
			content: Array.from({ length: 6 }, (_, index) => call("edit", { path: "a.ts", oldText: `${index}` })),
		};
		deepStrictEqual(assessToolCallFlood(hunks, 6), { kind: "ok" }, "parallel edits to one file are not a flood");
		// A call still streaming its arguments has none to judge yet (copilot-sdk, row 385).
		const streaming = { content: Array.from({ length: 6 }, () => ({ ...call("read", {}), partialJson: '{"pa' })) };
		deepStrictEqual(assessToolCallFlood(streaming, 6), { kind: "ok" }, "calls whose arguments still stream wait");
	});

	test("reasoning that keeps re-drafting the same short code lines is a loop the sentence check misses (bt-25)", () => {
		// bt-25: 68K characters re-drafting one harness, `class Clock:` 28 times, with most lines still distinct.
		const draft = (round: number) =>
			[
				`Attempt ${round}: maybe the backoff should be computed from attempt ${round * 3} with jitter ${round % 7}.`,
				"from jobq.queue import JobQueue, Job",
				"class Clock:",
				"    def __init__(self, now=0.0):",
				`    # tick ${round} keeps the fake time at ${round * 0.25} seconds for the retry path under test`,
				"        self.now = now",
				`Then the queue would retry job ${round} after ${round * 11} ms, unless the cap of ${round + 4} applies first.`,
				`Wait, that contradicts round ${round - 1}; the delay for attempt ${round} needs re-deriving from the spec once more.`,
			].join("\n");
		const loop = Array.from({ length: 60 }, (_, round) => draft(round)).join("\n\n");
		ok(loop.length >= 24_000, String(loop.length));
		deepStrictEqual(assessRepetition(loop), { kind: "ok" }, "short units under the sentence floor slip past");
		const found = assessDraftLoop(loop);
		strictEqual(found.kind, "repeating");
		// One careful draft, then varied reasoning, is not a loop.
		const once = `${draft(1)}\n${Array.from({ length: 400 }, (_, index) => `Step ${index} checks case ${index * 7} of the retry table.`).join("\n")}`;
		deepStrictEqual(assessDraftLoop(once), { kind: "ok" });
		deepStrictEqual(assessDraftLoop(loop.slice(0, 20_000)), { kind: "ok" }, "short reasoning is not judged");

		// Absolute trigger: reasoning past three quarters of the output cap, about four characters a token.
		strictEqual(thinkingOverrunReason(4 * 12_000, 16_384), null);
		match(
			String(thinkingOverrunReason(4 * 12_300, 16_384)),
			/reasoning reached about 12300 tokens of its 16384-token output limit/u,
		);
		strictEqual(thinkingOverrunReason(4 * 100_000, undefined), null);
	});
});

describe("tool markup reprompt budget", () => {
	test("written-out tool calls are capped only when back to back, and a real call resets the count", () => {
		// Markup, native, markup, native, markup, native, markup: every one is re-prompted.
		let budget = null as ReturnType<typeof claimToolMarkupReprompt>;
		for (let calls = 4; calls < 8; calls++) {
			budget = claimToolMarkupReprompt(budget, "turn-1", calls);
			deepStrictEqual(budget, { turnId: "turn-1", count: 1, toolCallsAt: calls });
		}
		// Back to back with no real call between: re-prompted up to the cap, then the turn ends.
		for (let count = 2; count <= TOOL_MARKUP_REPROMPT_CAP; count++) {
			budget = claimToolMarkupReprompt(budget, "turn-1", 7);
			strictEqual(budget?.count, count);
		}
		strictEqual(claimToolMarkupReprompt(budget, "turn-1", 7), null);
		// A new operator turn starts a fresh budget.
		deepStrictEqual(claimToolMarkupReprompt(budget, "turn-2", 7), { turnId: "turn-2", count: 1, toolCallsAt: 7 });
		// A continuation zeroes the per-run tool count; the rebased budget does not read that as a real call (x2-2).
		const rebased = rebaseToolMarkupReprompt(budget);
		strictEqual(claimToolMarkupReprompt(rebased, "turn-1", 0), null);
		strictEqual(claimToolMarkupReprompt(rebased, "turn-1", 1)?.count, 1);
	});

	test("a reply with no answer and no call is re-prompted like a written-out call, and an answer is not", () => {
		for (const cause of ["reasoning_only", "empty", "finish_without_reply"] as const)
			strictEqual(
				noAnswerReprompt({ kind: "no_answer", cause, toolsRan: 0 })?.noticeKey,
				EMPTY_ANSWER_REPROMPT_NOTICE_KEY,
			);
		strictEqual(
			noAnswerReprompt({ kind: "no_answer", cause: "tool_call_in_reasoning", toolsRan: 0 })?.noticeKey,
			TOOL_MARKUP_REPROMPT_NOTICE_KEY,
		);
		strictEqual(noAnswerReprompt(null), null);
	});

	test("the written-out-call nudge names the calls that already ran this turn, so an applied edit is not redone (SC-1)", () => {
		const ran = [toolCallLabel("edit", { path: "src/x.py" }), toolCallLabel("bash", { command: "pytest -q" })];
		deepStrictEqual(ran, ["edit src/x.py", "bash `pytest -q`"]);
		const reminder =
			noAnswerReprompt({ kind: "no_answer", cause: "tool_call_as_text", toolsRan: 2 }, ran)?.reminder ?? "";
		ok(reminder.includes("edit src/x.py; bash `pytest -q`"), reminder);
		ok(reminder.includes("do not repeat them"), reminder);
		// Nothing ran: the nudge stays as it was, and an empty reply never lists calls.
		ok(
			!(noAnswerReprompt({ kind: "no_answer", cause: "tool_call_as_text", toolsRan: 0 }, [])?.reminder ?? "").includes(
				"already ran",
			),
		);
		ok(
			!(noAnswerReprompt({ kind: "no_answer", cause: "empty", toolsRan: 2 }, ran)?.reminder ?? "").includes("already ran"),
		);
	});
});
