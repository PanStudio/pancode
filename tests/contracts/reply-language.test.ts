// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, match, notStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { formatReplyLanguage, parseReplyLanguage } from "../../src/core/reply-language.js";
import { settingsPlacementForPath } from "../../src/core/settings-areas.js";
import { settingsChangeKind } from "../../src/core/settings-change-kind.js";
import { applyControlValue, settingControl } from "../../src/core/settings-controls.js";
import { readLayeredSettings } from "../../src/core/settings-layers.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { type CompileInputs, compile, compileWorker } from "../../src/domains/prompts/compiler.js";
import { settingsRuntimeFacts } from "../../src/domains/providers/settings-facts.js";
import { loadFragments } from "../../src/lib/fragments/fragment-loader.js";
import { mainPromptCacheIdentity } from "../../src/session-control/prompt-cache-identity.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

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

describe("chat.replyLanguage contract", () => {
	it("validates, canonicalizes, and names BCP 47 tags while rejecting invalid ones with a reason", () => {
		deepStrictEqual(parseReplyLanguage("el"), { ok: true, tag: "el", name: "Greek" });
		deepStrictEqual(parseReplyLanguage("EL"), { ok: true, tag: "el", name: "Greek" });
		deepStrictEqual(parseReplyLanguage("pt-br"), { ok: true, tag: "pt-BR", name: "Brazilian Portuguese" });
		deepStrictEqual(parseReplyLanguage("zh-hans"), { ok: true, tag: "zh-Hans", name: "Simplified Chinese" });
		strictEqual(formatReplyLanguage("el"), "Greek (el)");
		strictEqual(formatReplyLanguage("pt-BR"), "Brazilian Portuguese (pt-BR)");

		strictEqual(validateSettings({ version: 2 }).settings.chat.replyLanguage, null);
		strictEqual(validateSettings({ version: 2, chat: { replyLanguage: null } }).settings.chat.replyLanguage, null);
		const valid = validateSettings({ version: 2, chat: { replyLanguage: "pt-br" } });
		deepStrictEqual(valid.issues, []);
		strictEqual(valid.settings.chat.replyLanguage, "pt-BR");

		for (const bad of [
			"",
			"   ",
			"Greek",
			"english",
			"pt_BR",
			"123",
			"xx",
			"el-9999",
			"und",
			"zxx",
			"el-u-ca-gregory",
			"en-x-foo",
			42,
			true,
		]) {
			const res = validateSettings({ version: 2, chat: { replyLanguage: bad } });
			strictEqual(res.issues.length, 1, `expected rejection for ${JSON.stringify(bad)}`);
			strictEqual(res.issues[0]?.path, "chat.replyLanguage");
			ok((res.issues[0]?.message.length ?? 0) > 10, `expected reason for ${JSON.stringify(bad)}`);
		}
	});

	it("wires area placement, nextTurn timing, and control editing with clear-to-automatic", () => {
		strictEqual(settingsChangeKind("chat.replyLanguage"), "nextTurn");
		deepStrictEqual(settingsPlacementForPath("chat.replyLanguage"), { area: "chat", group: "Replies" });
		const control = settingControl("chat.replyLanguage");
		ok(control !== undefined);
		strictEqual(control.menu, true);
		strictEqual(control.optional, true);
		strictEqual(control.kind, "string");

		const settings = structuredClone(DEFAULT_SETTINGS);
		applyControlValue(settings, "chat.replyLanguage", "pt-br", settingsRuntimeFacts());
		strictEqual(settings.chat.replyLanguage, "pt-BR");
		applyControlValue(settings, "chat.replyLanguage", "", settingsRuntimeFacts());
		strictEqual(settings.chat.replyLanguage, null);
		throws(() => applyControlValue(settings, "chat.replyLanguage", "Greek", settingsRuntimeFacts()), /BCP 47/);
		strictEqual(settings.chat.replyLanguage, null);
	});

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

	it("keeps pinnedPrefix and stablePrefix unchanged across replyLanguage values and excludes workers", () => {
		const unset = compile(table, baseCompileInputs());
		const greek = compile(table, baseCompileInputs({ replyLanguage: "el" }));
		const english = compile(table, baseCompileInputs({ replyLanguage: "en" }));

		ok(!unset.systemPrompt.includes("# Reply language"));
		deepStrictEqual(greek.pinnedPrefix, unset.pinnedPrefix);
		deepStrictEqual(english.pinnedPrefix, unset.pinnedPrefix);
		deepStrictEqual(greek.stablePrefix, unset.stablePrefix);
	});

	it("keeps pinnedPrefix stable across XDG home paths under v1 and preserves v2 split parity", async () => {
		const homeA = await isolatePancodeEnv("pancode-pin-a-");
		let v1A: ReturnType<typeof compile>;
		let v2A: ReturnType<typeof compile>;
		try {
			v1A = compile(table, baseCompileInputs());
			v2A = compile(table, baseCompileInputs({ promptProfile: "v2" }));
		} finally {
			homeA.restore();
		}
		const homeB = await isolatePancodeEnv("pancode-pin-b-");
		let v1B: ReturnType<typeof compile>;
		let v2B: ReturnType<typeof compile>;
		try {
			v1B = compile(table, baseCompileInputs());
			v2B = compile(table, baseCompileInputs({ promptProfile: "v2" }));
		} finally {
			homeB.restore();
		}
		notStrictEqual(v1A.systemPrompt, v1B.systemPrompt, "per-home XDG paths still render in v1 harness-awareness");
		deepStrictEqual(v1A.pinnedPrefix, v1B.pinnedPrefix, "v1 pinnedPrefix excludes per-home harness-awareness");
		ok(v1A.pinnedPrefix && !v1A.systemPrompt.slice(0, v1A.pinnedPrefix.chars).includes("User settings live in"));
		notStrictEqual(v2A.systemPrompt, v2B.systemPrompt, "per-home XDG paths render in v2 Runtime");
		deepStrictEqual(v2A.pinnedPrefix, v2B.pinnedPrefix, "v2 pinnedPrefix stays invariant across XDG homes");
		ok(v2A.pinnedPrefix && v2A.systemPrompt.slice(v2A.pinnedPrefix.chars).startsWith("# Retrieval Hints"));
	});

	it("changes mainPromptCacheIdentity when replyLanguage changes", () => {
		const cacheBase = {
			connectionId: "copilot",
			runtimeId: "copilot-sdk",
			wireModelId: "gpt-6-luna",
			autonomy: "default" as const,
			sessionId: "sess-1",
			cwd: "/workspace",
			workingContextPaths: [],
			contextWindowSource: null,
			promptInputEpoch: "1:0:0:abc",
			attachedToolSchemas: [],
		};
		const keyUnset = mainPromptCacheIdentity({ ...cacheBase, sessionInputs: baseCompileInputs().sessionInputs });
		const keyGreek1 = mainPromptCacheIdentity({
			...cacheBase,
			sessionInputs: baseCompileInputs({ replyLanguage: "el" }).sessionInputs,
		});
		const keyGreek2 = mainPromptCacheIdentity({
			...cacheBase,
			sessionInputs: baseCompileInputs({ replyLanguage: "el" }).sessionInputs,
		});
		const keyEnglish = mainPromptCacheIdentity({
			...cacheBase,
			sessionInputs: baseCompileInputs({ replyLanguage: "en" }).sessionInputs,
		});
		strictEqual(keyGreek1, keyGreek2);
		notStrictEqual(keyUnset, keyGreek1);
		notStrictEqual(keyGreek1, keyEnglish);

		const worker = compileWorker(table, {
			providerSupportsTools: true,
			toolNames: ["read"],
			toolPromptHints: [],
			hasCanonicalContext: false,
			hasBoundSkills: false,
			onPermission: "deny",
			persona: {
				id: "persona.test",
				relPath: "inline/test",
				body: "# Test worker",
				contentHash: "0".repeat(64),
				dynamic: false,
			},
		});
		ok(!worker.systemPrompt.includes("# Reply language"));
		deepStrictEqual(table.byId.get("operating.reply-language")?.surfaces, ["attended", "headless"]);
	});

	it("admits chat.replyLanguage from a trusted project .pancode/settings.yaml layer", async (t) => {
		const env = await isolatePancodeEnv("pancode-reply-language-");
		const projectDir = mkdtempSync(join(tmpdir(), "pancode-reply-lang-proj-"));
		t.after(() => {
			rmSync(projectDir, { recursive: true, force: true });
			env.restore();
		});
		mkdirSync(join(projectDir, ".pancode"), { recursive: true });
		writeFileSync(join(projectDir, ".pancode", "settings.yaml"), "version: 2\nchat:\n  replyLanguage: el\n", "utf8");
		const surface = captureProjectSurface(projectDir, "settings");
		ok(surface.contentHash);
		recordProjectSurfaceTrust(projectDir, "settings", surface.contentHash);

		const layered = readLayeredSettings(projectDir);
		deepStrictEqual(layered.issues, []);
		strictEqual(layered.settings.chat.replyLanguage, "el");
		strictEqual(layered.sources["chat.replyLanguage"], "project");
	});
});
