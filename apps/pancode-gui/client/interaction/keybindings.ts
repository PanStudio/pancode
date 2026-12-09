// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The single declared table of keyboard chords. Handlers match against entries here, never against
// key literals, so a shortcut and the help reference that prints it can never drift apart.

import type {
	KeyboardProjection,
	OptionAsAlt,
	PortableKeyOverride,
	SharedKeyboardIntent,
} from "../../../../src/core/views/keyboard-actions.js";

export type KeyModifier = "primary" | "alt" | "shift";

/**
 * Where a binding is live. The dispatcher refuses to fire a binding whose scope is not the active
 * scope, which is how Escape-in-a-dialog and Alt+A-anywhere coexist without either one guessing.
 */
export type ShortcutScope = "global" | "composer" | "dialog" | "palette" | "list" | "interview";

export interface Keybinding {
	readonly id: string;
	/** `KeyboardEvent.key`, compared case-insensitively for single characters. */
	readonly key: string;
	/** `primary` is Ctrl on Linux and Windows and Cmd on macOS. */
	readonly modifiers: readonly KeyModifier[];
	readonly scope: ShortcutScope;
	readonly action: string;
	readonly where: string;
	/** What the reference prints instead of the chord, when the row documents a key policy rather than one chord. */
	readonly label?: string;
	/** The intent the terminal binds too; the operator's `interface.keybindings` override for it applies here. */
	readonly shared?: SharedKeyboardIntent;
}

export const KEYBINDINGS = {
	interviewSubmit: {
		id: "interviewSubmit",
		key: "Enter",
		modifiers: ["primary"],
		scope: "interview",
		action: "Submit interview answers",
		where: "Interview · after reviewing every answer",
	},
	send: {
		id: "send",
		key: "Enter",
		modifiers: ["primary"],
		scope: "composer",
		action: "Send message",
		where: "Shift + Enter adds a line. Ctrl/Cmd + Enter always sends",
		label: "Enter",
	},
	sendNow: {
		id: "sendNow",
		key: "s",
		modifiers: ["alt"],
		scope: "composer",
		action: "Send now, during a running turn",
		where: "Composer focused · a turn is running",
		shared: "sendNow",
	},
	newLine: {
		id: "newLine",
		key: "j",
		modifiers: ["primary"],
		scope: "composer",
		action: "Add a line",
		where: "Message box · Shift + Enter and Alt + Enter also add one",
	},
	mentionFile: {
		id: "mentionFile",
		key: "e",
		modifiers: ["alt"],
		scope: "composer",
		action: "Pick a file to mention",
		where: "Message box",
	},
	queue: {
		id: "queue",
		key: "q",
		modifiers: ["alt"],
		scope: "composer",
		action: "Go to the queued messages",
		where: "Message box · messages are waiting on the engine",
		shared: "queue",
	},
	historySearch: {
		id: "historySearch",
		key: "r",
		modifiers: ["primary"],
		scope: "composer",
		action: "Search sent messages",
		where: "Composer focused",
	},
	allowOnce: {
		id: "allowOnce",
		key: "a",
		modifiers: ["alt"],
		scope: "global",
		action: "Approve a pending approval once, or review a wider grant before confirming it",
		where: "Approval waiting · no dialog open",
	},
	reject: {
		id: "reject",
		key: "r",
		modifiers: ["alt"],
		scope: "global",
		action: "Deny pending approval",
		where: "Approval waiting · no dialog open",
	},
	rejectAndStop: {
		id: "rejectAndStop",
		key: "x",
		modifiers: ["alt"],
		scope: "global",
		action: "Deny pending approval and cancel the turn",
		where: "Approval waiting · when the agent offers it",
	},
	modelPicker: {
		id: "modelPicker",
		key: "m",
		modifiers: ["alt"],
		scope: "global",
		action: "Choose the model",
		where: "Conversation · no dialog open",
		shared: "model",
	},
	outputDetail: {
		id: "outputDetail",
		key: "o",
		modifiers: ["alt"],
		scope: "global",
		action: "Choose transcript detail",
		where: "Conversation · no dialog open",
		shared: "outputDetail",
	},
	autonomyMenu: {
		id: "autonomyMenu",
		key: "y",
		modifiers: ["alt"],
		scope: "global",
		action: "Choose the autonomy level",
		where: "Conversation · no dialog open",
	},
	hub: {
		id: "hub",
		key: "l",
		modifiers: ["alt"],
		scope: "global",
		action: "Open the hub",
		where: "No dialog open",
		shared: "hub",
	},
	overview: {
		id: "overview",
		key: "u",
		modifiers: ["alt"],
		scope: "global",
		action: "Show or hide the session overview",
		where: "Conversation · no dialog open",
		shared: "details",
	},
	workers: {
		id: "workers",
		key: "w",
		modifiers: ["alt"],
		scope: "global",
		action: "Show or hide fleet workers",
		where: "Conversation · no dialog open",
		shared: "workers",
	},
	escape: {
		id: "escape",
		key: "Escape",
		modifiers: [],
		scope: "dialog",
		action: "Close dialog or drawer",
		where: "Dialog or drawer open",
	},
	tabPrevious: {
		id: "tabPrevious",
		key: "ArrowLeft",
		modifiers: [],
		scope: "list",
		action: "Previous tab",
		where: "A tab focused: Help topics, the hub, run details",
	},
	tabNext: {
		id: "tabNext",
		key: "ArrowRight",
		modifiers: [],
		scope: "list",
		action: "Next tab",
		where: "A tab focused: Help topics, the hub, run details",
	},
	tabFirst: {
		id: "tabFirst",
		key: "Home",
		modifiers: [],
		scope: "list",
		action: "First tab",
		where: "A tab focused: Help topics, the hub, run details",
	},
	tabLast: {
		id: "tabLast",
		key: "End",
		modifiers: [],
		scope: "list",
		action: "Last tab",
		where: "A tab focused: Help topics, the hub, run details",
	},
	listNext: {
		id: "listNext",
		key: "ArrowDown",
		modifiers: [],
		scope: "list",
		action: "Next list row",
		where: "Sidebar session list · j also moves",
	},
	listPrevious: {
		id: "listPrevious",
		key: "ArrowUp",
		modifiers: [],
		scope: "list",
		action: "Previous list row",
		where: "Sidebar session list · k also moves",
	},
	palette: {
		id: "palette",
		key: "k",
		modifiers: ["primary"],
		scope: "global",
		action: "Command palette",
		where: "No dialog open",
	},
	help: {
		id: "help",
		key: "/",
		modifiers: ["primary"],
		scope: "global",
		action: "Help and shortcuts",
		where: "No dialog open",
	},
	sidebar: {
		id: "sidebar",
		key: "\\",
		modifiers: ["primary"],
		scope: "global",
		action: "Toggle sidebar",
		where: "No dialog open · also available in the sidebar",
	},
	newTask: {
		id: "newTask",
		key: "o",
		modifiers: ["primary", "shift"],
		scope: "global",
		action: "New session",
		where: "Current project · no dialog open",
	},
	newWindow: {
		id: "newWindow",
		key: "n",
		modifiers: ["primary", "shift"],
		scope: "global",
		action: "Open session in a new window",
		where: "Installed app only · no dialog open; reserved by browser tabs",
	},
	openWorkspace: {
		id: "openWorkspace",
		key: "o",
		modifiers: ["primary"],
		scope: "global",
		action: "Open project folder",
		where: "No dialog open",
	},
	sessionPanel: {
		id: "sessionPanel",
		key: "|",
		modifiers: ["primary", "shift"],
		scope: "global",
		action: "Toggle session sidebar",
		where: "Conversation · no dialog open",
	},
	focusComposer: {
		id: "focusComposer",
		key: "l",
		modifiers: ["primary", "shift"],
		scope: "global",
		action: "Focus composer",
		where: "Conversation · no dialog open",
	},
	agents: {
		id: "agents",
		key: "a",
		modifiers: ["primary", "alt"],
		scope: "global",
		action: "Show fleet workers",
		where: "Conversation · no dialog open",
	},
	cancelTurn: {
		id: "cancelTurn",
		key: ".",
		modifiers: ["primary"],
		scope: "global",
		action: "Cancel the running turn",
		where: "While a turn is running",
	},
} as const satisfies Readonly<Record<string, Keybinding>>;

export type KeybindingId = keyof typeof KEYBINDINGS;
export const KEYBINDING_ORDER: readonly Keybinding[] = Object.values(KEYBINDINGS);

/** Interviews own a separate shortcut scope so approval shortcuts cannot submit answers. */
export const INTERVIEW_KEYBINDING_NAMESPACE = "interview" as const;

/** The subset of a keyboard event the matcher reads; React and DOM events both satisfy it. */
export interface KeyEventLike {
	readonly key: string;
	readonly altKey: boolean;
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly shiftKey: boolean;
	/** The physical key. Read only for Alt+letter chords, where macOS Option turns the letter into a symbol. */
	readonly code?: string;
	/** True mid-IME-composition: the key belongs to the candidate, never to a shortcut. */
	readonly isComposing?: boolean;
	getModifierState?(key: string): boolean;
}

/**
 * What decides whether a held Alt is a shortcut modifier or a text key, beyond the event itself. The
 * dispatcher supplies the live values; a pure caller gets NO_KEYBOARD_CONTEXT, which knows no side.
 */
export interface KeyboardContext {
	readonly mac: boolean;
	/** The operator's `interface.optionAsAlt`; read only on macOS. */
	readonly optionAsAlt: OptionAsAlt;
	/** Which Alt or Option key is held, from its own keydown; null when that was not seen. */
	readonly altSide: "left" | "right" | null;
	/** True when the event's target takes text: there an ambiguous Option press types. */
	readonly editable: boolean;
}

export const NO_KEYBOARD_CONTEXT: KeyboardContext = { mac: false, optionAsAlt: "auto", altSide: null, editable: false };

/** One concrete chord: a binding's default, or one key of the operator's override. */
export type Chord = Pick<Keybinding, "key" | "modifiers">;

const ASCII_LETTER = /^[a-z]$/i;

function sameKey(chord: Chord, event: KeyEventLike): boolean {
	const { key } = event;
	if (chord.key.length === 1 && key.length === 1 && chord.key.toLowerCase() === key.toLowerCase()) return true;
	if (chord.key === key) return true;
	return (
		chord.modifiers.includes("alt") &&
		ASCII_LETTER.test(chord.key) &&
		!ASCII_LETTER.test(key) &&
		event.code === `Key${chord.key.toUpperCase()}`
	);
}

/**
 * Whether a held Alt is the chord's modifier rather than text. IME composition always types. On macOS
 * the Option policy decides: `both` takes either side, `left` only the left one, and `auto` keeps the
 * right Option for text inside an editable field, where a browser cannot know what the layout's
 * Option layer types. Elsewhere AltGraph is text, and a Ctrl+Alt chord needs a positively seen left
 * Alt, because Windows reports AltGr as Ctrl+Alt and the right Alt types on those layouts.
 */
function altIsModifier(chord: Chord, event: KeyEventLike, context: KeyboardContext): boolean {
	if (!chord.modifiers.includes("alt")) return true;
	if (event.isComposing === true || event.key === "Process") return false;
	if (context.mac) {
		if (context.optionAsAlt === "both") return true;
		if (context.optionAsAlt === "left" || context.editable) return context.altSide === "left";
		return true;
	}
	if (event.getModifierState?.("AltGraph") === true) return false;
	return !chord.modifiers.includes("primary") || context.altSide === "left";
}

/**
 * True when the event is exactly this chord: the key, every listed modifier held, no unlisted
 * modifier held, and a held Alt that is a modifier rather than text. Exactness rather than "at least
 * these" is what stops Alt+A firing during Ctrl+Alt+A.
 */
export function matchesKeybinding(
	chord: Chord,
	event: KeyEventLike,
	context: KeyboardContext = NO_KEYBOARD_CONTEXT,
): boolean {
	if (!sameKey(chord, event)) return false;
	const wantsPrimary = chord.modifiers.includes("primary");
	const wantsAlt = chord.modifiers.includes("alt");
	const wantsShift = chord.modifiers.includes("shift");
	const hasPrimary = event.ctrlKey || event.metaKey;
	if (wantsPrimary !== hasPrimary) return false;
	if (wantsAlt !== event.altKey) return false;
	if (wantsShift !== event.shiftKey) return false;
	return altIsModifier(chord, event, context);
}

// ---- the operator's overrides ------------------------------------------------------------------

/**
 * The server's projection of `interface.keybindings` and `interface.optionAsAlt`. Until it is
 * `ready`, a shared binding has no keyboard route (its control and palette entry still work), so a
 * default the operator rebound never fires in the meantime, nor after a failed read.
 */
export type KeyboardSettings =
	| { readonly status: "loading" }
	| { readonly status: "failed"; readonly reason: string }
	| { readonly status: "ready"; readonly projection: KeyboardProjection };

let keyboardSettings: KeyboardSettings = { status: "loading" };
const settingsListeners = new Set<() => void>();

export function setKeyboardSettings(next: KeyboardSettings): void {
	keyboardSettings = next;
	for (const listener of settingsListeners) listener();
}
export function readKeyboardSettings(): KeyboardSettings {
	return keyboardSettings;
}
export function subscribeKeyboardSettings(listener: () => void): () => void {
	settingsListeners.add(listener);
	return () => {
		settingsListeners.delete(listener);
	};
}

function override(binding: Keybinding): PortableKeyOverride | undefined {
	if (binding.shared === undefined || keyboardSettings.status !== "ready") return undefined;
	return keyboardSettings.projection.overrides[binding.shared];
}

/** The chords that fire this binding now: its default, the operator's override, or none while settings are unread. */
export function effectiveChords(binding: Keybinding): readonly Chord[] {
	if (binding.shared !== undefined && keyboardSettings.status !== "ready") return [];
	const keys = override(binding)?.keys;
	if (keys === undefined) return [binding];
	return keys.map((key) => ({ key: key.slice("alt+".length), modifiers: ["alt"] }));
}

/** Why a shared binding has fewer routes here than its terminal counterpart, or null when it has its default. */
export function keybindingNote(binding: Keybinding): string | null {
	if (binding.shared === undefined) return null;
	if (keyboardSettings.status === "failed")
		return `Keyboard settings could not be read (${keyboardSettings.reason}); use the control or the command palette.`;
	const own = override(binding);
	if (own === undefined) return null;
	const omitted = own.omitted.length > 0 ? `Terminal-only keys not bound here: ${own.omitted.join(", ")}.` : "";
	if (own.keys.length === 0)
		return `Unbound by interface.keybindings; use the control or the command palette.${omitted ? ` ${omitted}` : ""}`;
	return omitted || null;
}

const MODIFIER_LABELS: Readonly<Record<KeyModifier, string>> = {
	primary: "Ctrl/Cmd",
	alt: "Alt",
	shift: "Shift",
};

const KEY_LABELS: Readonly<Record<string, string>> = {
	Enter: "Enter",
	"|": "\\",
	Escape: "Esc",
	ArrowLeft: "Left",
	ArrowRight: "Right",
	ArrowUp: "Up",
	ArrowDown: "Down",
	Home: "Home",
	End: "End",
};

function formatChord(chord: Chord): string {
	const parts = chord.modifiers.map((modifier) => MODIFIER_LABELS[modifier]);
	parts.push(KEY_LABELS[chord.key] ?? chord.key.toUpperCase());
	return parts.join(" + ");
}

/**
 * The chord as every list prints it (help, palette, settings, tooltips), for example "Ctrl/Cmd + K",
 * or the row's own label. An override prints its own keys; an override of `[]` prints "Unbound".
 */
export function formatKeybinding(binding: Keybinding): string {
	if (binding.label !== undefined) return binding.label;
	const keys = override(binding)?.keys;
	if (keys === undefined) return formatChord(binding);
	if (keys.length === 0) return "Unbound";
	return effectiveChords(binding).map(formatChord).join(" or ");
}
