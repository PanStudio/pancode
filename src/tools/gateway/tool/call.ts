// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { withToolTelemetryContext } from "../../../core/telemetry/context.js";
import { telemetryHub } from "../../../core/telemetry/hub.js";
import { isBuiltinToolName, isMcpToolName, type ToolName, ToolNames } from "../../../core/tool-names.js";
import { surfaceSpecPlacement } from "../../../core/tool-surface.js";
import { isRecord } from "../../../core/type-guards.js";
import { classify } from "../../../domains/safety/action-classifier.js";
import { validateEngineToolArguments } from "../../../engine/ai.js";
import { prepareToolArgs } from "../../registry/call-prep.js";
import type { ToolInvokeOptions, ToolRegistry } from "../../registry/contract.js";
import { nestedBlockedResult, nestedExecutedResult, resolvedResultSizing } from "../../registry/nested-calls.js";
import { toolResultContextText } from "../../result-disposition.js";
import { carryDispositionProjection, isScopedResultBudgetSpec } from "../../result-shaping.js";
import type { ToolResult, ToolSpec } from "../../tool-spec.js";
import { gatewayExamples } from "../guidance.js";
import { misplacedFieldHint, nulledNestedFieldHint } from "../misplaced-fields.js";
import {
	allowedSet,
	directCallGuidance,
	envelopeHint,
	GATEWAY_DISPATCH_FORWARD_NOTICE,
	type GatewayToolContext,
	mcpLaunchOptions,
	READ_ONLY_REFUSED_CLASSES,
	SANDBOX_ADMITTED_TOOLS,
	withModelLine,
	withValidationHints,
} from "./helpers.js";

async function resolveGatewayCapability(
	ctx: GatewayToolContext,
	name: string,
	options: ToolInvokeOptions | undefined,
	allowDirect = false,
): Promise<{ spec: ToolSpec } | { spec: null; message: string }> {
	let spec = ctx.registry.get(name as ToolName);
	if (isMcpToolName(name) && ctx.deps.mcp) {
		const ensured = await ctx.deps.mcp.ensure(name, mcpLaunchOptions(options));
		if (ensured.spec === null)
			return { spec: null, message: `gateway: ${ensured.reason ?? `unknown capability ${name}`}` };
		spec = ensured.spec;
	}
	if (spec === undefined) {
		return {
			spec: null,
			message: ctx.unknownCapabilityMessage(name, options),
		};
	}
	if (!allowDirect && surfaceSpecPlacement(spec, allowedSet(options)) === "direct") {
		return {
			spec: null,
			message: `gateway: ${directCallGuidance(name)}`,
		};
	}
	return { spec };
}

/**
 * True when a read-only run can never make this built-in call, so admission's read-only denial is certain to fire
 * before anything runs: both the call's classification and the tool's declared class are a write, a system change,
 * a deletion or destructive git, none of which admission's read-only rule admits. Shell and check tools and every
 * tool that projects its effect onto a shell command stay out, because a contained command is admitted read-only.
 */
function readOnlyRefusesGateway(ctx: GatewayToolContext, name: string, args: Record<string, unknown>): boolean {
	if (!isBuiltinToolName(name as ToolName) || SANDBOX_ADMITTED_TOOLS.has(name)) return false;
	const spec = ctx.registry.get(name as ToolName);
	if (spec === undefined || spec.safetyCall !== undefined) return false;
	const declared = spec.readOnlyActionClass ?? spec.baseActionClass;
	const classified = classify({ tool: name, args }).actionClass;
	return (
		READ_ONLY_REFUSED_CLASSES.has(declared) &&
		READ_ONLY_REFUSED_CLASSES.has(classified === "unknown" ? declared : classified)
	);
}

/**
 * The capability a call or chain step runs, decided and settled as an inner row under the step's own id, so each
 * of its tool.decided rows has a tool.settled (C-9). The model's gateway call settles itself in agent-tools.
 */
async function invokeGatewayInner(
	ctx: GatewayToolContext,
	name: string,
	args: Record<string, unknown>,
	options: ToolInvokeOptions,
): ReturnType<ToolRegistry["invoke"]> {
	const started = performance.now();
	let parkedMs = 0;
	const inner: ToolInvokeOptions = {
		...options,
		gatewayInner: true,
		onParked: (ms) => {
			parkedMs += ms;
			options.onParked?.(ms);
		},
	};
	const settle = (verdict: Awaited<ReturnType<ToolRegistry["invoke"]>> | null): void => {
		if (verdict?.kind === "not_visible") return;
		const durationMs = Math.max(0, Math.round(performance.now() - started - parkedMs));
		withToolTelemetryContext(inner, () =>
			telemetryHub().emit("tool.settled", {
				tool: name,
				durationMs,
				...(parkedMs > 0 ? { parkedMs: Math.round(parkedMs) } : {}),
				...(verdict?.kind === "blocked"
					? {
							outcome: "blocked" as const,
							blocked: verdict.deniedPark
								? ("denied-park" as const)
								: verdict.redundantRepeat
									? ("redundant-repeat" as const)
									: ("refused" as const),
						}
					: {
							outcome: verdict === null || verdict.result.kind === "error" ? ("error" as const) : ("ok" as const),
							...(verdict === null ? {} : { resultBytes: Buffer.byteLength(toolResultContextText(verdict.result)) }),
						}),
				inner: true,
			}),
		);
	};
	let verdict: Awaited<ReturnType<ToolRegistry["invoke"]>>;
	try {
		verdict = await ctx.registry.invoke({ tool: name, args }, inner);
	} catch (error) {
		settle(null);
		throw error;
	}
	settle(verdict);
	return verdict;
}

export async function runGatewayCall(
	ctx: GatewayToolContext,
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
	allowDirect = false,
): Promise<ToolResult> {
	const name = typeof args.capability === "string" ? args.capability.trim() : "";
	if (name.length === 0) {
		return { kind: "error", message: `gateway: op="call" requires capability; ${envelopeHint(args)}` };
	}
	const allowed = allowedSet(options);
	// A restricted run gets one refusal for every name off its surface, so it
	// cannot probe which registered tools or declared MCP servers exist.
	if (allowed !== null && !allowed.has(name)) {
		// A read-only run's envelope withholds its writes, and admission refuses a write as read-only before it
		// weighs tool scope, so the model hears why and what lifts it, not to widen a scope that never would.
		// Nothing off the surface is ever invoked: the registry decides admission alone and renders its read-only
		// denial, and anything admission would not deny as read-only gets the surface refusal.
		const innerArgs = isRecord(args.args) ? args.args : {};
		if (
			(ctx.deps.readOnly === true || options?.turnConstraints?.readOnly === true) &&
			readOnlyRefusesGateway(ctx, name, innerArgs)
		) {
			const { approval: _approval, ...outer } = options ?? {};
			const refusal = ctx.registry.readOnlyRefusal?.(
				{ tool: name, args: innerArgs },
				{ ...outer, nested: !allowDirect, gatewayInner: true },
			);
			const reasonCode = refusal?.decision.policy?.reasonCode;
			if (refusal != null && (reasonCode === "dispatch:read_only" || reasonCode === "task:read_only"))
				return nestedBlockedResult(refusal);
		}
		return ctx.outsideSurface(name, allowed, options);
	}
	if (allowed === null && ctx.unknownCapability(name))
		return {
			kind: "error",
			message: ctx.unknownCapabilityMessage(name, options),
			details: { refusal: { kind: "unknown_capability" } },
		};
	// dispatch is the direct tool models most often reach through the gateway;
	// the call forwards to it instead of costing a round on a refusal.
	const resolved = await resolveGatewayCapability(ctx, name, options, allowDirect || name === ToolNames.Dispatch);
	if (resolved.spec === null) {
		// A recorded tool the upgraded server dropped fails here, before any run (K9).
		const changed = isMcpToolName(name) ? (ctx.deps.mcp?.takeCatalogChange(name) ?? null) : null;
		return { kind: "error", message: changed === null ? resolved.message : `${changed}\n${resolved.message}` };
	}
	const spec = resolved.spec;
	try {
		ctx.deps.onCapabilityCalled?.(spec.name);
	} catch {
		// Outcome recording never costs the call it observes.
	}
	if (args.args !== undefined && !isRecord(args.args)) {
		return { kind: "error", message: `gateway: args for ${spec.name} must be a JSON object` };
	}
	const rawArgs: Record<string, unknown> = isRecord(args.args) ? args.args : {};
	// The direct path runs the capability's normalizer ahead of schema
	// validation (agent-tools wires it as pi's prepareArguments), so a prose
	// limitation reason or a JSON-string run_script array lands the same way
	// here. Admission-prepared tools keep theirs on the registry path there too.
	const preparedArgs = spec.prepareAdmissionArguments ? rawArgs : prepareToolArgs(spec, rawArgs);
	// The same coercion pi-ai applies to a direct call's arguments before
	// execute, so "5" reaches a number field as 5 either way.
	let validated: Record<string, unknown>;
	try {
		validated = validateEngineToolArguments(
			{ name: spec.name, description: spec.description, parameters: spec.parameters },
			{ type: "toolCall", id: options?.toolCallId ?? "", name: spec.name, arguments: preparedArgs },
		) as Record<string, unknown>;
	} catch (error) {
		const examples = gatewayExamples(spec, "", 1, allowed);
		// A schema the model read from an outdated recording is the likeliest
		// reason for the rejection, so the catalog change line belongs here (K9).
		const changed = isMcpToolName(spec.name) ? (ctx.deps.mcp?.takeCatalogChange(spec.name) ?? null) : null;
		const errorMessage = error instanceof Error ? error.message : String(error);
		const rejection = withValidationHints(errorMessage, [
			misplacedFieldHint(spec.parameters, preparedArgs),
			nulledNestedFieldHint(errorMessage, preparedArgs),
		]);
		return {
			kind: "error",
			message:
				(changed !== null ? `${changed}\n` : "") +
				`gateway: ${spec.name} arguments rejected: ${rejection}. Use gateway(op="describe", capability="${spec.name}") for the schema.` +
				(examples.length > 0 ? ` Example to adapt, not retry verbatim: ${JSON.stringify(examples[0])}` : ""),
		};
	}
	// The nested call keeps the outer options (signal, ids, skill policy,
	// progress, park accounting) minus any one-shot approval, which was
	// granted to the gateway call and must not travel to the capability.
	const { approval: _approval, ...outer } = options ?? {};
	const verdict = await invokeGatewayInner(ctx, spec.name, validated, { ...outer, nested: !allowDirect });
	if (verdict.kind === "not_visible") return { kind: "error", message: `gateway: ${verdict.reason}` };
	const admission = allowDirect
		? {
				outcome: verdict.kind === "blocked" ? "blocked" : verdict.result.kind === "ok" ? "ok" : "error",
				actionClass: verdict.decision.classification.actionClass,
				decision:
					verdict.kind === "blocked" && verdict.deniedPark === true
						? "permission_requested"
						: verdict.decision.kind === "allow"
							? "allowed"
							: verdict.decision.kind === "ask"
								? "permission_requested"
								: "blocked",
				...(verdict.decision.policy?.ruleId ? { ruleId: verdict.decision.policy.ruleId } : {}),
				...(verdict.decision.policy?.reasonCode ? { reasonCode: verdict.decision.policy.reasonCode } : {}),
				...(verdict.kind === "blocked" ? { blockReason: verdict.reason } : {}),
				...(verdict.kind === "ok" && verdict.result.kind === "ok" && verdict.result.terminate === true
					? { terminate: true }
					: {}),
				// A verify step naming no declared check ran nothing; receipts must not fold it as a failed check.
				...(verdict.kind === "ok" && verdict.result.details?.unresolved === true ? { unresolved: true } : {}),
			}
		: undefined;
	if (verdict.kind === "blocked") {
		const result = nestedBlockedResult(verdict);
		return { ...result, details: { ...result.details, ...(admission ? { chainAdmission: admission } : {}) } };
	}
	// A successful call still answers the stale catalog the model read. A chain
	// step keeps its result as later steps bind it; the chain says the line once.
	const changed =
		verdict.result.kind === "ok" && isMcpToolName(spec.name)
			? (ctx.deps.mcp?.takeCatalogChange(spec.name) ?? null)
			: null;
	const executed: ToolResult = {
		...verdict.result,
		details: {
			...verdict.result.details,
			capability: spec.name,
			...(admission ? { chainAdmission: admission } : {}),
			...(changed !== null && allowDirect ? { catalogChange: changed } : {}),
		},
	};
	const lined = changed !== null && !allowDirect ? withModelLine(executed, changed) : executed;
	// The forward is a normalization (fleet design 4.7): the result says so once, so the next call goes direct.
	const forwarded =
		!allowDirect && spec.name === ToolNames.Dispatch ? withModelLine(lined, GATEWAY_DISPATCH_FORWARD_NOTICE) : lined;
	carryDispositionProjection(verdict.result, forwarded);
	// Carry the child's resolved sizing only for a single `op=call` of a trusted opted-in capability
	// (Bash, built MCP specs, or a collected background shell), never for chain aggregates or other tools (#66).
	const recordedSizing = !allowDirect ? resolvedResultSizing(verdict.result) : undefined;
	const childSizing =
		recordedSizing?.strictFit && (isScopedResultBudgetSpec(spec) || recordedSizing.collectedShell !== undefined)
			? recordedSizing
			: undefined;
	return nestedExecutedResult(forwarded, verdict, childSizing);
}
