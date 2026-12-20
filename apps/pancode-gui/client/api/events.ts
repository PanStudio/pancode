// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { QueryClient } from "@tanstack/react-query";
import type { SessionControl } from "../../contracts/control.js";
import type { Event } from "../../contracts/events.js";
import type { Operation } from "../../contracts/operations.js";
import { SessionDeltaKinds as SessionDeltas } from "../../contracts/runtime.js";
import type { SessionDelta, SessionSnapshot } from "../../contracts/sessions.js";
import type { QueueSnapshot } from "../../contracts/steering.js";
import { lostControlNotice } from "../chat/control-model.js";
import { telemetryInvalidations, telemetryRefresh } from "../telemetry/live-model.js";
import { onTokenRejected, tokenRejected } from "./auth-state.js";
import type { Client } from "./client.js";
import { clock } from "./clock.js";
import { FrameEventBuffer } from "./frame-buffer.js";
import { finishedOperationInvalidations } from "./operation-request-model.js";
import {
	CONFIGURED_REFRESH_KEYS,
	CONTEXT_OPERATION_REFRESH_KEYS,
	matchesSessionReadPrefix,
} from "./session-refresh-model.js";
import { advanceSessionReadScope, resetSessionBuffers, SESSION_CACHES, sessionBuffer } from "./sessions.js";
import { releaseStreamReads } from "./stream-gate.js";

type OperationEntry = { resource: string; revision: number; operation?: Operation };
export type ConnectionState = "Connecting…" | "Connected" | "Reconnecting…" | "Not connected";
/** A launch older than this was meant for a moment that has passed, such as one replayed after a reconnect. */
const LAUNCH_FRESH_MS = 10_000;
/**
 * A task start reaches the browser as several control events, and each flushes its own frame. Reading the overview
 * per frame cancelled the read the previous frame had just started, so the burst shares one trailing read.
 */
const OVERVIEW_COALESCE_MS = 150;
const runtimeKeys = new Set(["session", "session-control", "operation", ...SESSION_CACHES]);
const RESUME_SESSION_CACHES: ReadonlySet<string> = new Set(SESSION_CACHES);
const RESET_SESSION_CACHES: ReadonlySet<string> = new Set(
	SESSION_CACHES.filter((key) => key !== "session-capabilities"),
);

/** The monotonic clock and the one-shot timer behind the telemetry refresh throttle. */
interface RefreshTimers {
	now(): number;
	/** Runs `run` once after `ms`; the returned function cancels it. */
	schedule(run: () => void, ms: number): () => void;
}
const liveTimers: RefreshTimers = {
	now: () => performance.now(),
	schedule: (run, ms) => {
		const handle = setTimeout(run, ms);
		return () => clearTimeout(handle);
	},
};

/** The cached queue read for an engine's entry list, split into the steer and follow-up queues it carries. */
export function queueSnapshot(entries: NonNullable<QueueSnapshot["entries"]>): QueueSnapshot {
	return {
		steer: entries.filter((entry) => entry.kind === "steer").map((entry) => entry.text),
		followUp: entries.filter((entry) => entry.kind === "follow-up").map((entry) => entry.text),
		entries,
	};
}

export function subscribe(
	client: Client,
	queries: QueryClient,
	reportConnection: (state: ConnectionState) => void,
	/** A launch found this app open and named a page for the window it focused. */
	launch: (path: string) => void = () => {},
	/** Another window took control of a session this one held. */
	controlLost: (notice: { title: string; detail: string }) => void = () => {},
	timers: RefreshTimers = liveTimers,
) {
	// Reads held for the first hello go ahead once the stream is open, or is not about to be.
	const connection = (state: ConnectionState) => {
		if (state !== "Connecting…") releaseStreamReads(client);
		reportConnection(state);
	};
	client.bindGrantReader(
		(sessionId) => queries.getQueryData<SessionControl>(["session-control", sessionId])?.grantId ?? undefined,
	);
	let stream: EventSource | null = null;
	let cursor: string | undefined;
	let retryTimer: ReturnType<typeof setTimeout> | null = null;
	let retryMs = 1_000;
	let disposed = false;
	let epoch: string | undefined;
	let disconnected = false;
	// A proxy stream can reconnect to a different runtime under the same alias. Invalidation alone
	// would keep its predecessor's successful data visible while the replacement is still unknown.
	const resetRemoteIdentity = () => {
		if (!client.machine) return;
		void queries.resetQueries({ queryKey: ["meta"], exact: true });
		void queries.resetQueries({ queryKey: ["system", client.machine], exact: true });
	};
	const contextSnapshots = new WeakMap<ReturnType<typeof sessionBuffer>, unknown>();
	const projectContext = (held: ReturnType<typeof sessionBuffer>, snapshot: SessionSnapshot) => {
		const context = snapshot.telemetry?.usage?.context;
		if (contextSnapshots.get(held) === context) return;
		contextSnapshots.set(held, context);
		// A newer REST snapshot is just as authoritative as pushed context. Retire reads
		// that began before it, while unrelated timeline updates leave accounting alone.
		queries.setQueryData<number>(["session-context-push", snapshot.id], (revision = 0) => revision + 1);
	};
	const refreshAutonomy = (id?: string) => {
		const queryKey = id === undefined ? ["session-autonomy"] : ["session-autonomy", id];
		// Cancellation also retires query functions that do not forward an AbortSignal (GUI-03).
		void queries.cancelQueries({ queryKey });
		void queries.invalidateQueries({ queryKey });
	};
	const projectAutonomy = (snapshot: SessionSnapshot) => {
		const autonomy = snapshot.telemetry?.autonomy;
		if (!autonomy) return;
		const queryKey = ["session-autonomy", snapshot.id];
		void queries.cancelQueries({ queryKey, exact: true });
		const current = queries.getQueryData<typeof autonomy>(queryKey);
		if (current?.level === autonomy.level && current.source === autonomy.source) return;
		queries.setQueryData(queryKey, autonomy);
	};
	// REST snapshots and SSE deltas both pass through the session revision buffer before seeding mode (GUI-03).
	const projectSnapshot = (snapshot: SessionSnapshot, manual: boolean) => {
		const held = sessionBuffer(snapshot.id);
		const accepted = held.snapshot(snapshot);
		projectContext(held, accepted);
		if (!manual || queries.getQueryData(["session-autonomy", snapshot.id]) === undefined) projectAutonomy(accepted);
		// An invalidation during the first read shares that read. Its answer may predate a buffer overflow.
		if (!manual && held.hasGap) void queries.invalidateQueries({ queryKey: ["session", snapshot.id] });
	};
	const stopSnapshots = queries.getQueryCache().subscribe((event) => {
		if (event.type !== "updated" || event.action.type !== "success" || event.query.queryKey[0] !== "session") return;
		const snapshot = event.query.state.data as SessionSnapshot | undefined;
		if (snapshot) projectSnapshot(snapshot, !!event.action.manual);
	});
	for (const [, snapshot] of queries.getQueriesData<SessionSnapshot>({ queryKey: ["session"] }))
		if (snapshot) projectSnapshot(snapshot, false);

	// Pushed telemetry re-reads its session at most once per interval; later pushes wait in one trailing refresh.
	const telemetryRefreshed = new Map<string, number>();
	const telemetryPending = new Map<string, Set<string>>();
	const telemetryTimers = new Map<string, () => void>();
	/** Invalidates the keys given and any held for the session; true when the operator window moved too. */
	const refreshTelemetry = (id: string, keys: ReadonlySet<string>) => {
		telemetryTimers.get(id)?.();
		telemetryTimers.delete(id);
		const due = new Set([...(telemetryPending.get(id) ?? []), ...keys]);
		telemetryPending.delete(id);
		if (due.size === 0) return false;
		telemetryRefreshed.set(id, timers.now());
		// No cancel first: restarting an in-flight read on every push turned ten pushes into ten reads of a busy agent.
		for (const key of due) void queries.invalidateQueries({ queryKey: [key, id] });
		return due.has("telemetry");
	};
	const deferTelemetry = (id: string, keys: ReadonlySet<string>, delayMs: number) => {
		const pending = telemetryPending.get(id) ?? new Set<string>();
		for (const key of keys) pending.add(key);
		telemetryPending.set(id, pending);
		if (telemetryTimers.has(id)) return;
		telemetryTimers.set(
			id,
			timers.schedule(() => {
				telemetryTimers.delete(id);
				if (!disposed && refreshTelemetry(id, new Set()))
					void queries.invalidateQueries({ queryKey: ["operator-metrics"] });
			}, delayMs),
		);
	};
	let overviewTimer: (() => void) | null = null;
	const refreshOverview = () => {
		overviewTimer?.();
		overviewTimer = null;
		// Invalidation alone reuses a pending first read, which may have captured an older attention state.
		void queries.cancelQueries({ queryKey: ["session-overview"] });
		void queries.invalidateQueries({ queryKey: ["session-overview"] });
	};
	const deferOverview = () => {
		if (overviewTimer) return;
		overviewTimer = timers.schedule(() => {
			overviewTimer = null;
			if (!disposed) refreshOverview();
		}, OVERVIEW_COALESCE_MS);
	};
	const stopTelemetry = () => {
		overviewTimer?.();
		overviewTimer = null;
		for (const cancel of telemetryTimers.values()) cancel();
		telemetryTimers.clear();
		telemetryPending.clear();
		telemetryRefreshed.clear();
	};

	// One commit per session per display frame, however many chunks landed in it.
	const buffer = new FrameEventBuffer((events) => {
		const snapshots = new Map<string, SessionSnapshot>(),
			gaps = new Set<string>(),
			resumed = new Set<string>(),
			reset = new Set<string>(),
			configured = new Set<string>(),
			refreshReads = new Map<string, Set<string>>(),
			telemetry = new Map<string, Set<string>>(),
			finished = new Set<string>(),
			contextPushes = new Map<string, number>(),
			autonomyChanged = new Set<string>(),
			invalidate = new Set<string>(),
			operations: OperationEntry[] = [];
		let launched: string | null = null;
		for (const event of events) {
			if (Object.hasOwn(SessionDeltas, event.type)) {
				const delta = event as SessionDelta,
					held = sessionBuffer(delta.payload.resource),
					hadGap = held.hasGap,
					previousRevision = held.value?.revision ?? -1,
					previousAutonomy = held.value?.telemetry?.autonomy,
					parked = held.value?.state === "parked",
					state = held.event(delta);
				if (state && state.revision > previousRevision) snapshots.set(state.id, state);
				if (
					delta.type === "session.telemetry" &&
					delta.payload.telemetry.usage !== undefined &&
					delta.payload.revision > previousRevision &&
					state &&
					state.revision >= delta.payload.revision
				)
					contextPushes.set(delta.payload.resource, delta.payload.revision);
				if (state?.telemetry?.autonomy && state.telemetry.autonomy !== previousAutonomy) autonomyChanged.add(state.id);
				// A resumed task answers from a new agent process, so what the old one reported is stale.
				if (parked && state?.state === "open") resumed.add(state.id);
				if (delta.type === "session.reset") reset.add(delta.payload.resource);
				if (delta.type === "turn.finished") finished.add(delta.payload.resource);
				if (held.hasGap) gaps.add(delta.payload.resource);
				if (delta.type === "session.configured" || (!hadGap && held.hasGap)) configured.add(delta.payload.resource);
				if (
					delta.type === "session.telemetry" &&
					delta.payload.telemetry.autonomy &&
					delta.payload.revision > previousRevision
				)
					void queries.cancelQueries({ queryKey: ["session-autonomy", delta.payload.resource], exact: true });
				// The engine announced a new command list (a skill or an extension came or went); the counter carries no list.
				if (delta.type === "session.telemetry" && delta.payload.telemetry.commandsRevision !== undefined) {
					const keys = refreshReads.get(delta.payload.resource) ?? new Set<string>();
					keys.add("session-commands");
					refreshReads.set(delta.payload.resource, keys);
				}
				if (
					delta.type === "context.activity" ||
					delta.type === "context.status" ||
					delta.type === "session.changed" ||
					delta.type === "session.labelled" ||
					delta.type === "session.configured" ||
					delta.type === "session.reset" ||
					delta.type === "turn.started" ||
					delta.type === "turn.admitted" ||
					delta.type === "turn.finished" ||
					delta.type === "permission.requested" ||
					delta.type === "permission.resolved" ||
					delta.type === "permission.expired"
				) {
					invalidate.add("sessions");
				}
				// The saved-task list reads the project's ledger on the reads worker. Open and parked tasks are drawn from
				// the overview, so only a label or a task leaving the held set needs an immediate stream invalidation.
				if (
					delta.type === "session.labelled" ||
					(delta.type === "session.changed" &&
						(delta.payload.state === "closed" || delta.payload.state === "unknown" || delta.payload.recoveredOrphan))
				) {
					invalidate.add("session-history");
				}
				// Completed context work changes accounting and the session's durable projections.
				if (delta.type === "context.activity" && delta.payload.activity.operation?.outcome !== undefined) {
					const keys = refreshReads.get(delta.payload.resource) ?? new Set<string>();
					for (const key of CONTEXT_OPERATION_REFRESH_KEYS) keys.add(key);
					refreshReads.set(delta.payload.resource, keys);
				}
				// A sealed evidence bundle changes what the evidence and record reads return.
				if (delta.type === "evidence.ready")
					for (const key of ["evidence", "evidence-detail", "fleet-run-record"]) invalidate.add(key);
			}
			if (event.type === "hello") {
				if (disconnected) {
					resetRemoteIdentity();
					// A failed REST refresh can leave a conversation showing an error even
					// after the event stream catches up. Heal the visible read on reconnect.
					for (const key of ["session", "sessions", "session-control", "session-interview", "session-elicitation"])
						void queries.invalidateQueries({ queryKey: [key] });
					refreshAutonomy();
					disconnected = false;
				}
				void queries.invalidateQueries({ queryKey: ["meta"] }, { cancelRefetch: false });
				connection("Connected");
			}
			if (event.type === "operation.finished") {
				operations.push({ ...event.payload });
				invalidate.add("tools");
				for (const key of finishedOperationInvalidations(event.payload.kind)) invalidate.add(key);
			}
			if (event.type === "operation.progress") operations.push({ ...event.payload });
			if (event.type === "interview.changed") {
				invalidate.add("session-overview");
				void queries.cancelQueries({ queryKey: ["session-interview", event.payload.resource], exact: true });
				queries.setQueryData(["session-interview", event.payload.resource], event.payload.round);
			}
			if (event.type === "elicitation.changed") {
				void queries.cancelQueries({ queryKey: ["session-elicitation", event.payload.resource], exact: true });
				queries.setQueryData(["session-elicitation", event.payload.resource], event.payload.prompt);
			}
			if (event.type === "queue.changed") {
				invalidate.add("session-overview");
				const { resource, entries } = event.payload;
				void queries.cancelQueries({ queryKey: ["session-queue", resource], exact: true });
				queries.setQueryData<QueueSnapshot>(["session-queue", resource], queueSnapshot(entries));
			}
			if (event.type === "programs.changed") invalidate.add("tools");
			// A coalesced telemetry_update re-reads the moved topics for its session; nothing is folded here (#434).
			if (event.type === "telemetry.updated") {
				const keys = telemetry.get(event.payload.resource) ?? new Set<string>();
				for (const key of telemetryInvalidations(event.payload.update)) keys.add(key);
				telemetry.set(event.payload.resource, keys);
			}
			if (event.type === "collectives.updated") {
				const keys = refreshReads.get(event.payload.resource) ?? new Set<string>();
				keys.add("session-collectives");
				refreshReads.set(event.payload.resource, keys);
				invalidate.add("fleet-collectives");
			}
			// The facts collector rewrote the session's board after a turn: its views and figures read again.
			if (event.type === "board.changed") {
				const keys = refreshReads.get(event.payload.resource) ?? new Set<string>();
				keys.add("session-board-view");
				keys.add("session-board-figures");
				refreshReads.set(event.payload.resource, keys);
			}
			if (event.type === "host.attach") invalidate.add("host-attachments");
			if (event.type === "session.control") {
				const { resource } = event.payload;
				const key = ["session-control", resource];
				const you =
					queries.getQueryData<SessionControl>(key)?.you.clientId ??
					(client.prefix === "" ? client.credentials.clientId() : null);
				const notice = lostControlNotice(event.payload, you);
				if (notice) controlLost(notice);
				// Never synthesize control from a partial event; invalidate only this session's authoritative view.
				void queries.invalidateQueries({ queryKey: key, exact: true });
			}
			if (event.type === "app.launch" && clock.now() - Date.parse(event.at) < LAUNCH_FRESH_MS)
				launched = event.payload.path;
		}
		const scopeChanged = new Set([...resumed, ...reset]);
		for (const id of scopeChanged) advanceSessionReadScope(id);
		for (const [id, state] of snapshots) queries.setQueryData<SessionSnapshot>(["session", id], state);
		// Equal-valued telemetry still supersedes an older in-flight read.
		for (const id of contextPushes.keys())
			queries.setQueryData<number>(["session-context-push", id], (revision = 0) => revision + 1);
		for (const id of autonomyChanged) {
			const state = snapshots.get(id);
			if (state) projectAutonomy(state);
		}
		for (const id of gaps) void queries.invalidateQueries({ queryKey: ["session", id] }, { cancelRefetch: false });
		for (const id of scopeChanged) {
			// A branch switch runs inside the same agent process, so what that process announced still holds. Dropping it
			// unmounted every surface it gates until the re-read landed, the branch panel and its focused heading too.
			const topics = resumed.has(id) ? RESUME_SESSION_CACHES : RESET_SESSION_CACHES;
			const predicate = ({ queryKey }: { readonly queryKey: readonly unknown[] }) =>
				matchesSessionReadPrefix(queryKey, id, topics);
			void queries.cancelQueries({ predicate });
			// A replacement runtime or branch cannot inherit the previous read's successful data.
			void queries.resetQueries({ predicate });
		}
		for (const [id, keys] of refreshReads) {
			if (keys.size === 0) continue;
			if (keys.size === 1) {
				const key = keys.values().next().value;
				if (key !== undefined) {
					void queries.cancelQueries({ queryKey: [key, id] });
					void queries.invalidateQueries({ queryKey: [key, id] });
				}
				continue;
			}
			const batch: ReadonlySet<string> = new Set(keys);
			const predicate = ({ queryKey }: { readonly queryKey: readonly unknown[] }) =>
				matchesSessionReadPrefix(queryKey, id, batch);
			void queries.cancelQueries({ predicate });
			void queries.invalidateQueries({ predicate, refetchType: "active" });
		}
		let operatorMetrics = false;
		for (const id of new Set([...telemetry.keys(), ...finished])) {
			const keys = telemetry.get(id) ?? new Set<string>();
			// A key refreshed above already reads the newest state.
			for (const key of refreshReads.get(id) ?? []) keys.delete(key);
			// The turn's last numbers land now, not a throttle interval later.
			const decision = finished.has(id)
				? ({ refresh: "now" } as const)
				: telemetryRefresh(timers.now(), telemetryRefreshed.get(id));
			if (decision.refresh === "now") operatorMetrics = refreshTelemetry(id, keys) || operatorMetrics;
			else deferTelemetry(id, keys, decision.delayMs);
		}
		if (operatorMetrics) invalidate.add("operator-metrics");
		for (const id of configured) {
			const held = sessionBuffer(id);
			if (!resumed.has(id) && (held.hasGap || !held.value?.telemetry?.autonomy)) refreshAutonomy(id);
			const predicate = ({ queryKey }: { readonly queryKey: readonly unknown[] }) =>
				matchesSessionReadPrefix(queryKey, id, CONFIGURED_REFRESH_KEYS);
			void queries.cancelQueries({ predicate });
			void queries.invalidateQueries({ predicate });
		}
		for (const entry of operations) {
			if (entry.operation)
				queries.setQueryData<Operation>(["operation", entry.resource], (current) =>
					current && current.revision > entry.revision ? current : entry.operation,
				);
			else void queries.invalidateQueries({ queryKey: ["operation", entry.resource] });
		}
		if (
			invalidate.has("sessions") ||
			events.some(
				(event) =>
					event.type === "fleet.enqueued" ||
					event.type === "fleet.started" ||
					event.type === "fleet.completed" ||
					event.type === "fleet.failed" ||
					event.type === "job.changed" ||
					event.type === "job.listed",
			)
		)
			invalidate.add("session-overview");
		// The first read waits for hello, so hello refreshes at once: the held read is retired before it goes out.
		if (events.some((event) => event.type === "hello")) {
			invalidate.delete("session-overview");
			refreshOverview();
		} else if (invalidate.delete("session-overview")) deferOverview();
		for (const key of invalidate) void queries.invalidateQueries({ queryKey: [key] });
		if (launched !== null) launch(launched);
	});

	const retry = () => {
		connection(tokenRejected() ? "Not connected" : "Reconnecting…");
		if (tokenRejected()) return;
		retryTimer = setTimeout(() => {
			retryTimer = null;
			void connect();
		}, retryMs);
		retryMs = Math.min(retryMs * 2, 30_000);
	};
	let attempt = 0;
	const connect = async () => {
		if (disposed || tokenRejected()) return;
		const current = ++attempt;
		let url: string;
		try {
			// A single-use ticket from this app; the credential stays out of the URL.
			url = await client.eventsUrl(cursor);
		} catch {
			// A refused launch link is learned by the exchange itself; anything else retries.
			if (!disposed && current === attempt) retry();
			return;
		}
		if (disposed || current !== attempt || tokenRejected()) return;
		const source = new EventSource(url);
		stream = source;
		const receive = (message: MessageEvent<string>) => {
			if (disposed || stream !== source) return;
			let event: Event;
			try {
				event = JSON.parse(message.data) as Event;
			} catch {
				// The cursor stays put so a reconnect resumes before this frame; the payload is not logged.
				console.error(
					`PanCode skipped a malformed ${message.type || "event"} frame${message.lastEventId ? ` (${message.lastEventId})` : ""}.`,
				);
				return;
			}
			cursor = `${event.epoch}:${event.seq}`;
			const changed = epoch !== undefined && epoch !== event.epoch;
			if (epoch !== event.epoch) {
				epoch = event.epoch;
				client.adoptEpoch(epoch);
			}
			// Discard only the old epoch's unpainted text, never the first frame of its replacement.
			if (changed || event.type === "resync") {
				buffer.clear();
				stopTelemetry();
				disconnected = false;
				void queries.cancelQueries();
				resetSessionBuffers();
				resetRemoteIdentity();
				void queries.resetQueries({
					predicate: ({ queryKey: [key] }) => typeof key === "string" && runtimeKeys.has(key),
				});
				void queries.invalidateQueries({}, { cancelRefetch: false });
				if (event.type === "resync") return;
			}
			if (event.type === "hello") retryMs = 1_000;
			buffer.push(event);
		};
		for (const type of [
			"hello",
			"resync",
			"operation.progress",
			"operation.finished",
			"programs.changed",
			"board.changed",
			"host.attach",
			"interview.changed",
			"elicitation.changed",
			"queue.changed",
			"telemetry.updated",
			"collectives.updated",
			"app.launch",
			"session.control",
			...Object.keys(SessionDeltas),
		])
			source.addEventListener(type, receive as EventListener);
		source.onerror = () => {
			if (disposed || stream !== source) return;
			disconnected = true;
			// Paint every received event before reporting a connection loss.
			buffer.flush();
			resetRemoteIdentity();
			// The browser's own retry would present the same ticket, which the server has already
			// spent, so every loss reconnects here with a fresh one. Minting it is an ordinary request,
			// whose 401 handling also learns of a refused launch link.
			source.close();
			stream = null;
			retry();
		};
	};
	void connect();
	// The refusal can also be learned after the last stream error, from an ordinary request.
	const stopWatching = onTokenRejected(() => {
		if (retryTimer !== null) clearTimeout(retryTimer);
		retryTimer = null;
		stream?.close();
		stream = null;
		connection("Not connected");
	});
	const onVisibility = () => {
		if (document.visibilityState === "visible") buffer.flush();
	};
	document.addEventListener("visibilitychange", onVisibility);
	// Chrome keeps a page it navigated away from in its back/forward cache with this stream still open. Each such
	// page held one of the six connections a browser allows per host, so after a few address-bar navigations fonts
	// and API reads queued behind dead streams. A hidden page lets its stream go and a restored one resumes from the
	// cursor it kept.
	const onPageHide = () => {
		buffer.flush();
		disconnected = true;
		if (retryTimer !== null) clearTimeout(retryTimer);
		retryTimer = null;
		attempt += 1;
		stream?.close();
		stream = null;
	};
	const onPageShow = (event: PageTransitionEvent) => {
		if (!event.persisted || disposed || stream !== null) return;
		retryMs = 1_000;
		void connect();
	};
	const page = typeof window === "undefined" ? null : window;
	page?.addEventListener("pagehide", onPageHide);
	page?.addEventListener("pageshow", onPageShow);
	return () => {
		disposed = true;
		client.bindGrantReader(null);
		stopSnapshots();
		stopTelemetry();
		document.removeEventListener("visibilitychange", onVisibility);
		page?.removeEventListener("pagehide", onPageHide);
		page?.removeEventListener("pageshow", onPageShow);
		stopWatching();
		if (retryTimer !== null) clearTimeout(retryTimer);
		// Closing the buffer first stops a scheduled frame landing in a torn-down tree.
		buffer.close();
		stream?.close();
	};
}
