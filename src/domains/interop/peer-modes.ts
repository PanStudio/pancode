// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { INTEROP_AGENT_KINDS } from "../../core/interop-agents.js";
import { PANE_PEER_IDS } from "../../core/pane-peers.js";
import type { InteropAgentKind, InteropAgentRecord } from "./types.js";

export type PeerModeStatus = "ready" | "experimental" | "unavailable";

export interface PeerModeCapability {
	mode: "acp" | "headless" | "pane";
	status: PeerModeStatus;
	reason: string;
	setupAction: string;
	/** The existing PanCode command that reaches the mode when configured. */
	command: string | null;
	/** Configured connection IDs are explicit: a runtime ID is not automatically a connection ID. */
	connectionIds?: ReadonlyArray<string>;
}

export interface PeerModeContext {
	configuredAcp: boolean;
	configuredConnections: ReadonlyArray<{ id: string; runtime: string }>;
	/** null means a static inspector cannot observe the current interactive pane host. */
	paneAvailable: boolean | null;
}

export function isInteropHeadlessRuntime(runtimeId: string): boolean {
	return INTEROP_AGENT_KINDS.some((kind) => kind.headlessRuntimeId === runtimeId);
}

/** The prefix that names an external ACP peer outright, past any fleet agent with the same id. */
const ACP_AGENT_PREFIX = "acp:";

/**
 * The peer id an `acp:<id>` agent name forces, or null when the name has no prefix. `/run` and `pancode run --agent`
 * both read it, so the documented form works from either.
 */
export function forcedAcpAgentId(agentId: string): string | null {
	return agentId.startsWith(ACP_AGENT_PREFIX) ? agentId.slice(ACP_AGENT_PREFIX.length) : null;
}

/** The setup step for a missing CLI, worded once so a label that already names the CLI (`Pi CLI`) is not doubled. */
function installAction(kind: InteropAgentKind): string {
	return /\bCLI$/u.test(kind.label) ? `Install ${kind.label}` : `Install ${kind.label} CLI`;
}

/** Project installed peer facts into honest launch choices without starting a peer session. */
export function peerModeCapabilities(
	kind: InteropAgentKind,
	record: InteropAgentRecord,
	context: PeerModeContext,
): PeerModeCapability[] {
	const binaryPresent = record.binary !== undefined;
	const modes: PeerModeCapability[] = [];
	if (kind.acp || context.configuredAcp) {
		const adapterMissing = kind.acp ? record.adapter === "absent" : false;
		const status: PeerModeStatus =
			!binaryPresent || !context.configuredAcp || adapterMissing ? "unavailable" : "experimental";
		const reason = !binaryPresent
			? `${kind.binaryNames[0] ?? kind.label} CLI is missing`
			: !context.configuredAcp
				? "ACP delegation agent is not configured"
				: record.adapter !== "present"
					? "pinned ACP bridge is not verified locally; npx may fetch it on launch"
					: "launch is configured; authentication and permission behavior need a live task probe";
		const setupAction = !binaryPresent
			? installAction(kind)
			: !context.configuredAcp
				? "Run pancode configure --interop"
				: record.adapter !== "present"
					? `Install the pinned ${kind.acp?.npmPackage ?? "ACP adapter"} package or review its launch recipe`
					: `Try /run ${kind.id} <task> and verify its run record`;
		modes.push({
			mode: "acp",
			status,
			reason,
			setupAction,
			command: context.configuredAcp ? `/run ${kind.id} <task>` : null,
		});
	}
	if (kind.headlessRuntimeId) {
		const connectionIds = context.configuredConnections
			.filter((connection) => connection.runtime === kind.headlessRuntimeId)
			.map((connection) => connection.id);
		const status: PeerModeStatus = !binaryPresent || connectionIds.length === 0 ? "unavailable" : "experimental";
		const reason = !binaryPresent
			? `${kind.binaryNames[0] ?? kind.label} CLI is missing`
			: connectionIds.length === 0
				? `No connection uses the ${kind.headlessRuntimeId} runtime`
				: kind.id === "opencode"
					? "connection configured; OpenCode headless supports writable runs but refuses read-only runs; authentication is checked at launch"
					: "connection configured; CLI authentication and the selected model are checked when a run starts";
		const setupAction = !binaryPresent
			? installAction(kind)
			: connectionIds.length === 0
				? `Configure a connection with runtime ${kind.headlessRuntimeId}`
				: `Try /run --connection ${connectionIds[0]} <agent> <task> and verify its run record`;
		modes.push({
			mode: "headless",
			status,
			reason,
			setupAction,
			command: connectionIds.length > 0 ? `/run --connection ${connectionIds[0]} <agent> <task>` : null,
			connectionIds,
		});
	}
	if (kind.binaryNames.length > 0 && (PANE_PEER_IDS as readonly string[]).includes(kind.id)) {
		const status: PeerModeStatus =
			!binaryPresent || context.paneAvailable === false
				? "unavailable"
				: context.paneAvailable === true
					? "ready"
					: "experimental";
		modes.push({
			mode: "pane",
			status,
			reason: !binaryPresent
				? `${kind.binaryNames[0]} CLI is missing`
				: context.paneAvailable === false
					? "Herdr pane host is unavailable in this session"
					: context.paneAvailable === null
						? "installed CLI; static inspection cannot verify a live Herdr pane host"
						: "installed CLI and Herdr pane host are available; this is an interactive handoff",
			setupAction: !binaryPresent
				? installAction(kind)
				: context.paneAvailable === true
					? `Run /panes peer ${kind.id} <brief>`
					: "Start PanCode inside Herdr with pancode --with-panes",
			command: binaryPresent ? `/panes peer ${kind.id} <brief>` : null,
		});
	}
	return modes;
}
