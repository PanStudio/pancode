// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Codewiki, CodewikiFile } from "../../src/domains/context/codewiki/schema.js";
import { WIKI_PLAN_FILE } from "../../src/domains/context/wiki/layout.js";
import { buildCandidatePlan, planWikiGeneration, type WikiPlan } from "../../src/domains/context/wiki/plan.js";
import {
	readAuthoredWikiPlan,
	sanitizeWikiPlan,
	writeWikiPlanFile,
} from "../../src/domains/context/wiki/plan-store.js";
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

const depths = ["simple", "medium", "detailed"] as const;

test("every depth descends through a shared package to its multi-file product areas", () => {
	const prefix = "packages/app/src/pkg";
	const areas = ["auth", "billing", "cli"];
	const fixture = index([
		file(`${prefix}/main.py`, 400, "entry"),
		...areas.flatMap((area) => [file(`${prefix}/${area}/api.py`, 70), file(`${prefix}/${area}/model.py`, 70)]),
		file("tests/integration.py", 100_000, "test"),
	]);
	for (const depth of depths) {
		const { plan } = planWikiGeneration(fixture, depth);
		for (const area of areas) {
			const owner = plan.pages.find((page) => page.path === `${prefix}/${area}.md`);
			assert.deepEqual(owner?.sources, [`${prefix}/${area}/api.py`, `${prefix}/${area}/model.py`], `${depth} ${area}`);
		}
		const direct = plan.pages.find((page) => page.path === `${prefix}.md`);
		assert.ok(direct?.sources.includes(`${prefix}/main.py`), depth);
	}
});

test("simple depth counts only product lines and files toward the area floor", () => {
	// Of 1,000 product lines, a multi-file area needs 8%; a single file still needs 400 lines.
	const plan = buildCandidatePlan(
		index([
			file("core/main.py", 400),
			file("api/routes.py", 40),
			file("api/models.py", 40),
			file("tiny/a.py", 39),
			file("tiny/b.py", 40),
			file("single/app.py", 399),
			file("single/test.py", 500, "test"),
			file("util/helpers.py", 42),
			file("tests/integration.py", 20_000, "test"),
		]),
		"simple",
	);
	assert.deepEqual(plan.pages.map((page) => page.path).sort(), ["api.md", "architecture.md", "core.md"]);
});

test("a simple repository is broad from 400 product lines or more than eight product files", () => {
	const pages = (files: CodewikiFile[]) => buildCandidatePlan(index(files), "simple").pages.map((page) => page.path);
	const base = [file("api/a.py", 100), file("api/b.py", 100), file("web/a.py", 100)];
	assert.deepEqual(pages([...base, file("web/b.py", 99)]), ["architecture.md"]);
	assert.deepEqual(pages([...base, file("web/b.py", 100)]), ["architecture.md", "api.md", "web.md"]);
	const small = Array.from({ length: 8 }, (_, i) => file(`${i < 4 ? "api" : "web"}/${i}.py`, 10));
	assert.deepEqual(pages([...small, file("tests/check.py", 10, "test")]), ["architecture.md"]);
	assert.deepEqual(pages([...small, file("api/extra.py", 10)]), ["architecture.md", "api.md", "web.md"]);
});

test("authored plans must retain coverage of every candidate area at every depth", async () => {
	const isolated = await isolatePancodeEnv("pancode-wiki-plan-coverage-");
	try {
		const fixture = index([
			file("core/main.py", 700, "entry"),
			file("api/server.py", 500),
			file("web/ui/view.py", 400),
			file("web/ui/forms.py", 300),
		]);
		for (const depth of depths) {
			const prior = buildCandidatePlan(fixture, depth);
			const owners = prior.pages.filter((page) => page.path !== "architecture.md");
			const [first, second] = owners;
			assert.ok(first && second, `${depth} candidate has at least two owners`);
			writeFileSync(join(isolated.dir, WIKI_PLAN_FILE), "{");
			assert.equal(readAuthoredWikiPlan(isolated.dir, prior), null, `${depth} invalid JSON`);
			writeWikiPlanFile(isolated.dir, { ...prior, pages: [] });
			assert.equal(readAuthoredWikiPlan(isolated.dir, prior), null, `${depth} empty revision`);
			writeWikiPlanFile(isolated.dir, { ...prior, pages: [pageAt(prior, 0), ...owners.slice(1)] });
			assert.equal(readAuthoredWikiPlan(isolated.dir, prior), null, `${depth} missing owner`);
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

test("surviving filenames and architecture anchors cannot substitute for a product owner's sources", () => {
	const fixture = index([file("api/server.py", 500, "entry"), file("web/app.py", 400)]);
	for (const depth of depths) {
		const prior = buildCandidatePlan(fixture, depth);
		const overview = pageAt(prior, 0);
		const api = pageAt(prior, 1);
		const web = pageAt(prior, 2);
		assert.deepEqual(overview.sources, ["api/server.py"]);
		const revise = (sources: string[], other = web.sources) =>
			sanitizeWikiPlan({ pages: [overview, { ...api, sources }, { ...web, sources: other }] }, prior, {
				trustStatus: false,
			});
		assert.equal(revise([]), null, `${depth} empty owner`);
		assert.equal(revise(web.sources), null, `${depth} unrelated sources`);
		assert.equal(revise(["ap/"]), null, `${depth} incomplete path segment`);
		assert.ok(revise(api.sources), `${depth} retained files`);
		assert.ok(revise([], [...web.sources, ...api.sources]), `${depth} transferred files`);
		assert.ok(revise([], [...web.sources, "api/"]), `${depth} transferred directory`);
	}
});

test("a prior page without anchors is covered only if its filename survives", () => {
	const plan = buildCandidatePlan(index([file("core/main.py", 500)]), "simple");
	const extra = { ...pageAt(plan, 0), path: "glossary.md", sources: [] };
	const previous = { ...plan, pages: [...plan.pages, extra] };
	assert.ok(sanitizeWikiPlan(previous, previous, { trustStatus: false }));
	assert.equal(sanitizeWikiPlan(plan, previous, { trustStatus: false }), null);
});
