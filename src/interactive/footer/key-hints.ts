// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { PANCODE_APP_KEYBINDINGS } from "../../domains/config/keybindings.js";
import { visibleWidth } from "../../engine/tui.js";
import { actionKeyLabel } from "../keybinding-manager.js";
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
	| "shell-settling"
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
	edges?: { readonly workers: boolean; readonly tasks: boolean };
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

/** `Alt+M model`: the hint row names an action in the lower-case word the rest of the row speaks. */
function catalogEntry(id: keyof typeof PANCODE_APP_KEYBINDINGS): string | null {
	const keys = boundKeys(id);
	return keys ? `${keys} ${PANCODE_APP_KEYBINDINGS[id].label.toLowerCase()}` : null;
}

function catalogEntries(ids: ReadonlyArray<keyof typeof PANCODE_APP_KEYBINDINGS>): string[] {
	return ids.flatMap((id) => catalogEntry(id) ?? []);
}

/** The keys that answer this moment. They hold still; only the learning beside them changes. */
function immediateEntries(context: ComposerKeyContext, facts: KeyHintFacts, narrow: boolean): string[] {
	const submitKey = actionKeyLabel("tui.input.submit");
	const cancelKey = actionKeyLabel("tui.select.cancel");
	const newlineKey = actionKeyLabel("tui.input.newLine");
	const clearKey = actionKeyLabel("pancode.editor.clear");
	const undoKey = actionKeyLabel("tui.editor.undo");
	const enter = (what: string): string[] => (submitKey ? [`${submitKey} ${what}`] : []);
	const esc = (what: string): string[] => (cancelKey ? [`${cancelKey} ${what}`] : []);
	const escOrCtrlC = (what: string): string[] => [
		cancelKey && cancelKey !== "Ctrl+C" ? `${cancelKey}/Ctrl+C ${what}` : `Ctrl+C ${what}`,
	];
	const clearEntry = (): string[] => (clearKey ? [`${clearKey} clears`] : []);
	const undoEntry = (): string[] => (undoKey ? [`${undoKey} undo`] : []);
	const background = (): string[] => {
		if (facts.backgroundable !== true) return [];
		const entry = catalogEntry("pancode.dispatch.background");
		return entry ? [entry] : [];
	};
	const colon = context.indexOf(":");
	if (colon > 0) {
		const name = context.slice(colon + 1);
		if (context.startsWith("command:")) return [...enter(`runs ${name}`), ...clearEntry(), ...undoEntry()];
		if (context.startsWith("run-command:"))
			return [...enter(`runs ${name}`), ...esc("stops"), ...clearEntry(), ...undoEntry()];
		if (context.startsWith("usage:")) return [...enter(`shows what ${name} needs`), ...clearEntry()];
		return [...enter(`checks ${name}`), ...clearEntry()];
	}
	switch (context) {
		case "idle":
			return ["? keys", "/ commands", ...catalogEntries([IDLE_MODEL, "pancode.dictation.toggle"])];
		case "recover":
			// After a failed turn the two ways forward are the receipt's and the status bar's, so the row states them too (N1).
			return [`${GLYPH.up} recalls prompt`, ...catalogEntries([IDLE_MODEL])];
		case "send":
			return [
				...enter("sends"),
				...(!narrow && newlineKey ? [`${newlineKey} newline`] : []),
				...clearEntry(),
				...undoEntry(),
			];
		case "send-shell":
			// The composer's bottom rail owns the `!` shell disclosure and `Enter runs`.
			return [...clearEntry(), ...undoEntry()];
		case "steer":
			return [
				...enter("steers at the next step"),
				...esc("stops the run"),
				...clearEntry(),
				...undoEntry(),
				...background(),
			];
		case "steer-empty":
			return ["Type to steer", ...escOrCtrlC("stops the run"), ...background()];
		case "hold":
			return [...enter("holds your message"), ...esc("stops"), ...clearEntry(), ...undoEntry()];
		case "hold-empty":
			return escOrCtrlC("stops");
		case "shell":
			return escOrCtrlC("stops the command");
		case "shell-refused":
			return [...esc(narrow ? "stops" : "stops what is running"), ...clearEntry(), ...undoEntry()];
		case "shell-settling":
			// Nothing is left to stop, so the row offers no Esc.
			return ["Turn settling, run it in a moment", ...clearEntry(), ...undoEntry()];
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
	const pinned = fitWhole(immediateEntries(context, facts, narrow), width);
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
