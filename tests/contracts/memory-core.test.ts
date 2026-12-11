// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual } from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it, test } from "node:test";
import { commandEvidenceRef, commandSegment, sourceEvidenceRef } from "../../src/domains/memory/command-evidence.js";
import { retainCompletedTask, retentionPath } from "../../src/domains/memory/completion-retention.js";
import {
	forgetKey,
	forgetMemory,
	forgottenAt,
	latestOperatorUndoable,
	MEMORY_DECISIONS_VERSION,
	type MemoryDecisionBy,
	memoryDecisionsPath,
	readMemoryDecisions,
	runMemoryHygiene,
	undoForget,
} from "../../src/domains/memory/forget.js";
import { recordClaimSession } from "../../src/domains/memory/guardian-gate.js";
import { completedLessonSource } from "../../src/domains/memory/history-review.js";
import { createMemoryInterventionRegistration } from "../../src/domains/memory/intervention.js";
import { writeAgentNote } from "../../src/domains/memory/notes.js";
import { pruneOrphanedObservations } from "../../src/domains/memory/observation-store.js";
import { canonicalMemoryRepositoryIdentity, memoryRecordEligible } from "../../src/domains/memory/operations.js";
import { forgetMatchingMemory, rememberOperatorStatement } from "../../src/domains/memory/operator-statement.js";
import { claimCommand, memoryRecordFromPromotion, memoryRevision } from "../../src/domains/memory/promotion.js";
import { createMemoryPromptReader, type MemoryPromptRequest } from "../../src/domains/memory/prompt-cache.js";
import {
	memoryRecordStanding,
	memorySectionDelta,
	renderMemoryPromptSection,
} from "../../src/domains/memory/prompt-section.js";
import {
	insertMemoryRecordIfAbsent,
	loadMemoryRecords,
	loadMemoryRecordsSync,
	memoryStorePath,
	mutateMemoryRecords,
	readMemoryStoreSnapshot,
} from "../../src/domains/memory/store.js";
import { TaskMemoryBank } from "../../src/domains/memory/task-bank.js";
import type { TaskMemoryModelRequest } from "../../src/domains/memory/task-memory-policy.js";
import { runTaskMemoryPolicy } from "../../src/domains/memory/task-memory-policy.js";
import type { MemoryClaim, MemoryRecord } from "../../src/domains/memory/types.js";
import { MEMORY_VERSION } from "../../src/domains/memory/types.js";
import type { SessionEntry } from "../../src/domains/session/index.js";
import { memoryRouteJson, redactForMemoryRoute } from "../../src/lib/secrets/memory-route.js";
import { createRedactionTally, headForRedaction, redactSecretsText } from "../../src/lib/secrets/redact.js";
import { RedactedStringProjection } from "../../src/lib/secrets/redaction.js";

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

test("a memory store written by a newer build is refused as newer and never rewritten", async (t) => {
	const dataDir = mkdtempSync(join(tmpdir(), "pancode-memory-newer-"));
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));
	const path = memoryStorePath(dataDir);
	mkdirSync(dirname(path), { recursive: true });
	const newer = JSON.stringify({ version: MEMORY_VERSION + 1, records: [{ id: "future" }] });
	writeFileSync(path, newer);
	const refusal = new RegExp(`memory store version ${MEMORY_VERSION + 1} is newer than this build supports`);
	await rejects(loadMemoryRecords(dataDir), refusal);
	await rejects(
		mutateMemoryRecords(dataDir, () => ({ records: [], result: null })),
		refusal,
	);
	strictEqual(readFileSync(path, "utf8"), newer);
});

test("the daily sweep removes the observations of deleted sessions only, and nothing when sessions cannot be listed (C-35)", async () => {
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
		ok(forgottenAt(dataDir, key) !== null);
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
		strictEqual(forgottenAt(dataDir, key), null);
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
		const reader = createMemoryPromptReader({ getDataDir: () => dataDir, now: () => clock });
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
			loadMemoryRecordsSync(dataDir).map((r) => r.id),
			[r2.record.id],
		);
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

		const result = await forgetMatchingMemory(dataDir, "build command", repo, opBy("typed", "s1"));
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
