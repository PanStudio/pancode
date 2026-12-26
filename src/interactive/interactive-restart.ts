// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { folderMoveEntry } from "../core/folder-move.js";
import { type RestartTarget, resolveRestartTarget, restartPreflight } from "../core/restart-handoff.js";
import { restartIntentPath, writeRestartContinuation, writeRestartIntent } from "../core/restart-intent.js";
import { errorText } from "../core/type-guards.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import type { OperatorExtensions } from "../domains/extensions/operator-extensions.js";
import type { SessionContract } from "../domains/session/contract.js";
import { expandFolderInput, validateFolderPath } from "../domains/session/home-entries.js";
import type { ChatLoop } from "../session-control/chat-loop.js";
import type { BackgroundWork } from "../tools/background-work.js";
import type { JobOperations } from "../tools/job-types.js";
import type { ProjectTrustSession } from "./project-trust-session.js";
import { collapseHomePath } from "./theme/labels.js";

export interface InteractiveRestartDeps {
	session?: SessionContract;
	stateDir: string;
	/** Save what a restart must come back to besides the session, such as the open extension workspace. */
	saveWorkspace?(): void;
	busyReason(): string | null;
	settle(): Promise<void>;
	/** Confirm any untrusted project configuration in a `/cwd` destination before leaving the current session (#31). */
	confirmFolder: ProjectTrustSession["confirmFolder"];
	/** Open detached batches owned by the current conversation, which follow a forked move (#31). */
	openBatchCount?(): number;
	armHandoff(target: RestartTarget, cwd?: string): void;
	shutdown(): Promise<void>;
	notify(level: "info" | "warning" | "error", text: string): void;
	/** A `/cwd` answer the person asked for, kept in the transcript so compact mode still shows it (#31). */
	answer?(text: string): void;
	/** Why the build a restart would start cannot start; null when it can. Defaults to {@link restartPreflight}. */
	preflight?(): string | null;
}

export function interactiveRestartBusyReason(deps: {
	chat: Pick<ChatLoop, "turnPhase" | "queuedMessages">;
	dispatch: Pick<DispatchContract, "snapshot">;
	jobs?: Pick<JobOperations, "list">;
	backgroundWork?: Pick<BackgroundWork, "list">;
	operator: Pick<OperatorExtensions, "busy"> | undefined;
	editorBash: boolean;
	reloading: boolean;
	shuttingDown: boolean;
}): string | null {
	if (deps.shuttingDown) return "shutdown is already in progress";
	if (deps.chat.turnPhase().kind !== "idle") return "a turn is running";
	if (deps.dispatch.snapshot().running.length > 0) return "a dispatch is running";
	// The end of the process pauses a scheduled job and stops its run, so refuse while one is active or runs (#31).
	const runningJobs = deps.jobs
		? deps.jobs.list().filter((job) => job.state === "active" || job.active !== null).length
		: 0;
	if (runningJobs > 0) {
		return runningJobs === 1 ? "1 job is running; /loop shows it" : `${runningJobs} jobs are running; /loop shows them`;
	}
	if (deps.backgroundWork?.list().some((shell) => shell.state === "running")) return "a background command is running";
	if (deps.operator?.busy) return "an operator command or extension reload is running";
	if (deps.editorBash) return "an editor shell command is running";
	if (deps.reloading) return "a reload report is running";
	const queue = deps.chat.queuedMessages();
	if (queue.steer.length + queue.followUp.length > 0) return "turns are queued";
	return null;
}

function canonicalPath(folder: string): string {
	try {
		return realpathSync(folder);
	} catch {
		return folder;
	}
}

function resolveMoveTarget(
	raw: string,
	base: string,
): { ok: true; target: string; current: string } | { ok: false; reason: string } {
	const home = canonicalPath(homedir());
	const refusal = validateFolderPath(raw, base, home, true);
	if (refusal !== null) return { ok: false, reason: refusal };
	try {
		const target = realpathSync(expandFolderInput(raw, base, home));
		return { ok: true, target, current: canonicalPath(base) };
	} catch (error) {
		return { ok: false, reason: errorText(error) };
	}
}

function answer(deps: InteractiveRestartDeps, text: string): void {
	if (deps.answer) deps.answer(text);
	else deps.notify("info", text);
}

function moveNoticeText(target: string, openBatches: number): string {
	const base = `Moving this conversation to ${collapseHomePath(target)}; PanCode restarts there.`;
	if (openBatches <= 0) return base;
	return `${base} ${openBatches === 1 ? "1 detached batch follows it." : `${openBatches} detached batches follow it.`}`;
}

function rollbackFailedMove(
	session: SessionContract,
	oldId: string,
	oldCwd: string,
	stateDir: string,
	intentWritten: boolean,
	error: unknown,
	notify: InteractiveRestartDeps["notify"],
): void {
	if (intentWritten) {
		try {
			rmSync(restartIntentPath(stateDir, process.pid), { force: true });
		} catch {
			// Best effort: the next launch ignores stale intents, and the rollback notice below still runs.
		}
	}
	try {
		session.switchBranch(oldId);
		notify("error", `Move failed: ${errorText(error)}; you are still in ${collapseHomePath(oldCwd)}.`);
	} catch (rollbackError) {
		notify(
			"error",
			`Move failed: ${errorText(error)}. Could not switch back to session ${oldId}: ${errorText(rollbackError)}`,
		);
	}
}

async function runFolderMove(
	deps: InteractiveRestartDeps,
	target: string,
	oldCwd: string,
	oldSessionId: string | undefined,
	buildTarget: RestartTarget,
): Promise<void> {
	const trust = await deps.confirmFolder(target);
	if (trust === "declined" || trust === "busy" || trust === "failed") return;
	// Trust recorded on the card stays recorded when the move is refused after it; say so (#31).
	const kept = trust === "trusted" ? ` The trust you gave ${collapseHomePath(target)} stays recorded.` : "";
	const busyAfterTrust = deps.busyReason();
	if (busyAfterTrust) {
		deps.notify("warning", `Move refused: ${busyAfterTrust}.${kept}`);
		return;
	}
	await deps.settle();
	if (deps.session?.current()) await deps.session.checkpoint("move");
	const busyAfterSave = deps.busyReason();
	const current = deps.session?.current();
	if (busyAfterSave || current?.id !== oldSessionId) {
		deps.notify("warning", `Move refused: ${busyAfterSave ?? "the session changed while it was being saved"}.${kept}`);
		return;
	}
	// Capture open detached batches before switching session identity (#31).
	const openBatches = deps.openBatchCount?.() ?? 0;
	const session = deps.session;
	const leaf = session && current ? session.leafId() : null;
	let childId: string | null = null;
	if (session && current && leaf !== null) {
		try {
			childId = session.fork(leaf, { cwd: target }).id;
		} catch (error) {
			deps.notify("error", `Move failed: ${errorText(error)}`);
			return;
		}
	}
	let intentWritten = false;
	try {
		if (session && current && childId !== null) {
			session.appendEntry(folderMoveEntry(oldCwd, target, session.leafId() ?? null));
			writeRestartIntent(deps.stateDir, childId, target);
			intentWritten = true;
		}
		// Announce before arming: nothing may throw between the one-shot handoff and shutdown (#31).
		answer(deps, moveNoticeText(target, openBatches));
		deps.armHandoff(buildTarget, target);
	} catch (error) {
		if (session && current && childId !== null) {
			rollbackFailedMove(session, current.id, oldCwd, deps.stateDir, intentWritten, error, deps.notify);
		} else {
			deps.notify("error", `Move failed: ${errorText(error)}`);
		}
		return;
	}
	await deps.shutdown();
}

export function createInteractiveRestart(deps: InteractiveRestartDeps): {
	restart: (continuation?: string, chain?: number) => void;
	move: (folder?: string) => void;
} {
	let active = false;
	const restart = (continuation?: string, chain?: number): void => {
		if (active) {
			deps.notify("warning", "Restart refused: a restart is already in progress.");
			return;
		}
		const target = resolveRestartTarget();
		const reason = deps.busyReason() ?? (deps.preflight ? deps.preflight() : restartPreflight(target));
		const sessionId = deps.session?.current()?.id;
		if (reason || !sessionId) {
			deps.notify("warning", `Restart refused: ${reason ?? "there is no session to resume; submit a turn first"}.`);
			return;
		}
		active = true;
		void (async () => {
			try {
				await deps.settle();
				await deps.session?.checkpoint("restart");
				deps.saveWorkspace?.();
				const changed = deps.busyReason();
				if (changed || deps.session?.current()?.id !== sessionId) {
					deps.notify("warning", `Restart refused: ${changed ?? "the session changed while it was being saved"}.`);
					return;
				}
				writeRestartIntent(deps.stateDir, sessionId);
				if (continuation?.trim()) writeRestartContinuation(deps.stateDir, sessionId, continuation, chain);
				deps.armHandoff(target);
				await deps.shutdown();
			} catch (error) {
				deps.notify("error", `Restart failed: ${errorText(error)}`);
			} finally {
				active = false;
			}
		})();
	};
	const move = (folder?: string): void => {
		const oldCwd = deps.session?.current()?.cwd ?? process.cwd();
		const raw = folder?.trim();
		if (!raw) {
			answer(deps, `Folder: ${collapseHomePath(oldCwd)}`);
			return;
		}
		const resolved = resolveMoveTarget(raw, oldCwd);
		if (!resolved.ok) {
			deps.notify("warning", `Move refused: ${resolved.reason}`);
			return;
		}
		if (resolved.target === resolved.current) {
			answer(deps, `Already in ${collapseHomePath(resolved.target)}.`);
			return;
		}
		if (active) {
			deps.notify("warning", "Move refused: a restart or move is already in progress.");
			return;
		}
		const buildTarget = resolveRestartTarget();
		const reason = deps.busyReason() ?? (deps.preflight ? deps.preflight() : restartPreflight(buildTarget));
		if (reason) {
			deps.notify("warning", `Move refused: ${reason}.`);
			return;
		}
		const oldSessionId = deps.session?.current()?.id;
		active = true;
		void (async () => {
			try {
				await runFolderMove(deps, resolved.target, oldCwd, oldSessionId, buildTarget);
			} catch (error) {
				deps.notify("error", `Move failed: ${errorText(error)}`);
			} finally {
				active = false;
			}
		})();
	};
	return { restart, move };
}
