// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	registerEngineConversationCommit,
	registerEngineSessionCleanup,
	registerEngineTerminalTurnSettler,
} from "../ai.js";
import { type EngineRegisteredApiProvider, registerEngineApiProvider } from "../api-registry.js";
import { forgetCopilotConversation } from "../copilot/session-fs.js";
import {
	commitCopilotLeafClone,
	copilotSdkApiProvider,
	disposeCopilotConversations,
	settleCopilotTerminalTurn,
} from "../copilot/stream.js";
import { onSessionDeleted } from "../session.js";
import { ollamaNativeApiProvider } from "./ollama-native.js";
import { openAICompletionsApiProvider } from "./openai-completions.js";

export { openAICompletionsApiProvider } from "./openai-completions.js";
export { setGlobalDefaultMaxOutputTokens } from "./output-budget.js";

/**
 * An ACP agent connection (Antigravity) runs its vendor's own loop over ACP. Its models carry catalog metadata for the
 * pickers only; PanCode never streams a model round over one (Antigravity terms section 6(b)), so a stream call fails.
 */
function refuseAcpAgentStream(): never {
	throw new Error(
		"an ACP agent connection (Antigravity) runs its own agent loop and serves PanCode only as an ACP delegation; it is never a model transport",
	);
}

const acpAgentApiProvider: EngineRegisteredApiProvider = {
	api: "acp-agent",
	stream: refuseAcpAgentStream,
	streamSimple: refuseAcpAgentStream,
};

let registered = false;

export function registerPancodeApiProviders(): void {
	if (registered) return;
	registered = true;
	registerEngineApiProvider(openAICompletionsApiProvider, "pancode");
	registerEngineApiProvider(ollamaNativeApiProvider, "pancode");
	registerEngineApiProvider(copilotSdkApiProvider, "pancode");
	registerEngineApiProvider(acpAgentApiProvider, "pancode");
	// A call without a session id used the "default" conversation key.
	registerEngineSessionCleanup((sessionId, options) => disposeCopilotConversations(sessionId ?? "default", options));
	registerEngineTerminalTurnSettler((sessionId, toolResults) =>
		settleCopilotTerminalTurn(sessionId ?? "default", toolResults),
	);
	registerEngineConversationCommit((sessionId, usage, committed) =>
		commitCopilotLeafClone(sessionId ?? "default", usage, committed),
	);
	// A deleted PanCode session takes its resumable Copilot conversation with it (bt-10).
	onSessionDeleted(forgetCopilotConversation);
}
