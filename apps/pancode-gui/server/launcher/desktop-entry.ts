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
}

export function desktopEntry(paths: LaunchPaths, options?: DesktopEntryOptions) {
	if (!Object.values(paths).every((value) => value === undefined || isAbsolute(value)))
		throw new Error("Launcher paths must be absolute.");
	if (paths.background !== undefined && !isAbsolute(paths.background))
		throw new Error("Background directory must be absolute.");
	if ((paths.panterm === undefined) !== (paths.pantermConfig === undefined))
		throw new Error("The embedded terminal entry needs both its executable and its configuration directory.");
	if (paths.icon) desktopArgument(paths.icon);
	const recentFolders: string[] = [];
	if (options?.recentFolders !== undefined) {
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
	const actions =
		paths.pantermLauncher !== undefined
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
						name: formatFolderActionLabel(folder, recentFolders),
						exec: `${desktopArgument(paths.pantermLauncher as string)} ${desktopArgument("--dir")} ${desktopArgument(folder)}`,
					})),
				]
			: [
					{
						id: "new-window",
						name: "New PanCode window",
						exec:
							paths.panterm !== undefined && paths.pantermConfig !== undefined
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
		`Actions=${actions.map((action) => action.id).join(";")};`,
		...actions.flatMap((action) => [
			"",
			`[Desktop Action ${action.id}]`,
			`Name=${action.name.replace(/\\/g, "\\\\")}`,
			`Exec=${action.exec}`,
		]),
		"",
	].join("\n");
}

/**
 * Verifies that an on-disk `.desktop` file matches the deterministic PanCode rendering of `launch` without
 * accepting arbitrary edits.
 */
export function matchesOwnedDesktopEntry(
	launch: LaunchPaths,
	recentFolders: readonly string[] | undefined,
	entry: string,
): boolean {
	return desktopEntry(launch, recentFolders !== undefined ? { recentFolders } : undefined) === entry;
}
