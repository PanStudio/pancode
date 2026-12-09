// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The keyboard facts the terminal and the GUI share: the operator's macOS Option preference and the user intents both
 * bind, keyed by the action ID `interface.keybindings` already uses. Pure and browser-safe: the GUI client imports this
 * module directly, so it imports nothing. Each surface keeps its own registry, defaults and formatter.
 */

/**
 * `interface.optionAsAlt`: which macOS Option key acts as Alt. `auto` resolves from the active input source, `both`
 * makes either side Alt, `left` keeps right Option for the layout's text. A user setting for the operator's physical
 * keyboard, so a project layer never sets it.
 */
export const OPTION_AS_ALT_VALUES = ["auto", "both", "left"] as const;
export type OptionAsAlt = (typeof OPTION_AS_ALT_VALUES)[number];
export const DEFAULT_OPTION_AS_ALT: OptionAsAlt = "auto";

/**
 * Each intent both surfaces bind, to the action ID its `interface.keybindings` override uses. GUI-only actions (show
 * Workers, allow/reject, the autonomy menu, mention) and terminal-only ones (yank-pop, external editor, approval
 * choices) are deliberately absent.
 */
export const SHARED_KEYBOARD_ACTIONS = {
	model: "pancode.model.select",
	outputDetail: "pancode.output.cycle",
	hub: "pancode.hub.toggle",
	details: "pancode.status.toggle",
	workers: "pancode.panel.agents",
	queue: "pancode.queue.open",
	sendNow: "pancode.message.interrupt",
} as const;
export type SharedKeyboardIntent = keyof typeof SHARED_KEYBOARD_ACTIONS;
export type SharedKeyboardActionId = (typeof SHARED_KEYBOARD_ACTIONS)[SharedKeyboardIntent];

/**
 * An explicit override as the GUI can honor it. `keys` are the representable `alt+<letter>` chords, lowercased; an
 * empty `keys` leaves keyboard activation unbound while the control and palette entry stay. `omitted` holds the routes
 * the GUI cannot bind (`alt+2`, `ctrl+g`, `shift+tab`), so help can say why they are missing.
 */
export interface PortableKeyOverride {
	keys: string[];
	omitted: string[];
}

/** The explicit overrides and Option preference the server projects for the GUI; an absent intent keeps the GUI default. */
export interface KeyboardProjection {
	optionAsAlt: OptionAsAlt;
	overrides: Partial<Record<SharedKeyboardIntent, PortableKeyOverride>>;
}

export function isOptionAsAlt(value: unknown): value is OptionAsAlt {
	return (OPTION_AS_ALT_VALUES as ReadonlyArray<unknown>).includes(value);
}

/** One `interface.keybindings` value as the GUI can bind it: exact `alt+<letter>` only, `[]` disables. */
function portableKeyOverride(value: string | ReadonlyArray<string>): PortableKeyOverride {
	const keys: string[] = [];
	const omitted: string[] = [];
	for (const key of typeof value === "string" ? [value] : value) {
		const lower = key.trim().toLowerCase();
		if (/^alt\+[a-z]$/u.test(lower)) {
			if (!keys.includes(lower)) keys.push(lower);
		} else omitted.push(key);
	}
	return { keys, omitted };
}

/** The projection of the operator's explicit overrides for shared actions; every other action ID stays terminal-only. */
export function keyboardProjection(
	keybindings: Readonly<Record<string, string | ReadonlyArray<string>>>,
	optionAsAlt: OptionAsAlt,
): KeyboardProjection {
	const overrides: KeyboardProjection["overrides"] = {};
	for (const [intent, id] of Object.entries(SHARED_KEYBOARD_ACTIONS) as Array<
		[SharedKeyboardIntent, SharedKeyboardActionId]
	>) {
		const value = keybindings[id];
		if (value !== undefined) overrides[intent] = portableKeyOverride(value);
	}
	return { optionAsAlt, overrides };
}
