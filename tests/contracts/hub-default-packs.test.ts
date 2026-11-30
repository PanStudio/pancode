// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { resolvePackageRoot } from "../../src/core/package-root.js";
import { planHubAction, releaseHubAction } from "../../src/domains/hub/hub-actions.js";
import { bundledPluginCatalog, parseHubIndexRows } from "../../src/domains/plugins/catalog.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("default first-party packs", () => {
	it("ships no auto-installed default packs while keeping specialist packs bundled and installable", async (t) => {
		const scratch = await isolatePancodeEnv("pancode-default-packs-home-");
		t.after(() => scratch.restore());
		const defaultsDoc = parse(readFileSync(path.join(resolvePackageRoot(), "hub", "defaults.yaml"), "utf8")) as {
			defaults?: unknown;
		};
		deepEqual(defaultsDoc.defaults, []);

		const diagnostics: string[] = [];
		const catalog = bundledPluginCatalog(diagnostics);
		deepEqual(diagnostics, []);
		deepEqual(
			catalog.filter((row) => row.default === true).map((row) => `${row.kind}:${row.name}`),
			[],
		);

		for (const name of ["music", "arena", "research", "campaign"]) {
			const row = catalog.find((entry) => entry.kind === "extension" && entry.name === name);
			ok(row, `expected bundled extension:${name} in catalog`);
			equal(row.default, undefined);
			const plan = planHubAction({
				operation: "install",
				ref: `extension:${name}`,
				scope: "user",
				catalogOnly: true,
				cwd: scratch.dir,
			});
			try {
				equal(plan.steps.length, 1);
				equal(plan.steps[0]?.refusal, undefined);
			} finally {
				releaseHubAction(plan);
			}
		}
	});

	it("keeps default to first-party bundled rows", () => {
		const base = {
			kind: "extension",
			name: "demo",
			description: "demo",
			version: "1.0.0",
			sha256: "a".repeat(64),
			publisher: "pancode",
			tier: "core",
			license: "MIT",
			sourceUrl: "packs/extensions/demo",
		};
		const community = {
			...base,
			sourceUrl: undefined,
			publisher: "octo",
			tier: "listed",
			source: { repo: "https://github.com/octo/demo", commit: "1".repeat(40), subdir: "" },
		};
		const read = (row: object, mode: "bundled" | "operator") => {
			const diagnostics: string[] = [];
			const rows = parseHubIndexRows({ entries: [row] }, "index.yaml", diagnostics, { mode });
			return { rows, diagnostics: diagnostics.join("\n") };
		};
		equal(read({ ...base, default: true }, "bundled").rows[0]?.default, true);
		const yes = read({ ...base, default: "yes" }, "bundled");
		equal(yes.rows.length, 0);
		match(yes.diagnostics, /default is true or absent/);
		const foreign = read({ ...community, default: true }, "bundled");
		equal(foreign.rows.length, 0);
		match(foreign.diagnostics, /only a first-party row is installed by default/);
		equal(read({ ...base, default: true }, "operator").rows[0]?.default, undefined);
	});
});
