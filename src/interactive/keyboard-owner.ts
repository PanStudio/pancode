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
