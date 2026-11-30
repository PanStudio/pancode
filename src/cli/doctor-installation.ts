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
	try {
		const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { entry?: unknown };
		return typeof parsed?.entry === "string" && existsSync(parsed.entry);
	} catch {
		return false;
	}
}

/**
 * Orphaned GUI background services or desktop launchers left on disk without a matching
 * verified background directory, checked across Linux, macOS and Windows without invoking
 * any host service manager.
 */
export function guiOrphanFindings(
	stateDir: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): DoctorFinding[] {
	const rows: DoctorFinding[] = [];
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
				let live = false;
				if (existsSync(file)) {
					try {
						const text = readFileSync(file, "utf8");
						const match = /"--persistent"\s+"([^"]+)"/.exec(text);
						live = match?.[1] !== undefined && existsSync(join(dirname(match[1]), "owner.json"));
					} catch {
						live = false;
					}
				}
				if (!live) {
					rows.push({
						ok: true,
						level: "warn",
						name: "GUI orphan",
						detail: `orphaned systemd unit ${file} has no matching background setup; disable and remove it with \`systemctl --user disable --now ${name}\``,
					});
				}
			}
		}
		const appsDir = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "applications");
		const desktopFile = join(appsDir, "dev.pancode.PanCode.desktop");
		const desktopManifest = join(appsDir, "dev.pancode.PanCode.desktop.owner.json");
		const hasDesktop = pathPresent(desktopFile);
		const hasDesktopManifest = pathPresent(desktopManifest);
		if (hasDesktop || hasDesktopManifest) {
			let orphaned = !hasDesktop || !hasDesktopManifest;
			if (!orphaned) {
				try {
					const parsed = JSON.parse(readFileSync(desktopManifest, "utf8")) as {
						launch?: { background?: unknown; entry?: unknown };
					};
					const bg = typeof parsed?.launch?.background === "string" ? parsed.launch.background : null;
					const entry = typeof parsed?.launch?.entry === "string" ? parsed.launch.entry : null;
					if ((bg !== null && !existsSync(join(bg, "owner.json"))) || (entry !== null && !existsSync(entry)))
						orphaned = true;
				} catch {
					orphaned = true;
				}
			}
			if (orphaned) {
				rows.push({
					ok: true,
					level: "warn",
					name: "GUI orphan",
					detail: `orphaned desktop launcher in ${appsDir} has no matching installation or background setup; remove it with \`pancode gui launcher uninstall\``,
				});
			}
		}
	} else if (platform === "darwin") {
		const expectedPlist = `dev.pancode.gui.${expectedHash}.plist`;
		const agentsDir = join(home, "Library", "LaunchAgents");
		for (const name of listMatching(agentsDir, (entry) => /^dev\.pancode\.gui\.[a-f0-9]{12}\.plist$/.test(entry))) {
			if (hasBackground && name === expectedPlist) continue;
			const file = join(agentsDir, name);
			let live = false;
			try {
				const text = readFileSync(file, "utf8");
				const match = /<string>([^<]+\/server\.json)<\/string>/.exec(text);
				live = match?.[1] !== undefined && existsSync(join(dirname(unescapeXml(match[1])), "owner.json"));
			} catch {
				live = false;
			}
			if (!live) {
				const label = name.slice(0, -".plist".length);
				rows.push({
					ok: true,
					level: "warn",
					name: "GUI orphan",
					detail: `orphaned LaunchAgent plist ${file} has no matching background setup; unload and remove it with \`launchctl bootout gui/$(id -u)/${label} && rm ${shellQuote(file)}\``,
				});
			}
		}
		const appPath = join(home, "Applications", "PanCode.app");
		if (pathPresent(appPath)) {
			let live = macosManifestLive(join(bgDir, "macos-app.json"));
			if (!live) {
				try {
					const script = readFileSync(join(appPath, "Contents", "MacOS", "PanCode"), "utf8");
					const match = /'--directory'\s+'((?:[^']|'\\'')+)'/.exec(script);
					const customDir = match?.[1]?.replaceAll("'\\''", "'");
					live = customDir !== undefined && macosManifestLive(join(customDir, "macos-app.json"));
				} catch {
					live = false;
				}
			}
			if (!live) {
				rows.push({
					ok: true,
					level: "warn",
					name: "GUI orphan",
					detail: `orphaned macOS application ${appPath} has no matching ownership manifest; remove it or reinstall with \`pancode gui background install\``,
				});
			}
		}
	} else if (platform === "win32") {
		const hasWinBackground = hasBackground && existsSync(join(bgDir, "windows.json"));
		const shortcut = join(
			env.APPDATA || join(home, "AppData", "Roaming"),
			"Microsoft",
			"Windows",
			"Start Menu",
			"Programs",
			"PanCode.lnk",
		);
		if (pathPresent(shortcut) && !hasWinBackground) {
			rows.push({
				ok: true,
				level: "warn",
				name: "GUI orphan",
				detail: `orphaned Start Menu shortcut ${shortcut} has no matching background setup; remove it or reinstall with \`pancode gui background install\``,
			});
		}
		const localGuiDir = join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "pancode", "gui");
		if (listMatching(localGuiDir, () => true).length > 0 && !hasWinBackground) {
			rows.push({
				ok: true,
				level: "warn",
				name: "GUI orphan",
				detail: `orphaned Windows launcher files in ${localGuiDir} have no matching background setup; remove them or reinstall with \`pancode gui background install\``,
			});
		}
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
