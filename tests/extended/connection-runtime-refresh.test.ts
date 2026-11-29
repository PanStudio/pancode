// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { MiddlewareContract } from "../../src/domains/middleware/contract.js";
import type { ProvidersContract } from "../../src/domains/providers/contract.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import type { ConnectionDescriptor } from "../../src/domains/providers/types/connection-descriptor.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { createWorkerToolRegistry } from "../../src/engine/worker-tools.js";
import { createChatLoop } from "../../src/session-control/chat-loop.js";
import { startGatewayThinkingFixture } from "../harness/gateway-thinking-fixture.js";

test("editing a selected target refreshes the next request and retains portable conversation", async () => {
	const first = await startGatewayThinkingFixture();
	const second = await startGatewayThinkingFixture();
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.chat.connection = "gateway";
	settings.chat.model = first.modelId;
	settings.chat.thinkingLevel = "off";
	settings.chat.prewarm = false;
	settings.chat.retry.baseDelayMs = 1;
	settings.chat.retry.maxDelayMs = 1;
	const connection: ConnectionDescriptor = {
		id: "gateway",
		runtime: "litellm",
		url: first.url,
		capabilities: { reasoning: false, tools: true },
		auth: { apiKeyRef: "first-fixture-key" },
	};
	const authConnections: string[] = [];
	const providers = {
		getConnection: () => connection,
		getRuntime: () => litellm,
		getDetectedReasoning: () => false,
		list: () => [
			{
				connection,
				runtime: litellm,
				capabilities: { ...litellm.defaultCapabilities, ...connection.capabilities },
				available: true,
				discoveredModels: [first.modelId],
				discoveredModelsSource: "probe",
				probeCapabilities: null,
			},
		],
		auth: {
			resolveForConnection: async (current: ConnectionDescriptor) => {
				authConnections.push(current.auth?.apiKeyRef ?? "");
				return { apiKey: current.auth?.apiKeyRef };
			},
		},
	} as unknown as ProvidersContract;
	const agents: ReturnType<typeof createEngineAgent>[] = [];
	const loop = createChatLoop({
		toolRegistry: createWorkerToolRegistry(),
		middleware: {
			registerHook: () => {},
			runHook: (input: Parameters<MiddlewareContract["runHook"]>[0]) => ({
				effects:
					input.hook === "turn_end" && input.metadata?.turnMode === "proposal"
						? [{ kind: "request_continuation", message: "Keep going" }]
						: [],
				ruleIds: [],
			}),
		} as unknown as MiddlewareContract,
		getSettings: () => settings,
		providers,
		knownConnections: () => new Set([connection.id]),
		createAgent: (options) => {
			const handle = createEngineAgent(options);
			agents.push(handle);
			return handle;
		},
	});
	try {
		const constraints = { mode: "proposal" as const, allowedTools: ["read"] };
		let admittedConstraints: ReturnType<NonNullable<typeof loop.currentTurnConstraints>>;
		let editRefusal: Promise<string> | undefined;
		const firstTurn = loop.submit("First authorized task", {
			constraints,
			onAdmitted: () => {
				// R8 keeps schemas stable; isolation holds in turn admission (#423).
				admittedConstraints = loop.currentTurnConstraints?.();
				editRefusal = agents[0]?.agent.state.tools
					.find((tool) => tool.name === "edit")
					?.execute("caller-mutation-edit", {
						path: `${process.env.TMPDIR}/caller-mutation-must-not-edit.txt`,
						edits: [{ oldText: "before", newText: "after" }],
					})
					.then(
						() => "",
						(error: unknown) => (error instanceof Error ? error.message : String(error)),
					);
			},
		});
		constraints.allowedTools.push("edit");
		await firstTurn;
		strictEqual(first.requests.length, 1, "proposal mode refuses the middleware's request_continuation");
		deepStrictEqual(
			admittedConstraints,
			{ mode: "proposal", allowedTools: ["read"] },
			"caller mutation cannot widen an admitted turn",
		);
		ok(
			(await editRefusal)?.includes("edit is outside this task's admitted tool scope."),
			"edit is refused by tool_scope",
		);
		strictEqual(loop.currentTurnConstraints?.(), undefined, "settlement releases the turn's restriction (#423)");
		await loop.submit("Same target configuration");
		strictEqual(
			loop.currentTurnConstraints?.(),
			undefined,
			"a fresh task does not inherit the previous task's restriction",
		);
		ok(agents[0]?.agent.state.tools.some((tool) => tool.name === "edit"));
		strictEqual(agents.length, 1, "unchanged target retains the agent");
		// In-place mutation matters: provider resolutions can retain this descriptor.
		connection.url = second.url;
		connection.auth = { apiKeyRef: "second-fixture-key" };
		connection.cache = { retention: "none" };
		await loop.submit("Continue on the edited target");
		strictEqual(agents.length, 2);
		strictEqual(first.requests.length, 2);
		strictEqual(second.requests.length, 1, "next turn reaches the edited endpoint");
		ok(JSON.stringify(second.requests[0]?.messages).includes("First authorized task"));
		strictEqual(authConnections.at(-1), "second-fixture-key");
		strictEqual(
			(agents.at(-1)?.agent.state.model as { pancode?: { cache?: { retention?: string } } }).pancode?.cache?.retention,
			"none",
		);
		const retryPhases: string[] = [];
		loop.onEvent((event) => {
			if (event.type === "retry_status") retryPhases.push(event.status.phase);
		});
		second.dropNextConnection();
		await loop.submit("Recover a dropped connection on this exact route");
		strictEqual(second.requests.length, 3, "one failed connection and one visible retry, no SDK retries");
		strictEqual(first.requests.length, 2, "recovery must not fall back to another endpoint");
		ok(retryPhases.includes("retrying"));
		ok(retryPhases.includes("recovered"));
		strictEqual(agents.at(-1)?.agent.state.messages.at(-1)?.role, "assistant");
	} finally {
		loop.dispose();
		await first.close();
		await second.close();
	}
});
