// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { createHash } from "node:crypto";
import {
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
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { makeTelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { createTelemetryHub, telemetryHub } from "../../src/core/telemetry/hub.js";
import { newAttemptId, newCallId } from "../../src/core/telemetry/ids.js";
import { telemetryBundlePath, telemetryJournalPath, telemetryRunsDirectory } from "../../src/core/telemetry/paths.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import {
	deferAppend,
	dropDeferredWrite,
	flushDeferredWrite,
	flushDeferredWrites,
} from "../../src/domains/dispatch/deferred-writes.js";
import { recoverAbandonedRuns } from "../../src/domains/dispatch/orphan-recovery.js";
import { appendRunFeed, flushRunFeed, readRunFeed, runFeedPath } from "../../src/domains/dispatch/run-feed.js";
import {
	openRunTelemetry,
	sealTerminalRunJournal,
	settleOrphanedRunJournal,
} from "../../src/domains/dispatch/run-telemetry.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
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
import { callSettlementFromMessage } from "../../src/domains/telemetry/call-facts.js";
import { readCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { createSession, readSessionFileEntries, resumeSession, sessionPaths } from "../../src/engine/session.js";
import { liveRecordPath } from "../../src/lib/heartbeat/heartbeat.js";
import { SessionLiveError } from "../../src/lib/heartbeat/live-owner.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

function sessionBundle() {
	return createSessionBundle({ bus: createTelemetryHub(), getContract: () => undefined });
}

describe("session durability boundary", () => {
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
		const tree = JSON.parse(readFileSync(paths.tree, "utf8")) as Array<{ kind?: string }>;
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

	it("refuses deletion during both close publications, then tombstones the finished ledger", async () => {
		const session = sessionBundle().contract;
		const parent = session.create({ cwd: scratch.dir });
		const paths = sessionPaths(parent);
		const turn = session.append({ parentId: null, kind: "user", payload: {} });
		const refused: string[] = [];
		const rename = fsPromises.rename;
		fsPromises.rename = async (from, to) => {
			if (to === paths.tree || to === paths.meta) {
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
		deepStrictEqual(refused, [paths.tree, paths.meta]);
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
		const appended = readCurrentEntries(state);
		strictEqual(appended.length, before.length + 1);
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
		const tree = JSON.parse(readFileSync(sessionPaths(meta).tree, "utf8")) as unknown[];
		strictEqual(tree.length, count);
	});
});
