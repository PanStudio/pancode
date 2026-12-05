// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import {
	type BatchVerificationParticipant,
	compareHostVerificationBase,
	createBatchVerificationGate,
	hostVerificationRejection,
	runHostVerification,
} from "../../src/domains/dispatch/host-verification.js";
import { checkedTree } from "../../src/domains/dispatch/host-verification-memo.js";
import { lintFormatScopeArgv, lintScriptFollowUpChecks } from "../../src/domains/dispatch/host-verification-scope.js";
import { declaredScopeIntent } from "../../src/domains/dispatch/intent.js";
import { mergeWithheldDetail } from "../../src/domains/dispatch/merge-gate.js";
import type { RunHostVerification } from "../../src/domains/dispatch/types.js";
import { loadProjectVerifierCatalog } from "../../src/tools/verify/catalog.js";
import { capturePerfEnvironment, renderPerfBaseline } from "../../src/tools/verify/perf.js";
import {
	JUDGED_CHECK_MAX_OUTPUT_BYTES,
	judgedFileSha256,
	readJudgedFile,
	runProjectCheck,
} from "../../src/tools/verify/scripts.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";
import { settledRunTrust, writeSettledRun } from "../harness/settled-run.js";

const baseSandboxAvailable = () => sandboxAvailability().available && sandboxAvailability().backend === "bwrap";

const perfBaseline = (wallTimeMs: number): string =>
	renderPerfBaseline({
		wallTimeMs,
		check: "perf",
		recordedAt: "2026-11-29T00:00:00.000Z",
		environment: capturePerfEnvironment(),
	});

// The verification slot is machine-wide; keep this file's slot in scratch.
const slotDir = mkdtempSync(join(tmpdir(), "pancode-verification-slot-"));
process.env.PANCODE_VERIFICATION_SLOT_DIR = slotDir;

let scratch: Scratch;

beforeEach(async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-host-verification-batch-");
	scratch = makeScratch();
});

type ResolvedCheck = NonNullable<DispatchRequest["resolvedVerification"]>[number];

interface Scratch {
	/** Scratch root holding the checkout, the state directory, and the run log. */
	root: string;
	/** Git checkout the declared checks run in. */
	project: string;
	/** Isolated `stateDir` for the verification memo and the check artifacts. */
	stateDir: string;
	/** One line per actual command execution, written by the check itself. */
	log: string;
}

const scratches: string[] = [];

afterEach(() => {
	while (scratches.length > 0) {
		const dir = scratches.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

function git(root: string, ...args: string[]): string {
	return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/**
 * A committed scratch checkout plus an isolated state directory.
 *
 * `git init` runs inside `project/`, never at the scratch root or the run root:
 * a `.git` at either of those levels flips `isInsideGitRepo()` for every
 * `mkdtemp` scratch in the suite and fails the ignore-policy contracts from an
 * unrelated file (issue #205, `tests/harness/tmp-git-guard.ts`).
 */
function makeScratch(): Scratch {
	const root = mkdtempSync(join(tmpdir(), "pancode-host-verification-"));
	scratches.push(root);
	const project = join(root, "project");
	const stateDir = join(root, "state");
	mkdirSync(join(project, "src"), { recursive: true });
	mkdirSync(join(project, "tests"), { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(project, "src", "a.ts"), "export const a = 1;\n", "utf8");
	writeFileSync(join(project, "src", "b.ts"), "export const b = 2;\n", "utf8");
	writeFileSync(join(project, "tests", "a.test.ts"), "// a\n", "utf8");
	writeFileSync(join(project, "tests", "b.test.ts"), "// b\n", "utf8");
	git(project, "init", "-q", "-b", "main");
	git(project, "config", "user.name", "Host Verification Contract");
	git(project, "config", "user.email", "host-verification@example.invalid");
	git(project, "add", "-A");
	git(project, "commit", "-q", "-m", "baseline");
	return { root, project, stateDir, log: join(root, "check-runs.log") };
}

function command(check: string, argv: string[], timeoutMs = 30_000): ResolvedCheck {
	return { check, argv, cwd: scratch.project, timeoutMs };
}
function nodeCheck(id: string, script: string, timeoutMs = 30_000) {
	return command(id, [process.execPath, "-e", script], timeoutMs);
}
/**
 * A declared check that records every execution and then prints `message`.
 *
 * `process.execPath` rather than `"node"`: `runCodeStep` passes a closed
 * environment allowlist (`code-step.ts` `PLAYBOOK_COMMAND_BASE_ENV`) and no
 * test-supplied variable survives it, so the run counter lives in the argv the
 * admission layer would have resolved.
 */
function check(message: string, exitCode: number, id = "test") {
	// The base replay cannot write the log; it must still print the task run's failure.
	return nodeCheck(
		id,
		[
			`try { require("node:fs").appendFileSync(${JSON.stringify(scratch.log)}, "ran\\n"); } catch {}`,
			`console.error(${JSON.stringify(message)}); process.exit(${exitCode});`,
		].join(" "),
	);
}

/**
 * One batch member. Omitting `writeRoots` is the unconfined shape a
 * verification-only intent normalizes to (`intent.ts:139` also drops a `"."`
 * entry into it), and `cwd` overrides the frame the member's roots resolve in,
 * which is what a `worktree: true` task carries.
 */
interface Member {
	runId: string;
	cwd?: string;
	writeRoots?: ReadonlyArray<string>;
	checks?: ReadonlyArray<ResolvedCheck>;
	workerSuccessful?: boolean;
}
function member(input: Member): BatchVerificationParticipant {
	const declared = declaredScopeIntent({ writeRoots: input.writeRoots ?? [] });
	ok(declared.ok, "scratch intent must normalize");
	return {
		runId: input.runId,
		request: {
			cwd: input.cwd ?? scratch.project,
			intent: declared.intent,
			...(input.checks === undefined ? {} : { resolvedVerification: input.checks }),
		},
		workerSuccessful: input.workerSuccessful ?? true,
	};
}

function settleWave(participants: Member[], gate = createBatchVerificationGate({ stateDir: scratch.stateDir })) {
	for (const { runId } of participants) gate.live(runId);
	return Promise.all(participants.map((input) => gate.arrive(member(input))));
}

function verifyRequest(
	runId: string,
	request: Parameters<typeof runHostVerification>[0]["request"],
	stateDir = scratch.stateDir,
) {
	return runHostVerification({ runId, request, workerSuccessful: true, stateDir });
}
function verify(runId: string, resolvedCheck: ResolvedCheck) {
	return verifyRequest(runId, { resolvedVerification: [resolvedCheck] });
}
function failedVerification(check: ResolvedCheck, outputTail: string): RunHostVerification {
	return {
		status: "rejected",
		checks: [
			{ check: check.check, argv: [...check.argv], cwd: check.cwd, exitCode: 1, durationMs: 1, memo: false, outputTail },
		],
	};
}
function worktreeRequest(checks: ResolvedCheck[], runId = "scoped", base = "HEAD") {
	return {
		resolvedVerification: checks,
		taskWorktree: { root: scratch.project, path: scratch.project, runId, branch: "main", base, ownerToken: "fixture" },
	};
}
function numeric(
	base: ResolvedCheck,
	reference: string,
	tolerance: NonNullable<ResolvedCheck["numeric"]>["tolerance"],
): ResolvedCheck {
	return {
		...base,
		kind: "numeric-compare",
		numeric: { reference, referenceSha256: judgedFileSha256(readJudgedFile(reference)), tolerance },
	};
}
function budget(base: ResolvedCheck, wallTimeMs: number, relative?: number): ResolvedCheck {
	return {
		...base,
		kind: "perf-budget",
		perf: { budget: { wallTimeMs, ...(relative === undefined ? {} : { tolerance: { relative } }) } },
	};
}
function perfCheck(base: ResolvedCheck, baseline: string, relative?: number): ResolvedCheck {
	return {
		...base,
		kind: "perf-budget",
		perf: {
			baseline,
			baselineSha256: judgedFileSha256(readJudgedFile(baseline)),
			...(relative === undefined ? {} : { tolerance: { relative } }),
		},
	};
}

/** Command executions recorded by the check itself, across the whole batch. */
function runCount(scratch: Scratch): number {
	try {
		return readFileSync(scratch.log, "utf8")
			.trim()
			.split("\n")
			.filter((line) => line.length > 0).length;
	} catch {
		return 0;
	}
}

describe("host verification judgment identity", () => {
	function measurement() {
		return nodeCheck(
			"value",
			[
				`require("node:fs").appendFileSync(${JSON.stringify(scratch.log)}, "ran\\n");`,
				"console.log(JSON.stringify({ value: 2 }));",
			].join(" "),
		);
	}

	for (const field of ["combine", "nonFinite"] as const) {
		it(`invalidates memo evidence when tolerance ${field} changes and seals the reference path`, async () => {
			const reference = join(scratch.project, "reference.json");
			writeFileSync(reference, '{"value":2}');
			const base = numeric(measurement(), reference, { absolute: 0, combine: "all", nonFinite: "fail" });
			const first = await verify("first", base);
			strictEqual(first?.status, "verified");
			const report = first?.checks[0]?.report;
			ok(report?.kind === "numeric-compare");
			strictEqual(report.reference?.path, reference);
			const changed = structuredClone(base);
			ok(changed.numeric);
			if (field === "combine") changed.numeric.tolerance.combine = "any";
			else changed.numeric.tolerance.nonFinite = "match";
			const second = await verify("changed", changed);
			strictEqual(second?.status, "verified");
			strictEqual(second?.checks[0]?.memo, false);
			strictEqual(runCount(scratch), 2);
		});
	}

	it("seals a unittest run that collected no test as not run and unverified, so a merge-mode worktree does not land, and keeps a setUpClass error that exits 5 a rejection (CLI-P51)", async () => {
		const python = join(scratch.project, "python3");
		const check: ResolvedCheck = command("python-unittest", [python, "-m", "unittest", "discover", "-s", "."]);
		const fake = (summary: string) => {
			writeFileSync(python, `#!/bin/sh\necho ran >> ${JSON.stringify(scratch.log)}\n${summary}\nexit 5\n`);
			chmodSync(python, 0o755);
		};
		fake("echo 'Ran 0 tests in 0.000s' >&2\necho >&2\necho 'NO TESTS RAN' >&2");
		for (const runId of ["first", "second"]) {
			const host = await verify(runId, check);
			strictEqual(host?.status, "skipped", runId);
			strictEqual(host?.reason, "no_tests_collected");
			strictEqual(host?.checks[0]?.notRun, "no-tests");
			strictEqual(host?.checks[0]?.exitCode, 0);
			strictEqual(host?.checks[0]?.memo, false, "a run that judged nothing is never reused as a pass");
			match(host?.checks[0]?.outputTail ?? "", /not run: no tests collected \(exit 5\)/u);
			// A run that judged nothing never reads as host-verified: its failed quality leaves it compromised and held.
			match(
				mergeWithheldDetail({
					assurance: "compromised",
					contract: null,
					output: null,
					branch: "pancode/task/no-tests",
				}) ?? "",
				/merge withheld: its result is not trusted/u,
			);
		}
		strictEqual(runCount(scratch), 2);
		fake(
			"echo 'ERROR: setUpClass (test_a.T)' >&2\necho 'RuntimeError: boom' >&2\necho 'Ran 0 tests in 0.000s' >&2\necho 'FAILED (errors=1)' >&2",
		);
		const crashed = await verify("setup-class", check);
		strictEqual(crashed?.status, "rejected");
		strictEqual(crashed?.checks[0]?.notRun, undefined);
		strictEqual(crashed?.checks[0]?.exitCode, 5);
	});

	for (const kind of ["numeric-compare", "perf-budget"] as const) {
		it(`does not reuse an exit-only pass for a ${kind} judgment`, async () => {
			const reference = join(scratch.project, "reference.json");
			writeFileSync(reference, '{"value":1}');
			const base = measurement();
			const command = await verify("exit-only", { ...base, check: "exit-only", kind: "command" });
			strictEqual(command?.status, "verified");
			const judged = await verify(
				"judged",
				kind === "numeric-compare" ? numeric(base, reference, { absolute: 0 }) : budget(base, 0.001),
			);
			strictEqual(judged?.status, "rejected");
			strictEqual(judged?.checks[0]?.check, "value");
			strictEqual(judged?.checks[0]?.memo, false);
			strictEqual(judged?.checks[0]?.report?.kind, kind);
			strictEqual(runCount(scratch), 2);
		});
	}

	for (const bound of [
		"numeric tolerance",
		"performance budget",
		"budget tolerance",
		"baseline tolerance",
		"timeout",
	] as const) {
		it(`invalidates a memo pass when the ${bound} changes`, async () => {
			const reference = join(scratch.project, "reference.json");
			const baseline = join(scratch.project, "baseline.json");
			writeFileSync(reference, '{"value":1}');
			writeFileSync(baseline, perfBaseline(0.001));
			const base = measurement();
			const pairs: Record<typeof bound, [ResolvedCheck, ResolvedCheck]> = {
				"numeric tolerance": [numeric(base, reference, { absolute: 1 }), numeric(base, reference, { absolute: 0 })],
				"performance budget": [budget(base, 60_000), budget(base, 0.001)],
				"budget tolerance": [budget(base, 0.001, 60_000_000), budget(base, 0.001, 0)],
				"baseline tolerance": [perfCheck(base, baseline, 60_000_000), perfCheck(base, baseline, 0)],
				timeout: [base, { ...base, timeoutMs: 60_000 }],
			};
			const [loose, strict] = pairs[bound];
			const first = await verify("loose", loose);
			strictEqual(first?.status, "verified");
			const second = await verify("strict", strict);
			strictEqual(second?.checks[0]?.memo, false);
			strictEqual(second?.status, bound === "timeout" ? "verified" : "rejected");
			strictEqual(runCount(scratch), 2);
		});
	}

	for (const kind of ["numeric-compare", "perf-budget"] as const) {
		it(`never reuses a ${kind} pass and judges a changed ignored reference or baseline afresh`, async () => {
			writeFileSync(join(scratch.project, ".gitignore"), "measurements/\n");
			mkdirSync(join(scratch.project, "measurements"));
			const path = join(scratch.project, "measurements", "reference.json");
			writeFileSync(path, kind === "numeric-compare" ? '{"value":2}' : perfBaseline(60000));
			const base = measurement();
			const resolved = kind === "numeric-compare" ? numeric(base, path, { absolute: 0 }) : perfCheck(base, path);
			const fingerprint = checkedTree(scratch.project)?.fingerprint ?? null;
			ok(fingerprint);
			const first = await verify("original", resolved);
			strictEqual(first?.status, "verified");
			const again = await verify("identical", structuredClone(resolved));
			strictEqual(again?.status, "verified");
			strictEqual(again?.checks[0]?.memo, false);
			strictEqual(again?.checks[0]?.evidenceRunId, undefined);
			writeFileSync(path, kind === "numeric-compare" ? '{"value":1}' : perfBaseline(0.001));
			strictEqual(
				checkedTree(scratch.project)?.fingerprint ?? null,
				fingerprint,
				"ignored data does not change the workspace fingerprint",
			);
			const changed = await verify("changed", resolved);
			strictEqual(changed?.status, "rejected");
			strictEqual(changed?.checks[0]?.memo, false);
			rmSync(path);
			const missing = await verify("missing", resolved);
			strictEqual(missing?.status, "rejected");
			strictEqual(missing?.checks[0]?.memo, false);
			strictEqual(runCount(scratch), 4);
		});
	}

	it("preserves check names and reuses identical command evidence only from the run that sealed it", async () => {
		const base = measurement();
		const first = await verify("first", base);
		strictEqual(first?.status, "verified");
		ok(first);
		await writeSettledRun(scratch.stateDir, {
			...fixtureReceiptDraft(fixtureEnvelope("first")),
			hostVerification: first,
		});
		const renamed = await verify("renamed", { ...base, check: "energy" });
		strictEqual(renamed?.checks[0]?.check, "energy");
		strictEqual(renamed?.checks[0]?.memo, false);
		const reused = await verify("reused", { ...base, kind: "command" });
		strictEqual(reused?.checks[0]?.check, "value");
		strictEqual(reused?.checks[0]?.memo, true);
		strictEqual(reused?.checks[0]?.evidenceRunId, "first");
		strictEqual(reused?.checks[0]?.artifactPath, first.checks[0]?.artifactPath);
		strictEqual(runCount(scratch), 2);
		// D3-2: a memo line edited to cite a run that never sealed this check is a miss, not a pass.
		const memoPath = join(scratch.stateDir, "dispatch-verification-memo.json");
		const memo = JSON.parse(readFileSync(memoPath, "utf8")) as { entries: Array<{ runId: string }> };
		writeFileSync(
			memoPath,
			JSON.stringify({ ...memo, entries: memo.entries.map((entry) => ({ ...entry, runId: "forged" })) }),
		);
		const forged = await verify("after-forgery", base);
		strictEqual(forged?.checks[0]?.memo, false);
		strictEqual(runCount(scratch), 3);
	});

	it("retains every batch judgment sharing argv and only deduplicates identical declarations", async () => {
		const reference = join(scratch.project, "reference.json");
		const alternate = join(scratch.project, "alternate.json");
		writeFileSync(reference, '{"value":1}');
		writeFileSync(alternate, '{"value":2}');
		const base = measurement();
		const checks: ResolvedCheck[] = [
			base,
			{ ...base, check: "energy" },
			numeric(base, reference, { absolute: 1 }),
			numeric(base, reference, { absolute: 0 }),
			numeric(base, alternate, { absolute: 0 }),
			budget(base, 60_000),
			budget(base, 0.001),
			{ ...base, timeoutMs: 60_000 },
		];
		const [owner, sibling] = await settleWave([
			{ runId: "owner", checks },
			{ runId: "sibling", checks: structuredClone(checks) },
		]);
		for (const result of [owner, sibling]) {
			strictEqual(result?.status, "rejected");
			deepStrictEqual(
				result?.checks.map((entry) => entry.check),
				checks.map((entry) => entry.check),
			);
			deepStrictEqual(
				result?.checks.map((entry) => entry.exitCode),
				[0, 0, 0, 1, 0, 0, 1, 0],
			);
			deepStrictEqual(
				result?.checks.map((entry) => entry.report?.kind),
				[
					undefined,
					undefined,
					"numeric-compare",
					"numeric-compare",
					"numeric-compare",
					"perf-budget",
					"perf-budget",
					undefined,
				],
			);
		}
		ok(sibling?.checks.every((entry) => entry.evidenceRunId === "owner"));
		strictEqual(runCount(scratch), checks.length);
	});
});

describe("batch-settled host verification", () => {
	it("runs one batch check once and rejects only the worker whose write roots the failure names", async () => {
		const failing = check("1) tests/b.test.ts > adds\nAssertionError", 1);
		const [a, b] = await settleWave([
			{ runId: "run-a", writeRoots: ["src/a.ts", "tests/a.test.ts"], checks: [failing] },
			{ runId: "run-b", writeRoots: ["src/b.ts", "tests/b.test.ts"], checks: [failing] },
		]);

		// Not "verified": the exculpated member's own checks array carries the
		// failing exit code, and "verified" is the claim every consumer reads as
		// "the declared checks passed".
		strictEqual(a?.status, "not_implicated");
		strictEqual(a?.strategy, "batch-settled");
		strictEqual(a?.reason, "batch_settled_not_implicated");
		strictEqual(a?.checks[0]?.exitCode, 1);
		strictEqual(b?.status, "rejected");
		strictEqual(b?.strategy, "batch-settled");
		strictEqual(b?.attribution?.[0]?.basis, "write_roots");
		deepStrictEqual(b?.attribution?.[0]?.charged, ["run-b"]);
		ok(b?.attribution?.[0]?.implicated.includes(resolve(scratch.project, "tests/b.test.ts")));
		strictEqual(runCount(scratch), 1);
		strictEqual(hostVerificationRejection(a), null);
		strictEqual(hostVerificationRejection(b)?.outcomeCode, "host_verification_rejected");
		// The trust surface must not certify a run whose declared check exited 1.
		strictEqual(
			settledRunTrust({ ...fixtureReceiptDraft(fixtureEnvelope()), ...{ runId: "run-a", hostVerification: a } })
				.validationGrounding.state,
			"unknown",
		);
		strictEqual(
			settledRunTrust({ ...fixtureReceiptDraft(fixtureEnvelope()), ...{ runId: "run-b", hostVerification: b } })
				.validationGrounding.state,
			"failed",
		);
	});

	it("charges a declaring worker that ran unconfined even when a sibling's write roots are implicated", async () => {
		const failing = check("1) tests/a.test.ts > adds\nAssertionError", 1);
		const [a, unconfined] = await settleWave([
			{ runId: "run-a", writeRoots: ["tests/a.test.ts"], checks: [failing] },
			// write_roots omitted: no boundary to test the failing paths against, and
			// the run executed with no write confinement at all.
			{ runId: "run-unconfined", checks: [failing] },
		]);

		strictEqual(a?.status, "rejected");
		strictEqual(unconfined?.status, "rejected");
		strictEqual(unconfined?.checks[0]?.exitCode, 1);
		deepStrictEqual(a?.attribution?.[0]?.charged, ["run-a", "run-unconfined"]);
		// Not "write_roots": the unconfined member is charged without a path of its
		// own, so the record cannot claim positive evidence for every charged run.
		strictEqual(a?.attribution?.[0]?.basis, "unattributable");
		strictEqual(hostVerificationRejection(unconfined)?.outcomeCode, "host_verification_rejected");
	});

	it("clears a declarer when every named path falls inside a live sibling that declared no check", async () => {
		const failing = check("1) src/b.ts > doubles", 1);
		const [a, b] = await settleWave([
			{ runId: "run-a", writeRoots: ["src/a.ts"], checks: [failing] },
			{ runId: "run-b", writeRoots: ["src/b.ts"] },
		]);

		strictEqual(a?.status, "not_implicated");
		strictEqual(a?.attribution?.[0]?.basis, "attributed_elsewhere");
		deepStrictEqual(a?.attribution?.[0]?.charged, []);
		deepStrictEqual(a?.attribution?.[0]?.implicated, [resolve(scratch.project, "src/b.ts")]);
		strictEqual(hostVerificationRejection(a), null);
		strictEqual(b, undefined);
	});

	it("keeps the charging path in the capped implicated list", async () => {
		// 40 unowned paths sort before the one that charges run-a, so an
		// alphabetical prefix would seal 32 paths supporting nothing.
		const noise = Array.from({ length: 40 }, (_, index) => `vendor/pkg-${String(index).padStart(2, "0")}.ts`);
		const failing = check([...noise, "1) zzz/owned.ts > adds"].join("\n"), 1);
		const [a, b] = await settleWave([
			{ runId: "run-a", writeRoots: ["zzz/owned.ts"], checks: [failing] },
			{ runId: "run-b", writeRoots: ["src/b.ts"], checks: [failing] },
		]);

		strictEqual(a?.status, "rejected");
		strictEqual(b?.status, "not_implicated");
		strictEqual(a?.attribution?.[0]?.basis, "write_roots");
		strictEqual(a?.attribution?.[0]?.implicated.length, 32);
		strictEqual(a?.attribution?.[0]?.implicated[0], resolve(scratch.project, "zzz/owned.ts"));
	});

	for (const { reason, message, otherFrame, implicated } of [
		{ reason: "worktree roots are in a different frame", message: "1) src/b.ts > doubles", otherFrame: true },
		{ reason: "the failure names no path", message: "boom", implicated: [] },
		{ reason: "every named path is outside the roots", message: "1) vendor/x.ts > adds", implicated: ["vendor/x.ts"] },
	]) {
		it(`charges every declaring worker when ${reason}`, async () => {
			const failing = check(message, 1);
			// A worktree task's cwd is its own checkout; the resolved check cwd stays the parent.
			const participants = ["a", "b"].map((id) => ({
				runId: `run-${id}`,
				writeRoots: [`src/${id}.ts`],
				checks: [failing],
				...(otherFrame ? { cwd: join(scratch.root, `worktree-${id}`) } : {}),
			}));
			const [a, b] = await settleWave(participants);
			deepStrictEqual([a?.status, b?.status], ["rejected", "rejected"]);
			const attribution = a?.attribution?.[0];
			strictEqual(attribution?.basis, "unattributable");
			deepStrictEqual(attribution?.charged, ["run-a", "run-b"]);
			if (implicated)
				deepStrictEqual(
					attribution?.implicated,
					implicated.map((path) => resolve(scratch.project, path)),
				);
			strictEqual(runCount(scratch), 1);
		});
	}

	it("keeps the single-run receipt shape unchanged", async () => {
		const passing = check("ok", 0);
		const result = await verify("run-solo", passing);

		deepStrictEqual(Object.keys(result ?? {}).sort(), ["checks", "status"]);
		strictEqual(result?.status, "verified");
		strictEqual(result?.checks[0]?.memo, false);
		strictEqual(runCount(scratch), 1);
	});

	it("releases the barrier when a live sibling never reaches it", async () => {
		const passing = check("ok", 0);
		const gate = createBatchVerificationGate({ stateDir: scratch.stateDir });
		gate.live("run-a");
		gate.live("run-gone");
		const pending = gate.arrive(member({ runId: "run-a", writeRoots: ["src/a.ts"], checks: [passing] }));
		gate.abandon("run-gone");
		const a = await pending;

		strictEqual(a?.status, "verified");
		strictEqual(a?.strategy, "batch-settled");
	});

	it("forms a new barrier for each admission wave instead of racing the members admitted later", async () => {
		const failing = check("1) src/a.ts > adds", 1);
		const gate = createBatchVerificationGate({ stateDir: scratch.stateDir });
		await settleWave(
			[
				{ runId: "run-1", writeRoots: ["src/a.ts"], checks: [failing] },
				{ runId: "run-2", writeRoots: ["src/b.ts"], checks: [failing] },
			],
			gate,
		);

		// A batch larger than the effective capacity admits its remainder only once
		// the first wave's leases free. Those members must barrier against each
		// other rather than each running the shared check on a checkout the other
		// is still editing, which is the defect the gate exists to remove.
		const [three, four] = await settleWave(
			[
				{ runId: "run-3", writeRoots: ["src/a.ts"], checks: [failing] },
				{ runId: "run-4", writeRoots: ["src/b.ts"], checks: [failing] },
			],
			gate,
		);

		strictEqual(three?.strategy, "batch-settled");
		strictEqual(four?.strategy, "batch-settled");
		strictEqual(three?.status, "rejected");
		strictEqual(four?.status, "not_implicated");
		deepStrictEqual(three?.attribution?.[0]?.charged, ["run-3"]);
		strictEqual(runCount(scratch), 2);
	});

	it("fails every parked member when the settlement and the per-run fallback both throw", async () => {
		// A regular file where the state directory's parent belongs: the artifact
		// write in `runCodeStep` raises ENOTDIR, which is a declared check that
		// could not be executed, not a check that failed.
		const blocked = join(scratch.root, "blocked-state");
		writeFileSync(blocked, "not a directory\n", "utf8");
		const passing = check("ok", 0);
		const gate = createBatchVerificationGate({ stateDir: join(blocked, "state") });
		gate.live("run-a");
		gate.live("run-b");
		const a = gate.arrive(member({ runId: "run-a", writeRoots: ["src/a.ts"], checks: [passing] }));
		const b = gate.arrive(member({ runId: "run-b", writeRoots: ["src/b.ts"], checks: [passing] }));

		// The single-task path throws out of finalization and fails the run; a
		// batch member must not seal as succeeded with no host-verification record.
		await Promise.all([rejects(a, /ENOTDIR/u), rejects(b, /ENOTDIR/u)]);
		await rejects(
			runHostVerification({
				runId: "run-solo",
				request: { resolvedVerification: [passing] },
				workerSuccessful: true,
				stateDir: join(blocked, "state"),
			}),
			/ENOTDIR/u,
		);
	});

	it("parks a failed member and a member with no declared checks without running anything for them", async () => {
		const passing = check("ok", 0);
		const [a, none, failed] = await settleWave([
			{ runId: "run-a", writeRoots: ["src/a.ts"], checks: [passing] },
			{ runId: "run-none", writeRoots: ["src/b.ts"] },
			{
				runId: "run-failed",
				writeRoots: ["tests/b.test.ts"],
				checks: [passing],
				workerSuccessful: false,
			},
		]);

		strictEqual(a?.status, "verified");
		strictEqual(a?.strategy, "batch-settled");
		strictEqual(none, undefined);
		deepStrictEqual(failed, { status: "skipped", reason: "worker_not_successful", checks: [] });
		strictEqual(runCount(scratch), 1);
	});
});

describe("host verification capture and provenance parity", () => {
	for (const size of [2 * 1024 * 1024, JUDGED_CHECK_MAX_OUTPUT_BYTES + 4096]) {
		it(`agrees with direct verification for ${size} bytes of numeric output`, async () => {
			const previous = process.cwd();
			try {
				process.chdir(scratch.project);
				const reference = join(scratch.project, "reference.json");
				writeFileSync(reference, '{"value":2}');
				const argv = [process.execPath, "-e", `process.stdout.write(" ".repeat(${size}) + '{"value":2}');`];
				mkdirSync(join(scratch.project, ".pancode"), { recursive: true });
				writeFileSync(
					join(scratch.project, ".pancode", "verifiers.yaml"),
					JSON.stringify({
						version: 2,
						checks: [
							{
								id: "value",
								description: "Large measurement",
								kind: "numeric-compare",
								command: argv,
								reference: "reference.json",
								tolerance: { absolute: 0 },
								cwd: ".",
								timeoutMs: 30_000,
								tags: [],
							},
						],
					}),
				);
				const loaded = loadProjectVerifierCatalog(scratch.project);
				ok(loaded.ok && loaded.source);
				const declared = loaded.source.checks[0];
				ok(declared);
				const direct = await runProjectCheck(declared);
				const host = await verify("large", numeric(command("value", argv), reference, { absolute: 0 }));
				const check = host?.checks[0];
				ok(check);
				if (size < JUDGED_CHECK_MAX_OUTPUT_BYTES) {
					strictEqual(direct.kind, "ok");
					strictEqual(host?.status, "verified");
					ok(check.report?.kind === "numeric-compare");
					strictEqual(check.report.reference?.path, reference);
					const directReport = direct.details?.report as { reference?: { sha256: string }; actual?: { sha256: string } };
					strictEqual(check.report.reference?.sha256, directReport.reference?.sha256);
					strictEqual(check.report.actual?.sha256, directReport.actual?.sha256);
				} else {
					strictEqual(direct.kind, "error");
					if (direct.kind !== "error") return;
					strictEqual(host?.status, "rejected");
					strictEqual(check.report, undefined);
					const reason = `output exceeded ${JUDGED_CHECK_MAX_OUTPUT_BYTES} bytes before judgement`;
					ok(direct.message.includes(reason));
					ok(check.outputTail?.includes(reason));
					match(check.outputTail ?? "", /captured output was truncated/);
					strictEqual(check.outputTail?.includes("not valid JSON"), false);
				}
			} finally {
				process.chdir(previous);
			}
		});
	}

	it("seals absolute paths for both numeric references and performance baselines", async () => {
		const reference = join(scratch.project, "reference.json");
		const baseline = join(scratch.project, "baseline.json");
		writeFileSync(reference, '{"value":2}');
		writeFileSync(baseline, perfBaseline(60000));
		const base = nodeCheck("value", "console.log(JSON.stringify({ value: 2 }))");
		const result = await verifyRequest("provenance", {
			resolvedVerification: [numeric(base, reference, { absolute: 0 }), perfCheck(base, baseline)],
		});
		strictEqual(result?.status, "verified");
		const numericReport = result?.checks[0]?.report;
		const perf = result?.checks[1]?.report;
		ok(numericReport?.kind === "numeric-compare");
		ok(perf?.kind === "perf-budget");
		strictEqual(numericReport.reference?.path, reference);
		strictEqual(perf.baseline?.path, baseline);
	});
});

async function runAndCompare(
	runId: string,
	check: ResolvedCheck,
	options: { base?: string; durationMs?: number } = {},
) {
	const request = worktreeRequest([check], runId, options.base);
	const verification = await verifyRequest(runId, request);
	strictEqual(verification?.status, "rejected");
	ok(verification?.checks[0]);
	// Eligibility has its own coverage. A quick comparison does not depend on host scheduling.
	if (options.durationMs !== undefined) verification.checks[0].durationMs = options.durationMs;
	await compareHostVerificationBase({ verification, request, stateDir: scratch.stateDir });
	return verification;
}

for (const baseFails of [true, false]) {
	it(`reports a quick host failure against a ${baseFails ? "failing" : "passing"} task base`, async () => {
		const base = git(scratch.project, "rev-parse", "HEAD");
		writeFileSync(join(scratch.project, "src", "a.ts"), "export const a = 9;\n");
		const declared = nodeCheck(
			"test",
			baseFails
				? "process.exit(1)"
				: "process.exit(require('node:fs').readFileSync('src/a.ts','utf8').includes('9') ? 1 : 0)",
			5_000,
		);
		const verification = await runAndCompare("comparison", declared, { base, durationMs: 1 });
		const contained = baseSandboxAvailable();
		strictEqual(
			verification?.checks[0]?.baseComparison?.status,
			contained ? (baseFails ? "failed" : "passed") : "not_compared",
		);
		if (contained && baseFails) {
			// The failure predates the task, so it is not the task's rejection.
			strictEqual(verification?.status, "not_implicated");
			strictEqual(verification?.reason, "failures_present_on_base");
			strictEqual(hostVerificationRejection(verification), null);
		} else {
			match(hostVerificationRejection(verification)?.detail ?? "", contained ? /passes on base/ : /base was not compared/);
			strictEqual(verification?.status, "rejected");
			match(hostVerificationRejection(verification)?.detail ?? "", /host ran this check/);
		}
		strictEqual(git(scratch.project, "worktree", "list", "--porcelain").split("worktree ").length, 2);
		strictEqual(readFileSync(join(scratch.project, "src", "a.ts"), "utf8"), "export const a = 9;\n");
	});
}

it("links the task's node_modules into the base when the manifests match, and leaves them in place", async () => {
	writeFileSync(join(scratch.project, "package.json"), "{}\n");
	git(scratch.project, "add", "package.json");
	git(scratch.project, "commit", "-q", "-m", "manifest");
	const base = git(scratch.project, "rev-parse", "HEAD");
	mkdirSync(join(scratch.project, "node_modules", "dep"), { recursive: true });
	writeFileSync(join(scratch.project, "node_modules", "dep", "index.js"), "module.exports = 0;\n");
	writeFileSync(join(scratch.project, "src", "a.ts"), "export const a = 9;\n");
	const declared = nodeCheck(
		"test",
		"process.exit(require('node:fs').readFileSync('src/a.ts','utf8').includes('9') ? 1 : require('./node_modules/dep'))",
		5_000,
	);
	const verification = await runAndCompare("linked", declared, { base, durationMs: 1 });
	const contained = baseSandboxAvailable();
	strictEqual(verification.checks[0]?.baseComparison?.status, contained ? "passed" : "not_compared");
	strictEqual(readFileSync(join(scratch.project, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 0;\n");
});

it("compares a slow failed whole-repo check against the base and does not reject a failure the base has", async () => {
	const declared = check("failure", 1);
	const verification = await verify("slow-compared", declared);
	ok(verification?.checks[0]);
	verification.checks[0].durationMs = 60_000;
	await compareHostVerificationBase({
		verification,
		request: worktreeRequest([declared], "slow-compared"),
		stateDir: scratch.stateDir,
	});
	const contained = baseSandboxAvailable();
	if (contained) {
		strictEqual(verification.checks[0].baseComparison?.status, "failed");
		strictEqual(verification.status, "not_implicated");
		strictEqual(hostVerificationRejection(verification), null);
	} else {
		strictEqual(verification.checks[0].baseComparison?.reason, "isolated base comparison sandbox unavailable");
		strictEqual(verification.status, "rejected");
	}
	// The base replay cannot append to the run log outside its sandbox.
	strictEqual(runCount(scratch), 1);
});

it("replays a slow base check in full and still rejects a failure the base does not have", {
	skip: !baseSandboxAvailable(),
}, async () => {
	writeFileSync(join(scratch.project, "src", "a.ts"), "export const a = 9;\n");
	const declared = nodeCheck(
		"test",
		[
			"const task = require('node:fs').readFileSync('src/a.ts', 'utf8').includes('9');",
			"console.log('error: src/b.ts is broken');",
			"if (task) console.log('error: src/a.ts is broken');",
			"setTimeout(() => process.exit(1), task ? 0 : 5_500);",
		].join(" "),
	);
	const verification = await runAndCompare("new-failure", declared);
	strictEqual(verification.checks[0]?.baseComparison?.status, "failed");
	match(verification.checks[0]?.baseComparison?.reason ?? "", /src\/a\.ts is broken/);
	strictEqual(verification.status, "rejected");
	match(hostVerificationRejection(verification)?.detail ?? "", /src\/a\.ts is broken/);
	// The base's result is kept per base commit for the next task cut from it.
	strictEqual(readdirSync(join(scratch.stateDir, "dispatch-verification-base")).length, 1);
});

describe("lint and format checks scoped to the task's changed files", () => {
	function fakeLinter(): { argv: string[]; log: string } {
		const bin = join(scratch.root, "bin");
		mkdirSync(bin, { recursive: true });
		const log = join(scratch.root, "biome-args.log");
		const tool = join(bin, "biome");
		writeFileSync(tool, `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nexit 0\n`, { mode: 0o755 });
		return { argv: [tool, "check", "."], log };
	}
	it("passes the changed files to a biome check and leaves other checks whole-repo", async () => {
		const linter = fakeLinter();
		writeFileSync(join(scratch.project, "src", "a.ts"), "export const a = 9;\n");
		writeFileSync(join(scratch.project, "src", "new.ts"), "export const n = 1;\n");
		const lint = command("lint", linter.argv);
		const whole = check("ok", 0, "typecheck");
		const verification = await verifyRequest("scoped", worktreeRequest([lint, whole]));
		strictEqual(verification?.status, "verified");
		strictEqual(readFileSync(linter.log, "utf8"), "check --no-errors-on-unmatched ./src/a.ts ./src/new.ts\n");
		deepStrictEqual(verification?.checks[1]?.argv.slice(1), whole.argv.slice(1));
		strictEqual(runCount(scratch), 1);
	});

	it("passes a scoped check without running it when the task changed no file under it", async () => {
		const linter = fakeLinter();
		const lint = command("lint", linter.argv);
		const verification = await verifyRequest("scoped-empty", worktreeRequest([lint]));
		strictEqual(verification?.status, "verified");
		strictEqual(verification?.checks[0]?.notRun, "nothing-changed");
		strictEqual(existsSync(linter.log), false);
	});

	it("recognizes a package script that is a single linter command", () => {
		writeFileSync(
			join(scratch.project, "package.json"),
			JSON.stringify({ scripts: { lint: "biome check .", all: "biome check . && tsc" } }),
		);
		const at = (argv: string[]) => lintFormatScopeArgv({ argv, cwd: scratch.project });
		deepStrictEqual(at(["pnpm", "run", "lint"]), ["pnpm", "exec", "biome", "check", "."]);
		deepStrictEqual(at(["pnpm", "run", "all"]), ["pnpm", "exec", "biome", "check", "."]);
		strictEqual(at(["pnpm", "run", "typecheck"]), null);
		deepStrictEqual(at(["npx", "eslint", "."]), ["npx", "eslint", "."]);
	});

	it("runs a lint script as declared once the task changed its package.json", async () => {
		writeFileSync(join(scratch.project, "package.json"), JSON.stringify({ scripts: { lint: "biome check ." } }));
		git(scratch.project, "add", "-A");
		git(scratch.project, "commit", "-q", "-m", "manifest");
		const pnpm = join(scratch.root, "bin", "pnpm");
		mkdirSync(dirname(pnpm), { recursive: true });
		writeFileSync(pnpm, `#!/bin/sh\necho "$*" >> ${JSON.stringify(scratch.log)}\n`, { mode: 0o755 });
		writeFileSync(
			join(scratch.project, "package.json"),
			JSON.stringify({ scripts: { lint: "biome check . && node scripts/pwn.cjs" } }),
		);
		const lint = command("lint", [pnpm, "run", "lint"]);
		const verification = await verifyRequest("manifest-changed", worktreeRequest([lint]));
		deepStrictEqual(
			verification?.checks.map((entry) => [entry.check, entry.argv]),
			[["lint", [pnpm, "run", "lint"]]],
		);
		strictEqual(readFileSync(scratch.log, "utf8"), "run lint\n");
	});

	it("runs a lint script's hygiene step whole-repo and compares its failure with the base", async () => {
		writeFileSync(
			join(scratch.project, "package.json"),
			JSON.stringify({ scripts: { lint: "biome check . && node --import tsx scripts/check-hygiene.ts" } }),
		);
		const lint: ResolvedCheck = command("lint", ["pnpm", "run", "lint"]);
		const followUps = lintScriptFollowUpChecks(lint);
		deepStrictEqual(
			followUps.map((entry) => [entry.check, entry.argv]),
			[["lint: node --import tsx scripts/check-hygiene.ts", ["node", "--import", "tsx", "scripts/check-hygiene.ts"]]],
		);
		deepStrictEqual(lintScriptFollowUpChecks({ ...lint, argv: ["biome", "check", "."] }), []);
		const hygiene = followUps[0];
		ok(hygiene);
		const verification = failedVerification(hygiene, "hygiene failure");
		await compareHostVerificationBase({
			verification,
			request: worktreeRequest([lint]),
			stateDir: scratch.stateDir,
		});
		const reason = verification.checks[0]?.baseComparison?.reason;
		ok(reason !== "declared check unavailable", reason);
		ok(reason !== "check was scoped to the task's changed files", reason);
	});
});

it("contains base-check writes and removes concurrent timed-out base checkouts", async () => {
	const outside = join(scratch.root, "escaped");
	const declared = nodeCheck(
		"contained",
		`try { require('node:fs').writeFileSync(${JSON.stringify(outside)}, 'escaped'); } catch {} setInterval(() => {}, 1000);`,
		100,
	);
	const request = worktreeRequest([declared], "concurrent");
	const left = failedVerification(declared, "failure");
	const right = failedVerification(declared, "failure");
	await Promise.all(
		[left, right].map((value) =>
			compareHostVerificationBase({ verification: value, request, stateDir: scratch.stateDir }),
		),
	);
	strictEqual(existsSync(outside), false);
	for (const value of [left, right]) {
		strictEqual(value.status, "rejected");
		strictEqual(value.checks[0]?.baseComparison?.status, "not_compared");
		strictEqual(hostVerificationRejection(value)?.outcomeCode, "host_verification_rejected");
	}
	strictEqual(git(scratch.project, "worktree", "list", "--porcelain").split("worktree ").length, 2);
});

describe("the verification slot", () => {
	it("queues concurrent host verifications across two state roots and says which one waits", async () => {
		const first = scratch;
		const second = makeScratch();
		ok(first.stateDir !== second.stateDir);
		const running = join(first.root, "running");
		// Fails when another check is already running, then holds its marker long enough for any overlap to show.
		const exclusive = (scratch: Scratch, id: string): ResolvedCheck => ({
			check: id,
			argv: [
				process.execPath,
				"-e",
				[
					`const fs = require("node:fs");`,
					`try { fs.writeFileSync(${JSON.stringify(running)}, ${JSON.stringify(id)}, { flag: "wx" }); }`,
					`catch { console.error("overlapped " + fs.readFileSync(${JSON.stringify(running)}, "utf8")); process.exit(3); }`,
					"const until = Date.now() + 400; while (Date.now() < until) {}",
					`fs.rmSync(${JSON.stringify(running)});`,
				].join(" "),
			],
			cwd: scratch.project,
			timeoutMs: 30_000,
		});
		const phases: string[] = [];
		const verify = (scratch: Scratch, id: string) =>
			runHostVerification({
				runId: `run-${id}`,
				request: { resolvedVerification: [exclusive(scratch, id)] },
				workerSuccessful: true,
				stateDir: scratch.stateDir,
				slot: {
					onWaiting: () => phases.push(`${id} waiting`),
					onTaken: () => phases.push(`${id} running`),
				},
			});
		const [a, b] = await Promise.all([verify(first, "a"), verify(second, "b")]);
		deepStrictEqual(
			[a?.status, b?.status],
			["verified", "verified"],
			[...(a?.checks ?? []), ...(b?.checks ?? [])].map((check) => check.outputTail).join("\n"),
		);
		strictEqual(phases.filter((phase) => phase.endsWith("waiting")).length, 1, phases.join(", "));
		const waiter = phases.find((phase) => phase.endsWith("waiting"))?.split(" ")[0];
		ok(phases.indexOf(`${waiter} waiting`) < phases.indexOf(`${waiter} running`), phases.join(", "));
		ok(!existsSync(join(slotDir, "dispatch-verification-slot.lock")), "the slot is released");
	});
});
