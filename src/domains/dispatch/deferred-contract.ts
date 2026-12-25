// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { DispatchBoot } from "./bundle-boot.js";
import type { DispatchContract } from "./contract.js";
import { dispatchDrainAllowanceMs } from "./drain-allowance.js";

/** The dispatch engine as the deferred contract sees it while module.ts loads it after boot. */
interface DeferredDispatchEngine {
	/** The loaded engine's contract; undefined while it loads, and after its load failed. */
	current(): Required<DispatchContract> | undefined;
	/** Loads and starts the engine once; rejects with the load failure. */
	load(): Promise<Required<DispatchContract>>;
	/** Why the load failed, once it has. */
	failure(): { readonly error: unknown } | undefined;
	/** Runs `then` with the engine once it has loaded, without starting the load. */
	whenLoaded(then: (engine: Required<DispatchContract>) => void): void;
	/** Drains the engine; before any load it only refuses a later one, since nothing can be running. */
	drain(): Promise<void>;
}

/** A synchronous dispatch member read before the engine loaded, or after its load failed. */
export class DispatchEngineUnavailableError extends Error {
	readonly code: "dispatch_engine_loading" | "dispatch_engine_failed";

	constructor(member: string, failure?: { readonly error: unknown }) {
		const reason = failure?.error instanceof Error ? failure.error.message : String(failure?.error);
		super(
			failure === undefined
				? `dispatch engine loading: ${member} answers once it has loaded`
				: `dispatch engine failed to load (${reason}); ${member} is unavailable`,
			failure === undefined ? undefined : { cause: failure.error },
		);
		this.name = "DispatchEngineUnavailableError";
		this.code = failure === undefined ? "dispatch_engine_loading" : "dispatch_engine_failed";
	}
}

/**
 * The dispatch contract an ACP session binds against before the engine loads (module.ts, deferEngine). Every member
 * is written out, so a new contract member fails typecheck until it is answered here. Before the load, a member
 * answers only where a caller reads it while a session binds (session/new, session/load and session/resume, measured
 * for P6-1): drainAllowanceMs (boot/domains.ts drain and persist hooks), warmRouteHistory (boot/pipeline.ts, queued
 * until the load), budgetEconomics (boot/tools.ts reads its presence; a call waits for the load) and
 * awaitStartupRecovery, settleDeadRuns and publishesProgress, which the boot state and the engine answer alike. Every other
 * asynchronous member waits for the load, and every other synchronous one throws DispatchEngineUnavailableError.
 */
export function createDeferredDispatchContract(
	boot: DispatchBoot,
	engine: DeferredDispatchEngine,
): Required<DispatchContract> {
	const now = (member: string): Required<DispatchContract> => {
		const loaded = engine.current();
		if (loaded !== undefined) return loaded;
		const failure = engine.failure();
		if (failure === undefined) void engine.load().catch(() => {});
		throw new DispatchEngineUnavailableError(member, failure);
	};
	let warmQueued = false;
	return {
		publishesProgress: true,
		agentTraits: (agentId) => now("agentTraits").agentTraits(agentId),
		awaitStartupRecovery: boot.recovery.awaitStartupRecovery,
		settleDeadRuns: boot.recovery.settleDeadRuns,
		ownsProgressBus: (bus) => now("ownsProgressBus").ownsProgressBus(bus),
		preview: (req) => now("preview").preview(req),
		beginPreviewWave: (topology, batchSize) => now("beginPreviewWave").beginPreviewWave(topology, batchSize),
		workerRouteHints: () => engine.current()?.workerRouteHints() ?? null,
		budgetEconomics: async () => await (await engine.load()).budgetEconomics(),
		derivedGrants: (req) => now("derivedGrants").derivedGrants(req),
		planAgentSelection: (input) => now("planAgentSelection").planAgentSelection(input),
		collectives: {
			register: (handle) => now("collectives.register").collectives.register(handle),
			unregister: (collectiveId, ledgerId) => now("collectives.unregister").collectives.unregister(collectiveId, ledgerId),
			get: (id) => now("collectives.get").collectives.get(id),
			findByRunId: (runId) => now("collectives.findByRunId").collectives.findByRunId(runId),
			bindRun: (collectiveKey, runId) => now("collectives.bindRun").collectives.bindRun(collectiveKey, runId),
			unbindRun: (runId) => now("collectives.unbindRun").collectives.unbindRun(runId),
		},
		reservations: {
			prepare: (input) => now("reservations.prepare").reservations.prepare(input),
			release: (ownerId) => now("reservations.release").reservations.release(ownerId),
			rollback: (ownerId) => now("reservations.rollback").reservations.rollback(ownerId),
			rollbackUnconsumed: (ownerId) => now("reservations.rollbackUnconsumed").reservations.rollbackUnconsumed(ownerId),
			get: (ownerId) => now("reservations.get").reservations.get(ownerId),
		},
		costCeilingUsd: () => now("costCeilingUsd").costCeilingUsd(),
		maxWorkers: () => now("maxWorkers").maxWorkers(),
		protectedArtifactState: () => now("protectedArtifactState").protectedArtifactState(),
		landKeptTask: async (input) => await (await engine.load()).landKeptTask(input),
		discardKeptTasks: async (input) => await (await engine.load()).discardKeptTasks(input),
		dispatch: async (req, observer, preparation) => await (await engine.load()).dispatch(req, observer, preparation),
		dispatchBatch: async (reqs, preparation) => await (await engine.load()).dispatchBatch(reqs, preparation),
		sealCouncilSynthesis: async (input) => await (await engine.load()).sealCouncilSynthesis(input),
		owner: () => now("owner").owner(),
		listRuns: (status, where) => now("listRuns").listRuns(status, where),
		subscribeChanges: (listener) => now("subscribeChanges").subscribeChanges(listener),
		getRun: (runId) => now("getRun").getRun(runId),
		observedRunWrites: (runId) => now("observedRunWrites").observedRunWrites(runId),
		observedRunWriteAttribution: (runId) => now("observedRunWriteAttribution").observedRunWriteAttribution(runId),
		assignments: {
			get: (id) => now("assignments.get").assignments.get(id),
			getStored: (id) => now("assignments.getStored").assignments.getStored(id),
			flushWrites: async () => await (await engine.load()).assignments.flushWrites?.(),
		},
		abort: (runId, reason) => now("abort").abort(runId, reason),
		canceledBySteer: (runId) => now("canceledBySteer").canceledBySteer(runId),
		drainMember: async (runId) => await (await engine.load()).drainMember(runId),
		waitForMember: async (runId) => await (await engine.load()).waitForMember(runId),
		steer: (runId, text) => now("steer").steer(runId, text),
		resolveWorkerPermission: (runId, requestId, decision) =>
			now("resolveWorkerPermission").resolveWorkerPermission(runId, requestId, decision),
		workerPermissionRefusal: (runId, requestId) =>
			now("workerPermissionRefusal").workerPermissionRefusal(runId, requestId),
		workerPermissionWindow: (requestId) => now("workerPermissionWindow").workerPermissionWindow(requestId),
		workerRunEndsWithTurn: (runId) => now("workerRunEndsWithTurn").workerRunEndsWithTurn(runId),
		warmWorkers: (count, api) => {
			// The call itself reports an engine that does not load.
			void engine.load().then(
				(loaded) => loaded.warmWorkers(count, api),
				() => undefined,
			);
		},
		workerRunShellConfined: (runId) => now("workerRunShellConfined").workerRunShellConfined(runId),
		holdWorkerPermission: (requestId) => now("holdWorkerPermission").holdWorkerPermission(requestId),
		restartWorkerPermission: (requestId) => now("restartWorkerPermission").restartWorkerPermission(requestId),
		grants: {
			list: (filter) => now("grants.list").grants.list(filter),
			get: (requestId) => now("grants.get").grants.get(requestId),
			decideAsMain: async (input) => await (await engine.load()).grants.decideAsMain(input),
			onPending: (listener) => now("grants.onPending").grants.onPending(listener),
		},
		detached: {
			register: async (input) => await (await engine.load()).detached.register(input),
			get: (batchId) => now("detached.get").detached.get(batchId),
			list: (opts) => now("detached.list").detached.list(opts),
			markCollected: async (...args) => (await engine.load()).detached.markCollected(...args),
			markOwnerTold: async (batchId) => await (await engine.load()).detached.markOwnerTold?.(batchId),
		},
		snapshot: () => now("snapshot").snapshot(),
		routeBreakers: () => now("routeBreakers").routeBreakers(),
		warmRouteHistory: () => {
			const loaded = engine.current();
			if (loaded !== undefined) {
				loaded.warmRouteHistory();
				return;
			}
			if (warmQueued) return;
			warmQueued = true;
			engine.whenLoaded((started) => started.warmRouteHistory());
		},
		primeRouteQuota: () => now("primeRouteQuota").primeRouteQuota(),
		drainAllowanceMs: dispatchDrainAllowanceMs,
		mintWorkerControlToken: (runId) => now("mintWorkerControlToken").mintWorkerControlToken(runId),
		drain: () => engine.drain(),
	} satisfies Required<DispatchContract>;
}
