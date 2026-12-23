// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { writeOfflineHubIndexSettings } from "../harness/scratch-env.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

interface Result {
	code: number | null;
	stdout: string;
	stderr: string;
}

function isolatedEnv(root: string): NodeJS.ProcessEnv {
	return {
		...process.env,
		NODE_ENV: "test",
		NO_COLOR: "1",
		HOME: root,
		USERPROFILE: root,
		PANCODE_HOME: root,
		PANCODE_CONFIG_DIR: join(root, "config"),
		PANCODE_DATA_DIR: join(root, "data"),
		PANCODE_STATE_DIR: join(root, "state"),
		PANCODE_CACHE_DIR: join(root, "cache"),
		PANCODE_REQUIRE_HOME_PREFIX: "1",
		PANCODE_PACKAGE_ROOT: "",
	};
}

async function run(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Result> {
	const child = spawn(process.execPath, [bin, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (text: string) => {
		stdout += text;
	});
	child.stderr.on("data", (text: string) => {
		stderr += text;
	});
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`installed CLI timeout: ${args.join(" ")}\n${stdout}\n${stderr}`));
		}, 20_000);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
	});
}

/**
 * Runs npm without blocking the event loop, so the test's own timeout stays
 * the one hang guard: when it fires, `signal` aborts and kills npm. A
 * synchronous call with a shorter private limit capped the registry-bound
 * install at half the budget (packument revalidation once npm's cache is over
 * five minutes old) and hid where the time went. On failure the error carries
 * the elapsed time and npm's http log, which names a stalled registry request.
 */
async function npm(args: string[], cwd: string, signal: AbortSignal): Promise<string> {
	// A direct npm process on Windows avoids a shell and releases its handles when killed.
	const [command, prefix] =
		process.platform === "win32"
			? [process.execPath, [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")]]
			: ["npm", []];
	const started = Date.now();
	const child = spawn(command, [...prefix, ...args, "--loglevel=http"], {
		cwd,
		signal,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (text: string) => {
		stdout += text;
	});
	child.stderr.on("data", (text: string) => {
		stderr += text;
	});
	const outcome = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
		child.once("error", (error) => resolve({ code: null, error }));
		child.once("close", (code) => resolve({ code }));
	});
	if (outcome.code === 0) return stdout;
	const reason = outcome.error ? outcome.error.message : `exit ${outcome.code}`;
	const message = `npm ${args[0]} failed (${reason}) after ${Date.now() - started}ms\n${stderr.slice(-8000)}`;
	// Once the test has timed out its rejection is no longer reported, so the log is printed.
	if (signal.aborted) console.error(message);
	throw new Error(message);
}

function emittedFilesContaining(packageRoot: string, marker: string | RegExp): Set<string> {
	const matches = new Set<string>();
	for (const entry of readdirSync(join(packageRoot, "dist"), { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
		const path = join(entry.parentPath, entry.name);
		const text = readFileSync(path, "utf8");
		if (typeof marker === "string" ? text.includes(marker) : marker.test(text)) matches.add(realpathSync(path));
	}
	return matches;
}

describe("smoke/installed package", { concurrency: false }, () => {
	// pnpm's store does not warm npm's cache. Allow a cold consumer install
	// with normal registry freshness checks after dependency upgrades: npm pack
	// and install share this whole budget through the test's abort signal, and
	// the CLI subprocesses below retain their separate 20-second timeout.
	// Cold Windows installs need more time to extract the package and dependencies.
	it("runs, carries the patched TUI and lists every built-in agent recipe from an installed package", {
		timeout: process.platform === "win32" ? 480_000 : 180_000,
	}, async (t) => {
		const work = mkdtempSync(join(tmpdir(), "pancode-installed-package-"));
		const prefix = join(work, "prefix");
		const foreign = join(work, "foreign-project");
		const home = join(work, "home");
		try {
			mkdirSync(prefix, { recursive: true });
			mkdirSync(foreign, { recursive: true });
			const packed = process.env.PANCODE_RELEASE_TARBALL
				? [{ filename: process.env.PANCODE_RELEASE_TARBALL }]
				: (JSON.parse(await npm(["pack", "--json", "--pack-destination", work], ROOT, t.signal)) as Array<{
						filename?: string;
					}>);
			strictEqual(packed.length, 1, "npm pack must produce one tarball");
			const filename = packed[0]?.filename;
			ok(filename);
			await npm(
				[
					"install",
					"--prefix",
					prefix,
					"--package-lock=false",
					"--no-audit",
					"--no-fund",
					process.env.PANCODE_RELEASE_TARBALL ?? join(work, filename),
				],
				prefix,
				t.signal,
			);

			const packageRoot = join(prefix, "node_modules", "@panmorphic", "pancode");
			const bin = join(packageRoot, "dist", "cli", "index.js");
			// One package, one command: npm links the pancode bin from the tarball alone.
			ok(existsSync(join(prefix, "node_modules", ".bin", "pancode")), "npm must link the pancode bin");
			ok(!existsSync(join(prefix, "node_modules", ".bin", "panstore")), "pancode store is the store's one command");
			ok(!existsSync(join(prefix, "node_modules", "@pancode")), "the package installs with no @pancode/* package");
			const storeHelp = await run(bin, ["store", "--help"], foreign, isolatedEnv(home));
			strictEqual(storeHelp.code, 0, storeHelp.stderr);
			const version = await run(bin, ["--version"], foreign, isolatedEnv(home));
			strictEqual(version.code, 0, version.stderr);
			// A development tree packs as `0.6.0-dev (unreleased · <commit>)`; a release packs as the bare version.
			match(version.stdout, /^PanCode \d+\.\d+\.\d+(?:-[\w.]+)?(?: \(unreleased · [0-9a-f]+(?:-dirty)?\))?$/mu);

			// Ordinary npm consumers receive a pi-tui that lacks the editor and search
			// seams. The built application must carry that implementation itself, and
			// its engine subclass supplies application-first input over stock Pi.
			const tuiChunks = emittedFilesContaining(packageRoot, /(?<![\w$])TuiAltScreen\s*=\s*class\b/);
			strictEqual(tuiChunks.size, 1, "one bundled patched TUI implementation");
			const tuiChunk = [...tuiChunks][0];
			ok(tuiChunk);
			const instrumentedChunks = emittedFilesContaining(packageRoot, /(?<![\w$])InstrumentedTuiAltScreen\s*=\s*class\b/);
			strictEqual(instrumentedChunks.size, 1, "one bundled application-input TUI implementation");
			const instrumentedChunk = [...instrumentedChunks][0];
			ok(instrumentedChunk);
			// Headless boots reach the registry without the terminal engine (src/engine/keybinding-registry.ts), so it
			// may sit in its own chunk; there must be one, or setKeybindings would miss what the TUI reads.
			const keybindingChunks = emittedFilesContaining(packageRoot, /(?<![\w$])KeybindingsManager\s*=\s*class\b/);
			strictEqual(keybindingChunks.size, 1, "one bundled keybinding registry");
			const keybindingChunk = [...keybindingChunks][0];
			ok(keybindingChunk);
			const keyboardChild = `
			 import assert from "node:assert/strict";
			 import { createRequire } from "node:module";
			 import { pathToFileURL } from "node:url";
			 import { existsSync } from "node:fs";
			 import { dirname, join } from "node:path";
			 const bundled = await import(pathToFileURL(process.argv[1]).href);
			 const require = createRequire(pathToFileURL(process.argv[1]));
			 const ordinary = require.resolve("@earendil-works/pi-tui");
			 const instrumented = await import(pathToFileURL(process.argv[2]).href);
			 const keys = await import(pathToFileURL(process.argv[3]).href);
			 const stock = await import(pathToFileURL(ordinary).href);
			 assert.equal(stock.TuiAltScreen.prototype.setApplicationInputPolicy, undefined);
			 assert.equal(typeof instrumented.InstrumentedTuiAltScreen.prototype.setApplicationInputPolicy, "function");
			 for (const platform of ["darwin", "linux", "win32"]) {
			  for (const arch of ["arm64", "x64"]) {
			   const filename = platform + "-platform" + (platform === "linux" ? "-x11" : "") + ".node";
			   assert.ok(existsSync(join(dirname(ordinary), "..", "native", platform, "prebuilds", platform + "-" + arch, filename)), filename + " " + arch);
			  }
			 }
			 const noop = () => {};
			 let ingress = noop;
			 const terminal = { columns: 80, rows: 24, kittyProtocolActive: false, start: fn => ingress = fn, stop: noop, write: noop, moveBy: noop, hideCursor: noop, showCursor: noop, clearLine: noop, clearFromCursor: noop, clearScreen: noop, setTitle: noop, setProgress: noop };
			 const observer = { beginFrame: () => 1, endFrame: noop, beginPhase: () => 1, endPhase: noop };
			 const tui = new instrumented.InstrumentedTuiAltScreen(terminal, observer);
			 const input = new bundled.Input();
			 const root = new bundled.VStack();
			 root.addChild(new bundled.ScrollView(new bundled.Text("alpha\\nalpha", 0, 0), { primary: true }), { grow: 1 }); root.addChild(input);
			 tui.addChild(root); tui.setFocus(input);
			 keys.setKeybindings(new keys.KeybindingsManager(keys.TUI_KEYBINDINGS, { "tui.altScreen.search": "ctrl+r", "tui.input.submit": "ctrl+u" }));
			 let submitted = 0; let actions = 0; let permission = true;
			 input.onSubmit = () => submitted++;
			 tui.setApplicationInputPolicy(data => { actions++; if (permission && keys.matchesKey(data, "ctrl+r")) return { consume: true }; if (keys.matchesKey(data, "ctrl+u")) { input.applyEdit("deleteToLineStart"); return { consume: true }; } });
			 tui.start(); tui.renderNow();
			 try {
			  ingress(String.fromCharCode(18)); assert.equal(tui.isSearchFocused, false);
			  permission = false; ingress(String.fromCharCode(18)); assert.equal(tui.isSearchFocused, true);
			  tui.undoSearchQuery(); tui.closeSearch();
			  for (const char of "draft") ingress(char); ingress(String.fromCharCode(21)); assert.equal(input.getValue(), ""); assert.equal(submitted, 0);
			  const before = actions; ingress(String.fromCharCode(27) + "[108;3:3u"); assert.equal(actions, before);
			  assert.equal(typeof bundled.Editor.prototype.applyEdit, "function");
			  process.stdout.write("packed-keyboard-ok\\n");
			 } finally { tui.stop(); }
			`;
			const keyboardReceipt = execFileSync(
				process.execPath,
				["--input-type=module", "-e", keyboardChild, tuiChunk, instrumentedChunk, keybindingChunk],
				{
					cwd: foreign,
					env: isolatedEnv(home),
					encoding: "utf8",
					timeout: 20_000,
				},
			);
			match(keyboardReceipt, /packed-keyboard-ok/u);
			for (const notice of [
				"pi-tui-LICENSE",
				"marked-LICENSE",
				"marked-cjk-friendly-LICENSE",
				"get-east-asian-width-LICENSE",
			]) {
				ok(existsSync(join(packageRoot, "dist", "assets", "tui-notices", notice)));
			}
			const hubHome = join(work, "isolated hub home with spaces");
			const hubProject = join(work, "isolated hub project with spaces");
			mkdirSync(hubHome, { recursive: true });
			mkdirSync(hubProject, { recursive: true });
			writeOfflineHubIndexSettings(join(hubHome, "config"));
			const hubEnv = isolatedEnv(hubHome);
			const hubJson = async (args: string[], cwd = hubProject, env = hubEnv): Promise<unknown> => {
				const result = await run(bin, [...args, "--json"], cwd, env);
				strictEqual(result.code, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
				return JSON.parse(result.stdout);
			};

			// 1. Pristine isolated home/project check BEFORE installing any hub pack:
			// The pristine agents CLI before install is the decisive packaged-runtime assertion.
			// It verifies the packaged binary in an isolated child environment, ensuring that
			// the packaged runtime discovers all 18 built-in agent recipes and resolves their
			// bound skills against the installed package hub/packs/skills root before any
			// packs are installed.
			const pristineBuiltinSpecs = (await hubJson(["agents", "--all"])) as Array<{ id: string; skills: string[] }>;
			const builtinSourceDir = join(packageRoot, "src", "domains", "agents", "builtins");
			const builtinSourceIds = readdirSync(builtinSourceDir)
				.filter((name) => name.endsWith(".md"))
				.map((name) => name.slice(0, -3))
				.sort();
			strictEqual(builtinSourceIds.length, 18, "expected 18 built-in agent recipes");
			deepStrictEqual(
				pristineBuiltinSpecs.map((spec) => spec.id).sort(),
				builtinSourceIds,
				"pristine environment must list all 18 built-in agent recipes",
			);
			const builtinSpecsWithSkills = pristineBuiltinSpecs.filter((spec) => spec.skills.length > 0);
			ok(builtinSpecsWithSkills.length > 0, "built-in recipes must declare bound skills");
		} finally {
			rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		}
	});
});
