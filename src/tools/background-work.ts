// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { DEFAULT_SETTINGS } from "../core/defaults.js";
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
	/**
	 * What the operator's own `!` line left running. It never starts or steers a turn; the agent may read or stop a
	 * `shared` one, and a `private` one (`!!`) is unknown to it.
	 */
	operator?: "shared" | "private";
	/** The masked result `bash` settled with; present once the state leaves `running`. */
	result?: ToolResult;
}

/** Masked live-output snapshot read from a running background shell during a wait slice. */
export interface BackgroundShellLiveOutput {
	output: string;
	outputBytes: number;
	omittedByPolicy?: boolean;
}

/**
 * What changed for a shell: it moved to the background, settled, was collected, was stopped by `retire`, or was found
 * lost in a resumed conversation.
 */
type BackgroundShellChange = "started" | "finished" | "collected" | "retired" | "lost";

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
	 * `maxOutputBytes` carries the launching invocation's effective model-result budget internally so settled
	 * projections are never silently re-cut below it (#66).
	 */
	startShell(input: {
		sessionId: string | null;
		command: string;
		cwd?: string;
		operator?: "shared" | "private";
		maxOutputBytes?: number;
		readLiveOutput?: () => BackgroundShellLiveOutput;
		abort: (why: string) => void;
	}): BackgroundShell;
	/** Store the settled result of a background shell. A retired or unknown id is ignored. */
	settleShell(id: string, result: ToolResult): void;
	/** A command this conversation started before it closed and has no result of: finished, under its old id. */
	restoreLost(shell: Pick<BackgroundShell, "id" | "command"> & { sessionId: string }): void;
	/** Background shells not yet dropped, oldest first; with a session id, those of it the agent may know. */
	list(sessionId?: string | null): ReadonlyArray<BackgroundShell>;
	/** The agent's uncollected shells as one-run batch views (total 1, terminal 0 or 1) for the nudge, the wake and turn control. */
	views(sessionId?: string | null): DetachedBatchNudgeView[];
	/** The stored result of a finished shell, marking it collected; null while it runs or when the id is unknown. */
	collect(id: string): ToolResult | null;
	/** Resolve once the shell leaves `running`, the time runs out or the signal aborts; null for an id the agent cannot know. */
	wait(id: string, ms: number, signal?: AbortSignal): Promise<BackgroundShell | null>;
	subscribe(listener: (shell: BackgroundShell, change: BackgroundShellChange) => void): () => void;
	/** Stop one running shell. It settles as any other does, with what it printed; false when none by that id runs. */
	stop(id: string, why: string): boolean;
	/** Stop a session's running shells and drop all its records; returns the shells that were still running. */
	retire(sessionId: string, why: string): ReadonlyArray<BackgroundShell>;
	/** Abort every still-running background shell (for example on process exit, including Windows child trees). */
	abortAll(why: string): void;
}

/** Shell id prefix; `monitor` routes a `batch_id` with it to this store. */
export const BACKGROUND_SHELL_PREFIX = "sh-";

const COMMAND_LABEL_CHARS = 48;
// Retain at most 20 collected shell records; pending and finished shells are outside this ring (#66).
const BACKGROUND_SHELL_MAX_COLLECTED = 20;

/**
 * Trusted in-process record bound to a completed shell result returned by `collectBackgroundShell` (#66).
 * Registry shaping reads this before any clone so only actual completed shell results inherit the shell
 * projection policy instead of monitor's worker-batch cap; forged `sh-` strings or details cannot create one.
 */
export interface CollectedShellRecord {
	readonly shell: BackgroundShell;
	readonly storedResult: ToolResult;
	readonly header: string;
	readonly launchCapBytes: number;
}

const shellLaunchCaps = new WeakMap<BackgroundShell, number>();
const shellLiveOutputs = new WeakMap<BackgroundShell, () => BackgroundShellLiveOutput>();
const collectedShellRecords = new WeakMap<ToolResult, CollectedShellRecord>();

function resolvedLaunchCap(value: number | undefined): number {
	if (typeof value === "number" && Number.isFinite(value)) {
		if (value === 0) return 0;
		if (value > 0) return Math.floor(value);
	}
	return DEFAULT_SETTINGS.context.toolResultMaxBytes;
}

function capShellText(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (byteLength(text) <= maxBytes) return text;
	const marker = `\n[background shell output truncated at ${maxBytes} bytes]`;
	const markerBytes = byteLength(marker);
	if (markerBytes >= maxBytes) return truncateUtf8(marker.trimStart(), maxBytes, "");
	return truncateUtf8(text, maxBytes - markerBytes, marker);
}

/**
 * Bound a settled background shell result to its launching invocation allowance (#66).
 * Results shaped by `bash.ts` already keep `modelContext` within `launchCapBytes` and operator `output`
 * within the 16 KiB display cap, so no second cut occurs; direct callers still respect the launching cap.
 */
function capShellResult(result: ToolResult, maxBytes: number): ToolResult {
	const modelContext = result.modelContext === undefined ? undefined : capShellText(result.modelContext, maxBytes);
	if (result.kind === "ok") {
		const output = capShellText(result.output, maxBytes);
		if (output === result.output && modelContext === result.modelContext) return result;
		return { ...result, output, ...(modelContext === undefined ? {} : { modelContext }) };
	}
	const message = capShellText(result.message, maxBytes);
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
	if (details?.lost === true) return "result lost when this conversation closed";
	if (details?.timedOut === true) return "timed out";
	if (details?.aborted === true) return "stopped";
	if (typeof details?.exitCode === "number") return `exit ${details.exitCode}`;
	if (details?.exitCode === null && result?.kind === "ok") return "exit code unknown";
	return result?.kind === "ok" ? "exit 0" : "failed";
}

/** `sh-2 finished: exit 0`, the one-line outcome the footer notice and the collected header use. */
export function backgroundShellOutcome(shell: BackgroundShell): string {
	return shell.state === "running" ? `${shell.id} running` : `${shell.id} finished: ${exitWords(shell.result)}`;
}

/** Whether a finished shell ended any way but well. */
export function backgroundShellFailed(shell: BackgroundShell): boolean {
	if (shell.state !== "finished" || shell.result === undefined) return false;
	const { kind, details } = shell.result;
	return (
		kind !== "ok" ||
		details?.timedOut === true ||
		details?.aborted === true ||
		(typeof details?.exitCode === "number" && details.exitCode !== 0)
	);
}

/** One-line collected header naming shell id, outcome and short command label. */
function backgroundShellHeader(shell: BackgroundShell, result: ToolResult): string {
	return `${backgroundShellOutcome({ ...shell, state: "finished", result })} (${backgroundShellLabel(shell.command)})`;
}

/** A collected shell as text for the model: a header naming id, command and exit, then the stored output. */
export function renderBackgroundShellResult(shell: BackgroundShell, result: ToolResult): string {
	const body = result.modelContext ?? (result.kind === "ok" ? result.output : result.message);
	return `${backgroundShellHeader(shell, result)}\n${body}`;
}

/** Bind a completed shell collection result to its trusted in-process record before returning to the registry (#66). */
export function markCollectedShellResult(
	result: ToolResult,
	shell: BackgroundShell,
	storedResult: ToolResult,
): ToolResult {
	collectedShellRecords.set(result, {
		shell,
		storedResult,
		header: backgroundShellHeader(shell, storedResult),
		launchCapBytes: shellLaunchCaps.get(shell) ?? DEFAULT_SETTINGS.context.toolResultMaxBytes,
	});
	return result;
}

/** Read the trusted collected-shell record for a direct `monitor` return, before the registry clones it (#66). */
export function collectedShellRecord(result: ToolResult): CollectedShellRecord | undefined {
	return collectedShellRecords.get(result);
}

/** Read a fresh masked live-output snapshot for a running background shell, or null once settled or unavailable. */
export function backgroundShellLiveOutput(shell: BackgroundShell): BackgroundShellLiveOutput | null {
	if (shell.state !== "running") return null;
	const read = shellLiveOutputs.get(shell);
	if (read === undefined) return null;
	try {
		return read();
	} catch {
		return null;
	}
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
				...(input.operator !== undefined ? { operator: input.operator } : {}),
				startedAt: Date.now(),
				state: "running",
			};
			shellLaunchCaps.set(shell, resolvedLaunchCap(input.maxOutputBytes));
			if (input.readLiveOutput !== undefined) shellLiveOutputs.set(shell, input.readLiveOutput);
			shells.set(shell.id, shell);
			aborts.set(shell.id, input.abort);
			emit(shell, "started");
			return shell;
		},
		settleShell(id, result) {
			const shell = shells.get(id);
			if (shell === undefined || shell.state !== "running") return;
			aborts.delete(id);
			shellLiveOutputs.delete(shell);
			shell.state = "finished";
			shell.result = capShellResult(result, shellLaunchCaps.get(shell) ?? DEFAULT_SETTINGS.context.toolResultMaxBytes);
			emit(shell, "finished");
			wakeWaiters(id);
		},
		restoreLost({ id, sessionId, command }) {
			if (shells.has(id)) return;
			nextShell = Math.max(nextShell, Number(id.slice(BACKGROUND_SHELL_PREFIX.length)) + 1);
			const message =
				"bash: this conversation closed while the command ran, or before its result was read. Its output is lost and it reports nothing more; run it again if it is still needed.";
			const result: ToolResult = { kind: "error", message, details: { lost: true } };
			const shell: BackgroundShell = { id, sessionId, command, startedAt: Date.now(), state: "finished", result };
			shells.set(id, shell);
			emit(shell, "lost");
		},
		list(sessionId) {
			const all = [...shells.values()];
			return sessionId === undefined
				? all
				: all.filter((shell) => shell.sessionId === sessionId && shell.operator !== "private");
		},
		views(sessionId) {
			return [...shells.values()]
				.filter(
					(shell) =>
						shell.operator === undefined &&
						shell.state !== "collected" &&
						(sessionId === undefined || shell.sessionId === sessionId),
				)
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
			if (shell === undefined || shell.operator === "private") return Promise.resolve(null);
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
		stop(id, why) {
			const abort = aborts.get(id);
			abort?.(why);
			return abort !== undefined;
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
					shellLiveOutputs.delete(shell);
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
