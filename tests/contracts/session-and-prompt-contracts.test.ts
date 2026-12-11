// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModelGroundingCorpus, groundedToken } from "../../src/domains/context/bootstrap-grounding.js";
import type { BootstrapGenerateInput } from "../../src/domains/context/bootstrap-types.js";
import {
	type CompileInputs,
	compile,
	renderSessionPostureUpdate,
	type SessionPromptInputs,
} from "../../src/domains/prompts/compiler.js";
import { workerLoopBlockBudget } from "../../src/engine/loop-guard.js";
import { loadFragments } from "../../src/lib/fragments/fragment-loader.js";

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
