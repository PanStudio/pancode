// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Wakes the main agent when a detached dispatch batch settles, or stops for a
 * decision only the main agent can make, while the session is idle.
 *
 * A turn that is still running when its batch settles needs nothing from
 * here: the detached-dispatch nudge continues it at turn end, and the turn
 * controller collects the batch before the next model call. What had no path
 * was a batch that settled after the turn ended, or a worker that asked the
 * main agent for a permission decision after it. Either sat waiting until the
 * operator typed something, so a coordinator had to poll for it.
 *
 * The wake is an ordinary turn through `chat.submit`, the same door the peer
 * inbox uses, so it runs under the same permissions, budget and cost caps as
 * any other turn, and the turn controller collects a settled batch into it
 * before the model call. It starts only when nothing is running, nothing is
 * queued and the surface says the operator is not in the middle of something
 * (in the terminal a draft in the composer or an open dialog). Until then it
 * waits and looks again.
 *
 * Only a batch this session watched while it was still running can wake it,
 * and each settled batch and each decision wakes it at most once. A decision
 * whose turn the session refused was not put to anyone, so it is raised again
 * while it stays pending, four times in all: a refusal can cost a compaction
 * and leaves an error, and the worker's card goes on saying whom it waits for.
 * A batch that finished before it was ever seen open (a
 * resumed session, a batch that settled inside the turn that dispatched it) is
 * left to the turn-end nudge and the next turn's collection, as before.
 */

import { countNoun } from "../core/views/count-words.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { fleetRootResultNotSavedMessage } from "../domains/dispatch/fleet-root-record.js";
import type { FleetRunLauncher } from "../domains/dispatch/fleet-run-launcher.js";
import {
	type DetachedBatchNudgeView,
	openDetachedBatchViews,
	uncollectedFleetRootViews,
} from "../domains/dispatch/nudges/dispatch-nudge.js";
import { dispatchOwnerOf, dispatchOwnership } from "../domains/dispatch/ownership.js";
import { WRITE_ROOTS_GRANT_TOOL } from "../domains/dispatch/write-root-requests.js";
import { BACKGROUND_SHELL_PREFIX, type BackgroundWork } from "../tools/background-work.js";
import { grantRequestLines, requestsAwaitingMain } from "../tools/grant-request-text.js";
import type { ChatLoop } from "./chat-loop.js";

/**
 * How often watched batches are looked at again. A run's terminal event can
 * reach the host before its assignment is durably settled, so the event alone
 * cannot say the batch is done; a later look does.
 */
const DETACHED_BATCH_WAKE_POLL_MS = 2_000;
/** How long the first refused wake leaves the session alone; each further refusal doubles it. */
const REFUSED_WAKE_RETRY_MS = 30_000;
const WAKES_PER_DECISION = 4;
export const DETACHED_BATCH_WAKE_ORIGIN = "background work";

/** A request from a worker in an open batch that waits on the main agent. */
export interface DetachedBatchDecision {
	/** Stable id of the request, so one request wakes the session once. */
	id: string;
	batchId: string;
	/** What the request asks and how to answer it. */
	lines: ReadonlyArray<string>;
}

/**
 * What became of one pending decision; none yet has no entry, and an answered one loses its entry. One the main agent
 * was told of never wakes it again.
 */
type DecisionWake =
	| { readonly kind: "waking"; readonly refusals: number }
	| { readonly kind: "told" }
	| { readonly kind: "refused"; readonly refusals: number; readonly retryAt: number }
	/** A person stopped the wake, so it waits until a turn of theirs has ended past this count. */
	| { readonly kind: "stopped"; readonly turnsEnded: number };

type DecisionWakeEvent = "look" | "admitted" | "refused" | "stopped";

/** The submit settling as refused or stopped says nothing about a decision that was admitted or queued. */
function nextDecisionWake(
	state: DecisionWake | undefined,
	event: DecisionWakeEvent,
	at: number,
	turnsEnded: number,
): DecisionWake {
	if (event === "admitted" || state?.kind === "told") return { kind: "told" };
	if (event === "stopped") return { kind: "stopped", turnsEnded };
	const refusals = state === undefined || state.kind === "stopped" ? 0 : state.refusals;
	if (event === "refused")
		return { kind: "refused", refusals: refusals + 1, retryAt: at + REFUSED_WAKE_RETRY_MS * 2 ** refusals };
	if (state?.kind === "stopped" && turnsEnded <= state.turnsEnded) return state;
	if (state?.kind === "refused" && (refusals >= WAKES_PER_DECISION || at < state.retryAt)) return state;
	return { kind: "waking", refusals };
}

export interface DetachedBatchWakeDeps {
	/** Open (uncollected) detached batches this session owns; see openDetachedBatchViews. */
	openBatches(): ReadonlyArray<DetachedBatchNudgeView>;
	/** Requests from workers in this session's open batches that the main agent must answer. */
	pendingDecisions(): ReadonlyArray<DetachedBatchDecision>;
	chat: Pick<ChatLoop, "submit" | "turnPhase" | "queuedMessages" | "getSessionId"> &
		Partial<Pick<ChatLoop, "personActivity">>;
	/** True while the operator has nothing in progress on this surface, such as a draft or an open dialog. */
	operatorIdle(): boolean;
	/**
	 * Paint the wake turn's line for the person once it is admitted, as the composer does for typed text. Absent on a
	 * surface that draws the turn from the chat's own events.
	 */
	showTurn?(text: string, origin: string): void;
	/** Called once a wake turn warning about an unsaved fleet root is admitted, so turn-end nudges do not repeat it. */
	onUnsavedNotified?(rootId: string): void;
	pollMs?: number;
	/** Monotonic. */
	now?: () => number;
	setInterval?: (callback: () => void, ms: number) => unknown;
	clearInterval?: (handle: unknown) => void;
}

export interface DetachedBatchWake {
	/** Look now: a run settled, a turn ended or the operator cleared the composer. */
	poke(): void;
	dispose(): void;
}

const finished = (view: DetachedBatchNudgeView): boolean => view.total > 0 && view.terminal >= view.total;

/** Pending main-authority permission requests from workers in the open detached batches this dispatch owner owns. */
export function detachedBatchDecisions(
	dispatch: Pick<DispatchContract, "detached" | "grants" | "owner">,
): DetachedBatchDecision[] {
	const detached = dispatch.detached;
	if (!detached || !dispatch.grants) return [];
	const owner = dispatchOwnerOf(dispatch);
	const ownership = dispatchOwnership(owner);
	const decisions: DetachedBatchDecision[] = [];
	for (const record of detached.list({ owner })) {
		if (!ownership.ownsBatch(record)) continue;
		const runIds = record.runs.flatMap((run) => [run.runId, run.assignmentId]);
		// A worker's request for wider write roots parks on the same broker as a
		// permission request; its lines name the paths and the steer call, and
		// say that approving continues the assignment as a new attempt.
		for (const view of requestsAwaitingMain(dispatch, runIds)) {
			const kind = view.tool === WRITE_ROOTS_GRANT_TOOL ? "write-root" : "permission";
			decisions.push({ id: `${kind}:${view.requestId}`, batchId: record.id, lines: grantRequestLines(view) });
		}
		// Any other request a worker parks on the main agent joins here, keyed by its own id.
	}
	return decisions;
}

function buildDetachedBatchWakeMessage(
	ready: ReadonlyArray<DetachedBatchNudgeView>,
	running: ReadonlyArray<DetachedBatchNudgeView>,
	decisions: ReadonlyArray<DetachedBatchDecision> = [],
	unsaved: ReadonlyArray<DetachedBatchNudgeView> = [],
): string {
	const parts = ["[PanCode] Background work changed while this session was idle."];
	if (ready.length > 0)
		parts.push(
			`${ready.length} background item(s) settled:\n` +
				ready
					.map((view) =>
						view.id.startsWith(BACKGROUND_SHELL_PREFIX)
							? `  - ${view.id}: finished`
							: `  - batch ${view.id}: ${view.terminal}/${view.total} run(s) finished`,
					)
					.join("\n") +
				`\nTheir results are collected into this turn. Any item that is not, collect with monitor mode="collect" batch_id=<id>. Act on the results and continue the work they were started for.`,
		);
	if (unsaved.length > 0)
		parts.push(
			`Warning: ${unsaved.length} fleet root(s) finished with result not saved:\n` +
				unsaved.map((view) => `  - ${fleetRootResultNotSavedMessage(view.id, view.resultNotSaved)}`).join("\n") +
				`\nDo not wait for them as running; inspect with monitor mode="collect" or report the persistence failure.`,
		);
	if (decisions.length > 0)
		parts.push(
			`${decisions.length} worker request(s) are waiting for your decision; the worker stays blocked until you answer:\n` +
				decisions.map((decision) => `batch ${decision.batchId}: ${decision.lines.join("\n")}`).join("\n"),
		);
	const others = running.length - new Set(decisions.map((decision) => decision.batchId)).size;
	if (others > 0) parts.push(`${others} other background item(s) are still running; leave those for later.`);
	return parts.join("\n");
}

/** What the person reads in place of the message: what ended or asks, in one line. */
function detachedBatchWakeLine(
	ready: ReadonlyArray<DetachedBatchNudgeView>,
	decisions: ReadonlyArray<DetachedBatchDecision>,
	unsaved: ReadonlyArray<DetachedBatchNudgeView>,
): string {
	const commands = ready.filter((view) => view.id.startsWith(BACKGROUND_SHELL_PREFIX)).length;
	const batches = ready.filter((view) => !view.id.startsWith(BACKGROUND_SHELL_PREFIX));
	const runs = batches.reduce((sum, view) => sum + view.total, 0);
	const outcomes = batches.flatMap((view) => Object.entries(view.terminalOutcomes ?? {}));
	const ended = (canceled: boolean) =>
		outcomes
			.filter(([outcome]) => outcome !== "succeeded" && (outcome === "canceled") === canceled)
			.reduce((sum, [, count]) => sum + count, 0);
	const facts = [
		...(runs > 0
			? [
					[
						`${countNoun(runs, "background run")} finished`,
						...(ended(false) > 0 ? [`${ended(false)} failed`] : []),
						...(ended(true) > 0 ? [`${ended(true)} canceled`] : []),
					].join(", "),
				]
			: []),
		...(commands > 0 ? [`${countNoun(commands, "background command")} finished`] : []),
		...unsaved.map((view) => `a background fleet run finished, but its result was not saved: ${view.resultNotSaved}`),
		...(decisions.length > 0
			? [`${countNoun(decisions.length, "worker request waits", "worker requests wait")} for Panos's decision`]
			: []),
	];
	return facts.join(" · ");
}

export function createDetachedBatchWake(deps: DetachedBatchWakeDeps): DetachedBatchWake {
	const pollMs = deps.pollMs ?? DETACHED_BATCH_WAKE_POLL_MS;
	const now = deps.now ?? (() => performance.now());
	const startTimer = deps.setInterval ?? ((callback, ms) => setInterval(callback, ms).unref());
	const stopTimer = deps.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
	// Batches seen open and not yet finished: the only ones whose settling may wake this session.
	const watching = new Set<string>();
	const decisionWakes = new Map<string, DecisionWake>();
	let timer: unknown = null;
	let waking = false;
	let disposed = false;

	const sessionIdle = (): boolean => {
		const { kind } = deps.chat.turnPhase();
		if (waking || kind === "streaming" || kind === "preparing") return false;
		const queued = deps.chat.queuedMessages();
		return queued.steer.length + queued.followUp.length === 0;
	};

	const syncTimer = (): void => {
		if (!disposed && watching.size > 0) {
			if (timer === null) timer = startTimer(check, pollMs);
		} else if (timer !== null) {
			stopTimer(timer);
			timer = null;
		}
	};

	const personActivity = () => deps.chat.personActivity?.() ?? { stops: 0, turnsEnded: 0 };
	const nextWake = (id: string, event: DecisionWakeEvent): DecisionWake =>
		nextDecisionWake(decisionWakes.get(id), event, now(), personActivity().turnsEnded);
	const moveDecisions = (ids: ReadonlyArray<string>, event: DecisionWakeEvent): void => {
		for (const id of ids) decisionWakes.set(id, nextWake(id, event));
	};

	const wake = (
		text: string,
		line: string,
		readyIds: ReadonlyArray<string>,
		unsavedIds: ReadonlyArray<string>,
		decisionIds: ReadonlyArray<string>,
	): void => {
		const origin = DETACHED_BATCH_WAKE_ORIGIN;
		const sessionId = deps.chat.getSessionId();
		const { stops } = personActivity();
		waking = true;
		// A settled batch the session declines to hear about is not raised again: it stays open
		// and the next turn, whoever starts it, collects it before its model call.
		void deps.chat
			.submit(text, {
				display: { text: line, note: origin },
				origin,
				announcedWork: readyIds,
				isAdmissionCurrent: () => !disposed && deps.chat.getSessionId() === sessionId,
				onQueued: () => moveDecisions(decisionIds, "admitted"),
				onAdmitted: () => {
					moveDecisions(decisionIds, "admitted");
					for (const id of unsavedIds) deps.onUnsavedNotified?.(id);
					deps.showTurn?.(line, origin);
				},
			})
			.catch(() => {})
			.finally(() => {
				waking = false;
				moveDecisions(decisionIds, personActivity().stops > stops ? "stopped" : "refused");
				syncTimer();
			});
	};

	function check(): void {
		if (disposed) return;
		let views: ReadonlyArray<DetachedBatchNudgeView>;
		let decisions: ReadonlyArray<DetachedBatchDecision>;
		try {
			views = deps.openBatches();
			decisions = deps.pendingDecisions();
		} catch {
			return;
		}
		const open = new Set(views.map((view) => view.id));
		// A collected batch leaves the open list, whoever collected it; an answered request leaves the pending list.
		for (const id of [...watching]) if (!open.has(id)) watching.delete(id);
		const pending = new Set(decisions.map((decision) => decision.id));
		for (const id of [...decisionWakes.keys()]) if (!pending.has(id)) decisionWakes.delete(id);
		for (const view of views) if (view.resultNotSaved === undefined && !finished(view)) watching.add(view.id);
		const ready = views.filter((view) => view.resultNotSaved === undefined && finished(view) && watching.has(view.id));
		const unsaved = views.filter((view) => view.resultNotSaved !== undefined && watching.has(view.id));
		const fresh = decisions.filter(({ id, batchId }) => watching.has(batchId) && nextWake(id, "look").kind === "waking");
		const freshIds = fresh.map((decision) => decision.id);
		if ((ready.length > 0 || unsaved.length > 0 || fresh.length > 0) && sessionIdle() && deps.operatorIdle()) {
			for (const view of ready) watching.delete(view.id);
			for (const view of unsaved) watching.delete(view.id);
			moveDecisions(freshIds, "look");
			wake(
				buildDetachedBatchWakeMessage(
					ready,
					views.filter((view) => view.resultNotSaved === undefined && !finished(view)),
					fresh,
					unsaved,
				),
				detachedBatchWakeLine(ready, fresh, unsaved),
				ready.map((view) => view.id),
				unsaved.map((view) => view.id),
				freshIds,
			);
		}
		syncTimer();
	}

	return {
		poke: check,
		dispose(): void {
			disposed = true;
			watching.clear();
			decisionWakes.clear();
			syncTimer();
		},
	};
}

/** What a session can leave running after its turn ends. */
export interface BackgroundWorkSources {
	dispatch: Pick<DispatchContract, "detached" | "grants" | "owner" | "getRun" | "assignments">;
	fleetRuns?: Pick<FleetRunLauncher, "uncollected" | "markCollected"> | null;
	backgroundWork?: Pick<BackgroundWork, "views" | "subscribe">;
}

/** All of a session's background work nothing has collected yet: detached batches, fleet roots and background commands. */
export function openBackgroundWork({
	dispatch,
	fleetRuns,
	backgroundWork,
}: BackgroundWorkSources): DetachedBatchNudgeView[] {
	return [
		...openDetachedBatchViews(dispatch),
		...uncollectedFleetRootViews(fleetRuns),
		...(backgroundWork?.views() ?? []),
	];
}

/** The wake over all of a session's background work. */
export function createBackgroundWorkWake(
	sources: BackgroundWorkSources,
	surface: Pick<DetachedBatchWakeDeps, "chat" | "operatorIdle" | "showTurn">,
): DetachedBatchWake {
	const { dispatch, fleetRuns, backgroundWork } = sources;
	const wake = createDetachedBatchWake({
		...surface,
		openBatches: () => openBackgroundWork(sources),
		pendingDecisions: () => detachedBatchDecisions(dispatch),
		...(fleetRuns ? { onUnsavedNotified: fleetRuns.markCollected } : {}),
	});
	// Poke only on finish so a shell that settled inside its own turn stays with the turn-end nudge (#58).
	const unsubscribe = backgroundWork?.subscribe((_shell, change) => {
		if (change === "finished") wake.poke();
	});
	return {
		poke: wake.poke,
		dispose(): void {
			unsubscribe?.();
			wake.dispose();
		},
	};
}
