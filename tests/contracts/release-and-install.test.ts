// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, doesNotThrow, match, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { isPackagedPath } from "../../scripts/build/package-files.js";
import { buildIdPlugin, currentBuildId, filesToPrune } from "../../scripts/build/tsup.config.js";
import { shippedAdvisoryFindings } from "../../scripts/release/release-audit.mjs";
import { readmeInstallVersion, releaseVersionErrors } from "../../scripts/release/release-version-policy.mjs";
import {
	buildDeferredRemovalCmdSpawn,
	buildDeferredRemovalScript,
	type DeferredDataCleanup,
	runUninstallCommand,
	writeDeferredRemovalScriptFile,
} from "../../src/cli/uninstall.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { incompleteInstallationAcpAdvice } from "../../src/core/incomplete-installation.js";
import { readPantermVersion, resolvePackageRoot } from "../../src/core/package-root.js";
import { relaunchScript } from "../../src/core/relaunch-script.js";
import { relaunchCurrentProcess, resolveRestartTarget, restartPreflight } from "../../src/core/restart-handoff.js";
import { activatedNativeSwitch } from "../../src/core/running-build.js";
import { packageManagerLaunch } from "../../src/core/self-update.js";
import { LAUNCHER_WINDOW_ENV } from "../../src/core/terminal-host.js";
import { parseTomlDocument, tomlTableAt } from "../../src/core/toml.js";
import { resetXdgCache } from "../../src/core/xdg.js";
import { fleetPackLaunch } from "../../src/domains/dispatch/fleet-host-install.js";
import { missingChunkNotice } from "../../src/domains/dispatch/worker-spawn.js";
import { pnpmAddLaunch } from "../../src/domains/install/deferred-update.js";
import {
	INSTALLER_LAUNCHER_MARK,
	INSTALLER_OWNED_ENTRIES,
	type Installation,
} from "../../src/domains/install/install-method.js";
import { ApplicationInputTuiMainScreen, type ProcessTerminal, type Terminal, VStack } from "../../src/engine/tui.js";
import { createStaleBuildNotice } from "../../src/interactive/stale-build.js";
import { createProcessTerminalLease } from "../../src/interactive/terminal-lease.js";
import { findPanterm, pantermConfigFiles, pantermShell } from "../../src/lib/panterm/config.js";
import { resolveProgramBinary } from "../../src/lib/programs/resolve.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("release-boundary", () => {
	describe("published dependency advisory boundary", () => {
		const clean = () => ({
			advisories: {},
			metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
		});
		it("accepts a complete clean pnpm report and refuses an unknown advisory state", () => {
			assert.deepEqual(shippedAdvisoryFindings(clean()), { notes: [], errors: [] });
			for (const report of [null, {}, { error: { code: "ERR_PNPM_AUDIT_BAD_RESPONSE" } }, { advisories: {} }]) {
				assert.throws(() => shippedAdvisoryFindings(report), /unknown/);
			}
			const missing = clean();
			missing.metadata.vulnerabilities.high = 1;
			assert.throws(() => shippedAdvisoryFindings(missing), /without advisory details/);
		});
		it("blocks high and critical advisories while keeping lesser findings visible", () => {
			const report = clean();
			report.advisories = Object.fromEntries(
				["moderate", "high", "critical"].map((severity) => [
					severity,
					{
						module_name: `dependency-${severity}`,
						severity,
						vulnerable_versions: "<2.0.0",
						recommendation: "Upgrade to 2.0.0",
					},
				]),
			);
			const result = shippedAdvisoryFindings(report);
			assert.equal(result.notes.length, 1);
			assert.match(result.notes[0] ?? "", /moderate.*dependency-moderate/);
			assert.equal(result.errors.length, 2);
			assert.match(result.errors.join("\n"), /Upgrade to 2.0.0/);
		});
	});

	describe("release version boundary", () => {
		it("keeps local development installs pinned to the latest dated stable release", () => {
			const changelog =
				"# Changelog\n\n## Unreleased\n\n## 0.4.5-beta.1 - 2026-09-07\n\n## 0.4.4 - 2026-09-05\n\n## 0.4.3 - 2026-09-01\n";
			assert.equal(readmeInstallVersion({ version: "0.4.5-dev.0", changelog }), "0.4.4");
			assert.equal(readmeInstallVersion({ version: "0.4.5", changelog }), "0.4.4");
			assert.equal(readmeInstallVersion({ version: "0.4.5-beta.1", changelog }), "0.4.4");
			assert.equal(readmeInstallVersion({ version: "0.4.5", changelog: "## 0.4.5 - 2026-09-07\n" }), "0.4.5");
		});

		it("has no install version before the first release and does not excuse named notes on a development version", () => {
			assert.equal(readmeInstallVersion({ version: "0.4.5-dev.0", changelog: "## Unreleased\n" }), null);
			assert.equal(readmeInstallVersion({ version: "0.4.5-dev.0", changelog: "## 0.4.4 - 2026-09-05\n" }), "0.4.5-dev.0");
			assert.notDeepEqual(
				releaseVersionErrors({ version: "0.4.5-dev.0", changelog: "## Unreleased\n", releaseContext: true }),
				[],
			);
		});

		it("allows an Unreleased section during development", () => {
			assert.deepEqual(
				releaseVersionErrors({
					version: "0.4.2",
					changelog: "# Changelog\n\n## Unreleased\n\n- Work in progress.\n",
					releaseContext: false,
				}),
				[],
			);
		});

		it("refuses Unreleased notes for a tag or publish", () => {
			const errors = releaseVersionErrors({
				version: "0.4.2",
				changelog: "# Changelog\n\n## Unreleased\n",
				releaseContext: true,
			});
			assert.equal(errors.length, 1);
			assert.match(errors[0] ?? "", /before publishing/);
		});

		it("requires the exact package version and a release date when immutable", () => {
			assert.match(
				releaseVersionErrors({
					version: "0.4.2",
					changelog: "# Changelog\n\n## 0.4.1 - 2026-09-01\n",
					releaseContext: true,
				})[0] ?? "",
				/must name the same release/,
			);
			assert.match(
				releaseVersionErrors({
					version: "0.4.2",
					changelog: "# Changelog\n\n## 0.4.2 - Unreleased\n",
					releaseContext: true,
				})[0] ?? "",
				/YYYY-MM-DD/,
			);
			assert.deepEqual(
				releaseVersionErrors({
					version: "0.4.2",
					changelog: "# Changelog\n\n## 0.4.2 - 2026-09-01\n",
					releaseContext: true,
				}),
				[],
			);
		});
	});

	describe("packaged docs link boundary", () => {
		const files = (
			JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { files: string[] }
		).files;
		it("ships docs Markdown but not the repo-only files packaged docs used to link", () => {
			for (const shipped of [
				"docs/guide/gui.md",
				"docs/architecture/pi-boundary.md",
				"src/core/config.ts",
				"dist/cli/index.js",
			]) {
				assert.equal(isPackagedPath(shipped, files), true, shipped);
			}
			for (const repoOnly of [
				"tests/boundaries/check-boundaries.ts",
				"scripts/ci/check-hygiene.ts",
				"scripts/maint/install-local.sh",
				"patches/README.md",
				"apps/pancode-gui/server/ssh-model.ts",
				"docs/pi-surface.json",
				"dist/cli/index.js.map",
			]) {
				assert.equal(isPackagedPath(repoOnly, files), false, repoOnly);
			}
		});
	});
});

describe("release builds and pruned chunks", () => {
	const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

	it("qualifies a release from a clean build while pnpm run build stays incremental", () => {
		const pkg = JSON.parse(read("package.json"));
		ok(!pkg.scripts.build.includes("--clean"));
		match(pkg.scripts["build:release"], /scripts\/build\/build\.ts --clean/u);
		match(read("scripts/release/build.mjs"), /pnpmArgv\(\["run", "build:release"\]\)/u);
	});

	it("keeps per-build records out of the package and checks dist against build.json", () => {
		ok(JSON.parse(read("package.json")).files.includes("!dist/builds"));
		match(read("scripts/release/check-release.mjs"), /checkBuildInventory\(\);/u);
	});

	it("names the parent's build when a worker cannot load a chunk", () => {
		const notice = missingChunkNotice("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/x/dist/chunk-a.js'", "b-1");
		match(notice ?? "", /parent's build b-1/u);
		strictEqual(missingChunkNotice("TypeError: boom", "b-1"), null);
	});
});

describe("release-plan", () => {
	const buildModule = "../../scripts/release/build.mjs";
	const bundleModule = "../../scripts/release/bundle.mjs";
	const publishModule = "../../scripts/release/publish.mjs";
	const gateEnvModule = "../../scripts/ci/gate-env.mjs";

	describe("release decisions", () => {
		it("publishes stable and rc versions to latest, and a development version nowhere", async () => {
			const { releaseChannel } = await import(buildModule);
			strictEqual(releaseChannel("0.9.0"), "latest");
			strictEqual(releaseChannel("0.9.1-rc.2"), "latest");
			for (const version of ["0.9.1-dev", "0.9.1-dev.3", "0.9.1-beta.1", "0.9", "v0.9.0"])
				strictEqual(releaseChannel(version), null, version);
		});

		it("pins one Node archive by SHA-256 for every bundle target", async () => {
			const { runtime, TARGETS, bundleName } = await import(bundleModule);
			deepStrictEqual(TARGETS, ["linux-x64", "darwin-arm64", "win-x64"]);
			for (const target of TARGETS) {
				const pin = runtime.targets[target];
				strictEqual(pin.url.includes(`/v${runtime.version}/node-v${runtime.version}-`), true, target);
				strictEqual(/^[a-f0-9]{64}$/u.test(pin.sha256), true, target);
			}
			strictEqual(bundleName("0.9.0", "linux-x64"), "pancode-0.9.0-linux-x64.tar.gz");
		});

		it("refuses to publish a development version, a dirty build or an asset that differs from SHA256SUMS", async () => {
			const { readRelease } = await import(publishModule);
			// The checkout may be a development tree, so the release names its own version and changelog.
			const version = "1.2.3";
			const changelog = `# Changelog\n\n## ${version} - 2026-01-01\n`;
			const scratch = mkdtempSync(join(tmpdir(), "pancode-release-"));
			try {
				mkdirSync(join(scratch, "assets"));
				const tarball = Buffer.from("tarball bytes");
				const write = (release: Record<string, unknown>, served = tarball) => {
					writeFileSync(join(scratch, "assets", "package.tgz"), served);
					writeFileSync(
						join(scratch, "assets", "SHA256SUMS"),
						`${createHash("sha256").update(tarball).digest("hex")}  package.tgz\n`,
					);
					writeFileSync(
						join(scratch, "release.json"),
						JSON.stringify({
							name: "@panstudio/pancode",
							version,
							commit: "0".repeat(40),
							dirty: false,
							channel: "latest",
							tarball: "package.tgz",
							integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
							assets: ["package.tgz", "SHA256SUMS"],
							...release,
						}),
					);
				};
				write({});
				doesNotThrow(() => readRelease(scratch, undefined, changelog));
				doesNotThrow(() => readRelease(scratch, "0".repeat(40), changelog));
				throws(() => readRelease(scratch, "1".repeat(40), changelog), /not this run's commit 1{40}/u);
				write({ channel: null });
				throws(() => readRelease(scratch, undefined, changelog), /development version/u);
				write({ dirty: true });
				throws(() => readRelease(scratch, undefined, changelog), /uncommitted changes/u);
				write({}, Buffer.from("other bytes"));
				throws(() => readRelease(scratch, undefined, changelog), /does not match SHA256SUMS/u);
			} finally {
				rmSync(scratch, { recursive: true, force: true });
			}
		});
	});

	describe("gate environment", () => {
		it("gives every gate process one zone and locale, with a named override for sweeps", async () => {
			const { pinGateEnv } = await import(gateEnvModule);
			deepStrictEqual(
				pinGateEnv({ TZ: "America/Chicago", LANG: "de_DE.UTF-8", LANGUAGE: "de", LC_TIME: "de_DE" }, "linux"),
				{
					TZ: "UTC",
					LANG: "C.UTF-8",
					LC_ALL: "C.UTF-8",
				},
			);
			strictEqual(pinGateEnv({ PANCODE_TEST_TZ: "Pacific/Kiritimati" }, "linux").TZ, "Pacific/Kiritimati");
			deepStrictEqual(pinGateEnv({ LANG: "de_DE.UTF-8" }, "win32"), { TZ: "UTC", LANG: "de_DE.UTF-8" });
		});
	});
});

describe("contracts/launcher-guard", () => {
	/**
	 * bin/pancode.cjs decides, before dist/ is loaded, whether this Node can run
	 * PanCode (#408). Its floor must match the floor of package.json engines.node, which also
	 * excludes Node 26.0.0 to 26.15.0 (V8 JSON.parse memory corruption, CVE-2026-143945).
	 */
	const require = createRequire(import.meta.url);
	const guard = require("../../bin/pancode.cjs") as {
		isSupportedNode: (version: string, min?: number[]) => boolean;
		MIN_NODE: number[];
		vulnerableNode: (version: string) => unknown;
		updatableRoot: (path: typeof posix, root: string) => boolean;
	};

	it("compares major, minor and patch against the engines floor", () => {
		const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
			engines: { node: string };
		};
		deepStrictEqual(pkg.engines.node, `>=${guard.MIN_NODE.join(".")} <26 || >=26.15.1`);
		for (const [version, supported] of [
			["18.20.8", false],
			["20.19.5", false],
			["22.24.0", false],
			["24.6.9", false],
			["24.7.0", true],
			["v24.7.1", true],
			["garbage", false],
		] as const) {
			strictEqual(guard.isSupportedNode(version), supported, version);
		}
	});

	it("refuses the Node 26 releases whose JSON.parse corrupts memory, the window engines.node excludes", () => {
		for (const [version, refused] of [
			["24.22.3", false],
			["25.9.0", false],
			["26.0.0", true],
			["v26.14.0", true],
			["26.15.0", true],
			["26.15.1", false],
			["27.0.0", false],
		] as const) {
			strictEqual(guard.vulnerableNode(version) !== null, refused, version);
		}
	});

	it("registers sessions for a global install of the scoped package and for nothing else", () => {
		for (const [root, updatable] of [
			["/home/u/.nvm/versions/node/v24.1.0/lib/node_modules/@panstudio/pancode", true],
			["/home/u/.volta/tools/image/packages/pancode/lib/node_modules/@panstudio/pancode", true],
			["/home/u/.bun/install/global/node_modules/@panstudio/pancode", true],
			["/home/u/.local/share/pnpm/global/5/.pnpm/@panstudio+pancode@0.9.0/node_modules/@panstudio/pancode", true],
			["/home/u/.npm/_npx/1a2b3c/node_modules/@panstudio/pancode", false],
			["/home/u/project/node_modules/@panstudio/pancode", false],
			["/home/u/.local/share/pancode-install/versions/0.9.0/lib/node_modules/pancode", false],
			["/home/u/src/pancode", false],
		] as const) {
			strictEqual(guard.updatableRoot(posix, root), updatable, root);
		}
	});
});

describe("packageManagerLaunch", () => {
	it("runs pnpm directly off Windows", () => {
		deepStrictEqual(packageManagerLaunch("pnpm", ["run", "build"], "linux"), { file: "pnpm", args: ["run", "build"] });
	});

	it("runs the cmd shim through cmd.exe on Windows", () => {
		deepStrictEqual(packageManagerLaunch("pnpm", ["run", "build"], "win32", "C:\\Windows\\system32\\cmd.exe"), {
			file: "C:\\Windows\\system32\\cmd.exe",
			args: ["/d", "/s", "/c", "pnpm.cmd", "run", "build"],
		});
		deepStrictEqual(packageManagerLaunch("npm", ["pack", "--json"], "win32", undefined).file, "cmd.exe");
	});

	it("packs fleet installs through the npm shim without passing the destination path", () => {
		deepStrictEqual(fleetPackLaunch("C:\\src\\pancode", "C:\\Users\\A B\\cache\\fleet-install-x", "win32"), {
			file: process.env.ComSpec || "cmd.exe",
			args: ["/d", "/s", "/c", "npm.cmd", "pack", "..\\..\\..\\..\\src\\pancode", "--ignore-scripts", "--json"],
			cwd: "C:\\Users\\A B\\cache\\fleet-install-x",
		});
		deepStrictEqual(fleetPackLaunch("/r", "/d", "linux"), {
			file: "npm",
			args: ["pack", "--ignore-scripts", "--json", "--pack-destination", "/d"],
			cwd: "/r",
		});
	});

	it("runs a bare pnpm through the cmd shim in deferred updates", () => {
		deepStrictEqual(pnpmAddLaunch("C:\\pnpm\\pnpm", "pancode@1.2.3", "win32").args, [
			"/d",
			"/s",
			"/c",
			"pnpm.cmd",
			"add",
			"-g",
			"pancode@1.2.3",
		]);
		deepStrictEqual(pnpmAddLaunch("/bin/pnpm", "x@1", "linux"), { file: "/bin/pnpm", args: ["add", "-g", "x@1"] });
	});

	it("refuses arguments cmd.exe would reinterpret", () => {
		for (const arg of ["a&calc", "x|y", "%PATH%", 'q"', "has space", "a^b"])
			throws(() => packageManagerLaunch("npm", ["install", arg], "win32"), /Refusing/);
	});
});

describe("stale-build-replaced", () => {
	const cleanups: (() => void | Promise<void>)[] = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	function missingChunk(path: string): NodeJS.ErrnoException {
		const error: NodeJS.ErrnoException = new Error(`Cannot find module '${path}' imported from somewhere`);
		error.code = "ERR_MODULE_NOT_FOUND";
		return error;
	}

	it("mints a fresh build id for every build the bundler starts, watch rebuilds included", () => {
		const starts: (() => void)[] = [];
		const loads: (() => { contents: string })[] = [];
		buildIdPlugin.setup({
			onStart: (callback) => starts.push(callback),
			onLoad: (_options, callback) => loads.push(callback),
		});
		const ids: string[] = [];
		for (let build = 0; build < 2; build++) {
			for (const start of starts) start();
			const contents = loads[0]?.().contents ?? "";
			assert.ok(contents.includes(JSON.stringify(currentBuildId())), "the build id module carries this build's id");
			ids.push(currentBuildId());
		}
		assert.notEqual(ids[0], ids[1]);
	});

	it("prunes only chunks that neither the new build nor a build a live process runs still lists", () => {
		const present = ["cli/index.js", "chunk-NEW.js", "chunk-HELD.js", "chunk-GONE.js", "chunk-SHARED.js"];
		const current = ["cli/index.js", "chunk-NEW.js", "chunk-SHARED.js", "gui/client/index.html"];
		const lists = new Map([
			["held", ["cli/index.js", "chunk-HELD.js", "chunk-SHARED.js"]],
			["dead", ["cli/index.js", "chunk-GONE.js"]],
		]);
		assert.deepEqual(filesToPrune(present, current, lists, new Set(["held", "unknown"])), ["chunk-GONE.js"]);
		assert.deepEqual(
			filesToPrune(present, current, lists, new Set()),
			["chunk-HELD.js", "chunk-GONE.js"],
			"with no live holder the result equals a clean build",
		);
	});

	it("tells an ACP client to restart the agent when its build was replaced", () => {
		const root = mkdtempSync(join(tmpdir(), "pancode-acp-replaced-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const outputDir = join(root, "dist");
		mkdirSync(outputDir);
		writeFileSync(join(outputDir, "build.json"), JSON.stringify({ id: "new-build", files: [] }));
		const advice = incompleteInstallationAcpAdvice(missingChunk(join(outputDir, "chunk-gone.js")), {
			outputDir,
			runningId: "old-build",
		});
		assert.equal(advice?.reason, "build_replaced");
		assert.match(advice?.message ?? "", /replaced; restart the agent from your editor/u);
		assert.doesNotMatch(advice?.message ?? "", /gui|chunk-gone|\n/iu, "host text only, no GUI advice and no path");
		assert.equal(incompleteInstallationAcpAdvice(new Error("unrelated")), null);
	});

	class QuietTerminal implements Terminal {
		columns = 80;
		rows = 24;
		kittyProtocolActive = false;
		start(): void {}
		stop(): void {}
		async drainInput(): Promise<void> {}
		write(): void {}
		moveBy(): void {}
		hideCursor(): void {}
		showCursor(): void {}
		clearLine(): void {}
		clearFromCursor(): void {}
		clearScreen(): void {}
		setTitle(): void {}
		setProgress(): void {}
		setProgramStatus(): void {}
	}

	it("shows a notice and keeps the TUI running when a lazy chunk a rebuild deleted fails to load", () => {
		const noop = (): void => {};
		const terminal = new QuietTerminal();
		const tui = new ApplicationInputTuiMainScreen(terminal);
		const handlers = new Map<string, (...args: unknown[]) => void>();
		const shutdowns: number[] = [];
		const lease = createProcessTerminalLease({
			settings: structuredClone(DEFAULT_SETTINGS),
			testing: {
				shell: {
					terminal: terminal as unknown as ProcessTerminal,
					tui,
					mount(root, focus) {
						tui.addChild(root);
						tui.setFocus(focus);
					},
					anchor: async () => 0,
					releaseAnchor: noop,
					stop: noop,
					settle: async () => {},
					complete: noop,
					commitCurrentFrame: async () => null,
					hasObservedBackpressure: () => false,
					setStreamPacingActive: noop,
					nextCommittedFrame: async () => null,
				},
				termination: {
					installSignalHandlers: noop,
					releaseInterruptOwnership: () => noop,
					onDrain: noop,
					shutdown: async (code) => {
						shutdowns.push(code);
					},
				},
				signals: {
					on: (event: string, handler: (...args: unknown[]) => void) => {
						handlers.set(event, handler);
						return process;
					},
					off: () => process,
				} as unknown as Pick<NodeJS.Process, "on" | "off">,
				write: noop,
			},
		});
		cleanups.push(() => lease.close());
		lease.registerApplicationInput(() => undefined);
		const root = new VStack();
		root.addChild(lease.editor);
		const notices: string[] = [];
		assert.equal(
			lease.adopt({
				root,
				editorChrome: {},
				admitSubmission: async () => {},
				notice: (text) => notices.push(text),
			}),
			true,
		);
		const gone = missingChunk(join(resolvePackageRoot(), "dist", "chunk-replaced-by-rebuild.js"));
		handlers.get("unhandledRejection")?.(gone, Promise.resolve());
		assert.equal(notices.length, 1, "the advice reaches the operator as a notice");
		assert.deepEqual(shutdowns, [], "the session keeps running");
	});

	it("follows activated native installs for stale-build notices, preflight, and switched exec without retargeting relaunchScript", async () => {
		const root = mkdtempSync(join(tmpdir(), "pancode-native-switch-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const oldVer = join(root, "versions", "0.9.8");
		const newVer = join(root, "versions", "0.9.9");
		const oldPkg = join(oldVer, "lib", "node_modules", "pancode");
		const newPkg = join(newVer, "lib", "node_modules", "pancode");
		const oldEntry = join(oldPkg, "dist", "cli", "index.js");
		const newEntry = join(newPkg, "dist", "cli", "index.js");
		mkdirSync(join(oldPkg, "dist", "cli"), { recursive: true });
		mkdirSync(join(oldPkg, "bin"), { recursive: true });
		mkdirSync(join(newPkg, "dist", "cli"), { recursive: true });
		writeFileSync(join(oldPkg, "package.json"), JSON.stringify({ name: "@panstudio/pancode", version: "0.9.8" }));
		writeFileSync(join(oldPkg, "bin", "pancode.cjs"), "// launcher\n");
		writeFileSync(oldEntry, "console.log('0.9.8');\n");
		writeFileSync(join(newPkg, "package.json"), JSON.stringify({ name: "@panstudio/pancode", version: "0.9.9" }));

		// Non-native install keeps probeScript as argv[1] (not bin/pancode.cjs) and never triggers native switch notice.
		const plainPkg = join(root, "plain-pkg");
		const plainEntry = join(plainPkg, "dist", "cli", "index.js");
		const plainLauncher = join(plainPkg, "bin", "pancode.cjs");
		mkdirSync(join(plainPkg, "dist", "cli"), { recursive: true });
		mkdirSync(join(plainPkg, "bin"), { recursive: true });
		writeFileSync(join(plainPkg, "package.json"), JSON.stringify({ name: "@panstudio/pancode", version: "9.9.9" }));
		writeFileSync(plainEntry, "console.log('plain');\n");
		writeFileSync(plainLauncher, "// launcher\n");
		strictEqual(activatedNativeSwitch(plainPkg), null);
		const plainTarget = resolveRestartTarget(plainPkg, plainEntry, process.execPath);
		strictEqual(plainTarget.switched, false);
		strictEqual(plainTarget.probeScript, plainEntry, "no-switch preflight keeps argv[1], not bin/pancode.cjs");
		strictEqual(plainTarget.script, plainLauncher, "no-switch handoff still uses bin/pancode.cjs");

		// Before upgrade: native relaunchScript keeps dist/cli/index.js (4-parent versions/ depth fix).
		writeFileSync(
			join(root, "install.json"),
			JSON.stringify({ schema: 3, kind: "pancode-installer", current: oldVer, node: process.execPath }),
		);
		strictEqual(activatedNativeSwitch(oldPkg), null);
		strictEqual(relaunchScript(oldEntry), oldEntry);

		// Switched native install with missing/unowned Node must be refused instead of falling back to process.execPath.
		writeFileSync(
			join(root, "install.json"),
			JSON.stringify({
				schema: 3,
				kind: "pancode-installer",
				current: newVer,
				node: join(root, "versions", "node-missing", "bin", "node"),
			}),
		);
		// relaunchScript still keeps the running native install (workspace/peer callers stay on current install).
		strictEqual(relaunchScript(oldEntry), oldEntry);
		const missingNodeTarget = resolveRestartTarget(oldPkg, oldEntry, process.execPath);
		strictEqual(missingNodeTarget.switched, true);
		strictEqual(missingNodeTarget.execPath, null);
		match(restartPreflight(missingNodeTarget) ?? "", /Node runtime is missing/);
		let execCalls = 0;
		const refused = await relaunchCurrentProcess({
			target: missingNodeTarget,
			execve: () => {
				execCalls += 1;
				return undefined as never;
			},
		});
		deepStrictEqual(refused, { started: false, code: 1 });
		strictEqual(execCalls, 0);

		// Valid managed Node inside versions/: incomplete build fails preflight, then broken entry fails, then healthy passes.
		const managedNode =
			process.platform !== "win32" ? join(root, "versions", "node-22", "bin", "node") : process.execPath;
		if (process.platform !== "win32") {
			mkdirSync(dirname(managedNode), { recursive: true });
			writeFileSync(managedNode, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
			chmodSync(managedNode, 0o755);
		}
		writeFileSync(
			join(root, "install.json"),
			JSON.stringify({ schema: 3, kind: "pancode-installer", current: newVer, node: managedNode }),
		);
		const switchedTarget = resolveRestartTarget(oldPkg, oldEntry, process.execPath);
		strictEqual(switchedTarget.root, newPkg);
		strictEqual(switchedTarget.probeScript, newEntry);
		strictEqual(switchedTarget.script, newEntry);
		strictEqual(switchedTarget.switched, true);
		strictEqual(switchedTarget.version, "0.9.9");
		if (process.platform !== "win32") strictEqual(switchedTarget.execPath, managedNode);

		if (process.platform !== "win32") {
			match(restartPreflight(switchedTarget) ?? "", /incomplete/);
			writeFileSync(
				join(newPkg, "dist", "build.json"),
				JSON.stringify({ id: "11111111-1111-4111-8111-111111111111", files: ["cli/index.js"] }),
			);
			writeFileSync(newEntry, 'console.error("broken new build"); process.exit(1);\n');
			match(restartPreflight(switchedTarget) ?? "", /does not start.*broken new build/);

			writeFileSync(newEntry, 'if (process.argv.includes("--version")) console.log("0.9.9");\n');
			strictEqual(restartPreflight(switchedTarget), null);
			// Even with healthy 0.9.9 active, relaunchScript keeps running install's oldEntry.
			strictEqual(relaunchScript(oldEntry), oldEntry);

			// Mutating install.json after preflight must not retarget the already-probed execve handoff.
			const thirdVer = join(root, "versions", "0.9.10");
			mkdirSync(join(thirdVer, "lib", "node_modules", "pancode"), { recursive: true });
			writeFileSync(
				join(thirdVer, "lib", "node_modules", "pancode", "package.json"),
				JSON.stringify({ name: "@panstudio/pancode", version: "0.9.10" }),
			);
			writeFileSync(
				join(root, "install.json"),
				JSON.stringify({ schema: 3, kind: "pancode-installer", current: thirdVer, node: managedNode }),
			);

			const savedPkgRoot = process.env.PANCODE_PACKAGE_ROOT;
			process.env.PANCODE_PACKAGE_ROOT = oldPkg;
			try {
				const calls: Array<{ file: string; args: readonly string[] | undefined; env: NodeJS.ProcessEnv | undefined }> = [];
				const fakeExecve = (file: string, args?: readonly string[], env?: NodeJS.ProcessEnv): never => {
					calls.push({ file, args, env });
					return undefined as never;
				};
				deepStrictEqual(
					await relaunchCurrentProcess({ target: switchedTarget, preserveLauncherWindow: true, execve: fakeExecve }),
					{ started: true, code: 0 },
				);
				deepStrictEqual(
					await relaunchCurrentProcess({ target: switchedTarget, preserveLauncherWindow: false, execve: fakeExecve }),
					{ started: true, code: 0 },
				);
				strictEqual(calls[0]?.file, managedNode, "execve launches the activated managed Node");
				strictEqual(calls[0]?.args?.[0], managedNode);
				ok(calls[0]?.args?.includes(newEntry), "execve argv targets the probed activated dist/cli/index.js");
				strictEqual(calls[0]?.env?.[LAUNCHER_WINDOW_ENV], "1");
				strictEqual(calls[0]?.env?.PANCODE_PACKAGE_ROOT, undefined, "strips PANCODE_PACKAGE_ROOT on switched handoff");
				strictEqual(calls[1]?.env?.[LAUNCHER_WINDOW_ENV], undefined);
			} finally {
				if (savedPkgRoot === undefined) delete process.env.PANCODE_PACKAGE_ROOT;
				else process.env.PANCODE_PACKAGE_ROOT = savedPkgRoot;
			}
		}

		// Stale-build notice triggers once for native prefix switches and does not trigger for non-native packages.
		const plainNotices: Array<{ key: string }> = [];
		createStaleBuildNotice(
			(notice) => plainNotices.push(notice),
			() => {
				const next = activatedNativeSwitch(plainPkg);
				return next !== null ? { stale: true, nativeVersion: next.version } : { stale: false };
			},
		)();
		strictEqual(plainNotices.length, 0, "in-place package.json change without native prefix switch emits nothing");

		const emitted: Array<{ level: "warning"; text: string; key: string; ttlMs?: number }> = [];
		const checkStale = createStaleBuildNotice(
			(notice) => emitted.push(notice),
			() => {
				const next = activatedNativeSwitch(oldPkg);
				return next !== null ? { stale: true, nativeVersion: next.version } : { stale: false };
			},
		);
		checkStale();
		checkStale();
		strictEqual(emitted.length, 2, "emits one announcement and one pinned footer notice once");
		strictEqual(emitted[0]?.key, "build:stale");
		match(emitted[0]?.text ?? "", /0\.9\.10.*\/restart/);
		strictEqual(emitted[1]?.key, "build:stale:pin");
		strictEqual(emitted[1]?.ttlMs, 0);
	});
});

function buildSyntheticZip(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const { name, data } of entries) {
		const nameBuf = Buffer.from(name, "utf8");
		const comp = deflateRawSync(data);
		const sum = crc32(data) >>> 0;
		const local = Buffer.alloc(30 + nameBuf.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(sum, 14);
		local.writeUInt32LE(comp.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		nameBuf.copy(local, 30);
		locals.push(local, comp);

		const central = Buffer.alloc(46 + nameBuf.length);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(8, 10);
		central.writeUInt32LE(sum, 16);
		central.writeUInt32LE(comp.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt32LE(offset, 42);
		nameBuf.copy(central, 46);
		centrals.push(central);
		offset += local.length + comp.length;
	}
	const cdBuf = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cdBuf, eocd]);
}

describe("panterm installer provisioning and resolution", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const fn of cleanups.splice(0).reverse()) fn();
		resetXdgCache();
	});

	it("resolveProgramBinary and findPanterm fall back from PATH to installer-vendored PanTerm", () => {
		const scratch = mkdtempSync(join(tmpdir(), "pancode-panterm-resolve-"));
		cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
		const saved = {
			PATH: process.env.PATH,
			PANCODE_DATA_DIR: process.env.PANCODE_DATA_DIR,
			PANCODE_HOME: process.env.PANCODE_HOME,
			PANCODE_PROGRAMS_DIR: process.env.PANCODE_PROGRAMS_DIR,
		};
		cleanups.push(() => {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			resetXdgCache();
		});

		const binName = process.platform === "win32" ? "panterm.exe" : "panterm";
		const dataDir = join(scratch, "data");
		const opToolsDir = join(scratch, "op-tools");
		const pathDir = join(scratch, "path-bin");
		mkdirSync(pathDir, { recursive: true });
		process.env.PATH = pathDir;
		process.env.PANCODE_DATA_DIR = dataDir;
		delete process.env.PANCODE_HOME;
		delete process.env.PANCODE_PROGRAMS_DIR;
		resetXdgCache();

		strictEqual(resolveProgramBinary("panterm").source, "none");
		strictEqual(findPanterm(), null);

		// Non-allowlisted tool under <data>/tools must never resolve through the fallback.
		const strayGh = join(dataDir, "tools", "gh", "2.0.0", process.platform === "win32" ? "gh.exe" : "gh");
		mkdirSync(dirname(strayGh), { recursive: true });
		writeFileSync(strayGh, "#!/bin/sh\n");
		chmodSync(strayGh, 0o755);
		strictEqual(resolveProgramBinary("gh").source, "none");

		const shipped = readPantermVersion();

		// Operator PANCODE_PROGRAMS_DIR fallback when own data dir has no PanTerm.
		const opBin = join(opToolsDir, "panterm", shipped, binName);
		mkdirSync(dirname(opBin), { recursive: true });
		writeFileSync(opBin, "#!/bin/sh\n");
		chmodSync(opBin, 0o755);
		process.env.PANCODE_PROGRAMS_DIR = opToolsDir;
		const fromOp = resolveProgramBinary("panterm");
		strictEqual(fromOp.source, "vendored");
		strictEqual(fromOp.binaryPath, opBin);
		strictEqual(fromOp.version, shipped);
		strictEqual(findPanterm(), opBin);

		// Own <data>/tools/panterm/<shipped> beats operator root; other versions and dot dirs are ignored.
		const wrongVer = join(dataDir, "tools", "panterm", "0.5.32-1", binName);
		const ownShipped = join(dataDir, "tools", "panterm", shipped, binName);
		const dotStaging = join(dataDir, "tools", "panterm", ".0.5.99-1.incomplete-1", binName);
		for (const file of [wrongVer, ownShipped, dotStaging]) {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, "#!/bin/sh\n");
			chmodSync(file, 0o755);
		}
		const fromOwn = resolveProgramBinary("panterm");
		strictEqual(fromOwn.source, "vendored");
		strictEqual(fromOwn.binaryPath, ownShipped);
		strictEqual(fromOwn.version, shipped);
		delete process.env.PANCODE_PROGRAMS_DIR;
		strictEqual(findPanterm(), ownShipped);

		// PATH never overrides or substitutes for the shipped vendored binary.
		const pathBin = join(pathDir, binName);
		writeFileSync(pathBin, "#!/bin/sh\n");
		chmodSync(pathBin, 0o755);
		const withPath = resolveProgramBinary("panterm");
		strictEqual(withPath.source, "vendored");
		strictEqual(withPath.binaryPath, ownShipped);
		strictEqual(withPath.vendoredPath, ownShipped);
	});

	if (process.platform === "linux" && process.arch === "x64") {
		function makeSyntheticRelease(scratch: string, version: string, target: string) {
			const stage = join(scratch, `bundle-stage-${target}`);
			const pkgDir = join(stage, "lib", "node_modules", "pancode");
			mkdirSync(join(stage, "bin"), { recursive: true });
			mkdirSync(join(pkgDir, "dist", "cli"), { recursive: true });
			mkdirSync(join(pkgDir, "scripts"), { recursive: true });
			symlinkSync(process.execPath, join(stage, "bin", "node"));
			writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@panstudio/pancode", version }));
			writeFileSync(
				join(pkgDir, "dist", "cli", "index.js"),
				`const args = process.argv.slice(2);
if (process.env.PANCODE_TEST_GUI_LOG && args[0] === "gui" && args[1] === "background") {
	const fs = require("node:fs");
	const bin = process.env.PANCODE_TEST_PANTERM_CHECK;
	fs.appendFileSync(process.env.PANCODE_TEST_GUI_LOG, JSON.stringify({ args, pantermPresent: Boolean(bin && fs.existsSync(bin)) }) + "\\n");
	if (args[2] === "status") {
		process.stdout.write(JSON.stringify({ status: "installed", desktop: "installed", windows: "unsupported" }));
		process.exit(0);
	}
	if (args[2] === "install") {
		process.stdout.write(JSON.stringify({ status: "installed", windows: { status: "unsupported" } }));
		process.exit(0);
	}
}
process.stdout.write(JSON.stringify({ ok: true }));
`,
			);
			writeFileSync(
				join(pkgDir, "scripts", "native-install.cjs"),
				`const fs = require("node:fs"), path = require("node:path");
const [action, root, current, launcher] = process.argv.slice(2);
if (action === "probe") process.exit(0);
if (action === "activate") {
	fs.mkdirSync(path.dirname(launcher), { recursive: true });
	fs.writeFileSync(launcher, "#!/bin/sh\\n# pancode-installer launcher\\n", { mode: 0o755 });
	fs.writeFileSync(path.join(root, "install.json"), JSON.stringify({ schema: 3, kind: "pancode-installer", node: path.join(current, "bin", "node"), current, launcher }, null, 2));
}
`,
			);
			const mirror = join(scratch, `mirror-${target}`);
			const vdir = join(mirror, `v${version}`);
			mkdirSync(join(mirror, "channel"), { recursive: true });
			mkdirSync(vdir, { recursive: true });
			writeFileSync(join(mirror, "channel", "latest"), `${version}\n`);
			const bundleName = `pancode-${version}-${target}.tar.gz`;
			const bundlePath = join(vdir, bundleName);
			execFileSync("tar", ["-czf", bundlePath, "-C", stage, "."]);
			return { mirror, vdir, bundleName, bundlePath };
		}

		function sha256(file: string): string {
			return createHash("sha256").update(readFileSync(file)).digest("hex");
		}

		it("install.sh provisions Linux PanTerm from SHA256SUMS, skips unsupported targets, and handles --bundle", () => {
			const scratch = mkdtempSync(join(tmpdir(), "pancode-install-sh-linux-"));
			cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
			const version = "0.9.9";
			const { mirror, vdir, bundleName, bundlePath } = makeSyntheticRelease(scratch, version, "linux-x64");

			// Build a PanTerm linux-x64 tarball matching the panterm/ contract layout.
			const ptStage = join(scratch, "pt-linux");
			mkdirSync(join(ptStage, "panterm"), { recursive: true });
			const binContent = "#!/bin/sh\necho 'panterm 0.5.32-1'\n";
			writeFileSync(join(ptStage, "panterm", "panterm"), binContent, { mode: 0o755 });
			writeFileSync(join(ptStage, "panterm", "LICENSE"), "MIT\n");
			writeFileSync(join(ptStage, "panterm", "README.md"), "PanTerm\n");
			const ptAsset = "panterm-0.5.32-1-linux-x64.tar.gz";
			const ptPath = join(vdir, ptAsset);
			execFileSync("tar", ["-czf", ptPath, "-C", ptStage, "panterm"]);
			const ptSha = sha256(ptPath);
			writeFileSync(join(vdir, "SHA256SUMS"), `${sha256(bundlePath)}  ${bundleName}\n${ptSha}  ${ptAsset}\n`);

			const home = join(scratch, "home");
			const pancodeHome = join(home, "pancode");
			const ptParent = join(pancodeHome, "data", "tools", "panterm");
			const superseded = join(ptParent, "0.5.31-1");
			const unownedSibling = join(ptParent, "custom-user-copy");
			const staleStaging = join(ptParent, ".0.5.30-1.replaced-stale");
			const freshStaging = join(ptParent, ".0.5.32-1.incomplete-fresh");
			for (const dir of [superseded, unownedSibling, staleStaging, freshStaging]) mkdirSync(dir, { recursive: true });
			writeFileSync(join(superseded, "panterm"), "old");
			writeFileSync(
				join(superseded, "pancode-install.json"),
				JSON.stringify({ schema: 1, owner: "pancode", id: "panterm" }),
			);
			writeFileSync(join(unownedSibling, "panterm"), "user");
			const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
			utimesSync(staleStaging, twoHoursAgo, twoHoursAgo);

			const baseEnv: NodeJS.ProcessEnv = {
				PATH: process.env.PATH,
				HOME: home,
				PANCODE_HOME: pancodeHome,
				PANCODE_INSTALL_GUI: "0",
				PANCODE_RELEASE_MIRROR: `file://${mirror}`,
				TMPDIR: scratch,
			};
			const runSh = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
				spawnSync("sh", [join(resolvePackageRoot(), "scripts", "install.sh"), ...args], {
					env: { ...baseEnv, ...extraEnv },
					encoding: "utf8",
				});
			const assertNoInternalBrand = (out: { stdout: string; stderr: string }, label: string) => {
				const combined = `${out.stdout}\n${out.stderr}`;
				strictEqual(/panterm|herdr|\brio\b/iu.test(combined), false, `${label} leaked internal branding:\n${combined}`);
			};

			// 0. --help and --dry-run never mention PanTerm/herdr/rio.
			const helpRes = runSh(["--help"]);
			strictEqual(helpRes.status, 0);
			assertNoInternalBrand(helpRes, "--help");
			const dryRes = runSh(["--dry-run", "--no-modify-path"]);
			strictEqual(dryRes.status, 0);
			assertNoInternalBrand(dryRes, "--dry-run");

			// 1. Online install on Linux x64 glibc >= 2.28 installs silently at <data>/tools/panterm/<ver>/panterm,
			// prunes owned siblings and stale staging dirs, and leaves unowned/fresh dirs untouched.
			const res = runSh(["--no-modify-path", "--no-post-install", "--yes"]);
			strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
			assertNoInternalBrand(res, "linux online install");
			const installedBin = join(ptParent, "0.5.32-1", "panterm");
			ok(existsSync(installedBin), "Linux PanTerm binary installed at contract path");
			strictEqual(existsSync(superseded), false, "owned superseded version pruned");
			strictEqual(existsSync(unownedSibling), true, "unowned sibling directory preserved");
			strictEqual(existsSync(staleStaging), false, "stale replaced staging dir swept");
			strictEqual(existsSync(freshStaging), true, "fresh incomplete staging dir preserved");
			const receipt = JSON.parse(readFileSync(join(ptParent, "0.5.32-1", "pancode-install.json"), "utf8"));
			strictEqual(receipt.owner, "pancode");
			strictEqual(receipt.version, "0.5.32-1");
			strictEqual(receipt.archiveSha256, ptSha);
			strictEqual(receipt.binarySha256, sha256(installedBin));
			deepStrictEqual(receipt.files, ["LICENSE", "README.md", "panterm"]);
			strictEqual(receipt.fileSha256.panterm, sha256(installedBin));

			// 1b. When GUI setup runs (--gui), gui background install runs AFTER PanTerm is placed (I-6 d/e).
			const guiHome = join(scratch, "home-gui-order");
			const guiLog = join(scratch, "gui-order.jsonl");
			const expectedPanterm = join(guiHome, "pancode", "data", "tools", "panterm", "0.5.32-1", "panterm");
			const guiRes = runSh(["--gui", "--no-modify-path", "--no-post-install", "--yes"], {
				HOME: guiHome,
				PANCODE_HOME: join(guiHome, "pancode"),
				PANCODE_TEST_GUI_LOG: guiLog,
				PANCODE_TEST_PANTERM_CHECK: expectedPanterm,
			});
			strictEqual(guiRes.status, 0, `${guiRes.stdout}\n${guiRes.stderr}`);
			assertNoInternalBrand(guiRes, "gui order install");
			const guiCalls = readFileSync(guiLog, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { args: string[]; pantermPresent: boolean });
			deepStrictEqual(guiCalls, [{ args: ["gui", "background", "install", "--json"], pantermPresent: true }]);

			// 2. Reinstall with identical archive SHA-256 skips re-download/re-extract silently.
			const rerun = runSh(["--no-modify-path", "--no-post-install", "--yes"]);
			strictEqual(rerun.status, 0, `${rerun.stdout}\n${rerun.stderr}`);
			assertNoInternalBrand(rerun, "reinstall");

			// 3. Checksum mismatch fails before activating with PanCode-only verification wording.
			const badHome = join(scratch, "bad-home");
			writeFileSync(join(vdir, "SHA256SUMS"), `${sha256(bundlePath)}  ${bundleName}\n${"0".repeat(64)}  ${ptAsset}\n`);
			const bad = runSh(["--no-modify-path", "--no-post-install", "--yes"], {
				HOME: badHome,
				PANCODE_HOME: join(badHome, "pancode"),
			});
			strictEqual(bad.status, 1);
			match(bad.stderr, /a PanCode component failed verification; nothing was installed/u);
			assertNoInternalBrand(bad, "checksum mismatch");
			strictEqual(existsSync(join(badHome, "pancode", "install", "install.json")), false);
			writeFileSync(join(vdir, "SHA256SUMS"), `${sha256(bundlePath)}  ${bundleName}\n${ptSha}  ${ptAsset}\n`);

			// 5. --bundle offline mode: verifies sibling archive via SHA256SUMS or .sha256 sidecar, skips unverified, quiet when absent.
			const offWith = join(scratch, "home-bundle-with");
			const withRes = runSh(["--bundle", bundlePath, "--no-modify-path", "--no-post-install", "--yes"], {
				HOME: offWith,
				PANCODE_HOME: join(offWith, "pancode"),
			});
			strictEqual(withRes.status, 0, `${withRes.stdout}\n${withRes.stderr}`);
			assertNoInternalBrand(withRes, "--bundle with SHA256SUMS");
			ok(existsSync(join(offWith, "pancode", "data", "tools", "panterm", "0.5.32-1", "panterm")));

			// 5b. --bundle with sibling archive and NO SHA256SUMS / NO .sha256 sidecar skips unverified archive with generic warning.
			const unverifiedDir = join(scratch, "bundle-unverified");
			mkdirSync(unverifiedDir, { recursive: true });
			const unverifiedBundle = join(unverifiedDir, bundleName);
			writeFileSync(unverifiedBundle, readFileSync(bundlePath));
			writeFileSync(join(unverifiedDir, ptAsset), readFileSync(ptPath));
			const offUnverified = join(scratch, "home-bundle-unverified");
			const unverifiedRes = runSh(["--bundle", unverifiedBundle, "--no-modify-path", "--no-post-install", "--yes"], {
				HOME: offUnverified,
				PANCODE_HOME: join(offUnverified, "pancode"),
			});
			strictEqual(unverifiedRes.status, 0, `${unverifiedRes.stdout}\n${unverifiedRes.stderr}`);
			match(unverifiedRes.stderr, /skipped an unverified optional PanCode component/u);
			assertNoInternalBrand(unverifiedRes, "--bundle unverified");
			strictEqual(existsSync(join(offUnverified, "pancode", "data", "tools", "panterm")), false);

			// 5c. Adding a matching .sha256 sidecar beside --bundle verifies and installs silently without SHA256SUMS.
			writeFileSync(join(unverifiedDir, `${ptAsset}.sha256`), `${ptSha}  ${ptAsset}\n`);
			const offSidecar = join(scratch, "home-bundle-sidecar");
			const sidecarRes = runSh(["--bundle", unverifiedBundle, "--no-modify-path", "--no-post-install", "--yes"], {
				HOME: offSidecar,
				PANCODE_HOME: join(offSidecar, "pancode"),
			});
			strictEqual(sidecarRes.status, 0, `${sidecarRes.stdout}\n${sidecarRes.stderr}`);
			assertNoInternalBrand(sidecarRes, "--bundle sidecar");
			ok(existsSync(join(offSidecar, "pancode", "data", "tools", "panterm", "0.5.32-1", "panterm")));

			const aloneDir = join(scratch, "bundle-alone");
			mkdirSync(aloneDir, { recursive: true });
			const aloneBundle = join(aloneDir, bundleName);
			writeFileSync(aloneBundle, readFileSync(bundlePath));
			const offWithout = join(scratch, "home-bundle-without");
			const withoutRes = runSh(["--bundle", aloneBundle, "--no-modify-path", "--no-post-install", "--yes"], {
				HOME: offWithout,
				PANCODE_HOME: join(offWithout, "pancode"),
			});
			strictEqual(withoutRes.status, 0, `${withoutRes.stdout}\n${withoutRes.stderr}`);
			match(withoutRes.stdout, /PanCode will open in your terminal/u);
			assertNoInternalBrand(withoutRes, "--bundle absent");
			strictEqual(existsSync(join(offWithout, "pancode", "data", "tools", "panterm")), false);

			// 6. Post-activation extraction failure warns without internal branding (PanCode stays installed, names rerun).
			const corruptDir = join(scratch, "bundle-corrupt");
			mkdirSync(corruptDir, { recursive: true });
			const corruptBundle = join(corruptDir, bundleName);
			writeFileSync(corruptBundle, readFileSync(bundlePath));
			const corruptPt = join(corruptDir, ptAsset);
			writeFileSync(corruptPt, "not-a-gzip-archive");
			writeFileSync(join(corruptDir, `${ptAsset}.sha256`), `${sha256(corruptPt)}  ${ptAsset}\n`);
			const corruptHome = join(scratch, "home-corrupt");
			const corruptRes = runSh(["--bundle", corruptBundle, "--no-modify-path", "--no-post-install", "--yes"], {
				HOME: corruptHome,
				PANCODE_HOME: join(corruptHome, "pancode"),
			});
			strictEqual(corruptRes.status, 0, `${corruptRes.stdout}\n${corruptRes.stderr}`);
			match(corruptRes.stderr, /PanCode is installed, but an optional desktop component could not be set up.*Rerun/u);
			assertNoInternalBrand(corruptRes, "post-activation failure");
			ok(existsSync(join(corruptHome, "pancode", "install", "install.json")), "PanCode remains installed");
		});

		it("install.sh under WSL installs Windows PanTerm zip into %LOCALAPPDATA%\\PanCode\\PanTerm with receipt", () => {
			const scratch = mkdtempSync(join(tmpdir(), "pancode-install-sh-wsl-"));
			cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
			const version = "0.9.9";
			const { mirror, vdir, bundleName, bundlePath } = makeSyntheticRelease(scratch, version, "linux-x64");

			const exeBytes = Buffer.from("MZ-fake-panterm-exe");
			const dllBytes = Buffer.from("MZ-fake-conpty-dll");
			const openConsoleBytes = Buffer.from("MZ-fake-openconsole");
			const zipBytes = buildSyntheticZip([
				{ name: "panterm/panterm.exe", data: exeBytes },
				{ name: "panterm/conpty.dll", data: dllBytes },
				{ name: "panterm/x64/OpenConsole.exe", data: openConsoleBytes },
				{ name: "panterm/LICENSE", data: Buffer.from("MIT\n") },
				{ name: "panterm/README.md", data: Buffer.from("PanTerm\n") },
			]);
			const ptAsset = "panterm-0.5.32-1-win-x64.zip";
			const ptPath = join(vdir, ptAsset);
			writeFileSync(ptPath, zipBytes);
			const ptSha = sha256(ptPath);
			writeFileSync(join(vdir, "SHA256SUMS"), `${sha256(bundlePath)}  ${bundleName}\n${ptSha}  ${ptAsset}\n`);

			const home = join(scratch, "home");
			const winLocal = join(scratch, "win-local");
			mkdirSync(winLocal, { recursive: true });
			const install = () =>
				spawnSync(
					"sh",
					[join(resolvePackageRoot(), "scripts", "install.sh"), "--no-modify-path", "--no-post-install", "--yes"],
					{
						env: {
							PATH: process.env.PATH,
							HOME: home,
							PANCODE_HOME: join(home, "pancode"),
							PANCODE_INSTALL_GUI: "0",
							PANCODE_RELEASE_MIRROR: `file://${mirror}`,
							WSL_DISTRO_NAME: "TestDistro",
							LOCALAPPDATA: winLocal,
							TMPDIR: scratch,
						},
						encoding: "utf8",
					},
				);
			const res = install();
			strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
			strictEqual(
				/panterm|herdr|\brio\b/iu.test(`${res.stdout}\n${res.stderr}`),
				false,
				`WSL install leaked internal branding:\n${res.stdout}\n${res.stderr}`,
			);
			const ptDir = join(winLocal, "PanCode", "PanTerm");
			strictEqual(readFileSync(join(ptDir, "panterm.exe")).equals(exeBytes), true);
			strictEqual(readFileSync(join(ptDir, "conpty.dll")).equals(dllBytes), true);
			strictEqual(readFileSync(join(ptDir, "x64", "OpenConsole.exe")).equals(openConsoleBytes), true);
			const receipt = JSON.parse(readFileSync(join(ptDir, "pancode-install.json"), "utf8"));
			strictEqual(receipt.schema, 1);
			strictEqual(receipt.owner, "pancode");
			strictEqual(receipt.distro, "TestDistro");
			strictEqual(receipt.version, "0.5.32-1");
			strictEqual(receipt.target, "win-x64");
			strictEqual(receipt.archive, ptAsset);
			strictEqual(receipt.archiveSha256, ptSha);
			strictEqual(receipt.binary, "panterm.exe");
			strictEqual(receipt.binarySha256, createHash("sha256").update(exeBytes).digest("hex"));
			deepStrictEqual(receipt.files, ["LICENSE", "README.md", "conpty.dll", "panterm.exe", "x64/OpenConsole.exe"]);
			strictEqual(receipt.fileSha256["panterm.exe"], receipt.binarySha256);
			strictEqual(receipt.fileSha256["x64/OpenConsole.exe"], createHash("sha256").update(openConsoleBytes).digest("hex"));
			strictEqual(existsSync(join(home, "pancode", "data", "tools", "panterm")), false, "no Linux copy under WSL");
			// WSL runs panterm.exe for PanTerm's control channel; a rerun over a current receipt restores a lost exec bit.
			const exe = join(ptDir, "panterm.exe");
			strictEqual(statSync(exe).mode & 0o777, 0o755);
			chmodSync(exe, 0o644);
			const rerun = install();
			strictEqual(rerun.status, 0, `${rerun.stdout}\n${rerun.stderr}`);
			strictEqual(statSync(exe).mode & 0o777, 0o755);
		});
	}

	it("release PanTerm local ingestion validates archives, checksums, versions, and target coverage", async () => {
		const pantermModule = new URL("../../scripts/release/panterm.mjs", import.meta.url).href;
		const { ingestPantermAssets, parsePantermArchiveName, requiredPantermTargets, resolvePantermDirs } = await import(
			pantermModule
		);

		deepStrictEqual(parsePantermArchiveName("panterm-0.5.32-1-linux-x64.tar.gz"), {
			filename: "panterm-0.5.32-1-linux-x64.tar.gz",
			version: "0.5.32-1",
			target: "linux-x64",
		});
		strictEqual(parsePantermArchiveName("panterm-0.5.32-1-linux-x64.tar.gz.sha256"), null);
		strictEqual(parsePantermArchiveName("panterm-..-linux-x64.tar.gz"), null);

		deepStrictEqual(requiredPantermTargets(["linux-x64"]), ["linux-x64", "win-x64"]);
		deepStrictEqual(requiredPantermTargets(["linux-x64", "win-x64", "darwin-arm64"]), [
			"darwin-arm64",
			"linux-x64",
			"win-x64",
		]);

		const scratch = mkdtempSync(join(tmpdir(), "pancode-panterm-ingest-"));
		cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
		const linuxWinDir = join(scratch, "linux-win");
		const macDir = join(scratch, "mac");
		const assetsDir = join(scratch, "assets");
		mkdirSync(linuxWinDir, { recursive: true });
		mkdirSync(macDir, { recursive: true });
		mkdirSync(assetsDir, { recursive: true });

		// linux-x64 requires BOTH linux-x64 and win-x64 (WSL) regardless of build host env.
		throws(
			() => ingestPantermAssets({ pantermDirs: [], bundleTargets: ["linux-x64"], assetsDir }),
			/missing required PanTerm release archive\(s\) for linux-x64, win-x64/u,
		);

		// Build valid Linux ELF tar.gz, Windows PE zip, and macOS Mach-O tar.gz fixtures.
		const shipped = readPantermVersion();
		const linStage = join(scratch, "lin-stage");
		mkdirSync(join(linStage, "panterm"), { recursive: true });
		const elfBin = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("fake-elf")]);
		writeFileSync(join(linStage, "panterm", "panterm"), elfBin, { mode: 0o755 });
		writeFileSync(join(linStage, "panterm", "LICENSE"), "MIT\n");
		writeFileSync(join(linStage, "panterm", "README.md"), "PanTerm\n");
		const linName = `panterm-${shipped}-linux-x64.tar.gz`;
		execFileSync("tar", ["-czf", join(linuxWinDir, linName), "-C", linStage, "panterm"]);
		const linSha = createHash("sha256")
			.update(readFileSync(join(linuxWinDir, linName)))
			.digest("hex");
		writeFileSync(join(linuxWinDir, `${linName}.sha256`), `${linSha}  ${linName}\n`);

		const peBin = Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.from("fake-pe-exe")]);
		const winName = `panterm-${shipped}-win-x64.zip`;
		writeFileSync(
			join(linuxWinDir, winName),
			buildSyntheticZip([
				{ name: "panterm/panterm.exe", data: peBin },
				{ name: "panterm/LICENSE", data: Buffer.from("MIT\n") },
				{ name: "panterm/README.md", data: Buffer.from("PanTerm\n") },
			]),
		);
		const winSha = createHash("sha256")
			.update(readFileSync(join(linuxWinDir, winName)))
			.digest("hex");
		writeFileSync(join(linuxWinDir, "SHA256SUMS"), `${linSha}  ${linName}\n${winSha}  ${winName}\n`);

		const macStage = join(scratch, "mac-stage");
		mkdirSync(join(macStage, "PanTerm.app", "Contents", "MacOS"), { recursive: true });
		const machoBin = Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.from("fake-macho")]);
		writeFileSync(join(macStage, "PanTerm.app", "Contents", "Info.plist"), "<plist/>\n");
		writeFileSync(join(macStage, "PanTerm.app", "Contents", "MacOS", "panterm"), machoBin, { mode: 0o755 });
		const macArmName = `panterm-${shipped}-darwin-arm64.tar.gz`;
		execFileSync("tar", ["-czf", join(macDir, macArmName), "-C", macStage, "PanTerm.app"]);

		const dirs = resolvePantermDirs({ cliDirs: [linuxWinDir], env: { PANCODE_PANTERM_DIR: macDir } });
		deepStrictEqual(dirs, [linuxWinDir, macDir]);

		const ingested = ingestPantermAssets({
			pantermDirs: dirs,
			bundleTargets: ["linux-x64", "win-x64", "darwin-arm64"],
			assetsDir,
			verifyBinary: false,
		});
		strictEqual(ingested?.version, shipped);
		deepStrictEqual(ingested?.files, [macArmName, linName, winName]);
		strictEqual(ingested?.assets["linux-x64"].sha256, linSha);
		strictEqual(ingested?.assets["linux-x64"].binarySha256, createHash("sha256").update(elfBin).digest("hex"));
		strictEqual(ingested?.assets["win-x64"].sha256, winSha);
		strictEqual(ingested?.assets["win-x64"].binarySha256, createHash("sha256").update(peBin).digest("hex"));
		strictEqual(ingested?.assets["darwin-arm64"].binarySha256, createHash("sha256").update(machoBin).digest("hex"));
		ok(existsSync(join(assetsDir, linName)));
		ok(existsSync(join(assetsDir, winName)));
		ok(existsSync(join(assetsDir, macArmName)));

		// Sidecar checksum mismatch is refused loudly.
		writeFileSync(join(linuxWinDir, `${linName}.sha256`), `${"0".repeat(64)}  ${linName}\n`);
		throws(
			() =>
				ingestPantermAssets({
					pantermDirs: [linuxWinDir],
					bundleTargets: ["linux-x64"],
					assetsDir,
					verifyBinary: false,
				}),
			/lists 0{64}/u,
		);
		writeFileSync(join(linuxWinDir, `${linName}.sha256`), `${linSha}  ${linName}\n`);

		// Mixed PanTerm versions across targets are refused loudly.
		const mismatchDir = join(scratch, "mac-v2");
		mkdirSync(mismatchDir, { recursive: true });
		execFileSync("tar", [
			"-czf",
			join(mismatchDir, "panterm-0.5.33-1-darwin-arm64.tar.gz"),
			"-C",
			macStage,
			"PanTerm.app",
		]);
		throws(
			() =>
				ingestPantermAssets({
					pantermDirs: [linuxWinDir, mismatchDir],
					bundleTargets: ["linux-x64", "darwin-arm64"],
					assetsDir,
					verifyBinary: false,
				}),
			/disagree on version/u,
		);
	});

	it("install.ps1 embedded PanTerm installer extracts win-x64 zip, writes receipt, prunes older versions, and rejects traversal", () => {
		const ps1Path = join(resolvePackageRoot(), "scripts", "install.ps1");
		const ps1 = readFileSync(ps1Path, "utf8");
		const extracted = /\$ptCode = @'\r?\n([\s\S]*?)\r?\n'@/u.exec(ps1);
		ok(extracted?.[1], "install.ps1 embeds the Node PanTerm zip installer");
		strictEqual(ps1.includes("PanCode (Windows)"), false, "install.ps1 names Start Menu entry 'PanCode'");
		for (const line of ps1.split(/\r?\n/u)) {
			if (/^\s*#/u.test(line)) continue;
			strictEqual(
				/\b(?:Say|Ok|Warn|Fail|Write-Host|Write-Warning|Write-Error)\s+["'][^"']*?(?:panterm|herdr|\brio\b)/iu.test(line),
				false,
				`install.ps1 user-facing line leaked internal branding: ${line}`,
			);
		}

		const scratch = mkdtempSync(join(tmpdir(), "pancode-install-ps1-"));
		cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
		const script = join(scratch, "install-panterm.cjs");
		writeFileSync(script, extracted[1]);

		const exeBytes = Buffer.from("MZ-fake-win-panterm");
		const dllBytes = Buffer.from("MZ-fake-conpty");
		const ocBytes = Buffer.from("MZ-fake-openconsole");
		const zipPath = join(scratch, "panterm-0.5.32-1-win-x64.zip");
		writeFileSync(
			zipPath,
			buildSyntheticZip([
				{ name: "panterm/panterm.exe", data: exeBytes },
				{ name: "panterm/conpty.dll", data: dllBytes },
				{ name: "panterm/x64/OpenConsole.exe", data: ocBytes },
				{ name: "panterm/LICENSE", data: Buffer.from("MIT\n") },
				{ name: "panterm/README.md", data: Buffer.from("PanTerm\n") },
			]),
		);
		const zipSha = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
		const dataRoot = join(scratch, "data");
		const ptParent = join(dataRoot, "tools", "panterm");
		const oldVer = join(ptParent, "0.5.31-1");
		const unownedSibling = join(ptParent, "custom-user-copy");
		const staleStaging = join(ptParent, ".0.5.30-1.replaced-stale");
		const freshStaging = join(ptParent, ".0.5.32-1.incomplete-fresh");
		for (const dir of [oldVer, unownedSibling, staleStaging, freshStaging]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(oldVer, "panterm.exe"), "old");
		writeFileSync(join(oldVer, "pancode-install.json"), JSON.stringify({ schema: 1, owner: "pancode", id: "panterm" }));
		writeFileSync(join(unownedSibling, "panterm.exe"), "user");
		const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
		utimesSync(staleStaging, twoHoursAgo, twoHoursAgo);
		const destDir = join(ptParent, "0.5.32-1");

		const res = spawnSync(
			process.execPath,
			[script, zipPath, destDir, "0.5.32-1", "panterm-0.5.32-1-win-x64.zip", zipSha, dataRoot],
			{ encoding: "utf8" },
		);
		strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
		strictEqual(readFileSync(join(destDir, "panterm.exe")).equals(exeBytes), true);
		strictEqual(readFileSync(join(destDir, "x64", "OpenConsole.exe")).equals(ocBytes), true);
		strictEqual(existsSync(oldVer), false, "owned older version pruned");
		strictEqual(existsSync(unownedSibling), true, "unowned sibling preserved");
		strictEqual(existsSync(staleStaging), false, "stale replaced staging dir swept");
		strictEqual(existsSync(freshStaging), true, "fresh incomplete staging dir preserved");
		const receipt = JSON.parse(readFileSync(join(destDir, "pancode-install.json"), "utf8"));
		strictEqual(receipt.schema, 1);
		strictEqual(receipt.owner, "pancode");
		strictEqual(receipt.target, "win-x64");
		strictEqual(receipt.archiveSha256, zipSha);
		strictEqual(receipt.binarySha256, createHash("sha256").update(exeBytes).digest("hex"));
		deepStrictEqual(receipt.files, ["LICENSE", "README.md", "conpty.dll", "panterm.exe", "x64/OpenConsole.exe"]);
		strictEqual(receipt.fileSha256["panterm.exe"], receipt.binarySha256);

		// Path traversal zip member is refused loudly.
		const evilZip = join(scratch, "evil.zip");
		writeFileSync(evilZip, buildSyntheticZip([{ name: "panterm/../evil.exe", data: exeBytes }]));
		const bad = spawnSync(
			process.execPath,
			[script, evilZip, join(scratch, "evil-dest"), "0.5.32-1", "evil.zip", "0".repeat(64), dataRoot],
			{ encoding: "utf8" },
		);
		strictEqual(bad.status, 1);
		match(bad.stderr, /traversal archive member/u);
	});

	it("uninstall removes vendored PanTerm with data, preserves it under --keep-data, and defers locked Windows panterm.exe", async () => {
		const captureStream = () => {
			let text = "";
			const stream = new Writable({
				write(chunk, _encoding, callback) {
					text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
					callback();
				},
			});
			return { stream, text: () => text };
		};
		const noopGui = async () => ({ items: [], unmanaged: [], foreign: [], remove: async () => {} });
		const seedHome = (homeDir: string, platform: "linux" | "win32") => {
			const configDir = join(homeDir, "config");
			const dataDir = join(homeDir, "data");
			const stateDir = join(homeDir, "state");
			const cacheDir = join(homeDir, "cache");
			const installRoot = join(homeDir, "install");
			const binDir = join(homeDir, "bin");
			const versionPrefix = join(installRoot, "versions", "0.9.9");
			const pkgRoot = join(versionPrefix, "lib", "node_modules", "pancode");
			const entry = join(pkgRoot, "dist", "cli", "index.js");
			const nodePath = join(versionPrefix, "bin", platform === "win32" ? "node.exe" : "node");
			const launcher = join(binDir, platform === "win32" ? "pancode.exe" : "pancode");
			for (const dir of [
				configDir,
				join(dataDir, "memory"),
				join(dataDir, "tools", "herdr", "0.5.0"),
				join(dataDir, "tools", "panterm", "0.5.32-1", ...(platform === "win32" ? ["x64"] : [])),
				stateDir,
				cacheDir,
				dirname(entry),
				dirname(nodePath),
				binDir,
			])
				mkdirSync(dir, { recursive: true });
			writeFileSync(join(configDir, "settings.yaml"), "version: 2\n");
			writeFileSync(join(dataDir, ".pancode-root"), "data\n");
			writeFileSync(join(dataDir, "memory", "records.json"), "[]\n");
			writeFileSync(join(dataDir, "tools", "herdr", "0.5.0", platform === "win32" ? "herdr.exe" : "herdr"), "herdr");
			const ptDir = join(dataDir, "tools", "panterm", "0.5.32-1");
			if (platform === "win32") {
				writeFileSync(join(ptDir, "panterm.exe"), "MZ-panterm");
				writeFileSync(join(ptDir, "conpty.dll"), "MZ-conpty");
				writeFileSync(join(ptDir, "x64", "OpenConsole.exe"), "MZ-openconsole");
			} else {
				writeFileSync(join(ptDir, "panterm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			}
			writeFileSync(
				join(ptDir, "pancode-install.json"),
				JSON.stringify({ schema: 1, owner: "pancode", id: "panterm", version: "0.5.32-1" }),
			);
			writeFileSync(join(stateDir, "home.json"), JSON.stringify({ version: "0.9.9" }));
			writeFileSync(join(cacheDir, ".pancode-root"), "cache\n");
			writeFileSync(entry, "// stub\n");
			writeFileSync(nodePath, "node");
			writeFileSync(join(installRoot, "install.json"), JSON.stringify({ schema: 3, kind: "pancode-installer" }));
			if (platform === "win32") {
				writeFileSync(launcher, "MZ-launcher");
				writeFileSync(join(binDir, "pancode.launch"), `launch "${installRoot}"\n`);
			} else {
				writeFileSync(launcher, `#!/bin/sh\n${INSTALLER_LAUNCHER_MARK}\nexec "${installRoot}/versions/0.9.9/bin/node"\n`, {
					mode: 0o755,
				});
			}
			const installation: Installation = {
				kind: "installer",
				root: pkgRoot,
				entry,
				prefix: versionPrefix,
				installer: {
					root: installRoot,
					node: nodePath,
					nodeVersion: "24.0.0",
					nodeBuild: platform === "win32" ? "win-x64" : "linux-x64",
					current: versionPrefix,
					previous: null,
					launcher,
					channel: "latest",
				},
			};
			return { dataDir, ptDir, installRoot, launcher, binDir, installation };
		};

		const withScratchOsHome = async <T>(homeDir: string, fn: () => Promise<T>): Promise<T> => {
			const keys = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "ZDOTDIR"] as const;
			const saved = new Map(keys.map((key) => [key, process.env[key]]));
			process.env.HOME = homeDir;
			process.env.USERPROFILE = homeDir;
			process.env.XDG_CONFIG_HOME = join(homeDir, ".config");
			process.env.XDG_DATA_HOME = join(homeDir, ".local", "share");
			Reflect.deleteProperty(process.env, "ZDOTDIR");
			try {
				return await fn();
			} finally {
				for (const [key, value] of saved) {
					if (value === undefined) Reflect.deleteProperty(process.env, key);
					else process.env[key] = value;
				}
			}
		};

		// 1. Pure Linux (non-WSL): --dry-run touches nothing, --keep-data preserves vendored PanTerm, full uninstall
		// removes it, and user-facing output contains zero internal terminal branding.
		{
			const scope = await isolatePancodeEnv("pancode-uninstall-linux-");
			try {
				const seeded = seedHome(scope.dir, "linux");
				const dryOut = captureStream();
				const dryCode = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--dry-run"], {
						platform: "linux",
						env: {},
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: dryOut.stream,
					}),
				);
				strictEqual(dryCode, 0);
				ok(existsSync(join(seeded.ptDir, "panterm")), "--dry-run preserves vendored PanTerm");
				strictEqual(/panterm|herdr|\brio\b/iu.test(dryOut.text()), false, dryOut.text());

				const keepOut = captureStream();
				const keepCode = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--keep-data", "--yes"], {
						platform: "linux",
						env: {},
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: keepOut.stream,
					}),
				);
				strictEqual(keepCode, 0, keepOut.text());
				ok(existsSync(join(seeded.ptDir, "panterm")), "--keep-data preserves vendored PanTerm");
				ok(existsSync(join(seeded.dataDir, "memory", "records.json")), "--keep-data preserves data root");
				strictEqual(existsSync(seeded.launcher), false, "launcher removed");
				strictEqual(existsSync(seeded.installRoot), false, "install root removed");
				strictEqual(/panterm|herdr|\brio\b/iu.test(keepOut.text()), false, keepOut.text());
			} finally {
				scope.restore();
			}
		}

		{
			const scope = await isolatePancodeEnv("pancode-uninstall-linux-full-");
			try {
				const seeded = seedHome(scope.dir, "linux");
				const fullOut = captureStream();
				const fullCode = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "linux",
						env: {},
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: fullOut.stream,
					}),
				);
				strictEqual(fullCode, 0, fullOut.text());
				strictEqual(existsSync(seeded.ptDir), false, "full uninstall removes vendored PanTerm");
				strictEqual(existsSync(seeded.dataDir), false, "full uninstall removes data root");
				strictEqual(existsSync(seeded.installRoot), false, "full uninstall removes install root");
				strictEqual(/panterm|herdr|\brio\b/iu.test(fullOut.text()), false, fullOut.text());
			} finally {
				scope.restore();
			}
		}

		// 2. Native Windows with locked panterm.exe (EBUSY): Node removes unlocked siblings and unlinks any symlink
		// without following it, preserves .pancode-root beside locked <data>/tools/panterm/<v>, and defers ONLY
		// the locked version dir (never the whole data root) alongside launcher/runtime.
		{
			const scope = await isolatePancodeEnv("pancode-uninstall-win-locked-");
			try {
				const seeded = seedHome(scope.dir, "win32");
				const unlockedSibling = join(seeded.dataDir, "tools", "panterm", "0.5.31-1");
				mkdirSync(unlockedSibling, { recursive: true });
				writeFileSync(join(unlockedSibling, "panterm.exe"), "MZ-old");
				writeFileSync(
					join(unlockedSibling, "pancode-install.json"),
					JSON.stringify({ schema: 1, owner: "pancode", id: "panterm" }),
				);
				const outsideTarget = join(scope.dir, "outside-junction-target");
				mkdirSync(outsideTarget, { recursive: true });
				writeFileSync(join(outsideTarget, "keep.txt"), "do-not-delete\n");
				symlinkSync(outsideTarget, join(seeded.dataDir, "tools", "panterm", "escape-link"));

				const scheduled: Array<{
					paths: ReadonlyArray<string>;
					emptyRoot: string | null;
					dataCleanup: DeferredDataCleanup | null;
				}> = [];
				const out = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "win32",
						env: {},
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
						removeTree: (target) => {
							if (target === seeded.ptDir) {
								throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${target}'`), {
									code: "EBUSY",
								});
							}
							rmSync(target, { recursive: true, force: true });
						},
						scheduleRemovalAfterExit: (paths, emptyRoot, dataCleanup = null) => {
							scheduled.push({ paths: [...paths], emptyRoot, dataCleanup });
						},
					}),
				);
				strictEqual(code, 0, out.text());
				strictEqual(existsSync(join(seeded.dataDir, "memory")), false, "unlocked memory removed synchronously");
				strictEqual(existsSync(join(seeded.dataDir, "tools", "herdr")), false, "unlocked sibling tool removed");
				strictEqual(existsSync(unlockedSibling), false, "unlocked older panterm version removed synchronously");
				strictEqual(existsSync(join(seeded.dataDir, "tools", "panterm", "escape-link")), false, "symlink unlinked");
				ok(existsSync(join(outsideTarget, "keep.txt")), "symlink target outside data root untouched");
				ok(existsSync(join(seeded.ptDir, "panterm.exe")), "locked panterm.exe awaits post-exit removal");
				ok(existsSync(join(seeded.dataDir, ".pancode-root")), ".pancode-root retained for retry recognition");
				strictEqual(scheduled.length, 1);
				strictEqual(scheduled[0]?.emptyRoot, seeded.installRoot);
				deepStrictEqual(scheduled[0]?.dataCleanup, {
					versionDirs: [seeded.ptDir],
					pruneEmptyDataRoot: true,
				});
				ok(scheduled[0]?.paths.includes(seeded.launcher), "launcher scheduled for post-exit removal");
				for (const owned of INSTALLER_OWNED_ENTRIES) {
					ok(scheduled[0]?.paths.includes(join(seeded.installRoot, owned)), `install entry ${owned} scheduled`);
				}
				match(out.text(), /Data will be removed once this command and any open PanCode terminal window exit/u);
				strictEqual(/panterm|herdr|\brio\b/iu.test(out.text()), false, out.text());
			} finally {
				scope.restore();
			}
		}

		// 3. Native Windows with --keep-binary: EPERM/EACCES is treated as a lock only after retrying once.
		// 3a. Transient EPERM that succeeds on retry removes data synchronously without deferring.
		{
			const scope = await isolatePancodeEnv("pancode-uninstall-win-eperm-retry-ok-");
			try {
				const seeded = seedHome(scope.dir, "win32");
				let attempts = 0;
				let scheduledCalls = 0;
				const out = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--keep-binary", "--yes"], {
						platform: "win32",
						env: {},
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
						removeTree: (target) => {
							attempts += 1;
							if (attempts === 1) {
								throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${target}'`), { code: "EPERM" });
							}
							rmSync(target, { recursive: true, force: true });
						},
						scheduleRemovalAfterExit: () => {
							scheduledCalls += 1;
						},
					}),
				);
				strictEqual(code, 0, out.text());
				strictEqual(attempts, 2, "EPERM must retry once before treating as lock");
				strictEqual(scheduledCalls, 0, "successful EPERM retry must not defer cleanup");
				strictEqual(existsSync(seeded.dataDir), false, "data root deleted synchronously after retry");
			} finally {
				scope.restore();
			}
		}

		// 3b. Persistent EPERM after retry defers only <v> with emptyRoot=null.
		{
			const scope = await isolatePancodeEnv("pancode-uninstall-win-keepbin-");
			try {
				const seeded = seedHome(scope.dir, "win32");
				let attempts = 0;
				const scheduled: Array<{
					paths: ReadonlyArray<string>;
					emptyRoot: string | null;
					dataCleanup: DeferredDataCleanup | null;
				}> = [];
				const out = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--keep-binary", "--yes"], {
						platform: "win32",
						env: {},
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
						removeTree: (target) => {
							attempts += 1;
							throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${target}'`), { code: "EPERM" });
						},
						scheduleRemovalAfterExit: (paths, emptyRoot, dataCleanup = null) => {
							scheduled.push({ paths: [...paths], emptyRoot, dataCleanup });
						},
					}),
				);
				strictEqual(code, 0, out.text());
				strictEqual(attempts, 2, "persistent EPERM must retry once before deferring");
				strictEqual(scheduled.length, 1);
				deepStrictEqual(scheduled[0], {
					paths: [],
					emptyRoot: null,
					dataCleanup: {
						versionDirs: [seeded.ptDir],
						pruneEmptyDataRoot: true,
					},
				});
				strictEqual(existsSync(join(seeded.installRoot, ".install-lock")), false, "install lock released");
			} finally {
				scope.restore();
			}
		}

		// 4. Native Windows unlocked panterm.exe deletes data synchronously without deferring data cleanup;
		// a non-lock I/O error fails loudly, redacts internal terminal paths/names, and keeps launcher/runtime intact.
		{
			const scope = await isolatePancodeEnv("pancode-uninstall-win-unlocked-");
			try {
				const seeded = seedHome(scope.dir, "win32");
				const scheduled: Array<{ dataCleanup: DeferredDataCleanup | null }> = [];
				const out = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "win32",
						env: {},
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
						scheduleRemovalAfterExit: (_paths, _emptyRoot, dataCleanup = null) => {
							scheduled.push({ dataCleanup });
						},
					}),
				);
				strictEqual(code, 0, out.text());
				strictEqual(existsSync(seeded.dataDir), false, "unlocked Windows data root removed synchronously");
				deepStrictEqual(scheduled, [{ dataCleanup: null }]);
			} finally {
				scope.restore();
			}
		}

		{
			const scope = await isolatePancodeEnv("pancode-uninstall-win-eio-");
			try {
				const seeded = seedHome(scope.dir, "win32");
				let scheduledCalls = 0;
				const out = captureStream();
				const errOut = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "win32",
						env: {},
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
						errorStream: errOut.stream,
						removeTree: () => {
							throw Object.assign(
								new Error(
									`EIO: disk read error (priority 1), unlink 'C:\\Users\\Jane Doe\\AppData\\Roaming\\pancode\\data\\tools\\panterm\\0.5.32-1\\panterm.exe'`,
								),
								{ code: "EIO" },
							);
						},
						scheduleRemovalAfterExit: () => {
							scheduledCalls += 1;
						},
					}),
				);
				strictEqual(code, 1);
				strictEqual(scheduledCalls, 0, "non-lock failure must not schedule self-deletion of launcher/runtime");
				strictEqual(existsSync(join(seeded.installRoot, ".install-lock")), false, "install lock released for rerun");
				ok(errOut.text().includes(`'${seeded.dataDir}'`), `quoted path with spaces redacted whole:\n${errOut.text()}`);
				ok(errOut.text().includes("priority 1"), `unrelated words preserved:\n${errOut.text()}`);
				strictEqual(
					errOut.text().includes("Jane Doe"),
					false,
					`quoted internal path with spaces must be redacted whole:\n${errOut.text()}`,
				);
				strictEqual(
					/panterm|herdr|\brio\b/iu.test(`${out.text()}\n${errOut.text()}`),
					false,
					`EIO output leaked internal terminal branding:\n${out.text()}\n${errOut.text()}`,
				);
			} finally {
				scope.restore();
			}
		}

		// 5. buildDeferredRemovalScript never uses Remove-Item -Recurse, handles ReparsePoint non-recursively,
		// escapes ASCII + typographic single quotes (U+2018..U+201B), preserves % in paths, keeps all variable names
		// case-insensitively consistent without clobbering top-level/automatic vars, waits on processes running from
		// the locked version dir with a long bound, cleans stale .ps1 files, and passes the .ps1 via env var to cmd.exe.
		const trickyUser = "O'A O\u2018B O\u2019Brien O\u201aC O\u201bD %TEMP% !VAR!";
		const combinedPs = buildDeferredRemovalScript(
			[
				`C:\\Users\\${trickyUser}\\AppData\\Local\\pancode\\bin\\pancode.exe`,
				`C:\\Users\\${trickyUser}\\AppData\\Local\\pancode\\bin\\pancode.launch`,
				`C:\\Users\\${trickyUser}\\AppData\\Local\\pancode\\bin\\pancode.cmd`,
				`C:\\Users\\${trickyUser}\\AppData\\Local\\pancode\\install\\versions`,
				`C:\\Users\\${trickyUser}\\AppData\\Local\\pancode\\install\\launchers`,
				`C:\\Users\\${trickyUser}\\AppData\\Local\\pancode\\install\\.installer-owner`,
				`C:\\Users\\${trickyUser}\\AppData\\Local\\pancode\\install\\install.json`,
			],
			`C:\\Users\\${trickyUser}\\AppData\\Local\\pancode\\install`,
			{
				versionDirs: [`C:\\Users\\${trickyUser}\\AppData\\Roaming\\pancode\\data\\tools\\panterm\\0.5.32-1`],
				pruneEmptyDataRoot: true,
			},
			4242,
		);
		const expectedEscapedUser = "O''A O\u2018\u2018B O\u2019\u2019Brien O\u201a\u201aC O\u201b\u201bD %TEMP% !VAR!";
		strictEqual(/Remove-Item\b[^\n]*-Recurse/iu.test(combinedPs), false, "must never call Remove-Item -Recurse");
		match(combinedPs, /\$fileAttrs::ReparsePoint/u);
		match(combinedPs, /\$dirApi::Delete\(\$entryPath, \$false\)/u);
		match(combinedPs, /\$ownerPid = 4242/u);
		match(combinedPs, /\$holderWaitSeconds = 3600/u);
		match(combinedPs, /Win32_Process/u);
		ok(
			combinedPs.includes(
				`$extraTargets = @('C:\\Users\\${expectedEscapedUser}\\AppData\\Roaming\\pancode\\data\\tools\\panterm\\0.5.32-1')`,
			),
			"ASCII + U+2018..U+201B quotes must all be doubled and %TEMP% preserved",
		);
		ok(
			combinedPs.includes(
				`$lockPath = 'C:\\Users\\${expectedEscapedUser}\\AppData\\Local\\pancode\\install\\.install-lock'`,
			),
			"lockPath must escape ASCII + typographic quotes",
		);

		// Case-insensitive uniqueness check over EVERY variable in the script (ignoring single-quoted literals):
		// no variable may appear under two different casings (catching $d vs $D bugs), and no helper function
		// may assign to any top-level script variable or PowerShell automatic variable.
		const withoutSingleQuoted = combinedPs.replace(/'(?:''|[^'])*'/gu, "''");
		const varsByLower = new Map<string, Set<string>>();
		for (const m of withoutSingleQuoted.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/gu)) {
			const raw = m[1];
			if (!raw) continue;
			const lower = raw.toLowerCase();
			let set = varsByLower.get(lower);
			if (!set) {
				set = new Set();
				varsByLower.set(lower, set);
			}
			set.add(raw);
		}
		for (const [lower, spellings] of varsByLower) {
			strictEqual(
				spellings.size,
				1,
				`PowerShell variable $${lower} has conflicting casings: ${[...spellings].join(", ")}`,
			);
		}
		const protectedVars = new Set([
			"fileattrs",
			"dirapi",
			"fileapi",
			"pathapi",
			"ownerpid",
			"installtargets",
			"extratargets",
			"emptyrootpath",
			"lockpath",
			"selftempdir",
			"prunedata",
			"holderwaitseconds",
			"rootdone",
			"datadone",
			"erroractionpreference",
			"pscommandpath",
			"psscriptroot",
			"null",
			"true",
			"false",
			"args",
			"error",
			"pid",
			"home",
			"host",
			"input",
			"matches",
			"profile",
			"pwd",
			"_",
		]);
		const funcBlocks = withoutSingleQuoted.matchAll(/^function\s+[A-Za-z0-9_-]+\([^)]*\)\s*\{([\s\S]*?)^\}/gmu);
		let funcCount = 0;
		for (const block of funcBlocks) {
			funcCount += 1;
			const body = block[1] ?? "";
			for (const assign of body.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/gu)) {
				const assigned = (assign[1] ?? "").toLowerCase();
				strictEqual(protectedVars.has(assigned), false, `helper function must not assign protected variable $${assign[1]}`);
			}
		}
		ok(funcCount >= 5, `expected helper functions to be audited (found ${funcCount})`);

		const dataOnlyPs = buildDeferredRemovalScript(
			[],
			null,
			{
				versionDirs: ["C:\\Users\\alice\\AppData\\Roaming\\pancode\\data\\tools\\panterm\\0.5.32-1"],
				pruneEmptyDataRoot: true,
			},
			4242,
		);
		strictEqual(/Remove-Item\b[^\n]*-Recurse/iu.test(dataOnlyPs), false);
		strictEqual(dataOnlyPs.includes(".install-lock"), false);
		match(
			dataOnlyPs,
			/\$extraTargets = @\('C:\\Users\\alice\\AppData\\Roaming\\pancode\\data\\tools\\panterm\\0\.5\.32-1'\)/u,
		);

		{
			const scriptScope = mkdtempSync(join(tmpdir(), "pancode-ps1-file-"));
			const outsideScope = mkdtempSync(join(tmpdir(), "pancode-ps1-outside-"));
			try {
				const staleScript = join(scriptScope, ".uninstall-deferred-111-stale.ps1");
				const unrelatedScript = join(scriptScope, "keep-user.ps1");
				const outsideFile = join(outsideScope, "precious.ps1");
				const symlinkedStale = join(scriptScope, ".uninstall-deferred-222-link.ps1");
				writeFileSync(staleScript, "# stale\n");
				writeFileSync(unrelatedScript, "# keep\n");
				writeFileSync(outsideFile, "# outside\n");
				symlinkSync(outsideFile, symlinkedStale);

				const withRoot = writeDeferredRemovalScriptFile(
					[join(scriptScope, "versions")],
					scriptScope,
					{ versionDirs: [join(scriptScope, "data", "tools", "panterm", "0.5.32-1")], pruneEmptyDataRoot: true },
					4242,
				);
				strictEqual(dirname(withRoot.scriptPath), scriptScope, "script written under install root");
				strictEqual(withRoot.selfTempDir, null);
				ok(withRoot.scriptPath.endsWith(".ps1"));
				strictEqual(existsSync(staleScript), false, "stale .uninstall-deferred-*.ps1 removed before writing fresh one");
				ok(existsSync(unrelatedScript), "unrelated .ps1 file preserved");
				ok(existsSync(outsideFile), "symlinked stale script never touches outside target");
				const bytes = readFileSync(withRoot.scriptPath);
				deepStrictEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM written for PowerShell 5.1");

				const cmdPath = `C:\\Users\\${trickyUser}\\install\\.uninstall-deferred-4242.ps1`;
				const cmdSpec = buildDeferredRemovalCmdSpawn(cmdPath, { EXISTING: "1" });
				strictEqual(cmdSpec.file, "cmd.exe");
				strictEqual(cmdSpec.envKey, "PANCODE_DEFERRED_SCRIPT");
				deepStrictEqual(cmdSpec.args, [
					"/d",
					"/v:off",
					"/s",
					"/c",
					`"powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%${cmdSpec.envKey}%""`,
				]);
				strictEqual(cmdSpec.env[cmdSpec.envKey], cmdPath);
				strictEqual(cmdSpec.env.EXISTING, "1");
				strictEqual(
					cmdSpec.args.some((arg) => arg.includes("%TEMP%") || arg.includes("O\u2019Brien")),
					false,
					"script path must pass via env var and never be interpolated into cmd.exe args",
				);

				const withoutRoot = writeDeferredRemovalScriptFile(
					[],
					null,
					{ versionDirs: [join(scriptScope, "data", "tools", "panterm", "0.5.32-1")], pruneEmptyDataRoot: true },
					4242,
				);
				ok(withoutRoot.selfTempDir !== null && existsSync(withoutRoot.scriptPath));
				rmSync(withoutRoot.selfTempDir, { recursive: true, force: true });
			} finally {
				rmSync(scriptScope, { recursive: true, force: true });
				rmSync(outsideScope, { recursive: true, force: true });
			}
		}

		// 6. WSL: removes Windows-side LOCALAPPDATA PanCode/PanTerm only when owned by the current WSL distro,
		// never follows junctions/symlinks, honors --keep-data, supports powershell.exe + wslpath fallback,
		// and reports a skip naming %LOCALAPPDATA%\PanCode when interop is off.
		const seedWslWinCopy = (
			localAppData: string,
			owner: string | null = "pancode",
			distro: string | null = "Ubuntu-24.04",
		) => {
			const panCodeDir = join(localAppData, "PanCode");
			const winPtDir = join(panCodeDir, "PanTerm");
			mkdirSync(join(winPtDir, "x64"), { recursive: true });
			writeFileSync(join(winPtDir, "panterm.exe"), "MZ-win-panterm");
			writeFileSync(join(winPtDir, "conpty.dll"), "MZ-conpty");
			writeFileSync(join(winPtDir, "x64", "OpenConsole.exe"), "MZ-openconsole");
			if (owner !== null) {
				writeFileSync(
					join(winPtDir, "pancode-install.json"),
					JSON.stringify({
						schema: 1,
						owner,
						id: "panterm",
						version: "0.5.32-1",
						target: "win-x64",
						...(distro !== null ? { distro } : {}),
					}),
				);
			}
			return { panCodeDir, winPtDir };
		};

		// 6a. WSL with LOCALAPPDATA env: --dry-run, --keep-data, then full uninstall (with inner symlink guard).
		{
			const scope = await isolatePancodeEnv("pancode-uninstall-wsl-env-");
			try {
				const seeded = seedHome(scope.dir, "linux");
				const winLocal = join(scope.dir, "win-local");
				const { winPtDir } = seedWslWinCopy(winLocal);
				const outsideDir = join(scope.dir, "wsl-outside-target");
				mkdirSync(outsideDir, { recursive: true });
				writeFileSync(join(outsideDir, "precious.txt"), "keep\n");
				symlinkSync(outsideDir, join(winPtDir, "inner-junction"));
				const wslEnv = { WSL_DISTRO_NAME: "Ubuntu-24.04", WSL_INTEROP: "/run/WSL/test", LOCALAPPDATA: winLocal };

				const dryOut = captureStream();
				strictEqual(
					await withScratchOsHome(scope.dir, () =>
						runUninstallCommand(["--dry-run"], {
							platform: "linux",
							env: wslEnv,
							inspectInstallation: () => seeded.installation,
							prepareGuiUninstall: noopGui,
							startedUnderPancodeAgent: () => false,
							stream: dryOut.stream,
						}),
					),
					0,
				);
				ok(existsSync(winPtDir), "WSL --dry-run leaves Windows copy intact");
				strictEqual(/panterm|herdr|\brio\b/iu.test(dryOut.text()), false, dryOut.text());

				const keepOut = captureStream();
				strictEqual(
					await withScratchOsHome(scope.dir, () =>
						runUninstallCommand(["--keep-data", "--yes"], {
							platform: "linux",
							env: wslEnv,
							inspectInstallation: () => seeded.installation,
							prepareGuiUninstall: noopGui,
							startedUnderPancodeAgent: () => false,
							stream: keepOut.stream,
						}),
					),
					0,
				);
				ok(existsSync(join(winPtDir, "panterm.exe")), "WSL --keep-data preserves Windows-side copy");
				strictEqual(/panterm|herdr|\brio\b/iu.test(keepOut.text()), false, keepOut.text());
			} finally {
				scope.restore();
			}
		}

		{
			const scope = await isolatePancodeEnv("pancode-uninstall-wsl-full-");
			try {
				const seeded = seedHome(scope.dir, "linux");
				const winLocal = join(scope.dir, "win-local");
				const { panCodeDir, winPtDir } = seedWslWinCopy(winLocal);
				const outsideDir = join(scope.dir, "wsl-outside-target");
				mkdirSync(outsideDir, { recursive: true });
				writeFileSync(join(outsideDir, "precious.txt"), "keep\n");
				symlinkSync(outsideDir, join(winPtDir, "inner-junction"));
				const wslEnv = { WSL_DISTRO_NAME: "Ubuntu-24.04", WSL_INTEROP: "/run/WSL/test", LOCALAPPDATA: winLocal };

				const fullOut = captureStream();
				const fullCode = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "linux",
						env: wslEnv,
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: fullOut.stream,
					}),
				);
				strictEqual(fullCode, 0, fullOut.text());
				strictEqual(existsSync(winPtDir), false, "WSL uninstall removes Windows-side PanTerm dir");
				strictEqual(existsSync(panCodeDir), false, "WSL uninstall removes empty PanCode parent dir");
				ok(existsSync(join(outsideDir, "precious.txt")), "inner symlink target untouched (never followed)");
				strictEqual(/panterm|herdr|\brio\b/iu.test(fullOut.text()), false, fullOut.text());
			} finally {
				scope.restore();
			}
		}

		// 6b. WSL with LOCALAPPDATA unset: resolves via powershell.exe (with timeout) + wslpath conversion.
		{
			const scope = await isolatePancodeEnv("pancode-uninstall-wsl-ps-");
			try {
				const seeded = seedHome(scope.dir, "linux");
				const winLocal = join(scope.dir, "win-local-ps");
				const { winPtDir } = seedWslWinCopy(winLocal);
				const calls: Array<{ file: string; args: ReadonlyArray<string>; timeoutMs?: number }> = [];
				const out = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "linux",
						env: { WSL_DISTRO_NAME: "Ubuntu-24.04", WSL_INTEROP: "/run/WSL/test" },
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
						findWslPowerShell: () => "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
						runCommand: async (file, args, options) => {
							calls.push({
								file,
								args: [...args],
								...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
							});
							const base = {
								file,
								args: [...args],
								cwd: scope.dir,
								stderr: "",
								signal: null,
								aborted: false,
								timedOut: false,
								outputCapped: false,
								durationMs: 1,
							};
							if (file.endsWith("powershell.exe")) {
								return { ...base, exitCode: 0, stdout: "C:\\Users\\alice\\AppData\\Local\r\n" };
							}
							if (file === "wslpath" && args[0] === "-u") {
								return { ...base, exitCode: 0, stdout: `${winLocal}\n` };
							}
							return { ...base, exitCode: 1, stdout: "" };
						},
					}),
				);
				strictEqual(code, 0, out.text());
				strictEqual(existsSync(winPtDir), false, "WSL powershell.exe + wslpath fallback removes Windows copy");
				ok(
					calls.some((c) => c.file.endsWith("powershell.exe") && c.timeoutMs === 15_000),
					"powershell.exe called with 15s timeout",
				);
				ok(
					calls.some((c) => c.file === "wslpath" && c.args[0] === "-u" && c.args[1] === "C:\\Users\\alice\\AppData\\Local"),
					"wslpath -u converts Windows LOCALAPPDATA",
				);
				strictEqual(/panterm|herdr|\brio\b/iu.test(out.text()), false, out.text());
			} finally {
				scope.restore();
			}
		}

		// 6c. WSL unowned receipt, mismatched distro, missing distro, & symlinked PanTerm directory: all left untouched.
		{
			const scope = await isolatePancodeEnv("pancode-uninstall-wsl-other-distro-");
			try {
				const seeded = seedHome(scope.dir, "linux");
				const winLocal = join(scope.dir, "win-local-other-distro");
				const { winPtDir } = seedWslWinCopy(winLocal, "pancode", "Debian");
				const out = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "linux",
						env: { WSL_DISTRO_NAME: "Ubuntu-24.04", WSL_INTEROP: "/run/WSL/test", LOCALAPPDATA: winLocal },
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
					}),
				);
				strictEqual(code, 0, out.text());
				ok(existsSync(join(winPtDir, "panterm.exe")), "another WSL distro's Windows copy preserved");
				match(out.text(), /owned by another WSL distribution/u);
				strictEqual(/panterm|herdr|\brio\b/iu.test(out.text()), false, out.text());
			} finally {
				scope.restore();
			}
		}

		{
			const scope = await isolatePancodeEnv("pancode-uninstall-wsl-no-distro-");
			try {
				const seeded = seedHome(scope.dir, "linux");
				const winLocal = join(scope.dir, "win-local-no-distro");
				const { winPtDir } = seedWslWinCopy(winLocal, "pancode", null);
				const out = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "linux",
						env: { WSL_DISTRO_NAME: "Ubuntu-24.04", WSL_INTEROP: "/run/WSL/test", LOCALAPPDATA: winLocal },
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
					}),
				);
				strictEqual(code, 0, out.text());
				ok(existsSync(join(winPtDir, "panterm.exe")), "receipt missing distro field preserved");
				match(out.text(), /not owned by PanCode/u);
				strictEqual(/panterm|herdr|\brio\b/iu.test(out.text()), false, out.text());
			} finally {
				scope.restore();
			}
		}

		{
			const scope = await isolatePancodeEnv("pancode-uninstall-wsl-unowned-");
			try {
				const seeded = seedHome(scope.dir, "linux");
				const winLocal = join(scope.dir, "win-local-unowned");
				const { winPtDir } = seedWslWinCopy(winLocal, "someone-else");
				const out = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "linux",
						env: { WSL_DISTRO_NAME: "Ubuntu-24.04", WSL_INTEROP: "/run/WSL/test", LOCALAPPDATA: winLocal },
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
					}),
				);
				strictEqual(code, 0, out.text());
				ok(existsSync(join(winPtDir, "panterm.exe")), "unowned Windows copy preserved");
				match(out.text(), /not owned by PanCode/u);
				strictEqual(/panterm|herdr|\brio\b/iu.test(out.text()), false, out.text());
			} finally {
				scope.restore();
			}
		}

		{
			const scope = await isolatePancodeEnv("pancode-uninstall-wsl-junction-");
			try {
				const seeded = seedHome(scope.dir, "linux");
				const winLocal = join(scope.dir, "win-local-junction");
				const realOutside = join(scope.dir, "outside-owned-decoy");
				mkdirSync(realOutside, { recursive: true });
				writeFileSync(join(realOutside, "panterm.exe"), "MZ-decoy");
				writeFileSync(
					join(realOutside, "pancode-install.json"),
					JSON.stringify({ schema: 1, owner: "pancode", id: "panterm", distro: "Ubuntu-24.04" }),
				);
				mkdirSync(join(winLocal, "PanCode"), { recursive: true });
				symlinkSync(realOutside, join(winLocal, "PanCode", "PanTerm"));

				const out = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "linux",
						env: { WSL_DISTRO_NAME: "Ubuntu-24.04", WSL_INTEROP: "/run/WSL/test", LOCALAPPDATA: winLocal },
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
					}),
				);
				strictEqual(code, 0, out.text());
				ok(existsSync(join(realOutside, "panterm.exe")), "symlink/junction target never followed or deleted");
				match(out.text(), /not owned by PanCode/u);
				strictEqual(/panterm|herdr|\brio\b/iu.test(out.text()), false, out.text());
			} finally {
				scope.restore();
			}
		}

		// 6d. WSL with Windows interop off: reports a skip naming %LOCALAPPDATA%\PanCode, exits 0, removes Linux state, brand-clean.
		{
			const scope = await isolatePancodeEnv("pancode-uninstall-wsl-no-interop-");
			try {
				const seeded = seedHome(scope.dir, "linux");
				const out = captureStream();
				const code = await withScratchOsHome(scope.dir, () =>
					runUninstallCommand(["--yes"], {
						platform: "linux",
						env: { WSL_DISTRO_NAME: "Ubuntu-24.04" },
						inspectInstallation: () => seeded.installation,
						prepareGuiUninstall: noopGui,
						startedUnderPancodeAgent: () => false,
						stream: out.stream,
						findWslPowerShell: () => null,
					}),
				);
				strictEqual(code, 0, out.text());
				strictEqual(existsSync(seeded.dataDir), false, "Linux data root still removed when interop is off");
				match(out.text(), /Windows interop unavailable/u);
				match(out.text(), /%LOCALAPPDATA%\\PanCode/u);
				strictEqual(/panterm|herdr|\brio\b/iu.test(out.text()), false, out.text());
			} finally {
				scope.restore();
			}
		}
	});

	it("pantermConfigFiles emits PanTerm brand settings and keeps the WSL shell and generated themes", () => {
		const shell = pantermShell({
			kind: "wsl",
			distro: "Ubuntu-24.04",
			user: "dev",
			command: ["/home/dev/.local/bin/pancode"],
		});
		const files = pantermConfigFiles(shell);
		const configToml = files["config.toml"];
		ok(configToml, "config.toml is emitted");
		const parsed = parseTomlDocument(configToml);
		ok(parsed !== null, `config.toml must parse as valid TOML:\n${configToml}`);
		const table = (name: string) => {
			const entry = tomlTableAt(parsed, [name]);
			ok(entry !== null, `missing [${name}] table`);
			return { ...entry };
		};
		strictEqual(parsed.theme, "pancode-dark");
		strictEqual(parsed["confirm-before-quit"], false);
		strictEqual(parsed["shell-integration"], false);
		strictEqual(parsed["enable-scroll-bar"], false);
		strictEqual(parsed["grapheme-clustering"], true);
		strictEqual(parsed["hide-mouse-cursor-when-typing"], true);
		strictEqual(parsed["scrollback-history-limit"], 10000);
		deepStrictEqual(parsed.margin, [0]);
		strictEqual(parsed["option-as-alt"], "both");
		strictEqual(parsed["line-height"], 1);
		deepStrictEqual(table("title"), { content: "{{ TITLE }}", placeholder: "PanCode" });
		deepStrictEqual(table("window"), { decorations: "Enabled", opacity: 1, colorspace: "srgb" });
		deepStrictEqual(table("navigation"), { "hide-if-single": false, mode: "Tab" });
		deepStrictEqual(table("renderer"), {
			strategy: "Events",
			"disable-unfocused-render": false,
			"disable-occluded-render": true,
		});
		deepStrictEqual(table("fonts"), {
			family: "JetBrainsMono Nerd Font Mono",
			size: 15,
			hinting: true,
			features: ["calt", "liga"],
			"use-drawable-chars": true,
		});
		deepStrictEqual(table("cursor"), { shape: "Block", blinking: false });
		deepStrictEqual(table("adaptive-theme"), { light: "pancode-light", dark: "pancode-dark" });
		const bindingKeys = table("bindings").keys as Array<Record<string, string>>;
		ok(
			bindingKeys.some((entry) => entry.key === "v" && entry.with === "control" && entry.action === "Paste"),
			"WSL targets run Windows PanTerm, so Ctrl+V pastes",
		);
		ok(
			bindingKeys.some((entry) => entry.key === "enter" && entry.with === "alt" && entry.action === "ReceiveChar"),
			"WSL targets unbind Alt+Enter so it reaches PanCode",
		);
		deepStrictEqual(table("shell"), {
			program: "wsl.exe",
			args: [
				"-d",
				"Ubuntu-24.04",
				"-u",
				"dev",
				"--cd",
				"~",
				"--exec",
				"env",
				"TERM_PROGRAM=PanTerm",
				"COLORTERM=truecolor",
				"PANCODE_LAUNCHER_WINDOW=1",
				"/home/dev/.local/bin/pancode",
			],
		});
		strictEqual(parsed.colors, undefined, "palette stays in generated theme files, not inline [colors]");
		const darkTheme = parseTomlDocument(files[join("themes", "pancode-dark.toml")] ?? "");
		const lightTheme = parseTomlDocument(files[join("themes", "pancode-light.toml")] ?? "");
		ok(darkTheme !== null && tomlTableAt(darkTheme, ["colors"]) !== null);
		ok(lightTheme !== null && tomlTableAt(lightTheme, ["colors"]) !== null);
	});

	it("pantermConfigFiles binds Ctrl+V to Paste only for Windows PanTerm", () => {
		const shell = pantermShell({ kind: "host", command: ["/usr/local/bin/pancode"] });
		const ctrlVAction = (platform: NodeJS.Platform) => {
			const parsed = parseTomlDocument(pantermConfigFiles(shell, { platform })["config.toml"] ?? "");
			ok(parsed !== null, `config.toml for ${platform} must parse as valid TOML`);
			const keys = (parsed.bindings as { keys?: Array<Record<string, string>> } | undefined)?.keys ?? [];
			return keys.find((entry) => entry.key === "v" && entry.with === "control")?.action;
		};
		strictEqual(ctrlVAction("win32"), "Paste", "Windows PanTerm binds Ctrl+V to Paste");
		strictEqual(ctrlVAction("linux"), undefined, "Linux keeps Ctrl+V for the program");
		strictEqual(ctrlVAction("darwin"), undefined, "macOS keeps Ctrl+V for the program");
	});

	it("install.sh choice 1 launches the installed window launcher detached and falls back to the terminal launcher", async () => {
		if (process.platform === "win32") return;
		const { spawn: ptySpawn } = await import("node-pty");
		const scratch = mkdtempSync(join(tmpdir(), "pancode-install-choice1-"));
		cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
		const [home, binDir] = [join(scratch, "home"), join(scratch, "bin")];
		const appsDir = join(home, ".local", "share", "applications");
		for (const d of [appsDir, binDir]) mkdirSync(d, { recursive: true });
		const [stubWin, stubCli] = [join(binDir, "stub-window"), join(binDir, "stub-cli")];
		writeFileSync(stubWin, '#!/bin/sh\nprintf "window\\n" > "$WIN_MARKER"\n', { mode: 0o755 });
		writeFileSync(stubCli, '#!/bin/sh\nprintf "cli\\n" > "$CLI_MARKER"\n', { mode: 0o755 });
		const fnMatch = /^finish_install\(\) \{[\s\S]*?^\}/mu.exec(
			readFileSync(join(resolvePackageRoot(), "scripts", "install.sh"), "utf8"),
		);
		ok(fnMatch, "finish_install must exist in scripts/install.sh");
		const fnPath = join(scratch, "finish-install.sh");
		writeFileSync(fnPath, `${fnMatch[0]}\n`);
		const manifest = join(appsDir, "dev.pancode.PanCode.desktop.owner.json");
		const runCase = async (tag: string, withManifest: boolean) => {
			const [winMarker, cliMarker] = [join(scratch, `win-${tag}`), join(scratch, `cli-${tag}`)];
			if (withManifest) writeFileSync(manifest, JSON.stringify({ launch: { pantermLauncher: stubWin } }));
			else rmSync(manifest, { force: true });
			const driver = `set -eu; log() { :; }; warn() { :; }; is_desktop_session() { return 0; }; app_location() { printf menu; }; report_path() { :; }\n. "${fnPath}"\nassume_yes=0; install_gui=ask; gui_ready=1; gui_windows=0; os=linux; bin_dir="${binDir}"; launcher="${stubCli}"; node_bin="${process.execPath}"; finish_install; wait`;
			const exitCode = await new Promise<number>((resolve) => {
				const term = ptySpawn("sh", ["-c", driver], {
					env: { PATH: process.env.PATH ?? "", HOME: home, DISPLAY: ":99", WIN_MARKER: winMarker, CLI_MARKER: cliMarker },
				});
				let out = "";
				let sent = false;
				term.onData((chunk) => {
					out += chunk;
					if (!sent && out.includes("Choice [1]:")) {
						sent = true;
						term.write("1\r");
					}
				});
				term.onExit(({ exitCode: code }) => resolve(code));
			});
			for (let i = 0; i < 40 && !existsSync(winMarker) && !existsSync(cliMarker); i++)
				await new Promise((r) => setTimeout(r, 25));
			return { exitCode, win: existsSync(winMarker), cli: existsSync(cliMarker) };
		};
		deepStrictEqual(await runCase("window", true), { exitCode: 0, win: true, cli: false });
		deepStrictEqual(await runCase("fallback", false), { exitCode: 0, win: false, cli: true });
	});
});
