// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { desktopArgument, desktopEntry, launcherId } from "../server/launcher/desktop-entry.js";
import { installLauncher, launcherStatus, uninstallLauncher } from "../server/launcher/install.js";
import { linuxDesktopEntryConfig, linuxPantermLauncherScript } from "../server/launcher/panterm.js";
import { formatFolderActionLabel, recentProjectFolders } from "../server/launcher/recent-folders.js";
import { findPanterm, pantermConfigDir, resolvePancodeDirs } from "../server/pancode/http-shims.js";
import { isolatePancodeEnv } from "./harness/scratch-home.js";

let envIsolated = false;
beforeEach(async (t) => {
	// Nested t.test() subtests inherit the enclosing test's isolated env instead of re-entering the env lock.
	if (envIsolated || !("after" in t)) return;
	const isolated = await isolatePancodeEnv("pancode-gui-launcher-linux-");
	envIsolated = true;
	t.after(() => {
		envIsolated = false;
		isolated.restore();
	});
});

test("Linux launcher installs absolute checkout paths, verifies ownership, and leaves changed or unrelated files alone", async (t) => {
	const prefix = await mkdtemp(join(tmpdir(), "pancode web launcher-"));
	t.after(() => rm(prefix, { recursive: true, force: true }));
	const paths = {
		node: process.execPath,
		loader: fileURLToPath(import.meta.resolve("tsx")),
		entry: fileURLToPath(new URL("../server/main.ts", import.meta.url)),
	};
	const installed = await installLauncher(prefix, paths);
	assert.equal(installed.status, "installed");
	const text = await readFile(installed.entry, "utf8");
	assert.equal(text, desktopEntry(paths));
	assert.match(text, /"--open" "--idle-exit" "60000"/);
	assert.match(text, /Terminal=false/);
	await t.test("the desktop file passes the platform validator when it is installed", (t) => {
		const validation = spawnSync("desktop-file-validate", [installed.entry], { encoding: "utf8" });
		if ((validation.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
			t.skip("desktop-file-validate is not installed");
			return;
		}
		if (validation.error) throw validation.error;
		assert.equal(validation.status, 0, validation.stderr);
	});
	assert.equal((await installLauncher(prefix, paths)).status, "installed");
	assert.equal((await launcherStatus(prefix)).status, "installed");
	await writeFile(join(installed.directory, "unrelated.desktop"), "keep");
	await writeFile(installed.entry, `${text}# User change\n`);
	assert.equal((await launcherStatus(prefix)).status, "conflict");
	await assert.rejects(uninstallLauncher(prefix), /ownership/);
	await assert.rejects(installLauncher(prefix, paths));
	await writeFile(installed.entry, text);
	assert.equal((await uninstallLauncher(prefix)).status, "absent");
	assert.equal(await readFile(join(installed.directory, "unrelated.desktop"), "utf8"), "keep");
	assert.equal((await uninstallLauncher(prefix)).status, "absent");
	const movedEntry = join(prefix, "moved.ts");
	await writeFile(movedEntry, "export {};");
	await installLauncher(prefix, { ...paths, entry: movedEntry });
	await rm(movedEntry);
	assert.equal((await launcherStatus(prefix)).status, "unavailable");
	assert.equal((await uninstallLauncher(prefix)).status, "absent");
	await symlink(join(installed.directory, "unrelated.desktop"), installed.entry);
	await assert.rejects(installLauncher(prefix, paths));
	for (const platform of ["win32", "freebsd"] as const)
		await assert.rejects(launcherStatus(prefix, platform), /Linux and macOS/);
	await assert.rejects(launcherStatus("relative"), /absolute/);
});

test("macOS launcher creates a hash-verified PanCode.app bundle and falls back to Terminal.app with the stable launcher when PanTerm.app is absent", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-macos-launcher-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const appsDir = join(root, "Applications");
	const stateDir = join(root, "background");
	const installRoot = join(root, "install");
	const versionDir = join(installRoot, "versions/0.9.5");
	const serverEntry = join(versionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const versionNode = join(versionDir, "bin/node");
	const stableBin = join(root, "bin/pancode");
	await mkdir(join(versionDir, "lib/node_modules/pancode/dist/gui"), { recursive: true });
	await mkdir(join(versionDir, "bin"), { recursive: true });
	await mkdir(join(root, "bin"), { recursive: true });
	await mkdir(stateDir, { recursive: true, mode: 0o700 });
	await writeFile(serverEntry, "export {};\n");
	await writeFile(versionNode, "#!/bin/sh\n");
	await writeFile(stableBin, "#!/bin/sh\n# pancode-installer launcher\n");
	await writeFile(
		join(installRoot, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: versionDir,
			node: versionNode,
			launcher: stableBin,
		}),
	);
	const paths = { node: versionNode, entry: serverEntry, background: stateDir };
	assert.equal((await launcherStatus(appsDir, "darwin", stateDir)).status, "absent");
	const installed = await installLauncher(appsDir, paths, "darwin", stateDir);
	assert.equal(installed.status, "installed");
	assert.equal(installed.entry, join(appsDir, "PanCode.app"));
	assert.equal(installed.manifest, join(stateDir, "macos-app.json"));
	const plist = await readFile(join(installed.entry, "Contents/Info.plist"), "utf8");
	assert.match(plist, /<key>CFBundleIdentifier<\/key>\s*<string>dev\.pancode\.PanCode<\/string>/);
	assert.match(plist, /<key>CFBundleName<\/key>\s*<string>PanCode<\/string>/);
	assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>PanCode<\/string>/);
	assert.match(plist, /<key>CFBundleIconFile<\/key>\s*<string>PanCode\.icns<\/string>/);
	assert.match(plist, /<key>LSUIElement<\/key>\s*<false\/>/);
	const icns = await readFile(join(installed.entry, "Contents/Resources/PanCode.icns"));
	assert.equal(icns.subarray(0, 4).toString("ascii"), "icns");
	assert.equal(icns.readUInt32BE(4), icns.length);
	const executable = await readFile(join(installed.entry, "Contents/MacOS/PanCode"), "utf8");
	assert.ok(executable.includes("bundle.noindex/PanTerm.app/Contents/MacOS/panterm"));
	assert.ok(!executable.includes("/Applications/PanTerm.app"));
	assert.ok(executable.includes(`exec '${stableBin}'`));
	assert.ok(executable.includes('-a Terminal "$cmd_file"'));
	assert.ok(!executable.includes(versionDir), "installer-managed app runs stable launcher, never a versioned path");
	// Tampering is detected and stops both reinstall and uninstall without deleting anything.
	await writeFile(join(installed.entry, "Contents/MacOS/PanCode"), `${executable}# user edit\n`);
	assert.equal((await launcherStatus(appsDir, "darwin", stateDir)).status, "conflict");
	await assert.rejects(uninstallLauncher(appsDir, "darwin", stateDir), /ownership/);
	await assert.rejects(installLauncher(appsDir, paths, "darwin", stateDir), /modified|verified/);
	await writeFile(join(installed.entry, "Contents/MacOS/PanCode"), executable);
	assert.equal((await uninstallLauncher(appsDir, "darwin", stateDir)).status, "absent");
	await assert.rejects(readFile(join(installed.entry, "Contents/Info.plist")), { code: "ENOENT" });
	await assert.rejects(readFile(installed.manifest), { code: "ENOENT" });
	// Reinstall after uninstall succeeds cleanly; a foreign PanCode.app without manifest is refused.
	assert.equal((await installLauncher(appsDir, paths, "darwin", stateDir)).status, "installed");
	assert.equal((await uninstallLauncher(appsDir, "darwin", stateDir)).status, "absent");
	await mkdir(installed.entry, { recursive: true });
	await assert.rejects(uninstallLauncher(appsDir, "darwin", stateDir), /ownership/);
});

test("macOS launcher selects highest complete bundle.noindex version numerically, exports home env, falls back to Terminal.app, and warns cleanly on config error", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-macos-panterm-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const appsDir = join(root, "Applications");
	const stateDir = join(root, "background");
	const fakeHome = join(root, "home");
	const fakeBin = join(root, "fake-bin");
	const installRoot = join(root, "install");
	const versionDir = join(installRoot, "versions/0.9.9");
	const serverEntry = join(versionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const versionNode = join(versionDir, "bin/node");
	const stableBin = join(root, "bin/pancode");
	const dataDir = resolvePancodeDirs().data;
	const homeOverride = process.env.PANCODE_HOME ?? "";
	const toolsPanterm = join(dataDir, "tools/panterm");
	const pantermLog = join(root, "panterm.log");
	const terminalLog = join(root, "terminal.log");
	const openLog = join(root, "open.log");
	t.after(() => rm(toolsPanterm, { recursive: true, force: true }));

	const makeHiddenBundle = async (base: string, ver: string, tag: string, withReceipt = true, useNoindex = true) => {
		const dir = join(base, ver);
		const bin = join(dir, ...(useNoindex ? ["bundle.noindex"] : []), "PanTerm.app/Contents/MacOS/panterm");
		await mkdir(join(bin, ".."), { recursive: true });
		await writeFile(
			bin,
			`#!/bin/sh\nprintf 'TAG=%s CWD=%s HOME_ENV=%s DATA=%s ARGS=%s\\n' '${tag}' "$PWD" "\${PANCODE_HOME:-}" "\${PANCODE_DATA_DIR:-}" "$*" > '${pantermLog}'\n`,
			{ mode: 0o755 },
		);
		if (withReceipt) {
			await writeFile(join(dir, "pancode-install.json"), JSON.stringify({ schema: 1, owner: "pancode", version: ver }));
		}
		return bin;
	};

	await mkdir(join(versionDir, "lib/node_modules/pancode/dist/gui"), { recursive: true });
	await mkdir(join(versionDir, "bin"), { recursive: true });
	await mkdir(join(root, "bin"), { recursive: true });
	await mkdir(fakeHome, { recursive: true });
	await mkdir(fakeBin, { recursive: true });
	await mkdir(stateDir, { recursive: true, mode: 0o700 });
	await writeFile(serverEntry, "export {};\n");
	await writeFile(versionNode, "#!/bin/sh\n");
	await writeFile(
		stableBin,
		`#!/bin/sh\nprintf 'CWD=%s HOME_ENV=%s DATA=%s ARGS=%s\\n' "$PWD" "\${PANCODE_HOME:-}" "\${PANCODE_DATA_DIR:-}" "$*" > '${terminalLog}'\n`,
		{ mode: 0o755 },
	);
	await writeFile(
		join(fakeBin, "open"),
		`#!/bin/sh\nprintf '%s\\n' "$*" > '${openLog}'\n# Simulate Terminal.app executing the .command file in a clean env\nenv -i HOME="$HOME" PATH="/usr/bin:/bin" "$3"\n`,
		{ mode: 0o755 },
	);
	await writeFile(
		join(installRoot, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: versionDir,
			node: versionNode,
			launcher: stableBin,
		}),
	);

	// A visible copy in ~/Applications and a copy on PATH are both ignored on darwin.
	const visibleCopy = join(appsDir, "PanTerm.app/Contents/MacOS/panterm");
	await mkdir(join(appsDir, "PanTerm.app/Contents/MacOS"), { recursive: true });
	await writeFile(visibleCopy, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
	await writeFile(join(fakeBin, "panterm"), "#!/bin/sh\nexit 98\n", { mode: 0o755 });
	const darwinEnv = { HOME: fakeHome, PANCODE_DATA_DIR: dataDir, PATH: `${fakeBin}:/usr/bin:/bin` };
	assert.equal(findPanterm({ platform: "darwin", env: darwinEnv }), null);

	// Installing PanCode.app while the hidden bundle is absent still writes config + themes.
	// Export both PANCODE_HOME (from tmp-root) and an explicit PANCODE_DATA_DIR into the script.
	const defaultConfigDir = pantermConfigDir();
	const paths = { node: versionNode, entry: serverEntry, background: stateDir };
	const prevDataDirEnv = process.env.PANCODE_DATA_DIR;
	process.env.PANCODE_DATA_DIR = dataDir;
	let installed: Awaited<ReturnType<typeof installLauncher>>;
	try {
		installed = await installLauncher(appsDir, paths, "darwin", stateDir);
	} finally {
		if (prevDataDirEnv === undefined) delete process.env.PANCODE_DATA_DIR;
		else process.env.PANCODE_DATA_DIR = prevDataDirEnv;
	}
	assert.equal(installed.status, "installed");
	const configToml = await readFile(join(defaultConfigDir, "config.toml"), "utf8");
	assert.ok(configToml.includes(stableBin), configToml);
	assert.ok(await readFile(join(defaultConfigDir, "themes/pancode-dark.toml"), "utf8"));
	assert.ok(await readFile(join(defaultConfigDir, "themes/pancode-light.toml"), "utf8"));

	const appExec = join(installed.entry, "Contents/MacOS/PanCode");
	// Finder launches without PANCODE_DATA_DIR in env; the script exports the install-time home env.
	const finderEnv = { HOME: fakeHome, TMPDIR: `${root}/`, PATH: `${fakeBin}:/usr/bin:/bin` };

	// Populate multiple versions, a half-installed higher version (no receipt), a plain non-.noindex bundle,
	// and a malformed directory name: both findPanterm and the launcher script must pick 0.5.32-10.
	await makeHiddenBundle(toolsPanterm, "0.5.9-1", "0.5.9-1", true, true);
	await makeHiddenBundle(toolsPanterm, "0.5.32-1", "0.5.32-1", true, true);
	await makeHiddenBundle(toolsPanterm, "0.5.32-2", "0.5.32-2", true, true);
	const expectedBin = await makeHiddenBundle(toolsPanterm, "0.5.32-10", "0.5.32-10", true, true);
	await makeHiddenBundle(toolsPanterm, "0.9.0-1", "half-installed", false, true);
	await makeHiddenBundle(toolsPanterm, "0.8.0-1", "plain-layout", true, false);
	await makeHiddenBundle(toolsPanterm, "0.99.0.extra", "bad-name", true, true);

	assert.equal(findPanterm({ platform: "darwin", env: darwinEnv }), expectedBin);

	const runMulti = spawnSync(appExec, ["-psn_0_12345"], { cwd: "/", env: finderEnv, encoding: "utf8" });
	assert.equal(runMulti.status, 0, runMulti.stderr);
	assert.equal(
		await readFile(pantermLog, "utf8"),
		`TAG=0.5.32-10 CWD=${fakeHome} HOME_ENV=${homeOverride} DATA=${dataDir} ARGS=--config-dir ${defaultConfigDir}\n`,
	);

	// Relative PANCODE_PROGRAMS_DIR is ignored; absolute PANCODE_PROGRAMS_DIR wins.
	const overrideRoot = join(root, "override tools");
	const overrideBin = await makeHiddenBundle(join(overrideRoot, "panterm"), "0.5.32-1", "override", true, true);
	assert.equal(
		findPanterm({ platform: "darwin", env: { ...darwinEnv, PANCODE_PROGRAMS_DIR: "rel/tools" } }),
		expectedBin,
	);
	assert.equal(
		findPanterm({ platform: "darwin", env: { ...darwinEnv, PANCODE_PROGRAMS_DIR: overrideRoot } }),
		overrideBin,
	);

	const runRelOverride = spawnSync(appExec, [], {
		cwd: "/",
		env: { ...finderEnv, PANCODE_PROGRAMS_DIR: "rel/tools" },
		encoding: "utf8",
	});
	assert.equal(runRelOverride.status, 0, runRelOverride.stderr);
	assert.match(await readFile(pantermLog, "utf8"), /^TAG=0\.5\.32-10 /);

	const runAbsOverride = spawnSync(appExec, [], {
		cwd: "/",
		env: { ...finderEnv, PANCODE_PROGRAMS_DIR: overrideRoot },
		encoding: "utf8",
	});
	assert.equal(runAbsOverride.status, 0, runAbsOverride.stderr);
	assert.match(await readFile(pantermLog, "utf8"), /^TAG=override /);

	// Remove hidden bundles without rerunning install: PanCode.app falls back to Terminal.app running pancode
	// and exports the install-time home env inside PanCode.command.
	await rm(toolsPanterm, { recursive: true, force: true });
	assert.equal(findPanterm({ platform: "darwin", env: darwinEnv }), null);
	const runFallback = spawnSync(appExec, ["-psn_0_12345"], { cwd: "/", env: finderEnv, encoding: "utf8" });
	assert.equal(runFallback.status, 0, runFallback.stderr);
	const openArgs = await readFile(openLog, "utf8");
	assert.match(openArgs, /^-a Terminal .+PanCode\.command\n$/);
	assert.equal(await readFile(terminalLog, "utf8"), `CWD=${fakeHome} HOME_ENV=${homeOverride} DATA=${dataDir} ARGS=\n`);

	// Config write failure warns saying 'terminal settings' without leaking the path or internal names,
	// and still installs PanCode.app.
	const badConfigFile = join(root, "not-a-dir");
	await writeFile(badConfigFile, "blocker");
	const warnApps = join(root, "WarnApplications");
	const warnState = join(root, "warn-bg");
	await mkdir(warnState, { recursive: true, mode: 0o700 });
	const badConfigPath = join(badConfigFile, "panterm");
	const loggedErrors: string[] = [];
	const origError = console.error;
	console.error = (...args: unknown[]) => {
		loggedErrors.push(args.map(String).join(" "));
	};
	try {
		const warnInstalled = await installLauncher(
			warnApps,
			{ ...paths, background: warnState, pantermConfig: badConfigPath },
			"darwin",
			warnState,
		);
		assert.equal(warnInstalled.status, "installed");
	} finally {
		console.error = origError;
	}
	const stderrText = loggedErrors.join("\n");
	assert.match(stderrText, /Could not write terminal settings/);
	assert.doesNotMatch(stderrText, /panterm|herdr|\brio\b/i);
	assert.ok(!stderrText.includes(badConfigPath), `warning leaked config path: ${stderrText}`);
});

test("a symlink at the desktop entry is named with its next step and neither followed nor removed", async (t) => {
	const prefix = await mkdtemp(join(tmpdir(), "pancode web launcher-"));
	t.after(() => rm(prefix, { recursive: true, force: true }));
	const directory = join(prefix, "applications");
	const entry = join(directory, `${launcherId}.desktop`);
	const target = join(prefix, "elsewhere.desktop");
	await mkdir(directory);
	await writeFile(target, "[Desktop Entry]\n");
	await symlink(target, entry);
	await assert.rejects(
		installLauncher(prefix, {
			node: process.execPath,
			entry: fileURLToPath(new URL("../server/main.ts", import.meta.url)),
		}),
		(error: Error) => error.message.startsWith(`${entry}: `) && error.message.includes(`move it out of ${directory}`),
	);
	assert.equal(await readlink(entry), target);
	assert.equal(await readFile(target, "utf8"), "[Desktop Entry]\n");
});

test("an unreadable applications directory is reported with its path and cause, not as a file to move", {
	skip: process.getuid?.() === 0,
}, async (t) => {
	const prefix = await mkdtemp(join(tmpdir(), "pancode web launcher-"));
	const directory = join(prefix, "applications");
	await mkdir(directory, { mode: 0o000 });
	t.after(async () => {
		await chmod(directory, 0o700);
		await rm(prefix, { recursive: true, force: true });
	});
	const entry = join(directory, `${launcherId}.desktop`);
	await assert.rejects(launcherStatus(prefix), (error: Error) => {
		assert.ok(error.message.startsWith(`PanCode could not read ${entry}: `), error.message);
		assert.match(error.message, /EACCES/);
		assert.doesNotMatch(error.message, /move it/);
		return true;
	});
});

test("desktop quoting survives GLib parsing of spaces, quotes, backslashes, dollar and percent field codes", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pancode-web-launcher-quoting-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const entry = join(dir, 'entry "quote" $literal `tick` %f \\ file.cjs');
	await writeFile(
		entry,
		'require("node:fs").writeFileSync(process.env.QUOTING_LOG, JSON.stringify(process.argv.slice(2)))',
	);
	const paths = { node: process.execPath, loader: "/not-used", entry };
	const desktop = desktopEntry(paths).replace(`${desktopArgument("--import")} ${desktopArgument(paths.loader)} `, "");
	const file = join(dir, "quoting.desktop"),
		log = join(dir, "args.json");
	await writeFile(file, desktop);
	const launch = spawnSync("gio", ["launch", file], {
		cwd: "/",
		env: { ...process.env, QUOTING_LOG: log },
		encoding: "utf8",
	});
	if ((launch.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
		t.skip("GLib gio is not installed");
		return;
	}
	if (launch.error) throw launch.error;
	assert.equal(launch.status, 0, launch.stderr);
	for (let i = 0; i < 3000; i++) {
		try {
			assert.deepEqual(JSON.parse(await readFile(log, "utf8")), ["--open", "--idle-exit", "60000"]);
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.fail("GLib did not execute the entry with literal special characters");
});

test("concurrent desktop installs leave one owned entry and give a useful retry error", async (t) => {
	const prefix = await mkdtemp(join(tmpdir(), "pancode-launcher-race-"));
	t.after(() => rm(prefix, { recursive: true, force: true }));
	const paths = { node: process.execPath, entry: fileURLToPath(new URL("../server/main.ts", import.meta.url)) };
	const results = await Promise.allSettled(Array.from({ length: 8 }, () => installLauncher(prefix, paths)));
	assert.ok(results.some((result) => result.status === "fulfilled"));
	for (const result of results)
		if (result.status === "rejected") {
			assert.match(String(result.reason), /Another launcher installation|then run this command again/);
			assert.doesNotMatch(String(result.reason), /EEXIST/);
		}
	assert.equal((await launcherStatus(prefix)).status, "installed");
});

test("Linux stable launcher runs embedded terminal across version bumps and falls back to default terminal on removal (I-6 e)", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-linux-fallback-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cfgDir = join(root, "state", "panterm");
	const toolsDir = join(root, "data", "tools");
	const binDir = join(root, "bin");
	const logFile = join(root, "launch.log");
	await mkdir(cfgDir, { recursive: true });
	await mkdir(binDir, { recursive: true });
	await writeFile(join(cfgDir, "config.toml"), 'theme = "pancode-dark"\n');
	const scriptPath = join(cfgDir, "launch.sh");
	const pancodeCmd = [join(binDir, "pancode")];
	await writeFile(scriptPath, linuxPantermLauncherScript(cfgDir, pancodeCmd, toolsDir), { mode: 0o755 });
	await chmod(scriptPath, 0o755);

	const writeStub = async (file: string, label: string) => {
		await mkdir(join(file, ".."), { recursive: true });
		await writeFile(file, `#!/bin/sh\nprintf '%s|%s\\n' '${label}' "$*" > "$LAUNCH_LOG"\n`, { mode: 0o755 });
		await chmod(file, 0o755);
	};
	const v1 = join(toolsDir, "panterm", "0.5.9", "panterm");
	const v2 = join(toolsDir, "panterm", "0.5.32", "panterm");
	await writeStub(v1, "panterm-0.5.9");
	await writeStub(v2, "panterm-0.5.32");
	const fakeTerm = join(binDir, "xdg-terminal-exec");
	await writeStub(fakeTerm, "xdg-term");
	const env = { PATH: `${binDir}:/usr/bin:/bin`, LAUNCH_LOG: logFile };

	// 1. Portable numeric version sort picks 0.5.32 over coexisting 0.5.9 (no sort -V / lexicographic regression).
	let run = spawnSync("/bin/sh", [scriptPath], { env, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	assert.equal((await readFile(logFile, "utf8")).trim(), `panterm-0.5.32|--config-dir ${cfgDir}`);

	// 2. Version bump with hyphen revision (0.5.32-10 over coexisting 0.5.32-2) + prune works without reinstalling.
	const v2rev2 = join(toolsDir, "panterm", "0.5.32-2", "panterm");
	const v2rev10 = join(toolsDir, "panterm", "0.5.32-10", "panterm");
	await writeStub(v2rev2, "panterm-v2");
	await writeStub(v2rev10, "panterm-v10");
	await rm(join(toolsDir, "panterm", "0.5.9"), { recursive: true, force: true });
	run = spawnSync("/bin/sh", [scriptPath], { env, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	assert.equal((await readFile(logFile, "utf8")).trim(), `panterm-v10|--config-dir ${cfgDir}`);

	// 3. Removing embedded terminal completely falls back to the default terminal running PanCode, no reinstall (I-6 e).
	await rm(join(toolsDir, "panterm"), { recursive: true, force: true });
	run = spawnSync("/bin/sh", [scriptPath], { env, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	assert.equal((await readFile(logFile, "utf8")).trim(), `xdg-term|-- ${pancodeCmd[0]}`);

	// 4. tilix uses -x, lxterminal receives one shell-quoted string, and no-terminal notifies before exit 127.
	const tilixBin = join(root, "tilix-bin");
	await writeStub(join(tilixBin, "tilix"), "tilix");
	run = spawnSync("/bin/sh", [scriptPath], {
		env: { PATH: tilixBin, LAUNCH_LOG: logFile },
		encoding: "utf8",
	});
	assert.equal(run.status, 0, run.stderr);
	assert.equal((await readFile(logFile, "utf8")).trim(), `tilix|-x ${pancodeCmd[0]}`);

	const lxBin = join(root, "lx-bin");
	await mkdir(lxBin, { recursive: true });
	await writeFile(join(lxBin, "lxterminal"), `#!/bin/sh\nprintf '%d|%s|%s\\n' "$#" "$1" "$2" > "$LAUNCH_LOG"\n`, {
		mode: 0o755,
	});
	await chmod(join(lxBin, "lxterminal"), 0o755);
	const spacedScript = join(cfgDir, "launch-spaced.sh");
	const spacedCmd = [join(root, "my dir", "it's", "pancode"), "--flag"];
	await writeFile(spacedScript, linuxPantermLauncherScript(cfgDir, spacedCmd, toolsDir), { mode: 0o755 });
	await chmod(spacedScript, 0o755);
	run = spawnSync("/bin/sh", [spacedScript], {
		env: { PATH: lxBin, LAUNCH_LOG: logFile },
		encoding: "utf8",
	});
	assert.equal(run.status, 0, run.stderr);
	assert.equal((await readFile(logFile, "utf8")).trim(), `2|-e|'${join(root, "my dir", "it")}'\\''s/pancode' '--flag'`);

	const notifyBin = join(root, "notify-bin");
	await writeStub(join(notifyBin, "notify-send"), "notify");
	run = spawnSync("/bin/sh", [scriptPath], {
		env: { PATH: notifyBin, LAUNCH_LOG: logFile },
		encoding: "utf8",
	});
	assert.equal(run.status, 127);
	const notifyLine = (await readFile(logFile, "utf8")).trim();
	assert.match(notifyLine, /^notify\|PanCode PanCode could not find a terminal emulator to open\.$/u);
	assert.doesNotMatch(notifyLine, /panterm|herdr|\brio\b/iu);

	// 5. installLauncher hash-records launch.sh; tampering it flags conflict and prevents unlink on uninstall.
	const prefix = join(root, "share");
	const dummyEntry = join(root, "server.js");
	await writeFile(dummyEntry, "export {};\n");
	await installLauncher(prefix, { node: process.execPath, entry: dummyEntry, pantermLauncher: scriptPath }, "linux");
	assert.equal((await launcherStatus(prefix, "linux")).status, "installed");
	await writeFile(scriptPath, "#!/bin/sh\necho tampered\n", { mode: 0o755 });
	assert.equal((await launcherStatus(prefix, "linux")).status, "conflict");
	await assert.rejects(uninstallLauncher(prefix, "linux"), /ownership could not be verified/i);
	assert.equal((await readFile(scriptPath, "utf8")).trim(), "#!/bin/sh\necho tampered");

	// 6. User-clean error wording when only one embedded terminal field is supplied (04:1x invisible-PanTerm rule).
	assert.throws(
		() => desktopEntry({ node: "/usr/bin/node", entry: "/srv/main.js", panterm: "/usr/bin/panterm" }),
		(error: Error) => !/panterm|herdr|\brio\b/iu.test(error.message),
	);
});

test("Linux Desktop Actions register New PanCode window, Open a folder…, and recent folders with validator pass, launcher options, hash ownership, and uninstall", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-linux-actions-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const stateDir = join(root, "state");
	const workApi = join(root, "work", "api");
	const personalApi = join(root, "personal", "api");
	const spacedProj = join(root, "my 'cool' project");
	const deletedProj = join(root, "deleted-proj");
	await mkdir(workApi, { recursive: true });
	await mkdir(personalApi, { recursive: true });
	await mkdir(spacedProj, { recursive: true });
	await mkdir(join(stateDir, "gui"), { recursive: true });

	// Seed gui/workspaces.json + session ledger with overlapping, deleted, and hash-mismatched entries.
	const { createHash } = await import("node:crypto");
	const bucketFor = (dir: string) => createHash("sha256").update(dir).digest("hex").slice(0, 16);
	// A symlink whose resolved target contains a control character must be skipped without failing install.
	const ctrlTarget = join(root, "bad\x1ftarget");
	const ctrlSymlink = join(root, "innocent-link");
	await mkdir(ctrlTarget, { recursive: true });
	await symlink(ctrlTarget, ctrlSymlink);
	await writeFile(
		join(stateDir, "gui", "workspaces.json"),
		JSON.stringify([
			{ id: "1", path: workApi, name: "api", openedAt: "2026-12-07T10:00:00.000Z" },
			{ id: "2", path: deletedProj, name: "deleted", openedAt: "2026-12-07T12:00:00.000Z" },
			{ id: "3", path: "/bad\ncontrol", name: "bad", openedAt: "2026-12-07T13:00:00.000Z" },
			{ id: "4", path: ctrlSymlink, name: "symlink-to-ctrl", openedAt: "2026-12-07T15:00:00.000Z" },
		]),
	);
	const sess1 = join(stateDir, "sessions", bucketFor(spacedProj), "s1");
	const sess2 = join(stateDir, "sessions", bucketFor(personalApi), "s2");
	const badBucket = join(stateDir, "sessions", "0123456789abcdef", "s3");
	await mkdir(sess1, { recursive: true });
	await mkdir(sess2, { recursive: true });
	await mkdir(badBucket, { recursive: true });
	await writeFile(
		join(sess1, "meta.json"),
		JSON.stringify({ id: "s1", cwd: spacedProj, createdAt: "2026-12-07T11:00:00.000Z", endedAt: null }),
	);
	await writeFile(
		join(sess2, "meta.json"),
		JSON.stringify({ id: "s2", cwd: personalApi, createdAt: "2026-12-07T09:00:00.000Z", endedAt: null }),
	);
	await writeFile(
		join(badBucket, "meta.json"),
		JSON.stringify({ id: "s3", cwd: root, createdAt: "2026-12-07T14:00:00.000Z", endedAt: null }),
	);

	const recent = await recentProjectFolders({ stateDir });
	assert.deepEqual(recent, [spacedProj, workApi, personalApi]);
	assert.equal(formatFolderActionLabel(workApi, recent), "api (work)");
	assert.equal(formatFolderActionLabel(personalApi, recent), "api (personal)");
	assert.equal(formatFolderActionLabel(spacedProj, recent), "my 'cool' project");

	// Install Linux desktop entry with Desktop Actions through linuxDesktopEntryConfig + installLauncher.
	const prefix = join(root, "share");
	const installRoot = join(root, "install");
	const versionDir = join(installRoot, "versions/0.9.9");
	const serverEntry = join(versionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const versionNode = join(versionDir, "bin/node");
	const stableBin = join(root, "bin/pancode");
	await mkdir(join(versionDir, "lib/node_modules/pancode/dist/gui"), { recursive: true });
	await mkdir(join(versionDir, "bin"), { recursive: true });
	await mkdir(join(root, "bin"), { recursive: true });
	await writeFile(serverEntry, "export {};\n");
	await writeFile(versionNode, "#!/bin/sh\n", { mode: 0o755 });
	await chmod(versionNode, 0o755);
	await writeFile(stableBin, "#!/bin/sh\n", { mode: 0o755 });
	await chmod(stableBin, 0o755);
	await writeFile(
		join(installRoot, "install.json"),
		JSON.stringify({ schema: 3, kind: "pancode-installer", current: versionDir, node: versionNode, launcher: stableBin }),
	);

	const desktopCfg = await linuxDesktopEntryConfig({ node: versionNode, entry: serverEntry }, { stateDir });
	assert.deepEqual(desktopCfg.recentFolders, [spacedProj, workApi, personalApi]);
	const installed = await installLauncher(
		prefix,
		desktopCfg.paths,
		"linux",
		undefined,
		desktopCfg.publish,
		desktopCfg.recentFolders,
	);
	assert.equal(installed.status, "installed");
	const desktopText = await readFile(installed.entry, "utf8");
	assert.match(desktopText, /^Actions=new-window;open-folder;recent-0;recent-1;recent-2;$/mu);
	assert.match(desktopText, /\[Desktop Action new-window\]\nName=New PanCode window\nExec=.* "--new-window"/u);
	assert.match(desktopText, /\[Desktop Action open-folder\]\nName=Open a folder\u2026\nExec=.* "--pick-folder"/u);
	assert.match(desktopText, /\[Desktop Action recent-0\]\nName=my 'cool' project\nExec=.* "--dir" /u);
	assert.match(desktopText, /\[Desktop Action recent-1\]\nName=api \(work\)\nExec=.* "--dir" /u);
	assert.match(desktopText, /\[Desktop Action recent-2\]\nName=api \(personal\)\nExec=.* "--dir" /u);
	for (const line of desktopText.split("\n").filter((entry) => entry.startsWith("Name="))) {
		assert.doesNotMatch(line, /panterm|herdr|\brio\b/iu, `visible label must never leak terminal name: ${line}`);
	}

	const validation = spawnSync("desktop-file-validate", [installed.entry], { encoding: "utf8" });
	if ((validation.error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
		if (validation.error) throw validation.error;
		assert.equal(validation.status, 0, validation.stderr);
	}

	// Verify launch.sh --new-window, --dir (with spaces/apostrophe + missing dir fallback), and --pick-folder (zenity/kdialog/cancel/missing).
	const cfgDir = join(root, "pt-cfg");
	const toolsDir = join(root, "pt-tools");
	const binDir = join(root, "fake-bin");
	const logFile = join(root, "action.log");
	await mkdir(join(toolsDir, "panterm", "0.5.32"), { recursive: true });
	await mkdir(cfgDir, { recursive: true });
	await mkdir(binDir, { recursive: true });
	await writeFile(join(cfgDir, "config.toml"), 'theme = "pancode-dark"\n');
	await writeFile(
		join(toolsDir, "panterm", "0.5.32", "panterm"),
		`#!/bin/sh\nprintf 'PWD=%s|ARGS=%s\\n' "$PWD" "$*" > "$LAUNCH_LOG"\n`,
		{ mode: 0o755 },
	);
	await chmod(join(toolsDir, "panterm", "0.5.32", "panterm"), 0o755);
	const launchSh = join(cfgDir, "launch.sh");
	await writeFile(launchSh, linuxPantermLauncherScript(cfgDir, [stableBin], toolsDir), { mode: 0o755 });
	await chmod(launchSh, 0o755);

	let res = spawnSync("/bin/sh", [launchSh, "--new-window"], {
		env: { PATH: `${binDir}:/usr/bin:/bin`, LAUNCH_LOG: logFile },
		encoding: "utf8",
	});
	assert.equal(res.status, 0, res.stderr);
	assert.match(await readFile(logFile, "utf8"), new RegExp(`ARGS=--config-dir ${cfgDir}$`, "m"));

	res = spawnSync("/bin/sh", [launchSh, "--dir", spacedProj], {
		env: { PATH: `${binDir}:/usr/bin:/bin`, LAUNCH_LOG: logFile },
		encoding: "utf8",
	});
	assert.equal(res.status, 0, res.stderr);
	assert.equal(
		(await readFile(logFile, "utf8")).trim(),
		`PWD=${spacedProj}|ARGS=--config-dir ${cfgDir} --working-dir ${spacedProj}`,
	);

	// Missing directory emits a one-line notice and falls back without --working-dir instead of failing.
	res = spawnSync("/bin/sh", [launchSh, "--dir", deletedProj], {
		env: { PATH: `${binDir}:/usr/bin:/bin`, LAUNCH_LOG: logFile },
		encoding: "utf8",
	});
	assert.equal(res.status, 0, res.stderr);
	assert.match(res.stderr, /Folder no longer exists:/u);
	assert.doesNotMatch(res.stderr, /panterm|herdr|\brio\b/iu);
	assert.doesNotMatch(await readFile(logFile, "utf8"), /--working-dir/);

	// --pick-folder with zenity returning a folder, then cancelling.
	const zenityStub = join(binDir, "zenity");
	await writeFile(zenityStub, `#!/bin/sh\nprintf '%s\\n' "$PICK_RESULT"\nexit "\${PICK_CODE:-0}"\n`, { mode: 0o755 });
	await chmod(zenityStub, 0o755);
	res = spawnSync("/bin/sh", [launchSh, "--pick-folder"], {
		env: { PATH: `${binDir}:/usr/bin:/bin`, LAUNCH_LOG: logFile, PICK_RESULT: workApi, PICK_CODE: "0" },
		encoding: "utf8",
	});
	assert.equal(res.status, 0, res.stderr);
	assert.equal(
		(await readFile(logFile, "utf8")).trim(),
		`PWD=${workApi}|ARGS=--config-dir ${cfgDir} --working-dir ${workApi}`,
	);
	await rm(logFile);
	res = spawnSync("/bin/sh", [launchSh, "--pick-folder"], {
		env: { PATH: `${binDir}:/usr/bin:/bin`, LAUNCH_LOG: logFile, PICK_RESULT: "", PICK_CODE: "1" },
		encoding: "utf8",
	});
	assert.equal(res.status, 0);
	await assert.rejects(readFile(logFile), { code: "ENOENT" });

	// Without zenity or kdialog, --pick-folder notifies cleanly without PanTerm wording.
	const emptyBin = join(root, "empty-bin");
	await mkdir(emptyBin, { recursive: true });
	await writeFile(join(emptyBin, "notify-send"), `#!/bin/sh\nprintf '%s|%s\\n' "$1" "$2" > "$LAUNCH_LOG"\n`, {
		mode: 0o755,
	});
	await chmod(join(emptyBin, "notify-send"), 0o755);
	res = spawnSync("/bin/sh", [launchSh, "--pick-folder"], {
		env: { PATH: emptyBin, LAUNCH_LOG: logFile },
		encoding: "utf8",
	});
	assert.equal(res.status, 1);
	const pickNotify = (await readFile(logFile, "utf8")).trim();
	assert.match(pickNotify, /^PanCode\|Install zenity or kdialog/u);
	assert.doesNotMatch(pickNotify, /panterm|herdr|\brio\b/iu);

	// Hash-verified ownership on Desktop Actions: tampering blocks reinstall/uninstall; restoring allows refresh + clean uninstall.
	await writeFile(installed.entry, desktopText.replace("New PanCode window", "Tampered"));
	assert.equal((await launcherStatus(prefix, "linux")).status, "conflict");
	await assert.rejects(uninstallLauncher(prefix, "linux"), /ownership/i);
	await assert.rejects(installLauncher(prefix, desktopCfg.paths, "linux", undefined, undefined, [workApi]));
	await writeFile(installed.entry, desktopText);
	// Passing a symlink to a control-character folder directly into installLauncher skips it instead of failing.
	const refreshed = await installLauncher(prefix, desktopCfg.paths, "linux", undefined, undefined, [
		ctrlSymlink,
		workApi,
	]);
	assert.equal(refreshed.status, "installed");
	assert.match(await readFile(installed.entry, "utf8"), /^Actions=new-window;open-folder;recent-0;$/mu);

	// An untouched pre-actions entry from an earlier PanCode build stays owned ("installed") and upgrades in place.
	const manifestObj = JSON.parse(await readFile(installed.manifest, "utf8")) as {
		version: number;
		owner: string;
		sha256: string;
		pantermLauncherSha256?: string;
		launch: Parameters<typeof desktopEntry>[0];
	};
	const legacyEntry = desktopEntry(manifestObj.launch, { includeActions: false });
	assert.ok(!legacyEntry.includes("Actions="));
	await writeFile(installed.entry, legacyEntry);
	await writeFile(
		installed.manifest,
		`${JSON.stringify({
			version: 1,
			owner: manifestObj.owner,
			sha256: createHash("sha256").update(legacyEntry).digest("hex"),
			...(manifestObj.pantermLauncherSha256 ? { pantermLauncherSha256: manifestObj.pantermLauncherSha256 } : {}),
			launch: manifestObj.launch,
		})}\n`,
	);
	assert.equal((await launcherStatus(prefix, "linux")).status, "installed");
	const upgraded = await installLauncher(prefix, desktopCfg.paths, "linux", undefined, undefined, [workApi]);
	assert.equal(upgraded.status, "installed");
	assert.match(await readFile(installed.entry, "utf8"), /^Actions=new-window;open-folder;recent-0;$/mu);

	assert.equal((await uninstallLauncher(prefix, "linux")).status, "absent");
	await assert.rejects(readFile(installed.entry), { code: "ENOENT" });
	await assert.rejects(readFile(installed.manifest), { code: "ENOENT" });
	if (desktopCfg.paths.pantermLauncher)
		await assert.rejects(readFile(desktopCfg.paths.pantermLauncher), { code: "ENOENT" });
});

test(
	"Linux launcher refreshes a verified desktop entry across versions of the same native install root",
	{ skip: process.platform !== "linux" },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pancode-launcher-native-refresh-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const prefix = join(root, "xdg-data");
		const makeNativeVersion = async (installRoot: string, version: string) => {
			const verDir = join(installRoot, "versions", version);
			const node = join(verDir, "bin", "node");
			const entry = join(verDir, "lib", "node_modules", "pancode", "dist", "gui", "server.js");
			await mkdir(join(verDir, "bin"), { recursive: true });
			await mkdir(join(verDir, "lib", "node_modules", "pancode", "dist", "gui"), { recursive: true });
			await writeFile(node, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			await writeFile(entry, "// stub\n");
			return { verDir, node, entry };
		};

		const installRoot = join(root, "pancode-install");
		const v098 = await makeNativeVersion(installRoot, "0.9.8");
		const v099 = await makeNativeVersion(installRoot, "0.9.9-rc.1");
		await writeFile(
			join(installRoot, "install.json"),
			`${JSON.stringify({
				schema: 3,
				kind: "pancode-installer",
				node: v099.node,
				nodeVersion: "24.22.3",
				nodeBuild: "linux-x64",
				current: v099.verDir,
				previous: v098.verDir,
				launcher: join(root, "bin", "pancode"),
				channel: "beta",
			})}\n`,
		);

		const installed = await installLauncher(prefix, { node: v098.node, entry: v098.entry }, "linux");
		assert.equal(installed.status, "installed");
		assert.match(await readFile(installed.entry, "utf8"), /versions\/0\.9\.8/);

		const refreshed = await installLauncher(prefix, { node: v099.node, entry: v099.entry }, "linux");
		assert.equal(refreshed.status, "installed");
		assert.match(await readFile(refreshed.entry, "utf8"), /versions\/0\.9\.9-rc\.1/);

		const otherRoot = join(root, "other-install");
		const foreign = await makeNativeVersion(otherRoot, "0.9.9-rc.1");
		await writeFile(
			join(otherRoot, "install.json"),
			`${JSON.stringify({
				schema: 3,
				kind: "pancode-installer",
				node: foreign.node,
				nodeVersion: "24.22.3",
				nodeBuild: "linux-x64",
				current: foreign.verDir,
				previous: "",
				launcher: join(root, "other-bin", "pancode"),
				channel: "beta",
			})}\n`,
		);
		await assert.rejects(installLauncher(prefix, { node: foreign.node, entry: foreign.entry }, "linux"));
	},
);
