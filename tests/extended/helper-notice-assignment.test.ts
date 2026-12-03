// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok } from "node:assert/strict";
import { test } from "node:test";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { createNotificationCenter } from "../../src/interactive/footer/notifications.js";
import { createInteractiveEventProjection } from "../../src/interactive/interactive-event-projection.js";
import { createInteractiveSubscriptions } from "../../src/interactive/interactive-subscriptions.js";
import type { ChatLoopEvent } from "../../src/session-control/chat-loop.js";

const identity = {
	agentId: "scout",
	agentAudience: "shadow" as const,
	requestOrigin: "harness" as const,
	connectionId: "inception",
	wireModelId: "mercury-2.5",
	runtimeId: "inception",
	runtimeKind: "http" as const,
};

function footer() {
	const bus = createTelemetryHub();
	const notifications = createNotificationCenter();
	const noop = (): void => undefined;
	const subscriptions = createInteractiveSubscriptions({
		bus,
		agentTraits: (agentId) => (agentId === "context-bootstrap" ? ["context-generator"] : []),
		refreshFooter: noop,
		renderTaskIsland: noop,
		renderContextIsland: noop,
		requestRender: noop,
		notify: (level, text, key) => {
			notifications.add(key ? { level, text, key } : { level, text });
		},
	});
	const shown = () => notifications.list().map((notice) => `${notice.level}: ${notice.text}`);
	return { bus, shown, dispose: () => subscriptions.dispose() };
}

test("a retried helper leaves the footer on its assignment's terminal state and run", () => {
	const { bus, shown, dispose } = footer();
	try {
		bus.emit("run.started", { ...identity, runId: "run-a", pid: null, assignmentId: "run-a", attempt: 0 });
		bus.emit("run.failed", {
			...identity,
			runId: "run-a",
			outcome: "failed",
			outcomeDetail: null,
			reason: "failed",
		});
		deepStrictEqual(shown(), ["warning: PanCode's Scout helper failed; your turn is not affected · /fleet shows why"]);
		bus.emit("run.started", { ...identity, runId: "run-b", pid: null, assignmentId: "run-a", attempt: 1 });
		deepStrictEqual(shown(), ["info: PanCode's Scout helper is working"]);
		bus.emit("run.completed", { ...identity, runId: "run-b", outcome: "succeeded" } as never);
		deepStrictEqual(shown(), ["success: PanCode's Scout helper finished"]);
	} finally {
		dispose();
	}
});

test("parallel helpers keep one notice each", () => {
	const { bus, shown, dispose } = footer();
	try {
		for (const runId of ["run-a", "run-c"])
			bus.emit("run.started", { ...identity, runId, pid: null, assignmentId: runId, attempt: 0 });
		bus.emit("run.failed", {
			...identity,
			runId: "run-c",
			outcome: "failed",
			outcomeDetail: null,
			reason: "failed",
		});
		deepStrictEqual(shown(), [
			"warning: PanCode's Scout helper failed; your turn is not affected · /fleet shows why",
			"info: PanCode's Scout helper is working",
		]);
	} finally {
		dispose();
	}
});

test("a shadow worker the operator's turn dispatched is announced as the operator's, its failover included", () => {
	const { bus, shown, dispose } = footer();
	try {
		const asked = { ...identity, requestOrigin: "agent" as const };
		bus.emit("run.started", { ...asked, runId: "run-a", pid: null, assignmentId: "run-a", attempt: 0 });
		bus.emit("run.failed", { ...asked, runId: "run-a", outcome: "failed", outcomeDetail: null, reason: "failed" });
		deepStrictEqual(shown(), ["warning: Your Scout worker failed · /fleet shows why"]);
		const failover = { ...identity, requestOrigin: "internal" as const, rootRequestOrigin: "user" as const };
		bus.emit("run.started", { ...failover, runId: "run-b", pid: null, assignmentId: "run-a", attempt: 1 });
		deepStrictEqual(shown(), ["info: Your Scout worker is working"]);
		bus.emit("run.completed", { ...failover, runId: "run-b", outcome: "succeeded" } as never);
		deepStrictEqual(shown(), ["success: Your Scout worker finished"]);
	} finally {
		dispose();
	}
});

test("context generators use the composer progress rail without helper notices or transcript blocks", () => {
	const { bus, shown, dispose } = footer();
	try {
		bus.emit("run.started", {
			...identity,
			agentId: "context-bootstrap",
			agentAudience: "internal",
			requestOrigin: "internal",
			runId: "context-run",
			pid: null,
			assignmentId: "context-run",
			attempt: 0,
		});
		bus.emit("run.completed", {
			...identity,
			agentId: "context-bootstrap",
			agentAudience: "internal",
			requestOrigin: "internal",
			runId: "context-run",
			outcome: "succeeded",
		} as never);
		deepStrictEqual(shown(), []);
	} finally {
		dispose();
	}
});

test("context reduction status uses the footer while errors retain transcript evidence", () => {
	const noop = (): void => undefined;
	const handlers: Array<(event: ChatLoopEvent) => void> = [];
	const ingress = (event: ChatLoopEvent): void => {
		for (const handler of handlers) handler(event);
	};
	const transcript: ChatLoopEvent[] = [];
	const footer: string[] = [];
	let helperDismissals = 0;
	const dismissed: string[] = [];
	const projection = createInteractiveEventProjection({
		bus: createTelemetryHub(),
		chat: {
			onEvent: (handler) => {
				handlers.push(handler);
				return noop;
			},
			cancel: noop,
		},
		status: { subscribe: () => noop },
		getTerminalColumns: () => 80,
		applyChatEvent: (event) => transcript.push(event),
		setFollowUpMessages: noop,
		isAskUserWaiting: () => false,
		closeAskUserSession: noop,
		resetAskUserCancellation: noop,
		recordToolStart: noop,
		recordToolEnd: noop,
		setLastTurnSummary: noop,
		startTerminalProgress: noop,
		stopTerminalProgress: noop,
		refreshLiveWorkspaceGit: noop,
		refreshFooter: noop,
		requestRender: noop,
		notify: (_level, text) => footer.push(text),
		dismissNotification: (key) => dismissed.push(key),
		supersedeWorkNotifications: () => {
			helperDismissals += 1;
		},
		appendTranscriptNotice: noop,
		refreshSettingsOverlay: noop,
	});
	const status = {
		type: "notice",
		level: "info",
		surface: "transcript",
		text: "[context engine] llm_summary: 12 messages summarized",
	} as const;
	ingress(status);
	deepStrictEqual(footer, [status.text]);
	deepStrictEqual(transcript, []);
	const failure = { ...status, level: "error" as const, text: "[context engine] checkpoint failed" };
	ingress(failure);
	deepStrictEqual(transcript, [failure]);
	ingress({ type: "agent_start" } as ChatLoopEvent);
	deepStrictEqual(helperDismissals, 1);
	// A finish footer describes the turn that raised it, the lowered-claim assessment included (FX-38).
	ok(["finish.unverified", "finish.coverage-unverified", "finish.assessed"].every((key) => dismissed.includes(key)));
	projection.dispose();
});

test("session switch clears held failure notices and drops foreign-session worker events (257)", async () => {
	const bus = createTelemetryHub();
	const notifications = createNotificationCenter();
	const applied: string[] = [];
	const recorded: string[] = [];
	const noop = (): void => undefined;
	let sessionId: string | null = "session-a";
	const subscriptions = createInteractiveSubscriptions({
		bus,
		getSessionId: () => sessionId,
		refreshFooter: noop,
		renderTaskIsland: noop,
		renderContextIsland: noop,
		requestRender: noop,
		applyWorkerState: (state) => applied.push(state.assignmentId),
		recordWorkerRun: (fields) => recorded.push(fields.runId),
		notify: (level, text, key) => {
			notifications.add(key ? { level, text, key } : { level, text });
		},
	});
	try {
		const userWorker = { ...identity, agentAudience: "base" as const, requestOrigin: "user" as const };
		bus.emit("run.started", {
			...userWorker,
			runId: "run-old",
			sessionId: "session-a",
			pid: null,
			assignmentId: "run-old",
			attempt: 0,
		});
		bus.emit("run.failed", {
			...userWorker,
			runId: "run-old",
			sessionId: "session-a",
			outcome: "failed",
			reason: "failed",
			outcomeDetail: "boom",
			lineage: { rootRunId: "run-old", parentRunId: null, attempt: 0, depth: 0 },
		});
		// Switch session before the 400 ms held-failure timer fires.
		sessionId = "session-b";
		bus.emit("session.parked", { sessionId: "session-a", reason: "create_new", at: Date.now() });
		await new Promise((resolve) => setTimeout(resolve, 450));
		deepStrictEqual(
			notifications.list().map((n) => n.key),
			[],
			"held failure timer from session-a must not fire in session-b",
		);
		applied.length = 0;
		recorded.length = 0;
		// Late events from session-a must not create cards, ledger entries, or helper warnings in session-b.
		bus.emit("run.started", {
			...identity,
			runId: "run-late",
			sessionId: "session-a",
			pid: null,
			assignmentId: "run-late",
			attempt: 0,
		});
		bus.emit("run.failed", {
			...identity,
			runId: "run-late",
			sessionId: "session-a",
			outcome: "failed",
			reason: "failed",
			outcomeDetail: "boom",
			lineage: { rootRunId: "run-late", parentRunId: null, attempt: 0, depth: 0 },
		});
		deepStrictEqual(applied, []);
		deepStrictEqual(recorded, []);
		deepStrictEqual(notifications.list(), []);
	} finally {
		subscriptions.dispose();
	}
});
