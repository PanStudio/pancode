// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared reconciler for `interface.openAtLogin` (XDG autostart, macOS LaunchAgent, Windows/WSL `Startup\PanCode.lnk`)
 * and `interface.windowStartState` (`start-maximized` marker in the window's config directory). PanCode modifies or
 * removes only a sign-in entry it can verify it wrote; any other file or symlink stays with one sentence explaining why.
 */

import { realpathSync } from "node:fs";
import { readdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { makeDirectory, readUserWindowSettings, resolvePancodeDirs, xdgBaseDir } from "../pancode/http-shims.js";
import { isWsl, type runWindowsPowerShell } from "../process-policy.js";
import { desktopArgument, launcherId } from "./desktop-entry.js";
import { missing, readBoundedFile } from "./fs-util.js";
import { contents, launcherStatus } from "./install.js";
import { MACOS_APP_NAME, macosAppStatus, publishFile, syncStartMaximizedMarker } from "./macos-app.js";
import { windowsLoginShortcut, windowsPantermConfigDir } from "./windows.js";

type EntryState = "absent" | "own" | "sibling" | "other";
interface LoginEntry {
	path: string | null;
	state: EntryState;
	notice?: string;
}
interface SyncOptions {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	stateDir?: string;
	runPs?: typeof runWindowsPowerShell;
	only?: "openAtLogin" | "windowStartState";
}

const MACOS_AGENT_LABEL = `${launcherId}.login`;
const NO_WINDOW = "PanCode adds the sign-in entry once its window is installed: run pancode gui launcher install.";
const leftAlone = (path: string) =>
	`PanCode left ${path} alone because it did not write it; move it aside to let PanCode manage the sign-in entry.`;

function configDirFor(env: NodeJS.ProcessEnv): string {
	const dir = env.PANCODE_CONFIG_DIR?.trim();
	if (dir) return dir;
	const home = env.PANCODE_HOME?.trim();
	if (home) return join(home, "config");
	if (env === process.env) return resolvePancodeDirs().config;
	return join(xdgBaseDir(env.XDG_CONFIG_HOME, join(env.HOME || homedir(), ".config")), "pancode");
}

function realpathOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		/* Absent PanTerm dir cannot hold an installed launcher yet. */
		return resolve(path);
	}
}

async function readEntry(path: string): Promise<string | null | "unsafe"> {
	try {
		const data = await readBoundedFile(
			path,
			16_384,
			(info) => info.nlink === 1 && (!process.getuid || info.uid === process.getuid()),
			() => new Error("not a small regular file owned by this user"),
		);
		return data.toString("utf8");
	} catch (error) {
		return missing(error) ? null : "unsafe";
	}
}

function linuxEntryText(launchScript: string): string {
	return `[Desktop Entry]\nType=Application\nName=PanCode\nComment=Opens the PanCode window when you sign in\nExec=${desktopArgument(launchScript)}\nTerminal=false\nNoDisplay=true\nX-GNOME-Autostart-enabled=true\n`;
}

function linuxEntryIsOwn(text: string, stateDir: string): boolean {
	const exec = /^Exec="([^"]*)"$/mu.exec(text)?.[1];
	if (exec === undefined) return false;
	const script = exec.replace(/\\\\(\\\\|["`$])|%%/gu, (_, esc: string | undefined) =>
		esc ? (esc === "\\\\" ? "\\" : esc) : "%",
	);
	if (!isAbsolute(script) || basename(script) !== "launch.sh") return false;
	const dir = join(stateDir, "panterm");
	return (
		[resolve(dir), realpathOrSelf(dir)].some((root) => script.startsWith(`${root}/`)) && linuxEntryText(script) === text
	);
}

async function linuxWindowLauncher(env: NodeJS.ProcessEnv): Promise<string | null> {
	const prefix = xdgBaseDir(env.XDG_DATA_HOME, join(env.HOME || homedir(), ".local/share"));
	const status = await launcherStatus(prefix, "linux").catch(() => null);
	if (status?.status !== "installed") return null;
	const manifest = JSON.parse((await contents(status.manifest)) ?? "null") as { launch?: { pantermLauncher?: unknown } };
	const script = manifest?.launch?.pantermLauncher;
	return typeof script === "string" && isAbsolute(script) ? script : null;
}

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function macosAgentText(appPath: string): string {
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		`<plist version="1.0">\n<dict>\n\t<key>Label</key>\n\t<string>${MACOS_AGENT_LABEL}</string>`,
		`\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>/usr/bin/open</string>\n\t\t<string>-g</string>\n\t\t<string>-j</string>\n\t\t<string>-a</string>\n\t\t<string>${xml(appPath)}</string>\n\t</array>`,
		"\t<key>RunAtLoad</key>\n\t<true/>\n\t<key>LimitLoadToSessionType</key>\n\t<string>Aqua</string>\n</dict>\n</plist>\n",
	].join("\n");
}

function macosAgentIsOwn(text: string): boolean {
	const raw = /<string>-a<\/string>\n\t\t<string>([^<]*)<\/string>/u.exec(text)?.[1];
	if (raw === undefined) return false;
	const appPath = raw.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
	return isAbsolute(appPath) && basename(appPath) === MACOS_APP_NAME && macosAgentText(appPath) === text;
}

async function fileEntry(
	path: string,
	isOwn: (text: string) => boolean,
	render: () => Promise<string | null>,
	want: boolean | undefined,
): Promise<LoginEntry> {
	const current = await readEntry(path);
	const state: EntryState = current === null ? "absent" : current !== "unsafe" && isOwn(current) ? "own" : "other";
	if (want === undefined || state === "other") return { path, state };
	if (!want) {
		if (state === "own") await unlink(path);
		return { path, state: "absent" };
	}
	const next = await render();
	if (next === null) return { path, state, notice: NO_WINDOW };
	if (current !== next) {
		await makeDirectory(dirname(path));
		await publishFile(path, next, 0o644);
	}
	return { path, state: "own" };
}

async function syncStartMaximized(
	maximized: boolean,
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
	stateDir: string,
): Promise<void> {
	const dirs = new Set<string>();
	if (platform === "win32" || (platform === "linux" && isWsl(env, platform))) {
		const { defaultBackgroundDir } = await import("./background.js");
		const dir = await windowsPantermConfigDir(await defaultBackgroundDir(stateDir));
		if (dir !== null) dirs.add(dir);
	}
	if (platform === "darwin" || platform === "linux") {
		const base = join(stateDir, "panterm");
		dirs.add(base);
		for (const bucket of platform === "linux" ? ["prefixes", "instances"] : []) {
			const entries = await readdir(join(base, bucket), { withFileTypes: true }).catch(() => []);
			for (const entry of entries) if (entry.isDirectory()) dirs.add(join(base, bucket, entry.name, "panterm"));
		}
	}
	for (const dir of dirs) await syncStartMaximizedMarker(dir, maximized);
}

async function loginEntry(want: boolean | undefined, options: SyncOptions): Promise<LoginEntry> {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const stateDir = options.stateDir ?? resolvePancodeDirs().state;
	const home = env.HOME || homedir();
	if (platform === "win32" || (platform === "linux" && isWsl(env, platform))) {
		const { defaultBackgroundDir } = await import("./background.js");
		const found = await windowsLoginShortcut(await defaultBackgroundDir(stateDir), want, options.runPs, env);
		return want && found.path === null
			? {
					...found,
					notice:
						"PanCode adds the sign-in entry once its Windows launcher is installed: run pancode gui background install.",
				}
			: found;
	}
	if (platform === "darwin")
		return fileEntry(
			join(home, "Library", "LaunchAgents", `${MACOS_AGENT_LABEL}.plist`),
			macosAgentIsOwn,
			async () => {
				const app = await macosAppStatus(join(stateDir, "gui/background")).catch(() => null);
				return app?.status === "installed" ? macosAgentText(app.appPath) : null;
			},
			want,
		);
	if (platform === "linux")
		return fileEntry(
			join(xdgBaseDir(env.XDG_CONFIG_HOME, join(home, ".config")), "autostart", `${launcherId}.desktop`),
			(text) => linuxEntryIsOwn(text, stateDir),
			async () => {
				const script = await linuxWindowLauncher(env);
				return script !== null ? linuxEntryText(script) : null;
			},
			want,
		);
	return { path: null, state: "absent" };
}

/** Reconciles `interface.windowStartState` and `interface.openAtLogin`; returns one sentence when the user should know. */
export async function syncWindowSettings(options: SyncOptions = {}): Promise<string | null> {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const stateDir = options.stateDir ?? resolvePancodeDirs().state;
	const settings = readUserWindowSettings(configDirFor(env));
	if (options.only !== "openAtLogin") {
		await syncStartMaximized(settings.windowStartState === "maximized", platform, env, stateDir);
	}
	if (options.only === "windowStartState") return null;
	const found = await loginEntry(settings.openAtLogin, options);
	if (found.notice) return found.notice;
	return found.path !== null && found.state === "other" ? leftAlone(found.path) : null;
}

/** Returns PanCode's verified sign-in entry for uninstall, or null when absent or unverified. */
export async function ownedLoginEntry(
	options: SyncOptions = {},
): Promise<{ path: string; remove: () => Promise<void> } | null> {
	const found = await loginEntry(undefined, options);
	if (found.path === null || found.state !== "own") return null;
	return { path: found.path, remove: () => loginEntry(false, options).then(() => undefined) };
}
