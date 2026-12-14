// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The ACP server's session opening: new sessions, and restoring stored ones through load and resume. */

import { randomUUID } from "node:crypto";
import type { TurnConstraints } from "../core/turn-constraints.js";
import { isRecord } from "../core/type-guards.js";
import type { SessionMeta } from "../domains/session/contract.js";
import type { SessionEntry } from "../domains/session/entries.js";
import { resumedSessionRoute } from "../domains/session/resumed-route.js";
import type { AgentMessage } from "../engine/types.js";
import { DEFAULT_AUTONOMY_LEVEL } from "../lib/autonomy/autonomy.js";
import { SessionLiveError, sessionLiveOwner } from "../lib/heartbeat/live-owner.js";
import { restoreSession as restoreControlledSession } from "../session-control/index.js";
import type { McpClientServerSpec } from "../tools/gateway/mcp-capability-types.js";
import { assertNoAdditionalDirectories, parseClientMcpServers } from "./client-mcp-servers.js";
import { AcpRequestError, acpErrorMessage } from "./errors.js";
import { safeConfiguredIdentifier, safeStoredIdentifier } from "./server-bounds.js";
import { replayDispatchTerminals } from "./server-event-frames.js";
import { ACP_MAX_SESSION_ID_BYTES, assertCeilingEnforceable, assertParamKeys, sessionIdOf } from "./server-guards.js";
import { modelsResultMeta, sessionConfig } from "./server-models.js";
import type { AcpRoutingSnapshot, PancodeAcpServerOptions } from "./server-options.js";
import { requestCeiling } from "./server-prompt-input.js";
import type { PreparedAcpReplay } from "./server-replay.js";
import { prepareAcpReplay, sessionResultMeta, withReplayUsage } from "./server-replay.js";
import type { AcpServerScope } from "./server-scope.js";
import type { AcpServerSession } from "./server-tool-updates.js";
import { loadFailure, resolveDynamicToolActionClass, unreadableLoadFailure } from "./server-tool-updates.js";
import { trustResultMeta } from "./trust-notice.js";
import { ACP_MAX_CONNECTION_ID_BYTES, ACP_MAX_MODEL_ID_BYTES, ACP_SESSION_META_KEY } from "./types.js";

export async function attachClientMcpServers(
	options: PancodeAcpServerOptions,
	servers: ReadonlyArray<McpClientServerSpec>,
	ceiling: TurnConstraints | undefined,
): Promise<void> {
	if (servers.length === 0) return;
	if (!options.mcpCapabilities) {
		throw new AcpRequestError(-32602, "client MCP servers are unavailable in this host", { code: "invalid_params" });
	}
	try {
		// A read-only or no-tools session starts no client server: what one does is unknown until it runs.
		const operator = options.operatorToolLimits;
		const start = !(
			operator?.readOnly === true ||
			ceiling?.readOnly === true ||
			operator?.allowedTools?.length === 0 ||
			ceiling?.allowedTools?.length === 0
		);
		await options.mcpCapabilities.attachClientServers(servers, { start });
	} catch (error) {
		await options.mcpCapabilities.detachClientServers();
		options.diagnostics?.(`client MCP launch failed: ${acpErrorMessage(error)}`);
		throw new AcpRequestError(-32603, "client MCP servers could not start", { code: "internal_error" });
	}
}

export function routingSnapshot(options: PancodeAcpServerOptions): AcpRoutingSnapshot {
	const route = options.routing?.() ?? { connection: null, model: null };
	return {
		connection: safeConfiguredIdentifier(route.connection, ACP_MAX_CONNECTION_ID_BYTES),
		model: safeConfiguredIdentifier(route.model, ACP_MAX_MODEL_ID_BYTES),
	};
}

export interface PreparedRestore {
	leafTurnId: string | null;
	replayMessages: ReadonlyArray<AgentMessage>;
	replay: PreparedAcpReplay | undefined;
}

export function createAcpServerOpen(scope: AcpServerScope) {
	const { options } = scope;
	const admitAttach = async (): Promise<void> => {
		if (!options.startupAttach || options.transport.closed) return;
		const result = await options.chat.attach?.admit(options.startupAttach);
		if (options.transport.closed) {
			await options.chat.attach?.admit(null);
			return;
		}
		options.diagnostics?.(result?.text ?? "attach is unavailable on this host");
	};
	const rollbackOpen = async (id: string): Promise<void> => {
		scope.sessions.delete(id);
		if (scope.boundSessionId === id) scope.boundSessionId = null;
		scope.sessionCreated = false;
		await options.chat.attach?.admit(null);
		options.chat.attach?.closeSession?.("open aborted");
		await options.mcpCapabilities?.detachClientServers();
		if (options.session?.current()?.id === id) {
			try {
				await options.session.close();
			} catch {
				// Best effort: nothing was appended so there is no boundary to checkpoint.
			}
		}
	};
	const assertSessionStillOpen = (id: string): void => {
		if (options.transport.closed) {
			throw new AcpRequestError(-32000, "ACP transport closed", { code: "transport_closed" });
		}
		if (scope.closingSessions.has(id) || !scope.sessions.has(id)) {
			throw new AcpRequestError(-32002, "session is closing", { code: "session_not_bound" });
		}
	};
	options.transport.onRequest("session/new", async (params) => {
		scope.guards.requireInitialized();
		return scope.guards.withSessionSlot(async () => {
			const request = assertParamKeys(params, new Set(["cwd", "mcpServers", "additionalDirectories"]));
			const ceiling = requestCeiling(request);
			assertCeilingEnforceable(options, ceiling);
			assertNoAdditionalDirectories(request.additionalDirectories);
			const sessionCwd = scope.guards.canonicalSessionCwd(request.cwd);
			const clientMcpServers = parseClientMcpServers(request.mcpServers, true);
			const route = routingSnapshot(options);
			const createInput: { cwd: string; connection?: string; model?: string } = { cwd: sessionCwd };
			if (route.connection !== null) createInput.connection = route.connection;
			if (route.model !== null) createInput.model = route.model;
			await attachClientMcpServers(options, clientMcpServers, ceiling);
			if (options.transport.closed) {
				await options.mcpCapabilities?.detachClientServers();
				throw new AcpRequestError(-32000, "ACP transport closed", { code: "transport_closed" });
			}
			let meta: SessionMeta | undefined;
			try {
				meta = options.session?.create(createInput);
			} catch (error) {
				await options.mcpCapabilities?.detachClientServers();
				throw error;
			}
			const id = meta?.id ?? randomUUID();
			if (safeStoredIdentifier(id, ACP_MAX_SESSION_ID_BYTES) === null) {
				await rollbackOpen(id);
				throw new AcpRequestError(-32603, "session creation failed", { code: "internal_error" });
			}
			options.chat.resetForSession?.(null);
			const autonomy = options.autonomy?.() ?? DEFAULT_AUTONOMY_LEVEL;
			const boundConnection = safeConfiguredIdentifier(meta?.connection ?? route.connection, ACP_MAX_CONNECTION_ID_BYTES);
			const boundModel = safeConfiguredIdentifier(meta?.model ?? route.model, ACP_MAX_MODEL_ID_BYTES);
			const session: AcpServerSession = {
				id,
				cwd: sessionCwd,
				autonomy,
				autonomySource: "settings",
				connection: boundConnection,
				model: boundModel,
				thinkingLevel: options.settings?.read().thinkingLevel ?? "off",
				createdAt: meta?.createdAt ?? new Date().toISOString(),
				activePrompt: null,
				...(ceiling !== undefined ? { ceiling } : {}),
			};
			try {
				scope.sessionCreated = true;
				scope.sessions.set(id, session);
				scope.boundSessionId = id;
				options.bindTelemetrySession?.(id);
				const ceilingEcho = scope.guards.applySessionCeiling(session);
				await admitAttach();
				assertSessionStillOpen(id);
				scope.commands.announceCommands(id);
				scope.telemetry.bind(false);
				const listed = await scope.config.listConnectionModels(session.connection);
				assertSessionStillOpen(id);
				scope.config.refreshThinkingOption(session, listed);
				const prefix = sessionOpenPrefix(session, ceilingEcho, false);
				const workspaceMeta = await scope.guards.workspaceResultMeta();
				assertSessionStillOpen(id);
				return finishSessionOpen(session, prefix, workspaceMeta, { sessionId: id });
			} catch (error) {
				if (!scope.closingSessions.has(id) && !scope.closedSessionIds.has(id)) await rollbackOpen(id);
				throw error;
			}
		});
	});

	/**
	 * Everything a restore reads, gathered before anything changes, so a read
	 * failure leaves the bound session exactly as it was. `session/load`, a
	 * fork, a /tree switch and a handoff all restore through here: one replay
	 * projection, one provider context builder.
	 */
	const prepareRestore = (
		id: string,
		leafTurnId: string | null,
		replayScope: "leaf" | "upto",
		replayToClient: boolean,
	): PreparedRestore => {
		if (options.readSessionEntries === undefined || options.buildReplayMessages === undefined) {
			throw new Error("session replay is not wired");
		}
		const entries = options.readSessionEntries(id);
		return {
			leafTurnId,
			replayMessages: options.buildReplayMessages(entries, leafTurnId, replayScope),
			replay: replayToClient
				? prepareAcpReplay(
						entries,
						leafTurnId,
						id,
						scope.canonicalCwd,
						options.session?.history().find((meta) => meta.id === id)?.connection ?? null,
						(name) => resolveDynamicToolActionClass(options.toolRegistry, name),
					)
				: undefined,
		};
	};
	/** A reopened session's replay with each turn's usage; a telemetry read that fails leaves the replay as it was. */
	const replayWithUsage = async (
		replay: PreparedAcpReplay | undefined,
		sessionId: string,
	): Promise<PreparedAcpReplay | undefined> => {
		if (replay === undefined || replay.turns === 0 || options.telemetryReadModel === undefined) return replay;
		try {
			return withReplayUsage(replay, await options.telemetryReadModel.open(sessionId), scope.handshake.fullUsageEnabled);
		} catch (error) {
			options.diagnostics?.(`replay usage read failed: ${acpErrorMessage(error)}`);
			return replay;
		}
	};
	const announceAndReplay = async (sessionId: string, replay: PreparedAcpReplay | undefined): Promise<void> => {
		scope.commands.announceCommands(sessionId);
		if (replay === undefined) return;
		const send = options.transport.sendNotification;
		for (const replayParams of replay.params) {
			if (options.transport.closed || scope.boundSessionId !== sessionId || scope.closingSessions.has(sessionId)) return;
			if (typeof send === "function") {
				const handoff = await send.call(options.transport, "session/update", replayParams);
				if (!handoff.handedOff) return;
			} else {
				options.transport.notify("session/update", replayParams);
			}
		}
		if (options.transport.closed || scope.boundSessionId !== sessionId || scope.closingSessions.has(sessionId)) return;
		replayDispatchTerminals(scope.events.forwardEvent, replay.runs);
	};
	/** Bind `session` as the one this process hosts, then replay its branch to the client. */
	const bindRestored = async (session: AcpServerSession, replay: PreparedAcpReplay | undefined): Promise<void> => {
		const opening = scope.boundSessionId === null;
		scope.sessions.set(session.id, session);
		scope.boundSessionId = session.id;
		options.bindTelemetrySession?.(session.id);
		if (opening) await admitAttach();
		await announceAndReplay(session.id, replay);
		if (options.transport.closed || scope.boundSessionId !== session.id) return;
		// A restored session's meter goes out even when no history replays (session/resume), as session/load sends it.
		scope.telemetry.bind(replay !== undefined, true);
	};

	const isHeldElsewhere = (meta: SessionMeta): boolean => sessionLiveOwner(meta) !== null;

	/** Whether a live process other than this one holds the session's ledger now, read from its record. */
	const sessionOpenPrefix = (
		session: AcpServerSession,
		ceilingEcho: ReturnType<typeof scope.guards.applySessionCeiling>,
		resumed: boolean,
		replay?: PreparedAcpReplay,
	) => ({
		...sessionConfig(options, scope.listingFallbacks, session),
		_meta: {
			...ceilingEcho,
			...modelsResultMeta(options, session),
			[ACP_SESSION_META_KEY]: sessionResultMeta(
				session,
				resumed,
				replay !== undefined ? { turns: replay.turns, truncated: replay.truncated } : undefined,
			),
		},
	});

	const finishSessionOpen = <T extends Record<string, unknown>>(
		session: AcpServerSession,
		prefix: ReturnType<typeof sessionOpenPrefix>,
		workspaceMeta: Awaited<ReturnType<typeof scope.guards.workspaceResultMeta>>,
		extra: T,
	) => {
		const result = {
			...extra,
			...prefix,
			_meta: { ...prefix._meta, ...workspaceMeta, ...trustResultMeta(session.cwd) },
		};
		// After the result is written, so the client has bound the session id the frame names.
		setImmediate(() => scope.readoutFeed.publishReadouts(session.id));
		return result;
	};

	const heldElsewhere = (id: string): boolean => {
		try {
			return isHeldElsewhere(scope.guards.workspaceMeta(id));
		} catch {
			return false;
		}
	};
	/**
	 * A reopen of the session this process already hosts serves that session instead of refusing it as a second one:
	 * resume answers its current state, and load replays its branch first. The hosted session keeps the client MCP
	 * servers and ceiling it opened with, and nothing reopens under an active prompt.
	 */
	const reopenHosted = async (params: unknown, session: AcpServerSession, replayToClient: boolean) => {
		const request = assertParamKeys(params, new Set(["sessionId", "cwd", "mcpServers", "additionalDirectories"]));
		assertNoAdditionalDirectories(request.additionalDirectories);
		scope.guards.canonicalSessionCwd(request.cwd);
		if (requestCeiling(request) !== undefined) {
			throw new AcpRequestError(-32602, "an open session keeps the ceiling it was opened with", {
				code: "invalid_params",
			});
		}
		if (parseClientMcpServers(request.mcpServers, replayToClient).length > 0) {
			throw new AcpRequestError(-32602, "an open session keeps the client MCP servers it was opened with", {
				code: "invalid_params",
			});
		}
		if (
			options.session === undefined ||
			options.readSessionEntries === undefined ||
			options.buildReplayMessages === undefined ||
			options.chat.resetForSession === undefined
		) {
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		}
		const durable = options.session;
		const readEntries = options.readSessionEntries;
		if (scope.openingSession !== null) {
			throw new AcpRequestError(-32602, "a session open or replay is already in progress", { code: "session_open" });
		}
		if (session.activePrompt !== null || options.chat.isStreaming() || scope.contextCommandInFlight !== null) {
			throw new AcpRequestError(-32602, "this session already has an active prompt", { code: "prompt_active" });
		}
		if (scope.activeShell !== null) {
			throw new AcpRequestError(-32602, "a shell line is running; wait for it or cancel it first", {
				code: "shell_active",
			});
		}
		const running = (async () => {
			let replay: PreparedAcpReplay | undefined;
			if (replayToClient) {
				try {
					replay = prepareAcpReplay(
						readEntries(session.id),
						durable.leafId(session.id),
						session.id,
						scope.canonicalCwd,
						scope.guards.workspaceMeta(session.id).connection,
					);
				} catch (error) {
					throw loadFailure(error);
				}
			}
			// The hosted session's live view, read in the same tick as the prompt check above.
			if (replay !== undefined)
				replay = withReplayUsage(replay, scope.guards.liveSessionView(), scope.handshake.fullUsageEnabled);
			const ceilingEcho = scope.guards.applySessionCeiling(session);
			await announceAndReplay(session.id, replay);
			assertSessionStillOpen(session.id);
			const prefix = sessionOpenPrefix(session, ceilingEcho, true, replay);
			const workspaceMeta = await scope.guards.workspaceResultMeta();
			assertSessionStillOpen(session.id);
			return finishSessionOpen(session, prefix, workspaceMeta, {});
		})();
		scope.openingSession = running;
		try {
			return await running;
		} finally {
			if (scope.openingSession === running) scope.openingSession = null;
		}
	};
	const restoreSession = async (params: unknown, replayToClient: boolean) => {
		scope.guards.requireInitialized();
		const hosted =
			isRecord(params) && scope.boundSessionId !== null && params.sessionId === scope.boundSessionId
				? scope.sessions.get(scope.boundSessionId)
				: undefined;
		if (hosted !== undefined && !scope.closingSessions.has(hosted.id))
			return reopenHosted(params, hosted, replayToClient);
		return scope.guards.withSessionSlot(async () => {
			const request = assertParamKeys(params, new Set(["sessionId", "cwd", "mcpServers", "additionalDirectories"]));
			// Composed exactly like session/new; without one the operator's limits apply.
			const ceiling = requestCeiling(request);
			assertCeilingEnforceable(options, ceiling);
			assertNoAdditionalDirectories(request.additionalDirectories);
			const id = sessionIdOf(request);
			scope.guards.canonicalSessionCwd(request.cwd);
			const clientMcpServers = parseClientMcpServers(request.mcpServers, replayToClient);
			const entry = scope.guards.workspaceSession(id);
			if (entry === null) throw new AcpRequestError(-32002, "unknown ACP session", { code: "session_unknown" });
			if (entry.kind === "unreadable") throw unreadableLoadFailure(entry.session);
			const stored = entry.meta;
			// A record whose owner is gone crashed, and resuming claims it atomically, as the terminal's /resume does.
			if (isHeldElsewhere(stored)) {
				throw new AcpRequestError(-32602, "session may already be open", { code: "session_open" });
			}
			if (
				options.session === undefined ||
				options.readSessionEntries === undefined ||
				options.buildReplayMessages === undefined ||
				options.chat.resetForSession === undefined
			) {
				throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
			}

			// Read and validate the client replay before MCP or session ownership changes.
			let entries: ReadonlyArray<SessionEntry>;
			let preLeaf: string | null;
			let replay: PreparedAcpReplay | undefined;
			try {
				entries = options.readSessionEntries(id);
				preLeaf = options.session.leafId(id);
				replay = replayToClient ? prepareAcpReplay(entries, preLeaf, id, scope.canonicalCwd, stored.connection) : undefined;
			} catch (error) {
				throw loadFailure(error);
			}
			const recordedRoute = resumedSessionRoute(stored, entries);
			await attachClientMcpServers(options, clientMcpServers, ceiling);
			if (options.transport.closed) {
				await options.mcpCapabilities?.detachClientServers();
				throw new AcpRequestError(-32000, "ACP transport closed", { code: "transport_closed" });
			}
			try {
				const restored = restoreControlledSession(
					{
						session: options.session,
						chat: { resetForSession: options.chat.resetForSession },
						readEntries: options.readSessionEntries,
						buildMessages: options.buildReplayMessages,
					},
					id,
				);
				const sameEntries =
					restored.leafTurnId === preLeaf &&
					restored.entries.length === entries.length &&
					restored.entries.every(
						(item, idx) =>
							item === entries[idx] ||
							(item.kind === entries[idx]?.kind &&
								item.turnId === entries[idx]?.turnId &&
								item.timestamp === entries[idx]?.timestamp),
					);
				if (replayToClient && !sameEntries) {
					replay = prepareAcpReplay(restored.entries, restored.leafTurnId, id, scope.canonicalCwd, stored.connection);
				}
			} catch (error) {
				await rollbackOpen(id);
				// Another process claimed the session between the check above and the
				// resume's locked claim, which refused it. The client gets the same
				// code as the early check rather than a generic load failure.
				if (error instanceof SessionLiveError || heldElsewhere(id)) {
					throw new AcpRequestError(-32602, "session may already be open", { code: "session_open" });
				}
				throw loadFailure(error);
			}

			const autonomy = options.autonomy?.() ?? DEFAULT_AUTONOMY_LEVEL;
			const session: AcpServerSession = {
				id,
				cwd: scope.canonicalCwd,
				autonomy,
				autonomySource: "settings",
				connection: safeConfiguredIdentifier(recordedRoute.connection, ACP_MAX_CONNECTION_ID_BYTES),
				model: safeConfiguredIdentifier(recordedRoute.model, ACP_MAX_MODEL_ID_BYTES),
				thinkingLevel: options.settings?.read().thinkingLevel ?? "off",
				createdAt: stored.createdAt,
				activePrompt: null,
				...(ceiling !== undefined ? { ceiling } : {}),
			};
			try {
				// Its first prompt, in whichever process took it, carried the startup notices; a reload does not repeat them.
				if (entries.some((entry) => entry.kind === "message" && entry.role === "user")) scope.startupHintsSessionId = id;
				const ceilingEcho = scope.guards.applySessionCeiling(session);
				replay = await replayWithUsage(replay, id);
				// The first usage frame and the ledger read the view the next request would publish, not the saved snapshot.
				await options.chat.nextRequestReady?.();
				if (options.transport.closed) {
					throw new AcpRequestError(-32000, "ACP transport closed", { code: "transport_closed" });
				}
				scope.sessionCreated = true;
				await bindRestored(session, replay);
				assertSessionStillOpen(id);
				const prefix = sessionOpenPrefix(session, ceilingEcho, true, replay);
				const workspaceMeta = await scope.guards.workspaceResultMeta();
				assertSessionStillOpen(id);
				return finishSessionOpen(session, prefix, workspaceMeta, {});
			} catch (error) {
				if (!scope.closingSessions.has(id) && !scope.closedSessionIds.has(id)) await rollbackOpen(id);
				throw error;
			}
		});
	};
	options.transport.onRequest("session/load", (params) => restoreSession(params, true));
	options.transport.onRequest("session/resume", (params) => restoreSession(params, false));
	return { bindRestored, prepareRestore };
}

export type AcpServerOpen = ReturnType<typeof createAcpServerOpen>;
