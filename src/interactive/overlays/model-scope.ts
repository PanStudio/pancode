// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Where a `/model` swap lands: this session, or this session and settings.yaml.
 *
 * A swap that rewrote the orchestrator role in settings.yaml without asking
 * could point the next launch at an endpoint that no longer exists (G3). Every
 * durable change in the product goes through the settings center's scoped
 * commit; this is that commit for `/model`.
 *
 * Session is first and selected by default: a mid-conversation swap is a thing
 * the operator is trying, and the cheap answer to a bad try is closing the
 * session rather than editing a file.
 */

import type { ThinkingLevel } from "../../core/defaults.js";
import { type Component, type OverlayHandle, type TUI, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import { FocusBox, fitHintEntries, showPancodeOverlayFrame } from "../overlay-frame.js";
import { GLYPH, pancodeTheme } from "../theme/index.js";
import { type ChoiceItem, ChoiceList } from "./settings-submenus.js";

export type ModelScopeChoice = "session" | "thread" | "project" | "global";

/** The swap awaiting a destination. `thinkingLevel` is set only when the operator named one. */
export interface PendingModelScope {
	connection: string;
	model: string;
	thinkingLevel?: ThinkingLevel;
	/** Target role (`main` when omitted). */
	role?: string;
}

export interface OpenModelScopeOverlayDeps {
	ref: PendingModelScope;
	/** Called only for an applying choice. */
	onChoose: (scope: ModelScopeChoice) => void;
	/** Called for the explicit Cancel row, and for Esc when there is nothing to go back to. Nothing has changed yet. */
	onCancel: () => void;
	/**
	 * Esc from a card the picker opened: back to the picker with the same row
	 * selected, because backing out of the destination is not abandoning the pick.
	 */
	onBack?: () => void;
	/** What choosing does to the turn in flight, asked on every frame so it stays true up to the Enter. */
	turnEffect?: () => string | null;
	/** What the swap costs the session's history, when it costs anything. Sized once: choosing does not change it. */
	switchCost?: string | null;
	/** Whether the model is loaded where it would run, as the picker showed it, so the choice is made knowing the wait. */
	residency?: string | null;
	/** The route in use now, named the way the composer names it, so the card reads as a change from one to the other. */
	current?: string | null;
	/** Opened by the picker's `s`: Enter already applies for the session, so the card offers only the saving scopes. */
	saveOnly?: boolean;
}

/** The swap as the operator typed it, for the dialog title. */
export function formatPendingModelScope(ref: PendingModelScope): string {
	const thinking = ref.thinkingLevel ? ` with thinking ${ref.thinkingLevel}` : "";
	return `${ref.connection} ${GLYPH.sep} ${ref.model}${thinking}`;
}

/** Four outcomes, least durable first, matching the settings center's order. */
function buildModelScopeItems(saveOnly: boolean): ChoiceItem[] {
	const items: ChoiceItem[] = [
		{
			value: "session",
			label: "This session",
			description: "Live now and not saved; the next session starts from the saved route",
		},
		{
			value: "thread",
			label: "This thread",
			description: "Saved on the current goal thread's route table, live now",
		},
		{
			value: "project",
			label: "This project",
			description: "Saved in this project's .pancode/settings.local.yaml, live now",
		},
		{
			value: "global",
			label: "All projects",
			description: "Saved in your user settings.yaml for every project, live now",
		},
		{
			value: "cancel",
			label: "Cancel",
			description: "Nothing changes; PanCode keeps the current route",
		},
	];
	return saveOnly ? items.filter((item) => item.value !== "session") : items;
}

export function openModelScopeOverlay(tui: TUI, deps: OpenModelScopeOverlayDeps): OverlayHandle {
	const items = buildModelScopeItems(deps.saveOnly === true);
	// The same choice list the settings center confirms with: each destination
	// carries its consequence under it, so the label never has to be cut to fit
	// beside a description column.
	const list = new ChoiceList(items);
	list.onSelect = (item: ChoiceItem): void => {
		if (item.value === "session" || item.value === "thread" || item.value === "project" || item.value === "global") {
			deps.onChoose(item.value);
			return;
		}
		deps.onCancel();
	};
	list.onCancel = (): void => {
		(deps.onBack ?? deps.onCancel)();
	};

	const effect: Component = {
		render(width) {
			const room = Math.max(1, width);
			const theme = pancodeTheme();
			const text = deps.turnEffect?.();
			const current = deps.current?.trim();
			return [
				...(current ? [...wrapTextWithAnsi(theme.fg("annotation", `Now on ${current}`), room), ""] : []),
				...(text ? [...wrapTextWithAnsi(theme.fg("accent", text), room), ""] : []),
				...(deps.residency ? [...wrapTextWithAnsi(theme.fg("annotation", deps.residency), room), ""] : []),
				...(deps.switchCost ? [...wrapTextWithAnsi(theme.fg("annotation", deps.switchCost), room), ""] : []),
			];
		},
		invalidate() {},
	};

	return showPancodeOverlayFrame(tui, new FocusBox([effect, list], { inputTarget: list }), {
		markerId: "model-scope",
		size: "small",
		// A narrow rail keeps the model being applied and gives up the connection's name first.
		title: (context?: { room: number }) => {
			const thinking = deps.ref.thinkingLevel ? ` with thinking ${deps.ref.thinkingLevel}` : "";
			const rolePrefix = deps.ref.role && deps.ref.role !== "main" ? `${deps.ref.role}: ` : "";
			const candidates = [
				`Apply ${rolePrefix}${formatPendingModelScope(deps.ref)}`,
				`Apply ${rolePrefix}${deps.ref.model}${thinking}`,
				`Apply ${rolePrefix}${deps.ref.model}`,
				deps.ref.model,
			];
			const room = context === undefined ? Number.POSITIVE_INFINITY : context.room - 4;
			return candidates.find((candidate) => visibleWidth(candidate) <= room) ?? deps.ref.model;
		},
		// Fitted, so a 40-column rail keeps the commit key beside the way out rather than dropping it.
		footerHint: (innerWidth: number) =>
			fitHintEntries(
				[
					{ key: "Enter", verb: "choose", critical: true },
					deps.onBack ? { key: "Esc", verb: "back to models", short: "back" } : { key: "Esc", verb: "close" },
				],
				innerWidth - 3,
			),
	});
}
