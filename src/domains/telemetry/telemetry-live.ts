// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basename } from "node:path";
import { canonicalJson } from "../../core/canonical-json.js";
import type { RunTelemetryV1, SessionTelemetryV1, TelemetryUpdateV1 } from "../../core/telemetry/dto.js";
import {
	parseFactRef,
	TELEMETRY_DTO_VERSION,
	TELEMETRY_TOPICS,
	type TelemetryTopic,
} from "../../core/telemetry/dto-refs.js";
import type { EconomyProjection } from "../../core/telemetry/economy.js";
import type { ClockOrigin, SegmentHeader, TelemetryRecord } from "../../core/telemetry/envelope.js";
import { telemetryRunDirectory, telemetrySessionDirectory } from "../../core/telemetry/paths.js";
import type { PersistedTelemetry } from "./call-journal.js";
import { cutPublishedTelemetry, subscribeAllPersistedTelemetry, subscribePersistedTelemetry } from "./call-journal.js";
import type { TelemetryReadModel, TelemetryView } from "./contract.js";
import { continueSource, prepareSource } from "./read-model/analysis.js";
import { attemptsTotal, explain, quantityOf, turnsSum } from "./read-model.js";
import { cacheReport } from "./read-model-cache.js";
import { costReport, economyReport, pricedSpendRows, processQuantity } from "./read-model-cost.js";
import { callRecords, callsReport, sessionRevision, sessionTelemetry } from "./read-model-reports.js";
import { runEnqueued, runsReport, runTelemetry, runTelemetryAt } from "./read-model-runs.js";
import type { JournalSource, RecordSpan, SessionSource } from "./read-model-sources.js";
import { joinSpans, spanRecords } from "./read-model-sources.js";
import { timeline } from "./read-model-timeline.js";
import { whyStopped } from "./read-model-why-stopped.js";
import type { TelemetryScopeFiles } from "./seal.js";
import { createProcessFollower, mergeNodeAccountQuota } from "./telemetry-live/process-follow.js";
import { buildHealthState, buildQuotaState } from "./telemetry-live/reports.js";
import type { JournalCut } from "./telemetry-source.js";

/**
 * The live telemetry read model (#434 §11). It never reads a journal on a render path and never folds per token:
 * binding a session subscribes to every writer's persisted batches and cuts their journals where those batches start,
 * then seeds from the same cold loader the CLI runs, read up to the cut, off the event loop's critical path, and
 * appends the batches that landed meanwhile. From then on each written batch is folded as a cold read of its lines
 * would, so `live()` equals a cold read of the same files, at most one batch ahead of their fsync (TEL-3).
 * Until the seed merges, `live()` is the hub-buffered view with its journal marked `seeding`, never null.
 */

type Mode = SegmentHeader["mode"];

interface TelemetrySourceLoader {
	loadSessionTelemetrySourceAsync(stateDir: string, sessionId: string, upTo?: JournalCut): Promise<SessionSource | null>;
	loadRunTelemetrySourceAsync(stateDir: string, runId: string, upTo?: JournalCut): Promise<JournalSource>;
	loadProcessTelemetrySourceAsync?(stateDir: string, processId: string): Promise<JournalSource>;
	/** A run scope's own files for its seal verdict and result object; absent from a loader that reads none. */
	loadRunScopeFiles?(stateDir: string, runId: string): TelemetryScopeFiles | null;
	loadRunScopeFilesAsync?(stateDir: string, runId: string): Promise<TelemetryScopeFiles | null>;
	/** This host's journaled quota readings across its process journals; absent from a loader that reads none. */
	loadHostQuotaRecordsAsync?(stateDir: string): Promise<TelemetryRecord[]>;
}
interface LiveTelemetryOptions {
	stateDir: () => string;
	/** The session domain's cold loader, imported on first seed so it stays off startup. */
	loader?: () => Promise<TelemetrySourceLoader>;
	/** This process's journal, flushed before its own calls are read; absent where no process journal is owned. */
	process?: () => { processId: string; flush(): Promise<void> } | undefined;
}
export interface LiveTelemetryModel extends TelemetryReadModel {
	bind(sessionId: string | null): void;
	/**
	 * The bound session once its seed has merged, so the view holds every persisted record and no whole-scope sum is
	 * partial for want of the cold read. A reseed while waiting waits for the new seed; null when nothing is bound.
	 */
	settled(): Promise<TelemetryView | null>;
	stop(): void;
}

/** One update per 100 ms at most: the subscribe contract is 10 Hz and never per token (#434 §11). */
const MIN_UPDATE_MS = 100;
const SEED_ATTEMPTS = 3;
const SESSION_TOPICS: readonly TelemetryTopic[] = ["session", "calls", "cost", "cache", "timeline"];
const RUN_TOPICS: readonly TelemetryTopic[] = ["runs", "session", "calls", "cost", "timeline"];
const UNREADABLE: JournalSource = { present: false, records: [], modes: [], skipped: 1, damaged: 0 };
const sessionOwner = (sessionId: string) => `session:${sessionId}`;
const runOwner = (runId: string) => `run:${runId}`;

/** A view and whether its session references a run, without building the run's DTO or reading its scope. */
type LocalView = TelemetryView & { references(runId: string): boolean };
type VerifiedRun = { source: JournalSource; telemetry: RunTelemetryV1 };
/** An unverified run's DTO as built from `source` and the scope files `scope` fingerprints; only its clock moves meanwhile. */
type OpenRun = { source: JournalSource; scope: ScopeShape | null; telemetry: RunTelemetryV1 };
/**
 * What a run DTO reads from its scope files, without holding the journal bytes: the seal files byte for byte, and each
 * segment and object by name and size. Segments only append and an object's name is its hash, so two reads with the
 * same shape give the same seal verdict, result and assessment.
 */
type ScopeShape = { manifest: Buffer | null; marker: Buffer | null; segments: string; objects: string };

const fileShape = (files: ReadonlyArray<{ name: string; bytes: Buffer }>): string =>
	files.map((file) => `${file.name}:${file.bytes.length}`).join("\n");
function scopeShape(files: TelemetryScopeFiles | null): ScopeShape | null {
	if (files === null) return null;
	return {
		manifest: files.manifest,
		marker: files.marker ?? null,
		segments: fileShape(files.segments),
		objects: fileShape(files.objects),
	};
}
function sameScope(held: ScopeShape | null, next: ScopeShape | null): boolean {
	if (held === null || next === null) return held === next;
	const same = (a: Buffer | null, b: Buffer | null) => (a === null || b === null ? a === b : a.equals(b));
	return (
		same(held.manifest, next.manifest) &&
		same(held.marker, next.marker) &&
		held.segments === next.segments &&
		held.objects === next.objects
	);
}

/**
 * A run this session or a fork ancestor links. A fork keeps its parent's transcript, so a worker card the parent
 * dispatched reads the run's own journal in the fork too, not an unmeasured clock (bt-11 g).
 */
function lineageRun(source: SessionSource, runId: string): JournalSource | undefined {
	for (let node: SessionSource | null = source; node !== null; node = node.parent?.source ?? null) {
		const run = node.runs.get(runId);
		if (run) return run;
	}
	return undefined;
}

export function telemetryView(
	source: SessionSource,
	scope: (runId: string) => TelemetryScopeFiles | null = () => null,
	verifiedRuns: Map<string, VerifiedRun> = new Map(),
	openRuns: Map<string, OpenRun> = new Map(),
): LocalView {
	let session: SessionTelemetryV1 | undefined;
	let unfilteredEconomy: EconomyProjection | undefined;
	let filteredEconomy: Map<string, EconomyProjection> | undefined;
	/** Open runs whose scope this view has read; every frame after the first reuses that read. */
	const rechecked = new Set<string>();
	return {
		sessionId: source.sessionId,
		seeding: source.journal.seeding === true,
		session: () => (session ??= sessionTelemetry(source)),
		revision: () => sessionRevision(source),
		calls: (filter, scope) => callsReport(source, filter, {}, scope),
		callRecords: (filter) => callRecords(source, filter),
		cost: (groupBy) => costReport(source, groupBy),
		pricedSpendRows: () => pricedSpendRows(source),
		economy: (filter) => {
			if (filter === undefined) {
				if (unfilteredEconomy === undefined) unfilteredEconomy = economyReport(source, {}, undefined);
				return unfilteredEconomy;
			}
			const key = canonicalJson(filter);
			filteredEconomy ??= new Map();
			let cached = filteredEconomy.get(key);
			if (cached === undefined) {
				cached = economyReport(source, {}, filter);
				filteredEconomy.set(key, cached);
			}
			return cached;
		},
		cache: () => cacheReport(source),
		timeline: (range) => timeline(source, range ?? null),
		runs: () => runsReport(source),
		run: (runId) => {
			// Reuse verification across unchanged frames, not a cold reread or a reopened run's new journal snapshot.
			const run = lineageRun(source, runId);
			if (!run) return null;
			const verified = verifiedRuns.get(runId);
			if (verified?.source === run) return verified.telemetry;
			// A frame on an open run whose journal and scope are as its DTO read them advances only the clock, so a fleet
			// card no longer refolds its run on every poll. A finished or sealed run has a fixed clock and reuses its DTO
			// directly. Each view reads the scope once more: a seal another process lands publishes no record here, and
			// the next view rebuild is where the card picks it up.
			const open = openRuns.get(runId);
			const quiet = open?.source === run ? open : undefined;
			const reuseQuiet = (entry: OpenRun): RunTelemetryV1 => {
				const terminal = run.records.at(-1);
				if (entry.telemetry.settled !== null || terminal?.k === "run.sealed" || terminal?.k === "share.sealed") {
					return { ...entry.telemetry, generatedAt: new Date().toISOString() };
				}
				return runTelemetryAt(runId, run, entry.telemetry);
			};
			if (quiet && rechecked.has(runId)) return reuseQuiet(quiet);
			rechecked.add(runId);
			const files = scope(runId);
			const shape = scopeShape(files);
			if (quiet && sameScope(quiet.scope, shape)) return reuseQuiet(quiet);
			const telemetry = runTelemetry(runId, run, {}, files);
			// A settled run is held like an open one until its seal verifies. Left out, every frame reread its scope from
			// disk and refolded it, and runs settling together stalled the host that still had to seal them (#425).
			if (telemetry.seal?.status === "verified") {
				verifiedRuns.set(runId, { source: run, telemetry });
				openRuns.delete(runId);
			} else {
				verifiedRuns.delete(runId);
				openRuns.set(runId, { source: run, scope: shape, telemetry });
			}
			return telemetry;
		},
		runEnqueued: (runId) => runEnqueued(source, runId),
		references: (runId) => source.runs.has(runId),
		whyStopped: () => whyStopped(source),
		explain: (ref) => explain(ref, { session: source }),
		quantity: (ref) => quantityOf(ref, source),
		turns: (turnIds, metric) => turnsSum(source, turnIds, metric),
		attempts: (attemptIds, metric, scope) => attemptsTotal(source, attemptIds, metric, scope),
	};
}

/** One owner's journal as a cold reader would hold it; while seeding, only what was published after the cut. */
interface Owned {
	runId: string | undefined;
	present: boolean;
	/** The records a reader goes back to; `span` counts them all. */
	records: TelemetryRecord[];
	span: RecordSpan;
	modes: Mode[];
	skipped: number;
	damaged: number;
	seeding: boolean;
	version: number;
	snapshot?: { version: number; source: JournalSource };
	/** The origin of the newest batch or cold read, which the session's lifecycle reads (#434 §6.1). */
	writer?: ClockOrigin;
}
interface Node {
	sessionId: string;
	journal: Owned;
	ledger?: SessionSource["ledger"];
	accountQuota: readonly TelemetryRecord[];
	runIds: Set<string>;
	parent: { sessionId: string; turnId: string; at: string; node: Node | null } | null;
	snapshot?: {
		journal: JournalSource;
		/** The live array `journal` copied: `append` only pushes to it and a merge replaces it. */
		records: TelemetryRecord[];
		runs: JournalSource[];
		parent: SessionSource | null;
		source: SessionSource;
	};
}
interface Binding {
	sessionId: string;
	owners: Map<string, Owned>;
	/** Null while seeding. */
	root: Node | null;
	nodes: Map<string, Node>;
	off: Array<() => void>;
	version: number;
	view?: { version: number; view: LocalView };
	/** Where the owners' journals stood when the binding subscribed; the seed reads each up to here. */
	cut: ReturnType<typeof cutPublishedTelemetry>;
	/** Settles when the seed installs, or when the binding is replaced before it does. */
	seeded: { promise: Promise<void>; resolve: () => void };
	/** Quota readings delivered while `root` is null so they are not dropped before nodes exist. */
	pendingQuota: TelemetryRecord[];
}

function owned(owner: string): Owned {
	return {
		runId: owner.startsWith("run:") ? owner.slice(4) : undefined,
		present: false,
		records: [],
		span: spanRecords([]),
		modes: [],
		skipped: 0,
		damaged: 0,
		seeding: true,
		version: 0,
	};
}

function journalOf(entry: Owned | undefined): JournalSource {
	if (!entry) return { present: false, records: [], modes: [], skipped: 0, damaged: 0, seeding: true };
	if (entry.snapshot?.version === entry.version) return entry.snapshot.source;
	const source: JournalSource = {
		present: entry.present,
		records: entry.records.slice(),
		span: entry.span,
		modes: entry.modes.slice(),
		skipped: entry.skipped,
		damaged: entry.damaged,
		...(entry.seeding ? { seeding: true } : {}),
		...(entry.writer ? { writer: entry.writer } : {}),
	};
	entry.snapshot = { version: entry.version, source };
	return source;
}

/**
 * Session records no read of the live view goes back to. They stay on disk for the CLI's decisions, side-surface and
 * artifact reads; held here they were over half of what a long session's journal kept on the heap (#434).
 */
const UNREAD_KINDS: ReadonlySet<TelemetryRecord["k"]> = new Set<TelemetryRecord["k"]>([
	"agent.status_changed",
	"bus.traced",
	"call.timing_captured",
	"completion.evaluated",
	"memory.observation_recorded",
	"memory.step_decided",
	"prompt.prefix_captured",
	"surface.settled",
	"tool.decided",
]);

/** What the live view keeps of an owner's records: those a reader goes back to, without the evidence only disk serves. */
function kept(entry: Owned, records: readonly TelemetryRecord[]): TelemetryRecord[] {
	return records.flatMap((record): TelemetryRecord[] => {
		if (entry.runId === undefined && UNREAD_KINDS.has(record.k)) return [];
		if (record.k === "call.started") {
			const { objects: _objects, ...data } = record.data;
			return [{ ...record, data }];
		}
		if (record.k === "call.settled") {
			const { objects: _objects, ...data } = record.data;
			const { receipt: _receipt, ...cache } = data.cache;
			return [{ ...record, data: { ...data, cache } }];
		}
		if (record.k === "context.snapshotted") {
			const { promptSegments: _segments, promptHash: _hash, toolSignature: _tools, ...data } = record.data;
			return [{ ...record, data }];
		}
		return [record];
	});
}

/** Fold one written batch as a cold read of its lines would; a run journal keeps only its run's records. */
function append(entry: Owned, event: Extract<PersistedTelemetry, { kind: "appended" }>): readonly TelemetryRecord[] {
	const runId = entry.runId;
	const records = runId === undefined ? event.records : event.records.filter((record) => record.ctx.runId === runId);
	entry.present = true;
	entry.writer = event.origin;
	entry.records.push(...kept(entry, records));
	entry.span = joinSpans(entry.span, spanRecords(records));
	entry.modes.push(...event.modes);
	entry.version += 1;
	return records;
}

/** The cold read ends at the cut, where the batches published since begin, so it goes in front of them. */
function merge(entry: Owned, cold: JournalSource): void {
	entry.records = [...kept(entry, cold.records), ...entry.records];
	entry.span = joinSpans(spanRecords(cold.records), entry.span);
	entry.modes = [...cold.modes, ...entry.modes];
	entry.skipped += cold.skipped;
	entry.damaged += cold.damaged;
	entry.present ||= cold.present;
	// A batch after the cut was written later, so its origin is the newer writer.
	const writer = entry.writer ?? cold.writer;
	if (writer) entry.writer = writer;
	entry.seeding = false;
	entry.version += 1;
}

function referencedRuns(records: readonly TelemetryRecord[]): string[] {
	return records.flatMap((record) =>
		record.k === "call.linked" || record.k === "run.linked" ? [record.data.runId] : [],
	);
}

function topicsFor(owner: string, root: string, records: readonly TelemetryRecord[]): Set<TelemetryTopic> {
	if (owner.startsWith("run:"))
		return new Set<TelemetryTopic>(
			records.some((record) => record.k === "journal.gap") ? [...RUN_TOPICS, "health"] : RUN_TOPICS,
		);
	// An ancestor's batches move only the lineage totals the session DTO carries.
	if (owner !== root) return new Set<TelemetryTopic>(["session"]);
	const topics = new Set<TelemetryTopic>();
	for (const record of records) {
		if (record.k === "call.started" || record.k === "call.settled") for (const topic of SESSION_TOPICS) topics.add(topic);
		else if (record.k === "call.linked" || record.k === "run.linked") for (const topic of RUN_TOPICS) topics.add(topic);
		else if (record.k === "journal.gap") {
			topics.add("session");
			topics.add("health");
		} else {
			topics.add("session");
			topics.add("timeline");
		}
	}
	return topics;
}

export function createLiveTelemetryModel(options: LiveTelemetryOptions): LiveTelemetryModel {
	const importLoader = options.loader ?? (() => import("./telemetry-source.js"));
	let loaded: TelemetrySourceLoader | null = null;
	const load = async () => (loaded ??= await importLoader());
	// Scope files are read only once the cold loader is in; a run DTO before that names no seal rather than guessing.
	const scope = (runId: string) => loaded?.loadRunScopeFiles?.(options.stateDir(), runId) ?? null;
	const verifiedRuns = new Map<string, VerifiedRun>();
	/** Open runs' DTOs across views: a batch on another owner rebuilds the view but leaves a quiet run's source as it was. */
	const openRuns = new Map<string, OpenRun>();
	/** The session `bind` named; nothing subscribes or reads until a reader first asks (`activate`). */
	let bound: string | null = null;
	let current: Binding | null = null;
	const listeners = new Map<TelemetryTopic, Set<{ listener: (update: TelemetryUpdateV1) => void }>>();
	const dirty = new Set<TelemetryTopic>();
	let timer: NodeJS.Timeout | undefined;
	let lastEmit = Number.NEGATIVE_INFINITY;
	let seq = 0;

	const emit = () => {
		timer = undefined;
		lastEmit = performance.now();
		const topics = TELEMETRY_TOPICS.filter((topic) => dirty.has(topic));
		dirty.clear();
		if (topics.length === 0) return;
		seq += 1;
		const update: TelemetryUpdateV1 = {
			v: TELEMETRY_DTO_VERSION,
			kind: "telemetry_update",
			sessionId: current?.sessionId ?? null,
			seq,
			generatedAt: new Date().toISOString(),
			topics,
		};
		const notified = new Set<(update: TelemetryUpdateV1) => void>();
		for (const topic of topics)
			for (const { listener } of listeners.get(topic) ?? []) {
				if (notified.has(listener)) continue;
				notified.add(listener);
				try {
					listener(update);
				} catch {
					// One surface's failure cannot starve the others of updates.
				}
			}
	};
	const markDirty = (topics: Iterable<TelemetryTopic>) => {
		for (const topic of topics) if (listeners.get(topic)?.size) dirty.add(topic);
		if (dirty.size === 0 || timer) return;
		// Stays ref'd so a subscriber awaiting this update is not stranded when the loop drains
		// (#434, cancelled on Node 22). It is one-shot, at most MIN_UPDATE_MS, and dispose clears it.
		timer = setTimeout(emit, Math.max(0, lastEmit + MIN_UPDATE_MS - performance.now()));
	};

	const unbind = () => {
		const binding = current;
		current = null;
		verifiedRuns.clear();
		openRuns.clear();
		for (const off of binding?.off ?? []) off();
		binding?.cut.stop();
		binding?.seeded.resolve();
	};
	/** The loader's directory for an owner a cut names; a directory no owner follows is read whole. */
	const cutAt =
		(cut: Binding["cut"]): JournalCut =>
		(directory) => {
			const id = basename(directory);
			if (directory === telemetrySessionDirectory(options.stateDir(), id)) return cut.at(sessionOwner(id));
			if (directory === telemetryRunDirectory(options.stateDir(), id)) return cut.at(runOwner(id));
			return undefined;
		};

	const onEvent = (binding: Binding) => (owner: string, event: PersistedTelemetry) => {
		if (current !== binding) return;
		if (owner.startsWith("run:")) {
			verifiedRuns.delete(owner.slice(4));
			openRuns.delete(owner.slice(4));
		}
		if (event.kind === "failed") {
			markDirty(["health"]);
			return;
		}
		const seeding = binding.root === null;
		let entry = binding.owners.get(owner);
		if (!entry) {
			// Once seeded, only subscribed owners arrive; while seeding, any owner may turn out to be in the graph.
			if (!seeding) return;
			entry = owned(owner);
			binding.owners.set(owner, entry);
		}
		if (event.kind === "rewritten") {
			// A torn-tail repair replaced bytes a cold read holds or a cut names; only a fresh read stays equal to the CLI.
			// A process journal is never in a session's graph, though the seed's any-owner subscription hears it too.
			if (!owner.startsWith("process:")) reseed(binding.sessionId);
			return;
		}
		const records = append(entry, event);
		binding.version += 1;
		if (!seeding) {
			const node = binding.nodes.get(owner);
			if (node) for (const runId of referencedRuns(records)) track(binding, node, runId);
		}
		markDirty(topicsFor(owner, sessionOwner(binding.sessionId), records));
	};

	/** Put a run's cold read, cut where its subscription began, in front of what that subscription buffered. */
	const readRun = async (binding: Binding, entry: Owned, runId: string, cut: Binding["cut"]) => {
		const cold = await load()
			.then((loader) => loader.loadRunTelemetrySourceAsync(options.stateDir(), runId, cutAt(cut)))
			.catch(() => UNREADABLE);
		if (current !== binding || !entry.seeding) return;
		merge(entry, cold);
		binding.version += 1;
		markDirty(RUN_TOPICS);
	};
	/** A run first referenced after the seed: subscribe and cut in one tick, then cold-read up to the cut. */
	const track = (binding: Binding, node: Node, runId: string) => {
		node.runIds.add(runId);
		const owner = runOwner(runId);
		if (binding.owners.has(owner)) return;
		const entry = owned(owner);
		binding.owners.set(owner, entry);
		binding.off.push(subscribePersistedTelemetry(owner, onEvent(binding)));
		const cut = cutPublishedTelemetry();
		void readRun(binding, entry, runId, cut).finally(cut.stop);
	};

	const install = (binding: Binding, source: SessionSource) => {
		const keep = new Set<string>();
		const adopt = (owner: string, cold: JournalSource): Owned => {
			const entry = binding.owners.get(owner) ?? owned(owner);
			binding.owners.set(owner, entry);
			// A run two sessions in the lineage both reference merges its cold read once.
			if (!keep.has(owner)) merge(entry, cold);
			keep.add(owner);
			return entry;
		};
		const build = (src: SessionSource): Node => {
			const owner = sessionOwner(src.sessionId);
			const node: Node = {
				sessionId: src.sessionId,
				journal: adopt(owner, src.journal),
				accountQuota: src.accountQuota ?? [],
				...(src.ledger ? { ledger: src.ledger } : {}),
				runIds: new Set(src.runs.keys()),
				parent: null,
			};
			binding.nodes.set(owner, node);
			for (const [runId, run] of src.runs) adopt(runOwner(runId), run);
			const parent = src.parent;
			if (parent)
				node.parent = {
					sessionId: parent.sessionId,
					turnId: parent.turnId,
					at: parent.at,
					node: parent.source && !binding.nodes.has(sessionOwner(parent.sessionId)) ? build(parent.source) : null,
				};
			return node;
		};
		binding.root = build(source);
		const pending = binding.pendingQuota.splice(0);
		mergeAccountQuota(binding, pending.length > 0 ? [...processFollower.quotaValues(), ...pending] : undefined);
		// Batches that landed after the cold read may reference runs it never saw; their buffers are kept and read.
		const late: Array<{ entry: Owned; runId: string }> = [];
		for (const node of binding.nodes.values())
			for (const runId of referencedRuns(node.journal.records)) {
				if (node.runIds.has(runId)) continue;
				node.runIds.add(runId);
				const owner = runOwner(runId);
				if (keep.has(owner)) continue;
				const entry = binding.owners.get(owner) ?? owned(owner);
				binding.owners.set(owner, entry);
				keep.add(owner);
				late.push({ entry, runId });
			}
		for (const owner of [...binding.owners.keys()]) if (!keep.has(owner)) binding.owners.delete(owner);
		// Subscribe each owner, then drop the any-owner listener; nothing can arrive between the two on one thread.
		const listener = onEvent(binding);
		const wildcard = binding.off.splice(0);
		for (const owner of keep) binding.off.push(subscribePersistedTelemetry(owner, listener));
		for (const off of wildcard) off();
		const lateReads = Promise.all(late.map(({ entry, runId }) => readRun(binding, entry, runId, binding.cut)));
		binding.version += 1;
		markDirty(TELEMETRY_TOPICS);
		binding.seeded.resolve();
		return lateReads;
	};

	const seed = async (binding: Binding) => {
		const absent = (journal: JournalSource): SessionSource => ({
			sessionId: binding.sessionId,
			journal,
			runs: new Map(),
			parent: null,
		});
		// The cut holds across attempts: every batch published since it is still buffered.
		let source: SessionSource | null | undefined;
		for (let attempt = 1; attempt <= SEED_ATTEMPTS && source === undefined; attempt += 1)
			source = await load()
				.then((loader) => loader.loadSessionTelemetrySourceAsync(options.stateDir(), binding.sessionId, cutAt(binding.cut)))
				.catch(() => undefined);
		if (current !== binding) return;
		// The CLI would fail an unreadable session outright; live keeps the batches it has and calls the rest unknown. No
		// session directory yet means a new session's writer has not opened, so the hub holds everything there is.
		const lateReads = install(
			binding,
			source ??
				absent(source === undefined ? UNREADABLE : { present: false, records: [], modes: [], skipped: 0, damaged: 0 }),
		);
		// The whole-session fold runs once here, in the seed's own task, never on the first render after it.
		if (binding.root) prepareSource(snapshot(binding, binding.root));
		await lateReads;
	};

	const bindTo = (sessionId: string) => {
		let resolve = () => {};
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		const binding: Binding = {
			sessionId,
			owners: new Map(),
			root: null,
			nodes: new Map(),
			off: [],
			version: 0,
			// Taken in the same tick as the subscription, so the cut ends exactly where the subscription's batches begin.
			cut: cutPublishedTelemetry(),
			seeded: { promise, resolve },
			pendingQuota: [],
		};
		current = binding;
		binding.off.push(subscribeAllPersistedTelemetry(onEvent(binding)));
		markDirty(TELEMETRY_TOPICS);
		// Started on a later turn of the event loop so binding never adds a read to the caller's path. A seed that throws
		// before it installs still releases settled(), so budget admission reads a partial view instead of hanging (#434).
		// The cut is done once the seed and its late run reads are; a run tracked later takes its own.
		setImmediate(
			() =>
				void seed(binding).finally(() => {
					binding.seeded.resolve();
					binding.cut.stop();
				}),
		);
	};
	const reseed = (sessionId: string) => {
		unbind();
		bindTo(sessionId);
	};
	// A headless run or worker that never reads live telemetry never subscribes, so its appends publish nothing.
	const activate = () => {
		processFollower.ensure();
		if (bound !== null && current === null) bindTo(bound);
	};

	const snapshot = (binding: Binding, node: Node): SessionSource => {
		const parent = node.parent?.node ? snapshot(binding, node.parent.node) : null;
		const runIds = [...node.runIds].sort();
		const runs = runIds.map((runId) => journalOf(binding.owners.get(runOwner(runId))));
		const journal = journalOf(node.journal);
		mergeNodeAccountQuota(node, processFollower.quotaValues());
		const cached = node.snapshot;
		if (
			cached &&
			cached.journal === journal &&
			cached.source.accountQuota === node.accountQuota &&
			cached.parent === parent &&
			cached.runs.length === runs.length &&
			cached.runs.every((run, index) => run === runs[index])
		)
			return cached.source;
		const source: SessionSource = {
			sessionId: node.sessionId,
			journal,
			runs: new Map(runIds.map((runId, index) => [runId, runs[index] as JournalSource])),
			parent: node.parent
				? { sessionId: node.parent.sessionId, turnId: node.parent.turnId, at: node.parent.at, source: parent }
				: null,
			...(node.ledger ? { ledger: node.ledger } : {}),
			accountQuota: node.accountQuota,
		};
		// The node's journal only grows by appending after its seed, so the read model folds just the new batch (#434);
		// while the live array is the one copied last time, the read model need not check that the prefix held.
		if (cached) continueSource(source, cached.source, cached.records === node.journal.records);
		node.snapshot = { journal, records: node.journal.records, runs, parent, source };
		return source;
	};
	/** Before the seed merges: only what the writers persisted since binding, every sum marked partial. */
	const buffered = (binding: Binding): SessionSource => {
		const journal = journalOf(binding.owners.get(sessionOwner(binding.sessionId)));
		const runIds = [...new Set(referencedRuns(journal.records))].sort();
		return {
			sessionId: binding.sessionId,
			journal: { ...journal, seeding: true },
			runs: new Map(runIds.map((runId) => [runId, { ...journalOf(binding.owners.get(runOwner(runId))), seeding: true }])),
			parent: null,
		};
	};

	const mergeAccountQuota = (binding: Binding, records?: Iterable<TelemetryRecord>): void => {
		if (binding.root === null) {
			if (records !== undefined) for (const record of records) binding.pendingQuota.push(record);
			return;
		}
		let changed = false;
		const source = records ?? processFollower.quotaValues();
		const processQuota = Array.isArray(source) ? source : [...source];
		for (const node of binding.nodes.values()) changed = mergeNodeAccountQuota(node, processQuota) || changed;
		if (changed) {
			binding.version += 1;
			markDirty(["session", "timeline"]);
		}
	};

	/**
	 * This process's own journal, followed from its persisted batches once a reader asks: health is a process fact,
	 * so the newest window is the process's, never one session's (#434 §14).
	 */
	const processFollower = createProcessFollower({
		loadHostQuotaRecords: async () => (await load()).loadHostQuotaRecordsAsync?.(options.stateDir()),
		onQuotaUpdated: (records) => {
			if (current) mergeAccountQuota(current, records);
		},
		markDirty,
	});

	const live = (): LocalView | null => {
		activate();
		const binding = current;
		if (!binding) return null;
		if (binding.view?.version === binding.version) return binding.view.view;
		const view = telemetryView(
			binding.root ? snapshot(binding, binding.root) : buffered(binding),
			scope,
			verifiedRuns,
			openRuns,
		);
		binding.view = { version: binding.version, view };
		return view;
	};
	const open = async (sessionId: string): Promise<TelemetryView | null> => {
		const source = await (await load()).loadSessionTelemetrySourceAsync(options.stateDir(), sessionId);
		return source ? telemetryView(source, scope) : null;
	};

	return {
		bind(sessionId) {
			if (sessionId === bound) return;
			unbind();
			bound = sessionId;
			if ([...listeners.values()].some((set) => set.size > 0)) activate();
		},
		stop() {
			unbind();
			processFollower.stop();
			bound = null;
			if (timer) clearTimeout(timer);
			timer = undefined;
			dirty.clear();
			listeners.clear();
		},
		live,
		async settled() {
			activate();
			// A torn-tail repair reseeds; past a few in a row the caller takes the seeding view, every sum marked partial.
			for (let attempt = 0; attempt < SEED_ATTEMPTS && current && current.root === null; attempt += 1)
				await current.seeded.promise;
			return live();
		},
		open,
		async run(runId) {
			const loader = await load();
			return runTelemetry(
				runId,
				await loader.loadRunTelemetrySourceAsync(options.stateDir(), runId),
				{},
				(await loader.loadRunScopeFilesAsync?.(options.stateDir(), runId)) ?? null,
			);
		},
		async processQuantity(metric) {
			const owned = options.process?.();
			if (!owned) return null;
			await owned.flush();
			const loader = await load();
			const source = await loader.loadProcessTelemetrySourceAsync?.(options.stateDir(), owned.processId);
			// A process that journaled nothing of its own has made no call outside a session or run.
			return source?.present ? processQuantity(owned.processId, source, metric) : null;
		},
		async explain(ref) {
			const parsed = parseFactRef(ref);
			// A repository window is the usage report's own read; nothing live holds one. A process scope is read through
			// processQuantity, never explained against a session (#434).
			if (!parsed || parsed.scope === "repo" || parsed.scope === "process") return null;
			const view = live();
			if (view && (parsed.scope === "run" ? view.references(parsed.owner) : parsed.owner === view.sessionId))
				return view.explain(ref);
			if (parsed.scope === "run") {
				const run = await (await load()).loadRunTelemetrySourceAsync(options.stateDir(), parsed.owner);
				return explain(ref, { runId: parsed.owner, run });
			}
			return (await open(parsed.owner))?.explain(ref) ?? null;
		},
		quota(provider) {
			return buildQuotaState(processFollower.journaledAccounts(), provider);
		},
		health() {
			// Loop lag is the process's newest health.sampled: unknown until one lands, or when no sample landed in that
			// window (#434 §14).
			return buildHealthState(processFollower.loopLag());
		},
		subscribe(topic, listener) {
			let set = listeners.get(topic);
			if (!set) {
				set = new Set();
				listeners.set(topic, set);
			}
			const entry = { listener };
			set.add(entry);
			activate();
			return () => {
				set.delete(entry);
			};
		},
	};
}
