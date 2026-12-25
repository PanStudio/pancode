// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tierPolicy, tierRevision } from "../core/presentation-tier.js";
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
import {
	type DockEntry,
	decisionRows,
	dockAdaptiveRows,
	dockBodyRows,
	dockCanvasRows,
	dockGrowthRows,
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
import { parseEditorSteerMention, steerDraftToken } from "./editor-steer.js";
import { type FileView, lastFileViewTop, loadFileView, renderFileView } from "./file-viewer.js";
import { centeredWindow, fitHintEntries, type HintEntry } from "./overlay-frame.js";
import type { ComposerVoice, EditorChrome, EditorSuggestionChrome } from "./pancode-editor-model.js";
import {
	APPROVAL_DRAFT_ROWS,
	canFitGhostSuggestion,
	composerMode,
	emptyPromptFor,
	FAKE_CURSOR_START,
	renderEmptyPrompt,
	renderGhostSuggestion,
} from "./pancode-editor-model.js";
import type { SlashCompletionItem } from "./slash-autocomplete.js";
import type { PancodeTheme } from "./theme/index.js";
import { edgeRow, editorTheme, fitPathLabel, GLYPH, onRaisedTheme, padAnsi, pancodeTheme } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";
import { createComposerSurfacePainter } from "./theme/yolo-surface.js";

/** Fewest rows the `@` viewer takes before the list gives up rows to it. */
const FILE_VIEW_MIN_ROWS = 6;

function sanitizeDictationText(text: string): string {
	// Strip terminal escape sequences and ASCII control bytes before rail painting or composer insertion.
	let out = "";
	for (const ch of stripTerminalSequences(text)) {
		const code = ch.charCodeAt(0);
		out += code < 0x20 || code === 0x7f ? " " : ch;
	}
	return out.replace(/\s+/gu, " ").trim();
}

export class PancodeEditor extends Editor {
	private pastedBangOffsets = new Set<number>();
	private pasteExpansion: { revision: number; visible: string; text: string } | null = null;
	private bracketedPasteActive = false;
	private revision = 0;
	private renderedSkinEpoch = skinEpoch();
	private readonly surfacePainters = new Map<string, (line: string) => string>();
	private renderedTopHidden = 0;
	private renderedBottomHidden = 0;
	private surfaceCache: { key: string; lines: string[] } | null = null;
	private renderedGhostVisible = false;
	private suggestionChrome: EditorSuggestionChrome | null = null;
	private lastRenderWidth: number | null = null;
	private suppressDraftMutationNotify = false;
	/** Right opened the `@` viewer; it stays open while the list does and shows whichever file row is selected. */
	private fileViewOpen = false;
	/** The file the viewer last read, how far it has scrolled, and the body rows it drew. */
	private fileView: { file: FileView; label: string; top: number; rows: number } | null = null;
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
	/** How many rows the last frame drew here. */
	private renderedRows = MIN_EDITOR_ROWS;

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
				const bridge = this as unknown as {
					state: { lines: string[]; cursorLine: number };
					setCursorCol(col: number): void;
				};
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
			return true;
		} finally {
			this.notifyDraftMutationIfChanged(before);
		}
	}

	/**
	 * Insert one final dictated transcript literally at the live cursor (single undo snapshot, pasted-bang guarded),
	 * spacing cleanly against neighboring characters on both sides of the cursor's line.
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
			return true;
		} finally {
			this.notifyDraftMutationIfChanged(before);
		}
	}

	/** Words for a draft that is not what the composer would normally hold, or empty. */
	private draftNote(width: number): string {
		if (this.voicePreview !== null) {
			const most = Math.max(12, Math.min(48, width - 26));
			const cut = this.voicePreview.length > most;
			return `${GLYPH.running} ${cut ? `${GLYPH.ellipsis}${this.voicePreview.slice(1 - most)}` : this.voicePreview}`;
		}
		if (this.parkedDraft !== null) return `draft kept ${GLYPH.sep} back after this command`;
		if (!this.restoredDraft) return "";
		// Enter queues during a run, and the footer already says so.
		const enter = this.chrome.getTurnPhase?.()?.kind === "streaming" ? "" : ` ${GLYPH.sep} Enter sends`;
		return `restored${enter} ${GLYPH.sep} / keeps it aside`;
	}

	override applyEdit(operation: Parameters<Editor["applyEdit"]>[0]): void {
		const draftBefore = this.draftSnapshot();
		try {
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
			{ autocompleteMaxVisible: PancodeEditor.suggestionListRows(tui), paddingX: PancodeEditor.DOCK_GUTTER },
		);
		this.dockHost = tui;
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

	/** Two-column gutter on each side of a docked body, the grid the chat and both edges share. */
	private static readonly DOCK_GUTTER = 2;

	private voice: ComposerVoice | null = null;

	/** What this box has to say; it draws no frame, so the footer's lower row says it. */
	composerVoice(): ComposerVoice | null {
		return this.voice;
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

	private readFrame() {
		const text = this.getText();
		const submitted = this.getTextForSubmit(text);
		const draftOp = this.chrome.getDraftOperator?.(submitted) ?? null;
		const target = this.steerTarget(submitted, draftOp);
		const willSteer = submitted.length > 0 && !draftOp && (target !== null || !parseEditorSteerMention(submitted));
		const mode = composerMode(this.chrome, willSteer);
		const steer = mode === "CONFIRM" ? null : target;
		const compactDoor =
			text.length === 0 && mode === "MESSAGE" && steer === null && this.chrome.showCompactKeysDoor?.() === true;
		return { text, submitted, mode, steer, draftOp, compactDoor };
	}

	/** Whose draft this is, the keys that work on it and where it stands, or null when the footer's own keys say it all. */
	private speak(
		width: number,
		completing: boolean,
		frame: ReturnType<PancodeEditor["readFrame"]>,
	): ComposerVoice | null {
		const { submitted, steer, draftOp } = frame;
		const theme = onRaisedTheme(pancodeTheme());
		const above = this.renderedTopHidden;
		const below = this.renderedBottomHidden;
		const lines = this.pasteExpansion === null ? this.getLines().length : this.pasteExpansion.text.split("\n").length;
		const cut = above + below > 0 || lines > this.getLines().length;
		const place = [
			above > 0 ? `${GLYPH.up}${above}` : "",
			below > 0 ? `${GLYPH.down}${below}` : "",
			cut ? `${lines} lines` : "",
		]
			.filter(Boolean)
			.join(" ");
		const note = this.draftNote(width);
		const shell = draftOp === "shell" ? (submitted.startsWith("!!") ? "private" : "shared") : null;
		const lead = steer
			? !steer.live
				? `${steer.agentId} ended`
				: steer.queued
					? `${steer.agentId} is queued`
					: `to ${steer.agentId}`
			: shell !== null && !completing
				? `${shell} shell`
				: note;
		const entries: readonly HintEntry[] = steer
			? [
					// Sending is what a typed steer is for, so a narrow row keeps it before it keeps the way out.
					...(steer.live && !steer.queued
						? [{ key: "Enter", verb: `send to ${steer.agentId}`, short: "send", critical: true }]
						: []),
					// A bare `cancel` beside a worker's name reads as stopping the worker, so the short form says back.
					{ key: "Esc", verb: "cancel steer, keep text", short: "back" },
				]
			: completing
				? this.suggestionKeys(frame.text)
				: shell !== null
					? [
							{ key: "Enter", verb: "runs it", short: "runs", critical: true },
							{
								key: shell === "shared" ? "Panos" : "Output",
								verb: shell === "shared" ? "sees the output" : "stays with you",
							},
						]
					: [];
		if (!lead && entries.length === 0 && !place) return null;
		const tone = steer && (!steer.live || steer.queued) ? "warning" : "draftState";
		const room = Math.max(1, width - PancodeEditor.DOCK_GUTTER * 2 - (place ? visibleWidth(place) + 2 : 0));
		const said = lead ? theme.style(tone, truncateToWidth(lead, room, GLYPH.ellipsis, false), { bold: true }) : "";
		const keys =
			entries.length > 0 ? fitHintEntries(entries, Math.max(1, room - (said ? visibleWidth(said) + 3 : 0))) : "";
		return {
			text: [said, keys ? theme.fg("keyboardHint", keys) : ""]
				.filter(Boolean)
				.join(theme.fg("separator", ` ${GLYPH.sep} `)),
			place: place ? theme.fg("positionCount", place) : "",
			owns: lead !== "" || entries.length > 0,
		};
	}

	/** An open list owns Tab, Enter and Esc. */
	private suggestionKeys(text: string): readonly HintEntry[] {
		if (!this.syncSuggestionArming())
			return [
				{ key: "Tab", verb: "complete", critical: true },
				{ key: "Enter", verb: "run as typed", short: "run" },
				{ key: "Esc", verb: "close list, keep text", short: "close list" },
			];
		// After a bare `/` Enter only completes the first row, so the row must not promise a run.
		const selected = this.selectedSuggestion();
		if (selected?.kind === "command" && selected.runsBare === true && /^\/\S/u.test(text.trimStart()))
			return [
				{ key: "Enter", verb: "run", critical: true },
				{ key: "Tab", verb: "complete" },
				{ key: "Esc", verb: "close list" },
			];
		return (
			this.fileRailHints() ?? [
				{ key: "Tab", verb: "complete", critical: true },
				{ key: "Esc", verb: "close list, keep text", short: "close list" },
			]
		);
	}

	/** Rendered height in terminal rows of the active dock surface, or 0 when no dock is mounted. */
	dockRenderedHeight(): number {
		return dockTop(this.dockHost) === null ? 0 : this.renderedRows;
	}

	/** A docked command or menu: its title on the band above it, its body below, its keys in the footer's lower row. */
	private renderDock(entry: DockEntry, width: number, imageRows: number): string[] {
		const theme = onRaisedTheme(pancodeTheme());
		const pad = " ".repeat(PancodeEditor.DOCK_GUTTER);
		const contentWidth = Math.max(1, width - PancodeEditor.DOCK_GUTTER * 2);
		const adaptive = entry.adaptive === true;
		const grows = adaptive || entry.frame.dockWantsGrowth?.() === true;
		const waits = entry.frame.dockAwaitingInput?.() === true;
		// An adaptive surface waiting on the operator's answer (the interview) may fill the screen, so its question reads whole.
		const fill = adaptive && waits;
		const bodyRows = entry.canvas
			? Math.max(1, dockCanvasRows(this.dockHost) - imageRows)
			: grows
				? dockGrowthRows(this.dockHost, fill)
				: dockBodyRows(this.dockHost);
		entry.frame.setRailRoom?.(contentWidth);
		if (entry.canvas) entry.frame.setDisplayedBodyRows?.(bodyRows);
		let body = entry.frame.renderDockBody(contentWidth, Math.max(1, bodyRows));
		// The frame pads to its budget, and blank rows above the keys say nothing. A short surface keeps the rows its content
		// has used so far, so a filter that narrows a list or a tab with less to show does not make the band jump. That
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
		const hint = entry.frame.dockHint(contentWidth + 4)?.trim();
		this.voice = {
			text: hint ? theme.fg("keyboardHint", truncateToWidth(hint, contentWidth, GLYPH.ellipsis, false)) : "",
			place: "",
			owns: true,
		};
		const rows = body.map((row) => padAnsi(`${pad}${row}${pad}`, width));
		if (entry.island) return rows;
		// A question holds the keyboard like a card does, so the band says it waits for the operator. The title shortens
		// before that goes.
		const wait = waits
			? `${theme.fg("attention", GLYPH.phaseBlocked)} ${theme.style("decisionCue", "waiting for you", { bold: true })}`
			: "";
		const room = contentWidth - (wait ? visibleWidth(wait) + 2 : 0);
		const title = truncateToWidth(entry.frame.dockTitle({ room, actor: "" }), room, GLYPH.ellipsis, false);
		return [
			edgeRow(theme, theme.style(entry.frame.dockTone() ?? "sectionHeading", title, { bold: true }), wait, width),
			...rows,
		];
	}

	/** Who a steer typed under the card goes to: the asking worker, else the main actor. */
	private approvalSteerLabel(): string {
		const target = this.chrome.getApprovalSteerTarget?.();
		return target?.kind === "worker" ? target.agentId : (this.chrome.getApprovalActor?.() ?? "") || "Panos";
	}

	/**
	 * A permission card, decisions first (7.4), over the draft when there is one. The card draws its own frame; its place
	 * in the queue and any key it has no room for stand in the footer's lower row. While the operator steers, focus is in
	 * the draft below and the card stays visible but dimmed; Esc returns focus to the card and keeps the text.
	 */
	private renderApproval(entry: DockEntry, width: number, draft: readonly string[], focused: boolean): string[] {
		const theme = onRaisedTheme(pancodeTheme());
		const pad = " ".repeat(PancodeEditor.DOCK_GUTTER);
		const contentWidth = Math.max(1, width - PancodeEditor.DOCK_GUTTER * 2);
		entry.frame.setRailRoom?.(contentWidth);
		const card = entry.frame.renderDockBody(contentWidth, Math.max(1, decisionRows(this.dockHost) + 1 - draft.length));
		// The frame pads every body to its budget; a card owes no blank rows below its edge.
		let end = card.length;
		while (end > 1 && stripTerminalSequences(card[end - 1] ?? "").trim() === "") end -= 1;
		const cardKeys = visibleWidth(entry.frame.dockHint(contentWidth + 4) ?? "");
		const lead = focused
			? theme.style("draftState", `to ${this.approvalSteerLabel()}`, { bold: true })
			: entry.frame.dockTitle({ room: Math.max(1, contentWidth - (cardKeys > 0 ? cardKeys + 3 : 0)), actor: "" });
		const room = Math.max(1, contentWidth - (lead ? visibleWidth(lead) + 3 : 0));
		const keys = focused
			? fitHintEntries(
					[
						{ key: this.chrome.getSubmitKeyLabel?.() ?? "Enter", verb: "send steer", short: "send", critical: true },
						{ key: "Esc", verb: "back to card", short: "card", critical: true },
					],
					room,
				)
			: (entry.frame.dockHint(room + 4) ?? "").trim();
		this.voice = {
			text: [lead, keys ? theme.fg("keyboardHint", keys) : ""]
				.filter(Boolean)
				.join(theme.fg("separator", ` ${GLYPH.sep} `)),
			place: "",
			owns: true,
		};
		return card
			.slice(0, end)
			.map((row) => padAnsi(`${pad}${focused ? theme.fg("annotation", stripTerminalSequences(row)) : row}${pad}`, width));
	}

	/** The open list, on a band of its own over the last rows of the chat: the line being typed stays where it is. */
	private renderSuggestions(suggestions: readonly string[], inputRows: number, width: number): string[] {
		const theme = pancodeTheme();
		const raised = onRaisedTheme(theme);
		// The list opens compact and grows with its rows toward the growth ceiling; an open viewer takes the full height.
		const viewed = this.viewedFile();
		const ceiling = dockGrowthRows(this.dockHost, viewed !== null) - inputRows;
		const last = suggestions.at(-1);
		const hasCount = last !== undefined && /^\s*\(\d+\/\d+\)\s*$/u.test(stripTerminalSequences(last));
		const engineItems = hasCount ? suggestions.slice(0, -1) : suggestions;
		const selectedItem = this.selectedSuggestion();
		const panel = selectedItem ? this.suggestionPanel(selectedItem, width, theme) : [];
		const listWanted = engineItems.length;
		const rows: string[] = [];
		if (viewed !== null) {
			// The list keeps its place over the draft; the viewer gets what the list leaves, and a short terminal squeezes the
			// list to its minimum before it squeezes the viewer.
			const spare = ceiling - 1 - panel.length;
			let viewRows = spare - listWanted;
			if (viewRows < FILE_VIEW_MIN_ROWS) viewRows = spare - Math.min(listWanted, SUGGESTION_MIN_LIST_ROWS);
			if (viewRows >= 2) {
				viewed.rows = viewRows - 1;
				viewed.top = Math.min(viewed.top, lastFileViewTop(viewed.file, viewed.rows));
				rows.push(...renderFileView(viewed.file, viewed.label, viewed.top, viewRows, width, raised));
			}
		}
		const room = Math.max(1, ceiling - 1 - rows.length);
		// A short dock keeps a few list rows and gives the panel what is left.
		const panelRows = Math.min(panel.length, Math.max(0, room - Math.min(listWanted, SUGGESTION_MIN_LIST_ROWS)));
		const listRoom = room - panelRows;
		// Slash rows are composed here from the engine's own list, so the tier applies on the next frame, the group word
		// sits at the row end where room allows, and a cut description ends in an ellipsis instead of a silent cut.
		const policy = tierPolicy();
		const list = this.suggestionEngine().autocompleteList;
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
		const [start, end] = centeredWindow(itemCount, selected, Math.max(1, listRoom));
		const count = hasCount ? stripTerminalSequences(last).trim().slice(1, -1) : "";
		rows.push(
			edgeRow(
				raised,
				raised.style(
					"sectionHeading",
					hasFileItem ? "Files" : this.getText().trimStart().startsWith("/") ? "Commands" : "Suggestions",
					{
						bold: true,
					},
				),
				count ? raised.fg("positionCount", count) : "",
				width,
			),
		);
		for (let index = start; index < end; index++) {
			const line = composed
				? slashRow(visible[index] ?? {}, index, range !== undefined && range.startIndex + index === focused)
				: (engineItems[index] ?? "").slice(PancodeEditor.DOCK_GUTTER);
			// The engine pads each list row to the full width, so only real content past the room earns an ellipsis.
			const overflows = visibleWidth(stripTerminalSequences(line).trimEnd()) > rowRoom;
			const fitted = truncateToWidth(theme.base("menuOption", line), rowRoom, overflows ? GLYPH.ellipsis : "", false);
			rows.push(padAnsi(`  ${fitted}`, width));
		}
		for (const line of panel.slice(0, panelRows)) rows.push(padAnsi(`  ${line}`, width));
		return rows;
	}

	/** A click answers a choice of an open card or menu; everywhere else the pointer selects text. */
	override handleMouse(event: Parameters<Editor["handleMouse"]>[0]): ReturnType<Editor["handleMouse"]> {
		const docked = dockTop(this.dockHost);
		if (docked === null || docked.keepComposer) return undefined;
		const y = event.y - (docked.island ? 0 : 1);
		const x = event.x - PancodeEditor.DOCK_GUTTER;
		const width = Math.max(1, event.width - PancodeEditor.DOCK_GUTTER * 2);
		const height = Math.max(0, event.height - (docked.island ? 0 : 1));
		if (y < 0 || y >= height || x < 0 || x >= width) return undefined;
		return docked.frame.handleDockMouse?.({ ...event, x, y, width, height });
	}

	private paintComposerBody(
		lines: readonly string[],
		width: number,
		baseRole: "inputText" | "menuOption" = "inputText",
	): string[] {
		const theme = pancodeTheme();
		const key = `${baseRole}:${width}`;
		let paint = this.surfacePainters.get(key);
		if (paint === undefined) {
			if (this.surfacePainters.size >= 4) this.surfacePainters.clear();
			paint = createComposerSurfacePainter(theme, width, baseRole);
			this.surfacePainters.set(key, paint);
		}
		return lines.map((line) => {
			const mark = leadingCopyMark(line);
			return mark === undefined ? paint(line) : `${line.slice(0, mark.length)}${paint(line.slice(mark.length))}`;
		});
	}

	override invalidate(): void {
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
		this.voice = null;
		this.renderedGhostVisible = false;
		this.lastRenderWidth = width;
		// The bar and wrap need a few columns; narrower would overflow the stack.
		if (width < 3) return [" ".repeat(Math.max(0, width))];
		const docked = dockTop(this.dockHost);
		const completing = this.isShowingAutocomplete();
		if (!completing) {
			this.armingList = null;
			this.suggestionStamp = null;
			this.fileViewOpen = false;
			this.fileView = null;
		}
		if (docked !== null && !docked.keepComposer) {
			return this.paintComposerBody(this.renderDock(docked, width, imageRows), width, "menuOption");
		}
		const theme = pancodeTheme();
		const frame = this.readFrame();
		const { text, mode, steer, compactDoor } = frame;
		const room = Math.max(1, width - PancodeEditor.DOCK_GUTTER * 2);
		const ghost =
			docked === null &&
			!completing &&
			!compactDoor &&
			steer === null &&
			this.isCleanEmptyForSuggestion() &&
			this.suggestionChrome?.canShowGhostSuggestion?.() === true
				? (this.suggestionChrome?.getGhostSuggestion?.() ?? null)
				: null;
		const visibleGhost = ghost !== null && canFitGhostSuggestion(ghost, room) ? ghost : null;
		this.renderedGhostVisible = visibleGhost !== null;
		const attention = mode === "CONFIRM" || (this.chrome.getYoloMode?.() ?? null) !== null;
		let surfaceKey: string | null = null;
		if (docked === null && !completing) {
			const cursor = this.getCursor();
			const selection = this.getSelection();
			surfaceKey = JSON.stringify([
				width,
				skinEpoch(),
				mode,
				attention,
				steer,
				this.dockHost.terminal?.rows,
				this.revision,
				this.focused,
				cursor,
				this.getScrollOffset(),
				selection,
				compactDoor,
				visibleGhost,
			]);
			if (this.surfaceCache?.key === surfaceKey) {
				this.voice = this.speak(width, false, frame);
				return this.surfaceCache.lines;
			}
		}
		this.setAutocompleteMaxVisible(PancodeEditor.suggestionListRows(this.dockHost));
		const list = this.syncSuggestionArming() ? undefined : this.suggestionEngine().autocompleteList;
		const keptIndex = list?.selectedIndex;
		// An unarmed list draws no cursor mark; the engine marks the row at its selected index.
		if (list !== undefined) list.selectedIndex = -1;
		let lines: string[];
		try {
			lines = super.render(width);
		} finally {
			if (list !== undefined && keptIndex !== undefined) list.selectedIndex = keptIndex;
		}
		const border = lines.indexOf("", 1);
		if (border < 1) return lines;
		let drafted = lines.slice(1, border);
		const steerFocused =
			(mode === "CONFIRM" || docked?.approval === true) && this.chrome.isApprovalSteerFocused?.() === true;
		if (text.length === 0 && drafted[0] !== undefined) {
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
			drafted[0] =
				visibleGhost !== null
					? renderGhostSuggestion(drafted[0], room, theme, visibleGhost)
					: renderEmptyPrompt(drafted[0], room, theme, prompt, compactDoor);
		}
		const most = docked !== null ? APPROVAL_DRAFT_ROWS : this.fileViewOpen ? 2 : MAX_DRAFT_ROWS;
		if (drafted.length > most) {
			const cursor = drafted.findIndex((line) => line.includes(FAKE_CURSOR_START));
			const [start, end] = centeredWindow(drafted.length, Math.max(0, cursor), most);
			this.renderedTopHidden += start;
			this.renderedBottomHidden += drafted.length - end;
			drafted = drafted.slice(start, end);
		}
		// The same bar a sent prompt has in the chat, in the padding column, so a copied draft is only its text.
		const bar = theme.fg(attention ? "attentionRail" : "composerRail", GLYPH.userBar);
		const box = this.paintComposerBody(
			drafted.map((line) => {
				const mark = leadingCopyMark(line)?.length ?? 0;
				return `${line.slice(0, mark)}${bar}${line.slice(mark + 1)}`;
			}),
			width,
		);
		if (docked !== null) {
			const draft = steerFocused || text.length > 0 ? box : [];
			return [
				...this.paintComposerBody(this.renderApproval(docked, width, draft, steerFocused), width, "menuOption"),
				...draft,
			];
		}
		this.voice = this.speak(width, completing, frame);
		if (completing) {
			const menu = this.renderSuggestions(lines.slice(border + 1), box.length, width);
			return [...this.paintComposerBody(menu, width, "menuOption"), ...box];
		}
		if (surfaceKey !== null) this.surfaceCache = { key: surfaceKey, lines: box };
		return box;
	}

	/**
	 * Preserve paste provenance for every immediate-send binding, including the
	 * alternate paths that invoke the submit controller without an Editor Enter.
	 */
	getTextForSubmit(visible = this.getText()): string {
		// The composer reads this on every paint. Expand an opaque
		// marker only once per edit, including a paste with the same visible size.
		if (!visible.includes("[paste #")) {
			if (this.pasteExpansion !== null) {
				this.pasteExpansion = null;
			}
		} else if (this.pasteExpansion?.revision !== this.revision || this.pasteExpansion.visible !== visible) {
			this.pasteExpansion = { revision: this.revision, visible, text: this.getExpandedText() };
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
				this.onSubmit = (text) => submit(guardPastedEditorOperator(text, textBeforeInput, this.pastedBangOffsets));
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
