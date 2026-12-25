// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Render-transaction hooks around pi-tui's two concrete renderers.
 *
 * pi-tui deliberately exposes `doRender`, overlay composition, and line
 * normalization as protected seams. PanCode uses those seams instead of
 * inferring frames from terminal writes: one `doRender()` is one frame, while
 * any number of terminal writes (including the regular renderer's IME cursor
 * write) can belong to that frame.
 */

import type { Terminal, TuiAltScreenOptions, TuiStopOptions } from "@earendil-works/pi-tui";
import { ApplicationInputTuiAltScreen, ApplicationInputTuiMainScreen } from "./application-input-tui.js";
import { hasCopyMark, type SelectedRow, selectedRowsText, stripCopyMarks } from "./selection-text.js";

export type TuiRenderPhase = "overlay" | "normalization" | "cursor";

export interface TuiRenderObserver {
	/** Optional fast-path used after a one-shot observer has delivered its frame. */
	isEnabled?(): boolean;
	beginFrame(fields: { mode: "regular" | "fullscreen"; columns: number; rows: number }): unknown;
	endFrame(frame: unknown): void;
	beginPhase(frame: unknown, phase: TuiRenderPhase): unknown;
	endPhase(frame: unknown, phase: TuiRenderPhase, phaseToken: unknown): void;
}

interface TuiRenderAdmission {
	readonly blocked: boolean;
	onWritable(listener: () => void): () => void;
}

class DeferredRenderAdmission {
	private pending = false;
	private force = false;
	private release: (() => void) | null = null;

	constructor(
		private readonly admission: TuiRenderAdmission | undefined,
		private readonly render: (force: boolean) => void,
	) {}

	request(force: boolean): boolean {
		if (!this.admission?.blocked) return false;
		this.pending = true;
		this.force ||= force;
		this.release ??= this.admission.onWritable(() => {
			this.release?.();
			this.release = null;
			if (!this.pending) return;
			const pendingForce = this.force;
			this.pending = false;
			this.force = false;
			this.render(pendingForce);
		});
		return true;
	}

	/** A direct/final render supersedes any older request held behind the gate. */
	settled(): void {
		this.pending = false;
		this.force = false;
		this.release?.();
		this.release = null;
	}
}

/** A width change within this long of the one before belongs to the same window-edge drag. */
const WIDTH_SETTLE_MS = 100;

/**
 * Coalesces a run of width changes into one re-wrap when it pauses.
 *
 * Resizing asks for a frame on every terminal width event, and a frame at a new width re-wraps the
 * whole transcript, about 150 ms at 19,000 rows, so dragging a window edge stuttered. The first
 * width change after a quiet spell still renders at once. A change within `WIDTH_SETTLE_MS` of the
 * one before starts or restarts one trailing render, and until it fires no frame paints at a width
 * the last frame did not have. A height-only change, a forced request and a direct `renderNow`
 * frame always paint.
 */
class WidthChangeCoalescer {
	private paintedColumns: number | undefined;
	private seenColumns: number | undefined;
	private lastChangeAt = Number.NEGATIVE_INFINITY;
	private trailing: ReturnType<typeof setTimeout> | undefined;
	/** Set by a forced request or a direct frame, which must paint whatever the width did. */
	bypass = false;

	constructor(private readonly render: () => void) {}

	/** Whether a frame at `columns` waits for the drag to pause. */
	defer(columns: number): boolean {
		if (this.paintedColumns === undefined || this.bypass) return false;
		if (columns !== this.seenColumns) {
			const now = Date.now();
			const midDrag = now - this.lastChangeAt < WIDTH_SETTLE_MS;
			this.seenColumns = columns;
			this.lastChangeAt = now;
			if (midDrag) {
				this.cancel();
				this.trailing = setTimeout(() => {
					this.trailing = undefined;
					this.render();
				}, WIDTH_SETTLE_MS);
				this.trailing.unref?.();
			}
		}
		return this.trailing !== undefined && columns !== this.paintedColumns;
	}

	painted(columns: number): void {
		this.paintedColumns = columns;
		this.seenColumns ??= columns;
		this.bypass = false;
	}

	cancel(): void {
		if (this.trailing === undefined) return;
		clearTimeout(this.trailing);
		this.trailing = undefined;
	}
}

export class InstrumentedTuiMainScreen extends ApplicationInputTuiMainScreen {
	constructor(
		terminal: Terminal,
		private readonly renderObserver: TuiRenderObserver,
		showHardwareCursor?: boolean,
		logDirectory?: string,
		renderAdmission?: TuiRenderAdmission,
	) {
		super(terminal, showHardwareCursor, logDirectory);
		this.deferredAdmission = new DeferredRenderAdmission(renderAdmission, (force) => super.requestRender(force));
		this.widthChanges = new WidthChangeCoalescer(() => this.requestRender());
	}

	override requestRender(force = false): void {
		if (force) this.widthChanges.bypass = true;
		if (!this.deferredAdmission.request(force)) super.requestRender(force);
	}

	protected override requestViewRender(): void {
		if (!this.deferredAdmission.request(false)) super.requestViewRender();
	}

	override renderNow(force = false): void {
		if (this.drawing) {
			this.requestRender(force);
			return;
		}
		this.widthChanges.bypass = true;
		this.directRender = true;
		try {
			super.renderNow(force);
		} finally {
			this.directRender = false;
		}
	}

	override stop(options?: TuiStopOptions): void {
		this.deferredAdmission.settled();
		this.widthChanges.cancel();
		this.invalidateFrameRows();
		super.stop(options);
	}

	protected override resetRenderState(): void {
		super.resetRenderState();
		this.invalidateFrameRows();
	}

	private invalidateFrameRows(): void {
		this.keptRoot = undefined;
	}

	/**
	 * A lone root needs no stacking, and pi-tui's `commitFrame` copies non-kept raw rows without aliasing the root's
	 * array. Skipping `Container.render` (`renderChildLines`) is also a correctness coupling with `RegularRoot`
	 * (`src/interactive/layout.ts`), which reuses and mutates its `out` array across frames (#428): calling
	 * `renderChildLines` would hit `sameLines(a === b)` and skip updates. Production mounts one root host for the
	 * screen's life (the shell's `mount()` and `DirectRootHost`); never add a second child.
	 */
	override render(width: number): readonly string[] {
		const only = this.children.length === 1 ? this.children[0] : undefined;
		return only === undefined ? super.render(width) : only.render(width);
	}

	/**
	 * A root that counts its renders and the leading rows each one left unchanged vouches for this frame's rows,
	 * when its last render before this frame's was the previous frame's (#428).
	 */
	protected override keptRenderedRows(_lines: readonly string[]): number {
		const only = this.children.length === 1 ? (this.children[0] as Partial<KeptRowsRoot>) : undefined;
		const renders = only?.renderCount;
		const kept =
			typeof renders === "number" && only === this.keptRoot && renders === this.keptRootRenders + 1
				? (only?.keptRowCount ?? 0)
				: 0;
		this.keptRoot = only;
		this.keptRootRenders = renders ?? -1;
		return kept;
	}

	protected override doRender(): void {
		if (!this.directRender && this.deferredAdmission.request(false)) return;
		this.deferredAdmission.settled();
		const columns = this.terminal.columns;
		if (this.widthChanges.defer(columns)) return;
		this.widthChanges.painted(columns);
		this.frameClock.runExternalFrame(() => {
			const redraws = this.fullRedraws;
			const observed = this.renderObserver.isEnabled?.() !== false;
			const frame = observed
				? this.renderObserver.beginFrame({ mode: this.mode, columns, rows: this.terminal.rows })
				: undefined;
			this.currentFrame = frame;
			this.afterCursor = false;
			this.drawing = true;
			try {
				super.doRender();
			} catch (error) {
				this.invalidateFrameRows();
				throw error;
			} finally {
				try {
					this.finishNormalization();
				} finally {
					if (redraws !== this.fullRedraws) this.invalidateFrameRows();
					this.drawing = false;
					this.currentFrame = undefined;
					if (observed) this.renderObserver.endFrame(frame);
				}
			}
		});
	}

	protected override compositeOverlays(lines: string[], termWidth: number, termHeight: number): string[] {
		this.finishNormalization();
		return this.measure("overlay", () => super.compositeOverlays(lines, termWidth, termHeight));
	}

	// Loop 1 of `TuiMainScreen.prepareFrame` normalizes every changed pure row before overlays and cursor extraction.
	// Wrapping each row in `measure()` would take two clock reads and a closure per row across a full redraw, so Loop 1
	// shares one normalization span that closes before `compositeOverlays` or `extractCursorPosition`. Loop 2 normalizes
	// only the bottom viewport after cursor extraction and times each row directly without allocating a closure.
	protected override prepareTextLine(line: string): string {
		const frame = this.currentFrame;
		if (frame === undefined) return super.prepareTextLine(line);
		if (!this.afterCursor) {
			if (!this.normalizationActive) {
				this.normalizationToken = this.renderObserver.beginPhase(frame, "normalization");
				this.normalizationActive = true;
			}
			return super.prepareTextLine(line);
		}
		const phaseToken = this.renderObserver.beginPhase(frame, "normalization");
		try {
			return super.prepareTextLine(line);
		} finally {
			this.renderObserver.endPhase(frame, "normalization", phaseToken);
		}
	}

	protected override extractCursorPosition(lines: string[], height: number): { row: number; col: number } | null {
		this.finishNormalization();
		try {
			return this.measure("cursor", () => super.extractCursorPosition(lines, height));
		} finally {
			this.afterCursor = true;
		}
	}

	private finishNormalization(): void {
		if (!this.normalizationActive) return;
		this.normalizationActive = false;
		const token = this.normalizationToken;
		this.normalizationToken = undefined;
		if (this.currentFrame !== undefined) this.renderObserver.endPhase(this.currentFrame, "normalization", token);
	}

	private measure<T>(phase: TuiRenderPhase, operation: () => T): T {
		if (this.renderObserver.isEnabled?.() === false) return operation();
		const frame = this.currentFrame;
		if (frame === undefined) return operation();
		const phaseToken = this.renderObserver.beginPhase(frame, phase);
		try {
			return operation();
		} finally {
			this.renderObserver.endPhase(frame, phase, phaseToken);
		}
	}

	private currentFrame: unknown | undefined;
	private normalizationActive = false;
	private normalizationToken: unknown;
	private afterCursor = false;
	private readonly deferredAdmission: DeferredRenderAdmission;
	private readonly widthChanges: WidthChangeCoalescer;
	private keptRoot: unknown;
	private keptRootRenders = -1;
	private directRender = false;
	/** A frame is being drawn. Its line buffers are shared, so `renderNow` from inside it asks for the next frame. */
	private drawing = false;
}

/**
 * Multiplexers can lag when every pointer movement is forwarded, so inside one the
 * fullscreen TUI keeps button-motion tracking: clicks, wheel, drags and selections.
 * pi-tui's own check, plus Herdr, which sets none of the variables it reads.
 */
export function multiplexed(env: NodeJS.ProcessEnv = process.env): boolean {
	const term = env.TERM?.toLowerCase() ?? "";
	return (
		env.TMUX !== undefined ||
		env.ZELLIJ !== undefined ||
		env.STY !== undefined ||
		env.HERDR_ENV !== undefined ||
		term.startsWith("tmux") ||
		term.startsWith("screen")
	);
}

/** A root component that knows how many leading rows of each render are the very strings of the render before. */
interface KeptRowsRoot {
	readonly renderCount: number;
	readonly keptRowCount: number;
}

export class InstrumentedTuiAltScreen extends ApplicationInputTuiAltScreen {
	private terminalSelectionUsers = 0;
	private readonly capturesMouse: boolean;

	/** pi-tui selects transcript text, but capturing overlays consume its mouse path.
	 * Let the terminal select the stable interview screen until it closes.
	 * Untracked on the alternate screen, alternate-scroll mode (DECSET 1007) sends
	 * the wheel as arrow keys that would move the interview's choice, and those
	 * arrive identical to real arrows, so the lease turns it off too. */
	useTerminalSelection(): () => void {
		if (!this.capturesMouse) return () => {};
		if (this.terminalSelectionUsers++ === 0)
			this.terminal.write("\x1b[?1007l\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l");
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (--this.terminalSelectionUsers !== 0) return;
			// Match the start's tracking mode; focus reporting was never disabled.
			// 1007 comes back on because it is the common terminal default and tracking
			// supersedes it until PanCode leaves the alternate screen.
			this.trackMouse();
		};
	}
	private trackMouse(): void {
		this.terminal.write(`\x1b[?1000h\x1b[?1002h${multiplexed() ? "" : "\x1b[?1003h"}\x1b[?1006h\x1b[?1007h`);
	}
	private currentFrame: unknown | undefined;
	private paintedColumns: number | undefined;

	constructor(
		terminal: Terminal,
		private readonly renderObserver: TuiRenderObserver,
		showHardwareCursor?: boolean,
		logDirectory?: string,
		options?: TuiAltScreenOptions,
		renderAdmission?: TuiRenderAdmission,
	) {
		super(terminal, showHardwareCursor, logDirectory, options);
		this.capturesMouse = options?.mouse ?? true;
		this.deferredAdmission = new DeferredRenderAdmission(renderAdmission, (force) => super.requestRender(force));
		this.widthChanges = new WidthChangeCoalescer(() => this.requestRender());
	}

	override requestRender(force = false): void {
		if (force) this.widthChanges.bypass = true;
		if (!this.deferredAdmission.request(force)) super.requestRender(force);
	}

	protected override requestViewRender(): void {
		if (!this.deferredAdmission.request(false)) super.requestViewRender();
	}

	override renderNow(force = false): void {
		if (this.drawing) {
			this.requestRender(force);
			return;
		}
		this.widthChanges.bypass = true;
		this.directRender = true;
		try {
			super.renderNow(force);
		} finally {
			this.directRender = false;
		}
	}

	override stop(options?: TuiStopOptions): void {
		this.deferredAdmission.settled();
		this.widthChanges.cancel();
		super.stop(options);
	}

	protected override beforeTerminalStart(): void {
		super.beforeTerminalStart();
		// pi-tui asks for every pointer movement unless it recognises the multiplexer; Herdr it does not.
		// Resetting any tracking mode turns mouse reporting off entirely, so button motion is asked for again.
		if (this.capturesMouse && multiplexed()) this.terminal.write("\x1b[?1003l\x1b[?1002h");
	}

	protected override afterTerminalStart(): void {
		super.afterTerminalStart();
		// The conhost of Windows keeps a mouse request from the terminal until stdin is raw, and pi-tui asks before that.
		if (process.platform === "win32" && this.capturesMouse) this.trackMouse();
	}

	protected override afterTerminalStop(options: TuiStopOptions): void {
		// The conhost of Windows dies, and the user's shell with it, when PanCode leaves the alternate screen after raw
		// mode has ended, which is pi-tui's order. Left in raw mode it lives.
		const { stdin } = process;
		const leaveRaw = process.platform === "win32" && stdin.isTTY && !stdin.isRaw;
		if (leaveRaw) stdin.setRawMode(true);
		super.afterTerminalStop(options);
		if (leaveRaw) stdin.setRawMode(false);
	}

	protected override doRender(): void {
		if (!this.directRender && this.deferredAdmission.request(false)) return;
		this.deferredAdmission.settled();
		// pi-tui keeps a selection as content row and column, and a new width re-wraps
		// every row, so the old selection would highlight text the operator never chose.
		// A height-only change moves no content row and keeps it.
		const columns = this.terminal.columns;
		if (this.widthChanges.defer(columns)) return;
		this.widthChanges.painted(columns);
		if (this.paintedColumns !== undefined && columns !== this.paintedColumns) this.resetTextSelection();
		this.paintedColumns = columns;
		this.frameClock.runExternalFrame(() => {
			const observed = this.renderObserver.isEnabled?.() !== false;
			const frame = observed
				? this.renderObserver.beginFrame({
						mode: this.mode,
						columns: this.terminal.columns,
						rows: this.terminal.rows,
					})
				: undefined;
			this.currentFrame = frame;
			this.drawing = true;
			try {
				super.doRender();
			} finally {
				this.drawing = false;
				this.currentFrame = undefined;
				if (observed) this.renderObserver.endFrame(frame);
			}
		});
	}

	protected override compositeOverlays(lines: string[], termWidth: number, termHeight: number): string[] {
		return this.measure("overlay", () => super.compositeOverlays(lines, termWidth, termHeight));
	}

	/** Copy marks (#453) are for selection only; the painted rows and the screen pi diffs against never hold them. */
	protected override applyLineResets(lines: string[]): string[] {
		return this.measure("normalization", () => {
			for (let row = 0; row < lines.length; row++) {
				const line = lines[row];
				if (line !== undefined && hasCopyMark(line)) lines[row] = stripCopyMarks(line);
			}
			return super.applyLineResets(lines);
		});
	}

	/** Fullscreen copy of a wrapped paragraph is one line without the glyph or gutter (#453). */
	protected override selectionText(rows: readonly SelectedRow[]): string {
		return selectedRowsText(rows);
	}

	protected override extractCursorPosition(lines: string[], height: number): { row: number; col: number } | null {
		return this.measure("cursor", () => super.extractCursorPosition(lines, height));
	}

	private measure<T>(phase: TuiRenderPhase, operation: () => T): T {
		if (this.renderObserver.isEnabled?.() === false) return operation();
		const frame = this.currentFrame;
		if (frame === undefined) return operation();
		const phaseToken = this.renderObserver.beginPhase(frame, phase);
		try {
			return operation();
		} finally {
			this.renderObserver.endPhase(frame, phase, phaseToken);
		}
	}

	private readonly deferredAdmission: DeferredRenderAdmission;
	private readonly widthChanges: WidthChangeCoalescer;
	private directRender = false;
	/** A frame is being drawn and commits its screen last, so `renderNow` from inside it asks for the next frame. */
	private drawing = false;
}
