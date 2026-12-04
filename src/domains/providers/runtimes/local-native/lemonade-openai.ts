// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { LOCAL_OPENAI_CAPABILITIES } from "../common/local-synth.js";
import { makeOpenAICompatRuntime } from "../protocol/openai-compat.js";

export default makeOpenAICompatRuntime({
	id: "lemonade",
	displayName: "Lemonade (OpenAI-compat)",
	provider: "lemonade",
	auth: "api-key",
	tier: "local-native",
	defaultCapabilities: LOCAL_OPENAI_CAPABILITIES,
});
