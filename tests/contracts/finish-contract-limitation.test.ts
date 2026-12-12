// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { ToolNames } from "../../src/core/tool-names.js";
import { classifyCall } from "../../src/domains/safety/check-classifier.js";
import {
	assessFinishContract,
	FINISH_CONTRACT_ADVISORY_MESSAGE,
	type FinishContractInput,
} from "../../src/domains/safety/finish-contract.js";
import { finishTool } from "../../src/tools/finish.js";
import { limitationTool } from "../../src/tools/limitation.js";

function userMessage(turnId: string): unknown {
	return { kind: "message", role: "user", turnId, payload: { text: "change the file" } };
}

function assistantMessage(turnId: string, text: string): unknown {
	return { kind: "message", role: "assistant", turnId, payload: { text, stopReason: "stop" } };
}

function toolCall(toolCallId: string, name: string, args: Record<string, unknown>): unknown {
	return { kind: "message", role: "tool_call", turnId: toolCallId, payload: { name, toolCallId, args } };
}

function resultRow(id: string, name: string, fields: Record<string, unknown>) {
	return { kind: "message", role: "tool_result", turnId: id, payload: { toolName: name, toolCallId: id, ...fields } };
}

function toolResult(id: string, name: string, isError: boolean) {
	return resultRow(id, name, { isError, result: { kind: isError ? "error" : "ok" } });
}

function toolSteps(id: string, name: string, args: Record<string, unknown>, isError = false) {
	return [toolCall(id, name, args), toolResult(id, name, isError)];
}

function bash(command: string, id = "bash-1", isError = false) {
	return toolSteps(id, ToolNames.Bash, { command }, isError);
}

function write(path: string, id = "write-1", content = "x") {
	return toolSteps(id, ToolNames.Write, { path, content });
}

function assessReply(
	entries: readonly unknown[],
	text: string,
	options: Omit<FinishContractInput, "sessionEntries" | "assistantTurnId"> = {},
) {
	return assessFinishContract({
		sessionEntries: [...entries, assistantMessage("assistant-1", text)],
		assistantTurnId: "assistant-1",
		...options,
	});
}

function checkedWindow(command: string, isError = false): unknown[] {
	return [...mutationWindow(), ...bash(command, "bash-1", isError)];
}

function mutationWindow(path = "src/thing.ts"): unknown[] {
	return [userMessage("user-1"), ...write(path)];
}

function workspace(t: TestContext, prefix: string) {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

describe("finish contract: the limitation receipt replaces the prose regex", () => {
	it("settles ok/explicit_limitation on a mutation plus a successful limitation receipt", () => {
		const entries = [
			...mutationWindow(),
			...toolSteps("lim-1", ToolNames.Limitation, {
				scope: "tests could not run",
				reason: "no-runner",
				paths: ["src/thing.ts"],
			}),
			assistantMessage("assistant-1", "Edited src/thing.ts."),
		];
		const assessment = assessFinishContract({ sessionEntries: entries, assistantTurnId: "assistant-1" });
		strictEqual(assessment.kind, "ok");
		strictEqual(assessment.reason, "explicit_limitation");
		deepStrictEqual(assessment.mutatedPaths, ["src/thing.ts"]);
		strictEqual(assessment.evidence.length, 1);
		const [evidence] = assessment.evidence;
		strictEqual(evidence?.kind, "limitation");
		strictEqual(evidence?.turnId, "lim-1");
		ok(evidence?.summary.includes("tests could not run"), evidence?.summary);
		ok(evidence?.summary.includes("reason=no-runner"), evidence?.summary);
	});

	it("still engages when the limitation call errored, so a rejected call leaves no receipt", () => {
		const entries = [
			...mutationWindow(),
			...toolSteps("lim-1", ToolNames.Limitation, { scope: "tests could not run", reason: "nope" }, true),
			assistantMessage("assistant-1", "Edited src/thing.ts; tests not verified."),
		];
		const assessment = assessFinishContract({ sessionEntries: entries, assistantTurnId: "assistant-1" });
		strictEqual(assessment.kind, "engage");
		strictEqual(assessment.reason, "unvalidated_mutation");
		deepStrictEqual(assessment.evidence, []);
	});

	it("credits no bash, verify, operator or declared pass a later edit retired, nor the high-rigor gate (x8-1)", (t) => {
		const root = workspace(t, "finish-retired-");
		const edit = (id: string) => write("src/thing.ts", id, id);
		const ran = (name: string, args: Record<string, unknown>) => toolSteps("check", name, args);
		const checks: Array<[string, unknown[]]> = [
			["npm test", ran(ToolNames.Bash, { command: "npm test" })],
			["verify", ran(ToolNames.Verify, { check: "test" })],
			["operator !", [{ kind: "bashExecution", turnId: "bang", command: "npm test", exitCode: 0 }]],
			["declared make check", ran(ToolNames.Bash, { command: "make check" })],
			// Checks the shared classifier settles that the finish vocabulary does not name.
			["cargo clippy", ran(ToolNames.Bash, { command: "cargo clippy" })],
			["operator ! mypy", [{ kind: "bashExecution", turnId: "bang", command: "mypy .", exitCode: 0 }]],
		];
		for (const [label, check] of checks)
			for (const stale of [false, true]) {
				const assess = (rigor: "normal" | "high") =>
					assessReply([userMessage("user-1"), ...edit("edit-1"), ...check, ...(stale ? edit("edit-2") : [])], "Done.", {
						workspaceRoot: root,
						sessionVerifiers: [{ id: "make-check", command: "make check" }],
						rigor,
						activeAcceptance: { expectedOutputs: [], verification: [{ check: "test", timeoutMs: 60_000 }] },
					});
				const normal = assess("normal");
				strictEqual(normal.reason, stale ? "unvalidated_mutation" : "validation_evidence", `${label} stale=${stale}`);
				strictEqual(normal.verificationScope?.passedChecks.length === 0, stale, label);
				if (label === "npm test" || label === "operator !")
					strictEqual(assess("high").verificationScope?.acceptance[0]?.state, stale ? "unverified" : "passed", label);
			}
	});

	it("counts running every changed file after its last edit as the check, and names a partial run (bt-12)", () => {
		const assess = (before: unknown[], after: unknown[], paths = ["src/clean.py"]) =>
			assessReply(
				[userMessage("user-1"), ...before, ...paths.flatMap((path, i) => write(path, `write-${i}`)), ...after],
				"Cleaned the data.",
			);
		const run = (id: string, command: string, isError = false) => bash(command, id, isError);
		const ran = assess([], run("run-1", "python3 -B src/clean.py data/raw.csv | tail -5"));
		strictEqual(ran.reason, "validation_evidence");
		deepStrictEqual(ran.verificationScope?.passedChecks, ["python3 -B src/clean.py data/raw.csv"]);
		const partial = assess([], run("run-1", "python3 src/clean.py"), ["src/clean.py", "src/load.py"]);
		strictEqual(partial.kind === "engage" && partial.message.endsWith(" Ran after the edit: src/clean.py."), true);
		// A run before the edit, a call that both writes and runs the file, or a failed run did not check the change.
		for (const unrun of [
			assess(run("run-0", "python3 src/clean.py"), []),
			assess([], run("run-2", "echo x > src/clean.py && python3 src/clean.py")),
			assess([], run("run-3", "python3 src/clean.py", true)),
		])
			strictEqual(unrun.kind === "engage" && unrun.message, FINISH_CONTRACT_ADVISORY_MESSAGE);
	});

	it("reads project runners and notebook executors as running the changed file (SC-3)", () => {
		const ranAfter = (path: string, command: string) =>
			assessReply([...mutationWindow(path), ...bash(command, "run-1")], "Done.").reason === "validation_evidence";
		strictEqual(ranAfter("src/clean.py", "uv run src/clean.py data/raw.csv"), true);
		strictEqual(ranAfter("src/clean.py", "uv run --with pandas python -B src/clean.py"), true);
		strictEqual(ranAfter("Makefile", "make all"), true);
		strictEqual(ranAfter("sim/Makefile", "make -C sim run"), true);
		strictEqual(ranAfter("build.mk", "make -f build.mk"), true);
		strictEqual(ranAfter("package.json", "npm run clean"), true);
		strictEqual(ranAfter("web/package.json", "cd web && pnpm run clean"), true);
		const notebook = "notebooks/d08/eda.ipynb";
		strictEqual(
			ranAfter(notebook, `uv run jupyter nbconvert --to notebook --execute ${notebook} --output-dir out/d08`),
			true,
		);
		strictEqual(ranAfter(notebook, `jupyter nbconvert --execute --inplace ${notebook}`), true);
		strictEqual(ranAfter(notebook, `python -m papermill ${notebook} out/run.ipynb`), true);
		strictEqual(ranAfter(notebook, `jupyter execute ${notebook}`), true);
		// A runner never credits a file it does not read, and a conversion without --execute runs nothing.
		strictEqual(ranAfter("src/clean.py", "make all"), false);
		strictEqual(ranAfter("package.json", "npm install"), false);
		strictEqual(ranAfter(notebook, `jupyter nbconvert --to html ${notebook}`), false);
		strictEqual(ranAfter(notebook, `papermill other.ipynb ${notebook}`), false);
		// A here-document is data to the program it feeds, so a path in its body runs only when a shell reads it.
		strictEqual(ranAfter("src/clean.py", `python3 - <<'PY'\nprint(open("src/clean.py").read())\nPY`), false);
		strictEqual(ranAfter("src/clean.py", "bash <<'SH'\npython3 src/clean.py\nSH"), true);
	});

	it("keeps passes after hook-free git add/commit and invalidates on hooks, amend, env, editors, or worktree git (261)", (t) => {
		const repo = workspace(t, "git-hooks-261-");
		execFileSync("git", ["init", "-q"], { cwd: repo });
		for (const command of [
			'git add src/thing.ts && git commit -m "feat: thing" && git log -1',
			"npm test && git -C . add src/thing.ts",
		]) {
			strictEqual(classifyCall(ToolNames.Bash, { command }, { cwd: repo }).changesTree, false, command);
		}
		const assessment = assessFinishContract({
			sessionEntries: [
				...checkedWindow("npm test"),
				...bash('git add src/thing.ts && git commit -m "feat: thing"', "bash-git"),
				assistantMessage("assistant-1", "Done."),
			],
			assistantTurnId: "assistant-1",
			workspaceRoot: repo,
		});
		strictEqual(assessment.reason, "validation_evidence");
		for (const command of [
			"git checkout -- src/thing.ts",
			"git reset --hard HEAD",
			"git stash pop",
			"git merge main",
			'git commit --amend -m "x"',
			"git commit --amen --no-edit",
			'git add src/thing.ts && git commit -m "x" > src/out.txt',
			'GIT_EDITOR=vim git commit -m "x"',
			'env GIT_DIR=/tmp/x git commit -m "x"',
			"git commit",
			'git commit -e -m "x"',
			"git add -p",
		]) {
			strictEqual(classifyCall(ToolNames.Bash, { command }, { cwd: repo }).changesTree, true, command);
		}
		// Any executable non-.sample hook invalidates both `git add` and `git commit` (even with --no-verify).
		for (const [hookName, command] of [
			["pre-commit", 'git commit --no-verify -m "x"'],
			["post-index-change", "git add src/thing.ts"],
			["reference-transaction", 'git commit -m "x"'],
		] as const) {
			const hook = join(repo, ".git", "hooks", hookName);
			writeFileSync(hook, "#!/bin/sh\nexit 0\n");
			chmodSync(hook, 0o755);
			strictEqual(classifyCall(ToolNames.Bash, { command }, { cwd: repo }).changesTree, true, hookName);
			rmSync(hook);
		}
		strictEqual(classifyCall(ToolNames.Bash, { command: "git add src/thing.ts" }, { cwd: repo }).changesTree, false);
	});
});

describe("finish contract: only a change that ran in the workspace needs validation", () => {
	it("settles ok/no_mutation when the only write was blocked, even though isError is false", () => {
		const blocked = {
			kind: "message",
			role: "tool_result",
			turnId: "write-1",
			payload: {
				toolName: ToolNames.Write,
				toolCallId: "write-1",
				isError: false,
				outcome: "blocked",
				blockReason: "write-path-outside-cwd",
				result: { kind: "ok" },
			},
		};
		const entries = [
			userMessage("user-1"),
			toolCall("write-1", ToolNames.Write, { path: "src/thing.ts", content: "x" }),
			blocked,
			assistantMessage("assistant-1", "The write was denied."),
		];
		const assessment = assessFinishContract({ sessionEntries: entries, assistantTurnId: "assistant-1" });
		strictEqual(assessment.kind, "ok");
		strictEqual(assessment.reason, "no_mutation");
		strictEqual(assessment.advisory, undefined);
		strictEqual(assessment.verificationScope, undefined);
	});
});

describe("the limitation tool", () => {
	it("rejects a reason outside the enum", async () => {
		const result = await limitationTool.run({ scope: "tests could not run", reason: "because" });
		strictEqual(result.kind, "error");
		ok(result.kind === "error" && result.message.includes("reason must be one of"), JSON.stringify(result));
	});

	it("records scope, reason, and paths in the result details", async () => {
		const result = await limitationTool.run({
			scope: "integration tests need a database",
			reason: "environment",
			paths: ["src/db.ts", "src/db.ts", " tests/db.test.ts "],
		});
		strictEqual(result.kind, "ok");
		if (result.kind !== "ok") return;
		deepStrictEqual(result.details?.limitation, {
			scope: "integration tests need a database",
			reason: "environment",
			paths: ["src/db.ts", "tests/db.test.ts"],
		});
		ok(result.output.startsWith("limitation recorded: "), result.output);
	});

	it("refuses a reason that claims the tools are gone, since the call itself ran (M-37)", async () => {
		// The wave-41 luna reason, as limitation and as finish carry it; the refusal is typed and records nothing.
		const claim = "the tool window closed before those edits";
		const refused = await limitationTool.run({ scope: `8 modules not ported; ${claim}`, reason: "other" });
		strictEqual(refused.kind, "error");
		ok(refused.kind === "error" && refused.details?.refusal === "tools_open", JSON.stringify(refused));
		const finished = await finishTool.run(
			{ state: "partly_done", limitations: [{ what: claim, why: "other" }] },
			{ finishReplied: true },
		);
		ok(finished.kind === "error" && finished.details?.refusal === "tools_open", JSON.stringify(finished));
		// A missing runner or an unavailable host tool is a real limitation and still records, and so is a JetBrains-style
		// "tool window" panel task that says nothing about the run's tools being gone.
		strictEqual((await limitationTool.run({ scope: "pytest is not installed here", reason: "no-runner" })).kind, "ok");
		strictEqual(
			(await limitationTool.run({ scope: "the tool window component is not implemented", reason: "out-of-scope" })).kind,
			"ok",
		);
	});
});
