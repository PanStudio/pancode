// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { GLYPH } from "../core/glyphs.js";
import { getKeybindings } from "../engine/tui.js";
import type { EscapeLayers } from "./escape-layers.js";
import { escapeHintEntry } from "./escape-layers.js";
import { actionKeyLabel, formatKeyLabel, localActionKeyLabel } from "./keybinding-manager.js";
import { fitHintEntries, type HintEntry } from "./overlay-frame.js";

/**
 * The key that opens and closes local inspection of a parked mutation. It lives
 * here rather than beside the preview builder so the composer rail can name it
 * without pulling the diff machinery into the Stage 0 boot shell closure.
 */
export const MUTATION_PREVIEW_KEY = "alt+v";

/** Whether this card has a mutation to read, and whether it is open. */
export type PermissionInspectionHint = "none" | "closed" | "open";

/** The key that folds and unfolds the standing approval terms on the card. */
export const PERMISSION_TERMS_KEY = "alt+t";

/** Alt+S belongs to send-now; this chord is free in the default keybinding registry. */
export const PERMISSION_STOP_KEY = "alt+x";

/** The key that commits a reviewed standing grant; never Enter, so a held or repeated Enter cannot confirm it. */
export const REVIEW_CONFIRM_KEY = "y";

/** Rebindable action id that copies a command-bearing approval card's shell command to the clipboard (write-only). */
export const PERMISSION_COPY_ACTION = "pancode.command.copy" as const;

export const permissionCopyKeyLabel = (env?: Readonly<Record<string, string | undefined>>): string | null =>
	actionKeyLabel(PERMISSION_COPY_ACTION, env);

export const permissionKeyLabel = (
	key: typeof MUTATION_PREVIEW_KEY | typeof PERMISSION_TERMS_KEY | typeof PERMISSION_STOP_KEY,
	env?: Readonly<Record<string, string | undefined>>,
): string => localActionKeyLabel(key, env);

/**
 * The menu route to a card's offered session scope (M-7), its only route: no direct chord grants a session exception,
 * because a legacy `ESC p` can be an Option+Up (keys spec row P). Unbound leader leaves the menu row's suffix alone.
 */
export const permissionSessionMenuLabel = (): string => {
	const leader = getKeybindings().getKeys("pancode.leader")[0];
	return leader ? `${formatKeyLabel(leader)} p` : "menu p";
};

/** Whether the terms are open. */
export type PermissionTermsHint = "closed" | "open";

/**
 * The card's row of keys while its answers are not on screen: a view is open over the face, or the face is scrolled away
 * from them. With the answers in view the card's own row says it all. A narrow terminal gives up the reading keys before
 * allow and stop; they still work.
 */
export function permissionOverlayHint(
	innerWidth: number,
	card: {
		inspection: PermissionInspectionHint;
		terms: PermissionTermsHint;
		scrollable: boolean;
		choicesShown: boolean;
		/** False with no main turn: a worker card's stop key then only denies, as Esc does, so the row names deny once. */
		stops: boolean;
		commandUnread: boolean;
		copyable: boolean;
		reviewed: boolean;
	},
): string {
	const { inspection, terms, commandUnread } = card;
	const inspecting = inspection === "open";
	const layer = inspecting || terms === "open";
	if (card.choicesShown && !layer) return "";
	const copyKey = card.copyable ? permissionCopyKeyLabel() : null;
	const scroll: HintEntry = { key: GLYPH.upDown, verb: "scroll" };
	const allow: HintEntry = card.reviewed
		? { key: "Enter", verb: "review allow", short: "review", critical: true }
		: { key: "Enter", verb: "allow", critical: true };
	const entries: HintEntry[] = [];
	if (!layer) {
		entries.push({ key: GLYPH.down, verb: "read choices", critical: true });
		entries.push({ key: permissionKeyLabel(PERMISSION_TERMS_KEY), verb: "terms" });
	} else if (!commandUnread) entries.push(allow, ...(!inspecting && card.scrollable ? [scroll] : []));
	// Terms hold Enter until the whole command has been on screen, so the row offers the way down instead.
	else if (!inspecting) entries.push({ key: GLYPH.down, verb: "read command", critical: true });
	if (copyKey !== null) entries.push({ key: copyKey, verb: "copy command", short: "copy" });
	if (inspecting && card.scrollable) entries.push(scroll);
	if (inspection === "closed")
		entries.push({ key: permissionKeyLabel(MUTATION_PREVIEW_KEY), verb: "inspect details", short: "inspect" });
	if (card.stops)
		entries.push({
			key: permissionKeyLabel(PERMISSION_STOP_KEY),
			verb: "deny and end turn",
			short: "end turn",
			critical: layer,
		});
	// With a view open, Esc closes it and the row says so; deny is one more Esc.
	const esc = escapeHintEntry(permissionEscapeLayers(inspection, terms, NO_ACTIONS), false);
	return fitHintEntries([...entries, ...(esc === null ? [] : [esc])], innerWidth - 3);
}

/** What the card's Esc backs out of, in the order it does: details, then terms, then the call itself. */
interface PermissionEscapeActions {
	hideDetails(): void;
	hideTerms(): void;
	deny(): void;
}

const NO_ACTIONS: PermissionEscapeActions = { hideDetails: () => {}, hideTerms: () => {}, deny: () => {} };

/**
 * The card's layers for the shared Esc rule. Reading the change or the terms is
 * not an answer, so Esc closes those views first and the card is as it was; only
 * from the card itself does Esc deny, and every surface that names the key reads
 * its word from here: the rail, the choice rows and the held-timer line.
 */
export function permissionEscapeLayers(
	inspection: PermissionInspectionHint,
	terms: PermissionTermsHint,
	actions: PermissionEscapeActions,
): EscapeLayers {
	return [
		inspection === "open" && { verb: "hide details", short: "hide", back: actions.hideDetails },
		terms === "open" && { verb: "hide terms", back: actions.hideTerms },
		{ verb: "deny", back: actions.deny },
	];
}
