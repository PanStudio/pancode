// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual, throws } from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizePathBoundary, normalizePathBoundaryEntry, pathBoundaryCovers } from "../../src/core/path-boundary.js";

describe("tool boundary contract", () => {
	it("normalizes write declarations without turning files, prefixes, or escapes into subtrees", () => {
		deepStrictEqual(normalizePathBoundary(["docs//guide.md", "src/", "src/"]), ["docs/guide.md", "src/"]);
		strictEqual(pathBoundaryCovers(["src/"], "src/domains/tool.ts"), true);
		strictEqual(pathBoundaryCovers(["src"], "src/domains/tool.ts"), false);
		strictEqual(pathBoundaryCovers(["src/"], "src-other/tool.ts"), false);
		for (const entry of ["/etc/passwd", "../outside", "src/**/*.ts", "src\\windows"]) {
			throws(() => normalizePathBoundaryEntry(entry));
		}
	});
});
