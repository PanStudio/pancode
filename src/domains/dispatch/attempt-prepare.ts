// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import type { LedgerProposal } from "../../lib/worker-wire/agentives.js";
import type {
	WorkerGrantRequestFrame,
	WorkerHookEffect,
	WorkerHookRequest,
	WorkerModelLoad,
} from "../../lib/worker-wire/protocol.js";
import { restoreTaskWorktreeOverlay } from "../../tools/task-worktree-overlay.js";
import { createDirectiveRecorder } from "../agentives/index.js";
import { resolveClaudeLaunchCredential } from "../providers/auth/index.js";
import { mergeFlowRestrictions } from "../safety/information-flow.js";
import { type LedgerProposalAnswer, proposeFromSeat, submitFromSeat } from "./attempt-ledger.js";
import type { AdmittedAttempt } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { GRANT_DEADLINE_MARGIN_MS, operatorContainedYolo } from "./bundle-support.js";
import { type CheckoutSnapshot, takeCheckoutBaseline } from "./checkout-changes.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { envelopeForPermit } from "./envelope.js";
import { operatorAdmissionAutonomy } from "./envelope-stage.js";
import { decideJudgedGrant } from "./grant-decision.js";
import {
	assertWorkerIsolationAdmitted,
	type OpenWorkerModelRoute,
	openWorkerModelRoute,
} from "./model-route-binding.js";
import { createRunCallUsage } from "./run-call-usage.js";
import { assertMainGrantRoutable } from "./runtime-enforceability.js";
import { workerApprovalCeilingMs } from "./worker-approval-window.js";
import { adoptWorkerModelLoad } from "./worker-model-loads.js";
import { prelaunchNativeWorker, spawnNativeWorker, type WorkerSpec } from "./worker-spawn.js";
import { buildDispatchWorkerSpec, hookExtensionIds } from "./worker-spec.js";

export async function prepareAttemptWorker(rt: DispatchRuntime, attempt: AdmittedAttempt) {
	const { config, firstNotice, middleware, now, safety } = rt.core;
	const { options } = rt;
	let buildSpec: () => WorkerSpec;
	let modelRoute: OpenWorkerModelRoute | null = null;
	const {
		grantAttempt,
		judgeReachable,
		judgeRouted,
		launch,
		lifecycle,
		placed,
		placement,
		preparation,
		protectedArtifactState,
		req,
		sharedStoreGrant,
	} = attempt;

	try {
		if (!judgeRouted)
			assertMainGrantRoutable(req, lifecycle.connection.runtime, lifecycle.permit, placement?.host ?? null);
		if (grantAttempt !== undefined && placement?.spawn !== undefined && !judgeRouted) {
			throw new Error(
				"dispatch: fleet.permissions.mode=main routes worker asks to the main agent, but this placement launches through a remote transport, which cannot carry a bound grant yet; use fleet.permissions.mode escalate or deny for this work",
			);
		}
		const unhooked = rt.preview.assertWorkerHooksCarried(lifecycle.connection.runtime, lifecycle.admission.allowedTools);
		if (unhooked.length > 0) {
			const notice = `extension tool hooks of ${hookExtensionIds(unhooked)} do not run for ${lifecycle.connection.runtime.id} workers; their tool calls are unhooked`;
			if (firstNotice(`unhooked\0${notice}`)) options?.workerHooks?.notify?.(notice);
		}
		// Capacity admission may have waited. Resolve the subscription again at
		// launch so a CLI peer never starts with the queued snapshot's old token.
		const claudeLaunch = lifecycle.connection.runtime.auth === "claude-cli";
		const launchCredential = claudeLaunch
			? await resolveClaudeLaunchCredential(
					lifecycle.connection.connection.auth,
					process.env,
					preparation?.signal ? { signal: preparation.signal } : {},
				)
			: null;
		if (claudeLaunch && lifecycle.authProfile && !launchCredential) {
			throw new Error(
				"PanCode's Claude credential changed while this assignment was queued. Submit a new assignment with the intended account.",
			);
		}
		const launchAuthProfile = claudeLaunch
			? launchCredential && !launchCredential.profile.startsWith("env:")
				? launchCredential.profile
				: undefined
			: lifecycle.authProfile;
		const localPlacement = placement === null || placement.host.kind === "local";
		// D14: opened once per attempt, so a respawned spec names the same route; closed when the worker exits.
		const isolation = lifecycle.settings?.safety.workerIsolation;
		if (isolation === "process") {
			assertWorkerIsolationAdmitted(isolation, { connection: lifecycle.connection, localPlacement });
			modelRoute = await openWorkerModelRoute(rt.core.providers, lifecycle.connection, preparation?.signal);
		} else if ((placement?.spawn ?? rt.core.spawnWorker) === spawnNativeWorker) {
			// The run holds its capacity lease, so its process may start and load its modules while the spec is built.
			// A batch follower's loads during its prefix hold: the same peak memory, up to 15 s longer, for a sooner request.
			attempt.prelaunched = prelaunchNativeWorker(lifecycle.cwd, lifecycle.connection.runtimeResolution.apiFamily);
		}
		const routeBinding = modelRoute?.binding;
		const ledgerMember = attempt.ledgerSeat?.member;
		if (attempt.ledgerSeat !== null) {
			const { ledger, ref, member } = attempt.ledgerSeat;
			attempt.directives = createDirectiveRecorder({ ledger, collective: ref.collective, member });
		}
		buildSpec = () =>
			buildDispatchWorkerSpec(
				{
					req,
					...(sharedStoreGrant !== null ? { sharedStoreGrant } : {}),
					...(ledgerMember !== undefined ? { ledgerMember } : {}),
					role: lifecycle.runRole,
					pathScope: lifecycle.pathScope,
					connection: lifecycle.connection,
					admission: lifecycle.admission,
					recipe: lifecycle.recipe,
					systemPrompt: lifecycle.systemPrompt,
					dynamicPromptMessages: lifecycle.dynamicPromptMessages,
					...(lifecycle.scopedRules !== undefined && lifecycle.scopedRules.length > 0
						? { scopedRules: lifecycle.scopedRules }
						: {}),
					promptSignature: lifecycle.promptSignature,
					toolSignature: lifecycle.toolSignature,
					dynamicHash: lifecycle.dynamicHash,
					middlewareSnapshot: middleware.snapshot(),
					protectedArtifactState,
					flowRestrictions: options?.getFlowRestrictions?.() ?? null,
					...(options?.getFlowPolicy !== undefined ? { flowPolicy: options.getFlowPolicy() } : {}),
					apiKey: claudeLaunch ? launchCredential?.apiKey : lifecycle.apiKey,
					localPlacement,
					...(localPlacement && launchAuthProfile ? { authProfile: launchAuthProfile } : {}),
					...(routeBinding !== undefined ? { modelRoute: routeBinding } : {}),
					...(launchCredential?.expiresAt !== undefined ? { credentialExpiresAt: launchCredential.expiresAt } : {}),
					envelope: envelopeForPermit(lifecycle.envelope, lifecycle.permit),
					...(lifecycle.projectContext?.peerInstructions?.delivery === "single-source"
						? { skipRepositoryInstructions: true }
						: {}),
					budget: lifecycle.budget,
					...(lifecycle.settings ? { settings: lifecycle.settings } : {}),
					// Respawn reuses the admission-time sandbox; worker/entry.ts re-applies hook paths inside the worker.
					workerSandbox: lifecycle.workerSandbox,
					workerPermissionResponder:
						options?.workerPermissionResponder === true && !operatorContainedYolo(attempt.specAutonomySettings),
					permit: lifecycle.permit,
					...(grantAttempt !== undefined ? { grantAttempt } : {}),
					...(judgeRouted ? { judgeResponder: judgeReachable } : {}),
					mainAutonomy: operatorAdmissionAutonomy(attempt.specAutonomySettings),
					...(options?.workerHooks ? { extensionHooks: options.workerHooks.declarations() } : {}),
				},
				config ?? undefined,
			);
		attempt.spec = buildSpec();
	} catch (error) {
		modelRoute?.close();
		launch.fail();
		throw error;
	}
	// The agent ledger is orchestrator-owned. The worker sends a proposal and
	// nothing else; its author is the seat this process assigned and joined,
	// so no worker-supplied value can name one. The run joins once it has an
	// envelope, and the worker is already live before that, so a proposal
	// that lands in the gap is held in order and admitted the moment the seat
	// joins; its ack waits with it. The control lane bounds proposals per
	// attempt, which bounds the hold.
	const agentLedgerId = attempt.ledgerSeat?.board === true ? attempt.ledgerSeat.ref.id : null;
	attempt.unsubscribeAgentLedger = null;
	const heldLedgerPosts: Array<{
		proposal: LedgerProposal;
		flow?: FlowRestrictionSet;
		answer: (outcome: LedgerProposalAnswer) => void;
	}> = [];
	const submitAbort = new AbortController();
	const abortSubmit = (): void => submitAbort.abort();
	const admitLedgerPostNow = async (
		proposal: LedgerProposal,
		flow?: FlowRestrictionSet,
	): Promise<LedgerProposalAnswer> => {
		const seat = attempt.ledgerSeat;
		if (seat === null) return { refusal: "unavailable", reason: "this run has no agent ledger seat" };
		const carried = mergeFlowRestrictions(attempt.spec.flowRestrictions, flow);
		attempt.trustedFlow = mergeFlowRestrictions(attempt.trustedFlow, carried);
		try {
			if (proposal.body.kind === "submit") {
				const signals: AbortSignal[] = [submitAbort.signal];
				// A detached worker outlives the turn that started it, so only attached runs inherit the turn signal here.
				if (attempt.preparation?.signal !== undefined && attempt.preparation.detached !== true) {
					signals.push(attempt.preparation.signal);
				}
				const minDeadline = Math.min(
					seat.ledger.collective(seat.ref.collective)?.policy.limits.deadlineAt ?? Number.POSITIVE_INFINITY,
					attempt.preparation?.deadlineAt ?? Number.POSITIVE_INFINITY,
				);
				if (Number.isFinite(minDeadline)) signals.push(AbortSignal.timeout(Math.max(0, minDeadline - Date.now())));
				const submitSignal = signals.length === 1 ? submitAbort.signal : AbortSignal.any(signals);
				return await submitFromSeat(seat, proposal, attempt.trustedFlow ?? undefined, {
					projectCwd: lifecycle.cwd,
					...(req.taskWorktree === undefined ? {} : { taskWorktree: req.taskWorktree }),
					...(req.candidateWorktree === undefined ? {} : { candidateWorktree: req.candidateWorktree }),
					...(req.resolvedVerification === undefined ? {} : { resolvedVerification: req.resolvedVerification }),
					...(req.submissionSelect === undefined ? {} : { select: req.submissionSelect }),
					settings: lifecycle.settings,
					signal: submitSignal,
				});
			}
			return proposeFromSeat(seat, proposal, attempt.trustedFlow ?? undefined, lifecycle.cwd);
		} catch (error) {
			reportDispatchDiagnostic(`admit agent ledger proposal for ${seat.run ?? seat.attempt}`, error);
			return { refusal: "unavailable", reason: "the proposal could not be recorded" };
		}
	};
	// Serialize posts per attempt so an async submit (held or live) never lands after posts queued behind it.
	let ledgerPostTail: Promise<void> = Promise.resolve();
	const admitLedgerPost = (proposal: LedgerProposal, flow?: FlowRestrictionSet): Promise<LedgerProposalAnswer> => {
		const next = ledgerPostTail.then(() => admitLedgerPostNow(proposal, flow));
		ledgerPostTail = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	};
	const onLedgerPropose = (proposal: LedgerProposal, flow?: FlowRestrictionSet): Promise<LedgerProposalAnswer> => {
		if (attempt.ledgerSeat !== null && attempt.ledgerSeat.ingress !== null) return admitLedgerPost(proposal, flow);
		return new Promise<LedgerProposalAnswer>((answer) => {
			heldLedgerPosts.push({ proposal, ...(flow ? { flow } : {}), answer });
		});
	};
	// A model this worker loaded is this process's to release at exit, and
	// stays out of mid-session eviction until then (#379). The report is
	// checked against the admitted route, and the endpoint comes from this
	// process's own connection, so a worker can neither redirect the release nor
	// claim a model it was not dispatched to.
	const onModelLoaded = (load: WorkerModelLoad): void => {
		adoptWorkerModelLoad(load, {
			connection: lifecycle.connection.connection,
			runtime: lifecycle.connection.runtime,
			wireModelId: lifecycle.connection.wireModelId,
			host: placed,
		});
	};
	// A worker ask routed to the main agent enters the broker here, from the
	// control lane, bound to this attempt. A request the broker refuses is
	// denied at once rather than left to wait out its timeout.
	const onGrantRequest = (request: WorkerGrantRequestFrame): void => {
		if (grantAttempt === undefined) return;
		if (request.attemptToken !== grantAttempt.attemptToken || request.attempt !== grantAttempt.attempt) {
			reportDispatchDiagnostic(
				`run ${attempt.runIdForPermissionAudit ?? "pending"}`,
				new Error("dropped a grant request that names another attempt"),
			);
			return;
		}
		const denyAtOnce = (reason: string): void => {
			attempt.sendToWorker?.({
				type: "permission_decision",
				requestId: request.requestId,
				decision: "deny",
				binding: { ...grantAttempt, argDigest: request.argDigest, issuer: "operator", reason },
			});
		};
		const runId = attempt.runIdForPermissionAudit;
		if (runId === null) {
			denyAtOnce("the run was not registered yet");
			return;
		}
		const opened = rt.grants.grantBroker.open({
			workerRequestId: request.requestId,
			runId,
			rootRunId: attempt.lineage.rootRunId,
			attempt: request.attempt,
			attemptToken: grantAttempt.attemptToken,
			ownerSessionId: req.ownerSessionId ?? null,
			agentId: req.agentId,
			...(request.toolCallId !== undefined ? { toolCallId: request.toolCallId } : {}),
			tool: request.tool,
			actionClass: request.actionClass,
			approvalAuthority: request.authority,
			argDigest: request.argDigest,
			effect: request.effect,
			cwd: lifecycle.cwd,
			permitTools: lifecycle.permit.ceiling.tools,
			summary: request.summary,
			...(request.target !== undefined ? { target: request.target } : {}),
			...(request.consequence !== undefined ? { consequence: [...request.consequence] } : {}),
			reasons: request.reasons,
			// A window this process runs ends the request and a hold can reach the
			// ceiling. Otherwise the broker expires a little before the worker's own
			// timer, so the denial it sends is the one that settles the request.
			...(attempt.spec.escalation?.backstopMs !== undefined
				? { deadlineAt: now() + workerApprovalCeilingMs(request.timeoutMs), windowMs: request.timeoutMs }
				: { deadlineAt: now() + Math.max(1_000, request.timeoutMs - GRANT_DEADLINE_MARGIN_MS) }),
			...(judgeReachable && request.authority === "main" ? { reviewer: "safety-judge" as const } : {}),
			...(request.mcpTool !== undefined ? { mcpTool: request.mcpTool } : {}),
		});
		if (!opened.ok) {
			denyAtOnce(opened.reason);
			return;
		}
		if (opened.record.reviewer === "safety-judge")
			void decideJudgedGrant(
				{ grantAttended: rt.grants.grantAttended, grantBroker: rt.grants.grantBroker, options, safety },
				opened.record,
				req.turnConstraints,
			);
	};
	// A worker's call waits on its answer, so every request is answered, with
	// the hook's own failure policy when it cannot run.

	const workerHooks = options?.workerHooks;
	const onHookRequest = (request: WorkerHookRequest): void => {
		if (workerHooks === undefined) return;
		void workerHooks
			.evaluate(request, {
				runId: attempt.runIdForPermissionAudit,
				sessionId: req.ownerSessionId ?? null,
				// A task worktree stands for the checkout it was cut from; any other worker for its dispatch cwd.
				sourceRoot: req.taskWorktree?.root ?? lifecycle.cwd,
			})
			// evaluate never rejects by contract; if it does, the call still gets an
			// answer by the stricter of the dispatched hook's policies, as the
			// worker would decide a lost one, only without waiting out its deadline.
			.catch((error: unknown): ReadonlyArray<WorkerHookEffect> => {
				const hook = attempt.spec.extensionHooks?.find((entry) => entry.id === request.hookId);
				if (hook !== undefined && hook.onError !== "block" && hook.onTimeout !== "block") return [];
				const reason = `${request.hookId} could not be evaluated (${error instanceof Error ? error.message : String(error)})`;
				return request.point === "before_tool"
					? [{ kind: "block_tool", reason: `${reason}; the gate fails closed` }]
					: [
							{
								kind: "annotate_tool_result",
								message: `${reason}; the tool already ran, so its result carries this warning`,
								severity: "warn",
							},
						];
			})
			.then((effects) => attempt.answerHook?.({ type: "hook_result", requestId: request.requestId, effects }))
			.catch(() => {
				// send reports its own failures as a channel failure; the worker then decides the call by its policy.
			});
	};
	// Every run in the current checkout keeps its measured delta on the receipt, so a tool runtime's worker whose
	// write record is incomplete still counts its edits there and in the exit summary (bt-11). The test-removal
	// check and slate acceptance below keep reading it for a subprocess runtime only.
	// Taken off the event loop and awaited before the worker gets its spec; runs spawned against this cwd meanwhile
	// share it. PanCode's own loop changes nothing in a run without write roots, commands or MCP servers.
	const { exec, write } = attempt.spec.envelope;
	const cannotWrite =
		lifecycle.runtimeKind === "http" &&
		write.mode === "none" &&
		exec.shell === "none" &&
		exec.checks === "none" &&
		attempt.spec.permit.ceiling.mcp === undefined;
	const checkoutBaselineTaken =
		req.taskWorktree === undefined && !cannotWrite ? takeCheckoutBaseline(lifecycle.cwd) : null;
	const checkoutBaseline: CheckoutSnapshot | null = null;

	// A held follower's worker starts after its run row exists; this moves the row onto the real process.
	const heldFollower = false;
	attempt.onFollowerStarted = null;
	// Kept so a follower released before its run row exists still gets that row's start bookkeeping.
	attempt.followerWorker = null;
	// A held follower joins its batch's board once its worker can take deliveries.
	const subscribeHeldBoard: (() => void) | null = null;
	attempt.peerOverlay = null;
	const restorePeerOverlay = (): void => {
		if (attempt.peerOverlay === null) return;
		try {
			const discarded = restoreTaskWorktreeOverlay(attempt.peerOverlay);
			const context = lifecycle.projectContext;
			if (discarded.length > 0 && context?.peerInstructions !== undefined) {
				lifecycle.projectContext = { ...context, peerInstructions: { ...context.peerInstructions, discarded } };
			}
		} catch (error) {
			// The skip-worktree mark stays on what was not put back, so the landing still leaves it out.
			reportDispatchDiagnostic(`restore peer instructions in task worktree ${req.taskWorktree?.runId}`, error);
		}
		attempt.peerOverlay = null;
	};
	const callUsage = attempt.spec.telemetryContext ? createRunCallUsage(attempt.spec.telemetryContext) : undefined;

	// How the worker loop ended, once known; a failed finalization still settles the run journal with it.

	const closeRunJournal = async () => {
		try {
			await attempt.runJournal?.close();
		} finally {
			await attempt.parentJournal?.release();
		}
	};
	attempt.buildSpec = buildSpec;
	attempt.checkoutBaseline = checkoutBaseline;
	attempt.heldFollower = heldFollower;
	attempt.subscribeHeldBoard = subscribeHeldBoard;
	return {
		modelRoute,
		agentLedgerId,
		abortSubmit,
		heldLedgerPosts,
		admitLedgerPost,
		onLedgerPropose,
		onModelLoaded,
		onGrantRequest,
		onHookRequest,
		checkoutBaselineTaken,
		restorePeerOverlay,
		callUsage,
		closeRunJournal,
	};
}
