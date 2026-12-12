// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { backgroundCapability } from "../../contracts/launch-capability.js";
import { controlService } from "../process-policy.js";
import { backgroundRemoval, defaultBackgroundDir, sameInstallation } from "./background.js";
import { contents, launcherStatus, uninstallLauncher } from "./install.js";
import { ownedLoginEntry } from "./login-entry.js";
import { macosAppStatus, uninstallMacosApp } from "./macos-app.js";
import type { RunWindowsPowerShell } from "./windows.js";

export interface WebUninstallOptions {
	stateDir: string;
	desktopPrefix: string;
	packageRoot: string;
	/** State reset removes the service whose records it clears, preserving standalone launchers. */
	backgroundOnly?: boolean;
}

export interface WebUninstallPlan {
	items: Array<{ label: string; path: string }>;
	/** A desktop launcher another installation wrote: it stays, and so does the state its service may read. */
	foreign: Array<{ label: string; path: string }>;
	remove(): Promise<void>;
}

async function entryOwnedByPackage(entry: string, packageRoot: string): Promise<boolean> {
	const root = await realpath(packageRoot);
	const candidates = [join(root, "dist/gui/server.js"), join(root, "apps/pancode-gui/server/main.ts")];
	const entryRoot = entry.endsWith(join("dist", "gui", "server.js")) ? dirname(dirname(dirname(entry))) : null;
	return candidates.includes(entry) || (entryRoot !== null && (await sameInstallation(entryRoot, root)));
}

/** Root lifecycle uses the same manifests and removers as the app's own commands across all supported platforms. */
export async function prepareGuiUninstall(
	options: WebUninstallOptions,
	control = controlService,
	platform: NodeJS.Platform = process.platform,
	runPs?: RunWindowsPowerShell,
): Promise<WebUninstallPlan> {
	if (!backgroundCapability(platform).available) return { items: [], foreign: [], remove: async () => {} };
	const defaultDir = await defaultBackgroundDir(options.stateDir);
	const directories = new Set([defaultDir]);
	const foreign: WebUninstallPlan["foreign"] = [];
	const unverifiedDesktop =
		"Desktop launcher ownership could not be verified; uninstall stopped before removing PanCode state.";
	let ownedLinuxDesktop: string | null = null;
	let ownedMacosApp: string | null = null;

	if (platform === "linux" && !options.backgroundOnly) {
		const desktop = await launcherStatus(options.desktopPrefix, "linux");
		if (desktop.status === "conflict") throw new Error(unverifiedDesktop);
		if (desktop.status !== "absent") {
			// launcherStatus has checked the digest and regenerated the entry from this manifest.
			const manifest = JSON.parse((await contents(desktop.manifest)) ?? "null");
			if (!(await entryOwnedByPackage(manifest.launch.entry, options.packageRoot)))
				foreign.push({ label: "Desktop launcher", path: desktop.entry });
			else {
				ownedLinuxDesktop = desktop.entry;
				if (manifest.launch.background) directories.add(manifest.launch.background);
			}
		}
	}

	const backgrounds: Array<NonNullable<Awaited<ReturnType<typeof backgroundRemoval>>>> = [];
	for (const directory of directories) {
		const plan = await backgroundRemoval(directory, options.packageRoot, control, platform, runPs);
		if (plan) backgrounds.push(plan);
	}

	if (platform === "darwin" && backgrounds.length === 0) {
		// macOS stores macos-app.json inside state/gui/background, so a state reset must remove
		// an owned standalone PanCode.app (or refuse a foreign one) rather than deleting its manifest and orphaning it.
		const app = await macosAppStatus(defaultDir, options.backgroundOnly ? null : options.desktopPrefix, "darwin");
		if (app.status === "conflict") throw new Error(unverifiedDesktop);
		if (app.status === "installed") {
			if (!(await entryOwnedByPackage(app.entry, options.packageRoot))) {
				if (options.backgroundOnly)
					throw new Error("Desktop launcher belongs to another installation; PanCode state was left unchanged.");
				foreign.push({ label: "Desktop launcher", path: app.appPath });
			} else ownedMacosApp = app.appPath;
		}
	}

	// Only an entry PanCode can show it wrote is listed and removed; one it cannot check stays.
	const login = options.backgroundOnly
		? null
		: await ownedLoginEntry({ platform, stateDir: options.stateDir, ...(runPs ? { runPs } : {}) }).catch(() => null);
	const items = [
		...(login ? [{ label: "Sign-in entry", path: login.path }] : []),
		...backgrounds.flatMap((plan) => [
			{ label: "Background service", path: plan.path },
			...(plan.desktopPath ? [{ label: "Desktop launcher", path: plan.desktopPath }] : []),
			...(plan.windowsDesktopPath ? [{ label: "Windows Start Menu launcher", path: plan.windowsDesktopPath }] : []),
		]),
		...(ownedLinuxDesktop ? [{ label: "Desktop launcher", path: ownedLinuxDesktop }] : []),
		...(ownedMacosApp ? [{ label: "Desktop launcher", path: ownedMacosApp }] : []),
	];
	return {
		items,
		foreign,
		remove: async () => {
			// Revalidate immediately before mutation. The caller may have waited for confirmation.
			const current = await prepareGuiUninstall(options, control, platform, runPs);
			if (JSON.stringify(current.items) !== JSON.stringify(items))
				throw new Error("Web installation changed during confirmation; run uninstall again.");
			// Windows proves the entry through the launcher record the background removal deletes, so it goes first.
			await login?.remove();
			for (const plan of backgrounds) await plan.remove();
			if (ownedLinuxDesktop) await uninstallLauncher(options.desktopPrefix, "linux");
			if (ownedMacosApp) await uninstallMacosApp(defaultDir);
		},
	};
}
