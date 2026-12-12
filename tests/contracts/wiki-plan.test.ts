// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Codewiki, CodewikiFile } from "../../src/domains/context/codewiki/schema.js";
import { buildCandidatePlan, type WikiPlan } from "../../src/domains/context/wiki/plan.js";
import { readAuthoredWikiPlan, writeWikiPlanFile } from "../../src/domains/context/wiki/plan-store.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function file(path: string, loc: number, role: CodewikiFile["role"] = "module"): CodewikiFile {
	return { id: path, path, loc, role, lang: "python", hash: "fixture", imports: [] };
}

function index(files: CodewikiFile[]): Codewiki {
	return { version: 5, language: "python", files, symbols: [], edges: [] };
}

function pageAt(plan: WikiPlan, position: number) {
	const page = plan.pages[position];
	assert.ok(page);
	return page;
}

test("authored revisions that drop owned coverage are rejected unless sources still cover the dropped owners", async () => {
	const isolated = await isolatePancodeEnv("pancode-wiki-plan-coverage-");
	try {
		const fixture = index([
			file("core/main.py", 700, "entry"),
			file("api/server.py", 500),
			file("web/ui/view.py", 400),
			file("web/ui/forms.py", 300),
		]);
		for (const depth of ["medium", "detailed"] as const) {
			const prior = buildCandidatePlan(fixture, depth);
			const owners = prior.pages.filter((page) => page.path !== "architecture.md");
			const [first, second] = owners;
			assert.ok(first && second, `${depth} candidate has at least two owners`);
			writeWikiPlanFile(isolated.dir, { ...prior, pages: [pageAt(prior, 0)] });
			assert.equal(readAuthoredWikiPlan(isolated.dir, prior), null, `${depth} architecture-only revision`);
			const merged = { ...first, path: "merged.md", sources: [first.sources[0] ?? "", second.sources[0] ?? ""] };
			writeWikiPlanFile(isolated.dir, { ...prior, pages: [pageAt(prior, 0), merged, ...owners.slice(2)] });
			assert.ok(readAuthoredWikiPlan(isolated.dir, prior), `${depth} merged revision`);
			const renamed = { ...first, path: "renamed.md", sources: ["core/", "api", "web/"] };
			writeWikiPlanFile(isolated.dir, { ...prior, pages: [pageAt(prior, 0), renamed, ...owners.slice(2)] });
			assert.ok(readAuthoredWikiPlan(isolated.dir, prior), `${depth} directory-source revision`);
		}
	} finally {
		isolated.restore();
	}
});
