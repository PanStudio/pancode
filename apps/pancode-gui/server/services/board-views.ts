// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type FSWatcher, watch } from "node:fs";
import { basename, dirname } from "node:path";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import {
	BoardFigureList,
	BoardImage,
	type BoardImageQuery,
	BoardViewList,
	BoardViewLoaded,
	DatasetPreview,
} from "../../contracts/board-views.js";
import type { Supervisor } from "../acp/supervisor.js";
import type { WorkerHost } from "../worker/host.js";
import type { EventHub } from "./event-hub.js";
import { AppProblem } from "./problem.js";
import type { WorkspaceService } from "./workspaces.js";

/** How long a view's load in the reads worker may take before the read fails. */
const LOAD_BUDGET_MS = 35_000;
/** Sessions whose board facts file is watched at once; the least recently read one stops first. */
const WATCHED_SESSIONS = 16;
/** One store write is a write and a rename; windows hear of it once. */
const CHANGE_SETTLE_MS = 150;

function checked<S extends TSchema>(schema: S, value: unknown): Static<S> {
	if (!Value.Check(schema, value))
		throw new AppProblem("upstream_acp", "PanCode returned a board read this app cannot use.");
	return value;
}

/**
 * The board of a session this server holds, open or parked, read in the reads worker so a parked session's agent is
 * never woken for it. Reading a session's board also starts watching its board facts file, which the facts collector
 * rewrites after a turn has ended, so windows re-read the board when it lands instead of polling.
 */
export class BoardViewService {
	private readonly watchers = new Map<string, { watcher: FSWatcher; timer?: NodeJS.Timeout }>();
	private readonly watching = new Set<string>();
	/** Loads running now, by session, view and open word. */
	private readonly loading = new Map<string, Promise<BoardViewLoaded>>();
	private closed = false;
	constructor(
		private readonly supervisor: Supervisor,
		private readonly workspaces: WorkspaceService,
		private readonly reads: WorkerHost,
		private readonly hub: EventHub,
	) {}
	private async session(id: string): Promise<{ cwd: string; sessionId: string }> {
		const snapshot = this.supervisor.snapshot(id);
		const session = { cwd: await this.workspaces.cwd(snapshot.workspaceId), sessionId: id };
		void this.watch(session);
		return session;
	}
	async views(id: string): Promise<BoardViewList> {
		return checked(BoardViewList, await this.reads.call("board.views", await this.session(id)));
	}
	/** A second load of the same view while one runs joins it, so no client, a viewer included, stacks loads. */
	load(id: string, view: string, open?: string): Promise<BoardViewLoaded> {
		const key = JSON.stringify([id, view, open ?? null]);
		const running = this.loading.get(key);
		if (running) return running;
		const started = (async () => {
			const params = { ...(await this.session(id)), view, ...(open !== undefined ? { open } : {}) };
			return checked(BoardViewLoaded, await this.reads.call("board.load", params, { deadlineMs: LOAD_BUDGET_MS }));
		})().finally(() => this.loading.delete(key));
		this.loading.set(key, started);
		return started;
	}
	async figures(id: string): Promise<BoardFigureList> {
		return checked(BoardFigureList, await this.reads.call("board.figures", await this.session(id)));
	}
	async image(id: string, query: BoardImageQuery): Promise<BoardImage> {
		return checked(BoardImage, await this.reads.call("board.image", { ...(await this.session(id)), query }));
	}
	async dataset(id: string, word: string): Promise<DatasetPreview> {
		return checked(DatasetPreview, await this.reads.call("board.dataset", { ...(await this.session(id)), word }));
	}
	private async watch(session: { cwd: string; sessionId: string }): Promise<void> {
		if (this.closed) return;
		const id = session.sessionId;
		const held = this.watchers.get(id);
		if (held) {
			// Most recently read last, so the oldest watcher is the one dropped at the limit.
			this.watchers.delete(id);
			this.watchers.set(id, held);
			return;
		}
		if (this.watching.has(id)) return;
		this.watching.add(id);
		let file: string | null;
		try {
			file = await this.reads.call("board.store", session, { background: true });
		} catch {
			// A board that is not watched still reads on every turn's end; the next read tries again.
			return;
		} finally {
			this.watching.delete(id);
		}
		if (this.closed || file === null || this.watchers.has(id) || !this.supervisor.knows(id)) return;
		const name = basename(file);
		let watcher: FSWatcher;
		try {
			// The directory, not the file: the store is replaced by a rename, which ends a watch on the old file.
			watcher = watch(dirname(file), { persistent: false });
		} catch {
			// The session has no directory yet; its first turn makes one and the next read watches it.
			return;
		}
		const entry: { watcher: FSWatcher; timer?: NodeJS.Timeout } = { watcher };
		watcher.on("change", (_event, changed) => {
			if (changed !== null && String(changed) !== name) return;
			clearTimeout(entry.timer);
			entry.timer = setTimeout(() => {
				if (!this.supervisor.knows(id)) return this.unwatch(id);
				this.hub.publish({ type: "board.changed", payload: { resource: id } });
			}, CHANGE_SETTLE_MS);
			entry.timer.unref();
		});
		// A removed session directory ends the watch; a later read starts another.
		watcher.on("error", () => this.unwatch(id));
		this.watchers.set(id, entry);
		for (const oldest of this.watchers.keys()) {
			if (this.watchers.size <= WATCHED_SESSIONS) break;
			this.unwatch(oldest);
		}
	}
	private unwatch(id: string): void {
		const entry = this.watchers.get(id);
		if (!entry) return;
		clearTimeout(entry.timer);
		entry.watcher.close();
		this.watchers.delete(id);
	}
	close(): void {
		this.closed = true;
		for (const id of [...this.watchers.keys()]) this.unwatch(id);
	}
}
