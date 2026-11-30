// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { composeTitle } from "../client/interaction/announcer.js";
import { isAppWindowTitle, SWAY_APP_CRITERIA, wmctrlAppWindow } from "../server/launcher/window-focus.js";
import { serverOptions } from "../server/options.js";
import {
	appOpenSteps,
	browserCommand,
	chromiumPwaId,
	focusAppWindow,
	isWsl,
	macosAppCommand,
	openBrowser,
	windowsAppCommand,
} from "../server/process-policy.js";
import { relaunchWindow, type WindowAnswer } from "../server/relaunch-model.js";
import { lifecycleLog } from "../server/services/log.js";
import { serverProcess } from "./harness/server.js";

test("browser opener accepts only the loopback app and treats URL as one literal argument", async (t) => {
	for (const url of [
		"https://example.com",
		"file:///etc/passwd",
		"http://127.0.0.1.evil:4321/",
		"http://user@127.0.0.1:4321/",
	])
		assert.throws(() => browserCommand(url));
	// Windows opens through the system rundll32 by absolute path, never cmd.exe, and the URL stays one argument.
	assert.deepEqual(browserCommand("http://127.0.0.1:4321/#token=abc_-", "win32", { SystemRoot: "D:\\Win" }), {
		file: "D:\\Win\\System32\\rundll32.exe",
		argv: ["url.dll,FileProtocolHandler", "http://127.0.0.1:4321/#token=abc_-"],
	});
	assert.equal(browserCommand("http://127.0.0.1:4321/", "win32", {}).file, "C:\\Windows\\System32\\rundll32.exe");
	assert.throws(() => browserCommand("http://127.0.0.1:4321/", "win32", { SystemRoot: "relative\\dir" }), /SystemRoot/);
	assert.throws(() => browserCommand("http://127.0.0.1:4321/", "freebsd", {}), /printed URL/);
	// The platform choice is core's: a WSL console opens through wslview from /, a WSL desktop through xdg-open.
	assert.deepEqual(browserCommand("http://127.0.0.1:4321/", "linux", { WSL_DISTRO_NAME: "Ubuntu" }), {
		file: "wslview",
		argv: ["http://127.0.0.1:4321/"],
		cwd: "/",
	});
	assert.equal(
		browserCommand("http://127.0.0.1:4321/", "linux", { WSL_DISTRO_NAME: "U", DISPLAY: ":0" }).file,
		"xdg-open",
	);
	const dir = await mkdtemp(join(tmpdir(), "pancode-web-browser-command-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const opener = join(dir, "xdg-open"),
		log = join(dir, "argv");
	await writeFile(opener, '#!/bin/sh\nprintf "%s\\n" "$#" "$1" > "$OPENER_LOG"\n');
	await chmod(opener, 0o700);
	const url = "http://127.0.0.1:4321/#token=literal&$(never-execute)`literal`";
	await openBrowser(url, { PATH: dir, OPENER_LOG: log });
	assert.equal(await readFile(log, "utf8"), `1\n${url}\n`);
	await assert.rejects(openBrowser(url, { PATH: "" }));
});

test("a set BROWSER replaces the desktop opener and is released rather than reaped, so BROWSER=true opens nothing", async (t) => {
	const url = "http://127.0.0.1:4321/#token=abc";
	assert.deepEqual(browserCommand(url, "linux", { BROWSER: "true" }), { file: "true", argv: [url], detached: true });
	assert.deepEqual(browserCommand(url, "win32", { BROWSER: "browser --app=%s" }), {
		file: "browser",
		argv: [`--app=${url}`],
		detached: true,
	});
	assert.throws(() => browserCommand("https://example.com", "linux", { BROWSER: "true" }));
	const dir = await mkdtemp(join(tmpdir(), "pancode-web-browser-env-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	// Both stand-in channels are FIFOs: the BROWSER stand-in hands over its argv, then blocks until the test
	// releases it. Had openBrowser awaited the child, it could never resolve, as the release comes only after it.
	const argv = join(dir, "argv"),
		release = join(dir, "release");
	execFileSync("mkfifo", [argv, release]);
	await writeFile(join(dir, "fake-browser"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$OPENER_LOG"\nread -r _ < "$RELEASE"\n');
	await writeFile(join(dir, "xdg-open"), '#!/bin/sh\necho xdg > "$OPENER_LOG"\n');
	await chmod(join(dir, "fake-browser"), 0o700);
	await chmod(join(dir, "xdg-open"), 0o700);
	await openBrowser(url, { PATH: dir, OPENER_LOG: argv, RELEASE: release, BROWSER: "fake-browser" });
	assert.equal(await readFile(argv, "utf8"), `${url}\n`);
	await writeFile(release, "go\n");
});

test("Windows and WSL open an app window: the installed PWA first, then Chrome or Edge, else the OS opener", () => {
	const url = "http://127.0.0.1:4317/#ticket=abc";
	const has =
		(...paths: string[]) =>
		(path: string) =>
			paths.includes(path);
	const env = { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" };
	const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
	const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
	const pwa = `C:\\Users\\a\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Web Applications\\_crx_${chromiumPwaId("http://127.0.0.1:4317")}`;
	assert.match(chromiumPwaId("http://127.0.0.1:4317"), /^[a-p]{32}$/);
	assert.notEqual(chromiumPwaId("http://127.0.0.1:4317"), chromiumPwaId("http://127.0.0.1:4318"));
	// The PWA installed in Edge wins over a plain Chrome app window, and the link still reaches it as one argument.
	assert.deepEqual(windowsAppCommand(url, env, "win32", has(chrome, edge, pwa)), {
		file: edge,
		argv: [
			"--profile-directory=Default",
			`--app-id=${chromiumPwaId("http://127.0.0.1:4317")}`,
			`--app-launch-url-for-shortcuts-menu-item=${url}`,
		],
	});
	assert.deepEqual(windowsAppCommand(url, env, "win32", has(chrome, edge)), { file: chrome, argv: [`--app=${url}`] });
	assert.deepEqual(windowsAppCommand(url, {}, "win32", has(edge)), { file: edge, argv: [`--app=${url}`] });
	assert.equal(windowsAppCommand(url, env, "win32", has()), null, "no Chromium browser: rundll32 opens a tab");
	assert.throws(() => windowsAppCommand("https://example.com/", env, "win32", has(chrome)));
	// WSL2 needs Windows interop (PowerShell reachable) and reaches the Windows browser through /mnt/c.
	const powershell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
	const wslChrome = "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe";
	for (const wsl of [{ WSL_DISTRO_NAME: "Ubuntu" }, { WSL_INTEROP: "/run/WSL/1_interop" }]) {
		assert.equal(isWsl(wsl, "linux", has(powershell)), true);
		assert.deepEqual(windowsAppCommand(url, wsl, "linux", has(powershell, wslChrome)), {
			file: wslChrome,
			argv: [`--app=${url}`],
			cwd: "/mnt/c/Windows",
		});
	}
	assert.equal(isWsl({ WSL_DISTRO_NAME: "Ubuntu" }, "linux", has()), false, "WSL without interop uses xdg-open");
	assert.equal(windowsAppCommand(url, { DISPLAY: ":0" }, "linux", has(powershell, wslChrome)), null);
	assert.equal(windowsAppCommand(url, {}, "darwin", has(chrome)), null);
});

test("openApp tries the installed app, then an app window, and only then a tab, where BROWSER replaces the OS opener", () => {
	const url = "http://127.0.0.1:4317/#ticket=abc";
	const has =
		(...paths: string[]) =>
		(path: string) =>
			paths.includes(path);
	const powershell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
	const wslChrome = "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe";
	// The maintainer's WSL shell exports BROWSER=wslview (stock wslu): it never bypasses the app.
	const wsl = { WSL_DISTRO_NAME: "Ubuntu", BROWSER: "wslview" };
	assert.deepEqual(appOpenSteps(url, wsl, "linux", has(powershell, wslChrome)), [
		{ kind: "managed" },
		{ kind: "app", file: wslChrome, argv: [`--app=${url}`], cwd: "/mnt/c/Windows" },
	]);
	assert.deepEqual(appOpenSteps(url, wsl, "linux", has(powershell)), [
		{ kind: "managed" },
		{ kind: "tab", command: { file: "wslview", argv: [url], detached: true } },
	]);
	const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
	assert.deepEqual(appOpenSteps(url, { BROWSER: "firefox" }, "win32", has(chrome)), [
		{ kind: "app", file: chrome, argv: [`--app=${url}`] },
	]);
	assert.deepEqual(appOpenSteps(url, { DISPLAY: ":0", BROWSER: "firefox --new-window %s" }, "linux", has()), [
		{ kind: "tab", command: { file: "firefox", argv: ["--new-window", url], detached: true } },
	]);
	assert.deepEqual(appOpenSteps(url, { DISPLAY: ":0", BROWSER: "true" }, "linux", has()), [
		{ kind: "tab", command: { file: "true", argv: [url], detached: true } },
	]);
	// macOS prefers a chromeless Chrome, Edge or Chromium app window and falls back to the default browser.
	const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
	const macUserEdge = "/Users/me/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
	const macChromium = "/Applications/Chromium.app/Contents/MacOS/Chromium";
	assert.deepEqual(macosAppCommand(url, { HOME: "/Users/me" }, "darwin", has(macChrome, macUserEdge, macChromium)), {
		file: macChrome,
		argv: [`--app=${url}`],
	});
	assert.deepEqual(macosAppCommand(url, { HOME: "/Users/me" }, "darwin", has(macUserEdge, macChromium)), {
		file: macUserEdge,
		argv: [`--app=${url}`],
	});
	assert.deepEqual(macosAppCommand(url, { HOME: "/Users/me" }, "darwin", has(macChromium)), {
		file: macChromium,
		argv: [`--app=${url}`],
	});
	assert.equal(macosAppCommand(url, { HOME: "/Users/me" }, "darwin", has()), null);
	assert.equal(macosAppCommand(url, {}, "linux", has(macChrome)), null);
	assert.throws(() => macosAppCommand("https://example.com/", {}, "darwin", has(macChrome)));
	assert.deepEqual(appOpenSteps(url, { HOME: "/Users/me" }, "darwin", has(macChrome)), [
		{ kind: "app", file: macChrome, argv: [`--app=${url}`] },
	]);
	assert.deepEqual(appOpenSteps(url, { HOME: "/Users/me" }, "darwin", has()), [
		{ kind: "tab", command: { file: "open", argv: [url] } },
	]);
});

test("a launch on a Linux desktop raises an open app window and otherwise reports none", async (t) => {
	for (const title of ["PanCode", "Tasks · PanCode - Google Chrome", "● Approval needed · Chat · PanCode"])
		assert.ok(isAppWindowTitle(title), title);
	for (const title of ["PanCode notes.md - Visual Studio Code", "Not PanCode at all", "PanCode docs - GitHub"])
		assert.ok(!isAppWindowTitle(title), title);
	const dir = await mkdtemp(join(tmpdir(), "pancode-web-focus-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const log = join(dir, "argv");
	const listing = "0x01 0 host PanCode docs - GitHub\n0x02 -1 host Settings · PanCode\n";
	assert.equal(wmctrlAppWindow(listing), "0x02");
	await writeFile(
		join(dir, "wmctrl"),
		`#!/bin/sh\nif [ "$1" = "-l" ]; then printf '${listing}'; else printf "%s " "$@" > "$FOCUS_LOG"; fi\n`,
	);
	await chmod(join(dir, "wmctrl"), 0o700);
	const env = { PATH: dir, DISPLAY: ":0", FOCUS_LOG: log };
	assert.equal(await focusAppWindow(env, "linux"), true);
	assert.equal(await readFile(log, "utf8"), "-i -a 0x02 ");
	// No display, another platform, or a desktop without a usable tool: the launch opens a tab instead.
	assert.equal(await focusAppWindow({ PATH: dir }, "linux"), false);
	assert.equal(await focusAppWindow(env, "darwin"), false);
	assert.equal(
		await focusAppWindow({ PATH: join(dir, "missing"), DISPLAY: ":0", SWAYSOCK: "/nowhere" }, "linux"),
		false,
	);
});

test("a window that lost its credential is titled so no launch raises it in place of a live one", () => {
	const dead = composeTitle("Tasks", true, false);
	const live = composeTitle("Tasks", false, true);
	const sway = new RegExp(/^\[title="(.*)"\]$/.exec(SWAY_APP_CRITERIA)?.[1] ?? "");
	for (const suffix of ["", " - Google Chrome", " — Mozilla Firefox"]) {
		assert.ok(!isAppWindowTitle(dead + suffix), dead + suffix);
		assert.ok(!sway.test(dead + suffix), dead + suffix);
		assert.ok(isAppWindowTitle(live + suffix), live + suffix);
		assert.ok(sway.test(live + suffix), live + suffix);
	}
	// The dead window was opened first, so a launch used to raise it every time while a live one stood behind it.
	assert.equal(wmctrlAppWindow(`0x01 0 host ${dead}\n0x02 0 host ${live} - Google Chrome\n`), "0x02");
});

test("a relaunch focuses only a window the app says is live, and otherwise opens the fresh link", async () => {
	const run = async (
		path: string,
		live: WindowAnswer | Error,
		focused: boolean,
		page: WindowAnswer = "shown",
		reused = false,
	) => {
		const calls: string[] = [];
		const outcome = await relaunchWindow(path, {
			ask: async (named) => {
				calls.push(`ask ${named ?? "-"}`);
				if (named === undefined && live instanceof Error) throw live;
				return named === undefined ? (live as WindowAnswer) : page;
			},
			focus: async () => {
				calls.push("focus");
				return focused;
			},
			open: async (reuse) => {
				calls.push(`open ${reuse}`);
				return reuse && reused;
			},
		});
		return { outcome, calls };
	};
	// The server restarted: the window on screen is dead, so a fresh one opens and nothing is focused.
	assert.deepEqual(await run("/", "no-window", true), { outcome: "opened", calls: ["ask -", "open false"] });
	assert.deepEqual(await run("/sessions", "no-window", true), { outcome: "opened", calls: ["ask -", "open false"] });
	assert.deepEqual(await run("/", "shown", true), { outcome: "focused", calls: ["ask -", "focus"] });
	assert.deepEqual(await run("/sessions", "shown", true), {
		outcome: "focused",
		calls: ["ask -", "focus", "ask /sessions"],
	});
	// No tool raised it and the opener cannot reuse a window (a Linux tab): the link, which names the page, opens.
	assert.deepEqual(await run("/", "shown", false), { outcome: "opened", calls: ["ask -", "focus", "open true"] });
	assert.deepEqual(await run("/sessions", "shown", false), {
		outcome: "opened",
		calls: ["ask -", "focus", "open true"],
	});
	// The WSL launcher owns its window and focused the live one: a named page goes to it as after a tool's focus,
	// instead of the launcher closing a live window to open the link.
	assert.deepEqual(await run("/", "shown", false, "shown", true), {
		outcome: "focused",
		calls: ["ask -", "focus", "open true"],
	});
	assert.deepEqual(await run("/sessions", "shown", false, "shown", true), {
		outcome: "focused",
		calls: ["ask -", "focus", "open true", "ask /sessions"],
	});
	assert.deepEqual(await run("/sessions", "shown", false, "unknown", true), {
		outcome: "page-not-shown",
		calls: ["ask -", "focus", "open true", "ask /sessions"],
	});
	// An older app that cannot answer keeps today's behaviour: focus, then name the page.
	assert.deepEqual(await run("/", new Error("refused"), true), { outcome: "focused", calls: ["ask -", "focus"] });
	assert.deepEqual(await run("/sessions", "unknown", true, "unknown"), {
		outcome: "page-not-shown",
		calls: ["ask -", "focus", "ask /sessions"],
	});
	assert.deepEqual((await run("/", "unknown", false)).calls, ["ask -", "focus", "open false"]);
});

test("--open uses the actual bound URL with its own launch ticket; a removed --token, invalid flags and unsafe log paths fail", async (t) => {
	for (const args of [
		["--port", ""],
		["--port", "0x10"],
		["--port", "65536"],
		["--idle-exit", "0"],
		["--idle-exit", "NaN"],
		["--token", "a".repeat(43)],
		["--log-file", ""],
		...[
			"https://example.com",
			"//example.com",
			"/%2fexample.com",
			"/docs/../api",
			"/docs/%2e%2e/api",
			"/docs?token=x",
			"/docs#token=x",
			"/docs%0ax",
			"/docs\\x",
			"/docs/%zz",
		].map((path) => ["--path", path]),
		["--reuse-background", "--port", "4317"],
		["--reuse-background", "--fixture"],
	])
		assert.throws(() => serverOptions(args));
	const dir = await mkdtemp(join(tmpdir(), "pancode-web-open-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "bin"));
	const opener = join(dir, "bin/xdg-open"),
		log = join(dir, "url");
	await writeFile(opener, '#!/bin/sh\nprintf "%s" "$1" > "$OPENER_LOG"\n');
	await chmod(opener, 0o700);
	const s = await serverProcess(t, ["--open", "--path", "/docs/architecture/safety-model.md", "--idle-exit", "1500"], {
		PATH: join(dir, "bin"),
		OPENER_LOG: log,
		BROWSER: "",
		SSH_CONNECTION: "",
		SSH_TTY: "",
		SSH_CLIENT: "",
		WSL_DISTRO_NAME: "",
		WSL_INTEROP: "",
	});
	assert.equal(await s.exited, 0);
	// The opener's argv carries its own single-use launch ticket, never the one the printed link spends.
	const opened = new URL(await readFile(log, "utf8"));
	assert.equal(`${opened.origin}${opened.pathname}`, `${s.launch.origin}${s.launch.pathname}`);
	assert.match(opened.hash, /^#ticket=[\w-]{43}$/);
	assert.notEqual(opened.hash, s.launch.hash);
	assert.equal(s.launch.pathname, "/docs/architecture/safety-model.md");
	// Over SSH even --open only prints the link: a browser would open on the wrong machine.
	const sshLog = join(dir, "ssh-url");
	const ssh = await serverProcess(t, ["--open", "--idle-exit", "1500"], {
		PATH: join(dir, "bin"),
		OPENER_LOG: sshLog,
		BROWSER: "",
		SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22",
		SSH_TTY: "",
		SSH_CLIENT: "",
		WSL_DISTRO_NAME: "",
		WSL_INTEROP: "",
	});
	assert.equal(await ssh.exited, 0);
	await assert.rejects(readFile(sshLog, "utf8"), { code: "ENOENT" });
	const target = join(dir, "unrelated");
	await writeFile(target, "keep");
	await symlink(target, join(dir, "symlink"));
	await assert.rejects(lifecycleLog(join(dir, "symlink")));
	assert.equal(await readFile(target, "utf8"), "keep");
});
