// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import type { ArtifactRead } from "../../contracts/artifacts.js";
import { ArtifactList, ArtifactPage } from "../../contracts/artifacts.js";
import { AsideAnswer, AsideCanceled, AsideDrafts } from "../../contracts/aside.js";
import {
	attachmentWeight,
	TURN_IMAGES_MAX_BASE64,
	type TurnFile,
	type TurnImage,
} from "../../contracts/attachments.js";
import {
	DecisionSuperseded,
	type DecisionSupersedeRequest,
	MemoryProposed,
	type MemoryProposeRequest,
	SessionBoard,
} from "../../contracts/board.js";
import { SessionTree } from "../../contracts/branches.js";
import {
	CollectivesDeltas,
	type CollectivesDeltasRequest,
	CollectivesFollowResult,
	CollectivesSnapshot,
} from "../../contracts/collectives.js";
import { ConnectionProbe, SessionConnections, SessionModels } from "../../contracts/connections.js";
import { WireContextLedger } from "../../contracts/context-ledger.js";
import { ContextOperationStatus } from "../../contracts/context-work.js";
import type { ElicitationSubmission } from "../../contracts/elicitation.js";
import { ExtensionReload, HubReload, SessionExtensions } from "../../contracts/extensions.js";
import {
	FleetPreview,
	type FleetPreviewRequest,
	type FleetRunRequest,
	FleetRunResult,
} from "../../contracts/fleet-run.js";
import { HandoffCanceled, HandoffCommitted, HandoffDraft } from "../../contracts/handoff.js";
import type { InterviewSubmission } from "../../contracts/interviews.js";
import type { PermissionDecision } from "../../contracts/permissions.js";
import { SnapshotList, SnapshotOutcome, SnapshotPlan } from "../../contracts/rewind.js";
import type { SetConfigOption } from "../../contracts/session-config.js";
import { applySessionDelta, boundedText, emptySession } from "../../contracts/session-projection.js";
import type { SessionDelta, SessionSnapshot } from "../../contracts/sessions.js";
import {
	CommandCatalog,
	type CommandRequest,
	CommandResult,
	type DispatchSteerRequest,
	DispatchSteerResult,
	InterruptResult,
	QueueCleared,
	type QueueEditRequest,
	QueueEditResult,
	QueueSnapshot,
	ShellOutcome,
	type ShellRequest,
	type SteerRequest,
	SteerResult,
} from "../../contracts/steering.js";
import { TelemetryQuota } from "../../contracts/telemetry.js";
import { SessionUsage } from "../../contracts/usage.js";
import type { AcpSafeSettingsPatch as SafeSettingsPatch } from "../../contracts/wire.js";
import {
	ACP_ARTIFACTS_LIST_METHOD,
	ACP_ARTIFACTS_READ_METHOD,
	ACP_ASIDE_ASK_METHOD,
	ACP_ASIDE_CANCEL_METHOD,
	ACP_ASIDE_DRAFT_METHOD,
	ACP_BOARD_METHOD,
	ACP_COLLECTIVES_DELTAS_METHOD,
	ACP_COLLECTIVES_FOLLOW_METHOD,
	ACP_COLLECTIVES_SNAPSHOT_METHOD,
	ACP_COMMANDS_INVOKE_METHOD,
	ACP_COMMANDS_LIST_METHOD,
	ACP_CONNECTION_MODEL_LIMIT,
	ACP_CONNECTIONS_LIST_METHOD,
	ACP_CONNECTIONS_PROBE_METHOD,
	ACP_CONTEXT_LEDGER_METHOD,
	ACP_CONTROL_META_KEY,
	ACP_DECISION_SUPERSEDE_METHOD,
	ACP_DISPATCH_STEER_METHOD,
	ACP_EXTENSIONS_LIST_METHOD,
	ACP_EXTENSIONS_RELOAD_METHOD,
	ACP_FLEET_PREVIEW_METHOD,
	ACP_FLEET_RUN_METHOD,
	ACP_HANDOFF_CANCEL_METHOD,
	ACP_HANDOFF_COMMIT_METHOD,
	ACP_HANDOFF_PREPARE_METHOD,
	ACP_HUB_RELOAD_METHOD,
	ACP_MEMORY_PROPOSE_METHOD,
	ACP_MODELS_LIST_METHOD,
	ACP_SESSION_CANCEL_METHOD,
	ACP_SESSION_FORK_METHOD,
	ACP_SESSION_INTERRUPT_METHOD,
	ACP_SESSION_LABEL_METHOD,
	ACP_SESSION_META_KEY,
	ACP_SESSION_QUEUE_CLEAR_METHOD,
	ACP_SESSION_QUEUE_METHOD,
	ACP_SESSION_STEER_METHOD,
	ACP_SESSION_SWITCH_TURN_METHOD,
	ACP_SESSION_TREE_METHOD,
	ACP_SETTINGS_GET_SAFE_METHOD,
	ACP_SETTINGS_PATCH_SAFE_METHOD,
	ACP_TRUNCATED_META_KEY,
	AcpConnectionList,
	AcpControlDecisionResultSchema,
	type AcpSessionControlLink,
	type AcpAutonomyLevelSchema as AutonomyLevel,
	AcpSafeSettings as SafeSettings,
} from "../../contracts/wire.js";
import { ACP_CONTEXT_STATUS_METHOD, DEFAULT_SETTINGS } from "../pancode/http-shims.js";
import { withLedgerDisplay } from "../services/context-display.js";
import type { EventHub } from "../services/event-hub.js";
import { AppProblem, projected } from "../services/problem.js";
import type { WorkspaceService } from "../services/workspaces.js";
import type { AppFiles } from "../state/files.js";
import type { Entry } from "./child-entry.js";
import { CANCEL_TIMEOUT_MS, crashNotice, STOP_FORCED, STOP_UNCONFIRMED } from "./child-lifecycle.js";
import { type ChildRow, ChildrenFile } from "./children-file.js";
import { type AcpClient, record } from "./client.js";
import type { PermissionTimers } from "./permissions.js";
import { projectSessionOverview } from "./session-overview.js";
import { control, unboundControl } from "./supervisor/control-children.js";
import { liveJobs } from "./supervisor/job-projection.js";
import { openSession } from "./supervisor/open-session.js";
import { prune, retire, retireDetached } from "./supervisor/retirement.js";
import { beginRebase, branching, resetTimeline, settleMove } from "./supervisor/timeline.js";
import { admit, begin, failTurn, finish, finishReplay, runningTurns, turnFailure } from "./supervisor/turn-slots.js";
import { sessionResultTelemetry } from "./telemetry.js";

/** A branch change reads and replays a whole session, which a long one makes slow. */
const BRANCH_TIMEOUT_MS = 60_000;
/** Four parallel drafts on a slow local connection plus a judgment; past this the round is treated as lost. */
const ASIDE_TIMEOUT_MS = 15 * 60_000;
/** The `/loop` flags this app's command form cannot submit as a single token. */
const LOOP_FLAGS_NOT_SUBMITTABLE = new Set(["--until", "--on-match", "--follow-up", "--command"]);
/** Longest a command reply may take; see invokeCommand. */
const COMMAND_TIMEOUT_MS = 10 * 60_000;
/** How long a task with no turn and no window showing it keeps its agent process. */
const PARK_AFTER_MS = 5 * 60_000;
/** The ownership row's place for an installation read, which has no recent workspace. */
const INSTALLATION_CONTROL = "installation";
/** The `interface.guiTurnCapacity` default comes from PanCode's settings schema; its `int(1, 16)` check bounds it (#66). */
const DEFAULT_TURN_CAPACITY = DEFAULT_SETTINGS.interface.guiTurnCapacity;
const MAX_TURN_CAPACITY = 16;
/** A value outside 1..16 or not a whole number keeps the default rather than unlimiting or stalling turns. */
function boundedTurnCapacity(value: unknown) {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_TURN_CAPACITY
		? value
		: DEFAULT_TURN_CAPACITY;
}

export class Supervisor {
	readonly children: ChildrenFile;
	readonly snapshots = new Map<string, SessionSnapshot>();
	readonly entries = new Map<string, Entry>();
	private readonly reapers = new Set<Promise<void>>();
	starting = 0;
	/** Entries whose turn waits for a slot, oldest first. */
	readonly waiting: Entry[] = [];
	/** Resumes in flight, so two windows showing one parked task start one child. */
	private readonly waking = new Map<string, Promise<void>>();
	/** Parked session ids, oldest first. */
	parked: string[] = [];
	/** The autonomy each parked task was at, so "Run without approvals" comes back with the task. */
	readonly parkedAutonomy = new Map<string, "default" | "yolo">();
	/** The highest revision any session here has published. A reloaded session starts above it. */
	floor = 0;
	private readonly opening = new Set<Promise<SessionSnapshot>>();
	readonly controls = new Set<Promise<void>>();
	readonly workspaceControls = new Set<AbortController>();
	readonly loading = new Set<string>();
	readonly configuring = new Set<string>();
	stopping = false;
	private readonly monitor: ReturnType<typeof setInterval>;
	private capacity: number;
	get turnCapacity() {
		return this.capacity;
	}
	/** A raised limit sends waiting turns at once; a lowered one lets running turns finish and holds new ones. */
	setTurnCapacity(value: number) {
		this.capacity = boundedTurnCapacity(value);
		admit(this);
	}
	/** Host control update invalidation hook, wired by the app to SessionControls. */
	onControlUpdate?: (sessionId: string, child: AcpClient, holder: AcpSessionControlLink | null) => void;
	/** Host child retirement hook so stale child links are purged on park/close/crash. */
	onControlChildRetired?: (sessionId: string, child: AcpClient) => void;
	/** Host child parked-wake hook so an unbound starter is released before the session becomes open. */
	onControlChildWoken?: (sessionId: string, workspaceId: string, child: AcpClient) => Promise<void>;
	constructor(
		readonly workspaces: WorkspaceService,
		files: AppFiles,
		readonly hub: EventHub,
		readonly env: NodeJS.ProcessEnv = process.env,
		/** Turns that may run at once across every session. Open sessions are not limited. */
		turnCapacity = DEFAULT_TURN_CAPACITY,
		readonly permissionTimers?: PermissionTimers,
		private readonly recover?: (
			cwd: string,
			sessionId: string,
			owner: { pid: number; birth: string | null },
		) => Promise<unknown>,
		private readonly parkAfterMs = PARK_AFTER_MS,
		private readonly cancelTimeoutMs = CANCEL_TIMEOUT_MS,
	) {
		this.capacity = boundedTurnCapacity(turnCapacity);
		this.children = new ChildrenFile(files);
		this.monitor = setInterval(() => {
			const now = performance.now();
			for (const entry of this.entries.values()) {
				if (entry.closing) continue;
				if (entry.client.transport.closed) {
					// The child ended without being asked. Its saved session is intact, so a task with
					// anything in it parks and resumes from there instead of leaving the workbench.
					entry.crashed = true;
					entry.parking = true;
					this.notice(entry, crashNotice(entry.stderrTail));
					retireDetached(this, entry);
				} else if (now - entry.activeAt >= this.parkAfterMs && this.resting(entry)) {
					entry.parking = true;
					retireDetached(this, entry);
				}
			}
		}, 200);
		this.monitor.unref();
	}
	/** Nothing runs in the child, nothing waits on it, and its ledger can be loaded again. */
	private resting(entry: Entry) {
		return (
			entry.bound &&
			!entry.parking &&
			!entry.closing &&
			entry.turnId === null &&
			!entry.contextCommand &&
			!this.snapshot(entry.id).contextWork?.active &&
			!entry.rebase &&
			!entry.drafting &&
			entry.queueEmpty === true &&
			entry.client.pending === 0 &&
			!liveJobs(this, entry.id) &&
			!entry.workers?.hasWork &&
			entry.client.capabilities.loadSession &&
			!this.configuring.has(entry.id) &&
			this.snapshots.get(entry.id)?.state === "open"
		);
	}
	/** The live projection, never handed outside this class: callers that only read a field must not pay for a clone. */
	snapshot(id: string) {
		const value = this.snapshots.get(id);
		if (!value) throw new AppProblem("not_found", "Session is not open in this server.");
		return value;
	}
	get(id: string) {
		return structuredClone(this.snapshot(id));
	}
	/** Returns the workspaceId of a held session without cloning its transcript. */
	workspaceIdFor(id: string): string {
		return this.snapshot(id).workspaceId;
	}
	/** Returns the live non-closing ACP child and workspaceId for an active owned session, or null when starting/parked/closed. */
	activeChild(id: string): { readonly client: AcpClient; readonly workspaceId: string } | null {
		const entry = this.entries.get(id);
		const snap = this.snapshots.get(id);
		if (!entry || entry.closing || !entry.bound || !snap || snap.state !== "open") return null;
		return { client: entry.client, workspaceId: snap.workspaceId };
	}
	/** Whether this server holds the session, open or not; a cold telemetry read of one it holds never 404s (#434). */
	knows(id: string): boolean {
		return this.snapshots.has(id);
	}
	list() {
		return [...this.snapshots.values()].map((value) => structuredClone(value));
	}
	/** Lists control facts without cloning transcripts, tool output, or permission request bodies. */
	overview() {
		return {
			host: hostname(),
			sessions: [...this.snapshots.values()].map((snapshot) => {
				const entry = this.entries.get(snapshot.id);
				const interview = entry?.interviews?.current();
				return projectSessionOverview(
					snapshot,
					interview?.questions.length ?? 0,
					interview?.requestedAt,
					entry?.workers?.summary(),
				);
			}),
		};
	}
	get hasOpenSessions() {
		return this.entries.size > 0;
	}
	get busy() {
		return (
			!!(
				this.starting ||
				this.opening.size ||
				this.controls.size ||
				this.loading.size ||
				this.configuring.size ||
				this.reapers.size
			) ||
			[...this.entries.values()].some(
				(entry) =>
					entry.turnId !== null ||
					!!entry.closing ||
					entry.client.pending > 0 ||
					!!this.snapshot(entry.id).contextWork?.active,
			)
		);
	}
	/** Resting, reloadable conversations survive restart; pending RPCs and unsaved work do not. */
	get restartSafe() {
		return !this.busy && [...this.entries.values()].every((entry) => this.resting(entry));
	}
	publish(event: SessionDelta) {
		const current = this.snapshots.get(event.payload.resource);
		if (!current) return;
		if (event.payload.revision > this.floor) this.floor = event.payload.revision;
		this.snapshots.set(current.id, applySessionDelta(current, event));
		this.hub.publish(event);
	}
	revision(id: string) {
		return this.snapshot(id).revision + 1;
	}
	state(id: string, state: SessionSnapshot["state"], recoveredOrphan = false) {
		if (state === "closed") {
			const existing = this.snapshots.get(id);
			if (existing) {
				this.snapshots.delete(id);
				this.snapshots.set(id, existing);
			}
		}
		this.publish({
			type: "session.changed",
			payload: { resource: id, revision: this.revision(id), state, recoveredOrphan },
		});
	}
	async reconcile() {
		for (const row of await this.children.rows()) {
			if (!this.children.orphan(row)) continue;
			if (row.control) {
				const job = this.children
					.reap(row)
					.then(() => undefined)
					.catch(() => {
						// A control child has no ledger; its ownership row alone remains for the next reconciliation.
					});
				this.reapers.add(job);
				void job.finally(() => this.reapers.delete(job));
				continue;
			}
			this.snapshots.set(row.sessionId, emptySession(row.sessionId, row.workspaceId));
			this.state(row.sessionId, "unknown", true);
			const job = this.children
				.reap(row)
				.then(async (result) => {
					if (result === "unknown" || result === "other-owner") return;
					// A mismatch against a real birth token means the child is gone; without one it proves nothing.
					const dead =
						result === "closed" || (result === "identity-mismatch" && !!row.birthToken && !row.birthToken.startsWith("pid-"));
					if (dead) await this.recoverLedger(row);
					this.state(row.sessionId, "closed", true);
				})
				.catch(() => {
					/* Retain unknown and its durable ownership row for the next reconciliation. */
				});
			this.reapers.add(job);
			void job.finally(() => this.reapers.delete(job));
		}
	}
	/**
	 * A child confirmed dead cannot close its own record, and ACP refuses an unended record as possibly open, so the
	 * session would be stuck for every interface except a terminal resume. Only this supervisor's own dead children
	 * reach here, which is the proof ACP lacks. That proof covers only a ledger the dead child itself held: a load
	 * the ledger's live owner refused leaves that owner's record alone (#420). Best effort: when it fails the record
	 * stays as it was.
	 */
	async recoverLedger(row: ChildRow) {
		if (!this.recover) return;
		try {
			await this.recover((await this.workspaces.get(row.workspaceId)).path, row.sessionId, {
				pid: row.pid,
				birth: row.birthToken,
			});
		} catch {
			// The workspace may have vanished or the ledger be unreadable; the record then keeps its terminal-resume path.
		}
	}
	/** `label` is a saved session's ledger name; the replayed transcript cannot restore it, so the snapshot starts with it. */
	async open(
		workspaceId: string,
		existingId?: string,
		label?: string,
		onCreated?: (child: {
			readonly sessionId: string;
			readonly workspaceId: string;
			readonly client: AcpClient;
		}) => Promise<void>,
	) {
		if (existingId && this.snapshots.get(existingId)?.state === "parked") {
			await this.wake(existingId);
			return this.get(existingId);
		}
		return this.track(openSession(this, workspaceId, existingId, false, label, onCreated));
	}
	private async track(pending: Promise<SessionSnapshot>) {
		this.opening.add(pending);
		try {
			return await pending;
		} finally {
			this.opening.delete(pending);
		}
	}
	/** Start a parked session's child again. Its transcript is the kept snapshot, so clients see only the state change. */
	private wake(id: string) {
		let job = this.waking.get(id);
		if (!job) {
			job = this.track(
				openSession(
					this,
					this.snapshot(id).workspaceId,
					id,
					true,
					undefined,
					async ({ sessionId, workspaceId, client }) => {
						await this.onControlChildWoken?.(sessionId, workspaceId, client);
					},
				),
			)
				.then(() => undefined)
				.finally(() => this.waking.delete(id));
			this.waking.set(id, job);
		}
		return job;
	}
	/**
	 * A window shows this session. That keeps its child from being parked, and brings a parked one back
	 * before answering, so the caller can treat the session as open.
	 */
	async view(id: string) {
		const entry = this.entries.get(id);
		if (entry?.parking) await entry.retired?.catch(() => undefined);
		else if (entry) {
			entry.activeAt = performance.now();
			if (entry.bound && this.resting(entry) && entry.client.capabilities.trustRefresh) {
				const telemetry = sessionResultTelemetry(
					await entry.client.request(entry.client.capabilities.trustRefresh, { sessionId: id }),
				);
				if (JSON.stringify(telemetry.trust) !== JSON.stringify(this.snapshot(id).telemetry?.trust) && this.resting(entry)) {
					entry.parking = true;
					retireDetached(this, entry);
					await entry.retired;
				}
			}
		}
		if (this.snapshot(id).state === "parked") await this.wake(id);
		return {};
	}
	startTurn(
		id: string,
		text: string,
		images: ReadonlyArray<TurnImage> = [],
		files: ReadonlyArray<TurnFile> = [],
		control?: { readonly linkId: string; readonly grantId: string },
	) {
		const entry = this.entries.get(id);
		if (!entry || entry.closing || this.snapshot(id).state !== "open")
			throw new AppProblem("conflict", "Session is not available for a turn.");
		if (entry.turnId) throw new AppProblem("conflict", "A turn is already running in this session.");
		if (this.configuring.has(id)) throw new AppProblem("conflict", "Session configuration is being changed.");
		if (entry.rebase) throw new AppProblem("conflict", "The conversation is moving to another branch.");
		if (entry.drafting) throw new AppProblem("conflict", "PanCode is drawing up a handoff for this conversation.");
		if (entry.contextCommand || this.snapshot(id).contextWork?.active)
			throw new AppProblem("conflict", "Context work is running in this session. Wait for it or stop it.");
		if (images.length > 0 && !entry.client.capabilities.images)
			throw new AppProblem("conflict", "This PanCode build does not accept images with a request.");
		if (files.length > 0 && !entry.client.capabilities.embeddedContext)
			throw new AppProblem("conflict", "This PanCode build does not accept files with a request.");
		if (attachmentWeight(images, files) > TURN_IMAGES_MAX_BASE64)
			throw new AppProblem(
				"validation",
				"Attachments exceed what one request can carry. Remove one or attach smaller ones.",
			);
		// Capture and verify the originating control grant BEFORE mutating entry state or publishing turn.started.
		const capturedControl = this.requireControl(entry, control);
		entry.replay = null;
		entry.activeAt = performance.now();
		// Past the limit the turn is recorded at once, so the request shows in the task, and sent when a slot frees.
		const queued = runningTurns(this) >= this.turnCapacity;
		const turnId = begin(this, entry, text, "live", randomUUID(), images.length, files.length, queued);
		const run = () =>
			entry.client
				.prompt(id, text, images, files, capturedControl)
				.then((result) => {
					if (entry.turnId === turnId)
						finish(this, entry, result.stopReason, result.usage, null, new Date().toISOString(), result.details);
				})
				.catch((error) => {
					if (entry.turnId === turnId) failTurn(this, entry, turnFailure(entry, error));
				});
		if (queued)
			entry.prompt = new Promise<void>((resolve) => {
				entry.queued = { admit: () => resolve(run()), drop: () => resolve() };
				this.waiting.push(entry);
			});
		else entry.prompt = run();
		return { turnId };
	}
	/** Keeps the task's newest 32 distinct notice texts. */
	notice(entry: Entry, value: string) {
		const text = boundedText(value, 16384).trim();
		const notices = this.snapshot(entry.id).telemetry?.notices ?? [];
		if (text && !notices.includes(text))
			this.publish({
				type: "session.telemetry",
				payload: {
					resource: entry.id,
					revision: this.revision(entry.id),
					telemetry: { notices: [...notices, text].slice(-32) },
				},
			});
	}
	active(id: string) {
		const entry = this.entries.get(id);
		if (!entry || entry.closing || this.snapshot(id).state !== "open")
			throw new AppProblem("conflict", "Session is not open in this server.");
		entry.activeAt = performance.now();
		return entry;
	}
	private requireControl(
		entry: Entry,
		control: { readonly linkId: string; readonly grantId: string } | undefined,
	): { readonly linkId: string; readonly grantId: string } | undefined {
		if (!entry.client.capabilities.control) return control;
		if (!control) {
			throw new AppProblem("conflict", "A current host control grant is required for this action.", undefined, undefined, {
				controlRefusal: true,
			});
		}
		return control;
	}
	private controlMeta(
		entry: Entry,
		control: { readonly linkId: string; readonly grantId: string } | undefined,
	): Record<string, unknown> {
		const required = this.requireControl(entry, control);
		return required !== undefined ? { _meta: { [ACP_CONTROL_META_KEY]: required } } : {};
	}
	interview(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.interviews)
			throw new AppProblem("conflict", "This runtime does not expose operator interviews over ACP.");
		return entry.interviews?.current() ?? null;
	}
	async answerInterview(
		id: string,
		roundId: string,
		submission: InterviewSubmission,
		control?: { readonly linkId: string; readonly grantId: string },
	) {
		const entry = this.active(id);
		if (!entry.client.capabilities.interviews || !entry.interviews)
			throw new AppProblem("conflict", "This runtime does not expose operator interviews over ACP.");
		const controlCap = entry.client.capabilities.control;
		if (!controlCap) {
			entry.interviews.answer(roundId, submission);
			return {};
		}
		const required = this.requireControl(entry, control);
		if (!required) {
			throw new AppProblem(
				"conflict",
				"A current host control grant is required to answer interviews.",
				undefined,
				undefined,
				{ controlRefusal: true },
			);
		}
		const attempt = entry.interviews.beginDirectAnswer(roundId, submission);
		let accepted = false;
		try {
			if (!attempt.interviewId) {
				throw new AppProblem("conflict", "This interview round does not carry a host interview identifier.");
			}
			const raw = await entry.client.request<unknown>(controlCap.answerInterview, {
				sessionId: id,
				interviewId: attempt.interviewId,
				linkId: required.linkId,
				grantId: required.grantId,
				...(attempt.result.cancelled ? { cancelled: true } : { answers: attempt.result.answers }),
			});
			const settled = projected(
				AcpControlDecisionResultSchema,
				raw,
				"upstream_acp",
				"PanCode returned an invalid host interview decision result.",
			);
			if (!settled.ok) {
				throw new AppProblem(
					"conflict",
					settled.reason,
					undefined,
					undefined,
					settled.code === "stale-request" ? {} : { controlRefusal: true },
				);
			}
			accepted = true;
			return {};
		} finally {
			entry.interviews.finishDirectAnswer(attempt, accepted);
		}
	}
	elicitation(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.elicitation)
			throw new AppProblem("conflict", "This runtime does not put MCP elicitations to the GUI.");
		return entry.elicitations?.current() ?? null;
	}
	async answerElicitation(
		id: string,
		promptId: string,
		submission: ElicitationSubmission,
		control?: { readonly linkId: string; readonly grantId: string },
	) {
		const entry = this.active(id);
		if (!entry.client.capabilities.elicitation || !entry.elicitations)
			throw new AppProblem("conflict", "This runtime does not put MCP elicitations to the GUI.");
		const controlCap = entry.client.capabilities.control;
		if (!controlCap) {
			entry.elicitations.answer(promptId, submission);
			return {};
		}
		if (!controlCap.answerElicitation) {
			throw new AppProblem(
				"unsupported",
				"Host-adjudicated MCP elicitation decisions are not supported by this PanCode runtime.",
			);
		}
		const required = this.requireControl(entry, control);
		if (!required) {
			throw new AppProblem(
				"conflict",
				"A current host control grant is required to decide MCP elicitations.",
				undefined,
				undefined,
				{ controlRefusal: true },
			);
		}
		const attempt = entry.elicitations.beginDirectAnswer(promptId, submission);
		let accepted = false;
		try {
			const raw = await entry.client.request<unknown>(controlCap.answerElicitation, {
				sessionId: id,
				elicitationId: attempt.elicitationId,
				linkId: required.linkId,
				grantId: required.grantId,
				response: attempt.result,
			});
			const settled = projected(
				AcpControlDecisionResultSchema,
				raw,
				"upstream_acp",
				"PanCode returned an invalid host elicitation decision result.",
			);
			if (!settled.ok) {
				throw new AppProblem(
					"conflict",
					settled.reason,
					undefined,
					undefined,
					settled.code === "stale-request" ? {} : { controlRefusal: true },
				);
			}
			accepted = true;
			return {};
		} finally {
			entry.elicitations.finishDirectAnswer(attempt, accepted);
		}
	}
	async decide(
		id: string,
		permissionId: string,
		decision: PermissionDecision,
		control?: { readonly linkId: string; readonly grantId: string },
	) {
		const entry = this.active(id);
		const permissions = entry.permissions;
		if (!permissions) throw new AppProblem("conflict", "This session has no approval waiting.");
		const controlCap = entry.client.capabilities.control;
		if (!controlCap) {
			permissions.decide(permissionId, decision);
			return {};
		}
		const required = this.requireControl(entry, control);
		if (!required) {
			throw new AppProblem(
				"conflict",
				"A current host control grant is required to decide approvals.",
				undefined,
				undefined,
				{ controlRefusal: true },
			);
		}
		const attempt = permissions.beginDirectDecision(permissionId, decision);
		let accepted = false;
		try {
			if (!attempt.hostRequestId) {
				throw new AppProblem("conflict", "This approval request does not carry a host request identifier.");
			}
			const raw = await entry.client.request<unknown>(controlCap.decidePermission, {
				sessionId: id,
				requestId: attempt.hostRequestId,
				optionId: attempt.optionId,
				linkId: required.linkId,
				grantId: required.grantId,
			});
			const settled = projected(
				AcpControlDecisionResultSchema,
				raw,
				"upstream_acp",
				"PanCode returned an invalid host approval decision result.",
			);
			if (!settled.ok) {
				throw new AppProblem(
					"conflict",
					settled.reason,
					undefined,
					undefined,
					settled.code === "stale-request" ? {} : { controlRefusal: true },
				);
			}
			accepted = true;
			return {};
		} finally {
			permissions.finishDirectDecision(attempt, accepted);
		}
	}
	async cancel(id: string, turnId: string, control?: { readonly linkId: string; readonly grantId: string }) {
		const entry = this.active(id);
		const required = this.requireControl(entry, control);
		// Only the running turn can be stopped. Answering a stale id with success would tell the
		// operator a stop landed while the current turn runs on.
		if (entry.turnId !== turnId) {
			const ended = this.snapshot(id).turns.some((turn) => turn.id === turnId && turn.status !== "running");
			const another = entry.turnId !== null ? " Another turn is running now; stop that one instead." : "";
			throw new AppProblem(
				"conflict",
				`${ended ? "That turn already ended" : "That turn is not running in this session"}, so PanCode stopped nothing.${another}`,
			);
		}
		// A queued turn never reached the agent, so there is nothing to cancel there.
		if (entry.queued) finish(this, entry, "cancelled", null, null, new Date().toISOString());
		else if (entry.stopUnconfirmedAt !== undefined) {
			// The operator asked twice and the agent confirmed neither. The child goes, the saved session stays.
			failTurn(this, entry, new AppProblem("upstream_acp", STOP_FORCED));
			entry.parking = true;
			await retire(this, entry);
		} else await this.cancelEntry(entry, required);
		return {};
	}
	/** A stop the agent has not confirmed keeps the session: a busy agent answering late is normal. */
	async cancelEntry(entry: Entry, control?: { readonly linkId: string; readonly grantId: string }) {
		try {
			await entry.client.request(
				ACP_SESSION_CANCEL_METHOD,
				{
					sessionId: entry.id,
					...(control !== undefined ? { _meta: { [ACP_CONTROL_META_KEY]: control } } : {}),
				},
				this.cancelTimeoutMs,
			);
			entry.permissions?.cancel();
			entry.interviews?.cancel();
			entry.elicitations?.cancel();
		} catch (error) {
			if (error instanceof AppProblem && error.problem.code === "conflict") throw error;
			if (entry.turnId !== null) entry.stopUnconfirmedAt = performance.now();
			throw new AppProblem("upstream_acp", STOP_UNCONFIRMED);
		}
	}
	async projected<S extends TSchema>(
		id: string,
		method: string,
		params: unknown,
		schema: S,
		timeoutMs?: number,
	): Promise<Static<S>> {
		const raw = await this.active(id).client.request(method, params, timeoutMs);
		return projected(schema, raw, "upstream_acp", "PanCode returned an invalid control response.");
	}
	settings(id: string, patch?: SafeSettingsPatch) {
		return this.projected(
			id,
			patch ? ACP_SETTINGS_PATCH_SAFE_METHOD : ACP_SETTINGS_GET_SAFE_METHOD,
			patch ? { patch } : {},
			SafeSettings,
		);
	}
	async setConfig(id: string, body: SetConfigOption) {
		const entry = this.active(id);
		if (entry.turnId || this.configuring.has(id))
			throw new AppProblem("conflict", "Wait for the current turn or configuration change to finish.");
		const config = this.snapshot(id).config;
		const option = config?.options.find((row) => row.id === body.configId);
		if (!option) throw new AppProblem("conflict", "This PanCode build does not offer that conversation control.");
		if (Buffer.byteLength(body.value) > 256)
			throw new AppProblem("validation", "Choose a value PanCode reports for this conversation.");
		const listed = option.options.some((row) => row.value === body.value);
		this.configuring.add(id);
		try {
			if (!listed) {
				const connection =
					config?.options.find((row) => row.id === "connection")?.currentValue ?? config?.connection ?? null;
				const allowed =
					body.configId === "model" &&
					// The options carry at most this many models, so only a full list can be missing one.
					option.options.length >= ACP_CONNECTION_MODEL_LIMIT &&
					entry.client.capabilities.connections?.models === true &&
					(await this.models(id)).rows.some(
						(row) =>
							row.selectable &&
							row.model === body.value &&
							(connection !== null ? row.connection === connection : row.connectionActive),
					);
				if (!allowed) throw new AppProblem("validation", "Choose a value PanCode reports for this conversation.");
			}
			const next = await entry.client.setConfig(id, body);
			this.publish({ type: "session.configured", payload: { resource: id, revision: this.revision(id), config: next } });
			return next;
		} finally {
			this.configuring.delete(id);
		}
	}
	async connections(id: string) {
		const client = this.active(id).client;
		if (!client.capabilities.connections?.list)
			throw new AppProblem("unsupported", "This PanCode build does not expose connection inventory.");
		const raw = Value.Clean(AcpConnectionList, await client.request(ACP_CONNECTIONS_LIST_METHOD, {}));
		if (!Value.Check(AcpConnectionList, raw))
			throw new AppProblem("upstream_acp", "PanCode returned an invalid connection list.");
		const projected = Value.Clean(SessionConnections, {
			connections: raw.connections,
			truncated: record(raw._meta)[ACP_TRUNCATED_META_KEY] === true,
		});
		if (!Value.Check(SessionConnections, projected))
			throw new AppProblem("upstream_acp", "PanCode returned an invalid connection list.");
		return projected;
	}
	models(id: string) {
		if (!this.active(id).client.capabilities.connections?.models)
			throw new AppProblem("unsupported", "This PanCode build does not expose the model picker list.");
		return this.projected(id, ACP_MODELS_LIST_METHOD, {}, SessionModels);
	}
	probe(id: string, connectionId: string) {
		if (!this.active(id).client.capabilities.connections?.probe)
			throw new AppProblem("unsupported", "This PanCode build does not expose connection probes.");
		return this.projected(id, ACP_CONNECTIONS_PROBE_METHOD, { connectionId }, ConnectionProbe);
	}
	async autonomy(id: string, level?: Static<typeof AutonomyLevel>) {
		const autonomy = await this.active(id).client.autonomy(id, level);
		if (level !== undefined && this.snapshot(id).telemetry?.autonomy !== autonomy)
			this.publish({
				type: "session.telemetry",
				payload: { resource: id, revision: this.revision(id), telemetry: { autonomy } },
			});
		return autonomy;
	}
	capabilities(id: string) {
		return this.active(id).client.capabilities;
	}
	/**
	 * A namespaced method an older engine never announced is refused here rather
	 * than sent: an unknown method comes back as a JSON-RPC error that would be
	 * reported as an upstream fault, when the truth is that this peer does not
	 * have the feature.
	 */
	private steering(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.steering)
			throw new AppProblem("conflict", "This PanCode build does not expose mid-turn steering.");
		if (entry.queued)
			throw new AppProblem("conflict", "This turn is waiting for a slot. It can take a message once it starts.");
		return entry;
	}
	async steer(
		id: string,
		body: Static<typeof SteerRequest>,
		control?: { readonly linkId: string; readonly grantId: string },
	) {
		const entry = this.steering(id);
		const controlMeta = this.controlMeta(entry, control);
		const previous = entry.queueEmpty;
		const version = ++entry.queueVersion;
		entry.queueEmpty = null;
		const result = await this.projected(
			id,
			ACP_SESSION_STEER_METHOD,
			{
				sessionId: id,
				...body,
				...controlMeta,
			},
			SteerResult,
		);
		if (version === entry.queueVersion) entry.queueEmpty = result.accepted ? false : previous;
		return result;
	}
	async queue(id: string) {
		const entry = this.steering(id);
		const version = ++entry.queueVersion;
		entry.queueEmpty = null;
		const result = await this.projected(id, ACP_SESSION_QUEUE_METHOD, { sessionId: id }, QueueSnapshot);
		if (version === entry.queueVersion) entry.queueEmpty = result.steer.length + result.followUp.length === 0;
		return result;
	}
	async clearQueue(id: string, control?: { readonly linkId: string; readonly grantId: string }) {
		const entry = this.steering(id);
		const controlMeta = this.controlMeta(entry, control);
		const version = ++entry.queueVersion;
		entry.queueEmpty = null;
		const result = await this.projected(
			id,
			ACP_SESSION_QUEUE_CLEAR_METHOD,
			{ sessionId: id, ...controlMeta },
			QueueCleared,
		);
		if (version === entry.queueVersion) entry.queueEmpty = true;
		return result;
	}
	async editQueue(
		id: string,
		body: Static<typeof QueueEditRequest>,
		control?: { readonly linkId: string; readonly grantId: string },
	) {
		const entry = this.steering(id);
		const controlMeta = this.controlMeta(entry, control);
		const queue = entry.client.capabilities.queue;
		if (!queue?.ops.includes(body.op))
			throw new AppProblem("conflict", "This PanCode build cannot change one waiting message.");
		const version = ++entry.queueVersion;
		entry.queueEmpty = null;
		const result = await this.projected(id, queue.edit, { sessionId: id, ...body, ...controlMeta }, QueueEditResult);
		if (version === entry.queueVersion) entry.queueEmpty = result.entries.length === 0;
		return result;
	}
	/**
	 * The terminal's `!` line. The agent sends its tool frames outside any prompt, and a frame without
	 * a turn ends the child, so the line is recorded as a turn of its own: the frames land in it and
	 * Stop cancels it like any other.
	 */
	shell(id: string, body: Static<typeof ShellRequest>, control?: { readonly linkId: string; readonly grantId: string }) {
		const entry = this.entries.get(id);
		if (!entry || entry.closing || this.snapshot(id).state !== "open")
			throw new AppProblem("conflict", "Session is not available for a shell line.");
		const controlMeta = this.controlMeta(entry, control);
		const shell = entry.client.capabilities.shell;
		if (!shell) throw new AppProblem("conflict", "This PanCode build does not run shell lines from this window.");
		if (entry.turnId) throw new AppProblem("conflict", "A shell line runs between turns. Wait for this turn or stop it.");
		if (this.configuring.has(id)) throw new AppProblem("conflict", "Session configuration is being changed.");
		if (entry.rebase) throw new AppProblem("conflict", "The conversation is moving to another branch.");
		if (entry.drafting) throw new AppProblem("conflict", "PanCode is drawing up a handoff for this conversation.");
		const command = body.command.trim();
		const excludeFromContext = body.excludeFromContext === true;
		entry.replay = null;
		entry.activeAt = performance.now();
		const turnId = begin(this, entry, `${excludeFromContext ? "!!" : "!"}${command}`, "live");
		entry.prompt = entry.client
			.request<unknown>(
				shell.run,
				{
					sessionId: id,
					command,
					...(excludeFromContext ? { excludeFromContext } : {}),
					...controlMeta,
				},
				// The engine ends the line at its own limit; the margin is for the entry to land.
				shell.timeoutMs + 15_000,
			)
			.then((raw) => {
				if (entry.turnId !== turnId) return;
				const outcome = Value.Clean(ShellOutcome, structuredClone(raw));
				if (!Value.Check(ShellOutcome, outcome))
					throw new AppProblem("upstream_acp", "PanCode returned an invalid shell result.");
				const note = outcome.timedOut
					? `The line was stopped at its ${Math.round(shell.timeoutMs / 1000)} s limit.`
					: outcome.unlabeled
						? "The output was kept out of PanCode's context because its information-flow label could not be recorded."
						: null;
				if (note !== null)
					this.publish({
						type: "turn.tool",
						payload: {
							resource: entry.id,
							revision: this.revision(entry.id),
							item: {
								id: randomUUID(),
								turnId,
								sequence: 0,
								kind: "notice",
								toolKind: "transcript",
								text: note,
								status: "completed",
								origin: "live",
							},
						},
					});
				finish(this, entry, outcome.cancelled ? "cancelled" : "end_turn", null, null, new Date().toISOString());
			})
			.catch((error) => {
				if (entry.turnId === turnId) failTurn(this, entry, turnFailure(entry, error));
			});
		return { turnId };
	}
	interrupt(id: string, reason?: string, control?: { readonly linkId: string; readonly grantId: string }) {
		const entry = this.steering(id);
		const controlMeta = this.controlMeta(entry, control);
		return this.projected(
			id,
			ACP_SESSION_INTERRUPT_METHOD,
			{
				sessionId: id,
				...(reason ? { reason } : {}),
				...controlMeta,
			},
			InterruptResult,
		);
	}
	steerDispatchRun(
		id: string,
		body: Static<typeof DispatchSteerRequest>,
		control?: { readonly linkId: string; readonly grantId: string },
	) {
		const entry = this.steering(id);
		const controlMeta = this.controlMeta(entry, control);
		if (!entry.client.capabilities.steering?.dispatch)
			throw new AppProblem("conflict", "This PanCode build has no fleet to steer.");
		// `cancel` carries no operator text and the engine refuses one, so the
		// message is dropped here rather than sent to be refused.
		const { runId, action, message } = body;
		return this.projected(
			id,
			ACP_DISPATCH_STEER_METHOD,
			{
				sessionId: id,
				runId,
				action,
				...(action === "guide" && message ? { message } : {}),
				...controlMeta,
			},
			DispatchSteerResult,
		);
	}
	board(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.board)
			throw new AppProblem("conflict", "This PanCode build does not report tasks and decisions.");
		return this.projected(id, ACP_BOARD_METHOD, { sessionId: id }, SessionBoard);
	}
	tree(id: string) {
		branching(this, id);
		return this.projected(id, ACP_SESSION_TREE_METHOD, { sessionId: id }, SessionTree);
	}
	async switchTurn(id: string, turnId: string) {
		const entry = beginRebase(this, id, { mode: "switch", reset: false });
		try {
			const result = record(
				await entry.client.request(ACP_SESSION_SWITCH_TURN_METHOD, { sessionId: id, turnId }, BRANCH_TIMEOUT_MS),
			);
			if (result.leafId !== turnId) throw new AppProblem("upstream_acp", "PanCode moved to a different turn.");
			if (entry.rebase?.mode === "switch" && !entry.rebase.reset) resetTimeline(this, entry);
			if (entry.replay !== null && entry.turnId) finishReplay(this, entry);
			return { leafId: turnId, replayedTurns: this.snapshot(id).turns.length };
		} finally {
			delete entry.rebase;
		}
	}
	async fork(id: string, turnId: string) {
		const entry = beginRebase(this, id, { mode: "move", moved: false });
		try {
			const result = record(
				await entry.client.request(ACP_SESSION_FORK_METHOD, { sessionId: id, turnId }, BRANCH_TIMEOUT_MS),
			);
			const forkedId = await settleMove(this, entry, id, result);
			const sessionMeta = record(record(result._meta)[ACP_SESSION_META_KEY]);
			return {
				sessionId: forkedId,
				parentSessionId: id,
				parentTurnId: turnId,
				replayed: sessionMeta.replayFailed !== true,
			};
		} finally {
			delete entry.rebase;
		}
	}
	artifacts(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.artifacts)
			throw new AppProblem("conflict", "This PanCode build does not expose session artifacts.");
		return this.projected(id, ACP_ARTIFACTS_LIST_METHOD, { sessionId: id }, ArtifactList, BRANCH_TIMEOUT_MS);
	}
	artifact(id: string, body: Static<typeof ArtifactRead>) {
		const entry = this.active(id);
		if (!entry.client.capabilities.artifacts)
			throw new AppProblem("conflict", "This PanCode build does not expose session artifacts.");
		return this.projected(id, ACP_ARTIFACTS_READ_METHOD, { sessionId: id, ...body }, ArtifactPage, BRANCH_TIMEOUT_MS);
	}
	async usage(id: string) {
		const methods = this.active(id).client.capabilities.telemetry?.methods;
		if (!methods?.session || !methods.cost || !methods.quota)
			throw new AppProblem("conflict", "This PanCode build does not report telemetry.");
		const [session, cost, telemetryQuota] = await Promise.all([
			this.projected(
				id,
				methods.session,
				{ sessionId: id },
				SessionUsage.properties.telemetry.properties.session,
				BRANCH_TIMEOUT_MS,
			),
			this.projected(
				id,
				methods.cost,
				{ sessionId: id, groupBy: "model" },
				SessionUsage.properties.telemetry.properties.cost,
				BRANCH_TIMEOUT_MS,
			),
			this.projected(id, methods.quota, {}, TelemetryQuota, BRANCH_TIMEOUT_MS),
		]);
		return { telemetry: { session, cost }, telemetryQuota };
	}
	private asiding(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.aside)
			throw new AppProblem("conflict", "This PanCode build cannot answer beside the conversation.");
		return entry;
	}
	// A round beside the conversation reads the history and bills a model; it waits as long as a turn might.
	askAside(id: string, question: string) {
		this.asiding(id);
		return this.projected(id, ACP_ASIDE_ASK_METHOD, { sessionId: id, question }, AsideAnswer, ASIDE_TIMEOUT_MS);
	}
	draftAside(id: string, body: { request: string; count: number }) {
		this.asiding(id);
		return this.projected(id, ACP_ASIDE_DRAFT_METHOD, { sessionId: id, ...body }, AsideDrafts, ASIDE_TIMEOUT_MS);
	}
	cancelAside(id: string) {
		this.asiding(id);
		return this.projected(id, ACP_ASIDE_CANCEL_METHOD, { sessionId: id }, AsideCanceled);
	}
	private extending(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.extensions)
			throw new AppProblem("conflict", "This PanCode build does not report its extensions.");
		return entry;
	}
	extensions(id: string) {
		this.extending(id);
		return this.projected(id, ACP_EXTENSIONS_LIST_METHOD, { sessionId: id }, SessionExtensions);
	}
	reloadExtensions(id: string) {
		const entry = this.extending(id);
		if (entry.turnId)
			throw new AppProblem("conflict", "Wait for the current turn to finish before reloading extensions.");
		return this.projected(id, ACP_EXTENSIONS_RELOAD_METHOD, { sessionId: id }, ExtensionReload, BRANCH_TIMEOUT_MS);
	}
	/**
	 * Ask every open conversation of a workspace to reload its packs after a change was applied.
	 * Refreshed only when each one did; a conversation that is mid-turn, too old to reload, or whose
	 * reload failed makes the whole refresh failed, with the count and the first reason.
	 */
	/** `null` reaches every open conversation: a user-scope change applies in every project. */
	async reloadHub(workspaceId: string | null) {
		const open = [...this.entries.values()].filter(
			(entry) =>
				entry.bound &&
				!entry.closing &&
				this.snapshots.get(entry.id)?.state === "open" &&
				(workspaceId === null || this.snapshots.get(entry.id)?.workspaceId === workspaceId),
		);
		if (open.length === 0)
			return {
				status: "not-applicable" as const,
				reason: `No conversation is open${workspaceId === null ? "" : " in this project"}; new conversations read the change when they start.`,
			};
		const outcomes = await Promise.all(
			open.map(
				async (entry): Promise<{ ok: true; generation: number; changed: boolean } | { ok: false; error: string }> => {
					if (!entry.client.capabilities.hub)
						return { ok: false, error: "an open conversation cannot reload its packs; close and reopen it" };
					if (entry.turnId)
						return { ok: false, error: "an open conversation is running a turn; reload it when the turn ends" };
					try {
						const result = await this.projected(
							entry.id,
							ACP_HUB_RELOAD_METHOD,
							{ sessionId: entry.id },
							HubReload,
							BRANCH_TIMEOUT_MS,
						);
						return result.status === "refreshed"
							? { ok: true, generation: result.generation, changed: result.changed }
							: { ok: false, error: result.error };
					} catch (error) {
						return { ok: false, error: error instanceof Error ? error.message : String(error) };
					}
				},
			),
		);
		const failures = outcomes.filter((outcome) => !outcome.ok);
		if (failures.length > 0)
			return {
				status: "failed" as const,
				sessions: open.length,
				failedSessions: failures.length,
				error: failures[0] && !failures[0].ok ? failures[0].error.slice(0, 1000) : "reload failed",
			};
		const reloaded = outcomes.filter((outcome) => outcome.ok);
		return {
			status: "refreshed" as const,
			sessions: open.length,
			generation: Math.max(...reloaded.map((outcome) => (outcome.ok ? outcome.generation : 0))),
			changed: reloaded.some((outcome) => outcome.ok && outcome.changed),
		};
	}
	async contextLedger(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.context)
			throw new AppProblem("conflict", "This PanCode build does not report its context window.");
		return withLedgerDisplay(await this.projected(id, ACP_CONTEXT_LEDGER_METHOD, { sessionId: id }, WireContextLedger));
	}
	async contextStatus(id: string) {
		const entry = this.active(id);
		if (entry.client.capabilities.context?.status !== ACP_CONTEXT_STATUS_METHOD)
			throw new AppProblem("unsupported", "This PanCode build does not report context operations.");
		const before = this.snapshot(id).contextWork;
		const status = await this.projected(id, ACP_CONTEXT_STATUS_METHOD, { sessionId: id }, ContextOperationStatus);
		if (status.active && !status.active.operation)
			throw new AppProblem("upstream_acp", "ACP context status has no operation identity.");
		for (const operation of [status.active?.operation, status.latest])
			if (operation && (operation.sessionId !== id || operation.cwd !== entry.cwd))
				throw new AppProblem("upstream_acp", "ACP context status identifies another session or workspace.");
		if (this.entries.get(id) === entry && this.snapshot(id).contextWork === before)
			this.publish({ type: "context.status", payload: { resource: id, revision: this.revision(id), status } });
		return this.snapshot(id).contextWork ?? status;
	}
	async cancelContext(id: string, operationId: string) {
		const entry = this.active(id);
		const operation = this.snapshot(id).contextWork?.active?.operation;
		if (!operation || operation.id !== operationId)
			throw new AppProblem("conflict", "That context operation is no longer active.");
		const response = (await entry.client.request(
			ACP_SESSION_CANCEL_METHOD,
			{
				sessionId: entry.id,
				_meta: { "pancode/context": { operationId } },
			},
			2000,
		)) as { _meta?: { "pancode/context"?: { operationId?: unknown; cancelled?: unknown } } };
		const acknowledgement = response?._meta?.["pancode/context"];
		if (acknowledgement?.operationId !== operationId || acknowledgement.cancelled !== true)
			throw new AppProblem("conflict", "That context operation is no longer active.");
		return {};
	}
	private fleeting(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.fleet)
			throw new AppProblem("conflict", "This PanCode build cannot preview or start a playbook.");
		return entry;
	}
	fleetPreview(id: string, body: Static<typeof FleetPreviewRequest>) {
		this.fleeting(id);
		// Compiling reads the playbook, the agents and every route; a large fleet is not instant.
		return this.projected(id, ACP_FLEET_PREVIEW_METHOD, { sessionId: id, ...body }, FleetPreview, BRANCH_TIMEOUT_MS);
	}
	fleetRun(id: string, body: Static<typeof FleetRunRequest>) {
		const entry = this.fleeting(id);
		if (entry.turnId || entry.rebase || entry.drafting)
			throw new AppProblem("conflict", "Wait for the current turn to finish before starting a fleet run.");
		return this.projected(id, ACP_FLEET_RUN_METHOD, { sessionId: id, ...body }, FleetRunResult, BRANCH_TIMEOUT_MS);
	}
	hasActiveCollectives(id: string): boolean {
		const entry = this.entries.get(id);
		return Boolean(entry?.bound && entry.client.capabilities.collectives);
	}
	collectivesSnapshot(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.collectives)
			throw new AppProblem("conflict", "This PanCode build does not report collectives.");
		return this.projected(id, ACP_COLLECTIVES_SNAPSHOT_METHOD, { sessionId: id }, CollectivesSnapshot, BRANCH_TIMEOUT_MS);
	}
	collectivesDeltas(id: string, body: CollectivesDeltasRequest) {
		const entry = this.active(id);
		if (!entry.client.capabilities.collectives)
			throw new AppProblem("conflict", "This PanCode build does not report collectives.");
		return this.projected(
			id,
			ACP_COLLECTIVES_DELTAS_METHOD,
			{ sessionId: id, cursor: body.cursor, ...(body.maxBytes !== undefined ? { maxBytes: body.maxBytes } : {}) },
			CollectivesDeltas,
			BRANCH_TIMEOUT_MS,
		);
	}
	followCollectives(id: string, follow = true) {
		const entry = this.active(id);
		if (!entry.client.capabilities.collectives)
			throw new AppProblem("conflict", "This PanCode build does not report collectives.");
		return this.projected(
			id,
			ACP_COLLECTIVES_FOLLOW_METHOD,
			{ sessionId: id, follow },
			CollectivesFollowResult,
			BRANCH_TIMEOUT_MS,
		);
	}
	private handing(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.handoff)
			throw new AppProblem("conflict", "This PanCode build cannot hand a conversation off.");
		return entry;
	}
	async prepareHandoff(id: string, goal: string) {
		const entry = this.handing(id);
		if (entry.turnId || entry.rebase || entry.drafting || this.configuring.has(id))
			throw new AppProblem("conflict", "Wait for the current turn to finish before drawing up a handoff.");
		entry.drafting = true;
		try {
			// The extraction is a model round with one repair, as long as a command's.
			return await this.projected(
				id,
				ACP_HANDOFF_PREPARE_METHOD,
				{ sessionId: id, goal },
				HandoffDraft,
				COMMAND_TIMEOUT_MS,
			);
		} finally {
			delete entry.drafting;
		}
	}
	async commitHandoff(id: string, handoffId: string, document: string) {
		const entry = this.handing(id);
		beginRebase(this, id, { mode: "move", moved: false });
		try {
			const raw = record(
				await entry.client.request(ACP_HANDOFF_COMMIT_METHOD, { sessionId: id, handoffId, document }, BRANCH_TIMEOUT_MS),
			);
			if (raw.status === "committed") await settleMove(this, entry, id, raw);
			const value = Value.Clean(HandoffCommitted, raw);
			if (!Value.Check(HandoffCommitted, value))
				throw new AppProblem("upstream_acp", "PanCode returned an invalid handoff result.");
			return value;
		} finally {
			delete entry.rebase;
		}
	}
	cancelHandoff(id: string, handoffId: string) {
		this.handing(id);
		return this.projected(id, ACP_HANDOFF_CANCEL_METHOD, { sessionId: id, handoffId }, HandoffCanceled);
	}
	private boardWrites(id: string, method: "supersede" | "proposeMemory") {
		const entry = this.active(id);
		if (!entry.client.capabilities.board?.[method])
			throw new AppProblem("conflict", "This PanCode build cannot change decisions or memory from here.");
		return entry;
	}
	supersedeDecision(id: string, body: Static<typeof DecisionSupersedeRequest>) {
		const entry = this.boardWrites(id, "supersede");
		if (entry.turnId || entry.rebase || entry.drafting)
			throw new AppProblem("conflict", "Wait for the current turn to finish before revising a decision.");
		return this.projected(id, ACP_DECISION_SUPERSEDE_METHOD, { sessionId: id, ...body }, DecisionSuperseded);
	}
	proposeMemory(id: string, body: Static<typeof MemoryProposeRequest>) {
		this.boardWrites(id, "proposeMemory");
		return this.projected(id, ACP_MEMORY_PROPOSE_METHOD, { sessionId: id, ...body }, MemoryProposed);
	}
	async commands(id: string) {
		const entry = this.active(id);
		if (!entry.client.capabilities.commands)
			throw new AppProblem("conflict", "This PanCode build exposes no operator commands.");
		const catalog = await this.projected(id, ACP_COMMANDS_LIST_METHOD, {}, CommandCatalog);
		// The command form submits single-token flags and one text field. A predicate, a program and its
		// arguments, or a follow-up task need more than that, so they are not offered rather than offered and refused.
		return {
			...catalog,
			commands: catalog.commands.map((row) =>
				row.name === "loop"
					? {
							...row,
							summary: "Run a bounded recurring main-context task, or list and control its jobs",
							usage: "/loop <every> [--count <runs>] [--for <duration>] [--timeout <duration>] <task>",
							args: {
								...row.args,
								...(row.args.flags !== undefined
									? { flags: row.args.flags.filter((flag) => !LOOP_FLAGS_NOT_SUBMITTABLE.has(flag.name)) }
									: {}),
							},
						}
					: row,
			),
		};
	}
	async invokeCommand(
		id: string,
		body: Static<typeof CommandRequest>,
		control?: { readonly linkId: string; readonly grantId: string },
	) {
		const entry = this.active(id);
		const controlMeta = this.controlMeta(entry, control);
		if (!entry.client.capabilities.commands)
			throw new AppProblem("conflict", "This PanCode build exposes no operator commands.");
		const catalog = await this.commands(id);
		const command = catalog.commands.find((row) => row.name === body.command);
		// A command, or one of its subcommands, whose work belongs to a conversation turn is sent as one.
		const subcommand = body.argv?.[0];
		if (
			// `/loop` submits nothing now: its turns come later through `job.changed`, and stopping one must work mid-turn.
			(command?.injectsUserTurn && body.command !== "loop" && (body.command !== "tasks" || subcommand === "hand")) ||
			command?.promptTurn ||
			(subcommand !== undefined && command?.promptTurnSubcommands?.includes(subcommand))
		) {
			if (entry.client.capabilities.commands.promptTurns !== true)
				throw new AppProblem(
					"conflict",
					"This PanCode build cannot show a command's injected turn. Update it before sending this command.",
				);
			const argv = body.argv ?? [];
			if (argv.some((arg) => /[\r\n]/u.test(arg)))
				throw new AppProblem("validation", "Command arguments cannot contain line breaks.");
			const { turnId } = this.startTurn(id, `/${body.command}${argv.length ? ` ${argv.join(" ")}` : ""}`, [], [], control);
			await entry.prompt;
			const turn = this.snapshot(id).turns.find((row) => row.id === turnId);
			return {
				level:
					turn?.status === "failed"
						? ("error" as const)
						: turn?.status === "cancelled"
							? ("warn" as const)
							: ("info" as const),
				lines: [
					turn?.status === "failed"
						? "The command's turn failed. See the conversation for its recorded outcome."
						: turn?.status === "cancelled"
							? "The command's turn was stopped. Its activity is recorded in the conversation."
							: "The command's turn finished. Its response is recorded in the conversation.",
				],
			};
		}
		const contextCommand = body.command === "context" || body.command === "compact";
		if (contextCommand && (entry.contextCommand || entry.turnId !== null || this.snapshot(id).contextWork?.active))
			throw new AppProblem("conflict", "Context work runs between turns. Wait for the current work to finish.");
		const request = this.projected(
			id,
			ACP_COMMANDS_INVOKE_METHOD,
			{ sessionId: id, command: body.command, ...(body.argv ? { argv: body.argv } : {}), ...controlMeta },
			CommandResult,
			COMMAND_TIMEOUT_MS,
		);
		if (contextCommand) entry.contextCommand = request;
		try {
			return await request;
		} finally {
			if (contextCommand) delete entry.contextCommand;
		}
	}
	/** Workspace reads use an unbound peer so listing never creates or resumes a ledger. */
	workspaceControl<T>(
		workspaceId: string,
		read: (client: AcpClient, cwd: string) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		return unboundControl(
			this,
			async () => ({ id: workspaceId, path: (await this.workspaces.get(workspaceId)).path }),
			read,
			signal,
		);
	}
	/** The same unbound read for user-level state, run where no project layer applies. */
	installationControl<T>(read: (client: AcpClient, cwd: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
		return unboundControl(
			this,
			async () => ({ id: INSTALLATION_CONTROL, path: await this.workspaces.installationPath() }),
			read,
			signal,
		);
	}
	async ledgerCommand(workspaceId: string, id: string, action: "label" | "delete", label?: string) {
		if (label !== undefined && Buffer.byteLength(label) > 256)
			throw new AppProblem("validation", "Session label exceeds 256 UTF-8 bytes.");
		const entry = this.entries.get(id);
		const params = { sessionId: id, ...(label === undefined ? {} : { label }) };
		const method = action === "delete" ? "session/delete" : ACP_SESSION_LABEL_METHOD;
		if (entry) {
			if (action === "delete" || entry.closing) throw new AppProblem("conflict", "Close the session before deleting it.");
			await entry.client.request(method, params);
		} else {
			const job = control(this, workspaceId, id, method, params);
			this.controls.add(job);
			try {
				await job;
			} finally {
				this.controls.delete(job);
			}
		}
		if (action === "delete") this.snapshots.delete(id);
		else if (this.snapshots.has(id))
			this.publish({
				type: "session.labelled",
				payload: { resource: id, revision: this.revision(id), label: label || null },
			});
		return {};
	}
	async close(id: string) {
		const entry = this.entries.get(id);
		if (entry) {
			// An explicit close wins over a parking already under way.
			entry.parking = false;
			await retire(this, entry);
		} else if (this.snapshots.get(id)?.state === "parked") {
			this.state(id, "closed");
			prune(this);
		}
		return this.get(id);
	}
	async shutdown() {
		this.stopping = true;
		for (const controller of this.workspaceControls) controller.abort();
		clearInterval(this.monitor);
		await Promise.allSettled(this.opening);
		await Promise.allSettled(this.controls);
		await Promise.allSettled([...this.entries.values()].map((entry) => retire(this, entry)));
		await Promise.all(this.reapers);
	}
	/** The workspace snapshots the engine took for this task, newest first: the terminal's /rewind list. */
	snapshotList(id: string) {
		const { methods } = this.snapshotting(id);
		return this.projected(id, methods.list, { sessionId: id }, SnapshotList);
	}
	snapshotPreview(id: string, n: number) {
		const { methods } = this.snapshotting(id);
		return this.projected(id, methods.preview, { sessionId: id, n }, SnapshotPlan);
	}
	/** Restoring changes files a running turn may be reading, so it waits for the turn as the engine does. */
	snapshotRestore(id: string, n: number) {
		const { entry, methods } = this.snapshotting(id);
		if (entry.turnId || entry.rebase || entry.contextCommand || this.configuring.has(id))
			throw new AppProblem(
				"conflict",
				"Panos is working, so nothing restores now. Wait for the turn to finish, or stop it.",
			);
		return this.projected(id, methods.restore, { sessionId: id, n }, SnapshotOutcome, BRANCH_TIMEOUT_MS);
	}
	private snapshotting(id: string) {
		const entry = this.active(id);
		const methods = entry.client.capabilities.snapshots;
		if (!methods) throw new AppProblem("conflict", "File snapshots are not available for this session.");
		return { entry, methods };
	}
}
