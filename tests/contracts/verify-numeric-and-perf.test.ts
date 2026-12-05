// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { sha256Hex } from "../../src/core/hash.js";
import { SAFE_EXEC_DEFAULT_MAX_OUTPUT_BYTES } from "../../src/core/safe-exec.js";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { mainSandboxPolicy } from "../../src/core/sandbox/main-session.js";
import { configureWorkerProcessSandbox } from "../../src/core/sandbox/worker-process.js";
import { pancodeConfigDir, pancodeStateDir } from "../../src/core/xdg.js";
import type { ResolvedVerificationCheck } from "../../src/domains/dispatch/contract.js";
import { runHostVerification } from "../../src/domains/dispatch/host-verification.js";
import { effectiveScratchRoots } from "../../src/lib/scratch-roots/scratch-roots.js";
import { currentProcessLease } from "../../src/tools/process-lease.js";
import { loadProjectVerifierCatalog, parseProjectVerifierCatalogText } from "../../src/tools/verify/catalog.js";
import { verifyTool } from "../../src/tools/verify/index.js";
import type { NumericPayload, NumericTolerance } from "../../src/tools/verify/numeric.js";
import {
	compareNumeric,
	describeNumericRule,
	extractNumericPayloadText,
	MAX_ULP_TOLERANCE,
	normalizeNumericTolerance,
	parseNumericPayload,
	renderNumericReport,
	ulpDistance,
} from "../../src/tools/verify/numeric.js";
import type { PerfEnvironment } from "../../src/tools/verify/perf.js";
import {
	capturePerfEnvironment,
	comparePerfEnvironments,
	evaluatePerfBudget,
	parsePerfBaseline,
	renderPerfBaseline,
} from "../../src/tools/verify/perf.js";
import type { DeclaredReproduce, ReproduceConditions } from "../../src/tools/verify/reproduce.js";
import { judgeReproduce, parseReproducePayload } from "../../src/tools/verify/reproduce.js";
import { runReproduce } from "../../src/tools/verify/reproduce-run.js";
import { resolveVerifyCall, verifyResolutionArgv } from "../../src/tools/verify/resolve.js";
import {
	JUDGED_CHECK_MAX_OUTPUT_BYTES,
	judgedFileSha256,
	judgePerfTexts,
	readJudgedFile,
	recordPerfBaseline,
	runProjectCheck,
} from "../../src/tools/verify/scripts.js";
import { isolateNpmCache } from "../harness/npm-scratch.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

function workspaceFixture(prefix: string) {
	const roots: string[] = [];
	const originalCwd = process.cwd();
	afterEach(() => {
		process.chdir(originalCwd);
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});
	return (files: Record<string, string> = {}): string => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), `pancode-verify-${prefix}-`)));
		roots.push(root);
		for (const [relative, text] of Object.entries(files)) {
			mkdirSync(join(root, relative, ".."), { recursive: true });
			writeFileSync(join(root, relative), text, "utf8");
		}
		return root;
	};
}

function catalog(...checks: Record<string, unknown>[]): string {
	return JSON.stringify({ version: 2, checks });
}

describe("numeric", () => {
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

	const workspace = workspaceFixture("numeric");
	afterEach(() => {
		isolatedEnv?.restore();
		isolatedEnv = null;
	});

	/** A node one-liner that prints the payload on stdout, as a catalog argv vector. */
	function printing(payload: Record<string, unknown>, stderr?: string): string[] {
		const script = `${stderr === undefined ? "" : `process.stderr.write(${JSON.stringify(stderr)});`}process.stdout.write(JSON.stringify(${JSON.stringify(payload)}))`;
		return ["node", "-e", script];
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
				catalog({
					id: "unit",
					description: "Unit tests",
					command: ["node", "--test"],
					cwd: ".",
					timeoutMs: 1000,
					tags: [],
				}),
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
			const touching = [
				"node",
				"-e",
				`require("node:fs").appendFileSync("data.csv", "2");process.stdout.write('{"e":1}')`,
			];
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
});

describe("numeric boundaries", () => {
	/**
	 * Boundary fixtures for the numeric-compare judgement. Pure: no files, no
	 * processes. Each fixture names the case a scientific validator actually hits
	 * (a zero reference, an overflowed measurement, a ragged array) and the exact
	 * verdict the declared rule produces for it.
	 */

	function key(report: ReturnType<typeof compareNumeric>, name = "v") {
		const entry = report.keys.find((candidate) => candidate.key === name);
		if (entry === undefined) throw new Error(`no key ${name} in report`);
		return entry;
	}

	describe("numeric-compare combination rule", () => {
		const tolerance: NumericTolerance = { relative: 1e-3, absolute: 1e-6 };
		const fixtures: Array<{ label: string; actual: number; expected: number; all: boolean; any: boolean }> = [
			{ label: "both bounds hold", actual: 1.0000001, expected: 1, all: true, any: true },
			{ label: "relative holds, absolute violated", actual: 1000.5, expected: 1000, all: false, any: true },
			{ label: "absolute holds, relative violated", actual: 1e-9 + 5e-7, expected: 1e-9, all: false, any: true },
			{ label: "neither bound holds", actual: 2, expected: 1, all: false, any: false },
			{ label: "exact equality", actual: 3.5, expected: 3.5, all: true, any: true },
			{ label: "exactly at the absolute bound", actual: 1e-6, expected: 0, all: false, any: true },
		];
		for (const fixture of fixtures) {
			it(`judges ${fixture.label} under all and any`, () => {
				const all = compareNumeric({ v: fixture.actual }, { v: fixture.expected }, tolerance);
				strictEqual(all.passed, fixture.all, `all: ${fixture.label}`);
				strictEqual(all.combine, "all");
				const any = compareNumeric({ v: fixture.actual }, { v: fixture.expected }, { ...tolerance, combine: "any" });
				strictEqual(any.passed, fixture.any, `any: ${fixture.label}`);
				strictEqual(any.combine, "any");
				// The per-bound facts are identical under both rules; only the verdict differs.
				deepStrictEqual(key(any).held, key(all).held);
				deepStrictEqual(key(any).violated, key(all).violated);
				deepStrictEqual(key(all).failed, fixture.all ? [] : key(all).violated);
				deepStrictEqual(key(any).failed, fixture.any ? [] : key(any).violated);
			});
		}

		it("names the element that needed combine any as the worst, not the clean element that deviated most", () => {
			// Element 0 passes only by absolute (its relative deviation is 5e5);
			// element 1 passes both bounds yet has the larger absolute deviation.
			const actual: NumericPayload = { v: [1e-9 + 5e-4, 1000.0009] };
			const expected: NumericPayload = { v: [1e-9, 1000] };
			const any = compareNumeric(actual, expected, { relative: 1e-3, absolute: 1e-3, combine: "any" });
			strictEqual(any.passed, true);
			strictEqual(key(any).worst?.index, 0);
			deepStrictEqual(key(any).held, ["absolute"]);
			deepStrictEqual(key(any).violated, ["relative"]);
			strictEqual(
				key(any).detail,
				"v: within tolerance by absolute (relative violated), worst[0] actual=0.000500001 expected=1e-9 abs=0.0005 rel=500000 ulp=Infinity",
			);
			const all = compareNumeric(actual, expected, { relative: 1e-3, absolute: 1e-3 });
			strictEqual(all.passed, false);
			strictEqual(key(all).worst?.index, 0);
			deepStrictEqual(key(all).failed, ["relative"]);
			// A failing element outranks a passing one with a violated bound, whatever their absolute deviations.
			const failing = compareNumeric(
				{ v: [1e-9 + 5e-4, 5] },
				{ v: [1e-9, 1] },
				{ relative: 1e-3, absolute: 1e-3, combine: "any" },
			);
			strictEqual(failing.passed, false);
			strictEqual(key(failing).worst?.index, 1);
			deepStrictEqual(key(failing).failed, ["relative", "absolute"]);
			// Inside the passing-with-violations tier the larger absolute deviation is the worst.
			const tier = compareNumeric(
				{ v: [1e-9 + 5e-4, 1e-9 + 9e-4] },
				{ v: [1e-9, 1e-9] },
				{ relative: 1e-3, absolute: 1e-3, combine: "any" },
			);
			strictEqual(tier.passed, true);
			strictEqual(key(tier).worst?.index, 1);
			deepStrictEqual(key(tier).violated, ["relative"]);
		});

		it("judges a key with a tolerance.keys entry by that entry alone and fails an entry the reference lacks", () => {
			const tolerance = normalizeNumericTolerance({
				relative: 1e-6,
				absolute: 1e-6,
				combine: "any",
				keys: { residual: { relative: 1e-2 } },
			});
			ok(!(tolerance instanceof Error));
			const reference = { energy: -76.0, residual: 1e-12 };
			const drifted = compareNumeric({ energy: -76.0000001, residual: 1e-9 }, reference, tolerance);
			strictEqual(drifted.passed, false, "one check-level rule waved the residual through");
			deepStrictEqual(drifted.failedKeys, ["residual"]);
			deepStrictEqual(key(drifted, "residual").failed, ["relative"]);
			deepStrictEqual(key(drifted, "energy").held, ["relative", "absolute"]);
			strictEqual(
				drifted.rule,
				'any of relative<=1e-6, absolute<=1e-6 may hold; key "residual": relative<=0.01 must hold; non-finite values fail',
			);
			strictEqual(compareNumeric({ energy: -76.0000001, residual: 1.001e-12 }, reference, tolerance).passed, true);
			const typo = compareNumeric(reference, reference, { absolute: 0, keys: { residal: { relative: 1 } } });
			deepStrictEqual(typo.failedKeys, ["residal"]);
			deepStrictEqual(key(typo, "residal").failed, ["missing-reference"]);
		});

		it("states the effective rule in words for one, two, and three bounds", () => {
			strictEqual(describeNumericRule({ relative: 1e-6 }), "relative<=1e-6 must hold; non-finite values fail");
			strictEqual(
				describeNumericRule({ relative: 1e-6, absolute: 1e-9 }),
				"all of relative<=1e-6, absolute<=1e-9 must hold; non-finite values fail",
			);
			strictEqual(
				describeNumericRule({ relative: 1e-6, absolute: 1e-9, ulp: 4, combine: "any", nonFinite: "match" }),
				"any of relative<=1e-6, absolute<=1e-9, ulp<=4 may hold; NaN matches NaN and same-signed infinities match",
			);
			const report = compareNumeric({ v: 1 }, { v: 1 }, { ulp: 0 });
			match(
				renderNumericReport(report),
				/^numeric-compare passed: 1 key\(s\) within tolerance\nrule: ulp<=0 must hold; non-finite values fail\ntolerance: \{"ulp":0\}\n- v: within tolerance/u,
			);
		});

		it("prints every digit of an integer and drops only trailing fraction zeros in the detail line", () => {
			const spellings: Array<[number, string]> = [
				[500000, "500000"],
				[1000, "1000"],
				[0.5, "0.5"],
				[1.5e-9, "1.5e-9"],
				[1e6, "1e+6"],
				[123456789, "1.23457e+8"],
			];
			for (const [value, text] of spellings) {
				const report = compareNumeric({ v: value }, { v: value }, { absolute: 0 });
				strictEqual(key(report).detail, `v: within tolerance, worst actual=${text} expected=${text} abs=0 rel=0 ulp=0`);
			}
		});

		it("does not fill defaults into the declared tolerance", () => {
			deepStrictEqual(normalizeNumericTolerance({ absolute: 1 }), { absolute: 1 });
			deepStrictEqual(normalizeNumericTolerance({ absolute: 1, combine: "all", nonFinite: "fail" }), {
				absolute: 1,
				combine: "all",
				nonFinite: "fail",
			});
			const report = compareNumeric({ v: 1 }, { v: 1 }, { absolute: 1 });
			deepStrictEqual(report.tolerance, { absolute: 1 });
			strictEqual(report.combine, "all");
			strictEqual(report.nonFinite, "fail");
		});

		it("names the field and the rule for every rejected tolerance", () => {
			const cases: Array<[unknown, string]> = [
				[{ absolute: 1, combine: "either" }, "tolerance.combine must be all or any"],
				[{ absolute: 1, combine: true }, "tolerance.combine must be all or any"],
				[{ absolute: 1, nonFinite: "ignore" }, "tolerance.nonFinite must be fail or match"],
				[{ absolute: 1, nonFinite: null }, "tolerance.nonFinite must be fail or match"],
				[{ combine: "any" }, "tolerance must name at least one of relative, absolute, or ulp"],
				[{ absolute: 1, epsilon: 1 }, "tolerance has unknown field(s): epsilon"],
				[{ relative: Number.POSITIVE_INFINITY }, "tolerance.relative must be a finite non-negative number"],
				[{ absolute: -1 }, "tolerance.absolute must be a finite non-negative number"],
				[{ ulp: 2.5 }, "tolerance.ulp must be a non-negative integer"],
				[{ ulp: Number.POSITIVE_INFINITY }, "tolerance.ulp must be a non-negative integer"],
				[{ ulp: Number.MAX_SAFE_INTEGER + 1 }, "tolerance.ulp must not exceed 9007199254740991 (Number.MAX_SAFE_INTEGER)"],
				[{ ulp: 2 ** 62 }, "tolerance.ulp must not exceed 9007199254740991 (Number.MAX_SAFE_INTEGER)"],
				[[], "tolerance must be an object with relative, absolute, or ulp"],
				[{ absolute: 1, keys: [] }, "tolerance.keys must be an object of key -> tolerance"],
				[{ absolute: 1, keys: { r: 1 } }, "tolerance.keys.r must be an object with relative, absolute, or ulp"],
				[
					{ absolute: 1, keys: { r: { combine: "any" } } },
					"tolerance.keys.r must name at least one of relative, absolute, or ulp",
				],
				[
					{ absolute: 1, keys: { r: { relative: 1, nonFinite: "match" } } },
					"tolerance.keys.r has unknown field(s): nonFinite",
				],
			];
			for (const [value, message] of cases) {
				const result = normalizeNumericTolerance(value);
				ok(result instanceof Error, JSON.stringify(value));
				strictEqual(result.message, message);
			}
			deepStrictEqual(normalizeNumericTolerance({ ulp: Number.MAX_SAFE_INTEGER }), { ulp: MAX_ULP_TOLERANCE });
		});

		it("judges every admissible ulp bound exactly at the edge of the safe-integer range", () => {
			// 4 - 2^-51 is the last double below 4; from 1 it is exactly 2^53 - 1
			// doubles away, and 4 itself is 2^53 away, past the range ulpDistance
			// can count. With the bound capped at MAX_SAFE_INTEGER the Infinity
			// sentinel fails a key only when the true distance does; the bound
			// 2^62 that would have failed 2^60 against 1 spuriously is refused
			// at normalization instead of judged.
			const edge = 4 - 2 ** -51;
			strictEqual(ulpDistance(edge, 1), Number.MAX_SAFE_INTEGER);
			strictEqual(ulpDistance(4, 1), Number.POSITIVE_INFINITY);
			const within = compareNumeric({ v: edge }, { v: 1 }, { ulp: MAX_ULP_TOLERANCE });
			strictEqual(within.passed, true);
			strictEqual(key(within).worst?.ulp, Number.MAX_SAFE_INTEGER);
			const beyond = compareNumeric({ v: 4 }, { v: 1 }, { ulp: MAX_ULP_TOLERANCE });
			strictEqual(beyond.passed, false);
			deepStrictEqual(key(beyond).failed, ["ulp"]);
			strictEqual(key(beyond).worst?.ulp, "Infinity");
			ok(normalizeNumericTolerance({ ulp: 2 ** 62 }) instanceof Error);
		});
	});

	describe("numeric-compare report serialization", () => {
		it("survives a JSON round trip with every non-finite value named and null kept for undefined", () => {
			const actual: NumericPayload = {
				nan: Number.NaN,
				inf: Number.POSITIVE_INFINITY,
				overflow: -Number.MAX_VALUE / 2,
				quotient: Number.MAX_VALUE,
				far: 4,
				zero: 1e-12,
				plain: 1.5,
			};
			const expected: NumericPayload = {
				nan: Number.NaN,
				inf: Number.NEGATIVE_INFINITY,
				overflow: Number.MAX_VALUE,
				quotient: Number.MIN_VALUE,
				far: 1,
				zero: 0,
				plain: 1,
			};
			const report = compareNumeric(actual, expected, { relative: 1, absolute: 1, nonFinite: "match" });
			const wire = JSON.parse(JSON.stringify(report)) as typeof report;
			deepStrictEqual(wire, report, "the report is its own wire format");
			deepStrictEqual(key(wire, "nan").worst, {
				actual: "NaN",
				expected: "NaN",
				absolute: 0,
				relative: 0,
				ulp: 0,
				nonFinite: "matched",
			});
			deepStrictEqual(key(wire, "inf").worst, {
				actual: "Infinity",
				expected: "-Infinity",
				absolute: "Infinity",
				relative: null,
				ulp: null,
				nonFinite: "mismatched",
			});
			const overflow = key(wire, "overflow").worst;
			strictEqual(overflow?.absolute, "Infinity", "a finite difference that overflows is named, not nulled");
			strictEqual(overflow?.relative, 1.5);
			strictEqual(overflow?.ulp, "Infinity");
			const quotient = key(wire, "quotient").worst;
			strictEqual(quotient?.absolute, Number.MAX_VALUE);
			strictEqual(quotient?.relative, "Infinity", "an overflowing quotient is named, not nulled");
			strictEqual(key(wire, "far").worst?.ulp, "Infinity", "a distance past the safe-integer range is named, not nulled");
			const zero = key(wire, "zero").worst;
			strictEqual(zero?.relative, null, "null still means undefined: the reference is zero");
			strictEqual(zero?.absolute, 1e-12);
			deepStrictEqual(key(wire, "plain").worst, {
				actual: 1.5,
				expected: 1,
				absolute: 0.5,
				relative: 0.5,
				ulp: 2251799813685248,
			});
			deepStrictEqual(wire.failedKeys, ["far", "inf", "overflow", "quotient", "zero"]);
		});
	});

	describe("numeric-compare zero references", () => {
		it("passes an exact zero under every bound and reports relative as undefined otherwise", () => {
			const exact = compareNumeric({ v: 0 }, { v: 0 }, { relative: 0, absolute: 0, ulp: 0 });
			strictEqual(exact.passed, true);
			strictEqual(key(exact).worst?.relative, 0);
			const drift = compareNumeric({ v: 1e-12 }, { v: 0 }, { relative: 1e-3 });
			strictEqual(drift.passed, false);
			strictEqual(key(drift).worst?.relative, null);
			deepStrictEqual(key(drift).failed, ["relative"]);
			// The bit distance from zero to 1e-12 exceeds the safe-integer range, so ulp reads Infinity.
			match(key(drift).detail, /rel=undefined ulp=Infinity; relative undefined: reference is zero$/u);
		});

		it("passes a zero reference under combine any with an absolute bound and fails under all with only relative", () => {
			const any = compareNumeric({ v: 1e-12 }, { v: 0 }, { relative: 1e-3, absolute: 1e-9, combine: "any" });
			strictEqual(any.passed, true);
			deepStrictEqual(key(any).held, ["absolute"]);
			deepStrictEqual(key(any).violated, ["relative"]);
			match(
				key(any).detail,
				/^v: within tolerance by absolute \(relative violated\), worst .*; relative undefined: reference is zero$/u,
			);
			const all = compareNumeric({ v: 1e-12 }, { v: 0 }, { relative: 1e-3, absolute: 1e-9 });
			strictEqual(all.passed, false);
			deepStrictEqual(key(all).failed, ["relative"]);
			const relativeOnly = compareNumeric({ v: 1e-12 }, { v: 0 }, { relative: 1e-3, combine: "any" });
			strictEqual(relativeOnly.passed, false, "any over a single undefined relative bound has nothing to hold");
			deepStrictEqual(key(relativeOnly).failed, ["relative"]);
		});

		it("keeps a zero actual against a nonzero reference on the ordinary relative path", () => {
			const report = compareNumeric({ v: 0 }, { v: 2 }, { relative: 1 });
			strictEqual(report.passed, true);
			strictEqual(key(report).worst?.relative, 1);
			strictEqual(compareNumeric({ v: 0 }, { v: 2 }, { relative: 1 - Number.EPSILON }).passed, false);
		});
	});

	describe("numeric-compare non-finite policy", () => {
		const nan = Number.NaN;
		const inf = Number.POSITIVE_INFINITY;
		const ninf = Number.NEGATIVE_INFINITY;
		const pairings: Array<[string, number, number, boolean]> = [
			["NaN against NaN", nan, nan, true],
			["+Infinity against +Infinity", inf, inf, true],
			["-Infinity against -Infinity", ninf, ninf, true],
			["+Infinity against -Infinity", inf, ninf, false],
			["-Infinity against +Infinity", ninf, inf, false],
			["NaN against +Infinity", nan, inf, false],
			["+Infinity against NaN", inf, nan, false],
			["NaN against a finite value", nan, 1, false],
			["a finite value against NaN", 1, nan, false],
			["+Infinity against a finite value", inf, 1, false],
			["a finite value against -Infinity", 1, ninf, false],
			["+Infinity against MAX_VALUE", inf, Number.MAX_VALUE, false],
		];
		// Every bound is generous, so a failure here is the policy, never a bound.
		const generous: NumericTolerance = { relative: 1e9, absolute: Number.MAX_VALUE, ulp: Number.MAX_SAFE_INTEGER };
		for (const [label, actual, expected, matches] of pairings) {
			it(`fails ${label} under fail and ${matches ? "matches" : "fails"} it under match`, () => {
				const fail = compareNumeric({ v: actual }, { v: expected }, generous);
				strictEqual(fail.passed, false);
				deepStrictEqual(key(fail).failed, ["not-finite"]);
				strictEqual(key(fail).worst?.nonFinite, "mismatched");
				strictEqual(key(fail).worst?.absolute, "Infinity");
				const policy = compareNumeric({ v: actual }, { v: expected }, { ...generous, nonFinite: "match" });
				strictEqual(policy.passed, matches, label);
				strictEqual(policy.nonFinite, "match");
				if (matches) {
					deepStrictEqual(key(policy).failed, []);
					strictEqual(key(policy).worst?.nonFinite, "matched");
					strictEqual(key(policy).worst?.absolute, 0);
					match(
						key(policy).detail,
						/^v: non-finite values match by policy, worst actual=(NaN|-?Infinity) expected=(NaN|-?Infinity) \(non-finite values match by policy\)$/u,
					);
				} else {
					deepStrictEqual(key(policy).failed, ["not-finite"]);
					strictEqual(key(policy).worst?.nonFinite, "mismatched");
				}
			});
		}

		it("judges a matched non-finite element beside finite elements of the same array", () => {
			const actual: NumericPayload = { v: [1, nan, inf, 2.5] };
			const expected: NumericPayload = { v: [1, nan, inf, 2] };
			const strict = compareNumeric(actual, expected, { absolute: 0.1, nonFinite: "match" });
			strictEqual(strict.passed, false, "the finite element is still out of tolerance");
			strictEqual(key(strict).worst?.index, 3);
			deepStrictEqual(key(strict).failed, ["absolute"]);
			const loose = compareNumeric(actual, expected, { absolute: 1, nonFinite: "match" });
			strictEqual(loose.passed, true);
			strictEqual(key(loose).worst?.index, 3, "the worst finite deviation still names the array position");
			const defaultPolicy = compareNumeric(actual, expected, { absolute: 1 });
			strictEqual(defaultPolicy.passed, false);
			deepStrictEqual(key(defaultPolicy).failed, ["not-finite"]);
			strictEqual(key(defaultPolicy).worst?.index, 1, "the first non-finite element is the worst under fail");
		});

		it("receives an overflowed JSON literal as infinity and never NaN", () => {
			// JSON has no NaN spelling; JSON.parse maps 1e999 to Infinity, so a
			// validator that prints an overflowed measurement reaches the comparator
			// with an infinity and the nonFinite policy decides the verdict.
			const overflow = parseNumericPayload('{"v": 1e999, "w": [-1e999]}', "command output");
			ok(!(overflow instanceof Error));
			strictEqual(overflow.v, Number.POSITIVE_INFINITY);
			deepStrictEqual(overflow.w, [Number.NEGATIVE_INFINITY]);
			const reference = parseNumericPayload('{"v": 1e999, "w": [-1e999]}', "reference");
			ok(!(reference instanceof Error));
			strictEqual(compareNumeric(overflow, reference, { absolute: 0 }).passed, false);
			strictEqual(compareNumeric(overflow, reference, { absolute: 0, nonFinite: "match" }).passed, true);
			const notJson = parseNumericPayload('{"v": NaN}', "command output");
			ok(notJson instanceof Error);
			match(notJson.message, /^command output is not valid JSON: /u);
		});
	});

	describe("numeric-compare shapes and missing values", () => {
		it("refuses to pass empty arrays on both sides and fails an empty array against a filled one", () => {
			const empty = compareNumeric({ v: [] }, { v: [] }, { absolute: 0 });
			strictEqual(empty.passed, false);
			deepStrictEqual(key(empty), {
				key: "v",
				passed: false,
				failed: ["unjudgeable"],
				held: [],
				violated: [],
				detail: "v: unjudgeable, both arrays are empty so nothing was compared",
			});
			strictEqual(
				empty.summary,
				"numeric-compare unjudgeable: v held empty arrays on both sides, so nothing was compared",
			);
			const mixed = compareNumeric({ v: [], w: 2 }, { v: [], w: 1 }, { absolute: 0 });
			strictEqual(mixed.summary, "numeric-compare failed: 1 of 2 key(s) out of tolerance (w); unjudgeable: v");
			const filled = compareNumeric({ v: [] }, { v: [1] }, { absolute: 0 });
			strictEqual(filled.passed, false);
			deepStrictEqual(key(filled).failed, ["length-mismatch"]);
			strictEqual(key(filled).detail, "v: 0 element(s) in the command output but 1 in the reference");
		});

		it("fails a scalar against a one-element array in either direction", () => {
			const scalarVersusArray = compareNumeric({ v: 1 }, { v: [1] }, { absolute: 0 });
			deepStrictEqual(key(scalarVersusArray).failed, ["shape-mismatch"]);
			strictEqual(key(scalarVersusArray).detail, "v: scalar in the command output but array in the reference");
			const arrayVersusScalar = compareNumeric({ v: [1] }, { v: 1 }, { absolute: 0 });
			deepStrictEqual(key(arrayVersusScalar).failed, ["shape-mismatch"]);
			strictEqual(key(arrayVersusScalar).detail, "v: array in the command output but scalar in the reference");
			strictEqual(key(arrayVersusScalar).worst, undefined, "nothing was comparable");
		});

		it("reports one-element arrays without an index and longer arrays with the worst index", () => {
			const single = compareNumeric({ v: [1.5] }, { v: [1] }, { absolute: 0.1 });
			strictEqual(key(single).worst?.index, undefined);
			match(key(single).detail, /^v: failed absolute at worst actual=1\.5 expected=1 abs=0\.5/u);
			const ragged = compareNumeric({ v: [1, 2, 3] }, { v: [1, 2] }, { absolute: 0.1 });
			deepStrictEqual(key(ragged).failed, ["length-mismatch"]);
			const worst = compareNumeric({ v: [1, 1.2, 1.5] }, { v: [1, 1, 1] }, { absolute: 0.1 });
			strictEqual(key(worst).worst?.index, 2);
			match(key(worst).detail, /^v: failed absolute at worst\[2\] actual=1\.5 expected=1/u);
		});

		it("fails keys missing on either side and sorts the failed keys", () => {
			const report = compareNumeric({ b: 1, c: 1 }, { a: 1, b: 1 }, { absolute: 0 });
			strictEqual(report.passed, false);
			deepStrictEqual(report.failedKeys, ["a", "c"]);
			deepStrictEqual(
				report.keys.map((entry) => [entry.key, entry.failed, entry.held, entry.violated]),
				[
					["a", ["missing-actual"], [], []],
					["b", [], ["absolute"], []],
					["c", ["missing-reference"], [], []],
				],
			);
			strictEqual(report.summary, "numeric-compare failed: 2 of 3 key(s) out of tolerance (a, c)");
		});

		it("rejects null, string, boolean, nested, and mixed values, naming the key", () => {
			const cases: Array<[string, string]> = [
				['{"v": null}', "command output.v must be a number or an array of numbers"],
				['{"v": "1"}', "command output.v must be a number or an array of numbers"],
				['{"v": true}', "command output.v must be a number or an array of numbers"],
				['{"v": {"x": 1}}', "command output.v must be a number or an array of numbers"],
				['{"v": [1, null]}', "command output.v must be a number or an array of numbers"],
				['{"v": [[1]]}', "command output.v must be a number or an array of numbers"],
				["[1]", "command output must be a JSON object of string -> number | number[]"],
				["null", "command output must be a JSON object of string -> number | number[]"],
				['"1"', "command output must be a JSON object of string -> number | number[]"],
			];
			for (const [text, message] of cases) {
				const parsed = parseNumericPayload(text, "command output");
				ok(parsed instanceof Error, text);
				strictEqual(parsed.message, message);
			}
			deepStrictEqual(parseNumericPayload("{}", "command output"), {});
			const nothing = compareNumeric({}, {}, { absolute: 0 });
			strictEqual(nothing.passed, false);
			strictEqual(nothing.summary, "numeric-compare unjudgeable: the reference has no keys, so nothing was compared");
			strictEqual(compareNumeric({ v: 1 }, {}, { absolute: 0 }).passed, false);
		});
	});
});

describe("perf", () => {
	const perfCatalog = (checks: Record<string, unknown>[]) => catalog(...checks);
	/** A recording host that differs from every real machine on hostname and CPU, so environment drift is observable. */
	const RECORDING_HOST: PerfEnvironment = {
		hostname: "recording-host.example",
		platform: "linux",
		arch: "x64",
		cpuModel: "Reference CPU 0 @ 1.00GHz",
		cpuCount: 2,
		totalMemoryBytes: 8 * 1024 ** 3,
		nodeVersion: "v22.19.0",
	};

	const workspace = workspaceFixture("perf");

	const QUICK = ["node", "-e", "0"];

	async function loadCheck(root: string, id: string) {
		const loaded = loadProjectVerifierCatalog(root);
		if (!loaded.ok || loaded.source === null) throw new Error(loaded.ok ? "no catalog" : loaded.reason);
		const check = loaded.source.checks.find((candidate) => candidate.id === id);
		if (check === undefined) throw new Error(`no check ${id}`);
		return check;
	}

	describe("perf-budget math", () => {
		it("passes within a budget, applies relative headroom, and fails above it", () => {
			const pass = evaluatePerfBudget(90, { budget: { wallTimeMs: 100 } });
			ok(!(pass instanceof Error));
			strictEqual(pass.passed, true);
			strictEqual(pass.budgetMs, 100);
			strictEqual(pass.ratio, 0.9);
			strictEqual(pass.source, "budget");
			const headroom = evaluatePerfBudget(110, { budget: { wallTimeMs: 100, tolerance: { relative: 0.25 } } });
			ok(!(headroom instanceof Error));
			strictEqual(headroom.passed, true);
			strictEqual(headroom.budgetMs, 125);
			const fail = evaluatePerfBudget(130, { budget: { wallTimeMs: 100, tolerance: { relative: 0.25 } } });
			ok(!(fail instanceof Error));
			strictEqual(fail.passed, false);
			match(fail.summary, /perf-budget failed: measured 130ms exceeds 125ms \(budget 100ms \+25%\), ratio 1\.04/u);
		});

		it("judges against a baseline with relative headroom and refuses without either", () => {
			const report = evaluatePerfBudget(120, {
				baseline: { wallTimeMs: 100, environment: RECORDING_HOST },
				relative: 0.1,
			});
			ok(!(report instanceof Error));
			strictEqual(report.source, "baseline");
			strictEqual(report.budgetMs, 110.00000000000001);
			strictEqual(report.passed, false);
			ok(evaluatePerfBudget(10, {}) instanceof Error);
			ok(evaluatePerfBudget(Number.NaN, { budget: { wallTimeMs: 1 } }) instanceof Error);
		});

		it("renders and parses a baseline file", () => {
			const text = renderPerfBaseline({
				wallTimeMs: 42.5,
				check: "solver",
				recordedAt: "2026-09-05T00:00:00.000Z",
				environment: RECORDING_HOST,
			});
			deepStrictEqual(JSON.parse(text), {
				version: 2,
				check: "solver",
				wallTimeMs: 42.5,
				recordedAt: "2026-09-05T00:00:00.000Z",
				environment: RECORDING_HOST,
			});
			deepStrictEqual(parsePerfBaseline(text, "baseline"), {
				wallTimeMs: 42.5,
				recordedAt: "2026-09-05T00:00:00.000Z",
				check: "solver",
				environment: RECORDING_HOST,
			});
			const unversioned = parsePerfBaseline('{"version":1,"wallTimeMs":42.5,"check":"solver"}', "baseline");
			ok(unversioned instanceof Error);
			match(unversioned.message, /^baseline\.version must be 2; record it again with pancode verifiers baseline <id>$/u);
			ok(parsePerfBaseline('{"version":2,"wallTimeMs":42.5}', "baseline") instanceof Error, "a baseline names its host");
			ok(parsePerfBaseline('{"version":2,"wallTimeMs": 0}', "baseline") instanceof Error);
			ok(parsePerfBaseline("nope", "baseline") instanceof Error);
			const badVersion = parsePerfBaseline('{"version":3,"wallTimeMs":1}', "baseline");
			ok(badVersion instanceof Error);
			match(badVersion.message, /^baseline\.version must be 2;/u);
			const badEnvironment = parsePerfBaseline('{"version":2,"wallTimeMs":1,"environment":{"hostname":1}}', "baseline");
			ok(badEnvironment instanceof Error);
			match(badEnvironment.message, /^baseline\.environment\.hostname must be a string$/u);
			const strayField = parsePerfBaseline(
				'{"version":2,"wallTimeMs":1,"environment":{"hostname":"h","platform":"linux","arch":"x64","cpuModel":"c","cpuCount":1,"totalMemoryBytes":1,"nodeVersion":"v22","gpu":"x"}}',
				"baseline",
			);
			ok(strayField instanceof Error);
			match(strayField.message, /^baseline\.environment has unknown field\(s\): gpu$/u);
		});

		it("reports environment drift beside a baseline verdict without changing it", () => {
			const current = capturePerfEnvironment();
			strictEqual(current.cpuCount > 0, true);
			const same = comparePerfEnvironments(current, current);
			deepStrictEqual(same.differing, []);
			const drifted = comparePerfEnvironments({ ...current, cpuModel: "other", cpuCount: current.cpuCount + 1 }, current);
			deepStrictEqual(drifted.differing, ["cpuModel", "cpuCount"]);
			const report = evaluatePerfBudget(120, {
				baseline: { wallTimeMs: 100, environment: { ...current, cpuModel: "other", cpuCount: current.cpuCount + 1 } },
				relative: 0.5,
				environment: current,
			});
			ok(!(report instanceof Error));
			strictEqual(report.passed, true);
			deepStrictEqual(report.environment?.differing, ["cpuModel", "cpuCount"]);
			match(report.summary, /^perf-budget passed: .*; environment differs: cpuModel, cpuCount$/u);
			const failing = evaluatePerfBudget(200, {
				baseline: { wallTimeMs: 100, environment: { ...current, hostname: "elsewhere" } },
				environment: current,
			});
			ok(!(failing instanceof Error));
			strictEqual(failing.passed, false, "a differing environment never flips the verdict");
			match(failing.summary, /^perf-budget failed: .*; environment differs: hostname$/u);
			const budgetOnly = evaluatePerfBudget(50, { budget: { wallTimeMs: 100 }, environment: current });
			ok(!(budgetOnly instanceof Error));
			strictEqual("environment" in budgetOnly, false, "a declared budget has no recording host to compare");
		});

		it("records the baseline file's identity on a baseline judgement", () => {
			const text = renderPerfBaseline({
				wallTimeMs: 100,
				check: "solver",
				recordedAt: "2026-09-05T00:00:00.000Z",
				environment: RECORDING_HOST,
			});
			const report = judgePerfTexts(
				90,
				{ baseline: "bench/solver.json", tolerance: { relative: 0.1 } },
				text,
				"baseline",
				{
					environment: { ...RECORDING_HOST, hostname: "judging-host.example" },
				},
			);
			ok(!(report instanceof Error));
			strictEqual(report.passed, true);
			deepStrictEqual(report.baseline, {
				path: "bench/solver.json",
				sha256: createHash("sha256").update(text).digest("hex"),
				bytes: Buffer.byteLength(text, "utf8"),
				recordedAt: "2026-09-05T00:00:00.000Z",
				check: "solver",
			});
			deepStrictEqual(report.environment?.differing, ["hostname"]);
			const budget = judgePerfTexts(90, { budget: { wallTimeMs: 100 } }, undefined, "baseline");
			ok(!(budget instanceof Error));
			strictEqual("baseline" in budget, false);
		});
	});

	describe("perf-budget through the verify runner", () => {
		it("passes a generous budget and fails a budget the process cannot meet", async () => {
			const root = workspace({
				".pancode/verifiers.yaml": perfCatalog([
					{
						id: "fast",
						description: "Quick",
						kind: "perf-budget",
						command: QUICK,
						budget: { wallTimeMs: 60_000 },
						cwd: ".",
						timeoutMs: 30_000,
						tags: [],
					},
					{
						id: "impossible",
						description: "Too tight",
						kind: "perf-budget",
						command: QUICK,
						budget: { wallTimeMs: 0.001 },
						cwd: ".",
						timeoutMs: 30_000,
						tags: [],
					},
				]),
			});
			process.chdir(root);
			const passed = await runProjectCheck(await loadCheck(root, "fast"));
			strictEqual(passed.kind, "ok", JSON.stringify(passed));
			if (passed.kind !== "ok") return;
			match(passed.output, /^perf-budget passed: measured \d+ms within 60000ms \(budget 60000ms\), ratio/u);
			const report = passed.details?.report as { kind: string; measuredMs: number; budgetMs: number; ratio: number };
			strictEqual(report.kind, "perf-budget");
			strictEqual(report.budgetMs, 60_000);
			ok(report.measuredMs > 0);
			const failed = await runProjectCheck(await loadCheck(root, "impossible"));
			strictEqual(failed.kind, "error");
			if (failed.kind !== "error") return;
			match(failed.message, /perf-budget failed: measured \d+ms exceeds 0ms \(budget 0ms\), ratio \d+/u);
		});

		it("records a baseline, then compares against it with headroom", async () => {
			const root = workspace({
				".pancode/verifiers.yaml": perfCatalog([
					{
						id: "solver",
						description: "Solver time",
						kind: "perf-budget",
						command: QUICK,
						baseline: ".pancode/baselines/solver.json",
						tolerance: { relative: 50 },
						cwd: ".",
						timeoutMs: 30_000,
						tags: [],
					},
					{
						id: "broken",
						description: "Crashing command",
						kind: "perf-budget",
						command: ["node", "-e", "process.exit(2)"],
						baseline: ".pancode/baselines/broken.json",
						cwd: ".",
						timeoutMs: 30_000,
						tags: [],
					},
				]),
			});
			process.chdir(root);
			const solver = await loadCheck(root, "solver");
			const before = await runProjectCheck(solver);
			strictEqual(before.kind, "error");
			if (before.kind === "error")
				match(
					before.message,
					/baseline '\.pancode\/baselines\/solver\.json' does not exist; record it with `pancode verifiers baseline <id>`/u,
				);
			const recorded = await recordPerfBaseline(solver, { now: () => new Date("2026-09-05T00:00:00.000Z") });
			strictEqual(recorded.ok, true, JSON.stringify(recorded));
			if (!recorded.ok) return;
			strictEqual(recorded.path, ".pancode/baselines/solver.json");
			const written = JSON.parse(readFileSync(join(root, recorded.path), "utf8")) as Record<string, unknown>;
			strictEqual(written.version, 2);
			strictEqual(written.check, "solver");
			strictEqual(written.wallTimeMs, recorded.wallTimeMs);
			strictEqual(written.recordedAt, "2026-09-05T00:00:00.000Z");
			deepStrictEqual(written.environment, capturePerfEnvironment());
			const after = await runProjectCheck(solver);
			strictEqual(after.kind, "ok", JSON.stringify(after));
			if (after.kind !== "ok") return;
			const report = after.details?.report as {
				source: string;
				referenceMs: number;
				relative: number;
				environment?: { differing: string[] };
				baseline?: { path: string; sha256: string; bytes: number; check?: string };
			};
			strictEqual(report.source, "baseline");
			strictEqual(report.referenceMs, recorded.wallTimeMs);
			strictEqual(report.relative, 50);
			deepStrictEqual(report.environment?.differing, [], "the same host judges the baseline it recorded");
			strictEqual(report.baseline?.path, ".pancode/baselines/solver.json");
			strictEqual(report.baseline?.check, "solver");
			strictEqual(report.baseline?.bytes, Buffer.byteLength(readFileSync(join(root, recorded.path), "utf8")));
			deepStrictEqual(after.details?.judgement, {
				execution: "succeeded",
				validation: "passed",
				scientificValidity: "not established by this check",
			});
			const broken = await recordPerfBaseline(await loadCheck(root, "broken"));
			strictEqual(broken.ok, false);
			if (!broken.ok) match(broken.message, /exited with code 2; no baseline recorded/u);
			strictEqual(existsSync(join(root, ".pancode/baselines/broken.json")), false);
		});
	});

	describe("perf-budget baseline recording output ceiling", () => {
		it("records a command whose output passes the safe-exec default and refuses one past the judged ceiling", async () => {
			// The recording run and the judged run share one ceiling; a command
			// printing between the two caps records and then judges the same way.
			const between = 1 << 20;
			ok(SAFE_EXEC_DEFAULT_MAX_OUTPUT_BYTES < between && between < JUDGED_CHECK_MAX_OUTPUT_BYTES);
			const chunks = Math.ceil(JUDGED_CHECK_MAX_OUTPUT_BYTES / between) + 2;
			const root = workspace({
				".pancode/verifiers.yaml": perfCatalog([
					{
						id: "chatty",
						description: "Prints a megabyte",
						kind: "perf-budget",
						command: ["node", "-e", `process.stdout.write("x".repeat(${between}))`],
						baseline: ".pancode/baselines/chatty.json",
						tolerance: { relative: 50 },
						cwd: ".",
						timeoutMs: 30_000,
						tags: [],
					},
					{
						id: "flood",
						description: "Prints past the ceiling",
						kind: "perf-budget",
						command: ["node", "-e", `const c="x".repeat(${between});for(let i=0;i<${chunks};i+=1)process.stdout.write(c);`],
						baseline: ".pancode/baselines/flood.json",
						tolerance: { relative: 50 },
						cwd: ".",
						timeoutMs: 120_000,
						tags: [],
					},
				]),
			});
			process.chdir(root);
			const chatty = await loadCheck(root, "chatty");
			const recorded = await recordPerfBaseline(chatty);
			strictEqual(recorded.ok, true, JSON.stringify(recorded));
			ok(existsSync(join(root, ".pancode/baselines/chatty.json")));
			const judged = await runProjectCheck(chatty);
			strictEqual(judged.kind, "ok", JSON.stringify(judged));
			const refused = await recordPerfBaseline(await loadCheck(root, "flood"));
			strictEqual(refused.ok, false);
			if (!refused.ok) {
				strictEqual(
					refused.message,
					`command output exceeded ${JUDGED_CHECK_MAX_OUTPUT_BYTES} bytes; no baseline recorded`,
				);
			}
			strictEqual(existsSync(join(root, ".pancode/baselines/flood.json")), false);
		});
	});

	describe("perf-budget under host verification", () => {
		it("judges the measured duration against the sealed budget and records the report", async () => {
			const root = workspace({});
			const stateDir = join(root, "state");
			mkdirSync(stateDir, { recursive: true });
			const base = { check: "solver", argv: QUICK, cwd: root, timeoutMs: 30_000, kind: "perf-budget" as const };
			const passing = await runHostVerification({
				runId: "run-pass",
				request: { resolvedVerification: [{ ...base, perf: { budget: { wallTimeMs: 60_000 } } }] },
				workerSuccessful: true,
				stateDir,
			});
			strictEqual(passing?.status, "verified");
			strictEqual(passing?.checks[0]?.report?.kind, "perf-budget");
			const failing = await runHostVerification({
				runId: "run-fail",
				request: { resolvedVerification: [{ ...base, perf: { budget: { wallTimeMs: 0.001 } } }] },
				workerSuccessful: true,
				stateDir,
			});
			strictEqual(failing?.status, "rejected");
			strictEqual(failing?.checks[0]?.exitCode, 1);
			match(failing?.checks[0]?.outputTail ?? "", /^perf-budget failed/u);
			const baselinePath = join(root, "baseline.json");
			writeFileSync(
				baselinePath,
				renderPerfBaseline({
					wallTimeMs: 1,
					check: "solver",
					recordedAt: "2026-09-05T00:00:00.000Z",
					environment: RECORDING_HOST,
				}),
				"utf8",
			);
			const generous = await runHostVerification({
				runId: "run-baseline",
				request: {
					resolvedVerification: [
						{
							...base,
							perf: {
								baseline: baselinePath,
								baselineSha256: judgedFileSha256(readJudgedFile(baselinePath)),
								tolerance: { relative: 100_000 },
							},
						},
					],
				},
				workerSuccessful: true,
				stateDir,
			});
			strictEqual(generous?.status, "verified");
			const sealedReport = generous?.checks[0]?.report;
			ok(sealedReport?.kind === "perf-budget");
			// The recording host is fictional, so the sealed verdict names the drift
			// and still passes: the comparison is evidence, not a gate.
			ok((sealedReport.environment?.differing.length ?? 0) > 0);
			match(sealedReport.summary, /^perf-budget passed: .*; environment differs: /u);
			strictEqual(sealedReport.baseline?.path, baselinePath);
		});
	});
});

describe("reproduce", () => {
	const roots: string[] = [];
	beforeEach((t) => isolatePancodeEnvForTest(t, "pancode-verify-reproduce-home-"));
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	function scratch(): string {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-verify-reproduce-")));
		roots.push(root);
		return root;
	}

	const conditions: ReproduceConditions = {
		inputs: [],
		environment: "copy",
		commit: null,
		trackedTreeClean: null,
		seed: null,
		platform: { os: "linux", arch: "x64", release: "r", nodeVersion: "n", pancodeVersion: "c" },
		argv: ["x"],
		cwd: ".",
	};

	describe("reproduce judgement", () => {
		it("fails a units mismatch and a declared shape mismatch even when every value agrees", () => {
			const spec: DeclaredReproduce = {
				inputs: [],
				compare: { mode: "twice" },
				tolerance: { relative: 1e-12 },
				units: { t: "K" },
				shapes: { m: [3, 2] },
			};
			const payload = parseReproducePayload('{"t":{"value":1.5,"units":"degC"},"m":[[1,2,3],[4,5,6]]}', "out");
			ok(!(payload instanceof Error));
			const report = judgeReproduce({
				spec,
				actual: payload,
				expected: payload,
				expectedIsReference: false,
				conditions,
				runs: [],
			});
			strictEqual(report.passed, false);
			deepStrictEqual(report.failedMetrics, ["m", "t"]);
			deepStrictEqual(report.metrics.find((metric) => metric.metric === "t")?.failed, ["units-mismatch"]);
			deepStrictEqual(report.metrics.find((metric) => metric.metric === "m")?.shape?.reported, [
				[2, 3],
				[2, 3],
			]);
		});

		it("fails a per-key tolerance naming a metric neither side reports", () => {
			const payload = parseReproducePayload('{"x":1}', "out");
			ok(!(payload instanceof Error));
			const report = judgeReproduce({
				spec: { inputs: [], compare: { mode: "twice" }, tolerance: { absolute: 0, keys: { energy: { relative: 1e-9 } } } },
				actual: payload,
				expected: payload,
				expectedIsReference: false,
				conditions,
				runs: [],
			});
			strictEqual(report.passed, false);
			deepStrictEqual(report.failedMetrics, ["energy"]);
			strictEqual(report.metrics[0]?.detail, "energy: failed missing; declared but reported by neither side");
		});

		it("refuses a ragged array instead of flattening it", () => {
			ok(parseReproducePayload('{"m":[[1,2],[3]]}', "out") instanceof Error);
		});
	});

	describe("reproduce runner", () => {
		it("refuses on a digest mismatch before running and naming both digests", async () => {
			const root = scratch();
			writeFileSync(join(root, "data.txt"), "measured\n");
			const marker = "require('fs').writeFileSync('ran', '1')\n";
			writeFileSync(join(root, "marker.js"), marker);
			const pinned = sha256Hex("original\n");
			const outcome = await runReproduce({
				command: ["node", "marker.js"],
				cwd: ".",
				timeoutMs: 10_000,
				spec: {
					inputs: [
						{ path: "data.txt", sha256: pinned },
						{ path: "marker.js", sha256: sha256Hex(marker) },
					],
					environment: "copy",
					compare: { mode: "twice" },
					tolerance: { absolute: 0 },
				},
				workspaceRoot: root,
				scratchRoot: join(root, "envs"),
			});
			strictEqual(outcome.kind, "refused");
			if (outcome.kind !== "refused") return;
			deepStrictEqual(outcome.refusal.mismatches, [
				{ path: "data.txt", expected: pinned, actual: sha256Hex("measured\n") },
			]);
			ok(!readdirSync(root).includes("envs") && !readdirSync(root).includes("ran"), "nothing ran");
		});

		it("passes twice in two copies that are removed afterwards, with the seed recorded", async () => {
			const root = scratch();
			const script = "const s=Number(process.env.SEED);console.log(JSON.stringify({x:{value:Math.sin(s),units:'m'}}))\n";
			writeFileSync(join(root, "a.js"), script);
			const outcome = await runReproduce({
				command: ["node", "a.js"],
				cwd: ".",
				timeoutMs: 10_000,
				spec: {
					inputs: [{ path: "a.js", sha256: sha256Hex(script) }],
					environment: "copy",
					seed: { env: "SEED", value: "7" },
					compare: { mode: "twice" },
					tolerance: { absolute: 0 },
					units: { x: "m" },
				},
				workspaceRoot: root,
				scratchRoot: join(root, "envs"),
			});
			strictEqual(outcome.kind, "judged");
			if (outcome.kind !== "judged") return;
			strictEqual(outcome.report.passed, true);
			deepStrictEqual(outcome.report.conditions.seed, { env: "SEED", value: "7" });
			strictEqual(outcome.report.runs.length, 2);
			deepStrictEqual(readdirSync(join(root, "envs")), []);
		});

		it("fails a reference that changed since admission before any run, and judges one that still matches", async () => {
			const root = scratch();
			const script = "require('fs').writeFileSync('ran','1');console.log(JSON.stringify({x:1}))\n";
			const sealed = JSON.stringify({ x: 1 });
			writeFileSync(join(root, "a.js"), script);
			writeFileSync(join(root, "ref.json"), JSON.stringify({ x: 9 }));
			const input = {
				command: ["node", "a.js"],
				cwd: ".",
				timeoutMs: 10_000,
				spec: {
					inputs: [{ path: "a.js", sha256: sha256Hex(script) }],
					environment: "copy" as const,
					compare: { mode: "reference" as const, reference: "ref.json" },
					tolerance: { absolute: 0 },
				},
				workspaceRoot: root,
				scratchRoot: join(root, "envs"),
				referenceSha256: sha256Hex(sealed),
			};
			const drifted = await runReproduce(input);
			deepStrictEqual(drifted, {
				kind: "unjudgeable",
				message: `reference 'ref.json' changed since admission (${sha256Hex(sealed)}→${sha256Hex(JSON.stringify({ x: 9 }))})`,
				facts: [],
			});
			ok(!existsSync(join(root, "envs")), "nothing ran");
			writeFileSync(join(root, "ref.json"), sealed);
			const judged = await runReproduce(input);
			strictEqual(judged.kind === "judged" && judged.report.passed, true);
		});

		// A contained verify call: the check runs in the main-session sandbox, where PanCode's state is read-only.
		it("runs a sandboxed check in a clean environment it can write, outside PanCode's state, and removes it", async (t) => {
			const availability = sandboxAvailability();
			if (!availability.available || availability.backend !== "bwrap") {
				t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
				return;
			}
			const root = scratch();
			const probe = join(pancodeConfigDir(), "probe.txt");
			const script = [
				"const fs=require('fs');",
				"fs.writeFileSync('out.txt','1');",
				`let reached=1;try{fs.writeFileSync(${JSON.stringify(probe)},'1')}catch{reached=0}`,
				"console.log(JSON.stringify({reached:{value:reached}}))",
				"",
			].join("\n");
			writeFileSync(join(root, "a.js"), script);
			const shellSandbox = mainSandboxPolicy({ workspace: root, scratchRoots: effectiveScratchRoots([], root) });
			const base = shellSandbox.secretRoots.scratchRoots[0] ?? tmpdir();
			const leftovers = () => readdirSync(base).filter((name) => name.startsWith("pancode-reproduce-"));
			const before = leftovers();
			const outcome = await runReproduce({
				command: ["node", "a.js"],
				cwd: ".",
				timeoutMs: 10_000,
				spec: {
					inputs: [{ path: "a.js", sha256: sha256Hex(script) }],
					environment: "copy",
					compare: { mode: "twice" },
					tolerance: { absolute: 0 },
				},
				workspaceRoot: root,
				shellSandbox,
			});
			strictEqual(outcome.kind, "judged", JSON.stringify(outcome));
			if (outcome.kind !== "judged") return;
			strictEqual(outcome.report.passed, true);
			strictEqual(existsSync(probe), false);
			strictEqual(existsSync(join(pancodeStateDir(), "scratch", "reproduce")), false);
			deepStrictEqual(leftovers(), before);
		});

		it("sweeps the worktrees a dead run left before the next run, keeping a live run's and a fresh unowned one", async () => {
			const root = scratch();
			const repo = join(root, "repo");
			mkdirSync(repo);
			const gitIn = (cwd: string, ...args: string[]) =>
				execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
			const script = "console.log(JSON.stringify({x:1}))\n";
			writeFileSync(join(repo, "a.js"), script);
			gitIn(repo, "init", "-q");
			gitIn(repo, "add", "a.js");
			gitIn(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
			const envs = join(root, "envs");
			const leave = (owner: unknown) => {
				const base = join(envs, randomUUID());
				gitIn(repo, "worktree", "add", "--detach", "--quiet", join(base, "tree"), "HEAD");
				if (owner !== undefined) writeFileSync(join(base, "owner.json"), JSON.stringify({ owner, repository: repo }));
				return base;
			};
			const exited = spawnSync(process.execPath, ["-e", ""]).pid;
			ok(exited !== undefined);
			const dead = leave({ host: hostname(), pid: exited, birthToken: "linux:0" });
			const live = leave(currentProcessLease());
			const oldUnowned = leave(undefined);
			const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
			utimesSync(oldUnowned, twoDaysAgo, twoDaysAgo);
			const freshUnowned = leave(undefined);
			const run = () =>
				runReproduce({
					command: ["node", "a.js"],
					cwd: ".",
					timeoutMs: 10_000,
					spec: { inputs: [], compare: { mode: "twice" }, tolerance: { absolute: 0 } },
					workspaceRoot: repo,
					scratchRoot: envs,
				});
			const registered = () =>
				gitIn(repo, "worktree", "list", "--porcelain")
					.split("\n")
					.filter((line) => line.startsWith("worktree "))
					.map((line) => realpathSync(line.slice("worktree ".length)));
			ok(existsSync(dead) && existsSync(oldUnowned));
			strictEqual((await run()).kind, "judged");
			deepStrictEqual(readdirSync(envs).sort(), [live, freshUnowned].map((base) => base.slice(envs.length + 1)).sort());
			deepStrictEqual(
				registered().sort(),
				[repo, join(live, "tree"), join(freshUnowned, "tree")].map((path) => realpathSync(path)).sort(),
			);
		});
	});
});
