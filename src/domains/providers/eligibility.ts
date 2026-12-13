// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { RuntimeDescriptor } from "./types/runtime-descriptor.js";

/**
 * Connection eligibility covers runtimes PanCode can drive from at least one connection
 * surface. HTTP runtimes remain the only orchestrator/print runtimes; the
 * Claude Code subscription runtimes are worker-dispatch connections with their own
 * worker runners, and an ACP agent connection (Antigravity) dispatches through ACP delegation.
 */
export function isConnectionEligibleRuntime(runtime: RuntimeDescriptor): boolean {
	return (
		runtime.kind === "http" ||
		runtime.kind === "acp" ||
		runtime.id === "claude-sdk" ||
		runtime.id === "claude-code" ||
		runtime.id === "codex-cli" ||
		runtime.id === "opencode-cli" ||
		runtime.id === "pi-cli"
	);
}

/**
 * A runtime the fleet default may name. An ACP agent connection serves only the agents a route names for it,
 * so as the default it would take every unbound agent, shadow and verification recipes included.
 */
export function isFleetDefaultEligibleRuntime(runtime: RuntimeDescriptor): boolean {
	return isConnectionEligibleRuntime(runtime) && runtime.kind !== "acp";
}

/**
 * Whether an ACP agent connection's own loop can run a recipe of this class. Verification needs PanCode's verify
 * receipts, artifact-write its artifact tool and orchestration its dispatch tools, none of which reach that loop.
 */
export function acpAgentServesRecipeClass(capabilityClass: string): boolean {
	return capabilityClass === "workspace-edit" || capabilityClass === "read-only";
}

export function isOrchestratorEligibleRuntime(runtime: RuntimeDescriptor): boolean {
	return runtime.kind === "http";
}
