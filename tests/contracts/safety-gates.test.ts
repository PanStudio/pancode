// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { runBashCommand } from "../../src/core/bash-exec.js";
import { ToolNames } from "../../src/core/tool-names.js";
import type { ClassifierCall } from "../../src/domains/safety/action-classifier.js";
import { callVerdict } from "../../src/domains/safety/check-classifier.js";
import { createSafetyPolicyEngine, type SafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { loadProjectSafetyPolicy } from "../../src/domains/safety/project-policy.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

describe("safety gate boundary", () => {
	before(async () => {
		const warmup = await isolatePancodeEnv("pancode-safety-gates-warmup-");
		try {
			await runBashCommand("true");
		} finally {
			warmup.restore();
		}
	});

	let originalCwd: string;
	let scratch: string;

	beforeEach(async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-skill-authority-");
		originalCwd = process.cwd();
		scratch = mkdtempSync(join(tmpdir(), "pancode-safety-contract-"));
		mkdirSync(join(scratch, ".pancode"), { recursive: true });
		mkdirSync(join(scratch, "pkg"), { recursive: true });
		process.chdir(scratch);
	});

	afterEach(() => {
		process.chdir(originalCwd);
		rmSync(scratch, { recursive: true, force: true });
	});

	function engine(): SafetyPolicyEngine {
		return createSafetyPolicyEngine({ cwd: scratch, projectPolicy: loadProjectSafetyPolicy(scratch) });
	}

	function writeInspectionFixture(): void {
		mkdirSync(join(scratch, "src"), { recursive: true });
		for (const file of ["package.json", "README.md", "a.txt", "src/a.js", "src/duration.js"]) {
			writeFileSync(join(scratch, file), "// TODO\n");
		}
	}

	it("never recognizes read-only shell forms that expand, execute, recurse or follow links", () => {
		writeInspectionFixture();
		const policy = engine();
		for (const command of [
			"cat ~alice/.ssh/id_rsa",
			"cat {~,x}/.aws/credentials",
			"cat $'\\x2fetc/passwd'",
			"cat .e*",
			"cat .e*''",
			"cat .[e]nv",
			"cat .e{n,n}v",
			"cat <(touch pwn)",
			"echo hi | cat >(touch x)",
			"cat **/*.js",
			"grep -Rn x src",
			"grep -d recurse API_KEY .",
			"grep --directories=recurse x .",
			"sort --out=o.txt a.txt",
			"tail --fo a.txt",
			"file --compil",
			"find -L . -name x",
			"tree -l",
			"du -L .",
			"ls --dereference",
			"ls -L && cat a.txt",
			"rg x",
			"rg --files ..",
			"rg --files -e x",
			"cat a.txt | rg -f p",
			"sh -c 'cat .env'",
			"sh -c 'cat a.txt && cat key.pem'",
			"cd li? && cat passwd",
			"sort --files0-from=list",
			"wc --files0-from=list",
			"wc --files0=list",
			"du --files0-from=list",
			"file -f.env",
			"grep -f.env a.txt",
			"grep -nf.env a.txt",
			"rg -f.env a.txt",
			"diff -rN sub .",
			"jq -n env",
			"ls /etc",
			"ls ..",
			"ls -R",
			"ls --recursive",
			"git grep --open-f=x x",
			"git grep SECRET",
			"git blame -S /proc/self/environ a.txt",
			"git blame --ignore-revs-file=/proc/self/environ a.txt",
			"git blame --cont /etc/hosts a.txt",
			"git cat-file --batch-all-objects --batch",
			"git diff --outp=o.txt",
			"git ls-files -X /etc/passwd",
			"git ls-files --exclude-f=/etc/passwd",
			"git log -- /etc/passwd",
			"git -C .. log",
			"git -C /etc log",
			"git -C ~ log",
			'git -C "$HOME" log',
			"git -C s* log",
			"git -C src grep x",
			"git -C src blame a.js",
			"git -C src cat-file -p HEAD",
			"git -C . -c core.pager=x log",
			"git -c core.pager=x -C . log",
			"git -C . --git-dir=/etc log",
			"git --git-dir=.git log",
			"git --work-tree=. status",
			"git -C . log -- /etc/passwd",
			'cat "a b/../.env"',
			"cat a\\ b/../.env",
			'sed -n 1p "a b/../.env"',
			"printf -v PATH bin && cat a.txt",
			"printf -nv PATH bin && cat a.txt",
			"date -s 2026-01-01",
			"date --se=2026-01-01",
			"date -us now",
			"date 110610002026",
			"date -f dates.txt",
			// M-49: the byte inspectors stay read-only: no second xxd operand (its output file), no revert, no list or magic
			// file, no compiled magic, no decompressor, no link following, and every operand in the workspace.
			"xxd a.txt b.txt",
			"xxd -r a.txt",
			"xxd -revert a.txt",
			"od -An -tx1 ../a.txt",
			"cmp a.txt /etc/hosts",
			"hexdump -f fmt a.txt",
			"sha256sum -c sums.txt",
			"md5sum --check sums.txt",
			"file -C -m magic",
			"file -z a.txt",
			"file -L a.txt",
			"od -tx1 a.txt > out.txt",
		]) {
			const decision = policy.evaluate({ tool: ToolNames.Bash, args: { command } });
			strictEqual(decision.execRecognition !== "recognized", true, command);
		}
	});
});

describe("safety gate findings", () => {
	let isolated: IsolatedPancodeEnv;
	let scratch: string;
	let workspace: string;
	let home: string;
	let savedHome: string | undefined;
	let policy: SafetyPolicyEngine;

	before(async () => {
		isolated = await isolatePancodeEnv("pancode-gate-findings-");
		await runBashCommand("true");
		scratch = mkdtempSync(join(tmpdir(), "pancode-gate-findings-ws-"));
		workspace = join(scratch, "ws");
		home = join(scratch, "home");
		mkdirSync(join(workspace, ".pancode"), { recursive: true });
		mkdirSync(join(workspace, ".git", "hooks"), { recursive: true });
		mkdirSync(home, { recursive: true });
		savedHome = process.env.HOME;
		process.env.HOME = home;
		policy = createSafetyPolicyEngine({ cwd: workspace, projectPolicy: loadProjectSafetyPolicy(workspace) });
	});

	after(() => {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
		rmSync(scratch, { recursive: true, force: true });
		isolated.restore();
	});

	const kind = (call: ClassifierCall, posture?: "yolo") => policy.evaluate(call, posture).kind;

	it("the safety.yaml rail follows a literal cd and every common writer", () => {
		const bash = (command: string) => kind({ tool: ToolNames.Bash, args: { command } });
		for (const command of [
			"cd .pancode && echo x > safety.yaml",
			"cd .pancode && rm safety.yaml",
			"dd if=/dev/null of=.pancode/safety.yaml",
			"install /dev/null .pancode/safety.yaml",
			"cp -t .pancode x/safety.yaml",
			"cd .pancode && cp -t . x/safety.yaml",
			"cd .git && rm hooks/pre-commit",
		]) {
			strictEqual(bash(command), "block", command);
		}
	});
});

describe("workspace and write-root edges", () => {
	let root: string;
	let workspace: string;

	beforeEach(async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-edges-");
		root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-edges-")));
		workspace = join(root, "repo");
		mkdirSync(join(workspace, "out"), { recursive: true });
		mkdirSync(`${workspace}-evil`);
		writeFileSync(join(workspace, "a.txt"), "x\n");
		writeFileSync(join(`${workspace}-evil`, "a.txt"), "x\n");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("a find or sed whose own options write or run a program is a change, never an inspection a passing check survives", () => {
		for (const command of ["find . -name a.txt", "sed -n 1p a.txt"]) {
			strictEqual(callVerdict(ToolNames.Bash, { command }), "inspection", command);
		}
		for (const command of [
			"find . -exec touch {} +",
			"find . -ok rm {} ;",
			"find . -fprint out.txt",
			"find . -fls out.txt",
			"sed 'e touch pwn' a.txt",
			"sed -n 'w out.txt' a.txt",
			"sed 's/x/y/w out.txt' a.txt",
			"sed -f script.sed a.txt",
		]) {
			strictEqual(callVerdict(ToolNames.Bash, { command }), "mutation", command);
		}
	});

	it("a sibling directory whose name extends the workspace's is outside it, so reading it is no workspace read", () => {
		const policy = createSafetyPolicyEngine({ cwd: workspace, projectPolicy: loadProjectSafetyPolicy(workspace) });
		const recognition = (command: string) => policy.evaluate({ tool: ToolNames.Bash, args: { command } }).execRecognition;
		strictEqual(recognition(`cat ${join(workspace, "a.txt")}`), "recognized");
		strictEqual(recognition(`cat ${join(`${workspace}-evil`, "a.txt")}`), "unrecognized");
	});

	it("under write roots a dispatch-class tool is blocked even for a call that only reads", () => {
		const policy = createSafetyPolicyEngine({
			cwd: workspace,
			projectPolicy: loadProjectSafetyPolicy(workspace),
			writeRoots: [`${join(workspace, "out")}/`],
		});
		const status = policy.evaluate({ tool: ToolNames.Agents, args: { action: "status" } });
		strictEqual(status.kind, "block");
		strictEqual(status.ruleId, "write-root");
		const unconfined = createSafetyPolicyEngine({ cwd: workspace, projectPolicy: loadProjectSafetyPolicy(workspace) });
		strictEqual(unconfined.evaluate({ tool: ToolNames.Agents, args: { action: "status" } }).kind, "allow");
	});
});
