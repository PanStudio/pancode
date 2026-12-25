// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The top of PanCode's screen: the welcome until the first message, the header that says where you are after it.
 * `theme/first-light.ts` draws both. This module decides which one stands, puts the words in and keeps what was drawn, so a
 * frame that changes nothing up here gets the same array back. A terminal without truecolor or without room for the
 * letters, and a screen reader, get the same words in plain rows.
 */
import { basename } from "node:path";
import type { PancodeSettings } from "../core/config.js";
import { dateLocal, wallClockLocal } from "../core/format-time.js";
import { pancodeProjectRoot } from "../core/project-root.js";
import { mainRoute } from "../core/route-layers.js";
import { terminalBackground, terminalBackgroundColor } from "../core/terminal-background.js";
import { asciiOnly, screenReaderMode } from "../core/terminal-preferences.js";
import type { ProvidersContract } from "../domains/providers/index.js";
import type { WorkspaceSnapshot } from "../domains/session/workspace/index.js";
import { type Component, truncateToWidth, visibleWidth } from "../engine/tui.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { type MotionClock, tuiMotionAllowed } from "./motion.js";
import {
	drawFirstLight,
	FIRST_LIGHT_INK,
	FIRST_LIGHT_MIN_COLS,
	type FirstLightWords,
	TAGLINE,
} from "./theme/first-light.js";
import {
	collapseHomePath,
	edgeRoom,
	edgeRow,
	GLYPH,
	onRaisedTheme,
	pancodeTheme,
	wordmarkName,
} from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/** What the welcome leaves below itself: the input box at rest and the footer, three rows each. */
const ROWS_BELOW = 6;
/** A shorter terminal keeps its rows for the chat. */
const MIN_PICTURE_ROWS = 20;
/** The rising line leaves these to the first message, so that it stands on the screen from the first frame on. */
const MESSAGE_ROWS = 4;
/** How long the line takes to rise, and the shortest time between two pictures of it. */
const RISE_MS = 300;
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

/** With no deps at all it is the boot screen's picture, which knows the folder and nothing else. */
interface WelcomeDashboardDeps {
	providers?: Pick<ProvidersContract, "list">;
	getSettings?: () => Readonly<PancodeSettings>;
	getTerminalRows?: () => number | undefined;
	getWorkspaceSnapshot?: () => WorkspaceSnapshot | null;
	/** The current session's title. */
	getTitle?: () => string | null;
	/** `what · command` while this repository's own configuration is not applied, or null. */
	getProjectConfigReminder?: () => string | null;
	/** Reads the latest earlier session in `cwd`, off the frame. */
	readLastSession?: (cwd: string, now: number) => Promise<WelcomeLastSession | null>;
	/** Whether the chat holds anything yet. */
	hasTranscript?: () => boolean;
	/** Something else stands where the welcome would: a board beside the chat, an extension's workspace. */
	isPlaceTaken?: () => boolean;
	/** The regular screen's top scrolls away with the chat, so there the header holds no words that may still change. */
	scrollsAway?: boolean;
	/** Draws the change from the welcome to the header; without it, and with reduced motion, the header stands at once. */
	motionClock?: Pick<MotionClock, "start">;
	/** Called when an off-render read lands, so the frame owner can ask for one. */
	onFactsRefreshed?: () => void;
	now?: () => number;
}

export interface WelcomeDashboardComponent extends Component {
	/** Where you are in one row, for the regular screen's footer; empty while the welcome says it. */
	readonly line: Component;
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

/** Title left, folder and branch right. The title tells sessions apart, so on a narrow screen the place gives way first. */
function placeLine(words: FirstLightWords, width: number): string {
	const theme = onRaisedTheme(pancodeTheme());
	const inner = edgeRoom(width);
	const spare = inner - (words.title ? visibleWidth(words.title) + 3 : 0);
	const place = truncateToWidth(
		[words.folder, words.branch].filter(Boolean).join(` ${GLYPH.sep} `),
		Math.max(Math.min(24, Math.floor(inner / 3)), spare),
		GLYPH.ellipsis,
		false,
	);
	const title = truncateToWidth(words.title, Math.max(1, inner - visibleWidth(place) - 3), GLYPH.ellipsis, false);
	return edgeRow(theme, title && theme.style("title", title, { bold: true }), theme.fg("annotation", place), width);
}

const hasPicture = (width: number, rows: number): boolean =>
	pancodeTheme().truecolor &&
	!asciiOnly() &&
	!screenReaderMode() &&
	width >= FIRST_LIGHT_MIN_COLS &&
	rows >= MIN_PICTURE_ROWS;

/** `risen` is how far the line has come from the welcome at 0 to the header at rest at 1. */
function draw(
	words: FirstLightWords,
	width: number,
	rows: number,
	welcome: boolean,
	risen: number,
	scrollsAway: boolean,
) {
	const theme = pancodeTheme();
	if (hasPicture(width, rows)) {
		const ink = FIRST_LIGHT_INK[terminalBackground() === "light" ? "light" : "dark"];
		const shown = welcome || !scrollsAway ? words : { ...words, folder: "", branch: "", title: "" };
		const room = rows - ROWS_BELOW;
		const picture = drawFirstLight(shown, width, room, welcome ? 0 : risen, {
			...ink,
			ground: terminalBackgroundColor() ?? ink.ground,
		});
		return welcome ? picture : picture.slice(0, room - MESSAGE_ROWS);
	}
	if (!welcome) return scrollsAway ? [] : [placeLine(words, width)];
	const place = [words.folder, words.branch].filter(Boolean).join(` ${GLYPH.sep} `);
	return [
		"",
		`${wordmarkName(theme)} ${theme.fg("annotation", `${GLYPH.sep} ${TAGLINE}`)}`,
		theme.fg("body", place),
		"",
		theme.fg("body", words.say[0]),
		theme.fg("annotation", words.say[1]),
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

	const words = (welcome: boolean): FirstLightWords => {
		const place = deps.getWorkspaceSnapshot?.() ?? null;
		const cwd = place?.cwd ?? process.cwd();
		const branch = place?.branch ?? (place?.detachedAt === undefined ? "" : `detached at ${place.detachedAt}`);
		return {
			folder: folderName(cwd),
			branch: sanitizeCallTargetText(branch && `${branch}${place?.dirty === true ? "*" : ""}`),
			title: sanitizeCallTargetText(deps.getTitle?.() ?? ""),
			say: welcome ? say(cwd) : ["", ""],
		};
	};

	const top = kept();
	const line = kept();
	return {
		render(width) {
			const welcome = isLaunchpadVisible();
			const rows = deps.getTerminalRows?.() ?? process.stdout.rows ?? 24;
			const said = words(welcome);
			const key = [skinEpoch(), width, rows, welcome, risen, said.folder, said.branch, said.title, ...said.say];
			pictured = welcome && hasPicture(width, rows);
			return top(key.join("\0"), () => draw(said, width, rows, welcome, risen, scrollsAway));
		},
		// The key holds everything the rows are made of, and pi invalidates on reports that change none of it.
		invalidate() {},
		line: {
			render(width) {
				if (isLaunchpadVisible()) return line("", () => []);
				const said = words(false);
				const key = [skinEpoch(), width, said.folder, said.branch, said.title].join("\0");
				return line(key, () => [placeLine(said, width)]);
			},
			invalidate() {},
		},
		isLaunchpadVisible,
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
