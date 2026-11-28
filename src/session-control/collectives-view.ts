// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The one agentives collectives view contract for TUI, headless, CLI and ACP (spec §8, V1, D16).
 *
 * Reads ONLY through the domain barrel (`src/domains/agentives/index.ts`) and never imports or exposes the
 * `AgentLedger` writer. Every surface receives audience- and flow-filtered view DTOs (`CollectivesSnapshot` and paged
 * `CollectivesDeltas` with explicit `resync`), never raw `LedgerEntry` records, chain links (`prev`), restriction set
 * details (`FlowRestrictionSet`), directive text, or grant arguments.
 *
 * Fork rights (D16): a forked session inherits its ancestors' ledger history frozen at the fork turn cutoff. Inherited
 * collectives grant read and (while uncollected) collect rights, never control rights.
 *
 * Run liveness stays on the shared browser-safe `reduceRunLifecycle` reducer (`src/core/views/run-lifecycle.ts`),
 * joined to attempts by `run` id.
 */
import { assertSafeId } from "../core/safe-id.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import { telemetrySessionDirectory } from "../core/telemetry/paths.js";
import type { RunLifecycle } from "../core/views/run-lifecycle.js";
import type {
	CollectiveStatus,
	CollectiveView,
	LedgerCursor,
	LedgerReader,
	LedgerScan,
	LedgerSource,
	LedgerViewEntry,
} from "../domains/agentives/index.js";
import {
	agentivesRoot,
	DELTA_PAGE_MAX_BYTES,
	deltas as kernelDeltas,
	snapshot as kernelSnapshot,
	readAgentLedgerFiles,
} from "../domains/agentives/index.js";
import { readCallJournalSync } from "../domains/telemetry/call-journal.js";

export type {
	AgentivesState,
	AttemptView,
	ClaimView,
	CollectiveStatus,
	CollectiveView,
	DirectiveView,
	FindingView,
	GrantView,
	GraphProposalView,
	LedgerCursor,
	LedgerReader,
	LedgerSource,
	LedgerViewEntry,
	MemberView,
	MessageView,
	ReviewView,
	StopView,
	TaskState,
	TaskView,
	VerdictView,
} from "../domains/agentives/index.js";
export { DELTA_PAGE_MAX_BYTES } from "../domains/agentives/index.js";

/** Default coalescing interval for live view notifications: 10 Hz, matching `telemetry-live.ts`. */
export const COLLECTIVES_VIEW_COALESCE_MS = 100;

/** Fallback safety poll interval when waiting without a live event bus (e.g., cross-process file follow). */
const DEFAULT_WAIT_FALLBACK_POLL_MS = 250;

const MAX_FORK_DEPTH = 128;

/** Separate read, collect, and control rights on one collective view (spec §8, D16). */
export interface CollectiveRights {
	readonly read: boolean;
	readonly collect: boolean;
	readonly control: boolean;
}

/** Cutoff freezing an inherited ancestor ledger at a fork turn (D16). */
export interface ForkCutoff {
	/** Inclusive ISO-8601 timestamp of the fork boundary turn (`parentTurnAt`). */
	readonly cutoffAt?: string;
	/** Optional inclusive ledger sequence ceiling. */
	readonly cutoffSeq?: number;
}

/** One ancestor ledger inherited by a forked session, frozen at its fork cutoff. */
export interface InheritedLedgerSpec extends ForkCutoff {
	readonly ledger: string;
	readonly parentTurnId?: string;
}

/** Scope bound to one primary ledger (session or sessionless fleet root), reader, and any frozen fork ancestors. */
export interface CollectivesViewScope {
	readonly ledger: string;
	readonly reader: LedgerReader;
	/** Ancestor ledgers frozen at the fork turn (D16), ordered oldest-first when resolved from session lineage. */
	readonly inherited?: ReadonlyArray<InheritedLedgerSpec>;
}

/** Serializable cursor returned by `snapshot` and advanced by paged `deltas`. */
export interface CollectivesCursor extends LedgerCursor {
	readonly ledger: string;
	/** Frozen ancestor watermarks at snapshot time; if an ancestor's epoch or prefix changes, `deltas` resyncs. */
	readonly inherited?: Readonly<Record<string, LedgerCursor>>;
}

/** One collective in a session view, annotated with its ledger, D16 rights, fork provenance, and joined run liveness. */
export interface ScopedCollectiveView extends CollectiveView {
	readonly ledger: string;
	readonly rights: CollectiveRights;
	readonly inheritedFrom?: InheritedLedgerSpec;
	/** Joined from `reduceRunLifecycle` by `attempt.run` when a lifecycle lookup is attached; never folded here. */
	readonly runLifecycles?: Readonly<Record<string, RunLifecycle>>;
}

export interface CollectivesSnapshot {
	readonly ledger: string;
	readonly cursor: CollectivesCursor;
	readonly collectives: ScopedCollectiveView[];
	/** First interior chain damage per ledger id, if any ledger failed integrity checks (fail-closed). */
	readonly damage?: Readonly<Record<string, string>>;
}

export type CollectivesDeltas =
	| {
			readonly resync: false;
			readonly ledger: string;
			readonly cursor: CollectivesCursor;
			readonly entries: LedgerViewEntry[];
			readonly more: boolean;
	  }
	| {
			readonly resync: true;
			readonly ledger: string;
			readonly reason: string;
	  };

export interface CollectivesSignal {
	readonly ledger: string;
	readonly seq: number;
}

export interface CollectivesSubscribeOptions {
	/** Coalesce `ledger.appended` bursts to at most once per interval. Default 100 ms (10 Hz); 0 delivers immediately. */
	readonly coalesceMs?: number;
}

export interface CollectivesViewService {
	snapshot(scope: CollectivesViewScope): CollectivesSnapshot;
	deltas(scope: CollectivesViewScope, from: CollectivesCursor, maxBytes?: number): CollectivesDeltas;
	subscribe(
		scope: CollectivesViewScope,
		listener: (signal: CollectivesSignal) => void,
		options?: CollectivesSubscribeOptions,
	): () => void;
}

export interface CollectivesViewServiceOptions {
	/** Root directory holding `<ledgerId>/<n>.seg` files; defaults to `<state>/agentives`. */
	readonly root?: string;
	/**
	 * Optional in-process live ledger reader (e.g., the host's open ledger registry). When present and returning a
	 * source for `ledgerId`, reads skip disk I/O; otherwise the service falls back to `readAgentLedgerFiles`.
	 */
	readonly liveSource?: (ledgerId: string) => LedgerSource | undefined;
	/** Live event hub delivering `ledger.appended { ledger, seq }`. Absent for pure disk/CLI readers. */
	readonly hub?: Pick<TelemetryHub, "subscribe">;
	/** Optional lookup joining `reduceRunLifecycle` state onto each collective's attempt runs by run id (spec §8). */
	readonly runLifecycle?: (runId: string) => RunLifecycle | undefined;
}

const SETTLED_COLLECTIVE_STATUSES: ReadonlySet<CollectiveStatus> = new Set(["closed", "collected", "told"]);
const TERMINAL_TASK_STATES = new Set(["done", "failed", "cancelled", "skipped"]);

/** True when a collective has closed or all admitted tasks are terminal and no member still has a live attempt. */
export function isCollectiveSettled(collective: CollectiveView): boolean {
	if (SETTLED_COLLECTIVE_STATUSES.has(collective.status)) return true;
	const hasLiveMember = collective.members.some((member) => member.live);
	const hasOpenAttempt = collective.attempts.some((attempt) => attempt.end === undefined);
	if (hasLiveMember || hasOpenAttempt) return false;
	return collective.tasks.length > 0 && collective.tasks.every((task) => TERMINAL_TASK_STATES.has(task.state));
}

/** Derive separate read, collect, and control rights for a collective under D16. */
export function collectiveRights(
	collective: Pick<CollectiveView, "collectedBy">,
	reader: LedgerReader,
	inherited: boolean,
): CollectiveRights {
	if (reader.role !== "coord") return { read: true, collect: false, control: false };
	if (inherited) {
		return { read: true, collect: collective.collectedBy === undefined, control: false };
	}
	return { read: true, collect: true, control: true };
}

/**
 * Freeze a `LedgerSource` at a fork cutoff (D16) by taking its contiguous 1-based prefix at or before the cutoff.
 * Keeping a contiguous prefix preserves dense sequence indexing for kernel `snapshot` and `deltas` while ensuring
 * no entry appended after the fork turn ever enters a forked session's view.
 */
export function sliceSourceAtCutoff(source: LedgerSource, cutoff: ForkCutoff): LedgerSource {
	const cutoffSeq = cutoff.cutoffSeq ?? Number.POSITIVE_INFINITY;
	const hasCutoffAt = cutoff.cutoffAt !== undefined;
	const cutoffMs = hasCutoffAt ? Date.parse(cutoff.cutoffAt) : Number.POSITIVE_INFINITY;
	if (hasCutoffAt && !Number.isFinite(cutoffMs)) {
		return { ledger: source.ledger, epoch: source.epoch, entries: [], flows: source.flows };
	}
	let end = 0;
	for (const entry of source.entries) {
		if (entry.seq > cutoffSeq) break;
		if (hasCutoffAt) {
			const entryMs = Date.parse(entry.at);
			if (!Number.isFinite(entryMs) || entryMs > cutoffMs) break;
		}
		end += 1;
	}
	if (end === source.entries.length) return source;
	return {
		ledger: source.ledger,
		epoch: source.epoch,
		entries: source.entries.slice(0, end),
		flows: source.flows,
	};
}

/**
 * Resolve a session's fork ancestor chain and cumulative fork cutoffs from its `session.forked` telemetry records
 * (matching the boundary walk in `src/domains/session/fork-journal.ts`). Returns oldest-first so ancestor collectives
 * appear before newer descendant collectives.
 */
export function readSessionForkAncestors(stateDir: string, sessionId: string): InheritedLedgerSpec[] {
	const chain: InheritedLedgerSpec[] = [];
	const seen = new Set<string>([sessionId]);
	let currentId = sessionId;
	let cutoffMs = Number.POSITIVE_INFINITY;

	while (seen.size < MAX_FORK_DEPTH) {
		let records: ReturnType<typeof readCallJournalSync>["records"];
		try {
			assertSafeId(currentId, "session");
			records = readCallJournalSync(telemetrySessionDirectory(stateDir, currentId), ["session.forked"]).records;
		} catch {
			break;
		}
		const forked = records.filter(
			(row): row is typeof row & { record: { k: "session.forked" } } => row.record.k === "session.forked",
		);
		if (forked.length !== 1 || forked[0] === undefined) break;
		const data = forked[0].record.data;
		if (seen.has(data.parentSessionId)) break;
		const at = Date.parse(data.parentTurnAt);
		if (!Number.isFinite(at)) break;
		seen.add(data.parentSessionId);
		cutoffMs = Math.min(cutoffMs, at);
		chain.push({
			ledger: data.parentSessionId,
			cutoffAt: new Date(cutoffMs).toISOString(),
			parentTurnId: data.parentTurnId,
		});
		currentId = data.parentSessionId;
	}

	chain.reverse();
	return chain;
}

/** Build a `CollectivesViewScope` for a session, automatically attaching any frozen fork ancestors (D16). */
export function resolveSessionCollectivesScope(
	stateDir: string,
	sessionId: string,
	reader: LedgerReader = { role: "coord" },
): CollectivesViewScope {
	const inherited = readSessionForkAncestors(stateDir, sessionId);
	return {
		ledger: sessionId,
		reader,
		...(inherited.length > 0 ? { inherited } : {}),
	};
}

function emptySource(ledger: string): LedgerSource {
	return { ledger, epoch: 0, entries: [], flows: new Map() };
}

function attachRunLifecycles(
	collective: CollectiveView,
	lookup: ((runId: string) => RunLifecycle | undefined) | undefined,
): Readonly<Record<string, RunLifecycle>> | undefined {
	if (lookup === undefined) return undefined;
	const map: Record<string, RunLifecycle> = {};
	let count = 0;
	for (const attempt of collective.attempts) {
		const runId = attempt.run ?? attempt.end?.run;
		if (runId === undefined || map[runId] !== undefined) continue;
		const lifecycle = lookup(runId);
		if (lifecycle !== undefined) {
			map[runId] = lifecycle;
			count += 1;
		}
	}
	return count > 0 ? map : undefined;
}

/** Join live `reduceRunLifecycle` state onto a `ScopedCollectiveView` by attempt run id without mutating it. */
export function joinCollectiveRunLifecycles(
	collective: ScopedCollectiveView,
	lookup: (runId: string) => RunLifecycle | undefined,
): ScopedCollectiveView {
	const runLifecycles = attachRunLifecycles(collective, lookup);
	if (runLifecycles === undefined) return collective;
	return { ...collective, runLifecycles };
}

/** Create the session-control collectives view service backed by live sources (when present) and disk files. */
export function createCollectivesViewService(options: CollectivesViewServiceOptions = {}): CollectivesViewService {
	const root = options.root ?? agentivesRoot();

	const loadSource = (ledgerId: string): { source: LedgerSource; damage: string | null } => {
		const live = options.liveSource?.(ledgerId);
		if (live !== undefined) return { source: live, damage: null };
		let scan: LedgerScan;
		try {
			scan = readAgentLedgerFiles(ledgerId, root);
		} catch {
			return { source: emptySource(ledgerId), damage: null };
		}
		return { source: scan, damage: scan.damage };
	};

	const toScoped = (
		ledgerId: string,
		collective: CollectiveView,
		reader: LedgerReader,
		inheritedFrom?: InheritedLedgerSpec,
	): ScopedCollectiveView => {
		const runLifecycles = attachRunLifecycles(collective, options.runLifecycle);
		return {
			...collective,
			ledger: ledgerId,
			rights: collectiveRights(collective, reader, inheritedFrom !== undefined),
			...(inheritedFrom !== undefined ? { inheritedFrom } : {}),
			...(runLifecycles !== undefined ? { runLifecycles } : {}),
		};
	};

	return {
		snapshot(scope: CollectivesViewScope): CollectivesSnapshot {
			const collectives: ScopedCollectiveView[] = [];
			const damage: Record<string, string> = {};
			const inheritedCursors: Record<string, LedgerCursor> = {};

			for (const ancestor of scope.inherited ?? []) {
				const loaded = loadSource(ancestor.ledger);
				if (loaded.damage !== null) damage[ancestor.ledger] = loaded.damage;
				const frozen = sliceSourceAtCutoff(loaded.source, ancestor);
				const snap = kernelSnapshot(frozen, scope.reader);
				inheritedCursors[ancestor.ledger] = snap.cursor;
				for (const collective of snap.state.collectives) {
					collectives.push(toScoped(ancestor.ledger, collective, scope.reader, ancestor));
				}
			}

			const primaryLoaded = loadSource(scope.ledger);
			if (primaryLoaded.damage !== null) damage[scope.ledger] = primaryLoaded.damage;
			const primarySnap = kernelSnapshot(primaryLoaded.source, scope.reader);
			for (const collective of primarySnap.state.collectives) {
				collectives.push(toScoped(scope.ledger, collective, scope.reader));
			}

			const hasInherited = Object.keys(inheritedCursors).length > 0;
			const cursor: CollectivesCursor = {
				ledger: scope.ledger,
				epoch: primarySnap.cursor.epoch,
				seq: primarySnap.cursor.seq,
				...(hasInherited ? { inherited: inheritedCursors } : {}),
			};
			const hasDamage = Object.keys(damage).length > 0;
			return {
				ledger: scope.ledger,
				cursor,
				collectives,
				...(hasDamage ? { damage } : {}),
			};
		},

		deltas(
			scope: CollectivesViewScope,
			from: CollectivesCursor,
			maxBytes: number = DELTA_PAGE_MAX_BYTES,
		): CollectivesDeltas {
			if (from.ledger !== scope.ledger) {
				return { resync: true, ledger: scope.ledger, reason: "the view scope ledger changed" };
			}
			const ancestors = scope.inherited ?? [];
			const prevInherited = from.inherited ?? {};
			if (ancestors.length !== Object.keys(prevInherited).length) {
				return { resync: true, ledger: scope.ledger, reason: "inherited fork lineage changed" };
			}
			for (const ancestor of ancestors) {
				const expected = prevInherited[ancestor.ledger];
				if (expected === undefined) {
					return { resync: true, ledger: scope.ledger, reason: `inherited ledger ${ancestor.ledger} changed` };
				}
				const frozen = sliceSourceAtCutoff(loadSource(ancestor.ledger).source, ancestor);
				const head = frozen.entries.at(-1)?.seq ?? 0;
				if (frozen.epoch !== expected.epoch || head !== expected.seq) {
					return { resync: true, ledger: scope.ledger, reason: `inherited ledger ${ancestor.ledger} shifted` };
				}
			}

			const primary = loadSource(scope.ledger).source;
			const page = kernelDeltas(primary, scope.reader, { epoch: from.epoch, seq: from.seq }, maxBytes);
			if (page.resync) return page;
			return {
				resync: false,
				ledger: scope.ledger,
				cursor: {
					ledger: scope.ledger,
					epoch: page.cursor.epoch,
					seq: page.cursor.seq,
					...(from.inherited !== undefined ? { inherited: from.inherited } : {}),
				},
				entries: page.entries,
				more: page.more,
			};
		},

		subscribe(
			scope: CollectivesViewScope,
			listener: (signal: CollectivesSignal) => void,
			subscribeOptions: CollectivesSubscribeOptions = {},
		): () => void {
			if (options.hub === undefined) return () => undefined;
			const coalesceMs = subscribeOptions.coalesceMs ?? COLLECTIVES_VIEW_COALESCE_MS;
			let pending: CollectivesSignal | null = null;
			let timer: NodeJS.Timeout | undefined;
			let lastEmit = Number.NEGATIVE_INFINITY;
			let disposed = false;

			const flush = (): void => {
				timer = undefined;
				if (disposed || pending === null) return;
				const signal = pending;
				pending = null;
				lastEmit = performance.now();
				listener(signal);
			};

			const off = options.hub.subscribe("ledger.appended", (payload) => {
				if (disposed || payload.ledger !== scope.ledger) return;
				pending = pending === null || payload.seq >= pending.seq ? { ledger: payload.ledger, seq: payload.seq } : pending;
				if (coalesceMs <= 0) {
					flush();
					return;
				}
				if (timer !== undefined) return;
				const waitMs = Math.max(0, lastEmit + coalesceMs - performance.now());
				timer = setTimeout(flush, waitMs);
			});

			return () => {
				disposed = true;
				pending = null;
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				off();
			};
		},
	};
}

export type CollectivesFollowUpdate =
	| { readonly kind: "snapshot"; readonly snapshot: CollectivesSnapshot; readonly reason: string }
	| {
			readonly kind: "deltas";
			readonly snapshot: CollectivesSnapshot;
			readonly entries: LedgerViewEntry[];
			readonly cursor: CollectivesCursor;
	  };

export interface CollectivesViewFollower {
	snapshot(): CollectivesSnapshot;
	cursor(): CollectivesCursor;
	/** Pull all available delta pages (auto-resyncing on epoch/scope/barrier resync). Returns true if anything changed. */
	pull(): boolean;
	stop(): void;
}

export interface CollectivesFollowerOptions {
	readonly maxBytes?: number;
	readonly coalesceMs?: number;
	readonly onUpdate?: (update: CollectivesFollowUpdate) => void;
}

/**
 * Subscribe-from-snapshot follower (spec §8). Subscribes BEFORE taking the initial snapshot so no entry between
 * snapshot and subscribe can be missed, drains paged deltas while `more` is true, and transparently resyncs on
 * epoch change (resume), scope change (reconnect), or council barrier opening.
 */
export function createCollectivesViewFollower(
	service: CollectivesViewService,
	scope: CollectivesViewScope,
	options: CollectivesFollowerOptions = {},
): CollectivesViewFollower {
	const maxBytes = options.maxBytes ?? DELTA_PAGE_MAX_BYTES;
	let current: CollectivesSnapshot | null = null;
	let currentCursor: CollectivesCursor | null = null;
	let stopped = false;

	const pull = (): boolean => {
		if (stopped || current === null || currentCursor === null) return false;
		let changed = false;
		const accumulated: LedgerViewEntry[] = [];
		for (;;) {
			const page = service.deltas(scope, currentCursor, maxBytes);
			if (page.resync) {
				current = service.snapshot(scope);
				currentCursor = current.cursor;
				options.onUpdate?.({ kind: "snapshot", snapshot: current, reason: page.reason });
				return true;
			}
			const cursorMoved = page.cursor.epoch !== currentCursor.epoch || page.cursor.seq !== currentCursor.seq;
			currentCursor = page.cursor;
			if (page.entries.length > 0) accumulated.push(...page.entries);
			if (cursorMoved) changed = true;
			if (!page.more) break;
		}
		if (accumulated.length > 0) {
			current = service.snapshot(scope);
			currentCursor = current.cursor;
			options.onUpdate?.({ kind: "deltas", snapshot: current, entries: accumulated, cursor: currentCursor });
			return true;
		}
		return changed;
	};

	// Subscribe BEFORE taking the initial snapshot so no append can land in the gap.
	const unsubscribe = service.subscribe(
		scope,
		() => {
			pull();
		},
		options.coalesceMs !== undefined ? { coalesceMs: options.coalesceMs } : undefined,
	);
	current = service.snapshot(scope);
	currentCursor = current.cursor;

	return {
		snapshot: () => current as CollectivesSnapshot,
		cursor: () => currentCursor as CollectivesCursor,
		pull,
		stop: () => {
			if (stopped) return;
			stopped = true;
			unsubscribe();
		},
	};
}

export interface WaitForCollectivesOptions {
	/** Specific collective ids to wait on; absent means every owned (non-inherited) collective in `scope`. */
	readonly collectiveIds?: ReadonlyArray<string>;
	/** Stops waiting immediately when true (e.g., shutdown or `--timeout`). */
	readonly isShuttingDown: () => boolean;
	/** Optional wake subscription for shutdown/timeout so wait resolves without waiting for any timer. */
	readonly onShutdown?: (listener: () => void) => () => void;
	/** Safety fallback poll interval when no live hub wakes the waiter. Set 0 to disable timer polling. */
	readonly fallbackPollMs?: number;
	readonly maxBytes?: number;
}

export interface CollectivesSettlementResult {
	readonly snapshot: CollectivesSnapshot;
	readonly collectives: ScopedCollectiveView[];
	readonly live: ScopedCollectiveView[];
	readonly settled: boolean;
	readonly interrupted: boolean;
}

function ownedTargetCollectives(
	snap: CollectivesSnapshot,
	collectiveIds: ReadonlyArray<string> | undefined,
): ScopedCollectiveView[] {
	const wanted = collectiveIds === undefined ? null : new Set(collectiveIds);
	return snap.collectives.filter(
		(collective) => collective.inheritedFrom === undefined && (wanted === null || wanted.has(collective.id)),
	);
}

/**
 * Wait on a session's collective view until every owned target collective settles or shutdown begins (spec §8, R34).
 * Frozen inherited collectives from a fork (D16) are never waited on because they cannot advance in the fork.
 */
export async function waitForCollectivesSettlement(
	service: CollectivesViewService,
	scope: CollectivesViewScope,
	options: WaitForCollectivesOptions,
): Promise<CollectivesSettlementResult> {
	const fallbackPollMs = options.fallbackPollMs ?? DEFAULT_WAIT_FALLBACK_POLL_MS;
	const evaluate = (snap: CollectivesSnapshot): CollectivesSettlementResult => {
		const targets = ownedTargetCollectives(snap, options.collectiveIds);
		const live = targets.filter((collective) => !isCollectiveSettled(collective));
		const interrupted = options.isShuttingDown() && live.length > 0;
		return { snapshot: snap, collectives: targets, live, settled: live.length === 0, interrupted };
	};

	let wake: (() => void) | null = null;
	const trigger = (): void => {
		wake?.();
	};

	const follower = createCollectivesViewFollower(service, scope, {
		coalesceMs: 0,
		...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
		onUpdate: trigger,
	});
	const offShutdown = options.onShutdown?.(trigger);
	let timer: NodeJS.Timeout | undefined;
	if (fallbackPollMs > 0) {
		timer = setInterval(() => {
			follower.pull();
			trigger();
		}, fallbackPollMs);
	}

	try {
		for (;;) {
			follower.pull();
			const result = evaluate(follower.snapshot());
			if (result.settled || options.isShuttingDown()) return result;
			await new Promise<void>((resolve) => {
				wake = () => {
					wake = null;
					resolve();
				};
				// Re-check once after arming `wake` in case a late event landed synchronously.
				if (options.isShuttingDown()) trigger();
			});
		}
	} finally {
		wake = null;
		if (timer !== undefined) clearInterval(timer);
		offShutdown?.();
		follower.stop();
	}
}
