// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Copilot prompt-cache keepalive replay.
 *
 * While a Copilot turn waits on PanCode tools, the active SDK conversation is parked in `awaiting-tools` and
 * `session.send` has no per-send `maxTokens` cap and bills a premium request. Instead, keepalive flushes the active
 * session's `events.jsonl`, clones the history strictly before its last `assistant.turn_start` into a throwaway
 * session directory, resumes that clone with `modelCapabilities: { limits: { max_output_tokens: outputTokens } }`
 * and rejecting tool handlers, runs `session.rpc.sendMessages({ messages: [] })`, and aborts on the first
 * `assistant.usage` so auto-continuation never fires a second call.
 *
 * Fail-closed billing guard: if the `events.jsonl` layout check fails, or if the refresh's usage metrics show
 * `premiumDelta > 0` (or cannot verify `premiumDelta === 0`), keepalive disables itself for the rest of that
 * PanCode session with one diagnostic line and never opens a fresh billable session.
 */

import { randomUUID } from "node:crypto";
import type { Api, Model, Tool, Usage } from "@earendil-works/pi-ai";
import type { CopilotSession, Tool as CopilotTool, SessionEvent } from "@github/copilot-sdk";
import { writeDiagnostic } from "../../../core/diagnostics.js";
import type { CopilotSessionOrigin } from "../../../core/telemetry/session-vocabulary.js";
import { COPILOT_CLIENT_NAME, holdCopilotClient } from "../client.js";
import {
	cloneCopilotSessionEventsForKeepalive,
	createCopilotSessionFs,
	removeCopilotSessionRecords,
} from "../session-fs.js";
import type { Conversation } from "./conversation.js";
import type { ReasoningEffort } from "./open.js";
import type { CopilotStepBilling } from "./step.js";

/** Upper bound on waiting for a keepalive clone's metrics or RPC cleanup. */
const KEEPALIVE_METRICS_TIMEOUT_MS = 1_000;
const KEEPALIVE_RPC_TIMEOUT_MS = 3_000;
const KEEPALIVE_CALL_TIMEOUT_MS = 30_000;

/** PanCode sessions whose Copilot keepalive latched off after a billing or layout check failure. */
const disabledSessions = new Set<string>();
const parkedReplies = new WeakMap<object, { conversation: Conversation; synced: string[] }>();

export function bindCopilotKeepalive(reply: object, conversation: Conversation): void {
	parkedReplies.set(reply, { conversation, synced: conversation.synced });
}

/** Clear the per-session disable latch when a PanCode session's Copilot conversations are disposed. */
export function clearDisabledCopilotKeepalive(sessionId: string): void {
	disabledSessions.delete(sessionId);
}

function disableSession(sessionId: string, reason: string): void {
	if (disabledSessions.has(sessionId)) return;
	disabledSessions.add(sessionId);
	writeDiagnostic(`[pancode:keepalive] disabled for Copilot session ${sessionId}: ${reason}\n`);
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
			totalUncomputed: true,
		} as Usage["cost"],
	};
}

export interface CopilotKeepaliveReplayResult {
	stopReason: string;
	errorMessage?: string;
	usage: Usage;
	responseId?: string;
	responseModel?: string;
	responseModelIdObservation?: { state: "reported"; reportedModelId: string } | { state: "not-reported" };
	copilotBilling?: CopilotStepBilling;
	copilotContinuation?: "delta" | "full";
	copilotSession?: CopilotSessionOrigin;
	/** Set when keepalive latched off for this session so the scheduler stops permanently without re-logging. */
	copilotKeepaliveDisabled?: boolean;
}

function errorReply(
	message: string,
	disabled = false,
	stopReason: "error" | "aborted" = "error",
): CopilotKeepaliveReplayResult {
	return {
		stopReason,
		errorMessage: message,
		usage: emptyUsage(),
		...(disabled ? { copilotKeepaliveDisabled: true } : {}),
	};
}

function rejectingTools(tools: ReadonlyArray<Tool>): CopilotTool[] {
	return tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: JSON.parse(JSON.stringify(tool.parameters ?? { type: "object", properties: {} })) as Record<
			string,
			unknown
		>,
		overridesBuiltInTool: true,
		skipPermission: true,
		defer: "never" as const,
		handler: () => Promise.reject(new Error("Keepalive replay does not execute tools")),
	}));
}

function completedWithin<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<T>((resolve) => {
		timer = setTimeout(() => resolve(fallback), ms);
		timer.unref?.();
	});
	return Promise.race([work.catch(() => fallback), expired]).finally(() => clearTimeout(timer));
}

async function readCloneMetrics(
	session: CopilotSession,
): Promise<{ premium: number | null; nano: number | null } | null> {
	const metrics = await completedWithin(session.rpc.usage.getMetrics(), KEEPALIVE_METRICS_TIMEOUT_MS, null);
	if (metrics === null) return null;
	const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
	return { premium: num(metrics.totalPremiumRequestCost), nano: num(metrics.totalNanoAiu) };
}

function finiteCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Replay the active Copilot `awaiting-tools` conversation's last request in a throwaway cloned session with
 * `max_output_tokens: outputTokens` and zero premium requests. Never opens a fresh billable session.
 */
export async function replayCopilotCacheKeepalive(
	model: Model<Api>,
	sessionId: string | undefined,
	outputTokens: number,
	turnSignal: AbortSignal,
	reply: object | undefined,
): Promise<CopilotKeepaliveReplayResult> {
	const key = sessionId ?? "default";
	if (disabledSessions.has(key)) return errorReply("Copilot keepalive is disabled for this session", true);
	if (turnSignal.aborted) return errorReply("Request was aborted", false, "aborted");
	const parked = reply && parkedReplies.get(reply);
	const active = parked?.conversation;
	if (
		!active ||
		active.key !== key ||
		active.model !== model.id ||
		active.disposed ||
		active.busy ||
		active.keepalive ||
		active.state !== "awaiting-tools" ||
		active.synced !== parked.synced
	) {
		return errorReply("No awaiting-tools Copilot conversation is active for keepalive replay");
	}
	const controller = new AbortController();
	active.keepalive = controller;
	const signal = AbortSignal.any([turnSignal, controller.signal]);

	const release = holdCopilotClient();
	const cloneId = randomUUID();
	let clone: CopilotSession | null = null;
	let clonedDirCreated = false;
	try {
		const saved = await completedWithin(
			active.client.rpc.sessions.save({ sessionId: active.session.sessionId }).then(() => true),
			KEEPALIVE_RPC_TIMEOUT_MS,
			false,
		);
		if (signal.aborted) return errorReply("Request was aborted", false, "aborted");
		if (!saved) return errorReply("Failed to flush active Copilot session events before keepalive replay");

		const cloned = await cloneCopilotSessionEventsForKeepalive(active.session.sessionId, cloneId);
		clonedDirCreated = cloned.ok;
		if (signal.aborted) return errorReply("Request was aborted", false, "aborted");
		if (!cloned.ok) {
			disableSession(key, `events.jsonl layout check failed (${cloned.reason})`);
			return errorReply(`Copilot keepalive layout check failed: ${cloned.reason}`, true);
		}

		const opening = active.client.resumeSession(cloneId, {
			createSessionFsProvider: () => createCopilotSessionFs(cloneId),
			allowTranscriptRecovery: false,
			model: active.model,
			clientName: COPILOT_CLIENT_NAME,
			streaming: true,
			systemMessage: {
				mode: "replace" as const,
				content: active.systemPrompt,
				...(active.systemBlocks !== undefined ? { contentBlocks: active.systemBlocks } : {}),
			},
			tools: rejectingTools(active.tools),
			availableTools: ["custom:*"],
			infiniteSessions: { enabled: false },
			largeOutput: { enabled: false },
			enableSessionStore: false,
			enableSkills: false,
			enableConfigDiscovery: false,
			workingDirectory: process.cwd(),
			...(active.reasoningEffort !== undefined ? { reasoningEffort: active.reasoningEffort as ReasoningEffort } : {}),
			...(active.contextTier === "long_context" ? { contextTier: active.contextTier } : {}),
			modelCapabilities: { limits: { max_output_tokens: outputTokens } },
			onPermissionRequest: () => ({
				kind: "reject" as const,
				feedback: "PanCode keepalive replay executes no Copilot tools.",
			}),
		});
		clone = await completedWithin(opening, KEEPALIVE_RPC_TIMEOUT_MS, null);
		if (!clone) {
			// A late resume has not sent any messages and must not keep an SDK session attached.
			void opening.then((late) => late.disconnect()).catch(() => undefined);
			throw new Error("Could not resume throwaway Copilot keepalive session");
		}
		if (signal.aborted) return errorReply("Request was aborted", false, "aborted");

		const before = await readCloneMetrics(clone);
		if (signal.aborted) return errorReply("Request was aborted", false, "aborted");
		if (before?.premium == null) {
			disableSession(key, "could not verify premium request baseline before keepalive refresh");
			return errorReply("Could not verify Copilot keepalive premium request baseline", true);
		}
		const usage = emptyUsage();
		const fieldReports = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
		let reasoningReports = 0;
		let reasoningSum = 0;
		let modelCalls = 0;
		let nanoReports = 0;
		let nanoSum = 0;
		let servedModel: string | null = null;
		const servedModels = new Set<string>();
		let responseId: string | undefined;
		let sessionError: string | null = null;

		let resolveIdle: (() => void) | undefined;
		const idle = new Promise<void>((resolve) => {
			resolveIdle = resolve;
		});
		const onAbort = () => {
			void clone?.abort().catch(() => {});
		};
		signal.addEventListener("abort", onAbort, { once: true });
		const unsubscribe = clone.on((event: SessionEvent) => {
			if ((event as { agentId?: string }).agentId) return;
			if (event.type === "assistant.usage" && !event.data.parentToolCallId) {
				const inputTokens = finiteCount(event.data.inputTokens);
				const outTokens = finiteCount(event.data.outputTokens);
				const cacheRead = finiteCount(event.data.cacheReadTokens);
				const cacheWrite = finiteCount(event.data.cacheWriteTokens);
				if (inputTokens !== undefined) usage.input += Math.max(0, inputTokens - (cacheRead ?? 0) - (cacheWrite ?? 0));
				usage.output += outTokens ?? 0;
				usage.cacheRead += cacheRead ?? 0;
				usage.cacheWrite += cacheWrite ?? 0;
				usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
				modelCalls += 1;
				if (inputTokens !== undefined && cacheRead !== undefined && cacheWrite !== undefined) fieldReports.input += 1;
				if (outTokens !== undefined) fieldReports.output += 1;
				if (cacheRead !== undefined) fieldReports.cacheRead += 1;
				if (cacheWrite !== undefined) fieldReports.cacheWrite += 1;
				if (inputTokens !== undefined && outTokens !== undefined) fieldReports.totalTokens += 1;
				const reasoning = finiteCount(event.data.reasoningTokens);
				if (reasoning !== undefined) {
					reasoningReports += 1;
					reasoningSum += reasoning;
				}
				const nano = finiteCount(event.data.copilotUsage?.totalNanoAiu);
				if (nano !== undefined) {
					nanoReports += 1;
					nanoSum += nano;
				}
				if (typeof event.data.model === "string" && event.data.model.trim().length > 0) {
					servedModel = event.data.model.trim();
					servedModels.add(servedModel);
				}
				if (typeof event.data.apiCallId === "string") responseId = event.data.apiCallId;
				// Stop immediately after the first model call so max-tokens auto-continuation never fires a second call.
				void clone?.abort().catch(() => {});
				return;
			}
			if (event.type === "session.error") {
				sessionError = event.data.message ?? event.data.errorType ?? "Copilot keepalive error";
				return;
			}
			if (event.type === "session.idle") resolveIdle?.();
		});

		let settled: boolean;
		try {
			settled = await completedWithin(
				Promise.all([clone.rpc.sendMessages({ messages: [] }), idle]).then(() => true),
				KEEPALIVE_CALL_TIMEOUT_MS,
				false,
			);
			if (!settled) await completedWithin(clone.abort(), KEEPALIVE_RPC_TIMEOUT_MS, undefined);
		} finally {
			signal.removeEventListener("abort", onAbort);
			unsubscribe();
		}

		const after = await readCloneMetrics(clone);
		const delta = (from: number | null | undefined, to: number | null | undefined): number | null =>
			from !== null && from !== undefined && to !== null && to !== undefined && to >= from ? to - from : null;
		const premiumDelta = delta(before?.premium, after?.premium);
		const nanoDelta = nanoReports === modelCalls && modelCalls > 0 ? nanoSum : delta(before?.nano, after?.nano);

		const disabled = !settled || premiumDelta !== 0;
		if (disabled && !active.disposed) {
			disableSession(
				key,
				premiumDelta !== null && premiumDelta > 0
					? `keepalive refresh billed ${premiumDelta} premium request(s)`
					: "could not verify premium request delta on keepalive refresh",
			);
		}
		const failure =
			sessionError ??
			(signal.aborted
				? "Request was aborted"
				: !settled || modelCalls === 0
					? "Copilot keepalive produced no model usage"
					: undefined);

		const reported = (reports: number) => modelCalls > 0 && reports === modelCalls;
		if (reported(reasoningReports) && reasoningSum > 0) usage.reasoning = reasoningSum;
		(usage as Usage & { reportedFields?: string[] }).reportedFields = [
			...Object.entries(fieldReports)
				.filter(([, reports]) => reported(reports))
				.map(([field]) => field),
			...(reported(reasoningReports) && reasoningSum > 0 ? ["reasoning"] : []),
		];

		return {
			stopReason: signal.aborted ? "aborted" : failure ? "error" : "stop",
			...(failure !== undefined ? { errorMessage: failure } : {}),
			usage,
			...(responseId !== undefined ? { responseId } : {}),
			...(servedModel !== null && servedModel !== model.id ? { responseModel: servedModel } : {}),
			responseModelIdObservation: servedModel
				? { state: "reported", reportedModelId: servedModel }
				: { state: "not-reported" },
			copilotBilling: {
				premiumRequests: premiumDelta,
				nanoAiu: nanoDelta,
				modelCalls,
				...(servedModels.size > 0 ? { servedModels: [...servedModels] } : {}),
			},
			copilotContinuation: "delta",
			copilotSession: "resumed",
			...(disabled ? { copilotKeepaliveDisabled: true } : {}),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!signal.aborted) disableSession(key, message);
		return errorReply(message, !signal.aborted, signal.aborted ? "aborted" : "error");
	} finally {
		if (clone) {
			await completedWithin(clone.abort(), KEEPALIVE_RPC_TIMEOUT_MS, undefined);
			await completedWithin(clone.disconnect(), KEEPALIVE_RPC_TIMEOUT_MS, undefined);
		}
		if (clonedDirCreated) {
			await removeCopilotSessionRecords(cloneId).catch(() => {});
		}
		active.keepalive = undefined;
		release();
	}
}
