// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadSkills } from "../../src/domains/hub/skills/loader.js";
import {
	type CapabilityCandidate,
	capabilityWorthNaming,
	createCapabilityGate,
	skillWorthOffering,
} from "../../src/domains/middleware/capability-gate.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

let isolatedEnv: IsolatedPancodeEnv | null = null;

beforeEach(async () => {
	isolatedEnv = await isolatePancodeEnv("pancode-hub-skill-ranking-");
});

afterEach(() => {
	isolatedEnv?.restore();
	isolatedEnv = null;
});

const packs = join(import.meta.dirname, "..", "..", "hub", "packs");

function skillDirs(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) return [];
		const child = join(dir, entry.name);
		return readdirSync(child).includes("SKILL.md") ? [child] : skillDirs(child);
	});
}

/** The reminder's ranking over every skill the hub ships, as the session ranks its ready skills. */
function rankHubSkills(task: string, installed?: string) {
	const hub = loadSkills({ disableDiscovery: true, explicitSkillPaths: skillDirs(packs) }).items;
	ok(hub.length > 30, `loaded ${hub.length} hub skills`);
	const skills = installed === undefined ? hub : hub.filter((skill) => skill.name === installed);
	return createCapabilityGate().rank({
		kind: "skills",
		task,
		candidates: skills.map((skill) => ({
			id: skill.name,
			description: skill.description,
			triggers: Array.isArray(skill.metadata.triggers)
				? skill.metadata.triggers.filter((value): value is string => typeof value === "string")
				: [],
		})),
	});
}

describe("The hub skill ranking", () => {
	it("offers science-data first for a question about simulation output", () => {
		const task = "What variables are in the simulation output?";
		const [top] = rankHubSkills(task);
		strictEqual(top?.id, "science-data", JSON.stringify(top));
		ok(capabilityWorthNaming(top, task), `coverage ${top.coverage}`);
	});

	it("offers tdd for a test-first request, not for an edit that only mentions tests (R2-F11)", () => {
		const offered = (task: string, installed?: string) => rankHubSkills(task, installed).map((match) => match.id);
		const edit =
			"Add a --headers boolean flag to parseArgs/runCli or bin/rate-bucket.js so that when --headers is passed, each JSON result object includes a headers property from formatHeaders(result) in src/headers.js. Add unit and subprocess tests in tests/bin.test.js and verify with npm test.";
		const tdd = loadSkills({ disableDiscovery: true, explicitSkillPaths: skillDirs(packs) }).items.find(
			(skill) => skill.name === "tdd",
		);
		ok(tdd, "tdd skill is present in hub packs");
		// Without triggers, tdd installed alone tops the lexical rank on "test" at full coverage; gating blocks it.
		strictEqual(
			createCapabilityGate().rank({
				kind: "skills",
				task: edit,
				candidates: [{ id: tdd.name, description: tdd.description }],
			})[0]?.coverage,
			1,
		);
		strictEqual(offered(edit, "tdd").length, 0);
		strictEqual(offered("Build this test-first: add a TokenBucketLimiter class", "tdd")[0], "tdd");
		for (const task of [
			"Build this test-first: add a TokenBucketLimiter class",
			"Write the test first for parseArgs, then implement --verbose",
			"Use tdd to add a --json flag",
		])
			strictEqual(offered(task)[0], "tdd", task);
	});

	it("offers a skill with a Greek trigger on a request typed without tonos or in capitals", () => {
		const cases: ReadonlyArray<readonly [CapabilityCandidate, string]> = [
			[
				{ id: "customer-clustering", description: "Cluster customers.", triggers: ["ομαδοποίηση πελατών"] },
				"κανε ομαδοποιηση πελατων",
			],
			[
				{ id: "customer-clustering", description: "Cluster customers.", triggers: ["ομαδοποίηση πελατών"] },
				"ΟΜΑΔΟΠΟΙΗΣΗ ΠΕΛΑΤΩΝ",
			],
			[
				{
					id: "grain-check",
					description: "Audit messy rows.",
					triggers: ["ακυρώσεις αρνητικές ποσότητες διπλές εγγραφές"],
				},
				"Πριν βγαλω συνολικο τζιρο απο το data/online_retail.csv, ελεγξε αν υπαρχουν ακυρωσεις, αρνητικες ποσοτητες η διπλες εγγραφες.",
			],
		];
		for (const [candidate, task] of cases) {
			ok(skillWorthOffering(candidate, task), task);
			strictEqual(createCapabilityGate().rank({ kind: "skills", task, candidates: [candidate] })[0]?.id, candidate.id);
		}
	});

	it("offers no hub skill for an ordinary edit or review, and each domain skill on its own request", () => {
		const offered = (task: string) => rankHubSkills(task).map((match) => match.id);
		// Before the hpc, life-science and literature skills declared triggers, these offered hpc-darshan,
		// hpc-parallel-io with hpc-modules, and pubchem-compounds on one shared word each.
		for (const task of [
			"Fix the failing test in src/parser.ts and run npm test",
			"Refactor the module loader to read config from a file",
			"Review this pull request for bugs",
			"Update the text in src/foo.ts",
			"Handle the HTTP post request on port 8080",
			"Fix the chat panel scroll in the sidebar",
			"Update this state modal in the UI",
			"Fix the classification modal validation",
			"Check the cable calculation in the wiring",
		])
			deepStrictEqual(offered(task), [], task);
		for (const [task, skill] of [
			["Analyze this Darshan log and tell me the I/O bottleneck", "hpc-darshan"],
			["Tune the Lustre stripe count for my parallel writes", "hpc-parallel-io"],
			["What is the molecular weight of caffeine?", "pubchem-compounds"],
			["Check the citations in my paper draft are real", "citation-check"],
		] as const)
			strictEqual(offered(task)[0], skill, task);
	});

	it("tolerates bounded typos and inflections, blocks short near-matches, enforces cap and keeps triggerless floor", () => {
		const excel: CapabilityCandidate = {
			id: "excel",
			description: "Convert spreadsheet formulas or pivots to Python.",
			triggers: ["excel", "xlsx", "spreadsheet", "convert pivot to python"],
		};
		const grain: CapabilityCandidate = {
			id: "grain-check",
			description: "Audit messy rows and double-counts.",
			triggers: ["check the grain", "double counting", "missing customer id", "join duplicated rows"],
		};
		const descriptive: CapabilityCandidate = {
			id: "pandas-descriptive",
			description: "Summarize tables by group.",
			triggers: ["pivot table", "percent of total", "average order"],
		};
		const descOnly: CapabilityCandidate = {
			id: "opaque-workflow",
			description: "Spreadsheet revenue totals for orders and profit margins.",
			triggers: ["custom quarterly reconciliation"],
		};

		// Bounded Damerau typos (>=5 letters; 5-letter equal-length transposition only) and English suffix folding.
		for (const [candidate, task] of [
			[excel, "convert my spredsheets to pyton"],
			[descriptive, "build a pivot tabel by region"],
			[grain, "chekc the grain of orders.csv"],
			[grain, "find missng customer numbers and duplcate rows"],
			[descriptive, "what percentage of total revenue is each category"],
			[grain, "orders might get double counted across rows"],
		] as const)
			ok(skillWorthOffering(candidate, task), task);
		strictEqual(
			createCapabilityGate().rank({ kind: "skills", task: "open my spredsheets", candidates: [excel] })[0]?.id,
			"excel",
		);

		// Short/near words stay exact, distance 2 misses, and description words never satisfy the gate.
		for (const [candidate, task] of [
			[{ id: "t", description: "", triggers: ["date"] }, "clean the data file"],
			[{ id: "t", description: "", triggers: ["test"] }, "read the text"],
			[{ id: "t", description: "", triggers: ["plot"] }, "send a post"],
			[{ id: "t", description: "", triggers: ["sort"] }, "bind the port"],
			[{ id: "t", description: "", triggers: ["chart"] }, "fix the chat panel"],
			[{ id: "t", description: "", triggers: ["model"] }, "open the modal"],
			[{ id: "t", description: "", triggers: ["order"] }, "load older files"],
			[{ id: "t", description: "", triggers: ["table"] }, "plug the cable"],
			[excel, "convert my exl sheet"],
			[descOnly, "spreadsheet revenue totals for orders and profit margins"],
		] as const)
			strictEqual(skillWorthOffering(candidate, task), false, task);

		// Gating before the cap never surfaces more than five skills.
		const manyMatching = Array.from({ length: 8 }, (_, i) => ({
			id: `match-${i}`,
			description: "Spreadsheet workbook helper.",
			triggers: ["spreadsheet"],
		}));
		strictEqual(
			createCapabilityGate().rank({ kind: "skills", task: "open spreadsheet", candidates: manyMatching }).length,
			5,
		);

		// Gating out a high-scoring triggered skill does not promote a triggerless skill that fell below the 0.22 floor.
		const triggeredHigh: CapabilityCandidate = {
			id: "high-triggered",
			description: "alpha beta gamma delta epsilon zeta eta theta iota kappa",
			triggers: ["unrelated quantum workflow"],
		};
		const weakTriggerless: CapabilityCandidate = {
			id: "weak-plain",
			description: "alpha one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen",
		};
		const task = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
		strictEqual(
			createCapabilityGate().rank({ kind: "skills", task, candidates: [triggeredHigh, weakTriggerless] }).length,
			0,
		);
	});

	it("gates skills before the five-place limit on the data-analytics pack (1c09d0232b) and in a crowded workspace", () => {
		const skill = (id: string, description: string, triggers: string): CapabilityCandidate => ({
			id,
			description,
			triggers: triggers.split("|"),
		});
		// Snapshot of hub/packs/plugins/data-analytics/skills/*/SKILL.md at dp-int 1c09d0232b.
		const pack: ReadonlyArray<CapabilityCandidate> = [
			skill(
				"analysis-project",
				"Start a pinned uv analysis project or check workspace readiness.",
				"start an analysis project|new analysis project|set up a data analysis project|create a python analytics project|scaffold an analysis folder|check this workspace|is this folder ready|is my environment ready|uv not found|project notebook|analysis notebook|reproducible notebook|prompt appendix|export my prompts",
			),
			skill(
				"charts",
				"Make and check bar, line, histogram or scatter charts (plotly_chart.py, matplotlib).",
				"bar chart|line chart|pie chart|scatter plot|histogram|make a chart|draw a graph|interactive chart|chart of sales|visualize the data|plotly|matplotlib|kaleido png",
			),
			skill(
				"customer-analytics",
				"Cohort retention, top-customer share and RFM for repeat and best customers.",
				"cohort retention table|new vs returning customers|repeat customers|customer retention|top customers|best customers|customer revenue concentration|profit pareto 80 20|rfm customer segmentation|recency frequency monetary|cohort|pareto|rfm|champions",
			),
			skill(
				"excel",
				"Turn spreadsheet work into Python: VLOOKUP, SUMIFS and pivot tables to pandas, .xlsx read/write.",
				"spreadsheet|sumifs|vlookup|xlookup|pivot table|convert pivot to python|excel formula|excel workbook|excel to pandas|export summary to excel|query csv with duckdb sql|excel|xlsx|duckdb",
			),
			skill(
				"grain-check",
				"Check messy rows and double counts before totals (grain_report.py): cancellations, duplicates.",
				"what does one row represent|check the grain|grain|count orders not lines|double counting|join duplicated rows|cancellations or returns|cancelled orders|negative quantities|missing customer id|repeated lines|messy rows|orders on multiple lines",
			),
			skill(
				"modelling",
				"Forecast sales (ets_holdout.py), predict outcomes or cluster customers against baselines.",
				"predict profit|regression model|classification model|loss-making lines|train test split|beat the baseline|confusion matrix|data leakage|model accuracy|precision and recall|customer segmentation|cluster customers|segment customers into groups|group similar customers|clustering|kmeans|k-means|elbow method|silhouette score|time series forecast|monthly sales forecast|forecast sales|holt winters ets forecast|seasonal decomposition and moving average|ets|holdout|seasonal naive",
			),
			skill(
				"pandas-descriptive",
				"Summary tables by group: total sales, profit margin, share of total, average order and pivots.",
				"breakdown by|summary table|total sales|profit margin|share of total|percentage of total|percent of total|average order|running total|pivot table|descriptive analysis|groupby|pandas",
			),
			skill(
				"streamlit-app",
				"Build a Streamlit dashboard and verify every KPI headlessly (verify_app.py).",
				"streamlit|streamlit dashboard|build a dashboard|kpi dashboard|analytics dashboard|interactive dashboard|multipage streamlit|apptest",
			),
			skill(
				"tableau",
				"Match Tableau in pandas: exports, LODs, table calculations, Across vs Down.",
				"translate tableau calculation to pandas|fixed lod in pandas|lod|table calculation|quick table calculation|running total and percent of total in pandas|table across|table down|compute using|reconcile with tableau|compare tableau and pandas|tableau numbers do not match|tableau export",
			),
		];
		const unrelated = (count: number): ReadonlyArray<CapabilityCandidate> =>
			Array.from({ length: count }, (_, i) =>
				skill(
					`unrelated-workspace-${i + 1}`,
					"Reads data/orders.csv and data/online_retail.csv, computes product sub-categories share percentage total sales overall revenue and writes scripts under out/.",
					`unrelated domain trigger alpha${i + 1} beta${i + 1}`,
				),
			);

		const p2Task =
			"In data/orders.csv, which product sub-categories make up the biggest share of total sales, and what percentage of overall revenue does each one contribute? Keep any script under out/.";
		const stripTriggers = (list: ReadonlyArray<CapabilityCandidate>) =>
			list.map(({ id, description }) => ({ id, description }));
		// Crowded workspace where the matching skill ranked fourth before gating and is displaced at limit 5 without gating.
		const beforeGating = createCapabilityGate().rank({
			kind: "skills",
			task: p2Task,
			candidates: stripTriggers([...unrelated(3), ...pack]),
			limit: 10,
		});
		ok(beforeGating.findIndex((m) => m.id === "pandas-descriptive") >= 3, "ranked >= 4 before gating");
		const crowded = [...pack, ...unrelated(6)];
		strictEqual(
			createCapabilityGate()
				.rank({ kind: "skills", task: p2Task, candidates: stripTriggers(crowded) })
				.some((m) => m.id === "pandas-descriptive"),
			false,
			"unrelated data/csv/out skills fill the five-place cap before gating",
		);

		const benchmarks: ReadonlyArray<readonly [string, string, string]> = [
			[
				"E1",
				"excel",
				'I usually do this in a spreadsheet: how do I turn =SUMIFS(Sales, Region, "Central", Category, "Office Supplies") into Python on data/orders.csv, and get the total? Keep any script under out/.',
			],
			[
				"E2",
				"excel",
				"Can you open data/orders_messy.xlsx, pull the regional sales totals matched with the targets tab, and save a clean spreadsheet for my manager in out/manager_report.xlsx? Keep any script under out/.",
			],
			[
				"E4",
				"excel",
				"pls convert my exel pivot tabel (Sales by Region and Category) on data/orders.csv to pyton and tell me if anything differs from how spredsheets total averages. Keep any script under out/.",
			],
			[
				"G1",
				"grain-check",
				"Before I report total revenue from data/online_retail.csv, are there cancelled orders, negative amounts, missing customer numbers, or repeated lines I need to watch out for? Keep any script under out/.",
			],
			[
				"G2",
				"grain-check",
				"In data/orders.csv, how many orders do we have and what is the average spend per order? I'm worried some orders appear on multiple lines and might get double counted. Keep any script under out/.",
			],
			[
				"G4",
				"grain-check",
				"chekc data/online_retail.csv for messy rows: cancels, negetive qty, zero prices, missng customer ids, duplcate lines, and tell me how much they change total revenue. Keep any script under out/.",
			],
			[
				"P1",
				"pandas-descriptive",
				"Give me a quick breakdown of total sales, profit, and profit margin by Region in data/orders.csv, sorted highest to lowest. Keep any script under out/.",
			],
			["P2", "pandas-descriptive", p2Task],
			[
				"P4",
				"pandas-descriptive",
				"sumarize data/orders.csv by segment: total sales, profitt margin, and averge order size, and show how many rows are in each group. Keep any script under out/.",
			],
		];

		for (const [id, expected, task] of benchmarks) {
			for (const [label, candidates] of [
				["pack", pack],
				["crowded", crowded],
			] as const) {
				const offered = createCapabilityGate()
					.rank({ kind: "skills", task, candidates })
					.map((m) => m.id);
				ok(offered.includes(expected), `${id} on ${label} offered [${offered.join(", ")}]`);
			}
		}
	});
});
