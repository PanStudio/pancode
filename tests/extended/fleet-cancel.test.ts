// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runFleetCancel, runFleetStop } from "../../src/cli/fleet-cancel.js";
import { runFleetWait } from "../../src/cli/fleet-wait.js";
import type { PancodeSettings } from "../../src/core/config.js";
import { telemetryContext } from "../../src/core/telemetry/context.js";
import { sumPricing } from "../../src/core/telemetry/pricing.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import {
	foldLedger,
	normalizeLedgerId,
	openCollective,
	readLedgerSource,
	releaseHostLedger,
} from "../../src/domains/agentives/index.js";
import { parsePlaybook } from "../../src/domains/agents/playbook.js";
import { endAttemptSeat, joinAttemptSeat, seatAttempt } from "../../src/domains/dispatch/attempt-ledger.js";
import {
	clearRootCancelRequest,
	readRootCancelRequest,
	takeRunCancelRequest,
	writeRootCancelRequest,
	writeRunCancelRequest,
} from "../../src/domains/dispatch/cancel-requests.js";
import type { DispatchContract } from "../../src/domains/dispatch/contract.js";
import { compileFleetExecutionPlan } from "../../src/domains/dispatch/fleet-plan.js";
import { planFleetResume } from "../../src/domains/dispatch/fleet-resume.js";
import {
	fleetRootState,
	matchFleetRootIds,
	readFleetResult,
	readFleetRootRecord,
	writeFleetResult,
	writeFleetRootRecord,
} from "../../src/domains/dispatch/fleet-root-record.js";
import { executeFleetRun } from "../../src/domains/dispatch/fleet-run.js";
import { createFleetRunLauncher } from "../../src/domains/dispatch/fleet-run-launcher.js";
import type { FleetRunPreview } from "../../src/domains/dispatch/fleet-run-preview.js";
import type { FleetRunOutcome } from "../../src/domains/dispatch/fleet-run-types.js";
import { endRecoveredAttempts, sealOrphanedFleetRoots } from "../../src/domains/dispatch/ledger-recovery.js";
import { dispatchOwnership } from "../../src/domains/dispatch/ownership.js";
import { openRunRegistry, readFleetRun, writeFleetRun } from "../../src/domains/dispatch/state.js";
import { ensurePancodeState } from "../../src/domains/install/index.js";
import type { SessionContract } from "../../src/domains/session/contract.js";
import { cwdHash } from "../../src/engine/session.js";
import { launchSessionId } from "../../src/entry/boot/fleet-runs.js";
import { liveRecordPath, liveSessionsDir } from "../../src/lib/heartbeat/heartbeat.js";
import { monitorFleetRoot } from "../../src/tools/monitor-fleet.js";
import { loadKeptTaskWorktree } from "../../src/tools/task-worktree-claims.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

describe("fleet cancel requests", () => {
	let scratch: IsolatedPancodeEnv;
	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-fleet-cancel-");
	});
	afterEach(() => scratch.restore());

	/** A session's live record naming `pid` as its owner on this host. */
	const writeLiveRecord = (id: string, pid: number) => {
		const now = new Date().toISOString();
		mkdirSync(liveSessionsDir(), { recursive: true });
		writeFileSync(
			liveRecordPath(id),
			`${JSON.stringify({ schema: 1, id, cwd: scratch.dir, cwdHash: cwdHash(scratch.dir), host: hostname(), pid, birth: null, startedAt: now, at: now, surface: "run", version: "0.0.0", user: "u" })}\n`,
		);
	};

	/** Run the command with stdout captured and stderr silenced. */
	const invoke = async (fn: typeof runFleetCancel, args: string[], options: { settleWaitMs?: number } = {}) => {
		const written: string[] = [];
		const write = process.stdout.write;
		const writeErr = process.stderr.write;
		process.stdout.write = ((chunk: string) => {
			written.push(chunk);
			return true;
		}) as typeof process.stdout.write;
		process.stderr.write = (() => true) as typeof process.stderr.write;
		let code: number;
		try {
			code = await fn(args, options);
		} finally {
			process.stdout.write = write;
			process.stderr.write = writeErr;
		}
		return { code, out: written.join("") };
	};
	const cancel = (args: string[], options: { settleWaitMs?: number } = {}) => invoke(runFleetCancel, args, options);
	const stop = (args: string[], options: { settleWaitMs?: number } = {}) => invoke(runFleetStop, args, options);

	it("hands the owner a request for its run exactly once and removes the file", () => {
		const path = join(pancodeStateDir(), "cancel-requests", "run-active.json");
		writeRunCancelRequest("run-active", "operator stop");
		strictEqual(existsSync(path), true);
		strictEqual(path.startsWith(scratch.dir), true);
		const taken = takeRunCancelRequest("run-active");
		strictEqual(taken?.runId, "run-active");
		strictEqual(taken?.reason, "operator stop");
		strictEqual(existsSync(path), false);
		strictEqual(takeRunCancelRequest("run-active"), null);
	});

	it("keeps the first root cancel request, reads it without consuming it, and clears it", () => {
		const first = writeRootCancelRequest("fleet-abc123", "first");
		const again = writeRootCancelRequest("fleet-abc123", "second");
		strictEqual(again.requestedAt, first.requestedAt);
		strictEqual(readRootCancelRequest("fleet-abc123")?.reason, "first");
		strictEqual(readRootCancelRequest("fleet-abc123")?.rootId, "fleet-abc123");
		clearRootCancelRequest("fleet-abc123");
		strictEqual(readRootCancelRequest("fleet-abc123"), null);
	});

	it("stops a sealed fleet root idempotently, refuses unknown/ambiguous roots, and enforces stop vs cancel split", async () => {
		ensurePancodeState();
		const record = writeFleetRootRecord({ rootId: "fleet-aa0001", playbook: "demo", cwd: scratch.dir });
		writeFleetRootRecord({ rootId: "fleet-aa0002", playbook: "demo", cwd: scratch.dir });
		strictEqual(fleetRootState(record, false), "running");
		writeFleetResult("fleet-aa0001", {
			type: "fleet_end",
			exitCode: 0,
			completion: { state: "completed", stopReason: null },
		});
		strictEqual(readFleetRootRecord("fleet-aa0001")?.state, "sealed");
		strictEqual(matchFleetRootIds("fleet-aa").length, 2);
		strictEqual(matchFleetRootIds("fleet-aa0001").join(), "fleet-aa0001");
		for (let i = 0; i < 2; i++) {
			const { code, out } = await stop(["fleet-aa0001", "--json"]);
			strictEqual(code, 0);
			// C6: one compact object with version 1.
			strictEqual(out.trimEnd().includes("\n"), false);
			const report = JSON.parse(out);
			strictEqual(report.version, 1);
			strictEqual(report.action, "already_sealed");
			strictEqual(report.exitCode, 0);
		}
		strictEqual(readRootCancelRequest("fleet-aa0001"), null);
		for (const [token, slug] of [
			["fleet-zz9999", "not_found"],
			["fleet-aa", "ambiguous"],
		] as const) {
			const { code, out } = await stop([token, "--json"]);
			strictEqual(code, 1);
			const failure = JSON.parse(out);
			deepStrictEqual([failure.version, failure.ok, failure.error.code], [1, false, slug]);
		}
		const unknownRun = await cancel(["run-unknown", "--json"]);
		strictEqual(unknownRun.code, 1);
		const unknownFailure = JSON.parse(unknownRun.out);
		deepStrictEqual([unknownFailure.version, unknownFailure.ok, unknownFailure.error.code], [1, false, "not_found"]);

		// No alias: fleet cancel refuses fleet roots and fleet stop refuses worker runs with exit 2 (usage).
		const wrongCancel = await cancel(["fleet-aa0001", "--json"]);
		const wrongCancelFailure = JSON.parse(wrongCancel.out);
		deepStrictEqual([wrongCancel.code, wrongCancelFailure.ok, wrongCancelFailure.error.code], [2, false, "usage"]);
		strictEqual(String(wrongCancelFailure.error.message).includes("fleet stop"), true);

		const wrongStop = await stop(["run-unknown", "--json"]);
		const wrongStopFailure = JSON.parse(wrongStop.out);
		deepStrictEqual([wrongStop.code, wrongStopFailure.ok, wrongStopFailure.error.code], [2, false, "usage"]);
		strictEqual(String(wrongStopFailure.error.message).includes("fleet cancel"), true);
	});

	// C19: the exit agrees with the report's state. Sealed (now or before) exits 0, accepted but settling exits 75,
	// and a malformed id is a usage error.
	it("exits 0 for an already sealed run, 75 while a run or root is still settling, and 2 for a malformed id", async () => {
		ensurePancodeState();
		const ledger = openRunRegistry();
		const created = () =>
			ledger.create({
				agentId: "scout",
				executionRole: "explorer",
				task: "cancel exit",
				connectionId: "local",
				wireModelId: "model",
				runtimeId: "openai",
				runtimeKind: "http",
				sessionId: null,
				cwd: scratch.dir,
			});
		const done = created();
		ledger.update(done.id, { status: "failed", outcome: "failed", endedAt: new Date().toISOString() });
		const live = created();
		ledger.update(live.id, {
			status: "running",
			lineage: { parentRunId: null, rootRunId: live.id, depth: 0, attempt: 0 },
		});
		ledger.update(live.id, { sessionId: "owner-alive" });
		await ledger.persist();
		// This process is the live owner, and it never applies the request.
		writeLiveRecord("owner-alive", process.pid);

		for (let i = 0; i < 2; i++) {
			const { code, out } = await cancel([done.id, "--json"]);
			const report = JSON.parse(out);
			deepStrictEqual(
				[code, report.version, report.action, report.state, report.outcome],
				[0, 1, "already_sealed", "sealed", "failed"],
			);
		}
		strictEqual(takeRunCancelRequest(done.id), null);
		const sealedText = await cancel([done.id]);
		deepStrictEqual([sealedText.code, sealedText.out], [0, `run ${done.id} had already sealed failed\n`]);

		const pending = await cancel([live.id, "--json"], { settleWaitMs: 0 });
		const report = JSON.parse(pending.out);
		deepStrictEqual([pending.code, report.action, report.state, report.owner], [75, "requested", "pending", "alive"]);
		const pendingText = await cancel([live.id], { settleWaitMs: 0 });
		strictEqual(pendingText.code, 75);
		strictEqual(pendingText.out.startsWith(`cancel requested for run ${live.id};`), true);
		strictEqual(takeRunCancelRequest(live.id)?.runId, live.id);

		writeFleetRootRecord({ rootId: "fleet-bb0001", playbook: "demo", cwd: scratch.dir });
		const root = await stop(["fleet-bb0001", "--json"], { settleWaitMs: 0 });
		const rootReport = JSON.parse(root.out);
		deepStrictEqual([root.code, rootReport.action, rootReport.state], [75, "requested", "pending"]);
		const rootText = await stop(["fleet-bb0001"], { settleWaitMs: 0 });
		strictEqual(rootText.code, 75);
		strictEqual(rootText.out.startsWith("stop requested for fleet root fleet-bb0001;"), true);
		strictEqual(readRootCancelRequest("fleet-bb0001")?.rootId, "fleet-bb0001");

		const malformed = await cancel(["bad id!", "--json"]);
		const failure = JSON.parse(malformed.out);
		deepStrictEqual([malformed.code, failure.ok, failure.error.code], [2, false, "usage"]);
	});

	it("seals a root whose owner died: its collective closes failed and its in-flight code seat ends with its run", async () => {
		ensurePancodeState();
		writeFleetRootRecord({ rootId: "fleet-dd0001", playbook: "demo", cwd: scratch.dir });
		const ownerFile = join(pancodeStateDir(), "fleet-runs", "owners", "fleet-dd0001.json");
		const owned = JSON.parse(readFileSync(ownerFile, "utf8"));
		owned.owner.bootId = "another-boot";
		owned.owner.birthToken = "another-birth";
		writeFileSync(ownerFile, JSON.stringify(owned));
		const ledgerId = normalizeLedgerId("fleet-dd0001");
		const opened = await openCollective({
			ledger: ledgerId,
			origin: "plan test",
			root: "fleet-dd0001",
			tasks: [{ title: "wait: slow", brief: "slow" }],
			policy: {
				form: "serialized",
				audience: "all",
				carry: "output",
				failure: "stop",
				settle: { kind: "all" },
				workers: 1,
			},
		});
		const seat = await seatAttempt(
			{ id: ledgerId, collective: opened.collective, task: opened.tasks[0] as string },
			false,
		);
		ok(seat);
		joinAttemptSeat(seat, {
			agent: "code slow",
			role: "code",
			run: "code-dd0001",
			node: "local",
			route: { connection: "code", model: "slow" },
			capabilities: {
				hostFacts: false,
				readBoard: false,
				propose: false,
				peerData: false,
				directive: false,
				abort: false,
			},
		});
		// The owner died here: nothing ends the attempt or closes the collective, and the writer is gone with it.
		await releaseHostLedger(ledgerId);

		strictEqual(await sealOrphanedFleetRoots(openRunRegistry(), pancodeStateDir()), 1);

		const collective = foldLedger(readLedgerSource(ledgerId).entries).collectives.at(-1);
		deepStrictEqual(
			[collective?.close?.outcome, collective?.attempts[0]?.end?.outcome, collective?.attempts[0]?.end?.run],
			["failed", "abandoned", "code-dd0001"],
		);
		ok(collective?.close?.reason?.includes("fleet-dd0001"));
		deepStrictEqual(
			[readFleetRootRecord("fleet-dd0001")?.state, readFleetResult("fleet-dd0001")?.causes],
			[
				"sealed",
				[
					{
						code: "owner_gone",
						pid: owned.pid,
						host: owned.host,
						message: "the owning process exited before the root sealed",
					},
				],
			],
		);
		strictEqual(await sealOrphanedFleetRoots(openRunRegistry(), pancodeStateDir()), 0);
	});

	it("answers fleet wait on an orphaned root with the plan hash its run record bound (c-l7b-r)", async () => {
		ensurePancodeState();
		writeFleetRootRecord({ rootId: "fleet-cc0001", playbook: "demo", cwd: scratch.dir });
		await writeFleetRun({
			version: 1,
			id: "fleet-cc0001",
			fleet: "demo",
			planHash: "b".repeat(64),
			planIdentityHash: "c".repeat(64),
			cwd: scratch.dir,
			stepIds: ["step"],
			planSteps: [],
			vars: {},
			startedAt: new Date().toISOString(),
			endedAt: null,
			resumedFrom: null,
			steps: [],
		});
		// The owner is this process on another boot, so the record reads as orphaned.
		const ownerFile = join(pancodeStateDir(), "fleet-runs", "owners", "fleet-cc0001.json");
		const owned = JSON.parse(readFileSync(ownerFile, "utf8"));
		owned.owner.bootId = "another-boot";
		owned.owner.birthToken = "another-birth";
		writeFileSync(ownerFile, JSON.stringify(owned));
		const record = readFleetRootRecord("fleet-cc0001");
		strictEqual(record !== null && fleetRootState(record, false), "orphaned");
		const written: string[] = [];
		const write = process.stdout.write;
		const writeErr = process.stderr.write;
		process.stdout.write = ((chunk: string) => {
			written.push(chunk);
			return true;
		}) as typeof process.stdout.write;
		process.stderr.write = (() => true) as typeof process.stderr.write;
		let code: number;
		try {
			code = await runFleetWait(["fleet-cc0001", "--json"]);
		} finally {
			process.stdout.write = write;
			process.stderr.write = writeErr;
		}
		const document = JSON.parse(written.join(""));
		deepStrictEqual([code, document.causes[0]?.code, document.planHash], [1, "owner_gone", "b".repeat(64)]);
	});

	it("keeps a stopped worktree run's idle task worktree for --resume, and the completed resume removes it", async () => {
		ensurePancodeState();
		const root = join(scratch.dir, "repo");
		mkdirSync(root);
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
		git("init", "-q");
		git("config", "user.name", "Contract");
		git("config", "user.email", "contract@example.invalid");
		writeFileSync(join(root, "base.txt"), "base");
		git("add", ".");
		git("commit", "-qm", "base");
		const playbook = parsePlaybook(
			[
				"---",
				"version: 5",
				"name: wt",
				"steps:",
				"  - {kind: code, id: plan, command: noop, scope: readonly, dependencies: []}",
				"  - {kind: code, id: build, command: noop, scope: worktree, dependencies: [plan]}",
				"maxWorkers: 1",
				"onFailure: stop",
				"---",
				"build it",
			].join("\n"),
			join(root, "wt.md"),
		);
		const noop = {
			id: "noop",
			argv: [process.execPath, "-e", "0"],
			cwd: "",
			timeoutMs: 10000,
			env: [],
			description: "noop",
		};
		const commands = { version: 1 as const, path: join(root, "commands.yaml"), commands: new Map([["noop", noop]]) };
		const plan = compileFleetExecutionPlan({
			playbook,
			commands,
			task: "build it",
			resolveAgent: () => {
				throw new Error("no agent steps");
			},
		});
		const notices: string[] = [];
		const kinds = new Map<string, string | undefined>();
		const run = (fleetRootId: string, extra: Partial<Parameters<typeof executeFleetRun>[0]>) =>
			executeFleetRun({
				plan,
				playbookName: "wt",
				commands,
				workspaceRoot: root,
				fleetRootId,
				dispatch: {} as Parameters<typeof executeFleetRun>[0]["dispatch"],
				agents: {} as Parameters<typeof executeFleetRun>[0]["agents"],
				attributionEnabled: false,
				onNotice: (text, kind) => {
					notices.push(text);
					kinds.set(text, kind);
				},
				...extra,
			});
		// A fresh run stopped before it writes its durable ledger record cannot be resumed, so its idle worktree is removed.
		const earlyStop = new AbortController();
		earlyStop.abort();
		await run("fleet-dd0000", { signal: earlyStop.signal, stopped: () => true }).catch(() => undefined);
		strictEqual(readFleetRun("fleet-dd0000"), null);
		strictEqual(loadKeptTaskWorktree(root, "fleet-dd0000"), null);
		strictEqual(
			notices.some((text) => text.includes("--resume fleet-dd0000")),
			false,
			notices.join("\n"),
		);

		// A non-stop abort (such as SIGINT or a timeout) removes an idle worktree instead of keeping it.
		const nonStop = new AbortController();
		let nonStopAdmissions = 0;
		await run("fleet-dd0009", {
			signal: nonStop.signal,
			stopped: () => false,
			beforeStepAdmission: () => {
				if (++nonStopAdmissions === 2) nonStop.abort();
			},
		}).catch(() => undefined);
		strictEqual(loadKeptTaskWorktree(root, "fleet-dd0009"), null);

		// The stop arrives while the plan step runs, so the build step is never admitted and nothing was written.
		const stop = new AbortController();
		let admissions = 0;
		const keptCallbacks: unknown[] = [];
		await run("fleet-dd0001", {
			signal: stop.signal,
			stopped: () => stop.signal.aborted,
			onWorktreeKept: (kept) => keptCallbacks.push(kept),
			beforeStepAdmission: () => {
				if (++admissions === 2) stop.abort();
			},
		}).catch(() => undefined);
		strictEqual(loadKeptTaskWorktree(root, "fleet-dd0001")?.kind, "kept");
		strictEqual(keptCallbacks.length, 0);
		ok(
			notices.some((text) => text.includes("for fleet run --resume fleet-dd0001")),
			notices.join("\n"),
		);
		const record = readFleetRun("fleet-dd0001");
		const planned = record !== null ? planFleetResume(record, plan, playbook, {}, root) : null;
		if (record === null || planned?.ok !== true) throw new Error(`not resumable: ${JSON.stringify(planned)}`);

		// A resumed run that ends before writing its own record must not destroy the prior run's kept worktree.
		const failedResume = new AbortController();
		failedResume.abort();
		await run("fleet-dd0003", {
			signal: failedResume.signal,
			stopped: () => false,
			resume: { record, replayed: planned.replayed },
		}).catch(() => undefined);
		strictEqual(readFleetRun("fleet-dd0003"), null);
		strictEqual(loadKeptTaskWorktree(root, "fleet-dd0001")?.kind, "kept");
		ok(
			notices.some((text) => text.includes("ended before starting; kept task worktree") && text.includes("fleet-dd0001")),
			notices.join("\n"),
		);

		// Even if a late stop arrives after the resumed run completes cleanly, its idle worktree is removed.
		const outcome = await run("fleet-dd0002", {
			resume: { record, replayed: planned.replayed },
			stopped: () => true,
		});
		strictEqual(outcome.cleanRun, true);
		strictEqual(loadKeptTaskWorktree(root, "fleet-dd0001"), null);
		ok(notices.includes("fleet fleet-dd0002 changed nothing; removed its task worktree"), notices.join("\n"));
		// Keeping or removing a task worktree is what the run meant to do, so the TUI must not draw it as a failure.
		const settledNotices = notices.filter((text) => /kept (its )?task worktree|removed its task worktree/.test(text));
		ok(settledNotices.length >= 3, notices.join("\n"));
		for (const text of settledNotices) strictEqual(kinds.get(text), "progress", text);
	});

	// The owner is the session that dispatched the run, or for a fleet step the root's owner; neither is an
	// assignment row, and the ledger attempt ends with the sealed run.
	for (const fleetStep of [false, true]) {
		it(`seals a ${fleetStep ? "fleet step" : "session run"} whose owner is gone instead of waiting on a request`, async () => {
			ensurePancodeState();
			const ledger = openRunRegistry();
			const row = ledger.create({
				agentId: "scout",
				executionRole: "explorer",
				task: "orphaned work",
				connectionId: "local",
				wireModelId: "model",
				runtimeId: "openai",
				runtimeKind: "http",
				sessionId: "owner-gone",
				cwd: scratch.dir,
			});
			writeLiveRecord("owner-gone", 99_999_999);
			const ledgerId = normalizeLedgerId("owner-gone");
			if (fleetStep) {
				writeFleetRootRecord({ rootId: "fleet-ee0001", playbook: "demo", cwd: scratch.dir, session: "owner-gone" });
				const ownerFile = join(pancodeStateDir(), "fleet-runs", "owners", "fleet-ee0001.json");
				const owned = JSON.parse(readFileSync(ownerFile, "utf8"));
				owned.owner.bootId = "another-boot";
				writeFileSync(ownerFile, JSON.stringify(owned));
			}
			const opened = await openCollective({
				ledger: ledgerId,
				origin: "cancel test",
				...(fleetStep ? { root: "fleet-ee0001" } : {}),
				tasks: [{ title: "orphaned work", brief: "orphaned work" }],
				policy: {
					form: "serialized",
					audience: "all",
					carry: "output",
					failure: "stop",
					settle: { kind: "all" },
					workers: 1,
				},
			});
			const seat = await seatAttempt(
				{ id: ledgerId, collective: opened.collective, task: opened.tasks[0] as string },
				false,
			);
			ok(seat);
			ok(
				joinAttemptSeat(seat, {
					agent: "scout",
					role: "explorer",
					run: row.id,
					node: "local",
					route: { connection: "local", model: "model" },
					capabilities: {
						hostFacts: false,
						readBoard: false,
						propose: false,
						peerData: false,
						directive: false,
						abort: false,
					},
				}),
			);
			await releaseHostLedger(ledgerId);
			ledger.update(row.id, {
				status: "running",
				ledgerLocator: { ledger: ledgerId, collective: opened.collective, member: seat.member },
			});
			await ledger.persist();

			const { code, out } = await invoke(runFleetCancel, [row.id, "--json"]);
			const report = JSON.parse(out);
			deepStrictEqual(
				[code, report.version, report.owner, report.ownerPid, report.action],
				[0, 1, "gone", fleetStep ? process.pid : 99_999_999, "sealed_orphan"],
			);
			strictEqual(takeRunCancelRequest(row.id), null);
			const collective = foldLedger(readLedgerSource(ledgerId).entries).collectives.at(-1);
			deepStrictEqual(
				[collective?.attempts[0]?.end?.outcome, collective?.attempts[0]?.end?.run, collective?.close?.outcome],
				["canceled", row.id, "failed"],
			);
			if (fleetStep) strictEqual(readFleetRootRecord("fleet-ee0001")?.state, "sealed");
		});
	}

	it("seals a session-launched root with its fleet_end document and stops it on a durable stop request", async () => {
		ensurePancodeState();
		const step = { stepId: "build", kind: "agent", waveIndex: 0, assignmentId: "asg-build" } as const;
		// A keypress or permission reply launches with no telemetry context; the run still binds the launching session.
		const runSessions: Array<string | null | undefined> = [];
		// The run learns it was stopped, not merely aborted, so a worktree run keeps its task worktree for --resume.
		const stoppedReads: boolean[] = [];
		const launcher = createFleetRunLauncher({
			dispatch: {} as DispatchContract,
			agents: { getSpec: () => null },
			workspaceRoot: () => scratch.dir,
			sessionId: () => "session-launch",
			run: (input) =>
				new Promise<FleetRunOutcome>((_resolve, reject) => {
					runSessions.push(telemetryContext()?.sessionId);
					void Promise.resolve().then(() => runSessions.push(telemetryContext()?.sessionId));
					input.onStarted?.();
					input.onStepDispatched?.(step);
					stoppedReads.push(input.stopped?.() === true);
					input.signal?.addEventListener("abort", () => {
						stoppedReads.push(input.stopped?.() === true);
						input.onStepSettled?.({
							...step,
							succeeded: false,
							failureReason: "stopped mid-step",
							terminalRunId: "run-build",
							pricing: sumPricing([]),
						});
						reject(new Error("the fleet was stopped"));
					});
				}),
		});
		const preview = {
			name: "hello",
			vars: {},
			plan: { hash: "plan-hello" },
			commands: null,
			budget: { playbookUsd: null },
		} as unknown as FleetRunPreview;
		// A surface watching the session sees the main agent's run as it sees its own, through to the sealed settlement.
		const watched: string[] = [];
		launcher.watch(({ origin }) => ({
			started: () => watched.push(`started:${origin}`),
			stepDispatched: (_root, event) => watched.push(`dispatched:${event.stepId}`),
			settled: (settlement) => watched.push(`settled:${settlement.stoppedBy}`),
		}));
		const launch = launcher.launch({ preview, origin: "model" });
		if (launch.status !== "launched") throw new Error(launch.reason);
		strictEqual(/^fleet-[0-9a-f]{12}$/.test(launch.rootId), true);
		const second = launcher.launch({ preview, origin: "operator" });
		strictEqual(second.status, "refused");
		strictEqual(second.status === "refused" && second.reason.includes(`root=${launch.rootId}`), true);
		deepStrictEqual(await launch.admitted, { status: "started" });
		strictEqual(readFleetRootRecord(launch.rootId)?.state, "running");

		writeRootCancelRequest(launch.rootId, "operator stop");
		const settled = await launch.settled;
		strictEqual(settled.stoppedBy, "fleet_stop");
		strictEqual(settled.exitCode, 1);
		const document = readFleetResult(launch.rootId);
		deepStrictEqual(document?.completion, { state: "stopped", stopReason: "stopped" });
		deepStrictEqual(document?.causes, [
			{ code: "interrupted", signal: null, by: "fleet_stop" },
			{ code: "run_failed", message: "step build failed: stopped mid-step" },
		]);
		deepStrictEqual(document?.verdict, {
			aggregate: "fail",
			steps: [{ stepId: "build", runId: "run-build", outcome: "failed" }],
		});
		strictEqual(readFleetRootRecord(launch.rootId)?.state, "sealed");
		strictEqual(readRootCancelRequest(launch.rootId), null);
		strictEqual(launcher.inFlight(), null);
		deepStrictEqual(runSessions, ["session-launch", "session-launch"]);
		deepStrictEqual(watched, ["started:model", "dispatched:build", "settled:fleet_stop"]);
		deepStrictEqual(stoppedReads, [false, true]);
	});

	it("opens the terminal's session for a run typed before its first turn, so the run never goes unbound", () => {
		const opened: unknown[] = [];
		let current: { id: string } | null = null;
		const session = {
			current: () => current,
			create: (input: unknown) => {
				opened.push(input);
				current = { id: "session-opened" };
				return current;
			},
		} as unknown as SessionContract;
		const settings = { chat: { connection: "openai-codex", model: "gpt-6-luna" } } as PancodeSettings;
		strictEqual(launchSessionId(session, settings), "session-opened");
		strictEqual(launchSessionId(session, settings), "session-opened");
		deepStrictEqual(opened, [{ cwd: process.cwd(), connection: "openai-codex", model: "gpt-6-luna" }]);
		strictEqual(launchSessionId(undefined, settings), null);
	});

	it("closes an orphaned session-owned fleet collective failed with the owner-gone reason after endRecoveredAttempts", async () => {
		ensurePancodeState();
		const sessionId = "sess-fleet-orphan";
		const rootId = "fleet-dd0002";
		writeFleetRootRecord({ rootId, playbook: "demo", cwd: scratch.dir, session: sessionId });
		const ownerFile = join(pancodeStateDir(), "fleet-runs", "owners", `${rootId}.json`);
		const owned = JSON.parse(readFileSync(ownerFile, "utf8"));
		owned.owner.bootId = "another-boot";
		owned.owner.birthToken = "another-birth";
		writeFileSync(ownerFile, JSON.stringify(owned));

		const ledgerId = normalizeLedgerId(sessionId);
		const opened = await openCollective({
			ledger: ledgerId,
			origin: "plan session-orphan",
			root: rootId,
			tasks: [
				{ title: "prep: fast", brief: "prep" },
				{ title: "inspect: reviewer", brief: "inspect" },
			],
			policy: {
				form: "serialized",
				audience: "all",
				carry: "output",
				failure: "stop",
				settle: { kind: "all" },
				workers: 1,
			},
		});
		const s1 = await seatAttempt({ id: ledgerId, collective: opened.collective, task: opened.tasks[0] as string }, false);
		ok(s1);
		joinAttemptSeat(s1, {
			agent: "code fast",
			role: "code",
			run: "code-prep-1",
			node: "local",
			route: { connection: "code", model: "fast" },
			capabilities: {
				hostFacts: false,
				readBoard: false,
				propose: false,
				peerData: false,
				directive: false,
				abort: false,
			},
		});
		endAttemptSeat(s1, { outcome: "succeeded", outcomeDetail: "code step prep passed" }, false);

		const s2 = await seatAttempt({ id: ledgerId, collective: opened.collective, task: opened.tasks[1] as string }, false);
		ok(s2);
		joinAttemptSeat(s2, {
			agent: "reviewer",
			role: "worker",
			run: "run-inspect-1",
			node: "local",
			route: { connection: "openai-codex", model: "gpt-6-luna" },
			capabilities: {
				hostFacts: true,
				readBoard: true,
				propose: true,
				peerData: true,
				directive: false,
				abort: false,
			},
		});
		await releaseHostLedger(ledgerId);

		const runs = openRunRegistry();
		runs.create({
			id: "run-inspect-1",
			agentId: "reviewer",
			executionRole: "checker",
			task: "inspect",
			connectionId: "local",
			wireModelId: "model",
			runtimeId: "openai",
			runtimeKind: "http",
			sessionId,
			cwd: scratch.dir,
			ledgerLocator: { ledger: ledgerId, collective: opened.collective, member: s2.member },
		});
		runs.update("run-inspect-1", { status: "dead", outcome: "stalled", endedAt: new Date().toISOString() });

		await endRecoveredAttempts(runs, ["run-inspect-1"], pancodeStateDir());
		strictEqual(foldLedger(readLedgerSource(ledgerId).entries).collectives.at(-1)?.close, undefined);
		strictEqual(await sealOrphanedFleetRoots(runs, pancodeStateDir()), 1);

		const collective = foldLedger(readLedgerSource(ledgerId).entries).collectives.at(-1);
		deepStrictEqual(
			[collective?.close?.outcome, collective?.attempts[1]?.end?.outcome, collective?.attempts[1]?.end?.run],
			["failed", "stalled", "run-inspect-1"],
		);
		ok(collective?.close?.reason?.includes(rootId));
		strictEqual(readFleetRootRecord(rootId)?.state, "sealed");
	});

	it("defers sealing an orphaned fleet root until collectives with still-live runs can close", async () => {
		ensurePancodeState();
		const rootId = "fleet-dd0003";
		writeFleetRootRecord({ rootId, playbook: "demo", cwd: scratch.dir });
		const ownerFile = join(pancodeStateDir(), "fleet-runs", "owners", `${rootId}.json`);
		const owned = JSON.parse(readFileSync(ownerFile, "utf8"));
		owned.owner.bootId = "another-boot";
		owned.owner.birthToken = "another-birth";
		writeFileSync(ownerFile, JSON.stringify(owned));

		const ledgerId = normalizeLedgerId(rootId);
		const c1 = await openCollective({
			ledger: ledgerId,
			origin: "plan c1",
			root: rootId,
			tasks: [{ title: "s1", brief: "s1" }],
			policy: {
				form: "serialized",
				audience: "all",
				carry: "output",
				failure: "stop",
				settle: { kind: "all" },
				workers: 1,
			},
		});
		const c2 = await openCollective({
			ledger: ledgerId,
			origin: "plan c2",
			root: rootId,
			tasks: [{ title: "s2", brief: "s2" }],
			policy: {
				form: "serialized",
				audience: "all",
				carry: "output",
				failure: "stop",
				settle: { kind: "all" },
				workers: 1,
			},
		});
		const seat1 = await seatAttempt({ id: ledgerId, collective: c1.collective, task: c1.tasks[0] as string }, false);
		ok(seat1);
		joinAttemptSeat(seat1, {
			agent: "code fast",
			role: "code",
			run: "code-c1",
			node: "local",
			route: { connection: "code", model: "fast" },
			capabilities: {
				hostFacts: false,
				readBoard: false,
				propose: false,
				peerData: false,
				directive: false,
				abort: false,
			},
		});
		const seat2 = await seatAttempt({ id: ledgerId, collective: c2.collective, task: c2.tasks[0] as string }, false);
		ok(seat2);
		joinAttemptSeat(seat2, {
			agent: "reviewer",
			role: "worker",
			run: "run-live-c2",
			node: "local",
			route: { connection: "openai-codex", model: "gpt-6-luna" },
			capabilities: {
				hostFacts: true,
				readBoard: true,
				propose: true,
				peerData: true,
				directive: false,
				abort: false,
			},
		});
		await releaseHostLedger(ledgerId);

		const runs = openRunRegistry();
		runs.create({
			id: "run-live-c2",
			agentId: "reviewer",
			executionRole: "checker",
			task: "s2",
			connectionId: "local",
			wireModelId: "model",
			runtimeId: "openai",
			runtimeKind: "http",
			sessionId: null,
			cwd: scratch.dir,
			ledgerLocator: { ledger: ledgerId, collective: c2.collective, member: seat2.member },
		});
		runs.update("run-live-c2", { status: "running" });

		strictEqual(await sealOrphanedFleetRoots(runs, pancodeStateDir()), 0);
		let collectives = foldLedger(readLedgerSource(ledgerId).entries).collectives;
		deepStrictEqual(
			[collectives[0]?.close?.outcome, collectives[1]?.close, readFleetResult(rootId)],
			["failed", undefined, null],
		);

		runs.update("run-live-c2", { status: "dead", outcome: "stalled", endedAt: new Date().toISOString() });
		strictEqual(await sealOrphanedFleetRoots(runs, pancodeStateDir()), 1);
		collectives = foldLedger(readLedgerSource(ledgerId).entries).collectives;
		deepStrictEqual(
			[collectives[1]?.close?.outcome, collectives[1]?.attempts[0]?.end?.outcome, readFleetRootRecord(rootId)?.state],
			["failed", "stalled", "sealed"],
		);
		ok(collectives[1]?.close?.reason?.includes(rootId));
		strictEqual(await sealOrphanedFleetRoots(runs, pancodeStateDir()), 0);
	});

	it("marks a finished root result_not_saved when results dir is unwritable and monitor wait/collect return at once (E2)", async () => {
		ensurePancodeState();
		const resultsDir = join(pancodeStateDir(), "fleet-runs", "results");
		mkdirSync(resultsDir, { recursive: true });
		const launcher = createFleetRunLauncher({
			dispatch: {} as DispatchContract,
			agents: { getSpec: () => null },
			workspaceRoot: () => scratch.dir,
			sessionId: () => "session-e2",
			run: async (input) => {
				const step = { stepId: "build", kind: "agent", waveIndex: 0, assignmentId: "asg-e2" } as const;
				input.onStarted?.();
				input.onStepDispatched?.(step);
				input.onStepSettled?.({ ...step, succeeded: true, terminalRunId: "run-e2", pricing: sumPricing([]) });
				return {
					cleanRun: true,
					succeededStepCount: 1,
					requiredStepCount: 1,
					report: {
						stepOutcomes: [],
						results: new Map(),
						loops: [],
						needsDecision: [],
						stoppedEarly: false,
						totalDurationMs: 1,
					},
					worktree: null,
					spend: sumPricing([]),
					tokens: null,
				} as unknown as FleetRunOutcome;
			},
		});
		const preview = {
			name: "hello",
			vars: {},
			plan: { hash: "plan-e2" },
			commands: null,
			budget: { playbookUsd: null },
		} as unknown as FleetRunPreview;
		chmodSync(resultsDir, 0o500);
		try {
			const launch = launcher.launch({ preview, origin: "model", detached: true });
			if (launch.status !== "launched") throw new Error(launch.reason);
			const settled = await launch.settled;
			ok(typeof settled.resultError === "string" && settled.resultError.length > 0);
			strictEqual(readFleetResult(launch.rootId), null);
			const ownerRecord = readFleetRootRecord(launch.rootId);
			strictEqual(ownerRecord?.state, "result_not_saved");
			strictEqual(ownerRecord !== null ? fleetRootState(ownerRecord, false) : null, "result_not_saved");
			deepStrictEqual(launcher.uncollected(), [
				{ rootId: launch.rootId, name: "hello", sealed: false, resultError: settled.resultError },
			]);

			const ownership = dispatchOwnership({ sessionId: "session-e2", cwd: scratch.dir });
			const collected: string[] = [];
			for (const mode of ["wait", "collect"] as const) {
				const res = await monitorFleetRoot({
					rootId: launch.rootId,
					mode,
					timeoutMs: 5_000,
					signal: undefined,
					ownership,
					onCollected: (id) => collected.push(id),
				});
				strictEqual(res.kind, "error");
				strictEqual(res.details?.state, "result_not_saved");
				strictEqual(res.details?.timedOut, false);
				strictEqual(res.details?.complete, false);
			}
			deepStrictEqual(collected, [launch.rootId, launch.rootId]);
		} finally {
			chmodSync(resultsDir, 0o700);
		}
	});
});
