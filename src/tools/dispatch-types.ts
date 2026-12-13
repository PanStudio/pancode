// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { RouteLayer } from "../core/routes.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { AgentAutomationAuthority, AgentSpec } from "../domains/agents/spec.js";
import type { WorkerContextSnapshot } from "../domains/context/worker/contract.js";
import type { DispatchContract, DispatchRequest, DispatchSelectRule } from "../domains/dispatch/contract.js";
import type { AgentRoleFactsResolver } from "../domains/dispatch/execution-role.js";
import type { DecisionLedgerEntry } from "../domains/session/entries.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import type { BodyOf } from "../lib/worker-wire/agentives.js";
import type {
	CandidateWorktree,
	CompeteGroupOwnership,
	cleanupCompeteGroup,
	mergeWinnerBranch,
} from "./compete-worktrees.js";
import type { DispatchRejectedTask } from "./dispatch-arguments.js";
import type { DispatchBackgroundRegistry } from "./dispatch-background.js";
import type { DispatchPlanView, ResolvedDispatchPlanArtifact } from "./dispatch-plan.js";
import type { DispatchPlaybookPort, PlaybookExecutionSnapshot } from "./dispatch-playbook.js";
import type { DispatchRunEventRegistry } from "./dispatch-run-events.js";
import type { DispatchSchemaComposition } from "./dispatch-schema.js";
import type { ToolRegistry } from "./registry/contract.js";
import type { measureDeclaredCheck } from "./verify/measure.js";

export type DispatchMode = "parallel" | "sequential" | "pipeline" | "compete" | "council";

interface DispatchCouncilMember {
	label: string;
	route?: string | ReadonlyArray<string>;
	color?: string;
	/** Agent recipe id this member runs as; absent seats the council's agent. */
	agent?: string;
}

export interface DispatchCouncilSettings {
	members: DispatchCouncilMember[];
	synthesis: "none" | "judge" | "vote";
	rounds: number;
	/** Per-member deadline; a member past it is ended and the council returns partial. */
	memberDeadlineMs?: number;
	judge?: DispatchCompeteSettings["judge"];
	resolvedTasks?: ReadonlyArray<ResolvedDispatchPlanArtifact["tasks"][number]>;
	/** Seats admission found down; they sit as failed seats and are never dispatched. */
	downSeats?: ReadonlyArray<{ label: string; reason: string }>;
}

export interface DispatchReviewSettings {
	reviewer?: string;
	maxCycles: number;
	route?: string | ReadonlyArray<string>;
	host?: string;
	hosts?: ReadonlyArray<string>;
	/** Immutable per-cycle builder/reviewer pins expanded by plan admission. */
	resolvedTasks?: ReadonlyArray<ResolvedDispatchPlanArtifact["tasks"][number]>;
}

export interface DispatchCompeteSettings {
	candidates: number;
	/** Members per compete candidate team (1..4); omitted means 1 (single-worker candidate). */
	team?: number;
	/** Per-candidate route pins in candidate order, when the call named one per candidate. */
	candidateRoutes?: ReadonlyArray<{
		route?: string | ReadonlyArray<string>;
		host?: string;
		hosts?: ReadonlyArray<string>;
	}>;
	/** Host-measured scalar selection rule; exact ties fall back to the judge. */
	select?: DispatchSelectRule;
	judge?: { agent?: string; route?: string | ReadonlyArray<string>; host?: string; hosts?: ReadonlyArray<string> };
	/** Immutable per-candidate and judge pins expanded by plan admission. */
	resolvedTasks?: ReadonlyArray<ResolvedDispatchPlanArtifact["tasks"][number]>;
}

export interface DispatchEnvelopeSettings {
	deadlineMs?: number;
	tokens?: number;
	runs?: number;
}

/** Tighter of the call's `timeout_ms` and the collective envelope's `deadline_ms`, or whichever is present. */
export function effectiveDispatchTimeoutMs(
	timeoutMs: number | undefined,
	envelope?: DispatchEnvelopeSettings,
): number | undefined {
	return timeoutMs !== undefined && envelope?.deadlineMs !== undefined
		? Math.min(timeoutMs, envelope.deadlineMs)
		: (timeoutMs ?? envelope?.deadlineMs);
}

type EnvelopeLimits = Pick<BodyOf<"collective.open">["limits"], "deadlineAt" | "tokens" | "runs">;

export function envelopeLimitsFor(
	envelope: DispatchEnvelopeSettings | undefined,
	startedAtMs: number,
): EnvelopeLimits | undefined {
	if (envelope === undefined) return undefined;
	return {
		...(envelope.deadlineMs !== undefined ? { deadlineAt: startedAtMs + envelope.deadlineMs } : {}),
		...(envelope.tokens !== undefined ? { tokens: envelope.tokens } : {}),
		...(envelope.runs !== undefined ? { runs: envelope.runs } : {}),
	};
}

export interface DispatchEnvelopeSummary {
	limits: { deadlineMs?: number; deadlineAt?: number; tokens?: number; runs?: number };
	spend: { elapsedMs?: number; tokens?: number; runs?: number; seatCreditsNanoAiu?: number };
	endedBy?: "deadline" | "tokens" | "runs";
}

/** Gate settings as admission resolves them; the snapshot keeps only the ones that are set. */
export interface DispatchSnapshotGateInput {
	readonly review?: DispatchReviewSettings | undefined;
	readonly compete?: DispatchCompeteSettings | undefined;
	readonly council?: DispatchCouncilSettings | undefined;
}

/** Immutable execution authority captured before an ordinary call can be parked. */
interface DispatchRunExecutionSnapshot {
	readonly kind: "dispatch";
	readonly planView: DispatchPlanView;
	readonly requests: ReadonlyArray<DispatchRequest>;
	readonly positions?: ReadonlyArray<number>;
	readonly rejectedTasks?: ReadonlyArray<DispatchRejectedTask>;
	/** One line per shape the normalize stage rewrote; dispatch puts them in front of the result text. */
	readonly notices?: ReadonlyArray<string>;
	readonly mode: DispatchMode;
	readonly writers?: 1;
	readonly envelope?: DispatchEnvelopeSettings;
	readonly select?: DispatchSelectRule;
	readonly review?: DispatchReviewSettings;
	readonly compete?: DispatchCompeteSettings;
	readonly council?: DispatchCouncilSettings;
	readonly detach: boolean;
	readonly timeoutMs: number | undefined;
	readonly maxOutputBytes: number;
	/** Present as `full` when the caller set max_output_bytes; otherwise each run returns its compact form. */
	readonly resultForm?: DispatchResultForm;
}

/** How a dispatch result renders each run's answer for the model (WTF-P 0.8.3 C3). */
export type DispatchResultForm = "compact" | "full";

/** Immutable, operator-visible destination of a compete-winner application. */
export interface DispatchApplyWinnerExecutionSnapshot {
	readonly kind: "apply-winner";
	readonly branch: string;
	readonly cwd: string;
}

interface DispatchListExecutionSnapshot {
	readonly kind: "list";
}

/** A kept task branch the operator lands from a Land card (`dispatch land`). */
export interface DispatchLandExecutionSnapshot {
	readonly kind: "land";
	readonly ref: string;
	readonly cwd: string;
}

/** One or more kept task branches or compete groups the operator discards from one Discard card (`dispatch discard`). */
export interface DispatchDiscardExecutionSnapshot {
	readonly kind: "discard";
	readonly refs: ReadonlyArray<string>;
	readonly cwd: string;
}

/** Adding one or more tasks to an open collective via a live R3 graph edit. */
export interface DispatchAddToCollectiveExecutionSnapshot {
	readonly kind: "collective-add";
	readonly collective: string;
	readonly planView: DispatchPlanView;
	readonly requests: ReadonlyArray<DispatchRequest>;
	readonly stepIds: ReadonlyArray<string>;
	readonly dependencies: ReadonlyArray<ReadonlyArray<string>>;
	readonly authorities: ReadonlyArray<AgentAutomationAuthority>;
	readonly contracts: ReadonlyArray<AgentSpec["resultContract"]["kind"]>;
	readonly admitProposal?: string;
	readonly readOnly: boolean;
	readonly notices?: ReadonlyArray<string>;
}

export type DispatchExecutionSnapshot =
	| DispatchRunExecutionSnapshot
	| DispatchApplyWinnerExecutionSnapshot
	| DispatchListExecutionSnapshot
	| DispatchLandExecutionSnapshot
	| DispatchDiscardExecutionSnapshot
	| DispatchAddToCollectiveExecutionSnapshot
	| PlaybookExecutionSnapshot;

export interface DispatchToolDeps {
	/** Active session workspace for external Scout admission (#433). */
	getWorkspaceRoot?: () => string | undefined;
	/** One approval for every outside read root of a dispatch call (`ToolRegistry.requestReadRootApproval`). */
	approveExternalRead?: NonNullable<ToolRegistry["requestReadRootApproval"]>;
	/** Synchronous read of the active model-visible history, before admission can park. */
	captureWorkerContext?: () => WorkerContextSnapshot | null;
	dispatch: DispatchContract;
	bus?: TelemetryHub;
	/** Instance-scoped owner for ordinary tool-owned run streams and monitor tails. */
	runEvents?: DispatchRunEventRegistry;
	/** Operator-initiated backgrounding of an attached call. */
	background?: DispatchBackgroundRegistry;
	/** Optional compete storage overrides for alternate backends and deterministic fault tests. */
	competeWorktrees?: {
		createCandidate?: (
			ownership: CompeteGroupOwnership,
			index: number,
			baseline: string,
			member?: number,
		) => CandidateWorktree | Promise<CandidateWorktree>;
		cleanupGroup?: (...args: Parameters<typeof cleanupCompeteGroup>) => void | Promise<void>;
		mergeWinner?: typeof mergeWinnerBranch;
		measureCandidate?: typeof measureDeclaredCheck;
	};
	getAgentCatalog?: () => string;
	getAgentSpecs: () => ReadonlyArray<AgentSpec>;
	getAgentRoleFacts?: AgentRoleFactsResolver;
	getAutonomy?: () => AutonomyLevel;
	/** Whether OS sandboxing is active for this session; absent defaults conservatively to `"unenforced"` (D15). */
	getSandboxIsolation?: () => "enforced" | "unenforced";
	getCostCeilingUsd?: () => number;
	getWorkerRosters?: () => Readonly<Record<string, { members: ReadonlyArray<DispatchCouncilMember> }>>;
	/** Layered route tables for `task.<job>` resolution when agent is omitted or `auto`. */
	getRouteLayers?: () => ReadonlyArray<RouteLayer>;
	/** Which optional schema blocks this session advertises; absent means every block. */
	getSchemaComposition?: () => DispatchSchemaComposition;
	/**
	 * Live decision board snapshot. Every request the tool builds carries the
	 * active decisions' refs, sealed here and never from model arguments.
	 */
	getDecisionBoard?: () => ReadonlyArray<DecisionLedgerEntry>;
	/** The session's playbook launcher; absent where no fleet run can start, so `dispatch(playbook)` refuses. */
	playbooks?: DispatchPlaybookPort;
}
