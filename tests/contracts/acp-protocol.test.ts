// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { setImmediate as immediate, setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { Value } from "typebox/value";
import { startAcpDelegationRun } from "../../src/acp/adapter.js";
import type { AcpRequestError } from "../../src/acp/errors.js";
import { AcpProcessError, AcpProtocolError, AcpTimeoutError } from "../../src/acp/errors.js";
import { AcpEventMapper } from "../../src/acp/event-mapper.js";
import { createAcpInterviewChannel } from "../../src/acp/host-members.js";
import type { AcpAutonomyPosture } from "../../src/acp/readouts.js";
import { servePancodeAcpAgent } from "../../src/acp/server.js";
import type {
	AcpCollectivesDeltasSource,
	AcpCollectivesProvider,
	AcpCollectivesScopedSource,
	AcpCollectivesSignal,
	AcpCollectivesSnapshotSource,
	AcpCollectivesViewScope,
} from "../../src/acp/server-collectives.js";
import { createAcpHandshake } from "../../src/acp/server-handshake.js";
import { safeConnectionProjection, safeProbeReason } from "../../src/acp/server-models.js";
import type { AcpJobNoticeSink, AcpServerChat, PancodeAcpServerOptions } from "../../src/acp/server-options.js";
import type { AcpJsonRpcPeerTransport, StdioTransportOptions } from "../../src/acp/transport.js";
import {
	ACP_MAX_INPUT_LINE_BYTES,
	ACP_MAX_OUTPUT_BUFFER_BYTES,
	boundAcpSessionUpdate,
	createStdioServerTransport,
	createStdioTransport,
	routeNonJsonRpcStdout,
} from "../../src/acp/transport.js";
import {
	ACP_COLLECTIVES_DELTAS_METHOD,
	ACP_COLLECTIVES_FOLLOW_METHOD,
	ACP_COLLECTIVES_META_KEY,
	ACP_COLLECTIVES_SNAPSHOT_METHOD,
	ACP_COLLECTIVES_UPDATE_NOTIFICATION,
} from "../../src/acp/types.js";
import {
	AcpCollectivesCapability,
	AcpCollectivesDeltas,
	AcpCollectivesFollowResult,
	AcpCollectivesSnapshot,
	AcpCollectivesUpdateNotification,
} from "../../src/acp/types-collectives.js";
import type { AcpReadoutsNotification as AcpReadoutsFrame } from "../../src/acp/types-readouts.js";
import {
	ACP_ADMISSION_META_KEY,
	ACP_READOUTS_NOTIFICATION,
	AcpReadoutsNotification,
} from "../../src/acp/types-readouts.js";
import { parseAcpFlags } from "../../src/cli/acp.js";
import { runSessionCommand } from "../../src/cli/session.js";
import { parseAttachArgs } from "../../src/cli/session-attach.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { readDispatchScopeNotice } from "../../src/core/dispatch-scope-notice.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { launchAutonomyRefusal } from "../../src/core/yolo-host.js";
import type { LedgerViewEntry } from "../../src/domains/agentives/index.js";
import { hostLedger, onHostLedgerAppend, releaseHostLedger } from "../../src/domains/agentives/index.js";
import { composeAttachBrief } from "../../src/domains/attach/brief.js";
import type { AttachChannel, AttachConnection, AttachTransport } from "../../src/domains/attach/host.js";
import { createAttachHost } from "../../src/domains/attach/host.js";
import { attachQuestionView, parseAttachEvent } from "../../src/domains/attach/protocol.js";
import type { StartupHint } from "../../src/domains/context/contract.js";
import { withAcpDelegationRoute } from "../../src/domains/dispatch/acp-delegation-lifecycle.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import type { ProvidersContract } from "../../src/domains/providers/contract.js";
import type { AutonomyStatus } from "../../src/domains/safety/autonomy-window.js";
import type { SessionContract } from "../../src/domains/session/contract.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import { OPERATOR_PAGE_ENTRY } from "../../src/domains/session/entries.js";
import { registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createAttachController } from "../../src/interactive/attach-host.js";
import { createOverlayAskUserLifecycle } from "../../src/interactive/overlay-ask-user-lifecycle.js";
import type { AskUserOverlaySession } from "../../src/interactive/overlays/ask-user.js";
import type { AutonomyLevel } from "../../src/lib/autonomy/autonomy.js";
import type { CommsRoundRequest, SideQuestionOptions } from "../../src/session-control/chat-loop.js";
import { createCollectivesViewService } from "../../src/session-control/collectives-view.js";
import { runOutOfTurnRound } from "../../src/session-control/side-question.js";
import type { TurnSummary } from "../../src/session-control/status-types.js";
import type { AskUserQuestion, AskUserResult } from "../../src/tools/ask-user.js";
import { bashTool } from "../../src/tools/bash.js";
import { createPageOperatorTool } from "../../src/tools/page-operator.js";
import { createRegistry } from "../../src/tools/registry.js";
import { writeTool } from "../../src/tools/write.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv, makeScratchHome } from "../harness/scratch-env.js";

describe("acp attended remote", () => {
	let isolated: IsolatedPancodeEnv | undefined;
	beforeEach(async () => {
		isolated = await isolatePancodeEnv("pancode-acp-remote-");
	});
	afterEach(() => {
		isolated?.restore();
		isolated = undefined;
	});

	const INTERVIEWS = { version: 1, request: "_pancode/interview/request" };
	const WORKER_PERMISSIONS = { version: 1, withdraw: "_pancode/permission/withdraw" };
	const FEATURES = {
		session: true,
		loadSession: false,
		settings: false,
		providers: false,
		steer: false,
		dispatch: false,
		toolRegistry: false,
		bus: false,
		interviews: true,
		workerPermissions: true,
	};
	/** A write outside the workspace, which default autonomy parks for approval. */
	const OUTSIDE_WRITE = { path: "../pancode-acp-remote-probe.txt", content: "hello\n" };

	test("a client negotiates both request windows at initialize; the operator's flag wins and a bad value refuses the opt-in", () => {
		const initialize = (meta: Record<string, unknown>, pinnedTimeoutMs?: number) => {
			const handshake = createAcpHandshake({
				...FEATURES,
				...(pinnedTimeoutMs !== undefined ? { pinnedTimeoutMs } : {}),
			});
			const response = handshake.initialize({ protocolVersion: 1, clientCapabilities: { _meta: meta } });
			return { handshake, echo: response.agentCapabilities?._meta as Record<string, unknown> };
		};
		const negotiated = initialize({
			"pancode/interviews": { ...INTERVIEWS, timeoutMs: 900_000 },
			"pancode/workerPermissions": { ...WORKER_PERMISSIONS, timeoutMs: 600_000 },
		});
		strictEqual(negotiated.handshake.interviewTimeoutMs, 900_000);
		strictEqual(negotiated.handshake.permissionRequestTimeoutMs, 600_000);
		deepStrictEqual(negotiated.echo["pancode/interviews"], {
			...INTERVIEWS,
			cancel: "_pancode/interview/cancel",
			timeoutMs: 900_000,
		});
		deepStrictEqual(negotiated.echo["pancode/workerPermissions"], { ...WORKER_PERMISSIONS, timeoutMs: 600_000 });

		// Without timeoutMs the host keeps its configured window and echoes none.
		const plain = initialize({ "pancode/interviews": INTERVIEWS, "pancode/workerPermissions": WORKER_PERMISSIONS });
		strictEqual(plain.handshake.interviewTimeoutMs, null);
		strictEqual(plain.handshake.permissionRequestTimeoutMs, null);
		deepStrictEqual(plain.echo["pancode/interviews"], { ...INTERVIEWS, cancel: "_pancode/interview/cancel" });
		deepStrictEqual(plain.echo["pancode/workerPermissions"], WORKER_PERMISSIONS);

		// The operator's explicit --permission-timeout is applied and echoed instead.
		const pinned = initialize(
			{
				"pancode/interviews": { ...INTERVIEWS, timeoutMs: 900_000 },
				"pancode/workerPermissions": { ...WORKER_PERMISSIONS, timeoutMs: 600_000 },
			},
			30_000,
		);
		strictEqual(pinned.handshake.interviewTimeoutMs, 30_000);
		strictEqual(pinned.handshake.permissionRequestTimeoutMs, 30_000);
		strictEqual((pinned.echo["pancode/workerPermissions"] as { timeoutMs: number }).timeoutMs, 30_000);

		for (const bad of [0, -1, 1.5, "60000", 2 ** 31, null]) {
			const refused = initialize({
				"pancode/interviews": { ...INTERVIEWS, timeoutMs: bad },
				"pancode/workerPermissions": { ...WORKER_PERMISSIONS, timeoutMs: bad },
			});
			strictEqual(refused.handshake.interviewsEnabled, false, `interviews refused for ${String(bad)}`);
			strictEqual(refused.handshake.workerPermissionsEnabled, false, `workerPermissions refused for ${String(bad)}`);
			strictEqual(refused.echo["pancode/interviews"], undefined);
			strictEqual(refused.echo["pancode/workerPermissions"], undefined);
		}
	});

	interface RemoteHarness {
		asks: Array<{ params: Record<string, unknown>; timeoutMs: number | undefined }>;
		notifications: Array<{ method: string; params: Record<string, unknown> }>;
		verdict: string;
		expired: boolean;
	}

	/**
	 * One prompt whose write parks for approval, against a client that opted in
	 * (or not) and answers the ask the way `answer` says.
	 */
	async function remoteAsk(input: {
		clientMeta: Record<string, unknown>;
		answer: "timeout" | "never";
		/** Settle the parked call some other way once the ask is out. */
		settleElsewhere?: boolean;
	}): Promise<RemoteHarness> {
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: process.cwd() }), autonomy: () => "default" });
		registry.register(writeTool);
		const harness: RemoteHarness = { asks: [], notifications: [], verdict: "", expired: false };
		const handlers = new Map<string, (params: unknown) => unknown>();
		let close: () => void = () => {};
		let asked: () => void = () => {};
		const askSent = new Promise<void>((resolve) => {
			asked = resolve;
		});
		const transport: AcpJsonRpcPeerTransport = {
			closed: false,
			request: async (_method, params, timeoutMs) => {
				harness.asks.push({ params: params as Record<string, unknown>, timeoutMs });
				asked();
				if (input.answer === "timeout") throw new AcpTimeoutError("ACP request timed out");
				return await new Promise<never>(() => {});
			},
			notify: (method, params) => harness.notifications.push({ method, params: params as Record<string, unknown> }),
			onNotification: () => () => {},
			onRequest: (method, handler) => {
				handlers.set(method, handler);
				return () => handlers.delete(method);
			},
			onClose: (handler) => {
				close = handler;
				return () => {};
			},
			close: () => close(),
		};
		let emit: (event: unknown) => void = () => {};
		const chat: AcpServerChat = {
			submit: async () => {
				emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "write", args: OUTSIDE_WRITE });
				const pending = registry.invoke({ tool: "write", args: OUTSIDE_WRITE }, { toolCallId: "call-1" });
				if (input.settleElsewhere) {
					await askSent;
					registry.cancelParkedCalls("the turn ended elsewhere");
				}
				const result = await pending;
				harness.verdict = result.kind;
				emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "write", result, isError: false });
			},
			cancel: () => {
				harness.expired = true;
			},
			onEvent: (handler) => {
				emit = handler;
				return () => {
					emit = () => {};
				};
			},
			isStreaming: () => false,
			getSessionId: () => null,
		};
		const served = servePancodeAcpAgent({
			transport,
			chat,
			toolRegistry: registry,
			autonomy: () => "default",
			cwd: process.cwd(),
			permissionTimeoutMs: 120_000,
			workerPermissions: { resolve: () => {} },
		});
		const call = async (method: string, params: unknown) => await handlers.get(method)?.(params);
		await call("initialize", { protocolVersion: 1, clientCapabilities: { _meta: input.clientMeta } });
		const session = (await call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
		try {
			await call("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "go" }] });
		} catch (err) {
			// An expired approval ends the prompt with `permission approval expired`, as it always has.
			strictEqual(input.answer, "timeout", String(err));
		}
		// The settled-elsewhere poll runs on its own timer.
		for (let tries = 0; tries < 40 && !harness.notifications.some((n) => n.method.endsWith("/withdraw")); tries += 1) {
			if (!input.settleElsewhere) break;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		close();
		await served;
		return harness;
	}

	test("a main-session ask that times out is withdrawn by the id it carried, under the negotiated window", async () => {
		const turn = await remoteAsk({
			clientMeta: { "pancode/workerPermissions": { ...WORKER_PERMISSIONS, timeoutMs: 4242 } },
			answer: "timeout",
		});
		const ask = turn.asks[0];
		ok(ask, "the write was asked over session/request_permission");
		strictEqual(ask.timeoutMs, 4242, "the request ran under the client's negotiated window");
		const askMeta = (ask.params._meta as Record<string, { version: number; requestId: string }>)["pancode/permissionAsk"];
		ok(askMeta?.requestId, "the request names an id the client can match");
		strictEqual(askMeta.version, 1);
		const withdrawn = turn.notifications.filter((frame) => frame.method === "_pancode/permission/withdraw");
		deepStrictEqual(
			withdrawn.map((frame) => frame.params),
			[{ sessionId: ask.params.sessionId, requestId: askMeta.requestId }],
		);
		strictEqual(turn.expired, true, "the expiry still ends the turn as before");
	});

	test("a main-session ask settled elsewhere is withdrawn while the client still holds it", async () => {
		const turn = await remoteAsk({
			clientMeta: { "pancode/workerPermissions": WORKER_PERMISSIONS },
			answer: "never",
			settleElsewhere: true,
		});
		const requestId = (turn.asks[0]?.params._meta as Record<string, { requestId: string }>)["pancode/permissionAsk"]
			?.requestId;
		ok(requestId);
		deepStrictEqual(
			turn.notifications.filter((frame) => frame.method === "_pancode/permission/withdraw").map((f) => f.params.requestId),
			[requestId],
		);
		strictEqual(turn.asks[0]?.timeoutMs, 120_000, "without a negotiated window the configured one applies");
	});

	test("a client that did not opt in sees the main-session ask exactly as before", async () => {
		const turn = await remoteAsk({ clientMeta: {}, answer: "timeout" });
		const meta = turn.asks[0]?.params._meta as Record<string, unknown>;
		ok(meta?.["pancode/decision"]);
		strictEqual("pancode/permissionAsk" in meta, false);
		strictEqual(turn.notifications.filter((frame) => frame.method === "_pancode/permission/withdraw").length, 0);
		strictEqual(turn.asks[0]?.timeoutMs, 120_000);
	});

	test("an interview round runs under the window the client negotiated", async () => {
		const handlers = new Map<string, (params: unknown) => unknown>();
		const timeouts: Array<number | undefined> = [];
		let close: () => void = () => {};
		const transport: AcpJsonRpcPeerTransport = {
			closed: false,
			request: async (_method, _params, timeoutMs) => {
				timeouts.push(timeoutMs);
				return { answers: [], cancelled: true } as never;
			},
			notify: () => {},
			onNotification: () => () => {},
			onRequest: (method, handler) => {
				handlers.set(method, handler);
				return () => handlers.delete(method);
			},
			onClose: (handler) => {
				close = handler;
				return () => {};
			},
			close: () => close(),
		};
		const interviews = createAcpInterviewChannel();
		const served = servePancodeAcpAgent({
			transport,
			chat: {
				submit: async () => {},
				cancel: () => {},
				onEvent: () => () => {},
				isStreaming: () => false,
				getSessionId: () => null,
			},
			cwd: process.cwd(),
			permissionTimeoutMs: 120_000,
			interviews,
		});
		const call = async (method: string, params: unknown) => await handlers.get(method)?.(params);
		await call("initialize", {
			protocolVersion: 1,
			clientCapabilities: { _meta: { "pancode/interviews": { ...INTERVIEWS, timeoutMs: 4343 } } },
		});
		await call("session/new", { cwd: process.cwd(), mcpServers: [] });
		await interviews.ask([{ question: "Continue?" }]);
		close();
		await served;
		deepStrictEqual(timeouts, [4343]);
	});

	test("an interview names the option the host recommends in _meta, leaving the question shape unchanged", async () => {
		const sent: Array<Record<string, unknown>> = [];
		const channel = createAcpInterviewChannel();
		channel.attach({
			transport: {
				request: async <T>(_method: string, params?: unknown) => {
					sent.push(params as Record<string, unknown>);
					return { answers: [], cancelled: true } as T;
				},
				notify: () => {},
			},
			sessionId: () => "session-1",
			enabled: () => true,
		});
		await channel.ask([
			// The harness's preselection wins, counted after an empty label is dropped.
			{ question: "Merge?", defaultOption: 2, options: [{ label: "\u0007" }, { label: "Merge" }, { label: "Keep" }] },
			// Else the label that says so, else the first.
			{ question: "Scope?", options: [{ label: "All" }, { label: "Phase 1 (Recommended)" }] },
			{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] },
			{ question: "Anything else?" },
		]);
		deepStrictEqual(sent[0]?._meta, {
			"pancode/interview": { version: 1, operatorOnly: false, recommended: [1, 1, 0, null] },
		});
		deepStrictEqual((sent[0]?.questions as unknown[])[0], {
			question: "Merge?",
			options: [{ label: "Merge" }, { label: "Keep" }],
		});
	});

	test("acp --autonomy default caps the process: yolo is refused, and a write asks over session/request_permission", async () => {
		deepStrictEqual(parseAcpFlags(["--autonomy", "default"]), { autonomyCeiling: "default" });
		strictEqual(typeof parseAcpFlags(["--autonomy", "max"]), "string");
		strictEqual(launchAutonomyRefusal("yolo"), null);
		const refusal = launchAutonomyRefusal("default");
		ok(refusal?.includes("--autonomy default"));

		// What the orchestrator resolves under the cap: its baseline reads yolo from
		// settings and the launch refusal turns it to default (resolveBaselineAutonomy).
		const settingsAutonomy: AutonomyLevel = "yolo";
		const baseline = (): AutonomyLevel =>
			settingsAutonomy === "yolo" && refusal !== null ? "default" : settingsAutonomy;
		let sessionLevel: AutonomyLevel | null = null;
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd: process.cwd() }),
			autonomy: () => sessionLevel ?? baseline(),
		});
		registry.register(writeTool);
		const asks: string[] = [];
		const handlers = new Map<string, (params: unknown) => unknown>();
		let close: () => void = () => {};
		const transport: AcpJsonRpcPeerTransport = {
			closed: false,
			request: async (method) => {
				asks.push(method);
				return { outcome: { outcome: "selected", optionId: "reject-once" } } as never;
			},
			notify: () => {},
			onNotification: () => () => {},
			onRequest: (method, handler) => {
				handlers.set(method, handler);
				return () => handlers.delete(method);
			},
			onClose: (handler) => {
				close = handler;
				return () => {};
			},
			close: () => close(),
		};
		let emit: (event: unknown) => void = () => {};
		const served = servePancodeAcpAgent({
			transport,
			chat: {
				submit: async () => {
					emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "write", args: OUTSIDE_WRITE });
					const result = await registry.invoke({ tool: "write", args: OUTSIDE_WRITE }, { toolCallId: "call-1" });
					emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "write", result, isError: false });
				},
				cancel: () => {},
				onEvent: (handler) => {
					emit = handler;
					return () => {
						emit = () => {};
					};
				},
				isStreaming: () => false,
				getSessionId: () => null,
			},
			toolRegistry: registry,
			cwd: process.cwd(),
			autonomy: baseline,
			yoloRefusal: () => refusal,
			onActiveSessionAutonomyChange: (level) => {
				sessionLevel = level;
			},
		});
		const call = async (method: string, params: unknown) => await handlers.get(method)?.(params);
		await call("initialize", { protocolVersion: 1 });
		const session = (await call("session/new", { cwd: process.cwd(), mcpServers: [] })) as {
			sessionId: string;
			modes: { currentModeId: string };
		};
		strictEqual(session.modes.currentModeId, "default", "the session starts under the cap, not at the settings' yolo");
		await rejects(
			Promise.resolve(call("session/set_mode", { sessionId: session.sessionId, modeId: "yolo" })),
			(err: { detail?: { code?: string } }) => err.detail?.code === "yolo_refused",
		);
		await rejects(
			Promise.resolve(
				call("session/set_config_option", { sessionId: session.sessionId, configId: "autonomy", value: "yolo" }),
			),
			(err: { detail?: { code?: string } }) => err.detail?.code === "yolo_refused",
		);
		await call("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "write it" }] });
		close();
		await served;
		deepStrictEqual(asks, ["session/request_permission"]);
	});
});

describe("acp collectives", () => {
	function sampleCollective(): AcpCollectivesScopedSource {
		return {
			id: "c1",
			ledger: "s1",
			status: "open",
			policy: {
				form: "competitors",
				audience: "slot",
				carry: "none",
				failure: "continue",
				settle: { kind: "winner", confirm: "policy" },
				limits: { workers: 4, writers: 2 },
				origin: "dispatch",
				isolation: "unenforced",
			},
			opened: "2026-11-28T17:00:00.000Z",
			tasks: [
				{
					id: "t1",
					rev: 1,
					state: "running",
					def: {
						title: "Candidate A",
						writes: ["src/secret-path.ts"],
						dependsOn: [],
						brief: "b".repeat(64),
					},
					attempts: ["e2"],
				},
			],
			members: [
				{
					id: "m1",
					join: {
						agent: "worker-a",
						role: "worker",
						run: "run-1",
						host: "local",
						route: { connection: "openai", model: "gpt-5" },
						capabilities: {
							hostFacts: true,
							readBoard: true,
							propose: true,
							peerData: true,
							directive: false,
							abort: true,
						},
					},
					attempts: ["e2"],
					live: true,
				},
			],
			attempts: [
				{
					id: "e2",
					task: "t1",
					rev: 1,
					slot: 1,
					member: "m1",
					run: "run-1",
					joined: true,
					end: {
						entry: "e3",
						run: "run-1",
						outcome: "succeeded",
						settlement: "c".repeat(64),
						preview: "sensitive output snippet",
						evidence: "ev-bundle-1",
					},
				},
			],
			board: {
				claims: [
					{
						id: "e4",
						at: "2026-11-28T17:00:03.000Z",
						author: { principal: "member", member: "m1" },
						scope: ["src/a.ts"],
						intent: "working on a",
						active: true,
					},
				],
				findings: [
					{
						id: "e5",
						at: "2026-11-28T17:00:04.000Z",
						author: { principal: "member", member: "m1" },
						claim: "found a bug",
						path: "src/a.ts",
						line: 12,
					},
				],
				messages: [],
				reviews: [],
				proposals: [],
				submissions: [],
			},
			round: 1,
			barriers: [{ round: 1, present: ["m1"], missing: [] }],
			verdicts: [
				{
					id: "e6",
					task: "t1",
					outcome: "winner",
					winner: "m1",
					cycle: 1,
					decision: "clean diff",
					packet: "d".repeat(64),
					decisions: [],
				},
			],
			directives: [
				{
					id: "e7",
					target: "m1",
					sequence: 1,
					bytes: 42,
					hash: "a".repeat(64),
					status: "applied",
				},
			],
			grants: [
				{
					entry: "e8",
					member: "m1",
					request: "req-1",
					tool: "bash",
					actionClass: "exec",
					state: "authorized",
				},
			],
			stops: [],
			told: false,
			rights: { read: true, collect: true, control: true },
			runLifecycles: {
				"run-1": { phase: "settled", outcome: "completed", view: "done" },
			},
		};
	}

	function sampleDeltaEntries(): LedgerViewEntry[] {
		return [
			{
				v: 1,
				epoch: 1,
				seq: 2,
				id: "e2",
				at: "2026-11-28T17:00:02.000Z",
				collective: "c1",
				author: { principal: "host" },
				aud: "all",
				task: "t1",
				body: {
					kind: "attempt.end",
					member: "m1",
					attempt: "e1",
					run: "run-1",
					outcome: "succeeded",
					preview: "internal preview",
					evidence: "ev-bundle-1",
				},
			},
			{
				v: 1,
				epoch: 1,
				seq: 3,
				id: "e3",
				at: "2026-11-28T17:00:03.000Z",
				collective: "c1",
				author: { principal: "member", member: "m1" },
				aud: "all",
				body: { kind: "finding", claim: "peer board finding" },
			},
			{
				v: 1,
				epoch: 1,
				seq: 4,
				id: "e4",
				at: "2026-11-28T17:00:04.000Z",
				collective: "c1",
				author: { principal: "host" },
				aud: "coord",
				restricted: true,
				body: { kind: "collective.close", outcome: "succeeded", manifest: "e".repeat(64) },
			},
			{
				v: 1,
				epoch: 1,
				seq: 5,
				id: "e5",
				at: "2026-11-28T17:00:05.000Z",
				collective: "c1",
				author: { principal: "host" },
				aud: "coord",
				body: {
					kind: "directive",
					target: "m1",
					sequence: 1,
					bytes: 12,
					hash: "b".repeat(64),
				},
			},
		];
	}

	function harness(options: { surface?: string; withCollectives?: boolean; resync?: boolean } = {}) {
		const requests = new Map<string, (params: unknown) => unknown>();
		const sent: Array<{ method: string; params: unknown }> = [];
		const closeHandlers: Array<() => void> = [];
		let closed = false;
		const transport: AcpJsonRpcPeerTransport = {
			get closed() {
				return closed;
			},
			request: async () => ({}) as never,
			notify: (method, params) => {
				sent.push({ method, params });
			},
			onRequest: (method, handler) => {
				requests.set(method, handler);
				return () => requests.delete(method);
			},
			onNotification: () => () => {},
			onClose: (handler) => {
				closeHandlers.push(handler);
				return () => {};
			},
			close: () => {
				closed = true;
				for (const h of closeHandlers) h();
			},
		};

		const listeners = new Set<(signal: AcpCollectivesSignal) => void>();
		const scopesSeen: AcpCollectivesViewScope[] = [];
		let unsubscribed = 0;

		const collectives: AcpCollectivesProvider | undefined =
			options.withCollectives === false
				? undefined
				: {
						resolveScope: (sessionId, reader) => ({ ledger: sessionId, reader }),
						service: {
							snapshot: (scope): AcpCollectivesSnapshotSource => {
								scopesSeen.push(scope);
								return {
									ledger: scope.ledger,
									cursor: { ledger: scope.ledger, epoch: 1, seq: 7 },
									collectives: [sampleCollective()],
									damage: { [scope.ledger]: "hash chain break at /var/state/agentives/s1/0.seg seq 4" },
								};
							},
							deltas: (scope, _from, _maxBytes): AcpCollectivesDeltasSource => {
								scopesSeen.push(scope);
								if (options.resync) {
									return { resync: true, ledger: scope.ledger, reason: "epoch changed" };
								}
								return {
									resync: false,
									ledger: scope.ledger,
									cursor: { ledger: scope.ledger, epoch: 1, seq: 5 },
									entries: sampleDeltaEntries(),
									more: false,
								};
							},
							subscribe: (scope, listener) => {
								scopesSeen.push(scope);
								listeners.add(listener);
								return () => {
									if (listeners.delete(listener)) unsubscribed += 1;
								};
							},
						},
					};

		const chat: AcpServerChat = {
			submit: async () => {},
			cancel: () => {},
			onEvent: () => () => {},
			isStreaming: () => false,
			getSessionId: () => "s1",
		};

		const done = servePancodeAcpAgent({
			transport,
			chat,
			cwd: process.cwd(),
			...(collectives ? { collectives } : {}),
		});

		const call = async (method: string, params: unknown): Promise<unknown> => {
			const handler = requests.get(method);
			if (!handler) throw new Error(`missing handler: ${method}`);
			return await handler(params);
		};

		return {
			sent,
			listeners,
			scopesSeen,
			unsubscribed: () => unsubscribed,
			call,
			close: () => transport.close(),
			done,
			initialize: () =>
				call("initialize", {
					protocolVersion: 1,
					clientCapabilities: {},
					clientInfo: {
						name: options.surface === "gui" ? "pancode-gui" : "external-acp-client",
						version: "1.0.0",
					},
				}),
			newSession: async (): Promise<string> => {
				const res = (await call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
				return res.sessionId;
			},
		};
	}

	describe("ACP collectives read-only view contract (V3)", () => {
		it("advertises pancode/collectives capability only when a collectives provider is wired", async () => {
			const wired = harness({ surface: "gui", withCollectives: true });
			const initWired = (await wired.initialize()) as {
				agentCapabilities?: { _meta?: Record<string, unknown> };
			};
			const cap = initWired.agentCapabilities?._meta?.[ACP_COLLECTIVES_META_KEY];
			ok(Value.Check(AcpCollectivesCapability, cap));
			strictEqual(cap.version, 1);
			strictEqual(cap.snapshot, ACP_COLLECTIVES_SNAPSHOT_METHOD);
			strictEqual(cap.deltas, ACP_COLLECTIVES_DELTAS_METHOD);
			strictEqual(cap.follow, ACP_COLLECTIVES_FOLLOW_METHOD);
			strictEqual(cap.notification, ACP_COLLECTIVES_UPDATE_NOTIFICATION);
			wired.close();
			await wired.done;

			const unwired = harness({ surface: "gui", withCollectives: false });
			const initUnwired = (await unwired.initialize()) as {
				agentCapabilities?: { _meta?: Record<string, unknown> };
			};
			strictEqual(initUnwired.agentCapabilities?._meta?.[ACP_COLLECTIVES_META_KEY], undefined);
			unwired.close();
			await unwired.done;
		});

		it("returns full operator view for the trusted GUI surface", async () => {
			const h = harness({ surface: "gui" });
			await h.initialize();
			const sessionId = await h.newSession();

			const snap = await h.call(ACP_COLLECTIVES_SNAPSHOT_METHOD, { sessionId });
			ok(Value.Check(AcpCollectivesSnapshot, snap));
			strictEqual(snap.audience, "operator");
			strictEqual(snap.collectives.length, 1);
			const c = snap.collectives[0];
			ok(c);
			deepStrictEqual(c.rights, { read: true, collect: true, control: true });
			strictEqual(c.board.claims.length, 1);
			strictEqual(c.board.findings.length, 1);
			strictEqual(c.verdicts.length, 1);
			strictEqual(c.directives.length, 1);
			strictEqual(c.grants.length, 1);
			deepStrictEqual(c.tasks[0]?.def.writes, ["src/secret-path.ts"]);
			strictEqual(c.attempts[0]?.end?.preview, "sensitive output snippet");
			strictEqual(c.runLifecycles?.["run-1"]?.terminal, true);
			ok(snap.damage?.[sessionId]?.includes("hash chain break"));

			const deltas = await h.call(ACP_COLLECTIVES_DELTAS_METHOD, {
				sessionId,
				cursor: { ledger: sessionId, epoch: 1, seq: 1 },
			});
			ok(Value.Check(AcpCollectivesDeltas, deltas));
			strictEqual(deltas.resync, false);
			strictEqual(deltas.entries.length, 4);

			h.close();
			await h.done;
		});

		it("enforces narrower read-only acp-client projection and redaction for non-GUI ACP clients", async () => {
			const h = harness({ surface: "acp" });
			await h.initialize();
			const sessionId = await h.newSession();

			const snap = await h.call(ACP_COLLECTIVES_SNAPSHOT_METHOD, { sessionId });
			ok(Value.Check(AcpCollectivesSnapshot, snap));
			strictEqual(snap.audience, "acp-client");
			const c = snap.collectives[0];
			ok(c);
			deepStrictEqual(c.rights, { read: true, collect: false, control: false });
			strictEqual(c.board.claims.length, 0);
			strictEqual(c.board.findings.length, 0);
			strictEqual(c.verdicts.length, 0);
			strictEqual(c.directives.length, 0);
			strictEqual(c.grants.length, 0);
			deepStrictEqual(c.tasks[0]?.def.writes, []);
			strictEqual(c.attempts[0]?.end?.preview, undefined);
			strictEqual(c.attempts[0]?.end?.evidence, undefined);
			strictEqual(snap.damage?.[sessionId], "ledger damaged");
			// Flow reader passed to V1 denies restricted flows for external ACP clients.
			strictEqual(h.scopesSeen[0]?.reader.flowAdmits?.("restricted" as never), false);

			const deltas = await h.call(ACP_COLLECTIVES_DELTAS_METHOD, {
				sessionId,
				cursor: { ledger: sessionId, epoch: 1, seq: 1 },
			});
			ok(Value.Check(AcpCollectivesDeltas, deltas));
			strictEqual(deltas.resync, false);
			// Only structural non-restricted entries survive: attempt.end (with preview & evidence stripped).
			strictEqual(deltas.entries.length, 1);
			const deltaBody = deltas.entries[0]?.body as Record<string, unknown> | undefined;
			strictEqual(deltaBody?.kind, "attempt.end");
			strictEqual(deltaBody?.preview, undefined);
			strictEqual(deltaBody?.evidence, undefined);

			h.close();
			await h.done;
		});

		it("returns explicit resync pages from deltas when V1 reports epoch or barrier resync", async () => {
			const h = harness({ surface: "gui", resync: true });
			await h.initialize();
			const sessionId = await h.newSession();

			const deltas = await h.call(ACP_COLLECTIVES_DELTAS_METHOD, {
				sessionId,
				cursor: { ledger: sessionId, epoch: 0, seq: 5 },
			});
			ok(Value.Check(AcpCollectivesDeltas, deltas));
			strictEqual(deltas.resync, true);
			strictEqual(deltas.reason, "epoch changed");

			h.close();
			await h.done;
		});

		it("follows live ledger signals, pushes _pancode/collectives/updated, and unsubscribes on unfollow or close", async () => {
			const h = harness({ surface: "gui" });
			await h.initialize();
			const sessionId = await h.newSession();

			const on = await h.call(ACP_COLLECTIVES_FOLLOW_METHOD, { sessionId, follow: true });
			ok(Value.Check(AcpCollectivesFollowResult, on));
			strictEqual(on.following, true);
			strictEqual(h.listeners.size, 1);

			for (const listener of h.listeners) listener({ ledger: sessionId, seq: 9 });
			const notices = h.sent.filter((frame) => frame.method === ACP_COLLECTIVES_UPDATE_NOTIFICATION);
			strictEqual(notices.length, 1);
			ok(Value.Check(AcpCollectivesUpdateNotification, notices[0]?.params));
			strictEqual(notices[0].params.sessionId, sessionId);
			strictEqual(notices[0].params.ledger, sessionId);
			strictEqual(notices[0].params.seq, 9);

			const off = await h.call(ACP_COLLECTIVES_FOLLOW_METHOD, { sessionId, follow: false });
			ok(Value.Check(AcpCollectivesFollowResult, off));
			strictEqual(off.following, false);
			strictEqual(h.unsubscribed(), 1);
			strictEqual(h.listeners.size, 0);

			// Re-follow and verify transport close disposes the subscription automatically.
			await h.call(ACP_COLLECTIVES_FOLLOW_METHOD, { sessionId, follow: true });
			strictEqual(h.listeners.size, 1);
			h.close();
			await h.done;
			strictEqual(h.unsubscribed(), 2);
			strictEqual(h.listeners.size, 0);
		});

		it("advertises pancode/collectives on the deferred CLI ACP initialize handshake", async () => {
			const child = spawn(process.execPath, ["--import", "tsx", "src/cli/index.ts", "acp"], {
				cwd: process.cwd(),
				stdio: ["pipe", "pipe", "pipe"],
			});
			try {
				const rl = createInterface({ input: child.stdout });
				const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("deferred ACP initialize timed out")), 10_000);
					rl.once("line", (line) => {
						clearTimeout(timer);
						resolve(JSON.parse(line) as Record<string, unknown>);
					});
					child.once("exit", (code) => {
						clearTimeout(timer);
						reject(new Error(`ACP exited before initialize reply (code ${String(code)})`));
					});
				});
				child.stdin.write(
					`${JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: 1,
							clientCapabilities: {},
							clientInfo: { name: "pancode-gui", version: "1.0.0" },
						},
					})}\n`,
				);
				const response = await reply;
				const result = response.result as { agentCapabilities?: { _meta?: Record<string, unknown> } };
				const cap = result?.agentCapabilities?._meta?.[ACP_COLLECTIVES_META_KEY];
				ok(
					Value.Check(AcpCollectivesCapability, cap),
					"deferred pancode acp initialize must advertise pancode/collectives",
				);
				strictEqual(cap.snapshot, ACP_COLLECTIVES_SNAPSHOT_METHOD);
				strictEqual(cap.deltas, ACP_COLLECTIVES_DELTAS_METHOD);
				strictEqual(cap.follow, ACP_COLLECTIVES_FOLLOW_METHOD);
				strictEqual(cap.notification, ACP_COLLECTIVES_UPDATE_NOTIFICATION);
				child.stdin.end();
			} finally {
				child.kill("SIGTERM");
			}
		});

		it("bridges hostLedger appends to bus ledger.appended and wakes collectives followers immediately", async () => {
			const root = mkdtempSync(path.join(tmpdir(), "pancode-acp-col-wake-"));
			const ledgerId = "sess-live-wake";
			const bus = createTelemetryHub();
			const stopBridge = onHostLedgerAppend((ledger, seq) => {
				bus.emit("ledger.appended", { ledger, seq });
			});
			let openLedger: Awaited<ReturnType<typeof hostLedger>> | undefined;
			try {
				const service = createCollectivesViewService({
					root,
					hub: bus,
					liveSource: (id) => (id === ledgerId ? openLedger?.source : undefined),
				});
				const received: Array<{ ledger: string; seq: number }> = [];
				const unsub = service.subscribe(
					{ ledger: ledgerId, reader: { role: "coord" } },
					(signal) => received.push(signal),
					{
						coalesceMs: 0,
					},
				);
				try {
					openLedger = await hostLedger(ledgerId, root);
					openLedger.record({
						collective: "c1",
						body: {
							kind: "collective.open",
							form: "peers",
							audience: "all",
							carry: "none",
							failure: "continue",
							settle: { kind: "all" },
							limits: { workers: 2, writers: 2 },
							origin: "test-wake",
							isolation: "unenforced",
						},
					});
					// Wait one microtask turn for AgentLedger.onAppend -> onHostLedgerAppend -> bus -> subscribe.
					await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
					strictEqual(received.length, 1);
					deepStrictEqual(received[0], { ledger: ledgerId, seq: 1 });
					// liveSource must reflect the in-memory entry immediately without waiting for disk flush.
					const snap = service.snapshot({ ledger: ledgerId, reader: { role: "coord" } });
					strictEqual(snap.collectives.length, 1);
					strictEqual(snap.collectives[0]?.id, "c1");
					openLedger.record({
						collective: "c1",
						body: { kind: "collective.close", outcome: "canceled", manifest: "0".repeat(64) },
					});
				} finally {
					unsub();
				}
			} finally {
				stopBridge();
				await releaseHostLedger(ledgerId, root);
				rmSync(root, { recursive: true, force: true });
			}
		});
	});
});

describe("acp readouts", () => {
	type AdmissionListener = (event: { toolCallId: string; state: "judging" | "admitted" }) => void;

	interface Turn {
		emit(event: unknown): void;
		/** Sets the injected clock the throttle measures against. */
		at(ms: number): void;
		admission(event: Parameters<AdmissionListener>[0]): void;
		/** Readouts frames sent so far. */
		frames(): AcpReadoutsFrame[];
	}

	const TICK = () => new Promise<void>((resolve) => setImmediate(resolve));

	/** A served agent the test plays the client to: handlers are called directly and every notification is kept. */
	function harness(input: { optIn: boolean }) {
		const requests = new Map<string, (params: unknown) => unknown>();
		const sent: Array<{ method: string; params: unknown }> = [];
		let close: () => void = () => {};
		const transport: AcpJsonRpcPeerTransport = {
			closed: false,
			request: async () => ({}) as never,
			notify: (method, params) => {
				sent.push({ method, params });
			},
			onRequest: (method, handler) => {
				requests.set(method, handler);
				return () => requests.delete(method);
			},
			onNotification: () => () => {},
			onClose: (handler) => {
				close = handler;
				return () => {};
			},
			close: () => close(),
		};
		let clock = 0;
		let script: (turn: Turn) => void = () => {};
		let admission: AdmissionListener = () => {};
		const handlers = new Set<(event: unknown) => void>();
		const state = {
			posture: { confinement: "contained", osSandbox: true } as AcpAutonomyPosture,
			status: null as AutonomyStatus | null,
			skills: [] as string[],
		};
		const frames = (): AcpReadoutsFrame[] =>
			sent.filter((entry) => entry.method === ACP_READOUTS_NOTIFICATION).map((entry) => entry.params as AcpReadoutsFrame);
		const chat: AcpServerChat = {
			submit: async () => {
				script({
					emit: (event) => {
						for (const handler of [...handlers]) handler(event);
					},
					at: (ms) => {
						clock = ms;
					},
					admission: (event) => admission(event),
					frames,
				});
			},
			cancel: () => {},
			onEvent: (handler) => {
				handlers.add(handler);
				return () => handlers.delete(handler);
			},
			isStreaming: () => false,
			getSessionId: () => null,
			autonomyStatus: () => state.status,
			activeSkillSurface: () => state.skills,
		};
		const done = servePancodeAcpAgent({
			transport,
			chat,
			cwd: process.cwd(),
			now: () => clock,
			autonomyPosture: () => state.posture,
			toolRegistry: {
				onPermissionRequired: () => () => {},
				onAdmissionReview: (listener: AdmissionListener) => {
					admission = listener;
					return () => {
						admission = () => {};
					};
				},
				cancelParkedCalls: () => {},
			} as never,
		});
		const call = async (method: string, params: unknown): Promise<unknown> => {
			const handler = requests.get(method);
			if (!handler) throw new Error(`missing handler: ${method}`);
			return await handler(params);
		};
		return {
			sent,
			state,
			frames,
			call,
			initialize: () =>
				call("initialize", {
					protocolVersion: 1,
					...(input.optIn ? { clientCapabilities: { _meta: { "pancode/readouts": { version: 1 } } } } : {}),
				}) as Promise<{ agentCapabilities: { _meta: Record<string, unknown> } }>,
			open: async (): Promise<string> => {
				const opened = (await call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
				await TICK();
				return opened.sessionId;
			},
			prompt: async (sessionId: string, turn: (turn: Turn) => void) => {
				script = turn;
				return await call("session/prompt", { sessionId, prompt: [{ type: "text", text: "go" }] });
			},
			stop: async () => {
				close();
				strictEqual(await done, 0);
			},
		};
	}

	function delta(text: string): Record<string, unknown> {
		return {
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: {
				type: "text_delta",
				delta: text.slice(-1),
				partial: { role: "assistant", content: [{ type: "text", text }] },
			},
		};
	}

	const AGENT_START = { type: "agent_start" };
	const MESSAGE_START = { type: "message_start", message: { role: "assistant" } };
	const TOOL_START = { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls" } };
	const TOOL_END = {
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "bash",
		result: { output: "ok" },
		isError: false,
	};
	const WAITING = {
		type: "retry_status",
		status: { phase: "waiting", seconds: 4, attempt: 1, maxAttempts: 3, errorMessage: "HTTP 503 secret body" },
	};
	const RECOVERED = { type: "retry_status", status: { phase: "recovered", attempt: 1, maxAttempts: 3 } };

	function assertWellFormed(frames: AcpReadoutsFrame[]): void {
		for (const frame of frames) ok(Value.Check(AcpReadoutsNotification, frame), JSON.stringify(frame));
		for (let i = 1; i < frames.length; i += 1) {
			const previous = frames[i - 1];
			const current = frames[i];
			ok(previous !== undefined && current !== undefined);
			strictEqual(current.sequence, previous.sequence + 1);
			if (current.sessionId === previous.sessionId)
				ok(JSON.stringify(current.readouts) !== JSON.stringify(previous.readouts), "two identical frames in a row");
		}
	}

	describe("contracts/acp pushes live readouts and judge admission to a client that opted in", () => {
		it("advertises the readouts capability", async () => {
			const agent = harness({ optIn: false });
			const init = await agent.initialize();
			deepStrictEqual(init.agentCapabilities._meta["pancode/readouts"], {
				version: 1,
				notification: "_pancode/session/readouts",
				minIntervalMs: 250,
				admission: "pancode/admission",
			});
			await agent.stop();
		});

		it("sends nothing new to a client that did not opt in", async () => {
			const agent = harness({ optIn: false });
			await agent.initialize();
			const sessionId = await agent.open();
			await agent.call("session/set_mode", { sessionId, modeId: "yolo" });
			await agent.prompt(sessionId, (turn) => {
				turn.emit(AGENT_START);
				turn.emit(MESSAGE_START);
				turn.emit(WAITING);
				turn.emit(TOOL_START);
				turn.admission({ toolCallId: "call-1", state: "judging" });
				turn.admission({ toolCallId: "call-1", state: "admitted" });
				turn.emit(TOOL_END);
				turn.emit({ type: "agent_end" });
			});
			await TICK();
			strictEqual(agent.frames().length, 0);
			ok(!JSON.stringify(agent.sent).includes(ACP_ADMISSION_META_KEY));
			await agent.stop();
		});

		it("opens a session with one frame, null autonomy outside yolo, and names the armed skills", async () => {
			const agent = harness({ optIn: true });
			agent.state.skills = ["review", "tdd"];
			await agent.initialize();
			const sessionId = await agent.open();
			const frames = agent.frames();
			strictEqual(frames.length, 1);
			assertWellFormed(frames);
			strictEqual(frames[0]?.sessionId, sessionId);
			strictEqual(frames[0]?.readouts.autonomy, null);
			strictEqual(frames[0]?.readouts.throughput, null);
			strictEqual(frames[0]?.readouts.retry, null);
			deepStrictEqual(frames[0]?.readouts.skills, { names: ["review", "tdd"], display: "skill review, tdd" });
			agent.state.skills = [];
			await agent.call("session/set_mode", { sessionId, modeId: "yolo" });
			strictEqual(agent.frames().at(-1)?.readouts.skills, null);
			assertWellFormed(agent.frames());
			await agent.stop();
		});

		it("labels the yolo posture after each mode change", async () => {
			const agent = harness({ optIn: true });
			await agent.initialize();
			const sessionId = await agent.open();
			const cases: Array<[AcpAutonomyPosture, string, string]> = [
				[{ confinement: "contained", osSandbox: true }, "YOLO · contained", "warning"],
				[{ confinement: "contained", osSandbox: false }, "YOLO · contained (no OS sandbox)", "warning"],
				[{ confinement: "unconfined", osSandbox: true }, "YOLO · UNCONFINED", "error"],
			];
			for (const [posture, label, tone] of cases) {
				agent.state.posture = posture;
				await agent.call("session/set_mode", { sessionId, modeId: "yolo" });
				const autonomy = agent.frames().at(-1)?.readouts.autonomy;
				strictEqual(autonomy?.label, label);
				strictEqual(autonomy?.tone, tone);
				strictEqual(autonomy?.confinement, posture.confinement);
				strictEqual(autonomy?.osSandbox, posture.osSandbox);
				await agent.call("session/set_mode", { sessionId, modeId: "default" });
				strictEqual(agent.frames().at(-1)?.readouts.autonomy, null);
			}
			assertWellFormed(agent.frames());
			await agent.stop();
		});

		it("carries the yolo window while it runs and the pause once it halts", async () => {
			const agent = harness({ optIn: true });
			await agent.initialize();
			const sessionId = await agent.open();
			await agent.call("session/set_mode", { sessionId, modeId: "yolo" });
			const usage = { toolCalls: 412, activeMs: 38 * 60_000, tokens: 1_900_000 };
			agent.state.status = {
				usage,
				caps: { toolCalls: 600, minutes: 120, tokens: 5_000_000 },
				halted: null,
				osSandbox: true,
			};
			let running: AcpReadoutsFrame | undefined;
			await agent.prompt(sessionId, (turn) => {
				turn.emit(AGENT_START);
				running = turn.frames().at(-1);
				const status = agent.state.status;
				ok(status !== null);
				agent.state.status = {
					...status,
					halted: { kind: "calls", limit: 600, detail: "the run reached 600 tool calls.", usage },
				};
				turn.emit({ type: "agent_end" });
			});
			const window = running?.readouts.autonomy?.window;
			strictEqual(window?.display, "412/600 calls · 38/120 min · 1.9M/5.0M tok");
			strictEqual(window?.halted, false);
			const halted = agent.frames().at(-1)?.readouts.autonomy?.window;
			strictEqual(halted?.halted, true);
			ok(halted?.haltDetail?.startsWith("YOLO paused:"), halted?.haltDetail);
			assertWellFormed(agent.frames());
			await agent.stop();
		});

		it("throttles a rate-only change to the interval and sends a stop in the flow at once", async () => {
			const agent = harness({ optIn: true });
			await agent.initialize();
			const sessionId = await agent.open();
			const counts: number[] = [];
			await agent.prompt(sessionId, (turn) => {
				// No rate reads until 500 ms of generation, so the 100/300/310 ms steps start there.
				turn.at(0);
				turn.emit(AGENT_START);
				turn.emit(MESSAGE_START);
				turn.emit(delta("x".repeat(40)));
				const before = turn.frames().length;
				turn.at(600);
				turn.emit(delta("x".repeat(400)));
				turn.at(700);
				turn.emit(delta("x".repeat(440)));
				counts.push(turn.frames().length - before);
				turn.at(900);
				turn.emit(delta("x".repeat(800)));
				counts.push(turn.frames().length - before);
				turn.at(910);
				turn.emit(TOOL_START);
				counts.push(turn.frames().length - before);
				turn.emit(TOOL_END);
				turn.emit({ type: "agent_end" });
			});
			deepStrictEqual(counts, [1, 2, 3]);
			const rates = agent
				.frames()
				.map((frame) => frame.readouts.throughput)
				.filter((throughput) => throughput !== null);
			strictEqual(rates[0]?.flowing, true);
			strictEqual(rates[1]?.flowing, true);
			strictEqual(rates[2]?.flowing, false);
			ok(rates[2]?.display.startsWith("last "), rates[2]?.display);
			assertWellFormed(agent.frames());
			await agent.stop();
		});

		it("closes the turn with a frame after its last update and before the response, with no rate or retry", async () => {
			const agent = harness({ optIn: true });
			await agent.initialize();
			const sessionId = await agent.open();
			await agent.prompt(sessionId, (turn) => {
				turn.emit(AGENT_START);
				turn.emit(MESSAGE_START);
				turn.at(0);
				turn.emit(delta("x".repeat(40)));
				turn.at(800);
				turn.emit(delta("x".repeat(800)));
				turn.emit(WAITING);
				turn.emit({ type: "agent_end" });
			});
			// The handler resolving is the response: everything it sent precedes it.
			const sentAtResponse = agent.sent.length;
			const methods = agent.sent.map((entry) => entry.method);
			const lastUpdate = methods.lastIndexOf("session/update");
			const lastFrame = methods.lastIndexOf(ACP_READOUTS_NOTIFICATION);
			ok(lastFrame > lastUpdate, "the closing frame follows the turn's last update");
			ok(lastFrame < sentAtResponse, "the closing frame precedes the response");
			const closing = agent.sent[lastFrame]?.params as AcpReadoutsFrame;
			strictEqual(closing.readouts.throughput, null);
			strictEqual(closing.readouts.retry, null);
			assertWellFormed(agent.frames());
			await agent.stop();
		});

		it("shows a provider retry in the terminal's words and never its error text", async () => {
			const agent = harness({ optIn: true });
			await agent.initialize();
			const sessionId = await agent.open();
			let waiting: AcpReadoutsFrame | undefined;
			let recovered: AcpReadoutsFrame | undefined;
			await agent.prompt(sessionId, (turn) => {
				turn.emit(AGENT_START);
				turn.emit(WAITING);
				waiting = turn.frames().at(-1);
				turn.emit(RECOVERED);
				recovered = turn.frames().at(-1);
				turn.emit({ type: "agent_end" });
			});
			deepStrictEqual(waiting?.readouts.retry, {
				phase: "waiting",
				active: true,
				display: "provider retry 1/3 in 4s",
			});
			ok(!JSON.stringify(waiting).includes("secret"));
			strictEqual(recovered?.readouts.retry?.phase, "recovered");
			strictEqual(recovered?.readouts.retry?.active, false);
			ok(!JSON.stringify(agent.frames()).includes("secret"));
			assertWellFormed(agent.frames());
			await agent.stop();
		});

		it("marks a call the judge holds on its open row, and nothing for a call the client never saw", async () => {
			const agent = harness({ optIn: true });
			await agent.initialize();
			const sessionId = await agent.open();
			await agent.prompt(sessionId, (turn) => {
				turn.emit(AGENT_START);
				turn.emit(TOOL_START);
				turn.admission({ toolCallId: "call-1", state: "judging" });
				turn.admission({ toolCallId: "call-1", state: "admitted" });
				turn.admission({ toolCallId: "never-drawn", state: "judging" });
				turn.emit(TOOL_END);
				turn.emit({ type: "agent_end" });
			});
			const updates = agent.sent
				.filter((entry) => entry.method === "session/update")
				.map((entry) => (entry.params as { update: Record<string, unknown> }).update);
			const drawn = updates.find((update) => update.sessionUpdate === "tool_call");
			ok(drawn !== undefined);
			const admissions = updates.filter(
				(update) => (update._meta as Record<string, unknown> | undefined)?.[ACP_ADMISSION_META_KEY] !== undefined,
			);
			strictEqual(admissions.length, 2);
			for (const update of admissions) {
				strictEqual(update.sessionUpdate, "tool_call_update");
				strictEqual(update.toolCallId, drawn.toolCallId);
			}
			// The judge's review still awaits approval; its allow lets the call run.
			deepStrictEqual(
				admissions.map((update) => update.status),
				["pending", "in_progress"],
			);
			deepStrictEqual((admissions[0]?._meta as Record<string, unknown>)[ACP_ADMISSION_META_KEY], {
				version: 1,
				state: "judging",
				display: "waiting for the safety judge",
			});
			deepStrictEqual((admissions[1]?._meta as Record<string, unknown>)[ACP_ADMISSION_META_KEY], {
				version: 1,
				state: "admitted",
			});
			await agent.stop();
		});

		it("resets live rate, retry state, and session cache on session/close so a new session starts clean (259)", async () => {
			const agent = harness({ optIn: true });
			await agent.initialize();
			const first = await agent.open();
			// Stream deltas without emitting agent_end, leaving live/flowing/timing active when the session closes.
			await agent.prompt(first, (turn) => {
				turn.at(0);
				turn.emit(AGENT_START);
				turn.emit(MESSAGE_START);
				turn.emit(delta("x".repeat(40)));
				turn.at(600);
				turn.emit(delta("x".repeat(400)));
			});
			await agent.call("session/close", { sessionId: first });
			const beforeSecond = agent.frames().length;
			const second = await agent.open();
			const secondFrames = agent.frames().slice(beforeSecond);
			strictEqual(secondFrames.length, 1);
			strictEqual(secondFrames[0]?.sessionId, second);
			strictEqual(secondFrames[0]?.readouts.throughput, null, "stale throughput must not leak into new session");
			strictEqual(secondFrames[0]?.readouts.retry, null, "stale retry must not leak into new session");
			await agent.stop();
		});
	});
});

describe("acp v1 basics", () => {
	function server(options: { startupHints?: () => ReadonlyArray<StartupHint> } = {}) {
		const requests = new Map<string, (params: unknown) => unknown>();
		const notifications = new Map<string, (params: unknown) => void>();
		let close: () => void = () => {};
		let submitted = "";
		const sent: Array<{ method: string; params: unknown }> = [];
		const transport: AcpJsonRpcPeerTransport = {
			closed: false,
			request: async () => ({}) as never,
			notify: (method, params) => {
				sent.push({ method, params });
			},
			onRequest: (method, handler) => {
				requests.set(method, handler);
				return () => requests.delete(method);
			},
			onNotification: (method, handler) => {
				notifications.set(method, handler);
				return () => notifications.delete(method);
			},
			onClose: (handler) => {
				close = handler;
				return () => {};
			},
			close: () => close(),
		};
		const done = servePancodeAcpAgent({
			transport,
			chat: {
				submit: async (text) => {
					submitted = text;
				},
				cancel: () => {},
				onEvent: () => () => {},
				isStreaming: () => false,
				getSessionId: () => null,
			},
			...options,
		});
		return {
			requests,
			notifications,
			sent,
			get submitted() {
				return submitted;
			},
			call: async (method: string, params: unknown) => {
				const handler = requests.get(method);
				if (!handler) throw new Error(`missing handler: ${method}`);
				return await handler(params);
			},
			stop: async () => {
				close();
				await done;
			},
		};
	}

	test("ACP v1 negotiates the supported version and terminal auth only with client support", async () => {
		// The ACP registry's validator and older clients announce it as `_meta["terminal-auth"]` (#418).
		for (const [terminal, clientCapabilities] of [
			[false, { auth: { terminal: false } }],
			[true, { auth: { terminal: true } }],
			[true, { _meta: { "terminal-auth": true } }],
		] as const) {
			const peer = server();
			try {
				const response = (await peer.call("initialize", {
					protocolVersion: 42,
					clientCapabilities,
					_meta: { fixture: true },
				})) as {
					protocolVersion: number;
					authMethods: Array<{ args?: string[] }>;
					agentCapabilities: { sessionCapabilities: { close?: object }; auth?: { logout?: object } };
				};
				strictEqual(response.protocolVersion, 1);
				deepStrictEqual(
					response.authMethods.map((method) => method.args),
					terminal ? [["auth", "login"]] : [],
				);
				strictEqual(response.agentCapabilities.sessionCapabilities.close !== undefined, true);
				// Terminal auth cannot be passed to authenticate, so a logout could never be undone: none is offered.
				strictEqual(response.agentCapabilities.auth?.logout, undefined);
				await rejects(peer.call("authenticate", { methodId: "unknown", _meta: {} }), (error: unknown) => {
					strictEqual((error as AcpRequestError).rpcCode, -32602);
					return true;
				});
				strictEqual(peer.requests.has("logout"), false);
			} finally {
				await peer.stop();
			}
		}
	});

	test("ACP accepts metadata and resource links, and registers only prefixed extensions", async () => {
		const peer = server();
		try {
			await peer.call("initialize", { protocolVersion: 1 });
			await rejects(peer.call("_pancode/settings/get_safe", { _meta: {} }), (error: unknown) => {
				strictEqual((error as AcpRequestError).rpcCode, -32601);
				return true;
			});
			strictEqual(peer.requests.has("_pancode/settings/get_safe"), true);
			strictEqual(peer.requests.has("pancode/settings/get_safe"), false);
			for (const method of peer.requests.keys()) {
				if (!method.startsWith("session/") && !["initialize", "authenticate"].includes(method)) {
					strictEqual(method.startsWith("_pancode/"), true, method);
				}
			}
			await rejects(peer.call("session/new", { cwd: "relative", mcpServers: [] }), (error: unknown) => {
				strictEqual((error as AcpRequestError).rpcCode, -32602);
				return true;
			});
			await rejects(peer.call("session/close", { sessionId: "missing" }), (error: unknown) => {
				strictEqual((error as AcpRequestError).rpcCode, -32002);
				return true;
			});
			const opened = (await peer.call("session/new", { cwd: process.cwd(), mcpServers: [], _meta: {} })) as {
				sessionId: string;
			};
			await rejects(peer.call("session/new", { cwd: process.cwd(), mcpServers: [] }), (error: unknown) => {
				strictEqual((error as AcpRequestError).rpcCode, -32010);
				strictEqual((error as AcpRequestError).detail.code, "session_limit");
				return true;
			});
			await peer.call("session/prompt", {
				sessionId: opened.sessionId,
				prompt: [
					{ type: "text", text: "Inspect" },
					{ type: "resource_link", name: "guide", uri: "file:///repo/guide.md" },
				],
				_meta: {},
			});
			strictEqual(peer.submitted.includes("file:///repo/guide.md"), true);
			peer.notifications.get("session/cancel")?.({ sessionId: opened.sessionId, _meta: {} });
		} finally {
			await peer.stop();
		}
	});

	test("ACP transport reports unclassified handler failures as internal errors", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		const transport = createStdioServerTransport({ input, output });
		try {
			transport.onRequest("explode", () => {
				throw new Error("private failure detail");
			});
			const response = once(output, "data");
			input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "explode", params: {} })}\n`);
			const [chunk] = await response;
			const frame = JSON.parse(String(chunk)) as { error: { code: number; message: string } };
			strictEqual(frame.error.code, -32603);
			strictEqual(frame.error.message, "internal error");
		} finally {
			transport.close();
			input.destroy();
			output.destroy();
		}
	});

	test("ACP counts a client as attended only when it advertises interviews at initialize", () => {
		const features = {
			session: true,
			loadSession: false,
			settings: false,
			providers: false,
			steer: false,
			dispatch: false,
			toolRegistry: false,
			bus: false,
			interviews: true,
			workerPermissions: true,
		};
		const request = "_pancode/interview/request";
		const initialize = (meta: Record<string, unknown> | undefined) => {
			const handshake = createAcpHandshake(features);
			const response = handshake.initialize({
				protocolVersion: 1,
				...(meta !== undefined ? { clientCapabilities: { _meta: meta } } : {}),
			});
			return {
				handshake,
				announced: (response.agentCapabilities?._meta as Record<string, unknown> | undefined)?.["pancode/interviews"],
			};
		};
		const plain = initialize(undefined);
		strictEqual(plain.handshake.interviewsEnabled, false);
		strictEqual(plain.handshake.workerPermissionsEnabled, false);
		strictEqual(plain.announced, undefined);
		const attended = initialize({
			"pancode/interviews": { version: 1, request },
			"pancode/workerPermissions": { version: 1, withdraw: "_pancode/permission/withdraw" },
		});
		strictEqual(attended.handshake.interviewsEnabled, true);
		strictEqual(attended.handshake.workerPermissionsEnabled, true);
		deepStrictEqual(attended.announced, { version: 1, request, cancel: "_pancode/interview/cancel" });
		// A client that cannot take a withdrawn ask would be left holding a stale card, so it is not asked.
		strictEqual(initialize({ "pancode/workerPermissions": { version: 1 } }).handshake.workerPermissionsEnabled, false);
		// A client naming a request method this host does not speak is not attended.
		strictEqual(
			initialize({ "pancode/interviews": { version: 1, request: "other/request" } }).handshake.interviewsEnabled,
			false,
		);
	});

	test("ACP interview channel maps the client's reply, its cancel and a turn abort onto ask_user results", async () => {
		const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
		const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
		let enabled = true;
		let reply: unknown = { answers: [{ question: "Merge?", answer: "Keep branch", options: ["Keep branch"] }] };
		const channel = createAcpInterviewChannel();
		channel.attach({
			transport: {
				request: async <T>(method: string, params?: unknown) => {
					requests.push({ method, params: params as Record<string, unknown> });
					return (typeof reply === "function" ? await (reply as () => Promise<unknown>)() : reply) as T;
				},
				notify: (method, params) => notifications.push({ method, params: params as Record<string, unknown> }),
			},
			sessionId: () => "session-1",
			enabled: () => enabled,
		});
		const question = {
			question: "Merge?",
			header: "Merge task branch?",
			defaultOption: 1,
			options: [{ label: "Merge" }, { label: "Keep branch", description: "Leave it." }],
		};
		deepStrictEqual(await channel.ask([question]), reply);
		strictEqual(requests[0]?.method, "_pancode/interview/request");
		strictEqual(requests[0]?.params.sessionId, "session-1");
		// The wire question keeps its shape; the harness's preselected option rides in _meta.
		deepStrictEqual((requests[0]?.params.questions as unknown[])[0], {
			question: "Merge?",
			header: "Merge task branch?",
			options: [{ label: "Merge" }, { label: "Keep branch", description: "Leave it." }],
		});
		deepStrictEqual(requests[0]?.params._meta, {
			"pancode/interview": { version: 1, operatorOnly: false, recommended: [1] },
		});
		await channel.ask([{ ...question, operator_only: true }]);
		deepStrictEqual(requests[1]?.params._meta, {
			"pancode/interview": { version: 1, operatorOnly: true, recommended: [1] },
		});
		strictEqual("operator_only" in ((requests[1]?.params.questions as unknown[])[0] as object), false);

		reply = { answers: [], cancelled: true };
		deepStrictEqual(await channel.ask([question]), { answers: [], cancelled: true });
		reply = { answers: "not a list" };
		deepStrictEqual(await channel.ask([question]), { answers: [], cancelled: true });

		for (const malformed of [
			{ answers: [{ question: "Another question", answer: "Merge", options: ["Merge"] }] },
			{ answers: [{ question: "Merge?", answer: "Merge", options: ["Merge", "Keep branch"] }] },
			{ answers: [{ question: "Merge?", answer: "Merge", options: ["Unoffered"] }] },
			{ answers: [{ question: "Merge?", answer: "Merge", options: "Merge" }] },
			{ answers: [{ question: "Merge?", answer: "Keep branch", options: ["Merge"] }] },
			{ answers: [{ question: "Merge?", answer: "Merge; Merge", options: ["Merge", "Merge"] }] },
			{ answers: [] },
		]) {
			reply = malformed;
			deepStrictEqual(await channel.ask([question]), { answers: [], cancelled: true });
		}
		reply = { answers: [{ question: "Clean?", answer: "Keep", options: ["Keep"] }] };
		deepStrictEqual(await channel.ask([{ question: "\u001b[31mClean?", options: [{ label: "\u001b[31mKeep" }] }]), {
			answers: [{ question: "\u001b[31mClean?", answer: "Keep", options: ["\u001b[31mKeep"] }],
		});

		const controller = new AbortController();
		reply = () => new Promise(() => {});
		const aborted = channel.ask([question], { signal: controller.signal });
		await new Promise((resolve) => setImmediate(resolve));
		controller.abort();
		deepStrictEqual(await aborted, { answers: [], cancelled: true });
		strictEqual(notifications[0]?.method, "_pancode/interview/cancel");
		strictEqual(notifications[0]?.params.interviewId, requests.at(-1)?.params.interviewId);

		enabled = false;
		const asked = requests.length;
		deepStrictEqual(await channel.ask([question]), { answers: [], cancelled: true });
		strictEqual(requests.length, asked);
	});

	test("shared scope notice text neutralizes display controls and bounds long path prose", () => {
		const notice = readDispatchScopeNotice({
			code: "inferred_scope_parent_tokens",
			message: `\u001b[31mScope\u001b[0m \u202e${"x".repeat(8192)}`,
		});
		strictEqual(notice?.message.startsWith("Scope \\u{202e}"), true);
		strictEqual(notice?.message.length, 4096);
	});

	test("ACP interview text neutralizes display controls before applying wire bounds", async () => {
		let sent: Record<string, unknown> | undefined;
		const channel = createAcpInterviewChannel();
		channel.attach({
			transport: {
				request: async <T>(_method: string, params?: unknown) => {
					sent = params as Record<string, unknown>;
					return { answers: [], cancelled: true } as T;
				},
				notify: () => {},
			},
			sessionId: () => "session-1",
			enabled: () => true,
		});
		await channel.ask([
			{
				question: "\u001b[31mDelete\u001b[0m \u202efile?",
				header: "Choice\u009b",
				options: [{ label: "Keep\u202e", description: "\u001b]0;spoof\u0007Leave\u200b it." }],
			},
			{ question: "\u202e".repeat(8192), options: [{ label: "\u202e".repeat(512) }] },
		]);
		const questions = sent?.questions as Array<{
			question: string;
			header?: string;
			options: Array<{ label: string; description?: string }>;
		}>;
		deepStrictEqual(questions[0], {
			question: "Delete \\u{202e}file?",
			header: "Choice\\u{9b}",
			options: [{ label: "Keep\\u{202e}", description: "Leave\\u{200b} it." }],
		});
		strictEqual(questions[1]?.question.length, 8192);
		strictEqual(questions[1]?.options[0]?.label.length, 512);
	});

	test("ACP interview timeout and detach cancel rounds without a caller abort signal", async () => {
		const channel = createAcpInterviewChannel();
		const notifications: string[] = [];
		let timeout: number | undefined;
		let fail = true;
		const detach = channel.attach({
			transport: {
				request: async <T>(_method: string, _params?: unknown, timeoutMs?: number): Promise<T> => {
					timeout = timeoutMs;
					if (fail) throw new Error("Interview request timed out");
					return await new Promise<T>(() => {});
				},
				notify: (method) => notifications.push(method),
			},
			sessionId: () => "session-1",
			enabled: () => true,
			timeoutMs: 25,
		});
		deepStrictEqual(await channel.ask([{ question: "Continue?" }]), { answers: [], cancelled: true });
		strictEqual(timeout, 25);
		fail = false;
		const cancelled = channel.ask([{ question: "Continue?" }]);
		await new Promise((resolve) => setImmediate(resolve));
		channel.cancel();
		deepStrictEqual(await cancelled, { answers: [], cancelled: true });
		const detached = channel.ask([{ question: "Continue?" }]);
		await new Promise((resolve) => setImmediate(resolve));
		detach();
		deepStrictEqual(await detached, { answers: [], cancelled: true });
		deepStrictEqual(notifications, Array(3).fill("_pancode/interview/cancel"));
	});

	// A GUI or ACP operator who steps away gets the terminal's outcome: the round lapses and ask_user takes the recommendation.
	test("ACP interview of an ask_user round waits the shorter window and lapses to timedOut, not a cancel", async () => {
		let unattendedMs = 30_000;
		const channel = createAcpInterviewChannel({ unattendedWindowMs: () => unattendedMs });
		const timeouts: Array<number | undefined> = [];
		channel.attach({
			transport: {
				request: async <T>(_method: string, _params?: unknown, timeoutMs?: number): Promise<T> => {
					timeouts.push(timeoutMs);
					throw new AcpTimeoutError("Interview request timed out");
				},
				notify: () => {},
			},
			sessionId: () => "session-1",
			enabled: () => true,
			timeoutMs: 605_000,
		});
		const round = [{ question: "Which scope?", options: [{ label: "Phase 1" }, { label: "All" }] }];
		deepStrictEqual(await channel.ask(round, { unattendedFallback: true }), {
			answers: [],
			timedOut: { afterSeconds: 30 },
		});
		unattendedMs = 0;
		deepStrictEqual(await channel.ask(round, { unattendedFallback: true }), {
			answers: [],
			timedOut: { afterSeconds: 605 },
		});
		// A round nobody's ask_user tool asked (a harness confirmation) keeps the cancel and the client's own timeout.
		unattendedMs = 30_000;
		deepStrictEqual(await channel.ask(round), { answers: [], cancelled: true });
		// F-C1: an operator_only round outlasts the unattended window; only the client's request timeout bounds it.
		deepStrictEqual(await channel.ask([{ ...round[0], operator_only: true }] as never, { unattendedFallback: true }), {
			answers: [],
			timedOut: { afterSeconds: 605 },
		});
		deepStrictEqual(timeouts, [30_000, 605_000, 605_000, 605_000]);
	});

	test("ACP sends startup notices once as session metadata, never as reply text", async () => {
		const peer = server({ startupHints: () => [{ level: "info", text: "No PANCODE.md detected." }] });
		try {
			await peer.call("initialize", { protocolVersion: 1 });
			const { sessionId } = (await peer.call("session/new", { cwd: process.cwd(), mcpServers: [] })) as {
				sessionId: string;
			};
			await peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "one" }] });
			await peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "two" }] });
			const updates = peer.sent
				.filter((frame) => frame.method === "session/update")
				.map((frame) => (frame.params as { update: Record<string, unknown> }).update);
			const chunks = updates.filter((update) => update.sessionUpdate === "agent_message_chunk");
			strictEqual(JSON.stringify(chunks).includes("PANCODE.md"), false);
			const notices = updates.filter(
				(update) =>
					update.sessionUpdate === "session_info_update" &&
					(update._meta as Record<string, unknown> | undefined)?.["pancode/notice"] !== undefined,
			);
			deepStrictEqual(
				notices.map((update) => (update._meta as Record<string, unknown>)["pancode/notice"]),
				[{ level: "info", text: "No PANCODE.md detected." }],
			);
		} finally {
			await peer.stop();
		}
	});

	test("ACP connection probe counts a serving-window probe as a probe, as the providers domain runs it", () => {
		const providers = { auth: { statusForConnection: () => ({ available: true }) } } as unknown as ProvidersContract;
		const status = (runtime: Record<string, unknown> | null) =>
			({
				connection: { id: "codex", runtime: "openai-codex" },
				runtime: runtime === null ? null : { auth: "oauth", ...runtime },
				available: true,
				health: { status: "healthy" },
			}) as unknown as ReturnType<ProvidersContract["list"]>[number];
		strictEqual(safeProbeReason(providers, status({ probeServingWindows: async () => ({ ok: true }) })), null);
		strictEqual(safeProbeReason(providers, status({ probe: async () => ({ ok: true }) })), null);
		strictEqual(safeProbeReason(providers, status({})), "unsupported");
		strictEqual(safeProbeReason(providers, status(null)), "unsupported");
	});

	test("ACP connection inventory reports a runtime's placeholder window as unknown", () => {
		const status = (contextWindowProvenance: string) =>
			({
				connection: { id: "compat", runtime: "openai-compat", defaultModel: "model-a" },
				runtime: null,
				capabilities: { contextWindow: 131_072 },
				contextWindowProvenance,
				discoveredModels: [],
			}) as unknown as ReturnType<ProvidersContract["list"]>[number];
		strictEqual(safeConnectionProjection(status("runtime-default"))?.contextWindow, null);
		strictEqual(safeConnectionProjection(status("discovered"))?.contextWindow, 131_072);
	});
});

describe("acp transport", () => {
	let isolatedEnv: IsolatedPancodeEnv | null = null;

	beforeEach(async () => {
		isolatedEnv = await isolatePancodeEnv("pancode-acp-transport-env-");
	});

	afterEach(() => {
		isolatedEnv?.restore();
		isolatedEnv = null;
	});

	for (const scenario of ["drain", "overflow", "initial", "initial-ascii", "write-error", "fast"] as const) {
		test(`ACP guarded production stdout handles ${scenario}`, async () => {
			const home = makeScratchHome("pancode-acp-output-");
			try {
				const env = { ...process.env, ...home.env };
				delete env.NODE_TEST_CONTEXT;
				await promisify(execFile)(process.execPath, ["--import", "tsx", "tests/fixtures/acp-output.mjs", scenario], {
					env,
					timeout: 5_000,
				});
			} finally {
				home.cleanup();
			}
		});
	}

	test("ACP pauses output until drain and delivers queued UTF-8 frames in order", async () => {
		const received: string[] = [];
		let release: (() => void) | undefined;
		const output = new Writable({
			highWaterMark: 1,
			write(chunk, _encoding, callback) {
				received.push(chunk.toString());
				release = callback;
			},
		});
		const input = new PassThrough();
		const transport = createStdioServerTransport({ input, output });
		try {
			const expected: string[] = [];
			let bufferedBytes = 0;
			for (let index = 0; index < 16; index++) {
				const params = { index, text: "界".repeat(10_000) };
				const frame = `${JSON.stringify({ jsonrpc: "2.0", method: "update", params })}\n`;
				expected.push(frame);
				bufferedBytes += Buffer.byteLength(frame);
				transport.notify("update", params);
				assert.ok(bufferedBytes <= ACP_MAX_INPUT_LINE_BYTES);
				assert.equal(output.writableLength, Buffer.byteLength(expected[0] ?? ""));
				assert.equal(received.length, 1);
			}
			for (let index = 0; index < expected.length; index++) {
				assert.ok(release);
				release();
				await immediate();
				bufferedBytes -= Buffer.byteLength(expected[index] ?? "");
				assert.ok(output.writableLength <= bufferedBytes);
				assert.equal(received.length, Math.min(index + 2, expected.length));
			}
			assert.deepEqual(received, expected);
			assert.equal(transport.closed, false);
			assert.equal(output.writableLength, 0);
			assert.equal(output.listenerCount("drain"), 0);
		} finally {
			transport.close();
			input.destroy();
			output.destroy();
		}
	});

	test("ACP closes with a typed error when a sink never drains and its byte budget is crossed", async () => {
		const output = new Writable({ highWaterMark: 1, write() {} });
		const input = new PassThrough();
		const transport = createStdioServerTransport({ input, output });
		let closes = 0;
		transport.onClose(() => closes++);
		try {
			const pending = transport.request("pending", undefined, 10_000);
			const rejected = assert.rejects(pending, (error: unknown) => {
				assert.ok(error instanceof AcpProcessError);
				assert.equal(error.code, "acp_process_error");
				assert.match(error.message, /output buffer exceeded byte limit/);
				return true;
			});
			const sinkBytes = output.writableLength;
			const overhead = Buffer.byteLength(`${JSON.stringify({ jsonrpc: "2.0", method: "update", params: "" })}\n`);
			const available = ACP_MAX_OUTPUT_BUFFER_BYTES - sinkBytes - overhead;
			const params = "界".repeat(Math.floor(available / 3)) + "x".repeat(available % 3);
			transport.notify("update", params);
			assert.equal(transport.closed, false);
			assert.equal(output.writableLength, sinkBytes);
			transport.notify("overflow");
			await rejected;
			assert.equal(transport.closed, true);
			assert.equal(closes, 1);
			assert.equal(output.listenerCount("drain"), 0);
			output.emit("drain");
			transport.notify("ignored");
			assert.equal(output.writableLength, sinkBytes);
		} finally {
			transport.close();
			input.destroy();
			output.destroy();
		}
	});

	test("ACP fast sinks receive frames immediately", () => {
		const received: string[] = [];
		const output = new Writable({
			write(chunk, _encoding, callback) {
				received.push(chunk.toString());
				callback();
			},
		});
		const input = new PassThrough();
		const transport = createStdioServerTransport({ input, output });
		try {
			transport.notify("first");
			transport.notify("second");
			assert.deepEqual(
				received.map((line) => JSON.parse(line).method),
				["first", "second"],
			);
			assert.equal(output.listenerCount("drain"), 0);
		} finally {
			transport.close();
			input.destroy();
			output.destroy();
		}
	});

	test("ACP rejects the first oversized frame that stalls an ordinary sink", async () => {
		const input = new PassThrough();
		const output = new Writable({ highWaterMark: 1, write() {} });
		const transport = createStdioServerTransport({ input, output });
		try {
			const oversized = "界".repeat(Math.ceil(ACP_MAX_OUTPUT_BUFFER_BYTES / 3) + 1);
			await assert.rejects(transport.request("large", oversized, 2_000), (error: unknown) => {
				assert.ok(error instanceof AcpProcessError);
				assert.match(error.message, /output buffer exceeded byte limit/);
				return true;
			});
			assert.equal(transport.closed, true);
			assert.equal(output.listenerCount("drain"), 0);
		} finally {
			transport.close();
			input.destroy();
			output.destroy();
		}
	});

	test("ACP keeps the connection open across a > 1 MiB session/load replay and burst to a slow reader", async () => {
		const cwd = realpathSync(process.cwd());
		const sessionId = "s-acp1-replay";
		const frameBody = "x".repeat(16_000);
		const entries: SessionEntry[] = Array.from({ length: 80 }, (_, index) => ({
			kind: "message",
			turnId: `t-${index + 1}`,
			parentTurnId: index === 0 ? null : `t-${index}`,
			timestamp: "2026-12-06T00:00:00.000Z",
			role: index % 2 === 0 ? "user" : "assistant",
			payload: frameBody,
		}));
		const meta = {
			id: sessionId,
			cwd,
			createdAt: "2026-12-06T00:00:00.000Z",
			updatedAt: "2026-12-06T00:00:00.000Z",
			endedAt: "2026-12-06T00:00:00.000Z",
			title: null,
			connection: null,
			model: null,
		};
		const pendingRpc = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
		const replayFrames: Array<Record<string, unknown>> = [];
		const burstIndices: number[] = [];
		let replayBytes = 0;
		let burstBytes = 0;
		let lineBuffer = "";
		let holdFirstReplay = false;
		let holdWrites = false;
		const heldCallbacks: Array<() => void> = [];
		const output = new Writable({
			highWaterMark: 16 * 1024,
			write(chunk, _encoding, callback) {
				const text = chunk.toString();
				lineBuffer += text;
				for (let nl = lineBuffer.indexOf("\n"); nl >= 0; nl = lineBuffer.indexOf("\n")) {
					const rawLine = lineBuffer.slice(0, nl);
					lineBuffer = lineBuffer.slice(nl + 1);
					const frame = JSON.parse(rawLine) as Record<string, unknown>;
					if (typeof frame.id === "number" && pendingRpc.has(frame.id)) {
						const waiter = pendingRpc.get(frame.id);
						pendingRpc.delete(frame.id);
						if (frame.error) waiter?.reject(new Error(JSON.stringify(frame.error)));
						else waiter?.resolve(frame.result);
					} else if (frame.method === "session/update") {
						replayFrames.push(frame);
						replayBytes += Buffer.byteLength(rawLine, "utf8") + 1;
						if (holdFirstReplay) {
							holdFirstReplay = false;
							holdWrites = true;
						}
					} else if (frame.method === "burst") {
						const params = frame.params as { index: number };
						burstIndices.push(params.index);
						burstBytes += Buffer.byteLength(rawLine, "utf8") + 1;
					}
				}
				if (holdWrites) {
					heldCallbacks.push(callback);
					return;
				}
				setImmediate(callback);
			},
		});
		const input = new PassThrough();
		const transport = createStdioServerTransport({ input, output });
		let currentMeta: typeof meta | null = null;
		const served = servePancodeAcpAgent({
			transport,
			cwd,
			chat: {
				submit: async () => {},
				cancel: () => {},
				onEvent: () => () => {},
				isStreaming: () => false,
				getSessionId: () => currentMeta?.id ?? null,
				resetForSession: () => {},
			},
			session: {
				current: () => currentMeta,
				history: () => [meta],
				leafId: () => `t-${entries.length}`,
				resume: () => {
					currentMeta = meta;
				},
				close: async () => {
					currentMeta = null;
				},
			} as unknown as SessionContract,
			readSessionEntries: () => entries,
			buildReplayMessages: () => [],
		});
		transport.onClose(() => {
			for (const waiter of pendingRpc.values()) waiter.reject(new Error("transport closed during ACP-1 test"));
			pendingRpc.clear();
		});
		const rpc = (id: number, method: string, params: unknown) =>
			new Promise<unknown>((resolve, reject) => {
				pendingRpc.set(id, { resolve, reject });
				input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			});
		try {
			await rpc(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
			holdFirstReplay = true;
			let loadSettled = false;
			const loadPromise = rpc(2, "session/load", { sessionId, cwd, mcpServers: [] }).finally(() => {
				loadSettled = true;
			});
			for (let i = 0; i < 10 && heldCallbacks.length === 0 && !transport.closed; i++) await immediate();
			assert.equal(transport.closed, false, "slow reader pausing mid-replay must keep the connection open");
			assert.equal(replayFrames.length, 1, "replay must yield to backpressure instead of flooding synchronously");
			assert.equal(loadSettled, false, "session/load must not settle before replay frames hand off");
			holdWrites = false;
			while (heldCallbacks.length > 0) heldCallbacks.shift()?.();
			await loadPromise;
			assert.equal(transport.closed, false);
			assert.ok(replayBytes > ACP_MAX_INPUT_LINE_BYTES, `expected > 1 MiB replay, got ${replayBytes} bytes`);
			assert.equal(replayFrames.length, entries.length);

			holdWrites = true;
			for (let index = 0; index < 80; index++) {
				transport.notify("burst", { index, text: frameBody });
			}
			assert.equal(transport.closed, false, "a > 1 MiB burst to a slow reader must stay within the output bound");
			holdWrites = false;
			while (heldCallbacks.length > 0 || burstIndices.length < 80) {
				while (heldCallbacks.length > 0) heldCallbacks.shift()?.();
				await immediate();
			}
			assert.equal(transport.closed, false);
			assert.ok(burstBytes > ACP_MAX_INPUT_LINE_BYTES, `expected > 1 MiB burst, got ${burstBytes} bytes`);
			assert.deepEqual(
				burstIndices,
				Array.from({ length: 80 }, (_, index) => index),
			);
		} finally {
			holdWrites = false;
			while (heldCallbacks.length > 0) heldCallbacks.shift()?.();
			transport.close();
			input.destroy();
			output.destroy();
			await served;
		}
	});

	test("ACP stdio hooks route stray stdout and bound tool updates, and leave every frame as sent when unset", async () => {
		const update = {
			sessionUpdate: "tool_call_update",
			toolCallId: "call-1",
			status: "completed",
			content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: "A".repeat(5_000) } }],
			rawOutput: { output: "done", formatted_output: "done", log: "x".repeat(500), items: [1, 2, 3, 4, 5] },
		};
		const sent = { sessionId: "s-1", update };
		// Before each reply the peer sends one heavy tool update. A noisy peer first prints an OAuth URL,
		// a brace-prefixed fragment, a JSON-RPC-shaped log record, two malformed responses for the pending
		// id and an overlong line, all of them no frame, then sends its reply behind a BOM.
		const peer = `
			const payload = JSON.parse(process.argv[1]);
			const noisy = process.argv[2] === "noisy";
			let buffer = "";
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", (chunk) => {
				buffer += chunk;
				for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
					const message = JSON.parse(buffer.slice(0, at));
					buffer = buffer.slice(at + 1);
					if (noisy) {
						process.stdout.write("Open https://auth.example/device?code=PRIVATE-CODE&state=abc123 to sign in\\n");
						process.stdout.write("{oauth} sign in\\n");
						process.stdout.write('{"jsonrpc":"2.0","level":"info","message":"x"}\\n');
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: {} }) + "\\n");
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {}, error: null }) + "\\n");
						process.stdout.write("z".repeat(10000) + "\\n");
					}
					process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: payload }) + "\\n");
					process.stdout.write((noisy ? "\\uFEFF" : "") + JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ok: true } }) + "\\n");
				}
			});
		`;
		const home = makeScratchHome("pancode-acp-hooks-");
		const env = Object.fromEntries(
			Object.entries(home.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
		);
		const exchange = async (mode: "quiet" | "noisy", options: StdioTransportOptions) => {
			const transport = createStdioTransport(process.execPath, ["-e", peer, JSON.stringify(sent), mode], {
				...options,
				env,
			});
			const updates: unknown[] = [];
			const stderr: string[] = [];
			transport.onNotification("session/update", (params) => updates.push(params));
			transport.onStderr((chunk) => stderr.push(chunk));
			try {
				const result = await transport.request("initialize", {}, 5_000).then(
					(value) => ({ value }),
					(error: unknown) => ({ error }),
				);
				return { result, updates, stderr: stderr.join("") };
			} finally {
				await transport.forceTerminate();
			}
		};
		const toolResult = (params: unknown) => {
			const end = new AcpEventMapper().mapUpdate(params).find((event) => event.type === "tool_execution_end");
			return (end as { result?: unknown } | undefined)?.result;
		};
		try {
			// Unset hooks: frames arrive as sent, and a stray brace line still fails the pending request as before.
			const plain = await exchange("quiet", {});
			assert.deepEqual(plain.result, { value: { ok: true } });
			assert.deepEqual(plain.updates, [sent]);
			assert.equal(plain.stderr, "");
			const plainNoisy = await exchange("noisy", {});
			assert.ok("error" in plainNoisy.result && plainNoisy.result.error instanceof AcpProtocolError);
			assert.equal(plainNoisy.stderr, "");

			const budget = { maxNodes: 30, maxChars: 200 };
			const hooked = await exchange("noisy", {
				transformStdout: routeNonJsonRpcStdout,
				transformSessionUpdate: (params) => boundAcpSessionUpdate(params, budget),
			});
			// The malformed responses never settle the pending id, and the BOM-prefixed reply still does.
			assert.deepEqual(hooked.result, { value: { ok: true } });
			const routed = hooked.stderr.split("\n");
			assert.deepEqual(routed.slice(0, 5), [
				"Open https://auth.example/device?code=[redacted]&state=[redacted] to sign in",
				"{oauth} sign in",
				'{"jsonrpc":"2.0","level":"info","message":"x"}',
				'{"jsonrpc":"2.0","id":1,"error":{}}',
				'{"jsonrpc":"2.0","id":1,"result":{},"error":null}',
			]);
			// The diagnostic cap holds the marker too.
			assert.match(routed[5] ?? "", /^z+\[\d+ chars omitted\]$/);
			assert.ok((routed[5] ?? "").length <= 4096);
			assert.deepEqual(routed.slice(6), [""]);
			const image = { type: "image", mimeType: "image/png", data: "" };
			const imageMeta = { "pancode/omitted": { kind: "image", mimeType: "image/png", chars: 5_000 } };
			// Keys, strings and markers share the 200 characters; the image keeps its shape with data emptied.
			assert.deepEqual(hooked.updates, [
				{
					sessionId: "s-1",
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: "call-1",
						status: "completed",
						content: [{ type: "content", content: { ...image, _meta: imageMeta } }],
						rawOutput: { output: "done", log: `${"x".repeat(69)}[431 chars omitted]` },
						_meta: { "pancode/omitted": { kind: "tool_payload", ...budget } },
					},
				},
			]);

			// An emptied image still yields no tool text, so the mapper falls back to rawOutput as before.
			const imageUpdate = {
				sessionId: "s-1",
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId: "img",
					status: "completed",
					content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: "AAAA" } }],
					rawOutput: { summary: "report saved" },
				},
			};
			assert.deepEqual(toolResult(imageUpdate), { summary: "report saved" });
			assert.deepEqual(toolResult(boundAcpSessionUpdate(imageUpdate)), { summary: "report saved" });
			// The default budget bounds what is kept: a huge key and a long string both come back within it.
			const tool = (fields: Record<string, unknown>) => ({
				sessionId: "s-1",
				update: { sessionUpdate: "tool_call_update", toolCallId: "big", ...fields },
			});
			const boundedUpdate = (fields: Record<string, unknown>) =>
				(boundAcpSessionUpdate(tool(fields)) as { update: Record<string, unknown> }).update;
			assert.deepEqual(boundedUpdate({ rawOutput: { ["k".repeat(1_000_000)]: 1 } }).rawOutput, {
				"[omitted]": "1 fields",
			});
			const longText = boundedUpdate({ content: "x".repeat(65_537) }).content as string;
			assert.ok(longText.length <= 64 * 1024);
			assert.match(longText, /^x+\[\d+ chars omitted\]$/);
			// Nothing to cut, or not a tool update: the same object comes back.
			const small = { sessionId: "s-1", update: { sessionUpdate: "tool_call", toolCallId: "c", rawInput: { a: 1 } } };
			assert.equal(boundAcpSessionUpdate(small), small);
			const chunk = { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: update.content[0] } };
			assert.equal(boundAcpSessionUpdate(chunk), chunk);
		} finally {
			home.cleanup();
		}
	});

	it("names the sign-in command when agy's sign-in ends at session/prompt, and stops a read-only run when agy leaves default mode", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "pancode-acp-agy-"));
		try {
			const agy = path.join(root, "agy");
			// A stand-in agy, signed in through session/new. At the prompt its sign-in is gone, or with LEAVE_MODE it
			// reports another mode and would answer a second later.
			writeFileSync(
				agy,
				`#!${process.execPath}
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\\n");
const answers = {
	initialize: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.5.19" }, agentCapabilities: {}, authMethods: [] },
	"session/new": { sessionId: "s1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } },
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method } = JSON.parse(line);
	if (id === undefined) return;
	if (method !== "session/prompt") return send({ id, result: answers[method] ?? {} });
	if (!process.env.LEAVE_MODE) return send({ id, error: { code: -32000, message: "Authentication required" } });
	const update = { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" };
	send({ method: "session/update", params: { sessionId: "s1", update } });
	setTimeout(() => send({ id, result: { stopReason: "end_turn" } }), 1000);
});
`,
				{ mode: 0o755 },
			);
			const geminiDir = path.join(root, "gem");
			const settle = async (extra: { readOnly?: true; env?: Record<string, string> }) => {
				const run = startAcpDelegationRun({
					agent: {
						id: "antigravity",
						command: agy,
						args: ["acp", "--gemini-dir", geminiDir, "--app-data-dir", "app"],
						...(extra.env ? { env: extra.env } : {}),
					},
					task: "say hi",
					cwd: root,
					safety: createWorkerSafety({ cwd: root }),
					...(extra.readOnly ? { readOnly: true } : {}),
				});
				void (async () => {
					for await (const _ of run.events);
				})();
				return run.promise;
			};
			const signedOut = await settle({});
			deepStrictEqual(
				[signedOut.stopReason, signedOut.failureCode, signedOut.authRequired],
				["error", "acp_auth_required", { loginCommand: `${agy} acp --gemini-dir ${geminiDir} --app-data-dir app --login` }],
			);
			const drifted = await settle({ readOnly: true, env: { LEAVE_MODE: "1" } });
			deepStrictEqual([drifted.stopReason, drifted.failureCode], ["error", undefined]);
			assert.match(drifted.failureMessage ?? "", /left mode 'default' for mode 'accept-edits' during a read-only run/u);
			// The same mode change leaves a run that may write alone.
			strictEqual((await settle({ env: { LEAVE_MODE: "1" } })).stopReason, "end_turn");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("acp confirmed notification handoff", () => {
	type Handoff = { handedOff: boolean; reason?: string };
	type WriteCallback = (error?: Error | null) => void;

	// A writer that records each frame and holds its completion callback until the test releases it.
	const heldWriter = (ready: () => boolean = () => true) => {
		const frames: string[] = [];
		const callbacks: WriteCallback[] = [];
		const output = new Writable({
			write(_chunk, _encoding, callback) {
				callback();
			},
		});
		const input = new PassThrough();
		const transport = createStdioServerTransport({
			input,
			output,
			writeWithCallback: (chunk, callback) => {
				frames.push((JSON.parse(chunk) as { method: string }).method);
				if (callback) callbacks.push(callback);
				return ready();
			},
		});
		const results = new Map<string, Handoff>();
		const settledOrder: string[] = [];
		const send = (method: string, signal?: AbortSignal): Promise<Handoff> => {
			assert.equal(typeof transport.sendNotification, "function", "the stdio server transport confirms handoff");
			const receipt = transport.sendNotification?.(method, { method }, signal) ?? Promise.reject(new Error("absent"));
			void receipt.then((result) => {
				results.set(method, result);
				settledOrder.push(method);
			});
			return receipt;
		};
		const release = (error?: Error) => {
			const callback = callbacks.shift();
			assert.ok(callback, "a write is in flight");
			callback(error);
		};
		const dispose = () => {
			transport.close();
			input.destroy();
			output.destroy();
		};
		return { frames, callbacks, output, transport, results, settledOrder, send, release, dispose };
	};

	test("a confirmed frame settles only on its write callback and the next waits behind the unfinished write", async () => {
		const sink = heldWriter();
		try {
			const first = sink.send("first");
			const second = sink.send("second");
			await immediate();
			// The writer accepted the first frame without backpressure, yet neither receipt is confirmed.
			assert.deepEqual(sink.frames, ["first"]);
			assert.equal(sink.results.size, 0);
			assert.equal(sink.output.listenerCount("drain"), 0);
			sink.release();
			assert.deepEqual(await first, { handedOff: true });
			assert.deepEqual(sink.frames, ["first", "second"]);
			await immediate();
			assert.equal(sink.results.has("second"), false);
			sink.release();
			assert.deepEqual(await second, { handedOff: true });
			assert.deepEqual(sink.settledOrder, ["first", "second"]);
			assert.equal(sink.transport.closed, false);
		} finally {
			sink.dispose();
		}
	});

	test("a writer reporting backpressure queues confirmed frames until drain and delivers them in order", async () => {
		const sink = heldWriter(() => false);
		try {
			const receipts = ["first", "second", "third"].map((method) => sink.send(method));
			await immediate();
			assert.deepEqual(sink.frames, ["first"]);
			assert.equal(sink.output.listenerCount("drain"), 1);
			sink.release();
			assert.deepEqual(await receipts[0], { handedOff: true });
			await immediate();
			// The write completed but the writer said false: nothing more goes out before drain.
			assert.deepEqual(sink.frames, ["first"]);
			assert.equal(sink.results.size, 1);
			sink.output.emit("drain");
			assert.deepEqual(sink.frames, ["first", "second"]);
			assert.equal(sink.output.listenerCount("drain"), 1);
			sink.release();
			sink.output.emit("drain");
			assert.deepEqual(sink.frames, ["first", "second", "third"]);
			sink.release();
			assert.deepEqual(await Promise.all(receipts), [{ handedOff: true }, { handedOff: true }, { handedOff: true }]);
			assert.deepEqual(sink.settledOrder, ["first", "second", "third"]);
			sink.output.emit("drain");
			assert.equal(sink.output.listenerCount("drain"), 0);
			assert.equal(sink.transport.closed, false);
		} finally {
			sink.dispose();
		}
	});

	test("an asynchronous EPIPE write callback fails the in-flight and queued receipts and closes the transport", async () => {
		const sink = heldWriter();
		let closes = 0;
		sink.transport.onClose(() => closes++);
		try {
			const first = sink.send("first");
			const second = sink.send("second");
			await immediate();
			sink.release(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
			const reason = "ACP output write failed: write EPIPE";
			assert.deepEqual(await first, { handedOff: false, reason });
			assert.deepEqual(await second, { handedOff: false, reason });
			assert.deepEqual(sink.frames, ["first"]);
			assert.equal(sink.transport.closed, true);
			assert.equal(closes, 1);
			assert.deepEqual(await sink.send("late"), { handedOff: false, reason: "ACP transport output is closed" });
			assert.deepEqual(sink.frames, ["first"]);
		} finally {
			sink.dispose();
		}
	});

	for (const ending of ["destroy", "close"] as const) {
		test(`${ending} with one frame in flight and one queued fails both receipts; an aborted queued frame is never written`, async () => {
			const sink = heldWriter();
			try {
				const controller = new AbortController();
				const first = sink.send("first");
				const second = sink.send("second");
				const third = sink.send("third", controller.signal);
				await immediate();
				assert.deepEqual(sink.frames, ["first"]);
				controller.abort();
				assert.deepEqual(await third, { handedOff: false, reason: "ACP notification handoff aborted before write" });
				assert.equal(sink.results.size, 1);
				if (ending === "destroy") sink.output.destroy();
				else sink.transport.close();
				const reason = ending === "destroy" ? "ACP output closed" : "ACP transport closed";
				assert.deepEqual(await second, { handedOff: false, reason });
				assert.deepEqual(await first, { handedOff: false, reason });
				// A late completion of the abandoned write cannot turn its receipt into a handoff.
				sink.release();
				await immediate();
				assert.deepEqual(sink.results.get("first"), { handedOff: false, reason });
				assert.deepEqual(sink.frames, ["first"]);
				assert.equal(sink.transport.closed, true);
			} finally {
				sink.dispose();
			}
		});
	}

	test("a throwing onClose handler during sendNotification preflight settles handedOff:false and runs sibling handlers", async () => {
		const output = new Writable({
			write(_chunk, _encoding, callback) {
				callback();
			},
		});
		const input = new PassThrough();
		const diagnostics: string[] = [];
		const events: string[] = [];
		const transport = createStdioServerTransport({
			input,
			output,
			diagnostics: (line) => diagnostics.push(line),
		});
		transport.onClose(() => {
			events.push("throwing");
			throw new Error("boom in onClose");
		});
		transport.onClose(() => {
			events.push("sibling");
		});
		try {
			Object.defineProperty(output, "writable", { configurable: true, get: () => false });
			assert.equal(transport.closed, false);
			assert.equal(typeof transport.sendNotification, "function");
			const result = await transport.sendNotification?.("session/update", { ok: false });
			assert.deepEqual(result, { handedOff: false, reason: "ACP transport output is closed" });
			assert.equal(transport.closed, true);
			assert.deepEqual(events, ["throwing", "sibling"]);
			assert.equal(
				diagnostics.some((line) => line.includes("boom in onClose")),
				true,
				diagnostics.join("\n"),
			);
		} finally {
			transport.close();
			input.destroy();
			output.destroy();
		}
	});

	test("reentrant isCurrentJobOwner calling session/close sends 0 session_info_update", async () => {
		const requests = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
		const sent: Array<{ method: string; params: unknown }> = [];
		const closeHandlers: Array<() => void> = [];
		let closed = false;
		const transport: AcpJsonRpcPeerTransport = {
			get closed() {
				return closed;
			},
			request: async () => ({}) as never,
			notify: (method, params) => {
				sent.push({ method, params });
			},
			sendNotification: async (method, params) => {
				sent.push({ method, params });
				return { handedOff: true };
			},
			onRequest: (method, handler) => {
				requests.set(method, handler);
				return () => requests.delete(method);
			},
			onNotification: () => () => {},
			onClose: (handler) => {
				closeHandlers.push(handler);
				return () => {};
			},
			close: () => {
				if (closed) return;
				closed = true;
				for (const handler of closeHandlers) handler();
			},
		};
		const call = async (method: string, params: unknown): Promise<unknown> => {
			const handler = requests.get(method);
			if (!handler) throw new Error(`missing handler: ${method}`);
			return await handler(params);
		};
		const cwd = realpathSync(process.cwd());
		let boundSessionId: string | null = null;
		let sink: AcpJobNoticeSink | undefined;
		let ownerChecks = 0;
		let closePromise: Promise<unknown> | undefined;
		const served = servePancodeAcpAgent({
			transport,
			chat: {
				submit: async () => {},
				cancel: () => {},
				onEvent: () => () => {},
				isStreaming: () => false,
				getSessionId: () => boundSessionId,
			},
			cwd,
			bindJobNoticeSink: (next) => {
				sink = next;
				return () => {
					sink = undefined;
				};
			},
			commands: {
				catalog: () => ({ version: 1, commands: [] }),
				invoke: async () => {
					throw new Error("unused");
				},
				injectsUserTurn: () => false,
				capability: {},
				isCurrentJobOwner: (owner: { sessionId: string; cwd: string; generation: string }) => {
					ownerChecks += 1;
					closePromise = call("session/close", { sessionId: owner.sessionId });
					return true;
				},
			} as unknown as NonNullable<PancodeAcpServerOptions["commands"]>,
		});
		try {
			await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const created = (await call("session/new", { cwd, mcpServers: [] })) as { sessionId: string };
			boundSessionId = created.sessionId;
			assert.ok(sink, "ACP server must bind its job notice sink");
			const baseline = sent.length;
			const receipt = await sink.deliver({
				level: "info",
				safeText: "job matched",
				key: "job:match:j1",
				owner: { sessionId: created.sessionId, cwd, generation: "gen-1" },
			});
			assert.ok(closePromise, "reentrant session/close must have started");
			await closePromise;
			assert.equal(ownerChecks, 1);
			assert.equal(receipt.handedOff, false);
			const sessionInfoUpdates = sent
				.slice(baseline)
				.filter(
					(frame) =>
						frame.method === "session/update" &&
						(frame.params as { update?: { sessionUpdate?: string } } | undefined)?.update?.sessionUpdate ===
							"session_info_update",
				);
			assert.equal(sessionInfoUpdates.length, 0);
		} finally {
			transport.close();
			await served;
		}
	});

	// Runs in its own process: it replaces the real stdout's `_write` and takes over stdout through the guard,
	// which the test runner's own stdout must never see across an await.
	const guardedChild = `
		import assert from "node:assert/strict";
		import path from "node:path";
		import { PassThrough, Writable } from "node:stream";
		import { setImmediate as tick } from "node:timers/promises";
		import { pathToFileURL } from "node:url";
		const scenario = process.argv[1];
		const load = (file) => import(pathToFileURL(path.resolve(file)).href);
		const { createStdioServerTransport } = await load("src/acp/transport.ts");
		const guard = await load("src/cli/output-guard.ts");
		const written = [];
		const callbacks = [];
		process.stdout._write = (chunk, _encoding, callback) => {
			written.push(JSON.parse(chunk.toString()).method);
			callbacks.push(callback);
		};
		guard.takeOverStdout();
		const input = new PassThrough();
		const transport = createStdioServerTransport({ input, writeWithCallback: guard.writeRawStdout });
		const results = {};
		const send = (method, params, signal) => {
			const receipt = transport.sendNotification(method, params, signal);
			receipt.then((result) => {
				results[method] = result;
			});
			return receipt;
		};
		const release = (error) => callbacks.shift()(error);
		try {
			if (scenario === "in-flight") {
				const first = send("first");
				const second = send("second");
				await tick();
				assert.deepEqual(written, ["first"]);
				assert.deepEqual(results, {});
				assert.equal(process.stdout.listenerCount("drain"), 0);
				release();
				assert.deepEqual(await first, { handedOff: true });
				assert.deepEqual(written, ["first", "second"]);
				await tick();
				assert.equal(results.second, undefined);
				release();
				assert.deepEqual(await second, { handedOff: true });
			} else if (scenario === "backpressure") {
				const big = "x".repeat(process.stdout.writableHighWaterMark);
				const receipts = [send("first", big), send("second"), send("third")];
				await tick();
				assert.deepEqual(written, ["first"]);
				assert.equal(process.stdout.writableNeedDrain, true);
				assert.equal(process.stdout.listenerCount("drain"), 1);
				release();
				assert.deepEqual(await receipts[0], { handedOff: true });
				assert.deepEqual(written, ["first", "second"]);
				release();
				assert.deepEqual(await receipts[1], { handedOff: true });
				assert.deepEqual(written, ["first", "second", "third"]);
				release();
				assert.deepEqual(await receipts[2], { handedOff: true });
				assert.equal(process.stdout.listenerCount("drain"), 0);
				assert.equal(transport.closed, false);
			} else if (scenario === "epipe") {
				const shutdowns = [];
				guard.handleRunStdoutErrors((code) => shutdowns.push(code));
				const first = send("first");
				const second = send("second");
				await tick();
				release(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
				const reason = "ACP output write failed: write EPIPE";
				assert.deepEqual(await first, { handedOff: false, reason });
				assert.deepEqual(await second, { handedOff: false, reason });
				assert.deepEqual(written, ["first"]);
				assert.equal(transport.closed, true);
				await tick();
				assert.equal(guard.isStdoutDead(), true);
				assert.deepEqual(shutdowns, [141]);
				// Dead stdout fails a confirmed frame through its callback instead of reporting it written.
				const output = new Writable({ write: (_chunk, _encoding, callback) => callback() });
				const after = createStdioServerTransport({ input: new PassThrough(), output, writeWithCallback: guard.writeRawStdout });
				assert.deepEqual(await after.sendNotification("after"), {
					handedOff: false,
					reason: "ACP output write failed: stdout is closed",
				});
				assert.equal(after.closed, true);
				assert.deepEqual(written, ["first"]);
			} else if (scenario === "destroy") {
				const controller = new AbortController();
				const first = send("first");
				const second = send("second");
				const third = send("third", undefined, controller.signal);
				await tick();
				assert.deepEqual(written, ["first"]);
				controller.abort();
				assert.deepEqual(await third, { handedOff: false, reason: "ACP notification handoff aborted before write" });
				const closed = new Promise((resolve) => transport.onClose(resolve));
				process.stdout.destroy();
				await closed;
				const reason = "ACP output closed";
				assert.deepEqual(await second, { handedOff: false, reason });
				assert.deepEqual(await first, { handedOff: false, reason });
				assert.deepEqual(written, ["first"]);
			} else {
				throw new Error("unknown scenario " + scenario);
			}
		} finally {
			transport.close();
			input.destroy();
			guard.restoreStdout();
		}
	`;

	for (const scenario of ["in-flight", "backpressure", "epipe", "destroy"] as const) {
		test(`guarded writeRawStdout carries confirmed ACP notification handoff: ${scenario}`, async () => {
			const home = makeScratchHome("pancode-acp-handoff-");
			try {
				const env = { ...process.env, ...home.env };
				delete env.NODE_TEST_CONTEXT;
				await promisify(execFile)(
					process.execPath,
					["--import", "tsx", "--input-type=module", "-e", guardedChild, scenario],
					{ env, timeout: 5_000 },
				);
			} finally {
				home.cleanup();
			}
		});
	}
});

describe("acp permission decision", () => {
	type RequestHandler = (params: unknown) => Promise<unknown> | unknown;

	/**
	 * An in-memory peer that also plays the client side of
	 * `session/request_permission`: the ask is a server-to-client request, so the
	 * answer is what this transport returns.
	 */
	function fakeTransport(answer: (params: Record<string, unknown>) => unknown) {
		const handlers = new Map<string, RequestHandler>();
		const asks: Array<Record<string, unknown>> = [];
		const updates: Array<Record<string, unknown>> = [];
		const closeHandlers: Array<() => void> = [];
		let closed = false;
		const transport: AcpJsonRpcPeerTransport = {
			get closed() {
				return closed;
			},
			request: async (method, params) => {
				if (method !== "session/request_permission") throw new Error(`unexpected client request ${method}`);
				const ask = params as Record<string, unknown>;
				asks.push(ask);
				return answer(ask) as never;
			},
			notify: (method, params) => {
				const update = (params as { update?: Record<string, unknown> } | undefined)?.update;
				if (method === "session/update" && update !== undefined) updates.push(update);
			},
			onNotification: () => () => {},
			onRequest: (method, handler) => {
				handlers.set(method, handler);
				return () => handlers.delete(method);
			},
			onClose: (handler) => {
				closeHandlers.push(handler);
				return () => {};
			},
			close: () => {
				closed = true;
				for (const handler of closeHandlers) handler();
			},
		};
		const call = async (method: string, params: unknown): Promise<unknown> => {
			const handler = handlers.get(method);
			if (!handler) throw new Error(`no handler registered for ${method}`);
			return await handler(params);
		};
		return { transport, asks, updates, call };
	}

	/**
	 * Drives one turn that parks a real `bash` call on the real registry. Autonomy
	 * `default` asks for an execute call the policy does not recognize, and
	 * `npm run lint` is a repository script rather than a no-prompt runner, so the
	 * presentation the bridge attaches is the one the policy actually produced.
	 */
	async function askOnce(
		answer: (params: Record<string, unknown>) => unknown,
		command = "npm run lint",
		operatorText?: string,
		readRoots?: string[],
	) {
		const safety = createWorkerSafety({ cwd: process.cwd() });
		const registry = createRegistry({ safety, autonomy: () => "default" });
		registry.register(bashTool);
		const peer = fakeTransport(answer);
		let verdictKind = "";
		const chat: AcpServerChat = {
			submit: async () => {
				if (readRoots) {
					emit({
						type: "tool_execution_start",
						toolCallId: "call-1",
						toolName: "dispatch",
						args: { task: "Inspect the references" },
					});
					const result = await registry.requestReadRootApproval?.(readRoots, { toolCallId: "call-1" });
					verdictKind = result && "refused" in result ? result.refused : "approved";
					emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "dispatch", result, isError: false });
					return;
				}
				emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command } });
				const verdict = await registry.invoke({ tool: "bash", args: { command } }, { toolCallId: "call-1" });
				verdictKind = verdict.kind;
				emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result: verdict, isError: false });
			},
			cancel: () => {},
			onEvent: (handler) => {
				emit = handler;
				return () => {
					emit = () => {};
				};
			},
			isStreaming: () => false,
			getSessionId: () => null,
		};
		let emit: (event: unknown) => void = () => {};
		// The ledger the ask quotes the operator's request from: one typed message, read as the `task` row.
		const meta = { id: "session-1", cwd: process.cwd(), createdAt: "2026-11-22T00:00:00.000Z" };
		const ledger =
			operatorText === undefined
				? undefined
				: ({
						create: () => meta,
						current: () => meta,
						history: () => [meta],
						leafId: () => null,
						readEntries: () => [{ kind: "message", role: "user", turnId: "turn-1", payload: { operatorText } }],
					} as unknown as SessionContract);
		const served = servePancodeAcpAgent({
			transport: peer.transport,
			chat,
			...(ledger !== undefined ? { session: ledger } : {}),
			toolRegistry: registry,
			autonomy: () => "default",
			cwd: process.cwd(),
		});
		const init = (await peer.call("initialize", { protocolVersion: 1 })) as {
			agentCapabilities: { _meta: Record<string, unknown> };
		};
		const session = (await peer.call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
		const prompt = (await peer.call("session/prompt", {
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "run it" }],
		})) as { stopReason: string };
		peer.transport.close();
		strictEqual(await served, 0);
		return { init, ask: peer.asks[0], updates: peer.updates, prompt, verdictKind };
	}

	const deny = (): unknown => ({ outcome: { outcome: "selected", optionId: "reject-once" } });

	describe("contracts/acp attaches the decision facts it already computed to the permission ask", () => {
		it("names every dispatch root on the wire and never offers to grant a clipped list", async () => {
			const roots = Array.from({ length: 10 }, (_, i) => `/outside/directory-${i}`);
			const turn = await askOnce(deny, undefined, undefined, roots);
			const title = String((turn.ask?.toolCall as Record<string, unknown>).title);
			const facts = (turn.ask?._meta as Record<string, Record<string, unknown>>)["pancode/decision"];
			strictEqual(title, facts?.target);
			for (const root of roots) ok(title.includes(root));
			const oversized = await askOnce(
				deny,
				undefined,
				undefined,
				roots.map((path) => path + "x".repeat(80)),
			);
			strictEqual(oversized.ask, undefined);
			ok(oversized.verdictKind.includes("use the TUI"), oversized.verdictKind);
		});

		it("offers three options and announces their ids", async () => {
			const turn = await askOnce(deny);
			const options = turn.ask?.options as Array<{ optionId: string; name: string; kind: string }>;
			deepStrictEqual(
				options.map((option) => option.optionId),
				["allow-once", "reject-once", "reject-and-stop"],
			);
			deepStrictEqual(
				options.map((option) => option.kind),
				["allow_once", "reject_once", "reject_once"],
			);
			// The third option's label is the classifier's own `stop` action, not a
			// string invented at this seam.
			strictEqual(options[2]?.name, "Deny and stop");
			deepStrictEqual(turn.init.agentCapabilities._meta["pancode/decision"], {
				version: 1,
				meta: "pancode/decision",
				options: ["allow-once", "reject-once", "reject-and-stop", "allow-session-scope"],
			});
		});

		it("carries the tier, the copy, and the call target the ask used to discard", async () => {
			const turn = await askOnce(deny);
			const meta = (turn.ask?._meta as Record<string, Record<string, unknown>>)["pancode/decision"] ?? {};
			strictEqual(meta.version, 1);
			strictEqual(meta.tier, "workspace");
			strictEqual(meta.tierLabel, "Workspace authority");
			strictEqual(meta.semanticToken, "action");
			strictEqual(meta.actionClass, "execute");
			deepStrictEqual(meta.axis, { kind: "autonomy", level: "default" });
			deepStrictEqual(meta.origin, { kind: "main" });
			strictEqual(meta.exposure, "local");
			strictEqual(meta.reversibility, "limited");
			ok(String(meta.authorizationCopy).includes("one call to bash, which runs a command"));
			ok(String(meta.consequenceCopy).length > 0);
			ok(String(meta.reversibilityCopy).startsWith("Reversible:"));
			ok(String(meta.requestedByCopy).includes("autonomy level (default)"));
			ok(String(meta.target).includes("npm run lint"));
		});

		it("titles the ask with the clipped, redacted command", async () => {
			const secret = `ghp_0123456789${"a".repeat(26)}`;
			const turn = await askOnce(deny, `scancel 999999 && curl -H "Authorization: Bearer ${secret}" ${"x".repeat(400)}`);
			const title = String((turn.ask?.toolCall as Record<string, unknown>).title);
			ok(title.startsWith("scancel 999999 && curl"), title);
			ok(!title.includes(secret), title);
			ok(title.length <= 201, title);
			// The tool card the client already drew names the call the same way, so card and ask agree.
			const cards = turn.updates.filter((update) => String(update.sessionUpdate).startsWith("tool_call"));
			deepStrictEqual(
				cards.map((update) => update.title),
				cards.map(() => title),
			);
			ok(cards.length >= 2);
		});

		it("carries no credential from the operator's prompt in any request_permission field (M-53)", async () => {
			const token = `${"gh"}p_${"A1b2C3d4E5f6".repeat(3)}`;
			const command = `git push https://x-access-token:${token}@example.invalid/w61.git main && echo ${token}`;
			const turn = await askOnce(deny, command, `Call the bash tool once with exactly this command: \`${command}\``);
			const meta = (turn.ask?._meta as Record<string, Record<string, unknown>>)["pancode/decision"] ?? {};
			const task = meta.task as { text: string } | undefined;
			ok(task?.text.startsWith("Call the bash tool once"), JSON.stringify(task));
			const serialized = JSON.stringify(turn.ask);
			ok(!serialized.includes("ghp_"), serialized);
		});

		it("labels the allow option for the call it approves, kinds unchanged", async () => {
			const turn = await askOnce(deny, "scancel 999999");
			const meta = (turn.ask?._meta as Record<string, Record<string, unknown>>)["pancode/decision"] ?? {};
			strictEqual(meta.tier, "outward");
			const options = turn.ask?.options as Array<{ optionId: string; name: string; kind: string }>;
			strictEqual(options[0]?.kind, "allow_once");
			strictEqual(options[0]?.name, "Approve this outward call once");
		});

		it("denies the whole turn on reject-and-stop instead of only the request in front of the operator", async () => {
			const turn = await askOnce(() => ({ outcome: { outcome: "selected", optionId: "reject-and-stop" } }));
			strictEqual(turn.verdictKind, "blocked");
			strictEqual(turn.prompt.stopReason, "cancelled");
		});

		it("still denies only the presented request on reject-once", async () => {
			const turn = await askOnce(deny);
			strictEqual(turn.verdictKind, "blocked");
			strictEqual(turn.prompt.stopReason, "end_turn");
		});
	});
});

test("attach negotiates per client: a v1 client never gets a manifest or a v2 event, and --json stays v1 until --protocol 2", () => {
	const host = createAttachHost({
		session: {
			sessionId: () => "s1",
			transcript: () => [],
			status: () => ({ phase: "idle" }),
			pendingApprovals: () => [],
			resolveApproval: () => ({ status: "stale" }),
			say: () => ({ status: "accepted", via: "turn" }),
			ask: async () => ({ status: "answered", text: "a", truncated: false }),
			interrupt: () => ({ status: "refused", detail: "no run is active" }),
			brief: () => "I'm idle.",
			instruction: () => "speak for Panos",
		},
		consent: { ceiling: () => "pair", subscribe: () => () => {} },
		notice: () => {},
	});
	const client = (hello: Record<string, unknown>) => {
		const lines: Array<Record<string, unknown>> = [];
		const channel = host.connect({ send: (line) => lines.push(JSON.parse(line)), close: () => {} });
		channel.receive(JSON.stringify(hello));
		return { lines, send: (command: Record<string, unknown>) => channel.receive(JSON.stringify(command)) };
	};
	const v1 = client({ v: 1, type: "hello", role: "pair" });
	const v2 = client({ v: 2, type: "hello", role: "pair", label: "panvoice" });
	v1.send({ v: 1, type: "brief" });
	host.publish({ type: "event", kind: "run.completed", payload: { runId: "r" } });

	ok(v1.lines.every((line) => line.v === 1 && !("manifest" in line)));
	ok(!v1.lines.some((line) => line.type === "event" || line.type === "brief"));
	strictEqual(v1.lines.find((line) => line.type === "error")?.code, "unknown-type");
	deepStrictEqual(v2.lines.find((line) => line.type === "hello")?.manifest, {
		commands: [
			"hello",
			"brief",
			"ask",
			"talk",
			"talk.cancel",
			"approve",
			"deny",
			"reply",
			"page.ack",
			"say",
			"interrupt",
			"bye",
		],
		instruction: "speak for Panos",
	});
	ok(v2.lines.some((line) => line.v === 2 && line.type === "event"));

	const version = (args: string[]) => {
		const parsed = parseAttachArgs(args);
		return typeof parsed === "string" ? parsed : parsed.version;
	};
	strictEqual(version(["s1", "--json"]), 1);
	strictEqual(version(["s1", "--json", "--protocol", "2"]), 2);
	strictEqual(version(["s1"]), 2);
});

test("attach v2 forwards ask_user rounds with hello replay, validation refusals, first-answer-wins, role gating and v1 isolation", async () => {
	let overlayState: "closed" | "ask-user" = "closed";
	let overlayHandle: unknown = null;
	const askLifecycle = createOverlayAskUserLifecycle({
		tui: {} as never,
		getOverlayState: () => overlayState,
		setOverlayState: (state) => {
			overlayState = state as "closed" | "ask-user";
		},
		getOverlayHandle: () => overlayHandle,
		setOverlayHandle: (handle) => {
			overlayHandle = handle;
		},
		renderContextIsland: () => {},
		renderTaskIsland: () => {},
		requestRender: () => {},
		openAskUserOverlay: (): AskUserOverlaySession => {
			let resolver: ((result: AskUserResult) => void) | null = null;
			let activeQuestions: ReadonlyArray<AskUserQuestion> = [];
			return {
				setHidden: () => {},
				isHidden: () => false,
				focus: () => {},
				unfocus: () => {},
				isFocused: () => true,
				getBounds: () => undefined,
				ask: (questions) => {
					activeQuestions = questions;
					return new Promise<AskUserResult>((resolve) => {
						resolver = resolve;
					});
				},
				answerRound: (answers) => {
					if (!resolver || answers.length !== activeQuestions.length) return false;
					const resolve = resolver;
					resolver = null;
					resolve({ answers: [...answers] });
					return true;
				},
				cancel: () => {
					const resolve = resolver;
					resolver = null;
					resolve?.({ answers: [], cancelled: true });
				},
				close: () => {
					const resolve = resolver;
					resolver = null;
					resolve?.({ answers: [], cancelled: true });
				},
				hide: () => {},
				isWaiting: () => resolver === null,
			};
		},
	});
	const host = createAttachHost({
		session: {
			sessionId: () => "s1",
			transcript: () => [],
			status: () => ({ phase: "idle" }),
			pendingApprovals: () => [],
			resolveApproval: () => ({ status: "stale" }),
			pendingQuestions: () => {
				const open = askLifecycle.questionOnScreen();
				return open === null ? [] : [attachQuestionView(open)];
			},
			answerQuestion: (requestId, answers, by) =>
				askLifecycle.answerOnScreen(requestId, answers, { answeredBy: `attach:${by.clientId}` }),
			say: () => ({ status: "accepted", via: "turn" }),
			ask: async () => ({ status: "answered", text: "a", truncated: false }),
			interrupt: () => ({ status: "refused", detail: "no run is active" }),
			brief: () => "I'm idle.",
			instruction: () => "speak for Panos",
		},
		consent: { ceiling: () => "pair", subscribe: () => () => {} },
		notice: () => {},
	});
	askLifecycle.onQuestionOpened((view) => host.publish({ type: "question.open", request: attachQuestionView(view) }));
	askLifecycle.onQuestionClosed((event) =>
		host.publish({
			type: "question.closed",
			requestId: event.requestId,
			status: event.status,
			...(event.answeredBy !== undefined ? { answeredBy: event.answeredBy } : {}),
		}),
	);
	const client = (hello: Record<string, unknown>) => {
		const lines: Array<Record<string, unknown>> = [];
		const channel = host.connect({ send: (line) => lines.push(JSON.parse(line)), close: () => {} });
		channel.receive(JSON.stringify(hello));
		return { lines, send: (command: Record<string, unknown>) => channel.receive(JSON.stringify(command)) };
	};
	const v1 = client({ v: 1, type: "hello", role: "pair" });
	const observer = client({ v: 2, type: "hello", role: "observer" });
	const approver = client({ v: 2, type: "hello", role: "approver" });

	const round = askLifecycle.handler(
		[
			{
				question: "Which stores?",
				options: [{ label: "Postgres" }, { label: "SQLite" }],
				multi_select: true,
			},
			{
				question: "Deploy now?",
				options: [{ label: "Yes" }, { label: "No" }],
				fixedChoices: true,
			},
		],
		{ toolCallId: "tc1", turnId: "t1" },
	);
	await new Promise((resolve) => setTimeout(resolve, 0));

	const open = approver.lines.find((line) => line.type === "question.open") as
		| { request: { requestId: string; questions: unknown[] } }
		| undefined;
	ok(open !== undefined);
	strictEqual(open.request.questions.length, 2);

	const lateV2 = client({ v: 2, type: "hello", role: "pair" });
	const lateV1 = client({ v: 1, type: "hello", role: "pair" });
	ok(lateV2.lines.some((line) => line.type === "question.open"));
	ok(!lateV1.lines.some((line) => line.type === "question.open"));

	v1.send({ v: 1, type: "reply", requestId: open.request.requestId, answers: [{ options: ["Postgres"] }] });
	strictEqual(v1.lines.at(-1)?.code, "unknown-type");

	observer.send({
		v: 2,
		type: "reply",
		requestId: open.request.requestId,
		answers: [{ options: ["Postgres"] }, { options: ["Yes"] }],
	});
	strictEqual(observer.lines.at(-1)?.code, "forbidden");

	approver.send({ v: 2, type: "reply", requestId: open.request.requestId, answers: [{ options: ["Postgres"] }] });
	strictEqual(approver.lines.at(-1)?.code, "refused");
	approver.send({
		v: 2,
		type: "reply",
		requestId: open.request.requestId,
		answers: [{ options: ["MySQL"] }, { options: ["Yes"] }],
	});
	strictEqual(approver.lines.at(-1)?.code, "refused");
	approver.send({
		v: 2,
		type: "reply",
		requestId: open.request.requestId,
		answers: [{ options: ["Postgres"] }, { text: "later" }],
	});
	strictEqual(approver.lines.at(-1)?.code, "refused");
	approver.send({
		v: 2,
		type: "reply",
		requestId: open.request.requestId,
		answers: [{ options: ["Postgres"] }, { options: ["Yes", "No"] }],
	});
	strictEqual(approver.lines.at(-1)?.code, "refused");

	approver.send({
		v: 2,
		type: "reply",
		requestId: open.request.requestId,
		answers: [{ options: ["SQLite", "Postgres"], text: "replica" }, { options: ["Yes"] }],
	});
	strictEqual(approver.lines.find((line) => line.type === "ok" && line.command === "reply")?.detail, "answered");

	lateV2.send({
		v: 2,
		type: "reply",
		requestId: open.request.requestId,
		answers: [{ options: ["Postgres"] }, { options: ["No"] }],
	});
	strictEqual(lateV2.lines.at(-1)?.code, "stale");

	const closed = lateV2.lines.find((line) => line.type === "question.closed");
	deepStrictEqual(closed, {
		v: 2,
		type: "question.closed",
		requestId: open.request.requestId,
		status: "answered",
		answeredBy: "attach:c3",
	});
	ok(!v1.lines.some((line) => line.type === "question.open" || line.type === "question.closed"));

	const result = await round;
	deepStrictEqual(result.answers, [
		{
			question: "Which stores?",
			answer: "Postgres; SQLite; replica",
			options: ["Postgres", "SQLite"],
			value: "replica",
		},
		{ question: "Deploy now?", answer: "Yes", options: ["Yes"] },
	]);
	host.close("done");
	askLifecycle.dispose();
});

test("composeAttachBrief formats duration, last turn outcome, tool count, and cleaned first sentence", () => {
	const base = { plan: null, operatorTasks: [], workers: [], jobs: [], approval: null };
	const brief = (overrides: Omit<Parameters<typeof composeAttachBrief>[0], keyof typeof base>) =>
		composeAttachBrief({ ...base, ...overrides });
	strictEqual(
		brief({
			phase: "idle",
			phaseDurationMs: 125_000,
			lastTurn: {
				stopReason: "stop",
				toolCount: 3,
				lastResponse: "I updated `src/cli/session.ts` to expose `attachAvailable`. All tests pass.",
			},
		}),
		"I've been idle for 2 minutes. The last turn finished after 3 tool calls. Last reply: I updated session.ts to expose attachAvailable.",
	);
	strictEqual(
		brief({
			phase: "thinking",
			phaseDurationMs: 18_000,
			lastTurn: { stopReason: "stop", toolCount: 1, lastResponse: `**Done** with ${"a".repeat(90)}` },
		}),
		`I've been working for 18 seconds. The last turn finished after 1 tool call. Last reply: Done with ${"a".repeat(69)}…`,
	);
	strictEqual(
		brief({ phase: "idle", phaseDurationMs: 400, lastTurn: { stopReason: "error", toolCount: 0, lastResponse: null } }),
		"I've been idle for less than a second. The last turn failed with no tool calls.",
	);
	strictEqual(
		brief({ phase: "idle", phaseDurationMs: 60_000, lastTurn: { stopReason: "aborted", toolCount: 2 } }),
		"I've been idle for 1 minute. The last turn was cancelled after 2 tool calls.",
	);
});

test("createAttachController passes thinkingLevel off on v2 ask and scopes brief reply to the last completed turn", async () => {
	const bus = createTelemetryHub();
	const clock = 1_700_000_000_000;
	const isoAgo = (ms: number) => new Date(clock - ms).toISOString();
	let streaming = false;
	let lastSummary: Pick<TurnSummary, "stopReason" | "toolCount"> | null = null;
	let entries: SessionEntry[] = [];
	let capturedAskOptions: SideQuestionOptions | undefined;
	let acceptConnection: ((connection: AttachConnection) => AttachChannel) | null = null;
	const transport = (): AttachTransport => ({
		listen: async (accept) => {
			acceptConnection = accept;
			return { address: "mem://attach-test", close: () => {} };
		},
	});
	const controller = createAttachController({
		bus,
		chat: {
			submit: async () => {},
			steer: () => false,
			isStreaming: () => streaming,
			turnPreparation: () => ({ phase: "idle", since: 0, stage: null }),
			getSessionId: () => "s-ctrl",
			askSideQuestion: async (_question, options) => {
				capturedAskOptions = options;
				return { status: "answered", text: "Answered." };
			},
			interruptRefusal: () => null,
			cancel: () => {},
		},
		session: {
			readEntries: () => entries,
			leafId: () => entries.at(-1)?.turnId ?? null,
			current: () =>
				({ id: "s-ctrl", cwd: process.cwd(), createdAt: isoAgo(600_000) }) as ReturnType<SessionContract["current"]>,
		},
		cards: () => ({ cardOnScreen: () => null, answerOnScreen: () => false, onCardShown: () => () => {} }),
		notice: () => {},
		showTurn: () => {},
		getLastTurnSummary: () => lastSummary,
		now: () => clock,
		transport,
	});
	const emitStatus = (phase: string, prevPhase: string, agoMs: number, elapsedFromStart: number) =>
		bus.emit("agent.status_changed", {
			runId: "s-ctrl",
			phase: phase as "idle",
			prevPhase: prevPhase as "idle",
			at: clock - agoMs,
			elapsedFromStart,
			watchdogTier: 0,
		});
	try {
		await controller.admit("pair");
		ok(acceptConnection !== null);
		const events: Array<Record<string, unknown>> = [];
		const channel = (acceptConnection as (connection: AttachConnection) => AttachChannel)({
			send: (line) => events.push(JSON.parse(line) as Record<string, unknown>),
			close: () => {},
		});
		channel.receive(JSON.stringify({ v: 2, type: "hello", role: "pair", label: "panvoice" }));
		const askBrief = (): string => {
			events.length = 0;
			channel.receive(JSON.stringify({ v: 2, type: "brief" }));
			const brief = events.find((event) => event.type === "brief");
			ok(brief !== undefined && typeof brief.text === "string");
			return brief.text;
		};

		entries = [
			{
				kind: "message",
				turnId: "t1",
				parentTurnId: null,
				timestamp: isoAgo(140_000),
				role: "user",
				payload: "Update session list",
			},
			{
				kind: "message",
				turnId: "t2",
				parentTurnId: "t1",
				timestamp: isoAgo(125_000),
				role: "assistant",
				payload: { content: [{ type: "text", text: "Updated `src/cli/session.ts`. Done." }], stopReason: "stop" },
			},
		];
		lastSummary = { stopReason: "stop", toolCount: 2 };
		// Before any status change (e.g. right after /resume), idle duration falls back to the leaf timestamp.
		strictEqual(
			askBrief(),
			"I've been idle for 2 minutes. The last turn finished after 2 tool calls. Last reply: Updated session.ts.",
		);

		emitStatus("thinking", "idle", 140_000, 0);
		emitStatus("ended", "thinking", 125_000, 15_000);
		// Settling from ended to idle 5s later must keep the turn-end idle start time.
		emitStatus("idle", "ended", 120_000, 0);
		strictEqual(
			askBrief(),
			"I've been idle for 2 minutes. The last turn finished after 2 tool calls. Last reply: Updated session.ts.",
		);

		streaming = true;
		entries = [
			...entries,
			{ kind: "message", turnId: "t3", parentTurnId: "t2", timestamp: isoAgo(14_000), role: "user", payload: "Next step" },
		];
		emitStatus("writing", "idle", 4_000, 10_000);
		strictEqual(
			askBrief(),
			"I've been working for 14 seconds. The last turn finished after 2 tool calls. Last reply: Updated session.ts.",
		);

		streaming = false;
		emitStatus("ended", "writing", 9_000, 5_000);
		lastSummary = { stopReason: "error", toolCount: 1 };
		const failedBrief = askBrief();
		strictEqual(failedBrief, "I've been idle for 9 seconds. The last turn failed after 1 tool call.");
		ok(!failedBrief.includes("Updated session.ts"));

		events.length = 0;
		channel.receive(JSON.stringify({ v: 2, type: "ask", question: "What changed?" }));
		await immediate();
		strictEqual(capturedAskOptions?.thinkingLevel, "off");
		strictEqual(events.find((event) => event.type === "answer")?.status, "answered");
	} finally {
		controller.dispose();
	}
});

/** An attach controller whose comms manager runs the real side round against a faux model. */
async function commsAttachFixture(tokensPerSecond: number) {
	const faux = registerEngineFauxProvider({ api: "comms-fixture", models: [{ id: "chat" }], tokensPerSecond });
	const reply = (...content: Array<Record<string, unknown>>) =>
		({
			role: "assistant",
			content,
			api: "comms-fixture",
			provider: "fixture",
			model: "chat",
			stopReason: "stop",
			timestamp: Date.now(),
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		}) as never;
	const bus = createTelemetryHub();
	const requests: CommsRoundRequest[] = [];
	/** Every call that reaches the main loop. */
	const mainLoop: string[] = [];
	const state = {
		streaming: false,
		entries: [
			{ kind: "message", turnId: "t1", parentTurnId: null, timestamp: "", role: "user", payload: "Update session list" },
		] as SessionEntry[],
	};
	let accept: ((connection: AttachConnection) => AttachChannel) | null = null;
	const controller = createAttachController({
		bus,
		chat: {
			submit: async (text, options) => {
				mainLoop.push(`submit:${text}`);
				options?.onAdmitted?.();
			},
			steer: (text) => mainLoop.push(`steer:${text}`) > 0,
			isStreaming: () => state.streaming,
			turnPreparation: () => ({ phase: "idle", since: 0, stage: null }),
			getSessionId: () => "s-comms",
			askSideQuestion: async () => ({ status: "refused", reason: "unused" }),
			interruptRefusal: () => null,
			cancel: () => void mainLoop.push("cancel"),
		},
		comms: {
			chat: {
				activeTurnId: () => "turn-7",
				commsRound: async (request) => {
					requests.push(request);
					try {
						const result = await runOutOfTurnRound({
							model: faux.getModel("chat") as never,
							messages: [],
							thinkingLevel: "off",
							systemPrompt: request.systemPrompt,
							userText: request.userText,
							...(request.tools ? { tools: request.tools } : {}),
							...(request.signal ? { signal: request.signal } : {}),
							...(request.onDelta ? { onDelta: request.onDelta } : {}),
							...(request.onToolCallStart ? { onToolCallStart: request.onToolCallStart } : {}),
						});
						return { status: result.aborted ? "aborted" : "answered", text: result.text, toolCalls: result.toolCalls ?? [] };
					} catch (error) {
						return { status: "failed", reason: String(error) };
					}
				},
			},
		},
		session: {
			readEntries: () => state.entries,
			leafId: () => state.entries.at(-1)?.turnId ?? null,
			current: () => ({ id: "s-comms", cwd: process.cwd(), createdAt: "" }) as ReturnType<SessionContract["current"]>,
		},
		cards: () => ({ cardOnScreen: () => null, answerOnScreen: () => false, onCardShown: () => () => {} }),
		notice: () => {},
		showTurn: () => {},
		getLastTurnSummary: () => null,
		transport: () => ({
			listen: async (onConnection) => {
				accept = onConnection;
				return { address: "mem://comms-test", close: () => {} };
			},
		}),
	});
	await controller.admit("pair");
	return {
		controller,
		faux,
		reply,
		bus,
		requests,
		mainLoop,
		state,
		client(role: "observer" | "approver" | "pair") {
			const events: Array<Record<string, unknown>> = [];
			const channel = (accept as unknown as (connection: AttachConnection) => AttachChannel)({
				send: (line) => events.push(JSON.parse(line) as Record<string, unknown>),
				close: () => {},
			});
			const send = (command: Record<string, unknown>) => channel.receive(JSON.stringify({ v: 2, ...command }));
			send({ type: "hello", role });
			return { events, send, of: (id: string, type: string) => events.filter((e) => e.id === id && e.type === type) };
		},
		async until(done: () => boolean) {
			for (let waited = 0; waited < 3_000 && !done(); waited += 5) await sleep(5);
			ok(done(), "the awaited attach event never arrived");
		},
		dispose() {
			controller.dispose();
			faux.unregister();
		},
	};
}

test("attach talk streams clauses then one done, steers through the say door, stops on cancel and refuses an observer", async () => {
	const fx = await commsAttachFixture(400);
	try {
		const long = Array.from({ length: 40 }, (_, n) => `Sentence number ${n} of a long answer.`).join(" ");
		const pad = "carefully ".repeat(30);
		fx.faux.setResponses([
			fx.reply({ type: "text", text: "ready" }),
			fx.reply({ type: "text", text: "All good here. The tests pass, and I am idle." }),
			fx.reply(
				{ type: "text", text: "I'll add that now." },
				{ type: "toolCall", id: "call-1", name: "steer", arguments: { instruction: "Add a parser test." } },
			),
			fx.reply({ type: "text", text: long }),
			fx.reply({
				type: "toolCall",
				id: "call-2",
				name: "steer",
				arguments: { instruction: `Refactor parser ${pad}now.` },
			}),
			fx.reply(
				{ type: "text", text: "I'll do that." },
				{ type: "toolCall", id: "call-3", name: "steer", arguments: { instruction: `Delete repo ${pad}now.` } },
			),
		]);
		const pair = fx.client("pair");
		const approver = fx.client("approver");
		const observer = fx.client("observer");
		const commands = (client: typeof pair) =>
			(client.events.find((event) => event.type === "hello")?.manifest as { commands: string[] }).commands;
		ok(commands(pair).includes("talk") && commands(pair).includes("talk.cancel"));
		ok(commands(approver).includes("talk"));
		ok(!commands(observer).some((command) => command.startsWith("talk")));
		await fx.until(() => fx.requests.length === 1 && fx.faux.getPendingResponseCount() === 5);

		pair.send({ type: "talk", id: "t1", text: "How is it going?", channel: "voice" });
		await fx.until(() => pair.of("t1", "talk.done").length === 1);
		deepStrictEqual(
			pair.of("t1", "talk.delta").map((event) => event.text),
			["All good here.", "The tests pass, and I am idle."],
		);
		deepStrictEqual(pair.of("t1", "talk.done"), [
			{ v: 2, type: "talk.done", id: "t1", text: "All good here. The tests pass, and I am idle.", action: "answered" },
		]);
		ok(fx.requests.length >= 2);
		ok(fx.requests.every((req) => req.thinkingLevel === "off"));
		deepStrictEqual(fx.mainLoop, []);

		pair.send({ type: "talk", id: "t2", text: "Add a test for the parser.", channel: "text" });
		await fx.until(() => pair.of("t2", "talk.done").length === 1);
		deepStrictEqual(pair.of("t2", "talk.done"), [
			{ v: 2, type: "talk.done", id: "t2", text: "I'll add that now.", action: "steered", turnId: "turn-7" },
		]);
		deepStrictEqual(fx.mainLoop, ["submit:Add a parser test."]);

		pair.send({ type: "talk", id: "t3", text: "Tell me everything.", channel: "voice" });
		await fx.until(() => pair.of("t3", "talk.delta").length > 0);
		// A second concurrent talk on the same client is refused with its own id while t3 keeps running.
		pair.send({ type: "talk", id: "t3b", text: "Wait, also this.", channel: "voice" });
		strictEqual(pair.of("t3b", "error")[0]?.code, "refused");
		strictEqual(pair.of("t3b", "error")[0]?.id, "t3b");
		pair.send({ type: "talk.cancel", id: "t3" });
		const streamed = pair.of("t3", "talk.delta").map((event) => event.text);
		await fx.until(() => pair.of("t3", "talk.done").length === 1);
		// Nothing after the cancel: the done carries exactly what was already streamed.
		deepStrictEqual(
			pair.of("t3", "talk.delta").map((event) => event.text),
			streamed,
		);
		strictEqual(pair.of("t3", "talk.done")[0]?.text, streamed.join(" "));
		ok(streamed.join(" ").length < long.length);
		pair.send({ type: "talk.cancel", id: "t3" });
		strictEqual(pair.of("t3", "error").length, 0);

		// Barge-in after "On it." stops deltas but lets the steer finish and reports steered.
		pair.send({ type: "talk", id: "t5", text: "Refactor the parser.", channel: "voice" });
		await fx.until(() => pair.of("t5", "talk.delta").length === 1);
		pair.send({ type: "talk.cancel", id: "t5" });
		await fx.until(() => pair.of("t5", "talk.done").length === 1);
		deepStrictEqual(pair.of("t5", "talk.done"), [
			{ v: 2, type: "talk.done", id: "t5", text: "On it.", action: "steered", turnId: "turn-7" },
		]);
		strictEqual(fx.mainLoop.length, 2);

		// Demotion to approver mid-talk refuses the steer when the tool call finishes.
		pair.send({ type: "talk", id: "t6", text: "Delete the repo.", channel: "voice" });
		await fx.until(() => pair.of("t6", "talk.delta").length === 1);
		await fx.controller.admit("approver");
		await fx.until(() => pair.of("t6", "talk.done").length === 1);
		strictEqual(pair.of("t6", "talk.done")[0]?.action, "answered");
		strictEqual(fx.mainLoop.length, 2);

		observer.send({ type: "talk", id: "t4", text: "Hello?", channel: "voice" });
		const refused = observer.events.find((event) => event.type === "error");
		strictEqual(refused?.code, "forbidden");
		strictEqual(refused?.command, "talk");
		strictEqual(refused?.id, "t4");
		strictEqual(fx.requests.length, 6);
	} finally {
		fx.dispose();
	}
});

test("attach warms the comms prompt at hello and again when a run settles, and a check-in never touches the main loop", async () => {
	const fx = await commsAttachFixture(0);
	try {
		fx.faux.setResponses([
			fx.reply({ type: "text", text: "ready" }),
			fx.reply({ type: "text", text: "I'm on the next step." }),
			fx.reply({ type: "text", text: "ready" }),
		]);
		const settle = () =>
			fx.bus.emit("agent.status_changed", {
				runId: "s-comms",
				phase: "idle",
				prevPhase: "writing" as "idle",
				at: Date.now(),
				elapsedFromStart: 0,
				watchdogTier: 0,
			});
		fx.client("observer");
		await sleep(10);
		strictEqual(fx.requests.length, 0);

		const pair = fx.client("pair");
		await fx.until(() => fx.requests.length === 1);
		const warm = fx.requests[0] as CommsRoundRequest;
		strictEqual(warm.maxTokens, 1);
		ok(warm.systemPrompt.startsWith("You are Panos, the orchestrator running this PanCode session"));
		ok(warm.systemPrompt.endsWith("Operator: Update session list"));
		deepStrictEqual(
			warm.tools?.map((tool) => tool.name),
			["steer"],
		);
		fx.client("approver");
		await sleep(10);
		strictEqual(fx.requests.length, 1);

		// A settle before any talk on this attach does not spend a rewarm call.
		fx.state.entries = [
			...fx.state.entries,
			{
				kind: "message",
				turnId: "t2",
				parentTurnId: "t1",
				timestamp: "",
				role: "assistant",
				payload: { content: [{ type: "text", text: "Listing sessions now." }], stopReason: "stop" },
			},
		];
		settle();
		await sleep(10);
		strictEqual(fx.requests.length, 1);

		// A run is going and has moved the transcript: the check-in reads the cached prompt and says what is new after it.
		fx.state.streaming = true;
		pair.send({ type: "talk", id: "t1", text: "What are you working on?", channel: "text" });
		await fx.until(() => pair.of("t1", "talk.done").length === 1);
		const talk = fx.requests[1] as CommsRoundRequest;
		strictEqual(talk.systemPrompt, warm.systemPrompt);
		ok(talk.userText.includes("Since the session context was written:\nPanos: Listing sessions now."));
		ok(talk.userText.endsWith("The operator typed, on the text channel: What are you working on?"));
		strictEqual(pair.of("t1", "talk.done")[0]?.action, "answered");
		deepStrictEqual(fx.mainLoop, []);

		fx.state.streaming = false;
		settle();
		await fx.until(() => fx.requests.length === 3);
		strictEqual(fx.requests[2]?.maxTokens, 1);
		ok(fx.requests[2]?.systemPrompt.endsWith("Operator: Update session list\nPanos: Listing sessions now."));
		settle();
		await sleep(10);
		strictEqual(fx.requests.length, 3);
		deepStrictEqual(fx.mainLoop, []);
	} finally {
		fx.dispose();
	}
});

test("session list --json and session inspect --json agree on attachAvailable without exposing ceiling", async () => {
	const isolated = await isolatePancodeEnv("pancode-session-attach-avail-");
	const liveDir = path.join(pancodeStateDir(), "live");
	mkdirSync(liveDir, { recursive: true });
	const nowIso = new Date().toISOString();
	for (const id of ["sess-open", "sess-closed"]) {
		writeFileSync(
			path.join(liveDir, `${id}.json`),
			JSON.stringify({
				schema: 1,
				id,
				cwd: process.cwd(),
				cwdHash: "deadbeef",
				host: hostname(),
				pid: process.pid,
				birth: null,
				startedAt: nowIso,
				at: nowIso,
				surface: "tui",
				version: "0.9.9-rc.1",
				user: "tester",
			}),
		);
	}
	writeFileSync(path.join(liveDir, "sess-open.attach.sock"), "");
	const capture = async (args: ReadonlyArray<string>): Promise<Record<string, unknown>> => {
		const chunks: string[] = [];
		const originalWrite = process.stdout.write.bind(process.stdout);
		process.stdout.write = ((chunk: unknown) => {
			chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
			return true;
		}) as typeof process.stdout.write;
		try {
			strictEqual(await runSessionCommand(args), 0);
		} finally {
			process.stdout.write = originalWrite;
		}
		return JSON.parse(chunks.join("")) as Record<string, unknown>;
	};
	try {
		const listed = (await capture(["list", "--json"])) as {
			sessions: Array<{ id: string; attachAvailable: boolean } & Record<string, unknown>>;
		};
		const byId = new Map(listed.sessions.map((entry) => [entry.id, entry]));
		for (const [id, expected] of [
			["sess-open", true],
			["sess-closed", false],
		] as const) {
			const row = byId.get(id);
			ok(row !== undefined);
			strictEqual(row.attachAvailable, expected);
			strictEqual("ceiling" in row, false);
			strictEqual("attachCeiling" in row, false);
			const inspected = (await capture(["inspect", id, "--json"])) as { session: { attachAvailable: boolean } };
			strictEqual(inspected.session.attachAvailable, row.attachAvailable);
		}
	} finally {
		isolated.restore();
	}
});

test("attach v2 page event delivers to pair/approver, skips observer/v1, replays after hello, removes on first ack, ignores later acks, drops expired pages, and gates page_operator", async () => {
	let clock = 1_700_000_000_000;
	let acceptConnection: ((connection: AttachConnection) => AttachChannel) | null = null;
	const appended: Array<{ customType?: string; display?: boolean; data?: unknown }> = [];
	const notices: string[] = [];
	const bus = createTelemetryHub();
	const controller = createAttachController({
		bus,
		chat: {
			submit: async () => {},
			steer: () => false,
			isStreaming: () => false,
			turnPreparation: () => ({ phase: "idle", since: 0 }),
			getSessionId: () => "s-page",
			askSideQuestion: async () => ({ status: "answered", text: "ok", truncated: false }),
			interruptRefusal: () => null,
			cancel: () => {},
		},
		session: {
			readEntries: () => [],
			leafId: () => "t-leaf",
			current: () =>
				({
					id: "s-page",
					cwd: process.cwd(),
					createdAt: new Date(clock).toISOString(),
					lastActivityAt: new Date(clock).toISOString(),
				}) as ReturnType<SessionContract["current"]>,
			appendEntry: (entry) => {
				if (entry.kind === "custom") appended.push(entry);
				return { ...entry, turnId: "t-note", timestamp: new Date(clock).toISOString() } as SessionEntry;
			},
		},
		cards: () => ({
			cardOnScreen: () => null,
			answerOnScreen: () => false,
			onCardShown: () => () => {},
		}),
		notice: (_level, text) => notices.push(text),
		showTurn: () => {},
		getLastTurnSummary: () => null,
		now: () => clock,
		transport: (): AttachTransport => ({
			listen: async (accept) => {
				acceptConnection = accept;
				return { address: "mem://s-page", close: () => {} };
			},
		}),
	});
	const connect = (hello: Record<string, unknown>) => {
		ok(acceptConnection !== null);
		const lines: Array<Record<string, unknown>> = [];
		const channel = (acceptConnection as (connection: AttachConnection) => AttachChannel)({
			send: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
			close: () => {},
		});
		channel.receive(JSON.stringify(hello));
		return {
			lines,
			send: (command: Record<string, unknown>) => channel.receive(JSON.stringify(command)),
			disconnect: () => channel.disconnected(),
		};
	};
	try {
		// Gate: closed and observer ceilings must not allow paging.
		strictEqual(controller.pagePort.canPage(), false);
		await controller.admit("observer");
		strictEqual(controller.pagePort.canPage(), false);
		await controller.admit("pair");
		strictEqual(controller.pagePort.canPage(), true);

		const pair = connect({ v: 2, type: "hello", role: "pair", label: "panvoice" });
		const observer = connect({ v: 2, type: "hello", role: "observer" });
		const v1 = connect({ v: 1, type: "hello", role: "pair" });

		const pairManifest = pair.lines.find((line) => line.type === "hello")?.manifest as { commands: string[] } | undefined;
		const observerManifest = observer.lines.find((line) => line.type === "hello")?.manifest as
			| { commands: string[] }
			| undefined;
		ok(pairManifest?.commands.includes("page.ack"));
		ok(!observerManifest?.commands.includes("page.ack"));

		const tool = createPageOperatorTool(controller.pagePort);
		// Over-200-char text is refused with the limit, never truncated.
		const tooLong = await tool.run({ text: "x".repeat(201), urgency: "normal" }, { turnId: "run-1" });
		strictEqual(tooLong.kind, "error");
		ok(tooLong.message.includes("200"));

		// First page in run-1 reaches pair live, skips observer and v1.
		const first = await tool.run({ text: "Build is green, ready for review.", urgency: "normal" }, { turnId: "run-1" });
		strictEqual(first.kind, "ok");
		ok(first.output.includes("delivered live"));

		const pageEvent = pair.lines.find((line) => line.type === "page");
		ok(pageEvent !== undefined);
		strictEqual(pageEvent.v, 2);
		const pageId = `pg${clock.toString(36)}-1`;
		strictEqual(pageEvent.pageId, pageId);
		strictEqual(pageEvent.text, "Build is green, ready for review.");
		strictEqual(pageEvent.urgency, "normal");
		strictEqual(pageEvent.ts, clock);
		strictEqual(pageEvent.expiresAt, clock + 3_600_000);
		strictEqual(pageEvent.runId, "run-1");
		ok(parseAttachEvent(JSON.stringify(pageEvent)) !== null);
		strictEqual(parseAttachEvent(JSON.stringify({ v: 2, type: "page.ack", pageId })), null);
		strictEqual(parseAttachEvent(JSON.stringify({ ...pageEvent, v: 1 })), null);

		ok(!observer.lines.some((line) => line.type === "page"));
		ok(!v1.lines.some((line) => line.type === "page"));

		// Second page in the same run is refused.
		const secondSameRun = await tool.run({ text: "One more thing", urgency: "low" }, { turnId: "run-1" });
		strictEqual(secondSameRun.kind, "error");
		ok(secondSameRun.message.includes("already paged this run"));

		// Late joiner (pair or approver) receives unacked page right after hello; observer does not.
		const lateApprover = connect({ v: 2, type: "hello", role: "approver" });
		strictEqual(lateApprover.lines[0]?.type, "hello");
		strictEqual(lateApprover.lines[1]?.type, "page");
		strictEqual(lateApprover.lines[1]?.pageId, pageId);

		// Observer cannot ack.
		observer.send({ v: 2, type: "page.ack", pageId });
		strictEqual(observer.lines.at(-1)?.code, "forbidden");

		// First ack removes the page and records one ledger note; second ack is ignored without an error.
		pair.send({ v: 2, type: "page.ack", pageId });
		strictEqual(appended.length, 1);
		strictEqual(appended[0]?.customType, OPERATOR_PAGE_ENTRY);
		deepStrictEqual(appended[0]?.data, { text: "Paged the operator: Build is green, ready for review." });
		ok(notices.includes("Paged the operator: Build is green, ready for review."));

		const beforeSecondAck = lateApprover.lines.length;
		lateApprover.send({ v: 2, type: "page.ack", pageId });
		strictEqual(lateApprover.lines.length, beforeSecondAck);
		strictEqual(appended.length, 1);

		const afterAckJoiner = connect({ v: 2, type: "hello", role: "pair" });
		ok(!afterAckJoiner.lines.some((line) => line.type === "page"));

		// Queued when no pair/approver clients are connected, and expired pages are never replayed.
		pair.disconnect();
		lateApprover.disconnect();
		afterAckJoiner.disconnect();
		const queued = await tool.run({ text: "Waiting on approval.", urgency: "high" }, { turnId: "run-2" });
		strictEqual(queued.kind, "ok");
		ok(queued.output.includes("queued"));

		clock += 3_600_000;
		const afterExpiryJoiner = connect({ v: 2, type: "hello", role: "pair" });
		ok(!afterExpiryJoiner.lines.some((line) => line.type === "page"));
	} finally {
		controller.dispose();
	}
});

test("attach pair say, talk, and steer mark turns operatorAuthored while observer and approver stay refused", async () => {
	let streaming = false;
	let acceptConnection: ((connection: AttachConnection) => AttachChannel) | null = null;
	const submits: Array<{ origin?: string; operatorAuthored?: boolean }> = [];
	const steers: Array<{ origin?: string; operatorAuthored?: boolean }> = [];
	const bus = createTelemetryHub();
	const controller = createAttachController({
		bus,
		chat: {
			submit: async (_text, options) => {
				submits.push({
					...(options?.origin !== undefined ? { origin: options.origin } : {}),
					...(options?.operatorAuthored !== undefined ? { operatorAuthored: options.operatorAuthored } : {}),
				});
				options?.onAdmitted?.();
			},
			steer: (_text, _display, origin, options) => {
				steers.push({
					...(origin !== undefined ? { origin } : {}),
					...(options?.operatorAuthored !== undefined ? { operatorAuthored: options.operatorAuthored } : {}),
				});
				return true;
			},
			isStreaming: () => streaming,
			turnPreparation: () => ({ phase: "idle", since: 0 }),
			getSessionId: () => "s-auth",
			askSideQuestion: async () => ({ status: "answered", text: "ok", truncated: false }),
			interruptRefusal: () => null,
			cancel: () => {},
		},
		comms: {
			chat: {
				activeTurnId: () => "t-1",
				commsRound: async (request) => {
					if (request.maxTokens === 1) return { status: "answered", text: "ready", toolCalls: [] };
					return {
						status: "answered",
						text: "On it.",
						toolCalls: [{ name: "steer", arguments: { instruction: "Create the file." } }],
					};
				},
			},
		},
		cards: () => ({ cardOnScreen: () => null, answerOnScreen: () => false, onCardShown: () => () => {} }),
		notice: () => {},
		showTurn: () => {},
		getLastTurnSummary: () => null,
		transport: (): AttachTransport => ({
			listen: async (accept) => {
				acceptConnection = accept;
				return { address: "mem://s-auth", close: () => {} };
			},
		}),
	});
	const connect = (role: "pair" | "approver" | "observer", label?: string) => {
		ok(acceptConnection !== null);
		const lines: Array<Record<string, unknown>> = [];
		const channel = (acceptConnection as (connection: AttachConnection) => AttachChannel)({
			send: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
			close: () => {},
		});
		channel.receive(JSON.stringify({ v: 2, type: "hello", role, ...(label ? { label } : {}) }));
		return { lines, send: (cmd: Record<string, unknown>) => channel.receive(JSON.stringify({ v: 2, ...cmd })) };
	};
	try {
		await controller.admit("pair");
		const pair = connect("pair", "PanVoice");
		const approver = connect("approver");
		const observer = connect("observer");

		observer.send({ type: "say", text: "do work" });
		strictEqual(observer.lines.at(-1)?.code, "forbidden");
		approver.send({ type: "say", text: "do work" });
		strictEqual(approver.lines.at(-1)?.code, "forbidden");
		approver.send({ type: "talk", id: "ap1", channel: "text", text: "do work" });
		for (let i = 0; i < 20 && !approver.lines.some((line) => line.type === "talk.done"); i += 1) await immediate();
		strictEqual(approver.lines.find((line) => line.type === "talk.done")?.action, "answered");
		strictEqual(submits.length, 0);
		strictEqual(steers.length, 0);

		pair.send({ type: "say", text: "Create ~/probe.txt" });
		for (let i = 0; i < 20 && submits.length < 1; i += 1) await immediate();
		deepStrictEqual(submits[0], { origin: "attach pair c1 (PanVoice)", operatorAuthored: true });

		streaming = true;
		pair.send({ type: "say", text: "Add hello inside" });
		deepStrictEqual(steers[0], { origin: "attach pair c1 (PanVoice)", operatorAuthored: true });

		streaming = false;
		pair.send({ type: "talk", id: "pr1", channel: "voice", text: "Create the file." });
		for (let i = 0; i < 20 && !pair.lines.some((line) => line.type === "talk.done"); i += 1) await immediate();
		strictEqual(pair.lines.find((line) => line.type === "talk.done")?.action, "steered");
		deepStrictEqual(submits[1], { origin: "attach pair c1 (PanVoice)", operatorAuthored: true });
	} finally {
		controller.dispose();
	}
});

test("attach host publishes spliced parallel tool results once without re-emitting tail blocks and resets on compaction", async () => {
	let acceptConnection: ((connection: AttachConnection) => AttachChannel) | null = null;
	let entries: SessionEntry[] = [];
	const bus = createTelemetryHub();
	const controller = createAttachController({
		bus,
		chat: {
			submit: async () => {},
			steer: () => false,
			isStreaming: () => false,
			turnPreparation: () => ({ phase: "idle", since: 0 }),
			getSessionId: () => "s-blocks",
			askSideQuestion: async () => ({ status: "answered", text: "ok", truncated: false }),
			interruptRefusal: () => null,
			cancel: () => {},
		},
		session: {
			readEntries: () => entries,
			leafId: () => entries.at(-1)?.turnId ?? null,
			current: () => ({ id: "s-blocks", cwd: process.cwd() }) as ReturnType<SessionContract["current"]>,
		},
		cards: () => ({ cardOnScreen: () => null, answerOnScreen: () => false, onCardShown: () => () => {} }),
		notice: () => {},
		showTurn: () => {},
		getLastTurnSummary: () => null,
		transport: (): AttachTransport => ({
			listen: async (accept) => {
				acceptConnection = accept;
				return { address: "mem://s-blocks", close: () => {} };
			},
		}),
	});
	const emitPhase = (phase: "writing" | "tool_running" | "ended" | "idle") =>
		bus.emit("agent.status_changed", {
			runId: "s-blocks",
			phase,
			prevPhase: "idle",
			at: Date.now(),
			elapsedFromStart: 0,
			watchdogTier: 0,
		});
	try {
		await controller.admit("pair");
		ok(acceptConnection !== null);
		const lines: Array<Record<string, unknown>> = [];
		const channel = (acceptConnection as (connection: AttachConnection) => AttachChannel)({
			send: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
			close: () => {},
		});
		channel.receive(JSON.stringify({ v: 2, type: "hello", role: "pair" }));
		const blocks = () =>
			lines.filter((line) => line.type === "block").map((line) => line.block as Record<string, unknown>);

		entries = [
			{ kind: "message", turnId: "t1", parentTurnId: null, timestamp: "", role: "user", payload: "Check both" },
			{
				kind: "message",
				turnId: "t2",
				parentTurnId: "t1",
				timestamp: "",
				role: "tool_call",
				payload: { toolCallId: "tc1", name: "grep", args: { path: "a" } },
			},
			{
				kind: "message",
				turnId: "t3",
				parentTurnId: "t2",
				timestamp: "",
				role: "tool_call",
				payload: { toolCallId: "tc2", name: "grep", args: { path: "b" } },
			},
			{ kind: "message", turnId: "t4", parentTurnId: "t3", timestamp: "", role: "assistant", payload: "Final reply" },
		];
		emitPhase("writing");
		deepStrictEqual(
			blocks().map((block) => block.kind),
			["request", "tool", "tool", "response"],
		);

		entries = [
			...entries,
			{
				kind: "message",
				turnId: "t5",
				parentTurnId: "t4",
				timestamp: "",
				role: "tool_result",
				payload: { toolCallId: "tc1", toolName: "grep", result: "one", isError: false },
			},
		];
		emitPhase("tool_running");
		entries = [
			...entries,
			{
				kind: "message",
				turnId: "t6",
				parentTurnId: "t5",
				timestamp: "",
				role: "tool_result",
				payload: { toolCallId: "tc2", toolName: "grep", result: "two", isError: false },
			},
		];
		emitPhase("ended");
		deepStrictEqual(
			blocks().map((block) => [block.kind, block.text ?? block.name]),
			[
				["request", "Check both"],
				["tool", "grep"],
				["tool", "grep"],
				["response", "Final reply"],
				["result", "one"],
				["result", "two"],
			],
		);

		// Compaction replaces earlier entries while keeping t4; only the compaction note and later turns publish.
		entries = [
			{
				kind: "compactionSummary",
				turnId: "c1",
				parentTurnId: null,
				timestamp: "",
				summary: "Earlier summary",
				firstKeptTurnId: "t4",
				tokensBefore: 100,
			},
			entries[3] as SessionEntry,
		];
		emitPhase("idle");
		entries = [
			...entries,
			{ kind: "message", turnId: "t7", parentTurnId: "t4", timestamp: "", role: "user", payload: "After compact" },
		];
		emitPhase("writing");
		deepStrictEqual(
			blocks()
				.slice(6)
				.map((block) => [block.kind, block.text]),
			[
				["note", "Earlier summary"],
				["request", "After compact"],
			],
		);
	} finally {
		controller.dispose();
	}
});

it("an agent chain mixing ACP peers and native targets takes the first one that can run", () => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.connections = [{ id: "A", runtime: "openai", defaultModel: "gpt-4o" }];
	settings.integrations.externalAgents.entries = [{ id: "gem", command: "gemini", args: ["--acp"] }];
	const providers = dispatchStubContext({ settings }).getContract("providers") as ProvidersContract;
	const request: DispatchRequest = { agentId: "coder", executionRole: "builder", task: "t" };

	settings.routes.coder = ["acp:missing", "A/gpt-4o"];
	strictEqual(withAcpDelegationRoute(request, settings, providers, "balanced"), request);

	settings.routes.coder = ["A/gpt-4o", "acp:gem"];
	const [status] = providers.list();
	ok(status !== undefined);
	status.available = false;
	status.reason = "endpoint down";
	strictEqual(withAcpDelegationRoute(request, settings, providers, "balanced").delegationAgentId, "gem");
});
