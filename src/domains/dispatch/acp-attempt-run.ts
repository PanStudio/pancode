// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { acpDelegationCapabilities } from "../../acp/adapter.js";
import { sha256Hex } from "../../core/hash.js";
import { detectRunIdentity } from "../../core/run-identity.js";
import { isRecord } from "../../core/type-guards.js";
import type { SpawnedDelegation } from "./acp-attempt-state.js";
import { joinAttemptSeat } from "./attempt-ledger.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import {
	assignmentScopeFor,
	DEFAULT_ACP_STALL_TIMEOUT_MS,
	LOCAL_RUN_HOST,
	rootOriginFields,
	routeMoveFields,
	runProvenanceFields,
} from "./bundle-support.js";
import type { ActiveRun } from "./bundle-types.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { startDispatchEventPump } from "./event-pump.js";
import { withAttemptRole } from "./execution-role.js";
import { runLedgerProjection } from "./path-scope.js";
import { publishedLineage } from "./run-finish.js";
import type { RunEnvelope, RunLineage, RunResult } from "./types.js";

export async function openAcpRun(rt: DispatchRuntime, delegation: SpawnedDelegation) {
	const { recordingJournal } = rt.core;
	const { context } = rt;
	const {
		acp,
		budgetEnvelope,
		closeRunJournal,
		continuation,
		foldAcpEvent,
		hostRun,
		launch,
		runRegistryRef,
		lifecycle,
		observer,
		req,
		runJournal,
		runtimeId,
		steeringProvenance,
		connectionId,
		timing,
		tokenMeter,
		wireModelId,
	} = delegation;

	// The ACP process is already live; any failure to establish its tracking
	// row must not leave an orphaned agent holding a concurrency slot.
	let envelope!: RunEnvelope;
	let runningRowPersisted: Promise<void> = Promise.resolve();
	let lineage!: RunLineage;
	let identity!: ReturnType<typeof detectRunIdentity>;
	const acpEventBase = {
		agentId: req.agentId,
		task: req.task,
		requestOrigin: lifecycle.requestOrigin,
		connectionId,
		wireModelId,
		runtimeId,
		runtimeKind: "acp-delegation" as const,
	};
	try {
		envelope = runRegistryRef.create({
			projection: runLedgerProjection(req, lifecycle.pathScope),
			...(req.runIdHint !== undefined ? { id: req.runIdHint } : {}),
			agentId: req.agentId,
			executionRole: withAttemptRole(req.executionRole, req.lineage?.attempt ?? 0),
			requestOrigin: lifecycle.requestOrigin,
			...rootOriginFields(req),
			task: req.task,
			...(req.intent !== undefined ? { intent: structuredClone(req.intent) } : {}),
			connectionId,
			wireModelId,
			runtimeId,
			runtimeKind: "acp-delegation",
			timing,
			sessionId: req.ownerSessionId ?? null,
			cwd: lifecycle.cwd,
			sessionShellHash: lifecycle.sessionShellHash,
			dynamicHash: lifecycle.dynamicHash,
			promptSignature: lifecycle.promptSignature,
			toolSignature: lifecycle.toolSignature,
		});
		if (req.record === true)
			runRegistryRef.update(envelope.id, { recording: recordingJournal.start(envelope.id, LOCAL_RUN_HOST) });
		delegation.runIdForPermissionAudit = envelope.id;
		lineage = rt.control.lineageFor(req, envelope.id);
		const queuedAs = rt.capacity.adoptLaunchLease(req, launch, lineage);
		identity = detectRunIdentity();
		const seat = delegation.ledgerSeat;
		const joined =
			seat !== null &&
			joinAttemptSeat(seat, {
				agent: req.agentId,
				role: withAttemptRole(req.executionRole, req.lineage?.attempt ?? 0),
				run: envelope.id,
				...(queuedAs === envelope.id ? {} : { alias: queuedAs }),
				host: LOCAL_RUN_HOST.id,
				route: { connection: connectionId, model: wireModelId },
				capabilities: acp.capabilities?.() ?? acpDelegationCapabilities(lifecycle.agentConfig),
			});
		const ledgerLineage = publishedLineage(lineage, hostRun);
		// A reopened peer session still holds the prompt its first run sent, so the agent and its revision are that run's.
		const agent =
			continuation?.kind === "reopen"
				? continuation.agent
				: { instanceId: envelope.id, revisionHash: lifecycle.recipeRevisionHash };
		runRegistryRef.update(envelope.id, {
			...(joined ? { ledgerLocator: { ledger: seat.ref.id, collective: seat.ref.collective, member: seat.member } } : {}),
			...(agent !== undefined ? { agent } : {}),
			budget: budgetEnvelope,
			status: "running",
			pid: acp.pid,
			heartbeatAt: rt.heartbeat.heartbeatIso(acp.heartbeatAt),
			lineage: ledgerLineage,
			assignmentScope: assignmentScopeFor(req, ledgerLineage.depth),
			identity,
			host: LOCAL_RUN_HOST,
			...runProvenanceFields(req, lifecycle),
		});
		observer?.onAdmitted({
			runId: envelope.id,
			pid: acp.pid,
			runtimeKind: "acp-delegation",
		});
		// One durable write at start so sibling processes (pancode fleet status)
		// can observe the running row; finalization persists the terminal state.
		// Awaited only after `active` holds the run: an fsync wait here kept a
		// spawned retry out of `active`, so snapshot and abort could not see it.
		// A failed write leaves the row dirty for the terminal persist (#428).
		runningRowPersisted = rt.runs.persistLedgerInBackground(runRegistryRef, envelope.id);
		if (req.lineage !== undefined) {
			context.bus.emit(
				"run.enqueued",
				{
					runId: envelope.id,
					...acpEventBase,
					sessionId: req.ownerSessionId ?? null,
				},
				runJournal?.context,
			);
		}
		context.bus.emit(
			"run.started",
			{
				// The key order journals and the dispatch golden record: budget, run, session, then the identity.
				budget: budgetEnvelope,
				runId: envelope.id,
				sessionId: req.ownerSessionId ?? null,
				agentId: req.agentId,
				task: req.task,
				requestOrigin: lifecycle.requestOrigin,
				...rootOriginFields(req),
				...routeMoveFields(req, connectionId, wireModelId),
				connectionId,
				wireModelId,
				runtimeId,
				runtimeKind: "acp-delegation" as const,
				pid: acp.pid,
				processCommand: JSON.stringify([lifecycle.agentConfig.command, ...(lifecycle.agentConfig.args ?? [])]),
				assignmentId: lineage.rootRunId,
				assignmentScope: assignmentScopeFor(req, lineage.depth),
				attempt: lineage.attempt,
				...(req.parentToolCallId !== undefined ? { parentToolCallId: req.parentToolCallId } : {}),
			},
			runJournal?.context ?? rt.route.sinklessRunContext(envelope.id, req.ownerSessionId),
		);
	} catch (error) {
		// A capture started above would otherwise keep its manifest at "recording".
		if (envelope !== undefined) recordingJournal.terminal(envelope.id, "failed");
		try {
			acp.kill();
		} catch (killError) {
			reportDispatchDiagnostic("kill orphaned ACP agent after ledger failure", killError);
		}
		await closeRunJournal();
		launch.fail();
		throw error;
	}

	// Domain-owned ingestion starts here, whether or not any external
	// consumer ever iterates the returned stream: meters, tool stats, finish
	// contract state, permission audit events, and output capture fold in
	// the pump; consumers get a bounded replay tee.
	const eventPump = startDispatchEventPump(acp.events, foldAcpEvent, {
		onEvent: (event) => {
			if (isRecord(event) && event.type === "heartbeat") return;
			context.bus.emit("run.progressed", { runId: envelope.id, ...acpEventBase, event });
		},
		onError: (error) => {
			delegation.toolTelemetryIngestionErrors += 1;
			reportDispatchDiagnostic(`ingest events for run ${envelope.id}`, error);
		},
	});

	const startedAt = envelope.startedAt;
	// A peer that takes guidance as another prompt (agy 1.5.0 and later) gets a steer, recorded like a native one.
	const steerAcp =
		(send: (text: string) => boolean) =>
		(text: string): boolean => {
			const canonicalText = text.trim();
			if (delegation.steeringProvenanceClosed || canonicalText.length === 0 || !send(canonicalText)) return false;
			steeringProvenance.push({
				sequence: steeringProvenance.length + 1,
				bytes: Buffer.byteLength(canonicalText, "utf8"),
				contentHash: sha256Hex(canonicalText),
				sentAt: new Date().toISOString(),
				acknowledged: false,
			});
			return true;
		};

	const finalPromise = new Promise<RunResult>((res, rej) => {
		delegation.resolveFinal = res;
		delegation.rejectFinal = rej;
	});
	const activeRun: ActiveRun = {
		budget: budgetEnvelope,
		runId: envelope.id,
		req,
		ledgerSeat: delegation.ledgerSeat,
		abort: acp.abort,
		kill: acp.kill,
		...(acp.steer !== undefined ? { steer: steerAcp(acp.steer) } : {}),
		promise: acp.promise.then(
			() => undefined,
			() => undefined,
		),
		recipe: null,
		startedAt,
		timing,
		connectionId,
		wireModelId,
		runtimeId,
		runtimeKind: "acp-delegation",
		requestOrigin: lifecycle.requestOrigin,
		agentId: req.agentId,
		task: req.task,
		cwd: lifecycle.cwd,
		host: null,
		aborted: false,
		abortDetail: null,
		abortCause: null,
		stallKilled: false,
		stallTimeoutMs: lifecycle.agentConfig.stallTimeoutMs ?? DEFAULT_ACP_STALL_TIMEOUT_MS,
		peerQuestionOpen: () => delegation.peerQuestionsOpen > 0,
		// ACP delegation is admitted as unpriced.
		budgetExempt: true,
		lineage,
		...(hostRun === undefined ? {} : { hostRun }),
		heartbeatAt: acp.heartbeatAt,
		heartbeatStatus: "alive",
		meter: tokenMeter,
		finalPromise,
	};
	delegation.envelope = envelope;
	delegation.runningRowPersisted = runningRowPersisted;
	delegation.lineage = lineage;
	delegation.identity = identity;
	return { eventPump, startedAt, finalPromise, activeRun };
}
