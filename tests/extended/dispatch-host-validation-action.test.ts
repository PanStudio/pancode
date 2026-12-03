// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { finishRunResult } from "../../src/domains/dispatch/run-settlement.js";
import type { RunResultDraft } from "../../src/domains/dispatch/types.js";
import { formatDispatchOutput, nextHostValidationAction } from "../../src/tools/dispatch-output.js";
import { applyTaskWorktree, createTaskWorktree, discardTaskWorktree } from "../../src/tools/task-worktree.js";
import { git } from "../../src/tools/worktree-git.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";

function ungroundedRun(declaredCheck?: string, contractKind?: string) {
	const envelope = fixtureEnvelope("run-unchecked");
	const draft = fixtureReceiptDraft(envelope);
	if (contractKind !== undefined) {
		draft.quality = {
			...draft.quality,
			resultContract: {
				sourceId: `agent-result-contract:${contractKind}:digest`,
				validatorDigest: "validator",
				conformance: "pass",
				quality: "pass",
			},
		};
	}
	draft.output = { state: "final", text: "Source inspected; tests pass.", bytes: 29, truncated: false };
	draft.validationGrounding = {
		claimed: 1,
		grounded: 0,
		ungrounded: ["tests pass"],
		basis: "no-command-executed",
	};
	if (declaredCheck) {
		draft.intent = {
			version: 2,
			readRoots: [],
			writeRoots: [],
			relevantPaths: [],
			pathProvenance: [],
			expectedOutputs: [],
			verification: [{ check: declaredCheck, timeoutMs: 60_000 }],
		};
	}
	const receipt = finishRunResult(draft, envelope, {
		terminal: { terminalReason: draft.terminalReason ?? "completed" },
		processExitCode: envelope.exitCode,
		frameType: null,
		usage: undefined,
	}).result;
	const integrity = { state: "verified" as const, by: "producer" as const };

	return {
		receipt,
		integrity,
		summary: { count: 0, types: [], lastAssistantText: "", terminalAttemptRunId: receipt.runId },
	};
}

describe("dispatch host validation action", () => {
	it("names declared expected outputs the run left unwritten, so the caller moves them instead of searching", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pancode-expected-outputs-"));
		try {
			writeFileSync(join(cwd, "app.js"), "");
			const envelope = fixtureEnvelope("run-plan");
			const draft = fixtureReceiptDraft(envelope);
			draft.output = {
				state: "final",
				text: "wrote plan artifact (9B) to .pancode/artifacts/PLAN.md",
				bytes: 57,
				truncated: false,
			};
			draft.reproducibility = {
				cwd,
				safetyPolicy: {
					version: 1,
					rulePackHash: null,
					rulePackVersion: null,
					projectPolicyPath: null,
					projectPolicyHash: null,
					projectPolicyValid: null,
				},
			};
			draft.intent = {
				version: 2,
				readRoots: [],
				writeRoots: [],
				relevantPaths: [],
				pathProvenance: [],
				expectedOutputs: ["PLAN.md", "app.js"],
				verification: [],
			};
			const receipt = finishRunResult(draft, envelope, {
				terminal: { terminalReason: "completed" },
				processExitCode: envelope.exitCode,
				frameType: null,
				usage: undefined,
			}).result;
			const run = {
				receipt,
				integrity: { state: "verified" as const, by: "producer" as const },
				summary: { count: 0, types: [], lastAssistantText: "", terminalAttemptRunId: receipt.runId },
			};
			const output = formatDispatchOutput("parallel", [run], 16_384);
			match(output, /^expected_outputs run-plan: not written \["PLAN\.md"\]; its answer names what it wrote/m);
			doesNotMatch(output, /not written \[[^\]]*app\.js/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("counts an expected output a merged task worktree changed as written once the worktree is gone (M-17)", () => {
		const envelope = fixtureEnvelope("run-merged");
		const draft = fixtureReceiptDraft(envelope);
		const gone = join(tmpdir(), "pancode-merged-worktree-removed");
		draft.reproducibility = {
			cwd: gone,
			safetyPolicy: {
				version: 1,
				rulePackHash: null,
				rulePackVersion: null,
				projectPolicyPath: null,
				projectPolicyHash: null,
				projectPolicyValid: null,
			},
		};
		draft.worktree = {
			path: gone,
			branch: "pancode/task/run-merged",
			diffHash: "hash",
			changedPaths: ["a.js", "c.js"],
			deletedPaths: ["c.js"],
			commit: "96abc3e",
			apply: "merge",
			applied: true,
		};
		draft.intent = {
			version: 2,
			readRoots: [],
			writeRoots: [],
			relevantPaths: [],
			pathProvenance: [],
			expectedOutputs: ["a.js", "b.js", "c.js"],
			verification: [],
		};
		const receipt = finishRunResult(draft, envelope, {
			terminal: { terminalReason: "completed" },
			processExitCode: envelope.exitCode,
			frameType: null,
			usage: undefined,
		}).result;
		const run = {
			receipt,
			integrity: { state: "verified" as const, by: "producer" as const },
			summary: { count: 0, types: [], lastAssistantText: "", terminalAttemptRunId: receipt.runId },
		};
		// a.js landed; b.js was never written; the merge deleted c.js, so it is not written either.
		match(
			formatDispatchOutput("parallel", [run], 16_384),
			/^expected_outputs run-merged: not written \["b\.js","c\.js"\];/m,
		);
	});

	it("leads an ungrounded worker return with the next host check sequence", () => {
		const run = ungroundedRun();
		const output = formatDispatchOutput("parallel", [run], 16_384);
		match(
			output,
			/next host validation for run-unchecked: inspect the worker diff, list available host checks with verify\(\), then run the applicable test or build check in the host workspace/,
		);
		match(output, /inspect the actual exit code and output, and record that result before reporting verified completion/);
		ok(output.indexOf("next host validation") < output.indexOf("worker claims"));
		match(output, /validations=claimed:1 grounded:0/);
	});

	it("names the continuation dispatch only for a builder with changes still in the checkout or its kept worktree", async (t) => {
		const block = (
			outcomeCode: "worker_partial_work" | "assurance_compromised" | null,
			changedPaths: string[],
			worktree?: RunResultDraft["worktree"],
		) => {
			const failure = outcomeCode === null ? {} : { outcome: "failed" as const, outcomeCode, exitCode: 1 };
			const envelope = {
				...fixtureEnvelope("run-partial"),
				...(outcomeCode === null ? {} : { status: "failed" as const, ...failure }),
			};
			// Fenced, as the grader accepts it: the remaining list must survive the fence.
			const text = `\`\`\`json\n${JSON.stringify({
				mutatedPaths: changedPaths,
				completion: {
					state: "partly_done",
					limitations: [{ what: "tests not updated", why: "out_of_budget" }],
					unverified: [],
					remaining: ["Update tests/a.test.ts", "Run typecheck"],
				},
			})}\n\`\`\``;
			const receipt = finishRunResult(
				{
					...fixtureReceiptDraft(envelope),
					...failure,
					output: { state: "final", text, bytes: Buffer.byteLength(text), truncated: false },
					...(worktree
						? { worktree }
						: { checkoutChanges: { cwd: "/workspace", changedPaths, attribution: "observed-delta" } }),
				},
				envelope,
				{
					terminal: { terminalReason: "completed" },
					processExitCode: envelope.exitCode,
					frameType: null,
					usage: undefined,
				},
			).result;
			const summary = { count: 0, types: [], lastAssistantText: "", terminalAttemptRunId: receipt.runId };
			return formatDispatchOutput("parallel", [{ receipt, summary }], 16_384);
		};
		match(
			block("worker_partial_work", ["src/a.ts", "src/b.ts"]),
			/next step: its 2 changed paths stay in the checkout and the host will not rerun it; dispatch a fresh coder with the original assignment, those paths as already edited, and what remains: Update tests\/a\.test\.ts; Run typecheck, unless/u,
		);
		match(
			block("assurance_compromised", ["src/a.ts"]),
			/its 1 changed path stays.*and the check its detail names, unless/u,
		);
		doesNotMatch(block("worker_partial_work", []), /next step:/u);
		doesNotMatch(block(null, ["src/a.ts"]), /next step:/u);

		const root = mkdtempSync(join(tmpdir(), "continuation checkout "));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		git(root, ["init", "-q", "-b", "main"]);
		git(root, ["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "--allow-empty", "-qm", "base"]);
		const task = await createTaskWorktree(root, "run-partial");
		const edited = join(task.path, "a.ts");
		writeFileSync(edited, "partial edit\n");
		const kept = {
			...applyTaskWorktree({ worktree: task, apply: "preserve", authoredPaths: [edited] }),
			root: task.root,
			base: task.base,
		};
		const show = (worktree = kept) => block("worker_partial_work", ["a.ts"], worktree);
		for (const code of ["worker_partial_work", "assurance_compromised"] as const) {
			const output = block(code, ["a.ts"], kept);
			ok(output.includes(`dispatch a fresh coder with worktree=false, cwd=${JSON.stringify(task.path)},`));
		}
		const { commit: _commit, ...snapshot } = kept;
		doesNotMatch(block("worker_partial_work", ["a.ts"], snapshot), /next step:/u);
		doesNotMatch(show({ ...kept, applied: true }), /next step:/u);
		doesNotMatch(show({ ...kept, reason: "operator_discarded" }), /next step:/u);
		// A later collect reads the same sealed receipt, even if the operator has landed or discarded its work.
		git(task.path, ["switch", "--detach", "HEAD"]);
		doesNotMatch(show(), /next step:/u);
		git(task.path, ["switch", task.branch]);
		git(root, ["merge", "--squash", task.branch]);
		git(root, ["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-qm", "squash"]);
		doesNotMatch(show(), /next step:/u);
		git(root, ["switch", "--detach", task.base]);
		git(root, ["merge", "--ff-only", task.branch]);
		doesNotMatch(show(), /next step:/u);
		git(root, ["switch", "--detach", task.base]);
		strictEqual(discardTaskWorktree(task).outcome, "discarded");
		doesNotMatch(show(), /next step:/u);
	});

	it("names the declared verifier id instead of guessing a shell command", () => {
		const run = ungroundedRun("test");
		match(nextHostValidationAction(run.receipt) ?? "", /run verify\(check="test"\) in the host workspace/);
		match(
			formatDispatchOutput("parallel", [run], 16_384),
			/next host validation for run-unchecked: run verify\(check="test"\)/,
		);
	});

	it("tells the parent to use a read-only reviewer's sealed findings instead of running host checks", () => {
		const run = { ...ungroundedRun(undefined, "verifier-report"), readOnly: true };
		const output = formatDispatchOutput("parallel", [run], 16_384);
		match(
			output,
			/next step for run-unchecked: use the sealed findings; spot-check consequential claims\. Its passing checks are review judgments/,
		);
		strictEqual(/verify\(\)|worker diff/.test(output.split("\n\n")[0] ?? ""), false);
	});

	it("frames a read-only reviewer's unexecuted checks as judgments, not checks to re-run", () => {
		const base = ungroundedRun(undefined, "verifier-report");
		const envelope = fixtureEnvelope("run-unchecked");
		const { digest: _digest, ...draft } = base.receipt;
		const receipt = finishRunResult(
			{ ...draft, verification: { state: "not_applicable", basis: "read-only-agent" } },
			envelope,
			{ terminal: { terminalReason: "completed" }, processExitCode: envelope.exitCode, frameType: null, usage: undefined },
		).result;
		const output = formatDispatchOutput("parallel", [{ ...base, receipt, readOnly: true }], 16_384);
		match(output, /non-evidence: this run reported "tests pass" as passing review judgments and executed no command/);
		strictEqual(output.includes("Re-run the check yourself"), false);
		match(formatDispatchOutput("parallel", [ungroundedRun()], 16_384), /Re-run the check yourself/);
	});

	it("keeps a report contract's checks out of host validation even off a read-only class", () => {
		match(nextHostValidationAction(ungroundedRun(undefined, "research-report").receipt) ?? "", /use the sealed findings/);
		match(nextHostValidationAction(ungroundedRun(undefined, "mutation-report").receipt) ?? "", /inspect the worker diff/);
	});

	it("does not request another host check after host evidence", () => {
		const run = ungroundedRun("test");
		const envelope = fixtureEnvelope("run-unchecked");
		const { digest: _digest, ...draft } = run.receipt;
		const verified = finishRunResult({ ...draft, hostVerification: { status: "verified", checks: [] } }, envelope, {
			terminal: { terminalReason: "completed" },
			processExitCode: envelope.exitCode,
			frameType: null,
			usage: undefined,
		}).result;
		strictEqual(nextHostValidationAction(verified), null);
		const rejected = finishRunResult(
			{
				...draft,
				hostVerification: {
					status: "rejected",
					checks: [
						{
							check: "test",
							argv: ["node", "test.js"],
							cwd: "/workspace",
							exitCode: 1,
							durationMs: 10,
							memo: false,
							outputTail: "failed",
						},
					],
				},
			},
			envelope,
			{ terminal: { terminalReason: "completed" }, processExitCode: envelope.exitCode, frameType: null, usage: undefined },
		).result;
		strictEqual(nextHostValidationAction(rejected), null);
	});
});
