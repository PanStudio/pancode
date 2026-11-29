// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { synthesizeCatalogBackedModel } from "../../src/domains/providers/catalog.js";
import type { ProvidersContract } from "../../src/domains/providers/contract.js";
import { acceptsImageInput } from "../../src/domains/providers/image-input.js";
import { applyModelCapabilityPatch } from "../../src/domains/providers/model-capabilities.js";
import {
	refineRuntimeConnectionWithModelHints,
	resolveRuntimeConnection,
} from "../../src/domains/providers/runtime-resolution.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { EMPTY_CAPABILITIES } from "../../src/domains/providers/types/capability-flags.js";
import { packagedModelCatalog } from "../harness/packaged-model-catalog.js";

describe("image input capability gate", () => {
	it("an explicit deployment false wins over a stale model input list", () => {
		strictEqual(acceptsImageInput({ vision: false, modelInput: ["text", "image"] }), false);
	});

	it("the same capability patch updates the model that serializes tool results", () => {
		const model = { input: ["text", "image"] as Array<"text" | "image"> };
		applyModelCapabilityPatch(model, { vision: false });
		deepStrictEqual(model.input, ["text"]);
		strictEqual(acceptsImageInput({ modelInput: model.input }), false);
		applyModelCapabilityPatch(model, { vision: true });
		deepStrictEqual(model.input, ["text", "image"]);
	});

	it("an unknown image capability fails closed", () => {
		strictEqual(acceptsImageInput({}), false);
	});

	it("a delegated text-only transport cannot advertise direct image blocks", () => {
		for (const runtimeId of ["claude-code", "claude-sdk", "codex-cli", "pi-cli", "opencode-cli"]) {
			strictEqual(acceptsImageInput({ runtimeId, vision: true }), false, runtimeId);
		}
	});

	it("catalog synthesis cannot give a text-only CLI peer image input through an override", () => {
		for (const runtimeId of ["codex-cli", "pi-cli", "opencode-cli"]) {
			const model = synthesizeCatalogBackedModel({
				connection: { id: runtimeId, runtime: runtimeId, capabilities: { vision: true } },
				wireModelId: `${runtimeId}-default`,
				kb: null,
				defaultCapabilities: EMPTY_CAPABILITIES,
				runtimeId,
				provider: runtimeId,
				api: "external-agent-subprocess",
				defaultBaseUrl: `${runtimeId}://local`,
			});
			deepStrictEqual(model.input, ["text"], runtimeId);
		}
	});
});

// A gateway route whose probe reports image input, resolved the way a turn builds its runtime:
// resolve, synthesize the model without the probe, then refine with the model's hints.
describe("probed image input survives model-hint refinement", () => {
	const kb = packagedModelCatalog();
	function resolveThroughHints(route: string, probedVision: boolean) {
		const connection = { id: "blade", runtime: "litellm", url: "http://127.0.0.1:1", defaultModel: route };
		const status = {
			connection,
			runtime: litellm,
			available: true,
			reason: "fixture",
			health: { status: "healthy", lastCheckAt: "2026-09-24T00:00:00.000Z", lastError: null, latencyMs: 1 },
			capabilities: { ...litellm.defaultCapabilities },
			discoveredModels: [route],
			probeModelCapabilities: { [route]: { chat: true, tools: true, vision: probedVision, contextWindow: 131072 } },
		};
		const providers = {
			getConnection: (id: string) => (id === connection.id ? connection : null),
			getRuntime: (id: string) => (id === "litellm" ? litellm : null),
			getDetectedReasoning: () => null,
			knowledgeBase: kb,
			list: () => [status],
		} as unknown as ProvidersContract;
		const resolved = resolveRuntimeConnection(providers, { connectionId: "blade", wireModelId: route });
		if (!resolved.ok) throw new Error(resolved.diagnostics.map((entry) => entry.message).join("; "));
		const model = litellm.synthesizeModel(connection, route, kb.lookup(route));
		return {
			before: resolved.connection,
			after: refineRuntimeConnectionWithModelHints(resolved.connection, model, kb),
			model,
		};
	}

	it("a probed vision route stays vision-capable after the probe-less model is folded in", () => {
		// The knowledge-base family for this route declares no vision, so the synthesized model is text-only.
		const { before, after, model } = resolveThroughHints("local/gpt-oss-20b-q4_k_m", true);
		deepStrictEqual((model as { input: string[] }).input, ["text"]);
		strictEqual(before.capabilityDecisions.vision, true);
		strictEqual(after.capabilityDecisions.vision, true);
	});

	it("a probe that reports no image input is not overturned by a family that can see", () => {
		const { after } = resolveThroughHints("local/gemma-4-26b-a4b-it-q4_k_m", false);
		strictEqual(after.capabilityDecisions.vision, false);
	});
});
