// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The board dock: one pane to the right of PanCode's own that shows one board view at a time.
 *
 * PanCode runs the views and writes each document to a file; the pane process (`pancode board view`,
 * src/cli/board-view.ts) only draws them and cycles between them. It says which view it shows, and asks for a refresh
 * or a row one level down, through the dock tap file. A view loads when the pane first shows it, again on the refresh
 * key, and again after a turn that changed workspace files; a view the pane is not showing is only marked stale and
 * loads when the operator turns to it.
 *
 * The board shares the right-hand column with the workers dock: showing one parks the other (`yieldSlot`). Hiding
 * parks the pane with its state; only a close ends it. Which pane is the dock is read from the mux registry on every
 * call, because herdr renames a pane when it moves it between tabs.
 */

import { asciiOnly, colorDepth } from "../core/terminal-preferences.js";
import { type BoardViewSource, resolveBoardViewId } from "../core/views/board-source.js";
import type { BoardViewDocument } from "../core/views/board-view.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	BOARD_TAP_LINE_MAX,
	boardSelectionPath,
	boardTapPath,
	boardViewFileName,
	boardViewsDir,
	decodeBoardTap,
	writeBoardSelection,
	writeBoardViewFile,
} from "../domains/panes/board-files.js";
import type { MuxContract, MuxPaneOpenFailure, MuxPaneRecord } from "../domains/panes/index.js";
import type { PanesBoardController, PanesBoardResult } from "../domains/panes/operations.js";
import { boardViewerCommand } from "../domains/panes/viewer-command.js";
import { type TapFileWatcher, watchTapFile } from "../lib/panes/tap-file.js";

export interface BoardDockDeps {
	mux: MuxContract;
	getCwd: () => string;
	/** Read at each open so a `/settings` edit applies to the next pane. */
	getBoardRatio?: () => number;
	getSessionId: () => string | null;
	/** Every view the board offers now; read again on each open and on `reloadViews`. */
	sources: () => ReadonlyArray<BoardViewSource>;
	/** The workers dock leaves the shared column first; false when it would not. */
	yieldSlot?: () => Promise<boolean>;
	onVisibilityChange?: (visible: boolean) => void;
	log?: (message: string) => void;
	stateDir?: string;
}

interface ViewState {
	arg?: string;
	document?: BoardViewDocument;
	/** The load in flight, so a second request waits for it and then runs once more. */
	running: Promise<void> | null;
	again: boolean;
	stale: boolean;
}

export interface BoardDockController extends PanesBoardController {
	/** A turn wrote workspace files: rerun the shown view; mark the others stale. */
	turnChangedFiles(): void;
	/** The session's board facts were stored: rerun the shown view; mark the others stale. */
	factsStored(): void;
	/** A session started: read the source list again and tell the pane. */
	reloadViews(): void;
}

export function createBoardDockController(deps: BoardDockDeps): BoardDockController {
	const stateDir = deps.stateDir ?? pancodeStateDir();
	const selectionPath = boardSelectionPath(stateDir);
	const tapPath = boardTapPath(stateDir);
	const log = (error: unknown): void =>
		deps.log?.(`board dock: ${error instanceof Error ? error.message : String(error)}`);
	let disposed = false;
	let seq = 0;
	let sources: ReadonlyArray<BoardViewSource> = [];
	let shown: string | null = null;
	let dir = boardViewsDir(stateDir, deps.getSessionId());
	const states = new Map<string, ViewState>();
	const keyHandlers = new Set<(key: "hide" | "key") => void>();

	const record = (): MuxPaneRecord | null => deps.mux.list().find((entry) => entry.purpose === "board") ?? null;
	const visibility = (): "visible" | "hidden" | "closed" => {
		if (record() === null) return "closed";
		return deps.mux.dockVisibility("board") === "hidden" ? "hidden" : "visible";
	};
	const notifyVisibility = (): void => {
		if (!disposed) deps.onVisibilityChange?.(visibility() === "visible");
	};

	const stateFor = (id: string): ViewState => {
		let state = states.get(id);
		if (state === undefined) {
			state = { running: null, again: false, stale: true };
			states.set(id, state);
		}
		return state;
	};

	const writeView = (id: string, state: ViewState, loading: boolean): void => {
		try {
			writeBoardViewFile(dir, {
				viewId: id,
				...(state.arg !== undefined ? { arg: state.arg } : {}),
				...(loading ? { loading: true as const } : {}),
				...(state.document !== undefined ? { document: state.document } : {}),
			});
		} catch (error) {
			log(error);
		}
	};

	/** One write: the views, the session's document directory, and the view PanCode asks for (or none). */
	const writeSelection = (request: string | null): void => {
		const session = deps.getSessionId();
		const nextDir = boardViewsDir(stateDir, session);
		if (nextDir !== dir) {
			// Another session's documents are not this one's: start its views over.
			dir = nextDir;
			states.clear();
		}
		seq += 1;
		try {
			writeBoardSelection(selectionPath, {
				version: 1,
				seq,
				session: session ?? "",
				request,
				dir,
				views: sources.map((source) => ({ id: source.id, title: source.title, file: boardViewFileName(source.id) })),
			});
		} catch (error) {
			log(error);
		}
	};

	const load = (id: string): Promise<void> => {
		const source = sources.find((entry) => entry.id === id);
		if (source === undefined || disposed) return Promise.resolve();
		const state = stateFor(id);
		if (state.running !== null) {
			state.again = true;
			return state.running;
		}
		state.stale = false;
		writeView(id, state, true);
		const arg = state.arg;
		state.running = source
			.load(arg)
			.then((document) => {
				// A drill-down or back that landed meanwhile asks for another level; this result is not it.
				if (state.arg === arg) state.document = document;
			})
			.catch(log)
			.finally(() => {
				state.running = null;
				writeView(id, state, false);
				if (state.again) {
					state.again = false;
					void load(id);
				}
			});
		return state.running;
	};

	/** Reruns the shown view and marks the other loaded views stale. */
	const rerun = (): void => {
		if (disposed || record() === null) return;
		for (const source of sources) {
			if (source.id === shown) void load(source.id);
			else if (states.has(source.id)) stateFor(source.id).stale = true;
		}
	};

	let taps: TapFileWatcher | null = null;
	try {
		taps = watchTapFile(
			tapPath,
			(line) => {
				if (disposed) return;
				const tap = decodeBoardTap(line);
				if (tap === null) return;
				if (tap.kind === "hide" || tap.kind === "key") {
					for (const handler of keyHandlers) handler(tap.kind);
					return;
				}
				if (!sources.some((source) => source.id === tap.viewId)) return;
				const state = stateFor(tap.viewId);
				if (tap.kind === "show") {
					shown = tap.viewId;
					if (state.stale && state.running === null) void load(tap.viewId);
					return;
				}
				if (tap.kind === "open") {
					if (tap.arg === state.arg) return;
					if (tap.arg === undefined) delete state.arg;
					else state.arg = tap.arg;
					delete state.document;
				}
				void load(tap.viewId);
			},
			BOARD_TAP_LINE_MAX,
		);
	} catch (error) {
		// Without the tap file the pane cannot ask for loads; it shows what was written and PanCode's keys still work.
		log(error);
	}

	const adopt = async (): Promise<void> => {
		if (disposed || record() !== null) return;
		try {
			await deps.mux.adoptPane({ purpose: "board", label: "board", dock: "board" });
		} catch (error) {
			log(error);
		}
	};

	const openPane = async (openOpts?: {
		hidden?: boolean;
		share?: number;
	}): Promise<{ opened: true } | { reason: string }> => {
		let reason = "the pane host refused the board dock; check /panes before trying again";
		const ref = await deps.mux.openUtilityPane({
			argv: boardViewerCommand(selectionPath, { colorDepth: colorDepth(), tapPath }),
			cwd: deps.getCwd(),
			label: "board",
			name: "board",
			title: "pancode board",
			purpose: "board",
			dock: {
				slot: "board",
				...(openOpts?.share !== undefined
					? { share: openOpts.share }
					: deps.getBoardRatio
						? { share: deps.getBoardRatio() }
						: {}),
				...(openOpts?.hidden ? { hidden: true } : {}),
			},
			...(asciiOnly() ? { env: { PANCODE_ASCII: "1" } } : {}),
			onFailure: (failure: MuxPaneOpenFailure) => {
				// The same views stay one command away when the pane will not fit.
				reason = `cannot open the board dock: ${failure.message || "the pane host gave no reason"}. /view board shows the same views here`;
			},
		});
		return ref === null ? { reason } : { opened: true };
	};

	/** Calls touching the dock run one at a time, so a tool's show cannot race the key's hide. */
	let queue: Promise<unknown> = Promise.resolve();
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const run = queue.then(task, task);
		queue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	/** Into the layout on `request` (or wherever the pane was): open it, or show it from the parking tab. */
	const reveal = async (request: string | null): Promise<PanesBoardResult> => {
		if (disposed) return { status: "unavailable", reason: "the board dock is closed for this session" };
		sources = deps.sources();
		let target: string | null = null;
		if (request !== null) {
			target = resolveBoardViewId(sources, request);
			if (target === null) return { status: "not-found", view: request, views: sources.map((source) => source.id) };
		}
		if (record() === null) await adopt();
		const state = visibility();
		if (state === "visible") {
			writeSelection(target);
			return { status: "shown" };
		}
		if (deps.yieldSlot && !(await deps.yieldSlot()))
			return { status: "unavailable", reason: "the workers dock did not leave the right-hand column" };
		writeSelection(target);
		if (state === "hidden") {
			let reason: string | null = null;
			const ref = await deps.mux.showDock("board", {
				onFailure: (failure) => {
					reason = failure.message;
				},
			});
			if (ref === null)
				return {
					status: "unavailable",
					reason: `the board dock stayed hidden: ${reason ?? "the pane host refused"}. /view board shows the same views here`,
				};
			notifyVisibility();
			return { status: "shown" };
		}
		await deps.mux.unzoomSelf();
		// A new pane starts from fresh documents: what this host loaded for a closed pane may be hours old.
		for (const state of states.values()) state.stale = true;
		const opened = await openPane();
		if (!("opened" in opened)) return { status: "unavailable", reason: opened.reason };
		notifyVisibility();
		return { status: "opened" };
	};

	const hideNow = async (): Promise<boolean> => {
		const state = visibility();
		if (state !== "visible") return state === "hidden";
		const hidden = await deps.mux.hideDock("board");
		if (hidden) notifyVisibility();
		return hidden;
	};

	// Reclaim a surviving dock for inventory; never open or show one at startup.
	void adopt();

	return {
		ensureOpen(openOpts?: { hidden?: boolean; share?: number }): Promise<boolean> {
			return serial(async () => {
				if (disposed) return false;
				if (openOpts?.hidden) {
					sources = deps.sources();
					if (record() === null) await adopt();
					const existing = record();
					if (existing !== null) {
						if (visibility() === "visible" && !(await hideNow())) return false;
						if (openOpts.share !== undefined) await deps.mux.resizePane(existing.ref.paneId, openOpts.share);
						return true;
					}
					writeSelection(null);
					for (const state of states.values()) state.stale = true;
					const opened = await openPane({
						hidden: true,
						...(openOpts.share !== undefined ? { share: openOpts.share } : {}),
					});
					if (!("opened" in opened)) return false;
					notifyVisibility();
					return true;
				}
				const res = await reveal(null);
				if (res.status === "unavailable") return false;
				const existing = record();
				if (existing !== null && openOpts?.share !== undefined) {
					await deps.mux.resizePane(existing.ref.paneId, openOpts.share);
				}
				return true;
			});
		},
		toggle(): Promise<PanesBoardResult> {
			return serial(async () => {
				if (visibility() === "visible") {
					return (await hideNow())
						? { status: "hidden" }
						: { status: "unavailable", reason: "the board dock did not hide; check /panes before trying again" };
				}
				return reveal(null);
			});
		},
		show(viewId: string): Promise<PanesBoardResult> {
			return serial(() => reveal(viewId));
		},
		hide(): Promise<boolean> {
			return serial(hideNow);
		},
		close(): Promise<boolean> {
			return serial(async () => {
				const pane = record();
				if (pane === null) return false;
				const closed = await deps.mux.closePane(pane.ref.paneId);
				if (closed) notifyVisibility();
				return closed;
			});
		},
		visibility,
		views(): ReadonlyArray<{ id: string; title: string }> {
			return deps.sources().map((source) => ({ id: source.id, title: source.title }));
		},
		turnChangedFiles(): void {
			rerun();
		},
		factsStored(): void {
			// The dock can open before the session's first message creates the session; the core views read it now.
			if (!disposed && record() !== null) sources = deps.sources();
			rerun();
		},
		reloadViews(): void {
			if (disposed || record() === null) return;
			sources = deps.sources();
			writeSelection(null);
		},
		onDockKey(handler): () => void {
			keyHandlers.add(handler);
			return () => {
				keyHandlers.delete(handler);
			};
		},
		dispose(): void {
			disposed = true;
			taps?.stop();
			keyHandlers.clear();
		},
	};
}
