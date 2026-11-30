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
import { makeDirectory, readInstallerRecord, resolvePackageRoot } from "../pancode/http-shims.js";
import { type LaunchPaths, launcherId } from "./desktop-entry.js";
import { missing, readBoundedFile, sha256Hex } from "./fs-util.js";

export const MACOS_APP_NAME = "PanCode.app";
export const MACOS_APP_MANIFEST = "macos-app.json";
const MACOS_APP_OWNER = "pancode-gui-macos";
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

export type MacosAppStatus =
	| { status: "unsupported"; appPath: string; manifest: string }
	| { status: "absent"; appPath: string; manifest: string; entry?: string }
	| { status: "installed"; appPath: string; manifest: string; entry: string }
	| { status: "conflict"; appPath: string; manifest: string; entry?: string };

export function defaultMacosApplicationsDir(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.HOME || homedir(), "Applications");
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
	const normalized = entry.replaceAll("\\", "/");
	const root = /^(.+)\/versions\/[^/]+\/lib\/node_modules\/pancode\/dist\/gui\/server\.js$/.exec(normalized)?.[1];
	if (!root) return null;
	const nativeRoot = entry.slice(0, root.length);
	const record = readInstallerRecord(nativeRoot);
	if (!record?.launcher || !isAbsolute(record.launcher)) return null;
	try {
		return (await stat(record.launcher)).isFile() ? record.launcher : null;
	} catch {
		return null;
	}
}

export function macosInfoPlist(): string {
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"\t<key>CFBundleDevelopmentRegion</key>",
		"\t<string>en</string>",
		"\t<key>CFBundleDisplayName</key>",
		"\t<string>PanCode</string>",
		"\t<key>CFBundleExecutable</key>",
		"\t<string>PanCode</string>",
		"\t<key>CFBundleIconFile</key>",
		"\t<string>PanCode.icns</string>",
		"\t<key>CFBundleIdentifier</key>",
		`\t<string>${launcherId}</string>`,
		"\t<key>CFBundleInfoDictionaryVersion</key>",
		"\t<string>6.0</string>",
		"\t<key>CFBundleName</key>",
		"\t<string>PanCode</string>",
		"\t<key>CFBundlePackageType</key>",
		"\t<string>APPL</string>",
		"\t<key>LSUIElement</key>",
		"\t<false/>",
		"\t<key>NSHighResolutionCapable</key>",
		"\t<true/>",
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

/**
 * Thin launcher executable inside PanCode.app. Does not forward "$@" because macOS passes a
 * -psn_* argument when launched from Finder.
 */
export function macosLauncherScript(launch: LaunchPaths, stableLauncher: string | null): string {
	if (!Object.values(launch).every(isAbsolute)) throw new Error("Launcher paths must be absolute.");
	if (stableLauncher !== null && !isAbsolute(stableLauncher)) throw new Error("Stable launcher path must be absolute.");
	const argv =
		stableLauncher !== null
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

async function inspectApp(manifest: MacosAppManifest): Promise<"intact" | "missing" | "modified" | "conflict"> {
	try {
		const info = await lstat(manifest.appPath);
		if (!info.isDirectory()) return "conflict";
	} catch (error) {
		if (missing(error)) return "missing";
		return "conflict";
	}
	for (const subdir of ["Contents", "Contents/MacOS", "Contents/Resources"]) {
		try {
			const info = await lstat(join(manifest.appPath, subdir));
			if (!info.isDirectory()) return "conflict";
		} catch (error) {
			if (missing(error)) return "modified";
			return "conflict";
		}
	}
	for (const file of manifest.files) {
		const target = join(manifest.appPath, file.path);
		try {
			const bytes = await readBoundedFile(
				target,
				2_097_152,
				(info) => info.nlink === 1 && (!process.getuid || info.uid === process.getuid()),
				() => new Error("Unsafe macOS app file."),
			);
			if (sha256Hex(bytes) !== file.sha256) return "conflict";
		} catch (error) {
			if (missing(error)) return "modified";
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
		if (platform !== "darwin")
			return { status: "unsupported", appPath: join(applicationsDir, MACOS_APP_NAME), manifest: manifestPath };
		await assertApplicationsDir(applicationsDir);
		const appPath = join(applicationsDir, MACOS_APP_NAME);
		const exists = await lstat(appPath).then(
			() => true,
			(error: unknown) => {
				if (missing(error)) return false;
				throw error;
			},
		);
		return { status: exists ? "conflict" : "absent", appPath, manifest: manifestPath };
	}
	const state = await inspectApp(manifest);
	if (state === "intact")
		return { status: "installed", appPath: manifest.appPath, manifest: manifestPath, entry: manifest.entry };
	if (state === "missing")
		return { status: "absent", appPath: manifest.appPath, manifest: manifestPath, entry: manifest.entry };
	return { status: "conflict", appPath: manifest.appPath, manifest: manifestPath, entry: manifest.entry };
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
	let dir: string | null = null;
	let png512: Buffer | null = null;
	for (const candidate of new Set(dirs)) {
		const found = await readFile(join(candidate, "icon-512.png")).catch(() => null);
		if (found && pngOfSize(found, 512)) {
			dir = candidate;
			png512 = found;
			break;
		}
	}
	if (!dir || !png512) throw new Error("Prebuilt PanCode 512x512 icon asset is missing from the package.");
	const png32 = await readFile(join(dir, "favicon.png")).catch(() => null);
	const chunks: Buffer[] = [
		...(png32 && pngOfSize(png32, 32) ? [icnsChunk("icp5", png32), icnsChunk("ic11", png32)] : []),
		icnsChunk("ic09", png512),
		icnsChunk("ic14", png512),
	];
	const header = Buffer.alloc(8);
	header.write("icns", 0, 4, "ascii");
	header.writeUInt32BE(8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0), 4);
	return Buffer.concat([header, ...chunks]);
}

export async function installMacosApp(
	manifestDir: string,
	applicationsDir: string,
	paths: LaunchPaths,
	platform: NodeJS.Platform = process.platform,
): Promise<MacosAppStatus> {
	const manifestPath = join(manifestDir, MACOS_APP_MANIFEST);
	if (platform !== "darwin")
		return { status: "unsupported", appPath: join(applicationsDir, MACOS_APP_NAME), manifest: manifestPath };
	if (!isAbsolute(manifestDir)) throw new Error("The background directory must be absolute.");
	await assertApplicationsDir(applicationsDir);
	const resolved: LaunchPaths = {
		node: await realpath(paths.node),
		...(paths.loader ? { loader: await realpath(paths.loader) } : {}),
		...(paths.icon ? { icon: await realpath(paths.icon) } : {}),
		entry: await realpath(paths.entry),
		...(paths.background ? { background: await realpath(paths.background) } : {}),
	};
	const stableLauncher = await resolveStableLauncher(resolved.entry);
	const icnsData = await buildMacosAppIcon(resolved.icon);
	const desired: Record<MacosOwnedPath, { data: Buffer; mode: number }> = {
		"Contents/Info.plist": { data: Buffer.from(macosInfoPlist(), "utf8"), mode: 0o644 },
		"Contents/Resources/PanCode.icns": { data: icnsData, mode: 0o644 },
		"Contents/MacOS/PanCode": { data: Buffer.from(macosLauncherScript(resolved, stableLauncher), "utf8"), mode: 0o755 },
	};
	const files: OwnedFile[] = MACOS_OWNED_FILES.map((path) => ({
		path,
		sha256: sha256Hex(desired[path].data),
	}));
	const appPath = join(applicationsDir, MACOS_APP_NAME);
	const record: MacosAppManifest = {
		v: 1,
		owner: MACOS_APP_OWNER,
		appPath,
		entry: resolved.entry,
		files,
	};
	const existing = await readManifest(manifestDir);
	if (existing !== null) {
		const state = await inspectApp(existing);
		if (state === "conflict" || state === "modified")
			throw new Error(
				`The PanCode application at ${existing.appPath} was modified or cannot be verified as PanCode's, so it was left in place. Move it aside, then run this command again.`,
			);
		if (state === "intact") {
			if (existing.appPath !== appPath)
				throw new Error(
					`PanCode.app is already installed at ${existing.appPath}. Uninstall it before moving it to ${appPath}.`,
				);
			const unchanged =
				existing.entry === record.entry &&
				files.every((file) => existing.files.some((prev) => prev.path === file.path && prev.sha256 === file.sha256));
			if (unchanged) return { status: "installed", appPath, manifest: manifestPath, entry: record.entry };
			for (const rel of MACOS_OWNED_FILES) {
				const prev = existing.files.find((item) => item.path === rel);
				const next = files.find((item) => item.path === rel);
				if (prev?.sha256 !== next?.sha256) await publishFile(join(appPath, rel), desired[rel].data, desired[rel].mode);
			}
			await publishFile(manifestPath, `${JSON.stringify(record, null, 2)}\n`, 0o600);
			return { status: "installed", appPath, manifest: manifestPath, entry: record.entry };
		}
	} else {
		const clash = await lstat(appPath).then(
			() => true,
			(error: unknown) => {
				if (missing(error)) return false;
				throw error;
			},
		);
		if (clash)
			throw new Error(
				`An application at ${appPath} already exists and is not verified as PanCode's, so it was left in place. Move it aside, then run this command again.`,
			);
	}
	await makeDirectory(applicationsDir);
	await makeDirectory(manifestDir, 0o700);
	const staging = await mkdtemp(join(applicationsDir, ".PanCode.app-"));
	let moved = false;
	try {
		await chmod(staging, 0o755);
		await mkdir(join(staging, "Contents"), { mode: 0o755 });
		await mkdir(join(staging, "Contents/MacOS"), { mode: 0o755 });
		await mkdir(join(staging, "Contents/Resources"), { mode: 0o755 });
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
	for (const dir of [
		join(appPath, "Contents/MacOS"),
		join(appPath, "Contents/Resources"),
		join(appPath, "Contents"),
		appPath,
	]) {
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
	if (state === "conflict" || state === "modified")
		throw new Error(
			`The PanCode application at ${manifest.appPath} was modified; ownership could not be verified, so it was not removed.`,
		);
	return state === "intact" ? manifest.appPath : null;
}

export async function uninstallMacosApp(manifestDir: string): Promise<"absent"> {
	const manifest = await readManifest(manifestDir);
	if (manifest === null) return "absent";
	const state = await inspectApp(manifest);
	if (state === "conflict" || state === "modified")
		throw new Error(
			`The PanCode application at ${manifest.appPath} was modified; ownership could not be verified, so it was not removed.`,
		);
	if (state === "intact") await removeOwnedBundle(manifest.appPath);
	await unlink(join(manifestDir, MACOS_APP_MANIFEST)).catch((error: NodeJS.ErrnoException) => {
		if (!missing(error)) throw error;
	});
	return "absent";
}
