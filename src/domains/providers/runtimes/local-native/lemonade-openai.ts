// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { localOpenAICapabilities } from "../common/local-synth.js";
import { makeOpenAICompatRuntime } from "../protocol/openai-compat.js";

export default makeOpenAICompatRuntime({
	id: "lemonade",
	displayName: "Lemonade (OpenAI-compat)",
	provider: "lemonade",
	auth: "api-key",
	tier: "local-native",
	defaultCapabilities: localOpenAICapabilities(),
});
