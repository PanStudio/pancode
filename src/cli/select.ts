// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The arrow-key prompts for `pancode configure`: a one-of-many picker, a
 * many-of-many picker, and a single-line text field.
 *
 * Every other prompt in this CLI is a readline line-prompt from `./ask.ts`, and
 * that is still the fallback: raw mode needs a terminal on both ends, and a
 * scripted run, a pipe, or a dumb terminal has neither. `canSelect()` answers
 * whether the interactive path is available, and callers keep the numbered
 * prompt for when it is not, so no invocation loses a way to answer.
 *
 * The escape key is the whole point. A readline menu can only be left by typing
 * the token that means "back", which the screen has to teach; Escape is the key
 * a person already presses. It arrives as a plain keypress here because raw mode
 * turns off the terminal's own line discipline, which is also why Ctrl-C has to
 * be handled by hand: with `setRawMode(true)` no SIGINT is raised and an
 * unhandled Ctrl-C would simply do nothing.
 *
 * The text field exists for the same reason. A wizard whose list steps go back
 * on Escape and whose typed steps do not is worse than one that never offered
 * Escape at all, and readline cannot report the key: it is the start of every
 * arrow sequence, so readline waits half a second and then discards it.
 */
import { emitKeypressEvents } from "node:readline";
import chalk from "chalk";

import { column, displayWidth, terminalColumns, truncate, wrapCells } from "./text-layout.js";

export interface SelectChoice<T> {
	value: T;
	label: string;
	/** Dim text after the label, for what the entry covers. */
	hint?: string;
	/** Optional group heading drawn above the first visible row in this section. */
	section?: string;
	/** Ticked when a multi-select opens. Ignored by the one-of-many picker. */
	checked?: boolean;
}

/** Lines above a prompt, already styled by the caller. An empty string is a bare rail. */
type PromptHeading = string | ReadonlyArray<string>;

export interface SelectOptions<T> {
	heading?: PromptHeading;
	choices: ReadonlyArray<SelectChoice<T>>;
	/** Index the cursor opens on, clamped into range. */
	initialIndex?: number;
	/** Prefix on every rendered line, so the picker sits on the presenter's rail. */
	railPrefix?: string;
	/** Word for leaving the menu, shown in the key legend. Omit to hide it. */
	backLabel?: string;
	/** Rows to show at once. Defaults to what the terminal has room for. */
	maxVisible?: number;
	/** Label column cap; settings can reserve more room for group-prefixed names. */
	maxLabelWidth?: number;
	/** Optional formatter for section headings; defaults to bold text. */
	formatSection?: (title: string) => string;
	/** Optional formatter for the highlighted choice label; defaults to cyan bold. */
	formatSelected?: (label: string) => string;
	/** Optional formatter for the leading 2-cell cursor marker; defaults to cyan `❯ `. */
	formatMarker?: (active: boolean) => string;
	/** Filter a long list by typing; q/j/k are text in this mode. */
	searchable?: boolean;
	/**
	 * Erase the menu once it is answered, leaving the caller's transcript to say
	 * what was chosen. A wizard that redraws its own answer rows needs this; a
	 * settings menu that returns to the same screen does not.
	 */
	clearOnExit?: boolean;
	/**
	 * Drop keys, other than Ctrl+C and Ctrl+D, that arrive within this many milliseconds of the menu appearing, so
	 * input typed ahead of a consequential prompt cannot answer it before it is read.
	 */
	settleMs?: number;
	/**
	 * Enable terminal focus reporting (DEC 1004) while this prompt is open and call this handler on focus-in
	 * (`CSI I`). Returning `true` exits the prompt cleanly so the caller can act (e.g. Home build relaunch).
	 */
	onFocusIn?: () => boolean;
	/**
	 * Rows below `choices` that are not known yet when the menu opens. Asked once the first frame is on screen, so the
	 * menu never waits for them, and again every {@link LATE_CHOICES_MS}, so a row that no longer holds goes away. Once
	 * a key was pressed rows only leave: nothing appears under a hand that is already choosing. Not for a searchable menu.
	 */
	lateChoices?: () => Promise<ReadonlyArray<SelectChoice<T>>>;
	input?: NodeJS.ReadStream;
	output?: NodeJS.WriteStream;
}

/** How often an open menu asks for its late rows again. */
const LATE_CHOICES_MS = 2_000;

export type SelectResult<T> = { kind: "selected"; value: T } | { kind: "back" } | { kind: "quit"; cancelled?: true };

interface MultiSelectOptions<T> extends Omit<SelectOptions<T>, "initialIndex"> {
	/** Word for accepting the ticked set, shown in the key legend. */
	confirmLabel?: string;
}

type MultiSelectResult<T> = { kind: "selected"; values: T[] } | { kind: "back" } | { kind: "quit" };

export interface TextPromptOptions {
	heading?: PromptHeading;
	/** Pre-filled and editable. Pressing enter on it returns it unchanged. */
	initial?: string;
	/** Shown dim while the field is empty; the first keystroke replaces it and enter on the empty field accepts it. */
	placeholder?: string;
	/** Dim line under the field, for what a good answer looks like. */
	hint?: string;
	/** Show dots instead of the characters, for a credential. */
	mask?: boolean;
	/** Reason to refuse the answer and stay on the field, or null to accept it. */
	validate?: (value: string) => string | null;
	railPrefix?: string;
	backLabel?: string;
	clearOnExit?: boolean;
	input?: NodeJS.ReadStream;
	output?: NodeJS.WriteStream;
}

export type TextResult = { kind: "value"; value: string } | { kind: "back" } | { kind: "quit"; cancelled?: true };

/** Whether the arrow-key prompts can run: both ends must be a real terminal. */
export function canSelect(
	input: NodeJS.ReadStream = process.stdin,
	output: NodeJS.WriteStream = process.stdout,
): boolean {
	return Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === "function" && process.env.TERM !== "dumb");
}

const ESC = "\u001B";
const CURSOR_HIDE = `${ESC}[?25l`;
const CURSOR_SHOW = `${ESC}[?25h`;
const FOCUS_REPORT_ON = `${ESC}[?1004h`;
const FOCUS_REPORT_OFF = `${ESC}[?1004l`;
const FOCUS_IN = `${ESC}[I`;
const FOCUS_OUT = `${ESC}[O`;
const ANSI_PATTERN = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, "gu");
const LEADING_STYLE = new RegExp(`^(?:${ESC}\\[[0-9;]*m)+`, "u");
const TRAILING_STYLE = new RegExp(`(?:${ESC}\\[[0-9;]*m)+$`, "u");

interface Keypress {
	name?: string;
	ctrl?: boolean;
	meta?: boolean;
	shift?: boolean;
	sequence?: string;
}

/**
 * Lines above the list that are not choices, wrapped by display cell width to the room beside the rail so the
 * viewport can be sized to exact physical rows. A heading line is styled as a whole (bold question, dim note), so its
 * leading and trailing styles are carried onto every row it wraps to; overlong paths and wide Unicode strings break
 * cleanly within `room` cells instead of wrapping past the terminal edge.
 */
function headingLines(heading: PromptHeading | undefined, room = Number.POSITIVE_INFINITY): string[] {
	if (heading === undefined) return [];
	const lines = typeof heading === "string" ? [heading] : [...heading];
	return lines.flatMap((line) => {
		if (displayWidth(line) <= room) return [line];
		const open = LEADING_STYLE.exec(line)?.[0] ?? "";
		const close = TRAILING_STYLE.exec(line)?.[0] ?? "";
		const plain = line.replace(ANSI_PATTERN, "");
		return wrapCells(plain, Math.max(1, room)).map((row) => `${open}${row}${close}`);
	});
}

/** The key legend packed between entries onto as few rows as `room` cells allow, never breaking `Enter select` apart. */
function legendRows(parts: ReadonlyArray<string>, room: number): string[] {
	const safeRoom = Math.max(8, room);
	const rows: string[] = [];
	for (const part of parts) {
		const clipped = truncate(part, safeRoom);
		const last = rows.at(-1);
		if (last !== undefined && displayWidth(last) + 3 + displayWidth(clipped) <= safeRoom)
			rows[rows.length - 1] = `${last} · ${clipped}`;
		else rows.push(clipped);
	}
	return rows;
}

// A Windows console whose raw mode is switched off and back on between prompts can stop delivering input after an
// Esc: Esc, another key, then Esc in three prompts left every later key unread, so configure looked frozen in
// PowerShell (#53). There the first prompt keeps raw mode on until the process exits or a child takes the terminal.
// Raw mode turns Ctrl+C into a key, so while no prompt reads, a guard reads stdin and still stops the process on it;
// the guard steps aside for the next prompt, a readline or the TUI as soon as one listens to stdin.
const HOLD_RAW_MODE = process.platform === "win32";
const CTRL_C = "\u0003";
type Refable = { ref?: () => void; unref?: () => void };
let held: { input: NodeJS.ReadStream; guarding: boolean } | null = null;
let restoreOnExit = false;

function interruptFromGuard(data: Buffer | string): void {
	if (!String(data).includes(CTRL_C)) return;
	releaseRawMode();
	if (process.listenerCount("SIGINT") > 0) process.emit("SIGINT", "SIGINT");
	else process.exit(130);
}

function yieldGuard(event: string | symbol): void {
	if (event === "data" || event === "keypress") stopGuard();
}

function stopGuard(): void {
	if (held === null || !held.guarding) return;
	held.guarding = false;
	held.input.off("newListener", yieldGuard);
	held.input.off("data", interruptFromGuard);
	(held.input as unknown as Refable).ref?.();
}

function holdRawMode(input: NodeJS.ReadStream): void {
	// A prompt that ended before it listened (its first draw threw) never made the guard step aside; stopping it here
	// keeps one guard, so the next reader's yield removes every copy (#53).
	if (held !== null && held.input !== input) releaseRawMode();
	else stopGuard();
	held = { input, guarding: true };
	input.on("data", interruptFromGuard);
	// Added after the guard's own listener, so only a later reader takes stdin back from it.
	input.on("newListener", yieldGuard);
	// The guard must not keep a finished command alive.
	(input as unknown as Refable).unref?.();
	input.resume();
	if (restoreOnExit) return;
	restoreOnExit = true;
	process.once("exit", releaseRawMode);
}

/** Give the terminal back in line mode, for a child that reads it or for exit. A no-op unless a prompt held raw mode. */
export function releaseRawMode(): void {
	const current = held;
	if (current === null) return;
	stopGuard();
	held = null;
	current.input.pause();
	if (current.input.isTTY === true && current.input.isRaw === true) current.input.setRawMode(false);
}

/**
 * Hold the terminal in raw mode for one prompt, resolving on whatever the key
 * handler decides.
 *
 * An input that stops talking is not an answer. Without the `end`/`close` arms
 * a prompt sits on a closed stdin forever, which is what a recorded terminal
 * session and a `script` capture both produce at the end of their key file.
 */
async function readKeys<R>(
	input: NodeJS.ReadStream,
	output: NodeJS.WriteStream,
	hideCursor: boolean,
	onStart: () => void,
	onKey: (str: string, key: Keypress, finish: (result: R) => void) => void,
	onEnd: () => R,
	reportFocus = false,
): Promise<R> {
	const wasRaw = input.isRaw === true;
	const holding = HOLD_RAW_MODE && (!wasRaw || held?.input === input);
	emitKeypressEvents(input);
	input.setRawMode(true);
	input.resume();
	if (hideCursor) output.write(CURSOR_HIDE);
	let focusOn = false;
	try {
		if (reportFocus) {
			output.write(FOCUS_REPORT_ON);
			focusOn = true;
		}
		onStart();
		return await new Promise<R>((resolve, reject) => {
			const detach = (): void => {
				input.off("keypress", handleKey);
				input.off("end", handleEnd);
				input.off("close", handleEnd);
			};
			const finish = (result: R): void => {
				detach();
				resolve(result);
			};
			const guarded = (fn: () => void): void => {
				try {
					fn();
				} catch (error) {
					detach();
					reject(error);
				}
			};
			function handleEnd(): void {
				guarded(() => finish(onEnd()));
			}
			function handleKey(str: string, key: Keypress): void {
				guarded(() => onKey(str, key ?? {}, finish));
			}
			input.on("keypress", handleKey);
			input.once("end", handleEnd);
			input.once("close", handleEnd);
		});
	} finally {
		if (focusOn) output.write(FOCUS_REPORT_OFF);
		if (hideCursor) output.write(CURSOR_SHOW);
		if (holding) holdRawMode(input);
		else {
			if (!wasRaw) input.setRawMode(false);
			input.pause();
		}
	}
}

/** Physical terminal rows occupied by one rendered line at `cols` columns. */
function physicalRowsForLine(line: string, cols: number): number {
	const width = displayWidth(line);
	return width <= cols ? 1 : Math.ceil(width / Math.max(1, cols));
}

/**
 * Draw one frame in place: up over what was drawn (in physical terminal rows), then clear to the end of the
 * screen. A full clear would take the transcript above the prompt with it.
 */
function makeFrame(output: NodeJS.WriteStream): {
	draw: (lines: ReadonlyArray<string>) => void;
	erase: () => void;
	drawn: () => number;
} {
	let drawn = 0;
	return {
		draw(lines) {
			if (drawn > 0) output.write(`${ESC}[${drawn}A${ESC}[0J`);
			output.write(`${lines.join("\n")}\n`);
			const cols = terminalColumns(output);
			let rows = 0;
			for (const line of lines) rows += physicalRowsForLine(line, cols);
			drawn = rows;
		},
		erase() {
			if (drawn > 0) output.write(`${ESC}[${drawn}A${ESC}[0J`);
			drawn = 0;
		},
		drawn: () => drawn,
	};
}

interface ChoiceRowSpec<T> {
	choices: ReadonlyArray<SelectChoice<T>>;
	rail: string;
	railWidth: number;
	output: NodeJS.WriteStream;
	/** Printed width of everything drawn before the label, cursor included. */
	markerWidth: number;
	maxLabelWidth?: number;
	showSections?: boolean;
	compactSections?: boolean;
	showScrollIndicators?: boolean;
	formatSection?: (title: string) => string;
	formatSelected?: (label: string) => string;
	marker: (index: number) => string;
}

/** Count distinct section transitions across a choice list. */
function countSectionTransitions<T>(choices: ReadonlyArray<SelectChoice<T>>): number {
	let count = 0;
	let previous: string | undefined;
	for (const choice of choices) {
		if (choice.section !== undefined && choice.section !== previous) {
			count += 1;
			previous = choice.section;
		}
	}
	return count;
}

/** The choice rows for one frame, windowed to what the terminal can hold. */
function choiceRows<T>(spec: ChoiceRowSpec<T>, index: number, windowStart: number, viewport: number): string[] {
	const { choices, rail, railWidth, output, markerWidth, marker } = spec;
	const showSections = spec.showSections !== false;
	const compactSections = spec.compactSections === true;
	const showScrollIndicators = spec.showScrollIndicators !== false;
	const formatSection = spec.formatSection ?? ((title: string) => chalk.bold(title));
	const formatSelected = spec.formatSelected ?? ((text: string) => chalk.cyan.bold(text));
	// Measured every frame, so a window resized mid-menu lays out correctly on
	// the next keypress rather than at the width the menu opened on.
	const room = Math.max(1, terminalColumns(output) - railWidth);
	const hasHints = choices.some((choice) => choice.hint !== undefined);
	// Labels take the display-cell width they need while the hints keep a readable column; a fixed cap cut
	// long model names short in a wide terminal.
	const maxLabelRoom = Math.max(1, room - markerWidth);
	const labelCap = Math.min(maxLabelRoom, spec.maxLabelWidth ?? Math.max(30, room - markerWidth - 2 - 24));
	const labelWidth = Math.min(labelCap, Math.max(0, ...choices.map((choice) => displayWidth(choice.label))));
	const hintRoom = room - markerWidth - labelWidth - 2;
	const end = Math.min(choices.length, windowStart + viewport);
	const lines: string[] = [];
	if (showScrollIndicators && windowStart > 0)
		lines.push(`${rail}${chalk.dim(truncate(`  ↑ ${windowStart} more`, room))}`);
	let lastSection: string | undefined;
	for (let position = windowStart; position < end; position++) {
		const choice = choices[position];
		if (choice === undefined) continue;
		if (showSections && choice.section !== undefined && choice.section !== lastSection) {
			if (!compactSections && lastSection !== undefined) lines.push(rail.trimEnd());
			lines.push(`${rail}${formatSection(truncate(choice.section, room))}`.trimEnd());
			lastSection = choice.section;
		}
		const active = position === index;
		// Widths are computed on the unstyled text (in terminal cells) and the color applied
		// afterwards. Truncating the styled string counted escape bytes as
		// columns, so the highlighted row, which carries the most escapes, was
		// cut several characters shorter than every other row.
		const aligned = hasHints && hintRoom >= 12;
		const label = aligned ? column(choice.label, labelWidth) : truncate(choice.label, maxLabelRoom);
		const hint = aligned && choice.hint !== undefined ? truncate(choice.hint, hintRoom) : "";
		const styledLabel = active ? formatSelected(label) : label;
		lines.push(`${rail}${marker(position)}${styledLabel}${hint.length > 0 ? `  ${chalk.dim(hint)}` : ""}`.trimEnd());
	}
	if (showScrollIndicators && end < choices.length)
		lines.push(`${rail}${chalk.dim(truncate(`  ↓ ${choices.length - end} more`, room))}`);
	return lines;
}

/** Exact physical line count that `choiceRows` will emit for a candidate window. */
function countChoiceBlockLines<T>(
	choices: ReadonlyArray<SelectChoice<T>>,
	windowStart: number,
	viewport: number,
	showSections: boolean,
	compactSections: boolean,
	showScrollIndicators: boolean,
): number {
	const end = Math.min(choices.length, windowStart + viewport);
	let total = end - windowStart;
	if (showScrollIndicators && windowStart > 0) total += 1;
	if (showScrollIndicators && end < choices.length) total += 1;
	if (showSections) {
		let lastSection: string | undefined;
		for (let position = windowStart; position < end; position++) {
			const section = choices[position]?.section;
			if (section !== undefined && section !== lastSection) {
				if (!compactSections && lastSection !== undefined) total += 1;
				total += 1;
				lastSection = section;
			}
		}
	}
	return total;
}

interface SelectFrameLayout {
	head: string[];
	showHeadSep: boolean;
	showLegendSep: boolean;
	legendLines: string[];
	showSections: boolean;
	compactSections: boolean;
	showScrollIndicators: boolean;
	viewport: number;
	windowStart: number;
}

/**
 * Budget every rendered line (heading, separators, search filter, scroll indicators, visible section headers,
 * choice rows, and wrapped legend rows) against `rows - 1` so the frame never scrolls line 1 off-screen on its
 * trailing newline and always redraws cleanly in place.
 */
function fitSelectLayout<T>(input: {
	choices: ReadonlyArray<SelectChoice<T>>;
	index: number;
	windowStart: number;
	rows: number;
	head: ReadonlyArray<string>;
	legendLines: ReadonlyArray<string>;
	searchable: boolean;
	maxVisible?: number;
}): SelectFrameLayout {
	const { choices, index, rows, searchable } = input;
	// `makeFrame.draw` writes `${lines.join("\n")}\n`; staying within `rows - 1` guarantees the trailing newline
	// sits on the bottom row without scrolling line 1 out of reach of cursor-up.
	const maxFrameRows = Math.max(1, rows - 1);
	let head = [...input.head];
	let legendLines = [...input.legendLines];
	const searchRows = searchable ? 1 : 0;
	let showHeadSep = head.length > 0;
	let showLegendSep = true;
	const minDesiredChoiceRows = Math.min(choices.length, 3);
	const fixedRows = (): number =>
		head.length + (showHeadSep ? 1 : 0) + searchRows + (showLegendSep ? 1 : 0) + legendLines.length;

	// Shed purely cosmetic blank padding first when vertical room is tight.
	if (maxFrameRows - fixedRows() < minDesiredChoiceRows) {
		while (head.length > 0 && head[0]?.trim().length === 0 && maxFrameRows - fixedRows() < minDesiredChoiceRows) {
			head = head.slice(1);
			showHeadSep = head.length > 0;
		}
		if (maxFrameRows - fixedRows() < minDesiredChoiceRows) showLegendSep = false;
		if (maxFrameRows - fixedRows() < minDesiredChoiceRows) showHeadSep = false;
	}
	// On extremely short terminals, keep at least one choice line inside the frame budget; drop the legend only if
	// even 1 choice + 1 legend cannot fit.
	const minRequiredRows = 1;
	if (fixedRows() + minRequiredRows > maxFrameRows && legendLines.length > 1) {
		legendLines = legendLines.slice(0, 1);
	}
	if (fixedRows() + minRequiredRows > maxFrameRows && head.length > 0) {
		const nonEmpty = head.filter((line) => line.trim().length > 0);
		head = nonEmpty.slice(0, Math.max(0, maxFrameRows - minRequiredRows - searchRows - legendLines.length));
		showHeadSep = false;
	}
	if (fixedRows() + minRequiredRows > maxFrameRows) {
		showLegendSep = false;
		showHeadSep = false;
		if (fixedRows() + minRequiredRows > maxFrameRows) legendLines = [];
	}
	const choiceBudget = Math.max(1, maxFrameRows - fixedRows());

	if (choices.length === 0) {
		return {
			head,
			showHeadSep,
			showLegendSep,
			legendLines,
			showSections: false,
			compactSections: false,
			showScrollIndicators: false,
			viewport: 0,
			windowStart: 0,
		};
	}

	const maxVp =
		input.maxVisible !== undefined
			? Math.max(1, Math.min(choices.length, input.maxVisible))
			: Math.min(choices.length, choiceBudget);
	const tryFit = (
		showSections: boolean,
		compactSections: boolean,
		showScrollIndicators: boolean,
	): { viewport: number; windowStart: number } | null => {
		for (let vp = maxVp; vp >= 1; vp -= 1) {
			let start = input.windowStart;
			if (index < start) start = index;
			else if (index >= start + vp) start = index - vp + 1;
			start = Math.max(0, Math.min(start, choices.length - vp));
			const used = countChoiceBlockLines(choices, start, vp, showSections, compactSections, showScrollIndicators);
			if (used <= choiceBudget) return { viewport: vp, windowStart: start };
		}
		return null;
	};

	const sectionCount = countSectionTransitions(choices);
	const wantSections = sectionCount > 0 && rows >= 16;
	if (wantSections) {
		const spacious = tryFit(true, false, true);
		if (spacious !== null && spacious.viewport >= Math.min(choices.length, 4)) {
			return {
				head,
				showHeadSep,
				showLegendSep,
				legendLines,
				showSections: true,
				compactSections: false,
				showScrollIndicators: true,
				...spacious,
			};
		}
		const compact = tryFit(true, true, true);
		if (compact !== null && compact.viewport >= Math.min(choices.length, 3)) {
			return {
				head,
				showHeadSep,
				showLegendSep,
				legendLines,
				showSections: true,
				compactSections: true,
				showScrollIndicators: true,
				...compact,
			};
		}
	}
	const plainWithScroll = tryFit(false, false, true);
	if (plainWithScroll !== null) {
		return {
			head,
			showHeadSep,
			showLegendSep,
			legendLines,
			showSections: false,
			compactSections: false,
			showScrollIndicators: true,
			...plainWithScroll,
		};
	}
	const plainCompact = tryFit(false, false, false) ?? { viewport: 1, windowStart: index };
	return {
		head,
		showHeadSep,
		showLegendSep,
		legendLines,
		showSections: false,
		compactSections: false,
		showScrollIndicators: false,
		...plainCompact,
	};
}

export async function promptSelect<T>(options: SelectOptions<T>): Promise<SelectResult<T>> {
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stdout;
	let choices = options.choices;
	if (choices.length === 0) return { kind: "back" };

	const rail = options.railPrefix ?? "";
	const railWidth = displayWidth(rail);
	const frame = makeFrame(output);

	let index = Math.min(Math.max(options.initialIndex ?? 0, 0), choices.length - 1);
	let windowStart = 0;
	let query = "";
	const filter = () => {
		choices = options.choices.filter((choice) => choice.label.toLowerCase().includes(query.toLowerCase()));
		index = 0;
		windowStart = 0;
		render();
	};

	const render = (): void => {
		const rows = typeof output.rows === "number" && output.rows > 0 ? output.rows : 24;
		const room = Math.max(1, terminalColumns(output) - railWidth);
		const rawHead = headingLines(options.heading, room);
		// On the top screen escape and q do the same thing, and listing both as
		// "quit" reads as two different exits.
		const legend = ["↑↓ move", "Enter select"];
		// With a filter typed, Esc clears it before it leaves, and the legend names the press it is about to make.
		if (options.searchable && query.length > 0) legend.push("Esc clear filter");
		else if (options.backLabel !== undefined && options.backLabel !== "quit") legend.push(`Esc ${options.backLabel}`);
		if (options.searchable) legend.push("type to filter", "Ctrl+U clear", "Ctrl+C quit");
		else legend.push(options.backLabel === "quit" ? "Esc or q quit" : "q quit");
		const layout = fitSelectLayout({
			choices,
			index,
			windowStart,
			rows,
			head: rawHead,
			legendLines: legendRows(legend, room),
			searchable: options.searchable === true,
			...(options.maxVisible === undefined ? {} : { maxVisible: options.maxVisible }),
		});
		windowStart = layout.windowStart;
		const lines: string[] = [];
		for (const line of layout.head) lines.push(`${rail}${line}`.trimEnd());
		if (layout.showHeadSep) lines.push(rail.trimEnd());
		if (options.searchable) lines.push(`${rail}${truncate(`Filter: ${query || "(type to search)"}`, room)}`);
		if (choices.length === 0) lines.push(`${rail}${truncate("No matching models", room)}`);
		const formatMarker = options.formatMarker ?? ((active: boolean) => `${active ? chalk.cyan("❯") : " "} `);
		if (choices.length > 0) {
			lines.push(
				...choiceRows(
					{
						choices,
						rail,
						railWidth,
						output,
						markerWidth: 2,
						showSections: layout.showSections,
						compactSections: layout.compactSections,
						showScrollIndicators: layout.showScrollIndicators,
						...(options.maxLabelWidth === undefined ? {} : { maxLabelWidth: options.maxLabelWidth }),
						...(options.formatSection === undefined ? {} : { formatSection: options.formatSection }),
						...(options.formatSelected === undefined ? {} : { formatSelected: options.formatSelected }),
						marker: (position) => formatMarker(position === index),
					},
					index,
					windowStart,
					layout.viewport,
				),
			);
		}
		if (layout.showLegendSep) lines.push(rail.trimEnd());
		for (const row of layout.legendLines) lines.push(`${rail}${chalk.dim(row)}`);
		frame.draw(lines);
	};

	let armedAt = 0;
	let open = true;
	let touched = false;
	let lateTimer: NodeJS.Timeout | undefined;
	const words = (row: SelectChoice<T>): string => `${row.label}\0${row.hint}`;
	const askLate = async (lateChoices: () => Promise<ReadonlyArray<SelectChoice<T>>>): Promise<void> => {
		// A failed read offers nothing; the menu itself does not depend on it.
		const asked = await lateChoices().catch(() => []);
		if (!open) return;
		const shown = choices.slice(options.choices.length);
		const holding = new Set(asked.map(words));
		const late = touched ? shown.filter((row) => holding.has(words(row))) : asked;
		if (late.map(words).join("\n") !== shown.map(words).join("\n")) {
			const current = choices[index];
			choices = [...options.choices, ...late];
			index = Math.max(0, current === undefined ? 0 : choices.indexOf(current));
			render();
		}
		lateTimer = setTimeout(() => void askLate(lateChoices), LATE_CHOICES_MS);
	};
	const result = await readKeys<SelectResult<T>>(
		input,
		output,
		true,
		() => {
			armedAt = performance.now() + (options.settleMs ?? 0);
			render();
			const { lateChoices } = options;
			if (lateChoices) lateTimer = setTimeout(() => void askLate(lateChoices), 0);
		},
		(str, key, finish) => {
			if (key.sequence === FOCUS_IN || str === FOCUS_IN) {
				if (options.onFocusIn?.()) finish({ kind: "quit" });
				return;
			}
			if (key.sequence === FOCUS_OUT || str === FOCUS_OUT) return;
			if (key.ctrl && (key.name === "c" || key.name === "d")) {
				finish({ kind: "quit", cancelled: true });
				return;
			}
			if (performance.now() < armedAt) return;
			touched = true;
			if (options.searchable) {
				if (key.ctrl && key.name === "u") {
					query = "";
					filter();
					return;
				}
				if (key.name === "backspace") {
					query = query.slice(0, -1);
					filter();
					return;
				}
				if (!key.ctrl && !key.meta && str?.length === 1 && str >= " " && str !== "\x7f") {
					query += str;
					filter();
					return;
				}
				// A typed filter is a layer: Esc clears it first, and the next Esc leaves the step.
				if (key.name === "escape" && query.length > 0) {
					query = "";
					filter();
					return;
				}
				if (choices.length === 0 && !["escape", "left"].includes(key.name ?? "")) return;
			}
			switch (key.name) {
				case "up":
				case "k":
					index = (index - 1 + choices.length) % choices.length;
					render();
					return;
				case "down":
				case "j":
				case "tab":
					index = (index + 1) % choices.length;
					render();
					return;
				case "pageup":
					index = Math.max(0, index - 5);
					render();
					return;
				case "pagedown":
					index = Math.min(choices.length - 1, index + 5);
					render();
					return;
				case "home":
					index = 0;
					render();
					return;
				case "end":
					index = choices.length - 1;
					render();
					return;
				case "return":
				case "enter":
				case "space": {
					const choice = choices[index];
					finish(choice === undefined ? { kind: "back" } : { kind: "selected", value: choice.value });
					return;
				}
				case "escape":
				case "left":
				case "backspace":
					finish({ kind: "back" });
					return;
				case "q":
					finish({ kind: "quit" });
					return;
				default: {
					// A digit picks that row directly, so the muscle memory the
					// numbered menu built still works.
					const digit = Number.parseInt(key.name ?? "", 10);
					if (Number.isInteger(digit) && digit >= 1 && digit <= choices.length) {
						index = digit - 1;
						render();
						const choice = choices[index];
						if (choice !== undefined) finish({ kind: "selected", value: choice.value });
					}
				}
			}
		},
		() => ({ kind: "quit", cancelled: true }),
		options.onFocusIn !== undefined,
	).finally(() => {
		open = false;
		clearTimeout(lateTimer);
	});
	if (options.clearOnExit) frame.erase();
	return result;
}

/**
 * Tick any number of entries and confirm once.
 *
 * This is what replaces a run of `[y/N]` questions, one per detected thing. The
 * questions were identical apart from a name, and asking them in sequence hid
 * how many there were and gave no way to change the first answer after seeing
 * the last.
 */
export async function promptMultiSelect<T>(options: MultiSelectOptions<T>): Promise<MultiSelectResult<T>> {
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stdout;
	const choices = options.choices;
	if (choices.length === 0) return { kind: "selected", values: [] };

	const rail = options.railPrefix ?? "";
	const railWidth = displayWidth(rail);
	const frame = makeFrame(output);
	const checked = choices.map((choice) => choice.checked === true);

	let index = 0;
	let windowStart = 0;

	const render = (): void => {
		const rows = typeof output.rows === "number" && output.rows > 0 ? output.rows : 24;
		const room = Math.max(1, terminalColumns(output) - railWidth);
		const rawHead = headingLines(options.heading, room);
		const legend = ["↑↓ move", "Space toggle", `Enter ${options.confirmLabel ?? "confirm"}`];
		if (options.backLabel !== undefined) legend.push(`Esc ${options.backLabel}`);
		const layout = fitSelectLayout({
			choices,
			index,
			windowStart,
			rows,
			head: rawHead,
			legendLines: legendRows(legend, room),
			searchable: false,
			...(options.maxVisible === undefined ? {} : { maxVisible: options.maxVisible }),
		});
		windowStart = layout.windowStart;
		const lines: string[] = [];
		for (const line of layout.head) lines.push(`${rail}${line}`.trimEnd());
		if (layout.showHeadSep) lines.push(rail.trimEnd());
		lines.push(
			...choiceRows(
				{
					choices,
					rail,
					railWidth,
					output,
					markerWidth: 4,
					showSections: layout.showSections,
					compactSections: layout.compactSections,
					showScrollIndicators: layout.showScrollIndicators,
					marker: (position) => {
						const cursor = position === index ? chalk.cyan("❯") : " ";
						const box = checked[position] === true ? chalk.green("◉") : chalk.dim("○");
						return `${cursor} ${box} `;
					},
				},
				index,
				windowStart,
				layout.viewport,
			),
		);
		if (layout.showLegendSep) lines.push(rail.trimEnd());
		for (const row of layout.legendLines) lines.push(`${rail}${chalk.dim(row)}`);
		frame.draw(lines);
	};

	const result = await readKeys<MultiSelectResult<T>>(
		input,
		output,
		true,
		render,
		(_str, key, finish) => {
			if (key.ctrl && (key.name === "c" || key.name === "d")) {
				finish({ kind: "quit" });
				return;
			}
			switch (key.name) {
				case "up":
				case "k":
					index = (index - 1 + choices.length) % choices.length;
					render();
					return;
				case "down":
				case "j":
				case "tab":
					index = (index + 1) % choices.length;
					render();
					return;
				case "home":
					index = 0;
					render();
					return;
				case "end":
					index = choices.length - 1;
					render();
					return;
				case "space":
					checked[index] = checked[index] !== true;
					render();
					return;
				case "a":
					// One key for "all of them", because the alternative on a list of
					// six is six presses of space with nothing telling you that.
					{
						const turnOn = checked.some((value) => !value);
						checked.fill(turnOn);
					}
					render();
					return;
				case "return":
				case "enter":
					finish({
						kind: "selected",
						values: choices.filter((_choice, position) => checked[position] === true).map((choice) => choice.value),
					});
					return;
				case "escape":
				case "left":
					finish({ kind: "back" });
					return;
				default: {
					const digit = Number.parseInt(key.name ?? "", 10);
					if (Number.isInteger(digit) && digit >= 1 && digit <= choices.length) {
						index = digit - 1;
						checked[index] = checked[index] !== true;
						render();
					}
				}
			}
		},
		() => ({ kind: "quit" }),
	);
	if (options.clearOnExit) frame.erase();
	return result;
}

/** Printable text from one keypress, including a paste that arrives whole. */
function typedText(str: string, key: Keypress): string | null {
	if (key.ctrl === true || key.meta === true) return null;
	if (typeof str !== "string" || str.length === 0) return null;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to reject them
	if (/[\u0000-\u001F\u007F]/u.test(str)) return null;
	return str;
}

/**
 * One line of text with a default already in the field, Escape to go back.
 *
 * The terminal cursor is left visible and moved onto the field rather than
 * drawn as an inverted cell: under NO_COLOR an inverted cell renders as nothing
 * at all, and a text field with no cursor is a field you cannot tell is
 * focused.
 */
export async function promptText(options: TextPromptOptions): Promise<TextResult> {
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stdout;
	const rail = options.railPrefix ?? "";
	const railWidth = displayWidth(rail);
	const head = headingLines(options.heading, terminalColumns(output) - railWidth);
	const frame = makeFrame(output);

	let value = options.initial ?? "";
	let caret = value.length;
	let error: string | null = null;
	/** Lines drawn below the field, so the cursor can be put back on it. */
	let below = 0;
	/** Whether the cursor is currently parked on the field rather than after the frame. */
	let parked = false;

	const render = (): void => {
		if (parked) {
			output.write(`\r${below > 0 ? `${ESC}[${below}B` : ""}`);
			parked = false;
		}
		const room = Math.max(8, terminalColumns(output) - railWidth - 2);
		const shown = options.mask === true ? "•".repeat(value.length) : value;
		const empty = value.length === 0 && options.placeholder !== undefined;
		const lines: string[] = [];
		for (const line of head) lines.push(`${rail}${line}`.trimEnd());
		if (head.length > 0) lines.push(rail.trimEnd());
		const fieldIndex = lines.length;
		lines.push(
			`${rail}${chalk.cyan("❯")} ${empty ? chalk.dim(truncate(options.placeholder ?? "", room)) : truncate(shown, room)}`,
		);
		if (error !== null) lines.push(`${rail}${chalk.yellow(truncate(error, room))}`);
		else if (options.hint !== undefined) lines.push(`${rail}${chalk.dim(truncate(options.hint, room))}`);
		lines.push(rail.trimEnd());
		const legend = ["Enter accept"];
		if (options.backLabel !== undefined) legend.push(`Esc ${options.backLabel}`);
		legend.push("Ctrl+C quit");
		for (const row of legendRows(legend, terminalColumns(output) - railWidth)) lines.push(`${rail}${chalk.dim(row)}`);
		frame.draw(lines);
		below = lines.length - fieldIndex;
		// Park the terminal's own cursor on the field, at the edit position.
		const columnOffset = railWidth + 2 + Math.min(caret, room);
		output.write(`${ESC}[${below}A\r${columnOffset > 0 ? `${ESC}[${columnOffset}C` : ""}`);
		parked = true;
	};

	const unpark = (): void => {
		if (!parked) return;
		output.write(`\r${below > 0 ? `${ESC}[${below}B` : ""}`);
		parked = false;
	};

	const result = await readKeys<TextResult>(
		input,
		output,
		false,
		render,
		(str, key, finish) => {
			if (key.ctrl === true) {
				switch (key.name) {
					case "c":
					case "d":
						unpark();
						finish({ kind: "quit", cancelled: true });
						return;
					case "a":
						caret = 0;
						render();
						return;
					case "e":
						caret = value.length;
						render();
						return;
					case "u":
						value = value.slice(caret);
						caret = 0;
						render();
						return;
					case "k":
						value = value.slice(0, caret);
						render();
						return;
					case "w": {
						const head_ = value.slice(0, caret).replace(/\S+\s*$/u, "");
						value = head_ + value.slice(caret);
						caret = head_.length;
						render();
						return;
					}
					default:
						return;
				}
			}
			switch (key.name) {
				case "escape":
					unpark();
					finish({ kind: "back" });
					return;
				case "return":
				case "enter": {
					const answer = value.trim() || (options.placeholder ?? "");
					const reason = options.validate?.(answer) ?? null;
					if (reason !== null) {
						error = reason;
						render();
						return;
					}
					unpark();
					finish({ kind: "value", value: answer });
					return;
				}
				case "backspace":
					if (caret > 0) {
						value = value.slice(0, caret - 1) + value.slice(caret);
						caret -= 1;
						error = null;
						render();
					}
					return;
				case "delete":
					if (caret < value.length) {
						value = value.slice(0, caret) + value.slice(caret + 1);
						error = null;
						render();
					}
					return;
				case "left":
					caret = Math.max(0, caret - 1);
					render();
					return;
				case "right":
					caret = Math.min(value.length, caret + 1);
					render();
					return;
				case "home":
					caret = 0;
					render();
					return;
				case "end":
					caret = value.length;
					render();
					return;
				default: {
					const typed = typedText(str, key);
					if (typed === null) return;
					value = value.slice(0, caret) + typed + value.slice(caret);
					caret += typed.length;
					error = null;
					render();
				}
			}
		},
		() => {
			unpark();
			return { kind: "quit", cancelled: true };
		},
	);
	if (options.clearOnExit) frame.erase();
	return result;
}
