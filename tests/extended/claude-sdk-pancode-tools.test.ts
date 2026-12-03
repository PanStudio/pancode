// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { agentSkillToolPolicy } from "../../src/core/skill-activation.js";
import { ToolNames } from "../../src/core/tool-names.js";
import {
	closeCollective,
	heldLedger,
	openCollective,
	openPeerCollective,
	releaseHostLedger,
} from "../../src/domains/agentives/index.js";
import type { SpawnedWorker } from "../../src/domains/dispatch/worker-spawn.js";
import claudeSdkRuntime from "../../src/domains/providers/runtimes/claude/claude-sdk.js";
import { createPancodeToolBridge } from "../../src/engine/claude/pancode-tool-bridge.js";
import { emitClaudeToolPermissionDecision, mapClaudeToolCall } from "../../src/engine/claude/tool-safety.js";
import { isMutatingToolCall, MUTATION_HOLD_MESSAGE, MutationHoldTracker } from "../../src/engine/mutation-hold.js";
import { attestedToolNames, attestedToolSignature, createWorkerSafety } from "../../src/engine/worker-tools.js";
import type { WorkerControlFrame } from "../../src/lib/worker-wire/protocol.js";
import { toolSignatureOf } from "../../src/lib/worker-wire/protocol.js";
import { type WorkerSpec, workerSpecToolNames } from "../../src/lib/worker-wire/spec-contract.js";
import { createWorkerAgentLedgerPort } from "../../src/worker/ledger-mirror.js";
import { isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";

/**
 * Q11: a claude-sdk worker carries PanCode's context, artifact and verify tools
 * through an in-process SDK MCP server, so the recipes that require them are
 * admitted on that route, and a shadow refusal names `coder --read-only` only
 * where that stand-in would itself be admitted.
 */
function claudeSdkSettings() {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.connections = [{ id: "sdk-worker", runtime: "claude-sdk", defaultModel: "claude-sonnet-4-6" }];
	settings.fleet.default.connection = "sdk-worker";
	settings.fleet.default.model = "claude-sonnet-4-6";
	return settings;
}

function spawnOnClaudeSdk(
	settings = claudeSdkSettings(),
	extra: Partial<Parameters<typeof makeDispatchBundle>[1]> = {},
	runtime: typeof claudeSdkRuntime | null = claudeSdkRuntime,
) {
	const specs: WorkerSpec[] = [];
	const bundle = makeDispatchBundle(dispatchStubContext({ settings, ...(runtime !== null ? { runtime } : {}) }), {
		...extra,
		spawnWorker: (spec): SpawnedWorker => {
			specs.push(spec);
			return {
				pid: null,
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				heartbeatAt: { current: Date.now(), monotonic: 0 },
				events: (async function* () {
					yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content: "done" } };
				})(),
				abort() {},
			};
		},
	});
	return { bundle, specs };
}

describe("claude-sdk: PanCode context, artifact and verify tools", () => {
	beforeEach(async () => {
		await isolateDispatchState();
	});
	afterEach(() => {
		restoreDispatchState();
	});

	const cases = [
		{ agentId: "architect", readOnly: false, carries: [ToolNames.Artifact, ToolNames.Context] },
		{ agentId: "coder", readOnly: true, carries: [ToolNames.Context] },
		{ agentId: "debugger", readOnly: false, carries: [ToolNames.Verify] },
		{ agentId: "verifier", readOnly: false, carries: [ToolNames.Verify] },
	] as const;

	for (const { agentId, readOnly, carries } of cases) {
		it(`admits ${agentId}${readOnly ? " --read-only" : ""} and attests the same surface the worker signs`, async () => {
			const { bundle, specs } = spawnOnClaudeSdk();
			await bundle.extension.start();
			try {
				const handle = await bundle.contract.dispatch({
					agentId,
					task: "Inspect src/parser.ts and report on the tokenizer.",
					executionRole: "builder",
					requestOrigin: "user",
					...(readOnly ? { readOnly: true } : {}),
				});
				await handle.finalPromise.catch(() => undefined);
				const spec = specs[0];
				ok(spec, `${agentId} must reach worker creation on claude-sdk`);
				strictEqual(spec.runtimeId, "claude-sdk");
				for (const tool of carries) ok(workerSpecToolNames(spec).includes(tool), `${agentId} must carry ${tool}`);
				// Read-only is enforced per call at the permission gate, not by trimming the surface.
				strictEqual(spec.envelope.write.mode === "none", readOnly);
				// #449: the worker's own projection must sign exactly what admission approved.
				strictEqual(
					attestedToolSignature({
						allowedTools: workerSpecToolNames(spec),
						toolsSupported: true,
						agentId: spec.agentId,
						task: spec.task,
						runtime: spec.runtime,
					}),
					toolSignatureOf(workerSpecToolNames(spec)),
				);
			} finally {
				await bundle.extension.stop?.();
			}
		});
	}

	// M7 acceptance: on both runtimes the worker attests, and its prompt's tool contract names, exactly the envelope.
	const nativeSettings = () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [{ id: "native-worker", runtime: "openai", defaultModel: "gpt-4o" }];
		settings.fleet.default = { ...settings.fleet.default, connection: "native-worker", model: "gpt-4o" };
		return settings;
	};
	const runtimes = [
		["native", () => spawnOnClaudeSdk(nativeSettings(), {}, null)],
		["claude-sdk", () => spawnOnClaudeSdk()],
	] as const;
	const recipes = [
		{ agentId: "architect", readOnly: false },
		{ agentId: "coder", readOnly: true },
		{ agentId: "debugger", readOnly: false },
		{ agentId: "verifier", readOnly: false },
		{ agentId: "documenter", readOnly: true },
		{ agentId: "tester", readOnly: true },
	] as const;
	it("attests, and tells the prompt, exactly the envelope's tools for 6 recipes on native and claude-sdk (M7)", async () => {
		for (const [runtimeName, spawn] of runtimes) {
			for (const { agentId, readOnly } of recipes) {
				const { bundle, specs } = spawn();
				await bundle.extension.start();
				try {
					const handle = await bundle.contract.dispatch({
						agentId,
						task: "Inspect src/parser.ts and report on the tokenizer.",
						executionRole: "builder",
						requestOrigin: "user",
						...(readOnly ? { readOnly: true } : {}),
					});
					await handle.finalPromise.catch(() => undefined);
					const spec = specs[0];
					const label = `${agentId} on ${runtimeName}`;
					ok(spec, `${label} must reach worker creation`);
					strictEqual(spec.runtimeId === "claude-sdk", runtimeName === "claude-sdk", label);
					const envelopeTools = [...spec.envelope.tools.direct, ...spec.envelope.tools.gateway].sort();
					ok(envelopeTools.length > 0, label);
					const attested = attestedToolNames({
						allowedTools: workerSpecToolNames(spec),
						toolsSupported: true,
						agentId: spec.agentId,
						task: spec.task,
						runtime: spec.runtime,
					});
					deepStrictEqual([...attested].sort(), envelopeTools, `${label}: attested tools`);
					const contract = /^Admitted canonical tools: (.+)\. This is your complete tool authority/mu.exec(
						spec.systemPrompt,
					);
					ok(contract, `${label}: the prompt renders a tool contract`);
					const prompted = [...(contract[1] ?? "").matchAll(/`([^`]+)`/gu)].map((entry) => entry[1]).sort();
					deepStrictEqual(prompted, envelopeTools, `${label}: prompt tool contract`);
				} finally {
					await bundle.extension.stop?.();
				}
			}
		}
	});

	it("names coder --read-only in a shadow refusal only when the route admits it", async () => {
		const { bundle, specs } = spawnOnClaudeSdk();
		await bundle.extension.start();
		try {
			const scout = {
				agentId: "scout",
				task: "Map the parser module.",
				executionRole: "builder",
				requestOrigin: "user",
			} as const;
			await rejects(bundle.contract.dispatch(scout), (error: Error) => {
				match(error.message, /reserved for PanCode internal orchestration; .*'coder' with --read-only$/);
				return true;
			});
			// Denying context leaves coder short of a required tool on this route.
			await rejects(bundle.contract.dispatch({ ...scout, denyTools: [ToolNames.Context] }), (error: Error) => {
				match(error.message, /reserved for PanCode internal orchestration$/);
				return true;
			});
			strictEqual(specs.length, 0);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	const refusedRoutes: Array<[string, () => ReturnType<typeof spawnOnClaudeSdk>]> = [
		[
			"the route's permission mode",
			() => {
				const settings = claudeSdkSettings();
				settings.fleet.permissions.mode = "escalate";
				return spawnOnClaudeSdk(settings);
			},
		],
		[
			"a blocking hook the runtime cannot carry",
			() =>
				spawnOnClaudeSdk(claudeSdkSettings(), {
					workerHooks: {
						declarations: () => [
							{
								id: "extension:desk_guard:before_tool:0",
								point: "before_tool",
								tools: [ToolNames.Read],
								timeoutMs: 1000,
								onTimeout: "pass",
								onError: "block",
							},
						],
						evaluate: async () => [],
					},
				}),
		],
	];
	for (const [why, setup] of refusedRoutes) {
		it(`names no stand-in when ${why} refuses it`, async () => {
			const { bundle, specs } = setup();
			await bundle.extension.start();
			try {
				await rejects(
					bundle.contract.dispatch({
						agentId: "scout",
						task: "Map the parser module.",
						executionRole: "builder",
						requestOrigin: "user",
					}),
					(error: Error) => {
						match(error.message, /reserved for PanCode internal orchestration$/);
						return true;
					},
				);
				strictEqual(specs.length, 0);
			} finally {
				await bundle.extension.stop?.();
			}
		});
	}
});

describe("claude-sdk: the pancode tool bridge", () => {
	beforeEach(async () => {
		await isolateDispatchState();
	});
	afterEach(() => {
		restoreDispatchState();
	});

	it("maps a bridged MCP call onto the PanCode tool and gates it read-only", () => {
		deepStrictEqual(mapClaudeToolCall("mcp__pancode__verify", { check: "unit" }, process.cwd()), {
			known: true,
			bridged: true,
			claudeToolName: "mcp__pancode__verify",
			pancodeToolName: ToolNames.Verify,
			args: { check: "unit" },
		});
		strictEqual(mapClaudeToolCall("mcp__other__verify", {}, process.cwd()).known, false);
		const cwd = mkdtempSync(join(tmpdir(), "pancode-q11-gate-"));
		try {
			const safety = createWorkerSafety({ cwd });
			const allowedTools = new Set<string>([ToolNames.Context, ToolNames.Artifact, ToolNames.Verify]);
			const events: Array<{ type: string; payload?: { outcome?: string } }> = [];
			const record = (event: unknown) => {
				events.push(event as { type: string; payload?: { outcome?: string } });
			};
			const decide = (toolName: string, readOnly: boolean, surface = allowedTools) =>
				emitClaudeToolPermissionDecision({
					toolName,
					input: {},
					safety,
					cwd,
					readOnly,
					allowedTools: surface,
					emit: record,
				}).kind;
			strictEqual(decide("mcp__pancode__context", true), "allow");
			// The bridge reports an allowed call's start and real outcome; the gate stays silent.
			strictEqual(events.length, 0);
			strictEqual(decide("mcp__pancode__artifact", true), "deny");
			strictEqual(decide("mcp__pancode__verify", true), "deny");
			strictEqual(decide("mcp__pancode__artifact", false, new Set<string>([ToolNames.Context])), "deny");
			deepStrictEqual(
				events.filter((event) => event.type === "pancode_tool_finish").map((event) => event.payload?.outcome),
				["blocked", "blocked", "blocked"],
			);
			strictEqual(decide("mcp__pancode__artifact", false), "allow");
			strictEqual(decide("Write", true, new Set<string>([ToolNames.Write])), "deny");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("runs PanCode's own tool behind the SDK server and reports its real outcome under the SDK tool-use id", async () => {
		const events: Array<Record<string, unknown>> = [];
		const safety = createWorkerSafety();
		const emit = (event: unknown) => {
			events.push(event as Record<string, unknown>);
		};
		const skillPolicy = agentSkillToolPolicy(["fix-issue"]);
		ok(skillPolicy);
		strictEqual(createPancodeToolBridge(createSdkMcpServer, { allowedTools: new Set(["read"]), safety, emit }), null);
		const server = createPancodeToolBridge(createSdkMcpServer, {
			allowedTools: new Set([ToolNames.Read, ToolNames.Context, ToolNames.Verify]),
			safety,
			emit,
			agentId: "coder",
			// The recipe's bound skill path, which dispatch hands a worker in skillPaths.
			skillLoaderOptions: { skillPaths: [join(process.cwd(), "hub/packs/skills/git/fix-issue/SKILL.md")] },
			...(skillPolicy !== undefined ? { pendingSkillPolicy: skillPolicy } : {}),
		});
		ok(server);
		strictEqual(server.name, "pancode");
		const handlers = (
			server.instance as unknown as {
				server: { _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<unknown>> };
			}
		).server._requestHandlers;
		const call = async (name: string, args: Record<string, unknown>, toolUseId: string) =>
			(await handlers.get("tools/call")?.(
				{ method: "tools/call", params: { name, arguments: args, _meta: { "claudecode/toolUseId": toolUseId } } },
				{
					signal: new AbortController().signal,
					requestId: 1,
					sendNotification: async () => {},
					_meta: { "claudecode/toolUseId": toolUseId },
				},
			)) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
		const listed = (await handlers.get("tools/list")?.(
			{ method: "tools/list", params: {} },
			{ signal: new AbortController().signal, requestId: 0, sendNotification: async () => {} },
		)) as { tools: Array<{ name: string; inputSchema: { type?: string; properties?: Record<string, unknown> } }> };
		deepStrictEqual(
			listed.tools.map((tool) => tool.name),
			["context", "verify"],
		);
		ok(listed.tools[0]?.inputSchema.properties?.scope, "the tool's own schema is advertised");

		// A gateway-placed capability is carried under its own name: the SDK has no PanCode gateway.
		const architect = createPancodeToolBridge(createSdkMcpServer, {
			allowedTools: new Set([ToolNames.Artifact, ToolNames.Context, ToolNames.Gateway]),
			safety,
			emit,
		});
		const architectTools = (
			architect?.instance as unknown as {
				server: { _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<unknown>> };
			}
		).server._requestHandlers;
		const architectListed = (await architectTools.get("tools/list")?.(
			{ method: "tools/list", params: {} },
			{ signal: new AbortController().signal, requestId: 0, sendNotification: async () => {} },
		)) as { tools: Array<{ name: string }> };
		deepStrictEqual(
			architectListed.tools.map((tool) => tool.name),
			["artifact", "context"],
		);

		// A loaded skill's surface narrows preset tools at the gate, not only bridged ones.
		const gate = (toolName: string) =>
			emitClaudeToolPermissionDecision({
				toolName,
				input: {},
				safety,
				cwd: process.cwd(),
				readOnly: true,
				allowedTools: new Set<string>([ToolNames.Tasks, ToolNames.WebFetch]),
				pendingSkillPolicy: skillPolicy,
				emit: () => {},
			});
		strictEqual(gate("TodoWrite").kind, "allow");
		const beforeLoad = gate("WebFetch");
		ok(beforeLoad.kind !== "deny" || beforeLoad.reasonCode !== "admission:skill_surface");

		// A bound skill loads through the bridged context, as on a native worker.
		const skill = await call("context", { scope: "skills", name: "fix-issue" }, "toolu_skill");
		ok(skill.isError !== true, JSON.stringify(skill.content));
		strictEqual(gate("TodoWrite").kind, "allow");
		const afterLoad = gate("WebFetch");
		strictEqual(afterLoad.kind, "deny");
		strictEqual(afterLoad.kind === "deny" ? afterLoad.reasonCode : undefined, "admission:skill_surface");

		const failed = await call("verify", { check: "q11-no-such-check" }, "toolu_verify");
		strictEqual(failed.isError, true);
		const forCall = (id: string) =>
			events.filter(
				(event) => event.toolCallId === id || (event.payload as { toolCallId?: string } | undefined)?.toolCallId === id,
			);
		deepStrictEqual(
			forCall("toolu_verify").map((event) => event.type),
			["tool_execution_start", "pancode_tool_start", "pancode_tool_finish", "tool_execution_end"],
		);
		const finish = forCall("toolu_verify").find((event) => event.type === "pancode_tool_finish");
		strictEqual((finish?.payload as { tool?: string }).tool, ToolNames.Verify);
		ok((finish?.payload as { outcome?: string }).outcome !== "ok", "a failed check must not finish ok");
		deepStrictEqual(forCall("toolu_verify")[0]?.args, { check: "q11-no-such-check" });
	});

	it("bridges ledger over protocol 3 on claude-sdk, admits it read-only, and records honest member capabilities", async () => {
		const safety = createWorkerSafety();
		const events: Array<Record<string, unknown>> = [];
		const emit = (event: unknown) => {
			events.push(event as Record<string, unknown>);
		};
		deepStrictEqual(mapClaudeToolCall("mcp__pancode__ledger", { action: "read" }, process.cwd()), {
			known: true,
			bridged: true,
			claudeToolName: "mcp__pancode__ledger",
			pancodeToolName: ToolNames.Ledger,
			args: { action: "read" },
		});
		const gateDecision = emitClaudeToolPermissionDecision({
			toolName: "mcp__pancode__ledger",
			input: { action: "post", kind: "finding", claim: "checked", path: "src/a.ts", line: 1 },
			safety,
			cwd: process.cwd(),
			readOnly: true,
			allowedTools: new Set<string>([ToolNames.Ledger]),
			emit: () => {},
		});
		strictEqual(gateDecision.kind, "allow");

		const frames: WorkerControlFrame[] = [];
		const port = createWorkerAgentLedgerPort({
			ledger: { id: "x1-bridge", collective: "c1", member: "m1", task: "t1", view: "all" },
			emitControlFrame: (frame) => {
				frames.push(frame);
				if (frame.kind === "ledger_propose") {
					port.acceptPage({
						view: "all",
						cursor: 1,
						entries: [
							{
								v: 1,
								seq: 1,
								id: `e${frame.p}`,
								at: "2026-04-20T12:00:00.000Z",
								epoch: 1,
								collective: "c1",
								author: { principal: "member", member: "m1" },
								aud: "all",
								body: { kind: "finding", claim: "sdk worker saw it", path: "src/a.ts", line: 7 },
							},
						],
						flows: new Map(),
						acks: [{ p: frame.p, id: `e${frame.p}` }],
						dropped: 0,
					});
				}
			},
		});
		const server = createPancodeToolBridge(createSdkMcpServer, {
			allowedTools: new Set([ToolNames.Ledger]),
			safety,
			emit,
			readOnly: true,
			agentLedger: port,
		});
		ok(server);
		const handlers = (
			server.instance as unknown as {
				server: { _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<unknown>> };
			}
		).server._requestHandlers;
		const call = async (args: Record<string, unknown>, toolUseId: string) =>
			(await handlers.get("tools/call")?.(
				{ method: "tools/call", params: { name: "ledger", arguments: args, _meta: { "claudecode/toolUseId": toolUseId } } },
				{
					signal: new AbortController().signal,
					requestId: 1,
					sendNotification: async () => {},
					_meta: { "claudecode/toolUseId": toolUseId },
				},
			)) as { content: Array<{ type: string; text?: string }>; isError?: boolean };

		const posted = await call(
			{ action: "post", kind: "finding", claim: "sdk worker saw it", path: "src/a.ts", line: 7 },
			"toolu_ledger_post",
		);
		strictEqual(posted.isError, undefined);
		match(posted.content[0]?.text ?? "", /^posted a finding as e1/);
		ok(frames.some((frame) => frame.kind === "ledger_propose"));

		const read = await call({ action: "read" }, "toolu_ledger_read");
		strictEqual(read.isError, undefined);
		match(read.content[0]?.text ?? "", /sdk worker saw it/);

		// End-to-end dispatch seat join capabilities: claude-sdk with board, claude-sdk with steering disabled,
		// and native http without a board (req.seat) must all report honest rows.
		const peer = await openPeerCollective({
			ledger: "x1-sdk-peer",
			origin: "x1 test",
			tasks: [
				{ title: "sdk with steering", brief: "Check the parser." },
				{ title: "sdk without steering", brief: "Check again." },
			],
		});
		try {
			const oneShot = () => {
				const settings = claudeSdkSettings();
				settings.fleet.retry.maxRetries = 0;
				return settings;
			};
			const { bundle: sdkBundle, specs: sdkSpecs } = spawnOnClaudeSdk(oneShot());
			await sdkBundle.extension.start();
			try {
				const h1 = await sdkBundle.contract.dispatch({
					agentId: "coder",
					readOnly: true,
					task: "Check the parser.",
					executionRole: "builder",
					requestOrigin: "user",
					ledger: { id: peer.ledger, collective: peer.collective, task: peer.tasks[0] as string },
				});
				await h1.finalPromise;
			} finally {
				await sdkBundle.extension.stop?.();
			}
			ok(workerSpecToolNames(sdkSpecs[0] as WorkerSpec).includes(ToolNames.Ledger));
			const { bundle: noSteerBundle } = spawnOnClaudeSdk(oneShot(), { workerSteering: false });
			await noSteerBundle.extension.start();
			try {
				const h2 = await noSteerBundle.contract.dispatch({
					agentId: "coder",
					readOnly: true,
					task: "Check again.",
					executionRole: "builder",
					requestOrigin: "user",
					ledger: { id: peer.ledger, collective: peer.collective, task: peer.tasks[1] as string },
				});
				await h2.finalPromise;
			} finally {
				await noSteerBundle.extension.stop?.();
			}
			const peerView = heldLedger(peer.ledger)?.collective(peer.collective);
			deepStrictEqual(peerView?.members[0]?.join?.capabilities, {
				hostFacts: true,
				readBoard: true,
				propose: true,
				peerData: false,
				directive: true,
				abort: true,
			});
			deepStrictEqual(peerView?.members[1]?.join?.capabilities, {
				hostFacts: true,
				readBoard: true,
				propose: true,
				peerData: false,
				directive: false,
				abort: true,
			});
			closeCollective(peer.ledger, peer.collective);
		} finally {
			await releaseHostLedger(peer.ledger);
		}

		const hostOnly = await openCollective({
			ledger: "x1-host-only",
			origin: "x1 host-only test",
			policy: { form: "peers", audience: "all", carry: "none", failure: "continue", settle: { kind: "all" }, workers: 1 },
			tasks: [{ title: "no board", brief: "No board run." }],
		});
		try {
			const httpSettings = structuredClone(DEFAULT_SETTINGS);
			httpSettings.connections = [{ id: "native-worker", runtime: "openai", defaultModel: "gpt-4o" }];
			httpSettings.fleet.default = { ...httpSettings.fleet.default, connection: "native-worker", model: "gpt-4o" };
			httpSettings.fleet.retry.maxRetries = 0;
			const { bundle: httpBundle } = spawnOnClaudeSdk(httpSettings, {}, null);
			await httpBundle.extension.start();
			try {
				const h3 = await httpBundle.contract.dispatch({
					agentId: "coder",
					readOnly: true,
					task: "No board run.",
					executionRole: "builder",
					requestOrigin: "user",
					seat: { id: hostOnly.ledger, collective: hostOnly.collective, task: hostOnly.tasks[0] as string },
				});
				await h3.finalPromise;
			} finally {
				await httpBundle.extension.stop?.();
			}
			const hostView = heldLedger(hostOnly.ledger)?.collective(hostOnly.collective);
			deepStrictEqual(hostView?.members[0]?.join?.capabilities, {
				hostFacts: true,
				readBoard: false,
				propose: false,
				peerData: false,
				directive: true,
				abort: true,
			});
			closeCollective(hostOnly.ledger, hostOnly.collective);
		} finally {
			await releaseHostLedger(hostOnly.ledger);
		}
	});

	function createBridgedHoldHarness(mutationHold = new MutationHoldTracker()) {
		const events: Array<Record<string, unknown>> = [];
		const server = createPancodeToolBridge(createSdkMcpServer, {
			allowedTools: new Set([ToolNames.Artifact, ToolNames.Verify]),
			safety: createWorkerSafety(),
			emit: (event) => {
				events.push(event as Record<string, unknown>);
			},
			mutationHold,
		});
		ok(server);
		const handlers = (
			server.instance as unknown as {
				server: { _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<unknown>> };
			}
		).server._requestHandlers;
		const call = async (name: string, args: Record<string, unknown>, toolUseId: string) =>
			(await handlers.get("tools/call")?.(
				{ method: "tools/call", params: { name, arguments: args, _meta: { "claudecode/toolUseId": toolUseId } } },
				{
					signal: new AbortController().signal,
					requestId: 1,
					sendNotification: async () => {},
					_meta: { "claudecode/toolUseId": toolUseId },
				},
			)) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
		const forCall = (id: string) =>
			events.filter(
				(event) => event.toolCallId === id || (event.payload as { toolCallId?: string } | undefined)?.toolCallId === id,
			);
		return { call, events, forCall, mutationHold };
	}

	it("serializes concurrent mutating bridged calls and holds siblings after a failed mutation (item 249)", async () => {
		const { call, events, forCall, mutationHold } = createBridgedHoldHarness();

		const firstPromise = call(ToolNames.Artifact, { kind: "report", content: "" }, "toolu_art_1");
		const secondPromise = call(ToolNames.Artifact, { kind: "plan", content: "" }, "toolu_art_2");
		const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);

		strictEqual(firstResult.isError, true);
		match(firstResult.content[0]?.text ?? "", /requires non-empty content/);
		strictEqual(secondResult.isError, true);
		strictEqual(secondResult.content[0]?.text, MUTATION_HOLD_MESSAGE);

		const firstEndIndex = events.findIndex(
			(event) => event.type === "tool_execution_end" && event.toolCallId === "toolu_art_1",
		);
		const secondStartIndex = events.findIndex(
			(event) => event.type === "tool_execution_start" && event.toolCallId === "toolu_art_2",
		);
		ok(
			firstEndIndex >= 0 && firstEndIndex < secondStartIndex,
			"concurrent sibling mutation must serialize behind the first mutation",
		);
		deepStrictEqual(
			forCall("toolu_art_2").map((event) => event.type),
			["tool_execution_start", "tool_execution_end"],
			"held sibling must never invoke the underlying tool",
		);

		// Non-mutating bridged calls still run while the hold is armed.
		const verifyResult = await call(ToolNames.Verify, { check: "q11-no-such-check" }, "toolu_verify_held");
		strictEqual(verifyResult.isError, true);
		ok(verifyResult.content[0]?.text !== MUTATION_HOLD_MESSAGE, "verify must not be held after a mutating failure");

		mutationHold.reset();
		const nextTurnResult = await call(ToolNames.Artifact, { kind: "plan", content: "" }, "toolu_art_3");
		strictEqual(nextTurnResult.isError, true);
		match(nextTurnResult.content[0]?.text ?? "", /kind=plan requires non-empty content/);
		ok(
			forCall("toolu_art_3").some((event) => event.type === "pancode_tool_start"),
			"reset() must let later mutating bridged calls execute again",
		);

		// Also prove an in-flight serialized mutation blocks a concurrent bridged mutation until it settles.
		mutationHold.reset();
		let releaseInFlight!: () => void;
		const inFlight = new Promise<void>((resolve) => {
			releaseInFlight = resolve;
		});
		const gatePromise = mutationHold.serialize(async () => {
			await inFlight;
			mutationHold.recordOutcome({ mutating: true, isError: true });
		});
		const queuedPromise = call(ToolNames.Artifact, { kind: "review", content: "" }, "toolu_art_queued");
		await new Promise((resolve) => setImmediate(resolve));
		strictEqual(
			forCall("toolu_art_queued").length,
			0,
			"concurrent bridged mutation must wait for an in-flight mutation before starting",
		);
		releaseInFlight();
		await gatePromise;
		const queuedResult = await queuedPromise;
		strictEqual(queuedResult.isError, true);
		strictEqual(queuedResult.content[0]?.text, MUTATION_HOLD_MESSAGE);
		deepStrictEqual(
			forCall("toolu_art_queued").map((event) => event.type),
			["tool_execution_start", "tool_execution_end"],
		);
	});

	it("does not arm the bridged mutation hold on a structured refusal with details.refusal.kind (items 249, 342)", async () => {
		const { call, forCall, mutationHold } = createBridgedHoldHarness();

		mutationHold.recordOutcome({ mutating: true, isError: true, details: { refusal: { kind: "already_exists" } } });
		strictEqual(mutationHold.shouldHold(true), false, "structured refusal must not arm the mutation hold");

		mutationHold.recordOutcome({ mutating: true, isError: true, blockedByHook: true });
		strictEqual(mutationHold.shouldHold(true), false, "hook block must not arm the mutation hold");

		const result = await call(ToolNames.Artifact, { kind: "plan", content: "" }, "toolu_refuse_after");
		strictEqual(result.isError, true);
		match(result.content[0]?.text ?? "", /kind=plan requires non-empty content/);
		ok(
			forCall("toolu_refuse_after").some((event) => event.type === "pancode_tool_start"),
			"bridged artifact call must still execute after a structured refusal or hook block",
		);
	});

	it("treats pure check Bash calls as non-mutating and arms/resets the hold on mutating Bash failures (items 249, 303)", () => {
		const pureCheck = mapClaudeToolCall("Bash", { command: "pnpm run typecheck" }, process.cwd());
		strictEqual(pureCheck.pancodeToolName, ToolNames.Bash);
		const pureCheckMutating = isMutatingToolCall(pureCheck.pancodeToolName, pureCheck.args);
		strictEqual(pureCheckMutating, false, "pure check command must not classify as mutating");

		const mutatingCall = mapClaudeToolCall("Bash", { command: "touch generated.txt" }, process.cwd());
		strictEqual(mutatingCall.pancodeToolName, ToolNames.Bash);
		const mutatingBash = isMutatingToolCall(mutatingCall.pancodeToolName, mutatingCall.args);
		strictEqual(mutatingBash, true, "file-writing bash command must classify as mutating");

		const notebookEdit = mapClaudeToolCall("NotebookEdit", { notebook_path: "analysis.ipynb" }, process.cwd());
		strictEqual(notebookEdit.pancodeToolName, ToolNames.Edit);
		strictEqual(isMutatingToolCall(notebookEdit.pancodeToolName, notebookEdit.args), true);

		const externalMcp = mapClaudeToolCall("mcp__github__create_issue", { title: "bug" }, process.cwd());
		strictEqual(externalMcp.known, false);
		strictEqual(isMutatingToolCall(externalMcp.claudeToolName, externalMcp.args), true);

		const hold = new MutationHoldTracker();
		hold.recordOutcome({ mutating: pureCheckMutating, isError: true });
		strictEqual(hold.shouldHold(true), false, "failed pure check must not arm the mutation hold");

		hold.recordOutcome({ mutating: mutatingBash, isError: true });
		strictEqual(hold.shouldHold(true), true, "failed mutating bash call must arm the hold");
		strictEqual(hold.shouldHold(false), false, "reads and pure checks must still run while held");
		const held = hold.heldResult();
		strictEqual(held.isError, true);
		const firstBlock = held.content[0];
		strictEqual(firstBlock?.type, "text");
		strictEqual(firstBlock?.type === "text" ? firstBlock.text : undefined, MUTATION_HOLD_MESSAGE);

		hold.reset();
		strictEqual(hold.shouldHold(true), false, "reset() must clear the hold for the next response");
	});
});
