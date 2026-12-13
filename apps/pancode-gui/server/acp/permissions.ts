// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import {
	DispatchPlanFacts,
	type Permission,
	type PermissionDecision,
	PermissionDecisionFacts,
	PermissionWithdrawal,
	WorkerAskFacts,
} from "../../contracts/permissions.js";
import { boundedText } from "../../contracts/session-projection.js";
import type { TimelineItem } from "../../contracts/sessions.js";
import {
	ACP_DECISION_META_KEY,
	ACP_DISPATCH_PLAN_META_KEY,
	ACP_PERMISSION_ASK_META_KEY,
	ACP_WORKER_ASK_META_KEY,
} from "../../contracts/wire.js";
import { type AcpRequestPermissionResponse, ESCAPE_SCOPE_OPTION_PREFIX } from "../pancode/http-shims.js";
import { AppProblem, checkSchema } from "../services/problem.js";
import { record } from "./client.js";

export type PermissionTimers = { escalateMs: number; budgetMs: number };
const PERMISSION_TIMERS: PermissionTimers = { escalateMs: 45000, budgetMs: 600000 };
type Pending = {
	value: Permission;
	/** Host-assigned pending requestId carried on main (`pancode/permissionAsk`) or worker (`pancode/workerAsk`) asks. */
	hostRequestId?: string;
	allow: string;
	reject: string;
	/** Absent when the agent offered only the two one-time choices. */
	stop?: string;
	/** Present when the agent offered a session option for a sandbox escape. */
	scope?: string;
	resolveOnce: (response: AcpRequestPermissionResponse) => void;
	timers: ReturnType<typeof setTimeout>[];
	/** Number of host-adjudicated `_pancode/control/decision/decide` calls currently in flight for this ask. */
	inflightDirect: number;
	withdrawnByHost: boolean;
	published: boolean;
	/** Fallback outcome used ONLY if a legacy host omits `status` on `_pancode/permission/withdraw`. */
	acceptedFallback?: "allowed" | "rejected";
};

export interface DirectPermissionAttempt {
	readonly guiId: string;
	readonly hostRequestId: string | undefined;
	readonly optionId: string;
	readonly allowed: boolean;
}

/**
 * Lenient optional metadata projection: dropped whole on a mismatch so an ask stays answerable without auxiliary
 * badges or previews rather than parking a turn forever.
 */
function optionalMeta<S extends TSchema>(meta: unknown, key: string, schema: S): Static<S> | undefined {
	const value = record(meta)[key];
	if (value === undefined) return undefined;
	const projected = Value.Clean(schema, structuredClone(value));
	return checkSchema(schema, projected) ? projected : undefined;
}
export class Permissions {
	private pending: Pending | undefined;
	/** Accepted direct RPC asks waiting for the host's authoritative winning status on `_pancode/permission/withdraw`. */
	private readonly awaitingOutcome = new Map<string, Pending>();
	/** Legacy withdrawn asks (no host `status`) still awaiting an in-flight direct RPC reply, keyed by GUI permission id. */
	private readonly withdrawnInflight = new Map<string, Pending>();
	constructor(
		private readonly publish: (
			type: "permission.requested" | "permission.escalated" | "permission.resolved" | "permission.expired",
			permission: Permission,
		) => void,
		private readonly cancelTurn: () => Promise<void>,
		private readonly timing: PermissionTimers = PERMISSION_TIMERS,
		/** Told why an ask was answered `cancelled` without a card, so the task can say so. */
		private readonly declined: (reason: string) => void = () => {},
	) {
		if (
			!Number.isSafeInteger(timing.escalateMs) ||
			!Number.isSafeInteger(timing.budgetMs) ||
			timing.escalateMs < 1 ||
			timing.budgetMs <= timing.escalateMs ||
			timing.budgetMs > 600000
		)
			throw new Error("Permission timers require 0 < escalation < budget <= 600000 ms.");
	}
	request(
		sessionId: string,
		turnId: string | null,
		value: unknown,
		timeline: TimelineItem[],
	): Promise<AcpRequestPermissionResponse> {
		const params = record(value),
			call = record(params.toolCall);
		const options = Array.isArray(params.options) ? params.options.map(record) : [];
		const allow = options.find((option) => option.kind === "allow_once"),
			reject = options.find((option) => option.kind === "reject_once");
		// The turn-ending refusal is the agent's announced third option, matched by
		// its exact id rather than by position: a second `reject_once` entry is
		// only the stop choice when the agent says it is, and an agent that sends
		// none leaves `canStopTurn` false so the UI does not draw a control that
		// would resolve to an ordinary reject.
		const stop = options.find((option) => option.optionId === "reject-and-stop" && typeof option.optionId === "string");
		// A sandbox escape's session option, matched by its exact id and kind; its name is the scope it grants.
		const scopeOption = options.find(
			(option) => option.optionId === "allow-session-scope" && option.kind === "allow_always",
		);
		const scopeName =
			typeof scopeOption?.name === "string" ? scopeOption.name.replace(ESCAPE_SCOPE_OPTION_PREFIX, "").trim() : "";
		// Declining is the only answer this app gives on its own, and the session keeps running after it.
		const decline = (reason: string) => {
			this.declined(reason);
			return Promise.resolve<AcpRequestPermissionResponse>({ outcome: { outcome: "cancelled" } });
		};
		if (params.sessionId !== sessionId) return decline("foreign session");
		if (!turnId) return decline("no active turn");
		if (this.pending) return decline("another approval is waiting");
		const allowId = allow?.optionId,
			rejectId = reject?.optionId;
		if (typeof allowId !== "string" || typeof rejectId !== "string") return decline("no one-time allow or reject choice");
		if (allowId === rejectId) return decline("allow and reject share one choice id");
		if (allowId.length > 128 || rejectId.length > 128) return decline("choice id too long");
		// The agent authors both the tool frame and the ask, so the ask's own fields describe the call
		// at least as well as the row does. An ask with no row, such as a report-bundle consent, is still shown.
		let tool: TimelineItem | undefined;
		for (let i = timeline.length - 1; i >= 0; i -= 1) {
			const candidate = timeline[i];
			if (candidate && candidate.turnId === turnId && candidate.toolCallId === call.toolCallId) {
				tool = candidate;
				break;
			}
		}
		const askedId = typeof call.toolCallId === "string" && call.toolCallId.length <= 128 ? call.toolCallId : undefined;
		const askedTitle = typeof call.title === "string" && call.title.trim() ? boundedText(call.title, 512) : undefined;
		const askedKind = typeof call.kind === "string" && call.kind && call.kind.length <= 64 ? call.kind : undefined;
		const now = Date.now();
		const facts = optionalMeta(params._meta, ACP_DECISION_META_KEY, PermissionDecisionFacts);
		const plan = optionalMeta(params._meta, ACP_DISPATCH_PLAN_META_KEY, DispatchPlanFacts);
		const worker = optionalMeta(params._meta, ACP_WORKER_ASK_META_KEY, WorkerAskFacts);
		const askMeta = record(record(params._meta)[ACP_PERMISSION_ASK_META_KEY]);
		const mainRequestId =
			typeof askMeta.requestId === "string" && askMeta.requestId.length > 0 && askMeta.requestId.length <= 128
				? askMeta.requestId
				: undefined;
		const hostRequestId = worker?.requestId ?? mainRequestId;
		// A forwarded worker ask has its own window, after which the agent denies the worker and the turn goes on.
		const workerWindow =
			worker?.timeoutMs !== undefined && Number.isFinite(worker.timeoutMs) && worker.timeoutMs > 0
				? Math.min(this.timing.budgetMs, worker.timeoutMs)
				: undefined;
		const budgetMs = workerWindow ?? this.timing.budgetMs;
		const permission: Permission = {
			id: randomUUID(),
			turnId,
			toolCallId: askedId ?? tool?.toolCallId ?? "",
			title: askedTitle ?? (tool?.title ? boundedText(tool.title, 512) : "Approval needed"),
			kind: askedKind ?? tool?.toolKind ?? "other",
			requestedAt: new Date(now).toISOString(),
			escalateAt: new Date(now + this.timing.escalateMs).toISOString(),
			expiresAt: new Date(now + budgetMs).toISOString(),
			status: "pending",
			canStopTurn: stop !== undefined,
			...(scopeName ? { sessionScope: boundedText(scopeName, 1024) } : {}),
			...(facts ? { decision: facts } : {}),
			...(plan ? { plan } : {}),
			...(worker ? { worker } : {}),
		};
		return new Promise<AcpRequestPermissionResponse>((resolve) => {
			let transportResolved = false;
			const resolveOnce = (response: AcpRequestPermissionResponse) => {
				if (transportResolved) return;
				transportResolved = true;
				resolve(response);
			};
			const pending: Pending = {
				value: permission,
				...(hostRequestId !== undefined ? { hostRequestId } : {}),
				allow: allowId,
				reject: rejectId,
				...(stop ? { stop: stop.optionId as string } : {}),
				...(scopeName ? { scope: scopeOption?.optionId as string } : {}),
				resolveOnce,
				timers: [],
				inflightDirect: 0,
				withdrawnByHost: false,
				published: false,
			};
			this.pending = pending;
			const expire = () => {
				if (this.pending !== pending) return;
				this.take(pending);
				if (!pending.published) {
					pending.published = true;
					this.publish("permission.expired", { ...pending.value, status: "expired" });
				}
				// The agent has already denied the worker by now; only the main agent's own ask stops the turn.
				if (workerWindow !== undefined) {
					pending.resolveOnce({ outcome: { outcome: "cancelled" } });
					return;
				}
				// Cancellation crosses ACP before the parked request is released. No decision is invented.
				void this.cancelTurn()
					.finally(() => pending.resolveOnce({ outcome: { outcome: "cancelled" } }))
					.catch(() => undefined);
			};
			// Chain expiration after escalation so an event-loop stall past budgetMs cannot fire both timers in the
			// same tick and collapse the escalated state into expired before an observer sees it.
			if (budgetMs > this.timing.escalateMs) {
				const postEscalationMs = budgetMs - this.timing.escalateMs;
				pending.timers.push(
					setTimeout(() => {
						if (this.pending !== pending) return;
						pending.value = { ...pending.value, status: "escalated" };
						this.publish("permission.escalated", pending.value);
						if (this.pending !== pending) return;
						pending.timers.push(setTimeout(expire, postEscalationMs));
					}, this.timing.escalateMs),
				);
			} else {
				pending.timers.push(setTimeout(expire, budgetMs));
			}
			this.publish("permission.requested", permission);
		});
	}
	/**
	 * Validates a pending permission decision and its offered options without consuming the card,
	 * tracking an in-flight direct RPC so a host withdrawal arriving first cannot prematurely
	 * publish `cancelled` on an accepted approval or block the next permission request.
	 */
	beginDirectDecision(id: string, decision: PermissionDecision): DirectPermissionAttempt {
		const prepared = this.prepareDecision(id, decision);
		const pending = this.pending;
		if (!pending || pending.value.id !== id) throw new AppProblem("conflict", "Permission is no longer waiting.");
		pending.inflightDirect += 1;
		return { guiId: id, ...prepared };
	}
	/**
	 * Coordinates completion of `_pancode/control/decision/decide` with host `_pancode/permission/withdraw`:
	 * - RPC acceptance alone does NOT prove the final outcome (e.g. a worker ask can race expiry after `ok: true`).
	 * - If the host already emitted a winning withdrawal status, this is a no-op (never overrides the winner).
	 * - If withdrawal has not arrived yet, frees `this.pending`, closes the parked transport request once as
	 *   `cancelled` transport cleanup (never a second decision), and awaits the host's withdrawal status by `hostRequestId`.
	 * - Refusals (`accepted === false`) leave `this.pending` open and untouched unless already withdrawn.
	 */
	finishDirectDecision(attempt: DirectPermissionAttempt, accepted: boolean) {
		const pending = this.pending?.value.id === attempt.guiId ? this.pending : this.withdrawnInflight.get(attempt.guiId);
		if (!pending) return;
		pending.inflightDirect = Math.max(0, pending.inflightDirect - 1);
		if (accepted) {
			const fallback: "allowed" | "rejected" = attempt.allowed ? "allowed" : "rejected";
			if (this.pending === pending) this.take(pending);
			else this.clearTimers(pending);
			pending.resolveOnce({ outcome: { outcome: "cancelled" } });
			if (pending.withdrawnByHost) {
				this.withdrawnInflight.delete(attempt.guiId);
				this.publishOnce(pending, "permission.resolved", fallback);
				return;
			}
			pending.acceptedFallback = fallback;
			if (pending.hostRequestId !== undefined) {
				this.awaitingOutcome.set(pending.hostRequestId, pending);
			} else {
				this.publishOnce(pending, "permission.resolved", fallback);
			}
			return;
		}
		if (pending.withdrawnByHost && pending.inflightDirect === 0) {
			this.withdrawnInflight.delete(attempt.guiId);
			pending.resolveOnce({ outcome: { outcome: "cancelled" } });
			this.publishOnce(pending, "permission.resolved", "cancelled");
		}
	}
	private prepareDecision(
		id: string,
		decision: PermissionDecision,
	): { readonly hostRequestId: string | undefined; readonly optionId: string; readonly allowed: boolean } {
		const pending = this.pending;
		if (!pending || pending.value.id !== id) throw new AppProblem("conflict", "Permission is no longer waiting.");
		// A turn-ending refusal the agent never offered would land on an unknown
		// optionId, which the agent treats as a plain deny. Refusing it here
		// instead keeps the client's own UI honest about what it just did.
		if (decision === "reject-and-stop" && !pending.stop)
			throw new AppProblem("conflict", "PanCode did not offer a turn-ending refusal for this request.");
		if (decision === "allow-session-scope" && !pending.scope)
			throw new AppProblem("conflict", "PanCode did not offer a session approval for this request.");
		const allowed = decision === "allow-once" || decision === "allow-session-scope";
		const optionId =
			decision === "allow-once"
				? pending.allow
				: decision === "allow-session-scope"
					? (pending.scope as string)
					: decision === "reject-and-stop"
						? (pending.stop as string)
						: pending.reject;
		return { hostRequestId: pending.hostRequestId, optionId, allowed };
	}
	decide(id: string, decision: PermissionDecision) {
		const { optionId, allowed } = this.prepareDecision(id, decision);
		const pending = this.pending;
		if (!pending || pending.value.id !== id) throw new AppProblem("conflict", "Permission is no longer waiting.");
		this.take(pending);
		if (!pending.published) {
			pending.published = true;
			this.publish("permission.resolved", { ...pending.value, status: allowed ? "allowed" : "rejected" });
		}
		pending.resolveOnce({ outcome: { outcome: "selected", optionId } });
	}
	/**
	 * Handles `_pancode/permission/withdraw` using the host's authoritative winning outcome (`status`:
	 * `granted` | `denied` | `expired` | `cancelled`, with `settled: true` only on real host resolution).
	 * Reconciles withdrawals arriving before RPC reply, after RPC reply, or from another screen.
	 */
	withdraw(sessionId: string, value: unknown) {
		const withdrawn = Value.Clean(PermissionWithdrawal, structuredClone(value));
		if (!checkSchema(PermissionWithdrawal, withdrawn) || withdrawn.sessionId !== sessionId) return;
		const pending =
			this.pending?.hostRequestId === withdrawn.requestId ? this.pending : this.awaitingOutcome.get(withdrawn.requestId);
		if (!pending) return;
		this.take(pending);
		this.awaitingOutcome.delete(withdrawn.requestId);
		pending.withdrawnByHost = true;
		pending.resolveOnce({ outcome: { outcome: "cancelled" } });
		if (withdrawn.status !== undefined) {
			this.withdrawnInflight.delete(pending.value.id);
			if (withdrawn.status === "granted") this.publishOnce(pending, "permission.resolved", "allowed");
			else if (withdrawn.status === "denied") this.publishOnce(pending, "permission.resolved", "rejected");
			else if (withdrawn.status === "expired") this.publishOnce(pending, "permission.expired", "expired");
			else this.publishOnce(pending, "permission.resolved", "cancelled");
			return;
		}
		// Legacy host omitting `status`: wait for any in-flight direct RPC if not already accepted.
		if (pending.inflightDirect > 0 && pending.acceptedFallback === undefined) {
			this.withdrawnInflight.set(pending.value.id, pending);
			return;
		}
		this.publishOnce(pending, "permission.resolved", pending.acceptedFallback ?? "cancelled");
	}
	cancel() {
		const pending = this.pending;
		if (pending) {
			this.take(pending);
			pending.withdrawnByHost = true;
			pending.resolveOnce({ outcome: { outcome: "cancelled" } });
			this.publishOnce(pending, "permission.resolved", "cancelled");
		}
		// Flush any accepted asks whose child ended before emitting a host withdrawal outcome; never fake approval.
		for (const [requestId, awaiting] of [...this.awaitingOutcome]) {
			this.awaitingOutcome.delete(requestId);
			awaiting.withdrawnByHost = true;
			awaiting.resolveOnce({ outcome: { outcome: "cancelled" } });
			this.publishOnce(awaiting, "permission.resolved", "cancelled");
		}
	}
	private publishOnce(
		pending: Pending,
		event: "permission.resolved" | "permission.expired",
		status: Permission["status"],
	) {
		if (pending.published) return;
		pending.published = true;
		this.publish(event, { ...pending.value, status });
	}
	private clearTimers(pending: Pending) {
		for (const timer of pending.timers) clearTimeout(timer);
		pending.timers.length = 0;
	}
	private take(pending: Pending) {
		if (this.pending === pending) this.pending = undefined;
		this.clearTimers(pending);
	}
}
