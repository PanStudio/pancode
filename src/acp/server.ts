// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { realFolder } from "../core/path-canonical.js";
import { DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS } from "../core/settings-schema.js";
import { MAX_TIMER_DELAY_MS } from "../core/timers.js";
import type { AcpLiveTelemetry } from "./live-telemetry.js";
import { createAcpLiveTelemetry } from "./live-telemetry.js";
import { registerAcpServerAttach } from "./server-attach.js";
import { registerAcpServerBoard } from "./server-board.js";
import { registerAcpServerBranches } from "./server-branches.js";
import { registerAcpServerCatalog, settleAcpWork } from "./server-catalog.js";
import { registerAcpServerCollectives } from "./server-collectives.js";
import { createAcpServerCommands } from "./server-commands.js";
import { createAcpServerConfig } from "./server-config.js";
import { registerAcpServerContext } from "./server-context.js";
import { createAcpServerControl } from "./server-control.js";
import { createAcpServerEvents } from "./server-events.js";
import { createAcpServerGuards, extractControlMeta } from "./server-guards.js";
import { registerAcpServerHandoff } from "./server-handoff.js";
import { createAcpHandshake } from "./server-handshake.js";
import { createAcpServerMachine } from "./server-machine.js";
import { createAcpServerOpen } from "./server-open.js";
import type { AcpHandshake, PancodeAcpServerOptions } from "./server-options.js";
import { branchesWired, handoffWired, queueEditWired, shellWired } from "./server-options.js";
import { installPermissionBridge } from "./server-permissions.js";
import { registerAcpServerPrompt, showUnaskedTurn } from "./server-prompt.js";
import { createAcpServerReadouts } from "./server-readouts.js";
import type { AcpServerScope } from "./server-scope.js";
import { registerAcpServerShell } from "./server-shell.js";
import type { AcpServerSession } from "./server-tool-updates.js";
import {
	newestOpenToolCallId,
	ORCHESTRATOR_UPDATE_META,
	openWireIdFor,
	sendUpdate,
	textContent,
} from "./server-tool-updates.js";
import { createAcpServerWake } from "./server-wake.js";
import { ACP_TELEMETRY_UPDATE_NOTIFICATION, subscribeTelemetryUpdates } from "./telemetry-methods.js";
import {
	ACP_COMMANDS_INVOKE_METHOD,
	ACP_COMMANDS_LIST_METHOD,
	ACP_NOTICE_META_KEY,
	ACP_PERMISSION_WITHDRAW_METHOD,
} from "./types.js";

function acpHandshakeFor(options: PancodeAcpServerOptions): AcpHandshake {
	return (
		options.handshake ??
		createAcpHandshake({
			...(options.version === undefined ? {} : { version: options.version }),
			session: options.session !== undefined,
			loadSession:
				options.session !== undefined &&
				options.readSessionEntries !== undefined &&
				options.buildReplayMessages !== undefined &&
				options.chat.resetForSession !== undefined,
			settings: options.settings !== undefined,
			routes: options.routes !== undefined,
			providers: options.providers !== undefined,
			...(options.commands === undefined
				? {}
				: {
						commandsCapability: {
							version: 1,
							list: ACP_COMMANDS_LIST_METHOD,
							invoke: ACP_COMMANDS_INVOKE_METHOD,
							...(options.chat.whenSettled ? { promptTurns: true } : {}),
						},
					}),
			ceiling: options.chat.setToolCeiling !== undefined,
			steer: options.chat.steer !== undefined,
			dispatch: options.dispatch !== undefined,
			toolRegistry: options.toolRegistry !== undefined,
			bus: options.bus !== undefined,
			board: options.board !== undefined,
			boardActions: options.board !== undefined && options.boardActions !== undefined,
			branches: branchesWired(options),
			handoff: handoffWired(options),
			fleet: options.fleet !== undefined,
			collectives: options.collectives !== undefined,
			contextLedger: options.contextLedger !== undefined,
			artifacts: options.artifacts !== undefined,
			jobs: options.commands?.jobs !== undefined,
			extensions: options.extensions !== undefined,
			hubReload: options.hubReload !== undefined,
			aside: options.aside !== undefined,
			telemetry: options.telemetryReadModel !== undefined,
			workspace: options.workspace !== undefined,
			images: options.expandPrompt !== undefined,
			interviews: options.interviews !== undefined,
			elicitation: options.elicitation !== undefined,
			workerPermissions: options.workerPermissions !== undefined,
			shell: shellWired(options),
			queueEdit: queueEditWired(options),
			control: options.chat.attach !== undefined,
		})
	);
}

export async function servePancodeAcpAgent(options: PancodeAcpServerOptions): Promise<number> {
	const handshake = acpHandshakeFor(options);
	const workspaceInstanceId = handshake.workspaceInstanceId;
	const now = options.now ?? Date.now;
	// The launch cwd is the process's one workspace identity: settings, project
	// context, and the session ledger were all resolved against it during boot.
	// It is canonicalized once here so a client that passes a symlinked path, a
	// trailing slash, or a `/.` suffix is recognised rather than refused.
	const canonicalCwd = realFolder(options.cwd ?? process.cwd());
	const permissionTimeoutMs = options.permissionTimeoutMs ?? DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS;
	const scope: AcpServerScope = {
		options,
		handshake,
		canonicalCwd,
		workspaceInstanceId,
		now,
		get telemetry() {
			return telemetry;
		},
		get permission() {
			return permission;
		},
		sessions: new Map<string, AcpServerSession>(),
		closedSessionIds: new Set<string>(),
		replacedSessions: new Map<string, string>(),
		closingSessions: new Map<string, Promise<Record<string, never>>>(),
		listingFallbacks: new Map<string, string>(),
		activeSessionId: null,
		boundSessionId: null,
		activePromptState: null,
		machineLease: null,
		sessionCreated: false,
		pendingHandoff: null,
		handoffPreparing: false,
		promptSerial: 0,
		startupHintsSessionId: null,
		promptSettled: null,
		openingSession: null,
		activeShell: null,
		contextActivity: null,
		contextCommandInFlight: null,
		standingLimits: undefined,
		asideRound: null,
		get guards() {
			return guards;
		},
		get commands() {
			return commands;
		},
		get control() {
			return control;
		},
		get events() {
			return events;
		},
		get readoutFeed() {
			return readoutFeed;
		},
		get config() {
			return config;
		},
		get open() {
			return open;
		},
		get machine() {
			return machine;
		},
	};
	const guards = createAcpServerGuards(scope);
	const telemetry: AcpLiveTelemetry = createAcpLiveTelemetry({
		notify: (sessionId, update) => options.transport.notify("session/update", { sessionId, update }),
		sessionId: () => scope.boundSessionId,
		cwd: scope.canonicalCwd,
		...(options.contextLedger !== undefined ? { contextLedger: options.contextLedger } : {}),
		...(options.telemetryReadModel
			? {
					sessionTelemetry: () => guards.liveSessionView(),
					subscribeUsage: (listener: () => void) => options.telemetryReadModel?.subscribe("session", listener) ?? (() => {}),
				}
			: {}),
		...(options.plan !== undefined ? { plan: options.plan } : {}),
		...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
		...(options.diagnostics !== undefined ? { diagnostics: options.diagnostics } : {}),
		fullUsage: () => scope.handshake.fullUsageEnabled,
	});
	if (
		!Number.isSafeInteger(permissionTimeoutMs) ||
		permissionTimeoutMs < 1 ||
		permissionTimeoutMs > MAX_TIMER_DELAY_MS
	) {
		throw new Error(`ACP permission timeout must be between 1 and ${MAX_TIMER_DELAY_MS} milliseconds`);
	}
	// A client's negotiated window replaces the configured default. The handshake
	// already answers the operator's explicit --permission-timeout for one, so
	// the flag still wins.
	const permissionWindowMs = (): number => scope.handshake.permissionRequestTimeoutMs ?? permissionTimeoutMs;
	const interviewWindowMs = (): number => scope.handshake.interviewTimeoutMs ?? permissionTimeoutMs;
	const permission = installPermissionBridge({
		...(options.chat.attach ? { attach: options.chat.attach } : {}),
		transport: options.transport,
		toolRegistry: options.toolRegistry,
		...(options.bus ? { bus: options.bus } : {}),
		activeSessionId: () => scope.activeSessionId,
		resolveToolCallId: (engineToolCallId) =>
			scope.activePromptState === null ? null : openWireIdFor(scope.activePromptState, engineToolCallId),
		soleOpenToolCallId: () => {
			if (scope.activePromptState === null || scope.activePromptState.openToolCalls.size !== 1) return null;
			const [only] = scope.activePromptState.openToolCalls;
			return only ?? null;
		},
		toolCallSnapshot: (wireId) =>
			scope.activePromptState === null ? null : (scope.activePromptState.toolCallSnapshots.get(wireId) ?? null),
		permissionTimeoutMs: permissionWindowMs,
		clientSurface: () => scope.handshake.clientSurface,
		...(options.diagnostics !== undefined ? { diagnostics: options.diagnostics } : {}),
		...(options.session !== undefined ? { session: options.session } : {}),
		workerAskNotice: (sessionId, text) => {
			const active = scope.activePromptState;
			// Outside a turn there is no message to attach it to; the run's own outcome still says it.
			if (active === null || scope.activeSessionId !== sessionId) {
				options.diagnostics?.(text.trim());
				return;
			}
			sendUpdate(
				options.transport,
				sessionId,
				active,
				{ sessionUpdate: "agent_message_chunk", content: textContent(text) },
				{ ...ORCHESTRATOR_UPDATE_META, [ACP_NOTICE_META_KEY]: { level: "warning" } },
			);
		},
		...(options.workerPermissions !== undefined
			? {
					workerAsks: {
						enabled: () => scope.handshake.initialized && scope.handshake.workerPermissionsEnabled,
						resolve: options.workerPermissions.resolve,
						bindToolCall: (runId: string) => {
							const active = scope.activePromptState;
							if (active === null) return null;
							let attributed: string | null = null;
							for (const wireId of active.openToolCalls) {
								if (active.toolCallSnapshots.get(wireId)?.agents?.some((agent) => agent.runId === runId)) {
									attributed = wireId;
								}
							}
							return attributed ?? newestOpenToolCallId(active);
						},
						withdraw: (sessionId: string, requestId: string, meta) =>
							options.transport.notify(ACP_PERMISSION_WITHDRAW_METHOD, { sessionId, requestId, ...meta }),
					},
				}
			: {}),
		...(options.chat.attach !== undefined ? { onPendingChanged: () => options.chat.attach?.bumpControlView() } : {}),
		expireActivePrompt: () => {
			if (scope.activePromptState === null) return;
			scope.activePromptState.permissionExpired = true;
			options.chat.cancel();
		},
		cancelActivePrompt: (reason) => {
			const session = scope.activeSessionId === null ? undefined : scope.sessions.get(scope.activeSessionId);
			if (session) control.cancelSession(session, reason);
		},
	});
	const events = createAcpServerEvents(scope);
	const readoutFeed = createAcpServerReadouts(scope);
	const config = createAcpServerConfig(scope);
	const commands = createAcpServerCommands(scope);

	options.transport.onRequest("initialize", (params) => scope.handshake.initialize(params));
	options.transport.onRequest("authenticate", (params) => scope.handshake.authenticate(params));
	const open = createAcpServerOpen(scope);
	registerAcpServerCatalog(scope);
	const attachObserver = registerAcpServerAttach(scope);
	registerAcpServerBoard(scope);
	const collectives = registerAcpServerCollectives(scope);
	registerAcpServerBranches(scope);
	registerAcpServerHandoff(scope);
	registerAcpServerContext(scope);
	const control = createAcpServerControl(scope, attachObserver);
	registerAcpServerShell(scope);
	const machine = createAcpServerMachine(scope);
	const wake = createAcpServerWake(scope);
	const runPairTurn = registerAcpServerPrompt(scope);
	const questions = options.interviews?.questions;
	const unbindScreen = options.chat.bindAttachScreen?.({
		runPairTurn,
		showTurn: (text, origin) => showUnaskedTurn(scope, text, origin),
		cancelTurn: (reason) => {
			const id = scope.activeSessionId ?? scope.boundSessionId;
			const session = id === null ? undefined : scope.sessions.get(id);
			if (session !== undefined) control.cancelSession(session, reason);
			else options.chat.cancel();
		},
		cards: () => permission.cards,
		...(questions ? { questions: () => questions } : {}),
	});

	// Pushed only after initialize, and only for sessions this server holds; the model coalesces to 10 Hz (#434).
	const unsubscribeTelemetryUpdates = options.telemetryReadModel
		? subscribeTelemetryUpdates(
				options.telemetryReadModel,
				(sessionId) => scope.handshake.initialized && scope.sessions.has(sessionId),
				(update) => options.transport.notify(ACP_TELEMETRY_UPDATE_NOTIFICATION, update),
			)
		: undefined;
	const captureControl = (): { readonly linkId: string; readonly grantId: string } | null => {
		const attach = options.chat.attach;
		if (attach === undefined) return null;
		const grantId = attach.localGrantId();
		return grantId !== null ? { linkId: attach.localLinkId(), grantId } : null;
	};
	const authorizeDirectReply = (
		value: unknown,
		captured: { readonly linkId: string; readonly grantId: string } | null,
		replyOptions?: { readonly operatorOnly?: boolean; readonly requireHuman?: boolean },
	): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly reason: string } => {
		const attach = options.chat.attach;
		if (attach === undefined) return { ok: true };
		let creds: { readonly linkId: string; readonly grantId: string } | null = null;
		try {
			const meta = extractControlMeta(value);
			if (meta !== null) creds = meta;
		} catch {
			return { ok: false, code: "invalid-input", reason: "malformed control metadata on reply" };
		}
		if (creds === null) {
			const liveGrant = attach.localGrantId();
			creds = liveGrant !== null ? { linkId: attach.localLinkId(), grantId: liveGrant } : captured;
		}
		if (creds === null) {
			return { ok: false, code: "not-holder", reason: "no host control grant captured for direct reply" };
		}
		const auth = attach.authorizeQuestionAnswer({
			linkId: creds.linkId,
			grantId: creds.grantId,
			...(replyOptions?.operatorOnly === true ? { operatorOnly: true } : {}),
		});
		if (!auth.ok) return { ok: false, code: auth.code, reason: auth.reason };
		if (replyOptions?.requireHuman === true && attach.controlView(creds.linkId).you?.principalKind !== "human") {
			return { ok: false, code: "not-authorized", reason: "only a human holder may answer MCP elicitations" };
		}
		return { ok: true };
	};
	const detachInterviews = options.interviews?.attach({
		transport: options.transport,
		sessionId: () => scope.activeSessionId ?? scope.boundSessionId,
		enabled: () => scope.handshake.initialized && scope.handshake.interviewsEnabled,
		timeoutMs: interviewWindowMs,
		...(options.diagnostics !== undefined ? { diagnostics: options.diagnostics } : {}),
		...(options.chat.attach !== undefined
			? {
					captureControl,
					authorizeReply: authorizeDirectReply,
					onPendingChanged: () => options.chat.attach?.bumpControlView(),
				}
			: {}),
	});
	const detachElicitation = options.elicitation?.attach({
		transport: options.transport,
		sessionId: () => scope.activeSessionId ?? scope.boundSessionId,
		enabled: () => scope.handshake.initialized && scope.handshake.elicitationEnabled,
		timeoutMs: () => scope.handshake.elicitationTimeoutMs ?? permissionTimeoutMs,
		...(options.diagnostics !== undefined ? { diagnostics: options.diagnostics } : {}),
		...(options.chat.attach !== undefined
			? {
					captureControl,
					authorizeReply: authorizeDirectReply,
					onPendingChanged: () => options.chat.attach?.bumpControlView(),
				}
			: {}),
	});
	options.onReady?.();
	return await new Promise<number>((resolve) => {
		options.transport.onClose(() => {
			void options.chat.attach?.admit(null);
			scope.telemetry.dispose();
			attachObserver.dispose();
			collectives.dispose();
			unsubscribeTelemetryUpdates?.();
			detachInterviews?.();
			detachElicitation?.();
			wake?.dispose();
			// Unbound first: a scheduled turn or job notice must be refused, never delivered where no client can see it.
			machine.unbindMachineTurns?.();
			events.unbindJobNotices();
			scope.permission.unregister();
			events.unsubscribeEventStream();
			scope.permission.cancelPending("ACP transport closed");
			readoutFeed.unsubscribeQueueEvents();
			readoutFeed.unsubscribeReadouts();
			readoutFeed.unsubscribeAdmission();
			readoutFeed.unsubscribeToolBodyStart();
			unbindScreen?.();
			control.disposeHostControl();
			control.unsubscribePromptCancel();
			control.unsubscribeShellCancel();
			const aside = scope.asideRound;
			aside?.abort.abort();
			for (const session of scope.sessions.values()) control.cancelSession(session, "ACP transport closed");
			const settling = [
				scope.promptSettled,
				scope.activeShell?.settled ?? null,
				scope.contextCommandInFlight,
				aside?.settled ?? null,
				scope.openingSession,
				...scope.closingSessions.values(),
			].filter((pending): pending is Promise<unknown> => pending !== null);
			// Accepted out-of-turn work owns its finalization just as a prompt does.
			void settleAcpWork(settling).then(() => resolve(0));
		});
	});
}
