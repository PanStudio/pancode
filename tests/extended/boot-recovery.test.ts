// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { installDiagnosticSink } from "../../src/core/diagnostics.js";
import type { DomainContext } from "../../src/core/domain-loader.js";
import { createWorktreeBootRecovery, type WorktreeBootRecovery } from "../../src/domains/dispatch/boot-recovery.js";
import { ROUTE_HISTORY_WARM_DELAY_MS } from "../../src/domains/dispatch/bundle-support.js";
import type { DispatchBundleOptions } from "../../src/domains/dispatch/bundle-types.js";
import type { DispatchContract, DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { DispatchEngineUnavailableError } from "../../src/domains/dispatch/deferred-contract.js";
import { dispatchDrainAllowanceMs } from "../../src/domains/dispatch/drain-allowance.js";
import { createDispatchDomainModule } from "../../src/domains/dispatch/module.js";
import { createRouteObserver } from "../../src/domains/dispatch/route-observer.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import type { SpawnedWorker } from "../../src/domains/dispatch/worker-spawn.js";
import {
	claimCompeteGroup,
	recoverCleanupReadyCompeteGroups,
	registerCompeteGroupRun,
} from "../../src/tools/compete-worktrees.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import { dispatchTestContext, fastReproducibility, makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/** The signal that ended a worker this test spawned, once it has been reaped. */
async function exitSignal(child: ChildProcess | null): Promise<NodeJS.Signals | null> {
	if (child === null) return null;
	if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
	return child.signalCode;
}

/**
 * A crashed coordinator's compete group: its owner lease names this PID under
 * a birth token it never had, and its one leased worker ignores SIGTERM, so
 * recovery spends the full exit grace before it escalates.
 */
describe("compete recovery after a restart", () => {
	let root: string;
	let worker: ChildProcess | null = null;
	let scratch: IsolatedPancodeEnv;

	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-boot-recovery-home-");
		root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-boot-recovery-")));
		git(root, "init", "-q", "-b", "main");
		git(root, "config", "user.email", "t@local");
		git(root, "config", "user.name", "t");
		writeFileSync(join(root, ".gitignore"), ".pancode/\n");
		git(root, "add", ".");
		git(root, "commit", "-q", "-m", "init");
		worker = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});console.log('up');setInterval(()=>{},1000)"], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		await new Promise((resolve) => worker?.stdout?.once("data", resolve));
		const ownership = claimCompeteGroup(root, "g1");
		registerCompeteGroupRun(ownership, { runId: "r1", pid: worker.pid ?? null, runtimeKind: "http" });
		const manifestPath = join(ownership.directory, ".pancode-compete-owner.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { owner: Record<string, unknown> };
		manifest.owner = { ...manifest.owner, birthToken: "linux:1" };
		writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	});

	afterEach(() => {
		if (worker !== null && worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
		rmSync(root, { recursive: true, force: true });
		scratch.restore();
	});

	it("terminates a leased worker without holding the event loop", async () => {
		let settled = false;
		const recovery = recoverCleanupReadyCompeteGroups(root).finally(() => {
			settled = true;
		});
		await new Promise((resolve) => setImmediate(resolve));
		strictEqual(settled, false);
		const result = await recovery;
		deepStrictEqual(result, { cleaned: ["g1"], preserved: [], failed: [] });
		strictEqual(await exitSignal(worker), "SIGKILL");
		strictEqual(existsSync(join(root, ".pancode", "worktrees", "g1")), false);
	});

	it("runs nothing until boot starts it, then settles once", async () => {
		const lines: string[] = [];
		const handle = createWorktreeBootRecovery({ cwd: root, worktreeRootSetting: "disk", report: (l) => lines.push(l) });
		await new Promise((resolve) => setImmediate(resolve));
		strictEqual(handle.started, false);
		strictEqual(worker?.signalCode, null);
		const first = handle.start();
		strictEqual(handle.start(), first);
		await handle.settled;
		deepStrictEqual(lines, []);
		strictEqual(await exitSignal(worker), "SIGKILL");
		strictEqual(existsSync(join(root, ".pancode", "worktrees", "g1")), false);
	});
});

const REQUEST: DispatchRequest = {
	agentId: "scout",
	executionRole: "explorer",
	task: "Inspect isolated fixture evidence.",
	requestOrigin: "internal",
	resultContractOverride: { kind: "provenance-report" },
};

/** A boot recovery the test settles by hand; `begun` settles on the first start. */
function heldRecovery(): WorktreeBootRecovery & { starts: number; begun: Promise<void>; release(): void } {
	let release!: () => void;
	const settled = new Promise<void>((resolve) => {
		release = resolve;
	});
	let begin!: () => void;
	const begun = new Promise<void>((resolve) => {
		begin = resolve;
	});
	const handle = {
		starts: 0,
		started: false,
		settled,
		begun,
		release,
		start() {
			handle.starts += 1;
			handle.started = true;
			begin();
			return settled;
		},
	};
	return handle;
}

/** A one-target fleet whose stub explorer reports at once, recovering through `recovery`. */
function fleetParts(recovery: WorktreeBootRecovery) {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.connections = [{ id: "default", runtime: "openai", defaultModel: "gpt-4o" }];
	settings.fleet.default.connection = "default";
	settings.fleet.default.model = "gpt-4o";
	let spawned = 0;
	const options: DispatchBundleOptions = {
		heartbeatIntervalMs: 3_600_000,
		bootRecovery: recovery,
		spawnWorker: () => {
			spawned += 1;
			const worker: SpawnedWorker = {
				pid: null,
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				heartbeatAt: { current: Date.now(), monotonic: performance.now() },
				abort: () => {},
				send: () => true,
				events: (async function* () {
					yield {
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
						},
					};
				})(),
			};
			return worker;
		},
	};
	return { context: dispatchStubContext({ settings }), options, spawned: () => spawned };
}

/** An interrupted run the ledger still shows running under a dead pid. */
function abandonedRow(cwd: string) {
	const ledger = openRunRegistry({ maxRuns: 10 });
	const row = ledger.create({
		agentId: "coder",
		executionRole: "builder",
		task: "interrupted work",
		connectionId: "default",
		wireModelId: "gpt-4o",
		runtimeId: "openai",
		runtimeKind: "http",
		sessionId: null,
		cwd,
	});
	ledger.update(row.id, { status: "running", pid: 999_999, heartbeatAt: row.startedAt });
	return { ledger, row };
}

describe("dispatch admission during boot recovery", () => {
	let scratch: IsolatedPancodeEnv;
	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-boot-admission-");
	});
	afterEach(() => scratch.restore());

	function fleet(recovery: WorktreeBootRecovery) {
		const { context, options, spawned } = fleetParts(recovery);
		return { bundle: makeDispatchBundle(context, options), spawned };
	}

	it("starts recovery on the first dispatch and admits it only once recovery settles", async () => {
		const abandoned = openRunRegistry({ maxRuns: 10 });
		const row = abandoned.create({
			agentId: "coder",
			executionRole: "builder",
			task: "interrupted work",
			connectionId: "default",
			wireModelId: "gpt-4o",
			runtimeId: "openai",
			runtimeKind: "http",
			sessionId: null,
			cwd: scratch.dir,
		});
		abandoned.update(row.id, { status: "running", pid: 999_999, heartbeatAt: row.startedAt });
		await abandoned.persist();

		const recovery = heldRecovery();
		const { bundle, spawned } = fleet(recovery);
		try {
			await bundle.extension.start();
			strictEqual(recovery.starts, 0);
			strictEqual(openRunRegistry({ maxRuns: 10 }).get(row.id)?.status, "running");

			const admitted = bundle.contract.dispatch({ ...REQUEST, cwd: scratch.dir });
			await new Promise((resolve) => setImmediate(resolve));
			strictEqual(recovery.starts, 1);
			strictEqual(spawned(), 0);

			recovery.release();
			const handle = await admitted;
			await handle.finalPromise;
			strictEqual(spawned(), 1);
			strictEqual(openRunRegistry({ maxRuns: 10 }).get(row.id)?.status, "dead");
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("keeps a run a sibling settled while recovery was held", async () => {
		const { ledger, row } = abandonedRow(scratch.dir);
		await ledger.persist();
		const recovery = heldRecovery();
		const { bundle } = fleet(recovery);
		try {
			await bundle.extension.start();
			const sibling = openRunRegistry({ maxRuns: 10 });
			sibling.update(row.id, { status: "completed", endedAt: new Date().toISOString(), exitCode: 0 });
			await sibling.persist();

			const gate = bundle.contract.awaitStartupRecovery?.();
			strictEqual(recovery.starts, 1);
			recovery.release();
			await gate;
			strictEqual(openRunRegistry({ maxRuns: 10 }).get(row.id)?.status, "completed");
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("reports a ledger that no longer reads once and admits dispatch once it reads again", async () => {
		const { ledger } = abandonedRow(scratch.dir);
		await ledger.persist();
		const runsPath = join(scratch.dir, "state", "runs.json");
		const intact = readFileSync(runsPath, "utf8");
		const recovery = heldRecovery();
		const { bundle, spawned } = fleet(recovery);
		const reports: string[] = [];
		const uninstall = installDiagnosticSink((text) => reports.push(text));
		try {
			await bundle.extension.start();
			writeFileSync(runsPath, "{ not json");
			const gate = bundle.contract.awaitStartupRecovery?.();
			recovery.release();
			await gate;
			strictEqual(reports.filter((line) => line.includes("ledger recovery")).length, 1, reports.join(""));

			writeFileSync(runsPath, intact);
			const handle = await bundle.contract.dispatch({ ...REQUEST, cwd: scratch.dir });
			await handle.finalPromise;
			strictEqual(spawned(), 1);
		} finally {
			uninstall();
			await bundle.extension.stop?.();
		}
	});

	it("holds the dispatch tool's own gate and compete recovery until boot recovery settles", async () => {
		const recovery = heldRecovery();
		const { bundle, spawned } = fleet(recovery);
		await bundle.extension.start();
		try {
			const touched: string[] = [];
			let held = true;
			const dispatch = new Proxy(bundle.contract, {
				get(target, key, receiver) {
					if (held && typeof key === "string") touched.push(key);
					return Reflect.get(target, key, receiver);
				},
			}) as DispatchContract;
			const agents = dispatchStubContext().getContract("agents");
			const tool = createDispatchTool({
				dispatch,
				getAgentSpecs: () => agents?.listSpecs() ?? [],
				getAutonomy: () => "yolo",
			});
			const run = tool.run({ task: "Inspect isolated fixture evidence.", agent: "scout" }, {});
			await recovery.begun;
			strictEqual(recovery.starts, 1);
			// Admission previews the plan; after that the runner touches the contract only to wait.
			strictEqual(touched.at(-1), "awaitStartupRecovery", touched.join(","));
			held = false;
			recovery.release();
			await run;
			ok(spawned() > 0);
		} finally {
			recovery.release();
			await bundle.extension.stop?.();
		}
	});

	it("stops without waiting on a recovery boot never started", async () => {
		const recovery = heldRecovery();
		const { bundle } = fleet(recovery);
		await bundle.extension.start();
		await bundle.extension.stop?.();
		strictEqual(recovery.starts, 0);
	});
});

/** Every key of `value`, with the keys of each plain-object member under its own name. */
function memberKeys(value: object, prefix = ""): string[] {
	return Object.entries(value)
		.flatMap(([key, member]) =>
			member !== null && typeof member === "object" && !Array.isArray(member)
				? [`${prefix}${key}`, ...memberKeys(member, `${prefix}${key}.`)]
				: [`${prefix}${key}`],
		)
		.sort();
}

describe("deferred dispatch engine", () => {
	let scratch: IsolatedPancodeEnv;
	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-deferred-dispatch-");
	});
	afterEach(() => scratch.restore());

	async function domain(recovery: WorktreeBootRecovery, deferEngine: boolean, context?: DomainContext) {
		const parts = fleetParts(recovery);
		const module = createDispatchDomainModule(
			{ collectReproducibility: fastReproducibility, ...parts.options },
			{ deferEngine },
		);
		const bundle = await module.createExtension(dispatchTestContext(context ?? parts.context));
		return { module, bundle, spawned: parts.spawned };
	}

	it("writes out every member the loaded engine publishes", async () => {
		const deferred = await domain(heldRecovery(), true);
		const engine = makeDispatchBundle(fleetParts(heldRecovery()).context);
		deepStrictEqual(memberKeys(deferred.bundle.contract), memberKeys(engine.contract));
		ok(memberKeys(engine.contract).includes("grants.decideAsMain"));
	});

	it("answers only the members a binding session reads before the engine loads", async () => {
		const recovery = heldRecovery();
		recovery.release();
		const { module, bundle } = await domain(recovery, true);
		const contract = bundle.contract;
		try {
			await bundle.extension.start();
			strictEqual(contract.publishesProgress, true);
			strictEqual(contract.drainAllowanceMs?.(), dispatchDrainAllowanceMs());
			await contract.awaitStartupRecovery?.();
			contract.warmRouteHistory?.();
			const economics = contract.budgetEconomics?.();
			throws(
				() => contract.ownsProgressBus?.(undefined),
				(error: unknown) => error instanceof DispatchEngineUnavailableError && error.code === "dispatch_engine_loading",
			);
			// The refused read starts the load; the asynchronous member waits for it.
			await module.loadEngine();
			ok((await economics) !== undefined);
			strictEqual(typeof contract.ownsProgressBus?.(undefined), "boolean");
		} finally {
			await bundle.extension.stop?.();
		}
	});

	for (const deferEngine of [false, true]) {
		it(`recovers once with ${deferEngine ? "a deferred" : "an eager"} engine`, async () => {
			const { ledger, row } = abandonedRow(scratch.dir);
			await ledger.persist();
			const recovery = heldRecovery();
			const { module, bundle, spawned } = await domain(recovery, deferEngine);
			try {
				await bundle.extension.start();
				const recovered = bundle.contract.awaitStartupRecovery?.();
				strictEqual(recovery.starts, 1);
				recovery.release();
				await recovered;
				await module.loadEngine();
				const handle = await bundle.contract.dispatch({ ...REQUEST, cwd: scratch.dir });
				await handle.finalPromise;
				strictEqual(spawned(), 1);
				strictEqual(recovery.starts, 1);
				strictEqual(openRunRegistry({ maxRuns: 10 }).get(row.id)?.status, "dead");
			} finally {
				await bundle.extension.stop?.();
			}
		});
	}

	it("stops before, during and after the load", async () => {
		const before = await domain(heldRecovery(), true);
		await before.bundle.extension.start();
		await before.bundle.extension.stop?.();
		await rejects(before.module.loadEngine(), /stopped before its engine loaded/);

		const recovery = heldRecovery();
		recovery.release();
		const during = await domain(recovery, true);
		await during.bundle.extension.start();
		const loading = during.module.loadEngine();
		await during.bundle.extension.stop?.();
		await loading;

		const after = await domain(heldRecovery(), true);
		await after.bundle.extension.start();
		await after.module.loadEngine();
		await after.bundle.extension.stop?.();
	});

	it("drops queued warmRouteHistory when drain races an in-flight load", async (t) => {
		const recovery = heldRecovery();
		recovery.release();
		const parts = fleetParts(recovery);
		let warmCalls = 0;
		const baseObserver = createRouteObserver({});
		const module = createDispatchDomainModule(
			{
				collectReproducibility: fastReproducibility,
				...parts.options,
				routeObserver: {
					...baseObserver,
					warmHistory: async () => {
						warmCalls += 1;
					},
				},
			},
			{ deferEngine: true },
		);
		const bundle = await module.createExtension(dispatchTestContext(parts.context));
		t.mock.timers.enable({ apis: ["setTimeout"] });
		try {
			await bundle.extension.start();
			bundle.contract.warmRouteHistory?.();
			const loading = module.loadEngine();
			const draining = bundle.contract.drain();
			await Promise.all([loading, draining]);
			t.mock.timers.tick(ROUTE_HISTORY_WARM_DELAY_MS + 1);
			strictEqual(warmCalls, 0);
		} finally {
			t.mock.timers.reset();
			await bundle.extension.stop?.();
		}
	});

	it("fails closed when the engine does not load", async () => {
		const base = fleetParts(heldRecovery()).context;
		let broken = false;
		const context: DomainContext = {
			bus: base.bus,
			getContract(name) {
				if (broken) throw new Error("engine fixture failure");
				return base.getContract(name);
			},
		};
		const { module, bundle } = await domain(heldRecovery(), true, context);
		await bundle.extension.start();
		broken = true;
		try {
			await rejects(module.loadEngine(), /engine fixture failure/);
			throws(
				() => bundle.contract.agentTraits?.("coder"),
				(error: unknown) =>
					error instanceof DispatchEngineUnavailableError &&
					error.code === "dispatch_engine_failed" &&
					error.message.includes("engine fixture failure"),
			);
			await rejects(bundle.contract.dispatch({ ...REQUEST, cwd: scratch.dir }), /engine fixture failure/);
		} finally {
			await bundle.extension.stop?.();
		}
	});
});
