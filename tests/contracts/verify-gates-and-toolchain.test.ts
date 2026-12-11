// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ToolNames } from "../../src/core/tool-names.js";
import { evaluateAdmission } from "../../src/domains/safety/admission.js";
import { createSafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { loadProjectSafetyPolicy } from "../../src/domains/safety/project-policy.js";
import { createSessionCodeConsent } from "../../src/domains/safety/session-code-consent.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { bashTool } from "../../src/tools/bash.js";
import type { PermissionRequiredMeta } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import { clearTaskGates, configureTaskGates } from "../../src/tools/verify/task-gates.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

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

	describe("verifier task gates", () => {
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
	});

	describe("session code consent (#377)", () => {
		it("asks the main session once before its first test runner, whoever wrote the code", async () => {
			const scratch = enter({});
			mkdirSync(join(scratch, ".pancode"), { recursive: true });
			mkdirSync(join(scratch, "build"), { recursive: true });
			const policy = createSafetyPolicyEngine({ cwd: scratch, projectPolicy: loadProjectSafetyPolicy(scratch) });
			for (const command of ["pytest -q tests", "cd build && ctest", "PYTHONPATH=src python3 -m pytest -q"]) {
				strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command } }).runsWorkspaceCode, true, command);
			}
			strictEqual(policy.evaluate({ tool: ToolNames.Bash, args: { command: "git status" } }).runsWorkspaceCode, undefined);

			const safety = createWorkerSafety({ cwd: scratch });
			const pytest = { tool: ToolNames.Bash, args: { command: "pytest -q tests", cwd: scratch } };
			const ask = evaluateAdmission({
				principal: "main",
				effects: [pytest],
				safety,
				autonomy: "default",
				sessionCodeConsentPending: true,
			});
			strictEqual(ask.kind === "ask" && `${ask.source}:${ask.approvalAuthority}`, "session-consent:operator");
			// Consent given, yolo and workers are unchanged.
			for (const unchanged of [
				evaluateAdmission({ principal: "main", effects: [pytest], safety, autonomy: "default" }),
				evaluateAdmission({
					principal: "main",
					effects: [pytest],
					safety,
					autonomy: "yolo",
					sessionCodeConsentPending: true,
				}),
				evaluateAdmission({ principal: "worker", effects: [pytest], safety, sessionCodeConsentPending: true }),
			]) {
				strictEqual(unchanged.kind, "allow");
			}

			const consent = createSessionCodeConsent();
			const registry = createRegistry({ safety, autonomy: () => "default", sessionCodeConsent: consent });
			let runs = 0;
			registry.register({
				...bashTool,
				run: async () => {
					runs += 1;
					return { kind: "ok", output: "ran" };
				},
			});
			const asks: PermissionRequiredMeta[] = [];
			let answer: "deny" | "grant" = "deny";
			registry.onPermissionRequired((_call, decision, meta) => {
				asks.push(meta);
				if (answer === "deny") registry.cancelParkedCall(meta.requestId, "denied in this contract");
				else
					setImmediate(() => {
						void registry.resumeParkedCalls({
							actionClass: decision.classification.actionClass,
							requestId: meta.requestId,
							requestedBy: "tool:one_shot",
						});
					});
			});
			// Nothing this session wrote: the code is still the repository's, so a fresh session asks.
			strictEqual((await registry.invoke(pytest)).kind, "blocked");
			strictEqual((await registry.invoke(pytest)).kind, "blocked", "a denial leaves consent ungiven");
			answer = "grant";
			const approved = await registry.invoke(pytest);
			strictEqual(approved.kind, "ok");
			ok(JSON.stringify(approved).includes("test runners run without asking for the rest of this session"));
			strictEqual((await registry.invoke(pytest)).kind, "ok");
			deepStrictEqual(
				asks.map((meta) => meta.axis),
				["net:session-code-consent", "net:session-code-consent", "net:session-code-consent"],
			);
			strictEqual(runs, 2);
			// A new session starts over.
			consent.reset();
			strictEqual((await registry.invoke(pytest)).kind, "ok");
			strictEqual(asks.length, 4);
		});
	});
});
