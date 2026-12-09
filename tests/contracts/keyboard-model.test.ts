// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { PANCODE_APP_KEYBINDING_IDS, PANCODE_APP_KEYBINDINGS } from "../../src/domains/config/keybindings.js";
import { getKeybindings, setKeybindings } from "../../src/engine/tui.js";
import { actionKeyLabel, createKeybindingManager, formatKeyLabel } from "../../src/interactive/keybinding-manager.js";
import {
	MUTATION_PREVIEW_KEY,
	PERMISSION_STOP_KEY,
	PERMISSION_TERMS_KEY,
	permissionKeyLabel,
} from "../../src/interactive/permission-hint.js";
import { WORKSPACE_FOCUS_KEY, WORKSPACE_LEAVE_KEY } from "../../src/interactive/surfaces/registry.js";
import { parseSlashCommand } from "../../src/session-control/slash-commands.js";

const descriptors = PANCODE_APP_KEYBINDING_IDS.map((id) => {
	const descriptor: {
		defaultKeys: string | string[];
		leader?: string;
		leaderAlias?: string;
		command?: string;
		label: string;
	} = PANCODE_APP_KEYBINDINGS[id];
	const keys = Array.isArray(descriptor.defaultKeys) ? descriptor.defaultKeys : [descriptor.defaultKeys];
	return { id, ...descriptor, keys };
});

test("every Alt+letter default runs the action whose menu letter is that letter", () => {
	for (const { id, keys, leader, leaderAlias } of descriptors) {
		for (const key of keys) {
			const letter = /^alt\+([a-z])$/u.exec(key)?.[1];
			if (letter) ok([leader, leaderAlias].includes(letter), `${id}: Alt+${letter} must be Ctrl+G ${letter}`);
		}
	}
});

test("menu letters are unique and leave the extension workspace letters free", () => {
	const letters = descriptors.flatMap(({ leader, leaderAlias }) => [leader, leaderAlias].filter((l) => l !== undefined));
	strictEqual(new Set(letters).size, letters.length);
	ok(!letters.includes(WORKSPACE_LEAVE_KEY));
	ok(!letters.includes(WORKSPACE_FOCUS_KEY));
	// The viewport entries share the menu.
	for (const viewport of ["z", "r", "p", "n"]) ok(!letters.includes(viewport), `${viewport} is a viewport entry`);
});

test("an action's command exists", () => {
	for (const { id, command } of descriptors) {
		if (!command) continue;
		const parsed = parseSlashCommand(command);
		ok(
			!["unknown", "unknown-command", "usage-error", "empty"].includes(parsed.kind),
			`${id}: ${command} is not a command`,
		);
	}
});

test("hints spell one route: the direct key, the menu letter, or the menu in a terminal that eats Alt", () => {
	const previous = getKeybindings();
	createKeybindingManager({
		...DEFAULT_SETTINGS,
		interface: { ...DEFAULT_SETTINGS.interface, keybindings: { "pancode.panel.board": [] } },
	});
	try {
		strictEqual(actionKeyLabel("pancode.model.select", {}), "Alt+M");
		strictEqual(actionKeyLabel("pancode.thinking.cycle", {}), "Shift+Tab");
		strictEqual(actionKeyLabel("pancode.autonomy.toggle", {}), "Ctrl+G Y");
		strictEqual(actionKeyLabel("pancode.panel.board", {}), null);
		strictEqual(actionKeyLabel("pancode.session.tree", {}), null);
		const appleTerminal = { TERM_PROGRAM: "Apple_Terminal" };
		strictEqual(actionKeyLabel("pancode.model.select", appleTerminal), "Ctrl+G M");
		strictEqual(actionKeyLabel("pancode.thinking.cycle", appleTerminal), "Shift+Tab");
	} finally {
		setKeybindings(previous);
	}
});

test("the documented key table is the registry", () => {
	const doc = readFileSync(new URL("../../docs/guide/commands-and-modes.md", import.meta.url), "utf8");
	const table = /<!-- keyboard-model:start -->\n([\s\S]*?)<!-- keyboard-model:end -->/u.exec(doc)?.[1] ?? "";
	const rows = table
		.split("\n")
		.slice(2)
		.filter((line) => line.startsWith("|"))
		.map((line) => line.split("|").map((cell) => cell.trim().replaceAll("`", "")))
		.map(([, key, letter, , command]) => ({ key, letter, command: command || undefined }));
	const previous = getKeybindings();
	createKeybindingManager(DEFAULT_SETTINGS);
	try {
		const expected = descriptors
			.filter(({ leader }) => leader !== undefined)
			.map(({ id, keys, leader, leaderAlias, command }) => {
				const key = keys.length > 1 ? keys.map((k) => formatKeyLabel(k)).join(" / ") : actionKeyLabel(id, {});
				const letter = leaderAlias ? `${leader} / ${leaderAlias}` : leader;
				return { key: key?.startsWith("Ctrl+G") ? "—" : key, letter, command };
			});

		test("permission hints follow the portable leader, including rebinding and disabling it", () => {
			const previous = getKeybindings();
			const manager = createKeybindingManager(DEFAULT_SETTINGS, {});
			const apple = { TERM_PROGRAM: "Apple_Terminal" };
			try {
				for (const [key, letter] of [
					[PERMISSION_STOP_KEY, "X"],
					[MUTATION_PREVIEW_KEY, "V"],
					[PERMISSION_TERMS_KEY, "T"],
				] as const) {
					strictEqual(permissionKeyLabel(key, {}), `Alt+${letter}`);
					strictEqual(permissionKeyLabel(key, apple), `Ctrl+G ${letter}`);
				}
				manager.reload({ "pancode.leader": "ctrl+x" });
				strictEqual(permissionKeyLabel(PERMISSION_STOP_KEY, apple), "Ctrl+X X");
				manager.reload({ "pancode.leader": [] });
				strictEqual(permissionKeyLabel(PERMISSION_STOP_KEY, apple), "Alt+X");
			} finally {
				setKeybindings(previous);
			}
		});
		deepStrictEqual(rows, expected);
	} finally {
		setKeybindings(previous);
	}
});
