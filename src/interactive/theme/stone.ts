// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The footer's drawing: PanCode's mark pulled wide over three rows. Work fills from the left, context from the right,
 * and the amber point between them is the operator: lit on their turn, dim while PanCode works, open for a decision.
 *
 * `drawStone` is pure. It takes facts, the width and the colours, and holds the forms and cuts each width gets.
 */

import type { ColorDepth } from "../../core/terminal-preferences.js";
import { hexRgb, rgbXterm } from "../../core/theme-sgr.js";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { GLYPH } from "./glyphs.js";

export type Ink = readonly [number, number, number];
/** Words in one ink; the third part is bold. */
export type Run = readonly [text: string, ink: Ink, bold?: boolean];

/** From this width on the words stand in their long forms. */
const WIDE = 118;
/** From this width on Detailed says over what it counted. */
const ROOMY = 100;
/** Where the light on the finished part stands still. */
const STILL = 0.9;
/** A notice cut shorter than this says nothing. */
const LEAST_NOTICE = 16;
/** Nor does what is asked, cut shorter than this. */
const LEAST_ASKED = 8;

export interface StoneColours {
	readonly light: boolean;
	/** Painted where nothing is drawn; null leaves the terminal's own ground. */
	readonly ground: Ink | null;
	readonly depth: ColorDepth;
	/** False where the terminal cannot show the shape: the words then stand alone. */
	readonly shape: boolean;
}

/** Who wants what, and the keys that answer right now. */
export interface StoneAsk {
	readonly who: string;
	/** `wants to push the branch`, which follows the name. */
	readonly wants: string;
	/** `push the branch?`, for a narrow footer. */
	readonly brief: string;
	readonly keys: ReadonlyArray<{ readonly key: string; readonly long: string; readonly short: string }>;
}

/** Enter and Esc with one word each; `enter` is null while Enter does nothing. */
export function decisionKeys(enter: string | null, esc: string): StoneAsk["keys"] {
	const says = (key: string, word: string) => ({ key, long: word, short: word });
	return [...(enter === null ? [] : [says(GLYPH.enterKey, enter)]), says("Esc", esc)];
}

export interface StoneFacts {
	readonly tasks: { readonly done: number; readonly total: number } | null;
	/** Stands in the place of the tasks' words while it lasts, in its longest form that fits. */
	readonly notice: { readonly forms: readonly string[]; readonly alarm: boolean } | null;
	/** Workers, shells and loops running. */
	readonly running: number;
	/** The time of the turn at work; null on the operator's turn. */
	readonly clock: string | null;
	/** A decision the operator owes, which opens the point. */
	readonly ask: StoneAsk | null;
	/** The model's names, the longest first. */
	readonly model: readonly string[];
	readonly level: string;
	readonly autonomy: string;
	/** Set at yolo; `limit` names the cap that is nearly used up, `exposed` is `no sandbox` or `UNCONFINED` there. */
	readonly yolo: { readonly limit: string | null; readonly exposed: string | null } | null;
	/** Share of the context window in use; null while nobody knows. */
	readonly used: number | null;
	/** What the first and the last row say in Detailed, at their left and right ends; null leaves them empty. */
	readonly rows: {
		readonly runs: readonly [name: string, time: string];
		readonly spent: string;
		readonly route: string;
		readonly context: string;
	} | null;
}

const tonesOf = (light: boolean) => {
	const [ground, ink, mid, amber, hot] = light
		? ["#fafaf7", "#17211f", "#5f6b68", "#b4560a", "#d3222a"]
		: ["#0c0c0c", "#eef3f1", "#97a3a0", "#ffa24d", "#ff5a4a"];
	const own = { ground, ink, mid, amber, hot };
	const shared = {
		work: "#07e4b4",
		contextTop: "#28c6da",
		contextFoot: "#4aa8ff",
		youTop: "#ffa24d",
		youFoot: "#f2b106",
		yolo: "#ff4b3e",
		dark: "#06120f",
		white: "#ffffff",
	};
	return Object.fromEntries(Object.entries({ ...own, ...shared }).map(([name, hex]) => [name, hexRgb(hex)])) as Record<
		keyof typeof own | keyof typeof shared,
		Ink
	>;
};
const TONES = { light: tonesOf(true), dark: tonesOf(false) };
type Tones = (typeof TONES)["dark"];

/** Without the shape nothing lights the ground under the dark words, so they take the ink of the others. */
export function tonesOn({ light, shape }: StoneColours): Tones {
	const k = light ? TONES.light : TONES.dark;
	return shape ? k : { ...k, dark: k.ink };
}

export function mixInk(from: Ink, to: Ink, share: number): Ink {
	const t = Math.max(0, Math.min(1, share));
	const at = (i: 0 | 1 | 2) => Math.round(from[i] + (to[i] - from[i]) * t);
	return [at(0), at(1), at(2)];
}

interface Cell {
	sign: string;
	ink: Ink | null;
	ground: Ink | null;
	bold: boolean;
}

/** Bits 1, 2, 4 and 8 are the upper left, upper right, lower left and lower right quarter. */
const QUADRANTS = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█";
const QUARTERS = [
	[0.25, 0.25],
	[0.75, 0.25],
	[0.25, 0.75],
	[0.75, 0.75],
] as const;
const graphemes = new Intl.Segmenter();

/** Cells to draw on: shapes in quarter cells first, then words that keep the ground they land on. */
export class Sheet {
	private readonly rows: Cell[][];

	constructor(
		private readonly cols: number,
		rows: number,
		private readonly colours: StoneColours,
	) {
		this.rows = Array.from({ length: rows }, () =>
			Array.from({ length: cols }, () => ({ sign: " ", ink: null, ground: colours.ground, bold: false })),
		);
	}

	groundAt(x: number, y: number): Ink | null {
		return this.rows[y]?.[x]?.ground ?? null;
	}

	/** `where` names the piece under a point, null for none; `tone` colours a piece in one cell. Rows `from` up to `to`. */
	shape<Piece extends string>(
		where: (x: number, y: number) => Piece | null,
		tone: (piece: Piece, x: number, y: number) => Ink,
		from = 0,
		to = this.rows.length,
	): void {
		if (!this.colours.shape) return;
		for (let y = from; y < to; y++) {
			for (const [x, cell] of (this.rows[y] ?? []).entries()) {
				const under = QUARTERS.map(([dx, dy]) => where(x + dx, y + dy));
				const count = (piece: Piece | null) => under.filter((other) => other === piece).length;
				// A cell holds two colours, so the two pieces that cover most of it.
				const [most = null, next = null] = [...new Set(under)].sort((a, b) => count(b) - count(a));
				const piece = most ?? next;
				if (piece === null) continue;
				if (count(piece) === 4) {
					cell.ground = tone(piece, x, y);
					continue;
				}
				cell.sign = QUADRANTS[under.reduce((bits, other, i) => bits + (other === piece ? 1 << i : 0), 0)] ?? " ";
				cell.ink = tone(piece, x, y);
				if (most !== null && next !== null) cell.ground = tone(next, x, y);
			}
		}
	}

	words(from: number, y: number, runs: readonly Run[]): void {
		let x = Math.round(from);
		for (const [text, ink, bold = false] of runs) {
			for (const { segment } of graphemes.segment(text)) {
				const width = visibleWidth(segment);
				const cell = this.rows[y]?.[x];
				if (width > 0 && cell && x + width <= this.cols) {
					Object.assign(cell, { sign: segment, ink, bold });
					const second = width === 2 ? this.rows[y]?.[x + 1] : undefined;
					if (second) second.sign = "";
				}
				x += width;
			}
		}
	}

	lines(): string[] {
		const { depth } = this.colours;
		const part = (plane: 38 | 48, ink: Ink | null): string =>
			ink === null || depth === "none" || depth === "16"
				? ""
				: depth === "truecolor"
					? `;${plane};2;${ink.join(";")}`
					: `;${plane};5;${rgbXterm(ink)}`;
		return this.rows.map((row) => {
			let line = "";
			let last = "";
			for (const { sign, ink, ground, bold } of row) {
				if (sign === "") continue;
				const paint = `\u001b[0${bold ? ";1" : ""}${part(38, sign === " " ? null : ink)}${part(48, ground)}m`;
				line += paint === last ? sign : paint + sign;
				last = paint;
			}
			return `${line}\u001b[0m`;
		});
	}
}

export const wide = (runs: readonly Run[]): number => runs.reduce((sum, [text]) => sum + visibleWidth(text), 0);
export const cut = (text: string, room: number): string =>
	room < 1 ? "" : stripTerminalSequences(truncateToWidth(text, room, GLYPH.ellipsis, false)).trimEnd();
/** The first form that fits. */
export const fitting = (forms: ReadonlyArray<readonly Run[]>, room: number): readonly Run[] =>
	forms.find((form) => wide(form) <= room) ?? [];

/** A notice in its longest form that fits, or its shortest one cut. */
export function noticeRuns(
	{ forms, alarm }: NonNullable<StoneFacts["notice"]>,
	room: number,
	k: Tones,
): readonly Run[] {
	const says = (text: string): Run[] => [[text, alarm ? k.hot : k.ink, alarm]];
	const form = fitting(forms.map(says), room);
	return form.length > 0 || room < LEAST_NOTICE ? form : says(cut(forms.at(-1) ?? "", room));
}

/** The three rows. `glint` is where the light stands on the finished part, 0 at its left end and 1 at its right. */
export function drawStone(facts: StoneFacts, cols: number, colours: StoneColours, glint = STILL): string[] {
	const k = tonesOn(colours);
	const sheet = new Sheet(cols, 3, colours);
	const { ask, yolo, clock, tasks } = facts;
	const name = facts.model.at(-1) ?? "";
	const small = cols < WIDE;
	const busy = clock !== null && ask === null;
	const middle = cols / 2;
	const left = 1;
	const right = cols - 1;
	const side = middle - 5;

	const beside: Run[] = busy
		? [
				[facts.running > 0 && !small ? `${facts.running} running  ` : "", k.ink],
				[clock, k.ink, true],
			]
		: ask !== null
			? [[clock ?? "", k.ink, true]]
			: [["Your turn", k.amber, true]];
	let percent = facts.used === null ? "" : `${Math.round(facts.used * 100)}%`;

	const gap = small && ask !== null ? " " : "  ";
	let said: Run[] = [];
	if (ask !== null) {
		const keys = small
			? ask.keys.map(({ key, short }) => `  ${key} ${short}`).join("")
			: ` ${ask.keys.map(({ key, long }) => `   ${key} ${long}`).join("")}`;
		// The point never reaches what stands beside it, so the words between the name and the keys give way.
		const roomBeside = (words: string): number =>
			2 * Math.floor(middle - Math.max(wide(beside), visibleWidth(words)) - 10) - visibleWidth(keys);
		const exposed = yolo?.exposed ? `YOLO${gap}${yolo.exposed}` : "YOLO";
		const rights = yolo ? [`${exposed} ${percent}`, exposed, `YOLO ${percent}`, "YOLO"] : [];
		const least = rights.find((words) => roomBeside(words) >= visibleWidth(ask.who));
		if (least !== undefined && !least.endsWith(percent)) percent = "";
		const room = roomBeside(least ?? percent + (small ? "" : name));
		const terse = least !== undefined && room < visibleWidth(ask.who) + 2 + LEAST_ASKED;
		const what = terse ? "" : small ? ask.brief : ask.wants;
		const who = cut(ask.who, what === "" ? room : Math.floor(room / 2));
		const link = what === "" ? "" : small ? ": " : " ";
		const told = cut(what, room - visibleWidth(who + link));
		// A few letters of it say nothing; the card above has it whole.
		const asks = told !== what && visibleWidth(told) < LEAST_ASKED;
		said = [
			[asks ? who : who + link, k.dark, true],
			[asks ? " asks" : told, k.dark],
			[keys, k.dark, true],
		];
	}
	/** Half the width of the point at its top. */
	const open = ask === null ? 3 : Math.ceil(wide(said) / 2) + 5;
	const done = ask === null && tasks !== null && tasks.total > 0 ? (tasks.done / tasks.total) * side : 0;
	const used = facts.used === null ? 0 : Math.min(side, Math.max(6, facts.used * side));

	const where = (x: number, y: number) => {
		const off = x - middle;
		const half = open - y;
		if (Math.abs(off) < half) return "you";
		const corner = (x < left + 0.5 || x > right - 0.5) && (y < 0.5 || y > 2.5);
		if (Math.abs(off) < half + 1 || x < left || x > right || corner) return null;
		if (off < 0) return done > 0 && x < left + done + y - 1.5 ? "done" : "work";
		return used > 0 && x > right - used + 1.5 - y ? "used" : "free";
	};
	const deep = colours.light ? 0.2 : 0.13;
	const lit = colours.light ? 0.62 : 0.44;
	sheet.shape(where, (piece, x, y) => {
		const near = 0.08 * (1 - Math.min(1, Math.abs(x - middle) / middle));
		if (piece === "you")
			return busy ? mixInk(k.ground, k.youTop, colours.light ? 0.24 : 0.17) : mixInk(k.youTop, k.youFoot, y / 2.5);
		if (piece === "work") return mixInk(k.ground, k.work, deep + near);
		if (piece === "done")
			return mixInk(k.ground, k.work, lit + 0.16 * Math.exp(-(((x - y - left) / done - glint) ** 2) * 30));
		if (yolo) return piece === "used" ? mixInk(k.yolo, k.white, 0.24) : k.yolo;
		// The last row ends just short of the foot tone, as the first drawing of it did.
		return mixInk(
			k.ground,
			mixInk(k.contextTop, k.contextFoot, Math.min(0.9999, y / 2)),
			piece === "used" ? lit : deep + near,
		);
	});

	const { rows } = facts;
	if (rows !== null && ask === null) {
		const room = Math.floor(middle) - 7;
		const soft = mixInk(k.mid, k.ink, 0.65);
		const [name, time] = rows.runs;
		const took = time && `  ${time}`;
		const spent = rows.spent && cols >= ROOMY ? `${rows.spent} this session` : rows.spent;
		sheet.words(3, 0, [[cut(name, room - visibleWidth(took)) + took, k.ink]]);
		sheet.words(3, 2, [[cut(spent, room), soft]]);
		for (const [y, words] of [[0, rows.route] as const, [2, rows.context] as const]) {
			const said = cut(words, room);
			sheet.words(right - 2 - visibleWidth(said), y, [[said, yolo ? k.dark : soft]]);
		}
	}

	const word = (runs: readonly Run[], from: number) => sheet.words(from, 1, runs);
	word(said, Math.round(middle - wide(said) / 2));

	const near = middle - open - 2;
	const far = middle + open + 2;
	const percentAt = right - 1.5 - visibleWidth(percent);
	const span = Math.round(percentAt) - 1 - Math.round(far);
	const loud = (text: string): Run[] => [
		["YOLO", k.dark, true],
		[text && gap + text, k.dark],
	];
	// A limit comes before what YOLO runs without; what has no room beside YOLO stands at the left end.
	const warns = [yolo?.limit, yolo?.exposed].flatMap((text) => text || []);
	const from = warns.findIndex((_, at) => wide(loud(warns.slice(at).join(", "))) <= span);
	const beyond = warns.splice(0, from < 0 ? warns.length : from);
	const notice =
		facts.notice ?? (beyond.length > 0 ? { forms: [beyond.join(", "), ...beyond.slice(-1)], alarm: true } : null);
	const counted: Run = [`${tasks?.done} of ${tasks?.total}`, k.ink, true];
	const ends: Run[][] =
		tasks !== null && ask === null ? [[counted, [small ? " done" : " tasks done", k.ink]], [counted]] : [];
	const shortest = notice?.forms.at(-1) ?? "";
	let room = near - wide(beside) - 2 - 3;
	// The lit point says whose turn it is, so its words make room for a notice; the clock does where nothing else helps.
	if (ask === null && visibleWidth(shortest) > room && (clock === null || room < LEAST_NOTICE)) room = near - 3;
	else word(beside, near - wide(beside));
	word(notice ? noticeRuns(notice, room, k) : fitting(ends, room), 3);

	const ink = yolo ? k.dark : k.ink;
	const rest = (...parts: string[]): string => {
		const words = parts.filter(Boolean).join(", ");
		return words === "" ? "" : ` ${words}`;
	};
	const each = (form: (model: string) => Run[]): Run[][] => facts.model.map(form);
	/** Every name in full, then the last one cut, as long as `least` cells of it stay. */
	const names = (room: number, least: number): string[] => {
		const short = cut(name, room);
		return [...facts.model, ...(visibleWidth(short) >= least ? [short] : [])];
	};
	const named = (tail: string, least: number): Run[][] =>
		names(span - visibleWidth(tail), least).map((model) => [
			[model, k.ink, true],
			[tail, k.mid],
		]);
	const warned = warns.map((text) => `, ${text}`).join("");
	const forms: Run[][] = yolo
		? [
				...(warned || small || ask !== null ? [] : each((model) => loud(`${model} acts without asking`))),
				...names(span - 6 - visibleWidth(warned), warned ? 4 : 1).map((model) => loud(model + warned)),
				loud(warns.join(", ")),
			]
		: ask !== null
			? small
				? []
				: each((model) => [[model, k.ink, true]])
			: [...named(rest(facts.level, facts.autonomy), 8), ...named(rest(facts.autonomy), 4), ...named("", 1)];
	word(fitting(forms, span), far);
	word([[percent, ink, true]], percentAt);
	return sheet.lines();
}
