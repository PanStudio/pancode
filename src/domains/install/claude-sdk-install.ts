// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import {
	ensureNpmComponent,
	resolveNpmComponentEntry,
	resolvePackageInPrefix,
	stageNpmComponent,
} from "./component-npm-stage.js";
import { componentInstallDir, operatorComponentDir, runtimeComponentInstallCommand } from "./components.js";

export const CLAUDE_AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
export const CLAUDE_AGENT_SDK_VERSION = "0.3.292";
const CLAUDE_AGENT_SDK_INSTALL_COMMAND = runtimeComponentInstallCommand("claude-sdk");

interface ClaudeSdkInstallOptions {
	confirm?: (question: string) => Promise<boolean>;
	signal?: AbortSignal;
}

/** A prepared prefix contains node_modules/@anthropic-ai/claude-agent-sdk. It is never modified. */
function preparedPrefix(): string | undefined {
	const prefix = process.env.PANCODE_CLAUDE_SDK_DIR;
	if (!prefix) return undefined;
	if (!isAbsolute(prefix)) throw new Error("PANCODE_CLAUDE_SDK_DIR must be an absolute component prefix.");
	return prefix;
}

const COMPONENT_ID = "claude-agent-sdk";

export function claudeSdkComponentDir(): string {
	return componentInstallDir(COMPONENT_ID, CLAUDE_AGENT_SDK_VERSION);
}

/**
 * Explicit prepared prefix, current per-user component (this process's, then the operator's), then a
 * package-local or development install.
 */
export function resolveClaudeAgentSdkEntry(): string | null {
	const prepared = preparedPrefix();
	if (prepared) return resolvePackageInPrefix(prepared, CLAUDE_AGENT_SDK_PACKAGE);
	return resolveNpmComponentEntry(COMPONENT_ID, CLAUDE_AGENT_SDK_VERSION, CLAUDE_AGENT_SDK_PACKAGE);
}

export class ClaudeAgentSdkUnavailableError extends Error {
	readonly code = "CLAUDE_AGENT_SDK_UNAVAILABLE";
	readonly packageName = CLAUDE_AGENT_SDK_PACKAGE;
	readonly installCommand = CLAUDE_AGENT_SDK_INSTALL_COMMAND;

	constructor() {
		const prepared = preparedPrefix();
		super(
			prepared
				? `No ${CLAUDE_AGENT_SDK_PACKAGE} in prepared prefix ${prepared}. Ask its administrator to provision node_modules/${CLAUDE_AGENT_SDK_PACKAGE}, or unset PANCODE_CLAUDE_SDK_DIR and run: ${CLAUDE_AGENT_SDK_INSTALL_COMMAND}`
				: `The Claude SDK runtime needs ${CLAUDE_AGENT_SDK_PACKAGE}@${CLAUDE_AGENT_SDK_VERSION}. Run: ${CLAUDE_AGENT_SDK_INSTALL_COMMAND}. This installs a separate component at ${operatorComponentDir(COMPONENT_ID, CLAUDE_AGENT_SDK_VERSION)}; it does not change PanCode's installation.`,
		);
		this.name = "ClaudeAgentSdkUnavailableError";
	}
}

const CLAUDE_PREPARED_PREFIX_HINT = ", or prepare a component prefix and set PANCODE_CLAUDE_SDK_DIR";

/** Explicit provisioning only. Versioned prefixes keep an SDK upgrade separate from active sessions. */
export async function installClaudeAgentSdk(options: Pick<ClaudeSdkInstallOptions, "signal"> = {}): Promise<string> {
	options.signal?.throwIfAborted();
	const prepared = preparedPrefix();
	if (prepared) {
		const entry = resolveClaudeAgentSdkEntry();
		if (!entry) throw new ClaudeAgentSdkUnavailableError();
		return prepared;
	}
	return stageNpmComponent({
		target: claudeSdkComponentDir(),
		packageName: CLAUDE_AGENT_SDK_PACKAGE,
		version: CLAUDE_AGENT_SDK_VERSION,
		npmArgs: ["--include=optional"],
		preparedPrefixHint: CLAUDE_PREPARED_PREFIX_HINT,
		lockTimeoutMs: 10 * 60_000,
		...(options.signal ? { signal: options.signal } : {}),
		isInstalled: (target) => resolvePackageInPrefix(target, CLAUDE_AGENT_SDK_PACKAGE) !== null,
		npmFailureMessage: (result) =>
			`Claude SDK provisioning failed: ${result.stderr || result.stdout}. Retry: ${CLAUDE_AGENT_SDK_INSTALL_COMMAND}`,
		afterNpm: async ({ staging }) => {
			const entry = resolvePackageInPrefix(staging, CLAUDE_AGENT_SDK_PACKAGE);
			if (!entry) throw new Error("Claude SDK provisioning completed without the SDK package.");
			const sdk = await import(pathToFileURL(entry).href);
			if (typeof sdk.query !== "function") throw new Error("Provisioned Claude SDK does not export query.");
		},
	});
}

// Parallel dispatches share one decision, including a declined or failed attempt.
const attempts = new Map<string, Promise<void>>();

export async function ensureClaudeAgentSdk(options: ClaudeSdkInstallOptions = {}): Promise<void> {
	return ensureNpmComponent({
		target: claudeSdkComponentDir(),
		resolveEntry: resolveClaudeAgentSdkEntry,
		// Neither a prepared prefix nor the operator's components are this process's to install into.
		blocked: () => Boolean(preparedPrefix()),
		confirmPrompt: "The Claude SDK runtime needs a separate component. Install it now?",
		unavailableError: () => new ClaudeAgentSdkUnavailableError(),
		install: installClaudeAgentSdk,
		attempts,
		options,
	});
}
