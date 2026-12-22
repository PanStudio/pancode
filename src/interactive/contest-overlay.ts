// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The screen of a bare `/arena` or `/climb`: this repository's contests, the chosen one's rounds and coders, a coder's
 * answer and diff, and the operator's vote. It draws what `show` and `list` say (`src/cli/contest.ts`) and acts through
 * the same requests, so a key and a typed command do one thing.
 */
import {
	answerContest,
	type ContestFacts,
	type ContestRequest,
	changeOf,
	contestFacts,
	contestRoot,
	contestsHere,
	type PlayRequest,
	standingsOf,
} from "../cli/contest.js";
import { errorText } from "../core/type-guards.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { readRunRecordAsync } from "../domains/telemetry/index.js";
import type { Component, OverlayHandle, TUI } from "../engine/tui.js";
import { isKeyRelease, matchesKey, wrapTextWithAnsi } from "../engine/tui.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import { settledRunView } from "../session-control/view-artifacts/run-records.js";
import { git } from "../tools/worktree-git.js";
import {
	type CoderRow,
	coderRows,
	contestDetail,
	contestHints,
	contestRowLines,
	emptyLines,
	resumable,
	roundToVote,
	standingsLines,
} from "./contest-view-model.js";
import { displaySafe } from "./display-safe.js";
import { recordedRunAnswerLines } from "./fleet-run-history.js";
import { localKey } from "./keyboard-owner.js";
import {
	buildResponsiveHint,
	centeredWindow,
	fitRows,
	pageVerb,
	type RowBudgetedBody,
	ScrollingBody,
	showPancodeOverlayFrame,
} from "./overlay-frame.js";
import { renderMutationDiffBlock } from "./renderers/tool-result-text.js";
import { GLYPH, pancodeTheme, positionRow, rule, sectionRule } from "./theme/index.js";

/** How often the open screen asks again: a coder's clock is the fastest thing on it. */
const REFRESH_MS = 1_000;
const LIST_MIN_WIDTH = 36;
const LIST_MAX_WIDTH = 60;
/** The coders' table keeps its columns down to this width; a narrower screen stacks the two sides. */
const DETAIL_MIN_WIDTH = 70;
/** A generated file can make a diff of any size; past this the branch or `git diff` is the better reader. */
const DIFF_MAX_ROWS = 2_000;

export interface ContestOverlayDeps {
	/** The command that opened the screen; its newest contest is chosen first. */
	readonly form: ContestFacts["form"];
	readonly stateDir: string;
	readonly dispatch: Pick<DispatchContract, "listRuns">;
	/** Go on with a contest beside the chat, as the typed `resume` does; settles when it ends. */
	readonly play: (request: PlayRequest) => Promise<void>;
	readonly notify: (text: string) => void;
	readonly onClose: () => void;
	readonly requestRender: () => void;
}

/** A key that ends something asks once more, and only the same key again does it. */
interface Armed {
	key: string;
	ask: string;
	run: () => void;
}

const coderKey = ({ round, coder }: CoderRow): string => `${round.round}${coder.name}`;

class ContestBody implements Component, RowBudgetedBody {
	private contests: ContestFacts[] = [];
	private standings: ReturnType<typeof standingsOf> = { coders: [], waiting: 0 };
	private seen = "";
	private selected: string | null = null;
	private focus: "list" | "coders" | "answer" = "list";
	/** Round and letter: a round that starts puts its coders above the others, so a place in the list would slip. */
	private coder = "";
	private answer: ScrollingBody | null = null;
	private armed: Armed | null = null;
	private note: string | null = null;
	private rows = 0;
	private closed = false;

	constructor(
		private readonly deps: ContestOverlayDeps,
		private readonly root: string,
	) {
		this.refresh();
		this.selected = this.contests.find((each) => each.form === deps.form)?.id ?? this.contests[0]?.id ?? null;
	}

	close(): void {
		this.closed = true;
	}

	setBodyRows(rows: number): void {
		this.rows = Math.max(0, Math.floor(rows));
	}

	refresh(): void {
		if (this.closed) return;
		try {
			const views = contestsHere(this.root);
			const runsOf = (group: string) => this.deps.dispatch.listRuns(undefined, (run) => run.gate?.group === group);
			this.contests = displaySafe(views.map((view) => contestFacts(view, runsOf)));
			this.standings = displaySafe(standingsOf(views));
		} catch (error) {
			this.note = `The contests could not be read: ${errorText(error)}`;
		}
		const now = JSON.stringify([this.contests, this.standings, this.note]);
		// A deadline counts down on its own; everything else is redrawn when it changed.
		if (now === this.seen && !this.contests.some((each) => each.state === "running")) return;
		this.seen = now;
		this.deps.requestRender();
	}

	private facts(): ContestFacts | undefined {
		return this.contests.find((each) => each.id === this.selected);
	}

	/** Where the cursor stands among the chosen contest's coders, or -1 while the list has the keys. */
	private cursor(facts: ContestFacts): number {
		return this.focus === "list" ? -1 : Math.max(0, coderRows(facts).map(coderKey).indexOf(this.coder));
	}

	private at(): CoderRow | undefined {
		const facts = this.facts();
		return facts === undefined ? undefined : coderRows(facts)[this.cursor(facts)];
	}

	render(width: number): string[] {
		const theme = pancodeTheme();
		const facts = this.facts();
		if (facts === undefined)
			return [
				...emptyLines(theme, width),
				...(this.note === null ? [] : wrapTextWithAnsi(theme.fg("error", this.note), width)),
			];
		const said = this.armed?.ask ?? this.note;
		const foot =
			said === null ? [] : ["", ...wrapTextWithAnsi(theme.fg(this.armed === null ? "error" : "attention", said), width)];
		const height = Math.max(3, (this.rows || 40) - foot.length);
		if (this.focus === "answer" && this.answer !== null) {
			this.answer.setBodyRows(height);
			return [...fitRows([...this.answer.render(width)], width, height), ...foot];
		}
		const separator = ` ${GLYPH.rail} `;
		const listWidth = Math.min(LIST_MAX_WIDTH, Math.max(LIST_MIN_WIDTH, Math.floor(width * 0.3)));
		const detailWidth = width - listWidth - separator.length;
		if (detailWidth >= DETAIL_MIN_WIDTH) {
			const standings = standingsLines(theme, this.standings, listWidth);
			const room = Math.max(3, height - standings.length - 1);
			const left = [...fitRows(this.list(listWidth, room), listWidth, height - standings.length), ...standings];
			const right = this.detail(facts, detailWidth, height, []);
			return [
				...Array.from(
					{ length: height },
					(_, row) => `${left[row] ?? ""}${theme.fg("border", separator)}${right[row] ?? ""}`,
				),
				...foot,
			];
		}
		const list = this.list(width, Math.max(3, Math.floor(height / 4)));
		const standings = standingsLines(theme, this.standings, width);
		return [
			...list,
			rule(theme, width, { fillToken: "border" }),
			...this.detail(facts, width, height - list.length - 1, standings),
			...foot,
		];
	}

	private list(width: number, room: number): string[] {
		const theme = pancodeTheme();
		const { contests } = this;
		const at = contests.findIndex((each) => each.id === this.selected);
		const cut = contests.length > room;
		const [start, end] = centeredWindow(contests.length, at, cut ? room - 1 : room);
		return [
			...contests
				.slice(start, end)
				.flatMap((each, row) => contestRowLines(theme, each, { focused: start + row === at, width })),
			...(cut ? [positionRow(theme, { start: start + 1, end, total: contests.length, unit: "contests" }, width)] : []),
		];
	}

	private detail(facts: ContestFacts, width: number, room: number, after: ReadonlyArray<string>): string[] {
		const { lines, cursorRow } = contestDetail(pancodeTheme(), facts, {
			cursor: this.cursor(facts),
			changeOf: (coder) => changeOf(this.root, coder),
			width,
		});
		const all = after.length === 0 ? lines : [...lines, "", ...after];
		if (all.length <= room) return fitRows(all, width, room);
		const [start, end] = centeredWindow(all.length, cursorRow, room - 1);
		return [
			...fitRows(all.slice(start, end), width, room - 1),
			positionRow(pancodeTheme(), { start: start + 1, end, total: all.length }, width),
		];
	}

	footerHint(innerWidth: number): string {
		const esc = this.armed !== null ? "back" : this.focus === "list" ? "close" : "back";
		return buildResponsiveHint(contestHints(this.facts(), { focus: this.focus, at: this.at() }), esc)(innerWidth);
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		const key = localKey(data).toLowerCase();
		const armed = this.armed;
		this.armed = null;
		this.note = null;
		if (armed !== null && (key === armed.key || matchesKey(data, "escape"))) {
			if (key === armed.key) armed.run();
		} else if (matchesKey(data, "escape") || pageVerb(data) === "out") {
			if (this.focus === "list") {
				if (matchesKey(data, "escape")) this.deps.onClose();
			} else this.focus = this.focus === "answer" ? "coders" : "list";
		} else if (!this.act(key)) this.move(data);
		this.deps.requestRender();
	}

	/** The keys that change a contest. */
	private act(key: string): boolean {
		const facts = this.facts();
		if (facts === undefined) return false;
		const { form, id } = facts;
		const round = roundToVote(facts, this.at());
		const letter = /^[a-d]$/u.test(key) ? key.toUpperCase() : null;
		if (round !== undefined && (letter !== null || key === "t" || key === "n")) {
			const coder = round.candidates.find((each) => each.name === letter);
			if (letter !== null && coder?.commit === undefined) this.note = `${letter} left no change to vote for.`;
			else if (coder?.failed !== undefined) this.note = `${letter} failed ${coder.failed}, so it cannot win.`;
			else {
				const vote = letter ?? (key === "t" ? "a tie" : "none of them");
				this.armed = {
					key,
					ask: `Press ${key} again to vote ${vote} in round ${round.round}. A vote is final, and then you see who was who.`,
					run: () =>
						this.ask({
							act: "vote",
							form,
							id,
							json: false,
							round: round.round,
							candidate: letter === null ? null : letter.charCodeAt(0) - 64,
							tie: key === "t",
						}),
				};
			}
			return true;
		}
		if (key === "x" && facts.state === "running") {
			this.armed = {
				key,
				ask: `Press x again to cancel this ${form}. The round in progress is lost; r goes on from the last finished one.`,
				run: () => this.ask({ act: "cancel", form, id, json: false }),
			};
			return true;
		}
		if (key === "r" && resumable(facts)) {
			void this.deps.play({ act: "resume", form, id, json: false }).catch((error: unknown) => {
				if (this.closed) this.deps.notify(`${form}: ${errorText(error)}`);
				else this.note = errorText(error);
				this.refresh();
			});
			return true;
		}
		return false;
	}

	private ask(request: Exclude<ContestRequest, PlayRequest>): void {
		void answerContest(request, `/${request.form}`)
			.catch((error: unknown) => {
				this.note = errorText(error);
			})
			.finally(() => this.refresh());
	}

	private move(data: string): void {
		const verb = pageVerb(data);
		const facts = this.facts();
		if (facts === undefined) return;
		const coders = coderRows(facts);
		const step = verb === "up" || verb === "previous" ? -1 : verb === "down" || verb === "next" ? 1 : 0;
		const bounded = (at: number, count: number): number =>
			verb === "first" ? 0 : verb === "last" ? count - 1 : Math.max(0, Math.min(count - 1, at + step));
		if (this.focus === "list") {
			if (verb === "select" || verb === "in" || verb === "next") {
				if (coders.length === 0) return;
				this.focus = "coders";
				const first = coders.find(({ round }) => round.state === "vote") ?? coders[0];
				this.coder = first === undefined ? "" : coderKey(first);
				return;
			}
			const at = this.contests.findIndex((each) => each.id === this.selected);
			this.selected = this.contests[bounded(at, this.contests.length)]?.id ?? null;
			return;
		}
		if (this.focus === "answer" && verb !== "next" && verb !== "previous") {
			this.answer?.handleInput(data);
			return;
		}
		const row = coders[bounded(this.cursor(facts), coders.length)];
		if (row === undefined) return;
		this.coder = coderKey(row);
		if (this.focus === "answer" || verb === "select" || verb === "in") this.open(facts, row);
	}

	/** Open one coder's own words and its diff. Before the vote both are all there is to judge it by. */
	private open(facts: ContestFacts, row: CoderRow): void {
		this.focus = "answer";
		const { round, coder } = row;
		let words: readonly string[] = [
			round.state === "running" ? "Its answer shows here once it is done." : "It left no answer.",
		];
		const diff = this.diff(coder);
		const body = new ScrollingBody((width) => {
			const theme = pancodeTheme();
			const who = `${facts.form === "arena" || facts.rounds.length > 0 ? `Round ${round.round} ${GLYPH.sep} ` : ""}${coder.name}`;
			return [
				sectionRule(theme, width, who, coder.route === undefined ? {} : { meta: coder.route }),
				...words.map((line) => theme.fg("body", line)),
				"",
				sectionRule(theme, width, "Diff", { meta: diff === null ? "" : "against the commit the round started from" }),
				...(diff === null
					? [
							theme.fg(
								"annotation",
								round.state === "running" ? "Its diff shows here once every coder is done." : "It changed nothing.",
							),
						]
					: diff.flatMap((file) => [
							"",
							theme.style("heading", file.path, { bold: true }),
							...renderMutationDiffBlock(file.text, width, true, { maxRows: DIFF_MAX_ROWS }),
						])),
			];
		}, this.deps.requestRender);
		this.answer = body;
		if (coder.run === undefined) return;
		void answerLines(this.deps.stateDir, coder.run)
			.then((lines) => {
				if (lines === null) return;
				words = lines;
				body.touch();
				this.deps.requestRender();
			})
			.catch(() => {
				// A record that cannot be read leaves the sentence above, and the diff still shows.
			});
	}

	private diff({ base, commit }: CoderRow["coder"]): Array<{ path: string; text: string }> | null {
		if (base === undefined || commit === undefined) return null;
		const patch = displaySafe(redactSecretString(git(this.root, ["diff", "--no-color", base, commit])).split("\n"));
		return patch
			.join("\n")
			.split(/^(?=diff --git )/mu)
			.flatMap((file) => {
				const path = /^\+\+\+ b\/(.+)$/mu.exec(file)?.[1] ?? /^diff --git a\/(.+) b\//u.exec(file)?.[1];
				return path === undefined ? [] : [{ path, text: file.slice(Math.max(0, file.search(/^@@/mu))) }];
			});
	}

	invalidate(): void {
		this.answer?.invalidate();
	}
}

/** What a settled coder said, worded as Fleet Runs words it, without the run's own facts, which name its model. */
async function answerLines(stateDir: string, run: string): Promise<readonly string[] | null> {
	const output = settledRunView(run, await readRunRecordAsync(stateDir, run))?.result?.output;
	if (output?.text === undefined || output.text.length === 0) return null;
	return recordedRunAnswerLines(run, output.text, stateDir) ?? displaySafe(output.text.split(/\r?\n/u));
}

export function openContestOverlay(tui: TUI, deps: ContestOverlayDeps): OverlayHandle {
	const body = new ContestBody(deps, contestRoot());
	const timer = setInterval(() => body.refresh(), REFRESH_MS);
	timer.unref();
	const handle = showPancodeOverlayFrame(tui, body, {
		markerId: "contests",
		size: "full",
		title: "Arenas and climbs",
		footerHint: (innerWidth) => body.footerHint(innerWidth),
	});
	return {
		...handle,
		hide: () => {
			clearInterval(timer);
			body.close();
			handle.hide();
		},
	};
}
