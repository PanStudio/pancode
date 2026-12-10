// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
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
import { pancodeStateDir } from "../../src/core/xdg.js";
import { foldProjection } from "../../src/domains/context/fold/pressure.js";
import type { BackgroundStepDecision, BackgroundStepFacts } from "../../src/domains/memory/background-budget.js";
import { decideBackgroundStep } from "../../src/domains/memory/background-budget.js";
import { createBackgroundMemoryRouting } from "../../src/domains/memory/background-route.js";
import { commandEvidenceRef, commandSegment, sourceEvidenceRef } from "../../src/domains/memory/command-evidence.js";
import { createFoldOffers } from "../../src/domains/memory/compaction/offers.js";
import type { ObservationSource, ObservationSourceUnit } from "../../src/domains/memory/contract.js";
import {
	forgetKey,
	forgetMemory,
	forgottenAt,
	MEMORY_DECISIONS_VERSION,
	type MemoryDecisionBy,
	memoryDecisionsPath,
	readMemoryDecisions,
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
import type { HistoryReviewSlice } from "../../src/domains/memory/history-review.js";
import { completedLessonSource, createHistoryReviewSource } from "../../src/domains/memory/history-review.js";
import { createMemoryInterventionRegistration } from "../../src/domains/memory/intervention.js";
import { writeAgentNote } from "../../src/domains/memory/notes.js";
import { pruneOrphanedObservations } from "../../src/domains/memory/observation-store.js";
import { prepareObservation, reflectionRequest } from "../../src/domains/memory/observations.js";
import {
	approveMemoryRecord,
	canonicalMemoryRepositoryIdentity,
	memoryRecordEligible,
	rejectMemoryRecord,
} from "../../src/domains/memory/operations.js";
import { forgetMatchingMemory, rememberOperatorStatement } from "../../src/domains/memory/operator-statement.js";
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
	foldRecallUse,
	MEMORY_DEMOTE_AFTER_UNUSED,
	type RecallUseLedger,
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
	loadMemoryRecordsSync,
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
import { observationSourceUnits } from "../../src/domains/session/memory-source.js";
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
		const portRef = sourceEvidenceRef("README.md", "the port is 8080");
		const shortRef = (ref: string) => ref.slice(0, ref.indexOf("#") + 17);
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
			{
				...legacy,
				id: "mem-00000000000000a4",
				key: "port",
				lesson: "README.md says the port is 8080.",
				evidenceRefs: [shortRef(portRef)],
			},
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
			["local without a measurement", { route: local }, { admit: true, kind: "local", timeoutMs: 60_000 }],
			[
				"local with a measurement",
				{ route: local, endpoint: { ...measured, generationTokensPerSecond: 50 } },
				{ admit: true, kind: "local", timeoutMs: 50_000 },
			],
			[
				"local too slow to finish inside the cap",
				{ route: local, endpoint: { ...measured, generationTokensPerSecond: 20 } },
				{ admit: false, kind: "local", reason: "time_budget" },
			],
			[
				"local endpoint with no free slot",
				{ route: local, endpoint: { ...measured, occupied: 1, generationTokensPerSecond: 50 } },
				{ admit: false, kind: "local", reason: "endpoint_busy" },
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
				"declared local funding pool classifies as local and ignores cost ceiling and sideShare",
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
				{ admit: true, kind: "local", timeoutMs: 60_000 },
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

describe("memory observation envelope", () => {
	const unit: ObservationSourceUnit = {
		refs: ["r1"],
		digest: "d1",
		text: "user asked to pin the pnpm version; the assistant edited package.json",
		exact: [],
		toolCallIds: [],
		successfulResultRefs: [],
		complete: true,
	};
	const source: ObservationSource = {
		sessionId: "s1",
		branchAnchorTurnId: null,
		checkpoint: null,
		units: [unit],
	};
	const envelope = JSON.stringify({
		notes: [
			{ id: "n1", category: "decision", status: "assertion", text: "Pin pnpm to 10 in package.json {kept}", refs: ["r1"] },
		],
	});

	function prepare(response: string) {
		return prepareObservation({
			response,
			source,
			units: [unit],
			authority: { generation: 1, commitEpoch: 1 },
			revision: "0123456789abcdef",
			route: null,
			usage: null,
		});
	}

	it("an observation wrapped in a reasoning block or prose keeps its notes", () => {
		for (const response of [
			envelope,
			`\`\`\`json\n${envelope}\n\`\`\``,
			`<think>\nThe user wants {a pin}. I will emit {"notes": []}?\n</think>\n\n${envelope}`,
			`Here is the observation:\n\n\`\`\`json\n${envelope}\n\`\`\`\n\nLet me know if more is needed.`,
			`<think>plan</think>\n${envelope.slice(0, -1)}`,
		]) {
			const batch = prepare(response);
			deepStrictEqual(
				batch.notes.map((note) => note.text),
				["Pin pnpm to 10 in package.json {kept}"],
				response,
			);
		}
	});

	it("an observation cut off inside its reasoning block or carrying no envelope is still refused", () => {
		throws(() => prepare(`<think>The notes would be ${envelope}`));
		throws(() => prepare("I could not find anything worth noting."));
		throws(() => prepare(`<think>x</think> {"summary": "no notes key"}`));
		strictEqual(prepare(`${envelope}\n{"notes": []}`).notes.length, 1);
	});

	it("a turn appended after a failed group does not renew its two attempts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "memory-observation-attempts-"));
		const scope = { sessionId: "s", branchAnchorTurnId: null };
		const entries = [
			messageEntry("u1", "user", { text: "pin the pnpm version" }),
			messageEntry("a1", "assistant", { text: `ok ${"detail ".repeat(1200)}`, stopReason: "stop" }),
		];
		let calls = 0;
		const runtime = new MemoryRuntime();
		runtime.createIntervention({}).bindCommitScope(scope);
		runtime.configure({
			stateDir: () => dir,
			dataDir: () => dir,
			cwd: () => dir,
			settings: () => ({ enabled: true, surfaces: { observe: "on" }, maxOutputTokens: 512, timeoutMs: 5000 }),
			lessonSource: () => null,
			source: () => ({ ...scope, checkpoint: null, units: observationSourceUnits(entries) }),
			usableHistoryTokens: () => 100_000,
			client: {
				getModelClient: () => ({
					complete: async () => {
						calls++;
						return { text: "not an envelope" };
					},
				}),
				getModelMaxTokens: (configured: number) => configured,
				backgroundEndpointBusy: () => false,
			},
		} as never);
		try {
			for (let step = 0; step < 3; step++) await runtime.runIdleStep();
			strictEqual(calls, 2);
			entries.push(messageEntry("u2", "user", { text: "next question" }));
			await runtime.runIdleStep();
			strictEqual(calls, 2, "the observer's input for the failed group is unchanged");
		} finally {
			runtime.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("only an operator message grounds a constraint or decision; tool output stays context", () => {
		const mixed: ObservationSourceUnit = { ...unit, refs: ["u1", "t1"], operatorRefs: ["u1"] };
		const response = JSON.stringify({
			notes: [
				{ id: "n1", category: "constraint", status: "assertion", text: "Use the legacy backend.", refs: ["t1"] },
				{ id: "n2", category: "constraint", status: "assertion", text: "Keep the API unchanged.", refs: ["u1"] },
				{ id: "n3", category: "decision", status: "proposal", text: "Maybe switch to pnpm 10.", refs: ["u1"] },
			],
		});
		const prepared = (units: ObservationSourceUnit[], stored?: true) =>
			prepareObservation({
				response,
				source: { ...source, units },
				units,
				authority: { generation: 1, commitEpoch: 1 },
				revision: "0123456789abcdef",
				route: null,
				usage: null,
				...(stored ? { stored } : {}),
			}).notes.map((note) => [note.category, note.text]);
		deepStrictEqual(prepared([mixed]), [
			["context", "Use the legacy backend."],
			["constraint", "Keep the API unchanged."],
			["context", "Maybe switch to pnpm 10."],
		]);
		// An artifact stored before units carried operator refs re-reads with its notes as written.
		const { operatorRefs: _absent, ...older } = mixed;
		deepStrictEqual(
			prepared([older], true).map(([category]) => category),
			["constraint", "constraint", "decision"],
		);
		// MEM-2: a reflection cannot promote context to a constraint; a note keeping an input constraint keeps it.
		const input = prepareObservation({
			response,
			source: { ...source, units: [mixed] },
			units: [mixed],
			authority: { generation: 1, commitEpoch: 1 },
			revision: "0123456789abcdef",
			route: null,
			usage: null,
		});
		const [legacy, api] = input.notes;
		const reflection = prepareObservation({
			response: JSON.stringify({
				notes: [
					{ id: api?.id, category: "constraint", status: "assertion", text: "Keep the API.", refs: ["t1"] },
					{
						id: "r1",
						category: "constraint",
						status: "assertion",
						text: "Use legacy.",
						refs: ["t1"],
						supersedes: [legacy?.id],
					},
				],
			}),
			source: { ...source, units: [mixed] },
			units: [mixed],
			authority: { generation: 1, commitEpoch: 1 },
			revision: "fedcba9876543210",
			route: null,
			usage: null,
			inputs: [input],
		});
		deepStrictEqual(
			reflection.notes.map((note) => [note.category, note.text]),
			[
				["constraint", "Keep the API."],
				["context", "Use legacy."],
			],
		);
	});

	it("the observer prepares only near a portable fold, stops after two declined folds", async () => {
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

		const dir = mkdtempSync(join(tmpdir(), "memory-observation-fold-"));
		const scope = { sessionId: "s", branchAnchorTurnId: null };
		const entries: SessionEntry[] = [];
		const turn = (n: number) =>
			entries.push(
				messageEntry(`u${n}`, "user", { text: `pin the pnpm version ${n}` }),
				messageEntry(`a${n}`, "assistant", { text: `ok ${"detail ".repeat(1200)}`, stopReason: "stop" }),
			);
		turn(1);
		let calls = 0;
		const runtime = new MemoryRuntime();
		const registration = runtime.createIntervention({});
		registration.bindCommitScope(scope);
		let observe: "on" | "off" = "on";
		const units = () => observationSourceUnits(entries);
		runtime.configure({
			stateDir: () => dir,
			dataDir: () => dir,
			cwd: () => dir,
			settings: () => ({ enabled: true, surfaces: { observe }, maxOutputTokens: 512, timeoutMs: 5000 }),
			lessonSource: () => null,
			source: () => ({ ...scope, checkpoint: null, units: units() }),
			usableHistoryTokens: () => 100_000,
			foldPlanner: () => ({ live: planner, compaction: {} }),
			client: {
				getModelClient: () => ({
					complete: async (request: { userPrompt: string }) => {
						calls++;
						// A note cites a unit of the group it was asked about.
						const ref = units()
							.flatMap((unit) => unit.refs)
							.filter((candidate) => request.userPrompt.includes(`"${candidate}"`))
							.at(-1);
						return {
							text: JSON.stringify({
								notes: [{ id: `n${calls}`, category: "context", status: "assertion", text: "Pinned pnpm.", refs: [ref] }],
							}),
						};
					},
				}),
				getModelMaxTokens: (configured: number) => configured,
				backgroundEndpointBusy: () => false,
			},
		} as never);
		// One fold: offer decisions, then the checkpoint commit that settles it.
		const offer = (ordinary: string) =>
			runtime.offerCompaction({ source: { ...scope, checkpoint: null, units: units() }, ordinary, serialize: () => "" });
		let commits = 0;
		const commit = (receipt?: unknown) =>
			registration.notifyContextCommitted({
				...scope,
				commitId: `c${++commits}`,
				kind: "summary",
				outcome: "summarized",
				...(receipt ? { memoryReceipt: receipt as never } : {}),
			});
		const skipped: unknown[] = [];
		const fitDeclines: Array<[unknown, string | null | undefined]> = [];
		const stopObs = telemetryHub().subscribe("memory.observation_recorded", (p, ctx) => {
			if (p.event === "preparation-skipped") skipped.push(p.facts.reason);
			if (p.event === "offer-declined" && ctx?.sessionId === "sess-offer")
				fitDeclines.push([p.facts.reason, ctx.sessionId]);
		});
		try {
			observe = "off";
			strictEqual(runtime.pendingWork(), false);
			await runtime.runIdleStep();
			observe = "on";
			fold.livePrefix = true;
			strictEqual(runtime.pendingWork(), false);
			await runtime.runIdleStep();
			strictEqual(calls, 0, "a live-prefix fold prepares nothing");
			fold.livePrefix = false;
			fold.pressure = 0.6;
			await runtime.runIdleStep();
			strictEqual(calls, 0, "no preparation below the margin");
			// C-5: a 1M route's trigger caps at 0.40, so a whole-window margin started observing 150K tokens early.
			fold.trigger = 0.4;
			fold.pressure = 0.3;
			await runtime.runIdleStep();
			strictEqual(calls, 0, "the margin is a share of the trigger, not of the window");
			// A trigger of 0 (threshold 0 turns automatic compaction off) is no fold, so nothing is observed from token 0.
			fold.trigger = 0;
			fold.pressure = 0;
			strictEqual(foldProjection(planner, {})?.path, "none");
			await runtime.runIdleStep();
			strictEqual(calls, 0, "a zero trigger prepares nothing");
			fold.trigger = 0.8;
			fold.pressure = 0.7;
			await runtime.runIdleStep();
			strictEqual(calls, 1, "a portable fold within the margin prepares");

			strictEqual(offer("x"), null, "memory's no-eligible-gain");
			commit();
			commit(); // A fold that commits with no decline breaks the run.
			const chosen = offer("word ".repeat(20_000));
			ok(chosen);
			chosen.onUse?.({ originalInputTokens: 2, substitutedInputTokens: 1 });
			chosen.onOutcome?.({ kind: "failed" }); // Chosen early, then the summary failed: nothing commits or counts.
			offer("word ".repeat(20_000))?.onOutcome?.({ kind: "declined", reason: "no-gain" }); // The compactor's own no-gain.
			commit();
			turn(2);
			await runtime.runIdleStep();
			strictEqual(calls, 2, "one declined fold does not stop preparation");
			// An issued offer declined for no gain, then the raw summary fails: the retry commits with no offer and the
			// failed attempt's decline counts nothing (it would have stopped preparation here).
			const tied = offer("word ".repeat(20_000));
			ok(tied);
			tied.onOutcome?.({ kind: "declined", reason: "no-gain" });
			tied.onOutcome?.({ kind: "failed" });
			commit();
			turn(3);
			await runtime.runIdleStep();
			strictEqual(calls, 3, "a failed attempt's decline does not settle at a later commit");
			strictEqual(offer("x"), null);
			commit();
			strictEqual(offer("x"), null);
			commit();
			turn(4);
			await runtime.runIdleStep();
			strictEqual(calls, 3, "two declined folds in a row stop preparation for the session");
			commit(chosen.receipt);
			turn(5);
			await runtime.runIdleStep();
			strictEqual(calls, 3, "the stop holds for the session");
			deepStrictEqual(skipped, ["fold-live", "below-margin", "fold-none", "folds-declined"]);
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
			rmSync(dir, { recursive: true, force: true });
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

	it("the gated reader carries only what the turn concerns, while the legacy reader carries the newest", (t) => {
		const f = readerFixture(t, [PNPM, HDF5, FORMAT]);
		let demoted = new Set<string>();
		const gated = createMemoryPromptReader({ getDataDir: () => f.root, relevanceGate: { demoted: () => demoted } });
		const legacy = createMemoryPromptReader({ getDataDir: () => f.root });
		const unrelated = { ...f.request, taskText: "rename the parser variable in the test file" };
		for (const id of ["mem-00000000000000a1", "mem-00000000000000a2", "mem-00000000000000a3"])
			ok(legacy(unrelated).includes(id));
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
		let ledger: RecallUseLedger = { version: 1, records: {} };
		for (let turn = 0; turn < MEMORY_DEMOTE_AFTER_UNUSED - 1; turn++)
			ledger = foldRecallUse(ledger, { recalled: ["a", "b"], used: ["b"], at: `2026-10-0${turn + 1}T00:00:00Z` });
		deepStrictEqual([...demotedMemoryIds(ledger)], []);
		ledger = foldRecallUse(ledger, { recalled: ["a"], used: [], at: "2026-10-09T00:00:00Z" });
		deepStrictEqual([...demotedMemoryIds(ledger)], ["a"]);
		deepStrictEqual(ledger.records.a, {
			recalled: MEMORY_DEMOTE_AFTER_UNUSED,
			used: 0,
			consecutiveUnused: MEMORY_DEMOTE_AFTER_UNUSED,
			lastRecalledAt: "2026-10-09T00:00:00Z",
		});
		strictEqual(ledger.records.b?.used, MEMORY_DEMOTE_AFTER_UNUSED - 1);
		ledger = foldRecallUse(ledger, { recalled: ["a"], used: ["a"], at: "2026-10-10T00:00:00Z" });
		deepStrictEqual([...demotedMemoryIds(ledger)], []);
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

	const SECRETS = `${AWS_KEY} ghp_abcdefghijklmnopqrstuvwxyz0123 https://user:hunter2hunter2@host/x`;
	const RAW = /AKIAIOSFODNN7EX|ghp_abcdefg|hunter2hunter2/;

	it("observation and reflection requests carry no raw secret", async () => {
		const dir = mkdtempSync(join(tmpdir(), "memory-route-observation-"));
		const prompts: string[] = [];
		const scope = { sessionId: "s", branchAnchorTurnId: null };
		const runtime = new MemoryRuntime();
		runtime.createIntervention({}).bindCommitScope(scope);
		const entries = [
			messageEntry("u", "user", { text: `${SECRETS} ${"word ".repeat(1400)}` }),
			messageEntry("a", "assistant", { text: `ok ${"more ".repeat(400)}`, stopReason: "stop" }),
		];
		runtime.configure({
			stateDir: () => dir,
			dataDir: () => dir,
			cwd: () => dir,
			settings: () => ({ enabled: true, surfaces: { observe: "on" }, maxOutputTokens: 512, timeoutMs: 5000 }),
			lessonSource: () => null,
			source: () => ({ ...scope, checkpoint: null, units: observationSourceUnits(entries) }),
			usableHistoryTokens: () => 100_000,
			client: {
				getModelClient: () => ({
					complete: async (request: TaskMemoryModelRequest) => {
						prompts.push(request.userPrompt);
						return { text: '{"notes":[]}' };
					},
				}),
				getModelMaxTokens: (configured: number) => configured,
				backgroundEndpointBusy: () => false,
			},
		} as never);
		try {
			await runtime.runIdleStep();
			ok(prompts.length > 0);
			for (const prompt of prompts) doesNotMatch(prompt, RAW);
			const inputs = [{ notes: [{ id: "n1", text: SECRETS }] }] as never;
			doesNotMatch(reflectionRequest(inputs, []).userPrompt, RAW);
		} finally {
			runtime.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	});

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
	it("the guardian runs eight history calls back to back, then backs off until the next turn end", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const settle = async () => {
			for (let round = 0; round < 50; round++) {
				t.mock.timers.tick(0);
				await new Promise((resolve) => setImmediate(resolve));
			}
		};
		const slices = Array.from({ length: 10 }, (_, index) => ({
			sessionId: `s${index}`,
			root: "/repo",
			text: `x${index}`,
		}));
		let reviewed = 0;
		let calls = 0;
		const guardian = createMemoryGuardian({
			enabled: () => true,
			isForegroundActive: () => false,
			live: { pendingWork: () => false, runIdleStep: async () => "none", stepInFlight: () => false },
			historyMining: () => true,
			historySource: () => ({
				repositoryKey: "repo",
				next: () => ({
					slice: (slices[reviewed] ?? null) as HistoryReviewSlice | null,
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
						return { text: "<operations>[]</operations>\n<no_intervention/>" };
					},
				}),
				getFallbackModelClient: () => null,
				getModelMaxTokens: (configured) => configured,
				backgroundEndpointBusy: () => false,
			},
			settings: () => ({ maxTokens: 512, timeoutMs: 5000 }),
			workspaceRoot: () => "/repo",
			getKeptLessons: () => [],
			onHistoryLessons: () => "filed",
			onStateChange: () => {},
			scopeKey: () => "scope",
		});
		try {
			guardian.wake("settings");
			await settle();
			strictEqual(calls, 8);
			guardian.wake("step-settled");
			await settle();
			strictEqual(calls, 8, "a wake inside the backoff buys no call");
			guardian.wake("turn-end");
			t.mock.timers.tick(1_500);
			await settle();
			strictEqual(calls, 10);
		} finally {
			guardian.dispose();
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
		const SLOT = "dynamo/cold-memory-test";
		const CHAT = "mini/chat-memory-test";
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
		settings.chat.connection = "cold-memory-lab";
		settings.chat.model = CHAT;
		settings.presets = { use: "local", local: { chat: `cold-memory-lab/${CHAT}`, memory: `cold-memory-lab/${SLOT}` } };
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
			strictEqual(routing.getFallbackModelClient(), null);
			strictEqual(routing.getModelClient(), null);
			deepStrictEqual(sent, [SLOT]);
			const stoppedNotices = notices.filter((n) => n.kind === "route-stopped");
			strictEqual(stoppedNotices.length, 1);
			strictEqual(stoppedNotices[0]?.level, "error");
			match(stoppedNotices[0]?.message ?? "", /Memory stopped on cold-memory-lab\/dynamo\/cold-memory-test/);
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
	const scratch = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "pancode-memory-forget-"));
		dirs.push(dir);
		return dir;
	};
	const opBy = (surface = "cli", sessionId: string | null = "s-op"): MemoryDecisionBy => ({
		actor: "operator",
		sessionId,
		surface,
	});

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("1. drop removes record, journals before image, blocks claim and text recapture, and operator restatement lifts it", async () => {
		const dataDir = scratch();
		const repo = realpathSync(scratch());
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
		const droppedId = initial.record.id;
		const key = forgetKey(initial.record);

		const dropped = await forgetMemory(dataDir, {
			ids: [droppedId],
			mode: "drop",
			by: opBy("cli", "s-op"),
			reason: "no longer valid",
			now: new Date("2026-12-02T00:00:00.000Z"),
		});
		ok(dropped.decisionId);
		deepStrictEqual(dropped.dropped, [droppedId]);
		strictEqual((await loadMemoryRecords(dataDir)).length, 0);
		ok(forgottenAt(dataDir, key) !== null);

		const decisions = readMemoryDecisions(dataDir);
		strictEqual(decisions.length, 1);
		strictEqual(decisions[0]?.op, "drop");
		deepStrictEqual(decisions[0]?.items[0]?.before, initial.record);

		// Automatic recapture of the same claim key (different wording) is refused.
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

		// Agent note with the same normalized text (no claim) is also refused.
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
		strictEqual((await loadMemoryRecords(dataDir)).length, 0);

		// Operator restating the same text lifts the tombstone and is accepted.
		const restated = await rememberOperatorStatement(dataDir, {
			text: lesson,
			kind: "rule",
			scope: "project",
			cwd: repo,
			sessionId: "s4",
			now: new Date("2026-12-04T00:00:00.000Z"),
		});
		strictEqual(restated.record.approved, true);
		strictEqual((await loadMemoryRecords(dataDir)).length, 1);
		strictEqual(forgottenAt(dataDir, key), null);
		strictEqual(readMemoryDecisions(dataDir).at(-1)?.op, "lift");
	});

	it("2. undo restores from journal with no in-memory capture; undo after purge is refused with a reason", async () => {
		const dataDir = scratch();
		const repo = realpathSync(scratch());
		const stored = await rememberOperatorStatement(dataDir, {
			text: "Use pnpm with --config.verify-deps-before-run=false in worktrees",
			kind: "rule",
			scope: "project",
			cwd: repo,
			sessionId: "s1",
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
		strictEqual((await loadMemoryRecords(dataDir)).length, 0);

		// Fresh undo call with only dataDir + decisionId restores the exact record.
		const restored = await undoForget(dataDir, drop.decisionId, opBy("cli", null), {
			now: new Date("2026-12-03T00:00:00.000Z"),
		});
		ok(restored.decisionId);
		deepStrictEqual(restored.restored, [stored.record.id]);
		deepStrictEqual(await loadMemoryRecords(dataDir), [stored.record]);

		// Purged forget writes no before image and permanently refuses undo.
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
		strictEqual((await loadMemoryRecords(dataDir)).length, 0);
	});

	it("3. distill with expect revisions writes nothing on mismatch, else replaces sources with distilledFrom and union of evidence refs in one write", async () => {
		const dataDir = scratch();
		const repo = realpathSync(scratch());
		const repository = canonicalMemoryRepositoryIdentity(repo);
		ok(repository);
		const cmdRef = commandEvidenceRef("pnpm test");
		const srcRef = sourceEvidenceRef("src/index.ts", "export const main = 1;");
		const a: MemoryRecord = {
			id: "mem-1111111111111111",
			scope: "repo",
			key: "note-a",
			lesson: "Run `pnpm test` for unit verification.",
			evidenceRefs: ["session:s1", cmdRef],
			appliesWhen: [`repository:canonical-path:${repository.key}`],
			avoidWhen: [],
			confidence: 0.6,
			createdAt: "2026-12-01T00:00:00.000Z",
			approved: false,
			repository,
			provenance: { sourceKind: "evidence", evidenceId: "session:s1", sourceSessionId: "s1" },
		};
		const b: MemoryRecord = {
			id: "mem-2222222222222222",
			scope: "repo",
			key: "note-b",
			lesson: "Entry point lives in `src/index.ts`.",
			evidenceRefs: ["session:s2", srcRef],
			appliesWhen: [`repository:canonical-path:${repository.key}`],
			avoidWhen: [],
			confidence: 0.6,
			createdAt: "2026-12-01T01:00:00.000Z",
			approved: false,
			repository,
			provenance: { sourceKind: "evidence", evidenceId: "session:s2", sourceSessionId: "s2" },
		};
		await insertMemoryRecordIfAbsent(dataDir, a);
		await insertMemoryRecordIfAbsent(dataDir, b);
		const revA = memoryRevision(a);
		const revB = memoryRevision(b);

		// Mismatched revision writes nothing to store or journal.
		const stale = await forgetMemory(dataDir, {
			ids: [a.id, b.id],
			mode: "consolidate",
			by: opBy("cli", "s-distill"),
			reason: "distill test notes",
			expect: { [a.id]: revA, [b.id]: "0000000000000000" },
			into: { lesson: "Run `pnpm test` against `src/index.ts`." },
		});
		strictEqual(stale.decisionId, null);
		deepStrictEqual(stale.dropped, []);
		strictEqual(stale.created, undefined);
		strictEqual(stale.refused[0]?.id, b.id);
		strictEqual((await loadMemoryRecords(dataDir)).length, 2);
		strictEqual(readMemoryDecisions(dataDir).length, 0);

		// Matching revisions drop sources and write one approved distilled record with union of refs.
		const okResult = await forgetMemory(dataDir, {
			ids: [a.id, b.id],
			mode: "consolidate",
			by: opBy("cli", "s-distill"),
			reason: "distill test notes",
			expect: { [a.id]: revA, [b.id]: revB },
			into: { lesson: "Run `pnpm test` against `src/index.ts`." },
			now: new Date("2026-12-05T00:00:00.000Z"),
		});
		ok(okResult.decisionId);
		deepStrictEqual(okResult.dropped, [a.id, b.id]);
		ok(okResult.created);
		strictEqual(okResult.created.approved, true);
		strictEqual(okResult.created.provenance?.sourceKind, "distilled");
		strictEqual(okResult.created.provenance?.distilledBy, "operator");
		deepStrictEqual(
			okResult.created.provenance?.distilledFrom?.map((item) => ({ id: item.id, revision: item.revision })),
			[
				{ id: a.id, revision: revA },
				{ id: b.id, revision: revB },
			],
		);
		ok(okResult.created.evidenceRefs.includes(cmdRef));
		ok(okResult.created.evidenceRefs.includes(srcRef));
		ok(okResult.created.evidenceRefs.includes("operator:s-distill"));
		deepStrictEqual(
			(await loadMemoryRecords(dataDir)).map((record) => record.id),
			[okResult.created.id],
		);
		const decisions = readMemoryDecisions(dataDir);
		strictEqual(decisions.length, 1);
		strictEqual(decisions[0]?.op, "distill");
		strictEqual(decisions[0]?.into, okResult.created.id);
	});

	it("4. record is eligible before expiresAt, withdrawn after it without a store write, and dropped by hygiene", async () => {
		const dataDir = scratch();
		const repo = realpathSync(scratch());
		const expiresAt = "2026-12-15T00:00:00.000Z";
		const { record } = await rememberOperatorStatement(dataDir, {
			text: "Freeze release branch during RC week",
			kind: "rule",
			scope: "project",
			cwd: repo,
			sessionId: "s1",
			expiresAt,
			now: new Date("2026-12-08T00:00:00.000Z"),
		});

		let clock = new Date("2026-12-14T23:59:00.000Z");
		const reader = createMemoryPromptReader({
			getDataDir: () => dataDir,
			now: () => clock,
		});
		const request = (turnId: string): MemoryPromptRequest => ({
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
		ok(reader(request("t1")).includes(`[${record.id}]`));

		// Advance clock past expiresAt with no store write: eligibility, standing, and prompt reader all withdraw it.
		clock = new Date("2026-12-15T00:00:01.000Z");
		strictEqual(memoryRecordEligible(record, clock), false);
		strictEqual(memoryRecordStanding(record, clock), "withdrawn");
		strictEqual(reader(request("t2")).includes(`[${record.id}]`), false);
		strictEqual((await loadMemoryRecords(dataDir)).length, 1, "still on disk until hygiene runs");

		const hygiene = await runMemoryHygiene(dataDir, { now: clock });
		deepStrictEqual(hygiene.expired, [record.id]);
		strictEqual((await loadMemoryRecords(dataDir)).length, 0);
		strictEqual(readMemoryDecisions(dataDir).at(-1)?.op, "expire");
	});

	it("5. hygiene leaves an operator-approved record of any age untouched", async () => {
		const dataDir = scratch();
		const repo = realpathSync(scratch());
		const repository = canonicalMemoryRepositoryIdentity(repo);
		ok(repository);
		const ancientOperator: MemoryRecord = {
			id: "mem-aaaaaaaaaaaaaaaa",
			scope: "global",
			key: "operator-stated/rule/ancient",
			lesson: "Never force-push main.",
			evidenceRefs: ["operator:s0"],
			appliesWhen: [],
			avoidWhen: [],
			confidence: 1,
			createdAt: "2016-01-01T00:00:00.000Z",
			lastVerifiedAt: "2016-01-01T00:00:00.000Z",
			approved: true,
			approval: { by: "operator", at: "2016-01-01T00:00:00.000Z" },
			provenance: { sourceKind: "operator-stated", statedKind: "rule", sourceSessionId: "s0" },
		};
		const oldGuardian: MemoryRecord = {
			id: "mem-bbbbbbbbbbbbbbbb",
			scope: "repo",
			key: "guardian-old",
			lesson: "Old guardian lesson.",
			evidenceRefs: ["session:s1", commandEvidenceRef("pnpm lint")],
			appliesWhen: [`repository:canonical-path:${repository.key}`],
			avoidWhen: [],
			confidence: 0.8,
			createdAt: "2026-01-01T00:00:00.000Z",
			lastVerifiedAt: "2026-01-01T00:00:00.000Z",
			approved: true,
			approval: { by: "guardian", at: "2026-01-01T00:00:00.000Z" },
			repository,
		};
		const oldNote: MemoryRecord = {
			id: "mem-cccccccccccccccc",
			scope: "repo",
			key: "note-old",
			lesson: "Old unapproved note.",
			evidenceRefs: ["session:s2", commandEvidenceRef("pnpm build")],
			appliesWhen: [`repository:canonical-path:${repository.key}`],
			avoidWhen: [],
			confidence: 0.6,
			createdAt: "2026-10-01T00:00:00.000Z",
			approved: false,
			repository,
		};
		await insertMemoryRecordIfAbsent(dataDir, ancientOperator);
		await insertMemoryRecordIfAbsent(dataDir, oldGuardian);
		await insertMemoryRecordIfAbsent(dataDir, oldNote);

		const hygiene = await runMemoryHygiene(dataDir, { now: new Date("2026-12-10T00:00:00.000Z") });
		deepStrictEqual(hygiene.expired.sort(), [oldGuardian.id, oldNote.id].sort());
		deepStrictEqual(
			(await loadMemoryRecords(dataDir)).map((record) => record.id),
			[ancientOperator.id],
		);
	});

	it("6. a journal line whose record is still in records.json reads as forgotten and is removed by the next write", async () => {
		const dataDir = scratch();
		const repo = realpathSync(scratch());
		const r1 = await rememberOperatorStatement(dataDir, {
			text: "First durable fact",
			kind: "fact",
			scope: "project",
			cwd: repo,
			sessionId: "s1",
			now: new Date("2026-12-01T00:00:00.000Z"),
		});
		const r2 = await rememberOperatorStatement(dataDir, {
			text: "Second durable fact",
			kind: "fact",
			scope: "project",
			cwd: repo,
			sessionId: "s1",
			now: new Date("2026-12-01T00:01:00.000Z"),
		});

		// Simulate a crash after syncing decisions.jsonl and before rewriting records.json.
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

		deepStrictEqual(
			(await loadMemoryRecords(dataDir)).map((record) => record.id),
			[r2.record.id],
		);
		deepStrictEqual(
			loadMemoryRecordsSync(dataDir).map((record) => record.id),
			[r2.record.id],
		);
		deepStrictEqual(
			readMemoryStoreSnapshot(dataDir).records.map((record) => record.id),
			[r2.record.id],
		);

		// Next store write physically removes r1 from records.json on disk.
		const r3 = await rememberOperatorStatement(dataDir, {
			text: "Third durable fact",
			kind: "fact",
			scope: "project",
			cwd: repo,
			sessionId: "s2",
			now: new Date("2026-12-03T00:00:00.000Z"),
		});
		const rawOnDisk = JSON.parse(readFileSync(memoryStorePath(dataDir), "utf8")) as { records: MemoryRecord[] };
		deepStrictEqual(rawOnDisk.records.map((record) => record.id).sort(), [r2.record.id, r3.record.id].sort());
	});

	it("7. memorySectionDelta emits one withdrawal line for a dropped id carried by a frozen section, and not twice", async () => {
		const dataDir = scratch();
		const repo = realpathSync(scratch());
		const r1 = await rememberOperatorStatement(dataDir, {
			text: "Use strict ESM imports",
			kind: "rule",
			scope: "project",
			cwd: repo,
			sessionId: "s1",
		});
		const r2 = await rememberOperatorStatement(dataDir, {
			text: "Keep biome clean",
			kind: "rule",
			scope: "project",
			cwd: repo,
			sessionId: "s1",
		});
		const frozen = renderMemoryPromptSection([r1.record, r2.record]);

		await forgetMemory(dataDir, {
			ids: [r1.record.id],
			mode: "drop",
			by: opBy("slash", "s1"),
			reason: "dropped mid-session",
		});
		const liveRecords = await loadMemoryRecords(dataDir);
		const live = renderMemoryPromptSection(liveRecords);
		const byId = new Map(liveRecords.map((record) => [record.id, record]));
		const standings = new Map([
			[r1.record.id, memoryRecordStanding(byId.get(r1.record.id))],
			[r2.record.id, memoryRecordStanding(byId.get(r2.record.id))],
		]);

		const firstDelta = memorySectionDelta(frozen, live, [], standings);
		ok(firstDelta.includes(`- [${r1.record.id}] withdrawn. Do not use this memory record.`));
		strictEqual(firstDelta.includes(r2.record.id), false);

		const secondDelta = memorySectionDelta(frozen, live, [firstDelta], standings);
		strictEqual(secondDelta, "");
	});

	it("8. a typed forget with two equally scored candidates refuses and lists them", async () => {
		const dataDir = scratch();
		const repo = realpathSync(scratch());
		const a = await rememberOperatorStatement(dataDir, {
			text: "Run build command for frontend assets",
			kind: "command",
			scope: "project",
			cwd: repo,
			sessionId: "s1",
		});
		const b = await rememberOperatorStatement(dataDir, {
			text: "Run build command for backend server",
			kind: "command",
			scope: "project",
			cwd: repo,
			sessionId: "s1",
		});

		const result = await forgetMatchingMemory(dataDir, "build command", repo, opBy("typed", "s1"));
		strictEqual(result.status, "ambiguous");
		strictEqual(result.candidates.length, 2);
		match(result.message, /1\.\s+\[mem-/u);
		match(result.message, /2\.\s+\[mem-/u);
		ok(result.message.includes(a.record.id));
		ok(result.message.includes(b.record.id));
		strictEqual((await loadMemoryRecords(dataDir)).length, 2);
		strictEqual(readMemoryDecisions(dataDir).length, 0);
	});
});
