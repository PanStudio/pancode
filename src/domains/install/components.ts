// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { delimiter, dirname, join } from "node:path";
import { resolvePancodeDirs } from "../../core/xdg.js";

/** The per-user prefix `pancode programs install` puts a component version in. */
export function componentInstallDir(id: string, version: string): string {
	return join(resolvePancodeDirs().data, "components", id, version);
}

/**
 * The environment a component's npm install runs in: `node`'s directory first on PATH, and npm's cache and logs
 * under PanCode's cache root instead of the operator's ~/.npm. The operator's npm configuration is still read,
 * because it names the registry, proxy and certificates this machine installs through.
 */
export function componentNpmEnv(node: string): Record<string, string> {
	return {
		...(process.env as Record<string, string>),
		PATH: `${dirname(node)}${delimiter}${process.env.PATH ?? ""}`,
		npm_config_cache: join(resolvePancodeDirs().cache, "component-npm"),
		npm_config_update_notifier: "false",
		npm_config_fund: "false",
		npm_config_audit: "false",
	};
}

/** The separately installed runtime components `pancode programs install` provides. */
export type RuntimeComponentId = "copilot-sdk" | "claude-sdk";

/** The runtime component a connection runtime requires, or null when the runtime needs none. */
export function runtimeComponentForRuntime(runtimeId: string): RuntimeComponentId | null {
	return runtimeId === "copilot-sdk" || runtimeId === "claude-sdk" ? runtimeId : null;
}

/** The exact CLI command that installs a runtime component. */
export function runtimeComponentInstallCommand(id: RuntimeComponentId): string {
	return `pancode programs install ${id}`;
}

/**
 * Default CopilotSdkUnavailableError and ClaudeAgentSdkUnavailableError wording, where running the install command
 * resolves the missing component. Prepared-prefix errors (PANCODE_CLAUDE_SDK_DIR) stay unmatched so callers keep
 * the prepared-prefix diagnosis and its remedy instead of advising an install command that fails while the variable
 * is set.
 */
const MISSING_COMPONENT =
	/\bthe (?:copilot-sdk|claude sdk) runtime needs \S+\. run: pancode programs install (copilot-sdk|claude-sdk)\b/iu;

/**
 * The component a failure text says is not installed, or null. A surface that may not copy provider prose
 * (ACP) still names the cause and the install command from this host-authored id.
 */
export function missingRuntimeComponent(text: string | null | undefined): RuntimeComponentId | null {
	const match = typeof text === "string" ? MISSING_COMPONENT.exec(text) : null;
	return match === null ? null : (match[1]?.toLowerCase() as RuntimeComponentId);
}
