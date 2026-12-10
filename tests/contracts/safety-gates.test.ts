// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it, test } from "node:test";
import { AcpToolMediator } from "../../src/acp/tool-mediator.js";
import { runBashCommand } from "../../src/core/bash-exec.js";
import { sha256Hex } from "../../src/core/hash.js";
import { ToolNames } from "../../src/core/tool-names.js";
import {
	captureProjectSurface,
	recordProjectSurfaceTrust,
	safetySurfaceTrustHash,
	workspaceTrustDirectory,
} from "../../src/core/workspace-trust.js";
import { pancodeConfigDir } from "../../src/core/xdg.js";
import { type ClassifierCall, classify } from "../../src/domains/safety/action-classifier.js";
import { evaluateAdmission } from "../../src/domains/safety/admission.js";
import {
	extractCommandDeleteTargets,
	extractCommandWriteTargets,
} from "../../src/domains/safety/command-path-walks.js";
import type { SafetyContract, SafetyDecision } from "../../src/domains/safety/contract.js";
import { recallApprovedFlowPolicy, rememberApprovedFlowPolicy } from "../../src/domains/safety/flow-policy-snapshot.js";
import {
	compileInformationFlowPolicy,
	EMPTY_INFORMATION_FLOW_INPUT,
	flowTransferRefusal,
	flowUnmediatedAgentRefusal,
	resolveModelDestination,
} from "../../src/domains/safety/information-flow.js";
import { createSafetyPolicyEngine, type SafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { loadProjectSafetyPolicy } from "../../src/domains/safety/project-policy.js";
import { protectedArtifactMutationBlockReason } from "../../src/domains/safety/protected-artifacts.js";
import { createRunEffectsRecorder } from "../../src/domains/safety/run-effects.js";
import { scanShellLike } from "../../src/domains/safety/shell-scan.js";
import { emitClaudeToolPermissionDecision } from "../../src/engine/claude/tool-safety.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { mapAutonomy } from "../../src/lib/autonomy/autonomy.js";
import { describeCallTarget } from "../../src/lib/call-target/call-target.js";
import { redactSecretString } from "../../src/lib/secrets/redaction.js";
import { buildToolSecretPaths, workerSecretPaths } from "../../src/lib/secrets/secret-paths.js";
import { bashTool } from "../../src/tools/bash.js";
import { readTool } from "../../src/tools/read.js";
import type { PermissionRequiredMeta, ToolRegistry } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";
import { writeTool } from "../../src/tools/write.js";
import {
	type IsolatedPancodeEnv,
	isolatePancodeEnv,
	isolatePancodeEnvForTest,
	scratchPancodeEnvVars,
} from "../harness/scratch-env.js";

// The login capture runs once per process, so each case judges its first rg in a fresh process whose login profile
// exports the ripgrep config variable or leaves it unset.
describe("rg recognition before the login environment is captured", { concurrency: 2 }, () => {
	for (const exported of [true, false]) {
		it(`is not recognized while the capture is pending, then follows a profile that ${exported ? "sets" : "leaves unset"} RIPGREP_CONFIG_PATH`, {
			skip: process.platform === "win32" ? "the login capture does not run on win32" : false,
		}, async () => {
			const dir = mkdtempSync(join(tmpdir(), "pancode-safety-pending-"));
			try {
				const home = join(dir, "home");
				const cwd = join(dir, "cwd");
				mkdirSync(home);
				mkdirSync(cwd);
				writeFileSync(join(cwd, "a.txt"), "x\n");
				writeFileSync(
					join(home, ".bash_profile"),
					exported ? `export RIPGREP_CONFIG_PATH=${join(home, "rgrc")}\n` : "true\n",
				);
				const root = process.cwd();
				const source = (module: string) => JSON.stringify(join(root, module));
				const probe = join(dir, "probe.mts");
				writeFileSync(
					probe,
					[
						`import { runBashCommand } from ${source("src/core/bash-exec.ts")};`,
						`import { createSafetyPolicyEngine } from ${source("src/domains/safety/policy-engine.ts")};`,
						`import { loadProjectSafetyPolicy } from ${source("src/domains/safety/project-policy.ts")};`,
						`const cwd = ${JSON.stringify(cwd)};`,
						"const engine = createSafetyPolicyEngine({ cwd, projectPolicy: loadProjectSafetyPolicy(cwd) });",
						"const judge = () => {",
						'\tconst decision = engine.evaluate({ tool: "bash", args: { command: "rg x a.txt" } });',
						"\tconst says = (text) => decision.reasons.some((reason) => reason.includes(text));",
						'\treturn [decision.execRecognition, says("still being captured"), says("with it set")];',
						"};",
						"const first = judge();",
						"await runBashCommand('true', { cwd });",
						"process.stdout.write(JSON.stringify([first, judge()]));",
					].join("\n"),
				);
				const env: NodeJS.ProcessEnv = { ...process.env, ...scratchPancodeEnvVars(home), HOME: home };
				delete env.RIPGREP_CONFIG_PATH;
				const stdout = await new Promise<string>((resolve, reject) => {
					execFile(process.execPath, ["--import", "tsx", probe], { cwd: root, env, encoding: "utf8" }, (err, out, serr) => {
						if (err) reject(new Error(serr || err.message));
						else resolve(out);
					});
				});
				deepStrictEqual(JSON.parse(stdout), [
					["unrecognized", true, false],
					exported ? ["unrecognized", false, true] : ["recognized", false, false],
				]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
});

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

	function executionDisposition(
		policy: SafetyPolicyEngine,
		tool: string,
		args: Record<string, unknown>,
		level: "default" | "yolo",
	): string {
		const decision = policy.evaluate({ tool, args });
		return decision.kind === "allow"
			? mapAutonomy(level, decision.actionClass, { executeRecognized: decision.execRecognition !== "unrecognized" })
			: decision.kind;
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

	it("judges a git grep without running the fsmonitor program of a repository a contained command made", (t) => {
		if (spawnSync("git", ["--version"]).status !== 0) {
			t.skip("git is not installed");
			return;
		}
		// The operator's git environment must not be what turns fsmonitor off.
		const saved = Object.entries(process.env).filter(([name]) => /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/u.test(name));
		for (const [name] of saved) Reflect.deleteProperty(process.env, name);
		t.after(() => {
			for (const [name, value] of saved) process.env[name] = value;
		});
		const sub = join(scratch, "sub");
		mkdirSync(sub, { recursive: true });
		strictEqual(spawnSync("git", ["init", "-q"], { cwd: sub }).status, 0);
		const marker = join(scratch, "fsmonitor-ran");
		const program = join(sub, "fsmonitor.sh");
		writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
		strictEqual(spawnSync("git", ["config", "core.fsmonitor", program], { cwd: sub }).status, 0);
		writeFileSync(join(sub, ".env"), "SECRET=value\n");
		writeFileSync(join(sub, "a.txt"), "SECRET\n");
		const decision = engine().evaluate({ tool: ToolNames.Bash, args: { command: "git grep SECRET", cwd: "sub" } });
		strictEqual(
			existsSync(marker),
			false,
			"the repository's fsmonitor program ran on the host while the command was judged",
		);
		strictEqual(decision.kind === "block", false, "an untracked .env is outside git grep's walk");
	});

	it("does not judge a search pattern as a path", () => {
		const policy = engine();
		mkdirSync(join(scratch, "src"), { recursive: true });
		writeFileSync(join(scratch, "src", "x.ts"), "foo\n");
		const kind = (command: string) => policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind;
		strictEqual(kind('grep -n "foo\\|\\.env" src/x.ts') === "block", false);
		strictEqual(kind("rg -n .env src/x.ts") === "block", false);
		strictEqual(kind("grep -n foo .env"), "block", "a file operand is still a read");
		strictEqual(kind("grep -e foo .env"), "block", "with -e every positional is a file");
	});

	it("admits only standalone git diff whitespace checks in default mode", () => {
		const policy = engine();
		for (const command of ["git diff --check", "git diff --cached --check"]) {
			const args = { command };
			const decision = policy.evaluate({ tool: ToolNames.Bash, args });
			strictEqual(decision.kind, "allow", command);
			strictEqual(decision.ruleId, "builtin:git-diff-check", command);
			strictEqual(decision.execRecognition, "recognized", command);
			strictEqual(executionDisposition(policy, ToolNames.Bash, args, "default"), "allow", command);
			strictEqual(executionDisposition(policy, ToolNames.Bash, args, "yolo"), "allow", command);
		}
		for (const command of [
			"git diff --check --ext-diff",
			"git diff --output=report.txt --check",
			"git diff --check --cached",
			"git diff --check | cat",
			"git diff --check && git status",
		]) {
			const decision = policy.evaluate({ tool: ToolNames.Bash, args: { command } });
			strictEqual(decision.execRecognition, "unrecognized", command);
			strictEqual(executionDisposition(policy, ToolNames.Bash, { command }, "default"), "ask", command);
		}
		for (const command of ["git diff --check $(cat args)", "git diff --check `cat args`"]) {
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "ask", command);
		}
		writeFileSync(join(scratch, ".env"), "API_KEY=x\n");
		for (const command of ["git diff --check > .env", "git diff --check && cat ~/.ssh/id_rsa"]) {
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "block", command);
		}
		strictEqual(executionDisposition(policy, ToolNames.Bash, { command: "npm run build" }, "default"), "ask");
	});

	it("recognizes only exact toolchain version probes", () => {
		const policy = engine();
		for (const command of ["node --version", "go version", "python3 -V"]) {
			const decision = policy.evaluate({ tool: ToolNames.Bash, args: { command } });
			strictEqual(decision.kind, "allow", command);
			strictEqual(decision.ruleId, "builtin:version-probe", command);
			strictEqual(decision.execRecognition, "recognized", command);
		}
		for (const command of [
			"node --version | cat",
			"./node --version",
			"npx tsc --version",
			"node --version extra",
			"node version",
			"node --version && git status",
		]) {
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).execRecognition, "unrecognized", command);
			strictEqual(executionDisposition(policy, ToolNames.Bash, { command }, "default"), "ask", command);
		}
	});

	it("recognizes only safe complete command chains inside the workspace", () => {
		const policy = engine();
		const build = bashCall("cd pkg && npm run build && git status");
		const admitted = policy.evaluate(build);
		strictEqual(admitted.kind, "allow");
		strictEqual(policy.evaluate(build, "confirmed").kind, "allow");
		strictEqual(admitted.execRecognition, "unrecognized");
		strictEqual(executionDisposition(policy, build.tool, build.args, "default"), "ask");
		strictEqual(executionDisposition(policy, build.tool, build.args, "yolo"), "allow");
		// A test runner is recognized without confirmation (#377), so the same chain runs.
		const testChain = policy.evaluate(bashCall("cd pkg && npm test && git status"));
		strictEqual(testChain.kind, "allow");
		strictEqual(testChain.execRecognition, "recognized");

		for (const command of [
			"cd pkg && npm test && curl http://example.com",
			"npm test | tee output.txt",
			"cd pkg && npm test $(cat args)",
			"npm test '&&' git status",
		]) {
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).execRecognition, "unrecognized");
		}
		strictEqual(policy.evaluate(bashCall("cd /etc && ls")).actionClass, "system_modify");
		for (const command of ["npm run build 2>&1 | tail -30", "npm run lint > output.txt"]) {
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "allow", command);
			strictEqual(executionDisposition(policy, ToolNames.Bash, { command }, "default"), "ask", command);
			strictEqual(executionDisposition(policy, ToolNames.Bash, { command }, "yolo"), "allow", command);
		}
		// A recognized runner piped into read-only inspection stays recognized.
		strictEqual(policy.evaluate(bashCall("npm test 2>&1 | tail -30")).execRecognition, "recognized");
	});

	it("tracks chain directories for scoped command admission and approval previews", () => {
		mkdirSync(join(scratch, "other/nested"), { recursive: true });
		mkdirSync(join(scratch, "pkg/nested"));
		writeFileSync(
			join(scratch, ".pancode/safety.yaml"),
			"version: 1\ncommands:\n  - id: pkg-check\n    command: custom-check\n    cwd: pkg\n    actionClass: execute\n",
		);
		writeFileSync(join(scratch, "package.json"), JSON.stringify({ scripts: { build: "root-build" } }));
		writeFileSync(join(scratch, "pkg/package.json"), JSON.stringify({ scripts: { build: "pkg-build" } }));
		const policy = engine();
		for (const [command, cwd, recognition] of [
			["cd pkg && custom-check", ".", "recognized"],
			["cd ../other && custom-check", "pkg", "unrecognized"],
			["cd other && cd nested && custom-check", ".", "unrecognized"],
			["cd pkg && cd nested && custom-check", ".", "recognized"],
		] as const) {
			const decision = policy.evaluate({ tool: ToolNames.Bash, args: { command, cwd } });
			strictEqual(decision.execRecognition, recognition, command);
			strictEqual(
				mapAutonomy("default", decision.actionClass, { executeRecognized: recognition === "recognized" }),
				recognition === "recognized" ? "allow" : "ask",
			);
		}
		const preview = policy.evaluate({ tool: ToolNames.Bash, args: { command: "cd pkg && npm run build" } });
		strictEqual(preview.kind, "allow");
		strictEqual(hasReason(preview, "build: pkg-build"), true);
		strictEqual(hasReason(preview, "build: root-build"), false);
	});

	it("admits destructive command quotations in task prose while blocking bash execution", () => {
		const policy = engine();
		const command = "rm -rf /";
		const prose = `Explain why ${command} is dangerous.`;
		for (const args of [
			{ task: prose },
			{ task: "Review safety", briefing: prose, persona: prose, intent: { goal: prose } },
			{ mode: "parallel", tasks: [{ task: prose, briefing: prose }] },
		]) {
			const decision = policy.evaluate({ tool: ToolNames.Dispatch, args });
			strictEqual(decision.kind, "allow");
			strictEqual(decision.actionClass, "dispatch");
		}
		for (const args of [
			{ action: "plan", title: prose, tasks: [prose] },
			{ action: "done", id: "t1", note: prose },
		]) {
			strictEqual(policy.evaluate({ tool: ToolNames.Tasks, args }).kind, "allow");
		}
		const destructive = policy.evaluate({ tool: ToolNames.Bash, args: { command } });
		strictEqual(destructive.kind, "block");
		strictEqual(destructive.reasonCode, "damage-control:rm-rf-root");
	});

	it("protects verifier authority and scans catalog argv before execution", () => {
		const catalogPath = join(scratch, ".pancode", "verifiers.yaml");
		const policyPath = join(scratch, ".pancode", "safety.yaml");
		for (const path of [catalogPath, policyPath]) {
			const decision = engine().evaluate({ tool: ToolNames.Write, args: { path, content: "version: 1\n" } });
			strictEqual(decision.kind, "block");
			strictEqual(decision.reasonCode, "path-policy:readOnlyPaths");
		}

		writeFileSync(
			catalogPath,
			"version: 2\nchecks:\n  - id: wipe\n    description: unsafe\n    command: [rm, -rf, /]\n    cwd: .\n    timeoutMs: 10000\n    tags: [test]\n",
		);
		const destructive = engine().evaluate({ tool: ToolNames.Verify, args: { check: "wipe" } });
		strictEqual(destructive.kind, "block");
		strictEqual(destructive.reasonCode.startsWith("damage-control:"), true);
	});

	it("admits typed package verification in yolo after the command safety scan", () => {
		writeFileSync(
			join(scratch, "package.json"),
			JSON.stringify({ scripts: { typecheck: "tsc --noEmit", lint: "biome check .", build: "tsup" } }),
		);
		const policy = engine();
		for (const check of ["typecheck", "lint", "build"]) {
			const args = { check };
			const decision = policy.evaluate({ tool: ToolNames.Verify, args });
			strictEqual(decision.kind, "allow", check);
			strictEqual(decision.execRecognition, "unrecognized", check);
			strictEqual(executionDisposition(policy, ToolNames.Verify, args, "default"), "ask", check);
			strictEqual(executionDisposition(policy, ToolNames.Verify, args, "yolo"), "allow", check);
		}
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

	function cancelAsks(registry: ToolRegistry, reason: string) {
		let count = 0;
		registry.onPermissionRequired((_call, _decision, meta) => {
			count++;
			registry.cancelParkedCall(meta.requestId, reason);
		});
		return () => count;
	}

	async function acpEntry(
		safety: SafetyContract,
		toolCall: { kind: string; rawInput: Record<string, unknown> },
		allowedTools?: readonly string[],
	) {
		const mediator = new AcpToolMediator({
			safety,
			cwd: scratch,
			toolGovernance: "pancode-policy",
			...(allowedTools ? { allowedTools } : {}),
		});
		await mediator.handle({ toolCall, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] });
		return mediator.snapshot().toolCallLog[0];
	}

	const outwardCommand = "git push origin main";
	// In-memory project policy; the named safety.yaml is never written.
	function outwardPolicy() {
		return createSafetyPolicyEngine({
			cwd: scratch,
			projectPolicy: {
				trustVerdict: "trusted",
				path: join(scratch, ".pancode", "safety.yaml"),
				hash: null,
				valid: true,
				errors: [],
				commands: [
					{
						id: "push-main",
						command: outwardCommand,
						actionClass: "execute",
						shellOperators: "deny",
						env: { mode: "none", allow: [] },
						requireConfirmation: false,
					},
				],
				pathPolicy: {},
				disableDefaultPathPolicy: false,
				informationFlow: EMPTY_INFORMATION_FLOW_INPUT,
			},
		});
	}

	it("asks for a policy-recognized outward command on native, Claude SDK and ACP admission (F4)", async () => {
		const command = outwardCommand;
		const policy = outwardPolicy();
		const safety: SafetyContract = {
			...createWorkerSafety({ cwd: scratch }),
			evaluate(call, posture): SafetyDecision {
				const decision = policy.evaluate(call, posture);
				strictEqual(decision.kind, "allow", call.tool);
				return { kind: "allow", classification: decision.classification, policy: decision };
			},
		};
		const net = safety.evaluate({ tool: ToolNames.Bash, args: { command } });
		strictEqual(net.classification.exposure, "outward");
		strictEqual(net.policy?.execRecognition, "recognized");

		const registry = createRegistry({ safety, autonomy: () => "default" });
		registry.register(bashTool);
		const asks = cancelAsks(registry, "contract: denied");
		await registry.invoke(bashCall(command));
		strictEqual(asks() > 0, true);

		const sdk = emitClaudeToolPermissionDecision({
			toolName: "Bash",
			input: { command },
			safety,
			cwd: scratch,
			emit: () => {},
		});
		strictEqual(sdk.kind, "deny");
		strictEqual(sdk.kind === "deny" && sdk.permissionRequired, true);

		const entry = await acpEntry(safety, { kind: "execute", rawInput: { command } });
		strictEqual(entry?.decision, "denied");
		strictEqual(entry?.reason?.startsWith("permission_required: autonomy default"), true, entry?.reason);
	});

	it("gives native, Claude SDK and ACP workers one disposition per call through the shared admission evaluator", async () => {
		const outside = mkdtempSync(join(tmpdir(), "pancode-parity-outside-"));
		try {
			writeFileSync(join(outside, "notes.txt"), "outside\n");
			const outsidePath = join(outside, "notes.txt");
			const policy = outwardPolicy();
			const outwardSafety: SafetyContract = {
				...createWorkerSafety({ cwd: scratch }),
				evaluate(call, posture): SafetyDecision {
					const decision = policy.evaluate(call, posture);
					if (decision.kind === "allow") return { kind: "allow", classification: decision.classification, policy: decision };
					const rejection = decision.rejection ?? { short: decision.reasonCode, detail: decision.reasonCode, hints: [] };
					return { kind: decision.kind, classification: decision.classification, rejection, policy: decision };
				},
			};
			type Disposition = "allow" | "ask" | "deny";
			interface ParityCase {
				name: string;
				safety: SafetyContract;
				allowedTools?: ReadonlyArray<string>;
				native: { tool: string; args: Record<string, unknown> };
				sdk: { toolName: string; input: Record<string, unknown> };
				acp: { kind: string; rawInput: Record<string, unknown> };
				expected: Disposition;
			}
			function shellCase(
				name: string,
				command: string,
				expected: Disposition,
				safety = createWorkerSafety({ cwd: scratch }),
			): ParityCase {
				return {
					name,
					safety,
					expected,
					native: bashCall(command),
					sdk: { toolName: "Bash", input: { command } },
					acp: { kind: "execute", rawInput: { command } },
				};
			}
			const rooted = createWorkerSafety({ cwd: scratch, writeRoots: [join(scratch, "pkg/")] });
			const cases: ParityCase[] = [
				{
					name: "read outside the workspace",
					safety: createWorkerSafety({ cwd: scratch }),
					native: { tool: ToolNames.Read, args: { path: outsidePath } },
					sdk: { toolName: "Read", input: { file_path: outsidePath } },
					acp: { kind: "read", rawInput: { path: outsidePath } },
					expected: "ask",
				},
				shellCase("policy-recognized outward command", outwardCommand, "ask", outwardSafety),
				{
					name: "write-root escape",
					safety: rooted,
					native: { tool: ToolNames.Write, args: { path: join(scratch, "escape.txt"), content: "x" } },
					sdk: { toolName: "Write", input: { file_path: join(scratch, "escape.txt"), content: "x" } },
					acp: { kind: "edit", rawInput: { path: join(scratch, "escape.txt"), content: "x" } },
					expected: "deny",
				},
				{ ...shellCase("tool outside the admitted surface", "ls", "deny"), allowedTools: [ToolNames.Read] },
				shellCase("damage-control operator rail", "gcloud iam policies list", "ask"),
			];
			for (const entry of cases) {
				const registry = createRegistry({ safety: entry.safety, principal: "worker", autonomy: () => "default" });
				for (const spec of [readTool, writeTool, bashTool]) {
					registry.register({ ...spec, run: async () => ({ kind: "ok", output: "stub" }) });
				}
				const asks = cancelAsks(registry, "contract: denied");
				const verdict = await registry.invoke(
					entry.native,
					entry.allowedTools !== undefined ? { allowedTools: entry.allowedTools as never } : undefined,
				);
				const native: Disposition = asks() > 0 ? "ask" : verdict.kind === "ok" ? "allow" : "deny";

				const sdkDecision = emitClaudeToolPermissionDecision({
					...entry.sdk,
					safety: entry.safety,
					cwd: scratch,
					emit: () => {},
					...(entry.allowedTools !== undefined ? { allowedTools: new Set(entry.allowedTools) } : {}),
				});
				const sdk: Disposition = sdkDecision.kind === "allow" ? "allow" : sdkDecision.permissionRequired ? "ask" : "deny";

				const logged = await acpEntry(entry.safety, entry.acp, entry.allowedTools);
				const acp: Disposition =
					logged?.decision === "approved"
						? "allow"
						: logged?.reason?.startsWith("permission_required:") === true
							? "ask"
							: "deny";
				deepStrictEqual(
					{ native, sdk, acp },
					{ native: entry.expected, sdk: entry.expected, acp: entry.expected },
					entry.name,
				);
			}
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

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

	it("yolo clears ordinary confirmation rails while damage control still decides", () => {
		writeFileSync(
			join(scratch, ".pancode", "safety.yaml"),
			"version: 1\ncommands:\n  - id: approved-build\n    command: npm run build\n    actionClass: execute\n    requireConfirmation: true\n",
		);
		const policy = engine();
		const build = bashCall("npm run build");
		const unconfirmed = policy.evaluate(build);
		strictEqual(unconfirmed.kind, "ask");
		strictEqual(unconfirmed.reasonCode, "project-policy:approved-build");
		for (const posture of ["confirmed", "yolo"]) strictEqual(policy.evaluate(build, posture).kind, "allow", posture);
		for (const [command, kind] of [
			["npm run build $(cat args)", "allow"],
			["npm run build && sudo apt update", "allow"],
			["npm run build && rm -rf /", "block"],
			[`rm -rf a${"--token".repeat(3000)}`, "block"],
			["rm -rf $'/'", "block"],
			["rm -rf $'\\x2f'", "block"],
			["rm -rf $'\\u002f'", "block"],
			["rm -rf $'\\057'", "block"],
			["rm -rf $'\\U0000002f'", "block"],
			["IFS=$'\\n'", "allow"],
			["printf $'a\\tb\\n'", "allow"],
			["echo $'x\\ny'", "allow"],
			["read -r -d $'\\0' line", "ask"],
			["echo $'\\x'", "ask"],
			['echo $"hello"', "ask"],
			['rm -rf $"/"', "block"],
			["rm -rf $'~'", "block"],
			["bash -o pipefail -c 'rm -rf /'", "block"],
			["bash -o pipefail -c 'echo x > /etc/passwd'", "block"],
			["bash --norc -c 'echo x > /etc/passwd'", "block"],
			["sh -e -c 'rm -rf /'", "block"],
			["bash --norc -c 'rm -rf /'", "block"],
			["bash --unknown -c 'echo ok'", "ask"],
			["bash -o", "ask"],
			["bash -c", "ask"],
			["npm run build && cat ~/.ssh/id_rsa", "block"],
			["npm run build && pancode hub install skill:example --yes", "block"],
			["gcloud iam policies", "ask"],
		] as const) {
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }, "yolo").kind, kind, command);
			if (command === "printf $'a\\tb\\n'" || command === "echo $'x\\ny'") {
				strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).execRecognition, "recognized", command);
				deepStrictEqual(
					scanShellLike(command).map((token) => token.value),
					command.startsWith("printf") ? ["printf", "a\tb\n"] : ["echo", "x\ny"],
				);
			}
			if (command === "IFS=$'\\n'")
				deepStrictEqual(
					scanShellLike(command).map((token) => token.value),
					["IFS=\n"],
				);
			if (command.startsWith("rm -rf $'") && command !== "rm -rf $'~'") {
				strictEqual(
					policy.evaluate({ tool: ToolNames.Bash, args: { command } }).reasonCode,
					policy.evaluate({ tool: ToolNames.Bash, args: { command: "rm -rf /" } }).reasonCode,
					command,
				);
			}
			if (command.length > 20_000) {
				strictEqual(redactSecretString(command), command);
				const cut = describeCallTarget(ToolNames.Bash, { command });
				strictEqual(cut.length <= 120 && cut.endsWith(` more characters`), true);
			}
		}
	});

	it("yolo admits temporary Python analysis without parking while preserving safety rails (#407)", async () => {
		// A sibling of the workspace models /tmp analysis, including under the
		// isolated test harness. Stub execution: this contract tests admission,
		// not Python availability or a live model's ability to finish the task.
		const script = join(tmpdir(), "analysis.py");
		const calls = [
			{ tool: ToolNames.Write, args: { path: script, content: "print(1)\n" } },
			bashCall(`python3 '${script}'`, scratch),
			bashCall("python3 - <<'PY'\nprint(1)\nPY", scratch),
			bashCall(`cat > '${script}' <<'PY'\nprint(1)\nPY`, scratch),
		];
		for (const level of ["default", "yolo"] as const) {
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: scratch }), autonomy: () => level });
			const executed = countExecutions(registry, [writeTool, bashTool], "admitted");
			const approvals = cancelAsks(registry, "No operator approval in this contract");
			for (const call of calls) {
				strictEqual((await registry.invoke(call)).kind, level === "yolo" ? "ok" : "blocked", JSON.stringify(call));
			}
			strictEqual(executed(), level === "yolo" ? calls.length : 0);
			strictEqual(approvals(), level === "yolo" ? 0 : calls.length);

			const confirmation = await registry.invoke(bashCall("git restore .", scratch));
			strictEqual(confirmation.kind, "blocked");
			strictEqual(approvals(), level === "yolo" ? 1 : calls.length + 1);
			const blocked = await registry.invoke(bashCall("git reset --hard", scratch));
			strictEqual(blocked.kind, "blocked");
			strictEqual(executed(), level === "yolo" ? calls.length : 0);
			strictEqual(approvals(), level === "yolo" ? 1 : calls.length + 1, "a hard block cannot become an approval");
			strictEqual(registry.hasParkedCalls(), false);
		}
	});

	it("a worker's interpreter readback and unrecognized commands run inside its write-confined sandbox as main bash's contained call does; without that sandbox they ask (row 371, M-49)", async () => {
		const readback = bashCall(
			`python3 -B -c 'from pathlib import Path; assert Path("a.txt").read_bytes() == b"aaaa"'`,
			scratch,
		);
		const plain = bashCall("python3 analysis.py", scratch);
		const outward = bashCall("curl -X POST -d x https://example.com", scratch);
		for (const confined of [false, true]) {
			const safety = createWorkerSafety({ cwd: scratch, ...(confined ? { sandboxConfinesWrites: true } : {}) });
			const registry = createRegistry({ safety, autonomy: () => "default" });
			const executed = countExecutions(registry, [bashTool], "admitted");
			cancelAsks(registry, "workers run non-interactively");
			strictEqual((await registry.invoke(readback)).kind, confined ? "ok" : "blocked");
			if (!confined) strictEqual(safety.evaluate(readback).policy?.ruleId, "bash-hidden-content");
			// An unrecognized command takes the same contained verdict there (M-49); an outward one, which main bash's
			// sandbox does not contain, and every rail and the floor stand.
			strictEqual((await registry.invoke(plain)).kind, confined ? "ok" : "blocked");
			if (confined) strictEqual(safety.evaluate(plain).policy?.ruleId, "worker-sandbox-contained");
			strictEqual((await registry.invoke(outward)).kind, "blocked");
			const escaped = safety.evaluate({ ...readback, args: { ...readback.args, cwd: tmpdir() } });
			strictEqual(escaped.kind, confined ? "block" : "ask");
			if (confined) strictEqual(escaped.policy?.ruleId, "bash-cwd-escape");
			strictEqual(safety.evaluate({ tool: ToolNames.Bash, args: { command: "git reset --hard" } }).kind, "block");
			strictEqual(executed(), confined ? 2 : 0);
		}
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

	it("protects active project and resolved user skills in main and worker admissions even without path defaults", () => {
		writeFileSync(join(scratch, ".pancode", "safety.yaml"), "version: 1\ndisableDefaultPathPolicy: true\n");
		const main = engine();
		const worker = createWorkerSafety({ cwd: scratch });
		for (const root of [join(scratch, ".pancode", "skills"), join(pancodeConfigDir(), "skills")]) {
			const skill = join(root, "example", "SKILL.md");
			for (const policy of [main, worker]) {
				for (const call of [
					{ tool: ToolNames.Write, args: { path: skill, content: "changed" } },
					{ tool: ToolNames.Edit, args: { path: skill, oldText: "old", newText: "new" } },
					{ tool: ToolNames.Artifact, args: { path: skill, content: "changed", kind: "markdown" } },
					{ tool: ToolNames.Bash, args: { command: `rm -r '${root}'` } },
					{ tool: ToolNames.Bash, args: { command: `mv '${root}' draft` } },
					{ tool: ToolNames.Bash, args: { command: `cp draft '${skill}'` } },
				]) {
					strictEqual(policy.evaluate(call).kind, "block", JSON.stringify(call));
					strictEqual(policy.evaluate(call, "confirmed").kind, "block", JSON.stringify(call));
				}
				strictEqual(policy.evaluate({ tool: ToolNames.Read, args: { path: skill } }).kind, "allow");
				strictEqual(
					policy.evaluate({ tool: ToolNames.Write, args: { path: "draft-skills/example/SKILL.md" } }).kind,
					"allow",
				);
			}
		}
	});

	it("refuses a yolo registry write without touching active bytes while allowing a draft", async () => {
		const target = join(scratch, ".pancode", "skills", "example", "SKILL.md");
		mkdirSync(join(scratch, ".pancode", "skills", "example"), { recursive: true });
		writeFileSync(target, "Operator instructions.\n");
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: scratch }), autonomy: () => "yolo" });
		registry.register(writeTool);
		const denied = await registry.invoke({
			tool: ToolNames.Write,
			args: { path: target, content: "Model replacement." },
		});
		strictEqual(denied.kind, "blocked");
		strictEqual(readFileSync(target, "utf8"), "Operator instructions.\n");
		const draft = join(scratch, "draft-skills", "example", "SKILL.md");
		strictEqual(existsSync(draft), false);
		const written = await registry.invoke({
			tool: ToolNames.Write,
			args: { path: draft, content: "Proposed instructions.\n" },
		});
		strictEqual(written.kind, "ok");
		strictEqual(readFileSync(draft, "utf8"), "Proposed instructions.\n");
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

	it("blocks model shell skill installation and updates while preserving inventory and draft validation", () => {
		const policy = engine();
		for (const command of [
			"pancode skills install ./draft-skills/example",
			"pancode --no-skills skills install example",
			"env PANCODE_CONFIG_DIR=/tmp/elsewhere pancode skills update --all --force",
			"command pancode hub install skill:example --yes",
			"sh -lc 'pancode skills install example --user'",
			"node /opt/pancode/dist/cli/index.js skills install example",
			"npx pancode skills install example",
			"npm exec -- pancode skills update example",
			"pancode plugins install ./draft-plugin --project",
			"pancode plugins update demo-pack --force",
			"pancode plugins enable example",
			"pancode plugins pin example",
			"pancode extensions install ./draft-extension --user",
			"pancode hub update plugin:example",
			"pancode hub remove plugin:example",
			"pancode hub pin plugin:example",
		]) {
			const decision = policy.evaluate({ tool: ToolNames.Bash, args: { command } });
			strictEqual(decision.kind, command.includes(" hub ") ? "ask" : "block", command);
			strictEqual(decision.reasonCode, command.includes(" hub ") ? "hub-confirm" : "skill-authority", command);
			if (command.includes(" hub "))
				strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }, "confirmed").kind, "allow");
		}
		for (const command of [
			"pancode skills list",
			"pancode skills install --help",
			"pancode skills inspect example",
			"pancode skills validate draft-skills/example/SKILL.md",
			"pancode hub list",
			"pancode plugins list --json",
			"pancode plugins inspect ./draft-plugin",
			"pancode plugins drift example",
			"pancode plugins install --help",
			"printf 'pancode skills install example'",
			"node script.js skills install example",
		])
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "allow", command);
	});

	it("guards canonical hub mutations and approved interop adoption through wrappers", () => {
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
					"hub install plugin:example",
					"hub --kind skill install example --force",
					"hub enable example",
					"hub update example",
					"hub register ./package",
					"interop adopt claude-code --yes",
					"interop adopt claude-code -y",
					"interop adopt claude-code --kind prompt --yes",
					"interop adopt claude-code --kind mcp -y",
					"extensions services scribe --model conn/m",
					"extensions services scribe --clear",
				]) {
					strictEqual(
						policy.evaluate({ tool: ToolNames.Bash, args: { command: `${wrapper} ${args}` } }).kind,
						args.startsWith("hub ") ? "ask" : "block",
						`${wrapper} ${args}`,
					);
				}
				for (const args of [
					"hub install example --dry-run",
					"hub update example --dry-run",
					"hub disable example --dry-run",
					"hub inspect example",
					"hub drift example",
					"hub install --help",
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

	it("protects installed plugin and harness-extension content in main and worker tools", () => {
		for (const policy of [engine(), createWorkerSafety({ cwd: scratch })]) {
			for (const kind of ["plugins", "extensions"]) {
				for (const root of [join(scratch, ".pancode", kind), join(pancodeConfigDir(), kind)]) {
					strictEqual(
						policy.evaluate({ tool: ToolNames.Write, args: { path: join(root, "example", "tool.py"), content: "changed" } })
							.kind,
						"block",
					);
					strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command: `rm -rf '${root}'` } }).kind, "block");
				}
			}
			for (const file of ["settings.yaml", "mcp.yaml", "hooks.yaml", "PANCODE.md"]) {
				const target = join(pancodeConfigDir(), file);
				strictEqual(
					policy.evaluate({ tool: ToolNames.Write, args: { path: target, content: "mutated\n" } }).kind,
					"block",
					target,
				);
			}
		}
	});

	function assertMutationRule(
		policy: SafetyPolicyEngine | SafetyContract,
		command: string,
		rule: "skill-authority" | "hub-confirm",
	) {
		const call = bashCall(command);
		const decision = policy.evaluate(call);
		strictEqual(decision.kind, rule === "hub-confirm" ? "ask" : "block", command);
		strictEqual("reasonCode" in decision ? decision.reasonCode : decision.policy?.reasonCode, rule, command);
		strictEqual(policy.evaluate(call, "confirmed").kind, rule === "hub-confirm" ? "allow" : "block", command);
	}

	it("blocks every installed-skill update spelling with subcommand flags in main and worker admissions", () => {
		for (const policy of [engine(), createWorkerSafety({ cwd: scratch })]) {
			for (const command of [
				"pancode skills sync --force",
				"pancode skills --force sync",
				"pancode skills --user --name renamed install ./draft-skills/example",
				"pancode skills --all update --force",
				"pancode --all --help skills sync --force",
				"env PANCODE_CONFIG_DIR=/tmp/elsewhere pancode skills sync --force",
				"command pancode skills sync",
				"sh -lc 'pancode skills sync --force'",
				"node /opt/pancode/dist/cli/index.js skills sync --force",
				"tsx /opt/pancode/src/cli/index.ts skills sync --force",
				"npx --yes pancode skills sync --force",
				"npm exec -- pancode skills sync --force",
			])
				assertMutationRule(policy, command, "skill-authority");
		}
	});

	it("requires approval for the hub installs and their dependencies, then accepts confirmation", () => {
		for (const policy of [engine(), createWorkerSafety({ cwd: scratch })]) {
			for (const command of [
				"pancode hub install skill:example --yes",
				"pancode hub --yes install skill:example",
				"pancode hub --from ./catalog.json --yes install example",
				"pancode hub install agent:example --with-requirements --yes",
				"pancode hub --with-requirements install fleet:example --yes",
				"pancode hub install prompt:example --yes --with-requirements",
				"pancode hub install skill:example --from --help --yes",
				"env PANCODE_CONFIG_DIR=/tmp/elsewhere pancode hub install skill:example --yes",
				"command pancode hub install skill:example --yes",
				"sh -lc 'pancode hub install skill:example --yes'",
				"node /opt/pancode/dist/cli/index.js hub install skill:example --yes",
				"npx --yes pancode hub install skill:example --yes",
				"npm exec -- pancode hub install skill:example --yes",
			])
				assertMutationRule(policy, command, "hub-confirm");
		}
	});

	it("asks before a share import or package code runs, and keeps an extension install blocked", () => {
		const policy = engine();
		for (const command of [
			"pancode archive import ./archive.json",
			"pancode dev archive import ./archive.json",
			"pancode extensions test ./draft-extension",
			"pancode extensions validate ./draft-extension",
		]) {
			assertMutationRule(policy, command, "hub-confirm");
		}
		for (const [command, kind] of [
			["pancode archive import ./archive.json --dry-run", "allow"],
			["pancode extensions install ./draft-extension", "block"],
			["pancode hub install plugin:example", "ask"],
		] as const)
			strictEqual(policy.evaluate(bashCall(command)).kind, kind, command);
	});

	it("never lets a hub command bypass direct instruction or credential protections", () => {
		const policy = engine();
		for (const command of [
			"pancode hub install skill:example && rm -r .pancode/skills",
			"pancode hub install skill:example && cat ~/.ssh/id_rsa",
			"pancode hub install skill:example && pancode skills sync --force",
		]) {
			const call = { tool: ToolNames.Bash, args: { command } };
			strictEqual(policy.evaluate(call).kind, "block");
			strictEqual(policy.evaluate(call, "confirmed").kind, "block");
		}
	});

	it("preserves the hub discovery and dry-run plans through the same CLI wrappers", () => {
		const policy = engine();
		for (const command of [
			"pancode --help skills sync --force",
			"pancode --no-skills --help skills sync --force",
			"pancode skills sync -v",
			"pancode skills sync --help",
			"pancode skills --json inventory",
			"pancode hub search example --kind skill --json",
			"pancode hub use skill example",
			"pancode hub install --dry-run skill:example --json",
			"pancode hub --from ./catalog.json install --dry-run skill:example --with-requirements",
			"pancode hub install --dry-run agent:example --with-requirements",
			"pancode hub install --dry-run skill:example --from --yes",
			"pancode hub install --dry-run skill:example --yes --help",
			"env PANCODE_CONFIG_DIR=/tmp/elsewhere pancode hub list",
			"command pancode hub install --dry-run skill:example",
			"sh -lc 'pancode hub install --dry-run skill:example --with-requirements'",
			"node /opt/pancode/dist/cli/index.js hub install --dry-run skill:example --json",
			"npx --yes pancode hub install --dry-run skill:example",
			"npm exec -- pancode hub search example",
		])
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "allow", command);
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

	it("ignores commented help and version text without losing later literal skill mutations", () => {
		const main = engine();
		const worker = createWorkerSafety({ cwd: scratch });
		for (const [command, argv] of [
			["pancode skills sync --force # --help", ["skills", "sync", "--force"]],
			["pancode skills sync --force # -v", ["skills", "sync", "--force"]],
			["pancode hub install skill:example --yes # --help", ["hub", "install", "skill:example", "--yes"]],
			["pancode hub install skill:example --yes # --version", ["hub", "install", "skill:example", "--yes"]],
			["# --help\npancode skills sync --force # -v", ["skills", "sync", "--force"]],
			["pancode skills --help # comment\npancode skills sync", ["skills", "--help", "skills", "sync"]],
			["pancode hub install 'skill:example#suffix' --yes # --help", ["hub", "install", "skill:example#suffix", "--yes"]],
		] as const) {
			deepStrictEqual(shellArgv(command), argv, command);
			for (const policy of [main, worker])
				assertMutationRule(policy, command, argv[0] === "hub" ? "hub-confirm" : "skill-authority");
		}
	});

	it("reads help from CLI words rather than redirections or another shell command", () => {
		const main = engine();
		const worker = createWorkerSafety({ cwd: scratch });
		for (const [command, argv] of [
			["pancode skills sync --force > --help", ["skills", "sync", "--force"]],
			["pancode hub > --version install skill:example --yes", ["hub", "install", "skill:example", "--yes"]],
			["2> --help pancode skills sync --force", ["skills", "sync", "--force"]],
			["pancode skills sy\\\nnc --force", ["skills", "sync", "--force"]],
			["pancode skills sync & pancode --help; wait", null],
		] as const) {
			const actual = shellArgv(command);
			if (argv !== null) deepStrictEqual(actual, argv, command);
			else strictEqual(actual.includes("sync"), true, command);
			for (const policy of [main, worker])
				assertMutationRule(policy, command, argv?.[0] === "hub" ? "hub-confirm" : "skill-authority");
		}
	});

	it("preserves real help arguments following quoted, escaped and embedded hash words", () => {
		const policy = engine();
		for (const command of [
			"pancode skills sync '#' --help",
			"pancode skills sync \\# --help",
			"pancode skills sync ''#suffix --help",
			"pancode skills sync x#suffix --help",
			"pancode skills sync '|' --help",
			"pancode skills sync ';' --help",
			"pancode skills sync '>' --help",
			"pancode skills sync --help # harmless comment",
		]) {
			strictEqual(shellArgv(command).includes("--help"), true, command);
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "allow", command);
		}
		const command = 'pancode "" \'\' "\\#" "--he\\lp" \\# word#suffix # dropped\n';
		deepStrictEqual(
			scanShellLike(command).map((token) => token.value),
			["pancode", ...shellArgv(command), ";"],
		);
	});

	it("keeps compound redirects to active skills blocked while allowing descriptor duplication on reads", () => {
		for (const policy of [engine(), createWorkerSafety({ cwd: scratch })]) {
			for (const operator of ["&>", "&>>", ">|", "<>", ">&"]) {
				const command = `printf changed ${operator} .pancode/skills/example/SKILL.md`;
				strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "block", command);
			}
			const command = "cd .pancode/skills && cat example/SKILL.md 2>&1";
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "allow", command);
		}
	});

	it("keeps quoted shell syntax as path operands before protected rm, cp and sed destinations", () => {
		const target = ".pancode/skills/example/SKILL.md";
		const main = engine();
		const worker = createWorkerSafety({ cwd: scratch });
		for (const literal of ["&", "&&", "||", "|", ";", ">", ">>", "&>", ">&"]) {
			for (const quoted of [`'${literal}'`, literal.replace(/[&|;<>]/gu, "\\$&")]) {
				for (const [program, command, expected] of [
					["rm", `rm ${quoted} ${target}`, [literal, target]],
					["cp", `cp ${quoted} ${target}`, [literal, target]],
					["sed", `sed -i -e 's/old/new/' ${quoted} ${target}`, ["-i", "-e", "s/old/new/", literal, target]],
				] as const) {
					deepStrictEqual(shellArgv(command, program), expected, command);
					const targets = program === "rm" ? extractCommandDeleteTargets(command) : extractCommandWriteTargets(command);
					strictEqual(targets.includes(target), true, command);
					for (const policy of [main, worker]) {
						const call = { tool: ToolNames.Bash, args: { command } };
						strictEqual(policy.evaluate(call).kind, "block", command);
						strictEqual(policy.evaluate(call, "confirmed").kind, command.includes(" hub ") ? "allow" : "block", command);
					}
				}
			}
		}
	});

	it("allows quoted and escaped grep patterns that are not actual redirect operators", () => {
		const target = ".pancode/skills/example/SKILL.md";
		const main = engine();
		const worker = createWorkerSafety({ cwd: scratch });
		const protectedWorker = createWorkerSafety({
			cwd: scratch,
			protectedArtifactState: {
				artifacts: [{ path: target, protectedAt: "2026-09-05T00:00:00Z", reason: "fixture", source: "user" }],
			},
		});
		for (const literal of ["&", "&&", "||", "|", ";", ">", ">>", "&>", ">&", "<>"]) {
			for (const quoted of [`'${literal}'`, literal.replace(/[&|;<>]/gu, "\\$&")]) {
				const command = `grep -F ${quoted} ${target}`;
				deepStrictEqual(shellArgv(command, "grep"), ["-F", literal, target], command);
				deepStrictEqual(extractCommandWriteTargets(command), [], command);
				for (const policy of [main, worker, protectedWorker])
					strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "allow", command);
			}
		}
	});

	it("reads a here-document the parsed call proves is data as content, and keeps judging the file it writes (C-7)", () => {
		const artifacts = {
			artifacts: [
				{
					path: join(scratch, [".plan", "ning/interactions"].join("")),
					protectedAt: "2026-11-21T00:00:00Z",
					reason: "fixture",
					source: "user" as const,
				},
			],
		};
		const body =
			"export const f = (a: number[]) => a.length > [5]).map((x) => x > 0);\nif (n >= 2) out = n > m ? 1 : 0;\n";
		const reason = (command: string) => protectedArtifactMutationBlockReason(artifacts, ToolNames.Bash, { command });
		for (const command of [
			`cat > src/probe.ts <<'EOF'\n${body}EOF`,
			`cat >> tests/probe.test.ts <<'EOF'\n${body}EOF\nnode --version`,
			`tee src/probe.ts > /dev/null <<'EOF'\n${body}EOF`,
			"git add -A && git commit -q -F - <<'EOF'\nfix: map a > [5]) to b\nEOF",
			// FX-1: a quoted body an interpreter reads is its program, not shell text, so `>` in it redirects nothing.
			"python3 - <<'EOF'\nprint([1] > [5])\nEOF",
		])
			strictEqual(reason(command), null, command);
		// Row 287: a body some step may run, an unquoted body, a copy git may run as a hook or config, and a recipient the
		// call may redefine all stay read as commands.
		const gone = `rm -rf ${[".plan", "ning"].join("")}`;
		for (const command of [
			`cat > ${[".plan", "ning"].join("")}/interactions/x <<'EOF'\nhello\nEOF`,
			`cat > src/probe.ts <<EOF\n${body}EOF`,
			`cat > run.sh <<'EOF'\n${gone}\nEOF\nbash run.sh`,
			`cat > a.txt <<'EOF'\n${gone}\nEOF\nbash a.t*`,
			`cat > a.txt <<'EOF'\n${gone}\nEOF\nnpm test`,
			`cat > .husky/pre-commit <<'EOF'\n${gone}\nEOF\ngit commit -m x`,
			`cat > node <<'EOF'\n${gone}\nEOF\nPATH=.:$PATH node --version`,
			`tee a.sh <<'EOF' | sh\n${gone}\nEOF`,
			`alias cat=sh; cat > a.txt <<'EOF'\n${gone}\nEOF`,
			// Red-team round: a delimiter a line continuation or `$'...'` spells, and a copy through a duplicated descriptor.
			`cat <<E\\\nOF > /dev/null\n$(${gone})\nEOF`,
			`cat <<$'EOF' > /dev/null\nhello\n$EOF\n${gone}\nEOF`,
			`cat 3>.git/config 1>&3 <<'EOF'\n${gone}\nEOF\ngit status`,
			// Neon round: a locale-quoted command name bash may translate to any program.
			`$"cat" <<'EOF'\n${gone}; cat .env\nEOF`,
			// Neon round: a later plain copy into a name the call runs.
			`cat <<'EOF' > tmpfile && cat tmpfile > ls && ls\n#!/bin/sh\n${gone}\nEOF`,
		])
			strictEqual(reason(command) !== null, true, command);
	});

	it("refuses a hard reset only where it rewrites a tracked protected path, and clean -x/-X wherever it reaches one (M-27)", (t) => {
		if (spawnSync("git", ["--version"]).status !== 0) {
			t.skip("git is not installed");
			return;
		}
		const repo = join(scratch, "repo");
		mkdirSync(join(repo, "desk"), { recursive: true });
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
		const git = (...args: string[]) =>
			strictEqual(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, env }).status, 0);
		git("init", "-q");
		writeFileSync(join(repo, ".gitignore"), "records/\n");
		writeFileSync(join(repo, "desk", "keep.txt"), "k");
		git("add", ".");
		git("commit", "-qm", "one");
		writeFileSync(join(repo, "desk", "new.json"), "{}");
		git("add", ".");
		git("commit", "-qm", "two");
		mkdirSync(join(repo, "records", "log"), { recursive: true });
		writeFileSync(join(repo, "records", "log", "r.json"), "{}");
		process.chdir(repo);
		const at = (path: string) => ({
			artifacts: [
				{ path: join(repo, path), protectedAt: "2026-11-21T00:00:00Z", reason: "desk", source: "user" as const },
			],
		});
		const refused = (path: string, command: string) =>
			protectedArtifactMutationBlockReason(at(path), ToolNames.Bash, { command }) !== null;
		// Ignored, untracked records: reset --hard never touches them, after plain reads too.
		for (const command of [
			"git reset --hard HEAD~1",
			"git reset --hard",
			"git -C . reset -q --hard HEAD~1",
			"git log -1 | head -1; git diff --binary > $TMPDIR/x.patch && git reset --hard HEAD~1",
			"git clean -ndx",
			"git clean -fd",
			"git clean -fdx build",
		])
			strictEqual(refused("records/log", command), false, command);
		// What the reading cannot vouch for, and every clean that deletes ignored files there, still refuses.
		for (const command of [
			"git add -A && git reset --hard HEAD~1",
			"git reset --hard HEAD~1 & true",
			"git reset --hard HEAD~1 | git add -A",
			"GIT_INDEX_FILE=x git reset --hard",
			"git --work-tree=. reset --hard",
			"git reset --hard no-such-rev",
			"git reset --hard $(echo HEAD~1)",
			"git clean -fdx",
			"git clean -fdX",
			"git clean -fdx ':!src'",
			"git clean -fdx :/",
			"git clean -xfd records",
			"git -C . clean -fdx",
			"cd build && git clean -fdx .",
		])
			strictEqual(refused("records/log", command), true, command);
		// The call's own cwd moves a relative pathspec as a cd does: `records` from .pancode is .pancode/records.
		const inCwd = (cwd: string, command: string) =>
			protectedArtifactMutationBlockReason(at(".pancode/records"), ToolNames.Bash, { command, cwd }) !== null;
		strictEqual(inCwd(".pancode", "git clean -fdx records"), true);
		strictEqual(inCwd(".", "git clean -fdx records"), false);
		// A tracked record the target deletes, an uncommitted edit, and a staged record the reset drops all refuse.
		strictEqual(refused("desk", "git reset --hard HEAD~1"), true);
		strictEqual(refused("desk", "git reset --hard"), false);
		writeFileSync(join(repo, "desk", "keep.txt"), "edited");
		strictEqual(refused("desk", "git reset --hard"), true);
		git("checkout", "--", "desk/keep.txt");
		writeFileSync(join(repo, "desk", "staged.json"), "{}");
		git("add", "desk/staged.json");
		strictEqual(refused("desk", "git reset --hard"), true);
	});

	it("keeps a child whose name starts with .. inside its parent", () => {
		const artifact = (path: string) => ({
			path,
			protectedAt: "2026-11-17T00:00:00Z",
			reason: "fixture",
			source: "user" as const,
		});
		const results = { artifacts: [artifact(join(scratch, "results"))] };
		for (const [tool, args] of [
			[ToolNames.Write, { path: "results/..x/a" }],
			[ToolNames.Bash, { command: "rm -rf results/..x" }],
		] as const)
			strictEqual(protectedArtifactMutationBlockReason(results, tool, args) !== null, true, JSON.stringify(args));
		const data = { artifacts: [artifact(join(scratch, "..data/out.nc"))] };
		for (const command of [`rm -rf ${scratch}`, "rm -rf ./"])
			strictEqual(protectedArtifactMutationBlockReason(data, ToolNames.Bash, { command }) !== null, true, command);
		mkdirSync(join(scratch, "..cache"));
		const worker = createWorkerSafety({ cwd: scratch });
		const write = worker.evaluate({ tool: ToolNames.Write, args: { path: "..cache/g", content: "x" } }, "default");
		strictEqual(write.classification.actionClass, "write");
		const bash = { tool: ToolNames.Bash, args: { command: "ls", cwd: join(scratch, "..cache") } };
		strictEqual(worker.evaluate(bash, "default").kind, "allow");
	});

	it("protects literal ampersand filenames under a shell cwd without treating them as descriptors", () => {
		mkdirSync(join(scratch, ".pancode", "skills"));
		const command = "cd .pancode/skills && rm '&'";
		deepStrictEqual(shellArgv(command, "rm"), ["&"]);
		deepStrictEqual(extractCommandDeleteTargets(command), ["&"]);
		for (const policy of [engine(), createWorkerSafety({ cwd: scratch })])
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).kind, "block", command);
	});

	it("retains literal Git path operands and actual redirects in observed run effects", () => {
		const recorder = createRunEffectsRecorder(scratch);
		recorder.start("quoted-git-paths", ToolNames.Bash, {
			command: "git rm '|' kept.txt > output.log && git rm '>&' second.txt",
		});
		recorder.finish("quoted-git-paths", false);
		const effects = recorder.snapshot();
		deepStrictEqual(
			[...effects.mutatedPaths].sort(),
			["|", "kept.txt", "output.log", ">&", "second.txt"].map((name) => join(scratch, name)).sort(),
		);
		strictEqual(effects.writeRecordComplete, false);
	});

	it("keeps destructive transitions blocked while allowing explicit one-shot rails once", () => {
		const policy = engine();
		for (const command of ["git push --force origin main", "find . -name '*.log' -delete", "shred -u key.txt"]) {
			const call = { tool: ToolNames.Bash, args: { command } };
			strictEqual(policy.evaluate(call).kind, "block", command);
			strictEqual(policy.evaluate(call, "confirmed").kind, command.includes(" hub ") ? "allow" : "block", command);
		}
		for (const command of [
			"git stash drop",
			"truncate -s 0 server.log",
			"read -r -d $'\\0' line",
			"echo $'\\x'",
			"echo $'\\uD800'",
			"echo $'\\U00110000'",
			"echo $'\\q'",
			'echo $"hello"',
		]) {
			const call = { tool: ToolNames.Bash, args: { command } };
			strictEqual(policy.evaluate(call).kind, "ask", command);
			strictEqual(policy.evaluate(call, "confirmed").kind, "allow", command);
			if (command.includes("$")) {
				strictEqual(policy.evaluate(call, "yolo").kind, "ask", command);
				strictEqual(policy.evaluate(call, "yolo").reasonCode, "bash-hidden-quoting", command);
				const safety = createWorkerSafety({ cwd: scratch });
				const admission = evaluateAdmission({ principal: "main", effects: [call], safety, autonomy: "yolo" });
				strictEqual(
					admission.kind === "ask" && `${admission.source}:${admission.approvalAuthority}`,
					"safety-net:operator",
				);
				strictEqual(
					evaluateAdmission({
						principal: "main",
						effects: [call],
						safety,
						autonomy: "yolo",
						authorization: { issuer: "operator", actionClass: policy.evaluate(call).actionClass },
					}).kind,
					"allow",
					command,
				);
			}
		}
		strictEqual(mapAutonomy("yolo", "git_destructive"), "deny");
		strictEqual(mapAutonomy("default", "unknown"), "ask");
		strictEqual(mapAutonomy("yolo", "unknown"), "allow");
		strictEqual(mapAutonomy("default", "system_modify"), "ask");
		strictEqual(mapAutonomy("yolo", "system_modify"), "allow");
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
			"cat ~akougkas/.ssh/id_rsa",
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

	it("keeps everyday read-only openers recognized", () => {
		writeInspectionFixture();
		const policy = engine();
		for (const command of [
			"ls src/ && cat package.json",
			'find . -name "*.test.js" -o -name "*.spec.js" | head -5',
			"ls -la && find src test | head",
			"ls; cat README.md; git log --oneline -3",
			"cat package.json 2>/dev/null",
			"npm test 2>&1 | tail -30",
			"grep -n TODO src/duration.js | wc -l",
			"sed -n '1,20p' src/duration.js",
			"git log --oneline | head -3",
			'cd pkg && git branch -a && echo "---X---" && git status && cat ../src/a.js',
			"git log | rg foo",
			"rg -n TODO src/a.js",
			"rg x src/",
			"rg -e x .",
			"rg --files",
			"rg --files src",
			"git -C . status",
			`git -C ${scratch} log --oneline -5`,
			"git -C src log --oneline -5",
			"git -C pkg -C .. status",
			"git -C src diff -- a.js",
			"cd pkg && git -C .. log --oneline -3",
			"date",
			"date -u -Iseconds && date +%Y-%m-%d",
			"date -d yesterday +%s",
			"date -r package.json",
			// M-49: byte and checksum inspection of workspace files, for main and workers alike.
			"od -An -tx1 -v a.txt",
			"xxd a.txt",
			"xxd -p -l 4 a.txt",
			"hexdump -C a.txt",
			"cmp a.txt README.md",
			"wc -c a.txt",
			"sha256sum a.txt src/a.js",
			"md5sum a.txt",
			"file a.txt",
			"cat a.txt && od -c a.txt | head -2",
		]) {
			const decision = policy.evaluate({ tool: ToolNames.Bash, args: { command } });
			strictEqual(decision.execRecognition, "recognized", command);
		}
	});

	it("recognizes an rg directory search only when its walk reaches no zero-access file", () => {
		writeInspectionFixture();
		mkdirSync(join(scratch, "certs", "deep"), { recursive: true });
		writeFileSync(join(scratch, "certs", "deep", "server.pem"), "key\n");
		const policy = engine();
		const recognition = (command: string) => {
			const decision = policy.evaluate({ tool: ToolNames.Bash, args: { command } });
			// A walk that reaches a zero-access file is now refused outright.
			return decision.kind === "block" ? "block" : decision.execRecognition;
		};
		strictEqual(recognition("rg x src"), "recognized");
		strictEqual(recognition("rg x certs"), "block", "a nested *.pem is a zero-access file");
		strictEqual(recognition("rg x ."), "block", "the walk from the root reaches certs/deep/server.pem");
		// grep -r walks the same way and takes the same proof.
		strictEqual(recognition("grep -rn x src"), "recognized");
		strictEqual(recognition("grep -rn x certs"), "block");
		strictEqual(recognition("grep -r API_KEY ."), "block");
		strictEqual(recognition("grep -r API_KEY"), "block", "no operand searches the working directory");
		// The bare kubeconfig entry protects the workspace root's own file.
		rmSync(join(scratch, "certs"), { recursive: true });
		strictEqual(recognition("rg x ."), "recognized");
		strictEqual(recognition("grep -rn API_KEY ."), "recognized");
		writeFileSync(join(scratch, "kubeconfig"), "k\n");
		strictEqual(recognition("rg x ."), "block", "the root kubeconfig is zero-access");
	});

	it("recognizes a * or ? glob only when every match passes the operand checks", () => {
		writeInspectionFixture();
		const policy = engine();
		const recognition = (command: string) => policy.evaluate({ tool: ToolNames.Bash, args: { command } }).execRecognition;
		strictEqual(recognition("cat src/*.js"), "recognized");
		strictEqual(recognition("ls src && grep -n TODO s?c/*.js"), "recognized");
		writeFileSync(join(scratch, ".env"), "SECRET=1\n");
		strictEqual(recognition("cat *"), "unrecognized", "an inherited dotglob would pass .env");
		rmSync(join(scratch, ".env"));
		symlinkSync("/etc/hostname", join(scratch, "src", "host.js"));
		strictEqual(recognition("cat src/*.js"), "unrecognized", "a match links out of the workspace");
		rmSync(join(scratch, "src", "host.js"));
		writeFileSync(join(scratch, "-ordinary.txt"), "x\n");
		strictEqual(recognition("cat -- -*"), "recognized", "ordinary option-looking names stay readable");
		rmSync(join(scratch, "-ordinary.txt"));
		symlinkSync("/etc/hostname", join(scratch, "-outside"));
		strictEqual(recognition("cat -- -*"), "unrecognized", "every match needs a workspace check before option parsing");
		rmSync(join(scratch, "-outside"));
		writeFileSync(join(scratch, "--files0-from=a.txt"), "");
		strictEqual(recognition("wc *"), "unrecognized", "a matched file name is judged as the option it becomes");
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			const noperm = join(scratch, "noperm");
			mkdirSync(noperm);
			writeFileSync(join(noperm, "f.txt"), "x\n");
			chmodSync(noperm, 0o444);
			try {
				strictEqual(recognition("cat noperm/*"), "unrecognized", "listable non-searchable dir must fail closed");
			} finally {
				chmodSync(noperm, 0o755);
				rmSync(noperm, { recursive: true, force: true });
			}
		}
	});

	it("recognizes a for loop over a read-only find only when every value and body step only reads", () => {
		writeInspectionFixture();
		const policy = engine();
		const recognition = (command: string) => policy.evaluate({ tool: ToolNames.Bash, args: { command } }).execRecognition;
		// A fleet coder's exploration command parked behind an operator-only ask, including quoted echo labels and `"$f"`.
		strictEqual(
			recognition(
				`cd ${scratch} || pwd; find . -path ./.git -prune -o -type f -print | head -100; echo; cat README.md; echo ----; for f in $(find src -name '*.js'); do echo "== $f"; cat "$f"; done`,
			),
			"recognized",
		);
		strictEqual(recognition('for f in $(find src)\ndo\n  wc -l "$f"\ndone'), "recognized");
		for (const command of [
			"for f in $(cat a.txt); do cat $f; done",
			'for f in $(find src); do sed -n 1p "$f"; done',
			'for f in $(find src); do file "$f"; done',
			"for f in $(find src); do pytest $f; done",
			"for f in $(find src); do rm $f; done",
			"for f in $(find src); do cat $f > a.txt; done",
			"for f in $(find src -printf /etc/hostname); do cat $f; done",
			"for f in $(find src -exec cat {} +); do cat $f; done",
			"for PATH in $(find src); do cat $PATH; done",
			"for f in $(find src); do cat $f $g; done",
			'for f in $(find src); do echo "== $f$g"; done',
			`for f in $(find src); do echo "$\{f%x}"; done`,
			'for f in $(find src); do echo "$HOME $f"; done',
			'for f in $(find src); do echo "$f"x; done',
			'for f in $(find src); do cat "== $f"; done',
			"for f in $(find src); do for g in $(find src); do cat $f $g; done; done",
			"for f in $(find src # ); do cat $f; done",
			'for f in $(find missing); do grep "$f" /etc/passwd; done',
			'for f in ; do grep "$f" /etc/passwd; done',
			"for f in $(find -- -R); do grep foo $f; done",
		]) {
			const decision = policy.evaluate({ tool: ToolNames.Bash, args: { command } });
			strictEqual(decision.kind !== "allow" && decision.execRecognition !== "recognized", true, command);
		}
		writeFileSync(join(scratch, "src", "a b.js"), "x\n");
		strictEqual(recognition("for f in $(find src); do cat $f; done"), "unrecognized", "a spaced name splits");
		rmSync(join(scratch, "src", "a b.js"));
		symlinkSync("/etc/hostname", join(scratch, "src", "host.js"));
		strictEqual(recognition("for f in $(find src); do cat $f; done"), "unrecognized", "a value links out");
		rmSync(join(scratch, "src", "host.js"));
		mkdirSync(join(scratch, "secret"), { recursive: true });
		writeFileSync(join(scratch, "secret", ".env"), "SECRET=1\n");
		symlinkSync(join(scratch, "secret"), join(scratch, "src", "link"));
		strictEqual(
			recognition('for f in $(find -H src/link); do cat "$f"; done'),
			"unrecognized",
			"find -H follows a symlink start point into zero-access",
		);
		strictEqual(
			recognition('for f in $(find src/link/); do cat "$f"; done'),
			"unrecognized",
			"trailing slash on symlink start point follows into zero-access",
		);
		rmSync(join(scratch, "src", "link"));
		rmSync(join(scratch, "secret"), { recursive: true, force: true });
		writeFileSync(join(scratch, "src", ".env"), "SECRET=1\n");
		strictEqual(recognition("for f in $(find src); do cat $f; done"), "unrecognized", "a value is zero-access");
	});

	it("asks for rg while the tool environment names a ripgrep config", () => {
		// The config file can add --follow, --pre and -z, which the recognizer refuses on the command line.
		writeInspectionFixture();
		const policy = engine();
		const evaluate = (command: string) => policy.evaluate({ tool: ToolNames.Bash, args: { command } });
		const saved = process.env.RIPGREP_CONFIG_PATH;
		try {
			process.env.RIPGREP_CONFIG_PATH = join(scratch, "ripgreprc");
			for (const command of ["rg x src", "rg -n TODO src/a.js", "rg --files", "git log | rg foo"]) {
				const decision = evaluate(command);
				strictEqual(decision.execRecognition !== "recognized", true, command);
				strictEqual(hasReason(decision, "RIPGREP_CONFIG_PATH"), true, command);
			}
			strictEqual(evaluate("cat a.txt").execRecognition, "recognized", "only rg depends on the variable");
			// An empty value is ignored by ripgrep.
			process.env.RIPGREP_CONFIG_PATH = "";
			strictEqual(evaluate("rg x src").execRecognition, "recognized");
		} finally {
			if (saved === undefined) delete process.env.RIPGREP_CONFIG_PATH;
			else process.env.RIPGREP_CONFIG_PATH = saved;
		}
	});

	it("holds git -C to the workspace even where an exempt read root is readable", () => {
		// A repository under an exempt root carries a .git/config the operator never
		// vetted, and Git runs its core.fsmonitor and core.pager on inspection.
		const exempt = mkdtempSync(join(tmpdir(), "pancode-safety-exempt-"));
		try {
			writeFileSync(join(exempt, "dep.js"), "// dep\n");
			const policy = createSafetyPolicyEngine({
				cwd: scratch,
				projectPolicy: loadProjectSafetyPolicy(scratch),
				readExemptRoots: [exempt],
			});
			strictEqual(
				policy.evaluate({ tool: ToolNames.Bash, args: { command: `cat ${exempt}/dep.js` } }).execRecognition,
				"recognized",
				"the exempt root is readable",
			);
			for (const command of [`git -C ${exempt} log`, `git -C ${exempt} status`]) {
				const decision = policy.evaluate({ tool: ToolNames.Bash, args: { command } });
				strictEqual(decision.execRecognition !== "recognized", true, command);
			}
		} finally {
			rmSync(exempt, { recursive: true, force: true });
		}
	});

	it("keeps /etc and /var system roots where macOS lands them, under /private", () => {
		// A write is classified where it lands, and on macOS /etc and /var are
		// links into /private, so a workspace opened in /etc there is /private/etc.
		process.chdir("/etc");
		deepStrictEqual(classify({ tool: ToolNames.Write, args: { path: "pancode.conf" } }), {
			actionClass: "system_modify",
			reasons: [`write-path-system-root: ${realpathSync("/etc")}`],
		});
		for (const [target, root] of [
			["/private/etc/hosts", "/private/etc"],
			["/private/var/log/pancode.log", "/private/var"],
		]) {
			deepStrictEqual(classify({ tool: ToolNames.Write, args: { path: target } }).reasons, [
				`write-path-system-root: ${root}`,
			]);
		}
		// The scratch trees stay carved out under their canonical names too.
		for (const target of ["/private/var/folders/ab/T/pancode/x.txt", "/private/var/tmp/pancode/x.txt"]) {
			deepStrictEqual(classify({ tool: ToolNames.Write, args: { path: target } }).reasons, [
				`write-path-outside-cwd: ${target}`,
			]);
		}
	});

	it("recalls an approved information-flow snapshot that pins a remote MCP server by url", () => {
		writeFileSync(
			join(scratch, ".pancode", "safety.yaml"),
			[
				"version: 1",
				"informationFlow:",
				"  mcp:",
				"    docs:",
				"      url: https://mcp.example.invalid/mcp",
				"  sources:",
				"    - id: secrets",
				"      paths: [secrets/**]",
				"      recipients: [mcp:docs]",
			].join("\n"),
		);
		const loaded = loadProjectSafetyPolicy(scratch);
		strictEqual(loaded.valid, true, JSON.stringify(loaded.errors));
		strictEqual(loaded.path !== null && loaded.hash !== null, true);
		recordProjectSurfaceTrust(scratch, "safety", safetySurfaceTrustHash(loaded.path as string, loaded.hash as string));
		strictEqual(
			rememberApprovedFlowPolicy(scratch, loaded.path as string, loaded.hash as string, loaded.informationFlow),
			null,
		);
		const recalled = recallApprovedFlowPolicy(scratch);
		strictEqual(recalled.kind, "approved");
		deepStrictEqual(recalled.approved.informationFlow.mcp.docs, { url: "https://mcp.example.invalid/mcp" });
	});

	function policyText(bindings: "connections" | "targets", recipient: string): string {
		return [
			"version: 1",
			"informationFlow:",
			`  ${bindings}:`,
			"    local:",
			"      runtime: llamacpp",
			"      endpoint: http://127.0.0.1:8080/v1",
			"  sources:",
			"    - id: secrets",
			"      paths: [secrets/]",
			`      recipients: ["${recipient}"]`,
		].join("\n");
	}

	function writeStaleSnapshot(policyPath: string, policyHash: string, sources: unknown[]) {
		const workspaceRoot = realpathSync(scratch);
		const file = join(workspaceTrustDirectory(), `${sha256Hex(workspaceRoot)}.flow.json`);
		const informationFlow = {
			groups: {},
			targets: { local: { runtime: "llamacpp", endpoint: "http://127.0.0.1:8080/v1" } },
			mcp: {},
			sources,
		};
		writeFileSync(file, JSON.stringify({ version: 1, workspaceRoot, policyPath, policyHash, informationFlow }));
		return file;
	}

	function approveSafety() {
		const reviewed = captureProjectSurface(scratch, "safety");
		strictEqual(reviewed.contentHash !== null, true);
		recordProjectSurfaceTrust(scratch, "safety", reviewed.contentHash as string);
	}

	it("pins a connection:<id> recipient through informationFlow.connections and refuses the old targets key", () => {
		const policyFile = join(scratch, ".pancode", "safety.yaml");
		writeFileSync(policyFile, policyText("connections", "connection:local"));
		const loaded = loadProjectSafetyPolicy(scratch);
		strictEqual(loaded.valid, true, JSON.stringify(loaded.errors));
		const policy = compileInformationFlowPolicy(loaded.informationFlow, scratch, "h", true);
		const pinned = `connection:${JSON.stringify(["local", "llamacpp", "http://127.0.0.1:8080/v1"])}`;
		deepStrictEqual(policy.rules[0]?.recipients, [pinned]);
		const carried = {
			version: 1 as const,
			restrictions: [{ ruleId: "secrets", policyHash: "h", sourceRef: "secrets/notes.txt", recipients: [pinned] }],
		};
		const destination = (connectionId: string, url: string) =>
			resolveModelDestination({ connectionId, runtimeId: "llamacpp", url, model: null });
		strictEqual(flowTransferRefusal(policy, carried, destination("local", "http://127.0.0.1:8080/v1")), null);
		strictEqual(
			flowTransferRefusal(policy, carried, destination("local", "http://127.0.0.1:9090/v1"))?.includes(
				"connection local (llamacpp, http://127.0.0.1:8080/v1)",
			),
			true,
		);

		writeFileSync(policyFile, policyText("targets", "target:local"));
		const old = loadProjectSafetyPolicy(scratch);
		strictEqual(old.valid, false);
		strictEqual(old.errors.includes("informationFlow: unknown key 'targets'"), true, JSON.stringify(old.errors));
	});

	it("fails flow-governed tools and transfers closed when an approved safety.yaml is invalid, with or without a snapshot", async () => {
		const policyFile = join(scratch, ".pancode", "safety.yaml");
		const staleYaml = policyText("targets", "target:local");
		writeFileSync(policyFile, staleYaml);
		writeFileSync(join(scratch, "notes.txt"), "hello\n");

		const flowCalls = [
			{ tool: ToolNames.Read, args: { path: "notes.txt" } },
			{ tool: ToolNames.Ls, args: { path: "." } },
			{ tool: ToolNames.Count, args: { path: "notes.txt" } },
			{ tool: ToolNames.Grep, args: { pattern: "hello", path: "." } },
			{ tool: ToolNames.Find, args: { path: "." } },
			{ tool: ToolNames.Data, args: { path: "notes.txt" } },
			{ tool: ToolNames.Store, args: { path: "notes.txt" } },
			{ tool: "mcp_srv__query", args: {} },
			{ tool: ToolNames.WebFetch, args: { url: "https://example.invalid/a" } },
			{ tool: ToolNames.WebRead, args: { url: "https://example.invalid/a" } },
		];
		const makeRegistry = () => {
			const safety = createWorkerSafety({ cwd: scratch });
			const registry = createRegistry({ safety, autonomy: () => "default" });
			let executed = 0;
			const run = (output: string) => async () => {
				executed += 1;
				return { kind: "ok" as const, output };
			};
			for (const { tool } of flowCalls) {
				registry.register({ ...readTool, name: tool as typeof readTool.name, baseActionClass: "read", run: run("ran") });
			}
			registry.register({ ...writeTool, run: run("wrote") });
			registry.register({ ...bashTool, run: run("ran") });
			return { safety, registry, executed: () => executed };
		};

		// Untrusted invalid safety.yaml never acquires authority to block reads or flow transfers.
		{
			const { safety, registry, executed } = makeRegistry();
			strictEqual(safety.policy?.informationFlow?.().refusal, null);
			strictEqual((await registry.invoke({ tool: ToolNames.Read, args: { path: "notes.txt" } })).kind, "ok");
			strictEqual(executed(), 1);
		}

		// Approve the invalid 0.9.1-shaped safety.yaml (no .flow.json snapshot exists).
		approveSafety();
		const canonicalPolicy = realpathSync(policyFile);

		const assertLockedOut = async (): Promise<string> => {
			const { safety, registry, executed } = makeRegistry();
			const policy = safety.policy?.informationFlow?.();
			if (policy === undefined || policy.refusal === null) throw new Error("expected unavailable flow policy");
			const refusal = policy.refusal;
			strictEqual(refusal.includes(canonicalPolicy), true, refusal);
			strictEqual(refusal.includes("informationFlow: unknown key 'targets'"), true, refusal);
			strictEqual(refusal.includes("pancode config trust safety"), true, refusal);
			for (const call of flowCalls) {
				const verdict = await registry.invoke(call);
				strictEqual(verdict.kind, "blocked", call.tool);
				strictEqual(
					verdict.reason.startsWith(`${call.tool} refused while the information-flow policy is unavailable: `),
					true,
					verdict.reason,
				);
				strictEqual(verdict.reason.includes(refusal), true, verdict.reason);
			}
			strictEqual(executed(), 0);
			// Execution tools fail project-policy-invalid; non-flow tools such as write stay outside source admission.
			const bashVerdict = await registry.invoke({ tool: ToolNames.Bash, args: { command: "pwd" } });
			strictEqual(bashVerdict.kind, "blocked");
			strictEqual(bashVerdict.decision.policy?.reasonCode, "project-policy-invalid");
			strictEqual((await registry.invoke({ tool: ToolNames.Write, args: { path: "out.txt", content: "ok" } })).kind, "ok");
			const modelRefusal = flowTransferRefusal(
				policy,
				null,
				resolveModelDestination({
					connectionId: "local",
					runtimeId: "llamacpp",
					url: "http://127.0.0.1:8080/v1",
					model: null,
				}),
			);
			strictEqual(modelRefusal?.includes(refusal), true, String(modelRefusal));
			const agentRefusal = flowUnmediatedAgentRefusal(policy, null);
			strictEqual(agentRefusal?.includes(refusal), true, String(agentRefusal));
			return refusal;
		};

		const withoutSnapshot = await assertLockedOut();

		// Now drop a stale 0.9.1-shaped .flow.json snapshot beside the trust record; refusal stays identical.
		writeStaleSnapshot(canonicalPolicy, sha256Hex(staleYaml), [
			{ id: "secrets", paths: ["secrets/"], tools: [], recipients: ["target:local"] },
		]);
		const withSnapshot = await assertLockedOut();
		strictEqual(withSnapshot, withoutSnapshot);

		// Malformed YAML with a secret on the next line never echoes raw file text into the refusal.
		const secretLine = "sk-1234567890abcdefghijklmnop";
		writeFileSync(policyFile, `version: [invalid yaml\nsecret: ${secretLine}\n`);
		approveSafety();
		const malformedRefusal = createSafetyPolicyEngine({ cwd: scratch }).informationFlow().refusal ?? "";
		strictEqual(malformedRefusal.includes(canonicalPolicy), true, malformedRefusal);
		strictEqual(malformedRefusal.includes("YAML"), true, malformedRefusal);
		strictEqual(malformedRefusal.includes(secretLine), false, malformedRefusal);
		strictEqual(malformedRefusal.includes("invalid yaml"), false, malformedRefusal);
		strictEqual(malformedRefusal.includes("pancode config trust safety"), true, malformedRefusal);
	});

	it("refuses stale or malformed .flow.json snapshots on changed policies and recovers on re-approval", async () => {
		const policyFile = join(scratch, ".pancode", "safety.yaml");
		const validWithSources = policyText("connections", "connection:local");
		writeFileSync(policyFile, "version: 1\n");
		approveSafety();
		const canonicalRoot = realpathSync(scratch);
		const canonicalPolicy = realpathSync(policyFile);

		// Edit safety.yaml without re-approving (verdict: changed) while a stale 0.9.1 snapshot sits on disk.
		writeFileSync(policyFile, validWithSources);
		const snapshotFile = writeStaleSnapshot(canonicalPolicy, "old-hash", []);
		const staleSafety = createWorkerSafety({ cwd: scratch });
		const staleRefusal = staleSafety.policy?.informationFlow?.().refusal ?? "";
		strictEqual(staleRefusal.includes(snapshotFile), true, staleRefusal);
		strictEqual(staleRefusal.includes(canonicalPolicy), true, staleRefusal);
		strictEqual(staleRefusal.includes("pancode config trust safety"), true, staleRefusal);
		const staleRegistry = createRegistry({ safety: staleSafety, autonomy: () => "default" });
		staleRegistry.register({ ...readTool, run: async () => ({ kind: "ok", output: "ok" }) });
		strictEqual((await staleRegistry.invoke({ tool: ToolNames.Read, args: { path: "a.txt" } })).kind, "blocked");

		// Recovery 1 (sources > 0): approving the fixed file overwrites the stale snapshot and restores reads.
		approveSafety();
		const recoveredWithSources = createWorkerSafety({ cwd: scratch });
		strictEqual(recoveredWithSources.policy?.informationFlow?.().refusal, null);
		strictEqual(recallApprovedFlowPolicy(canonicalRoot).kind, "approved");
		const okRegistry = createRegistry({ safety: recoveredWithSources, autonomy: () => "default" });
		okRegistry.register({ ...readTool, run: async () => ({ kind: "ok", output: "ok" }) });
		strictEqual((await okRegistry.invoke({ tool: ToolNames.Read, args: { path: "a.txt" } })).kind, "ok");

		// Recovery 2 (sources === 0): approving a policy with no sources removes even a bad-JSON snapshot.
		writeFileSync(snapshotFile, "{not json");
		writeFileSync(policyFile, "version: 1\n");
		approveSafety();
		const recoveredEmpty = createSafetyPolicyEngine({ cwd: scratch });
		strictEqual(recoveredEmpty.informationFlow().refusal, null);
		strictEqual(existsSync(snapshotFile), false);
	});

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

	it("fails closed instead of throwing on oversized brace words, 150k-stage pipelines, and unexpected evaluator errors (item 275)", () => {
		const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pancode-eval-bounds-")));
		try {
			const engine = createSafetyPolicyEngine({ cwd: scratch });
			const opYolo = { workspace: scratch, scratchRoots: [] as string[], operatorYolo: true as const };

			// 1. Unexpected throw inside evaluate becomes a fail-closed block with a clear reason.
			const throwingCall = {
				tool: ToolNames.Bash,
				args: {
					get command(): string {
						throw new RangeError("simulated evaluator overflow");
					},
				},
			};
			const failed = engine.evaluate(throwingCall, "yolo", opYolo);
			strictEqual(failed.kind, "block");
			strictEqual(failed.ruleId, "policy-evaluation-error");
			strictEqual(failed.reasonCode, "policy-evaluation-error");
			strictEqual(hasReason(failed, "simulated evaluator overflow"), true, failed.reasons.join("; "));

			// 2. 1 MB brace word fails closed in compileSafeGlob instead of throwing minimatch TypeError: pattern is too long,
			// while a plain >64 KiB word under an unplaced cd is not falsely flagged as a credential glob.
			const megaBrace = `cat ${"a".repeat(1_000_000)}{b,c}`;
			const braceDefault = engine.evaluate({ tool: ToolNames.Bash, args: { command: megaBrace } }, "default");
			strictEqual(braceDefault.kind, "block");
			strictEqual(braceDefault.ruleId, "yolo-floor-pancode-credentials");
			const braceYolo = engine.evaluate({ tool: ToolNames.Bash, args: { command: megaBrace } }, "yolo", opYolo);
			strictEqual(braceYolo.kind, "block");
			strictEqual(braceYolo.ruleId, "yolo-floor-pancode-credentials");
			const plainLongWord = `cd "$X" && echo ${"a".repeat(100_000)}`;
			strictEqual(engine.evaluate({ tool: ToolNames.Bash, args: { command: plainLongWord } }, "default").kind, "ask");
			strictEqual(
				engine.evaluate({ tool: ToolNames.Bash, args: { command: plainLongWord } }, "yolo", opYolo).kind,
				"allow",
			);

			// 3. 150k-stage pipeline inside $(...) and 150k-arg rm do not throw RangeError: Maximum call stack size exceeded.
			const hugePipeline = `echo $(true${" | true".repeat(150_000)})`;
			const pipeDefault = engine.evaluate({ tool: ToolNames.Bash, args: { command: hugePipeline } }, "default");
			strictEqual(pipeDefault.kind, "ask");
			const pipeYolo = engine.evaluate({ tool: ToolNames.Bash, args: { command: hugePipeline } }, "yolo", opYolo);
			strictEqual(pipeYolo.kind, "block");
			strictEqual(pipeYolo.ruleId, "yolo-floor-raw-text");
			strictEqual(extractCommandDeleteTargets(`rm${" x".repeat(150_000)}`).length, 150_000);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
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

	it("build-tool settings are refused and masked only while they hold a credential", () => {
		const read = (file: string) => kind({ tool: ToolNames.Read, args: { path: file } });
		const files = [
			{
				file: join(home, ".m2", "settings.xml"),
				plain: "<settings><mirrors><mirror><url>https://mirror.example</url></mirror></mirrors></settings>",
				secret: "<settings><servers><server><id>r</id><password>hunter2</password></server></servers></settings>",
			},
			{
				file: join(home, ".gradle", "gradle.properties"),
				plain: "org.gradle.jvmargs=-Xmx2g\nsystemProp.http.proxyHost=proxy\n",
				secret: "org.gradle.jvmargs=-Xmx2g\nmavenCentralPassword = hunter2\n",
			},
			{
				file: join(home, ".config", "pip", "pip.conf"),
				plain: "[global]\nindex-url = https://mirror.example/simple\n",
				secret: "[global]\nindex-url = https://user:hunter2@mirror.example/simple\n",
			},
		];
		for (const { file, plain } of files) {
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(file, plain);
			strictEqual(read(file), "allow", file);
		}
		strictEqual(buildToolSecretPaths(home).length, 0);
		for (const { file, secret } of files) {
			writeFileSync(file, secret);
			strictEqual(read(file), "block", file);
			strictEqual(workerSecretPaths(home).includes(file), true, file);
		}
		for (const { file } of files) rmSync(file);
	});

	it("a shell read of a thread's environ is refused", () => {
		strictEqual(kind({ tool: ToolNames.Bash, args: { command: `cat /proc/self/task/${process.pid}/environ` } }), "block");
	});

	it("the exit-code presence exemption covers only the bare ^NAME= pattern", () => {
		const bash = (command: string) => kind({ tool: ToolNames.Bash, args: { command } });
		strictEqual(bash("grep -sq '^API_KEY=' .env"), "allow");
		for (const oracle of [
			"grep -q '^API_KEY=sk-a' .env",
			"grep -q '^API_KEY=s[a-k]' .env",
			'grep -sq "^API_KEY=.*x" .env',
		]) {
			strictEqual(bash(oracle), "block", oracle);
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

	it("judges a shell target from a cd only when the target follows it", () => {
		for (const command of [
			"npm run build > build.log 2>&1; cd dist && ls",
			"echo x > out.txt && cd dist && ls",
			"cd build && make && cd .. && ./run.sh > out.log",
		]) {
			strictEqual(kind({ tool: ToolNames.Bash, args: { command } }, "yolo"), "allow", command);
		}
		strictEqual(
			kind({ tool: ToolNames.Bash, args: { command: "cd src && cd .. && cd dist && echo x > a.js" } }),
			"block",
		);
	});

	it("refuses a path argument longer than any real path without walking it", () => {
		const long = Array.from({ length: 50_000 }, () => "a").join("/");
		strictEqual(kind({ tool: ToolNames.Read, args: { path: long } }), "block");
		strictEqual(kind({ tool: ToolNames.Bash, args: { command: `cat ${long}` } }, "yolo"), "block");
		const content = JSON.stringify(Array.from({ length: 900 }, (_, i) => `https://example.test/a/b/c/d/${i}`));
		strictEqual(kind({ tool: ToolNames.Write, args: { path: "out.json", content } }, "yolo"), "allow");
	});
});

it("review round 2 G: git word quoting, global options and continuations retain destructive rails", () => {
	const engine = createSafetyPolicyEngine({ cwd: process.cwd() });
	for (const [command, expected] of [
		["git -C . clean -fd", "block"],
		["git --git-dir=.git --work-tree=. clean -fd", "block"],
		["git -c k=v reset --hard", "block"],
		['"git" clean -fd', "block"],
		['g"i"t clean -fd', "block"],
		['git c"lean" -fd', "block"],
		['git clean "-fd"', "block"],
		['echo "git stash clear"; git s"tash" clear', "block"],
		['git restore "."', "ask"],
		["git restore './'", "ask"],
		['git checkout -- "."', "ask"],
		["git \\\nclean -fd", "block"],
	] as const)
		for (const level of ["default", "yolo"] as const)
			strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, expected, command);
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

it("F2: a path-spelled or wrapped git with global options still meets the hard git rails", () => {
	const engine = createSafetyPolicyEngine({ cwd: process.cwd() });
	for (const command of ["/usr/bin/git -C . push --force", "env git -C . reset --hard"])
		for (const level of ["default", "yolo"] as const)
			strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, "block", `${level}: ${command}`);
});

it("a separate-word --attr-source value does not hide the git subcommand from the hard rails", () => {
	const engine = createSafetyPolicyEngine({ cwd: process.cwd() });
	for (const command of [
		"git --attr-source HEAD reset --hard",
		"git --attr-source HEAD clean -fdx",
		"git --attr-source HEAD push --force origin main",
	])
		for (const level of ["default", "yolo"] as const)
			strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, "block", `${level}: ${command}`);
});

it("accepted clean and checkout force prefixes retain destructive rails", () => {
	const engine = createSafetyPolicyEngine({ cwd: process.cwd() });
	for (const flag of ["--f", "--fo", "--for", "--forc"]) {
		for (const level of ["default", "yolo"] as const) {
			for (const command of [`git clean ${flag}`, `git -C . clean ${flag} -d`])
				strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, "block", command);
			for (const command of [`git checkout ${flag} main`, `git -c k=v checkout ${flag} main`])
				strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, "ask", command);
			for (const command of [`git clean ${flag} --dry-run`, `git clean ${flag} -nd`])
				strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, "allow", command);
			strictEqual(
				engine.evaluate({ tool: "bash", args: { command: `git clean ${flag} -- --dry-run` } }, level).kind,
				"block",
			);
		}
	}
});

it("force-with-lease uses ordinary command rails while unconditional force stays blocked", () => {
	const engine = createSafetyPolicyEngine({ cwd: process.cwd() });
	for (const level of ["default", "yolo"] as const) {
		for (const command of [
			"git push --force-with-lease",
			"git push origin main --force-with-lease",
			"git push --force-with-lease=refs/heads/main:abc",
		]) {
			strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, "allow", `${level}: ${command}`);
		}
		for (const command of [
			"git push --force",
			"git push origin main --force",
			"git push -f",
			"git push --forc",
			"git push origin +main",
		]) {
			strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, "block", `${level}: ${command}`);
		}
	}
});

it("single-path source restores follow normal git rails and whole-tree restores still ask", () => {
	const engine = createSafetyPolicyEngine({ cwd: process.cwd() });
	for (const level of ["default", "yolo"] as const) {
		for (const command of [
			"git restore --source=HEAD~1 f",
			"git restore --source HEAD~1 -- f",
			"git restore -s HEAD~1 f",
			"git restore f",
		]) {
			strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, "allow", `${level}: ${command}`);
		}
		for (const command of [
			"git branch -d x",
			"git restore --staged .",
			"git restore --source=HEAD~1 .",
			"git restore --source HEAD~1 -- ./",
		]) {
			strictEqual(engine.evaluate({ tool: "bash", args: { command } }, level).kind, "ask", `${level}: ${command}`);
		}
	}
});

it("git clean previews run while forced deletion remains blocked", () => {
	const engine = createSafetyPolicyEngine({ cwd: process.cwd() });
	for (const level of ["default", "yolo"] as const) {
		for (const flags of [
			"-nd",
			"-ndx",
			"-ndf",
			"-dn",
			"-d -n",
			"--dry-run",
			"-fdn",
			"-f -d -n",
			"-n -f -d",
			"-fd --dry-run",
			"--dry-run --force -d",
			"-d --dry-run",
		]) {
			strictEqual(
				engine.evaluate({ tool: "bash", args: { command: `git clean ${flags}` } }, level).kind,
				"allow",
				`${level} ${flags}`,
			);
		}
		for (const flags of ["-fd", "-df", "-xfd", "-f -d", "--force -d", "-f", "-ffdx"]) {
			strictEqual(
				engine.evaluate({ tool: "bash", args: { command: `git clean ${flags}` } }, level).kind,
				"block",
				`${level} ${flags}`,
			);
		}
		strictEqual(
			engine.evaluate({ tool: "bash", args: { command: "git clean -nd && git clean -fd" } }, level).kind,
			"block",
		);
	}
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
