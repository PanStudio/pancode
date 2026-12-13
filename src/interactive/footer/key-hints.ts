// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { PANCODE_APP_KEYBINDINGS } from "../../domains/config/keybindings.js";
import { getKeybindings, visibleWidth } from "../../engine/tui.js";
import { actionKeyLabel, formatKeyLabel } from "../keybinding-manager.js";
import type { RailFocusHint } from "../keyboard-owner.js";
import { GLYPH } from "../theme/glyphs.js";

const HINT_SEPARATOR = ` ${GLYPH.sep} `;

/**
 * Who answers the keyboard, and what Enter does with what the composer holds now.
 * `surface` is a card, an interview, an overlay, an open suggestion list or a draft
 * addressed to a worker: its own legend is on the rail above the footer, so the row
 * names no composer binding at all (F03). The prefixed forms carry the command the
 * draft names, since that is the only true thing to say about its Enter.
 */
export type ComposerKeyContext =
	| "surface"
	| "idle"
	| "recover"
	| "send"
	| "send-shell"
	| "steer"
	| "steer-empty"
	| "hold"
	| "hold-empty"
	| "shell"
	| "shell-refused"
	| "stopping"
	/** A rail holds the keyboard; `KeyHintFacts.focus` says what its keys do. */
	| "focus"
	| `command:${string}`
	| `run-command:${string}`
	| `usage:${string}`
	| `check:${string}`;

/** What is true right now that decides whether a learnable key would do anything. */
export interface KeyHintFacts {
	/** False while a draft is open: the keys that answer this moment stay, the learning goes. */
	learning?: boolean;
	queued?: number;
	workers?: number;
	/** True while a running shell or attached dispatch can be moved to the background (#58). */
	backgroundable?: boolean;
	thinkingCycles?: boolean;
	/** True when the operator already uses `feature` (`?` or `key:<action id>`); a learned key leaves the rotation. */
	learned?: (feature: string) => boolean;
	/** The focused rail, for the `focus` context. */
	focus?: RailFocusHint;
	/** Which empty-composer arrow destinations are live now (keys spec row E). */
	edges?: { readonly workers: boolean; readonly tasks: boolean; readonly rail: boolean };
}

/** What an empty idle composer always offers: the key card, the command menu and the model picker (4.2). */
const IDLE_MODEL: keyof typeof PANCODE_APP_KEYBINDINGS = "pancode.model.select";

/** The ways to reach or inspect a run, each offered only when it has something to act on. */
function runLearning(context: ComposerKeyContext, facts: KeyHintFacts): Array<keyof typeof PANCODE_APP_KEYBINDINGS> {
	const queued = facts.queued === undefined || facts.queued > 0;
	const workers = facts.workers === undefined || facts.workers > 0;
	return [
		...(context === "steer" || queued ? (["pancode.message.interrupt"] as const) : []),
		...(queued ? (["pancode.queue.open"] as const) : []),
		"pancode.status.toggle",
		...(workers ? (["pancode.panel.agents"] as const) : []),
	];
}

function boundKeys(id: keyof typeof PANCODE_APP_KEYBINDINGS): string {
	return actionKeyLabel(id) ?? "";
}

function firstKey(id: "tui.input.submit" | "tui.input.newLine" | "tui.select.cancel"): string | null {
	const key = getKeybindings().getKeys(id)[0];
	if (!key) return null;
	return key === "escape" ? "Esc" : formatKeyLabel(key);
}

/** `Alt+M model`: the hint row names an action in the lower-case word the rest of the row speaks. */
function catalogEntry(id: keyof typeof PANCODE_APP_KEYBINDINGS): string | null {
	const keys = boundKeys(id);
	return keys ? `${keys} ${PANCODE_APP_KEYBINDINGS[id].label.toLowerCase()}` : null;
}

function catalogEntries(ids: ReadonlyArray<keyof typeof PANCODE_APP_KEYBINDINGS>): string[] {
	return ids.flatMap((id) => catalogEntry(id) ?? []);
}

/** The keys that answer this moment. They hold still; only the learning beside them changes. */
function immediateEntries(context: ComposerKeyContext, facts: KeyHintFacts): string[] {
	const submit = firstKey("tui.input.submit");
	const cancel = firstKey("tui.select.cancel");
	const newline = firstKey("tui.input.newLine");
	const enter = (what: string): string[] => (submit ? [`${submit} ${what}`] : []);
	const esc = (what: string): string[] => (cancel ? [`${cancel} ${what}`] : []);
	const background = (): string[] => {
		if (facts.backgroundable !== true) return [];
		const entry = catalogEntry("pancode.dispatch.background");
		return entry ? [entry] : [];
	};
	const colon = context.indexOf(":");
	if (colon > 0) {
		const name = context.slice(colon + 1);
		if (context.startsWith("command:")) return enter(`runs ${name}`);
		if (context.startsWith("run-command:")) return [...enter(`runs ${name}`), ...esc("stops the run")];
		if (context.startsWith("usage:")) return enter(`shows what ${name} needs`);
		return enter(`checks ${name}`);
	}
	switch (context) {
		case "idle":
			return ["? keys", "/ commands", ...catalogEntries([IDLE_MODEL, "pancode.dictation.toggle"])];
		case "recover":
			// After a failed turn the two ways forward are the receipt's and the status bar's, so the row states them too (N1).
			return [`${GLYPH.up} recalls prompt`, ...catalogEntries([IDLE_MODEL])];
		case "send":
			return [...enter("sends"), ...(newline ? [`${newline} newline`] : [])];
		case "send-shell":
			// The composer's bottom rail owns the `!` shell disclosure and `Enter runs`.
			return [];
		case "steer":
			return [...enter("steers at the next step"), ...esc("stops the run"), ...background()];
		case "steer-empty":
			return ["Type to steer", ...esc("stops the run"), ...background()];
		case "hold":
			return [...enter("holds your message"), ...esc("stops")];
		case "hold-empty":
			return esc("stops");
		case "shell":
			return esc("stops the command");
		case "shell-refused":
			return esc("stops what is running, then Enter runs this");
		case "stopping":
			// Esc already went in; offering it again read as if the first press had not landed (HS18).
			return ["Stop sent, waiting for exit"];
		case "focus": {
			const focus = facts.focus;
			if (!focus) return [];
			return [
				focus.owner,
				`${focus.moves ?? `${GLYPH.up}${GLYPH.down}`} move`,
				...(focus.enter === null ? [] : enter(focus.enter)),
				...(focus.extra ?? []),
				...esc(focus.escBack ? "back" : "composer"),
			];
		}
		default:
			return [];
	}
}

function learningEntries(context: ComposerKeyContext, facts: KeyHintFacts): string[] {
	if (facts.learning === false) return [];
	const learned = facts.learned ?? (() => false);
	const unlearned = (ids: ReadonlyArray<keyof typeof PANCODE_APP_KEYBINDINGS>) =>
		ids.filter((id) => !learned(`key:${id}`));
	if (context === "steer" || context === "steer-empty") return catalogEntries(unlearned(runLearning(context, facts)));
	return [];
}

/**
 * The hint row's policy (4.2). It holds keys only, never counts or session facts. The keys that answer this moment are
 * pinned and describe what the composer holds now; idle and empty that is `? keys · / commands · Alt+M model`. During
 * a run with an empty composer one learning hint may sit beside them, changing only when its key is learned. A key
 * whose target does not exist right now is never offered, and a hint wider than the row is never cut.
 */
export function footerKeyHint(
	_now: number,
	narrow = false,
	width = Number.POSITIVE_INFINITY,
	context: ComposerKeyContext = "send",
	facts: KeyHintFacts = {},
): string | null {
	if (context === "surface") return null;
	// Sending is the composer's plain meaning, so with guidance off a draft needs no reminding. Everything else is a
	// surprise worth stating, and idle keeps its three keys.
	if (facts.learning === false && context === "send") return null;
	const pinned = fitWhole(immediateEntries(context, facts), width);
	const lead = pinned.join(HINT_SEPARATOR);
	const room = pinned.length > 0 ? width - visibleWidth(lead) - visibleWidth(HINT_SEPARATOR) : width;
	const extras =
		narrow && pinned.length > 0 ? [] : learningEntries(context, facts).filter((entry) => visibleWidth(entry) <= room);
	// The first unlearned key holds until the operator uses it, so the row moves only when they learn something.
	const extra = extras[0];
	if (pinned.length === 0) return extra ?? null;
	return extra ? `${lead}${HINT_SEPARATOR}${extra}` : lead;
}

/** The leading entries that fit whole. */
function fitWhole(entries: readonly string[], width: number): string[] {
	const kept: string[] = [];
	for (const entry of entries) {
		if (visibleWidth([...kept, entry].join(HINT_SEPARATOR)) > width) break;
		kept.push(entry);
	}
	return kept;
}

/**
 * The empty composer's arrow destinations that are live now, `↓ workers  → tasks  ← rail` (keys spec row E). Narrow,
 * the labels close up; narrower still, nothing is drawn rather than a cut hint.
 */
export function edgeKeyHint(edges: KeyHintFacts["edges"], width: number): string | null {
	if (!edges) return null;
	const live = (
		[
			[edges.workers, GLYPH.down, "workers"],
			[edges.tasks, GLYPH.right, "tasks"],
			[edges.rail, GLYPH.left, "rail"],
		] as const
	).filter(([on]) => on);
	if (live.length === 0) return null;
	const full = live.map(([, arrow, word]) => `${arrow} ${word}`).join("  ");
	if (visibleWidth(full) <= width) return full;
	const compact = live.map(([, arrow, word]) => `${arrow}${word}`).join(" ");
	return visibleWidth(compact) <= width ? compact : null;
}
