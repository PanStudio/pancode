// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DetachedBatchNudgeView } from "../domains/dispatch/nudges/dispatch-nudge.js";
import type { ToolResult } from "./tool-spec.js";
import { byteLength, truncateUtf8 } from "./truncate-utf8.js";

/**
 * Work the operator or the agent can move out of the turn, at two levels (#58): the main agent's own `bash` call
 * (`shell`) and an attached `dispatch` (`dispatch`). One registry holds both, so the background key fires the
 * innermost level first and its notice names what is still in front. Shell commands moved to the background stay in a
 * process-local store until the agent collects them; nothing here is written to disk.
 */

type BackgroundLevel = "shell" | "dispatch";

/**
 * Result of one background request. The message is the line the keypress feedback renders, so a refusal names the
 * topology that refused rather than reading as a dropped key.
 */
type BackgroundOutcome = { ok: boolean; message: string };

interface BackgroundControl {
	/** Tool call the control belongs to; one running call owns one control. */
	toolCallId: string;
	level: BackgroundLevel;
	/** Operator-facing name of the call, e.g. `bash "pnpm test"` or `dispatch (parallel)`. */
	label: string;
	convert(): BackgroundOutcome;
}

type BackgroundShellState = "running" | "finished" | "collected";

export interface BackgroundShell {
	/** `sh-<n>`, unique for the life of the process. */
	id: string;
	sessionId: string | null;
	command: string;
	cwd?: string;
	/** Epoch milliseconds, for elapsed time in the deck. */
	startedAt: number;
	state: BackgroundShellState;
	/** The masked result `bash` settled with; present once the state leaves `running`. */
	result?: ToolResult;
}

/** What changed for a shell: it moved to the background, settled, was collected, or was stopped by `retire`. */
type BackgroundShellChange = "started" | "finished" | "collected" | "retired";

export interface BackgroundWork {
	/** Publish a running call's control; returns the deregistration handle, harmless to call twice. */
	register(control: BackgroundControl): () => void;
	/**
	 * Fire the innermost registered control: a shell before a dispatch, the newest within a level. The message names
	 * the level acted on and what is still in front.
	 */
	backgroundNext(): BackgroundOutcome;
	/** Label of the call a press would act on, or null when nothing running can be sent back. */
	foreground(): string | null;
	/** How many attached dispatches are registered; the interrupt refusal means only dispatch. */
	dispatchCount(): number;
	/**
	 * Record a `bash` call that just left the turn. `abort` stops its process; `retire` calls it with the reason.
	 */
	startShell(input: {
		sessionId: string | null;
		command: string;
		cwd?: string;
		abort: (why: string) => void;
	}): BackgroundShell;
	/** Store the settled result of a background shell. A retired or unknown id is ignored. */
	settleShell(id: string, result: ToolResult): void;
	/** Background shells not yet dropped, oldest first; with a session id, only that session's. */
	list(sessionId?: string | null): ReadonlyArray<BackgroundShell>;
	/** Uncollected shells as one-run batch views (total 1, terminal 0 or 1) for the nudge, the wake and turn control. */
	views(sessionId?: string | null): DetachedBatchNudgeView[];
	/** The stored result of a finished shell, marking it collected; null while it runs or when the id is unknown. */
	collect(id: string): ToolResult | null;
	/** Resolve once the shell leaves `running`, the time runs out or the signal aborts; null for an unknown id. */
	wait(id: string, ms: number, signal?: AbortSignal): Promise<BackgroundShell | null>;
	subscribe(listener: (shell: BackgroundShell, change: BackgroundShellChange) => void): () => void;
	/** Stop a session's running shells and drop all its records; returns the shells that were still running. */
	retire(sessionId: string, why: string): ReadonlyArray<BackgroundShell>;
	/** Abort every still-running background shell (for example on process exit, including Windows child trees). */
	abortAll(why: string): void;
}

/** Shell id prefix; `monitor` routes a `batch_id` with it to this store. */
export const BACKGROUND_SHELL_PREFIX = "sh-";

const COMMAND_LABEL_CHARS = 48;
const BACKGROUND_SHELL_MAX_OUTPUT_BYTES = 64 * 1024;
const BACKGROUND_SHELL_MAX_COLLECTED = 20;
const BACKGROUND_SHELL_TRUNCATION_MARKER = "\n[background shell output truncated at 64 KiB]";

function capShellText(text: string): string {
	if (byteLength(text) <= BACKGROUND_SHELL_MAX_OUTPUT_BYTES) return text;
	const markerBytes = byteLength(BACKGROUND_SHELL_TRUNCATION_MARKER);
	return truncateUtf8(
		text,
		Math.max(0, BACKGROUND_SHELL_MAX_OUTPUT_BYTES - markerBytes),
		BACKGROUND_SHELL_TRUNCATION_MARKER,
	);
}

function capShellResult(result: ToolResult): ToolResult {
	const modelContext = result.modelContext === undefined ? undefined : capShellText(result.modelContext);
	if (result.kind === "ok") {
		const output = capShellText(result.output);
		if (output === result.output && modelContext === result.modelContext) return result;
		return { ...result, output, ...(modelContext === undefined ? {} : { modelContext }) };
	}
	const message = capShellText(result.message);
	if (message === result.message && modelContext === result.modelContext) return result;
	return { ...result, message, ...(modelContext === undefined ? {} : { modelContext }) };
}

/** `bash "pnpm test"`: the shell label, with a long command cut so the notice stays one line. */
export function backgroundShellLabel(command: string): string {
	const flat = command.replace(/\s+/gu, " ").trim();
	const short = flat.length > COMMAND_LABEL_CHARS ? `${flat.slice(0, COMMAND_LABEL_CHARS - 1)}…` : flat;
	return `bash ${JSON.stringify(short)}`;
}

function exitWords(result: ToolResult | undefined): string {
	const details = result?.details;
	if (details?.timedOut === true) return "timed out";
	if (details?.aborted === true) return "stopped";
	if (typeof details?.exitCode === "number") return `exit ${details.exitCode}`;
	return result?.kind === "ok" ? "exit 0" : "failed";
}

/** `sh-2 finished: exit 0`, the one-line outcome the footer notice and the collected header use. */
export function backgroundShellOutcome(shell: BackgroundShell): string {
	return shell.state === "running" ? `${shell.id} running` : `${shell.id} finished: ${exitWords(shell.result)}`;
}

/** A collected shell as text for the model: a header naming id, command and exit, then the stored output. */
export function renderBackgroundShellResult(shell: BackgroundShell, result: ToolResult): string {
	const body = result.modelContext ?? (result.kind === "ok" ? result.output : result.message);
	return `${backgroundShellOutcome({ ...shell, state: "finished", result })} (${backgroundShellLabel(shell.command)})\n${body}`;
}

export function createBackgroundWork(): BackgroundWork {
	// Map insertion order is registration order: the newest control in a level is the call the operator just watched
	// start, so a press takes the last entry rather than asking a UI projection which segment is newest.
	const controls = new Map<string, BackgroundControl>();
	const shells = new Map<string, BackgroundShell>();
	const aborts = new Map<string, (why: string) => void>();
	const waiters = new Map<string, Set<() => void>>();
	const listeners = new Set<(shell: BackgroundShell, change: BackgroundShellChange) => void>();
	const collectedOrder: string[] = [];
	let nextShell = 1;

	const innermost = (): BackgroundControl | undefined => {
		let shell: BackgroundControl | undefined;
		let dispatch: BackgroundControl | undefined;
		for (const control of controls.values()) {
			if (control.level === "shell") shell = control;
			else dispatch = control;
		}
		return shell ?? dispatch;
	};
	const emit = (shell: BackgroundShell, change: BackgroundShellChange): void => {
		for (const listener of [...listeners]) {
			try {
				listener(shell, change);
			} catch {
				// A broken listener must not keep the others or the settling command from running.
			}
		}
	};
	const wakeWaiters = (id: string): void => {
		const set = waiters.get(id);
		if (set === undefined) return;
		waiters.delete(id);
		for (const wake of set) wake();
	};

	return {
		register(control) {
			controls.set(control.toolCallId, control);
			return () => {
				if (controls.get(control.toolCallId) === control) controls.delete(control.toolCallId);
			};
		},
		backgroundNext() {
			const target = innermost();
			if (target === undefined) return { ok: false, message: "background: nothing running can be sent back" };
			const outcome = target.convert();
			const next = innermost();
			if (next === undefined || next === target) return outcome;
			return { ok: outcome.ok, message: `${outcome.message}; ${next.label} is still in front` };
		},
		foreground: () => innermost()?.label ?? null,
		dispatchCount() {
			let count = 0;
			for (const control of controls.values()) if (control.level === "dispatch") count += 1;
			return count;
		},
		startShell(input) {
			const shell: BackgroundShell = {
				id: `${BACKGROUND_SHELL_PREFIX}${nextShell++}`,
				sessionId: input.sessionId,
				command: input.command,
				...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
				startedAt: Date.now(),
				state: "running",
			};
			shells.set(shell.id, shell);
			aborts.set(shell.id, input.abort);
			emit(shell, "started");
			return shell;
		},
		settleShell(id, result) {
			const shell = shells.get(id);
			if (shell === undefined || shell.state !== "running") return;
			aborts.delete(id);
			shell.state = "finished";
			shell.result = capShellResult(result);
			emit(shell, "finished");
			wakeWaiters(id);
		},
		list(sessionId) {
			const all = [...shells.values()];
			return sessionId === undefined ? all : all.filter((shell) => shell.sessionId === sessionId);
		},
		views(sessionId) {
			return [...shells.values()]
				.filter((shell) => shell.state !== "collected" && (sessionId === undefined || shell.sessionId === sessionId))
				.map((shell) => ({ id: shell.id, total: 1, terminal: shell.state === "finished" ? 1 : 0 }));
		},
		collect(id) {
			const shell = shells.get(id);
			if (shell === undefined || shell.state === "running" || shell.result === undefined) return null;
			if (shell.state === "finished") {
				shell.state = "collected";
				collectedOrder.push(shell.id);
				while (collectedOrder.length > BACKGROUND_SHELL_MAX_COLLECTED) {
					const oldestId = collectedOrder.shift();
					if (oldestId !== undefined && shells.get(oldestId)?.state === "collected") {
						shells.delete(oldestId);
					}
				}
				emit(shell, "collected");
			}
			return shell.result;
		},
		wait(id, ms, signal) {
			const shell = shells.get(id);
			if (shell === undefined) return Promise.resolve(null);
			if (shell.state !== "running" || ms <= 0 || signal?.aborted === true) return Promise.resolve(shell);
			return new Promise((resolve) => {
				const done = (): void => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", done);
					waiters.get(id)?.delete(done);
					resolve(shells.get(id) ?? null);
				};
				const timer = setTimeout(done, ms);
				signal?.addEventListener("abort", done, { once: true });
				const set = waiters.get(id) ?? new Set<() => void>();
				set.add(done);
				waiters.set(id, set);
			});
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		retire(sessionId, why) {
			const stopped: BackgroundShell[] = [];
			const retiredIds = new Set<string>();
			for (const shell of [...shells.values()]) {
				if (shell.sessionId !== sessionId) continue;
				shells.delete(shell.id);
				retiredIds.add(shell.id);
				if (shell.state === "running") {
					stopped.push(shell);
					const abort = aborts.get(shell.id);
					aborts.delete(shell.id);
					try {
						abort?.(why);
					} catch {
						// The record is already dropped; a process that refused the signal dies with the exit kill.
					}
					emit(shell, "retired");
				}
				wakeWaiters(shell.id);
			}
			if (retiredIds.size > 0) {
				for (let index = collectedOrder.length - 1; index >= 0; index -= 1) {
					const entry = collectedOrder[index];
					if (entry !== undefined && retiredIds.has(entry)) collectedOrder.splice(index, 1);
				}
			}
			return stopped;
		},
		abortAll(why) {
			const entries = [...aborts.entries()];
			aborts.clear();
			for (const [, abort] of entries) {
				try {
					abort(why);
				} catch {
					// Best-effort shutdown; live POSIX command groups are also reaped on exit.
				}
			}
		},
	};
}
