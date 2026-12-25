// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The ACP server's runtime-event and job forwarding: the bus subscriptions that turn engine events into session updates. */

import { readContextOperation } from "../core/context-operation.js";
import { readDispatchScopeNotice } from "../core/dispatch-scope-notice.js";
import type { JobRecord } from "../core/job-types.js";
import type {
	BudgetAlertPayload,
	CompactionPayload,
	ContextWarningPayload,
	DispatchCompletedPayload,
	DispatchEnqueuedPayload,
	DispatchFailedPayload,
	DispatchProgressPayload,
	DispatchStartedPayload,
	EvidenceAssessedPayload,
	LoopBlockedPayload,
	ProviderHealthPayload,
	ToolBudgetExceededPayload,
} from "../core/telemetry/live-events.js";
import { jobHasUnresolvedCleanup, jobIsComplete } from "../domains/scheduling/index.js";
import { budgetBlockFrame } from "./budget-notice.js";
import { ACP_MAX_JOBS } from "./runtime.js";
import { createAcpRuntimeNoticeRelay, subscribeAcpNotices } from "./runtime-notice.js";
import { safeStoredIdentifier, safeStoredString } from "./server-bounds.js";
import type { DispatchRunTrack } from "./server-event-frames.js";
import {
	ACP_MAX_DISPATCH_ID_BYTES,
	ACP_MAX_DISPATCH_PROGRESS_EVENTS,
	ACP_MAX_EVENT_TEXT_BYTES,
	ACP_MAX_EVIDENCE_TAG_BYTES,
	ACP_MAX_EVIDENCE_TAGS,
	ACP_MAX_JOB_EVIDENCE_BYTES,
	ACP_MAX_SCOPE_NOTICE_BYTES,
	dispatchIdentity,
	jobEventPayload,
	lifecycleFrame,
	readResult,
	runEndPayload,
	runResultMeta,
	safeCount,
	trackDispatchRun,
} from "./server-event-frames.js";
import { ACP_MAX_SESSION_ID_BYTES } from "./server-guards.js";
import type { AcpForwardableEventKind, AcpJobNotice, AcpJobNoticeHandoff } from "./server-options.js";
import type { AcpServerScope } from "./server-scope.js";
import {
	ACP_MAX_TOOL_CALL_AGENTS,
	ORCHESTRATOR_UPDATE_META,
	openWireIdFor,
	sendUpdate,
	toolCallUpdateMeta,
} from "./server-tool-updates.js";
import type { AcpSelfTurn, AcpToolCallStatus } from "./types.js";
import {
	ACP_EGGS_META_KEY,
	ACP_EVENT_NOTIFICATION,
	ACP_MAX_CHUNK_BYTES,
	ACP_MAX_CONNECTION_ID_BYTES,
	ACP_MEMORY_META_KEY,
	ACP_NOTICE_META_KEY,
	ACP_SELF_TURN_META_KEY,
} from "./types.js";

/** Display-safe, bounded unsolicited notice text for ACP clients (never raw command stdout/stderr/cwd/argv). */
function safeAcpJobTransitionText(
	kind: "paused" | "persistence" | "ended" | "delivery_failed",
	job: JobRecord,
	commandCleanupBlocked?: boolean,
): string {
	const runs = `${job.starts} run${job.starts === 1 ? "" : "s"}`;
	const inspect = `/loop status ${job.id} for details`;
	if (kind === "persistence") return `job ${job.id}: could not save state; ${inspect}`;
	if (kind === "paused") {
		const ownUnresolved = jobHasUnresolvedCleanup(job);
		if (ownUnresolved) {
			return commandCleanupBlocked === false
				? `job ${job.id}: paused (subprocess cleanup unresolved; resume blocked); ${inspect}`
				: `job ${job.id}: paused (subprocess cleanup unresolved; command launches blocked in this host); ${inspect}`;
		}
		if (
			job.spec.runner.kind === "command" &&
			(commandCleanupBlocked === true ||
				(commandCleanupBlocked === undefined &&
					job.pendingReason !== null &&
					/blocked by unresolved\b.*cleanup/iu.test(job.pendingReason)))
		) {
			return `job ${job.id}: paused (command launches blocked in this host by unresolved subprocess cleanup); ${inspect}`;
		}
		const last = job.history.at(-1)?.evidence;
		const why =
			last?.errorClass === "permission"
				? "approval or permission required"
				: job.consecutiveFailures >= 3
					? "paused after repeated failures"
					: "paused";
		return `job ${job.id}: ${why}; /loop resume ${job.id} to restart`;
	}
	if (kind === "delivery_failed") {
		const target = job.delivery?.kind === "main_turn" ? "follow-up turn" : "notice";
		return `job ${job.id}: ${target} ${job.delivery?.state ?? "failed"}; ${inspect}`;
	}
	switch (job.reason) {
		case "count": {
			if (job.spec.until !== null) return `job ${job.id}: stopped after ${runs} before condition matched; ${inspect}`;
			const last = job.history.at(-1)?.evidence;
			const unfinished =
				job.delivery?.continuation !== undefined
					? job.delivery.state !== "delivered"
					: last !== undefined && last !== null && last.outcome !== "succeeded" && last.outcome !== "noop";
			if (unfinished) return `job ${job.id}: ended after ${runs} (last run failed); ${inspect}`;
			return `job ${job.id}: finished after ${runs}`;
		}
		case "condition":
			return `job ${job.id}: ended (condition met after ${runs})`;
		case "deadline":
			return `job ${job.id}: ended at deadline after ${runs}; ${inspect}`;
		case "failure":
			return `job ${job.id}: ${job.spec.runner.kind === "mcp_event" ? "ended (event subscription failed)" : "ended after repeated failures"}; ${inspect}`;
		case "canceled":
			return `job ${job.id}: canceled after ${runs}`;
		default:
			return `job ${job.id}: ended after ${runs}`;
	}
}

function safeAcpErrorText(error: unknown): string {
	try {
		return error instanceof Error ? String(error.message) : String(error);
	} catch {
		return "non-convertible error value";
	}
}

function safeAcpDiagnose(diagnostics: ((line: string) => void) | undefined, line: string): void {
	try {
		diagnostics?.(line);
	} catch {
		/* Diagnostic reporting must never disrupt ACP handoff receipts or lifecycle transitions. */
	}
}

function createAcpJobNotices(scope: AcpServerScope, currentSessionId: () => string | null) {
	const { options } = scope;
	let closed = false;
	let bindingEpoch = 0;
	let bindingAbort = new AbortController();
	const isBindingLive = (owner: { sessionId: string; cwd: string; generation: string }): boolean => {
		if (
			closed ||
			options.transport.closed ||
			typeof options.transport.sendNotification !== "function" ||
			!scope.handshake.initialized
		) {
			return false;
		}
		const sessionId = currentSessionId();
		if (sessionId === null || scope.closingSessions.has(sessionId)) return false;
		return owner.sessionId === sessionId && owner.cwd === scope.canonicalCwd;
	};
	const canDeliver = (owner: { sessionId: string; cwd: string; generation: string }): boolean => {
		if (!isBindingLive(owner)) return false;
		const epoch = bindingEpoch;
		let isOwner = false;
		try {
			isOwner = options.commands?.isCurrentJobOwner?.(owner) === true;
		} catch (error: unknown) {
			safeAcpDiagnose(options.diagnostics, `job owner check failed: ${safeAcpErrorText(error)}`);
			return false;
		}
		if (!isOwner) return false;
		// Recheck after the callback: a reentrant session/close, rebind or transport close
		// replaces bindingAbort and marks the session closing while returning control here.
		return bindingEpoch === epoch && isBindingLive(owner);
	};
	const deliver = async (notice: AcpJobNotice, signal?: AbortSignal): Promise<AcpJobNoticeHandoff> => {
		if (typeof options.transport.sendNotification !== "function") {
			return { handedOff: false, reason: "ACP transport does not confirm notification output handoff." };
		}
		const owner = notice.owner;
		const epoch = bindingEpoch;
		if (!canDeliver(owner) || bindingEpoch !== epoch) {
			return { handedOff: false, reason: "No live ACP client session is bound to receive the job notice." };
		}
		const text = safeStoredString(notice.safeText, ACP_MAX_JOB_EVIDENCE_BYTES);
		if (text.trim().length === 0) {
			return { handedOff: false, reason: "Job notice text was empty after sanitization." };
		}
		const level = notice.level === "warn" ? "warning" : "info";
		const key = notice.key;
		const sessionId = owner.sessionId;
		const send = options.transport.sendNotification;
		if (typeof send !== "function") {
			return { handedOff: false, reason: "ACP transport does not confirm notification output handoff." };
		}
		if (bindingEpoch !== epoch || !isBindingLive(owner) || owner.sessionId !== sessionId) {
			return { handedOff: false, reason: "No live ACP client session is bound to receive the job notice." };
		}
		const effectiveSignal = signal === undefined ? bindingAbort.signal : AbortSignal.any([bindingAbort.signal, signal]);
		const result = await send.call(
			options.transport,
			"session/update",
			{
				sessionId,
				update: {
					sessionUpdate: "session_info_update",
					_meta: {
						[ACP_NOTICE_META_KEY]: {
							level,
							text,
							key,
						},
					},
				},
			},
			effectiveSignal,
		);
		if (!result.handedOff) {
			let reason: string;
			try {
				const rawReason: unknown = result.reason;
				reason = typeof rawReason === "string" ? rawReason : safeAcpErrorText(rawReason);
			} catch {
				reason = "ACP notification handoff failed";
			}
			safeAcpDiagnose(options.diagnostics, `job notice handoff failed: ${reason}`);
			return { handedOff: false, reason };
		}
		return {
			handedOff: true,
			summary: "Condition notice handed off to ACP client output (peer rendering unconfirmed).",
		};
	};
	const cancelQueued = (): void => {
		if (closed) return;
		bindingEpoch += 1;
		bindingAbort.abort(new Error("ACP session binding changed"));
		bindingAbort = new AbortController();
	};
	const detachSink = options.bindJobNoticeSink?.({ canDeliver, deliver, cancelQueued });
	// Lifecycle transitions reach ACP on `session_info_update` `_meta["pancode/notice"]` even without `job.changed`
	// opt-in; suppress redundant match/condition-ended prose when `deliver()` already handed off the match notice.
	const onJobTransition: Parameters<NonNullable<NonNullable<typeof options.commands>["bindJobTransitions"]>>[0] = (
		notice,
		job,
	) => {
		if (closed) return;
		if (notice.kind === undefined || notice.kind === "matched") return;
		if (!canDeliver(job.owner)) return;
		if (
			notice.kind === "ended" &&
			job.reason === "condition" &&
			job.delivery?.kind === "notice" &&
			job.delivery.state === "delivered"
		) {
			return;
		}
		void deliver({
			level: notice.level === "warn" ? "warn" : "info",
			safeText: safeAcpJobTransitionText(notice.kind, job, options.commands?.commandCleanupBlocked?.()),
			key: `job:${notice.kind}:${job.id}`,
			owner: job.owner,
		}).catch((error: unknown) => {
			safeAcpDiagnose(options.diagnostics, `job notice handoff failed: ${safeAcpErrorText(error)}`);
		});
	};
	let transitions: { reset(): void; dispose(): void } | undefined;
	const bindTransitions = (): void => {
		try {
			transitions = options.commands?.bindJobTransitions?.(onJobTransition);
		} catch (error: unknown) {
			safeAcpDiagnose(options.diagnostics, `job transition subscription failed: ${safeAcpErrorText(error)}`);
		}
	};
	bindTransitions();
	return {
		cancelQueued,
		reset: () => {
			if (closed) return;
			cancelQueued();
			if (transitions === undefined) {
				bindTransitions();
				return;
			}
			try {
				transitions.reset();
			} catch (error: unknown) {
				safeAcpDiagnose(options.diagnostics, `job transition baseline reset failed: ${safeAcpErrorText(error)}`);
			}
		},
		unbind: () => {
			if (closed) return;
			closed = true;
			bindingEpoch += 1;
			bindingAbort.abort(new Error("ACP transport closed"));
			detachSink?.();
			transitions?.dispose();
		},
	};
}

export function createAcpServerEvents(scope: AcpServerScope) {
	const { options } = scope;
	let eventSequence = 0;
	let eventStreamDisposed = false;
	/**
	 * Per-run progress counters for the forwarded dispatch stream, insertion
	 * ordered. A terminal event removes its run; the cap evicts the oldest live
	 * run rather than refusing the newest, so a leaked run cannot starve the
	 * board of the run an operator is actually watching.
	 */
	const dispatchProgress = new Map<string, DispatchRunTrack>();
	/** The newest record seen per job, so a turn bracket reuses the controller's own figures. Bounded. */
	const lastJobs = new Map<string, JobRecord>();
	/** Owning session id per run from `run.enqueued`/`run.started`, so late frames stay session-scoped across close and reload. */
	const runSessions = new Map<string, string>();
	const setBounded = <V>(map: Map<string, V>, key: string, value: V, max: number): void => {
		map.delete(key);
		map.set(key, value);
		if (map.size > max) {
			const oldest = map.keys().next();
			if (!oldest.done) map.delete(oldest.value);
		}
	};
	const currentSessionId = (): string | null => scope.activeSessionId ?? scope.boundSessionId;
	const matchesSession = (eventSessionId: string | null | undefined): boolean => {
		const current = currentSessionId();
		return current !== null && (eventSessionId == null || eventSessionId === current);
	};
	const matchesRun = (runId: string, eventSessionId?: string | null): boolean =>
		matchesSession(eventSessionId ?? runSessions.get(runId));
	const startRun = (
		phase: "enqueued" | "started",
		payload: DispatchEnqueuedPayload | DispatchStartedPayload,
		context: { sessionId?: string | null } | undefined,
	) => {
		const identity = dispatchIdentity(payload);
		if (identity === null) return null;
		const owner = payload.sessionId ?? context?.sessionId;
		if (typeof owner === "string" && owner.length > 0) setBounded(runSessions, identity.runId, owner, 512);
		if (!matchesRun(identity.runId, owner)) return null;
		return trackDispatchRun(dispatchProgress, lifecycleFrame(phase, identity.runId)) ? identity : null;
	};
	const finishRun = (
		kind: "run.completed" | "run.failed",
		payload: DispatchCompletedPayload | DispatchFailedPayload,
		context: { sessionId?: string | null } | undefined,
	): void => {
		const identity = dispatchIdentity(payload);
		if (identity === null || !matchesRun(identity.runId, payload.sessionId ?? context?.sessionId)) return;
		runSessions.delete(identity.runId);
		trackDispatchRun(dispatchProgress, lifecycleFrame("ended", identity.runId, payload.outcome));
		forwardEvent(
			kind,
			null,
			true,
			runEndPayload(kind, identity, payload),
			runResultMeta(identity.runId, readResult(identity.runId, false)),
		);
	};
	/**
	 * Sends one frame of the opt-in stream. Every forwarded channel goes through
	 * here so the envelope, the sequence, and the opt-in check cannot drift per
	 * channel. Nothing is sent before a session exists: the envelope's
	 * `sessionId` is the client's only way to bind a fact to what it is showing.
	 */
	const forwardEvent = (
		kind: AcpForwardableEventKind,
		turnId: string | null,
		terminal: boolean,
		payload: Record<string, unknown>,
		meta?: Record<string, unknown>,
	): void => {
		const sessionId = currentSessionId();
		if (!scope.handshake.initialized || !scope.handshake.enabledEventKinds.has(kind) || sessionId === null) return;
		eventSequence += 1;
		try {
			options.transport.notify(ACP_EVENT_NOTIFICATION, {
				version: 1,
				workspaceInstanceId: scope.workspaceInstanceId,
				sessionId,
				turnId,
				sequence: eventSequence,
				kind,
				terminal,
				payload,
				...(meta !== undefined ? { _meta: meta } : {}),
			});
		} catch {
			safeAcpDiagnose(options.diagnostics, "failed to send an opted-in ACP event");
		}
	};

	const unsubscribeEvents: Array<() => void> = [];
	// Runtime notices cross as session metadata like startup hints, never on stderr, which a client keeps only as a crash tail.
	const runtimeNotices = createAcpRuntimeNoticeRelay((sessionId, notice) =>
		options.transport.notify("session/update", {
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				_meta: { [ACP_NOTICE_META_KEY]: { ...notice, text: safeStoredString(notice.text, ACP_MAX_CHUNK_BYTES) } },
			},
		}),
	);
	const noticeSession = () => (scope.handshake.initialized ? currentSessionId() : null);
	const jobNotices = createAcpJobNotices(scope, currentSessionId);
	const unbindJobNotices = (): void => jobNotices.unbind();
	/** True only while this job's scheduled turn has been shown to the client and not yet released. */
	const jobTurnOpen = (jobId: string): boolean =>
		scope.machineLease !== null &&
		scope.machineLease.jobId === jobId &&
		scope.machineLease.active.scheduled?.opened === true;
	/** Sends one job's canonical record. */
	const forwardJob = (job: JobRecord, complete: boolean): void => {
		const projected = jobEventPayload(job, complete, jobTurnOpen(job.id), options.commands?.jobSpend?.(job.id) ?? null);
		if (projected === null) return;
		forwardEvent("job.changed", null, complete, projected);
	};
	/**
	 * Re-sends the held record to open or close the turn bracket; the controller's own change follows when it commits.
	 * Mail starts a turn with no job record, so its bracket crosses as session metadata instead.
	 */
	const forwardJobTurn = (jobId: string): void => {
		if (eventStreamDisposed || options.transport.closed || noticeSession() === null) return;
		const job = lastJobs.get(jobId) ?? options.commands?.jobs?.().find((candidate) => candidate.id === jobId);
		if (job !== undefined) {
			if (scope.handshake.enabledEventKinds.has("job.changed")) forwardJob(job, jobIsComplete(job));
			return;
		}
		forwardSelfTurn({ open: jobTurnOpen(jobId) });
	};
	const forwardSelfTurn = (turn: AcpSelfTurn): void => {
		const sessionId = noticeSession();
		if (options.transport.closed || sessionId === null) return;
		options.transport.notify("session/update", {
			sessionId,
			update: { sessionUpdate: "session_info_update", _meta: { [ACP_SELF_TURN_META_KEY]: turn } },
		});
	};
	if (options.mcpCapabilities?.onPromptsChanged !== undefined) {
		unsubscribeEvents.push(
			options.mcpCapabilities.onPromptsChanged(() => {
				const sessionId = noticeSession();
				if (sessionId !== null) scope.commands.announceCommands(sessionId);
			}),
		);
	}
	if (options.bus !== undefined) {
		const bus = options.bus;
		const sessionMeta = (owner: string | null, meta: Record<string, unknown>) => {
			const sessionId = noticeSession();
			if (sessionId === null || owner !== sessionId) return;
			options.transport.notify("session/update", {
				sessionId,
				update: { sessionUpdate: "session_info_update", _meta: meta },
			});
		};
		unsubscribeEvents.push(
			bus.subscribe("context.pruned", (_payload, context) => {
				if (matchesSession(context?.sessionId)) scope.telemetry.contextFolded();
			}),
			subscribeAcpNotices(bus, runtimeNotices, noticeSession, (sessionId) => scope.commands.announceCommands(sessionId)),
			bus.subscribe("session.eggs_changed", (event) =>
				sessionMeta(event.sessionId, { [ACP_EGGS_META_KEY]: event.active }),
			),
			bus.subscribe("session.title_changed", (event) => {
				const sessionId = noticeSession();
				if (sessionId === null || event.sessionId !== sessionId) return;
				options.transport.notify("session/update", {
					sessionId,
					update: { sessionUpdate: "session_info_update", title: event.title },
				});
			}),
			bus.subscribe("memory.guardian_changed", (event) =>
				sessionMeta(event.sessionId, { [ACP_MEMORY_META_KEY]: { state: event.state } }),
			),
			bus.subscribe("budget.alerted", (payload: BudgetAlertPayload) => {
				// The stop parks the request inside the running prompt, so it crosses
				// as that prompt's notice chunk, figures beside the text (#424). Between
				// prompts nothing is parked and the alert has no turn to belong to.
				const active = scope.activePromptState;
				const sessionId = currentSessionId();
				if (active === null || active.cancelled || sessionId === null) return;
				const frame = budgetBlockFrame(payload);
				if (frame === null) return;
				sendUpdate(options.transport, sessionId, active, frame.update, { ...ORCHESTRATOR_UPDATE_META, ...frame.meta });
			}),
			bus.subscribe("turn.aborted", (payload) => {
				const active = scope.activePromptState;
				if (active !== null && !active.cancelled && (payload.source === "loop_guard" || payload.source === "autonomy"))
					active.guardStopped = true;
			}),
			bus.subscribe("safety.loop_blocked", (payload: LoopBlockedPayload) => {
				// Loop blocks describe the turn that is running, so unlike a dispatch
				// run they are meaningless outside one.
				if (scope.activePromptState === null) return;
				if (
					!Number.isSafeInteger(payload.repeatCount) ||
					payload.repeatCount < 1 ||
					!Number.isSafeInteger(payload.blocksThisTurn) ||
					payload.blocksThisTurn < 1 ||
					!Number.isSafeInteger(payload.budget) ||
					payload.budget < 1 ||
					!(["block", "lockout", "stop"] as ReadonlyArray<string>).includes(payload.disposition) ||
					payload.interrupted !== (payload.disposition === "stop")
				) {
					return;
				}
				const tool = safeStoredString(payload.tool, 64).trim();
				if (tool.length === 0) return;
				forwardEvent("safety.loop_blocked", safeStoredIdentifier(payload.turnId, ACP_MAX_SESSION_ID_BYTES), false, {
					toolCallId: null,
					tool,
					repeatCount: payload.repeatCount,
					blocksThisTurn: payload.blocksThisTurn,
					budget: payload.budget,
					disposition: payload.disposition,
					interrupted: payload.interrupted,
					shape: null,
				});
			}),
			bus.subscribe("run.enqueued", (payload: DispatchEnqueuedPayload, context) => {
				const identity = startRun("enqueued", payload, context);
				if (identity === null) return;
				forwardEvent("run.enqueued", null, false, {
					...identity,
					origin: safeStoredIdentifier(payload.requestOrigin, 64),
					attempt: null,
				});
			}),
			bus.subscribe("run.started", (payload: DispatchStartedPayload, context) => {
				const identity = startRun("started", payload, context);
				if (identity === null) return;
				// A run started by a tool call this turn already put on the wire is
				// the one place the harness knows which agent produced a tool
				// segment. Record it and re-announce the call so a client can label
				// the segment while the worker is still running.
				attributeRunToToolCall(payload.parentToolCallId, identity);
				forwardEvent("run.started", null, false, {
					...identity,
					origin: safeStoredIdentifier(payload.requestOrigin, 64),
					attempt: safeCount(payload.attempt),
				});
			}),
			bus.subscribe("run.progressed", (payload: DispatchProgressPayload, context) => {
				const identity = dispatchIdentity(payload);
				if (identity === null || !matchesRun(identity.runId, context?.sessionId)) return;
				const state = trackDispatchRun(dispatchProgress, lifecycleFrame("progressed", identity.runId));
				if (state === null || state.capped) return;
				state.count += 1;
				const capped = state.count > ACP_MAX_DISPATCH_PROGRESS_EVENTS;
				if (capped) state.capped = true;
				// The worker/ACP event that triggered this crossed a process boundary
				// and is typed `unknown`; none of it goes on the wire. What a board
				// needs is that the run is alive and roughly how much it has done.
				forwardEvent("run.progressed", null, false, {
					runId: identity.runId,
					agentId: identity.agentId,
					progressCount: state.count,
					truncated: capped,
				});
			}),
			bus.subscribe("run.completed", (payload: DispatchCompletedPayload, context) =>
				finishRun("run.completed", payload, context),
			),
			bus.subscribe("run.failed", (payload: DispatchFailedPayload, context) => finishRun("run.failed", payload, context)),
			bus.subscribe("evidence.assessed", (payload: EvidenceAssessedPayload, context) => {
				// The run's journal owner assesses it before sealing, so this arrives ahead of the run's
				// run.completed or run.failed and is not terminal (#434). Only the summary counters cross;
				// the finding prose stays in the run scope, and the tags are filtered to bounded identifiers
				// rather than truncated into new ones.
				const runId = safeStoredIdentifier(payload.runId, ACP_MAX_DISPATCH_ID_BYTES);
				if (runId === null || !matchesRun(runId, context?.sessionId)) return;
				const findings = Array.isArray(payload.findings) ? payload.findings : [];
				const tags = [...new Set(findings.map((finding) => finding.tag))]
					.map((tag) => safeStoredIdentifier(tag, ACP_MAX_EVIDENCE_TAG_BYTES))
					.filter((tag): tag is string => tag !== null)
					.slice(0, ACP_MAX_EVIDENCE_TAGS);
				forwardEvent("evidence.assessed", null, false, {
					runId,
					firstPassSuccess: payload.firstPassSuccess === true,
					findingCount: safeCount(findings.length),
					tags,
				});
			}),
			bus.subscribe("context.activity_changed", (payload) => {
				if (
					!payload.operation ||
					payload.operation.sessionId !== scope.boundSessionId ||
					payload.operation.cwd !== scope.canonicalCwd
				)
					return;
				const operation = readContextOperation(payload.operation);
				if (!operation) return;
				scope.contextActivity = {
					kind: payload.kind,
					phase: payload.phase,
					status: payload.status,
					at: payload.at,
					message: safeStoredString(payload.message, 1024),
					operation,
					...(payload.current === undefined ? {} : { current: payload.current }),
					...(payload.total === undefined ? {} : { total: payload.total }),
					...(payload.detail === undefined ? {} : { detail: safeStoredString(payload.detail, 1024) }),
					...(payload.stages === undefined ? {} : { stages: payload.stages }),
					...(payload.timing === undefined ? {} : { timing: payload.timing }),
				};
				forwardEvent("context.activity_changed", null, operation.outcome !== undefined, { ...scope.contextActivity });
			}),
			bus.subscribe("compaction.ended", (payload: CompactionPayload, context) => {
				if (!matchesSession(context?.sessionId)) return;
				const trigger = safeStoredIdentifier(payload.trigger, 64);
				if (trigger === null) return;
				forwardEvent("compaction.ended", null, false, {
					trigger,
					...(payload.outcome !== undefined ? { outcome: payload.outcome } : {}),
				});
			}),
			bus.subscribe("context.warning_raised", (payload: ContextWarningPayload, context) => {
				// Transition-only upstream, so this is a level edge, not a poll:
				// `warning: null` is the clear and has to cross as itself rather than
				// be dropped, or a client's banner never comes down.
				if (!matchesSession(context?.sessionId)) return;
				if (payload.warning !== null && typeof payload.warning !== "string") return;
				const warning = payload.warning === null ? null : safeStoredString(payload.warning, ACP_MAX_EVENT_TEXT_BYTES);
				forwardEvent("context.warning_raised", null, false, { warning: warning === "" ? null : warning });
			}),
			bus.subscribe("run.scope_notice_raised", (payload, context) => {
				// The same fields every other surface draws. The message is host-authored
				// prose about what a dispatch's scope entry did, so it crosses bounded;
				// the paths a prose-inferred notice lists stay behind.
				if (!matchesSession(context?.sessionId)) return;
				const notice = readDispatchScopeNotice(payload);
				if (notice === null) return;
				forwardEvent("run.scope_notice_raised", null, false, {
					code: notice.code,
					level: notice.level,
					message: safeStoredString(notice.message, ACP_MAX_SCOPE_NOTICE_BYTES),
				});
			}),
			bus.subscribe("safety.tool_budget_exceeded", (payload: ToolBudgetExceededPayload) => {
				// Bound to the turn that is running, like `safety.loop_blocked`: the
				// budget it names is per-turn and means nothing outside one.
				if (scope.activePromptState === null) return;
				const callsThisTurn = safeCount(payload.callsThisTurn);
				const softBudget = safeCount(payload.softBudget);
				const hardCeiling = safeCount(payload.hardCeiling);
				const tool = safeStoredString(payload.tool, 64).trim();
				if (callsThisTurn === null || softBudget === null || hardCeiling === null || tool.length === 0) return;
				forwardEvent(
					"safety.tool_budget_exceeded",
					safeStoredIdentifier(payload.turnId, ACP_MAX_SESSION_ID_BYTES),
					payload.interrupted === true,
					{ tool, callsThisTurn, softBudget, hardCeiling, interrupted: payload.interrupted === true },
				);
			}),
			bus.subscribe("provider.health_changed", (payload: ProviderHealthPayload) => {
				// `status.lastError` is provider prose that legitimately quotes URLs,
				// response bodies, and credentials-adjacent detail, so it stays behind
				// exactly as `run.failed`'s `outcomeDetail` does. What crosses is
				// the taxonomy a retry-visibility row needs.
				const connectionId = safeStoredIdentifier(payload.id, ACP_MAX_CONNECTION_ID_BYTES);
				const status = payload.status?.health?.status;
				if (
					connectionId === null ||
					!(["healthy", "degraded", "unknown", "down"] as ReadonlyArray<unknown>).includes(status)
				) {
					return;
				}
				forwardEvent("provider.health_changed", null, false, {
					connectionId,
					status,
					available: payload.status.available === true,
					latencyMs: safeCount(payload.status.health.latencyMs),
				});
			}),
			bus.subscribe("job.changed", (payload) => {
				// A job belongs to the session and workspace that created it. The bus is
				// process-wide, so a frame for any other owner is not this client's.
				const owner = payload.job?.owner;
				if (owner === undefined || owner.sessionId !== currentSessionId() || owner.cwd !== scope.canonicalCwd) return;
				setBounded(lastJobs, payload.job.id, payload.job, ACP_MAX_JOBS * 2);
				forwardJob(payload.job, payload.complete === true);
			}),
			bus.subscribe("session.parked", () => {
				jobNotices.cancelQueued();
			}),
			bus.subscribe("shutdown.requested", () => {
				jobNotices.cancelQueued();
			}),
			bus.subscribe("session.turn_switched", () => {
				jobNotices.reset();
			}),
			bus.subscribe("session.reattached", () => {
				jobNotices.reset();
			}),
		);
	}
	const cancelQueuedJobNotices = (): void => {
		jobNotices.cancelQueued();
	};
	const resetJobNotices = (): void => {
		jobNotices.reset();
	};
	const resetForSession = (): void => {
		dispatchProgress.clear();
		lastJobs.clear();
		jobNotices.reset();
	};
	const unsubscribeEventStream = (): void => {
		eventStreamDisposed = true;
		unbindJobNotices();
		for (const unsubscribe of unsubscribeEvents) unsubscribe();
		unsubscribeEvents.length = 0;
		dispatchProgress.clear();
		lastJobs.clear();
		runSessions.clear();
	};

	/**
	 * Records a delegated agent against the tool call that spawned it and
	 * re-announces that call so the attribution reaches the client while the
	 * worker is running. Nothing is minted here: an id with no open call this
	 * turn binds to nothing, exactly as on the permission path.
	 */
	function attributeRunToToolCall(
		parentToolCallId: string | undefined,
		identity: { runId: string; agentId: string; host: string | null },
	): void {
		const active = scope.activePromptState;
		if (active === null || scope.activeSessionId === null) return;
		if (parentToolCallId === undefined || parentToolCallId.length === 0) return;
		const wireId = openWireIdFor(active, parentToolCallId);
		if (wireId === null) return;
		const snapshot = active.toolCallSnapshots.get(wireId);
		if (snapshot === undefined) return;
		const agents = snapshot.agents ?? [];
		if (agents.length >= ACP_MAX_TOOL_CALL_AGENTS) return;
		if (agents.some((agent) => agent.runId === identity.runId)) return;
		agents.push({
			version: 1,
			role: "worker",
			agentId: identity.agentId,
			runId: identity.runId,
			...(identity.host !== null ? { host: identity.host } : {}),
		});
		snapshot.agents = agents;
		sendUpdate(
			options.transport,
			scope.activeSessionId,
			active,
			{
				sessionUpdate: "tool_call_update",
				toolCallId: wireId,
				title: snapshot.title,
				kind: snapshot.kind,
				status: "in_progress" satisfies AcpToolCallStatus,
			},
			toolCallUpdateMeta(snapshot),
		);
	}
	return {
		cancelQueuedJobNotices,
		forwardEvent,
		forwardJobTurn,
		forwardSelfTurn,
		jobTurnOpen,
		resetForSession,
		resetJobNotices,
		runtimeNotices,
		unbindJobNotices,
		unsubscribeEventStream,
	};
}

export type AcpServerEvents = ReturnType<typeof createAcpServerEvents>;
