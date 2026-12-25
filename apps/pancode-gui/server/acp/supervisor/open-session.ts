// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomUUID } from "node:crypto";
import { Value } from "typebox/value";
import { CollectivesUpdateNotification } from "../../../contracts/collectives.js";
import { ELICITATION_CANCEL_METHOD, ELICITATION_REQUEST_METHOD } from "../../../contracts/elicitation.js";
import { INTERVIEW_CANCEL_METHOD, INTERVIEW_REQUEST_METHOD } from "../../../contracts/interviews.js";
import { PERMISSION_WITHDRAW_METHOD } from "../../../contracts/permissions.js";
import { emptySession } from "../../../contracts/session-projection.js";
import type { SessionDelta, SessionSnapshot } from "../../../contracts/sessions.js";
import { QueueChanged } from "../../../contracts/steering.js";
import { TelemetryUpdate } from "../../../contracts/telemetry.js";
import {
	ACP_COLLECTIVES_UPDATE_NOTIFICATION,
	ACP_CONTROL_UPDATE_NOTIFICATION,
	ACP_EVENT_NOTIFICATION,
	ACP_QUEUE_CHANGED_NOTIFICATION,
	ACP_READOUTS_NOTIFICATION,
	ACP_TELEMETRY_UPDATE_NOTIFICATION,
	AcpControlUpdateNotificationSchema,
	AcpReadoutsNotification,
	type AcpSessionControlLink,
} from "../../../contracts/wire.js";
import { ACP_CONTEXT_STATUS_METHOD } from "../../pancode/http-shims.js";
import { startAcpChild } from "../../process-policy.js";
import type { EventHub } from "../../services/event-hub.js";
import { AppProblem, checkSchema } from "../../services/problem.js";
import type { WorkspaceService } from "../../services/workspaces.js";
import type { Entry } from "../child-entry.js";
import { DROPPED_FRAMES_PER_TURN, FrameFault, STDERR_TAIL_BYTES, TURN_UNREADABLE } from "../child-lifecycle.js";
import type { ChildRow } from "../children-file.js";
import { AcpClient, acpProblem, record } from "../client.js";
import { Elicitations } from "../elicitations.js";
import { EventFault, fleetEvent } from "../fleet-events.js";
import { Interviews } from "../interviews.js";
import type { PermissionTimers } from "../permissions.js";
import { Permissions } from "../permissions.js";
import { SessionWorkers } from "../session-overview.js";
import { type JobProjectionHost, jobChanged, seedJobs } from "./job-projection.js";
import { type RetirementHost, retire } from "./retirement.js";
import { type SessionUpdateHost, update } from "./session-update.js";
import { IDLE } from "./turn-life.js";
import { admit, failTurn, finishReplay, hasQueue } from "./turn-slots.js";

/** The Supervisor members starting and wiring one bound ACP child read and write. */
interface OpenSessionHost extends SessionUpdateHost, JobProjectionHost, RetirementHost {
	readonly workspaces: WorkspaceService;
	readonly hub: EventHub;
	readonly env: NodeJS.ProcessEnv;
	readonly permissionTimers?: PermissionTimers | undefined;
	readonly loading: Set<string>;
	readonly stopping: boolean;
	readonly floor: number;
	starting: number;
	get(id: string): SessionSnapshot;
	cancelEntry(entry: Entry): Promise<void>;
	contextStatus(id: string): Promise<unknown>;
	followCollectives(id: string, follow?: boolean): Promise<unknown>;
	onControlUpdate?: (sessionId: string, child: AcpClient, holder: AcpSessionControlLink | null) => void;
}

/**
 * Autonomy is a GUI-held override; routing controls come from the restored ACP session.
 * Reapplying a cached route would overwrite newer ledger choices made through another client (AUD-3).
 */
async function restoreChoices(host: OpenSessionHost, entry: Entry, id: string) {
	const level = host.parkedAutonomy.get(id);
	host.parkedAutonomy.delete(id);
	const refused = (error: unknown) => {
		console.error(
			`[pancode:gui] session ${id} could not restore a choice: ${error instanceof Error ? error.message : String(error)}`,
		);
	};
	if (level !== undefined) {
		try {
			await entry.client.autonomy(id, level);
		} catch (error) {
			refused(error);
		}
	}
}

export async function openSession(
	host: OpenSessionHost,
	workspaceId: string,
	existingId?: string,
	resume = false,
	label?: string,
	onReady?: (child: {
		readonly sessionId: string;
		readonly workspaceId: string;
		readonly client: AcpClient;
	}) => Promise<void>,
) {
	if (host.stopping) throw new AppProblem("unavailable", "The server is shutting down.");
	if (existingId && (host.entries.has(existingId) || host.loading.has(existingId)))
		throw new AppProblem("conflict", "Session is already open in this server.");
	host.starting++;
	if (existingId) host.loading.add(existingId);
	let entry: Entry | undefined;
	try {
		const workspace = await host.workspaces.get(workspaceId),
			transport = await startAcpChild(workspace.path, host.env),
			id = existingId ?? randomUUID();
		if (!transport.pid) {
			await transport.forceTerminate();
			throw new AppProblem("upstream_acp", "ACP child did not start.");
		}
		let row: ChildRow;
		try {
			row = await host.children.record(transport.pid, id, workspaceId);
		} catch (error) {
			await transport.forceTerminate();
			throw error;
		}
		entry = {
			id,
			cwd: workspace.path,
			client: new AcpClient(transport),
			row,
			turn: IDLE,
			closing: false,
			bound: false,
			eventSequence: 0,
			activeAt: performance.now(),
			queueEmpty: null,
			queueVersion: 0,
			...(resume ? { resuming: true } : {}),
		};
		// A session loaded again starts above every revision this server has published, so a window
		// still holding its earlier snapshot takes the new one instead of ignoring it as older.
		if (!resume)
			host.snapshots.set(
				id,
				existingId
					? { ...emptySession(id, workspaceId), revision: host.floor + 1, label: label || null }
					: emptySession(id, workspaceId),
			);
		host.entries.set(id, entry);
		host.starting--;
		const owned = entry;
		owned.permissions = new Permissions(
			(type, permission) =>
				host.publish({ type, payload: { resource: owned.id, revision: host.revision(owned.id), permission } }),
			() => host.cancelEntry(owned),
			host.permissionTimers,
			(reason) =>
				host.notice(owned, `PanCode asked for an approval this window could not show, so it was declined. (${reason})`),
		);
		// Stderr can carry paths and model text: it stays in memory and in this task's own crash notice.
		transport.onStderr((chunk) => {
			owned.stderrTail = `${owned.stderrTail ?? ""}${chunk}`.slice(-STDERR_TAIL_BYTES);
		});
		owned.interviews = new Interviews(
			(round) => host.hub.publish({ type: "interview.changed", payload: { resource: owned.id, round } }),
			(outcome) => {
				if (!outcome.settled && outcome.status === "expired") {
					host.notice(owned, "A pending question expired before it was answered.");
				}
			},
		);
		transport.onRequest(INTERVIEW_REQUEST_METHOD, (params) => {
			if (!owned.client.capabilities.interviews)
				throw new AppProblem("conflict", "This peer has not announced interview support.");
			return owned.interviews?.request(owned.id, owned.turn.turnId, params);
		});
		transport.onNotification(INTERVIEW_CANCEL_METHOD, (params) => {
			if (owned.client.capabilities.interviews?.cancel === INTERVIEW_CANCEL_METHOD)
				owned.interviews?.withdraw(owned.id, params);
		});
		owned.elicitations = new Elicitations(
			(prompt) => host.hub.publish({ type: "elicitation.changed", payload: { resource: owned.id, prompt } }),
			(outcome) => {
				if (outcome.completed) {
					host.notice(owned, `${outcome.server} confirmed the browser link completed.`);
				} else if (!outcome.settled && outcome.status === "expired") {
					host.notice(owned, `The MCP request from ${outcome.server} expired before it was answered.`);
				}
			},
		);
		transport.onRequest(ELICITATION_REQUEST_METHOD, (params) => {
			if (!owned.client.capabilities.elicitation)
				throw new AppProblem("conflict", "This peer has not announced MCP elicitation support.");
			return owned.elicitations?.request(owned.id, owned.turn.turnId, params);
		});
		transport.onNotification(ELICITATION_CANCEL_METHOD, (params) => {
			if (owned.client.capabilities.elicitation?.cancel === ELICITATION_CANCEL_METHOD)
				owned.elicitations?.withdraw(owned.id, params);
		});
		transport.onNotification(PERMISSION_WITHDRAW_METHOD, (params) => {
			owned.permissions?.withdraw(owned.id, params);
		});
		transport.onNotification(ACP_QUEUE_CHANGED_NOTIFICATION, (params) => {
			if (record(params).sessionId !== owned.id) return;
			owned.queueEmpty = null;
			owned.queueVersion++;
			const changed = Value.Clean(QueueChanged, structuredClone(params));
			if (checkSchema(QueueChanged, changed) && changed.sessionId === owned.id) {
				owned.queueEmpty = changed.entries.length === 0;
				host.hub.publish({ type: "queue.changed", payload: { resource: owned.id, entries: changed.entries } });
			}
		});
		// The agent coalesces telemetry_update to at most 10 Hz; the host forwards it as an invalidation for the
		// session it names and reads nothing itself (#434). A health or quota notice has no session and stays here.
		transport.onNotification(ACP_TELEMETRY_UPDATE_NOTIFICATION, (params) => {
			const update = Value.Clean(TelemetryUpdate, structuredClone(params));
			if (checkSchema(TelemetryUpdate, update) && update.sessionId === owned.id)
				host.hub.publish({ type: "telemetry.updated", payload: { resource: owned.id, update } });
		});
		// Coalesced wake notice from `_pancode/collectives/updated` (spec 8, 13 V3): invalidation only;
		// the client pulls deltas or resyncs on its own schedule.
		transport.onNotification(ACP_COLLECTIVES_UPDATE_NOTIFICATION, (params) => {
			const notice = Value.Clean(CollectivesUpdateNotification, structuredClone(params));
			if (checkSchema(CollectivesUpdateNotification, notice) && notice.sessionId === owned.id)
				host.hub.publish({
					type: "collectives.updated",
					payload: { resource: owned.id, ledger: notice.ledger, seq: notice.seq },
				});
		});
		// `_pancode/control/update` carries a starter-scoped view: treat strictly as an invalidation
		// so every viewer re-reads `_pancode/control/state` by its own bound link.
		transport.onNotification(ACP_CONTROL_UPDATE_NOTIFICATION, (params) => {
			const frame = Value.Clean(AcpControlUpdateNotificationSchema, structuredClone(params));
			if (checkSchema(AcpControlUpdateNotificationSchema, frame) && frame.sessionId === owned.id) {
				host.onControlUpdate?.(owned.id, owned.client, frame.control.holder);
				const waited = owned.unheld;
				owned.unheld = frame.control.grantState === "reserved";
				if (waited && !owned.unheld) admit(host);
			}
		});
		// Each frame replaces the session's readouts whole. It is checked as sent, not cleaned first: cleaning would
		// strip an unknown property and pass a frame this build does not understand. A bad frame is dropped and the
		// turn goes on; one older than the newest applied is dropped too.
		transport.onNotification(ACP_READOUTS_NOTIFICATION, (params) => {
			if (!owned.client.capabilities.readouts || (owned.bound && record(params).sessionId !== owned.id)) return;
			const frame = structuredClone(params);
			if (!checkSchema(AcpReadoutsNotification, frame)) return;
			if (frame.sequence <= (owned.readoutsSequence ?? -1)) return;
			owned.readoutsSequence = frame.sequence;
			// The open frame follows the session/new result, which can land before the server binds the id it names.
			if (!owned.bound) owned.readoutsEarly = frame;
			else
				host.publish({
					type: "session.telemetry",
					payload: { resource: owned.id, revision: host.revision(owned.id), telemetry: { readouts: frame.readouts } },
				});
		});
		transport.onNotification("session/update", (params) => {
			try {
				update(host, owned, params);
			} catch (error) {
				const kind = record(record(params).update).sessionUpdate;
				dropFrame(
					host,
					owned,
					error instanceof FrameFault ? error.faultClass : "unreadable frame",
					typeof kind === "string" && /^[a-z_]{1,64}$/u.test(kind) ? kind : "session/update",
				);
			}
		});
		transport.onRequest("session/request_permission", (params) => {
			try {
				return owned.permissions?.request(owned.id, owned.turn.turnId, params, host.snapshot(owned.id).timeline);
			} catch {
				// Every non-operator answer is `cancelled`; the session keeps running.
				console.error(`[pancode:gui] declined an unreadable approval request on session ${owned.id}`);
				host.notice(
					owned,
					"PanCode asked for an approval this window could not show, so it was declined. (unreadable request)",
				);
				return { outcome: { outcome: "cancelled" } };
			}
		});
		transport.onNotification(ACP_EVENT_NOTIFICATION, (params) => {
			// A resume repeats facts the kept snapshot already holds. A new session can report a fact, such
			// as a connection that is down, before its response binds the server's id; that frame names an id
			// this entry does not have yet, and failing on it used to end the child before the task opened.
			if (owned.resuming || (!owned.bound && record(params).sessionId !== owned.id)) return;
			try {
				const projected = fleetEvent(params, owned.id, owned.eventSequence);
				// The sequence advances even for a dropped kind, so a later frame
				// is still checked against the newest number this session saw
				// rather than against the last one that happened to project.
				owned.eventSequence = projected.sequence;
				if (projected.type === "context.activity") {
					if (projected.activity.operation?.cwd !== owned.cwd)
						throw new AppProblem("upstream_acp", "ACP context activity identifies another workspace.");
					host.publish({
						type: "context.activity",
						payload: { resource: owned.id, revision: host.revision(owned.id), activity: projected.activity },
					});
					return;
				}
				if (projected.type === "job.changed") {
					jobChanged(host, owned, projected.job);
					return;
				}
				if (projected.type === null) {
					console.error(`[pancode:gui] dropped an unrecognized _pancode/event kind on session ${owned.id}`);
					return;
				}
				owned.workers ??= new SessionWorkers();
				owned.workers.observe(projected.item.fact);
				// The type and the schema the item was checked against both come
				// from the same `ACP_TO_WEB_EVENT` row, so the pairing cannot
				// disagree; TypeScript just cannot see that across the call.
				host.publish({
					type: projected.type,
					payload: { resource: owned.id, revision: host.revision(owned.id), item: projected.item },
				} as SessionDelta);
			} catch (error) {
				const fault = error instanceof EventFault ? error.faultClass : "unreadable frame";
				// A sequence that went backwards is taken as the engine's new count, so later frames are read again.
				const sequence = record(params).sequence;
				if (fault === "event sequence" && Number.isSafeInteger(sequence)) owned.eventSequence = sequence as number;
				dropFrame(host, owned, fault, "_pancode/event");
			}
		});
		await entry.client.initialize();
		const boundId = await entry.client.open(workspace.path, existingId, !resume);
		delete entry.resuming;
		finishReplay(host, entry);
		if (resume) await restoreChoices(host, entry, boundId);
		if (boundId !== id) {
			if (host.entries.has(boundId))
				throw new AppProblem("upstream_acp", "ACP returned an already-bound session identity.");
			host.entries.delete(id);
			host.snapshots.delete(id);
			entry.id = boundId;
			host.entries.set(boundId, entry);
			host.snapshots.set(boundId, { ...emptySession(boundId, workspaceId), label: label || null });
		}
		await host.children.bind(row, boundId);
		entry.bound = true;
		const early = entry.readoutsEarly;
		delete entry.readoutsEarly;
		host.publish({
			type: "session.telemetry",
			payload: {
				resource: boundId,
				revision: host.revision(boundId),
				telemetry:
					early?.sessionId === boundId ? { ...entry.client.telemetry, readouts: early.readouts } : entry.client.telemetry,
			},
		});
		const config = entry.client.config ?? (resume && host.snapshot(boundId).config ? { options: [] } : undefined);
		if (config)
			host.publish({
				type: "session.configured",
				payload: { resource: boundId, revision: host.revision(boundId), config },
			});
		if (host.stopping) {
			await retire(host, entry);
			throw new AppProblem("unavailable", "Server shut down while opening the session.");
		}
		if (onReady) await onReady({ sessionId: boundId, workspaceId, client: entry.client });
		entry.activeAt = performance.now();
		host.state(boundId, "open");
		if (hasQueue(entry)) await host.queue(boundId).catch(() => {});
		else entry.queueEmpty = true;
		if (entry.client.capabilities.context?.status === ACP_CONTEXT_STATUS_METHOD) await host.contextStatus(boundId);
		await seedJobs(host, boundId);
		if (entry.client.capabilities.collectives) void host.followCollectives(boundId).catch(() => {});
		return host.get(boundId);
	} catch (error) {
		if (entry) await retire(host, entry);
		throw acpProblem(error);
	} finally {
		if (!entry) host.starting--;
		if (existingId) host.loading.delete(existingId);
	}
}

/**
 * A frame this app cannot read is skipped and the session, its turn and its child go on. The task
 * hears once per fault class; a turn that keeps sending them is failed, never the child.
 */
function dropFrame(host: OpenSessionHost, entry: Entry, faultClass: string, kind: string) {
	console.error(`[pancode:gui] dropped an unreadable ${kind} frame on session ${entry.id} (${faultClass})`);
	const faults = entry.frameFaults ?? new Set<string>();
	entry.frameFaults = faults;
	if (!faults.has(faultClass)) {
		faults.add(faultClass);
		host.notice(entry, `PanCode sent an update this window could not read; it was skipped. (${faultClass})`);
	}
	if (entry.turn.kind === "idle") return;
	entry.droppedFrames = (entry.droppedFrames ?? 0) + 1;
	// The agent goes on with a job's turn until its bracket closes, and a message sent before that is refused.
	if (entry.droppedFrames > DROPPED_FRAMES_PER_TURN && entry.turn.kind !== "scheduled")
		failTurn(host, entry, entry.turn.turnId, new AppProblem("upstream_acp", TURN_UNREADABLE));
}
