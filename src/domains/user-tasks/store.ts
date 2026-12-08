// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PANCODE_PROJECT_DIR } from "../../core/artifact-paths.js";
import { canonicalProjectRoot } from "../../core/project-root.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import { atomicWrite } from "../../engine/session.js";
import { normalizeUserTaskAcceptance, type UserTaskAcceptance } from "./acceptance.js";

const USER_TASKS_FILE_VERSION = 1 as const;
export const USER_TASKS_RELATIVE_PATH = `${PANCODE_PROJECT_DIR}/user-tasks.json`;

export type UserTaskStatus = "open" | "handed" | "picked" | "blocked" | "done" | "dropped";

export interface UserTask {
	id: string;
	title: string;
	note?: string;
	acceptance?: UserTaskAcceptance;
	status: UserTaskStatus;
	blockedReason?: string;
	/** The completing session's done note from its linked board row: a claim, not a verification result. */
	evidence?: string;
	createdAt: string;
	updatedAt: string;
	handedSessionId?: string;
	boardTaskId?: string;
}

interface UserTasksFile {
	version: typeof USER_TASKS_FILE_VERSION;
	nextId: number;
	tasks: UserTask[];
}

interface UserTasksStoreDeps {
	cwd: string;
	now?: () => Date;
	exists?: (path: string) => boolean;
	read?: (path: string) => string;
	write?: (path: string, body: string) => void;
}

export interface UserTasksStore {
	readonly path: string;
	snapshot(): ReadonlyArray<UserTask>;
	get(id: string): UserTask | null;
	add(title: string, note?: string, acceptance?: UserTaskAcceptance): UserTask;
	setAcceptance(id: string, acceptance: UserTaskAcceptance): UserTask;
	hand(id: string, sessionId?: string): UserTask;
	edit(id: string, patch: UserTaskEdit): UserTask;
	reorder(id: string, placement: UserTaskPlacement): ReadonlyArray<UserTask>;
	block(id: string, reason: string): UserTask;
	unblock(id: string): UserTask;
	done(id: string): UserTask;
	drop(id: string): UserTask;
	recordPicked(id: string, sessionId: string, boardTaskId: string): UserTask;
	/**
	 * Pick an open or handed task for this session. On the freshly loaded file,
	 * under one lock, it refuses a missing task, any other status, or a task
	 * handed to another session before `pickBoard` (the board mutation) runs, and
	 * saves the pickup only when `pickBoard` returns the new board row id. A
	 * `null` from `pickBoard` leaves the inbox unchanged and returns `null`.
	 */
	recordPicked(id: string, sessionId: string, pickBoard: (task: UserTask) => string | null): UserTask | null;
	/**
	 * Record this session's block of a linked board row. On the freshly loaded
	 * file, under the same lock, it refuses a done or dropped task or one owned
	 * by another session before `blockBoard` runs, and saves the task as blocked
	 * with its reason only when `blockBoard` succeeds.
	 */
	recordBlocked(
		id: string,
		sessionId: string,
		boardTaskId: string,
		reason: string,
		blockBoard?: () => boolean,
	): UserTask;
	/**
	 * Record this session's completion of a linked board row. On the freshly
	 * loaded file, under the same lock, it refuses a dropped task or one owned by
	 * another session before `close` runs, and saves the task as done with the
	 * row's done note as its evidence only when `close` (the board mutation)
	 * succeeds. A task the operator already marked done runs `close` and is
	 * returned unchanged with `alreadyDone`.
	 */
	recordDone(
		id: string,
		sessionId: string,
		boardTaskId: string,
		evidence: string,
		close?: () => boolean,
	): UserTaskCompletion;
	reconcile(links: ReadonlyArray<UserTaskBoardLink>, sessionId: string): ReadonlyArray<UserTask>;
}

/** What `recordDone` left: the task, and whether the operator had already marked it done. */
export interface UserTaskCompletion {
	task: UserTask;
	alreadyDone: boolean;
}

export interface UserTaskBoardLink {
	userTaskId: string;
	boardTaskId: string;
	status: "pending" | "active" | "completed" | "blocked" | "cancelled";
}

/** An operator edit: an absent field is kept, `null` clears an optional one. */
export interface UserTaskEdit {
	title?: string;
	note?: string | null;
	acceptance?: UserTaskAcceptance | null;
}

/** Where `reorder` moves a task: next to another task, or to an end of the list. */
export type UserTaskPlacement = { before: string } | { after: string } | { position: "top" | "bottom" };

type UserTasksStoreErrorCode = "not_found" | "invalid_state" | "validation" | "io";

export class UserTasksStoreError extends Error {
	/** The freshly loaded task a refused change found, when there was one. */
	readonly task?: UserTask;

	constructor(
		readonly code: UserTasksStoreErrorCode,
		message: string,
		options?: ErrorOptions & { task?: UserTask },
	) {
		super(message, options);
		this.name = "UserTasksStoreError";
		if (options?.task) this.task = copyTask(options.task);
	}
}

const USER_TASK_STATUSES: ReadonlyArray<UserTaskStatus> = ["open", "handed", "picked", "blocked", "done", "dropped"];
const FILE_KEYS = new Set(["version", "nextId", "tasks"]);
const TASK_KEYS = new Set([
	"id",
	"title",
	"note",
	"acceptance",
	"status",
	"blockedReason",
	"evidence",
	"createdAt",
	"updatedAt",
	"handedSessionId",
	"boardTaskId",
]);

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	return Object.keys(value).every((key) => allowed.has(key));
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

function isUserTask(value: unknown): value is UserTask {
	if (!isRecord(value) || !hasOnlyKeys(value, TASK_KEYS)) return false;
	if (value.acceptance !== undefined) {
		try {
			normalizeUserTaskAcceptance(value.acceptance);
		} catch {
			return false;
		}
	}
	return (
		typeof value.id === "string" &&
		/^u[1-9]\d*$/.test(value.id) &&
		typeof value.title === "string" &&
		value.title.trim().length > 0 &&
		typeof value.status === "string" &&
		USER_TASK_STATUSES.includes(value.status as UserTaskStatus) &&
		typeof value.createdAt === "string" &&
		typeof value.updatedAt === "string" &&
		isOptionalString(value.note) &&
		isOptionalString(value.blockedReason) &&
		isOptionalString(value.evidence) &&
		isOptionalString(value.handedSessionId) &&
		isOptionalString(value.boardTaskId)
	);
}

function parseFile(body: string, path: string): UserTasksFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch (error) {
		throw new UserTasksStoreError("io", `user tasks file is corrupt JSON: ${path}`, { cause: error });
	}
	if (!isRecord(parsed) || !hasOnlyKeys(parsed, FILE_KEYS)) {
		throw new UserTasksStoreError("io", `user tasks file has an invalid top-level shape: ${path}`);
	}
	if (
		parsed.version !== USER_TASKS_FILE_VERSION ||
		!Number.isSafeInteger(parsed.nextId) ||
		(parsed.nextId as number) < 1 ||
		!Array.isArray(parsed.tasks) ||
		!parsed.tasks.every(isUserTask)
	) {
		throw new UserTasksStoreError("io", `user tasks file failed schema validation: ${path}`);
	}
	const ids = new Set<string>();
	let maxId = 0;
	for (const task of parsed.tasks) {
		if (ids.has(task.id))
			throw new UserTasksStoreError("io", `user tasks file contains duplicate id ${task.id}: ${path}`);
		ids.add(task.id);
		maxId = Math.max(maxId, Number(task.id.slice(1)));
	}
	if ((parsed.nextId as number) <= maxId) {
		throw new UserTasksStoreError("io", `user tasks file nextId would reuse an existing id: ${path}`);
	}
	return {
		version: USER_TASKS_FILE_VERSION,
		nextId: parsed.nextId as number,
		tasks: parsed.tasks.map(copyTask),
	};
}

function copyTask(task: UserTask): UserTask {
	return { ...task, ...(task.acceptance ? { acceptance: normalizeUserTaskAcceptance(task.acceptance) } : {}) };
}

function initialFile(): UserTasksFile {
	return { version: USER_TASKS_FILE_VERSION, nextId: 1, tasks: [] };
}

export function createUserTasksStore(deps: UserTasksStoreDeps): UserTasksStore {
	// The operator inbox is project-scoped, so subdirectories and vouched linked
	// git worktrees share the main checkout's file, matching claims and memory.
	const path = join(canonicalProjectRoot(deps.cwd), USER_TASKS_RELATIVE_PATH);
	const exists = deps.exists ?? existsSync;
	const read = deps.read ?? ((target: string) => readFileSync(target, "utf8"));
	const write = deps.write ?? ((target: string, body: string) => atomicWrite(target, body));
	const now = (): string => (deps.now?.() ?? new Date()).toISOString();
	// Injected I/O is an in-memory store with no other writer, so only real disk files take the lock.
	const onDisk = deps.exists === undefined && deps.read === undefined && deps.write === undefined;

	/**
	 * Run one read-check-write under the cross-process state-file lock, so a
	 * session's pickup or completion cannot overwrite a re-hand another process
	 * wrote between its read and its write. A project without a tasks file has
	 * nothing to change: a write that makes one (`add`) creates `.pancode/` for
	 * its lock, and any other change returns `absent()` without taking a lock or
	 * reading the disk, so a read-only `.pancode/` never sees a lockfile.
	 */
	const locked = <T>(fn: () => T, absent: (() => T) | "creates"): T => {
		if (!onDisk) return fn();
		if (absent !== "creates" && !existsSync(path)) return absent();
		let entered = false;
		try {
			return withStateFileLockSync(
				path,
				() => {
					entered = true;
					return fn();
				},
				{ note: "user tasks update" },
			);
		} catch (error) {
			if (entered || error instanceof UserTasksStoreError) throw error;
			throw new UserTasksStoreError("io", `could not lock user tasks file: ${path}`, { cause: error });
		}
	};

	const notFound = (id: string) => (): never => {
		throw new UserTasksStoreError("not_found", `operator task ${id} was not found`);
	};

	const load = (): UserTasksFile => {
		if (!exists(path)) return initialFile();
		try {
			return parseFile(read(path), path);
		} catch (error) {
			if (error instanceof UserTasksStoreError) throw error;
			throw new UserTasksStoreError("io", `could not read user tasks file: ${path}`, { cause: error });
		}
	};

	const save = (file: UserTasksFile): void => {
		try {
			write(path, `${JSON.stringify(file, null, 2)}\n`);
		} catch (error) {
			throw new UserTasksStoreError("io", `could not write user tasks file: ${path}`, { cause: error });
		}
	};

	const OPEN_STATUSES: ReadonlyArray<UserTaskStatus> = ["open", "handed", "picked", "blocked"];
	const PICKABLE_STATUSES: ReadonlyArray<UserTaskStatus> = ["open", "handed", "picked"];

	type StatusPatch = {
		handedSessionId?: string;
		clearHandedSessionId?: true;
		boardTaskId?: string;
		clearBoardTaskId?: true;
		blockedReason?: string;
	};

	const mutate = (
		id: string,
		allowed: ReadonlyArray<UserTaskStatus>,
		status: UserTaskStatus,
		patch?: StatusPatch,
		ownerSessionId?: string,
	): UserTask => locked(() => mutateUnlocked(id, allowed, status, patch, ownerSessionId), notFound(id));

	const mutateUnlocked = (
		id: string,
		allowed: ReadonlyArray<UserTaskStatus>,
		status: UserTaskStatus,
		patch?: StatusPatch,
		ownerSessionId?: string,
	): UserTask => {
		const file = load();
		const index = file.tasks.findIndex((task) => task.id === id);
		const current = file.tasks[index];
		if (!current) throw new UserTasksStoreError("not_found", `operator task ${id} was not found`);
		if (!allowed.includes(current.status)) {
			throw new UserTasksStoreError(
				"invalid_state",
				`operator task ${id} is ${current.status}; it cannot move to ${status}`,
			);
		}
		// Checked on the freshly loaded file, so a re-hand that lands between the
		// caller's own read and this write still wins over the stale session.
		if (ownerSessionId !== undefined && addressedElsewhere(current, ownerSessionId)) {
			throw new UserTasksStoreError(
				"invalid_state",
				`operator task ${id} is ${current.status} for session ${current.handedSessionId}, not ${ownerSessionId}`,
			);
		}
		const updated: UserTask = {
			...current,
			status,
			updatedAt: now(),
			...(patch?.handedSessionId !== undefined ? { handedSessionId: patch.handedSessionId } : {}),
			...(patch?.boardTaskId !== undefined ? { boardTaskId: patch.boardTaskId } : {}),
			...(patch?.blockedReason !== undefined ? { blockedReason: patch.blockedReason } : {}),
		};
		if (patch?.clearHandedSessionId) delete updated.handedSessionId;
		if (patch?.clearBoardTaskId) delete updated.boardTaskId;
		if (status !== "blocked") delete updated.blockedReason;
		file.tasks[index] = updated;
		save(file);
		return copyTask(updated);
	};

	const find = (file: UserTasksFile, id: string, role = "operator task"): number => {
		const index = file.tasks.findIndex((task) => task.id === id);
		if (index < 0) throw new UserTasksStoreError("not_found", `${role} ${id} was not found`);
		return index;
	};

	function recordDoneUnlocked(
		id: string,
		sessionId: string,
		boardTaskId: string,
		evidence: string,
		close: (() => boolean) | undefined,
	): UserTaskCompletion {
		const file = load();
		const index = find(file, id);
		const current = file.tasks[index] as UserTask;
		if (current.status === "dropped") {
			throw new UserTasksStoreError("invalid_state", `operator task ${id} is dropped; it cannot move to done`, {
				task: current,
			});
		}
		// The same owner guard as a pickup: a stale session never completes work re-handed elsewhere.
		if (addressedElsewhere(current, sessionId)) {
			throw new UserTasksStoreError(
				"invalid_state",
				`operator task ${id} is ${current.status} for session ${current.handedSessionId}, not ${sessionId}`,
				{ task: current },
			);
		}
		if (current.status === "done") {
			close?.();
			return { task: copyTask(current), alreadyDone: true };
		}
		if (close && !close()) return { task: copyTask(current), alreadyDone: false };
		const updated: UserTask = {
			...current,
			status: "done",
			updatedAt: now(),
			handedSessionId: sessionId,
			boardTaskId,
			...(evidence.length > 0 ? { evidence } : {}),
		};
		delete updated.blockedReason;
		file.tasks[index] = updated;
		save(file);
		return { task: copyTask(updated), alreadyDone: false };
	}

	function recordBlockedUnlocked(
		id: string,
		sessionId: string,
		boardTaskId: string,
		normalizedReason: string,
		blockBoard: (() => boolean) | undefined,
	): UserTask {
		const file = load();
		const index = find(file, id);
		const current = file.tasks[index] as UserTask;
		if (current.status === "done" || current.status === "dropped") {
			throw new UserTasksStoreError(
				"invalid_state",
				`operator task ${id} is ${current.status}; it cannot move to blocked`,
				{ task: current },
			);
		}
		if (addressedElsewhere(current, sessionId)) {
			throw new UserTasksStoreError(
				"invalid_state",
				`operator task ${id} is ${current.status} for session ${current.handedSessionId}, not ${sessionId}`,
				{ task: current },
			);
		}
		if (blockBoard && !blockBoard()) return copyTask(current);
		const updated: UserTask = {
			...current,
			status: "blocked",
			blockedReason: normalizedReason,
			updatedAt: now(),
			handedSessionId: sessionId,
			boardTaskId,
		};
		file.tasks[index] = updated;
		save(file);
		return copyTask(updated);
	}

	function unblockUnlocked(id: string): UserTask {
		const file = load();
		const index = find(file, id);
		const current = file.tasks[index] as UserTask;
		if (current.status !== "blocked") {
			throw new UserTasksStoreError(
				"invalid_state",
				`operator task ${id} is ${current.status}; only blocked tasks can be unblocked`,
			);
		}
		const status: UserTaskStatus =
			current.handedSessionId !== undefined && current.boardTaskId !== undefined
				? "picked"
				: current.handedSessionId !== undefined
					? "handed"
					: "open";
		const updated: UserTask = { ...current, status, updatedAt: now() };
		delete updated.blockedReason;
		file.tasks[index] = updated;
		save(file);
		return copyTask(updated);
	}

	function recordPickedUnlocked(
		id: string,
		sessionId: string,
		pickBoard: (task: UserTask) => string | null,
	): UserTask | null {
		const file = load();
		const index = find(file, id);
		const current = file.tasks[index] as UserTask;
		if (current.status !== "open" && current.status !== "handed") {
			throw new UserTasksStoreError("invalid_state", `operator task ${id} is ${current.status}; it cannot be picked`, {
				task: current,
			});
		}
		// Checked on the freshly loaded file before the board moves, so a re-hand
		// that lands after the caller's reconcile never leaves an orphan board row.
		if (addressedElsewhere(current, sessionId)) {
			throw new UserTasksStoreError(
				"invalid_state",
				`operator task ${id} is ${current.status} for session ${current.handedSessionId}, not ${sessionId}`,
				{ task: current },
			);
		}
		const boardTaskId = pickBoard(copyTask(current));
		if (boardTaskId === null) return null;
		const updated: UserTask = {
			...current,
			status: "picked",
			updatedAt: now(),
			handedSessionId: sessionId,
			boardTaskId,
		};
		file.tasks[index] = updated;
		save(file);
		return copyTask(updated);
	}

	function recordPicked(id: string, sessionId: string, boardTaskId: string): UserTask;
	function recordPicked(id: string, sessionId: string, pickBoard: (task: UserTask) => string | null): UserTask | null;
	function recordPicked(
		id: string,
		sessionId: string,
		board: string | ((task: UserTask) => string | null),
	): UserTask | null {
		if (typeof board === "string") {
			return mutate(id, PICKABLE_STATUSES, "picked", { handedSessionId: sessionId, boardTaskId: board }, sessionId);
		}
		return locked(() => recordPickedUnlocked(id, sessionId, board), notFound(id));
	}

	function addUnlocked(
		normalizedTitle: string,
		normalizedNote: string | undefined,
		normalizedAcceptance: UserTaskAcceptance | undefined,
	): UserTask {
		const file = load();
		const timestamp = now();
		const task: UserTask = {
			id: `u${file.nextId}`,
			title: normalizedTitle,
			...(normalizedNote ? { note: normalizedNote } : {}),
			...(normalizedAcceptance ? { acceptance: normalizedAcceptance } : {}),
			status: "open",
			createdAt: timestamp,
			updatedAt: timestamp,
		};
		file.nextId += 1;
		file.tasks.push(task);
		save(file);
		return copyTask(task);
	}

	function editUnlocked(id: string, patch: UserTaskEdit): UserTask {
		const file = load();
		const index = find(file, id);
		const current = file.tasks[index] as UserTask;
		if (!OPEN_STATUSES.includes(current.status)) {
			throw new UserTasksStoreError(
				"invalid_state",
				`operator task ${id} is ${current.status}; only open, handed, picked or blocked tasks can be edited`,
			);
		}
		const updated = applyEdit(current, patch);
		if (
			updated.title === current.title &&
			updated.note === current.note &&
			JSON.stringify(updated.acceptance) === JSON.stringify(current.acceptance)
		) {
			throw new UserTasksStoreError("validation", `edit changes nothing on operator task ${id}`);
		}
		updated.updatedAt = now();
		file.tasks[index] = updated;
		save(file);
		return copyTask(updated);
	}

	function reorderUnlocked(id: string, placement: UserTaskPlacement): ReadonlyArray<UserTask> {
		const file = load();
		const index = find(file, id);
		const anchor = "before" in placement ? placement.before : "after" in placement ? placement.after : undefined;
		if (anchor === id) throw new UserTasksStoreError("validation", `cannot move operator task ${id} relative to itself`);
		if (anchor !== undefined) find(file, anchor, "anchor operator task");
		const before = file.tasks.map((task) => task.id).join("\0");
		const [moved] = file.tasks.splice(index, 1) as [UserTask];
		const target =
			anchor === undefined
				? "position" in placement && placement.position === "top"
					? 0
					: file.tasks.length
				: find(file, anchor, "anchor operator task") + ("after" in placement ? 1 : 0);
		file.tasks.splice(target, 0, moved);
		// Order is display only: no task's updatedAt moves, and a no-op placement writes nothing.
		if (file.tasks.map((task) => task.id).join("\0") !== before) save(file);
		return file.tasks.map(copyTask);
	}

	/**
	 * Repair `file` in place from this session's board links; true when a task
	 * changed. Pure apart from the clock, so a caller can learn whether anything
	 * needs saving before it takes the lock.
	 */
	function applyReconcile(file: UserTasksFile, links: ReadonlyArray<UserTaskBoardLink>, sessionId: string): boolean {
		let changed = false;
		for (const [index, current] of file.tasks.entries()) {
			if (current.status === "done" || current.status === "dropped" || current.status === "blocked") continue;
			// A task re-handed to another session belongs to that session; a stale
			// board row in this one must not take it back.
			if (addressedElsewhere(current, sessionId)) continue;
			const candidates = links.filter((link) => link.userTaskId === current.id);
			const completed = candidates.find((link) => link.status === "completed");
			const open = candidates.find(
				(link) => link.status === "active" || link.status === "pending" || link.status === "blocked",
			);
			const link = completed ?? open;
			if (link) {
				const status = completed ? "done" : "picked";
				if (
					current.status !== status ||
					current.boardTaskId !== link.boardTaskId ||
					current.handedSessionId !== sessionId
				) {
					file.tasks[index] = {
						...current,
						status,
						boardTaskId: link.boardTaskId,
						handedSessionId: sessionId,
						updatedAt: now(),
					};
					changed = true;
				}
				continue;
			}
			// An empty link set is authoritative only for the session recorded as
			// owning this pickup. Reconciling session B must not release durable
			// work that session A still owns, or B can pick the same project task.
			if (current.status === "picked" && current.handedSessionId === sessionId) {
				const repaired: UserTask = { ...current, status: "handed", updatedAt: now() };
				delete repaired.boardTaskId;
				file.tasks[index] = repaired;
				changed = true;
			}
		}
		return changed;
	}

	return {
		path,
		snapshot(): ReadonlyArray<UserTask> {
			return load().tasks.map(copyTask);
		},
		get(id: string): UserTask | null {
			const task = load().tasks.find((candidate) => candidate.id === id);
			return task ? copyTask(task) : null;
		},
		add(title: string, note?: string, acceptance?: UserTaskAcceptance): UserTask {
			const normalizedAcceptance = acceptance === undefined ? undefined : normalizeAcceptance(acceptance);
			const normalizedTitle = title.trim();
			if (normalizedTitle.length === 0) throw new UserTasksStoreError("validation", "operator task title cannot be empty");
			const normalizedNote = note?.trim();
			return locked(() => addUnlocked(normalizedTitle, normalizedNote, normalizedAcceptance), "creates");
		},
		setAcceptance(id: string, acceptance: UserTaskAcceptance): UserTask {
			const normalized = normalizeAcceptance(acceptance);
			return locked(() => {
				const file = load();
				const task = file.tasks.find((item) => item.id === id);
				if (!task) throw new UserTasksStoreError("not_found", `operator task ${id} was not found`);
				task.acceptance = normalized;
				task.updatedAt = now();
				save(file);
				return copyTask(task);
			}, notFound(id));
		},
		hand(id: string, sessionId?: string): UserTask {
			// A picked task can be handed on: the hand drops the old board link, and the session that picked it is then
			// refused when it completes or blocks its stale row, so a session that went away no longer strands the task.
			return mutate(id, ["open", "handed", "picked"], "handed", {
				...(sessionId ? { handedSessionId: sessionId } : { clearHandedSessionId: true as const }),
				clearBoardTaskId: true,
			});
		},
		edit(id: string, patch: UserTaskEdit): UserTask {
			return locked(() => editUnlocked(id, patch), notFound(id));
		},
		reorder(id: string, placement: UserTaskPlacement): ReadonlyArray<UserTask> {
			return locked(() => reorderUnlocked(id, placement), notFound(id));
		},
		block(id: string, reason: string): UserTask {
			const normalized = reason.trim();
			if (normalized.length === 0) throw new UserTasksStoreError("validation", "blocked reason cannot be empty");
			return mutate(id, OPEN_STATUSES, "blocked", { blockedReason: normalized });
		},
		unblock(id: string): UserTask {
			return locked(() => unblockUnlocked(id), notFound(id));
		},
		done(id: string): UserTask {
			return mutate(id, OPEN_STATUSES, "done");
		},
		drop(id: string): UserTask {
			return mutate(id, OPEN_STATUSES, "dropped");
		},
		recordPicked,
		recordBlocked(
			id: string,
			sessionId: string,
			boardTaskId: string,
			reason: string,
			blockBoard?: () => boolean,
		): UserTask {
			const normalized = reason.trim();
			if (normalized.length === 0) throw new UserTasksStoreError("validation", "blocked reason cannot be empty");
			return locked(() => recordBlockedUnlocked(id, sessionId, boardTaskId, normalized, blockBoard), notFound(id));
		},
		recordDone(
			id: string,
			sessionId: string,
			boardTaskId: string,
			evidence: string,
			close?: () => boolean,
		): UserTaskCompletion {
			return locked(() => recordDoneUnlocked(id, sessionId, boardTaskId, evidence.trim(), close), notFound(id));
		},
		reconcile(links: ReadonlyArray<UserTaskBoardLink>, sessionId: string): ReadonlyArray<UserTask> {
			// A no-op reconcile is a read: it takes no lock, so a readable inbox in a
			// read-only `.pancode/` still lists. A real repair reloads and rechecks under the lock.
			if (!exists(path)) return [];
			const file = load();
			if (!applyReconcile(file, links, sessionId)) return file.tasks.map(copyTask);
			return locked(
				() => {
					const fresh = load();
					if (applyReconcile(fresh, links, sessionId)) save(fresh);
					return fresh.tasks.map(copyTask);
				},
				() => [],
			);
		},
	};
}

/** A handed, picked, or blocked task addressed to a session other than `sessionId`. */
function addressedElsewhere(task: UserTask, sessionId: string): boolean {
	return (
		(task.status === "handed" || task.status === "picked" || task.status === "blocked") &&
		task.handedSessionId !== undefined &&
		task.handedSessionId !== sessionId
	);
}

function applyEdit(current: UserTask, patch: UserTaskEdit): UserTask {
	const updated: UserTask = { ...current };
	if (patch.title !== undefined) {
		const title = patch.title.trim();
		if (title.length === 0) throw new UserTasksStoreError("validation", "operator task title cannot be empty");
		updated.title = title;
	}
	if (patch.note === null) delete updated.note;
	else if (patch.note !== undefined) {
		const note = patch.note.trim();
		if (note.length === 0)
			throw new UserTasksStoreError("validation", "operator task note cannot be empty; use --clear-note");
		updated.note = note;
	}
	if (patch.acceptance === null) delete updated.acceptance;
	else if (patch.acceptance !== undefined) updated.acceptance = normalizeAcceptance(patch.acceptance);
	return updated;
}

function normalizeAcceptance(raw: unknown): UserTaskAcceptance {
	try {
		return normalizeUserTaskAcceptance(raw);
	} catch (error) {
		throw new UserTasksStoreError("validation", error instanceof Error ? error.message : String(error), { cause: error });
	}
}
