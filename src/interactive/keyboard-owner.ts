// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	type Component,
	decodePrintableKey,
	Editor,
	Input,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
} from "../engine/tui.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";

/**
 * A row the focused owner adds to the actions menu, such as a form's **Launch this form**. It is selected with the
 * arrows and Enter like a built-in row; `key` may be empty for an unlettered row, and a built-in suffix always wins.
 */
export interface OwnerMenuRow {
	key: string;
	label: string;
	disabledReason?: string;
	run(): void;
}

/**
 * Raising session autonomy. The review names both levels and the consequence, starts on keeping the current level,
 * and only its own explicit confirmation calls `commit`, which revalidates the level before it changes anything.
 */
export interface AutonomyRaise {
	from: AutonomyLevel;
	to: AutonomyLevel;
	commit(): void;
}

/** What the footer says while a rail holds the keyboard: its name, what Enter does on the selected row, and Esc's step. */
export interface RailFocusHint {
	owner: string;
	/** The arrows that move the selection; Up and Down when absent. */
	moves?: string;
	/** Null when the selected row has no destination. */
	enter: string | null;
	/** True when Esc backs out of an open row menu rather than returning to the composer. */
	escBack: boolean;
	/** Additional row-local key hints (e.g. `"m menu"`, `"Space details"`). */
	extra?: readonly string[];
}

/**
 * A rail beside the transcript, or the thread header above it, that can hold the keyboard (keys spec rows E and F).
 * Visibility stays the rail's own toggle; focus is this seam, owned by the application controller, and never held by
 * a rail that cannot render.
 */
export interface RailFocusOwner {
	isFocused(): boolean;
	/** True when `focus` could succeed now, showing the rail first if it is hidden. */
	canFocus(): boolean;
	/** Show the rail if it is hidden, then take the keyboard; false when it cannot render here. */
	focus(): boolean;
	blur(): void;
	/** Its arrows, Enter and Esc while focused; false for any other key. */
	handleFocusKey(data: string): boolean;
	focusHint(): RailFocusHint;
	/**
	 * A button press is about to be delivered. The returned check, run once it has been, gives the keyboard back when the
	 * press landed anywhere but this owner, so one click in the chat returns to the composer (#44). The side rail tracks
	 * the pointer itself and has none.
	 */
	watchPress?(): () => void;
}

/** Internal focus contract for PanCode's existing components and frame wrappers. */
export interface KeyboardOwner {
	readonly keyboardScope?: "browse" | "edit" | "review";
	/** True while the focused surface holds an active inline input draft or armed confirmation. */
	readonly hasPendingInput?: boolean;
	/** Ctrl+C means something of its own here, so it arrives as itself rather than as Esc. */
	readonly ownsCtrlC?: boolean;
	undoInput?(): boolean;
	/** Rows this owner adds to the actions menu while it holds the keyboard. */
	menuRows?(): ReadonlyArray<OwnerMenuRow>;
}

export function keyboardOwner(component: object | null): KeyboardOwner {
	if (component instanceof Editor || component instanceof Input) {
		return {
			keyboardScope: "edit",
			undoInput: () => {
				component.applyEdit("undo");
				return true;
			},
		};
	}
	return (component as KeyboardOwner | null) ?? {};
}

export function focusedComponent(tui: TUI): Component | null {
	return tui instanceof TuiAltScreen || tui instanceof TuiMainScreen ? tui.getFocusedComponent() : null;
}

/** Preserve controls and paste packets; normalize only encoded printable keys. */
export function localKey(data: string): string {
	return data.includes("\x1b[200~") ? data : (decodePrintableKey(data) ?? data);
}

/** A paste, or a key that types a character. */
export function isTypedText(data: string): boolean {
	return (
		data.includes("\x1b[200~") ||
		decodePrintableKey(data) !== undefined ||
		(data.length > 0 && [...data].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127))
	);
}
