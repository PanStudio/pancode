// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { LOCAL_OPENAI_CAPABILITIES } from "../common/local-synth.js";
import { makeOpenAICompatRuntime } from "../protocol/openai-compat.js";

export default makeOpenAICompatRuntime({
	id: "sglang",
	displayName: "SGLang",
	provider: "sglang",
	auth: "api-key",
	tier: "local-native",
	defaultCapabilities: LOCAL_OPENAI_CAPABILITIES,
});
