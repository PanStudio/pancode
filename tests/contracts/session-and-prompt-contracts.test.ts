// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { Type } from "typebox";
import { hostFramedTexts } from "../../src/core/reminder-framing.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { createModelGroundingCorpus, groundedToken } from "../../src/domains/context/bootstrap-grounding.js";
import type { BootstrapGenerateInput } from "../../src/domains/context/bootstrap-types.js";
import { loadProjectRules } from "../../src/domains/context/project-rules.js";
import {
	compileScopedRules,
	createScopedRuleReminderRegistration,
	type ScopedRuleSnapshot,
} from "../../src/domains/context/scoped-rule-reminder.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { createMiddlewareToolChoiceControl } from "../../src/domains/middleware/tool-choice-control.js";
import {
	type CompileInputs,
	compile,
	renderSessionPostureUpdate,
	type SessionPromptInputs,
} from "../../src/domains/prompts/compiler.js";
import type { HostInsertSource } from "../../src/domains/session/entries.js";
import { workerLoopBlockBudget } from "../../src/engine/loop-guard.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { loadFragments } from "../../src/lib/fragments/fragment-loader.js";
import { createTurnMiddleware } from "../../src/session-control/turn-middleware.js";
import type { TurnMiddlewareState } from "../../src/session-control/turn-state.js";
import { createRegistry } from "../../src/tools/registry.js";

describe("session prompt", () => {
	const table = loadFragments();

	function baseCompileInputs(overrides: Partial<CompileInputs["sessionInputs"]> = {}): CompileInputs {
		return {
			identity: "identity.pancode",
			operatingContract: "operating.contract",
			safety: "safety.default",
			sessionInputs: {
				provider: "copilot",
				model: "gpt-6-luna",
				contextWindow: 128_000,
				providerSupportsTools: true,
				toolNames: ["read", "bash", "gateway"],
				coordinatorCapabilities: ["read", "bash", "gateway"],
				...overrides,
			},
		};
	}

	it("renders operating.reply-language in attended and headless main prompts (v1 and v2) with English name and tag", () => {
		for (const profile of ["v1", "v2"] as const) {
			for (const headless of [false, true] as const) {
				const compiled = compile(
					table,
					baseCompileInputs({
						promptProfile: profile,
						...(headless ? { headless: true } : {}),
						replyLanguage: "el",
					}),
				);
				match(compiled.systemPrompt, /# Reply language/);
				match(compiled.systemPrompt, /Greek \(el\)/);
				match(compiled.systemPrompt, /column names/);
				const entry = compiled.fragmentManifest.find((f) => f.id === "operating.reply-language");
				ok(entry !== undefined, `manifest entry missing for ${profile} headless=${headless}`);
				deepStrictEqual(entry.preconditions, [headless ? "surface:headless" : "surface:attended"]);
				const runtimePos = compiled.systemPrompt.indexOf("# Runtime");
				const replyLangPos = compiled.systemPrompt.indexOf("# Reply language");
				ok(runtimePos >= 0 && replyLangPos > runtimePos, "renders inside the runtime tail");
			}
		}
	});

	it("tells only an attended session that it may apply a settings edit; headless and read-only sessions preview", () => {
		const inputs = (extra: Partial<SessionPromptInputs>): SessionPromptInputs => ({
			...baseCompileInputs().sessionInputs,
			canConfigurePancode: true,
			...extra,
		});
		const previewOnly = /cannot apply persistent edits/;
		for (const level of ["default", "yolo"]) {
			const attended = renderSessionPostureUpdate(table, level, inputs({}));
			match(attended, /apply on an operator approval card/);
			doesNotMatch(attended, previewOnly);
			match(renderSessionPostureUpdate(table, level, inputs({ headless: true })), previewOnly);
			match(renderSessionPostureUpdate(table, level, inputs({ turnConstraints: { readOnly: true } })), previewOnly);
		}
	});
});

describe("handbook generation grounding", () => {
	it("never grounds a model citation in sibling agent-context prose, only in repository evidence", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pancode-grounding-"));
		try {
			const corpus = createModelGroundingCorpus({
				cwd,
				projectType: "typescript",
				siblingFiles: [{ source: "AGENTS.md", path: join(cwd, "AGENTS.md"), content: "Run `zebra-lint` first." }],
				codewiki: { files: [], symbols: [] },
				repositoryFiles: [],
				evidence: {
					files: [
						{ path: "AGENTS.md", excerpt: "Run `zebra-lint` first." },
						{ path: "README.md", excerpt: "Run `okapi-check` first." },
					],
					candidateFiles: 2,
					chars: 48,
				},
			} as unknown as BootstrapGenerateInput);
			strictEqual(groundedToken("okapi-check", corpus), true);
			strictEqual(groundedToken("zebra-lint", corpus), false);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("worker loop budget", () => {
	it("keeps a short worker run at two loop blocks and scales a long run by its call budget", () => {
		strictEqual(workerLoopBlockBudget(0), 2);
		strictEqual(workerLoopBlockBudget(12), 2);
		strictEqual(workerLoopBlockBudget(20), 2);
		strictEqual(workerLoopBlockBudget(21), 3);
		strictEqual(workerLoopBlockBudget(90), 9);
	});
});

describe("scoped-rule-reminder", () => {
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
});
