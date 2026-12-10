// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Tool placement: which registered tools carry an attached schema on every
 * turn (direct) and which are reached through the gateway's find/describe/call
 * results (gateway). The coordinator uses a small basic projection; the builtin
 * table and namespace rules place tools on every other surface. Registry
 * declarations take precedence over those defaults.
 *
 * Placement changes what the model sees, never what a call is allowed to do:
 * a capability behind the gateway runs through the same admission as a direct
 * call, under its own name and action class, and the ledger consumers unwrap
 * a gateway call back to that capability through {@link effectiveToolCall}.
 *
 * Pure module: no I/O, no registry construction. Imported by the prompt
 * compiler and by ledger consumers, so it depends on core leaves only.
 */

import { normalizeGatewayArguments } from "./gateway-envelope.js";
import {
	type BuiltinToolName,
	isBuiltinToolName,
	isHarnessExtensionToolName,
	isMcpToolName,
	type ToolName,
	ToolNames,
} from "./tool-names.js";
import { isRecord } from "./type-guards.js";

export type ToolPlacement = "direct" | "gateway";

/**
 * The coordinator's attached surface: the four basic coding tools a minimal
 * coding agent carries (read, bash, edit, write), grep and code_nav so finding
 * code never goes through the shell (row 145), context directly so skills,
 * workspace, settings, budget and recall match workers without a gateway
 * round-trip, gateway as the composition wrapper, the orchestrator's own job
 * (dispatch, verify, ask_user, and monitor, steer and tasks, which follow a
 * dispatch through: behind the gateway 53 of 54 overnight dispatches blocked on
 * their workers), and consult, whose filter only pays off when the agent
 * reaches for it before reading. consult registers only when a route is named
 * at startup. The set is fixed for the session (#423). Everything else is
 * learned on demand; workers retain their recipe surface.
 */
export const COORDINATOR_DIRECT_TOOLS: ReadonlySet<string> = new Set([
	ToolNames.Read,
	ToolNames.Bash,
	ToolNames.Edit,
	ToolNames.Write,
	ToolNames.Grep,
	ToolNames.CodeNav,
	ToolNames.Context,
	ToolNames.Gateway,
	ToolNames.Dispatch,
	ToolNames.Monitor,
	ToolNames.Steer,
	ToolNames.Tasks,
	ToolNames.Verify,
	ToolNames.AskUser,
	// Registered only while this TUI session has an attach host open with ceiling pair or approver.
	ToolNames.PageOperator,
	ToolNames.Consult,
	ToolNames.Finish,
	// Attached only to a session that starts with `context.memory.surfaces.lessons: agent` or `side` (DESIGN 4.4, Q2).
	ToolNames.MemoryNote,
]);

/**
 * Attached as well where the coordinator draws the terminal UI, so a lead
 * opens peer tabs and records its own choices without a gateway round-trip.
 * A headless run and an ACP session reach no terminal and keep both behind
 * the gateway, so their requests carry the same schemas as before.
 */
const TUI_COORDINATOR_DIRECT_TOOLS: ReadonlySet<string> = new Set([ToolNames.Terminal, ToolNames.Decide]);

export function coordinatorToolPlacement(name: string, tui: boolean): ToolPlacement {
	return COORDINATOR_DIRECT_TOOLS.has(name) || (tui && TUI_COORDINATOR_DIRECT_TOOLS.has(name)) ? "direct" : "gateway";
}

/**
 * Builtin placement. Direct: the fundamental coding operations, context and
 * repository understanding, executable verification, the script runner, the
 * gateway itself, and the ORCHESTRATE and INTERACT planes (operator decision,
 * v0.4.9 handoff §5). Gateway: everything secondary, discovered on demand.
 */
export const TOOL_PLACEMENT: Readonly<Record<BuiltinToolName, ToolPlacement>> = {
	[ToolNames.Read]: "direct",
	[ToolNames.Evidence]: "gateway",
	[ToolNames.Detail]: "gateway",
	[ToolNames.Grep]: "direct",
	[ToolNames.Find]: "direct",
	[ToolNames.Ls]: "direct",
	[ToolNames.Count]: "direct",
	[ToolNames.CodeNav]: "direct",
	[ToolNames.Context]: "direct",
	[ToolNames.SelfCompact]: "direct",
	[ToolNames.CredentialPresent]: "gateway",
	[ToolNames.PancodeDocs]: "gateway",
	[ToolNames.PancodeHub]: "gateway",
	[ToolNames.Data]: "gateway",
	[ToolNames.Store]: "gateway",
	[ToolNames.MemoryRecall]: "gateway",
	[ToolNames.Write]: "direct",
	[ToolNames.Edit]: "direct",
	[ToolNames.Bash]: "direct",
	[ToolNames.Git]: "gateway",
	[ToolNames.Verify]: "direct",
	[ToolNames.RunScript]: "direct",
	[ToolNames.Dispatch]: "direct",
	[ToolNames.Job]: "gateway",
	[ToolNames.Monitor]: "direct",
	[ToolNames.Steer]: "direct",
	[ToolNames.Tasks]: "direct",
	[ToolNames.Ledger]: "direct",
	[ToolNames.Terminal]: "direct",
	[ToolNames.Agents]: "gateway",
	[ToolNames.Limitation]: "direct",
	[ToolNames.Finish]: "direct",
	[ToolNames.Decide]: "direct",
	[ToolNames.Consult]: "direct",
	[ToolNames.MemoryNote]: "direct",
	[ToolNames.Vision]: "gateway",
	[ToolNames.Browser]: "gateway",
	[ToolNames.FleetTransfer]: "gateway",
	[ToolNames.WebRead]: "gateway",
	[ToolNames.WebFetch]: "gateway",
	[ToolNames.AskUser]: "direct",
	[ToolNames.PageOperator]: "direct",
	[ToolNames.ConfigurePancode]: "gateway",
	[ToolNames.RestartSession]: "gateway",
	[ToolNames.Report]: "gateway",
	[ToolNames.Artifact]: "gateway",
	[ToolNames.Gateway]: "direct",
};

/** Placement of a tool by name: the builtin table, then the dynamic namespaces. Unknown names are direct. */
export function toolPlacement(name: string): ToolPlacement {
	if (isBuiltinToolName(name as ToolName)) return TOOL_PLACEMENT[name as BuiltinToolName];
	if (isHarnessExtensionToolName(name) || isMcpToolName(name)) return "gateway";
	return "direct";
}

/** Placement of a registered spec: its explicit declaration wins, then the name rule. */
export function toolSpecPlacement(spec: { name: string; placement?: ToolPlacement }): ToolPlacement {
	return spec.placement ?? toolPlacement(spec.name);
}

/**
 * Directory listing, path search and file counts that bash already runs as
 * recognized commands: `ls`, `find` and `wc` on workspace paths need no
 * approval. A surface that attaches bash reaches these through the gateway
 * instead of carrying their schemas on every request (1.2 KB of a coder's for
 * the first two), and a surface without bash, such as a delegated writer's,
 * keeps them attached.
 */
const SHELL_COVERED_TOOLS: ReadonlySet<string> = new Set([ToolNames.Find, ToolNames.Ls, ToolNames.Count]);

/**
 * Placement of a tool by name on one admitted surface. `null` is an unscoped
 * surface, which gets the name rule. Every consumer that decides direct versus
 * gateway for a run (schema attachment, the attested signature, the worker
 * prompt, gateway admission and find) asks this one function, so they agree.
 */
function surfaceToolPlacement(name: string, surface: Pick<ReadonlySet<string>, "has"> | null): ToolPlacement {
	if (surface !== null && SHELL_COVERED_TOOLS.has(name) && surface.has(ToolNames.Bash)) return "gateway";
	return toolPlacement(name);
}

/** A registered spec on one surface: its explicit declaration wins, then the surface rule. */
export function surfaceSpecPlacement(
	spec: { name: string; placement?: ToolPlacement },
	surface: Pick<ReadonlySet<string>, "has"> | null,
): ToolPlacement {
	return spec.placement ?? surfaceToolPlacement(spec.name, surface);
}

export type GatewayCapabilityKind = "builtin" | "extension" | "mcp";

/** Which namespace a gateway capability belongs to, for find listings and describe notes. */
export function gatewayCapabilityKind(name: string): GatewayCapabilityKind {
	if (isMcpToolName(name)) return "mcp";
	if (isHarnessExtensionToolName(name)) return "extension";
	return "builtin";
}

/**
 * Whether a runtime's tool loop is PanCode's own, so the `gateway` tool is
 * attached to it. An external agent loop (a CLI subprocess, the Claude SDK)
 * runs its own tools and never sees PanCode's gateway. Dispatch admission and the
 * worker's attested signature both read this one predicate, so the approved
 * and the announced surfaces agree on whether `gateway` is on them (#449).
 */
export function runtimeAttachesGateway(runtime: { readonly kind: string; readonly id: string }): boolean {
	return runtime.kind === "http" && runtime.id !== "claude-sdk";
}

/**
 * Add `gateway` to a capability list that names any gateway-placed capability.
 * The envelope resolver applies it once to a worker's list (fleet M7) and the
 * worker attests exactly those names, which keeps the orchestrator's approved
 * tool signature equal to the one the worker attests; the main session's
 * `effectiveToolNames` applies it to its own registry.
 * A list that reaches nothing behind the gateway gains nothing.
 */
export function withGatewayForCapabilities(names: ReadonlyArray<ToolName>): ToolName[] {
	const out = [...new Set(names)];
	if (out.includes(ToolNames.Gateway)) return out;
	const surface = new Set<string>(out);
	if (!out.some((name) => surfaceToolPlacement(name, surface) === "gateway")) return out;
	out.push(ToolNames.Gateway);
	return out;
}

/**
 * The direct projection of a capability surface: the names that carry an
 * attached schema. Gateway-placed capabilities drop out and, when any was
 * present, `gateway` stands in for them. Used wherever a prompt or a display
 * lists "direct tools" from an admitted capability list. `promoted` names the
 * capabilities whose registered spec overrides the name rule with a direct
 * placement (an extension's promoted tools), which only the registry knows.
 */
export function directSurfaceNames(names: ReadonlyArray<string>, promoted?: ReadonlySet<string>): string[] {
	const surface = new Set(names);
	const seen = new Set<string>();
	const out: string[] = [];
	let reachesGateway = false;
	for (const name of names) {
		if (seen.has(name)) continue;
		seen.add(name);
		if (promoted?.has(name) !== true && surfaceToolPlacement(name, surface) === "gateway") {
			reachesGateway = true;
			continue;
		}
		out.push(name);
	}
	if (reachesGateway && !out.includes(ToolNames.Gateway)) out.push(ToolNames.Gateway);
	return out;
}

interface EffectiveToolCall {
	/** The capability that actually ran: the inner tool for a gateway call, the tool itself otherwise. */
	toolName: string;
	/** That capability's own arguments, when the record carried any. */
	args: Record<string, unknown> | undefined;
	/** True when the record was a gateway call unwrapped to its capability. */
	viaGateway: boolean;
}

/**
 * What a chain appends to a step output it cut to that step's share of the
 * aggregate allowance. The text before it is exactly what the model saw.
 */
export const CHAIN_OUTPUT_TRUNCATED_MARKER = "\n[chain output truncated]";

export interface GatewayChainReceipt {
	id: string;
	capability: string;
	args: Record<string, unknown>;
	result: Record<string, unknown>;
	/** The chain cut this step's output; `result.content` holds only the part the model saw. */
	truncated?: true;
	admission: {
		outcome: "ok" | "error" | "blocked";
		decision: "allowed" | "blocked" | "permission_requested";
		actionClass: string;
		terminate?: boolean;
		ruleId?: string;
		reasonCode?: string;
		blockReason?: string;
		/** The step named a check that does not exist, so nothing ran. */
		unresolved?: true;
	};
}

/** Settled, admitted children of a real gateway aggregate, for receipt accounting. */
export function gatewayChainReceipts(toolName: string, result: unknown): GatewayChainReceipt[] {
	const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
	if (
		toolName !== ToolNames.Gateway ||
		details?.op !== "chain" ||
		(details.capability !== undefined && details.capability !== ToolNames.Context) ||
		!Array.isArray(details.chainResults)
	)
		return [];
	const cut = new Set(
		(Array.isArray(details.steps) ? details.steps : []).flatMap((row) =>
			isRecord(row) && row.truncated === true && typeof row.id === "string" ? [row.id] : [],
		),
	);
	return details.chainResults.slice(0, 16).flatMap((child) => {
		// A step whose `$from` binding failed carries no `args` and no admission:
		// it never ran, so it is never an admitted operation here.
		if (
			!isRecord(child) ||
			typeof child.id !== "string" ||
			typeof child.capability !== "string" ||
			child.capability === ToolNames.Gateway ||
			!isRecord(child.args) ||
			!isRecord(child.result) ||
			!isRecord(child.result.details)
		)
			return [];
		const admission = child.result.details.chainAdmission;
		if (
			!isRecord(admission) ||
			(admission.outcome !== "ok" && admission.outcome !== "error" && admission.outcome !== "blocked") ||
			(admission.decision !== "allowed" &&
				admission.decision !== "blocked" &&
				admission.decision !== "permission_requested") ||
			typeof admission.actionClass !== "string"
		)
			return [];
		return [
			{
				id: child.id,
				capability: child.capability,
				args: child.args,
				result: child.result,
				...(cut.has(child.id) ? { truncated: true as const } : {}),
				admission: {
					outcome: admission.outcome,
					decision: admission.decision,
					actionClass: admission.actionClass,
					...(admission.terminate === true ? { terminate: true } : {}),
					...(typeof admission.ruleId === "string" ? { ruleId: admission.ruleId } : {}),
					...(typeof admission.reasonCode === "string" ? { reasonCode: admission.reasonCode } : {}),
					...(typeof admission.blockReason === "string" ? { blockReason: admission.blockReason } : {}),
					...(admission.outcome === "error" && admission.unresolved === true ? { unresolved: true as const } : {}),
				},
			},
		];
	});
}

/**
 * Unwrap a ledger tool record to the capability it stands for. Every consumer
 * keyed on tool names (artifact folding, the read ledger, the path index,
 * mutation observers, evidence, transcript rendering) resolves the record
 * through this one helper so a `gateway` row never becomes an opaque "gateway
 * succeeded" entry that hides the artifact, git, or fetch it performed.
 *
 * The capability comes from the result details when they are present (the
 * gateway stamps `details.capability` on every call result) and from the
 * call arguments otherwise, read through `normalizeGatewayArguments` so an
 * `args`-only shorthand the gateway ran as a call reads as that call. Find, describe and
 * chain records stay `gateway`. A chain that loaded a skill stamps
 * `capability: "context"` on its aggregate details for activation telemetry;
 * the aggregate is still the chain, and its children speak for themselves
 * through `gatewayChainReceipts` and `expandChainMessages`.
 */
export function effectiveToolCall(toolName: string, args: unknown, details?: unknown): EffectiveToolCall {
	const record = isRecord(args) ? args : undefined;
	if (toolName !== ToolNames.Gateway) return { toolName, args: record, viaGateway: false };
	if (record?.op === "chain" || (isRecord(details) && details.op === "chain"))
		return { toolName, args: record, viaGateway: false };
	const envelope = record === undefined ? undefined : normalizeGatewayArguments(record);
	const fromDetails = isRecord(details) && typeof details.capability === "string" ? details.capability : null;
	const fromArgs = envelope?.op === "call" && typeof envelope.capability === "string" ? envelope.capability : null;
	const capability = (fromDetails ?? fromArgs)?.trim() ?? "";
	if (capability.length === 0 || capability === ToolNames.Gateway) return { toolName, args: record, viaGateway: false };
	return { toolName: capability, args: isRecord(envelope?.args) ? envelope.args : undefined, viaGateway: true };
}

const EXTENSION_TOOL_PREFIX = "extension_";

/** A tool result owned by or targeting an extension tool, direct or through the gateway. */
export function isExtensionToolResult(input: {
	toolName?: unknown;
	owner?: unknown;
	details?: Record<string, unknown> | null;
}): boolean {
	if (isRecord(input.owner) && input.owner.kind === "extension") return true;
	if (typeof input.toolName === "string" && input.toolName.startsWith(EXTENSION_TOOL_PREFIX)) return true;
	const capability = input.details?.capability;
	return typeof capability === "string" && capability.startsWith(EXTENSION_TOOL_PREFIX);
}

/**
 * Whether a settled tool error (`isError: true` / `outcome: "error"`) is a refusal rather than an execution failure:
 * refused `finish` calls (`tools_open`, sibling/missing-output gates) and extension tool errors outside
 * an interview (e.g. a gate or write guard rejecting a call). Shared by headless run accounting (`tools.refused`)
 * and session run digests (`refusals.toolRefusals`) so both classify identical calls identically.
 */
export function isRefusedToolError(input: {
	toolName?: unknown;
	owner?: unknown;
	details?: Record<string, unknown> | null;
}): boolean {
	if (input.toolName === ToolNames.Finish || input.details?.capability === ToolNames.Finish) return true;
	if (!isExtensionToolResult(input)) return false;
	return !isRecord(input.details?.interview);
}

/**
 * Virtual child records for ledger consumers, never additional transcript
 * messages. They reference the persisted aggregate result, so recall remains
 * possible without inventing ledger ids. A failed chain can still have
 * successful writes or reads; only settled child results count, never planned
 * or pending steps. Provider history keeps its single gateway call/result.
 */
export function expandChainMessages<T>(entries: ReadonlyArray<T>): ReadonlyArray<T> {
	return entries.flatMap((entry) => {
		if (!isRecord(entry) || entry.kind !== "message" || entry.role !== "tool_result" || !isRecord(entry.payload))
			return [entry];
		const payload = entry.payload;
		const result = isRecord(payload.result) ? payload.result : undefined;
		const details = result && isRecord(result.details) ? result.details : undefined;
		if (
			payload.toolName !== ToolNames.Gateway ||
			details?.op !== "chain" ||
			(details.capability !== undefined && details.capability !== ToolNames.Context) ||
			!Array.isArray(details.chainResults)
		)
			return [entry];
		const children = details.chainResults.slice(0, 16).flatMap((child): T[] => {
			if (
				!isRecord(child) ||
				typeof child.id !== "string" ||
				typeof child.capability !== "string" ||
				!isRecord(child.args) ||
				!isRecord(child.result) ||
				typeof child.isError !== "boolean"
			)
				return [];
			const toolCallId = `${String(payload.toolCallId ?? entry.turnId)}:${child.id}`;
			return [
				{ ...entry, role: "tool_call", payload: { toolCallId, name: child.capability, args: child.args } } as T,
				{
					...entry,
					role: "tool_result",
					payload: { toolCallId, toolName: child.capability, result: child.result, isError: child.isError },
				} as T,
			];
		});
		return [entry, ...children];
	});
}
