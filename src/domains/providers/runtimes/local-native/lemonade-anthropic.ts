// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { makeAnthropicCompatRuntime } from "../protocol/anthropic-compat.js";

export default makeAnthropicCompatRuntime({
	id: "lemonade-anthropic",
	displayName: "Lemonade (Anthropic-compat)",
	provider: "lemonade",
	auth: "api-key",
	tier: "local-native",
	hidden: true,
});
