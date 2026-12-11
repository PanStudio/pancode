// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { processBirthToken } from "../server/pancode/http-shims.js";
import { childRunning, signalRecordedChild } from "../server/process-policy.js";

test("a recorded child is signalled only while its pid still carries the recorded birth token", async (t) => {
	// Its own process group, as every recorded child is, so the signal reaches the group this pid leads.
	const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
	const exited = once(sleeper, "exit");
	t.after(() => {
		sleeper.kill("SIGKILL");
	});
	const pid = sleeper.pid;
	assert.ok(pid);
	const birth = processBirthToken(pid);
	assert.ok(birth && !birth.startsWith("pid-"));
	// A token recorded for an earlier process that held this pid names a different process: nothing is signalled.
	assert.equal(signalRecordedChild(pid, `${birth}0`, "SIGKILL"), false);
	assert.equal(await childRunning(pid), true);
	assert.equal(signalRecordedChild(pid, birth, "SIGKILL"), true);
	assert.deepEqual(await exited, [null, "SIGKILL"]);
});
