// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Type } from "typebox";
import { hostFramedTexts, neutralizeFraming, systemReminderBlock } from "../../src/core/reminder-framing.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { loadProjectRules, type ProjectRule } from "../../src/domains/context/project-rules.js";
import {
	compileScopedRules,
	createScopedRuleReminderRegistration,
	SCOPED_RULE_REMINDER_REGISTRATION_ID,
	type ScopedRuleSnapshot,
} from "../../src/domains/context/scoped-rule-reminder.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import type { ToolBoundaryReminder } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";

function withTempWorkspace(run: (root: string) => Promise<void> | void): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pancode-scoped-rules-"));
	return Promise.resolve()
		.then(() => run(dir))
		.finally(() => {
			rmSync(dir, { recursive: true, force: true });
		});
}

function writeRuleFile(root: string, relId: string, content: string): string {
	const full = join(root, ".pancode", "rules", relId);
	mkdirSync(join(full, ".."), { recursive: true });
	writeFileSync(full, content, "utf8");
	return full;
}

function makeRegistryHarness(options: {
	cwd: string;
	getSnapshot: (sessionId: string, cwd: string) => ScopedRuleSnapshot | null;
	failTools?: ReadonlySet<string>;
}) {
	const reminders: ToolBoundaryReminder[] = [];
	const registration = createScopedRuleReminderRegistration({
		getSnapshot: options.getSnapshot,
		getCwd: () => options.cwd,
	});
	const registry = createRegistry({
		safety: createWorkerSafety(),
		middleware: createMiddlewareBundle({ registrations: [registration] }).contract,
	});
	registry.onToolBoundaryReminders?.((batch) => {
		reminders.push(...batch);
	});
	const registerStub = (name: typeof ToolNames.Read | typeof ToolNames.Edit | typeof ToolNames.Write) => {
		registry.register({
			name,
			description: `${name} fixture`,
			parameters: Type.Object({ path: Type.String() }),
			baseActionClass: name === ToolNames.Read ? "read" : "write",
			run: async () =>
				options.failTools?.has(name) ? { kind: "error", message: `${name} failed` } : { kind: "ok", output: "ok" },
		});
	};
	registerStub(ToolNames.Read);
	registerStub(ToolNames.Edit);
	registerStub(ToolNames.Write);
	return { registry, reminders };
}

describe("observer.scoped-rules (S1)", () => {
	test("matching read queues one host-framed batch message with the whole short body; next edit adds nothing", async () => {
		await withTempWorkspace(async (root) => {
			writeRuleFile(
				root,
				"short.md",
				["---", "paths:", "  - src/core/**", "---", "Keep core modules pure and free of domain imports."].join("\n"),
			);
			const loaded = loadProjectRules(root);
			strictEqual(loaded.issues.length, 0);
			const compiled = compileScopedRules(loaded.rules);
			let snapshotCalls = 0;
			const { registry, reminders } = makeRegistryHarness({
				cwd: root,
				getSnapshot: () => {
					snapshotCalls += 1;
					return { compiled };
				},
			});

			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "src/core/defaults.ts" } },
				{ sessionId: "s1", turnId: "t1" },
			);
			strictEqual(reminders.length, 1);
			const delivered = reminders[0];
			ok(delivered !== undefined);
			strictEqual(delivered.ruleId, SCOPED_RULE_REMINDER_REGISTRATION_ID);
			strictEqual(delivered.audience, "model");
			ok(delivered.message.startsWith("# Project rules for files in working context\n"));
			ok(delivered.message.includes("Keep core modules pure and free of domain imports."));
			ok(delivered.message.split("\n").length <= 3);
			ok(delivered.message.length <= 1500);

			// Confirm the host-framed user message matches scopedRulesDelta's hostFramedTexts dedupe.
			const framed = systemReminderBlock([delivered.message]);
			const extracted = hostFramedTexts([{ role: "user", content: framed }]);
			ok(extracted.some((text) => text.includes(neutralizeFraming("Keep core modules pure and free of domain imports."))));

			// A subsequent edit of the same file in the same session emits nothing.
			await registry.invoke(
				{ tool: ToolNames.Edit, args: { path: "src/core/defaults.ts" } },
				{ sessionId: "s1", turnId: "t1" },
			);
			strictEqual(reminders.length, 1);
			strictEqual(snapshotCalls, 2);
		});
	});

	test("long body yields one pointer line naming the real .md file, never a cut body", async () => {
		await withTempWorkspace(async (root) => {
			const ruleFile = writeRuleFile(
				root,
				"recipes/long-rule.md",
				[
					"---",
					"paths:",
					"  - src/domains/prompts/**",
					"---",
					"Step 1: update contract.",
					"Step 2: update extension.",
					"Step 3: update tests.",
					"Step 4: verify boundary rules.",
				].join("\n"),
			);
			ok(existsSync(ruleFile));
			const loaded = loadProjectRules(root);
			const compiled = compileScopedRules(loaded.rules);
			const { registry, reminders } = makeRegistryHarness({
				cwd: root,
				getSnapshot: () => ({ compiled }),
			});

			await registry.invoke(
				{ tool: ToolNames.Write, args: { path: "src/domains/prompts/contract.ts" } },
				{ sessionId: "s2", turnId: "t1" },
			);
			strictEqual(reminders.length, 1);
			const msg = reminders[0]?.message ?? "";
			ok(msg.startsWith("# Project rules for files in working context\n"));
			ok(msg.includes(".pancode/rules/recipes/long-rule.md"));
			ok(!msg.includes("Step 1:"), "long body must not be truncated inline");
			ok(msg.split("\n").length <= 3);
			ok(msg.length <= 1500);
			ok(existsSync(join(root, ".pancode/rules/recipes/long-rule.md")));
		});
	});

	test("rule already delivered by the turn tail yields nothing", async () => {
		await withTempWorkspace(async (root) => {
			writeRuleFile(
				root,
				"seeded.md",
				["---", "paths:", "  - src/tools/**", "---", "Register every new tool in policy and classifier."].join("\n"),
			);
			const loaded = loadProjectRules(root);
			const compiled = compileScopedRules(loaded.rules);
			const renderedRuleIds = new Set<string>(["seeded.md"]);
			const { registry, reminders } = makeRegistryHarness({
				cwd: root,
				getSnapshot: () => ({ compiled, renderedRuleIds }),
			});

			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "src/tools/read.ts" } },
				{ sessionId: "s3", turnId: "t1" },
			);
			strictEqual(reminders.length, 0);
		});
	});

	test("negatives: nonmatching, disabled, unconditional, failed, and out-of-root calls emit nothing", async () => {
		await withTempWorkspace(async (root) => {
			writeRuleFile(root, "active.md", ["---", "paths:", "  - src/feature/**", "---", "Active rule body."].join("\n"));
			writeRuleFile(
				root,
				"disabled.md",
				["---", "enabled: false", "paths:", "  - src/disabled/**", "---", "Disabled rule body."].join("\n"),
			);
			writeRuleFile(root, "unconditional.md", "Unconditional rule stays in the system prompt.");

			const loaded = loadProjectRules(root);
			const compiled = compileScopedRules(loaded.rules);
			const { registry, reminders } = makeRegistryHarness({
				cwd: root,
				getSnapshot: () => ({ compiled }),
				failTools: new Set([ToolNames.Edit]),
			});

			// Nonmatching path
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "src/other/file.ts" } },
				{ sessionId: "s4", turnId: "t1" },
			);
			// Disabled rule
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "src/disabled/file.ts" } },
				{ sessionId: "s4", turnId: "t1" },
			);
			// Failed tool call on a matching path
			await registry.invoke(
				{ tool: ToolNames.Edit, args: { path: "src/feature/file.ts" } },
				{ sessionId: "s4", turnId: "t1" },
			);
			// Out-of-root relative and absolute paths (e.g. sister repo)
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "../sister-repo/src/feature/file.ts" } },
				{ sessionId: "s4", turnId: "t1" },
			);
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: join(root, "..", "outside", "src", "feature", "file.ts") } },
				{ sessionId: "s4", turnId: "t1" },
			);
			strictEqual(reminders.length, 0);

			// Confirm the failed edit did not burn the offered set: a subsequent ok read still delivers.
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "src/feature/file.ts" } },
				{ sessionId: "s4", turnId: "t1" },
			);
			strictEqual(reminders.length, 1);
			ok(reminders[0]?.message.includes("Active rule body."));
		});
	});

	test("ceilings: 65 globs, glob >256 chars, or path >1024 chars skips JIT", async () => {
		await withTempWorkspace(async (root) => {
			const makeSyntheticRule = (id: string, paths: string[]): ProjectRule => ({
				id,
				sourcePath: `.pancode/rules/${id}`,
				hash: "0123456789abcdef",
				tokenEstimate: 10,
				paths,
				enabled: true,
				body: "Ceiling test body.",
			});

			// 1. One rule with 65 globs (> 64 ceiling) yields nothing.
			const manyGlobs = Array.from({ length: 65 }, (_, index) => `src/mod${index}/**`);
			const tooMany = compileScopedRules([makeSyntheticRule("many.md", manyGlobs)]);
			strictEqual(tooMany.skipped, true);
			const h1 = makeRegistryHarness({ cwd: root, getSnapshot: () => ({ compiled: tooMany }) });
			await h1.registry.invoke(
				{ tool: ToolNames.Read, args: { path: "src/mod0/index.ts" } },
				{ sessionId: "s5", turnId: "t1" },
			);
			strictEqual(h1.reminders.length, 0);

			// 2. Any glob over 256 chars yields nothing.
			const longGlob = `src/${"a".repeat(260)}/**`;
			const tooLongGlob = compileScopedRules([makeSyntheticRule("long-glob.md", [longGlob])]);
			strictEqual(tooLongGlob.skipped, true);

			// 3. Target path over 1024 chars is skipped cleanly.
			const normal = compileScopedRules([makeSyntheticRule("normal.md", ["src/**"])]);
			strictEqual(normal.skipped, false);
			const h2 = makeRegistryHarness({ cwd: root, getSnapshot: () => ({ compiled: normal }) });
			const longPath = `src/${"segment/".repeat(140)}file.ts`;
			ok(longPath.length > 1024);
			await h2.registry.invoke({ tool: ToolNames.Read, args: { path: longPath } }, { sessionId: "s6", turnId: "t1" });
			strictEqual(h2.reminders.length, 0);
		});
	});

	test("multi-path read fans out to each matching member path once", async () => {
		await withTempWorkspace(async (root) => {
			writeRuleFile(root, "alpha.md", ["---", "paths:", "  - src/alpha/**", "---", "Alpha rule."].join("\n"));
			writeRuleFile(root, "beta.md", ["---", "paths:", "  - src/beta/**", "---", "Beta rule."].join("\n"));
			const compiled = compileScopedRules(loadProjectRules(root).rules);
			const { registry, reminders } = makeRegistryHarness({
				cwd: root,
				getSnapshot: () => ({ compiled }),
			});

			await registry.invoke(
				{ tool: ToolNames.Read, args: { paths: ["src/alpha/a.ts", "src/beta/b.ts", "src/alpha/c.ts"] } },
				{ sessionId: "s7", turnId: "t1" },
			);
			strictEqual(reminders.length, 2);
			ok(reminders[0]?.message.includes("Alpha rule."));
			ok(reminders[1]?.message.includes("Beta rule."));
		});
	});
});
