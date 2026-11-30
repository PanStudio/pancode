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
		const clustering: CapabilityCandidate = {
			id: "customer-clustering",
			description: "Cluster customers.",
			triggers: ["ομαδοποίηση πελατών"],
		};
		const grainGreek: CapabilityCandidate = {
			id: "grain-check",
			description: "Audit messy rows and cancellations before totaling revenue.",
			triggers: ["ακυρώσεις αρνητικές ποσότητες διπλές εγγραφές"],
		};
		for (const task of ["κανε ομαδοποιηση πελατων", "ΟΜΑΔΟΠΟΙΗΣΗ ΠΕΛΑΤΩΝ"]) {
			ok(skillWorthOffering(clustering, task), task);
			strictEqual(createCapabilityGate().rank({ kind: "skills", task, candidates: [clustering] })[0]?.id, clustering.id);
		}
		const g3Unaccented =
			"Πριν βγαλω συνολικο τζιρο απο το data/online_retail.csv, ελεγξε τι αντιπροσωπευει καθε γραμμη και αν υπαρχουν ακυρωσεις, αρνητικες ποσοτητες, κενα σε πελατες η διπλες εγγραφες.";
		ok(skillWorthOffering(grainGreek, g3Unaccented));
		strictEqual(
			createCapabilityGate().rank({ kind: "skills", task: g3Unaccented, candidates: [grainGreek] })[0]?.id,
			"grain-check",
		);
	});

	it("offers no hub skill for an ordinary edit or review, and each domain skill on its own request", () => {
		const offered = (task: string) => rankHubSkills(task).map((match) => match.id);
		// Before the hpc, life-science and literature skills declared triggers, these offered hpc-darshan,
		// hpc-parallel-io with hpc-modules, and pubchem-compounds on one shared word each.
		for (const task of [
			"Fix the failing test in src/parser.ts and run npm test",
			"Refactor the module loader to read config from a file",
			"Review this pull request for bugs",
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

	it("tolerates bounded typos and inflections in the skill gate without matching short words or descriptions", () => {
		const excel: CapabilityCandidate = {
			id: "excel",
			description: "Read/write .xlsx and convert spreadsheet formulas or pivots to Python safely.",
			triggers: ["excel", "xlsx", "excel to pandas"],
		};
		const grain: CapabilityCandidate = {
			id: "grain-check",
			description: "Audit messy rows and double-counts before totaling any table.",
			triggers: ["check the grain", "double counting", "missing customer id", "join duplicated rows"],
		};
		const descriptive: CapabilityCandidate = {
			id: "pandas-descriptive",
			description: "Summarize tables by group: totals, margins, shares, order averages and pivots.",
			triggers: ["pivot table", "percent of total"],
		};
		const dateOnly: CapabilityCandidate = {
			id: "date-parse",
			description: "Parse calendar dates.",
			triggers: ["date"],
		};
		const descOnly: CapabilityCandidate = {
			id: "opaque-workflow",
			description: "Spreadsheet revenue totals for orders and profit margins.",
			triggers: ["custom quarterly reconciliation"],
		};

		// Damerau transpositions (tabel/table, chekc/check) and 5/4 deletion (exel/excel).
		ok(skillWorthOffering(excel, "open my exel workbook"));
		strictEqual(
			createCapabilityGate().rank({ kind: "skills", task: "open my exel file", candidates: [excel] })[0]?.id,
			"excel",
		);
		ok(skillWorthOffering(descriptive, "build a pivot tabel by region"));
		ok(skillWorthOffering(grain, "chekc the grain of orders.csv"));
		ok(skillWorthOffering(grain, "find missng customer numbers and duplcate rows"));

		// Inflected forms: percentage -> percent, counted -> count, rows -> row.
		ok(skillWorthOffering(descriptive, "what percentage of total revenue is each category"));
		ok(skillWorthOffering(grain, "orders might get double counted across rows"));

		// 4-letter tokens stay exact (data != date), distance 2 misses, and descriptions never satisfy the gate.
		strictEqual(skillWorthOffering(dateOnly, "clean the data file"), false);
		strictEqual(skillWorthOffering(excel, "convert my exl sheet"), false);
		strictEqual(skillWorthOffering(descOnly, "spreadsheet revenue totals for orders and profit margins"), false);
	});

	it("gates skills before the five-place limit on the data-analytics pack and in a crowded workspace", () => {
		const pack: ReadonlyArray<CapabilityCandidate> = [
			{
				id: "excel",
				description:
					"Read/write .xlsx and convert spreadsheet formulas or pivots to Python safely. Catches merged headers, text numbers, hidden rows, VLOOKUP/SUMIFS traps and grand-total errors, and routes between PanCode's data tool, DuckDB SQL MCP, Excel MCP and pandas. Not for Tableau exports; use tableau.",
				triggers: [
					"excel to pandas",
					"vlookup in pandas",
					"xlookup in pandas",
					"sumifs in pandas",
					"excel formula to pandas",
					"read or create excel xlsx workbook",
					"export summary to excel",
					"query csv with duckdb sql",
					"run sql on csv",
					"excel",
					"xlsx",
					"duckdb",
					"sql",
				],
			},
			{
				id: "grain-check",
				description:
					"Audit messy rows and double-counts before totaling any table (grain_report.py). Catches multi-line orders, cancellations, negative qty, missing IDs, zero prices and duplicates with data tool first and decide/state/count rules. Not for Tableau exports; use tableau.",
				triggers: [
					"what does one row represent",
					"check the grain",
					"grain",
					"count orders not lines",
					"double counting",
					"join duplicated rows",
					"cancellations or returns",
					"negative quantities",
					"missing customer id",
					"messy transaction data",
				],
			},
			{
				id: "pandas-descriptive",
				description:
					"Summarize tables by group: totals, margins, shares, order averages and pivots. Uses PanCode's data tool first for CSV/Parquet/SQLite/JSON, then verified pandas groupby, ratios of sums, percent of total and validated joins. Not for models, forecasts or segments (use modelling or customer-analytics) or BI discrepancies (use tableau).",
				triggers: [
					"pandas",
					"groupby",
					"pivot",
					"pivot table",
					"descriptive analysis",
					"percent of total",
					"running total",
				],
			},
			{
				id: "tableau",
				description:
					"Translates Tableau calculations (LODs, table calculations, Table Across vs Down) into pandas and reconciles Tableau views or CSV/Excel exports with pandas: FIXED/INCLUDE/EXCLUDE, running totals, percent of total, LOOKUP, moving averages, YoY, UTF-16 crosstabs with currency signs, decimal commas and Grand Total rows, explaining every difference by grain, filter, direction, join or rounding. Not for Tableau Server publishing or base table grain; use grain-check.",
				triggers: [
					"translate tableau calculation to pandas",
					"fixed lod in pandas",
					"lod",
					"table calculation",
					"quick table calculation",
					"running total and percent of total in pandas",
					"table across",
					"table down",
					"compute using",
					"reconcile with tableau",
					"compare tableau and pandas",
					"tableau numbers do not match",
					"tableau export",
				],
			},
			{
				id: "modelling",
				description:
					"Forecasts, predicts and clusters tabular data honestly: monthly sales forecasts with ETS on a chronological holdout against seasonal naive with 95% intervals, regression and classification pipelines against Dummy and rule baselines with leakage audits and Experiment board records, and k-means customer clusters checked by silhouette and seed stability. Not for rule-based RFM, Pareto or cohort tables; use customer-analytics.",
				triggers: [
					"predict profit",
					"regression model",
					"classification model",
					"loss-making lines",
					"train test split",
					"beat the baseline",
					"confusion matrix",
					"data leakage",
					"accuracy",
					"recall",
					"precision",
					"customer segmentation",
					"cluster customers",
					"segment customers into groups",
					"clustering",
					"kmeans",
					"k-means",
					"elbow method",
					"silhouette score",
					"time series forecast",
					"monthly sales forecast",
					"holt winters ets forecast",
					"seasonal decomposition and moving average",
					"ets",
					"holdout",
					"seasonal naive",
				],
			},
			{
				id: "analysis-project",
				description:
					"Data-analysis project setup: checks read-only whether a workspace is ready to work in (uv, pinned Python, .venv vs uv.lock, Jupyter, uvx, pypi.org) without syncing, starts a new project by copying a pinned uv template into a folder the user names, and structures its decision-oriented notebook with a prompt appendix. Syncs only with the user's go. Not for the analysis itself; use pandas-descriptive or grain-check.",
				triggers: [
					"start an analysis project",
					"new analysis project",
					"set up a data analysis project",
					"create a python analytics project",
					"scaffold an analysis folder",
					"check this workspace",
					"is this folder ready",
					"is my environment ready",
					"uv not found",
					"project notebook",
					"analysis notebook",
					"reproducible notebook",
					"prompt appendix",
					"export my prompts",
				],
			},
			{
				id: "charts",
				description:
					"Makes and verifies bar, line, histogram and scatter charts from a CSV: interactive Plotly HTML through the bundled helper script (PNG via Kaleido only when Chrome is found) or static matplotlib PNGs. Prints the backing table first, matches chart type to question and grain, sorts categories, labels units, starts bars at zero, saves under out/ and reconciles totals and extremes. Not for Streamlit dashboards; use streamlit-app.",
				triggers: [
					"chart",
					"plot",
					"histogram",
					"bar chart",
					"line chart",
					"matplotlib",
					"plotly",
					"plotly express",
					"kaleido png",
					"visualize",
				],
			},
			{
				id: "customer-analytics",
				description:
					"Customer analytics on transaction CSVs: acquisition cohort retention with New vs Returning counts, Profit and Sales Pareto (80/20) concentration, and RFM segments, guarding distinct-customer and distinct-order grain, Table-Across denominators, left censoring and the negative-profit Pareto overshoot. Not for k-means clusters; use modelling.",
				triggers: [
					"cohort retention table",
					"new vs returning customers",
					"customer retention by cohort",
					"cohort",
					"profit pareto 80 20",
					"sales pareto customer concentration",
					"customer revenue concentration",
					"rfm customer segmentation",
					"recency frequency monetary",
					"pareto",
					"rfm",
					"champions",
				],
			},
			{
				id: "streamlit-app",
				description:
					"Builds and verifies single-page and multi-page (pages/) Streamlit analytics dashboards with cached data loading, sidebar filters, KPI metrics, Plotly charts, and .streamlit/config.toml theming, enforcing headless KPI verification via streamlit.testing.v1.AppTest against independent pandas calculations. Not for standalone HTML charts or static matplotlib figures; use charts.",
				triggers: [
					"streamlit",
					"streamlit dashboard",
					"analytics dashboard",
					"interactive dashboard",
					"multipage streamlit",
					"apptest",
				],
			},
		];
		const unrelated = (count: number): ReadonlyArray<CapabilityCandidate> =>
			Array.from({ length: count }, (_, index) => ({
				id: `unrelated-workspace-${index + 1}`,
				description:
					"Reads data csv files from data/orders.csv and data/online_retail.csv, summarizes total sales, revenue, profit, orders, rows, lines and writes scripts under out/.",
				triggers: [`unrelated domain trigger alpha${index + 1} beta${index + 1}`],
			}));

		// Crowded workspace where the matching skill ranked fourth before gating (three unrelated skills ahead of it).
		const p2Task =
			"In data/orders.csv, which product sub-categories make up the biggest share of total sales, and what percentage of overall revenue does each one contribute? Keep any script under out/.";
		const fourthBeforeGating = createCapabilityGate().rank({
			kind: "skills",
			task: p2Task,
			candidates: [...unrelated(3), ...pack].map(({ id, description }) => ({ id, description })),
			limit: 10,
		});
		const p2RawIndex = fourthBeforeGating.findIndex((match) => match.id === "pandas-descriptive");
		ok(p2RawIndex >= 3, `expected pandas-descriptive at rank >= 4 before gating, got ${p2RawIndex + 1}`);
		strictEqual(
			createCapabilityGate().rank({
				kind: "skills",
				task: p2Task,
				candidates: [...unrelated(3), ...pack],
			})[0]?.id,
			"pandas-descriptive",
		);

		// Full crowded catalog: six unrelated data/csv/out skills would fill the five-place cap before gating.
		const crowded = [...pack, ...unrelated(6)];
		const p2DroppedWithoutGate = createCapabilityGate().rank({
			kind: "skills",
			task: p2Task,
			candidates: crowded.map(({ id, description }) => ({ id, description })),
		});
		strictEqual(
			p2DroppedWithoutGate.some((match) => match.id === "pandas-descriptive"),
			false,
			"without gating before the five-place cap, unrelated data/csv/out skills displace pandas-descriptive",
		);

		const benchmarkMatches = [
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
			["P2", "pandas-descriptive", p2Task],
		] as const;

		for (const [id, expected, task] of benchmarkMatches) {
			const onPack = createCapabilityGate()
				.rank({ kind: "skills", task, candidates: pack })
				.map((match) => match.id);
			ok(onPack.includes(expected), `${id} on pack offered [${onPack.join(", ")}]`);
			const onCrowded = createCapabilityGate()
				.rank({ kind: "skills", task, candidates: crowded })
				.map((match) => match.id);
			ok(onCrowded.includes(expected), `${id} on crowded catalog offered [${onCrowded.join(", ")}]`);
		}
	});
});
