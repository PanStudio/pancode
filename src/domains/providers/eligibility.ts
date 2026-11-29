// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { RuntimeDescriptor } from "./types/runtime-descriptor.js";

/**
 * Connection eligibility covers runtimes PanCode can drive from at least one connection
 * surface. HTTP runtimes remain the only orchestrator/print runtimes; the
 * Claude Code subscription runtimes are worker-dispatch connections with their own
 * worker runners.
 */
export function isConnectionEligibleRuntime(runtime: RuntimeDescriptor): boolean {
	return (
		runtime.kind === "http" ||
		runtime.id === "claude-sdk" ||
		runtime.id === "claude-code" ||
		runtime.id === "codex-cli" ||
		runtime.id === "opencode-cli" ||
		runtime.id === "pi-cli"
	);
}

export function isOrchestratorEligibleRuntime(runtime: RuntimeDescriptor): boolean {
	return runtime.kind === "http";
}
