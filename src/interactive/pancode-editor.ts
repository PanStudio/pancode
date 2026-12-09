// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { performance } from "node:perf_hooks";
import type { JobRecord } from "../core/job-types.js";
import { tierPolicy, tierRevision } from "../core/presentation-tier.js";
import {
	type ApplicationInputTui,
	Editor,
	getKeybindings,
	stripTerminalSequences,
	type TUI,
	TuiMainScreen,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../engine/tui.js";
import {
	type DockEntry,
	type DockSpringController,
	decisionRows,
	dockAdaptiveRows,
	dockBodyRows,
	dockCanvasRows,
	dockGrowthRows,
	dockSpringFor,
	dockTop,
} from "./dock.js";
import { guardPastedEditorOperator, remapPastedBangOffsets, startsWithPastedOperator } from "./editor-bash.js";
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
import { steerDraftToken } from "./editor-steer.js";
import { type FileView, lastFileViewTop, loadFileView, renderFileView } from "./file-viewer.js";
import { MOTION_BASE_MS, MOTION_SWEEP_MS, motionClockFor, tuiMotionAllowed } from "./motion.js";
import { centeredWindow, fitHintEntries, type HintEntry } from "./overlay-frame.js";
import type { ComposerMode, EditorChrome, RuleUnit } from "./pancode-editor-model.js";
import {
	APPROVAL_DRAFT_ROWS,
	composerMode,
	confirmRailHint,
	EMPTY_PROMPT,
	emptyPromptFor,
	FAKE_CURSOR_START,
	OVERLAY_RULE_BARE,
	OVERLAY_RULE_CHROME,
	renderEmptyPrompt,
	SHELL_RAIL_FORMS,
	SHELL_RAIL_LEARNED_FORMS,
} from "./pancode-editor-model.js";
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

export class PancodeEditor extends Editor {
	private pastedBangOffsets = new Set<number>();
	private bracketedPasteActive = false;
	private revision = 0;
	private renderedSkinEpoch = skinEpoch();
	private readonly surfacePainters = new Map<string, (line: string) => string>();
	private renderedBottomRail = "";
	private renderedTopHidden = 0;
	private renderedBottomHidden = 0;
	private topBorderCache: { key: string; line: string } | null = null;
	private bottomBorderCache: { key: string; line: string } | null = null;
	private surfaceCache: {
		key: string;
		lines: string[];
		topHidden: number;
		bottomHidden: number;
		bottomRail: string;
	} | null = null;
	private autocompleteDockOpen = false;
	/** Right opened the `@` viewer; it stays open while the list does and shows whichever file row is selected. */
	private fileViewOpen = false;
	/** The file the viewer last read, how far it has scrolled, and the body rows it drew. */
	private fileView: { file: FileView; label: string; top: number; rows: number } | null = null;
	private autocompleteRowMap: number[] | null = null;
	private autocompleteSourceStart = 0;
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
	private pastedOperatorTokens = new Set<string>();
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

	get draftRevision(): number {
		return this.revision;
	}

	/** Restored queues and external buffers are literal editor content. */
	setLiteralText(text: string): void {
		this.setText(text);
		this.pastedBangOffsets = new Set([...text.matchAll(/!/gu)].map((match) => match.index));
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

	/** Remember which run the board addressed this draft to. */
	markSteerTarget(run: { runId: string; agentId: string }): void {
		this.boardSteer = run;
	}

	/** Who this draft goes to if it steers a worker, and whether that worker is still running. */
	steerTarget(text = this.getText()): { agentId: string; live: boolean; queued: boolean } | null {
		if (this.boardSteer !== null) {
			// A slash command or shell line runs as itself, so it never reads as addressed.
			if (this.chrome.getDraftOperator?.(text)) return null;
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
		if (run === null || this.steerTarget(text) === null) return text;
		this.boardSteer = null;
		this.sentSteer = run;
		return `@${run.runId} ${text}`;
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
		const text = this.getText();
		const target = this.steerTarget(text);
		if (target === null) return null;
		if (this.boardSteer !== null) {
			this.boardSteer = null;
			this.revision += 1;
			return target.agentId;
		}
		this.setText(text.trimStart().replace(/^@\S+\s*/u, ""));
		return target.agentId;
	}

	/** Rail words for a draft that is not what the composer would normally hold, or empty. */
	private draftNote(width: number): string {
		if (this.parkedDraft !== null) return width >= 80 ? `DRAFT KEPT ${GLYPH.sep} back after this command` : "DRAFT KEPT";
		// Enter queues during a run, and the STEER beside this note already says so.
		if (this.restoredDraft) {
			if (width < 80) return "RESTORED";
			return this.chrome.isStreaming?.() === true
				? `RESTORED ${GLYPH.sep} / keeps it aside`
				: `RESTORED ${GLYPH.sep} Enter sends ${GLYPH.sep} / keeps it aside`;
		}
		return "";
	}

	override applyEdit(operation: Parameters<Editor["applyEdit"]>[0]): void {
		this.dockSpring.cancelCollapse();
		const before = this.getText();
		this.suggestionsAreStale();
		super.applyEdit(operation);
		if (operation !== "undo" && operation !== "deleteCharBackward" && operation !== "deleteCharForward") {
			this.followSuggestionsAfterKill(before);
		}
		this.revision += 1;
		this.pastedBangOffsets = remapPastedBangOffsets(before, this.getText(), this.pastedBangOffsets, operation === "undo");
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
	private composerRailMotion: EditorRailMotion | undefined = undefined;
	/** The primary loop's last start or due crossing, so the bottom rail sweeps once per fire and never on first paint. */
	private lastLoopFireToken: string | null = null;
	private loopFireInitialized = false;
	private loopSweepMotion: { startedAt: number; tone: PancodeToken } | null = null;

	constructor(
		tui: ApplicationInputTui,
		private readonly chrome: EditorChrome,
	) {
		super(tui, editorTheme(pancodeTheme()), { autocompleteMaxVisible: PancodeEditor.suggestionListRows(tui) });
		this.dockHost = tui;
		this.dockSpring = dockSpringFor(tui);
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
			const startedAt = nowMs;
			motionClockFor(this.dockHost).start("editor-rail-motion", {
				kind: "oneshot",
				onTick: (tickAt) => {
					if (this.railMotion === null || this.railMotion.startedAt !== startedAt) return false;
					if (tickAt - startedAt >= duration) {
						this.railMotion = null;
						return false;
					}
					return true;
				},
				onFinish: () => {
					if (this.railMotion?.startedAt === startedAt) this.railMotion = null;
				},
			});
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
			motionClockFor(this.dockHost).start("editor-loop-rail-sweep", {
				kind: "oneshot",
				onTick: (tickAt) => {
					if (this.loopSweepMotion === null || this.loopSweepMotion.startedAt !== startedAt) return false;
					if (tickAt - startedAt >= MOTION_SWEEP_MS) {
						this.loopSweepMotion = null;
						return false;
					}
					return true;
				},
				onFinish: () => {
					if (this.loopSweepMotion?.startedAt === startedAt) this.loopSweepMotion = null;
				},
			});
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
		const list = (this as unknown as { autocompleteList?: { getSelectedItem(): unknown } }).autocompleteList;
		const item = list?.getSelectedItem() as SlashCompletionItem | null | undefined;
		return item?.path ? item : null;
	}

	/** The selected row of an open `@` list when it is a file or folder on disk. */
	private selectedFileRow(): SlashCompletionItem | null {
		if (!super.isShowingAutocomplete() || !this.syncSuggestionArming()) return null;
		const item = this.suggestionEngine().autocompleteList?.getSelectedItem() as SlashCompletionItem | null | undefined;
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
			const items = (list as { items?: ReadonlyArray<SlashCompletionItem> }).items ?? [];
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
		const request = (this as unknown as { tryTriggerAutocomplete?: () => void }).tryTriggerAutocomplete;
		request?.call(this);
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

	private railState(mode: ComposerMode, motion?: EditorRailMotion): EditorRailState {
		return {
			yolo: this.chrome.getAutonomy?.() === "yolo",
			...(mode === "CONFIRM" ? { tone: "attentionRail" as const } : {}),
			...(motion !== undefined ? { motion } : {}),
		};
	}

	private queuedSummary(width: number, theme: PancodeTheme, compactOnly = false): string {
		const count = this.chrome.getQueuedFollowUpCount?.() ?? 0;
		if (count <= 0) return "";
		const base = `${theme.fg("attention", GLYPH.user)} ${theme.fg("draftState", `${count} queued`)}`;
		if (compactOnly || !tierPolicy().hintRow || width < 60) return base;
		const key = this.chrome.getQueueReviewKeyLabel?.() ?? null;
		if (!key) return base;
		return `${base}${theme.fg("separator", ` ${GLYPH.sep} `)}${theme.fg("keyboardHint", `${key} review`)}`;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		this.renderedTopHidden = hiddenLineCount;
		const text = this.getText();
		const mode = composerMode(this.chrome, text);
		const yolo = this.chrome.getAutonomy?.() === "yolo";
		const steer = mode === "CONFIRM" ? null : this.steerTarget(text);
		const draftOp =
			mode === "FOLLOW-UP" && text.length > 0 && steer === null ? (this.chrome.getDraftOperator?.(text) ?? "") : "";
		const noteKey =
			this.parkedDraft !== null ? "P" : this.restoredDraft ? (this.chrome.isStreaming?.() === true ? "RS" : "RI") : "";
		const queuedCount = this.chrome.getQueuedFollowUpCount?.() ?? 0;
		const queueKey = queuedCount > 0 ? (this.chrome.getQueueReviewKeyLabel?.() ?? "") : "";
		const steerKey = steer ? `${steer.agentId}\x01${steer.live ? 1 : 0}\x01${steer.queued ? 1 : 0}` : "";
		const railMotion = this.composerRailMotion;
		const cacheKey = `${width}|${hiddenLineCount}|${skinEpoch()}|${tierRevision()}|${mode}|${yolo ? 1 : 0}|${text.length > 0 ? 1 : 0}|${draftOp}|${steerKey}|${noteKey}|${queuedCount}|${queueKey}${this.railMotionKey(railMotion)}`;
		if (this.topBorderCache?.key === cacheKey) return this.topBorderCache.line;
		const theme = pancodeTheme();
		const rail = this.railState(mode, railMotion);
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
			const note = this.draftNote(width);
			left = [draftLabel, note ? theme.style("draftState", note, { bold: true }) : ""].filter(Boolean).join(separator);
		}
		let queued = this.queuedSummary(width, theme, false);
		const modeLabel = yolo ? theme.fg("yoloLabel", "YOLO") : "";
		let right = [position, queued, modeLabel].filter(Boolean).join(separator);
		const bothChrome = left && right ? OVERLAY_RULE_CHROME : OVERLAY_RULE_BARE;
		if (right && visibleWidth(left) + visibleWidth(right) + bothChrome > width) {
			queued = this.queuedSummary(width, theme, true);
			right = [position, queued, modeLabel].filter(Boolean).join(separator);
			if (modeLabel && visibleWidth(right) + bothChrome > width) right = modeLabel;
		}
		if (left) {
			const room = Math.max(1, width - (right ? visibleWidth(right) + OVERLAY_RULE_CHROME : OVERLAY_RULE_BARE));
			if (visibleWidth(left) > room) left = truncateToWidth(left, room, GLYPH.ellipsis, false);
		}
		if (right && !left) {
			const room = Math.max(1, width - OVERLAY_RULE_BARE);
			if (visibleWidth(right) > room) right = truncateToWidth(right, room, GLYPH.ellipsis, false);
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
		this.topBorderCache = { key: cacheKey, line };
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
		if (lead !== undefined && keysOnlyRoom === undefined && (lead.shell.length > 0 || lead.lines !== null)) {
			const leftOf = (shell: string | undefined): string =>
				[shell === undefined ? "" : this.paintShellUnit(theme, shell), lead.lines ?? ""].filter(Boolean).join(separator);
			const forms = lead.shell.length > 0 ? lead.shell : [undefined];
			const room = Math.max(
				1,
				width - (fittedRight ? visibleWidth(fittedRight) + OVERLAY_RULE_CHROME : OVERLAY_RULE_BARE),
			);
			let chosenLeft = "";
			for (const form of forms) {
				const candidate = leftOf(form);
				chosenLeft = candidate;
				if (visibleWidth(candidate) <= room) break;
			}
			if (visibleWidth(chosenLeft) > room) chosenLeft = truncateToWidth(chosenLeft, room, GLYPH.ellipsis, false);
			return renderEditorRail(
				theme,
				width,
				{
					...(chosenLeft ? { left: chosenLeft, leftRaw: true, leftLead: 1 } : {}),
					...(fittedRight ? { right: fittedRight, rightRaw: true } : {}),
				},
				rail,
			);
		}
		return renderEditorRail(theme, width, fittedRight ? { right: fittedRight, rightRaw: true } : {}, rail);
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

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		this.renderedBottomHidden = hiddenLineCount;
		const text = this.getText();
		const mode = composerMode(this.chrome, text);
		const yolo = this.chrome.getAutonomy?.() === "yolo";
		const showingAutocomplete = this.isShowingAutocomplete();
		const steer = mode === "CONFIRM" ? null : this.steerTarget(text);
		const hiddenTotal = this.renderedTopHidden + hiddenLineCount;
		// Plain single-line non-shell drafts without paste markers never have a shell or line-count lead.
		const needsLead =
			mode !== "CONFIRM" &&
			(hiddenTotal > 0 ||
				text.includes("[paste #") ||
				text.trimStart().startsWith("!") ||
				this.pastedBangOffsets.size > 0 ||
				this.pastedOperatorTokens.size > 0);
		let leadShellKind: "" | "shared" | "private" = "";
		let leadShellLearned = false;
		let leadLineCount = 0;
		if (needsLead) {
			// The lead reads the text Enter hands on (pastes expanded, a pasted `!` kept literal), so a one-line
			// `!echo 1[paste #1 +31 lines]` reads as the 31-line prompt Enter sends, not as a shell line (FX-11b).
			const submitted = this.getTextForSubmit();
			if (this.chrome.getDraftOperator?.(submitted) === "shell") {
				leadShellKind = submitted.trimStart().startsWith("!!") ? "private" : "shared";
				leadShellLearned = this.chrome.isShellDraftLearned?.() === true;
			}
			const count = submitted.split("\n").length;
			if (hiddenTotal > 0 || count > this.getLines().length) leadLineCount = count;
		}
		const inspection = mode === "CONFIRM" ? (this.chrome.getPermissionInspection?.() ?? "none") : "none";
		const terms = mode === "CONFIRM" ? (this.chrome.getPermissionTerms?.() ?? "closed") : "closed";
		const steerKey = steer ? `${steer.agentId}\x01${steer.live ? 1 : 0}\x01${steer.queued ? 1 : 0}` : "";
		const railMotion = this.composerRailMotion;
		// Modal keys own the rail's right end in this order: permission keys, steer keys, the completion list's keys.
		// Only a rail none of them claims carries the loop chip.
		const loopEligible = mode !== "CONFIRM" && !steer && !showingAutocomplete;
		const loops: readonly JobRecord[] = loopEligible ? (this.chrome.getLoops?.() ?? []) : [];
		const loopNow = loopEligible ? (this.chrome.now?.() ?? Date.now()) : 0;
		const loopSweep = loopEligible ? this.resolveLoopSweepMotion(loops, loopNow, true) : undefined;
		const loopKey = loopEligible ? loopRailCacheKey(loops, loopNow, width, tuiMotionAllowed()) : "";
		const bottomMotion = railMotion ?? loopSweep;
		const cacheKey = showingAutocomplete
			? null
			: `${width}|${hiddenLineCount}|${skinEpoch()}|${tierRevision()}|${mode}|${yolo ? 1 : 0}|${mode === "CONFIRM" ? `${text.length > 0 ? 1 : 0}|${inspection}|${terms}` : ""}|${steerKey}|${leadShellKind}|${leadShellLearned ? 1 : 0}|${leadLineCount}|${loopKey}${this.railMotionKey(railMotion)}${this.railMotionKey(loopSweep)}`;
		if (cacheKey !== null && this.bottomBorderCache?.key === cacheKey) {
			this.renderedBottomRail = this.bottomBorderCache.line;
			return this.renderedBottomRail;
		}
		const theme = pancodeTheme();
		const rail = this.railState(mode, bottomMotion);
		const scroll = hiddenLineCount > 0 ? `${GLYPH.down}${hiddenLineCount}` : "";
		const room = this.approvalLabelRoom(width);
		const hint =
			mode === "CONFIRM"
				? confirmRailHint(theme, Math.max(1, room - (scroll ? visibleWidth(scroll) + 3 : 0)) + 3, inspection, terms)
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
							Math.max(1, room - (scroll ? visibleWidth(scroll) + 3 : 0)),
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
								Math.max(1, room - (scroll ? visibleWidth(scroll) + 3 : 0)),
							)
						: "";
		const scrollCells = scroll ? visibleWidth(scroll) + 3 : 0;
		// A shell or line-count lead keeps half the rail; otherwise the chip may take the rail's whole right end.
		const loopRoom = Math.max(
			0,
			(leadShellKind !== "" || leadLineCount > 0
				? Math.floor((width - OVERLAY_RULE_CHROME) / 2)
				: width - OVERLAY_RULE_BARE) - scrollCells,
		);
		const loopChip = hint === "" ? renderLoopRailChip(loops, width, loopRoom, loopNow, { theme }) : null;
		const right = [
			scroll ? theme.fg("positionCount", scroll) : "",
			loopChip !== null ? loopChip.text : theme.base("keyboardHint", hint),
		]
			.filter(Boolean)
			.join(theme.fg("separator", ` ${GLYPH.sep} `));
		const shellForms = leadShellLearned ? SHELL_RAIL_LEARNED_FORMS : SHELL_RAIL_FORMS;
		const lead =
			mode === "CONFIRM"
				? undefined
				: {
						shell: leadShellKind === "" ? [] : shellForms[leadShellKind],
						lines: leadLineCount > 0 ? theme.fg("positionCount", `${leadLineCount} lines`) : null,
					};
		this.renderedBottomRail = this.bottomRail(
			width,
			theme,
			rail,
			right,
			(steer || showingAutocomplete) && mode !== "CONFIRM" ? room : undefined,
			lead,
		);
		if (cacheKey !== null) this.bottomBorderCache = { key: cacheKey, line: this.renderedBottomRail };
		return this.renderedBottomRail;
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
	): string {
		const separator = theme.fg("separator", ` ${GLYPH.sep} `);
		const yolo = rail.yolo ? { text: "YOLO", paint: (text: string) => theme.fg("yoloLabel", text) } : null;
		const required = yolo ? [yolo] : [];
		const choices = pending ? [[pending, ...required], required] : [required];
		const cells = (units: readonly RuleUnit[]): number =>
			units.reduce((sum, unit, index) => sum + visibleWidth(unit.text) + (index === 0 ? 0 : 3), 0);
		const chrome = (units: readonly RuleUnit[]): number => (units.length > 0 ? OVERLAY_RULE_CHROME : OVERLAY_RULE_BARE);
		let fitted: { title: string; units: readonly RuleUnit[] } | null = null;
		for (const units of choices) {
			const room = width - cells(units) - chrome(units);
			if (room <= 0) continue;
			const label = title.plain(room);
			if (visibleWidth(label) <= room) {
				fitted = { title: label, units };
				break;
			}
		}
		const room = width - cells(required) - chrome(required);
		const shown = fitted ?? {
			title: room > 0 ? truncateToWidth(title.plain(room), room, GLYPH.ellipsis, false) : "",
			units: required,
		};
		const right = shown.units.map((unit) => unit.paint(unit.text)).join(separator);
		return renderEditorRail(
			theme,
			width,
			{ left: shown.title ? title.paint(shown.title) : "", leftRaw: true, leftLead: 1, right, rightRaw: true },
			rail,
		);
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
		const mode = entry.island && rail.yolo ? theme.fg("yoloLabel", "YOLO") : "";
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
		const topRail = this.overlayRule(
			width,
			theme,
			rail,
			{
				plain: (titleRoom) => entry.frame.dockTitle({ room: titleRoom, actor: "" }),
				paint: (text) => theme.style(tone, text, { bold: true }),
			},
			pending,
		);
		const paddedBody = body.map((row) => padAnsi(`${pad}${row}${pad}`, width));
		// The dock's keys get the hint role like every other rail; unpainted, they took the terminal's own
		// foreground, which a light scheme such as Solarized sets below 4.5:1.
		const bottomRail = this.bottomRail(width, theme, rail, right, room);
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
		const rail: EditorRailState = { ...this.railState("CONFIRM"), tone: "composerRail" };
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
						...(keys ? { right: truncateToWidth(keys, keysRoom + downRoom, GLYPH.ellipsis, false), rightRaw: true } : {}),
					},
					rail,
				),
			],
		};
	}

	private renderAutocompleteDock(lines: string[], width: number, theme: PancodeTheme): string[] {
		// The border hook identifies the engine's exact row; labels and glyphs are never guessed.
		const border = lines.indexOf(this.renderedBottomRail, 1);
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
		const rows = [this.renderTopBorder(width, this.renderedTopHidden + inputStart)];
		const rowMap = [0];
		for (let index = inputStart; index < inputEnd; index++) {
			rows.push(input[index] ?? "");
			rowMap.push(index + 1);
		}
		rows.push(rule(theme, width));
		rowMap.push(-1);
		this.autocompleteSourceStart = border + 1;
		const suggestions = lines.slice(this.autocompleteSourceStart);
		const last = suggestions.at(-1);
		const hasCount = last !== undefined && /^\s*\(\d+\/\d+\)\s*$/u.test(stripTerminalSequences(last));
		const engineItems = hasCount ? suggestions.slice(0, -1) : suggestions;
		const selectedItem = this.selectedSuggestion();
		const panel = selectedItem ? this.suggestionPanel(selectedItem, width, theme) : [];
		let viewerShown = false;
		if (viewed !== null) {
			// The viewer sits above the draft, so the list keeps its place under the cursor; it gets what the list leaves,
			// and a short terminal squeezes the list to its minimum before it squeezes the viewer.
			const spare = ceiling - rows.length - panel.length;
			const listWanted = engineItems.length + (hasCount ? 1 : 0);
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
		const wanted = rows.length + engineItems.length + (hasCount ? 1 : 0) + panel.length;
		const bodyRows = dockAdaptiveRows(this.dockHost, wanted - 1, viewerShown);
		const room = Math.max(1, bodyRows + 1 - rows.length);
		// A short dock keeps a few list rows and gives the panel what is left.
		const panelRows = Math.min(
			panel.length,
			Math.max(0, room - Math.min(engineItems.length + (hasCount ? 1 : 0), SUGGESTION_MIN_LIST_ROWS)),
		);
		const listRoom = room - panelRows;
		// Slash rows are composed here from the engine's own list, so the tier applies on the next frame, the group word
		// sits at the row end where room allows, and a cut description ends in an ellipsis instead of a silent cut.
		const policy = tierPolicy();
		const list = this.suggestionEngine().autocompleteList as
			| {
					filteredItems?: ReadonlyArray<Partial<SlashCompletionItem>>;
					selectedIndex?: number;
					getVisibleRange?(): { startIndex: number; endIndex: number };
					getPrimaryColumnWidth?(): number;
			  }
			| undefined;
		// An unarmed list has no focused row: the engine drew its window with no selection, so the range is read the same way.
		const armed = this.syncSuggestionArming();
		const keptIndex = list?.selectedIndex;
		if (!armed && list !== undefined) list.selectedIndex = -1;
		let range: { startIndex: number; endIndex: number } | undefined;
		try {
			range = list?.getVisibleRange?.();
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
		// Pi caps the name column at 32 cells, which cut `@` paths before their file name on a wide row; a file list's
		// column grows to its longest visible path, up to half the row, and a path still too long loses its folders first.
		const widestPath = visible.some((item) => item.file !== undefined)
			? Math.max(...visible.map((item) => visibleWidth(item.label ?? "") + 2))
			: 0;
		const column = Math.max(list?.getPrimaryColumnWidth?.() ?? 32, Math.min(Math.floor(rowRoom / 2), widestPath));
		const minDescription = 10;
		// The group words share one right-hand slot, shown on every row or none: descriptions keep this many cells first.
		const groupFloor = 40;
		const groupSlot =
			policy.listDescriptions === "all" ? Math.max(0, ...visible.map((item) => visibleWidth(item.group ?? ""))) : 0;
		const groupsFit = groupSlot > 0 && rowRoom - 2 - Math.min(column, rowRoom - 4) - groupSlot - 2 >= groupFloor;
		const fit = (text: string, cells: number): string => {
			if (visibleWidth(text) <= cells) return text;
			const cut = truncateToWidth(text, Math.max(0, cells - visibleWidth(GLYPH.ellipsis)), "", false).trimEnd();
			return `${cut}${GLYPH.ellipsis}`;
		};
		// The focused row states its description inline at compact only when the detail rows cannot carry it.
		const focusedInline = panelRows < SUGGESTION_PANEL_ROWS;
		const slashRow = (item: Partial<SlashCompletionItem>, selected: boolean): string => {
			const lead = selected ? `${GLYPH.cursor} ` : "  ";
			const cells = Math.max(1, rowRoom - visibleWidth(lead));
			// A refused row keeps its reason at every tier, and a row without detail rows keeps its own description.
			const described =
				policy.listDescriptions === "all" ||
				item.disabledReason !== undefined ||
				item.path === undefined ||
				(selected && focusedInline);
			const description = described ? (item.description ?? "").replace(/[\r\n]+/gu, " ").trim() : "";
			const group = groupsFit ? (item.group ?? "") : "";
			const cell = Math.max(1, Math.min(column, cells - 2));
			const name = item.label || item.value || "";
			let label = fit(name, cells);
			let gap = "";
			let shown = "";
			let showGroup = false;
			const groupCells = group ? visibleWidth(group) + 2 : 0;
			if (description && cells - cell >= minDescription) {
				label = (item.file !== undefined ? fitPathLabel : fit)(name, Math.max(1, cell - 2));
				gap = " ".repeat(Math.max(1, cell - visibleWidth(label)));
				let descriptionRoom = cells - visibleWidth(label) - gap.length;
				showGroup = group !== "" && descriptionRoom - groupCells >= minDescription;
				if (showGroup) descriptionRoom -= groupCells;
				shown = fit(description, descriptionRoom);
			} else if (description && item.disabledReason !== undefined) {
				// Too narrow for the description column: a refused row keeps its reason right after its name.
				const reasonCells = Math.min(visibleWidth(description), Math.max(minDescription, cells - visibleWidth(name) - 2));
				label = fit(name, Math.max(1, cells - 2 - reasonCells));
				gap = "  ";
				shown = fit(description, Math.max(1, cells - visibleWidth(label) - 2));
			}
			const head = shown ? `${label}${gap}${shown}` : label;
			const tail = showGroup
				? `${" ".repeat(Math.max(2, cells - visibleWidth(head) - visibleWidth(group)))}${theme.fg("annotation", group)}`
				: "";
			if (selected) return `${theme.style("selectedOption", `${lead}${head}`, { bold: true })}${tail}`;
			return `${lead}${label}${shown ? theme.fg("menuDescription", `${gap}${shown}`) : ""}${tail}`;
		};
		const items = composed
			? visible.map((item, index) => slashRow(item, range !== undefined && range.startIndex + index === focused))
			: engineItems;
		const selected = Math.max(
			0,
			items.findIndex((line) => stripTerminalSequences(line).trimStart().startsWith(`${GLYPH.cursor} `)),
		);
		const [start, end] = centeredWindow(
			items.length,
			selected,
			Math.max(1, listRoom - (hasCount && listRoom > 1 ? 1 : 0)),
		);
		const appendSuggestion = (line: string, sourceRow: number): void => {
			const room = Math.max(1, width - 4);
			// The engine pads each list row to the full width, so only real content past the room earns an ellipsis.
			const overflows = visibleWidth(stripTerminalSequences(line).trimEnd()) > room;
			rows.push(
				padAnsi(
					`  ${truncateToWidth(theme.base("menuOption", line), room, overflows ? GLYPH.ellipsis : "", false)}`,
					width,
				),
			);
			rowMap.push(sourceRow);
		};
		for (let index = start; index < end; index++)
			appendSuggestion(items[index] ?? "", this.autocompleteSourceStart + index);
		if (items.length === 0) appendSuggestion(theme.fg("emptyState", "No suggestions to display"), -1);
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
		rows.push(this.renderBottomBorder(width, this.renderedBottomHidden + input.length - inputEnd));
		rowMap.push(-1);
		this.autocompleteRowMap = rowMap;
		return rows;
	}

	override handleMouse(event: Parameters<Editor["handleMouse"]>[0]): ReturnType<Editor["handleMouse"]> {
		this.surfaceCache = null;
		this.suggestionsAreStale();
		const rowMap = this.autocompleteRowMap;
		if (rowMap === null) return super.handleMouse(event);
		const sourceRow = rowMap[event.y] ?? -1;
		if (sourceRow < 0) return event.type === "click" ? { handled: true } : undefined;
		const before = this.getText();
		const result = super.handleMouse({
			...event,
			y: sourceRow,
			x: sourceRow >= this.autocompleteSourceStart ? event.x - 2 : event.x,
		});
		if (this.getText() !== before) this.autocompleteDockOpen = super.isShowingAutocomplete();
		return result;
	}

	override isShowingAutocomplete(): boolean {
		return this.autocompleteDockOpen || super.isShowingAutocomplete();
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
		return lines.map((line, index) => (index >= bodyStart && index < bodyEnd ? paint(line) : line));
	}

	override invalidate(): void {
		this.topBorderCache = null;
		this.bottomBorderCache = null;
		this.surfaceCache = null;
		super.invalidate();
	}

	override render(width: number, imageRows = 0): string[] {
		if (this.renderedSkinEpoch !== skinEpoch()) {
			this.renderedSkinEpoch = skinEpoch();
			this.surfacePainters.clear();
			this.invalidate();
		}
		// The border and wrap need a few columns; narrower would overflow the stack.
		if (width < 3) return [" ".repeat(Math.max(0, width))];
		return this.renderSurface(width, imageRows);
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

	private renderSurface(width: number, imageRows: number): string[] {
		this.autocompleteRowMap = null;
		this.autocompleteSourceStart = Number.POSITIVE_INFINITY;
		const safeWidth = Math.max(0, width);
		const text = this.getText();
		const mode = composerMode(this.chrome, text);
		const docked = dockTop(this.dockHost);
		if (docked?.approval === true || docked?.keepComposer === true) {
			this.dockSpring.reset();
		} else if (docked === null && this.isShowingAutocomplete()) {
			this.dockSpring.cancelCollapse();
		}
		if (docked === null && !this.isShowingAutocomplete()) {
			const closing = this.dockSpring.closingLines(safeWidth, Math.max(1, this.getLines().length));
			if (closing !== null) {
				this.autocompleteRowMap = closing.map(() => -1);
				return this.paintComposerBody(closing, safeWidth, closing.length - 1, "menuOption");
			}
		}
		this.composerRailMotion =
			docked === null || docked.keepComposer
				? this.resolveRailMotion(mode === "CONFIRM" ? "attentionRail" : "composerRail", null)
				: undefined;
		// A loop fire starts its rail sweep here too, so a warm surface cache cannot swallow the boundary.
		const loops = this.chrome.getLoops?.() ?? [];
		const loopNow = this.chrome.now?.() ?? Date.now();
		const loopSteer = mode === "CONFIRM" ? null : this.steerTarget(text);
		this.resolveLoopSweepMotion(
			loops,
			loopNow,
			docked === null && !this.isShowingAutocomplete() && mode !== "CONFIRM" && loopSteer === null,
		);
		let surfaceKey: string | null = null;
		if (
			docked === null &&
			!this.isShowingAutocomplete() &&
			this.composerRailMotion === undefined &&
			this.railMotion === null &&
			this.loopSweepMotion === null &&
			!this.dockSpring.isAnimating()
		) {
			const cursor = this.getCursor();
			const yolo = this.chrome.getAutonomy?.() === "yolo";
			const queuedCount = this.chrome.getQueuedFollowUpCount?.() ?? 0;
			const queueKey = queuedCount > 0 ? (this.chrome.getQueueReviewKeyLabel?.() ?? "") : "";
			const steer = loopSteer;
			const steerKey = steer ? `${steer.agentId}\x01${steer.live ? 1 : 0}\x01${steer.queued ? 1 : 0}` : "";
			const loopKey =
				mode !== "CONFIRM" && steer === null ? loopRailCacheKey(loops, loopNow, safeWidth, tuiMotionAllowed()) : "";
			const noteKey =
				this.parkedDraft !== null ? "P" : this.restoredDraft ? (this.chrome.isStreaming?.() === true ? "RS" : "RI") : "";
			const compactDoor =
				text.length === 0 && mode === "MESSAGE" && steer === null && this.chrome.showCompactKeysDoor?.() === true;
			const confirmKey =
				mode === "CONFIRM"
					? `${this.chrome.getPermissionInspection?.() ?? "none"}|${this.chrome.getPermissionTerms?.() ?? "closed"}`
					: "";
			const trimmedStart = text.length > 0 ? text.trimStart() : "";
			const draftOpKey =
				trimmedStart.length > 0 && (mode === "FOLLOW-UP" || trimmedStart.startsWith("!"))
					? (this.chrome.getDraftOperator?.(text) ?? "")
					: "";
			const shellLearned = trimmedStart.startsWith("!") && this.chrome.isShellDraftLearned?.() === true ? 1 : 0;
			const terminalRows = this.dockHost.terminal?.rows ?? 0;
			surfaceKey = `${safeWidth}|${terminalRows}|${skinEpoch()}|${tierRevision()}|${this.revision}|${this.focused ? 1 : 0}|${cursor.line}:${cursor.col}|${mode}|${yolo ? 1 : 0}|${queuedCount}|${queueKey}|${steerKey}|${noteKey}|${compactDoor ? 1 : 0}|${confirmKey}|${draftOpKey}|${shellLearned}|${loopKey}|${text}`;
			const cached = this.surfaceCache;
			if (cached !== null && cached.key === surfaceKey) {
				this.renderedTopHidden = cached.topHidden;
				this.renderedBottomHidden = cached.bottomHidden;
				this.renderedBottomRail = cached.bottomRail;
				return cached.lines;
			}
		}
		this.setAutocompleteMaxVisible(PancodeEditor.suggestionListRows(this.dockHost));
		const theme = pancodeTheme();
		if (docked !== null && !docked.keepComposer) {
			this.autocompleteDockOpen = false;
			const targetTone: PancodeToken = docked.approval && docked.island !== true ? "attentionRail" : "composerRail";
			const waiting = docked.approval === true || docked.frame.dockAwaitingInput?.() === true ? docked : null;
			const railMotion = this.resolveRailMotion(targetTone, waiting);
			const rail: EditorRailState = {
				yolo: this.chrome.getAutonomy?.() === "yolo",
				...(docked.approval && docked.island !== true ? { tone: "attentionRail" as const } : {}),
				...(railMotion !== undefined ? { motion: railMotion } : {}),
			};
			const { lines, bodyEnd } = this.renderDock(docked, safeWidth, theme, rail, imageRows);
			this.autocompleteRowMap = lines.map(() => -1);
			return this.paintComposerBody(lines, safeWidth, bodyEnd, "menuOption");
		}
		const list = this.syncSuggestionArming()
			? undefined
			: (this.suggestionEngine().autocompleteList as { selectedIndex?: number } | undefined);
		const keptIndex = list?.selectedIndex;
		// An unarmed list draws no cursor mark; the engine marks the row at its selected index.
		if (list !== undefined) list.selectedIndex = -1;
		let lines: string[];
		try {
			// Under an approval the draft sits in the dock's gutters, so it wraps at the width it is drawn in.
			lines = super.render(docked?.approval === true ? Math.max(1, safeWidth - PancodeEditor.DOCK_GUTTER * 2) : width);
		} finally {
			if (list !== undefined && keptIndex !== undefined) list.selectedIndex = keptIndex;
		}
		if (lines.length === 0) return lines;

		const steerFocused =
			(mode === "CONFIRM" || docked?.approval === true) && this.chrome.isApprovalSteerFocused?.() === true;
		if (text.length === 0 && lines[1]) {
			const addressed = mode === "CONFIRM" ? null : this.steerTarget(text);
			const prompt = steerFocused
				? `Steer ${this.approvalSteerLabel()}${GLYPH.ellipsis}`
				: addressed
					? !addressed.live
						? `${addressed.agentId} ended. Esc returns this composer to PanCode.`
						: addressed.queued
							? `${addressed.agentId} is queued and can take a message once it starts.`
							: `Message for ${addressed.agentId}${GLYPH.ellipsis}`
					: emptyPromptFor(mode);
			const compactDoor = mode === "MESSAGE" && prompt === EMPTY_PROMPT && this.chrome.showCompactKeysDoor?.() === true;
			if (compactDoor) this.chrome.onCompactKeysDoorShown?.();
			const next = lines.slice();
			next[1] = renderEmptyPrompt(lines[1], safeWidth, theme, prompt, compactDoor);
			lines = next;
		}

		if (docked !== null) {
			const border = lines.indexOf(this.renderedBottomRail, 1);
			if (border < 1) return lines;
			const input = lines.slice(1, border);
			const cursor = Math.max(
				0,
				input.findIndex((line) => line.includes(FAKE_CURSOR_START)),
			);
			const [start, end] = centeredWindow(input.length, cursor, APPROVAL_DRAFT_ROWS);
			const showComposer = steerFocused || text.length > 0;
			const { card, cardBodyEnd, composer } = this.renderApproval(docked, safeWidth, theme, {
				rows: showComposer ? input.slice(start, end) : [],
				hiddenAbove: showComposer ? this.renderedTopHidden + start : 0,
				hiddenBelow: showComposer ? this.renderedBottomHidden + input.length - end : 0,
				focused: steerFocused,
			});
			this.autocompleteSourceStart = Number.POSITIVE_INFINITY;
			this.autocompleteRowMap = [
				...card.map(() => -1),
				...composer.slice(0, -1).map((_, index) => start + index + 1),
				border,
			];
			return [
				...this.paintComposerBody(card, safeWidth, cardBodyEnd, "menuOption"),
				...this.paintComposerBody(composer, safeWidth, composer.length - 1, "inputText", 0),
			];
		}
		if (super.isShowingAutocomplete()) this.autocompleteDockOpen = true;
		if (text.length === 0) this.autocompleteDockOpen = false;
		if (!super.isShowingAutocomplete()) {
			this.fileViewOpen = false;
			this.fileView = null;
		}
		const rendered = this.autocompleteDockOpen ? this.renderAutocompleteDock(lines, safeWidth, theme) : lines;
		const painted = this.paintComposerBody(rendered, safeWidth);
		if (surfaceKey !== null && !this.autocompleteDockOpen) {
			this.surfaceCache = {
				key: surfaceKey,
				lines: painted,
				topHidden: this.renderedTopHidden,
				bottomHidden: this.renderedBottomHidden,
				bottomRail: this.renderedBottomRail,
			};
		}
		return painted;
	}

	/**
	 * Preserve paste provenance for every immediate-send binding, including the
	 * alternate paths that invoke the submit controller without an Editor Enter.
	 */
	getTextForSubmit(): string {
		const text = this.getExpandedText();
		return this.startsWithLiteralOperator() ? guardPastedEditorOperator(text) : text;
	}

	private startsWithLiteralOperator(): boolean {
		const visible = this.getText();
		return (
			startsWithPastedOperator(visible, this.pastedBangOffsets) ||
			[...this.pastedOperatorTokens].some((token) => visible.trimStart().startsWith(token))
		);
	}

	/**
	 * Confirm the highlighted autocomplete suggestion through pi-tui's `Editor.confirmAutocomplete()`
	 * while preserving PanCode's arming, staleness, disabled-row, and `runsBare` command-row rules.
	 */
	override confirmAutocomplete(): "none" | "applied" | "submit" {
		const armed = this.syncSuggestionArming();
		if (!armed) {
			if (super.isShowingAutocomplete()) {
				this.suggestionEngine().cancelAutocomplete?.();
				this.autocompleteDockOpen = false;
			}
			return "none";
		}
		if (this.suggestionsAreStale()) {
			this.suggestionEngine().cancelAutocomplete?.();
			this.autocompleteDockOpen = false;
			return "none";
		}
		if (this.isShowingAutocomplete() && this.selectedSuggestion()?.disabledReason) {
			// A row that refuses keeps the list and the reason under it. Closing would strand a partial `/co` on the composer.
			return "applied";
		}
		if (!this.isShowingAutocomplete()) return "none";
		const textBefore = this.getText();
		const selected = this.selectedSuggestion();
		this.autocompleteDockOpen = false;
		const outcome = super.confirmAutocomplete();
		if (outcome === "none") return "none";
		this.revision += 1;
		const textAfter = this.getText();
		this.pastedBangOffsets = remapPastedBangOffsets(textBefore, textAfter, this.pastedBangOffsets, false);
		if (textAfter !== textBefore) this.restoredDraft = false;
		// A command row that runs bare is the one row Enter runs: `/con` Enter opens the context view.
		// A bare `/` typed no command, so its first row is not a choice: Enter only completes it.
		// SlashAutocompleteProvider returns command prefixes without the leading `/` (e.g. "con"), so
		// pi-tui's super.confirmAutocomplete() returns "applied" for those rows; check runsCommandRow
		// directly rather than gating on outcome === "submit".
		const typedCommand = /^\/(\S*)/u.exec(textBefore.trimStart())?.[1] ?? "";
		const runsCommandRow = selected?.kind === "command" && selected.runsBare === true && typedCommand.length > 0;
		if (runsCommandRow) return "submit";
		if (outcome === "submit") {
			this.onChange?.(textAfter);
		}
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
		this.dockSpring.cancelCollapse();
		this.revision += 1;
		if (this.restoredDraft && !this.bracketedPasteActive && (data === "/" || data === "!") && this.cursorAtEnd()) {
			this.parkedDraft = this.getExpandedText();
			this.restoredDraft = false;
			this.pastedBangOffsets.clear();
			this.pastedOperatorTokens.clear();
			super.setText("");
		}
		const parkedBeforeInput = this.parkedDraft;
		const openedPaste = data.includes("\x1b[200~");
		const closedPaste = data.includes("\x1b[201~");
		const pasteMutation = this.bracketedPasteActive || openedPaste;
		const textBeforeInput = this.getText();
		const keybindings = getKeybindings();
		this.autoOpenPending = false;
		if (this.handleFileViewKey(data)) return;
		if (super.isShowingAutocomplete() && keybindings.matches(data, "tui.select.confirm")) {
			if (this.confirmAutocomplete() === "applied") {
				if (this.parkedDraft !== null && this.getText().length === 0) this.setText("");
				return;
			}
		}
		const armed = this.syncSuggestionArming();
		if (!armed && super.isShowingAutocomplete()) {
			const moves = (["tui.select.up", "tui.select.down", "tui.select.pageUp", "tui.select.pageDown"] as const).some(
				(action) => keybindings.matches(data, action),
			);
			// Down moves into the list: it selects the first row rather than skipping it.
			if (moves) {
				this.suggestionArmed = true;
				return;
			}
			if (keybindings.matches(data, "tui.input.tab")) this.suggestionArmed = true;
		}
		const acceptsTab = keybindings.matches(data, "tui.input.tab");
		if (acceptsTab && this.suggestionsAreStale()) {
			this.suggestionEngine().cancelAutocomplete?.();
			this.autocompleteDockOpen = false;
			if (this.getText().trimStart().startsWith("/")) {
				this.reopenSuggestions();
				return;
			}
		} else if (acceptsTab && this.isShowingAutocomplete() && this.selectedSuggestion()?.disabledReason) {
			// A row that refuses keeps the list and the reason under it. Closing would strand a partial `/co` on the composer.
			return;
		} else this.suggestionsAreStale();
		const killsText = KILL_ACTIONS.some((action) => keybindings.matches(data, action));
		const closesSuggestions = keybindings.matches(data, "tui.select.cancel") || acceptsTab;
		if (closesSuggestions) this.autocompleteDockOpen = false;
		// Pi expands and trims the buffer immediately before onSubmit. Envelope a
		// pasted bang draft for that synchronous handoff so the Bash parser can
		// distinguish it from a typed operator; the submit controller unwraps it
		// before sending the literal prompt onward.
		if (this.startsWithLiteralOperator() && keybindings.matches(data, "tui.input.submit")) {
			const pastedText = this.getTextForSubmit();
			this.pastedBangOffsets.clear();
			this.bracketedPasteActive = false;
			super.setText(pastedText);
			super.handleInput(data);
			return;
		}
		const completingTab = this.isShowingAutocomplete() && acceptsTab;
		const textBeforeCompletion = completingTab ? this.getText() : "";
		super.handleInput(data);
		if (killsText) this.followSuggestionsAfterKill(textBeforeInput);
		if (completingTab && this.getText() !== textBeforeCompletion) {
			this.reopenAfterCompletion();
		} else if (data === " " && !pasteMutation && !super.isShowingAutocomplete() && cursorAwaitsSlashArgument(this)) {
			// A space after a command or subcommand asks what comes next.
			this.reopenSuggestions(true);
		}
		const textAfterInput = this.getText();
		// A parked draft that came back during this key is still untouched.
		if (textAfterInput !== textBeforeInput && this.parkedDraft === parkedBeforeInput) this.restoredDraft = false;
		this.pastedBangOffsets = remapPastedBangOffsets(
			textBeforeInput,
			textAfterInput,
			this.pastedBangOffsets,
			pasteMutation,
		);
		if (openedPaste) this.bracketedPasteActive = true;
		if (closedPaste) this.bracketedPasteActive = false;
		if (this.parkedDraft !== null && this.getText().length === 0) this.setText("");
		if (pasteMutation && textAfterInput !== this.getExpandedText()) {
			// A large paste is represented by an opaque visible token. Remember the
			// inserted token through edits and undo, without depending on its format.
			let start = 0;
			while (
				start < textBeforeInput.length &&
				start < textAfterInput.length &&
				textBeforeInput[start] === textAfterInput[start]
			)
				start++;
			let oldEnd = textBeforeInput.length,
				end = textAfterInput.length;
			while (oldEnd > start && end > start && textBeforeInput[oldEnd - 1] === textAfterInput[end - 1]) {
				oldEnd--;
				end--;
			}
			const token = textAfterInput.slice(start, end).trimStart();
			if (token && !token.startsWith("!")) this.pastedOperatorTokens.add(token);
		}
	}

	override setText(text: string): void {
		this.revision += 1;
		this.autoOpenPending = false;
		this.autocompleteDockOpen = false;
		this.pastedOperatorTokens.clear();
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
	}
}
