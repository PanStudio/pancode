// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { lstat, mkdtemp, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { backgroundCapability } from "../../contracts/launch-capability.js";
import {
	findLocalServer,
	type LocalServerMeta,
	launchTicket,
	networkListenerReady,
	showPage,
	waitForLocalServer,
} from "../local-server.js";
import { listenAddress, networkOrigin } from "../options.js";
import {
	getVersionInfo,
	makeDirectory,
	pendingInstalledVersion,
	processAlive,
	readInstallerRecord,
	resolvePackageRoot,
	resolvePancodeDirs,
	runningBuildId,
	StateFileLockTimeoutError,
	startedUnderPancodeAgent,
	withStateFileLock,
	xdgBaseDir,
} from "../pancode/http-shims.js";
import { controlService, isSshSession, openApp, spawnBackgroundRestart } from "../process-policy.js";
import type { WindowAnswer } from "../relaunch-model.js";
import { readTailnetDeviceSummaries } from "../services/clients.js";
import {
	type BackgroundConfig,
	backgroundPaths,
	backgroundUnit,
	newBackgroundConfig,
	readBackgroundConfig,
} from "./background-config.js";
import { desktopEntry, type LaunchPaths } from "./desktop-entry.js";
import { missing, sha256Hex } from "./fs-util.js";
import { contents, installLauncher, launcherClash, launcherStatus, uninstallLauncher } from "./install.js";
import {
	assertMacosAppRemovable,
	defaultMacosApplicationsDir,
	installMacosApp,
	MACOS_APP_NAME,
	macosAppStatus,
	uninstallMacosApp,
} from "./macos-app.js";
import { linuxDesktopEntryConfig } from "./panterm.js";
import { DEFAULT_GUI_PORT } from "./ports.js";
import {
	assertWindowsLauncherInstallable,
	assertWindowsLauncherRemovable,
	installWindowsLauncher,
	type RunWindowsPowerShell,
	uninstallWindowsLauncher,
	type WindowsFolders,
	windowsDriveUnmounted,
	windowsLauncherStatus,
	windowsMenuOwnedBySibling,
} from "./windows.js";

type Control = typeof controlService;
type Files = ReturnType<typeof backgroundPaths>;
/** Resolves once the app answers; a fake in tests may resolve without its report. */
type Ready = (port: number, token: string, current?: () => Promise<string>) => Promise<LocalServerMeta | unknown>;
const serverReport = (meta: unknown) => ({
	running:
		meta && typeof meta === "object" && typeof (meta as LocalServerMeta).pancode === "string"
			? (meta as LocalServerMeta).pancode
			: null,
	idle:
		meta && typeof meta === "object" && typeof (meta as LocalServerMeta).idle === "boolean"
			? (meta as LocalServerMeta).idle
			: undefined,
	port:
		meta && typeof meta === "object" && Number.isInteger((meta as LocalServerMeta).port)
			? (meta as LocalServerMeta).port
			: undefined,
	build:
		meta && typeof meta === "object" && typeof (meta as LocalServerMeta).build === "string"
			? ((meta as LocalServerMeta).build as string)
			: null,
	tailnetOrigin:
		meta && typeof meta === "object" && typeof (meta as LocalServerMeta).tailnetOrigin === "string"
			? ((meta as LocalServerMeta).tailnetOrigin as string)
			: null,
	tailnetError:
		meta && typeof meta === "object" && typeof (meta as LocalServerMeta).tailnetError === "string"
			? ((meta as LocalServerMeta).tailnetError as string)
			: null,
});
/**
 * Whether a running app loaded another version, or another build of this version, than the package this
 * process runs from. A report without a build id is judged by its version alone.
 */
function isStaleServer(
	report: { running: string | null; build: string | null },
	version: string = getVersionInfo().pancode,
): boolean {
	return (
		(report.running !== null && report.running !== version) ||
		(runningBuildId !== null && report.build !== null && report.build !== runningBuildId)
	);
}
const sameLaunch = (left: BackgroundConfig["launch"], right: BackgroundConfig["launch"]) =>
	left.node === right.node && left.loader === right.loader && left.entry === right.entry && left.icon === right.icon;

function defaultDesktopPrefix(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string {
	if (platform === "darwin") return defaultMacosApplicationsDir(env);
	if (platform === "win32")
		return join(
			env.APPDATA || join(env.USERPROFILE || env.HOME || homedir(), "AppData/Roaming"),
			"Microsoft/Windows/Start Menu/Programs",
		);
	return xdgBaseDir(env.XDG_DATA_HOME, join(homedir(), ".local/share"));
}
const NATIVE_PACKAGE_SUFFIX = join("lib", "node_modules", "pancode");
/**
 * The install root of a package that scripts/install.sh or install.ps1 put at
 * `<root>/versions/<version>/lib/node_modules/pancode`, or null. The root's
 * install.json is the installer's ownership record and names its current prefix.
 */
function nativeInstallRoot(packageRoot: string): string | null {
	if (!packageRoot.endsWith(sep + NATIVE_PACKAGE_SUFFIX)) return null;
	const versions = dirname(packageRoot.slice(0, -(NATIVE_PACKAGE_SUFFIX.length + 1)));
	if (basename(versions) !== "versions") return null;
	const root = dirname(versions);
	return readInstallerRecord(root) === null ? null : root;
}
/**
 * One installation is the same package root, or two versions of one native install: every
 * native upgrade lands in a new versions/<version> prefix, and comparing those roots made
 * restart, reuse, reset and uninstall refuse the app the previous version had installed.
 */
export async function sameInstallation(left: string, right: string) {
	const [installed, current] = await Promise.all([realpath(left).catch(() => null), realpath(right).catch(() => null)]);
	if (installed === null || current === null) return false;
	if (installed === current) return true;
	const root = nativeInstallRoot(installed);
	return root !== null && root === nativeInstallRoot(current);
}
const lockTarget = (directory: string, kind: "publish" | "restart") =>
	join(dirname(directory), `.${basename(directory)}.${kind}`);
/**
 * Holds an exclusive sibling state-file lock beside the background directory:
 * `publish` keeps a token rotation from reading or renaming half of another's files;
 * `restart` serializes watcher and upgrade restarts so neither probes mid-boot.
 */
async function withBackgroundLock<T>(directory: string, kind: "publish" | "restart", fn: () => Promise<T>): Promise<T> {
	const target = lockTarget(directory, kind);
	const timeoutMs = kind === "publish" ? 10_000 : 60_000;
	const note = kind === "publish" ? "publishing the background setup" : "restarting the background app";
	try {
		return await withStateFileLock(target, fn, { timeoutMs, note });
	} catch (error) {
		if (error instanceof StateFileLockTimeoutError)
			throw new Error(
				kind === "publish"
					? `Another process is changing the background setup (${target}.lock). No files were changed.`
					: `Another process is restarting the background app (${target}.lock).`,
			);
		throw error;
	}
}
/** Writes the setup's files; the caller holds the publish lock. */
async function publishHeld(
	directory: string,
	config: BackgroundConfig,
	files: Files,
	replace: boolean,
	rewriteUnit = true,
	platform: NodeJS.Platform = process.platform,
) {
	const configText = `${JSON.stringify(config, null, 2)}\n`;
	const unit = backgroundUnit(config, directory, platform);
	const unitName = basename(files.unitFile);
	const staging = await mkdtemp(join(dirname(directory), ".pancode-background-"));
	try {
		await writeFile(join(staging, "server.json"), configText, { flag: "wx", mode: 0o600 });
		await readBackgroundConfig(join(staging, "server.json"));
		if (rewriteUnit) await writeFile(join(staging, unitName), unit, { flag: "wx", mode: 0o600 });
		await writeFile(
			join(staging, "owner.json"),
			`${JSON.stringify({ v: OWNER_VERSION, owner: "pancode-gui-background", config: sha256Hex(configText), unit: sha256Hex(unit) })}\n`,
			{ flag: "wx", mode: 0o600 },
		);
		if (replace) {
			// The manifest moves last: ownership never blesses a mixture of the old and new launch files.
			await rename(join(staging, "server.json"), files.config);
			if (rewriteUnit) await rename(join(staging, unitName), files.unitFile);
			await rename(join(staging, "owner.json"), files.manifest);
		} else {
			// Windows rename refuses an existing directory even when empty; rmdir still refuses a non-empty one.
			if (process.platform === "win32") await rmdir(directory);
			// Rename publishes all three files together and refuses a nonempty competing directory.
			await rename(staging, directory);
		}
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}
const publishOwned = (...args: Parameters<typeof publishHeld>) =>
	withBackgroundLock(args[0], "publish", () => publishHeld(...args));

const OWNER_VERSION = 2;
/**
 * For readers, which never wait for the publish lock. A publish renames the new config in before the manifest that
 * blesses it, so a mismatch is believed only when the files stood still through a whole look with nobody publishing.
 */
async function owned(directory: string, platform: NodeJS.Platform = process.platform): Promise<Owned> {
	const { config, manifest } = backgroundPaths(directory, platform);
	const mark = (file: string) =>
		lstat(file).then(
			(info) => `${info.ino}:${info.ctimeMs}`,
			() => "",
		);
	const deadline = performance.now() + 1000;
	for (let before = ""; ; await setTimeout(10)) {
		try {
			return await ownedOnce(directory, platform);
		} catch (error) {
			const lock = await mark(`${lockTarget(directory, "publish")}.lock`);
			const now = `${await mark(config)} ${await mark(manifest)}`;
			if ((!lock && now === before) || performance.now() > deadline) throw error;
			before = now;
		}
	}
}
type Owned = Awaited<ReturnType<typeof ownedOnce>>;
async function ownedOnce(directory: string, platform: NodeJS.Platform) {
	const files = backgroundPaths(directory, platform);
	const manifest = await contents(files.manifest),
		configText = await contents(files.config),
		unit = await contents(files.unitFile);
	if (manifest === null && configText === null && unit === null) return { status: "absent" as const, files };
	try {
		const owner = JSON.parse(manifest ?? "null");
		if (
			owner?.v !== OWNER_VERSION ||
			owner?.owner !== "pancode-gui-background" ||
			!configText ||
			!unit ||
			owner.config !== sha256Hex(configText) ||
			owner.unit !== sha256Hex(unit)
		)
			throw new Error("Ownership mismatch");
		const config = await readBackgroundConfig(files.config);
		if (unit !== backgroundUnit(config, directory, platform)) throw new Error("Ownership mismatch");
		return { status: "installed" as const, files, config };
	} catch {
		throw new Error(
			`Background files in ${directory} are incomplete, modified or not private; ownership could not be verified. No files were changed. Stop the PanCode background app if running, inspect or delete ${directory}, then run pancode gui background install.`,
		);
	}
}
/**
 * Every start of the background app draws a new launch token and publishes it, with the manifest that
 * blesses it, before it listens, so a copy of an earlier token (and so every credential bought with
 * one) opens nothing after a restart. Launchers read the token from the file after they start the app.
 */
export async function rotateBackgroundToken(
	configFile: string,
	platform: NodeJS.Platform = process.platform,
): Promise<BackgroundConfig> {
	const file = resolve(configFile),
		directory = dirname(file);
	const refusal = `Persistent mode starts only from a verified background setup (${file}). No files were changed.`;
	// Taking the lock would create the folders above a setup that is not there.
	if (!(await lstat(directory).catch(() => null))) throw new Error(refusal);
	return withBackgroundLock(directory, "publish", async () => {
		const state = await ownedOnce(directory, platform);
		if (state.status !== "installed" || state.files.config !== file) throw new Error(refusal);
		const config = { ...state.config, token: randomBytes(32).toString("base64url") };
		// The token is not in the unit; leaving its file alone keeps the service manager from seeing a change.
		await publishHeld(directory, config, state.files, true, false, platform);
		return config;
	});
}
/** The launch token the app published last: one it starts rotates it, so a launcher waits on the file's. */
const currentToken = (files: Files, expected: BackgroundConfig) => async () => {
	const current = await readBackgroundConfig(files.config);
	if (
		current.port !== expected.port ||
		current.listen !== expected.listen ||
		Boolean(current.tailnet) !== Boolean(expected.tailnet) ||
		current.packageRoot !== expected.packageRoot ||
		!sameRoots(current.roots, expected.roots)
	)
		throw new Error(
			"The background setup changed while waiting for the app. Retry from the matching installation and home.",
		);
	return current.token;
};
async function serviceState(files: Files, control: Control) {
	const text = await control("show", files.unit, files.unitFile);
	const values = Object.fromEntries(
		text
			.trim()
			.split("\n")
			.map((line) => {
				const index = line.indexOf("=");
				return [line.slice(0, index), line.slice(index + 1)];
			}),
	);
	if (values.FragmentPath && (await realpath(values.FragmentPath).catch(() => "")) !== files.unitFile)
		throw new Error("A different service uses this name; it will not be changed.");
	return values;
}
async function desktopOwned(config: BackgroundConfig, directory: string, platform: NodeJS.Platform) {
	if (platform !== "linux") return false;
	const state = await launcherStatus(config.desktopPrefix, "linux");
	if (state.status === "absent") return false;
	if (state.status === "conflict") throw new Error(await launcherClash(state, config.desktopPrefix));
	const entry = await contents(state.entry);
	if (entry === desktopEntry({ ...config.launch, background: directory })) return true;
	try {
		const manifest = JSON.parse((await contents(state.manifest)) ?? "null") as { launch?: LaunchPaths };
		const recorded = manifest?.launch;
		const expectedBg = await realpath(directory).catch(() => directory);
		const expectedNode = await realpath(config.launch.node).catch(() => config.launch.node);
		const expectedEntry = await realpath(config.launch.entry).catch(() => config.launch.entry);
		const expectedLoader = config.launch.loader
			? await realpath(config.launch.loader).catch(() => config.launch.loader)
			: undefined;
		const expectedIcon = config.launch.icon
			? await realpath(config.launch.icon).catch(() => config.launch.icon)
			: undefined;
		if (
			recorded &&
			recorded.background === expectedBg &&
			recorded.node === expectedNode &&
			recorded.entry === expectedEntry &&
			recorded.loader === expectedLoader &&
			recorded.icon === expectedIcon
		) {
			return true;
		}
	} catch {
		/* Fall through to launcherClash. */
	}
	throw new Error(await launcherClash(state, config.desktopPrefix));
}
export interface InstallBackgroundOptions {
	handover?: boolean;
	probe?: typeof findLocalServer;
	platform?: NodeJS.Platform;
	windowsLauncher?: boolean;
	windowsFolders?: WindowsFolders;
	runWindowsPowerShell?: RunWindowsPowerShell;
}
export async function installBackground(
	directory: string,
	proposed: BackgroundConfig,
	control: Control = controlService,
	ready: Ready = waitForLocalServer,
	options: InstallBackgroundOptions = {},
) {
	const platform = options.platform ?? process.platform;
	const capability = backgroundCapability(platform);
	if (!capability.available) throw new Error(capability.reason);
	await makeDirectory(directory, 0o700);
	const info = await lstat(directory);
	if (
		!info.isDirectory() ||
		(await realpath(directory)) !== directory ||
		// Windows keeps a user's files private through the profile's ACLs, not mode bits.
		(process.platform !== "win32" && (info.mode & 0o077) !== 0) ||
		(process.getuid && info.uid !== process.getuid())
	)
		throw new Error("Background directory must be a private, canonical directory owned by this user.");
	const state = await owned(directory, platform),
		files = state.files;
	const service = await serviceState(files, control);
	let config = proposed;
	let launchMoved = false;
	if (state.status === "installed") {
		if (
			state.config.port !== proposed.port ||
			state.config.listen !== proposed.listen ||
			state.config.desktopPrefix !== proposed.desktopPrefix
		)
			throw new Error(
				"Background setup already has a stable port, listen address and desktop location. Uninstall it before changing them.",
			);
		const foreign = !(await sameInstallation(state.config.packageRoot, proposed.packageRoot));
		if (foreign && !options.handover)
			throw new Error("Background setup belongs to another installation. Run: pancode gui background install --handover");
		if (foreign) {
			if (!sameRoots(state.config.roots, proposed.roots))
				throw new Error("Background handover requires the same PanCode data roots. Run: pancode gui background status");
			if (options.windowsLauncher !== false) {
				// Handover runs loadInstallManifest next, which repairs an invalid record in place instead of looping.
				await assertWindowsLauncherRemovable(directory, { allowInvalid: true });
			}
		}
		launchMoved =
			foreign ||
			!sameLaunch(state.config.launch, proposed.launch) ||
			Boolean(state.config.tailnet) !== Boolean(proposed.tailnet);
		if (launchMoved) {
			const running = await (options.probe ?? findLocalServer)(state.config.port, state.config.token);
			if ((running && running.idle !== true) || (!running && service.ActiveState === "active"))
				throw new Error(
					"Background app has active work or cannot report idleness. Finish the work, then run: pancode gui background install --handover",
				);
			const nextTailnet = proposed.tailnet ? { tailnet: true as const } : {};
			const { tailnet: _ignored, ...rest } = state.config;
			config = { ...rest, ...nextTailnet, packageRoot: proposed.packageRoot, launch: proposed.launch };
		} else {
			config = state.config;
		}
	}
	const desktopConfig = state.status === "installed" ? state.config : config;
	let hasLinuxDesktop = false;
	const winFolders: WindowsFolders | undefined =
		platform === "win32" ? (options.windowsFolders ?? [config.desktopPrefix, "", ""]) : options.windowsFolders;
	if (platform === "linux") {
		const desktop = await launcherStatus(config.desktopPrefix, "linux");
		hasLinuxDesktop = desktop.status === "absent" ? false : await desktopOwned(desktopConfig, directory, platform);
	} else if (platform === "darwin") {
		const app = await macosAppStatus(directory, config.desktopPrefix, "darwin");
		if (app.status === "conflict")
			throw new Error(
				`The PanCode application at ${app.appPath} cannot be verified as PanCode's, so it was left in place. Move it aside, then run this command again.`,
			);
		const targetApp = join(config.desktopPrefix, MACOS_APP_NAME);
		if (app.status === "installed" && app.appPath !== targetApp)
			throw new Error(
				`PanCode.app is already installed at ${app.appPath}. Uninstall it before moving it to ${targetApp}.`,
			);
	} else if (platform === "win32" && options.windowsLauncher !== false) {
		await assertWindowsLauncherInstallable(directory, winFolders, process.env, options.runWindowsPowerShell);
	}
	const linuxDesktop =
		platform === "linux" ? await linuxDesktopEntryConfig({ ...config.launch, background: directory }) : null;
	let replaceLinuxDesktop = launchMoved && hasLinuxDesktop;
	if (!replaceLinuxDesktop && hasLinuxDesktop && linuxDesktop !== null) {
		const currentDesktop = await launcherStatus(config.desktopPrefix, "linux");
		const desiredLaunch: LaunchPaths = {
			node: await realpath(linuxDesktop.paths.node),
			...(linuxDesktop.paths.loader ? { loader: await realpath(linuxDesktop.paths.loader) } : {}),
			...(linuxDesktop.paths.icon ? { icon: await realpath(linuxDesktop.paths.icon) } : {}),
			entry: await realpath(linuxDesktop.paths.entry),
			background: await realpath(directory),
			...(linuxDesktop.paths.pantermLauncher ? { pantermLauncher: linuxDesktop.paths.pantermLauncher } : {}),
		};
		let sameRecordedLaunch = false;
		if (currentDesktop.status === "installed") {
			try {
				const recorded = (
					JSON.parse((await contents(currentDesktop.manifest)) ?? "null") as { launch?: LaunchPaths } | null
				)?.launch;
				sameRecordedLaunch =
					recorded !== undefined &&
					recorded.node === desiredLaunch.node &&
					recorded.entry === desiredLaunch.entry &&
					recorded.loader === desiredLaunch.loader &&
					recorded.icon === desiredLaunch.icon &&
					recorded.background === desiredLaunch.background &&
					recorded.pantermLauncher === desiredLaunch.pantermLauncher &&
					recorded.panterm === desiredLaunch.panterm &&
					recorded.pantermConfig === desiredLaunch.pantermConfig;
			} catch {
				sameRecordedLaunch = false;
			}
		}
		// A recents-only or actions-only refresh keeps the same launch paths and updates atomically in place.
		replaceLinuxDesktop = currentDesktop.status !== "installed" || !sameRecordedLaunch;
	}
	if (replaceLinuxDesktop) await uninstallLauncher(config.desktopPrefix, "linux");
	if (state.status === "absent") await publishOwned(directory, config, files, false, true, platform);
	else if (launchMoved) {
		await publishOwned(directory, config, files, true, true, platform);
		await control("reload", files.unit, files.unitFile);
	}
	await control("enable", files.unit, files.unitFile);
	if (launchMoved) await control("restart", files.unit, files.unitFile);
	// The app falls back to its second port while another program holds the first; report where it listens.
	const port = serverReport(await ready(config.port, config.token, currentToken(files, config))).port ?? config.port;
	let warning: string | undefined;
	if (platform === "linux" && linuxDesktop !== null)
		await installLauncher(
			config.desktopPrefix,
			linuxDesktop.paths,
			"linux",
			undefined,
			linuxDesktop.publish,
			linuxDesktop.recentFolders,
		);
	else if (platform === "darwin")
		await installMacosApp(directory, config.desktopPrefix, { ...config.launch, background: directory }, "darwin");
	else if (platform === "win32" && options.windowsLauncher !== false) {
		const winResult = await installWindowsLauncher(
			directory,
			{ ...config.launch, background: directory },
			winFolders,
			"win32",
			options.runWindowsPowerShell,
		);
		if ("warning" in winResult && winResult.warning) warning = winResult.warning;
	}
	return {
		status: "installed",
		unit: files.unit,
		origin: `http://127.0.0.1:${port}`,
		directory,
		...(warning ? { warning } : {}),
	};
}
export async function backgroundStatus(
	directory: string,
	control: Control = controlService,
	ready: (port: number, token: string) => Promise<LocalServerMeta | boolean | null> = findLocalServer,
	platform: NodeJS.Platform = process.platform,
	wsl?: boolean,
) {
	const state = await owned(directory, platform);
	if (state.status === "absent") return { status: "absent", directory };
	const service = await serviceState(state.files, control);
	const found = await ready(state.config.port, state.config.token);
	const report = serverReport(found);
	// The app may be listening on its documented fallback port; the address a person should use is the live one.
	const port = report.port ?? state.config.port;
	const network = state.config.listen ? new URL(networkOrigin(state.config.listen, port)) : null;
	const networkReady =
		network && report.port !== undefined && (await networkListenerReady(report.port, state.config.token, network.host));
	const windows = await windowsLauncherStatus(directory, platform, wsl, {
		...state.config.launch,
		background: directory,
	});
	const desktop =
		platform === "linux"
			? (await desktopOwned(state.config, directory, platform))
				? (await launcherStatus(state.config.desktopPrefix, "linux")).status === "installed"
					? "installed"
					: "unavailable"
				: "absent"
			: platform === "darwin"
				? (await macosAppStatus(directory, state.config.desktopPrefix, "darwin")).status
				: windows === "installed"
					? "installed"
					: "absent";
	return {
		status: "installed",
		directory,
		unit: state.files.unit,
		port,
		configuredPort: state.config.port,
		origin: `http://127.0.0.1:${port}`,
		configuredListen: state.config.listen ?? null,
		network: networkReady ? network.origin : null,
		configuredTailnet: state.config.tailnet === true,
		tailnet: report.tailnetOrigin,
		tailnetError: report.tailnetError,
		tailnetDevices: readTailnetDeviceSummaries(state.config.roots.state),
		active: service.ActiveState ?? "unknown",
		enabled: service.UnitFileState ?? "unknown",
		pid: Number(service.MainPID) || null,
		ready: !!found,
		running: report.running,
		idle: report.idle,
		installed: getVersionInfo().pancode,
		stale: isStaleServer(report),
		desktop,
		windows,
	};
}

export interface InspectBackgroundOptions {
	control?: Control;
	ready?: (port: number, token: string) => Promise<LocalServerMeta | boolean | null>;
	waitReady?: Ready;
	runWindowsPowerShell?: RunWindowsPowerShell;
	windowsFolders?: WindowsFolders;
	env?: NodeJS.ProcessEnv;
	wslOptions?: { mountRoot?: string; wsl?: boolean };
}

/** Doctor may transfer only hash-verified files and an idle service belonging to these data roots. */
export async function inspectBackground(
	directory: string,
	launch: LaunchPaths,
	fix: boolean,
	platform: NodeJS.Platform = process.platform,
	options: InspectBackgroundOptions = {},
) {
	const state = await owned(directory, platform);
	if (state.status === "absent") return [];
	const control = options.control ?? controlService;
	const ready = options.ready ?? findLocalServer;
	const waitReady = options.waitReady ?? waitForLocalServer;
	const config = await newBackgroundConfig(
		state.config.port,
		launch,
		state.config.desktopPrefix,
		undefined,
		state.config.listen,
		state.config.tailnet,
	);
	const foreign = !(await sameInstallation(state.config.packageRoot, config.packageRoot));
	const moved = !sameLaunch(state.config.launch, config.launch);
	let status = await backgroundStatus(directory, control, ready, platform, options.wslOptions?.wsl);
	const windowsModified = status.windows === "modified";
	const windowsUnreadable = status.windows === "unreadable";
	const windowsBlocked = windowsModified || windowsUnreadable;
	const windowsNeedsRepair = status.windows === "absent" || status.windows === "missing" || status.windows === "invalid";
	const windowsStale = status.windows === "stale";
	const windowsSiblingState =
		platform === "linux" && !windowsBlocked
			? await windowsMenuOwnedBySibling(directory, {
					platform,
					...(options.windowsFolders ? { folders: options.windowsFolders } : {}),
					...(options.runWindowsPowerShell ? { runPs: options.runWindowsPowerShell } : {}),
					...(options.env ? { env: options.env } : {}),
					...(options.wslOptions ? { wslOptions: options.wslOptions } : {}),
				})
			: "none";
	const windowsOwnedBySibling = windowsSiblingState === "sibling";
	const windowsOwnerUnknown = windowsSiblingState === "unknown";
	const windowsCandidateForRepair =
		windowsNeedsRepair || windowsStale || ((foreign || moved) && status.windows !== "unsupported");
	const repairWindows = !windowsBlocked && !windowsOwnedBySibling && !windowsOwnerUnknown && windowsCandidateForRepair;
	const desktopNeedsRepair = platform !== "win32" && status.desktop !== "installed";
	const otherNeedsRepair = foreign || moved || desktopNeedsRepair || !status.ready;
	const needsRepair = otherNeedsRepair || repairWindows;
	const repairWarnings: string[] = [];
	// A Windows repair that ended in a warning (failed refresh, unmounted drive) is not reported as repaired.
	let windowsDeferred = false;
	if (fix && needsRepair) {
		if (otherNeedsRepair || (platform === "win32" && repairWindows)) {
			const installResult = await installBackground(directory, config, control, waitReady, {
				handover: true,
				platform,
				...(!repairWindows ? { windowsLauncher: false } : {}),
				...(options.windowsFolders ? { windowsFolders: options.windowsFolders } : {}),
				...(options.runWindowsPowerShell ? { runWindowsPowerShell: options.runWindowsPowerShell } : {}),
			});
			if (installResult.warning) repairWarnings.push(installResult.warning);
		}
		if (platform === "linux" && repairWindows && windowsStale) {
			const warning = await refreshStaleWindowsLauncher(
				directory,
				{ ...config.launch, background: directory },
				options.windowsFolders,
				platform,
				options.runWindowsPowerShell,
				options.env,
				options.wslOptions,
			);
			if (warning) {
				repairWarnings.push(warning);
				windowsDeferred = true;
			}
		} else if (
			platform === "linux" &&
			repairWindows &&
			status.windows === "missing" &&
			(await windowsDriveUnmounted(directory))
		) {
			repairWarnings.push(WINDOWS_MISSING_WARNING);
			windowsDeferred = true;
		} else if (platform === "linux" && repairWindows) {
			const winResult = await installWindowsLauncher(
				directory,
				{ ...config.launch, background: directory },
				options.windowsFolders,
				platform,
				options.runWindowsPowerShell,
				options.env ?? process.env,
				options.wslOptions,
			);
			if ("warning" in winResult && winResult.warning) repairWarnings.push(winResult.warning);
		}
		status = await backgroundStatus(directory, control, ready, platform, options.wslOptions?.wsl);
	}
	const latest = getVersionInfo().pancode;
	const pending = Boolean(status.running && (status.running !== latest || status.stale));
	const repaired = fix && (otherNeedsRepair || (repairWindows && !windowsDeferred));
	const windowsNotice = windowsModified
		? "Windows Start Menu launcher files were modified; restore or remove them, then run `pancode doctor --fix`"
		: windowsUnreadable
			? "Windows Start Menu launcher record or files are unreadable; check permissions or remove the unreadable file"
			: windowsOwnerUnknown && windowsCandidateForRepair
				? fix
					? "Windows Start Menu launcher ownership could not be checked; skipped Windows launcher repair"
					: "Windows Start Menu launcher ownership could not be checked; run `pancode gui background install` when Windows is reachable"
				: null;
	const repairWarning = repairWarnings.length > 0 ? [...new Set(repairWarnings)].join(" ") : null;
	const baseDetail =
		windowsNotice !== null
			? repaired
				? `repaired service and other launchers; ${windowsNotice}`
				: !fix && needsRepair
					? `${foreign ? `owned by ${state.config.packageRoot}; handover available` : "service or other launchers need repair"}; ${windowsNotice}`
					: windowsNotice
			: !fix && needsRepair
				? `${foreign ? `owned by ${state.config.packageRoot}; handover available` : "service or launchers need repair"}; run \`pancode doctor --fix\``
				: `${repaired ? "repaired; " : ""}${status.origin}; launchers resolve the current address; run \`pancode gui\` to renew the browser connection`;
	const detail = repairWarning !== null ? `${baseDetail}; ${repairWarning}` : baseDetail;
	return [
		...(pending
			? [
					{
						ok: true,
						level: "warn" as const,
						name: "GUI running version",
						detail: `running ${status.running}; installed ${latest}${status.idle === false ? "; active work is keeping it on the old version" : ""}; finish active work, run \`pancode gui background restart --if-idle\`, then reload the PanCode window`,
					},
				]
			: []),
		{
			ok: true,
			...(windowsNotice !== null || repairWarning !== null || (!fix && needsRepair) ? { level: "warn" as const } : {}),
			name: "GUI background",
			detail,
			...(repaired ? { repaired: true } : {}),
		},
	];
}
const WINDOWS_MISSING_WARNING =
	"Windows Start Menu launcher files are missing or the Windows drive is not mounted; run `pancode doctor --fix` when Windows is reachable.";
/**
 * Rewrite an owned WSL Start Menu launcher this build would write differently. Its status read, the ownership check
 * under the menu lock and the write share one catch: a launcher that cannot be refreshed is a warning, and the next
 * upgrade or doctor --fix tries again.
 */
async function refreshStaleWindowsLauncher(
	directory: string,
	launch: LaunchPaths,
	folders: WindowsFolders | undefined,
	platform: NodeJS.Platform,
	runPs: RunWindowsPowerShell | undefined,
	env: NodeJS.ProcessEnv = process.env,
	wslOptions?: { mountRoot?: string; wsl?: boolean },
): Promise<string | undefined> {
	// Only a WSL launcher is refreshed; a native one keeps its earlier upgrade behavior.
	if (platform !== "linux") return undefined;
	try {
		const status = await windowsLauncherStatus(directory, platform, wslOptions?.wsl, launch, env);
		if (status === "missing") return WINDOWS_MISSING_WARNING;
		if (status !== "stale") return undefined;
		const result = await installWindowsLauncher(directory, launch, folders, platform, runPs, env, {
			...wslOptions,
			refresh: true,
		});
		if (result.status === "unsupported")
			return "Windows Start Menu launcher is out of date and Windows interop is unavailable; run `pancode doctor --fix` when Windows is reachable.";
		return "warning" in result ? result.warning : undefined;
	} catch (error) {
		return `Windows Start Menu launcher could not be refreshed (${error instanceof Error ? error.message : String(error)}); run \`pancode doctor --fix\` to retry.`;
	}
}
type Installed = Extract<Awaited<ReturnType<typeof owned>>, { status: "installed" }>;
async function pinCurrentLaunch(
	state: Installed,
	directory: string,
	launch: LaunchPaths,
	control: Control,
	platform: NodeJS.Platform = process.platform,
	runPs?: RunWindowsPowerShell,
	windowsFolders?: WindowsFolders,
	env?: NodeJS.ProcessEnv,
	wslOptions?: { mountRoot?: string; wsl?: boolean },
): Promise<{ state: Installed; warning?: string }> {
	const proposed = await newBackgroundConfig(
		state.config.port,
		launch,
		state.config.desktopPrefix,
		undefined,
		state.config.listen,
		state.config.tailnet,
	);
	if (!(await sameInstallation(state.config.packageRoot, proposed.packageRoot)))
		throw new Error(
			"Background setup belongs to another installation and its launch paths were left unchanged. Finish active work, then run: pancode gui background install --handover",
		);
	if (sameLaunch(state.config.launch, proposed.launch)) {
		// Unchanged launch paths still leave a Windows launcher an earlier build wrote out of date.
		const warning = await refreshStaleWindowsLauncher(
			directory,
			{ ...state.config.launch, background: directory },
			windowsFolders,
			platform,
			runPs,
			env,
			wslOptions,
		);
		return { state, ...(warning ? { warning } : {}) };
	}
	await serviceState(state.files, control);
	const hasLinuxDesktop = await desktopOwned(state.config, directory, platform);
	if (hasLinuxDesktop) await uninstallLauncher(state.config.desktopPrefix, "linux");
	const config = { ...state.config, packageRoot: proposed.packageRoot, launch: proposed.launch };
	await publishOwned(directory, config, state.files, true, true, platform);
	await control("reload", state.files.unit, state.files.unitFile);
	if (platform === "linux") {
		const linuxDesktop = await linuxDesktopEntryConfig({ ...config.launch, background: directory });
		await installLauncher(
			config.desktopPrefix,
			linuxDesktop.paths,
			"linux",
			undefined,
			linuxDesktop.publish,
			linuxDesktop.recentFolders,
		);
	} else if (platform === "darwin") {
		if ((await macosAppStatus(directory, config.desktopPrefix, "darwin")).status === "installed")
			await installMacosApp(directory, config.desktopPrefix, { ...config.launch, background: directory }, "darwin");
	}
	let warning: string | undefined;
	const winStatus = await windowsLauncherStatus(directory, platform);
	if (winStatus === "missing" && platform === "linux") warning = WINDOWS_MISSING_WARNING;
	if (winStatus === "installed") {
		const winResult = await installWindowsLauncher(
			directory,
			{ ...config.launch, background: directory },
			windowsFolders,
			platform,
			runPs,
		);
		if ("warning" in winResult && winResult.warning) warning = winResult.warning;
	}
	return { state: { ...state, config }, ...(warning ? { warning } : {}) };
}
async function startOwned(state: Installed, control: Control, ready: Ready, action: "start" | "restart" = "start") {
	await serviceState(state.files, control);
	await control(action, state.files.unit, state.files.unitFile);
	const report = serverReport(
		await ready(state.config.port, state.config.token, currentToken(state.files, state.config)),
	);
	return {
		url: `http://127.0.0.1:${report.port ?? state.config.port}/`,
		...report,
	};
}
/**
 * The app's address with a fresh single-use launch ticket for the browser to open. The launch token
 * never goes into a URL: an opener's argv is readable by every local user, and the page would keep it.
 */
export async function ticketUrl(
	directory: string,
	url: string,
	mint = launchTicket,
	platform: NodeJS.Platform = process.platform,
) {
	const state = await ownedForReuse(directory, platform);
	const next = new URL(url);
	if (next.protocol !== "http:" || next.hostname !== "127.0.0.1" || next.username || next.password)
		throw new Error("The local launch link must name the background app's loopback address.");
	const ticket = state.status === "installed" ? await mint(Number(next.port || 80), state.config.token) : null;
	if (ticket) next.hash = `ticket=${ticket}`;
	return next.href;
}
/**
 * The launch link for a browser on another machine, with a ticket of its own, when the app was installed with
 * `--listen`; null for a loopback-only app. `url` is the loopback link, whose port and page it keeps.
 */
export async function networkTicketUrl(directory: string, url: string, platform: NodeJS.Platform = process.platform) {
	const state = await ownedForReuse(directory, platform);
	if (state.status !== "installed" || !state.config.listen) return null;
	const local = new URL(url);
	const port = Number(local.port || 80);
	const network = new URL(networkOrigin(state.config.listen, port));
	network.pathname = local.pathname;
	// Ask over loopback with the network Host: the app admits it only after the network listener binds.
	const ticket = await launchTicket(port, state.config.token, network.host);
	return ticket ? `${network.href}#ticket=${ticket}` : null;
}
/**
 * The secure Tailscale launch link with a 10-minute one-time ticket when the background app has published
 * a tailnet address; null when tailnet access is off or not currently published.
 */
export async function tailnetTicketUrl(directory: string, url: string, platform: NodeJS.Platform = process.platform) {
	const state = await ownedForReuse(directory, platform);
	if (state.status !== "installed" || !state.config.tailnet) return null;
	const local = new URL(url);
	const port = Number(local.port || 80);
	const meta = await findLocalServer(port, state.config.token);
	if (!meta?.tailnetOrigin) return null;
	const ticket = await launchTicket(port, state.config.token, undefined, true);
	if (!ticket) return null;
	const secure = new URL(local.pathname, meta.tailnetOrigin);
	return `${secure.href}#ticket=${ticket}`;
}
/** Ask the background app whether a window is live and, with `path`, to show that page in it. */
export async function showBackgroundPage(
	directory: string,
	port: number,
	path?: string,
	platform: NodeJS.Platform = process.platform,
): Promise<WindowAnswer> {
	const state = await ownedForReuse(directory, platform);
	return state.status === "installed" ? showPage(port, state.config.token, path) : "unknown";
}
const publicStart = ({ url, running }: Awaited<ReturnType<typeof startOwned>>) => ({ url, running });
export async function restartBackground(
	directory: string,
	control: Control = controlService,
	ready: Ready = waitForLocalServer,
	launch?: LaunchPaths,
	platform: NodeJS.Platform = process.platform,
) {
	if ((await owned(directory, platform)).status !== "installed")
		throw new Error("Background service is not installed. Run pancode gui background install first.");
	return withBackgroundLock(directory, "restart", async () => {
		let state = await owned(directory, platform);
		if (state.status !== "installed")
			throw new Error("Background service is not installed. Run pancode gui background install first.");
		let warning: string | undefined;
		if (launch) {
			const pinned = await pinCurrentLaunch(state, directory, launch, control, platform);
			state = pinned.state;
			warning = pinned.warning;
		}
		return { ...publicStart(await startOwned(state, control, ready, "restart")), ...(warning ? { warning } : {}) };
	});
}

export type BackgroundPreference =
	| { kind: "open"; url: string; running: string | null; restartedFrom?: string; warning?: string }
	| { kind: "absent" }
	| { kind: "unavailable"; reason: string };

/**
 * A bare launch reuses this installation's own background app. It never fails over it: files it
 * cannot verify, another installation's service, or a service manager that will not start it each
 * become a reason the caller prints before starting a private server, and nothing is changed.
 */
export async function preferBackground(
	directory: string,
	packageRoot: string,
	control: Control = controlService,
	ready: Ready = waitForLocalServer,
	platform: NodeJS.Platform = process.platform,
	version?: string,
	launch?: LaunchPaths,
): Promise<BackgroundPreference> {
	if (!backgroundCapability(platform).available) return { kind: "absent" };
	let state: Awaited<ReturnType<typeof owned>>;
	try {
		state = await owned(directory, platform);
	} catch {
		return {
			kind: "unavailable",
			reason:
				"Background app files could not be verified, so they were left untouched. See pancode gui background status.",
		};
	}
	if (state.status === "absent") return { kind: "absent" };
	const reason = await reuseRefusal(
		state.config,
		packageRoot,
		"The background app belongs to another PanCode installation, so this one will not take it over.",
	);
	if (reason) return { kind: "unavailable", reason };
	try {
		if (launch) {
			const current = await startCurrentOwned(state, directory, launch, control, ready, platform);
			return {
				kind: "open",
				...publicStart(current),
				...(current.restartedFrom ? { restartedFrom: current.restartedFrom } : {}),
				...(current.warning ? { warning: current.warning } : {}),
			};
		}
		const started = await startOwned(state, control, ready);
		if (version && started.running && started.running !== version && started.idle === true) {
			const restarted = await startOwned(state, control, ready, "restart");
			return { kind: "open", ...publicStart(restarted), restartedFrom: started.running };
		}
		return { kind: "open", ...publicStart(started) };
	} catch (error) {
		return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) };
	}
}
export async function restartBackgroundIfIdle(
	directory: string,
	control: Control = controlService,
	ready: Ready = waitForLocalServer,
	probe: (port: number, token: string) => Promise<LocalServerMeta | null> = findLocalServer,
	launch?: LaunchPaths,
	platform: NodeJS.Platform = process.platform,
	runPs?: RunWindowsPowerShell,
	windowsFolders?: WindowsFolders,
	env?: NodeJS.ProcessEnv,
	wslOptions?: { mountRoot?: string; wsl?: boolean },
	onlyIfStale = false,
) {
	if ((await owned(directory, platform)).status === "absent") return { status: "absent" as const };
	const pin = (current: Installed, target: LaunchPaths) =>
		pinCurrentLaunch(current, directory, target, control, platform, runPs, windowsFolders, env, wslOptions);
	return withBackgroundLock(directory, "restart", async () => {
		let state = await owned(directory, platform);
		if (state.status === "absent") return { status: "absent" as const };
		const report = serverReport(await probe(state.config.port, state.config.token));
		if (report.running === null) {
			// A service whose app cannot answer this launcher's proof is never stopped unproven.
			const activeState = (await serviceState(state.files, control)).ActiveState;
			const active =
				activeState === "active" ||
				activeState === "activating" ||
				activeState === "deactivating" ||
				activeState === "reloading";
			// A stopped service starts the upgraded version at its next start, so its launch paths move now.
			const warning = !active && launch ? (await pin(state, launch)).warning : undefined;
			return {
				status: "left" as const,
				reason: active ? ("unproven" as const) : ("stopped" as const),
				running: null,
				...(warning ? { warning } : {}),
			};
		}
		if (onlyIfStale && !isStaleServer(report))
			return { status: "left" as const, reason: "current" as const, running: report.running };
		if (report.idle !== true)
			return {
				status: "left" as const,
				reason: report.idle === false ? ("busy" as const) : ("unknown" as const),
				running: report.running,
			};
		let warning: string | undefined;
		if (launch) {
			const pinned = await pin(state, launch);
			state = pinned.state;
			warning = pinned.warning;
		}
		const restarted = await startOwned(state, control, ready, "restart");
		return { status: "restarted" as const, running: restarted.running, ...(warning ? { warning } : {}) };
	});
}

async function reuseRefusal(
	config: BackgroundConfig,
	packageRoot: string,
	foreign = "Background setup belongs to another installation. Use the matching PanCode installation and home.",
) {
	if (!sameRoots(config.roots, resolvePancodeDirs()))
		return "The background app is configured for different PanCode data roots.";
	return (await sameInstallation(config.packageRoot, packageRoot)) ? null : foreign;
}

function sameRoots(left: BackgroundConfig["roots"], right: BackgroundConfig["roots"]) {
	return (
		left.config === right.config && left.data === right.data && left.state === right.state && left.cache === right.cache
	);
}

async function ownedForReuse(directory: string, platform: NodeJS.Platform, packageRoot = resolvePackageRoot()) {
	const state = await owned(directory, platform);
	if (state.status === "installed") {
		const reason = await reuseRefusal(state.config, packageRoot);
		if (reason) throw new Error(reason);
	}
	return state;
}

/** Navigation may reuse only a verified background app in this PanCode home. */
export async function tryStartBackground(
	directory: string,
	packageRoot: string,
	control: Control = controlService,
	ready: Ready = waitForLocalServer,
	launch?: LaunchPaths,
) {
	const state = await ownedForReuse(directory, process.platform, packageRoot);
	if (state.status === "absent") return undefined;
	if (launch) {
		const started = await startCurrentOwned(state, directory, launch, control, ready, process.platform);
		if (started.warning) console.warn(`Warning: ${started.warning}`);
		return started.url;
	}
	return (await startOwned(state, control, ready)).url;
}
export async function stopBackground(
	directory: string,
	control: Control = controlService,
	platform: NodeJS.Platform = process.platform,
) {
	const state = await owned(directory, platform);
	if (state.status === "absent") return;
	await serviceState(state.files, control);
	await control("stop", state.files.unit, state.files.unitFile);
}
export async function uninstallBackground(
	directory: string,
	control: Control = controlService,
	platform: NodeJS.Platform = process.platform,
	runPs?: RunWindowsPowerShell,
) {
	const state = await owned(directory, platform);
	if (state.status === "absent") return { status: "absent", directory };
	await serviceState(state.files, control);
	const desktop = await desktopOwned(state.config, directory, platform);
	if (platform === "darwin") await assertMacosAppRemovable(directory);
	await assertWindowsLauncherRemovable(directory);
	await control("disable", state.files.unit, state.files.unitFile);
	if (desktop) await uninstallLauncher(state.config.desktopPrefix, "linux");
	if (platform === "darwin") await uninstallMacosApp(directory);
	let warning: string | undefined;
	await uninstallWindowsLauncher(directory, runPs, {
		onWarning: (message) => {
			warning = message;
			console.warn(`Warning: ${message}`);
		},
	});
	for (const file of [state.files.manifest, state.files.unitFile, state.files.config]) await unlink(file);
	await control("reload", state.files.unit, state.files.unitFile);
	await rmdir(directory).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOTEMPTY") throw error;
	});
	return { status: "absent", directory, ...(warning ? { warning } : {}) };
}

/** Verify before root uninstall removes the state needed to stop this service. */
export async function backgroundRemoval(
	directory: string,
	packageRoot: string,
	control: Control = controlService,
	platform: NodeJS.Platform = process.platform,
	runPs?: RunWindowsPowerShell,
) {
	const state = await owned(directory, platform);
	if (state.status === "absent") return null;
	// Reset and uninstall both call this before they delete anything, so the refusal names neither.
	if (!(await sameInstallation(state.config.packageRoot, packageRoot)))
		throw new Error("Background service belongs to another installation; PanCode state was left unchanged.");
	await serviceState(state.files, control);
	await desktopOwned(state.config, directory, platform);
	const macosPath = platform === "darwin" ? await assertMacosAppRemovable(directory) : null;
	const windowsPath = await assertWindowsLauncherRemovable(directory);
	const desktopPath = platform === "darwin" ? macosPath : platform === "win32" ? windowsPath : null;
	const windowsDesktopPath = platform === "linux" ? windowsPath : null;
	return {
		path: directory,
		desktopPath,
		windowsDesktopPath,
		remove: () => uninstallBackground(directory, control, platform, runPs),
	};
}

/** Opening after activation updates the service target, preserving work until it is idle. */
export async function startCurrentBackground(
	directory: string,
	launch: LaunchPaths,
	control: Control = controlService,
	ready: Ready = waitForLocalServer,
	platform: NodeJS.Platform = process.platform,
): Promise<Awaited<ReturnType<typeof startOwned>> & { restartedFrom?: string; warning?: string }> {
	const state = await owned(directory, platform);
	if (state.status !== "installed")
		throw new Error("Background service is not installed. Run pancode gui background install first.");
	return startCurrentOwned(state, directory, launch, control, ready, platform);
}

async function startCurrentOwned(
	state: Installed,
	directory: string,
	launch: LaunchPaths,
	control: Control,
	ready: Ready,
	platform: NodeJS.Platform,
): Promise<Awaited<ReturnType<typeof startOwned>> & { restartedFrom?: string; warning?: string }> {
	let started = await startOwned(state, control, ready);
	// Keep the old target while busy, so a later open still notices same-version rebuilds.
	if (started.idle !== true) return started;
	const previous = state;
	const pinned = await pinCurrentLaunch(state, directory, launch, control, platform);
	state = pinned.state;
	const moved = state !== previous;
	if (moved || isStaleServer(started)) {
		const restartedFrom = started.running ?? undefined;
		started = await startOwned(state, control, ready, "restart");
		return {
			...started,
			...(restartedFrom && restartedFrom !== started.running ? { restartedFrom } : {}),
			...(pinned.warning ? { warning: pinned.warning } : {}),
		};
	}
	return { ...started, ...(pinned.warning ? { warning: pinned.warning } : {}) };
}

/** How an idle background app moves to the package now installed: a detached restart, or exiting for launchd. */
type RestartTarget = { mode: "spawn"; node: string; entry: string } | { mode: "exit-restart" };

function installInFlight(installRoot: string): boolean {
	const lock = join(installRoot, ".install-lock");
	if (!existsSync(lock)) return false;
	try {
		const pid = Number(readFileSync(join(lock, "pid"), "utf8").trim());
		if (Number.isInteger(pid) && pid > 0) return processAlive(pid);
	} catch {
		// The pid file may not be written yet right after mkdir; fall through to the mtime check.
	}
	try {
		return Date.now() - statSync(lock).mtimeMs < 60_000;
	} catch {
		return false;
	}
}

/**
 * The restart that moves this background app to a newer installed PanCode, or null when nothing newer is
 * installed or it cannot be reached. Inside a macOS LaunchAgent a native install leaves the restart to the
 * next launch, since `launchctl bootout` would end the job that asks for it; an in-place install exits and
 * launchd's KeepAlive starts the same plist again.
 */
function pendingRestartCommand(
	root: string = resolvePackageRoot(),
	platform: NodeJS.Platform = process.platform,
): RestartTarget | null {
	if (pendingInstalledVersion(root) === null) return null;
	const installRoot = nativeInstallRoot(root);
	if (installRoot !== null) {
		if (platform === "darwin") return null;
		if (installInFlight(installRoot)) return null;
		const record = readInstallerRecord(installRoot);
		if (record === null) return null;
		const entry = join(record.current, NATIVE_PACKAGE_SUFFIX, "dist", "cli", "index.js");
		return existsSync(record.node) && existsSync(entry) ? { mode: "spawn", node: record.node, entry } : null;
	}
	const entry = join(root, "dist", "cli", "index.js");
	if (!existsSync(entry)) return null;
	return platform === "darwin" ? { mode: "exit-restart" } : { mode: "spawn", node: process.execPath, entry };
}

/**
 * Polls for a newer installed PanCode while this background app runs, and once the app is idle moves it
 * there. A restart that did not take effect is retried only after `backoffMs`. Returns the stop function.
 */
export function watchInstalledUpgrade(options: {
	directory: string;
	isIdle: () => boolean;
	onInPlaceRestart: () => void;
	intervalMs?: number;
	backoffMs?: number;
	platform?: NodeJS.Platform;
}): () => void {
	const backoffMs = options.backoffMs ?? 5 * 60_000;
	let stopped = false;
	let inFlight = false;
	let lastAttempt = Number.NEGATIVE_INFINITY;
	const tick = () => {
		if (stopped || inFlight || Date.now() - lastAttempt < backoffMs || !options.isIdle()) return;
		let target: RestartTarget | null;
		try {
			target = pendingRestartCommand(undefined, options.platform ?? process.platform);
		} catch {
			return;
		}
		if (target === null) return;
		lastAttempt = Date.now();
		if (target.mode === "exit-restart") {
			stopped = true;
			globalThis.clearInterval(timer);
			options.onInPlaceRestart();
			return;
		}
		inFlight = true;
		try {
			const child = spawnBackgroundRestart(target.node, target.entry, options.directory);
			const settle = () => {
				inFlight = false;
			};
			child.once("error", settle);
			child.once("close", settle);
		} catch {
			inFlight = false;
		}
	};
	const timer = globalThis.setInterval(tick, options.intervalMs ?? 30_000);
	timer.unref();
	return () => {
		stopped = true;
		globalThis.clearInterval(timer);
	};
}

/**
 * Canonicalize the state root's existing prefix so symlinked homes (such as macOS /var -> /private/var)
 * and Windows 8.3 short paths (such as RUNNER~1) resolve before joining gui/background, while still
 * letting installBackground refuse a symlink planted at gui/background itself.
 */
export async function defaultBackgroundDir(stateDir: string = resolvePancodeDirs().state): Promise<string> {
	let current = resolve(stateDir);
	const tail: string[] = [];
	for (;;) {
		try {
			const real = await realpath(current);
			return join(real, ...tail.reverse(), "gui/background");
		} catch (error) {
			if (!missing(error)) return join(stateDir, "gui/background");
			const parent = dirname(current);
			if (parent === current) return join(stateDir, "gui/background");
			tail.push(basename(current));
			current = parent;
		}
	}
}

export async function installBackgroundFromOptions(
	directory: string,
	launch: LaunchPaths,
	options: { port?: number | string; listen?: string; tailnet?: boolean; prefix?: string; handover?: boolean } = {},
	platform: NodeJS.Platform = process.platform,
) {
	const installed = await owned(directory, platform);
	const requested = options.port;
	let port: number;
	if (requested !== undefined) {
		const parsed = typeof requested === "number" ? requested : /^\d+$/.test(requested) ? Number(requested) : Number.NaN;
		if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535)
			throw new Error("--port must be an integer from 1 to 65535.");
		port = parsed;
	} else {
		// Reinstalling keeps the stable address the app already has; only a first install picks the default.
		port = installed.status === "installed" ? installed.config.port : DEFAULT_GUI_PORT;
	}
	const prefix =
		options.prefix ??
		(installed.status === "installed" ? installed.config.desktopPrefix : defaultDesktopPrefix(platform));
	const listen =
		options.listen !== undefined
			? listenAddress(options.listen)
			: installed.status === "installed"
				? installed.config.listen
				: undefined;
	const tailnet =
		options.tailnet !== undefined
			? options.tailnet
			: installed.status === "installed"
				? installed.config.tailnet
				: undefined;
	const config = await newBackgroundConfig(port, launch, prefix, undefined, listen, tailnet);
	const result = await installBackground(directory, config, undefined, undefined, {
		handover: options.handover === true,
		platform,
	});
	// Under WSL, Windows entries are a convenience around a Linux service that already works, so their failure is reported, not fatal.
	const windows =
		platform === "linux"
			? await installWindowsLauncher(directory, { ...config.launch, background: directory }).catch((error: unknown) => ({
					status: "failed" as const,
					reason: error instanceof Error ? error.message : String(error),
				}))
			: platform === "win32"
				? {
						status: await windowsLauncherStatus(directory, "win32"),
						...(result.warning ? { warning: result.warning } : {}),
					}
				: { status: "unsupported" as const };
	const macos = platform === "darwin" ? await macosAppStatus(directory, config.desktopPrefix, "darwin") : undefined;
	return { result, windows, ...(macos ? { macos } : {}) };
}

export async function background(args: string[], launch: LaunchPaths, platform: string = process.platform) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			directory: { type: "string" },
			prefix: { type: "string" },
			port: { type: "string" },
			listen: { type: "string" },
			tailnet: { type: "boolean" },
			open: { type: "boolean" },
			"new-window": { type: "boolean" },
			"if-idle": { type: "boolean" },
			handover: { type: "boolean" },
			json: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	const usage =
		"Usage: pancode gui background install|status|start|open [--new-window]|restart [--if-idle]|stop|uninstall [--directory <absolute private directory>] [install: --port <port> --listen <ip address> --tailnet --prefix <XDG data directory> --open --handover]";
	// The installer's launcher hands `gui background` straight to the desktop manager, past the CLI's own --help.
	if (values.help) {
		process.stdout.write(`${usage}\n`);
		return;
	}
	const command = positionals[0];
	if (
		positionals.length !== 1 ||
		!["install", "status", "start", "open", "restart", "stop", "uninstall"].includes(command ?? "")
	)
		throw new Error(usage);
	if (
		command !== "install" &&
		(values.prefix !== undefined ||
			values.port !== undefined ||
			values.listen !== undefined ||
			values.tailnet !== undefined ||
			values.open !== undefined)
	)
		throw new Error("--port, --listen, --tailnet, --prefix and --open apply to background install only.");
	if (command !== "restart" && values["if-idle"] !== undefined)
		throw new Error("--if-idle applies to background restart only.");
	if (command !== "install" && values.handover !== undefined)
		throw new Error("--handover applies to background install only.");
	if (command !== "open" && values["new-window"] !== undefined)
		throw new Error("--new-window applies to background open only.");
	if (startedUnderPancodeAgent() && (command === "open" || values.open === true))
		throw new Error(
			"A PanCode agent started this command, so it gets no sign-in to the background app. Open it yourself.",
		);
	const capability = backgroundCapability(platform);
	if (!capability.available) {
		// An unsupported host is a capability report, not a failure: status, stop and uninstall have nothing
		// to act on and succeed; an action that would set up or open the app exits 2 so a script can tell.
		console.log(JSON.stringify({ status: "unavailable", reason: capability.reason }, null, 2));
		if (!["status", "stop", "uninstall"].includes(command ?? "")) process.exitCode = 2;
		return;
	}
	const hostPlatform = platform as NodeJS.Platform;
	const directory = values.directory ?? (await defaultBackgroundDir());
	if (!isAbsolute(directory) || resolve(directory) !== directory)
		throw new Error("--directory must be an absolute normalized path.");
	if (command === "status") {
		console.log(JSON.stringify(await backgroundStatus(directory, undefined, undefined, hostPlatform), null, 2));
		return;
	}
	if (command === "uninstall") {
		console.log(JSON.stringify(await uninstallBackground(directory, undefined, hostPlatform), null, 2));
		return;
	}
	if (command === "stop") {
		await stopBackground(directory, undefined, hostPlatform);
		console.log("PanCode background app stopped. It starts again at your next login, or with pancode gui.");
		return;
	}
	if (command === "install") {
		const { result, windows, macos } = await installBackgroundFromOptions(
			directory,
			launch,
			{
				...(values.port !== undefined ? { port: values.port } : {}),
				...(values.listen !== undefined ? { listen: values.listen } : {}),
				...(values.tailnet !== undefined ? { tailnet: values.tailnet } : {}),
				...(values.prefix !== undefined ? { prefix: values.prefix } : {}),
				...(values.handover !== undefined ? { handover: values.handover } : {}),
			},
			hostPlatform,
		);
		console.log(JSON.stringify({ ...result, windows, ...(macos ? { macos } : {}) }, null, 2));
		if (values.json && !values.open) return;
		const warnings = [...new Set([result.warning, "warning" in windows ? windows.warning : undefined].filter(Boolean))];
		if (warnings.length > 0) console.warn(`Warning: ${warnings.join(" ")}`);
		console.log(
			"Background sessions use PanCode's saved credentials. If a connection key exists only in your terminal environment, save it with pancode auth login <connection> before starting a conversation.",
		);
		if (!values.open) {
			console.log(
				windows.status === "installed"
					? "Open it any time from the Windows Start Menu (PanCode) or with: pancode gui"
					: macos?.status === "installed"
						? `Open it any time from ${macos.appPath} or with: pancode gui`
						: "Open it any time with: pancode gui",
			);
			return;
		}
	}
	if (command === "restart") {
		if (values["if-idle"]) {
			const onlyIfStale = process.env.PANCODE_GUI_WATCH_RESTART === "1";
			delete process.env.PANCODE_GUI_WATCH_RESTART;
			const result = await restartBackgroundIfIdle(
				directory,
				undefined,
				undefined,
				undefined,
				launch,
				hostPlatform,
				undefined,
				undefined,
				undefined,
				undefined,
				onlyIfStale,
			);
			if ("warning" in result && result.warning) console.warn(`Warning: ${result.warning}`);
			const line =
				result.status === "absent"
					? "PanCode background app is not installed."
					: result.status === "restarted"
						? "PanCode background app restarted."
						: result.reason === "current"
							? "PanCode background app is already running the installed version."
							: result.reason === "busy"
								? "PanCode background app was left running because it is busy."
								: result.reason === "unknown"
									? "PanCode background app was left running because it does not report whether it is idle."
									: result.reason === "unproven"
										? "PanCode background app is running but did not prove it is this installation's app, so it was left running. See pancode gui background status."
										: "PanCode background app was left stopped.";
			console.log(line);
			return;
		}
		const restarted = await restartBackground(directory, undefined, undefined, launch, hostPlatform);
		if (restarted.warning) console.warn(`Warning: ${restarted.warning}`);
		console.log(`PanCode background app restarted and ready at ${new URL(restarted.url).origin}.`);
		return;
	}
	const started = await startCurrentBackground(directory, launch, undefined, undefined, hostPlatform);
	if (started.warning) console.warn(`Warning: ${started.warning}`);
	const origin = started.url;
	if (command === "start") {
		console.log(`PanCode background app is ready at ${new URL(origin).origin}.`);
		return;
	}
	const url = await ticketUrl(directory, origin, undefined, hostPlatform);
	if (isSshSession(process.env)) {
		console.log(`[pancode:gui] ${url}`);
		const away = await networkTicketUrl(directory, url, hostPlatform);
		if (away) console.log(`[pancode:gui] From another machine: ${away}`);
		const secure = await tailnetTicketUrl(directory, url, hostPlatform);
		if (secure) console.log(`[pancode:gui] On Tailscale: ${secure}`);
		return;
	}
	// Print a manual fallback, and fail so the Windows host can display the captured error.
	// The launcher that owns its window focuses it only while the app says a window can hear it.
	const newWindow = values["new-window"] === true;
	const live = newWindow
		? "unknown"
		: await showBackgroundPage(directory, Number(new URL(url).port || 80), undefined, hostPlatform).catch(
				() => "unknown",
			);
	const outcome = await openApp(url, process.env, directory, !newWindow && live === "shown", { newWindow }).catch(
		(error: unknown) => {
			console.log(`[pancode:gui] ${url}`);
			console.error("[pancode:gui] Could not open PanCode. Open the printed URL manually.");
			throw new Error(`Desktop launch failed: ${error instanceof Error ? error.message : String(error)}`);
		},
	);
	if (newWindow && outcome === "handed-off") {
		console.warn(
			"[pancode:gui] Browser opener cannot guarantee a separate window; handed the open request to the opener.",
		);
	}
}
