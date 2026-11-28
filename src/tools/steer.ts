// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isRecord } from "../core/type-guards.js";
import { heldLedger } from "../domains/agentives/index.js";
import { AGENT_AUTOMATION_AUTHORITIES, type AgentAutomationAuthority, type AgentSpec } from "../domains/agents/spec.js";
import type { AbortReason, DispatchContract, DispatchRequest } from "../domains/dispatch/contract.js";
import { normalizeDispatchIntent } from "../domains/dispatch/intent.js";
import type {
	LiveCollectiveHandle,
	LiveGraphAddTask,
	LiveGraphCancelTask,
	LiveGraphEditApproval,
	LiveGraphReviseTask,
	LiveGraphRewireTask,
} from "../domains/dispatch/live-collectives.js";
import { dispatchOwnerOf, dispatchOwnership, owningSessionPhrase } from "../domains/dispatch/ownership.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import type { ToolInvokeOptions } from "./registry/contract.js";
import { steerToolSurface } from "./steer-surface.js";
import type { ToolResult, ToolSpec } from "./tool-spec.js";

/**
 * The steer tool: control a running dispatched worker. action=guide injects a
 * steering message the worker sees at its next turn boundary (native workers
 * only; the dispatch contract's stdin channel). action=cancel terminates the
 * run cleanly; the receipt records the cancellation. action=approve and
 * action=deny answer one worker permission request routed to the main agent
 * (Phase D): the request id is looked up in the dispatch domain's grant
 * broker, never trusted from the arguments, and approval is admitted there as
 * the main agent's own call.
 *
 * Guide and cancel act only on runs this session dispatched. The run ledger and
 * the assignment store are machine-wide, and a cancel aimed at another
 * process's assignment reached nothing (abort only touches this process's
 * workers) while the tool reported "cancellation signalled". Approve and deny
 * answer the ask, not the run: the session that holds the ask may answer it,
 * which after /fork is the fork that adopted it (bt-11), and the grant broker
 * decides that.
 */

const TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted", "stale", "dead"]);

/** The dispatching session asked for this cancel, so its run settles canceled, not undelivered (ns:61). */
const STEER_CANCEL: AbortReason = { cause: "steer", detail: "canceled through steer by the dispatching session" };

export interface SteerToolDeps {
	dispatch: DispatchContract;
	/** Agent specs used when admitting a member's `graph.propose` into a live collective. */
	getAgentSpecs?: () => ReadonlyArray<AgentSpec>;
	/** The main agent's effective autonomy; approval below yolo goes to the operator or is denied. */
	getAutonomy?: () => AutonomyLevel;
	/** The operator's own level, which only words a refusal (contained yolo reads as default in `getAutonomy`). */
	getOperatorAutonomy?: () => AutonomyLevel;
}

/** The refusal for a run or assignment this session did not dispatch, or null when it did. */
function foreignRunError(
	deps: SteerToolDeps,
	runId: string,
	options: ToolInvokeOptions | undefined,
): ToolResult | null {
	const run = deps.dispatch.getRun(runId);
	const assignment = deps.dispatch.assignments?.getStored(run?.lineage?.rootRunId ?? runId) ?? null;
	const owned = run ?? (assignment === null ? null : deps.dispatch.getRun(assignment.assignmentId));
	if (owned !== null) {
		const ownership = dispatchOwnership(dispatchOwnerOf(deps.dispatch, options?.sessionId));
		if (ownership.ownsRun(owned)) return null;
		return {
			kind: "error",
			message: `steer: run '${runId}' belongs to ${owningSessionPhrase(ownership, owned.sessionId)}; only the session that dispatched it can steer or cancel it`,
		};
	}
	return null;
}

function guide(deps: SteerToolDeps, runId: string, message: string): ToolResult {
	if (message.length === 0) {
		return { kind: "error", message: "steer: action=guide requires a non-empty message" };
	}
	try {
		deps.dispatch.steer(runId, message);
	} catch (err) {
		return { kind: "error", message: err instanceof Error ? err.message : String(err) };
	}
	return {
		kind: "ok",
		output: `steer queued for run ${runId} (${message.length} chars); the worker sees it as a user message at its next turn boundary.`,
		details: { action: "guide", runId, chars: message.length },
	};
}

function cancel(deps: SteerToolDeps, runId: string): ToolResult {
	const run = deps.dispatch.getRun(runId);
	// The contract resolves any attempt id to its assignment. A hosted worker's published lineage root names the main
	// run, which keys no assignment, so a hosted attempt waiting on its retry read as finished (bt-45 follow-up).
	const assignment = deps.dispatch.assignments?.getStored(runId) ?? null;
	if (!run && !assignment) return { kind: "error", message: `steer: unknown run or assignment '${runId}'` };
	if (assignment?.status === "running") {
		const assignmentId = assignment.assignmentId;
		deps.dispatch.abort(assignmentId, STEER_CANCEL);
		return {
			kind: "ok",
			output: `cancellation signalled for assignment ${assignmentId}; its current attempt will finalize and no future attempt will start.`,
			details: { action: "cancel", runId: assignmentId, assignmentId },
		};
	}
	if (!run || TERMINAL_STATUSES.has(run.status)) {
		return {
			kind: "error",
			message: `steer: run or assignment '${runId}' already finished (state=${assignment?.status ?? run?.outcome ?? run?.status ?? "unknown"}); nothing to cancel`,
		};
	}
	deps.dispatch.abort(runId, STEER_CANCEL);
	return {
		kind: "ok",
		output: `cancellation signalled for run ${runId}; the run finalizes with outcome=canceled and its run record notes the cancellation.`,
		details: { action: "cancel", runId },
	};
}

async function decideGrant(
	deps: SteerToolDeps,
	runId: string,
	action: "approve" | "deny",
	requestId: string,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const grants = deps.dispatch.grants;
	if (grants === undefined) {
		return { kind: "error", message: "steer: worker permission requests are not available in this context" };
	}
	if (requestId.length === 0) {
		return { kind: "error", message: `steer: action=${action} requires request_id from the dispatch or monitor output` };
	}
	const outcome = await grants.decideAsMain({
		requestId,
		runId,
		decision: action,
		sessionId: options?.sessionId ?? null,
		autonomy: deps.getAutonomy?.() ?? "default",
		...(deps.getOperatorAutonomy ? { operatorAutonomy: deps.getOperatorAutonomy() } : {}),
		...(options?.turnConstraints !== undefined ? { turnConstraints: options.turnConstraints } : {}),
		...(options?.signal !== undefined ? { signal: options.signal } : {}),
	});
	if (!outcome.ok) {
		return {
			kind: "error",
			message: `steer: ${outcome.message}`,
			details: { action, runId, requestId, ...(outcome.view !== undefined ? { request: { ...outcome.view } } : {}) },
		};
	}
	return {
		kind: "ok",
		output: `${outcome.message}. Follow the run with monitor(mode="wait", run_id="${runId}").`,
		details: {
			action,
			runId,
			requestId,
			decision: outcome.decision,
			decidedBy: outcome.decidedBy,
			request: { ...outcome.view },
		},
	};
}

function resolveCollectiveHandle(
	deps: SteerToolDeps,
	collectiveArg: string,
	runId: string,
	options: ToolInvokeOptions | undefined,
): { ok: true; handle: LiveCollectiveHandle } | { ok: false; result: ToolResult } {
	const registry = deps.dispatch.collectives;
	if (registry === undefined) {
		return {
			ok: false,
			result: { kind: "error", message: "steer: live collective graph edits are not available in this context" },
		};
	}
	const handle =
		collectiveArg.length > 0 ? registry.get(collectiveArg) : runId.length > 0 ? registry.findByRunId(runId) : null;
	if (handle === null) {
		const target = collectiveArg.length > 0 ? `collective '${collectiveArg}'` : `run '${runId}'`;
		return {
			ok: false,
			result: {
				kind: "error",
				message: `steer: ${target} is not an open editable collective in this session`,
			},
		};
	}
	const callerSession = options?.sessionId ?? deps.dispatch.owner?.().sessionId ?? null;
	if (handle.ownerSessionId !== null && callerSession !== null && handle.ownerSessionId !== callerSession) {
		return {
			ok: false,
			result: {
				kind: "error",
				message: `steer: collective '${handle.collectiveId}' belongs to another session; only the owning session can edit its graph`,
			},
		};
	}
	return { ok: true, handle };
}

function positiveInt(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

function stringList(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return null;
	return value.map((item) => item.trim()).filter((item) => item.length > 0);
}

function parseOnRunning(value: unknown): "refuse" | "restart" | null {
	if (value === undefined) return "refuse";
	if (value === "refuse" || value === "restart") return value;
	return null;
}

function editApproval(
	deps: SteerToolDeps,
	options: ToolInvokeOptions | undefined,
	readOnlyFallback = false,
): LiveGraphEditApproval | undefined {
	if (options?.approval?.actionClass === "dispatch") {
		return { basis: "operator", requestId: options.approval.requestId };
	}
	// Plan edits follow the operator's autonomy (matching dispatch), while worker permission grants
	// in decideAsMain continue to follow admission autonomy (`getAutonomy`, where contained yolo is default).
	const planAutonomy = deps.getOperatorAutonomy?.() ?? deps.getAutonomy?.() ?? "default";
	if (planAutonomy === "yolo") return { basis: "yolo" };
	return readOnlyFallback ? { basis: "read-only" } : undefined;
}

async function cancelCollectiveTask(
	deps: SteerToolDeps,
	args: Record<string, unknown>,
	collectiveArg: string,
	runId: string,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const resolved = resolveCollectiveHandle(deps, collectiveArg, runId, options);
	if (!resolved.ok) return resolved.result;
	const cancels: LiveGraphCancelTask[] = [];
	if (Array.isArray(args.cancel)) {
		for (const item of args.cancel) {
			if (!isRecord(item) || typeof item.task !== "string" || item.task.trim().length === 0) {
				return { kind: "error", message: "steer: each cancel entry requires a non-empty task id" };
			}
			const base = positiveInt(item.base);
			if (base === null) {
				return { kind: "error", message: `steer: cancel for '${item.task}' requires a positive integer base revision` };
			}
			cancels.push({ stepId: item.task.trim(), baseRev: base });
		}
	} else {
		const task = typeof args.task === "string" ? args.task.trim() : "";
		if (task.length === 0) {
			return { kind: "error", message: "steer: collective cancel requires task (or cancel array) with base revision" };
		}
		const base = positiveInt(args.base);
		if (base === null) {
			return {
				kind: "error",
				message: `steer: collective cancel for '${task}' requires a positive integer base revision`,
			};
		}
		cancels.push({ stepId: task, baseRev: base });
	}
	if (cancels.length === 0) {
		return { kind: "error", message: "steer: collective cancel requires at least one task to cancel" };
	}
	const result = await resolved.handle.applyEdit({
		approval: editApproval(deps, options, true) ?? { basis: "read-only" },
		cancel: cancels,
	});
	if (!result.ok) {
		return { kind: "error", message: `steer: ${result.reason}` };
	}
	const cancelledSteps = result.cancelled.map((entry) => entry.stepId);
	return {
		kind: "ok",
		output: `cancelled task(s) [${cancelledSteps.join(", ")}] in collective ${resolved.handle.collectiveId} (entry ${result.entryId}).`,
		details: {
			action: "cancel",
			collective: resolved.handle.collectiveId,
			ledger: resolved.handle.ledgerId,
			entryId: result.entryId,
			cancelledSteps,
			cancelled: result.cancelled,
		},
	};
}

async function reviseCollective(
	deps: SteerToolDeps,
	args: Record<string, unknown>,
	collectiveArg: string,
	runId: string,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const resolved = resolveCollectiveHandle(deps, collectiveArg, runId, options);
	if (!resolved.ok) return resolved.result;
	const onRunning = parseOnRunning(args.on_running);
	if (onRunning === null) {
		return {
			kind: "error",
			message: `steer: on_running must be 'refuse' or 'restart'; got '${String(args.on_running)}'`,
		};
	}
	const revise: LiveGraphReviseTask[] = [];
	const rewire: LiveGraphRewireTask[] = [];
	const cancels: LiveGraphCancelTask[] = [];
	if (Array.isArray(args.revise)) {
		for (const item of args.revise) {
			if (!isRecord(item) || typeof item.task !== "string" || item.task.trim().length === 0) {
				return { kind: "error", message: "steer: each revise entry requires a non-empty task id" };
			}
			const base = positiveInt(item.base);
			if (base === null) {
				return { kind: "error", message: `steer: revise for '${item.task}' requires a positive integer base revision` };
			}
			const writes = item.writes === undefined ? undefined : stringList(item.writes);
			if (item.writes !== undefined && writes === null) {
				return { kind: "error", message: `steer: revise writes for '${item.task}' must be a string array` };
			}
			const dependsOn = item.depends_on === undefined ? undefined : stringList(item.depends_on);
			if (item.depends_on !== undefined && dependsOn === null) {
				return { kind: "error", message: `steer: revise depends_on for '${item.task}' must be a string array` };
			}
			revise.push({
				stepId: item.task.trim(),
				baseRev: base,
				onRunning,
				...(typeof item.prompt === "string" ? { task: item.prompt } : {}),
				...(writes !== undefined && writes !== null ? { writes } : {}),
				...(dependsOn !== undefined && dependsOn !== null ? { dependencies: dependsOn } : {}),
			});
		}
	}
	if (Array.isArray(args.rewire)) {
		for (const item of args.rewire) {
			if (!isRecord(item) || typeof item.task !== "string" || item.task.trim().length === 0) {
				return { kind: "error", message: "steer: each rewire entry requires a non-empty task id" };
			}
			const base = positiveInt(item.base);
			if (base === null) {
				return { kind: "error", message: `steer: rewire for '${item.task}' requires a positive integer base revision` };
			}
			const dependsOn = stringList(item.depends_on);
			if (dependsOn === null) {
				return { kind: "error", message: `steer: rewire for '${item.task}' requires a depends_on string array` };
			}
			rewire.push({ stepId: item.task.trim(), baseRev: base, dependencies: dependsOn });
		}
	}
	if (Array.isArray(args.cancel)) {
		for (const item of args.cancel) {
			if (!isRecord(item) || typeof item.task !== "string" || item.task.trim().length === 0) {
				return { kind: "error", message: "steer: each cancel entry requires a non-empty task id" };
			}
			const base = positiveInt(item.base);
			if (base === null) {
				return { kind: "error", message: `steer: cancel for '${item.task}' requires a positive integer base revision` };
			}
			cancels.push({ stepId: item.task.trim(), baseRev: base });
		}
	}
	if (revise.length === 0 && rewire.length === 0 && cancels.length === 0) {
		const task = typeof args.task === "string" ? args.task.trim() : "";
		if (task.length === 0) {
			return { kind: "error", message: "steer: action=revise requires task + base (or revise/rewire/cancel arrays)" };
		}
		const base = positiveInt(args.base);
		if (base === null) {
			return { kind: "error", message: `steer: action=revise for '${task}' requires a positive integer base revision` };
		}
		const prompt = typeof args.message === "string" && args.message.trim().length > 0 ? args.message.trim() : undefined;
		const writes = args.writes === undefined ? undefined : stringList(args.writes);
		if (args.writes !== undefined && writes === null) {
			return { kind: "error", message: "steer: action=revise writes must be a string array" };
		}
		const dependsOn = args.depends_on === undefined ? undefined : stringList(args.depends_on);
		if (args.depends_on !== undefined && dependsOn === null) {
			return { kind: "error", message: "steer: action=revise depends_on must be a string array" };
		}
		// A rewire cannot restart a started attempt, so only a refusing edit of dependencies alone travels as one.
		if (
			onRunning === "refuse" &&
			prompt === undefined &&
			writes === undefined &&
			dependsOn !== undefined &&
			dependsOn !== null
		) {
			rewire.push({ stepId: task, baseRev: base, dependencies: dependsOn });
		} else if (prompt !== undefined || writes !== undefined || dependsOn !== undefined) {
			revise.push({
				stepId: task,
				baseRev: base,
				onRunning,
				...(prompt === undefined ? {} : { task: prompt }),
				...(writes !== undefined && writes !== null ? { writes } : {}),
				...(dependsOn !== undefined && dependsOn !== null ? { dependencies: dependsOn } : {}),
			});
		} else {
			return {
				kind: "error",
				message: "steer: action=revise requires at least one of message, writes, or depends_on",
			};
		}
	}
	const approval = editApproval(deps, options, true);
	const result = await resolved.handle.applyEdit({
		...(approval === undefined ? {} : { approval }),
		revise,
		rewire,
		cancel: cancels,
	});
	if (!result.ok) {
		return { kind: "error", message: `steer: ${result.reason}` };
	}
	const revisedSteps = result.revised.map((entry) => entry.stepId);
	const rewiredSteps = result.rewired.map((entry) => entry.stepId);
	const cancelledSteps = result.cancelled.map((entry) => entry.stepId);
	const restartedSteps = result.revised.filter((entry) => entry.restarted).map((entry) => entry.stepId);
	return {
		kind: "ok",
		output: `revised collective ${resolved.handle.collectiveId} (entry ${result.entryId}): revised=[${revisedSteps.join(", ")}] rewired=[${rewiredSteps.join(", ")}] cancelled=[${cancelledSteps.join(", ")}].`,
		details: {
			action: "revise",
			collective: resolved.handle.collectiveId,
			ledger: resolved.handle.ledgerId,
			entryId: result.entryId,
			revisedSteps,
			rewiredSteps,
			cancelledSteps,
			restartedSteps,
			revised: result.revised,
			rewired: result.rewired,
			cancelled: result.cancelled,
		},
	};
}

function selectProposalAgent(
	specs: ReadonlyArray<AgentSpec>,
	overrideAgent: string | undefined,
	writes: ReadonlyArray<string>,
): { agentId: string; authority: AgentAutomationAuthority; contract: AgentSpec["resultContract"]["kind"] } {
	const match = (id: string) => specs.find((spec) => spec.id === id);
	const validAuthority = (spec: AgentSpec | undefined): AgentAutomationAuthority | null =>
		spec !== undefined && (AGENT_AUTOMATION_AUTHORITIES as ReadonlyArray<string>).includes(spec.capabilityClass)
			? (spec.capabilityClass as AgentAutomationAuthority)
			: null;
	if (overrideAgent !== undefined) {
		const spec = match(overrideAgent);
		const authority = validAuthority(spec);
		if (spec !== undefined && authority !== null) {
			return { agentId: spec.id, authority, contract: spec.resultContract.kind };
		}
	}
	const wantReadOnly = writes.length === 0;
	const preferred = wantReadOnly
		? (match("scout") ?? specs.find((s) => s.capabilityClass === "read-only"))
		: (match("coder") ?? specs.find((s) => s.capabilityClass === "workspace-edit"));
	const authority = validAuthority(preferred);
	if (preferred !== undefined && authority !== null) {
		return { agentId: preferred.id, authority, contract: preferred.resultContract.kind };
	}
	return wantReadOnly
		? { agentId: overrideAgent ?? "scout", authority: "read-only", contract: "scout-report" }
		: { agentId: overrideAgent ?? "coder", authority: "workspace-edit", contract: "code-report" };
}

async function admitCollectiveProposal(
	deps: SteerToolDeps,
	args: Record<string, unknown>,
	collectiveArg: string,
	runId: string,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const resolved = resolveCollectiveHandle(deps, collectiveArg, runId, options);
	if (!resolved.ok) return resolved.result;
	const proposalId = typeof args.proposal_id === "string" ? args.proposal_id.trim() : "";
	if (proposalId.length === 0) {
		return { kind: "error", message: "steer: action=admit_proposal requires proposal_id" };
	}
	const view = heldLedger(resolved.handle.ledgerId)?.collective(resolved.handle.collectiveId);
	if (view === undefined) {
		return { kind: "error", message: `steer: collective '${resolved.handle.collectiveId}' ledger state is unavailable` };
	}
	const proposal = view.board.proposals.find((candidate) => candidate.id === proposalId);
	if (proposal === undefined) {
		return {
			kind: "error",
			message: `steer: proposal '${proposalId}' does not exist in ${resolved.handle.collectiveId}`,
		};
	}
	if (proposal.status !== "pending") {
		return { kind: "error", message: `steer: proposal '${proposalId}' is already ${proposal.status}` };
	}
	const specs = deps.getAgentSpecs?.() ?? [];
	const overrideAgent = typeof args.agent === "string" && args.agent.trim().length > 0 ? args.agent.trim() : undefined;
	const additions: LiveGraphAddTask[] = [];
	for (const task of proposal.tasks) {
		const picked = selectProposalAgent(specs, overrideAgent, task.writes);
		const isReadOnly =
			(picked.authority === "read-only" || picked.authority === "verification") && task.writes.length === 0;
		const executionRole = isReadOnly ? ("explorer" as const) : ("builder" as const);
		let intent: DispatchRequest["intent"];
		if (task.writes.length > 0) {
			const normalized = normalizeDispatchIntent({ write_roots: [...task.writes] }, new Map());
			if (!normalized.ok) {
				return {
					kind: "error",
					message: `steer: proposal '${proposalId}' task '${task.key}' has invalid writes: ${normalized.message}`,
				};
			}
			intent = normalized.intent;
		}
		const request: DispatchRequest = {
			agentId: picked.agentId,
			executionRole,
			task: task.title,
			...(intent === undefined ? {} : { intent }),
		};
		additions.push({
			step: {
				id: task.key,
				kind: "agent",
				agentId: picked.agentId,
				executionRole,
				scope: isReadOnly ? "readonly" : "workspace",
				expectedResultContract: picked.contract,
				requestedAuthority: picked.authority,
				approvedAuthority: picked.authority,
				dependencies: [...task.dependsOn],
				task: task.title,
				...(task.writes.length > 0 ? { writes: [...task.writes] } : {}),
			},
			request,
		});
	}
	const allReadOnly = additions.every(({ step }) => step.scope === "readonly" && (step.writes?.length ?? 0) === 0);
	const approval = editApproval(deps, options, allReadOnly);
	const result = await resolved.handle.applyEdit({
		...(approval === undefined ? {} : { approval }),
		add: additions,
		refs: [proposalId],
	});
	if (!result.ok) {
		return { kind: "error", message: `steer: ${result.reason}` };
	}
	const addedSteps = result.added.map((entry) => entry.stepId);
	return {
		kind: "ok",
		output: `admitted proposal ${proposalId} into collective ${resolved.handle.collectiveId} (entry ${result.entryId}): added [${addedSteps.join(", ")}].`,
		details: {
			action: "admit_proposal",
			collective: resolved.handle.collectiveId,
			ledger: resolved.handle.ledgerId,
			proposalId,
			entryId: result.entryId,
			addedSteps,
			added: result.added,
		},
	};
}

async function refuseCollectiveProposal(
	deps: SteerToolDeps,
	args: Record<string, unknown>,
	collectiveArg: string,
	runId: string,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const resolved = resolveCollectiveHandle(deps, collectiveArg, runId, options);
	if (!resolved.ok) return resolved.result;
	const proposalId = typeof args.proposal_id === "string" ? args.proposal_id.trim() : "";
	if (proposalId.length === 0) {
		return { kind: "error", message: "steer: action=refuse_proposal requires proposal_id" };
	}
	const reasonRaw =
		typeof args.reason === "string" && args.reason.trim().length > 0
			? args.reason.trim()
			: typeof args.message === "string" && args.message.trim().length > 0
				? args.message.trim()
				: "";
	if (reasonRaw.length === 0) {
		return { kind: "error", message: "steer: action=refuse_proposal requires a non-empty reason" };
	}
	const result = await resolved.handle.refuseProposal(proposalId, reasonRaw);
	if (!result.ok) {
		return { kind: "error", message: `steer: ${result.reason}` };
	}
	return {
		kind: "ok",
		output: `refused proposal ${proposalId} in collective ${resolved.handle.collectiveId} (entry ${result.entryId}): ${reasonRaw}.`,
		details: {
			action: "refuse_proposal",
			collective: resolved.handle.collectiveId,
			ledger: resolved.handle.ledgerId,
			proposalId,
			entryId: result.entryId,
			reason: reasonRaw,
		},
	};
}

export function createSteerTool(deps: SteerToolDeps): ToolSpec {
	return {
		...steerToolSurface,
		async run(args, options): Promise<ToolResult> {
			const runId = typeof args.run_id === "string" ? args.run_id.trim() : "";
			const collectiveArg = typeof args.collective === "string" ? args.collective.trim() : "";
			const action = typeof args.action === "string" ? args.action : "";
			const isGraphAction =
				action === "revise" ||
				action === "admit_proposal" ||
				action === "refuse_proposal" ||
				(action === "cancel" && (collectiveArg.length > 0 || args.task !== undefined || Array.isArray(args.cancel)));
			if (!isGraphAction && runId.length === 0) {
				return { kind: "error", message: "steer: missing run_id argument" };
			}
			if (
				action !== "guide" &&
				action !== "cancel" &&
				action !== "approve" &&
				action !== "deny" &&
				action !== "revise" &&
				action !== "admit_proposal" &&
				action !== "refuse_proposal"
			) {
				return {
					kind: "error",
					message: `steer: action must be guide or cancel; got '${action}' (approve and deny answer a worker permission request with request_id; revise, admit_proposal, refuse_proposal edit an open collective)`,
				};
			}
			if (action === "revise") {
				return reviseCollective(deps, args, collectiveArg, runId, options);
			}
			if (action === "admit_proposal") {
				return admitCollectiveProposal(deps, args, collectiveArg, runId, options);
			}
			if (action === "refuse_proposal") {
				return refuseCollectiveProposal(deps, args, collectiveArg, runId, options);
			}
			if (action === "cancel" && isGraphAction) {
				return cancelCollectiveTask(deps, args, collectiveArg, runId, options);
			}
			if (action === "approve" || action === "deny") {
				return decideGrant(deps, runId, action, typeof args.request_id === "string" ? args.request_id.trim() : "", options);
			}
			const foreign = foreignRunError(deps, runId, options);
			if (foreign !== null) return foreign;
			if (action === "guide") {
				return guide(deps, runId, typeof args.message === "string" ? args.message.trim() : "");
			}
			return cancel(deps, runId);
		},
	};
}
