// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The live operator inbox: one watcher per interactive process over
 * `.pancode/user-tasks.json`, so a task another terminal adds or hands reaches
 * this session without a keypress. The directory is watched rather than the
 * file, because an atomic write replaces the file's inode; a slow poll of the
 * file's identity backs the watcher on filesystems that deliver no events and
 * attaches it once a missing `.pancode/` appears.
 */
import { type FSWatcher, statSync, watch } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { UserTask } from "./store.js";

/** Backstop for filesystems that deliver no change events; the watcher is the fast path. */
const INBOX_POLL_MS = 250;

export interface UserTasksInboxWatcher {
	/** The last snapshot that read cleanly; never touches the file. */
	current(): ReadonlyArray<UserTask>;
	subscribe(listener: (tasks: ReadonlyArray<UserTask>) => void): () => void;
	dispose(): void;
}

interface WatchUserTasksInboxDeps {
	/** The inbox file, `UserTasksStore.path`. */
	path: string;
	/** The store's snapshot; an absent file reads as no tasks. */
	read: () => ReadonlyArray<UserTask>;
	log?: (text: string) => void;
}

/** Open work, or work handed to this session or to no session; never another session's handed or picked work. */
export function waitingOperatorTasks(tasks: ReadonlyArray<UserTask>, sessionId: string | null): UserTask[] {
	return tasks.filter(
		(task) =>
			task.status === "open" ||
			(task.status === "handed" && (task.handedSessionId === undefined || task.handedSessionId === sessionId)),
	);
}

/** Every field a reader shows, in file order, so a reorder is a change too. */
function inboxKey(tasks: ReadonlyArray<UserTask>): string {
	return tasks
		.map((task) =>
			[
				task.id,
				task.status,
				task.blockedReason ?? "",
				task.updatedAt,
				task.handedSessionId ?? "",
				task.boardTaskId ?? "",
				task.title,
				task.note ?? "",
				task.acceptance ? JSON.stringify(task.acceptance) : "",
			].join("\0"),
		)
		.join("\n");
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function signatureOf(stats: { ino: number; size: number; mtimeMs: number }): string {
	return `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
}

export function watchUserTasksInbox(deps: WatchUserTasksInboxDeps): UserTasksInboxWatcher {
	const log = deps.log ?? ((): void => undefined);
	const dir = dirname(deps.path);
	const name = basename(deps.path);
	const listeners = new Set<(tasks: ReadonlyArray<UserTask>) => void>();
	let disposed = false;
	let watcher: FSWatcher | null = null;
	/** The inode of the `.pancode/` the watcher listens on; a replaced directory has a new one. */
	let watchedDirIno: number | null = null;
	let scheduled = false;
	let polling = false;
	let tasks: ReadonlyArray<UserTask> = [];
	let key = inboxKey(tasks);
	let signature = "absent";

	const safeRead = (): ReadonlyArray<UserTask> | null => {
		try {
			return deps.read();
		} catch (error) {
			// A corrupt or half-written external write keeps the last good snapshot.
			log(`operator inbox read failed: ${errorText(error)}`);
			return null;
		}
	};

	const fileSignature = (): string => {
		try {
			return signatureOf(statSync(deps.path));
		} catch {
			// No inbox file yet.
			return "absent";
		}
	};

	const dirIno = (): number | null => {
		try {
			return statSync(dir).ino;
		} catch {
			return null;
		}
	};

	const refresh = (): void => {
		if (disposed) return;
		const next = safeRead();
		if (next === null) return;
		const nextKey = inboxKey(next);
		if (nextKey === key) return;
		tasks = next;
		key = nextKey;
		for (const listener of [...listeners]) {
			try {
				listener(tasks);
			} catch (error) {
				log(`operator inbox listener failed: ${errorText(error)}`);
			}
		}
	};

	const schedule = (): void => {
		if (scheduled || disposed) return;
		scheduled = true;
		setImmediate(() => {
			scheduled = false;
			refresh();
		});
	};

	const detach = (): void => {
		watcher?.close();
		watcher = null;
		watchedDirIno = null;
	};

	const attach = (): void => {
		if (watcher !== null || disposed) return;
		const ino = dirIno();
		// `.pancode/` does not exist yet; the poll attaches once it does.
		if (ino === null) return;
		try {
			const next = watch(dir, { persistent: false }, (_event, file) => {
				if (file === null || String(file).startsWith(name)) schedule();
			});
			next.on("error", detach);
			watcher = next;
			watchedDirIno = ino;
		} catch {
			// The directory went away between the stat and the watch; the poll retries.
		}
	};

	const poll = (): void => {
		if (disposed || polling) return;
		polling = true;
		// A removed or replaced `.pancode/` leaves a watcher on a dead inode; drop it and watch the directory now there.
		if (watcher !== null && dirIno() !== watchedDirIno) detach();
		if (watcher === null) attach();
		void stat(deps.path)
			.then(
				(stats) => signatureOf(stats),
				(error: unknown) => {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
					throw error;
				},
			)
			.then(
				(next) => {
					if (disposed || next === signature) return;
					signature = next;
					refresh();
				},
				(error: unknown) => log(`operator inbox poll failed: ${errorText(error)}`),
			)
			.finally(() => {
				polling = false;
			});
	};

	// Watch first, then take the signature before the read: a write after either is seen by an event or by the poll.
	attach();
	signature = fileSignature();
	tasks = safeRead() ?? [];
	key = inboxKey(tasks);
	if (fileSignature() !== signature) schedule();
	const interval = setInterval(poll, INBOX_POLL_MS);
	interval.unref?.();

	return {
		current: () => tasks,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			clearInterval(interval);
			detach();
			listeners.clear();
		},
	};
}
