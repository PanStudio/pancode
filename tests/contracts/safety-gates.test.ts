// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it, test } from "node:test";
import { runBashCommand } from "../../src/core/bash-exec.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { pancodeConfigDir } from "../../src/core/xdg.js";
import type { ClassifierCall } from "../../src/domains/safety/action-classifier.js";
import { evaluateAdmission } from "../../src/domains/safety/admission.js";
import type { SafetyContract, SafetyDecision } from "../../src/domains/safety/contract.js";
import { createSafetyPolicyEngine, type SafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { loadProjectSafetyPolicy } from "../../src/domains/safety/project-policy.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { workerSecretPaths } from "../../src/lib/secrets/secret-paths.js";
import { bashTool } from "../../src/tools/bash.js";
import type { PermissionRequiredMeta, ToolRegistry } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";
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

	function bashCall(command: string, cwd?: string) {
		return { tool: ToolNames.Bash, args: { command, ...(cwd === undefined ? {} : { cwd }) } };
	}

	function hasReason(decision: ReturnType<SafetyPolicyEngine["evaluate"]>, text: string) {
		return decision.reasons.some((reason) => reason.includes(text));
	}

	it("hard-blocks zero-access paths before confirmation or ordinary ask rails", () => {
		const policy = engine();
		// Truncating an existing secret is refused; creating a new one is not (see below).
		writeFileSync(join(scratch, ".env"), "API_KEY=x\n");
		for (const call of [
			{ tool: ToolNames.Read, args: { path: ".env" } },
			{ tool: ToolNames.Write, args: { path: "credentials.yaml", content: "secret" } },
			{ tool: ToolNames.Bash, args: { command: ": > .env" } },
			{ tool: ToolNames.Bash, args: { command: "cat $'\\x2eenv'" } },
			{ tool: ToolNames.Bash, args: { command: "cat $'.env'" } },
			{ tool: ToolNames.Bash, args: { command: 'cat $".env"' } },
			{ tool: ToolNames.Bash, args: { command: "bash -c \"cat $'\\x2eenv'\"" } },
			{ tool: ToolNames.Bash, args: { command: "bash -o pipefail -c 'cat .env'" } },
			{ tool: ToolNames.Bash, args: { command: "echo ok && bash --norc -c 'cat .env'" } },
			{ tool: ToolNames.Bash, args: { command: "dash +o errexit -c 'cat .env'" } },
			{ tool: ToolNames.Bash, args: { command: "zsh -x -ec 'cat .env'" } },
		]) {
			strictEqual(policy.evaluate(call).kind, "block");
			strictEqual(policy.evaluate(call, "confirmed").kind, "block");
		}
		const secretRead = policy.evaluate({ tool: ToolNames.Bash, args: { command: "cat ~/.ssh/id_rsa" } });
		strictEqual(secretRead.kind, "block");
		strictEqual(secretRead.reasonCode, "secret_path_bash");
	});

	it("judges bash copy and redirect destinations as writes, not reads", () => {
		const policy = engine();
		writeFileSync(join(scratch, ".env.example"), "API_KEY=\n");
		writeFileSync(join(scratch, ".env"), "API_KEY=secret\n");
		const kind = (command: string) => policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind;
		strictEqual(kind("cp .env.example .env.local"), "allow", "a new file under a zero-access name exposes nothing");
		strictEqual(kind("cp -t pkg .env.example"), "allow");
		strictEqual(kind("cp .env backup"), "block", "the source operand is still a read");
		strictEqual(kind("cat .env.example > .env"), "block", "overwriting an existing secret stays refused");
		strictEqual(kind("echo X=1 >> .env"), "block");
		writeFileSync(join(scratch, ".env.local"), "API_KEY=other\n");
		strictEqual(kind("cp .env.example .env.local"), "block", "replacing an existing secret stays refused");
		strictEqual(kind('grep -sq "^API_KEY=" .env'), "allow", "the presence check keeps working");
		strictEqual(kind('grep -sq "^API_KEY=" .env && echo set || echo missing'), "allow", "the hinted form chained");
		strictEqual(kind("grep -qs '^API_KEY=' .env || echo missing"), "allow");
		strictEqual(kind('grep -sq "^API_KEY=" .env && cat .env'), "block", "a chained read stays refused");
		strictEqual(kind('grep -sq "^API_KEY=" .env | cat'), "block", "a pipe is not a presence check");
	});

	it("refuses a recursive search whose walk reaches a zero-access file unless it excludes it", () => {
		const policy = engine();
		mkdirSync(join(scratch, "src"), { recursive: true });
		writeFileSync(join(scratch, "src", "x.ts"), "const SECRET = 1;\n");
		writeFileSync(join(scratch, ".env"), "SECRET=value\n");
		const evaluate = (command: string) => policy.evaluate({ tool: ToolNames.Bash, args: { command } });
		const grep = evaluate("grep -rn SECRET .");
		strictEqual(grep.kind, "block");
		strictEqual(grep.reasonCode, "secret_path_bash");
		strictEqual(hasReason(grep, "--exclude=.env"), true);
		strictEqual(evaluate("grep -rn --exclude=.env SECRET .").kind === "block", false);
		const rg = evaluate("rg SECRET");
		strictEqual(rg.kind, "block");
		strictEqual(hasReason(rg, "-g '!.env'"), true);
		strictEqual(evaluate("rg -g '!.env' SECRET .").kind === "block", false);
		strictEqual(hasReason(evaluate("ag SECRET"), "--ignore=.env"), true);
		strictEqual(evaluate("grep -rn SECRET src").kind === "block", false, "a tree with no protected file is untouched");
		strictEqual(evaluate("grep -n SECRET src/x.ts").kind === "block", false);
	});

	function countExecutions(registry: ToolRegistry, specs: ToolSpec[], output: string) {
		let count = 0;
		for (const spec of specs) {
			registry.register({
				...spec,
				run: async () => {
					count++;
					return { kind: "ok", output };
				},
			});
		}
		return () => count;
	}

	it("keeps a safety-net confirmation rail operator-only so a main-issued grant cannot clear it", async () => {
		const safety = createWorkerSafety({ cwd: scratch });
		const registry = createRegistry({ safety, principal: "worker", autonomy: () => "default" });
		const executed = countExecutions(registry, [bashTool], "stub");
		const parks: Array<{ decision: SafetyDecision; meta: PermissionRequiredMeta }> = [];
		registry.onPermissionRequired((_call, decision, meta) => {
			parks.push({ decision, meta });
		});
		// Evaluated as data by a stub body; the command never runs.
		const rail = { tool: ToolNames.Bash, args: { command: "gcloud iam policies list" } };
		const pending = registry.invoke(rail);
		const [park] = parks;
		strictEqual(park?.meta.approvalAuthority, "operator");
		const actionClass = park.decision.classification.actionClass;
		await registry.resumeParkedCalls({
			actionClass,
			requestId: park.meta.requestId,
			requestedBy: "grant:main:contract",
			issuer: "main",
		});
		strictEqual(registry.parkedCount(), 1);
		strictEqual(executed(), 0);
		const underMainGrant = evaluateAdmission({
			principal: "worker",
			effects: [rail],
			safety,
			authorization: { issuer: "main", actionClass },
		});
		strictEqual(underMainGrant.kind, "ask");
		strictEqual(underMainGrant.kind === "ask" && underMainGrant.approvalAuthority, "operator");

		// An ordinary worker autonomy ask is the only one a main grant discharges.
		const ordinary = { tool: ToolNames.Bash, args: { command: "frobnicate --all" } };
		const workerAsk = evaluateAdmission({ principal: "worker", effects: [ordinary], safety });
		strictEqual(workerAsk.kind === "ask" && `${workerAsk.source}:${workerAsk.approvalAuthority}`, "autonomy:main");
		const granted = evaluateAdmission({
			principal: "worker",
			effects: [ordinary],
			safety,
			authorization: { issuer: "main", actionClass: "execute" },
		});
		strictEqual(granted.kind, "allow");
		const mainAsk = evaluateAdmission({ principal: "main", effects: [ordinary], safety });
		strictEqual(mainAsk.kind === "ask" && mainAsk.approvalAuthority, "operator");

		await registry.resumeParkedCalls({ actionClass, requestId: park.meta.requestId, requestedBy: "tool:one_shot" });
		strictEqual((await pending).kind, "ok");
		strictEqual(executed(), 1);
	});

	it("blocks project and user skill writes and redirects in worker and orchestrator admissions", () => {
		const main = engine();
		const worker = createWorkerSafety({ cwd: scratch });
		for (const skill of [".pancode/skills/x/SKILL.md", join(pancodeConfigDir(), "skills", "x", "SKILL.md")]) {
			for (const policy of [main, worker]) {
				for (const call of [
					{ tool: ToolNames.Write, args: { path: skill, content: "Model instructions." } },
					{ tool: ToolNames.Bash, args: { command: `echo instructions > '${skill}'` } },
				]) {
					strictEqual(policy.evaluate(call).kind, "block", JSON.stringify(call));
					strictEqual(policy.evaluate(call, "confirmed").kind, "block", JSON.stringify(call));
				}
			}
		}
	});

	it("protects aliases, missing descendants, late symlinks, parent deletion and shell cwd changes", () => {
		const skills = join(scratch, ".pancode", "skills");
		const outside = join(scratch, "outside");
		mkdirSync(outside);
		const policy = engine();
		// The active root becomes a symlink after the policy was constructed.
		symlinkSync(outside, skills);
		symlinkSync(skills, join(scratch, "alias"));
		for (const target of [
			"alias/new/SKILL.md",
			"outside/new/SKILL.md",
			".pancode/skills/new/SKILL.md",
			".pancode/skills/..draft/SKILL.md",
		]) {
			strictEqual(policy.evaluate({ tool: ToolNames.Write, args: { path: target } }).kind, "block", target);
		}
		for (const command of [
			"rm -r .pancode",
			"echo x > $'.pancode/skills/new/SKILL.md'",
			'echo x > $".pancode/skills/new/SKILL.md"',
			"echo x > $'\\x2epancode/skills/new/SKILL.md'",
			"mv .pancode saved",
			"cd .pancode && rm -r skills",
			"sh -c 'cd .pancode && printf changed > skills/new/SKILL.md'",
			"bash -o pipefail -c 'echo x > .pancode/skills/new/SKILL.md'",
			"bash --norc -c 'echo x > .pancode/skills/new/SKILL.md'",
		])
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "block", command);
	});

	it("guards approved interop adoption and extension service assignments through wrappers", () => {
		for (const policy of [engine(), createWorkerSafety({ cwd: scratch })]) {
			for (const wrapper of [
				"pancode",
				"env X=1 pancode",
				"command pancode",
				"node /opt/pancode/dist/cli/index.js",
				"npx --yes pancode",
				"npm exec -- pancode",
			]) {
				for (const args of [
					"interop adopt claude-code --yes",
					"interop adopt claude-code -y",
					"interop adopt claude-code --kind prompt --yes",
					"interop adopt claude-code --kind mcp -y",
					"extensions services scribe --model conn/m",
					"extensions services scribe --clear",
				]) {
					strictEqual(
						policy.evaluate({ tool: ToolNames.Bash, args: { command: `${wrapper} ${args}` } }).kind,
						"block",
						`${wrapper} ${args}`,
					);
				}
				for (const args of [
					"interop inspect claude-code",
					"interop adopt claude-code",
					"interop adopt claude-code --yes --dry-run",
					"interop adopt claude-code -y --dry-run",
					"extensions services scribe",
				]) {
					strictEqual(
						policy.evaluate({ tool: ToolNames.Bash, args: { command: `${wrapper} ${args}` } }).kind,
						"allow",
						`${wrapper} ${args}`,
					);
				}
			}
		}
	});

	function assertMutationRule(
		policy: SafetyPolicyEngine | SafetyContract,
		command: string,
		rule: "settings-authority" | "hub-confirm",
	) {
		const call = bashCall(command);
		const decision = policy.evaluate(call);
		strictEqual(decision.kind, rule === "hub-confirm" ? "ask" : "block", command);
		strictEqual("reasonCode" in decision ? decision.reasonCode : decision.policy?.reasonCode, rule, command);
		strictEqual(policy.evaluate(call, "confirmed").kind, rule === "hub-confirm" ? "allow" : "block", command);
	}

	it("asks before a share import or executable extension validation runs", () => {
		const policy = engine();
		for (const command of [
			"pancode archive import ./archive.json",
			"pancode dev archive import ./archive.json",
			"pancode extensions test ./draft-extension",
			"pancode extensions validate ./draft-extension",
		]) {
			assertMutationRule(policy, command, "hub-confirm");
		}
		strictEqual(policy.evaluate(bashCall("pancode archive import ./archive.json --dry-run")).kind, "allow");
	});

	function shellArgv(command: string, program: "pancode" | "rm" | "cp" | "sed" | "grep" = "pancode"): string[] {
		// Capture literal Bash argv on a separate descriptor even when the tested
		// command redirects stdout. This function never runs the actual CLI.
		const result = spawnSync(
			"bash",
			["--noprofile", "--norc", "-c", `${program}() { printf '%s\\0' "$@" >&3; }\n${command}`],
			{
				cwd: scratch,
				env: { PATH: process.env.PATH, TMPDIR: tmpdir() },
				stdio: ["ignore", "pipe", "pipe", "pipe"],
			},
		);
		strictEqual(result.status, 0, result.stderr?.toString());
		return result.output[3]?.toString().split("\0").slice(0, -1) ?? [];
	}

	it("ignores commented help and version text without losing later literal mutations", () => {
		const main = engine();
		const worker = createWorkerSafety({ cwd: scratch });
		for (const [command, argv] of [
			["pancode interop adopt claude-code --yes # --help", ["interop", "adopt", "claude-code", "--yes"]],
			["pancode interop adopt claude-code --yes # -v", ["interop", "adopt", "claude-code", "--yes"]],
			["pancode archive import ./archive.json # --help", ["archive", "import", "./archive.json"]],
			["pancode archive import ./archive.json # --version", ["archive", "import", "./archive.json"]],
			["# --help\npancode interop adopt claude-code --yes # -v", ["interop", "adopt", "claude-code", "--yes"]],
			[
				"pancode interop --help # comment\npancode interop adopt claude-code --yes",
				["interop", "--help", "interop", "adopt", "claude-code", "--yes"],
			],
			["pancode archive import './archive#suffix.json' # --help", ["archive", "import", "./archive#suffix.json"]],
		] as const) {
			deepStrictEqual(shellArgv(command), argv, command);
			for (const policy of [main, worker])
				assertMutationRule(policy, command, argv[0] === "archive" ? "hub-confirm" : "settings-authority");
		}
	});

	it("reads help from CLI words rather than redirections or another shell command", () => {
		const main = engine();
		const worker = createWorkerSafety({ cwd: scratch });
		for (const [command, argv] of [
			["pancode interop adopt claude-code --yes > --help", ["interop", "adopt", "claude-code", "--yes"]],
			["pancode archive > --version import ./archive.json", ["archive", "import", "./archive.json"]],
			["2> --help pancode interop adopt claude-code --yes", ["interop", "adopt", "claude-code", "--yes"]],
			["pancode interop ad\\\nopt claude-code --yes", ["interop", "adopt", "claude-code", "--yes"]],
			["pancode interop adopt claude-code --yes & pancode --help; wait", null],
		] as const) {
			const actual = shellArgv(command);
			if (argv !== null) deepStrictEqual(actual, argv, command);
			else strictEqual(actual.includes("adopt"), true, command);
			for (const policy of [main, worker])
				assertMutationRule(policy, command, argv?.[0] === "archive" ? "hub-confirm" : "settings-authority");
		}
	});

	it("fails execution closed under an invalid project policy without blocking normal reads", () => {
		writeFileSync(join(scratch, ".pancode", "safety.yaml"), "version: 1\nzeroAccessPaths:\n  - /etc\n");
		const policy = engine();
		strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command: "npm test" } }).kind, "block");
		strictEqual(policy.evaluate({ tool: ToolNames.Read, args: { path: ".env" } }).kind, "block");
		strictEqual(policy.evaluate({ tool: ToolNames.Read, args: { path: "notes.txt" } }).kind, "allow");
	});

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

	function approveSafety() {
		const reviewed = captureProjectSurface(scratch, "safety");
		strictEqual(reviewed.contentHash !== null, true);
		recordProjectSurfaceTrust(scratch, "safety", reviewed.contentHash as string);
	}

	it("fails closed when an approved safety.yaml becomes unreadable, without trusting moved or unapproved files", () => {
		const policyFile = join(scratch, ".pancode", "safety.yaml");
		// Unapproved unreadable policy cannot acquire authority to fail closed.
		mkdirSync(policyFile);
		strictEqual(createSafetyPolicyEngine({ cwd: scratch }).informationFlow().refusal, null);
		rmSync(policyFile, { recursive: true, force: true });

		// Approve the workspace's canonical .pancode/safety.yaml.
		writeFileSync(policyFile, "version: 1\n");
		approveSafety();

		// Replacing it with a directory (EISDIR, hash === null) fails both execution and flow closed.
		rmSync(policyFile);
		mkdirSync(policyFile);
		const eisdirEngine = createSafetyPolicyEngine({ cwd: scratch });
		strictEqual(
			eisdirEngine.evaluate({ tool: ToolNames.Bash, args: { command: "pwd" } }).reasonCode,
			"project-policy-invalid",
		);
		strictEqual(eisdirEngine.informationFlow().refusal?.includes("pancode config trust safety"), true);
		rmSync(policyFile, { recursive: true, force: true });

		// chmod 000 (EACCES, hash === null) fails closed when not running as root.
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			writeFileSync(policyFile, "version: 1\n");
			chmodSync(policyFile, 0o000);
			try {
				const eaccesEngine = createSafetyPolicyEngine({ cwd: scratch });
				strictEqual(
					eaccesEngine.evaluate({ tool: ToolNames.Bash, args: { command: "pwd" } }).reasonCode,
					"project-policy-invalid",
				);
				const refusal = eaccesEngine.informationFlow().refusal ?? "";
				strictEqual(refusal.includes("cannot read project safety policy"), true, refusal);
				strictEqual(refusal.includes("pancode config trust safety"), true, refusal);
			} finally {
				chmodSync(policyFile, 0o600);
			}
			rmSync(policyFile);

			// Replacing it with a symlink to an unreadable file outside the canonical safety path is not treated as approved.
			const other = join(scratch, "other.yaml");
			writeFileSync(other, "version: 1\n");
			chmodSync(other, 0o000);
			symlinkSync(other, policyFile);
			try {
				strictEqual(createSafetyPolicyEngine({ cwd: scratch }).informationFlow().refusal, null);
			} finally {
				chmodSync(other, 0o600);
			}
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

	it("typed reads refuse every path the shell sandbox masks, and the process environment", () => {
		for (const secret of [
			...workerSecretPaths(home),
			join(home, ".config", "gh", "hosts.yml"),
			// Local services' tokens and keys, which reach a process running as the operator over loopback.
			join(home, ".local", "share", "jupyter", "runtime", "kernel-1.json"),
			join(home, ".jupyter", "jupyter_server_config.json"),
			join(home, ".ipython", "profile_default", "security", "ipcontroller-client.json"),
			join(home, ".config", "code-server", "config.yaml"),
			// Browser profiles, editor secret stores and other tools' and agents' token files.
			join(home, ".mozilla", "firefox", "abcd.default-release", "cookies.sqlite"),
			join(home, "snap", "firefox", "common", ".mozilla", "firefox", "abcd.default", "logins.json"),
			join(home, ".config", "google-chrome", "Default", "Cookies"),
			join(home, ".config", "chromium", "Default", "Login Data"),
			join(home, ".config", "BraveSoftware", "Brave-Browser", "Default", "Cookies"),
			join(home, ".config", "microsoft-edge", "Default", "Cookies"),
			join(home, ".config", "Code", "User", "globalStorage", "state.vscdb"),
			join(home, ".vscode-server", "data", "User", "globalStorage", "state.vscdb"),
			join(home, ".gem", "credentials"),
			join(home, ".config", "glab-cli", "config.yml"),
			join(home, ".oci", "config"),
			join(home, ".config", "doctl", "config.yaml"),
			join(home, ".s3cfg"),
			join(home, ".boto"),
			join(home, ".config", "containers", "auth.json"),
			join(home, ".config", "litellm", "config.yaml"),
			join(home, ".wakatime.cfg"),
			join(home, ".copilot", "config.json"),
			join(home, ".local", "share", "opencode", "auth.json"),
			join(home, ".aider.conf.yml"),
			join(home, ".continue", "config.yaml"),
			join(home, ".qwen", "oauth_creds.json"),
			join(home, ".factory", "auth.json"),
			join(home, ".local", "share", "amp", "secrets.json"),
			join(home, ".grok", "user-settings.json"),
			join(home, ".mcp-auth", "tokens.json"),
			join(home, ".config", "syncthing", "config.xml"),
			join(home, ".ollama", "id_ed25519"),
			"/proc/self/environ",
			`/proc/self/task/${process.pid}/environ`,
		]) {
			strictEqual(kind({ tool: ToolNames.Read, args: { path: secret } }), "block", secret);
		}
	});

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

	it("refuses a path argument longer than any real path without walking it", () => {
		const long = Array.from({ length: 50_000 }, () => "a").join("/");
		strictEqual(kind({ tool: ToolNames.Read, args: { path: long } }), "block");
		strictEqual(kind({ tool: ToolNames.Bash, args: { command: `cat ${long}` } }, "yolo"), "block");
		const content = JSON.stringify(Array.from({ length: 900 }, (_, i) => `https://example.test/a/b/c/d/${i}`));
		strictEqual(kind({ tool: ToolNames.Write, args: { path: "out.json", content } }, "yolo"), "allow");
	});
});

it("review round 2 G: combined and abbreviated destructive git flags cannot bypass rules", () => {
	const engine = createSafetyPolicyEngine({ cwd: process.cwd() });
	for (const command of ["git clean -xfd", "git reset --har", "git push --forc"])
		for (const level of ["default", "yolo"] as const)
			strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, "block", command);
});

it("review round 2 G: checkout discard forms and force push refspecs are gated", () => {
	const engine = createSafetyPolicyEngine({ cwd: process.cwd() });
	for (const [command, expected] of [
		["git checkout .", "ask"],
		["git checkout -f", "ask"],
		["git push origin +main", "block"],
	] as const)
		for (const level of ["default", "yolo"] as const)
			strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, expected, command);
});

it("git clean path operands cannot masquerade as a dry-run flag", () => {
	const engine = createSafetyPolicyEngine({ cwd: process.cwd() });
	for (const level of ["default", "yolo"] as const) {
		strictEqual(engine.evaluate({ tool: "bash", args: { command: "git clean -fd -- -n" } }, level).kind, "block");
		strictEqual(engine.evaluate({ tool: "bash", args: { command: "git clean -fd -- --dry-run" } }, level).kind, "block");
	}
});

// BT-002, with ORCH-003 as supporting evidence. A damage-control rule anchored
// with `$` only sees the end of the whole command string, so a chained
// `git restore . && echo RESTORED` hid its destructive segment: at yolo it ran
// with no card and discarded a dirty tracked edit, and the audit recorded
// `bash-shell-operators` rather than the damage-control rail. The same hole is
// open behind `;`, `|`, a redirection, a newline, a `$(...)` substitution and
// `sh -c`. Rules are checked against each executable segment now.
const engine = createSafetyPolicyEngine({ cwd: process.cwd() });

type Posture = "default" | "yolo" | "confirmed";

interface Row {
	/** The old per-case test title, so a failure reads as it did. */
	name: string;
	commands: string[];
	postures: Posture[];
	/** `ask` must come from the damage-control rail; `ruleId` pins which rule decided. */
	kind: "ask" | "block" | "allow";
	ruleId?: string;
}

const BOTH: Posture[] = ["default", "yolo"];

const rows: Row[] = [
	// The verbatim command from the BT-002 repro, which discarded `lib/math.js`.
	{
		name: "BT-002: the chained restore asks at both levels through the damage-control rail",
		commands: ["git restore . && echo RESTORED", 'git restore . && echo "EXIT:$?"'],
		postures: BOTH,
		kind: "ask",
	},
	{
		name: "every shell operator that can follow a damage-control command still asks",
		commands: [
			"git restore .; echo done",
			"git restore . || true",
			"git restore . > /dev/null",
			"git restore .|cat",
			"git restore .\necho ok",
			"git restore . # keep going",
			"echo ready && git restore . && echo done",
			"git checkout -- . && echo ok",
		],
		postures: BOTH,
		kind: "ask",
	},
	// ORCH-005 covers the double-quoted form in damage-control-scan-args.test.ts.
	{
		name: "a damage-control command hidden in a substitution or an inner shell still asks",
		commands: ["$(git restore .)", "echo $(git restore .)", 'sh -c "git restore ."', "bash -c 'git restore .'"],
		postures: BOTH,
		kind: "ask",
	},
	// BT-002 `suspect`: spellings of "restore everything" that the anchored
	// pattern never covered, chained and bare.
	{
		name: "the pathspec spellings of a whole-worktree restore ask too",
		commands: [
			"git restore ./",
			"git restore -- .",
			"git restore --worktree .",
			"git restore :/",
			"git restore ./ && echo ok",
			"git restore -- . ; echo ok",
		],
		postures: BOTH,
		kind: "ask",
	},
	{
		name: "a one-shot confirmation admits the chained command",
		commands: ["git restore . && echo RESTORED"],
		postures: ["confirmed"],
		kind: "allow",
	},
	// Hard blocks are not part of the ask rail. Chaining must not soften one, and
	// the segment scan must not turn one into a mere confirmation.
	{
		name: "hard blocks stay blocks behind every operator",
		commands: [
			"rm -rf build && echo ok",
			"echo ready && git reset --hard HEAD~1",
			"git clean -fd; echo ok",
			'sh -c "rm -rf build"',
			"git push --force origin main | cat",
		],
		postures: ["yolo"],
		kind: "block",
	},
	// F1: an earlier confirmation rule matched the first segment and hid the hard
	// block on the second, so a confirmed posture admitted the project deletion.
	{
		name: "F1: a hard block in a later segment outranks an earlier confirmation rule",
		commands: [
			"gcloud iam policies list; firebase projects:delete example",
			"gcloud iam policies list && firebase projects:delete example",
		],
		postures: ["default", "yolo", "confirmed"],
		kind: "block",
		ruleId: "firebase-projects-delete",
	},
	// Segments come from the original text, so a rule cannot fire on a word that
	// only looks like a command inside a quoted argument.
	{
		name: "quoted text that merely spells a damage-control command does not ask",
		commands: ['echo "git restore ."', "echo 'git restore . && x'", "git commit -m 'git restore .'"],
		postures: ["yolo"],
		kind: "allow",
	},
	{
		name: "ordinary chained work still runs without a confirmation",
		commands: ["git status --short && echo ok", "cd pkg && ls -la", "echo one; echo two"],
		postures: ["yolo"],
		kind: "allow",
	},
];

test("damage-control rules judge every executable segment of a shell command", () => {
	for (const row of rows) {
		for (const command of row.commands) {
			for (const posture of row.postures) {
				const decision = engine.evaluate({ tool: ToolNames.Bash, args: { command, cwd: "." } }, posture);
				const label = `${row.name}: ${posture} ${JSON.stringify(command)}: ${decision.reasonCode}`;
				strictEqual(decision.kind, row.kind, label);
				if (row.kind === "ask") strictEqual(decision.reasonCode.startsWith("damage-control:"), true, label);
				if (row.ruleId !== undefined) strictEqual(decision.ruleId, row.ruleId, label);
			}
		}
	}
});
