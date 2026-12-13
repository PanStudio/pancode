// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { AssistantMessage, Tool, ToolCall } from "@earendil-works/pi-ai";
import { ToolNames } from "../core/tool-names.js";
import type { RelayStage } from "./stream-relay.js";
import { explainToolArgumentsError } from "./tool-argument-refusal.js";

/**
 * Turn a call to a tool that carries no attached schema into the gateway call
 * that reaches it. Models call `grep` or `find` by name although they live behind
 * the gateway; Pi answered `Tool grep not found` and the model repeated the call
 * through the gateway one round later. The rewrite happens before the agent loop
 * sees the message, so the call is a gateway call in history, in the ledger and
 * in every admission step, and it grants nothing: the model could have sent this
 * gateway call itself, and an unknown or unadmitted name gets the gateway's own
 * refusal, which names the capabilities it can use. Malformed arguments stay on
 * the original call, since the gateway would run on the empty object Pi left,
 * and their parse error is rewritten here so Pi's refusal says what to resend.
 */
export function unattachedStage(tools: ReadonlyArray<Tool> | undefined): RelayStage | undefined {
	if (!tools?.length) return undefined;
	const attached = new Set(tools.map((tool) => tool.name));
	const gateway = attached.has(ToolNames.Gateway);
	const routeCall = (call: ToolCall): ToolCall => {
		if (call.argumentsError !== undefined)
			return { ...call, argumentsError: explainToolArgumentsError(call.argumentsError) };
		if (attached.has(call.name) || !gateway) return call;
		return { ...call, name: ToolNames.Gateway, arguments: { op: "call", capability: call.name, args: call.arguments } };
	};
	const route = (message: AssistantMessage): AssistantMessage => ({
		...message,
		content: message.content.map((block) => (block.type === "toolCall" ? routeCall(block) : block)),
	});
	let lastPartial: AssistantMessage | undefined;
	return {
		name: "unattached-tool-call",
		event(event) {
			if ("partial" in event) lastPartial = event.partial;
			if (event.type === "toolcall_end")
				return { ...event, toolCall: routeCall(event.toolCall), partial: route(event.partial) };
			if (event.type === "done") return { ...event, message: route(event.message) };
			return event;
		},
		terminal(message, via) {
			return via === "result" ? route(message) : undefined;
		},
		thrown(base, phase) {
			if (phase === "open") return false;
			return {
				...(lastPartial ?? base),
				stopReason: base.stopReason,
				...(base.errorMessage !== undefined ? { errorMessage: base.errorMessage } : {}),
			};
		},
	};
}
