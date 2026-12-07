// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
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
	makeDirectory,
	pantermConfigDir,
	pantermShell,
	readInstallerRecord,
	resolvePackageRoot,
	resolvePancodeDirs,
	writePantermConfig,
} from "../pancode/http-shims.js";
import { type LaunchPaths, launcherId } from "./desktop-entry.js";
import { missing, readBoundedFile, sha256Hex } from "./fs-util.js";

export const MACOS_APP_NAME = "PanCode.app";
const MACOS_HIDDEN_BUNDLE_RELS = [
	join("bundle.noindex", "PanTerm.app", "Contents", "MacOS", "panterm"),
	join("PanTerm.app", "Contents", "MacOS", "panterm"),
] as const;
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

function compareToolVersionDesc(left: string, right: string): number {
	const parse = (value: string) => {
		const m = /^(\d+)\.(\d+)\.(\d+)(?:-(\d+))?$/u.exec(value);
		return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? Number(m[4]) : 0] : null;
	};
	const a = parse(left);
	const b = parse(right);
	if (a && b) {
		for (let i = 0; i < 4; i++) {
			const diff = (b[i] ?? 0) - (a[i] ?? 0);
			if (diff !== 0) return diff;
		}
		return 0;
	}
	if (a) return -1;
	if (b) return 1;
	return right.localeCompare(left);
}

/**
 * Locate the hidden bundled macOS terminal binary under `<data>/tools/panterm/<version>/`
 * (`bundle.noindex/PanTerm.app` or `PanTerm.app`), picking the highest installed version.
 * Never looks in `~/Applications` or `/Applications` so only PanCode.app is user-visible.
 */
export async function findMacosPanterm(
	dataDir: string = resolvePancodeDirs().data,
	env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
	const roots = [join(dataDir, "tools", "panterm")];
	const operatorTools = env.PANCODE_PROGRAMS_DIR?.trim();
	if (operatorTools && isAbsolute(operatorTools)) roots.push(join(operatorTools, "panterm"));
	for (const toolsRoot of new Set(roots)) {
		let entries: string[];
		try {
			entries = (await readdir(toolsRoot)).filter((name) => !name.startsWith("."));
		} catch {
			continue;
		}
		entries.sort(compareToolVersionDesc);
		for (const version of entries) {
			for (const rel of MACOS_HIDDEN_BUNDLE_RELS) {
				const candidate = join(toolsRoot, version, rel);
				if (await isExecutableFile(candidate)) return candidate;
			}
		}
	}
	return null;
}

async function resolveMacosTerminalCommand(
	launch: LaunchPaths,
	stableLauncher: string | null,
): Promise<string[] | null> {
	if (stableLauncher !== null) return [stableLauncher];
	const root = resolvePackageRoot();
	const cli = join(root, "dist/cli/index.js");
	const built = await stat(cli).then(
		(info) => info.isFile(),
		() => false,
	);
	if (built) return [launch.node, cli];
	if (launch.loader) {
		const srcCli = join(root, "src/cli/index.ts");
		const hasSrc = await stat(srcCli).then(
			(info) => info.isFile(),
			() => false,
		);
		if (hasSrc) return [launch.node, "--import", launch.loader, srcCli];
	}
	return null;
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
 * Launches PanCode inside the hidden bundled terminal under `<data>/tools/panterm/<version>/` when
 * installed and configured; otherwise opens Terminal.app running PanCode (or execs PanCode directly
 * when already attached to a TTY), so removing the bundled terminal later never leaves a broken
 * Finder/Spotlight entry.
 */
function macosLauncherScript(
	launch: LaunchPaths,
	stableLauncher: string | null,
	options: {
		toolsDir: string;
		terminalCommand: string[] | null;
		pantermConfig: string;
	},
): string {
	if (!Object.values(launch).every(isAbsolute)) throw new Error("Launcher paths must be absolute.");
	if (stableLauncher !== null && !isAbsolute(stableLauncher)) throw new Error("Stable launcher path must be absolute.");
	if (!isAbsolute(options.toolsDir)) throw new Error("Terminal tools directory must be absolute.");
	if (!isAbsolute(options.pantermConfig)) throw new Error("Terminal configuration directory must be absolute.");
	if (options.terminalCommand !== null && options.terminalCommand.length > 0) {
		const [program] = options.terminalCommand;
		if (!program || !isAbsolute(program)) throw new Error("Terminal command must start with an absolute path.");
		const toolsDirQuoted = posixShellQuote(options.toolsDir);
		const configDirQuoted = posixShellQuote(options.pantermConfig);
		const configFileQuoted = posixShellQuote(join(options.pantermConfig, "config.toml"));
		const terminalExec = options.terminalCommand.map(posixShellQuote).join(" ");
		return [
			"#!/bin/sh",
			`cd "\${HOME:-/}" 2>/dev/null || true`,
			'panterm=""',
			`for tools_root in ${toolsDirQuoted} \${PANCODE_PROGRAMS_DIR:+"$PANCODE_PROGRAMS_DIR/panterm"}; do`,
			'\t[ -d "$tools_root" ] || continue',
			'\tfor ver_dir in "$tools_root"/*; do',
			'\t\t[ -d "$ver_dir" ] || continue',
			"\t\tfor rel in 'bundle.noindex/PanTerm.app/Contents/MacOS/panterm' 'PanTerm.app/Contents/MacOS/panterm'; do",
			'\t\t\tcandidate="$ver_dir/$rel"',
			'\t\t\tif [ -x "$candidate" ] && [ ! -d "$candidate" ]; then',
			'\t\t\t\tpanterm="$candidate"',
			"\t\t\tfi",
			"\t\tdone",
			"\tdone",
			'\t[ -n "$panterm" ] && break',
			"done",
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
	const pantermConfig = paths.pantermConfig ?? pantermConfigDir();
	const toolsDir = join(resolvePancodeDirs().data, "tools", "panterm");
	const resolved: LaunchPaths = {
		node: await realpath(paths.node),
		...(paths.loader ? { loader: await realpath(paths.loader) } : {}),
		...(paths.icon ? { icon: await realpath(paths.icon) } : {}),
		entry: await realpath(paths.entry),
		...(paths.background ? { background: await realpath(paths.background) } : {}),
		...(paths.panterm && paths.pantermConfig
			? { panterm: await realpath(paths.panterm), pantermConfig: paths.pantermConfig }
			: {}),
	};
	const stableLauncher = await resolveStableLauncher(resolved.entry);
	const terminalCommand = await resolveMacosTerminalCommand(resolved, stableLauncher);
	// Write PanCode's terminal config whether or not the hidden app bundle is already present so
	// placing it later works without reinstalling PanCode.app; a config write failure warns and
	// still installs PanCode.app, which falls back to Terminal.app when config.toml is absent.
	const publish = () => {
		try {
			if (publishTargets) publishTargets();
			else if (terminalCommand !== null)
				writePantermConfig(pantermConfig, pantermShell({ kind: "host", command: terminalCommand }));
		} catch (error) {
			console.error(
				`[pancode:gui] Could not write terminal configuration at ${pantermConfig}; PanCode.app will fall back to Terminal.app: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
	const desired: Record<MacosOwnedPath, { data: Buffer; mode: number }> = {
		"Contents/Info.plist": { data: MACOS_INFO_PLIST, mode: 0o644 },
		"Contents/Resources/PanCode.icns": { data: await buildMacosAppIcon(resolved.icon), mode: 0o644 },
		"Contents/MacOS/PanCode": {
			data: Buffer.from(
				macosLauncherScript(resolved, stableLauncher, {
					toolsDir,
					terminalCommand,
					pantermConfig,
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
			publish();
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
	publish();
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
