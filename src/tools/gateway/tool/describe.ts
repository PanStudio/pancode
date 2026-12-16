// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isMcpToolName, type ToolName, ToolNames } from "../../../core/tool-names.js";
import { gatewayCapabilityKind, surfaceSpecPlacement } from "../../../core/tool-surface.js";
import { wireParameterSchema } from "../../agent-tools.js";
import type { ToolInvokeOptions } from "../../registry/contract.js";
import { resolveToolPromptHint, type ToolResult, type ToolSpec } from "../../tool-spec.js";
import { gatewayExamples } from "../guidance.js";
import {
	type AdmittedSurface,
	admissionNotes,
	allowedSet,
	autonomyNote,
	directCallGuidance,
	type GatewayToolContext,
	mcpLaunchOptions,
} from "./helpers.js";

/**
 * Describe an MCP capability the registry does not hold, from its recorded
 * catalog. This never launches the owning server: the schema shown here is a
 * snapshot, and the call path validates against the server's live listing,
 * so launching to describe would buy nothing and spend a process.
 */
export function describedGatewayFromCatalog(ctx: GatewayToolContext, name: string) {
	const found = ctx.deps.mcp?.metadata(name);
	if (found?.metadata == null) return { message: `gateway: ${found?.reason ?? `unknown capability ${name}`}` };
	const { metadata } = found;
	const authority = [
		...admissionNotes(metadata.name, metadata.actionClass),
		"Recorded catalog, not a live listing: the server's current schema is what a call validates against, and a tool it no longer offers fails rather than running.",
	];
	if (metadata.truncated) {
		authority.push(
			`The catalog this came from is incomplete; list the server again with gateway(op="find", server="${metadata.serverId}", refresh=true).`,
		);
	}
	if (metadata.catalogStale) {
		authority.push(
			`The catalog this came from is stale (older than the server's ttlMs); list the server again with gateway(op="find", server="${metadata.serverId}", refresh=true).`,
		);
	}
	const mcpNote = ctx.deps.mcp?.authorityNote(metadata.name, metadata.actionClass);
	if (mcpNote) authority.push(mcpNote);
	return {
		name: metadata.name,
		kind: "mcp",
		description: metadata.description,
		parameters: wireParameterSchema(metadata.parameters),
		actionClass: metadata.actionClass,
		executionMode: "sequential",
		catalog: metadata.provenance,
		...(metadata.catalogStale ? { catalogStale: true } : {}),
		authority,
		...ctx.serverInstructionsOf(metadata.name),
	};
}

function describeFromCatalog(ctx: GatewayToolContext, name: string): ToolResult {
	const described = describedGatewayFromCatalog(ctx, name);
	if ("message" in described) return { kind: "error", message: described.message };
	return {
		kind: "ok",
		output: JSON.stringify(described),
		details: { op: "describe", described: described.name, catalog: described.catalog },
	};
}

/** What describe answers for a spec the caller may see; find embeds it for an exact name hit. */
export function describedGatewaySpec(
	ctx: GatewayToolContext,
	spec: ToolSpec,
	direct: boolean,
	allowed: AdmittedSurface | null,
) {
	const name = spec.name;
	const kind = gatewayCapabilityKind(spec.name);
	const authority = direct
		? [directCallGuidance(spec.name), autonomyNote(spec.baseActionClass)]
		: admissionNotes(spec.name, spec.baseActionClass);
	if (spec.name === ToolNames.WebFetch) {
		authority.push(
			"A non-GET method or a body is an outward action and asks in default; use web_read when a plain GET is enough.",
		);
	}
	if (spec.name === ToolNames.Artifact) {
		authority.push("Writing an artifact does not end the turn: write the artifact, then close with a short reply.");
	}
	if (spec.name === ToolNames.Store) {
		// The admission class is per op (classifyStore), so the surface's read base class must not speak for every op.
		const base = authority.indexOf(autonomyNote(spec.baseActionClass));
		authority.splice(
			base < 0 ? authority.length : base,
			base < 0 ? 0 : 1,
			"Per op: tags, list, stat and get are read class and run at every autonomy level; create, put and note are write class and denied for read-only runs; remove, and a put over an existing blob, are destructive and ask in default. A worker may put and note only into the tags its dispatch grants (tags); otherwise its store is read-only and the dispatching session puts results.",
		);
	}
	if (spec.name === ToolNames.Scratchpad) {
		// The admission class is per op (classifyScratchpad), so the surface's read base class must not speak for every op.
		const base = authority.indexOf(autonomyNote(spec.baseActionClass));
		authority.splice(
			base < 0 ? authority.length : base,
			base < 0 ? 0 : 1,
			"Per op: list and get are read class and run at every autonomy level; set and retire are write class and denied in plan or read-only turns.",
		);
	}
	if (kind === "extension") {
		const digest = spec.sourceInfo?.extension ? ` ${spec.sourceInfo.extension.contentDigest.slice(0, 12)}` : "";
		authority.push(
			spec.safetyCall
				? `Extension${digest}: an installed command run with JSON input on the workspace; its argv is classified like a bash command, and a call admission contains runs inside the session's OS sandbox.`
				: `Extension${digest}: served by the extension runtime under the permissions approved at install.`,
		);
	}
	const mcpNote = kind === "mcp" ? ctx.deps.mcp?.authorityNote(spec.name, spec.baseActionClass) : null;
	if (mcpNote) authority.push(mcpNote);
	const examples = gatewayExamples(spec, "", 3, allowed);
	// A compact attached schema (dispatch) leaves fields out to save tokens; describe shows them all, as the
	// top-level fields they are, so none reads as a wrapper the call should send.
	if (direct && spec.modelParameters !== undefined) {
		authority.push(
			"parameters is the full schema; the attached schema is a compact subset of it. Every field listed is a top-level argument of the direct call, and canonical validation checks every call.",
		);
	}
	const usage = resolveToolPromptHint(spec.metadata?.promptHint, "session");
	return {
		name: spec.name,
		kind,
		description: spec.description,
		parameters: wireParameterSchema(spec.parameters),
		...(spec.metadata?.discoveryHint ? { orientation: spec.metadata.discoveryHint } : {}),
		actionClass: spec.baseActionClass,
		executionMode: spec.executionMode ?? "sequential",
		// A registered MCP spec came from this session's own listing, so it
		// carries the same provenance field a cached descriptor does.
		...(kind === "mcp" ? { catalog: "live", ...ctx.serverInstructionsOf(spec.name) } : {}),
		authority,
		...(examples.length > 0
			? {
					examples,
					exampleNote:
						"Substitute task values in these gateway arguments; examples do not establish that their sample paths exist.",
				}
			: {}),
		...(usage ? { usage } : {}),
		...(name === ToolNames.Gateway
			? {
					chain: {
						steps:
							'1..16 steps {id,capability,args,after?:[ids]}; steps execute registered tools. For schema discovery call gateway with op="describe" separately. Unique ids, no cycles or nested gateways. Direct tools may be steps.',
						binding:
							"In args, {$from:<step id>,path:[<keys>]} consumes output (text), json (decoded output), or details. References add dependencies. Values remain data, never evaluated code.",
						scheduling:
							"Independent read-class tools declaring parallel execution run up to four at once; all other operations serialize. Every step is validated and admitted under its own name, safety, skill policy and task scope.",
						boundaries:
							"Failure, cancellation, skill activation, user interview or terminal result stops scheduling. Inspect results and pending ids before continuing; never repeat completed mutations. Read first, then formulate an interview from evidence when the questions are not yet known.",
						composition:
							"Use dispatch tasks/mode=parallel or pipeline for worker assignments; load skills through context(scope=skills,name=...) only at their workflow step. Activation and operator answers require reasoning before continuation.",
					},
				}
			: {}),
	};
}

export async function runGatewayDescribe(
	ctx: GatewayToolContext,
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const name = typeof args.capability === "string" ? args.capability.trim() : "";
	if (name.length === 0)
		return {
			kind: "error",
			message: 'gateway: op="describe" requires a top-level capability name. Use gateway(op="find") to discover it.',
		};
	const allowed = allowedSet(options);
	// The admitted wrapper can describe its own transport syntax even when
	// scope named only an inner capability. This grants no child admission.
	if (allowed !== null && !allowed.has(name) && name !== ToolNames.Gateway)
		return ctx.outsideSurface(name, allowed, options);
	if (allowed === null && ctx.unknownCapability(name))
		return {
			kind: "error",
			message: ctx.unknownCapabilityMessage(name, options),
			details: { refusal: { kind: "unknown_capability" } },
		};
	let spec = ctx.registry.get(name as ToolName);
	if (spec === undefined && isMcpToolName(name) && ctx.deps.mcp) {
		// A restricted surface cannot refresh a catalog (runFind refuses it), so
		// an admitted name with none recorded launches its own server here, as
		// a call of that name would, and is described from the live listing.
		if (allowed === null || ctx.deps.mcp.metadata(name).metadata !== null) return describeFromCatalog(ctx, name);
		const ensured = await ctx.deps.mcp.ensure(name, mcpLaunchOptions(options));
		if (ensured.spec === null) {
			return { kind: "error", message: `gateway: ${ensured.reason ?? `unknown capability ${name}`}` };
		}
		spec = ensured.spec;
	}
	if (spec === undefined) {
		return {
			kind: "error",
			message: ctx.unknownCapabilityMessage(name, options),
		};
	}
	const direct = surfaceSpecPlacement(spec, allowed) === "direct";
	if (direct && name !== ToolNames.Dispatch && name !== ToolNames.Gateway) {
		return {
			kind: "error",
			message: `gateway: ${directCallGuidance(name)}`,
		};
	}
	const kind = gatewayCapabilityKind(spec.name);
	return {
		kind: "ok",
		output: JSON.stringify(describedGatewaySpec(ctx, spec, direct, allowed)),
		details: { op: "describe", described: spec.name, ...(kind === "mcp" ? { catalog: "live" } : {}) },
	};
}
