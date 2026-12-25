// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The opened footer's drawing: the bar of `stone.ts` grown into the whole stone. What runs stands on the left and what
 * it runs on stands on the right; both fill towards the middle, where the amber point says what waits for the operator.
 *
 * `drawOpenStone` is pure. Every fact keeps its row, so one that is unknown leaves its place empty.
 */

import { visibleWidth } from "../../engine/tui.js";
import {
	cut,
	fitting,
	type Ink,
	mixInk,
	noticeRuns,
	type Run,
	Sheet,
	type StoneAsk,
	type StoneColours,
	type StoneFacts,
	TONES,
	wide,
} from "./stone.js";

/** From this size on the stone has its large form. */
const LARGE = { cols: 112, rows: 16 };
/** The rows of the small form, below which it does not open. */
export const LEAST_OPEN_ROWS = 12;
/** What a worker does, cut shorter than this, says nothing. */
const LEAST_DOES = 8;

/** One running thing. */
export interface StoneThing {
	readonly name: string;
	/** `read the flush path`, for the large form. */
	readonly does: string;
	readonly time: string;
	/** Its time as a share of the longest one. */
	readonly share: number;
	readonly kind: "worker" | "shell";
	readonly waits: boolean;
}

export interface OpenStoneFacts extends StoneFacts {
	/** In the order they stand in; those without a row are counted. */
	readonly things: readonly StoneThing[];
	/** The last row on the left, `flush-overlap` and `has changes`, while no notice needs it. */
	readonly foot: readonly [name: string, state: string] | null;
	/** `thinking high`, the level's long form. */
	readonly thinking: string;
	/** The size of the context window, `1M`. */
	readonly window: string;
	/** Share of the week's budget in use; null where the provider reports none. */
	readonly week: number | null;
	readonly cost: string | null;
	/** The clock as large figures: `42s`, `3:05`, `1h05`. */
	readonly figures: string;
}

/** Five squares high; a square is one cell wide and half a cell high. */
const FIGURES: Readonly<Record<string, string>> = {
	0: "###|# #|# #|# #|###",
	1: "## | # | # | # |###",
	2: "###|  #|###|#  |###",
	3: "###|  #|###|  #|###",
	4: "# #|# #|###|  #|  #",
	5: "###|#  |###|  #|###",
	6: "###|#  |###|# #|###",
	7: "###|  #|  #|  #|  #",
	8: "###|# #|###|# #|###",
	9: "###|# #|###|  #|###",
	s: "   |###|#  | ##|###",
	h: "#  |#  |###|# #|# #",
	":": " |#| |#| ",
};

/** A question broken over the point's narrowing rows; null when it does not fit. */
function brokenInto(text: string, roomAt: (line: number) => number): string[] | null {
	const lines: string[] = [];
	for (const word of text.split(" ")) {
		const longer = `${lines.at(-1)} ${word}`;
		if (lines.length > 0 && visibleWidth(longer) <= roomAt(lines.length - 1)) lines[lines.length - 1] = longer;
		else lines.push(word);
	}
	return lines.every((line, index) => visibleWidth(line) <= roomAt(index)) ? lines : null;
}

function askLines(ask: StoneAsk, roomAt: (line: number) => number): string[] {
	if (ask.wants === "") return ask.who.split(" ");
	const question = ask.brief.endsWith("?") ? brokenInto(ask.brief, roomAt) : null;
	return question ?? [cut(ask.who, roomAt(0)), "needs", "you"];
}

/** `rows` is what the screen can give; the stone takes what its form needs. */
export function drawOpenStone(facts: OpenStoneFacts, cols: number, rows: number, colours: StoneColours): string[] {
	const k = colours.light ? TONES.light : TONES.dark;
	const { ask, clock, tasks, things, yolo, notice, foot, used, week } = facts;
	const busy = clock !== null;
	const small = cols < LARGE.cols || rows < LARGE.rows;
	const height = Math.min(rows, small ? LEAST_OPEN_ROWS : busy ? 16 : 15);
	const sheet = new Sheet(cols, height, colours);
	const middle = Math.floor(cols / 2) + (busy ? 0.5 : 0);
	const left = 1;
	const right = cols - 1;
	const top = small ? 3 : busy ? 5 : 4;
	const last = height - 2;

	const where = (x: number, y: number) => {
		const off = Math.abs(x - middle);
		const up = height - y;
		const corner = (near: number, high: number) =>
			(x < left + near || x > right - near) && (y < high || y > height - high);
		if (x < left || x > right || corner(1, 0.5) || corner(0.5, 1)) return null;
		if (off > up + 0.8) return x < middle ? "work" : "means";
		if (y < top) return off < up - 0.8 ? "may" : null;
		return y > top + 0.5 && off < up - 1.8 ? "you" : null;
	};
	const deep = colours.light ? 0.2 : 0.12;
	const lit = !busy || ask !== null;
	sheet.shape(where, (piece, x, y) => {
		const near = 0.09 * (1 - Math.min(1, Math.abs(x - middle) / middle));
		if (piece === "you")
			return lit
				? mixInk(k.youTop, k.youFoot, (y - top) / (height - top - 2))
				: mixInk(k.ground, k.youTop, colours.light ? 0.24 : 0.17);
		if (piece === "work") return mixInk(k.ground, k.work, (busy ? deep : deep * 0.7) + near);
		if (piece === "may") {
			const strength = colours.light ? (busy ? 0.5 : 0.32) : busy ? 0.36 : 0.22;
			return mixInk(k.ground, mixInk(k.work, k.contextTop, (x - middle + height) / (2 * height)), strength);
		}
		return yolo ? k.yolo : mixInk(k.ground, mixInk(k.contextTop, k.contextFoot, y / height), deep + near);
	});

	/** The cells a row has between the stone's edge and the cut. */
	const room = (y: number): number => Math.floor(middle) - height + y - 5;
	const onLeft = (y: number, runs: readonly Run[]) => sheet.words(left + 2, y, runs);
	const onRight = (y: number, runs: readonly Run[]) => sheet.words(right - 2 - wide(runs), y, runs);
	const centred = (y: number, runs: readonly Run[]) => sheet.words(middle - wide(runs) / 2, y, runs);
	/** A slab grows from the outer edge towards the middle; its end is cut like the stone. */
	const slab = (side: "left" | "right", y: number, share: number, tall: number, ink: Ink): void => {
		const length = middle - height + y - 5;
		sheet.shape(
			(x, at) => {
				const from = side === "left" ? x - left - 2 : right - 2 - x;
				const slant = at - y - 0.5;
				if (at - y > tall || from < 0 || from > length + slant) return null;
				return from > share * length + slant ? "rest" : "lit";
			},
			(piece, x) => (piece === "lit" ? ink : mixInk(sheet.groundAt(x, y) ?? k.ground, k.ink, 0.07)),
			y,
			y + 1,
		);
	};

	const count = things.length + (tasks ? 1 : 0);
	const airy = !small && count <= Math.floor((height - 4) / 3);
	const pitch = airy ? 3 : 2;
	const thick = airy ? 1 : 0.5;
	let y = 1;
	if (tasks) {
		onLeft(y, [
			[`${tasks.done} of ${tasks.total}`, k.ink, true],
			[" tasks done", k.ink],
		]);
		slab("left", y + 1, tasks.done / tasks.total, thick, k.work);
		y += pitch;
	}
	const shown = things.slice(0, Math.floor((height - 4) / 2) - (tasks ? 1 : 0));
	for (const { name, does, time, share, kind, waits } of shown) {
		const free = room(y) - visibleWidth(time) - 2;
		const called = cut(name, free);
		const doing = small ? "" : cut(does, free - visibleWidth(called) - 2);
		const says = doing === does || visibleWidth(doing) >= LEAST_DOES ? doing : "";
		onLeft(y, [
			[called, k.ink, true],
			[says && `  ${says}`, k.ink],
			[`  ${time}`, k.mid],
		]);
		slab("left", y + 1, share, thick, waits ? k.youTop : kind === "worker" ? k.work : k.contextTop);
		y += pitch;
	}
	if (things.length > shown.length) onLeft(y, [[`and ${things.length - shown.length} more`, k.ink]]);
	// The cut leaves a gap of four cells, which these words may cross in a narrow stone.
	const none = busy ? ["Nothing else is running", "Nothing else runs"] : ["Nothing is running"];
	if (count === 0)
		onLeft(
			1,
			fitting(
				none.map((text): Run[] => [[text, k.ink, true]]),
				room(1) + 4,
			),
		);
	// The cut has almost closed down here.
	const wideRoom = room(last) + 2;
	if (notice) onLeft(last, noticeRuns(notice, wideRoom, k));
	else if (foot) {
		const [name, state] = foot;
		onLeft(last, [
			[cut(name, wideRoom - visibleWidth(state) - 1), k.ink, true],
			[` ${state}`, k.ink],
		]);
	}

	const ink = yolo ? k.dark : k.ink;
	const fill = yolo ? k.white : k.contextFoot;
	const tails = [small ? "" : facts.thinking, facts.level, ""].map((text, index) =>
		text === "" && index < 2 ? null : text && ` ${text}`,
	);
	const models = tails.flatMap((tail) =>
		tail === null
			? []
			: facts.model.map((name): Run[] => [
					[name, ink, true],
					[tail, ink],
				]),
	);
	const name = fitting(models, room(1));
	onRight(1, name.length > 0 ? name : [[cut(facts.model.at(-1) ?? "", room(1)), ink, true]]);
	const percent = (at: number, share: number, of: string) =>
		onRight(at, [
			[`${Math.round(share * 100)}%`, ink, true],
			[` of ${of}`, ink],
		]);
	if (used !== null) {
		percent(3, used, small ? facts.window : `${facts.window} context`);
		if (small) slab("right", 4, used, 0.5, fill);
		else if (colours.shape)
			for (let i = 0; i < 100; i++) {
				const x = right - 3 - Math.floor(i / 5) * 2;
				const at = 4 + (i % 5);
				const rest = mixInk(sheet.groundAt(x, at) ?? k.ground, fill, colours.light ? 0.34 : 0.22);
				sheet.words(x, at, [["▄", i < Math.round(used * 100) ? fill : rest]]);
			}
	}
	if (week !== null) {
		const at = small ? 5 : 10;
		percent(at, week, small ? "the week" : "this week's budget");
		slab("right", at + 1, week, small ? 0.5 : 1, fill);
	}
	if (facts.cost !== null)
		onRight(last, [
			[facts.cost, ink, true],
			[" this session", ink],
		]);

	if (busy) {
		if (small || !colours.shape) centred(1, [[clock, k.ink, true]]);
		else {
			const figures = [0, 1, 2, 3, 4].map((line) =>
				[...facts.figures].map((sign) => FIGURES[sign]?.split("|")[line] ?? "").join(" "),
			);
			const from = Math.round(middle - (figures[0]?.length ?? 0) / 2);
			sheet.shape(
				(x, at) => (figures[Math.floor(at * 2 - 1)]?.[Math.floor(x - from)] === "#" ? "on" : null),
				() => k.ink,
				0,
				4,
			);
		}
	}
	const at = !busy ? 1 : small ? 2 : 4;
	const level: Run[] = yolo ? [["YOLO", k.ink, true]] : [[facts.autonomy, k.ink]];
	centred(at, yolo?.limit ? fitting([[...level, [`, ${yolo.limit}`, k.ink]], level], 2 * (height - at - 2)) : level);
	const roomAt = (line: number): number => Math.floor(2 * (height - top - line - 3.8));
	const lines = ask !== null ? askLines(ask, roomAt) : busy ? [] : ["your", "turn"];
	for (const [line, text] of lines.entries()) centred(top + 1 + line, [[text, k.dark, true]]);
	return sheet.lines();
}
