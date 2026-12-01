// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolvePackageInPrefix, stageNpmComponent } from "./component-npm-stage.js";
import {
	componentInstallDir,
	componentSearchDirs,
	operatorComponentDir,
	runtimeComponentInstallCommand,
	usesOperatorComponents,
} from "./components.js";
import { inspectInstallation } from "./install-method.js";

/**
 * The official GitHub Copilot SDK. Its per-platform optional dependency carries the Copilot runtime
 * (about 180 MB installed on Linux x64, measured with this file's npm flags), so like the Claude SDK it is
 * a separate per-user component installed on first use, never a runtime dependency of PanCode's own package.
 */
export const COPILOT_SDK_PACKAGE = "@github/copilot-sdk";
export const COPILOT_SDK_VERSION = "1.0.26";
const COPILOT_SDK_INSTALL_COMMAND = runtimeComponentInstallCommand("copilot-sdk");

export interface CopilotSdkInstallOptions {
	confirm?: (question: string) => Promise<boolean>;
	signal?: AbortSignal;
}

const COMPONENT_ID = "copilot-sdk";

function copilotSdkComponentDir(): string {
	return componentInstallDir(COMPONENT_ID, COPILOT_SDK_VERSION);
}

/** The per-user component (this process's, then the operator's), then a package-local or development install. */
export function resolveCopilotSdkEntry(): string | null {
	for (const prefix of componentSearchDirs(COMPONENT_ID, COPILOT_SDK_VERSION)) {
		const component = resolvePackageInPrefix(prefix, COPILOT_SDK_PACKAGE);
		if (component) return component;
	}
	const require = createRequire(join(inspectInstallation().root, "package.json"));
	try {
		return require.resolve(COPILOT_SDK_PACKAGE);
	} catch (error) {
		const installed = require.resolve
			.paths(COPILOT_SDK_PACKAGE)
			?.some((dir) => existsSync(join(dir, COPILOT_SDK_PACKAGE)));
		if (!installed && (error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return null;
		throw error;
	}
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
		resolveExisting: (target) => (resolvePackageInPrefix(target, COPILOT_SDK_PACKAGE) !== null ? target : null),
		npmFailureMessage: (result) =>
			`Copilot SDK provisioning failed: ${result.stderr || result.stdout}. Retry: ${COPILOT_SDK_INSTALL_COMMAND}`,
		afterNpm: async ({ staging }) => {
			const entry = resolvePackageInPrefix(staging, COPILOT_SDK_PACKAGE);
			if (!entry) throw new Error("Copilot SDK provisioning completed without the SDK package.");
			const sdk = await import(pathToFileURL(entry).href);
			if (typeof sdk.CopilotClient !== "function")
				throw new Error("Provisioned Copilot SDK does not export CopilotClient.");
		},
		resolveInstalled: (target) => target,
	});
}

// Parallel callers share one decision, a declined or failed attempt included, so the offer is asked once.
const attempts = new Map<string, Promise<void>>();

export async function ensureCopilotSdk(options: CopilotSdkInstallOptions = {}): Promise<void> {
	options.signal?.throwIfAborted();
	if (resolveCopilotSdkEntry()) return;
	const confirm = options.confirm;
	// A process reading the operator's components never installs one of its own; the operator installs it once.
	if (!confirm || usesOperatorComponents()) throw new CopilotSdkUnavailableError();
	const target = copilotSdkComponentDir();
	let attempt = attempts.get(target);
	if (!attempt) {
		attempt = (async () => {
			if (
				!(await confirm(
					`The copilot-sdk runtime needs the official GitHub Copilot SDK (${COPILOT_SDK_PACKAGE}@${COPILOT_SDK_VERSION}, about 180 MB with its runtime) as a separate component. Install it now?`,
				))
			)
				throw new CopilotSdkUnavailableError();
			await installCopilotSdk(options);
		})();
		attempts.set(target, attempt);
	}
	await attempt;
	options.signal?.throwIfAborted();
}
