// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { strictEqual } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { withStateFileLockSync } from "../../src/core/state-file-lock.js";

// One implementation backs settings.yaml, the dispatch admission state file,
// credentials.yaml and residency mutations, so its release policy is pinned directly.
describe("contracts/state-file-lock", () => {
	let dir = "";
	let target = "";
	let lockPath = "";

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pancode-file-lock-"));
		target = join(dir, "state.json");
		lockPath = `${target}.lock`;
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("leaves the lock another holder put in its place when the section ends", () => {
		const other = `${JSON.stringify({ host: hostname(), pid: process.pid, token: "another-holder", at: new Date().toISOString() })}\n`;
		withStateFileLockSync(target, () => writeFileSync(lockPath, other, "utf8"));
		strictEqual(readFileSync(lockPath, "utf8"), other, "release unlinks only a lock carrying its own token");
	});
});
