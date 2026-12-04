// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { pathToFileURL } from "node:url";
import {
	ensureNpmComponent,
	resolveNpmComponentEntry,
	resolvePackageInPrefix,
	stageNpmComponent,
} from "./component-npm-stage.js";
import { componentInstallDir, operatorComponentDir, runtimeComponentInstallCommand } from "./components.js";

/**
 * The official GitHub Copilot SDK. Its per-platform optional dependency carries the Copilot runtime
 * (about 180 MB installed on Linux x64, measured with this file's npm flags), so like the Claude SDK it is
 * a separate per-user component installed on first use, never a runtime dependency of PanCode's own package.
 */
export const COPILOT_SDK_PACKAGE = "@github/copilot-sdk";
export const COPILOT_SDK_VERSION = "1.0.26";
const COPILOT_SDK_INSTALL_COMMAND = runtimeComponentInstallCommand("copilot-sdk");

interface CopilotSdkInstallOptions {
	confirm?: (question: string) => Promise<boolean>;
	signal?: AbortSignal;
}

const COMPONENT_ID = "copilot-sdk";

function copilotSdkComponentDir(): string {
	return componentInstallDir(COMPONENT_ID, COPILOT_SDK_VERSION);
}

/** The per-user component (this process's, then the operator's), then a package-local or development install. */
export function resolveCopilotSdkEntry(): string | null {
	return resolveNpmComponentEntry(COMPONENT_ID, COPILOT_SDK_VERSION, COPILOT_SDK_PACKAGE);
}

export class CopilotSdkUnavailableError extends Error {
	readonly code = "COPILOT_SDK_UNAVAILABLE";
	readonly installCommand = COPILOT_SDK_INSTALL_COMMAND;

	constructor() {
		super(
			`The copilot-sdk runtime needs ${COPILOT_SDK_PACKAGE}@${COPILOT_SDK_VERSION}. Run: ${COPILOT_SDK_INSTALL_COMMAND}. This installs a separate component at ${operatorComponentDir(COMPONENT_ID, COPILOT_SDK_VERSION)}; it does not change PanCode's installation.`,
		);
		this.name = "CopilotSdkUnavailableError";
	}
}

/** Explicit provisioning into a versioned prefix, so an SDK upgrade never swaps files under a live session. */
export async function installCopilotSdk(options: Pick<CopilotSdkInstallOptions, "signal"> = {}): Promise<string> {
	return stageNpmComponent({
		target: copilotSdkComponentDir(),
		packageName: COPILOT_SDK_PACKAGE,
		version: COPILOT_SDK_VERSION,
		// The platform runtime is an optional dependency; npm installs only the host's.
		// Only koffi has an install script, and only the in-process FFI transport loads it. PanCode
		// uses the stdio transport, so no native build runs on the user's machine.
		npmArgs: ["--include=optional", "--ignore-scripts"],
		lockTimeoutMs: 10 * 60_000,
		...(options.signal ? { signal: options.signal } : {}),
		isInstalled: (target) => resolvePackageInPrefix(target, COPILOT_SDK_PACKAGE) !== null,
		npmFailureMessage: (result) =>
			`Copilot SDK provisioning failed: ${result.stderr || result.stdout}. Retry: ${COPILOT_SDK_INSTALL_COMMAND}`,
		afterNpm: async ({ staging }) => {
			const entry = resolvePackageInPrefix(staging, COPILOT_SDK_PACKAGE);
			if (!entry) throw new Error("Copilot SDK provisioning completed without the SDK package.");
			const sdk = await import(pathToFileURL(entry).href);
			if (typeof sdk.CopilotClient !== "function")
				throw new Error("Provisioned Copilot SDK does not export CopilotClient.");
		},
	});
}

// Parallel callers share one decision, a declined or failed attempt included, so the offer is asked once.
const attempts = new Map<string, Promise<void>>();

export async function ensureCopilotSdk(options: CopilotSdkInstallOptions = {}): Promise<void> {
	return ensureNpmComponent({
		target: copilotSdkComponentDir(),
		resolveEntry: resolveCopilotSdkEntry,
		confirmPrompt: `The copilot-sdk runtime needs the official GitHub Copilot SDK (${COPILOT_SDK_PACKAGE}@${COPILOT_SDK_VERSION}, about 180 MB with its runtime) as a separate component. Install it now?`,
		unavailableError: () => new CopilotSdkUnavailableError(),
		install: installCopilotSdk,
		attempts,
		options,
	});
}
