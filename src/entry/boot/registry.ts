// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { readFileSync } from "node:fs";
import path from "node:path";
import type { AcpInterviewChannel } from "../../acp/server-options.js";
import type { PancodeSettings } from "../../core/config.js";
import { setCommitDecisionRefsProvider } from "../../core/git-commit-attribution.js";
import { sandboxAvailability } from "../../core/sandbox/availability.js";
import { mainShellContained, mainShellSandboxSettings } from "../../core/sandbox/main-session.js";
import { emitApproval } from "../../core/telemetry/approvals.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { sessionAncestorIds } from "../../domains/dispatch/ownership.js";
import { parseMcpConfigText } from "../../domains/mcp/index.js";
import type { MiddlewareContract } from "../../domains/middleware/contract.js";
import type { MiddlewareToolChoiceControl } from "../../domains/middleware/tool-choice-control.js";
import { reportWiring } from "../../domains/report/wiring.js";
import { type AutonomyWindow, describeOpenDecision } from "../../domains/safety/autonomy-window.js";
import type { SafetyContract } from "../../domains/safety/contract.js";
import type { EscapeScopeLedger } from "../../domains/safety/escape-scope.js";
import type { GitHookDriftGuard } from "../../domains/safety/hook-drift.js";
import { type FlowRestrictionSet, isFlowRestrictionSet } from "../../domains/safety/index.js";
import { createStandingChecks } from "../../domains/safety/observed-checks.js";
import type { ProtectedArtifactsRegistration } from "../../domains/safety/protected-artifacts-registration.js";
import type { SafetyJudgeSeat } from "../../domains/safety/safety-judge.js";
import type { SessionCodeConsent } from "../../domains/safety/session-code-consent.js";
import type { SessionContract } from "../../domains/session/contract.js";
import { activeDecisionRefs, createDecisionBoardStore } from "../../domains/session/decision-board.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import { forkParentSessionId } from "../../domains/session/fork-journal.js";
import { foldDispatchSkillActivations } from "../../domains/session/skill-activation-recording.js";
import { createTaskBoardStore } from "../../domains/session/task-board.js";
import { createUserTasksStore } from "../../domains/user-tasks/store.js";
import {
	AFTER_REQUEST_MS,
	createWorkspaceSnapshots,
	pruneWorkspaceSnapshots,
	type WorkspaceSnapshots,
	workspaceSnapshotRepositoryPresent,
} from "../../domains/workspace-snapshots/index.js";
import type { createLoopGuardRegistration } from "../../engine/loop-guard.js";
import type { AutonomyLevel } from "../../lib/autonomy/autonomy.js";
import { type AskUserHandler, cancelledAskUserResult } from "../../tools/ask-user.js";
import { createBackgroundWork } from "../../tools/background-work.js";
import type { ToolBootstrapHandle } from "../../tools/bootstrap.js";
import { acpHostReadOnlySource } from "../../tools/registry/verdicts.js";
import { createRegistry } from "../../tools/registry.js";
import type { BootOptions } from "../boot-options.js";
import type { createFlowLedger } from "../flow-ledger.js";

/** Read the current HEAD commit SHA of the repo at `cwd` synchronously without spawning git, or null outside a repo. */
function readGitHeadCommit(cwd: string): string | null {
	try {
		let dir = path.resolve(cwd);
		let gitDir: string | null = null;
		for (let i = 0; i < 64; i += 1) {
			const candidate = path.join(dir, ".git");
			try {
				const head = readFileSync(path.join(candidate, "HEAD"), "utf8").trim();
				gitDir = candidate;
				return resolveHeadContent(gitDir, head);
			} catch {
				try {
					const dotGit = readFileSync(candidate, "utf8").trim();
					if (dotGit.startsWith("gitdir:")) {
						gitDir = path.resolve(dir, dotGit.slice("gitdir:".length).trim());
						const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
						return resolveHeadContent(gitDir, head);
					}
				} catch {
					// Not a git directory here; walk up.
				}
			}
			const parent = path.dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
		return null;
	} catch {
		return null;
	}
}

function resolveHeadContent(gitDir: string, head: string): string | null {
	if (!head.startsWith("ref:")) return head.length > 0 ? head : null;
	const ref = head.slice("ref:".length).trim();
	const dirs = [gitDir];
	try {
		const common = readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
		if (common.length > 0) dirs.push(path.resolve(gitDir, common));
	} catch {
		// Standard non-worktree git directory has no commondir file.
	}
	for (const dir of dirs) {
		try {
			const sha = readFileSync(path.join(dir, ref), "utf8").trim();
			if (sha.length > 0) return sha;
		} catch {
			// Loose ref absent; try next dir or packed-refs.
		}
	}
	for (const dir of dirs) {
		try {
			const packed = readFileSync(path.join(dir, "packed-refs"), "utf8");
			for (const line of packed.split(/\r?\n/u)) {
				if (line.length === 0 || line.startsWith("#") || line.startsWith("^")) continue;
				const space = line.indexOf(" ");
				if (space > 0 && line.slice(space + 1).trim() === ref) {
					return line.slice(0, space).trim();
				}
			}
		} catch {
			// No packed-refs in this dir.
		}
	}
	// Unborn branch: fall back to the ref name until the first commit creates it.
	return ref;
}

/**
 * bootOrchestrator's lets and the names it declares after this stage, read and written live: a copy would miss
 * the later writes, and a name built later is read only once it exists.
 */
interface BootRegistryCells {
	readonly getCurrentSettings: () => PancodeSettings;
	readonly toolBootstrap: ToolBootstrapHandle;
}

/** What buildBootRegistry reads from the names bootOrchestrator built before it. */
interface BootRegistryInput {
	acpInterviewChannel: AcpInterviewChannel | undefined;
	acpMode: boolean;
	activePathEntries: () => readonly SessionEntry[];
	autonomyWindow: AutonomyWindow;
	bus: TelemetryHub;
	flowLedger: ReturnType<typeof createFlowLedger>;
	flowPort: {
		carried: () => FlowRestrictionSet | null;
		refusal: () => string | null;
		absorb: (set: FlowRestrictionSet, origin: { tool?: string; toolCallId?: string }) => void;
	};
	hookDrift: GitHookDriftGuard;
	loopGuard: ReturnType<typeof createLoopGuardRegistration>;
	middleware: MiddlewareContract;
	middlewareToolChoice: MiddlewareToolChoiceControl;
	operatorReturned: () => void;
	options: BootOptions;
	protectedArtifactsGuard: ProtectedArtifactsRegistration;
	resolveAdmissionAutonomy: () => AutonomyLevel;
	resolveEffectiveAutonomy: () => AutonomyLevel;
	safety: SafetyContract;
	safetyJudge: SafetyJudgeSeat & { escapeScopes: EscapeScopeLedger };
	session: SessionContract | undefined;
	sessionCodeConsent: SessionCodeConsent;
	unattendedYolo: () => boolean;
	cells: BootRegistryCells;
}

/**
 * Stage P8: the main tool registry and its permission bridge, the ask_user and report seams, the task and decision
 * boards with their run links, and the background-work registry.
 */
export function buildBootRegistry(stageInput: BootRegistryInput) {
	const {
		acpInterviewChannel,
		acpMode,
		activePathEntries,
		autonomyWindow,
		bus,
		flowLedger,
		flowPort,
		hookDrift,
		loopGuard,
		middleware,
		middlewareToolChoice,
		operatorReturned,
		options,
		protectedArtifactsGuard,
		resolveAdmissionAutonomy,
		resolveEffectiveAutonomy,
		safety,
		safetyJudge,
		session,
		sessionCodeConsent,
		unattendedYolo,
	} = stageInput;
	const { cells } = stageInput;
	// Sessions whose snapshot start-of-session prune has run in this process.
	const snapshotPrunedSessions = new Set<string>();
	/** The session that took its first snapshot in a call that still runs. */
	let pruneAfterCall: string | null = null;
	const sessionSnapshots = (requested: string | undefined): WorkspaceSnapshots | null => {
		const sessionId = requested ?? session?.current()?.id;
		return sessionId === undefined || cells.getCurrentSettings().safety.snapshots === "off"
			? null
			: createWorkspaceSnapshots({ stateDir: pancodeStateDir(), sessionId, cwd: process.cwd() });
	};
	const toolRegistry = createRegistry({
		safety,
		middleware,
		onMiddlewareEffects: (effects) => middlewareToolChoice.apply(effects),
		// Awaited extension hooks return after the guard's own before_tool step.
		absorbAwaitedEffects: (effects, input) => protectedArtifactsGuard.absorbAwaited(input, effects),
		autonomy: resolveAdmissionAutonomy,
		unattendedAsks: unattendedYolo,
		operatorAttends: () => options.headless === undefined,
		// An operator's own answer reopens a yolo window; the judge reads it from the ledger.
		onOperatorAnswered: () => operatorReturned(),
		onUnattendedRefusal: (call, decision, kind, rule) =>
			autonomyWindow.openDecision(describeOpenDecision(call, decision, kind, rule)),
		// Only this registry carries the operator's own scope (#419): its yolo,
		// and its containment at default, where shell calls run in the
		// main-session sandbox and a snapshot precedes a destructive call.
		scratchRoots: () => cells.getCurrentSettings().safety.scratchRoots,
		containment: () => {
			const safety = cells.getCurrentSettings().safety;
			const availability = sandboxAvailability();
			const sandbox = mainShellContained(safety.sandbox, availability);
			return {
				sandbox,
				snapshots: safety.snapshots !== "off" && workspaceSnapshotRepositoryPresent(process.cwd()),
				readOnlySandbox: sandbox && availability.backend === "bwrap",
			};
		},
		currentSessionId: () => session?.current()?.id,
		...mainShellSandboxSettings(() => cells.getCurrentSettings()),
		mutationEpoch: (turnId) => loopGuard.mutationEpoch(turnId),
		flow: {
			...flowPort,
			// The gateway is registered after this registry; the lookup runs at call time.
			mcpTransport: (tool) => cells.toolBootstrap.mcpCapabilities?.transportOf(tool) ?? null,
		},
		sessionCodeConsent,
		escapeScopes: safetyJudge.escapeScopes,
		safetyJudge,
		hookDrift,
		validateProjectMcpConfig: (resolvedPath, content) =>
			parseMcpConfigText(content, {
				scope: "project",
				path: resolvedPath,
				root: path.dirname(path.dirname(resolvedPath)),
			})
				.diagnostics.filter((entry) => entry.severity !== "warning")
				.map((entry) => entry.message),
		// Recoverability for the main agent on every surface; workers never snapshot.
		workspaceSnapshot: async ({ sessionId: requested, ...request }) => {
			const snapshots = sessionSnapshots(requested);
			if (snapshots === null) return null;
			const outcome = await snapshots.snapshot(request);
			// A session's first snapshot is when it starts holding snapshot state,
			// so it is also when idle sessions' refs and state are pruned.
			if (!snapshotPrunedSessions.has(snapshots.sessionId)) {
				snapshotPrunedSessions.add(snapshots.sessionId);
				pruneAfterCall = snapshots.sessionId;
			}
			return outcome;
		},
		prepareWorkspaceSnapshot: (sessionId, likely) => {
			const prepare = (): void => void sessionSnapshots(sessionId)?.prepare(likely);
			if (likely) setTimeout(prepare, AFTER_REQUEST_MS).unref();
			else prepare();
		},
		// `acp --read-only` arrives as the server's standing tool limits; otherwise only a client ceiling makes its turns read-only.
		...(acpMode ? { hostReadOnlySource: acpHostReadOnlySource(options.toolLimits?.readOnly === true) } : {}),
	});
	// Neither the call that took the first snapshot nor the request that carries its result waits for the prune.
	bus.subscribe("tool.settled", () => {
		if (pruneAfterCall === null) return;
		const prune = { stateDir: pancodeStateDir(), cwd: process.cwd(), keepSessionId: pruneAfterCall };
		pruneAfterCall = null;
		setTimeout(() => void pruneWorkspaceSnapshots(prune).catch(() => undefined), AFTER_REQUEST_MS);
	});
	// Reloaded settings can change what refused a call, so the memory of it goes.
	bus.subscribe("config.hot_reloaded", () => toolRegistry.forgetRefusals());
	const mainPermissionOrigin = acpMode ? "acp-server" : "main";
	toolRegistry.onPermissionRequired((call, decision, meta) => {
		emitApproval(bus, "approval.requested", {
			tool: call.tool,
			actionClass: decision.classification.actionClass,
			requestId: meta.requestId,
			...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
			...(meta.turnId !== undefined ? { turnId: meta.turnId } : {}),
			origin: mainPermissionOrigin,
			axis: meta.axis,
			...(decision.kind === "ask" ? { rejection: decision.rejection } : {}),
			...(decision.policy?.ruleId !== undefined ? { ruleId: decision.policy.ruleId } : {}),
			...(decision.policy?.policySource !== undefined ? { policySource: decision.policy.policySource } : {}),
			...(decision.policy?.reasonCode !== undefined ? { reasonCode: decision.policy.reasonCode } : {}),
		});
	});
	let askUserHandler: AskUserHandler | null = acpInterviewChannel?.ask ?? options.headless?.answers?.askUser ?? null;
	// The interactive surface installs this so the report tool can open an agent's draft for review (R-12).
	let reportReviewOpener: ((draftId: string) => void) | null = null;
	const reportSession = reportWiring({
		stateDir: pancodeStateDir(),
		session: () => session?.current(),
		autonomy: resolveEffectiveAutonomy,
		identitySettings: () => ({ connections: cells.getCurrentSettings().connections }),
	});
	// ask_user is a human interview tool, so it is registered only where a person
	// answers: the TUI, an ACP client that advertised interviews, or a run's --answers
	// file, which answers operator_only rounds and refuses the rest. Otherwise it is absent (documented
	// in `pancode run --help`). Skills that interview fall back to their stated
	// defaults when the tool is absent.
	const askUserBridge: AskUserHandler = async (questions, invokeOptions) =>
		askUserHandler ? await askUserHandler(questions, invokeOptions) : cancelledAskUserResult();
	const userTasks = createUserTasksStore({ cwd: process.cwd() });
	const standingChecks = createStandingChecks();
	// One task board per orchestrator: the tasks tool mutates it, the turn-end
	// open-tasks nudge reads it, and the footer/overlay render it. Keyed on the
	// current session id so resume/fork/new refolds it from taskLedger entries.
	const taskBoard = createTaskBoardStore({
		getSessionId: () => session?.current()?.id ?? null,
		readEntries: activePathEntries,
		appendEntry: (entry) => {
			session?.appendEntry(entry);
		},
		observeChecks: (boardId, taskId) =>
			standingChecks(activePathEntries(), boardId, taskId, process.cwd(), cells.getCurrentSettings().safety.scratchRoots, [
				...(options.headless?.verify?.checks ?? []),
			]),
	});
	// Prime the projection once at composition. Interactive repaint paths use
	// cachedSnapshot() below, so a first paint can never become a ledger read.
	taskBoard.snapshot();
	const decisionBoard = createDecisionBoardStore({
		getSessionId: () => session?.current()?.id ?? null,
		readEntries: activePathEntries,
		getActiveLeafTurnId: () => {
			const meta = session?.current();
			return meta ? (session?.leafId(meta.id) ?? null) : null;
		},
		appendEntry: (entry) => {
			if (!session) throw new Error("decision board: no session ledger is available");
			session.appendEntry(entry);
		},
	});
	// Stamp each PanCode-spawned commit only with active decisions recorded since
	// the previous commit in this process: every decision already recorded when a
	// process starts (fresh or --continue) or switches branches counts as stamped,
	// and when HEAD moves we exclude the exact refs handed to the spawn that moved HEAD.
	let lastCommitHead = readGitHeadCommit(process.cwd());
	let decisionBaselineIso = new Date().toISOString();
	const stampedDecisionRefs = new Set<string>(activeDecisionRefs(decisionBoard.snapshot()));
	let lastProvidedRefs: string[] = [];
	const resetDecisionBaseline = (): void => {
		lastCommitHead = readGitHeadCommit(process.cwd());
		decisionBaselineIso = new Date().toISOString();
		stampedDecisionRefs.clear();
		for (const ref of activeDecisionRefs(decisionBoard.snapshot())) stampedDecisionRefs.add(ref);
		lastProvidedRefs = [];
	};
	setCommitDecisionRefsProvider(() => {
		const currentHead = readGitHeadCommit(process.cwd());
		if (currentHead !== null && currentHead !== lastCommitHead) {
			lastCommitHead = currentHead;
			for (const ref of lastProvidedRefs) stampedDecisionRefs.add(ref);
		}
		const refs = activeDecisionRefs(decisionBoard.snapshot(), stampedDecisionRefs, decisionBaselineIso);
		lastProvidedRefs = refs;
		return refs;
	});
	const syncSessionBoards = (invalidateTaskBoard: boolean): void => {
		if (invalidateTaskBoard) taskBoard.invalidate();
		// Refold eagerly at the session boundary so cache-only island reads stay warm after /tree, /new, /fork and /resume.
		taskBoard.snapshot();
		decisionBoard.invalidate();
		resetDecisionBaseline();
	};
	// getSessionId alone never notices a /tree switch: it moves the active
	// append point inside the same session, so the id-keyed cache above kept
	// showing the abandoned branch's board (issue #94). SessionTurnSwitched is
	// the signal that switch actually happened; invalidate() forces the next
	// read to refold from the now-current leaf.
	bus.subscribe("session.turn_switched", () => syncSessionBoards(true));
	// Every create/fork/resume path updates the current session; refold eagerly so cache-only reads stay warm.
	bus.subscribe("session.created", () => syncSessionBoards(false));
	bus.subscribe("session.reattached", () => syncSessionBoards(false));
	const runBelongsToCurrentSession = (runSessionId: string | null | undefined): boolean =>
		runSessionId == null || runSessionId === "" || (session?.current()?.id ?? null) === runSessionId;
	// Link in-flight dispatch runs to the live board via the ledger's
	// activeRunIds field: a run is tracked from the moment its child process is
	// live until it finalizes either way. attach/detach are no-ops when no board
	// is declared, so an ambient dispatch never forces a board into existence. A
	// failover retry is stamped internal, so the root origin says who asked for the
	// work: a retry of the agent's own run still lands on its row.
	bus.subscribe("run.started", (payload) => {
		if (typeof payload?.runId !== "string" || !runBelongsToCurrentSession(payload.sessionId)) return;
		const origin = payload.rootRequestOrigin ?? payload.requestOrigin;
		taskBoard.attachRun(payload.runId, payload.agentId, payload.parentToolCallId, origin);
	});
	// The receipt's flow label is absorbed the moment a run settles (its landed record, then its live end), so any
	// later injection of its output (a collect, a continuation, a resume) already finds the owning session ledger
	// carrying it. A current session forked from the owner inherits its ancestors' runs and absorbs the label too.
	const absorbDispatchFlow = (
		payload: { runId?: unknown; sessionId?: string | null; flowRestrictions?: unknown } | undefined,
	): void => {
		if (typeof payload?.runId !== "string" || !isFlowRestrictionSet(payload.flowRestrictions)) return;
		const origin = { tool: "dispatch", toolCallId: payload.runId };
		const ownerId = typeof payload.sessionId === "string" && payload.sessionId.length > 0 ? payload.sessionId : null;
		if (ownerId === null) {
			flowLedger.absorb(payload.flowRestrictions, origin);
			return;
		}
		flowLedger.absorb(payload.flowRestrictions, origin, ownerId);
		const current = session?.current() ?? null;
		if (current !== null && current.id !== ownerId) {
			const ancestors = sessionAncestorIds(current.id, current.parentSessionId, (id) =>
				forkParentSessionId(pancodeStateDir(), id),
			);
			if (ancestors.includes(ownerId)) {
				flowLedger.absorb(payload.flowRestrictions, origin, current.id);
			}
		}
	};
	bus.subscribe("run.settled", (data, ctx) =>
		absorbDispatchFlow({
			...data,
			runId: ctx?.runId,
			...(ctx?.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
		}),
	);
	bus.subscribe("run.completed", (payload) => {
		if (typeof payload?.runId !== "string") return;
		taskBoard.detachRun(payload.runId, payload.outcome);
		absorbDispatchFlow(payload);
		if (!runBelongsToCurrentSession(payload.sessionId)) return;
		foldDispatchSkillActivations(session, payload);
	});
	bus.subscribe("run.failed", (payload) => {
		if (typeof payload?.runId !== "string") return;
		taskBoard.detachRun(payload.runId, payload.outcome);
		absorbDispatchFlow(payload);
		if (!runBelongsToCurrentSession(payload.sessionId)) return;
		// A run that failed after loading a skill is the case the operator most
		// needs the provenance for, and the receipt already carried it here.
		foldDispatchSkillActivations(session, payload);
	});
	// Shared across bash, dispatch, monitor, turn hooks and the TUI keypress so
	// both background levels and their shell records live in one registry (#58).
	const backgroundWork = createBackgroundWork();
	return {
		askUserBridge,
		backgroundWork,
		decisionBoard,
		reportSession,
		taskBoard,
		toolRegistry,
		userTasks,
		registryState: {
			get askUserHandler() {
				return askUserHandler;
			},
			set askUserHandler(value: typeof askUserHandler) {
				askUserHandler = value;
			},
			get reportReviewOpener() {
				return reportReviewOpener;
			},
			set reportReviewOpener(value: typeof reportReviewOpener) {
				reportReviewOpener = value;
			},
		},
	};
}
