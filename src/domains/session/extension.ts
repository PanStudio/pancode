// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { resolve } from "node:path";
import { readDispatchScopeNotice } from "../../core/dispatch-scope-notice.js";
import type { DomainBundle, DomainContext, DomainExtension } from "../../core/domain-loader.js";
import { flushPackActivities, PLUGIN_RESOURCE_USE, recordPackActivity } from "../../core/pack-activity.js";
import { type RouteEntryValue, registerRouteWriters } from "../../core/route-layers.js";
import { setThreadSettingsSource, type ThreadSettingsLayer } from "../../core/settings-layers.js";
import type { SkillActivation } from "../../core/skill-activation.js";
import { sessionTelemetryContext } from "../../core/telemetry/context.js";
import type { SessionParkReason as ParkReason } from "../../core/telemetry/live-events.js";
import { stateRootRemoved } from "../../core/xdg.js";
import { cwdHash, noteSessionDeleted, type PancodeSessionWriter } from "../../engine/session.js";
import { liveSessionView } from "../../lib/heartbeat/heartbeat.js";
import { appendSessionEntryAtRest, nameOtherSession } from "./at-rest.js";
import type { CheckpointMetaUpdates } from "./checkpoint.js";
import { performCheckpoint, prepareCheckpoint } from "./checkpoint.js";
import type {
	SessionContract,
	SessionCreateInput,
	SessionEntryInput,
	SessionListing,
	SessionLookbackMeta,
	SessionMeta,
	TurnInput,
} from "./contract.js";
import { hostSkillReceiptDigest, type SessionEntry, type SkillActivationEntry } from "./entries.js";
import { listFolderSessions, listSessionListing, listSessionsForCwd, resolveSessionIdForCwd } from "./history.js";
import { userRowOrigin } from "./listing-scan.js";
import {
	downgradeLookbackForEntry,
	downgradeLookbackForUserTurn,
	finalizeSessionLookbackAtClose,
	initialSessionLookbackMeta,
	type LiveSurfaceKind,
	reopenSessionLookbackMeta,
	type SessionLookbackContext,
	sameLookbackMeta,
} from "./lookback.js";
import {
	appendEntry,
	appendTurn,
	buildInitialThinkingEntries,
	persistSessionMeta,
	readCurrentEntries,
	reserveSession,
	resumeSessionState,
	type SessionManagerState,
	startSession,
	startSessionAsync,
} from "./manager.js";
import {
	editMemberGoal,
	effectiveThreadId,
	requireJoinableThread,
	threadForMember,
	threadSettingsLayer,
	threadStoreGeneration,
} from "./thread-store.js";
import { type ForkResult, forkFromState, forkSessionAtRest } from "./tree/fork.js";
import { readTreeBundle, removeSessionDirectory } from "./tree/manager.js";
import {
	activePinnedLeafTurnId,
	branchTurnId,
	buildTreeSnapshot,
	computeLeafId,
	type TreeInputNode,
	type TreeSnapshot,
} from "./tree/navigator.js";
import { buildEntryPreviews } from "./tree/preview.js";
import {
	emptyWorkspaceSnapshot,
	probeWorkspace,
	probeWorkspaceAsync,
	recentWorkspaceProbe,
	WORKSPACE_PROBE_REUSE_MS,
	type WorkspaceSnapshot,
} from "./workspace/index.js";

/** Matches the session JSONL's append fsync debounce, so an activation's two records share one durability window. */
const SKILL_META_PERSIST_DEBOUNCE_MS = 500;

// The workspace hash rides on lifecycle events so the call journal can record them (#434). The meta's own hash
// names the directory the session is filed under; a session written by another build may not rehash to it.
function hashOf(meta: { cwd?: string; cwdHash?: string } | undefined): { cwdHash?: string } {
	if (meta?.cwdHash) return { cwdHash: meta.cwdHash };
	if (meta?.cwd === undefined) return {};
	try {
		return { cwdHash: cwdHash(meta.cwd) };
	} catch {
		// A meta without a usable cwd still parks; only its journal record is skipped.
		return {};
	}
}

/** A `/tree` switch without a follow-up message survives quit + resume while its pin still names a turn (#94). */
function persistedLeafId(meta: SessionMeta, nodes: ReadonlyArray<TreeInputNode>): string | null {
	return (
		activePinnedLeafTurnId(
			meta,
			nodes.map((node) => node.id),
		) ?? computeLeafId(nodes)
	);
}

/** Clears any persisted `/tree` branch pin once an append or reopen has moved past it. */
function clearPinnedLeaf(target: SessionManagerState): void {
	if (
		(target.meta.pinnedLeafTurnId === undefined || target.meta.pinnedLeafTurnId === null) &&
		target.meta.pinnedLeafAfterTurnId === undefined
	)
		return;
	target.meta.pinnedLeafTurnId = null;
	delete target.meta.pinnedLeafAfterTurnId;
	persistSessionMeta(target);
}

/** Resolves the leaf on reopen and clears a branch pin superseded by a newer complete message. */
function resolveReopenedLeafId(target: SessionManagerState, nodes: ReadonlyArray<TreeInputNode>): string | null {
	const pinned = activePinnedLeafTurnId(
		target.meta,
		nodes.map((node) => node.id),
	);
	if (pinned === null) clearPinnedLeaf(target);
	return pinned ?? computeLeafId(nodes);
}

/**
 * Validates `turnId` in the current ledger, persists the `/tree` branch pin with the current ledger tail (#94) and
 * answers the turn it pinned.
 */
function pinBranchTurn(target: SessionManagerState, turnId: string): string {
	const messages = readCurrentEntries(target).flatMap((entry) =>
		entry.kind === "message" ? [{ id: entry.turnId, parentId: entry.parentTurnId, kind: entry.role }] : [],
	);
	if (!messages.some((message) => message.id === turnId))
		throw new Error(`session.switchTurn: turn not found: ${turnId}`);
	const leaf = branchTurnId(messages, turnId);
	target.meta.pinnedLeafTurnId = leaf;
	target.meta.pinnedLeafAfterTurnId = messages.at(-1)?.id ?? null;
	persistSessionMeta(target);
	return leaf;
}

/**
 * Structural nodes the turn tree cannot hold. `tree.json` records message
 * turns; a compaction and a returned-from branch are ledger entries with
 * their own turn ids and parent pointers, and /tree showed neither, so a
 * session that had been compacted looked exactly like one that had not.
 * Their previews carry the facts already on the entry. A compaction sits on
 * the path it compacted: turns appended under its parent after it hang from
 * it, so the step checkpoint written before a step's user turn reads as a
 * row of that path, not as a sibling branch. `reparented` maps such a turn
 * to the compaction it now follows.
 */
function structuralTreeNodes(
	entries: ReadonlyArray<SessionEntry>,
	previews: Map<string, string>,
	reparented: Map<string, string>,
): TreeInputNode[] {
	const nodes: TreeInputNode[] = [];
	// The newest compaction under each parent turn so far, in ledger order.
	const tails = new Map<string, string>();
	for (const entry of entries) {
		if (entry.kind === "message") {
			const tail = entry.parentTurnId === null ? undefined : tails.get(entry.parentTurnId);
			if (tail !== undefined) reparented.set(entry.turnId, tail);
			continue;
		}
		if (entry.kind === "compactionSummary") {
			const parentId = entry.parentTurnId === null ? null : (tails.get(entry.parentTurnId) ?? entry.parentTurnId);
			if (entry.parentTurnId !== null) tails.set(entry.parentTurnId, entry.turnId);
			nodes.push({ id: entry.turnId, parentId, at: entry.timestamp, kind: "compaction" });
			const summarized = entry.messagesSummarized === undefined ? "history" : `${entry.messagesSummarized} entries`;
			const after = entry.tokensAfter === undefined ? "" : ` -> ~${entry.tokensAfter}`;
			previews.set(entry.turnId, `${summarized} summarized, ~${entry.tokensBefore}${after} tokens`);
			continue;
		}
		if (entry.kind === "branchSummary") {
			nodes.push({ id: entry.turnId, parentId: entry.parentTurnId, at: entry.timestamp, kind: "branch" });
			const text = entry.summary.split("\n", 1)[0] ?? "";
			previews.set(
				entry.turnId,
				text.length > 0 ? `returned from ${entry.fromTurnId}: ${text}` : `returned from ${entry.fromTurnId}`,
			);
		}
	}
	return nodes;
}

function snapshotForSession(
	sessionId: string,
	currentMeta: SessionMeta | null,
	currentTurnId: string | null,
): TreeSnapshot {
	const bundle = readTreeBundle(sessionId);
	// Prefer the presented live meta when we are looking at the current
	// session so checkpoint/fork pointers and any working-directory binding
	// are fresh; otherwise fall back to the on-disk read.
	const meta: SessionMeta = currentMeta?.id === sessionId ? currentMeta : bundle.meta;
	// Build a turnId → preview map so /tree rows show distinguishing
	// payload slices. Reading turns is cheap (single jsonl scan) and
	// happens only when the overlay opens.
	let previews = new Map<string, string>();
	let structural: TreeInputNode[] = [];
	const reparented = new Map<string, string>();
	try {
		previews = buildEntryPreviews(bundle.entries);
		structural = structuralTreeNodes(bundle.entries, previews, reparented);
	} catch {
		// Best-effort: if the on-disk transcript cannot be read, fall back
		// to a previewless snapshot. The overlay labels a node without a
		// preview by its kind.
		reparented.clear();
	}
	return buildTreeSnapshot({
		meta,
		nodes: [
			...bundle.nodes.map((node) => {
				const parentId = reparented.get(node.id);
				return parentId === undefined ? node : { ...node, parentId };
			}),
			...structural,
		],
		labels: bundle.labels,
		previews,
		origins: new Map(
			bundle.entries.flatMap((entry) => {
				const origin = entry.kind === "message" ? userRowOrigin(entry.payload) : undefined;
				return origin !== undefined ? [[entry.turnId, origin] as const] : [];
			}),
		),
		// The leaf is the next append point, so it is computed over turn nodes
		// only: a structural node marks a moment in the timeline, never a place
		// the session continues from.
		leafId: currentMeta?.id === sessionId ? currentTurnId : persistedLeafId(bundle.meta, bundle.nodes),
	});
}

/**
 * Session domain wire-up. Owns a single current SessionManagerState and
 * funnels create/append/checkpoint/resume/fork/close through the engine
 * session writer. The CLI drives lifecycle; the extension only enforces the
 * shutdown contract (final checkpoint + close) on domain stop.
 *
 * Lifecycle transitions fan onto the shared bus so telemetry can journal
 * session park and resume without pulling in the session contract directly. Park fires whenever the current
 * session is replaced or closed; resume fires when an existing session is
 * reopened via resume() or switchBranch().
 */
function buildStartSessionInput(input: SessionCreateInput | undefined) {
	const cwd = input?.cwd ?? process.cwd();
	const cachedWorkspace = recentWorkspaceProbe(cwd, WORKSPACE_PROBE_REUSE_MS);
	const initialEntries = buildInitialThinkingEntries(input?.thinkingLevel);
	return {
		cwd,
		needsProbe: cachedWorkspace === null,
		startInput: {
			cwd,
			// Refused before the current session is parked: the header must be published before a pointer names it.
			...(input?.threadId !== undefined ? { threadId: requireJoinableThread(input.threadId) } : {}),
			...(input?.model !== undefined ? { model: input.model } : {}),
			...(input?.connection !== undefined ? { connection: input.connection } : {}),
			workspace: cachedWorkspace ?? emptyWorkspaceSnapshot(cwd),
			...(initialEntries !== undefined ? { initialEntries } : {}),
		},
	};
}

function writeThreadRouteKey(meta: SessionMeta, key: string, value: RouteEntryValue | null): void {
	const threadId = effectiveThreadId(meta);
	const existing = threadForMember(meta);
	const nextRoutes = { ...(existing.config?.routes ?? {}) };
	if (value === null) delete nextRoutes[key];
	else nextRoutes[key] = value;
	const { routes: _oldRoutes, ...restConfig } = existing.config ?? {};
	const nextConfig = Object.keys(nextRoutes).length > 0 ? { ...restConfig, routes: nextRoutes } : restConfig;
	editMemberGoal({ sessionId: meta.id, threadId, revision: existing.revision }, { kind: "config", config: nextConfig });
}

function subscribeSessionScopeNotices(
	context: DomainContext,
	getState: () => { state: SessionManagerState | null; currentTurnId: string | null },
): () => void {
	return context.bus.subscribe("run.scope_notice_raised", (payload) => {
		const notice = readDispatchScopeNotice(payload);
		const { state, currentTurnId } = getState();
		if (notice === null || !state) return;
		try {
			appendEntry(state, {
				kind: "custom",
				customType: "pancode.scope-notice",
				parentTurnId: currentTurnId,
				data: { code: notice.code, level: notice.level, message: notice.message },
			});
		} catch {
			// Advisory only; the live notice already reached the operator.
		}
	});
}

/**
 * Debounces non-critical `meta.json` rewrites (skill activations, async workspace probes, lookback updates) on the
 * same window as the JSONL append fsync. A skill activation's own entry is already in `current.jsonl` and the writer
 * persists this meta object on close; one fsync'd `meta.json` rewrite per activation inside the `after_tool` observer
 * crossed its 25 ms budget on NTFS when a turn loaded several skills, so a turn pays at most one rewrite after the
 * tool returns.
 */
function createMetaPersister(getState: () => SessionManagerState | null) {
	let timer: ReturnType<typeof setTimeout> | null = null;
	return {
		clear(): void {
			if (timer === null) return;
			clearTimeout(timer);
			timer = null;
		},
		schedule(): void {
			if (timer !== null) return;
			const target = getState();
			if (!target) return;
			timer = setTimeout(() => {
				timer = null;
				if (getState() !== target || target.writer.fenced) return;
				try {
					persistSessionMeta(target);
				} catch {
					// The writer persists the same meta object on close and on the next metadata write.
				}
			}, SKILL_META_PERSIST_DEBOUNCE_MS);
			timer.unref?.();
		},
	};
}

/**
 * Caches the current session's thread config and roots per session, goal, folder and goal write in this process so
 * every settings layering, sandboxed command and local dispatch does not re-read goal files on each call. A goal edit
 * made by another process applies at this process's next session switch or goal write.
 */
function createThreadLayerTracker(
	context: DomainContext,
	getState: () => SessionManagerState | null,
	presentedCwd: (meta: SessionMeta) => string,
) {
	let cache: { key: string; layer: ThreadSettingsLayer | null } | null = null;
	let applied: string | null = null;

	function current(): ThreadSettingsLayer | null {
		const active = getState();
		if (!active) return null;
		const cwd = presentedCwd(active.meta);
		const key = [active.meta.id, active.meta.threadId ?? "", cwd, threadStoreGeneration()].join("\u0000");
		if (cache?.key === key) return cache.layer;
		let layer: ThreadSettingsLayer | null;
		try {
			layer = threadSettingsLayer(active.meta, cwd);
		} catch {
			// An unreadable goal record layers nothing; the goal views report the record itself.
			layer = null;
		}
		cache = { key, layer };
		return layer;
	}

	/**
	 * A session switch that changes the thread config reloads settings once, after the switch settles; one that does
	 * not (every session without thread config) reloads nothing, so its effective settings are untouched.
	 */
	function sync(): void {
		const layer = current();
		const key = layer === null ? null : JSON.stringify(layer);
		if (key === applied) return;
		applied = key;
		queueMicrotask(() => context.getContract("config")?.reload?.());
	}

	return {
		current,
		sync,
		invalidate(): void {
			cache = null;
		},
	};
}

function closeOptionsWithLookback(
	lookback: SessionLookbackMeta | undefined,
	metaUpdates?: Record<string, unknown>,
): { metaUpdates: Record<string, unknown> } | undefined {
	if (lookback !== undefined) return { metaUpdates: { ...(metaUpdates ?? {}), lookback } };
	return metaUpdates ? { metaUpdates } : undefined;
}

function createSessionLookbackTracker(context: DomainContext, scheduleMetaPersist: () => void) {
	const mailLaunchedProcess = Boolean(process.env.PANCODE_MAIL_LAUNCH?.trim());
	const agentLaunchedSessions = new Set<string>();
	const checkedUserTurnCreator = new Set<string>();
	let cachedSurface: LiveSurfaceKind | null = null;

	const isLookbackEnabled = (): boolean => {
		const cfg = typeof context.getContract === "function" ? context.getContract("config")?.get() : undefined;
		return cfg?.context.memory.enabled === true && cfg.context.memory.surfaces.history === "on";
	};

	const observe = (id: string): { surface: LiveSurfaceKind | null; agentLaunched: boolean } => {
		const live = liveSessionView(id);
		if (live !== null) {
			cachedSurface = live.record.surface;
			if (live.record.createdBy !== undefined) agentLaunchedSessions.add(id);
		}
		const agentLaunched =
			mailLaunchedProcess || Boolean(process.env.PANCODE_MAIL_LAUNCH?.trim()) || agentLaunchedSessions.has(id);
		return { surface: live?.record.surface ?? cachedSurface, agentLaunched };
	};

	const contextFor = (id: string): SessionLookbackContext => {
		const observed = observe(id);
		return {
			surface: observed.surface,
			agentLaunched: observed.agentLaunched,
			lookbackEnabled: isLookbackEnabled(),
		};
	};

	const contextForNew = (currentId?: string, reservedId?: string): SessionLookbackContext => {
		if (reservedId !== undefined) return contextFor(reservedId);
		if (currentId !== undefined) observe(currentId);
		return {
			surface: cachedSurface,
			agentLaunched: mailLaunchedProcess || Boolean(process.env.PANCODE_MAIL_LAUNCH?.trim()),
			lookbackEnabled: isLookbackEnabled(),
		};
	};

	return {
		observe,
		contextFor,
		contextForNew,
		initialForNew: (currentId?: string, reservedId?: string): SessionLookbackMeta =>
			initialSessionLookbackMeta(contextForNew(currentId, reservedId)),
		syncOnCreate(target: SessionManagerState): void {
			checkedUserTurnCreator.delete(target.meta.id);
			const nextLookback = initialSessionLookbackMeta(contextFor(target.meta.id));
			if (!sameLookbackMeta(target.meta.lookback, nextLookback)) {
				target.meta.lookback = nextLookback;
				scheduleMetaPersist();
			}
		},
		syncOnFork(target: SessionManagerState): void {
			checkedUserTurnCreator.delete(target.meta.id);
			observe(target.meta.id);
		},
		syncOnReopen(target: SessionManagerState): void {
			checkedUserTurnCreator.delete(target.meta.id);
			const reopened = reopenSessionLookbackMeta(target.meta.lookback, contextFor(target.meta.id));
			if (reopened !== undefined && !sameLookbackMeta(target.meta.lookback, reopened)) {
				target.meta.lookback = reopened;
				scheduleMetaPersist();
			}
		},
		syncOnUserTurn(target: SessionManagerState): void {
			if (target.meta.lookback === undefined) return;
			const id = target.meta.id;
			if (!agentLaunchedSessions.has(id) && !checkedUserTurnCreator.has(id)) {
				checkedUserTurnCreator.add(id);
				observe(id);
			}
			const agentLaunched =
				mailLaunchedProcess || Boolean(process.env.PANCODE_MAIL_LAUNCH?.trim()) || agentLaunchedSessions.has(id);
			const downgraded = downgradeLookbackForUserTurn(target.meta.lookback, {
				agentLaunched,
				lookbackEnabled: isLookbackEnabled(),
			});
			if (downgraded !== null) {
				target.meta.lookback = downgraded;
				scheduleMetaPersist();
			}
		},
		syncOnCheckpoint(target: SessionManagerState): void {
			if (target.meta.lookback === undefined) return;
			if (observe(target.meta.id).agentLaunched) {
				const downgraded = downgradeLookbackForUserTurn(target.meta.lookback, {
					agentLaunched: true,
					lookbackEnabled: isLookbackEnabled(),
				});
				if (downgraded !== null) target.meta.lookback = downgraded;
			}
		},
		appendEntry(target: SessionManagerState, input: SessionEntryInput): SessionEntry {
			const entry = appendEntry(target, input);
			const nextLookback = downgradeLookbackForEntry(target.meta.lookback, entry);
			if (nextLookback !== null) {
				target.meta.lookback = nextLookback;
				persistSessionMeta(target);
			}
			return entry;
		},
		finalizeAtClose(target: SessionManagerState): SessionLookbackMeta | undefined {
			if (target.meta.lookback === undefined || target.writer.fenced || stateRootRemoved()) return undefined;
			return finalizeSessionLookbackAtClose({
				meta: target.meta,
				readEntries: () => readCurrentEntries(target),
				context: contextFor(target.meta.id),
			});
		},
	};
}

export function createSessionBundle(context: DomainContext): DomainBundle<SessionContract> {
	let state: SessionManagerState | null = null;
	let reserved: ReturnType<typeof reserveSession> | null = null;
	let currentTurnId: string | null = null;
	/** `run --name` before the run's session exists: `create()` writes it with the session (SPEC L3). */
	let pendingName: string | null = null;
	/**
	 * Continue here (C2-U1): the directory the current session runs in for this process, when its recorded one is
	 * gone. Never persisted; every meta write still carries the recorded cwd, so the next resume asks again.
	 */
	let binding: { cwd: string; workspace: WorkspaceSnapshot } | null = null;
	const metaPersister = createMetaPersister(() => state);
	const lookback = createSessionLookbackTracker(context, metaPersister.schedule);

	/** The current session as this process runs it: the recorded meta, with a bound directory over its own. */
	function presented(meta: SessionMeta): SessionMeta {
		return binding ? { ...meta, cwd: binding.cwd, workspace: binding.workspace } : meta;
	}

	const threadLayers = createThreadLayerTracker(
		context,
		() => state,
		(meta) => presented(meta).cwd,
	);

	function emitPark(sessionId: string, reason: ParkReason, meta?: { cwd?: string; cwdHash?: string }): void {
		context.bus.emit(
			"session.parked",
			{ sessionId, reason, at: Date.now(), ...hashOf(meta) },
			sessionTelemetryContext(sessionId),
		);
	}

	function emitCreated(meta: SessionMeta): void {
		threadLayers.sync();
		const opened = hashOf(meta).cwdHash;
		if (opened !== undefined)
			context.bus.emit("session.created", { sessionId: meta.id, cwdHash: opened, at: Date.now() });
	}

	let createChain: Promise<unknown> = Promise.resolve();
	let activeCreate: Promise<SessionMeta> | null = null;
	const pendingCloses = new Set<Promise<void>>();
	const closingWriters = new Map<string, PancodeSessionWriter>();
	function closeInBackground(prior: SessionManagerState): Promise<void> {
		metaPersister.clear();
		const id = prior.meta.id;
		closingWriters.set(id, prior.writer);
		const done = prior.writer
			.close(closeOptionsWithLookback(lookback.finalizeAtClose(prior)))
			.catch(() => {
				// Best-effort background close; stop() awaits every pending close.
			})
			.finally(() => {
				pendingCloses.delete(done);
				if (closingWriters.get(id) === prior.writer) closingWriters.delete(id);
			});
		pendingCloses.add(done);
		return done;
	}

	function scheduleWorkspaceProbe(target: SessionManagerState, cwd: string): void {
		void probeWorkspaceAsync(cwd, { reuseWithinMs: WORKSPACE_PROBE_REUSE_MS })
			.then((snapshot) => {
				if (state !== target || target.writer.fenced) return;
				target.meta.workspace = snapshot;
				metaPersister.schedule();
			})
			.catch(() => {
				// Keep the seeded empty snapshot; an unprobeable workspace is not an error state.
			});
	}

	function parkCurrent(reason: ParkReason): SessionManagerState | null {
		reserved?.stop();
		reserved = null;
		const prior = state;
		if (!prior) return null;
		emitPark(prior.meta.id, reason, prior.meta);
		state = null;
		binding = null;
		currentTurnId = null;
		return prior;
	}

	function assertNotCreating(caller: string): void {
		if (activeCreate !== null) throw new Error(`session.${caller}: a new session is already being created`);
	}

	async function closeCurrent(reason: ParkReason = "close", metaUpdates?: Record<string, unknown>): Promise<void> {
		metaPersister.clear();
		await createChain;
		const s = parkCurrent(reason);
		if (s) await s.writer.close(closeOptionsWithLookback(lookback.finalizeAtClose(s), metaUpdates));
		if (pendingCloses.size > 0) await Promise.all(pendingCloses);
	}

	function applyPendingName(): void {
		if (pendingName === null) return;
		const name = pendingName;
		pendingName = null;
		contract.setName(name);
	}

	function finishCreate(next: SessionManagerState, cwd: string, needsProbe: boolean): SessionMeta {
		state = next;
		binding = null;
		currentTurnId = null;
		lookback.syncOnCreate(next);
		flushPackActivities();
		applyPendingName();
		emitCreated(next.meta);
		if (needsProbe) scheduleWorkspaceProbe(next, cwd);
		return next.meta;
	}

	function finishFork({ next, nodes }: ForkResult): SessionMeta {
		lookback.syncOnFork(next);
		state = next;
		binding = null;
		currentTurnId = computeLeafId(nodes);
		// Open the child's telemetry scope after its seeded session.forked record (#434, A9).
		emitCreated(next.meta);
		return next.meta;
	}

	function openExisting(sessionId: string, via: "resume" | "switch_branch"): SessionMeta {
		assertNotCreating(via === "resume" ? "resume" : "switchBranch");
		if (state?.meta.id === sessionId) return presented(state.meta);
		// Open the target before touching the current session or fencing an in-flight
		// background close: resumeSessionState can throw (unsupported format version,
		// unreadable entries, missing files), and a failed open must leave any prior
		// session and any in-flight close sealing `sessionId` intact.
		const { state: next, nodes } = resumeSessionState(sessionId);
		closingWriters.get(sessionId)?.fence();
		const leafTurnId = resolveReopenedLeafId(next, nodes);
		const prior = parkCurrent(via === "resume" ? "resume_other" : "switch_branch");
		if (prior) closeInBackground(prior);
		context.bus.emit("session.resume_started", { sessionId, at: Date.now() });
		state = next;
		binding = null;
		currentTurnId = leafTurnId;
		lookback.syncOnReopen(next);
		if (via === "resume") applyPendingName();
		threadLayers.sync();
		// Reopened before its workspace probe landed: the probe's result went to the state this one replaced (/handoff).
		if (next.meta.workspace?.pending) scheduleWorkspaceProbe(next, next.meta.cwd);
		context.bus.emit("session.reattached", {
			sessionId: next.meta.id,
			via,
			at: Date.now(),
			...hashOf(next.meta),
		});
		return next.meta;
	}

	function recordSkillActivation(
		activation: SkillActivation,
		hostReceipt?: SkillActivationEntry["hostReceipt"],
	): SkillActivation {
		if (!state) throw new Error("session.recordSkillActivation: no current session");
		appendEntry(state, {
			kind: "skillActivation",
			parentTurnId: activation.turnId ?? null,
			activation,
			...(hostReceipt ? { hostReceipt } : {}),
		});
		const existing = state.meta.skillActivations ?? [];
		state.meta.skillActivations = [...existing, activation];
		metaPersister.schedule();
		if (activation.owner)
			recordPackActivity({
				type: PLUGIN_RESOURCE_USE,
				kind: "skill",
				owner: activation.owner,
				...(activation.turnId ? { turnId: activation.turnId } : {}),
				...(activation.runId ? { runId: activation.runId } : {}),
				details: { name: activation.name, hash: activation.hash },
				outcome: "loaded",
			});
		return activation;
	}

	const contract: SessionContract = {
		current: () => (state ? presented(state.meta) : null),
		reserveId() {
			assertNotCreating("reserveId");
			if (state) return state.meta.id;
			reserved ??= reserveSession(process.cwd());
			return reserved.id;
		},
		readEntries: () => (state ? readCurrentEntries(state) : []),
		pendingCreate: () => activeCreate,
		create(input) {
			assertNotCreating("create");
			const { cwd, needsProbe, startInput } = buildStartSessionInput(input);
			if (reserved) {
				const initialLookback = lookback.initialForNew(undefined, reserved.id);
				const next = reserved.start({ ...startInput, lookback: initialLookback });
				reserved = null;
				return finishCreate(next, cwd, needsProbe);
			}
			const initialLookback = lookback.initialForNew(state?.meta.id);
			const prior = parkCurrent("create_new");
			if (prior) closeInBackground(prior);
			return finishCreate(startSession({ ...startInput, lookback: initialLookback }), cwd, needsProbe);
		},
		createAsync(input) {
			// Serialize concurrent /new calls on one chain so two creates never overlap or leak a live session.
			const run = createChain.then(async () => {
				const { cwd, needsProbe, startInput } = buildStartSessionInput(input);
				const initialLookback = lookback.initialForNew(state?.meta.id);
				// Close and seal the prior session via closeInBackground before creating the successor so a crash
				// mid-/new leaves the old session sealed, a prior flush failure never drops the successor, and stop()
				// always tracks and awaits the close.
				const prior = parkCurrent("create_new");
				if (prior) await closeInBackground(prior);
				return finishCreate(await startSessionAsync({ ...startInput, lookback: initialLookback }), cwd, needsProbe);
			});
			createChain = run.catch(() => undefined);
			const tracked = run.finally(() => {
				if (activeCreate === tracked) activeCreate = null;
			});
			activeCreate = tracked;
			return tracked;
		},
		append(turn: TurnInput, opts?: { onAppend?: () => void }) {
			if (!state) throw new Error("session.append: no current session");
			// Invariant: a turn can only extend this session's own current leaf.
			// The interactive layer tracks its own copy of "the last turn id"
			// (turn-persistence.ts) and normally keeps it in lockstep with
			// currentTurnId via chat.resetForSession after every switch; when a
			// failed resume/fork/switchBranch left that copy pointing at a turn
			// from a session that was never actually opened here, this is the
			// one place that catches it before a foreign parent id reaches disk.
			if (turn.parentId !== currentTurnId) {
				throw new Error(
					`session.append: turn parentId ${turn.parentId ?? "null"} is not this session's current leaf (expected ${currentTurnId ?? "null"}); refusing to parent a turn onto another session's turn`,
				);
			}
			const record = appendTurn(state, turn, opts?.onAppend);
			currentTurnId = record.id;
			if (turn.kind === "user") lookback.syncOnUserTurn(state);
			// A fresh append moves the leaf past whatever /tree pinned earlier
			// (or this append could not have been made: see the invariant above),
			// so the persisted pin is stale and must not outlive it. Once cleared,
			// timestamp inference is trustworthy again.
			clearPinnedLeaf(state);
			return record;
		},
		appendEntry(entry: SessionEntryInput) {
			if (!state) throw new Error("session.appendEntry: no current session");
			return lookback.appendEntry(state, entry);
		},
		appendEntryToOther(sessionId: string, entry: SessionEntryInput): boolean {
			if (state && state.meta.id === sessionId) {
				lookback.appendEntry(state, entry);
				return true;
			}
			if (closingWriters.has(sessionId)) return false;
			return appendSessionEntryAtRest(sessionId, entry);
		},
		recordSkillActivation: (activation) => recordSkillActivation(activation),
		recordHostSkillActivation(activation, turnId, body) {
			const request =
				state && currentTurnId === turnId ? readCurrentEntries(state).find((entry) => entry.turnId === turnId) : undefined;
			const host: SkillActivation = { ...activation, triggeredBy: "host", turnId };
			// The registry's model/operator policy attribution describes an ordinary tool call, not this host load.
			delete host.requestSource;
			const digest = hostSkillReceiptDigest(request, host, body);
			// The user turn is already committed; a receipt that cannot be matched is not filed rather than failing the turn.
			if (host.runId !== undefined || digest === null) return null;
			return recordSkillActivation(host, { body, digest });
		},
		async checkpoint(reason) {
			if (!state) throw new Error("session.checkpoint: no current session");
			lookback.syncOnCheckpoint(state);
			await performCheckpoint(state, reason);
		},
		flushAppends() {
			if (!state) throw new Error("session.flushAppends: no current session");
			state.writer.flushAppends();
		},
		resume: (sessionId) => openExisting(sessionId, "resume"),
		fork(parentTurnId, input) {
			assertNotCreating("fork");
			if (!state) throw new Error("session.fork: no current session to fork from");
			const prior = state;
			// Keep the parent current if ancestry validation fails. Once the child is known good, beforeClose lets
			// park listeners append their pending rows to the parent's ledger while its writer is still open.
			// A child of a session continued elsewhere records the directory it ran in.
			const cwd = input?.cwd ?? binding?.cwd;
			const child = forkFromState({
				from: prior,
				parentTurnId,
				...(cwd !== undefined ? { cwd } : {}),
				beforeClose: () => emitPark(prior.meta.id, "fork", prior.meta),
				closeParent: closeInBackground,
				lookbackContext: lookback.contextFor(prior.meta.id),
			});
			return finishFork(child);
		},
		forkFrom(sessionId, input) {
			assertNotCreating("forkFrom");
			// The parent is read from its file and never written; it may be open elsewhere (SPEC L3, 6.7).
			// A pending `run --name` is part of the fork's creation, so a named fork never exists unnamed.
			const name = input?.name ?? pendingName ?? undefined;
			const child = forkSessionAtRest(sessionId, {
				...(input?.atTurnId !== undefined ? { atTurnId: input.atTurnId } : {}),
				...(name !== undefined ? { name } : {}),
				lookbackContext: lookback.contextForNew(state?.meta.id, reserved?.id),
			});
			pendingName = null;
			const prior = parkCurrent("fork");
			if (prior) closeInBackground(prior);
			return finishFork(child);
		},
		nameSession(name) {
			if (state) contract.setName(name);
			else pendingName = name;
		},
		tree(sessionId) {
			const id = sessionId ?? state?.meta.id;
			if (!id) throw new Error("session.tree: no sessionId provided and no current session");
			// Appends are written synchronously to current.jsonl, so snapshotForSession
			// derives the current turn tree directly without an extra fsync (TURN-2).
			return snapshotForSession(id, state ? presented(state.meta) : null, currentTurnId);
		},
		leafId(sessionId) {
			const id = sessionId ?? state?.meta.id;
			if (!id) throw new Error("session.leafId: no sessionId provided and no current session");
			if (state?.meta.id === id) return currentTurnId;
			return snapshotForSession(id, state ? presented(state.meta) : null, currentTurnId).leafId;
		},
		switchBranch: (sessionId) => openExisting(sessionId, "switch_branch"),
		switchTurn(turnId) {
			if (!state) throw new Error("session.switchTurn: no current session");
			// Persist the pin immediately with the ledger tail so a switch without a
			// follow-up survives quit + resume (#94), while a newer complete append
			// supersedes it if a crash lands before metadata clears the pin.
			const leaf = pinBranchTurn(state, turnId);
			currentTurnId = leaf;
			context.bus.emit("session.turn_switched", { sessionId: state.meta.id, turnId: leaf, at: Date.now() });
			return presented(state.meta);
		},
		editLabel(turnId, label) {
			if (!state) throw new Error("session.editLabel: no current session");
			// Label entries are side-car metadata; they do not project into
			// tree.json (engine `appendEntry` path leaves non-message entries
			// off the tree), so parentTurnId is left null.
			appendEntry(state, {
				kind: "label",
				parentTurnId: null,
				targetTurnId: turnId,
				label,
			} as SessionEntryInput);
		},
		setName(name, sessionId) {
			const targetId = sessionId ?? state?.meta.id;
			if (!targetId) throw new Error("session.setName: no sessionId provided and no current session");
			// A name is session-wide metadata rather than a turn label. Keep it
			// unanchored and let history's last-wins SessionInfoEntry fold resolve it.
			if (state && state.meta.id === targetId) {
				appendEntry(state, {
					kind: "sessionInfo",
					parentTurnId: null,
					name,
				} as SessionEntryInput);
				// Live presentation and reopen must agree with the name ledger (#443).
				if (name.trim()) state.meta.name = name.trim();
				else delete state.meta.name;
				persistSessionMeta(state);
				return;
			}
			nameOtherSession(targetId, name);
		},
		deleteSession(id) {
			if (state?.meta.id === id) {
				throw new Error("session.deleteSession: refusing to delete the currently open session; close() first");
			}
			const closing = closingWriters.get(id);
			removeSessionDirectory(id, closing);
			noteSessionDeleted(id);
		},
		bindWorkingDirectory(cwd) {
			if (!state) throw new Error("session.bindWorkingDirectory: no current session");
			const resolved = resolve(cwd);
			binding = { cwd: resolved, workspace: probeWorkspace(resolved, { reuseWithinMs: WORKSPACE_PROBE_REUSE_MS }) };
			return presented(state.meta);
		},
		history(): ReadonlyArray<SessionMeta> {
			return listSessionsForCwd(contract.current()?.cwd ?? process.cwd());
		},
		listing(throughLinks = false): SessionListing {
			return (throughLinks ? listFolderSessions : listSessionListing)(contract.current()?.cwd ?? process.cwd());
		},
		resolveId(idOrPrefix) {
			return resolveSessionIdForCwd(contract.current()?.cwd ?? process.cwd(), idOrPrefix);
		},
		async close() {
			await closeCurrent();
		},
	};

	let unsubscribeScopeNotices: (() => void) | null = null;
	let unregisterThreadRouteWriter: (() => void) | null = null;

	const extension: DomainExtension = {
		async start() {
			setThreadSettingsSource(threadLayers.current);
			unregisterThreadRouteWriter = registerRouteWriters({
				thread: (key, value) => {
					if (!state) throw new Error("thread route scope requires an active session");
					writeThreadRouteKey(state.meta, key, value);
					threadLayers.invalidate();
					context.getContract("config")?.reload?.();
				},
			});
			unsubscribeScopeNotices = subscribeSessionScopeNotices(context, () => ({ state, currentTurnId }));
		},
		async stop() {
			setThreadSettingsSource(null);
			unregisterThreadRouteWriter?.();
			unregisterThreadRouteWriter = null;
			unsubscribeScopeNotices?.();
			unsubscribeScopeNotices = null;
			await createChain;
			let checkpointUpdates: CheckpointMetaUpdates | undefined;
			if (state) {
				lookback.observe(state.meta.id);
				try {
					checkpointUpdates = await prepareCheckpoint(state, "shutdown");
				} catch (err) {
					process.stderr.write(
						`[pancode:session] shutdown checkpoint failed: ${err instanceof Error ? err.message : String(err)}\n`,
					);
				}
			}
			await closeCurrent("shutdown", checkpointUpdates);
		},
	};

	return { extension, contract };
}
