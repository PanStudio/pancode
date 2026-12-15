// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Canonical tool names. Loaded before the first frame; the policy row of each builtin is in builtin-tools.ts. */

export const ToolNames = {
	// OBSERVE
	Read: "read",
	Evidence: "evidence",
	Detail: "detail",
	Grep: "grep",
	Find: "find",
	Ls: "ls",
	Count: "count",
	CodeNav: "code_nav",
	Context: "context",
	SelfCompact: "self_compact",
	CredentialPresent: "credential_present",
	PancodeDocs: "pancode_docs",
	PancodeHub: "pancode_hub",
	Data: "data",
	Store: "store",
	MemoryRecall: "memory_recall",
	Scratchpad: "scratchpad",
	// MUTATE
	Write: "write",
	Edit: "edit",
	// EXECUTE
	Bash: "bash",
	Git: "git",
	Verify: "verify",
	RunScript: "run_script",
	Browser: "browser",
	FleetTransfer: "fleet_transfer",
	// ORCHESTRATE
	Dispatch: "dispatch",
	Job: "job",
	Monitor: "monitor",
	Steer: "steer",
	Tasks: "tasks",
	Ledger: "ledger",
	Terminal: "terminal",
	Agents: "agents",
	Limitation: "limitation",
	Finish: "finish",
	Decide: "decide",
	Consult: "consult",
	MemoryNote: "memory_note",
	Vision: "vision",
	// RETRIEVE
	WebRead: "web_read",
	WebFetch: "web_fetch",
	// INTERACT
	AskUser: "ask_user",
	PageOperator: "page_operator",
	ConfigurePancode: "configure_pancode",
	RestartSession: "restart_session",
	Report: "report",
	// ARTIFACT
	Artifact: "artifact",
	// GATEWAY: one fixed schema; secondary capabilities are surfaced through
	// find/describe/call RESULTS, never as per-capability schemas in the
	// prompt prefix.
	Gateway: "gateway",
} as const;

export type BuiltinToolName = (typeof ToolNames)[keyof typeof ToolNames];

declare const dynamicToolNameBrand: unique symbol;
export type DynamicToolName = string & { readonly [dynamicToolNameBrand]: "dynamic-tool-name" };

export type ToolName = BuiltinToolName | DynamicToolName;

export const ALL_TOOL_NAMES: ReadonlyArray<BuiltinToolName> = Object.values(ToolNames);

export function isBuiltinToolName(name: ToolName): name is BuiltinToolName {
	return (ALL_TOOL_NAMES as ReadonlyArray<string>).includes(name);
}

/** Reserved command-capability namespace. Syntax conveys execution class, never availability. */
export function isHarnessExtensionToolName(name: string): name is DynamicToolName {
	return name.length <= 64 && /^extension_[a-z0-9][a-z0-9_-]*__[a-z][a-z0-9_]*$/.test(name);
}

/**
 * Reserved MCP capability namespace: `mcp_<serverId>__<tool>`. The server id
 * follows the mcp.yaml id charset; the tool segment keeps the server's own
 * spelling (letters, digits, `_`, `-`, `.`). Syntax conveys origin, never trust
 * or availability: the gateway launches only trusted servers. The segments
 * `:list_resources` and `:read_resource` are the server's resource
 * capabilities; `:` is outside every tool name, so no server tool can take them.
 */
export function isMcpToolName(name: string): name is DynamicToolName {
	return (
		name.length <= 96 &&
		/^mcp_[a-z0-9][a-z0-9_-]*__(?:[A-Za-z0-9][A-Za-z0-9_.-]*|:list_resources|:read_resource)$/.test(name)
	);
}

/** The reserved tool segments of an MCP server's resource capabilities. */
export const MCP_RESOURCE_CAPABILITIES = Object.freeze({ list: ":list_resources", read: ":read_resource" } as const);

/** Whether `tool`, the part after `mcp_<id>__`, is one of the reserved resource capabilities. */
export function isMcpResourceCapability(tool: string): boolean {
	return tool === MCP_RESOURCE_CAPABILITIES.list || tool === MCP_RESOURCE_CAPABILITIES.read;
}

/** Compose the registry name of one MCP server tool; null when the tool's name cannot be carried. */
export function mcpToolName(serverId: string, tool: string): DynamicToolName | null {
	const composed = `mcp_${serverId}__${tool}`;
	return isMcpToolName(composed) ? composed : null;
}
