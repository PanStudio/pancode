// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { RuntimeKind } from "../core/runtime-vocabulary.js";
import { ToolNames } from "../core/tool-names.js";
import type { BodyOf } from "../lib/worker-wire/agentives.js";
import { CLAUDE_SDK_BRIDGED_TOOLS } from "./claude/tool-safety.js";

/**
 * Native worker registries expose no nested PanCode dispatch contract. This is a
 * compile-time runtime capability, not a setting.
 */
export const WORKER_RUNTIME_MEDIATES_PANCODE_DISPATCH = false;

/** Honest agentives capability row for a worker runtime adapter (spec 6.3). */
export type WorkerAdapterCapabilities = BodyOf<"member.join">["capabilities"];

/** Full participation row for native pi-agent-core (`http`, including `copilot-sdk`) workers. */
export const NATIVE_WORKER_CAPABILITIES: Readonly<WorkerAdapterCapabilities> = Object.freeze({
	hostFacts: true,
	readBoard: true,
	propose: true,
	peerData: true,
	directive: true,
	abort: true,
});

/** Honest row for Claude SDK (`claude-sdk`): bridges `ledger`, steers live, no turn-boundary peerData hook. */
export const CLAUDE_SDK_WORKER_CAPABILITIES: Readonly<WorkerAdapterCapabilities> = Object.freeze({
	hostFacts: true,
	readBoard: CLAUDE_SDK_BRIDGED_TOOLS.has(ToolNames.Ledger),
	propose: CLAUDE_SDK_BRIDGED_TOOLS.has(ToolNames.Ledger),
	peerData: false,
	directive: true,
	abort: true,
});

/** Honest row for single-shot subprocess runtimes (`codex-cli`, `claude-code`, `opencode-cli`, `pi-cli`, `antigravity-code`). */
export const SUBPROCESS_WORKER_CAPABILITIES: Readonly<WorkerAdapterCapabilities> = Object.freeze({
	hostFacts: true,
	readBoard: false,
	propose: false,
	peerData: false,
	directive: false,
	abort: true,
});

export interface WorkerRuntimeCapabilitiesOptions {
	/** False when tools are unsupported on this route or `ledger` is not on the run's admitted surface. */
	readonly ledgerAdmitted?: boolean;
	/** False when live steering is disabled on this run. */
	readonly steeringEnabled?: boolean;
	/** False when turn-boundary peer-data injection is disabled on this run. */
	readonly peerDataEnabled?: boolean;
}

/**
 * Honest agentives capability row for a PanCode worker runtime adapter.
 * Every field reflects what the adapter actually wires: subprocess runtimes never claim ledger,
 * peerData, or directive; Claude SDK never claims peerData and derives ledger from its bridged set.
 */
export function workerRuntimeCapabilities(
	runtime: { readonly id: string; readonly kind: RuntimeKind },
	options: WorkerRuntimeCapabilitiesOptions = {},
): WorkerAdapterCapabilities {
	if (runtime.kind === "http") {
		const ledger = options.ledgerAdmitted ?? true;
		return {
			hostFacts: true,
			readBoard: ledger,
			propose: ledger,
			peerData: options.peerDataEnabled ?? ledger,
			directive: options.steeringEnabled ?? true,
			abort: true,
		};
	}
	if (runtime.kind === "sdk" && runtime.id === "claude-sdk") {
		const ledger = CLAUDE_SDK_WORKER_CAPABILITIES.propose && (options.ledgerAdmitted ?? true);
		return {
			hostFacts: true,
			readBoard: ledger,
			propose: ledger,
			peerData: false,
			directive: options.steeringEnabled ?? true,
			abort: true,
		};
	}
	return { ...SUBPROCESS_WORKER_CAPABILITIES };
}
