// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { localOpenAICapabilities } from "../common/local-synth.js";
import { makeOpenAICompatRuntime } from "../protocol/openai-compat.js";

export default makeOpenAICompatRuntime({
	id: "sglang",
	displayName: "SGLang",
	provider: "sglang",
	auth: "api-key",
	tier: "local-native",
	defaultCapabilities: localOpenAICapabilities(),
});
