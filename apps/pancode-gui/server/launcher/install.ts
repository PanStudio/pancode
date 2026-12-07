// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { constants } from "node:fs";
import { access, lstat, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import {
	findPanterm,
	makeDirectory,
	pantermConfigDir,
	pantermShell,
	resolvePackageRoot,
	resolvePancodeDirs,
	writePantermConfig,
	xdgBaseDir,
} from "../pancode/http-shims.js";
import { desktopEntry, type LaunchPaths, launcherId, launcherUnsupported } from "./desktop-entry.js";
import { missing, readBoundedFile, sha256Hex } from "./fs-util.js";
import {
	defaultMacosApplicationsDir,
	installMacosApp,
	macosAppStatus,
	resolveStableLauncher,
	uninstallMacosApp,
} from "./macos-app.js";

const names = { entry: `${launcherId}.desktop`, manifest: `${launcherId}.desktop.owner.json` };
const defaultMacosManifestDir = () => join(resolvePancodeDirs().state, "gui/background");

/** A file at a launcher path that is there but is not one PanCode may read: a symlink, a directory, a hard link, too large, or another user's. */
class UnsafeLauncherFile extends Error {}

export async function contents(path: string) {
	try {
		const data = await readBoundedFile(
			path,
			16_384,
			(info) => info.nlink === 1 && (!process.getuid || info.uid === process.getuid()),
			() => new UnsafeLauncherFile("Launcher file is not a small regular file owned by this user."),
		);
		return data.toString("utf8");
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
}

async function launcherFiles(prefix: string, platform: NodeJS.Platform = process.platform) {
	if (platform !== "linux") throw new Error(launcherUnsupported);
	if (!isAbsolute(prefix)) throw new Error("--prefix must be an absolute XDG data directory.");
	const directory = join(prefix, "applications");
	try {
		if (!(await lstat(directory)).isDirectory())
			throw new Error("Launcher applications path must be a directory, not a symlink.");
	} catch (error) {
		if (!missing(error)) throw error;
	}
	return { directory, entry: join(directory, names.entry), manifest: join(directory, names.manifest) };
}
export async function launcherStatus(
	prefix: string,
	platform: NodeJS.Platform = process.platform,
	manifestDir?: string,
) {
	if (platform === "darwin") {
		const state = await macosAppStatus(manifestDir ?? defaultMacosManifestDir(), prefix, platform);
		return {
			status: state.status === "unsupported" ? ("absent" as const) : state.status,
			directory: prefix,
			entry: state.appPath,
			manifest: state.manifest,
		};
	}
	const files = await launcherFiles(prefix, platform);
	// A symlink or other odd file there is never followed or removed; the person who put it there moves it.
	const read = (path: string) =>
		contents(path).catch((error: unknown) => {
			if (error instanceof UnsafeLauncherFile)
				throw new Error(
					`${path}: ${error.message} PanCode left it in place; move it out of ${files.directory}, then run this command again.`,
				);
			throw new Error(`PanCode could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
		});
	const entry = await read(files.entry),
		manifest = await read(files.manifest);
	if (entry === null && manifest === null) return { status: "absent" as const, ...files };
	let owned = false,
		available = false;
	try {
		const value = JSON.parse(manifest ?? "null");
		owned =
			entry !== null &&
			value?.version === 1 &&
			value?.owner === launcherId &&
			value?.sha256 === sha256Hex(entry) &&
			desktopEntry(value.launch) === entry;
		if (owned) {
			await access(value.launch.node, constants.X_OK);
			if (value.launch.panterm) await access(value.launch.panterm, constants.X_OK);
			for (const path of [
				value.launch.node,
				value.launch.entry,
				...(value.launch.loader ? [value.launch.loader] : []),
				...(value.launch.icon ? [value.launch.icon] : []),
				...(value.launch.panterm ? [value.launch.panterm, join(value.launch.pantermConfig, "config.toml")] : []),
			]) {
				await access(path, constants.R_OK);
				if (!(await stat(path)).isFile()) throw new Error("Launcher target is not a file.");
			}
			available = true;
		}
	} catch {
		/* A malformed manifest never grants ownership. */
	}
	return {
		status: owned ? (available ? ("installed" as const) : ("unavailable" as const)) : ("conflict" as const),
		...files,
	};
}
/**
 * Why launcher files at `prefix` stay in place, and what clears them: PanCode removes an entry it owns,
 * and a person moves aside a file PanCode cannot verify as its own.
 */
export async function launcherClash(state: Awaited<ReturnType<typeof launcherStatus>>, prefix: string) {
	if (state.status === "conflict") {
		const found = [];
		for (const path of [state.entry, state.manifest])
			if (
				await lstat(path).then(
					() => true,
					() => false,
				)
			)
				found.push(basename(path));
		return `The PanCode desktop entry in ${state.directory} is not one PanCode can verify as its own, so it was left in place. Move ${found.join(" and ")} out of ${state.directory}, then run this command again.`;
	}
	const uninstall = `pancode gui launcher uninstall --prefix '${prefix.replaceAll("'", "'\\''")}'`;
	const reason =
		state.status === "unavailable"
			? "starts PanCode files that are no longer installed"
			: "opens PanCode another way, from another installation or without the background app";
	return `The PanCode desktop entry at ${state.entry} ${reason}. Remove it with ${uninstall}, then run this command again.`;
}
export async function installLauncher(
	prefix: string,
	paths: LaunchPaths,
	platform: NodeJS.Platform = process.platform,
	manifestDir?: string,
) {
	if (platform === "darwin") {
		const dir = manifestDir ?? paths.background ?? defaultMacosManifestDir();
		await installMacosApp(dir, prefix, paths, platform);
		return launcherStatus(prefix, platform, dir);
	}
	const launch = {
		node: await realpath(paths.node),
		...(paths.loader ? { loader: await realpath(paths.loader) } : {}),
		...(paths.icon ? { icon: await realpath(paths.icon) } : {}),
		entry: await realpath(paths.entry),
		...(paths.background ? { background: await realpath(paths.background) } : {}),
		...(paths.panterm && paths.pantermConfig
			? { panterm: await realpath(paths.panterm), pantermConfig: await realpath(paths.pantermConfig) }
			: {}),
	};
	const entry = desktopEntry(launch);
	const state = await launcherStatus(prefix, platform);
	if (state.status === "installed" && (await contents(state.entry)) === entry) return state;
	if (state.status !== "absent") throw new Error(await launcherClash(state, prefix));
	await makeDirectory(state.directory);
	await launcherFiles(prefix, platform);
	try {
		await writeFile(state.entry, entry, { flag: "wx", mode: 0o644 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST")
			throw new Error(
				"Another launcher installation created the desktop entry. Wait for it to finish, then retry or inspect launcher status.",
			);
		throw error;
	}
	try {
		await writeFile(
			state.manifest,
			`${JSON.stringify({ version: 1, owner: launcherId, sha256: sha256Hex(entry), launch })}\n`,
			{
				flag: "wx",
				mode: 0o600,
			},
		);
	} catch (error) {
		if ((await contents(state.entry)) === entry) await unlink(state.entry);
		throw error;
	}
	return launcherStatus(prefix, platform);
}
export async function uninstallLauncher(
	prefix: string,
	platform: NodeJS.Platform = process.platform,
	manifestDir?: string,
) {
	if (platform === "darwin") {
		const dir = manifestDir ?? defaultMacosManifestDir();
		const state = await launcherStatus(prefix, platform, dir);
		if (state.status === "conflict") throw new Error("Launcher ownership could not be verified; no files were removed.");
		await uninstallMacosApp(dir);
		return launcherStatus(prefix, platform, dir);
	}
	const state = await launcherStatus(prefix, platform);
	if (state.status === "conflict") throw new Error("Launcher ownership could not be verified; no files were removed.");
	if (state.status === "installed" || state.status === "unavailable") {
		await unlink(state.entry);
		await unlink(state.manifest);
	}
	return launcherStatus(prefix, platform);
}

/**
 * The paths of an entry that opens PanTerm running the terminal app, after writing PanCode's PanTerm configuration;
 * `paths` unchanged, so the entry stays the GUI's, when PanTerm is not installed or this PanCode has no terminal command.
 */
async function withPanterm(paths: LaunchPaths): Promise<LaunchPaths> {
	const panterm = findPanterm();
	if (panterm === null) return paths;
	// An installer-managed PanCode keeps a launcher on PATH that follows upgrades; a checkout runs its built CLI.
	const stable = await resolveStableLauncher(await realpath(paths.entry));
	const cli = join(resolvePackageRoot(), "dist/cli/index.js");
	const command =
		stable !== null
			? [stable]
			: await stat(cli).then(
					async (info) => (info.isFile() ? [await realpath(paths.node), cli] : null),
					() => null,
				);
	if (command === null) return paths;
	const config = pantermConfigDir();
	writePantermConfig(config, pantermShell({ kind: "posix", command }));
	return { ...paths, panterm, pantermConfig: config };
}

export async function launcher(args: string[], paths: LaunchPaths, platform: NodeJS.Platform = process.platform) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { prefix: { type: "string" } } });
	const command = positionals[0];
	if (positionals.length !== 1 || !["install", "status", "uninstall"].includes(command ?? ""))
		throw new Error(
			"Usage: pancode gui launcher install|status|uninstall [--prefix <absolute desktop applications directory>]",
		);
	const prefix =
		values.prefix ??
		(platform === "darwin"
			? defaultMacosApplicationsDir()
			: xdgBaseDir(process.env.XDG_DATA_HOME, join(homedir(), ".local/share")));
	const result =
		command === "install"
			? await installLauncher(prefix, platform === "linux" ? await withPanterm(paths) : paths, platform)
			: command === "uninstall"
				? await uninstallLauncher(prefix, platform)
				: await launcherStatus(prefix, platform);
	console.log(JSON.stringify(result, null, 2));
	if (result.status === "conflict" || result.status === "unavailable") process.exitCode = 1;
}
