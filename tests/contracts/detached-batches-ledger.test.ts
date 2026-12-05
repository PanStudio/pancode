// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { resetXdgCache } from "../../src/core/xdg.js";
import {
	AgentLedger,
	assignSeat,
	closeCollective,
	foldLedger,
	hostLedger,
	joinSeat,
	openPeerCollective,
	readAgentLedgerFiles,
	releaseHostLedger,
	workerPage,
} from "../../src/domains/agentives/index.js";
import {
	getDetachedBatch,
	listDetachedBatches,
	markDetachedBatchCollected,
	markDetachedBatchOwnerTold,
	registerDetachedBatch,
} from "../../src/domains/dispatch/detached-batches.js";
import { cwdHash } from "../../src/engine/session.js";
import { liveRecordPath, liveSessionsDir } from "../../src/lib/heartbeat/heartbeat.js";

const tempDirs: string[] = [];

function withTempState(): { stateDir: string; restore: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "pancode-d2-batches-"));
	tempDirs.push(dir);
	const prevState = process.env.PANCODE_STATE_DIR;
	const prevXdg = process.env.XDG_STATE_HOME;
	process.env.PANCODE_STATE_DIR = dir;
	delete process.env.XDG_STATE_HOME;
	resetXdgCache();
	return {
		stateDir: dir,
		restore: () => {
			if (prevState === undefined) delete process.env.PANCODE_STATE_DIR;
			else process.env.PANCODE_STATE_DIR = prevState;
			if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
			else process.env.XDG_STATE_HOME = prevXdg;
			resetXdgCache();
		},
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("D2 detached batches on the agent ledger", () => {
	it("persists detached batches strictly in agentives/ (never batches.json) and hides collective.detach from workers", async () => {
		const env = withTempState();
		try {
			const attached = await openPeerCollective({
				ledger: "sess-a",
				origin: "dispatch parallel",
				tasks: [{ title: "attached", brief: "attached task" }],
			});
			const detached = await openPeerCollective({
				ledger: "sess-a",
				origin: "dispatch detached batch",
				tasks: [
					{ title: "one", brief: "task 1" },
					{ title: "two", brief: "task 2" },
				],
			});
			const ledger = await hostLedger(detached.ledger);
			const seat = assignSeat(ledger, {
				id: detached.ledger,
				collective: detached.collective,
				task: detached.tasks[0] ?? "t1",
			});
			joinSeat(ledger, detached.collective, {
				member: seat.member,
				attempt: seat.attempt,
				run: "run-1",
				agent: "scout",
				role: "worker",
				host: "local",
				route: { connection: "openai-codex", model: "gpt-6-luna" },
				capabilities: {
					hostFacts: true,
					readBoard: false,
					propose: false,
					peerData: false,
					directive: false,
					abort: true,
				},
			});

			const batchId = `${detached.ledger}/${detached.collective}`;
			const registered = await registerDetachedBatch({
				batchId,
				collective: { ledger: detached.ledger, collective: detached.collective },
				runs: [
					{ runId: "run-1", assignmentId: "run-1", agentId: "scout" },
					{ runId: "run-2", assignmentId: "run-2", agentId: "scout" },
				],
				sessionId: "sess-a",
				cwd: "/repo/ws",
			});

			strictEqual(existsSync(join(env.stateDir, "batches.json")), false);
			strictEqual(registered.id, batchId);
			deepStrictEqual(registered.board, { ledger: "sess-a", collective: detached.collective });

			// Only the detached collective is listed; the attached sibling collective is excluded.
			const openList = listDetachedBatches();
			strictEqual(openList.length, 1);
			strictEqual(openList[0]?.id, batchId);
			strictEqual(attached.collective !== detached.collective, true);

			// Worker audience must never see collective.detach (which carries coord session/cwd metadata).
			const scan = readAgentLedgerFiles("sess-a");
			strictEqual(scan.damage, null);
			ok(scan.entries.some((e) => e.body.kind === "collective.detach" && e.aud === "coord"));
			const page = workerPage(scan, { role: "member", collective: detached.collective, member: seat.member }, 0);
			strictEqual(
				page.entries.some((e) => e.body.kind === "collective.detach"),
				false,
			);

			await closeCollective(attached.ledger, attached.collective);
			await closeCollective(detached.ledger, detached.collective);

			// Projects identically from disk after writers are closed.
			const fromDisk = getDetachedBatch(batchId);
			ok(fromDisk !== null);
			deepStrictEqual(fromDisk.runs, registered.runs);
			strictEqual(fromDisk.sessionId, "sess-a");
			strictEqual(fromDisk.cwd, "/repo/ws");
			strictEqual(fromDisk.collectedAt, null);
		} finally {
			env.restore();
		}
	});

	it("enforces first-collector-wins, retries across cross-process fence, and tells the owner at most once", async () => {
		const env = withTempState();
		try {
			const col = await openPeerCollective({
				ledger: "owner-1",
				origin: "dispatch detached batch",
				tasks: [{ title: "work", brief: "do work" }],
			});
			const batchId = `${col.ledger}/${col.collective}`;
			await registerDetachedBatch({
				batchId,
				collective: { ledger: col.ledger, collective: col.collective },
				runs: [{ runId: "r1", assignmentId: "r1", agentId: "scout" }],
				sessionId: "owner-1",
				cwd: "/repo/ws",
			});
			await closeCollective(col.ledger, col.collective);

			// Hold an open host writer, then let a second independent writer (simulating another process)
			// open the same ledger and collect first as fork-1.
			await hostLedger("owner-1");
			const otherProcess = await AgentLedger.open({ ledger: "owner-1", owned: () => true });
			otherProcess.record({ collective: col.collective, body: { kind: "collective.collect", session: "fork-1" } });
			await otherProcess.flush();
			await otherProcess.close();

			// Now fork-2 tries to collect through this process's stale writer: must survive the fence and
			// preserve fork-1 as the winning collector without overwriting.
			const loser = await markDetachedBatchCollected(batchId, "fork-2");
			ok(loser !== null);
			strictEqual(loser.collectedBy, "fork-1");
			strictEqual(loser.ownerToldAt, undefined);

			// Default open list omits collected batches; includeCollected returns it.
			strictEqual(listDetachedBatches().length, 0);
			strictEqual(listDetachedBatches({ includeCollected: true }).length, 1);

			// Owner is told once; repeating markDetachedBatchOwnerTold writes zero extra entries.
			await markDetachedBatchOwnerTold(batchId);
			const told1 = getDetachedBatch(batchId);
			ok(told1?.ownerToldAt !== undefined);
			const entriesAfterFirstTell = readAgentLedgerFiles("owner-1").entries.length;

			await markDetachedBatchOwnerTold(batchId);
			const told2 = getDetachedBatch(batchId);
			strictEqual(told2?.ownerToldAt, told1.ownerToldAt);
			strictEqual(readAgentLedgerFiles("owner-1").entries.length, entriesAfterFirstTell);

			const view = foldLedger(readAgentLedgerFiles("owner-1").entries).collectives[0];
			strictEqual(view?.status, "told");
			strictEqual(view?.collectedBy, "fork-1");
			strictEqual(view?.told, true);
		} finally {
			env.restore();
		}
	});

	it("marks owner told when the owner explicitly re-collects a fork-collected batch, and supports sessionless collect", async () => {
		const env = withTempState();
		try {
			const col = await openPeerCollective({
				ledger: "owner-2",
				origin: "dispatch detached batch",
				tasks: [{ title: "work", brief: "do work" }],
			});
			const batchId = `${col.ledger}/${col.collective}`;
			await registerDetachedBatch({
				batchId,
				collective: { ledger: col.ledger, collective: col.collective },
				runs: [{ runId: "r2", assignmentId: "r2", agentId: "scout" }],
				sessionId: "owner-2",
				cwd: "/repo/ws",
			});
			await closeCollective(col.ledger, col.collective);

			const forkCollect = await markDetachedBatchCollected(batchId, "fork-a");
			strictEqual(forkCollect?.collectedBy, "fork-a");
			strictEqual(forkCollect?.ownerToldAt, undefined);

			// Owner re-reads the batch before any automatic reminder fires: keeps fork-a as collector and marks told.
			const ownerReread = await markDetachedBatchCollected(batchId, "owner-2");
			strictEqual(ownerReread?.collectedBy, "fork-a");
			ok(ownerReread?.ownerToldAt !== undefined);

			// Sessionless batch collected by a sessionless process projects collectedAt without collectedBy.
			const anon = await registerDetachedBatch({
				batchId: "batch-anon",
				runs: [{ runId: "r3", assignmentId: "r3", agentId: "scout" }],
				sessionId: null,
				cwd: "/repo/ws",
			});
			const anonCollected = await markDetachedBatchCollected(anon.id, null);
			ok(anonCollected?.collectedAt !== undefined);
			strictEqual(anonCollected.collectedBy, undefined);
			strictEqual(listDetachedBatches().length, 0);
		} finally {
			env.restore();
		}
	});

	it("isolates hostLedger registry keys across distinct state directories with the same ledger id", async () => {
		const env1 = withTempState();
		try {
			await registerDetachedBatch({
				batchId: "batch-dir-1",
				runs: [{ runId: "r-a", assignmentId: "r-a", agentId: "scout" }],
				sessionId: "shared-id",
				cwd: "/repo/one",
			});
			ok(getDetachedBatch("batch-dir-1") !== undefined);
		} finally {
			env1.restore();
		}

		const env2 = withTempState();
		try {
			strictEqual(getDetachedBatch("batch-dir-1"), null);
			await registerDetachedBatch({
				batchId: "batch-dir-2",
				runs: [{ runId: "r-b", assignmentId: "r-b", agentId: "scout" }],
				sessionId: "shared-id",
				cwd: "/repo/two",
			});
			ok(getDetachedBatch("batch-dir-2") !== null);
			await releaseHostLedger("shared-id");
		} finally {
			env2.restore();
		}
	});

	it("leaves a live owner's ledger unfenced when another process collects its batch", async () => {
		const env = withTempState();
		try {
			const batch = await openPeerCollective({
				ledger: "owner-1",
				origin: "dispatch detached batch",
				tasks: [{ title: "work", brief: "do work" }],
			});
			const batchId = `${batch.ledger}/${batch.collective}`;
			await registerDetachedBatch({
				batchId,
				collective: { ledger: batch.ledger, collective: batch.collective },
				runs: [{ runId: "r1", assignmentId: "r1", agentId: "scout" }],
				sessionId: "owner-1",
				cwd: env.stateDir,
			});
			await closeCollective(batch.ledger, batch.collective);
			// This process owns session owner-1 and still runs another dispatch on its ledger.
			const live = await openPeerCollective({
				ledger: "owner-1",
				origin: "dispatch parallel",
				tasks: [{ title: "live", brief: "still running" }],
			});
			const now = new Date().toISOString();
			mkdirSync(liveSessionsDir(), { recursive: true });
			writeFileSync(
				liveRecordPath("owner-1"),
				`${JSON.stringify({ schema: 1, id: "owner-1", cwd: env.stateDir, cwdHash: cwdHash(env.stateDir), host: hostname(), pid: process.pid, birth: null, startedAt: now, at: now, surface: "run", version: "0.0.0", user: "u" })}\n`,
			);

			const module = new URL("../../src/domains/dispatch/detached-batches.ts", import.meta.url).href;
			const script = `const { markDetachedBatchCollected } = await import(${JSON.stringify(module)});
				process.stdout.write(JSON.stringify(await markDetachedBatchCollected(${JSON.stringify(batchId)}, "fork-1")));`;
			const { stdout } = await promisify(execFile)(
				process.execPath,
				["--import", "tsx", "--input-type=module", "-e", script],
				{ env: process.env },
			);
			await closeCollective(live.ledger, live.collective);
			strictEqual(JSON.parse(stdout), null);
			const views = foldLedger(readAgentLedgerFiles("owner-1").entries).collectives;
			ok(views.find((view) => view.id === live.collective)?.close !== undefined);
			strictEqual(getDetachedBatch(batchId)?.collectedAt, null);
		} finally {
			env.restore();
		}
	});
});
