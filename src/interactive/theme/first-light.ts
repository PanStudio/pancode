// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * First light, the top of PanCode's screen: the name stands on a line of light, emerald to the left and azure to the
 * right, with the mark's amber heart between Pan and Code. The welcome fills every row above the input box. When the
 * first message goes out the line rises to row four and the light becomes two wings, which hold where you are.
 *
 * Everything here is a pure drawing of its arguments. Shapes are drawn at an eighth of a cell, and every cell becomes
 * the block character and the two colours that fit it best: halves, quadrants and eighths only, because the
 * maintainer's font has no triangles.
 */
import { hexRgb } from "../../core/theme-sgr.js";
import type { Rgb } from "../../core/theme-token-hex.js";
import { visibleWidth } from "../../engine/tui.js";

/** Rows of the header at rest. */
export const FIRST_LIGHT_ROWS = 4;
/** Under this width the letters have no air around them. */
export const FIRST_LIGHT_MIN_COLS = 60;

export interface FirstLightWords {
	/** The project folder's name. */
	readonly folder: string;
	/** The branch, `*` behind it while the tree is dirty; empty without git. */
	readonly branch: string;
	/** The session's title; shown at rest from 100 columns on. */
	readonly title: string;
	/** The welcome's last two rows: what there is, and when it was or what to do about it. */
	readonly say: readonly [string, string];
}

const inkOf = (hexes: Record<keyof typeof DARK, string>) =>
	Object.fromEntries(Object.entries(hexes).map(([name, hex]) => [name, hexRgb(hex)])) as Record<keyof typeof DARK, Rgb>;
const DARK = {
	ground: "#0c0c0c",
	left: "#0b6552",
	leftFar: "#0b1f1b",
	right: "#1a5189",
	rightFar: "#0d1a28",
	top: "#1b8c9c",
	heart: "#ffa24d",
	heartLow: "#f2b106",
	strong: "#f0f5f3",
	plain: "#a3b3ad",
	quiet: "#6f7d78",
	pan: "#07e4b4",
	code: "#6db9ff",
};
const LIGHT = {
	ground: "#fafaf7",
	left: "#a5f0da",
	leftFar: "#eefaf5",
	right: "#b3d8fb",
	rightFar: "#f0f6fb",
	top: "#5fc9d8",
	heart: "#ff9a3d",
	heartLow: "#f0ae10",
	strong: "#12211c",
	plain: "#4d5f58",
	quiet: "#7f8f89",
	pan: "#007a5e",
	code: "#0f64ab",
};
export type FirstLightInk = ReturnType<typeof inkOf>;
export const FIRST_LIGHT_INK = { dark: inkOf(DARK), light: inkOf(LIGHT) };

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
	a[0] + (b[0] - a[0]) * t,
	a[1] + (b[1] - a[1]) * t,
	a[2] + (b[2] - a[2]) * t,
];
const clamp = (x: number): number => Math.min(1, Math.max(0, x));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const ease = (t: number): number => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);

/** `rows` are the rows above the input box, and `t` runs from the welcome at 0 to the header at rest at 1. */
export function drawFirstLight(words: FirstLightWords, cols: number, rows: number, t: number, ink: FirstLightInk) {
	const e = ease(clamp(t));
	const cells = new Cells(cols, Math.round(lerp(rows, FIRST_LIGHT_ROWS, e)));
	const middle = Math.floor(cols / 2);
	const largest =
		SIZES.find((size) => word("Code", size).width + size * 0.72 + 3 <= cols / 2 && size <= rows * 0.28) ?? SMALLEST;
	const line = Math.round(lerp(rows * 0.56, FIRST_LIGHT_ROWS, e));
	const size = [...SIZES, SMALLEST].reduce((a, b) => {
		const want = lerp(largest, SMALLEST, e);
		return Math.abs(b - want) < Math.abs(a - want) ? b : a;
	});
	light(cells, ink, rows, line, e);
	heart(cells, ink, middle, line, lerp(Math.round(largest * 0.8), FIRST_LIGHT_ROWS, e));
	const rest = e > 0.85;
	const pan = word("Pan", rest ? 0 : size);
	const air = Math.round(size * 0.72) + 1;
	cells.fill(pan.shapes, ink.pan, middle - (rest ? 5 : air) - pan.width, line);
	cells.fill(word("Code", rest ? 0 : size).shapes, ink.code, middle + (rest ? 5.5 : air), line);
	welcomeWords(cells, words, ink, rows, line, 1 - clamp(e * 5));
	restWords(cells, words, ink, clamp((e - 0.9) * 10));
	return cells.rows();
}

/** The light behind the letters, the line they stand on and a little of it on the ground: a column's colour, faded by row. */
function light(cells: Cells, ink: FirstLightInk, rows: number, line: number, e: number): void {
	const { cols } = cells;
	const middle = Math.floor(cols / 2);
	const reach = lerp(Math.min(line, cols * 0.3), 60, e ** 6);
	const power = lerp(1.7, 0.05, e ** 3);
	const soft = lerp(cols * 0.22, 0.01, e ** 4);
	for (let x = 0; x < cols; x++) {
		const from = x + 0.5 - middle;
		const far = clamp(Math.abs(from) / (cols / 2)) ** lerp(1.5, 0.8, e);
		const side = clamp(from / soft + 0.5);
		const blend = side * side * (3 - 2 * side);
		const wing = mix(mix(ink.left, ink.leftFar, far), mix(ink.right, ink.rightFar, far), blend);
		const lit = mix(wing, mix(ink.pan, ink.code, blend), 0.22 * (1 - e) * (1 - far));
		const edge = mix(ink.ground, mix(ink.pan, ink.code, side), 0.75 * (1 - far) ** 1.2);
		for (let quarter = 0; quarter < cells.height * 4; quarter++) {
			const y = (quarter + 0.5) / 4;
			const under = 0.3 * clamp(1 - (y - line) / (rows * 0.16)) ** 2;
			if (y > line) cells.light(x, quarter, y < line + 0.25 ? edge : mix(ink.ground, lit, under));
			else cells.light(x, quarter, mix(ink.ground, lit, clamp(1 - (line - y) / reach) ** power));
		}
	}
}

/** The V of the mark cut out of the light, a bar on top and the amber heart in it. */
function heart(cells: Cells, ink: FirstLightInk, middle: number, line: number, tall: number): void {
	if (tall < 5.5) {
		// At four rows it is drawn by hand: half a cell in for every half row down.
		for (let step = 0; step < 8; step++) {
			const bar = (width: number, colour: Rgb): void =>
				cells.fill([box(-width / 2, step / 2 - 4, width)], colour, middle, line);
			bar(10 - step, ink.ground);
			if (step !== 2) bar(8 - step, step < 2 ? ink.top : mix(ink.heart, ink.heartLow, (step - 3) / 4));
		}
		return;
	}
	const scale = tall / 56;
	const at = (u: number, v: number): [number, number] => [(u - 32) * scale * CELL_RATIO, (v - 60) * scale];
	/** Half the width of the cut at height `v`, in units of the mark's own 64 by 64 drawing. */
	const half = (v: number): number => 1.9 + (60 - v) * (24.41 / 49.28);
	const trapeze = (top: number, bottom: number, inset: number): number[] => [
		...at(32 - half(top) + inset, top),
		...at(32 + half(top) - inset, top),
		...at(32 + half(bottom) - inset, bottom),
		...at(32 - half(bottom) + inset, bottom),
	];
	cells.fill([trapeze(4, 60, 0)], ink.ground, middle, line);
	cells.fill([trapeze(4, 22.5, 5.6)], ink.top, middle, line);
	const glow = (y: number): Rgb => mix(ink.heart, ink.heartLow, clamp((y - (line + at(0, 27.5)[1])) / (24.4 * scale)));
	cells.fill([[...at(19.93, 27.5), ...at(44.07, 27.5), ...at(32, 51.87)]], glow, middle, line);
}

/** One axis, everything centred on it; the first line says what the name means. */
function welcomeWords(
	cells: Cells,
	words: FirstLightWords,
	ink: FirstLightInk,
	rows: number,
	line: number,
	shown: number,
) {
	const centred = (y: number, text: string, parts: ReadonlyArray<readonly [string, Rgb, boolean?]>): void => {
		let x = Math.round(Math.floor(cells.cols / 2) - visibleWidth(text) / 2);
		for (const [part, colour, bold] of parts) x = cells.write(x, y, part, colour, shown, bold);
	};
	const room = cells.cols - 4;
	const roomy = rows > 26;
	const folder = cut(words.folder, room - 9);
	const top = line + (roomy ? 3 : 2);
	const last = rows - (roomy ? 4 : 3);
	centred(top, `∀ code ∈ ${folder}`, [
		["∀ ", ink.pan, true],
		["code", ink.code, true],
		[" ∈ ", ink.plain],
		[folder, ink.strong, true],
	]);
	if (top + 1 < last) centred(top + (roomy ? 2 : 1), TAGLINE, [[TAGLINE, ink.plain]]);
	for (const [index, text] of words.say.entries()) {
		const said = cut(text, room);
		centred(last + index, said, [[said, index === 0 ? ink.strong : ink.quiet]]);
	}
}
export const TAGLINE = "Systems software for coding agents";

/** On the wings: the folder and its branch left, the session's title right where there is room for it. */
function restWords(cells: Cells, words: FirstLightWords, ink: FirstLightInk, shown: number): void {
	const wide = cells.cols >= 100;
	const x = wide ? 3 : 2;
	const room = Math.floor(cells.cols / 2) - 5 - word("Pan", 0).width - x - 1;
	cells.write(x, 1, cut(words.folder, room), ink.strong, shown, true);
	const dirty = words.branch.endsWith("*") ? "*" : "";
	const branch = words.branch.slice(0, words.branch.length - dirty.length);
	cells.write(x, 2, `${cut(branch, room - dirty.length)}${dirty}`, ink.plain, shown);
	if (!wide) return;
	const lines = evenLines(words.title, Math.floor(cells.cols / 2 - 29), 3);
	for (const [index, text] of lines.entries())
		cells.write(cells.cols - 3 - visibleWidth(text), (lines.length > 2 ? 0 : 1) + index, text, ink.strong, shown);
}

/** `text` in `room` cells, ending in an ellipsis when it has to stop early. */
function cut(text: string, room: number): string {
	if (visibleWidth(text) <= room) return text;
	let kept = "";
	for (const { segment } of graphemes.segment(text)) {
		if (visibleWidth(kept + segment) >= room) break;
		kept += segment;
	}
	return `${kept.trimEnd()}…`;
}

/** `text` in as few lines as fit, evenly filled; what goes past `most` lines ends the last one with an ellipsis. */
function evenLines(text: string, width: number, most: number): string[] {
	const lay = (room: number): string[] => {
		const lines: string[] = [];
		for (const part of text.split(/\s+/u)) {
			const last = lines.at(-1);
			if (last !== undefined && (lines.length === most || visibleWidth(`${last} ${part}`) <= room))
				lines[lines.length - 1] = `${last} ${part}`;
			else lines.push(part);
		}
		return lines;
	};
	const fits = (lines: readonly string[], room: number): boolean => lines.every((entry) => visibleWidth(entry) <= room);
	const { length } = lay(width);
	let room = width;
	while (room > 8 && fits(lay(room - 1), room - 1) && lay(room - 1).length === length) room--;
	return lay(room).map((entry) => cut(entry, width));
}

// ---- letters ----

/** Rows to the em at which the outlines fall on whole half rows. */
const SIZES = [14.2, 11.4, 9.5, 8.5, 7.6, 6.6, 5.7];
/** Too few rows for an outline: from here down the letters are drawn by hand. */
const SMALLEST = 4.9;
/** A cell is 2.2 times as high as it is wide. */
const CELL_RATIO = 2.2;

/** Schibsted Grotesk, the brand's typeface: the seven letters of the name as closed outlines of x y pairs, 1000 to the em. */
const OUTLINES: Readonly<Record<string, string>> = {
	P: "69 0 69 -703 394 -703 471 -697 534 -680 583 -650 618 -610 639 -557 646 -494 639 -431 616 -379 579 -338 527 -308 459 -290 377 -284 220 -284 220 0|220 -402 418 -404 446 -412 467 -426 483 -444 493 -466 496 -493 493 -519 484 -541 469 -560 447 -574 418 -583 220 -586",
	a: "218 13 186 11 155 5 125 -5 99 -19 76 -37 57 -58 43 -84 34 -113 32 -146 35 -182 46 -214 64 -242 90 -267 121 -287 160 -303 204 -314 254 -321 385 -323 376 -310 376 -340 374 -372 368 -398 357 -418 342 -432 321 -441 294 -444 268 -441 247 -434 230 -421 217 -405 208 -383 202 -358 54 -384 62 -412 75 -439 92 -463 114 -485 141 -504 174 -520 211 -531 254 -538 302 -541 346 -538 386 -531 420 -518 450 -501 475 -476 494 -446 508 -409 516 -365 519 -313 519 -134 521 -117 535 -107 567 -107 567 0 463 -3 434 -13 411 -29 395 -51 385 -78 382 -136 389 -81 368 -50 355 -36 321 -11 300 -1 276 7 218 13|260 -87 282 -88 302 -94 321 -102 337 -115 351 -130 362 -150 371 -172 376 -198 377 -239 284 -238 257 -233 235 -226 217 -216 203 -205 194 -192 187 -179 183 -166 182 -154 185 -134 189 -123 203 -105 213 -97 226 -91 242 -88 260 -87",
	n: "69 0 69 -527 210 -527 210 -406 206 -428 224 -460 247 -487 274 -510 305 -527 341 -537 380 -540 419 -537 452 -528 481 -512 505 -491 524 -466 539 -435 550 -401 556 -363 558 0 413 0 413 -312 410 -347 404 -376 394 -399 379 -416 357 -427 296 -425 268 -410 245 -384 228 -347 218 -300 214 -242 214 0",
	C: "378 13 311 8 250 -7 196 -33 148 -67 108 -110 76 -161 52 -219 38 -283 34 -353 38 -423 52 -486 75 -544 107 -594 146 -636 194 -671 248 -696 310 -711 377 -716 453 -709 521 -689 581 -656 630 -610 667 -552 691 -483 538 -447 525 -490 506 -526 481 -553 450 -573 416 -585 377 -588 339 -585 306 -575 277 -559 251 -537 230 -510 214 -477 202 -439 194 -398 192 -352 194 -306 202 -264 214 -226 231 -193 252 -165 277 -143 306 -127 339 -118 375 -114 414 -118 448 -130 478 -149 503 -176 523 -209 536 -249 692 -217 667 -149 630 -92 581 -47 521 -14 453 6 378 13",
	o: "254 9 207 -3 165 -22 127 -49 96 -81 70 -120 51 -163 40 -212 36 -264 40 -316 51 -364 70 -408 96 -446 127 -479 165 -505 207 -525 254 -536 305 -540 356 -536 403 -525 446 -505 483 -479 515 -446 541 -408 560 -364 571 -316 575 -264 571 -211 560 -163 541 -120 515 -81 483 -49 446 -22 403 -3 356 9 305 13|305 -94 339 -99 368 -115 391 -140 409 -174 419 -215 423 -264 419 -312 409 -354 391 -388 368 -413 339 -428 305 -433 272 -428 243 -413 220 -388 202 -354 192 -312 188 -264 192 -215 202 -174 220 -140 243 -115 272 -99 305 -94",
	d: "248 13 206 9 167 -2 133 -20 103 -46 78 -77 58 -116 43 -160 34 -210 31 -265 34 -320 43 -369 58 -413 78 -451 103 -483 133 -508 168 -526 207 -537 250 -540 287 -537 322 -528 354 -513 382 -491 407 -462 428 -425 413 -424 413 -732 559 -732 559 0 421 0 422 -98 403 -64 379 -36 351 -14 319 1 285 10 248 13|301 -97 323 -99 343 -105 362 -115 379 -130 393 -148 405 -170 413 -197 419 -228 420 -263 417 -314 405 -356 386 -388 362 -412 333 -426 302 -430 269 -425 241 -410 217 -386 199 -352 189 -311 185 -262 189 -214 199 -174 216 -141 239 -117 267 -102 301 -97",
	e: "309 13 259 9 213 -2 170 -21 132 -47 99 -79 72 -117 52 -161 40 -210 36 -264 40 -318 52 -367 71 -411 98 -449 130 -481 168 -506 211 -525 258 -536 308 -540 337 -539 367 -534 396 -527 425 -516 453 -500 479 -480 502 -455 522 -424 539 -387 552 -343 559 -293 562 -235 129 -235 129 -317 432 -317 417 -292 413 -324 407 -353 398 -376 386 -396 373 -412 358 -423 341 -432 323 -437 304 -438 280 -436 258 -428 240 -416 224 -400 211 -379 201 -355 194 -327 190 -297 188 -264 191 -215 201 -174 218 -140 241 -115 271 -100 308 -95 333 -97 356 -104 376 -115 394 -131 409 -152 420 -178 552 -144 537 -110 518 -80 496 -55 469 -34 441 -17 409 -4 377 5 343 11 309 13",
};
/** Heights of the small letters and of the capitals, in em. */
const SMALL_LETTERS = 0.527;
const CAPITALS = 0.703;

/** The same letters by hand on half cells and half rows, 3.5 rows high. */
const BY_HAND: Readonly<Record<string, string>> = {
	P: "#######. ##....## ##....## ##....## #######. ##...... ##......",
	a: "....... ....... .#####. .....## .###### ##...## .######",
	n: "....... ....... ######. ##...## ##...## ##...## ##...##",
	C: ".######. ##....## ##...... ##...... ##...... ##....## .######.",
	o: "....... ....... .#####. ##...## ##...## ##...## .#####.",
	d: ".....## .....## .###### ##...## ##...## ##...## .######",
	e: "....... ....... .#####. ##...## ####### ##..... .######",
};

/** Shapes relative to the word's left end and its baseline, in cells and rows. */
interface Word {
	readonly width: number;
	readonly shapes: readonly (readonly number[])[];
}
const drawn = new Map<string, Word>();
/** A word at `size` rows to the em. At rest, size 0, it is the hand-drawn one; the smallest welcome has a wider cut of it. */
function word(text: string, size: number): Word {
	const key = `${text}${size}`;
	const known = drawn.get(key);
	if (known) return known;
	const gap = size === 0 ? 0.5 : size === SMALLEST ? 1 : Math.max(1, Math.round(size * 0.07 * CELL_RATIO * 2) / 2);
	const shapes: number[][] = [];
	let x = 0;
	for (const letter of text) {
		const { width, shapes: own } = size > SMALLEST ? outlined(letter, size) : byHand(letter, size === SMALLEST);
		for (const shape of own) shapes.push(shape.map((v, i) => (i % 2 ? v : x + v)));
		x += width + gap;
	}
	const made = { width: x - gap, shapes };
	drawn.set(key, made);
	return made;
}

/** A box half a row high. */
const box = (x: number, y: number, width: number): number[] => [x, y, x + width, y, x + width, y + 0.5, x, y + 0.5];

function byHand(letter: string, wide: boolean): Word {
	const drawing = (BY_HAND[letter] ?? "").split(" ");
	// The wider cut has stems of one and a half cells: the second and the last but one column twice, and one more inside.
	const rows = wide ? drawing.map((row) => row.replace(/^(.)(.)(.)(.*)(.)(.)$/u, "$1$2$2$3$3$4$5$5$6")) : drawing;
	const shapes = rows.flatMap((row, index) =>
		[...row.matchAll(/#+/gu)].map((run) => box(run.index / 2, index / 2 - 3.5, run[0].length / 2)),
	);
	return { width: (rows[0]?.length ?? 0) / 2, shapes };
}

/** A letter from its outline, hinted: stems land on half cells and bars on half rows, so that every edge is sharp. */
function outlined(letter: string, size: number): Word {
	const paths = (OUTLINES[letter] ?? "").split("|").map((path) => path.split(" ").map((v) => Number(v) / 1000));
	const across = hintAcross(paths, size * CELL_RATIO);
	const down = hintDown(paths, size);
	const shapes = paths.map((path) => path.map((v, i) => (i % 2 ? down(v) : across(v))));
	const xs = shapes.flatMap((path) => path.filter((_, i) => i % 2 === 0));
	const left = Math.min(...xs);
	return {
		width: Math.round((Math.max(...xs) - left) * 2) / 2,
		shapes: shapes.map((path) => path.map((v, i) => (i % 2 ? v : v - left))),
	};
}

/** Where a letter's outline runs upright (`axis` 0) or level (`axis` 1), or turns back. */
function edges(paths: readonly (readonly number[])[], axis: 0 | 1): number[] {
	const found = new Set<number>();
	for (const path of paths) {
		const at = (i: number): number => path[(i + path.length) % path.length] ?? 0;
		for (let i = axis; i < path.length; i += 2) {
			const [before, here, after] = [at(i - 2), at(i), at(i + 2)];
			const run = Math.abs(at(i + 1 - 2 * axis) - at(i + 3 - 2 * axis));
			if ((here === after && run > 0.09) || (here > before && here >= after) || (here < before && here <= after))
				found.add(here);
		}
	}
	return [...found];
}

/** Moves every value the way its two nearest edges move, and the ones beyond the last edge along with it. */
function between(
	from: readonly number[],
	to: readonly number[],
	beyond: (from: number, to: number) => (v: number) => number,
) {
	return (v: number): number => {
		const next = from.findIndex((edge) => edge >= v);
		const [a, b] = [Math.max(0, next - 1), next < 0 ? from.length - 1 : next];
		const [fa = 0, fb = 0, ta = 0, tb = 0] = [from[a], from[b], to[a], to[b]];
		if (next <= 0) return beyond(fb, tb)(v);
		return ta + ((v - fa) / (fb - fa)) * (tb - ta);
	};
}

function hintAcross(paths: readonly (readonly number[])[], unit: number): (v: number) => number {
	const half = (v: number): number => Math.round(v * unit * 2) / 2;
	const from = edges(paths, 0)
		.sort((a, b) => a - b)
		.filter((v, i, all) => i === 0 || v - (all[i - 1] ?? 0) > 0.035);
	const to: number[] = [];
	for (const [i, v] of from.entries()) {
		const [edge = 0, put = 0] = [from[i - 1], to[i - 1]];
		if (i === 0) to.push(half(v));
		// A stem keeps its own width; a wider space may take what rounding left over.
		else to.push(v - edge < 0.26 ? put + Math.max(0.5, half(v - edge)) : Math.max(half(v), put + 0.5));
	}
	return between(from, to, (edge, put) => (v) => put + (v - edge) * unit);
}

/** Level edges on half rows, never two on the same one, between the foot of the letter and its top. */
function hintDown(paths: readonly (readonly number[])[], size: number): (v: number) => number {
	const half = (v: number): number => Math.round(v * size * 2) / 2;
	/** Small letters and capitals both end on a half row; a foot a little under the line stands on it. */
	const height = (v: number): number => {
		if (v >= 0) return v > 0.05 ? -v * size : 0;
		if (-v <= SMALL_LETTERS) return (-v / SMALL_LETTERS) * half(SMALL_LETTERS);
		const above = (Math.min(-v, CAPITALS) - SMALL_LETTERS) / (CAPITALS - SMALL_LETTERS);
		return half(SMALL_LETTERS) + above * (half(CAPITALS) - half(SMALL_LETTERS));
	};
	const from: number[] = [];
	for (const [i, v] of edges(paths, 1)
		.map((v) => -v)
		.sort((a, b) => a - b)
		.entries()) {
		if (i === 0 || v - (from.at(-1) ?? 0) > 0.4 / size) from.push(v);
		else if (i === edges(paths, 1).length - 1) from[from.length - 1] = v;
	}
	const to = from.map((v) => Math.round(height(-v) * 2));
	const top = to.at(-1) ?? 0;
	for (let i = 1; i < to.length; i++) to[i] = Math.max(to[i] ?? 0, (to[i - 1] ?? 0) + 1);
	to[to.length - 1] = top;
	for (let i = to.length - 2; i >= 0; i--) to[i] = Math.max(0, Math.min(to[i] ?? 0, (to[i + 1] ?? 0) - 1));
	const place = between(from, to, (_, put) => () => put);
	return (v) => -place(-v) / 2;
}

// ---- cells ----

/** The block characters, each by the parts of a cell it inks: 0-7 its eighths from the top, 8-15 from the left, 16-19 its quarters. */
const BLOCKS: ReadonlyArray<readonly [string, readonly number[]]> = [
	...[..."▁▂▃▄▅▆▇"].map((sign, i) => [sign, [7, 6, 5, 4, 3, 2, 1].slice(0, i + 1)] as const),
	...[..."▏▎▍▌▋▊▉"].map((sign, i) => [sign, [8, 9, 10, 11, 12, 13, 14].slice(0, i + 1)] as const),
	["▀", [0, 1, 2, 3]],
	["▔", [0]],
	["▐", [12, 13, 14, 15]],
	["▕", [15]],
	["▘", [16]],
	["▝", [17]],
	["▖", [18]],
	["▗", [19]],
	["▚", [16, 19]],
	["▞", [17, 18]],
	["▙", [16, 18, 19]],
	["▛", [16, 17, 18]],
	["▜", [16, 17, 19]],
	["▟", [17, 18, 19]],
];

interface Written {
	readonly text: string;
	readonly colour: Rgb;
	readonly shown: number;
	readonly bold: boolean;
}

class Cells {
	/** The light, four values to a cell from top to bottom. */
	private readonly base: Float32Array;
	/** The shapes over it, 8 by 8 to a cell: 0 for none, else the colour's place in `paints`. */
	private readonly shapes: Uint8Array;
	private readonly paints = new Float32Array(256 * 3);
	private paintCount = 0;
	/** The cells a shape reaches; the others hold nothing but the light. */
	private readonly shaped: Uint8Array;
	private readonly over = new Map<number, Written>();

	constructor(
		readonly cols: number,
		readonly height: number,
	) {
		this.base = new Float32Array(cols * height * 4 * 3);
		this.shapes = new Uint8Array(cols * height * 64);
		this.shaped = new Uint8Array(cols * height);
	}

	light(x: number, quarter: number, colour: Rgb): void {
		this.base.set(colour, (quarter * this.cols + x) * 3);
	}

	/** Closed outlines of x y pairs, moved to (`left`, `top`) and filled with a colour or with one for each height. */
	fill(outlines: Word["shapes"], paint: Rgb | ((y: number) => Rgb), left: number, top: number): void {
		const wide = this.cols * 8;
		const lines: [x0: number, y0: number, x1: number, y1: number, turn: number][] = [];
		for (const path of outlines) {
			const at = (i: number): [number, number] => [
				(left + (path[i % path.length] ?? 0)) * 8,
				(top + (path[(i + 1) % path.length] ?? 0)) * 8,
			];
			for (let i = 0; i < path.length; i += 2) {
				const [a, b] = [at(i), at(i + 2)];
				if (a[1] < b[1]) lines.push([...a, ...b, 1]);
				else if (a[1] > b[1]) lines.push([...b, ...a, -1]);
			}
		}
		const first = Math.max(0, Math.floor(Math.min(...lines.map((entry) => entry[1]))));
		const last = Math.min(this.height * 8, Math.ceil(Math.max(...lines.map((entry) => entry[3]))));
		const mixPaint = (colour: Rgb): void => this.paints.set(colour, ++this.paintCount * 3);
		if (typeof paint !== "function") mixPaint(paint);
		for (let row = first; row < last; row++) {
			const y = row + 0.5;
			const hits = lines
				.filter((entry) => y >= entry[1] && y < entry[3])
				.map(([x0, y0, x1, y1, turn]) => [x0 + ((y - y0) / (y1 - y0)) * (x1 - x0), turn] as const)
				.sort((a, b) => a[0] - b[0]);
			if (typeof paint === "function") mixPaint(paint(y / 8));
			let depth = 0;
			for (const [i, [from, turn]] of hits.entries()) {
				depth += turn;
				if (depth === 0) continue;
				const start = Math.max(0, Math.ceil(from - 0.5));
				const end = Math.min(wide, Math.ceil((hits[i + 1]?.[0] ?? 0) - 0.5));
				if (start >= end) continue;
				this.shapes.fill(this.paintCount, row * wide + start, row * wide + end);
				this.shaped.fill(1, (row >> 3) * this.cols + (start >> 3), (row >> 3) * this.cols + ((end - 1) >> 3) + 1);
			}
		}
	}

	/** Words over the picture, whose ground stays. `shown` is how far they have come out of it. Returns where they end. */
	write(x: number, y: number, text: string, colour: Rgb, shown: number, bold = false): number {
		let at = x;
		for (const { segment } of graphemes.segment(text)) {
			const width = visibleWidth(segment);
			const inside = at >= 0 && at + width <= this.cols && y >= 0 && y < this.height;
			if (inside && shown > 0.02 && segment !== " ") {
				this.over.set(y * this.cols + at, { text: segment, colour, shown, bold });
				if (width === 2) this.over.set(y * this.cols + at + 1, { text: "", colour, shown, bold });
			}
			at += width;
		}
		return at;
	}

	rows(): string[] {
		return Array.from({ length: this.height }, (_, y) => {
			let line = "";
			let last = "";
			for (let x = 0; x < this.cols; x++) {
				let [sign, fg, bg] = this.cell(x, y);
				let bold = false;
				const written = this.over.get(y * this.cols + x);
				if (written) {
					if (sign !== " ") bg = mix(fg, bg, 0.5);
					sign = written.text;
					fg = written.shown < 1 ? mix(bg, written.colour, written.shown) : written.colour;
					bold = written.bold;
				}
				const style = `\x1b[0${bold ? ";1" : ""}${sign === " " ? "" : `;38;2;${channels(fg)}`};48;2;${channels(bg)}m`;
				line += style === last ? sign : `${style}${sign}`;
				last = style;
			}
			return `${line}\x1b[0m`;
		});
	}

	/**
	 * The block character for what was drawn in a cell, with the sign's colour and its ground's. Most cells hold only the
	 * light, which is the same all across: `points` is 4 there, and 64 where there is a shape or an edge to look at.
	 */
	private cell(x: number, y: number, points = this.shaped[y * this.cols + x] === 1 ? 64 : 4): Look {
		const mean: [number, number, number] = [0, 0, 0];
		const upper: [number, number, number] = [0, 0, 0];
		let range = 0;
		for (const c of CHANNELS) {
			let low = 255;
			let high = 0;
			for (let i = 0; i < points; i++) {
				const paint = points === 4 ? 0 : (this.shapes[((y * 8 + (i >> 3)) * this.cols + x) * 8 + (i & 7)] as number);
				const quarter = y * 4 + (points === 4 ? i : i >> 4);
				const v = (paint === 0 ? this.base[(quarter * this.cols + x) * 3 + c] : this.paints[paint * 3 + c]) as number;
				PIXELS[i * 3 + c] = v;
				mean[c] += v / points;
				if (i * 2 < points) upper[c] += (v * 2) / points;
				if (v < low) low = v;
				if (v > high) high = v;
			}
			range += high - low;
		}
		if (range >= 30) return points === 4 ? this.cell(x, y, 64) : bestBlock(mean);
		// No edge in here, only a slow change: two halves at most.
		const lower = mix(upper, mean, 2);
		const step = Math.abs(upper[0] - lower[0]) + Math.abs(upper[1] - lower[1]) + Math.abs(upper[2] - lower[2]);
		return step < 2 ? [" ", mean, mean] : ["▀", upper, lower];
	}
}
/** A sign, its colour and the colour of its ground. */
type Look = readonly [string, Rgb, Rgb];
const CHANNELS = [0, 1, 2] as const;
/** The cell being looked at, 8 by 8. */
const PIXELS = new Float64Array(64 * 3);

/** Red, green, blue and their squares added up for the whole cell, and then for each part of it a block can ink. */
const SUMS = new Float64Array(21 * 4);
const INKED = new Float64Array(4);

/** The block that leaves the least difference between a cell's 64 points and the mean colour on either side of its edge. */
function bestBlock(mean: Rgb): Look {
	SUMS.fill(0);
	for (let i = 0; i < 64; i++) {
		const row = 4 + (i >> 3) * 4;
		const column = 36 + (i & 7) * 4;
		const quarter = 68 + ((i & 7) >> 2) * 4 + (i >> 5) * 8;
		let squares = 0;
		for (let v = 0; v < 4; v++) {
			const value = v < 3 ? (PIXELS[i * 3 + v] as number) : squares;
			squares += value * value;
			(SUMS[v] as number) += value;
			(SUMS[row + v] as number) += value;
			(SUMS[column + v] as number) += value;
			(SUMS[quarter + v] as number) += value;
		}
	}
	const at = (v: number): number => SUMS[v] as number;
	const on = (v: number): number => INKED[v] as number;
	let least = at(3) - (at(0) ** 2 + at(1) ** 2 + at(2) ** 2) / 64;
	let best: Look = [" ", mean, mean];
	for (const [sign, parts] of BLOCKS) {
		if (least < 1) break;
		const inked = parts.length * ((parts[0] as number) < 16 ? 8 : 16);
		INKED.fill(0);
		for (const part of parts) for (let v = 0; v < 4; v++) (INKED[v] as number) += SUMS[(part + 1) * 4 + v] as number;
		let rest = at(3);
		for (const v of CHANNELS) rest -= on(v) ** 2 / inked + (at(v) - on(v)) ** 2 / (64 - inked);
		if (rest >= least - 1) continue;
		least = rest;
		const bare = 64 - inked;
		best = [
			sign,
			[on(0) / inked, on(1) / inked, on(2) / inked],
			[(at(0) - on(0)) / bare, (at(1) - on(1)) / bare, (at(2) - on(2)) / bare],
		];
	}
	return [best[0], nearest(best[1]), nearest(best[2])];
}

/** The colour in the cell closest to `mean`, so that an edge keeps the colours it has. */
function nearest(mean: Rgb): Rgb {
	let least = Number.POSITIVE_INFINITY;
	let at = 0;
	for (let i = 0; i < 64 * 3; i += 3) {
		let away = 0;
		for (const c of CHANNELS) away += ((PIXELS[i + c] as number) - mean[c]) ** 2;
		if (away >= least) continue;
		least = away;
		at = i;
	}
	return [PIXELS[at] as number, PIXELS[at + 1] as number, PIXELS[at + 2] as number];
}

const graphemes = new Intl.Segmenter();
const channels = (colour: Rgb): string => `${Math.round(colour[0])};${Math.round(colour[1])};${Math.round(colour[2])}`;
