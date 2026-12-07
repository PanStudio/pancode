// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { desktopArgument, desktopEntry, launcherId } from "../server/launcher/desktop-entry.js";
import { installLauncher, launcherStatus, uninstallLauncher } from "../server/launcher/install.js";
import { findMacosPanterm } from "../server/launcher/macos-app.js";
import { linuxPantermLauncherScript } from "../server/launcher/panterm.js";
import { pantermConfigDir, resolvePancodeDirs } from "../server/pancode/http-shims.js";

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

test("macOS launcher discovers hidden PanTerm.app under data/tools, writes config even when absent, opens it, and falls back to Terminal.app if removed", async (t) => {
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
	const hiddenRoot = join(dataDir, "tools/panterm/0.5.32-1");
	const pantermApp = join(hiddenRoot, "bundle.noindex/PanTerm.app");
	const pantermBin = join(pantermApp, "Contents/MacOS/panterm");
	const pantermLog = join(root, "panterm.log");
	const terminalLog = join(root, "terminal.log");
	const openLog = join(root, "open.log");
	t.after(() => rm(join(dataDir, "tools/panterm"), { recursive: true, force: true }));
	await mkdir(join(versionDir, "lib/node_modules/pancode/dist/gui"), { recursive: true });
	await mkdir(join(versionDir, "bin"), { recursive: true });
	await mkdir(join(root, "bin"), { recursive: true });
	await mkdir(fakeHome, { recursive: true });
	await mkdir(fakeBin, { recursive: true });
	await mkdir(stateDir, { recursive: true, mode: 0o700 });
	await writeFile(serverEntry, "export {};\n");
	await writeFile(versionNode, "#!/bin/sh\n");
	await writeFile(stableBin, `#!/bin/sh\nprintf 'CWD=%s ARGS=%s\\n' "$PWD" "$*" > '${terminalLog}'\n`, { mode: 0o755 });
	await writeFile(
		join(fakeBin, "open"),
		`#!/bin/sh\nprintf '%s\\n' "$*" > '${openLog}'\n# Simulate Terminal.app executing the .command file\nexec "$3"\n`,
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

	// A PanTerm.app in ~/Applications is ignored (PanTerm lives hidden under <data>/tools/panterm/<version>/).
	const visibleCopy = join(appsDir, "PanTerm.app/Contents/MacOS/panterm");
	await mkdir(join(appsDir, "PanTerm.app/Contents/MacOS"), { recursive: true });
	await writeFile(visibleCopy, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
	assert.equal(await findMacosPanterm(dataDir, { HOME: fakeHome }), null);

	// Installing PanCode.app while hidden PanTerm.app is absent still writes config + themes.
	const defaultConfigDir = pantermConfigDir();
	const paths = { node: versionNode, entry: serverEntry, background: stateDir };
	const installed = await installLauncher(appsDir, paths, "darwin", stateDir);
	assert.equal(installed.status, "installed");
	const configToml = await readFile(join(defaultConfigDir, "config.toml"), "utf8");
	assert.ok(configToml.includes(stableBin), configToml);
	assert.ok(await readFile(join(defaultConfigDir, "themes/pancode-dark.toml"), "utf8"));
	assert.ok(await readFile(join(defaultConfigDir, "themes/pancode-light.toml"), "utf8"));

	const appExec = join(installed.entry, "Contents/MacOS/PanCode");
	const env = { HOME: fakeHome, TMPDIR: `${root}/`, PATH: `${fakeBin}:/usr/bin:/bin` };

	// Dropping hidden PanTerm.app in AFTER PanCode.app install launches it immediately without reinstalling.
	await mkdir(join(pantermApp, "Contents/MacOS"), { recursive: true });
	await writeFile(pantermBin, `#!/bin/sh\nprintf 'CWD=%s ARGS=%s\\n' "$PWD" "$*" > '${pantermLog}'\n`, { mode: 0o755 });
	assert.equal(await findMacosPanterm(dataDir, { HOME: fakeHome }), pantermBin);

	const runPanterm = spawnSync(appExec, ["-psn_0_12345"], { cwd: "/", env, encoding: "utf8" });
	assert.equal(runPanterm.status, 0, runPanterm.stderr);
	const ptOut = await readFile(pantermLog, "utf8");
	assert.ok(ptOut.includes(`CWD=${fakeHome}`), ptOut);
	assert.ok(ptOut.includes(`ARGS=--config-dir ${defaultConfigDir}`), ptOut);

	// Remove hidden PanTerm.app without rerunning install: PanCode.app falls back to Terminal.app running pancode.
	await rm(hiddenRoot, { recursive: true, force: true });
	assert.equal(await findMacosPanterm(dataDir, { HOME: fakeHome }), null);
	const runFallback = spawnSync(appExec, ["-psn_0_12345"], { cwd: "/", env, encoding: "utf8" });
	assert.equal(runFallback.status, 0, runFallback.stderr);
	const openArgs = await readFile(openLog, "utf8");
	assert.match(openArgs, /^-a Terminal .+PanCode\.command\n$/);
	const termOut = await readFile(terminalLog, "utf8");
	assert.equal(termOut, `CWD=${fakeHome} ARGS=\n`);

	// A config write failure warns without naming PanTerm and still installs PanCode.app (Terminal.app fallback).
	const badConfigFile = join(root, "not-a-dir");
	await writeFile(badConfigFile, "blocker");
	const warnApps = join(root, "WarnApplications");
	const warnState = join(root, "warn-bg");
	await mkdir(warnState, { recursive: true, mode: 0o700 });
	const warnInstalled = await installLauncher(
		warnApps,
		{ ...paths, background: warnState, pantermConfig: join(badConfigFile, "sub") },
		"darwin",
		warnState,
	);
	assert.equal(warnInstalled.status, "installed");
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
	const v1 = join(toolsDir, "panterm", "0.5.32-1", "panterm");
	await writeStub(v1, "panterm-v1");
	const fakeTerm = join(binDir, "xdg-terminal-exec");
	await writeStub(fakeTerm, "xdg-term");
	const env = { PATH: `${binDir}:/usr/bin:/bin`, LAUNCH_LOG: logFile };

	// 1. Vendored embedded terminal runs when installed.
	let run = spawnSync("/bin/sh", [scriptPath], { env, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	assert.equal((await readFile(logFile, "utf8")).trim(), `panterm-v1|--config-dir ${cfgDir}`);

	// 2. Version bump + prune of old version works without reinstalling the launcher.
	const v2 = join(toolsDir, "panterm", "0.5.32-10", "panterm");
	await writeStub(v2, "panterm-v10");
	await rm(join(toolsDir, "panterm", "0.5.32-1"), { recursive: true, force: true });
	run = spawnSync("/bin/sh", [scriptPath], { env, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	assert.equal((await readFile(logFile, "utf8")).trim(), `panterm-v10|--config-dir ${cfgDir}`);

	// 3. Removing embedded terminal completely falls back to the default terminal running PanCode, no reinstall (I-6 e).
	await rm(join(toolsDir, "panterm"), { recursive: true, force: true });
	run = spawnSync("/bin/sh", [scriptPath], { env, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	assert.equal((await readFile(logFile, "utf8")).trim(), `xdg-term|-- ${pancodeCmd[0]}`);

	// 4. User-clean error wording when only one embedded terminal field is supplied (04:1x invisible-PanTerm rule).
	assert.throws(
		() => desktopEntry({ node: "/usr/bin/node", entry: "/srv/main.js", panterm: "/usr/bin/panterm" }),
		(error: Error) => !/panterm|herdr|\brio\b/iu.test(error.message),
	);
});
