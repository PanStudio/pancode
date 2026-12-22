// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SETTINGS, type MemoryDeliveryMode, type MemoryLessonsMode } from "../../core/defaults.js";
import { unboundTelemetrySession } from "../../core/telemetry/producer.js";
import type { FoldPlannerView } from "../context/index.js";
import { foldProjection } from "../context/index.js";
import { liveSessionView } from "../session/index.js";
import type { CommandSegment } from "./command-evidence.js";
import type { MemoryCommitScope } from "./commit-state.js";
import type { RetentionStatus } from "./completion-retention.js";
import {
	EMPTY_RETENTION,
	NO_GROUNDING_EVIDENCE,
	queueRetention,
	readRetention,
	retainCompletedTask,
	retentionPath,
} from "./completion-retention.js";
import { consolidateMemory } from "./consolidate.js";
import type {
	MemoryConsumptionReceipt,
	MemoryContract,
	MemoryObservationCommands,
	MemoryOfferInput,
	MemoryOfferUse,
	MemoryPromptSelection,
	ObservationSource,
	ObservationStatus,
} from "./contract.js";
import { type DistillCluster, declinedDistillSources, distillCluster, nextDistillCluster } from "./distill.js";
import { readMemoryTombstones } from "./forget.js";
import type { MemoryGuardian, MemoryGuardianDeps } from "./guardian.js";
import { createMemoryGuardian } from "./guardian.js";
import { operatorDecided } from "./guardian-gate.js";
import { createHistoryMiner, type HistoryMinerClient, type MemoryGuardianHistoryTask } from "./history-miner.js";
import { type CompletedLessonSource, type HistoryReviewSource, recordReviewedHistoryCalls } from "./history-review.js";
import type {
	MemoryInterventionDeps,
	MemoryInterventionRegistration,
	MemoryStepLaunchOutcome,
} from "./intervention/types.js";
import { createMemoryInterventionRegistration } from "./intervention.js";
import { type HistoryFiling, type HistoryLessons, MemoryLessonFeedback } from "./lesson-feedback.js";
import { createKeptLessonSource, type KeptLesson, MemoryDeliveryGate, projectKeptLesson } from "./lesson-projection.js";
import type { TaskMemoryTelemetrySink } from "./memory-events.js";
import { fileFixNote, type MemoryNoteArgs, type MemoryNoteWritten, writeAgentNote } from "./notes.js";
import type { MemoryObservationEvent } from "./observation-events.js";
import { observationEvent, observationTracing, traceObservation } from "./observation-events.js";
import { buildObservationOffer, ObservationIndex, recallObservationEvidence } from "./observation-evidence.js";
import { observationDigest } from "./observations.js";
import { canonicalMemoryRepositoryIdentity } from "./operations.js";
import { memorySelectionFacts } from "./prompt-cache.js";
import { memorySectionBlocks } from "./prompt-section.js";
import { readDemotedMemoryIds } from "./recall-use.js";
import { memoryStorePath, readMemoryStoreSnapshot } from "./store.js";
import { TaskMemoryBank, type TaskMemoryEntry } from "./task-bank.js";
import type { TaskMemoryModelClient } from "./task-memory-policy.js";
import {
	TaskMemoryBudgetSkipError,
	TaskMemoryEndpointBusyError,
	TaskMemoryEndpointPreemptedError,
} from "./task-memory-policy.js";
import type { MemoryRecord, MemoryRepositoryIdentity } from "./types.js";

interface MemoryRuntimeInfrastructure {
	stateDir(): string;
	dataDir?(): string;
	cwd?(): string;
	lessonSource?(): CompletedLessonSource | null;
	sessionFlowRestricted?(sessionId: string): boolean;
	/**
	 * The completed task a closed session of this workspace ended on, rebuilt
	 * from its own ledger, or null for another workspace's or an unreadable one.
	 * Session owns the reading.
	 */
	closedLessonSource?(sessionId: string): { scope: MemoryCommitScope; source: CompletedLessonSource } | null;
	settings(): {
		enabled: boolean;
		surfaces: {
			observe: "off" | "on";
			delivery?: MemoryDeliveryMode;
			lessons?: MemoryLessonsMode;
			history?: "off" | "on";
		};
		maxOutputTokens: number;
		timeoutMs: number;
	};
	/** Session owns active ancestry, original bytes and checkpoint lineage. */
	source(): ObservationSource | null;
	foldPlanner?(): {
		live: FoldPlannerView;
		compaction: { readonly provider?: string | undefined; readonly slotted?: boolean };
	};
	client: {
		getModelClient(): TaskMemoryModelClient | null;
		getTitleModelClient?(): TaskMemoryModelClient | null;
		getModelMaxTokens(max: number): number;
		backgroundEndpointBusy(): boolean;
	};
	/** The current session and its workspace, for lesson provenance; a read-only query. */
	currentSession?(): { id: string; cwd: string } | null;
	/** Where lesson gate decisions reach the operator. */
	notice?(line: string): void;
	/** Where durable store failures are reported; never steers a session. */
	diagnostic?(line: string): void;
}

/** Composition supplies scheduling infrastructure; memory owns its history miner, upkeep, lesson queries and filing. */
type MemoryGuardianInfrastructure = Omit<MemoryGuardianDeps, "maintenance" | "upkeep" | "history"> & {
	historySource(): HistoryReviewSource | null;
	workspaceRoot(): string;
	client?: HistoryMinerClient;
	settings?(): { maxTokens: number; timeoutMs: number };
	telemetry?: TaskMemoryTelemetrySink;
	onHistoryLessons?: (input: HistoryLessons) => Promise<HistoryFiling | undefined> | HistoryFiling | undefined;
};

/** Composition supplies routing and delivery infrastructure; memory owns its lesson queries and outcome handlers. */
type MemoryInterventionInfrastructure = Omit<
	MemoryInterventionDeps,
	| "bank"
	| "getKeptLessons"
	| "getDelivery"
	| "deferBoundaryPolicy"
	| "onContentCancelled"
	| "onInjectedEntries"
	| "onDurableLessonOutcomes"
	| "onDeliveryOutcomes"
	| "onKnowledgeReview"
	| "onScopeEnd"
	| "foldNear"
	| "onFixPair"
	| "getFixNotes"
>;

/** Retention markers read per discovery step, and closed ledgers rebuilt per step. */
const RETENTION_SCAN_BATCH = 16;
const RETENTION_SCAN_LEDGERS = 2;
/** Settled retention markers older than this are removed; the ledger stays the work source. */
const RETENTION_TERMINAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Settled marker names remembered between listings; past it they are read once more. */
const RETENTION_SETTLED_NAMES_MAX = 4096;
/** Hygiene runs again after this long even when the store did not change, since its age rules move with the clock. */
const HYGIENE_INTERVAL_MS = 60 * 60 * 1000;
/** Distillation calls between two turn ends (DESIGN 4.6); each cluster revision is asked about once per process. */
const DISTILL_CALLS_PER_IDLE = 3;
/**
 * The `bank` cadence starts once pressure is within this share of the automatic fold's trigger, so a step every
 * `cadenceToolCalls` tools has room to run a few times before the fold its restoration serves. A design assumption,
 * not a measured optimum.
 */
const BANK_FOLD_MARGIN = 0.25;
const RETENTION_SKIP_REASONS: ReadonlySet<string> = new Set([
	"cost_ceiling",
	"quota_unknown",
	"quota_window",
	"quota_retry",
	"time_budget",
	"side_share",
	"metered_approval",
	"information_flow_blocked",
	"store-error",
	"judge-unavailable",
]);
const RETENTION_YIELD_REASONS: ReadonlySet<string> = new Set([
	"endpoint-busy",
	"endpoint_busy",
	"endpoint_preempted",
	"other-process-extracting",
]);

/** The sole composition-owned lifecycle. No additional timer, commit epoch or task bank. */
export class MemoryRuntime implements MemoryObservationCommands {
	readonly bank = new TaskMemoryBank();
	readonly contract: MemoryContract = {
		promptSelection: () => (this.#promptSelection ? structuredClone(this.#promptSelection) : null),
		observationStatus: () => this.observationStatus(),
		taskSnapshot: () => this.bank.snapshot(),
		interventionStatus: () => ({
			stepInFlight: this.#registration?.stepInFlight() ?? false,
			lastDecision: this.#registration?.lastDecision() ?? null,
			activity: this.#registration?.recentActivity() ?? [],
		}),
		guardianState: () => this.#guardian?.state() ?? "off",
		retentionStatus: () => ({
			phase: this.#retention.phase,
			reason: this.#retention.reason,
			extracted: this.#retention.extracted,
			retained: this.#retention.retained.map((record) => ({ ...record })),
			attempts: this.#retention.attempts,
			revision: this.#retention.revision,
			...(this.#retention.candidateIds ? { candidateIds: [...this.#retention.candidateIds] } : {}),
		}),
	};
	#registration: MemoryInterventionRegistration | null = null;
	#guardian: MemoryGuardian | null = null;
	#historyMiner: MemoryGuardianHistoryTask | null = null;
	#activeClassifyCalls = 0;
	#infrastructure: MemoryRuntimeInfrastructure | null = null;
	#consumed = new Set<string>();
	#commits = new Map<string, string>();
	#controller: AbortController | null = null;
	#issued = new Map<string, { digest: string; use?: MemoryOfferUse }>();
	readonly #evidence = new ObservationIndex();
	#lastUse: MemoryOfferUse | null = null;
	#lastCommit: string | null = null;
	#lastReceipt: string | null = null;
	#lastReason: string | null = null;
	#disposed = false;
	#enabled = false;
	#retention: RetentionStatus = EMPTY_RETENTION;
	/** The completed task the current session scope last offered for retention. */
	#lastRetention: { scope: MemoryCommitScope; source: CompletedLessonSource } | null = null;
	/**
	 * A closed session's completed task whose retention its own close cut off. A
	 * live operator closes a session right after its last turn, which aborted the
	 * extraction 25 ms in and left the lesson to nothing: retention only ever
	 * looked at the current session. It finishes later under its own identity.
	 */
	#orphan: { scope: MemoryCommitScope; source: CompletedLessonSource } | null = null;
	/**
	 * Retentions a process started and never settled, found on disk once per
	 * process. The in-memory orphan dies with its process: a live cold exit right
	 * after a session left its retention pending, and the next process's session
	 * repeated the whole validator discovery the lesson would have saved.
	 */
	#closedQueue: { scope: MemoryCommitScope; source: CompletedLessonSource }[] = [];
	/** The job in flight belongs to a closed session; navigation does not cancel it. */
	#orphanJob = false;
	#promptSelection: MemoryPromptSelection | null = null;
	/** The last selection decision journaled, so a prewarm or rebuilt request repeating it adds no row. */
	#selectionJournal: string | null = null;
	/** What the last request carried, so lifecycle rows record changes rather than every request. */
	#submittedSection: string | null = null;
	/** Records carried into the turn in progress (section, reminders, recall hits), for recall-versus-use accounting. */
	readonly #turnRecalled = new Set<string>();
	/** Incremental, bounded discovery of retention markers left by earlier processes and sessions. */
	#retentionScan: { names: string[]; index: number; mtimeMs: number } | null = null;
	/** Marker names already read as settled, so a listing after a change reads only new ones. */
	readonly #settledMarkers = new Set<string>();
	/** Arms of a scope the lesson step already settled a task for, keyed by the scope's digest. */
	#armsReviewed: { key: string; count: number } | null = null;
	/** The last hygiene pass: the store revision it left and when, monotonic. */
	#hygiene: { revision: string | null; at: number } | null = null;
	/** Distillation calls in this idle period, the cluster revisions asked about, and the cached next cluster. */
	#distillCalls = 0;
	readonly #distillTried = new Set<string>();
	#distillCandidate: { key: string; cluster: DistillCluster | null } | null = null;
	/** The guardian's `upkeep` port: the lesson step, hygiene and distillation. */
	readonly #upkeep = {
		pendingWork: (foreground: boolean) => this.#upkeepPending(foreground),
		runIdleStep: (foreground: boolean) => this.#runUpkeep(foreground),
	};
	/** Pending history candidates may exist on disk; cleared once a replay finds none. */
	#historyReplayDue = true;
	readonly #keptLessons = createKeptLessonSource(() => this.#requireDataDir());
	/** Proposal tracking, delivery feedback and history filing, owned here rather than by composition. */
	readonly #feedback = new MemoryLessonFeedback({
		dataDir: () => this.#requireDataDir(),
		stateDir: () => this.#requireStateDir(),
		session: () => this.#infrastructure?.currentSession?.() ?? null,
		sessionFlowRestricted: (sessionId) => this.#infrastructure?.sessionFlowRestricted?.(sessionId) === true,
		notice: (line) => {
			try {
				this.#infrastructure?.notice?.(line);
			} catch {
				// A notice sink failure never reaches the store or the session.
			}
		},
		diagnostic: (line) => {
			try {
				this.#infrastructure?.diagnostic?.(line);
			} catch {
				// Diagnostics are best effort.
			}
		},
		event: (name, facts) => this.#event(name, facts),
	});

	/**
	 * Delivery's per-session gate (DESIGN 4.4): the `# Memory` section and every reminder ask it before carrying a
	 * lesson, so a lesson withheld or demoted at load is refused on every path.
	 */
	readonly delivery = new MemoryDeliveryGate({
		dataDir: () => this.#requireDataDir(),
		stateDir: () => this.#requireStateDir(),
		sessionId: () => this.#infrastructure?.currentSession?.()?.id,
		demoted: () => {
			const stateDir = this.#infrastructure?.stateDir();
			return stateDir ? readDemotedMemoryIds(stateDir) : new Set<string>();
		},
		mode: () => this.#infrastructure?.settings().surfaces.delivery ?? "decision",
		notice: (line) => this.#infrastructure?.notice?.(line),
		diagnostic: (line) => this.#infrastructure?.diagnostic?.(line),
		// The session-start check decides before a fresh session binds; its decisions wait for that session (FX-45).
		event: (name, facts) => this.#event(name, facts, true),
	});
	/** Note writes started so far, so a caller waiting on lesson writes waits on these too. */
	#noteWrites: Promise<void> = Promise.resolve();
	/** Fix notes this session may be shown: those in the store when it first asked, never one a peer wrote since. */
	#notesBaseline: { session: string | undefined; ids: Set<string> } | null = null;
	/** The store's fix notes as last read, keyed by the store file's identity and the repository. */
	#fixNoteCache: { key: string; pairs: ReadonlyArray<readonly [MemoryRecord, KeptLesson]> } | null = null;
	/** The lessons this session may be reminded of: those it could see when it began, plus operator approvals since. */
	#deliveryBaseline: { session: string | undefined; revisions: Set<string> } | null = null;

	configure(infrastructure: MemoryRuntimeInfrastructure): void {
		this.#infrastructure = infrastructure;
	}

	/**
	 * What an operator's "remember that ..." writes through: the store root,
	 * the workspace a project statement belongs to, and the background route
	 * that classifies an unscoped statement when its endpoint is free.
	 */
	readonly operatorStatements = {
		enabled: (): boolean => {
			const infra = this.#infrastructure;
			return infra?.settings().enabled === true && infra.dataDir?.() !== undefined;
		},
		dataDir: (): string => this.#requireDataDir(),
		cwd: (): string => this.#cwd(),
		modelClient: (): TaskMemoryModelClient | null => {
			const client = this.#infrastructure?.client;
			if (!client) return null;
			const preemptedHistory = this.#historyMiner?.preempt() === true;
			if (!preemptedHistory && client.backgroundEndpointBusy()) return null;
			return this.#guardInteractiveSideClient(client.getModelClient());
		},
		titleModelClient: (): TaskMemoryModelClient | null => {
			const client = this.#infrastructure?.client;
			if (!client) return null;
			this.#historyMiner?.preempt();
			return this.#guardInteractiveSideClient(client.getTitleModelClient?.() ?? null);
		},
		bankEntries: () => {
			const snap = this.bank.snapshot();
			return [...(snap.status === null ? [] : [snap.status]), ...snap.knowledge, ...snap.procedural];
		},
		deleteBankEntry: (id: string) => this.bank.deleteEntry(id),
		restoreBankEntry: (entry: TaskMemoryEntry) => this.bank.restoreEntry(entry),
	};

	/**
	 * Track active interactive classification calls (`memory.classify`: session
	 * titles and operator statement classification), preempt any lower-priority
	 * history mining, and wait briefly for its aborted slot release so titles
	 * never lose to history even on a 1-slot endpoint or before slot discovery.
	 */
	#guardInteractiveSideClient(client: TaskMemoryModelClient | null): TaskMemoryModelClient | null {
		if (client === null) return null;
		return {
			...client,
			complete: async (request) => {
				this.#activeClassifyCalls += 1;
				this.#historyMiner?.preempt();
				await this.#historyMiner?.whenIdle?.(500);
				try {
					return await client.complete(request);
				} finally {
					this.#activeClassifyCalls = Math.max(0, this.#activeClassifyCalls - 1);
				}
			},
		};
	}

	#requireDataDir(): string {
		const dataDir = this.#infrastructure?.dataDir?.();
		if (!dataDir) throw new Error("memory data root unavailable");
		return dataDir;
	}

	#requireStateDir(): string {
		const stateDir = this.#infrastructure?.stateDir();
		if (!stateDir) throw new Error("memory state root unavailable");
		return stateDir;
	}

	#cwd(infra = this.#infrastructure): string {
		return infra?.cwd?.() ?? process.cwd();
	}

	/**
	 * Approved repository lessons for the configured workspace, with conditions
	 * and provenance, cached by store revision and repository authority.
	 */
	keptLessons(): readonly KeptLesson[] {
		const infra = this.#infrastructure;
		if (!infra?.settings().enabled || !infra.dataDir) return [];
		try {
			return this.#keptLessons.lessons(this.#cwd(infra));
		} catch {
			return []; /* An unreadable store surfaces nothing; the session continues without it. */
		}
	}

	/** Resolves when lesson store writes started so far have settled, for a caller that must wait on them. */
	async whenLessonsSettled(): Promise<void> {
		await this.#feedback.whenSettled();
		await this.delivery.whenSettled();
		await this.#noteWrites;
	}

	/**
	 * Kept lessons reminders may carry in this session: admitted by the delivery gate, not demoted by recall-use, and,
	 * mid-session, only those this session could see when it began or that an operator approved since. A lesson another
	 * running session got approved reaches this session's successor, not this session (DESIGN 4.4).
	 */
	deliverableLessons(): readonly KeptLesson[] {
		const infra = this.#infrastructure;
		if (!infra?.settings().enabled || !infra.dataDir) return [];
		try {
			const root = this.#cwd(infra);
			const baseline = this.#sessionBaseline(root);
			const demoted = this.delivery.demoted();
			return this.#keptLessons
				.lessons(root, (record) => !demoted.has(record.id) && this.delivery.admit(record, root))
				.filter((lesson) => baseline.has(lesson.revision) || lesson.approval === "operator");
		} catch {
			return []; /* An unreadable store surfaces nothing; the session continues without it. */
		}
	}

	/**
	 * The kept lessons this session could see when it began, fixed on its first prompt read whatever the delivery mode,
	 * so turning delivery on mid-session admits no lesson a peer got approved since. Only reads: no delivery check runs.
	 */
	#sessionBaseline(root: string): Set<string> {
		const session = this.#infrastructure?.currentSession?.()?.id;
		if (this.#deliveryBaseline === null || this.#deliveryBaseline.session !== session)
			this.#deliveryBaseline = {
				session,
				revisions: new Set(this.#keptLessons.lessons(root).map((lesson) => lesson.revision)),
			};
		return this.#deliveryBaseline.revisions;
	}

	/**
	 * Unpromoted fix notes earlier sessions of this repository wrote, for the `_variant` reminder only (DESIGN 4.4):
	 * undecided, uncontradicted, not demoted, not this session's own, and in the store when this session first asked,
	 * since a claim another running session writes reaches its successor, not this session.
	 */
	fixNotes(): readonly KeptLesson[] {
		const infra = this.#infrastructure;
		if (!infra?.settings().enabled || !infra.dataDir) return [];
		try {
			const root = this.#cwd(infra);
			const repository = canonicalMemoryRepositoryIdentity(root);
			if (repository === null) return [];
			const session = infra.currentSession?.()?.id;
			const demoted = this.delivery.demoted();
			const notes = this.#fixNoteCandidates(infra.dataDir(), repository).filter(
				([record]) => record.provenance?.sourceSessionId !== session && !demoted.has(record.id),
			);
			if (this.#notesBaseline === null || this.#notesBaseline.session !== session)
				this.#notesBaseline = { session, ids: new Set(notes.map(([record]) => record.id)) };
			const baseline = this.#notesBaseline.ids;
			return notes.filter(([record]) => baseline.has(record.id)).map(([, lesson]) => lesson);
		} catch {
			return []; /* An unreadable store surfaces nothing; the session continues without it. */
		}
	}

	/**
	 * The repository's undecided, uncontradicted fix notes with their projections, read and projected again only when
	 * the shared stat-stamped store snapshot changes: a failed call costs a stat.
	 */
	#fixNoteCandidates(
		dataDir: string,
		repository: MemoryRepositoryIdentity,
	): ReadonlyArray<readonly [MemoryRecord, KeptLesson]> {
		const snapshot = readMemoryStoreSnapshot(dataDir);
		const key = JSON.stringify([memoryStorePath(dataDir), snapshot.revision, repository.kind, repository.key]);
		if (this.#fixNoteCache?.key === key) return this.#fixNoteCache.pairs;
		const pairs = snapshot.records
			.filter(
				(record) =>
					!record.approved &&
					!operatorDecided(record) &&
					(record.regressions?.length ?? 0) === 0 &&
					record.scope === "repo" &&
					record.repository?.kind === repository.kind &&
					record.repository.key === repository.key &&
					record.claim?.kind === "fix",
			)
			.map((record) => [record, projectKeptLesson(record)] as const);
		this.#fixNoteCache = { key, pairs };
		return pairs;
	}

	/** Rules capture's pair, filed as a fix note under this session (DESIGN 4.4). Best effort, never awaited by a turn. */
	#fileFixNote(pair: { failed: CommandSegment; fixed: CommandSegment }): void {
		const infra = this.#infrastructure;
		const session = infra?.currentSession?.();
		const dataDir = infra?.dataDir?.();
		if (!infra || !session || !dataDir || infra.sessionFlowRestricted?.(session.id)) return;
		this.#noteWrites = this.#noteWrites.then(async () => {
			try {
				await fileFixNote(dataDir, { sessionId: session.id, cwd: session.cwd, ...pair });
			} catch (error) {
				infra.diagnostic?.(`fix note not filed: ${error instanceof Error ? error.message : String(error)}`);
			}
		});
	}

	/**
	 * The `memory_note` tool's ports, or nothing when this session starts with memory off or with `lessons` below
	 * `agent`: the modes are cumulative, so `side` keeps the agent's own notes beside the lesson step. The tool is
	 * attached only then, so the session's tool set stays fixed and a session without it pays no schema bytes
	 * (DESIGN 7, Q2). An attached tool refuses once either setting changes.
	 */
	noteTool(): { memoryNote?: { enabled(): boolean; write(args: MemoryNoteArgs): Promise<MemoryNoteWritten> } } {
		const agent = () => {
			const settings = this.#infrastructure?.settings();
			return settings?.enabled === true && (settings.surfaces.lessons === "agent" || settings.surfaces.lessons === "side");
		};
		if (!agent() || !this.#registration) return {};
		return { memoryNote: { enabled: agent, write: (args) => this.#writeNote(args) } };
	}

	async #writeNote(args: MemoryNoteArgs): Promise<MemoryNoteWritten> {
		const infra = this.#infrastructure;
		const session = infra?.currentSession?.();
		const dataDir = infra?.dataDir?.();
		if (!infra || !session || !dataDir || !this.#registration) throw new Error("no session to note for");
		// A restricted session's content carries no label once stored, and reaches every later session.
		if (infra.sessionFlowRestricted?.(session.id)) throw new Error("this session's information flow keeps notes out");
		const evidence = this.#registration.noteEvidence(args);
		if (evidence !== null && "refused" in evidence) throw new Error(evidence.refused);
		const written = writeAgentNote(dataDir, { sessionId: session.id, cwd: session.cwd, args, evidence });
		this.#noteWrites = this.#noteWrites.then(
			() => written.then(() => undefined),
			() => undefined,
		);
		return written;
	}

	createIntervention(deps: MemoryInterventionInfrastructure): MemoryInterventionRegistration {
		if (this.#registration) throw new Error("memory intervention already bound");
		const original = createMemoryInterventionRegistration({
			...deps,
			getKeptLessons: () => this.deliverableLessons(),
			getDelivery: () => this.delivery.mode(),
			getFixNotes: () => this.fixNotes(),
			onFixPair: (pair) => this.#fileFixNote(pair),
			// Only a job actually in flight holds the boundary step back. Pending observation
			// work runs only when idle, so waiting on it starved every mid-turn step.
			deferBoundaryPolicy: () => this.#controller !== null,
			// Called at submission, never at production: the host saw the reminder in an admitted request.
			onInjectedEntries: (entries) => {
				this.#event("reminder-entries-submitted", { count: entries.length, ids: entries.map((entry) => entry.id) });
				this.#feedback.delivered(entries);
			},
			onDurableLessonOutcomes: (input) => {
				if (input.delivered.length) this.#event("durable-lessons-submitted", { ids: input.delivered });
				if (input.held.length) this.#event("durable-lessons-held", { ids: input.held });
				this.#feedback.durableOutcomes(input);
			},
			onDeliveryOutcomes: (outcomes, final) => {
				// A final settlement with nothing decided is bookkeeping, not an outcome worth a journal row (C-32).
				if (outcomes.length > 0)
					this.#event("reminder-outcomes", {
						final,
						outcomes: outcomes.map((outcome) => ({ kind: outcome.kind, ids: outcome.entries.map((entry) => entry.id) })),
					});
				this.#feedback.settleDeliveries(outcomes, final);
			},
			// The lesson step files the lessons it kept itself; a later review must not file them a second time.
			onKnowledgeReview: (review) =>
				this.#feedback.reviewKnowledge({
					...review,
					kept: this.#notRetained(review.kept),
					withdrawn: this.#notRetained(review.withdrawn),
					ungrounded: this.#notRetained(review.ungrounded),
				}),
			foldNear: () => this.#foldNear(),
			onTurnBoundary: (kind) => {
				// A turn end opens a new idle period, with its own distillation calls.
				if (kind === "end") this.#distillCalls = 0;
				deps.onTurnBoundary?.(kind);
			},
			bank: this.bank,
			onContentCancelled: () => this.#invalidate("cancelled"),
			onScopeEnd: (input) => {
				// The lesson step owns its proposals, including its recoverable pending candidates.
				this.#feedback.scopeEnd({ ...input, lessons: this.#notRetained(input.lessons) });
			},
		});
		const registration: MemoryInterventionRegistration = {
			...original,
			observations: this,
			acknowledgeRestoration: (offer) => {
				const accepted = original.acknowledgeRestoration(offer);
				if (accepted) this.#event("restoration-delivered", { commitId: offer.commitId, count: offer.citedEntryIds.length });
				return accepted;
			},
			noteInheritedRestoration: (commitId, citedEntryIds) =>
				this.#event("restoration-inherited", { commitId, count: citedEntryIds.length }),
			reset: () => {
				// Queue any armed task while the outgoing session's scope and arms are still intact.
				this.queueTaskLessons();
				original.reset();
				this.#resetObservations();
			},
			dispose: () => this.dispose(),
			bindCommitScope: (scope) => {
				const current = original.captureMemoryAuthority()?.scope;
				original.bindCommitScope(scope);
				if (current && observationDigest(current) !== observationDigest(scope)) this.#resetObservations();
			},
			notifyContextCommitted: (input) => {
				const verdict = original.notifyContextCommitted(input);
				if (verdict !== "accepted" && verdict !== "duplicate") return;
				if (input.memoryReceipt) this.consume(input.commitId, input.memoryReceipt);
				if (verdict === "duplicate") return verdict;
				this.#invalidate("checkpoint-changed");
				return verdict;
			},
		};
		this.#registration = registration;
		// Keep the original disposal; calling the public adapter again would recurse.
		this.#disposeIntervention = () => original.dispose();
		return registration;
	}
	#disposeIntervention: (() => void) | null = null;

	/** Bank lessons the lesson step has not taken over: neither filed by it nor held as its pending candidates. */
	#notRetained<T extends { id: string }>(entries: ReadonlyArray<T>): T[] {
		const owned = this.#retention.candidateIds ?? [];
		return entries.filter((entry) => !owned.includes(entry.id));
	}

	/**
	 * Whether the next automatic fold is within `BANK_FOLD_MARGIN` of its trigger, so the bank must be current for the
	 * restoration it feeds; false when no automatic fold is coming, null while the live budget is unknown.
	 */
	#foldNear(): boolean | null {
		const planner = this.#infrastructure?.foldPlanner?.();
		if (planner === undefined) return null;
		const projection = foldProjection(planner.live, planner.compaction);
		if (projection === null) return null;
		return projection.path !== "none" && projection.pressure >= projection.trigger * (1 - BANK_FOLD_MARGIN);
	}

	startGuardian(deps: MemoryGuardianInfrastructure): MemoryGuardian {
		if (this.#guardian) throw new Error("memory guardian already bound");
		const { historySource, workspaceRoot, telemetry, onHistoryLessons, client, settings, ...guardianDeps } = deps;
		const sharedClient: HistoryMinerClient = client ?? {
			getModelClient: () => this.#infrastructure?.client.getModelClient() ?? null,
			getModelMaxTokens: (configured) => this.#infrastructure?.client.getModelMaxTokens(configured) ?? configured,
			backgroundEndpointBusy: () => this.#infrastructure?.client.backgroundEndpointBusy() ?? false,
		};
		const mailLaunchedAtStart = Boolean(process.env.PANCODE_MAIL_LAUNCH?.trim());
		const currentSessionId = (): string | null => this.#infrastructure?.currentSession?.()?.id ?? null;
		this.#historyMiner = createHistoryMiner({
			enabled: () => {
				const settings = this.#infrastructure?.settings();
				if (settings?.enabled !== true || settings.surfaces.history !== "on") return false;
				if (mailLaunchedAtStart || process.env.PANCODE_MAIL_LAUNCH?.trim()) return false;
				const currentId = currentSessionId();
				if (currentId !== null) {
					const live = liveSessionView(currentId);
					if (live?.record.surface === "run" || live?.record.createdBy !== undefined) return false;
				}
				return true;
			},
			currentSessionId,
			dataDir: () => this.#infrastructure?.dataDir?.() ?? null,
			workspaceRoot,
			historySource,
			client: sharedClient,
			settings:
				settings ??
				(() => {
					const live = this.#infrastructure?.settings();
					return {
						maxTokens: live?.maxOutputTokens ?? DEFAULT_SETTINGS.context.memory.maxOutputTokens,
						timeoutMs: live?.timeoutMs ?? DEFAULT_SETTINGS.context.memory.timeoutMs,
					};
				}),
			getKeptLessons: () => this.keptLessons(),
			sideRoleBusy: () => this.#activeClassifyCalls > 0 || this.#controller !== null,
			onHistoryLessons: onHistoryLessons ?? ((input) => this.#fileHistory(input)),
			onHistoryObservations: (inputs) => this.#feedback.observeHistoryHeld(inputs),
			...(telemetry === undefined ? {} : { telemetry }),
		});
		this.#guardian = createMemoryGuardian({
			...guardianDeps,
			maintenance: this,
			upkeep: this.#upkeep,
			history: this.#historyMiner,
		});
		return this.#guardian;
	}

	async #fileHistory(input: HistoryLessons): Promise<HistoryFiling> {
		const filing = await this.#feedback.fileHistory(input);
		if (filing === "pending") this.#historyReplayDue = true;
		this.#event("history-lessons-filed", {
			sourceSessionId: input.sessionId,
			filing,
			grounded: input.grounded.length,
			ungrounded: input.ungrounded.length,
		});
		return filing;
	}

	reset(): void {
		// A park or switch fires while the session it leaves is still current: its armed task is queued first.
		this.queueTaskLessons();
		this.#registration?.reset();
		this.#guardian?.reset();
	}

	/** Disabling and re-enabling between reads must never revive an issued offer. */
	settingsChanged(): void {
		const settings = this.#infrastructure?.settings();
		const enabled = !this.#disposed && settings?.enabled === true && settings.surfaces.observe === "on";
		if (!enabled && this.#enabled) {
			this.#revokeEvidence("disabled");
		}
		this.#enabled = enabled;
	}
	dispose(): void {
		if (this.#disposed) return;
		this.queueTaskLessons();
		this.#disposed = true;
		this.#invalidate("disposed");
		this.#guardian?.dispose();
		this.#disposeIntervention?.();
	}

	#invalidate(reason: string): void {
		// A closed session's retention has its own authority: navigation and the observation
		// switch leave it running, its own isCurrent checks memory being enabled, and shutdown ends it.
		if (!this.#orphanJob || reason === "disposed") {
			this.#controller?.abort();
			this.#controller = null;
		}
		this.#revokeEvidence(reason);
	}

	#revokeEvidence(reason: string): void {
		if (this.#issued.size) {
			this.#lastReason = reason;
			this.#event("invalidated", { reason });
		}
		this.#issued.clear();
		this.#evidence.clear();
	}
	#resetObservations(): void {
		const last = this.#lastRetention;
		const infra = this.#infrastructure;
		if (last && infra && !retentionSettled(readRetention(retentionPath(infra.stateDir(), last.scope, last.source)))) {
			// An orphan already waiting or running keeps its place; the newly closed session queues behind it.
			if (this.#orphan) this.#closedQueue.unshift(last);
			else this.#orphan = last;
		}
		this.#lastRetention = null;
		this.#invalidate("navigation");
		this.#consumed.clear();
		this.#commits.clear();
		this.#lastUse = null;
		this.#lastCommit = null;
		this.#lastReceipt = null;
		this.#lastReason = null;
		this.#retention = EMPTY_RETENTION;
		this.#promptSelection = null;
		this.#submittedSection = null;
		this.#turnRecalled.clear();
	}

	/**
	 * History-replay work for the guardian's next step; none beside a streaming turn. The lesson step and store upkeep
	 * are the `upkeep` port's.
	 */
	pendingWork(foreground = false): boolean {
		if (foreground || this.#yieldsToBoundaryStep()) return false;
		return this.#controller !== null || this.#historyReplayPending();
	}

	#yieldsToBoundaryStep(): boolean {
		return this.#controller === null && (this.#registration?.owesBoundaryStep() ?? false);
	}

	async runIdleStep(foreground = false): Promise<MemoryStepLaunchOutcome> {
		if (this.#controller) return "none";
		if (!foreground && this.#yieldsToBoundaryStep()) return "none";
		// Saved history candidates are filed before any new model work: no call, bounded files per step.
		if (!foreground && this.#historyReplayPending()) {
			const result = await this.#feedback.replayHistory();
			const remaining = this.#feedback.hasPendingHistory();
			if (!remaining) this.#historyReplayDue = false;
			// Failed files wait for the next process; never return "skipped", which parks the guardian on budget.
			return result.attempted > 0 || !remaining ? "ran" : "yielded";
		}
		return "none";
	}

	/**
	 * Work for the guardian's `upkeep` port, in order: the lesson step (the current session's armed task, then a closed
	 * session's), store hygiene, distillation. Beside a streaming turn only a closed session's lesson step qualifies:
	 * it reads nothing the turn is changing, and the routed client still yields when the memory endpoint is the turn's.
	 */
	#upkeepPending(foreground: boolean): boolean {
		if (this.#controller !== null || this.#disposed) return false;
		if (this.#retentionWork(foreground) !== null || this.#retentionScanPending()) return true;
		if (foreground) return false;
		return this.#hygieneDue() || this.#distillWork() !== null;
	}

	async #runUpkeep(foreground: boolean): Promise<MemoryStepLaunchOutcome> {
		if (this.#controller !== null || this.#disposed) return "none";
		// The step advances marker discovery by one bounded batch.
		if (this.#retentionWork(foreground, true) !== null) {
			const result = await this.#runLessonStep(foreground);
			const reason = result.reason ?? "";
			if (RETENTION_SKIP_REASONS.has(reason)) return "skipped";
			if (RETENTION_YIELD_REASONS.has(reason)) return "yielded";
			return reason === "no-client" ? "unavailable" : "ran";
		}
		// A discovery step that found nothing yet still made bounded progress.
		if (this.#retentionScanPending()) return "ran";
		if (foreground) return "none";
		if (this.#hygieneDue()) {
			await this.#runHygiene();
			return "ran";
		}
		return this.#runDistill();
	}

	/**
	 * Whether an evidence arm (a fix pair, or a declared `done` with a passed check) came in this scope since the lesson
	 * step this process ran last settled one of its tasks. A scope the registration reset starts over at zero.
	 */
	#lessonArmed(scope: MemoryCommitScope): boolean {
		const arms = this.#registration?.sideArmCount() ?? 0;
		const reviewed = this.#armsReviewed;
		const counted = reviewed?.key === observationDigest(scope) && reviewed.count <= arms ? reviewed.count : 0;
		return arms > counted;
	}

	/**
	 * Leave the current session's armed, unreviewed task for the lesson step without running it: a `pending` marker a
	 * later attended process of this workspace resumes, and in this process the orphan the next navigation hands over.
	 * Called at a headless exit, a park or switch, and disposal, while the session is still current; no model call and
	 * no wait, so no surface's exit or navigation waits on a model.
	 */
	queueTaskLessons(): void {
		const infra = this.#infrastructure;
		if (!infra?.settings().enabled || infra.settings().surfaces.lessons !== "side" || !infra.lessonSource) return;
		const current = this.#registration?.captureMemoryAuthority()?.scope;
		if (!current || current.sessionId !== infra.currentSession?.()?.id || !this.#lessonArmed(current)) return;
		try {
			const source = infra.lessonSource();
			if (source === null || retentionSettled(readRetention(retentionPath(infra.stateDir(), current, source)))) return;
			queueRetention(infra.stateDir(), current, source);
			this.#lastRetention = { scope: current, source };
		} catch {
			// Best effort on an exit path: the ledger stays the work source for history review.
		}
	}

	/**
	 * The current session's completed task first, when an arm came since the lesson step last settled one, then a
	 * closed session's: the one this process saw close, then any found on disk. A settled current task no longer hides
	 * the closed ones behind it.
	 */
	#retentionWork(
		orphanOnly = false,
		discover = false,
	): {
		infra: MemoryRuntimeInfrastructure;
		scope: MemoryCommitScope;
		source: CompletedLessonSource;
		orphan: { scope: MemoryCommitScope; source: CompletedLessonSource } | null;
	} | null {
		const infra = this.#infrastructure;
		if (!infra?.settings().enabled || !infra.lessonSource || this.#disposed) return null;
		// The lesson step is the side author's (DESIGN 4.4): off unless `lessons: side`. A closed session's task was
		// armed when it was queued.
		if (infra.settings().surfaces.lessons !== "side") return null;
		const current = this.#registration?.captureMemoryAuthority()?.scope ?? null;
		const currentSource = current && !orphanOnly && this.#lessonArmed(current) ? infra.lessonSource() : null;
		if (current && currentSource) {
			this.#lastRetention = { scope: current, source: currentSource };
			const existing = readRetention(retentionPath(infra.stateDir(), current, currentSource));
			if (existing) this.#restoreRetention(existing);
			if (!retentionSettled(existing)) return { infra, scope: current, source: currentSource, orphan: null };
		}
		let orphan = this.#orphan;
		if (orphan && retentionSettled(readRetention(retentionPath(infra.stateDir(), orphan.scope, orphan.source))))
			orphan = null;
		orphan ??= this.#nextClosedSession(infra, current?.sessionId ?? null, discover);
		this.#orphan = orphan;
		return orphan ? { infra, scope: orphan.scope, source: orphan.source, orphan } : null;
	}

	#restoreRetention(existing: NonNullable<ReturnType<typeof readRetention>>): void {
		if (this.#retention.revision !== existing.revision || this.#retention.phase !== existing.phase)
			this.#event("lesson-retention-restored", {
				revision: existing.revision,
				phase: existing.phase,
				attempts: existing.attempts,
				retainedIds: existing.retained.map((record) => record.id),
				reason: existing.reason,
			});
		this.#retention = {
			phase: existing.phase,
			reason: existing.reason,
			extracted: existing.extracted,
			retained: existing.retained,
			attempts: existing.attempts,
			revision: existing.revision,
			...(existing.candidateIds ? { candidateIds: existing.candidateIds } : {}),
		};
	}

	/** The next closed session whose retention a process started and never settled. */
	#nextClosedSession(
		infra: MemoryRuntimeInfrastructure,
		currentSessionId: string | null,
		discover: boolean,
	): { scope: MemoryCommitScope; source: CompletedLessonSource } | null {
		// Interrupted retentions run ahead of historical mining, but discovering
		// them is bounded per step: a long-lived state root holds a marker for
		// every task ever retained, and reading all of them blocked the first wake.
		for (let pass = 0; pass < 2; pass++) {
			for (let next = this.#closedQueue.shift(); next; next = this.#closedQueue.shift()) {
				if (next.scope.sessionId === currentSessionId) continue;
				if (!retentionSettled(readRetention(retentionPath(infra.stateDir(), next.scope, next.source)))) return next;
			}
			if (pass === 0 && discover) this.#scanRetentionMarkers(infra, currentSessionId);
		}
		return null;
	}

	#historyReplayPending(): boolean {
		return this.#historyReplayDue && !!this.#infrastructure?.settings().enabled && this.#feedback.hasPendingHistory();
	}

	#retentionScanPending(): boolean {
		const infra = this.#infrastructure;
		if (!infra?.settings().enabled || infra.settings().surfaces.lessons !== "side" || !infra.closedLessonSource)
			return false;
		// Listing first: a state root with no markers has nothing to discover, and
		// reporting work for it showed every fresh session's guardian as reviewing.
		const scan = this.#retentionMarkers(infra);
		return scan.index < scan.names.length;
	}

	/**
	 * The marker names this process walks. The directory is listed again once a walk is done and it changed since: a
	 * headless run or another session that queued a task while this one sat open is found without a restart. Markers
	 * already read as settled are not read again.
	 */
	#retentionMarkers(infra: MemoryRuntimeInfrastructure): { names: string[]; index: number } {
		const directory = join(infra.stateDir(), "memory", "retention");
		let mtimeMs = -1;
		try {
			mtimeMs = statSync(directory).mtimeMs;
		} catch {
			/* No retention ever ran here. */
		}
		const scan = this.#retentionScan;
		if (scan !== null && (scan.index < scan.names.length || scan.mtimeMs === mtimeMs)) return scan;
		let names: string[] = [];
		try {
			names = readdirSync(directory)
				.filter((name) => name.endsWith(".json") && !this.#settledMarkers.has(name))
				.sort();
		} catch {
			/* No retention ever ran here. */
		}
		this.#retentionScan = { names, index: 0, mtimeMs };
		return this.#retentionScan;
	}

	/**
	 * One bounded discovery step over retention markers: at most
	 * `RETENTION_SCAN_BATCH` markers read and `RETENTION_SCAN_LEDGERS` closed
	 * ledgers rebuilt. An unsettled marker whose session belongs to this
	 * workspace and still ends on the marked task is queued for recovery. A
	 * settled marker past its lifetime is removed; the ledger stays the
	 * recoverable source, so this costs at most one more review of an old task.
	 */
	#scanRetentionMarkers(infra: MemoryRuntimeInfrastructure, currentSessionId: string | null): void {
		if (!infra.closedLessonSource) return;
		const directory = join(infra.stateDir(), "memory", "retention");
		const scan = this.#retentionMarkers(infra);
		let ledgers = 0;
		const stop = Math.min(scan.names.length, scan.index + RETENTION_SCAN_BATCH);
		while (scan.index < stop && ledgers < RETENTION_SCAN_LEDGERS) {
			const name = scan.names[scan.index++] ?? "";
			const path = join(directory, name);
			const marker = readRetention(path);
			if (marker === null) continue;
			if (retentionSettled(marker)) {
				if (this.#settledMarkers.size >= RETENTION_SETTLED_NAMES_MAX) this.#settledMarkers.clear();
				this.#settledMarkers.add(name);
				try {
					if (Date.now() - statSync(path).mtimeMs > RETENTION_TERMINAL_TTL_MS) unlinkSync(path);
				} catch {
					// Another process removed it first.
				}
				continue;
			}
			const sessionId = (marker as { sessionId?: unknown }).sessionId;
			if (typeof sessionId !== "string" || sessionId === currentSessionId || !marker.revision) continue;
			ledgers += 1;
			let closed: ReturnType<NonNullable<MemoryRuntimeInfrastructure["closedLessonSource"]>> = null;
			try {
				closed = infra.closedLessonSource(sessionId);
			} catch {
				// An unreadable ledger leaves its task to history review.
			}
			if (closed && closed.source.revision === marker.revision) this.#closedQueue.push(closed);
		}
	}

	/**
	 * The lesson step over the current session's armed task or a closed session's queued one (`retainCompletedTask`),
	 * run by the guardian between turns, or beside one for a closed session's task only.
	 */
	async #runLessonStep(orphanOnly: boolean): Promise<RetentionStatus> {
		if (this.#controller || this.#registration?.stepInFlight()) {
			if (this.#retention.phase !== "extracting")
				this.#retention = { ...EMPTY_RETENTION, phase: "pending", reason: "memory-in-flight" };
			this.#event("lesson-extraction-deferred", { reason: "memory-in-flight" });
			return this.#retention;
		}
		const work = this.#retentionWork(orphanOnly);
		if (!work?.infra.dataDir || !work.infra.cwd || !this.#registration) return this.#retention;
		const { infra, scope, source, orphan } = work;
		const timeoutMs = infra.settings().timeoutMs;
		let client: TaskMemoryModelClient | null;
		try {
			client = infra.client.getModelClient();
		} catch {
			client = null;
		}
		// A closed session's status is its own. This session's status, and the candidate
		// ids its scope end filters on, must never show ids from another session's bank.
		let status = this.#retention;
		const publish = (next: RetentionStatus): void => {
			status = next;
			if (!orphan) this.#retention = next;
		};
		if (!client || infra.client.backgroundEndpointBusy()) {
			publish({
				...EMPTY_RETENTION,
				phase: "pending",
				reason: client ? "endpoint-busy" : "no-client",
				revision: source.revision,
			});
			this.#event("lesson-extraction-deferred", { reason: status.reason, revision: source.revision });
			return status;
		}
		const controller = new AbortController();
		this.#controller = controller;
		this.#orphanJob = orphan !== null;
		const arms = this.#registration.sideArmCount();
		// A closed session's task is no longer the current session's content, so its
		// authority is its own: the job stays valid until another navigation replaces it.
		const guard = orphan ? () => this.#orphan === orphan : this.#registration.isContentCurrent();
		const isCurrent = () =>
			!this.#disposed &&
			this.#controller === controller &&
			!controller.signal.aborted &&
			guard() &&
			infra.settings().enabled;
		if (orphan) this.#event("lesson-retention-orphan", { sourceSessionId: scope.sessionId, revision: source.revision });
		publish({
			...EMPTY_RETENTION,
			phase: "extracting",
			attempts: (readRetention(retentionPath(infra.stateDir(), scope, source))?.attempts ?? 0) + 1,
			revision: source.revision,
		});
		try {
			const retained = await retainCompletedTask({
				stateDir: infra.stateDir(),
				dataDir: infra.dataDir?.() ?? "",
				cwd: infra.cwd?.() ?? "",
				scope,
				source,
				// The current session's bank belongs to the current session; an orphan writes nowhere it can be read.
				bank: orphan ? new TaskMemoryBank() : this.bank,
				client,
				maxTokens: Math.min(
					infra.settings().maxOutputTokens,
					infra.client.getModelMaxTokens(infra.settings().maxOutputTokens),
				),
				timeoutMs,
				signal: controller.signal,
				isCurrent,
				onProgress: (next) => {
					if (isCurrent()) publish(next);
				},
				keptLessons: () => this.keptLessons(),
				...(orphan ? {} : { onRetired: (memoryIds: ReadonlyArray<string>) => this.#feedback.retiredKept(memoryIds) }),
			});
			if (isCurrent() || orphan) publish(retained);
			if (retentionSettled(retained)) {
				// A settled review covers this task: history review need not pay for it again.
				// One settled without a model call reviewed nothing, so history keeps it.
				if (retained.reason !== NO_GROUNDING_EVIDENCE)
					recordReviewedHistoryCalls(infra.stateDir(), infra.cwd?.() ?? "", source.callIds ?? []);
				if (!orphan) this.#armsReviewed = { key: observationDigest(scope), count: arms };
				if (orphan && this.#orphan === orphan) this.#orphan = null;
			}
		} catch (error) {
			if (isCurrent() || orphan)
				publish({ ...EMPTY_RETENTION, phase: "pending", reason: "retention-error", revision: source.revision });
			if (observationTracing())
				traceObservation("retention-error", { error: error instanceof Error ? error.message : String(error) });
		} finally {
			if (this.#controller === controller) {
				this.#controller = null;
				this.#orphanJob = false;
			}
		}
		return status;
	}

	/** Hygiene is due once the store changed since the last pass, or an hour passed for the age rules' sake. */
	#hygieneDue(): boolean {
		const infra = this.#infrastructure;
		const dataDir = infra?.dataDir?.();
		if (!infra?.settings().enabled || !dataDir) return false;
		const last = this.#hygiene;
		if (last === null || performance.now() - last.at >= HYGIENE_INTERVAL_MS) return true;
		try {
			return readMemoryStoreSnapshot(dataDir).revision !== last.revision;
		} catch {
			return false;
		}
	}

	/** One hygiene pass (`consolidateMemory`) as the policy, journaled; a store failure waits for the next change. */
	async #runHygiene(): Promise<void> {
		const infra = this.#infrastructure;
		const dataDir = infra?.dataDir?.();
		if (!infra || !dataDir) return;
		try {
			// The decisions journal is the pass's record: every removal it makes is a journaled, undoable decision.
			await consolidateMemory(dataDir, { cwd: this.#cwd(infra) });
		} catch (error) {
			infra.diagnostic?.(`memory hygiene did not run: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			let revision: string | null = null;
			try {
				revision = readMemoryStoreSnapshot(dataDir).revision;
			} catch {
				// An unreadable store is retried on the hour.
			}
			this.#hygiene = { revision, at: performance.now() };
		}
	}

	/**
	 * The next cluster distillation may ask about in this idle period: at most `DISTILL_CALLS_PER_IDLE` calls between
	 * two turn ends, and each cluster revision once per process. Cached by store revision, so a guardian step costs a
	 * stat when nothing changed.
	 */
	#distillWork(): DistillCluster | null {
		const infra = this.#infrastructure;
		const dataDir = infra?.dataDir?.();
		if (!infra?.settings().enabled || !dataDir || this.#distillCalls >= DISTILL_CALLS_PER_IDLE) return null;
		try {
			const snapshot = readMemoryStoreSnapshot(dataDir);
			const cwd = this.#cwd(infra);
			const tombstones = readMemoryTombstones(dataDir);
			const key = `${snapshot.revision}\u0000${cwd}\u0000${tombstones.size}\u0000${this.#distillTried.size}`;
			if (this.#distillCandidate?.key !== key) {
				this.#distillCandidate = {
					key,
					cluster: nextDistillCluster(snapshot.records, {
						repository: canonicalMemoryRepositoryIdentity(cwd),
						now: new Date(),
						declined: declinedDistillSources(dataDir),
						skip: (cluster) => this.#distillTried.has(cluster) || tombstones.has(cluster),
					}),
				};
			}
			return this.#distillCandidate.cluster;
		} catch {
			return null; /* An unreadable store proposes nothing. */
		}
	}

	async #runDistill(): Promise<MemoryStepLaunchOutcome> {
		const infra = this.#infrastructure;
		const dataDir = infra?.dataDir?.();
		const cluster = this.#distillWork();
		if (!infra || !dataDir || cluster === null) return "none";
		let client: TaskMemoryModelClient | null;
		try {
			client = infra.client.getModelClient();
		} catch {
			client = null;
		}
		if (client === null) return "unavailable";
		if (infra.client.backgroundEndpointBusy()) return "yielded";
		const controller = new AbortController();
		this.#controller = controller;
		this.#distillCalls += 1;
		this.#distillTried.add(cluster.key);
		try {
			// The call is journaled with its purpose, and a proposal waits in the store for the review surfaces.
			await distillCluster(dataDir, cluster, client, {
				signal: controller.signal,
				timeoutMs: infra.settings().timeoutMs,
			});
			return "ran";
		} catch (error) {
			// Occupancy and the budget refused before any request left: the cluster and the call are not spent.
			if (
				error instanceof TaskMemoryEndpointBusyError ||
				error instanceof TaskMemoryEndpointPreemptedError ||
				error instanceof TaskMemoryBudgetSkipError
			) {
				this.#distillCalls -= 1;
				this.#distillTried.delete(cluster.key);
				return error instanceof TaskMemoryBudgetSkipError ? "skipped" : "yielded";
			}
			// A refused route parks model work until the next turn; a spent deadline leaves the idle period's other calls.
			const timedOut = controller.signal.aborted || (error instanceof Error && error.name === "TimeoutError");
			return timedOut ? "ran" : "unavailable";
		} finally {
			if (this.#controller === controller) this.#controller = null;
		}
	}

	recordRecall(ids: readonly string[]): void {
		this.#event("memory-recall-results", { count: ids.length, ids });
		for (const id of ids) this.#turnRecalled.add(id);
	}

	/** The record ids carried into the turn now ending, cleared by the read. */
	takeTurnRecalledMemory(): string[] {
		const ids = [...this.#turnRecalled];
		this.#turnRecalled.clear();
		return ids;
	}

	recordPromptSelection(selection: MemoryPromptSelection): void {
		this.#promptSelection = structuredClone(selection);
		// CLI-P53: what the section carried and withheld for this turn, and why, so delivery is read rather than inferred.
		try {
			const facts = memorySelectionFacts(selection);
			const journal = JSON.stringify(facts);
			if (journal !== this.#selectionJournal) {
				this.#selectionJournal = journal;
				this.#event("memory-section-selected", facts, true);
			}
		} catch {
			// The journal is inspection; it never changes what the prompt carries.
		}
		// The section is read as a session begins, under every delivery mode, so it fixes what later reminders may carry.
		const infra = this.#infrastructure;
		if (infra?.settings().enabled && infra.dataDir && this.#deliveryBaseline?.session !== infra.currentSession?.()?.id) {
			try {
				this.#sessionBaseline(this.#cwd(infra));
			} catch {
				// An unreadable store leaves the baseline to the first reminder.
			}
		}
	}

	/**
	 * Submission follows request admission and actual stream invocation; it does
	 * not certify model uptake. `framed` holds only the texts the host itself
	 * framed in that request (reminder blocks, tool-result notes), so a tool
	 * output that merely quotes a reminder, such as the agent reading its own
	 * ledger, never acknowledges one.
	 */
	recordSubmittedMemoryContext(framed: readonly string[], systemPrompt?: string): void {
		const selection = this.#promptSelection;
		// #423: the session prompt keeps the memory section it was compiled with,
		// and later records ride in a host-framed reminder, so a record counts as
		// submitted when its exact rendered text is in either place.
		const delivered = new Set(
			memorySectionBlocks(selection?.section ?? "")
				.filter((block) => systemPrompt?.includes(block.text) || framed.some((text) => text.includes(block.text)))
				.map((block) => block.id),
		);
		const recordIds =
			selection?.items.filter((item) => item.reason === "selected" && delivered.has(item.id)).map((item) => item.id) ?? [];
		for (const id of recordIds) this.#turnRecalled.add(id);
		const section = recordIds.length > 0 ? (selection?.section ?? "") : "";
		const at = new Date().toISOString();
		if (selection && section) this.#promptSelection = { ...selection, submittedAt: at };
		if (observationTracing())
			traceObservation("memory-section-submitted", {
				at,
				sessionId: this.#registration?.captureMemoryAuthority()?.scope.sessionId ?? null,
				turnId: selection?.turnId ?? null,
				text: section,
				recordIds,
			});
		// Lifecycle rows record a change, not every request that carried the same section again.
		const sectionKey = recordIds.length ? observationDigest([selection?.turnId ?? null, section, ...recordIds]) : null;
		if (sectionKey !== null && sectionKey !== this.#submittedSection)
			this.#event("memory-section-submitted", { ids: recordIds, count: recordIds.length });
		this.#submittedSection = sectionKey;
		// Reminders are acknowledged by their exact offered text inside the
		// admitted request, never by matching cited ids in arbitrary prose.
		const registration = this.#registration;
		if (!registration?.hasPendingOffers()) return;
		const submitted = registration.acknowledgeSubmission(framed.filter((text) => text.includes("Memory:")));
		for (const offer of submitted) for (const lesson of offer.lessons) this.#turnRecalled.add(lesson.id);
		if (submitted.length)
			this.#event("memory-reminders-submitted", {
				count: submitted.length,
				// Admitted reminder bytes, the cost a rules-tier surface is priced by (DESIGN 4.4, MD5).
				bytes: submitted.reduce((sum, offer) => sum + Buffer.byteLength(offer.content, "utf8"), 0),
				offers: submitted.map((offer) => ({
					id: offer.id,
					kind: offer.kind,
					tier: offer.tier,
					cited: offer.cited.map((cited) => cited.id),
					trigger: offer.trigger.reasons,
					lessons: offer.lessons.map((lesson) => ({
						id: lesson.id,
						approval: lesson.approval,
						appliesWhen: lesson.appliesWhen.length,
						avoidWhen: lesson.avoidWhen.length,
						evidence: lesson.evidenceRefs.length,
					})),
				})),
			});
	}

	#observationScope(): MemoryCommitScope | null {
		this.settingsChanged();
		if (!this.#enabled) return null;
		const scope = this.#registration?.captureMemoryAuthority()?.scope;
		const infra = this.#infrastructure;
		if (!scope || !infra || (infra.currentSession && infra.currentSession()?.id !== scope.sessionId)) return null;
		return scope;
	}

	#observationSource(): ObservationSource | null {
		const scope = this.#observationScope();
		const infra = this.#infrastructure;
		if (!scope || !infra || infra.sessionFlowRestricted?.(scope.sessionId)) return null;
		const source = infra.source();
		return source?.sessionId === scope.sessionId && source.branchAnchorTurnId === scope.branchAnchorTurnId
			? source
			: null;
	}

	recallObservations(query: string, remaining: { entries: number; tokens: number }) {
		if (!query.trim() || remaining.entries <= 0 || remaining.tokens <= 0) return [];
		const source = this.#observationSource();
		return source ? recallObservationEvidence(source, query, remaining, this.#evidence) : [];
	}

	offerCompaction(input: MemoryOfferInput) {
		const current = this.#observationSource();
		if (!current || !this.#registration) return null;
		const guard = this.#registration.isContentCurrent();
		// The closure checks its own issuance: cancellation, navigation, disabling
		// and any other invalidation clear the registry, and a cleared offer stays
		// invalid even if memory is enabled again in the same scope.
		let issuedId: string | null = null;
		const offer = buildObservationOffer(input, current, this.#evidence, () => {
			if (issuedId === null || !this.#issued.has(issuedId)) return false;
			const next = guard() ? this.#observationSource() : null;
			const live =
				next?.sessionId === current.sessionId &&
				next.branchAnchorTurnId === current.branchAnchorTurnId &&
				next.checkpoint?.id === current.checkpoint?.id &&
				next.checkpoint?.digest === current.checkpoint?.digest &&
				(next.units === current.units ||
					current.units.every((unit, i) => {
						const other = next.units[i];
						// Raw-only units have no content digest: only the frozen source snapshot can vouch for their bytes.
						return unit === other || (unit.messages.length > 0 && unit.digest === other?.digest);
					}));
			// Revocation is permanent: an offer seen invalid once never comes back.
			if (!live) this.#issued.delete(issuedId);
			return live;
		});
		if (!offer) {
			this.#lastReason = "no-eligible-gain";
			return null;
		}
		this.#lastReason = null;
		if (this.#issued.size >= 4) this.#issued.delete(this.#issued.keys().next().value ?? "");
		issuedId = offer.receipt.offerId;
		this.#issued.set(issuedId, { digest: observationDigest(offer.receipt) });
		return Object.freeze({
			...offer,
			// Choosing the offer is not using it: use is credited when the checkpoint carrying its receipt commits.
			onUse: (use: MemoryOfferUse) => {
				const issued = this.#issued.get(offer.receipt.offerId);
				if (issued) issued.use = use;
			},
			onOutcome: () => {
				this.#issued.delete(offer.receipt.offerId);
			},
		});
	}

	consume(commitId: string, receipt: MemoryConsumptionReceipt): void {
		const digest = observationDigest(receipt);
		const previous = this.#commits.get(commitId);
		if (previous !== undefined) {
			if (previous !== digest) this.#lastReason = "receipt-conflict";
			return;
		}
		const issued = this.#issued.get(receipt.offerId);
		if (issued?.digest !== digest) {
			this.#lastReason = "receipt-mismatch";
			return;
		}
		this.#recordConsumption(commitId, receipt, "checkpoint-committed");
		if (issued.use) {
			this.#lastUse = issued.use;
			this.#event("offer-used", { receipt, ...issued.use });
		}
	}
	#recordConsumption(commitId: string, receipt: MemoryConsumptionReceipt, event: MemoryObservationEvent): void {
		this.#commits.set(commitId, observationDigest(receipt));
		for (const batch of receipt.batches) this.#consumed.add(batch.id);
		this.#lastCommit = commitId;
		this.#lastReceipt = receipt.offerId;
		this.#issued.delete(receipt.offerId);
		this.#event(event, { commitId, receipt });
	}
	recoverConsumption(
		source: MemoryCommitScope,
		commits: readonly { commitId: string; receipt: MemoryConsumptionReceipt }[],
	): void {
		const scope = this.#registration?.captureMemoryAuthority()?.scope;
		if (!scope || scope.sessionId !== source.sessionId || scope.branchAnchorTurnId !== source.branchAnchorTurnId) return;
		for (const { commitId, receipt } of commits) {
			if (receipt.scope.sessionId !== source.sessionId || receipt.scope.branchAnchorTurnId !== source.branchAnchorTurnId)
				continue;
			const existing = this.#commits.get(commitId);
			if (existing && existing !== observationDigest(receipt)) {
				this.#lastReason = "receipt-conflict";
				continue;
			}
			if (!existing) this.#recordConsumption(commitId, receipt, "consumption-recovered");
		}
	}

	observationStatus(): ObservationStatus {
		const scope = this.#observationScope();
		return {
			enabled: this.#enabled,
			scope,
			offered: this.#issued.size,
			consumed: this.#consumed.size,
			sourceTokens: this.#lastUse?.originalInputTokens ?? 0,
			noteTokens: this.#lastUse?.substitutedInputTokens ?? 0,
			lastCommit: this.#lastCommit,
			lastReceipt: this.#lastReceipt,
			lastReason: this.#lastReason,
		};
	}
	#event(event: MemoryObservationEvent, facts: Record<string, unknown>, preBind = false): void {
		const { sessionId, ...structural } = facts;
		const owner =
			typeof sessionId === "string" ? sessionId : this.#registration?.captureMemoryAuthority()?.scope.sessionId;
		observationEvent(event, structural, owner ?? (preBind ? unboundTelemetrySession() : undefined));
	}
}

/** Retention reached a decision that another attempt would not change. */
function retentionSettled(
	status: { phase: RetentionStatus["phase"]; attempts: number; candidates?: readonly unknown[] } | null,
): boolean {
	return (
		status !== null &&
		(status.phase === "retained" ||
			status.phase === "abstained" ||
			status.phase === "gated" ||
			status.phase === "exhausted" ||
			(status.attempts >= 2 && !status.candidates?.length))
	);
}
