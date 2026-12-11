// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { resolvePancodeDirs } from "../../src/core/xdg.js";
import { pancodeControlPaths } from "../../src/lib/secrets/secret-paths.js";

describe("G1 file masking", () => {
	it("masks <state>/agentives in pancodeControlPaths", () => {
		const expected = path.join(resolvePancodeDirs().state, "agentives");
		assert.equal(pancodeControlPaths().includes(expected), true);
	});
});
