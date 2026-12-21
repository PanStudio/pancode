// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { emitApproval } from "../../core/telemetry/approvals.js";
import { countNoun } from "../../core/views/count-words.js";
import {
	discardCompeteResult,
	discardTaskLandResult,
	executeTaskLand,
	firstErrorLine,
	hostLandRefusal,
	hostVerificationLandRefusal,
	landCardPin,
	landCardPinDrift,
	type PlannedDiscardTarget,
	planDiscardTarget,
	planTaskLand,
	resolveSettledAttemptRunId,
	storedHostVerificationForRun,
	type TaskLandPlan,
} from "../../tools/task-land.js";
import { taskWorktreeRemote, taskWorktreeSettlement } from "../../tools/task-worktree.js";
import { allowedWorktreeParents } from "../../tools/worktree-root.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { operatorContainedYolo } from "./bundle-support.js";
import type { ActiveRun } from "./bundle-types.js";
import type { DispatchLandOutcome, WorkerGrantView } from "./contract.js";
import { createCrossProcessFleet, type ForeignAnswerOrigin } from "./cross-process-fleet.js";
import { listDetachedBatches } from "./detached-batches.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { releaseKeptRemoteTaskWorktree } from "./fleet-change-return.js";
import { createGrantBroker, type GrantRecord, type GrantState } from "./grant-broker.js";
import { projectGrant } from "./grant-ledger.js";
import {
	askDiscardCard,
	askLandCard,
	askMergeCard,
	askRefusedCheckCard,
	createMergeCardQueue,
	type LandCardHostVerification,
	type MergeCardDeps,
	type MergeCardInput,
	type MergeCardOutcome,
	mergeCardCauseNote,
	type RefusedCheckCardInput,
} from "./merge-card.js";
import { dispatchOwnership } from "./ownership.js";
import { runResultReader } from "./run-result-facts.js";
import { createWorkerApprovalWindows } from "./worker-approval-window.js";

function storedHostVerificationForLand(
	record: ReturnType<ReturnType<typeof runResultReader>>["record"],
): LandCardHostVerification | undefined {
	const settledHost = record?.settled?.hostVerification ?? null;
	const resultHost = record?.result?.state === "resolved" ? record.result.value.hostVerification : null;
	if (settledHost === null && resultHost === null) return undefined;
	const checks = (resultHost?.checks ?? []).map((check) => ({
		check: check.check,
		...(check.notRun !== undefined ? { notRun: check.notRun } : {}),
		...(check.unavailable !== undefined ? { unavailable: { ...check.unavailable } } : {}),
	}));
	const status =
		settledHost?.status ?? (checks.some((check) => check.notRun === "unavailable") ? "unavailable" : "skipped");
	return {
		status,
		...(resultHost?.reason != null ? { reason: resultHost.reason } : {}),
		...(settledHost?.unavailable !== undefined ? { unavailableCount: settledHost.unavailable } : {}),
		checks,
	};
}

type DiscardOutcome = DispatchLandOutcome<"discarded" | "partial" | "kept" | "refused">;

function cardOperatorFor(rt: DispatchRuntime, cardName: string) {
	const operator = rt.options?.operatorAsk;
	if (!operator?.available()) return `no operator is attached to answer a ${cardName}`;
	if (operatorContainedYolo(rt.core.withLiveAutonomy(rt.core.getEffectiveSettings())))
		return `contained yolo never waits on a ${cardName}`;
	return operator;
}

/** `dispatch discard` (#78): plan 1..N targets, show one Discard card, re-verify pins, and delete on the host. */
async function runDiscardKeptTasks(
	rt: DispatchRuntime,
	mergeCardQueue: <T>(task: () => Promise<T>) => Promise<T>,
	input: { refs: ReadonlyArray<string>; cwd: string; signal?: AbortSignal },
): Promise<DiscardOutcome> {
	const refused = (why: string, targets?: ReadonlyArray<string>, hint?: string): DiscardOutcome => ({
		outcome: "refused",
		...(targets ? { targets } : {}),
		detail: `${why}; nothing discarded${hint ? `, and the operator can preview and discard with \`pancode fleet land ${hint} --discard\`` : ""}`,
	});
	const operator = cardOperatorFor(rt, "Discard card");
	if (typeof operator === "string") return refused(operator, undefined, "<run>");
	const parents = allowedWorktreeParents(rt.core.getEffectiveSettings()?.fleet?.worktrees?.root ?? "disk", input.cwd);
	const planAll = (refs: ReadonlyArray<string>): PlannedDiscardTarget[] => {
		const map = new Map<string, PlannedDiscardTarget>();
		for (const ref of refs) {
			const item = planDiscardTarget(input.cwd, ref, parents);
			const key = `${item.kind}:${item.label}`;
			if (!map.has(key)) map.set(key, item);
		}
		return [...map.values()];
	};
	let planned: PlannedDiscardTarget[];
	try {
		planned = planAll(input.refs);
	} catch (err) {
		return refused(firstErrorLine(err));
	}
	const targets = planned.map((i) => i.label);
	const hintOf = (i: PlannedDiscardTarget | undefined) => (i?.kind === "task" ? i.plan.runId : i?.label);
	const entries = planned.map((i) => ({
		label: i.label,
		detail:
			i.kind === "compete"
				? `compete group (${countNoun(i.plan.branches.length, "branch", "branches")}, commits archived under refs/pancode/compete/)`
				: `${countNoun(i.plan.commitCount, "commit")}${i.plan.alreadyLanded ? ` (already on ${i.plan.destination})` : ` not on ${i.plan.destination}`}, ${i.plan.changed}${i.plan.uncommitted + i.plan.leftOut.size > 0 ? `, ${i.plan.uncommitted + i.plan.leftOut.size} uncommitted` : ""}`,
		...(i.kind === "task" && i.ignoredPaths.length > 0
			? {
					ignored: `${countNoun(i.ignoredPaths.length, "gitignored path")} (${i.ignoredPaths.slice(0, 3).join(", ")}${i.ignoredPaths.length > 3 ? ", …" : ""})`,
				}
			: {}),
	}));
	let card: MergeCardOutcome;
	try {
		card = await mergeCardQueue(() =>
			askDiscardCard({ ask: operator.ask, ...(input.signal ? { signal: input.signal } : {}) }, { entries }),
		);
	} catch (err) {
		reportDispatchDiagnostic(`discard card for ${targets.join(", ")}`, err);
		return refused("the Discard card could not be shown", targets, hintOf(planned[0]));
	}
	if (card.choice !== "discard")
		return {
			outcome: "kept",
			targets,
			detail: `the operator kept ${targets.join(", ")} (${mergeCardCauseNote(card.cause)}); nothing discarded`,
		};
	let replanned: PlannedDiscardTarget[];
	try {
		replanned = planAll(planned.map((i) => i.ref));
	} catch (err) {
		return refused(`the operator chose Delete, but ${firstErrorLine(err)}`, targets, hintOf(planned[0]));
	}
	for (const [idx, shown] of planned.entries()) {
		const fresh = replanned[idx];
		if (fresh?.kind === shown.kind && fresh.label === shown.label && fresh.pin === shown.pin) continue;
		const moved =
			fresh?.kind === "task" && shown.kind === "task" && fresh.label === shown.label && fresh.plan.tip !== shown.plan.tip;
		const why = moved
			? `${shown.label} moved while the card was open (${shown.plan.tip.slice(0, 9)} -> ${fresh.plan.tip.slice(0, 9)})`
			: `${shown.label} changed while the card was open`;
		return refused(`the operator chose Delete, but ${why}`, targets, hintOf(shown));
	}
	const summaries: string[] = [];
	const done: string[] = [];
	for (const [idx, item] of replanned.entries()) {
		const remote = item.kind === "task" ? taskWorktreeRemote(item.plan.root, item.plan.runId) : null;
		const res = item.kind === "task" ? discardTaskLandResult(item.plan) : await discardCompeteResult(item.plan);
		if (res.ok) {
			const stayed = item.kind === "task" ? await releaseKeptRemoteTaskWorktree(item.plan.worktree, remote) : null;
			summaries.push(stayed === null ? res.summary : `${res.summary}; ${stayed}`);
			done.push(item.label);
			continue;
		}
		if (done.length === 0 && !res.partial)
			return refused(`the operator chose Delete, but ${res.reason}`, targets, hintOf(item));
		const rest = replanned.slice(idx + 1).map((i) => i.label);
		const head =
			done.length > 0
				? `the operator chose Delete; discarded ${done.join(", ")} (${summaries.join("; ")}), then failed on ${item.label}: ${res.reason}`
				: `the operator chose Delete, but ${item.label} only partially deleted: ${res.reason}`;
		return {
			outcome: "partial",
			targets: done.length > 0 ? done : [item.label],
			detail: `${head}${rest.length > 0 ? `; left ${rest.join(", ")} untouched` : ""}; preview remaining targets with \`pancode fleet land ${hintOf(item)} --discard\``,
		};
	}
	return { outcome: "discarded", targets, detail: summaries.join("; ") };
}

function authoringRecipeId(
	agents: DispatchRuntime["core"]["agents"],
	record: ReturnType<ReturnType<typeof runResultReader>>["record"],
	landing: Pick<TaskLandPlan, "commits" | "uncommitted" | "tip">,
): string | undefined {
	const settled = record?.settled;
	if (settled == null || (settled.executionRole !== "builder" && settled.executionRole !== "recovery")) return undefined;
	const worktree = record?.result?.state === "resolved" ? record.result.value.worktree : null;
	if (
		landing.commits.length !== 1 ||
		landing.uncommitted !== 0 ||
		worktree?.commit !== landing.tip ||
		(worktree.changedPaths?.length ?? 0) === 0
	) {
		return undefined;
	}
	const recipe = agents.get(settled.agentId);
	return recipe !== null && recipe.capabilityClass !== "verification" && recipe.capabilityClass !== "read-only"
		? recipe.id
		: undefined;
}

async function executeLandKeptTask(
	rt: DispatchRuntime,
	mergeCardQueue: ReturnType<typeof createMergeCardQueue>,
	input: {
		ref: string;
		cwd: string;
		signal?: AbortSignal;
		agentId?: string;
	},
): Promise<DispatchLandOutcome> {
	const { options } = rt;
	const { getEffectiveSettings, getProtectedArtifactState } = rt.core;
	const refused = (why: string, allowManualHint = true): DispatchLandOutcome => ({
		outcome: "refused",
		detail: allowManualHint
			? `${why}; nothing landed, and the operator can land it with \`pancode fleet land ${input.ref}\``
			: `${why}; nothing landed`,
	});
	const operator = cardOperatorFor(rt, "Land card");
	if (typeof operator === "string") return refused(operator);
	const protectedNow = (): string[] => getProtectedArtifactState().artifacts.map((artifact) => artifact.path);
	const planNow = (): TaskLandPlan =>
		planTaskLand({
			root: input.cwd,
			ref: input.ref,
			mode: "merge",
			allowedParents: allowedWorktreeParents(getEffectiveSettings()?.fleet?.worktrees?.root ?? "disk", input.cwd),
		});
	let plan: TaskLandPlan;
	let runRecord: ReturnType<ReturnType<typeof runResultReader>>["record"];
	let hostVerification:
		| ReturnType<typeof storedHostVerificationForRun>
		| ReturnType<typeof storedHostVerificationForLand>;
	try {
		plan = planNow();
		const settlement = taskWorktreeSettlement(plan.root, plan.runId);
		const verificationRunId = resolveSettledAttemptRunId(plan.root, plan.runId, undefined, settlement);
		runRecord = runResultReader()(verificationRunId).record;
		hostVerification =
			storedHostVerificationForRun(verificationRunId, undefined, settlement) ?? storedHostVerificationForLand(runRecord);
		const verificationRefusal = hostVerificationLandRefusal(plan.branch, hostVerification);
		if (verificationRefusal !== null)
			return { ...refused(`cannot land: ${verificationRefusal}`, false), branch: plan.branch };
		const refusal = hostLandRefusal(plan, protectedNow(), hostVerification);
		if (refusal !== null) return { ...refused(`cannot land: ${refusal}`), branch: plan.branch };
	} catch (error) {
		return refused(error instanceof Error ? error.message : String(error));
	}
	const shown = landCardPin(plan);
	const runResult = runRecord?.result;
	const unrunPackageChecks = runResult?.state === "resolved" ? runResult.value.refusedPackageChecks : undefined;
	const cardHostVerification: LandCardHostVerification | undefined =
		hostVerification === undefined
			? undefined
			: {
					status: hostVerification.status ?? "skipped",
					...(typeof hostVerification.reason === "string" ? { reason: hostVerification.reason } : {}),
					...(hostVerification.unavailableCount !== undefined
						? { unavailableCount: hostVerification.unavailableCount }
						: {}),
					checks: hostVerification.checks ?? [],
				};
	let card: MergeCardOutcome;
	try {
		card = await mergeCardQueue(() =>
			askLandCard(
				{ ask: operator.ask, ...(input.signal !== undefined ? { signal: input.signal } : {}) },
				{
					branch: plan.branch,
					destination: plan.destination,
					commits: plan.commits,
					changed: plan.changed,
					uncommitted: plan.uncommitted,
					...(unrunPackageChecks !== undefined ? { unrunPackageChecks } : {}),
					...(cardHostVerification !== undefined ? { hostVerification: cardHostVerification } : {}),
				},
			),
		);
	} catch (error) {
		reportDispatchDiagnostic(`land card for ${plan.runId}`, error);
		return { ...refused("the Land card could not be shown"), branch: plan.branch };
	}
	if (card.choice !== "land")
		return {
			outcome: "kept",
			branch: plan.branch,
			detail: `the operator kept ${plan.branch} (${mergeCardCauseNote(card.cause)}); nothing landed`,
		};
	try {
		// The card waits as long as the operator takes, so the branch, its worktree, the destination and
		// protection are all read again here, and Land holds only for what the card showed.
		const landing = planNow();
		const moved = landCardPinDrift(landing, shown);
		if (moved !== null) return { ...refused(`the operator chose Land, but ${moved}`), branch: plan.branch };
		const latestSettlement = taskWorktreeSettlement(landing.root, landing.runId);
		const latestVerificationRunId = resolveSettledAttemptRunId(landing.root, landing.runId, undefined, latestSettlement);
		const latestRecord = runResultReader()(latestVerificationRunId).record;
		const latestHostVerification =
			storedHostVerificationForRun(latestVerificationRunId, undefined, latestSettlement) ??
			storedHostVerificationForLand(latestRecord) ??
			hostVerification;
		const latestVerificationRefusal = hostVerificationLandRefusal(landing.branch, latestHostVerification);
		if (latestVerificationRefusal !== null) {
			return {
				...refused(`the operator chose Land, but ${latestVerificationRefusal}`, false),
				branch: plan.branch,
			};
		}
		const refusal = hostLandRefusal(landing, protectedNow(), latestHostVerification);
		if (refusal !== null) return { ...refused(`the operator chose Land, but ${refusal}`), branch: plan.branch };
		await options?.beforeLandSnapshot?.(input.cwd).catch(() => undefined);
		const remote = taskWorktreeRemote(landing.root, landing.runId);
		const landAgentId = input.agentId ?? authoringRecipeId(rt.core.agents, latestRecord ?? runRecord, landing);
		const result = await executeTaskLand(landing, landAgentId === undefined ? {} : { agentId: landAgentId });
		const stayed = await releaseKeptRemoteTaskWorktree(landing.worktree, remote);
		return {
			outcome: "landed",
			branch: landing.branch,
			detail: `${result.landed !== null ? `landed ${result.landed.slice(0, 9)} on ${landing.destination}` : `nothing new to land on ${landing.destination}`} on the operator's Land; ${result.detail}${stayed !== null ? `; ${stayed}` : ""}`,
		};
	} catch (error) {
		return {
			...refused(`the operator chose Land, but ${error instanceof Error ? error.message : String(error)}`),
			branch: plan.branch,
		};
	}
}

export function createGrantDesk(rt: DispatchRuntime) {
	const { context, options } = rt;
	const { getEffectiveSettings, monotonicNow, now, withLiveAutonomy } = rt.core;
	// Phase D: the trusted broker for worker asks routed to the main agent. It
	// is process-local, like the workers it answers.
	// Contained yolo never waits for the operator, so its worker asks and
	// operator rails are answered as unattended even where a person could be.
	const grantAttended = (): boolean =>
		options?.workerPermissionResponder === true && !operatorContainedYolo(withLiveAutonomy(getEffectiveSettings()));
	// One merge card is on screen at a time. A batch can withhold several
	// members, each waits its turn here while the members that merge cleanly
	// have already landed.
	const mergeCardQueue = createMergeCardQueue();
	const runOperatorCard = async <T>(
		run: ActiveRun,
		label: string,
		releaseSlotWhenAlone: boolean,
		open: (deps: MergeCardDeps) => Promise<T>,
	): Promise<T | null> => {
		const operator = options?.operatorAsk;
		if (operator === undefined || !operator.available()) return null;
		// Contained yolo never waits on a card: the merge stays withheld, its branch preserved, as headless.
		if (operatorContainedYolo(withLiveAutonomy(getEffectiveSettings()))) return null;
		if (run.aborted) return null;
		if (releaseSlotWhenAlone) {
			// The worker has exited and nothing runs on its lease, but the assignment holds a slot until settlement.
			// Release it so a lone dispatch is not queued behind an idle slot. Keep the slot when a sibling is queued or
			// active: releasing would admit it into this checkout while Merge lands (the writer lease refuses only an
			// overlapping writer from another dispatch call, never one beside a worktree run, so it would not stop it),
			// and a batch's members share one checkout.
			const siblingsShareCheckout =
				rt.capacity.pendingCapacity.size > 0 ||
				rt.capacity.capacityAdmission.queuedCount() > 0 ||
				rt.capacity.preAdmissionCount() > 0 ||
				[...rt.runs.active.values()].some((other) => other.runId !== run.runId);
			if (!siblingsShareCheckout) rt.capacity.capacityAdmission.releaseAssignment(rt.control.controlRootOf(run.runId));
		}
		const { signal } = rt.control.cancellationFor(rt.control.controlRootOf(run.runId));
		// The worker has exited, so its heartbeat and pid say nothing about this run. Mark the run as waiting on the
		// operator and vouch for it with the orchestrator pid so the watchdog and peers do not treat it as stale or dead.
		const workerPid = rt.runs.ledger?.get(run.runId)?.pid ?? null;
		run.awaitingOperator = true;
		rt.runs.ledger?.update(run.runId, {
			status: "running",
			pid: process.pid,
			heartbeatAt: new Date(now()).toISOString(),
			outcomeDetail: `awaiting operator: ${label}`,
		});
		try {
			return await mergeCardQueue(async () => {
				// A card queued behind others can outlive its run.
				if (run.aborted) return null;
				// An attended operator decides in their own time, like a permission prompt: a card that settled itself
				// after two minutes vanished with no word on screen. Esc and run cancel still settle on the safe default.
				return open({ ask: operator.ask, signal });
			});
		} catch (error) {
			// A card that cannot be shown falls back to the safe default, same as unattended.
			reportDispatchDiagnostic(`${label} for ${run.runId}`, error);
			return null;
		} finally {
			run.awaitingOperator = false;
			rt.runs.ledger?.update(run.runId, { pid: workerPid, outcomeDetail: null });
		}
	};
	const askWithheldMerge = (run: ActiveRun, input: MergeCardInput) =>
		runOperatorCard(run, "merge card", true, (deps) => askMergeCard(deps, input));
	const askRefusedCheck = (run: ActiveRun, input: RefusedCheckCardInput) =>
		runOperatorCard(run, "package check card", false, (deps) => askRefusedCheckCard(deps, input));
	// `dispatch land`: the agent asks, the operator answers a Land card, and the
	// host lands the branch with fleet land's checks, so a sandboxed agent never
	// needs a sandbox escape to land a branch the operator approves.
	const landKeptTask = (input: {
		ref: string;
		cwd: string;
		signal?: AbortSignal;
		agentId?: string;
	}): Promise<DispatchLandOutcome> => executeLandKeptTask(rt, mergeCardQueue, input);
	const grantRunFallbacks = new Map<string, "deny" | "fail">();
	const grantPendingListeners = new Set<(view: WorkerGrantView) => void>();
	const grantView = (record: GrantRecord): WorkerGrantView => ({
		requestId: record.requestId,
		runId: record.runId,
		rootRunId: record.rootRunId,
		attempt: record.attempt,
		agentId: record.agentId,
		tool: record.tool,
		actionClass: record.actionClass,
		approvalAuthority: record.approvalAuthority,
		state: record.state,
		execution: record.execution,
		...(record.issuer !== undefined ? { issuer: record.issuer } : {}),
		summary: record.summary,
		...(record.target !== undefined ? { target: record.target } : {}),
		reasons: [...record.reasons],
		createdAt: new Date(record.createdAt).toISOString(),
		// A window this process runs ends the request well before its record's ceiling.
		deadlineAt: new Date(
			record.state === "pending"
				? now() + (workerApprovalWindows.read(record.requestId)?.remainingMs ?? record.deadlineAt - now())
				: record.deadlineAt,
		).toISOString(),
		...(record.reason !== undefined ? { reason: record.reason } : {}),
		...(record.forwardedByMain === true ? { forwardedByMain: true as const } : {}),
		...(record.reviewer !== undefined ? { reviewer: record.reviewer } : {}),
	});
	/**
	 * Answers another PanCode process gave through a run's grant records, by request id, until their resolution is
	 * published: the resolution then names that process instead of reading like this process's own card.
	 */
	const answeredElsewhere = new Map<string, ForeignAnswerOrigin>();
	const answeredElsewhereReason = (decision: "approve" | "deny", origin: ForeignAnswerOrigin): string =>
		`${decision === "approve" ? "approved" : "denied"} by the operator in another PanCode process (pid ${origin.pid}${origin.host !== null ? ` on ${origin.host}` : ""})`;
	const publishGrantChange = (record: GrantRecord, previous: GrantState | null): void => {
		const origin = `worker:${record.runId}`;
		const fallback = grantRunFallbacks.get(record.runId) ?? "deny";
		if (record.state !== "pending") workerApprovalWindows.settle(record.requestId);
		const requested = (escalation: boolean): void => {
			emitApproval(context.bus, "approval.requested", {
				tool: record.tool,
				actionClass: record.actionClass,
				...(record.ownerSessionId !== null ? { sessionId: record.ownerSessionId } : {}),
				requestedBy: record.runId,
				requestId: record.requestId,
				origin,
				agentId: record.agentId,
				summary: record.summary,
				...(record.target !== undefined ? { target: record.target } : {}),
				...(record.consequence !== undefined ? { consequence: [...record.consequence] } : {}),
				reasons: [...record.reasons],
				timeoutMs: workerApprovalWindows.read(record.requestId)?.remainingMs ?? Math.max(0, record.deadlineAt - now()),
				fallback,
				escalation,
				// Why a forwarded request reached the operator, such as changed git hooks, leads its reasons.
				...(record.forwardedByMain === true && record.reason !== undefined
					? { reasons: [record.reason, ...record.reasons] }
					: {}),
				approvalAuthority: record.approvalAuthority,
				...(record.forwardedByMain === true ? { forwardedByMain: true } : {}),
				...(record.reviewer !== undefined ? { reviewer: record.reviewer } : {}),
			});
		};
		if (previous === null) {
			// Opened before the card is told, so its first frame already reads this window.
			if (record.windowMs !== undefined) {
				workerApprovalWindows.open({
					runId: record.runId,
					agentId: record.agentId,
					requestId: record.requestId,
					windowMs: record.windowMs,
					fallback,
					decider:
						record.approvalAuthority === "operator" ? "operator" : record.reviewer === "safety-judge" ? "judge" : "main",
					deny: () => {
						grantBroker.expire(record.requestId);
						return true;
					},
					extend: (holdMs) => rt.runs.active.get(record.runId)?.holdPermission?.(record.workerRequestId, holdMs) ?? false,
				});
			}
			// An operator rail goes straight to the operator's card when this
			// process has one; an ordinary ask waits for the main agent, whose
			// dispatch call yields on it.
			requested(record.approvalAuthority === "operator" && grantAttended());
			// The safety judge decides a judge-routed ask, so the main agent is not woken for it.
			if (record.approvalAuthority === "main" && record.reviewer === undefined) {
				const view = grantView(record);
				for (const listener of grantPendingListeners) {
					try {
						listener(view);
					} catch {
						// A listener failure never changes the record; the model still reaches it through monitor.
					}
				}
			}
			return;
		}
		if (previous === "pending" && record.state === "pending") {
			// The main agent approved below yolo: the operator decides, with the
			// main agent's request as provenance.
			if (record.forwardedByMain === true && record.approvalAuthority === "main") {
				// The time so far went to the judge or the main agent, so the person gets the whole window.
				workerApprovalWindows.handToOperator(record.requestId);
				requested(true);
			}
			return;
		}
		if (record.state === previous || record.state === "executing") return;
		const status =
			record.state === "denied" || record.state === "canceled"
				? "denied"
				: record.state === "expired"
					? "expired"
					: record.issuer !== undefined
						? "granted"
						: "denied";
		const decidedBy =
			record.state === "expired"
				? "timeout"
				: record.state === "canceled"
					? "revoked"
					: record.issuer !== undefined
						? record.issuer === "operator" && answeredElsewhere.has(record.requestId)
							? "operator:another-process"
							: record.forwardedByMain === true && record.issuer === "operator"
								? "operator:forwarded-by-main"
								: record.reviewer === "safety-judge" && record.issuer === "main"
									? "safety-judge"
									: record.issuer
						: "worker";
		answeredElsewhere.delete(record.requestId);
		emitApproval(context.bus, "approval.resolved", {
			status,
			tool: record.tool,
			requestId: record.requestId,
			...(record.ownerSessionId !== null ? { sessionId: record.ownerSessionId } : {}),
			origin,
			decidedBy,
			actionClass: record.actionClass,
			...(record.reason !== undefined ? { reason: record.reason } : {}),
			requestedBy: record.runId,
			...(record.state === "expired" ? { fallback } : {}),
			grant: {
				attempt: record.attempt,
				authority: record.approvalAuthority,
				...(record.issuer !== undefined ? { issuer: record.issuer } : {}),
				execution: record.execution,
				state: record.state,
			},
		});
	};
	const grantBroker = createGrantBroker({
		now,
		deliver: (record, decision, reason, cause) => {
			const parked = rt.retry.writeRootPark.deliver(record, decision, reason);
			if (parked !== null) return parked;
			const run = rt.runs.active.get(record.runId);
			if (run?.resolvePermission === undefined) return false;
			return run.resolvePermission(
				record.workerRequestId,
				decision,
				{
					attemptToken: record.attemptToken,
					attempt: record.attempt,
					argDigest: record.argDigest,
					issuer: record.issuer ?? "operator",
					runId: record.runId,
					grantId: record.requestId,
					reason: reason.slice(0, 300),
				},
				cause,
			);
		},
		onChange: (record, previous) => {
			projectGrant(record, (runId) => rt.runs.ledger?.get(runId)?.ledgerLocator);
			publishGrantChange(record, previous);
		},
	});
	// Cross-process fleet state (M11): run-directory records for this process's runs and asks, and, where a person can
	// answer, the live runs and held asks of other PanCode processes on this state directory.
	const crossProcessFleet = createCrossProcessFleet({
		bus: context.bus,
		isLocalRun: (runId) => rt.runs.active.has(runId) || rt.control.currentAssignmentRun(runId) !== null,
		grantBinding: (requestId) => {
			const record = grantBroker.get(requestId);
			return record === null ? null : { attempt: record.attempt, argDigest: record.argDigest };
		},
		resolve: (runId, requestId, decision, answeredBy) => {
			answeredElsewhere.set(requestId, answeredBy);
			try {
				rt.contract.contract.resolveWorkerPermission?.(runId, requestId, decision);
			} catch (error) {
				answeredElsewhere.delete(requestId);
				throw error;
			}
		},
		follow: options?.workerPermissionResponder === true,
	});
	/** Asks a fork adopted from the parked session that held them, by request id; a brokered ask's record holds its own. */
	const adoptedAsks = new Map<string, { runId: string; sessionId: string }>();
	/**
	 * The session an ask belongs to when that is not the current one, which alone may answer it, else null. An ask
	 * whose holder is an ancestor of the current session is orphaned: one process runs one session, so the holder is
	 * parked and the ask lives only here. The fork adopts it the way it inherits a collect (bt-11), and from then on
	 * the parent no longer holds it. Steering and cancelling the run stay with the session that dispatched it.
	 */
	function foreignAskOwner(runId: string, requestId: string): string | null {
		const brokered = grantBroker.get(requestId);
		const ownerSessionId =
			brokered?.ownerSessionId ??
			adoptedAsks.get(requestId)?.sessionId ??
			rt.control.currentAssignmentRun(runId)?.req.ownerSessionId ??
			null;
		const current = rt.contract.contract.owner?.();
		if (ownerSessionId === null || current === undefined || ownerSessionId === current.sessionId) return null;
		if (current.sessionId === null || !dispatchOwnership(current).inherits({ sessionId: ownerSessionId })) {
			return ownerSessionId;
		}
		if (brokered === null) adoptedAsks.set(requestId, { runId, sessionId: current.sessionId });
		else if (grantBroker.adopt(requestId, current.sessionId) === null) return ownerSessionId;
		return null;
	}
	const dropAdoptedAsks = (runId: string): void => {
		for (const [requestId, adopted] of adoptedAsks) if (adopted.runId === runId) adoptedAsks.delete(requestId);
	};
	const heldAskRefusal = (holder: string, runId: string): string =>
		`the ask is held by session ${holder} (run '${runId}'); only that session can answer it. /resume ${holder} to answer it`;
	/** Sessions a fork parked, whose brokered asks wait for the fork's open to adopt or revoke them. */
	const forkParkedSessionIds: Array<string | null> = [];
	/** The current session adopts every brokered ask an ancestor left pending, so its main agent and card see them. */
	const adoptOrphanedGrants = (): void => {
		for (const record of grantBroker.list({ state: "pending" })) foreignAskOwner(record.runId, record.requestId);
	};
	const workerApprovalWindows = createWorkerApprovalWindows({
		now: monotonicNow,
		onChange: ({ runId, agentId, requestId }, view) => {
			const owner = foreignAskOwner(runId, requestId);
			context.bus.emit("run.progressed", {
				runId,
				agentId,
				event: {
					type: "pancode_permission_window",
					payload: {
						requestId,
						held: view.held,
						expiresAt: now() + view.remainingMs,
						fallback: view.fallback,
						decider: view.decider,
						...(owner !== null ? { owner } : {}),
					},
				},
			});
		},
	});
	const grantUnsubscribes: Array<() => void> = [];

	/** Phase D revocation subscriptions, held until stop(). */
	function subscribeGrantRevocation(): void {
		grantUnsubscribes.push(
			context.bus.subscribe("session.parked", (payload) => {
				// A fork adopts what its parent held (bt-11); the fork's own open, next, revokes only what it did not adopt.
				if (payload.reason === "fork") {
					forkParkedSessionIds.push(payload.sessionId);
					return;
				}
				grantBroker.revokeSession(
					payload.sessionId,
					`the owning session was ${payload.reason === "close" ? "closed" : "parked"}`,
				);
			}),
			// A fork, or a /resume back to the dispatching session, changes who may answer an open ask.
			context.bus.subscribe("session.created", () => {
				adoptOrphanedGrants();
				for (const sessionId of forkParkedSessionIds.splice(0)) {
					grantBroker.revokeSession(sessionId, "the owning session was parked");
				}
				workerApprovalWindows.republish();
			}),
			context.bus.subscribe("session.reattached", () => {
				adoptOrphanedGrants();
				workerApprovalWindows.republish();
			}),
			context.bus.subscribe("session.ended", () => {
				const sessions = new Set(grantBroker.list({ state: "pending" }).map((record) => record.ownerSessionId));
				for (const sessionId of sessions) grantBroker.revokeSession(sessionId, "the owning session ended");
			}),
			context.bus.subscribe("turn.aborted", () => {
				const sessionId = options?.getSessionId?.() ?? null;
				const batches = listDetachedBatches().filter(
					(batch) => batch.sessionId === sessionId && (sessionId !== null || batch.cwd === process.cwd()),
				);
				const detachedAssignments = new Set(batches.flatMap((batch) => batch.runs.map((run) => run.assignmentId)));
				// #425: detached permission requests belong to their assignments, beyond a foreground cancel.
				for (const grant of grantBroker.list({ sessionId, state: "pending" })) {
					if (!detachedAssignments.has(grant.rootRunId) && rt.runs.active.get(grant.runId)?.detached !== true) {
						grantBroker.revokeRun(grant.runId, "the owning main turn was cancelled");
					}
				}
			}),
		);
	}

	function disposeGrants(): void {
		for (const unsubscribe of grantUnsubscribes.splice(0)) unsubscribe();
		grantBroker.dispose();
		crossProcessFleet.dispose();
		workerApprovalWindows.dispose();
	}

	return {
		adoptedAsks,
		answeredElsewhere,
		answeredElsewhereReason,
		askRefusedCheck,
		askWithheldMerge,
		crossProcessFleet,
		disposeGrants,
		discardKeptTasks: (input: Parameters<typeof runDiscardKeptTasks>[2]) =>
			runDiscardKeptTasks(rt, mergeCardQueue, input),
		dropAdoptedAsks,
		foreignAskOwner,
		grantAttended,
		grantBroker,
		grantPendingListeners,
		grantRunFallbacks,
		grantView,
		heldAskRefusal,
		landKeptTask,
		subscribeGrantRevocation,
		workerApprovalWindows,
	};
}
