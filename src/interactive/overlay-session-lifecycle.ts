// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostname } from "node:os";
import { editTextExternally, resolveExternalEditor } from "../core/external-editor.js";
import { folderMoveEntry } from "../core/folder-move.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import { pancodeStateDir } from "../core/xdg.js";
import { resolveSessionCwd } from "../domains/session/cwd-fallback.js";
import type { DecisionLedgerEntry } from "../domains/session/entries.js";
import {
	admitHandoff,
	commitHandoff,
	type HandoffDraft,
	type HandoffServiceDeps,
	prepareHandoff,
} from "../domains/session/handoff-service.js";
import { listSessionMetasForCwd, sessionListingFor, sessionWithMissingCwd } from "../domains/session/history.js";
import {
	formatUnreadableSessionMessage,
	type SessionContract,
	type SessionEntry,
	type SessionListing,
	SessionLiveError,
	type SessionMeta,
	UnreadableSessionError,
} from "../domains/session/index.js";
import { resolveSessionTarget } from "../domains/session/names.js";
import type { ThreadRow } from "../domains/session/thread-contract.js";
import type { TelemetryContract } from "../domains/telemetry/index.js";
import { readSessionMeta } from "../engine/session.js";
import type { ApplicationInputTui } from "../engine/tui.js";
import { liveSessionOwner } from "../lib/heartbeat/live-owner.js";
import type { ChatLoop } from "../session-control/chat-loop.js";
import { replayCurrentSession, restoreSession } from "../session-control/index.js";
import {
	buildModelReplayAgentMessagesFromTurns,
	withContinuityReplay,
} from "../session-control/model-session-replay.js";
import { outOfTurnRouteLabel } from "../session-control/side-question.js";
import type { SlashCommandContext } from "../session-control/slash-command-types.js";
import type { ChatPanel } from "./chat-panel.js";
import { rehydrateChatPanelFromTurns } from "./chat-renderer.js";
import { emitCommandNotice } from "./command-fallbacks.js";
import type { ToolTallySnapshot } from "./footer/widgets.js";
import { openElsewhereNotice } from "./goal-actions.js";
import type { OverlayTransitions } from "./overlay-transitions.js";
import { openCwdFallbackOverlay } from "./overlays/cwd-fallback.js";
import { openHandoffReviewOverlay } from "./overlays/handoff-review.js";
import { openMessagePickerOverlay } from "./overlays/message-picker.js";
import { type OpenSessionOverlayDeps, openSessionOverlay } from "./overlays/session-selector.js";
import { openTreeOverlay } from "./overlays/tree-selector.js";
import { lastTurnSummaryFromLedger, toolCountsFromLedger } from "./session-last-turn.js";
import { settleChatBeforeSessionSwitch } from "./session-switch-settlement.js";
import type { TurnSummary } from "./status/index.js";

export interface OverlaySessionLifecycleDeps {
	tui: ApplicationInputTui;
	transitions: OverlayTransitions;
	session?: SessionContract;
	chat: Pick<ChatLoop, "cancel" | "turnInFlight" | "turnPhase" | "resetForSession" | "whenSettled" | "extractHandoff">;
	chatPanel: ChatPanel;
	/** The one transcript reset: the panel plus every view folded alongside it. */
	resetTranscript(): void;
	readStructuredEntries(sessionId: string): ReadonlyArray<SessionEntry>;
	getSlashNotice(): SlashCommandContext["notice"];
	onResumeSession?(sessionId: string): void;
	onForkSession?(parentTurnId: string, input?: { cwd?: string }): void;
	/**
	 * Mint a fresh session, the same hook `/new` uses. `/handoff` needs the one
	 * session-creation path the orchestrator owns rather than a second one.
	 */
	onNewSession?(input?: { threadId?: string }): void;
	/** The session's settled decision board, which wins over extracted decisions. */
	getDecisionBoard?(): ReadonlyArray<DecisionLedgerEntry>;
	absorbFlow?: HandoffServiceDeps["absorbFlow"];
	/** Stop and restart the terminal around an external editor child process. */
	suspendTerminal?<T>(run: () => T): T;
	resolveEditor?: typeof resolveExternalEditor;
	editExternally?: typeof editTextExternally;
	openHandoffReviewOverlay?: typeof openHandoffReviewOverlay;
	announceTaskMemorySeedOffer(): void;
	/**
	 * The telemetry read model's session binding, moved whenever the session under it changes. Without this a resumed
	 * session renders the previous session's numbers under the resumed session's id.
	 */
	sessionUsage?: Pick<TelemetryContract, "resetSession">;
	/**
	 * The footer's last-turn line, rescoped alongside those totals. Without it a
	 * `/tree` switch left the line describing a turn on the branch the reader had
	 * just left, beside a Σ total that had already moved.
	 */
	setLastTurnSummary?(summary: TurnSummary | null): void;
	/** Whole-session tool/error counts rescoped alongside the branch totals (zero extra file read). */
	seedToolCounts?(snapshot: ToolTallySnapshot): void;
	refreshFooter(): void;
	requestRender(): void;
	/** Live terminal width, so the handoff review box tracks the window. */
	terminal?: { columns: number };
	stderr(text: string): void;
	notify(level: NotificationLevel, text: string, key?: string): void;
	openSessionOverlay?: typeof openSessionOverlay;
	/** The goals owning the `/resume` listing's sessions; absent, the picker lists sessions. */
	goalRows?: (sessions: readonly SessionMeta[]) => readonly ThreadRow[];
	openTreeOverlay?: typeof openTreeOverlay;
	openMessagePickerOverlay?: typeof openMessagePickerOverlay;
	openCwdFallbackOverlay?: typeof openCwdFallbackOverlay;
}

interface OverlaySessionLifecycle {
	/** Resume `target` (an id, unique id prefix or exact name) directly, or open the picker. */
	openResume(target?: string): void;
	/** A session resumed at boot whose directory is gone offers Continue / Fork here, as `/resume` does (C199). */
	probeBootResumeCwd(): void;
	openTree(): void;
	openMessagePicker(name?: string): void;
	/** `/handoff <goal>`: extract, review, and seed a successor session. */
	startHandoff(goal: string): void;
}

/**
 * The connection and model a session started under, so reseeded calls land in the
 * same `/usage` bucket the live path writes to. Without it a single connection read
 * as two providers, one under the connection id and one under the runtime name.
 */
function sessionUsageDefaults(session: SessionContract): {
	connection?: string | null;
	model?: string | null;
	sessionId?: string | null;
	journalStateDir?: string;
} {
	const meta = session.current();
	return {
		connection: meta?.connection ?? null,
		model: meta?.model ?? null,
		sessionId: meta?.id ?? null,
		...(meta ? { journalStateDir: pancodeStateDir() } : {}),
	};
}

function restorePriorSessionOrReopen(
	preResumeSessionId: string | null,
	deps: { session: SessionContract; reopen: () => void; onWarning: (message: string) => void },
): void {
	const currentId = deps.session.current()?.id ?? null;
	if (preResumeSessionId && preResumeSessionId !== currentId) {
		try {
			deps.session.switchBranch(preResumeSessionId);
		} catch (error) {
			deps.onWarning(
				`[cwd-fallback] could not restore prior session: ${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
		return;
	}
	deps.reopen();
}

/**
 * Two processes appending to one ledger corrupt it. Refuse only a session whose owner is still running; a crashed
 * one never ended and must stay resumable (#420).
 */
function liveOwnerNotice(meta: SessionMeta): string | null {
	const owner = liveSessionOwner(meta);
	if (!owner || owner.pid === process.pid) return null;
	return `session ${meta.id.slice(0, 13)} is open in another terminal (pid ${owner.pid}${owner.host === hostname() ? "" : ` on ${owner.host}`}); end it there first`;
}

/** A resume this process refuses: the notice says why, and nothing switches. */
function refuseResume(deps: OverlaySessionLifecycleDeps, notice: string | null | undefined): boolean {
	if (!notice) return false;
	emitCommandNotice(deps.getSlashNotice(), "warn", "resume", notice);
	deps.requestRender();
	return true;
}

/** The session `id` names exactly, wherever it was recorded, or null. */
function sessionMetaById(id: string): SessionMeta | null {
	try {
		const meta = readSessionMeta(id) as SessionMeta;
		return meta.id === id ? meta : null;
	} catch {
		return null;
	}
}

function readSessionListing(session: SessionContract): SessionListing {
	return session.listing ? session.listing() : { sessions: [...session.history()], unreadable: [] };
}

/**
 * `/resume <target>` without the project's full listing: meta.json names every session, as `pancode run --resume`
 * resolves it, and only the target's ledger is read. Anything but one readable hit returns null so the caller takes
 * the full listing, and misses, ambiguity and unreadable sessions read exactly as they did.
 */
function readTargetListing(session: SessionContract, target: string): { id: string; listing: SessionListing } | null {
	const cwd = session.current()?.cwd ?? process.cwd();
	const match = resolveSessionTarget(listSessionMetasForCwd(cwd), target);
	if (!("id" in match)) return null;
	const listing = sessionListingFor(cwd, match.id);
	const hit = listing.sessions[0];
	return hit && (hit.id.startsWith(target) || hit.name === target) ? { id: hit.id, listing } : null;
}

/** Hand the handoff document to `$EDITOR`, or say why it could not go. */
function editHandoffDocument(deps: OverlaySessionLifecycleDeps, current: string): string | null {
	const resolve = deps.resolveEditor ?? resolveExternalEditor;
	const edit = deps.editExternally ?? editTextExternally;
	const command = resolve();
	if (!command) {
		deps.notify("warning", "handoff: no external editor configured; set VISUAL or EDITOR", "handoff:no-editor");
		return null;
	}
	const suspend = deps.suspendTerminal ?? (<T>(run: () => T): T => run());
	const result = suspend(() => edit(current, command));
	if (result.ok) return result.text ?? current;
	if (result.error) deps.notify("warning", `handoff: ${result.error}`, "handoff:editor-failed");
	return null;
}

/**
 * `/resume` goal rows and the resume callback beside them. A member recorded in another folder is not in this
 * folder's listing; adding it keeps the live-owner refusal in resumeSession seeing the session it is about to open.
 */
function goalResume(
	goalRows: OverlaySessionLifecycleDeps["goalRows"],
	listed: SessionListing,
	resume: (sessionId: string, listing: SessionListing) => void,
): Pick<OpenSessionOverlayDeps, "goalRows" | "onResume"> {
	let members: readonly SessionMeta[] = [];
	return {
		...(goalRows
			? {
					goalRows: (sessions: readonly SessionMeta[]) => {
						const rows = goalRows(sessions);
						members = rows.flatMap((row) => row.members);
						return rows;
					},
				}
			: {}),
		onResume: (sessionId) => {
			const member = listed.sessions.some((meta) => meta.id === sessionId)
				? undefined
				: members.find((meta) => meta.id === sessionId);
			resume(sessionId, member ? { ...listed, sessions: [...listed.sessions, member] } : listed);
		},
	};
}

/**
 * Append a folder-move ledger entry after a cross-folder fork so the next turn tells the model
 * about earlier relative paths (#31). Failures warn and leave the created fork standing.
 */
function recordFolderMoveForFork(
	session: SessionContract,
	oldCwd: string,
	cwd: string,
	notice: SlashCommandContext["notice"],
): void {
	try {
		session.appendEntry(folderMoveEntry(oldCwd, cwd, session.leafId() ?? null));
	} catch (error) {
		emitCommandNotice(
			notice,
			"warn",
			"fork",
			`Fork created, but the folder-move note could not be recorded: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function createOverlaySessionLifecycle(deps: OverlaySessionLifecycleDeps): OverlaySessionLifecycle {
	/**
	 * Point every running number the footer and `/usage` show at one branch. The
	 * session total and the last-turn line are read off the same lineage in the
	 * same call, so a switch cannot move one and leave the other behind.
	 */
	function rescopeToBranch(
		session: SessionContract,
		turns: ReadonlyArray<SessionEntry>,
		leafTurnId: string | null,
	): void {
		const defaults = sessionUsageDefaults(session);
		deps.sessionUsage?.resetSession(defaults.sessionId);
		deps.setLastTurnSummary?.(lastTurnSummaryFromLedger(turns, defaults, leafTurnId));
		deps.seedToolCounts?.(toolCountsFromLedger(turns, leafTurnId));
	}

	const openResumeOverlay = deps.openSessionOverlay ?? openSessionOverlay;
	const openTreeSelector = deps.openTreeOverlay ?? openTreeOverlay;
	const openMessagePicker = deps.openMessagePickerOverlay ?? openMessagePickerOverlay;
	const openCwdFallback = deps.openCwdFallbackOverlay ?? openCwdFallbackOverlay;

	/**
	 * One switch path for the picker and `/resume <id>`, so a direct resume
	 * gets the same #93 identity check and #107 active-path replay.
	 */
	async function resumeSession(
		session: SessionContract,
		sessionId: string,
		preResumeSessionId: string | null,
		listed?: SessionListing,
	) {
		const listing = listed ?? readSessionListing(session);
		const unreadable = listing.unreadable.find((entry) => entry.id === sessionId);
		if (unreadable) {
			emitCommandNotice(
				deps.getSlashNotice(),
				"error",
				"resume",
				`cannot open session ${sessionId}: ${formatUnreadableSessionMessage(unreadable)} Staying on ${preResumeSessionId ?? "no session"}.`,
			);
			deps.refreshFooter();
			deps.requestRender();
			return;
		}
		const target =
			sessionId === preResumeSessionId
				? undefined
				: (listing.sessions.find((meta) => meta.id === sessionId) ?? sessionWithMissingCwd(sessionId) ?? undefined);
		if (refuseResume(deps, target && (openElsewhereNotice(target) ?? liveOwnerNotice(target)))) return;
		const settlement = settleChatBeforeSessionSwitch(deps.chat, deps.notify, "resume");
		if (settlement) await settlement;
		try {
			const replay = restoreSession(
				{
					session,
					chat: deps.chat,
					readEntries: deps.readStructuredEntries,
					...(deps.onResumeSession ? { resume: deps.onResumeSession } : {}),
				},
				sessionId,
			);
			deps.resetTranscript();
			rehydrateChatPanelFromTurns(deps.chatPanel, replay.entries, replay.replayOptions);
			rescopeToBranch(session, [...replay.entries], replay.leafTurnId);
		} catch (error) {
			if (session.current()?.id !== sessionId) {
				if (error instanceof SessionLiveError) {
					emitCommandNotice(deps.getSlashNotice(), "warn", "resume", error.message);
				} else {
					emitCommandNotice(
						deps.getSlashNotice(),
						"error",
						"resume",
						error instanceof UnreadableSessionError
							? `cannot open session ${sessionId}: ${error.message} Staying on ${preResumeSessionId ?? "no session"}.`
							: `could not switch to that session; staying on ${preResumeSessionId ?? "no session"}`,
					);
				}
				deps.refreshFooter();
				deps.requestRender();
				return;
			}
			deps.stderr(`[/resume] transcript replay failed: ${error instanceof Error ? error.message : String(error)}\n`);
		}
		const resumedName = session.current()?.name;
		deps.getSlashNotice()("info", `Resumed session ${sessionId}${resumedName ? ` named ${resumedName}` : ""}.`);
		if (sessionId !== preResumeSessionId) {
			deps.announceTaskMemorySeedOffer();
		}
		deps.refreshFooter();
		deps.requestRender();
	}

	function probeResumedCwd(session: SessionContract, preResumeSessionId: string | null): void {
		const current = session.current();
		if (!current || current.id === preResumeSessionId) return;
		const probe = resolveSessionCwd(current);
		if (probe.ok) return;
		openCwdFallbackState({
			sessionCwd: typeof current.cwd === "string" ? current.cwd : "",
			reason: probe.reason,
			preResumeSessionId,
		});
	}

	/**
	 * `kept` is set when the picker reopens from a dismissed working-directory
	 * choice: closing it without switching keeps that session, and a kept session
	 * runs where its tools do, exactly as Continue here leaves it.
	 */
	function openResume(target?: string, kept?: { sessionId: string; continueHere: () => void }): void {
		if (deps.transitions.state !== "closed") return;
		if (!deps.session) {
			emitCommandNotice(deps.getSlashNotice(), "error", "resume", "session contract unavailable");
			return;
		}
		const session = deps.session;
		const preResumeSessionId = session.current()?.id ?? null;
		const targeted = target !== undefined ? readTargetListing(session, target) : null;
		const listed = targeted?.listing ?? readSessionListing(session);
		if (target !== undefined) {
			const match = targeted ?? resolveSessionTarget(listed.sessions, target);
			// No selector lists a session whose directory is gone; its exact id still resumes it (C199).
			const id = "id" in match ? match.id : sessionWithMissingCwd(target)?.id;
			if (id !== undefined) {
				void resumeSession(session, id, preResumeSessionId, listed).then(() =>
					probeResumedCwd(session, preResumeSessionId),
				);
				return;
			}
			// An exact id recorded in another folder, as the rail's goal members are, says where it opens.
			if (refuseResume(deps, openElsewhereNotice(sessionMetaById(target)))) return;
			const unreadable = listed.unreadable.find((entry) => entry.id === target);
			if (unreadable) {
				emitCommandNotice(
					deps.getSlashNotice(),
					"error",
					"resume",
					`cannot open session ${unreadable.id}: ${formatUnreadableSessionMessage(unreadable)}`,
				);
				deps.requestRender();
				return;
			}
			if ("miss" in match) emitCommandNotice(deps.getSlashNotice(), "warn", "resume", match.miss);
		}
		deps.transitions.state = "resume";
		deps.transitions.handle = openResumeOverlay(deps.tui, {
			session,
			listing: listed,
			...(target !== undefined ? { initialQuery: target } : {}),
			...goalResume(deps.goalRows, listed, (id, l) => void resumeSession(session, id, preResumeSessionId, l)),
			onClose: () => {
				deps.transitions.close();
				queueMicrotask(() => {
					if (kept && session.current()?.id === kept.sessionId) kept.continueHere();
					else probeResumedCwd(session, preResumeSessionId);
				});
			},
		});
		deps.requestRender();
	}

	function openTree(): void {
		if (deps.transitions.state !== "closed") return;
		if (!deps.session) {
			deps.notify("error", "tree unavailable: session contract is not wired", "tree:unavailable");
			return;
		}
		const session = deps.session;
		deps.transitions.state = "tree";
		deps.transitions.handle = openTreeSelector(deps.tui, {
			session,
			onSwitchTurn: async (turnId) => {
				const settlement = settleChatBeforeSessionSwitch(deps.chat, deps.notify, "tree");
				if (settlement) await settlement;
				try {
					session.switchTurn(turnId);
					const sessionId = session.current()?.id ?? null;
					if (!sessionId) throw new Error("no current session after turn switch");
					const turns = deps.readStructuredEntries(sessionId);
					deps.resetTranscript();
					// `uptoTurnId` truncates the display at the selected turn. It is
					// deliberately not a continuity `historical` flag: a live /tree
					// selection is still this session's own branch, and treating every
					// display truncation as a historical fork would surrender ownership
					// of its own transactions for good.
					const replayOptions = withContinuityReplay(turns, { uptoTurnId: turnId }, session);
					rehydrateChatPanelFromTurns(deps.chatPanel, turns, replayOptions);
					const replayMessages = buildModelReplayAgentMessagesFromTurns(turns, replayOptions);
					deps.chat.resetForSession(turnId, replayMessages, { preserveIdleConversations: true });
					// The same branch the transcript above was just scoped to. Without the
					// leaf, /usage, the footer Σ, and the last-turn line kept reporting the
					// abandoned turns.
					rescopeToBranch(session, turns, turnId);
					// The transcript just shrank to the chosen turn; say why, and that nothing was lost.
					const later = turns.some(
						(entry) =>
							entry.parentTurnId === turnId &&
							(entry.kind === "message" || entry.kind === "compactionSummary" || entry.kind === "branchSummary"),
					);
					deps.notify(
						"info",
						later
							? "Continuing from the turn you picked. Your next message starts a new branch; the later turns stay in /tree."
							: "Continuing from the turn you picked.",
						"tree:switched",
					);
				} catch (error) {
					deps.notify(
						"error",
						`tree switch failed: ${error instanceof Error ? error.message : String(error)}`,
						"tree:switch-failed",
					);
				}
				deps.refreshFooter();
			},
			onClose: deps.transitions.close,
		});
		deps.requestRender();
	}

	function openMessagePickerState(name?: string): void {
		if (deps.transitions.state !== "closed") return;
		if (!deps.session) {
			emitCommandNotice(deps.getSlashNotice(), "error", "fork", "session contract unavailable");
			return;
		}
		const session = deps.session;
		const preForkSessionId = session.current()?.id ?? null;
		if (preForkSessionId === null) {
			emitCommandNotice(
				deps.getSlashNotice(),
				"warn",
				"fork",
				"no current session to fork from; start one with /new or /resume first",
			);
			return;
		}
		deps.transitions.state = "message-picker";
		deps.transitions.handle = openMessagePicker(deps.tui, {
			session,
			onFork: async (parentTurnId) => {
				const settlement = settleChatBeforeSessionSwitch(deps.chat, deps.notify, "fork");
				if (settlement) await settlement;
				forkSession(session, preForkSessionId, parentTurnId, name?.trim());
			},
			onClose: deps.transitions.close,
		});
		deps.requestRender();
	}

	function forkSession(
		session: SessionContract,
		preForkSessionId: string,
		parentTurnId: string,
		name?: string,
		cwd?: string,
		fromCwd?: string,
	): void {
		try {
			const oldCwd = fromCwd ?? session.current()?.cwd ?? "";
			const forkInput = cwd !== undefined ? { cwd } : undefined;
			if (deps.onForkSession) deps.onForkSession(parentTurnId, forkInput);
			else session.fork(parentTurnId, forkInput);
			const forkedSessionId = session.current()?.id ?? null;
			// The host logs and swallows fork errors. A new identity is required
			// before replay can replace the parent's transcript (#93, #444).
			if (forkedSessionId === null || forkedSessionId === preForkSessionId) {
				emitCommandNotice(deps.getSlashNotice(), "error", "fork", `fork failed; staying on ${preForkSessionId}`);
				return;
			}
			if (cwd !== undefined) recordFolderMoveForFork(session, oldCwd, cwd, deps.getSlashNotice());
			deps.resetTranscript();
			replayFork(forkedSessionId, parentTurnId, session);
			if (name) {
				try {
					session.setName(name);
				} catch (error) {
					emitCommandNotice(
						deps.getSlashNotice(),
						"error",
						"fork",
						`Fork created, but its name could not be saved: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			// A sentence of its own rather than a [/fork] tag: what happened, where the
			// original went, and what did not change on disk.
			deps.getSlashNotice()(
				"info",
				`Conversation forked into new session ${forkedSessionId}${name ? ` named ${name}` : ""}; the original ${preForkSessionId} is unchanged and /resume opens it. Workspace files were not rewound; existing edits remain.`,
			);
		} catch (error) {
			emitCommandNotice(
				deps.getSlashNotice(),
				"error",
				"fork",
				`fork failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			deps.refreshFooter();
			deps.requestRender();
		}
	}

	function replayFork(forkedSessionId: string, parentTurnId: string, session: SessionContract): void {
		try {
			const replay = replayCurrentSession(
				{ session, chat: deps.chat, readEntries: deps.readStructuredEntries },
				forkedSessionId,
				"leaf",
				undefined,
				parentTurnId,
			);
			rehydrateChatPanelFromTurns(deps.chatPanel, replay.entries, replay.replayOptions);
			rescopeToBranch(session, [...replay.entries], replay.leafTurnId);
		} catch (error) {
			deps.stderr(`[/fork] transcript replay failed: ${error instanceof Error ? error.message : String(error)}\n`);
		}
	}

	function openCwdFallbackState(args: {
		sessionCwd: string;
		reason: "no-cwd" | "missing" | "not-a-directory";
		preResumeSessionId: string | null;
	}): void {
		if (deps.transitions.state !== "closed" || !deps.session) return;
		const session = deps.session;
		const resumedSessionId = session.current()?.id ?? null;
		const leafTurnId = resumedSessionId !== null ? session.leafId() : null;
		const currentCwd = process.cwd();
		// Tools already run here; every surface that reads the session's directory follows them.
		const continueHere = () => {
			session.bindWorkingDirectory(currentCwd);
			deps.refreshFooter();
		};
		deps.transitions.state = "cwd-fallback";
		deps.transitions.handle = openCwdFallback(deps.tui, {
			sessionCwd: args.sessionCwd,
			currentCwd,
			reason: args.reason,
			onContinue: continueHere,
			...(resumedSessionId !== null && leafTurnId !== null
				? {
						onFork: () => forkSession(session, resumedSessionId, leafTurnId, undefined, currentCwd, args.sessionCwd),
					}
				: {}),
			onCancel: () => {
				restorePriorSessionOrReopen(args.preResumeSessionId, {
					session,
					reopen: () =>
						queueMicrotask(() =>
							openResume(undefined, resumedSessionId !== null ? { sessionId: resumedSessionId, continueHere } : undefined),
						),
					onWarning: deps.stderr,
				});
				deps.refreshFooter();
			},
			onClose: deps.transitions.close,
		});
		deps.requestRender();
	}

	/**
	 * `/handoff <goal>`: carry this session's working state into a fresh one.
	 *
	 * The lifecycle itself, admission, extraction with one repair, the review
	 * document and the seeded successor, is the shared session service
	 * (`src/domains/session/handoff-service.ts`). This adapter owns what only a
	 * terminal has: the review overlay, `$EDITOR`, and redrawing the transcript.
	 */
	function handoffDeps(): HandoffServiceDeps {
		return {
			...(deps.session ? { session: deps.session } : {}),
			extract: (goal, options) => deps.chat.extractHandoff(goal, options ?? {}),
			readEntries: (sessionId) => deps.readStructuredEntries(sessionId),
			isTurnInFlight: () => deps.chat.turnInFlight(),
			...(deps.onNewSession ? { createSession: deps.onNewSession } : {}),
			...(deps.getDecisionBoard ? { getDecisionBoard: deps.getDecisionBoard } : {}),
			...(deps.absorbFlow ? { absorbFlow: deps.absorbFlow } : {}),
		};
	}

	function startHandoff(goal: string): void {
		if (deps.transitions.state !== "closed") return;
		const admitted = admitHandoff(handoffDeps(), goal);
		if (!admitted.ok) {
			emitCommandNotice(deps.getSlashNotice(), admitted.level, "handoff", admitted.reason);
			return;
		}
		void runHandoff(admitted.session, admitted.goal);
	}

	/**
	 * The review box opens before the first model call, so the wait has an owner,
	 * a clock and an Esc; the document then takes over the same box.
	 */
	async function runHandoff(session: SessionContract, goal: string): Promise<void> {
		const controller = new AbortController();
		let draft: HandoffDraft | null = null;
		// Closing the box answers as a cancel, and a failed extraction is not one: its own row says what happened.
		let failed = false;
		const openReview = deps.openHandoffReviewOverlay ?? openHandoffReviewOverlay;
		deps.transitions.state = "handoff-review";
		const review = openReview(deps.tui, {
			document: null,
			goal,
			onEdit: (current) => editHandoffDocument(deps, current),
			onAccept: (reviewed) => {
				deps.transitions.close();
				if (draft) seedHandoffSession(session, draft, reviewed);
			},
			// Esc. Nothing has been written yet, so cancel really is free. The
			// overlay settles itself on cancel and answers no further key, so the
			// transition has to close here or the review stays on screen inert.
			onCancel: () => {
				controller.abort();
				deps.transitions.close();
				if (!failed) deps.notify("info", "handoff canceled; nothing was written", "handoff:cancelled");
			},
		});
		deps.transitions.handle = review;
		deps.requestRender();
		const prepared = await prepareHandoff(
			{
				...handoffDeps(),
				extract: (round, options) => {
					review.setPreparation(options?.repair ? "repairing" : "reading");
					return deps.chat.extractHandoff(round, {
						...(options ?? {}),
						signal: controller.signal,
						onRoute: (route) => review.setRoute(outOfTurnRouteLabel(route)),
					});
				},
			},
			goal,
		);
		// The operator already left, and heard that nothing was written.
		if (controller.signal.aborted) return;
		if (!prepared.ok) {
			failed = true;
			deps.transitions.close();
			const unwritten = /nothing was written/u.test(prepared.reason) ? "" : "; nothing was written";
			emitCommandNotice(deps.getSlashNotice(), prepared.level, "handoff", `${prepared.reason}${unwritten}`);
			deps.requestRender();
			return;
		}
		draft = prepared.draft;
		review.showDocument(prepared.draft.document);
	}

	/** Seed the successor through the shared service, then open it on screen. */
	function seedHandoffSession(session: SessionContract, draft: HandoffDraft, reviewed: string): void {
		const committed = commitHandoff(handoffDeps(), draft, reviewed);
		if (!committed.ok) {
			if (committed.code === "empty") deps.notify("warning", `handoff: ${committed.reason}`, "handoff:empty");
			else emitCommandNotice(deps.getSlashNotice(), committed.level, "handoff", committed.reason);
			return;
		}
		for (const warning of committed.warnings) deps.stderr(`[/handoff] ${warning}\n`);
		const toSessionId = committed.toSessionId;
		try {
			const turns = deps.readStructuredEntries(toSessionId);
			deps.resetTranscript();
			const replayOptions = withContinuityReplay(turns, {}, session);
			rehydrateChatPanelFromTurns(deps.chatPanel, turns, replayOptions);
			deps.chat.resetForSession(null, buildModelReplayAgentMessagesFromTurns(turns, replayOptions));
			rescopeToBranch(session, turns, null);
		} catch (error) {
			deps.stderr(`[/handoff] seeding replay failed: ${error instanceof Error ? error.message : String(error)}\n`);
			deps.chat.resetForSession(null);
		}
		emitCommandNotice(deps.getSlashNotice(), "info", "handoff", `handed off to session ${toSessionId}`);
		deps.refreshFooter();
		deps.requestRender();
	}

	return {
		openResume: (target) => openResume(target),
		probeBootResumeCwd: () => {
			if (deps.session) probeResumedCwd(deps.session, null);
		},
		openTree,
		openMessagePicker: openMessagePickerState,
		startHandoff,
	};
}
