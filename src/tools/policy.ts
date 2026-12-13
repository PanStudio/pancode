// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { BUILTIN_TOOLS } from "../core/builtin-tools.js";
import {
	ALL_TOOL_NAMES,
	type BuiltinToolName,
	isBuiltinToolName,
	type ToolName,
	ToolNames,
} from "../core/tool-names.js";
import {
	DATA_OBSERVATION_SELF_CAP_BYTES,
	GATEWAY_FIND_SELF_CAP_BYTES,
	STORE_OBSERVATION_SELF_CAP_BYTES,
} from "./gateway/caps.js";
import { OBSERVATION_POLICY_SLACK_BYTES, OBSERVE_SELF_CAPS } from "./observation.js";
import { readMaxBytes } from "./read.js";
import type { ToolSpec } from "./tool-spec.js";

/**
 * Surface invariants for the builtin toolkit. Asserted once at bootstrap so
 * missing host tools or undersized registry backstop caps fail loudly.
 */

/**
 * OBSERVE envelope members and their self-caps. The registry policy cap must
 * sit at or above self cap + slack so the envelope's own notice line survives
 * the backstop. credential_present sits in the OBSERVE plane but returns a
 * typed boolean, so it carries no envelope cap. The gateway is listed for its
 * find listing, which uses the envelope's JSON stub rule.
 */
const OBSERVE_ENVELOPE_SELF_CAPS: ReadonlyArray<[BuiltinToolName, () => number]> = [
	[ToolNames.Read, () => readMaxBytes()],
	[ToolNames.Grep, () => OBSERVE_SELF_CAPS.grepContent],
	[ToolNames.Find, () => OBSERVE_SELF_CAPS.find],
	[ToolNames.Ls, () => OBSERVE_SELF_CAPS.ls],
	[ToolNames.CodeNav, () => OBSERVE_SELF_CAPS.codeNav],
	[ToolNames.Context, () => Math.max(OBSERVE_SELF_CAPS.contextSkills, OBSERVE_SELF_CAPS.contextWorkspace)],
	[ToolNames.PancodeDocs, () => OBSERVE_SELF_CAPS.contextDocs],
	[ToolNames.PancodeHub, () => OBSERVE_SELF_CAPS.contextHub],
	[ToolNames.Data, () => DATA_OBSERVATION_SELF_CAP_BYTES],
	[ToolNames.Store, () => STORE_OBSERVATION_SELF_CAP_BYTES],
	[ToolNames.Gateway, () => GATEWAY_FIND_SELF_CAP_BYTES],
];

/**
 * Builtin tools a native worker registry never registers on any host. The
 * harness validator reads this so a recipe naming one is told before dispatch
 * admission refuses the run. Bash and the network plane are host conditions
 * rather than recipe errors and stay out.
 */
export function isWorkerSurfaceExcludedTool(name: ToolName): boolean {
	if (!isBuiltinToolName(name)) return false;
	const { host } = BUILTIN_TOOLS[name];
	return host !== "every" && host !== "network" && host !== "shell" && host !== "ledger";
}

/**
 * Builtin tools a headless `pancode run` host never registers: the interactive
 * plane exists only when an `--answers` file stands in for the operator, and
 * `page_operator` exists only with a live TUI attach host.
 */
export function isHeadlessHostExcludedTool(name: ToolName, answers: boolean): boolean {
	if (!isBuiltinToolName(name)) return false;
	const { host } = BUILTIN_TOOLS[name];
	return host === "attach" || (!answers && (host === "interactive" || host === "self-repo"));
}

interface BuiltinToolPolicyOptions {
	includeDispatchTools?: boolean;
	includeInteractiveTools?: boolean;
	includeLedgerTools?: boolean;
	/**
	 * Unlike the others, this defaults to true: every registry registers
	 * the network plane unless a run explicitly asked to be hermetic, so an
	 * unset option must keep demanding it.
	 */
	includeNetworkTools?: boolean;
	/** Defaults to true like the network plane; only a host with no bash omits it. */
	includeShellTool?: boolean;
}

export function validateBuiltinToolPolicy(
	specs: ReadonlyArray<ToolSpec>,
	options: BuiltinToolPolicyOptions = {},
): string[] {
	const errors: string[] = [];
	const registered = new Map<ToolName, ToolSpec>();

	for (const spec of specs) {
		if (!isBuiltinToolName(spec.name)) {
			errors.push(`registered tool ${spec.name} is not in ToolNames`);
			continue;
		}
		registered.set(spec.name, spec);
	}

	// Envelope caps: the registry backstop must never cut an envelope notice.
	for (const [tool, selfCap] of OBSERVE_ENVELOPE_SELF_CAPS) {
		const spec = registered.get(tool);
		if (!spec) continue;
		const policyCap = spec.metadata?.resultSizePolicy?.maxBytes ?? 0;
		const required = selfCap() + OBSERVATION_POLICY_SLACK_BYTES;
		if (policyCap < required) {
			errors.push(`tool ${tool} policy cap ${policyCap}B sits below self cap + slack (${required}B)`);
		}
	}

	const includeDispatchTools = options.includeDispatchTools ?? false;
	const includeInteractiveTools = options.includeInteractiveTools ?? false;
	const includeLedgerTools = options.includeLedgerTools ?? false;
	const includeNetworkTools = options.includeNetworkTools ?? true;
	const includeShellTool = options.includeShellTool ?? true;
	for (const tool of ALL_TOOL_NAMES) {
		const { host } = BUILTIN_TOOLS[tool];
		const required =
			host === "every" ||
			(host === "dispatch" && includeDispatchTools) ||
			(host === "interactive" && includeInteractiveTools) ||
			(host === "ledger" && includeLedgerTools) ||
			(host === "network" && includeNetworkTools) ||
			(host === "shell" && includeShellTool);
		if (required && !registered.has(tool)) errors.push(`builtin tool ${tool} is not registered`);
	}

	return errors;
}

export function assertBuiltinToolPolicy(specs: ReadonlyArray<ToolSpec>, options: BuiltinToolPolicyOptions = {}): void {
	const errors = validateBuiltinToolPolicy(specs, options);
	if (errors.length === 0) return;
	throw new Error(`tool policy drift:\n${errors.map((line) => `- ${line}`).join("\n")}`);
}
