// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { missingBuildFiles, staleRunningBuilds } from "../core/running-build.js";
import { runCommandVector } from "../core/safe-exec.js";
import { packageManagerLaunch } from "../core/self-update.js";
import { shellQuote } from "../core/shell-quote.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import type { DoctorFinding } from "../domains/install/doctor.js";
import { inspectInstallation } from "../domains/install/install-method.js";
import { inspectGuiBackground } from "./gui.js";

function pathPresent(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

function readText(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

function listMatching(dir: string, match: (name: string) => boolean): string[] {
	try {
		return readdirSync(dir).filter(match).sort();
	} catch {
		return [];
	}
}

const unescapeXml = (value: string) =>
	value.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&");

function macosManifestLive(manifestPath: string): boolean {
	const text = readText(manifestPath);
	if (text === null) return false;
	try {
		const parsed = JSON.parse(text) as { entry?: unknown };
		return typeof parsed?.entry === "string" && existsSync(parsed.entry);
	} catch {
		return false;
	}
}

function isRegularFile(path: string, maxBytes?: number): boolean {
	try {
		const info = lstatSync(path);
		return info.isFile() && (maxBytes === undefined || info.size <= maxBytes);
	} catch {
		return false;
	}
}

/**
 * WSL's Windows-side GUI launcher shares `%LOCALAPPDATA%\pancode\gui\<16-hex>` with native Windows,
 * while its ownership manifest (`windows.json`) lives inside WSL's state root. Native Windows writes
 * only `pancode-*.ico` there; `app-id` (`dev.pancode.PanCode.<16-hex>`) and `open.ps1` mark a WSL entry.
 */
function isWslGuiLauncherDir(localGuiDir: string, entry: string): boolean {
	if (!/^[a-f0-9]{16}$/.test(entry)) return false;
	const dir = join(localGuiDir, entry);
	try {
		if (!lstatSync(dir).isDirectory()) return false;
	} catch {
		return false;
	}
	const appIdPath = join(dir, "app-id");
	if (!isRegularFile(appIdPath, 256) || !isRegularFile(join(dir, "open.ps1"))) return false;
	return readText(appIdPath)?.trim() === `dev.pancode.PanCode.${entry}`;
}

function serviceOwnerLive(file: string, pattern: RegExp, decode?: (value: string) => string): boolean {
	const match = pattern.exec(readText(file) ?? "")?.[1];
	return match !== undefined && existsSync(join(dirname(decode ? decode(match) : match), "owner.json"));
}

/**
 * Orphaned GUI background services or desktop launchers left on disk without a matching
 * verified background directory, checked across Linux, macOS and Windows without invoking
 * any host service manager.
 */
function guiOrphanFindings(
	stateDir: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): DoctorFinding[] {
	const rows: DoctorFinding[] = [];
	const warn = (detail: string) => rows.push({ ok: true, level: "warn", name: "GUI orphan", detail });
	const bgDir = join(stateDir, "gui/background");
	const hasBackground = existsSync(join(bgDir, "owner.json"));
	const expectedHash = createHash("sha256").update(bgDir).digest("hex").slice(0, 12);
	const home = env.HOME || env.USERPROFILE || homedir();

	if (platform === "linux") {
		const expectedUnit = `pancode-gui-${expectedHash}.service`;
		const systemdDir = join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user");
		const seenUnits = new Set<string>();
		for (const dir of [systemdDir, join(systemdDir, "default.target.wants")]) {
			for (const name of listMatching(dir, (entry) => /^pancode-gui-[a-f0-9]{12}\.service$/.test(entry))) {
				if (seenUnits.has(name) || (hasBackground && name === expectedUnit)) continue;
				seenUnits.add(name);
				const file = join(dir, name);
				if (!serviceOwnerLive(file, /"--persistent"\s+"([^"]+)"/))
					warn(
						`orphaned systemd unit ${file} has no matching background setup; disable and remove it with \`systemctl --user disable --now ${name}\``,
					);
			}
		}
		const appsDir = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "applications");
		const hasDesktop = pathPresent(join(appsDir, "dev.pancode.PanCode.desktop"));
		const manifestPath = join(appsDir, "dev.pancode.PanCode.desktop.owner.json");
		const hasManifest = pathPresent(manifestPath);
		if (hasDesktop || hasManifest) {
			let live = false;
			if (hasDesktop && hasManifest) {
				try {
					const parsed = JSON.parse(readText(manifestPath) ?? "") as {
						launch?: { background?: unknown; entry?: unknown };
					};
					const bg = typeof parsed?.launch?.background === "string" ? parsed.launch.background : null;
					const entry = typeof parsed?.launch?.entry === "string" ? parsed.launch.entry : null;
					live = (bg === null || existsSync(join(bg, "owner.json"))) && (entry === null || existsSync(entry));
				} catch {
					live = false;
				}
			}
			if (!live)
				warn(
					`orphaned desktop launcher in ${appsDir} has no matching installation or background setup; remove it with \`pancode gui launcher uninstall\``,
				);
		}
	} else if (platform === "darwin") {
		const expectedPlist = `dev.pancode.gui.${expectedHash}.plist`;
		const agentsDir = join(home, "Library", "LaunchAgents");
		for (const name of listMatching(agentsDir, (entry) => /^dev\.pancode\.gui\.[a-f0-9]{12}\.plist$/.test(entry))) {
			if (hasBackground && name === expectedPlist) continue;
			const file = join(agentsDir, name);
			if (!serviceOwnerLive(file, /<string>([^<]+\/server\.json)<\/string>/, unescapeXml))
				warn(
					`orphaned LaunchAgent plist ${file} has no matching background setup; unload and remove it with \`launchctl bootout gui/$(id -u)/${name.slice(0, -".plist".length)} && rm ${shellQuote(file)}\``,
				);
		}
		const appPath = join(home, "Applications", "PanCode.app");
		if (pathPresent(appPath)) {
			const customDir = /'--directory'\s+'((?:[^']|'\\'')+)'/
				.exec(readText(join(appPath, "Contents", "MacOS", "PanCode")) ?? "")?.[1]
				?.replaceAll("'\\''", "'");
			const live =
				macosManifestLive(join(bgDir, "macos-app.json")) ||
				(customDir !== undefined && macosManifestLive(join(customDir, "macos-app.json")));
			if (!live)
				warn(
					`orphaned macOS application ${appPath} has no matching ownership manifest; remove it or reinstall with \`pancode gui background install\``,
				);
		}
	} else if (platform === "win32" && !(hasBackground && existsSync(join(bgDir, "windows.json")))) {
		const localGuiDir = join(env.LOCALAPPDATA || join(home, "AppData/Local"), "pancode/gui");
		const hasLiveWslLauncher = listMatching(localGuiDir, (entry) => isWslGuiLauncherDir(localGuiDir, entry)).length > 0;
		const programsDir = join(env.APPDATA || join(home, "AppData/Roaming"), "Microsoft/Windows/Start Menu/Programs");
		const shortcuts = [...(hasLiveWslLauncher ? [] : ["PanCode.lnk"]), "PanCode (Windows).lnk"];
		for (const name of shortcuts) {
			const shortcut = join(programsDir, name);
			if (pathPresent(shortcut))
				warn(
					`orphaned Start Menu shortcut ${shortcut} has no matching background setup; remove it or reinstall with \`pancode gui background install\``,
				);
		}
		const orphanedEntries = listMatching(localGuiDir, (entry) => !isWslGuiLauncherDir(localGuiDir, entry));
		if (orphanedEntries.length > 0)
			warn(
				`orphaned Windows launcher files in ${localGuiDir} (${orphanedEntries.join(", ")}) have no matching background setup; remove them or reinstall with \`pancode gui background install\``,
			);
	}
	return rows;
}

export async function installationFindings(fix: boolean): Promise<DoctorFinding[]> {
	const installation = inspectInstallation();
	const stateDir = resolvePancodeDirs().state;
	const rows: DoctorFinding[] = [];
	if (existsSync(join(stateDir, "gui/background"))) {
		try {
			rows.push(...(await inspectGuiBackground(fix)));
		} catch (error) {
			rows.push({
				ok: false,
				name: "GUI background",
				detail: `${error instanceof Error ? error.message : String(error)}; run \`pancode gui background status\``,
			});
		}
	}
	rows.push(...guiOrphanFindings(stateDir));
	// Old release packages have no completion record; source checkouts can always rebuild one.
	if (installation.kind === "source" || existsSync(join(installation.root, "dist/build.json"))) {
		let missing = missingBuildFiles(installation.root);
		const command =
			installation.kind === "source" ? `pnpm --dir ${shellQuote(installation.root)} run build` : "pancode upgrade";
		let repair = "";
		let rebuildFailed = false;
		let rebuilt = false;
		if (fix && missing.length && installation.kind === "source") {
			try {
				const build = packageManagerLaunch("pnpm", ["run", "build"]);
				const result = await runCommandVector(build.file, build.args, {
					cwd: installation.root,
					workspaceRoot: installation.root,
					timeoutMs: 300_000,
					maxOutputBytes: 16_384,
				});
				missing = missingBuildFiles(installation.root);
				rebuildFailed = result.exitCode !== 0;
				rebuilt = !rebuildFailed;
				repair = rebuildFailed ? "rebuild failed. " : "rebuilt; restart existing PanCode sessions. ";
			} catch (error) {
				rebuildFailed = true;
				repair = `rebuild failed: ${error instanceof Error ? error.message : String(error)}. `;
			}
		}
		rows.push({
			ok: missing.length === 0 && !rebuildFailed,
			name: "installation files",
			detail: `${repair}${missing.length ? `missing ${missing.slice(0, 8).join(", ")}` : "build outputs present"}${missing.length || rebuildFailed ? `; run \`${command}\` (\`pancode doctor --fix\` rebuilds a checkout)` : ""}`,
			...(rebuilt ? { repaired: true } : {}),
		});
	}
	for (const process of staleRunningBuilds()) {
		const command = process.surface === "gui" ? "pancode gui background restart --if-idle" : "pancode";
		rows.push({
			ok: true,
			level: "warn",
			name: `running ${process.surface} ${process.pid}`,
			detail: `loaded build ${process.build} at ${process.root} is no longer the activated build; finish active work and restart this process; run \`${command}\``,
		});
	}

	return rows;
}
