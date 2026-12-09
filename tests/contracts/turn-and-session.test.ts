// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import fs, {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { hostname } from "node:os";
import path, { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionHookEvent } from "@pancode/sdk/extension";
import { DEFAULT_SETTINGS, DEFAULT_WORKING_SET_SETTINGS } from "../../src/core/defaults.js";
import type { DomainContext } from "../../src/core/domain-loader.js";
import { ownerTelemetryContext } from "../../src/core/telemetry/context.js";
import { makeTelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { validPayload } from "../../src/core/telemetry/events.js";
import { createTelemetryHub, telemetryHub } from "../../src/core/telemetry/hub.js";
import { newAttemptId, newCallId } from "../../src/core/telemetry/ids.js";
import { factKnownValue } from "../../src/core/telemetry/known.js";
import {
	telemetryBundlePath,
	telemetryJournalPath,
	telemetryRunsDirectory,
	telemetrySessionDirectory,
} from "../../src/core/telemetry/paths.js";
import { templateToolConstraints, turnScopeGuidance } from "../../src/core/turn-constraints.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { foldWorkingSet } from "../../src/domains/context/working-set/fold.js";
import { resolveRecall, resolveRecallByPath } from "../../src/domains/context/working-set/recall.js";
import { loadPancodeTraces } from "../../src/domains/context/working-set/replay/load-pancode.js";
import { replayTrace } from "../../src/domains/context/working-set/replay/runner.js";
import type { DispatchContract } from "../../src/domains/dispatch/contract.js";
import {
	deferAppend,
	dropDeferredWrite,
	flushDeferredWrite,
	flushDeferredWrites,
} from "../../src/domains/dispatch/deferred-writes.js";
import { createUnbackedWorkerClaimRegistration } from "../../src/domains/dispatch/nudges/dispatch-nudge.js";
import { createExplorationNudgeRegistrations } from "../../src/domains/dispatch/nudges/scout-nudge.js";
import { recoverAbandonedRuns } from "../../src/domains/dispatch/orphan-recovery.js";
import { appendRunFeed, flushRunFeed, readRunFeed, runFeedPath } from "../../src/domains/dispatch/run-feed.js";
import {
	openRunTelemetry,
	sealTerminalRunJournal,
	settleOrphanedRunJournal,
} from "../../src/domains/dispatch/run-telemetry.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import { createExtensionRuntimeHookBridge } from "../../src/domains/extensions/runtime-hook-bridge.js";
import { installExtension, listInstalledExtensions } from "../../src/domains/extensions/state.js";
import type { CompactResult } from "../../src/domains/memory/compaction/types.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { nextFiringId } from "../../src/domains/middleware/fired-record.js";
import { createMiddlewareToolChoiceControl } from "../../src/domains/middleware/tool-choice-control.js";
import type { MiddlewareHookInput } from "../../src/domains/middleware/types.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import type { CompiledSessionPrompt } from "../../src/domains/prompts/compiler.js";
import type { PromptsContract } from "../../src/domains/prompts/contract.js";
import { sessionStartFacts } from "../../src/domains/prompts/extension.js";
import { ContextOverflowError } from "../../src/domains/providers/errors.js";
import type { ProvidersContract, RuntimeDescriptor } from "../../src/domains/providers/index.js";
import {
	createRunEffectsRecorder,
	recordToolExecutionEffects,
	sessionChangesTree,
} from "../../src/domains/safety/run-effects.js";
import type { SessionContract, TurnInput } from "../../src/domains/session/contract.js";
import { isSessionEntry, type SessionEntry } from "../../src/domains/session/entries.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { latestPriorSession } from "../../src/domains/session/history.js";
import {
	appendTurn,
	persistSessionMeta,
	readCurrentEntries,
	resumeSessionState,
	startSession,
} from "../../src/domains/session/manager.js";
import {
	reconcilePendingProtectedArtifacts,
	stagePendingProtectedArtifact,
} from "../../src/domains/session/protected-artifact-journal.js";
import {
	classifyRecoveryFailure,
	DEFAULT_RETRY_SETTINGS,
	isRetryableRecoveryFailure,
	type RecoveryFailureInput,
	type RecoveryFailureKind,
	recoveryAttemptHasOutput,
	recoveryRetryDelayMs,
} from "../../src/domains/session/retry.js";
import { activePath, filterEntriesToActivePath } from "../../src/domains/session/tree/active-path.js";
import { emptyWorkspaceSnapshot } from "../../src/domains/session/workspace/index.js";
import { callSettlementFromMessage } from "../../src/domains/telemetry/call-facts.js";
import { readCallJournal } from "../../src/domains/telemetry/call-journal.js";
import type { TelemetryContract } from "../../src/domains/telemetry/contract.js";
import { createSessionJournals } from "../../src/domains/telemetry/session-journals.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import { openAICompletionsApiProvider } from "../../src/engine/apis/openai-completions.js";
import { LOCAL_CONTEXT_OVERFLOW_PREFIX } from "../../src/engine/apis/output-budget.js";
import { filterAssistantProseStream } from "../../src/engine/assistant-prose-stream.js";
import {
	callReadWidth,
	callRepeatsAsRead,
	createLoopGuardRegistration,
	INTERACTIVE_LOOP_BLOCK_BUDGET,
	INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
} from "../../src/engine/loop-guard.js";
import {
	appendSessionFileEntry,
	CURRENT_SESSION_FORMAT_VERSION,
	createSession,
	cwdHash,
	openSession,
	readSessionFileEntries,
	readSessionMeta,
	resumeSession,
	sessionPaths,
} from "../../src/engine/session.js";
import type { AgentEvent, AgentMessage } from "../../src/engine/types.js";
import { createThrashOutcome } from "../../src/engine/worker-thrash-outcome.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { buildExtensionPromptGate } from "../../src/entry/extension-runtime-hooks.js";
import { liveRecordPath } from "../../src/lib/heartbeat/heartbeat.js";
import { SessionLiveError } from "../../src/lib/heartbeat/live-owner.js";
import type { TurnOutcomeRecord } from "../../src/lib/turn-control/index.js";
import { classifyTurnEnding } from "../../src/session-control/chat-loop/messages.js";
import {
	type CreateChatLoopDeps,
	createChatLoop,
	type PromptSubmitInput,
} from "../../src/session-control/chat-loop.js";
import { subscribeLoopGuardStop } from "../../src/session-control/loop-guard-interrupt.js";
import { createTurnOutcomeCollector } from "../../src/session-control/turn-outcome-collector.js";
import { createTurnRecovery, type TurnRecoveryDeps } from "../../src/session-control/turn-recovery.js";
import {
	type AgentRuntime,
	ContinuationState,
	createTurnState,
	type TurnQueuesState,
} from "../../src/session-control/turn-state.js";
import { FINISH_REPLY_REQUEST, finishTool, type SealedCompletion } from "../../src/tools/finish.js";
import { createRegistry } from "../../src/tools/registry.js";
import { checkTurnStateOwnership } from "../boundaries/check-boundaries.js";
import { syntheticCompactionSummary } from "../harness/compaction-summary.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { loopSafety } from "../harness/loop-guard.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";
import { writeSettledRun } from "../harness/settled-run.js";

describe("turn-outcome-settlement", () => {
	for (const continuation of [false, true])
		it(
			continuation
				? "a collect continuation persists the controller block in its user turn"
				: "a faux tool-free turn writes one outcome after assessment",
			async () => {
				const scratch = await isolatePancodeEnv("pancode-turn-outcome-");
				const block = `[Collected]\n${"result".repeat(2000)}\nlast run's pointer`;
				const settings = structuredClone(DEFAULT_SETTINGS);
				settings.chat.prewarm = false;
				const context = dispatchStubContext({ settings });
				const connection = settings.connections[0];
				ok(connection);
				settings.chat.connection = connection.id;
				settings.chat.model = connection.defaultModel ?? "gpt-4o";
				const entries: SessionEntry[] = [];
				let leaf: string | null = null;
				const session = {
					current: () => ({ id: "outcome-session", cwd: scratch.dir, cwdHash: "outcome-repo" }),
					pendingCreate: () => null,
					tree: () => ({ leafId: leaf }),
					leafId: () => leaf,
					append(turn: TurnInput) {
						const id = continuation ? (turn.id ?? `turn-${entries.length + 1}`) : `turn-${entries.length + 1}`;
						leaf = id;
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
						const row = {
							...entry,
							turnId: `entry-${entries.length + 1}`,
							timestamp: new Date().toISOString(),
						} as SessionEntry;
						entries.push(row);
						return row;
					},
				} as unknown as SessionContract;
				const collector = createTurnOutcomeCollector();
				const middleware = createMiddlewareBundle({
					registrations: [
						collector,
						{
							id: "fixture.completion",
							description: "record a settled completion",
							hooks: ["turn_end"],
							evaluate(input) {
								collector.recordCompletion(input.turnId ?? null, "ok", 0, []);
								return [];
							},
						},
					],
				}).contract;
				const journals = createSessionJournals(pancodeStateDir(), () => {
					throw new Error("fixture journal unavailable");
				});
				const loop = createChatLoop({
					getSettings: () => settings,
					providers: context.getContract("providers") as ProvidersContract,
					knownConnections: () => new Set([connection.id]),
					session,
					readSessionEntries: () => entries,
					middleware,
					turnOutcomeCollector: collector,
					...(continuation
						? {
								turnControl: {
									async run() {
										return { block, runIds: ["run-finished"] };
									},
								} as NonNullable<CreateChatLoopDeps["turnControl"]>,
							}
						: {}),
					telemetry: {
						acquireTelemetrySession: journals.acquire,
					} as unknown as TelemetryContract,
					createAgent: ((options: Parameters<NonNullable<CreateChatLoopDeps["createAgent"]>>[0]) => {
						// The generic dispatch stub omits the API; a journal target needs the scripted protocol (#434).
						Object.assign(options?.initialState?.model ?? {}, { api: "openai-responses" });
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
								async prompt(text: string) {
									if (continuation) ok(text.includes(block), "the agent receives the entire collected block");
									await listener({ type: "agent_start" });
									await listener({ type: "turn_start" });
									const message = {
										role: "assistant",
										content: [{ type: "text", text: "Which approach?" }],
										stopReason: "stop",
										timestamp: Date.now(),
										usage: {
											input: 7,
											output: 5,
											cacheRead: 0,
											cacheWrite: 0,
											totalTokens: 12,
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
				try {
					await loop.submit("Summarize the fixture", { requestContinuation: continuation });
					const journal = await readCallJournal(telemetrySessionDirectory(pancodeStateDir(), "outcome-session"));
					const calls = journal.records.filter(({ record }) => record.k === "call.settled");
					strictEqual(calls.length, 1, JSON.stringify(journal));
					const call = calls[0]?.record;
					ok(call?.k === "call.settled");
					strictEqual(call.data.disposition, "settled");
					deepStrictEqual(call.data.usage?.input, { kind: "measured", value: 7, source: "provider" });
					const assistant = entries.find((entry) => entry.kind === "message" && entry.role === "assistant");
					ok(assistant?.kind === "message");
					strictEqual((assistant.payload as { callId: string }).callId, call.data.callId);
					if (continuation) {
						const user = entries.find((entry) => entry.kind === "message" && entry.role === "user");
						ok(user?.kind === "message");
						ok(JSON.stringify(user.payload).includes("[Collected]"));
						strictEqual((user.payload as { operatorText: string }).operatorText, "Summarize the fixture");
					}
					const rows = entries.filter((entry) => entry.kind === "custom" && entry.customType === "turnOutcome");
					strictEqual(rows.length, 1);
					const row = rows[0];
					ok(row?.kind === "custom");
					const outcome = row.data as TurnOutcomeRecord;
					strictEqual(
						outcome.turnId,
						continuation ? entries.find((entry) => entry.kind === "message" && entry.role === "user")?.turnId : "turn-1",
					);
					strictEqual(outcome.turnIndex, 0);
					strictEqual(row.parentTurnId, "turn-2");
					strictEqual(row.display, false);
					strictEqual(outcome.coordinator.toolCalls, 0);
					const { coordinator } = outcome.tokens;
					deepStrictEqual(
						[coordinator.input, coordinator.output, coordinator.cacheRead, coordinator.total].map(factKnownValue),
						[7, 5, 0, 12],
					);
					strictEqual(coordinator.total.unknownCount, 0);
					strictEqual(outcome.completion.decision, "ok");
					strictEqual(outcome.conversation.clarificationStreak, 1);
				} finally {
					loop.dispose();
					await loop.whenSettled();
					// The writer stays open between calls; the next iteration reuses this session id (#434).
					await journals.closeAll();
					scratch.restore();
				}
			},
		);

	it("the worker honesty rail exempts detached collection but still warns on ordinary turns", async () => {
		const scratch = await isolatePancodeEnv("pancode-collection-rail-");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		const context = dispatchStubContext({ settings });
		const connection = settings.connections[0];
		ok(connection);
		settings.chat.connection = connection.id;
		settings.chat.model = connection.defaultModel ?? "gpt-4o";
		let source: "injected" | "monitor" | "pending" | "ordinary" = "injected";
		const warnings: string[] = [];
		const loop = createChatLoop({
			getSettings: () => settings,
			providers: context.getContract("providers") as ProvidersContract,
			knownConnections: () => new Set([connection.id]),
			middleware: createMiddlewareBundle({ registrations: [createUnbackedWorkerClaimRegistration()] }).contract,
			turnControl: {
				async run() {
					const block = source === "injected" ? "[Collected]\nThe scout found the fixture." : null;
					return { block, runIds: block === null ? [] : ["scout"] };
				},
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
						async prompt() {
							state.tools = [{ name: "dispatch" }] as NonNullable<typeof state.tools>;
							await listener({ type: "agent_start" });
							await listener({ type: "turn_start" });
							if (source === "monitor" || source === "pending") {
								const args = { op: "call", capability: "monitor", args: { mode: "collect", batch_id: "fixture" } };
								await listener({ type: "tool_execution_start", toolName: "gateway", toolCallId: "collect", args });
								await listener({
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
							const message = {
								role: "assistant",
								content: [{ type: "text", text: "The scout found the fixture." }],
								stopReason: "stop",
								timestamp: Date.now(),
							} as AgentMessage;
							state.messages.push(message);
							await listener({ type: "message_end", message });
							await listener({ type: "agent_end", messages: [message] });
						},
					},
				};
			}) as unknown as NonNullable<CreateChatLoopDeps["createAgent"]>,
		});
		loop.onEvent((event) => {
			if (event.type === "notice" && event.text.includes("No dispatch ran this turn")) warnings.push(event.text);
		});
		try {
			for (const mode of ["injected", "monitor", "pending", "ordinary"] as const) {
				source = mode;
				warnings.length = 0;
				await loop.submit("Summarize the fixture.");
				strictEqual(warnings.length, mode === "pending" || mode === "ordinary" ? 1 : 0, mode);
			}
		} finally {
			loop.dispose();
			await loop.whenSettled();
			scratch.restore();
		}
	});

	interface CancelledRun {
		entries: SessionEntry[];
		reservedId: string;
	}

	/** Cancels a turn during turn control, before admission, with the Scout's run settling `sealAfterMs` later. */
	async function cancelBeforeAdmission(sealAfterMs: number, check: (run: CancelledRun) => Promise<void>): Promise<void> {
		const scratch = await isolatePancodeEnv("pancode-turn-outcome-cancel-");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		const context = dispatchStubContext({ settings });
		const connection = settings.connections[0];
		ok(connection);
		settings.chat.connection = connection.id;
		settings.chat.model = connection.defaultModel ?? "gpt-4o";
		const entries: SessionEntry[] = [];
		const session = {
			current: () => ({ id: "outcome-session", cwd: scratch.dir, cwdHash: "outcome-repo" }),
			pendingCreate: () => null,
			tree: () => ({ leafId: null }),
			leafId: () => null,
			appendEntry(entry: Parameters<SessionContract["appendEntry"]>[0]) {
				const row = {
					...entry,
					turnId: `entry-${entries.length + 1}`,
					timestamp: new Date().toISOString(),
				} as SessionEntry;
				entries.push(row);
				return row;
			},
		} as unknown as SessionContract;
		let started: () => void = () => {};
		const runStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		let reservedId = "";
		const loop = createChatLoop({
			outcomeDispatch: { getRun: () => ({ id: "scout-1" }) as unknown as ReturnType<DispatchContract["getRun"]> },
			getSettings: () => settings,
			providers: context.getContract("providers") as ProvidersContract,
			knownConnections: () => new Set([connection.id]),
			session,
			readSessionEntries: () => entries,
			turnControl: {
				async run(input: { userTurnId: string; signal: AbortSignal }) {
					reservedId = input.userTurnId;
					started();
					await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
					return { block: null, runIds: ["scout-1"] };
				},
			} as unknown as NonNullable<CreateChatLoopDeps["turnControl"]>,
			createAgent: ((options: Parameters<NonNullable<CreateChatLoopDeps["createAgent"]>>[0]) => ({
				requestCorrelationId: () => undefined,
				agent: {
					state: { ...options?.initialState, messages: [] as AgentMessage[] },
					subscribe: () => () => {},
					abort() {},
					clearAllQueues() {},
					async prompt() {
						throw new Error("a turn cancelled before admission must not reach the model");
					},
				},
			})) as unknown as NonNullable<CreateChatLoopDeps["createAgent"]>,
		});
		let settlement = Promise.resolve();
		try {
			const submitted = loop.submit("Give me a tour of this codebase.");
			await runStarted;
			loop.cancel();
			const measured = (value: number) => ({ kind: "measured" as const, value, source: "provider" as const });
			settlement = new Promise<void>((resolve) => setTimeout(resolve, sealAfterMs)).then(() =>
				writeSettledRun(pancodeStateDir(), fixtureReceiptDraft(fixtureEnvelope("scout-1")), {
					usage: {
						input: measured(40),
						output: measured(2),
						cacheRead: measured(0),
						cacheWrite: measured(0),
						cacheWrite1h: measured(0),
						reasoning: measured(0),
					},
					totalTokens: measured(42),
					apiCalls: measured(1),
					pricing: { usd: measured(0), pricedBy: "none" },
				}),
			);
			await Promise.all([settlement, submitted.then(() => check({ entries, reservedId }))]);
		} finally {
			loop.dispose();
			await loop.whenSettled();
			// The settled record is readable before its seal finishes; keep the fixture home until the writer closes (#434).
			await settlement.finally(() => scratch.restore());
		}
	}

	const measured = (value: number) => ({
		measured: value,
		estimated: 0,
		unknownCount: 0,
		absentCount: 0,
		coverage: { measured: 1, estimated: 0, unknown: 0 },
	});
	const SCOUT_TOKENS = { input: measured(40), output: measured(2), cacheRead: measured(0), total: measured(42) };

	it("a cancel during turn control before admission still yields one cancelled outcome row", async () => {
		await cancelBeforeAdmission(60, async ({ entries, reservedId }) => {
			const rows = entries.filter((entry) => entry.kind === "custom" && entry.customType === "turnOutcome");
			strictEqual(rows.length, 1);
			const row = rows[0];
			ok(row?.kind === "custom");
			const outcome = row.data as TurnOutcomeRecord;
			strictEqual(outcome.turnId, reservedId);
			strictEqual(outcome.operator.canceled, true);
			strictEqual(outcome.stopReason, "aborted");
			deepStrictEqual(outcome.tokens.workers, SCOUT_TOKENS);
		});
	});

	// The settle wait gives up after 2 s; the Scout seals at 2.5 s, so the count arrives as an amend.
	it("worker tokens that seal after the settle wait amend the cancelled outcome, in the ledger", async () => {
		await cancelBeforeAdmission(2500, async ({ entries, reservedId }) => {
			const outcome = entries.find((entry) => entry.kind === "custom" && entry.customType === "turnOutcome");
			ok(outcome?.kind === "custom");
			// The Scout had not sealed when the outcome was written, so its tokens are an unknown contribution.
			strictEqual((outcome.data as TurnOutcomeRecord).tokens.workers.total.unknownCount, 1);
			const amended = () => entries.find((entry) => entry.kind === "custom" && entry.customType === "turnOutcomeTokens");
			for (let waited = 0; amended() === undefined && waited < 5000; waited += 50) {
				await new Promise<void>((resolve) => setTimeout(resolve, 50));
			}
			const amend = amended();
			ok(amend?.kind === "custom");
			strictEqual(amend.parentTurnId, outcome.parentTurnId);
			strictEqual(amend.display, false);
			const data = amend.data as { turnId: string; workers: unknown };
			strictEqual(data.turnId, reservedId);
			deepStrictEqual(data.workers, SCOUT_TOKENS);
		});
	});

	it("continuation state has one owner: a nudge per prompt, carried or resubmitted once, and no outside writes", () => {
		const continuation = new ContinuationState();
		strictEqual(continuation.request(), true);
		strictEqual(continuation.request(), false, "the prompt's one nudge is spent");
		continuation.carryIntoRun();
		strictEqual(continuation.requested, false);
		strictEqual(continuation.takeInRun(), true);
		strictEqual(continuation.takeInRun(), false);
		continuation.beginPrompt({ requestContinuation: true, yoloContinuation: false });
		strictEqual(continuation.nudgeSpent, true, "a continuation prompt keeps the cap");
		strictEqual(continuation.request("verification"), true, "the verification nudge has its own cap");
		strictEqual(continuation.request("verification"), false);
		strictEqual(continuation.takeRequest(), true);
		continuation.beginPrompt({ requestContinuation: false, yoloContinuation: false });
		strictEqual(continuation.verificationNudgeSpent, false, "an operator prompt resets the verification nudge");
		strictEqual(continuation.request(), true);
		continuation.dropRequest();
		strictEqual(continuation.takeRequest(), false, "a stranded resubmit superseded the request");
		continuation.recordStop({ cause: "retries_exhausted", reason: "provider retries ran out" });
		strictEqual(continuation.countYoloContinuation(), 1);
		continuation.beginPrompt({ requestContinuation: false, yoloContinuation: true });
		strictEqual(continuation.stop, null);
		strictEqual(continuation.yoloContinuations, 1, "a yolo continuation keeps its count");

		// Type-level only, never called: tsc rejects each write the module views and the owner forbid.
		const _forbiddenWrites = (view: TurnQueuesState) => {
			// @ts-expect-error a module's view keeps the fields it only reads readonly
			view.streaming = true;
			// @ts-expect-error the owner is never replaced
			view.continuation = new ContinuationState();
			// @ts-expect-error continuation fields change only through the owner's methods
			view.continuation.requested = true;
		};
		void _forbiddenWrites;

		const module = "src/session-control/turn-queues.ts";
		deepStrictEqual(
			checkTurnStateOwnership(module, "state.continuation.takeRequest();\nif (state.streaming) run();\n"),
			[],
		);
		for (const source of [
			"state.pendingRequestContinuation = false;",
			"state.turnStop = null;",
			"state.yoloContinuations++;",
			"(state as any).continuation = other;",
			'import type { ChatTurnState } from "./turn-state.js";',
		])
			ok(checkTurnStateOwnership(module, source)[0]?.startsWith("rule16:"), source);
		deepStrictEqual(checkTurnStateOwnership("src/acp/server.ts", "active.continuation = null;"), []);
		deepStrictEqual(checkTurnStateOwnership("src/session-control/turn-state.ts", "state.turnStop = null;"), []);
	});

	it("exploration notes settle acted, ignored and moot, and the turn records its read streak (exploration design X4)", async () => {
		const scratch = await isolatePancodeEnv("pancode-exploration-outcome-");
		const sessionId = "x4-exploration";
		const hub = telemetryHub();
		const settled = new Map<string, { surface: string; outcome: string; admittedIn: string | null; fact: unknown }>();
		const fired: Array<{ ruleId: string; firingId?: string }> = [];
		const stops = [
			hub.subscribe("middleware.fired", (payload, ctx) => {
				if (ctx?.sessionId === sessionId) fired.push(payload);
			}),
			hub.subscribe("surface.settled", (payload, ctx) => {
				if (ctx?.sessionId !== sessionId) return;
				ok(validPayload("surface.settled", payload), JSON.stringify(payload));
				ok(!settled.has(payload.firingId), `settled twice: ${payload.firingId}`);
				const { surface, outcome, admittedIn, fact } = payload;
				settled.set(payload.firingId, { surface, outcome, admittedIn, fact });
			}),
		];
		const collector = createTurnOutcomeCollector();
		const detach = collector.attachLedger(
			hub,
			() => sessionId,
			() => new Set(),
		);
		try {
			for (const area of ["alpha", "beta", "gamma"]) {
				mkdirSync(join(scratch.dir, area));
				writeFileSync(join(scratch.dir, area, "notes.md"), "notes\n");
			}
			// An operator scratch root inside the workspace: a write there is no edit either.
			const scratchRoot = join(scratch.dir, "scratch");
			mkdirSync(scratchRoot);
			const middleware = createMiddlewareBundle({
				registrations: [
					collector,
					...createExplorationNudgeRegistrations({
						workspaceRoot: () => scratch.dir,
						readStreak: {
							repeatsAsRead: callRepeatsAsRead,
							readWidth: callReadWidth,
							changesTree: sessionChangesTree(() => ({ safety: { scratchRoots: [scratchRoot] } })),
						},
						readStreakObserver: collector,
					}),
				],
			}).contract;
			const hook = (input: MiddlewareHookInput) => middleware.runHook({ sessionId, ...input });
			const areas = ["alpha", "beta", "gamma"];
			let calls = 0;
			/** One model round: its calls, then the request that carries their results; returns that request's id. */
			const round = (
				tools: ReadonlyArray<{ name: string; args?: Record<string, unknown>; details?: Record<string, unknown> }>,
				turnId = "u1",
			) => {
				for (const tool of tools) {
					calls += 1;
					const toolCallId = `t-${calls}`;
					const toolArgs = tool.args ?? { path: join(scratch.dir, areas[calls % 3] ?? "alpha", "notes.md") };
					hook({ hook: "before_tool", turnId, toolName: tool.name, toolCallId, toolArgs });
					hook({
						hook: "after_tool",
						turnId,
						toolName: tool.name,
						toolCallId,
						toolArgs,
						...(tool.details !== undefined ? { toolResultDetails: tool.details } : {}),
						metadata: { resultKind: "ok", batchSize: tools.length },
					});
				}
				const callId = newCallId();
				collector.requestSent(callId, []);
				return callId;
			};
			const reads = (count: number) => Array.from({ length: count }, () => ({ name: "read" }));
			const firingOf = (ruleId: string, nth = 0) => fired.filter((row) => row.ruleId === ruleId)[nth]?.firingId ?? "";
			// turn_start names its user turn in metadata only, as turn-middleware sends it.
			hook({
				hook: "turn_start",
				metadata: { userTurnId: "u1", turnOrigin: "operator", activeToolNames: "read,edit,tasks,ask_user,dispatch" },
			});
			// Ten reads across three areas draw the scout note; the dispatch the model starts after it acts on it.
			let surveyCarried = "";
			for (let index = 0; index < 4; index += 1) surveyCarried = round(reads(3));
			round([
				{
					name: "dispatch",
					args: { agent: "scout", task: "survey" },
					details: { mode: "parallel", runs: [{ runId: "run-1", agentId: "scout" }] },
				},
			]);
			// The dispatch reset the streak. Twenty-five reads draw the first note; the edit after it acts on it.
			for (let index = 0; index < 5; index += 1) round(reads(5));
			round([{ name: "edit", args: { path: join(scratch.dir, "alpha", "notes.md") } }]);
			// The streak starts again: its first note sees four single-read rounds, which draw the serial-round note. One
			// more single read leaves that open; the next round of two reads acts on it. Ten reads after the ladder note
			// with no decision leave it ignored, at the tenth and not before.
			for (let index = 0; index < 4; index += 1) round(reads(5));
			const ladderCarried = round(reads(5));
			for (let index = 0; index < 5; index += 1) round(reads(1));
			round(reads(2));
			round(reads(2));
			strictEqual(settled.get(firingOf("nudge.read-streak", 1)), undefined, "nine reads after the note");
			round(reads(1));
			strictEqual(settled.get(firingOf("nudge.read-streak", 1))?.outcome, "ignored", "ten reads after the note");
			// Read forty draws the second note. Writes outside the workspace or in a scratch root are not the edit it asks
			// for; the in-run continuation of the same user turn leaves the note open and the turn's measure running, and
			// the turn's end leaves the note moot.
			const lastCarried = round(reads(5));
			round([{ name: "write", args: { path: join(dirname(scratch.dir), "x4-outside.txt"), content: "x" } }]);
			round([{ name: "write", args: { path: join(scratchRoot, "x4-scratch.txt"), content: "x" } }]);
			hook({ hook: "turn_start", metadata: { userTurnId: "u1", requestContinuation: true } });
			strictEqual(settled.get(firingOf("nudge.read-streak", 3)), undefined, "open across the continuation");
			hook({ hook: "turn_end", turnId: "a1", metadata: { userTurnId: "u1" } });

			const outcome = (firingId: string) => settled.get(firingId);
			deepStrictEqual(outcome(firingOf("nudge.scout-survey")), {
				surface: "nudge.scout-survey",
				outcome: "acted",
				admittedIn: surveyCarried,
				fact: { kind: "receipt", ref: "t-13" },
			});
			strictEqual(outcome(firingOf("nudge.read-streak", 0))?.outcome, "acted");
			deepStrictEqual(outcome(firingOf("nudge.read-streak", 0))?.fact, { kind: "receipt", ref: "t-39" });
			deepStrictEqual(outcome(firingOf("nudge.read-streak", 1)), {
				surface: "nudge.read-streak",
				outcome: "ignored",
				admittedIn: ladderCarried,
				fact: { kind: "none" },
			});
			deepStrictEqual(
				outcome(firingOf("nudge.read-streak", 2))?.fact,
				{ kind: "receipt", ref: "t-71" },
				"the round of two reads after a single-read round answers the serial note",
			);
			deepStrictEqual(outcome(firingOf("nudge.read-streak", 3)), {
				surface: "nudge.read-streak",
				outcome: "moot",
				admittedIn: lastCarried,
				fact: { kind: "scope-end" },
			});
			strictEqual(fired.filter((row) => row.ruleId === "nudge.read-streak").length, 4);
			strictEqual(settled.size, 5, "every exploration firing settles once");
			deepStrictEqual(collector.take("u1").exploration, { maxReadStreak: 40, serialRounds: 5, notes: 4 });
			// A message handed to the run mid-turn files its own user turn: the streak and the turn's measure restart there.
			hook({ hook: "turn_start", metadata: { userTurnId: "u5", turnOrigin: "operator" } });
			round(reads(5), "u5");
			round(reads(5), "u5");
			round(reads(3), "u6");
			deepStrictEqual(collector.take("u5", "u6").exploration, { maxReadStreak: 3, serialRounds: 0, notes: 0 });
			// A continuation before any tool call knows its user turn from turn_start alone: a firing its first request
			// carried stays open across it and settles when the turn ends.
			hook({ hook: "turn_start", metadata: { userTurnId: "u7", turnOrigin: "operator" } });
			const opening = nextFiringId();
			hub.emit(
				"middleware.fired",
				{
					firingId: opening,
					hook: "turn_start",
					phase: "sync",
					ruleId: "nudge.x4-opening",
					effects: ["inject_reminder"],
					severity: "info",
					evidence: "count:x4@turn",
				},
				ownerTelemetryContext({ sessionId }),
			);
			collector.requestSent(newCallId(), [opening]);
			hook({ hook: "turn_start", metadata: { userTurnId: "u7", requestContinuation: true } });
			strictEqual(settled.get(opening), undefined, "the continuation did not end u7");
			hook({ hook: "turn_end", turnId: "a7", metadata: { userTurnId: "u7" } });
			strictEqual(settled.get(opening)?.outcome, "ignored");

			// A worker settles its one thrash note itself, under its run: ten reads after the request that carried it.
			const run = { sessionId: "x4-parent", runId: "run-x4", agent: { role: "worker" as const, id: "run-x4" } };
			const workerSettled: unknown[] = [];
			stops.push(
				hub.subscribe("surface.settled", (payload, ctx) => {
					if (ctx?.runId !== run.runId) return;
					ok(validPayload("surface.settled", payload), JSON.stringify(payload));
					workerSettled.push(payload);
				}),
			);
			const thrash = createThrashOutcome({ context: run });
			const thrashFiring = thrash.fire();
			const thrashCarried = newCallId();
			const event = (value: object) => thrash.observe(value as AgentEvent);
			event({
				type: "message_end",
				message: { role: "assistant", callId: thrashCarried, content: [], stopReason: "toolUse" },
			});
			for (let index = 0; index < 10; index += 1) {
				event({ type: "tool_execution_start", toolCallId: `w-${index}`, toolName: "read", args: { path: "a.ts" } });
				event({ type: "tool_execution_end", toolCallId: `w-${index}`, toolName: "read", isError: false });
			}
			thrash.end([]);
			// A request never sent carried the note to no model; a write outside the workspace answers nothing; the edit
			// after it settles the note under its own id, events in the worker's order (effects, then observe).
			const answered = createThrashOutcome({ context: run });
			const effects = createRunEffectsRecorder(scratch.dir, {
				onWorkspaceChange: (toolCallId) => answered.changed(toolCallId),
			});
			const answeredFiring = answered.fire();
			const answeredCarried = newCallId();
			const workerEvent = (value: { type: string } & Record<string, unknown>) => {
				recordToolExecutionEffects(effects, value);
				answered.observe(value as unknown as AgentEvent);
			};
			const message = (callId: string, usage: Record<string, unknown>) => ({
				type: "message_end",
				message: { role: "assistant", callId, content: [], stopReason: "toolUse", usage },
			});
			workerEvent(message(newCallId(), { callInvoked: false }));
			workerEvent(message(answeredCarried, { callInvoked: true }));
			const workerCall = (toolCallId: string, toolName: string, args: Record<string, unknown>) => {
				workerEvent({ type: "tool_execution_start", toolCallId, toolName, args });
				workerEvent({ type: "tool_execution_end", toolCallId, toolName, isError: false, result: { content: [] } });
			};
			workerCall("w-out", "write", { path: join(dirname(scratch.dir), "x4-worker-outside.txt"), content: "x" });
			workerCall("w-edit", "edit", { path: join(scratch.dir, "alpha", "notes.md"), oldText: "notes", newText: "n" });
			workerCall("w-read", "read", { path: join(scratch.dir, "beta", "notes.md") });
			answered.end([]);
			deepStrictEqual(workerSettled, [
				{
					firingId: thrashFiring,
					surface: "worker.thrash",
					admittedIn: thrashCarried,
					outcome: "ignored",
					fact: { kind: "none" },
				},
				{
					firingId: answeredFiring,
					surface: "worker.thrash",
					admittedIn: answeredCarried,
					outcome: "acted",
					fact: { kind: "receipt", ref: "w-edit" },
				},
			]);
		} finally {
			detach();
			for (const stop of stops) stop();
			scratch.restore();
		}
	});

	// `npm test | head` ends 141 once head stops reading; bash returns it ok (326), but it is never a pass.
	it("a check a closed pipe ended with exit 141 settles no pass though its result is not an error", async () => {
		const scratch = await isolatePancodeEnv("pancode-sigpipe-check-");
		try {
			const effects = createRunEffectsRecorder(scratch.dir);
			const args = { command: "npm test | head -5" };
			recordToolExecutionEffects(effects, { type: "tool_execution_start", toolCallId: "pipe", toolName: "bash", args });
			recordToolExecutionEffects(effects, {
				type: "tool_execution_end",
				toolCallId: "pipe",
				toolName: "bash",
				isError: false,
				result: { content: [], details: { outcome: "nonzero", exitCode: 141 } },
			});
			const { checkOutcomes, validationOutcomes } = effects.snapshot();
			deepStrictEqual(
				[...checkOutcomes, ...validationOutcomes].filter(([, passed]) => passed),
				[],
			);
		} finally {
			scratch.restore();
		}
	});
});

describe("turn-recovery-lifecycle", () => {
	function deferred<T>() {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	}

	test("recovery matrix preserves route, output, cancellation and loading policy", async (t) => {
		const cases: Array<{
			name: string;
			input: RecoveryFailureInput;
			kind: RecoveryFailureKind;
			delay?: number;
			maxDelayMs?: number;
			output?: AgentMessage[];
			stopDuringWait?: boolean;
		}> = [
			{
				name: "cancelled loading request",
				input: { runtimeId: "openai", message: "Model is unloaded.", cancelled: true },
				kind: "cancelled",
			},
			{
				name: "LiteLLM pre-output connection",
				input: { runtimeId: "litellm", message: "Connection error." },
				kind: "connection",
				delay: 2000,
			},
			{
				name: "Stop during connection wait",
				input: { runtimeId: "litellm", message: "Connection error." },
				kind: "connection",
				delay: 2000,
				stopDuringWait: true,
			},
			{
				name: "LiteLLM HTTP 503",
				input: { runtimeId: "litellm", message: "503 Service Unavailable", status: 503 },
				kind: "terminal-provider",
			},
			{
				name: "LiteLLM HTTP 429",
				input: { runtimeId: "litellm", message: "429 rate limit", status: 429 },
				kind: "terminal-provider",
			},
			...[
				{ type: "text", text: "partial response" },
				{ type: "thinking", thinking: "partial reasoning" },
				{ type: "toolCall", id: "call", name: "read", arguments: {} },
			].map((block) => ({
				name: `LiteLLM connection after ${block.type}`,
				input: { runtimeId: "litellm", message: "Connection error." },
				kind: "terminal-provider" as const,
				output: [{ role: "assistant", content: [block] }] as AgentMessage[],
			})),
			{
				name: "LiteLLM connection after tool result",
				input: { runtimeId: "litellm", message: "Connection error." },
				kind: "terminal-provider",
				output: [{ role: "toolResult", content: [] }] as unknown as AgentMessage[],
			},
			{
				name: "local loading floor",
				input: { runtimeId: "lmstudio", message: "Model is unloaded." },
				kind: "model-loading",
				delay: 15000,
			},
			{
				name: "loading honors operator cap",
				input: { runtimeId: "ollama", message: "model is loading" },
				kind: "model-loading",
				delay: 5000,
				maxDelayMs: 5000,
			},
			{
				name: "overflow uses compact recovery",
				input: { runtimeId: "litellm", message: "maximum context length exceeded" },
				kind: "context-overflow",
			},
		];
		for (const row of cases)
			await t.test(row.name, async (c) => {
				let now = 0;
				c.mock.timers.enable({ apis: ["setTimeout"] });
				c.mock.method(performance, "now", () => now);
				const signal = new AbortController();
				if (row.input.cancelled) signal.abort();
				const cause = new Error(row.input.message);
				const failure = classifyRecoveryFailure({
					...row.input,
					cause,
					hasAttemptOutput: recoveryAttemptHasOutput(row.output ?? []),
				});
				strictEqual(failure.kind, row.kind);
				strictEqual(failure.cause, cause);
				strictEqual(failure.status, row.input.status);
				strictEqual(isRetryableRecoveryFailure(failure), row.delay !== undefined);
				const settings = { ...DEFAULT_RETRY_SETTINGS, maxRetries: 1, maxDelayMs: row.maxDelayMs ?? 60000 };
				if (row.delay !== undefined) strictEqual(recoveryRetryDelayMs(1, settings, failure), row.delay);
				let continues = 0,
					prompts = 0,
					compactions = 0;
				const statuses: string[] = [];
				const runtime = {
					runtimeId: row.input.runtimeId,
					runtimeResolution: { contextWindowDetails: { effectiveContextWindow: 131072 } },
					agent: {
						state: { messages: [] },
						async continue() {
							continues++;
						},
						async prompt() {
							prompts++;
						},
					},
				} as unknown as AgentRuntime;
				const recovery = createTurnRecovery({
					state: createTurnState(),
					turnSignal: () => signal.signal,
					turnIdentity: () => signal,
					persistence: { appendRetryStatus() {}, wasPersisted: () => true } as unknown as TurnRecoveryDeps["persistence"],
					context: {
						async runAutoCompact() {
							compactions++;
							return true;
						},
					} as unknown as TurnRecoveryDeps["context"],
					retrySettings: () => settings,
					markPersistedUserEcho: async (_text, prompt) => prompt(),
					emitRetryStatus: (status) => {
						statuses.push(status.phase);
					},
					emitFailureMessage() {},
					emitNotice() {},
				});
				try {
					const pending = recovery.runTransientRetryChain(
						runtime,
						"request",
						{ stopReason: "error", errorMessage: row.input.message },
						row.output,
					);
					if (row.stopDuringWait) signal.abort();
					if (row.delay !== undefined) {
						now = row.delay;
						c.mock.timers.tick(row.delay);
					}
					await pending;
					strictEqual(continues, row.delay !== undefined && !row.stopDuringWait ? 1 : 0);
					if (row.stopDuringWait) strictEqual(statuses.filter((phase) => phase === "cancelled").length, 1);
					if (row.kind === "context-overflow") {
						await recovery.runCompactAndRetry(runtime, "request", new ContextOverflowError(row.input.message, cause));
						deepStrictEqual([compactions, prompts], [1, 1]);
					} else deepStrictEqual([compactions, prompts], [0, 0]);
					strictEqual(getEventListeners(signal.signal, "abort").length, 0);
				} finally {
					recovery.cancelRetryCountdown();
				}
			});
	});

	test("socket drops, closed connections and the WebSocket age limit retry; overflow and content filter stay final (PI-1)", () => {
		const cases: Array<[string, RecoveryFailureKind]> = [
			["read ECONNRESET", "transient-provider"],
			["write EPIPE", "transient-provider"],
			["connect ETIMEDOUT 1.2.3.4:443", "transient-provider"],
			["Connection closed.", "transient-provider"],
			['{"type":"error","error":{"type":"api_error","message":"Connection closed."}}', "transient-provider"],
			["Responses websocket connection limit reached", "transient-provider"],
			["websocket_connection_limit_reached", "transient-provider"],
			["connection reset by peer", "transient-provider"],
			["maximum context length exceeded; connection closed", "context-overflow"],
			["provider content filter refused the response (content_filter): Connection closed.", "terminal-provider"],
		];
		for (const [message, kind] of cases)
			strictEqual(classifyRecoveryFailure({ runtimeId: "openai-codex", message }).kind, kind, message);
	});

	test("the overflow notice says PanCode refused when its own guard stopped the request before sending", async () => {
		const notices: string[] = [];
		const runtime = {
			runtimeId: "litellm",
			runtimeResolution: { contextWindowDetails: { effectiveContextWindow: 28000 } },
			agent: { state: { messages: [] }, async continue() {}, async prompt() {} },
		} as unknown as AgentRuntime;
		const recovery = createTurnRecovery({
			state: createTurnState(),
			persistence: { appendRetryStatus() {}, wasPersisted: () => true } as unknown as TurnRecoveryDeps["persistence"],
			context: { runAutoCompact: async () => true } as unknown as TurnRecoveryDeps["context"],
			retrySettings: () => DEFAULT_RETRY_SETTINGS,
			markPersistedUserEcho: async (_text, prompt) => prompt(),
			emitRetryStatus() {},
			emitFailureMessage() {},
			emitNotice: (text) => notices.push(text),
		});
		const local = `${LOCAL_CONTEXT_OVERFLOW_PREFIX}: the request would leave 1 output tokens of a 28000-token window (estimated input 27999), below the usable minimum of 3500.`;
		await recovery.runCompactAndRetry(runtime, "request", new ContextOverflowError(local, new Error(local)));
		await recovery.runCompactAndRetry(runtime, "request", new ContextOverflowError("maximum context length exceeded"));
		ok(notices[0]?.startsWith("[PanCode] PanCode refused this request before sending it"), notices[0]);
		ok(!notices[0]?.includes("Server rejected"), notices[0]);
		ok(notices[1]?.startsWith("[PanCode] Server rejected this request"), notices[1]);
	});

	test("an OAuth rejection refreshes the sent token once, then retries or ends with the login remedy (#427)", async (t) => {
		const rejection = "Your authentication token has expired. Please try refreshing it.";
		// Either a recorded 401 or the body text alone reads as auth, and auth never joins the transient chain.
		for (const status of [401, undefined]) {
			const failure = classifyRecoveryFailure({ runtimeId: "openai-codex", message: rejection, status });
			strictEqual(failure.kind, "auth");
			strictEqual(isRetryableRecoveryFailure(failure), false);
		}
		for (const refreshed of [true, false])
			await t.test(refreshed ? "refresh succeeds" : "refresh fails", async () => {
				const errorMessage = (message: unknown): string | undefined =>
					(message as { errorMessage?: string } | undefined)?.errorMessage;
				const model = { api: "openai-codex-responses", provider: "openai-codex", id: "gpt-6-luna" };
				const failed = {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: rejection,
				} as unknown as AgentMessage;
				const state = { messages: [failed] as AgentMessage[], model };
				const rejectedKeys: Array<string | undefined> = [];
				const statuses: Array<{ phase: string; errorMessage?: string }> = [];
				let continues = 0;
				const runtime = {
					runtimeId: "openai-codex",
					lastProviderStatus: 401,
					lastAuthResolution: { providerId: "openai-codex", source: "stored-oauth", apiKey: "stale" },
					runtimeResolution: { connection: { id: "codex" }, runtime: { id: "openai-codex" } },
					agent: {
						state,
						async continue() {
							continues++;
							state.messages.push({
								role: "assistant",
								content: [{ type: "text", text: "ok" }],
								stopReason: "stop",
							} as AgentMessage);
						},
					},
				} as unknown as AgentRuntime;
				const recovery = createTurnRecovery({
					auth: {
						resolveForConnection: async (_target: unknown, _runtime: unknown, options?: { rejectedApiKey?: string }) => {
							rejectedKeys.push(options?.rejectedApiKey);
							return refreshed
								? { providerId: "openai-codex", available: true, source: "stored-oauth", apiKey: "fresh" }
								: { providerId: "openai-codex", available: false, source: "stored-oauth", detail: "refresh rejected" };
						},
					} as unknown as NonNullable<TurnRecoveryDeps["auth"]>,
					state: createTurnState(),
					persistence: { appendRetryStatus() {}, wasPersisted: () => true } as unknown as TurnRecoveryDeps["persistence"],
					context: {} as TurnRecoveryDeps["context"],
					retrySettings: () => ({ ...DEFAULT_RETRY_SETTINGS, enabled: false }),
					markPersistedUserEcho: async (_text, prompt) => prompt(),
					emitRetryStatus: (status) =>
						statuses.push({ phase: status.phase, ...(status.errorMessage ? { errorMessage: status.errorMessage } : {}) }),
					emitFailureMessage() {},
					emitNotice() {},
				});
				const handled = await recovery.runTransientRetryChain(
					runtime,
					"request",
					{ stopReason: "error", errorMessage: rejection, message: failed },
					[failed],
				);
				strictEqual(handled, true);
				deepStrictEqual(rejectedKeys, ["stale"], "exactly one forced refresh of the token that was sent");
				strictEqual(continues, refreshed ? 1 : 0);
				deepStrictEqual(
					statuses.map((status) => status.phase),
					["retrying", refreshed ? "recovered" : "exhausted"],
				);
				ok(statuses[0]?.errorMessage?.includes("connection 'codex'"), statuses[0]?.errorMessage);
				const tail = state.messages.at(-1);
				if (refreshed) {
					strictEqual(errorMessage(tail), undefined, "the rejected round was pruned before the retry");
					strictEqual(state.messages.length, 1);
				} else {
					const remedy = errorMessage(tail);
					ok(remedy?.includes("connection 'codex'") && remedy.includes("pancode auth login openai-codex"), remedy);
					strictEqual(statuses[1]?.errorMessage, remedy);
					ok(!remedy?.includes("refresh rejected"), "provider refresh diagnostics stay out of the remedy");
				}
			});
	});

	test("a retried request is recorded recovered when it answers, not when the rest of its turn ends (C-26)", async () => {
		const failed = {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage: "Connection error.",
		} as unknown as AgentMessage;
		const answered = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const done = { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } as AgentMessage;
		type Listener = (event: { type: string; message?: AgentMessage }) => unknown;
		type Round = (turn: {
			emit(message: AgentMessage): Promise<void>;
			abort(): void;
			phases(): string[];
		}) => Promise<void>;
		/** One retry chain whose continue() plays one round per call; the rest of a turn runs on inside its continue. */
		const chain = async (...rounds: Round[]) => {
			const state = { messages: [failed] as AgentMessage[] };
			const listeners = new Set<Listener>();
			const statuses: Array<[string, number]> = [];
			const controller = new AbortController();
			const turn = {
				async emit(message: AgentMessage) {
					state.messages.push(message);
					for (const listener of listeners) await listener({ type: "message_end", message });
				},
				abort: () => controller.abort(),
				phases: () => statuses.map(([phase]) => phase),
			};
			const runtime = {
				runtimeId: "litellm",
				runtimeResolution: { connection: { id: "gw" }, runtime: { id: "litellm" } },
				agent: {
					state,
					subscribe(listener: Listener) {
						listeners.add(listener);
						return () => listeners.delete(listener);
					},
					async continue() {
						const round = rounds.shift();
						ok(round, "no more rounds scripted");
						await round(turn);
					},
				},
			} as unknown as AgentRuntime;
			const recovery = createTurnRecovery({
				state: createTurnState(),
				persistence: { appendRetryStatus() {}, wasPersisted: () => true } as unknown as TurnRecoveryDeps["persistence"],
				context: {} as TurnRecoveryDeps["context"],
				retrySettings: () => ({ ...DEFAULT_RETRY_SETTINGS, baseDelayMs: 1, maxDelayMs: 1 }),
				turnSignal: () => controller.signal,
				markPersistedUserEcho: async (_text, prompt) => prompt(),
				emitRetryStatus: (status) => {
					if (status.phase !== "waiting") statuses.push([status.phase, status.attempt]);
				},
				emitFailureMessage() {},
				emitNotice() {},
			});
			const handled = await recovery.runTransientRetryChain(
				runtime,
				"request",
				{ stopReason: "error", errorMessage: "Connection error.", message: failed },
				[failed],
			);
			return { handled, statuses, phases: turn.phases(), listeners: listeners.size, messages: state.messages };
		};
		let atAnswer: string[] = [];
		const answeredThenDone = await chain(async (turn) => {
			await turn.emit(answered);
			atAnswer = turn.phases();
			await turn.emit(done);
		});
		strictEqual(answeredThenDone.handled, true);
		deepStrictEqual(atAnswer, ["scheduled", "retrying", "recovered"]);
		deepStrictEqual(
			answeredThenDone.phases,
			["scheduled", "retrying", "recovered"],
			"a second answer records nothing more",
		);
		strictEqual(answeredThenDone.listeners, 0);
		// A later drop inside the same continue starts its own ladder at its first rung.
		const freshLadder = await chain(
			async (turn) => {
				await turn.emit(answered);
				throw new Error("Connection error.");
			},
			async (turn) => turn.emit(done),
		);
		deepStrictEqual(freshLadder.statuses, [
			["scheduled", 1],
			["retrying", 1],
			["recovered", 1],
			["scheduled", 1],
			["retrying", 1],
			["recovered", 1],
		]);
		strictEqual(freshLadder.listeners, 0);
		// The second continue saw the call the dropped round asked for answered as possibly partly run, under one notice.
		const [asked, result, notice, ...rest] = freshLadder.messages;
		strictEqual(asked, answered);
		ok(result?.role === "toolResult" && result.toolCallId === "call" && result.isError);
		ok(notice?.role === "user" && JSON.stringify(notice.content).includes("may have partly run"));
		deepStrictEqual(rest, [done]);
		// A later failure that may not retry entered no ladder, so nothing is exhausted.
		const laterRefusal = await chain(async (turn) => {
			await turn.emit(answered);
			throw Object.assign(new Error("Bad request."), { status: 400 });
		});
		strictEqual(laterRefusal.handled, true);
		deepStrictEqual(laterRefusal.phases, ["scheduled", "retrying", "recovered"]);
		strictEqual(laterRefusal.listeners, 0);
		// An answer that lands after Esc, /new or /resume belongs to no live turn.
		const lateAnswer = await chain(async (turn) => {
			turn.abort();
			await turn.emit(answered);
		});
		strictEqual(lateAnswer.handled, true);
		deepStrictEqual(lateAnswer.phases, ["scheduled", "retrying"]);
		strictEqual(lateAnswer.listeners, 0);
	});

	test("Stop fences deferred preparation and compaction before model calls or late publication", async (t) => {
		for (const phase of ["prepare", "compaction"] as const)
			for (const navigate of [false, true]) {
				await t.test(`${phase}: Stop${navigate ? " then new session" : " alone"}`, async () => {
					const scratch = await isolatePancodeEnv("pancode-recovery-lifecycle-");
					const settings = structuredClone(DEFAULT_SETTINGS);
					settings.chat.prewarm = false;
					settings.chat.thinkingLevel = "off";
					settings.context.workingSet.enabled = false;
					const context = dispatchStubContext({ settings });
					const connection = settings.connections[0];
					ok(connection);
					settings.chat.connection = connection.id;
					settings.chat.model = connection.defaultModel ?? "gpt-4o";
					process.env.PANCODE_FORCE_COMPACT = phase === "compaction" ? "1" : "0";
					const session = createSessionBundle(context).contract;
					session.create({ cwd: scratch.dir, connection: connection.id, model: settings.chat.model });
					const entered = deferred<void>();
					const prepared = deferred<CompiledSessionPrompt>();
					const compacted = deferred<CompactResult>();
					let compactionSignal: AbortSignal | undefined;
					let modelCalls = 0;
					let publishedReductions = 0;
					context.bus.subscribe("context.pruned", () => {
						publishedReductions++;
					});
					const loop = createChatLoop({
						getSettings: () => settings,
						providers: context.getContract("providers") as ProvidersContract,
						knownConnections: () => new Set([connection.id]),
						session,
						bus: context.bus,
						readSessionEntries: () => session.readEntries(),
						createAgent: (options) =>
							createEngineAgent({
								...options,
								streamFn: () => {
									modelCalls++;
									throw new Error("unexpected model call");
								},
							}),
						...(phase === "prepare"
							? {
									prompts: {
										inputEpoch: () => "fixture",
										compileSessionPrompt: () => {
											entered.resolve();
											return prepared.promise;
										},
									} as unknown as PromptsContract,
								}
							: {
									autoCompact: async (_instructions, _trigger, budget) => {
										compactionSignal = budget?.signal;
										entered.resolve();
										const result = await compacted.promise;
										// The production flow checks the signal before it saves, so it never hands back an unsaved summary.
										budget?.signal?.throwIfAborted();
										return result;
									},
								}),
					});
					try {
						const submitting = loop.submit("deferred synthetic request");
						await entered.promise;
						strictEqual(modelCalls, 0);
						loop.cancel();
						if (phase === "compaction") strictEqual(compactionSignal?.aborted, true);
						if (navigate) {
							session.create({ cwd: scratch.dir, connection: connection.id, model: settings.chat.model });
							loop.resetForSession(null);
						}
						const currentId = session.current()?.id;
						const before = JSON.stringify(session.readEntries());
						prepared.resolve({
							systemPrompt: "late prepared prompt",
							systemPromptHash: "late-hash",
							tokenEstimate: 3,
							sections: [],
							fragmentManifest: [],
						});
						compacted.resolve({
							summary: syntheticCompactionSummary("late checkpoint"),
							tokensBefore: 10000,
							firstKeptEntryIndex: 0,
							firstKeptTurnId: null,
							messagesSummarized: 1,
							conversationMessagesSummarized: 1,
							isSplitTurn: false,
						});
						await submitting;
						strictEqual(modelCalls, 0);
						strictEqual(session.current()?.id, currentId);
						strictEqual(publishedReductions, 0);
						ok(!JSON.stringify(session.readEntries()).includes("late-hash"));
						strictEqual(
							session.readEntries().some((entry) => entry.kind === "compactionSummary"),
							false,
						);
						if (navigate) strictEqual(JSON.stringify(session.readEntries()), before);
					} finally {
						loop.dispose();
						await session.close();
						context.bus.clear();
						scratch.restore();
					}
				});
			}
	});
});

describe("turn-scope-shell-note", () => {
	test("a narrowed scope that keeps bash beside the file tools says what the file tools are for", () => {
		const guidance = turnScopeGuidance(
			templateToolConstraints({ name: "desk:advance", allowedTools: ["read", "grep", "find", "ls", "bash", "write"] }),
		);
		ok(
			guidance.includes(
				"bash is admitted for the commands this task runs; use read and grep for files and find/ls through gateway for listings, not shell commands.",
			),
			guidance,
		);
		strictEqual(
			turnScopeGuidance(templateToolConstraints({ name: "x", allowedTools: ["bash", "write"] })).includes("admitted for"),
			false,
		);
	});
});

describe("continuation-last-tool-call", () => {
	const SECRET = "sk-ant-api03-continuationfixture0123456789abcdefghijklmnop";

	/**
	 * A yolo turn the tool budget stopped after a failed bash call, through the real chat loop and turn runtime. With
	 * `declared`, the same turn also calls `finish` alone while a required tool is still pending, and the fixture records
	 * the turn runtime's finishTurn decision. With `handover`, an operator message is queued when that declared turn
	 * finishes and carries the run into a second, undeclared turn that ends with a required tool still pending. With `bare`,
	 * the yolo continuation that follows offers the turn runtime's beforeToolCall finish calls with no reply text, before
	 * and after an operator message is handed into it, and the last one runs and declares. With `rounds`, two yolo
	 * continuations of that prompt each run a tool and end undeclared; the first crosses the budget again.
	 */
	async function stoppedTurn(
		dir: string,
		mode: "undeclared" | "declared" | "handover" | "bare" | "rounds" | "narrated" | "continued",
	) {
		const declared = mode === "declared" || mode === "handover";
		const headless = mode === "rounds" || mode === "narrated" || mode === "continued";
		const journals = createSessionJournals(pancodeStateDir(), () => {
			throw new Error("fixture journal unavailable");
		});
		let queued = false;
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		const context = dispatchStubContext({ settings });
		const connection = settings.connections[0];
		ok(connection);
		settings.chat.connection = connection.id;
		settings.chat.model = connection.defaultModel ?? "gpt-4o";
		const entries: SessionEntry[] = [];
		let leaf: string | null = null;
		const session = {
			current: () => ({ id: "continuation-session", cwd: dir, cwdHash: "continuation-repo" }),
			tree: () => ({ leafId: leaf }),
			pendingCreate: () => null,
			leafId: () => leaf,
			append(turn: TurnInput) {
				const id = turn.id ?? `turn-${entries.length + 1}`;
				leaf = id;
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
				const row = {
					...entry,
					turnId: `entry-${entries.length + 1}`,
					timestamp: new Date().toISOString(),
				} as SessionEntry;
				entries.push(row);
				return row;
			},
		} as unknown as SessionContract;
		const submitted: PromptSubmitInput[] = [];
		const decisions: unknown[] = [];
		const gates: string[] = [];
		const toolChoice = createMiddlewareToolChoiceControl();
		const toolRegistry = createRegistry({ safety: createWorkerSafety() });
		toolRegistry.register(finishTool);
		let prompts = 0;
		const loop = createChatLoop({
			middlewareToolChoice: toolChoice,
			toolRegistry,
			// FX-41's shared finish round needs a chain nobody watches; an operator's chain in a session is attended (CLI-P46).
			...(headless ? { headless: true } : {}),
			telemetry: { acquireTelemetrySession: journals.acquire } as unknown as TelemetryContract,
			getSettings: () => settings,
			getAutonomy: () => "yolo",
			providers: context.getContract("providers") as ProvidersContract,
			knownConnections: () => new Set([connection.id]),
			session,
			bus: context.bus,
			readSessionEntries: () => entries,
			promptSubmit: async (input) => {
				submitted.push(input);
				return { kind: "pass", text: input.text };
			},
			createAgent: ((agentOptions: Parameters<NonNullable<CreateChatLoopDeps["createAgent"]>>[0]) => {
				let listener: (event: AgentEvent) => unknown = () => {};
				const state = { ...agentOptions?.initialState, messages: [] as AgentMessage[] };
				// Execute a bare finish call through the real beforeToolCall + finish.run seam and emit its tool events.
				const gate = async (call: { type: "toolCall"; id: string; name: string; arguments: unknown }) => {
					const assistantMessage = {
						role: "assistant",
						content: [{ type: "thinking", thinking: "done" }, call],
						stopReason: "toolUse",
						timestamp: Date.now(),
					} as unknown as AgentMessage;
					state.messages.push(assistantMessage);
					const beforeToolCall = (
						agentOptions as unknown as {
							beforeToolCall?: (context: {
								assistantMessage: unknown;
								toolCall: unknown;
							}) => Promise<{ reason?: string } | undefined>;
						}
					).beforeToolCall;
					const blocked = await beforeToolCall?.({ assistantMessage, toolCall: call });
					if (blocked?.reason) {
						gates.push(blocked.reason);
						return;
					}
					const tool = state.tools?.find((candidate) => candidate.name === call.name);
					if (!tool) {
						gates.push("ran");
						return;
					}
					await listener({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
					const result = await tool.execute(call.id, call.arguments as Record<string, unknown>);
					const isError = (result as { isError?: boolean }).isError === true;
					await listener({
						type: "tool_execution_end",
						toolCallId: call.id,
						toolName: call.name,
						result,
						isError,
					} as unknown as AgentEvent);
					await push({
						...result,
						role: "toolResult",
						toolName: call.name,
						toolCallId: call.id,
						isError,
						timestamp: Date.now(),
					} as AgentMessage);
					const text = result.content.find((block) => block.type === "text")?.text ?? "";
					gates.push(text);
				};
				const push = async (message: AgentMessage) => {
					state.messages.push(message);
					await listener({ type: "message_end", message } as AgentEvent);
				};
				const agent = {
					state,
					subscribe: (next: typeof listener) => {
						listener = next;
						return () => {};
					},
					abort() {},
					clearAllQueues() {},
					hasQueuedMessages: () => queued,
					async continue() {
						throw new Error("the fixture never retries");
					},
					async prompt(input?: unknown) {
						prompts++;
						await listener({ type: "agent_start" });
						await listener({ type: "turn_start" });
						if (prompts === 2 && mode === "continued") {
							// Pi settles the submitted continuation prompt as a user message before the first round.
							const text = typeof input === "string" ? input : "";
							await push({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as AgentMessage);
							await gate({ type: "toolCall", id: "call-c", name: "finish", arguments: { state: "done" } });
						}
						if (prompts === 1) {
							// The stopped turn's last call: a failed bash run whose args carry a secret and a long string.
							await push({
								role: "assistant",
								content: [
									{
										type: "toolCall",
										id: "call-1",
										name: "bash",
										arguments: { command: `curl -H 'x-api-key: ${SECRET}' https://example.invalid`, note: "n".repeat(900) },
									},
								],
								stopReason: "toolUse",
								timestamp: Date.now(),
							} as unknown as AgentMessage);
							await push({
								role: "toolResult",
								toolCallId: "call-1",
								toolName: "bash",
								content: [{ type: "text", text: "exit 22" }],
								isError: true,
								timestamp: Date.now(),
							} as unknown as AgentMessage);
							context.bus.emit("safety.tool_budget_exceeded", {
								tool: "bash",
								callsThisTurn: 60,
								softBudget: 60,
								hardCeiling: 75,
								interrupted: false,
								at: Date.now(),
							});
							if (mode === "narrated") {
								// Narration beside a work call is never the headless answer, so it is no reply (CLI-P49).
								await push({
									role: "assistant",
									content: [
										{ type: "text", text: "Let me read package.json." },
										{ type: "toolCall", id: "call-r", name: "read", arguments: { path: "package.json" } },
									],
									stopReason: "toolUse",
									timestamp: Date.now(),
								} as unknown as AgentMessage);
								await gate({ type: "toolCall", id: "call-n", name: "finish", arguments: { state: "done" } });
							}
							if (mode === "continued")
								await push({
									role: "assistant",
									content: [{ type: "text", text: "The CI run is still red." }],
									stopReason: "stop",
									timestamp: Date.now(),
								} as unknown as AgentMessage);
						}
						if (prompts === 1 && declared) {
							// A middleware required verify; the provider fell back to auto and the model called finish alone.
							toolChoice.apply([{ kind: "require_tool", toolName: "verify" }]);
							const message = {
								role: "assistant",
								content: [{ type: "toolCall", id: "call-f", name: "finish", arguments: { state: "partly_done" } }],
								stopReason: "toolUse",
								toolRounds: [{ kind: "required", toolName: "verify", choice: "auto" }],
								timestamp: Date.now(),
							} as unknown as AgentMessage;
							await push(message);
							const completion = { state: "partly_done", limitations: [], unverified: [] };
							const result = { content: [{ type: "text", text: "declared" }], details: { completion }, terminate: true };
							await listener({ type: "tool_execution_start", toolCallId: "call-f", toolName: "finish", args: completion });
							await listener({
								type: "tool_execution_end",
								toolCallId: "call-f",
								toolName: "finish",
								result,
								isError: false,
							} as unknown as AgentEvent);
							queued = mode === "handover";
							decisions.push(await agent.finishTurn?.({ message, toolResults: [] }));
							if (mode === "handover") {
								// The engine carries the run on with the queued message: a new turn that declares nothing.
								queued = false;
								await listener({ type: "turn_start" });
								await push({
									role: "user",
									content: [{ type: "text", text: "also update the notes" }],
									timestamp: Date.now(),
								} as AgentMessage);
								toolChoice.apply([{ kind: "require_tool", toolName: "verify" }]);
								const next = {
									role: "assistant",
									content: [{ type: "text", text: "Updated." }],
									stopReason: "stop",
									toolRounds: [{ kind: "required", toolName: "verify", choice: "auto" }],
									timestamp: Date.now(),
								} as unknown as AgentMessage;
								await push(next);
								decisions.push(await agent.finishTurn?.({ message: next, toolResults: [] }));
								await listener({ type: "agent_end", messages: [next] });
								return;
							}
							await listener({ type: "agent_end", messages: [message] });
							return;
						}
						if (prompts === 2 && mode === "bare") {
							const text = typeof input === "string" ? input : "";
							await push({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as AgentMessage);
							const finish = { type: "toolCall" as const, id: "call-b", name: "finish", arguments: { state: "done" } };
							// Bare finish records its declaration and asks for the reply, an ordinary row (never protocolRetry).
							await gate({ ...finish, id: "call-r" });
							// An operator message handed into the run starts a new user turn; a bare finish there asks again.
							await push({
								role: "user",
								content: [{ type: "text", text: "what changed?" }],
								timestamp: Date.now(),
							} as AgentMessage);
							await gate({ ...finish, id: "call-g" });
							await gate(finish);
							// #316: the reply that follows ends the turn on the declaration already recorded.
							const reply = {
								role: "assistant",
								content: [{ type: "text", text: "Nothing changed: CI is green." }],
								stopReason: "stop",
								timestamp: Date.now(),
							} as AgentMessage;
							await push(reply);
							decisions.push(await agent.finishTurn?.({ message: reply, toolResults: [] }));
							await listener({ type: "agent_end", messages: state.messages });
							return;
						}
						if (mode === "rounds" && (prompts === 2 || prompts === 3)) {
							// An unattended continuation that did work and ended without declaring: the finish round's case.
							(state as { tools?: Array<{ name: string }> }).tools = [{ name: "finish" }];
							const args = { command: "true" };
							await listener({ type: "tool_execution_start", toolCallId: `call-${prompts}`, toolName: "bash", args });
							await listener({
								type: "tool_execution_end",
								toolCallId: `call-${prompts}`,
								toolName: "bash",
								result: { content: [{ type: "text", text: "ok" }] },
								isError: false,
							} as unknown as AgentEvent);
							const reply = {
								role: "assistant",
								content: [{ type: "text", text: "Still going." }],
								stopReason: "stop",
								timestamp: Date.now(),
							} as AgentMessage;
							await push(reply);
							decisions.push(await agent.finishTurn?.({ message: reply, toolResults: [] }));
							if (prompts === 2)
								context.bus.emit("safety.tool_budget_exceeded", {
									tool: "bash",
									callsThisTurn: 60,
									softBudget: 60,
									hardCeiling: 75,
									interrupted: false,
									at: Date.now(),
								});
							await listener({ type: "agent_end", messages: [reply] });
							return;
						}
						const message = {
							role: "assistant",
							content: [{ type: "text", text: "fixture reply" }],
							stopReason: "stop",
							timestamp: Date.now(),
						} as AgentMessage;
						await push(message);
						await listener({ type: "agent_end", messages: [message] });
					},
				} as {
					state: typeof state;
					finishTurn?: (turn: { message: AgentMessage; toolResults: AgentMessage[] }) => Promise<unknown>;
				} & Record<string, unknown>;
				return { requestCorrelationId: () => undefined, agent };
			}) as unknown as NonNullable<CreateChatLoopDeps["createAgent"]>,
		});
		let sealed: SealedCompletion | null = null;
		const turns: Array<{ bareFinishRefusals?: number }> = [];
		const unsubscribe = telemetryHub().subscribe("turn.settled", (payload: unknown) => {
			turns.push(payload as { bareFinishRefusals?: number });
		});
		try {
			await loop.submit("poll CI until green");
			await loop.whenSettled();
			sealed = loop.lastTurnCompletion?.() ?? null;
		} finally {
			loop.dispose();
			await loop.whenSettled();
			unsubscribe();
			await journals.flush();
		}
		return { submitted, decisions, entries, gates, sealed, turns };
	}

	test("a continuation's prompt_submit names the last tool call; an operator prompt does not", async (t) => {
		const scratch = await isolatePancodeEnv("pancode-continuation-call-");
		t.after(() => scratch.restore());
		const { submitted } = await stoppedTurn(scratch.dir, "undeclared");

		strictEqual(submitted.length, 2);
		const [operator, continuation] = submitted;
		strictEqual(operator?.origin.origin, "operator");
		strictEqual(operator?.origin.lastToolCall, undefined);
		strictEqual(continuation?.origin.origin, "continuation");
		const call = continuation?.origin.lastToolCall;
		ok(call);
		strictEqual(call.tool, "bash");
		strictEqual(call.outcome, "error");
		const command = String(call.args?.command);
		ok(!command.includes(SECRET), command);
		ok(command.startsWith("curl -H"), command);
		strictEqual(call.args?.note, `${"n".repeat(400)}… (900 chars)`);

		// The extension prompt gate passes the call on; its arguments cross only under tool-args.
		const source = path.join(scratch.dir, "source");
		const workspace = path.join(scratch.dir, "workspace");
		mkdirSync(source);
		mkdirSync(workspace);
		const events: ExtensionHookEvent[] = [];
		const bridge = createExtensionRuntimeHookBridge();
		bridge.bind({
			hook: async (_id, event) => {
				events.push(event);
				return { kind: "ok", effects: [] };
			},
			notify: () => {},
		});
		for (const [id, access] of [
			["desk", []],
			["ledger", ["tool-args"]],
		] as const) {
			const dir = path.join(source, id);
			mkdirSync(dir);
			writeFileSync(
				path.join(dir, "pancode-extension.json"),
				JSON.stringify({
					id,
					name: id,
					version: "1.0.0",
					description: "Reads why a continuation started",
					runtime: {
						api: 2,
						entrypoint: "extension.mjs",
						access,
						hooks: [{ on: "prompt_submit", timeoutMs: 1000, onTimeout: "pass", onError: "pass" }],
					},
				}),
			);
			writeFileSync(path.join(dir, "extension.mjs"), "export default () => {};\n");
			ok(installExtension(dir, { cwd: workspace, scope: "user" }).extension?.loadable);
		}
		const gate = buildExtensionPromptGate(listInstalledExtensions(readServedPlugins, workspace, { all: true }), bridge, {
			generation: 1,
			recordReceipt: () => {},
		});
		ok(continuation);
		await gate.run(continuation.typed, true, continuation.origin);
		const { args: _args, ...withoutArgs } = call;
		const byAccess = events.map((event) => (event as { lastToolCall?: { args?: unknown } }).lastToolCall);
		strictEqual(byAccess.length, 2);
		deepStrictEqual(
			byAccess.find((entry) => entry?.args === undefined),
			withoutArgs,
		);
		deepStrictEqual(
			byAccess.find((entry) => entry?.args !== undefined),
			call,
		);
		ok(events.every((event) => event.point === "prompt_submit" && event.origin === "continuation"));
		events.length = 0;
		await gate.run(operator?.typed ?? "", true, operator?.origin);
		ok(events.every((event) => event.point === "prompt_submit" && !("lastToolCall" in event)));
	});

	test("a turn declared through finish is never continued: no required-tool round, no yolo continuation (FX-38)", async (t) => {
		const scratch = await isolatePancodeEnv("pancode-continuation-declared-");
		t.after(() => scratch.restore());
		const { submitted, decisions } = await stoppedTurn(scratch.dir, "declared");
		// The pending require_tool asked for no further request, and the tool budget it crossed resubmitted nothing.
		deepStrictEqual(decisions, [undefined]);
		strictEqual(submitted.length, 1);
		strictEqual(submitted[0]?.origin.origin, "operator");

		// A queued operator message carries the run past the declared turn: that turn still settles (its terminal row is
		// written before the handed-over message), and the declaration does not outlive it, so the undeclared next turn
		// still takes its required-tool round.
		const handover = await stoppedTurn(scratch.dir, "handover");
		deepStrictEqual(handover.decisions, [undefined, { action: "continue" }]);
		const rowOf = (match: (payload: Record<string, unknown>) => boolean) =>
			handover.entries.findIndex(
				(entry) => entry.kind === "message" && match((entry as { payload: Record<string, unknown> }).payload ?? {}),
			);
		const terminal = rowOf((payload) => payload.terminalToolResult === true && payload.toolCallId === "call-f");
		const followUp = rowOf((payload) => payload.text === "also update the notes");
		ok(terminal >= 0 && followUp > terminal, `terminal row ${terminal}, follow-up row ${followUp}`);
	});

	test("a bare finish records its declaration and asks for the reply, counted on turn.settled; the reply ends the turn declared (#316)", async (t) => {
		const scratch = await isolatePancodeEnv("pancode-continuation-bare-");
		t.after(() => scratch.restore());
		const { submitted, decisions, gates, sealed, entries, turns } = await stoppedTurn(scratch.dir, "bare");
		strictEqual(submitted[1]?.origin.origin, "continuation");
		const asked = `completion declared: done\n${FINISH_REPLY_REQUEST}\n`;
		deepStrictEqual(gates, [asked, asked, asked]);
		// CLI-P50: every bare finish journals on the turn.settled of the run that made them, keyed like the run's calls.
		deepStrictEqual(
			turns.map((turn) => turn.bareFinishRefusals ?? 0),
			[0, 3],
			JSON.stringify(turns),
		);
		// The first call was not wasted: the turn is declared, and the reply after it asks for no further round.
		strictEqual(sealed?.declared, true);
		strictEqual(sealed?.claimed, "done");
		deepStrictEqual(decisions, [undefined]);
		strictEqual(submitted.length, 2);
		// Bare finishes are ordinary rows, never hidden as protocolRetry.
		const retries = entries.flatMap((entry) => {
			const payload = (entry as { payload?: { toolCallId?: string; protocolRetry?: boolean } }).payload;
			return entry.kind === "message" && entry.role === "tool_result" && payload?.protocolRetry === true
				? [payload.toolCallId]
				: [];
		});
		deepStrictEqual(retries, []);
	});

	test("repeated bare finish with reworded summaries ends undeclared on abort within the repeat-detector bound (attended and headless)", async (t) => {
		for (const headless of [false, true] as const) {
			const scratch = await isolatePancodeEnv(`pancode-bare-finish-bound-${headless ? "headless" : "attended"}-`);
			const faux = registerEngineFauxProvider({
				api: `bare-finish-bound-${headless ? "headless" : "attended"}`,
				models: [{ id: "chat" }],
				tokensPerSecond: 0,
			});
			try {
				const journals = createSessionJournals(pancodeStateDir(), () => {
					throw new Error("fixture journal unavailable");
				});
				const entries: SessionEntry[] = [];
				let leaf: string | null = null;
				const session = {
					current: () => ({ id: `bare-finish-${headless ? "h" : "a"}`, cwd: scratch.dir, cwdHash: "bare-finish-repo" }),
					tree: () => ({ leafId: leaf }),
					pendingCreate: () => null,
					leafId: () => leaf,
					append(turn: TurnInput) {
						const id = turn.id ?? `turn-${entries.length + 1}`;
						leaf = id;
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
						const row = {
							...entry,
							turnId: `entry-${entries.length + 1}`,
							timestamp: new Date().toISOString(),
						} as SessionEntry;
						entries.push(row);
						return row;
					},
				} as unknown as SessionContract;

				let requests = 0;
				const finish = (index: number) => ({
					type: "toolCall" as const,
					id: `fin-${index}`,
					name: "finish",
					arguments: { state: "partly_done", unverified: [`reworded summary ${index}`] },
				});
				faux.setResponses(
					Array.from({ length: 20 }, () => () => fauxAssistantMessage(finish(++requests), { stopReason: "toolUse" })),
				);

				const capabilities = { chat: true, tools: true, reasoning: false, contextWindow: 131072, maxTokens: 8192 };
				const runtime = {
					id: "fixture",
					displayName: "Fixture",
					kind: "http",
					tier: "cloud",
					apiFamily: "openai-completions",
					auth: "none",
					defaultCapabilities: capabilities,
					synthesizeModel: (_target: unknown, id: string) => faux.getModel(id),
				} as unknown as RuntimeDescriptor;
				const connection = {
					id: "chat-target",
					runtime: "fixture",
					url: "https://chat.invalid/v1",
					defaultModel: "chat",
					capabilities: { contextWindow: 131072 },
				};
				const providers = {
					list: () => [
						{
							connection,
							runtime,
							available: true,
							capabilities,
							discoveredModels: ["chat"],
							discoveredModelsSource: "probe",
							probeCapabilities: null,
						},
					],
					getConnection: () => connection,
					getRuntime: () => runtime,
					getDetectedReasoning: () => false,
				} as unknown as ProvidersContract;
				const settings = structuredClone(DEFAULT_SETTINGS);
				settings.chat.connection = connection.id;
				settings.chat.model = "chat";
				settings.chat.thinkingLevel = "off";
				settings.chat.prewarm = false;

				const bus = createTelemetryHub();
				const guard = createLoopGuardRegistration({
					safety: loopSafety(),
					bus,
					turnBlockBudget: INTERACTIVE_LOOP_BLOCK_BUDGET,
					sameCallBlockLimit: INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
					turnSynthesisLockout: true,
				});
				const middleware = createMiddlewareBundle({ registrations: [guard] }).contract;
				const toolRegistry = createRegistry({ safety: createWorkerSafety(), middleware });
				toolRegistry.register(finishTool);

				const settledTurns: Array<{
					bareFinishRefusals?: number;
					noAnswer?: string;
					terminal?: { cause?: string };
				}> = [];
				const unsub = telemetryHub().subscribe("turn.settled", (payload: unknown) => {
					settledTurns.push(payload as { bareFinishRefusals?: number; noAnswer?: string; terminal?: { cause?: string } });
				});
				let finalMessages: AgentMessage[] = [];
				const loop = createChatLoop({
					...(headless ? { headless: true } : {}),
					getSettings: () => settings,
					providers,
					knownConnections: () => new Set([connection.id]),
					session,
					bus,
					readSessionEntries: () => entries,
					toolRegistry,
					middleware,
					telemetry: { acquireTelemetrySession: journals.acquire } as unknown as TelemetryContract,
					createAgent: (options) => createEngineAgent(options),
					prompts: {
						inputEpoch: () => 0,
						compileSessionPrompt: async () => ({
							systemPrompt: "fixture prompt",
							systemPromptHash: "fixture",
							tokenEstimate: 1,
							sections: [],
							fragmentManifest: [],
						}),
					} as unknown as PromptsContract,
				});
				const unsubStop = subscribeLoopGuardStop(bus, loop);
				loop.onEvent((event) => {
					if (event.type === "agent_end") finalMessages = [...event.messages];
				});
				try {
					await loop.submit("finish without replying");
					await loop.whenSettled();
					// Exact repeat-detector bound: 2 bare finishes that ask for the reply + 2 repeat blocks (entering synthesis
					// lockout) + 2 lockout denials + 1 backstop stop = 7 requests, never the 60-call budget.
					strictEqual(requests, 7, `headless=${headless}: expected 7 requests, got ${requests}`);
					// #316: the backstop cancelled the run before any reply, so no pending claim is sealed.
					strictEqual(loop.lastTurnCompletion?.()?.declared, false, `headless=${headless}`);
					strictEqual(settledTurns.at(-1)?.bareFinishRefusals, 2, `headless=${headless}: ${JSON.stringify(settledTurns)}`);
					strictEqual(settledTurns.at(-1)?.terminal?.cause, "loop_guard", `headless=${headless}`);
					// The last model response before the backstop abort classifies as finish_without_reply.
					deepStrictEqual(
						classifyTurnEnding(finalMessages.slice(0, -1)),
						{ kind: "no_answer", cause: "finish_without_reply", toolsRan: 0 },
						`headless=${headless}`,
					);
					// Bare finishes are visible rows, never marked protocolRetry.
					const retries = entries.filter(
						(entry) =>
							entry.kind === "message" &&
							entry.role === "tool_result" &&
							(entry as { payload?: { protocolRetry?: boolean } }).payload?.protocolRetry === true,
					);
					deepStrictEqual(retries, [], `headless=${headless}`);

					// A fresh turn cannot inherit the cancelled declaration. A fresh finish seals the same claim
					// in one request beside a reply, or two with the reply following the tool result.
					const reply = { type: "text" as const, text: "The checks are still outstanding." };
					for (const [responses, claimed] of [
						[[fauxAssistantMessage(reply)], null],
						[[fauxAssistantMessage([reply, finish(21)], { stopReason: "toolUse" })], "partly_done"],
						[[fauxAssistantMessage(finish(22), { stopReason: "toolUse" }), fauxAssistantMessage(reply)], "partly_done"],
					] as const) {
						requests = 0;
						faux.setResponses(
							responses.map((response) => () => {
								requests++;
								return response;
							}),
						);
						await loop.submit("Report status.");
						await loop.whenSettled();
						strictEqual(requests, responses.length);
						strictEqual(loop.lastTurnCompletion?.()?.claimed, claimed);
					}
				} finally {
					unsubStop();
					loop.dispose();
					await loop.whenSettled();
					unsub();
					await journals.flush();
				}
			} finally {
				faux.unregister();
				scratch.restore();
			}
		}
		void t;
	});

	test("a headless turn has replied only when its answer has a reply, read through the turn runtime (CLI-P49)", async (t) => {
		const scratch = await isolatePancodeEnv("pancode-continuation-headless-reply-");
		t.after(() => scratch.restore());
		// Narration beside a read is no reply, so the bare finish after it asks for one.
		const asked = [`completion declared: done\n${FINISH_REPLY_REQUEST}\n`];
		deepStrictEqual((await stoppedTurn(scratch.dir, "narrated")).gates, asked);
		// A continuation's prompt starts the turn the answer is read from, so the reply before it no longer counts.
		const continued = await stoppedTurn(scratch.dir, "continued");
		strictEqual(continued.submitted[1]?.origin.origin, "continuation");
		deepStrictEqual(continued.gates, asked);
	});

	test("yolo continuations of one operator prompt share its finish round and nudges (FX-41)", async (t) => {
		const scratch = await isolatePancodeEnv("pancode-continuation-rounds-");
		t.after(() => scratch.restore());
		const { submitted, decisions } = await stoppedTurn(scratch.dir, "rounds");
		deepStrictEqual(
			submitted.map((input) => input.origin.origin),
			["operator", "continuation", "continuation"],
		);
		// The first continuation of a headless prompt that did work and ended undeclared takes the one finish round; the
		// next continuation of the same prompt does not take another.
		deepStrictEqual(decisions, [{ action: "continue" }, undefined]);

		const caps = new ContinuationState();
		ok(caps.request());
		ok(caps.request("verification"));
		caps.takeRequest();
		caps.beginPrompt({ requestContinuation: false, yoloContinuation: true });
		strictEqual(caps.request(), false);
		strictEqual(caps.request("verification"), false);
		caps.beginPrompt({ requestContinuation: false, yoloContinuation: false });
		ok(caps.request());
	});
});

describe("contracts/assistant-text-tool-order", () => {
	/**
	 * The openai-compatible adapter keeps a text block open while a tool call
	 * streams and closes it only at the end of the message. The sentinel stripper
	 * and the prose filter each hold a tail of the text, which then reached the
	 * transcript after the tool rows: "I'll look at the project firs", the tool
	 * rows, then a stray "t." bubble.
	 */

	const MODEL_ID = "fake-model";

	function sse(frames: unknown[]): Response {
		const body = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	}

	function frame(delta: Record<string, unknown>, finish: string | null = null): unknown {
		return {
			id: "chatcmpl-order",
			object: "chat.completion.chunk",
			created: 1,
			model: MODEL_ID,
			choices: [{ index: 0, delta, finish_reason: finish }],
		};
	}

	async function streamEvents(words: string[]): Promise<Array<{ type: string; delta?: string }>> {
		const model = {
			id: MODEL_ID,
			name: MODEL_ID,
			api: "openai-completions",
			provider: "fake",
			baseUrl: "http://127.0.0.1:1/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131072,
			maxTokens: 4096,
			compat: { maxTokensField: "max_tokens", supportsUsageInStreaming: true },
		} satisfies Parameters<typeof openAICompletionsApiProvider.stream>[0];
		const frames = [
			...words.map((content) => frame({ content })),
			frame({
				tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }],
			}),
			frame({}, "tool_calls"),
		];
		const source = openAICompletionsApiProvider.stream(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{ apiKey: "sk-test", fetch: async () => sse(frames) },
		);
		const events: Array<{ type: string; delta?: string }> = [];
		for await (const event of filterAssistantProseStream(source, model)) {
			if (event.type === "error") throw new Error(event.error.errorMessage ?? "stream error");
			events.push(event.type === "text_delta" ? { type: event.type, delta: event.delta } : { type: event.type });
		}
		return events;
	}

	it("releases every held character of the text before the tool call starts", async () => {
		const events = await streamEvents(["I'll look at the ", "project first."]);
		const toolStart = events.findIndex((event) => event.type === "toolcall_start");
		strictEqual(toolStart > 0, true);
		const before = events
			.slice(0, toolStart)
			.filter((event) => event.type === "text_delta")
			.map((event) => event.delta)
			.join("");
		strictEqual(before, "I'll look at the project first.");
		deepStrictEqual(
			events.slice(toolStart).filter((event) => event.type === "text_delta" && event.delta !== ""),
			[],
		);
	});
});

describe("session durability boundary", () => {
	function sessionBundle() {
		return createSessionBundle({ bus: createTelemetryHub(), getContract: () => undefined });
	}

	let scratch: IsolatedPancodeEnv;

	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-session-contract-");
	});

	afterEach(() => scratch.restore());

	it("makes atomic appends immediately visible and recovers a torn tail on reopen", () => {
		const { meta, writer } = createSession({ cwd: scratch.dir });
		writer.append({
			id: "t1",
			parentId: null,
			at: "2026-06-11T00:00:00.000Z",
			kind: "user",
			payload: { text: "before crash" },
		});
		const path = sessionPaths(meta).current;
		strictEqual(readSessionFileEntries(path).length, 2);
		writeFileSync(path, `${readFileSync(path, "utf8")}{"kind":"mess`, "utf8");

		const resumed = resumeSession(meta.id);
		resumed.writer.append({
			id: "t2",
			parentId: "t1",
			at: "2026-06-11T00:00:01.000Z",
			kind: "user",
			payload: { text: "after crash" },
		});
		const warnings: string[] = [];
		const entries = readSessionFileEntries(path, { onWarning: (warning) => warnings.push(warning.message) });
		strictEqual(warnings.length, 1);
		strictEqual((entries[1] as { turnId?: string }).turnId, "t1");
		strictEqual((entries[2] as { turnId?: string }).turnId, "t2");
	});

	it("writes canonical session provenance", async () => {
		const { meta, writer } = createSession({ cwd: scratch.dir });
		const metaPath = sessionPaths(meta).meta;
		await writer.close();
		const canonical = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
		strictEqual(typeof canonical.pancodeVersion, "string");
	});

	it("persists initial metaExtras in the first meta.json write without overriding engine fields", async () => {
		const { meta, writer } = createSession({
			cwd: scratch.dir,
			metaExtras: {
				id: "forged-id",
				sessionFormatVersion: 0,
				workspace: { cwd: scratch.dir, git: null },
			},
		});
		const persisted = JSON.parse(readFileSync(sessionPaths(meta).meta, "utf8")) as Record<string, unknown>;
		strictEqual(persisted.id, meta.id);
		ok(persisted.id !== "forged-id");
		strictEqual(persisted.sessionFormatVersion, meta.sessionFormatVersion);
		deepStrictEqual(persisted.workspace, { cwd: scratch.dir, git: null });
		await writer.close();
	});

	it("persists shutdown checkpoint fields and endedAt together in meta.json on extension stop", async () => {
		const bundle = sessionBundle();
		const meta = bundle.contract.create({ cwd: scratch.dir });
		bundle.contract.append({ parentId: null, kind: "user", payload: { text: "hello" } });
		await bundle.extension.stop?.();
		const paths = sessionPaths(meta);
		const persisted = JSON.parse(readFileSync(paths.meta, "utf8")) as Record<string, unknown>;
		strictEqual(typeof persisted.endedAt, "string");
		strictEqual(typeof persisted.lastCheckpointAt, "string");
		strictEqual(persisted.lastCheckpointReason, "shutdown");
		strictEqual(meta.endedAt, persisted.endedAt);
		strictEqual(meta.lastCheckpointAt, persisted.lastCheckpointAt);
		strictEqual(meta.lastCheckpointReason, "shutdown");
		const tree = openSession(meta.id).tree();
		strictEqual(tree.length, 1);
	});

	it("createAsync seals the prior session before publishing the successor, serializes concurrent calls, guards switching/forking, and folds thinkingLevel", async () => {
		const bundle = sessionBundle();
		const first = await bundle.contract.createAsync({
			cwd: scratch.dir,
			connection: "copilot",
			model: "gemini-4-neon",
			thinkingLevel: { level: "high", effectiveLevel: "medium" },
		});
		const firstTurn = bundle.contract.append({ parentId: null, kind: "user", payload: { text: "first turn" } });

		// Prove ordering on the second session's first meta.json publish only (never overwritten by the third).
		const origRename = fsPromises.rename;
		let firstEndedBeforeSecondMeta: boolean | null = null;
		fsPromises.rename = async (oldPath, newPath) => {
			const dst = String(newPath);
			if (firstEndedBeforeSecondMeta === null && dst.endsWith("/meta.json") && !dst.includes(first.id)) {
				const priorMeta = JSON.parse(readFileSync(sessionPaths(first).meta, "utf8")) as Record<string, unknown>;
				firstEndedBeforeSecondMeta = typeof priorMeta.endedAt === "string";
			}
			return origRename(oldPath, newPath);
		};
		syncBuiltinESMExports();
		let second: Awaited<ReturnType<typeof bundle.contract.createAsync>>;
		let third: Awaited<ReturnType<typeof bundle.contract.createAsync>>;
		try {
			const p2 = bundle.contract.createAsync({
				cwd: scratch.dir,
				connection: "copilot",
				model: "gemini-4-neon",
				thinkingLevel: { level: "low", effectiveLevel: "low" },
			});
			const p3 = bundle.contract.createAsync({
				cwd: scratch.dir,
				connection: "copilot",
				model: "gemini-4-neon",
				thinkingLevel: { level: "low", effectiveLevel: "low" },
			});
			// No sync lifecycle switch may mint or open another session while createAsync is in flight.
			throws(() => bundle.contract.create({ cwd: scratch.dir }), /already being created/u);
			throws(() => bundle.contract.resume(first.id), /already being created/u);
			throws(() => bundle.contract.switchBranch(first.id), /already being created/u);
			throws(() => bundle.contract.fork(firstTurn.id), /already being created/u);
			throws(() => bundle.contract.forkFrom(first.id), /already being created/u);
			[second, third] = await Promise.all([p2, p3]);
		} finally {
			fsPromises.rename = origRename;
			syncBuiltinESMExports();
		}
		strictEqual(firstEndedBeforeSecondMeta, true);
		strictEqual(
			typeof (JSON.parse(readFileSync(sessionPaths(second).meta, "utf8")) as Record<string, unknown>).endedAt,
			"string",
		);
		strictEqual(bundle.contract.current()?.id, third.id);
		const firstEntries = readSessionFileEntries(sessionPaths(first).current) as Array<Record<string, unknown>>;
		const firstThinking = firstEntries.find((entry) => entry.kind === "thinkingLevelChange");
		strictEqual(firstThinking?.thinkingLevel, "medium");
		strictEqual(firstThinking?.requestedThinkingLevel, "high");
		strictEqual(firstThinking?.configurationInitial, true);
		await bundle.extension.stop?.();
	});

	it("failed resume does not fence an in-flight background close sealing that session (265af)", async () => {
		const bundle = sessionBundle();
		const x = bundle.contract.create({ cwd: scratch.dir });
		bundle.contract.append({ parentId: null, kind: "user", payload: { text: "turn x" } });
		// Sync create() starts X's async background close without awaiting it.
		bundle.contract.create({ cwd: scratch.dir });
		// Stamp a foreign live owner on X's meta.json so resume(X.id) throws SessionLiveError while X is still closing.
		const xMetaPath = sessionPaths(x).meta;
		const foreignMeta = JSON.parse(readFileSync(xMetaPath, "utf8")) as Record<string, unknown>;
		foreignMeta.owner = { host: hostname(), pid: process.ppid, birth: null };
		writeFileSync(xMetaPath, JSON.stringify(foreignMeta, null, 2));
		throws(
			() => bundle.contract.resume(x.id),
			(error: unknown) => error instanceof SessionLiveError && error.slug === "session_live",
		);
		await bundle.extension.stop?.();
		const xMeta = JSON.parse(readFileSync(xMetaPath, "utf8")) as Record<string, unknown>;
		strictEqual(typeof xMeta.endedAt, "string");
	});

	it("a parked writer cannot delete a session reopened in another bundle of the same process", async () => {
		const session = sessionBundle().contract;
		const other = sessionBundle().contract;
		const parent = session.create({ cwd: scratch.dir });
		const paths = sessionPaths(parent);
		throws(() => session.deleteSession(parent.id), /currently open/);
		throws(() => other.deleteSession(parent.id), /may still be open/);
		const turn = session.append({ parentId: null, kind: "user", payload: {} });
		session.fork(turn.id);
		other.resume(parent.id);
		throws(() => session.deleteSession(parent.id), /may still be open/);
		await session.close();
		strictEqual(JSON.parse(readFileSync(paths.meta, "utf8")).endedAt, null);
		ok(existsSync(liveRecordPath(parent.id)));
		other.append({ parentId: turn.id, kind: "assistant", payload: {} });
		await other.close();
		session.deleteSession(parent.id);
		strictEqual(existsSync(dirname(paths.meta)), false);
	});

	it("a parked writer cannot release another process's stamp or heartbeat", async () => {
		const session = sessionBundle().contract;
		for (const evidence of ["stamp", "heartbeat"]) {
			const parent = session.create({ cwd: scratch.dir });
			const { meta } = sessionPaths(parent);
			const live = liveRecordPath(parent.id);
			const turn = session.append({ parentId: null, kind: "user", payload: {} });
			session.fork(turn.id);
			const owner = { host: hostname(), pid: process.ppid, birth: null };
			const path = evidence === "stamp" ? meta : live;
			const original = JSON.parse(readFileSync(path, "utf8"));
			const claimed = JSON.stringify({ ...original, ...(evidence === "stamp" ? { owner } : owner) });
			writeFileSync(path, claimed);
			throws(() => session.deleteSession(parent.id), /may still be open/);
			await session.close();
			strictEqual(readFileSync(path, "utf8"), claimed);
			ok(existsSync(meta));
		}
	});

	it("refuses deletion during close publication, then tombstones the finished ledger", async () => {
		const session = sessionBundle().contract;
		const parent = session.create({ cwd: scratch.dir });
		const paths = sessionPaths(parent);
		const turn = session.append({ parentId: null, kind: "user", payload: {} });
		const refused: string[] = [];
		const rename = fsPromises.rename;
		fsPromises.rename = async (from, to) => {
			if (to === paths.meta) {
				throws(() => session.deleteSession(parent.id, { keepFiles: true }), /may still be open/);
				refused.push(to);
			}
			await rename(from, to);
		};
		syncBuiltinESMExports();
		try {
			session.fork(turn.id);
			await session.close();
		} finally {
			fsPromises.rename = rename;
			syncBuiltinESMExports();
		}
		deepStrictEqual(refused, [paths.meta]);
		session.deleteSession(parent.id, { keepFiles: true });
		strictEqual(existsSync(paths.meta), false);
		ok(existsSync(paths.current));
		ok(existsSync(join(dirname(paths.meta), "meta.deleted.json")));
	});

	it("a prepared checkpoint cannot recreate a deleted parent", async () => {
		const session = sessionBundle().contract;
		const parent = session.create({ cwd: scratch.dir });
		const paths = sessionPaths(parent);
		const turn = session.append({ parentId: null, kind: "user", payload: {} });
		const checkpoint = session.checkpoint("before fork");
		await Promise.resolve(); // prepareCheckpoint has captured the metadata but not published it.
		session.fork(turn.id);
		session.deleteSession(parent.id);
		await checkpoint;
		await session.close();
		strictEqual(existsSync(dirname(paths.meta)), false);
		strictEqual(existsSync(liveRecordPath(parent.id)), false);
	});

	it("writes canonical protected-artifact seals and reconciles them", () => {
		const handle = stagePendingProtectedArtifact("protection-session", {
			kind: "protect",
			artifact: {
				path: join(scratch.dir, "REPORT.md"),
				protectedAt: "2026-09-01T00:00:00.000Z",
				reason: "verified",
				source: "validation",
				validationCommand: "npm test",
				validationExitCode: 0,
			},
			toolName: "verify",
			turnId: "turn-1",
		});
		const record = JSON.parse(readFileSync(handle.path, "utf8")) as typeof handle.record;
		const payload = (contract: string) => ({
			contract,
			version: record.version,
			id: record.id,
			sessionId: record.sessionId,
			artifact: {
				path: record.artifact.path,
				protectedAt: record.artifact.protectedAt,
				reason: record.artifact.reason,
				source: record.artifact.source,
				validationCommand: record.artifact.validationCommand,
				validationExitCode: record.artifact.validationExitCode,
			},
			context: {
				parentTurnId: record.context.parentTurnId,
				toolName: record.context.toolName,
			},
			createdAt: record.createdAt,
		});
		const digest = (contract: string): string =>
			createHash("sha256")
				.update(JSON.stringify(payload(contract)), "utf8")
				.digest("hex");
		strictEqual(record.integrity.digest, digest("pancode.protectedArtifact.pending"));

		let appended = 0;
		const reconciled = reconcilePendingProtectedArtifacts({
			current: () => ({ id: record.sessionId }),
			appendEntry: () => {
				appended += 1;
				return {};
			},
			flushAppends: () => {},
		} as never);
		strictEqual(reconciled, 1);
		strictEqual(appended, 1);
		strictEqual(existsSync(handle.path), false);
	});

	it("persists a selected branch across close and resumes appends from that leaf", async () => {
		const first = startSession({ cwd: scratch.dir });
		const u1 = appendTurn(first, { id: "u1", parentId: null, kind: "user", payload: { text: "u1" } });
		const a1 = appendTurn(first, { id: "a1", parentId: u1.id, kind: "assistant", payload: { text: "a1" } });
		appendTurn(first, { id: "u2", parentId: a1.id, kind: "user", payload: { text: "abandoned" } });
		first.meta.pinnedLeafTurnId = a1.id;
		persistSessionMeta(first);
		await first.writer.close();

		const reopened = resumeSessionState(first.meta.id).state;
		strictEqual(reopened.meta.pinnedLeafTurnId, a1.id);
		const alternate = appendTurn(reopened, {
			id: "u3",
			parentId: a1.id,
			kind: "user",
			payload: { text: "alternate" },
		});
		strictEqual(alternate.parentId, a1.id);
		await reopened.writer.close();
	});

	it("resumes after a dead owner leaves a stale live record without fencing writes", async () => {
		const first = startSession({ cwd: scratch.dir });
		const u1 = appendTurn(first, { id: "u1", parentId: null, kind: "user", payload: { text: "before kill" } });
		const paths = sessionPaths(first.meta);
		const livePath = liveRecordPath(first.meta.id);
		const priorLive = JSON.parse(readFileSync(livePath, "utf8")) as Record<string, unknown>;
		await first.writer.close();

		const deadOwner = { host: hostname(), pid: 999_999_999, birth: null };
		const persistedMeta = JSON.parse(readFileSync(paths.meta, "utf8")) as Record<string, unknown>;
		writeFileSync(paths.meta, JSON.stringify({ ...persistedMeta, endedAt: null, owner: deadOwner }, null, 2));
		writeFileSync(livePath, `${JSON.stringify({ ...priorLive, ...deadOwner })}\n`);

		const reopened = resumeSessionState(first.meta.id).state;
		try {
			strictEqual(reopened.writer.fenced, false);
			const resumedLive = JSON.parse(readFileSync(livePath, "utf8")) as {
				host?: string;
				pid?: number;
				birth?: string | null;
			};
			strictEqual(resumedLive.host, hostname());
			strictEqual(resumedLive.pid, process.pid);
			strictEqual(resumedLive.birth, reopened.meta.owner?.birth ?? null);

			appendTurn(reopened, { id: "u2", parentId: u1.id, kind: "user", payload: { text: "after resume" } });
			const entries = readSessionFileEntries(paths.current);
			strictEqual((entries.at(-1) as { turnId?: string }).turnId, "u2");
		} finally {
			await reopened.writer.close();
		}
		const closedMeta = JSON.parse(readFileSync(paths.meta, "utf8")) as Record<string, unknown>;
		strictEqual(typeof closedMeta.endedAt, "string");
		strictEqual(existsSync(livePath), false);
	});

	it("indexes a long ledger without holding its bytes and still catches in-place prefix edits", async () => {
		const state = startSession({ cwd: scratch.dir });
		const filler = "x".repeat(1500);
		let parentId: string | null = null;
		for (let turn = 0; turn < 200; turn++) {
			parentId = appendTurn(state, {
				id: `t${turn}`,
				parentId,
				kind: "user",
				payload: { text: `turn ${turn} ${filler}` },
			}).id;
			readCurrentEntries(state);
		}
		const path = sessionPaths(state.meta).current;
		ok(statSync(path).size > 250_000);
		// Every ArrayBuffer reachable from the index: a byte copy of the ledger would pin at least its size.
		const buffers = new Set<ArrayBufferLike>();
		const seen = new Set<object>();
		const stack: unknown[] = [state.entriesIndex];
		while (stack.length > 0) {
			const value = stack.pop();
			if (typeof value !== "object" || value === null || seen.has(value)) continue;
			seen.add(value);
			if (ArrayBuffer.isView(value)) buffers.add(value.buffer);
			else if (value instanceof ArrayBuffer) buffers.add(value);
			else for (const key of Reflect.ownKeys(value)) stack.push((value as Record<PropertyKey, unknown>)[key]);
		}
		strictEqual(
			[...buffers].reduce((sum, buffer) => sum + buffer.byteLength, 0),
			0,
		);

		// External growth that keeps the prefix folds only the new line.
		const line = (turnId: string, text: string) =>
			`${JSON.stringify({ kind: "message", turnId, parentTurnId: parentId, timestamp: "2026-06-11T00:00:00.000Z", role: "user", payload: { text } })}\n`;
		const before = readCurrentEntries(state);
		appendFileSync(path, line("external", "appended"));
		// Our next append lands after the peer's line, so the index must not advance over it in memory.
		appendTurn(state, { id: "own", parentId: "external", kind: "user", payload: { text: "own" } });
		const appended = readCurrentEntries(state);
		deepStrictEqual(
			appended.slice(before.length).map((entry) => entry.turnId),
			["external", "own"],
		);
		strictEqual(appended[0], before[0]);
		// Same inode, grown, first entry rewritten: the index must reparse instead of trusting the old prefix.
		writeFileSync(path, `${readFileSync(path, "utf8").replace("turn 0 ", "TURN 0 ")}${line("grown", "after edit")}`);
		const rewritten = readCurrentEntries(state);
		strictEqual(rewritten.length, appended.length + 1);
		ok(JSON.stringify(rewritten[0]).includes("TURN 0 "));
		await state.writer.close();
	});

	it("keeps the current session open when a resume target cannot be opened", async () => {
		const current = startSession({ cwd: scratch.dir });
		appendTurn(current, { id: "current", parentId: null, kind: "user", payload: { text: "current" } });
		const broken = startSession({ cwd: scratch.dir });
		await broken.writer.close();
		const brokenMeta = sessionPaths(broken.meta).meta;
		const document = JSON.parse(readFileSync(brokenMeta, "utf8")) as Record<string, unknown>;
		document.sessionFormatVersion = 2;
		writeFileSync(brokenMeta, JSON.stringify(document));

		throws(() => resumeSessionState(broken.meta.id), /unsupported format version/u);
		appendTurn(current, {
			id: "still-current",
			parentId: "current",
			kind: "user",
			payload: { text: "still writable" },
		});
		const entries = readSessionFileEntries(sessionPaths(current.meta).current);
		strictEqual((entries.at(-1) as { turnId?: string }).turnId, "still-current");
		strictEqual(current.meta.endedAt, null);
		await current.writer.close();
	});

	it("closes an abandoned run deterministically during restart recovery", async () => {
		const ledger = openRunRegistry({ maxRuns: 10 });
		const run = ledger.create({
			agentId: "coder",
			executionRole: "builder",
			task: "interrupted work",
			connectionId: "local",
			wireModelId: "model",
			runtimeId: "openai",
			runtimeKind: "http",
			sessionId: null,
			cwd: scratch.dir,
		});
		ledger.update(run.id, { status: "running", pid: 999_999, heartbeatAt: run.startedAt });
		await ledger.persist();
		const directory = join(telemetryRunsDirectory(pancodeStateDir()), run.id);
		const journal = await openRunTelemetry(
			{ sessionId: null, runId: run.id, agent: { role: "worker", id: run.id } },
			directory,
		);
		journal.feed({ kind: "open", runId: run.id, agentId: "coder" }, 1_000_000);
		await journal.close();

		const reopened = openRunRegistry({ maxRuns: 10 });
		const recovered = recoverAbandonedRuns(reopened);
		strictEqual(recovered.abandoned, 1);
		strictEqual(reopened.get(run.id)?.status, "dead");
		strictEqual(reopened.get(run.id)?.outcome, "stalled");
		ok(reopened.get(run.id)?.endedAt !== null);
		// The run's journal gets the settlement its dead host never wrote, so no reader waits on it.
		const [unsettled] = recovered.unsettled;
		strictEqual(unsettled?.runId, run.id);
		if (unsettled) await settleOrphanedRunJournal(directory, unsettled.settlement);
		const settled = (await readCallJournal(directory)).records.filter(({ record }) => record.k === "run.settled");
		strictEqual(settled.length, 1);
		strictEqual((settled[0]?.record.data as { terminalReason?: string }).terminalReason, "stalled");
	});

	it("gives a terminal run whose run.settled never landed the correcting record its row states, heard once on disk", async () => {
		const ledger = openRunRegistry({ maxRuns: 10 });
		const run = ledger.create({
			agentId: "coder",
			executionRole: "builder",
			task: "finalization failed",
			connectionId: "local",
			wireModelId: "model",
			runtimeId: "openai",
			runtimeKind: "http",
			sessionId: null,
			cwd: scratch.dir,
		});
		ledger.update(run.id, { status: "failed", outcome: "failed", endedAt: new Date().toISOString() });
		await ledger.persist();
		const directory = join(telemetryRunsDirectory(pancodeStateDir()), run.id);
		const journal = await openRunTelemetry(
			{ sessionId: null, runId: run.id, agent: { role: "worker", id: run.id } },
			directory,
		);
		journal.feed({ kind: "open", runId: run.id, agentId: "coder" }, 1_000_000);
		await journal.close();

		const recovered = recoverAbandonedRuns(openRunRegistry({ maxRuns: 10 }), { journalUnsealed: () => true });
		const [unsealed] = recovered.unsealed;
		strictEqual(unsealed?.runId, run.id);
		ok(unsealed?.settlement);
		const heard: Array<{ runId: unknown; outcome: unknown; onDisk: boolean }> = [];
		const unsubscribe = telemetryHub().subscribe("run.settled", (data, ctx) => {
			heard.push({
				runId: ctx?.runId,
				outcome: data.outcome,
				onDisk: readFileSync(telemetryJournalPath(directory), "utf8").includes('"run.settled"'),
			});
		});
		try {
			await sealTerminalRunJournal(directory, unsealed.settlement);
		} finally {
			unsubscribe();
		}
		deepStrictEqual(heard, [{ runId: run.id, outcome: "failed", onDisk: true }]);
		const settled = (await readCallJournal(directory)).records.filter(({ record }) => record.k === "run.settled");
		strictEqual((settled[0]?.record.data as { outcome?: string }).outcome, "failed");
		ok(existsSync(telemetryBundlePath(directory)), "the corrected journal is sealed");
	});

	it("closes an abandoned run at its journal's call fold, a call it never settled unknown (FL-24)", async () => {
		const ledger = openRunRegistry({ maxRuns: 10 });
		const run = ledger.create({
			agentId: "coder",
			executionRole: "builder",
			task: "interrupted work",
			connectionId: "local",
			wireModelId: "model",
			runtimeId: "openai",
			runtimeKind: "http",
			sessionId: null,
			cwd: scratch.dir,
		});
		ledger.update(run.id, { status: "running", pid: 999_999, heartbeatAt: run.startedAt });
		await ledger.persist();
		const directory = join(telemetryRunsDirectory(pancodeStateDir()), run.id);
		const context = { sessionId: null, runId: run.id, agent: { role: "worker" as const, id: run.id } };
		const journal = await openRunTelemetry(context, directory);
		const frame = <K extends "call.started" | "call.settled">(
			kind: K,
			data: Parameters<typeof makeTelemetryRecord<K>>[1],
			ids: { callId: string; attemptId: string },
			mono: number,
		) => ({
			type: "pancode_telemetry",
			record: {
				...makeTelemetryRecord(kind, data, { ...context, ...ids }, { t: new Date().toISOString(), mono }),
				origin: { host: "local-worker", pid: 42, birthToken: "fixture", monoEpochWallMs: 0 },
			},
		});
		const call = (ids: { callId: string; attemptId: string }) => ({
			...ids,
			...{ attempt: 0, roundKind: "normal" as const, toolChoice: "auto" as const },
			connection: {
				...{ connectionId: "local", runtimeId: "openai", api: "openai", requestedModel: "model" },
				reportedModel: { kind: "unknown" as const, reason: "not-observed" as const },
			},
		});
		const message = {
			role: "assistant",
			stopReason: "toolUse",
			content: [],
			usage: { input: 1000, output: 100, totalTokens: 1100, cost: { total: 0.01 } },
		};
		const settledIds = { callId: newCallId(), attemptId: newAttemptId() };
		const openIds = { callId: newCallId(), attemptId: newAttemptId() };
		ok(journal.worker(frame("call.started", call(settledIds), settledIds, 1)));
		const settledData = {
			...call(settledIds),
			stages: { settle: 1 },
			...callSettlementFromMessage(message, "connection-rates"),
		};
		ok(journal.worker(frame("call.settled", settledData, settledIds, 2)));
		ok(journal.worker(frame("call.started", call(openIds), openIds, 3)));
		// The host last saw the worker after the row's heartbeat, so that display row bounds the run's end.
		while (Date.now() <= Date.parse(run.startedAt)) await sleep(1);
		journal.feed({ kind: "open", runId: run.id, agentId: "coder" }, 1_000_000);
		await journal.close();

		const reopened = openRunRegistry({ maxRuns: 10 });
		const recovered = recoverAbandonedRuns(reopened);
		strictEqual(recovered.abandoned, 1);
		const row = reopened.get(run.id);
		const [unsettled] = recovered.unsettled;
		ok(row?.endedAt && unsettled);
		ok(Date.parse(row.endedAt) > Date.parse(run.startedAt), "the end is the journal's last display row");
		const { usage, totalTokens, apiCalls, pricing, callIds, endedAt } = unsettled.settlement.facts;
		// The row closes at the spend run.settled records, and both name every call the journal saw.
		deepStrictEqual(row.spend, { usage, totalTokens, apiCalls, pricing });
		strictEqual(endedAt, row.endedAt);
		deepStrictEqual(callIds, [settledIds.callId, openIds.callId].sort());
		// The settled call's $0.01 stays counted; the one it never settled leaves the sum partial, never zero.
		const usd = row.spendSums.usd;
		ok(
			Math.abs(usd.measured + usd.estimated - 0.01) < 1e-9,
			`priced part ${usd.measured + usd.estimated} (abs tol 1e-9)`,
		);
		strictEqual(usd.unknownCount, 1);
		await settleOrphanedRunJournal(directory, unsettled.settlement);
		const journaled = (await readCallJournal(directory)).records.find(({ record }) => record.k === "run.settled");
		deepStrictEqual((journaled?.record.data as { callIds?: unknown }).callIds, callIds);
	});

	it("bounds deferred append handles, finishes mid-flush appends, retires dropped handles, and rejects symlinked directories", async () => {
		const fdCount = () => (existsSync("/proc/self/fd") ? readdirSync("/proc/self/fd").length : null);
		await flushDeferredWrites();
		const baseline = fdCount();

		const burstDir = join(scratch.dir, "burst");
		const paths = Array.from({ length: 100 }, (_, i) => join(burstDir, `f-${i}.jsonl`));
		for (const [i, path] of paths.entries()) {
			deferAppend(path, `row-${i}\n`, { mkdirMode: 0o700 });
		}
		// Wait for natural setImmediate draining without flushing handles closed yet.
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline && !paths.every((p) => existsSync(p) && readFileSync(p, "utf8").endsWith("\n"))) {
			await sleep(10);
		}
		for (const [i, path] of paths.entries()) strictEqual(readFileSync(path, "utf8"), `row-${i}\n`);
		const afterBurst = fdCount();
		if (baseline !== null && afterBurst !== null) {
			ok(afterBurst - baseline <= 68, `open FD delta ${afterBurst - baseline} exceeded 64-handle cap`);
		}
		await flushDeferredWrites();
		const afterFlush = fdCount();
		if (baseline !== null && afterFlush !== null) {
			ok(afterFlush - baseline <= 4, `open FD delta ${afterFlush - baseline} leaked handles after flush`);
		}

		// flushDeferredWrite must land lines queued while an earlier batch for the same path is in flight.
		const midFlush = join(scratch.dir, "mid-flush.jsonl");
		deferAppend(midFlush, "first\n");
		const flushing = flushDeferredWrite(midFlush);
		deferAppend(midFlush, "second\n");
		await flushing;
		strictEqual(readFileSync(midFlush, "utf8"), "first\nsecond\n");

		// dropDeferredWrite while a write is in flight must close the handle once the write completes so a recreated path is written.
		const rotated = join(scratch.dir, "rotated.jsonl");
		deferAppend(rotated, "v1\n");
		const waitV1 = Date.now() + 2_000;
		while (Date.now() < waitV1 && (!existsSync(rotated) || readFileSync(rotated, "utf8") !== "v1\n")) {
			await sleep(5);
		}
		deferAppend(rotated, "v2\n");
		const inFlightFlush = flushDeferredWrite(rotated);
		dropDeferredWrite(rotated);
		await inFlightFlush;
		unlinkSync(rotated);
		deferAppend(rotated, "v3\n");
		await flushDeferredWrite(rotated);
		strictEqual(readFileSync(rotated, "utf8"), "v3\n");

		// A symlinked directory listed in plainDirectories must be rejected asynchronously without creating the target file.
		const realDir = join(scratch.dir, "real-dir");
		const linkDir = join(scratch.dir, "link-dir");
		mkdirSync(realDir);
		symlinkSync(realDir, linkDir);
		let rejected: unknown = null;
		const blocked = join(linkDir, "blocked.jsonl");
		deferAppend(blocked, "secret\n", {
			plainDirectories: [linkDir],
			onError: (error) => {
				rejected = error;
			},
		});
		await flushDeferredWrite(blocked);
		ok(rejected !== null);
		strictEqual(existsSync(join(realDir, "blocked.jsonl")), false);
	});

	it("starts a resumed run feed append on a new line when the file ended mid-line", async () => {
		const runId = "run-torn-tail";
		const path = runFeedPath(runId);
		mkdirSync(dirname(path), { recursive: true });
		const openRow = JSON.stringify({ v: 1, seq: 1, at: "2026-06-11T00:00:00.000Z", kind: "open", runId, agentId: "a" });
		writeFileSync(path, `${openRow}\n{"v":1,"seq":2,"kind":"eve`, "utf8");

		appendRunFeed(runId, { kind: "event", type: "pancode_tool_start", tool: "read", callId: "c1" });
		await flushRunFeed(runId);

		const read = readRunFeed(runId);
		strictEqual(read.lines.length, 2);
		strictEqual(read.lines[0]?.kind, "open");
		strictEqual(read.lines[1]?.kind, "event");
		strictEqual(read.lines[1]?.seq, 2);
	});

	it("replaces a 150k-entry session without throwing a spread RangeError", async () => {
		const { meta, writer } = createSession({ cwd: scratch.dir });
		const count = 150_000;
		const entries: Array<{
			kind: string;
			turnId: string;
			parentTurnId: string | null;
			timestamp: string;
			role: string;
			payload: null;
		}> = new Array(count);
		for (let i = 0; i < count; i += 1) {
			entries[i] = {
				kind: "message",
				turnId: `t${i}`,
				parentTurnId: i === 0 ? null : `t${i - 1}`,
				timestamp: "2026-06-11T00:00:00.000Z",
				role: "user",
				payload: null,
			};
		}
		writer.replaceEntries(entries);
		await writer.close();
		const tree = openSession(meta.id).tree();
		strictEqual(tree.length, count);
	});
});

describe("session-integrity", () => {
	const at = "2026-09-17T00:00:00.000Z";
	const text = "before é中🧪 after";
	const turn = (id: string, parentId: string | null = null) => ({
		id,
		parentId,
		at,
		kind: "user" as const,
		payload: { text },
	});
	const entry = (id: string) => ({
		kind: "message",
		turnId: id,
		parentTurnId: null,
		timestamp: at,
		role: "user",
		payload: { text },
	});

	// Track descriptors from fixture creation onward, including the append fd
	// already held when fault injection starts. Closing removes reused fd numbers.
	const descriptorPaths = new Map<number, string>();
	const syncedPaths: Array<string | undefined> = [];
	let onAsyncSync: ((path: string) => void) | null = null;
	function trackFixtureDescriptors(): () => void {
		const open = fs.openSync;
		const close = fs.closeSync;
		const fsync = fs.fsyncSync;
		const openAsync = fsPromises.open;
		fs.openSync = (path, flags, mode) => {
			const fd = open(path, flags, mode);
			descriptorPaths.set(fd, resolve(path instanceof URL ? fileURLToPath(path) : path.toString()));
			return fd;
		};
		fs.closeSync = (fd) => {
			close(fd);
			descriptorPaths.delete(fd);
		};
		fs.fsyncSync = (fd) => {
			fsync(fd);
			syncedPaths.push(descriptorPaths.get(fd));
		};
		fsPromises.open = async (path, flags, mode) => {
			const handle = await openAsync(path, flags, mode);
			const resolved = resolve(path instanceof URL ? fileURLToPath(path) : path.toString());
			const sync = handle.sync.bind(handle);
			handle.sync = async () => {
				onAsyncSync?.(resolved);
				await sync();
				syncedPaths.push(resolved);
			};
			return handle;
		};
		syncBuiltinESMExports();
		return () => {
			fs.openSync = open;
			fs.closeSync = close;
			fs.fsyncSync = fsync;
			fsPromises.open = openAsync;
			onAsyncSync = null;
			descriptorPaths.clear();
			syncedPaths.length = 0;
			syncBuiltinESMExports();
		};
	}

	// Patch only the intended fd and always restore the live ESM bindings.
	function withWriteFault(
		path: string | RegExp,
		mode: "short" | "zero" | "throw",
		run: () => void,
		prefixBytes = 1,
	): void {
		const original = fs.writeSync;
		let calls = 0;
		fs.writeSync = ((fd: number, data: Uint8Array | string, offset?: number, length?: number) => {
			const target = descriptorPaths.get(fd);
			if (target === undefined || (typeof path === "string" ? target !== resolve(path) : !path.test(target)))
				return Reflect.apply(original, fs, [fd, data, offset, length]);
			calls += 1;
			if (mode === "zero" && calls > 1) return 0;
			if (mode === "throw" && calls > 1) throw new Error("injected write failure");
			const bytes = typeof data === "string" ? Buffer.from(data) : data;
			return original(fd, bytes, offset ?? 0, Math.min(length ?? bytes.length, prefixBytes));
		}) as typeof fs.writeSync;
		syncBuiltinESMExports();
		try {
			run();
			ok(calls > 0, "fault must hit the intended ledger");
			if (mode !== "short") strictEqual(calls, 2, "write a real prefix before the injected failure");
		} finally {
			fs.writeSync = original;
			syncBuiltinESMExports();
		}
	}

	function rereadLedger(): SessionEntry[] {
		const entries: SessionEntry[] = [];
		let parent: string | null = null;
		for (const [id, ref] of [
			["original", null],
			["copy-one", "original"],
			["copy-two", "copy-one"],
		] as const) {
			const call = `${id}-call`;
			entries.push({
				kind: "message",
				turnId: call,
				parentTurnId: parent,
				timestamp: at,
				role: "assistant",
				payload: { content: [{ type: "toolCall", id: call, name: "read", arguments: { path: "a.ts" } }] },
			});
			if (ref !== null)
				entries.push({
					kind: "contextRecall",
					turnId: `${id}-recall`,
					parentTurnId: call,
					timestamp: at,
					ref: { entry: ref },
					trigger: "reread",
					tokensReadmitted: 1000,
				});
			entries.push({
				kind: "message",
				turnId: id,
				parentTurnId: call,
				timestamp: at,
				role: "tool_result",
				payload: {
					toolName: "read",
					toolCallId: call,
					result: {
						content: [{ type: "text", text: "body".repeat(1000) }],
						details: ref === null ? {} : { recall: { ref } },
					},
				},
			});
			parent = id;
		}
		entries.push({
			kind: "message",
			turnId: "later",
			parentTurnId: parent,
			timestamp: at,
			role: "assistant",
			payload: { text: "done" },
		});
		return entries;
	}

	describe("session integrity", () => {
		let scratch: IsolatedPancodeEnv;
		let restoreDescriptors: () => void;
		beforeEach(async () => {
			scratch = await isolatePancodeEnv("pancode-session-integrity-");
			restoreDescriptors = trackFixtureDescriptors();
		});
		afterEach(() => {
			try {
				scratch.restore();
			} finally {
				restoreDescriptors();
			}
		});

		it("counts reread copies as one recall lineage on the active branch", () => {
			const entries = rereadLedger();
			const current = foldWorkingSet(entries);
			strictEqual(current.recalls, 2);
			strictEqual(current.recallsByRef.get("original"), 2);
			strictEqual(current.recallsByRef.get("copy-one"), 2);
			const earlier = foldWorkingSet(entries, "copy-one");
			strictEqual(earlier.recalls, 1);
			strictEqual(earlier.recallsByRef.get("original"), 1);
			strictEqual(earlier.recallsByRef.has("copy-two"), false);
		});

		it("requires an explicit ref after an evicted read falls behind a summary", () => {
			const entries = rereadLedger();
			entries.push({
				kind: "contextEviction",
				basis: "request-context",
				turnId: "eviction",
				parentTurnId: "later",
				timestamp: at,
				policyId: "structural-v2",
				trigger: "pressure",
				tokensBefore: 3000,
				tokensAfter: 2000,
				pressureBefore: 0.9,
				snapshotIdBefore: null,
				evicted: [{ ref: { entry: "original" }, reason: "age_horizon", tokensFreed: 1000, marker: "evicted" }],
			});
			strictEqual(resolveRecallByPath(entries, foldWorkingSet(entries), "a.ts", "/project").ok, true);
			entries.push({
				kind: "compactionSummary",
				turnId: "summary",
				parentTurnId: "later",
				timestamp: at,
				summary: "kept",
				tokensBefore: 2000,
				firstKeptTurnId: "later",
			});
			const view = foldWorkingSet(entries);
			strictEqual(resolveRecallByPath(entries, view, "a.ts", "/project").ok, false);
			strictEqual(resolveRecall(entries, view, "original").ok, true, "historical bytes remain recallable by ref");
		});

		it("preserves recorded recall evidence through loading and replay", async () => {
			const path = resolve(scratch.dir, "recalls.jsonl");
			fs.writeFileSync(
				path,
				`${rereadLedger()
					.map((record) => JSON.stringify(record))
					.join("\n")}\n`,
			);
			const loaded = await loadPancodeTraces([path], { filter: false });
			const trace = loaded.traces[0];
			ok(trace);
			strictEqual(trace.entries.filter((record) => record.kind === "contextRecall").length, 2);
			let observed = 0;
			replayTrace(
				trace,
				{
					id: "structural-v2",
					select: (input) => {
						observed = Math.max(observed, input.view.recallsByRef.get("copy-one") ?? 0);
						return [];
					},
				},
				{
					policyId: "structural-v2",
					budgetTokens: 1000,
					threshold: 0.8,
					target: 0.6,
					settings: DEFAULT_WORKING_SET_SETTINGS,
				},
			);
			strictEqual(observed, 2, "the next selection must see the recorded recalls");
		});

		for (const transition of ["resume", "switchBranch"] as const) {
			for (const invalid of [{ garbled: true }, { ...entry("bad"), role: "invalid" }, null]) {
				it(`${transition} refuses schema-invalid JSON without changing either owner or bytes: ${JSON.stringify(invalid)}`, async () => {
					const events: unknown[] = [];
					const current = createSessionBundle({
						bus: { emit: (...args: unknown[]) => events.push(args) },
					} as unknown as DomainContext).contract;
					const old = current.create({ cwd: scratch.dir });
					// Opening the old session publishes session.opened; only the failed transition must publish nothing.
					events.length = 0;
					current.append(turn("old"));
					const bad = createSession({ cwd: scratch.dir });
					bad.writer.append(turn("candidate"));
					await bad.writer.close();
					const oldPaths = sessionPaths(old);
					const badPaths = sessionPaths(bad.meta);
					fs.appendFileSync(badPaths.current, `${JSON.stringify(invalid)}\n`);
					const paths = [oldPaths.current, oldPaths.meta, badPaths.current, badPaths.meta];
					const before = paths.map((path) => fs.readFileSync(path, "utf8"));
					try {
						throws(() => current[transition](bad.meta.id), /unreadable entry/u);
						strictEqual(current.current()?.id, old.id);
						strictEqual(current.current()?.endedAt, null);
						deepStrictEqual(
							paths.map((path) => fs.readFileSync(path, "utf8")),
							before,
						);
						deepStrictEqual(events, []);
						current.append(turn("continued", "old"));
						strictEqual((openSession(old.id).turns().at(-1) as { turnId: string }).turnId, "continued");
						current.tree();
					} finally {
						await current.close();
					}
				});
			}
		}

		for (const version of [
			CURRENT_SESSION_FORMAT_VERSION - 1,
			CURRENT_SESSION_FORMAT_VERSION,
			CURRENT_SESSION_FORMAT_VERSION + 1,
		]) {
			it(`admits only the current format version and recovers a torn tail: version ${version}`, async () => {
				const current = createSessionBundle({ bus: { emit() {} } } as unknown as DomainContext).contract;
				const old = current.create({ cwd: scratch.dir });
				current.append(turn("old"));
				const candidate = createSession({ cwd: scratch.dir });
				candidate.writer.append(turn("candidate"));
				await candidate.writer.close();
				const paths = sessionPaths(candidate.meta);
				fs.writeFileSync(
					paths.meta,
					JSON.stringify({ ...readSessionMeta(candidate.meta.id), sessionFormatVersion: version }),
				);
				fs.appendFileSync(paths.current, '{"interrupted":');
				try {
					if (version !== CURRENT_SESSION_FORMAT_VERSION) {
						const before = fs.readFileSync(paths.meta, "utf8");
						throws(() => current.resume(candidate.meta.id), /unsupported format version|newer PanCode/u);
						strictEqual(current.current()?.id, old.id);
						strictEqual(fs.readFileSync(paths.meta, "utf8"), before);
						current.append(turn("continued", "old"));
					} else {
						current.switchBranch(candidate.meta.id);
						strictEqual(current.current()?.sessionFormatVersion, CURRENT_SESSION_FORMAT_VERSION);
						current.append(turn("continued", "candidate"));
						deepStrictEqual(
							openSession(candidate.meta.id)
								.turns()
								.map((value) => (value as { turnId: string }).turnId),
							["candidate", "continued"],
						);
						current.tree();
					}
				} finally {
					await current.close();
				}
			});
		}

		it("reads the skill_retired and refused_prompt_bound evictions in a current ledger", async () => {
			const current = createSessionBundle({ bus: { emit() {} } } as unknown as DomainContext).contract;
			current.create({ cwd: scratch.dir });
			const candidate = createSession({ cwd: scratch.dir });
			const paths = sessionPaths(candidate.meta);
			await candidate.writer.close();
			appendSessionFileEntry(paths.current, entry("v7-user"));
			const item = (reason: string) => ({ ref: { entry: "v7-user" }, reason, tokensFreed: 1, marker: "" });
			appendSessionFileEntry(paths.current, {
				kind: "contextEviction",
				basis: "request-context",
				turnId: "v7-evict",
				parentTurnId: "v7-user",
				timestamp: at,
				policyId: "replay",
				trigger: "superseded",
				evicted: [item("skill_retired"), item("refused_prompt_bound")],
				tokensBefore: 2,
				tokensAfter: 0,
				pressureBefore: null,
				snapshotIdBefore: null,
			});
			try {
				current.switchBranch(candidate.meta.id);
				strictEqual(current.current()?.sessionFormatVersion, CURRENT_SESSION_FORMAT_VERSION);
				const read = readSessionFileEntries(paths.current).filter(isSessionEntry);
				deepStrictEqual(
					read.flatMap((value) => (value.kind === "contextEviction" ? value.evicted.map((one) => one.reason) : [])),
					["skill_retired", "refused_prompt_bound"],
				);
			} finally {
				await current.close();
			}
		});

		for (const operation of ["append", "replace", "off-current"] as const) {
			for (const mode of ["short", "zero", "throw"] as const) {
				it(`${operation} handles ${mode} byte writes without losing a later record`, async () => {
					const live = createSession({ cwd: scratch.dir });
					live.writer.append(turn("original"));
					const paths = sessionPaths(live.meta);
					const before = fs.readFileSync(paths.current);
					const write = () => {
						if (operation === "append") live.writer.append(turn("attempt", "original"));
						else if (operation === "replace") live.writer.replaceEntries([entry("attempt")]);
						else appendSessionFileEntry(paths.current, entry("attempt"));
					};
					try {
						withWriteFault(operation === "replace" ? `${paths.current}.tmp` : paths.current, mode, () => {
							if (mode === "short") write();
							else throws(write, /no progress|injected write failure/u);
						});
						if (mode !== "short") {
							deepStrictEqual(fs.readFileSync(paths.current), before);
							if (operation === "replace") strictEqual(fs.existsSync(`${paths.current}.tmp`), false);
						}
						const expected =
							mode === "short" ? (operation === "replace" ? ["attempt"] : ["original", "attempt"]) : ["original"];
						live.writer.append(turn("continued", expected.at(-1)));
						expected.push("continued");
						await live.writer.close();
						const warnings: unknown[] = [];
						const records = readSessionFileEntries(paths.current, { onWarning: (warning) => warnings.push(warning) }).slice(
							1,
						) as Array<{ turnId: string; payload: { text: string } }>;
						deepStrictEqual(warnings, []);
						deepStrictEqual(
							records.map((record) => record.turnId),
							expected,
						);
						ok(records.every((record) => record.payload.text === text));
						const tree = openSession(live.meta.id).tree();
						deepStrictEqual(
							tree.map((node) => node.id),
							expected,
						);
					} finally {
						await live.writer.close();
					}
				});
			}
		}

		it("reports rollback failure and separates its torn bytes before a later append", async () => {
			const live = createSession({ cwd: scratch.dir });
			live.writer.append(turn("original"));
			const paths = sessionPaths(live.meta);
			const original = fs.ftruncateSync;
			fs.ftruncateSync = () => {
				throw new Error("injected rollback failure");
			};
			syncBuiltinESMExports();
			try {
				withWriteFault(paths.current, "throw", () => {
					throws(
						() => live.writer.append(turn("failed", "original")),
						(error: unknown) => {
							ok(error instanceof AggregateError);
							deepStrictEqual(
								error.errors.map((cause: Error) => cause.message),
								["injected write failure", "injected rollback failure"],
							);
							return true;
						},
					);
				});
			} finally {
				fs.ftruncateSync = original;
				syncBuiltinESMExports();
			}
			try {
				live.writer.append(turn("continued", "original"));
				await live.writer.close();
				const warnings: unknown[] = [];
				const records = readSessionFileEntries(paths.current, { onWarning: (warning) => warnings.push(warning) }).slice(
					1,
				) as Array<{ turnId: string }>;
				strictEqual(warnings.length, 1);
				deepStrictEqual(
					records.map((record) => record.turnId),
					["original", "continued"],
				);
				const tree = openSession(live.meta.id).tree();
				deepStrictEqual(
					tree.map((node) => node.id),
					["original", "continued"],
				);
			} finally {
				await live.writer.close();
			}
		});

		it("does not leave an incomplete initial temp file for recovery to promote", () => {
			withWriteFault(/[\\/]current\.jsonl\.tmp$/u, "zero", () => {
				throws(() => createSession({ cwd: scratch.dir }), /no progress/u);
			});
			const files = fs.readdirSync(scratch.dir, { recursive: true }) as string[];
			// The ledger is written first, so a failed one publishes no record for /resume to refuse.
			strictEqual(
				files.some(
					(path) => path.endsWith("meta.json") || path.endsWith("current.jsonl.tmp") || path.endsWith("current.jsonl"),
				),
				false,
			);
		});

		it("resumes a persisted branch pin and appends from that selected leaf", async () => {
			const current = createSessionBundle({ bus: { emit() {} } } as unknown as DomainContext).contract;
			const branch = current.create({ cwd: scratch.dir });
			current.append(turn("root"));
			current.append(turn("tip", "root"));
			current.switchTurn("root");
			current.create({ cwd: scratch.dir });
			try {
				current.resume(branch.id);
				current.append(turn("alternate", "root"));
				await current.close();
				const reader = openSession(branch.id);
				strictEqual(reader.tree().at(-1)?.parentId, "root");
				deepStrictEqual(
					reader.tree().map((node) => node.id),
					["root", "tip", "alternate"],
				);
			} finally {
				await current.close();
			}
		});

		it("shares one frozen active path per ledger snapshot and leaf, extended on append and rebuilt on a branch switch", async () => {
			const current = createSessionBundle({ bus: { emit() {} } } as unknown as DomainContext).contract;
			const meta = current.create({ cwd: scratch.dir });
			const ids = (rows: ReadonlyArray<SessionEntry>) => rows.map((row) => row.turnId);
			const path = () => activePath(current.readEntries(), current.leafId(meta.id) ?? undefined);
			try {
				current.append(turn("root"));
				current.append(turn("a", "root"));
				current.append(turn("b", "a"));
				const linear = path();
				ok(Object.isFrozen(linear));
				strictEqual(path(), linear, "an unchanged snapshot and leaf return the same array");
				strictEqual(linear, current.readEntries(), "a linear session is its own active path");
				current.switchTurn("a");
				deepStrictEqual(ids(path()), ["root", "a"], "navigation re-selects without an append");
				current.append(turn("c", "a"));
				current.append(turn("d", "c"));
				const branched = path();
				ok(Object.isFrozen(branched));
				deepStrictEqual(ids(branched), ["root", "a", "c", "d"]);
				current.append(turn("e", "d"));
				deepStrictEqual(ids(path()), ["root", "a", "c", "d", "e"]);
				deepStrictEqual(path(), filterEntriesToActivePath(current.readEntries(), "e"));
				current.switchTurn("b");
				deepStrictEqual(ids(path()), ["root", "a", "b"]);
			} finally {
				await current.close();
			}
		});

		it("retains the original ledger and tree when temp publication fails", async () => {
			const live = createSession({ cwd: scratch.dir });
			live.writer.append(turn("original"));
			const paths = sessionPaths(live.meta);
			const before = fs.readFileSync(paths.current);
			const original = fs.renameSync;
			fs.renameSync = (source, target) => {
				if (String(target) === paths.current) throw new Error("injected publication failure");
				return original(source, target);
			};
			syncBuiltinESMExports();
			try {
				throws(() => live.writer.replaceEntries([entry("replacement")]), /injected publication failure/u);
			} finally {
				fs.renameSync = original;
				syncBuiltinESMExports();
			}
			try {
				deepStrictEqual(fs.readFileSync(paths.current), before);
				live.writer.append(turn("continued", "original"));
				await live.writer.close();
				deepStrictEqual(
					openSession(live.meta.id)
						.tree()
						.map((node) => node.id),
					["original", "continued"],
				);
			} finally {
				await live.writer.close();
			}
		});
		it("retains the debounced flush after a failed append without a later successful append", async (context) => {
			context.mock.timers.enable({ apis: ["setTimeout"] });
			const live = createSession({ cwd: scratch.dir });
			const paths = sessionPaths(live.meta);
			live.writer.append(turn("accepted"));
			const before = fs.readFileSync(paths.current);
			try {
				withWriteFault(
					paths.current,
					"throw",
					() => {
						throws(() => live.writer.append(turn("failed", "accepted")), /injected write failure/u);
					},
					3,
				);
				syncedPaths.length = 0;
				context.mock.timers.tick(500);
				const deadline = Date.now() + 2000;
				while (syncedPaths.length === 0 && Date.now() < deadline) {
					await new Promise<void>((resolveTick) => setImmediate(resolveTick));
				}
				deepStrictEqual(syncedPaths, [paths.current]);
				deepStrictEqual(fs.readFileSync(paths.current), before);
			} finally {
				await live.writer.close();
			}
		});

		for (const boundary of ["flushAppends", "close"] as const) {
			for (const failFlush of [false, true]) {
				it(`retains pending durability after failed append through ${boundary}, flush failure ${failFlush}`, async () => {
					const live = createSession({ cwd: scratch.dir });
					const paths = sessionPaths(live.meta);
					live.writer.append(turn("accepted"));
					const before = fs.readFileSync(paths.current);
					withWriteFault(
						paths.current,
						"throw",
						() => {
							throws(() => live.writer.append(turn("failed", "accepted")), /injected write failure/u);
						},
						3,
					);
					deepStrictEqual(fs.readFileSync(paths.current), before);
					syncedPaths.length = 0;
					const fsync = fs.fsyncSync;
					let hits = 0;
					try {
						if (failFlush) {
							const failOnCurrent = (target: string | undefined) => {
								if (target === paths.current) {
									hits += 1;
									throw new Error("injected flush failure");
								}
							};
							fs.fsyncSync = (fd) => {
								failOnCurrent(descriptorPaths.get(fd));
								fsync(fd);
							};
							if (boundary === "close") onAsyncSync = failOnCurrent;
							syncBuiltinESMExports();
							if (boundary === "flushAppends") throws(() => live.writer.flushAppends(), /injected flush failure/u);
							else await rejects(live.writer[boundary](), /injected flush failure/u);
							strictEqual(hits, 1);
							strictEqual(readSessionMeta(live.meta.id).endedAt, null);
							fs.fsyncSync = fsync;
							onAsyncSync = null;
							syncBuiltinESMExports();
						}
						const completion = live.writer[boundary]();
						// Async close finishes fsync/meta off the event loop; sync boundaries finish before settling.
						if (boundary === "close") await completion;
						ok(syncedPaths.includes(paths.current));
						if (boundary === "close") {
							deepStrictEqual(
								openSession(live.meta.id)
									.tree()
									.map((node) => node.id),
								["accepted"],
							);
							ok(readSessionMeta(live.meta.id).endedAt);
						} else await completion;
						deepStrictEqual(fs.readFileSync(paths.current), before);
					} finally {
						fs.fsyncSync = fsync;
						onAsyncSync = null;
						syncBuiltinESMExports();
						await live.writer.close();
					}
				});
			}
		}

		for (const rollbackFails of [false, true]) {
			it(`preserves write and close diagnostics with rollback failure ${rollbackFails}`, async () => {
				const live = createSession({ cwd: scratch.dir });
				live.writer.append(turn("accepted"));
				const paths = sessionPaths(live.meta);
				const close = fs.closeSync;
				const truncate = fs.ftruncateSync;
				let closeHits = 0;
				fs.closeSync = (fd) => {
					const target = descriptorPaths.get(fd);
					close(fd);
					if (target === paths.current) {
						closeHits += 1;
						throw new Error("injected close failure");
					}
				};
				if (rollbackFails)
					fs.ftruncateSync = () => {
						throw new Error("injected rollback failure");
					};
				syncBuiltinESMExports();
				try {
					withWriteFault(
						paths.current,
						"throw",
						() => {
							throws(
								() => live.writer.append(turn("failed", "accepted")),
								(error: unknown) => {
									ok(error instanceof AggregateError);
									strictEqual(error.errors[1].message, "injected close failure");
									if (rollbackFails) {
										ok(error.errors[0] instanceof AggregateError);
										deepStrictEqual(
											error.errors[0].errors.map((cause: Error) => cause.message),
											["injected write failure", "injected rollback failure"],
										);
									} else strictEqual(error.errors[0].message, "injected write failure");
									return true;
								},
							);
						},
						3,
					);
					strictEqual(closeHits, 1);
				} finally {
					fs.closeSync = close;
					fs.ftruncateSync = truncate;
					syncBuiltinESMExports();
				}
				try {
					live.writer.flushAppends();
					live.writer.append(turn("continued", "accepted"));
					await live.writer.close();
					const warnings: unknown[] = [];
					const records = readSessionFileEntries(paths.current, { onWarning: (warning) => warnings.push(warning) }).slice(
						1,
					) as Array<{ turnId: string }>;
					deepStrictEqual(
						records.map((record) => record.turnId),
						["accepted", "continued"],
					);
					strictEqual(warnings.length, rollbackFails ? 1 : 0);
				} finally {
					await live.writer.close();
				}
			});
		}

		for (const transition of ["resume", "switchBranch"] as const) {
			for (const version of [CURRENT_SESSION_FORMAT_VERSION - 1, CURRENT_SESSION_FORMAT_VERSION + 1]) {
				it(`${transition} refuses version ${version} before publishing recovery files`, async () => {
					const events: unknown[] = [];
					const current = createSessionBundle({
						bus: { emit: (...args: unknown[]) => events.push(args) },
					} as unknown as DomainContext).contract;
					const old = current.create({ cwd: scratch.dir });
					// Opening the old session publishes session.opened; only the failed transition must publish nothing.
					events.length = 0;
					current.append(turn("old"));
					const candidate = createSession({ cwd: scratch.dir });
					candidate.writer.append(turn("candidate"));
					await candidate.writer.close();
					const paths = sessionPaths(candidate.meta);
					fs.writeFileSync(
						paths.meta,
						JSON.stringify({ ...readSessionMeta(candidate.meta.id), sessionFormatVersion: version }),
					);
					fs.renameSync(paths.current, `${paths.current}.tmp`);
					const preservedPaths = [paths.meta, `${paths.current}.tmp`, sessionPaths(old).meta, sessionPaths(old).current];
					const before = preservedPaths.map((path) => fs.readFileSync(path));
					try {
						throws(() => current[transition](candidate.meta.id), /unsupported format version|newer PanCode/u);
						strictEqual(fs.existsSync(paths.current), false);
						deepStrictEqual(
							preservedPaths.map((path) => fs.readFileSync(path)),
							before,
						);
						strictEqual(current.current()?.id, old.id);
						deepStrictEqual(events, []);
						current.append(turn("continued", "old"));
						deepStrictEqual(
							openSession(old.id)
								.tree()
								.map((node) => node.id),
							["old", "continued"],
						);
					} finally {
						await current.close();
					}
				});
			}
			it(`${transition} reopens in one metadata publication`, async () => {
				const current = createSessionBundle({ bus: { emit: () => {} } } as unknown as DomainContext).contract;
				const old = current.create({ cwd: scratch.dir });
				const candidate = createSession({ cwd: scratch.dir });
				await candidate.writer.close();
				const paths = sessionPaths(candidate.meta);
				const before = fs.readFileSync(paths.meta);
				const rename = fs.renameSync;
				let publications = 0;
				let refuse = true;
				fs.renameSync = (from, to) => {
					if (resolve(to.toString()) !== resolve(paths.meta)) return rename(from, to);
					publications += 1;
					if (refuse) throw new Error("injected metadata publication failure");
					return rename(from, to);
				};
				syncBuiltinESMExports();
				try {
					throws(() => current[transition](candidate.meta.id), /injected metadata publication failure/u);
					deepStrictEqual(fs.readFileSync(paths.meta), before);
					strictEqual(current.current()?.id, old.id);
					refuse = false;
					publications = 0;
					current[transition](candidate.meta.id);
					strictEqual(publications, 1);
					strictEqual(readSessionMeta(candidate.meta.id).endedAt, null);
					strictEqual(readSessionMeta(candidate.meta.id).sessionFormatVersion, CURRENT_SESSION_FORMAT_VERSION);
				} finally {
					fs.renameSync = rename;
					syncBuiltinESMExports();
					await current.close();
				}
			});
			it(`${transition} refuses a ledger without a session header and keeps both lifecycle states`, async () => {
				const events: unknown[] = [];
				const current = createSessionBundle({
					bus: { emit: (...args: unknown[]) => events.push(args) },
				} as unknown as DomainContext).contract;
				const old = current.create({ cwd: scratch.dir });
				// Opening the old session publishes session.opened; only the failed transition must publish nothing.
				events.length = 0;
				current.append(turn("old"));
				const candidate = createSession({ cwd: scratch.dir });
				await candidate.writer.close();
				const paths = sessionPaths(candidate.meta);
				fs.writeFileSync(paths.current, `${JSON.stringify(entry("candidate"))}\n`);
				const preservedPaths = [paths.meta, paths.current, sessionPaths(old).meta, sessionPaths(old).current];
				const before = preservedPaths.map((path) => fs.readFileSync(path));
				ok(readSessionMeta(candidate.meta.id).endedAt);
				try {
					throws(() => current[transition](candidate.meta.id), /no session header/u);
					deepStrictEqual(
						preservedPaths.map((path) => fs.readFileSync(path)),
						before,
					);
					strictEqual(current.current()?.id, old.id);
					strictEqual(current.current()?.endedAt, null);
					deepStrictEqual(events, []);
					current.append(turn("continued", "old"));
					deepStrictEqual(
						openSession(old.id)
							.tree()
							.map((node) => node.id),
						["old", "continued"],
					);
				} finally {
					await current.close();
				}
			});
		}
	});

	describe("dispatch scope notices", () => {
		it("persist in the session record so a warning is checkable after the fact", async () => {
			const scratch = await isolatePancodeEnv("pancode-scope-notice-");
			const bus = createTelemetryHub();
			const bundle = createSessionBundle({ bus } as unknown as DomainContext);
			try {
				await bundle.extension.start();
				const message = "warning: parallel tasks declare overlapping intent.write_roots; their changes may conflict:";
				bus.emit("run.scope_notice_raised", { code: "write_roots_overlap", level: "warning", message });
				bundle.contract.create({ cwd: scratch.dir });
				bus.emit("run.scope_notice_raised", { code: "write_roots_overlap", level: "warning", message });
				bus.emit("run.scope_notice_raised", { code: "not_a_notice", level: "warning", message } as never);
				const notices = bundle.contract
					.readEntries()
					.filter((entry) => entry.kind === "custom" && entry.customType === "pancode.scope-notice");
				strictEqual(notices.length, 1);
				deepStrictEqual((notices[0] as { data?: unknown }).data, {
					code: "write_roots_overlap",
					level: "warning",
					message,
				});
				strictEqual(notices[0]?.parentTurnId, null);
				// A notice raised after a turn hangs off that turn, so /fork and /tree keep it on its branch.
				const turn = bundle.contract.append({ id: "turn-1", parentId: null, kind: "user", payload: { text: "go" } });
				bus.emit("run.scope_notice_raised", { code: "write_roots_overlap", level: "warning", message });
				const later = bundle.contract
					.readEntries()
					.filter((entry) => entry.kind === "custom" && entry.customType === "pancode.scope-notice");
				strictEqual(later.length, 2);
				strictEqual(later[1]?.parentTurnId, turn.id);
			} finally {
				await bundle.extension.stop?.();
				scratch.restore();
			}
		});
	});
});

describe("prior-session-hint", () => {
	function sessionMetaJson(
		id: string,
		cwd: string,
		createdAt: string,
		endedAt: string | null,
		extra: Record<string, unknown> = {},
	): string {
		return JSON.stringify({
			id,
			cwd,
			cwdHash: cwdHash(cwd),
			createdAt,
			endedAt,
			pancodeVersion: "0.9.2",
			sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
			...extra,
		});
	}

	function sessionHeader(id: string, cwd: string, timestamp: string) {
		return { type: "session", version: CURRENT_SESSION_FORMAT_VERSION, id, timestamp, cwd };
	}

	it("selects a recent closed session with two operator turns, excluding fork ancestors", async () => {
		const env = await isolatePancodeEnv("pancode-prior-session-");
		try {
			const cwd = join(env.dir, "project");
			const root = join(pancodeStateDir(), "sessions", cwdHash(cwd));
			const now = Date.now();
			const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
			const write = (id: string, parent: string | null, minutesAgo: number, count: number) => {
				const dir = join(root, id);
				mkdirSync(dir, { recursive: true });
				writeFileSync(
					join(dir, "meta.json"),
					sessionMetaJson(id, cwd, at(30), id === "current" ? null : at(minutesAgo), { parentSessionId: parent }),
				);
				const entries = [
					sessionHeader(id, cwd, at(30)),
					...Array.from({ length: count }, (_, index) => ({
						kind: "message",
						turnId: `${id}-${index}`,
						parentTurnId: null,
						timestamp: at(30 - index),
						role: "user",
						payload: { text: `task ${id}` },
					})),
				];
				writeFileSync(join(dir, "current.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			};
			write("grandparent", null, 3, 2);
			write("parent", "grandparent", 4, 2);
			write("independent", null, 5, 2);
			write("one-turn", null, 1, 1);
			write("current", "parent", 0, 0);
			write("future-closed", null, -5, 2);
			strictEqual(
				latestPriorSession(cwd, "", now)?.id,
				"grandparent",
				"a closed session is eligible without a ten-minute wait",
			);
			strictEqual(latestPriorSession(cwd, "current", now)?.id, "independent", "neither fork ancestor is prior");
			strictEqual(
				latestPriorSession(cwd, "", now, 1)?.id,
				"one-turn",
				"the TUI's last here counts a one-question session",
			);
			const facts = sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n");
			match(facts, new RegExp(at(1).replaceAll(".", "\\.")));
			match(
				sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n"),
				/Answer "last time" from this record; git log is not session history/,
			);
		} finally {
			env.restore();
		}
	});

	it("redacts secret-shaped text the prior-session line quotes from another session's first prompt", async () => {
		const env = await isolatePancodeEnv("pancode-prior-session-secret-");
		try {
			const cwd = join(env.dir, "project");
			const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd), "earlier");
			mkdirSync(dir, { recursive: true });
			const now = Date.now();
			const at = new Date(now - 60_000).toISOString();
			writeFileSync(join(dir, "meta.json"), sessionMetaJson("earlier", cwd, at, at));
			// Built from parts so secret scanners do not read the AWS documentation example key as a leak.
			const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
			const turns = [
				sessionHeader("earlier", cwd, at),
				...[0, 1].map((index) => ({
					kind: "message",
					turnId: `t${index}`,
					parentTurnId: null,
					timestamp: at,
					role: "user",
					payload: { text: `use ${awsKey}, MY_API_KEY=hunter2value, --token tokenvalue1 PASSWD=abc123` },
				})),
			];
			writeFileSync(join(dir, "current.jsonl"), `${turns.map((turn) => JSON.stringify(turn)).join("\n")}\n`);
			const facts = sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n");
			match(facts, /Last recorded session here/);
			doesNotMatch(facts, new RegExp(`${awsKey}|hunter2value|tokenvalue1|abc123`));
		} finally {
			env.restore();
		}
	});

	it("a session recorded with memory off offers its id and time, never its words", async () => {
		const env = await isolatePancodeEnv("pancode-prior-session-off-");
		try {
			const cwd = join(env.dir, "project");
			const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd), "unrecorded");
			mkdirSync(dir, { recursive: true });
			const now = Date.now();
			const at = new Date(now - 60_000).toISOString();
			writeFileSync(join(dir, "meta.json"), sessionMetaJson("unrecorded", cwd, at, at));
			const base = { parentTurnId: null, timestamp: at };
			const entries = [
				sessionHeader("unrecorded", cwd, at),
				{ ...base, kind: "custom", turnId: "m1", customType: "pancode_memory_off", data: {} },
				{ ...base, kind: "message", turnId: "u1", role: "user", payload: { text: "first prompt words" } },
				{ ...base, kind: "message", turnId: "u2", role: "user", payload: { text: "second prompt" } },
			];
			writeFileSync(join(dir, "current.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			const facts = sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n");
			match(facts, /Last recorded session here, [^:]+:\d+:[^:]+: unrecorded\./);
			doesNotMatch(facts, /first prompt words/);
		} finally {
			env.restore();
		}
	});

	it("a session holding an information-flow restriction offers its id and time, never its words", async () => {
		const env = await isolatePancodeEnv("pancode-prior-session-flow-");
		try {
			const cwd = join(env.dir, "project");
			const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd), "labeled");
			mkdirSync(dir, { recursive: true });
			const now = Date.now();
			const at = new Date(now - 60_000).toISOString();
			writeFileSync(join(dir, "meta.json"), sessionMetaJson("labeled", cwd, at, at));
			const base = { parentTurnId: null, timestamp: at };
			const entries = [
				sessionHeader("labeled", cwd, at),
				{ ...base, kind: "message", turnId: "u1", role: "user", payload: { text: "first prompt words" } },
				{ ...base, kind: "custom", turnId: "f1", customType: "pancode_flow_restrictions", data: { set: {} } },
				{ ...base, kind: "sessionInfo", turnId: "n1", name: "name after the read" },
				{ ...base, kind: "message", turnId: "u2", role: "user", payload: { text: "second prompt" } },
			];
			writeFileSync(join(dir, "current.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			const facts = sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n");
			match(facts, /Last recorded session here, [^:]+:\d+:[^:]+: labeled\./);
			doesNotMatch(facts, /first prompt words|name after the read/);
		} finally {
			env.restore();
		}
	});

	it("skips a newer unreadable session and still finds the previous readable session", async () => {
		const env = await isolatePancodeEnv("pancode-prior-session-unreadable-");
		try {
			const cwd = join(env.dir, "project");
			const root = join(pancodeStateDir(), "sessions", cwdHash(cwd));
			const now = Date.now();
			const newer = new Date(now - 60_000).toISOString();
			const older = new Date(now - 120_000).toISOString();
			const badDir = join(root, "newer-unreadable");
			const goodDir = join(root, "older-readable");
			mkdirSync(badDir, { recursive: true });
			mkdirSync(goodDir, { recursive: true });
			writeFileSync(join(badDir, "meta.json"), sessionMetaJson("newer-unreadable", cwd, newer, newer));
			writeFileSync(
				join(badDir, "current.jsonl"),
				`${JSON.stringify(sessionHeader("newer-unreadable", cwd, newer))}\n${JSON.stringify({ kind: "modelChange", turnId: "m1", parentTurnId: null, timestamp: newer, provider: "p", modelId: "m", target: "old" })}\n`,
			);
			writeFileSync(join(goodDir, "meta.json"), sessionMetaJson("older-readable", cwd, older, older));
			const goodTurns = [
				sessionHeader("older-readable", cwd, older),
				...[0, 1].map((index) => ({
					kind: "message",
					turnId: `g-${index}`,
					parentTurnId: null,
					timestamp: older,
					role: "user",
					payload: { text: `readable prompt ${index}` },
				})),
			];
			writeFileSync(join(goodDir, "current.jsonl"), `${goodTurns.map((turn) => JSON.stringify(turn)).join("\n")}\n`);
			strictEqual(latestPriorSession(cwd, "current", now)?.id, "older-readable");
		} finally {
			env.restore();
		}
	});
});
