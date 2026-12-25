// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The receiving end of the live operator inbox (src/domains/user-tasks/watch.ts).
 *
 * A task another terminal hands to this session becomes a user turn through
 * two doors: `chat.submit` when nothing is running, the follow-up queue when a
 * run is. Agent mail between sessions is not this inbox; it is agentives
 * (`src/session-control/mail-delivery.ts`). Delivery follows a transition
 * this controller observes: a task already handed here when the controller
 * starts, or when the session under it changes, is the baseline and never
 * submitted again, so a restart does not replay a handoff still waiting to be
 * picked. A hand made from this terminal is marked before the watcher can see
 * its write, because that path already submits its own turn; the mark holds for
 * as long as the task stays handed to that session, so an edit made before the
 * watcher's refresh is not read as a second handoff.
 */

import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { AgentStatusChangedPayload } from "../core/telemetry/live-events.js";
import { formatUserTaskHandoff } from "../domains/user-tasks/handoff.js";
import type { UserTask, UserTasksStore } from "../domains/user-tasks/store.js";
import type { UserTasksInboxWatcher } from "../domains/user-tasks/watch.js";
import type { ChatLoop } from "../session-control/chat-loop.js";

interface UserTasksInboxDeps {
	bus: Pick<TelemetryHub, "subscribe">;
	watcher: Pick<UserTasksInboxWatcher, "current" | "subscribe">;
	chat: Pick<ChatLoop, "submit" | "queueFollowUp" | "turnPhase" | "getSessionId" | "onSessionReset">;
	/** Paint a task that starts a fresh turn into the transcript; called only once the turn is admitted. */
	showTurn: (text: string, origin: string) => void;
	/** The inbox changed: the footer count may have moved. */
	onChange?: () => void;
	log?: (text: string) => void;
}

interface UserTasksInbox {
	/** A hand this terminal made and already submitted; the watcher's view of it is never delivered again. */
	markHandled(id: string, updatedAt: string, sessionId?: string): void;
	dispose(): void;
}

/** What this session is doing, as a delivery needs to know it. */
type ReceiverState = "idle" | "busy" | "blocked" | "unknown";

const handledKey = (id: string, updatedAt: string): string => `${id}\0${updatedAt}`;

function addressedTo(task: UserTask | undefined, sessionId: string): boolean {
	return (
		task !== undefined && (task.status === "handed" || task.status === "picked") && task.handedSessionId === sessionId
	);
}

/** A store whose `hand` marks the handed task before returning, so the watcher never delivers the local hand twice. */
export function markingHands(
	store: UserTasksStore,
	mark: (id: string, updatedAt: string, sessionId: string | undefined) => void,
): UserTasksStore {
	return {
		...store,
		hand(id: string, sessionId?: string): UserTask {
			const task = store.hand(id, sessionId);
			mark(task.id, task.updatedAt, task.handedSessionId);
			return task;
		},
	};
}

export function createUserTasksInbox(deps: UserTasksInboxDeps): UserTasksInbox {
	const log = deps.log ?? ((): void => undefined);
	let disposed = false;
	let submitting = false;
	let generation = 0;
	let lastPhase: AgentStatusChangedPayload["phase"] | null = null;
	let prev: ReadonlyArray<UserTask> = deps.watcher.current();
	const handled = new Set<string>();
	/** Task id to the session this terminal handed it to; held while the task stays addressed there, cleared on rebase. */
	const handedHere = new Map<string, string>();
	const pending = new Map<string, UserTask>();

	const state = (): ReceiverState => {
		if (disposed) return "unknown";
		if (lastPhase === "tool_blocked") return "blocked";
		// A settling submit may have read the queue for the last time, so a task then starts a turn of its own.
		const { kind } = deps.chat.turnPhase();
		if (kind !== "idle" && kind !== "settling") return "busy";
		return lastPhase === null || lastPhase === "idle" || lastPhase === "ended" ? "idle" : "unknown";
	};

	const origin = (task: UserTask): string => `operator task ${task.id} handed to this session`;

	/** Drop what is no longer handed here, or was handed from this terminal. */
	const prune = (sessionId: string | null): void => {
		const latest = new Map(deps.watcher.current().map((task) => [task.id, task]));
		for (const [id] of pending) {
			const task = latest.get(id);
			if (
				!task ||
				sessionId === null ||
				task.status !== "handed" ||
				task.handedSessionId !== sessionId ||
				handedHere.get(id) === sessionId ||
				handled.has(handledKey(task.id, task.updatedAt))
			)
				pending.delete(id);
			else pending.set(id, task);
		}
	};

	const submit = (task: UserTask, sessionId: string): void => {
		const text = formatUserTaskHandoff(task);
		const from = origin(task);
		handled.add(handledKey(task.id, task.updatedAt));
		pending.delete(task.id);
		submitting = true;
		const gen = generation;
		let admitted = false;
		// The first of admission or settlement frees the slot; the later one must not clear a newer submission's.
		let released = false;
		const release = (): boolean => {
			if (released) return false;
			released = true;
			submitting = false;
			return true;
		};
		const settle = (why: string | null): void => {
			const freed = release();
			if (why !== null) log(why);
			// A task that arrived while this one was in flight is not stranded until an unrelated event.
			if (freed && !disposed) deliver();
		};
		deps.chat
			.submit(text, {
				display: { text, note: from },
				origin: from,
				isAdmissionCurrent: () => !disposed && gen === generation && deps.chat.getSessionId() === sessionId,
				onAdmitted: () => {
					admitted = true;
					release();
					deps.showTurn(text, from);
					if (!disposed) deliver();
				},
			})
			// A declined turn is logged and not retried; the task stays handed on disk.
			.then(
				() => settle(admitted ? null : `operator task ${task.id} was not admitted`),
				(error: unknown) =>
					settle(`operator task ${task.id} was not admitted: ${error instanceof Error ? error.message : String(error)}`),
			);
	};

	const deliver = (): void => {
		if (disposed || submitting) return;
		const sessionId = deps.chat.getSessionId();
		prune(sessionId);
		if (pending.size === 0 || sessionId === null) return;
		const now = state();
		// Blocked or unknown: the task waits for the next status change.
		if (now === "blocked" || now === "unknown") return;
		if (now === "busy") {
			for (const task of [...pending.values()]) {
				const text = formatUserTaskHandoff(task);
				const from = origin(task);
				if (deps.chat.queueFollowUp(text, { text, note: from }, from)) {
					handled.add(handledKey(task.id, task.updatedAt));
					pending.delete(task.id);
				}
			}
			return;
		}
		const first = pending.values().next();
		if (!first.done) submit(first.value, sessionId);
	};

	const onTasks = (tasks: ReadonlyArray<UserTask>): void => {
		if (disposed) return;
		const latest = new Map(tasks.map((task) => [task.id, task]));
		// A local hand stops counting once its task is no longer addressed to the session it went to.
		for (const [id, handedTo] of handedHere) if (!addressedTo(latest.get(id), handedTo)) handedHere.delete(id);
		const sessionId = deps.chat.getSessionId();
		if (sessionId !== null) {
			const before = new Map(prev.map((task) => [task.id, task]));
			for (const task of tasks) {
				if (task.status !== "handed" || task.handedSessionId !== sessionId) continue;
				// An acceptance edit on a handed task, or a picked task repaired back to handed, is not a new handoff.
				if (addressedTo(before.get(task.id), sessionId)) continue;
				// This terminal handed it here and submitted its own turn; a later edit does not make it new.
				if (handedHere.get(task.id) === sessionId) continue;
				if (handled.has(handledKey(task.id, task.updatedAt))) continue;
				pending.set(task.id, task);
			}
		}
		prev = tasks;
		deps.onChange?.();
		deliver();
	};

	/** The conversation changed: what is already handed is the new baseline, and nothing pending carries over. */
	const rebase = (): void => {
		if (disposed) return;
		generation += 1;
		pending.clear();
		handedHere.clear();
		prev = deps.watcher.current();
		deps.onChange?.();
		deliver();
	};

	const unsubscribeReset = deps.chat.onSessionReset?.(rebase);
	const unsubscribers = [
		deps.watcher.subscribe(onTasks),
		deps.bus.subscribe("agent.status_changed", (payload) => {
			lastPhase = payload.phase;
			deliver();
		}),
		deps.bus.subscribe("session.parked", rebase),
		deps.bus.subscribe("session.reattached", rebase),
		...(unsubscribeReset ? [unsubscribeReset] : []),
	];

	return {
		markHandled(id: string, updatedAt: string, sessionId?: string): void {
			handled.add(handledKey(id, updatedAt));
			const to = sessionId ?? deps.chat.getSessionId();
			if (to !== null) handedHere.set(id, to);
			const waiting = pending.get(id);
			if (waiting && (waiting.updatedAt === updatedAt || waiting.handedSessionId === to)) pending.delete(id);
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			for (const unsubscribe of unsubscribers) unsubscribe();
			pending.clear();
		},
	};
}
