// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { performance } from "node:perf_hooks";
import type { JobRecord } from "../core/job-types.js";
import { tierPolicy, tierRevision } from "../core/presentation-tier.js";
import { asciiOnly } from "../core/terminal-preferences.js";
import {
	type ApplicationInputTui,
	copyMark,
	Editor,
	getKeybindings,
	leadingCopyMark,
	stripTerminalSequences,
	type TUI,
	TuiMainScreen,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../engine/tui.js";
import type * as LatestRail from "./composer-latest.js";
import {
	type DockEntry,
	type DockSpringController,
	decisionRows,
	dockAdaptiveRows,
	dockBodyRows,
	dockCanvasRows,
	dockFooterRows,
	dockGrowthRows,
	dockSpringFor,
	dockTop,
	MAX_DRAFT_ROWS,
	MIN_EDITOR_ROWS,
} from "./dock.js";
import { guardPastedEditorOperator, remapPastedBangOffsets, unguardPastedEditorOperator } from "./editor-bash.js";
import type { SuggestionEngine } from "./editor-completion.js";
import {
	cursorAwaitsSlashArgument,
	cursorEndsDirectoryPath,
	KILL_ACTIONS,
	SUGGESTION_MAX_LIST_ROWS,
	SUGGESTION_MIN_LIST_ROWS,
	SUGGESTION_PANEL_ROWS,
} from "./editor-completion.js";
import { type EditorRailMotion, type EditorRailState, renderEditorRail } from "./editor-rails.js";
import { parseEditorSteerMention, steerDraftToken } from "./editor-steer.js";
import { type FileView, lastFileViewTop, loadFileView, renderFileView } from "./file-viewer.js";
import { MOTION_BASE_MS, MOTION_SWEEP_MS, motionClockFor, tuiMotionAllowed } from "./motion.js";
import { centeredWindow, fitHintEntries, type HintEntry } from "./overlay-frame.js";
import type { EditorChrome, EditorSuggestionChrome, RuleUnit } from "./pancode-editor-model.js";
import {
	APPROVAL_DRAFT_ROWS,
	canFitGhostSuggestion,
	composerMode,
	confirmRailHint,
	emptyPromptFor,
	FAKE_CURSOR_START,
	OVERLAY_RULE_BARE,
	OVERLAY_RULE_CHROME,
	renderEmptyPrompt,
	renderGhostSuggestion,
	SHELL_RAIL_FORMS,
	SHELL_RAIL_LEARNED_FORMS,
} from "./pancode-editor-model.js";
import {
	type EditorMouseClipboardHooks,
	EditorMouseController,
	type EditorSelectionBridge,
} from "./pancode-editor-mouse.js";
import { loopFireBoundaryToken, loopRailCacheKey, renderLoopRailChip } from "./renderers/loop-rail.js";
import type { SlashCompletionItem } from "./slash-autocomplete.js";
import type { PancodeTheme, PancodeToken } from "./theme/index.js";
import {
	editorTheme,
	fitPathLabel,
	GLYPH,
	hasTruecolorMotionPalette,
	padAnsi,
	pancodeTheme,
	rule,
} from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";
import { createComposerSurfacePainter } from "./theme/yolo-surface.js";

/** Fewest rows the `@` viewer takes before the list gives up rows to it. */
const FILE_VIEW_MIN_ROWS = 6;
/** Cells a cut title keeps beside `waiting for you`; with fewer the cue goes instead. */
const CUED_TITLE_MIN = 10;

function sanitizeDictationText(text: string): string {
	// Strip terminal escape sequences and ASCII control bytes before rail painting or composer insertion.
	let out = "";
	for (const ch of stripTerminalSequences(text)) {
		const code = ch.charCodeAt(0);
		out += code < 0x20 || code === 0x7f ? " " : ch;
	}
	return out.replace(/\s+/gu, " ").trim();
}

/** Loaded after boot: the first frame follows the live edge and never draws the marker. */
let latestRail: typeof LatestRail | undefined;

export class PancodeEditor extends Editor {
	private pastedBangOffsets = new Set<number>();
	private pasteExpansion: { revision: number; visible: string; text: string } | null = null;
	private pasteExpansionEpoch = 0;
	private bracketedPasteActive = false;
	private revision = 0;
	private renderedSkinEpoch = skinEpoch();
	private readonly surfacePainters = new Map<string, (line: string) => string>();
	private showLatest = false;
	private dockLatest: "top" | "bottom" | null = null;
	private renderedTopHidden = 0;
	private renderedBottomHidden = 0;
	private topBorderCache: { key: string; line: string; latest: boolean } | null = null;
	private bottomBorderCache: { key: string; line: string } | null = null;
	private surfaceCache: { key: string; lines: string[] } | null = null;
	private renderedGhostVisible = false;
	private suggestionChrome: EditorSuggestionChrome | null = null;
	private lastRenderWidth: number | null = null;
	private suppressDraftMutationNotify = false;
	/** Right opened the `@` viewer; it stays open while the list does and shows whichever file row is selected. */
	private fileViewOpen = false;
	/** The file the viewer last read, how far it has scrolled, and the body rows it drew. */
	private fileView: { file: FileView; label: string; top: number; rows: number } | null = null;
	private autocompleteRowMap: number[] | null = null;
	private paintedList: { list: SuggestionEngine["autocompleteList"]; start: number } | null = null;
	/** The line a suggestion list was built for, stamped when the list first shows. */
	private suggestionStamp: { list: unknown; text: string; line: number; col: number } | null = null;
	/**
	 * Whether the open list has a selected row. A list that opened by itself for
	 * an argument nobody must give starts unarmed, so Enter cannot insert
	 * `/context compact` or `/doctor deep` that the operator never chose (E-08). A list of
	 * commands found only by their descriptions starts unarmed too, so an unknown `/tools`
	 * is sent as typed and named as unknown instead of becoming `/skill`.
	 */
	private suggestionArmed = true;
	/** The next list to show was asked for by an auto-open site, not by a key the operator aimed at the list. */
	private autoOpenPending = false;
	/** The list `suggestionArmed` was decided for; a new list from a later key is armed. */
	private armingList: unknown = null;
	/**
	 * The text is untouched since it came back from the queue. The next key is the
	 * one that can run it together with a command: `/settings` then `/usage` once
	 * reached the model as `/settings/usage`.
	 */
	private restoredDraft = false;
	/** A restored draft set aside for the command being typed; it returns when the composer empties. */
	private parkedDraft: string | null = null;
	/**
	 * The run the board addressed this draft to. The address stays out of the
	 * text because a run id is nothing the operator typed or can read; the rail
	 * names the worker and the address goes back on the line at submit.
	 */
	private boardSteer: { runId: string; agentId: string } | null = null;
	/** The address on the line just submitted, so a refused steer comes back with its address still hidden. */
	private sentSteer: { runId: string; agentId: string } | null = null;
	private mousePressSeq = 0;
	/** How many rows the last frame drew here. */
	private renderedRows = MIN_EDITOR_ROWS;
	private readonly mouseController = new EditorMouseController({
		bridge: () => this as unknown as EditorSelectionBridge,
		getPaddingX: () => this.getPaddingX(),
		getViewportMetrics: () => this.getViewportMetrics(),
		scrollBy: (delta) => this.scrollBy(delta),
		hasSelection: () => this.hasSelection(),
		getSelection: () => this.getSelection(),
		getSelectedText: () => this.getSelectedText(),
		getRevision: () => this.revision,
		pasteFromMouse: (text) => {
			this.insertTextAtCursor(text);
			this.surfaceCache = null;
			this.dockHost.requestRender();
		},
		invalidateSurface: () => {
			this.surfaceCache = null;
			this.revision += 1;
		},
		requestRender: () => this.dockHost.requestRender(),
	});

	setMouseClipboardHooks(hooks: EditorMouseClipboardHooks): void {
		this.mouseController.setClipboardHooks(hooks);
	}

	cancelMouseInteractions(): void {
		this.mouseController.cancelCapture();
		this.mouseController.cancelPendingPaste();
	}

	dispose(): void {
		this.mouseController.dispose();
	}

	/** Watch a pointer press so a press that misses the editor clears any active selection. */
	watchSelectionPress(): () => boolean {
		const before = this.mousePressSeq;
		return () => {
			if (this.mousePressSeq !== before || !this.hasSelection()) return false;
			this.clearSelection();
			return true;
		};
	}

	get draftRevision(): number {
		return this.revision;
	}

	/** Restored queues and external buffers are literal editor content. */
	setLiteralText(text: string): void {
		this.setText(text);
		this.pastedBangOffsets = new Set([...this.getText().matchAll(/!/gu)].map((match) => match.index));
	}

	/**
	 * Append literal text to the composer without clearing pi-tui's paste map or
	 * existing pasted-bang provenance. Single atomic undo step.
	 */
	appendLiteralText(text: string): void {
		if (text.length === 0) return;
		const draftBefore = this.draftSnapshot();
		try {
			const before = this.getText();
			const empty = before.trim().length === 0;
			const payload = empty ? text : `\n\n${text}`;
			if (!empty) {
				this.clearSelection();
				const bridge = this as unknown as EditorSelectionBridge;
				const lastLine = Math.max(0, bridge.state.lines.length - 1);
				bridge.state.cursorLine = lastLine;
				bridge.setCursorCol((bridge.state.lines[lastLine] ?? "").length);
			}
			super.insertTextAtCursor(payload);
			this.trackEdit(before, true);
			this.surfaceCache = null;
			this.revision += 1;
			this.restoredDraft = false;
		} finally {
			this.notifyDraftMutationIfChanged(draftBefore);
		}
	}

	setRestoredText(text: string): void {
		this.setLiteralText(text);
		this.restoredDraft = text.length > 0;
	}

	/** Everything typed and not sent, including a draft set aside for a command. */
	unsentDraft(): string {
		return [this.parkedDraft ?? "", this.getExpandedText()].filter((part) => part.trim().length > 0).join("\n\n");
	}

	private cursorAtEnd(): boolean {
		const lines = this.getLines();
		const cursor = this.getCursor();
		return cursor.line === lines.length - 1 && cursor.col === (lines[cursor.line] ?? "").length;
	}

	/** Wire or update inline next-prompt suggestion hooks on this editor (#55). */
	setSuggestionChrome(chrome: EditorSuggestionChrome | null): void {
		this.suggestionChrome = chrome;
		this.surfaceCache = null;
	}

	/** Whether Compact's new-user `? keys · / commands` door is currently shown on the empty composer. */
	isCompactKeysDoorVisible(): boolean {
		return (
			this.getText().length === 0 &&
			composerMode(this.chrome, false) === "MESSAGE" &&
			this.boardSteer === null &&
			this.chrome.showCompactKeysDoor?.() === true
		);
	}

	/** Whether all editor-local guards allow displaying or accepting an inline ghost suggestion (#55). */
	isCleanEmptyForSuggestion(): boolean {
		return (
			this.getText().length === 0 &&
			!this.isShowingAutocomplete() &&
			this.parkedDraft === null &&
			this.boardSteer === null &&
			!this.bracketedPasteActive &&
			this.voicePreview === null &&
			dockTop(this.dockHost) === null &&
			composerMode(this.chrome, false) === "MESSAGE" &&
			!this.isCompactKeysDoorVisible()
		);
	}

	/** Whether the last rendered frame actually painted a visible inline ghost suggestion (#55). */
	hasRenderedGhostSuggestion(): boolean {
		return this.renderedGhostVisible && this.lastRenderWidth !== null && this.isCleanEmptyForSuggestion();
	}

	private draftSnapshot(): {
		text: string;
		parkedDraft: string | null;
		boardSteer: { runId: string; agentId: string } | null;
		voicePreview: string | null;
	} {
		return {
			text: this.getText(),
			parkedDraft: this.parkedDraft,
			boardSteer: this.boardSteer,
			voicePreview: this.voicePreview,
		};
	}

	private notifyDraftMutationIfChanged(before: {
		text: string;
		parkedDraft: string | null;
		boardSteer: { runId: string; agentId: string } | null;
		voicePreview: string | null;
	}): void {
		if (this.suppressDraftMutationNotify) return;
		if (
			this.getText() !== before.text ||
			this.parkedDraft !== before.parkedDraft ||
			this.boardSteer !== before.boardSteer ||
			this.voicePreview !== before.voicePreview
		) {
			this.suggestionChrome?.onDraftMutation?.();
		}
	}

	/** Remember which run the board addressed this draft to. */
	markSteerTarget(run: { runId: string; agentId: string }): void {
		const before = this.draftSnapshot();
		try {
			this.boardSteer = run;
			this.revision += 1;
		} finally {
			this.notifyDraftMutationIfChanged(before);
		}
	}

	/** Who this draft goes to if it steers a worker, and whether that worker is still running. */
	steerTarget(
		text = this.getTextForSubmit(),
		operator = this.boardSteer && this.chrome.getDraftOperator?.(text),
	): { agentId: string; live: boolean; queued: boolean } | null {
		if (this.boardSteer !== null) {
			// A slash command or shell line runs as itself, so it never reads as addressed.
			if (operator) return null;
			const recipient = this.chrome.getSteerRecipient?.(this.boardSteer.runId) ?? null;
			return { agentId: this.boardSteer.agentId, live: recipient !== null, queued: recipient?.queued === true };
		}
		const token = steerDraftToken(text);
		if (token === null) return null;
		const recipient = this.chrome.getSteerRecipient?.(token) ?? null;
		return recipient !== null ? { agentId: recipient.agentId, live: true, queued: recipient.queued } : null;
	}

	/** The line a submit hands on: a board-addressed draft gets its address back, and anything else passes untouched. */
	addressSubmission(text: string): string {
		const run = this.boardSteer;
		if (run === null || this.chrome.getDraftOperator?.(text)) return text;
		this.boardSteer = null;
		this.sentSteer = run;
		return `@${run.runId} ${unguardPastedEditorOperator(text)}`;
	}

	/** The worker a just-submitted line was addressed to from the board, when `target` is that address. */
	sentSteerAgent(target: string): string | null {
		return this.sentSteer?.runId === target ? this.sentSteer.agentId : null;
	}

	/**
	 * Take the worker address off the draft and keep whatever was typed, so
	 * backing out of a steer costs no text. Returns the worker it was addressed
	 * to, or null when the draft was not steering anyone.
	 */
	dropSteerTarget(): string | null {
		const before = this.draftSnapshot();
		try {
			const target = this.steerTarget();
			if (target === null) return null;
			if (this.boardSteer !== null) {
				this.boardSteer = null;
				this.revision += 1;
			} else
				this.setLiteralText(
					this.getExpandedText()
						.trimStart()
						.replace(/^@\S+\s*/u, ""),
				);
			return target.agentId;
		} finally {
			this.notifyDraftMutationIfChanged(before);
		}
	}

	private voicePreview: string | null = null;
	private voiceSweepMotion: { startedAt: number; tone: PancodeToken } | null = null;

	/**
	 * Nonmutating live dictation tail painted on the top rail while listening; null clears it.
	 * Returns true when the sanitised rail text changed so callers can schedule a repaint without refreshing the footer.
	 */
	setVoicePreview(text: string | null): boolean {
		const before = this.draftSnapshot();
		try {
			const next = text === null ? null : sanitizeDictationText(text) || null;
			if (next === this.voicePreview) return false;
			this.voicePreview = next;
			this.topBorderCache = null;
			return true;
		} finally {
			this.notifyDraftMutationIfChanged(before);
		}
	}

	/**
	 * Insert one final dictated transcript literally at the live cursor (single undo snapshot, pasted-bang guarded),
	 * spacing cleanly against neighboring characters on both sides of the cursor's line and running one short rail sweep.
	 */
	insertDictatedText(rawText: string): boolean {
		const before = this.draftSnapshot();
		try {
			const clean = sanitizeDictationText(rawText);
			this.setVoicePreview(null);
			if (!clean) return false;
			const { line, col } = this.getCursor();
			const row = this.getLines()[line] ?? "";
			const prevChar = col > 0 ? (row[col - 1] ?? "") : "";
			const after = col < row.length ? (row[col] ?? "") : "";
			const needLead =
				prevChar !== "" && !/\s/u.test(prevChar) && !/[([{"'“‘/@#]/u.test(prevChar) && !/^[.,;:!?)\]}"'”’]/u.test(clean);
			const needTrail =
				after !== "" && !/\s/u.test(after) && !/^[.,;:!?)\]}"'”’]/u.test(after) && !/[([{"'“‘]$/u.test(clean);
			this.insertTextAtCursor(`${needLead ? " " : ""}${clean}${needTrail ? " " : ""}`);
			if (process.stdout.isTTY === true && tuiMotionAllowed() && hasTruecolorMotionPalette(pancodeTheme())) {
				const startedAt = performance.now();
				this.voiceSweepMotion = { startedAt, tone: "composerRail" };
				this.tickMotion("editor-voice-insert-sweep", "voiceSweepMotion", startedAt, MOTION_SWEEP_MS);
			}
			return true;
		} finally {
			this.notifyDraftMutationIfChanged(before);
		}
	}

	/** Rail words for a draft that is not what the composer would normally hold, or empty. */
	private draftNote(width: number): string {
		if (this.voicePreview !== null) {
			const maxTail = Math.max(12, Math.min(48, width - 26));
			const tail =
				this.voicePreview.length > maxTail
					? `${GLYPH.ellipsis}${this.voicePreview.slice(-(maxTail - 1))}`
					: this.voicePreview;
			return `${GLYPH.running} ${tail}`;
		}
		if (this.parkedDraft !== null) return width >= 80 ? `DRAFT KEPT ${GLYPH.sep} back after this command` : "DRAFT KEPT";
		// Enter queues during a run, and the STEER beside this note already says so.
		if (this.restoredDraft) {
			if (width < 80) return "RESTORED";
			return this.chrome.getTurnPhase?.()?.kind === "streaming"
				? `RESTORED ${GLYPH.sep} / keeps it aside`
				: `RESTORED ${GLYPH.sep} Enter sends ${GLYPH.sep} / keeps it aside`;
		}
		return "";
	}

	override applyEdit(operation: Parameters<Editor["applyEdit"]>[0]): void {
		const draftBefore = this.draftSnapshot();
		try {
			this.dockSpring.cancelCollapse();
			const before = this.getText();
			this.suggestionsAreStale();
			super.applyEdit(operation);
			if (operation !== "undo" && operation !== "deleteCharBackward" && operation !== "deleteCharForward") {
				this.followSuggestionsAfterKill(before);
			}
			this.revision += 1;
			this.trackEdit(before, operation === "undo");
		} finally {
			this.notifyDraftMutationIfChanged(draftBefore);
		}
	}

	override insertTextAtCursor(text: string): void {
		if (!text) return;
		const draftBefore = this.draftSnapshot();
		try {
			const before = this.getText();
			super.insertTextAtCursor(text);
			this.trackEdit(before, true);
			this.revision += 1;
			this.restoredDraft = false;
		} finally {
			this.notifyDraftMutationIfChanged(draftBefore);
		}
	}

	private trackEdit(before: string, literal: boolean, after = this.getText()): void {
		if ((this.pastedBangOffsets.size === 0 && !literal) || before === after) return;
		this.pastedBangOffsets = remapPastedBangOffsets(before, after, this.pastedBangOffsets, literal, this.getCursor());
	}

	/** The dock registry key; the base class keeps its own reference under a wider type. */
	private readonly dockHost: ApplicationInputTui;
	private readonly dockSpring: DockSpringController;
	private railMotion: {
		fromTone: PancodeToken;
		toTone: PancodeToken;
		startedAt: number;
		sweep: boolean;
	} | null = null;
	private lastRailTone: PancodeToken | null = null;
	private lastWaitingEntry: DockEntry | null = null;
	/** The primary loop's last start or due crossing, so the bottom rail sweeps once per fire and never on first paint. */
	private lastLoopFireToken: string | null = null;
	private loopFireInitialized = false;
	private loopSweepMotion: { startedAt: number; tone: PancodeToken } | null = null;

	private cachedLineCount: {
		revision: number;
		hasPaste: boolean;
		pasteEpoch: number;
		expanded: number;
		raw: number;
	} | null = null;

	constructor(
		tui: ApplicationInputTui,
		private readonly chrome: EditorChrome,
	) {
		super(
			tui,
			{
				...editorTheme(pancodeTheme()),
				selectionStyle: (text) => pancodeTheme().style("onSelection", text, { bg: "selectionBadge" }),
			},
			{ autocompleteMaxVisible: PancodeEditor.suggestionListRows(tui) },
		);
		this.dockHost = tui;
		this.dockSpring = dockSpringFor(tui);
		let focusedValue = this.focused;
		Object.defineProperty(this, "focused", {
			configurable: true,
			enumerable: true,
			get: () => focusedValue,
			set: (value: boolean) => {
				const wasFocused = focusedValue;
				focusedValue = value;
				if (wasFocused && !value) this.mouseController.onFocusLost();
			},
		});
		if (latestRail === undefined) {
			void import("./composer-latest.js").then(
				(rail) => {
					latestRail = rail;
				},
				() => {
					// Without the module the rail shows no marker; End and the wheel still return to the live edge.
				},
			);
		}
	}

	/** Keep a one-shot clock ticking until `duration` passes, unless a newer motion replaced the one started at `startedAt`. */
	private tickMotion(
		name: string,
		slot: "railMotion" | "loopSweepMotion" | "voiceSweepMotion",
		startedAt: number,
		duration: number,
	): void {
		const replaced = (): boolean => this[slot]?.startedAt !== startedAt;
		motionClockFor(this.dockHost).start(name, {
			kind: "oneshot",
			onTick: (tickAt) => {
				if (replaced()) return false;
				if (tickAt - startedAt < duration) return true;
				this[slot] = null;
				return false;
			},
			onFinish: () => {
				if (!replaced()) this[slot] = null;
			},
		});
	}

	/**
	 * Track discrete composer rail tone transitions (`composerRail` <-> `attentionRail`) and one-shot
	 * arrival passes when a parked operator wait (approval or interview) mounts. Never loops; returns
	 * `undefined` at rest so border caches stay 100% warm.
	 */
	private resolveRailMotion(targetTone: PancodeToken, waitingEntry: DockEntry | null): EditorRailMotion | undefined {
		const isWaitingArrival = waitingEntry !== null && waitingEntry !== this.lastWaitingEntry;
		this.lastWaitingEntry = waitingEntry;
		const previousTone = this.lastRailTone;
		this.lastRailTone = targetTone;
		const toneChanged = previousTone !== null && previousTone !== targetTone;
		const nowMs = performance.now();
		if (
			(toneChanged || isWaitingArrival) &&
			process.stdout.isTTY === true &&
			tuiMotionAllowed() &&
			hasTruecolorMotionPalette(pancodeTheme())
		) {
			const fromTone = toneChanged ? previousTone : targetTone;
			const duration = isWaitingArrival ? MOTION_SWEEP_MS : MOTION_BASE_MS;
			this.railMotion = { fromTone, toTone: targetTone, startedAt: nowMs, sweep: isWaitingArrival };
			this.tickMotion("editor-rail-motion", "railMotion", nowMs, duration);
		}
		const active = this.railMotion;
		if (active === null) return undefined;
		const elapsed = Math.max(0, nowMs - active.startedAt);
		const duration = active.sweep ? MOTION_SWEEP_MS : MOTION_BASE_MS;
		if (elapsed >= duration) {
			this.railMotion = null;
			return undefined;
		}
		return {
			fromTone: active.fromTone,
			toneProgress: Math.min(1, elapsed / MOTION_BASE_MS),
			sweepPhase: active.sweep ? Math.min(1, elapsed / MOTION_SWEEP_MS) : null,
		};
	}

	/**
	 * One light pass along the bottom rail when the primary loop fires (starts a run or crosses its due time). Only the
	 * fire boundary starts it; a token seen on the first paint or under a modal key surface is recorded without a sweep.
	 */
	private resolveLoopSweepMotion(
		loops: readonly JobRecord[],
		now: number,
		allowSweep: boolean,
	): EditorRailMotion | undefined {
		const fireToken = loopFireBoundaryToken(loops, now);
		if (
			this.loopFireInitialized &&
			allowSweep &&
			fireToken !== null &&
			fireToken !== this.lastLoopFireToken &&
			process.stdout.isTTY === true &&
			tuiMotionAllowed() &&
			hasTruecolorMotionPalette(pancodeTheme())
		) {
			const startedAt = performance.now();
			this.loopSweepMotion = { startedAt, tone: "composerRail" };
			this.tickMotion("editor-loop-rail-sweep", "loopSweepMotion", startedAt, MOTION_SWEEP_MS);
		}
		this.lastLoopFireToken = fireToken;
		this.loopFireInitialized = true;
		const active = this.loopSweepMotion;
		if (active === null) return undefined;
		const elapsed = Math.max(0, performance.now() - active.startedAt);
		if (elapsed >= MOTION_SWEEP_MS) {
			this.loopSweepMotion = null;
			return undefined;
		}
		return { fromTone: active.tone, toneProgress: 1, sweepPhase: Math.min(1, elapsed / MOTION_SWEEP_MS) };
	}

	private resolveVoiceSweepMotion(allowSweep: boolean): EditorRailMotion | undefined {
		const active = this.voiceSweepMotion;
		if (active === null || !allowSweep) return undefined;
		const elapsed = Math.max(0, performance.now() - active.startedAt);
		if (elapsed >= MOTION_SWEEP_MS) {
			this.voiceSweepMotion = null;
			return undefined;
		}
		return { fromTone: active.tone, toneProgress: 1, sweepPhase: Math.min(1, elapsed / MOTION_SWEEP_MS) };
	}

	private railMotionKey(motion: EditorRailMotion | undefined): string {
		if (motion === undefined) return "";
		return `|rm:${motion.fromTone}:${Math.floor(motion.toneProgress * 30)}:${motion.sweepPhase === null ? -1 : Math.floor(motion.sweepPhase * 30)}`;
	}

	/** Rows the suggestion list may show: the dock's growth ceiling less the input, rule and detail panel, at most eight. */
	private static suggestionListRows(tui: TUI): number {
		return Math.min(SUGGESTION_MAX_LIST_ROWS, Math.max(3, dockGrowthRows(tui) - 3 - SUGGESTION_PANEL_ROWS));
	}

	/** The row the list has selected. The engine keeps its list private and the dock already reads its rendered rows. */
	private selectedSuggestion(): SlashCompletionItem | null {
		if (!this.syncSuggestionArming()) return null;
		const item = this.suggestionEngine().autocompleteList?.getSelectedItem();
		return item?.path ? item : null;
	}

	/** The selected row of an open `@` list when it is a file or folder on disk. */
	private selectedFileRow(): SlashCompletionItem | null {
		if (!this.isShowingAutocomplete() || !this.syncSuggestionArming()) return null;
		const item = this.suggestionEngine().autocompleteList?.getSelectedItem();
		return item?.file ? item : null;
	}

	/** What the open viewer shows: the selected row's file, read once per selection. */
	private viewedFile(): NonNullable<PancodeEditor["fileView"]> | null {
		const row = this.fileViewOpen ? this.selectedFileRow() : null;
		if (row?.file === undefined) return null;
		if (this.fileView?.file.absolutePath !== row.file.absolutePath)
			this.fileView = { file: loadFileView(row.file.absolutePath), label: row.label, top: 0, rows: 0 };
		return this.fileView;
	}

	private suggestionEngine(): SuggestionEngine {
		return this as unknown as SuggestionEngine;
	}

	/**
	 * Whether the open list was built for a line that has since changed. The
	 * list is replaced only when the provider answers, which is after the input
	 * that changed the line. Enter or Tab in that window would apply a row
	 * against the old token range: `/context refresh` typed in one burst became
	 * `/context compact refresh`. Every entry point calls this before it edits,
	 * so a list that appeared since the last call was built for the current line.
	 */
	private suggestionsAreStale(): boolean {
		const engine = this.suggestionEngine();
		const list = engine.autocompleteList;
		if (list === undefined || engine.autocompleteState === null) {
			this.suggestionStamp = null;
			return false;
		}
		const { line, col } = this.getCursor();
		const text = this.getText();
		const stamp = this.suggestionStamp;
		if (stamp === null || stamp.list !== list) {
			this.suggestionStamp = { list, text, line, col };
			return false;
		}
		return stamp.text !== text || stamp.line !== line || stamp.col !== col;
	}

	/**
	 * A kill leaves the open list describing text that is gone: Ctrl+U on
	 * `/context ` emptied the line under a palette that stayed up. Ask the
	 * provider again so the list closes or narrows with the line.
	 */
	private followSuggestionsAfterKill(textBefore: string): void {
		if (this.getText() === textBefore) return;
		const engine = this.suggestionEngine();
		if (engine.autocompleteState !== null) engine.updateAutocomplete?.();
	}

	/** Decide arming once per list, and report whether the open list has a selected row. */
	private syncSuggestionArming(): boolean {
		const engine = this.suggestionEngine();
		const list = engine.autocompleteList;
		if (list === undefined || engine.autocompleteState === null) return true;
		if (list !== this.armingList) {
			this.armingList = list;
			const { items } = list;
			const unchosen =
				items.length > 0 &&
				(items.every((item) => item.describedOnly === true || item.lettersOnly === true) ||
					(this.autoOpenPending && items.every((item) => item.required === false)));
			this.suggestionArmed = !unchosen;
			this.autoOpenPending = false;
		}
		return this.suggestionArmed;
	}

	/** Ask the provider for the next argument without the forced Tab path, which auto-applies a lone row. */
	private reopenSuggestions(autoOpen = false): void {
		this.autoOpenPending = autoOpen;
		this.suggestionEngine().tryTriggerAutocomplete?.();
	}

	/** Breadcrumb, effect and next action for the selected suggestion, drawn under the list. */
	private suggestionPanel(item: SlashCompletionItem, width: number, theme: PancodeTheme): string[] {
		const gutter = `${theme.fg("border", GLYPH.rail)} `;
		const room = Math.max(1, width - 4 - visibleWidth(gutter));
		const parts = item.path?.split(` ${GLYPH.crumb} `) ?? [];
		const crumb = parts
			.map((part, index) => {
				const last = index === parts.length - 1;
				return theme.style(last ? "selectedOption" : "commandHint", part, { bold: last });
			})
			.join(theme.fg("border", ` ${GLYPH.crumb} `));
		const unavailable = item.disabledReason ? theme.fg("emptyState", "  unavailable") : "";
		const rows = [`${gutter}${truncateToWidth(`${crumb}${unavailable}`, room, GLYPH.ellipsis, false)}`];
		// A sentence that outgrows the rows under the breadcrumb ends in an ellipsis rather than a silent cut.
		const bodyRows = SUGGESTION_PANEL_ROWS - 1;
		const wrapClamped = (text: string, paint: (line: string) => string): string[] => {
			const wrapped = wrapTextWithAnsi(text, room);
			const shown = wrapped.slice(0, bodyRows);
			if (wrapped.length > bodyRows)
				shown[bodyRows - 1] = truncateToWidth(
					`${shown[bodyRows - 1] ?? ""} ${wrapped[bodyRows] ?? ""}`,
					room,
					GLYPH.ellipsis,
					false,
				);
			return shown.map((line) => `${gutter}${paint(line)}`);
		};
		const effect = item.effectDescription ?? item.description ?? "";
		const effectRows = effect ? wrapClamped(effect, (line) => theme.base("menuOption", line)) : [];
		const nextRows = item.nextAction ? wrapClamped(item.nextAction, (line) => theme.fg("keyboardHint", line)) : [];
		// A refused row's reason is why Enter did nothing, so a short panel keeps it over the description.
		rows.push(...(item.disabledReason ? [...nextRows, ...effectRows] : [...effectRows, ...nextRows]));
		const shown = rows.slice(0, SUGGESTION_PANEL_ROWS);
		// The usage example belongs to the full detail pane, so it joins the detail rows only at detailed, and only
		// when it says more than the breadcrumb.
		if (item.usage && tierPolicy().pickerDetail === "pane" && item.usage !== parts.join(" ")) {
			const usage = `${theme.fg("annotation", "usage ")}${theme.fg("commandHint", item.usage)}`;
			shown.push(`${gutter}${truncateToWidth(usage, room, GLYPH.ellipsis, false)}`);
		}
		return shown;
	}

	/** Two-column gutter on each side of a docked body, the autocomplete's own indent. */
	private static readonly DOCK_GUTTER = 2;

	private yoloUnit(): RuleUnit | null {
		const mode = this.chrome.getYoloMode?.() ?? null;
		if (mode === null) return null;
		return { text: mode.text, paint: (text) => pancodeTheme().fg(mode.tone === "error" ? "error" : "yoloLabel", text) };
	}

	private railState(attention: boolean, motion?: EditorRailMotion): EditorRailState {
		return {
			yolo: this.yoloUnit(),
			...(attention ? { tone: "attentionRail" as const } : {}),
			...(motion !== undefined ? { motion } : {}),
		};
	}

	private queuedSummary(width: number, theme: PancodeTheme, count: number, key = ""): string {
		if (count <= 0) return "";
		const base = `${theme.fg("attention", GLYPH.user)} ${theme.fg("draftState", `${count} queued`)}`;
		if (!key || !tierPolicy().hintRow || width < 60) return base;
		return `${base}${theme.fg("separator", ` ${GLYPH.sep} `)}${theme.fg("keyboardHint", `${key} review`)}`;
	}

	// Pi reports the hidden rows during layout. Leave the two slots empty until
	// the dock has decided how many more rows to hide and which rails to paint.
	protected override renderTopBorder(_width: number, hiddenLineCount: number): string {
		this.renderedTopHidden = hiddenLineCount;
		return "";
	}

	protected override renderBottomBorder(_width: number, hiddenLineCount: number): string {
		this.renderedBottomHidden = hiddenLineCount;
		return "";
	}

	protected override formatVisualLine(
		line: string,
		info: { logicalLine: number; chunkIndex: number; isContinuation: boolean; tight: boolean; paddingX: number },
	): string {
		// Regular-screen mode does not strip APC copy marks, docked approval drafts prepend a gutter before each row,
		// and empty-prompt placeholder rows should stay unmarked.
		if (this.dockHost instanceof TuiMainScreen || dockTop(this.dockHost) !== null || this.getText().length === 0) {
			return line;
		}
		const kind = !info.isContinuation ? "row" : info.tight ? "tight" : "join";
		return `${copyMark(kind, info.paddingX)}${line}`;
	}

	private readLogicalLineCounts(hasPaste: boolean): { expanded: number; raw: number } {
		const raw = this.getLines().length;
		const pasteEpoch = hasPaste ? this.pasteExpansionEpoch : 0;
		if (
			this.cachedLineCount !== null &&
			this.cachedLineCount.revision === this.revision &&
			this.cachedLineCount.hasPaste === hasPaste &&
			this.cachedLineCount.pasteEpoch === pasteEpoch &&
			this.cachedLineCount.raw === raw
		) {
			return { expanded: this.cachedLineCount.expanded, raw: this.cachedLineCount.raw };
		}
		let expanded = raw;
		if (hasPaste && this.pasteExpansion !== null) {
			const full = this.pasteExpansion.text;
			expanded = 1;
			for (let i = 0; i < full.length; i += 1) {
				if (full.charCodeAt(i) === 10) expanded += 1;
			}
		}
		this.cachedLineCount = { revision: this.revision, hasPaste, pasteEpoch, expanded, raw };
		return { expanded, raw };
	}

	private readFrame(width: number, completing: boolean, docked: boolean) {
		const text = this.getText();
		const submitted = this.getTextForSubmit(text);
		const hasPaste = this.pasteExpansion !== null;
		const draftOp = this.chrome.getDraftOperator?.(submitted) ?? null;
		const target = this.steerTarget(submitted, draftOp);
		const willSteer = submitted.length > 0 && !draftOp && (target !== null || !parseEditorSteerMention(submitted));
		const mode = composerMode(this.chrome, willSteer);
		const yolo = this.yoloUnit();
		const steer = mode === "CONFIRM" ? null : target;
		const note = this.draftNote(width);
		const queuedCount = this.chrome.getQueuedFollowUpCount?.() ?? 0;
		const queueKey = queuedCount > 0 ? (this.chrome.getQueueReviewKeyLabel?.() ?? "") : "";
		const steerKey = steer ? `${steer.agentId}\x01${steer.live ? 1 : 0}\x01${steer.queued ? 1 : 0}` : "";
		const compactDoor =
			text.length === 0 && mode === "MESSAGE" && steer === null && this.chrome.showCompactKeysDoor?.() === true;
		const inspection = mode === "CONFIRM" ? (this.chrome.getPermissionInspection?.() ?? "none") : "none";
		const terms = mode === "CONFIRM" ? (this.chrome.getPermissionTerms?.() ?? "closed") : "closed";
		const shellLearned = draftOp === "shell" && this.chrome.isShellDraftLearned?.() === true;
		const railMotion = this.resolveRailMotion(mode === "CONFIRM" ? "attentionRail" : "composerRail", null);
		const loops = this.chrome.getLoops?.() ?? [];
		const loopNow = this.chrome.now?.() ?? Date.now();
		const eligible = !docked && !completing && mode !== "CONFIRM" && !steer;
		const normalMultiline = eligible && mode === "MESSAGE" && draftOp !== "shell" && loops.length === 0;
		const sweep = this.resolveLoopSweepMotion(loops, loopNow, eligible);
		const voiceSweep = this.resolveVoiceSweepMotion(!docked && !completing && mode !== "CONFIRM");
		const loopKey = eligible ? loopRailCacheKey(loops, loopNow, width, tuiMotionAllowed()) : "";
		const base = `${width}|${skinEpoch()}|${tierRevision()}|${mode}|${yolo?.text}|${!!text}|${steerKey}${this.railMotionKey(railMotion)}`;
		const normalFlag = normalMultiline ? 1 : 0;
		return {
			text,
			submitted,
			hasPaste,
			normalMultiline,
			mode,
			yolo,
			steer,
			draftOp,
			note,
			queuedCount,
			queueKey,
			compactDoor,
			inspection,
			terms,
			shellLearned,
			railMotion,
			topMotion: railMotion ?? voiceSweep,
			loops: eligible ? loops : [],
			loopNow,
			bottomMotion: railMotion ?? (eligible ? sweep : undefined),
			topKey: `${base}|${draftOp}|${note}|${queuedCount}|${queueKey}|${this.showLatest}${this.railMotionKey(voiceSweep)}`,
			bottomKey: `${base}|${inspection}|${terms}|${shellLearned}|${loopKey}|${normalFlag}${this.railMotionKey(sweep)}`,
		};
	}

	private topRail(width: number, hiddenLineCount: number, frame: ReturnType<PancodeEditor["readFrame"]>): string {
		const { text, mode, yolo, steer, draftOp, note, queuedCount, queueKey, topMotion } = frame;
		const cacheKey = `${frame.topKey}|${hiddenLineCount}`;
		if (this.topBorderCache?.key === cacheKey) return this.topBorderCache.line;
		const theme = pancodeTheme();
		const rail = this.railState(mode === "CONFIRM", topMotion);
		const separator = theme.fg("separator", ` ${GLYPH.sep} `);
		const position = hiddenLineCount > 0 ? theme.fg("positionCount", `${GLYPH.up}${hiddenLineCount}`) : "";
		let left = "";
		if (mode === "CONFIRM") {
			left = `${theme.fg("attention", GLYPH.phaseBlocked)} ${theme.style("decisionCue", "needs approval", { bold: true })}`;
		} else {
			const draftLabel = steer
				? theme.style(
						steer.live && !steer.queued ? "draftState" : "warning",
						!steer.live
							? `${steer.agentId} ended`
							: steer.queued
								? `${steer.agentId} is queued`
								: `STEER ${GLYPH.next} ${steer.agentId}`,
						{ bold: true },
					)
				: mode === "STEER"
					? theme.style("draftState", "STEER", { bold: true })
					: mode === "FOLLOW-UP" && draftOp === "command"
						? theme.style("draftState", "COMMAND", { bold: true })
						: mode === "FOLLOW-UP" && text.length > 0
							? theme.style("draftState", "FOLLOW-UP", { bold: true })
							: (mode === "PREPARING" || mode === "COMPACTING") && text.length > 0
								? theme.style("draftState", "HOLD", { bold: true })
								: "";
			left = [draftLabel, note ? theme.style("draftState", note, { bold: true }) : ""].filter(Boolean).join(separator);
		}
		const modeLabel = yolo ? yolo.paint(yolo.text) : "";
		const leftWidth = left ? visibleWidth(left) : 0;
		const protectedLabel = mode === "CONFIRM" || (steer && (!steer.live || steer.queued));
		const reserved = protectedLabel ? leftWidth : 1;
		const latest = this.showLatest ? (latestRail?.composerLatest(theme, width, reserved, modeLabel) ?? "") : "";
		const rightLabel = (compact: boolean) =>
			[position, this.queuedSummary(width, theme, queuedCount, compact ? "" : queueKey), modeLabel, latest]
				.filter(Boolean)
				.join(separator);
		let right = rightLabel(false);
		let rightWidth = right ? visibleWidth(right) : 0;
		const bothChrome = left && right ? OVERLAY_RULE_CHROME : OVERLAY_RULE_BARE;
		if (right && leftWidth + rightWidth + bothChrome > width) {
			right = rightLabel(true);
			rightWidth = right ? visibleWidth(right) : 0;
			// Keep the return target intact. Review keys yield first, then counts, before a decision is cut.
			if ((latest || modeLabel) && rightWidth + bothChrome + (latest ? reserved : 0) > width) {
				right = [modeLabel, latest].filter(Boolean).join(separator);
				rightWidth = right ? visibleWidth(right) : 0;
			}
		}
		if (left) {
			const room = Math.max(1, width - (right ? rightWidth + OVERLAY_RULE_CHROME : OVERLAY_RULE_BARE));
			if (leftWidth > room) left = truncateToWidth(left, room, GLYPH.ellipsis, false);
		}
		if (right && !left) {
			const room = Math.max(1, width - OVERLAY_RULE_BARE);
			if (rightWidth > room) right = truncateToWidth(right, room, GLYPH.ellipsis, false);
		}
		const line = renderEditorRail(
			theme,
			width,
			{
				...(left ? { left, leftRaw: true, leftLead: 1 } : {}),
				...(right ? { right, rightRaw: true } : {}),
			},
			rail,
		);
		this.topBorderCache = { key: cacheKey, line, latest: latest !== "" };
		return line;
	}

	/**
	 * Bottom composer rail: input-owned facts only (shell draft disclosure, overflowing line count,
	 * scroll indicator, and modal permission/steer/autocomplete keys).
	 */
	private bottomRail(
		width: number,
		theme: PancodeTheme,
		rail: EditorRailState,
		right = "",
		keysOnlyRoom?: number,
		lead?: { shell: readonly string[]; lines: string | null },
	): string {
		const separator = theme.fg("separator", ` ${GLYPH.sep} `);
		const fittedRight = right
			? truncateToWidth(right, Math.max(0, keysOnlyRoom ?? width - OVERLAY_RULE_BARE), GLYPH.ellipsis, false)
			: "";
		let left = "";
		if (lead !== undefined && keysOnlyRoom === undefined && (lead.shell.length > 0 || lead.lines !== null)) {
			const room = Math.max(
				0,
				width - (fittedRight ? visibleWidth(fittedRight) + OVERLAY_RULE_CHROME : OVERLAY_RULE_BARE),
			);
			if (room > 0) {
				if (lead.shell.length > 0) {
					let matched = false;
					if (lead.lines !== null) {
						for (const form of lead.shell) {
							const candidate = `${this.paintShellUnit(theme, form)}${separator}${lead.lines}`;
							if (visibleWidth(candidate) <= room) {
								left = candidate;
								matched = true;
								break;
							}
						}
					}
					if (!matched) {
						let lastForm = "";
						let lastWidth = 0;
						for (const form of lead.shell) {
							const candidate = this.paintShellUnit(theme, form);
							const candidateWidth = visibleWidth(candidate);
							lastForm = candidate;
							lastWidth = candidateWidth;
							if (candidateWidth <= room) {
								left = candidate;
								matched = true;
								break;
							}
						}
						if (!matched) {
							left = lastWidth > room ? truncateToWidth(lastForm, room, GLYPH.ellipsis, false) : lastForm;
						}
					}
				} else if (lead.lines !== null && visibleWidth(lead.lines) <= room) {
					left = lead.lines;
				}
			}
		}
		return renderEditorRail(
			theme,
			width,
			{
				...(left ? { left, leftRaw: true, leftLead: 1 } : {}),
				...(fittedRight ? { right: fittedRight, rightRaw: true } : {}),
			},
			rail,
		);
	}

	/** `$ shared shell · Enter runs · PanCode sees the output`: the kind of shell first, then the key, then who sees it. */
	private paintShellUnit(theme: PancodeTheme, form: string): string {
		const [kind = "", key, disclosure] = form.split(` ${GLYPH.sep} `);
		return [
			theme.style("draftState", kind, { bold: true }),
			key === undefined ? "" : theme.fg("keyboardHint", key),
			disclosure === undefined ? "" : theme.fg("annotation", disclosure),
		]
			.filter(Boolean)
			.join(theme.fg("separator", ` ${GLYPH.sep} `));
	}

	/** An approval's title and keys take the rail to a three-column stretch: at 60 columns the shared room cut the queue count. */
	private approvalLabelRoom(width: number): number {
		return Math.max(1, width - 6);
	}

	private inputRail(width: number, hiddenLineCount: number, frame: ReturnType<PancodeEditor["readFrame"]>): string {
		const {
			text,
			mode,
			steer,
			inspection,
			terms,
			loops,
			loopNow,
			bottomMotion,
			shellLearned,
			submitted,
			draftOp,
			hasPaste,
			normalMultiline,
		} = frame;
		const showingAutocomplete = this.isShowingAutocomplete();
		const hiddenTotal = this.renderedTopHidden + hiddenLineCount;
		const leadShellKind = draftOp === "shell" ? (submitted.startsWith("!!") ? "private" : "shared") : "";
		let leadLineCount = 0;
		if (hiddenTotal > 0 || hasPaste || (normalMultiline && this.getLines().length >= 2)) {
			const counts = this.readLogicalLineCounts(hasPaste);
			if (counts.expanded >= 2 && (normalMultiline || hiddenTotal > 0 || counts.expanded > counts.raw)) {
				leadLineCount = counts.expanded;
			}
		}
		const cacheKey = showingAutocomplete
			? null
			: `${frame.bottomKey}|${hiddenLineCount}|${leadShellKind}|${leadLineCount}`;
		if (cacheKey !== null && this.bottomBorderCache?.key === cacheKey) return this.bottomBorderCache.line;
		const theme = pancodeTheme();
		const rail = this.railState(mode === "CONFIRM", bottomMotion);
		const scroll = hiddenLineCount > 0 ? `${GLYPH.down}${hiddenLineCount}` : "";
		const room = this.approvalLabelRoom(width);
		const scrollCells = scroll ? visibleWidth(scroll) + 3 : 0;
		const hintRoom = Math.max(1, room - scrollCells);
		const hint =
			mode === "CONFIRM"
				? confirmRailHint(theme, hintRoom + 3, inspection, terms)
				: steer
					? fitHintEntries(
							[
								// Sending is what a typed steer is for, so a narrow rail keeps it before it keeps the way out.
								...(steer.live && !steer.queued
									? [{ key: "Enter", verb: `send to ${steer.agentId}`, short: "send", critical: true }]
									: []),
								// A bare `cancel` beside a worker's name reads as stopping the worker, so the short form says back.
								{ key: "Esc", verb: "cancel steer, keep text", short: "back" },
							],
							hintRoom,
						)
					: showingAutocomplete
						? // An open list owns Tab and Esc; a bare rail left the way out of it unnamed.
							fitHintEntries(
								!this.syncSuggestionArming()
									? [
											{ key: "Tab", verb: "complete", critical: true },
											{ key: "Enter", verb: "run as typed", short: "run" },
											{ key: "Esc", verb: "close list, keep text", short: "close list" },
										]
									: // After a bare `/` Enter only completes the first row, so the rail must not promise a run.
										this.selectedSuggestion()?.kind === "command" &&
											this.selectedSuggestion()?.runsBare === true &&
											/^\/\S/u.test(text.trimStart())
										? [
												{ key: "Enter", verb: "run", critical: true },
												{ key: "Tab", verb: "complete" },
												{ key: "Esc", verb: "close list" },
											]
										: (this.fileRailHints() ?? [
												{ key: "Tab", verb: "complete", critical: true },
												{ key: "Esc", verb: "close list, keep text", short: "close list" },
											]),
								hintRoom,
							)
						: "";
		// A required shell disclosure keeps half the rail; a count-only lead yields to the loop chip when tight.
		const loopRoom = Math.max(
			0,
			(leadShellKind !== "" ? Math.floor((width - OVERLAY_RULE_CHROME) / 2) : width - OVERLAY_RULE_BARE) - scrollCells,
		);
		const loopChip = hint === "" ? renderLoopRailChip(loops, width, loopRoom, loopNow, { theme }) : null;
		const right = [
			scroll ? theme.fg("positionCount", scroll) : "",
			loopChip !== null ? loopChip.text : theme.base("keyboardHint", hint),
		]
			.filter(Boolean)
			.join(theme.fg("separator", ` ${GLYPH.sep} `));
		const shellForms = shellLearned ? SHELL_RAIL_LEARNED_FORMS : SHELL_RAIL_FORMS;
		const lead =
			mode === "CONFIRM"
				? undefined
				: {
						shell: leadShellKind === "" ? [] : shellForms[leadShellKind],
						lines: leadLineCount > 0 ? theme.fg("positionCount", `${leadLineCount} lines`) : null,
					};
		const line = this.bottomRail(
			width,
			theme,
			rail,
			right,
			(steer || showingAutocomplete) && mode !== "CONFIRM" ? room : undefined,
			lead,
		);
		if (cacheKey !== null) this.bottomBorderCache = { key: cacheKey, line };
		return line;
	}

	/** Cards and menus own their rails. Add the marker only in spare space after their decision and key hints. */
	private dockRight(width: number, left: string, right: string, rail: "top" | "bottom"): string {
		const marker = latestRail;
		const label = marker?.scrolledBack(this.dockHost) ? marker.withDockLatest(pancodeTheme(), width, left, right) : null;
		if (label === null) return right;
		this.dockLatest = rail;
		return label;
	}

	private latestRow(): number {
		if (this.dockLatest === "bottom") return (this.autocompleteRowMap?.length ?? 0) - 1;
		return this.dockLatest === "top" || (this.showLatest && this.topBorderCache?.latest) ? 0 : -1;
	}

	private dockCloseSpan: { readonly width: number; readonly start: number; readonly end: number } | null = null;
	private dockCloseHandler: ((markerId?: string) => void) | null = null;

	/** Wire the callback invoked when the operator clicks `[×]` on a non-blocking dock top rail (#56). */
	setDockCloseHandler(handler: (markerId?: string) => void): void {
		this.dockCloseHandler = handler;
	}

	/** Rendered height in terminal rows of the active dock surface, or 0 when no dock is mounted. */
	dockRenderedHeight(): number {
		if (dockTop(this.dockHost) === null) return 0;
		return Math.max(MIN_EDITOR_ROWS, this.autocompleteRowMap?.length ?? 0);
	}

	/** The modal gate sees screen coordinates. The editor checks the local cell again after layout dispatch. */
	dockLatestAt(x: number, y: number): boolean {
		if (!this.dockLatest || !latestRail) return false;
		return latestRail.latestAtScreen(this.dockHost, this.autocompleteRowMap?.length ?? 0, this.latestRow(), x, y);
	}

	/** True when screen coordinate `(x, y)` hits the `[×]` close target on a non-blocking dock top rail (#56). */
	dockCloseAt(x: number, y: number): boolean {
		const span = this.dockCloseSpan;
		if (span === null) return false;
		const docked = dockTop(this.dockHost);
		if (
			docked === null ||
			docked.approval === true ||
			docked.keepComposer === true ||
			docked.island === true ||
			docked.frame.dockAwaitingInput?.() === true
		) {
			return false;
		}
		const rows = this.dockHost.terminal?.rows ?? 0;
		if (rows <= 0) return false;
		const editorRows = this.autocompleteRowMap?.length ?? 0;
		const top = rows - dockFooterRows(this.dockHost) - Math.max(MIN_EDITOR_ROWS, editorRows);
		if (y !== top) return false;
		const cols = this.dockHost.terminal?.columns ?? span.width;
		const leftOffset = Math.max(0, cols - span.width);
		const localX = x - leftOffset;
		return localX >= span.start && localX < span.end;
	}

	/**
	 * The top rule of a focused surface: its own title at the left (`━ Models ━`) and, when the surface itself waits on
	 * the operator (approval card or interview question), its own pending state at the right. Status Row 1 directly
	 * beneath already owns the live busy phase, elapsed clock, worker count, and model identity, so the overlay rule
	 * never repeats beside-card run state or model names.
	 */
	private overlayRule(
		width: number,
		theme: PancodeTheme,
		rail: EditorRailState,
		title: { plain: (room: number) => string; paint: (text: string) => string },
		pending: RuleUnit | null,
		hasTopRail: boolean,
		closeable = false,
	): string {
		const separator = theme.fg("separator", ` ${GLYPH.sep} `);
		const closeGlyph = asciiOnly() ? "[x]" : "[×]";
		const closeUnit: RuleUnit | null = closeable
			? { text: closeGlyph, paint: (text: string) => theme.fg("keyboardHint", text) }
			: null;
		const required = [rail.yolo, closeUnit].filter((unit): unit is RuleUnit => unit !== null);
		const fit = (units: readonly RuleUnit[]) => {
			const cells = units.reduce((sum, unit, index) => sum + visibleWidth(unit.text) + (index === 0 ? 0 : 3), 0);
			const room = width - cells - (units.length > 0 ? OVERLAY_RULE_CHROME : OVERLAY_RULE_BARE);
			const whole = room > 0 ? title.plain(room) : "";
			const readable = room > 0 && (room >= CUED_TITLE_MIN || visibleWidth(whole) <= room);
			return { units, readable, title: truncateToWidth(whole, Math.max(0, room), GLYPH.ellipsis, false) };
		};
		// The title shortens before the cue goes: that a question waits outranks the rest of its name.
		const cued = pending === null ? null : fit([pending, ...required]);
		const shown = cued?.readable ? cued : fit(required);
		const units = shown.units.map((unit) => unit.paint(unit.text)).join(separator);
		const right = hasTopRail ? this.dockRight(width, shown.title, units, "top") : units;
		const line = renderEditorRail(
			theme,
			width,
			{ left: shown.title ? title.paint(shown.title) : "", leftRaw: true, leftLead: 1, right, rightRaw: true },
			rail,
		);
		if (closeable && hasTopRail) {
			const plain = stripTerminalSequences(line);
			const idx = plain.lastIndexOf(closeGlyph);
			this.dockCloseSpan =
				idx >= 0
					? {
							width,
							start: visibleWidth(plain.slice(0, idx)),
							end: visibleWidth(plain.slice(0, idx + closeGlyph.length)),
						}
					: null;
		} else {
			this.dockCloseSpan = null;
		}
		return line;
	}

	/** A docked command or menu: its title and keys on the composer's rails, its body between them. */
	private renderDock(
		entry: DockEntry,
		width: number,
		theme: PancodeTheme,
		rail: EditorRailState,
		imageRows: number,
	): { lines: string[]; bodyEnd: number } {
		const gutter = PancodeEditor.DOCK_GUTTER;
		const contentWidth = Math.max(1, width - gutter * 2);
		const adaptive = entry.adaptive === true;
		const grows = adaptive || entry.frame.dockWantsGrowth?.() === true;
		// An adaptive surface waiting on the operator's answer (the interview) may fill the screen, so its question reads whole.
		const fill = adaptive && entry.frame.dockAwaitingInput?.() === true;
		const bodyRows = entry.canvas
			? Math.max(1, dockCanvasRows(this.dockHost) - imageRows)
			: grows
				? dockGrowthRows(this.dockHost, fill)
				: dockBodyRows(this.dockHost);
		// Islands have no top rail. Reserve the mode on their key rail before the body lays out any overflow hints.
		const mode = entry.island && rail.yolo ? rail.yolo.paint(rail.yolo.text) : "";
		const room = mode ? Math.max(visibleWidth(mode), width - OVERLAY_RULE_BARE) : this.approvalLabelRoom(width);
		const keyRoom = mode ? Math.max(0, room - visibleWidth(mode) - 3) : room;
		entry.frame.setRailRoom?.(keyRoom);
		// Every frame but a decision opens and closes on the one spring; a decision is read the instant it arrives. A page's
		// height is its budget, known before it lays out, so it learns the rows the spring shows; a menu's is the rows it uses.
		const springs = entry.approval !== true;
		if (springs && entry.canvas) entry.frame.setDisplayedBodyRows?.(this.dockSpring.openRows(entry, bodyRows, 1));
		let body = entry.frame.renderDockBody(contentWidth, Math.max(1, bodyRows));
		// The frame pads to its budget, and blank rows above the keys say nothing. A short surface keeps the rows its content
		// has used so far, so a filter that narrows a list or a tab with less to show does not make the rails jump. That
		// height belongs to the layout it was measured in: a resize or a tier change starts it again, or the rows a wider
		// or fuller layout needed stay on screen as blank rows above the keys (FX-10).
		if (!entry.canvas) {
			let used = body.length;
			while (used > 1 && stripTerminalSequences(body[used - 1] ?? "").trim() === "") used -= 1;
			const layout = `${contentWidth}|${bodyRows}|${tierRevision()}`;
			if (entry.rowsUsedLayout !== layout) {
				entry.rowsUsedLayout = layout;
				entry.rowsUsed = 0;
			}
			entry.rowsUsed = Math.max(entry.rowsUsed ?? 0, used);
			// A body that stops asking to grow returns to the shared height, so the slice is also capped at what it was given.
			const shown = adaptive ? dockAdaptiveRows(this.dockHost, used, fill) : Math.min(entry.rowsUsed, bodyRows);
			// An island is framed, so it takes the rows it uses and no compact floor.
			body = body.slice(0, entry.island ? Math.min(used, shown) : shown);
		}
		const visibleRows = springs ? this.dockSpring.openRows(entry, entry.canvas ? bodyRows : body.length, 1) : body.length;
		const pad = " ".repeat(gutter);
		// A title that can shorten itself is told the room it may take.
		const tone = entry.frame.dockTone() ?? "sectionHeading";
		// A question holds the keyboard like a card does, so the rule says it waits for the operator.
		const pending: RuleUnit | null = entry.frame.dockAwaitingInput?.()
			? {
					text: `${GLYPH.phaseBlocked} waiting for you`,
					paint: () =>
						`${theme.fg("attention", GLYPH.phaseBlocked)} ${theme.style("decisionCue", "waiting for you", { bold: true })}`,
				}
			: null;
		const hint = keyRoom > 0 ? entry.frame.dockHint(keyRoom + 4) : "";
		const keys = hint?.trim() ? theme.base("keyboardHint", truncateToWidth(hint, keyRoom, GLYPH.ellipsis, false)) : "";
		const right = [keys, mode].filter(Boolean).join(theme.fg("separator", ` ${GLYPH.sep} `));
		const closeable =
			!entry.island &&
			entry.approval !== true &&
			entry.keepComposer !== true &&
			entry.frame.dockAwaitingInput?.() !== true;
		const topRail = this.overlayRule(
			width,
			theme,
			rail,
			{
				plain: (titleRoom) => entry.frame.dockTitle({ room: titleRoom, actor: "" }),
				paint: (text) => theme.style(tone, text, { bold: true }),
			},
			pending,
			!entry.island,
			closeable,
		);
		const paddedBody = body.map((row) => padAnsi(`${pad}${row}${pad}`, width));
		// The dock's keys get the hint role like every other rail; unpainted, they took the terminal's own
		// foreground, which a light scheme such as Solarized sets below 4.5:1.
		const bottom = entry.island ? this.dockRight(width, "", right, "bottom") : right;
		const bottomRail = this.bottomRail(width, theme, rail, bottom, entry.island ? width - OVERLAY_RULE_BARE : room);
		if (springs) this.dockSpring.captureFrame(entry, { topRail, body: paddedBody, bottomRail, width });
		const lines = [topRail, ...paddedBody.slice(0, visibleRows), bottomRail];
		// The run's state rides on the top rule, so nothing joins the dock under its key rail. An island is its own frame
		// and says its own wait, so it has no rule.
		const shownLines = entry.island ? lines.slice(1) : lines;
		return { lines: shownLines, bodyEnd: shownLines.length - 1 };
	}

	/** Who a steer typed under the card goes to: the asking worker, else the main actor. */
	private approvalSteerLabel(): string {
		const target = this.chrome.getApprovalSteerTarget?.();
		return target?.kind === "worker" ? target.agentId : (this.chrome.getApprovalActor?.() ?? "") || "Panos";
	}

	/**
	 * A permission card as an island in the dock, decisions first (7.4). The island draws its own frame, so no rule sits
	 * above it; the bottom rail holds still and carries what the island cannot see (its place in the queue) and any key
	 * the island has no room for. While the operator steers explicitly, focus moves to the composer below (reading as a
	 * steer to the asking agent) and the island stays visible but dimmed; pressing Esc returns focus to the island and
	 * keeps the text without blocking Enter.
	 */
	private renderApproval(
		entry: DockEntry,
		width: number,
		theme: PancodeTheme,
		draft: { rows: string[]; hiddenAbove: number; hiddenBelow: number; focused: boolean },
	): { card: string[]; cardBodyEnd: number; composer: string[] } {
		const gutter = PancodeEditor.DOCK_GUTTER;
		const contentWidth = Math.max(1, width - gutter * 2);
		const pad = " ".repeat(gutter);
		// The timer on the island's edge is the one thing that moves while the card waits.
		const rail: EditorRailState = { ...this.railState(true), tone: "composerRail" };
		const targetName = this.approvalSteerLabel();
		// The draft's rows and its divider come out of the island's budget, so the whole surface keeps its height; the
		// row a top rule took is the island's.
		const draftRows = draft.rows.length > 0 ? draft.rows.length + 1 : 0;
		const down = draft.hiddenBelow > 0 ? theme.fg("positionCount", `${GLYPH.down}${draft.hiddenBelow}`) : "";
		// The draft's count is the card's, so the keys and then the chips share only what it leaves.
		const downRoom = down ? visibleWidth(down) + 3 : 0;
		const room = this.approvalLabelRoom(width) - downRoom;
		entry.frame.setRailRoom?.(room);
		const rendered = entry.frame.renderDockBody(contentWidth, Math.max(1, decisionRows(this.dockHost) + 1 - draftRows));
		// The frame pads every body to its budget; a card owes no blank rows below its edge.
		let bodyEnd = rendered.length;
		while (bodyEnd > 1 && stripTerminalSequences(rendered[bodyEnd - 1] ?? "").trim() === "") bodyEnd -= 1;
		// The decision dock's chips come painted in their risk hues and take what the card's keys leave of the rail.
		const cardKeys = visibleWidth(entry.frame.dockHint(room + 4) ?? "");
		const left = entry.frame.dockTitle({ room: Math.max(1, room - (cardKeys > 0 ? cardKeys + 3 : 0)), actor: "" });
		const keysRoom = Math.max(1, room - (left ? visibleWidth(left) + 3 : 0));
		const hint = draft.focused
			? fitHintEntries(
					[
						{ key: this.chrome.getSubmitKeyLabel?.() ?? "Enter", verb: "send steer", short: "send", critical: true },
						{ key: "Esc", verb: "back to card", short: "card", critical: true },
					],
					keysRoom,
				)
			: (entry.frame.dockHint(keysRoom + 4) ?? "");
		const keys = [down, hint.trim().length ? theme.base("keyboardHint", hint) : ""]
			.filter(Boolean)
			.join(theme.fg("separator", ` ${GLYPH.sep} `));
		const right = this.dockRight(
			width,
			left,
			truncateToWidth(keys, keysRoom + downRoom, GLYPH.ellipsis, false),
			"bottom",
		);
		// Draft rows hidden above the two shown are the divider's own position.
		const up = draft.hiddenAbove > 0 ? `${GLYPH.up}${draft.hiddenAbove}` : "";
		// While explicit steer owns focus, dim the island frame, verdict and buttons so focus reads clearly on the steer.
		const islandRows = rendered
			.slice(0, bodyEnd)
			.map((row) =>
				padAnsi(`${pad}${draft.focused ? theme.fg("annotation", stripTerminalSequences(row)) : row}${pad}`, width),
			);
		const divider = draft.focused
			? padAnsi(
					`${pad}${rule(theme, contentWidth, {
						left: `STEER ${GLYPH.next} ${targetName}`,
						leftToken: "draftState",
						fillToken: "composerRail",
						...(up ? { right: up } : {}),
					})}`,
					width,
				)
			: draft.rows.length > 0
				? padAnsi(
						`${pad}${rule(theme, contentWidth, { left: `Steer kept ${GLYPH.sep} type to resume`, leftToken: "annotation", ...(up ? { right: up } : {}) })}`,
						width,
					)
				: null;
		return {
			card: [...islandRows, ...(divider !== null ? [divider] : [])],
			cardBodyEnd: islandRows.length,
			composer: [
				...draft.rows.map((row) => padAnsi(`${pad}${row}`, width)),
				renderEditorRail(
					theme,
					width,
					{
						...(left ? { left, leftRaw: true, leftLead: 1 } : {}),
						right,
						rightRaw: true,
					},
					rail,
				),
			],
		};
	}

	private renderAutocompleteDock(
		lines: string[],
		width: number,
		theme: PancodeTheme,
		frame: ReturnType<PancodeEditor["readFrame"]>,
	): string[] {
		const border = lines.indexOf("", 1);
		if (border < 1) return lines;
		// The list opens compact and grows with its rows toward the growth ceiling; an open viewer takes the full height.
		const viewed = this.viewedFile();
		const ceiling = dockGrowthRows(this.dockHost, viewed !== null);
		const input = lines.slice(1, border);
		const cursor = Math.max(
			0,
			input.findIndex((line) => line.includes(FAKE_CURSOR_START)),
		);
		const [inputStart, inputEnd] = centeredWindow(input.length, cursor, Math.max(1, viewed ? 2 : ceiling - 2));
		const rows = [this.topRail(width, this.renderedTopHidden + inputStart, frame)];
		const rowMap = [0];
		for (let index = inputStart; index < inputEnd; index++) {
			rows.push(input[index] ?? "");
			rowMap.push(index + 1);
		}
		rows.push(rule(theme, width));
		rowMap.push(-1);
		const sourceStart = border + 1;
		const suggestions = lines.slice(sourceStart);
		const last = suggestions.at(-1);
		const hasCount = last !== undefined && /^\s*\(\d+\/\d+\)\s*$/u.test(stripTerminalSequences(last));
		const engineItems = hasCount ? suggestions.slice(0, -1) : suggestions;
		const selectedItem = this.selectedSuggestion();
		const panel = selectedItem ? this.suggestionPanel(selectedItem, width, theme) : [];
		const listWanted = engineItems.length + (hasCount ? 1 : 0);
		let viewerShown = false;
		if (viewed !== null) {
			// The viewer sits above the draft, so the list keeps its place under the cursor; it gets what the list leaves,
			// and a short terminal squeezes the list to its minimum before it squeezes the viewer.
			const spare = ceiling - rows.length - panel.length;
			let viewRows = spare - listWanted;
			if (viewRows < FILE_VIEW_MIN_ROWS) viewRows = spare - Math.min(listWanted, SUGGESTION_MIN_LIST_ROWS);
			if (viewRows >= 2) {
				viewerShown = true;
				viewed.rows = viewRows - 1;
				viewed.top = Math.min(viewed.top, lastFileViewTop(viewed.file, viewed.rows));
				rows.splice(
					1,
					0,
					...renderFileView(viewed.file, viewed.label, viewed.top, viewRows, width, theme),
					rule(theme, width),
				);
				rowMap.splice(1, 0, ...Array.from({ length: viewRows + 1 }, () => -1));
			}
		}
		const wanted = rows.length + listWanted + panel.length;
		const bodyRows = dockAdaptiveRows(this.dockHost, wanted - 1, viewerShown);
		const room = Math.max(1, bodyRows + 1 - rows.length);
		// A short dock keeps a few list rows and gives the panel what is left.
		const panelRows = Math.min(panel.length, Math.max(0, room - Math.min(listWanted, SUGGESTION_MIN_LIST_ROWS)));
		const listRoom = room - panelRows;
		// Slash rows are composed here from the engine's own list, so the tier applies on the next frame, the group word
		// sits at the row end where room allows, and a cut description ends in an ellipsis instead of a silent cut.
		const policy = tierPolicy();
		const list = this.suggestionEngine().autocompleteList;
		this.paintedList = { list, start: sourceStart };
		// An unarmed list has no focused row: the engine drew its window with no selection, so the range is read the same way.
		const armed = this.syncSuggestionArming();
		const keptIndex = list?.selectedIndex;
		if (!armed && list !== undefined) list.selectedIndex = -1;
		let range: { startIndex: number; endIndex: number } | undefined;
		try {
			range = list?.getVisibleRange();
		} finally {
			if (!armed && list !== undefined && keptIndex !== undefined) list.selectedIndex = keptIndex;
		}
		const focused = armed ? keptIndex : undefined;
		const visible = range ? (list?.filteredItems ?? []).slice(range.startIndex, range.endIndex) : [];
		const composed =
			range !== undefined &&
			visible.length > 0 &&
			visible.length === engineItems.length &&
			visible.every((item) => item.kind !== undefined && typeof item.value === "string");
		const rowRoom = Math.max(1, width - 4);
		const ellipsisWidth = visibleWidth(GLYPH.ellipsis);
		const cursorLeadWidth = visibleWidth(`${GLYPH.cursor} `);
		// Pi caps the name column at 32 cells, which cut `@` paths before their file name on a wide row; a file list's
		// column grows to its longest visible path, up to half the row, and a path still too long loses its folders first.
		const hasFileItem = visible.some((item) => item.file !== undefined);
		const labelWidths = hasFileItem ? visible.map((item) => visibleWidth(item.label ?? "")) : null;
		const widestPath = labelWidths !== null && labelWidths.length > 0 ? Math.max(...labelWidths) + 2 : 0;
		const column = Math.max(list?.getPrimaryColumnWidth() ?? 32, Math.min(Math.floor(rowRoom / 2), widestPath));
		const minDescription = 10;
		// The group words share one right-hand slot, shown on every row or none: descriptions keep this many cells first.
		const groupFloor = 40;
		const groupWidths =
			policy.listDescriptions === "all" ? visible.map((item) => (item.group ? visibleWidth(item.group) : 0)) : null;
		const groupSlot = groupWidths !== null && groupWidths.length > 0 ? Math.max(0, ...groupWidths) : 0;
		const groupsFit = groupSlot > 0 && rowRoom - 2 - Math.min(column, rowRoom - 4) - groupSlot - 2 >= groupFloor;
		const fitMeasured = (
			text: string,
			cells: number,
			knownWidth?: number | undefined,
		): { text: string; width: number } => {
			const w = knownWidth ?? visibleWidth(text);
			if (w <= cells) return { text, width: w };
			const cut = truncateToWidth(text, Math.max(0, cells - ellipsisWidth), "", false).trimEnd();
			const out = `${cut}${GLYPH.ellipsis}`;
			return { text: out, width: visibleWidth(out) };
		};
		// The focused row states its description inline at compact only when the detail rows cannot carry it.
		const focusedInline = panelRows < SUGGESTION_PANEL_ROWS;
		const slashRow = (item: Partial<SlashCompletionItem>, index: number, selected: boolean): string => {
			const lead = selected ? `${GLYPH.cursor} ` : "  ";
			const cells = Math.max(1, rowRoom - (selected ? cursorLeadWidth : 2));
			// A refused row keeps its reason at every tier, and a row without detail rows keeps its own description.
			const described =
				policy.listDescriptions === "all" ||
				item.disabledReason !== undefined ||
				item.path === undefined ||
				(selected && focusedInline);
			const description = described ? (item.description ?? "").replace(/[\r\n]+/gu, " ").trim() : "";
			const group = groupsFit ? (item.group ?? "") : "";
			const groupWidth = group ? (groupWidths?.[index] ?? visibleWidth(group)) : 0;
			const cell = Math.max(1, Math.min(column, cells - 2));
			const name = item.label || item.value || "";
			const nameWidth = item.label && labelWidths !== null ? labelWidths[index] : undefined;
			let label = "";
			let labelWidth = 0;
			let gap = "";
			let shown = "";
			let shownWidth = 0;
			let showGroup = false;
			const groupCells = groupWidth > 0 ? groupWidth + 2 : 0;
			if (description && cells - cell >= minDescription) {
				const maxLabel = Math.max(1, cell - 2);
				if (item.file !== undefined) {
					label = fitPathLabel(name, maxLabel);
					labelWidth = label === name && nameWidth !== undefined ? nameWidth : visibleWidth(label);
				} else {
					const fitted = fitMeasured(name, maxLabel, nameWidth);
					label = fitted.text;
					labelWidth = fitted.width;
				}
				gap = " ".repeat(Math.max(1, cell - labelWidth));
				let descriptionRoom = cells - labelWidth - gap.length;
				showGroup = group !== "" && descriptionRoom - groupCells >= minDescription;
				if (showGroup) descriptionRoom -= groupCells;
				const fittedDesc = fitMeasured(description, descriptionRoom);
				shown = fittedDesc.text;
				shownWidth = fittedDesc.width;
			} else if (description && item.disabledReason !== undefined) {
				// Too narrow for the description column: a refused row keeps its reason right after its name.
				const descWidth = visibleWidth(description);
				const resolvedNameWidth = nameWidth ?? visibleWidth(name);
				const reasonCells = Math.min(descWidth, Math.max(minDescription, cells - resolvedNameWidth - 2));
				const fittedLabel = fitMeasured(name, Math.max(1, cells - 2 - reasonCells), resolvedNameWidth);
				label = fittedLabel.text;
				labelWidth = fittedLabel.width;
				gap = "  ";
				const fittedDesc = fitMeasured(description, Math.max(1, cells - labelWidth - 2), descWidth);
				shown = fittedDesc.text;
				shownWidth = fittedDesc.width;
			} else if (item.file !== undefined) {
				label = fitPathLabel(name, cells);
				labelWidth = label === name && nameWidth !== undefined ? nameWidth : visibleWidth(label);
			} else {
				const fittedLabel = fitMeasured(name, cells, nameWidth);
				label = fittedLabel.text;
				labelWidth = fittedLabel.width;
			}
			const head = shown ? `${label}${gap}${shown}` : label;
			const headWidth = shown ? labelWidth + gap.length + shownWidth : labelWidth;
			const tail = showGroup
				? `${" ".repeat(Math.max(2, cells - headWidth - groupWidth))}${theme.fg("annotation", group)}`
				: "";
			if (selected) return `${theme.style("selectedOption", `${lead}${head}`, { bold: true })}${tail}`;
			return `${lead}${label}${shown ? theme.fg("menuDescription", `${gap}${shown}`) : ""}${tail}`;
		};
		const itemCount = composed ? visible.length : engineItems.length;
		const selected = composed
			? focused !== undefined && range !== undefined && focused >= range.startIndex && focused < range.endIndex
				? focused - range.startIndex
				: 0
			: Math.max(
					0,
					engineItems.findIndex((line) => stripTerminalSequences(line).trimStart().startsWith(`${GLYPH.cursor} `)),
				);
		const [start, end] = centeredWindow(itemCount, selected, Math.max(1, listRoom - (hasCount && listRoom > 1 ? 1 : 0)));
		const appendSuggestion = (line: string, sourceRow: number): void => {
			// The engine pads each list row to the full width, so only real content past the room earns an ellipsis.
			const overflows = visibleWidth(stripTerminalSequences(line).trimEnd()) > rowRoom;
			rows.push(
				padAnsi(
					`  ${truncateToWidth(theme.base("menuOption", line), rowRoom, overflows ? GLYPH.ellipsis : "", false)}`,
					width,
				),
			);
			rowMap.push(sourceRow);
		};
		for (let index = start; index < end; index++) {
			const line = composed
				? slashRow(visible[index] ?? {}, index, range !== undefined && range.startIndex + index === focused)
				: (engineItems[index] ?? "");
			appendSuggestion(line, sourceStart + index);
		}
		// The count row exists only when the list overflows, which is when the page keys move it.
		if (hasCount && listRoom > 1 && last !== undefined)
			appendSuggestion(
				// An open viewer owns the page keys, and the rail says so.
				viewerShown ? last.trimEnd() : `${last.trimEnd()}${theme.fg("keyboardHint", ` ${GLYPH.sep} PgUp/PgDn page`)}`,
				lines.length - 1,
			);
		for (const line of panel.slice(0, panelRows)) {
			rows.push(padAnsi(`  ${line}`, width));
			rowMap.push(-1);
		}
		while (rows.length < bodyRows + 1) {
			rows.push(" ".repeat(width));
			rowMap.push(-1);
		}
		rows.push(this.inputRail(width, this.renderedBottomHidden + input.length - inputEnd, frame));
		rowMap.push(-1);
		this.autocompleteRowMap = rowMap;
		return rows;
	}

	override handleMouse(event: Parameters<Editor["handleMouse"]>[0]): ReturnType<Editor["handleMouse"]> {
		if (event.type === "press") this.mousePressSeq += 1;
		if (
			this.dockCloseSpan !== null &&
			event.y === 0 &&
			event.x >= this.dockCloseSpan.start &&
			event.x < this.dockCloseSpan.end &&
			event.button === "left" &&
			!event.shift &&
			!event.ctrl &&
			!event.alt
		) {
			if (event.type === "press") {
				this.dockCloseHandler?.(dockTop(this.dockHost)?.markerId);
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}
		const marker = latestRail;
		if (
			marker &&
			event.y === this.latestRow() &&
			marker.onLatestColumn(event.x, event.width) &&
			event.button === "left" &&
			event.type === "press" &&
			marker.returnToLatest(this.dockHost)
		) {
			return { handled: true, render: false };
		}
		const docked = dockTop(this.dockHost);
		if (docked !== null && !docked.keepComposer) {
			const topOffset = docked.island ? 0 : 1;
			const bodyY = event.y - topOffset;
			const bodyX = event.x - PancodeEditor.DOCK_GUTTER;
			const contentWidth = Math.max(1, event.width - PancodeEditor.DOCK_GUTTER * 2);
			const bodyHeight = Math.max(0, event.height - topOffset - 1);
			if (bodyY >= 0 && bodyY < bodyHeight && bodyX >= 0 && bodyX < contentWidth) {
				const dockResult = docked.frame.handleDockMouse?.({
					...event,
					x: bodyX,
					y: bodyY,
					width: contentWidth,
					height: bodyHeight,
				});
				if (dockResult !== undefined) return dockResult;
			}
		}
		if (event.type === "wheel") {
			if (docked !== null || this.isShowingAutocomplete() || this.autocompleteRowMap !== null) return undefined;
			const metrics = this.getViewportMetrics();
			if (event.y < 1 || event.y > metrics.visibleLineCount || !metrics.overflowing) return undefined;
			const delta = event.wheelDelta ?? 0;
			const moved = delta !== 0 ? this.scrollBy(delta) : false;
			if (moved) {
				this.surfaceCache = null;
				this.revision += 1;
			}
			return { handled: true, render: moved };
		}
		if (
			event.type === "press" &&
			event.button === "left" &&
			!event.shift &&
			!event.ctrl &&
			!event.alt &&
			event.y === 1 &&
			this.renderedGhostVisible &&
			this.isCleanEmptyForSuggestion() &&
			this.suggestionChrome?.canShowGhostSuggestion?.() === true
		) {
			const ghost = this.suggestionChrome?.getGhostSuggestion?.() ?? null;
			if (ghost !== null && canFitGhostSuggestion(ghost, event.width)) {
				const rotated = this.suggestionChrome?.rotateGhostSuggestion?.() ?? null;
				if (rotated !== null) {
					this.surfaceCache = null;
					return { handled: true, render: true };
				}
			}
		}
		if (
			(docked === null && !this.isShowingAutocomplete() && this.autocompleteRowMap === null) ||
			(this.mouseController.isCaptured() && (event.type === "drag" || event.type === "release"))
		) {
			const mouseResult = this.mouseController.handleMouse(event);
			if (mouseResult !== undefined) return mouseResult;
		}
		this.surfaceCache = null;
		const rowMap = this.autocompleteRowMap;
		if (rowMap === null) {
			const before = this.draftSnapshot();
			try {
				return super.handleMouse(event);
			} finally {
				this.notifyDraftMutationIfChanged(before);
			}
		}
		const sourceRow = rowMap[event.y] ?? -1;
		if (sourceRow < 0) return event.type === "click" ? { handled: true } : undefined;
		const stale = this.suggestionsAreStale();
		const suggestion = this.paintedList !== null && sourceRow >= this.paintedList.start;
		// A provider can replace the list between a paint and a click. Its token
		// ranges belong to that new list, not the row the operator saw.
		if (suggestion && (stale || this.paintedList?.list !== this.suggestionEngine().autocompleteList)) {
			return { handled: true };
		}
		const gutter = suggestion || this.paintedList === null ? PancodeEditor.DOCK_GUTTER : 0;
		const before = this.getText();
		const snapshot = this.draftSnapshot();
		try {
			const result = super.handleMouse({
				...event,
				y: sourceRow,
				x: event.x - gutter,
				width: Math.max(1, event.width - 2 * gutter),
			});
			if (suggestion && result?.handled) {
				this.suggestionArmed = true;
				if (this.getText() !== before) {
					this.revision += 1;
					this.restoredDraft = false;
					this.trackEdit(before, false);
					this.reopenAfterCompletion();
				}
			}
			return result;
		} finally {
			this.notifyDraftMutationIfChanged(snapshot);
		}
	}

	private paintComposerBody(
		lines: string[],
		width: number,
		bodyEnd = lines.length - 1,
		baseRole: "inputText" | "menuOption" = "inputText",
		bodyStart = 1,
	): string[] {
		const theme = pancodeTheme();
		const key = `${baseRole}:${width}`;
		let paint = this.surfacePainters.get(key);
		if (paint === undefined) {
			if (this.surfacePainters.size >= 4) this.surfacePainters.clear();
			paint = createComposerSurfacePainter(theme, width, baseRole);
			this.surfacePainters.set(key, paint);
		}
		return lines.map((line, index) => {
			if (index < bodyStart || index >= bodyEnd) return line;
			const mark = leadingCopyMark(line);
			if (mark === undefined) return paint(line);
			return `${line.slice(0, mark.length)}${paint(line.slice(mark.length))}`;
		});
	}

	override invalidate(): void {
		this.topBorderCache = null;
		this.bottomBorderCache = null;
		this.surfaceCache = null;
		super.invalidate();
	}

	/** A docked menu or card holds the composer's rows. */
	isDocked(): boolean {
		return dockTop(this.dockHost) !== null;
	}

	/** A page borrows the viewport; an ordinary dock stays in flow. */
	isCanvasPage(): boolean {
		return dockTop(this.dockHost)?.canvas === true;
	}

	/** Read the physical scrollback boundary once on canvas entry, never on a composer keystroke. */
	canvasViewport(): ReturnType<TuiMainScreen["captureRenderState"]> | undefined {
		return this.dockHost instanceof TuiMainScreen ? this.dockHost.captureRenderState() : undefined;
	}

	/**
	 * The rows drawn past the box at rest. They lie over the last rows of the chat, so a growing draft or an open menu
	 * moves nothing on the page. A decision keeps those rows in view, because they are what it is about.
	 */
	coveredRows(): number {
		const docked = dockTop(this.dockHost);
		const decides = docked?.approval === true || docked?.canvas === true || docked?.frame.dockAwaitingInput?.() === true;
		return decides ? 0 : Math.max(0, this.renderedRows - MIN_EDITOR_ROWS);
	}

	override render(width: number, imageRows = 0): string[] {
		const rows = this.renderComposer(width, imageRows);
		this.renderedRows = rows.length;
		return rows;
	}

	private renderComposer(width: number, imageRows: number): string[] {
		if (this.renderedSkinEpoch !== skinEpoch()) {
			this.renderedSkinEpoch = skinEpoch();
			this.surfacePainters.clear();
			this.invalidate();
		}
		// The border and wrap need a few columns; narrower would overflow the stack.
		if (width < 3) {
			this.lastRenderWidth = width;
			this.renderedGhostVisible = false;
			return [" ".repeat(Math.max(0, width))];
		}
		this.autocompleteRowMap = null;
		this.paintedList = null;
		const docked = dockTop(this.dockHost);
		this.dockLatest = null;
		const latest = docked === null && latestRail?.scrolledBack(this.dockHost) === true;
		if (latest !== this.showLatest) {
			// A closing dock can otherwise replay a snapshot from the other side of the live edge.
			if (docked === null) this.dockSpring.reset();
			this.showLatest = latest;
			this.topBorderCache = null;
			this.surfaceCache = null;
		}
		const completing = this.isShowingAutocomplete();
		if (!completing) {
			this.armingList = null;
			this.suggestionStamp = null;
			this.fileViewOpen = false;
			this.fileView = null;
		}
		if (docked?.approval === true || docked?.keepComposer === true) {
			this.dockSpring.reset();
		} else if (docked === null && completing) {
			this.dockSpring.cancelCollapse();
		}
		this.lastRenderWidth = width;
		if (docked === null && !completing) {
			this.dockCloseSpan = null;
			const closing = this.dockSpring.closingLines(width, Math.max(1, this.getLines().length));
			if (closing !== null) {
				this.renderedGhostVisible = false;
				this.autocompleteRowMap = closing.map(() => -1);
				return this.paintComposerBody(closing, width, closing.length - 1, "menuOption");
			}
		}
		const theme = pancodeTheme();
		if (docked !== null && !docked.keepComposer) {
			if (this.mouseController.isCaptured()) this.mouseController.cancelCapture();
			this.renderedGhostVisible = false;
			this.resolveLoopSweepMotion(this.chrome.getLoops?.() ?? [], this.chrome.now?.() ?? Date.now(), false);
			const attention = docked.approval === true && docked.island !== true;
			const waiting = docked.approval === true || docked.frame.dockAwaitingInput?.() === true ? docked : null;
			const railMotion = this.resolveRailMotion(attention ? "attentionRail" : "composerRail", waiting);
			const rail = this.railState(attention, railMotion);
			const { lines, bodyEnd } = this.renderDock(docked, width, theme, rail, imageRows);
			this.autocompleteRowMap = lines.map(() => -1);
			return this.paintComposerBody(lines, width, bodyEnd, "menuOption");
		}
		const frame = this.readFrame(width, completing, docked !== null);
		const { text, mode, steer, compactDoor } = frame;
		const rawGhost =
			docked === null &&
			!completing &&
			!compactDoor &&
			steer === null &&
			this.isCleanEmptyForSuggestion() &&
			this.suggestionChrome?.canShowGhostSuggestion?.() === true
				? (this.suggestionChrome?.getGhostSuggestion?.() ?? null)
				: null;
		const visibleGhost = rawGhost !== null && canFitGhostSuggestion(rawGhost, width) ? rawGhost : null;
		this.renderedGhostVisible = visibleGhost !== null;
		let surfaceKey: string | null = null;
		if (
			docked === null &&
			!completing &&
			frame.railMotion === undefined &&
			this.railMotion === null &&
			this.loopSweepMotion === null &&
			!this.dockSpring.isAnimating()
		) {
			const cursor = this.getCursor();
			const selection = this.getSelection();
			const selectionKey = selection
				? `${selection.start.line}:${selection.start.col}-${selection.end.line}:${selection.end.col}`
				: "";
			const terminalRows = this.dockHost.terminal?.rows ?? 0;
			const ghostKey = visibleGhost !== null ? `${visibleGhost.kind}:${visibleGhost.index}:${visibleGhost.text}` : "";
			surfaceKey = `${frame.topKey}|${frame.bottomKey}|${terminalRows}|${this.revision}|${this.focused}|${cursor.line}:${cursor.col}|${this.getScrollOffset()}|${selectionKey}|${compactDoor}|${ghostKey}`;
			if (this.surfaceCache?.key === surfaceKey) return this.surfaceCache.lines;
		}
		this.setAutocompleteMaxVisible(PancodeEditor.suggestionListRows(this.dockHost));
		const list = this.syncSuggestionArming() ? undefined : this.suggestionEngine().autocompleteList;
		const keptIndex = list?.selectedIndex;
		// An unarmed list draws no cursor mark; the engine marks the row at its selected index.
		if (list !== undefined) list.selectedIndex = -1;
		let lines: string[];
		try {
			// Under an approval the draft sits in the dock's gutters, so it wraps at the width it is drawn in.
			lines = super.render(docked?.approval === true ? Math.max(1, width - PancodeEditor.DOCK_GUTTER * 2) : width);
		} finally {
			if (list !== undefined && keptIndex !== undefined) list.selectedIndex = keptIndex;
		}
		if (lines.length === 0) return lines;

		const steerFocused =
			(mode === "CONFIRM" || docked?.approval === true) && this.chrome.isApprovalSteerFocused?.() === true;
		if (text.length === 0 && lines[1]) {
			if (visibleGhost !== null) {
				lines[1] = renderGhostSuggestion(lines[1], width, theme, visibleGhost);
			} else {
				const prompt = steerFocused
					? `Steer ${this.approvalSteerLabel()}${GLYPH.ellipsis}`
					: steer
						? !steer.live
							? `${steer.agentId} ended. Esc returns this composer to PanCode.`
							: steer.queued
								? `${steer.agentId} is queued and can take a message once it starts.`
								: `Message for ${steer.agentId}${GLYPH.ellipsis}`
						: emptyPromptFor(mode);
				if (compactDoor) this.chrome.onCompactKeysDoorShown?.();
				lines[1] = renderEmptyPrompt(lines[1], width, theme, prompt, compactDoor);
			}
		}

		if (docked !== null) {
			const border = lines.indexOf("", 1);
			if (border < 1) return lines;
			const input = lines.slice(1, border);
			const cursor = Math.max(
				0,
				input.findIndex((line) => line.includes(FAKE_CURSOR_START)),
			);
			const [start, end] = centeredWindow(input.length, cursor, APPROVAL_DRAFT_ROWS);
			const showComposer = steerFocused || text.length > 0;
			const { card, cardBodyEnd, composer } = this.renderApproval(docked, width, theme, {
				rows: showComposer ? input.slice(start, end) : [],
				hiddenAbove: showComposer ? this.renderedTopHidden + start : 0,
				hiddenBelow: showComposer ? this.renderedBottomHidden + input.length - end : 0,
				focused: steerFocused,
			});
			this.autocompleteRowMap = [
				...card.map(() => -1),
				...composer.slice(0, -1).map((_, index) => start + index + 1),
				border,
			];
			return [
				...this.paintComposerBody(card, width, cardBodyEnd, "menuOption"),
				...this.paintComposerBody(composer, width, composer.length - 1, "inputText", 0),
			];
		}
		if (completing) return this.paintComposerBody(this.renderAutocompleteDock(lines, width, theme, frame), width);
		const drafted = lines.slice(1, -1);
		if (drafted.length > MAX_DRAFT_ROWS) {
			const cursor = drafted.findIndex((line) => line.includes(FAKE_CURSOR_START));
			const [start, end] = centeredWindow(drafted.length, Math.max(0, cursor), MAX_DRAFT_ROWS);
			this.renderedTopHidden += start;
			this.renderedBottomHidden += drafted.length - end;
			this.autocompleteRowMap = [0, ...drafted.slice(start, end).map((_, index) => start + index + 1), lines.length - 1];
			lines = ["", ...drafted.slice(start, end), ""];
		}
		lines[0] = this.topRail(width, this.renderedTopHidden, frame);
		lines[lines.length - 1] = this.inputRail(width, this.renderedBottomHidden, frame);
		const painted = this.paintComposerBody(lines, width);
		if (surfaceKey !== null) this.surfaceCache = { key: surfaceKey, lines: painted };
		return painted;
	}

	/**
	 * Preserve paste provenance for every immediate-send binding, including the
	 * alternate paths that invoke the submit controller without an Editor Enter.
	 */
	getTextForSubmit(visible = this.getText()): string {
		// Both the footer and the rails read this on every paint. Expand an opaque
		// marker only once per edit, including a paste with the same visible size.
		if (!visible.includes("[paste #")) {
			if (this.pasteExpansion !== null) {
				this.pasteExpansion = null;
				this.pasteExpansionEpoch += 1;
			}
		} else if (this.pasteExpansion?.revision !== this.revision || this.pasteExpansion.visible !== visible) {
			this.pasteExpansion = { revision: this.revision, visible, text: this.getExpandedText() };
			this.pasteExpansionEpoch += 1;
		}
		return guardPastedEditorOperator((this.pasteExpansion?.text ?? visible).trim(), visible, this.pastedBangOffsets);
	}

	/**
	 * Confirm the highlighted autocomplete suggestion through pi-tui's `Editor.confirmAutocomplete()`
	 * while preserving PanCode's arming, staleness, disabled-row, and `runsBare` command-row rules.
	 */
	override confirmAutocomplete(): "none" | "applied" | "submit" {
		if (!this.isShowingAutocomplete()) return "none";
		if (!this.syncSuggestionArming() || this.suggestionsAreStale()) {
			this.suggestionEngine().cancelAutocomplete?.();
			return "none";
		}
		const selected = this.selectedSuggestion();
		// A row that refuses keeps the list and the reason under it. Closing would strand a partial `/co` on the composer.
		if (selected?.disabledReason) return "applied";
		const textBefore = this.getText();
		const outcome = super.confirmAutocomplete();
		if (outcome === "none") return "none";
		this.revision += 1;
		const textAfter = this.getText();
		this.trackEdit(textBefore, false, textAfter);
		if (textAfter !== textBefore) this.restoredDraft = false;
		// A command row that runs bare is the one row Enter runs: `/con` Enter opens the context view.
		// A bare `/` typed no command, so its first row is not a choice: Enter only completes it.
		// SlashAutocompleteProvider returns command prefixes without the leading `/` (e.g. "con"), so
		// pi-tui's super.confirmAutocomplete() returns "applied" for those rows; check runsCommandRow
		// directly rather than gating on outcome === "submit".
		const typedCommand = /^\/(\S*)/u.exec(textBefore.trimStart())?.[1] ?? "";
		const runsCommandRow = selected?.kind === "command" && selected.runsBare === true && typedCommand.length > 0;
		if (runsCommandRow) return "submit";
		if (outcome === "submit") this.onChange?.(textAfter);
		// A slash row that left the line as typed (`/model claude-sonnet-5.5` typed in full) has nothing for
		// the operator to confirm, so the same Enter submits instead of being swallowed by the list.
		if (textBefore.trimStart().startsWith("/") && textAfter === textBefore && !this.isShowingAutocomplete()) {
			return "submit";
		}
		if (textAfter !== textBefore) this.reopenAfterCompletion();
		return "applied";
	}

	private reopenAfterCompletion(): void {
		if (cursorEndsDirectoryPath(this)) {
			// Directory rows are submenus on the same provider. Re-open immediately
			// after acceptance so ↑/↓ continues in the child tree without requiring
			// a second Tab. Pi's provider request remains the only completion path.
			super.handleInput("\t");
		} else if (cursorAwaitsSlashArgument(this)) {
			this.reopenSuggestions(true);
		}
	}

	/**
	 * Right on an `@` file row opens the viewer and on a folder row drills in; Left closes the viewer and the page keys
	 * scroll it. Up and Down stay with the list. Only an open `@` list owns these keys, so an empty composer never sees them.
	 */
	private handleFileViewKey(data: string): boolean {
		const keybindings = getKeybindings();
		const row = this.selectedFileRow();
		if (row === null) return false;
		if (keybindings.matches(data, "tui.editor.cursorRight")) {
			if (row.kind === "open-submenu") this.confirmAutocomplete();
			else this.fileViewOpen = true;
			return true;
		}
		const viewed = this.viewedFile();
		if (viewed === null) return false;
		if (keybindings.matches(data, "tui.editor.cursorLeft")) {
			// Closing drops the read, so Right shows the file as it is now, not as it was when first opened.
			this.fileViewOpen = false;
			this.fileView = null;
			return true;
		}
		const page = keybindings.matches(data, "tui.select.pageDown")
			? 1
			: keybindings.matches(data, "tui.select.pageUp")
				? -1
				: 0;
		if (page === 0) return false;
		const step = Math.max(1, viewed.rows - 1);
		viewed.top = Math.max(0, Math.min(lastFileViewTop(viewed.file, viewed.rows), viewed.top + page * step));
		return true;
	}

	/** The keys an `@` file row adds to the rail: Right to view or open it, and once viewing, Left and the page keys. */
	private fileRailHints(): HintEntry[] | null {
		const row = this.selectedFileRow();
		if (row === null) return null;
		const close: HintEntry = { key: "Esc", verb: "close list, keep text", short: "close list" };
		if (this.viewedFile() !== null)
			return [
				{ key: "PgUp/PgDn", verb: "scroll", critical: true },
				{ key: GLYPH.left, verb: "close view", short: "close" },
				{ key: "Tab", verb: "complete" },
				close,
			];
		const folder = row.kind === "open-submenu";
		return [
			{ key: "Tab", verb: "complete", critical: true },
			{ key: GLYPH.right, verb: folder ? "open folder" : "view file", short: folder ? "open" : "view" },
			close,
		];
	}

	/** Paste is always literal; a later deliberate key submits it. */
	override handleInput(data: string): void {
		const draftBefore = this.draftSnapshot();
		let acceptedGhost = false;
		try {
			this.dockSpring.cancelCollapse();
			this.revision += 1;
			if (this.restoredDraft && !this.bracketedPasteActive && (data === "/" || data === "!") && this.cursorAtEnd()) {
				this.parkedDraft = this.getExpandedText();
				this.restoredDraft = false;
				this.pastedBangOffsets.clear();
				super.setText("");
			}
			const openedPaste = data.includes("\x1b[200~");
			const closedPaste = data.includes("\x1b[201~");
			const pasteMutation = this.bracketedPasteActive || openedPaste;
			const textBeforeInput = this.getText();
			const keybindings = getKeybindings();
			this.autoOpenPending = false;
			if (this.handleFileViewKey(data)) return;
			if (this.isShowingAutocomplete() && keybindings.matches(data, "tui.select.confirm")) {
				if (this.confirmAutocomplete() === "applied") {
					if (this.parkedDraft !== null && this.getText().length === 0) this.setText("");
					return;
				}
			}
			const acceptsTab = keybindings.matches(data, "tui.input.tab");
			if (acceptsTab && this.hasRenderedGhostSuggestion() && this.suggestionChrome?.canShowGhostSuggestion?.() === true) {
				const ghost = this.suggestionChrome?.getGhostSuggestion?.() ?? null;
				const ghostVisible =
					ghost !== null && this.lastRenderWidth !== null && canFitGhostSuggestion(ghost, this.lastRenderWidth);
				if (ghostVisible) {
					const accepted = this.suggestionChrome?.acceptGhostSuggestion?.() ?? null;
					if (accepted !== null) {
						acceptedGhost = true;
						this.suppressDraftMutationNotify = true;
						try {
							this.setLiteralText(accepted);
						} finally {
							this.suppressDraftMutationNotify = false;
						}
						return;
					}
				}
			}
			if (!this.syncSuggestionArming() && this.isShowingAutocomplete()) {
				const moves = (["tui.select.up", "tui.select.down", "tui.select.pageUp", "tui.select.pageDown"] as const).some(
					(action) => keybindings.matches(data, action),
				);
				// Down moves into the list: it selects the first row rather than skipping it.
				if (moves) {
					this.suggestionArmed = true;
					return;
				}
				if (acceptsTab) this.suggestionArmed = true;
			}
			if (acceptsTab && this.suggestionsAreStale()) {
				this.suggestionEngine().cancelAutocomplete?.();
				if (this.getText().trimStart().startsWith("/")) {
					this.reopenSuggestions();
					return;
				}
			} else if (acceptsTab && this.isShowingAutocomplete() && this.selectedSuggestion()?.disabledReason) {
				// A row that refuses keeps the list and the reason under it. Closing would strand a partial `/co` on the composer.
				return;
			} else this.suggestionsAreStale();
			const killsText = KILL_ACTIONS.some((action) => keybindings.matches(data, action));
			const completingTab = this.isShowingAutocomplete() && acceptsTab;
			const revision = this.revision;
			const submit = this.onSubmit;
			// Pi decides whether Enter submits or inserts a newline. Guard only the
			// synchronous handoff, never the buffer, its cursor or its undo history.
			if (submit && (keybindings.matches(data, "tui.input.submit") || keybindings.matches(data, "tui.input.newLine"))) {
				this.onSubmit = (text) => {
					this.mouseController.cancelPendingPaste();
					submit(guardPastedEditorOperator(text, textBeforeInput, this.pastedBangOffsets));
				};
				try {
					super.handleInput(data);
				} finally {
					this.onSubmit = submit;
				}
			} else super.handleInput(data);
			// A submit callback can replace the draft, including its paste provenance.
			if (revision !== this.revision) return;
			if (killsText) this.followSuggestionsAfterKill(textBeforeInput);
			if (completingTab && this.getText() !== textBeforeInput) {
				this.reopenAfterCompletion();
			} else if (data === " " && !pasteMutation && !this.isShowingAutocomplete() && cursorAwaitsSlashArgument(this)) {
				// A space after a command or subcommand asks what comes next.
				this.reopenSuggestions(true);
			}
			const textAfterInput = this.getText();
			if (textAfterInput !== textBeforeInput) this.restoredDraft = false;
			this.trackEdit(
				textBeforeInput,
				pasteMutation ||
					(textAfterInput.includes("!") &&
						(keybindings.matches(data, "tui.editor.undo") ||
							keybindings.matches(data, "tui.editor.yank") ||
							keybindings.matches(data, "tui.editor.yankPop"))),
				textAfterInput,
			);
			if (openedPaste) this.bracketedPasteActive = true;
			if (closedPaste) this.bracketedPasteActive = false;
			if (this.parkedDraft !== null && this.getText().length === 0) this.setText("");
		} finally {
			if (!acceptedGhost) this.notifyDraftMutationIfChanged(draftBefore);
		}
	}

	override setText(text: string): void {
		const draftBefore = this.draftSnapshot();
		try {
			this.mouseController.cancelPendingPaste();
			this.mouseController.cancelCapture();
			this.revision += 1;
			this.autoOpenPending = false;
			this.pastedBangOffsets.clear();
			this.bracketedPasteActive = false;
			this.restoredDraft = false;
			this.boardSteer = null;
			const sent = this.sentSteer;
			this.sentSteer = null;
			// A refused steer comes back with the address it was sent with, and it hides again.
			if (sent !== null && text.trimStart().startsWith(`@${sent.runId}`)) {
				this.boardSteer = sent;
				super.setText(
					text
						.trimStart()
						.slice(sent.runId.length + 1)
						.trimStart(),
				);
				return;
			}
			if (text.length === 0 && this.parkedDraft !== null) {
				const parked = this.parkedDraft;
				this.parkedDraft = null;
				this.setRestoredText(parked);
				return;
			}
			super.setText(text);
		} finally {
			this.notifyDraftMutationIfChanged(draftBefore);
		}
	}
}
