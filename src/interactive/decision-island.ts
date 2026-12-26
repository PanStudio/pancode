// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The card: the one shape every Panos-to-human decision takes over the input box. A verdict row with its risk tag at the
 * right; the evidence, one window that scrolls; one row of keys with the answer Enter presses lit in the card's risk
 * hue and the reading keys at the right. The composer rules it off and draws its timer on the rule it shares with the box.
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
	paintRoleTransition,
	positionRow,
	toneRole,
} from "./theme/index.js";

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

/** The rule shows the time in digits only this close to the end; before that the line alone drains. */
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
 * word for what running out does, which the rule shows beside the digits (`0:05 · denies`).
 */
export interface IslandClock {
	remainingMs: number | null;
	held: boolean;
	windowMs: number | null;
	outcome: string;
}

/**
 * An answer: its words and the short form a narrow island falls back to, the key that presses it, and whether it can yet.
 * Enter with a tone answers nothing, so it is drawn beside the others instead of lit.
 */
export interface IslandButton {
	label: readonly [string, string];
	key: string;
	dimmed?: boolean;
	tone?: "error" | "body";
}

/** Where the face's window stands. The island writes it, so the keys can scroll it and Enter waits for the buttons. */
export interface IslandWindow {
	scroll: number;
	maxScroll: number;
	pageRows: number;
	buttonsShown: boolean;
}

/**
 * The rule under a card, which is also the input box's upper one, as the card's timer: a heavy line that drains from the
 * right against the whole window, quiet until the last 30 seconds, when it takes the attention tone and the time shows
 * in digits. A hold with no limit says `held`; a hold that still ends at a ceiling keeps draining and shows that clock.
 * Without a known window the line reads full: it never claims a share of a wait it cannot measure.
 */
export function timerRule(
	theme: PancodeTheme,
	clock: IslandClock | null,
	cells: number,
	line: (text: string) => string,
): string {
	if (clock === null) return line(GLYPH.rule.repeat(cells));
	const remaining = clock.remainingMs;
	const active = !clock.held && remaining !== null;
	const urgent = active && remaining <= TIMER_DIGITS_MS;
	const critical = active && remaining <= TIMER_CRITICAL_MS;
	const tone: PancodeToken = critical ? "error" : urgent ? "attention" : "annotation";
	const paintTone = (text: string): string => {
		if (critical && TIMER_CRITICAL_MS - remaining < MOTION_BASE_MS) {
			return paintRoleTransition(theme, text, "attention", "error", (TIMER_CRITICAL_MS - remaining) / MOTION_BASE_MS);
		}
		if (urgent && !critical && TIMER_DIGITS_MS - remaining < MOTION_BASE_MS) {
			return paintRoleTransition(theme, text, "annotation", "attention", (TIMER_DIGITS_MS - remaining) / MOTION_BASE_MS);
		}
		return theme.fg(tone, text);
	};
	const time = remaining === null ? "" : formatCountdown(remaining);
	// A narrow rule gives up the outcome word before the time.
	const said = clock.held
		? [time ? `held ${GLYPH.sep} ${time}` : "held"]
		: urgent
			? [`${time} ${GLYPH.sep} ${clock.outcome}`, time]
			: [];
	const tail = said.find((form) => visibleWidth(form) + 4 <= cells) ?? "";
	const track = Math.max(0, cells - (tail ? visibleWidth(tail) + 3 : 0));
	const whole = Math.max(clock.windowMs ?? remaining ?? 1, remaining ?? 0, 1);
	let filled = "";
	if (remaining !== null && remaining > 0 && track > 0) {
		// `━` + `╸` + `─` doubles the horizontal precision; without motion the line moves by whole cells.
		const step = !asciiOnly() && tuiMotionAllowed() ? 2 : 1;
		const units = Math.min(track * step, Math.max(1, Math.round((track * step * remaining) / whole)));
		filled = GLYPH.meterFull.repeat(Math.floor(units / step)) + (units % step === 1 ? GLYPH.meterHalf : "");
	}
	const bar = `${filled ? paintTone(filled) : ""}${line(GLYPH.meterEmpty.repeat(track - visibleWidth(filled)))}`;
	return tail ? `${bar} ${paintTone(tail)} ${line(GLYPH.rule)}` : bar;
}

/**
 * The verdict: who wants what, painted by the caller, with the risk tag at the right, or ahead of it when it wraps. Where
 * several decisions wait, their number stands beside the risk; the one on screen is always the first.
 */
export function islandVerdict(
	theme: PancodeTheme,
	said: string,
	risk: IslandRisk | null,
	width: number,
	waiting = 1,
): string[] {
	if (risk === null) return wrapTextWithAnsi(said, width);
	const mark = theme.style(toneRole(risk), `${RISK_MARK[risk].glyph} ${RISK_MARK[risk].word}`, { bold: true });
	const tag = waiting > 1 ? `${theme.fg("annotation", `1 of ${waiting}`)}  ${mark}` : mark;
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
	if (entry.key === "Enter" && entry.tone === undefined) {
		if (theme.depth === "none") {
			const mark = lit ? GLYPH.cursor : " ".repeat(visibleWidth(GLYPH.cursor));
			return theme.style(lit ? "body" : "annotation", `[${mark}${text}]`, { bold: lit });
		}
		return lit
			? theme.paint(` ${text} `, { fg: toneRole(risk), inverse: true, bold: true })
			: ` ${theme.fg("annotation", text)} `;
	}
	const verbRole = entry.dimmed === true ? "annotation" : (entry.tone ?? "body");
	return ` ${theme.fg("annotation", key)} ${theme.fg(verbRole, label)} `;
}

/**
 * The card's row of keys: the answers, in their short words when the long ones do not fit, and at the right as many of
 * the reading keys as there is room for, the first of them giving way first. Only a terminal too narrow for the short
 * answers takes a second row, because no answer may be missing.
 */
export function islandButtons(
	theme: PancodeTheme,
	entries: ReadonlyArray<IslandButton>,
	risk: IslandRisk,
	reading: ReadonlyArray<{ key: string; verb: string }>,
	width: number,
): string[] {
	const long = entries.map((entry) => button(theme, entry, risk, false));
	const parts = visibleWidth(long.join("")) <= width ? long : entries.map((entry) => button(theme, entry, risk, true));
	const rows: string[] = [];
	let row = "";
	for (const part of parts) {
		if (row && visibleWidth(row + part) > width) {
			rows.push(row);
			row = part;
		} else row += part;
	}
	const words = reading.map(({ key, verb }) => `${compactKeyLabel(key)} ${verb}`);
	const room = width - visibleWidth(row) - 1;
	while (words.length > 0 && visibleWidth(words.join("  ")) > room) words.shift();
	const keys = words.join("  ");
	return [...rows, keys ? `${row}${" ".repeat(room + 1 - visibleWidth(keys))}${theme.fg("annotation", keys)}` : row];
}

/**
 * The face in the rows the frame holds, decisions first (7.4). The verdict and the buttons are pinned; the evidence
 * is one window between them, with a position row at its foot when it is cut. Past that the island is in reading
 * form: the verdict's first row stays, everything else, buttons included, is one window, and the caller keeps Enter
 * inert until the buttons are on screen. With no known budget the face renders whole.
 */
export function islandFace(
	theme: PancodeTheme,
	face: { verdict: string[]; body: ReadonlyArray<string>; buttons: string[] },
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
