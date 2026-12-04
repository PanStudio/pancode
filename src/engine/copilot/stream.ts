// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The copilot-sdk API: each PanCode model call is one step of an official Copilot SDK session.
 *
 * PanCode's agent loop owns the tools. Every tool in the request is declared to Copilot as an SDK tool whose
 * handler parks until PanCode's loop has run the call under its own policy; Copilot's built-in tools are all
 * excluded (`availableTools: ["custom:*"]`), so Copilot executes nothing itself. A Copilot assistant
 * message that requests tools ends the PanCode stream with `toolUse`; the next PanCode call carries the results,
 * which resolve the parked handlers, and Copilot continues the same run.
 *
 * One Copilot session is reused while PanCode's transcript strictly extends what that session has seen.
 * Compaction, undo, a tool result the working set stubbed or cut, or any rewrite of earlier history is a
 * divergence: the session is disposed and a fresh
 * one is seeded with PanCode's current transcript. Side calls on the same PanCode session (a side question, a
 * summarizer) match no live conversation and get their own, so they never disturb the main one.
 *
 * Every parked handler settles: with PanCode's result, or rejected when its call is retired by Copilot, when
 * the conversation is disposed (divergence, abort, PanCode session end) or when the process stops the runtime.
 */

import { randomUUID } from "node:crypto";
import type {
	Api,
	AssistantMessageEventStream,
	Model,
	SimpleStreamOptions,
	StreamOptions,
	ToolResultMessage,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import type { ToolResultObject } from "@github/copilot-sdk";
import { sha256Hex } from "../../core/hash.js";
import { isHostPolicyMessage } from "../../core/host-policy-message.js";
import { claimWireEffort, stampWireEffort } from "../../core/telemetry/call-effort.js";
import type { CopilotSessionOrigin } from "../../core/telemetry/session-vocabulary.js";
import type { EngineRegisteredApiProvider } from "../api-registry.js";
import type { PinnedPromptPrefix } from "../apis/anthropic-system-split.js";
import type { AgentMessage } from "../types.js";
import { holdCopilotClient } from "./client.js";
import { cloneCopilotSessionEventsForKeepalive, removeCopilotSessionRecords } from "./session-fs.js";
import { type Conversation, settleMetrics } from "./stream/conversation.js";
import { bindCopilotKeepalive, clearDisabledCopilotKeepalive } from "./stream/keepalive.js";
import {
	CopilotOpenCanceled,
	copilotContextTierFor,
	declareTools,
	openConversation,
	pinnedSystemBlocks,
	type ReasoningEffort,
	reasoningEffortFor,
} from "./stream/open.js";
import {
	admitHostSummaryConversation,
	conversations,
	evictFor,
	forgetStored,
	installExitCleanup,
	installRuntimeGoneHandler,
	type LeafForkSource,
	leafForkSource,
	openSpare,
	persist,
	persistedByKey,
	plan,
	remove,
	storedConversation,
	unpersist,
} from "./stream/pool.js";
import { Step } from "./stream/step.js";
import {
	blobAttachments,
	type CoreMessage,
	fingerprint,
	foldReasoningDigest,
	hash,
	imagesOf,
	operatorTextOf,
	remindersOf,
	seedPrompt,
	textOf,
	toolResultObject,
	toolsSignature,
} from "./stream/transcript.js";

const COPILOT_SDK_API = "copilot-sdk";

function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return work;
	if (signal.aborted) {
		void work.catch(() => {});
		return Promise.reject(new CopilotOpenCanceled());
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new CopilotOpenCanceled());
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

async function openLeafForkClone(
	forkSource: LeafForkSource,
	base: Parameters<typeof openConversation>[0],
	systemHash: string,
	session: Record<string, unknown>,
	signal: AbortSignal | undefined,
	isFinished: () => boolean,
	request: (payload: Record<string, unknown>) => Promise<boolean>,
): Promise<Conversation | "aborted" | null> {
	const { record, entries, provenToolHostNotes, stillImmutable, releasePin } = forkSource;
	let pinOwned = true;
	let cloneId: string | null = null;
	let handoff = false;
	try {
		if (isFinished() || signal?.aborted) return "aborted";
		if (!stillImmutable()) return null;
		cloneId = randomUUID();
		const targetId = cloneId;
		const cloneWork = cloneCopilotSessionEventsForKeepalive(record.sessionId, targetId, {
			entries,
			lastAssistantMessageId: record.lastAssistantMessageId,
			reasoningDigest: record.reasoningDigest,
			systemHash,
			model: base.model.id,
			reasoningEffort: base.reasoningEffort,
			contextTier: base.contextTier,
			provenToolHostNotes,
			stillImmutable,
		});
		const cloned = await raceAbort(cloneWork, signal).catch((error: unknown) => {
			if (error instanceof CopilotOpenCanceled) {
				// Keep the source pin live until the in-flight clone read/write and its late cleanup both finish.
				pinOwned = false;
				cloneId = null;
				void cloneWork
					.then((r) => (r.ok ? removeCopilotSessionRecords(targetId).catch(() => {}) : undefined))
					.finally(releasePin);
			}
			throw error;
		});
		if (!cloned.ok) return null;
		const admitted = await raceAbort(request({ request: "resumeSession", sessionId: targetId, ...session }), signal);
		if (isFinished() || !admitted) return "aborted";
		const opened = await openConversation(
			{
				...base,
				resume: {
					sessionId: targetId,
					synced: [...record.synced],
					policies: [],
					lastAssistantMessageId: record.lastAssistantMessageId,
					reasoningDigest: record.reasoningDigest,
				},
				allowTranscriptRecovery: false,
				expectedAccountScope: record.accountScope,
			},
			signal,
		).catch((error: unknown) => {
			if (error instanceof CopilotOpenCanceled) throw error;
			return null;
		});
		if (!opened) return null;
		opened.provisional = { releasePin };
		pinOwned = false;
		handoff = true;
		return opened;
	} finally {
		if (!handoff && cloneId !== null) await removeCopilotSessionRecords(cloneId).catch(() => {});
		if (pinOwned) releasePin();
	}
}

/** Publish a provisional leaf-fork child record only on a real canonical writer `onAppend`; dispose on failure/fence. */
export function commitCopilotLeafClone(sessionId: string, usage: object | undefined, committed: boolean): void {
	if (!usage) return;
	const active = conversations.find(
		(o) => o.key === sessionId && !o.busy && !o.disposed && o.state === "idle" && o.provisional?.pendingUsage === usage,
	);
	if (!active?.provisional) return;
	delete active.provisional.pendingUsage;
	if (committed && persist(active)) {
		active.provisional.releasePin();
		active.provisional = undefined;
	} else remove(active, "Provisional leaf-fork clone did not commit canonically; disposing so the next turn reseeds");
}

/** JSON-RPC 2.0 InvalidParams (-32602): the runtime rejected request params before admitting the send. */
function isRpcInvalidParams(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === -32602;
}

/** Single-pass transcript extraction shared by host-summary admission and `runStep`. */
function parseCopilotTranscript(messages: TranscriptContext["messages"]) {
	const policies = messages.filter((message) => isHostPolicyMessage(message as AgentMessage));
	const policyIds = policies.map(
		(message) => (message as AgentMessage & { pancode_policy: { id: string } }).pancode_policy.id,
	);
	const systemPrompt = getCurrentSystemPrompt(
		messages.filter((message) => !isHostPolicyMessage(message as AgentMessage)),
	);
	const tools = getCurrentTools(messages);
	const systemHash = hash(systemPrompt);
	const toolsHash = toolsSignature(tools);
	const core = messages.filter((message): message is CoreMessage => message.role !== "system");
	const kept: CoreMessage[] = [];
	const prints: string[] = [];
	let lastPrint: string | null = null;
	for (const message of core) {
		lastPrint = fingerprint(message);
		if (lastPrint !== null) {
			kept.push(message);
			prints.push(lastPrint);
		}
	}
	return { policies, policyIds, systemPrompt, tools, systemHash, toolsHash, core, kept, prints, lastPrint };
}

/**
 * True when an idle live Copilot conversation matches the exact transcript, model, effort, tier, tools, and sent
 * host policies, so an in-prefix compaction host summary can target it without opening or reseeding a session.
 */
export function hasIdleCopilotConversation(input: {
	key: string;
	model: Model<Api>;
	options: SimpleStreamOptions | undefined;
	messages: TranscriptContext["messages"];
}): boolean {
	const parsed = parseCopilotTranscript(input.messages);
	return (
		admitHostSummaryConversation({
			key: input.key,
			modelId: input.model.id,
			reasoningEffort: reasoningEffortFor(input.model, input.options),
			contextTier: copilotContextTierFor(input.model),
			systemHash: parsed.systemHash,
			toolsHash: parsed.toolsHash,
			policyIds: parsed.policyIds,
			core: parsed.core,
			kept: parsed.kept,
			prints: parsed.prints,
			expectTail: false,
		}) !== null
	);
}

/** Dispose Copilot conversations bound to a PanCode session, settling any parked handlers. */
export function disposeCopilotConversations(
	sessionId: string,
	options?: { preserveIdleConversations?: boolean },
): void {
	const preserveIdle = options?.preserveIdleConversations === true;
	if (!preserveIdle) clearDisabledCopilotKeepalive(sessionId);
	for (const conversation of [...conversations]) {
		if (conversation.key !== sessionId) continue;
		if (
			preserveIdle &&
			!conversation.busy &&
			!conversation.disposed &&
			conversation.provisional === undefined &&
			conversation.state === "idle" &&
			conversation.pendingToolCallIds.length === 0 &&
			conversation.activeStep === null &&
			!conversation.hasParkedHandlers
		) {
			continue;
		}
		remove(conversation, "The PanCode session ended; its Copilot conversation was closed");
	}
}

/**
 * Close a Copilot conversation's parked turn when PanCode ends the run on a terminal tool batch (such as `finish`).
 * PanCode does not send a follow-up step for those results, so without settling here the conversation stays
 * `awaiting-tools` and is never persisted for the next process. Aborting the parked turn ends it without an extra
 * model call: Copilot records the parked call as aborted (`abort` + `external_tool.completed`), not PanCode's tool
 * result. Appending PanCode's `toolResult` fingerprints to `synced` is still right because the next call checks
 * `synced` as an exact prefix of PanCode's transcript (and still reseeds on compaction or rewrite), while a terminal
 * tool's result carries nothing the next turn needs beyond the model's own call arguments. Clears
 * `pendingToolCallIds`, marks the conversation `idle`, and persists it.
 */
export async function settleCopilotTerminalTurn(
	sessionId: string,
	toolResults: ReadonlyArray<ToolResultMessage>,
): Promise<void> {
	if (toolResults.length === 0) return;
	const resultIds = new Set(toolResults.map((result) => result.toolCallId));
	const active = conversations.find(
		(open) =>
			open.key === sessionId &&
			!open.busy &&
			!open.disposed &&
			open.state === "awaiting-tools" &&
			open.pendingToolCallIds.length === toolResults.length &&
			open.synced.at(-1) === `a:${open.pendingToolCallIds.join(",")}` &&
			open.pendingToolCallIds.every((id) => resultIds.has(id)),
	);
	if (!active) return;
	if (active.provisional !== undefined) {
		// A provisional leaf-fork child ending its first turn on a terminal tool never publishes; dispose so the next turn reseeds.
		remove(active, "Provisional leaf-fork clone ended on a terminal tool; disposing so the next turn reseeds");
		return;
	}
	const resultPrints: string[] = [];
	for (const result of toolResults) {
		const print = fingerprint(result);
		if (print === null) return;
		resultPrints.push(print);
	}
	active.busy = true;
	active.keepalive?.abort();
	const release = holdCopilotClient();
	try {
		const closed = await active.closePendingTools();
		if (!closed || active.disposed) {
			if (!active.disposed)
				remove(active, "The Copilot session did not settle after a terminal tool; the next call reseeds");
			return;
		}
		active.synced = [...active.synced, ...resultPrints];
		active.state = "idle";
		active.pendingToolCallIds = [];
		active.lastUsed = Date.now();
		persist(active);
	} finally {
		active.busy = false;
		release();
	}
}

async function runStep(
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | StreamOptions | undefined,
	stream: AssistantMessageEventStream,
): Promise<void> {
	const step = new Step(stream, model);
	// options.maxTokens has no per-send counterpart in the SDK (only a BYOK provider config takes maxOutputTokens), so a
	// caller's output cap is advisory here; a compaction summary is stopped only by its stream bound of twice the cap.
	const signal = options?.signal;
	// Cancellation is observed from the first moment: an abort during any await below ends the step, and every
	// await is followed by a check, so nothing is sent to Copilot after it.
	const onAbort = () => step.finish("aborted", []);
	if (signal?.aborted) {
		onAbort();
		return;
	}
	signal?.addEventListener("abort", onAbort, { once: true });
	void stream.result().finally(() => signal?.removeEventListener("abort", onAbort));
	const key = options?.sessionId ?? "default";
	// PanCode builds no HTTP body here: each request it hands the runtime is the payload, so PANCODE_PROVIDER_DUMP_PATH
	// can audit it (c2b-1). A replacement has no body to patch and is ignored. False once the step has ended.
	const onPayload = options?.onPayload;
	const request = async (payload: Record<string, unknown>): Promise<boolean> => {
		if (onPayload !== undefined) await onPayload(payload, model);
		if (step.isFinished) return false;
		// A send or a tool-result delivery runs the model under the session's effort, which a reused conversation does
		// not resend; a step that ends before one carries no effort (FX-49).
		if (payload.request === "send" || payload.request === "toolResults") stampWireEffort(step.message, reasoningEffort);
		return true;
	};
	// A host policy update (#423) is a posture change, not system text: the SDK fixes a session's system
	// message at creation, so folding the update into it would discard the session and re-send the whole
	// transcript. It is delivered as one host turn instead and the session is kept.
	const {
		policies,
		policyIds: allPolicyIds,
		systemPrompt,
		tools,
		systemHash,
		toolsHash,
		core,
		kept,
		prints,
		lastPrint,
	} = parseCopilotTranscript(context.messages);
	step.declaredTools = new Set(tools.map((tool) => tool.name));
	const reasoningEffort = reasoningEffortFor(model, options as SimpleStreamOptions | undefined);
	// This route states its effort at dispatch; the payload seam never infers one from a session request (FX-49).
	claimWireEffort(step.message);
	// An omitted effort on a reasoning model leaves the runtime's default, which may think: not off.
	step.thinkingOff = !model.reasoning || reasoningEffort === "none";
	const contextTier = copilotContextTierFor(model);

	const billableOption = (options as { pancodeCopilotBillable?: unknown } | undefined)?.pancodeCopilotBillable;
	const hostSummary = billableOption === "host-summary";
	let conversation: Conversation | null = null;
	let stored: ReturnType<typeof storedConversation> = null;
	let forkSource: ReturnType<typeof leafForkSource> = null;
	if (hostSummary) {
		// Validate and reserve the exact idle host-summary delta before touching stale conversations, stored resume
		// records (`storedConversation` deletes non-matching records), or opening any session.
		const matched = admitHostSummaryConversation({
			key,
			modelId: model.id,
			reasoningEffort,
			contextTier,
			systemHash,
			toolsHash,
			policyIds: allPolicyIds,
			core,
			kept,
			prints,
			expectTail: true,
		});
		if (!matched) {
			step.message.copilotHostDeltaPreSendRefused = true;
			step.finish("error", [], "Copilot host summary requires an idle live conversation with one summary message");
			return;
		}
		if (typeof matched.session.rpc?.send !== "function") {
			step.finish("error", [], "Copilot host summary requires non-billable session.rpc.send");
			return;
		}
		conversation = matched;
	} else {
		const framed = core.length > 0 && lastPrint === null;
		({ conversation } = plan(key, systemHash, kept, prints, framed));
		// A run still waiting on calls this transcript has already answered was passed over above (its history no longer
		// matches), so it can never take those results; it is closed instead of staying parked until eviction (CTX-4).
		const settledCalls = new Set(core.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : [])));
		for (const stale of conversations.filter(
			(open) =>
				open !== conversation &&
				open.key === key &&
				!open.busy &&
				open.state === "awaiting-tools" &&
				open.systemHash === systemHash &&
				open.pendingToolCallIds.length > 0 &&
				open.pendingToolCallIds.every((id) => settledCalls.has(id)),
		))
			remove(stale, "PanCode's transcript moved past the calls this Copilot run waited on; its conversation was closed");
		// No open conversation fits: one an earlier process left for this PanCode session may (bt-10).
		stored = conversation ? null : storedConversation(key, systemHash, kept, prints);
		if (!conversation && !stored && billableOption !== false && allPolicyIds.length === 0) {
			forkSource = leafForkSource(key, systemHash, toolsHash, model, reasoningEffort, contextTier, core, kept, prints);
		}
	}
	let releaseForkPin = forkSource?.releasePin;
	const reused = conversation !== null;
	// Whether the session already holds the transcript up to `fresh`, so only what follows is sent. A pooled spare
	// holds nothing: it is reused, but everything goes.
	let continued = reused && (conversation?.synced.length ?? 0) > 0;

	let bound = false;
	let origin: CopilotSessionOrigin = continued ? "continued" : reused ? "spare" : "new";
	const systemBlocks = pinnedSystemBlocks(
		systemPrompt,
		(options as { pancodeCopilotPinnedPrefix?: PinnedPromptPrefix } | undefined)?.pancodeCopilotPinnedPrefix,
		model.id,
	);
	const base = {
		key,
		model,
		systemPrompt,
		...(systemBlocks !== undefined ? { systemBlocks } : {}),
		tools,
		reasoningEffort,
		contextTier,
	};
	// The dump names each block's size and marks (the static one by its hash), not its text twice.
	const systemMessageBlocks = systemBlocks?.map(({ content, ...marks }) => ({
		chars: content.length,
		...(marks.isStatic ? { hash: sha256Hex(content) } : {}),
		...marks,
	}));
	const session = {
		model: model.id,
		systemMessage: systemPrompt,
		...(systemMessageBlocks !== undefined ? { systemMessageBlocks } : {}),
		tools,
		reasoningEffort,
		contextTier,
	};
	try {
		if (!conversation) {
			evictFor(key);
			let opened: Conversation | null = null;
			if (stored) {
				if (!(await request({ request: "resumeSession", sessionId: stored.sessionId, ...session }))) return;
				opened = await openConversation({ ...base, resume: stored }, signal).catch((error: unknown) => {
					if (error instanceof CopilotOpenCanceled) throw error;
					// A session the runtime cannot resume is stale: the transcript is seeded into a new one.
					forgetStored(stored);
					return null;
				});
				if (opened) {
					// Its record stays until something is sent, so a step cancelled before then keeps it resumable.
					continued = true;
					origin = "resumed";
					opened.persisted = true;
					persistedByKey.set(key, opened);
				}
			} else if (forkSource) {
				// Sole pin ownership moves synchronously into openLeafForkClone before any await.
				releaseForkPin = undefined;
				const cloned = await openLeafForkClone(
					forkSource,
					base,
					systemHash,
					session,
					signal,
					() => step.isFinished,
					request,
				);
				if (cloned === "aborted") return;
				if (cloned) {
					opened = cloned;
					continued = true;
					origin = "resumed";
				}
			}
			if (!opened && !(await request({ request: "createSession", ...session }))) return;
			opened ??= await openConversation(base, signal);
			if (step.isFinished) {
				// Ended another way while the session was being created: it never carries a message.
				void opened.dispose("The Copilot step was cancelled before its session was used.");
				return;
			}
			installRuntimeGoneHandler();
			installExitCleanup();
			conversations.push(opened);
			conversation = opened;
		}
		const active = conversation;
		active.busy = true;
		if (hostSummary) active.rejectToolCalls = true;
		active.keepalive?.abort();
		// A side call that seeded its session (a new one or a spare) leaves a spare for the next one (PV-2).
		if (key === "default" && !continued)
			openSpare(base, () => request({ request: "createSession", spare: true, ...session }));
		active.lastUsed = Date.now();
		active.activeStep = step;
		bound = true;
		step.onDetach = (finished) => {
			if (active.activeStep === finished) active.activeStep = null;
			active.retire(finished);
		};
		step.settle = (finished) => settleMetrics(active, finished.usageComplete);
		const declared = new Set(tools.map((tool) => tool.name));
		step.onFinish = ({ stop, toolCallIds, toolNames }) => {
			active.busy = false;
			if (hostSummary) {
				if (stop === "stop") {
					active.rejectToolCalls = false;
					active.synced = [...prints, "a:"];
					active.state = "idle";
					active.pendingToolCallIds = [];
				} else {
					// A host summary never parks a main run awaiting tools; close the conversation on toolUse, error, or abort.
					remove(
						active,
						stop === "toolUse"
							? "Copilot host summary invoked a tool; its conversation was closed"
							: "The Copilot host summary ended without a result; its conversation was closed",
					);
				}
				return;
			}
			if (stop === "toolUse" && toolNames.some((name) => !declared.has(name))) {
				// Copilot answers a call to a tool it was never given ("does not exist") and its run goes on without
				// PanCode, while PanCode's loop may still run that name (a gateway capability called directly). The two
				// transcripts have diverged, so delivering PanCode's result would leave both sides waiting on each other.
				remove(active, "Copilot answered a tool call it was not given; the next call reseeds from PanCode's transcript");
				return;
			}
			if (stop === "toolUse" || stop === "stop") {
				active.synced = [...prints, `a:${toolCallIds.join(",")}`];
				active.state = stop === "toolUse" ? "awaiting-tools" : "idle";
				active.pendingToolCallIds = toolCallIds;
				if (step.lastMessageId !== undefined) active.lastAssistantMessageId = step.lastMessageId;
				for (const rb of step.reasoningBlocks) {
					const next = foldReasoningDigest(active.reasoningDigest, rb);
					if (next !== null) active.reasoningDigest = next;
				}
				// Only an idle conversation can be continued elsewhere; one waiting on tool results ends with its process.
				// A provisional leaf-fork child waits for the canonical ledger writer's `onAppend` before persisting.
				if (stop === "stop") {
					if (active.provisional !== undefined) active.provisional.pendingUsage = step.message.usage;
					else persist(active);
				} else bindCopilotKeepalive(step.message.usage, active);
			} else {
				// After an abort or error the Copilot run's state is not PanCode's; the next call seeds afresh.
				remove(active, "The Copilot step ended without a result; its conversation was closed");
			}
		};
		if (step.isFinished) {
			// Aborted between planning and binding: the reused session stays as it was.
			active.activeStep = null;
			active.busy = false;
			if (hostSummary) active.rejectToolCalls = false;
			return;
		}
		if (active.provisional) delete active.provisional.pendingUsage;
		unpersist(active);
		step.continuation = continued ? "delta" : "full";
		step.session = origin;
		if (active.model !== model.id || active.reasoningEffort !== reasoningEffort || active.contextTier !== contextTier) {
			// The tier is named whenever either side is long_context, so leaving it returns the session to default.
			const tierOption = contextTier === "long_context" || active.contextTier === "long_context" ? { contextTier } : {};
			const switchOptions = {
				...(reasoningEffort !== undefined ? { reasoningEffort: reasoningEffort as ReasoningEffort } : {}),
				...tierOption,
			};
			if (!(await request({ request: "setModel", model: model.id, ...switchOptions }))) return;
			await active.session.setModel(model.id, Object.keys(switchOptions).length > 0 ? switchOptions : undefined);
			if (step.isFinished) return;
			active.model = model.id;
			active.reasoningEffort = reasoningEffort;
			active.contextTier = contextTier;
		}
		const policyIds: string[] = [];
		const policyText = policies
			.flatMap((message) => {
				const id = (message as AgentMessage & { pancode_policy: { id: string } }).pancode_policy.id;
				if (active.policiesSent.has(id)) return [];
				policyIds.push(id);
				const text = typeof message.content === "string" ? message.content : textOf(message.content);
				return [`<host-policy authority="pancode">\n${text}\n</host-policy>`];
			})
			.join("\n\n");
		if (reused && active.toolsHash !== toolsHash) {
			if (!(await request({ request: "setTools", tools }))) return;
			await active.session.setTools(declareTools(() => active, tools));
			if (step.isFinished) return;
			active.toolsHash = toolsHash;
			active.tools = tools;
		}

		// Everything after what the session has seen, in order, host framing (reminder-only messages) included:
		// framing carries no transcript identity, but each request's own framing still reaches the model.
		const lastSeen = active.synced.length > 0 ? kept[active.synced.length - 1] : undefined;
		const fresh = lastSeen ? core.slice(core.indexOf(lastSeen) + 1) : core;

		if (reused && active.state === "awaiting-tools") {
			const results = fresh.filter(
				(message): message is Extract<CoreMessage, { role: "toolResult" }> => message.role === "toolResult",
			);
			const after = fresh.filter((message) => message.role === "user");
			// The tool's own output and the registry's `[middleware:*]` notes stay byte-for-byte what PanCode produced,
			// as on the Pi route, and nothing else rides in a tool result: a model reads a host frame inside tool
			// output as an injection (D4). Host reminders that followed the results, in their `<system-reminder>`
			// frame, and a person's text (a mid-turn steer, a real user message) go in Copilot's immediate mode
			// with any new host policy. Immediate mode places them before the run's next model request; sent while
			// the run still waits on the results, they land at the very next request, with no request of their own.
			// A reminder alone is host framing, not a steer: PanCode's steer accounting reads its own transcript.
			const reminders = after.flatMap((message) => remindersOf(textOf(message.content))).join("\n\n");
			const steer = after
				.map((message) => operatorTextOf(textOf(message.content)))
				.filter((text) => text.length > 0)
				.join("\n\n");
			const steerImages = after.flatMap((message) => imagesOf(message.content));
			const immediate = [policyText, steer, reminders].filter((text) => text.length > 0).join("\n\n");
			if (immediate.length > 0 || steerImages.length > 0) {
				const steerSend = {
					prompt: immediate,
					mode: "immediate" as const,
					...(steerImages.length > 0 ? { attachments: blobAttachments(steerImages) } : {}),
				};
				if (!(await request({ request: "send", ...steerSend }))) return;
				await active.session.send(steerSend);
				if (step.isFinished) return;
			}
			const answered = new Set(results.map((message) => message.toolCallId));
			const delivered: Array<ToolResultObject & { toolCallId: string }> = results.map((message) => ({
				toolCallId: message.toolCallId,
				...toolResultObject(message),
			}));
			// Every requested call settles even when PanCode's loop produced no result for it.
			for (const id of active.pendingToolCallIds) {
				if (!answered.has(id))
					delivered.push({
						toolCallId: id,
						textResultForLlm: "The host returned no result for this call.",
						resultType: "failure",
					});
			}
			if (!(await request({ request: "toolResults", results: delivered }))) return;
			for (const { toolCallId, ...result } of delivered) active.deliver(toolCallId, result);
		} else {
			const seed = continued
				? {
						prompt: fresh
							.map((message) => textOf(message.content))
							.filter((text) => text.length > 0)
							.join("\n\n"),
						images: fresh.flatMap((message) => imagesOf(message.content)),
					}
				: seedPrompt(core);
			const send = {
				prompt: [policyText, seed.prompt].filter((text) => text.length > 0).join("\n\n"),
				...(seed.images.length > 0 ? { attachments: blobAttachments(seed.images) } : {}),
			};
			const nonBillable = hostSummary || (!continued && billableOption === false);
			const rpc = nonBillable && typeof active.session.rpc?.send === "function" ? active.session.rpc : null;
			let sent = false;
			if (rpc !== null) {
				if (!(await request({ request: "send", ...send, billable: false })) || step.isFinished) return;
				try {
					await rpc.send({ ...send, billable: false });
					sent = true;
				} catch (error) {
					// Host summaries fail closed without falling back to an operator-billable send; fresh non-billable
					// calls fail open only on pre-admission -32602. Ambiguous failures never double-send.
					if (hostSummary || step.isFinished || !isRpcInvalidParams(error)) throw error;
				}
			}
			if (!sent) {
				if (hostSummary) throw new Error("Copilot host summary cannot fall back to a billable send");
				if (!(await request({ request: "send", ...send })) || step.isFinished) return;
				await active.session.send(send);
			}
		}
		for (const id of policyIds) active.policiesSent.add(id);
	} catch (error) {
		// The abort already settled the step; the cancelled opening has nothing more to report.
		if (error instanceof CopilotOpenCanceled) return;
		const message = error instanceof Error ? error.message : String(error);
		if (conversation && !bound) remove(conversation);
		step.finish("error", [], message);
	} finally {
		releaseForkPin?.();
	}
}

function streamCopilot(
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | StreamOptions | undefined,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	// The step holds the runtime until its stream ends, so the process cannot exit under a live call.
	const release = holdCopilotClient();
	void stream.result().finally(release);
	void runStep(model, context, options, stream);
	return stream;
}

export const copilotSdkApiProvider: EngineRegisteredApiProvider = {
	api: COPILOT_SDK_API,
	stream: streamCopilot,
	streamSimple: streamCopilot,
};
