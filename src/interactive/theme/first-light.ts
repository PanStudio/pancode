// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * First light, the top of PanCode's screen: the name stands on a line of light, emerald to the left and azure to the
 * right, with the mark's amber heart between Pan and Code. The welcome fills every row above the input box. When the
 * first message goes out the line rises, the letters leave over the top, and the light stays as the one row of the
 * header, with the heart's point at its left end and what the header says on it.
 *
 * Everything here is a pure drawing of its arguments. Shapes are drawn at an eighth of a cell, and every cell becomes
 * the block character and the two colours that fit it best: halves, quadrants and eighths only, because the
 * maintainer's font has no triangles.
 */
import { GLYPH } from "../../core/glyphs.js";
import { hexRgb } from "../../core/theme-sgr.js";
import { contrastRatio, type Rgb, relativeLuminance } from "../../core/theme-token-hex.js";
import { visibleWidth } from "../../engine/tui.js";

/** Under this width the letters have no air around them. */
export const FIRST_LIGHT_MIN_COLS = 60;
/** A shorter terminal keeps its rows for the chat. */
export const FIRST_LIGHT_MIN_ROWS = 20;
/** Where the header's mark comes to its point, and the columns its words leave free at either end. */
const MARK_AT = 3.5;
export const HEADER_LEFT = 8;
export const HEADER_RIGHT = 2;

/** Words of one kind in the header; `words` are the operator's own. */
export type HeaderRun = readonly [text: string, ink: "pan" | "strong" | "words" | "plain", bold?: boolean];

export interface FirstLightWords {
	/** The project folder's name. */
	readonly folder: string;
	/** The welcome's last two rows: what there is, and when it was or what to do about it. */
	readonly say: readonly [string, string];
	/** The two ends of the header, already cut to the room they have. */
	readonly left: readonly HeaderRun[];
	readonly right: readonly HeaderRun[];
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
const smooth = (x: number): number => clamp(x) ** 2 * (3 - 2 * clamp(x));

/** `rows` are the rows above the input box, and `t` runs from the welcome at 0 to the header at 1. */
export function drawFirstLight(words: FirstLightWords, cols: number, rows: number, t: number, ink: FirstLightInk) {
	const e = ease(clamp(t));
	const middle = Math.floor(cols / 2);
	const [largest] = SIZES.find(([size, wide]) => size <= rows * 0.28 && wide <= cols) ?? [SMALLEST];
	const line = Math.round(lerp(rows * 0.56, 1, e));
	const want = lerp(largest, SMALLEST, e);
	let size = SMALLEST;
	for (const [other] of SIZES) if (Math.abs(other - want) <= Math.abs(size - want)) size = other;
	const cells = new Cells(cols, Math.round(lerp(rows, 1, e)), light(cols, ink, rows, line, e));
	const aside = smooth((t - 0.5) / 0.5);
	heart(cells, ink, lerp(middle, MARK_AT, aside), line, lerp(Math.round(largest * 0.8), 4, e), aside);
	const foot = Math.round(line * (1 - smooth((t - 0.35) / 0.3)) * 2) / 2;
	const air = Math.round(size * 0.72) + 1;
	const pan = word("Pan", size);
	cells.fill(pan.shapes, ink.pan, middle - air - pan.width, foot);
	cells.fill(word("Code", size).shapes, ink.code, middle + air, foot);
	if (e < 0.2) welcomeWords(cells, words, ink, rows, line, 1 - e * 5);
	if (e > 0.9) headerWords(cells, words, ink, (e - 0.9) * 10);
	return cells.rows();
}

/** The light behind the letters, the line they stand on and a little of it on the ground. */
interface Light {
	readonly ground: Rgb;
	/** The row under the line, whose first quarter the line itself takes. */
	readonly line: number;
	/** Each column's colour at full strength, and the line's. */
	readonly lit: readonly Rgb[];
	readonly edge: readonly Rgb[];
	/** How much of a column's colour is left `y` rows down. */
	strength(y: number): number;
}
function light(cols: number, ink: FirstLightInk, rows: number, line: number, e: number): Light {
	const middle = Math.floor(cols / 2);
	const reach = lerp(Math.min(line, cols * 0.3), 60, e ** 6);
	const power = lerp(1.7, 0, e ** 3);
	const soft = cols * 0.22;
	const lit: Rgb[] = [];
	const edge: Rgb[] = [];
	for (let x = 0; x < cols; x++) {
		const from = x + 0.5 - middle;
		const far = clamp(Math.abs(from) / (cols / 2)) ** 1.5;
		const side = clamp(from / soft + 0.5);
		const blend = side * side * (3 - 2 * side);
		const wing = mix(mix(ink.left, ink.leftFar, far), mix(ink.right, ink.rightFar, far), blend);
		// The header's light starts at its mark: emerald that fades out, then azure that gathers at the right end.
		const along = clamp((x - MARK_AT) / (cols - MARK_AT));
		const near = mix(ink.left, ink.leftFar, clamp(along / 0.6) ** 0.9);
		const end = mix(ink.right, ink.rightFar, clamp((1 - along) / 0.75) ** 1.1 * 0.55 + 0.25);
		const row = mix(near, end, smooth((along - 0.3) / 0.45));
		lit.push(mix(mix(wing, mix(ink.pan, ink.code, blend), 0.22 * (1 - far)), row, e));
		edge.push(mix(ink.ground, mix(ink.pan, ink.code, side), 0.75 * (1 - far) ** 1.2));
	}
	const strength = (y: number): number =>
		y > line ? 0.3 * clamp(1 - (y - line) / (rows * 0.16)) ** 2 : clamp(1 - (line - y) / reach) ** power;
	return { ground: ink.ground, line, lit, edge, strength };
}

/**
 * The V of the mark cut out of the light, a bar on top and the amber heart in it. On its way `aside` the heart widens to
 * the point the header has, whose last form is drawn by hand.
 */
function heart(cells: Cells, ink: FirstLightInk, middle: number, line: number, tall: number, aside: number): void {
	if (aside === 1) {
		cells.fill([box(-MARK_AT, -1, 2 * MARK_AT, 1)], ink.ground, middle, line);
		for (const [i, deep] of [3, 6, 8, 6, 3].entries()) {
			const glow = mix(ink.heart, ink.heartLow, 0.5 - 0.15 * Math.abs(i - 2));
			cells.fill([box(i - 2.5, -1, 1, deep / 8)], glow, middle, line);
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
	const toward = (from: number[], to: number[]): number[] => from.map((v, i) => lerp(v, to[i] ?? v, aside));
	cells.fill([toward(trapeze(4, 60, 0), box(-MARK_AT, -1, 2 * MARK_AT, 1))], ink.ground, middle, line);
	cells.fill([toward(trapeze(4, 22.5, 5.6), box(-3, -2, 6, 1))], ink.top, middle, line);
	const glow = (y: number): Rgb => mix(ink.heart, ink.heartLow, clamp((y - (line + at(0, 27.5)[1])) / (24.4 * scale)));
	const amber = [...at(19.93, 27.5), ...at(44.07, 27.5), ...at(32, 51.87)];
	cells.fill([toward(amber, [-3, -1, 3, -1, 0, 0])], glow, middle, line);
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

/** On the light, each word as strong as it takes to be read there. */
function headerWords(cells: Cells, words: FirstLightWords, ink: FirstLightInk, shown: number): void {
	const say = (from: number, runs: readonly HeaderRun[]): void => {
		let x = from;
		for (const [text, kind, bold] of runs) {
			let colour = ink[kind === "words" ? "strong" : kind];
			const ground = relativeLuminance(cells.lightAt(x));
			for (let i = 0; i < 6 && contrastRatio(relativeLuminance(colour), ground) < 4.6; i++)
				colour = mix(colour, ink.strong, 0.4);
			x = cells.write(x, 0, text, colour, shown, bold);
		}
	};
	say(HEADER_LEFT, words.left);
	say(cells.cols - HEADER_RIGHT - runsWidth(words.right), words.right);
}
export const runsWidth = (runs: readonly HeaderRun[]): number =>
	runs.reduce((width, [text]) => width + visibleWidth(text), 0);

/** `text` in `room` cells, ending in an ellipsis when it has to stop early. */
export function cut(text: string, room: number): string {
	if (visibleWidth(text) <= room) return text;
	let kept = "";
	for (const { segment } of graphemes.segment(text)) {
		if (visibleWidth(kept + segment + GLYPH.ellipsis) > room) break;
		kept += segment;
	}
	return `${kept.trimEnd()}${GLYPH.ellipsis}`;
}

// ---- letters ----

/** Rows to the em at which the outlines fall on whole half rows, and the columns a screen needs for the name at each. */
const SIZES = [
	[14.2, 179],
	[11.4, 150],
	[9.5, 122],
	[8.5, 111],
	[7.6, 98],
	[6.6, 86],
	[5.7, 77],
] as const;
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

/** The same letters by hand on half cells and half rows, 3.5 rows high, with stems of one and a half cells. */
const BY_HAND: Readonly<Record<string, string>> = {
	P: "##########. ###.....### ###.....### ###.....### ##########. ###........ ###........",
	a: ".......... .......... .########. .......### .######### ###....### .#########",
	n: ".......... .......... #########. ###....### ###....### ###....### ###....###",
	C: ".#########. ###.....### ###........ ###........ ###........ ###.....### .#########.",
	o: ".......... .......... .########. ###....### ###....### ###....### .########.",
	d: ".......### .......### .######### ###....### ###....### ###....### .#########",
	e: ".......... .......... .########. ###....### ########## ###....... .#########",
};

/** Shapes relative to the word's left end and its baseline, in cells and rows. */
interface Word {
	readonly width: number;
	readonly shapes: readonly (readonly number[])[];
}
const drawn = new Map<string, Word>();
/** A word at `size` rows to the em; at the smallest it is the hand-drawn one. */
function word(text: string, size: number): Word {
	const key = `${text}${size}`;
	const known = drawn.get(key);
	if (known) return known;
	const gap = size === SMALLEST ? 1 : Math.max(1, Math.round(size * 0.07 * CELL_RATIO * 2) / 2);
	const shapes: number[][] = [];
	let x = 0;
	for (const letter of text) {
		const { width, shapes: own } = size > SMALLEST ? outlined(letter, size) : byHand(letter);
		for (const shape of own) shapes.push(shape.map((v, i) => (i % 2 ? v : x + v)));
		x += width + gap;
	}
	const made = { width: x - gap, shapes };
	drawn.set(key, made);
	return made;
}

const box = (x: number, y: number, width: number, high: number): number[] => {
	return [x, y, x + width, y, x + width, y + high, x, y + high];
};

function byHand(letter: string): Word {
	const rows = (BY_HAND[letter] ?? "").split(" ");
	const shapes = rows.flatMap((row, index) =>
		[...row.matchAll(/#+/gu)].map((run) => box(run.index / 2, index / 2 - 3.5, run[0].length / 2, 0.5)),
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
	const levels = edges(paths, 1)
		.map((v) => -v)
		.sort((a, b) => a - b);
	for (const [i, v] of levels.entries()) {
		if (i === 0 || v - (from.at(-1) ?? 0) > 0.4 / size) from.push(v);
		else if (i === levels.length - 1) from[from.length - 1] = v;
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

/**
 * The block characters, each by the part of a cell it inks beside those of the one before it: 0-7 its eighths from the
 * top, 8-15 from the left, 16-19 its quarters. The others are the same cuts with the two colours changed over.
 */
interface Block {
	readonly sign: string;
	readonly part: number;
	readonly eighths: number;
}
const BLOCKS: readonly Block[] = [
	...[..."▁▂▃▄▅▆▇"].map((sign, i) => ({ sign, part: 7 - i, eighths: i + 1 })),
	...[..."▏▎▍▌▋▊▉"].map((sign, i) => ({ sign, part: 8 + i, eighths: i + 1 })),
	...[..."▘▝▖▗"].map((sign, i) => ({ sign, part: 16 + i, eighths: 2 })),
	{ sign: "▚", part: 16, eighths: 4 },
];

interface Written {
	readonly text: string;
	readonly colour: Rgb;
	readonly shown: number;
	readonly bold: boolean;
}

class Cells {
	/** The shapes over the light, 8 by 8 to a cell: 0 for none, else the colour's place in `paints`. */
	private readonly shapes: Uint8Array;
	private readonly paints: Rgb[] = [BLACK];
	/** The cells a shape reaches; the others hold nothing but the light. */
	private readonly shaped: Uint8Array;
	private readonly over = new Map<number, Written>();

	constructor(
		readonly cols: number,
		readonly height: number,
		private readonly behind: Light,
	) {
		this.shapes = new Uint8Array(cols * height * 64);
		this.shaped = new Uint8Array(cols * height);
	}

	/** Closed outlines of x y pairs, moved to (`left`, `top`) and filled with a colour or with one for each height. */
	fill(outlines: Word["shapes"], paint: Rgb | ((y: number) => Rgb), left: number, top: number): void {
		const wide = this.cols * 8;
		/** Where the outlines cross the middle of each row of points, and which way round. */
		const crossed: [x: number, turn: number][][] = [];
		for (const path of outlines) {
			for (let i = 0; i < path.length; i += 2) {
				const next = (i + 2) % path.length;
				const x0 = (left + (path[i] as number)) * 8;
				const y0 = (top + (path[i + 1] as number)) * 8;
				const x1 = (left + (path[next] as number)) * 8;
				const y1 = (top + (path[next + 1] as number)) * 8;
				const end = Math.min(this.height * 8, Math.ceil(Math.max(y0, y1) - 0.5));
				for (let row = Math.max(0, Math.ceil(Math.min(y0, y1) - 0.5)); row < end; row++) {
					crossed[row] ??= [];
					crossed[row]?.push([x0 + ((row + 0.5 - y0) / (y1 - y0)) * (x1 - x0), y0 < y1 ? 1 : -1]);
				}
			}
		}
		if (typeof paint !== "function") this.paints.push(single(paint));
		for (const [row, hits] of crossed.entries()) {
			if (!hits) continue;
			hits.sort((a, b) => a[0] - b[0]);
			if (typeof paint === "function") this.paints.push(single(paint((row + 0.5) / 8)));
			let depth = 0;
			for (const [i, [from, turn]] of hits.entries()) {
				depth += turn;
				if (depth === 0) continue;
				const start = Math.max(0, Math.ceil(from - 0.5));
				const end = Math.min(wide, Math.ceil((hits[i + 1]?.[0] ?? 0) - 0.5));
				if (start >= end) continue;
				this.shapes.fill(this.paints.length - 1, row * wide + start, row * wide + end);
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

	/** The light on a header's row at column `x`. */
	lightAt(x: number): Rgb {
		return this.behind.lit[Math.min(this.cols - 1, Math.max(0, x))] ?? this.behind.ground;
	}

	/**
	 * A cell says only the colours it changes. The first picture is drawn before anything is compiled, and the build gives
	 * every function its name as it is made, so what runs for each cell takes nothing apart and makes no functions.
	 */
	rows(): string[] {
		const { ground, line, lit } = this.behind;
		return Array.from({ length: this.height }, (_, y) => {
			let row = "";
			let fgNow = -1;
			let bgNow = -1;
			let boldNow = false;
			const { strength } = this.behind;
			const strengths: Quarters = [strength(y + 0.125), strength(y + 0.375), strength(y + 0.625), strength(y + 0.875)];
			const upper = (strengths[0] + strengths[1]) / 2;
			const lower = (strengths[2] + strengths[3]) / 2;
			const range = Math.abs(strengths[0] - strengths[3]);
			for (let x = 0; x < this.cols; x++) {
				const place = y * this.cols + x;
				const colour = lit[x] as Rgb;
				const written = this.over.get(place);
				const far = apart(colour, ground);
				let sign = " ";
				let fg = fgNow;
				let bg = 0;
				if (written === undefined && this.shaped[place] === 0 && y !== line && far * range < SHARP) {
					// Most cells hold only the light, which is the same all across.
					if (far * Math.abs(upper - lower) < STEP) bg = tint(ground, colour, (upper + lower) / 2);
					else {
						sign = "▀";
						fg = tint(ground, colour, upper);
						bg = tint(ground, colour, lower);
					}
				} else {
					const look = this.cell(x, y, strengths);
					const under = written && look[0] !== " " ? mix(look[1], look[2], 0.5) : look[2];
					sign = written ? written.text : look[0];
					if (sign !== " ") fg = written ? tint(under, written.colour, written.shown) : tint(look[1], look[1], 0);
					bg = tint(under, under, 0);
				}
				const bold = written?.bold === true;
				let style = bold === boldNow ? "" : bold ? ";1" : ";22";
				if (fg !== fgNow) style += `;38;2;${fg >> 16};${(fg >> 8) & 255};${fg & 255}`;
				if (bg !== bgNow) style += `;48;2;${bg >> 16};${(bg >> 8) & 255};${bg & 255}`;
				row += style ? `\x1b[${style.slice(1)}m${sign}` : sign;
				fgNow = fg;
				bgNow = bg;
				boldNow = bold;
			}
			return `${row}\x1b[0m`;
		});
	}

	/** The block character for a cell with more in it than the light, with the sign's colour and its ground's. */
	private cell(x: number, y: number, strengths: Quarters): Look {
		const { ground, line, lit, edge } = this.behind;
		const colour = lit[x] as Rgb;
		// A cell holds a few colours: which, and how many points of each part of it have them.
		const found: number[] = [];
		const colours: Rgb[] = [];
		COUNTS.fill(0);
		for (let i = 0; i < 64; i++) {
			const paint = this.shapes[((y * 8 + (i >> 3)) * this.cols + x) * 8 + (i & 7)] as number;
			const source = paint === 0 ? i >> 4 : paint + 3;
			let place = found.indexOf(source);
			if (place < 0) {
				place = found.push(source) - 1;
				if (paint > 0) colours.push(this.paints[paint] as Rgb);
				else
					colours.push(source === 0 && y === line ? (edge[x] as Rgb) : single(mix(ground, colour, strengths[source as 0])));
			}
			(COUNTS[(i >> 3) * 64 + place] as number)++;
			(COUNTS[(8 + (i & 7)) * 64 + place] as number)++;
			(COUNTS[(16 + ((i & 7) >> 2) + (i >> 5) * 2) * 64 + place] as number)++;
			(COUNTS[WHOLE * 64 + place] as number)++;
		}
		let range = 0;
		for (let c = 0; c < 3; c++) {
			let low = 255;
			let high = 0;
			for (let i = 0; i < colours.length; i++) {
				const value = (colours[i] as Rgb)[c as 0];
				if (value < low) low = value;
				if (value > high) high = value;
			}
			range += high - low;
		}
		if (range >= SHARP) return bestBlock(colours);
		const upper = added(added([0, 0, 0], colours, 16), colours, 17);
		const lower = added(added([0, 0, 0], colours, 18), colours, 19);
		return halves(mix(BLACK, upper, 1 / 32), mix(BLACK, lower, 1 / 32));
	}
}
/** From these differences on a cell has an edge in it, and its two halves a step. */
const SHARP = 30;
const STEP = 2;
const BLACK: Rgb = [0, 0, 0];
/** A cell without an edge, only a slow change: two halves at most. */
const halves = (upper: Rgb, lower: Rgb): Look => {
	if (apart(upper, lower) >= STEP) return ["▀", upper, lower];
	const mean = mix(upper, lower, 0.5);
	return [" ", mean, mean];
};
const apart = (a: Rgb, b: Rgb): number => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
/** `mix`, as one number of eight bits to a colour. */
const tint = (a: Rgb, b: Rgb, t: number): number =>
	(Math.round(a[0] + (b[0] - a[0]) * t) << 16) |
	(Math.round(a[1] + (b[1] - a[1]) * t) << 8) |
	Math.round(a[2] + (b[2] - a[2]) * t);
/** How strong the light is in each quarter of a row, from top to bottom. */
type Quarters = readonly [number, number, number, number];
/** A sign, its colour and the colour of its ground. */
type Look = readonly [string, Rgb, Rgb];
/** For each part of the cell being looked at, and for the whole of it, how many points have which of its colours. */
const COUNTS = new Uint8Array(21 * 64);
const WHOLE = 20;
/** Rounded as the drawing rounds, which decides between two shades that are equally close. */
const single = (colour: Rgb): Rgb => [Math.fround(colour[0]), Math.fround(colour[1]), Math.fround(colour[2])];

/** `sum` with the colours of a part's points added to it. */
function added(sum: [number, number, number], colours: readonly Rgb[], part: number): [number, number, number] {
	for (let i = 0; i < colours.length; i++) {
		const count = COUNTS[part * 64 + i] as number;
		if (count === 0) continue;
		const colour = colours[i] as Rgb;
		sum[0] += colour[0] * count;
		sum[1] += colour[1] * count;
		sum[2] += colour[2] * count;
	}
	return sum;
}

/** What a side's points have in common: the more both sides have, the less difference is left. */
const spread = (sum: Rgb, points: number): number => (sum[0] ** 2 + sum[1] ** 2 + sum[2] ** 2) / points;

/** The block that leaves the least difference between a cell's 64 points and the mean colour on either side of its edge. */
function bestBlock(colours: readonly Rgb[]): Look {
	const all = added([0, 0, 0], colours, WHOLE);
	let squares = 0;
	for (let i = 0; i < colours.length; i++) squares += spread(colours[i] as Rgb, 1) * (COUNTS[WHOLE * 64 + i] as number);
	let least = squares - spread(all, 64);
	let best: Look | null = null;
	let on: [number, number, number] = [0, 0, 0];
	for (let i = 0; i < BLOCKS.length && least >= 1; i++) {
		const { sign, part, eighths } = BLOCKS[i] as Block;
		if (eighths === 1 || (part > 15 && eighths === 2)) on = [0, 0, 0];
		added(on, colours, part);
		const off: Rgb = [all[0] - on[0], all[1] - on[1], all[2] - on[2]];
		const rest = squares - spread(on, eighths * 8) - spread(off, 64 - eighths * 8);
		if (rest >= least - 1) continue;
		least = rest;
		best = [sign, mix(BLACK, on, 1 / (eighths * 8)), mix(BLACK, off, 1 / (64 - eighths * 8))];
	}
	const mean = mix(BLACK, all, 1 / 64);
	return best ? [best[0], nearest(best[1], colours), nearest(best[2], colours)] : [" ", mean, mean];
}

/** The colour in the cell closest to `mean`, so that an edge keeps the colours it has. */
function nearest(mean: Rgb, colours: readonly Rgb[]): Rgb {
	let best = colours[0] as Rgb;
	let least = Number.POSITIVE_INFINITY;
	for (let i = 0; i < colours.length; i++) {
		const colour = colours[i] as Rgb;
		const away = (colour[0] - mean[0]) ** 2 + (colour[1] - mean[1]) ** 2 + (colour[2] - mean[2]) ** 2;
		if (away >= least) continue;
		least = away;
		best = colour;
	}
	return best;
}

const graphemes = new Intl.Segmenter();
