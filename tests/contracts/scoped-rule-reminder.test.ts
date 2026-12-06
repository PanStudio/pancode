// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { Type } from "typebox";
import { hostFramedTexts, neutralizeFraming } from "../../src/core/reminder-framing.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { loadProjectRules, type ProjectRule } from "../../src/domains/context/project-rules.js";
import {
	compileScopedRules,
	createScopedRuleReminderRegistration,
	SCOPED_RULE_REMINDER_REGISTRATION_ID,
	type ScopedRuleSnapshot,
} from "../../src/domains/context/scoped-rule-reminder.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { createMiddlewareToolChoiceControl } from "../../src/domains/middleware/tool-choice-control.js";
import type { HostInsertSource } from "../../src/domains/session/entries.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createTurnMiddleware } from "../../src/session-control/turn-middleware.js";
import type { TurnMiddlewareState } from "../../src/session-control/turn-state.js";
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

interface QueuedHostReminder {
	text: string;
	source: HostInsertSource;
	rule?: string;
}

function makeRegistryHarness(options: {
	cwd: string;
	getSnapshot: (sessionId: string, cwd: string) => ScopedRuleSnapshot | null;
	failTools?: ReadonlySet<string>;
	notExecutedPaths?: ReadonlySet<string>;
}) {
	const queued: QueuedHostReminder[] = [];
	const notices: string[] = [];
	const registration = createScopedRuleReminderRegistration({
		getSnapshot: options.getSnapshot,
		getCwd: () => options.cwd,
	});
	const registry = createRegistry({
		safety: createWorkerSafety(),
		middleware: createMiddlewareBundle({ registrations: [registration] }).contract,
	});
	const turnMiddleware = createTurnMiddleware({
		state: {} as TurnMiddlewareState,
		middlewareToolChoice: createMiddlewareToolChoiceControl(),
		emitNotice: (text) => {
			notices.push(text);
		},
		emitFooterNotice: () => {},
		queueHostMessage: (text, source, rule) => {
			queued.push({ text, source, ...(rule !== undefined ? { rule } : {}) });
			return true;
		},
	});
	registry.onToolBoundaryReminders?.((batch) => {
		turnMiddleware.applyToolBoundaryReminders(batch);
	});
	const registerStub = (name: typeof ToolNames.Read | typeof ToolNames.Edit | typeof ToolNames.Write) => {
		registry.register({
			name,
			description: `${name} fixture`,
			parameters: Type.Object({ path: Type.String() }),
			baseActionClass: name === ToolNames.Read ? "read" : "write",
			run: async (args) => {
				if (options.failTools?.has(name)) return { kind: "error", message: `${name} failed` };
				const rawPath = typeof args.path === "string" ? args.path : "";
				if (options.notExecutedPaths?.has(rawPath)) {
					return { kind: "ok", output: "budget exhausted", details: { notExecuted: true } };
				}
				return { kind: "ok", output: "ok" };
			},
		});
	};
	registerStub(ToolNames.Read);
	registerStub(ToolNames.Edit);
	registerStub(ToolNames.Write);
	return { registry, queued, notices };
}

describe("observer.scoped-rules (S1)", () => {
	test("matching read queues one host-framed batch message with the whole short body; next edit adds nothing", async () => {
		await withTempWorkspace(async (root) => {
			const shortBody = "Keep core modules pure and free of domain imports.\nDo not add new top-level state files.";
			writeRuleFile(root, "short.md", ["---", "paths:", "  - src/core/**", "---", shortBody].join("\n"));
			const loaded = loadProjectRules(root);
			strictEqual(loaded.issues.length, 0);
			const compiled = compileScopedRules(loaded.rules);
			let snapshotCalls = 0;
			const { registry, queued, notices } = makeRegistryHarness({
				cwd: root,
				getSnapshot: () => {
					snapshotCalls += 1;
					return { compiled };
				},
			});

			// Caller syntax with leading `@` expands lexically like the real tools do.
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "@src/core/defaults.ts" } },
				{ sessionId: "s1", turnId: "t1" },
			);
			strictEqual(queued.length, 1);
			strictEqual(notices.length, 0);
			const delivered = queued[0];
			ok(delivered !== undefined);
			strictEqual(delivered.source, "reminder");
			strictEqual(delivered.rule, SCOPED_RULE_REMINDER_REGISTRATION_ID);

			// Observe the production host-framed user message that scopedRulesDelta reads via hostFramedTexts.
			const extracted = hostFramedTexts([{ role: "user", content: delivered.text }]);
			strictEqual(extracted.length, 1);
			const body = extracted[0] ?? "";
			ok(body.startsWith("# Project rules for files in working context\n"));
			ok(body.includes(neutralizeFraming(shortBody)));
			strictEqual(body.split("\n").length, 3);
			ok(body.length <= 1500);

			// A subsequent edit of the same file in the same session emits nothing.
			await registry.invoke(
				{ tool: ToolNames.Edit, args: { path: "src/core/defaults.ts" } },
				{ sessionId: "s1", turnId: "t1" },
			);
			strictEqual(queued.length, 1);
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
					"  - packages/app/src/**",
					"---",
					"Step 1: update contract.",
					"Step 2: update extension.",
					"Step 3: update tests.",
					"Step 4: verify boundary rules.",
				].join("\n"),
			);
			ok(existsSync(ruleFile));
			const nestedCwd = join(root, "packages", "app");
			mkdirSync(nestedCwd, { recursive: true });
			const loaded = loadProjectRules(nestedCwd);
			const compiled = compileScopedRules(loaded.rules);
			const { registry, queued } = makeRegistryHarness({
				cwd: nestedCwd,
				getSnapshot: () => ({ compiled }),
			});

			await registry.invoke({ tool: ToolNames.Write, args: { path: "src/index.ts" } }, { sessionId: "s2", turnId: "t1" });
			strictEqual(queued.length, 1);
			const body = hostFramedTexts([{ role: "user", content: queued[0]?.text ?? "" }])[0] ?? "";
			ok(body.startsWith("# Project rules for files in working context\n"));
			ok(body.includes("../../.pancode/rules/recipes/long-rule.md"));
			ok(!body.includes("Step 1:"), "long body must not be truncated inline");
			ok(body.split("\n").length <= 3);
			ok(body.length <= 1500);
			ok(existsSync(resolve(nestedCwd, "../../.pancode/rules/recipes/long-rule.md")));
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
			const { registry, queued } = makeRegistryHarness({
				cwd: root,
				getSnapshot: () => ({ compiled, renderedRuleIds }),
			});

			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "src/tools/read.ts" } },
				{ sessionId: "s3", turnId: "t1" },
			);
			strictEqual(queued.length, 0);
		});
	});

	test("negatives: nonmatching, disabled, unconditional, failed, notExecuted, and out-of-root calls emit nothing", async () => {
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
			const { registry, queued } = makeRegistryHarness({
				cwd: root,
				getSnapshot: () => ({ compiled }),
				failTools: new Set([ToolNames.Edit]),
				notExecutedPaths: new Set(["src/feature/budgeted.ts"]),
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
			// Budget refusal (kind:"ok" with details.notExecuted) must not fire or burn the offered set
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "src/feature/budgeted.ts" } },
				{ sessionId: "s4", turnId: "t1" },
			);
			// Out-of-root relative, home-expanded, and absolute paths (e.g. sister repo)
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "../sister-repo/src/feature/file.ts" } },
				{ sessionId: "s4", turnId: "t1" },
			);
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "~/outside-home/src/feature/file.ts" } },
				{ sessionId: "s4", turnId: "t1" },
			);
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: join(root, "..", "outside", "src", "feature", "file.ts") } },
				{ sessionId: "s4", turnId: "t1" },
			);
			strictEqual(queued.length, 0);

			// Confirm neither the failed edit nor the notExecuted read burned the offered set.
			await registry.invoke(
				{ tool: ToolNames.Read, args: { path: "src/feature/file.ts" } },
				{ sessionId: "s4", turnId: "t1" },
			);
			strictEqual(queued.length, 1);
			ok((hostFramedTexts([{ role: "user", content: queued[0]?.text ?? "" }])[0] ?? "").includes("Active rule body."));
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
			strictEqual(h1.queued.length, 0);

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
			strictEqual(h2.queued.length, 0);
		});
	});

	test("multi-path read delivers per matching member once per rule; overflowed rules stay unoffered", async () => {
		await withTempWorkspace(async (root) => {
			writeRuleFile(root, "alpha.md", ["---", "paths:", "  - src/alpha/**", "---", "Alpha rule."].join("\n"));
			writeRuleFile(root, "beta.md", ["---", "paths:", "  - src/beta/**", "---", "Beta rule."].join("\n"));
			writeRuleFile(root, "gamma1.md", ["---", "paths:", "  - src/gamma/**", "---", "Gamma one."].join("\n"));
			writeRuleFile(root, "gamma2.md", ["---", "paths:", "  - src/gamma/**", "---", "Gamma two."].join("\n"));
			writeRuleFile(root, "gamma3.md", ["---", "paths:", "  - src/gamma/**", "---", "Gamma three."].join("\n"));
			const compiled = compileScopedRules(loadProjectRules(root).rules);
			const { registry, queued } = makeRegistryHarness({
				cwd: root,
				getSnapshot: () => ({ compiled }),
			});

			// Multi-path read fans out per member: alpha.md and beta.md each queue one <=3-line host message;
			// the second src/alpha/ member does not repeat alpha.md.
			await registry.invoke(
				{ tool: ToolNames.Read, args: { paths: ["src/alpha/a.ts", "src/beta/b.ts", "src/alpha/c.ts"] } },
				{ sessionId: "s7", turnId: "t1" },
			);
			strictEqual(queued.length, 2);
			const firstBody = hostFramedTexts([{ role: "user", content: queued[0]?.text ?? "" }])[0] ?? "";
			const secondBody = hostFramedTexts([{ role: "user", content: queued[1]?.text ?? "" }])[0] ?? "";
			ok(firstBody.includes("Alpha rule."));
			ok(secondBody.includes("Beta rule."));
			ok(firstBody.split("\n").length <= 3 && secondBody.split("\n").length <= 3);

			// Three rules on one path: line 2 renders gamma1, line 3 shows +2 more without marking gamma2/gamma3 offered,
			// so a subsequent read still delivers gamma2 and gamma3.
			await registry.invoke({ tool: ToolNames.Read, args: { path: "src/gamma/x.ts" } }, { sessionId: "s7", turnId: "t1" });
			strictEqual(queued.length, 3);
			const gammaFirst = hostFramedTexts([{ role: "user", content: queued[2]?.text ?? "" }])[0] ?? "";
			ok(gammaFirst.includes("Gamma one."));
			ok(gammaFirst.includes("+2 more rules"));
			strictEqual(gammaFirst.split("\n").length, 3);

			await registry.invoke({ tool: ToolNames.Read, args: { path: "src/gamma/y.ts" } }, { sessionId: "s7", turnId: "t1" });
			strictEqual(queued.length, 4);
			const gammaRest = hostFramedTexts([{ role: "user", content: queued[3]?.text ?? "" }])[0] ?? "";
			ok(gammaRest.includes("Gamma two."));
			ok(gammaRest.includes("Gamma three."));
			strictEqual(gammaRest.split("\n").length, 3);
		});
	});
});
