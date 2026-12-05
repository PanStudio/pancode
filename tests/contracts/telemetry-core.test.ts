// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert, { deepStrictEqual, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import type { StreamOptions } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { TSchema } from "typebox";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { economyLines } from "../../src/cli/telemetry-read.js";
import { loadSurfacesReport } from "../../src/cli/telemetry-surfaces.js";
import { renderTokenSources } from "../../src/cli/telemetry-tokens.js";
import type { PancodeSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { SurfaceId } from "../../src/core/side-surfaces.js";
import {
	claimWireEffort,
	observeWireEffort,
	stampWireEffort,
	wireEffortOf,
} from "../../src/core/telemetry/call-effort.js";
import {
	observedToolCallOrigin,
	TelemetryContextSchema,
	telemetryContext,
	withTelemetryContext,
	withToolTelemetryContext,
} from "../../src/core/telemetry/context.js";
import type { CostReportV1 } from "../../src/core/telemetry/dto.js";
import {
	CacheReportSchema,
	CallsReportSchema,
	CostReportSchema,
	SessionTelemetrySchema,
	TimelineSchema,
	WhyStoppedSchema,
} from "../../src/core/telemetry/dto.js";
import { factRef, parseFactRef } from "../../src/core/telemetry/dto-refs.js";
import type { CallEconomics, EconomyGroup } from "../../src/core/telemetry/economy.js";
import { callEconomicsOf, moneyQuantities, runEconomicsOf, sumInUnit } from "../../src/core/telemetry/economy.js";
import type { AgentRole } from "../../src/core/telemetry/enums.js";
import type { SegmentHeader, TelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { makeTelemetryRecord, readTelemetryRecord } from "../../src/core/telemetry/envelope.js";
import type { JournalEventName, JournalPayload } from "../../src/core/telemetry/events.js";
import { EVENTS, validPayload } from "../../src/core/telemetry/events.js";
import type { FactSum } from "../../src/core/telemetry/fact.js";
import { settingsFingerprintCommitment } from "../../src/core/telemetry/host-schemas.js";
import { telemetryHub } from "../../src/core/telemetry/hub.js";
import { newAttemptId, newCallId, newProcessId, newRecordId, UUID_V7_PATTERN } from "../../src/core/telemetry/ids.js";
import {
	telemetryJournalFiles,
	telemetryJournalPath,
	telemetryProcessDirectory,
	telemetryRunDirectory,
	telemetrySessionDirectory,
} from "../../src/core/telemetry/paths.js";
import type { PendingTelemetry } from "../../src/core/telemetry/producer.js";
import {
	beginCall,
	registerRunTelemetrySink,
	registerTelemetrySink,
	telemetryCallInContext,
} from "../../src/core/telemetry/producer.js";
import { checkRecordSchema } from "../../src/core/telemetry/record-check.js";
import { unreportedCacheReadWords } from "../../src/core/telemetry/render.js";
import type { CallSettled, CallStarted } from "../../src/core/telemetry/schemas.js";
import { crc32, encodeTelemetryLine, scanTelemetrySegment } from "../../src/core/telemetry/segment.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { compact } from "../../src/domains/memory/compaction/compact.js";
import type { MiddlewareContract } from "../../src/domains/middleware/contract.js";
import type { MiddlewareHookInput } from "../../src/domains/middleware/types.js";
import type { PromptsContract } from "../../src/domains/prompts/contract.js";
import type { ProvidersContract } from "../../src/domains/providers/contract.js";
import type { RuntimeDescriptor } from "../../src/domains/providers/types/runtime-descriptor.js";
import type { SafetyJudgementInput } from "../../src/domains/safety/decision-events.js";
import { safetyJudgedPayload } from "../../src/domains/safety/decision-events.js";
import type { SchedulingContract } from "../../src/domains/scheduling/contract.js";
import type { SessionContract, TurnInput } from "../../src/domains/session/contract.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import { loadTokenSourcesReport } from "../../src/domains/session/token-sources.js";
import { callSettlementFromMessage } from "../../src/domains/telemetry/call-facts.js";
import { callJournalHeader, openCallJournal, readCallJournal } from "../../src/domains/telemetry/call-journal.js";
import type { CallJournalOptions } from "../../src/domains/telemetry/call-scope.js";
import type { TelemetryContract } from "../../src/domains/telemetry/contract.js";
import { foldEconomy } from "../../src/domains/telemetry/economy-fold.js";
import { redactTelemetryValue, telemetryCommitment } from "../../src/domains/telemetry/objects.js";
import { continueSource, runningSelectionsForTesting } from "../../src/domains/telemetry/read-model/analysis.js";
import { explain, quantityOf, turnsSum } from "../../src/domains/telemetry/read-model.js";
import { cacheReport } from "../../src/domains/telemetry/read-model-cache.js";
import {
	costReport,
	economyReport,
	repoCostReport,
	runCostReport,
} from "../../src/domains/telemetry/read-model-cost.js";
import { callRecords, callsReport, sessionTelemetry } from "../../src/domains/telemetry/read-model-reports.js";
import { foldSideSurfaces } from "../../src/domains/telemetry/read-model-side-surfaces.js";
import type { RepoSource, SessionSource } from "../../src/domains/telemetry/read-model-sources.js";
import { repoOwner, withSettledCalls } from "../../src/domains/telemetry/read-model-sources.js";
import { timeline } from "../../src/domains/telemetry/read-model-timeline.js";
import { sessionOperatorMetrics, usageReport } from "../../src/domains/telemetry/read-model-usage.js";
import { whyStopped } from "../../src/domains/telemetry/read-model-why-stopped.js";
import { createSessionJournals } from "../../src/domains/telemetry/session-journals.js";
import {
	packShare,
	planShare,
	resolveShareScopes,
	telemetryShareSource,
	verifyShareArchive,
} from "../../src/domains/telemetry/share.js";
import { createLiveTelemetryModel } from "../../src/domains/telemetry/telemetry-live.js";
import {
	loadSessionTelemetrySource,
	loadSessionTelemetrySourceAsync,
} from "../../src/domains/telemetry/telemetry-source.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import { normalizeContext } from "../../src/engine/context.js";
import { lockedSynthesisRepromptMessages } from "../../src/engine/loop-guard-synthesis.js";
import { observePayloadBytes } from "../../src/engine/payload-bytes.js";
import type { AgentMessage, EngineModel } from "../../src/engine/types.js";
import { INTERRUPTED_TURN_NOTICE, UNRECORDED_TOOL_RESULT } from "../../src/engine/unrecorded-tool-call.js";
import { createSafetyJudgeHost } from "../../src/entry/safety-judge-host.js";
import { createSideRequestAdmission, withSidePurpose } from "../../src/entry/side-request-admission.js";
import { createRedactionTally } from "../../src/lib/secrets/redact.js";
import { assistantSessionPayload } from "../../src/session-control/chat-loop/messages.js";
import { createChatLoop } from "../../src/session-control/chat-loop.js";
import { buildReplayAgentMessagesFromTurns } from "../../src/session-control/session-replay-messages.js";
import { sideQuestionUsage } from "../../src/session-control/side-question.js";
import { syntheticCompactionSummary } from "../harness/compaction-summary.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";
import {
	absentRenderedOtherwise,
	costsOffPolicy,
	freeTextClassifiers,
	quantitiesOf,
	unknownRenderedAsTotal,
	unlabelledHashes,
	unmarkedEstimates,
	unmeasuredRenderedAsFalse,
	unparsableRefs,
	verdictsWithoutTokens,
} from "../harness/telemetry-lies.js";
import type { TelemetryCallOptions } from "../harness/telemetry-view.js";
import { goldenSessionJournal, goldenTelemetryRecords, telemetryCall } from "../harness/telemetry-view.js";

// Shared telemetry contexts: the main agent of a session, and the main agent of a process with no session.
const mainContext = (sessionId: string) => ({ sessionId, agent: { role: "main" as const, id: sessionId } });
const processContext = (processId: string) => ({
	sessionId: null,
	processId,
	agent: { role: "main" as const, id: processId },
});

describe("telemetry apikey envvar name", () => {
	it("a settings snapshot keeps the apiKeyEnvVar name and still withholds credential values", () => {
		const settings = {
			connections: [
				{
					id: "proxy",
					auth: { apiKeyEnvVar: "OPENAI_API_KEY", apiKey: "plain-words-passphrase" },
					headers: { Authorization: "Bearer abc" },
				},
			],
		};
		const out = redactTelemetryValue(settings, createRedactionTally(), true);
		const connection = out.connections[0];
		strictEqual(connection?.auth.apiKeyEnvVar, "OPENAI_API_KEY");
		ok(connection?.auth.apiKey.startsWith("[redacted:"));
		strictEqual(connection?.headers.Authorization, "[redacted:headers]");
	});
});

describe("telemetry multi install", () => {
	/**
	 * Multiple installs (#434 §13.2, R12): two PanCode versions share one state dir. This build settles calls in a
	 * session's journal before and after a newer install appends a segment of its own, holding a call this build folds,
	 * a record kind it does not know and a newer version of a kind it does, and keeps a store of its own beside the
	 * journal. This build skips and counts what it cannot read, folds what it can, and never renames, rewrites or deletes
	 * what the other install wrote, whether it is writing, reading or rebuilding.
	 */
	const SESSION = "shared-session";
	const ctx = mainContext(SESSION);

	/** This build's writer: open the session's journal, settle `records`, close it. */
	async function settle(
		directory: string,
		records: readonly TelemetryRecord[],
		context: TelemetryRecord["ctx"] = ctx,
	): Promise<void> {
		const journal = await openCallJournal({
			directory,
			context,
			writer: { pancodeVersion: "0.6.6", piVersion: "test" },
		});
		for (const record of records)
			journal.enqueue({
				kind: record.k,
				data: record.data,
				ctx: record.ctx,
				wallMs: Date.parse(record.t),
				mono: record.mono,
				recordId: record.id,
			} as PendingTelemetry);
		await journal.close();
	}

	/** Every journal segment's bytes, oldest first, wherever a writer rotated them. */
	async function journalBytes(directory: string): Promise<Buffer> {
		const names = telemetryJournalFiles(await readdir(directory));
		return Buffer.concat(await Promise.all(names.map((name) => readFile(join(directory, name)))));
	}

	test("two installs append to and read one state dir; neither retires the other's stores, and what one cannot read is skipped and counted", async () => {
		const stateDir = await mkdtemp(join(tmpdir(), "telemetry-multi-install-"));
		const directory = telemetrySessionDirectory(stateDir, SESSION);
		const store = join(stateDir, "sessions", "shared-workspace", SESSION);
		try {
			await settle(directory, telemetryCall(SESSION, { usd: 0.5, at: "2026-10-30T10:00:00.000Z" }));

			const at = { t: "2026-10-30T10:05:00.000Z", mono: 1 };
			const unknownKind = {
				...makeTelemetryRecord("session.resumed", { via: "resume" }, ctx, at),
				id: newRecordId(),
				k: "vnext.signal",
			};
			const newerVersion = {
				...makeTelemetryRecord("session.resumed", { via: "resume" }, ctx, at),
				id: newRecordId(),
				kv: 99,
			};
			const newer = Buffer.concat([
				encodeTelemetryLine(callJournalHeader({ pancodeVersion: "0.7.0", piVersion: "test" })),
				...telemetryCall(SESSION, { usd: 0.25, at: "2026-10-30T10:04:00.000Z" }).map(encodeTelemetryLine),
				encodeTelemetryLine(unknownKind as unknown as TelemetryRecord),
				encodeTelemetryLine(newerVersion as TelemetryRecord),
			]);
			await appendFile(telemetryJournalPath(directory), newer);
			const theirStores = [join(directory, "journal.vnext-index"), join(stateDir, "telemetry", "vnext", "state.json")];
			await mkdir(join(stateDir, "telemetry", "vnext"), { recursive: true });
			for (const store of theirStores) await writeFile(store, `kept by 0.7.0 at ${store}`);

			await settle(directory, telemetryCall(SESSION, { usd: 0.125, at: "2026-10-30T10:10:00.000Z" }));
			await mkdir(store, { recursive: true });
			await writeFile(
				join(store, "meta.json"),
				JSON.stringify({ id: SESSION, endedAt: "2026-10-30T10:11:00.000Z", owner: null }),
			);

			const holdsTheirs = async (when: string) => {
				ok((await journalBytes(directory)).includes(newer), `${when}: the newer install's segment is where it left it`);
				for (const store of theirStores)
					strictEqual(await readFile(store, "utf8"), `kept by 0.7.0 at ${store}`, `${when}: ${store}`);
			};
			await holdsTheirs("after this build wrote around it");

			const read = await readCallJournal(directory);
			strictEqual(read.skipped, 2, "an unknown kind and a newer version of a known one");
			strictEqual(read.damaged, 0);
			const source = loadSessionTelemetrySource(stateDir, SESSION);
			ok(source);
			const session = sessionTelemetry(source);
			strictEqual(session.journal.skipped, 2, "the session DTO counts what this build could not read");
			strictEqual(callsReport(source).calls.length, 3, "both installs' calls fold");
			const usd = session.totals.usd.fact as FactSum;
			ok(Math.abs(usd.measured - 0.875) < 1e-9, "both installs' spend folds");
			await holdsTheirs("after reading");
		} finally {
			await rm(stateDir, { recursive: true, force: true });
		}
	});

	test("a session reads the account quota only from this host's process journals written in its window", async () => {
		const stateDir = await mkdtemp(join(tmpdir(), "telemetry-quota-window-"));
		const outside = await mkdtemp(join(tmpdir(), "telemetry-quota-outside-"));
		try {
			await settle(
				telemetrySessionDirectory(stateDir, SESSION),
				telemetryCall(SESSION, { at: "2026-10-30T10:00:00.000Z" }),
			);
			const quota = async (directory: string, processId: string, observedAt: string) => {
				const context = processContext(processId);
				const record = makeTelemetryRecord(
					"quota.read",
					{
						provider: "codex",
						displayName: "Codex",
						status: "ok",
						connectionId: "fixture",
						source: "stream-event",
						observedAt,
						windows: [{ key: "primary", usedPct: { kind: "measured", value: 42, source: "provider" } }],
						limitReached: false,
						access: "unknown",
						overage: "unknown",
					},
					context,
					{ t: observedAt, mono: 1 },
				);
				await settle(directory, [record], context);
			};
			await quota(telemetryProcessDirectory(stateDir, "prc_0a"), "prc_0a", "2026-10-30T10:05:00.000Z");
			const stale = telemetryProcessDirectory(stateDir, "prc_0b");
			await quota(stale, "prc_0b", "2026-10-30T10:06:00.000Z");
			// Last written before the session's first record, so its journal is not read.
			await utimes(telemetryJournalPath(stale), new Date("2020-01-01"), new Date("2020-01-01"));
			await quota(join(outside, "journal"), "prc_0c", "2026-10-30T10:07:00.000Z");
			const linkedJournal = telemetryProcessDirectory(stateDir, "prc_0c");
			await mkdir(linkedJournal, { recursive: true });
			await symlink(telemetryJournalPath(join(outside, "journal")), telemetryJournalPath(linkedJournal));
			await quota(join(outside, "scope"), "prc_0d", "2026-10-30T10:08:00.000Z");
			await symlink(join(outside, "scope"), telemetryProcessDirectory(stateDir, "prc_0d"));

			const read = [
				loadSessionTelemetrySource(stateDir, SESSION),
				await loadSessionTelemetrySourceAsync(stateDir, SESSION),
			];
			for (const source of read)
				deepStrictEqual(
					source?.accountQuota?.map((record) => (record.k === "quota.read" ? record.data.observedAt : record.k)),
					["2026-10-30T10:05:00.000Z"],
				);
		} finally {
			await rm(stateDir, { recursive: true, force: true });
			await rm(outside, { recursive: true, force: true });
		}
	});
});

describe("telemetry share linkability", () => {
	const writer = { pancodeVersion: "0.0.0-test", piVersion: "test" };

	test("two shares from one install carry no common settings fingerprint, process id or clock epoch", async () => {
		const root = await mkdtemp(join(tmpdir(), "telemetry-share-linkable-"));
		try {
			const stateDir = join(root, "operator");
			const processId = newProcessId();
			const directory = telemetryProcessDirectory(stateDir, processId);
			const context = processContext(processId);
			const local = "7".repeat(64);
			const journal = await openCallJournal({ directory, context, writer });
			journal.enqueue({
				kind: "config.changed",
				data: {
					source: "file",
					paths: { hotReload: [], nextTurn: [], restartRequired: [] },
					before: telemetryCommitment("config", { before: true }),
					after: telemetryCommitment("config", { after: true }),
					settingsFingerprint: settingsFingerprintCommitment(local),
				},
				ctx: context,
				wallMs: Date.now(),
				mono: performance.now(),
			} as Parameters<typeof journal.enqueue>[0]);
			await journal.flush();
			await journal.close();
			const path = join(directory, "journal.jsonl");
			const before = await readFile(path, "utf8");
			const { scopes, skipped } = resolveShareScopes(stateDir, {
				sessions: [],
				runs: [],
				processes: [processId],
				repo: null,
				since: null,
				until: null,
				live: "snapshot",
			});
			const source = telemetryShareSource(stateDir);
			const fingerprint = (profile: "structural" | "research") => {
				const plan = planShare({ scopes, skipped, profile, source, writer });
				const found: string[] = [];
				for (const scope of plan.scopes)
					for (const row of scanTelemetrySegment(scope.journal).rows) {
						if (row.kind === "header") {
							strictEqual(row.header.clockOrigin.pid, 1);
							strictEqual(row.header.clockOrigin.monoEpochWallMs, 0);
						} else if (row.kind === "record" && row.record.k === "config.changed")
							found.push((row.record.data as { settingsFingerprint: { hash: string } }).settingsFingerprint.hash);
					}
				strictEqual(found.length, 1);
				strictEqual(verifyShareArchive(packShare(plan)).failure, null);
				return found[0] ?? "";
			};
			const first = fingerprint("structural");
			const second = fingerprint("structural");
			match(first, /^[0-9a-f]{64}$/u);
			ok(first !== local && second !== local && first !== second);
			strictEqual(await readFile(path, "utf8"), before, "the local journal changed");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("telemetry token sources", () => {
	const SESSION_ID = "token-sources-session";

	it("a recorded faux session splits each turn's input by source, summing to the call totals with cached and fresh apart (WTF-P 0.8.3 C2)", async () => {
		const env = await isolatePancodeEnv("pancode-token-sources-");
		const faux = registerEngineFauxProvider({
			api: "token-sources-fixture",
			models: [{ id: "chat" }],
			tokensPerSecond: 0,
		});
		// The faux provider reports usage from the prompt it was sent, with a simulated prefix cache, whatever a reply declares.
		const reply = (text: string) => ({
			role: "assistant" as const,
			content: [{ type: "text" as const, text }],
			api: faux.api,
			provider: "fixture",
			model: "chat",
			stopReason: "stop" as const,
			timestamp: Date.now(),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		faux.setResponses([reply("first answer ".repeat(40)), reply("second answer")]);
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
				{ connection, runtime, available: true, capabilities, discoveredModels: ["chat"], discoveredModelsSource: "probe" },
			],
			getConnection: () => connection,
			getRuntime: () => runtime,
			getDetectedReasoning: () => false,
		} as unknown as ProvidersContract;
		const entries: SessionEntry[] = [];
		const session = {
			current: () => ({ id: SESSION_ID, cwd: env.dir, cwdHash: "token-sources-repo" }),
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
		const journals = createSessionJournals(pancodeStateDir(), () => {
			throw new Error("fixture journal unavailable");
		});
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.connection = connection.id;
		settings.chat.model = "chat";
		settings.chat.thinkingLevel = "off";
		settings.chat.prewarm = false;
		const loop = createChatLoop({
			getSettings: () => settings,
			providers,
			session,
			readSessionEntries: () => entries,
			middleware: {
				registerHook: () => {},
				runHook: (input: MiddlewareHookInput) => ({
					effects:
						input.hook === "turn_end"
							? [{ kind: "inject_reminder", message: "Extension reminder: cite the section.", audience: "model" }]
							: [],
					ruleIds: [],
				}),
			} as unknown as MiddlewareContract,
			knownConnections: () => new Set([connection.id]),
			createAgent: (options) => createEngineAgent(options),
			telemetry: { acquireTelemetrySession: journals.acquire } as unknown as TelemetryContract,
			prompts: {
				inputEpoch: () => 0,
				compileSessionPrompt: async () => ({
					systemPrompt: `fixture prompt ${"policy ".repeat(200)}`,
					systemPromptHash: "fixture",
					tokenEstimate: 350,
					sections: [{ id: "identity", tokenEstimate: 350, contentHash: "identity" }],
					fragmentManifest: [],
				}),
			} as unknown as PromptsContract,
		});
		try {
			await loop.submit("summarize the outline");
			await loop.submit("now draft the introduction");
			await journals.flush();
			const journal = await readCallJournal(telemetrySessionDirectory(pancodeStateDir(), SESSION_ID));
			const calls = journal.records.flatMap(({ record }) => (record.k === "call.settled" ? [record.data] : []));
			strictEqual(calls.length, 2, JSON.stringify(journal.records.map(({ record }) => record.k)));

			// The ledger as a session store holds it on disk: a header line, then the entries in append order.
			const directory = join(pancodeStateDir(), "sessions", "token-sources-repo", SESSION_ID);
			mkdirSync(directory, { recursive: true });
			const header = { type: "session", version: 6, id: SESSION_ID, timestamp: new Date().toISOString(), cwd: env.dir };
			writeFileSync(
				join(directory, "current.jsonl"),
				`${[header, ...entries].map((line) => JSON.stringify(line)).join("\n")}\n`,
			);

			const report = loadTokenSourcesReport(pancodeStateDir(), SESSION_ID);
			ok(report, "the session ledger loads");
			strictEqual(report.basis.split, "estimated");
			strictEqual(report.basis.usage, "journal");
			strictEqual(report.turns.length, 2, JSON.stringify(report.turns));
			const measured = (fact: { kind: string; value?: unknown } | undefined) =>
				fact?.kind === "measured" ? Number(fact.value) : Number.NaN;
			for (const [index, turn] of report.turns.entries()) {
				const call = calls[index] as CallSettled;
				const input = measured(call.usage?.input);
				const cacheRead = measured(call.usage?.cacheRead);
				const cacheWrite = measured(call.usage?.cacheWrite);
				strictEqual(turn.calls, 1);
				strictEqual(turn.input.total, input + cacheRead + cacheWrite, `turn ${turn.index} total is the call's input`);
				strictEqual(turn.input.cached, cacheRead, `turn ${turn.index} cached is the call's cache read`);
				strictEqual(turn.input.fresh, input + cacheWrite, `turn ${turn.index} fresh is input plus cache write`);
				const sum = (pick: (row: (typeof turn.rows)[number]) => number | null) =>
					turn.rows.reduce((total, row) => total + (pick(row) ?? Number.NaN), 0);
				strictEqual(
					sum((row) => row.total),
					turn.input.total,
					JSON.stringify(turn.rows),
				);
				strictEqual(
					sum((row) => row.cached),
					turn.input.cached,
				);
				strictEqual(
					sum((row) => row.fresh),
					turn.input.fresh,
				);
				for (const row of turn.rows) strictEqual((row.cached ?? 0) + (row.fresh ?? 0), row.total, row.source);
				ok(
					turn.rows.some((row) => row.source === "system-prompt"),
					JSON.stringify(turn.rows),
				);
				ok(
					turn.rows.some((row) => row.source === "history"),
					JSON.stringify(turn.rows),
				);
			}
			strictEqual(report.turns[0]?.output, measured(calls[0]?.usage?.output));
			// The second request carries the first exchange; the prefix the provider read from cache covers the system side
			// first, and the extension's turn_end reminder rides the second user message as its own source.
			const second = report.turns[1];
			const system = second?.rows.find((row) => row.source === "system-prompt");
			ok(system && system.fresh === 0 && (system.cached ?? 0) > 0, JSON.stringify(second?.rows));
			ok(
				second?.rows.some((row) => row.source === "reminders" && row.total > 0),
				JSON.stringify(second?.rows),
			);
			const callTotal = (call: CallSettled | undefined) =>
				measured(call?.usage?.input) + measured(call?.usage?.cacheRead) + measured(call?.usage?.cacheWrite);
			strictEqual(report.totals.input.total, callTotal(calls[0]) + callTotal(calls[1]));
			strictEqual(report.totals.input.cached, measured(calls[0]?.usage?.cacheRead) + measured(calls[1]?.usage?.cacheRead));

			const text = renderTokenSources(report, true);
			ok(text.includes("the split by source is estimated"), text);
			ok(text.includes("turn 2"), text);
			ok(text.includes("system prompt"), text);
		} finally {
			loop.dispose();
			faux.unregister();
			await journals.flush();
			env.restore();
		}
	});

	it("the default tokens table counts unmeasured calls and prints a span with no measured call as unknown (Astra r5-1)", () => {
		const input = { cached: 0, fresh: 0, total: 0 };
		const turn = (index: number, calls: number, unmeasuredCalls: number, total: number) => ({
			index,
			turnId: `t${index}`,
			at: `2026-01-01T00:00:0${index}Z`,
			calls,
			unmeasuredCalls,
			input: { cached: 0, fresh: total, total },
			output: calls > 0 ? 5 : 0,
			coldReasons: [],
			rows: [],
			roles: [],
		});
		const text = renderTokenSources(
			{
				version: 1,
				sessionId: "s",
				basis: { usage: "ledger", systemSide: "residual", split: "estimated", note: "n", freshIsCacheWriteCalls: 0 },
				turns: [turn(1, 0, 1, 0), turn(2, 2, 1, 40)],
				totals: { calls: 2, unmeasuredCalls: 2, input: { ...input, fresh: 40, total: 40 }, output: 5, rows: [], roles: [] },
			},
			false,
		);
		const cells = (label: string) =>
			text
				.split("\n")
				.find((line) => line.trimStart().startsWith(label))
				?.trim()
				.split(/\s{2,}/u);
		strictEqual(cells("1 ")?.slice(2).join("|"), "1 (1 unmeasured)|unknown|unknown|unknown|unknown", text);
		strictEqual(cells("2 ")?.slice(2).join("|"), "3 (1 unmeasured)|0|40|40|5", text);
		strictEqual(cells("all")?.slice(1).join("|"), "4 (2 unmeasured)|0|40|40|5", text);
	});

	it("names the copilot-sdk calls whose fresh input is their cache write (bt-12 #12)", async () => {
		const env = await isolatePancodeEnv("pancode-token-sources-sdk-");
		try {
			const sessionId = "token-sources-sdk";
			const directory = join(pancodeStateDir(), "sessions", "token-sources-repo", sessionId);
			mkdirSync(directory, { recursive: true });
			const at = new Date().toISOString();
			const assistant = (turnId: string, api: string, usage: Record<string, number>) => ({
				kind: "message",
				turnId,
				parentTurnId: null,
				timestamp: at,
				role: "assistant",
				payload: { role: "assistant", api, content: [{ type: "text", text: "ok" }], usage },
			});
			const lines = [
				{ type: "session", version: 6, id: sessionId, timestamp: at, cwd: env.dir },
				{ kind: "message", turnId: "u1", parentTurnId: null, timestamp: at, role: "user", payload: { text: "hi" } },
				assistant("a1", "copilot-sdk", { input: 3, cacheRead: 9000, cacheWrite: 1200, output: 40 }),
				assistant("a2", "anthropic-messages", { input: 50, cacheRead: 9000, cacheWrite: 0, output: 40 }),
			];
			writeFileSync(join(directory, "current.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
			const report = loadTokenSourcesReport(pancodeStateDir(), sessionId);
			ok(report, "the session ledger loads");
			strictEqual(report.totals.calls, 2, JSON.stringify(report.turns));
			strictEqual(report.basis.freshIsCacheWriteCalls, 1);
			strictEqual(report.totals.input.fresh, 3 + 1200 + 50, "fresh keeps its definition, uncached plus cache write");
			ok(
				renderTokenSources(report, false).includes(
					"note: 1 of 2 measured call(s) ran on copilot-sdk, which reports no uncached input; their fresh is cache write",
				),
				renderTokenSources(report, false),
			);
		} finally {
			env.restore();
		}
	});

	it("a call with no cache-read count keeps the session's cached and fresh over the calls that split, and is named (bt-42)", async () => {
		const env = await isolatePancodeEnv("pancode-token-sources-unsplit-");
		try {
			const sessionId = "token-sources-unsplit";
			const directory = join(pancodeStateDir(), "sessions", "token-sources-repo", sessionId);
			mkdirSync(directory, { recursive: true });
			const at = new Date().toISOString();
			const message = (turnId: string, role: string, payload: Record<string, unknown>) => ({
				kind: "message",
				turnId,
				parentTurnId: null,
				timestamp: at,
				role,
				payload,
			});
			const assistant = (turnId: string, usage: Record<string, number>) =>
				message(turnId, "assistant", { role: "assistant", content: [{ type: "text", text: "ok" }], usage });
			const lines = [
				{ type: "session", version: 6, id: sessionId, timestamp: at, cwd: env.dir },
				message("u1", "user", { text: "hi" }),
				assistant("a1", { input: 100, cacheRead: 900, cacheWrite: 0, output: 10 }),
				message("u2", "user", { text: "again" }),
				assistant("a2", { input: 500, output: 20 }),
			];
			writeFileSync(join(directory, "current.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
			const report = loadTokenSourcesReport(pancodeStateDir(), sessionId);
			ok(report, "the session ledger loads");
			const { cached, fresh, total, unsplitCalls } = report.totals.input;
			strictEqual(`${cached}/${fresh}/${total}/${unsplitCalls}`, "900/100/1500/1", JSON.stringify(report.totals));
			strictEqual(report.turns[0]?.input.unsplitCalls, undefined, "a span whose calls all split names none");
			strictEqual(report.turns[1]?.input.cached, null, "a span no call split stays unknown, never an invented zero");
			ok(renderTokenSources(report, false).includes("2 (1 without split)"), renderTokenSources(report, false));
		} finally {
			env.restore();
		}
	});

	it("charges compaction and memory calls to the turn they ran in, by role, inside its totals (bt-12 #10)", async () => {
		const env = await isolatePancodeEnv("pancode-token-sources-side-");
		try {
			const sessionId = "token-sources-side";
			const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
			const memory = telemetryCall(sessionId, { role: "memory", at: at(3), usage: { input: 900, output: 50 } });
			// The checkpoint's calls run before the prompt they make room for is written, so by time alone they would land
			// in turn 1; the turn they were journaled under, the prompt's reserved id, puts them in turn 2.
			const compaction = [
				telemetryCall(sessionId, {
					role: "compaction",
					at: at(4),
					turnId: "u2",
					usage: { input: 3, cacheWrite: 13874, output: 1351 },
				}),
				telemetryCall(sessionId, {
					role: "compaction",
					at: at(5),
					turnId: "u2",
					usage: { input: 3, cacheWrite: 1201, output: 424 },
				}),
			];
			const callIds = compaction.map((records) => (records[0]?.k === "call.started" ? records[0].data.callId : ""));
			// CTX-15: a /compact between turns is journaled under the turn before it, and a discarded compaction ahead of a prompt
			// under that prompt's turn; ledger order would charge the first to turn 3 and time the second to turn 2.
			const manual = telemetryCall(sessionId, {
				role: "compaction",
				at: at(10),
				turnId: "u2",
				usage: { input: 5, output: 100 },
			});
			const discarded = telemetryCall(sessionId, {
				role: "compaction",
				at: at(12),
				turnId: "u3",
				usage: { input: 7, output: 200 },
			});
			const manualId = manual[0]?.k === "call.started" ? manual[0].data.callId : "";
			const header = scanTelemetrySegment(goldenSessionJournal(sessionId)).rows.find((row) => row.kind === "header");
			ok(header?.kind === "header");
			const journalDirectory = telemetrySessionDirectory(pancodeStateDir(), sessionId);
			mkdirSync(journalDirectory, { recursive: true });
			writeFileSync(
				join(journalDirectory, "journal.jsonl"),
				Buffer.concat([header.header, ...memory, ...compaction.flat(), ...manual, ...discarded].map(encodeTelemetryLine)),
			);
			const assistant = (turnId: string, second: number) => ({
				kind: "message",
				turnId,
				parentTurnId: null,
				timestamp: at(second),
				role: "assistant",
				payload: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input: 400, output: 20 } },
			});
			const user = (turnId: string, second: number) => ({
				kind: "message",
				turnId,
				parentTurnId: null,
				timestamp: at(second),
				role: "user",
				payload: { text: "go" },
			});
			const lines = [
				{ type: "session", version: 6, id: sessionId, timestamp: at(0), cwd: env.dir },
				user("u1", 1),
				assistant("a1", 2),
				{
					kind: "compactionSummary",
					callIds,
					turnId: "c1",
					parentTurnId: "a1",
					timestamp: at(6),
					summary: "earlier work",
					tokensBefore: 30000,
					firstKeptTurnId: "a1",
				},
				user("u2", 7),
				assistant("a2", 8),
				{
					kind: "compactionSummary",
					callIds: [manualId],
					trigger: "force",
					turnId: "c2",
					parentTurnId: "a2",
					timestamp: at(11),
					summary: "more work",
					tokensBefore: 30000,
					firstKeptTurnId: "a2",
				},
				user("u3", 13),
				assistant("a3", 14),
			];
			const directory = join(pancodeStateDir(), "sessions", "token-sources-repo", sessionId);
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "current.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

			const report = loadTokenSourcesReport(pancodeStateDir(), sessionId);
			ok(report, "the session ledger loads");
			const [first, second, third] = report.turns;
			const roles = (turn: typeof first) => turn?.roles.map((role) => `${role.role}:${role.calls}:${role.output}`);
			strictEqual(roles(first)?.join(","), "main:1:20,memory:1:50", JSON.stringify(first));
			strictEqual(roles(second)?.join(","), "main:1:20,compaction:3:1875", JSON.stringify(second));
			strictEqual(roles(third)?.join(","), "main:1:20,compaction:1:200", JSON.stringify(third));
			strictEqual(second?.input.total, 400 + 3 + 13874 + 3 + 1201 + 5);
			strictEqual(third?.input.total, 400 + 7);
			strictEqual(second?.rows.find((row) => row.source === "role:compaction")?.label, "compaction calls");
			strictEqual(report.totals.calls, 8);
			strictEqual(report.totals.output, 20 + 50 + 20 + 1775 + 100 + 20 + 200);
			ok(
				renderTokenSources(report, false).includes("4 (1 without split, compaction 3)"),
				renderTokenSources(report, false),
			);
			ok(renderTokenSources(report, true).includes("output 1895 (compaction 1875)"), renderTokenSources(report, true));
		} finally {
			env.restore();
		}
	});

	it("charges a dispatched worker's calls from its linked run journal to the turn they ran in, and heads the table with cache read and prompt (CLI-7)", async () => {
		const env = await isolatePancodeEnv("pancode-token-sources-worker-");
		try {
			const sessionId = "token-sources-worker";
			const runId = "token-sources-run";
			const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
			const [first] = telemetryCall(sessionId, { at: at(3) });
			ok(first);
			const worker = telemetryCall(sessionId, {
				role: "worker",
				at: at(3),
				usage: { input: 700, cacheRead: 300, output: 60 },
			}).map(
				(record) => ({ ...record, ctx: { ...record.ctx, runId, agent: { role: "worker", id: runId } } }) as TelemetryRecord,
			);
			const linked = makeTelemetryRecord("run.linked", { runId }, first.ctx, { t: at(3), mono: 0 });
			const header = scanTelemetrySegment(goldenSessionJournal(sessionId)).rows.find((row) => row.kind === "header");
			ok(header?.kind === "header");
			for (const [directory, records] of [
				[telemetrySessionDirectory(pancodeStateDir(), sessionId), [linked]],
				[telemetryRunDirectory(pancodeStateDir(), runId), worker],
			] as const) {
				mkdirSync(directory, { recursive: true });
				writeFileSync(
					join(directory, "journal.jsonl"),
					Buffer.concat([header.header, ...records].map(encodeTelemetryLine)),
				);
			}
			const message = (turnId: string, second: number, role: string, payload: Record<string, unknown>) => ({
				kind: "message",
				turnId,
				parentTurnId: null,
				timestamp: at(second),
				role,
				payload,
			});
			const assistant = (turnId: string, second: number) =>
				message(turnId, second, "assistant", {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					usage: { input: 100, cacheRead: 900, output: 20 },
				});
			const lines = [
				{ type: "session", version: 6, id: sessionId, timestamp: at(0), cwd: env.dir },
				message("u1", 1, "user", { text: "dispatch it" }),
				assistant("a1", 2),
				message("u2", 5, "user", { text: "again" }),
				assistant("a2", 6),
			];
			const directory = join(pancodeStateDir(), "sessions", "token-sources-repo", sessionId);
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "current.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

			const report = loadTokenSourcesReport(pancodeStateDir(), sessionId);
			ok(report, "the session ledger loads");
			const roles = report.turns.map((turn) => turn.roles.map((role) => `${role.role}:${role.calls}:${role.output}`));
			strictEqual(roles.join(" / "), "main:1:20,worker:1:60 / main:1:20", JSON.stringify(report.turns));
			const row = report.turns[0]?.rows.find((item) => item.source === "role:worker");
			strictEqual(`${row?.label}:${row?.cached}:${row?.fresh}:${row?.total}`, "worker calls:300:700:1000");
			strictEqual(report.totals.calls, 3);
			strictEqual(report.totals.input.total, 1000 + 1000 + 1000);
			const text = renderTokenSources(report, false);
			ok(text.includes("2 (worker 1)"), text);
			ok(
				text.split("\n").some((line) => /^turn\s+at\s+calls\s+cache read\s+fresh\s+prompt\s+output$/u.test(line.trim())),
				text,
			);
			ok(/source\s+cache read\s+fresh\s+total/u.test(renderTokenSources(report, true)), renderTokenSources(report, true));
		} finally {
			env.restore();
		}
	});

	it("telemetry surfaces folds run journals: a headless run --agent worker's firing and a dispatched worker's, each once, past a stray file and an unreadable run (ACP-H7)", async () => {
		const env = await isolatePancodeEnv("pancode-surfaces-runs-");
		try {
			const sessionId = "surfaces-session";
			const [first] = telemetryCall(sessionId);
			ok(first);
			const header = scanTelemetrySegment(goldenSessionJournal(sessionId)).rows.find((row) => row.kind === "header");
			ok(header?.kind === "header");
			const write = (directory: string, records: readonly TelemetryRecord[]) => {
				mkdirSync(directory, { recursive: true });
				writeFileSync(
					join(directory, "journal.jsonl"),
					Buffer.concat([header.header, ...records].map(encodeTelemetryLine)),
				);
			};
			const fired = (parent: string | null, runId: string, firingId: string) =>
				makeTelemetryRecord(
					"middleware.fired",
					{ firingId, hook: "before_tool", phase: "sync", ruleId: "nudge.read-streak", effects: ["inject_reminder"] },
					{ ...first.ctx, sessionId: parent, runId, agent: { role: "worker", id: runId } },
					{ t: first.t, mono: 0 },
				);
			// The dispatched run's records live in its own journal; its session holds only the link.
			write(telemetrySessionDirectory(pancodeStateDir(), sessionId), [
				first,
				makeTelemetryRecord("run.linked", { runId: "run-dispatched" }, first.ctx, { t: first.t, mono: 0 }),
				makeTelemetryRecord("run.linked", { runId: "run-broken" }, first.ctx, { t: first.t, mono: 0 }),
			]);
			write(telemetryRunDirectory(pancodeStateDir(), "run-dispatched"), [
				fired(sessionId, "run-dispatched", "fir_0000000a_1"),
			]);
			write(telemetryRunDirectory(pancodeStateDir(), "run-headless"), [fired(null, "run-headless", "fir_0000000b_1")]);
			// One bad entry never sinks the fold: a stray file under runs/ is no run, and a run whose journal cannot be read
			// is skipped and counted.
			writeFileSync(join(telemetryRunDirectory(pancodeStateDir(), "run-dispatched"), "..", "stray.txt"), "not a run");
			mkdirSync(join(telemetryRunDirectory(pancodeStateDir(), "run-broken"), "journal.jsonl"), { recursive: true });
			const surfaces = async (sessionId: string | null) => {
				const report = await loadSurfacesReport(pancodeStateDir(), sessionId);
				const ledger = report.fold.ledger.map((row) => `${row.surface}:${row.fired}:${row.unledgered}`).join(",");
				return `${report.scope.replace(pancodeStateDir(), "<state>")} | ${ledger} | unreadable ${report.unreadableRuns}`;
			};
			strictEqual(await surfaces(null), "every session and run journal in <state> | nudge.read-streak:2:2 | unreadable 1");
			strictEqual(
				await surfaces(sessionId),
				"session surfaces-session and the runs it links | nudge.read-streak:1:1 | unreadable 1",
			);
		} finally {
			env.restore();
		}
	});

	it("names every side producer by purpose: one row per purpose under its role, unknown never-sent and unsettled usage, an unpurposed residual, and the judge's own call beside its parent (memory MD1)", async () => {
		const env = await isolatePancodeEnv("pancode-token-sources-purpose-");
		const started: CallStarted[] = [];
		const unsubscribe = telemetryHub().subscribe("call.started", (payload) => {
			started.push(payload);
		});
		try {
			const sessionId = "token-sources-purpose";
			const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
			const call = (
				role: AgentRole,
				purpose: SurfaceId | undefined,
				usage: { input: number | null; output: number | null },
				disposition?: CallSettled["disposition"],
			) =>
				telemetryCall(sessionId, { role, at: at(3), usage, ...(disposition ? { disposition } : {}) }).map((record) =>
					purpose !== undefined && (record.k === "call.started" || record.k === "call.settled")
						? ({ ...record, data: { ...record.data, purpose } } as TelemetryRecord)
						: record,
				);
			// One known invocation per producer this slice names, as each journals it.
			const producers: Array<[AgentRole, SurfaceId]> = [
				["memory", "memory.observe"],
				["memory", "memory.reflect"],
				["memory", "memory.bank"],
				["memory", "memory.correct"],
				["memory", "memory.lesson"],
				["memory", "memory.retain"],
				["memory", "memory.history"],
				["memory", "memory.classify"],
				["compaction", "compaction.history"],
				["compaction", "compaction.split"],
				["compaction", "compaction.live"],
				["compaction", "compaction.native"],
				["safety-judge", "judge"],
				["system-one", "judge.screen"],
			];
			const records = [
				...producers.flatMap(([role, purpose], index) => call(role, purpose, { input: 100 + index, output: 10 })),
				...call("memory", "memory.bank", { input: null, output: null }, "never_sent"),
				...call("memory", "memory.correct", { input: null, output: null }, "sent_unsettled"),
				...call("helper", undefined, { input: 7, output: 1 }),
			];

			const fold = foldSideSurfaces(records);
			const surface = (id: SurfaceId) => fold.surfaces.find((row) => row.surface === id);
			for (const [role, purpose] of producers) {
				strictEqual(`${surface(purpose)?.role}:${surface(purpose)?.status}`, `${role}:exercised`, purpose);
				strictEqual(surface(purpose)?.totals.usage.input.measured, 100 + producers.findIndex(([, id]) => id === purpose));
			}
			strictEqual(surface("triage")?.status, "unexercised", "a surface that made no call is never a pass");
			const bank = surface("memory.bank")?.totals;
			strictEqual(`${bank?.logicalCalls}/${bank?.neverSent}/${surface("memory.bank")?.exercised}`, "2/1/1");
			// A never-sent sibling is unknown with its reason, never zero or not applicable.
			strictEqual(surface("memory.bank")?.unknownUsage["never-sent"], 1, JSON.stringify(surface("memory.bank")));
			strictEqual(`${bank?.usage.output.unknownCount}/${bank?.usage.output.absentCount}`, "1/0");
			const correct = surface("memory.correct")?.totals;
			strictEqual(correct?.sentUnsettled, 1);
			strictEqual(surface("memory.correct")?.unknownUsage["sent-unsettled"], 1);
			ok((correct?.usage.output.unknownCount ?? 0) > 0, "a sent-unsettled sibling stays unknown, never zero");
			// The fixture's one unpurposed call stands for the triage side round, which MD2 owns; nothing else is residual.
			strictEqual(
				fold.residual.map(({ role, totals }) => `${role}:${totals.logicalCalls}`).join(","),
				"helper:1",
				"only the call that named no purpose is residual",
			);
			// Native compaction exists only on the Codex route: elsewhere it is unsupported, not merely unexercised.
			const status = (runtimeId: string | undefined, id: SurfaceId) =>
				foldSideSurfaces([], runtimeId === undefined ? undefined : { runtimeId }).surfaces.find((row) => row.surface === id)
					?.status;
			strictEqual(status("anthropic", "compaction.native"), "unsupported");
			strictEqual(status("openai-codex", "compaction.native"), "unexercised");
			strictEqual(status("anthropic", "compaction.history"), "unexercised");
			strictEqual(status(undefined, "compaction.native"), "unexercised", "no route named, no capability claimed");

			const header = scanTelemetrySegment(goldenSessionJournal(sessionId)).rows.find((row) => row.kind === "header");
			ok(header?.kind === "header");
			const journalDirectory = telemetrySessionDirectory(pancodeStateDir(), sessionId);
			mkdirSync(journalDirectory, { recursive: true });
			writeFileSync(
				join(journalDirectory, "journal.jsonl"),
				Buffer.concat([header.header, ...records].map(encodeTelemetryLine)),
			);
			const message = (turnId: string, second: number, role: string, payload: Record<string, unknown>) => ({
				kind: "message",
				turnId,
				parentTurnId: null,
				timestamp: at(second),
				role,
				payload,
			});
			const lines = [
				{ type: "session", version: 6, id: sessionId, timestamp: at(0), cwd: env.dir },
				message("u1", 1, "user", { text: "go" }),
				message("a1", 2, "assistant", {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					usage: { input: 400, output: 20 },
				}),
			];
			const directory = join(pancodeStateDir(), "sessions", "token-sources-repo", sessionId);
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "current.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
			const report = loadTokenSourcesReport(pancodeStateDir(), sessionId);
			ok(report, "the session ledger loads");
			const [turn] = report.turns;
			const row = turn?.rows.find((item) => item.source === "role:memory/memory.bank");
			strictEqual(`${row?.label}:${row?.total}`, "memory calls (memory.bank):102", JSON.stringify(turn?.rows));
			ok(turn?.rows.some((item) => item.source === "role:safety-judge/judge"));
			ok(
				turn?.rows.some((item) => item.source === "role:helper"),
				"an unpurposed call keeps its role's row",
			);
			ok(!turn?.rows.some((item) => item.source === "role:memory"), "every memory call named its purpose");
			// The split is by purpose inside a role; the role's own tally is unchanged.
			const memory = turn?.roles.find((role) => role.role === "memory");
			strictEqual(`${memory?.calls}/${memory?.unmeasuredCalls}`, "8/1");
			const memoryRows = turn?.rows.filter((item) => item.source.startsWith("role:memory/")) ?? [];
			strictEqual(
				memoryRows.reduce((sum, item) => sum + item.total, 0),
				memory?.input.total,
			);
			ok(renderTokenSources(report, true).includes("memory calls (memory.observe)"), renderTokenSources(report, true));

			// The judge's own call joins its tokens; the parent it judged for stands beside it, and the screen names its own.
			const admit = (role: "safety-judge" | "system-one") =>
				createSideRequestAdmission({
					providers: { getConnection: () => ({ id: "judge-target", runtime: "fixture" }) as never },
					scheduling: { admitPaidRequest: async () => {} } as unknown as SchedulingContract,
					getCeilingUsd: () => 0,
					currentSession: () => sessionId,
					repoIdentity: () => "token-sources-repo",
					telemetry: {
						acquireTelemetrySession: async () => ({
							journaled: true,
							context: { sessionId, agent: { role, id: sessionId } },
							release: async () => {},
						}),
					} as unknown as TelemetryContract,
					role,
				});
			const signal = new AbortController().signal;
			const parent = { callId: newCallId(), attemptId: newAttemptId() };
			// The screen's System One ask names its surface through the host's wrapper.
			(
				await withSidePurpose("judge.screen", () =>
					admit("system-one")({ connectionId: "judge-target", model: "m", signal }),
				)
			)(null);
			// The real judge host: its review captures the judge call the completion opens, and its decision row names it.
			const judged: Array<ReturnType<typeof safetyJudgedPayload>> = [];
			const ledger: SessionEntry[] = [
				{
					kind: "message",
					turnId: "u1",
					parentTurnId: null,
					timestamp: at(1),
					role: "user",
					payload: { text: "Push main to origin." },
				} as SessionEntry,
			];
			const seat = createSafetyJudgeHost({
				settings: () =>
					({
						...DEFAULT_SETTINGS,
						chat: { ...DEFAULT_SETTINGS.chat, connection: "judge-target", model: "m" },
					}) as PancodeSettings,
				complete: async (request) => {
					(await admit("safety-judge")({ connectionId: request.connectionId, model: request.model ?? "m", signal }))(null);
					return { text: JSON.stringify({ verdict: "allow", rule: "operator-named", reason: "Asked for." }) };
				},
				session: () =>
					({
						current: () => ({ id: sessionId }),
						readEntries: () => ledger,
						leafId: () => "u1",
						appendEntry: (input: unknown) => input,
					}) as unknown as SessionContract,
				safety: {
					decisions: { recordSafetyJudge: (input: SafetyJudgementInput) => judged.push(safetyJudgedPayload(input)) },
				} as never,
			});
			await withTelemetryContext({ sessionId, agent: { role: "main", id: sessionId }, ...parent }, () =>
				seat.review({
					tool: ToolNames.Bash,
					args: { command: "git push origin main" },
					decision: {
						kind: "ask",
						classification: { actionClass: "execute", reasons: [] },
						confirmationRuleId: "bash-unrecognized",
						rejection: { short: "asks", detail: "asks", hints: [] },
					},
					approvalAuthority: "operator",
					turnId: "u1",
				}),
			);
			const judgeCall = started.find((item) => item.purpose === "judge");
			ok(judgeCall, JSON.stringify(started));
			ok(
				started.some((item) => item.purpose === "judge.screen"),
				JSON.stringify(started),
			);
			strictEqual(judged.length, 1, JSON.stringify(judged));
			strictEqual(judged[0]?.verdict, "allow");
			strictEqual(judged[0]?.judgeCallId, judgeCall.callId);
			strictEqual(judged[0]?.parentCallId, parent.callId);

			// A real producer names its own purpose: the history summary of a compaction opens its call scope as such.
			const faux = registerEngineFauxProvider({
				api: "token-sources-compaction",
				models: [{ id: "summary" }],
				tokensPerSecond: 0,
			});
			try {
				faux.setResponses([
					(_context, _options, _state, resolved) => ({
						role: "assistant",
						content: [{ type: "text", text: syntheticCompactionSummary("Push main to origin") }],
						api: resolved.api,
						provider: resolved.provider,
						model: resolved.id,
						stopReason: "stop",
						timestamp: Date.now(),
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					}),
				]);
				const summaryModel = faux.getModel("summary");
				ok(summaryModel);
				const entry = (turnId: string, role: "user" | "assistant", payload: unknown, parentTurnId: string | null) =>
					({ kind: "message", turnId, parentTurnId, timestamp: at(1), role, payload }) as SessionEntry;
				const before = started.length;
				const result = await compact({
					entries: [
						entry("u1", "user", { text: "Push main to origin and report the result." }, null),
						entry("a1", "assistant", { content: [{ type: "text", text: "Pushed main. ".repeat(40) }] }, "u1"),
						entry("u2", "user", { text: "Now tag it." }, "a1"),
					],
					model: { ...summaryModel, contextWindow: 32768, maxTokens: 4096 },
					keepRecentTokens: 10,
					cwd: env.dir,
					telemetry: {
						origin: { id: sessionId, cwdHash: "token-sources-repo" },
						acquire: async () => ({
							journaled: true,
							context: { sessionId, agent: { role: "compaction", id: sessionId } },
							release: async () => {},
						}),
						role: "compaction",
						connectionId: "fixture",
						runtimeId: "fixture",
						pricedBy: "catalog",
					} as unknown as CallJournalOptions,
				});
				ok(result.summary.length > 0);
				strictEqual(
					started
						.slice(before)
						.map((item) => item.purpose)
						.join(","),
					"compaction.history",
				);
			} finally {
				faux.unregister();
			}
		} finally {
			unsubscribe();
			env.restore();
		}
	});
});

describe("telemetry kernel", () => {
	const context = mainContext("existing-session-id");
	const header: SegmentHeader = {
		v: 1,
		k: "segment.open",
		schemaSet: "pancode-telemetry/1",
		mode: "standard",
		capture: { content: false, deltas: false, providerHeaders: false, busTrace: false },
		clockOrigin: { host: "test-host", pid: 1, birthToken: "birth", monoEpochWallMs: 1000 },
		writer: { pancodeVersion: "test", piVersion: "test" },
	};
	const clock = { t: "2026-10-30T12:00:00.000Z", mono: 10 };
	const record = makeTelemetryRecord("session.opened", {}, context, clock);
	const MODEL = { api: "openai-responses", provider: "openai", id: "model" } as EngineModel;

	test("telemetry keeps existing ids, mints namespaced UUIDv7 ids, and isolates concurrent call context", async () => {
		const ids = [newCallId(), newAttemptId(), newRecordId()];
		for (const [index, prefix] of ["cal", "att", "rec"].entries())
			match(ids[index] ?? "", new RegExp(`^${prefix}_${UUID_V7_PATTERN}$`));
		strictEqual(new Set(Array.from({ length: 100 }, newCallId)).size, 100);
		await Promise.all(
			["first", "second"].map((turnId) =>
				withTelemetryContext({ ...context, turnId }, async () => {
					await Promise.resolve();
					strictEqual(telemetryContext()?.sessionId, context.sessionId);
					strictEqual(telemetryContext()?.turnId, turnId);
					withTelemetryContext({ ...context, agent: { role: "memory", id: context.sessionId } }, () =>
						strictEqual(telemetryContext()?.agent.role, "memory"),
					);
					strictEqual(telemetryContext()?.agent.role, "main");
				}),
			),
		);
		strictEqual(telemetryContext(), undefined);
		strictEqual(
			Value.Check(TelemetryContextSchema, { sessionId: null, runId: "run", agent: { role: "worker", id: "run" } }),
			true,
		);
		strictEqual(Value.Check(TelemetryContextSchema, { sessionId: null, agent: { role: "worker", id: "run" } }), false);
		strictEqual(
			Value.Check(TelemetryContextSchema, { sessionId: null, runId: "", agent: { role: "worker", id: "run" } }),
			false,
		);
	});

	test("tool contexts retain provider attribution only within the same owner and turn", () => {
		const call = { ...context, turnId: "turn", callId: newCallId(), attemptId: newAttemptId() };
		const message = { ...call, role: "assistant", content: [{ type: "toolCall", id: "tool" }] };
		deepStrictEqual(observedToolCallOrigin([message], "tool"), { callId: call.callId, attemptId: call.attemptId });
		strictEqual(observedToolCallOrigin([message], "different-tool"), undefined);
		strictEqual(observedToolCallOrigin([message, { ...message, callId: "peer-id" }], "tool"), undefined);
		withTelemetryContext(call, () => {
			withToolTelemetryContext({ sessionId: context.sessionId, turnId: "turn", toolCallId: "tool" }, () => {
				strictEqual(telemetryContext()?.callId, call.callId);
				strictEqual(telemetryContext()?.toolCallId, "tool");
			});
			const next = { callId: newCallId(), attemptId: newAttemptId() };
			withToolTelemetryContext({ sessionId: "next-session", ...next }, () => {
				strictEqual(telemetryContext()?.callId, next.callId);
				strictEqual(telemetryContext()?.attemptId, next.attemptId);
			});
			withToolTelemetryContext({ callId: next.callId }, () => strictEqual(telemetryContext()?.attemptId, undefined));
			for (const identity of [{ sessionId: "other" }, { turnId: "next" }, { runId: "standalone" }]) {
				withToolTelemetryContext(identity, () => {
					strictEqual(telemetryContext()?.callId, undefined);
					strictEqual(telemetryContext()?.attemptId, undefined);
				});
			}
		});
	});

	test("an abandoned attempt settles once, as never sent before its send stage and unsettled after it (#434, R9)", () => {
		const records: PendingTelemetry[] = [];
		const release = registerTelemetrySink("abandon-session", { enqueue: (record) => Boolean(records.push(record)) });
		try {
			const started = {
				connection: {
					connectionId: "target",
					runtimeId: "runtime",
					api: "api",
					requestedModel: "model",
					reportedModel: { kind: "unknown", reason: "not-observed" } as const,
				},
				roundKind: "normal" as const,
				toolChoice: "auto" as const,
			};
			const ctx = mainContext("abandon-session");
			const unsent = beginCall(started, ctx);
			strictEqual(unsent.abandon("internal")?.disposition, "never_sent");
			strictEqual(unsent.abandon("internal"), undefined, "a settled attempt is never settled twice");
			const sent = beginCall(started, ctx);
			sent.stage("send", "start");
			const facts = sent.abandon("operator_cancel");
			strictEqual(facts?.disposition, "sent_unsettled");
			deepStrictEqual(facts?.stop, { reason: "aborted", failure: "operator_cancel" });
			strictEqual(
				sent.withContext(() => telemetryCallInContext()),
				undefined,
			);
			const settled = records.flatMap((record) => (record.kind === "call.settled" ? [record.data] : []));
			strictEqual(settled.length, 2);
			ok(settled.every((data) => validPayload("call.settled", data)));
			// Only a 2xx response opens the stream; the attempt keeps the last one in memory and journals no header.
			const observed = beginCall(started, ctx);
			observed.observeResponse?.({ status: 429, headers: { "retry-after": "1" } });
			strictEqual(observed.lastResponse?.(), undefined);
			observed.observeResponse?.({ status: 200, headers: { "x-codex-primary-used-percent": "40" } });
			deepStrictEqual(observed.lastResponse?.(), { status: 200, headers: { "x-codex-primary-used-percent": "40" } });
			const answered = observed.abandon("internal");
			ok(answered?.stages.firstByte !== undefined && !JSON.stringify(answered).includes("x-codex"));
		} finally {
			release();
		}
	});

	test("a call journals the thinking level it asked for and the effort its payload sent (FX-49)", async () => {
		const records: PendingTelemetry[] = [];
		const release = registerTelemetrySink("effort-session", { enqueue: (record) => Boolean(records.push(record)) });
		try {
			const ctx = mainContext("effort-session");
			const connection = {
				connectionId: "target",
				runtimeId: "runtime",
				api: "openai-responses",
				requestedModel: "model",
				reportedModel: { kind: "unknown", reason: "not-observed" } as const,
			};
			const call = beginCall({ connection, roundKind: "normal", toolChoice: "auto", thinkingLevel: "off" }, ctx);
			const sent = async (payloads: unknown[]): Promise<Record<string, unknown>> => {
				const message = { role: "assistant", content: [], stopReason: "stop", usage: { input: 5, output: 1 } };
				const stream = observePayloadBytes(MODEL, {} as StreamOptions, (options) => {
					const source = createAssistantMessageEventStream();
					void (async () => {
						for (const payload of payloads) await options?.onPayload?.(payload, MODEL);
						source.push({ type: "done", reason: "stop", message } as never);
						source.end();
					})();
					return source;
				});
				for await (const _event of stream);
				return message as unknown as Record<string, unknown>;
			};
			// The level is asked for off, and the payload still carries an effort: the journal shows both.
			const low = await sent([{ model: "model", reasoning: { effort: "low", summary: "auto" } }]);
			const facts = call.settle(callSettlementFromMessage(low, "none"));
			strictEqual(facts?.wireEffort, "low");
			strictEqual(facts?.thinkingLevel, "off");
			const omitted = await sent([{ model: "model", max_tokens: 10 }]);
			strictEqual(callSettlementFromMessage(omitted, "none").wireEffort, "omitted");
			// Each payload is a whole request: a retry that names no effort sent none.
			const retried = await sent([{ reasoning_effort: "high" }, { max_tokens: 10 }]);
			strictEqual(callSettlementFromMessage(retried, "none").wireEffort, "omitted");
			// A message that cannot take the fact (frozen, sealed, null) is skipped; the stamp never throws into the reply.
			for (const message of [Object.freeze({}), Object.seal({}), null]) {
				observeWireEffort(message, "high");
				stampWireEffort(message, "high");
				claimWireEffort(message);
			}
			// Managed-effort bodies pin the top-level effort for the cache; the trailing entry is the one in force.
			const anthropic = {
				output_config: { effort: "low" },
				messages: [
					{ role: "system", content: [], output_config: { effort: "medium" } },
					{ role: "user", content: "hi" },
					{ role: "system", content: [], output_config: { effort: "max" } },
				],
			};
			strictEqual(wireEffortOf(anthropic), "max");
			const responses = {
				reasoning: { effort: "medium" },
				input: [
					{ type: "configuration_update", reasoning: { effort: "low" } },
					{ role: "user", content: "hi" },
					{ type: "configuration_update", reasoning: { effort: "xhigh" } },
				],
			};
			strictEqual(wireEffortOf(responses), "xhigh");
			strictEqual(wireEffortOf({ reasoning: { effort: "medium" }, input: [{ role: "user" }] }), "medium");
			const hostile = Object.defineProperty({}, "reasoning", {
				get() {
					throw new Error("getter");
				},
			});
			strictEqual(wireEffortOf(hostile), undefined);
			strictEqual(callSettlementFromMessage({ stopReason: "stop" }, "none").wireEffort, undefined, "no payload, no fact");
			const started = records.find((record) => record.kind === "call.started");
			const settled = records.find((record) => record.kind === "call.settled");
			strictEqual((started?.data as { thinkingLevel?: string }).thinkingLevel, "off");
			ok(validPayload("call.started", started?.data) && validPayload("call.settled", settled?.data));
		} finally {
			release();
		}
	});

	test("an aborted message cannot claim a send its attempt's stages never reached (#434)", () => {
		const records: PendingTelemetry[] = [];
		const release = registerTelemetrySink("unsent-session", { enqueue: (record) => Boolean(records.push(record)) });
		try {
			const started = {
				connection: {
					connectionId: "target",
					runtimeId: "runtime",
					api: "api",
					requestedModel: "model",
					reportedModel: { kind: "unknown", reason: "not-observed" } as const,
				},
				roundKind: "normal" as const,
				toolChoice: "auto" as const,
			};
			const ctx = { sessionId: "unsent-session", agent: { role: "memory" as const, id: "unsent-session" } };
			const aborted = callSettlementFromMessage(
				{ stopReason: "aborted", usage: { input: 0, output: 0 } },
				"connection-rates",
			);
			strictEqual(aborted.disposition, "sent_unsettled");
			const atAuth = beginCall(started, ctx);
			atAuth.stage("auth", "start");
			strictEqual(atAuth.settle(aborted)?.disposition, "never_sent");
			const inScope = beginCall(started, ctx);
			inScope.withContext(() => undefined);
			strictEqual(inScope.settle(aborted)?.disposition, "never_sent");
			const sent = beginCall(started, ctx);
			sent.stage("send", "start");
			strictEqual(sent.settle(aborted)?.disposition, "sent_unsettled");
			// A path that marks no stage at all cannot tell, so the message's word stands.
			strictEqual(beginCall(started, ctx).settle(aborted)?.disposition, "sent_unsettled");
			const counted = callSettlementFromMessage(
				{ stopReason: "aborted", usage: { input: 40, output: 0 } },
				"connection-rates",
			);
			const reported = beginCall(started, ctx);
			reported.stage("auth", "start");
			strictEqual(reported.settle(counted)?.disposition, "sent_unsettled", "a provider's count is evidence of a send");
			ok(records.every((record) => validPayload(record.kind, record.data)));
		} finally {
			release();
		}
	});

	test("run owners stay separate from session owners, including standalone runs", () => {
		const session: PendingTelemetry[] = [];
		const run: PendingTelemetry[] = [];
		const releaseSession = registerTelemetrySink("same-id", { enqueue: (record) => Boolean(session.push(record)) });
		const releaseRun = registerRunTelemetrySink("same-id", { enqueue: (record) => Boolean(run.push(record)) });
		try {
			strictEqual(
				telemetryHub().emit("session.opened", {}, { sessionId: "same-id", agent: { role: "main", id: "same-id" } }),
				true,
			);
			strictEqual(
				telemetryHub().emit(
					"process.started",
					{},
					{ sessionId: null, runId: "same-id", agent: { role: "worker", id: "same-id" } },
				),
				true,
			);
			strictEqual(
				telemetryHub().emit(
					"process.started",
					{},
					{ sessionId: "same-id", runId: "same-id", agent: { role: "worker", id: "same-id" } },
				),
				true,
			);
			strictEqual(session.length, 1);
			deepStrictEqual(
				run.map((record) => record.ctx.sessionId),
				[null, "same-id"],
			);
			releaseRun();
			strictEqual(
				telemetryHub().emit(
					"process.started",
					{},
					{ sessionId: "same-id", runId: "same-id", agent: { role: "worker", id: "same-id" } },
				),
				false,
			);
			strictEqual(session.length, 1, "a missing run writer never falls back to the parent session");
		} finally {
			releaseRun();
			releaseSession();
		}
	});

	test("call schemas distinguish measured zero, unknown, absent, and never sent", () => {
		const unknown = { kind: "unknown", reason: "provider-omitted" } as const;
		const measured = { kind: "measured", value: 0, source: "provider" } as const;
		const call: CallSettled = {
			callId: newCallId(),
			attemptId: newAttemptId(),
			attempt: 0,
			connection: { connectionId: "test", runtimeId: "test", api: "test", requestedModel: "test", reportedModel: unknown },
			roundKind: "normal",
			toolChoice: "auto",
			disposition: "settled",
			stop: { reason: "stop" },
			usage: {
				input: measured,
				output: measured,
				cacheRead: unknown,
				cacheWrite: unknown,
				cacheWrite1h: unknown,
				reasoning: unknown,
			},
			pricing: { usd: unknown, pricedBy: "none" },
			stages: { settle: 10 },
			transport: { kind: "unknown", continuation: unknown, requestBytes: unknown, sessionPinnedToSse: unknown },
			cache: {
				firstDivergentSection: unknown,
				expectedColdReasons: [],
				rePrefilledTokens: unknown,
				uncachedPrefillTokens: unknown,
				verdict: "unknown",
			},
		};
		strictEqual(validPayload("call.settled", call), true);
		strictEqual(
			validPayload("call.settled", {
				...call,
				roundKind: "unknown",
				toolChoice: "unknown",
				stop: { reason: "unknown" },
				stages: { settle: null },
			}),
			true,
		);
		strictEqual(validPayload("call.settled", { ...call, stages: { settle: null, firstToken: 0 } }), false);
		strictEqual(
			validPayload("call.settled", { ...call, usage: { ...call.usage, input: { kind: "estimated", value: 4 } } }),
			false,
		);
		strictEqual(validPayload("call.settled", { ...call, disposition: "never_sent" }), false);
		const neverSent = {
			...call,
			disposition: "never_sent",
			usage: null,
			pricing: { usd: { kind: "absent", reason: "not-applicable" }, pricedBy: "none" },
		};
		strictEqual(validPayload("call.settled", neverSent), true);
		strictEqual(validPayload("call.settled", { ...neverSent, pricing: { usd: measured, pricedBy: "provider" } }), false);
		strictEqual(validPayload("call.settled", { ...call, stages: { send: { start: 6, end: 5 }, settle: 10 } }), false);
		strictEqual(
			validPayload("call.settled", { ...call, usage: { ...call.usage, input: { ...measured, value: Number.NaN } } }),
			false,
		);
	});

	test("segment readers preserve future records and distinguish a torn tail from interior corruption", () => {
		strictEqual(crc32(Buffer.from("123456789")), "cbf43926");
		const future = encodeTelemetryLine({ ...record, k: "future.kind" } as unknown as TelemetryRecord);
		const lines = Buffer.concat([encodeTelemetryLine(header), future, encodeTelemetryLine(record)]);
		const scan = scanTelemetrySegment(lines);
		deepStrictEqual(
			scan.rows.map((row) => row.kind),
			["header", "skipped", "record"],
		);
		strictEqual(scan.validBytes, lines.length);
		strictEqual(scan.tornTailBytes, 0);
		const partial = Buffer.from('{"v":1,"k":"call.settled"');
		const torn = scanTelemetrySegment(Buffer.concat([lines, partial]));
		strictEqual(torn.validBytes, lines.length);
		strictEqual(torn.tornTailBytes, partial.length);
		const bad = Buffer.from(encodeTelemetryLine(record));
		bad[10] = (bad[10] ?? 0) ^ 1;
		strictEqual(scanTelemetrySegment(Buffer.concat([lines, bad])).tornTailBytes, bad.length);
		strictEqual(
			scanTelemetrySegment(Buffer.concat([lines, bad, encodeTelemetryLine(record)])).corruptOffset,
			lines.length,
		);
		deepStrictEqual(readTelemetryRecord({ ...record, kv: 99 }), { kind: "skipped", reason: "unknown-version" });
		deepStrictEqual(readTelemetryRecord({ ...record, v: 99 }), { kind: "skipped", reason: "unknown-version" });
		deepStrictEqual(readTelemetryRecord({ ...record, cc: "content-bearing" }), {
			kind: "skipped",
			reason: "invalid-record",
			k: record.k,
		});
		for (const definition of Object.values(EVENTS))
			if (definition.durability === "journal") strictEqual(Value.Check(definition.schema, undefined), false);
		const callId = newCallId();
		const outcome = { callIds: [callId], outcome: "committed", checkpointTurnId: "checkpoint" };
		strictEqual(validPayload("compaction.settled", outcome), true);
		strictEqual(validPayload("compaction.settled", { ...outcome, checkpointTurnId: null }), false);
		strictEqual(validPayload("compaction.settled", { ...outcome, callIds: [callId, callId] }), false);
		strictEqual(validPayload("compaction.settled", { ...outcome, outcome: "failed", checkpointTurnId: null }), true);
	});

	test("run.settled writes the fleet role names at version 2 (M12)", () => {
		const golden = new URL("../fixtures/telemetry/golden/vccap2ywu7n8/runs/2s47tzn7p4bz/journal.jsonl", import.meta.url);
		const sealed = readFileSync(golden, "utf8")
			.split("\n")
			.filter((line) => line.includes('"k":"run.settled"'))
			.map((line) => JSON.parse(line.slice(0, line.lastIndexOf("\t"))) as TelemetryRecord<"run.settled">)[0];
		ok(sealed !== undefined && sealed.kv === 2);
		const read = (executionRole: string) => {
			const result = readTelemetryRecord({ ...sealed, data: { ...sealed.data, executionRole } });
			return result.kind === "record" && result.record.k === "run.settled" ? result.record.data.executionRole : result;
		};
		strictEqual(read("explorer"), "explorer");
		strictEqual(read("seat"), "seat");
		for (const role of ["researcher", "verifier"])
			deepStrictEqual(read(role), { kind: "skipped", reason: "invalid-record", k: "run.settled" });
		const ctx = {
			sessionId: "vccap2ywu7n8",
			runId: "2s47tzn7p4bz",
			agent: { role: "worker" as const, id: "2s47tzn7p4bz" },
		};
		const written = makeTelemetryRecord("run.settled", { ...sealed.data, executionRole: "checker" } as never, ctx, {
			t: sealed.t,
			mono: 0,
		});
		strictEqual(written.kv, 2);
	});

	test("economics: a record without them reads as not captured, and validators refuse unsafe, negative and mixed-unit amounts", () => {
		const golden = new URL("../fixtures/telemetry/golden/vccap2ywu7n8/runs/2s47tzn7p4bz/journal.jsonl", import.meta.url);
		const records = readFileSync(golden, "utf8")
			.split("\n")
			.filter((line) => line.includes('"k":"call.settled"') || line.includes('"k":"run.settled"'))
			.map((line) => readTelemetryRecord(JSON.parse(line.slice(0, line.lastIndexOf("\t")))));
		const notCaptured = { kind: "unknown", reason: "not-captured" } as const;
		const missing = (fact: unknown) => ({
			additive: {
				providerCharge: { amount: fact },
				marginalCharge: { amount: fact },
				seatCredits: { nanoAiu: fact },
				energy: { kwh: fact, cost: { amount: fact } },
			},
			comparison: { apiEquivalent: { amount: fact } },
			funding: fact,
		});
		strictEqual(records.length, 4);
		for (const read of records) {
			ok(read.kind === "record", JSON.stringify(read));
			const { record } = read;
			if (record.k === "run.settled") deepStrictEqual(runEconomicsOf(record.data), missing(notCaptured));
			else if (record.k === "call.settled") deepStrictEqual(callEconomicsOf(record.data), missing(notCaptured));
			else ok(false, record.k);
		}
		deepStrictEqual(callEconomicsOf(undefined), missing({ kind: "unknown", reason: "not-observed" }));
		deepStrictEqual(
			callEconomicsOf({ disposition: "never_sent" }),
			missing({ kind: "absent", reason: "not-applicable" }),
		);

		const call = records.find((read) => read.kind === "record" && read.record.k === "call.settled");
		ok(call?.kind === "record" && call.record.k === "call.settled");
		const settled = call.record.data;
		const usd = (value: number) =>
			({ currency: "USD", amount: { kind: "measured", value, source: "provider" } }) as const;
		const economics: CallEconomics = {
			additive: {
				providerCharge: usd(0.25),
				marginalCharge: { amount: { kind: "unknown", reason: "provider-omitted" } },
				seatCredits: {
					nanoAiu: { kind: "estimated", value: 3_000_000_000, method: "seat-listing-tariff" },
					listingAsOf: "2026-05-01",
				},
				energy: {
					kwh: { kind: "absent", reason: "not-applicable" },
					cost: { amount: { kind: "absent", reason: "not-applicable" } },
				},
			},
			comparison: {
				apiEquivalent: {
					currency: "USD",
					amount: { kind: "estimated", value: 0.4, method: "public-retail-tariff" },
					referenceRowId: "openai/gpt-5@2026-04-01",
					asOf: "2026-04-01",
					basis: "served-model",
				},
			},
			funding: {
				kind: "snapshot",
				poolId: "pool_7f3a",
				scheme: { source: "declared", kind: "seat" },
				payer: "organization",
				unit: "nano-aiu",
				period: { kind: "month" },
			},
		};
		const valid = (patch: (e: CallEconomics) => unknown) =>
			validPayload("call.settled", { ...settled, economics: patch(structuredClone(economics)) });
		strictEqual(
			valid((e) => e),
			true,
		);
		const unsafe = Number.MAX_SAFE_INTEGER + 1;
		for (const patch of [
			(e: CallEconomics) => ({
				...e,
				additive: {
					...e.additive,
					seatCredits: {
						...e.additive.seatCredits,
						nanoAiu: { kind: "estimated", value: unsafe, method: "seat-listing-tariff" },
					},
				},
			}),
			(e: CallEconomics) => ({ ...e, additive: { ...e.additive, providerCharge: usd(-0.01) } }),
			// A known amount names its currency; a route price is not a provider charge, and an API equivalent is never cash.
			(e: CallEconomics) => ({ ...e, additive: { ...e.additive, providerCharge: { amount: usd(1).amount } } }),
			(e: CallEconomics) => ({
				...e,
				additive: {
					...e.additive,
					providerCharge: { currency: "USD", amount: { kind: "estimated", value: 1, method: "connection-rates" } },
				},
			}),
			(e: CallEconomics) => ({
				...e,
				comparison: { apiEquivalent: { ...e.comparison.apiEquivalent, amount: usd(1).amount } },
			}),
			(e: CallEconomics) => ({ ...e, funding: { ...e.funding, poolId: "someone@example.com" } }),
			(e: CallEconomics) => ({ ...e, savings: 1 }),
		])
			strictEqual(valid(patch), false);
		strictEqual(
			validPayload("call.settled", {
				...settled,
				usage: { ...settled.usage, input: { kind: "measured", value: unsafe, source: "provider" } },
			}),
			false,
		);
		strictEqual(
			validPayload("call.settled", {
				...settled,
				usage: { ...settled.usage, input: { kind: "measured", value: -1, source: "provider" } },
			}),
			false,
		);

		const quota = {
			provider: "openai-codex",
			connectionId: "codex",
			source: "poll",
			observedAt: "2026-05-01T00:00:00.000Z",
			windows: [
				{
					key: "primary",
					usedPct: { kind: "measured", value: 40, source: "provider" },
					unit: "requests",
					durationSeconds: 18_000,
				},
			],
			displayName: "Codex",
			status: "ok",
			credits: {
				display: "12 credits",
				usedPct: { kind: "unknown", reason: "provider-omitted" },
				unit: "provider-credits",
			},
			accountPseudonym: "acct_9c1e",
			access: "allowed",
			overage: "unknown",
		};
		strictEqual(validPayload("quota.read", quota), true);
		strictEqual(validPayload("quota.read", { ...quota, windows: [], limitOnly: true, limitReached: true }), true);
		strictEqual(validPayload("quota.read", { ...quota, accountPseudonym: "someone@example.com" }), false);
		strictEqual(validPayload("quota.read", { ...quota, windows: [{ ...quota.windows[0], durationSeconds: 0 }] }), false);
		strictEqual(validPayload("quota.read", { ...quota, limitOnly: false }), false);

		const eur = { currency: "EUR", amount: { kind: "measured", value: 1, source: "provider" } } as const;
		deepStrictEqual(sumInUnit(moneyQuantities([usd(1), eur])), { refused: "mixed-unit", units: ["EUR", "USD"] });
		const nano = (value: number) =>
			({ unit: "nano-aiu", fact: { kind: "measured", value, source: "provider" } }) as const;
		deepStrictEqual(sumInUnit([nano(Number.MAX_SAFE_INTEGER), nano(1)]), { refused: "out-of-range", unit: "nano-aiu" });
		deepStrictEqual(sumInUnit([nano(-1)]), { refused: "out-of-range", unit: "nano-aiu" });
		deepStrictEqual(sumInUnit([{ unit: "percent", fact: { kind: "measured", value: 5, source: "provider" } }]), {
			refused: "non-additive-unit",
			unit: "percent",
		});
		const total = sumInUnit(moneyQuantities([usd(1), usd(0.5), { amount: notCaptured }]));
		ok("sum" in total && "unit" in total && total.unit === "USD");
		deepStrictEqual([total.sum.measured, total.sum.unknownCount], [1.5, 1]);
		deepStrictEqual(sumInUnit(moneyQuantities([{ amount: notCaptured }])), {
			sum: {
				measured: 0,
				estimated: 0,
				unknownCount: 1,
				absentCount: 0,
				coverage: { measured: 0, estimated: 0, unknown: 1 },
			},
		});
	});

	test("a settled breakdown keeps its measured zeros beside a larger total; only a total-only row loses them (#434)", () => {
		// Gemini's total also counts tool-use prompt tokens that Pi maps to no breakdown field.
		const gemini = callSettlementFromMessage(
			{ stopReason: "stop", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 180 } },
			"none",
		);
		deepStrictEqual(gemini.usage?.cacheRead, { kind: "measured", value: 0, source: "provider" });
		deepStrictEqual(gemini.usage?.total, { kind: "measured", value: 180, source: "provider" });
		const totalOnly = callSettlementFromMessage(
			{ stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 500 } },
			"none",
		);
		strictEqual(totalOnly.usage?.input.kind, "unknown");
		deepStrictEqual(totalOnly.usage?.total, { kind: "measured", value: 500, source: "provider" });
	});

	test("declared target rates price the counts of a runtime that computed no cost, and unknown stays unknown (#434)", async () => {
		// copilot-sdk marks its seeded zero total uncomputed and lists the counts it measured; rates are per million.
		const cost = { total: 0, totalUncomputed: true };
		const usage = { input: 3, output: 27, cacheRead: 9905, cacheWrite: 226, totalTokens: 10161, cost };
		const rates = { input: 2, output: 8, cacheRead: 2, cacheWrite: 0 };
		const copilot = (reportedFields: string[], servedModels = ["gpt-6-luna"]) =>
			callSettlementFromMessage(
				{
					stopReason: "stop",
					usage: { ...usage, reportedFields },
					copilotBilling: { premiumRequests: null, nanoAiu: null, modelCalls: 2, servedModels },
				},
				{ pricedBy: "connection-rates", rates },
			).pricing;
		deepStrictEqual(copilot(["input", "output", "cacheRead", "cacheWrite"]), {
			usd: { kind: "measured", value: (3 * 2 + 27 * 8 + 9905 * 2) / 1_000_000, source: "local-count" },
			pricedBy: "connection-rates",
		});
		// A step two models served is priced by neither one's rates (S4c).
		deepStrictEqual(copilot(["input", "output", "cacheRead", "cacheWrite"], ["gpt-6-luna", "claude-haiku-4.5"]), {
			usd: { kind: "unknown", reason: "provider-omitted" },
			pricedBy: "none",
		});
		// A rated count the provider never reported cannot be priced; a zero-rated one does not matter.
		strictEqual(copilot(["input", "output", "cacheWrite"]).usd.kind, "unknown");
		strictEqual(copilot(["input", "output", "cacheRead"]).usd.kind, "measured");
		// Handed no rates, an uncomputed total is never taken as the amount.
		strictEqual(
			callSettlementFromMessage(
				{ stopReason: "stop", usage: { ...usage, reportedFields: ["input", "output"] } },
				"connection-rates",
			).pricing.usd.kind,
			"unknown",
		);
		// A Pi runtime computed its total from the declared rates, so it keeps that total, cache-read field omitted or not.
		const pi = (extra: Record<string, unknown>, priced = { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 }) =>
			callSettlementFromMessage(
				{ stopReason: "stop", usage: { input: 1000, output: 50, cacheRead: 0, cacheWrite: 0, ...extra } },
				{ pricedBy: "connection-rates", rates: priced },
			).pricing;
		deepStrictEqual(pi({ cacheReadField: "omitted", cost: { total: 0.0024 } }), {
			usd: { kind: "measured", value: 0.0024, source: "local-count" },
			pricedBy: "connection-rates",
		});
		// With no total at all, an undeclared cacheWrite rate is the documented $0 for 1h writes; a declared one bills 2x input.
		const longWrites = { cacheWrite: 100, cacheWrite1h: 100 };
		const undeclared = pi(longWrites).usd;
		strictEqual(undeclared.kind === "measured" && undeclared.value, (1000 * 2 + 50 * 8) / 1_000_000);
		const declared = pi(longWrites, { input: 2, output: 8, cacheRead: 2, cacheWrite: 3 }).usd;
		strictEqual(declared.kind === "measured" && declared.value, (1000 * 2 + 50 * 8 + 100 * 4) / 1_000_000);
		// A provider's own cost outranks declared rates.
		deepStrictEqual(pi({ cost: { total: 0.5, totalFromProvider: true } }), {
			usd: { kind: "measured", value: 0.5, source: "provider" },
			pricedBy: "provider",
		});
		// On a route declared free the route price stays free; the provider's charge stands beside it, flagged, even with
		// no token usage, and so does a seat's reported debit (S4b, R1).
		const charged = callSettlementFromMessage(
			{
				stopReason: "stop",
				usage: { cost: { total: 0.5, totalFromProvider: true } },
				copilotBilling: { premiumRequests: 0, nanoAiu: 1_200_000, modelCalls: 1 },
			},
			{ pricedBy: "free", freeRule: "declared" },
		);
		deepStrictEqual(charged.pricing, {
			usd: { kind: "measured", value: 0, source: "local-count" },
			pricedBy: "free",
			freeRule: "declared",
		});
		deepStrictEqual(charged.economics?.additive.providerCharge, {
			currency: "USD",
			amount: { kind: "measured", value: 0.5, source: "provider" },
			discrepancy: "free-route",
		});
		strictEqual(charged.billing?.discrepancy, "free-route");
		// A side request (System One one-shot, safety judge) carries the same marks through sideQuestionUsage.
		const settled: CallSettled[] = [];
		const unsubscribe = telemetryHub().subscribe("call.settled", (payload) => {
			settled.push(payload);
		});
		try {
			const admit = createSideRequestAdmission({
				providers: {
					getConnection: () =>
						({ id: "side", runtime: "copilot-sdk", pricing: { input: 2, output: 8, cacheWrite: 3 } }) as never,
				},
				scheduling: { admitPaidRequest: async () => {} } as unknown as SchedulingContract,
				getCeilingUsd: () => 0,
				currentSession: () => "side-session",
				repoIdentity: () => "side-repo",
				telemetry: {
					acquireTelemetrySession: async () => ({
						journaled: true,
						context: { sessionId: "side-session", agent: { role: "system-one", id: "side-session" } },
						release: async () => {},
					}),
				} as unknown as TelemetryContract,
			});
			const side = async (raw: Record<string, unknown>) => {
				(await admit({ connectionId: "side", model: "m", signal: new AbortController().signal }))(sideQuestionUsage(raw), {
					callOutcome: "success",
				});
				return settled.at(-1)?.pricing;
			};
			// copilot-sdk's placeholder cacheWrite is not promoted to measured, and its rate is declared: unknown.
			const placeholder = { ...usage, cacheWrite: 0, reportedFields: ["input", "output", "cacheRead"] };
			strictEqual((await side(placeholder))?.usd.kind, "unknown");
			ok(
				(await side({ ...placeholder, reportedFields: ["input", "output", "cacheRead", "cacheWrite"] }))?.usd.kind ===
					"measured",
			);
			deepStrictEqual(await side({ input: 1000, output: 50, cost: { total: 0.5, totalFromProvider: true } }), {
				usd: { kind: "measured", value: 0.5, source: "provider" },
				pricedBy: "provider",
			});
		} finally {
			unsubscribe();
		}
	});

	test("message facts preserve unknown placeholders, explicit zero, terminal errors and unsent calls", () => {
		const usage = { input: 0, output: 0, cacheRead: 0, cost: { total: 0 } };
		const omitted = callSettlementFromMessage({ stopReason: "stop", usage }, "none");
		strictEqual(omitted.disposition, "settled_no_usage");
		strictEqual(omitted.usage?.input.kind, "unknown");
		const unverified = callSettlementFromMessage(
			{ stopReason: "stop", usage: { input: 123, pancodeExternal: { tokenUsage: "unverified" } } },
			"none",
		);
		strictEqual(unverified.usage?.input.kind, "unknown");
		const zero = callSettlementFromMessage(
			{
				stopReason: "stop",
				usage: { ...usage, pancodeExternal: { tokenUsage: "provider-reported", cost: "provider-reported" } },
			},
			"connection-rates",
		);
		strictEqual(zero.disposition, "settled");
		deepStrictEqual(zero.usage?.input, { kind: "measured", value: 0, source: "provider" });
		deepStrictEqual(zero.pricing.usd, { kind: "measured", value: 0, source: "provider" });
		for (const marker of [{ callInvoked: false }, { failure: { invoked: false } }, { usage: { callInvoked: false } }]) {
			const unsent = callSettlementFromMessage({ stopReason: "aborted", usage, ...marker }, "free");
			strictEqual(unsent.disposition, "never_sent");
			strictEqual(unsent.usage, null);
			strictEqual(unsent.pricing.usd.kind, "absent");
		}
		const error = callSettlementFromMessage(
			{ stopReason: "error", failure: { httpStatus: 429 }, usage: { input: 5, output: 0 } },
			"none",
		);
		strictEqual(error.disposition, "settled");
		strictEqual(error.stop.failure, "rate_limited");
		// A status ends the call, not its report: the zero an errored response carries stays unknown (S4c).
		deepStrictEqual(error.usage?.input, { kind: "measured", value: 5, source: "provider" });
		strictEqual(error.usage?.output.kind, "unknown");
		const dropped = callSettlementFromMessage(
			{ stopReason: "aborted", responseId: "response", usage: { input: 5 } },
			"connection-rates",
		);
		strictEqual(dropped.disposition, "sent_unsettled");
		// What the provider reported before the stream ended is a measured lower bound; its zeros stay unknown.
		deepStrictEqual(dropped.usage?.input, { kind: "measured", value: 5, source: "provider" });
		strictEqual(dropped.usage?.output.kind, "unknown");
		strictEqual(dropped.pricing.usd.kind, "unknown");
		strictEqual(dropped.stop.failure, undefined);
		// A refused connection has no HTTP status and streamed nothing, so a cost cap charges it no prompt estimate.
		const refused = { stopReason: "error", failure: { stage: "transport", invoked: true }, usage };
		const estimate = { input: 4000, output: 0, usd: 0.4 };
		strictEqual(callSettlementFromMessage(refused, "connection-rates", undefined, estimate).pricing.usd.kind, "unknown");
		strictEqual(
			callSettlementFromMessage(refused, "connection-rates", undefined, { ...estimate, output: 12 }).pricing.usd.kind,
			"estimated",
		);
		const counted = <T>(value: T) => ({ kind: "measured", value, source: "local-count" });
		const codex = (request: "full" | "delta", attribution = "exclusive") =>
			callSettlementFromMessage(
				{
					stopReason: "stop",
					usage: { input: 5, output: 1, totalTokens: 6 },
					pancodeRequestBytes: 2048,
					codexTransport: {
						mode: "websocket",
						request: attribution === "exclusive" ? request : "unknown",
						attribution,
						counters: {
							requests: 1,
							connectionsCreated: 0,
							connectionsReused: 1,
							fullContextRequests: request === "full" ? 1 : 0,
							deltaRequests: request === "delta" ? 1 : 0,
							websocketFailures: 0,
							sseFallbacks: 0,
						},
						lastInputItems: 3,
						fallbackActive: false,
					},
				},
				"none",
			).transport;
		// Pi's per-session counters attribute continuation and reuse to one exclusive call; a delta frame's bytes are not
		// the payload's, and an overlapping stream proves nothing about either (#434).
		deepStrictEqual(codex("full"), {
			kind: "websocket",
			continuation: counted("full"),
			requestBytes: { kind: "estimated", value: 2048, method: "payload-json" },
			sessionPinnedToSse: counted(false),
			connectionReused: counted(true),
			websocketFailures: counted(0),
			sseFallbacks: counted(0),
		});
		const pinned = callSettlementFromMessage(
			{
				stopReason: "stop",
				usage: { input: 5, output: 1, totalTokens: 6 },
				codexTransport: {
					mode: "sse",
					request: "full",
					attribution: "exclusive",
					counters: {
						requests: 1,
						connectionsCreated: 0,
						connectionsReused: 0,
						fullContextRequests: 0,
						deltaRequests: 0,
						websocketFailures: 1,
						sseFallbacks: 1,
					},
					lastInputItems: null,
					fallbackActive: true,
					reason: "transport_failure",
					retryAt: "2026-10-30T12:00:30.000Z",
					cooldownMs: 30000,
				},
			},
			"none",
		).transport;
		deepStrictEqual(
			[pinned.kind, pinned.sessionPinnedToSse, pinned.websocketFailures, pinned.sseFallbacks, pinned.pinReason],
			["sse", counted(true), counted(1), counted(1), "transport_failure"],
		);
		deepStrictEqual(codex("delta").requestBytes, { kind: "unknown", reason: "not-observed" });
		deepStrictEqual(codex("full", "overlap"), {
			kind: "websocket",
			continuation: { kind: "unknown", reason: "not-observed" },
			requestBytes: { kind: "estimated", value: 2048, method: "payload-json" },
			sessionPinnedToSse: counted(false),
		});
		strictEqual(
			callSettlementFromMessage(
				{ stopReason: "error", failure: { stage: "provider", errorClass: "provider_error" } },
				"none",
			).disposition,
			"sent_unsettled",
			"a legacy prose classifier is not proof of a terminal provider response",
		);
	});

	test("checkRecordSchema with compileAfter=1 matches Value.Check on first and subsequent calls", () => {
		const schema = Type.Object(
			{ id: Type.String({ minLength: 1 }), n: Type.Integer({ minimum: 0 }) },
			{ additionalProperties: false },
		);
		for (const candidate of [
			{ id: "a", n: 0 },
			{ id: "b", n: 5 },
			{ id: "", n: 0 },
			{ id: "a", n: -1 },
			{ id: "a", n: 1.5 },
			{ id: "a", n: 0, extra: true },
			null,
		]) {
			strictEqual(checkRecordSchema(schema, candidate, 1), Value.Check(schema, candidate));
		}
		for (const ctx of [
			{ sessionId: "sess_1", agent: { role: "main", id: "sess_1" } },
			{ sessionId: null, runId: "run_1", agent: { role: "worker", id: "run_1" } },
			{ sessionId: null, processId: "proc_1", agent: { role: "main", id: "proc_1" } },
			{ sessionId: "sess_1", agent: { role: "main", id: "sess_1" }, extra: 1 },
			{ sessionId: null, agent: { role: "main", id: "x" } },
		]) {
			strictEqual(checkRecordSchema(TelemetryContextSchema, ctx, 1), Value.Check(TelemetryContextSchema, ctx));
		}
	});
});

describe("telemetry read model", () => {
	/**
	 * P3 lie detectors over the read model (#434 §13.1): the golden P0 session journal builds every
	 * session DTO, and every quantity in them must hold L1 (unknown never zero), L2 (never-sent carries nothing), L3 (a
	 * partial sum is never a total), L5 (every number resolves through explain to the same fact) and L9 (absent is
	 * neither unknown nor zero). Their structure must hold L4 (a cache verdict shows its tokens), L6 (unmeasured never
	 * reads false), L7 (every amount priced by the shared policy), L8 (every hash R7-labelled) and L10 (every cause from
	 * its closed vocabulary). The detectors live in tests/harness/telemetry-lies.ts so the GUI route tests run the same
	 * ones over the DTOs they serve.
	 */

	function journal(records: readonly TelemetryRecord[]): SessionSource["journal"] {
		return { present: true, records, modes: ["standard"], skipped: 0, damaged: 0 };
	}

	function sessionOf(
		sessionId: string,
		records: readonly TelemetryRecord[],
		options: Partial<Pick<SessionSource, "runs" | "parent" | "accountQuota">> = {},
	): SessionSource {
		return { sessionId, journal: journal(records), runs: new Map(), parent: null, ...options };
	}

	const golden = goldenTelemetryRecords();
	const source = sessionOf("golden-p0", golden);
	const now = { now: new Date("2026-10-30T00:00:00.000Z") };
	const dtos: Array<[string, TSchema, unknown]> = [
		["session", SessionTelemetrySchema, sessionTelemetry(source, now)],
		["calls", CallsReportSchema, callsReport(source, {}, now)],
		["cost by role", CostReportSchema, costReport(source, "role", now)],
		["cost by model", CostReportSchema, costReport(source, "model", now)],
		["cost by turn", CostReportSchema, costReport(source, "turn", now)],
		["cache", CacheReportSchema, cacheReport(source, now)],
		["timeline", TimelineSchema, timeline(source, null, now)],
		["why-stopped", WhyStoppedSchema, whyStopped(source, now)],
	];

	function assertSchema(schema: TSchema, dto: unknown, name = "DTO") {
		ok(Value.Check(schema, dto), `${name}: ${[...Value.Errors(schema, dto)][0]?.message}`);
	}

	const all = dtos.flatMap(([, , dto]) => quantitiesOf(dto));

	test("model and target rows split a worker's actual routes, including token fields and explained cache share", () => {
		const runId = "mixed-routes";
		const worker = [
			...telemetryCall(source.sessionId, {
				role: "worker",
				connectionId: "alpha",
				model: "one",
				usage: { input: 100, cacheRead: 300, output: 20 },
				usd: 0.1,
			}),
			...telemetryCall(source.sessionId, {
				role: "worker",
				connectionId: "beta",
				model: "two",
				usage: { input: 200, output: 30 },
				usd: 0.2,
			}),
		].map((record) => ({ ...record, ctx: { ...record.ctx, runId } }) as TelemetryRecord);
		const recorded: SessionSource = {
			...source,
			journal: journal([]),
			runs: new Map([[runId, journal(worker)]]),
		};
		for (const by of ["model", "connection"] as const) {
			const report = costReport(recorded, by, now);
			strictEqual(report.groups.length, 2);
			const alpha = report.groups.find((row) => row.key === (by === "model" ? "alpha/one" : "alpha"));
			ok(alpha?.tokenFields && alpha.cacheShare);
			strictEqual(alpha.tokens.display, "420");
			strictEqual(alpha.tokenFields.input.display, "100");
			strictEqual(alpha.cacheShare.display, "75.0%");
			for (const quantity of quantitiesOf(report))
				deepStrictEqual(explain(quantity.ref, { session: recorded }, now)?.value, quantity, quantity.ref);
		}
		// A main run's calls carry its session's context; its run journal names them only in run.settled (bt-45 E).
		const main = [
			...telemetryCall(source.sessionId, { usage: { input: 100, output: 20 }, usd: 0.1 }),
			...telemetryCall(source.sessionId, { model: "two", usage: { input: 200, output: 30 }, usd: 0.2 }),
		];
		const callIds = main.flatMap((record) => (record.k === "call.started" ? [record.data.callId] : []));
		const settledRun = {
			...main[1],
			id: "rec_main-run-settled",
			k: "run.settled",
			ctx: { sessionId: source.sessionId, runId: "main-run", agent: { role: "main", id: source.sessionId } },
			data: { callIds },
		} as unknown as TelemetryRecord;
		const mainRun = withSettledCalls(journal([settledRun]), journal(main));
		for (const by of ["model", "role"] as const) {
			const report = runCostReport("main-run", mainRun, by, now);
			deepStrictEqual(
				report.groups.map((row) => [row.key, row.tokens.display]),
				by === "model"
					? [
							["fixture/fixture-model", "120"],
							["fixture/two", "230"],
						]
					: [["main", "350"]],
			);
			strictEqual(report.total.tokens.display, "350");
		}
		const unpriced = telemetryCall("unknown-cache", { usage: { input: null, cacheRead: 100 }, usd: null });
		const unknown = costReport(sessionOf("unknown-cache", unpriced), "model", now).groups[0];
		ok(unknown);
		ok(/unknown/.test(unknown.cacheShare?.display ?? ""));
		ok(/unknown|not measured/.test(unknown.usd.display));
	});

	test("operator metrics fold settlements once, keep blocked calls separate, and leave missing timings as gaps", () => {
		const call = (at: string, firstToken: number | undefined) =>
			telemetryCall("operator-metrics", { at }).map((record) => {
				if (record.k !== "call.settled") return record;
				const { firstToken: _old, ...stages } = record.data.stages;
				return {
					...record,
					data: {
						...record.data,
						stages: {
							...stages,
							send: { start: 0, end: 0 },
							settle: 100,
							...(firstToken !== undefined ? { firstToken } : {}),
						},
					},
				};
			});
		const calls = [
			...call("2026-10-30T00:00:01.000Z", 10),
			...call("2026-10-30T00:00:02.000Z", 30),
			...call("2026-10-30T00:00:03.000Z", undefined),
		];
		const first = calls[0];
		if (!first?.ctx.callId) throw new Error("fixture call missing");
		const tools = (["ok", "error", "blocked"] as const).map((outcome, index) =>
			makeTelemetryRecord("tool.settled", { tool: "bash", outcome, durationMs: [10, 50, 0][index] ?? 0 }, first.ctx, {
				t: "2026-10-30T00:00:04.000Z",
				mono: 0,
			}),
		);
		const compact = makeTelemetryRecord(
			"compaction.settled",
			{ callIds: [first.ctx.callId], outcome: "committed", checkpointTurnId: "checkpoint" },
			first.ctx,
			{ t: "2026-10-30T00:00:05.000Z", mono: 0 },
		);
		const recorded: SessionSource = sessionOf("operator-metrics", [...calls, ...tools, ...tools.slice(0, 1), compact]);
		const performance = sessionOperatorMetrics(recorded).performance;
		strictEqual(performance.totals.toolCalls.display, "3");
		strictEqual(performance.tools[0]?.success.display, "50.0%");
		strictEqual(performance.tools[0]?.blocked.display, "1");
		strictEqual(performance.tools[0]?.latency.p50.display, "30ms");
		strictEqual(performance.compactionOutcomes.committed.display, "1");
		strictEqual(performance.sessions[0]?.ttft.p50.display, "20ms");
		strictEqual(performance.sessions[0]?.ttft.p95.display, "30ms");
		strictEqual(performance.sessions[0]?.ttft.missing.display, "1");
		deepStrictEqual(performance.sessions[0]?.trend, [10, 30, null]);
		const repo: RepoSource = { owner: repoOwner(null, 30), sessions: [recorded], runs: new Map() };
		const window = usageReport(repo, Date.parse("2026-10-01"), Date.parse("2026-10-31")).performance;
		for (const quantity of quantitiesOf(window.sessions))
			deepStrictEqual(explain(quantity.ref, { repo }, now)?.value, quantity, quantity.ref);
	});

	test("every DTO matches its published schema", () => {
		for (const [name, schema, dto] of dtos) assertSchema(schema, dto, name);
		ok(all.length > 100);
	});

	test("L5: every quantity names a reference that explains to the same fact and wording", () => {
		deepStrictEqual(unparsableRefs(all), []);
		deepStrictEqual(unmarkedEstimates(all), []);
		for (const quantity of all)
			deepStrictEqual(explain(quantity.ref, { session: source }, now)?.value, quantity, quantity.ref);
	});

	test("L1 and L3: unknown is never zero, and a partial sum is never shown as a total", () => {
		deepStrictEqual(unknownRenderedAsTotal(all), []);
	});

	test("L2 and L9: a never-sent call carries no usage, and absent renders as not applicable", () => {
		const calls = callsReport(source, { dispositions: ["never_sent"] }, now).calls;
		strictEqual(calls.length, 1);
		strictEqual(calls[0]?.usage, null);
		strictEqual("kind" in (calls[0]?.usd.fact ?? {}) ? (calls[0]?.usd.fact as { kind: string }).kind : null, "absent");
		deepStrictEqual(absentRenderedOtherwise(all), []);
	});

	test("L4, L6, L7, L8 and L10: every DTO's labels, booleans, prices, hashes and causes hold, and each detector catches its lie", () => {
		for (const [name, , dto] of dtos) {
			deepStrictEqual(verdictsWithoutTokens(dto), [], name);
			deepStrictEqual(unmeasuredRenderedAsFalse(dto), [], name);
			deepStrictEqual(costsOffPolicy(dto), [], name);
			deepStrictEqual(unlabelledHashes(dto), [], name);
			deepStrictEqual(freeTextClassifiers(dto), [], name);
		}
		const unknown = { fact: { kind: "unknown", reason: "not-observed" }, display: "unknown", ref: "x" };
		const measured = (value: number, source = "provider") => ({
			fact: { kind: "measured", value, source },
			display: String(value),
			ref: "x",
		});
		strictEqual(verdictsWithoutTokens({ cache: { verdict: "cold", uncachedPrefill: unknown } }).length, 1);
		deepStrictEqual(verdictsWithoutTokens({ entry: { cacheVerdict: "hot", tokens: measured(40) } }), []);
		strictEqual(unmeasuredRenderedAsFalse({ reused: { fact: unknown.fact, display: "false" } }).length, 1);
		strictEqual(costsOffPolicy({ call: { usd: measured(0.4), pricedBy: "catalog" } }).length, 1);
		deepStrictEqual(costsOffPolicy({ call: { usd: measured(0, "local-count"), pricedBy: "free" } }), []);
		const sum = { measured: 0.4, estimated: 0, unknownCount: 0, absentCount: 0 };
		const fold = { ...sum, coverage: { measured: 2, estimated: 0, unknown: 0 } };
		const pricing = { provider: 1, "connection-rates": 0, catalog: 1, free: 0, none: 0 };
		strictEqual(
			costsOffPolicy({ total: { usd: { fact: fold, display: "$0.40", ref: "x" }, pricedBy: pricing } }).length,
			1,
		);
		strictEqual(unlabelledHashes({ config: { settingsFingerprint: "a".repeat(64) } }).length, 1);
		const ref = { label: "resolvable", function: "sha256", canonicalization: "json-sorted-v1", subject: "config" };
		deepStrictEqual(unlabelledHashes({ settings: { ...ref, id: `obj_${"a".repeat(64)}` } }), []);
		strictEqual(freeTextClassifiers({ byCause: [{ cause: "the provider said no" }] }).length, 1);
		deepStrictEqual(
			freeTextClassifiers({ byCause: [{ cause: "unattributed", expectedColdReasons: ["compaction"] }] }),
			[],
		);
	});

	async function openSessionWriter(stateDir: string, sessionId: string) {
		const writer = await openCallJournal({
			directory: telemetrySessionDirectory(stateDir, sessionId),
			context: mainContext(sessionId),
			writer: { pancodeVersion: "test", piVersion: "test" },
		});
		const write = async (records: readonly TelemetryRecord[]) => {
			for (const record of records)
				ok(
					writer.enqueue({
						kind: record.k,
						data: record.data,
						ctx: record.ctx,
						wallMs: Date.parse(record.t),
						mono: record.mono,
						recordId: record.id,
					} as PendingTelemetry),
				);
			await writer.flush();
		};
		return { write, close: () => writer.close() };
	}

	test("live equals CLI: the live model folds exactly the batches a cold read of the same journal holds (#434 §11)", {
		timeout: 10_000,
	}, async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "pancode-telemetry-live-"));
		const { write, close } = await openSessionWriter(stateDir, "golden-p0");
		const third = Math.ceil(golden.length / 3);
		await write(golden.slice(0, third));
		const model = createLiveTelemetryModel({ stateDir: () => stateDir });
		try {
			model.bind("golden-p0");
			const seeded = new Promise<void>((resolve) =>
				model.subscribe("session", () => {
					if (model.live()?.seeding === false) resolve();
				}),
			);
			// Before the seed merges, live() is the hub-buffered view marked partial, never null.
			strictEqual(model.live()?.session().journal.seeding, true);
			await write(golden.slice(third, 2 * third));
			await seeded;
			await write(golden.slice(2 * third));
			const timeless = (dto: unknown) =>
				JSON.parse(JSON.stringify(dto, (key, value: unknown) => (key === "generatedAt" ? undefined : value))) as unknown;
			const equalsCold = (records: number) => {
				const live = model.live();
				const cold = loadSessionTelemetrySource(stateDir, "golden-p0");
				ok(live && cold);
				strictEqual(live.session().journal.records, records);
				const pairs: Array<[string, unknown, unknown]> = [
					["session", live.session(), sessionTelemetry(cold)],
					["calls", live.calls(), callsReport(cold)],
					["cost by model", live.cost("model"), costReport(cold, "model")],
					["cost by turn", live.cost("turn"), costReport(cold, "turn")],
					["cache", live.cache(), cacheReport(cold)],
					["timeline", live.timeline(), timeline(cold)],
					["why-stopped", live.whyStopped(), whyStopped(cold)],
				];
				for (const [name, actual, expected] of pairs) deepStrictEqual(timeless(actual), timeless(expected), name);
			};
			equalsCold(golden.length);
			// The live fold extends per batch: one record per batch, read between batches, with a later side call settling
			// before the main call it overlapped, still folds to the cold read's exact sums and order (#434 §11).
			const main = telemetryCall("golden-p0", { turnId: "turn-late", usage: { input: 7, output: null }, usd: 0.0137 });
			const side = telemetryCall("golden-p0", { role: "memory", turnId: "turn-late", usd: 0.0021 });
			// The main call's tool settles after it, so the call's tool time and round-trip facts move on a later batch.
			const settled = main[1] as Extract<TelemetryRecord, { k: "call.settled" }>;
			const settledMain: TelemetryRecord = { ...settled, data: { ...settled.data, stop: { reason: "toolUse" } } };
			main[1] = settledMain;
			const tool = makeTelemetryRecord(
				"tool.settled",
				{ tool: ToolNames.Tasks, outcome: "ok", durationMs: 4 },
				{ ...settledMain.ctx, toolCallId: "tc-late" },
				{ t: settledMain.t, mono: 0 },
			);
			for (const record of [main[0], side[0], side[1], main[1], tool]) {
				await write([record as TelemetryRecord]);
				model.live()?.cost("turn");
			}
			equalsCold(golden.length + 5);
		} finally {
			model.stop();
			await close();
		}
	});

	for (const buffered of [true, false]) {
		test(`live seed keeps the unseen tail of a partially observed batch (${buffered ? "buffered" : "after seed"})`, async () => {
			const sessionId = `overlap-${buffered}`;
			const stateDir = mkdtempSync(join(tmpdir(), "pancode-telemetry-overlap-"));
			const records = telemetryCall(sessionId, { usd: 0.25 });
			const cold = sessionOf(sessionId, records.slice(0, 1));
			let resolveSeed!: (source: SessionSource) => void;
			const seed = new Promise<SessionSource>((resolve) => {
				resolveSeed = resolve;
			});
			let markReading!: () => void;
			const reading = new Promise<void>((resolve) => {
				markReading = resolve;
			});
			const model = createLiveTelemetryModel({
				stateDir: () => stateDir,
				loader: async () => ({
					loadSessionTelemetrySourceAsync: () => {
						markReading();
						return seed;
					},
					loadRunTelemetrySourceAsync: async () => cold.journal,
				}),
			});
			const { write, close } = await openSessionWriter(stateDir, sessionId);
			try {
				model.bind(sessionId);
				const settled = model.settled();
				await reading;
				if (!buffered) {
					resolveSeed(cold);
					await settled;
				}
				// A cold read may see a complete-line prefix before the writer publishes the whole fsync'd batch.
				await write(records);
				resolveSeed(cold);
				await settled;
				const live = model.live();
				ok(live);
				strictEqual(live.session().journal.records, records.length);
				deepStrictEqual(live.cost().total, costReport({ ...cold, journal: { ...cold.journal, records } }).total);
			} finally {
				resolveSeed(cold);
				model.stop();
				await close();
			}
		});
	}

	test("a long session keeps a bounded set of running turn selections, and a turn read again folds to its cold sums (#434 §11)", () => {
		const sessionId = "many-turns";
		const sourceOf = (records: readonly TelemetryRecord[]) => sessionOf(sessionId, records);
		const turns = 150;
		const records = Array.from({ length: turns }, (_, turn) =>
			telemetryCall(sessionId, { turnId: `turn-${turn}`, usage: { input: turn + 1, output: 2 }, usd: 0.001 * (turn + 1) }),
		).flat();
		const live = sourceOf(records);
		// Each turn's receipt reads its own turn once, as the chat panel does over a long session.
		for (let turn = 0; turn < turns; turn++) turnsSum(live, [`turn-${turn}`], "input");
		ok(runningSelectionsForTesting(live) <= 65, `${runningSelectionsForTesting(live)} running selections`);
		// A later batch lands on a turn that left the cache and on one still in it.
		const later = [
			...telemetryCall(sessionId, { turnId: "turn-0", usage: { input: 1000, output: 1 }, usd: 0.5 }),
			...telemetryCall(sessionId, { turnId: `turn-${turns - 1}`, usage: { input: 7, output: 3 }, usd: 0.25 }),
		];
		const next = sourceOf([...records, ...later]);
		continueSource(next, live);
		const cold = sourceOf([...records, ...later]);
		for (const turn of ["turn-0", `turn-${turns - 1}`, "turn-80"])
			for (const metric of ["calls", "input", "output", "usd"] as const)
				deepStrictEqual(turnsSum(next, [turn], metric), turnsSum(cold, [turn], metric), `${turn} ${metric}`);
	});

	test("a session's lifetime tells a clean close, an open owner, an abnormal end and an unprobeable host apart, and why-stopped reads it (#434 §6.1)", () => {
		const owner = { host: "elsewhere", pid: 4242, birthToken: null };
		const lifetime = (ledger: SessionSource["ledger"], alive: boolean | null) =>
			sessionTelemetry({ ...source, ...(ledger ? { ledger } : {}) }, { ...now, alive: () => alive }).lifetime;
		deepStrictEqual(
			{ ...lifetime({ endedAt: "2099-01-01T00:00:00.000Z", owner }, true), firstRecordAt: null, lastRecordAt: null },
			{
				firstRecordAt: null,
				lastRecordAt: null,
				state: "closed",
				closed: { at: "2099-01-01T00:00:00.000Z", reason: null },
			},
		);
		// Facts written after a ledger close, with no journal open or resume after it, do not reopen the session.
		strictEqual(lifetime({ endedAt: "2000-01-01T00:00:00.000Z", owner }, true).state, "closed");
		strictEqual(lifetime({ endedAt: null, owner }, true).state, "open");
		strictEqual(lifetime({ endedAt: null, owner }, false).state, "ended-abnormally");
		strictEqual(lifetime({ endedAt: null, owner }, null).state, "unverifiable");
		strictEqual(lifetime(undefined, true).state, "unknown");
		ok(Value.Check(SessionTelemetrySchema, sessionTelemetry({ ...source, ledger: { endedAt: null, owner } }, now)));
		// why-stopped reads the same lifecycle: a ledger close with no session.closed record reads closed.
		const why = (ledger: NonNullable<SessionSource["ledger"]>, alive: boolean | null) =>
			whyStopped({ ...source, ledger }, { ...now, alive: () => alive });
		const closed = why({ endedAt: "2099-01-01T00:00:00.000Z", owner }, true);
		strictEqual(closed.state, "closed");
		ok(closed.findings.includes("The session closed at 2099-01-01T00:00:00.000Z."));
		// bt-20: a model's normal stop reads as a normal end, not as a stage where something failed.
		const turnEnd = makeTelemetryRecord(
			"turn.settled",
			{ stopReason: "stop", terminal: { cause: null, stage: "streaming", retries: 0, callIds: [] } },
			mainContext(source.sessionId),
			{ t: "2026-10-29T00:00:00.000Z", mono: 0 },
		);
		const ended = whyStopped({ ...source, journal: journal([...golden, turnEnd]) }, now);
		ok(ended.findings.includes("The last turn ended normally (stop)."), ended.findings.join("\n"));
		// bt-session-res J1: a normal stop that answered nothing failed the run; why-stopped says so, never "normally".
		const markupEnd = {
			...turnEnd,
			data: { ...turnEnd.data, terminal: { ...turnEnd.data.terminal, noAnswer: "tool_call_as_text" as const } },
		} as TelemetryRecord;
		const failed = whyStopped({ ...source, journal: journal([...golden, markupEnd]) }, { ...now, alive: () => true });
		strictEqual(failed.lastTurn?.noAnswer, "tool_call_as_text");
		ok(
			failed.findings.includes(
				"The last turn failed without an answer (stop, tool_call_as_text): the model wrote its tool call as plain text (tool-call markup), so nothing ran.",
			),
			failed.findings.join("\n"),
		);
		ok(!failed.findings.some((line) => line.includes("ended normally")), failed.findings.join("\n"));
		ok(Value.Check(WhyStoppedSchema, failed));
		// cf1h-D3: the worker that turn dispatched settles in its own run journal; why-stopped names its stop too.
		const turnCtx = { ...mainContext(source.sessionId), turnId: "turn-worker" };
		const [workerStarted, workerSettled] = telemetryCall(source.sessionId, {
			role: "worker",
			at: "2026-10-28T00:00:01.000Z",
		});
		if (workerSettled?.k !== "call.settled" || !workerStarted) throw new Error("fixture call missing");
		const workerCut: TelemetryRecord = {
			...workerSettled,
			data: { ...workerSettled.data, stop: { reason: "aborted", failure: "turn_timeout" } },
		};
		const whyWithWorker = (runId: string, ...links: TelemetryRecord[]) =>
			whyStopped(
				sessionOf(source.sessionId, [...golden, ...links, { ...turnEnd, ctx: turnCtx }], {
					runs: new Map([[runId, journal([workerStarted, workerCut])]]),
				}),
				now,
			);
		const withWorker = whyWithWorker(
			"run-cut",
			makeTelemetryRecord("run.linked", { runId: "run-cut" }, turnCtx, { t: "2026-10-28T00:00:00.000Z", mono: 0 }),
		);
		ok(withWorker.findings.includes("The last turn ended normally (stop)."), withWorker.findings.join("\n"));
		ok(withWorker.findings.includes("Worker run run-cut stopped: turn_timeout."), withWorker.findings.join("\n"));
		// D3-b: a real dispatch writes no run.linked. The parent's run.enqueued carries the turn, and the call.linked that
		// links the worker's call carries the worker's context, which has no turn.
		const workerCtx = { sessionId: source.sessionId, agent: { role: "worker" as const, id: "run-real" } };
		const dispatched = whyWithWorker(
			"run-real",
			makeTelemetryRecord(
				"run.enqueued",
				{
					runId: "run-real",
					agentId: "debugger",
					requestOrigin: "agent",
					connectionId: "fixture",
					wireModelId: "fixture-model",
					runtimeId: "fixture",
					runtimeKind: "http",
				},
				turnCtx,
				{ t: "2026-10-28T00:00:00.000Z", mono: 0 },
			),
			makeTelemetryRecord("call.linked", { runId: "run-real", callId: workerSettled.data.callId }, workerCtx, {
				t: "2026-10-28T00:00:00.500Z",
				mono: 0,
			}),
		);
		ok(dispatched.findings.includes("Worker run run-real stopped: turn_timeout."), dispatched.findings.join("\n"));
		deepStrictEqual(dispatched.workerStops, [{ runId: "run-real", cause: "turn_timeout" }]);
		ok(Value.Check(WhyStoppedSchema, dispatched));
		strictEqual(ended.workerStops, undefined);
		// bt-26 N2a, N2b: a shutdown that cut off a streaming reply reads as a stop while streaming, never as a failure.
		const [cutStarted, cutSettled] = telemetryCall(source.sessionId, { at: "2026-10-29T00:00:01.000Z" });
		if (cutSettled?.k !== "call.settled" || !cutStarted) throw new Error("fixture call missing");
		const cut: TelemetryRecord = {
			...cutSettled,
			data: { ...cutSettled.data, stop: { reason: "aborted", failure: "shutdown" } },
		};
		const shutdownEnd = makeTelemetryRecord(
			"turn.settled",
			{
				stopReason: "aborted",
				terminal: { cause: "shutdown", stage: "streaming", retries: 0, callIds: [cutSettled.data.callId] },
			},
			mainContext(source.sessionId),
			{ t: "2026-10-29T00:00:02.000Z", mono: 0 },
		);
		const stopped = whyStopped({ ...source, journal: journal([...golden, cutStarted, cut, shutdownEnd]) }, now);
		ok(
			stopped.findings.includes("The last turn stopped (aborted) on shutdown while streaming."),
			stopped.findings.join("\n"),
		);
		ok(
			stopped.findings.some((line) => line.startsWith("Stopped on shutdown: 1 attempt(s)")),
			stopped.findings.join("\n"),
		);
		ok(!stopped.findings.some((line) => line.startsWith("Failed on shutdown")), stopped.findings.join("\n"));
		// bt-20 P-B: a step pipeline stalled at the cap is decisive even though its last turn ended normally.
		const stalled = makeTelemetryRecord(
			"step_pipeline.settled",
			{ stepTool: "wtfp_step", template: "wtfp:advance", done: false, stoppedBy: "cap" },
			mainContext(source.sessionId),
			{ t: "2026-10-29T00:00:00.000Z", mono: 0 },
		);
		const capped = whyStopped({ ...source, journal: journal([...golden, turnEnd, stalled]) }, now);
		assertSchema(WhyStoppedSchema, capped);
		strictEqual(capped.stepPipeline?.stoppedBy, "cap");
		strictEqual(
			capped.findings[1],
			"The step pipeline of prompt template wtfp:advance stopped at the continuation cap with a step still running, before wtfp_step reported pipelineDone; the pipeline did not finish.",
		);
		const crashed = why({ endedAt: null, owner }, false);
		notStrictEqual(crashed.state, "closed");
		ok(crashed.findings.includes("The session's process ended without closing it."));
	});

	function timelineEvents(sessionId: string, turnId?: string) {
		const ctx = { ...mainContext(sessionId), ...(turnId ? { turnId } : {}) };
		return <K extends JournalEventName>(
			second: number,
			kind: K,
			data: JournalPayload<K>,
			context: TelemetryRecord["ctx"] = ctx,
		) =>
			makeTelemetryRecord(kind, data, context, { t: `2026-10-30T00:00:${String(second).padStart(2, "0")}.000Z`, mono: 0 });
	}

	test("the timeline and why-stopped carry config, budget and quota records, spend marked as its calls were priced (#434 §8, §12.6)", () => {
		const event = timelineEvents("timeline-records");
		const object = {
			label: "resolvable" as const,
			function: "sha256" as const,
			canonicalization: "json-sorted-v1" as const,
			subject: "config" as const,
			id: `obj_${"a".repeat(64)}`,
		};
		const priced = telemetryCall("timeline-records", { at: "2026-10-30T00:00:01.000Z", usd: 4, pricedBy: "catalog" });
		const unpriced = telemetryCall("timeline-records", { at: "2026-10-30T00:00:02.000Z", usd: null });
		const records: TelemetryRecord[] = [
			event(0, "config.snapshotted", {
				settings: object,
				settingsFingerprint: settingsFingerprintCommitment("f".repeat(64)),
			}),
			...priced,
			...unpriced,
			event(3, "budget.crossed", { level: "at", spendUsd: 5, ceilingUsd: 5, contextTokens: 1200 }),
			event(4, "budget.held", {
				level: "at",
				spendUsd: 5,
				ceilingUsd: 5,
				outcome: "raised",
				waitedMs: 1500,
				raisedToUsd: 10,
				raisedBy: "settings-ui",
			}),
		];
		// A quota window belongs to the account, so the process journal keeps the reading the session reads (#434).
		const accountQuota: TelemetryRecord[] = [
			event(
				5,
				"quota.read",
				{
					provider: "codex",
					displayName: "Codex",
					status: "ok",
					connectionId: "fixture",
					source: "stream-event",
					observedAt: "2026-10-30T00:00:05.000Z",
					windows: [{ key: "primary", usedPct: { kind: "measured", value: 42, source: "provider" } }],
					limitReached: true,
					access: "unknown",
					overage: "unknown",
				},
				{ sessionId: null, processId: "prc_fixture", agent: { role: "main", id: "prc_fixture" } },
			),
		];
		const recorded: SessionSource = sessionOf("timeline-records", records, { accountQuota });
		const dto = timeline(recorded, null, now);
		assertSchema(TimelineSchema, dto);
		deepStrictEqual(
			dto.entries.filter((entry) => entry.kind !== "call").map((entry) => entry.kind),
			["config", "budget", "budget", "quota"],
		);
		const [crossing, wait] = dto.entries.filter((entry) => entry.kind === "budget");
		// A catalog-priced call settled before the crossing makes the spend an estimate; the unpriced call stays beside it.
		strictEqual(crossing?.kind === "budget" ? crossing.spend.display : null, "~$5.00 +?");
		strictEqual(wait?.kind === "budget" ? wait.waited?.display : null, "1.50s");
		strictEqual(wait?.kind === "budget" ? wait.raisedBy : null, "settings-ui");
		// why-stopped reads the same records: the crossing, the held request's release and the limited account (#434 §12.6).
		const why = whyStopped(recorded, now);
		assertSchema(WhyStoppedSchema, why);
		deepStrictEqual(
			why.budget.map((entry) => entry.event),
			["crossing", "wait"],
		);
		strictEqual(why.quota[0]?.limitReached, true);
		deepStrictEqual(
			why.findings.filter((line) => /ceiling|limited/.test(line)),
			[
				"Priced spend reached the $5.00 ceiling at 2026-10-30T00:00:03.000Z: ~$5.00 +?.",
				"1 paid request was held at a ceiling; the last was released (raised to $10.00 by settings-ui) after 1.50s.",
				"codex reported the account limited at 2026-10-30T00:00:05.000Z: primary 42.0%.",
			],
		);
	});

	test("why-stopped names a yolo halt still standing and the open decisions it left (ob-yolo D7)", () => {
		const event = timelineEvents("yolo-records");
		const usage = { toolCalls: 4, activeMs: 9000, tokens: 1200 };
		const records: TelemetryRecord[] = [
			event(0, "autonomy.entered", { confinement: "contained", capToolCalls: 4, capMinutes: 0, capTokens: 0 }),
			event(1, "autonomy.cap_reached", { kind: "calls", limit: 2, ...usage, openDecisions: 0 }),
			event(2, "autonomy.resumed", { cleared: "calls" }),
			event(3, "autonomy.open_decision", { tool: "bash", kind: "operator-only", seq: 1 }),
			event(4, "autonomy.open_decision", { tool: "bash", kind: "judge-block", rule: "exfil", seq: 2 }),
			event(5, "autonomy.open_decision", { tool: "write", kind: "judge-block", seq: 3 }),
			event(6, "autonomy.cap_reached", { kind: "judge", ...usage, openDecisions: 3 }),
			event(7, "autonomy.ended", { reason: "judge-streak", ...usage, openDecisions: 3 }),
		];
		const why = whyStopped(sessionOf("yolo-records", records), now);
		assertSchema(WhyStoppedSchema, why);
		deepStrictEqual(why.autonomy, {
			halt: { at: "2026-10-30T00:00:06.000Z", kind: "judge" },
			ended: { at: "2026-10-30T00:00:07.000Z", reason: "judge-streak" },
			openDecisions: 3,
			kinds: [
				{ kind: "operator-only", count: 1 },
				{ kind: "judge-block", count: 2 },
			],
		});
		deepStrictEqual(
			why.findings.filter((line) => line.startsWith("YOLO")),
			[
				"YOLO ended the run at 2026-10-30T00:00:06.000Z: the safety judge blocked too many calls (judge-streak).",
				"YOLO left 3 open decisions for the operator: 1 operator-only, 2 judge-block.",
			],
		);
		strictEqual(whyStopped(source, now).autonomy, undefined);
	});

	test("the timeline carries tool, middleware, auth, prompt, context, System One and worker channel records (#434 §8)", () => {
		const event = timelineEvents("timeline-signals", "turn-1");
		const structure = {
			label: "resolvable" as const,
			function: "sha256" as const,
			canonicalization: "json-sorted-v1" as const,
			subject: "prompt-structure" as const,
			id: `obj_${"b".repeat(64)}`,
		};
		const records: TelemetryRecord[] = [
			event(1, "auth.refreshed", {
				provider: "openai-codex",
				trigger: "expiry",
				attempted: true,
				outcome: "refreshed",
				writerPid: 7,
				durationMs: 210,
			}),
			event(2, "prompt.compiled", { structure, layoutVersion: 1, tokenEstimate: 9000, sections: 12 }),
			event(3, "context.snapshotted", {
				snapshotId: "snap-1",
				providerId: "local",
				runtimeId: "fixture",
				modelId: "model",
				splits: {},
				categories: {
					system: 1,
					tools: 1,
					agents: 0,
					skills: 0,
					memory: 0,
					project: 0,
					messages: 1,
					reserve: 0,
					free: 0,
					streaming: 500,
				},
				window: { desired: 10_000, effective: 10_000, source: "catalog" },
				source: "reconciled",
				estimatedTokens: 900,
				reconciledTokens: 1000,
			}),
			event(4, "system_one.decided", {
				point: "consult",
				set: "consult-v1",
				askId: "dc_1",
				outcome: "timeout",
				latencyMs: 900,
				deadlineMs: 800,
				asked: 2,
				abstained: 2,
				routes: [{ engine: "local", kind: "systemone", profile: "generic", outcome: "timeout", breaker: "opened" }],
				callIds: [],
			}),
			event(5, "middleware.fired", {
				hook: "turn_start",
				phase: "sync",
				ruleId: "plan-request",
				effects: ["inject_reminder"],
				severity: "advisory",
			}),
			event(
				6,
				"tool.settled",
				{ tool: "bash", outcome: "ok", durationMs: 1250, resultBytes: 512 },
				{ ...mainContext("timeline-signals"), turnId: "turn-1", toolCallId: "tc-1" },
			),
			event(7, "run.linked", { runId: "run-signals" }),
		];
		const run = [
			event(
				8,
				"worker.channel_failed",
				{ lane: "stdin", frameType: "steer", errno: "EPIPE", afterExit: true, failure: "write-failed" },
				{ sessionId: "timeline-signals", runId: "run-signals", agent: { role: "worker", id: "run-signals" } },
			),
		];
		const recorded: SessionSource = sessionOf("timeline-signals", records, {
			runs: new Map([["run-signals", journal(run)]]),
		});
		const dto = timeline(recorded, null, now);
		assertSchema(TimelineSchema, dto);
		deepStrictEqual(
			dto.entries.map((entry) => entry.kind),
			["auth", "prompt", "context", "system-one", "middleware", "tool", "run", "worker-channel"],
		);
		const tool = dto.entries.find((entry) => entry.kind === "tool");
		strictEqual(tool?.kind === "tool" ? tool.duration.display : null, "1.25s");
		const context = dto.entries.find((entry) => entry.kind === "context");
		strictEqual(context?.kind === "context" ? context.estimated?.display : null, "~900 est");
		deepStrictEqual(context?.kind === "context" ? context.window.display : null, {
			desired: "10,000",
			effective: "10,000",
		});
		const occupied = sessionTelemetry(recorded, now).context;
		deepStrictEqual(occupied.used.fact, { kind: "measured", value: 1500, source: "provider" });
		deepStrictEqual(occupied.share.fact, { kind: "measured", value: 15, source: "provider" });
		deepStrictEqual(explain(occupied.used.ref, { session: recorded }, now)?.value, occupied.used);
		deepStrictEqual(explain(occupied.share.ref, { session: recorded }, now)?.value, occupied.share);
		const estimatedRecords = records.map((record) => {
			if (record.k !== "context.snapshotted") return record;
			const { reconciledTokens: _reconciled, ...data } = record.data;
			return { ...record, data };
		});
		const estimated = sessionTelemetry(
			{ ...recorded, journal: { ...recorded.journal, records: estimatedRecords } },
			now,
		).context;
		deepStrictEqual(estimated.used.fact, { kind: "estimated", value: 1400, method: "chars/4" });
		deepStrictEqual(estimated.share.fact, { kind: "estimated", value: 14, method: "chars/4" });
		const prompt = dto.entries.find((entry) => entry.kind === "prompt");
		strictEqual(prompt?.kind === "prompt" ? prompt.sectionsShown.display : null, "12");
	});

	test("the main loop's time splits into harness, network, model and tools, and bookkeeping-only rounds count their re-read (#434 §12.3, §12.4)", () => {
		const stages = {
			admission: { start: 0, end: 10, waitedOn: "budget" as const },
			send: { start: 40, end: 45 },
			firstToken: 300,
			settle: 900,
		};
		const round = (at: string, tool: string, durationMs: number) => {
			const [started, settled] = telemetryCall("overhead", { at, usage: { input: 100, cacheRead: 900 }, usd: 0.01 });
			if (settled?.k !== "call.settled" || !started) throw new Error("fixture call missing");
			const asked: TelemetryRecord = {
				...settled,
				data: { ...settled.data, stop: { reason: "toolUse" }, stages: { ...settled.data.stages, ...stages } },
			};
			const ctx = { ...settled.ctx, toolCallId: `tc-${tool}` };
			return [
				started,
				asked,
				makeTelemetryRecord("tool.settled", { tool, outcome: "ok", durationMs }, ctx, { t: at, mono: 0 }),
			];
		};
		const records = [
			...round("2026-10-30T00:00:01.000Z", ToolNames.Tasks, 5),
			...round("2026-10-30T00:00:02.000Z", ToolNames.Bash, 1250),
		];
		const recorded: SessionSource = sessionOf("overhead", records);
		const overhead = sessionTelemetry(recorded, now).overhead;
		ok(Value.Check(SessionTelemetrySchema, sessionTelemetry(recorded, now)));
		strictEqual(overhead.harness.display, "60ms");
		strictEqual(overhead.tool.display, "1.25s");
		strictEqual(overhead.bookkeepingRounds.display, "1");
		strictEqual(overhead.roundTripTax.display, "1,000");
		strictEqual(overhead.prompt.display, "2,000");
		// No connect span is recorded while Pi owns the socket, so network time stays unknown (option B).
		ok(/unknown/.test(overhead.network.display), overhead.network.display);
		deepStrictEqual(unknownRenderedAsTotal(quantitiesOf(overhead)), []);
		const why = whyStopped(recorded, now);
		ok(why.findings.includes("Bookkeeping-only rounds: 1, re-reading 1,000 prompt tokens."), why.findings.join("\n"));
	});

	test("a model's cost splits into the sessions' own calls and the worker runs, in a session and a repository window (#434 §11.3)", () => {
		const inRun = (runId: string, records: TelemetryRecord[]) =>
			records.map((record) => ({ ...record, ctx: { ...record.ctx, runId } }) as TelemetryRecord);
		const main = telemetryCall("split-session", { model: "shared", usd: 0.5 });
		const ref = makeTelemetryRecord("run.linked", { runId: "run-owned" }, main[0]?.ctx ?? mainContext("split-session"), {
			t: main[0]?.t ?? now.now.toISOString(),
			mono: 0,
		});
		const session: SessionSource = {
			...source,
			sessionId: "split-session",
			journal: journal([...main, ref]),
			runs: new Map([
				[
					"run-owned",
					journal(inRun("run-owned", telemetryCall("split-session", { role: "worker", model: "shared", usd: 0.25 }))),
				],
			]),
		};
		const standalone = inRun(
			"run-standalone",
			telemetryCall("split-session", { role: "worker", model: "shared", usd: 0.125 }),
		);
		const repo: RepoSource = {
			owner: repoOwner(null, 30),
			sessions: [session],
			runs: new Map([["run-standalone", journal(standalone)]]),
		};
		const usd = (quantity: { fact: unknown }) => (quantity.fact as FactSum).measured;
		const check = (report: CostReportV1, own: number, runs: number, explainIn: Parameters<typeof explain>[1]) => {
			assertSchema(CostReportSchema, report);
			const [group] = report.groups;
			strictEqual(report.groups.length, 1, "one model, whoever called it");
			const audience = group?.audience;
			if (!group || !audience) throw new Error("a model row carries its audience split");
			strictEqual(usd(group.usd), own + runs);
			strictEqual(usd(audience.session.usd), own);
			strictEqual(usd(audience.worker.usd), runs);
			strictEqual(parseFactRef(audience.session.usd.ref)?.scope, "own");
			strictEqual(parseFactRef(audience.worker.usd.ref)?.scope, "runs");
			for (const quantity of [audience.session.usd, audience.worker.tokens, audience.worker.calls])
				deepStrictEqual(explain(quantity.ref, explainIn, now)?.value, quantity, quantity.ref);
		};
		check(costReport(session, "model", now), 0.5, 0.25, { session });
		check(repoCostReport(repo, { repo: "all", days: 30 }, "model", now), 0.5, 0.375, { repo });
		ok(repoCostReport(repo, { repo: "all", days: 30 }, "role", now).groups.every((group) => group.audience === null));
	});

	test("economics fold once: unknown history survives, cuts reconcile, a run's aggregate never repeats its calls, a fee stands once per pool and period, and a share keeps no pool (token economy S10)", () => {
		const economics = (charge: number, kwh: number): CallEconomics => ({
			additive: {
				providerCharge: { currency: "USD", amount: { kind: "measured", value: charge, source: "provider" } },
				marginalCharge: { currency: "USD", amount: { kind: "measured", value: charge, source: "provider" } },
				seatCredits: {
					nanoAiu: { kind: "estimated", value: 3_000_000_000, method: "seat-listing-tariff" },
					listingAsOf: "2026-10-01",
				},
				energy: {
					kwh: { kind: "estimated", value: kwh, method: "power-time" },
					cost: { currency: "USD", amount: { kind: "estimated", value: kwh / 2, method: "power-time" } },
				},
			},
			comparison: {
				apiEquivalent: {
					currency: "USD",
					amount: { kind: "estimated", value: charge * 2, method: "public-retail-tariff" },
					referenceRowId: "openai/gpt-6-luna",
					asOf: "2026-10-01",
					basis: "served-model",
				},
			},
			funding: {
				kind: "snapshot",
				poolId: "team-plan",
				scheme: { source: "declared", kind: "subscription" },
				payer: "personal",
				unit: "USD",
				period: { kind: "month", start: "2026-10-01T00:00:00.000Z", end: "2026-11-01T00:00:00.000Z" },
			},
		});
		// The seat reported its debit; that wins over the listing estimate at read.
		const billing = {
			provider: "github-copilot",
			premiumRequests: { kind: "measured", value: 1, source: "provider" },
			nanoAiu: { kind: "measured", value: 2_000_000_000, source: "provider" },
			modelCalls: { kind: "measured", value: 1, source: "provider" },
		} as const;
		const priced = (records: TelemetryRecord[], value: CallEconomics) =>
			records.map((record) =>
				record.k === "call.settled"
					? ({ ...record, data: { ...record.data, economics: value, billing } } as TelemetryRecord)
					: record,
			);
		const settledRun = (runId: string, at: string, callIds: string[], value: CallEconomics) => {
			const unknown = { kind: "unknown", reason: "not-captured" } as const;
			return {
				...makeTelemetryRecord("run.linked", { runId }, mainContext("economy"), { t: at, mono: 0 }),
				k: "run.settled",
				ctx: { sessionId: "economy", runId, agent: { role: "main", id: "economy" } },
				data: {
					callIds,
					endedAt: at,
					usage: Object.fromEntries(
						["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning"].map((field) => [field, unknown]),
					),
					totalTokens: unknown,
					apiCalls: unknown,
					repairRounds: unknown,
					pricing: { usd: unknown, pricedBy: "none" },
					economics: { ...value, funding: [value.funding] },
				},
			} as unknown as TelemetryRecord;
		};
		const alpha = priced(
			telemetryCall("economy", { model: "alpha", at: "2026-10-05T10:00:00.000Z" }),
			economics(0.25, 0.25),
		);
		// A call settled before economics were captured: unknown, never zero.
		const beta = telemetryCall("economy", { model: "beta", at: "2026-10-06T10:00:00.000Z" });
		const alphaCall = alpha.flatMap((record) => (record.k === "call.started" ? [record.data.callId] : []));
		const link = makeTelemetryRecord("run.linked", { runId: "main-run" }, mainContext("economy"), {
			t: "2026-10-05T10:00:01.000Z",
			mono: 0,
		});
		const session: SessionSource = {
			...source,
			sessionId: "economy",
			journal: journal([...alpha, ...beta, link]),
			// A main run's settlement repeats its session call's economics; the call already counted it.
			runs: new Map([
				["main-run", journal([settledRun("main-run", "2026-10-05T10:00:02.000Z", alphaCall, economics(0.25, 0.25))])],
			]),
		};
		const repo: RepoSource = {
			owner: repoOwner(null, 30),
			sessions: [session],
			// A worker run whose calls this home never journaled: its settled aggregate is one contribution.
			runs: new Map([
				[
					"worker-run",
					journal([settledRun("worker-run", "2026-10-07T10:00:00.000Z", ["call_worker-unseen"], economics(0.5, 0.5))]),
				],
			]),
		};
		const pool = (amount: number, payer?: "personal" | "sponsor") => ({
			scheme: "declared" as const,
			...(payer ? { payer } : {}),
			fee: { amount, currency: "USD", period: "month" as const },
		});
		const pools = {
			"team-plan": pool(20, "personal"),
			"idle-grant": pool(5, "sponsor"),
			// No payer declared: the fee may be the user's, so cash counts it unknown rather than leaving it out.
			"open-plan": pool(7),
		};
		const from = Date.parse("2026-10-01T00:00:00.000Z");
		const to = Date.parse("2026-11-01T00:00:00.000Z") - 1;
		const reports = usageReport(repo, from, to, pools).cost;
		const economy = reports[0]?.economy;
		ok(economy);
		for (const report of reports) deepStrictEqual(report.economy, economy, "every cost cut carries the one projection");
		deepStrictEqual(usageReport(repo, from, to, pools).cost[0]?.economy, economy, "two reads fold identically");
		deepStrictEqual(economy.sources, { attempts: 2, runs: 1, gaps: 0 });
		const { total } = economy;
		const sum = (value: unknown) => {
			ok(value && typeof value === "object" && "sum" in value, JSON.stringify(value));
			return (value as { sum: FactSum }).sum;
		};
		deepStrictEqual([sum(total.marginalCharge).measured, sum(total.marginalCharge).unknownCount], [0.75, 1]);
		deepStrictEqual(
			[total.energyKwh.estimated, total.energyKwh.unknownCount],
			[0.75, 1],
			"the main run's energy is not repeated",
		);
		strictEqual(total.display.extra, "$0.75 extra for 2 of 3 calls");
		deepStrictEqual([sum(total.seatCredits).measured, sum(total.seatCredits).estimated], [2_000_000_000, 3_000_000_000]);
		const betaRow = economy.groups.model.find((row) => row.key === "fixture/beta");
		strictEqual(betaRow?.display.extra, "extra unknown");
		strictEqual(betaRow?.display.apiEquivalent, "API equiv unknown");
		for (const cut of ["role", "model", "connection", "pool"] as const) {
			const acrossRows = (value: (row: EconomyGroup) => number): number =>
				economy.groups[cut].reduce((n, row) => n + value(row), 0);
			strictEqual(
				acrossRows((row) => row.contributions),
				total.contributions,
				`${cut} contributions`,
			);
			strictEqual(
				acrossRows((row) => sum(row.marginalCharge).measured),
				0.75,
				`${cut} marginal charge`,
			);
			strictEqual(
				acrossRows((row) => row.energyKwh.estimated),
				0.75,
				`${cut} energy`,
			);
		}
		deepStrictEqual(
			economy.fees.map((fee) => [fee.poolId, fee.period.start, fee.partial]),
			[
				["idle-grant", "2026-10-01T00:00:00.000Z", false],
				["open-plan", "2026-10-01T00:00:00.000Z", false],
				["team-plan", "2026-10-01T00:00:00.000Z", false],
			],
		);
		const idle = economy.groups.pool.find((row) => row.key === "idle-grant");
		deepStrictEqual(
			[idle?.contributions, idle?.periods.map((period) => [period.key, period.fees.length])],
			[0, [["month:2026-10-01T00:00:00.000Z", 1]]],
			"a fee stands alone with no calls",
		);
		const team = economy.groups.pool.find((row) => row.key === "team-plan");
		deepStrictEqual(
			team?.periods.map((period) => [period.key, period.contributions, period.fees.length]),
			[["month:2026-10-01T00:00:00.000Z", 2, 1]],
		);
		// Personal fee, marginal charges and electricity in one currency; the sponsor's fee is not the user's cash.
		const [cash] = economy.cash.currencies;
		deepStrictEqual(
			[cash && sum(cash).estimated, cash && sum(cash).measured, economy.cash.unknownCount],
			[20.375, 0.75, 3],
		);
		const own = economyReport(session);
		deepStrictEqual([own.sources, own.total.energyKwh.estimated], [{ attempts: 2, runs: 0, gaps: 0 }, 0.25]);
		// One attempt seen unsettled through one part and settled through another counts as its settlement. A plan-covered
		// zero beside an unknown keeps its known part; electricity in two currencies is not summed, not unknown.
		const covered = economics(0, 0.25);
		const euro = economics(0, 0.25);
		const zero = { kind: "estimated", value: 0, method: "plan-coverage" } as const;
		covered.additive.marginalCharge = { currency: "USD", amount: zero };
		euro.additive.marginalCharge = { currency: "USD", amount: zero };
		euro.additive.energy.cost = { currency: "EUR", amount: { kind: "estimated", value: 0.1, method: "power-time" } };
		const cut = { role: "worker", model: "fixture/alpha", connection: "fixture" };
		const attempt = (attemptId: string) => ({ kind: "attempt" as const, attemptId, callId: `call_${attemptId}` });
		const folded = foldEconomy([
			{ ref: attempt("a"), at: "2026-10-05T10:00:00.000Z", settled: false, economics: callEconomicsOf(null), cut },
			{ ref: attempt("a"), at: "2026-10-05T10:00:01.000Z", settled: true, economics: covered, cut },
			{ ref: attempt("b"), at: "2026-10-05T10:00:02.000Z", settled: true, economics: euro, cut },
			{ ref: attempt("c"), at: null, settled: false, economics: callEconomicsOf(null), cut },
		]);
		deepStrictEqual(
			[folded.sources.attempts, folded.total.display.extra, folded.total.display.energy],
			[3, "included (estimate) for 2 of 3 calls", "~0.5 kWh for 2 of 3 calls, not summed (EUR, USD)"],
		);
		// The economy line says how many calls a partial sum covers and leaves out a field no call measured (R2-F8a).
		strictEqual(
			economyLines(economy)[0],
			"economy: $0.75 extra for 2 of 3 calls · API equiv ~$1.50 for 2 of 3 calls · seat ~5 credits for 2 of 3 calls · energy ~0.75 kWh for 2 of 3 calls, ~$0.38 for 2 of 3 calls · cash ~$21.13 plus 3 unknown amounts",
		);
		const unmeasured = foldEconomy([
			{ ref: attempt("d"), at: "2026-10-05T10:00:03.000Z", settled: true, economics: callEconomicsOf(null), cut },
		]);
		deepStrictEqual(economyLines(unmeasured), ["economy: not measured"]);
	});

	function orderedCalls(sessionId: string) {
		let second = 0;
		return (options: TelemetryCallOptions) =>
			telemetryCall(sessionId, {
				...options,
				at: new Date(Date.UTC(2026, 10, 6, 12, 0, second++)).toISOString(),
			});
	}

	test("a cache break re-prefills past the shared band, or an unknown amount on a missed cache, never a boundary loss (#423, #434 §13.2)", () => {
		const nextCall = orderedCalls("cache-breaks");
		// Attempts sort by start time, then attempt id; ids minted in one millisecond are random
		// UUIDv7s, so each call gets its own start second to keep the journal order.
		const call = (
			verdict: CallSettled["cache"]["verdict"],
			rePrefilled: CallSettled["cache"]["rePrefilledTokens"],
			cacheRead: number | null = 0,
			timed?: { input: number; uncached: number },
		) =>
			nextCall({
				usage: { cacheRead, ...(timed ? { input: timed.input } : {}) },
				cache: {
					verdict,
					rePrefilledTokens: rePrefilled,
					...(timed ? { uncachedPrefillTokens: { kind: "measured", value: timed.uncached, source: "provider" } } : {}),
				},
			});
		const measured = (value: number) => ({ kind: "measured" as const, value, source: "local-count" as const });
		const unknown = { kind: "unknown" as const, reason: "not-observed" as const };
		const report = cacheReport(
			sessionOf("cache-breaks", [
				// An ordinary tool-result append on a warm prefix.
				...call("partial", measured(0)),
				// What an append loses at the provider's 128-token boundaries, and a loss under a tenth of the prefix.
				...call("partial", measured(849), 200_000),
				...call("partial", measured(5_000), 100_000),
				// A server whose usage omits its read, which read its prompt less the prefill its timings measured.
				...call("partial", measured(5_000), null, { input: 100_000, uncached: 5_000 }),
				...call("partial", measured(4_096)),
				...call("partial", unknown),
				...call("cold", unknown),
				...call("hot", unknown),
			]),
			now,
		);
		deepStrictEqual(
			report.breaks.map((row) => row.verdict),
			["partial", "partial", "cold"],
		);
		// The read derived from the timed prefill makes the session's cached share an estimate, never a measured figure.
		const share = report.share?.fact;
		ok(share && !("kind" in share) && share.coverage.estimated === 1 && share.measured === 0);
		ok(report.share?.display.startsWith("~"), report.share?.display);
	});

	test("C-05: an omitted read leaves the cached share a lower bound, and whole-block reads learn the engine floor", () => {
		const nextCall = orderedCalls("cache-floor");
		const call = (cacheRead: number | null, input: number, verdict: CallSettled["cache"]["verdict"]) =>
			nextCall({
				usage: { cacheRead, input },
				cache: { verdict, uncachedPrefillTokens: { kind: "unknown", reason: "not-observed" } },
			});
		const report = cacheReport(
			sessionOf("cache-floor", [
				...call(null, 9_000, "unknown"),
				...call(6_144, 2_600, "partial"),
				...call(6_144, 2_700, "partial"),
				...call(8_192, 2_100, "partial"),
			]),
			now,
		);
		deepStrictEqual(
			report.engineFloor?.map((row) => [row.granularity, row.calls]),
			[[2_048, 3]],
		);
		deepStrictEqual([report.verdicts.hot, report.verdicts.partial, report.breaks.length], [3, 0, 0]);
		const share = report.share?.fact;
		ok(share && !("kind" in share));
		deepStrictEqual([share.unknownCount, share.coverage.measured, share.estimated], [1, 3, 0]);
		ok(Math.abs(share.measured - (100 * 20_480) / (20_480 + 7_400 + 9_000)) < 1e-9);
		strictEqual(report.share?.display, "≥55.5% (1 call unknown)");
	});

	test("a cold compaction call counts under verdicts.cold without creating an unattributed break", () => {
		const nextCall = orderedCalls("cache-compaction-side");
		const report = cacheReport(
			sessionOf("cache-compaction-side", [
				...nextCall({
					role: "compaction",
					usage: { input: 4, cacheRead: 0, cacheWrite: 44_051 },
					cache: {
						verdict: "cold",
						rePrefilledTokens: { kind: "unknown", reason: "not-observed" },
						uncachedPrefillTokens: { kind: "measured", value: 44_055, source: "provider" },
					},
				}),
			]),
			now,
		);
		deepStrictEqual([report.verdicts.cold, report.verdicts.unknown, report.breaks.length], [1, 0, 0]);
	});

	test("a cause's re-prefill counts only its breaks, not the calls that fell short of the engine floor", () => {
		const nextCall = orderedCalls("cache-floor-cause");
		const call = (cacheRead: number, input: number, verdict: CallSettled["cache"]["verdict"], rePrefilled: number) =>
			nextCall({
				usage: { cacheRead, input },
				cache: { verdict, rePrefilledTokens: { kind: "measured", value: rePrefilled, source: "local-count" } },
			});
		const sourceOf = (records: readonly TelemetryRecord[]) => sessionOf("cache-floor-cause", records);
		// Whole 2,048-token blocks, each short by under two blocks: hot once three calls teach the engine floor, though
		// each alone re-prefilled enough to be a break.
		const early = [...call(6_144, 2_600, "partial", 2_600), ...call(6_144, 2_700, "partial", 2_700)];
		const cold = call(0, 9_000, "cold", 9_000);
		const later = call(8_192, 2_100, "partial", 2_100);
		const causes = (report: ReturnType<typeof cacheReport>) =>
			report.byCause.map((row) => [row.cause, row.breaks, row.rePrefilled.display]);
		const live = sourceOf([...early, ...cold]);
		deepStrictEqual(causes(cacheReport(live, now)), [["unattributed", 3, "14,300"]]);
		// The call that teaches the floor arrives after the cause was read.
		const grown = sourceOf([...early, ...cold, ...later]);
		continueSource(grown, live);
		const report = cacheReport(grown, now);
		deepStrictEqual([report.engineFloor?.[0]?.calls, report.breaks.length], [3, 1]);
		deepStrictEqual(causes(report), [["unattributed", 1, "9,000"]]);
		deepStrictEqual(causes(cacheReport(sourceOf([...early, ...cold, ...later]), now)), causes(report));
		// A break that lands while the floor holds joins the cause without refiltering the session.
		const again = call(0, 9_000, "cold", 9_000);
		const regrown = sourceOf([...early, ...cold, ...later, ...again]);
		continueSource(regrown, grown);
		deepStrictEqual(causes(cacheReport(regrown, now)), [["unattributed", 2, "18,000"]]);
		deepStrictEqual(causes(cacheReport(sourceOf([...early, ...cold, ...later, ...again]), now)), [
			["unattributed", 2, "18,000"],
		]);
	});

	test("a resumed request that departs from the last journaled one mid-transcript is a replay mismatch", () => {
		const nextCall = orderedCalls("cache-replay");
		const d = (c: string) => c.repeat(16);
		const call = (structure: NonNullable<CallSettled["cache"]["structure"]>) =>
			nextCall({
				usage: { cacheRead: 0, input: 9_000 },
				cache: { verdict: "cold", rePrefilledTokens: { kind: "unknown", reason: "not-observed" }, structure },
			});
		const head = { system: d("a"), tools: d("b") };
		const sourceOf = (resumed: string[]): SessionSource =>
			sessionOf("cache-replay", [
				// One process: the first request lists its transcript, the next only what it appended.
				...call({ ...head, entries: [`user:${d("1")}`] }),
				...call({ ...head, base: 1, entries: [`assistant:${d("2")}`, `toolResult:${d("3")}`] }),
				// The next process lists the whole transcript again.
				...call({ ...head, entries: resumed }),
			]);
		const report = (resumed: string[]) => cacheReport(sourceOf(resumed), now);
		const mismatched = [`user:${d("1")}`, `assistant:${d("9")}`, `toolResult:${d("3")}`, `user:${d("4")}`];
		const replayed = report(mismatched);
		deepStrictEqual(
			replayed.byCause.map((row) => [row.cause, row.breaks]),
			[
				["replay_mismatch", 1],
				["unattributed", 2],
			],
		);
		strictEqual(replayed.breaks.at(-1)?.firstDivergentSection.display, "message[1]:assistant");
		// The report, and the session DTO ACP's usage update carries, name the replay's breaks and where it departed.
		const fromDto = sessionTelemetry(sourceOf(mismatched)).context.cache?.replayMismatch;
		for (const replay of [replayed.replayMismatch, fromDto])
			deepStrictEqual([replay?.breaks, replay?.firstDivergentSection.display], [1, "message[1]:assistant"]);
		// A resume that only extends the journaled transcript replayed it exactly.
		const exact = [`user:${d("1")}`, `assistant:${d("2")}`, `toolResult:${d("3")}`, `user:${d("4")}`];
		const extended = report(exact);
		deepStrictEqual(
			extended.byCause.map((row) => [row.cause, row.breaks]),
			[["unattributed", 3]],
		);
		strictEqual(extended.replayMismatch, undefined);
		strictEqual(sessionTelemetry(sourceOf(exact)).context.cache?.replayMismatch, undefined);
	});

	test("a replayed call that only fell short of the engine floor is no break in the report or the session DTO", () => {
		const nextCall = orderedCalls("cache-replay-floor");
		const d = (c: string) => c.repeat(16);
		const call = (cacheRead: number, input: number, structure: NonNullable<CallSettled["cache"]["structure"]>) =>
			nextCall({
				usage: { cacheRead, input },
				cache: { verdict: "partial", rePrefilledTokens: { kind: "unknown", reason: "not-observed" }, structure },
			});
		const head = { system: d("a"), tools: d("b") };
		const floored: SessionSource = sessionOf("cache-replay-floor", [
			...call(6_144, 2_600, { ...head, entries: [`user:${d("1")}`] }),
			...call(6_144, 2_700, { ...head, base: 1, entries: [`assistant:${d("2")}`, `toolResult:${d("3")}`] }),
			...call(8_192, 2_100, {
				...head,
				entries: [`user:${d("1")}`, `assistant:${d("9")}`, `toolResult:${d("3")}`, `user:${d("4")}`],
			}),
		]);
		const report = cacheReport(floored, now);
		deepStrictEqual([report.engineFloor?.[0]?.calls, report.breaks.length], [3, 0]);
		strictEqual(report.replayMismatch, undefined);
		strictEqual(sessionTelemetry(floored).context.cache?.replayMismatch, undefined);
	});

	test("per-turn index keeps missing, empty and hyphen turnIds distinct across incremental extends and lineage", () => {
		const t0 = Date.UTC(2026, 10, 29, 0, 0, 0);
		const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();
		const makeCall = (
			sessionId: string,
			turnId: string | undefined,
			start: number,
			settle: number,
			facts: { input: number; usd: number; runId?: string },
		) => {
			const [started, settled] = telemetryCall(sessionId, {
				at: iso(start),
				usage: { input: facts.input, output: 10 },
				usd: facts.usd,
				...(facts.runId ? { role: "worker" } : {}),
			});
			ok(started?.k === "call.started" && settled?.k === "call.settled");
			for (const record of [started, settled]) {
				if (turnId === undefined) delete record.ctx.turnId;
				else record.ctx.turnId = turnId;
				if (facts.runId !== undefined) record.ctx.runId = facts.runId;
			}
			settled.t = iso(settle);
			return { started, settled };
		};
		const missing = makeCall("turn-index", undefined, 1, 2, { input: 100, usd: 0.01 });
		const empty = makeCall("turn-index", "", 3, 4, { input: 200, usd: 0.02 });
		const hyphen = makeCall("turn-index", "-", 5, 6, { input: 300, usd: 0.03 });
		const t1a = makeCall("turn-index", "t1", 4, 5, { input: 400, usd: 0.04 });
		const t1b = makeCall("turn-index", "t1", 8, 9, { input: 500, usd: 0.05 });
		const t2 = makeCall("turn-index", "t2", 2, 3, { input: 600, usd: 0.06 });
		const worker = makeCall("turn-index", "t1", 6, 7, { runId: "run-1", input: 700, usd: 0.07 });
		const runLinked = makeTelemetryRecord(
			"run.linked",
			{ runId: "run-1" },
			{ sessionId: "turn-index", turnId: "t1", agent: { role: "main", id: "turn-index" } },
			{ t: iso(6), mono: 600 },
		);
		const recordsOf = (...pairs: (typeof missing)[]) => pairs.flatMap(({ started, settled }) => [started, settled]);
		const baseRecords = [...recordsOf(missing, empty, hyphen, t1a, t1b, t2), runLinked];
		const runs = new Map([["run-1", journal(recordsOf(worker))]]);
		const sourceOf = (records: readonly TelemetryRecord[]) => sessionOf("turn-index", records, { runs });
		const s0 = sourceOf(baseRecords);
		function assertAttempts(
			session: SessionSource,
			filter: Parameters<typeof callsReport>[1],
			expected: (typeof missing)[],
			scope?: "lineage",
		) {
			deepStrictEqual(
				callsReport(session, filter, now, scope).calls.map((call) => call.attemptId),
				expected.map((pair) => pair.started.data.attemptId),
				JSON.stringify(filter),
			);
		}

		// matches() maps undefined -> "", so turnIds: [""] hits missing + "" (not "-"), while turnIds: ["-"] hits "-" alone.
		assertAttempts(s0, { turnIds: [""] }, [missing, empty]);
		assertAttempts(s0, { turnIds: ["-"] }, [hyphen]);
		// Multi and duplicate turnIds merge in byStart order without duplicating attempts; limit keeps newest.
		assertAttempts(s0, { turnIds: ["t1", "t2", "t1"] }, [t2, t1a, t1b]);
		assertAttempts(s0, { turnIds: ["t1", "t2", "t1"], limit: 2 }, [t1a, t1b]);
		strictEqual(callsReport(s0, { turnIds: [] }, now).matched, 0);
		strictEqual(callRecords(s0, { turnIds: [""] }).length, 4);
		// economyReport with roles: ["worker"] still includes referenced run attempts matching turnIds.
		strictEqual(economyReport(s0, {}, { roles: ["main", "worker"], turnIds: ["t1"] }).total.contributions, 3);
		// attemptInGroup("turn") maps undefined -> "-", so turn "-" hits missing + "-" (not ""), and @turns=- is empty.
		strictEqual(
			quantityOf(factRef({ scope: "own", owner: "turn-index", metric: "calls", group: { by: "turn", key: "-" } }), s0)
				?.display,
			"2",
		);
		strictEqual(turnsSum(s0, ["-"], "calls").display, "2");
		strictEqual(turnsSum(s0, [""], "calls").display, "1");
		deepStrictEqual(
			costReport(s0, "turn", now).groups.map((row) => [row.key, row.calls.display]),
			[
				["", "1"],
				["-", "2"],
				["t1", "3"],
				["t2", "1"],
			],
		);
		const firstToken = (by: "turn" | "turns", key: string) =>
			quantityOf(factRef({ scope: "session", owner: "turn-index", metric: "firstToken", group: { by, key } }), s0);
		deepStrictEqual(firstToken("turns", "-")?.fact, { kind: "unknown", reason: "not-observed" });
		strictEqual(firstToken("turn", "-")?.display, firstToken("turns", "t2,-")?.display);
		strictEqual(turnsSum(s0, ["t1", "t2"], "calls").display, "4");

		// extendAnalysis: settle before start, then late call.started moves startedAt earlier inside t1, plus late tool.settled.
		const outOfOrder = makeCall("turn-index", "t1", 1, 20, { input: 999, usd: 0.09 });
		const s1Records = [...baseRecords, outOfOrder.settled];
		const s1 = sourceOf(s1Records);
		continueSource(s1, s0);
		assertAttempts(s1, { turnIds: ["t1"] }, [t1a, t1b, outOfOrder]);
		const lateTool = makeTelemetryRecord(
			"tool.settled",
			{ tool: ToolNames.Read, outcome: "ok", durationMs: 15, resultBytes: 64 },
			{ ...t1b.started.ctx, callId: t1b.started.data.callId, attemptId: t1b.started.data.attemptId, toolCallId: "tc-1" },
			{ t: iso(21), mono: 2100 },
		);
		const s2Records = [...s1Records, outOfOrder.started, lateTool];
		const s2 = sourceOf(s2Records);
		continueSource(s2, s1);
		deepStrictEqual(
			callsReport(s2, { turnIds: ["t1"] }, now),
			callsReport(sourceOf(s2Records), { turnIds: ["t1"] }, now),
		);
		strictEqual(callsReport(s2, { turnIds: ["t1"] }, now).calls[0]?.attemptId, outOfOrder.started.data.attemptId);
		// Rebuild after a failed extend (truncated prefix) matches a cold read.
		const s3Records = s2Records.slice(2);
		const s3 = sourceOf(s3Records);
		continueSource(s3, s2);
		deepStrictEqual(callsReport(s3, { turnIds: [""] }, now), callsReport(sourceOf(s3Records), { turnIds: [""] }, now));

		// Fork lineage: parent owns pt-1, child adds ct-1 and a late call under pt-1, then extends and collides with parent tail.
		const pCall = makeCall("parent-s", "pt-1", 1, 2, { input: 120, usd: 0.01 });
		const cParentTurn = makeCall("child-s", "pt-1", 10, 11, { input: 130, usd: 0.02 });
		const cOwnTurn = makeCall("child-s", "ct-1", 12, 13, { input: 140, usd: 0.03 });
		const parent = { sessionId: "parent-s", turnId: "pt-1", at: iso(9), source: sessionOf("parent-s", recordsOf(pCall)) };
		const childOf = (records: readonly TelemetryRecord[]) => sessionOf("child-s", records, { parent });
		const child0 = childOf(recordsOf(cParentTurn));
		assertAttempts(child0, { turnIds: ["pt-1"] }, [pCall, cParentTurn], "lineage");
		const child1Records = recordsOf(cParentTurn, cOwnTurn);
		const child1 = childOf(child1Records);
		continueSource(child1, child0);
		deepStrictEqual(
			callsReport(child1, { turnIds: ["pt-1", "ct-1"] }, now, "lineage"),
			callsReport(childOf(child1Records), { turnIds: ["pt-1", "ct-1"] }, now, "lineage"),
		);
	});
});

describe("replay unsent call usage", () => {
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
});

describe("cache read unreported", () => {
	const sum = (measured: number, unknown: number) => ({
		measured: 0,
		estimated: 0,
		unknownCount: unknown,
		absentCount: 0,
		coverage: { measured, estimated: 0, unknown },
	});

	test("cache reads a provider left unreported are named as unmeasured, never as a miss", () => {
		strictEqual(
			unreportedCacheReadWords(sum(0, 24)),
			"no call reported a cache read (24 calls); reuse is unmeasured, not a miss",
		);
		strictEqual(
			unreportedCacheReadWords(sum(3, 1)),
			"1 of 4 calls reported no cache read; the cached share marks them ≥, or ~ where the server timed its uncached prefill",
		);
		strictEqual(unreportedCacheReadWords(sum(5, 0)), null);
		strictEqual(unreportedCacheReadWords({ kind: "measured", value: 0, source: "provider" }), null);
	});
});
