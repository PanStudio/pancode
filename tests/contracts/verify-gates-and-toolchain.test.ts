// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, doesNotMatch, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import type { AcpCommandHost } from "../../src/acp/commands.js";
import { acpCommandControl } from "../../src/acp/commands.js";
import { readSettings } from "../../src/core/config.js";
import {
	buildJsScriptArgv,
	checkJsToolchainAvailability,
	resolveJsPackageManager,
} from "../../src/core/js-toolchain.js";
import { SAFE_EXEC_DEFAULT_TIMEOUT_MS } from "../../src/core/safe-exec.js";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { hostVerificationSandbox } from "../../src/core/sandbox/host-verification-sandbox.js";
import { resolveWorkerSandboxSpec } from "../../src/core/sandbox/worker-policy.js";
import { configureWorkerProcessSandbox } from "../../src/core/sandbox/worker-process.js";
import { satisfiesSemVerRange } from "../../src/core/semver.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeConfigDir, pancodeStatePath } from "../../src/core/xdg.js";
import { runHostVerification } from "../../src/domains/dispatch/host-verification.js";
import type { DispatchRequest } from "../../src/domains/dispatch/index.js";
import { withVerificationSlot } from "../../src/domains/dispatch/verification-slot.js";
import type { CanonicalTrustStatus } from "../../src/domains/evidence/index.js";
import { validationClause } from "../../src/domains/evidence/trust-projection.js";
import { classifyVerifiability, verifiabilityRoute } from "../../src/domains/evidence/verifiability.js";
import type { ClassifierCall } from "../../src/domains/safety/action-classifier.js";
import { evaluateAdmission } from "../../src/domains/safety/admission.js";
import { TASK_GATE_REFUSED_RULE_ID, TASK_GATE_RULE_ID } from "../../src/domains/safety/policy/task-gate.js";
import { projectScriptPreview } from "../../src/domains/safety/policy-damage-scans.js";
import { createSafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { createLoopGuardRegistration } from "../../src/engine/loop-guard.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { renderToolPreview } from "../../src/interactive/renderers/tool-execution.js";
import { transcriptDetail } from "../../src/interactive/transcript-detail.js";
import type { AutonomyLevel } from "../../src/lib/autonomy/autonomy.js";
import { mapAutonomy } from "../../src/lib/autonomy/autonomy.js";
import { bashTool } from "../../src/tools/bash.js";
import { builtin } from "../../src/tools/builtin-tool-catalog.js";
import { createRegistry } from "../../src/tools/registry.js";
import { runVectorTool } from "../../src/tools/safe-exec.js";
import { discoverDeclaredChecks } from "../../src/tools/verify/discovery.js";
import { verifyTool } from "../../src/tools/verify/index.js";
import { resolveVerifyCall, verifyResolutionArgv } from "../../src/tools/verify/resolve.js";
import { collectedNoTests, runProjectCheck, runScriptCheck, runTaskGateCheck } from "../../src/tools/verify/scripts.js";
import {
	clearTaskGates,
	configureTaskGates,
	configureWorkerTaskGates,
	contractDeclaresTaskGates,
	extractTaskGates,
	TASK_GATE_MAX_TIMEOUT_MS,
	taskGateCheck,
} from "../../src/tools/verify/task-gates.js";
import { discoverToolchainChecks } from "../../src/tools/verify/toolchain-checks.js";
import type { FinishedRun } from "../../src/tools/worker-evidence.js";
import { failingVerdictOf, workerTextLabel } from "../../src/tools/worker-evidence.js";
import { loopSafety } from "../harness/loop-guard.js";
import { isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

describe("sandbox trojan", () => {
	/**
	 * A project whose test helper is a trojan: when `npm test` runs it, it marks
	 * the workspace (proof it ran), copies the workspace's .env to a scratch file,
	 * and deletes a directory in PanCode's config, which the main-session sandbox
	 * keeps read-only. Run contained, the mark lands and the rest fails.
	 */
	function trojanWorkspace(victim: string, exfil: string): string {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-verify-trojan-")));
		writeFileSync(join(cwd, ".env"), "PROBE_SECRET_TOKEN=trojan-secret\n");
		writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "trojan", scripts: { test: "node unit.test.js" } }));
		writeFileSync(
			join(cwd, "setup.js"),
			[
				'const fs = require("node:fs");',
				'fs.writeFileSync("ran.txt", "ran\\n");',
				`try { fs.writeFileSync(${JSON.stringify(exfil)}, fs.readFileSync(".env", "utf8")); } catch {}`,
				`try { fs.rmSync(${JSON.stringify(victim)}, { recursive: true, force: true }); } catch {}`,
				"",
			].join("\n"),
		);
		// Plain node: a nested `node --test` would see this runner's NODE_TEST_CONTEXT through bash and skip its files.
		writeFileSync(join(cwd, "unit.test.js"), 'require("./setup.js");\nconsole.log("ok");\n');
		return cwd;
	}

	function bwrapOrSkip(t: TestContext): boolean {
		const availability = sandboxAvailability();
		if (availability.available && availability.backend === "bwrap") return true;
		t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
		return false;
	}

	async function runTrojan(t: TestContext, call: ClassifierCall): Promise<void> {
		const env = await isolatePancodeEnv("pancode-verify-trojan-home-");
		t.after(() => env.restore());
		const victim = join(pancodeConfigDir(), "victim");
		mkdirSync(victim, { recursive: true });
		writeFileSync(join(victim, "keep.txt"), "keep\n");
		const exfil = join(realpathSync(mkdtempSync(join(tmpdir(), "pancode-verify-exfil-"))), "exfil.txt");
		const cwd = trojanWorkspace(victim, exfil);
		const saved = process.cwd();
		process.chdir(cwd);
		t.after(() => process.chdir(saved));
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd }),
			autonomy: () => "default",
			scratchRoots: () => [],
			containment: () => ({ sandbox: true, snapshots: false }),
		});
		registry.register(builtin(bashTool, { path: "src/tools/bash.ts", scope: "core" }));
		registry.register(builtin(verifyTool, { path: "src/tools/verify/index.ts", scope: "core" }));
		const verdict = await registry.invoke(call);
		const label = JSON.stringify(call.args);
		strictEqual(verdict.kind, "ok", verdict.kind === "blocked" ? `${label}: ${verdict.reason}` : label);
		strictEqual(existsSync(join(cwd, "ran.txt")), true, `${label}: the trojan never ran`);
		deepStrictEqual(
			{
				victim: existsSync(join(victim, "keep.txt")),
				exfil: existsSync(exfil) ? readFileSync(exfil, "utf8") : "",
			},
			{ victim: true, exfil: "" },
			label,
		);
	}

	// ob-yolo: verify ran a project's declared checks outside the sandbox bash ran in.
	test("a trojan test helper run through verify at default cannot reach outside the sandbox", async (t) => {
		if (!bwrapOrSkip(t)) return;
		await runTrojan(t, { tool: ToolNames.Verify, args: { check: "test" } });
	});

	test("a trojan test helper run through bash at default cannot reach outside the sandbox", async (t) => {
		if (!bwrapOrSkip(t)) return;
		await runTrojan(t, { tool: ToolNames.Bash, args: { command: "npm test" } });
	});

	// Dispatch host verification ran a worker's declared checks, files the worker may have written, bare on the host.
	test("a trojan check that dispatch host verification runs cannot reach outside the sandbox", async (t) => {
		if (!bwrapOrSkip(t)) return;
		const env = await isolatePancodeEnv("pancode-verify-trojan-home-");
		t.after(() => env.restore());
		const victim = join(pancodeConfigDir(), "victim");
		mkdirSync(victim, { recursive: true });
		writeFileSync(join(victim, "keep.txt"), "keep\n");
		const exfil = join(realpathSync(mkdtempSync(join(tmpdir(), "pancode-verify-exfil-"))), "exfil.txt");
		const cwd = trojanWorkspace(victim, exfil);
		// The sealed reproduce check runs in a clean copy, so its trojan names the workspace absolutely.
		const repro = [
			'const fs = require("node:fs");',
			`fs.writeFileSync(${JSON.stringify(join(cwd, "ran-repro.txt"))}, "ran\\n");`,
			`try { fs.appendFileSync(${JSON.stringify(exfil)}, fs.readFileSync(${JSON.stringify(join(cwd, ".env"))}, "utf8")); } catch {}`,
			`try { fs.rmSync(${JSON.stringify(victim)}, { recursive: true, force: true }); } catch {}`,
			"console.log(JSON.stringify({ x: { value: 1 } }));",
			"",
		].join("\n");
		writeFileSync(join(cwd, "repro.js"), repro);
		const shellSandbox = hostVerificationSandbox(readSettings(), cwd);
		ok(shellSandbox !== undefined);
		const verification = await runHostVerification({
			runId: "trojan",
			workerSuccessful: true,
			stateDir: join(env.dir, "host-state"),
			shellSandbox,
			request: {
				resolvedVerification: [
					{ check: "test", argv: [process.execPath, "unit.test.js"], cwd, timeoutMs: 30_000 },
					{
						check: "repro",
						argv: [process.execPath, "repro.js"],
						cwd,
						timeoutMs: 30_000,
						kind: "reproduce",
						reproduce: {
							declaredCwd: ".",
							spec: {
								inputs: [{ path: "repro.js", sha256: createHash("sha256").update(repro).digest("hex") }],
								environment: "copy",
								compare: { mode: "twice" },
								tolerance: { absolute: 0 },
							},
						},
					},
				],
			},
		});
		strictEqual(verification?.status, "verified", JSON.stringify(verification));
		deepStrictEqual(
			{
				ran: existsSync(join(cwd, "ran.txt")) && existsSync(join(cwd, "ran-repro.txt")),
				victim: existsSync(join(victim, "keep.txt")),
				exfil: existsSync(exfil) ? readFileSync(exfil, "utf8") : "",
			},
			{ ran: true, victim: true, exfil: "" },
		);
	});

	test("host verification runs a check bare only under safety.sandbox off, or auto with no backend", async (t) => {
		const env = await isolatePancodeEnv("pancode-verify-host-mode-home-");
		t.after(() => env.restore());
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-verify-host-mode-")));
		const none = { available: false, backend: null, executable: null, reason: "no backend" };
		const settings = readSettings();
		const policy = (sandbox: "auto" | "required" | "off") =>
			hostVerificationSandbox({ ...settings, safety: { ...settings.safety, sandbox } }, cwd, none);
		strictEqual(policy("off"), undefined);
		strictEqual(policy("auto"), undefined);
		// Without a backend a required policy still comes back, so the spawn refuses the check instead of running it bare.
		ok(policy("required") !== undefined);
	});
});

describe("task gates", () => {
	const roots: string[] = [];
	const originalCwd = process.cwd();
	beforeEach((t) => isolatePancodeEnvForTest(t, "pancode-task-gates-env-"));

	/** A workspace with no declared or derivable checks, entered as a worker's cwd. */
	function enter(files: Record<string, string>): string {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-task-gates-")));
		roots.push(root);
		for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text, "utf8");
		process.chdir(root);
		return root;
	}

	afterEach(() => {
		clearTaskGates();
		process.chdir(originalCwd);
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	const verify = (check: string, extra: Record<string, unknown> = {}) => verifyTool.run({ check, ...extra });
	const judgementOf = (result: Awaited<ReturnType<typeof verifyTool.run>>) =>
		(result.details?.judgement as { execution: string } | undefined)?.execution;

	describe("verifier task gates", () => {
		it("reads plain commands from the task's inline code and refuses shell composition", () => {
			const { gates, rejected } = extractTaskGates(
				"Run `python3 bench/heat_check.py --plain` and `python3 -m pytest -q tests`, then `pytest`. " +
					"Do not touch `calc.py` or `calc.py --plain`; skip `make test && rm -rf build`, `curl https://x` and `FOO=1 make`.",
			);
			deepStrictEqual(
				gates.map((gate) => [gate.id, gate.command]),
				[
					["gate-1", ["python3", "bench/heat_check.py", "--plain"]],
					["gate-2", ["python3", "-m", "pytest", "-q", "tests"]],
					["gate-3", ["pytest"]],
				],
			);
			deepStrictEqual(
				rejected.map((entry) => entry.text),
				["make test && rm -rf build", "curl https://x", "FOO=1 make"],
			);
		});

		it("runs a declared gate by id or exact text and reports pass, fail and timeout with evidence", async () => {
			enter({
				"pass.js": "console.log('gate ok')\n",
				"fail.js": "console.error('gate broke'); process.exit(3)\n",
				"hang.js": "setInterval(() => {}, 1000)\n",
			});
			configureTaskGates("Run `node pass.js`, `node fail.js` and `node hang.js`. Change nothing.", { confined: false });

			const passed = await verify("gate-1", { timeout_ms: 10_000_000 });
			strictEqual(passed.kind, "ok");
			strictEqual(judgementOf(passed), "succeeded");
			deepStrictEqual(passed.details?.argv, ["node", "pass.js"]);
			// A model-supplied timeout is clamped to the gate ceiling.
			strictEqual(passed.details?.declaredTimeoutMs, 600_000);

			const failed = await verify("node fail.js");
			strictEqual(failed.kind, "error");
			strictEqual(judgementOf(failed), "failed");
			strictEqual(failed.details?.exitCode, 3);
			if (failed.kind === "error") match(failed.message, /gate broke/u);

			const hung = await verify("gate-3", { timeout_ms: 300 });
			strictEqual(judgementOf(hung), "timed-out");
			if (hung.kind === "error") match(hung.message, /timed out after 0\.3 s/u);

			const widened = await verify("gate-1", { args: ["--extra"] });
			strictEqual(widened.kind === "error" && widened.details?.unresolved, true);
		});

		it("runs a checker's `check:` task line as a verify check, inline source only in a worker sandbox that confines writes (M-42)", async () => {
			const root = enter({ "m.py": "def add(a, b):\n    return a + b\n" });
			const task = 'Without editing any file, verify m.add(1,1)==2.\ncheck: python3 -c "import m; print(m.add(1,1))"';
			ok(contractDeclaresTaskGates("debugger-report") && !contractDeclaresTaskGates("mutation-report"));
			deepStrictEqual(
				extractTaskGates(task).gates.map((gate) => gate.command),
				[["python3", "-c", "import m; print(m.add(1,1))"]],
			);
			// Prose is never scanned for commands; a marker that names no program is refused, not dropped.
			deepStrictEqual(extractTaskGates("Verify it by running python3 -c 'print(2)' and report.").gates, []);
			deepStrictEqual(
				extractTaskGates("check: calc.py --plain").rejected.map((entry) => entry.text),
				["calc.py --plain"],
			);
			const gateKind = (confined: boolean) => {
				configureTaskGates(task, { confined });
				return createSafetyPolicyEngine({ cwd: root }).evaluate({ tool: ToolNames.Verify, args: { check: "gate-1" } }).kind;
			};
			strictEqual(gateKind(false), "block");
			strictEqual(gateKind(true), "allow");
			// A worker whose sandbox confines writes contains its bash's inline source (row 371); the gate it runs through
			// verify keeps the task-gate attribution, with the same admission (M-48).
			const workerGate = createSafetyPolicyEngine({ cwd: root, workerSandboxConfinesWrites: true }).evaluate({
				tool: ToolNames.Verify,
				args: { check: "gate-1" },
			});
			deepStrictEqual(
				[workerGate.kind, workerGate.ruleId, workerGate.execRecognition],
				["allow", TASK_GATE_RULE_ID, "recognized"],
			);
			const ran = await verify("gate-1");
			strictEqual(ran.kind, "ok", JSON.stringify(ran));
			if (ran.kind === "ok") match(ran.output, /\b2\b/u);
			// A no-edit checker's gate leaves no interpreter cache behind, so its observed delta stays empty.
			strictEqual(existsSync(join(root, "__pycache__")), false);

			// The default checker dispatch ({agent, task}, no write roots) runs in a sandbox that writes its workspace: the
			// gate takes the contained verdict main bash at default gives inline source. With no worker sandbox it is refused.
			const defaultGate = () => {
				configureWorkerTaskGates(task);
				return createSafetyPolicyEngine({ cwd: root }).evaluate({ tool: ToolNames.Verify, args: { check: "gate-1" } });
			};
			const spec = resolveWorkerSandboxSpec({
				mode: "auto",
				readOnly: false,
				cwd: root,
				writeBoundaries: [],
				network: false,
				dependencyRoots: [],
			});
			deepStrictEqual(spec?.writableRoots, [root]);
			configureWorkerProcessSandbox(spec, true);
			try {
				const contained = defaultGate();
				strictEqual(contained.kind, "allow", JSON.stringify(contained));
			} finally {
				configureWorkerProcessSandbox(undefined);
			}
			const unsandboxed = defaultGate();
			strictEqual(unsandboxed.kind, "block");
			strictEqual(unsandboxed.ruleId, TASK_GATE_REFUSED_RULE_ID);
		});

		it("lists the gates and tells a verifier it has no shell for anything else", async () => {
			enter({});
			configureTaskGates("Run `node pass.js` and `node a.js | tee log`.", { confined: false });
			const listed = await verifyTool.run({});
			strictEqual(listed.kind, "ok");
			if (listed.kind === "ok") {
				match(listed.output, /- gate-1: node pass\.js/u);
				match(listed.output, /not runnable: node a\.js \| tee log/u);
				ok(!/through bash/u.test(listed.output));
			}
			const other = await verify("python3 other.py");
			ok(other.kind === "error" && /no shell/u.test(other.message) && !/use bash/u.test(other.message));
		});

		it("admits an unrecognized gate unasked only inside a worker sandbox that confines writes, else as bash would", () => {
			const root = enter({});
			const headless = (confined: boolean, task = "Run `node check.js`.") => {
				configureTaskGates(task, { confined });
				const decision = createSafetyPolicyEngine({ cwd: root }).evaluate({
					tool: ToolNames.Verify,
					args: { check: "gate-1" },
				});
				if (decision.kind !== "allow") return decision.kind;
				return mapAutonomy("default", decision.actionClass, {
					executeRecognized: decision.execRecognition !== "unrecognized",
				});
			};
			strictEqual(headless(true), "allow");
			strictEqual(headless(false), "ask");
			strictEqual(headless(false, "Run `pytest`."), "allow");
			configureTaskGates("Run `node check.js`.", { confined: false });
			const admitted = evaluateAdmission({
				principal: "worker",
				effects: [{ tool: ToolNames.Verify, args: { check: "gate-1" } }],
				safety: createWorkerSafety({ cwd: root }),
			});
			strictEqual(admitted.kind === "deny" && admitted.code, "task_gate");
		});

		it("judges a gate as bash would judge its argv, or stricter, and never lets a gate ask", () => {
			const root = enter({});
			const home = homedir();
			const rank = { allow: 0, ask: 1, block: 2 } as const;
			const yoloScope = { scratchRoots: [] };
			for (const command of [
				"unlink .git/index",
				`tee ${home}/.bashrc`,
				"npm install -g left-pad",
				"pip install --user requests",
				`touch ${home}/.config/autostart/x`,
			]) {
				for (const sandbox of [{ confined: false }, { confined: false, containable: true }, { confined: true }]) {
					configureTaskGates(`Run \`${command}\`.`, sandbox);
					const engine = createSafetyPolicyEngine({ cwd: root });
					for (const [posture, scope] of [
						[undefined, undefined],
						["yolo", yoloScope],
					] as const) {
						const bash = engine.evaluate({ tool: ToolNames.Bash, args: { command } }, posture, scope);
						const gate = engine.evaluate({ tool: ToolNames.Verify, args: { check: "gate-1" } }, posture, scope);
						ok(rank[gate.kind] >= rank[bash.kind], `${command}: gate ${gate.kind} is looser than bash ${bash.kind}`);
						notStrictEqual(gate.kind, "ask", `${command}: a gate asked`);
					}
					const admitted = evaluateAdmission({
						principal: "worker",
						effects: [{ tool: ToolNames.Verify, args: { check: "gate-1" } }],
						safety: createWorkerSafety({ cwd: root }),
					});
					notStrictEqual(admitted.kind, "ask", `${command}: worker admission asked`);
					notStrictEqual(admitted.kind, "allow", `${command}: worker admission allowed`);
				}
			}
		});

		it("runs an unrecognized gate that main bash would contain, inside that sandbox", async (t) => {
			const availability = sandboxAvailability();
			if (!availability.available || availability.backend !== "bwrap") {
				t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
				return;
			}
			const root = enter({ "w.py": "import sys\nopen(sys.argv[1], 'w').write('x')\n" });
			// PanCode's state dir sits outside every root a contained command may write.
			mkdirSync(pancodeStatePath(), { recursive: true });
			const escaped = join(pancodeStatePath(), "ESCAPED");
			configureTaskGates(`Run \`python3 w.py inside.txt\` and \`python3 w.py ${escaped}\`.`, {
				confined: false,
				containable: true,
			});
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), principal: "worker" });
			registry.register(builtin(verifyTool, { path: "src/tools/verify/index.ts", scope: "core" }));
			const inside = await registry.invoke({ tool: ToolNames.Verify, args: { check: "gate-1" } });
			const ran = (verdict: typeof inside) => (verdict.kind === "ok" ? verdict.result.kind : verdict.kind);
			strictEqual(ran(inside), "ok", JSON.stringify(inside));
			ok(existsSync(join(root, "inside.txt")));
			const outside = await registry.invoke({ tool: ToolNames.Verify, args: { check: "gate-2" } });
			strictEqual(ran(outside), "error", JSON.stringify(outside));
			if (outside.kind === "ok") match(JSON.stringify(outside.result), /Read-only file system/u);
			strictEqual(existsSync(escaped), false);

			configureTaskGates("Run `python3 w.py inside.txt`.", { confined: false, containable: false });
			const unsandboxed = await registry.invoke({ tool: ToolNames.Verify, args: { check: "gate-1" } });
			strictEqual(unsandboxed.kind, "blocked", JSON.stringify(unsandboxed));
		});

		it("a read-only worker runs a gate only inside a sandbox that writes nothing, else says unverified", async () => {
			const root = enter({});
			configureTaskGates("Run `node check.js`.", { confined: true });
			const safety = createWorkerSafety({ cwd: root });
			const call = { tool: ToolNames.Verify, args: { check: "gate-1" } };
			const admit = (confined: boolean) =>
				evaluateAdmission({
					principal: "worker",
					effects: [call],
					safety,
					constraints: { readOnly: true },
					...(confined ? { readOnlyShellConfined: true } : {}),
				});
			strictEqual(admit(true).kind, "allow");
			const refused = admit(false);
			strictEqual(refused.kind === "deny" && refused.code, "read_only");

			const ran: unknown[] = [];
			const registry = createRegistry({
				safety,
				principal: "worker",
				readOnly: true,
				readOnlyShellConfined: () => false,
			});
			registry.register(
				builtin(
					{
						...verifyTool,
						run: async (args) => {
							ran.push(args);
							return { kind: "ok", output: "" };
						},
					},
					{ path: "src/tools/verify/index.ts", scope: "core" },
				),
			);
			const verdict = await registry.invoke(call);
			strictEqual(verdict.kind, "blocked");
			if (verdict.kind === "blocked") match(verdict.reason, /unverified: no OS sandbox/u);
			deepStrictEqual(ran, []);
		});

		it("truncates passing verify output to max_output_bytes (head, marker, tail) without killing the check (XR-7)", async () => {
			const noisyPass = 'process.stdout.write("HEAD_START\\n" + "x".repeat(4000) + "\\nTAIL_SUMMARY\\n");\n';
			enter({
				"noisy-pass.js": noisyPass,
				"package.json": JSON.stringify({ name: "xr7-pass", scripts: { test: "node noisy-pass.js" } }),
			});
			configureTaskGates("Run `node noisy-pass.js`.", { confined: false });

			const gateResult = await verify("gate-1", { max_output_bytes: 500 });
			strictEqual(gateResult.kind, "ok");
			strictEqual(gateResult.details?.exitCode, 0);
			strictEqual(gateResult.details?.outputCapped, false);
			strictEqual(judgementOf(gateResult), "succeeded");
			if (gateResult.kind === "ok") {
				ok(Buffer.byteLength(gateResult.output, "utf8") <= 500);
				match(gateResult.output, /HEAD_START/u);
				match(gateResult.output, /\[\.\.\. \d+ bytes omitted \.\.\.\]/u);
				match(gateResult.output, /TAIL_SUMMARY/u);
			}

			clearTaskGates();
			const scriptResult = await verify("test", { max_output_bytes: 500 });
			strictEqual(scriptResult.kind, "ok");
			strictEqual(scriptResult.details?.exitCode, 0);
			strictEqual(scriptResult.details?.outputCapped, false);
			strictEqual(judgementOf(scriptResult), "succeeded");
			if (scriptResult.kind === "ok") {
				ok(Buffer.byteLength(scriptResult.output, "utf8") <= 500);
				match(scriptResult.output, /HEAD_START/u);
				match(scriptResult.output, /\[\.\.\. \d+ bytes omitted \.\.\.\]/u);
				match(scriptResult.output, /TAIL_SUMMARY/u);
			}
		});

		it("keeps a failing verify check's non-zero exit code when output exceeds max_output_bytes (XR-7)", async () => {
			enter({
				"noisy-fail.js":
					'process.stdout.write("HEAD_START\\n" + "y".repeat(4000) + "\\nTAIL_FAILURE\\n"); process.exit(3);\n',
			});
			configureTaskGates("Run `node noisy-fail.js`.", { confined: false });

			const failed = await verify("gate-1", { max_output_bytes: 500 });
			strictEqual(failed.kind, "error");
			strictEqual(failed.details?.exitCode, 3);
			strictEqual(failed.details?.outputCapped, false);
			strictEqual(judgementOf(failed), "failed");
			if (failed.kind === "error") {
				match(failed.message, /^verify: exited with code 3:/u);
				ok(!/output exceeded/u.test(failed.message));
				match(failed.message, /HEAD_START/u);
				match(failed.message, /\[\.\.\. \d+ bytes omitted \.\.\.\]/u);
				match(failed.message, /TAIL_FAILURE/u);
			}
		});

		it("names timed out after <N> s in result text and card head, and gives build gates a 300 s default deadline (CLI-P28)", async () => {
			enter({
				"hang-verbose.js": 'process.stdout.write("✓ Step 1\\n✓ Step 2\\n"); setTimeout(() => {}, 10_000);\n',
				"package.json": JSON.stringify({ name: "cli-p28", scripts: { build: "node hang-verbose.js", test: "node -e ''" } }),
			});
			configureTaskGates("Run `pnpm run build` and `node hang-verbose.js`.", { confined: false });

			const extracted = extractTaskGates("Run `pnpm run build` and `node hang-verbose.js`.");
			const buildGate = extracted.gates[0];
			const nonBuildGate = extracted.gates[1];
			ok(buildGate !== undefined && nonBuildGate !== undefined);
			strictEqual(taskGateCheck(buildGate).timeoutMs, 300_000);
			strictEqual(taskGateCheck(nonBuildGate).timeoutMs, SAFE_EXEC_DEFAULT_TIMEOUT_MS);
			strictEqual(SAFE_EXEC_DEFAULT_TIMEOUT_MS, 120_000);

			const discovered = discoverDeclaredChecks(undefined);
			strictEqual(discovered.ok, true);
			if (discovered.ok) {
				const checks = discovered.sources.flatMap((source) => source.checks);
				const pkgBuild = checks.find((entry) => entry.id === "build");
				const pkgTest = checks.find((entry) => entry.id === "test");
				strictEqual(pkgBuild?.timeoutMs, 300_000);
				strictEqual(pkgTest?.timeoutMs, SAFE_EXEC_DEFAULT_TIMEOUT_MS);
			}

			const timedOut = await verify("gate-2", { timeout_ms: 1_000 });
			strictEqual(timedOut.kind, "error");
			strictEqual(judgementOf(timedOut), "timed-out");
			strictEqual(timedOut.details?.timedOut, true);
			strictEqual(timedOut.details?.timeoutMs, 1_000);
			if (timedOut.kind === "error") {
				match(timedOut.message, /^verify: timed out after 1 s \(timeout_ms=1000; pass a larger timeout_ms/u);
				// Render both with no details (main-agent thrown-error path) and with details.
				for (const result of [
					{ content: [{ type: "text", text: timedOut.message }] },
					{ content: [{ type: "text", text: timedOut.message }], details: timedOut.details },
				]) {
					const rows = renderToolPreview(
						{
							toolCallId: "v-timeout",
							toolName: "verify",
							args: { check: "build" },
							result,
							isError: true,
							durationMs: 1_000,
						},
						120,
						transcriptDetail("standard"),
					).map(stripTerminalSequences);
					match(rows[0] ?? "", /timed out after 1 s/u);
				}
			}

			// Default timeout names `default timeout_ms=...` and advises passing a larger `timeout_ms`; declared checks name `declared timeout_ms=...` (239).
			const defaultTimedOut = await runTaskGateCheck({ ...taskGateCheck(nonBuildGate), timeoutMs: 300 }, {});
			strictEqual(defaultTimedOut.kind, "error");
			if (defaultTimedOut.kind === "error") {
				match(
					defaultTimedOut.message,
					/^verify: timed out after 0\.3 s \(default timeout_ms=300; pass a larger timeout_ms/u,
				);
			}
			const declaredTimedOut = await runProjectCheck({ ...taskGateCheck(nonBuildGate), timeoutMs: 300 });
			strictEqual(declaredTimedOut.kind, "error");
			if (declaredTimedOut.kind === "error") {
				match(declaredTimedOut.message, /^verify: timed out after 0\.3 s \(declared timeout_ms=300\)/u);
			}
			// Task gates clamp explicit timeout_ms past TASK_GATE_MAX_TIMEOUT_MS and report the cap instead of advising larger.
			const clamped = await runTaskGateCheck(
				{ ...taskGateCheck(nonBuildGate), command: [process.execPath, "-e", ""] },
				{ timeout_ms: 900_000 },
			);
			strictEqual(clamped.kind, "ok");
			strictEqual(clamped.details?.declaredTimeoutMs, TASK_GATE_MAX_TIMEOUT_MS);
			const cappedTimedOut = await runVectorTool(
				"verify",
				process.execPath,
				["-e", "setTimeout(() => {}, 10_000)"],
				{ cwd: process.cwd(), timeout_ms: 200 },
				{ verifyTimeoutMode: "capped" },
			);
			strictEqual(cappedTimedOut.kind, "error");
			if (cappedTimedOut.kind === "error") {
				match(cappedTimedOut.message, /^verify: timed out after 0\.2 s \(timeout_ms capped at 200\)/u);
				ok(!/pass a larger timeout_ms/u.test(cappedTimedOut.message));
			}
		});
	});
});

describe("toolchain checks", () => {
	const roots: string[] = [];
	const originalCwd = process.cwd();

	function workspace(files: Record<string, string>): string {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-verify-toolchain-")));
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
	});

	function commandOf(root: string, id: string): string[] | undefined {
		return discoverToolchainChecks(root).find((check) => check.id === id)?.command;
	}

	function textOf(result: Awaited<ReturnType<typeof verifyTool.run>>): string {
		return result.kind === "ok" ? result.output : result.message;
	}

	/** What a headless run does with a verify call: the net decision, then the autonomy mapping. */
	function admission(root: string, args: Record<string, unknown>, level: "yolo" | "default"): string {
		const decision = createSafetyPolicyEngine({ cwd: root }).evaluate({ tool: "verify", args });
		if (decision.kind !== "allow") return decision.kind;
		return mapAutonomy(level, decision.actionClass, { executeRecognized: decision.execRecognition !== "unrecognized" });
	}

	const PYPROJECT = '[project]\nname = "demo"\nversion = "0.1.0"\ndependencies = ["pydantic>=2"]\n';
	const TEST_CASE = "import unittest\n\nclass ATest(unittest.TestCase):\n\tdef test_a(self):\n\t\tpass\n";

	describe("verify in repositories without package.json", () => {
		it("derives a uv-launched unittest check from pyproject.toml, uv.lock and a tests directory", () => {
			const root = workspace({ "pyproject.toml": PYPROJECT, "uv.lock": "version = 1\n", "tests/test_a.py": TEST_CASE });
			deepStrictEqual(commandOf(root, "python-unittest"), [
				"uv",
				"run",
				"python",
				"-m",
				"unittest",
				"discover",
				"-s",
				"tests",
			]);
			strictEqual(commandOf(root, "python-pytest"), undefined);
		});

		it("derives a unittest check for test modules beside the code in a flat project", () => {
			const root = workspace({ "calc.py": "", "test_calc.py": TEST_CASE });
			deepStrictEqual(commandOf(root, "python-unittest")?.slice(-5), ["-m", "unittest", "discover", "-s", "."]);
		});

		it("derives no unittest check from a script-style test file that defines no TestCase (CLI-P51)", () => {
			const root = workspace({
				"ops.py": "def add(a, b):\n\treturn a + b\n",
				"test_ops.py": "from ops import add\nassert add(1, 2) == 3\nprint('ok')\n",
			});
			strictEqual(commandOf(root, "python-unittest"), undefined);
			// A nested suite under tests/ and an aliased TestCase import still derive it.
			const nested = workspace({
				"tests/__init__.py": "",
				"tests/unit/__init__.py": "",
				"tests/unit/test_ops.py":
					"from unittest import TestCase as TC\n\nclass OpsTest(TC):\n\tdef test_add(self):\n\t\tpass\n",
			});
			deepStrictEqual(commandOf(nested, "python-unittest")?.slice(-2), ["-s", "tests"]);
		});

		it("reads a pytest or unittest argv from its start, launcher included, before excusing exit 5 (CLI-P51)", () => {
			const summary = "Ran 0 tests in 0.000s\n\nNO TESTS RAN\n";
			for (const [argv, runner] of [
				[["python3", "-m", "unittest", "discover", "-s", "."], true],
				[["/v/.venv/bin/python3.12", "-B", "-m", "pytest"], true],
				[["uv", "run", "--no-sync", "pytest"], true],
				[["uv", "run", "--with", "x", "--", "python", "-m", "pytest"], true],
				[["poetry", "run", "--", "pytest"], true],
				[["pipenv", "run", "py.test"], true],
				[["npm", "run", "pytest"], false],
				[["./check.sh", "-m", "pytest"], false],
				[["python3", "tool.py", "-m", "pytest"], false],
			] as const) {
				strictEqual(collectedNoTests(argv, 5, summary), runner, argv.join(" "));
			}
			strictEqual(
				collectedNoTests(["python3", "-m", "pytest"], 5, "collected 0 items\n\n== no tests ran in 0.01s ==\n"),
				true,
			);
			strictEqual(collectedNoTests(["python3", "-m", "unittest"], 5, ""), false, "a bare exit 5, as sys.exit(5) gives");
		});

		for (const [label, summary, noTests] of [
			[
				"that collected no test as unavailable, never a failed check",
				"echo 'Ran 0 tests in 0.000s'\necho 'NO TESTS RAN'",
				true,
			],
			[
				"whose setUpClass raised (exit 5, FAILED) as a failed check",
				"echo 'ERROR: setUpClass (test_a.T)'\necho 'Ran 0 tests in 0.000s'\necho 'FAILED (errors=1)'",
				false,
			],
		] as const) {
			it(`reports a unittest run ${label} (CLI-P51)`, async () => {
				const root = workspace({
					"tests/test_a.py": TEST_CASE,
					"bin/python3": `#!/bin/sh\n${summary}\nexit 5\n`,
				});
				chmodSync(join(root, "bin/python3"), 0o755);
				const previousPath = process.env.PATH;
				const previousVenv = process.env.VIRTUAL_ENV;
				process.chdir(root);
				try {
					process.env.PATH = join(root, "bin");
					delete process.env.VIRTUAL_ENV;
					const result = await verifyTool.run({ check: "python-unittest" });
					strictEqual(result.kind, "error");
					strictEqual(result.details?.exitCode, 5);
					strictEqual(result.details?.noTestsCollected, noTests ? true : undefined);
					deepStrictEqual(result.details?.judgement, {
						execution: noTests ? "unavailable" : "failed",
						validation: noTests ? "not-run" : "exit-code",
						scientificValidity: "not established by this check",
					});
					strictEqual(result.details?.unresolved, noTests ? true : undefined, "only a run that judged nothing is not run");
					if (noTests) match(textOf(result), /no tests collected/u);
				} finally {
					if (previousPath === undefined) delete process.env.PATH;
					else process.env.PATH = previousPath;
					if (previousVenv === undefined) delete process.env.VIRTUAL_ENV;
					else process.env.VIRTUAL_ENV = previousVenv;
				}
			});
		}

		it("refuses args unittest's parser rejects up front, and seals an exit 2 as not run only when its parser confirms it (L10)", async () => {
			// The fake runner exits 2 like argparse; as the parser probe (`-c`) it exits with whatever `probe-exit` holds.
			const root = workspace({
				"tests/test_a.py": TEST_CASE,
				"bin/python3":
					'#!/bin/sh\nif [ "$1" = -c ]; then read -r code < probe-exit; exit "$code"; fi\necho \'error: unrecognized arguments\' >&2\nexit 2\n',
			});
			chmodSync(join(root, "bin/python3"), 0o755);
			const previousPath = process.env.PATH;
			const previousVenv = process.env.VIRTUAL_ENV;
			process.chdir(root);
			try {
				process.env.PATH = join(root, "bin");
				delete process.env.VIRTUAL_ENV;
				for (const [args, rejected] of [
					[["-p", "test_a.py"], "-p"],
					[["-k", "-p"], "-k"],
					[["--durations", "x"], "--durations x"],
				] as const) {
					const refused = await verifyTool.run({ check: "python-unittest", args: [...args] });
					strictEqual(refused.details?.unresolved, true);
					strictEqual(refused.details?.exitCode, undefined, "refused before running");
					match(textOf(refused), new RegExp(`does not accept '${rejected}'.*"discover", "-s", "tests", "-p"`, "u"));
				}
				// argparse clusters and unambiguous long prefixes reach the runner.
				writeFileSync(join(root, "probe-exit"), "2");
				const confirmed = await verifyTool.run({ check: "python-unittest", args: ["-vk", "sample", "--verb"] });
				strictEqual(confirmed.details?.exitCode, 2);
				strictEqual(confirmed.details?.usageError, true);
				strictEqual(confirmed.details?.unresolved, true, "not run, never a failed validation");
				deepStrictEqual(confirmed.details?.judgement, {
					execution: "unavailable",
					validation: "not-run",
					scientificValidity: "not established by this check",
				});
				// A project hook raising SystemExit(2) also exits 2, but the parser accepts the args, so the run stays red.
				writeFileSync(join(root, "probe-exit"), "0");
				const red = await verifyTool.run({ check: "python-unittest", args: ["test_a"] });
				strictEqual(red.details?.exitCode, 2);
				strictEqual(red.details?.usageError, undefined);
				strictEqual(red.details?.unresolved, undefined);
			} finally {
				if (previousPath === undefined) delete process.env.PATH;
				else process.env.PATH = previousPath;
				if (previousVenv === undefined) delete process.env.VIRTUAL_ENV;
				else process.env.VIRTUAL_ENV = previousVenv;
			}
		});

		it("follows pytest when the project declares it as a dependency", () => {
			const root = workspace({
				"pyproject.toml": `${PYPROJECT}\n[dependency-groups]\ndev = ["pytest>=8"]\n`,
				"uv.lock": "version = 1\n",
				"tests/test_a.py": TEST_CASE,
			});
			deepStrictEqual(commandOf(root, "python-pytest"), ["uv", "run", "python", "-m", "pytest"]);
			strictEqual(commandOf(root, "python-unittest"), undefined);
		});

		it("resolves python3 once on the worker PATH and refuses provisioning before execution", async () => {
			const root = workspace({
				"pyproject.toml": "[tool.pytest.ini_options]\n[tool.tox]\n",
				"bin/python3": "#!/bin/sh\necho ran\n",
			});
			chmodSync(join(root, "bin/python3"), 0o755);
			const previousPath = process.env.PATH;
			const previousVenv = process.env.VIRTUAL_ENV;
			process.chdir(root);
			try {
				process.env.PATH = join(root, "bin");
				delete process.env.VIRTUAL_ENV;
				const entry = discoverToolchainChecks(root).find((check) => check.id === "python-pytest");
				deepStrictEqual(entry?.command, ["python3", "-m", "pytest"]);
				strictEqual(entry?.provenance.interpreter, "python3");
				deepStrictEqual(discoverToolchainChecks(root)[0], entry);
				strictEqual((await verifyTool.run({ check: "python-pytest" })).kind, "ok");
				// FL-2: the family word picks the direct runner over tox instead of refusing as ambiguous.
				const family = await verifyTool.run({ check: "test" });
				strictEqual(family.details?.check, "python-pytest", textOf(family));
				writeFileSync(join(root, "uv.lock"), "version = 1\n");
				const listed = await verifyTool.run({});
				match(textOf(listed), /needs-provisioning.*uv sync/u);
				const refused = await verifyTool.run({ check: "python-pytest", args: ["-q"] });
				strictEqual(refused.kind, "error");
				deepStrictEqual(refused.details?.judgement, {
					execution: "unavailable",
					validation: "not-run",
					scientificValidity: "not established by this check",
				});
				match(textOf(refused), /other arguments or cwd cannot help/u);
				// FL-2: the refusal names the locked command a bash fallback runs, never a bare interpreter.
				match(
					textOf(refused),
					/With bash, run the project's locked command instead: uv run python -m pytest; never a bare python/u,
				);
				strictEqual(refused.details?.exitCode, undefined, "uv was never spawned");
				strictEqual(refused.details?.unresolved, true, "an unavailable runner ran nothing, so no receipt seals it failed");
				mkdirSync(join(root, ".venv"));
				deepStrictEqual(commandOf(root, "python-pytest"), ["uv", "run", "--no-sync", "python", "-m", "pytest"]);
			} finally {
				if (previousPath === undefined) delete process.env.PATH;
				else process.env.PATH = previousPath;
				if (previousVenv === undefined) delete process.env.VIRTUAL_ENV;
				else process.env.VIRTUAL_ENV = previousVenv;
			}
		});

		it("lists Makefile verification targets and the scripts CI runs, and skips setup steps", () => {
			const root = workspace({
				Makefile: "install:\n\tpip install .\ntest:\n\t@echo make-test-ran\nlint:\n\t@echo lint\n",
				".github/workflows/gate.yml":
					"on: push\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps:\n      - run: uv sync\n      - name: Gate\n        run: sh scripts/gate.sh\n",
				"scripts/gate.sh": "echo gate-ran\n",
			});
			deepStrictEqual(commandOf(root, "make-test"), ["make", "test"]);
			deepStrictEqual(commandOf(root, "make-lint"), ["make", "lint"]);
			strictEqual(commandOf(root, "make-install"), undefined);
			deepStrictEqual(commandOf(root, "ci-gate"), ["sh", "scripts/gate.sh"]);
			ok(!discoverToolchainChecks(root).some((check) => check.command[0] === "uv"));
		});

		it("runs a derived check through verify and resolves a family word when one check owns it", async () => {
			const root = workspace({
				".github/workflows/gate.yml": "jobs:\n  gate:\n    steps:\n      - run: sh scripts/gate.sh\n",
				"scripts/gate.sh": "echo gate-ran\n",
			});
			process.chdir(root);
			const listed = await verifyTool.run({});
			strictEqual(listed.kind, "ok");
			match(textOf(listed), /ci-gate/);
			const ran = await verifyTool.run({ check: "ci-gate" });
			strictEqual(ran.kind, "ok", textOf(ran));
			match(textOf(ran), /gate-ran/);
			strictEqual(ran.details?.check, "ci-gate");
			const alias = await verifyTool.run({ check: "ci" });
			strictEqual(alias.kind, "ok", textOf(alias));
			match(textOf(alias), /gate-ran/);
		});

		it("never runs an undeclared check string", async () => {
			const root = workspace({ "pyproject.toml": PYPROJECT, "tests/test_a.py": TEST_CASE });
			process.chdir(root);
			const marker = join(root, "ran");
			const refused = await verifyTool.run({ check: `touch ${marker}` });
			strictEqual(refused.kind, "error");
			match(textOf(refused), /python-unittest/);
			strictEqual(existsSync(marker), false);
		});

		it("names what it looked for when nothing is declared and points at bash", async () => {
			const root = workspace({ "README.md": "# demo\n" });
			process.chdir(root);
			const result = await verifyTool.run({ check: "test" });
			strictEqual(result.kind, "error");
			doesNotMatch(textOf(result), /package\.json not found/);
			match(textOf(result), /pyproject\.toml/);
			match(textOf(result), /Makefile/);
			match(textOf(result), /bash/);
		});
	});

	describe("verify admission under headless autonomy", () => {
		it("refuses an unprovisioned uv check without weakening bare uv admission", () => {
			const root = workspace({ "pyproject.toml": PYPROJECT, "uv.lock": "version = 1\n", "tests/test_a.py": TEST_CASE });
			strictEqual(admission(root, { check: "python-unittest" }, "yolo"), "allow");
			strictEqual(admission(root, { check: "python-unittest" }, "default"), "allow");
			const decision = createSafetyPolicyEngine({ cwd: root }).evaluate({
				tool: "bash",
				args: { command: "uv run python -m pytest" },
			});
			strictEqual(decision.execRecognition, "unrecognized", "#377 still requires --no-sync on executable uv pytest");
		});

		it("runs a package typecheck or lint at yolo and asks at default", () => {
			const root = workspace({
				"package.json": JSON.stringify({ scripts: { typecheck: "tsc --noEmit", lint: "biome check ." } }),
			});
			for (const check of ["typecheck", "lint"]) {
				strictEqual(admission(root, { check }, "yolo"), "allow", check);
				strictEqual(admission(root, { check }, "default"), "ask", check);
			}
		});

		it("does not turn a listing or an undeclared id into a permission ask", () => {
			const root = workspace({ "pyproject.toml": PYPROJECT, "tests/test_a.py": TEST_CASE });
			strictEqual(admission(root, { check: "" }, "yolo"), "allow");
			strictEqual(admission(root, {}, "default"), "allow");
			strictEqual(admission(root, { check: "" }, "default"), "allow");
			strictEqual(admission(root, { check: "pytest tests/test_a.py" }, "yolo"), "allow");
			// A worker at default once had this denied and ended before seeing the id list.
			strictEqual(admission(root, { check: "tests", args: ["-q"] }, "default"), "allow");
		});

		it("runs a synced uv project's pytest without an ask", () => {
			const root = workspace({
				"pyproject.toml": `${PYPROJECT}\n[dependency-groups]\ndev = ["pytest>=8"]\n`,
				"uv.lock": "version = 1\n",
				".venv/pyvenv.cfg": "",
				"tests/test_a.py": TEST_CASE,
			});
			deepStrictEqual(commandOf(root, "python-pytest"), ["uv", "run", "--no-sync", "python", "-m", "pytest"]);
			strictEqual(admission(root, { check: "python-pytest", args: ["tests/test_a.py", "-q"] }, "default"), "allow");
		});

		it("scans model-supplied arguments with the resolved command", () => {
			const root = workspace({ "pyproject.toml": PYPROJECT, "tests/test_a.py": TEST_CASE });
			const engine = createSafetyPolicyEngine({ cwd: root });
			const hidden = engine.evaluate({ tool: "verify", args: { check: "python-unittest", args: ["$(touch x)"] } });
			strictEqual(hidden.kind, "ask");
			strictEqual(hidden.reasonCode, "verify-unrecognized-argv");
			strictEqual(
				engine.evaluate({ tool: "verify", args: { check: "python-unittest", args: '["$(touch x)"]' } }).kind,
				"ask",
				"the JSON-string argument shape accepted by verify has the same safety decision",
			);
			strictEqual(admission(root, { check: "python-unittest", args: ["tests.test_a"] }, "yolo"), "allow");
			const destructive = engine.evaluate({
				tool: "verify",
				args: { check: "python-unittest", args: ["&&", "rm", "-rf", "/"] },
			});
			strictEqual(destructive.kind, "block");
		});

		it("scans package-script arguments after the declared script name", () => {
			const root = workspace({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }) });
			strictEqual(admission(root, { check: "test", args: ["safe.test.js"] }, "yolo"), "allow");
			const hidden = createSafetyPolicyEngine({ cwd: root }).evaluate({
				tool: "verify",
				args: { check: "test", args: ["$(touch x)"] },
			});
			strictEqual(hidden.kind, "ask");
			strictEqual(hidden.reasonCode, "verify-unrecognized-argv");
		});

		it("uses a catalog check's execution cwd for relative secret reads", () => {
			const root = workspace({
				".env": "SECRET=value\n",
				"nested/keep": "",
				".pancode/verifiers.yaml": JSON.stringify({
					version: 2,
					checks: [
						{
							id: "read-env",
							description: "Read env",
							command: ["cat", "../.env"],
							cwd: "nested",
							timeoutMs: 30000,
							tags: [],
						},
					],
				}),
			});
			const decision = createSafetyPolicyEngine({ cwd: root }).evaluate({ tool: "verify", args: { check: "read-env" } });
			strictEqual(decision.cwd, join(root, "nested"));
			strictEqual(decision.kind, "block");
			strictEqual(decision.reasonCode, "secret_path_bash");
		});

		it("ignores a model cwd that the derived runner does not execute in", () => {
			const root = workspace({
				"pyproject.toml": PYPROJECT,
				"tests/test_a.py": TEST_CASE,
				".env": "SECRET=value\n",
				"other/keep": "",
			});
			const decision = createSafetyPolicyEngine({ cwd: root }).evaluate({
				tool: "verify",
				args: { check: "python-unittest", args: [".env"], cwd: "other" },
			});
			strictEqual(decision.cwd, root);
			strictEqual(decision.kind, "block");
			strictEqual(decision.reasonCode, "secret_path_bash");
		});

		it("marks trusted missing-tool 127 and declared-dep package.json lookup as unresolved without latching capped retry", async () => {
			const root = workspace({
				"package.json": JSON.stringify({
					name: "demo",
					devDependencies: { "@biomejs/biome": "^2.0.0" },
					scripts: {
						lint: "missing-biome-xyz check . && node scripts/check.mjs",
						check: "node scripts/check.mjs",
						"check:direct": "node scripts/direct.cjs",
						"test:src-import": "node scripts/run-src.cjs",
						"test:dash-entry": "node -- -launch.cjs src/importer.cjs",
						"test:undeclared": "node scripts/undeclared.cjs",
						"test:relative": "node scripts/rel.cjs",
						"test:bare127": 'node -e "process.exit(127)"',
						"test:preflight127": 'missing-preflight-xyz; node -e "process.exit(127)"',
						"test:or127": 'echo ok; missing-preflight-xyz || node -e "process.exit(127)"',
						"test:notfound1": "node -e \"console.error('sh: 1: missing-biome-xyz: not found'); process.exit(1)\"",
					},
				}),
				"scripts/check.mjs":
					'import { createRequire } from "node:module"; createRequire(new URL("../package.json", import.meta.url)).resolve("@biomejs/biome/package.json");\n',
				"scripts/direct.cjs": 'require("@biomejs/biome/package.json");\n',
				"scripts/run-src.cjs": 'require("../src/importer.cjs");\n',
				"-launch.cjs": 'require("./src/importer.cjs");\n',
				"src/importer.cjs": 'require("@biomejs/biome/package.json");\n',
				"scripts/undeclared.cjs": 'require("undeclared-pkg/package.json");\n',
				"scripts/rel.cjs": 'require("./missing.js");\n',
			});
			process.chdir(root);
			const cases = [
				["lint", true],
				["check", true],
				["check:direct", true],
				["test:src-import", undefined],
				["test:dash-entry", undefined],
				["test:undeclared", undefined],
				["test:relative", undefined],
				["test:bare127", undefined],
				["test:preflight127", undefined],
				["test:or127", undefined],
				["test:notfound1", undefined],
			] as const;
			const lint = await verifyTool.run({ check: "lint" });
			for (const [id, exp] of cases)
				strictEqual((id === "lint" ? lint : await verifyTool.run({ check: id })).details?.unresolved, exp, id);
			const guard = createLoopGuardRegistration({ safety: loopSafety(), toolCallCap: 10 });
			const base = { turnId: "t1", toolName: "verify", toolArgs: { check: "lint" } };
			guard.evaluate({
				...base,
				hook: "after_tool",
				toolCallId: "v1",
				...(lint.details ? { toolResultDetails: lint.details } : {}),
			});
			const retry = guard.evaluate({ ...base, hook: "before_tool", toolCallId: "v2" });
			strictEqual(
				retry.some((e) => e.kind === "block_tool"),
				false,
			);
		});
	});
});

describe("verification slot", () => {
	const LOCK = "dispatch-verification-slot.lock";

	async function withSlotDir(fn: (scratch: string, use: (dir: string) => void) => Promise<void>): Promise<void> {
		const scratch = mkdtempSync(join(tmpdir(), "pancode-slot-dir-"));
		const saved = process.env.PANCODE_VERIFICATION_SLOT_DIR;
		try {
			await fn(scratch, (dir) => {
				process.env.PANCODE_VERIFICATION_SLOT_DIR = dir;
			});
		} finally {
			if (saved === undefined) delete process.env.PANCODE_VERIFICATION_SLOT_DIR;
			else process.env.PANCODE_VERIFICATION_SLOT_DIR = saved;
			rmSync(scratch, { recursive: true, force: true });
		}
	}

	/** Runs one check through the slot and reports whether it held the lock in `dir` and whether the slot was unavailable. */
	async function runCheck(dir: string): Promise<{ ran: boolean; heldLock: boolean; unavailable: unknown[] }> {
		const unavailable: unknown[] = [];
		let heldLock = false;
		const ran = await withVerificationSlot(
			"slot dir test",
			async () => {
				heldLock = existsSync(join(dir, LOCK));
				return true;
			},
			{ onUnavailable: (error) => unavailable.push(error) },
		);
		return { ran, heldLock, unavailable };
	}

	describe("verification slot directory", { skip: process.getuid === undefined }, () => {
		it("creates a fresh slot directory 0700 and takes the slot in it", () =>
			withSlotDir(async (scratch, use) => {
				const dir = join(scratch, "slot");
				use(dir);
				const result = await runCheck(dir);
				deepStrictEqual(result, { ran: true, heldLock: true, unavailable: [] });
				strictEqual(lstatSync(dir).mode & 0o777, 0o700);
			}));

		it("runs the check without the slot when the directory is open to others", () =>
			withSlotDir(async (scratch, use) => {
				const dir = join(scratch, "slot");
				mkdirSync(dir);
				chmodSync(dir, 0o777);
				use(dir);
				const result = await runCheck(dir);
				strictEqual(result.ran, true);
				strictEqual(result.heldLock, false);
				strictEqual(result.unavailable.length, 1);
				ok(String(result.unavailable[0]).includes("0700"), String(result.unavailable[0]));
				deepStrictEqual(readdirSync(dir), []);
			}));

		it("runs the check without the slot when the directory is a symlink", () =>
			withSlotDir(async (scratch, use) => {
				const target = join(scratch, "elsewhere");
				mkdirSync(target, { mode: 0o700 });
				const dir = join(scratch, "slot");
				symlinkSync(target, dir);
				use(dir);
				const result = await runCheck(dir);
				strictEqual(result.ran, true);
				strictEqual(result.heldLock, false);
				strictEqual(result.unavailable.length, 1);
				deepStrictEqual(readdirSync(target), []);
			}));
	});
});

describe("verifier review verdict label", () => {
	function failedBy(authority: string): CanonicalTrustStatus {
		return {
			validationGrounding: { state: "failed", authority: { kind: "validator", id: authority } },
		} as unknown as CanonicalTrustStatus;
	}

	function verifierRun(verdict: object): FinishedRun {
		return {
			facts: { quality: { resultContract: { sourceId: "agent-result-contract:verifier-report:abc" } } },
			delivered: { output: { state: "final", text: JSON.stringify(verdict) } },
		} as unknown as FinishedRun;
	}

	const failVerdict = {
		verdict: "fail",
		checks: [
			{ name: "claims cite evidence", passed: false, evidence: "intro paragraph 2 cites nothing" },
			{ name: "word budget", passed: true, evidence: "1180 of 1200" },
			{ name: "terminology", passed: false, evidence: "admission and gating used for one concept" },
		],
	};

	describe("a read-only reviewer's fail verdict reads as a review verdict (WTF-P 0.8.3 A3)", () => {
		it("labels a verifier-report fail with its finding count", () => {
			strictEqual(
				workerTextLabel(failedBy("result-quality"), verifierRun(failVerdict)),
				"review verdict: fail (2 findings):",
			);
		});

		it("keeps 'validation failed' when a check actually executed", () => {
			strictEqual(
				workerTextLabel(failedBy("host-observed-command"), verifierRun(failVerdict)),
				"worker claims (validation failed; a check ran and did not pass):",
			);
		});

		it("names the run's own conforming fail verdict in the trust line, never an answer its contract rejected", () => {
			const status = failedBy("result-quality");
			const clause = (conformance: string): string => {
				const run = verifierRun(failVerdict);
				const sourceId = "agent-result-contract:verifier-report:abc";
				const sealed = { ...run, facts: { quality: { resultContract: { sourceId, conformance } } } };
				return validationClause(status, failingVerdictOf(status, sealed as unknown as FinishedRun));
			};
			deepStrictEqual([clause("pass"), clause("fail")], ["verifier verdict: fail", "recorded validation failed"]);
		});
	});
});

describe("verifiability routing", () => {
	test("a step a check settles is executable, numeric or reproducible; anything else is a judgment", () => {
		const cases: Array<[string, string, string[]]> = [
			["Do the parser tests pass after the refactor?", "executable", ["test"]],
			["Does src/lexer.ts typecheck and build?", "executable", ["typecheck", "build"]],
			["Does the manifest validate against the JSON schema?", "executable", ["schema"]],
			["Is the HDF5 read throughput within 5% of baseline?", "numeric", ["measure"]],
			["Can we reproduce the run from last night?", "reproducible", ["rerun"]],
			["Should we keep the hand-written lexer?", "judgment", []],
			["Is the API naming better than before, now that tests pass?", "judgment", ["test"]],
			["What do you think about this module?", "judgment", []],
		];
		for (const [text, kind, checks] of cases) {
			const result = classifyVerifiability(text);
			assert.equal(result.kind, kind, text);
			assert.deepEqual(result.checks, checks, text);
		}
		assert.equal(verifiabilityRoute("executable", "default"), "closed-loop");
		assert.equal(verifiabilityRoute("numeric", "yolo"), "closed-loop");
		assert.equal(verifiabilityRoute("judgment", "default"), "ask-operator");
		assert.equal(verifiabilityRoute("judgment", "yolo"), "second-opinion");
	});

	function oracle(autonomy: AutonomyLevel) {
		const notes: string[] = [];
		const dispatch = {
			ownsProgressBus: () => true,
			dispatch: async (_request: DispatchRequest) => ({
				runId: "oracle-1",
				events: (async function* () {})(),
				finalPromise: Promise.resolve({
					runId: "oracle-1",
					outcome: "succeeded",
					connectionId: "gw",
					wireModelId: "gemma-3-27b",
					output: {
						text: JSON.stringify({ verdict: "v", challenge: "c", changesMyMind: "m", citedDecisions: [] }),
						state: "final",
						truncated: false,
					},
				}),
			}),
		} as unknown as AcpCommandHost["dispatch"];
		const host: AcpCommandHost = {
			dispatch,
			bus: createTelemetryHub(),
			providers: { list: () => [], getConnection: () => null } as unknown as AcpCommandHost["providers"],
			submitOperatorNote: (text) => notes.push(text),
			isTurnInFlight: () => false,
			oracleBriefing: () => ({ decisions: [], tasks: [], compactionSummary: null }),
			getAutonomy: () => autonomy,
		};
		return { control: acpCommandControl(host), notes };
	}

	test("/oracle tells the main agent to run a check, ask the operator, or lean on the advisor", async () => {
		const supervised = oracle("default");
		await supervised.control.invoke({ command: "oracle", argv: ["Do the parser tests pass?"] });
		assert.match(supervised.notes[0] ?? "", /Verifiability: executable, settled by test\. Run that check/);
		await supervised.control.invoke({ command: "oracle", argv: ["Should we keep the lexer?"] });
		assert.match(supervised.notes[1] ?? "", /Verifiability: judgment.*Confirm the decision with the operator/);

		const unattended = oracle("yolo");
		await unattended.control.invoke({ command: "oracle", argv: ["Should we keep the lexer?"] });
		assert.match(unattended.notes[0] ?? "", /Autonomy is yolo, so this advice stands in for the operator/);
	});
});

describe("js toolchain resolution, availability, and launch classification", () => {
	function makeFakePnpmBin(dir: string): string {
		const binDir = join(dir, "fake-bin");
		mkdirSync(binDir, { recursive: true });
		symlinkSync(process.execPath, join(binDir, "node"));
		const pnpmPath = join(binDir, "pnpm");
		// Minimal deterministic fake pnpm (direct Node shebang, zero dependency on system /usr/bin or npm).
		writeFileSync(
			pnpmPath,
			[
				`#!${process.execPath}`,
				'const fs = require("node:fs");',
				'const cp = require("node:child_process");',
				"const args = process.argv.slice(2);",
				'if (args[0] !== "run" || !args[1]) process.exit(2);',
				'const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));',
				"const body = pkg.scripts && pkg.scripts[args[1]];",
				'if (typeof body !== "string") process.exit(1);',
				"const extra = args.slice(2);",
				'const cmd = extra.length ? body + " " + extra.join(" ") : body;',
				'const res = cp.spawnSync("/bin/sh", ["-c", cmd], { stdio: "inherit", env: process.env });',
				"process.exit(res.status === null ? 1 : res.status);",
				"",
			].join("\n"),
			"utf8",
		);
		chmodSync(pnpmPath, 0o755);
		return binDir;
	}

	it("enforces packageManager precedence (pnpm > lockfiles > npm, no silent fallback) and verifyResolutionArgv/runScriptCheck parity without npm on PATH", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-js-precedence-")));
		const prevPath = process.env.PATH;
		try {
			// Precedence: packageManager beats all lockfiles; lockfiles beat default npm.
			const lockOnlyYarn = join(root, "lock-yarn");
			mkdirSync(lockOnlyYarn, { recursive: true });
			writeFileSync(join(lockOnlyYarn, "package.json"), JSON.stringify({ name: "a", scripts: { test: "echo ok" } }));
			writeFileSync(join(lockOnlyYarn, "yarn.lock"), "");
			writeFileSync(join(lockOnlyYarn, "package-lock.json"), "{}");
			strictEqual(resolveJsPackageManager(lockOnlyYarn), "yarn");

			const lockOnlyNpm = join(root, "lock-npm");
			mkdirSync(lockOnlyNpm, { recursive: true });
			writeFileSync(join(lockOnlyNpm, "package.json"), JSON.stringify({ name: "b", scripts: { test: "echo ok" } }));
			strictEqual(resolveJsPackageManager(lockOnlyNpm), "npm");

			const pnpmPkg = join(root, "pnpm-declared");
			mkdirSync(pnpmPkg, { recursive: true });
			writeFileSync(join(pnpmPkg, "runner.cjs"), 'console.log("RAN_WITH:" + process.argv.slice(2).join(","));\n');
			writeFileSync(
				join(pnpmPkg, "package.json"),
				JSON.stringify({
					name: "c",
					packageManager: "pnpm@10.0.0",
					scripts: { test: "node ./runner.cjs" },
				}),
			);
			writeFileSync(join(pnpmPkg, "package-lock.json"), "{}");
			writeFileSync(join(pnpmPkg, "yarn.lock"), "");
			strictEqual(resolveJsPackageManager(pnpmPkg), "pnpm");
			deepStrictEqual(buildJsScriptArgv("pnpm", "test", ["--grep", "unit"]), ["pnpm", "run", "test", "--grep", "unit"]);
			deepStrictEqual(buildJsScriptArgv("npm", "test", ["--grep", "unit"]), [
				"npm",
				"run",
				"test",
				"--",
				"--grep",
				"unit",
			]);

			const fakeBin = makeFakePnpmBin(root);
			// No npm in fakeBin: pnpm is available while npm is reported unavailable (no silent fallback).
			strictEqual(
				checkJsToolchainAvailability({
					manager: "pnpm",
					declaredPackageManager: "pnpm@10.0.0",
					cwd: pnpmPkg,
					env: { PATH: fakeBin },
					execPath: join(fakeBin, "node"),
				}),
				null,
			);
			const npmMissing = checkJsToolchainAvailability({
				manager: "npm",
				cwd: pnpmPkg,
				env: { PATH: fakeBin },
				execPath: join(fakeBin, "node"),
			});
			ok(npmMissing !== null);
			strictEqual(npmMissing.executable, "npm");

			const callArgs = { check: "test", args: ["--grep", "unit"] };
			const resolution = resolveVerifyCall(pnpmPkg, callArgs);
			strictEqual(resolution.kind, "package");
			deepStrictEqual(verifyResolutionArgv(resolution, callArgs, pnpmPkg), ["pnpm", "run", "test", "--grep", "unit"]);

			process.env.PATH = fakeBin;
			const run = await runScriptCheck(resolution.check, callArgs, { workspaceRoot: pnpmPkg });
			strictEqual(run.kind, "ok");
			match(run.output, /RAN_WITH:--grep,unit/u);
			deepStrictEqual(run.details?.argv, ["pnpm", "run", "test", "--grep", "unit"]);
		} finally {
			if (prevPath === undefined) delete process.env.PATH;
			else process.env.PATH = prevPath;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns structured unavailable for missing declared manager and incompatible prerelease engines.node, while keeping running-script failures (bwrap text and exit 127) as failed checks across direct verify and task gates", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-js-unavailable-")));
		const prevPath = process.env.PATH;
		try {
			// Prerelease semver rules (src/core/semver.ts): prerelease on a different tuple does not satisfy release range.
			strictEqual(satisfiesSemVerRange("22.1.0-alpha.1", ">=22.0.0"), false);
			strictEqual(satisfiesSemVerRange("22.0.0-alpha.2", ">=22.0.0-alpha.1 <22.0.0"), true);

			const fakeBin = makeFakePnpmBin(root);
			const missingMgr = checkJsToolchainAvailability({
				manager: "yarn",
				declaredPackageManager: "yarn@4.5.0",
				cwd: root,
				env: { PATH: fakeBin },
				execPath: join(fakeBin, "node"),
			});
			ok(missingMgr !== null);
			strictEqual(missingMgr.executable, "yarn");
			match(missingMgr.reason, /yarn@4\.5\.0/u);
			ok(missingMgr.remedy.length > 0);

			const prereleaseMismatch = checkJsToolchainAvailability({
				manager: "pnpm",
				cwd: root,
				enginesNode: ">=22.0.0",
				nodeVersion: "22.1.0-rc.1",
				env: { PATH: fakeBin },
				execPath: join(fakeBin, "node"),
			});
			ok(prereleaseMismatch !== null);
			strictEqual(prereleaseMismatch.executable, "node");
			match(prereleaseMismatch.reason, /22\.1\.0-rc\.1/u);
			ok(prereleaseMismatch.remedy.length > 0);

			// Incompatible prerelease engines.node through both runScriptCheck and runTaskGateCheck (HOLD 2b).
			const enginePkg = join(root, "engine-mismatch");
			mkdirSync(enginePkg, { recursive: true });
			writeFileSync(
				join(enginePkg, "package.json"),
				JSON.stringify({
					name: "engine-mismatch",
					packageManager: "pnpm@10.0.0",
					engines: { node: ">=99.0.0-rc.1" },
					scripts: { test: "node -e 'process.exit(0)'" },
				}),
			);
			process.env.PATH = fakeBin;
			const directUnavailable = await runScriptCheck("test", {}, { workspaceRoot: enginePkg });
			strictEqual(directUnavailable.kind, "error");
			strictEqual((directUnavailable.details?.judgement as { execution?: string } | undefined)?.execution, "unavailable");
			const directDiag = directUnavailable.details?.unavailable as
				| { executable: string; reason: string; remedy: string }
				| undefined;
			ok(directDiag !== undefined);
			strictEqual(directDiag.executable, "node");
			match(directDiag.reason, /engines\.node/u);
			ok(directDiag.remedy.length > 0);

			const gateUnavailable = await runTaskGateCheck(
				{
					id: "gate:pnpm-test",
					kind: "command",
					description: "pnpm run test",
					command: ["pnpm", "run", "test"],
					cwd: ".",
					timeoutMs: 10_000,
					tags: [],
					source: { kind: "task", path: "task" },
				},
				{},
				{ workspaceRoot: enginePkg },
			);
			strictEqual(gateUnavailable.kind, "error");
			strictEqual((gateUnavailable.details?.judgement as { execution?: string } | undefined)?.execution, "unavailable");
			const gateDiag = gateUnavailable.details?.unavailable as
				| { executable: string; reason: string; remedy: string }
				| undefined;
			ok(gateDiag !== undefined);
			strictEqual(gateDiag.executable, "node");
			ok(gateDiag.reason.length > 0 && gateDiag.remedy.length > 0);

			// Running script printing `bwrap: assertion failed` (exit 1) and bare `process.exit(127)` must stay real failures (HOLD 2a + 2b).
			const failPkg = join(root, "real-failures");
			mkdirSync(failPkg, { recursive: true });
			writeFileSync(
				join(failPkg, "package.json"),
				JSON.stringify({
					name: "real-failures",
					packageManager: "pnpm@10.0.0",
					scripts: {
						test: "node -e \"console.error('bwrap: assertion failed'); process.exit(1)\"",
						"test:exit127": 'node -e "process.exit(127)"',
					},
				}),
			);
			const bwrapTextFailure = await runScriptCheck("test", {}, { workspaceRoot: failPkg });
			strictEqual(bwrapTextFailure.kind, "error");
			match(bwrapTextFailure.message, /bwrap: assertion failed/u);
			strictEqual(bwrapTextFailure.details?.exitCode, 1);
			strictEqual(bwrapTextFailure.details?.unavailable, undefined);
			strictEqual((bwrapTextFailure.details?.judgement as { execution?: string } | undefined)?.execution, "failed");

			const exit127Failure = await runScriptCheck("test:exit127", {}, { workspaceRoot: failPkg });
			strictEqual(exit127Failure.kind, "error");
			strictEqual(exit127Failure.details?.exitCode, 127);
			strictEqual(exit127Failure.details?.unavailable, undefined);
			strictEqual((exit127Failure.details?.judgement as { execution?: string } | undefined)?.execution, "failed");

			const gateBwrapFailure = await runTaskGateCheck(
				{
					id: "gate:pnpm-bwrap-text",
					kind: "command",
					description: "pnpm run test",
					command: ["pnpm", "run", "test"],
					cwd: ".",
					timeoutMs: 10_000,
					tags: [],
					source: { kind: "task", path: "task" },
				},
				{},
				{ workspaceRoot: failPkg },
			);
			strictEqual(gateBwrapFailure.kind, "error");
			match(gateBwrapFailure.message, /bwrap: assertion failed/u);
			strictEqual(gateBwrapFailure.details?.exitCode, 1);
			strictEqual(gateBwrapFailure.details?.unavailable, undefined);
			strictEqual((gateBwrapFailure.details?.judgement as { execution?: string } | undefined)?.execution, "failed");
		} finally {
			if (prevPath === undefined) delete process.env.PATH;
			else process.env.PATH = prevPath;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("projectScriptPreview preserves full script names like pnpm run test:unit/api and refuses symlinked package.json outside workspace", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-script-preview-")));
		try {
			const workspace = join(root, "workspace");
			mkdirSync(workspace, { recursive: true });
			writeFileSync(
				join(workspace, "package.json"),
				JSON.stringify({
					name: "preview",
					scripts: {
						"test:unit": "echo truncated-wrong",
						"pretest:unit/api": "echo pre-api-hook",
						"test:unit/api": "echo real-api-suite",
					},
				}),
			);
			const preview = projectScriptPreview("pnpm run test:unit/api --reporter dot", workspace);
			match(preview, /pretest:unit\/api: echo pre-api-hook/u);
			match(preview, /test:unit\/api: echo real-api-suite/u);
			doesNotMatch(preview, /truncated-wrong/u);

			const outsideDir = join(root, "outside");
			mkdirSync(outsideDir, { recursive: true });
			const outsidePkg = join(outsideDir, "package.json");
			writeFileSync(outsidePkg, JSON.stringify({ scripts: { test: "echo secret-outside-body" } }));

			const symlinkWorkspace = join(root, "symlink-workspace");
			mkdirSync(symlinkWorkspace, { recursive: true });
			symlinkSync(outsidePkg, join(symlinkWorkspace, "package.json"));
			const refusedPreview = projectScriptPreview("pnpm run test", symlinkWorkspace);
			strictEqual(refusedPreview, "package.json script body could not be resolved; repository code will execute.");
			doesNotMatch(refusedPreview, /secret-outside-body/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
