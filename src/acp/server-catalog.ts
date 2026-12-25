// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The ACP server's session catalog methods: list, label, delete, and close. */

import { isAbsolute } from "node:path";
import { realFolder } from "../core/path-canonical.js";
import { isRecord } from "../core/type-guards.js";
import { pancodeStateDir } from "../core/xdg.js";
import { recordedSessionIds, sessionRemovalRefusal } from "../domains/session/index.js";
import { SessionLiveError } from "../lib/heartbeat/live-owner.js";
import { AcpRequestError, unknownSession } from "./errors.js";
import { requireBoundedClientString, safeIso, safeStoredString } from "./server-bounds.js";
import { assertParamKeys, sessionIdOf } from "./server-guards.js";
import { ACP_MAX_SESSION_LIST_RESULT_BYTES } from "./server-models.js";
import type { PancodeAcpServerOptions } from "./server-options.js";
import type { AcpServerScope } from "./server-scope.js";
import { unreadableLoadFailure } from "./server-tool-updates.js";
import { ACP_MAX_LABEL_BYTES, sessionListFields } from "./session-list-row.js";
import type { AcpEmptyResult } from "./types.js";
import {
	ACP_SESSION_LABEL_METHOD,
	ACP_SESSION_LIST_METHOD,
	ACP_SESSION_META_KEY,
	ACP_UNREADABLE_SESSIONS_META_KEY,
} from "./types.js";
import type { AcpSessionList, AcpSessionListRow, AcpUnreadableSession } from "./types-session.js";
import { utf8Bytes } from "./wire-text.js";

/** How long teardown waits for accepted work to finish after cancellation. */
const ACP_PROMPT_SETTLE_BOUND_MS = 5000;

export async function settleAcpWork(pending: readonly Promise<unknown>[]): Promise<void> {
	if (pending.length === 0) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			Promise.allSettled(pending),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, ACP_PROMPT_SETTLE_BOUND_MS);
				timer.unref?.();
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * A path that stops hosting a live, loaded session checkpoints it first, so meta.json records why its ledger
 * closed, as shutdown records its own. A failed checkpoint is reported and the close goes on.
 */
export async function checkpointBeforeClose(
	options: PancodeAcpServerOptions,
	sessionId: string,
	reason: "close" | "fork" | "handoff",
): Promise<void> {
	const durable = options.session;
	if (durable?.current()?.id !== sessionId) return;
	await durable.checkpoint(reason).catch((err: unknown) => {
		process.stderr.write(
			`[pancode:acp] ${reason} checkpoint failed: ${err instanceof Error ? err.message : String(err)}\n`,
		);
	});
}

/** Clear per-session server state when a hosted session closes or is replaced by a fork or handoff. */
export function resetBoundSessionState(scope: AcpServerScope): void {
	scope.pendingHandoff = null;
	scope.contextActivity = null;
	scope.startupHintsSessionId = null;
	scope.events.resetForSession();
	scope.telemetry.reset();
	scope.readoutFeed.readouts.reset();
}

export function registerAcpServerCatalog(scope: AcpServerScope): void {
	const { options } = scope;
	const requireSession = () => {
		if (options.session === undefined)
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		return options.session;
	};
	options.transport.onRequest(ACP_SESSION_LIST_METHOD, (params): AcpSessionList => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["cwd", "cursor"]));
		requireSession();
		if (request.cwd !== undefined && request.cwd !== null) {
			if (typeof request.cwd !== "string" || !isAbsolute(request.cwd))
				throw new AcpRequestError(-32602, "cwd must be an absolute path", { code: "invalid_params" });
			let filterCwd: string;
			try {
				filterCwd = realFolder(request.cwd);
			} catch {
				return { sessions: [] };
			}
			if (filterCwd !== scope.canonicalCwd) return { sessions: [] };
		}
		let start = 0;
		if (request.cursor !== undefined && request.cursor !== null) {
			if (typeof request.cursor !== "string" || request.cursor.length > 512)
				throw new AcpRequestError(-32602, "invalid session cursor", { code: "invalid_params" });
			let decoded: unknown;
			try {
				decoded = JSON.parse(Buffer.from(request.cursor, "base64url").toString("utf8"));
			} catch {
				throw new AcpRequestError(-32602, "invalid session cursor", { code: "invalid_params" });
			}
			if (
				!isRecord(decoded) ||
				decoded.workspace !== scope.workspaceInstanceId ||
				!Number.isSafeInteger(decoded.start) ||
				(decoded.start as number) < 0 ||
				Buffer.from(JSON.stringify(decoded)).toString("base64url") !== request.cursor
			) {
				throw new AcpRequestError(-32602, "invalid session cursor", { code: "invalid_params" });
			}
			start = decoded.start as number;
		}
		const listing = scope.guards.workspaceListing();
		const history = listing.sessions.filter((meta) => meta.hasModelTurn !== false);
		const projected: AcpSessionListRow[] = [];
		let budgetBytes = utf8Bytes(JSON.stringify({ sessions: [] }));
		for (const meta of history.slice(start, start + 50)) {
			const row = sessionListFields(meta);
			const item = {
				sessionId: meta.id,
				cwd: scope.canonicalCwd,
				...(row.name !== undefined ? { title: row.name } : {}),
				updatedAt: row.updatedAt,
				_meta: {
					[ACP_SESSION_META_KEY]: {
						createdAt: row.createdAt,
						endedAt: row.endedAt,
						connection: row.connection,
						model: row.model,
						...(row.firstMessagePreview !== undefined ? { firstMessagePreview: row.firstMessagePreview } : {}),
						...(row.messageCount !== undefined ? { messageCount: row.messageCount } : {}),
						...(meta.hasModelTurn !== undefined ? { hasModelTurn: meta.hasModelTurn } : {}),
						...(meta.lastActivityAt !== undefined ? { lastActivityAt: safeIso(meta.lastActivityAt) } : {}),
					},
				},
			};
			const itemBytes = utf8Bytes(JSON.stringify(item));
			const separatorBytes = projected.length > 0 ? 1 : 0;
			if (budgetBytes + separatorBytes + itemBytes > ACP_MAX_SESSION_LIST_RESULT_BYTES) {
				break;
			}
			projected.push(item);
			budgetBytes += separatorBytes + itemBytes;
		}
		const unreadable: AcpUnreadableSession[] = [];
		if (start === 0) {
			const overhead = utf8Bytes(JSON.stringify({ _meta: { [ACP_UNREADABLE_SESSIONS_META_KEY]: [] } }));
			let used = budgetBytes + overhead;
			for (const entry of listing.unreadable.slice(0, 50)) {
				const item: AcpUnreadableSession = {
					sessionId: entry.id,
					path: safeStoredString(entry.path, 4096),
					reason: safeStoredString(entry.reason, 512),
					updatedAt: safeIso(entry.lastActivityAt),
				};
				const itemBytes = utf8Bytes(JSON.stringify(item)) + (unreadable.length > 0 ? 1 : 0);
				if (used + itemBytes > ACP_MAX_SESSION_LIST_RESULT_BYTES) break;
				unreadable.push(item);
				used += itemBytes;
			}
		}
		return {
			sessions: projected,
			...(start + projected.length < history.length
				? {
						nextCursor: Buffer.from(
							JSON.stringify({ workspace: scope.workspaceInstanceId, start: start + projected.length }),
						).toString("base64url"),
					}
				: {}),
			...(unreadable.length > 0 ? { _meta: { [ACP_UNREADABLE_SESSIONS_META_KEY]: unreadable } } : {}),
		};
	});

	options.transport.onRequest(ACP_SESSION_LABEL_METHOD, (params): AcpEmptyResult => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "label"]));
		const id = sessionIdOf(request);
		const entry = scope.guards.workspaceSession(id);
		if (entry === null) throw unknownSession(id);
		if (entry.kind === "unreadable") throw unreadableLoadFailure(entry.session);
		const label = requireBoundedClientString(request.label, "label", ACP_MAX_LABEL_BYTES, { allowEmpty: true });
		const session = requireSession();
		try {
			session.setName(label, id);
		} catch (error) {
			if (error instanceof SessionLiveError) {
				throw new AcpRequestError(-32602, "session is still open; close it first or rename it there", {
					code: "session_open",
				});
			}
			throw new AcpRequestError(-32603, "session label could not be saved", { code: "internal_error" });
		}
		options.bus?.emit("session.renamed", { sessionId: id, name: label });
		if (scope.sessions.has(id)) {
			options.transport.notify("session/update", {
				sessionId: id,
				update: { sessionUpdate: "session_info_update", title: label.length > 0 ? label : null },
			});
		}
		return {};
	});

	options.transport.onRequest("session/delete", (params): AcpEmptyResult => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId"]));
		const id = sessionIdOf(request);
		// Delete never closes a session for the client: the refusal names the step that comes first (bt-12).
		const stillOpen =
			"session is still open; close it first (session/close, or the close action in the client that has it open), then delete it";
		const entry = scope.guards.workspaceSession(id);
		if (entry === null) {
			// ACP: deleting a session that does not exist succeeds. One open here, saved by another folder or kept where
			// nothing can be read may exist, so it is refused.
			if (scope.sessions.has(id) || recordedSessionIds(pancodeStateDir())?.has(id) !== false) throw unknownSession(id);
			return {};
		}
		const readable = entry.kind === "session" ? entry.meta : null;
		const unreadable = entry.kind === "unreadable" ? entry.session : null;
		if (scope.sessions.has(id) || (readable && readable.endedAt === null)) {
			throw new AcpRequestError(-32602, stillOpen, { code: "session_open" });
		}
		if (unreadable) {
			let refusal: ReturnType<typeof sessionRemovalRefusal> = null;
			try {
				refusal = sessionRemovalRefusal(id);
			} catch (error) {
				// Pure in-memory fixtures have no on-disk directory; real directories still enforce refusal checks.
				if (!(error instanceof Error && error.message.startsWith("session not found:"))) throw error;
			}
			if (refusal?.kind === "live" || refusal?.kind === "unended") {
				throw new AcpRequestError(-32602, stillOpen, { code: "session_open" });
			}
			if (refusal?.kind === "children") {
				throw new AcpRequestError(-32602, `session has forks (${refusal.children.join(", ")}); delete them first`, {
					code: "session_has_children",
				});
			}
		}
		const session = requireSession();
		try {
			session.deleteSession(id);
		} catch (error) {
			// The delete re-checks under the claim lock; a resume that won the race reopened it.
			if (error instanceof Error && error.message.includes("may still be open")) {
				throw new AcpRequestError(-32602, stillOpen, { code: "session_open" });
			}
			// Another client deleted it since the list was read.
			if (error instanceof Error && error.message.startsWith("session not found:")) return {};
			throw new AcpRequestError(-32603, "session could not be deleted", { code: "internal_error" });
		}
		return {};
	});

	options.transport.onRequest("session/close", (params) => {
		scope.guards.requireInitialized();
		const id = sessionIdOf(params);
		// Idempotent: a client tearing down cannot always know whether the server
		// already dropped the session, and a second close is not an error.
		if (!scope.sessions.has(id) && scope.closedSessionIds.has(id)) return {};
		const inFlightClose = scope.closingSessions.get(id);
		if (inFlightClose) return inFlightClose;
		const session = scope.guards.getSession(params);
		let finishClose!: (result: Record<string, never>) => void;
		let failClose!: (error: unknown) => void;
		const close = new Promise<Record<string, never>>((resolve, reject) => {
			finishClose = resolve;
			failClose = reject;
		});
		// Mark the session closing before cancelling queued notices or running synchronous
		// cancellation hooks so no hook can admit a fresh notice while close is in progress.
		scope.closingSessions.set(id, close);
		void (async (): Promise<Record<string, never>> => {
			if (scope.openingSession !== null && session.id === scope.boundSessionId) {
				await scope.openingSession.catch(() => undefined);
			}
			if (session.id === scope.boundSessionId) {
				await options.chat.attach?.admit(null);
				options.chat.attach?.closeSession?.("session closed");
			}
			if (session.id === scope.boundSessionId || session.id === scope.activeSessionId)
				scope.events.cancelQueuedJobNotices();
			const aside = scope.asideRound?.sessionId === session.id ? scope.asideRound : null;
			aside?.abort.abort();
			// The prompt writer must settle before the durable session is closed.
			scope.control.cancelSession(session, "session closed");
			if (session.activePrompt && scope.promptSettled) await scope.promptSettled;
			if (scope.contextCommandInFlight !== null && session.id === scope.boundSessionId)
				await scope.contextCommandInFlight.catch(() => undefined);
			// The aborted line still appends its entry; the ledger must outlive that write.
			if (scope.activeShell?.sessionId === session.id) await scope.activeShell.settled;
			if (aside !== null) await settleAcpWork([aside.settled]);
			if (options.session?.current()?.id === session.id) {
				await checkpointBeforeClose(options, session.id, "close");
				await options.session.close();
			}
			await options.mcpCapabilities?.detachClientServers();
			scope.sessions.delete(session.id);
			if (scope.boundSessionId === session.id) scope.boundSessionId = null;
			scope.sessionCreated = false;
			scope.closedSessionIds.add(session.id);
			// A reopened fork parent closes as itself, so a later request is no longer told a fork replaced it.
			scope.replacedSessions.delete(session.id);
			resetBoundSessionState(scope);
			return {};
		})().then(
			(value) => {
				scope.closingSessions.delete(id);
				finishClose(value);
			},
			(error) => {
				scope.closingSessions.delete(id);
				failClose(error);
			},
		);
		return close;
	});
}
