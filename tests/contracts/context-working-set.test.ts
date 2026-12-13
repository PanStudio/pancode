// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, notDeepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it, type TestContext } from "node:test";
import { decodeHTML } from "entities";
import { marked, type Tokens } from "marked";
import { Type } from "typebox";
import { codexAccountScope } from "../../src/core/codex-account.js";
import { DEFAULT_SETTINGS, DEFAULT_WORKING_SET_SETTINGS } from "../../src/core/defaults.js";
import type { DomainContext } from "../../src/core/domain-loader.js";
import { type ProviderCheckpoint, prepareProviderCheckpoint } from "../../src/core/provider-checkpoint.js";
import { mainRoute } from "../../src/core/route-layers.js";
import { withTelemetryContext } from "../../src/core/telemetry/context.js";
import type { EventPayload } from "../../src/core/telemetry/events.js";
import { readWorkerTelemetryFrame } from "../../src/core/telemetry/forwarder.js";
import type { ContextFoldPayload } from "../../src/core/telemetry/live-events.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import { scanTelemetrySegment } from "../../src/core/telemetry/segment.js";
import { runBootstrap } from "../../src/domains/context/bootstrap.js";
import { acceptHandbookProposal, proposalId } from "../../src/domains/context/bootstrap-proposals.js";
import type { LiveBudgetView } from "../../src/domains/context/budget/live-view.js";
import { setCodewikiInProcessForTesting } from "../../src/domains/context/codewiki/coordinator.js";
import {
	applyInitImplications,
	bootstrapInputFromInitOptions,
	validateInitOptions,
} from "../../src/domains/context/init-options.js";
import { runContextRefresh } from "../../src/domains/context/refresh.js";
import { readPancodeState, writePancodeState } from "../../src/domains/context/state.js";
import { assembleWikiTree } from "../../src/domains/context/wiki/assemble.js";
import { readWikiPage } from "../../src/domains/context/wiki/frontmatter.js";
import { createWorkerContextGuard } from "../../src/domains/context/worker/pressure.js";
import { EMPTY_WORKING_SET_VIEW, type PolicyInput } from "../../src/domains/context/working-set/contract.js";
import { planEviction } from "../../src/domains/context/working-set/engine.js";
import { foldWorkingSet } from "../../src/domains/context/working-set/fold.js";
import type { PathIndex } from "../../src/domains/context/working-set/path-index.js";
import { structuralV2Policy } from "../../src/domains/context/working-set/policies/structural.js";
import { projectWorkingSet } from "../../src/domains/context/working-set/project.js";
import { isProtected } from "../../src/domains/context/working-set/protect.js";
import {
	buildRecallFields,
	recallableRefListing,
	recallErrorMessage,
	resolveRecall,
} from "../../src/domains/context/working-set/recall.js";
import { selectSuperseded } from "../../src/domains/context/working-set/superseded.js";
import { selectVisibleEntries } from "../../src/domains/context/working-set/visible.js";
import type { DispatchContract, DispatchRequest } from "../../src/domains/dispatch/contract.js";
import type { RunResultDraft } from "../../src/domains/dispatch/types.js";
import type { MiddlewareToolChoiceControl } from "../../src/domains/middleware/tool-choice-control.js";
import type { ProvidersContract } from "../../src/domains/providers/contract.js";
import { resolveRuntimeConnection } from "../../src/domains/providers/runtime-resolution.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import {
	captureContextSnapshot,
	reconcileSnapshot,
	snapshotInputTokens,
} from "../../src/domains/session/context-accounting.js";
import type {
	ContinuityCheckpointPayload,
	HandoffEvent,
	HandoffIdentity,
} from "../../src/domains/session/continuity/contract.js";
import { resolveContinuityProjection } from "../../src/domains/session/continuity/projection.js";
import type { SessionContract, SessionEntryInput } from "../../src/domains/session/contract.js";
import type { MessageEntry, SessionEntry } from "../../src/domains/session/entries.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { recoveryAttemptHasOutput } from "../../src/domains/session/retry.js";
import { openCallJournal, readCallJournal } from "../../src/domains/telemetry/call-journal.js";
import {
	freshShareSource,
	planShare,
	resolveShareScopes,
	verifyShareArchive,
	writeShare,
} from "../../src/domains/telemetry/share.js";
import { createEngineAgent, type EngineAgentHandle } from "../../src/engine/agent.js";
import { engineStreamSimple } from "../../src/engine/api-registry.js";
import { registerPancodeApiProviders } from "../../src/engine/apis/index.js";
import { openAICompletionsApiProvider } from "../../src/engine/apis/openai-completions.js";
import { callRepeatsAsRead } from "../../src/engine/loop-guard.js";
import { effectiveCallIdentity } from "../../src/engine/loop-guard-repeat.js";
import { lockedSynthesisFallbackText } from "../../src/engine/loop-guard-synthesis.js";
import { engineModels } from "../../src/engine/models.js";
import { runPrewarmRound } from "../../src/engine/prewarm.js";
import { createRequestStructures } from "../../src/engine/request-structure.js";
import { openSession } from "../../src/engine/session.js";
import type { AgentMessage, EngineModel, ProviderCheckpointHandle, Usage } from "../../src/engine/types.js";
import { startWorkerRun } from "../../src/engine/worker-runtime.js";
import { lastToolCallOf } from "../../src/session-control/continuation-tool-call.js";
import { createHostInserts } from "../../src/session-control/host-inserts.js";
import {
	buildModelReplayAgentMessagesFromTurns,
	renderModelReplay,
} from "../../src/session-control/model-session-replay.js";
import { resolveFitOutputReserve } from "../../src/session-control/output-reserve.js";
import { RunEvidenceLog } from "../../src/session-control/run-evidence.js";
import { parseSlashCommand } from "../../src/session-control/slash-commands.js";
import {
	createStepStartTracker,
	sessionStepChainStore,
	stepTurnOutcome,
} from "../../src/session-control/step-start.js";
import { thinkingLengthRecoveryMessages } from "../../src/session-control/thinking-length-recovery.js";
import { buildHarnessReview } from "../../src/tools/context/harness-review.js";
import { createContextTool } from "../../src/tools/context/index.js";
import { createContextToolSurface } from "../../src/tools/context/surface.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";
import { runResultPath } from "../../src/tools/worker-evidence.js";
import {
	CAPTURE_TARGET_B,
	type CapturedRequest,
	type CaptureReply,
	type CaptureScript,
	type CaptureServer,
	chatHarness,
	contextElements,
	startCaptureServer,
	tapEngineApi,
	wireElements,
} from "../harness/context-capture.js";
import { admit, handoffPolicy } from "../harness/continuity-fixture.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

/** Gives each test of the enclosing suite a fresh PanCode home and an empty project directory under it as its cwd. */
function useScratchProject(prefix: string): void {
	let env: IsolatedPancodeEnv;
	let previousCwd: string;
	beforeEach(async () => {
		env = await isolatePancodeEnv(prefix);
		previousCwd = process.cwd();
		const project = path.join(env.dir, "project");
		mkdirSync(project);
		process.chdir(project);
	});
	afterEach(() => {
		process.chdir(previousCwd);
		env.restore();
	});
}

before(() => setCodewikiInProcessForTesting(true));
after(() => setCodewikiInProcessForTesting(false));

const AT = "2026-09-21T09:00:00.000Z";

describe("context fold witnesses", () => {
	useScratchProject("context-fold-witnesses-");

	const STEP = "extension_wtfp__next_step";

	const newSession = (): SessionContract =>
		createSessionBundle({ bus: { emit() {} } } as unknown as DomainContext).contract;

	function appendEntries(session: SessionContract, entries: SessionEntry[]) {
		for (const entry of entries) session.appendEntry(entry as SessionEntryInput);
	}

	const READ = "read";

	const noDeclared = () => undefined;

	/** What S0 selects over the replay of `entries`, classified by the loop guard as the session classifies. */
	function superseded(entries: ReadonlyArray<SessionEntry>) {
		return selectSuperseded({
			entries,
			sourceIds: renderModelReplay(entries).sourceIds,
			view: foldWorkingSet(entries),
			classify: (name, args) => ({
				identity: effectiveCallIdentity(name, args),
				read: callRepeatsAsRead(name, args, noDeclared),
			}),
		});
	}

	function message(
		turnId: string,
		parentTurnId: string | null,
		role: MessageEntry["role"],
		payload: unknown,
	): MessageEntry {
		return { kind: "message", turnId, parentTurnId, timestamp: AT, role, payload };
	}

	const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
		type: "toolCall",
		id,
		name,
		arguments: args,
	});

	function callRow(turnId: string, parent: string, ...content: ReturnType<typeof toolCall>[]) {
		return message(turnId, parent, "assistant", { content, stopReason: "toolUse" });
	}

	function readCall(turnId: string, parent: string, id: string, file: string) {
		return callRow(turnId, parent, toolCall(id, READ, { path: file }));
	}

	function stepCall(turnId: string, parent: string, id: string) {
		return callRow(turnId, parent, toolCall(id, STEP, {}));
	}

	function resultRow(
		turnId: string,
		parentTurnId: string,
		id: string,
		toolName: string,
		text: string,
		details?: unknown,
	) {
		return message(turnId, parentTurnId, "tool_result", {
			toolCallId: id,
			toolName,
			result: { content: [{ type: "text", text }], ...(details === undefined ? {} : { details }) },
		});
	}

	function readResult(turnId: string, parent: string, id: string, text: string, details?: unknown) {
		return resultRow(turnId, parent, id, READ, text, details);
	}

	function eviction(turnId: string, parentTurnId: string, refs: string[]): SessionEntry {
		return {
			kind: "contextEviction",
			basis: "request-context",
			turnId,
			parentTurnId,
			timestamp: AT,
			policyId: "structural-v2",
			trigger: "pressure",
			tokensBefore: 60_000,
			tokensAfter: 20_000,
			pressureBefore: 0.9,
			snapshotIdBefore: null,
			evicted: refs.map((entry, index) => ({
				alias: `r${index + 1}`,
				ref: { entry },
				reason: "age_horizon" as const,
				tokensFreed: 8_000,
				marker: `[evicted ${entry} as r${index + 1}]`,
			})),
		};
	}

	/** A body of `bytes` ASCII bytes that names its owner, so a request shows which copy it kept. */
	const body = (owner: string, bytes: number): string => `${owner}:`.padEnd(bytes, "x");

	const requestText = (messages: ReadonlyArray<AgentMessage>): string => JSON.stringify(messages);

	const withoutSystem = (request: CapturedRequest): string[] =>
		wireElements(request).filter((element) => !element.startsWith("system:"));

	async function captureServer(t: TestContext, script: CaptureScript = () => ({ text: "answered" })) {
		const server = await startCaptureServer(script);
		t.after(() => server.close());
		return server;
	}

	const READ_SIZE = 33 * 1024;

	const OLDER = body("OLDER", READ_SIZE);

	function repeatedReads(older: string, newer: string, details?: unknown, parent: string | null = null): SessionEntry[] {
		return [
			message("u1", parent, "user", { text: "read it twice" }),
			readCall("a1", "u1", "c1", "src/big.ts"),
			readResult("r1", "a1", "c1", older),
			readCall("a2", "r1", "c2", "src/big.ts"),
			readResult("r2", "a2", "c2", newer, details),
		];
	}

	const readComplete = () => message("a3", "r2", "assistant", { content: [{ type: "text", text: "read" }] });

	/** A closed on-disk session with two identical reads, ready for an uncached reopen. */
	async function seedReadSession(server: CaptureServer, ...tail: SessionEntry[]): Promise<string> {
		const seed = chatHarness({ server, route: { caching: false } });
		try {
			const { id } = seed.session.create({ cwd: process.cwd() });
			appendEntries(seed.session, [...repeatedReads(OLDER, body("NEWER", READ_SIZE)), readComplete(), ...tail]);
			return id;
		} finally {
			await seed.close();
		}
	}

	describe("W12 (F14 -> CF-9): native checkpoint handles in the entry digest", () => {
		it("two different native handles hash to different entry digests", () => {
			const model = engineModels.getModel("openai-codex", "gpt-6-luna");
			ok(model);
			const withHandle = (digest: string) => ({
				systemPrompt: "system",
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: "continue" }],
						timestamp: 1,
						pancodeProviderCheckpoint: { version: 1, digest: digest.repeat(64), outputTokens: 5 },
					},
				],
			});
			const a = createRequestStructures()(model, withHandle("a") as never);
			const b = createRequestStructures()(model, withHandle("b") as never);
			notDeepStrictEqual(a.entries, b.entries, "a different native handle is a different element");
		});
	});

	describe("W6 (F7 -> CF-7): the worker guard's target and band", () => {
		function user(text: string): AgentMessage {
			return { role: "user", content: text, timestamp: 1 };
		}
		function assistant(id: string, file: string): AgentMessage {
			return {
				role: "assistant",
				content: [{ type: "toolCall", id, name: READ, arguments: { path: file } }],
				stopReason: "toolUse",
				timestamp: 2,
				api: "openai-completions",
				provider: "openai",
				model: "fixture",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
		}
		function result(id: string, text: string): AgentMessage {
			return {
				role: "toolResult",
				toolCallId: id,
				toolName: READ,
				content: [{ type: "text", text }],
				isError: false,
				timestamp: 3,
			};
		}

		it("a worker at threshold does not evict again on the next small round", () => {
			const archived: string[] = [];
			const guard = createWorkerContextGuard((ref) => {
				archived.push(ref);
				return `/evidence/${ref}.json`;
			});
			const input = { systemPrompt: "worker", tools: [], contextWindow: 20_000, outputReserve: () => 500 };
			const messages: AgentMessage[] = [user("survey the package")];
			guard({ ...input, messages });
			// Each round reads one file of about 6% of the window, well under the 10% band.
			const counts: number[] = [];
			for (let round = 0; round < 24; round++) {
				messages.push(assistant(`read-${round}`, `src/f${round}.ts`), result(`read-${round}`, body(`f${round}`, 4_800)));
				guard({ ...input, messages });
				counts.push(archived.length);
			}
			const first = counts.findIndex((count) => count > 0);
			ok(first >= 0, "the fixture crosses the threshold");
			// After a batch to the target, the next round grows the request by less than the band and evicts nothing.
			strictEqual(counts[first + 1], counts[first], `rounds evicting: ${counts.join(",")}`);
		});
	});

	describe("W7 (F8 -> CF-8): the step chain lives in the stream", () => {
		const BODY = "Advance the paper one step: call extension_wtfp__next_step, run the step it returns, then summarize.";
		const constraints = { turnPolicy: { mode: "step" as const, stepTool: STEP, template: "wtfp:advance" } };

		it("a step chain reopened mid-pipeline still leads the next step", async () => {
			const session = newSession();
			try {
				session.create({ cwd: process.cwd() });
				const sessionId = session.current()?.id ?? null;
				ok(sessionId);
				const store = sessionStepChainStore(session, () => session.readEntries());
				const at = (leafTurnId: string | null) => ({ sessionId, leafTurnId });
				/** One step turn on the ledger: its user row, the step call and result, then the settled leaf. */
				const stepTurn = (id: string, parent: string | null, userText: string, final: AgentMessage | null): string => {
					appendEntries(session, [
						message(`${id}-u`, parent, "user", { text: userText }),
						stepCall(`${id}-a`, `${id}-u`, `${id}-c`),
						resultRow(`${id}-r`, `${id}-a`, `${id}-c`, STEP, "step ran"),
						message(`${id}-z`, `${id}-r`, "assistant", final),
					]);
					return `${id}-z`;
				};
				const said = (text: string) =>
					({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" }) as unknown as AgentMessage;

				// Step one: the user row holds the decorated prompt; the chain's body is the operator's own text.
				const live = createStepStartTracker(store);
				strictEqual(live.begin(constraints, BODY, false, at(null)), null);
				const leaf1 = stepTurn("s1", null, `<reminder>tests are red</reminder>\n\n${BODY}`, said("Step one ran."));
				live.settle(constraints, "Step one ran: drafted intro.", true, at(leaf1), "s1-u");

				// What a reopen sees: a new process, a new tracker, the same session standing on the settled leaf.
				const reopened = createStepStartTracker(store);
				const lead = reopened.begin(constraints, "continue", true, at(leaf1));
				ok(lead?.includes("Step one ran: drafted intro."), "the reopened chain leads with the settled step's summary");
				ok(lead?.includes(BODY) && !lead.includes("<reminder>"), "the body is the operator's text, not the user row");
				const leaf2 = stepTurn("s2", leaf1, "continue", said("Step two ran."));
				reopened.settle(constraints, "Step two ran: drafted methods.", true, at(leaf2), "s2-u");

				// Step three ends on a terminal tool: its leaf is a synthetic assistant with no text.
				const mid = createStepStartTracker(store);
				ok(mid.begin(constraints, "continue", true, at(leaf2))?.includes("Step two ran: drafted methods."));
				const leaf3 = stepTurn("s3", leaf2, "continue", {
					role: "assistant",
					content: [],
					stopReason: "stop",
					synthetic: true,
				} as unknown as AgentMessage);
				mid.settle(constraints, "Step three ran: drafted results.", true, at(leaf3), "s3-u");
				const third = createStepStartTracker(store).begin(constraints, "continue", true, at(leaf3));
				ok(third?.includes("Step three ran: drafted results.") && third.includes(BODY), "reopened at a terminal leaf");
				const record = store.read(leaf3);
				ok(record !== null && !("cleared" in record));
				deepStrictEqual([record.body, record.bodyTurnId, record.settledLeaf], [BODY, "s1-u", leaf3]);

				// A changed template does not continue the chain.
				const otherTemplate = { turnPolicy: { ...constraints.turnPolicy, template: "wtfp:review" } };
				strictEqual(createStepStartTracker(store).begin(otherTemplate, BODY, false, at(leaf3)), null);

				// Away and back: the navigation clears the chain on the leaf it leaves.
				const away = createStepStartTracker(store);
				ok(away.begin(constraints, "continue", true, at(leaf3)));
				const leaf4 = stepTurn("s4", leaf3, "continue", said("Step four ran."));
				away.settle(constraints, "Step four ran: drafted discussion.", true, at(leaf4), "s4-u");
				away.reset(at(leaf4), "s1-u");
				away.reset(at("s1-u"), leaf4);
				strictEqual(away.begin(constraints, "continue", true, at(leaf4)), null);
				strictEqual(createStepStartTracker(store).begin(constraints, "continue", true, at(leaf4)), null);

				// A dirty settlement drops the chain at the leaf it left.
				const dirty = createStepStartTracker(store);
				ok(dirty.begin(constraints, "continue", true, at(leaf3)));
				const leaf5 = stepTurn("s5", leaf3, "continue", said("Stopped mid-step."));
				dirty.settle(constraints, "Stopped mid-step.", false, at(leaf5), "s5-u");
				strictEqual(createStepStartTracker(store).begin(constraints, "continue", true, at(leaf5)), null);

				/** A live tracker that just settled step `id` after step three. */
				const settledStep = (id: string) => {
					const tracker = createStepStartTracker(store);
					ok(tracker.begin(constraints, "continue", true, at(leaf3)));
					const leaf = stepTurn(id, leaf3, "continue", said(`Step ${id} ran.`));
					tracker.settle(constraints, `Step ${id} ran.`, true, at(leaf), `${id}-u`);
					return { tracker, leaf };
				};
				/** What a reopen does first: replay the session onto its leaf. */
				const reopen = (leaf: string) => {
					const tracker = createStepStartTracker(store);
					tracker.reset({ sessionId, leafTurnId: null }, leaf);
					return tracker;
				};
				// m2b-D1: /tree away from a settled step leaf and back runs on full history, live and after a reopen alike.
				const awayAndBack = (tracker: ReturnType<typeof createStepStartTracker>, leaf: string) => {
					tracker.reset(at(leaf), "s1-u");
					tracker.reset(at("s1-u"), leaf);
					return tracker.begin(constraints, "continue", true, at(leaf));
				};
				const settled = settledStep("s6");
				const reopenedLeaf = settledStep("s7").leaf;
				deepStrictEqual(
					[awayAndBack(settled.tracker, settled.leaf), awayAndBack(reopen(reopenedLeaf), reopenedLeaf)],
					[null, null],
				);

				// A session switch writes nothing into the session left: returning resumes its chain, as a reopen does.
				const switchedLeaf = settledStep("s8").leaf;
				const switched = reopen(switchedLeaf);
				// chat-loop resets after the switch: the session is already the new one, the leaf still the one left.
				switched.reset({ sessionId: "other-session", leafTurnId: switchedLeaf }, "other-leaf");
				switched.reset({ sessionId, leafTurnId: "other-leaf" }, switchedLeaf);
				const resumed = switched.begin(constraints, "continue", true, at(switchedLeaf));
				ok(resumed?.includes("Step s8 ran."));
				strictEqual(reopen(switchedLeaf).begin(constraints, "continue", true, at(switchedLeaf)), resumed);

				// /tree draws a step checkpoint on the path it compacted, not as a sibling of the next step's turn.
				const checkpointId = "s9-checkpoint";
				session.appendEntry({
					kind: "compactionSummary",
					turnId: checkpointId,
					parentTurnId: reopenedLeaf,
					summary: "Step checkpoint.",
					tokensBefore: 100,
					firstKeptTurnId: "",
					messagesSummarized: 4,
					isSplitTurn: false,
					trigger: "step",
				} as SessionEntryInput);
				stepTurn("s9", reopenedLeaf, "continue", said("Step nine ran."));
				const tree = session.tree();
				deepStrictEqual(tree.nodesById[reopenedLeaf]?.children, [checkpointId]);
				strictEqual(tree.nodesById["s9-u"]?.parentId, checkpointId);

				// Astra #9: steps settled at A then B; /tree from B back to A starts the template over, live and reopened.
				const a = settledStep("s10");
				ok(a.tracker.begin(constraints, "continue", true, at(a.leaf)));
				const b = stepTurn("s11", a.leaf, "continue", said("Step s11 ran."));
				a.tracker.settle(constraints, "Step s11 ran.", true, at(b), "s11-u");
				a.tracker.reset(at(b), a.leaf);
				deepStrictEqual(
					[
						reopen(a.leaf).begin(constraints, BODY, false, at(a.leaf)),
						a.tracker.begin(constraints, BODY, false, at(a.leaf)),
					],
					[null, null],
				);
			} finally {
				await session.close();
			}
		});
	});

	describe("W3 (F11 -> CF-2): a historical render and a historical fork see the earlier state", () => {
		const BODY_A = body("A", 2_000);
		/** Send 1 at leaf r2 carries r1's body; an eviction at r2, then send 2 at r2 carries the marker. */
		function twoSendsAtOneLeaf(): SessionEntry[] {
			return [
				message("u1", null, "user", { text: "read both" }),
				readCall("a1", "u1", "c1", "src/a.ts"),
				readResult("r1", "a1", "c1", BODY_A),
				readCall("a2", "r1", "c2", "src/b.ts"),
				readResult("r2", "a2", "c2", "B"),
				eviction("ev", "r2", ["r1"]),
				message("a3", "r2", "assistant", { content: [{ type: "text", text: "done" }] }),
				message("u3", "a3", "user", { text: "next" }),
				message("a4", "u3", "assistant", { content: [{ type: "text", text: "ok" }] }),
			];
		}

		it("a render at a past position does not fold a later eviction", () => {
			const entries = twoSendsAtOneLeaf();
			const now = requestText(buildModelReplayAgentMessagesFromTurns(entries));
			ok(!now.includes(BODY_A) && now.includes("[evicted r1 as r1]"), "the tip renders the marker");
			// The position of send 1: the ledger through r2. The eviction was written after it.
			const historical = requestText(
				buildModelReplayAgentMessagesFromTurns(entries, { cursor: { hwm: "r2", leaf: "r2" } }),
			);
			ok(historical.includes(BODY_A), "the historical render keeps the body send 1 carried");
			ok(!historical.includes("[evicted r1 as r1]"), "and not the later marker");
		});

		/** An eviction anchored at a2 but written after a3: a fork at a2 is the state at a2's file position. */
		function laterEvictionOnAncestor(): SessionEntry[] {
			return [
				message("u1", null, "user", { text: "read it" }),
				readCall("a1", "u1", "c1", "src/a.ts"),
				readResult("r1", "a1", "c1", BODY_A),
				message("a2", "r1", "assistant", { content: [{ type: "text", text: "noted" }] }),
				message("u2", "a2", "user", { text: "next" }),
				message("a3", "u2", "assistant", { content: [{ type: "text", text: "ok" }] }),
				eviction("ev", "a2", ["r1"]),
			];
		}

		it("a fork at a2 copies only the display records written before a2's successor", async () => {
			const session = newSession();
			let childId: string;
			try {
				session.create({ cwd: process.cwd() });
				appendEntries(session, laterEvictionOnAncestor());
				childId = session.fork("a2").id;
			} finally {
				await session.close();
			}
			const child = openSession(childId).turns() as SessionEntry[];
			strictEqual(
				child.filter((entry) => entry.kind === "contextEviction").length,
				0,
				"the eviction was written after u2, a2's successor on the path",
			);
			ok(requestText(buildModelReplayAgentMessagesFromTurns(child)).includes(BODY_A), "the child renders r1's body");
		});
	});

	describe("W4 and W5 (F2 -> CF-5): superseded selection over the rendered history", () => {
		it("W4: two identical 33 KB reads, the newer evicted: the request keeps the older body", {
			timeout: 30_000,
		}, async (t) => {
			const server = await captureServer(t);
			const id = await seedReadSession(server, eviction("ev", "a3", ["r2"]));
			const reopened = chatHarness({ server, route: { caching: false } });
			try {
				reopened.reopen(id);
				await reopened.submit("go on");
			} finally {
				await reopened.close();
			}
			const request = server.requests.at(-1);
			ok(request);
			const sent = JSON.stringify(request.body);
			ok(sent.includes("[evicted r2 as r1]"), "the newer read is its marker");
			ok(sent.includes(OLDER), "a marker covers nothing: the older body stays");
		});

		/** The request a rebuild sends once S0 has committed what it selects over the ledger's replay. */
		const aged = (entries: SessionEntry[]): string => {
			const selected = superseded(entries);
			const record: SessionEntry[] =
				selected.length === 0
					? []
					: [
							{
								kind: "contextEviction",
								basis: "request-context",
								turnId: "s0",
								parentTurnId: entries.at(-1)?.turnId ?? null,
								timestamp: AT,
								policyId: "superseded-v1",
								trigger: "superseded",
								tokensBefore: 20_000,
								tokensAfter: 10_000,
								pressureBefore: null,
								snapshotIdBefore: null,
								evicted: selected.map((candidate, index) => ({
									alias: `r${index + 1}`,
									ref: candidate.ref,
									reason: candidate.reason,
									by: candidate.by,
									tokensFreed: 8_000,
									marker: `[evicted ${candidate.ref.entry} by ${candidate.by}]`,
								})),
							},
						];
			return requestText(buildModelReplayAgentMessagesFromTurns([...entries, ...record]));
		};

		for (const [name, newer, shownCount, shownBytes, why] of [
			["clipped repeat", body("CLIPPED", 2_000), 1, 2_000, "a 2 KB slice does not stand in for a 40 KB read"],
			["filtered repeat", "[read: output budget exhausted; nothing shown]", 0, 0, "an empty delivery covers nothing"],
		] as const) {
			it(`W5: a ${name} is not a full cover after a rebuild`, () => {
				const older = body("OLDER", 40 * 1024);
				const entries = repeatedReads(older, newer, { observation: { truncated: true, shownCount, shownBytes } });
				// The rebuilt request is the replay of the ledger; its results no longer carry `details`.
				ok(aged([...entries, readComplete()]).includes(older), why);
			});
		}

		it("W5: parallel identical calls completed in reverse: the earlier call's result is the one superseded", () => {
			const entries: SessionEntry[] = [
				message("u1", null, "user", { text: "read it twice at once" }),
				callRow("a1", "u1", toolCall("c1", READ, { path: "src/big.ts" }), toolCall("c2", READ, { path: "src/big.ts" })),
				// The ledger holds c2's result first; render orders results by call, so c1's comes first in the request.
				readResult("r2", "a1", "c2", body("SECOND", 40 * 1024)),
				readResult("r1", "r2", "c1", body("FIRST", 40 * 1024)),
				message("a2", "r1", "assistant", { content: [{ type: "text", text: "read" }] }),
			];
			deepStrictEqual(
				superseded(entries).map((candidate) => [candidate.ref.entry, candidate.by]),
				[["r1", "r2"]],
			);
			const sent = aged(entries);
			ok(sent.includes(body("SECOND", 40 * 1024)), "the later call's copy stays");
			ok(!sent.includes(body("FIRST", 40 * 1024)), "the earlier call's copy leaves");
		});
	});

	describe("W11 (F2, F5 -> CF-5): superseded results meet the fold", () => {
		it("an id prepared for a request that is never sent is not recorded", { timeout: 30_000 }, async (t) => {
			const server = await captureServer(t);
			let handle: EngineAgentHandle | undefined;
			const harness = chatHarness({
				server,
				route: { caching: false },
				createAgent: (options) => {
					handle = createEngineAgent(options);
					return handle;
				},
			});
			try {
				// The chat loop builds its agent on the first submit.
				await harness.submit("hello");
				ok(handle);
				const agent = handle.agent;
				const leaf = harness.session.readEntries().at(-1)?.turnId;
				ok(leaf);
				appendEntries(harness.session, repeatedReads(OLDER, OLDER, undefined, leaf));
				const entries = harness.session.readEntries() as SessionEntry[];
				deepStrictEqual(
					superseded(entries).map((candidate) => candidate.toolCallId),
					["c1"],
					"S0 would select c1",
				);
				const prepared: string[] = [];
				const convert = agent.convertToLlm;
				agent.convertToLlm = async (messages) => {
					prepared.push(requestText(messages));
					return await convert(messages);
				};
				// The prewarm round prepares the request and then declines to send it (src/engine/prewarm.ts).
				const warm = await runPrewarmRound({
					model: agent.state.model,
					state: { ...agent.state, messages: buildModelReplayAgentMessagesFromTurns(entries) },
					agent,
					canSend: () => false,
				});
				strictEqual(warm.invoked, false);
				ok(
					prepared.some((text) => text.includes(OLDER)),
					"the prepared request carried c1",
				);
				const after = harness.session.readEntries() as SessionEntry[];
				deepStrictEqual(
					after
						.filter((entry) => entry.kind === "contextEviction" || entry.kind === "custom")
						.filter((entry) => JSON.stringify(entry).includes('"r1"') || JSON.stringify(entry).includes('"c1"')),
					[],
					"nothing is recorded before an attempt is dispatched",
				);
			} finally {
				await harness.close();
			}
		});
	});

	describe("W9 (F12 -> CF-3): a run judges its own evidence, not the projected array", () => {
		it("the step outcome survives a cut inside the submit", () => {
			const entries: SessionEntry[] = [
				message("u1", null, "user", { text: "/wtfp:advance" }),
				stepCall("a1", "u1", "s1"),
				resultRow("r1", "a1", "s1", STEP, "step: draft intro"),
				readCall("a2", "r1", "c2", "src/intro.md"),
				readResult("r2", "a2", "c2", "intro"),
				{
					kind: "compactionSummary",
					turnId: "cut",
					parentTurnId: "r2",
					timestamp: AT,
					summary: "The step drafted the intro.",
					tokensBefore: 60_000,
					firstKeptTurnId: "a2",
				} as SessionEntry,
			];
			// The submit's runs settled these messages before the cut; the cut rebuilds only the projected array.
			const log = new RunEvidenceLog();
			const submit = log.beginSubmit();
			log.beginAttempt();
			for (const settled of buildModelReplayAgentMessagesFromTurns(entries.slice(0, 5))) log.record(settled);
			const projected = buildModelReplayAgentMessagesFromTurns(entries);
			strictEqual(lastToolCallOf(projected)?.tool, READ);
			strictEqual(stepTurnOutcome(projected, STEP), null, "the projection lost the step call");
			deepStrictEqual(stepTurnOutcome(submit.messages(), STEP), { pipelineDone: false }, "the submit ran its step");
			// A later attempt that fails before any output judges only itself; the submit still holds the step.
			log.beginAttempt();
			log.record({ role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." } as never);
			strictEqual(recoveryAttemptHasOutput(log.attempt()), false);
			ok(recoveryAttemptHasOutput(submit.messages()));
		});

		/** One tool round, a thinking-only length stop, then a dropped rerun. */
		async function machineTurn(t: TestContext, ending: "answered" | "exhausted") {
			const server = await captureServer(t, (_request, index) => {
				if (index === 0)
					return {
						calls: [{ id: "c1", name: READ, arguments: { path: "src/intro.md" } }],
						...(ending === "exhausted" ? { text: "Reading the intro first." } : {}),
					};
				if (index === 1) return { thinkingOnlyLength: "deliberating" };
				return index === 2 || ending === "exhausted" ? { drop: true } : { text: "intro drafted" };
			});
			const harness = chatHarness({ server });
			harness.settings.chat.retry = {
				...harness.settings.chat.retry,
				baseDelayMs: 0,
				maxDelayMs: 0,
				...(ending === "exhausted" ? { maxRetries: 1 } : {}),
			};
			try {
				const sessionId = harness.session.create({ cwd: process.cwd() }).id;
				const result = await harness.loop.submitMachineTurn?.({
					jobId: "job-1",
					executionId: "run-1",
					text: "draft the intro",
					origin: "job job-1 run-1",
					sessionId,
					isAdmissionCurrent: () => true,
					signal: new AbortController().signal,
					onStarting: () => true,
				});
				return { result, requests: [...server.requests], events: [...harness.events] };
			} finally {
				await harness.close();
			}
		}

		it("a machine turn retries a later run that dropped before output and counts each call once", {
			timeout: 30_000,
		}, async (t) => {
			const { result, requests, events } = await machineTurn(t, "answered");
			strictEqual(requests.length, 4, "the dropped re-run was retried");
			ok(events.some((event) => event.type === "retry_status"));
			strictEqual(result?.status, "succeeded", result?.reason);
			strictEqual(result?.text, "intro drafted");
			// Three measured calls at 12 tokens, including the cut-off reply; the dropped call is unmeasured.
			strictEqual(result?.usage?.tokens.measured, 36);
			strictEqual(result?.usage?.tokens.unknownCount, 1);
		});

		it("a machine turn whose ladder is exhausted settles on the failed attempt, not an earlier round's text (#445)", {
			timeout: 30_000,
		}, async (t) => {
			const { result, requests, events } = await machineTurn(t, "exhausted");
			strictEqual(requests.length, 4, "the dropped re-run was retried once, then the ladder gave up");
			match(JSON.stringify(requests[1]), /Reading the intro first\./u, "an earlier round has text");
			ok(events.some((event) => event.type === "retry_status" && event.status.phase === "exhausted"));
			strictEqual(result?.status, "failed");
			match(result?.reason ?? "", /^Connection error\./u);
			// The failed attempt has no text, so the job summary uses the reason.
			strictEqual(result?.text, "");
			strictEqual(result?.text || result?.reason, result?.reason);
		});
	});

	describe("W10 (F10 -> CF-10): the council peer briefing", () => {
		it("five seats, an oversized original briefing, multibyte answers and a failed seat: every peer is labeled", {
			timeout: 30_000,
		}, async (t) => {
			const labels = ["a", "b", "c", "d", "e"];
			const seated: DispatchRequest[] = [];
			// The clips are read back from the session's own journal on disk, written through the real producer and sink:
			// the dispatch tool runs under a gate host run whose journal opens only at its seal (bt-47 m2c-1).
			const sessionId = "w10-session";
			const root = await mkdtemp(path.join(tmpdir(), "w10-journal-"));
			t.after(() => rm(root, { recursive: true, force: true }));
			const directory = telemetrySessionDirectory(path.join(root, "state"), sessionId);
			const writer = { pancodeVersion: "0.0.0-test", piVersion: "test" };
			const journal = await openCallJournal({
				directory,
				context: { sessionId, agent: { role: "main", id: sessionId } },
				writer,
			});
			const PROVIDER_CAUSE =
				"exit code 1; stderr: [worker] provider answered http 400\n400: Invalid model name passed in model=node-a/zz";
			let next = 0;
			const tool = createDispatchTool({
				dispatch: {
					dispatch: async (request: DispatchRequest) => {
						seated.push(request);
						next += 1;
						const label = request.council?.label ?? "member";
						const runId = `run-${next}-${label}`;
						// Seat c fails every round, so the judge as well as the second round sees a failed seat.
						const failed = label === "c";
						const answer = `${label} answers: ${"é".repeat(1_500)}`;
						const receipt = {
							...fixtureReceiptDraft(fixtureEnvelope(runId)),
							agentId: request.agentId,
							exitCode: failed ? 1 : 0,
							outcome: failed ? "failed" : "succeeded",
							outcomeDetail: failed ? PROVIDER_CAUSE : null,
							...(request.council ? { council: request.council } : {}),
							...(request.gate ? { gate: request.gate } : {}),
						} as RunResultDraft;
						// A settled seat's result object sits in its run scope, where the council profile's read reaches it.
						if (!failed) {
							const resultPath = runResultPath(receipt);
							mkdirSync(path.dirname(resultPath), { recursive: true });
							writeFileSync(resultPath, JSON.stringify({ output: { text: answer } }));
						}
						const events = (async function* () {
							yield { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: answer }] } };
						})();
						return { runId, events, finalPromise: Promise.resolve(receipt) };
					},
					abort() {},
					getRun: () => undefined,
				} as unknown as DispatchContract,
				getAgentSpecs: () => [{ id: "scout" }] as never,
				getAutonomy: () => "yolo",
			});
			try {
				await withTelemetryContext({ sessionId, agent: { role: "main", id: sessionId } }, () =>
					tool.run(
						{
							mode: "council",
							members: labels.map((label) => ({ label, route: "node-a" })),
							rounds: 2,
							synthesis: "judge",
							briefing: `Background: ${"context ".repeat(1_400)}`.slice(0, 11_500),
							task: "Which module owns the clock?",
						},
						{ sessionId, hostRun: { runId: "w10-host-run", lineage: { rootRunId: "w10-host-run", depth: 0 } } } as never,
					),
				);
			} finally {
				await journal.close();
			}
			const first = seated.filter((request) => request.council?.round === 1 && request.gate?.role === "member");
			strictEqual(first.length, labels.length, "every seat sits a first round");
			for (const request of first) {
				const briefing = request.briefing ?? "";
				ok(Buffer.byteLength(briefing, "utf8") <= 8 * 1024, "the round-1 briefing is within the cap");
				match(
					briefing,
					/^\[council\] [\s\S]*\n\nBackground: context[\s\S]*\[pancode: \d+ of \d+ bytes omitted from this excerpt\]/u,
				);
			}
			const second = seated.filter((request) => request.council?.round === 2 && request.gate?.role === "member");
			strictEqual(second.length, labels.length, "every seat sits a second round");
			for (const request of second) {
				const briefing = request.briefing ?? "";
				for (const peer of labels.filter((label) => label !== request.council?.label))
					ok(briefing.includes(`[${peer}]`), `${request.council?.label}'s briefing names peer ${peer}`);
			}
			const judge = seated.filter((request) => request.gate?.role === "synthesis");
			strictEqual(judge.length, 1, "the judge is dispatched once");
			const COUNCIL_BRIEFING_CAP = 8 * 1024;
			for (const request of [...second, ...judge]) {
				const recipient = request.council?.label;
				const briefing = request.briefing ?? "";
				ok(Buffer.byteLength(briefing, "utf8") <= COUNCIL_BRIEFING_CAP, `${recipient}'s briefing is within the cap`);
				ok(!briefing.includes("\uFFFD"), `${recipient}'s briefing carries no replacement character`);
				// Both paths give the failed seat its provider cause on one line.
				const failedStatus = `${
					request.gate?.role === "synthesis"
						? "[c] failed; no final answer contributed."
						: "[c] failed in prior round; no answer contributed."
				} Reason: outcome=failed: ${PROVIDER_CAUSE.replace("\n", " ")}`;
				for (const peer of labels.filter((label) => label !== recipient)) {
					strictEqual(briefing.split(`[${peer}]`).length, 2, `${recipient}'s briefing shows seat ${peer} exactly once`);
					if (peer === "c") ok(briefing.includes(failedStatus), `${recipient}'s briefing gives seat c its failure status`);
					else {
						const excerpt = briefing.split("\n\n").find((segment) => segment.startsWith(`[${peer}] `)) ?? "";
						ok(
							excerpt.startsWith(`[${peer}] ${peer} answers: ${"é".repeat(16)}`) && excerpt.endsWith("é".repeat(16)),
							`${recipient}'s excerpt of seat ${peer} keeps whole é runs at its head and tail`,
						);
						const pointer = /; read output\.text in (\S+) for the whole answer\]/u.exec(excerpt);
						ok(
							pointer?.[1] !== undefined && existsSync(pointer[1]),
							`${recipient}'s notice for ${peer} names a path that exists`,
						);
					}
				}
			}
			for (const request of second)
				ok(
					(request.briefing ?? "").includes("[original briefing] Background: context"),
					"the member path counts the original briefing",
				);
			ok(!(judge[0]?.briefing ?? "").includes("[original briefing]"), "the judge carries the task outside its briefing");
			match(judge[0]?.task ?? "", /Which module owns the clock\?/u);
			const clipped = (await readCallJournal(directory)).records
				.filter(({ record }) => record.k === "context.briefing_clipped")
				.map(({ record }) => record.data as EventPayload<"context.briefing_clipped">);
			deepStrictEqual(
				clipped.map((event) => `${event.role}:${event.round}`).sort(),
				[...first.map(() => "member:1"), ...second.map(() => "member:2"), "synthesis:2"].sort(),
				"each clipped briefing is journaled in the session that convened the council",
			);
			// A report share of the live session keeps each clip's parts and hashes its run and group ids.
			const { scopes, skipped } = resolveShareScopes(path.join(root, "state"), {
				sessions: [sessionId],
				runs: [],
				repo: null,
				since: null,
				until: null,
				live: "snapshot",
			});
			const report = planShare({ scopes, skipped, profile: "report", source: freshShareSource(), writer });
			const archivePath = path.join(root, "report.tar.gz");
			await writeShare(report, archivePath);
			strictEqual(verifyShareArchive(await readFile(archivePath)).failure, null, "the report share verifies");
			const shared = scanTelemetrySegment(report.scopes[0]?.journal ?? Buffer.alloc(0)).rows.flatMap((row) =>
				row.kind === "record" && row.record.k === "context.briefing_clipped"
					? [row.record.data as EventPayload<"context.briefing_clipped">]
					: [],
			);
			strictEqual(shared.length, clipped.length, "every clip reaches the share");
			for (const [index, event] of clipped.entries()) {
				const copy = shared[index];
				ok(copy, `clip ${index} is shared`);
				deepStrictEqual(copy.parts, event.parts, "the share keeps the clip's parts");
				ok(copy.runId.startsWith("anon_") && copy.runId !== event.runId, "the share hashes the clip's run id");
				ok(copy.group.startsWith("anon_") && copy.group !== event.group, "the share hashes the clip's group");
			}
			for (const event of clipped) {
				strictEqual(event.capBytes, COUNCIL_BRIEFING_CAP);
				ok(event.bytes <= COUNCIL_BRIEFING_CAP && event.parts.length > 0);
				ok(event.parts.every((part) => part.bytesAfter < part.bytesBefore));
			}
		});

		/**
		 * The seed assertion (SPEC §3.3 "Seeds", F1: a worker seed carries bodies the parent's request stubs). The parent
		 * sends c1, an older 33 KB read that an identical newer read supersedes, as a stub; a forked seat's seed must carry
		 * c1 as the parent's request did. S0 rewrites the agent history the seed is captured from, so the stub reaches the
		 * seed. S0 acts only on an uncached route, so the setup pins the parent's route to `promptCaching: false`; on a
		 * cached route the parent keeps c1's body and so must the seed.
		 */
		it("a forked seat's seed carries c1 as the parent's request sent it", { timeout: 30_000 }, async (t) => {
			const server = await captureServer(t);
			const id = await seedReadSession(server);
			const parent = chatHarness({ server, route: { caching: false } });
			const seated: DispatchRequest[] = [];
			try {
				const parentRoute = resolveRuntimeConnection(parent.context.getContract("providers") as ProvidersContract, {
					connectionId: mainRoute(parent.settings)?.connection ?? null,
				});
				ok(parentRoute.ok, "the parent's route resolves");
				strictEqual(
					parentRoute.connection.promptCaching,
					false,
					"S0 acts only on an uncached route; a cached parent keeps c1's body and the seed must too",
				);
				parent.reopen(id);
				await parent.submit("go on");
				const tool = createDispatchTool({
					dispatch: {
						dispatch: async (request: DispatchRequest) => {
							seated.push(request);
							const runId = `run-seed-${seated.length}`;
							const events = (async function* () {})();
							return {
								runId,
								events,
								finalPromise: Promise.resolve({ runId, agentId: request.agentId, exitCode: 0, outcome: "succeeded" }),
							};
						},
						abort() {},
						getRun: () => undefined,
					} as unknown as DispatchContract,
					getAgentSpecs: () => [{ id: "scout" }] as never,
					getAutonomy: () => "yolo",
					captureWorkerContext: () => parent.loop.captureWorkerContext?.() ?? null,
				});
				await tool.run({ agent: "scout", task: "Which module owns the clock?", context: { mode: "fork" } }, {} as never);
			} finally {
				await parent.close();
			}
			const request = server.requests.at(-1);
			ok(request);
			const sentMessages = (
				request.body as { messages?: Array<{ role?: string; tool_call_id?: string; content?: unknown }> }
			).messages;
			const sent = sentMessages?.find((entry) => entry.role === "tool" && entry.tool_call_id === "c1");
			ok(sent, "the parent's request carries c1");
			const sentText = typeof sent.content === "string" ? sent.content : JSON.stringify(sent.content);
			ok(!sentText.includes(OLDER), "the parent's request stubs the superseded read");
			const seedMessages = seated[0]?.contextSeed?.messages ?? [];
			ok(seedMessages.length > 0, "the seat is seeded from the parent's history");
			const seeded = seedMessages.find(
				(entry) => entry.role === "toolResult" && (entry as { toolCallId?: string }).toolCallId === "c1",
			) as { content?: Array<{ type: string; text?: string }> } | undefined;
			ok(seeded, "the seed carries c1");
			const seededText = (seeded.content ?? []).map((block) => block.text ?? "").join("");
			ok(!seededText.includes(OLDER), "a worker seed carries no body the parent's request stubbed");
			strictEqual(seededText, sentText, "the seed carries c1 as the parent's request sent it");
		});
	});

	const probeTool = (run: () => void): ToolSpec => ({
		name: "probe" as ToolSpec["name"],
		description: "Moves host state between two requests of one turn",
		parameters: Type.Object({}),
		baseActionClass: "read",
		run: async () => {
			run();
			return { kind: "ok", output: "probed" };
		},
	});

	describe("W1 and W2 (F6 -> CF-4): host inserts are records", () => {
		const PINS = ["Milestone 3: results. Next: verify", "Milestone 4: review. Next: submit"];
		const OLD = "old ".repeat(25_000);
		/**
		 * Two large turns a compaction can cut, then one turn whose tool moves the pinned block twice, so two later
		 * requests of the turn each carry a host insert. The forced compaction keeps that turn as its suffix.
		 */
		async function liveTurn(server: CaptureServer) {
			const pins = [{ extensionId: "desk", text: "Milestone 2: methods. Next: plan-section" }];
			let moves = 0;
			const harness = chatHarness({
				server,
				autoCompact: true,
				pinnedContext: () => pins,
				tools: [probeTool(() => pins.splice(0, 1, { extensionId: "desk", text: PINS[moves++] ?? "" }))],
			});
			const id = harness.session.create({ cwd: process.cwd() }).id;
			await harness.submit("survey the field");
			await harness.submit("survey it again");
			await harness.submit("draft the results");
			await harness.submit("keep going");
			return { harness, pins, id };
		}
		/** Rebuilds the live history from the ledger the way a compaction does, then sends one more request. */
		async function rebuild(harness: Awaited<ReturnType<typeof liveTurn>>["harness"]) {
			const before = harness.counter.summaries;
			await harness.loop.compact();
			await harness.loop.whenSettled();
			ok(harness.counter.summaries > before, "the compaction ran");
			await harness.submit("after a rebuild");
		}
		const script = (_request: CapturedRequest, index: number) =>
			index < 2
				? { text: OLD }
				: index < 4
					? { calls: [{ id: `p${index}`, name: "probe", arguments: {} }] }
					: { text: `answer ${index}` };
		/** The standalone host-insert elements a request carries; a pin re-rendered into a new prompt is not one. */
		const inserts = (request: CapturedRequest | undefined): string[] =>
			request === undefined
				? []
				: withoutSystem(request).filter(
						(element) => element.startsWith("user:<system-reminder>") && element.endsWith("</system-reminder>"),
					);
		/** The insert turn and its follow-up as the request carries them: the suffix every compaction here keeps. */
		const kept = (request: CapturedRequest | undefined): string[] => {
			if (request === undefined) return [];
			const elements = withoutSystem(request);
			const start = elements.indexOf("user:draft the results");
			const end = elements.indexOf("user:keep going");
			return start < 0 || end < start ? [] : elements.slice(start, end + 1);
		};

		it("W1, W2: the kept element sequence with both inserts is the same live, rebuilt and reopened", {
			timeout: 60_000,
		}, async (t) => {
			const server = await captureServer(t, script);
			const { harness, pins, id } = await liveTurn(server);
			strictEqual(inserts(server.requests.at(-1)).length, 2, "the live history holds both inserts");
			const expected = kept(server.requests.at(-1));
			ok(expected.length > 4, "the live request carries the insert turn");
			try {
				await rebuild(harness);
			} finally {
				await harness.close();
			}
			deepStrictEqual(kept(server.requests.at(-1)), expected, "a rebuild keeps the live sequence");
			const reopened = chatHarness({ server, pinnedContext: () => pins });
			try {
				reopened.reopen(id);
				await reopened.submit("after a reopen");
			} finally {
				await reopened.close();
			}
			deepStrictEqual(kept(server.requests.at(-1)), expected, "a reopen keeps it too");
		});
	});

	describe("W2 (F6 -> CF-4): the full element sequence with inserts", () => {
		const REMINDER: AgentMessage = { role: "user", content: "<system-reminder>pending</system-reminder>", timestamp: 1 };
		const RESTORATION: AgentMessage = {
			role: "user",
			content: "<system-reminder>restored</system-reminder>",
			timestamp: 2,
		};
		const flat = (messages: ReadonlyArray<AgentMessage>): string[] =>
			messages.map((item) => {
				const content = (item as { content?: unknown }).content;
				const blocks = Array.isArray(content) ? (content as Array<{ type?: string; text?: string }>) : [];
				const text =
					typeof content === "string"
						? content
						: blocks.every((block) => block.type === "text")
							? blocks.map((block) => block.text).join("")
							: JSON.stringify(content);
				return `${item.role}:${text}`;
			});
		const once = (elements: string[], insert: AgentMessage): number => {
			const [text] = flat([insert]);
			strictEqual(elements.filter((element) => element === text).length, 1, `${text} renders once`);
			return elements.indexOf(text ?? "");
		};
		/** One session the way the loop keeps it: each row converted onto the live history as it is written. */
		function ledger() {
			const session = newSession();
			const id = session.create({ cwd: process.cwd() }).id;
			let leaf: string | null = null;
			const runtime = { agent: { state: { messages: [] as AgentMessage[] } } };
			const inserts = createHostInserts({ session, readSessionEntries: () => session.readEntries(), leaf: () => leaf });
			const render = (entries: ReadonlyArray<SessionEntry>) =>
				flat(buildModelReplayAgentMessagesFromTurns(entries, leaf ? { activeLeafTurnId: leaf } : {}));
			const write = (...rows: MessageEntry[]) => {
				appendEntries(session, rows);
				leaf = rows.at(-1)?.turnId ?? leaf;
			};
			const row = (...rows: MessageEntry[]) => {
				write(...rows);
				runtime.agent.state.messages.push(...buildModelReplayAgentMessagesFromTurns(rows));
			};
			/** A checkpoint commits: the shared publication re-issues, then the live history is rebuilt from the ledger. */
			const checkpoint = (kept: string | null) => {
				session.appendEntry({
					kind: "compactionSummary",
					turnId: "cp",
					parentTurnId: kept ?? leaf,
					summary: "the checkpoint",
					tokensBefore: 10_000,
					firstKeptTurnId: kept ?? "",
					messagesSummarized: 4,
					isSplitTurn: false,
					trigger: kept === null ? "step" : "force",
				} as SessionEntryInput);
				inserts.reissueUnsent();
				runtime.agent.state.messages = buildModelReplayAgentMessagesFromTurns(
					session.readEntries(),
					leaf ? { activeLeafTurnId: leaf } : {},
				);
			};
			const live = () => flat(runtime.agent.state.messages);
			const rebuilt = () => render(session.readEntries());
			const selected = (turnId: string) =>
				flat(buildModelReplayAgentMessagesFromTurns(session.readEntries(), { uptoTurnId: turnId }));
			const reopened = async () => {
				await session.close();
				return render(openSession(id).turns() as SessionEntry[]);
			};
			const resume = (turnId: string) => {
				session.resume(id);
				leaf = turnId;
			};
			row(user("u1", null, "first"), assistant("a1", "u1", "one"));
			return { session, inserts, runtime, row, write, checkpoint, live, rebuilt, selected, reopened, resume };
		}
		const assistant = (turnId: string, parent: string, text: string) =>
			message(turnId, parent, "assistant", { content: [{ type: "text", text }], stopReason: "stop" });
		const user = (turnId: string, parent: string | null, text: string) => message(turnId, parent, "user", { text });

		function withPendingReminder() {
			const l = ledger();
			l.row(user("u2", "a1", "second"));
			l.inserts.insert(l.runtime, "reminder", [REMINDER]);
			return l;
		}

		function withRestoredPrompt() {
			const l = ledger();
			// Write the user row, install restoration before it, then let the engine take the prompt.
			const prompt = user("u2", "a1", "second");
			l.write(prompt);
			l.inserts.insert(l.runtime, "memory-restoration", [RESTORATION], { before: "u2" });
			l.runtime.agent.state.messages.push(...buildModelReplayAgentMessagesFromTurns([prompt]));
			return l;
		}

		for (const cut of ["a full cut", "a kept suffix"] as const)
			for (const sent of [false, true])
				it(`after ${cut}, ${sent ? "after a send with no reply" : "before send"}: live, rebuilt and reopened agree`, async () => {
					const l = withPendingReminder();
					deepStrictEqual(l.rebuilt(), l.live(), "the record renders where the live history holds it");
					if (sent) l.inserts.dispatched();
					l.checkpoint(cut === "a full cut" ? null : "u2");
					const rebuilt = l.rebuilt();
					deepStrictEqual(l.live(), rebuilt, "the rebuilt live history is the render");
					if (cut === "a full cut" && sent) {
						// The request that carried it is summarized history now; a portable summary does not carry inserts.
						ok(!rebuilt.some((element) => element === flat([REMINDER])[0]), "a sent insert is not re-issued");
					} else {
						const at = once(rebuilt, REMINDER);
						strictEqual(at, rebuilt.length - 1, "it stays at the tail, after the checkpoint or its kept anchor");
						if (cut === "a kept suffix") strictEqual(rebuilt[at - 1], "user:second");
					}
					l.row(user("u3", "u2", "after"));
					const next = l.live();
					deepStrictEqual(l.rebuilt(), next, "the next request renders as live");
					deepStrictEqual(await l.reopened(), next, "and a reopen renders the same");
				});

		it("a dispatch in another session leaves this session's unsent insert pending", () => {
			const l = withPendingReminder();
			l.session.create({ cwd: process.cwd() });
			l.write(user("b1", null, "other session"));
			l.inserts.dispatched();
			l.resume("u2");
			l.checkpoint(null);
			const rebuilt = l.rebuilt();
			strictEqual(once(rebuilt, REMINDER), rebuilt.length - 1, "the cut re-issues it after the checkpoint");
		});

		it("one submit with restoration and queued steering: live, rebuilt and reopened agree", async () => {
			const l = withRestoredPrompt();
			l.inserts.dispatched();
			l.row(readCall("a2", "u2", "c2", "src/a.ts"), readResult("r2", "a2", "c2", "body"));
			l.inserts.insert(l.runtime, "reminder", [REMINDER]);
			// The steering the operator queued lands after the tail reminder, then the reply.
			l.row(user("s", "r2", "also check b"), assistant("a3", "s", "done"));
			const live = l.live();
			deepStrictEqual(l.rebuilt(), live, "the render places both inserts where the live history holds them");
			strictEqual(live[once(live, RESTORATION) + 1], "user:second", "the restoration leads its user row");
			strictEqual(live[once(live, REMINDER) + 1], "user:also check b", "the reminder precedes the steering");
			l.checkpoint("u2");
			const rebuilt = l.rebuilt();
			const keptFrom = live.indexOf(flat([RESTORATION])[0] ?? "");
			deepStrictEqual(rebuilt.slice(-(live.length - keptFrom)), live.slice(keptFrom), "the kept submit is the live one");
			strictEqual(rebuilt[once(rebuilt, RESTORATION) + 1], "user:second", "a kept submit keeps its restoration");
			strictEqual(rebuilt[once(rebuilt, REMINDER) + 1], "user:also check b");
			deepStrictEqual(await l.reopened(), rebuilt, "a reopen renders the same");
		});

		it("a /tree selection of a user row keeps the restoration its request carried", () => {
			const l = withRestoredPrompt();
			const sent = l.live();
			l.inserts.dispatched();
			l.row(assistant("a2", "u2", "two"));
			deepStrictEqual(l.selected("u2"), sent, "the selection renders what the request at u2 carried, ending at u2");
		});

		it("a cut that keeps a recovered reply but not its user row drops the reply and the exchange together", () => {
			const l = ledger();
			l.row(user("u2", "a1", "second"));
			l.write(
				message("t", "u2", "assistant", {
					content: [{ type: "thinking", thinking: "deliberating" }],
					stopReason: "length",
				}),
			);
			const exchange = thinkingLengthRecoveryMessages({ provider: "p", api: "openai-completions", model: "m" });
			const call = exchange[0] as AgentMessage;
			const callRow = l.inserts.reserveRowId(call);
			l.inserts.record("thinking-length-recovery", exchange, { replaces: ["t", callRow], exclude: ["t"] });
			l.inserts.dispatched();
			l.write(message(callRow, "t", "assistant", { ...call }), assistant("f", callRow, "final"));
			const answered = (elements: string[]) =>
				elements.filter(
					(element) => element.startsWith("assistant:") && element.includes("pancode_thinking_length_reprompt"),
				).length === elements.filter((element) => element.startsWith("toolResult:")).length;
			ok(answered(l.rebuilt()), "before the cut the call is answered");
			l.checkpoint("t");
			const rebuilt = l.rebuilt();
			ok(answered(rebuilt), "after the cut the call and its result are kept or dropped together");
			ok(!rebuilt.some((element) => element.includes("deliberating")), "the discarded reply stays discarded");
			strictEqual(rebuilt.at(-1), "assistant:final");
		});
	});

	describe("W8 (F13 -> CF-4): recovery exchanges are records", () => {
		const LOOP = "The same sentence keeps coming back to the start again and again. ".repeat(90);
		/** Each call id a request carries with the result that answers it, in order. */
		const pairs = (request: CapturedRequest): Array<[string, string | undefined]> => {
			const messages = (request.body.messages as Array<Record<string, unknown>> | undefined) ?? [];
			const out: Array<[string, string | undefined]> = [];
			messages.forEach((entry, index) => {
				for (const call of (entry.tool_calls as Array<{ id: string }> | undefined) ?? []) {
					const answer = messages.slice(index + 1).find((later) => later.role === "tool" && later.tool_call_id === call.id);
					out.push([call.id, answer?.tool_call_id as string | undefined]);
				}
			});
			return out;
		};
		const cases: Array<{
			name: string;
			recovery: number;
			tool: string;
			reply: (index: number) => CaptureReply;
			withTools?: true;
			stopped?: string;
		}> = [
			{
				name: "a thinking-length recovery exchange",
				recovery: 1,
				tool: "pancode_thinking_length_reprompt",
				reply: (index) => (index === 0 ? { thinkingOnlyLength: "deliberating at length" } : { text: `answer ${index}` }),
			},
			{
				name: "a repetition recovery exchange",
				recovery: 1,
				tool: "pancode_repetition_reprompt",
				reply: (index) => (index === 0 ? { text: LOOP } : { text: `answer ${index}` }),
				stopped: "keeps coming back to the start",
			},
			{
				name: "a locked-synthesis recovery exchange",
				recovery: 2,
				tool: "pancode_synthesis_reprompt",
				withTools: true,
				reply: (index) =>
					index === 0
						? { calls: [{ id: "p0", name: "probe", arguments: {} }] }
						: index === 1
							? { text: lockedSynthesisFallbackText() }
							: { text: `answer ${index}` },
			},
		];
		for (const row of cases) {
			it(`${row.name} is the same in the next request live and after a reopen`, { timeout: 30_000 }, async (t) => {
				const server = await captureServer(t, (_request, index) => row.reply(index));
				let bus: { emit(channel: string, payload: unknown): void } | undefined;
				// The loop guard's lockout, raised while the turn's one tool runs.
				const lockout = () => bus?.emit("safety.loop_blocked", { disposition: "lockout", tool: "probe" });
				const harness = chatHarness({ server, ...(row.withTools ? { tools: [probeTool(lockout)] } : {}) });
				bus = harness.context.bus as typeof bus;
				let id: string;
				try {
					id = harness.session.create({ cwd: process.cwd() }).id;
					await harness.submit("solve it");
					const recovery = server.requests[row.recovery];
					ok(recovery, "the cut-off reply was recovered once");
					const elements = withoutSystem(recovery);
					ok(elements.includes("user:solve it"), "the recovery request keeps the original user content");
					ok(
						elements.some((element) => element.startsWith("call:")) && elements.some((e) => e.startsWith("result:")),
						"and carries the paired exchange",
					);
					strictEqual(elements.filter((element) => element.startsWith(`call:${row.tool}(`)).length, 1, "the recovery call");
					for (const [call, result] of pairs(recovery)) strictEqual(result, call, "every call is answered by its id");
					if (row.stopped) ok(!requestText(elements as never).includes(row.stopped), "the stopped reply is not resent");
					await harness.submit("next");
				} finally {
					await harness.close();
				}
				const live = server.requests.at(-1);
				ok(live);
				const reopened = chatHarness({ server });
				try {
					reopened.reopen(id);
					await reopened.submit("next");
				} finally {
					await reopened.close();
				}
				const resumed = server.requests.at(-1);
				ok(resumed);
				const expected = withoutSystem(live);
				deepStrictEqual(withoutSystem(resumed).slice(0, expected.length), expected, "a reopen replays the exchange");
				deepStrictEqual(pairs(resumed).slice(0, pairs(live).length), pairs(live), "with the same paired ids");
				strictEqual(
					withoutSystem(resumed).filter((element) => element.startsWith(`call:${row.tool}(`)).length,
					1,
					"and the recovery call once",
				);
				ok(withoutSystem(resumed).includes("user:solve it"), "and the original user content");
			});
		}
	});

	describe("W13 (F15 -> CF-2): admission prices the attempt it sends", () => {
		const lockNone = (): MiddlewareToolChoiceControl => ({
			apply() {},
			current: () => ({ kind: "none" }),
			toolStarted() {},
			completeRound: () => null,
			reset() {},
		});
		const auto = (): MiddlewareToolChoiceControl => ({ ...lockNone(), current: () => ({ kind: "auto" }) });

		it("a middleware none lock sent as auto is priced with its directive at the fit boundary", {
			timeout: 120_000,
		}, async (t) => {
			// The route rejects tool_choice "none", so a middleware text lock goes out as "auto" with the directive.
			const server = await captureServer(t, (request) =>
				request.body.tool_choice === "none"
					? { status: 400, error: "400 tool_choice 'none' is not supported by this model" }
					: { text: "answered" },
			);
			const prompt = "summarize what you know";
			/** Whether one fresh submit at `window` reaches the server. */
			const sends = async (window: number, choice: () => MiddlewareToolChoiceControl): Promise<boolean> => {
				const harness = chatHarness({ server, route: { window }, middlewareToolChoice: choice() });
				const before = server.requests.length;
				try {
					harness.session.create({ cwd: process.cwd() });
					await harness.submit(prompt);
				} finally {
					await harness.close();
				}
				return server.requests.length > before;
			};
			ok(await sends(131_072, lockNone), "the rejection is learned");
			/** The smallest window that admits the request. */
			const boundary = async (choice: () => MiddlewareToolChoiceControl): Promise<number> => {
				let low = 1_000;
				let high = 131_072;
				while (low < high) {
					const mid = Math.floor((low + high) / 2);
					if (await sends(mid, choice)) high = mid;
					else low = mid + 1;
				}
				return low;
			};
			const plain = await boundary(auto);
			const locked = await boundary(lockNone);
			const sent = server.requests.filter((request) => request.body.tool_choice === "auto").at(-1);
			ok(sent && wireElements(sent).some((element) => element.includes("final synthesis")), "the directive was sent");
			ok(locked > plain, `the directive is priced: plain fits at ${plain}, locked at ${locked}`);
		});
	});
});

describe("context fold pins through the adapter capture", () => {
	useScratchProject("context-fold-pins-");

	const lastUser = (request: CapturedRequest): string =>
		wireElements(request)
			.filter((element) => element.startsWith("user:"))
			.at(-1) ?? "";

	const answered = (request: CapturedRequest): boolean => wireElements(request).at(-1)?.startsWith("result:") === true;

	const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

	describe("adapter capture", () => {
		for (const api of ["openai-completions", "openai-responses", "anthropic-messages"] as const) {
			it(`${api}: the logical elements of one context agree with the session capture`, async () => {
				const server = await startCaptureServer(() => ({ text: "ok" }));
				const tap = tapEngineApi(api);
				const model = {
					api,
					provider: api === "anthropic-messages" ? "anthropic" : "openai",
					id: "capture-model",
					name: "capture-model",
					baseUrl: api === "anthropic-messages" ? server.url : `${server.url}/v1`,
					reasoning: false,
					input: ["text"],
					contextWindow: 32_000,
					maxTokens: 1_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				} as EngineModel;
				try {
					const reply = await engineStreamSimple(
						model,
						{
							systemPrompt: "Fixture system.",
							messages: [
								{ role: "user", content: "read a", timestamp: 1 },
								{
									role: "assistant",
									api,
									provider: model.provider,
									model: model.id,
									stopReason: "toolUse",
									timestamp: 2,
									usage: {
										input: 1,
										output: 1,
										cacheRead: 0,
										cacheWrite: 0,
										totalTokens: 2,
										cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
									},
									content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } }],
								},
								{
									role: "toolResult",
									toolCallId: "call_1",
									toolName: "read",
									content: [{ type: "text", text: "body a" }],
									isError: false,
									timestamp: 3,
								},
							],
						},
						{ apiKey: "fixture", maxTokens: 100 },
					).result();
					strictEqual(reply.stopReason, "stop", reply.errorMessage);
					strictEqual(server.requests.length, 1);
					strictEqual(tap.contexts.length, 1, "the tap saw the one request");
					const context = tap.contexts[0];
					ok(context);
					// Pi 1.5 folds the system prompt into a leading system message before the provider sees the context.
					const messages = context.messages as ReadonlyArray<{ role: string; content?: unknown }>;
					deepStrictEqual(
						[
							...(context.systemPrompt === undefined ? [] : [context.systemPrompt]),
							...messages.filter((message) => message.role === "system").map((message) => message.content),
						],
						["Fixture system."],
					);
					deepStrictEqual(
						messages.filter((message) => message.role !== "system").map((message) => message.role),
						["user", "assistant", "toolResult"],
					);
					const [request] = server.requests;
					ok(request);
					strictEqual(request.family, api);
					deepStrictEqual(wireElements(request), [
						"system:Fixture system.",
						"user:read a",
						'call:read({"path":"a"})',
						"result:body a",
					]);
				} finally {
					tap.restore();
					await server.close();
				}
			});
		}
		it("native worker: the adapter serializes the worker's finalized request after a guard commit", async () => {
			const files = ["a", "b", "c"];
			// 15.4 KB each: workspace source reads, so the run pool's source reserve funds them and the third still overflows it.
			for (const name of files) writeFileSync(`${name}.ts`, `export const ${name} = "${name}";\n`.repeat(700));
			const server = await startCaptureServer((_request, index) =>
				index < files.length
					? { calls: [{ id: `call_${index}`, name: "read", arguments: { path: `${files[index]}.ts` } }] }
					: { text: "surveyed" },
			);
			// The worker registers PanCode's chat-completions provider; the tap wraps that one.
			registerPancodeApiProviders();
			const tap = tapEngineApi("openai-completions", openAICompletionsApiProvider);
			const telemetryContext = {
				sessionId: null,
				runId: "capture-run",
				agent: { role: "worker", id: "capture-run" },
			} as const;
			const events: unknown[] = [];
			try {
				const worker = startWorkerRun(
					{
						agentId: "coder",
						systemPrompt: "Read the files you are asked to survey.",
						task: "Survey a.ts, b.ts and c.ts.",
						connection: { id: "capture", runtime: "litellm", url: server.url },
						runtime: litellm,
						wireModelId: "capture-model",
						apiKey: "fixture",
						thinkingLevel: "off",
						// A window the three reads outgrow, so the last send runs a guard commit.
						modelCapabilities: { contextWindow: 16_000, maxTokens: 512, tools: true },
						allowedTools: ["read"],
						budget: { mode: "advisory", toolCalls: 18, synthesis: true, hardCap: 150 },
						noSkills: true,
						cwd: process.cwd(),
						telemetryContext,
					},
					(event) => events.push(event),
				);
				await worker.promise;
				const committed = server.requests.findIndex((request) =>
					wireElements(request).some((element) => element.startsWith("result:[evicted ref=r1 ")),
				);
				ok(committed > 0, "a later send carries the guard's marker");
				const context = tap.contexts[committed];
				const request = server.requests[committed];
				ok(context && request);
				deepStrictEqual(wireElements(request), contextElements(context));
				// The commit's decision is journaled under the run, on its receipt-bearing telemetry frame.
				const folds = events.flatMap((event) => {
					const record = readWorkerTelemetryFrame(event, telemetryContext);
					return record?.kind === "context.fold" ? [record.data as ContextFoldPayload] : [];
				});
				deepStrictEqual(
					folds.map((fold) => [fold.checkpoint, fold.cause, fold.stages.at(-1)?.outcome]),
					[["tool_batch", "working_set_evict", "committed"]],
				);
			} finally {
				tap.restore();
				await server.close();
			}
		});
	});

	describe("P1: a text-only route with a historical image; a locked round then an unlocked one", () => {
		const IMAGE = "SENTINEL_IMAGE_BYTES";
		const OMITTED = "[Image omitted from this request: the current model does not accept image input.]";

		it("never sends the image bytes, keeps the omission note in place, and locks one round only", {
			timeout: 20_000,
		}, async () => {
			let harness: ReturnType<typeof chatHarness> | undefined;
			const locker: ToolSpec = {
				name: "probe" as ToolSpec["name"],
				description: "Repeats the same failing call until the loop guard locks the run",
				parameters: Type.Object({}),
				baseActionClass: "read",
				run: async () => {
					harness?.context.bus.emit("safety.loop_blocked", {
						disposition: "lockout",
						tool: "probe",
						priorFailure: "the same call failed again",
						repeatCount: 3,
						blocksThisTurn: 1,
						budget: 3,
						interrupted: false,
						at: Date.now(),
					});
					return { kind: "ok", output: "probe result" };
				},
			};
			const server = await startCaptureServer((request) =>
				lastUser(request) === "user:lock this round" && !answered(request)
					? { calls: [{ id: "call-probe", name: "probe", arguments: {} }] }
					: { text: "answered" },
			);
			harness = chatHarness({
				server,
				route: { caching: false, window: 64_000, image: true },
				routeB: { image: false },
				tools: [locker],
			});
			try {
				await harness.loop.submit("look at this", { images: [{ type: "image", mimeType: "image/png", data: IMAGE }] });
				await harness.loop.whenSettled();
				strictEqual(server.requests.length, 1);
				ok(JSON.stringify(server.requests[0]?.body).includes(IMAGE), "the vision route received the image");

				harness.settings.routes.main = `${CAPTURE_TARGET_B}:off`;
				await harness.submit("lock this round");
				await harness.submit("and continue");
				const textOnly = server.requests.slice(1);
				strictEqual(textOnly.length, 3, "an opening round, the locked round, and the next submit");
				const [opening, locked, unlocked] = textOnly;
				ok(opening && locked && unlocked);
				for (const request of textOnly) {
					ok(!JSON.stringify(request.body).includes(IMAGE), "the text-only route never receives image bytes");
					strictEqual(wireElements(request)[1], `user:look at this${OMITTED}`, "the omission note holds the image's place");
				}

				// The locked round: tools stay declared so the prefix holds, the choice is none, the directive rides the tail.
				strictEqual(locked.body.tool_choice, "none");
				deepStrictEqual(locked.body.tools, opening.body.tools);
				ok(wireElements(locked).at(-1)?.includes("Current execution phase: final synthesis"));
				// The next submit is unlocked: the same tools, no forced choice, and no directive anywhere.
				strictEqual(unlocked.body.tool_choice, undefined);
				deepStrictEqual(unlocked.body.tools, opening.body.tools);
				ok(!JSON.stringify(unlocked.body).includes("Current execution phase: final synthesis"));
				deepStrictEqual(
					wireElements(unlocked).slice(0, 2),
					wireElements(locked).slice(0, 2),
					"the historical image renders the same in both rounds",
				);
			} finally {
				await harness.close();
				await server.close();
			}
		});
	});

	const PREPARED_AT = Date.parse(AT);

	const NOTE = admit("A: finish the parser rewrite; the failing case is a nested fence");

	/** A ready handoff on the parent, anchored on m2, whose resume is still due: the parent may still execute it. */
	function readyHandoff(sessionId: string): SessionEntryInput[] {
		const identity: HandoffIdentity = {
			handoffId: "a-h",
			preparedEntryId: "a-prep",
			commitId: "a-commit",
			commitEntryId: "a-commit-entry",
			originSessionId: sessionId,
			branchAnchorTurnId: "m2",
			initiatingTurnId: "m1",
			toolCallId: "a-tc",
			sourceRevision: "lb-1-00000000000000ff",
		};
		const tx = (entryId: string, prev: string | null, sequence: number, attempt: number, event: HandoffEvent) =>
			({
				kind: "handoffTransaction",
				turnId: entryId,
				parentTurnId: "m2",
				timestamp: AT,
				schemaVersion: 1,
				identity,
				transition: { entryId, prevEntryId: prev, sequence, attempt },
				event,
			}) as unknown as SessionEntryInput;
		const transition = { entryId: "a-commit-entry", prevEntryId: "a-reduce", sequence: 2, attempt: 1 };
		const payload = {
			schemaVersion: 1,
			identity,
			accepted: NOTE,
			policy: handoffPolicy(PREPARED_AT, { automaticDeadlineAtMs: PREPARED_AT + 600_000_000_000 }),
			commit: {
				outcome: "summarized",
				entry: { turnId: "a-commit-entry", parentTurnId: "m2", timestamp: AT },
				transition,
				summaryRef: "a-summary",
				tokensBefore: 30_000,
				tokensAfter: 9_000,
			},
			state: { transition, event: { phase: "ready" }, activeResume: null, delivery: null },
		} as unknown as ContinuityCheckpointPayload;
		return [
			tx("a-prep", null, 0, 0, {
				phase: "prepared",
				accepted: NOTE,
				policy: handoffPolicy(PREPARED_AT, { automaticDeadlineAtMs: PREPARED_AT + 600_000_000_000 }),
			}),
			tx("a-reduce", "a-prep", 1, 1, { phase: "reducing" }),
			{
				kind: "compactionSummary",
				turnId: "a-summary",
				parentTurnId: "m2",
				timestamp: AT,
				summary: "earlier work summarized",
				tokensBefore: 30_000,
				firstKeptTurnId: "m2",
				continuity: payload,
			} as unknown as SessionEntryInput,
			{
				kind: "continuityCommit",
				turnId: "a-commit-entry",
				parentTurnId: "m2",
				timestamp: AT,
				continuity: payload,
			} as unknown as SessionEntryInput,
		];
	}

	describe("P2 and P4 through the capture: a handoff and a fork", () => {
		async function parentWithHandoff(server: CaptureServer) {
			const parent = chatHarness({ server });
			const meta = parent.session.create({ cwd: process.cwd() });
			parent.session.append({ id: "m1", parentId: null, at: AT, kind: "user", payload: { text: "first" } });
			parent.session.append({ id: "m2", parentId: "m1", at: AT, kind: "assistant", payload: { text: "second" } });
			for (const entry of readyHandoff(meta.id)) parent.session.appendEntry(entry);
			parent.session.append({ id: "m3", parentId: "m2", at: AT, kind: "user", payload: { text: "third" } });
			parent.session.append({ id: "m4", parentId: "m3", at: AT, kind: "assistant", payload: { text: "fourth" } });
			return { parent, parentId: meta.id };
		}

		it("P2: a fork at the tip holds the note once, as recall only, and cannot execute the parent's transaction", {
			timeout: 20_000,
		}, async (t) => {
			const server = await startCaptureServer(() => ({ text: "answered" }));
			t.after(() => server.close());
			const { parent, parentId } = await parentWithHandoff(server);
			let childId: string;
			try {
				const child = parent.session.fork("m4");
				childId = child.id;
				ok(childId !== parentId);
			} finally {
				await parent.close();
			}
			const projection = resolveContinuityProjection({
				entries: openSession(childId).turns() as SessionEntry[],
				sessionId: childId,
				fork: { parentSessionId: parentId, parentTurnId: "m4" },
				nowMs: PREPARED_AT + 10_000,
			});
			strictEqual(projection.note, null, "the child projects no executable note");
			strictEqual(projection.current?.phase ?? "absent", "absent", "the child owns no transaction");
			strictEqual(projection.current?.authority ?? "none", "none");
			deepStrictEqual(projection.current?.action ?? { kind: "none" }, { kind: "none" }, "and has nothing to execute");
			strictEqual(projection.inherited.length, 1);
			strictEqual(projection.inherited[0]?.provenance, "inherited");

			const reopened = chatHarness({ server });
			try {
				reopened.reopen(childId);
				await reopened.submit("carry on");
			} finally {
				await reopened.close();
			}
			const request = server.requests.at(-1);
			ok(request);
			const sent = wireElements(request).join("\n");
			strictEqual(count(sent, NOTE.note), 1, "the note reaches the child's request exactly once");
			ok(/recall only/u.test(sent), "labelled recall only");
		});

		it("P4: a fork before the handoff sidecars sends none of them", { timeout: 20_000 }, async (t) => {
			const server = await startCaptureServer(() => ({ text: "answered" }));
			t.after(() => server.close());
			const { parent } = await parentWithHandoff(server);
			let childId: string;
			try {
				childId = parent.session.fork("m2").id;
			} finally {
				await parent.close();
			}
			const reopened = chatHarness({ server });
			try {
				reopened.reopen(childId);
				await reopened.submit("carry on");
			} finally {
				await reopened.close();
			}
			const request = server.requests.at(-1);
			ok(request);
			const sent = JSON.stringify(request.body);
			ok(!sent.includes(NOTE.note), "no continuity note crosses a fork made before it");
			ok(!sent.includes("earlier work summarized"), "nor the summary that carried it");
		});
	});

	describe("P5: native checkpoints and a portable fallback", () => {
		const account = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }));
		const apiKey = `e30.${account.toString("base64url")}.sig`;
		const codex = engineModels.getModel("openai-codex" as never, "gpt-6-luna") as EngineModel | undefined;

		function publish(model: EngineModel, encrypted: string): ProviderCheckpointHandle {
			const checkpoint: ProviderCheckpoint = {
				version: 1,
				createdAt: AT,
				sessionId: "s",
				archive: "a",
				cutCursor: "c",
				entryRefs: [],
				receiptRefs: [],
				recallRefs: [],
				skillContext: null,
				outputJson: JSON.stringify([{ type: "compaction", encrypted_content: encrypted }]),
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				compatibility: {
					accountScope: codexAccountScope(apiKey) ?? "",
					provider: model.provider,
					model: model.id,
					protocol: "codex-responses-trigger-v1",
				},
				initialEffort: "medium",
				effectiveEffort: "medium",
				policyDigest: "policy",
			};
			const prepared = prepareProviderCheckpoint(checkpoint);
			prepared.publish();
			return prepared.handle;
		}

		/** The payload Pi's codex serializer builds and PanCode's checkpoint hook rewrites; captured before network I/O. */
		async function captured(model: EngineModel, handle: ProviderCheckpointHandle | null): Promise<unknown> {
			let body: unknown;
			const summary = {
				role: "user" as const,
				content: "Summary of earlier work.",
				timestamp: 1,
				...(handle ? { pancodeProviderCheckpoint: handle } : {}),
			};
			await engineStreamSimple(
				model,
				{ systemPrompt: "Fixture system.", messages: [summary, { role: "user", content: "continue", timestamp: 2 }] },
				{
					apiKey,
					sessionId: "p5",
					pancodeProviderCompaction: () => true,
					pancodeCompactionPayload: (payload: unknown) => {
						body = structuredClone(payload);
						throw new Error("captured before network I/O");
					},
					onPayload: (payload: unknown) => {
						if (handle) return payload;
						body = structuredClone(payload);
						throw new Error("captured before network I/O");
					},
				} as never,
			).result();
			ok(body, "the payload was captured");
			return body;
		}

		it("two native checkpoint outputs and a portable fallback produce three different payloads", async () => {
			ok(codex, "openai-codex/gpt-6-luna must exist in the Pi catalog");
			const first = await captured(codex, publish(codex, "native-one"));
			const second = await captured(codex, publish(codex, "native-two"));
			const portable = await captured(codex, null);
			const input = (body: unknown) => JSON.stringify((body as { input?: unknown }).input);
			ok(input(first).includes("native-one"));
			ok(input(second).includes("native-two"));
			ok(input(portable).includes("Summary of earlier work."), "the fallback sends the summary text");
			ok(!input(portable).includes('"compaction"'), "and no opaque item");
			notDeepStrictEqual(first, second);
			notDeepStrictEqual(first, portable);
			notDeepStrictEqual(second, portable);
		});
	});
});

describe("working-set core", () => {
	const BODY = "line one  \n\tline two\r\nüñîçødé\nend without newline";

	const TS = "2026-08-21T00:00:00.000Z";

	function isRecord(value: unknown): value is Record<string, unknown> {
		return typeof value === "object" && value !== null;
	}

	function message(turnId: string, parentTurnId: string | null, role: "user" | "assistant"): MessageEntry {
		return { kind: "message", turnId, parentTurnId, timestamp: TS, role, payload: { text: turnId } };
	}

	function result(turnId: string, parentTurnId: string): MessageEntry {
		return {
			kind: "message",
			turnId,
			parentTurnId,
			timestamp: TS,
			role: "tool_result",
			payload: {
				toolCallId: "call-1",
				toolName: "read",
				result: { content: [{ type: "text", text: BODY }], details: { paths: ["src/a.ts"] } },
				isError: false,
			},
		};
	}

	function eviction(turnId: string, parentTurnId: string): SessionEntry {
		return {
			kind: "contextEviction",
			basis: "request-context",
			turnId,
			parentTurnId,
			timestamp: TS,
			policyId: "age-horizon",
			trigger: "pressure",
			evicted: [
				{
					ref: { entry: "r1" },
					reason: "age_horizon",
					tokensFreed: 40,
					marker: "[evicted ref=r1 reason=age_horizon tool=read path=src/a.ts]",
				},
			],
			tokensBefore: 100,
			tokensAfter: 60,
			pressureBefore: 0.9,
			snapshotIdBefore: null,
		};
	}

	function trunk(): SessionEntry[] {
		return [message("u1", null, "user"), result("r1", "u1"), message("u2", "r1", "user")];
	}

	function resultBody(entry: SessionEntry | undefined): string | undefined {
		if (entry?.kind !== "message" || entry.role !== "tool_result") return undefined;
		const payload = entry.payload as { result?: { content?: Array<{ text?: string }> } };
		return payload.result?.content?.[0]?.text;
	}

	describe("working-set ledger boundary", () => {
		it("keeps bodies in the ledger and projects markers only for the model", () => {
			const entries = [...trunk(), eviction("e1", "u2")];
			const projected = projectWorkingSet(entries, foldWorkingSet(entries, "e1"));
			strictEqual(resultBody(entries[1]), BODY);
			strictEqual(resultBody(projected[1])?.includes(BODY), false);
			ok(JSON.stringify(projected[1]).includes("[evicted ref=r1"));
			const projectedResult = projected[1];
			if (projectedResult?.kind !== "message" || !isRecord(projectedResult.payload)) {
				throw new TypeError("projected tool result must be a message with an object payload");
			}
			strictEqual(projectedResult.payload.toolCallId, "call-1");
			deepStrictEqual(projectedResult.payload.result, {
				content: [{ type: "text", text: "[evicted ref=r1 reason=age_horizon tool=read path=src/a.ts]" }],
				details: { paths: ["src/a.ts"], workingSet: { evicted: true, reason: "age_horizon", ref: "r1" } },
			});
			deepStrictEqual(projectWorkingSet(projected, foldWorkingSet(entries, "e1")), projected);
		});

		it("recalls the original bytes at the tail without readmitting the prefix", () => {
			const entries = [...trunk(), eviction("e1", "u2")];
			const recalled = resolveRecall(entries, foldWorkingSet(entries, "e1"), "r1");
			ok(recalled.ok);
			strictEqual(recalled.result.body, BODY);
			const fields = buildRecallFields(recalled.result, { trigger: "tool", toolCallId: "recall-call" });
			const next: SessionEntry[] = [...entries, { ...fields, turnId: "recall-1", parentTurnId: "e1", timestamp: TS }];
			const view = foldWorkingSet(next, "recall-1");
			strictEqual(view.evicted.has("r1"), true);
			strictEqual(view.recalls, 1);
			strictEqual(resolveRecall(next, view, "r1").ok, true);
		});

		it("applies eviction state only along the selected branch", () => {
			const entries: SessionEntry[] = [
				...trunk(),
				message("branch-a", "u2", "user"),
				eviction("evict-a", "branch-a"),
				message("branch-b", "u2", "user"),
			];
			strictEqual(foldWorkingSet(entries, "evict-a").evicted.has("r1"), true);
			strictEqual(foldWorkingSet(entries, "branch-b").evicted.size, 0);
			strictEqual(resultBody(projectWorkingSet(entries, foldWorkingSet(entries, "branch-b"))[1]), BODY);
		});
		it("recalls summarized persisted bodies without eviction while respecting the selected branch", () => {
			const entries: SessionEntry[] = [
				...trunk(),
				{
					kind: "compactionSummary",
					turnId: "summary",
					parentTurnId: "u2",
					timestamp: TS,
					summary: "A prose checkpoint, not the original result.",
					tokensBefore: 100,
					firstKeptTurnId: "u2",
				},
				message("other", "u1", "assistant"),
			];
			const original = structuredClone(entries);
			const view = foldWorkingSet(entries, "u2");
			strictEqual(
				selectVisibleEntries(entries, "u2").some((entry) => entry.turnId === "r1"),
				false,
			);
			const recalled = resolveRecall(entries, view, "r1", "u2");
			ok(recalled.ok);
			strictEqual(recalled.result.body, BODY);
			strictEqual(recalled.result.state, "summarized");
			strictEqual(view.evicted.size, 0);
			deepStrictEqual(resolveRecall(trunk(), foldWorkingSet(trunk()), "r1"), {
				ok: false,
				error: { kind: "visible", ref: "r1" },
			});
			const otherView = foldWorkingSet(entries, "other");
			const refused = resolveRecall(entries, otherView, "r1", "other");
			ok(!refused.ok);
			strictEqual(refused.error.kind, "not_on_active_path");
			strictEqual(recallableRefListing(entries, otherView, { activeLeafTurnId: "other" }).total, 0);
			doesNotMatch(recallErrorMessage(refused.error, entries, otherView, "other"), /src\/a.ts/);
			const shown = resolveRecall(entries, otherView, "other", "other");
			ok(!shown.ok);
			strictEqual(shown.error.kind, "visible");
			const thinker: MessageEntry = { ...message("a2", "a1", "assistant"), payload: { thinking: "hidden" } };
			const replies: SessionEntry[] = [
				message("u1", null, "user"),
				message("a1", "u1", "assistant"),
				thinker,
				message("u2", "a2", "user"),
				{ ...(entries[3] as SessionEntry), parentTurnId: "u2" },
			];
			const replyView = foldWorkingSet(replies, "summary");
			const reply = resolveRecall(replies, replyView, "a1", "summary");
			ok(reply.ok);
			strictEqual(reply.result.body, "a1");
			strictEqual(reply.result.state, "summarized");
			const thinking = resolveRecall(replies, replyView, "a2", "summary");
			ok(!thinking.ok);
			match(recallErrorMessage(thinking.error, replies, replyView, "summary"), /thinking is not recallable/);
			deepStrictEqual(entries, original);
		});

		it("discovers beyond eight refs by bounded query pages through the production recall tool", async () => {
			const entries: SessionEntry[] = [message("u1", null, "user")];
			for (let i = 1; i <= 14; i += 1) {
				const entry = result(`r${i}`, i === 1 ? "u1" : `r${i - 1}`);
				entry.payload = { toolName: "read", result: { text: BODY, details: { paths: [`src/file${i}.ts`] } } };
				entries.push(entry);
			}
			entries.push({
				kind: "compactionSummary",
				turnId: "s",
				parentTurnId: "r14",
				timestamp: TS,
				summary: "checkpoint",
				tokensBefore: 1000,
				firstKeptTurnId: "",
			});
			const recorded: SessionEntry[] = [];
			const tool = createContextTool({
				session: {
					hasSession: () => true,
					readEntries: () => entries,
					activeLeafTurnId: () => "r14",
					appendEntry: (fields) => {
						const entry = {
							...fields,
							turnId: "recalled",
							parentTurnId: fields.parentTurnId ?? null,
							timestamp: TS,
						} as SessionEntry;
						recorded.push(entry);
						return entry;
					},
				},
			});
			const first = await tool.run({ scope: "recall" });
			ok(first.kind === "ok");
			match(first.output, /offset=8/);
			doesNotMatch(first.output, /r9 \(|line one/);
			const second = await tool.run({ scope: "recall", offset: 8 });
			ok(second.kind === "ok");
			match(second.output, /r9 \(read src\/file9.ts\)/);
			match(second.output, /r14 \(/);
			match(second.output, /End of matching/);
			const query = await tool.run({ scope: "recall", query: "READ file9.ts", limit: 1 });
			ok(query.kind === "ok");
			match(query.output, /r9 \(/);
			doesNotMatch(query.output, /r1 \(/);
			// CTX-5: any term matches, so a query naming two files lists both; a term matching nothing drops nothing.
			const both = recallableRefListing(entries, foldWorkingSet(entries), { query: "file9.ts file3.ts FACT" });
			deepStrictEqual([both.total, both.refs.map((row) => row.split(" ")[0])], [2, ["r3", "r9"]]);
			strictEqual(recorded.length, 0, "discovery must not create churn records");
			strictEqual(recallableRefListing(entries, foldWorkingSet(entries), { limit: 100 }).refs.length, 12);
			const recalled = await tool.run({ scope: "recall", ref: "r9" });
			ok(recalled.kind === "ok");
			ok(recalled.output.includes(BODY));
			strictEqual(recorded[0]?.kind, "contextRecall");
			strictEqual(recorded[0]?.parentTurnId, "r14");
			strictEqual((recalled.details?.recall as { state: string }).state, "summarized");
		});

		it("Astra #7: a recall batch resolves the fit reserve at the input it would carry", async () => {
			const runtime = {
				runtimeResolution: {
					capabilityDecisions: { maxTokens: 32_768 },
					contextWindowDetails: { effectiveContextWindow: 65_536 },
				},
				agent: { state: { model: { api: "openai-completions", contextWindow: 65_536, maxTokens: 32_768 } } },
			} as unknown as Parameters<typeof resolveFitOutputReserve>[0];
			const reserveAt = (tokens: number) => resolveFitOutputReserve(runtime, tokens);
			strictEqual(reserveAt(40_000), 21_440);
			// Two summarized reads whose recalled bodies cost 2,250 tokens each.
			const entries: SessionEntry[] = [message("u1", null, "user")];
			for (const ref of ["r1", "r2"]) {
				const entry = result(ref, entries.at(-1)?.turnId ?? "u1");
				entry.payload = { toolName: "read", result: { text: "x".repeat(8_926), details: { paths: [`${ref}.ts`] } } };
				entries.push(entry);
			}
			entries.push({
				kind: "compactionSummary",
				turnId: "s",
				parentTurnId: "r2",
				timestamp: TS,
				summary: "checkpoint",
				tokensBefore: 1,
				firstKeptTurnId: "",
			});
			const view = {
				historical: false,
				inputTokens: 40_000,
				outputReserveTokens: reserveAt(40_000),
				effectiveWindow: 65_536,
			} as LiveBudgetView;
			const tool = createContextTool({
				getContextBudget: () => ({ status: "available", capability: "native", view, outputReserveAt: reserveAt }),
				session: {
					hasSession: () => true,
					readEntries: () => entries,
					activeLeafTurnId: () => "s",
					appendEntry: (fields) => ({ ...fields, turnId: "recalled", parentTurnId: "s", timestamp: TS }) as SessionEntry,
				},
			});
			const batch = { sessionId: "astra-7", turnId: "batch" };
			for (const ref of ["r1", "r2"]) {
				const recalled = await tool.run({ scope: "recall", ref }, batch);
				ok(recalled.kind === "ok");
				doesNotMatch(recalled.output, /no room/, `${ref} fits at 44,500 input with a 16,940 reserve`);
			}
		});
	});

	describe("failed command rerun", () => {
		/** One bash step that failed as turn-runtime persists it: the registry's error reason rides `blockReason`. */
		function failedRun(id: string, parent: string, bodyChars = 2000): SessionEntry[] {
			const args = { command: "pnpm test" };
			return [
				{
					kind: "message",
					turnId: `a-${id}`,
					parentTurnId: parent,
					timestamp: TS,
					role: "assistant",
					payload: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: args }] },
				},
				{
					kind: "message",
					turnId: id,
					parentTurnId: `a-${id}`,
					timestamp: TS,
					role: "tool_result",
					payload: {
						toolCallId: id,
						toolName: "bash",
						result: { content: [{ type: "text", text: "x".repeat(bodyChars) }] },
						isError: true,
						outcome: "error",
						blockReason: "exit 1",
					},
				},
			];
		}

		it("lets the pressure path supersede a failed run once the same command reran", () => {
			const entries = [message("u1", null, "user"), ...failedRun("test1", "u1"), ...failedRun("test2", "test1")];
			const input = {
				entries,
				view: EMPTY_WORKING_SET_VIEW,
				cwd: "/repo",
				settings: { ...DEFAULT_WORKING_SET_SETTINGS, protectLastTurns: 1, protectLastSteps: 1 },
				pressure: { tokens: 90_000, contextWindow: 100_000, threshold: 0.8, target: 0.6 },
				estimateTokens: (entry: SessionEntry) => Math.ceil(JSON.stringify(entry).length / 4),
			};
			const plan = planEviction(structuralV2Policy, input);
			ok(plan);
			deepStrictEqual(
				plan.items.map((item) => [item.ref.entry, item.reason]),
				[["test1", "superseded_call"]],
			);
		});

		it("reads a failed run with a reason but no outcome as a failure, not a refusal", () => {
			const unrecorded = (id: string, parent: string) =>
				failedRun(id, parent).map((entry) => {
					if (entry.kind !== "message" || entry.role !== "tool_result") return entry;
					const { outcome: _outcome, ...payload } = entry.payload as Record<string, unknown>;
					return { ...entry, payload };
				});
			const entries = [message("u1", null, "user"), ...unrecorded("test1", "u1"), ...unrecorded("test2", "test1")];
			const plan = planEviction(structuralV2Policy, {
				entries,
				view: EMPTY_WORKING_SET_VIEW,
				cwd: "/repo",
				settings: { ...DEFAULT_WORKING_SET_SETTINGS, protectLastTurns: 1, protectLastSteps: 1 },
				pressure: { tokens: 90_000, contextWindow: 100_000, threshold: 0.8, target: 0.6 },
				estimateTokens: (entry: SessionEntry) => Math.ceil(JSON.stringify(entry).length / 4),
			});
			ok(plan);
			deepStrictEqual(
				plan.items.map((item) => [item.ref.entry, item.reason]),
				[["test1", "superseded_call"]],
			);
		});

		it("keeps a cheap stale unit whose eviction would re-write a long cached span, unless the fit is forced", () => {
			const history: SessionEntry[] = [];
			let parent = "old2";
			for (let i = 0; i < 20; i += 1) {
				const turn = message(`h${i}`, parent, i % 2 === 0 ? "user" : "assistant");
				turn.payload = { text: "y".repeat(2000) };
				history.push(turn);
				parent = turn.turnId;
			}
			const entries = [
				message("u1", null, "user"),
				...failedRun("old1", "u1", 1200),
				...failedRun("old2", "old1", 1200),
				...history,
				...failedRun("new1", parent),
				...failedRun("new2", "new1"),
			];
			const input = {
				entries,
				view: EMPTY_WORKING_SET_VIEW,
				cwd: "/repo",
				settings: { ...DEFAULT_WORKING_SET_SETTINGS, protectLastTurns: 1, protectLastSteps: 1 },
				pressure: { tokens: 90_000, contextWindow: 100_000, threshold: 0.8, target: 0.6 },
				estimateTokens: (entry: SessionEntry) => Math.ceil(JSON.stringify(entry).length / 4),
			};
			const priced = planEviction(structuralV2Policy, input);
			ok(priced);
			deepStrictEqual(
				priced.items.map((item) => item.ref.entry),
				["new1"],
			);
			const forced = planEviction(structuralV2Policy, { ...input, pressure: { ...input.pressure, forced: true } });
			ok(forced);
			deepStrictEqual(forced.items.map((item) => item.ref.entry).sort(), ["new1", "old1", "old2"]);
		});
	});
});

describe("working-set skill protection", () => {
	const TS = "2026-11-15T00:00:00.000Z";

	const SKILL = { name: "desk-manage", path: "/skills/desk-manage/SKILL.md", hash: "h1", source: "plugin" };

	function skillLoad(turnId: string): SessionEntry {
		return {
			kind: "message",
			turnId,
			parentTurnId: null,
			timestamp: TS,
			role: "tool_result",
			payload: {
				toolCallId: turnId,
				toolName: "gateway",
				result: { content: [{ type: "text", text: "x".repeat(4000) }], details: { ...SKILL, capability: "context" } },
				isError: false,
			},
		};
	}

	function protectedIds(entries: SessionEntry[]): string[] {
		const input: PolicyInput = {
			entries,
			view: EMPTY_WORKING_SET_VIEW,
			cwd: null,
			settings: DEFAULT_WORKING_SET_SETTINGS,
			pressure: { tokens: 90_000, contextWindow: 100_000, threshold: 0.8, target: 0.6 },
			estimateTokens: () => 1000,
		};
		const index = { chainMembers: new Map(), byRef: new Map() } as unknown as PathIndex;
		return entries.flatMap((entry, entryIndex) =>
			entry.kind === "message" &&
			entry.role === "tool_result" &&
			isProtected(entry, { entryIndex, cutoffIndex: 99, input, index })
				? [entry.turnId]
				: [],
		);
	}

	const activation: SessionEntry = {
		kind: "skillActivation",
		turnId: "act-1",
		parentTurnId: null,
		timestamp: TS,
		activation: { name: SKILL.name, filePath: SKILL.path, hash: SKILL.hash, source: "plugin", triggeredBy: "tool" },
	} as SessionEntry;

	function state(refs: string[]): SessionEntry {
		return {
			kind: "custom",
			turnId: `state-${refs.length}`,
			parentTurnId: null,
			timestamp: TS,
			customType: "skillContextState",
			data: { version: 1, activationRefs: refs },
		} as SessionEntry;
	}

	it("eviction keeps the newest body of a skill the session still runs, and only that one", () => {
		strictEqual(protectedIds([skillLoad("load-1"), activation, state(["act-1"])]).join(","), "load-1");
		strictEqual(
			protectedIds([skillLoad("load-1"), activation, skillLoad("load-2"), state(["act-1"])]).join(","),
			"load-2",
		);
		// The operator turned skills off: nothing is pinned.
		strictEqual(protectedIds([skillLoad("load-1"), activation, state([])]).join(","), "");
	});
});

describe("contracts/context lifecycle", () => {
	const fingerprint = { treeHash: "a".repeat(64), gitHead: null, loc: 1 };

	const generation = {
		mode: "model" as const,
		parserOutcome: "parsed" as const,
		runId: "run-7",
		connectionId: "local",
		wireModelId: "model-7",
		tokenCount: 42,
	};

	function snapshot(turnId: string, source: string, window: number, providerId = "local", modelId = "model-7") {
		return captureContextSnapshot({
			sessionId: "session-1",
			turnId,
			providerId,
			runtimeId: "runtime-1",
			modelId,
			systemPrompt: "system context",
			conversationMessages: [{ role: "user", content: "inspect the repository" }],
			activeToolSchemas: [{ name: "read", description: "read a file", parameters: { type: "object" } }],
			desiredContextWindow: 131_072,
			effectiveContextWindow: window,
			contextWindowSource: source,
			compactionThreshold: 0.8,
		});
	}

	let isolated: IsolatedPancodeEnv;

	beforeEach(async () => {
		isolated = await isolatePancodeEnv("pancode-context-lifecycle-");
	});

	afterEach(() => isolated.restore());

	it("normalizes initialization options before validating and dispatching", () => {
		deepStrictEqual(applyInitImplications({ rewritePancodeMd: true }), {
			rewritePancodeMd: true,
			applyPancodeMd: true,
		});
		deepStrictEqual(bootstrapInputFromInitOptions({ rewritePancodeMd: true, heuristic: true }), {
			rewritePancodeMd: true,
			applyPancodeMd: true,
		});
		strictEqual(validateInitOptions({ proposePancodeMd: true, adopt: true })?.includes("cannot be combined"), true);
		strictEqual(validateInitOptions({ adopt: true }), null);
	});

	it("reconciles estimates to provider usage without losing the original comparison", () => {
		const estimated = snapshot("turn-1", "configured", 100_000);
		const estimateTokens = estimated.estimatedTokens ?? 0;
		const usage = {
			input: estimateTokens + 400,
			output: 25,
			cacheRead: 100,
			cacheWrite: 50,
			totalTokens: estimateTokens + 575,
		} as Usage;
		const reconciled = reconcileSnapshot(estimated, usage);

		strictEqual(reconciled.estimatedTokens, estimateTokens);
		strictEqual(reconciled.reconciledTokens, estimateTokens + 550);
		strictEqual(reconciled.categories.streaming, 25);
		strictEqual(reconciled.sources.total, "reconciled");
		strictEqual(reconciled.divergenceRatio, Math.round(((estimateTokens + 550) / estimateTokens) * 1000) / 1000);
	});

	it("keeps fixed prompt estimates stable across growing provider totals and separates tool results", () => {
		const initial = snapshot("turn-tools", "configured", 100000);
		initial.categories.toolResults = 800;
		const usage = (input: number) => ({ input, output: 25, cacheRead: 0, cacheWrite: 0 }) as Usage;
		const first = reconcileSnapshot(initial, usage(2000));
		const next = reconcileSnapshot(first, usage(6000));
		strictEqual(next.categories.tools, initial.categories.tools);
		strictEqual(next.categories.system, initial.categories.system);
		strictEqual(next.categories.toolResults, 800);
		strictEqual(snapshotInputTokens(next), 6000);
		strictEqual(next.categories.streaming, 25);
		strictEqual(next.sources.splits.tools, "estimated");
		strictEqual(next.categories.messages - first.categories.messages, 4000);
		const small = reconcileSnapshot(initial, usage(1));
		strictEqual(snapshotInputTokens(small), 1);
		ok(Object.values(small.categories).every((value) => value >= 0));
		const legacy = structuredClone(initial);
		delete legacy.categories.toolResults;
		strictEqual(snapshotInputTokens(reconcileSnapshot(legacy, usage(2000))), 2000);
	});

	it("classifies tool-result messages independently of schemas and ordinary messages", () => {
		const captured = captureContextSnapshot({
			sessionId: "s",
			turnId: "t",
			providerId: "p",
			runtimeId: "r",
			modelId: "m",
			systemPrompt: "fixed",
			activeToolSchemas: [{ name: "read", description: "fixed schema" }],
			conversationMessages: [
				{ role: "user", content: "hello" },
				{ role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "x".repeat(4000) }] },
			],
			desiredContextWindow: 100000,
			effectiveContextWindow: 100000,
			contextWindowSource: "configured",
			compactionThreshold: 0.9,
		});
		ok((captured.categories.toolResults ?? 0) >= 1000);
		ok(captured.categories.tools < 100);
		ok(captured.categories.messages < 100);
	});

	it("refreshes the index while preserving handbook-generation provenance", async () => {
		const cwd = isolated.dir;
		mkdirSync(join(cwd, "src"), { recursive: true });
		writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "context-lifecycle", type: "module" }));
		writeFileSync(join(cwd, "src", "index.ts"), "export const contextLifecycle = true;\n");
		writePancodeState(cwd, { version: 1, fingerprint, lastBootstrap: generation });

		const result = await runContextRefresh({ cwd, now: () => new Date("2026-08-31T12:00:00.000Z") });

		strictEqual(result.action, "refreshed");
		strictEqual(result.codewikiEntries, 1);
		deepStrictEqual(readPancodeState(cwd)?.lastBootstrap, generation);
		strictEqual(readPancodeState(cwd)?.lastIndexedAt, "2026-08-31T12:00:00.000Z");
	});

	it("retains an existing-guide exploration as a proposal without changing published provenance", async () => {
		const cwd = isolated.dir;
		const path = join(cwd, "PANCODE.md");
		const authored = "Keep this authored instruction and its exact formatting.\n";
		writeFileSync(path, authored);
		writeFileSync(join(cwd, "index.ts"), "export const calibration = true;\n");
		writePancodeState(cwd, { version: 1, fingerprint, lastBootstrap: generation });
		const result = await runBootstrap({
			cwd,
			generate(input) {
				strictEqual(input.existingPancodeMdText, authored);
				input.reportGeneration?.({
					mode: "model",
					parserOutcome: "parsed",
					run: { runId: "proposal-run", structuredOutputMode: "prompt-parser", promptBytes: 100, outputBytes: 100 },
				});
				return {
					projectName: "Calibration",
					identity: "A calibration fixture.",
					conventions: [],
					invariants: [],
					sections: [{ title: "Calibration", body: "Read `index.ts` before changing the calibration entry point." }],
				};
			},
		});
		strictEqual(result.summary.action, "proposed");
		ok(result.summary.proposalPath);
		ok(readFileSync(result.summary.proposalPath, "utf8").includes("calibration entry point"));
		strictEqual(readFileSync(path, "utf8"), authored);
		deepStrictEqual(readPancodeState(cwd)?.lastBootstrap, generation);
		strictEqual(result.telemetry.generation.run?.runId, "proposal-run");
	});

	it("keeps explicit proposals unpublished when no handbook exists", async () => {
		const cwd = isolated.dir;
		writeFileSync(join(cwd, "index.py"), "value = 1\n");
		const result = await runBootstrap({ cwd, proposePancodeMd: true });
		strictEqual(result.summary.action, "proposed");
		ok(result.summary.proposalPath && existsSync(result.summary.proposalPath));
		strictEqual(existsSync(join(cwd, "PANCODE.md")), false);
		strictEqual(readPancodeState(cwd)?.lastBootstrap, undefined);
		strictEqual(result.summary.absorb, undefined);
	});

	it("accepts a proposal byte for byte, and refuses once the handbook changed after the draft", async () => {
		const cwd = isolated.dir;
		const path = join(cwd, "PANCODE.md");
		writeFileSync(join(cwd, "index.py"), "value = 1\n");
		writeFileSync(path, "# Project\n\nAuthored notes.\n");
		let text = "";
		const io = {
			stdout: (chunk: string) => {
				text += chunk;
			},
			stderr: () => {},
		};
		const first = await runBootstrap({ cwd, proposePancodeMd: true, io });
		const proposal = first.summary.proposalPath ?? "";
		ok(text.includes(`context init --accept ${proposalId(proposal)}`), text);
		const accepted = acceptHandbookProposal(cwd, proposalId(proposal));
		strictEqual(accepted.ok, true);
		deepStrictEqual(readFileSync(path), readFileSync(proposal));

		const second = await runBootstrap({ cwd, proposePancodeMd: true });
		writeFileSync(path, "# Project\n\nEdited after the draft.\n");
		const refused = acceptHandbookProposal(cwd, second.summary.proposalPath);
		strictEqual(refused.ok, false);
		ok(!refused.ok && refused.reason.includes("PANCODE.md changed since the proposal was written"));
		strictEqual(readFileSync(path, "utf8"), "# Project\n\nEdited after the draft.\n");
	});

	it("records the accepted draft's generation, and refuses a handbook it cannot read or whose bytes changed", async () => {
		const cwd = isolated.dir;
		const path = join(cwd, "PANCODE.md");
		writeFileSync(join(cwd, "index.py"), "value = 1\n");
		writeFileSync(path, Buffer.from([0x23, 0x20, 0x50, 0x0a, 0xff, 0x0a]));
		const first = await runBootstrap({ cwd, proposePancodeMd: true });
		strictEqual(readPancodeState(cwd)?.lastBootstrap, undefined);
		writeFileSync(path, Buffer.from([0x23, 0x20, 0x50, 0x0a, 0xfe, 0x0a]));
		const changed = acceptHandbookProposal(cwd, first.summary.proposalPath);
		ok(!changed.ok && changed.reason.includes("changed since the proposal was written"), JSON.stringify(changed));

		const second = await runBootstrap({ cwd, proposePancodeMd: true });
		strictEqual(acceptHandbookProposal(cwd, second.summary.proposalPath).ok, true);
		strictEqual(readPancodeState(cwd)?.lastBootstrap?.mode, "heuristic");

		const third = await runBootstrap({ cwd, proposePancodeMd: true });
		rmSync(path);
		mkdirSync(path);
		const unreadable = acceptHandbookProposal(cwd, third.summary.proposalPath);
		ok(!unreadable.ok && unreadable.reason.includes("cannot be read"), JSON.stringify(unreadable));
	});

	it("parses /context init --accept with an optional proposal id and refuses it beside other flags", () => {
		deepStrictEqual(parseSlashCommand("/context init --accept 20260101T000000Z-x"), {
			kind: "init",
			options: { accept: true, acceptRef: "20260101T000000Z-x" },
		});
		deepStrictEqual(parseSlashCommand("/context init --accept"), { kind: "init", options: { accept: true } });
		strictEqual(parseSlashCommand("/context init --accept --apply").kind, "usage-error");
		strictEqual(parseSlashCommand("/context init 20260101T000000Z-x").kind, "usage-error");
	});

	it("repairs wiki links only when their root path or longest matching suffix identifies one page", () => {
		const wiki = join(isolated.dir, ".pancode", "wiki");
		for (const path of ["tests", "areas", "other"]) mkdirSync(join(wiki, path), { recursive: true });
		for (const path of ["engine.md", "tests/contracts.md", "areas/shared.md", "other/shared.md"]) {
			writeFileSync(join(wiki, path), "# Target\n\nTarget details.\n");
		}
		const page = join(wiki, "tests/extended.md");
		writeFileSync(
			page,
			[
				"# Extended\n",
				"[Contracts](tests/contracts.md#coverage)",
				"[Engine](engine.md)",
				"[Wrong prefix](old/areas/shared.md#details)",
				"[Suffix](contracts.md)",
				"[Ambiguous](old/shared.md#details)",
				"[Missing](missing.md#details)",
				"[Valid](../engine.md#details)",
				"[External](https://example.com/engine.md)",
				"[Local anchor](#details)",
			].join("\n"),
		);
		const plan = { version: 1 as const, overview: "", pages: [] };
		const report = assembleWikiTree({ dir: wiki, sourceRoot: isolated.dir, plan });
		const repaired = readFileSync(page, "utf8");
		for (const link of [
			"[Contracts](contracts.md#coverage)",
			"[Engine](../engine.md)",
			"[Wrong prefix](../areas/shared.md#details)",
			"[Suffix](contracts.md)",
			"[Ambiguous](old/shared.md#details)",
			"[Missing](missing.md#details)",
			"[Valid](../engine.md#details)",
			"[External](https://example.com/engine.md)",
			"[Local anchor](#details)",
		])
			ok(repaired.includes(link), link);
		deepStrictEqual(
			report.issues.filter((issue) => issue.kind === "link"),
			[
				{ page: "tests/extended.md", kind: "link", reference: "old/shared.md" },
				{ page: "tests/extended.md", kind: "link", reference: "missing.md" },
			],
		);
		ok(repaired.includes("<!-- pancode:wiki unresolved links: old/shared.md, missing.md;"));
		assembleWikiTree({ dir: wiki, sourceRoot: isolated.dir, plan });
		strictEqual(readFileSync(page, "utf8"), repaired);
	});

	it("publishes canonical body citations while preserving suffixes, mentions, fences and source metadata", () => {
		const wiki = join(isolated.dir, ".pancode", "wiki");
		for (const path of [".pancode/wiki", "src", "other", "apps/gui/tests"]) {
			mkdirSync(join(isolated.dir, path), { recursive: true });
		}
		for (const path of ["src/index.ts", "other/index.ts", "apps/gui/tests/view.test.ts"]) {
			writeFileSync(join(isolated.dir, path), "source\n");
		}
		writeFileSync(
			join(isolated.dir, "src/main.ts"),
			'const artifact = "settings.yaml";\nconst path = "verdict-" + tier + ".json";\n',
		);
		const page = join(wiki, "architecture.md");
		writeFileSync(
			page,
			[
				"---\ntitle: Architecture\nsources:\n  - src/main.ts\ntests:\n  - apps/gui/tests/view.test.ts\n---",
				"# Architecture\n",
				"See `tests/view.test.ts::Suite::case`, `src/main.js:1-2:main`, and `main.js#L1-L2`.",
				"Names: `index.ts`, `settings.yaml`, `verdict-<tier>.json`, `src/*.ts`, and `toString`.",
				"```ts\nconst file = `fenced.js`;\n```",
				"~~~text\n`fenced.js`\n~~~",
				"~~~markdown\n~~~text\n`fenced.js`\n~~~~ \nAfter tilde: `main.js#L2`.",
				"```markdown\n````text\n`fenced.js`\n```\nAfter backtick: `main.js:1`.",
				"````text\n```ts\n`fenced.js`\n```\n````",
				"```text\n`fenced.js`",
			].join("\n"),
		);
		const plan = { version: 1 as const, overview: "", pages: [] };
		assembleWikiTree({ dir: wiki, sourceRoot: isolated.dir, plan });
		const canonical = readFileSync(page, "utf8");
		ok(
			canonical.includes(
				"See `apps/gui/tests/view.test.ts::Suite::case`, `src/main.ts:1-2:main`, and `src/main.ts#L1-L2`.",
			),
			canonical,
		);
		const { metadata } = readWikiPage({ pagePath: "architecture.md", content: canonical });
		deepStrictEqual(metadata.sources, ["src/main.ts"]);
		deepStrictEqual(metadata.tests, ["apps/gui/tests/view.test.ts"]);
		ok(canonical.includes("Names: `index.ts`, `settings.yaml`, `verdict-<tier>.json`, `src/*.ts`, and `toString`."));
		ok(canonical.includes("```ts\nconst file = `fenced.js`;\n```"));
		ok(canonical.includes("~~~text\n`fenced.js`\n~~~"));
		ok(canonical.includes("~~~markdown\n~~~text\n`fenced.js`\n~~~~ \nAfter tilde: `src/main.ts#L2`."));
		ok(canonical.includes("```markdown\n````text\n`fenced.js`\n```\nAfter backtick: `src/main.ts:1`."));
		ok(canonical.includes("````text\n```ts\n`fenced.js`\n```\n````"));
		ok(canonical.includes("```text\n`fenced.js`"));
		assembleWikiTree({ dir: wiki, sourceRoot: isolated.dir, plan });
		strictEqual(readFileSync(page, "utf8"), canonical);
	});

	it("preserves authored body bytes and keeps unsafe repairs pending across assembly", () => {
		const wiki = join(isolated.dir, ".pancode/wiki");
		mkdirSync(join(wiki, "section"), { recursive: true });
		mkdirSync(join(isolated.dir, "src"), { recursive: true });
		writeFileSync(join(isolated.dir, "src/main.ts"), "source\n");
		writeFileSync(join(wiki, "target.md"), "# Target\n\nTarget details.\n");
		writeFileSync(join(wiki, "section/local.md"), "# Local\n\nLocal details.\n");
		const body = "\r\n# Café 🧪\r\n\r\n\r\nRésumé: `main.ts` and [Target](target.md).\r\n\r\n  ";
		const unsafe = "# Draft\r\n\r\n[Target](\r\n target.md) and `main.ts` twice: `main.ts`.\r\n";
		for (const [name, text] of [
			["safe", body],
			["unsafe", unsafe],
			["rooted", "# Rooted\n\n[Root](/local.md) and `main.ts`.\n"],
		]) {
			writeFileSync(join(wiki, `section/${name}.md`), `---\nsources: [src/main.ts]\n---\n${text}`);
		}
		const plan = {
			version: 1 as const,
			overview: "",
			pages: ["safe", "unsafe", "rooted"].map((name) => ({
				path: `section/${name}.md`,
				title: name,
				intent: "",
				sources: ["src/main.ts"],
				status: "written" as const,
				attempts: 1,
			})),
		};
		const report = assembleWikiTree({ dir: wiki, sourceRoot: isolated.dir, plan });
		const safe = readFileSync(join(wiki, "section/safe.md"), "utf8");
		strictEqual(
			readWikiPage({ pagePath: "section/safe.md", content: safe }).body,
			body.replace("`main.ts`", "`src/main.ts`").replace("target.md", "../target.md"),
		);
		strictEqual(plan.pages[0]?.status, "written");
		strictEqual(plan.pages[1]?.status, "pending");
		// /local.md names the wiki root, so section/local.md must not satisfy it.
		strictEqual(plan.pages[2]?.status, "pending");
		deepStrictEqual(
			report.issues.filter((issue) => issue.page === "section/rooted.md" && issue.kind === "link"),
			[{ page: "section/rooted.md", kind: "link", reference: "/local.md" }],
		);
		ok(report.issues.some((issue) => issue.kind === "repair"));
		const pending = readFileSync(join(wiki, "section/unsafe.md"), "utf8");
		ok(
			readWikiPage({ pagePath: "section/unsafe.md", content: pending }).body.startsWith(
				unsafe.replaceAll("`main.ts`", "`src/main.ts`"),
			),
		);
		ok(readFileSync(join(wiki, "quickstart.md"), "utf8").includes("unsafe.md) (pending draft)"));
		assembleWikiTree({ dir: wiki, sourceRoot: isolated.dir, plan });
		strictEqual(readFileSync(join(wiki, "section/safe.md"), "utf8"), safe);
		strictEqual(readFileSync(join(wiki, "section/unsafe.md"), "utf8"), pending);
	});

	it("keeps backslashes, pipes and backticks in one wiki routing cell without changing displayed code", () => {
		const wiki = join(isolated.dir, ".pancode", "wiki");
		mkdirSync(wiki, { recursive: true });
		const command = "check \\| `safe` *loud*\rbefore\nnext\r\nlast\u2028line\u2029end";
		writeFileSync(
			join(wiki, "architecture.md"),
			`---\ntitle: "Architecture \\\\| safe"\nvalidate: [${JSON.stringify(command)}]\nsymbols: [entry]\n---\n# Architecture\n\nDetails.\n`,
		);
		assembleWikiTree({
			dir: wiki,
			sourceRoot: isolated.dir,
			plan: { version: 1, overview: "", pages: [] },
		});
		const quickstart = readFileSync(join(wiki, "quickstart.md"), "utf8");
		const table = marked.lexer(quickstart).find((token): token is Tokens.Table => token.type === "table");
		ok(table);
		strictEqual(table.rows[0]?.length, 6);
		strictEqual(table.rows[0]?.[0]?.text, "Architecture \\\\| safe");
		const cell = table.rows[0]?.[5];
		ok(cell);
		strictEqual(decodeHTML(cell.text), "<code>check \\| `safe` *loud* before next last line end</code>");
		ok(!marked.parse(quickstart, { async: false }).includes("<em>"));
	});

	it("writes the canonical wiki repair marker and consumes the previous one", () => {
		const wiki = join(isolated.dir, ".pancode", "wiki");
		mkdirSync(wiki, { recursive: true });
		const page = join(wiki, "architecture.md");
		writeFileSync(
			page,
			"# Architecture\n\nArchitecture details.\n\n[Missing](missing.md)\n\n<!-- pancode:wiki stale marker -->\n",
			"utf8",
		);
		const plan = { version: 1 as const, overview: "", pages: [] };
		assembleWikiTree({ dir: wiki, sourceRoot: isolated.dir, plan });
		const canonical = readFileSync(page, "utf8");
		strictEqual(canonical.includes("<!-- pancode:wiki unresolved links: missing.md;"), true);
		strictEqual(canonical.includes("stale marker"), false);
		strictEqual(canonical.split("<!-- pancode:wiki").length - 1, 1);
		assembleWikiTree({ dir: wiki, sourceRoot: isolated.dir, plan });
		strictEqual(readFileSync(page, "utf8"), canonical);
	});
});

describe("context harness self-awareness scopes", () => {
	it("advertises plan, review, and keys on the context surface and reports them on invalid scope", async () => {
		const surface = createContextToolSurface();
		const scopeSchema = (surface.parameters as { properties?: { scope?: { enum?: string[] } } }).properties?.scope;
		for (const expected of ["workspace", "settings", "plan", "review", "keys", "skills", "recall", "budget"]) {
			ok(scopeSchema?.enum?.includes(expected), `missing scope ${expected}`);
		}
		const tool = createContextTool();
		const bad = await tool.run({ scope: "bogus" });
		strictEqual(bad.kind, "error");
		if (bad.kind === "error") {
			ok(bad.message.includes("plan") && bad.message.includes("review") && bad.message.includes("keys"), bad.message);
		}
	});

	it("buildHarnessReview yields a differs-from-plan finding with its route fix when the active table diverges from planRoutes", () => {
		const settings = {
			...structuredClone(DEFAULT_SETTINGS),
			connections: [{ id: "local", runtime: "litellm", url: "http://127.0.0.1:4000", defaultModel: "main-m" }],
			routes: {
				main: "local/main-m",
				side: "local/other-m",
				agents: "local/other-m",
			},
		};
		const plan = {
			main: { connection: "local", model: "main-m", thinkingLevel: null },
			table: {
				routes: {
					side: {
						to: [{ connection: "local", model: "planned-m", thinkingLevel: null }],
						off: false,
						hosts: [],
						order: "listed" as const,
					},
					"agents.fast": {
						to: [{ connection: "local", model: "planned-m", thinkingLevel: null }],
						off: false,
						hosts: [],
						order: "listed" as const,
					},
					"agents.balanced": {
						to: [{ connection: "local", model: "planned-m", thinkingLevel: null }],
						off: false,
						hosts: [],
						order: "listed" as const,
					},
					"agents.deep": {
						to: [{ connection: "local", model: "planned-m", thinkingLevel: null }],
						off: false,
						hosts: [],
						order: "listed" as const,
					},
				},
				tasks: {},
			},
			reasons: { side: "smallest off-main model", "agents.fast": "smallest off-main model" },
			proposals: [],
			pendingProposals: [],
			unrouted: [],
			inventory: {
				connections: [
					{
						id: "local",
						runtimeId: "litellm",
						runtimeTier: "protocol" as const,
						pricing: "flat-rate" as const,
						chatEligible: true,
						agentEligible: true,
						available: true,
						verbs: ["chat" as const],
						models: [
							{
								id: "main-m",
								tier: "frontier" as const,
								lineage: "unknown" as const,
								verbs: ["chat" as const],
								tools: true,
								images: false,
								endpoint: "http://node-a",
								singleModelEndpoint: false,
								residency: "loaded" as const,
								dataClass: "hosted" as const,
							},
							{
								id: "other-m",
								tier: "standard" as const,
								lineage: "unknown" as const,
								verbs: ["chat" as const],
								tools: true,
								images: false,
								endpoint: "http://node-b",
								singleModelEndpoint: false,
								residency: "loaded" as const,
								dataClass: "hosted" as const,
							},
							{
								id: "planned-m",
								tier: "small" as const,
								lineage: "unknown" as const,
								verbs: ["chat" as const],
								tools: true,
								images: false,
								endpoint: "http://node-b",
								singleModelEndpoint: false,
								residency: "loaded" as const,
								dataClass: "hosted" as const,
							},
						],
					},
				],
			},
		};
		const review = buildHarnessReview({ settings, plan });
		const diff = review.findings.find((f) => f.source === "differs-from-plan" && f.role === "memory");
		ok(diff, `expected differs-from-plan finding for memory; got ${JSON.stringify(review.findings)}`);
		deepStrictEqual(diff.fix, { kind: "route", key: "memory", value: "local/planned-m" });
	});
});
