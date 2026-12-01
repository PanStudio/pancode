// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { resolvePackageInPrefix, stageNpmComponent } from "./component-npm-stage.js";
import { componentInstallDir, componentSearchDirs, usesOperatorComponents } from "./components.js";

/**
 * The browser tool's managed component: `playwright-core`, pinned exactly, and the Chromium headless shell its
 * installer fetches for that pin (about 110 MiB on Linux x64). Both land in one versioned prefix under PanCode's data
 * directory, installed on first use after one confirmation or by `pancode programs install browser`, never at
 * install time and never into the operator's own Playwright cache. On Windows the installed Edge is used and no
 * shell is downloaded.
 */
export const PLAYWRIGHT_CORE_PACKAGE = "playwright-core";
export const PLAYWRIGHT_CORE_VERSION = "1.65.1";
export const BROWSER_INSTALL_COMMAND = "pancode programs install browser";

const COMPONENT_ID = "browser";

/** The resolved component the session driver loads: the playwright-core entry and the browsers directory. */
export interface BrowserComponent {
	prefix: string;
	playwrightEntry: string;
	browsersPath: string;
	/** Launch through the installed Edge channel instead of a headless shell (Windows). */
	channel?: "msedge";
}

function edgeChannel(): "msedge" | undefined {
	if (process.platform !== "win32") return undefined;
	const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles].filter(
		(root): root is string => typeof root === "string" && root !== "",
	);
	return roots.some((root) => existsSync(join(root, "Microsoft", "Edge", "Application", "msedge.exe")))
		? "msedge"
		: undefined;
}

function hasHeadlessShell(browsersPath: string): boolean {
	try {
		return readdirSync(browsersPath).some((entry) => entry.startsWith("chromium_headless_shell-"));
	} catch {
		return false;
	}
}

function resolveInPrefix(prefix: string): BrowserComponent | null {
	const playwrightEntry = resolvePackageInPrefix(prefix, PLAYWRIGHT_CORE_PACKAGE);
	if (!playwrightEntry) return null;
	const browsersPath = join(prefix, "browsers");
	const channel = edgeChannel();
	if (channel === undefined && !hasHeadlessShell(browsersPath)) return null;
	return { prefix, playwrightEntry, browsersPath, ...(channel !== undefined ? { channel } : {}) };
}

/** This process's component, then the operator's; null when neither is provisioned. */
export function resolveBrowserComponent(): BrowserComponent | null {
	for (const prefix of componentSearchDirs(COMPONENT_ID, PLAYWRIGHT_CORE_VERSION)) {
		const component = resolveInPrefix(prefix);
		if (component) return component;
	}
	return null;
}

/** False where this process may only read the operator's components (a run started with its own home). */
export function browserComponentInstallable(): boolean {
	return !usesOperatorComponents();
}

export class BrowserComponentUnavailableError extends Error {
	readonly code = "BROWSER_COMPONENT_UNAVAILABLE";
	constructor(detail?: string) {
		super(
			`The browser tool needs ${PLAYWRIGHT_CORE_PACKAGE}@${PLAYWRIGHT_CORE_VERSION} and a headless Chromium shell${detail ? ` (${detail})` : ""}. Run: ${BROWSER_INSTALL_COMMAND}. It installs a separate component under PanCode's data directory and does not change PanCode's installation.`,
		);
		this.name = "BrowserComponentUnavailableError";
	}
}

export interface BrowserInstallOptions {
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}

/** Explicit provisioning. A versioned prefix keeps an upgrade separate from running sessions. */
export async function installBrowserComponent(options: BrowserInstallOptions = {}): Promise<BrowserComponent> {
	options.signal?.throwIfAborted();
	if (!browserComponentInstallable())
		throw new BrowserComponentUnavailableError("this process reads the operator's components");
	const targetDir = componentInstallDir(COMPONENT_ID, PLAYWRIGHT_CORE_VERSION);
	try {
		const existing = resolveInPrefix(targetDir);
		if (existing) return existing;
	} catch {
		// A broken install in this user's own component prefix is replaced from clean staging below.
	}
	options.onProgress?.(`installing ${PLAYWRIGHT_CORE_PACKAGE}@${PLAYWRIGHT_CORE_VERSION}`);
	const target = await stageNpmComponent({
		target: targetDir,
		packageName: PLAYWRIGHT_CORE_PACKAGE,
		version: PLAYWRIGHT_CORE_VERSION,
		lockTimeoutMs: 20 * 60_000,
		...(options.signal ? { signal: options.signal } : {}),
		isInstalled: (dir) => resolveInPrefix(dir) !== null,
		npmFailureMessage: (result) =>
			`browser provisioning failed installing ${PLAYWRIGHT_CORE_PACKAGE}: ${result.stderr || result.stdout}. Retry: ${BROWSER_INSTALL_COMMAND}`,
		afterNpm: async ({ staging, node, env, runCommandVector }) => {
			if (edgeChannel() === undefined) {
				options.onProgress?.("downloading the Chromium headless shell");
				const cli = join(staging, "node_modules", PLAYWRIGHT_CORE_PACKAGE, "cli.js");
				const shell = await runCommandVector(node, [cli, "install", "--only-shell", "chromium"], {
					cwd: staging,
					workspaceRoot: staging,
					env: {
						...env,
						PLAYWRIGHT_BROWSERS_PATH: join(staging, "browsers"),
						PLAYWRIGHT_SKIP_BROWSER_GC: "1",
					},
					timeoutMs: 15 * 60_000,
					maxOutputBytes: 200_000,
					...(options.signal ? { signal: options.signal } : {}),
				});
				options.signal?.throwIfAborted();
				if (shell.exitCode !== 0)
					throw new Error(
						`browser provisioning failed downloading the headless shell: ${(shell.stderr || shell.stdout).slice(-2000)}. Retry: ${BROWSER_INSTALL_COMMAND}`,
					);
			}
			if (!resolveInPrefix(staging)) throw new Error("browser provisioning completed without a usable browser.");
		},
	});
	const installed = resolveInPrefix(target);
	if (!installed) throw new Error("browser provisioning could not resolve the installed component.");
	return installed;
}
