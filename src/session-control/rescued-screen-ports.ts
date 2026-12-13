// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Real interactive approval and interview ports for a rescued watched headless
 * host. Bound into `chat.attach.bindScreen(...)` and `cells.askUserHandler`
 * when an authorized watcher rescues a watched headless job, so pending
 * tool approvals and `ask_user` questions surface over attach with their exact
 * host request IDs and settle the real `ToolRegistry` / `AskUserHandler`
 * promises rather than auto-denying or hanging.
 */

import { randomUUID } from "node:crypto";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { AttachQuestionOutcome } from "../domains/attach/host.js";
import type { AttachQuestionAnswer, AttachQuestionView } from "../domains/attach/protocol.js";
import type { AskUserAnswer, AskUserHandler, AskUserQuestion, AskUserResult } from "../tools/ask-user.js";
import type { ToolRegistry } from "../tools/registry/contract.js";
import type { ApprovalRequestView } from "./approval-request-view.js";
import type { AttachApprovalScreenPort, AttachQuestionScreenPort, AttachScreenPorts } from "./attach-host.js";
import { resolvePermission } from "./permissions.js";

type PermissionListenerArgs = Parameters<Parameters<ToolRegistry["onPermissionRequired"]>[0]>;
type PermissionToolCall = PermissionListenerArgs[0];
type PermissionDecision = PermissionListenerArgs[1];
type PermissionMeta = PermissionListenerArgs[2];

interface QueuedPermission {
	readonly view: ApprovalRequestView;
	readonly call: PermissionToolCall;
	readonly decision: PermissionDecision;
}

interface ActiveQuestion {
	readonly view: AttachQuestionView;
	readonly questions: readonly AskUserQuestion[];
	readonly resolve: (result: AskUserResult) => void;
	readonly cleanup: () => void;
}

export interface RescuedHeadlessScreenPorts {
	readonly screen: AttachScreenPorts;
	readonly askUser: AskUserHandler;
	enqueuePermission(call: PermissionToolCall, decision: PermissionDecision, meta: PermissionMeta): void;
	dispose(): void;
}

function summarizeCallTarget(call: PermissionToolCall): string | undefined {
	const args = call.args;
	if (args === undefined) return undefined;
	for (const key of ["path", "command", "url", "script", "query"] as const) {
		const value = args[key];
		if (typeof value === "string" && value.trim().length > 0) {
			return value.length > 160 ? `${value.slice(0, 157)}...` : value;
		}
	}
	return undefined;
}

function toApprovalRequestView(
	call: PermissionToolCall,
	decision: PermissionDecision,
	meta: PermissionMeta,
): ApprovalRequestView {
	const target = summarizeCallTarget(call);
	const reason = decision.kind === "ask" ? decision.rejection.short : `permission required for ${call.tool}`;
	const axis: ApprovalRequestView["axis"] =
		decision.kind === "ask" && decision.confirmationRuleId !== undefined
			? { kind: "net", ruleId: decision.confirmationRuleId }
			: { kind: "autonomy", level: "default" };
	return {
		requestId: meta.requestId,
		tool: call.tool,
		actionClass: decision.classification.actionClass,
		axis,
		origin: { kind: "main" },
		reason,
		...(target !== undefined ? { target } : {}),
		...(meta.consequence !== undefined ? { consequence: meta.consequence } : {}),
	};
}

function buildAskUserAnswer(question: AskUserQuestion, input: AttachQuestionAnswer): AskUserAnswer | string {
	const offered = question.options ?? [];
	const allowFreeText = offered.length === 0 || question.fixedChoices !== true;
	if (input.options !== undefined && input.options.length > 0) {
		if (offered.length === 0) return "this question takes free text rather than option labels";
		if (question.multi_select !== true && input.options.length > 1) return "this question accepts only one option";
		const selected: string[] = [];
		for (const label of input.options) {
			const match = offered.find((o) => o.label === label);
			if (match === undefined) return `unknown option "${label}"`;
			selected.push(match.label);
		}
		const extra = input.text?.trim() ?? "";
		const answer = [...selected, ...(extra.length > 0 ? [extra] : [])].join("; ");
		return {
			question: question.question,
			answer,
			options: selected,
			...(extra.length > 0 ? { value: extra } : {}),
		};
	}
	const text = input.text?.trim() ?? "";
	if (text.length === 0) return "answer text must be non-empty";
	if (!allowFreeText) {
		const matched = offered.find((o) => o.label.toLowerCase() === text.toLowerCase());
		if (matched === undefined) return "choose one of the offered options";
		return { question: question.question, answer: matched.label, options: [matched.label] };
	}
	return { question: question.question, answer: text, value: text };
}

export function createRescuedHeadlessScreenPorts(deps: {
	readonly bus: TelemetryHub;
	readonly registry: ToolRegistry;
	readonly resolve?: typeof resolvePermission;
}): RescuedHeadlessScreenPorts {
	const doResolve = deps.resolve ?? resolvePermission;
	const approvalQueue: QueuedPermission[] = [];
	const cardListeners = new Set<(view: ApprovalRequestView) => void>();
	const questionOpenListeners = new Set<(view: AttachQuestionView) => void>();
	const questionCloseListeners = new Set<
		(event: { requestId: string; status: "answered" | "cancelled" | "expired"; answeredBy?: string }) => void
	>();
	let activeQuestion: ActiveQuestion | null = null;
	let disposed = false;

	const notifyCardShown = (view: ApprovalRequestView): void => {
		for (const listener of cardListeners) {
			try {
				listener(view);
			} catch {
				// Observer errors never break permission settlement.
			}
		}
	};
	const notifyQuestionOpened = (view: AttachQuestionView): void => {
		for (const listener of questionOpenListeners) {
			try {
				listener(view);
			} catch {
				// Observer errors never break question settlement.
			}
		}
	};
	const notifyQuestionClosed = (event: {
		requestId: string;
		status: "answered" | "cancelled" | "expired";
		answeredBy?: string;
	}): void => {
		for (const listener of questionCloseListeners) {
			try {
				listener(event);
			} catch {
				// Observer errors never break question settlement.
			}
		}
	};

	const cardsPort: AttachApprovalScreenPort = {
		cardOnScreen: () => approvalQueue[0]?.view ?? null,
		answerOnScreen(requestId, decision, by) {
			const head = approvalQueue[0];
			if (head === undefined || head.view.requestId !== requestId) return false;
			approvalQueue.shift();
			const actionClass = head.decision.classification.actionClass;
			if (decision === "approve") {
				void doResolve(
					{ bus: deps.bus, registry: deps.registry },
					{
						action: "grant",
						grantRequestedBy: by.decidedBy,
						payload: {
							status: "granted",
							requestId,
							origin: "main",
							decidedBy: by.decidedBy,
							tool: head.call.tool,
							actionClass,
							reason: `${by.name} approved this tool call`,
							requestedBy: "attach",
						},
					},
				);
			} else {
				void doResolve(
					{ bus: deps.bus, registry: deps.registry },
					{
						action: "deny",
						payload: {
							status: "denied",
							requestId,
							origin: "main",
							decidedBy: by.decidedBy,
							tool: head.call.tool,
							actionClass,
							reason: `${by.name} denied this tool call`,
							requestedBy: "attach",
						},
					},
				);
			}
			const next = approvalQueue[0];
			if (next !== undefined) notifyCardShown(next.view);
			return true;
		},
		onCardShown(listener) {
			cardListeners.add(listener);
			return () => cardListeners.delete(listener);
		},
	};

	const questionsPort: AttachQuestionScreenPort = {
		questionOnScreen: () => activeQuestion?.view ?? null,
		answerOnScreen(requestId, answers, by): AttachQuestionOutcome {
			const current = activeQuestion;
			if (current === null || current.view.requestId !== requestId) return { status: "stale" };
			if (answers.length !== current.questions.length) {
				return {
					status: "refused",
					detail: `expected ${current.questions.length} answer(s), received ${answers.length}`,
				};
			}
			const built: AskUserAnswer[] = [];
			for (let i = 0; i < current.questions.length; i += 1) {
				const q = current.questions[i];
				const ans = answers[i];
				if (q === undefined || ans === undefined) {
					return { status: "refused", detail: "missing question answer" };
				}
				const parsed = buildAskUserAnswer(q, ans);
				if (typeof parsed === "string") return { status: "refused", detail: parsed };
				built.push(parsed);
			}
			activeQuestion = null;
			current.cleanup();
			notifyQuestionClosed({ requestId, status: "answered", answeredBy: by.answeredBy });
			current.resolve({ answers: built });
			return { status: "resolved", answers: built.map((item) => item.answer) };
		},
		onQuestionOpened(listener) {
			questionOpenListeners.add(listener);
			return () => questionOpenListeners.delete(listener);
		},
		onQuestionClosed(listener) {
			questionCloseListeners.add(listener);
			return () => questionCloseListeners.delete(listener);
		},
	};

	const askUser: AskUserHandler = async (questions, options) => {
		if (disposed || options?.signal?.aborted === true || questions.length === 0) {
			return { answers: [], cancelled: true };
		}
		if (activeQuestion !== null) {
			return { answers: [], cancelled: true };
		}
		const requestId = `ask-${randomUUID()}`;
		const operatorOnly = questions.some((q) => q.operator_only === true);
		const view: AttachQuestionView = {
			requestId,
			...(operatorOnly ? { operatorOnly: true } : {}),
			questions: questions.map((q) => ({
				question: q.question,
				...(q.header !== undefined ? { header: q.header } : {}),
				...(q.options !== undefined && q.options.length > 0
					? {
							options: q.options.map((o) => ({
								label: o.label,
								...(o.description !== undefined ? { description: o.description } : {}),
							})),
						}
					: {}),
				allowFreeText: q.options === undefined || q.options.length === 0 || q.fixedChoices !== true,
				...(q.multi_select === true ? { multiSelect: true } : {}),
			})),
		};
		return await new Promise<AskUserResult>((resolve) => {
			let settled = false;
			const settleOnce = (result: AskUserResult): void => {
				if (settled) return;
				settled = true;
				resolve(result);
			};
			const onAbort = (): void => {
				if (activeQuestion?.view.requestId !== requestId) return;
				activeQuestion = null;
				cleanup();
				notifyQuestionClosed({ requestId, status: "cancelled" });
				settleOnce({ answers: [], cancelled: true });
			};
			const cleanup = (): void => {
				options?.signal?.removeEventListener("abort", onAbort);
			};
			options?.signal?.addEventListener("abort", onAbort, { once: true });
			activeQuestion = { view, questions, resolve: settleOnce, cleanup };
			notifyQuestionOpened(view);
		});
	};

	return {
		screen: {
			cards: () => cardsPort,
			questions: () => questionsPort,
		},
		askUser,
		enqueuePermission(call, decision, meta) {
			if (disposed) {
				void doResolve(
					{ bus: deps.bus, registry: deps.registry },
					{
						action: "deny",
						payload: {
							status: "denied",
							requestId: meta.requestId,
							origin: "main",
							decidedBy: "cancelled",
							tool: call.tool,
							actionClass: decision.classification.actionClass,
							reason: "rescued host is shutting down",
							requestedBy: "attach",
						},
					},
				);
				return;
			}
			const view = toApprovalRequestView(call, decision, meta);
			approvalQueue.push({ view, call, decision });
			if (approvalQueue.length === 1) notifyCardShown(view);
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			while (approvalQueue.length > 0) {
				const item = approvalQueue.shift();
				if (item === undefined) continue;
				void doResolve(
					{ bus: deps.bus, registry: deps.registry },
					{
						action: "deny",
						payload: {
							status: "denied",
							requestId: item.view.requestId,
							origin: "main",
							decidedBy: "cancelled",
							tool: item.call.tool,
							actionClass: item.decision.classification.actionClass,
							reason: "rescued host ended",
							requestedBy: "attach",
						},
					},
				);
			}
			if (activeQuestion !== null) {
				const current = activeQuestion;
				activeQuestion = null;
				current.cleanup();
				notifyQuestionClosed({ requestId: current.view.requestId, status: "cancelled" });
				current.resolve({ answers: [], cancelled: true });
			}
		},
	};
}
