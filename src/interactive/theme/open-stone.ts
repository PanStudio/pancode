// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The opened footer's drawing: the bar of `stone.ts` grown into the whole stone. What runs stands on the left and what
 * it runs on stands on the right; both fill towards the middle, where the amber point says whose turn it is.
 *
 * `drawOpenStone` is pure. It is as high as what it holds.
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
	type StoneColours,
	type StoneFacts,
	tonesOn,
	wide,
} from "./stone.js";

/** The rows a screen has to give before it opens, and the most it takes; on a large screen it takes up to `MOST_ROWS`. */
export const LEAST_OPEN_ROWS = 12;
const MOST_ROWS = 15;
const LARGE = { cols: 112, rows: 16 };
/** What a worker does or a branch's name, cut shorter than this, says nothing. */
const LEAST_SAID = 8;

/** One running thing. */
export interface StoneThing {
	readonly name: string;
	/** `read the flush path`, for a large screen. */
	readonly does: string;
	readonly time: string;
	/** Its time as a share of the longest one. */
	readonly share: number;
	readonly kind: "worker" | "shell";
	readonly waits: boolean;
	/** The operator chose it; these stand in the place of its time, in the longest form that fits. */
	readonly keys?: readonly string[] | undefined;
}

export interface OpenStoneFacts extends StoneFacts {
	/** In the order they stand in; those without a row are counted. */
	readonly things: readonly StoneThing[];
	/** The last row on the left, `2 loops` and `every 5, 30 min`, while no notice needs it. */
	readonly foot: readonly [name: string, state: string] | null;
	/** The key of the chosen tasks, and whether the last row is the chosen one. */
	readonly tasksKey?: string | undefined;
	readonly footChosen?: boolean;
	/** The size of the context window, `1M`. */
	readonly window: string;
	/** Share of the week's budget in use; null where the provider reports none. */
	readonly week: number | null;
	readonly cost: string | null;
}

/** `rows` is what the screen can give; the stone takes what its facts need. */
export function drawOpenStone(facts: OpenStoneFacts, cols: number, rows: number, colours: StoneColours): string[] {
	const k = tonesOn(colours);
	const { ask, clock, tasks, things, yolo, foot, used, week, cost } = facts;
	const busy = clock !== null;
	const large = cols >= LARGE.cols && rows >= LARGE.rows;
	const most = Math.min(rows, large ? MOST_ROWS : LEAST_OPEN_ROWS);
	const count = things.length + (tasks ? 1 : 0);
	// Two rows each and one for the last words; what does not fit is counted in a row of its own.
	const fits = 2 * count + 3 <= most ? count : Math.floor((most - 4) / 2);
	const means = week === null ? 7 : cost === null ? 8 : 9;
	const height = Math.min(most, Math.max(means, 2 * fits + (fits < count ? 4 : 3)));
	const sheet = new Sheet(cols, height, colours);
	const middle = Math.floor(cols / 2) + (busy ? 0.5 : 0);
	const left = 1;
	const right = cols - 1;
	const last = height - 2;

	const where = (x: number, y: number) => {
		const off = Math.abs(x - middle);
		const up = height - y;
		const corner = (near: number, high: number) =>
			(x < left + near || x > right - near) && (y < high || y > height - high);
		if (x < left || x > right || corner(1, 0.5) || corner(0.5, 1)) return null;
		if (off > up + 0.8) return x < middle ? "work" : "means";
		return off < up - 0.8 ? "you" : null;
	};
	const deep = colours.light ? 0.2 : 0.12;
	const lit = !busy || ask !== null;
	sheet.shape(where, (piece, x, y) => {
		const near = 0.09 * (1 - Math.min(1, Math.abs(x - middle) / middle));
		if (piece === "you")
			return lit ? mixInk(k.youTop, k.youFoot, y / (height - 2)) : mixInk(k.ground, k.youTop, colours.light ? 0.24 : 0.17);
		if (piece === "work") return mixInk(k.ground, k.work, (busy ? deep : deep * 0.7) + near);
		return yolo ? k.yolo : mixInk(k.ground, mixInk(k.contextTop, k.contextFoot, y / height), deep + near);
	});

	/** The cells a row has between the stone's edge and the cut. */
	const room = (y: number): number => Math.floor(middle) - height + y - 5;
	const onLeft = (y: number, runs: readonly Run[]) => sheet.words(left + 2, y, runs);
	const onRight = (y: number, runs: readonly Run[]) => sheet.words(right - 2 - wide(runs), y, runs);
	const chosenMark = (y: number) => sheet.words(left, y, [["›", k.amber, true]]);
	const centred = (y: number, runs: readonly Run[]) => sheet.words(middle - wide(runs) / 2, y, runs);
	/** A slab grows from the outer edge towards the middle; its end is cut like the stone. */
	const slab = (side: "left" | "right", y: number, share: number, ink: Ink): void => {
		const length = middle - height + y - 5;
		sheet.shape(
			(x, at) => {
				const from = side === "left" ? x - left - 2 : right - 2 - x;
				const slant = at - y - 0.5;
				if (at - y > 0.5 || from < 0 || from > length + slant) return null;
				return from > share * length + slant ? "rest" : "lit";
			},
			(piece, x) => (piece === "lit" ? ink : mixInk(sheet.groundAt(x, y) ?? k.ground, k.ink, 0.07)),
			y,
			y + 1,
		);
	};

	const ink = yolo ? k.dark : k.ink;
	const fill = yolo ? k.white : k.contextFoot;
	// The level stands under the model. A limit with no room beside what YOLO runs without stands at the left end.
	const level = (...warns: Array<string | null>): Run[] => [
		[yolo ? "YOLO" : facts.autonomy, ink, yolo !== null],
		[warns.flatMap((text) => (text ? ` ${text}` : [])).join(","), ink],
	];
	const whole = level(yolo?.limit ?? null, yolo?.exposed ?? null);
	const crowded = wide(whole) > room(2) + 4;
	onRight(2, crowded ? level(yolo?.exposed ?? null) : whole);
	const notice = facts.notice ?? (crowded && yolo?.limit ? { forms: [yolo.limit], alarm: true } : null);

	let y = 1;
	if (tasks) {
		onLeft(y, [
			[`${tasks.done} of ${tasks.total}`, k.ink, true],
			facts.tasksKey ? [`  ${facts.tasksKey}`, k.amber, true] : [" tasks done", k.ink],
		]);
		if (facts.tasksKey) chosenMark(y);
		slab("left", y + 1, tasks.done / tasks.total, k.work);
		y += 2;
	}
	const rowsForThings = fits - (tasks ? 1 : 0);
	const from = Math.max(0, things.findIndex(({ keys }) => keys !== undefined) + 1 - rowsForThings);
	const shown = things.slice(from, from + rowsForThings);
	for (const { name, does, time, share, kind, waits, keys } of shown) {
		// A long time gives way before the name does.
		const least = Math.min(LEAST_SAID, visibleWidth(name));
		const forms = keys ?? [time, time.replace(/ \d+ s$/u, "")];
		const took = forms.find((text) => room(y) - visibleWidth(text) - 2 >= least) ?? keys?.at(-1) ?? "";
		const free = room(y) - visibleWidth(took) - 2;
		const called = cut(name, free);
		const doing = large ? cut(does, free - visibleWidth(called) - 2) : "";
		const says = doing === does || visibleWidth(doing) >= LEAST_SAID ? doing : "";
		onLeft(y, [
			[called, k.ink, true],
			[says && `  ${says}`, k.ink],
			[`  ${took}`, keys ? k.amber : k.mid, keys !== undefined],
		]);
		if (keys) chosenMark(y);
		slab("left", y + 1, share, waits ? k.youTop : kind === "worker" ? k.work : k.contextTop);
		y += 2;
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
		const beside = wideRoom - visibleWidth(state) - 1;
		const both = beside >= Math.min(LEAST_SAID, visibleWidth(name));
		onLeft(last, [
			[cut(name, both ? beside : wideRoom), k.ink, true],
			[both ? ` ${state}` : "", facts.footChosen ? k.amber : k.ink, facts.footChosen === true],
		]);
		if (facts.footChosen) chosenMark(last);
	}

	const name = fitting(
		[facts.level && ` ${facts.level}`, ""].flatMap((tail) =>
			facts.model.map((model): Run[] => [
				[model, ink, true],
				[tail, ink],
			]),
		),
		room(1),
	);
	onRight(1, name.length > 0 ? name : [[cut(facts.model.at(-1) ?? "", room(1)), ink, true]]);
	const percent = (at: number, share: number, of: string) =>
		onRight(at, [
			[`${Math.round(share * 100)}%`, ink, true],
			[` of ${of}`, ink],
		]);
	if (used !== null) {
		percent(3, used, facts.window);
		slab("right", 4, used, fill);
	}
	if (week !== null) {
		percent(5, week, "the week");
		slab("right", 6, week, fill);
	}
	if (cost !== null)
		onRight(last, [
			[cost, ink, true],
			[" this session", ink],
		]);

	const wideAt = (line: number): number => 2 * (height - line) - 7;
	const time = clock === null ? [] : [clock, clock.replace(/( h \d+)? min.*$/u, (_, hour?: string) => hour ?? " min")];
	if (busy && ask === null)
		centred(
			1,
			fitting(
				time.map((text): Run[] => [[text, k.ink, true]]),
				wideAt(0),
			),
		);
	const words = ask ? ask.who.split(" ") : busy ? [] : ["your", "turn"];
	const named = !ask?.wants && words.every((word, line) => visibleWidth(word) <= wideAt(line));
	for (const [line, word] of (named ? words : [words[0] ?? "", "needs", "you"]).entries())
		centred(1 + line, [[cut(word, wideAt(line)), k.dark, true]]);
	return sheet.lines();
}
