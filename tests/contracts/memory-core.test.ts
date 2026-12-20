// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual } from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, type TestContext } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { createTelemetryHub, telemetryHub } from "../../src/core/telemetry/hub.js";
import type { RuntimeNoticePayload } from "../../src/core/telemetry/live-events.js";
import { pancodeDataDir, pancodeStateDir } from "../../src/core/xdg.js";
import { foldProjection } from "../../src/domains/context/fold/pressure.js";
import type { BackgroundStepDecision, BackgroundStepFacts } from "../../src/domains/memory/background-budget.js";
import { decideBackgroundStep } from "../../src/domains/memory/background-budget.js";
import { createBackgroundMemoryRouting } from "../../src/domains/memory/background-route.js";
import { commandEvidenceRef, commandSegment, sourceEvidenceRef } from "../../src/domains/memory/command-evidence.js";
import { createFoldOffers } from "../../src/domains/memory/compaction/offers.js";
import { retainCompletedTask, retentionPath } from "../../src/domains/memory/completion-retention.js";
import { foldRecallUseRecords, type RecallUseEntry } from "../../src/domains/memory/delivery-ledger.js";
import { distillCluster, nextDistillCluster } from "../../src/domains/memory/distill.js";
import {
	forgetKey,
	forgetMemory,
	latestOperatorUndoable,
	MEMORY_DECISIONS_VERSION,
	type MemoryDecisionBy,
	memoryDecisionsPath,
	readMemoryDecisions,
	readMemoryTombstones,
	runMemoryHygiene,
	undoForget,
} from "../../src/domains/memory/forget.js";
import { createMemoryGuardian } from "../../src/domains/memory/guardian.js";
import {
	type ClaimReceipt,
	claimDemonstration,
	evaluateMemoryGate,
	recordClaimSession,
	recordMemoryObservations,
} from "../../src/domains/memory/guardian-gate.js";
import { createHistoryMiner } from "../../src/domains/memory/history-miner.js";
import type { HistoryReviewSlice } from "../../src/domains/memory/history-review.js";
import { completedLessonSource, createHistoryReviewSource } from "../../src/domains/memory/history-review.js";
import { createMemoryInterventionRegistration } from "../../src/domains/memory/intervention.js";
import { MemoryLessonFeedback } from "../../src/domains/memory/lesson-feedback.js";
import { writeAgentNote } from "../../src/domains/memory/notes.js";
import { pruneOrphanedObservations } from "../../src/domains/memory/observation-store.js";
import {
	approveMemoryRecord,
	canonicalMemoryRepositoryIdentity,
	memoryRecordEligible,
	rejectMemoryRecord,
} from "../../src/domains/memory/operations.js";
import { rememberOperatorStatement, resolveForgetCandidate } from "../../src/domains/memory/operator-statement.js";
import {
	claimCommand,
	claimFromEvidence,
	claimPathRefusal,
	memoryClaimKey,
	memoryRecordFromPromotion,
	memoryRevision,
	proposeMemoryPromotion,
} from "../../src/domains/memory/promotion.js";
import { createMemoryPromptReader, type MemoryPromptRequest } from "../../src/domains/memory/prompt-cache.js";
import {
	memoryRecordStanding,
	memorySectionDelta,
	renderMemoryPromptSection,
	selectMemoryForPrompt,
} from "../../src/domains/memory/prompt-section.js";
import {
	createMemoryRecallUseRegistration,
	demotedMemoryIds,
	MEMORY_DEMOTE_AFTER_UNUSED,
	readRecallUseLedger,
} from "../../src/domains/memory/recall-use.js";
import {
	entriesBeforeMemoryOff,
	MEMORY_OFF_ENTRY_TYPE,
	markMemoryOffRecording,
} from "../../src/domains/memory/recording-marker.js";
import { selectRelevantMemory } from "../../src/domains/memory/relevance.js";
import { MemoryRuntime } from "../../src/domains/memory/runtime.js";
import {
	insertMemoryRecordIfAbsent,
	loadMemoryRecords,
	memoryStorePath,
	readMemoryStoreSnapshot,
} from "../../src/domains/memory/store.js";
import type { TaskMemoryEntry } from "../../src/domains/memory/task-bank.js";
import { TaskMemoryBank } from "../../src/domains/memory/task-bank.js";
import { proposeInjectedTaskMemory } from "../../src/domains/memory/task-bank-promotion.js";
import { loadTaskBankSnapshot, saveTaskBankSnapshot } from "../../src/domains/memory/task-bank-store.js";
import type {
	TaskMemoryModelRequest,
	TaskMemoryModelResponse,
	TaskMemoryStepUsage,
} from "../../src/domains/memory/task-memory-policy.js";
import { runTaskMemoryPolicy } from "../../src/domains/memory/task-memory-policy.js";
import type { MemoryClaim, MemoryRecord } from "../../src/domains/memory/types.js";
import { validateMemoryRecord } from "../../src/domains/memory/validate.js";
import { resolveEffectivePricing } from "../../src/domains/providers/catalog.js";
import { releaseResidentColdRoutes } from "../../src/domains/providers/cold-route.js";
import { EMPTY_CAPABILITIES } from "../../src/domains/providers/index.js";
import anthropic from "../../src/domains/providers/runtimes/cloud/anthropic.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { quotaProviderIdForRuntime } from "../../src/domains/quota/registry.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import type { SessionEntry } from "../../src/domains/session/index.js";
import { filterEntriesToActivePath } from "../../src/domains/session/tree/active-path.js";
import { registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import { cwdHash } from "../../src/engine/session.js";
import { bindTaskMemoryLifecycle } from "../../src/entry/task-memory-lifecycle.js";
import { createBackgroundCallTracker } from "../../src/interactive/background-calls.js";
import { memoryRouteJson, redactForMemoryRoute } from "../../src/lib/secrets/memory-route.js";
import { createRedactionTally, headForRedaction, redactSecretsText } from "../../src/lib/secrets/redact.js";
import { RedactedStringProjection } from "../../src/lib/secrets/redaction.js";
import {
	DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT,
	RESOLVED_DISPATCH_PLAN_ARGUMENT,
} from "../../src/tools/dispatch-plan.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function messageEntry(turnId: string, role: string, payload: unknown): SessionEntry {
	return {
		kind: "message",
		turnId,
		parentTurnId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		role,
		payload,
	} as SessionEntry;
}

describe("memory guardian gate", () => {
	const roots: string[] = [];
	const VALIDATE = "node check.mjs --mode native";

	function scratch(): string {
		const root = mkdtempSync(join(tmpdir(), "pancode-memory-gate-"));
		roots.push(root);
		return root;
	}

	async function propose(dataDir: string, repo: string, kind: "knowledge" | "procedural", sessionId = "s1") {
		const bank = new TaskMemoryBank();
		const entry =
			kind === "knowledge"
				? bank.saveKnowledge(`Validate routing with \`${VALIDATE}\`.`)
				: bank.saveProcedural("build failed twice");
		const repository = canonicalMemoryRepositoryIdentity(repo);
		if (repository === null) throw new Error("scratch repository has no identity");
		const { record } = await proposeMemoryPromotion(
			dataDir,
			{
				kind: "task-bank-entry",
				sessionId,
				evidenceRefs: [`session:${sessionId}`, ...(kind === "knowledge" ? [commandEvidenceRef(VALIDATE)] : [])],
				entry,
			},
			{ scope: "repo", repository },
		);
		return { record, repository };
	}

	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it("approves a command lesson once two later sessions report it held, and it reaches the prompt", async () => {
		const dataDir = scratch();
		const { record, repository } = await propose(dataDir, scratch(), "knowledge");
		strictEqual(evaluateMemoryGate(record), "hold");
		const delivered = await recordMemoryObservations(dataDir, [
			{ memoryId: record.id, sessionId: "s1", kind: "delivered" },
			{ memoryId: record.id, sessionId: "s1", kind: "held" },
			{ memoryId: record.id, sessionId: "s2", kind: "held" },
		]);
		deepStrictEqual(delivered.approved, [], "the author's own verdict never counts");
		const held = await recordMemoryObservations(dataDir, [{ memoryId: record.id, sessionId: "s3", kind: "held" }]);
		deepStrictEqual(
			held.approved.map((item) => [item.id, item.approval?.by]),
			[[record.id, "guardian"]],
		);
		const selected = selectMemoryForPrompt(await loadMemoryRecords(dataDir), { activeRepository: repository });
		deepStrictEqual(
			selected.map((item) => item.id),
			[record.id],
		);
	});

	it("keeps a procedural proposal pending however many sessions hold, and concurrent observations all persist", async () => {
		const dataDir = scratch();
		const repo = scratch();
		const { record } = await propose(dataDir, repo, "procedural");
		const second = await propose(dataDir, repo, "procedural", "s2");
		// The record id carries the session, so a second session cannot corroborate the first record.
		strictEqual(second.record.id === record.id, false);
		const outcomes = await Promise.all(
			Array.from({ length: 12 }, (_, index) =>
				recordMemoryObservations(dataDir, [{ memoryId: record.id, sessionId: `s${index}`, kind: "held" }]),
			),
		);
		deepStrictEqual(
			outcomes.flatMap((outcome) => outcome.approved),
			[],
		);
		const stored = (await loadMemoryRecords(dataDir)).find((item) => item.id === record.id);
		strictEqual(stored?.observations?.length, 12);
		strictEqual(stored?.approved, false);
	});

	it("demotes its own approval on a later contradiction and leaves operator decisions alone", async () => {
		const dataDir = scratch();
		const repo = scratch();
		const { record, repository } = await propose(dataDir, repo, "knowledge");
		await recordMemoryObservations(
			dataDir,
			[
				{ memoryId: record.id, sessionId: "s2", kind: "held" },
				{ memoryId: record.id, sessionId: "s3", kind: "held" },
			],
			new Date("2026-10-04T00:00:00Z"),
		);
		const demoted = await recordMemoryObservations(
			dataDir,
			[{ memoryId: record.id, sessionId: "s4", kind: "contradicted" }],
			new Date("2026-10-05T00:00:00Z"),
		);
		deepStrictEqual(
			demoted.demoted.map((item) => item.id),
			[record.id],
		);
		strictEqual(selectMemoryForPrompt(await loadMemoryRecords(dataDir), { activeRepository: repository }).length, 0);

		await approveMemoryRecord(dataDir, record.id, new Date("2026-10-06T00:00:00Z"));
		const after = await recordMemoryObservations(
			dataDir,
			[{ memoryId: record.id, sessionId: "s5", kind: "contradicted" }],
			new Date("2026-10-07T00:00:00Z"),
		);
		deepStrictEqual(after.demoted, []);
		strictEqual((await loadMemoryRecords(dataDir))[0]?.approved, true);
	});

	it("refuses an approved record that does not name its approver", () => {
		const record = {
			id: "mem-00000000000000c1",
			scope: "global",
			key: "unstamped",
			lesson: "An approved lesson.",
			evidenceRefs: ["session:s1"],
			appliesWhen: [],
			avoidWhen: [],
			confidence: 1,
			createdAt: "2026-10-01T00:00:00.000Z",
			approved: true,
		};
		const refused = validateMemoryRecord(record);
		ok(!refused.valid && refused.issues.some((issue) => issue.path === "$.approval"));
		ok(validateMemoryRecord({ ...record, approval: { by: "operator", at: "2026-10-01T00:00:00.000Z" } }).valid);
	});

	it("files one record per claim and promotes it on two non-author demonstrations of one revision (card D)", async () => {
		const dataDir = scratch();
		const repo = realpathSync(scratch());
		writeFileSync(join(repo, "fixture.mjs"), "process.exit(0);\n");
		const checkout = (branch: string) => {
			mkdirSync(join(repo, ".git", "refs", "heads"), { recursive: true });
			writeFileSync(join(repo, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
			writeFileSync(join(repo, ".git", "refs", "heads", branch), `${branch === "a" ? "a" : "b"}${"0".repeat(39)}\n`);
		};
		checkout("a");
		const run = (mode: string) => `node fixture.mjs --mode ${mode}`;
		const pattern = (command: string, scratchParameter?: number) => {
			const segment = commandSegment(command, repo);
			const claimed = segment === null ? null : claimCommand(segment, scratchParameter);
			if (claimed === null) throw new Error(`no claim for ${command}`);
			return claimed;
		};
		const session = (sessionId: string, claim: MemoryClaim, receipts: ClaimReceipt[], extra = {}) =>
			recordClaimSession(dataDir, {
				sessionId,
				cwd: repo,
				lesson:
					claim.kind === "fix"
						? `When \`${claim.failed.argv.join(" ")}\` fails, run \`${claim.fixed.argv.join(" ")}\`.`
						: `Use \`${claim.kind === "command" ? claim.command.argv.join(" ") : ""}\` here.`,
				claim,
				receipts,
				...extra,
			});
		const passed = (mode: string) => ({ command: run(mode), ok: true });
		const failed = (mode: string) => ({ command: run(mode), ok: false });

		// Seeded receipts, no capture: three sessions demonstrate one fix claim and leave one record.
		const fix: MemoryClaim = { kind: "fix", failed: pattern(run("legacy")), fixed: pattern(run("strict")) };
		const pair = [failed("legacy"), passed("strict")];
		const first = await session("s1", fix, pair);
		strictEqual(first.created, true);
		strictEqual(
			(await session("s2", fix, [failed("legacy"), passed("other")])).verdict,
			null,
			"an unrelated later success on the same subject is not a demonstration",
		);
		strictEqual((await session("s2", fix, [passed("strict")])).verdict, null, "the fixed pattern alone is not the pair");
		strictEqual((await session("s2", fix, pair, { prompted: true })).gate, "hold", "one non-author demonstration");
		const third = await session("s3", fix, pair);
		strictEqual(third.gate, "approve", "a prompted fix demonstration counts: both halves were observed");
		strictEqual(third.record?.id, first.record?.id);
		deepStrictEqual(
			third.record?.observations?.map((item) => [item.sessionId, item.branch, item.head?.slice(0, 1)]),
			[
				["s1", "a", "a"],
				["s2", "a", "a"],
				["s3", "a", "a"],
			],
		);

		// D-R fork: task A keeps `strict` on branch a, task B keeps `compat` on branch b. One subject, two claims.
		const strict: MemoryClaim = { kind: "command", command: pattern(run("strict")) };
		const compat: MemoryClaim = { kind: "command", command: pattern(run("compat")) };
		const strictNote = await session("s4", strict, [passed("strict")]);
		for (const sessionId of ["s5", "s6"])
			strictEqual((await session(sessionId, strict, [passed("strict")], { prompted: true })).gate, "hold");
		checkout("b");
		for (const sessionId of ["s7", "s8", "s9"]) await session(sessionId, compat, [passed("compat")]);
		strictEqual(claimDemonstration(strict, [passed("compat")], repo), null, "a compat success says nothing of strict");
		const fork = await loadMemoryRecords(dataDir);
		strictEqual(fork.length, 3, "opposing facts are not merged");
		const stored = (id: string | undefined) => fork.find((item) => item.id === id);
		strictEqual(stored(strictNote.record?.id)?.approved, false, "prompted successes of a plain command do not promote");
		strictEqual(fork.filter((item) => item.approved).length, 2);

		// Evidence changed after the first confirmation is a new revision, and the count starts again.
		const entry = (quote?: string) =>
			new TaskMemoryBank().saveKnowledge(`Check the fixture with \`${run("check")}\`.`, {
				durable: true,
				evidenceCommand: run("check"),
				...(quote ? { evidenceSource: { path: "fixture.mjs", quote } } : {}),
			});
		const file = async (sessionId: string, quote?: string) => {
			const item = entry(quote);
			return (
				await proposeInjectedTaskMemory(dataDir, {
					sessionId,
					cwd: repo,
					entries: [item],
					observation: "held",
					commandVerified: new Set([item.id]),
				})
			).records[0];
		};
		const t1 = await file("t1");
		await file("t2");
		strictEqual((await file("t3", "process.exit(0);"))?.id, t1?.id, "one claim, a second revision");
		strictEqual((await file("t4", "process.exit(0);"))?.approved, false, "t2 confirmed the earlier revision");
		const revised = await file("t5", "process.exit(0);");
		strictEqual(revised?.approved, true);
		strictEqual(revised?.revisions?.length, 2);

		// A contradiction outlives 33 later deliveries and 33 later verdicts.
		const compatId = fork.find((item) => item.approved && item.claim?.kind === "command")?.id ?? "";
		const contradiction = await recordMemoryObservations(
			dataDir,
			[{ memoryId: compatId, sessionId: "x", kind: "contradicted" }],
			new Date("2099-01-01T00:00:00.000Z"),
		);
		strictEqual(contradiction.demoted.length, 1);
		for (let index = 0; index < 33; index++)
			await recordMemoryObservations(dataDir, [
				{ memoryId: compatId, sessionId: `d${index}`, kind: "delivered" },
				{ memoryId: compatId, sessionId: `d${index}`, kind: "held" },
			]);
		const survived = (await loadMemoryRecords(dataDir)).find((item) => item.id === compatId);
		strictEqual(survived?.deliveredCount, 33);
		strictEqual(survived?.observations?.length, 32);
		strictEqual(survived?.observations?.filter((item) => item.kind === "contradicted").length, 1);

		// A note binds no path outside its checkout, except a declared scratch parameter.
		const out = `node fixture.mjs --out ${join(tmpdir(), "elsewhere", "out.txt")}`;
		await rejects(session("s10", { kind: "command", command: pattern(out) }, []), /outside its repository/u);
		strictEqual(claimPathRefusal({ kind: "command", command: pattern(out, 3) }, repo), null);

		// The store reads one shape: another envelope version is refused, and a record in an older shape is set aside and
		// dropped by the next write.
		const legacyDir = scratch();
		const legacy: MemoryRecord = {
			id: "mem-00000000000000a1",
			scope: "repo",
			key: "legacy",
			lesson: `Run \`${VALIDATE}\`.`,
			evidenceRefs: [commandEvidenceRef(VALIDATE)],
			appliesWhen: [],
			avoidWhen: [],
			confidence: 0.6,
			createdAt: "2026-10-01T00:00:00.000Z",
			approved: false,
			repository: { kind: "canonical-path", key: repo },
		};
		const at = "2026-10-02T00:00:00.000Z";
		const oldShapes = [
			{
				...legacy,
				id: "mem-00000000000000a2",
				key: "delivered",
				observations: [{ at, sessionId: "l0", kind: "delivered" }],
			},
			{ ...legacy, id: "mem-00000000000000a3", key: "unscoped", observations: [{ at, sessionId: "l5", kind: "held" }] },
		];
		const legacyPath = join(legacyDir, "memory", "records.json");
		mkdirSync(join(legacyDir, "memory"), { recursive: true });
		writeFileSync(legacyPath, JSON.stringify({ version: 1, records: [legacy] }));
		await rejects(loadMemoryRecords(legacyDir), /\$\.version: expected 2/u);
		writeFileSync(legacyPath, JSON.stringify({ version: 2, records: [legacy, ...oldShapes] }));
		deepStrictEqual(
			(await loadMemoryRecords(legacyDir)).map((item) => item.id),
			[legacy.id],
		);
		await recordMemoryObservations(legacyDir, [{ memoryId: legacy.id, sessionId: "l9", kind: "held" }]);
		const written = JSON.parse(readFileSync(legacyPath, "utf8"));
		deepStrictEqual(
			written.records.map((item: { id: string }) => item.id),
			[legacy.id],
			"the next write drops every record in an old shape",
		);

		// At capacity: every operator decision and lesson stays, a note with no evidence goes before an older one with it.
		const fullDir = scratch();
		const note = (index: number, patch: Partial<MemoryRecord>): MemoryRecord => ({
			...legacy,
			id: `mem-${index.toString(16).padStart(16, "0")}`,
			key: `note-${index}`,
			observations: [],
			...patch,
		});
		const recent = "2026-11-01T00:00:00.000Z";
		const decided = [
			note(1, { approved: true, approval: { by: "operator", at: "2026-01-01T00:00:00.000Z" } }),
			note(2, { approved: true, approval: { by: "operator", at: recent } }),
			note(3, { approved: true, approval: { by: "guardian", at: recent } }),
		];
		const notes = Array.from({ length: 497 }, (_, index) =>
			note(index + 4, index === 0 ? { evidenceRefs: ["session:a"], createdAt: recent } : {}),
		);
		mkdirSync(join(fullDir, "memory"), { recursive: true });
		writeFileSync(
			join(fullDir, "memory", "records.json"),
			JSON.stringify({ version: 2, records: [...decided, ...notes] }),
		);
		await insertMemoryRecordIfAbsent(fullDir, note(999, {}));
		const kept = new Set((await loadMemoryRecords(fullDir)).map((item) => item.id));
		strictEqual(kept.size, 500);
		ok(decided.every((item) => kept.has(item.id)));
		strictEqual(kept.has(notes[0]?.id ?? ""), false, "the note with no evidence goes first");

		// Under D4, rejecting drops the record with a tombstone; an automatic path cannot re-capture it,
		// and a rejected command still blocks every other claim on it. Observations still accrue on approved records.
		const strictId = strictNote.record?.id ?? "";
		await rejectMemoryRecord(dataDir, strictId);
		const current = async (id: string) => (await loadMemoryRecords(dataDir)).find((item) => item.id === id);
		strictEqual(await current(strictId), undefined, "reject drops the record from records.json");
		const recaptured = await session("s20", strict, [passed("strict")]);
		strictEqual(recaptured.record, null, "a receipt session cannot re-capture a rejected claim");
		ok(recaptured.refused !== undefined, "tombstone refusal names why");
		const decision = (record: MemoryRecord | undefined) =>
			JSON.stringify([
				record?.lesson,
				record?.evidenceRefs,
				record?.claim,
				record?.revisions,
				record?.approved,
				record?.approval,
			]);
		const approvedId = fork.find((item) => item.claim?.kind === "fix")?.id ?? "";
		await approveMemoryRecord(dataDir, approvedId);
		const approvedBefore = await current(approvedId);
		await recordMemoryObservations(
			dataDir,
			[
				{ memoryId: approvedId, sessionId: "s21", kind: "delivered" },
				{ memoryId: approvedId, sessionId: "s21", kind: "held", prompted: true },
				{ memoryId: approvedId, sessionId: "s22", kind: "delivered" },
				{ memoryId: approvedId, sessionId: "s22", kind: "contradicted" },
			],
			new Date("2099-06-01T00:00:00.000Z"),
		);
		const approvedAfter = await current(approvedId);
		strictEqual(decision(approvedAfter), decision(approvedBefore), "text and decision are byte-identical");
		strictEqual(approvedAfter?.deliveredCount, (approvedBefore?.deliveredCount ?? 0) + 2);
		deepStrictEqual(
			approvedAfter?.observations?.slice(-2).map((item) => [item.sessionId, item.kind]),
			[
				["s21", "held"],
				["s22", "contradicted"],
			],
		);
		ok((approvedAfter?.lastVerifiedAt ?? "") > (approvedBefore?.lastVerifiedAt ?? ""), "a held re-verifies it");
		const otherFix: MemoryClaim = { kind: "fix", failed: pattern(run("old")), fixed: pattern(run("strict")) };
		const otherPair = [failed("old"), passed("strict")];
		for (const sessionId of ["s22", "s23"]) await session(sessionId, otherFix, otherPair);
		strictEqual(
			(await session("s24", otherFix, otherPair)).gate,
			"hold",
			"a rejected command is not promoted under another claim",
		);

		// A declared scratch parameter is one claim whatever scratch path each session used.
		const scratchRun = (dir: string) => `node fixture.mjs --out ${join(tmpdir(), dir, "out.txt")}`;
		const parametric = (dir: string): MemoryClaim => ({ kind: "command", command: pattern(scratchRun(dir), 3) });
		const roots = { scratchRoots: [tmpdir()] };
		const run1 = await session("s25", parametric("run-1"), [{ command: scratchRun("run-1"), ok: true }], roots);
		const run2 = await session("s26", parametric("run-2"), [{ command: scratchRun("run-2"), ok: true }], roots);
		strictEqual(run2.created, false);
		strictEqual(run2.record?.id, run1.record?.id);

		// `cd <root> && <command>` is the same claim as `<command>`, as evidence identity says: the claim built from a text-hash
		// ref of the chain names the command it runs.
		const quoted = (command: string, ref: string): MemoryRecord => {
			const lesson = `Run \`${command}\`.`;
			const claim = claimFromEvidence(lesson, [ref], repo);
			return note(990, {
				lesson,
				evidenceRefs: [ref],
				repository: { kind: "canonical-path", key: repo },
				...(claim !== null ? { claim } : {}),
			});
		};
		const chained = `cd ${repo} && ${run("check")}`;
		const plainKey = memoryClaimKey(quoted(run("check"), commandEvidenceRef(run("check"))));
		ok(plainKey);
		strictEqual(memoryClaimKey(quoted(chained, commandEvidenceRef(chained))), plainKey);

		// Procedural entries and handoff snapshots wait for the operator however many sessions hold them.
		const repository = canonicalMemoryRepositoryIdentity(repo);
		if (repository === null) throw new Error("no repository identity");
		for (const kind of ["procedural", "handoff"] as const) {
			const { record } = await proposeMemoryPromotion(
				dataDir,
				{
					kind: kind === "handoff" ? "handoff-snapshot" : "task-bank-entry",
					sessionId: `${kind}-author`,
					evidenceRefs: [`session:${kind}-author`, commandEvidenceRef(run(kind))],
					entry:
						kind === "handoff"
							? new TaskMemoryBank().saveKnowledge(`Resume with \`${run(kind)}\`.`)
							: new TaskMemoryBank().saveProcedural(`Retried with \`${run(kind)}\`.`),
				},
				{ scope: "repo", repository },
			);
			const outcome = await recordMemoryObservations(dataDir, [
				{ memoryId: record.id, sessionId: `${kind}-2`, kind: "held" },
				{ memoryId: record.id, sessionId: `${kind}-3`, kind: "held" },
			]);
			deepStrictEqual(outcome.approved, [], kind);
		}
	});

	it("round-trips a parked bank with its entry ids", () => {
		const stateDir = scratch();
		const bank = new TaskMemoryBank();
		bank.updateStatus("mapping the call chain");
		const kept = bank.saveKnowledge("placement.ts picks the target");
		strictEqual(saveTaskBankSnapshot(stateDir, "session-1", bank.snapshot()), true);
		const restored = new TaskMemoryBank();
		const snapshot = loadTaskBankSnapshot(stateDir, "session-1");
		if (snapshot === null) throw new Error("snapshot did not load");
		restored.restore(snapshot);
		deepStrictEqual(restored.snapshot(), bank.snapshot());
		strictEqual(restored.saveKnowledge("a new fact").id === kept.id, false);
		strictEqual(loadTaskBankSnapshot(stateDir, "../escape"), null);
		// A bank emptied by branch navigation retires the older snapshot instead of leaving it to be resumed.
		strictEqual(saveTaskBankSnapshot(stateDir, "session-1", new TaskMemoryBank().snapshot()), false);
		strictEqual(loadTaskBankSnapshot(stateDir, "session-1"), null);
	});

	it("decides a background step from what its route costs", () => {
		const nowMs = Date.parse("2026-10-06T12:00:00.000Z");
		const resetsAt = "2026-10-08T00:00:00.000Z";
		const metered = {
			pricedBy: "connection-rates",
			rates: { input: 3, output: 15 },
			runtime: { auth: "api-key", tier: "cloud" },
			quotaProviderId: null,
		} as const;
		const quota = {
			pricedBy: "catalog",
			rates: { input: 3, output: 15 },
			runtime: { auth: "oauth", tier: "cloud" },
			quotaProviderId: "codex",
		} as const;
		const local = {
			pricedBy: "free",
			rates: { input: 0, output: 0 },
			runtime: { auth: "api-key", tier: "local-native" },
			quotaProviderId: null,
		} as const;
		const unpriced = {
			pricedBy: "none",
			rates: null,
			runtime: { auth: "api-key", tier: "protocol" },
			quotaProviderId: null,
		} as const;
		const copilot = {
			pricedBy: "none",
			rates: null,
			runtime: { auth: "none", tier: "subscription" },
			quotaProviderId: quotaProviderIdForRuntime("copilot-sdk"),
		} as const;
		const copilotAllUnlimited = {
			snapshot: {
				providerId: "copilot",
				displayName: "GitHub Copilot",
				status: "ok" as const,
				plan: null,
				windows: [],
				credits: { display: "Premium: unlimited (authoritative)", usedPct: null },
				fetchedAt: "2026-10-06T11:58:00.000Z",
			},
			stale: false,
			retryUntil: null,
		};
		const window = (usedPct: number) => ({
			snapshot: {
				providerId: "codex",
				displayName: "Codex",
				status: "ok" as const,
				windows: [{ key: "weekly", label: "Weekly", usedPct, resetsAt }],
				fetchedAt: "2026-10-06T11:58:00.000Z",
			},
			stale: false,
			retryUntil: null,
		});
		// 10k prompt tokens and 2k output: $0.06 at $3/$15 per million, and 10 s
		// prefill plus 40 s generation at 1,000 and 50 tokens per second.
		const base: BackgroundStepFacts = {
			route: metered,
			inputTokens: 10_000,
			maxOutputTokens: 2_000,
			timeoutCapMs: 60_000,
			nowMs,
			session: { spendUsd: 1, ceilingUsd: 5 },
			quota: null,
			endpoint: { occupied: 0, admissionLimit: 1, prefillTokensPerSecond: null, generationTokensPerSecond: null },
		};
		const measured = { occupied: 0, admissionLimit: 1, prefillTokensPerSecond: 1_000 };
		const overShare = {
			share: 0.15,
			automatic: true,
			automaticCalls: 5,
			sideOutputTokens: 5000,
			mainOutputTokens: 1000,
			premium: null,
		};
		const haiku = {
			...metered,
			...resolveEffectivePricing({ id: "api", runtime: "anthropic" }, anthropic, "claude-haiku-5-5"),
		};
		const cases: ReadonlyArray<[string, Partial<BackgroundStepFacts>, BackgroundStepDecision]> = [
			["metered under the ceiling", {}, { admit: true, kind: "metered", timeoutMs: 60_000 }],
			[
				"metered whose projected cost reaches the ceiling",
				{ session: { spendUsd: 4.95, ceilingUsd: 5 } },
				{ admit: false, kind: "metered", reason: "cost_ceiling" },
			],
			[
				"metered with no ceiling",
				{ session: { spendUsd: 400, ceilingUsd: 0 } },
				{ admit: true, kind: "metered", timeoutMs: 60_000 },
			],
			["quota below warning", { route: quota, quota: window(79) }, { admit: true, kind: "quota", timeoutMs: 60_000 }],
			[
				"catalog prompt at the tier threshold",
				{ route: haiku, inputTokens: 100_000, session: { spendUsd: 1, ceilingUsd: 1.02 } },
				{ admit: true, kind: "metered", timeoutMs: 60_000 },
			],
			[
				"catalog prompt above the tier threshold",
				{ route: haiku, inputTokens: 100_001, session: { spendUsd: 1, ceilingUsd: 1.02 } },
				{ admit: false, kind: "metered", reason: "cost_ceiling" },
			],
			[
				"quota at warning",
				{ route: quota, quota: window(80) },
				{ admit: false, kind: "quota", reason: "quota_window", resumeAt: resetsAt },
			],
			[
				"quota in a 429 retry window",
				{ route: quota, quota: { ...window(10), retryUntil: "2026-10-06T12:05:00.000Z" } },
				{ admit: false, kind: "quota", reason: "quota_retry", resumeAt: "2026-10-06T12:05:00.000Z" },
			],
			[
				"quota with a stale reading",
				{ route: quota, quota: { ...window(99), stale: true } },
				{ admit: false, kind: "quota", reason: "quota_unknown" },
			],
			["quota unknown", { route: quota }, { admit: false, kind: "quota", reason: "quota_unknown" }],
			[
				"quota error",
				{ route: quota, quota: { ...window(10), snapshot: { ...window(10).snapshot, status: "error" } } },
				{ admit: false, kind: "quota", reason: "quota_unknown" },
			],
			[
				"quota no windows",
				{ route: quota, quota: { ...window(10), snapshot: { ...window(10).snapshot, windows: [] } } },
				{ admit: false, kind: "quota", reason: "quota_unknown" },
			],
			[
				"quota expired",
				{
					route: quota,
					quota: {
						...window(99),
						snapshot: {
							...window(99).snapshot,
							windows: [{ key: "weekly", label: "Weekly", usedPct: 99, resetsAt: new Date(nowMs - 1).toISOString() }],
						},
					},
				},
				{ admit: false, kind: "quota", reason: "quota_unknown" },
			],
			["local without a measurement", { route: local }, { admit: true, kind: "free", timeoutMs: 60_000 }],
			[
				"local with a measurement",
				{ route: local, endpoint: { ...measured, generationTokensPerSecond: 50 } },
				{ admit: true, kind: "free", timeoutMs: 50_000 },
			],
			[
				"local too slow to finish inside the cap",
				{ route: local, endpoint: { ...measured, generationTokensPerSecond: 20 } },
				{ admit: false, kind: "free", reason: "time_budget" },
			],
			[
				"local endpoint with no free slot",
				{ route: local, endpoint: { ...measured, occupied: 1, generationTokensPerSecond: 50 } },
				{ admit: false, kind: "free", reason: "endpoint_busy" },
			],
			[
				"unpriced proxy",
				{ route: unpriced, session: { spendUsd: 400, ceilingUsd: 5 } },
				{ admit: true, kind: "unpriced", timeoutMs: 60_000 },
			],
			[
				"copilot-sdk keeps v085 unpriced admission when unpolled",
				{ route: copilot, quota: null },
				{ admit: true, kind: "unpriced", timeoutMs: 60_000 },
			],
			[
				"copilot-sdk keeps v085 unpriced admission on an all-unlimited seat",
				{ route: copilot, quota: copilotAllUnlimited },
				{ admit: true, kind: "unpriced", timeoutMs: 60_000 },
			],
			[
				"copilot-sdk ignores catalog rates and cost ceiling",
				{
					route: { ...copilot, pricedBy: "catalog", rates: { input: 3, output: 15 } },
					session: { spendUsd: 500, ceilingUsd: 5 },
					quota: null,
				},
				{ admit: true, kind: "unpriced", timeoutMs: 60_000 },
			],
			[
				"declared recurring subscription pool ignores cost ceiling and sideShare",
				{
					route: {
						...metered,
						funding: {
							status: "declared",
							poolId: "seat",
							pool: { scheme: "declared", fee: { amount: 20, currency: "USD", period: "month" } },
						},
					},
					session: { spendUsd: 500, ceilingUsd: 5 },
					sideShare: overShare,
				},
				{ admit: true, kind: "unpriced", timeoutMs: 60_000 },
			],
			[
				"declared local funding pool classifies as free and ignores cost ceiling and sideShare",
				{
					route: {
						...metered,
						funding: {
							status: "declared",
							poolId: "rig",
							pool: { scheme: "declared", local: { activeWatts: 300 } },
						},
					},
					session: { spendUsd: 500, ceilingUsd: 5 },
					sideShare: overShare,
				},
				{ admit: true, kind: "free", timeoutMs: 60_000 },
			],
			[
				"subscription quota route ignores sideShare governor",
				{ route: quota, quota: window(10), sideShare: overShare },
				{ admit: true, kind: "quota", timeoutMs: 60_000 },
			],
			[
				"pay-per-token metered route enforces sideShare governor",
				{ route: metered, sideShare: overShare },
				{ admit: false, kind: "metered", reason: "side_share" },
			],
		];
		for (const [label, facts, expected] of cases) {
			deepStrictEqual(decideBackgroundStep({ ...base, ...facts }), expected, label);
		}
	});
});

describe("memory observations", () => {
	it("admits a smaller compaction offer only when it fits the summarizer", () => {
		const memory = (raw: unknown) => {
			const result = validateSettings({ version: 2, context: { memory: raw } });
			deepStrictEqual(result.issues, []);
			return result.settings.context.memory.surfaces.observe;
		};
		strictEqual(DEFAULT_SETTINGS.context.memory.surfaces.observe, "off", "the default stays off");
		strictEqual(memory({ surfaces: { observe: "on" } }), "on");

		// The projection names the planner's path: live only when its live-prefix request is available.
		const fold = {
			pressure: 0.79,
			livePrefix: true as boolean | undefined,
			auto: true,
			runtimeId: "anthropic",
			trigger: 0.8,
		};
		const planner = {
			inspectLiveBudget: () =>
				({
					status: "available",
					capability: "native",
					view: {
						historical: false,
						inputTokens: fold.pressure * 100_000,
						effectiveWindow: 100_000,
						runtimeId: fold.runtimeId,
					},
					...(fold.livePrefix === undefined ? {} : { livePrefixSummary: () => fold.livePrefix }),
				}) as never,
			contextLedger: () => ({ compactionAuto: fold.auto, compactionThreshold: fold.trigger }),
		};
		strictEqual(foldProjection(planner, {})?.path, "live");
		fold.livePrefix = false;
		strictEqual(
			foldProjection(planner, {})?.path,
			"portable",
			"the chat route without a live-prefix request is portable",
		);
		fold.livePrefix = undefined;
		strictEqual(foldProjection(planner, {})?.path, "portable");
		fold.runtimeId = "openai-codex";
		strictEqual(foldProjection(planner, { provider: "native" })?.path, "native");
		fold.runtimeId = "anthropic";
		fold.auto = false;
		strictEqual(foldProjection(planner, {})?.path, "none");
		fold.auto = true;
		strictEqual(
			foldProjection({ ...planner, inspectLiveBudget: () => ({ status: "unavailable", reason: "x" }) }, {}),
			null,
		);

		const runtime = new MemoryRuntime();
		const registration = runtime.createIntervention({});
		const fitDeclines: Array<[unknown, string | null | undefined]> = [];
		const stopObs = telemetryHub().subscribe("memory.observation_recorded", (p, ctx) => {
			if (p.event === "offer-declined" && ctx?.sessionId === "sess-offer")
				fitDeclines.push([p.facts.reason, ctx.sessionId]);
		});
		try {
			const fitSlice = [messageEntry("f1", "assistant", { text: "detail ".repeat(8000), stopReason: "stop" })];
			const runFit = (text: string) => {
				const f = { memoryOffer: null as unknown, usage: null as unknown };
				const input = {
					entries: fitSlice,
					model: { contextWindow: 100_000, api: "copilot-sdk" },
					telemetry: { origin: { id: "sess-offer" } },
					offerMemory: () => ({ text, isCurrent: () => true, receipt: {} }),
				};
				const out = createFoldOffers(
					{
						input,
						entries: fitSlice,
						systemPrompt: "s",
						skeletons: new Map(),
						maxTokens: 128_000,
						summaryRoom: 6764,
						firstKept: null,
					} as never,
					f as never,
				).represent(fitSlice, fitSlice, [], false);
				return [f.memoryOffer !== null, out] as const;
			};
			const [accepted, out] = runFit("compact note");
			ok(accepted && out.includes("compact note"));
			strictEqual(runFit("oversized ".repeat(22_000))[0], false);
			deepStrictEqual(fitDeclines, [["no-fit", "sess-offer"]]);
			// C-32: a final settlement with nothing decided journals no reminder-outcomes row.
			const recorded: string[] = [];
			const stop = telemetryHub().subscribe("memory.observation_recorded", (payload) => {
				recorded.push(payload.event);
			});
			registration.reset();
			stop();
			deepStrictEqual(
				recorded.filter((event) => event === "reminder-outcomes"),
				[],
			);
		} finally {
			stopObs();
			runtime.dispose();
		}
	});

	it("the daily sweep removes the observations of deleted sessions only, and nothing when sessions cannot be listed (C-35)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "memory-observation-orphans-"));
		try {
			const observations = join(dir, "memory", "observations");
			mkdirSync(join(dir, "sessions", "project", "kept"), { recursive: true });
			for (const id of ["kept", "gone"]) {
				mkdirSync(join(observations, id), { recursive: true });
				writeFileSync(join(observations, id, "batch.json"), "{}");
			}
			// A sweep stopped while it lists the sessions has no full index, so nothing goes.
			let looks = 0;
			strictEqual(await pruneOrphanedObservations(dir, () => ++looks > 1), 0);
			deepStrictEqual(readdirSync(observations).sort(), ["gone", "kept"]);
			// A workspace that cannot be listed may hold any candidate's session: nothing goes.
			const locked = join(dir, "sessions", "locked");
			mkdirSync(join(locked, "hidden"), { recursive: true });
			mkdirSync(join(observations, "hidden"), { recursive: true });
			chmodSync(locked, 0o000);
			try {
				strictEqual(await pruneOrphanedObservations(dir), 0);
			} finally {
				chmodSync(locked, 0o700);
			}
			deepStrictEqual(readdirSync(observations).sort(), ["gone", "hidden", "kept"]);
			strictEqual(await pruneOrphanedObservations(dir), 1);
			deepStrictEqual(readdirSync(observations).sort(), ["hidden", "kept"], "a recorded session keeps its observations");
			rmSync(join(dir, "sessions"), { recursive: true });
			strictEqual(await pruneOrphanedObservations(dir), 0);
			deepStrictEqual(readdirSync(observations).sort(), ["hidden", "kept"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("memory off marker", () => {
	const base = { parentTurnId: null, timestamp: "2026-01-01T00:00:00.000Z" };
	const task = (id: string): Record<string, unknown>[] => [
		{ ...base, kind: "message", turnId: `${id}-u`, role: "user", payload: { text: `task ${id}` } },
		{
			...base,
			kind: "message",
			turnId: `${id}-c`,
			role: "tool_call",
			payload: { toolCallId: id, name: "bash", args: { command: `node scripts/${id}.mjs` } },
		},
		{
			...base,
			kind: "message",
			turnId: `${id}-r`,
			role: "tool_result",
			payload: {
				toolCallId: id,
				outcome: "ok",
				result: { content: [{ type: "text", text: "done" }], details: { kind: "ok", outcome: "success", exitCode: 0 } },
			},
		},
		{ ...base, kind: "message", turnId: `${id}-a`, role: "assistant", payload: { text: "done", stopReason: "stop" } },
	];
	const marker = { ...base, kind: "custom", turnId: "off", customType: MEMORY_OFF_ENTRY_TYPE, data: {} };

	it("retention reads only what was recorded before memory went off", () => {
		const midway = [...task("before"), marker, ...task("after")] as unknown as SessionEntry[];
		const source = completedLessonSource(midway, "/repo");
		ok(source);
		match(source.text, /node scripts\/before\.mjs/);
		strictEqual(source.text.includes("after"), false);
		strictEqual(completedLessonSource([marker, ...task("after")] as unknown as SessionEntry[], "/repo"), null);
	});

	it("history review stops at the marker, and a ledger with no marker stays reviewable", async () => {
		const env = await isolatePancodeEnv("pancode-memory-off-marker-");
		try {
			const cwd = join(env.dir, "project");
			mkdirSync(join(cwd, ".git"), { recursive: true });
			const root = realpathSync(cwd);
			const write = (id: string, entries: unknown[]) => {
				const dir = join(pancodeStateDir(), "sessions", cwdHash(root), id);
				mkdirSync(dir, { recursive: true });
				writeFileSync(
					join(dir, "meta.json"),
					JSON.stringify({
						id,
						cwd: root,
						cwdHash: cwdHash(root),
						createdAt: base.timestamp,
						endedAt: base.timestamp,
						lookback: {
							eligibility: "opted-in",
							confirmedAtClose: true,
							flowRestricted: false,
							origin: "operator-tui",
						},
					}),
				);
				writeFileSync(join(dir, "current.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			};
			const request = { horizonMs: Number.POSITIVE_INFINITY, maxChars: 4000, maxReadBytes: 1 << 20 };
			write("off", [marker, ...task("offtext")]);
			const source = () => createHistoryReviewSource({ stateDir: pancodeStateDir(), cwd: root, currentSessionId: null });
			strictEqual(source().next(request).slice, null);
			write("legacy", task("legacy"));
			const slice = source().next(request).slice;
			ok(slice);
			deepStrictEqual(slice.sessionId, "legacy");
			match(slice.text, /node scripts\/legacy\.mjs/);
		} finally {
			env.restore();
		}
	});

	it("history review skips a session with a fresh heartbeat and reads it once the beat goes stale", async () => {
		const env = await isolatePancodeEnv("pancode-history-live-");
		try {
			const cwd = join(env.dir, "project");
			mkdirSync(join(cwd, ".git"), { recursive: true });
			const root = realpathSync(cwd);
			const dir = join(pancodeStateDir(), "sessions", cwdHash(root), "held");
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "meta.json"),
				JSON.stringify({
					id: "held",
					cwd: root,
					cwdHash: cwdHash(root),
					createdAt: base.timestamp,
					endedAt: base.timestamp,
					lookback: {
						eligibility: "opted-in",
						confirmedAtClose: true,
						flowRestricted: false,
						origin: "operator-tui",
					},
				}),
			);
			writeFileSync(
				join(dir, "current.jsonl"),
				`${task("held")
					.map((entry) => JSON.stringify(entry))
					.join("\n")}\n`,
			);
			const liveDir = join(pancodeStateDir(), "live");
			mkdirSync(liveDir, { recursive: true });
			const livePath = join(liveDir, "held.json");
			const freshNow = new Date().toISOString();
			const record = {
				schema: 1,
				id: "held",
				cwd: root,
				cwdHash: cwdHash(root),
				host: "elsewhere.invalid",
				pid: 1,
				birth: null,
				startedAt: freshNow,
				at: freshNow,
				surface: "tui",
				version: "0.0.0",
				user: "test",
			};
			writeFileSync(livePath, JSON.stringify(record));
			const request = { horizonMs: Number.POSITIVE_INFINITY, maxChars: 4000, maxReadBytes: 1 << 20 };
			const source = createHistoryReviewSource({ stateDir: pancodeStateDir(), cwd: root, currentSessionId: null });
			strictEqual(source.next(request).slice, null);
			const staleAt = new Date(Date.now() - 181_000);
			writeFileSync(livePath, JSON.stringify({ ...record, at: staleAt.toISOString() }));
			utimesSync(livePath, staleAt, staleAt);
			strictEqual(source.next(request).slice?.sessionId, "held");
		} finally {
			env.restore();
		}
	});

	it("a reminder buffered before memory went off is no longer current", () => {
		const live = { enabled: true };
		const memory = createMemoryInterventionRegistration({ bank: new TaskMemoryBank(), getSettings: () => live as never });
		const current = memory.isContentCurrent();
		strictEqual(current(), true);
		live.enabled = false;
		strictEqual(current(), false);
	});

	it("history review keeps what precedes the marker in the same slice and reads nothing after it", async () => {
		const env = await isolatePancodeEnv("pancode-memory-off-slice-");
		try {
			const cwd = join(env.dir, "project");
			mkdirSync(join(cwd, ".git"), { recursive: true });
			const root = realpathSync(cwd);
			const dir = join(pancodeStateDir(), "sessions", cwdHash(root), "mixed");
			mkdirSync(dir, { recursive: true });
			const entries = [...task("ontext"), marker, ...task("offtext")];
			writeFileSync(
				join(dir, "meta.json"),
				JSON.stringify({
					id: "mixed",
					cwd: root,
					cwdHash: cwdHash(root),
					createdAt: base.timestamp,
					endedAt: base.timestamp,
					lookback: {
						eligibility: "opted-in",
						confirmedAtClose: true,
						flowRestricted: false,
						origin: "operator-tui",
					},
				}),
			);
			writeFileSync(join(dir, "current.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			const request = { horizonMs: Number.POSITIVE_INFINITY, maxChars: 4000, maxReadBytes: 1 << 20 };
			const source = createHistoryReviewSource({ stateDir: pancodeStateDir(), cwd: root, currentSessionId: null });
			const slice = source.next(request).slice;
			ok(slice);
			match(slice.text, /node scripts\/ontext\.mjs/);
			strictEqual(slice.text.includes("offtext"), false);
			source.commit(slice);
			strictEqual(source.next(request).slice, null, "the cursor stays stopped at the marker");
		} finally {
			env.restore();
		}
	});

	it("the marker is decided from the active path, so a /tree branch gets its own", () => {
		const line = (id: string, parent: string | null) => ({
			...base,
			parentTurnId: parent,
			kind: "message",
			turnId: id,
			role: "user",
			payload: { text: id },
		});
		const ledger: Record<string, unknown>[] = [
			line("a", null),
			line("c", "a"),
			{ ...base, parentTurnId: "c", kind: "custom", turnId: "m1", customType: MEMORY_OFF_ENTRY_TYPE, data: {} },
		];
		let leaf = "c";
		const target = {
			current: () => ({ id: "s" }),
			tree: () => ({ leafId: leaf }),
			leafId: () => leaf,
			readEntries: () => ledger,
			appendEntry: (entry: Record<string, unknown>) => {
				ledger.push({ ...base, ...entry, turnId: `m${ledger.length}` });
				return entry;
			},
		} as never;
		markMemoryOffRecording(target);
		strictEqual(ledger.length, 3, "a marker on this path needs no second one");
		leaf = "a";
		ledger.push(line("offbranch", "a"));
		leaf = "offbranch";
		markMemoryOffRecording(target);
		strictEqual(ledger.length, 5, "the branch off the marked turn gets a marker");
		ledger.push(line("later", "offbranch"));
		const active = filterEntriesToActivePath(ledger as never, "later");
		const readable = entriesBeforeMemoryOff(active).map((entry) => entry.turnId);
		strictEqual(readable.includes("later"), false);
	});
});

describe("memory recall hygiene", () => {
	function record(id: string, lesson: string, patch: Partial<MemoryRecord> = {}): MemoryRecord {
		return {
			id,
			scope: "global",
			key: `lesson-${id}`,
			lesson,
			evidenceRefs: ["run:synthetic"],
			appliesWhen: [],
			avoidWhen: [],
			confidence: 0.9,
			createdAt: "2026-09-21T00:00:00.000Z",
			approved: true,
			approval: { by: "operator", at: "2026-01-01T00:00:00.000Z" },
			...patch,
		};
	}

	const PNPM = record(
		"mem-00000000000000a1",
		"Install workspace dependencies with `pnpm install --frozen-lockfile`; npm rewrites the lockfile.",
	);
	const HDF5 = record(
		"mem-00000000000000a2",
		"HDF5 chunk caches must be sized to the dataset chunk shape before parallel reads.",
		{
			createdAt: "2026-09-23T00:00:00.000Z",
		},
	);
	const FORMAT = record("mem-00000000000000a3", "Biome formatting keeps tabs for indentation in TypeScript sources.", {
		createdAt: "2026-09-24T00:00:00.000Z",
	});
	const ELIGIBLE = { scopes: ["global"] as const, activeRepository: null, activeRuntime: null, activeAgent: null };

	it("the gate drops records with no distinctive overlap and never promotes a zero-overlap fallback", () => {
		const records = [PNPM, HDF5, FORMAT];
		const ids = (taskText: string, demoted?: ReadonlySet<string>) =>
			selectRelevantMemory(records, { ...ELIGIBLE, scopes: ["global"] }, { taskText }, demoted).map((c) => c.record.id);
		deepStrictEqual(ids("tune the HDF5 chunk cache for parallel reads"), ["mem-00000000000000a2"]);
		deepStrictEqual(ids("fix the failing test in the parser file"), [], "generic coding words are not a subject");
		deepStrictEqual(ids(""), []);
		deepStrictEqual(ids("install dependencies for the workspace"), ["mem-00000000000000a1"]);
		deepStrictEqual(
			ids("install dependencies for the workspace", new Set(["mem-00000000000000a1"])),
			[],
			"a demoted record needs more",
		);
		deepStrictEqual(
			ids("install workspace dependencies, the lockfile must stay frozen", new Set(["mem-00000000000000a1"])),
			["mem-00000000000000a1"],
		);
	});

	it("an exact active path carries even a demoted record, and shared path fragments carry nothing", () => {
		const SCHEMA = record(
			"mem-00000000000000a4",
			"Regenerate src/schema/settings.json after editing the settings types.",
		);
		const records = [SCHEMA, record("mem-00000000000000a5", "Keep src/locale/strings.json sorted by key.")];
		const ids = (taskText: string, activePaths: string[], demoted?: ReadonlySet<string>) =>
			selectRelevantMemory(records, ELIGIBLE, { taskText, activePaths }, demoted).map((c) => c.record.id);
		deepStrictEqual(ids("look at src/app/config.json", []), [], "src and json are layout, not a subject");
		deepStrictEqual(ids("bump a default", ["src/schema/settings.json"], new Set(["mem-00000000000000a4"])), [
			"mem-00000000000000a4",
		]);
	});

	function readerFixture(t: TestContext, records: MemoryRecord[]) {
		const root = mkdtempSync(join(tmpdir(), "pancode-memory-gate-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		mkdirSync(join(root, "memory"));
		writeFileSync(memoryStorePath(root), JSON.stringify({ version: 2, records }));
		const request: MemoryPromptRequest = {
			turnId: "1",
			sessionAuthority: "session-a:0",
			cwd: root,
			connectionId: "target",
			runtimeId: "runtime",
			modelId: "model",
			taskText: "",
			activePaths: [],
		};
		return { root, request };
	}

	it("the gated reader carries only what the turn concerns", (t) => {
		const f = readerFixture(t, [PNPM, HDF5, FORMAT]);
		let demoted = new Set<string>();
		const gated = createMemoryPromptReader({ getDataDir: () => f.root, relevanceGate: { demoted: () => demoted } });
		const unrelated = { ...f.request, taskText: "rename the parser variable in the test file" };
		strictEqual(gated(unrelated), "");
		const hdf5 = gated({ ...f.request, turnId: "2", taskText: "size the HDF5 chunk cache before parallel reads" });
		ok(hdf5.includes("mem-00000000000000a2"));
		ok(!hdf5.includes("mem-00000000000000a1") && !hdf5.includes("mem-00000000000000a3"));
		demoted = new Set(["mem-00000000000000a2"]);
		strictEqual(gated({ ...f.request, turnId: "3", taskText: "check HDF5 chunk sizes" }), "");
		strictEqual(
			gated({ ...f.request, turnId: "4", taskText: "throws reading the demoted record set" }),
			"",
			"a turn naming nothing carries nothing",
		);
		const throwing = createMemoryPromptReader({
			getDataDir: () => f.root,
			relevanceGate: {
				demoted: () => {
					throw new Error("unreadable");
				},
			},
		});
		ok(
			throwing({ ...f.request, taskText: "size the HDF5 chunk cache before parallel reads" }).includes(
				"mem-00000000000000a2",
			),
		);
	});

	it("records left unused turn after turn are demoted, and one use restores them", () => {
		let records: Record<string, RecallUseEntry> = {};
		for (let turn = 0; turn < MEMORY_DEMOTE_AFTER_UNUSED - 1; turn++)
			records = foldRecallUseRecords(records, {
				recalled: ["a", "b"],
				used: ["b"],
				at: `2026-10-0${turn + 1}T00:00:00Z`,
			});
		deepStrictEqual([...demotedMemoryIds({ version: 1, records })], []);
		records = foldRecallUseRecords(records, { recalled: ["a"], used: [], at: "2026-10-09T00:00:00Z" });
		deepStrictEqual([...demotedMemoryIds({ version: 1, records })], ["a"]);
		deepStrictEqual(records.a, {
			recalled: MEMORY_DEMOTE_AFTER_UNUSED,
			used: 0,
			consecutiveUnused: MEMORY_DEMOTE_AFTER_UNUSED,
			lastRecalledAt: "2026-10-09T00:00:00Z",
		});
		strictEqual(records.b?.used, MEMORY_DEMOTE_AFTER_UNUSED - 1);
		records = foldRecallUseRecords(records, { recalled: ["a"], used: ["a"], at: "2026-10-10T00:00:00Z" });
		deepStrictEqual([...demotedMemoryIds({ version: 1, records })], []);
	});

	it("the registration records recall against use at turn end and skips aborted turns", async (t) => {
		const f = readerFixture(t, [PNPM, HDF5]);
		const stateDir = join(f.root, "state");
		let recalled: string[] = [];
		const turns: Array<{ recalled: ReadonlyArray<string>; used: ReadonlyArray<string> }> = [];
		const hook = createMemoryRecallUseRegistration({
			dataDir: () => f.root,
			stateDir: () => stateDir,
			enabled: () => true,
			takeRecalled: () => {
				const ids = recalled;
				recalled = [];
				return ids;
			},
			onTurn: (turn) => turns.push(turn),
		});
		const turn = async (task: string, toolArgs: Record<string, unknown>, text: string, stopReason = "stop") => {
			hook.evaluate({ hook: "turn_start", text: task });
			hook.evaluate({
				hook: "after_tool",
				toolName: "bash",
				toolArgs,
				metadata: { resultKind: "ok" },
				toolResultDetails: { outcome: "success", exitCode: 0 },
			});
			recalled = ["mem-00000000000000a1", "mem-00000000000000a2"];
			await hook.evaluateAsync?.({ hook: "turn_end", text, metadata: { stopReason } });
		};
		await turn("set up the repo", { command: "pnpm install --frozen-lockfile" }, "Dependencies installed.");
		deepStrictEqual(turns, [
			{ recalled: ["mem-00000000000000a1", "mem-00000000000000a2"], used: ["mem-00000000000000a1"], exposed: [] },
		]);
		await turn("set up the repo", { command: "ls" }, "Stopped.", "aborted");
		strictEqual(turns.length, 1);
		const ledger = readRecallUseLedger(stateDir);
		deepStrictEqual(
			Object.fromEntries(Object.entries(ledger.records).map(([id, entry]) => [id, [entry.recalled, entry.used]])),
			{ "mem-00000000000000a1": [1, 1], "mem-00000000000000a2": [1, 0] },
		);
	});
});

describe("memory route redaction", () => {
	// Built from parts so secret scanners do not read the AWS documentation example key as a leak.
	const AWS_KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

	const task = (command: string, id: string): SessionEntry[] => [
		messageEntry(`${id}-u`, "user", {
			text: `run it, key ${AWS_KEY}`,
			operatorText: `run it, key ${AWS_KEY}`,
		}),
		messageEntry(`${id}-c`, "tool_call", { toolCallId: id, name: "bash", args: { command } }),
		messageEntry(`${id}-r`, "tool_result", {
			toolCallId: id,
			outcome: "ok",
			result: { content: [{ type: "text", text: "done" }], details: { kind: "ok", outcome: "success", exitCode: 0 } },
		}),
		messageEntry(`${id}-a`, "assistant", { text: "done", stopReason: "stop" }),
	];

	it("keeps bare secrets from a memory route without letting redacted text ground a lesson", () => {
		const secret = completedLessonSource(task(`node scripts/deploy.mjs ${AWS_KEY}`, "secret"), "/repo");
		ok(secret);
		doesNotMatch(secret.text, new RegExp(AWS_KEY));
		match(secret.text, /ok: node scripts\/deploy\.mjs \[redacted:aws-access-key\]/);
		deepStrictEqual([...secret.succeededCommands], [], "text the operator never ran proves nothing");

		const reference = "API_TOKEN=$API_TOKEN node scripts/deploy.mjs";
		const named = completedLessonSource(task(reference, "named"), "/repo");
		ok(named);
		match(named.text, /ok: API_TOKEN=\$API_TOKEN node scripts\/deploy\.mjs/);
		deepStrictEqual([...named.succeededCommands], [reference], "a variable reference holds no credential");
	});

	// The seam: a raw string does not compile as a request's prompt, so a new caller cannot bypass redaction.
	// @ts-expect-error A plain string is not cleared for a memory route.
	const _uncleared: TaskMemoryModelRequest["userPrompt"] = "raw";
	void _uncleared;

	it("redacts before cutting, so a cut leaves no partial secret", async () => {
		let prompt = "";
		const client = {
			complete: async (request: TaskMemoryModelRequest) => {
				prompt = request.userPrompt;
				return { text: "<operations>[]</operations>\n<no_intervention/>" };
			},
		};
		const policy = (task: string) =>
			runTaskMemoryPolicy(new TaskMemoryBank(), client, {
				purpose: "memory.bank",
				task,
				trajectory: [],
				deterministicTrigger: false,
				maxTokens: 256,
				modelMaxTokens: 256,
				timeoutMs: 2000,
				signal: new AbortController().signal,
			});
		await policy(`${"x".repeat(2000 - "https://u:hunter2hunter2".length)}https://u:hunter2hunter2@host/a`);
		doesNotMatch(prompt, /hunter2/);
		await policy(`${"x".repeat(2000 - 15)} ${AWS_KEY}`);
		doesNotMatch(prompt, /AKIA/);
		const memory = createMemoryInterventionRegistration({ bank: new TaskMemoryBank(), getModelClient: () => client });
		memory.evaluate({ hook: "turn_start", sessionId: "s", text: `${"y".repeat(2000 - 15)} ${AWS_KEY}` });
		await memory.runPromptedStep({ deterministicTrigger: true });
		doesNotMatch(prompt, /AKIA/);
	});

	it("keeps a whole variable reference, with a host only as URL userinfo, and nothing that merely looks like one", () => {
		const kept = [
			"git clone https://$GH_USER:$GH_TOKEN@github.com/a/b.git",
			"curl https://user:$API_PASSWORD@api.example.com/x",
			"curl https://token:$GH_TOKEN@github.com/a",
			"API_TOKEN=$API_TOKEN node x.mjs",
		];
		for (const command of kept) strictEqual(redactForMemoryRoute(command), command);
		for (const command of kept.slice(0, 2)) {
			const proven = completedLessonSource(task(command, "kept"), "/repo");
			deepStrictEqual([...(proven?.succeededCommands ?? [])], [command]);
		}
		for (const [text, secret] of [
			["password: a$ABCDEFGHIJ", "a$ABCDEFGHIJ"],
			['"api_key": "x$ABCDEFGHIJKLMN"', "x$ABCDEFGHIJKLMN"],
			[`deploy $${AWS_KEY}`, AWS_KEY],
			["deploy --token hunter2hunter2 now", "hunter2hunter2"],
			["PASSWD=abc123 then go", "abc123"],
			["password: $AB@hunter2hunter2", "hunter2hunter2"],
			["https://x.example/a?password:$AB@hunter2hunter2", "hunter2hunter2"],
			["password: /hunter2hunter2", "hunter2hunter2"],
			["password: ./hunter2hunter2", "hunter2hunter2"],
			["secret: /K7MDENG/bPxRfiCYEXAMPLEKEY", "K7MDENG"],
			["AWS_SECRET_ACCESS_KEY: /K7MDENG/bPxRfiCYEXAMPLEKEY", "K7MDENG"],
			["client_secret: Zm9v/YmFy/aHVudGVyMg.b", "aHVudGVyMg"],
		] as const) {
			strictEqual(redactForMemoryRoute(text).includes(secret), false, text);
		}
		// A secret can look like a path, so these fail closed: they stay hidden and cannot ground a lesson.
		for (const command of [
			"curl -H 'token: /hunter2hunter2' https://x.example/y",
			"login --conf password:$AB@hunter2hunter2",
			"grep -n token: src/a.ts",
			"node run.mjs token: src/a.test.ts",
		]) {
			// The sibling is worth a lesson, so a source exists and this command's absence from it means something.
			const sibling = task("node build.mjs", "sibling").slice(1, 3);
			const [ask, ...rest] = task(command, "closed");
			const source = completedLessonSource([ask as SessionEntry, ...sibling, ...rest], "/repo");
			strictEqual(source?.succeededCommands.has("node build.mjs"), true, command);
			strictEqual(source?.succeededCommands.has(command), false, command);
		}
	});

	it("a structured prompt hides what tool arguments hide, and property names carry no secret", () => {
		const json = (value: unknown): unknown => JSON.parse(memoryRouteJson(value));
		deepStrictEqual(json({ env: { DB_PASS: "hunter2hunter2" } }), { env: { DB_PASS: "[redacted]" } });
		deepStrictEqual(json({ token: ["hunter2hunter2"] }), { token: "[redacted]" });
		deepStrictEqual(json({ password: { value: "hunter2hunter2" } }), { password: "[redacted]" });
		deepStrictEqual(json({ env: { [AWS_KEY]: "x" } }), { env: { "[redacted:aws-access-key]": "[redacted]" } });
		deepStrictEqual(json({ a: [{ [AWS_KEY]: 1 }] }), { a: [{ "[redacted:aws-access-key]": 1 }] });
		deepStrictEqual(json({ author: "Ada", authority: "x", co_author: "Bo" }), {
			author: "Ada",
			authority: "x",
			co_author: "Bo",
		});
		deepStrictEqual(json({ author_token: "hunter2hunter2", authorization: "x" }), {
			author_token: "[redacted]",
			authorization: "[redacted]",
		});
	});

	it("redaction stays linear on the shapes that once stalled it", () => {
		for (const text of ["token-".repeat(1400), `authorization${" ".repeat(80_000)}`, "-eyJ".repeat(20_000)]) {
			const started = performance.now();
			redactSecretsText(text, createRedactionTally());
			ok(performance.now() - started < 1000, text.slice(0, 20));
		}
	});

	it("display redaction stays linear on the shapes that once stalled it", () => {
		for (const text of ["api_key_".repeat(40_000), "&token".repeat(53_000)]) {
			const started = performance.now();
			redactForMemoryRoute(text);
			ok(performance.now() - started < 1000, text.slice(0, 20));
		}
		const started = performance.now();
		new RedactedStringProjection().project("a".repeat(320_000));
		ok(performance.now() - started < 1000, "projection");
	});

	it("a bound before redaction takes a token it lands inside whole", () => {
		const text = `aaa ${AWS_KEY} rest`;
		strictEqual(headForRedaction(text, 100), text);
		strictEqual(headForRedaction(text, 10), "aaa");
		strictEqual(headForRedaction(text, 24), `aaa ${AWS_KEY}`);
		strictEqual(headForRedaction("x".repeat(50), 10), "");
	});

	it("a promoted lesson hides a quoted secret even when the text already holds a marker", () => {
		const record = memoryRecordFromPromotion(
			{
				kind: "task-bank-entry",
				sessionId: "session-marker",
				evidenceRefs: ["session:session-marker"],
				entry: {
					id: "k-marker",
					kind: "knowledge",
					content: 'token was [redacted:jwt]; set PASSWORD="correct horse battery staple" before deploy',
					createdAt: "2026-01-01T00:00:00.000Z",
					lastTouchedAt: "2026-01-01T00:00:00.000Z",
					injectionCount: 0,
				},
			},
			{ scope: "global", acknowledgeGlobal: true },
			new Date("2026-01-02T00:00:00.000Z"),
		);
		strictEqual(record.lesson, 'token was [redacted:jwt]; set PASSWORD="[redacted:assignment]" before deploy');
	});
});

describe("memory session isolation", () => {
	it("dispatch memory projects public arguments without changing private call identity", async () => {
		const bank = new TaskMemoryBank();
		let prompt = "";
		const registration = createMemoryInterventionRegistration({
			// These pin the model tiers, which ship off (`rules`) as a policy choice.
			surfaces: { correct: "model", bank: "model" },
			bank,
			getModelClient: () => ({
				complete: async (request) => {
					prompt = request.userPrompt;
					return { text: "<operations>[]</operations><no_intervention/>" };
				},
			}),
		});
		const failure = {
			hook: "after_tool" as const,
			toolName: "dispatch",
			toolArgs: { action: "run", [DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT]: "dispatch verify id is undeclared" },
			metadata: { resultKind: "error", errorMessage: "dispatch verify id is undeclared" },
		};
		try {
			registration.evaluate(failure);
			const first = bank.snapshot().procedural[0];
			assert.ok(first);
			assert.match(first.content, /^dispatch \{"action":"run"\} failed 1 time; first observed at step 1:/u);
			assert.ok(first.content.includes("dispatch verify id is undeclared"));
			assert.ok(!first.content.includes(DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT));
			registration.evaluate(failure);
			const repeated = bank.snapshot().procedural;
			assert.equal(repeated.length, 1);
			assert.equal(repeated[0]?.id, first.id);
			assert.match(repeated[0]?.content ?? "", /failed 2 times; first observed at step 1/u);
			registration.evaluate({
				...failure,
				toolArgs: { ...failure.toolArgs, [DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT]: "different failure" },
			});
			assert.equal(bank.snapshot().procedural.length, 2, "readable descriptions must not merge distinct call identities");
			registration.evaluate({
				...failure,
				toolArgs: {
					action: "run",
					task: "verify p-limit",
					[RESOLVED_DISPATCH_PLAN_ARGUMENT]: { privatePlan: "host artifact" },
				},
				metadata: { resultKind: "ok" },
			});
			registration.evaluate({
				...failure,
				toolArgs: { [DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT]: "dispatch verify id is undeclared" },
			});
			assert.match(bank.snapshot().procedural.at(-1)?.content ?? "", /^dispatch plan preparation failed/u);
			registration.signalLoop();
			await registration.evaluateAsync({ hook: "turn_end", turnId: "description-check" });
			await registration.whenIdle();
			assert.ok(prompt.includes("verify p-limit"));
			assert.ok(prompt.includes("dispatch verify id is undeclared"));
			assert.ok(!prompt.includes("__pancode_"));
			assert.ok(!prompt.includes("host artifact"));
		} finally {
			registration.dispose();
		}
	});

	// Ported reproductions of the original lazy bank-only session clearing.
	// Model responses are fixtures; lifecycle tests below use isolated session storage.
	it("a memory completion from session A must not populate session B", async () => {
		const bank = new TaskMemoryBank();
		let sessionId = "session-A";
		let bankSessionId = sessionId;
		let resolveCompletion!: (response: TaskMemoryModelResponse) => void;
		const completion = new Promise<TaskMemoryModelResponse>((resolve) => {
			resolveCompletion = resolve;
		});
		const reminders: Array<{ sessionId: string; message: string }> = [];
		const proposals: Array<{ sessionId: string; entries: ReadonlyArray<TaskMemoryEntry> }> = [];
		const registration = createMemoryInterventionRegistration({
			// These pin the model tiers, which ship off (`rules`) as a policy choice.
			surfaces: { correct: "model", bank: "model" },
			bank,
			getSettings() {
				if (sessionId !== bankSessionId) {
					bank.clear();
					bankSessionId = sessionId;
				}
				return { enabled: true, everyNTools: 2, windowSteps: 8, maxTokens: 2000, timeoutMs: 1000 };
			},
			getModelClient: () => ({ complete: () => completion }),
			onDeferredReminder: (message) => reminders.push({ sessionId, message }),
			onInjectedEntries: (entries) => proposals.push({ sessionId, entries }),
		});
		registration.evaluate({ hook: "turn_start", sessionId, text: "Investigate repository A." });
		registration.signalLoop();
		await registration.evaluateAsync({ hook: "turn_end", sessionId, turnId: "A-turn" });
		assert.equal(registration.stepInFlight(), true);
		const originIdle = registration.whenIdle();
		sessionId = "session-B";
		registration.evaluate({ hook: "turn_start", sessionId, text: "An unrelated task in session B." });
		assert.equal(bank.snapshot().knowledge.length, 0);
		resolveCompletion({
			text:
				'<operations>[{"op":"save_knowledge","content":"Session A private task fact."}]</operations>\n<context_for_action>[tm-k-1] Retain the session A fact.</context_for_action>',
		});
		await originIdle;
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(bank.snapshot().knowledge, [], "late session A output entered session B memory");
		assert.deepEqual(reminders, [], "late session A reminder was delivered into session B");
		assert.deepEqual(proposals, [], "late session A memory was proposed under session B identity");
	});

	it("clearing the bank on a session change must also isolate tool trajectory", async () => {
		const bank = new TaskMemoryBank();
		let sessionId = "session-A";
		let bankSessionId = sessionId;
		let nextPrompt = "";
		const registration = createMemoryInterventionRegistration({
			// These pin the model tiers, which ship off (`rules`) as a policy choice.
			surfaces: { correct: "model", bank: "model" },
			bank,
			getSettings() {
				if (sessionId !== bankSessionId) {
					bank.clear();
					bankSessionId = sessionId;
				}
				return { enabled: true, everyNTools: 2, windowSteps: 8, maxTokens: 2000, timeoutMs: 1000 };
			},
			getModelClient: () => ({
				complete: async (request) => {
					nextPrompt = request.userPrompt;
					return { text: "<operations>[]</operations>\n<no_intervention/>" };
				},
			}),
		});
		registration.evaluate({ hook: "turn_start", sessionId, text: "Task A." });
		registration.evaluate({
			hook: "after_tool",
			sessionId,
			toolName: "read",
			toolCallId: "A-read",
			toolArgs: { path: "session-A-only-file.ts" },
			metadata: { resultKind: "ok" },
		});
		sessionId = "session-B";
		registration.evaluate({ hook: "turn_start", sessionId, text: "Task B." });
		registration.signalLoop();
		await registration.evaluateAsync({ hook: "turn_end", sessionId, turnId: "B-turn" });
		await registration.whenIdle();
		assert.equal(
			nextPrompt.includes("session-A-only-file.ts"),
			false,
			"session A trajectory was sent with session B task",
		);
	});

	function deferred<T>() {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	}

	const response: TaskMemoryModelResponse = {
		text:
			'<operations>[{"op":"save_knowledge","content":"Origin fact"}]</operations><context_for_action>[tm-k-1] Use origin fact</context_for_action>',
		usage: {
			connectionId: "fixture",
			attributedModelId: "fixture",
			input: { kind: "measured", value: 7, source: "provider" },
			output: { kind: "measured", value: 3, source: "provider" },
			cacheRead: { kind: "measured", value: 0, source: "provider" },
			cacheWrite1h: { kind: "unknown", reason: "provider-omitted" },
			cacheWrite: { kind: "measured", value: 0, source: "provider" },
			reasoning: { kind: "measured", value: 0, source: "provider" },
			totalTokens: { kind: "measured", value: 10, source: "provider" },
			pricing: { usd: { kind: "measured", value: 0.01, source: "provider" }, pricedBy: "provider" },
			durationMs: 25,
			backend: null,
		},
	};

	for (const transition of ["new", "resume", "roundtrip", "fork", "branch"] as const) {
		it(`real session ${transition} invalidates before mutation`, async () => {
			const env = await isolatePancodeEnv("pancode-memory-lifecycle-");
			const bus = createTelemetryHub();
			const { contract: session } = createSessionBundle({ bus, getContract: () => undefined });
			const bank = new TaskMemoryBank();
			const pending = [deferred<TaskMemoryModelResponse>(), deferred<TaskMemoryModelResponse>()] as const;
			const requests: TaskMemoryModelRequest[] = [];
			const proposals: Array<{ sessionId: string | undefined; entries: ReadonlyArray<TaskMemoryEntry> }> = [];
			const reminders: string[] = [];
			const registration = createMemoryInterventionRegistration({
				// These pin the model tiers, which ship off (`rules`) as a policy choice.
				surfaces: { correct: "model", bank: "model" },
				bank,
				getModelClient: () => ({
					complete: (request) => {
						requests.push(request);
						return required(pending[requests.length - 1]).promise;
					},
				}),
				onInjectedEntries: (entries) => proposals.push({ sessionId: session.current()?.id, entries }),
				onDeferredReminder: (message) => reminders.push(message),
			});
			const dispose = bindTaskMemoryLifecycle(bus, registration);
			try {
				const alternate = session.create({ cwd: env.dir }).id;
				const origin = session.create({ cwd: env.dir });
				const root = session.append({ parentId: null, kind: "user", payload: "root" }).id;
				session.append({ parentId: root, kind: "assistant", payload: "tip" });
				registration.evaluate({ hook: "turn_start", sessionId: origin.id, text: "Origin task" });
				registration.signalLoop();
				await registration.evaluateAsync({ hook: "turn_end", sessionId: origin.id, turnId: "same-boundary" });
				const oldIdle = registration.whenIdle();
				assert.equal(registration.stepInFlight(), true);
				if (transition === "new") session.create({ cwd: env.dir });
				if (transition === "resume" || transition === "roundtrip") session.resume(alternate);
				if (transition === "roundtrip") session.resume(origin.id);
				if (transition === "fork") session.fork(root);
				if (transition === "branch") session.switchTurn(root);
				assert.equal(required(requests[0]).signal.aborted, true);
				assert.equal(registration.stepInFlight(), false);
				const successor = required(session.current()).id;
				registration.evaluate({ hook: "turn_start", sessionId: successor, text: "Successor task" });
				registration.signalLoop();
				await registration.evaluateAsync({ hook: "turn_end", sessionId: successor, turnId: "same-boundary" });
				await oldIdle;
				assert.equal(registration.stepInFlight(), true, "old finally must not free the new generation's slot");
				pending[0].resolve(response); // Deliberately ignores abort.
				await new Promise<void>((resolve) => setImmediate(resolve));
				assert.equal(bank.snapshot().knowledge.length, 0);
				assert.deepEqual(reminders, []);
				assert.equal(proposals.length, 0);
				assert.deepEqual(registration.recentActivity(), []);
				assert.equal(registration.stepInFlight(), true);
				pending[1].resolve(response);
				await registration.whenIdle();
				assert.equal(bank.snapshot().knowledge.length, 1);
				assert.equal(reminders.length, 1);
				assert.equal(proposals.length, 0, "a produced reminder is not yet delivered");
				registration.acknowledgeSubmission([`<system-reminder>\n${required(reminders[0])}\n</system-reminder>`]);
				assert.equal(required(proposals[0]).sessionId, successor);
			} finally {
				dispose();
				await session.close();
				env.restore();
			}
		});
	}

	it("tree reads, same-session resume, forward turns and compaction preserve memory authority", async () => {
		const env = await isolatePancodeEnv("pancode-memory-continuity-");
		const bus = createTelemetryHub();
		const { contract: session } = createSessionBundle({ bus, getContract: () => undefined });
		const bank = new TaskMemoryBank();
		const completion = deferred<TaskMemoryModelResponse>();
		let request: TaskMemoryModelRequest | undefined;
		const registration = createMemoryInterventionRegistration({
			// These pin the model tiers, which ship off (`rules`) as a policy choice.
			surfaces: { correct: "model", bank: "model" },
			bank,
			getModelClient: () => ({
				complete: (input) => {
					request = input;
					return completion.promise;
				},
			}),
		});
		const dispose = bindTaskMemoryLifecycle(bus, registration);
		try {
			const id = session.create({ cwd: env.dir }).id;
			registration.evaluate({ hook: "turn_start", sessionId: id, text: "Task" });
			registration.signalLoop();
			await registration.evaluateAsync({ hook: "turn_end", sessionId: id, turnId: "first" });
			const root = session.append({ parentId: null, kind: "user", payload: "next" }).id;
			session.append({ parentId: root, kind: "assistant", payload: "answer" });
			session.tree();
			session.resume(id);
			session.switchBranch(id);
			bank.saveKnowledge("Known before compaction");
			registration.evaluate({ hook: "on_compaction", sessionId: id, metadata: { stage: "llm_summary" } });
			const effects = registration.evaluate({ hook: "turn_start", sessionId: id, text: "Next task" });
			assert.ok(effects.some((effect) => effect.kind === "inject_reminder"));
			assert.equal(required(request).signal.aborted, false);
			assert.equal(registration.stepInFlight(), true);
			completion.resolve(response);
			await registration.whenIdle();
			assert.equal(bank.snapshot().knowledge.length, 2);
		} finally {
			dispose();
			await session.close();
			env.restore();
		}
	});

	it("reset clears pending tools, cadence, failures, triggers, activity and compaction reactivation", async () => {
		const bank = new TaskMemoryBank();
		const prompts: string[] = [];
		const registration = createMemoryInterventionRegistration({
			// These pin the model tiers, which ship off (`rules`) as a policy choice.
			surfaces: { correct: "model", bank: "model" },
			bank,
			everyNTools: 2,
			getModelClient: () => ({
				complete: async (request) => {
					prompts.push(request.userPrompt);
					return { text: "<operations>[]</operations><no_intervention/>" };
				},
			}),
		});
		const tool = (hook: "before_tool" | "after_tool", path: string, error = false) =>
			registration.evaluate({
				hook,
				toolName: "read",
				toolCallId: "reused",
				toolArgs: { path },
				metadata: { resultKind: error ? "error" : "ok" },
			});
		registration.evaluate({ hook: "turn_start", sessionId: "A", text: "Private A task" });
		tool("after_tool", "A-file", true);
		assert.equal(tool("after_tool", "A-file", true).length, 1);
		tool("before_tool", "A-pending");
		registration.signalLoop();
		registration.evaluate({ hook: "on_compaction" });
		assert.ok(registration.recentActivity().length > 0);
		registration.reset();
		assert.deepEqual(registration.recentActivity(), []);
		assert.equal(registration.lastDecision(), null);
		assert.deepEqual(registration.evaluate({ hook: "turn_start", sessionId: "B", text: "New B task" }), []);
		assert.deepEqual(tool("after_tool", "B-file", true), []);
		await registration.evaluateAsync({ hook: "turn_end", turnId: "one" });
		assert.equal(prompts.length, 0, "old cadence and triggers were discarded");
		tool("after_tool", "B-next");
		await registration.evaluateAsync({ hook: "turn_end", turnId: "two" });
		await registration.whenIdle();
		assert.equal(prompts.length, 1);
		assert.ok(
			!required(prompts[0]).includes("A-file") &&
				!required(prompts[0]).includes("A-pending") &&
				!required(prompts[0]).includes("Private A"),
		);
		assert.ok(required(prompts[0]).includes("B-file"));
	});

	it("shutdown releases the detached policy without awaiting an abort-ignoring model", async () => {
		const bank = new TaskMemoryBank();
		const bus = createTelemetryHub();
		const completion = deferred<TaskMemoryModelResponse>();
		const registration = createMemoryInterventionRegistration({
			// These pin the model tiers, which ship off (`rules`) as a policy choice.
			surfaces: { correct: "model", bank: "model" },
			bank,
			getModelClient: () => ({ complete: () => completion.promise }),
		});
		const dispose = bindTaskMemoryLifecycle(bus, registration);
		registration.signalLoop();
		await registration.evaluateAsync({ hook: "turn_end" });
		const idle = registration.whenIdle();
		bus.emit("session.ended", { exitCode: 0 });
		await idle;
		assert.equal(registration.stepInFlight(), false);
		completion.resolve(response);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(bank.snapshot().knowledge.length, 0);
		registration.signalLoop();
		await registration.evaluateAsync({ hook: "turn_end" });
		assert.equal(registration.stepInFlight(), false);
		dispose();
	});

	it("generation authority blocks bank writes even without cancellation", async () => {
		const bank = new TaskMemoryBank();
		const completion = deferred<TaskMemoryModelResponse>();
		let current = true;
		const result = runTaskMemoryPolicy(
			bank,
			{ complete: () => completion.promise },
			{
				purpose: "memory.correct",
				task: "A",
				trajectory: [],
				deterministicTrigger: true,
				maxTokens: 2000,
				isCurrent: () => current,
			},
		);
		current = false;
		completion.resolve(response);
		const settled = await result;
		assert.equal(settled.reason, "scope_changed");
		assert.equal(settled.bankOperations, 0);
		assert.deepEqual(settled.usage?.totalTokens, { kind: "measured", value: 10, source: "provider" });
		assert.equal(bank.snapshot().knowledge.length, 0);
	});

	it("provider usage arriving after the policy deadline is recorded exactly once", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const bank = new TaskMemoryBank();
		const completion = deferred<TaskMemoryModelResponse>();
		const usages: TaskMemoryStepUsage[] = [];
		const result = runTaskMemoryPolicy(
			bank,
			{ complete: () => completion.promise },
			{
				purpose: "memory.correct",
				task: "A",
				trajectory: [],
				deterministicTrigger: true,
				maxTokens: 2000,
				timeoutMs: 10,
				onStepUsage: (usage) => usages.push(usage),
			},
		);
		t.mock.timers.tick(10);
		assert.equal((await result).reason, "deadline");
		completion.resolve(response);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(usages, [response.usage]);
		assert.equal(bank.snapshot().knowledge.length, 0);
	});

	it("timeout backoff resets, while settings toggles, busy endpoints and reminder dedup retain same-scope behavior", async () => {
		const bank = new TaskMemoryBank();
		let enabled = true;
		let busy = false;
		let timeout = true;
		let calls = 0;
		const registration = createMemoryInterventionRegistration({
			// These pin the model tiers, which ship off (`rules`) as a policy choice.
			surfaces: { correct: "model", bank: "model" },
			bank,
			getSettings: () => ({ enabled, everyNTools: 2, windowSteps: 8, maxTokens: 2000, timeoutMs: 1000 }),
			backgroundEndpointBusy: () => busy,
			getModelClient: () => ({
				complete: async () => {
					calls += 1;
					if (timeout) {
						const error = new Error("deadline");
						error.name = "TimeoutError";
						throw error;
					}
					return response;
				},
			}),
		});
		const run = () => registration.runPromptedStep({ deterministicTrigger: true });
		assert.equal((await run()).decision, "timeout");
		assert.equal((await run()).decision, "timeout");
		assert.equal((await run()).reason, "llm_timeout_backoff");
		assert.equal(calls, 2);
		registration.reset();
		timeout = false;
		busy = true;
		assert.equal((await run()).reason, "endpoint_busy");
		assert.equal(calls, 2);
		busy = false;
		enabled = false;
		assert.equal((await run()).reason, "no_client");
		enabled = true;
		registration.signalLoop();
		await registration.evaluateAsync({ hook: "turn_end", turnId: "one" });
		await registration.whenIdle();
		assert.equal(calls, 3);
		assert.equal(registration.lastDecision(), "injected");
		registration.signalLoop();
		await registration.evaluateAsync({ hook: "turn_end", turnId: "two" });
		await registration.whenIdle();
		assert.equal(required(registration.recentActivity()[0]).reason, "duplicate_reminder");
		registration.reset();
		registration.signalLoop();
		await registration.evaluateAsync({ hook: "turn_end", turnId: "two" });
		await registration.whenIdle();
		assert.equal(registration.lastDecision(), "injected");
	});

	it("operator cancellation revokes a pending memory step without erasing completed knowledge", async () => {
		const bank = new TaskMemoryBank();
		bank.saveKnowledge("Completed knowledge");
		const pending = deferred<TaskMemoryModelResponse>();
		let signal: AbortSignal | undefined;
		let calls = 0;
		const reminders: string[] = [];
		const registration = createMemoryInterventionRegistration({
			// These pin the model tiers, which ship off (`rules`) as a policy choice.
			surfaces: { correct: "model", bank: "model" },
			bank,
			getModelClient: () => ({
				complete: (request) => {
					calls++;
					signal = request.signal;
					return pending.promise;
				},
			}),
			onDeferredReminder: (message) => reminders.push(message),
		});
		registration.signalLoop();
		await registration.evaluateAsync({ hook: "turn_end", turnId: "previous" });
		const prior = registration.whenIdle();
		registration.evaluate({ hook: "turn_end", turnId: "canceled", metadata: { stopReason: "aborted" } });
		await registration.evaluateAsync({ hook: "turn_end", turnId: "canceled", metadata: { stopReason: "aborted" } });
		await prior;
		assert.equal(signal?.aborted, true);
		assert.equal(registration.stepInFlight(), false);
		assert.equal(registration.recentActivity()[0]?.reason, "scope_changed");
		pending.resolve(response);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(calls, 1);
		assert.deepEqual(
			bank.snapshot().knowledge.map((entry) => entry.content),
			["Completed knowledge"],
		);
		assert.deepEqual(reminders, []);
		registration.dispose();
	});

	function required<T>(value: T | null | undefined): T {
		assert.ok(value !== undefined && value !== null);
		return value;
	}
});

describe("memory history pacing", () => {
	it("the unified history miner promotes receipts model-free, drops ungrounded notes, caps bursts at two, and yields to foreground", async () => {
		const env = await isolatePancodeEnv("pancode-history-pacing-");
		try {
			const repoDir = join(env.dir, "project");
			mkdirSync(join(repoDir, ".git"), { recursive: true });
			mkdirSync(join(repoDir, "scripts"), { recursive: true });
			writeFileSync(join(repoDir, "scripts", "check.mjs"), 'console.log("ok");\n', { mode: 0o755 });
			const root = realpathSync(repoDir);
			const dataDir = pancodeDataDir();
			const stateDir = pancodeStateDir();
			const promotedCmd = "node scripts/check.mjs --verify";
			const promotedSeg = commandSegment(promotedCmd, root);
			ok(promotedSeg);
			const promotedClaim = claimCommand(promotedSeg);
			ok(promotedClaim);
			const seeded = await recordClaimSession(dataDir, {
				sessionId: "s-author",
				cwd: root,
				lesson: `Run \`${promotedCmd}\` for checks.`,
				claim: { kind: "command", command: promotedClaim },
				receipts: [{ command: promotedCmd, ok: true }],
			});
			ok(seeded.record);
			strictEqual(seeded.record.approved, false);

			const makeSlice = (sessionId: string, command: string, okRun = true): HistoryReviewSlice => ({
				sessionId,
				root,
				text: `1. ok: ${command}`,
				succeededCommands: new Set(okRun ? [command] : []),
				observedReads: new Map(),
				commandRuns: [{ command, ok: okRun, diagnostic: "" }],
				hasFailure: false,
				advance: { key: sessionId, cursor: { offset: 1, size: 1, identity: sessionId }, seenCalls: [] },
			});
			const slices: HistoryReviewSlice[] = [
				makeSlice("s-replay-1", promotedCmd),
				makeSlice("s-replay-2", promotedCmd),
				makeSlice("s-model-1", "APP_STEP=1 node scripts/check.mjs --step-1"),
				makeSlice("s-model-2", "APP_STEP=2 node scripts/check.mjs --step-2"),
				makeSlice("s-model-3", "APP_STEP=3 node scripts/check.mjs --step-3"),
			];
			let reviewed = 0;
			let calls = 0;
			const feedback = new MemoryLessonFeedback({
				dataDir: () => dataDir,
				stateDir: () => stateDir,
				session: () => ({ id: "s-live", cwd: root }),
				notice: () => {},
				diagnostic: () => {},
			});
			const miner = createHistoryMiner({
				enabled: () => true,
				dataDir: () => dataDir,
				workspaceRoot: () => root,
				historySource: () => ({
					repositoryKey: root,
					next: () => ({
						slice: slices[reviewed] ?? null,
						exhausted: reviewed >= slices.length,
					}),
					commit: () => {
						reviewed += 1;
					},
				}),
				client: {
					getModelClient: () => ({
						complete: async () => {
							calls += 1;
							const cmd = `APP_STEP=${calls} node scripts/check.mjs --step-${calls}`;
							return {
								text: `<operations>[{"op":"save_lesson","content":"Run \`${cmd}\` for step ${calls}.","command":"${cmd}"},{"op":"save_lesson","content":"Ungrounded prose with no command or source."}]</operations>\n<no_intervention/>`,
							};
						},
					}),
					getModelMaxTokens: (configured) => configured,
					backgroundEndpointBusy: () => false,
				},
				settings: () => ({ maxTokens: 512, timeoutMs: 5000 }),
				getKeptLessons: () => [],
				onHistoryLessons: (input) => feedback.fileHistory(input),
				onHistoryObservations: (inputs) => feedback.observeHistoryHeld(inputs),
			});
			let foreground = true;
			const guardian = createMemoryGuardian({
				enabled: () => true,
				isForegroundActive: () => foreground,
				live: { pendingWork: () => false, runIdleStep: async () => "none", stepInFlight: () => false },
				history: miner,
				onStateChange: () => {},
				scopeKey: () => "scope",
			});
			try {
				// Turn 1 active foreground never launches history mining.
				guardian.wake("turn-start");
				await new Promise((resolve) => setTimeout(resolve, 25));
				strictEqual(calls, 0);
				strictEqual(reviewed, 0);
				foreground = false;

				const stepAt = (idleMs: number) =>
					miner.runIdleStep({
						idleMs,
						scopeKey: "scope",
						signal: new AbortController().signal,
						isCurrent: () => true,
						onBusy: () => {},
					});
				// Stage B promotes the pending command note across two distinct sessions with 0 model calls.
				await stepAt(2_000);
				await stepAt(2_000);
				strictEqual(calls, 0);
				const afterReplay = (await loadMemoryRecords(dataDir)).find((record) => record.id === seeded.record?.id);
				strictEqual(afterReplay?.approved, true, "historical receipts promote the pending note without a model call");
				strictEqual(afterReplay?.approval?.by, "guardian");

				// Stage C waits until 20 s idle, caps at 2 model calls per idle period, drops ungrounded notes, and resets on turn-end.
				const held = await stepAt(5_000);
				strictEqual(held.outcome, "none");
				strictEqual(held.nextDelayMs, 15_000);
				strictEqual(calls, 0);
				await stepAt(20_000);
				const second = await stepAt(20_000);
				strictEqual(calls, 2);
				ok((second.nextDelayMs ?? 0) >= 60_000, "second model call enters discovery backoff");
				miner.onWake("step-settled");
				const capped = await stepAt(20_000);
				strictEqual(capped.outcome, "none");
				strictEqual(calls, 2, "a wake inside backoff buys no extra call");
				miner.onWake("turn-end");
				await stepAt(20_000);
				strictEqual(calls, 3);
				const records = await loadMemoryRecords(dataDir);
				strictEqual(
					records.some((record) => record.lesson.includes("Ungrounded prose")),
					false,
					"ungrounded model notes are never filed",
				);
				ok(records.some((record) => record.lesson.includes("--step-1") && record.claim?.kind === "command"));
			} finally {
				guardian.dispose();
			}
		} finally {
			env.restore();
		}
	});

	it("the footer keeps a burst's first start time across short gaps and starts over after a long one", () => {
		const handlers = new Map<string, (payload: unknown, context?: unknown) => void>();
		let now = 1_000;
		const tracker = createBackgroundCallTracker(
			{
				subscribe: (kind: string, handler: (payload: unknown, context?: unknown) => void) => {
					handlers.set(kind, handler);
					return () => {};
				},
			} as never,
			() => {},
			() => now,
		);
		const start = (callId: string) =>
			handlers.get("call.started")?.({ callId, connection: { requestedModel: "m" } }, { agent: { role: "memory" } });
		const settle = (callId: string) => handlers.get("call.settled")?.({ callId });
		start("a");
		now += 200;
		settle("a");
		now += 40;
		start("b");
		strictEqual(tracker.active()[0]?.startedAt, 1_000);
		settle("b");
		now += 60_000;
		start("c");
		strictEqual(tracker.active()[0]?.startedAt, now);
	});

	it("a 409 stops memory with one route-stopped notice, no chat fallback, and resumes on a resident probe", async () => {
		const SLOT = "node-b/cold-memory-test";
		const CHAT = "node-a/chat-memory-test";
		const COLD = `409 model_not_resident: ${SLOT} is not loaded`;
		const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const notices: RuntimeNoticePayload[] = [];
		const unsubscribe = telemetryHub().subscribe("runtime.notice_raised", (payload) => {
			if (payload.connectionId === "cold-memory-lab") notices.push(payload);
		});
		const faux = registerEngineFauxProvider({
			api: "memory-cold-route-test",
			models: [SLOT, CHAT].map((id) => ({ id, contextWindow: 100_000, maxTokens: 2048 })),
			tokensPerSecond: 0,
		});
		const sent: string[] = [];
		let slotResident = false;
		faux.setResponses(
			Array.from(
				{ length: 8 },
				() => (_c: unknown, _o: unknown, _s: unknown, model: { api: string; provider: string; id: string }) => {
					sent.push(model.id);
					const cold = model.id === SLOT && !slotResident;
					return {
						role: "assistant" as const,
						content: cold ? [] : [{ type: "text" as const, text: "<operations>[]</operations>\n<no_intervention/>" }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						stopReason: cold ? ("error" as const) : ("stop" as const),
						...(cold ? { errorMessage: COLD } : {}),
						timestamp: Date.now(),
						usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: ZERO },
					};
				},
			),
		);
		const caps = {
			...EMPTY_CAPABILITIES,
			chat: true,
			tools: true,
			streaming: true,
			contextWindow: 100_000,
			maxTokens: 2048,
		};
		const runtime = {
			...litellm,
			id: "litellm",
			auth: "none" as const,
			defaultCapabilities: caps,
			synthesizeModel: (_c: unknown, id: string) => ({ ...faux.getModel(id) }),
		};
		const status: {
			connection: { id: string; runtime: string; url: string; defaultModel: string; wireModels: string[] };
			runtime: typeof runtime;
			available: boolean;
			capabilities: typeof caps;
			probeModelCapabilities: Record<string, typeof caps>;
			discoveredModels: string[];
			discoveredModelStates?: Record<string, { state: "loaded" | "unloaded"; detail: string }>;
			discoveredModelsSource: "probe";
			health: { status: "healthy"; lastCheckAt: string; lastError: null; latencyMs: number };
		} = {
			connection: {
				id: "cold-memory-lab",
				runtime: "litellm",
				url: "http://127.0.0.1:0",
				defaultModel: CHAT,
				wireModels: [SLOT, CHAT],
			},
			runtime,
			available: true,
			capabilities: caps,
			probeModelCapabilities: { [SLOT]: caps, [CHAT]: caps },
			discoveredModels: [SLOT, CHAT],
			discoveredModelsSource: "probe",
			health: { status: "healthy", lastCheckAt: new Date().toISOString(), lastError: null, latencyMs: 1 },
		};
		const providers = {
			list: () => [status],
			getConnection: (id: string) => (id === "cold-memory-lab" ? status.connection : null),
			getRuntime: (id: string) => (id === "litellm" ? runtime : null),
			probeConnection: async () => status,
			getDetectedReasoning: () => null,
			knowledgeBase: null,
		} as never;
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [status.connection];
		settings.routes = { use: "local" };
		settings.routeSets = { local: { main: `cold-memory-lab/${CHAT}`, memory: `cold-memory-lab/${SLOT}` } };
		const request = (): TaskMemoryModelRequest => ({
			purpose: "memory.history",
			systemPrompt: "stub",
			userPrompt: redactForMemoryRoute("stub"),
			maxTokens: 128,
			signal: new AbortController().signal,
		});
		try {
			const routing = createBackgroundMemoryRouting(providers, () => settings, telemetryHub(), undefined, true);
			const client = routing.getModelClient();
			ok(client);
			await rejects(client.complete(request()), /model_not_resident/);
			strictEqual(routing.getModelClient(), null);
			deepStrictEqual(sent, [SLOT]);
			const stoppedNotices = notices.filter((n) => n.kind === "route-stopped");
			strictEqual(stoppedNotices.length, 1);
			strictEqual(stoppedNotices[0]?.level, "error");
			match(stoppedNotices[0]?.message ?? "", /Memory stopped on cold-memory-lab\/node-b\/cold-memory-test/);
			match(stoppedNotices[0]?.message ?? "", /model_not_resident/);

			slotResident = true;
			status.discoveredModelStates = { [SLOT]: { state: "loaded", detail: "loaded" } };
			releaseResidentColdRoutes(status);
			releaseResidentColdRoutes(status);
			const resumedNotices = notices.filter((n) => n.kind === "route-resumed");
			strictEqual(resumedNotices.length, 1);
			strictEqual(resumedNotices[0]?.level, "info");
			const resumed = routing.getModelClient();
			ok(resumed);
			const answer = await resumed.complete(request());
			ok(answer.text.length > 0);
			deepStrictEqual(sent, [SLOT, SLOT]);
		} finally {
			status.discoveredModelStates = { [SLOT]: { state: "loaded", detail: "loaded" } };
			releaseResidentColdRoutes(status);
			unsubscribe();
			faux.unregister();
		}
	});
});

describe("memory forget primitive (M1)", () => {
	const dirs: string[] = [];
	const setup = () => {
		const mk = () => {
			const dir = mkdtempSync(join(tmpdir(), "pancode-memory-forget-"));
			dirs.push(dir);
			return dir;
		};
		return { dataDir: mk(), repo: realpathSync(mk()) };
	};
	const opBy = (surface = "cli", sessionId: string | null = "s-op"): MemoryDecisionBy => ({
		actor: "operator",
		sessionId,
		surface,
	});
	const remember = (
		dataDir: string,
		repo: string,
		text: string,
		extra: Partial<Parameters<typeof rememberOperatorStatement>[1]> = {},
	) =>
		rememberOperatorStatement(dataDir, { text, kind: "rule", scope: "project", cwd: repo, sessionId: "s1", ...extra });
	const note = (id: string, overrides: Partial<MemoryRecord>): MemoryRecord => ({
		id,
		scope: "repo",
		key: id,
		lesson: id,
		evidenceRefs: ["session:s1"],
		appliesWhen: [],
		avoidWhen: [],
		confidence: 0.6,
		createdAt: "2026-12-01T00:00:00.000Z",
		approved: false,
		...overrides,
	});
	const idsOf = async (dataDir: string) => (await loadMemoryRecords(dataDir)).map((r) => r.id);

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("1. drop removes record, journals before image, blocks claim and text recapture, and operator restatement lifts it", async () => {
		const { dataDir, repo } = setup();
		writeFileSync(join(repo, "tool.mjs"), "process.exit(0);\n");
		const cmd = "node tool.mjs --check";
		const seg = commandSegment(cmd, repo);
		ok(seg);
		const pattern = claimCommand(seg);
		ok(pattern);
		const claim: MemoryClaim = { kind: "command", command: pattern };
		const lesson = `Always run \`${cmd}\` before merging.`;

		const initial = await recordClaimSession(dataDir, {
			sessionId: "s1",
			cwd: repo,
			lesson,
			claim,
			receipts: [{ command: cmd, ok: true }],
			now: new Date("2026-12-01T00:00:00.000Z"),
		});
		ok(initial.record);
		const key = forgetKey(initial.record);

		const dropped = await forgetMemory(dataDir, {
			ids: [initial.record.id],
			mode: "drop",
			by: opBy(),
			reason: "no longer valid",
			now: new Date("2026-12-02T00:00:00.000Z"),
		});
		ok(dropped.decisionId);
		deepStrictEqual(dropped.dropped, [initial.record.id]);
		deepStrictEqual(await idsOf(dataDir), []);
		ok((readMemoryTombstones(dataDir).get(key)?.at ?? null) !== null);
		const decisions = readMemoryDecisions(dataDir);
		strictEqual(decisions.length, 1);
		strictEqual(decisions[0]?.op, "drop");
		deepStrictEqual(decisions[0]?.items[0]?.before, initial.record);

		const byClaim = await recordClaimSession(dataDir, {
			sessionId: "s2",
			cwd: repo,
			lesson: `Different wording for \`${cmd}\`.`,
			claim,
			receipts: [{ command: cmd, ok: true }],
			now: new Date("2026-12-03T00:00:00.000Z"),
		});
		strictEqual(byClaim.record, null);
		strictEqual(byClaim.created, false);
		match(byClaim.refused ?? "", /the operator asked PanCode to forget this on 2026-12-02; not stored/u);

		await rejects(
			writeAgentNote(dataDir, {
				sessionId: "s3",
				cwd: repo,
				args: { note: lesson },
				evidence: null,
				now: new Date("2026-12-03T01:00:00.000Z"),
			}),
			/the operator asked PanCode to forget this on 2026-12-02; not stored/u,
		);
		deepStrictEqual(await idsOf(dataDir), []);

		const restated = await remember(dataDir, repo, lesson, {
			sessionId: "s4",
			now: new Date("2026-12-04T00:00:00.000Z"),
		});
		strictEqual(restated.record.approved, true);
		strictEqual((await idsOf(dataDir)).length, 1);
		strictEqual(readMemoryTombstones(dataDir).get(key)?.at ?? null, null);
		strictEqual(readMemoryDecisions(dataDir).at(-1)?.op, "lift");
	});

	it("2. undo restores from journal with no in-memory capture; undo after purge is refused with a reason", async () => {
		const { dataDir, repo } = setup();
		const stored = await remember(dataDir, repo, "Use pnpm with --config.verify-deps-before-run=false in worktrees", {
			now: new Date("2026-12-01T00:00:00.000Z"),
		});
		const drop = await forgetMemory(dataDir, {
			ids: [stored.record.id],
			mode: "drop",
			by: opBy("cli", null),
			reason: "wrong target",
			now: new Date("2026-12-02T00:00:00.000Z"),
		});
		ok(drop.decisionId);
		deepStrictEqual(await idsOf(dataDir), []);

		const restored = await undoForget(dataDir, drop.decisionId, opBy("cli", null), {
			now: new Date("2026-12-03T00:00:00.000Z"),
		});
		ok(restored.decisionId);
		deepStrictEqual(restored.restored, [stored.record.id]);
		deepStrictEqual(await loadMemoryRecords(dataDir), [stored.record]);

		const purged = await forgetMemory(dataDir, {
			ids: [stored.record.id],
			mode: "drop",
			by: opBy("cli", null),
			reason: "erase immediately",
			purge: true,
			now: new Date("2026-12-04T00:00:00.000Z"),
		});
		ok(purged.decisionId);
		const purgeEntry = readMemoryDecisions(dataDir, { id: purged.decisionId })[0];
		strictEqual(purgeEntry?.purged, true);
		strictEqual(purgeEntry?.items[0]?.before, undefined);

		const refused = await undoForget(dataDir, purged.decisionId, opBy("cli", null), {
			now: new Date("2026-12-05T00:00:00.000Z"),
		});
		strictEqual(refused.decisionId, null);
		deepStrictEqual(refused.restored, []);
		match(refused.refused[0]?.why ?? "", /purged/u);
		deepStrictEqual(await idsOf(dataDir), []);
	});

	it("3. distill with expect revisions writes nothing on mismatch, else replaces sources with distilledFrom and union of evidence refs in one write", async () => {
		const { dataDir, repo } = setup();
		const repository = canonicalMemoryRepositoryIdentity(repo);
		ok(repository);
		const cmdRef = commandEvidenceRef("pnpm test");
		const srcRef = sourceEvidenceRef("src/index.ts", "export const main = 1;");
		const appliesWhen = [`repository:canonical-path:${repository.key}`];
		const a = note("mem-1111111111111111", {
			lesson: "Run `pnpm test` for unit verification.",
			evidenceRefs: ["session:s1", cmdRef],
			appliesWhen,
			repository,
			provenance: { sourceKind: "evidence", evidenceId: "session:s1", sourceSessionId: "s1" },
		});
		const b = note("mem-2222222222222222", {
			lesson: "Entry point lives in `src/index.ts`.",
			evidenceRefs: ["session:s2", srcRef],
			appliesWhen,
			createdAt: "2026-12-01T01:00:00.000Z",
			repository,
			provenance: { sourceKind: "evidence", evidenceId: "session:s2", sourceSessionId: "s2" },
		});
		await insertMemoryRecordIfAbsent(dataDir, a);
		await insertMemoryRecordIfAbsent(dataDir, b);
		const [revA, revB] = [memoryRevision(a), memoryRevision(b)];
		const base = {
			ids: [a.id, b.id],
			mode: "consolidate" as const,
			by: opBy("cli", "s-distill"),
			reason: "distill test notes",
			into: { lesson: "Run `pnpm test` against `src/index.ts`." },
		};

		const stale = await forgetMemory(dataDir, { ...base, expect: { [a.id]: revA, [b.id]: "0000000000000000" } });
		strictEqual(stale.decisionId, null);
		deepStrictEqual(stale.dropped, []);
		strictEqual(stale.created, undefined);
		strictEqual(stale.refused[0]?.id, b.id);
		strictEqual((await idsOf(dataDir)).length, 2);
		strictEqual(readMemoryDecisions(dataDir).length, 0);

		const okResult = await forgetMemory(dataDir, {
			...base,
			expect: { [a.id]: revA, [b.id]: revB },
			now: new Date("2026-12-05T00:00:00.000Z"),
		});
		ok(okResult.decisionId);
		deepStrictEqual(okResult.dropped, [a.id, b.id]);
		ok(okResult.created);
		strictEqual(okResult.created.approved, true);
		strictEqual(okResult.created.provenance?.sourceKind, "distilled");
		strictEqual(okResult.created.provenance?.distilledBy, "operator");
		deepStrictEqual(
			okResult.created.provenance?.distilledFrom?.map(({ id, revision }) => ({ id, revision })),
			[
				{ id: a.id, revision: revA },
				{ id: b.id, revision: revB },
			],
		);
		for (const ref of [cmdRef, srcRef, "operator:s-distill"]) ok(okResult.created.evidenceRefs.includes(ref));
		deepStrictEqual(await idsOf(dataDir), [okResult.created.id]);
		const decisions = readMemoryDecisions(dataDir);
		strictEqual(decisions.length, 1);
		strictEqual(decisions[0]?.op, "distill");
		strictEqual(decisions[0]?.into, okResult.created.id);
	});

	it("4. record is eligible before expiresAt, withdrawn after it without a store write, and dropped by hygiene", async () => {
		const { dataDir, repo } = setup();
		const { record } = await remember(dataDir, repo, "Freeze release branch during RC week", {
			expiresAt: "2026-12-15T00:00:00.000Z",
			now: new Date("2026-12-08T00:00:00.000Z"),
		});
		let clock = new Date("2026-12-14T23:59:00.000Z");
		const reader = createMemoryPromptReader({ getDataDir: () => dataDir, relevanceGate: {}, now: () => clock });
		const req = (turnId: string): MemoryPromptRequest => ({
			turnId,
			sessionAuthority: "sess-1",
			cwd: repo,
			connectionId: "local",
			runtimeId: "rt-1",
			modelId: "m-1",
			taskText: "release",
			activePaths: [],
		});

		strictEqual(memoryRecordEligible(record, clock), true);
		strictEqual(memoryRecordStanding(record, clock), "eligible");
		ok(reader(req("t1")).includes(`[${record.id}]`));

		clock = new Date("2026-12-15T00:00:01.000Z");
		strictEqual(memoryRecordEligible(record, clock), false);
		strictEqual(memoryRecordStanding(record, clock), "withdrawn");
		strictEqual(reader(req("t2")).includes(`[${record.id}]`), false);
		deepStrictEqual(await idsOf(dataDir), [record.id], "still on disk until hygiene runs");

		const hygiene = await runMemoryHygiene(dataDir, { now: clock });
		deepStrictEqual(hygiene.expired, [record.id]);
		deepStrictEqual(await idsOf(dataDir), []);
		strictEqual(readMemoryDecisions(dataDir).at(-1)?.op, "expire");
	});

	it("5. hygiene leaves an operator-approved record of any age untouched", async () => {
		const { dataDir, repo } = setup();
		const repository = canonicalMemoryRepositoryIdentity(repo);
		ok(repository);
		const appliesWhen = [`repository:canonical-path:${repository.key}`];
		const ancientOp = note("mem-aaaaaaaaaaaaaaaa", {
			scope: "global",
			lesson: "Never force-push main.",
			evidenceRefs: ["operator:s0"],
			confidence: 1,
			createdAt: "2016-01-01T00:00:00.000Z",
			lastVerifiedAt: "2016-01-01T00:00:00.000Z",
			approved: true,
			approval: { by: "operator", at: "2016-01-01T00:00:00.000Z" },
			provenance: { sourceKind: "operator-stated", statedKind: "rule", sourceSessionId: "s0" },
		});
		const oldGuardian = note("mem-bbbbbbbbbbbbbbbb", {
			lesson: "Old guardian lesson.",
			evidenceRefs: ["session:s1", commandEvidenceRef("pnpm lint")],
			appliesWhen,
			createdAt: "2026-01-01T00:00:00.000Z",
			lastVerifiedAt: "2026-01-01T00:00:00.000Z",
			approved: true,
			approval: { by: "guardian", at: "2026-01-01T00:00:00.000Z" },
			repository,
		});
		const oldNote = note("mem-cccccccccccccccc", {
			lesson: "Old unapproved note.",
			evidenceRefs: ["session:s2", commandEvidenceRef("pnpm build")],
			appliesWhen,
			createdAt: "2026-10-01T00:00:00.000Z",
			repository,
		});
		for (const record of [ancientOp, oldGuardian, oldNote]) await insertMemoryRecordIfAbsent(dataDir, record);

		const hygiene = await runMemoryHygiene(dataDir, { now: new Date("2026-12-10T00:00:00.000Z") });
		deepStrictEqual(hygiene.expired.sort(), [oldGuardian.id, oldNote.id].sort());
		deepStrictEqual(await idsOf(dataDir), [ancientOp.id]);
	});

	it("6. a journal line whose record is still in records.json reads as forgotten and is removed by the next write", async () => {
		const { dataDir, repo } = setup();
		const r1 = await remember(dataDir, repo, "First durable fact", {
			kind: "fact",
			now: new Date("2026-12-01T00:00:00.000Z"),
		});
		const r2 = await remember(dataDir, repo, "Second durable fact", {
			kind: "fact",
			now: new Date("2026-12-01T00:01:00.000Z"),
		});

		writeFileSync(
			memoryDecisionsPath(dataDir),
			`${JSON.stringify({
				v: MEMORY_DECISIONS_VERSION,
				id: "dec-0000000000000001",
				at: "2026-12-02T00:00:00.000Z",
				by: opBy("cli", "s1"),
				op: "drop",
				items: [{ id: r1.record.id, key: forgetKey(r1.record), before: r1.record }],
				reason: "crash test",
			})}\n`,
		);

		deepStrictEqual(await idsOf(dataDir), [r2.record.id]);
		deepStrictEqual(
			readMemoryStoreSnapshot(dataDir).records.map((r) => r.id),
			[r2.record.id],
		);

		const r3 = await remember(dataDir, repo, "Third durable fact", {
			kind: "fact",
			sessionId: "s2",
			now: new Date("2026-12-03T00:00:00.000Z"),
		});
		const rawOnDisk = JSON.parse(readFileSync(memoryStorePath(dataDir), "utf8")) as { records: MemoryRecord[] };
		deepStrictEqual(rawOnDisk.records.map((r) => r.id).sort(), [r2.record.id, r3.record.id].sort());
	});

	it("7. memorySectionDelta emits one withdrawal line for a dropped id carried by a frozen section, and not twice", async () => {
		const { dataDir, repo } = setup();
		const r1 = await remember(dataDir, repo, "Use strict ESM imports");
		const r2 = await remember(dataDir, repo, "Keep biome clean");
		const frozen = renderMemoryPromptSection([r1.record, r2.record]);

		await forgetMemory(dataDir, { ids: [r1.record.id], mode: "drop", by: opBy("slash", "s1"), reason: "dropped" });
		const liveRecords = await loadMemoryRecords(dataDir);
		const byId = new Map(liveRecords.map((r) => [r.id, r]));
		const standings = new Map([
			[r1.record.id, memoryRecordStanding(byId.get(r1.record.id))],
			[r2.record.id, memoryRecordStanding(byId.get(r2.record.id))],
		]);
		const live = renderMemoryPromptSection(liveRecords);
		const firstDelta = memorySectionDelta(frozen, live, [], standings);
		ok(firstDelta.includes(`- [${r1.record.id}] withdrawn. Do not use this memory record.`));
		strictEqual(firstDelta.includes(r2.record.id), false);
		strictEqual(memorySectionDelta(frozen, live, [firstDelta], standings), "");
	});

	it("8. a typed forget with two equally scored candidates refuses and lists them", async () => {
		const { dataDir, repo } = setup();
		const a = await remember(dataDir, repo, "Run build command for frontend assets", { kind: "command" });
		const b = await remember(dataDir, repo, "Run build command for backend server", { kind: "command" });

		const result = resolveForgetCandidate("build command", [
			{ id: a.record.id, text: a.record.lesson },
			{ id: b.record.id, text: b.record.lesson },
		]);
		strictEqual(result.status, "ambiguous");
		strictEqual(result.candidates.length, 2);
		match(result.message, /1\.\s+\[mem-/u);
		match(result.message, /2\.\s+\[mem-/u);
		ok(result.message.includes(a.record.id));
		ok(result.message.includes(b.record.id));
		strictEqual((await idsOf(dataDir)).length, 2);
		strictEqual(readMemoryDecisions(dataDir).length, 0);
	});

	it("9. a forgotten lesson settles its task, a bare undo takes the operator's decision, and an undone expiry stays", async () => {
		const { dataDir, repo } = setup();
		const stateDir = setup().dataDir;
		const now = new Date("2026-12-10T00:00:00.000Z");
		const lesson = "In src/config.ts, settings load from `loadLayeredSettings(cwd)`.";
		const repository = canonicalMemoryRepositoryIdentity(repo);
		ok(repository);
		const forgotten = note("mem-1111111111111111", { lesson, repository });
		const oldNote = note("mem-cccccccccccccccc", { scope: "global", createdAt: "2026-10-01T00:00:00.000Z" });
		for (const record of [forgotten, oldNote]) await insertMemoryRecordIfAbsent(dataDir, record);
		const drop = await forgetMemory(dataDir, { ids: [forgotten.id], mode: "drop", by: opBy(), reason: "x" });

		mkdirSync(join(repo, "src"));
		writeFileSync(join(repo, "src/config.ts"), "export const x = loadLayeredSettings(cwd);\n");
		const scope = { sessionId: "s1", branchAnchorTurnId: null };
		const source = {
			revision: "r1",
			refs: [],
			text: "t",
			succeededCommands: new Set<string>(),
			observedReads: new Map([["src/config.ts", ["loadLayeredSettings(cwd)"]]]),
			commandRuns: [],
		};
		const at = "2026-12-10T00:00:00.000Z";
		const candidate = {
			id: "tm-k-1",
			kind: "knowledge",
			durable: true,
			content: lesson,
			createdAt: at,
			lastTouchedAt: at,
			injectionCount: 0,
			evidenceSource: { path: "src/config.ts", quote: "loadLayeredSettings(cwd)" },
		};
		mkdirSync(join(stateDir, "memory", "retention"), { recursive: true });
		writeFileSync(
			retentionPath(stateDir, scope, source),
			JSON.stringify({
				version: 1,
				phase: "pending",
				reason: "store-error",
				extracted: 1,
				retained: [],
				attempts: 2,
				revision: "r1",
				candidates: [candidate],
			}),
		);
		const settled = await retainCompletedTask({
			stateDir,
			dataDir,
			cwd: repo,
			scope,
			source,
			bank: new TaskMemoryBank(),
			client: { complete: async () => ({ text: "<operations>[]</operations>\n<no_intervention/>" }) },
			maxTokens: 300,
			timeoutMs: 5000,
			signal: new AbortController().signal,
			isCurrent: () => true,
		});
		deepStrictEqual([settled.phase, settled.reason], ["gated", "forgotten-by-operator"]);

		deepStrictEqual((await runMemoryHygiene(dataDir, { now })).expired, [oldNote.id]);
		const decisions = readMemoryDecisions(dataDir);
		const expiry = decisions.at(-1);
		strictEqual(expiry?.op, "expire");
		strictEqual(latestOperatorUndoable(decisions)?.id, drop.decisionId);
		await undoForget(dataDir, expiry.id, opBy(), { now });
		deepStrictEqual((await runMemoryHygiene(dataDir, { now: new Date(now.getTime() + 60_000) })).expired, []);
		deepStrictEqual(await idsOf(dataDir), [oldNote.id]);
	});
});

describe("memory tiers (M3)", () => {
	const dirs: string[] = [];
	const mk = () => {
		const dir = mkdtempSync(join(tmpdir(), "pancode-memory-tiers-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("1. a fix pair arms the step, dispose queues it with no model call, and a second runtime's guardian runs one memory.retain on it", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const stateDir = mk();
		const dataDir = mk();
		const repo = realpathSync(mk());
		writeFileSync(join(repo, "check.mjs"), "process.exit(0);\n");
		const source = {
			revision: "rev-fix-1",
			text: "1. FAILED: node check.mjs\n2. ok: node check.mjs --ok",
			refs: ["session:s-headless"],
			succeededCommands: new Set(["node check.mjs --ok"]),
			observedReads: new Map<string, readonly string[]>(),
			commandRuns: [
				{ command: "node check.mjs", ok: false, diagnostic: "missing --ok" },
				{ command: "node check.mjs --ok", ok: true, diagnostic: "" },
			],
			callIds: ["call-1"],
		};
		const scope = { sessionId: "s-headless", branchAnchorTurnId: null };
		const liveSettings = {
			enabled: true,
			everyNTools: 10,
			windowSteps: 10,
			maxTokens: 512,
			timeoutMs: 5000,
			surfaces: { bank: "rules" as const, correct: "rules" as const, lessons: "side" as const },
		};
		const runtimeSettings = {
			enabled: true,
			maxOutputTokens: 512,
			timeoutMs: 5000,
			surfaces: {
				observe: "off" as const,
				delivery: "decision" as const,
				lessons: "side" as const,
				history: "off" as const,
			},
		};

		let callsA = 0;
		const runtimeA = new MemoryRuntime();
		const regA = runtimeA.createIntervention({
			workspaceRoot: () => repo,
			deliversDeferredReminders: false,
			getSettings: () => liveSettings,
		});
		runtimeA.configure({
			stateDir: () => stateDir,
			dataDir: () => dataDir,
			cwd: () => repo,
			currentSession: () => ({ id: "s-headless", cwd: repo }),
			source: () => null,
			lessonSource: () => source,
			settings: () => runtimeSettings,
			client: {
				getModelClient: () => ({
					complete: async () => {
						callsA += 1;
						return { text: "" };
					},
				}),
				getModelMaxTokens: (max) => max,
				backgroundEndpointBusy: () => false,
			},
		});
		regA.bindCommitScope(scope);
		regA.evaluate({ hook: "turn_start", sessionId: "s-headless", text: "Run repo check" });
		regA.evaluate({
			hook: "after_tool",
			sessionId: "s-headless",
			toolName: "bash",
			toolArgs: { command: "node check.mjs" },
			metadata: { resultKind: "error", errorMessage: "missing --ok" },
			toolResultDetails: { outcome: "error", exitCode: 1 },
		});
		regA.evaluate({
			hook: "after_tool",
			sessionId: "s-headless",
			toolName: "bash",
			toolArgs: { command: "node check.mjs --ok" },
			metadata: { resultKind: "ok" },
			toolResultDetails: { outcome: "success", exitCode: 0 },
		});
		strictEqual(regA.sideArmCount(), 1);
		runtimeA.dispose();
		strictEqual(callsA, 0, "dispose queues the task without a model call");
		const markers = readdirSync(join(stateDir, "memory", "retention")).filter((name) => name.endsWith(".json"));
		strictEqual(markers.length, 1);

		const purposes: string[] = [];
		const clientB = {
			getModelClient: () => ({
				complete: async (request: TaskMemoryModelRequest) => {
					purposes.push(request.purpose);
					return {
						text:
							'<operations>[{"op":"save_lesson","content":"Run `node check.mjs --ok` to pass the repo check.","command":"node check.mjs --ok"}]</operations>\n<no_intervention/>',
					};
				},
			}),
			getModelMaxTokens: (max: number) => max,
			backgroundEndpointBusy: () => false,
		};
		const runtimeB = new MemoryRuntime();
		const regB = runtimeB.createIntervention({
			workspaceRoot: () => repo,
			getSettings: () => liveSettings,
		});
		runtimeB.configure({
			stateDir: () => stateDir,
			dataDir: () => dataDir,
			cwd: () => repo,
			currentSession: () => ({ id: "s-attended", cwd: repo }),
			source: () => null,
			lessonSource: () => null,
			closedLessonSource: (sessionId) => (sessionId === "s-headless" ? { scope, source } : null),
			settings: () => runtimeSettings,
			client: clientB,
		});
		const guardianB = runtimeB.startGuardian({
			enabled: () => true,
			isForegroundActive: () => false,
			live: regB,
			historySource: () => null,
			client: clientB,
			settings: () => ({ maxTokens: 512, timeoutMs: 5000 }),
			workspaceRoot: () => repo,
			onStateChange: () => {},
			scopeKey: () => "s-attended",
		});
		try {
			guardianB.wake("settings");
			for (let round = 0; round < 50; round += 1) {
				t.mock.timers.tick(0);
				await new Promise((resolve) => setImmediate(resolve));
			}
			deepStrictEqual(purposes, ["memory.retain"]);
		} finally {
			runtimeB.dispose();
		}
	});

	it("2. three linked notes become a proposal, while a malformed answer, an id outside the cluster or a single id writes nothing", async () => {
		const dataDir = mk();
		const repo = realpathSync(mk());
		const repository = canonicalMemoryRepositoryIdentity(repo);
		ok(repository);
		const now = new Date("2026-12-10T00:00:00.000Z");
		const mkNote = (hex: string, lesson: string): MemoryRecord => ({
			id: `mem-${hex}`,
			scope: "repo",
			key: `note:${hex}`,
			lesson,
			evidenceRefs: ["session:s1"],
			appliesWhen: [],
			avoidWhen: [],
			confidence: 0.6,
			createdAt: "2026-12-09T00:00:00.000Z",
			approved: false,
			repository,
		});
		const n1 = mkNote("0000000000000001", "Run `pnpm run build` before tests that spawn the CLI.");
		const n2 = mkNote("0000000000000002", "Smoke tests read dist/, so run `pnpm run build` first.");
		const n3 = mkNote("0000000000000003", "CLI contract checks fail on stale dist/ until `pnpm run build` runs.");
		for (const record of [n1, n2, n3]) await insertMemoryRecordIfAbsent(dataDir, record);

		const cluster = nextDistillCluster(await loadMemoryRecords(dataDir), {
			repository,
			now,
			declined: new Set(),
			skip: () => false,
		});
		ok(cluster);
		strictEqual(cluster.members.length, 3);

		const runWith = (text: string) =>
			distillCluster(
				dataDir,
				cluster,
				{ route: { connectionId: "litellm", modelId: "gemma" }, complete: async () => ({ text }) },
				{ signal: new AbortController().signal, timeoutMs: 5000, now },
			);

		strictEqual((await runWith("not valid json")).kind, "declined");
		strictEqual((await loadMemoryRecords(dataDir)).length, 3);

		strictEqual(
			(
				await runWith(
					JSON.stringify({
						text: "Run `pnpm run build` before CLI tests.",
						kind: "rule",
						drop: [n1.id, "mem-ffffffffffffffff"],
					}),
				)
			).kind,
			"declined",
		);
		strictEqual((await loadMemoryRecords(dataDir)).length, 3);

		strictEqual(
			(await runWith(JSON.stringify({ text: "Run `pnpm run build` before CLI tests.", kind: "rule", drop: [n1.id] })))
				.kind,
			"declined",
		);
		strictEqual((await loadMemoryRecords(dataDir)).length, 3);

		const proposed = await runWith(
			JSON.stringify({
				text: "CLI tests read dist/, so run `pnpm run build` first.",
				kind: "rule",
				drop: [n1.id, n2.id, n3.id],
			}),
		);
		strictEqual(proposed.kind, "proposed");
		strictEqual(proposed.record.approved, false);
		strictEqual(proposed.record.provenance?.sourceKind, "distilled");
		strictEqual(proposed.record.supersedes?.length, 3);
		strictEqual((await loadMemoryRecords(dataDir)).length, 4);
	});

	it("3. the bank interval does not arm while the fold is far, and arms after a fold", () => {
		const reg = createMemoryInterventionRegistration({
			bank: new TaskMemoryBank(),
			foldNear: () => false,
			getSettings: () => ({
				enabled: true,
				everyNTools: 2,
				windowSteps: 10,
				maxTokens: 512,
				timeoutMs: 5000,
				surfaces: { bank: "model", correct: "rules", lessons: "rules" },
			}),
		});
		const step = (path: string) =>
			reg.evaluate({
				hook: "after_tool",
				sessionId: "s1",
				toolName: "read",
				toolArgs: { path },
				metadata: { resultKind: "ok" },
			});
		reg.evaluate({ hook: "turn_start", sessionId: "s1", text: "Inspect files" });
		step("a.ts");
		step("b.ts");
		strictEqual(reg.pendingWork(), false, "fold is far, so the bank interval does not arm");

		reg.evaluate({ hook: "on_compaction" });
		step("c.ts");
		strictEqual(reg.pendingWork(), true, "a fold arms the bank interval even while foldNear stays false");
	});
});
