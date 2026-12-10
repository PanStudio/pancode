// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Where agent mail meets the turn engine: the one seam the TUI, headless run and ACP share. It keeps the current
 * session's mail host open (`src/domains/agentives/mail-host.ts`) and hands what that host admitted to the model:
 *
 *   idle   a fresh turn, through the machine-turn door a scheduled job uses, so an attended host projects it
 *   busy   the follow-up queue, which the run takes at its next turn boundary
 *   urgent the steering queue, which the run takes at its next steering slot
 *
 * Every path is PanCode's own queue or turn admission. Nothing is typed into a terminal, and nothing reaches an
 * approval card: a card answers only the operator's key handler, and the queues are deaf to it. A headless run never
 * starts a turn of its own; mail that finds it idle waits for a run that never comes, and a task it held fails with
 * a receipt when the session closes.
 *
 * A task carried by a turn or run that ends without the model reporting it is settled from how that turn ended.
 */
import { randomUUID } from "node:crypto";
import { type MailDelivery, type MailHost, openMailHost } from "../domains/agentives/index.js";
import type { ChatLoop, ChatLoopEvent } from "./chat-loop.js";

/** How often the seam looks for a session change, and retries mail a busy or blocked loop could not take. */
const RECONCILE_MS = 1000;

/** When this process started, for telling a session it created from one it resumed. */
const PROCESS_STARTED_MS = Date.now() - process.uptime() * 1000;

interface MailDeliveryDeps {
	sessionId(): string | null;
	/** The current session's `createdAt`. */
	sessionCreatedAt(): string | null;
	/** True when the current session has no prior model turns yet (excludes resumed transcripts). */
	sessionFresh?(): boolean;
	/** Late-bound: the loop's API exists once composition returns. */
	api(): ChatLoop;
	isStreaming(): boolean;
	/** False when the run could not take it (it ended in the same instant). */
	queueFollowUp(text: string, origin: string): boolean;
	steer(text: string, origin: string): boolean;
	headless: boolean;
	emitNotice(text: string): void;
}

function runFailureNote(event: Extract<ChatLoopEvent, { type: "agent_end" }>): string | null {
	const aborted = (event as { pancodeAbortReason?: unknown }).pancodeAbortReason;
	if (typeof aborted === "string" && aborted.trim().length > 0)
		return `the run that carried it was aborted: ${aborted.trim()}`;
	for (let index = event.messages.length - 1; index >= 0; index -= 1) {
		const message = event.messages[index];
		if (message?.role !== "assistant") continue;
		const stop = (message as { stopReason?: unknown }).stopReason;
		if (stop === "error" || stop === "aborted") {
			const error = (message as { errorMessage?: unknown }).errorMessage;
			return `the run that carried it ended with ${stop}${typeof error === "string" && error.length > 0 ? `: ${error}` : ""}`;
		}
		break;
	}
	return null;
}

export function createMailDelivery(deps: MailDeliveryDeps): () => void {
	let sessionId: string | null = null;
	let host: MailHost | null = null;
	let disposed = false;
	let pending: MailDelivery[] = [];
	/** Tasks handed to the running run through a queue; settled when that run ends. */
	const inRun = new Set<string>();
	let turnInFlight = false;
	let unsubscribe: (() => void) | null = null;

	const onEvent = (event: ChatLoopEvent): void => {
		if (event.type === "agent_start") {
			if (!disposed && pending.length > 0) setImmediate(pump);
			return;
		}
		if (event.type !== "agent_end" || event.retryPending !== undefined) return;
		const failure = runFailureNote(event);
		// The loop resubmits stranded entries from the same settle; read the state once that has run.
		setImmediate(() => {
			if (disposed || deps.isStreaming()) return;
			const outcome = failure === null ? "done" : "failed";
			const note = (failure ?? "the run that carried it ended without a status report").slice(0, 2000);
			for (const task of inRun) host?.settled(task, outcome, note);
			inRun.clear();
			pump();
		});
	};

	const reconcile = (): void => {
		if (disposed) return;
		if (unsubscribe === null) {
			try {
				unsubscribe = deps.api().onEvent(onEvent);
			} catch {
				// The API is bound once composition returns; the next tick subscribes.
			}
		}
		const current = deps.sessionId();
		if (current !== sessionId) {
			const closing = host;
			host = null;
			pending = [];
			inRun.clear();
			sessionId = current;
			void closing?.close();
			if (current !== null) {
				const createdAt = Date.parse(deps.sessionCreatedAt() ?? "");
				const fresh = Number.isFinite(createdAt) && createdAt >= PROCESS_STARTED_MS - 50 && (deps.sessionFresh?.() ?? true);
				openMailHost({
					sessionId: current,
					fresh,
					deliver: (delivery) => {
						if (sessionId !== current || disposed) return;
						pending.push(delivery);
						setImmediate(pump);
					},
				}).then(
					(opened) => {
						if (disposed || sessionId !== current) void opened.close();
						else host = opened;
						pump();
					},
					(error: unknown) =>
						deps.emitNotice(
							`[PanCode] agent mail is unavailable for this session: ${error instanceof Error ? error.message : String(error)}`,
						),
				);
			}
		}
		pump();
	};

	const pump = (): void => {
		const current = host;
		if (disposed || current === null) return;
		pending = pending.filter((delivery) => delivery.task === undefined || current.taskOpen(delivery.task));
		if (pending.length === 0) return;
		if (deps.isStreaming()) {
			pending = pending.filter((delivery) => {
				const taken = delivery.urgent
					? deps.steer(delivery.text, delivery.origin)
					: deps.queueFollowUp(delivery.text, delivery.origin);
				if (taken && delivery.task !== undefined) {
					current.claimed(delivery.task);
					inRun.add(delivery.task);
				}
				return !taken;
			});
			return;
		}
		// A notice about running work has nothing to say once the work stopped.
		pending = pending.filter((delivery) => delivery.whileRunning !== true);
		if (deps.headless || turnInFlight || pending.length === 0) return;
		const api = deps.api();
		if (api.submitMachineTurn === undefined || api.machineTurnAvailable?.() !== true) return;
		const batch = pending;
		pending = [];
		const tasks = batch.flatMap((delivery) => (delivery.task === undefined ? [] : [delivery.task]));
		const origin = batch.length === 1 ? (batch[0] as MailDelivery).origin : `${batch.length} agent mails`;
		const owner = current.sessionId;
		const controller = new AbortController();
		turnInFlight = true;
		void api
			.submitMachineTurn({
				jobId: "mail",
				executionId: randomUUID(),
				text: batch.map((delivery) => delivery.text).join("\n\n"),
				origin,
				sessionId: owner,
				signal: controller.signal,
				isAdmissionCurrent: () => !disposed && host === current && deps.sessionId() === owner,
				onStarting: () => {
					for (const task of tasks) current.claimed(task);
					return true;
				},
			})
			.then(
				(result) => {
					if (result.status === "refused") {
						if (host === current) pending = [...batch, ...pending];
						return;
					}
					const outcome = result.status === "succeeded" ? "done" : "failed";
					const note =
						result.status === "succeeded"
							? "the turn that carried it ended without a status report"
							: `the turn that carried it ${result.status}${result.reason === undefined ? "" : `: ${result.reason}`}`;
					for (const task of tasks) current.settled(task, outcome, note.slice(0, 2000));
				},
				() => {
					if (host === current) pending = [...batch, ...pending];
				},
			)
			.finally(() => {
				turnInFlight = false;
				setImmediate(pump);
			});
	};

	const timer = setInterval(reconcile, RECONCILE_MS);
	timer.unref();
	setImmediate(reconcile);
	return () => {
		if (disposed) return;
		disposed = true;
		clearInterval(timer);
		unsubscribe?.();
		void host?.close();
		host = null;
	};
}
