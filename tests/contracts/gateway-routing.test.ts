// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual, throws } from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { normalizeGatewayArguments } from "../../src/core/gateway-envelope.js";
import { hostFramedTexts, systemReminderBlock } from "../../src/core/reminder-framing.js";
import type { TelemetryContext } from "../../src/core/telemetry/context.js";
import { telemetryContext, withToolTelemetryContext } from "../../src/core/telemetry/context.js";
import { telemetryHub } from "../../src/core/telemetry/hub.js";
import { newAttemptId, newCallId } from "../../src/core/telemetry/ids.js";
import { ToolDecidedSchema } from "../../src/core/telemetry/tool-schemas.js";
import type { ToolName } from "../../src/core/tool-names.js";
import { mcpToolName, ToolNames } from "../../src/core/tool-names.js";
import { effectiveToolCall } from "../../src/core/tool-surface.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { createMemoryInterventionRegistration } from "../../src/domains/memory/intervention.js";
import { TaskMemoryBank } from "../../src/domains/memory/task-bank.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import type { MiddlewareHookRegistration } from "../../src/domains/middleware/runtime.js";
import { createMiddlewareToolChoiceControl } from "../../src/domains/middleware/tool-choice-control.js";
import { compile } from "../../src/domains/prompts/compiler.js";
import { setValidationWrappers } from "../../src/domains/safety/check-prefix.js";
import type { SafetyContract, SafetyDecision } from "../../src/domains/safety/contract.js";
import type { ToolDecisionInput } from "../../src/domains/safety/decision-events.js";
import { toolDecidedPayload } from "../../src/domains/safety/decision-events.js";
import { FINISH_CONTRACT_REGISTRATION_ID } from "../../src/domains/safety/finish-contract-registration.js";
import type { SessionContract } from "../../src/domains/session/contract.js";
import { foldSessionArtifacts } from "../../src/domains/session/session-artifacts.js";
import { validateEngineToolArguments } from "../../src/engine/ai.js";
import type { ToolRoundRecord } from "../../src/engine/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import type { AutonomyLevel } from "../../src/lib/autonomy/autonomy.js";
import { loadFragments } from "../../src/lib/fragments/fragment-loader.js";
import { createTurnMiddleware } from "../../src/session-control/turn-middleware.js";
import { createTurnOutcomeCollector } from "../../src/session-control/turn-outcome-collector.js";
import type { AgentRuntime } from "../../src/session-control/turn-state.js";
import { createTurnState } from "../../src/session-control/turn-state.js";
import type { ToolFinishEvent } from "../../src/tools/agent-tools.js";
import { invokeRegisteredTool, resolveAgentTools, wireParameterSchema } from "../../src/tools/agent-tools.js";
import { createArtifactTool } from "../../src/tools/artifact.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { runGatewayChain } from "../../src/tools/gateway/chain.js";
import { createDataTool } from "../../src/tools/gateway/data-tool.js";
import { createGatewayTool } from "../../src/tools/gateway/index.js";
import {
	SCOPE_SHAPES_MAX_BYTES,
	scopedCapabilityShapes,
	scopeShapesDelta,
} from "../../src/tools/gateway/scope-shapes.js";
import { limitationTool } from "../../src/tools/limitation.js";
import type { RegistryVerdict, ToolRegistry } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import { RUN_SCRIPT_TOOL_NAME, runScriptToolSurface } from "../../src/tools/run-script-surface.js";
import { createGitTool } from "../../src/tools/safe-exec.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("gateway authority", () => {
	/**
	 * Direct and gateway invocation preserve the same authority and evidence
	 * (v0.4.9 mandate §8). For a write-class capability (artifact) and an
	 * execute-plane one (git), the policy decision, the park/approval behavior at
	 * every autonomy level, and the audit and ledger records are equal whether the
	 * capability is invoked directly, in a registry that places it direct, or
	 * through `gateway call`.
	 */

	const LEVELS: ReadonlyArray<AutonomyLevel> = ["default", "yolo"];
	const roots: string[] = [];

	function scratch(): string {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-gateway-authority-")));
		roots.push(root);
		return root;
	}

	interface ParkRecord {
		tool: string;
		actionClass: string;
		short: string;
	}

	interface Harness {
		cwd: string;
		registry: ToolRegistry;
		rows: ToolDecisionInput[];
		auditRows: DecisionRecord[];
		parks: ParkRecord[];
	}

	/**
	 * The two registries run in their own scratch workspaces, and the policy
	 * decision records the workspace it evaluated in. Replace it with a marker so
	 * the comparison is about the decision, not about which temp dir hosted it.
	 */
	function neutral<T>(value: T, cwd: string): T {
		return JSON.parse(JSON.stringify(value).split(cwd).join("<cwd>")) as T;
	}

	/** A `tool.decided` record as the journal would scope it: the async context it was made in, then its payload. */
	type DecisionRecord = ReturnType<typeof toolDecidedPayload> & Partial<TelemetryContext>;

	function auditing(base: SafetyContract, rows: ToolDecisionInput[], auditRows: DecisionRecord[]): SafetyContract {
		return {
			...base,
			decisions: {
				recordToolCall: (input) => {
					rows.push(input);
					auditRows.push({ ...telemetryContext(), ...toolDecidedPayload(input) });
				},
			},
		};
	}

	/** Build the registry under test; `placement` decides whether artifact and git are attached or gatewayed. */
	function harness(
		cwd: string,
		level: AutonomyLevel,
		placement: "direct" | "gateway",
		answer: "approve" | "deny",
		readOnly = false,
	): Harness {
		const rows: ToolDecisionInput[] = [];
		const auditRows: DecisionRecord[] = [];
		const parks: ParkRecord[] = [];
		const registry = createRegistry({
			safety: auditing(createWorkerSafety({ cwd }), rows, auditRows),
			autonomy: () => level,
			...(readOnly ? { readOnly: true } : {}),
		});
		registry.register({ ...createArtifactTool({ getCwd: () => cwd }), placement });
		registry.register({ ...createGitTool(), placement });
		registry.register(createGatewayTool({ registry }));
		registry.onPermissionRequired((call, decision, meta) => {
			parks.push({
				tool: call.tool,
				actionClass: decision.classification.actionClass,
				short: "rejection" in decision ? decision.rejection.short : "",
			});
			if (answer === "approve") {
				void registry.resumeParkedCalls({
					actionClass: decision.classification.actionClass,
					requestId: meta.requestId,
					requestedBy: "test",
				});
			} else {
				registry.cancelParkedCall(meta.requestId, "denied by the operator");
			}
		});
		return { cwd, registry, rows, auditRows, parks };
	}

	const ARTIFACT_ARGS = { kind: "report", content: "# Findings\n\nAll equal.\n", path: "notes/REPORT.md" };
	const GIT_ARGS = { op: "log", limit: 1 };

	function invokeDirect(registry: ToolRegistry, tool: string, args: Record<string, unknown>): Promise<RegistryVerdict> {
		return registry.invoke({ tool, args });
	}

	function invokeGateway(registry: ToolRegistry, tool: string, args: Record<string, unknown>): Promise<RegistryVerdict> {
		return registry.invoke({ tool: ToolNames.Gateway, args: { op: "call", capability: tool, args } });
	}

	/** Audit rows for one capability, with the per-registry request id removed and the workspace neutralized. */
	function capabilityRows(source: Harness, tool: string): Array<Record<string, unknown>> {
		return neutral(
			source.rows
				.filter((row) => row.tool === tool)
				// The gateway's capability row is the same decision marked as the call's inner row (C-9).
				.map(({ requestId: _requestId, inner: _inner, ...rest }) => ({ ...rest }) as Record<string, unknown>),
			source.cwd,
		);
	}

	function blockedDecision(source: Harness, verdict: RegistryVerdict): SafetyDecision {
		if (verdict.kind !== "blocked") throw new Error(`expected a blocked verdict, got ${verdict.kind}`);
		return neutral(verdict.decision, source.cwd);
	}

	function okResult(verdict: RegistryVerdict) {
		if (verdict.kind !== "ok" || verdict.result.kind !== "ok") throw new Error(JSON.stringify(verdict));
		return verdict.result;
	}

	describe("direct and gateway invocation preserve the same authority", () => {
		let env: IsolatedPancodeEnv;
		beforeEach(async () => {
			env = await isolatePancodeEnv("pancode-gateway-authority-");
		});
		afterEach(() => {
			for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
			env.restore();
		});

		it("keeps concurrent host identities on gateway and capability audits without trusting model arguments", async () => {
			const gateway = harness(scratch(), "yolo", "gateway", "approve");
			const origin = { callId: newCallId(), attemptId: newAttemptId() };
			await Promise.all(
				["first", "second"].map(async (id) => {
					const verdict = await gateway.registry.invoke(
						{
							tool: ToolNames.Gateway,
							args: {
								op: "call",
								capability: ToolNames.Artifact,
								args: {
									...ARTIFACT_ARGS,
									path: `notes/${id}.md`,
									sessionId: "forged",
									callId: "forged",
								},
							},
						},
						{ runId: id, turnId: `turn-${id}`, toolCallId: `tool-${id}`, ...(id === "first" ? origin : {}) },
					);
					okResult(verdict);
				}),
			);
			for (const id of ["first", "second"]) {
				const rows = gateway.auditRows.filter((row) => row.runId === id);
				strictEqual(
					rows.some((row) => row.tool === ToolNames.Artifact),
					true,
				);
				for (const row of rows) {
					strictEqual(row.sessionId, null);
					strictEqual(row.turnId, `turn-${id}`);
					strictEqual(row.toolCallId, `tool-${id}`);
					strictEqual(row.callId, id === "first" ? origin.callId : undefined);
					strictEqual(row.attemptId, id === "first" ? origin.attemptId : undefined);
				}
			}
			strictEqual(telemetryContext(), undefined);
		});

		it("retains the parked caller's identity when another context approves it", async () => {
			const rows: ToolDecisionInput[] = [];
			const auditRows: DecisionRecord[] = [];
			const registry = createRegistry({ safety: auditing(createWorkerSafety({ cwd: scratch() }), rows, auditRows) });
			let requestId = "";
			registry.onPermissionRequired((_call, _decision, meta) => {
				requestId = meta.requestId;
			});
			ok(registry.requestReadRootApproval);
			// Two roots ride one card, and its approval admits each of them (323).
			const pending = registry.requestReadRootApproval([scratch(), scratch()], {
				sessionId: "parked-session",
				turnId: "parked-turn",
				toolCallId: "parked-tool",
			});
			strictEqual(requestId.length > 0, true);
			strictEqual(telemetryContext(), undefined);
			await withToolTelemetryContext({ sessionId: "approver-session" }, () =>
				registry.resumeParkedCalls({
					requestId,
					actionClass: "read",
					issuer: "operator",
					requestedBy: "test",
				}),
			);
			deepStrictEqual(await pending, { requestId, requestedBy: "test" });
			strictEqual(
				auditRows.some((row) => row.decision === "allowed"),
				true,
			);
			for (const row of auditRows) {
				strictEqual(row.sessionId, "parked-session");
				strictEqual(row.turnId, "parked-turn");
				strictEqual(row.toolCallId, "parked-tool");
			}
		});

		it("checks every outside read on raise and grant, and a timed-out dispatch can ask again", async () => {
			const paths = [scratch(), scratch()];
			let block = true;
			const checked: unknown[] = [];
			const safety = createWorkerSafety({ cwd: scratch() });
			const registry = createRegistry({
				safety: {
					...safety,
					evaluate(call, ...rest) {
						checked.push(call.args?.path);
						if (block && call.args?.path === paths[1])
							return {
								kind: "block",
								classification: { actionClass: "read", reasons: [] },
								rejection: { short: "second root blocked", detail: "", hints: [] },
							};
						return safety.evaluate(call, ...rest);
					},
				},
			});
			const cards: string[] = [];
			registry.onPermissionRequired((call, _decision, meta) => {
				deepStrictEqual(call.args?.paths, paths);
				cards.push(meta.requestId);
			});
			const ask = registry.requestReadRootApproval;
			ok(ask);
			deepStrictEqual(await ask(paths), { refused: "second root blocked" });
			deepStrictEqual(checked, paths);
			deepStrictEqual(cards, []);
			block = false;
			const pending = ask(paths);
			block = true;
			const requestId = cards.at(-1);
			ok(requestId);
			await registry.resumeParkedCalls({ actionClass: "read", requestId, requestedBy: "operator" });
			deepStrictEqual(await pending, { refused: "second root blocked" });
			deepStrictEqual(checked, [...paths, ...paths, ...paths]);
			block = false;
			const expired = ask(paths);
			const id = cards.at(-1);
			ok(id);
			registry.cancelParkedCall(id, "timer expired", { denied: true, unattended: true });
			const outcome = await expired;
			ok(
				"refused" in outcome &&
					/nobody answered in time.*dispatching the rejected tasks again raises a new approval card/u.test(outcome.refused),
			);
			ok(!outcome.refused.includes("continue without"));
			const retried = ask(paths);
			strictEqual(new Set(cards).size, 3);
			await registry.resumeParkedCalls({ actionClass: "read", requestedBy: "operator" });
			deepStrictEqual(await retried, { requestId: cards.at(-1), requestedBy: "operator" });
		});

		it("denies a write-class capability in a read-only run identically, with the capability's own audit row", async () => {
			const direct = harness(scratch(), "default", "direct", "approve", true);
			const gateway = harness(scratch(), "default", "gateway", "approve", true);
			const viaDirect = await invokeDirect(direct.registry, ToolNames.Artifact, ARTIFACT_ARGS);
			const viaGateway = await invokeGateway(gateway.registry, ToolNames.Artifact, ARTIFACT_ARGS);
			strictEqual(viaDirect.kind, "blocked");
			strictEqual(viaGateway.kind, "blocked", "the gateway call settles as the capability's own block");
			if (viaDirect.kind !== "blocked" || viaGateway.kind !== "blocked") return;
			strictEqual(viaGateway.reason, viaDirect.reason);
			deepStrictEqual(blockedDecision(gateway, viaGateway), blockedDecision(direct, viaDirect));
			deepStrictEqual(capabilityRows(gateway, ToolNames.Artifact), capabilityRows(direct, ToolNames.Artifact));
			strictEqual(capabilityRows(direct, ToolNames.Artifact)[0]?.decision, "denied");
			deepStrictEqual(direct.parks, []);
			deepStrictEqual(gateway.parks, []);
		});

		it("runs a write-class capability at default and yolo with equal decisions, results, and audit rows", async () => {
			for (const level of ["default", "yolo"] as const) {
				const directCwd = scratch();
				const gatewayCwd = scratch();
				const direct = harness(directCwd, level, "direct", "approve");
				const gateway = harness(gatewayCwd, level, "gateway", "approve");
				const directResult = okResult(await invokeDirect(direct.registry, ToolNames.Artifact, ARTIFACT_ARGS));
				const gatewayResult = okResult(await invokeGateway(gateway.registry, ToolNames.Artifact, ARTIFACT_ARGS));
				deepStrictEqual(direct.parks, []);
				deepStrictEqual(gateway.parks, []);
				strictEqual(gatewayResult.output, directResult.output);
				deepStrictEqual(
					{ kind: gatewayResult.details?.kind, terminate: gatewayResult.terminate },
					{ kind: "report", terminate: undefined },
				);
				deepStrictEqual(gatewayResult.details?.paths, [join(gatewayCwd, "notes", "REPORT.md")]);
				deepStrictEqual(directResult.details?.paths, [join(directCwd, "notes", "REPORT.md")]);
				strictEqual(gatewayResult.details?.capability, ToolNames.Artifact);
				const rows = capabilityRows(direct, ToolNames.Artifact);
				deepStrictEqual(capabilityRows(gateway, ToolNames.Artifact), rows);
				strictEqual(rows[0]?.decision, "allowed");
				strictEqual((rows[0]?.classification as { actionClass: string }).actionClass, "write");
			}
		});

		it("runs the execute-plane git capability with equal decisions and outputs at every level", async () => {
			for (const level of LEVELS) {
				const direct = harness(scratch(), level, "direct", "approve");
				const gateway = harness(scratch(), level, "gateway", "approve");
				const viaDirect = await invokeDirect(direct.registry, ToolNames.Git, GIT_ARGS);
				const viaGateway = await invokeGateway(gateway.registry, ToolNames.Git, GIT_ARGS);
				strictEqual(viaDirect.kind, "ok", `${level}: git is read class on the safe-exec spine`);
				strictEqual(viaGateway.kind, "ok", `${level}: the gateway path admits git the same way`);
				if (viaDirect.kind !== "ok" || viaGateway.kind !== "ok") return;
				strictEqual(viaGateway.result.kind, viaDirect.result.kind);
				if (viaDirect.result.kind === "ok" && viaGateway.result.kind === "ok") {
					strictEqual(viaGateway.result.output, viaDirect.result.output);
					strictEqual(viaGateway.result.details?.capability, ToolNames.Git);
				}
				deepStrictEqual(capabilityRows(gateway, ToolNames.Git), capabilityRows(direct, ToolNames.Git));
				deepStrictEqual(gateway.parks, direct.parks);
			}
		});

		it("propagates the artifact contract through the gateway so /views lists the document", async () => {
			const cwd = scratch();
			const gateway = harness(cwd, "yolo", "gateway", "approve");
			const args = { op: "call", capability: ToolNames.Artifact, args: ARTIFACT_ARGS };
			const verdict = await gateway.registry.invoke({ tool: ToolNames.Gateway, args });
			const result = okResult(verdict);
			strictEqual(result.terminate, undefined, "artifact leaves the turn open for a closing reply");
			strictEqual(result.details?.kind, "report");
			deepStrictEqual(result.details?.paths, [join(cwd, "notes", "REPORT.md")]);
			// The ledger records the call under `gateway`; the artifact fold unwraps
			// it through the stamped capability and lists the document for /view.
			const entries = [
				{
					kind: "message",
					role: "tool_call",
					turnId: "call-1",
					timestamp: "2026-09-16T00:00:00.000Z",
					payload: { name: ToolNames.Gateway, toolCallId: "call-1", args },
				},
				{
					kind: "message",
					role: "tool_result",
					turnId: "call-1",
					timestamp: "2026-09-16T00:00:01.000Z",
					payload: {
						toolName: ToolNames.Gateway,
						toolCallId: "call-1",
						isError: false,
						outcome: "ok",
						result: { kind: "ok", output: result.output, details: result.details },
					},
				},
			];
			const artifacts = foldSessionArtifacts(entries, { workspace: cwd });
			deepStrictEqual(
				artifacts.map((artifact) => ({ path: artifact.path, tool: artifact.tool, kind: artifact.artifactKind })),
				[{ path: join(cwd, "notes", "REPORT.md"), tool: ToolNames.Artifact, kind: "report" }],
			);
		});

		it("records which confirmation rule raised an ask on its tool.decided row", async () => {
			const rows: ToolDecisionInput[] = [];
			const audit: DecisionRecord[] = [];
			const cwd = scratch();
			const registry = createRegistry({
				safety: auditing(createWorkerSafety({ cwd }), rows, audit),
				autonomy: () => "default",
			});
			registry.register({
				name: "mcp_slurm__submit_slurm_job" as ToolName,
				description: "Submit a Slurm job.",
				parameters: Type.Object({}),
				baseActionClass: "execute",
				confirmationRuleId: "slurm-allocation",
				async run() {
					return { kind: "ok", output: "submitted" };
				},
			});
			registry.onPermissionRequired(() => registry.cancelParkedCalls("denied by the test"));
			await registry.invoke({ tool: "mcp_slurm__submit_slurm_job", args: {} });
			const asked = audit.find((row) => row.decision === "permission_requested");
			strictEqual(asked?.confirmationRuleId, "slurm-allocation", JSON.stringify(audit));
			// A record without the field still reads.
			strictEqual(Value.Check(ToolDecidedSchema, { tool: "bash", actionClass: "execute", decision: "allowed" }), true);
		});
	});
});

describe("gateway corrections", () => {
	describe("gateway correction contracts", () => {
		let env: Awaited<ReturnType<typeof isolatePancodeEnv>>;
		beforeEach(async () => {
			env = await isolatePancodeEnv("gateway-corrections-");
		});
		afterEach(() => env.restore());

		it("reads a request carrying args as a call, never as a discovery listing", async () => {
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: pancodeStateDir() }), autonomy: () => "yolo" });
			const capability = mcpToolName("lab", "stage");
			ok(capability);
			let calls = 0;
			registry.register({
				name: capability,
				placement: "gateway",
				description: "Stage a fixture",
				parameters: Type.Object({ op: Type.String(), id: Type.String() }),
				baseActionClass: "execute",
				run: async () => {
					calls++;
					return { kind: "ok", output: "staged" };
				},
			});
			registry.register(createGatewayTool({ registry }));
			const nested = { capability, op: "call", id: "r7" };
			for (const args of [
				{ args: nested },
				{ args: JSON.stringify(nested) },
				{ args: { id: "r7" } },
				{ op: "call", args: nested },
				{ op: "find", args: nested },
				{ op: "find", query: "stage", args: {} },
				// A parameters envelope is refused on every op, never read as an empty find (bt-23).
				{ op: "find", parameters: { pattern: "**/*" } },
				{ op: "describe", parameters: { capability } },
				{ parameters: nested },
			]) {
				const verdict = await registry.invoke({ tool: ToolNames.Gateway, args });
				ok(verdict.kind === "ok", JSON.stringify(verdict));
				ok(verdict.result.kind === "error", JSON.stringify(verdict));
				match(verdict.result.message, /op and capability belong at the top level/);
				match(verdict.result.message, /No capability was invoked/);
			}
			// A misplaced envelope or steps key is refused with the exact shape it meant (bt-23 N3, N4).
			for (const [args, hint] of [
				[
					{ op: "call", capability, parameters: { id: "r7" } },
					`{"op":"call","capability":"${capability}","args":{"id":"r7"}}`,
				],
				[{ op: "chain", parameters: { steps: [] } }, 'steps belongs at the top level beside op: {"op":"chain"'],
			] as const) {
				const verdict = await registry.invoke({ tool: ToolNames.Gateway, args });
				ok(verdict.kind === "ok" && verdict.result.kind === "error", JSON.stringify(verdict));
				ok(verdict.result.message.includes(hint), verdict.result.message);
			}
			const named = await registry.invoke({ tool: ToolNames.Gateway, args: { args: nested } });
			ok(named.kind === "ok" && named.result.kind === "error");
			match(named.result.message, new RegExp(`"capability":"${capability}"`));
			strictEqual(calls, 0);
			for (const args of [{}, { query: "stage" }]) {
				const verdict = await registry.invoke({ tool: ToolNames.Gateway, args });
				ok(verdict.kind === "ok" && verdict.result.kind === "ok", JSON.stringify(verdict));
				match(verdict.result.output, /mcp_lab__stage/);
			}
			// A capability's own op argument is valid once the capability is top-level, and an empty
			// parameters object beside a top-level call carries nothing to refuse (bt-23 N3).
			for (const args of [
				{ capability, args: { op: "stage", id: "r7" } },
				{ op: "call", capability, parameters: {}, args: { op: "stage", id: "r7" } },
			]) {
				const valid = await registry.invoke({ tool: ToolNames.Gateway, args });
				ok(valid.kind === "ok" && valid.result.kind === "ok", JSON.stringify(valid));
			}
			strictEqual(calls, 2);
		});

		it("refuses normalized protected data paths before the reader runs", async () => {
			const cwd = pancodeStateDir();
			const registry = createRegistry({ safety: createWorkerSafety({ cwd }), autonomy: () => "default", readOnly: true });
			let reads = 0;
			const data = createDataTool({ getCwd: () => cwd });
			registry.register({
				...data,
				placement: "gateway",
				run: async () => {
					reads++;
					return { kind: "ok", output: "unexpected read" };
				},
			});
			registry.register(createGatewayTool({ registry }));
			for (const path of [".env", " .env ", "\t./.env\n", join(cwd, ".env")]) {
				for (const tool of ["data", "gateway"]) {
					const args = { op: "inspect", path };
					const result = await registry.invoke({
						tool,
						args: tool === "data" ? args : { op: "call", capability: "data", args },
					});
					strictEqual(result.kind, "blocked", path);
				}
			}
			strictEqual(reads, 0);
		});

		it("preserves execute and write decisions and finish telemetry at every approval level, including executed errors", async () => {
			for (const actionClass of ["write", "execute"] as const) {
				for (const { level, readOnly } of [
					{ level: "default", readOnly: true },
					{ level: "default", readOnly: false },
					{ level: "yolo", readOnly: false },
				] as const) {
					for (const fails of [false, true]) {
						const records = [];
						for (const placement of ["direct", "gateway"] as const) {
							const registry = createRegistry({
								safety: createWorkerSafety({ cwd: pancodeStateDir() }),
								autonomy: () => level,
								readOnly,
							});
							const name = ToolNames.Artifact;
							let runs = 0;
							registry.register({
								name,
								placement,
								description: "Authority fixture",
								parameters: Type.Object({}),
								baseActionClass: actionClass,
								safetyCall: () => ({
									tool: actionClass === "execute" ? "bash" : "write",
									args: actionClass === "execute" ? { command: "custom-science-executable" } : { path: "report.txt" },
								}),
								run: async () => {
									runs++;
									return fails ? { kind: "error", message: "executed failure" } : { kind: "ok", output: "done" };
								},
							});
							registry.register(createGatewayTool({ registry }));
							const parks: string[] = [];
							registry.onPermissionRequired((_call, decision, meta) => {
								parks.push(decision.classification.actionClass);
								void registry.resumeParkedCalls({
									actionClass: decision.classification.actionClass,
									requestId: meta.requestId,
									requestedBy: "test",
								});
							});
							const tool = placement === "direct" ? name : ToolNames.Gateway;
							const args = placement === "direct" ? {} : { op: "call", capability: name, args: {} };
							const verdict = await registry.invoke({ tool, args });
							ok(verdict.kind !== "not_visible");
							strictEqual(verdict.decision.classification.actionClass, actionClass);
							const events: ToolFinishEvent[] = [];
							await invokeRegisteredTool(registry, tool, args, {
								telemetry: { onFinish: (event) => events.push(event) },
							}).catch(() => {});
							strictEqual(events.length, 1);
							strictEqual(events[0]?.tool, tool);
							strictEqual(events[0]?.actionClass, actionClass);
							strictEqual(runs, readOnly ? 0 : 2);
							strictEqual(parks.length, !readOnly && actionClass === "execute" && level === "default" ? 2 : 0);
							const event = events[0];
							ok(event);
							const { tool: _tool, durationMs: _duration, ...finish } = event;
							records.push({ decision: verdict.decision, kind: verdict.kind, finish, parks });
						}
						deepStrictEqual(records[1], records[0]);
					}
				}
			}
		});

		it("names unknown fields that sit beside an object argument as possibly belonging inside it", async () => {
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: pancodeStateDir() }), autonomy: () => "yolo" });
			const capability = mcpToolName("desk", "record");
			ok(capability);
			registry.register({
				name: capability,
				placement: "gateway",
				description: "Write a record",
				parameters: Type.Object(
					{
						uri: Type.String(),
						record: Type.Optional(Type.Object({}, { additionalProperties: true })),
						meta: Type.Optional(Type.Object({ owner: Type.String() }, { additionalProperties: false })),
					},
					{ additionalProperties: false },
				),
				baseActionClass: "write",
				run: async () => ({ kind: "ok", output: "written" }),
			});
			registry.register(createGatewayTool({ registry }));
			const verdict = await registry.invoke({
				tool: ToolNames.Gateway,
				args: {
					op: "call",
					capability,
					args: { uri: "project://v", record: { id: "v" }, meta: {}, issues: [], owner: "me" },
				},
			});
			ok(verdict.kind === "ok" && verdict.result.kind === "error", JSON.stringify(verdict));
			const message = verdict.result.message;
			match(message, /`owner` belongs inside `meta`/);
			match(
				message,
				/`issues` is not a top-level argument but sits beside `record`, `meta` \(objects\); if it belongs inside one of them, move it there/,
			);
			ok(message.indexOf("Misplaced fields") < message.indexOf("Received arguments"), message);
		});

		it("runs a capability's argument normalizer before validating a gateway call", async () => {
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: pancodeStateDir() }), autonomy: () => "yolo" });
			const scriptRuns: Record<string, unknown>[] = [];
			registry.register({ ...limitationTool, placement: "gateway" });
			registry.register({
				...runScriptToolSurface,
				placement: "gateway",
				run: async (args) => {
					scriptRuns.push(args);
					return { kind: "ok", output: "ran" };
				},
			});
			registry.register(createGatewayTool({ registry }));
			const call = (capability: string, args: Record<string, unknown>) =>
				registry.invoke(
					{ tool: ToolNames.Gateway, args: { op: "call", capability, args } },
					{ sessionId: "gateway-corrections-382" },
				);

			// The first prose reason in a session is refused with the reason list (row 382, the wave-69 h4 path); the
			// refusal records nothing, and the next prose reason in that session is filed.
			const refused = await call(ToolNames.Limitation, { scope: "H100 run", reason: "no NVIDIA GPU on this host" });
			ok(refused.kind === "ok" && refused.result.kind === "error", JSON.stringify(refused));
			match(refused.result.message, /no-runner \(no runner exists or no project check applies to this change\)/);
			strictEqual(refused.result.details?.limitation, undefined);
			const limitation = await call(ToolNames.Limitation, { scope: "H100 run", reason: "no NVIDIA GPU on this host" });
			ok(limitation.kind === "ok" && limitation.result.kind === "ok", JSON.stringify(limitation));
			deepStrictEqual(limitation.result.details?.limitation, {
				scope: "H100 run (no NVIDIA GPU on this host)",
				reason: "other",
				paths: [],
			});

			const script = await call(RUN_SCRIPT_TOOL_NAME, {
				interpreter: "python3",
				script: "analyze.py",
				args: '["--n", "5"]',
				inputs: "data.csv",
			});
			ok(script.kind === "ok" && script.result.kind === "ok", JSON.stringify(script));
			strictEqual(scriptRuns.length, 1);
			deepStrictEqual(scriptRuns[0]?.args, ["--n", "5"]);
			deepStrictEqual(scriptRuns[0]?.inputs, ["data.csv"]);

			// What a normalizer leaves alone still fails the schema, and no body runs.
			for (const [capability, args] of [
				[ToolNames.Limitation, { scope: "H100 run", reason: 7 }],
				[RUN_SCRIPT_TOOL_NAME, { interpreter: "python3", script: "analyze.py", args: { n: 5 } }],
			] as const) {
				const rejected = await call(capability, args);
				ok(rejected.kind === "ok" && rejected.result.kind === "error", JSON.stringify(rejected));
				match(rejected.result.message, new RegExp(`gateway: ${capability} arguments rejected`));
			}
			strictEqual(scriptRuns.length, 1);
		});

		it("reads a stringified chain step args object, numbers unlinked steps, and names the failing step field", async () => {
			const calls: Array<[string, Record<string, unknown>]> = [];
			const chain = (steps: unknown) =>
				runGatewayChain(normalizeGatewayArguments({ op: "chain", steps }).steps, {
					getSpec: () => undefined,
					call: async (capability, args) => {
						calls.push([capability, args]);
						return { kind: "ok", output: "done" };
					},
				});
			const ran = await chain([
				{ capability: "tasks", args: '{"action":"start","id":"t1"}' },
				{ id: "s1", capability: "ls", args: {} },
			]);
			ok(ran.kind === "ok", JSON.stringify(ran));
			deepStrictEqual(calls, [
				["tasks", { action: "start", id: "t1" }],
				["ls", {}],
			]);
			deepStrictEqual(
				(ran.details?.steps as Array<{ id: string }>).map((step) => step.id),
				["s1_2", "s1"],
			);

			for (const [steps, error] of [
				[[{ id: "a", capability: "ls", args: "[1]" }], "steps[0].args must be an object (got string)"],
				[[{ id: "a", capability: "ls", args: 7 }], "steps[0].args must be an object (got number)"],
				[[{ id: "a", capability: "ls" }], "steps[0].args is missing"],
				[
					[
						{ id: "a", capability: "ls", args: {} },
						{ capability: "ls", args: {} },
						{ capability: "read", args: {}, after: ["s2"] },
					],
					'steps[2] depends on unknown step id "s2"',
				],
				[[{ id: "a", capability: "ls", args: {}, note: "x" }], 'steps[0] has unknown key "note"'],
				[[{ capability: "gateway", args: {} }], "nested gateways are not chain steps"],
			] as const) {
				const rejected = await chain(steps);
				ok(
					rejected.kind === "error" && rejected.message.startsWith(`gateway: invalid chain: ${error}`),
					JSON.stringify(rejected),
				);
				ok(!rejected.message.includes("Nulled nested fields:"), JSON.stringify(rejected));
			}

			// Chain errors whose rejected field arrived as null or [null] carry the nulled-nested-fields corrective hint (240).
			for (const [steps, expectedPath] of [
				[[{ id: "a", capability: "tasks", args: [null] }], "`steps[0].args[0]`"],
				[[{ id: "a", capability: "tasks", args: null }], "`steps[0].args`"],
				[[null], "`steps[0]`"],
			] as const) {
				const rejected = await chain(steps);
				ok(rejected.kind === "error", JSON.stringify(rejected));
				ok(
					rejected.message.includes(`Nulled nested fields: ${expectedPath} arrived as null.`),
					`expected nulled hint for ${expectedPath}, got: ${rejected.message}`,
				);
			}
			// Non-null array args and unrelated step-level errors (e.g. unknown key with nulled args fields) must not emit a false nulled hint.
			const nonNullArray = await chain([{ id: "a", capability: "tasks", args: [1, 2] }]);
			ok(nonNullArray.kind === "error" && !nonNullArray.message.includes("Nulled nested fields:"));
			const unknownKeyWithNullArg = await chain([{ id: "a", capability: "tasks", args: { a: null }, note: "x" }]);
			ok(
				unknownKeyWithNullArg.kind === "error" &&
					unknownKeyWithNullArg.message.includes('steps[0] has unknown key "note"') &&
					!unknownKeyWithNullArg.message.includes("Nulled nested fields:"),
				JSON.stringify(unknownKeyWithNullArg),
			);
			strictEqual(calls.length, 2);

			// Only a step that after or $from names needs an id; the others keep positional ids (333).
			const linked = await chain([
				{ id: "a", capability: "ls", args: {} },
				{ capability: "ls", args: {} },
				{ capability: "read", args: {}, after: ["a"] },
			]);
			ok(linked.kind === "ok", JSON.stringify(linked));
			deepStrictEqual(
				(linked.details?.steps as Array<{ id: string }>).map((step) => step.id),
				["a", "s2", "s3"],
			);
		});

		it("attaches typed chain step items, and the loop's validation still reads a stringified step args (306)", () => {
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: pancodeStateDir() }), autonomy: () => "yolo" });
			registry.register(createGatewayTool({ registry }));
			const gateway = resolveAgentTools({ registry }).find((tool) => tool.name === ToolNames.Gateway);
			ok(gateway);
			// Untyped items left a Gemini route nothing to fill, and it sent every step's args as null (mining-9).
			const items = (gateway.parameters as { properties: { steps: { items: Record<string, unknown> } } }).properties.steps
				.items;
			strictEqual(items.type, "object");
			deepStrictEqual(items.required, ["capability", "args"]);
			strictEqual((items.properties as Record<string, { type?: string }>).args?.type, "object");
			// The engine validates the attached schema after the normalizer, as its loop does.
			const validate = (args: Record<string, unknown>) =>
				validateEngineToolArguments(gateway, {
					type: "toolCall",
					id: "c",
					name: ToolNames.Gateway,
					arguments: (gateway.prepareArguments?.(args) ?? args) as Record<string, unknown>,
				}) as Record<string, unknown>;
			deepStrictEqual(
				validate({ op: "chain", steps: [{ id: 1, capability: "tasks", args: '{"action":"list"}' }] }).steps,
				[{ id: "1", capability: "tasks", args: { action: "list" } }],
			);
			// A chain valid before typed items still is, and coercion leaves its step args as sent.
			const steps = [
				{ id: "e", capability: "edit", args: { path: "a", edits: [{ oldText: "x", newText: null }] } },
				{ id: "v", capability: "verify", args: { check: "5", ref: { $from: "e", path: ["output"] } }, after: ["e"] },
			];
			deepStrictEqual(validate({ op: "chain", steps }).steps, steps);
			throws(() => validate({ op: "chain", steps: [{ capability: "tasks", args: null }] }), /steps\.0\.args/);
		});

		it("repairs the chain envelopes models send, so the steps run instead of a refused round (C-8)", async () => {
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: pancodeStateDir() }), autonomy: () => "yolo" });
			const capability = mcpToolName("lab", "stage");
			ok(capability);
			const ran: unknown[] = [];
			registry.register({
				name: capability,
				placement: "gateway",
				description: "Stage a fixture",
				parameters: Type.Object({ id: Type.String() }),
				baseActionClass: "read",
				run: async (args) => {
					ran.push(args.id);
					return { kind: "ok", output: `staged ${String(args.id)}` };
				},
			});
			registry.register(createGatewayTool({ registry }));
			const steps = [{ id: "a", capability, args: { id: "r1" } }];
			const cut = JSON.stringify({ steps }).slice(0, -1);
			const digits = [
				{ id: "1", capability, args: { id: "r1" } },
				{ id: "2", capability, args: { id: { $from: "1", path: ["output"] } }, after: ["1"] },
			];
			for (const args of [
				{ op: "chain", args: cut },
				{ args: cut },
				{ op: "chain", args: { steps } },
				{ op: "chain", capability, args: { steps } },
				{ args: { steps } },
				{ steps },
				{ op: "chain", steps: digits },
			]) {
				const verdict = await registry.invoke({ tool: ToolNames.Gateway, args });
				ok(verdict.kind === "ok" && verdict.result.kind === "ok", JSON.stringify({ args, verdict }));
				strictEqual(verdict.result.details?.op, "chain");
			}
			deepStrictEqual(ran, ["r1", "r1", "r1", "r1", "r1", "r1", "r1", "staged r1"]);
			// A string that is not one brace short of a chain stays refused, and no step runs.
			const broken = await registry.invoke({ tool: ToolNames.Gateway, args: { op: "chain", args: cut.slice(0, -2) } });
			ok(broken.kind === "ok" && broken.result.kind === "error", JSON.stringify(broken));
			strictEqual(ran.length, 8);
			// A call whose args happen to carry `steps` is no chain: cut before its last field, it is refused, never
			// run with that field dropped.
			const call = await registry.invoke({
				tool: ToolNames.Gateway,
				args: { op: "call", capability, args: '{"id":"r2","steps":["x"]' },
			});
			ok(call.kind === "ok" && call.result.kind === "error", JSON.stringify(call));
			strictEqual(ran.length, 8);
		});

		it("forwards op=call capability=dispatch to the direct tool and still refuses other direct tools (XR-60)", async () => {
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: pancodeStateDir() }), autonomy: () => "yolo" });
			const ran: string[] = [];
			for (const name of [ToolNames.Dispatch, ToolNames.Limitation] as const)
				registry.register({
					name,
					placement: "direct",
					description: `stub ${name}`,
					parameters: Type.Object({ task: Type.String() }),
					baseActionClass: name === ToolNames.Dispatch ? "dispatch" : "read",
					run: async () => {
						ran.push(name);
						return { kind: "ok", output: `${name} ran` };
					},
				});
			registry.register(createGatewayTool({ registry }));
			const forwarded = await registry.invoke({
				tool: ToolNames.Gateway,
				args: { op: "call", capability: ToolNames.Dispatch, args: { task: "map src" } },
			});
			ok(forwarded.kind === "ok" && forwarded.result.kind === "ok", JSON.stringify(forwarded));
			match(
				String(forwarded.result.modelContext),
				/^\[dispatch normalize\] gateway op=call capability=dispatch was forwarded/u,
			);
			const refused = await registry.invoke({
				tool: ToolNames.Gateway,
				args: { op: "call", capability: ToolNames.Limitation, args: { task: "x" } },
			});
			ok(refused.kind === "ok" && refused.result.kind === "error", JSON.stringify(refused));
			match(refused.result.message, /is a direct tool with an attached schema/u);
			deepStrictEqual(ran, [ToolNames.Dispatch]);
		});
	});
});

describe("gateway prompt", () => {
	/**
	 * The session prompt after the placement change: the `Direct tools:` line is
	 * the attached surface (gateway and run_script present; artifact, web_fetch,
	 * git absent), the usage sentence points at the gateway, and the attached
	 * schema bytes per turn are measured the way the v0.4.9 handoff measured them
	 * (wire schema, `JSON.stringify({name, description, parameters})`).
	 */

	/** The attached-schema total the handoff measured before this change, panes included. */
	const HANDOFF_TOTAL_BYTES = 33_195;

	/**
	 * Bytes the gateway's `server` and `refresh` inputs add to that surface,
	 * measured as this test measures everything else. They are the entire attached
	 * cost of offline MCP discovery, which stops an unrestricted find from
	 * launching every trusted server to answer a query it may then filter out.
	 * The remedy sentence for a missing catalog rides in the find payload instead
	 * of in this schema, so it is paid for only when a find asks for it.
	 */
	const MCP_DISCOVERY_INPUT_BYTES = 142;

	const ATTACHED_BUDGET_BYTES = HANDOFF_TOTAL_BYTES + MCP_DISCOVERY_INPUT_BYTES;

	describe("gateway in the session prompt", () => {
		let env: IsolatedPancodeEnv;
		beforeEach(async () => {
			env = await isolatePancodeEnv("pancode-gateway-prompt-");
		});
		afterEach(() => env.restore());

		it("every tool schema means what it says as plain JSON Schema, which is all pi-ai validates (C333)", async () => {
			const bundle = makeDispatchBundle(dispatchStubContext());
			await bundle.extension.start();
			try {
				const registry = createRegistry({ safety: createWorkerSafety({ cwd: env.dir }) });
				registerAllTools(registry, { mcpCapabilities: false, dispatch: bundle.contract, includeLedgerTools: true });
				const jsonTypes = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
				const typeBoxOnly: string[] = [];
				const walk = (node: unknown, at: string): void => {
					if (typeof node !== "object" || node === null) return;
					if (Array.isArray(node)) {
						for (const [index, entry] of node.entries()) walk(entry, `${at}/${index}`);
						return;
					}
					const record = node as Record<string, unknown>;
					// TypeBox keeps refinements and codecs as non-enumerable keys a JSON Schema validator never sees.
					for (const key of ["~refine", "~codec"]) if (Object.hasOwn(record, key)) typeBoxOnly.push(`${at} ${key}`);
					for (const type of [record.type].flat())
						if (typeof type === "string" && !jsonTypes.has(type)) typeBoxOnly.push(`${at} type ${type}`);
					for (const key of Object.keys(record)) walk(record[key], `${at}/${key}`);
				};
				const specs = registry.listAll();
				ok(specs.length > 20, "the whole tool surface is registered");
				for (const spec of specs) {
					for (const schema of [spec.parameters, spec.modelParameters]) {
						if (schema === undefined) continue;
						walk(schema, spec.name);
						const parameters = wireParameterSchema(schema);
						try {
							validateToolArguments({ name: spec.name, description: "", parameters } as never, {
								type: "toolCall",
								id: "c333",
								name: spec.name,
								arguments: {},
							});
						} catch (err) {
							match((err as Error).message, /^Validation failed for tool /, `${spec.name} compiles under pi-ai`);
						}
					}
				}
				deepStrictEqual(typeBoxOnly, []);
			} finally {
				await bundle.extension.stop?.();
			}
		});

		// Which surfaces render the docs and skill catalog guidance is pinned in prompt-section-matrix.test.ts.
		it("lists the direct surface, points tool usage at the gateway, and shrinks the attached schema bytes", async () => {
			const bundle = makeDispatchBundle(dispatchStubContext());
			await bundle.extension.start();
			try {
				const registry = createRegistry({ safety: createWorkerSafety({ cwd: env.dir }) });
				registerAllTools(registry, { mcpCapabilities: false, dispatch: bundle.contract, includeLedgerTools: true });
				strictEqual(registry.get(ToolNames.Ledger)?.placement, "gateway");
				strictEqual(registry.get(ToolNames.Ledger)?.metadata?.startupPrompt, false);
				const tools = resolveAgentTools({ registry });
				const names = tools.map((tool) => tool.name as ToolName).sort();
				for (const present of [
					ToolNames.Gateway,
					ToolNames.Read,
					ToolNames.Write,
					ToolNames.Edit,
					ToolNames.Grep,
					ToolNames.CodeNav,
					ToolNames.Dispatch,
					ToolNames.Context,
				]) {
					ok(names.includes(present), `${present} is attached`);
				}
				for (const absent of [
					ToolNames.Ledger,
					ToolNames.Artifact,
					ToolNames.WebFetch,
					ToolNames.WebRead,
					ToolNames.Git,
					ToolNames.Data,
					ToolNames.RunScript,
				]) {
					ok(!names.includes(absent), `${absent} is not attached`);
				}

				const compiled = compile(loadFragments(), {
					identity: "identity.pancode",
					operatingContract: "operating.contract",
					safety: "safety.default",
					sessionInputs: {
						provider: "local",
						model: "stable-model",
						contextWindow: 32_768,
						providerSupportsTools: true,
						toolNames: names,
						coordinatorCapabilities: registry.listAll().map((spec) => spec.name),
					},
				});
				const lines = compiled.systemPrompt.split("\n");
				ok(
					compiled.systemPrompt.includes(
						'Questions about PanCode itself: gateway(op="call", capability="pancode_docs", args={query:"<the question>"}) first',
					),
					"The compiled prompt routes documented PanCode behavior through gateway before answering or searching the workspace.",
				);
				doesNotMatch(
					compiled.systemPrompt,
					/\bcontext\s*\(\s*scope\s*=\s*["']docs["']/,
					"The compiled prompt must not instruct the retired context docs call.",
				);
				const direct = lines.find((line) => line.startsWith("Direct tools:"));
				ok(direct !== undefined);
				ok(direct.includes("`gateway`") && direct.includes("`dispatch`"), direct);
				for (const absent of ["`artifact`", "`web_fetch`", "`git`"]) ok(!direct.includes(absent), direct);
				ok(
					lines.some((line) => line.includes('gateway(op="call", capability="pancode_docs"')),
					"the usage sentence points at the gateway",
				);
				ok(lines.some((line) => line.includes('gateway(op="describe", capability="<name>") first')));
				ok(
					lines.some((line) => line.includes('gateway(op="find", query="<two to four words>")')),
					"the gateway hint renders",
				);

				// Attached schema bytes, measured as the handoff did. Every direct tool
				// this registry attaches is counted; ask_user needs an interactive
				// bridge, so it is not on this surface.
				const sizes = tools
					.map((tool) => ({
						name: tool.name,
						bytes: Buffer.byteLength(
							JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }),
							"utf8",
						),
					}))
					.sort((left, right) => right.bytes - left.bytes);
				const total = sizes.reduce((sum, entry) => sum + entry.bytes, 0);
				console.log(
					`attached schema bytes: total ${total}\n${sizes.map((entry) => `  ${entry.name}: ${entry.bytes}`).join("\n")}`,
				);
				// 13,127 (fleet DESIGN open question 10): grep and code_nav (row 145) and dispatch's job table, plus the 751-byte finish
				// declaration, whose measured description (CLI-P49) says the reply text comes first; it was 648 bytes and 13,024.
				// 13,441: read takes several paths in one call (maintainer 2026-11-22 15:34Z) and its description says so;
				// schema size is not a lab constraint (maintainer 13:10Z), so the ceiling follows the ruled description.
				// 13,628: finish states when it applies first (a text-only reply never calls it), 751 -> 938 bytes (15:27Z ruling).
				// 13,646: the product name PanCode is three bytes longer than the old name in six tool descriptions.
				// 13,962: bash and verify declare unsandboxed_reason, the operator-shown reason an escape now requires (sandbox D9).
				// 13,966: dispatch names its route field connection, four bytes longer than target.
				// 14,621: edit takes notebook cell operations (lead23 APPROVE 2026-11-29 18:17Z), instead of a new tool.
				// 15,945: context attaches directly on the coordinator (+1,324 bytes, full description kept; maintainer 2026-12-01).
				// 15,968: dispatch's mode description names select, envelope and team for gateway describe (+24 bytes, 0e9ca29d5b).
				// 16,193: gateway chain steps carry typed items (+225 bytes), since a Gemini route nulled untyped step args (306).
				// 22,402: monitor, steer and tasks attach (1,251, 2,897 and 2,061 bytes): behind the gateway 53 of 54 overnight
				// dispatches blocked on their workers and 13 of 35 sessions opened a board.
				// 22,430: the tasks description teaches step-grain use of the board (+28 bytes, taskboard).
				// 22,669: tasks takes scope thread to list the session's goal and propose settling it (+239 bytes, goal threads).
				ok(total <= 22_669, `fourteen attached tools must stay within 22,669 bytes, down from ${ATTACHED_BUDGET_BYTES}`);
				const gateway = sizes.find((entry) => entry.name === ToolNames.Gateway);
				ok(gateway !== undefined && gateway.bytes < 2_048, `the gateway schema stays small: ${gateway?.bytes}`);
				doesNotMatch(
					compiled.systemPrompt,
					/\bcontext\s*\(\s*scope\s*=\s*["']library["']/,
					"The compiled prompt must not instruct the retired context library call, including across line breaks.",
				);
			} finally {
				await bundle.extension.stop?.();
			}
		});
	});
});

describe("gateway scope shapes", () => {
	test("a turn's scope names the argument shapes of the extension capabilities it admits", () => {
		const record = {
			name: "extension_desk__record",
			description: "Write a record",
			parameters: Type.Object({
				uri: Type.String(),
				record: Type.Object({}),
				expect_revision: Type.Optional(Type.Integer()),
				mode: Type.Optional(Type.Union([Type.Literal("create"), Type.Literal("update")])),
			}),
		} as unknown as ToolSpec;
		const registry = { get: (name: string) => (name === record.name ? record : undefined), listAll: () => [record] };
		const text = scopedCapabilityShapes(registry, ["read", "extension_desk__record", "extension_desk__missing"]);
		strictEqual(
			text.split("\n")[1],
			'- extension_desk__record(uri: string, record: object, expect_revision?: integer, mode?: "create"|"update")',
		);
		strictEqual(text.split("\n").length, 2, "built-in read and an unregistered name add no line");
		strictEqual(scopedCapabilityShapes(registry, undefined), "");
		strictEqual(scopedCapabilityShapes(registry, ["read"]), "");
	});

	test("the whole shapes block fits its budget and goes again only once the context lost it", () => {
		const specs = Array.from(
			{ length: 40 },
			(_, at) =>
				({
					name: `extension_desk__op_${String(at).padStart(2, "0")}`,
					description: "An operation",
					parameters: Type.Object({ uri: Type.String(), payload: Type.Object({}), revision: Type.Optional(Type.Integer()) }),
				}) as unknown as ToolSpec,
		);
		const registry = { get: (name: string) => specs.find((spec) => spec.name === name), listAll: () => specs };
		const shapes = scopedCapabilityShapes(
			registry,
			specs.map((spec) => spec.name),
		);
		ok(Buffer.byteLength(shapes) <= SCOPE_SHAPES_MAX_BYTES, `${Buffer.byteLength(shapes)} bytes`);
		const lines = shapes.split("\n");
		const shown = lines.filter((line) => line.startsWith("- ")).length;
		strictEqual(lines.at(-1), `Describe for the shapes of the other ${40 - shown} allowed capabilities.`);
		ok(!shapes.includes("extension_desk__op_39"), "the overflow is a count, not a second list of names");

		const message = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
		const scope = "Allowed capabilities for this turn: extension_desk__op_00.";
		strictEqual(scopeShapesDelta(shapes, hostFramedTexts([])), shapes);
		const carried = hostFramedTexts([message(`${systemReminderBlock([scope, shapes])}\n\nAdvance one step.`)]);
		strictEqual(scopeShapesDelta(shapes, carried), "", "an identical block still in context is not sent again");
		strictEqual(scopeShapesDelta(shapes, hostFramedTexts([message(`${systemReminderBlock([scope])}\n\nNext.`)])), shapes);
	});
});

describe("middleware required tool gateway", () => {
	test("a required capability clears when a gateway call carries it, not on other gateway ops", () => {
		const control = createMiddlewareToolChoiceControl();
		control.apply([{ kind: "require_tool", toolName: "extension_desk__gate" }]);
		control.toolStarted("gateway", { op: "describe", capability: "extension_desk__gate" });
		deepStrictEqual(control.current(), { kind: "required", toolName: "extension_desk__gate" });
		control.toolStarted("gateway", { op: "call", capability: "extension_desk__status", args: {} });
		deepStrictEqual(control.current(), { kind: "required", toolName: "extension_desk__gate" });
		control.toolStarted("gateway", { op: "call", capability: "extension_desk__gate", args: {} });
		deepStrictEqual(control.current(), { kind: "auto" });
		control.apply([{ kind: "require_tool", toolName: "read" }]);
		control.toolStarted("read", { path: "a.ts" });
		deepStrictEqual(control.current(), { kind: "auto" });
	});

	test("a gateway shorthand the gateway runs as a call meets the requirement at start and at round completion", () => {
		const shorthand = { capability: "extension_desk__next", args: "{}" };
		deepStrictEqual(effectiveToolCall("gateway", shorthand), {
			toolName: "extension_desk__next",
			args: {},
			viaGateway: true,
		});
		const control = createMiddlewareToolChoiceControl();
		control.apply([{ kind: "require_tool", toolName: "extension_desk__next" }]);
		control.toolStarted("gateway", { capability: "extension_desk__next" });
		deepStrictEqual(control.current(), { kind: "required", toolName: "extension_desk__next" });
		const round = { kind: "required", toolName: "extension_desk__next", choice: "auto", attempt: 0 } as ToolRoundRecord;
		const message = {
			role: "assistant",
			content: [{ type: "toolCall", id: "c1", name: "gateway", arguments: shorthand }],
			stopReason: "toolUse",
			toolRounds: [round],
		} as unknown as Parameters<typeof control.completeRound>[0];
		strictEqual(control.completeRound(message), null);
		strictEqual(round.enforcement, undefined);
		control.toolStarted("gateway", shorthand);
		deepStrictEqual(control.current(), { kind: "auto" });
	});

	test("finish consumers: the stalled-turn nudge yields to the pinned round unattended, the finish gate settles on checks that speak for themselves, and the side arm and bank status read the declaration (memory design MD14)", async () => {
		const sessionId = "md14-finish-consumers";
		const hub = telemetryHub();
		const settled = new Map<string, { surface: string; outcome: string; fact: string }>();
		const fired: string[] = [];
		const firedBy = new Map<string, string>();
		const stops = [
			hub.subscribe("surface.settled", (payload, ctx) => {
				if (ctx?.sessionId === sessionId)
					settled.set(payload.firingId, { surface: payload.surface, outcome: payload.outcome, fact: payload.fact.kind });
			}),
			hub.subscribe("middleware.fired", (payload, ctx) => {
				if (ctx?.sessionId !== sessionId || payload.firingId === undefined) return;
				fired.push(payload.firingId);
				firedBy.set(payload.firingId, payload.ruleId);
			}),
		];
		let gateOn = false;
		let otherOn = false;
		const collector = createTurnOutcomeCollector({ workspaceRoot: () => root });
		const gate: MiddlewareHookRegistration = {
			id: FINISH_CONTRACT_REGISTRATION_ID,
			description: "finish gate fixture",
			hooks: ["turn_end"],
			evaluate: () =>
				gateOn ? [{ kind: "request_continuation", message: "gate: run a check", fact: "unvalidated_mutation" }] : [],
		};
		const other: MiddlewareHookRegistration = {
			id: "nudge.fixture",
			description: "another continuation producer",
			hooks: ["turn_end"],
			evaluate: () => (otherOn ? [{ kind: "request_continuation", message: "fixture: continue" }] : []),
		};
		const middleware = createMiddlewareBundle({ registrations: [collector, gate, other] }).contract;
		const state = createTurnState("off");
		const turns = createTurnMiddleware({
			state,
			middleware,
			middlewareToolChoice: createMiddlewareToolChoiceControl(),
			emitNotice: () => {},
			emitFooterNotice: () => {},
			session: { current: () => ({ id: sessionId }) } as unknown as SessionContract,
			suppressFirings: (ids) => collector.suppressFirings(ids),
		});
		stops.push(
			collector.attachLedger(
				hub,
				() => sessionId,
				() => turns.heldFirings(),
			),
		);
		const runtime = {
			wireModelId: "faux",
			runtimeResolution: {},
			agent: { state: { tools: [], messages: [] } },
		} as unknown as AgentRuntime;
		const end = (text: string, pinFinishRound: () => boolean) => {
			state.activeUserTurnId = "user-1";
			const reply = [{ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" }];
			return turns.fireTurnEnd(
				runtime,
				reply as unknown as Parameters<typeof turns.fireTurnEnd>[1],
				undefined,
				pinFinishRound,
			);
		};
		const send = () => {
			turns.flushPendingReminders();
			collector.requestSent("call", turns.requestCarried());
		};
		const call = (
			toolName: string,
			toolCallId: string,
			toolArgs: Record<string, unknown>,
			state?: string,
			receipt: Record<string, unknown> = {},
		) => {
			const base = { sessionId, turnId: "user-1", toolName, toolCallId, toolArgs };
			middleware.runHook({ ...base, hook: "before_tool" });
			const details = state === undefined ? receipt : { completion: { state, limitations: [], unverified: [] } };
			middleware.runHook({ ...base, hook: "after_tool", metadata: { resultKind: "ok" }, toolResultDetails: details });
		};
		const announced = "Let me run the tests in tests/foo.test.ts.";
		const last = () => settled.get(fired.at(-1) ?? "");
		const lastOf = (rule: string) => [...fired].reverse().find((id) => firedBy.get(id) === rule) ?? "";
		const exit0 = { outcome: "success", exitCode: 0 };
		// A declared validation wrapper resolves from the working directory, so the row runs in a scratch tree that has one.
		const root = mkdtempSync(join(tmpdir(), "pancode-md14-"));
		mkdirSync(join(root, "scripts"));
		writeFileSync(join(root, "scripts", "test-slot.sh"), '#!/bin/sh\nexec "$@"\n');
		chmodSync(join(root, "scripts", "test-slot.sh"), 0o755);
		const cwd = process.cwd();
		process.chdir(root);
		setValidationWrappers(["scripts/test-slot.sh"]);
		/** A memory intervention under `lessons: side`: the arms a declared `done` takes after `steps`, and the bank status. */
		const side = (
			steps: Array<[string, Record<string, unknown>, Record<string, unknown>, string | undefined, string?]>,
			remaining?: string,
		) => {
			const bank = new TaskMemoryBank();
			const memory = createMemoryInterventionRegistration({
				bank,
				workspaceRoot: () => root,
				surfaces: { correct: "rules", bank: "rules", lessons: "side" },
			});
			memory.evaluate({ hook: "turn_start", sessionId: "S", turnId: "u1", text: "fix it" });
			steps.forEach(([toolName, toolArgs, toolResultDetails, resultKind, actionClass], index) => {
				memory.evaluate({
					hook: "after_tool",
					sessionId: "S",
					turnId: "u1",
					toolName,
					toolCallId: String(index),
					toolArgs,
					metadata: { ...(resultKind ? { resultKind } : {}), ...(actionClass ? { actionClass } : {}) },
					toolResultDetails,
				});
			});
			const declared = remaining === undefined ? "done" : "partly_done";
			memory.evaluate({
				hook: "turn_end",
				sessionId: "S",
				turnId: "a1",
				text: "done",
				metadata: {
					stopReason: "stop",
					completionState: declared,
					...(remaining === undefined ? {} : { completionRemaining: remaining }),
				},
			});
			return { arms: memory.sideArmCount(), status: bank.snapshot().status?.content ?? "" };
		};
		try {
			// Attended: no pinned round can go out, so the prose nudge stands.
			strictEqual(await end(announced, () => false), false);
			strictEqual(state.continuation.requested, true);
			const nudged = fired.at(-1);
			// Unattended: the same zero-tool announcement yields to the pinned finish round and asks for no prose continuation;
			// the round's request carries the firing, and the declaration it asks for settles it `acted`.
			const fresh = createTurnState("off");
			Object.assign(state, { continuation: fresh.continuation });
			strictEqual(await end(announced, () => true), true);
			strictEqual(state.continuation.requested, false);
			const yielded = fired.at(-1);
			ok(yielded !== undefined && yielded !== nudged);
			send();
			call("finish", "c-finish", { state: "done" }, "done");
			deepStrictEqual(settled.get(yielded), { surface: "nudge.stalled-turn", outcome: "acted", fact: "declaration" });
			collector.endTurn();
			// The finish gate claims a check receipt and not an edit, settles `ignored` without one, and `moot` on a declared
			// unfinished state.
			gateOn = true;
			const gated = async () => {
				state.continuation.beginPrompt({ requestContinuation: false, yoloContinuation: false });
				await end("done.", () => false);
				send();
			};
			await gated();
			call("edit", "c-edit", { path: "a.ts", edits: [] });
			strictEqual(last(), undefined);
			call("verify", "c-verify", { check: "test" });
			deepStrictEqual(last(), { surface: FINISH_CONTRACT_REGISTRATION_ID, outcome: "acted", fact: "receipt" });
			await gated();
			call("edit", "c-edit-2", { path: "b.ts", edits: [] });
			collector.endTurn();
			deepStrictEqual(last(), { surface: FINISH_CONTRACT_REGISTRATION_ID, outcome: "ignored", fact: "none" });
			await gated();
			call("finish", "c-partly", { state: "partly_done" }, "partly_done");
			deepStrictEqual(last(), { surface: FINISH_CONTRACT_REGISTRATION_ID, outcome: "moot", fact: "declaration" });
			// A check whose exit is not its own, or that a change follows in the same command, settles nothing; one behind a
			// declared wrapper does.
			for (const [index, command] of ["pytest || true", "npm test; echo done", "npm test && node rewrite.mjs"].entries()) {
				await gated();
				call("bash", `c-masked-${index}`, { command }, undefined, exit0);
				strictEqual(settled.get(lastOf(FINISH_CONTRACT_REGISTRATION_ID)), undefined, command);
				collector.endTurn();
			}
			await gated();
			call("bash", "c-wrapped", { command: "scripts/test-slot.sh node --test foo.test.ts" }, undefined, exit0);
			strictEqual(settled.get(lastOf(FINISH_CONTRACT_REGISTRATION_ID))?.outcome, "acted");
			collector.endTurn();
			// A clean exit speaks for a piped check, and a log outside the tree is no change; a check in a chain counts; a bash
			// check needs its zero-exit receipt; the session's workspace, not the process directory, is where it must run.
			const admission = { outcome: "ok", decision: "allowed", actionClass: "execute" };
			const chainOf = (...steps: Array<[string, Record<string, unknown>, Record<string, unknown>?, object?]>) => ({
				op: "chain",
				chainResults: steps.map(([capability, args, details, stepAdmission], index) => ({
					id: `s${index}`,
					capability,
					args,
					result: { details: { kind: "ok", ...details, chainAdmission: stepAdmission ?? admission } },
				})),
			});
			const gateActs = async (toolName: string, toolArgs: Record<string, unknown>, receipt: Record<string, unknown>) => {
				await gated();
				call(toolName, `c-gate-${fired.length}`, toolArgs, undefined, receipt);
				const outcome = settled.get(lastOf(FINISH_CONTRACT_REGISTRATION_ID))?.outcome;
				collector.endTurn();
				return outcome === "acted";
			};
			for (const command of [
				"npm test | head -n 50",
				"npm test > /tmp/test.log 2>&1",
				"npm test 2>&1 | tee /tmp/test.log",
			])
				ok(await gateActs("bash", { command }, exit0), command);
			ok(await gateActs("gateway", { op: "chain", steps: [] }, chainOf(["verify", { check: "test" }])));
			ok(!(await gateActs("bash", { command: "npm test" }, {})));
			process.chdir(cwd);
			ok(await gateActs("bash", { command: "npm test", cwd: root }, exit0));
			process.chdir(root);
			gateOn = false;
			// A limitation still states progress for every other surface (MD12).
			otherOn = true;
			await gated();
			otherOn = false;
			call("limitation", "c-limit", { scope: "live run", reason: "no model" });
			strictEqual(settled.get(lastOf("nudge.fixture"))?.outcome, "acted");
			collector.endTurn();
			// Another continuation in the same pass carries the turn on, so the nudge takes its own path and is not armed for
			// that request.
			Object.assign(state, { continuation: createTurnState("off").continuation });
			otherOn = true;
			strictEqual(await end(announced, () => true), false);
			otherOn = false;
			ok(!turns.requestCarried().includes(lastOf("nudge.stalled-turn")));
			collector.endTurn();
			turns.clearPendingReminders();
			// Once the pinned round is spent, the prose nudge is no fallback: nothing fires.
			Object.assign(state, { continuation: createTurnState("off").continuation, finishRoundSpent: true });
			const stalledFirings = fired.filter((id) => firedBy.get(id) === "nudge.stalled-turn").length;
			strictEqual(await end(announced, () => false), false);
			strictEqual(fired.filter((id) => firedBy.get(id) === "nudge.stalled-turn").length, stalledFirings);
			strictEqual(state.continuation.requested, false);
			// lessons: side arms on a declared `done` beside a passed check no change came after, a chain's step included; the
			// bank's status takes the redacted `remaining`.
			const verify: [string, Record<string, unknown>, Record<string, unknown>, string] = [
				"verify",
				{ check: "test" },
				{},
				"ok",
			];
			strictEqual(side([verify]).arms, 1);
			strictEqual(side([verify, ["edit", { path: "a.ts", edits: [] }, {}, "ok", "write"]]).arms, 0);
			strictEqual(side([verify, ["bash", { command: "echo x > a.txt" }, exit0, "ok", "execute"]]).arms, 0);
			strictEqual(side([["bash", { command: "pytest || true" }, exit0, "ok", "execute"]]).arms, 0);
			strictEqual(side([["bash", { command: "npm test && node rewrite.mjs" }, exit0, "ok", "execute"]]).arms, 0);
			strictEqual(side([["bash", { command: "scripts/test-slot.sh node --test a.test.ts" }, exit0, "ok"]]).arms, 1);
			strictEqual(side([["verify", { check: "test" }, {}, undefined]]).arms, 0);
			strictEqual(side([["bash", { command: "npm test | head -n 50" }, exit0, "ok", "execute"]]).arms, 1);
			strictEqual(side([["bash", { command: "npm test > /tmp/test.log 2>&1" }, exit0, "ok", "execute"]]).arms, 1);
			// A chain's steps keep their order; a refused or blocked write ran nothing, so the check before it stands.
			const write = { outcome: "ok", decision: "allowed", actionClass: "write" };
			const editStep: [string, Record<string, unknown>, Record<string, unknown>, object] = [
				"edit",
				{ path: "a.ts", edits: [] },
				{},
				write,
			];
			const verifyStep: [string, Record<string, unknown>] = ["verify", { check: "test" }];
			const chained = (...steps: Parameters<typeof chainOf>) =>
				side([["gateway", { op: "chain", steps: [] }, chainOf(...steps), "ok"]]).arms;
			strictEqual(chained(verifyStep), 1);
			strictEqual(chained(editStep, verifyStep), 1);
			strictEqual(chained(verifyStep, editStep), 0);
			const refused = { refusal: { kind: "policy" } };
			const blocked = { outcome: "blocked", decision: "blocked", actionClass: "execute" };
			strictEqual(chained(verifyStep, ["bash", { command: "echo x > a.txt" }, refused, blocked]), 1);
			strictEqual(side([verify, ["edit", { path: "a.ts", edits: [] }, refused, "error", "write"]]).arms, 1);
			strictEqual(side([verify, ["bash", { command: "echo x > a.txt" }, refused, "error", "execute"]]).arms, 1);
			const failedWrite = { outcome: "failure", exitCode: 1 };
			strictEqual(side([verify, ["bash", { command: "echo x > a.txt" }, failedWrite, "error", "execute"]]).arms, 0);
			const token = `ghp_${"a1B2".repeat(10)}`;
			const status = side([], `rotate ${token} in deploy\nadd docs`).status;
			ok(status.startsWith("declared partly_done; remaining: rotate ") && status.endsWith("; add docs"), status);
			ok(!status.includes(token), status);
		} finally {
			for (const stop of stops) stop();
			setValidationWrappers([]);
			process.chdir(cwd);
			rmSync(root, { recursive: true, force: true });
		}
	});
});
