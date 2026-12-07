// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rename,
	rm,
	rmdir,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	findPanterm,
	makeDirectory,
	pantermConfigDir,
	pantermShell,
	readInstallerRecord,
	resolvePackageRoot,
	writePantermConfig,
} from "../pancode/http-shims.js";
import { type LaunchPaths, launcherId } from "./desktop-entry.js";
import { missing, readBoundedFile, sha256Hex } from "./fs-util.js";

export const MACOS_APP_NAME = "PanCode.app";
const MACOS_PANTERM_EXEC_REL = join("PanTerm.app", "Contents", "MacOS", "panterm");
const MACOS_APP_MANIFEST = "macos-app.json";
const MACOS_APP_OWNER = "pancode-gui-macos";
const MACOS_SUBDIRS = ["Contents", "Contents/MacOS", "Contents/Resources"] as const;
const MACOS_OWNED_FILES = ["Contents/Info.plist", "Contents/Resources/PanCode.icns", "Contents/MacOS/PanCode"] as const;
type MacosOwnedPath = (typeof MACOS_OWNED_FILES)[number];

type OwnedFile = { path: MacosOwnedPath; sha256: string };
type MacosAppManifest = {
	v: 1;
	owner: typeof MACOS_APP_OWNER;
	appPath: string;
	entry: string;
	files: OwnedFile[];
};

type MacosAppStatus =
	| { status: "unsupported"; appPath: string; manifest: string }
	| { status: "absent"; appPath: string; manifest: string; entry?: string }
	| { status: "installed"; appPath: string; manifest: string; entry: string }
	| { status: "conflict"; appPath: string; manifest: string; entry?: string };

const MACOS_INFO_PLIST = Buffer.from(
	`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleDisplayName</key>
	<string>PanCode</string>
	<key>CFBundleExecutable</key>
	<string>PanCode</string>
	<key>CFBundleIconFile</key>
	<string>PanCode.icns</string>
	<key>CFBundleIdentifier</key>
	<string>${launcherId}</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>PanCode</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>LSUIElement</key>
	<false/>
	<key>NSHighResolutionCapable</key>
	<true/>
</dict>
</plist>
`,
	"utf8",
);

export function defaultMacosApplicationsDir(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.HOME || homedir(), "Applications");
}

async function isExecutableFile(filePath: string): Promise<boolean> {
	try {
		const info = await stat(filePath);
		return info.isFile() && (info.mode & 0o111) !== 0;
	} catch {
		return false;
	}
}

/**
 * Locate PanTerm's executable on macOS: checks `<applicationsDir>/PanTerm.app` (the `~/Applications/PanTerm.app`
 * install-location contract), then `~/Applications/PanTerm.app` when installing to another prefix, then
 * `/Applications/PanTerm.app` for the default Applications directory, then PATH/vendored via `findPanterm()`.
 */
export async function findMacosPanterm(
	applicationsDir: string = defaultMacosApplicationsDir(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
	const defaultApps = defaultMacosApplicationsDir(env);
	const candidates = [
		join(applicationsDir, MACOS_PANTERM_EXEC_REL),
		...(applicationsDir !== defaultApps ? [join(defaultApps, MACOS_PANTERM_EXEC_REL)] : []),
		...(applicationsDir === defaultApps ? [join("/Applications", MACOS_PANTERM_EXEC_REL)] : []),
	];
	for (const candidate of candidates) {
		if (await isExecutableFile(candidate)) return candidate;
	}
	return process.platform === "darwin" ? findPanterm() : null;
}

async function resolveMacosTerminalCommand(
	launch: LaunchPaths,
	stableLauncher: string | null,
): Promise<string[] | null> {
	if (stableLauncher !== null) return [stableLauncher];
	const cli = join(resolvePackageRoot(), "dist/cli/index.js");
	const built = await stat(cli).then(
		(info) => info.isFile(),
		() => false,
	);
	return built ? [launch.node, cli] : null;
}

/** Single-quoted POSIX shell word; control characters are refused rather than interpolated. */
function posixShellQuote(value: string): string {
	if ([...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
		throw new Error("Launcher paths cannot contain control characters.");
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The launcher an installer-managed install keeps on PATH. It resolves the current version on every
 * launch, whereas a versioned server entry goes stale at the next upgrade.
 */
export async function resolveStableLauncher(entry: string): Promise<string | null> {
	const root = /^(.+)\/versions\/[^/]+\/lib\/node_modules\/pancode\/dist\/gui\/server\.js$/.exec(
		entry.replaceAll("\\", "/"),
	)?.[1];
	if (!root) return null;
	const record = readInstallerRecord(entry.slice(0, root.length));
	if (!record?.launcher || !isAbsolute(record.launcher)) return null;
	try {
		return (await stat(record.launcher)).isFile() ? record.launcher : null;
	} catch {
		return null;
	}
}

/**
 * Thin launcher executable inside PanCode.app. Does not forward "$@" because macOS passes a
 * -psn_* argument when launched from Finder.
 *
 * Opens PanTerm.app running PanCode when PanTerm and its configuration are present; otherwise opens
 * Terminal.app running PanCode (or execs PanCode directly when already attached to a TTY), so removing
 * PanTerm.app later never leaves a broken Finder/Spotlight entry.
 */
function macosLauncherScript(
	launch: LaunchPaths,
	stableLauncher: string | null,
	options: {
		applicationsDir: string;
		terminalCommand: string[] | null;
		pantermConfig: string;
		includeSystemApplications: boolean;
	},
): string {
	if (!Object.values(launch).every(isAbsolute)) throw new Error("Launcher paths must be absolute.");
	if (stableLauncher !== null && !isAbsolute(stableLauncher)) throw new Error("Stable launcher path must be absolute.");
	if (!isAbsolute(options.applicationsDir)) throw new Error("Applications directory must be absolute.");
	if (!isAbsolute(options.pantermConfig)) throw new Error("PanTerm config directory must be absolute.");
	if (options.terminalCommand !== null && options.terminalCommand.length > 0) {
		const [program] = options.terminalCommand;
		if (!program || !isAbsolute(program)) throw new Error("Terminal command must start with an absolute path.");
		const appPanterm = join(options.applicationsDir, MACOS_PANTERM_EXEC_REL);
		const staticCandidates = [...new Set([...(launch.panterm ? [launch.panterm] : []), appPanterm])];
		const candidateWords = [
			...staticCandidates.map(posixShellQuote),
			`\${HOME:+"$HOME/Applications/PanTerm.app/Contents/MacOS/panterm"}`,
			...(options.includeSystemApplications ? [posixShellQuote(join("/Applications", MACOS_PANTERM_EXEC_REL))] : []),
		];
		const configDirQuoted = posixShellQuote(options.pantermConfig);
		const configFileQuoted = posixShellQuote(join(options.pantermConfig, "config.toml"));
		const terminalExec = options.terminalCommand.map(posixShellQuote).join(" ");
		return [
			"#!/bin/sh",
			`cd "\${HOME:-/}" 2>/dev/null || true`,
			'panterm=""',
			`for candidate in ${candidateWords.join(" ")}; do`,
			'\tif [ -n "$candidate" ] && [ -x "$candidate" ] && [ ! -d "$candidate" ]; then',
			'\t\tpanterm="$candidate"',
			"\t\tbreak",
			"\tfi",
			"done",
			'if [ -z "$panterm" ]; then',
			'\tpanterm="$(command -v panterm 2>/dev/null || true)"',
			'\t[ -n "$panterm" ] && [ -x "$panterm" ] && [ ! -d "$panterm" ] || panterm=""',
			"fi",
			`if [ -n "$panterm" ] && [ -f ${configFileQuoted} ]; then`,
			`\texec "$panterm" '--config-dir' ${configDirQuoted}`,
			"fi",
			"if [ -t 0 ] && [ -t 1 ]; then",
			`\texec ${terminalExec}`,
			"fi",
			`tmp_root="\${TMPDIR:-/tmp}"`,
			`tmp_root="\${tmp_root%/}"`,
			`tmp_dir="$(mktemp -d "\${tmp_root:-/tmp}/pancode-terminal.XXXXXX")" || exit 1`,
			'cmd_file="$tmp_dir/PanCode.command"',
			"cat >\"$cmd_file\" <<'PANCODE_TERMINAL_EOF'",
			"#!/bin/sh",
			'rm -f "$0"',
			'rmdir "$(dirname "$0")" 2>/dev/null || true',
			`cd "\${HOME:-/}" 2>/dev/null || true`,
			`exec ${terminalExec}`,
			"PANCODE_TERMINAL_EOF",
			'chmod 700 "$cmd_file" || { rm -rf "$tmp_dir"; exit 1; }',
			"open_bin=\"$(command -v open 2>/dev/null || printf '%s' /usr/bin/open)\"",
			'if ! "$open_bin" -a Terminal "$cmd_file"; then',
			'\trm -rf "$tmp_dir"',
			"\texit 1",
			"fi",
			"",
		].join("\n");
	}
	const argv =
		launch.panterm !== undefined && launch.pantermConfig !== undefined
			? [launch.panterm, "--config-dir", launch.pantermConfig]
			: stableLauncher !== null
				? launch.background
					? [stableLauncher, "gui", "background", "open", "--directory", launch.background]
					: [stableLauncher, "gui", "--open"]
				: [
						launch.node,
						...(launch.loader ? ["--import", launch.loader] : []),
						launch.entry,
						...(launch.background
							? ["background", "open", "--directory", launch.background]
							: ["--open", "--idle-exit", "60000"]),
					];
	return `#!/bin/sh\nexec ${argv.map(posixShellQuote).join(" ")}\n`;
}

async function existsLstat(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (missing(error)) return false;
		throw error;
	}
}

async function publishFile(path: string, data: Buffer | string, mode: number): Promise<void> {
	const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
	try {
		await writeFile(temp, data, { flag: "wx", mode });
		await chmod(temp, mode);
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

async function readManifest(manifestDir: string): Promise<MacosAppManifest | null> {
	const file = join(manifestDir, MACOS_APP_MANIFEST);
	let data: Buffer;
	try {
		data = await readBoundedFile(
			file,
			16_384,
			(info) =>
				info.nlink === 1 &&
				(process.platform === "win32" || (info.mode & 0o077) === 0) &&
				(!process.getuid || info.uid === process.getuid()),
			() => new Error(`macOS app manifest at ${file} must be a private regular file owned by this user.`),
		);
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
	try {
		const value = JSON.parse(data.toString("utf8")) as Partial<MacosAppManifest>;
		const files = value?.files;
		if (
			value?.v === 1 &&
			value.owner === MACOS_APP_OWNER &&
			typeof value.appPath === "string" &&
			isAbsolute(value.appPath) &&
			basename(value.appPath) === MACOS_APP_NAME &&
			typeof value.entry === "string" &&
			isAbsolute(value.entry) &&
			Array.isArray(files) &&
			files.length === MACOS_OWNED_FILES.length &&
			MACOS_OWNED_FILES.every((expected) =>
				files.some(
					(item) => item?.path === expected && typeof item.sha256 === "string" && /^[0-9a-f]{64}$/.test(item.sha256),
				),
			)
		)
			return value as MacosAppManifest;
	} catch {
		/* A malformed manifest never grants ownership. */
	}
	throw new Error(`macOS app manifest at ${file} is invalid; ownership could not be verified. No files were changed.`);
}

async function inspectApp(manifest: MacosAppManifest): Promise<"intact" | "missing" | "conflict"> {
	try {
		if (!(await lstat(manifest.appPath)).isDirectory()) return "conflict";
	} catch (error) {
		return missing(error) ? "missing" : "conflict";
	}
	for (const subdir of MACOS_SUBDIRS) {
		try {
			if (!(await lstat(join(manifest.appPath, subdir))).isDirectory()) return "conflict";
		} catch {
			return "conflict";
		}
	}
	for (const file of manifest.files) {
		try {
			const bytes = await readBoundedFile(
				join(manifest.appPath, file.path),
				2_097_152,
				(info) => info.nlink === 1 && (!process.getuid || info.uid === process.getuid()),
				() => new Error("Unsafe macOS app file."),
			);
			if (sha256Hex(bytes) !== file.sha256) return "conflict";
		} catch {
			return "conflict";
		}
	}
	return "intact";
}

async function assertApplicationsDir(applicationsDir: string): Promise<void> {
	if (!isAbsolute(applicationsDir)) throw new Error("--prefix must be an absolute Applications directory.");
	try {
		if (!(await lstat(applicationsDir)).isDirectory())
			throw new Error("Applications path must be a directory, not a symlink.");
	} catch (error) {
		if (!missing(error)) throw error;
	}
}

export async function macosAppStatus(
	manifestDir: string,
	applicationsDir: string | null = defaultMacosApplicationsDir(),
	platform: NodeJS.Platform = process.platform,
): Promise<MacosAppStatus> {
	const manifestPath = join(manifestDir, MACOS_APP_MANIFEST);
	const manifest = await readManifest(manifestDir);
	if (manifest === null) {
		if (applicationsDir === null) return { status: "absent", appPath: "", manifest: manifestPath };
		const appPath = join(applicationsDir, MACOS_APP_NAME);
		if (platform !== "darwin") return { status: "unsupported", appPath, manifest: manifestPath };
		await assertApplicationsDir(applicationsDir);
		return { status: (await existsLstat(appPath)) ? "conflict" : "absent", appPath, manifest: manifestPath };
	}
	const state = await inspectApp(manifest);
	const status = state === "intact" ? "installed" : state === "missing" ? "absent" : "conflict";
	return { status, appPath: manifest.appPath, manifest: manifestPath, entry: manifest.entry };
}

function pngOfSize(bytes: Buffer, expected: number): boolean {
	return (
		bytes.length >= 24 &&
		bytes.toString("latin1", 1, 4) === "PNG" &&
		bytes.readUInt32BE(16) === expected &&
		bytes.readUInt32BE(20) === expected
	);
}

function icnsChunk(type: string, payload: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.write(type, 0, 4, "ascii");
	header.writeUInt32BE(8 + payload.length, 4);
	return Buffer.concat([header, payload]);
}

/** Builds PanCode.icns from the prebuilt brand PNGs shipped with the GUI client bundle. */
async function buildMacosAppIcon(iconHint?: string): Promise<Buffer> {
	const dirs = [
		...(iconHint ? [dirname(iconHint)] : []),
		join(resolvePackageRoot(), "dist/gui/client"),
		join(resolvePackageRoot(), "apps/pancode-gui/client/public"),
		fileURLToPath(new URL("../../client/public", import.meta.url)),
	];
	for (const dir of new Set(dirs)) {
		const png512 = await readFile(join(dir, "icon-512.png")).catch(() => null);
		if (!png512 || !pngOfSize(png512, 512)) continue;
		const png32 = await readFile(join(dir, "favicon.png")).catch(() => null);
		const chunks = [
			...(png32 && pngOfSize(png32, 32) ? [icnsChunk("icp5", png32), icnsChunk("ic11", png32)] : []),
			icnsChunk("ic09", png512),
			icnsChunk("ic14", png512),
		];
		return icnsChunk("icns", Buffer.concat(chunks));
	}
	throw new Error("Prebuilt PanCode 512x512 icon asset is missing from the package.");
}

export async function installMacosApp(
	manifestDir: string,
	applicationsDir: string,
	paths: LaunchPaths,
	platform: NodeJS.Platform = process.platform,
	/** Writes files the app's launcher names (PanCode's PanTerm configuration) once no other app is in the way. */
	publishTargets?: () => void,
): Promise<MacosAppStatus> {
	const manifestPath = join(manifestDir, MACOS_APP_MANIFEST);
	const appPath = join(applicationsDir, MACOS_APP_NAME);
	if (platform !== "darwin") return { status: "unsupported", appPath, manifest: manifestPath };
	if (!isAbsolute(manifestDir)) throw new Error("The background directory must be absolute.");
	await assertApplicationsDir(applicationsDir);
	const discoveredPanterm = paths.panterm !== undefined ? paths.panterm : await findMacosPanterm(applicationsDir);
	const resolvedPanterm = discoveredPanterm ? await realpath(discoveredPanterm) : undefined;
	const pantermConfig = paths.pantermConfig ?? pantermConfigDir();
	const resolved: LaunchPaths = {
		node: await realpath(paths.node),
		...(paths.loader ? { loader: await realpath(paths.loader) } : {}),
		...(paths.icon ? { icon: await realpath(paths.icon) } : {}),
		entry: await realpath(paths.entry),
		...(paths.background ? { background: await realpath(paths.background) } : {}),
		...(resolvedPanterm !== undefined ? { panterm: resolvedPanterm, pantermConfig } : {}),
	};
	const stableLauncher = await resolveStableLauncher(resolved.entry);
	const terminalCommand = await resolveMacosTerminalCommand(resolved, stableLauncher);
	const publish =
		publishTargets ??
		(resolvedPanterm !== undefined && terminalCommand !== null
			? () => writePantermConfig(pantermConfig, pantermShell({ kind: "host", command: terminalCommand }))
			: undefined);
	const desired: Record<MacosOwnedPath, { data: Buffer; mode: number }> = {
		"Contents/Info.plist": { data: MACOS_INFO_PLIST, mode: 0o644 },
		"Contents/Resources/PanCode.icns": { data: await buildMacosAppIcon(resolved.icon), mode: 0o644 },
		"Contents/MacOS/PanCode": {
			data: Buffer.from(
				macosLauncherScript(resolved, stableLauncher, {
					applicationsDir,
					terminalCommand,
					pantermConfig,
					includeSystemApplications: applicationsDir === defaultMacosApplicationsDir(),
				}),
				"utf8",
			),
			mode: 0o755,
		},
	};
	const files: OwnedFile[] = MACOS_OWNED_FILES.map((path) => ({ path, sha256: sha256Hex(desired[path].data) }));
	const record: MacosAppManifest = { v: 1, owner: MACOS_APP_OWNER, appPath, entry: resolved.entry, files };
	const existing = await readManifest(manifestDir);
	if (existing !== null) {
		const state = await inspectApp(existing);
		if (state === "conflict")
			throw new Error(
				`The PanCode application at ${existing.appPath} was modified or cannot be verified as PanCode's, so it was left in place. Move it aside, then run this command again.`,
			);
		if (state === "intact") {
			if (existing.appPath !== appPath)
				throw new Error(
					`PanCode.app is already installed at ${existing.appPath}. Uninstall it before moving it to ${appPath}.`,
				);
			publish?.();
			const prevHashes = new Map(existing.files.map((item) => [item.path, item.sha256]));
			if (existing.entry === record.entry && files.every((file) => prevHashes.get(file.path) === file.sha256))
				return { status: "installed", appPath, manifest: manifestPath, entry: record.entry };
			for (const file of files)
				if (prevHashes.get(file.path) !== file.sha256)
					await publishFile(join(appPath, file.path), desired[file.path].data, desired[file.path].mode);
			await publishFile(manifestPath, `${JSON.stringify(record, null, 2)}\n`, 0o600);
			return { status: "installed", appPath, manifest: manifestPath, entry: record.entry };
		}
	} else if (await existsLstat(appPath)) {
		throw new Error(
			`An application at ${appPath} already exists and is not verified as PanCode's, so it was left in place. Move it aside, then run this command again.`,
		);
	}
	publish?.();
	await makeDirectory(applicationsDir);
	await makeDirectory(manifestDir, 0o700);
	const staging = await mkdtemp(join(applicationsDir, ".PanCode.app-"));
	let moved = false;
	try {
		await chmod(staging, 0o755);
		for (const subdir of MACOS_SUBDIRS) await mkdir(join(staging, subdir), { mode: 0o755 });
		for (const rel of MACOS_OWNED_FILES) {
			const target = join(staging, rel);
			await writeFile(target, desired[rel].data, { flag: "wx", mode: desired[rel].mode });
			await chmod(target, desired[rel].mode);
		}
		await rename(staging, appPath);
		moved = true;
	} finally {
		if (!moved) await rm(staging, { recursive: true, force: true });
	}
	try {
		await publishFile(manifestPath, `${JSON.stringify(record, null, 2)}\n`, 0o600);
	} catch (error) {
		await removeOwnedBundle(appPath);
		throw error;
	}
	return { status: "installed", appPath, manifest: manifestPath, entry: record.entry };
}

async function removeOwnedBundle(appPath: string): Promise<void> {
	for (const rel of MACOS_OWNED_FILES) {
		await unlink(join(appPath, rel)).catch((error: NodeJS.ErrnoException) => {
			if (!missing(error)) throw error;
		});
	}
	for (const dir of [...[...MACOS_SUBDIRS].reverse().map((subdir) => join(appPath, subdir)), appPath]) {
		await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
			if (!missing(error) && error.code !== "ENOTEMPTY") throw error;
		});
	}
}

/** Checked before an uninstall mutates anything, so a modified .app stops the whole removal. */
export async function assertMacosAppRemovable(manifestDir: string): Promise<string | null> {
	const manifest = await readManifest(manifestDir);
	if (manifest === null) return null;
	const state = await inspectApp(manifest);
	if (state === "conflict")
		throw new Error(
			`The PanCode application at ${manifest.appPath} was modified; ownership could not be verified, so it was not removed.`,
		);
	return state === "intact" ? manifest.appPath : null;
}

export async function uninstallMacosApp(manifestDir: string): Promise<"absent"> {
	const appPath = await assertMacosAppRemovable(manifestDir);
	if (appPath !== null) await removeOwnedBundle(appPath);
	await unlink(join(manifestDir, MACOS_APP_MANIFEST)).catch((error: NodeJS.ErrnoException) => {
		if (!missing(error)) throw error;
	});
	return "absent";
}
