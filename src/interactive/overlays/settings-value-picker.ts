// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Component } from "../../engine/tui.js";
import { getKeybindings, matchesKey } from "../../engine/tui.js";
import type { RowBudgetedBody } from "../overlay-frame.js";
import type { ChoiceItem, SubmenuSurface } from "./settings-submenus.js";
import { ChoiceList, SubmenuWrapper } from "./settings-submenus.js";

/** Suggestions are UI shortcuts, not schema constraints. A custom value still goes through the original editor. */
export function chooseOrCustomize(
	title: string,
	note: string,
	choices: ChoiceItem[],
	current: string,
	done: (value?: string) => void,
	edit: (finish: (value?: string) => void, replace: boolean) => SubmenuWrapper,
	customLabel = "Enter a custom value...",
): Component & RowBudgetedBody & SubmenuSurface {
	const custom = { value: "", label: customLabel };
	const list = new ChoiceList([...choices, custom]);
	list.setSelectedIndex(
		Math.max(
			0,
			choices.findIndex((choice) => choice.value === current),
		),
	);
	const picker = new SubmenuWrapper(title, list, [{ key: "Enter", verb: "choose" }], note);
	let active = picker;
	const openEditor = (replace: boolean): void => {
		active = edit((value) => {
			if (value === undefined) active = picker;
			else done(value);
		}, replace);
	};
	list.onSelect = (choice) => {
		if (choice === custom) openEditor(false);
		else done(choice.value);
	};
	list.onCancel = () => done();
	return {
		get escape() {
			return active === picker
				? null
				: { verb: "back to choices", short: "choices", back: () => active.handleInput("\x1b") };
		},
		get editsText() {
			return active.editsText;
		},
		railKeys: () => active.railKeys(),
		setBodyRows: (rows) => active.setBodyRows(rows),
		render: (width) => active.render(width),
		invalidate: () => active.invalidate(),
		handleInput(data) {
			// Typing a replacement remains a shortcut for people who already know the value.
			if (
				active === picker &&
				/^[^\p{Cc}]+$/u.test(data) &&
				data !== "j" &&
				data !== "k" &&
				!getKeybindings().matches(data, "tui.select.confirm") &&
				!matchesKey(data, "enter")
			)
				openEditor(true);
			active.handleInput(data);
		},
	};
}
