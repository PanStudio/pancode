// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { notStrictEqual, ok } from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ToolNames } from "../../src/core/tool-names.js";
import { evaluateAdmission } from "../../src/domains/safety/admission.js";
import { createSafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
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
});
