// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { readBoundedFileSync } from "../core/bounded-file.js";
import { missingBuildFiles, staleRunningBuilds } from "../core/running-build.js";
import { runCommandVector } from "../core/safe-exec.js";
import { packageManagerLaunch } from "../core/self-update.js";
import { shellQuote } from "../core/shell-quote.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import type { DoctorFinding } from "../domains/install/doctor.js";
import { inspectInstallation } from "../domains/install/install-method.js";
import { deriveWslMountRoot, resolvePantermLocation, resolveWindowsPantermLocation } from "../lib/panterm/config.js";
import { isPantermControlAvailable, resolveWslManifestPanterm } from "../lib/panterm/control.js";
import { inspectGuiBackground } from "./gui.js";

function pathPresent(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

const MAX_INSTALLATION_FILE_BYTES = 1_048_576;

function readStrictBytes(path: string): Buffer | null {
	try {
		return readBoundedFileSync(
			path,
			MAX_INSTALLATION_FILE_BYTES,
			() => true,
			() => new Error("Installation file is not a small regular file."),
		);
	} catch {
		return null;
	}
}

function readStrictText(path: string): string | null {
	return readStrictBytes(path)?.toString("utf8") ?? null;
}

function readText(path: string): string | null {
	try {
		return readStrictText(realpathSync(path));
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
	return readStrictText(appIdPath)?.trim() === `dev.pancode.PanCode.${entry}`;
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
		const shortcuts = hasLiveWslLauncher ? [] : ["PanCode.lnk"];
		for (const name of shortcuts) {
			const shortcut = join(programsDir, name);
			if (pathPresent(shortcut))
				warn(
					`orphaned Start Menu shortcut ${shortcut} has no matching background setup; remove it or reinstall with \`pancode gui background install\``,
				);
		}
		const orphanedEntries = listMatching(
			localGuiDir,
			(entry) => !isWslGuiLauncherDir(localGuiDir, entry) && !(hasLiveWslLauncher && entry === "menu-owner.json"),
		);
		if (orphanedEntries.length > 0)
			warn(
				`orphaned Windows launcher files in ${localGuiDir} (${orphanedEntries.join(", ")}) have no matching background setup; remove them or reinstall with \`pancode gui background install\``,
			);
	}
	return rows;
}

function windowsDriveToWsl(windowsPath: string, mountRoot = "/mnt"): string | null {
	const match = /^([A-Za-z]):\\(.*)$/u.exec(windowsPath.trim());
	if (!match?.[1]) return null;
	const root = mountRoot.replace(/\/+$/u, "");
	return `${root}/${match[1].toLowerCase()}/${(match[2] ?? "").replaceAll("\\", "/")}`;
}

function readMenuOwnerSummary(localAppDir: string | null, menuPath: unknown): string | null {
	if (localAppDir === null) return null;
	const raw = readStrictText(join(dirname(localAppDir), "menu-owner.json"));
	if (raw === null) return null;
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (
			parsed?.v !== 1 ||
			parsed.owner !== "pancode-gui-windows" ||
			typeof parsed.id !== "string" ||
			!/^[a-f0-9]{16}$/.test(parsed.id) ||
			(parsed.mode !== "wsl" && parsed.mode !== "win32") ||
			typeof parsed.menuSha256 !== "string" ||
			!/^[0-9a-f]{64}$/.test(parsed.menuSha256)
		) {
			return null;
		}
		const ownerMode = parsed.mode === "wsl" ? "WSL" : "native Windows";
		const selfId = basename(localAppDir);
		let verified = typeof menuPath !== "string";
		if (typeof menuPath === "string" && existsSync(menuPath)) {
			const menuBytes = readStrictBytes(menuPath);
			verified = menuBytes !== null && createHash("sha256").update(menuBytes).digest("hex") === parsed.menuSha256;
		}
		if (!verified) return `owner: ${ownerMode} (unverified)`;
		return parsed.id === selfId ? `owner: ${ownerMode}` : `owner: ${ownerMode} (other launcher)`;
	} catch {
		return null;
	}
}

function describePantermConfigTarget(configPath: string): string | null {
	const text = readStrictText(configPath);
	if (text === null) return null;
	if (/^\s*program\s*=\s*"wsl\.exe"/mu.test(text)) {
		const distro = /"-d",\s*"([^"]+)"/u.exec(text)?.[1];
		return distro ? `WSL2 (${distro})` : "WSL2";
	}
	return "native Windows PanCode";
}

function windowsLauncherDoctorFindings(
	stateDir: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): DoctorFinding[] {
	const manifestPath = join(stateDir, "gui/background/windows.json");
	const raw = readStrictText(manifestPath);
	if (raw === null) return [];
	let parsed: {
		owner?: unknown;
		mode?: unknown;
		menuPath?: unknown;
		target?: unknown;
		menuArgs?: unknown;
		distro?: unknown;
		appDirectory?: unknown;
		appLocalDirectory?: unknown;
		folders?: unknown;
		files?: unknown;
		jumpList?: unknown;
	};
	try {
		parsed = JSON.parse(raw) as typeof parsed;
	} catch {
		return [];
	}
	if (parsed.owner !== "pancode-gui-windows" || typeof parsed.target !== "string") return [];
	const mode = parsed.mode === "wsl" ? "wsl" : parsed.mode === "win32" ? "win32" : null;
	if (mode === null) return [];
	const target = parsed.target;
	const menuArgs = typeof parsed.menuArgs === "string" ? parsed.menuArgs : "";
	const targetBase = win32.basename(target).toLowerCase();
	const targetIsPantermExe = targetBase === "panterm.exe";
	const targetIsEmbeddedLauncher =
		(targetBase === "conhost.exe" || targetBase === "powershell.exe") && /\blaunch\.ps1(?:"|$|\s)/iu.test(menuArgs);
	const usesEmbeddedTerminal = targetIsPantermExe || targetIsEmbeddedLauncher;
	const mountRoot = mode === "wsl" ? deriveWslMountRoot(parsed.appDirectory, parsed.appLocalDirectory) : "/mnt";
	const localAppDir =
		typeof parsed.appLocalDirectory === "string"
			? parsed.appLocalDirectory
			: typeof parsed.appDirectory === "string"
				? mode === "wsl"
					? windowsDriveToWsl(parsed.appDirectory, mountRoot)
					: parsed.appDirectory
				: null;
	const ownerSummary = readMenuOwnerSummary(localAppDir, parsed.menuPath);
	const configTarget =
		usesEmbeddedTerminal && localAppDir !== null
			? describePantermConfigTarget(join(localAppDir, "panterm", "config.toml"))
			: null;
	const chosenTarget =
		configTarget ??
		(mode === "wsl"
			? `WSL2 (${typeof parsed.distro === "string" && parsed.distro ? parsed.distro : "default"})`
			: "native Windows");
	const localAppData =
		mode === "wsl" && Array.isArray(parsed.folders) && typeof parsed.folders[2] === "string"
			? parsed.folders[2]
			: env.LOCALAPPDATA;
	const foundPanterm =
		mode === "wsl"
			? resolveWindowsPantermLocation(env, localAppData, mountRoot)
			: resolvePantermLocation({ platform: "win32", env, ...(localAppData ? { localAppData } : {}) });
	const terminalSource = foundPanterm === null ? "not installed" : foundPanterm.source;
	const trackedFiles: Array<{ path: string; sha256: string }> = Array.isArray(parsed.files)
		? parsed.files.filter(
				(entry): entry is { path: string; sha256: string } =>
					entry !== null &&
					typeof entry === "object" &&
					typeof (entry as { path?: unknown }).path === "string" &&
					typeof (entry as { sha256?: unknown }).sha256 === "string" &&
					/^[0-9a-f]{64}$/u.test((entry as { sha256: string }).sha256),
			)
		: [];
	const verifyTracked = (filePath: string): { kind: "ok"; bytes: Buffer } | { kind: "missing" | "tampered" } => {
		if (!existsSync(filePath)) return { kind: "missing" };
		const rawBytes = readStrictBytes(filePath);
		if (rawBytes === null) return { kind: "tampered" };
		const recorded = trackedFiles.find((file) =>
			mode === "win32" ? file.path.toLowerCase() === filePath.toLowerCase() : file.path === filePath,
		);
		if (!recorded) return { kind: "tampered" };
		const actualSha = createHash("sha256").update(rawBytes).digest("hex");
		return actualSha === recorded.sha256 ? { kind: "ok", bytes: rawBytes } : { kind: "tampered" };
	};
	const jumpList =
		parsed.jumpList !== null &&
		typeof parsed.jumpList === "object" &&
		typeof (parsed.jumpList as { appId?: unknown }).appId === "string"
			? (parsed.jumpList as { appId: string; taskCount?: unknown; recentCount?: unknown })
			: null;
	let jumpListMissing = false;
	let jumpListTampered = false;
	let jumpListSummary: string | null = null;
	if (jumpList !== null && localAppDir !== null) {
		const specCheck = verifyTracked(join(localAppDir, "jump-list.json"));
		const identityCheck = verifyTracked(join(localAppDir, "identity.cs"));
		if (specCheck.kind === "missing" || identityCheck.kind === "missing") {
			jumpListMissing = true;
		} else if (specCheck.kind === "ok" && identityCheck.kind === "ok") {
			try {
				const payload = JSON.parse(specCheck.bytes.toString("utf8")) as {
					v?: unknown;
					owner?: unknown;
					appId?: unknown;
					tasks?: unknown;
					recent?: unknown;
				};
				const validAppId =
					jumpList.appId === "dev.pancode.PanCode" || /^dev\.pancode\.PanCode\.[a-f0-9]{16}$/u.test(jumpList.appId);
				if (
					validAppId &&
					payload.v === 1 &&
					payload.owner === "pancode-gui-windows" &&
					payload.appId === jumpList.appId &&
					Array.isArray(payload.tasks) &&
					Array.isArray(payload.recent) &&
					(typeof jumpList.taskCount !== "number" || payload.tasks.length === jumpList.taskCount) &&
					(typeof jumpList.recentCount !== "number" || payload.recent.length === jumpList.recentCount)
				) {
					const tasks = payload.tasks.length;
					const recent = payload.recent.length;
					jumpListSummary = `jump list: ${tasks} ${tasks === 1 ? "task" : "tasks"}${recent > 0 ? `, ${recent} recent` : ""}`;
				} else {
					jumpListTampered = true;
				}
			} catch {
				jumpListTampered = true;
			}
		} else {
			jumpListTampered = true;
		}
	}
	if (jumpList !== null && jumpListSummary === null) {
		const tasks = typeof jumpList.taskCount === "number" ? jumpList.taskCount : 2;
		const recent = typeof jumpList.recentCount === "number" ? jumpList.recentCount : 0;
		jumpListSummary = `jump list: ${tasks} ${tasks === 1 ? "task" : "tasks"}${recent > 0 ? `, ${recent} recent` : ""}`;
	}
	const launchScriptMissing =
		targetIsEmbeddedLauncher && localAppDir !== null && !existsSync(join(localAppDir, "launch.ps1"));
	const configMissing =
		usesEmbeddedTerminal && localAppDir !== null && !existsSync(join(localAppDir, "panterm", "config.toml"));
	const targetCheckPath = mode === "wsl" ? windowsDriveToWsl(target, mountRoot) : platform === "win32" ? target : null;
	const targetMissing = targetCheckPath !== null && !existsSync(targetCheckPath);
	const metaParts = (terminalPart: string) =>
		[ownerSummary, terminalPart, jumpListSummary].filter((part): part is string => part !== null).join("; ");
	if (targetMissing || launchScriptMissing || configMissing || jumpListMissing || jumpListTampered) {
		const problem = targetMissing
			? `PanCode.lnk recorded target (${chosenTarget}) no longer exists`
			: jumpListTampered && !launchScriptMissing && !configMissing && !jumpListMissing
				? `PanCode.lnk Jump List files (${chosenTarget}) do not match their recorded hash`
				: `PanCode.lnk launcher files (${chosenTarget}) are incomplete`;
		return [
			{
				ok: true,
				level: "warn",
				name: "Start Menu launcher",
				detail: `${problem} (${metaParts(`embedded terminal: ${terminalSource}`)}); run \`pancode doctor --fix\` or \`pancode gui background install\` to refresh`,
			},
		];
	}
	const terminalSummary = targetIsEmbeddedLauncher
		? foundPanterm === null
			? "embedded terminal: not installed; native console fallback"
			: `embedded terminal: ${terminalSource}`
		: targetIsPantermExe
			? `embedded terminal: ${terminalSource}`
			: `GUI; embedded terminal: ${terminalSource}`;
	return [
		{
			ok: true,
			level: "info",
			name: "Start Menu launcher",
			detail: `PanCode.lnk -> ${chosenTarget} (${metaParts(terminalSummary)})`,
		},
	];
}

function runnable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * WSL opens and focuses Windows PanTerm tabs by running its panterm.exe, which a drvfs `metadata` mount can hold at
 * 0644. Only the copy this home's launcher manifest names, under a PanCode install receipt, is checked or changed: an
 * isolated home never reaches the operator's own install, and doctor never probes Windows for one. Silent while it runs.
 */
function wslPantermControlFindings(fix: boolean, platform: NodeJS.Platform): DoctorFinding[] {
	if (platform !== "linux" || !(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP)) return [];
	const inWindow = isPantermControlAvailable(process.env);
	if (!inWindow && !fix) return [];
	const binary = resolveWslManifestPanterm(process.env).binary;
	if (binary === null || runnable(binary)) return [];
	const receipt = readStrictText(join(dirname(binary), "pancode-install.json"));
	try {
		const parsed = JSON.parse(receipt ?? "null") as { schema?: unknown; owner?: unknown; id?: unknown } | null;
		if (parsed?.schema !== 1 || parsed.owner !== "pancode" || parsed.id !== "panterm") return [];
	} catch {
		return [];
	}
	const name = "PanCode window control";
	const noexec: DoctorFinding = {
		ok: true,
		level: "warn",
		name,
		detail: `WSL cannot run ${binary} although it is executable, so its drive is likely mounted noexec; PanCode cannot open window tabs until its mount options allow programs`,
	};
	if (((statSync(binary, { throwIfNoEntry: false })?.mode ?? 0) & 0o111) !== 0) return inWindow ? [noexec] : [];
	if (!fix) {
		return [
			{
				ok: true,
				level: "warn",
				name,
				detail: `${binary} is not executable from WSL, so PanCode cannot open window tabs; run \`pancode doctor --fix\``,
			},
		];
	}
	try {
		chmodSync(binary, 0o755);
	} catch (error) {
		return [{ ok: false, name, detail: `${binary}: ${error instanceof Error ? error.message : String(error)}` }];
	}
	if (runnable(binary)) return [{ ok: true, name, detail: `made ${binary} executable from WSL`, repaired: true }];
	return inWindow ? [noexec] : [];
}

export async function installationFindings(fix: boolean): Promise<DoctorFinding[]> {
	const platform = process.platform;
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
	rows.push(...windowsLauncherDoctorFindings(stateDir, process.env, platform));
	rows.push(...guiOrphanFindings(stateDir, process.env, platform));
	rows.push(...wslPantermControlFindings(fix, platform));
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
