// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { EMPTY_CAPABILITIES } from "../../src/domains/providers/index.js";
import type { ModelRow } from "../../src/interactive/overlays/model-selector-model.js";

/** One ready, chat-and-tools-capable model-picker row on a configured local target. */
export function selectableModelRow(): ModelRow {
	const caps = { ...EMPTY_CAPABILITIES, chat: true, tools: true };
	return {
		value: "next-target/next-model",
		connection: "next-target",
		model: "next-model",
		runtimeName: "Contract runtime",
		runtimeShortName: "Contract",
		runtimeId: "contract-runtime",
		apiFamily: "openai-completions",
		bucket: "local",
		source: "configured",
		authText: "ready",
		available: true,
		reason: "",
		healthToken: "success",
		healthText: "healthy",
		caps,
		capabilityDecisions: {
			chat: true,
			tools: true,
			reasoning: false,
			vision: false,
			streaming: true,
			contextWindow: 32768,
			maxTokens: 8192,
		},
		thinking: "off",
		streaming: true,
		badges: "T",
		context: "32kctx",
		maxTokens: "8k",
		active: false,
		scoped: false,
		visibleByDefault: true,
		selectable: true,
	};
}
