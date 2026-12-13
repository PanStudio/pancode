// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	composerDelivery,
	composerKeyAction,
	DEFAULT_STEER_MODE,
	type Draft,
	type SteeringAffordances,
	submitIntent,
} from "../client/chat/composer-model.js";
import type { KeyEventLike } from "../client/interaction/keybindings.js";

const FULL_STEERING: SteeringAffordances = {
	steer: true,
	modes: ["next-slot", "end-of-turn"],
	interrupt: true,
	queue: true,
	dispatch: true,
};

function situation(overrides: Partial<Parameters<typeof submitIntent>[1]> = {}) {
	return {
		sessionState: "open" as const,
		turnRunning: false,
		sending: false,
		steering: FULL_STEERING,
		...overrides,
	};
}

function draft(overrides: Partial<Draft> = {}): Draft {
	return { text: "explain this repository", mode: DEFAULT_STEER_MODE, key: "key-1", ...overrides };
}

function press(key: string, held: Partial<Omit<KeyEventLike, "key">> = {}): KeyEventLike {
	return { key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...held };
}

test("a window that only views the task offers no send, steer or shell line, and says who controls it", () => {
	const viewing = situation({ viewing: "Firefox on laptop" });
	for (const text of ["fix the build", "!ls"]) {
		assert.deepEqual(submitIntent(draft({ text }), { ...viewing, shell: true }), {
			kind: "blocked",
			reason: "Firefox on laptop controls this session. Only the current holder can hand over input control.",
		});
	}
	assert.equal(submitIntent(draft(), { ...viewing, turnRunning: true }).kind, "blocked");
	assert.deepEqual(composerDelivery(viewing, DEFAULT_STEER_MODE, false, false), {
		label: "Viewing",
		detail: "Firefox on laptop controls this session.",
		tone: "warn",
	});
	assert.equal(submitIntent(draft(), situation()).kind, "prompt");
});

test("the send key never fires while a dialog or the palette owns the layer, or mid-composition", () => {
	assert.equal(composerKeyAction(press("Enter"), { layerOwned: true, composing: false }), "newline");
	assert.equal(composerKeyAction(press("Enter", { ctrlKey: true }), { layerOwned: true, composing: false }), "newline");
	assert.equal(composerKeyAction(press("Enter"), { layerOwned: false, composing: true }), "newline");
});
