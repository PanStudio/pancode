// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Restricted remote-tab lane implementation behind `TerminalHost`.
 *
 * Scoped strictly to creator-owned opaque handles in the live generation (no global window discovery, titles, tags,
 * or process IDs). Permits only fixed `panos` launches, owned same-host splits, detach-only close, and authorized
 * send (without local PTY injection). Stages same-host children only through the existing one-use `PANCODE_MAIL_LAUNCH`
 * and check-in path; refuses cross-host task mail.
 */

import { isSafeId } from "../core/safe-id.js";
import type { LaunchFirst } from "../domains/agentives/mail-ops.js";
import type { PantermControlErrorKind, PantermSurfaceKind } from "../lib/panterm/control-types.js";
import { isValidRemoteLaneSendText } from "../lib/panterm/remote-lane-protocol.js";
import {
	TERMINAL_SELF,
	TERMINAL_TASK_MAX,
	type TerminalEntry,
	type TerminalSnapshot,
	terminalNameProblem,
} from "../tools/terminal-registry.js";
import type { RemoteLaneClient } from "./remote-lane-client.js";
import type {
	TerminalBinding,
	TerminalFailure,
	TerminalOpened,
	TerminalOpenPlan,
	TerminalResult,
} from "./terminal-host.js";

interface RemoteOwnedSurface {
	readonly handle: string;
	readonly name: string;
	readonly kind: PantermSurfaceKind;
	readonly tabId: string;
	readonly destination: string;
	readonly cwd: string;
}

export interface RemoteLaneHostDeps {
	readonly binding: TerminalBinding;
	readonly lane: RemoteLaneClient;
	readonly sessionId: () => string | null;
	readonly buildTaskMail: (task: string, sessionId: string) => Promise<{ first: LaunchFirst; taskId: string }>;
	readonly launchCheckInMs: number;
	readonly disposeSignal: AbortSignal;
	readonly notifyChange: () => void;
}

export interface RemoteLaneHostAdapter {
	snapshot(): TerminalSnapshot;
	open(plan: TerminalOpenPlan, signal?: AbortSignal): Promise<TerminalResult<TerminalOpened>>;
	close(entry: TerminalEntry): Promise<TerminalResult>;
	closeOwned(): Promise<TerminalResult<{ closed: string[]; failed: Array<{ name: string; error: string }> }>>;
	send(entry: TerminalEntry, text: string): Promise<TerminalResult>;
	dispose(): void;
}

const REMOTE_SELF_ENTRY: TerminalEntry = {
	name: TERMINAL_SELF,
	kind: "pane",
	id: TERMINAL_SELF,
	tabId: TERMINAL_SELF,
	paneId: TERMINAL_SELF,
	tabName: null,
	owned: false,
	self: true,
	hasForeignPanes: false,
	launch: null,
	openedHere: false,
	ownerSession: null,
	title: "",
	cwd: "",
	focused: true,
	remoteLane: true,
};

function failure(kind: PantermControlErrorKind, error: string): TerminalFailure {
	return { ok: false, kind, error };
}

function toEntry(item: RemoteOwnedSurface): TerminalEntry {
	return {
		name: item.name,
		kind: item.kind,
		id: item.handle,
		tabId: item.tabId,
		paneId: item.handle,
		tabName: null,
		owned: true,
		self: false,
		hasForeignPanes: false,
		launch: "panos",
		openedHere: true,
		ownerSession: null,
		title: "",
		cwd: item.cwd,
		focused: false,
		remoteLane: true,
	};
}

export function createRemoteLaneHostAdapter(deps: RemoteLaneHostDeps): RemoteLaneHostAdapter {
	const ownedByHandle = new Map<string, RemoteOwnedSurface>();
	let disposed = false;

	const stopInvalidate = deps.lane.onInvalidate(() => {
		if (ownedByHandle.size === 0) return;
		ownedByHandle.clear();
		deps.notifyChange();
	});

	const snapshot = (): TerminalSnapshot => {
		const entries: TerminalEntry[] = [REMOTE_SELF_ENTRY];
		for (const item of ownedByHandle.values()) entries.push(toEntry(item));
		const byName = new Map(entries.map((item) => [item.name.toLowerCase(), item]));
		return {
			entries,
			owned: ownedByHandle.size,
			find: (name) => byName.get(name.trim().toLowerCase()),
			remoteLane: true,
		};
	};

	const close = async (entry: TerminalEntry): Promise<TerminalResult> => {
		const target = ownedByHandle.get(entry.id);
		if (target === undefined) {
			return failure("refused", `'${entry.name}' is not an active surface owned by this remote lane generation`);
		}
		const reply = await deps.lane.request({ op: "close", handle: target.handle });
		if (!reply.ok) return reply;
		if (reply.outcome !== "allowed") {
			return failure(reply.outcome === "denied" ? "refused" : "failed", reply.value || "detach refused");
		}
		ownedByHandle.delete(target.handle);
		deps.notifyChange();
		return { ok: true };
	};

	return {
		snapshot,
		async open(plan, signal): Promise<TerminalResult<TerminalOpened>> {
			if (disposed) return failure("unavailable", "the session this terminal host served has ended");
			if (signal?.aborted) return failure("failed", "aborted before opening surface");
			if (plan.kind !== "panos") {
				return failure("refused", "remote tab lane allows only fixed kind=panos launches");
			}
			if (plan.args !== undefined && plan.args.length > 0) {
				return failure("refused", "remote tab lane allows only fixed PanCode launches without custom arguments");
			}
			if (plan.where === "float" || plan.hidden)
				return failure("refused", "remote tab lane requires a visible tab or split");
			if (plan.ratio !== undefined) {
				return failure("refused", "remote tab lane splits do not accept ratio");
			}
			const sessionId = deps.sessionId();
			if (sessionId === null || !isSafeId(sessionId)) {
				return failure("refused", "this PanCode has no addressable session yet, so nothing it opened could be owned");
			}
			const nameProblem = terminalNameProblem(plan.name);
			if (nameProblem !== null) return failure("refused", nameProblem);
			if (snapshot().find(plan.name) !== undefined) {
				return failure("refused", `'${plan.name}' already names a surface; choose another name`);
			}

			const destination = plan.destination?.trim() ?? "";
			const isSplit = plan.where !== "tab";
			let splitTargetHandle = "";
			if (isSplit) {
				if (destination.length > 0) {
					return failure("refused", "remote tab lane splits must stay on the originating host");
				}
				if (plan.nearId !== undefined && plan.nearId !== TERMINAL_SELF) {
					const target = ownedByHandle.get(plan.nearId);
					if (target === undefined || target.destination.length > 0) {
						return failure("refused", "remote tab lane splits require self or an owned same-host handle");
					}
					splitTargetHandle = target.handle;
				}
			}

			const taskText = plan.task?.trim();
			const task = taskText !== undefined && taskText.length > 0 ? taskText : undefined;
			if (task !== undefined && task.length > TERMINAL_TASK_MAX) {
				return failure("refused", `task is over ${TERMINAL_TASK_MAX} characters; put the detail in a file and name it`);
			}
			if (destination.length > 0 && task !== undefined) {
				return failure("refused", "cross-host task mail is not supported; open without task");
			}

			let ticket = "";
			let taskId: string | undefined;
			let launchToken: string | undefined;
			let note: string | undefined;
			if (destination.length === 0) {
				if (deps.binding.stageLaunch === null) {
					if (task !== undefined) {
						return failure(
							"unavailable",
							"this PanCode build carries no cross-session mail, so a new session could not receive its task; open it without task",
						);
					}
					note = "this build carries no cross-session mail, so the new session does not know who opened it";
				} else {
					let mail: { first: LaunchFirst; taskId: string } | undefined;
					if (task !== undefined) {
						try {
							mail = await deps.buildTaskMail(task, sessionId);
						} catch (error) {
							return failure("refused", error instanceof Error ? error.message : String(error));
						}
					}
					const staged = await deps.binding.stageLaunch(sessionId, mail?.first);
					if (!staged.ok) return failure("failed", `the session launch could not be staged: ${staged.error}`);
					ticket = staged.launch.token;
					launchToken = staged.launch.token;
					taskId = mail?.taskId;
				}
			}

			const reply = await deps.lane.request(
				isSplit
					? {
							op: "split",
							handle: splitTargetHandle,
							direction: plan.where as "right" | "down",
							cwd: plan.cwd,
							ticket,
						}
					: {
							op: "open",
							destination,
							cwd: plan.cwd,
							ticket,
						},
				signal !== undefined ? { signal } : {},
			);
			if (!reply.ok) return reply;
			if (reply.outcome !== "opened") {
				return failure(reply.outcome === "denied" ? "refused" : "failed", reply.value || "remote lane open refused");
			}
			const handle = reply.value;
			const record: RemoteOwnedSurface = {
				handle,
				name: plan.name,
				kind: isSplit ? "pane" : "tab",
				tabId: isSplit ? splitTargetHandle || TERMINAL_SELF : handle,
				destination,
				cwd: plan.cwd,
			};
			ownedByHandle.set(handle, record);
			deps.notifyChange();

			let session: string | undefined;
			if (launchToken !== undefined && deps.binding.awaitLaunch !== undefined) {
				const waitAbort = new AbortController();
				const onAbort = (): void => waitAbort.abort();
				if (disposed || signal?.aborted === true) waitAbort.abort();
				else {
					deps.disposeSignal.addEventListener("abort", onAbort, { once: true });
					signal?.addEventListener("abort", onAbort, { once: true });
				}
				let child: string | null = null;
				try {
					child = await deps.binding.awaitLaunch(sessionId, launchToken, deps.launchCheckInMs, waitAbort.signal);
				} catch {
					// Failing to observe check-in never turns an opened surface into a failed launch.
					child = null;
				} finally {
					deps.disposeSignal.removeEventListener("abort", onAbort);
					signal?.removeEventListener("abort", onAbort);
				}
				if (disposed) return failure("unavailable", "the session this terminal host served has ended");
				if (child !== null) session = child;
				else if (signal?.aborted) {
					note = "stopped waiting for the new session to check in; the agents list action shows it as a child once it does";
				} else {
					note = `the new session has not checked in after ${deps.launchCheckInMs / 1000} s; the agents list action shows it as a child once it does`;
				}
			}

			return {
				ok: true,
				entry: toEntry(record),
				...(taskId !== undefined ? { taskId } : {}),
				...(session !== undefined ? { session } : {}),
				...(note !== undefined ? { note } : {}),
			};
		},
		close,
		async closeOwned() {
			const closed: string[] = [];
			const failed: Array<{ name: string; error: string }> = [];
			for (const item of [...ownedByHandle.values()]) {
				const result = await close(toEntry(item));
				if (result.ok) closed.push(item.name);
				else failed.push({ name: item.name, error: result.error });
			}
			return { ok: true, closed, failed };
		},
		async send(entry, text): Promise<TerminalResult> {
			const target = ownedByHandle.get(entry.id);
			if (target === undefined) {
				return failure("refused", `'${entry.name}' is not an active surface owned by this remote lane generation`);
			}
			if (!isValidRemoteLaneSendText(text)) {
				return failure("refused", "remote send requires non-empty plain text without control characters within 200 chars");
			}
			const reply = await deps.lane.request({ op: "send", handle: target.handle, text });
			if (!reply.ok) return reply;
			if (reply.outcome !== "allowed") {
				return failure(reply.outcome === "denied" ? "refused" : "failed", reply.value || "remote send refused");
			}
			return { ok: true };
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			stopInvalidate();
			ownedByHandle.clear();
			deps.lane.dispose();
		},
	};
}
