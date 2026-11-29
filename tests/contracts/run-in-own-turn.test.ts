// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import { it } from "node:test";
import { runInOwnTurn } from "../../src/core/timers.js";

it("tasks handed over together run in separate loop iterations, in order", async () => {
	const order: string[] = [];
	const first = runInOwnTurn(() => order.push("first"));
	const second = runInOwnTurn(() => order.push("second"));
	// Queued in the same check phase as the first task; a second task sharing that phase would run before it.
	const between = new Promise<void>((resolve) =>
		setImmediate(() => {
			order.push("immediate");
			resolve();
		}),
	);
	await Promise.all([first, second, between]);
	deepStrictEqual(order, ["first", "immediate", "second"]);
});

it("settles with the task's result, and a task that throws does not strand the next", async () => {
	const failing = runInOwnTurn(() => {
		throw new Error("boom");
	});
	const next = runInOwnTurn(() => Promise.resolve(42));
	await rejects(failing, /boom/);
	strictEqual(await next, 42);
});
