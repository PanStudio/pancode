// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { normalizeGatewayArguments } from "../../core/gateway-envelope.js";
import { type ToolName, ToolNames } from "../../core/tool-names.js";
import { surfaceSpecPlacement } from "../../core/tool-surface.js";
import { StringEnum } from "../../engine/ai.js";
import type { ToolSurface } from "../lazy-tool.js";
import type { ToolInvokeOptions, ToolRegistry } from "../registry/contract.js";
import { nestedChainResult } from "../registry/nested-calls.js";
import type { ToolResult, ToolSpec } from "../tool-spec.js";
import { runGatewayChain } from "./chain.js";
import type { McpCapabilitySource } from "./mcp-capability-types.js";
import { runGatewayCall } from "./tool/call.js";
import { runGatewayDescribe } from "./tool/describe.js";
import { runGatewayFind } from "./tool/find.js";
import {
	allowedSet,
	createGatewayToolContext,
	type GatewayToolDeps,
	parametersHint,
	withModelLine,
} from "./tool/helpers.js";

export type { McpCapabilitySource } from "./mcp-capability-types.js";
export type { GatewayCapabilityEntry, GatewayToolDeps } from "./tool/helpers.js";

/**
 * The gateway: one stable find/describe/call schema through which the model
 * reaches every secondary capability. A call is not a new authority path: the
 * gateway resolves the capability and invokes it through the registry under
 * the capability's own name, so the safety net, the skill surface, the
 * autonomy mapping, parking for approval, before/after hooks, result shaping,
 * and the audit row all happen exactly as for a direct call. The result is
 * the capability's result with `details.capability` stamped on it, and a
 * refused capability refuses the gateway call with the same verdict.
 */

const GATEWAY_OPS = ["find", "describe", "call", "chain"] as const;

const DESCRIPTION =
	'Discover builtin, extension and MCP capabilities. op="find" searches; an exact name adds its schema. op="describe" returns a schema; op="call" runs it with args under its own admission; op="chain" runs steps of any tool but gateway. Put capability at top level, its parameters in args. After an argument error, describe the capability before retrying. Discovery grants no authority.';

const gatewayToolSurface: ToolSurface = {
	name: ToolNames.Gateway,
	description: DESCRIPTION,
	parameters: Type.Object({
		op: StringEnum(GATEWAY_OPS, { description: "Gateway operation." }),
		capability: Type.Optional(Type.String({ description: "describe and call: the capability name." })),
		query: Type.Optional(Type.String({ description: "find: task terms or the next step." })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 300, description: "find: page size." })),
		offset: Type.Optional(Type.Integer({ minimum: 0, description: "find: nextOffset." })),
		// The find payload names the exact refresh call for a server whose catalog
		// is missing, so the remedy is taught where it is needed rather than
		// carried in every turn's attached schema.
		server: Type.Optional(Type.String({ description: "find: one MCP server id." })),
		refresh: Type.Optional(Type.Boolean({ description: "find: list that server live." })),
		args: Type.Optional(
			Type.Record(Type.String(), Type.Unknown(), {
				description: "call: the capability's arguments matching its described schema; nest them here.",
			}),
		),
		steps: Type.Optional(
			// Typed items, as parseSteps reads them: untyped ones left a Gemini route nothing to fill, and it nulled every
			// step's args (mining-9). The normalizer parses a JSON-string step args before this schema validates it.
			Type.Array(
				Type.Object({
					id: Type.Optional(Type.String()),
					capability: Type.String(),
					args: Type.Record(Type.String(), Type.Unknown()),
					after: Type.Optional(Type.Array(Type.String())),
				}),
				{
					maxItems: 16,
					// A known edit and its check finish in one round (Astra r9-3); the full
					// step contract stays in describe, so the attached bytes barely move.
					description:
						'chain: a known edit then its check is [{id:e,capability:edit,args:{path,edits}},{id:v,capability:verify,args:{check},after:[e]}]. Bindings: describe capability="gateway".',
				},
			),
		),
	}),
	baseActionClass: "read",
	executionMode: "sequential",
};

/** What `find` would list for this run with each capability's full description, for a caller that filters them. */
export function gatewayCapabilityItems(
	registry: ToolRegistry,
	mcp: McpCapabilitySource | undefined,
	options: ToolInvokeOptions | undefined,
): Array<{ name: string; description: string }> {
	const allowed = allowedSet(options);
	const admitted = (name: string): boolean => allowed === null || allowed.has(name);
	const entries = new Map<string, string>();
	for (const spec of registry.listAll()) {
		if (surfaceSpecPlacement(spec, allowed) === "gateway" && admitted(spec.name))
			entries.set(spec.name, spec.description);
	}
	for (const entry of mcp?.catalog().entries ?? []) {
		if (admitted(entry.name)) entries.set(entry.name, entry.description);
	}
	return [...entries].map(([name, description]) => ({ name, description }));
}

export function createGatewayTool(deps: GatewayToolDeps): ToolSpec {
	const ctx = createGatewayToolContext(deps);

	return {
		...gatewayToolSurface,
		prepareArguments: normalizeGatewayArguments,
		async run(rawArgs, options): Promise<ToolResult> {
			const args = normalizeGatewayArguments(rawArgs);
			const op = typeof args.op === "string" ? args.op : "";
			// Discovery scope belongs to find alone. Accepting it elsewhere would
			// read as a way to launch a server from describe or call, which
			// neither path does on its own.
			// No op reads a `parameters` envelope. Find ignored it and listed the whole catalog, so every op
			// refuses a non-empty one with the shape it meant; an empty one was dropped on normalize (bt-23).
			if (args.parameters !== undefined) {
				return {
					kind: "error",
					message: `gateway: op="${op}" does not read a parameters envelope; ${parametersHint(args)}`,
				};
			}
			if (op !== "find" && (args.server !== undefined || args.refresh !== undefined)) {
				return { kind: "error", message: `gateway: server and refresh apply to op="find", not op="${op}"` };
			}
			if (op === "find") return runGatewayFind(ctx, args, options);
			if (op === "describe") return runGatewayDescribe(ctx, args, options);
			if (op === "call") return runGatewayCall(ctx, args, options);
			if (op === "chain") {
				// `steps` nested in args was lifted beside op on normalize (C-8).
				const executed: ToolResult[] = [];
				const result = await runGatewayChain(
					args.steps,
					{
						getSpec: (name) => ctx.registry.get(name as ToolName),
						call: async (name, stepArgs, stepOptions) => {
							const step = await runGatewayCall(ctx, { capability: name, args: stepArgs }, stepOptions, true);
							executed.push(step);
							return step;
						},
					},
					options,
				);
				const changes = [
					...new Set(
						executed.flatMap((step) => (typeof step.details?.catalogChange === "string" ? [step.details.catalogChange] : [])),
					),
				];
				return nestedChainResult(changes.length > 0 ? withModelLine(result, changes.join("\n")) : result, executed);
			}
			return { kind: "error", message: `gateway: op must be ${GATEWAY_OPS.join(", ")}; got '${op}'` };
		},
	};
}
