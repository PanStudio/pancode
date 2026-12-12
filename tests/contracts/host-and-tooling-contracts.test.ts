// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	browserEnvOpener,
	openableUrl,
	openBrowser,
	urlOpener,
	windowsUrlOpener,
} from "../../src/core/open-browser.js";

describe("open-browser", () => {
	it("hands the opener the parsed URL with shell-active characters percent-encoded, and refuses other schemes", () => {
		strictEqual(openableUrl("https://x.example/d?c=$(calc.exe)"), "https://x.example/d?c=%24%28calc.exe%29");
		const opened = openableUrl("https://x.example/a;b?q=`id`&r='x' \"y\"#$HOME") ?? "";
		strictEqual(/[$`"'();\s]/u.test(opened), false, opened);
		strictEqual(opened.startsWith("https://x.example/a%3Bb?q="), true, opened);
		for (const honest of [
			"https://github.com/login/device?user_code=ABCD-1234",
			"http://127.0.0.1:8080/callback?code=abc&state=xyz",
		])
			strictEqual(openableUrl(honest), honest);
		for (const refused of ["file:///etc/passwd", "http://evil.example/", "javascript:alert(1)", "not a url"])
			strictEqual(openableUrl(refused), null, refused);
	});

	it("opens plain http only on a loopback host, not on a look-alike or another scheme", () => {
		for (const loopback of ["http://localhost:1455/auth/callback", "http://[::1]:9000/"])
			strictEqual(openableUrl(loopback), loopback);
		for (const refused of ["http://127.0.0.1.evil.example/", "http://localhost.evil.example/", "vscode://open"])
			strictEqual(openableUrl(refused), null, refused);
	});

	it("opens a link on Windows through the System32 rundll32, never cmd, and keeps the URL whole", () => {
		const url = "https://example.com/a?x=1&calc.exe";
		deepStrictEqual(windowsUrlOpener(url, { SystemRoot: "D:\\Win" }), [
			"D:\\Win\\System32\\rundll32.exe",
			["url.dll,FileProtocolHandler", url],
		]);
		deepStrictEqual(windowsUrlOpener(url, {})?.[0], "C:\\Windows\\System32\\rundll32.exe");
		strictEqual(windowsUrlOpener(url, { SystemRoot: "Windows" }), null);
	});

	it("starts the opener with the safe environment plus the display session, and leaves what it starts running", {
		skip: process.platform !== "linux",
	}, async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "pancode-opener-"));
		try {
			const seen = path.join(dir, "seen.json");
			const alive = path.join(dir, "alive");
			// A stand-in xdg-open that hands off to a "browser" in its own group, then exits.
			writeFileSync(
				path.join(dir, "xdg-open"),
				`#!/bin/sh\n${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ args: process.argv.slice(2), env: process.env }))' ${JSON.stringify(seen)} "$@"\n(sleep 1; echo up > ${JSON.stringify(alive)}) &\nexit 0\n`,
			);
			chmodSync(path.join(dir, "xdg-open"), 0o755);
			const opened = openBrowser("https://example.com/login?code=1", {
				PATH: `${dir}:/usr/bin:/bin`,
				HOME: dir,
				DISPLAY: ":7",
				DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus",
				OPENAI_API_KEY: "sk-must-not-leak",
				GITHUB_TOKEN: "ghp-must-not-leak",
			});
			strictEqual(opened, true);
			const deadline = Date.now() + 10_000;
			while (!existsSync(alive) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
			const record = JSON.parse(readFileSync(seen, "utf8")) as { args: string[]; env: Record<string, string> };
			deepStrictEqual(record.args, ["https://example.com/login?code=1"]);
			strictEqual(record.env.DISPLAY, ":7");
			strictEqual(record.env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1/bus");
			strictEqual(record.env.OPENAI_API_KEY, undefined);
			strictEqual(record.env.GITHUB_TOKEN, undefined);
			strictEqual(existsSync(alive), true, "the opener's child was torn down");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("starts wslview from / so deep Linux directories do not break WSL interop", {
		skip: process.platform !== "linux",
	}, async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "pancode-wslview-"));
		try {
			const seen = path.join(dir, "seen.json");
			writeFileSync(
				path.join(dir, "wslview"),
				`#!/bin/sh\n${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }))' ${JSON.stringify(seen)} "$@"\n`,
			);
			chmodSync(path.join(dir, "wslview"), 0o755);
			const opened = openBrowser("https://example.com/login", {
				PATH: `${dir}:/usr/bin:/bin`,
				HOME: dir,
				WSL_DISTRO_NAME: "Ubuntu",
			});
			strictEqual(opened, true);
			const deadline = Date.now() + 10_000;
			while (!existsSync(seen) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
			const record = JSON.parse(readFileSync(seen, "utf8")) as { cwd: string; args: string[] };
			strictEqual(record.cwd, "/");
			deepStrictEqual(record.args, ["https://example.com/login"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads BROWSER as gh and git do: words plus the URL, or the URL in place of %s, and nothing when unset", () => {
		const url = "https://example.com/a?b=$&c";
		deepStrictEqual(browserEnvOpener(url, { BROWSER: "true" }), ["true", [url]]);
		deepStrictEqual(browserEnvOpener(url, { BROWSER: " firefox  --new-window " }), ["firefox", ["--new-window", url]]);
		deepStrictEqual(browserEnvOpener(url, { BROWSER: "chrome --app=%s --x" }), ["chrome", [`--app=${url}`, "--x"]]);
		for (const BROWSER of [undefined, "", "   "]) strictEqual(browserEnvOpener(url, { BROWSER }), null);
	});

	it("chooses one opener for every surface without running it: BROWSER, else the platform's, wslview on a WSL console", () => {
		const url = "https://example.com/a";
		deepStrictEqual(urlOpener(url, { BROWSER: "true", WSL_DISTRO_NAME: "U" }, "linux"), {
			command: "true",
			args: [url],
			fromBrowserEnv: true,
		});
		deepStrictEqual(urlOpener(url, { WSL_DISTRO_NAME: "U" }, "linux"), {
			command: "wslview",
			args: [url],
			fromBrowserEnv: false,
		});
		strictEqual(urlOpener(url, { WSL_DISTRO_NAME: "U", DISPLAY: ":0" }, "linux")?.command, "xdg-open");
		strictEqual(urlOpener(url, {}, "darwin")?.command, "open");
		strictEqual(urlOpener(url, { SystemRoot: "Windows" }, "win32"), null);
	});

	it("runs BROWSER instead of xdg-open on a desktop, and opens nothing over SSH", {
		skip: process.platform !== "linux",
	}, async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "pancode-browser-env-"));
		try {
			const seen = path.join(dir, "seen.json");
			const xdg = path.join(dir, "xdg-called");
			writeFileSync(
				path.join(dir, "fake-browser"),
				`#!/bin/sh\n${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' ${JSON.stringify(seen)} "$@"\n`,
			);
			writeFileSync(path.join(dir, "xdg-open"), `#!/bin/sh\necho called > ${JSON.stringify(xdg)}\n`);
			chmodSync(path.join(dir, "fake-browser"), 0o755);
			chmodSync(path.join(dir, "xdg-open"), 0o755);
			const env = { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, DISPLAY: ":7", BROWSER: `${dir}/fake-browser --flag` };
			strictEqual(openBrowser("https://example.com/login?code=1", env), true);
			const deadline = Date.now() + 10_000;
			while (!existsSync(seen) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
			deepStrictEqual(JSON.parse(readFileSync(seen, "utf8")), ["--flag", "https://example.com/login?code=1"]);
			// Over SSH openBrowser returns false before it chooses or spawns any opener; SSH_CLIENT alone counts.
			for (const ssh of [{ SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" }, { SSH_CLIENT: "10.0.0.1 50000 22" }])
				strictEqual(openBrowser("https://example.com/login", { ...env, ...ssh }), false);
			strictEqual(existsSync(xdg), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
