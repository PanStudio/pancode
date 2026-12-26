// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The top of PanCode's screen: the welcome until the first message, after it one row with the message you are reading the
 * answer to and where you are. `theme/first-light.ts` draws both. This module decides which one stands, puts the words in
 * and keeps what was drawn, so a frame that changes nothing up here gets the same array back. A terminal without truecolor
 * or without room for the letters, and a screen reader, get the same words in plain rows.
 */
import { basename } from "node:path";
import type { PancodeSettings } from "../core/config.js";
import { dateLocal, wallClockLocal } from "../core/format-time.js";
import { presentationTier } from "../core/presentation-tier.js";
import { pancodeProjectRoot } from "../core/project-root.js";
import { mainRoute } from "../core/route-layers.js";
import { terminalBackground, terminalBackgroundColor } from "../core/terminal-background.js";
import { asciiOnly, screenReaderMode } from "../core/terminal-preferences.js";
import type { ProvidersContract } from "../domains/providers/index.js";
import type { ObservedCheck } from "../domains/session/task-board.js";
import type { ThreadLinks } from "../domains/session/thread-contract.js";
import type { WorkspaceSnapshot } from "../domains/session/workspace/index.js";
import { type Component, truncateToWidth, visibleWidth } from "../engine/tui.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { type MotionClock, tuiMotionAllowed } from "./motion.js";
import {
	cut,
	drawFirstLight,
	FIRST_LIGHT_INK,
	FIRST_LIGHT_MIN_COLS,
	FIRST_LIGHT_MIN_ROWS,
	type FirstLightWords,
	HEADER_LEFT,
	HEADER_RIGHT,
	type HeaderRun,
	runsWidth,
	TAGLINE,
} from "./theme/first-light.js";
import { collapseHomePath, GLYPH, pancodeTheme, wordmarkName } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";
import type { TranscriptViewport } from "./transcript-runs.js";

const NO_WORDS = ["", ""] as const;
/** What the welcome leaves below itself: the input box at rest and the footer, three rows each. */
const ROWS_BELOW = 6;
/** The rising line leaves these to the first message, so that it stands on the screen from the first frame on. */
const MESSAGE_ROWS = 4;
/** How long the line takes to rise, and the shortest time between two pictures of it. */
const RISE_MS = 380;
const RISE_STEP_MS = 16;
/** While something holds the event loop the line waits: one picture moves it on by at most the first, and after the second it stands. */
const RISE_JUMP_MS = 40;
const RISE_LAST_MS = 600;
const DAY_MS = 86_400_000;

interface WelcomeLastSession {
	lastActiveAt: string;
	/** The first operator words, or null when the session withheld them. */
	preview: string | null;
	name: string | null;
}

/** What the header adds in Detailed, beside the changed files the workspace snapshot counts. */
interface HeaderDetails {
	/** The issue or pull request this session is linked to. */
	link: ThreadLinks["forge"] | null;
	/** The last check that still speaks for the files as they are. */
	check: ObservedCheck | null;
	/** When the session began. */
	since: string | null;
}

/** With no deps at all it is the boot screen's picture, which knows the folder and nothing else. */
interface WelcomeDashboardDeps {
	providers?: Pick<ProvidersContract, "list">;
	getSettings?: () => Readonly<PancodeSettings>;
	getTerminalRows?: () => number | undefined;
	getWorkspaceSnapshot?: () => WorkspaceSnapshot | null;
	/** The operator's message `view` shows the answer to, once it has left it. Asked where the transcript is placed. */
	getAsked?: (view: TranscriptViewport) => string | null;
	/** Read on every frame in Detailed, so from memory only. */
	getDetails?: () => HeaderDetails;
	/** `what · command` while this repository's own configuration is not applied, or null. */
	getProjectConfigReminder?: () => string | null;
	/** Reads the latest earlier session in `cwd`, off the frame. */
	readLastSession?: (cwd: string, now: number) => Promise<WelcomeLastSession | null>;
	/** Whether the chat holds anything yet. */
	hasTranscript?: () => boolean;
	/** Something else stands where the welcome would: a board beside the chat, an extension's workspace. */
	isPlaceTaken?: () => boolean;
	/** The regular screen's top scrolls away with the chat, so there the header is `line`. */
	scrollsAway?: boolean;
	/** Draws the change from the welcome to the header; without it, and with reduced motion, the header stands at once. */
	motionClock?: Pick<MotionClock, "start">;
	/** Called when an off-render read lands, so the frame owner can ask for one. */
	onFactsRefreshed?: () => void;
	now?: () => number;
}

export interface WelcomeDashboardComponent extends Component {
	/** The header for the regular screen, above its footer; empty while the welcome stands. */
	readonly line: Component;
	/** The transcript now shows `view`; true when the header has other words for it and needs a frame. */
	transcriptMoved(view: TranscriptViewport): boolean;
	collapseToSessionHeader(): boolean;
	/** The welcome fills the place of the chat. */
	isLaunchpadVisible(): boolean;
	resetToLaunchpad(): boolean;
	dispose(): void;
}

const folders = new Map<string, string>();
/** The project folder's name, `~` for the home folder. Resolving it reads the disk, so once per folder. */
function folderName(cwd: string): string {
	let name = folders.get(cwd);
	if (name === undefined) {
		const root = collapseHomePath(pancodeProjectRoot(cwd));
		name = sanitizeCallTargetText(basename(root) || root);
		folders.set(cwd, name);
	}
	return name;
}

/** What the header can say; an empty text or a zero is a fact it does not have. */
interface HeaderFacts {
	/** In Detailed the facts win over your words, elsewhere your words win. */
	detailed: boolean;
	asked: string;
	folder: string;
	branch: string;
	ahead: number;
	behind: number;
	/** `issue` or `pull request` and its number. */
	link: readonly [string, number] | null;
	check: { name: string; result: string; ago: string } | null;
	files: number;
	age: string;
}

const minutes = (ms: number): string => {
	const all = Math.floor(ms / 60_000);
	return all < 60 ? `${all} min` : `${Math.floor(all / 60)} h ${all % 60} min`;
};
const plural = (n: number, one: string): string => (n === 1 ? one : `${one}s`);
const strong = (text: string): HeaderRun => [text, "strong", true];
const plain = (text: string): HeaderRun => [text, "plain"];

/** The two ends of the header in `room` cells: your words on the left, the facts on the right. */
function headerEnds(f: HeaderFacts, room: number): Pick<FirstLightWords, "left" | "right"> {
	const [up, down] = asciiOnly() ? ["+", "-"] : [GLYPH.up, GLYPH.down];
	const sync = `${f.ahead ? ` ${up}${f.ahead}` : ""}${f.behind ? ` ${down}${f.behind}` : ""}`;
	const checked = f.check && [
		strong(cut(f.check.name, 24)),
		[` ${f.check.result}`, f.check.result === "failed" ? "strong" : "plain"] as HeaderRun,
	];
	const branch = f.branch
		? [[plain(f.branch), [sync, "strong"] as HeaderRun], [plain(f.branch)], [plain(cut(f.branch, 12))]]
		: [];
	// Every fact in its forms, the longest first, and the first to give way first.
	const extras: HeaderRun[][][] = [
		f.age ? [[plain(f.age)]] : [],
		f.files ? [[strong(`${f.files}`), plain(` ${plural(f.files, "file")} changed`)]] : [],
		checked ? [[...checked, plain(f.check?.ago ?? "")], checked] : [],
		f.link ? [[plain(`${f.link[0]} `), strong(`#${f.link[1]}`)], [strong(`#${f.link[1]}`)]] : [],
	];
	// What the facts may take before one gives way: their share of the row, and whatever your words leave over.
	const most = Math.max(
		Math.floor(room * (f.detailed ? 2 / 3 : 0.4)),
		room - (f.asked ? visibleWidth(f.asked) + YOU.length + 3 : 0),
	);
	// From the folder outwards each fact takes the longest form that still fits, so what stays keeps its place.
	let right = [strong(cut(f.folder, most))];
	const fit = (rows: HeaderRun[][]): void => {
		right = rows.find((row) => runsWidth(row) <= most) ?? right;
	};
	fit(branch.map((form) => [...right, plain("  "), ...form]));
	for (const fact of extras.reverse()) fit(fact.map((form) => [...form, plain("  "), ...right]));
	const left = room - runsWidth(right) - YOU.length - 3;
	return {
		left:
			f.asked && left > 8
				? [
						[YOU, "pan", true],
						[cut(f.asked, left), "words"],
					]
				: [],
		right,
	};
}
const YOU = "You  ";

/** The same row in the theme's ink, for the regular screen and for a terminal the light cannot be drawn on. */
function plainHeader(facts: HeaderFacts, width: number, rows: number): string {
	const theme = pancodeTheme();
	if (screenReaderMode()) return truncateToWidth(theme.fg("body", spokenHeader(facts)), width, GLYPH.ellipsis, false);
	const start = asciiOnly() || isSmall(width, rows) ? HEADER_RIGHT : HEADER_LEFT;
	const { left, right } = headerEnds(facts, width - start - HEADER_RIGHT);
	const ink = (runs: readonly HeaderRun[]): string =>
		runs
			.map(([text, kind, bold]) =>
				theme.style(kind === "plain" || kind === "words" ? "annotation" : "heading", text, bold ? { bold } : {}),
			)
			.join("");
	const gap = Math.max(0, width - start - HEADER_RIGHT - runsWidth(left) - runsWidth(right));
	return truncateToWidth(`${" ".repeat(start)}${ink(left)}${" ".repeat(gap)}${ink(right)}`, width, "", false);
}

/** For a screen reader every fact says what it is; your words come last, where a long message cuts nothing else off. */
function spokenHeader(f: HeaderFacts): string {
	return [
		f.folder,
		f.branch && `branch ${f.branch}`,
		f.ahead && `${f.ahead} ${plural(f.ahead, "commit")} ahead`,
		f.behind && `${f.behind} ${plural(f.behind, "commit")} behind`,
		f.link && `${f.link[0]} #${f.link[1]}`,
		f.check && `${f.check.name} ${f.check.result}${f.check.ago}`,
		f.files && `${f.files} ${plural(f.files, "file")} changed`,
		f.age && `session age ${f.age}`,
		f.asked && `you asked: ${f.asked}`,
	]
		.filter(Boolean)
		.join(", ");
}

const isSmall = (width: number, rows: number): boolean => width < FIRST_LIGHT_MIN_COLS || rows < FIRST_LIGHT_MIN_ROWS;

const hasPicture = (width: number, rows: number): boolean =>
	pancodeTheme().truecolor && !asciiOnly() && !screenReaderMode() && !isSmall(width, rows);

/** `risen` is how far the line has come from the welcome at 0 to the header at 1. */
function draw(
	facts: HeaderFacts,
	say: FirstLightWords["say"],
	width: number,
	rows: number,
	welcome: boolean,
	risen: number,
) {
	const theme = pancodeTheme();
	if (hasPicture(width, rows)) {
		const ink = FIRST_LIGHT_INK[terminalBackground() === "light" ? "light" : "dark"];
		const room = rows - ROWS_BELOW;
		const words = { folder: facts.folder, say, ...headerEnds(facts, width - HEADER_LEFT - HEADER_RIGHT) };
		const picture = drawFirstLight(words, width, room, welcome ? 0 : risen, {
			...ink,
			ground: terminalBackgroundColor() ?? ink.ground,
		});
		return welcome ? picture : picture.slice(0, room - MESSAGE_ROWS);
	}
	if (!welcome) return [plainHeader(facts, width, rows)];
	const place = [facts.folder, facts.branch].filter(Boolean).join(` ${GLYPH.sep} `);
	return [
		"",
		`${wordmarkName(theme)} ${theme.fg("annotation", `${GLYPH.sep} ${TAGLINE}`)}`,
		theme.fg("body", place),
		"",
		theme.fg("body", say[0]),
		theme.fg("annotation", say[1]),
	].map((row) => truncateToWidth(row, width, GLYPH.ellipsis, false));
}

/** `today at 9:12`, `yesterday at 18:42`, `on Nov 16 at 18:42`. */
function stoppedAt(instant: string, now: number): string {
	const clock = wallClockLocal(instant, Date.parse(instant));
	const day = dateLocal(instant);
	if (day === dateLocal(now)) return `today at ${clock}`;
	if (day === dateLocal(now - DAY_MS)) return `yesterday at ${clock}`;
	return `on ${wallClockLocal(instant, now).slice(0, -clock.length - 1)} at ${clock}`;
}

/** Keeps the rows drawn for `key`. */
function kept(): (key: string, draw: () => string[]) => string[] {
	let last: { key: string; rows: string[] } | null = null;
	return (key, draw) => {
		if (last?.key !== key) last = { key, rows: draw() };
		return last.rows;
	};
}

export function createWelcomeDashboard(deps: WelcomeDashboardDeps): WelcomeDashboardComponent {
	const now = deps.now ?? Date.now;
	const { scrollsAway = false } = deps;
	let launchpad = true;
	let risen = 1;
	/** Your message the screen shows the answer to, as the transcript has it and as the header says it. */
	let asked = { text: "", said: "" };
	/** The last frame showed the welcome as a picture, from which the line can rise. */
	let pictured = false;
	let disposed = false;
	/** The earlier session here, read once per folder; `value` is absent until the read lands. */
	let earlier: { cwd: string; value?: WelcomeLastSession | null } | null = null;

	const isLaunchpadVisible = (): boolean => {
		// Whatever reached the chat first, a command's output or a notice, is what the operator has to see.
		if (launchpad && deps.hasTranscript?.() === true) launchpad = false;
		return launchpad && deps.isPlaceTaken?.() !== true;
	};

	/** What stops the operator from working, and the command that solves it. */
	const blocker = (): readonly [string, string] | null => {
		if (!deps.providers) return null;
		const settings = deps.getSettings?.();
		const main = settings ? mainRoute(settings) : null;
		const status = deps.providers.list().find((entry) => entry.connection.id === main?.connection);
		if (!main?.connection || !(main.model ?? status?.connection.defaultModel))
			return ["No model is connected", "/config connects one"];
		if (!status?.available || status.health.status === "down") {
			const reason = status ? (status.health.lastError ?? status.reason) : "it is not in your settings";
			const why = sanitizeCallTargetText(reason ?? "");
			return [`${main.connection} cannot be used${why && `: ${why}`}`, "/config repairs it"];
		}
		const [what, command = ""] = (deps.getProjectConfigReminder?.() ?? "").split(` ${GLYPH.sep} `);
		return what ? [what, command] : null;
	};

	const lastSession = (cwd: string): WelcomeLastSession | null | undefined => {
		if (earlier?.cwd !== cwd) {
			const asked: NonNullable<typeof earlier> = { cwd };
			earlier = asked;
			void deps
				.readLastSession?.(cwd, now())
				.catch(() => null)
				.then((value) => {
					asked.value = value;
					if (earlier === asked && !disposed) deps.onFactsRefreshed?.();
				});
		}
		return earlier.value;
	};

	const say = (cwd: string): readonly [string, string] => {
		const last = lastSession(cwd);
		const blocked = blocker();
		if (blocked) return blocked;
		if (last === undefined) return ["", ""];
		if (last === null) return ["Show me around PanCode", "type that below, or /tour"];
		const title = sanitizeCallTargetText((last.name ?? last.preview ?? "").slice(0, 300)).trim();
		return [title || "Your last session here", `where you stopped ${stoppedAt(last.lastActiveAt, now())}`];
	};

	const facts = (): HeaderFacts => {
		const place = deps.getWorkspaceSnapshot?.() ?? null;
		const cwd = place?.cwd ?? process.cwd();
		const branch = place?.branch ?? (place?.detachedAt === undefined ? "" : `detached at ${place.detachedAt}`);
		const more = presentationTier() === "detailed" ? deps.getDetails?.() : undefined;
		/** Under a minute there is no age to tell. */
		const old = (instant: string | null | undefined): string => {
			const ms = now() - Date.parse(instant ?? "");
			return ms >= 60_000 ? minutes(ms) : "";
		};
		const checkedAgo = old(more?.check?.observedAt);
		return {
			detailed: more !== undefined,
			asked: asked.said,
			folder: folderName(cwd),
			branch: sanitizeCallTargetText(branch),
			ahead: place?.ahead ?? 0,
			behind: place?.behind ?? 0,
			link: more?.link ? [more.link.kind === "pr" ? "pull request" : "issue", more.link.number] : null,
			check: more?.check
				? {
						name: sanitizeCallTargetText(more.check.check ?? more.check.name),
						result: more.check.passed ? "passed" : "failed",
						ago: checkedAgo && ` ${checkedAgo} ago`,
					}
				: null,
			files: more ? (place?.changedFiles ?? 0) : 0,
			age: old(more?.since),
		};
	};

	const top = kept();
	const line = kept();
	return {
		render(width) {
			const welcome = isLaunchpadVisible();
			const rows = deps.getTerminalRows?.() ?? process.stdout.rows ?? 24;
			pictured = welcome && hasPicture(width, rows);
			if (!welcome && scrollsAway) return top("", () => []);
			const said = facts();
			const cwd = deps.getWorkspaceSnapshot?.()?.cwd ?? process.cwd();
			const words = welcome ? say(cwd) : NO_WORDS;
			const key = JSON.stringify([skinEpoch(), width, rows, welcome, risen, said, words]);
			return top(key, () => draw(said, words, width, rows, welcome, risen));
		},
		// The key holds everything the rows are made of, and pi invalidates on reports that change none of it.
		invalidate() {},
		line: {
			render(width) {
				if (isLaunchpadVisible()) return line("", () => []);
				const rows = deps.getTerminalRows?.() ?? process.stdout.rows ?? 24;
				const said = facts();
				return line(JSON.stringify([skinEpoch(), width, rows, said]), () => [plainHeader(said, width, rows)]);
			},
			invalidate() {},
		},
		isLaunchpadVisible,
		transcriptMoved(view) {
			const text = deps.getAsked?.(view) ?? "";
			if (text === asked.text) return false;
			// One row shows no more than its beginning, however much was pasted.
			asked = { text, said: sanitizeCallTargetText(text.slice(0, 1_000)).replace(/\s+/gu, " ").trim() };
			return true;
		},
		/** Before the first submit can put anything into the chat. */
		collapseToSessionHeader() {
			const was = launchpad;
			launchpad = false;
			if (was && pictured && !scrollsAway && deps.motionClock && tuiMotionAllowed()) {
				let last = performance.now();
				const latest = last + RISE_LAST_MS;
				risen = 0;
				deps.motionClock.start("first-light", {
					kind: "oneshot",
					intervalMs: RISE_STEP_MS,
					onTick(at) {
						risen = at < latest ? Math.min(1, risen + Math.min(at - last, RISE_JUMP_MS) / RISE_MS) : 1;
						last = at;
						return risen < 1;
					},
					onFinish() {
						risen = 1;
					},
				});
			}
			return was;
		},
		/** The session just left is now the earlier session here, so it is read again. */
		resetToLaunchpad() {
			const was = launchpad;
			launchpad = true;
			if (!was) earlier = null;
			return !was;
		},
		dispose() {
			disposed = true;
		},
	};
}
