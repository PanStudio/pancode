#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/*
 * Installs this machine's bundle the way a user does and takes it through its whole life, in a throwaway
 * home, against a local mirror of the release:
 *
 *   install (the release's install.sh or install.ps1) -> the three commands answer -> `pancode upgrade` to a
 *   next version -> `pancode upgrade --rollback` -> `pancode uninstall`
 *
 * The next version is this bundle with its version raised, so the upgrade runs the installed product's own
 * update path end to end. CI runs this on every target it has a runner for, on every push.
 *
 *   node scripts/release/smoke.mjs <assets dir>
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { hostTarget } from "./bundle.mjs";
import { DEV_VERSION } from "./release-version-policy.mjs";

const windows = process.platform === "win32";
const macos = process.platform === "darwin";
const linux = process.platform === "linux";
const TAR = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

function step(label, action) {
	const started = Date.now();
	const value = action();
	console.log(`ok ${label} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
	return value;
}

function runWithOutput(command, args, env) {
	const options = { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], cwd: env.HOME };
	// Node refuses to start a .cmd file without a shell, and a shell takes one command line, not an argument list.
	const result = command.endsWith(".cmd")
		? spawnSync([`"${command}"`, ...args].join(" "), { ...options, shell: true })
		: spawnSync(command, args, options);
	if (result.error) throw new Error(`could not start ${command}: ${result.error.message}`);
	if (result.status !== 0)
		throw new Error(`${[command, ...args].join(" ")} exited ${result.status}\n${result.stdout}${result.stderr}`);
	return { stdout: result.stdout, stderr: result.stderr };
}

function run(command, args, env) {
	return runWithOutput(command, args, env).stdout;
}

/** A release directory holding this bundle as the next patch version, with its checksum list. */
function nextRelease(bundle, version, target, scratch, mirror, assets, pantermFiles) {
	const [major, minor, patch] = version.split("-")[0].split(".").map(Number);
	const next = `${major}.${minor}.${patch + 1}`;
	const tree = join(scratch, "next");
	mkdirSync(tree);
	execFileSync(TAR, ["-xzf", bundle, "-C", tree]);
	for (const file of [join(tree, "lib", "node_modules", "pancode", "package.json"), join(tree, "bundle.json")]) {
		const value = JSON.parse(readFileSync(file, "utf8"));
		writeFileSync(file, `${JSON.stringify({ ...value, version: next }, null, "\t")}\n`);
	}
	const directory = join(mirror, `v${next}`);
	mkdirSync(directory);
	const name = `pancode-${next}-${target}.tar.gz`;
	execFileSync(TAR, ["-czf", join(directory, name), "-C", tree, "."]);
	rmSync(tree, { recursive: true });
	const sha256 = createHash("sha256")
		.update(readFileSync(join(directory, name)))
		.digest("hex");
	const sums = [`${sha256}  ${name}`];
	for (const ptFile of pantermFiles) {
		const dest = join(directory, ptFile);
		cpSync(join(assets, ptFile), dest);
		const ptSha = createHash("sha256").update(readFileSync(dest)).digest("hex");
		sums.push(`${ptSha}  ${ptFile}`);
	}
	writeFileSync(join(directory, "SHA256SUMS"), `${sums.join("\n")}\n`);
	return next;
}

/**
 * Serves `directory` on a loopback port from a worker thread; the installers and the product's update check
 * read the mirror over HTTP while this thread waits in spawnSync.
 */
function serve(directory) {
	const source = `
		const { createServer } = require("node:http");
		const { existsSync, readFileSync } = require("node:fs");
		const { join, resolve } = require("node:path");
		const { parentPort, workerData } = require("node:worker_threads");
		const server = createServer((request, response) => {
			const file = join(workerData, decodeURIComponent(new URL(request.url, "http://localhost").pathname));
			if (!resolve(file).startsWith(resolve(workerData)) || !existsSync(file)) return response.writeHead(404).end();
			response.writeHead(200).end(readFileSync(file));
		});
		server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
	`;
	return new Promise((ready, fail) => {
		const worker = new Worker(source, { eval: true, workerData: directory });
		worker.once("error", fail);
		worker.once("message", (port) => ready({ port, close: () => worker.terminate() }));
	});
}

// `pnpm run release:smoke -- <dir>` hands the separator through.
const [named] = process.argv.slice(2).filter((argument) => argument !== "--");
const assets = resolve(named ?? "");
if (!named || !existsSync(join(assets, "SHA256SUMS"))) {
	console.error("usage: smoke.mjs <assets dir written by scripts/release/build.mjs>");
	process.exit(2);
}
const target = process.env.PANCODE_TARGET || hostTarget();
const bundleFile = readdirSync(assets).find(
	(name) => name.startsWith("pancode-") && name.endsWith(`-${target}.tar.gz`),
);
if (!bundleFile) throw new Error(`${assets} holds no ${target} bundle`);
const version = bundleFile.slice("pancode-".length, -`-${target}.tar.gz`.length);

// A short, canonical path: the sandbox and browser sockets fail past 107 characters, and
// background install checks that the background directory equals its realpath. The native call also
// expands a Windows 8.3 name such as RUNNER~1, which the product's own realpath does and the JS one does not.
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "pcs-")));
// Removed on every exit, so a setup step that throws before the smoke's own try does not leak it.
process.once("exit", () => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));
const home = join(scratch, "home");
const mirror = join(scratch, "mirror");
mkdirSync(join(mirror, "channel"), { recursive: true });
mkdirSync(home);
mkdirSync(join(mirror, `v${version}`));
const pantermFiles = readdirSync(assets)
	.filter((name) => name.startsWith("panterm-") && (name.endsWith(".tar.gz") || name.endsWith(".zip")))
	.sort();
for (const name of [bundleFile, ...pantermFiles, "SHA256SUMS"])
	cpSync(join(assets, name), join(mirror, `v${version}`, name));
writeFileSync(join(mirror, "channel", "latest"), `${version}\n`);
writeFileSync(join(mirror, "channel", "beta"), `${version}\n`);
const next = nextRelease(join(assets, bundleFile), version, target, scratch, mirror, assets, pantermFiles);
const server = await serve(mirror);

const bin = join(home, "bin");
const root = join(home, "install");
const rcFile = join(home, ".bashrc");
const pathMark = "# added by pancode install.sh";
const bgDir = join(home, "pancode", "state", "gui", "background");
// This process's environment without anything that names another PanCode home, shell redirect or npm configuration.
const inherited = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !/^(?:PANCODE_|XDG_|ZDOTDIR|npm_config_)/iu.test(name)),
);
const env = {
	...inherited,
	HOME: home,
	USERPROFILE: home,
	APPDATA: join(home, "AppData", "Roaming"),
	LOCALAPPDATA: join(home, "AppData", "Local"),
	...(!windows ? { SHELL: "/bin/bash" } : {}),
	PATH: [bin, process.env.PATH].join(windows ? ";" : ":"),
	TMPDIR: scratch,
	TEMP: scratch,
	TMP: scratch,
	PANCODE_HOME: join(home, "pancode"),
	PANCODE_INSTALL_GUI: "0",
	PANCODE_RELEASE_MIRROR: `http://127.0.0.1:${server.port}`,
	...(process.env.PANCODE_TARGET ? { PANCODE_TARGET: process.env.PANCODE_TARGET } : {}),
};
// Install runs without bin on PATH on POSIX so --modify-path writes the marked PATH block into the throwaway rc file.
const installEnv = windows ? env : { ...env, PATH: process.env.PATH ?? "" };
const guiEnv = {
	...env,
	PANCODE_REAL_SYSTEMD: "1",
	...(linux && process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
	...(linux && process.env.DBUS_SESSION_BUS_ADDRESS
		? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS }
		: {}),
};
const command = (name) => join(bin, windows && name !== "pancode" ? `${name}.cmd` : windows ? "pancode.exe" : name);
const installed = () => run(command("pancode"), ["--version"], env).split("\n")[0].trim();
const expectVersion = (wanted, line = installed()) => {
	// A development build names the commit it came from: `PanCode 0.9.1-dev (unreleased · d024932)`.
	const named = DEV_VERSION.test(wanted)
		? line.startsWith(`PanCode ${wanted} (unreleased · `)
		: line === `PanCode ${wanted}`;
	if (!named) throw new Error(`pancode --version printed "${line}"; expected PanCode ${wanted}`);
};

const guiSupported =
	macos ||
	windows ||
	(linux && spawnSync("systemctl", ["--user", "show-environment"], { env: guiEnv, stdio: "ignore" }).status === 0);

const macApp = join(home, "Applications", "PanCode.app");
const macAgent = (unit) => join(home, "Library", "LaunchAgents", `${unit}.plist`);
const winStartMenuDir = join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs");
const winShortcut = join(winStartMenuDir, "PanCode.lnk");
const winLegacyShortcut = join(winStartMenuDir, "PanCode (Windows).lnk");
const winLocalGui = join(env.LOCALAPPDATA, "pancode", "gui");
const linuxDesktopFiles = ["dev.pancode.PanCode.desktop", "dev.pancode.PanCode.desktop.owner.json"].map((name) =>
	join(home, ".local", "share", "applications", name),
);

const isWslHost = linux && Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP);
const INTERNAL_BRAND_RE = /panterm|herdr|\brio\b/iu;

function detectLinuxGlibcVersion() {
	if (!linux) return null;
	const getconf = spawnSync("getconf", ["GNU_LIBC_VERSION"], { encoding: "utf8" });
	if (getconf.status === 0) {
		const ver = getconf.stdout.trim().split(/\s+/u)[1];
		if (ver && /^\d+\.\d+/u.test(ver)) return ver;
	}
	const ldd = spawnSync("ldd", ["--version"], { encoding: "utf8" });
	const lddText = `${ldd.stdout ?? ""}\n${ldd.stderr ?? ""}`;
	if (/musl/iu.test(lddText)) return null;
	const firstLine = lddText.split(/\r?\n/u)[0] ?? "";
	const matches = firstLine.match(/\d+\.\d+/gu);
	if (matches && matches.length > 0) return matches.at(-1) ?? null;
	const runtime = process.report?.getReport?.()?.header?.glibcVersionRuntime;
	return typeof runtime === "string" && /^\d+\.\d+/u.test(runtime) ? runtime : null;
}

function versionAtLeast(actual, minMajor, minMinor) {
	if (!actual) return false;
	const [major = 0, minor = 0] = actual.split(".").map((part) => Number.parseInt(part, 10));
	return major > minMajor || (major === minMajor && minor >= minMinor);
}

const linuxGlibc = detectLinuxGlibcVersion();
const linuxGlibcSupported = versionAtLeast(linuxGlibc, 2, 28);

function assertBrandClean(output, label) {
	const combined = `${output.stdout}\n${output.stderr}`;
	if (INTERNAL_BRAND_RE.test(combined)) throw new Error(`${label} leaked internal terminal branding:\n${combined}`);
}

function windowsToWslPath(raw) {
	const cleaned = typeof raw === "string" ? raw.replaceAll("\r", "").trim() : "";
	if (!cleaned) return null;
	if (cleaned.startsWith("/")) return cleaned.replace(/\/+$/u, "") || "/";
	const wslpath = spawnSync("wslpath", ["-u", cleaned], { encoding: "utf8", timeout: 5_000 });
	if (wslpath.status === 0) {
		const converted = (wslpath.stdout ?? "").split(/\r?\n/u)[0]?.trim() ?? "";
		if (converted.startsWith("/")) return converted.replace(/\/+$/u, "") || "/";
	}
	const driveMatch = /^([A-Za-z]):[\\/](.*)$/u.exec(cleaned);
	if (!driveMatch?.[1]) return null;
	const drive = driveMatch[1].toLowerCase();
	const rest = (driveMatch[2] ?? "").replaceAll("\\", "/").replace(/\/+$/u, "");
	return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

let cachedWslLocalAppData;
function resolveWslLocalAppData(targetEnv = env) {
	const fromEnv = windowsToWslPath(targetEnv.LOCALAPPDATA);
	if (fromEnv !== null) return fromEnv;
	if (cachedWslLocalAppData !== undefined) return cachedWslLocalAppData;
	const defaultPs = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
	const psBin = existsSync(defaultPs) ? defaultPs : "powershell.exe";
	const res = spawnSync(
		psBin,
		["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetFolderPath('LocalApplicationData')"],
		{ env: targetEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 },
	);
	if (res.status === 0) {
		const winLocal = (res.stdout ?? "").split(/\r?\n/u)[0]?.replaceAll("\r", "").trim() ?? "";
		cachedWslLocalAppData = windowsToWslPath(winLocal);
		return cachedWslLocalAppData;
	}
	cachedWslLocalAppData = null;
	return null;
}

function resolveEmbeddedTerminalSpec(targetEnv = env) {
	// Match the exact platform, arch, glibc and placement gates install.sh / install.ps1 apply.
	if (linux && isWslHost && process.arch === "x64" && target === "linux-x64") {
		const localAppData = resolveWslLocalAppData(targetEnv);
		if (!localAppData) {
			return { spec: null, skipReason: "WSL Windows interop / LOCALAPPDATA unavailable" };
		}
		return {
			spec: {
				suffix: "-win-x64.zip",
				expectedTarget: "win-x64",
				bin: "panterm.exe",
				dir: () => join(localAppData, "PanCode", "PanTerm"),
			},
			skipReason: null,
		};
	}
	if (linux && !isWslHost && process.arch === "x64" && target === "linux-x64") {
		if (!linuxGlibcSupported) {
			return {
				spec: null,
				skipReason: linuxGlibc ? `glibc ${linuxGlibc} < 2.28` : "non-glibc Linux host",
			};
		}
		return {
			spec: {
				suffix: "-linux-x64.tar.gz",
				expectedTarget: "linux-x64",
				bin: "panterm",
				dir: (ptVersion) => join(targetEnv.PANCODE_HOME, "data", "tools", "panterm", ptVersion),
			},
			skipReason: null,
		};
	}
	if (windows && target === "win-x64") {
		return {
			spec: {
				suffix: "-win-x64.zip",
				expectedTarget: "win-x64",
				bin: "panterm.exe",
				dir: (ptVersion) => join(targetEnv.PANCODE_HOME, "data", "tools", "panterm", ptVersion),
			},
			skipReason: null,
		};
	}
	if (macos && (target === "darwin-arm64" || target === "darwin-x64")) {
		return {
			spec: {
				suffix: `-${target}.tar.gz`,
				expectedTarget: target,
				bin: join("bundle.noindex", "PanTerm.app", "Contents", "MacOS", "panterm"),
				dir: (ptVersion) => join(targetEnv.PANCODE_HOME, "data", "tools", "panterm", ptVersion),
			},
			skipReason: null,
		};
	}
	return { spec: null, skipReason: `target ${target} on ${process.platform}-${process.arch}` };
}

let loggedEmbeddedTerminalSkip = false;
function verifyEmbeddedTerminalInstalled(targetEnv = env) {
	const { spec, skipReason } = resolveEmbeddedTerminalSpec(targetEnv);
	if (spec === null) {
		if (!loggedEmbeddedTerminalSkip) {
			console.log(`skip embedded terminal placement check (${skipReason})`);
			loggedEmbeddedTerminalSkip = true;
		}
		return;
	}
	const asset = pantermFiles.find((name) => name.endsWith(spec.suffix));
	if (!asset) throw new Error(`missing embedded terminal archive (*${spec.suffix}) in ${assets} for ${target}`);
	const ptVersion = asset.slice("panterm-".length, -spec.suffix.length);
	const ptDir = spec.dir(ptVersion);
	const receiptPath = join(ptDir, "pancode-install.json");
	if (!existsSync(receiptPath)) throw new Error(`missing embedded terminal receipt at ${receiptPath}`);
	const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
	if (receipt.owner !== "pancode" || receipt.id !== "panterm" || receipt.target !== spec.expectedTarget)
		throw new Error(`unexpected embedded terminal receipt at ${receiptPath}: ${JSON.stringify(receipt)}`);
	if (receipt.version !== ptVersion)
		throw new Error(`embedded terminal receipt version ${receipt.version} != ${ptVersion}`);
	const binPath = join(ptDir, spec.bin);
	if (!existsSync(binPath)) throw new Error(`missing embedded terminal binary at ${binPath}`);
	const binStat = statSync(binPath);
	if (binStat.size <= 0) throw new Error(`empty embedded terminal binary at ${binPath}`);
	if ((spec.expectedTarget === "linux-x64" || spec.expectedTarget.startsWith("darwin-")) && (binStat.mode & 0o111) === 0)
		throw new Error(`embedded terminal binary is not executable: ${binPath}`);
	const archiveSha = createHash("sha256")
		.update(readFileSync(join(assets, asset)))
		.digest("hex");
	const binSha = createHash("sha256").update(readFileSync(binPath)).digest("hex");
	if (receipt.archiveSha256 !== archiveSha || receipt.binarySha256 !== binSha)
		throw new Error(`embedded terminal receipt digest mismatch at ${receiptPath}`);
}

function verifyEmbeddedTerminalRemoved() {
	const { spec } = resolveEmbeddedTerminalSpec();
	if (spec === null) return;
	const asset = pantermFiles.find((name) => name.endsWith(spec.suffix));
	if (!asset) return;
	const ptVersion = asset.slice("panterm-".length, -spec.suffix.length);
	const ptDir = spec.dir(ptVersion);
	if (existsSync(ptDir)) {
		throw new Error(`uninstall left embedded terminal directory at ${ptDir}`);
	}
}

function installBundle(modifyPath) {
	if (windows)
		return runWithOutput(
			"powershell.exe",
			[
				"-NoProfile",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				join(assets, "install.ps1"),
				"-InstallDir",
				root,
				"-BinDir",
				bin,
				"-NoModifyPath",
			],
			installEnv,
		);
	return runWithOutput(
		"sh",
		[join(assets, "install.sh"), "--install-dir", root, "--bin-dir", bin, ...(modifyPath ? ["--modify-path"] : [])],
		installEnv,
	);
}

function waitRemoved() {
	// Windows removes the running launcher, its Node, the installed versions and any locked
	// data-root embedded terminal from a detached process after this one has exited, so they
	// outlive the command by however long that removal takes.
	const left = () => [root, command("pancode"), join(env.PANCODE_HOME, "data")].filter((file) => existsSync(file));
	for (let waited = 0; left().length > 0 && waited < 360; waited++)
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
	if (left().length > 0) {
		const inside = existsSync(root) ? readdirSync(root, { recursive: true }).slice(0, 40).join(", ") : "";
		throw new Error(`uninstall left ${left().join(", ")}${inside ? `, holding ${inside}` : ""}`);
	}
}

const winTask = (unit, action) =>
	spawnSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			`$t = Get-ScheduledTask -TaskPath '\\PanCode\\' -TaskName $env:PANCODE_SMOKE_TASK -ErrorAction SilentlyContinue; if ($null -ne $t) { ${action} }`,
		],
		{ env: { ...guiEnv, PANCODE_SMOKE_TASK: unit }, encoding: "utf8", cwd: home },
	);
const windowsTaskRegistered = (unit) => {
	const result = winTask(unit, "'present'");
	return result.status === 0 && result.stdout.trim() === "present";
};
const launchctlPrint = (unit) =>
	spawnSync("launchctl", ["print", `gui/${process.getuid()}/${unit}`], { env: guiEnv, encoding: "utf8" });
const systemdFragment = (unit) =>
	spawnSync("systemctl", ["--user", "show", unit, "--property=FragmentPath"], { env: guiEnv, encoding: "utf8" });

function verifyGuiArtifacts(unit) {
	const status = JSON.parse(run(command("pancode"), ["gui", "background", "status"], guiEnv));
	if (status.status !== "installed" || status.ready !== true || status.desktop !== "installed")
		throw new Error(`unexpected gui background status: ${JSON.stringify(status)}`);
	if (status.unit !== unit) throw new Error(`expected unit ${unit}, got ${status.unit}`);
	if (macos) {
		const plist = readFileSync(join(macApp, "Contents", "Info.plist"), "utf8");
		for (const needle of [
			"dev.pancode.PanCode",
			"<string>PanCode</string>",
			"<key>LSUIElement</key>\n\t<false/>",
			"PanCode.icns",
		])
			if (!plist.includes(needle)) throw new Error(`Info.plist missing ${needle}`);
		const icns = readFileSync(join(macApp, "Contents", "Resources", "PanCode.icns"));
		if (icns.subarray(0, 4).toString("ascii") !== "icns" || icns.readUInt32BE(4) !== icns.length)
			throw new Error("PanCode.icns is not a valid Apple ICNS file");
		const execPath = join(macApp, "Contents", "MacOS", "PanCode");
		if ((statSync(execPath).mode & 0o111) === 0) throw new Error("PanCode.app executable is not executable");
		const script = readFileSync(execPath, "utf8");
		for (const needle of [
			command("pancode"),
			"bundle.noindex/PanTerm.app/Contents/MacOS/panterm",
			"'--config-dir'",
			"-a Terminal",
		]) {
			if (!script.includes(needle)) throw new Error(`PanCode.app executable missing ${needle}:\n${script}`);
		}
		if (script.includes("/Applications/PanTerm.app"))
			throw new Error(`PanCode.app executable must not reference /Applications/PanTerm.app:\n${script}`);
		if (existsSync(join(home, "Applications", "PanTerm.app")))
			throw new Error("hidden embedded terminal bundle must not be placed in ~/Applications");
		if (!existsSync(join(bgDir, "macos-app.json"))) throw new Error("missing macos-app.json ownership manifest");
		const agentText = readFileSync(macAgent(unit), "utf8");
		if (!agentText.includes("<key>AssociatedBundleIdentifiers</key>") || !agentText.includes("dev.pancode.PanCode"))
			throw new Error("LaunchAgent plist missing AssociatedBundleIdentifiers");
		const printed = launchctlPrint(unit);
		if (printed.status !== 0) throw new Error(`LaunchAgent ${unit} is not loaded:\n${printed.stderr}`);
	} else if (windows) {
		if (!existsSync(winShortcut)) throw new Error(`missing Start Menu shortcut ${winShortcut}`);
		if (existsSync(winLegacyShortcut))
			throw new Error(`legacy Start Menu shortcut ${winLegacyShortcut} must not remain after install`);
		if (!existsSync(join(bgDir, "windows.json"))) throw new Error("missing windows.json ownership manifest");
		if (!windowsTaskRegistered(unit)) throw new Error(`scheduled task \\PanCode\\${unit} is not registered`);
	} else if (linux) {
		for (const file of linuxDesktopFiles)
			if (!existsSync(file)) throw new Error(`missing desktop launcher artifact ${file}`);
		// systemd 255 reports a linked unit by its symlink in the manager's unit directory, not by the link target.
		const shown = systemdFragment(unit);
		const fragment = shown.stdout.trim().replace(/^FragmentPath=/u, "");
		if (shown.status !== 0 || !existsSync(fragment) || realpathSync(fragment) !== realpathSync(join(bgDir, unit)))
			throw new Error(`systemd unit ${unit} does not reference ${join(bgDir, unit)}: ${shown.stdout}`);
	}
}

function verifyZeroGuiResidue(unit) {
	const paths = [
		bgDir,
		...(macos ? [macApp, macAgent(unit)] : windows ? [winShortcut, winLegacyShortcut, winLocalGui] : linuxDesktopFiles),
	];
	for (const file of paths) if (existsSync(file)) throw new Error(`uninstall left ${file}`);
	if (macos && launchctlPrint(unit).status === 0) throw new Error(`LaunchAgent ${unit} remained loaded after uninstall`);
	if (windows && windowsTaskRegistered(unit))
		throw new Error(`scheduled task \\PanCode\\${unit} remained after uninstall`);
	if (linux) {
		const shown = systemdFragment(unit);
		if (shown.stdout.trim() !== "FragmentPath=")
			throw new Error(`systemd unit ${unit} remained after uninstall: ${shown.stdout}`);
	}
}

const installGuiBackground = () => {
	const result = JSON.parse(run(command("pancode"), ["gui", "background", "install", "--json"], guiEnv));
	activeGuiUnit = result.unit;
	verifyGuiArtifacts(activeGuiUnit);
};

function previousStableVersion(current) {
	const changelog = readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8");
	for (const line of changelog.split(/\r?\n/u)) {
		const match = /^## (\d+\.\d+\.\d+) - \d{4}-\d{2}-\d{2}$/u.exec(line.trim());
		if (match?.[1] && match[1] !== current) return match[1];
	}
	return null;
}

async function fetchPreviousStableInstaller(prevVersion, dir) {
	const name = windows ? "install.ps1" : "install.sh";
	const base = `https://github.com/PanStudio/pancode/releases/download/v${prevVersion}`;
	const sumsRes = await fetch(`${base}/SHA256SUMS`);
	if (!sumsRes.ok) throw new Error(`${base}/SHA256SUMS: HTTP ${sumsRes.status}`);
	const sumsText = await sumsRes.text();
	const expectedLine = sumsText
		.split(/\r?\n/u)
		.find((line) => new RegExp(`^[0-9a-f]{64}\\s+\\*?${name.replace(".", "\\.")}$`, "iu").test(line.trim()));
	const expectedSha = expectedLine?.trim().split(/\s+/u)[0]?.toLowerCase();
	if (!expectedSha) throw new Error(`v${prevVersion} SHA256SUMS lists no ${name}`);
	const scriptRes = await fetch(`${base}/${name}`);
	if (!scriptRes.ok) throw new Error(`${base}/${name}: HTTP ${scriptRes.status}`);
	const bytes = Buffer.from(await scriptRes.arrayBuffer());
	const actualSha = createHash("sha256").update(bytes).digest("hex");
	if (actualSha !== expectedSha) throw new Error(`v${prevVersion} ${name} SHA-256 ${actualSha} != ${expectedSha}`);
	const dest = join(dir, `prev-${prevVersion}-${name}`);
	writeFileSync(dest, bytes, { mode: 0o755 });
	return dest;
}

// pancode.dev serves the previous stable release's installer until the next stable ships. Verify that installer
// can install this release and provision PanTerm via post-install while holding .install-lock.
const prevStable = resolveEmbeddedTerminalSpec().spec !== null ? previousStableVersion(version) : null;

let activeGuiUnit = null;
let failed = false;
try {
	if (prevStable) {
		const prevInstallerPath = await fetchPreviousStableInstaller(prevStable, scratch);
		step(`previous stable installer (v${prevStable}) installs ${version} with embedded terminal`, () => {
			const prevHome = join(scratch, "prev-home");
			const prevBin = join(prevHome, "bin");
			const prevRoot = join(prevHome, "install");
			mkdirSync(prevHome, { recursive: true });
			const prevEnv = {
				...env,
				HOME: prevHome,
				USERPROFILE: prevHome,
				APPDATA: join(prevHome, "AppData", "Roaming"),
				LOCALAPPDATA: join(prevHome, "AppData", "Local"),
				PANCODE_HOME: join(prevHome, "pancode"),
				PATH: windows ? [prevBin, process.env.PATH].join(";") : (process.env.PATH ?? ""),
			};
			const prevChannel = version.includes("-rc.") ? "beta" : "latest";
			const output = windows
				? runWithOutput(
						"powershell.exe",
						[
							"-NoProfile",
							"-ExecutionPolicy",
							"Bypass",
							"-File",
							prevInstallerPath,
							"-Channel",
							prevChannel,
							"-InstallDir",
							prevRoot,
							"-BinDir",
							prevBin,
							"-Yes",
							"-NoGui",
							"-NoModifyPath",
						],
						prevEnv,
					)
				: runWithOutput(
						"sh",
						[
							prevInstallerPath,
							"--channel",
							prevChannel,
							"--install-dir",
							prevRoot,
							"--bin-dir",
							prevBin,
							"--yes",
							"--no-gui",
							"--no-modify-path",
						],
						prevEnv,
					);
			const combined = `${output.stdout}\n${output.stderr}`;
			if (/could not be updated/iu.test(combined))
				throw new Error(`v${prevStable} installer reported desktop component update failure:\n${combined}`);
			if (existsSync(join(prevRoot, ".install-lock")))
				throw new Error(`v${prevStable} installer left .install-lock behind at ${join(prevRoot, ".install-lock")}`);
			const prevPancode = join(prevBin, windows ? "pancode.exe" : "pancode");
			expectVersion(version, run(prevPancode, ["--version"], prevEnv).split("\n")[0].trim());
			verifyEmbeddedTerminalInstalled(prevEnv);
		});
	}
	step(`install ${version} (${target})`, () => {
		const output = installBundle(true);
		assertBrandClean(output, "install");
		expectVersion(version);
		verifyEmbeddedTerminalInstalled();
		if (!windows) {
			if (!existsSync(rcFile)) throw new Error(`--modify-path did not write ${rcFile}`);
			const text = readFileSync(rcFile, "utf8");
			const expected = `${pathMark}\nexport PATH="${bin}:$PATH"`;
			if (!text.includes(expected)) throw new Error(`${rcFile} missing marked PATH block:\n${text}`);
		}
	});
	step("pancode store answers", () => {
		if (!run(command("pancode"), ["store", "--help"], env).trim())
			throw new Error("pancode store --help printed nothing");
	});
	step("doctor reads an installer install", () => {
		const result = spawnSync(command("pancode"), ["doctor", "--json"], { env, encoding: "utf8", cwd: home });
		const method = JSON.parse(result.stdout).findings.find((finding) => finding.name === "install method");
		if (!method?.detail.startsWith("installer ")) throw new Error(`doctor reports install method: ${method?.detail}`);
	});
	if (guiSupported) step("gui background install", installGuiBackground);
	else console.log("skip gui background lifecycle (no systemd user session in this environment)");
	step(`upgrade to ${next}`, () => {
		writeFileSync(join(mirror, "channel", "latest"), `${next}\n`);
		const output = runWithOutput(command("pancode"), ["upgrade"], guiEnv);
		assertBrandClean(output, "upgrade");
		expectVersion(next);
		verifyEmbeddedTerminalInstalled();
		if (guiSupported && activeGuiUnit) verifyGuiArtifacts(activeGuiUnit);
	});
	step(`rollback to ${version}`, () => {
		const output = runWithOutput(command("pancode"), ["upgrade", "--rollback"], guiEnv);
		assertBrandClean(output, "rollback");
		expectVersion(version);
		verifyEmbeddedTerminalInstalled();
	});
	step("uninstall", () => {
		const output = runWithOutput(command("pancode"), ["uninstall", "--yes"], guiEnv);
		assertBrandClean(output, "uninstall");
		waitRemoved();
		verifyEmbeddedTerminalRemoved();
		if (!windows) {
			const text = existsSync(rcFile) ? readFileSync(rcFile, "utf8") : "";
			if (text.includes(pathMark) || text.includes(bin))
				throw new Error(`uninstall left marked PATH block in ${rcFile}:\n${text}`);
		}
		if (guiSupported && activeGuiUnit) {
			verifyZeroGuiResidue(activeGuiUnit);
			activeGuiUnit = null;
		}
	});
	if (guiSupported) {
		step("reinstall after uninstall", () => {
			writeFileSync(join(mirror, "channel", "latest"), `${version}\n`);
			const output = installBundle(false);
			assertBrandClean(output, "reinstall");
			expectVersion(version);
			verifyEmbeddedTerminalInstalled();
			installGuiBackground();
		});
		step("final uninstall after reinstall", () => {
			const output = runWithOutput(command("pancode"), ["uninstall", "--yes"], guiEnv);
			assertBrandClean(output, "final uninstall");
			waitRemoved();
			verifyEmbeddedTerminalRemoved();
			verifyZeroGuiResidue(activeGuiUnit);
			activeGuiUnit = null;
		});
	}
	console.log(`SMOKE_OK ${target} ${version} node ${process.version}`);
} catch (error) {
	failed = true;
	console.error(`smoke: ${error.message}`);
} finally {
	if (activeGuiUnit) {
		if (existsSync(command("pancode")))
			spawnSync(command("pancode"), ["gui", "background", "uninstall"], { env: guiEnv, stdio: "ignore" });
		if (macos)
			spawnSync("launchctl", ["bootout", `gui/${process.getuid()}/${activeGuiUnit}`], {
				env: guiEnv,
				stdio: "ignore",
			});
		else if (windows)
			winTask(
				activeGuiUnit,
				"Stop-ScheduledTask -InputObject $t -ErrorAction SilentlyContinue; Unregister-ScheduledTask -InputObject $t -Confirm:$false",
			);
		else if (linux)
			spawnSync("systemctl", ["--user", "disable", "--now", "--", activeGuiUnit], { env: guiEnv, stdio: "ignore" });
	}
	await server.close();
}
process.exit(failed ? 1 : 0);
