// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert, { deepStrictEqual, equal, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join, resolve } from "node:path";
import { after, describe, it, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { directImports, formatOpenapi, selectLaneTests } from "../../scripts/ci/check-lane.mjs";
import { pnpmCommand } from "../../scripts/ci/pnpm.mjs";
import { classifyDefaultConnection } from "../../src/cli/default-connection.js";
import { chatReadinessFinding } from "../../src/cli/doctor.js";
import { runPancodeCommand } from "../../src/cli/pancode.js";
import { nextStepLines } from "../../src/cli/setup-next.js";
import { runUpgradeCommand } from "../../src/cli/upgrade.js";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { openFileInEditor, resolveEditorCli, vscodeCliCandidates } from "../../src/core/editor-opener.js";
import { resolveExternalEditor, windowsEditorCommandLine } from "../../src/core/external-editor.js";
import { initializePancodeHome } from "../../src/core/init.js";
import {
	browserEnvOpener,
	openableUrl,
	openBrowser,
	urlOpener,
	windowsUrlOpener,
} from "../../src/core/open-browser.js";
import type { RuntimeComponentId } from "../../src/domains/install/components.js";
import { runDoctorModelChecks } from "../../src/domains/install/doctor/connections.js";
import { inspectInstallation } from "../../src/domains/install/install-method.js";
import {
	type RuntimeComponentInspection,
	restoreConfiguredRuntimeComponents,
} from "../../src/domains/install/runtime-components.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { ViewOverlayView } from "../../src/interactive/view/view-overlay.js";
import type { ViewArtifact } from "../../src/session-control/view-artifacts.js";
import { captureAsyncStdout } from "../harness/lifecycle-home.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("check-lane-selection", () => {
	test("check:lane selects changed tests and direct importers, and flags an added test no gate lists", () => {
		const importsOf = new Map([
			[
				"tests/extended/context-map-freshness.test.ts",
				directImports(
					"tests/extended/context-map-freshness.test.ts",
					'import { x } from "../../src/core/workspace-files.js";',
				),
			],
			["tests/contracts/unrelated.test.ts", ["src/core/other.ts"]],
			["tests/contracts/new-thing.test.ts", []],
			["tests/contracts/listed.test.ts", []],
			["tests/extended/full-only.test.ts", []],
			["tests/smoke/full-only.test.ts", []],
		]);
		const selection = selectLaneTests({
			changed: [
				"src/core/workspace-files.ts",
				"tests/contracts/new-thing.test.ts",
				"tests/contracts/listed.test.ts",
				"tests/extended/full-only.test.ts",
				"tests/smoke/full-only.test.ts",
			],
			added: [
				"tests/contracts/new-thing.test.ts",
				"tests/contracts/listed.test.ts",
				"tests/extended/full-only.test.ts",
				"tests/smoke/full-only.test.ts",
			],
			importsOf,
			lists: { coreTests: ["tests/contracts/listed.test.ts"], guiTests: [], packageTests: [] },
		});
		deepStrictEqual(selection, {
			affected: [
				"tests/contracts/listed.test.ts",
				"tests/contracts/new-thing.test.ts",
				"tests/extended/context-map-freshness.test.ts",
				"tests/extended/full-only.test.ts",
				"tests/smoke/full-only.test.ts",
			],
			unlisted: ["tests/contracts/new-thing.test.ts"],
		});
	});

	test("check:lane formats a regenerated openapi contract the way the GUI package's openapi script does", () => {
		const formatted = formatOpenapi(`${JSON.stringify({ required: ["a", "b"] }, null, "\t")}\n`);
		strictEqual(formatted.status, 0, formatted.stderr);
		strictEqual(formatted.stdout, '{\n\t"required": ["a", "b"]\n}\n');
	});

	test("check:lane falls back to corepack pnpm when PATH has no pnpm", () => {
		const emptyBin = mkdtempSync(join(tmpdir(), "check-lane-path-"));
		try {
			deepStrictEqual(pnpmCommand({ PATH: emptyBin }), ["corepack", "pnpm"]);
		} finally {
			rmSync(emptyBin, { recursive: true, force: true });
		}
	});
});

describe("eval-onboarding-rescore", () => {
	const ROOT = resolve(import.meta.dirname, "..", "..");

	/**
	 * An ACP result over the 32 KiB raw record cap arrives without details, and the
	 * eval restores them from the session ledger. ACP aliases a repeated engine id
	 * to pancode-tool-<n> while the ledger keeps the engine id, so the restore
	 * must pair calls by occurrence, never by looking the wire id up.
	 */
	describe("eval-onboarding --rescore restores truncated ACP results from the ledger", () => {
		const dir = mkdtempSync(join(tmpdir(), "pancode-eval-rescore-"));
		after(() => rmSync(dir, { recursive: true, force: true }));

		it("gives each of two calls sharing an engine id its own result", () => {
			const run = join(dir, "runs", "dispatch-review-acp-1");
			const session = join(run, "home", "state", "sessions", "ws", "s1");
			mkdirSync(session, { recursive: true });
			const truncated = { isError: false, details: {}, truncated: true };
			const record = {
				caseId: "dispatch-review",
				surface: "acp",
				rep: 1,
				pass: false,
				checks: {},
				tools: [
					{ name: "dispatch", tool: "dispatch", args: {}, id: "call_1", settled: truncated },
					{ name: "dispatch", tool: "dispatch", args: {}, id: "pancode-tool-1", settled: truncated },
				],
				modelCalls: null,
				inputTokens: null,
				outputTokens: null,
				cacheReadTokens: null,
				latencyMs: 1,
				stoppedEarly: false,
				finalText: "",
				error: null,
			};
			writeFileSync(join(run, "record.json"), JSON.stringify(record));
			const call = {
				kind: "message",
				role: "assistant",
				payload: { content: [{ type: "toolCall", id: "call_1", name: "dispatch", arguments: {} }] },
			};
			const result = (marker: string) => ({
				kind: "message",
				role: "tool_result",
				payload: { toolCallId: "call_1", isError: false, result: { details: { runs: [{ exitCode: 0, marker }] } } },
			});
			const ledger = [call, result("first"), call, result("second")].map((entry) => JSON.stringify(entry));
			writeFileSync(join(session, "current.jsonl"), `${ledger.join("\n")}\n`);

			execFileSync(
				process.execPath,
				["--import", "tsx", join(ROOT, "scripts", "evals", "eval-onboarding.ts"), "--rescore", dir],
				{
					cwd: ROOT,
					stdio: "pipe",
				},
			);

			const rescored = JSON.parse(readFileSync(join(run, "record.json"), "utf8")) as {
				tools: Array<{ settled: { truncated?: true; details: { runs?: Array<{ marker: string }> } } }>;
			};
			deepStrictEqual(
				rescored.tools.map((tool) => [tool.settled.truncated ?? false, tool.settled.details.runs?.[0]?.marker]),
				[
					[false, "first"],
					[false, "second"],
				],
			);
		});
	});
});

describe("typecheck-corpus", async () => {
	// Conformance corpus for `pnpm run typecheck` (tsrs) against the reference
	// `tsc`: small projects with injected errors under the options PanCode relies on.
	// expected.txt is tsc's output; refresh it after a paired compiler bump with
	// TYPECHECK_CORPUS_WRITE=1 and review the diff. See "Typechecking" in CONTRIBUTING.md.
	const root = fileURLToPath(new URL("../..", import.meta.url));
	const corpus = join(root, "tests/fixtures/typecheck-corpus");
	const expectedPath = join(corpus, "expected.txt");
	const projects = ["node", "tsx", "declaration"];
	const wrapper = join(root, "scripts/ci/typecheck.mjs");

	interface Toolchain {
		resolveTsc(): string;
		resolveTsrs(): Promise<{ path?: string; reason?: string }>;
		tsrsTypescriptVersion(): string;
	}
	const toolchain = (await import(wrapper)) as Toolchain;
	const tsrs = await toolchain.resolveTsrs();
	const tsrsSkip = tsrs.path ? false : `tsrs unavailable: ${tsrs.reason}`;

	/** Diagnostic blocks (header plus indented message chain), path-normalized and sorted. */
	function blocks(output: string): string[] {
		const result: string[] = [];
		for (const line of output.replaceAll(corpus, "<corpus>").replaceAll("\\", "/").split(/\r?\n/u)) {
			if (/^\S.*\berror TS\d+:/u.test(line)) result.push(line);
			else if (/^\s+\S/u.test(line) && result.length > 0) result[result.length - 1] += `\n${line}`;
		}
		return result.sort();
	}

	function check(command: string, args: string[], project: string, env: NodeJS.ProcessEnv = process.env) {
		const result = spawnSync(command, [...args, "-p", project, "--noEmit"], { cwd: corpus, encoding: "utf8", env });
		return { status: result.status, stderr: result.stderr, diagnostics: blocks(`${result.stdout}\n${result.stderr}`) };
	}

	function expected(): Record<string, string[]> {
		const sections: Record<string, string[]> = {};
		for (const section of readFileSync(expectedPath, "utf8").split(/^## /mu).slice(1)) {
			const [name = "", ...rest] = section.split("\n");
			sections[name.trim()] = blocks(rest.join("\n"));
		}
		return sections;
	}

	if (process.env.TYPECHECK_CORPUS_WRITE === "1") {
		const sections = projects.map((project) => {
			const { diagnostics } = check(process.execPath, [toolchain.resolveTsc(), "--pretty", "false"], project);
			return `## ${project}\n${diagnostics.join("\n")}\n`;
		});
		writeFileSync(expectedPath, `${sections.join("\n")}`);
	}

	describe("typecheck conformance corpus", () => {
		const golden = expected();
		const tsc = [toolchain.resolveTsc()];

		it("pairs tsrs with the reference tsc's TypeScript release", { skip: tsrsSkip }, () => {
			const version = spawnSync(process.execPath, [...tsc, "--version"], { encoding: "utf8" }).stdout.trim();
			strictEqual(version, `Version ${toolchain.tsrsTypescriptVersion()}`);
		});

		for (const project of projects) {
			it(`${project}: tsc reports the recorded diagnostics`, () => {
				const result = check(process.execPath, [...tsc, "--pretty", "false"], project);
				ok((golden[project]?.length ?? 0) > 0, `${project} injects errors`);
				deepStrictEqual(result.diagnostics, golden[project]);
				notStrictEqual(result.status, 0);
			});
			for (const mode of [[], ["--fast"]])
				it(`${project}: tsrs ${mode.join(" ") || "default mode"} matches tsc`, { skip: tsrsSkip }, () => {
					const result = check(tsrs.path ?? "", [...mode, "--pretty", "false"], project);
					deepStrictEqual(result.diagnostics, golden[project]);
					notStrictEqual(result.status, 0);
				});
			// Agents read piped output, where both compilers drop colors without being told to.
			it(`${project}: piped default output matches`, { skip: tsrsSkip }, () => {
				deepStrictEqual(check(tsrs.path ?? "", ["--fast"], project).diagnostics, golden[project]);
				deepStrictEqual(check(process.execPath, tsc, project).diagnostics, golden[project]);
			});
		}

		it("falls back to tsc visibly when tsrs is missing or crashes", () => {
			const scratch = mkdtempSync(join(tmpdir(), "typecheck-fallback-"));
			try {
				const crash = join(scratch, "tsrs");
				writeFileSync(crash, "#!/bin/sh\nkill -SEGV $$\n");
				chmodSync(crash, 0o755);
				const cases: [string, RegExp][] = [
					[join(scratch, "missing"), /because TSRS_BIN=.* does not exist/u],
					...(process.platform === "win32" ? [] : [[crash, /because tsrs crashed \(SIGSEGV\)/u] as [string, RegExp]]),
				];
				for (const [bin, reason] of cases) {
					const result = check(process.execPath, [wrapper, "--pretty", "false"], "node", { ...process.env, TSRS_BIN: bin });
					match(result.stderr, /typecheck: using tsc, the slower reference compiler,/u);
					match(result.stderr, reason);
					deepStrictEqual(result.diagnostics, golden.node);
					notStrictEqual(result.status, 0);
				}
			} finally {
				rmSync(scratch, { recursive: true, force: true });
			}
		});
	});
});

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

describe("editor-opener", () => {
	const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

	describe("VS Code family editor opener", () => {
		it("orders fork CLIs from editor signals and parses Windows .cmd shims without cmd.exe", () => {
			deepStrictEqual(vscodeCliCandidates({ TERM_PROGRAM: "vscode", CURSOR_TRACE_ID: "abc" }).slice(0, 2), [
				"cursor",
				"code",
			]);
			deepStrictEqual(
				vscodeCliCandidates({ TERM_PROGRAM: "vscode", VSCODE_GIT_ASKPASS_NODE: "/opt/Windsurf/windsurf" }).slice(0, 2),
				["windsurf", "code"],
			);
			deepStrictEqual(
				vscodeCliCandidates({ TERM_PROGRAM: "vscode", VSCODE_IPC_HOOK_CLI: "/run/vscodium.sock" }).slice(0, 2),
				["codium", "code"],
			);
			equal(resolveEditorCli({ TERM: "xterm-256color" }, "linux", { findOnPath: () => "/usr/bin/code" }), null);

			const shim = [
				"@echo off",
				"setlocal",
				"set VSCODE_DEV=",
				"set ELECTRON_RUN_AS_NODE=1",
				'"%~dp0..\\Code.exe" "%~dp0..\\8a14f0cc1b\\resources\\app\\out\\cli.js" %*',
				"endlocal",
			].join("\r\n");
			const existing = new Set([
				"C:\\Users\\demo\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
				"C:\\Users\\demo\\AppData\\Local\\Programs\\Microsoft VS Code\\8a14f0cc1b\\resources\\app\\out\\cli.js",
			]);
			const cli = resolveEditorCli({ TERM_PROGRAM: "vscode" }, "win32", {
				findOnPath: (name) =>
					name === "code" ? "C:\\Users\\demo\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd" : null,
				readText: () => shim,
				fileExists: (file) => existing.has(file),
			});
			deepStrictEqual(cli, {
				name: "code",
				label: "VS Code",
				command: "C:\\Users\\demo\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
				argsPrefix: [
					"C:\\Users\\demo\\AppData\\Local\\Programs\\Microsoft VS Code\\8a14f0cc1b\\resources\\app\\out\\cli.js",
				],
				extraEnv: { ELECTRON_RUN_AS_NODE: "1", VSCODE_DEV: "" },
			});
		});

		it("opens existing files through the launch seam with --reuse-window and VSCODE_IPC_HOOK_CLI passThrough", () => {
			const calls: Array<{
				file: string;
				args: ReadonlyArray<string>;
				passThrough?: ReadonlyArray<string>;
				extraEnv?: Readonly<Record<string, string>>;
			}> = [];
			const cli = {
				name: "code",
				label: "VS Code",
				command: "/usr/bin/code",
				argsPrefix: [],
				extraEnv: {},
			};
			const opened = openFileInEditor("/work/analysis.ipynb", {
				cli,
				fileExists: (file) => file === "/work/analysis.ipynb",
				launch: (file, args, options) => {
					calls.push({
						file,
						args,
						...(options.passThrough ? { passThrough: options.passThrough } : {}),
						...(options.extraEnv ? { extraEnv: options.extraEnv } : {}),
					});
					return true;
				},
			});
			deepStrictEqual(opened, { ok: true, editor: "VS Code", path: "/work/analysis.ipynb" });
			equal(calls.length, 1);
			equal(calls[0]?.file, "/usr/bin/code");
			deepStrictEqual(calls[0]?.args, ["--reuse-window", "/work/analysis.ipynb"]);
			ok(calls[0]?.passThrough?.includes("VSCODE_IPC_HOOK_CLI"));

			const missing = openFileInEditor("/work/missing.ipynb", {
				cli,
				fileExists: () => false,
				launch: () => {
					throw new Error("must not launch for a missing file");
				},
			});
			equal(missing.ok, false);
		});

		it("prefers the VS Code family CLI with --wait --reuse-window in resolveExternalEditor when VISUAL and EDITOR are unset", () => {
			equal(
				resolveExternalEditor({ TERM_PROGRAM: "vscode", VISUAL: "nvim" }, () => {
					throw new Error("must not probe when VISUAL is set");
				}),
				"nvim",
			);
			equal(
				resolveExternalEditor({ TERM_PROGRAM: "vscode", CURSOR_TRACE_ID: "1" }, (candidates) =>
					candidates[0] === "cursor" ? "/usr/local/bin/cursor" : null,
				),
				"/usr/local/bin/cursor --wait --reuse-window",
			);
			equal(
				resolveExternalEditor({ TERM: "xterm-256color" }, (candidates) =>
					candidates.includes("nano") ? "/usr/bin/nano" : null,
				),
				"/usr/bin/nano",
			);
			equal(
				windowsEditorCommandLine(
					'"C:\\Users\\First Last\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd" --wait --reuse-window',
					"C:\\Users\\First Last\\AppData\\Local\\Temp\\draft.md",
				),
				'"C:\\Users\\First Last\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd" --wait --reuse-window "C:\\Users\\First Last\\AppData\\Local\\Temp\\draft.md"',
			);
		});

		it("invokes the stubbed openInEditor seam on 'o' in /views and falls back to path notice without an editor", async () => {
			const item: ViewArtifact = {
				id: "workspace:notebook",
				category: "workspace",
				title: "eda.ipynb",
				timestamp: 1_700_000_000_000,
				path: "/work/eda.ipynb",
				load: async () => ({ format: "text", lines: ["notebook preview"] }),
			};
			const openedPaths: string[] = [];
			const notices: Array<{ level: string; text: string }> = [];
			const withEditor = new ViewOverlayView({
				providers: [{ category: "workspace", list: async () => [item] }],
				editorName: "VS Code",
				openInEditor: (filePath) => {
					openedPaths.push(filePath);
					return { ok: true, editor: "VS Code", path: filePath };
				},
				notice: (level, text) => notices.push({ level, text }),
				onClose: () => {},
			});
			withEditor.refresh();
			await settle();
			withEditor.handleInput("\r");
			ok(stripTerminalSequences(withEditor.getHint(120)).includes("open in VS Code"));
			withEditor.handleInput("o");
			deepStrictEqual(openedPaths, ["/work/eda.ipynb"]);
			equal(notices.at(-1)?.text, "opened in VS Code: /work/eda.ipynb");

			const plainNotices: Array<{ level: string; text: string }> = [];
			const withoutEditor = new ViewOverlayView({
				providers: [{ category: "workspace", list: async () => [item] }],
				notice: (level, text) => plainNotices.push({ level, text }),
				onClose: () => {},
			});
			withoutEditor.refresh();
			await settle();
			withoutEditor.handleInput("\r");
			ok(stripTerminalSequences(withoutEditor.getHint(120)).includes("[o] path"));
			withoutEditor.handleInput("o");
			equal(plainNotices.at(-1)?.text, "artifact path: /work/eda.ipynb");
		});
	});
});

describe("runtime-component-boot", () => {
	const missingComponent = (id: RuntimeComponentId): RuntimeComponentInspection => ({
		id,
		state: "missing",
		command: `pancode programs install ${id}`,
	});

	function configureCopilotAndClaude(): void {
		initializePancodeHome();
		updateSettings((settings) => {
			settings.connections = [
				{ id: "claude-sub", runtime: "claude-sdk", defaultModel: "claude-sonnet-5" },
				{ id: "copilot", runtime: "copilot-sdk", defaultModel: "claude-haiku-5.5" },
			];
			settings.routes.main = "copilot/claude-haiku-5.5";
			settings.routes.agents = "claude-sub/claude-sonnet-5";
		});
	}

	test("restoreConfiguredRuntimeComponents restores missing SDKs (chat first), honors dry-run, and warns on failure", async () => {
		const settings = {
			connections: [
				{ id: "claude-sub", runtime: "claude-sdk", defaultModel: "claude-sonnet-5" },
				{ id: "copilot", runtime: "copilot-sdk", defaultModel: "claude-haiku-5.5" },
			],
			routes: { main: "copilot/claude-haiku-5.5" },
		};
		const events: string[] = [];
		const out = {
			completedStep: (text: string) => events.push(`ok:${text}`),
			note: (text: string) => events.push(`note:${text}`),
			warn: (text: string) => events.push(`warn:${text}`),
			commandAdvice: (lead: string, command: string) => events.push(`advice:${lead}|${command}`),
		};

		const dryInstalled: RuntimeComponentId[] = [];
		const dry = await restoreConfiguredRuntimeComponents(out, {
			dryRun: true,
			settings,
			inspect: missingComponent,
			install: async (id) => {
				dryInstalled.push(id);
				return "/unused";
			},
			usesOperator: () => false,
		});
		assert.deepEqual(dryInstalled, []);
		assert.deepEqual(dry.restored, []);
		assert.deepEqual(
			dry.missing.map((entry) => entry.id),
			["copilot-sdk", "claude-sdk"],
		);
		assert.ok(events.some((line) => line.includes("Would restore missing component copilot-sdk")));
		assert.ok(events.some((line) => line.includes("Would restore missing component claude-sdk")));

		events.length = 0;
		const installed: RuntimeComponentId[] = [];
		const restored = await restoreConfiguredRuntimeComponents(out, {
			settings,
			inspect: missingComponent,
			install: async (id) => {
				installed.push(id);
				return `/components/${id}`;
			},
			usesOperator: () => false,
		});
		assert.deepEqual(installed, ["copilot-sdk", "claude-sdk"]);
		assert.deepEqual(restored.restored, ["copilot-sdk", "claude-sdk"]);
		assert.deepEqual(restored.missing, []);
		assert.ok(events.some((line) => line === "ok:Restored copilot-sdk component (needed by connection copilot)"));
		assert.ok(events.some((line) => line === "ok:Restored claude-sdk component (needed by connection claude-sub)"));

		events.length = 0;
		const failed = await restoreConfiguredRuntimeComponents(out, {
			settings,
			inspect: missingComponent,
			install: async () => {
				throw new Error("offline");
			},
			usesOperator: () => false,
		});
		assert.deepEqual(failed.restored, []);
		assert.deepEqual(
			failed.missing.map((entry) => entry.id),
			["copilot-sdk", "claude-sdk"],
		);
		assert.ok(
			events.some(
				(line) =>
					line.startsWith("warn:Could not restore copilot-sdk") && line.includes("pancode programs install copilot-sdk"),
			),
		);
		assert.ok(events.some((line) => line.endsWith("|pancode programs install claude-sdk")));

		events.length = 0;
		const prepared = await restoreConfiguredRuntimeComponents(out, {
			settings: { connections: [{ id: "claude-sub", runtime: "claude-sdk" }], routes: {} },
			inspect: (id) => ({ id, state: "missing", command: `pancode programs install ${id}`, preparedPrefix: "/opt/sdk" }),
			install: async () => {
				throw new Error("must not install into prepared prefix");
			},
			usesOperator: () => false,
		});
		assert.deepEqual(prepared.restored, []);
		assert.ok(events.some((line) => line.includes("PANCODE_CLAUDE_SDK_DIR (/opt/sdk)")));
	});

	test("bare pancode refuses a missing chat SDK component before boot, naming the install command", async (t) => {
		const home = await isolatePancodeEnv("pancode-missing-component-boot-");
		const previousInteractive = process.env.PANCODE_INTERACTIVE;
		const previousInstantShell = process.env.PANCODE_INSTANT_SHELL;
		t.after(() => {
			if (previousInteractive === undefined) delete process.env.PANCODE_INTERACTIVE;
			else process.env.PANCODE_INTERACTIVE = previousInteractive;
			if (previousInstantShell === undefined) delete process.env.PANCODE_INSTANT_SHELL;
			else process.env.PANCODE_INSTANT_SHELL = previousInstantShell;
			home.restore();
		});
		process.env.PANCODE_INSTANT_SHELL = "0";
		configureCopilotAndClaude();
		updateSettings((settings) => {
			settings.connections.push({
				id: "local-ok",
				runtime: "ollama",
				url: "http://127.0.0.1:11434",
				defaultModel: "llama3",
			});
		});
		const settings = readSettings();
		const verdict = classifyDefaultConnection(settings, missingComponent);
		assert.equal(verdict.kind, "missing-component");

		let stderr = "";
		const errMock = mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
			stderr += String(chunk);
			return true;
		});
		t.after(() => errMock.mock.restore());

		process.env.PANCODE_INTERACTIVE = "1";
		let booted = false;
		const code = await runPancodeCommand(
			{},
			{
				inspectRuntimeComponent: missingComponent,
				bootOrchestrator: async () => {
					booted = true;
					return { exitCode: 0, bootTimeMs: 0 };
				},
			},
		);
		assert.equal(code, 2);
		assert.equal(booted, false);
		assert.match(stderr, /copilot needs the copilot-sdk component.*Run: pancode programs install copilot-sdk/u);

		// An explicit route override to another usable connection still boots.
		const overrideCode = await runPancodeCommand(
			{ route: { routes: { main: "local-ok/llama3" } } },
			{
				inspectRuntimeComponent: missingComponent,
				bootOrchestrator: async () => {
					booted = true;
					return { exitCode: 0, bootTimeMs: 0 };
				},
			},
		);
		assert.equal(overrideCode, 0);
		assert.equal(booted, true);

		// Non-TTY bare pancode also warns on stderr instead of staying silent.
		stderr = "";
		delete process.env.PANCODE_INTERACTIVE;
		const nonTtyCode = await runPancodeCommand(
			{},
			{
				inspectRuntimeComponent: missingComponent,
				bootOrchestrator: async () => ({ exitCode: 0, bootTimeMs: 0 }),
			},
		);
		assert.equal(nonTtyCode, 0);
		assert.match(stderr, /Run: pancode programs install copilot-sdk/u);
	});

	test("setup --next, upgrade --post-install, and doctor report missing copilot-sdk and claude-sdk with exact commands", async (t) => {
		const home = await isolatePancodeEnv("pancode-missing-component-surfaces-");
		const previousPrepared = process.env.PANCODE_CLAUDE_SDK_DIR;
		t.after(() => {
			if (previousPrepared === undefined) delete process.env.PANCODE_CLAUDE_SDK_DIR;
			else process.env.PANCODE_CLAUDE_SDK_DIR = previousPrepared;
			home.restore();
		});
		configureCopilotAndClaude();

		const next = await nextStepLines({}, "linux", missingComponent);
		const joinedNext = next.join("\n");
		assert.match(joinedNext, /copilot needs the copilot-sdk component.*Run: pancode programs install copilot-sdk/u);
		assert.match(
			joinedNext,
			/Configured connection claude-sub needs the claude-sdk component.*Run: pancode programs install claude-sdk/u,
		);
		assert.equal(
			joinedNext.match(/pancode programs install copilot-sdk/gu)?.length,
			1,
			"setup --next must not duplicate the install command",
		);

		// Real claude-sdk path via prepared prefix: doctor must flag the active fleet connection as broken.
		const emptyPrepared = join(home.dir, "empty-claude-sdk");
		mkdirSync(emptyPrepared, { recursive: true });
		process.env.PANCODE_CLAUDE_SDK_DIR = emptyPrepared;
		const modelFindings = await runDoctorModelChecks();
		const claudeRow = modelFindings.find((row) => row.name === "connection claude-sub");
		assert.ok(claudeRow, "doctor must report a configured claude-sdk connection");
		assert.equal(claudeRow.ok, false);
		assert.match(claudeRow.detail, /pancode programs install claude-sdk/u);
		assert.match(claudeRow.detail, /PANCODE_CLAUDE_SDK_DIR/u);

		// Upgrade --post-install calls restoreRuntimeComponents and surfaces its warnings under --json.
		const upgradeEnvKeys = ["PANCODE_INSTALL_GUI", "HOME", "USERPROFILE", "XDG_DATA_HOME"] as const;
		const savedUpgradeEnv = new Map(upgradeEnvKeys.map((key) => [key, process.env[key]]));
		process.env.PANCODE_INSTALL_GUI = "0";
		process.env.HOME = home.dir;
		process.env.USERPROFILE = home.dir;
		process.env.XDG_DATA_HOME = join(home.dir, ".local", "share");
		let upgradeCode: number;
		let stdout: string;
		try {
			({ value: upgradeCode, stdout } = await captureAsyncStdout(() =>
				runUpgradeCommand(["--post-install", "--json"], {
					inspectInstallation: () => inspectInstallation(),
					runDoctorFixAfterInstall: async () => {},
					restoreRuntimeComponents: (presenter, opts) =>
						restoreConfiguredRuntimeComponents(presenter, {
							...opts,
							inspect: missingComponent,
							install: async () => {
								throw new Error("network down");
							},
							usesOperator: () => false,
						}),
				}),
			));
		} finally {
			for (const [key, value] of savedUpgradeEnv) {
				if (value === undefined) Reflect.deleteProperty(process.env, key);
				else process.env[key] = value;
			}
		}
		assert.equal(upgradeCode, 0);
		const report = JSON.parse(stdout) as { warnings: string[]; advice: Array<{ command: string }> };
		assert.ok(report.warnings.some((line) => line.includes("pancode programs install copilot-sdk")));
		assert.ok(report.warnings.some((line) => line.includes("pancode programs install claude-sdk")));
		assert.ok(report.advice.some((item) => item.command === "pancode programs install copilot-sdk"));

		// chatReadinessFinding in doctor uses the same setup-status sentence when component is missing.
		const chatRow = chatReadinessFinding(false, [], missingComponent);
		assert.equal(chatRow.ok, false);
		assert.match(
			chatRow.detail,
			/connection 'copilot', model 'claude-haiku-5\.5';.*Run: pancode programs install copilot-sdk/u,
		);
	});
});
