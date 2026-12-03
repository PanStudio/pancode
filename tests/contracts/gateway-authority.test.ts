// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { TelemetryContext } from "../../src/core/telemetry/context.js";
import { telemetryContext, withToolTelemetryContext } from "../../src/core/telemetry/context.js";
import { newAttemptId, newCallId } from "../../src/core/telemetry/ids.js";
import { ToolDecidedSchema } from "../../src/core/telemetry/tool-schemas.js";
import { type ToolName, ToolNames } from "../../src/core/tool-names.js";
import type { SafetyContract, SafetyDecision } from "../../src/domains/safety/contract.js";
import type { ToolDecisionInput } from "../../src/domains/safety/decision-events.js";
import { toolDecidedPayload } from "../../src/domains/safety/decision-events.js";
import { foldSessionArtifacts } from "../../src/domains/session/session-artifacts.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import type { AutonomyLevel } from "../../src/lib/autonomy/autonomy.js";
import { createArtifactTool } from "../../src/tools/artifact.js";
import { createGatewayTool } from "../../src/tools/gateway/index.js";
import type { RegistryVerdict, ToolRegistry } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import { gitTool } from "../../src/tools/safe-exec.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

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
	registry.register({ ...gitTool, placement });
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

	it("propagates the artifact contract through the gateway so /view lists the document", async () => {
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
