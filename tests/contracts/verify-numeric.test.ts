// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { configureWorkerProcessSandbox } from "../../src/core/sandbox/worker-process.js";
import type { ResolvedVerificationCheck } from "../../src/domains/dispatch/contract.js";
import { runHostVerification } from "../../src/domains/dispatch/host-verification.js";
import { loadProjectVerifierCatalog, parseProjectVerifierCatalogText } from "../../src/tools/verify/catalog.js";
import { verifyTool } from "../../src/tools/verify/index.js";
import {
	compareNumeric,
	normalizeNumericTolerance,
	parseNumericPayload,
	renderNumericReport,
	ulpDistance,
} from "../../src/tools/verify/numeric.js";
import { resolveVerifyCall, verifyResolutionArgv } from "../../src/tools/verify/resolve.js";
import {
	extractNumericPayloadText,
	JUDGED_CHECK_MAX_OUTPUT_BYTES,
	judgedFileSha256,
	readJudgedFile,
	runProjectCheck,
} from "../../src/tools/verify/scripts.js";
import { isolateNpmCache } from "../harness/npm-scratch.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

isolateNpmCache();

let isolatedEnv: IsolatedPancodeEnv | null = null;

beforeEach(async () => {
	isolatedEnv = await isolatePancodeEnv("pancode-verify-numeric-env-");
});

/** A report with its text provenance removed, for comparing verdicts judged from differently labeled inputs. */
function verdictOf(report: unknown): unknown {
	if (report === null || typeof report !== "object") return report;
	const { reference: _reference, actual: _actual, ...verdict } = report as Record<string, unknown>;
	return verdict;
}

const roots: string[] = [];
const originalCwd = process.cwd();

function workspace(files: Record<string, string>): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-verify-numeric-")));
	roots.push(root);
	for (const [relative, text] of Object.entries(files)) {
		mkdirSync(join(root, relative, ".."), { recursive: true });
		writeFileSync(join(root, relative), text, "utf8");
	}
	return root;
}

afterEach(() => {
	process.chdir(originalCwd);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	isolatedEnv?.restore();
	isolatedEnv = null;
});

/** A node one-liner that prints the payload on stdout, as a catalog argv vector. */
function printing(payload: Record<string, unknown>, stderr?: string): string[] {
	const script = `${stderr === undefined ? "" : `process.stderr.write(${JSON.stringify(stderr)});`}process.stdout.write(JSON.stringify(${JSON.stringify(payload)}))`;
	return ["node", "-e", script];
}

function catalog(...checks: Record<string, unknown>[]): string {
	return JSON.stringify({ version: 2, checks });
}

const checkDefaults = { cwd: ".", timeoutMs: 30_000, tags: [] };
function numericCheck(id: string, description: string, command: string[], fields: Record<string, unknown> = {}) {
	return {
		...checkDefaults,
		id,
		description,
		kind: "numeric-compare",
		command,
		reference: "ref.json",
		tolerance: { absolute: 0 },
		...fields,
	};
}

function enterCatalog(root: string) {
	process.chdir(root);
	const loaded = loadProjectVerifierCatalog(root);
	ok(loaded.ok, loaded.ok ? "" : loaded.reason);
	ok(loaded.source, "catalog must load");
	return loaded.source.checks;
}

function runFirstCheck(root: string) {
	const [check] = enterCatalog(root);
	ok(check, "expected a check");
	return runProjectCheck(check);
}

type SealedNumeric = NonNullable<ResolvedVerificationCheck["numeric"]>;
function runHostNumeric(
	root: string,
	runId: string,
	check: string,
	argv: string[],
	fields: Partial<SealedNumeric> = {},
) {
	// An explicit null digest means the file was missing at admission; do not reseal it.
	const {
		reference = join(root, "ref.json"),
		referenceSha256 = judgedFileSha256(readJudgedFile(reference)),
		...rest
	} = fields;
	const numeric = { reference, referenceSha256, tolerance: { absolute: 0 }, ...rest };
	const resolved = { check, argv, cwd: root, timeoutMs: 30_000, kind: "numeric-compare" as const, numeric };
	return runHostVerification({
		runId,
		request: { resolvedVerification: [resolved] },
		workerSuccessful: true,
		stateDir: join(root, "state"),
	});
}

const judgement = (execution: string, validation: string) => ({
	execution,
	validation,
	scientificValidity: "not established by this check",
});

describe("numeric-compare tolerance math", () => {
	const relativeReport = (actual: number | number[], expected: number | number[], relative: number) =>
		compareNumeric({ v: actual }, { v: expected }, { relative });

	it("passes within relative tolerance and fails outside it", () => {
		const within = compareNumeric({ e: 1.0000005 }, { e: 1 }, { relative: 1e-6 });
		strictEqual(within.passed, true);
		const outside = compareNumeric({ e: 1.00001 }, { e: 1 }, { relative: 1e-6 });
		strictEqual(outside.passed, false);
		deepStrictEqual(outside.failedKeys, ["e"]);
		deepStrictEqual(outside.keys[0]?.failed, ["relative"]);
		match(outside.keys[0]?.detail ?? "", /^e: failed relative at worst actual=1\.00001 expected=1/u);
		match(outside.summary, /numeric-compare failed: 1 of 1 key\(s\) out of tolerance \(e\)/u);
	});

	it("agrees with an unscaled reference at extreme relative-tolerance boundaries", () => {
		// These binary fractions scale exactly. Cancel the common MAX_VALUE
		// factor in the reference calculation so its subtraction cannot overflow.
		const pairs = [
			[-0.5, 1],
			[0.5, -1],
			[-1, 0.5],
			[1, -0.5],
			[-1, 1],
			[1, -1],
			[0.5, 1],
			[-0.5, -1],
			[1, 0.5],
			[-1, -0.5],
			[1, 1],
			[-1, -1],
			[0, 1],
			[0, -1],
		] as const;
		for (const [a, e] of pairs) {
			const relative = Math.abs(a - e) / Math.abs(e);
			const step = Number.EPSILON * Math.max(1, relative);
			const bounds = relative === 0 ? [0, step] : [relative, relative - step, relative + step];
			for (const bound of bounds) {
				const label = `actual=${a}*MAX_VALUE expected=${e}*MAX_VALUE tolerance=${bound}`;
				const report = relativeReport(a * Number.MAX_VALUE, e * Number.MAX_VALUE, bound);
				const passed = relative <= bound;
				strictEqual(report.passed, passed, label);
				strictEqual(report.keys[0]?.passed, passed, label);
				strictEqual(report.keys[0]?.worst?.relative, relative, label);
				deepStrictEqual(report.failedKeys, passed ? [] : ["v"], label);
				deepStrictEqual(report.keys[0]?.failed, passed ? [] : ["relative"], label);
			}
		}
	});

	it("preserves relative precision between adjacent values near MAX_VALUE", () => {
		// The significands differ by one: (2^53 - 1) versus (2^53 - 2).
		const relative = 1 / (2 ** 53 - 2);
		for (const sign of [-1, 1]) {
			const actual = sign * Number.MAX_VALUE;
			const expected = sign * (Number.MAX_VALUE - 2 ** 971);
			const report = relativeReport(actual, expected, relative);
			strictEqual(report.passed, true);
			strictEqual(report.keys[0]?.worst?.relative, relative);
			strictEqual(relativeReport(actual, expected, relative * (1 - Number.EPSILON)).passed, false);
		}
	});

	it("preserves signed-zero and subnormal relative comparisons", () => {
		for (const actual of [0, -0]) {
			for (const expected of [0, -0]) {
				const report = relativeReport(actual, expected, 0);
				strictEqual(report.passed, true);
				strictEqual(report.keys[0]?.worst?.relative, 0);
			}
			for (const expected of [Number.MIN_VALUE, -Number.MIN_VALUE]) {
				strictEqual(relativeReport(actual, expected, 1).passed, true);
				strictEqual(relativeReport(actual, expected, 1 - Number.EPSILON).passed, false);
				const reversed = relativeReport(expected, actual, Number.MAX_VALUE);
				strictEqual(reversed.passed, false);
				strictEqual(reversed.keys[0]?.worst?.relative, null);
			}
		}
		strictEqual(relativeReport(-Number.MIN_VALUE, Number.MIN_VALUE, 2).passed, true);
		strictEqual(relativeReport(-Number.MIN_VALUE, Number.MIN_VALUE, 2 - Number.EPSILON).passed, false);
	});

	it("still rejects unrepresentable relative errors and independent absolute or ulp failures", () => {
		const unbounded = relativeReport(Number.MAX_VALUE, Number.MIN_VALUE, Number.MAX_VALUE);
		strictEqual(unbounded.passed, false);
		strictEqual(unbounded.keys[0]?.worst?.relative, "Infinity");
		deepStrictEqual(unbounded.keys[0]?.failed, ["relative"]);
		const report = compareNumeric(
			{ v: -Number.MAX_VALUE / 2 },
			{ v: Number.MAX_VALUE },
			{ relative: 1.5, absolute: Number.MAX_VALUE, ulp: Number.MAX_SAFE_INTEGER },
		);
		strictEqual(report.passed, false);
		strictEqual(report.keys[0]?.worst?.relative, 1.5);
		strictEqual(report.keys[0]?.worst?.absolute, "Infinity");
		deepStrictEqual(report.keys[0]?.failed, ["absolute", "ulp"]);
	});

	it("judges extreme array elements and reports the out-of-tolerance element", () => {
		const actual = [Number.MAX_VALUE, -Number.MAX_VALUE / 2, -Number.MAX_VALUE];
		const expected = [Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE];
		strictEqual(relativeReport(actual, expected, 2).passed, true);
		const report = relativeReport(actual, expected, 1.5);
		strictEqual(report.passed, false);
		deepStrictEqual(report.failedKeys, ["v"]);
		deepStrictEqual(report.keys[0]?.failed, ["relative"]);
		strictEqual(report.keys[0]?.worst?.index, 2);
		strictEqual(report.keys[0]?.worst?.relative, 2);
	});

	it("judges absolute tolerance, including against a zero reference", () => {
		strictEqual(compareNumeric({ z: 0.004 }, { z: 0 }, { absolute: 0.005 }).passed, true);
		strictEqual(compareNumeric({ z: 0.006 }, { z: 0 }, { absolute: 0.005 }).passed, false);
		// Relative deviation is undefined against zero, so it fails unless exact.
		strictEqual(compareNumeric({ z: 0 }, { z: 0 }, { relative: 1e-9 }).passed, true);
		const undefinedRelative = compareNumeric({ z: 1e-12 }, { z: 0 }, { relative: 1e-9 });
		strictEqual(undefinedRelative.passed, false);
		strictEqual(undefinedRelative.keys[0]?.worst?.relative, null);
	});

	it("measures ulp distance as representable doubles and judges it", () => {
		strictEqual(ulpDistance(1, 1), 0);
		strictEqual(ulpDistance(1, 1 + Number.EPSILON), 1);
		strictEqual(ulpDistance(0, -0), 0);
		strictEqual(ulpDistance(-1, -1 - Number.EPSILON), 1);
		ok(ulpDistance(-Number.MIN_VALUE, Number.MIN_VALUE) === 2, "a sign crossing counts every double in between");
		strictEqual(ulpDistance(1, Number.NaN), Number.POSITIVE_INFINITY);
		strictEqual(compareNumeric({ v: 1 + 3 * Number.EPSILON }, { v: 1 }, { ulp: 4 }).passed, true);
		const failed = compareNumeric({ v: 1 + 6 * Number.EPSILON }, { v: 1 }, { ulp: 4 });
		strictEqual(failed.passed, false);
		deepStrictEqual(failed.keys[0]?.failed, ["ulp"]);
	});

	it("requires every named tolerance to hold unless combine is any", () => {
		const report = compareNumeric({ v: 1.5 }, { v: 1 }, { relative: 1, absolute: 0.1 });
		strictEqual(report.passed, false);
		strictEqual(report.combine, "all");
		strictEqual(report.nonFinite, "fail");
		deepStrictEqual(report.keys[0]?.failed, ["absolute"]);
		deepStrictEqual(report.keys[0]?.held, ["relative"]);
		deepStrictEqual(report.keys[0]?.violated, ["absolute"]);
		strictEqual(report.rule, "all of relative<=1, absolute<=0.1 must hold; non-finite values fail");
		const any = compareNumeric({ v: 1.5 }, { v: 1 }, { relative: 1, absolute: 0.1, combine: "any" });
		strictEqual(any.passed, true);
		strictEqual(any.combine, "any");
		deepStrictEqual(any.keys[0]?.failed, []);
		deepStrictEqual(any.keys[0]?.held, ["relative"]);
		deepStrictEqual(any.keys[0]?.violated, ["absolute"]);
		strictEqual(any.rule, "any of relative<=1, absolute<=0.1 may hold; non-finite values fail");
		match(any.keys[0]?.detail ?? "", /^v: within tolerance by relative \(absolute violated\), worst actual=1\.5/u);
		const rendered = renderNumericReport(any);
		match(rendered, /\nrule: any of relative<=1, absolute<=0\.1 may hold; non-finite values fail\n/u);
		deepStrictEqual(
			any.tolerance,
			{ relative: 1, absolute: 0.1, combine: "any" },
			"declared tolerance is echoed as written",
		);
	});

	it("compares arrays elementwise, reports the worst element, and fails on length mismatch", () => {
		const report = compareNumeric({ grid: [1, 2.5, 3] }, { grid: [1, 2, 3] }, { absolute: 0.1 });
		strictEqual(report.passed, false);
		strictEqual(report.keys[0]?.worst?.index, 1);
		strictEqual(report.keys[0]?.worst?.absolute, 0.5);
		const passed = compareNumeric({ grid: [1, 2.05, 3] }, { grid: [1, 2, 3] }, { absolute: 0.1 });
		strictEqual(passed.passed, true);
		const length = compareNumeric({ grid: [1, 2] }, { grid: [1, 2, 3] }, { absolute: 0.1 });
		deepStrictEqual(length.keys[0]?.failed, ["length-mismatch"]);
		match(length.keys[0]?.detail ?? "", /2 element\(s\) in the command output but 3 in the reference/u);
		const shape = compareNumeric({ grid: 1 }, { grid: [1] }, { absolute: 0.1 });
		deepStrictEqual(shape.keys[0]?.failed, ["shape-mismatch"]);
	});

	it("fails a key missing on either side and names the side", () => {
		const report = compareNumeric({ a: 1, extra: 2 }, { a: 1, b: 2 }, { absolute: 0 });
		strictEqual(report.passed, false);
		deepStrictEqual(report.failedKeys, ["b", "extra"]);
		deepStrictEqual(
			report.keys.map((key) => [key.key, key.failed]),
			[
				["a", []],
				["b", ["missing-actual"]],
				["extra", ["missing-reference"]],
			],
		);
	});

	it("fails NaN and infinity under every tolerance", () => {
		for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			const report = compareNumeric({ v: value }, { v: 1 }, { relative: 1e9, absolute: 1e9, ulp: 1_000_000 });
			strictEqual(report.passed, false, String(value));
			deepStrictEqual(report.keys[0]?.failed, ["not-finite"]);
		}
		strictEqual(compareNumeric({ v: 1 }, { v: Number.POSITIVE_INFINITY }, { absolute: 1e9 }).passed, false);
	});

	it("rejects payloads and tolerances that are not the documented shape", () => {
		for (const payload of ["[1,2]", '{"a":"1"}', '{"a":[1,"x"]}']) {
			ok(parseNumericPayload(payload, "command output") instanceof Error, payload);
		}
		ok(parseNumericPayload("not json", "reference") instanceof Error);
		deepStrictEqual(parseNumericPayload('{"a":1,"b":[1,2]}', "x"), { a: 1, b: [1, 2] });
		for (const tolerance of [{}, { relative: -1 }, { ulp: 1.5 }, { epsilon: 1 }]) {
			ok(normalizeNumericTolerance(tolerance) instanceof Error, JSON.stringify(tolerance));
		}
		deepStrictEqual(normalizeNumericTolerance({ relative: 1e-6, ulp: 2 }), { relative: 1e-6, ulp: 2 });
		strictEqual(extractNumericPayloadText('loading...\n{"a": 1}\n'), '{"a": 1}');
	});

	it("preserves inherited property names as measured scalar and array fields", () => {
		for (const expected of [1, [1, 2]]) {
			const reference = parseNumericPayload(JSON.stringify({ ["__proto__"]: expected, constructor: 2 }), "reference");
			const actual = parseNumericPayload(JSON.stringify({ ["__proto__"]: 999, constructor: 2 }), "actual");
			ok(!(reference instanceof Error));
			ok(!(actual instanceof Error));
			deepStrictEqual(Object.keys(reference), ["__proto__", "constructor"]);
			strictEqual(Object.hasOwn(reference, "__proto__"), true);
			deepStrictEqual(Object.getOwnPropertyDescriptor(reference, "__proto__")?.value, expected);
			strictEqual(compareNumeric(reference, reference, { absolute: 0 }).passed, true);
			const report = compareNumeric(actual, reference, { absolute: 0 });
			strictEqual(report.passed, false);
			deepStrictEqual(report.failedKeys, ["__proto__"]);
		}
	});
});

describe("verifier catalog kinds", () => {
	it("reads a check without a kind as kind command", () => {
		const parsed = parseProjectVerifierCatalogText(
			catalog({ id: "unit", description: "Unit tests", command: ["node", "--test"], cwd: ".", timeoutMs: 1000, tags: [] }),
			workspace({}),
		);
		strictEqual(parsed.ok, true);
		if (!parsed.ok) return;
		strictEqual(parsed.source?.checks[0]?.kind, "command");
		strictEqual("numeric" in (parsed.source?.checks[0] ?? {}), false);
	});

	it("rejects another catalog version, an unknown kind, and incomplete kind parameters", () => {
		const root = workspace({});
		const base = { id: "c", description: "Check", command: ["node", "-v"], cwd: ".", timeoutMs: 1000, tags: [] };
		const numeric = { ...base, kind: "numeric-compare", reference: "ref.json" };
		const perf = { ...base, kind: "perf-budget" };
		const noBound = /checks\[0\]\.tolerance must name at least one of relative, absolute, or ulp/u;
		const noBudget = /requires exactly one of budget or baseline/u;
		function expectInvalid(text: string, reason: RegExp) {
			const parsed = parseProjectVerifierCatalogText(text, root);
			strictEqual(parsed.ok, false, text);
			if (!parsed.ok) match(parsed.reason, reason, text);
		}
		expectInvalid(JSON.stringify({ version: 1, checks: [base] }), /: version must be 2$/u);
		const invalid: Array<[Record<string, unknown>, RegExp]> = [
			[{ ...base, kind: "fuzzy" }, /checks\[0\]\.kind must be one of command, numeric-compare, perf-budget/u],
			[numeric, /checks\[0\]\.tolerance is required for kind numeric-compare/u],
			[{ ...numeric, tolerance: {} }, noBound],
			[
				{ ...numeric, reference: "/abs/ref.json", tolerance: { ulp: 1 } },
				/checks\[0\]\.reference must be repository-relative/u,
			],
			[
				{ ...numeric, reference: "../ref.json", tolerance: { ulp: 1 } },
				/checks\[0\]\.reference escapes the workspace root/u,
			],
			[perf, noBudget],
			[{ ...perf, budget: { wallTimeMs: 10 }, baseline: "b.json" }, noBudget],
			[{ ...perf, budget: { wallTimeMs: 10 }, tolerance: { relative: 0.1 } }, /tolerance belongs inside budget/u],
			[{ ...base, kind: "command", reference: "ref.json" }, /kind 'command' does not accept reference/u],
			[
				{ ...numeric, tolerance: { ulp: 1, combine: "either" } },
				/^\.pancode\/verifiers\.yaml: checks\[0\]\.tolerance\.combine must be all or any$/u,
			],
			[
				{ ...numeric, tolerance: { ulp: 1, nonFinite: "ignore" } },
				/^\.pancode\/verifiers\.yaml: checks\[0\]\.tolerance\.nonFinite must be fail or match$/u,
			],
			[{ ...numeric, tolerance: { combine: "any" } }, noBound],
		];
		for (const [check, reason] of invalid) expectInvalid(catalog(check), reason);
		expectInvalid(JSON.stringify({ version: 3, checks: [] }), /: version must be 2$/u);
		const accepted = parseProjectVerifierCatalogText(
			catalog(
				{ ...numeric, id: "n", tolerance: { relative: 1e-6 } },
				{ ...numeric, id: "o", tolerance: { relative: 1e-6, absolute: 1e-9, combine: "any", nonFinite: "match" } },
				{ ...perf, id: "p", baseline: "b.json", tolerance: { relative: 0.2 } },
				{ ...perf, id: "q", budget: { wallTimeMs: 50, tolerance: { relative: 0.1 } } },
			),
			root,
		);
		strictEqual(accepted.ok, true, accepted.ok ? "" : accepted.reason);
		if (!accepted.ok) return;
		deepStrictEqual(
			accepted.source?.checks.map((check) => [check.id, check.kind]),
			[
				["n", "numeric-compare"],
				["o", "numeric-compare"],
				["p", "perf-budget"],
				["q", "perf-budget"],
			],
		);
		deepStrictEqual(accepted.source?.checks[0]?.numeric?.tolerance, { relative: 1e-6 }, "no defaults are filled in");
		deepStrictEqual(accepted.source?.checks[1]?.numeric?.tolerance, {
			relative: 1e-6,
			absolute: 1e-9,
			combine: "any",
			nonFinite: "match",
		});
		deepStrictEqual(accepted.source?.checks[2]?.perf, { baseline: "b.json", tolerance: { relative: 0.2 } });
	});
});

describe("numeric-compare through the verify runner", () => {
	it("judges the command's stdout against the reference and records the report", async () => {
		const reference = "tests/reference/stats.json";
		const expected = { mean: 1, grid: [1, 2, 3] };
		const actual = { ...expected, mean: 1.0000001 };
		const root = workspace({
			".pancode/verifiers.yaml": catalog(
				numericCheck("stats", "Grid statistics", printing(actual, "loading grid\n"), {
					reference,
					tolerance: { relative: 1e-6 },
					tags: ["scientific"],
				}),
			),
			[reference]: JSON.stringify(expected),
		});
		const result = await runFirstCheck(root);
		strictEqual(result.kind, "ok", JSON.stringify(result));
		if (result.kind !== "ok") return;
		match(
			result.output,
			/^numeric-compare passed: 2 key\(s\) within tolerance\nrule: relative<=1e-6 must hold; non-finite values fail\n/u,
		);
		match(
			result.output,
			/\nreference: tests\/reference\/stats\.json sha256=[0-9a-f]{12} \(\d+B\)\nactual: sha256=[0-9a-f]{12} \(\d+B\)\n/u,
		);
		const report = result.details?.report as {
			kind: string;
			passed: boolean;
			failedKeys: string[];
			reference?: { source: string; path?: string; sha256: string; bytes: number };
			actual?: { sha256: string; bytes: number };
		};
		strictEqual(report.kind, "numeric-compare");
		strictEqual(report.passed, true);
		strictEqual(result.details?.kind, "numeric-compare");
		strictEqual(result.details?.check, "stats");
		const referenceText = JSON.stringify(expected);
		deepStrictEqual(report.reference, {
			source: "reference 'tests/reference/stats.json'",
			path: "tests/reference/stats.json",
			sha256: createHash("sha256").update(referenceText).digest("hex"),
			bytes: Buffer.byteLength(referenceText),
		});
		const payloadText = JSON.stringify(actual);
		deepStrictEqual(report.actual, {
			sha256: createHash("sha256").update(payloadText).digest("hex"),
			bytes: Buffer.byteLength(payloadText),
		});
		deepStrictEqual(result.details?.judgement, judgement("succeeded", "passed"));
	});

	it("fails before judgement when the command's output overruns the judged-check ceiling", async () => {
		const command = [
			"node",
			"-e",
			`const chunk="1".repeat(1<<20);for(let i=0;i<${Math.ceil(JUDGED_CHECK_MAX_OUTPUT_BYTES / (1 << 20)) + 2};i+=1)process.stdout.write(chunk);`,
		];
		const root = workspace({
			".pancode/verifiers.yaml": catalog(
				numericCheck("flood", "Prints more than the ceiling", command, { timeoutMs: 120_000 }),
			),
			"ref.json": JSON.stringify({ mean: 1 }),
		});
		const result = await runFirstCheck(root);
		strictEqual(result.kind, "error");
		if (result.kind !== "error") return;
		strictEqual(
			result.message,
			`verify: numeric-compare command output exceeded ${JUDGED_CHECK_MAX_OUTPUT_BYTES} bytes before judgement`,
		);
		strictEqual(result.details?.outputCapped, true);
		strictEqual("report" in (result.details ?? {}), false);
		deepStrictEqual(result.details?.judgement, judgement("output-capped", "not-run"));
	});

	it("refuses a reference file over the byte ceiling before reading it and reads one exactly at it", async () => {
		const cap = JUDGED_CHECK_MAX_OUTPUT_BYTES;
		const root = workspace({
			".pancode/verifiers.yaml": catalog(
				numericCheck("over", "Reference past the cap", printing({ mean: 1 }), { reference: "over.json" }),
				numericCheck("at", "Reference at the cap", printing({ mean: 1 }), { reference: "at.json" }),
			),
			"over.json": `{"mean":1}${" ".repeat(cap - 9)}`,
			"at.json": `{"mean":1}${" ".repeat(cap - 10)}`,
		});
		const [at, over] = enterCatalog(root);
		ok(at && over, "expected two checks");
		const refused = await runProjectCheck(over);
		strictEqual(refused.kind, "error");
		if (refused.kind !== "error") return;
		strictEqual(refused.message, `verify: reference 'over.json' exceeds the ${cap}-byte cap (${cap + 1} bytes)`);
		strictEqual("report" in (refused.details ?? {}), false);
		deepStrictEqual(refused.details?.judgement, judgement("succeeded", "not-run"));
		const judged = await runProjectCheck(at);
		strictEqual(judged.kind, "ok", JSON.stringify(judged));
		const report = judged.details?.report as { reference?: { bytes: number } };
		strictEqual(report.reference?.bytes, cap);
	});

	it("fails with the report when a key is out of tolerance, and before judgement when the command fails", async () => {
		const root = workspace({
			".pancode/verifiers.yaml": catalog(
				numericCheck("drift", "Drifted statistics", printing({ mean: 1.5 }), { tolerance: { absolute: 0.1 } }),
				numericCheck("crash", "Crashing validator", ["node", "-e", "process.exit(3)"], { tolerance: { absolute: 0.1 } }),
			),
			"ref.json": JSON.stringify({ mean: 1 }),
		});
		const [crash, drift] = enterCatalog(root);
		ok(crash && drift, "expected two checks");
		const drifted = await runProjectCheck(drift);
		strictEqual(drifted.kind, "error");
		if (drifted.kind !== "error") return;
		match(drifted.message, /numeric-compare failed: 1 of 1 key\(s\) out of tolerance \(mean\)/u);
		match(drifted.message, /mean: failed absolute at worst actual=1\.5 expected=1 abs=0\.5/u);
		const report = drifted.details?.report as { passed: boolean; failedKeys: string[] };
		deepStrictEqual(report.failedKeys, ["mean"]);
		deepStrictEqual(drifted.details?.judgement, judgement("succeeded", "failed"));
		const crashed = await runProjectCheck(crash);
		strictEqual(crashed.kind, "error");
		if (crashed.kind !== "error") return;
		match(crashed.message, /numeric-compare command exited with code 3 before judgement/u);
		strictEqual("report" in (crashed.details ?? {}), false);
		deepStrictEqual(crashed.details?.judgement, judgement("failed", "not-run"));
	});

	it("attaches the exit-code judgement to a plain command check", async () => {
		const root = workspace({
			".pancode/verifiers.yaml": catalog(
				{ ...checkDefaults, id: "ok", description: "Exits 0", command: ["node", "-e", "0"] },
				{ ...checkDefaults, id: "bad", description: "Exits 4", command: ["node", "-e", "process.exit(4)"] },
			),
		});
		const [bad, good] = enterCatalog(root);
		ok(bad && good, "expected two checks");
		const passed = await runProjectCheck(good);
		strictEqual(passed.kind, "ok");
		deepStrictEqual(passed.details?.judgement, judgement("succeeded", "exit-code"));
		const failed = await runProjectCheck(bad);
		strictEqual(failed.kind, "error");
		deepStrictEqual(failed.details?.judgement, judgement("failed", "exit-code"));
	});
});

describe("a sweep check judges one run per call", () => {
	it("appends the named run directory to the argv, judges that run, and refuses bare, escaping and per-run-incapable uses", async () => {
		const reading = [
			"node",
			"-e",
			"process.stdout.write(require('fs').readFileSync(process.argv[1] + '/m.json', 'utf8'))",
		];
		const check = {
			id: "sweep-err",
			description: "Error of one run",
			kind: "numeric-compare",
			command: reading,
			reference: "zero.json",
			tolerance: { absolute: 0.01 },
			runs: "sweeps/s/runs",
			cwd: ".",
			timeoutMs: 30_000,
			tags: [],
		};
		const root = workspace({
			".pancode/verifiers.yaml": catalog(check),
			"zero.json": JSON.stringify({ err: 0 }),
			"sweeps/s/runs/0/m.json": JSON.stringify({ err: 0.001 }),
			"sweeps/s/runs/1/m.json": JSON.stringify({ err: 0.5 }),
		});
		process.chdir(root);
		const run = resolveVerifyCall(root, { check: "sweep-err/1" });
		deepStrictEqual(verifyResolutionArgv(run, { check: "sweep-err/1" }, root), [...reading, "sweeps/s/runs/1"]);
		strictEqual(resolveVerifyCall(root, { check: "sweep-err" }).kind, "unresolved");
		strictEqual(resolveVerifyCall(root, { check: "sweep-err/.." }).kind, "unresolved");
		strictEqual(resolveVerifyCall(root, { check: "sweep-err/2" }).kind, "unresolved");
		const passed = await verifyTool.run({ check: "sweep-err/0" });
		strictEqual(passed.details?.run, "sweeps/s/runs/0");
		strictEqual((passed.details?.report as { passed: boolean }).passed, true);
		const failed = await verifyTool.run({ check: "sweep-err/1" });
		strictEqual((failed.details?.report as { passed: boolean }).passed, false);
		const { reference: _reference, tolerance: _tolerance, ...base } = check;
		const zeroDigest = createHash("sha256")
			.update(JSON.stringify({ err: 0 }))
			.digest("hex");
		for (const fields of [
			{ kind: "perf-budget", budget: { wallTimeMs: 1000 } },
			{
				kind: "reproduce",
				inputs: [{ path: "zero.json", sha256: zeroDigest }],
				compare: "twice",
				tolerance: { absolute: 0.01 },
			},
			{ kind: "browser", url: "http://127.0.0.1:5173/" },
		]) {
			const parsed = parseProjectVerifierCatalogText(catalog({ ...base, ...fields }), root);
			ok(!parsed.ok && parsed.reason.endsWith(`kind '${fields.kind}' does not accept runs`), JSON.stringify(parsed));
		}
	});
});

describe("package-script checks through the verify tool", () => {
	it("carries the exit-code judgement on every package script it runs and none on a refusal", async () => {
		const root = workspace({
			"package.json": JSON.stringify({ scripts: { test: "node -e 0", lint: "exit 4", start: "node -e 0" } }),
		});
		process.chdir(root);
		const passed = await verifyTool.run({ check: "test" });
		strictEqual(passed.kind, "ok", JSON.stringify(passed));
		strictEqual(passed.details?.exitCode, 0);
		deepStrictEqual(passed.details?.argv, ["npm", "run", "test"]);
		deepStrictEqual(passed.details?.source, { kind: "package.json", path: join(root, "package.json") });
		deepStrictEqual(passed.details?.judgement, judgement("succeeded", "exit-code"));
		const failed = await verifyTool.run({ check: "lint" });
		strictEqual(failed.kind, "error");
		ok(typeof failed.details?.exitCode === "number" && failed.details.exitCode !== 0);
		deepStrictEqual(failed.details?.judgement, judgement("failed", "exit-code"));
		// A script outside the verification family and a missing script are
		// refused before anything runs, so there is no execution to judge.
		for (const check of ["start", "test:missing"]) {
			const refused = await verifyTool.run({ check });
			strictEqual(refused.kind, "error", check);
			strictEqual("judgement" in (refused.details ?? {}), false, check);
			strictEqual("exitCode" in (refused.details ?? {}), false, check);
		}
	});

	it("maps a package manager's own invocation of a declared script to that check", () => {
		const root = workspace({
			"package.json": JSON.stringify({ scripts: { test: "node --test", lint: "exit 0", start: "node -e 0" } }),
		});
		process.chdir(root);
		for (const [check, id] of [
			["npm test", "test"],
			["npm run test", "test"],
			["pnpm test", "test"],
			["yarn run lint", "lint"],
			["bun run test", "test"],
		]) {
			const resolution = resolveVerifyCall(root, { check });
			ok(resolution.kind === "package" && resolution.check.id === id, `${check}: ${JSON.stringify(resolution)}`);
		}
		// Not a declared check's own invocation: bun's test runner, a script outside the family, extra arguments.
		for (const check of ["bun test", "npm start", "npm test -- --watch"]) {
			strictEqual(resolveVerifyCall(root, { check }).kind, "unresolved", check);
		}
	});
});

describe("numeric-compare under host verification", () => {
	it("judges every parsed field through both ordinary and host verification", async () => {
		for (const measurement of [1, 999]) {
			const output = JSON.stringify({ ["__proto__"]: measurement });
			const argv = [process.execPath, "-e", `process.stdout.write(${JSON.stringify(output)})`];
			const root = workspace({
				"ref.json": JSON.stringify({ ["__proto__"]: 1 }),
				".pancode/verifiers.yaml": catalog(numericCheck("measurement", "Preserve every measurement", argv)),
			});
			const ordinary = await runFirstCheck(root);
			strictEqual(ordinary.kind, measurement === 1 ? "ok" : "error");
			const host = await runHostNumeric(root, `measurement-${measurement}`, "measurement", argv);
			strictEqual(host?.status, measurement === 1 ? "verified" : "rejected");
			const report = host?.checks[0]?.report;
			ok(report?.kind === "numeric-compare");
			strictEqual(report.keys.length, 1);
			// Ordinary verify labels the reference by its catalog path and host
			// verification by its sealed absolute path, so the provenance differs
			// while the verdict must not; the digests name the same bytes.
			deepStrictEqual(verdictOf(report), verdictOf(ordinary.details?.report));
			const ordinaryReport = ordinary.details?.report as { reference?: { path?: string; sha256: string } };
			strictEqual(ordinaryReport.reference?.path, "ref.json");
			strictEqual(report.reference?.sha256, ordinaryReport.reference?.sha256);
			strictEqual(report.reference?.path, join(root, "ref.json"), "host verification labels the sealed path");
		}
	});

	for (const stdout of ["", '{"value":1}\n']) {
		it(`agrees with ordinary verify when stdout is ${stdout === "" ? "empty" : "valid"} and stderr contains diagnostic JSON`, async () => {
			const diagnostic = '{"value":1}\n';
			const argv = [
				process.execPath,
				"-e",
				`process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(diagnostic)});`,
			];
			const root = workspace({
				"ref.json": '{"value":1}',
				".pancode/verifiers.yaml": catalog(numericCheck("value", "Measurement with diagnostics", argv)),
			});
			const ordinary = await runFirstCheck(root);
			strictEqual(ordinary.kind, stdout === "" ? "error" : "ok");
			const host = await runHostNumeric(root, "diagnostic-json", "value", argv);
			strictEqual(host?.status, stdout === "" ? "rejected" : "verified");
			const result = host?.checks[0];
			strictEqual(result?.exitCode, stdout === "" ? 1 : 0);
			if (stdout === "") match(result?.outputTail ?? "", /command output.*not valid JSON/u);
			// Same verdict; the reference labels differ between the two paths.
			else deepStrictEqual(verdictOf(result?.report), verdictOf(ordinary.details?.report));
			ok(result?.artifactPath);
			ok(readFileSync(result.artifactPath, "utf8").includes(diagnostic), "stderr remains in the diagnostic artifact");
		});
	}

	it("seals the report on the check and turns a failed judgement into a rejection", async () => {
		const root = workspace({ "ref.json": JSON.stringify({ energy: [1, 2] }) });
		const stateDir = join(root, "state");
		mkdirSync(stateDir, { recursive: true });
		const referenceSha256 = judgedFileSha256(readJudgedFile(join(root, "ref.json")));
		const energy = (runId: string, values: number[], fields: Partial<SealedNumeric> = {}) =>
			runHostNumeric(root, runId, "energy", printing({ energy: values }), {
				tolerance: { absolute: 0.01 },
				referenceSha256,
				...fields,
			});
		const passing = await energy("run-pass", [1, 2.005]);
		strictEqual(passing?.status, "verified");
		const passedCheck = passing?.checks[0];
		strictEqual(passedCheck?.exitCode, 0);
		strictEqual(passedCheck?.report?.kind, "numeric-compare");
		strictEqual(passedCheck?.report?.passed, true);
		const failing = await energy("run-fail", [1, 2.5]);
		strictEqual(failing?.status, "rejected");
		const failedCheck = failing?.checks[0];
		strictEqual(failedCheck?.exitCode, 1);
		strictEqual(failedCheck?.report?.passed, false);
		match(failedCheck?.outputTail ?? "", /^numeric-compare failed/u);
		const missing = await energy("run-missing", [1, 2], { reference: join(root, "absent.json"), referenceSha256: null });
		strictEqual(missing?.status, "rejected");
		match(missing?.checks[0]?.outputTail ?? "", /reference .* cannot be read/u);
	});

	it("fails a check whose command rewrites the reference it is judged against, on both paths", async () => {
		const original = JSON.stringify({ energy: 1 });
		const forged = JSON.stringify({ energy: 9 });
		const rewriting = (reference: string) => [
			"node",
			"-e",
			`require("node:fs").writeFileSync(${JSON.stringify(reference)}, ${JSON.stringify(forged)});process.stdout.write(${JSON.stringify(forged)})`,
		];
		const root = workspace({
			"ref.json": original,
			".pancode/verifiers.yaml": catalog(
				numericCheck("energy", "Energy", rewriting("ref.json"), {
					tolerance: { absolute: 0.01 },
					tags: ["scientific"],
				}),
			),
		});
		const reference = join(root, "ref.json");
		const sealed = createHash("sha256").update(original).digest("hex");
		const host = await runHostNumeric(root, "run-forged", "energy", rewriting(reference), {
			reference,
			tolerance: { absolute: 0.01 },
			referenceSha256: sealed,
		});
		strictEqual(host?.status, "rejected");
		strictEqual(host?.checks[0]?.report, undefined);
		const forgedDigest = createHash("sha256").update(forged).digest("hex");
		strictEqual(
			host?.checks[0]?.outputTail,
			`numeric-compare: reference '${reference}' changed since admission (${sealed}→${forgedDigest})`,
		);
		writeFileSync(reference, original);
		const ordinary = await runFirstCheck(root);
		strictEqual(ordinary.kind, "error");
		if (ordinary.kind === "error") {
			strictEqual(
				ordinary.message,
				`verify: numeric-compare reference 'ref.json' changed while the check ran (${sealed}→${forgedDigest})`,
			);
		}
	});

	it("records declared inputs, probes and the untracked count, and fails a run that changes an input, on both paths", async () => {
		const touching = ["node", "-e", `require("node:fs").appendFileSync("data.csv", "2");process.stdout.write('{"e":1}')`];
		const declared = (id: string, command: string[]) =>
			numericCheck(id, "E", command, {
				inputs: ["data.csv"],
				provenance: [["node", "--version"]],
				tags: ["scientific"],
			});
		const root = workspace({
			".gitignore": "state/\n",
			"ref.json": '{"e":1}',
			"data.csv": "1\n",
			".pancode/verifiers.yaml": catalog(declared("e", printing({ e: 1 })), declared("touch", touching)),
		});
		const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
		git("init", "-q");
		git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
		const inputRecord = { path: "data.csv", sha256: createHash("sha256").update("1\n").digest("hex"), sizeBytes: 2 };
		const [plain, touch] = enterCatalog(root);
		ok(plain && touch, "expected two checks");
		const ordinary = await runProjectCheck(plain);
		strictEqual(ordinary.kind, "ok");
		const details = ordinary.details as { report: { provenance: unknown }; checkout: { untracked: number } };
		strictEqual(details.checkout.untracked, 4);
		const provenance = details.report.provenance as { inputs: unknown[]; probes: Array<Record<string, unknown>> };
		deepStrictEqual(provenance.inputs, [inputRecord]);
		strictEqual(provenance.probes[0]?.exitCode, 0);
		match(String(provenance.probes[0]?.version), /^v\d+\./u);
		const run = (argv: string[]) =>
			runHostNumeric(root, "run-inputs", "e", argv, {
				inputs: [join(root, "data.csv")],
				provenance: [["node", "--version"]],
			});
		const host = await run(printing({ e: 1 }));
		strictEqual(host?.status, "verified");
		strictEqual(host?.checks[0]?.tree?.untracked, 4);
		const report = host?.checks[0]?.report;
		deepStrictEqual(report?.kind === "numeric-compare" ? report.provenance?.inputs : undefined, [
			{ ...inputRecord, path: join(root, "data.csv") },
		]);
		const touched = await run(touching);
		strictEqual(touched?.status, "rejected");
		const after = createHash("sha256").update("1\n2").digest("hex");
		strictEqual(
			touched?.checks[0]?.outputTail,
			`numeric-compare: input '${join(root, "data.csv")}' changed while the check ran (${inputRecord.sha256}→${after})`,
		);
		writeFileSync(join(root, "data.csv"), "1\n");
		const ordinaryTouched = await runProjectCheck(touch);
		strictEqual(
			ordinaryTouched.kind === "error" ? ordinaryTouched.message : "",
			`verify: numeric-compare input 'data.csv' changed while the check ran (${inputRecord.sha256}→${after})`,
		);
	});

	it("runs a repeated check with its seed, records the failed runs and spread, and says when one run checks no determinism", async () => {
		const drifting = [
			"node",
			"-e",
			`const fs=require("node:fs");const n=fs.existsSync("count.txt")?Number(fs.readFileSync("count.txt","utf8"))+1:1;fs.writeFileSync("count.txt",String(n));process.stdout.write(JSON.stringify({x:Number(process.env.RUN_SEED)+(n-1)*0.1,y:[1,2]}))`,
		];
		const declared = (id: string, extra: Record<string, unknown>) =>
			numericCheck(id, "X", drifting, {
				tolerance: { absolute: 0.15 },
				seed: { env: "RUN_SEED", value: 42 },
				tags: ["scientific"],
				...extra,
			});
		const root = workspace({
			"ref.json": '{"x":42,"y":[1,2]}',
			".pancode/verifiers.yaml": catalog(declared("thrice", { repeat: 3 }), declared("once", {})),
		});
		const repeatLine = /^repeat: n=3, run\(s\) 3 failed; max spread across runs: x=0\.2, y=0$/mu;
		const expectRepeat = (repeat: { runs: number; failedRuns: number[]; spread: unknown[] } | undefined) => {
			strictEqual(repeat?.runs, 3);
			deepStrictEqual(repeat?.failedRuns, [3]);
			const [x, y] = repeat?.spread as Array<{ key: string; spread: number }>;
			strictEqual(x?.key, "x");
			ok(Math.abs((x?.spread ?? 0) - 0.2) < 1e-9);
			deepStrictEqual(y, { key: "y", spread: 0 });
		};
		const [once, thrice] = enterCatalog(root);
		ok(once && thrice, "expected two checks");
		deepStrictEqual([thrice.numeric?.seed, thrice.numeric?.repeat], [{ env: "RUN_SEED", value: "42" }, 3]);
		const repeated = await runProjectCheck(thrice);
		strictEqual(repeated.kind, "error");
		match(repeated.kind === "error" ? repeated.message : "", repeatLine);
		expectRepeat((repeated.details as { report: { repeat: never } }).report.repeat);
		rmSync(join(root, "count.txt"));
		const single = await runProjectCheck(once);
		strictEqual(single.kind, "ok");
		match(single.kind === "ok" ? single.output : "", /^repeat: n=1, determinism not checked$/mu);
		rmSync(join(root, "count.txt"));
		const host = await runHostNumeric(root, "run-repeat", "thrice", drifting, {
			tolerance: { absolute: 0.15 },
			seed: { env: "RUN_SEED", value: "42" },
			repeat: 3,
		});
		strictEqual(host?.status, "rejected");
		match(host?.checks[0]?.outputTail ?? "", repeatLine);
		const report = host?.checks[0]?.report;
		expectRepeat(report?.kind === "numeric-compare" ? report.repeat : undefined);
	});
});

describe("browser verify under a sandboxed worker (item 243)", () => {
	it("refuses browser-kind verify inside a sandboxed worker", async () => {
		const root = workspace({
			".pancode/verifiers.yaml": catalog({
				...checkDefaults,
				id: "ui",
				description: "UI check",
				kind: "browser",
				command: [process.execPath, "-e", "0"],
				url: "http://127.0.0.1:4173/",
				timeoutMs: 10_000,
				tags: ["ui"],
			}),
		});
		const [check] = enterCatalog(root);
		ok(check !== undefined && check.kind === "browser");
		configureWorkerProcessSandbox(
			{
				version: 1,
				mode: "required",
				writableRoots: [],
				readOnlyPaths: [],
				gitWritablePaths: [],
				readableRoots: [root],
				network: false,
			},
			true,
		);
		try {
			const res = await runProjectCheck(check, { workspaceRoot: root });
			strictEqual(res.kind, "error");
			match(res.message, /browser checks cannot run inside a sandboxed worker/);
		} finally {
			configureWorkerProcessSandbox(undefined);
		}
	});
});
