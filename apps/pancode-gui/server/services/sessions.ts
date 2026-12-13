// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { Value } from "typebox/value";
import { CollectivesDeltas, type CollectivesDeltasRequest, CollectivesSnapshot } from "../../contracts/collectives.js";
import type { WatchedSessionActionBody, WatchedSessionActionResult } from "../../contracts/control.js";
import { HostStartedSession, type LiveElsewhere, SessionSummary, StoredTranscript } from "../../contracts/sessions.js";
import {
	ACP_ATTACH_ACTION_METHOD,
	ACP_ATTACH_JOIN_METHOD,
	ACP_ATTACH_LEAVE_METHOD,
	ACP_ATTACH_UPDATE_NOTIFICATION,
	ACP_CONTROL_ELIGIBILITY_METHOD,
	ACP_CONTROL_HANDOVER_METHOD,
	ACP_CONTROL_RECLAIM_METHOD,
	ACP_CONTROL_RESCUE_METHOD,
	ACP_CONTROL_STOP_METHOD,
	ACP_SESSION_LIST_METHOD,
	ACP_SESSION_META_KEY,
	ACP_UNREADABLE_SESSIONS_META_KEY,
	AcpAttachActionResultSchema,
	type AcpAttachJoinResult,
	AcpAttachJoinResultSchema,
	type AcpAttachOwner,
	AcpAttachUpdateNotificationSchema,
	AcpControlActionResultSchema,
	type AcpSessionControlView,
	AcpSessionList,
} from "../../contracts/wire.js";
import type { AcpClient } from "../acp/client.js";
import type { Supervisor } from "../acp/supervisor.js";
import type { WorkerHost } from "../worker/host.js";
import { BoardViewService } from "./board-views.js";
import type { CliRunner } from "./cli-runner.js";
import { AppProblem, projected } from "./problem.js";
import type { WorkspaceService } from "./workspaces.js";

const unreadable = () => new AppProblem("unavailable", "The saved session list could not be read.");
const notFound = () => new AppProblem("not_found", "Session was not found in this workspace's ledger.");
const SURFACE_WORDS: Readonly<Record<LiveElsewhere["surface"], string>> = {
	terminal: "It is live in the terminal",
	headless: "It is running headless",
	app: "It is open in another app",
	process: "It is open in another process",
};
const holderText = (live: LiveElsewhere) => `${SURFACE_WORDS[live.surface]} (pid ${live.pid} on ${live.host})`;
const liveConflict = (live: LiveElsewhere) =>
	new AppProblem("conflict", `${holderText(live)}. Close it where it runs before resuming it here.`);

/** One active authenticated viewer's live attach subscription, scoped to its workspace, session and ACP child. */
export interface ObserveSubscription {
	readonly subscriptionId: string;
	readonly clientId: string;
	readonly workspaceId: string;
	readonly sessionId: string;
	readonly watchId: string;
	readonly linkId: string | null;
	readonly role: AcpAttachJoinResult["role"];
	readonly owner: AcpAttachOwner;
	control: AcpSessionControlView | null;
	readonly acpClient: AcpClient;
	disposed: boolean;
}

export type { HostStartedSession };

export interface HostListedSession {
	readonly id: string;
	readonly cwd: string;
	readonly host: string | null;
	readonly pid: number | null;
	readonly surface: string | null;
	readonly state: string;
	readonly live: boolean;
	readonly saved: boolean;
	readonly attachAvailable: boolean;
	readonly lastActivityAt: string;
	readonly name?: string;
}

function parseHostStartedSession(raw: unknown, workspaceId: string): HostStartedSession {
	if (typeof raw !== "object" || raw === null)
		throw new AppProblem("operation_failed", "Host session start returned an invalid response.");
	const doc = raw as { ok?: unknown; deduplicated?: unknown; session?: unknown };
	if (doc.ok !== true || typeof doc.session !== "object" || doc.session === null)
		throw new AppProblem("operation_failed", "Host session start did not return a live session.");
	return projected(
		HostStartedSession,
		{ ...(doc.session as Record<string, unknown>), workspaceId, deduplicated: doc.deduplicated === true },
		"operation_failed",
		"Host session start returned incomplete session identity.",
	);
}

function parseHostListedSessions(raw: unknown): HostListedSession[] {
	if (typeof raw !== "object" || raw === null)
		throw new AppProblem("operation_failed", "Host session list returned an invalid response.");
	const sessions = (raw as { sessions?: unknown }).sessions;
	if (!Array.isArray(sessions))
		throw new AppProblem("operation_failed", "Host session list returned an invalid sessions array.");
	const rows: HostListedSession[] = [];
	for (const entry of sessions) {
		if (typeof entry !== "object" || entry === null) continue;
		const item = entry as Record<string, unknown>;
		if (typeof item.id !== "string" || typeof item.cwd !== "string" || typeof item.state !== "string") continue;
		rows.push({
			id: item.id,
			cwd: item.cwd,
			host: typeof item.host === "string" ? item.host : null,
			pid: typeof item.pid === "number" && Number.isSafeInteger(item.pid) ? item.pid : null,
			surface: typeof item.surface === "string" ? item.surface : null,
			state: item.state,
			live: item.live === true,
			saved: item.saved === true,
			attachAvailable: item.attachAvailable === true,
			lastActivityAt: typeof item.lastActivityAt === "string" ? item.lastActivityAt : "",
			...(typeof item.name === "string" ? { name: item.name } : {}),
		});
	}
	return rows;
}
export class SessionService {
	/** Each held session's board: its views, pictures and dataset previews. */
	readonly board: BoardViewService;
	private readonly historyReads = new Map<
		string,
		{ controller: AbortController; readers: Set<symbol>; result: Promise<SessionSummary[]> }
	>();
	/** Active viewer-scoped live attach subscriptions keyed by unique server subscriptionId (never ACP-local watchId). */
	private readonly observeSubscriptions = new Map<string, ObserveSubscription>();
	constructor(
		readonly supervisor: Supervisor,
		readonly workspaces: WorkspaceService,
		private readonly reads: WorkerHost,
		/** Runs fixed host session CLI commands (`session start` and `session list`). */
		private readonly cli?: CliRunner,
	) {
		this.board = new BoardViewService(supervisor, workspaces, reads, supervisor.hub);
	}
	async history(workspaceId: string, signal?: AbortSignal): Promise<SessionSummary[]> {
		signal?.throwIfAborted();
		let read = this.historyReads.get(workspaceId);
		if (!read || read.controller.signal.aborted) {
			const controller = new AbortController();
			read = { controller, readers: new Set(), result: this.readHistory(workspaceId, controller.signal) };
			this.historyReads.set(workspaceId, read);
			const current = read;
			const settled = () => {
				if (this.historyReads.get(workspaceId) === current) this.historyReads.delete(workspaceId);
			};
			void read.result.then(settled, settled);
		}
		const shared = read;
		const reader = Symbol();
		shared.readers.add(reader);
		return new Promise((resolve, reject) => {
			const release = () => {
				signal?.removeEventListener("abort", aborted);
				shared.readers.delete(reader);
				if (shared.readers.size === 0) shared.controller.abort();
			};
			const aborted = () => {
				release();
				reject(signal?.reason);
			};
			signal?.addEventListener("abort", aborted, { once: true });
			void shared.result.then(
				(rows) => {
					release();
					if (signal?.aborted) reject(signal.reason);
					else resolve(structuredClone(rows));
				},
				(error: unknown) => {
					release();
					reject(error);
				},
			);
		});
	}
	/** The workspace's saved sessions, read from the ledger on the reads worker; no engine starts. */
	private async readHistory(workspaceId: string, signal: AbortSignal): Promise<SessionSummary[]> {
		const { path } = await this.workspaces.get(workspaceId);
		signal.throwIfAborted();
		const raw = await this.reads.call("sessions.list", { cwd: path });
		signal.throwIfAborted();
		if (!Array.isArray(raw)) throw unreadable();
		// This app's own engine children hold the sessions it has open; those are not open elsewhere.
		const own = new Set((await this.supervisor.children.rows()).map((row) => row.pid));
		const local = hostname();
		return raw.map((row: unknown) => {
			const projected = Value.Clean(SessionSummary, {
				...(typeof row === "object" && row !== null ? row : {}),
				workspaceId,
			});
			if (!Value.Check(SessionSummary, projected)) throw unreadable();
			const live = projected.liveElsewhere;
			if (live && live.host === local && own.has(live.pid)) delete projected.liveElsewhere;
			return projected;
		});
	}
	/**
	 * The engine's own `session/list`, for a session the ledger read did not find: a runtime may keep its ledger
	 * somewhere this server does not read. It boots a control child, so it is never the list's source. A runtime
	 * without `session/list` has nothing more to offer.
	 */
	private async readHistoryOverAcp(workspaceId: string): Promise<SessionSummary[]> {
		return this.supervisor.workspaceControl(workspaceId, async (client, cwd) => {
			if (!client.capabilities.session?.list) return [];
			const history: SessionSummary[] = [];
			const cursors = new Set<string>();
			let cursor: string | undefined;
			do {
				const raw = await client.request<unknown>(ACP_SESSION_LIST_METHOD, { cwd, ...(cursor ? { cursor } : {}) });
				const page = Value.Clean(AcpSessionList, raw);
				if (!Value.Check(AcpSessionList, page))
					throw new AppProblem("upstream_acp", "PanCode returned invalid session history.");
				for (const row of page.sessions) {
					const meta = row._meta?.[ACP_SESSION_META_KEY];
					if (!meta || row.cwd !== cwd) throw new AppProblem("upstream_acp", "PanCode omitted workspace session metadata.");
					const projected = Value.Clean(SessionSummary, {
						...meta,
						connection: meta.connection,
						id: row.sessionId,
						workspaceId,
						...(row.title !== undefined ? { name: row.title } : {}),
						lastActivityAt: meta.lastActivityAt ?? row.updatedAt,
					});
					if (!Value.Check(SessionSummary, projected))
						throw new AppProblem("upstream_acp", "PanCode returned invalid session metadata.");
					history.push(projected);
				}
				for (const bad of page._meta?.[ACP_UNREADABLE_SESSIONS_META_KEY] ?? []) {
					const projected = Value.Clean(SessionSummary, {
						id: bad.sessionId,
						workspaceId,
						createdAt: bad.updatedAt,
						endedAt: null,
						model: null,
						connection: null,
						lastActivityAt: bad.updatedAt,
						unreadable: { path: bad.path, reason: bad.reason },
					});
					if (!Value.Check(SessionSummary, projected))
						throw new AppProblem("upstream_acp", "PanCode returned invalid session metadata.");
					history.push(projected);
				}
				cursor = page.nextCursor;
				if (cursor) {
					if (cursors.has(cursor) || page.sessions.length === 0)
						throw new AppProblem("upstream_acp", "PanCode returned an invalid history cursor.");
					cursors.add(cursor);
				}
			} while (cursor);
			return history;
		});
	}
	private async find(workspaceId: string, id: string): Promise<SessionSummary> {
		const row =
			(await this.history(workspaceId)).find((row) => row.id === id) ??
			(await this.readHistoryOverAcp(workspaceId)).find((row) => row.id === id);
		if (!row) throw notFound();
		return row;
	}
	/** Start a supervised ACP chat session for the GUI; keeps current desktop chat usable. */
	create(
		workspaceId: string,
		onCreated?: (child: {
			readonly sessionId: string;
			readonly workspaceId: string;
			readonly client: AcpClient;
		}) => Promise<void>,
	) {
		return this.supervisor.open(workspaceId, undefined, undefined, onCreated);
	}
	/**
	 * Start a host-owned PanCode session through the one fixed CLI host contract (`pancode session start`),
	 * sharing owner lifetime with remote-tab and PanVoice without launching a second owner over a live member.
	 */
	async startHost(
		workspaceId: string,
		options: { resume?: string; requestId?: string; signal?: AbortSignal } = {},
	): Promise<HostStartedSession> {
		if (!this.cli) throw new AppProblem("unsupported", "This server cannot start a host-owned session.");
		const { path } = await this.workspaces.get(workspaceId);
		if (options.resume !== undefined) {
			if (this.supervisor.knows(options.resume))
				throw new AppProblem("conflict", "Session is already open in this server.");
			// Without a requestId, reject a live member up front; with one, let the host check the receipt first so retries deduplicate.
			if (options.requestId === undefined) {
				const existing = (await this.history(workspaceId, options.signal)).find((row) => row.id === options.resume);
				if (existing?.liveElsewhere) throw liveConflict(existing.liveElsewhere);
			}
		}
		const raw = await this.cli.run(
			{
				kind: "session.start",
				...(options.resume !== undefined ? { resume: options.resume } : {}),
				...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
			},
			path,
			options.signal,
		);
		return parseHostStartedSession(raw, workspaceId);
	}
	/** List deduplicated live and saved workspace sessions through the same fixed CLI host contract. */
	async listHost(workspaceId: string, signal?: AbortSignal): Promise<HostListedSession[]> {
		if (!this.cli) throw new AppProblem("unsupported", "This server cannot query the host session list.");
		const { path } = await this.workspaces.get(workspaceId);
		const raw = await this.cli.run({ kind: "session.list", includeSaved: true }, path, signal);
		return parseHostListedSessions(raw);
	}
	async load(
		workspaceId: string,
		id: string,
		onCreated?: (child: {
			readonly sessionId: string;
			readonly workspaceId: string;
			readonly client: AcpClient;
		}) => Promise<void>,
	) {
		const saved = await this.find(workspaceId, id);
		if (saved.unreadable) {
			const newer = /newer PanCode/u.test(saved.unreadable.reason);
			throw new AppProblem(
				"conflict",
				newer
					? `This session cannot be opened: ${saved.unreadable.reason} (${saved.unreadable.path}). Upgrade PanCode to resume it.`
					: `This session cannot be opened: ${saved.unreadable.reason} (${saved.unreadable.path}). Delete it here or run \`pancode session remove ${saved.id}\`.`,
			);
		}
		if (saved.liveElsewhere) throw liveConflict(saved.liveElsewhere);
		return this.supervisor.open(workspaceId, id, saved.name, onCreated);
	}
	/** Looks up an active live observer subscription only when all bindings (client, workspace, session, link, live child) match. */
	getObserveSubscription(
		subscriptionId: string,
		clientId: string,
		workspaceId: string,
		sessionId: string,
		expectedLinkId?: string | null,
	): ObserveSubscription | null {
		const sub = this.observeSubscriptions.get(subscriptionId);
		if (
			!sub ||
			sub.disposed ||
			sub.clientId !== clientId ||
			sub.workspaceId !== workspaceId ||
			sub.sessionId !== sessionId ||
			sub.acpClient.transport.closed ||
			(expectedLinkId !== undefined && sub.linkId !== expectedLinkId)
		) {
			return null;
		}
		return sub;
	}
	/**
	 * Monotonically folds a host-scoped control view onto an active watch subscription.
	 * Rejects foreign sessions, mismatched links, ended-to-live regressions, and stale/equal seq (`<=`).
	 */
	private foldObservedControl(sub: ObserveSubscription, incoming: AcpSessionControlView | undefined): boolean {
		if (!incoming || sub.disposed) return false;
		if (incoming.sessionId !== sub.sessionId) return false;
		if (sub.linkId !== null && incoming.you !== null && incoming.you.linkId !== sub.linkId) return false;
		if (sub.control !== null) {
			if (sub.control.mode === "ended" && incoming.mode !== "ended") return false;
			if (incoming.seq <= sub.control.seq) return false;
		}
		sub.control = incoming;
		return true;
	}
	/**
	 * Validates that the caller owns an active, non-disposed observe subscription with a real bound host link
	 * on the live child. Called BEFORE command-ledger lookup so retries never replay across viewers or disposed links.
	 */
	requireObserveSubscription(
		workspaceId: string,
		sessionId: string,
		clientId: string,
		subscriptionId: string,
		linkId: string,
	): ObserveSubscription & { readonly linkId: string } {
		if (this.supervisor.knows(sessionId)) {
			throw new AppProblem("conflict", "Session is already open in this server.");
		}
		const sub = this.getObserveSubscription(subscriptionId, clientId, workspaceId, sessionId, linkId);
		if (!sub || sub.linkId === null) {
			throw new AppProblem(
				"conflict",
				"This live observer subscription is no longer active or has no bound host control link. Refresh before acting.",
				undefined,
				undefined,
				{ controlRefusal: true },
			);
		}
		return sub as ObserveSubscription & { readonly linkId: string };
	}
	/**
	 * Forwards one host-adjudicated control or input action over the caller's existing live observe subscription
	 * and ACP child without spawning a new host or reopening the session. Requires a real bound watch link and the
	 * holder's exact original `grantId` (`control.yourGrantId`) for watched handover and `_pancode/attach/action`.
	 */
	async watchedAction(
		workspaceId: string,
		sessionId: string,
		clientId: string,
		body: WatchedSessionActionBody,
	): Promise<WatchedSessionActionResult> {
		await this.workspaces.get(workspaceId);
		const sub = this.requireObserveSubscription(workspaceId, sessionId, clientId, body.subscriptionId, body.linkId);
		const { acpClient, watchId, subscriptionId, linkId } = sub;
		if (body.action === "handover") {
			const raw = await acpClient.request<unknown>(ACP_CONTROL_HANDOVER_METHOD, {
				sessionId,
				watchId,
				grantId: body.grantId,
				targetLinkId: body.targetLinkId,
			});
			const res = projected(
				AcpControlActionResultSchema,
				raw,
				"upstream_acp",
				"PanCode returned an invalid watched control action result.",
			);
			const accepted = this.foldObservedControl(sub, res.control);
			if (!res.ok) throw new AppProblem("conflict", res.reason);
			return {
				ok: true,
				subscriptionId,
				linkId,
				...(accepted && res.control ? { control: res.control } : {}),
			};
		}
		if (body.action === "reclaim" || body.action === "rescue") {
			if (body.action === "rescue" && sub.control?.permitted.rescueHeadless !== true) {
				throw new AppProblem("conflict", "The host does not permit rescuing this session from this observer link.");
			}
			const method = body.action === "reclaim" ? ACP_CONTROL_RECLAIM_METHOD : ACP_CONTROL_RESCUE_METHOD;
			const raw = await acpClient.request<unknown>(method, { sessionId, watchId });
			const res = projected(
				AcpControlActionResultSchema,
				raw,
				"upstream_acp",
				"PanCode returned an invalid watched control action result.",
			);
			const accepted = this.foldObservedControl(sub, res.control);
			if (!res.ok) throw new AppProblem("conflict", res.reason);
			return {
				ok: true,
				subscriptionId,
				linkId,
				...(accepted && res.control ? { control: res.control } : {}),
			};
		}
		if (body.action === "eligibility") {
			const raw = await acpClient.request<unknown>(ACP_CONTROL_ELIGIBILITY_METHOD, {
				sessionId,
				watchId,
				targetLinkId: body.targetLinkId,
				inputEligible: body.inputEligible,
				grantId: body.grantId,
			});
			const res = projected(
				AcpControlActionResultSchema,
				raw,
				"upstream_acp",
				"PanCode returned an invalid watched eligibility result.",
			);
			const accepted = this.foldObservedControl(sub, res.control);
			if (!res.ok) throw new AppProblem("conflict", res.reason, undefined, undefined, { controlRefusal: true });
			return {
				ok: true,
				subscriptionId,
				linkId,
				...(accepted && res.control ? { control: res.control } : {}),
			};
		}
		if (body.action === "stop") {
			if (sub.control?.permitted.stop !== true) {
				throw new AppProblem(
					"conflict",
					"The host does not permit stopping this session from this link.",
					undefined,
					undefined,
					{ controlRefusal: true },
				);
			}
			const raw = await acpClient.request<unknown>(ACP_CONTROL_STOP_METHOD, {
				sessionId,
				watchId,
				grantId: body.grantId,
				...(body.reason !== undefined ? { reason: body.reason } : {}),
			});
			const res = projected(
				AcpControlActionResultSchema,
				raw,
				"upstream_acp",
				"PanCode returned an invalid watched stop result.",
			);
			const accepted = this.foldObservedControl(sub, res.control);
			if (!res.ok) throw new AppProblem("conflict", res.reason, undefined, undefined, { controlRefusal: true });
			return {
				ok: true,
				subscriptionId,
				linkId,
				...(accepted && res.control ? { control: res.control } : {}),
			};
		}
		const action =
			body.action === "say"
				? { type: "say" as const, text: body.text }
				: body.action === "interrupt"
					? { type: "interrupt" as const }
					: body.action === "reply"
						? { type: "reply" as const, requestId: body.requestId, answers: body.answers }
						: { type: body.action, requestId: body.requestId };
		const raw = await acpClient.request<unknown>(ACP_ATTACH_ACTION_METHOD, {
			sessionId,
			watchId,
			grantId: body.grantId,
			action,
		});
		const res = projected(
			AcpAttachActionResultSchema,
			raw,
			"upstream_acp",
			"PanCode returned an invalid watched session action result.",
		);
		const accepted = this.foldObservedControl(sub, res.control);
		if (!res.ok) throw new AppProblem("conflict", res.reason);
		return {
			ok: true,
			subscriptionId,
			linkId,
			detail: res.detail,
			...(res.requestId !== undefined ? { requestId: res.requestId } : {}),
			...(accepted && res.control ? { control: res.control } : {}),
		};
	}
	/**
	 * Read-only live attach observer over an admitted local session via an unbound ACP control child.
	 * The child and registered subscription live strictly inside this callback; aborting `signal` tears down both.
	 */
	async observe(
		workspaceId: string,
		sessionId: string,
		clientId: string,
		onFrame: (event: "attach.snapshot" | "attach.update", data: unknown) => void,
		signal: AbortSignal,
		options: { readonly role?: AcpAttachJoinResult["role"]; readonly label?: string } = {},
	): Promise<void> {
		if (this.supervisor.knows(sessionId)) {
			throw new AppProblem("conflict", "Session is already open in this server.");
		}
		await this.supervisor.workspaceControl(
			workspaceId,
			async (client, cwd) => {
				const subscriptionId = randomUUID();
				let watchId: string | null = null;
				let subscription: ObserveSubscription | null = null;
				const early: Array<unknown> = [];
				let ended = false;
				let finish: () => void = () => {};
				const disposeSubscription = () => {
					if (!subscription || subscription.disposed) return;
					subscription.disposed = true;
					this.observeSubscriptions.delete(subscriptionId);
				};
				const done = new Promise<void>((resolve) => {
					finish = () => {
						if (ended) return;
						ended = true;
						disposeSubscription();
						resolve();
					};
				});
				signal.addEventListener("abort", finish, { once: true });
				const deliver = (params: unknown): void => {
					if (signal.aborted || ended) return;
					const update = Value.Clean(AcpAttachUpdateNotificationSchema, structuredClone(params));
					if (!Value.Check(AcpAttachUpdateNotificationSchema, update)) return;
					if (watchId === null || update.watchId !== watchId || update.sessionId !== sessionId) return;
					if (update.event.type === "control" && subscription !== null) {
						if (!this.foldObservedControl(subscription, update.event.control)) return;
					}
					onFrame("attach.update", update);
					if (update.event.type === "detached") finish();
				};
				const offNotification = client.transport.onNotification(ACP_ATTACH_UPDATE_NOTIFICATION, (params) => {
					if (signal.aborted || ended) return;
					if (watchId === null) {
						if (early.length < 64) early.push(params);
						return;
					}
					deliver(params);
				});
				let closedCheck: ReturnType<typeof setInterval> | null = null;
				try {
					const requestedRole = options.role ?? "observer";
					const label = options.label?.trim().slice(0, 64);
					const raw = await client.request<unknown>(ACP_ATTACH_JOIN_METHOD, {
						sessionId,
						cwd,
						...(requestedRole !== "observer" ? { role: requestedRole } : {}),
						...(label ? { label } : {}),
					});
					const joined = Value.Clean(AcpAttachJoinResultSchema, structuredClone(raw));
					if (!Value.Check(AcpAttachJoinResultSchema, joined)) {
						throw new AppProblem("upstream_acp", "PanCode returned an invalid attach snapshot.");
					}
					watchId = joined.watchId;
					if (signal.aborted) return;
					subscription = {
						subscriptionId,
						clientId,
						workspaceId,
						sessionId,
						watchId,
						linkId: joined.linkId ?? null,
						role: joined.role,
						owner: joined.owner,
						control: joined.snapshot.control ?? null,
						acpClient: client,
						disposed: false,
					};
					this.observeSubscriptions.set(subscriptionId, subscription);
					onFrame("attach.snapshot", { ...joined, subscriptionId });
					for (const queued of early.splice(0)) deliver(queued);
					if (!ended && !signal.aborted && !client.transport.closed) {
						closedCheck = setInterval(() => {
							if (client.transport.closed) finish();
						}, 200);
						closedCheck.unref?.();
						await done;
					}
				} finally {
					if (closedCheck !== null) clearInterval(closedCheck);
					ended = true;
					disposeSubscription();
					signal.removeEventListener("abort", finish);
					offNotification();
					if (watchId !== null && !client.transport.closed) {
						await client.request(ACP_ATTACH_LEAVE_METHOD, { watchId, sessionId }, 1_000).catch(() => undefined);
					}
				}
			},
			signal,
		);
	}
	/** The saved history, readable while another process holds the session. */
	async transcript(workspaceId: string, id: string): Promise<StoredTranscript> {
		const { path } = await this.workspaces.get(workspaceId);
		const value = Value.Clean(StoredTranscript, await this.reads.call("sessions.transcript", { cwd: path, id }));
		if (!Value.Check(StoredTranscript, value))
			throw new AppProblem("unavailable", "The saved transcript returned an invalid projection.");
		return value;
	}
	async ledgerCommand(id: string, action: "label" | "delete", workspaceId?: string, label?: string) {
		const workspace = workspaceId ?? this.supervisor.get(id).workspaceId;
		const row = await this.find(workspace, id);
		if (action === "label" && row.unreadable)
			throw new AppProblem("conflict", "An unreadable session cannot be renamed.");
		if (action === "delete" && !row.unreadable && row.endedAt === null)
			throw new AppProblem("conflict", "Close the session before deleting it.");
		return this.supervisor.ledgerCommand(workspace, id, action, label);
	}
	async collectivesSnapshot(id: string) {
		if (this.supervisor.hasActiveCollectives(id)) return this.supervisor.collectivesSnapshot(id);
		const raw = await this.reads.call("collectives.read", { kind: "session", sessionId: id });
		return projected(CollectivesSnapshot, raw, "unavailable", "Collectives view returned an invalid projection.");
	}
	async collectivesDeltas(id: string, body: CollectivesDeltasRequest) {
		if (this.supervisor.hasActiveCollectives(id)) return this.supervisor.collectivesDeltas(id, body);
		const raw = await this.reads.call("collectives.read", {
			kind: "deltas",
			sessionId: id,
			cursor: body.cursor,
			...(body.maxBytes !== undefined ? { maxBytes: body.maxBytes } : {}),
		});
		return projected(CollectivesDeltas, raw, "unavailable", "Collectives deltas returned an invalid projection.");
	}
}
