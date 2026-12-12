// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One Copilot SDK session held for a PanCode transcript: the history it has seen, its parked tool handlers, the
 * step it is running, and the metrics boundaries that split the session's billing totals into per-step shares.
 */

import type { Tool } from "@earendil-works/pi-ai";
import type { CopilotClient, CopilotSession, SessionEvent, ToolResultObject } from "@microsoft/copilot-sdk";
import { holdCopilotClient } from "../client.js";
import { parseCopilotQuotaObservation } from "../quota.js";
import { publishCopilotQuotaObservation } from "../quota-feed.js";
import { removeCopilotSessionRecords } from "../session-fs.js";
import type { Step } from "./step.js";

export type ContextTier = "default" | "long_context";

type ConversationState = "idle" | "awaiting-tools";

interface Parked {
	resolve(result: ToolResultObject): void;
	reject(error: Error): void;
}

/** Upper bound on the runtime's accounting answer at the end of a step. */
const DEFAULT_SETTLE_METRICS_MS = 1_000;
let settleMetricsMs = DEFAULT_SETTLE_METRICS_MS;

export function setSettleMetricsMsForTesting(ms?: number): void {
	settleMetricsMs = ms ?? DEFAULT_SETTLE_METRICS_MS;
}

/** One cumulative session total and whether the last reading of it is a usable step boundary. */
interface MetricsBoundary {
	value: number;
	valid: boolean;
}

/** Calls whose steps have settled; their late usage stays theirs. Bounded, oldest forgotten first. */
const RETIRED_CALLS_LIMIT = 512;

export class Conversation {
	readonly key: string;
	readonly session: CopilotSession;
	readonly client: CopilotClient;
	readonly systemHash: string;
	readonly systemPrompt: string;
	/** Canonical digest of `systemBlocks` supplied at session open (`""` when absent, `undefined` if unknown). */
	readonly systemBlocksHash: string | undefined;
	toolsHash: string;
	tools: ReadonlyArray<Tool>;
	model: string;
	readonly provider: string;
	readonly baseUrlHash: string;
	reasoningEffort: string | undefined;
	contextTier: ContextTier;
	/** `copilotAccountScope` of the account this session was opened under. */
	readonly accountScope: string;
	/** Ordered SHA-256 chain of root `user.message` and `assistant.message` SDK metadata (`undefined` if unprovable). */
	sdkMetaDigest: string | undefined = "";
	/** Provisional leaf-fork clone state held until first canonical ledger `onAppend` publishes or disposes it. */
	provisional: { pendingUsage?: object } | undefined;
	/** Source parent SDK pin held across clone or fallback reseed until the child persists or disposes. */
	releaseSourcePin: (() => void) | undefined;
	synced: string[] = [];
	state: ConversationState = "idle";
	pendingToolCallIds: string[] = [];
	/** Host policy updates this session has been sent, by id; each is delivered once as a host turn. */
	readonly policiesSent = new Set<string>();
	busy = false;
	/** True while a host-owned compaction summary runs on this conversation; any tool invocation rejects immediately. */
	rejectToolCalls = false;
	keepalive: AbortController | undefined;
	disposed = false;
	/** A record names this session as its PanCode session's resumable conversation, so closing it keeps its records. */
	persisted = false;
	lastUsed = Date.now();
	/** The open step; events reach no other. */
	activeStep: Step | null = null;
	/**
	 * The runtime's cumulative accounting at the last step boundary, per quantity. The first boundary is read
	 * right after the session is created, before anything is sent: the SDK documents no starting value for a
	 * session's totals, so none is assumed. A failed, late or partial reading leaves that quantity invalid: the
	 * next good reading becomes the new boundary and the growth in between is attributed to no call.
	 */
	readonly boundaries: { premiumRequests: MetricsBoundary; nanoAiu: MetricsBoundary } = {
		premiumRequests: { value: 0, valid: false },
		nanoAiu: { value: 0, valid: false },
	};
	/** Readings are numbered; only the newest may move a boundary. */
	metricsSeq = 0;
	private readonly retiredCalls = new Set<string>();
	/** Settled steps that ended without any usage report and may still be sent one. */
	private owedUsage = 0;
	/** The call ids those steps were seen under; a late report carrying one of them pays its debt by name. */
	private readonly owedIds = new Set<string>();
	private readonly parked = new Map<string, Parked>();
	private readonly delivered = new Map<string, ToolResultObject>();
	private unsubscribe: (() => void) | null = null;

	get hasParkedHandlers(): boolean {
		return this.parked.size > 0;
	}

	constructor(input: {
		key: string;
		session: CopilotSession;
		client: CopilotClient;
		systemHash: string;
		systemPrompt: string;
		systemBlocksHash?: string;
		toolsHash: string;
		tools: ReadonlyArray<Tool>;
		model: string;
		provider: string;
		baseUrlHash: string;
		reasoningEffort: string | undefined;
		contextTier: ContextTier;
		accountScope: string;
	}) {
		this.key = input.key;
		this.session = input.session;
		this.client = input.client;
		this.systemHash = input.systemHash;
		this.systemPrompt = input.systemPrompt;
		this.systemBlocksHash = input.systemBlocksHash;
		this.toolsHash = input.toolsHash;
		this.tools = input.tools;
		this.model = input.model;
		this.provider = input.provider;
		this.baseUrlHash = input.baseUrlHash;
		this.reasoningEffort = input.reasoningEffort;
		this.contextTier = input.contextTier;
		this.accountScope = input.accountScope;
		this.unsubscribe = this.session.on((event) => this.route(event));
	}

	/**
	 * Usage belongs to the call that made it, and Copilot's ids do not prove which call that is: message and
	 * usage ids come from different namespaces (Copilot's call id, the provider's message id) and either may be
	 * absent. So the rule is conservative. A report naming a settled call stays with that call. While any
	 * settled step still owes a report, a report whose id is not already bound to the open step is
	 * unattributable: it is credited to no step, it pays one debt, and the open step's counts become unknown,
	 * whether the report carried an id or not.
	 */
	private route(event: SessionEvent): void {
		if (event.type === "session.quota_observation") {
			// Account evidence from any agent, published as it arrives: it needs no open step and no later call.
			const observation = parseCopilotQuotaObservation(event.data.observation, this.accountScope, event.timestamp);
			if (observation) publishCopilotQuotaObservation(observation);
			return;
		}
		if (event.type === "assistant.usage" && !event.agentId) {
			const id = event.data.apiCallId;
			if (id !== undefined && this.retiredCalls.has(id)) {
				if (this.owedIds.delete(id)) this.payDebt();
				return;
			}
			const bound = id !== undefined && this.activeStep?.callIds.has(id) === true;
			if (this.owedUsage > 0 && !bound) {
				this.payDebt();
				this.activeStep?.markUsageUncertain();
				return;
			}
		}
		if (event.type === "session.compaction_start") {
			// PanCode owns this transcript's compaction (infiniteSessions is off), yet the runtime still compacts in the
			// background at its own threshold. Its summary never reaches PanCode's transcript and the shrunken live usage
			// hides the pressure from PanCode's meter, so PanCode never compacts and a later reseed renders the whole transcript,
			// about twice what the live session held (FX-5). The runtime's blocking compaction near the window stays.
			void Promise.resolve()
				.then(() => this.session.rpc.history.cancelBackgroundCompaction())
				.catch(() => undefined);
		}
		this.activeStep?.handle(event);
	}

	private payDebt(): void {
		this.owedUsage = Math.max(0, this.owedUsage - 1);
		if (this.owedUsage === 0) this.owedIds.clear();
	}

	/** A settled step's calls keep their late usage; one that ended without its own usage moves no boundary. */
	retire(step: Step): void {
		for (const id of step.callIds) {
			this.retiredCalls.add(id);
			if (this.retiredCalls.size > RETIRED_CALLS_LIMIT) {
				const oldest = this.retiredCalls.values().next().value;
				if (oldest !== undefined) this.retiredCalls.delete(oldest);
			}
		}
		if (step.owesUsage) {
			this.owedUsage += 1;
			for (const id of step.callIds) this.owedIds.add(id);
		}
		if (!step.usageComplete) {
			// Its usage may still be accounted later, so the runtime's next totals cannot split it from a successor.
			this.boundaries.premiumRequests.valid = false;
			this.boundaries.nanoAiu.valid = false;
			this.metricsSeq += 1;
		}
	}

	/** The SDK handler for one of PanCode's tools: wait for PanCode's own result for this call. */
	park(toolCallId: string, signal: AbortSignal | undefined): Promise<ToolResultObject> {
		if (this.rejectToolCalls) {
			return Promise.reject(new Error("Tools are disabled during a host compaction summary"));
		}
		const ready = this.delivered.get(toolCallId);
		if (ready) {
			this.delivered.delete(toolCallId);
			return Promise.resolve(ready);
		}
		if (this.disposed) return Promise.reject(new Error("PanCode's Copilot conversation was closed"));
		return new Promise<ToolResultObject>((resolve, reject) => {
			const retire = () => {
				this.parked.delete(toolCallId);
				reject(new Error("Copilot retired this tool call before PanCode returned its result"));
			};
			if (signal?.aborted) {
				retire();
				return;
			}
			signal?.addEventListener("abort", retire, { once: true });
			this.parked.set(toolCallId, {
				resolve: (result) => {
					signal?.removeEventListener("abort", retire);
					resolve(result);
				},
				reject: (error) => {
					signal?.removeEventListener("abort", retire);
					reject(error);
				},
			});
		});
	}

	deliver(toolCallId: string, result: ToolResultObject): void {
		const waiter = this.parked.get(toolCallId);
		if (waiter) {
			this.parked.delete(toolCallId);
			waiter.resolve(result);
			return;
		}
		this.delivered.set(toolCallId, result);
	}

	/**
	 * Abort an in-flight Copilot turn parked on a terminal PanCode tool (such as `finish`) without making another
	 * model call, and wait for the aborted turn's `session.idle` so a same-process next turn never receives it as
	 * an abort of its own step. The SDK fires the parked handler's abort signal before `session.abort()` resolves,
	 * retiring `parked` through `park()`. Returns false if disposed, abort fails, or `session.idle` does not arrive
	 * in time.
	 */
	async closePendingTools(): Promise<boolean> {
		if (this.disposed) return false;
		let resolveIdle: (() => void) | undefined;
		const idle = new Promise<void>((resolve) => {
			resolveIdle = resolve;
		});
		const unsubscribe = this.session.on((event) => {
			if (event.type === "session.idle") resolveIdle?.();
		});
		try {
			const aborted = await completedWithin(
				Promise.all([this.session.abort(), idle]).then(() => true),
				DISPOSE_RPC_TIMEOUT_MS,
				false,
			);
			if (!aborted || this.disposed) return false;
			this.delivered.clear();
			return true;
		} finally {
			unsubscribe();
		}
	}

	/**
	 * Settle the open step and every parked handler, detach and remove the Copilot session. Idempotent. A step
	 * still streaming ends with the reason as its error, so its stream and its runtime hold are released.
	 */
	async dispose(reason: string): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.provisional = undefined;
		this.releaseSourcePin?.();
		this.releaseSourcePin = undefined;
		this.keepalive?.abort();
		const release = holdCopilotClient();
		const step = this.activeStep;
		this.activeStep = null;
		if (step && !step.isFinished) step.finish("error", [], reason);
		const error = new Error(reason);
		for (const waiter of this.parked.values()) waiter.reject(error);
		this.parked.clear();
		this.delivered.clear();
		this.unsubscribe?.();
		this.unsubscribe = null;
		const sessionId = this.session.sessionId;
		// An idle or closed session has nothing to abort, and an exited runtime took it with it. A runtime that is alive
		// but never answers must not keep the hold, or a one-shot command would never exit.
		await completedWithin(this.session.abort(), DISPOSE_RPC_TIMEOUT_MS, undefined);
		await completedWithin(this.session.disconnect(), DISPOSE_RPC_TIMEOUT_MS, undefined);
		// The runtime wrote this session's records only through PanCode's sessionFs, so removing them is the delete;
		// the SDK's deleteSession looks in COPILOT_HOME and finds nothing there. A resumable conversation keeps them
		// for the next process that continues its PanCode session (bt-10).
		if (!this.persisted) {
			try {
				await removeCopilotSessionRecords(sessionId);
			} catch {
				// The records directory is disposable cache; a later close or cache sweep removes what is left.
			}
		}
		release();
	}
}

/** How long dispose and terminal-turn close wait on each session RPC before releasing the runtime anyway. */
const DISPOSE_RPC_TIMEOUT_MS = 3_000;

export function completedWithin<T>(work: Promise<T>, ms: number, fallback: T, unref = true): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<T>((resolve) => {
		timer = setTimeout(() => resolve(fallback), ms);
		if (unref) timer.unref?.();
	});
	return Promise.race([work.catch(() => fallback), expired]).finally(() => clearTimeout(timer));
}

export function nonNegativeFinite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The runtime's cumulative totals for one SDK session; null when it does not answer in time. Never retried. */
export async function readSessionMetrics(
	session: CopilotSession,
	unref = true,
): Promise<{ premium: number | null; nano: number | null } | null> {
	const metrics = await completedWithin(session.rpc.usage.getMetrics(), settleMetricsMs, null, unref);
	if (metrics === null) return null;
	return {
		premium: nonNegativeFinite(metrics.totalPremiumRequestCost) ?? null,
		nano: nonNegativeFinite(metrics.totalNanoAiu) ?? null,
	};
}

/**
 * Read the runtime's totals once and advance each cumulative boundary when this reading is still the newest.
 * With `own`, returns the step's share since the last valid boundary; with `own = false`, establishes the first
 * boundary without attributing prior growth. A failed or partial reading leaves its boundary invalid.
 */
export async function settleMetrics(
	conversation: Conversation,
	own: boolean,
): Promise<{ premiumRequests: number | null; nanoAiu: number | null }> {
	const seq = ++conversation.metricsSeq;
	const reading = await readSessionMetrics(conversation.session, false);
	if (reading === null) {
		conversation.boundaries.premiumRequests.valid = false;
		conversation.boundaries.nanoAiu.valid = false;
		return { premiumRequests: null, nanoAiu: null };
	}
	const newest = seq === conversation.metricsSeq;
	const share = (boundary: MetricsBoundary, value: number | null): number | null => {
		if (!newest) return null;
		if (value === null) {
			boundary.valid = false;
			return null;
		}
		const delta = boundary.valid && own && value >= boundary.value ? value - boundary.value : null;
		boundary.value = value;
		boundary.valid = true;
		return delta;
	};
	return {
		premiumRequests: share(conversation.boundaries.premiumRequests, reading.premium),
		nanoAiu: share(conversation.boundaries.nanoAiu, reading.nano),
	};
}
