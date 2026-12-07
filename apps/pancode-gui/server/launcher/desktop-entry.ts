// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isAbsolute } from "node:path";
import { formatFolderActionLabel, RECENT_LAUNCHER_LIMIT } from "./recent-folders.js";

export const launcherId = "dev.pancode.PanCode";
export const launcherUnsupported =
	"Desktop launcher installation is supported on Linux and macOS. On Windows, run pancode gui background install.";

/** Exec has freedesktop quoting, not shell quoting; percent signs are field codes even inside quotes. */
export function desktopArgument(value: string) {
	if ([...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
		throw new Error("Desktop entry paths cannot contain control characters.");
	return `"${value.replace(/\\/g, "\\\\\\\\").replace(/["`$]/g, "\\\\$&").replace(/%/g, "%%")}"`;
}
export type LaunchPaths = {
	node: string;
	loader?: string;
	entry: string;
	icon?: string;
	background?: string;
	/** Stable launcher script for the embedded terminal (with default-terminal fallback when removed). */
	pantermLauncher?: string;
	/** Direct embedded terminal executable and `--config-dir` (retained for existing manifests). */
	panterm?: string;
	pantermConfig?: string;
};
export interface DesktopEntryOptions {
	/** Recent project folders surfaced as right-click Desktop Actions when `pantermLauncher` is used. */
	recentFolders?: readonly string[];
	/** Emit right-click Desktop Actions (default true; pass false only when verifying a pre-actions owned entry). */
	includeActions?: boolean;
}
function legacySplitPathSegments(folderPath: string): string[] {
	return folderPath
		.replace(/[\\/]+$/u, "")
		.split(/[\\/]/u)
		.filter((segment) => segment.length > 0);
}

function legacyFolderActionLabel(folderPath: string, allFolders: readonly string[]): string {
	const segments = legacySplitPathSegments(folderPath);
	const name = segments.at(-1);
	if (!name) return folderPath;
	const lower = name.toLowerCase();
	const collides = allFolders.some((other) => {
		if (other === folderPath) return false;
		const otherName = legacySplitPathSegments(other).at(-1);
		return otherName !== undefined && otherName.toLowerCase() === lower;
	});
	if (!collides) return name;
	const parent = segments.at(-2);
	return parent ? `${name} (${parent})` : folderPath;
}

interface InternalDesktopEntryOptions extends DesktopEntryOptions {
	/** Recognize pre-F4 action-bearing GUI-fallback entries that lacked `--new-window`. */
	legacyNewWindowExec?: boolean;
	/** Recognize pre-F5 Linux entries whose recent-folder labels split on backslashes. */
	legacyBackslashLabels?: boolean;
}

function renderDesktopEntry(paths: LaunchPaths, options?: InternalDesktopEntryOptions) {
	if (!Object.values(paths).every((value) => value === undefined || isAbsolute(value)))
		throw new Error("Launcher paths must be absolute.");
	if (paths.background !== undefined && !isAbsolute(paths.background))
		throw new Error("Background directory must be absolute.");
	if ((paths.panterm === undefined) !== (paths.pantermConfig === undefined))
		throw new Error("The embedded terminal entry needs both its executable and its configuration directory.");
	if (paths.icon) desktopArgument(paths.icon);
	const includeActions = options?.includeActions ?? true;
	const recentFolders: string[] = [];
	if (includeActions && options?.recentFolders !== undefined) {
		if (!Array.isArray(options.recentFolders)) throw new Error("Recent folder paths must be absolute.");
		for (const folder of options.recentFolders.slice(0, RECENT_LAUNCHER_LIMIT)) {
			if (typeof folder !== "string" || !isAbsolute(folder)) throw new Error("Recent folder paths must be absolute.");
			desktopArgument(folder);
			if (!recentFolders.includes(folder)) recentFolders.push(folder);
		}
	}
	const argv =
		paths.pantermLauncher !== undefined
			? [paths.pantermLauncher]
			: paths.panterm !== undefined && paths.pantermConfig !== undefined
				? [paths.panterm, "--config-dir", paths.pantermConfig]
				: [
						paths.node,
						...(paths.loader ? ["--import", paths.loader] : []),
						paths.entry,
						...(paths.background
							? ["background", "open", "--directory", paths.background]
							: ["--open", "--idle-exit", "60000"]),
					];
	const execLine = argv.map(desktopArgument).join(" ");
	const labelFor = options?.legacyBackslashLabels ? legacyFolderActionLabel : formatFolderActionLabel;
	const actions = !includeActions
		? []
		: paths.pantermLauncher !== undefined
			? [
					{
						id: "new-window",
						name: "New PanCode window",
						exec: `${desktopArgument(paths.pantermLauncher)} ${desktopArgument("--new-window")}`,
					},
					{
						id: "open-folder",
						name: "Open a folder\u2026",
						exec: `${desktopArgument(paths.pantermLauncher)} ${desktopArgument("--pick-folder")}`,
					},
					...recentFolders.map((folder, index) => ({
						id: `recent-${index}`,
						name: labelFor(folder, recentFolders),
						exec: `${desktopArgument(paths.pantermLauncher as string)} ${desktopArgument("--dir")} ${desktopArgument(folder)}`,
					})),
				]
			: [
					{
						id: "new-window",
						name: "New PanCode window",
						exec:
							options?.legacyNewWindowExec || (paths.panterm !== undefined && paths.pantermConfig !== undefined)
								? execLine
								: `${execLine} ${desktopArgument("--new-window")}`,
					},
				];
	return [
		"[Desktop Entry]",
		"Type=Application",
		"Name=PanCode",
		"Comment=Build and explore with PanCode",
		`Exec=${execLine}`,
		`Icon=${paths.icon ? paths.icon.replace(/\\/g, "\\\\") : "applications-development"}`,
		"Terminal=false",
		"Categories=Development;",
		"Keywords=PanCode;AI;Coding;",
		"StartupNotify=false",
		// The embedded terminal's windows carry the launcher id as their app id and class, so the dock groups them under this entry.
		...(paths.pantermLauncher !== undefined || paths.panterm !== undefined ? [`StartupWMClass=${launcherId}`] : []),
		...(actions.length > 0 ? [`Actions=${actions.map((action) => action.id).join(";")};`] : []),
		...actions.flatMap((action) => [
			"",
			`[Desktop Action ${action.id}]`,
			`Name=${action.name.replace(/\\/g, "\\\\")}`,
			`Exec=${action.exec}`,
		]),
		"",
	].join("\n");
}

export function desktopEntry(paths: LaunchPaths, options?: DesktopEntryOptions) {
	return renderDesktopEntry(paths, options);
}

/**
 * Verifies that an on-disk `.desktop` file matches a deterministic PanCode rendering of `launch` (current format,
 * pre-actions 0.9.8 format, or prior action-bearing formats from the parent release) without accepting arbitrary edits.
 */
export function matchesOwnedDesktopEntry(
	launch: LaunchPaths,
	recentFolders: readonly string[] | undefined,
	entry: string,
): boolean {
	if (renderDesktopEntry(launch, recentFolders !== undefined ? { recentFolders } : undefined) === entry) return true;
	if (recentFolders === undefined && renderDesktopEntry(launch, { includeActions: false }) === entry) return true;
	if (
		launch.pantermLauncher === undefined &&
		launch.panterm === undefined &&
		renderDesktopEntry(launch, {
			includeActions: true,
			...(recentFolders !== undefined ? { recentFolders } : {}),
			legacyNewWindowExec: true,
		}) === entry
	)
		return true;
	if (
		launch.pantermLauncher !== undefined &&
		Array.isArray(recentFolders) &&
		recentFolders.some((folder) => typeof folder === "string" && folder.includes("\\")) &&
		renderDesktopEntry(launch, { includeActions: true, recentFolders, legacyBackslashLabels: true }) === entry
	)
		return true;
	return false;
}
