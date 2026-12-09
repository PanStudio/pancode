// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The decision island: the one shape every Panos-to-human decision takes in the dock. A frame on the raised surface;
 * a verdict row with its risk tag at the right; the evidence, one window that scrolls; a row of buttons with the one
 * Enter presses lit in the card's risk hue and the reading keys at the right; and a bottom edge that is the timer.
 */

import { formatCountdown } from "../core/format-time.js";
import { asciiOnly } from "../core/terminal-preferences.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../engine/tui.js";
import { MOTION_BASE_MS, tuiMotionAllowed } from "./motion.js";
import {
	GLYPH,
	keyName,
	type PancodeTheme,
	type PancodeToken,
	padAnsi,
	paintRoleTransition,
	positionRow,
	toneRole,
} from "./theme/index.js";
import { onRaisedTheme, paintRaisedSurfaceSpan } from "./theme/yolo-surface.js";

/** Compact key label for decision answer bars (`↵`, `Esc`, `Alt+X` or `⌥X` on macOS); honors ASCII mode and rebinding. */
function compactKeyLabel(rawKey: string, platform: NodeJS.Platform = process.platform): string {
	const canonical = keyName(rawKey);
	if (asciiOnly()) return canonical;
	if (canonical === "Enter") return GLYPH.enterKey;
	if (canonical === "Esc") return "Esc";
	if (platform === "darwin") {
		const altSingle = /^Alt\+([A-Za-z0-9])$/u.exec(canonical);
		if (altSingle?.[1] !== undefined) return `${GLYPH.optionKey}${altSingle[1].toUpperCase()}`;
	}
	return canonical;
}

/** The island's frame: a border cell and a space on each side. */
export const ISLAND_FRAME = 4;
/** A wide terminal does not stretch the island's sentences across it; 116 columns inside still hold a long step. */
export const ISLAND_MAX_WIDTH = 120;
/** The bottom edge shows the time in digits only this close to the end; before that the bar alone drains. */
const TIMER_DIGITS_MS = 30_000;
/** Final countdown urgency threshold where the bar eases from attention into error red. */
const TIMER_CRITICAL_MS = 10_000;

/** The risk hues of the lane's three-step scale, each with the glyph and word that travel with it. */
export type IslandRisk = "info" | "warning" | "error";
export const RISK_MARK: Readonly<Record<IslandRisk, { glyph: string; word: string }>> = {
	info: { glyph: GLYPH.hollow, word: "low risk" },
	warning: { glyph: GLYPH.degraded, word: "medium risk" },
	error: { glyph: GLYPH.running, word: "high risk" },
};

/**
 * Time left (null while a hold stopped it with no limit), whether a hold stopped it, the whole window it had, and the
 * word for what running out does, which the edge shows beside the digits (`0:05 · denies`).
 */
export interface IslandClock {
	remainingMs: number | null;
	held: boolean;
	windowMs: number | null;
	outcome: string;
}

/** An answer: its words and the short form a narrow island falls back to, the key that presses it, and whether it can yet. */
export interface IslandButton {
	label: readonly [string, string];
	key: string;
	dimmed?: boolean;
	tone?: "error";
}

/** Where the face's window stands. The island writes it, so the keys can scroll it and Enter waits for the buttons. */
export interface IslandWindow {
	scroll: number;
	maxScroll: number;
	pageRows: number;
	buttonsShown: boolean;
}

/**
 * The island's rows: its frame around `rows`, every row exactly `width` cells, the bottom edge its timer. `explain` is
 * the key that opens the timer's sentence; the edge is pinned in every form, so the key stays on the face at any width.
 */
export function islandFrame(
	theme: PancodeTheme,
	rows: ReadonlyArray<string>,
	width: number,
	clock: IslandClock | null,
	explain: { key: string; verb: string } | null = null,
): string[] {
	const raised = onRaisedTheme(theme);
	const inner = Math.max(1, width - ISLAND_FRAME);
	const rail = raised.fg("border", GLYPH.rail);
	const edge = (left: string, right: string, fill: string): string =>
		paintRaisedSurfaceSpan(theme, `${raised.fg("border", left)}${fill}${raised.fg("border", right)}`, width);
	return [
		edge(GLYPH.roundTopLeft, GLYPH.roundTopRight, raised.fg("border", GLYPH.rule.repeat(Math.max(0, width - 2)))),
		...rows.map((row) => paintRaisedSurfaceSpan(theme, `${rail} ${padAnsi(row, inner)} ${rail}`, width)),
		edge(GLYPH.roundBottomLeft, GLYPH.roundBottomRight, timerFill(raised, clock, explain, Math.max(0, width - 2))),
	];
}

/**
 * The bottom edge as the timer: a heavy bar that drains from the right against the whole window, chrome until the
 * last 30 seconds, when it takes the attention tone and the time shows in digits. A hold with no limit says `held`; a
 * hold that still ends at a ceiling keeps draining and shows that clock. Without a known window the bar reads full: it
 * never claims a share of a wait it cannot measure. The caller supplies the theme for the ground under the timer.
 */
export function timerFill(
	theme: PancodeTheme,
	clock: IslandClock | null,
	explain: { key: string; verb: string } | null,
	cells: number,
): string {
	const remaining = clock?.remainingMs ?? null;
	const active = clock !== null && !clock.held && remaining !== null;
	const urgent = active && remaining <= TIMER_DIGITS_MS;
	const critical = active && remaining <= TIMER_CRITICAL_MS;
	const time = remaining === null ? "" : formatCountdown(remaining);
	const held = time ? `held ${GLYPH.sep} ${time}` : "held";
	const tone: PancodeToken = critical ? "error" : urgent ? "attention" : "annotation";
	const paintTone = (text: string): string => {
		if (!active) return theme.fg(tone, text);
		if (critical && TIMER_CRITICAL_MS - remaining < MOTION_BASE_MS) {
			return paintRoleTransition(theme, text, "attention", "error", (TIMER_CRITICAL_MS - remaining) / MOTION_BASE_MS);
		}
		if (urgent && !critical && TIMER_DIGITS_MS - remaining < MOTION_BASE_MS) {
			return paintRoleTransition(theme, text, "annotation", "attention", (TIMER_DIGITS_MS - remaining) / MOTION_BASE_MS);
		}
		return theme.fg(tone, text);
	};
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const keyCap = explain === null ? "" : theme.fg("decisionKey", compactKeyLabel(explain.key));
	const forms = (label: string): string[] => {
		const painted = label ? paintTone(label) : "";
		const join = (key: string): string => [painted, key].filter(Boolean).join(sep);
		return explain === null ? [painted] : [join(`${keyCap} ${theme.fg("keyboardHint", explain.verb)}`), join(keyCap)];
	};
	// A narrow edge gives up the key's verb, then the outcome word, then the key, so the time is the last to go.
	const candidates =
		clock === null
			? forms("")
			: clock.held
				? forms(held)
				: urgent
					? [...forms(`${time} ${GLYPH.sep} ${clock.outcome}`), ...forms(time), paintTone(time)]
					: forms("");
	const tail = candidates.find((form) => visibleWidth(form) + 4 <= cells) ?? "";
	const track = Math.max(0, cells - (tail ? visibleWidth(tail) + 3 : 0));
	const whole = Math.max(clock?.windowMs ?? remaining ?? 1, remaining ?? 0, 1);
	let barFilled = "";
	let emptyCount = track;
	if (clock !== null && remaining !== null && remaining > 0 && track > 0) {
		if (!asciiOnly() && tuiMotionAllowed()) {
			// Option B flush half-rule: `━` + `╸` + `─` doubles horizontal precision without thickening the border.
			const subUnits = Math.min(track * 2, Math.max(1, Math.round((track * 2 * remaining) / whole)));
			const full = Math.floor(subUnits / 2);
			const half = subUnits % 2;
			barFilled = GLYPH.meterFull.repeat(full) + (half === 1 ? GLYPH.meterHalf : "");
			emptyCount = Math.max(0, track - full - half);
		} else {
			const lit = Math.min(track, Math.max(1, Math.round((track * remaining) / whole)));
			barFilled = GLYPH.meterFull.repeat(lit);
			emptyCount = Math.max(0, track - lit);
		}
	}
	const bar = `${barFilled.length > 0 ? paintTone(barFilled) : ""}${theme.fg("border", (clock === null ? GLYPH.rule : GLYPH.meterEmpty).repeat(emptyCount))}`;
	return tail ? `${bar} ${tail} ${theme.fg("border", GLYPH.rule)}` : bar;
}

/** The verdict: who wants what, painted by the caller, with the risk tag at the right, or ahead of it when it wraps. */
export function islandVerdict(theme: PancodeTheme, said: string, risk: IslandRisk | null, width: number): string[] {
	if (risk === null) return wrapTextWithAnsi(said, width);
	const tag = theme.style(toneRole(risk), `${RISK_MARK[risk].glyph} ${RISK_MARK[risk].word}`, { bold: true });
	const gap = width - visibleWidth(said) - visibleWidth(tag);
	return gap >= 2 ? [`${said}${" ".repeat(gap)}${tag}`] : wrapTextWithAnsi(`${tag}  ${said}`, width);
}

/** One row of prose, cut after the last whole word that fits; when `quoted`, keeps the closing quote. */
export function wordCut(text: string, width: number, quoted = false): string {
	const open = quoted ? GLYPH.quoteOpen : "";
	const close = quoted ? GLYPH.quoteClose : "";
	const whole = `${open}${text}${close}`;
	if (visibleWidth(whole) <= width) return whole;
	const budget = Math.max(1, width - visibleWidth(open) - visibleWidth(GLYPH.ellipsis) - visibleWidth(close));
	const head = truncateToWidth(text, budget, "", false);
	const space = head.lastIndexOf(" ");
	return `${open}${space > 0 ? head.slice(0, space) : head}${GLYPH.ellipsis}${close}`;
}

/**
 * One answer bar item. The one Enter presses is lit inverse in the card's risk hue, so the default reads as the
 * default and a high-risk default is a red button; secondary answers sit quietly beside it in conversational notation
 * (`↵ Allow   Esc deny   Alt+X end turn`), and a button Enter cannot press yet goes quiet and is not lit.
 */
function button(theme: PancodeTheme, entry: IslandButton, risk: IslandRisk, short: boolean): string {
	const label = entry.label[short ? 1 : 0];
	const key = compactKeyLabel(entry.key);
	const lit = entry.key === "Enter" && entry.dimmed !== true;
	const text = `${key} ${label}`;
	if (entry.key === "Enter") {
		if (theme.depth === "none") {
			const mark = lit ? GLYPH.cursor : " ".repeat(visibleWidth(GLYPH.cursor));
			return theme.style(lit ? "body" : "annotation", `[${mark}${text}]`, { bold: lit });
		}
		return lit
			? theme.paint(` ${text} `, { fg: toneRole(risk), inverse: true, bold: true })
			: ` ${theme.fg("annotation", text)} `;
	}
	const verbRole = entry.dimmed === true ? "annotation" : entry.tone === "error" ? "error" : "body";
	return ` ${theme.fg("annotation", key)} ${theme.fg(verbRole, label)} `;
}

/** Single answer bar on as few rows as it takes, short words only when needed, quiet reading keys at the right. */
export function islandButtons(
	theme: PancodeTheme,
	entries: ReadonlyArray<IslandButton>,
	risk: IslandRisk,
	reading: ReadonlyArray<{ key: string; verb: string }>,
	width: number,
): { rows: string[]; readingOnCard: boolean } {
	const spacer = width >= 90 ? " " : "";
	const long = entries.map((entry) => button(theme, entry, risk, false));
	const parts =
		visibleWidth(long.join(spacer)) <= width ? long : entries.map((entry) => button(theme, entry, risk, true));
	const rows: string[] = [];
	let row = "";
	for (const part of parts) {
		const joined = row.length === 0 ? part : `${row}${spacer}${part}`;
		if (row.length > 0 && visibleWidth(joined) > width) {
			rows.push(row);
			row = part;
		} else row = joined;
	}
	rows.push(row);
	const keys = theme.fg(
		"annotation",
		reading.map(({ key, verb }) => `${compactKeyLabel(key)} ${verb}`).join(` ${GLYPH.sep} `),
	);
	const gap = width - visibleWidth(row) - visibleWidth(keys);
	const readingOnCard = reading.length > 0 && gap >= 2;
	if (readingOnCard) rows[rows.length - 1] = `${row}${" ".repeat(gap)}${keys}`;
	return { rows, readingOnCard };
}

/**
 * The face in the rows the frame holds, decisions first (7.4). The verdict and the buttons are pinned; the evidence
 * is one window between them, with a position row at its foot when it is cut. Past that the island is in reading
 * form: the verdict's first row stays, everything else, buttons included, is one window, and the caller keeps Enter
 * inert until the buttons are on screen. With no known budget the face renders whole.
 */
export function islandFace(
	theme: PancodeTheme,
	face: { verdict: string[]; body: string[]; buttons: string[] },
	width: number,
	budget: number,
	window: IslandWindow,
): string[] {
	const { verdict, body, buttons } = face;
	const settle = (rows: string[]): string[] => {
		Object.assign(window, { scroll: 0, maxScroll: 0, buttonsShown: true });
		return rows;
	};
	const whole = [...verdict, "", ...body, ...(body.length > 0 ? [""] : []), ...buttons];
	if (budget <= 0 || whole.length <= budget) return settle(whole);
	const position = (start: number, end: number, total: number): string =>
		positionRow(theme, { start, end, total, keys: [`${GLYPH.upDown} scroll`] }, width);
	const show = (rows: ReadonlyArray<string>, height: number): { from: number; to: number } => {
		window.maxScroll = Math.max(0, rows.length - height);
		window.pageRows = Math.max(1, height);
		window.scroll = Math.min(window.scroll, window.maxScroll);
		return { from: window.scroll, to: Math.min(rows.length, window.scroll + height) };
	};
	// The verdict's later rows (its wrap, the call's effects) join the window before the buttons give way.
	for (const head of [verdict, verdict.slice(0, 1)]) {
		const evidence = [...verdict.slice(head.length), ...body];
		const room = budget - head.length - buttons.length;
		// Without its blank spacers the face may fit whole, and then no row says where a window is.
		if (evidence.length <= room) return settle([...head, ...evidence, ...buttons]);
		if (room < 2) continue;
		const { from, to } = show(evidence, room - 1);
		window.buttonsShown = true;
		return [...head, ...evidence.slice(from, to), position(from + 1, to, evidence.length), ...buttons];
	}
	const top = verdict.slice(0, 1);
	const all = [...verdict.slice(1), ...body, ...buttons];
	const space = Math.max(0, budget - top.length);
	// The position row yields before the buttons do, so the window can still hold every button at its end.
	const positioned = space > buttons.length;
	const height = Math.max(0, space - (positioned ? 1 : 0));
	const { from, to } = show(all, height);
	if (height === 0) window.maxScroll = 0;
	window.buttonsShown = height > 0 && all.length - buttons.length >= from && all.length <= to;
	return [...top, ...all.slice(from, to), ...(positioned ? [position(from + 1, to, all.length)] : [])];
}
