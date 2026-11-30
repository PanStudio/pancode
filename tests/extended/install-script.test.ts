// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Contracts for scripts/install.sh, the curl-able installer that unpacks one
 * verified bundle. The installs here run the real script against a file://
 * mirror holding a small bundle whose Node is this test's own, so nothing
 * reaches the network or a real home.
 */
import { match, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { spawn as spawnPty } from "node-pty";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "install.sh");
const TARGET = "linux-x64";
/** npm's SemVer beside this Node; the installer reads the active bundle's copy to order versions. */
const NPM_SEMVER = join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "node_modules", "semver");

function run(args: string[], env: Record<string, string> = {}) {
	const home = mkdtempSync(join(tmpdir(), "pancode-install-script-"));
	try {
		const result = spawnSync("sh", [SCRIPT, ...args], {
			env: { HOME: home, PATH: "/usr/bin:/bin", LANG: "C", ...env },
			input: "",
			encoding: "utf8",
		});
		return {
			code: result.status,
			stdout: result.stdout,
			stderr: result.stderr,
			created: existsSync(join(home, ".local")),
		};
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

/**
 * Writes `pancode-<version>-<TARGET>.tar.gz` into `directory`: this test's Node behind a wrapper, the real
 * lifecycle helper, and a CLI that answers the commands the installer runs. Returns the archive's path.
 */
function writeBundle(scratch: string, directory: string, version: string): string {
	const tree = join(scratch, `tree-${version}`);
	const pkg = join(tree, "lib", "node_modules", "pancode");
	mkdirSync(join(tree, "bin"), { recursive: true });
	mkdirSync(join(tree, "lib", "node_modules", "npm", "node_modules"), { recursive: true });
	mkdirSync(join(pkg, "scripts"), { recursive: true });
	mkdirSync(join(pkg, "dist", "cli"), { recursive: true });
	writeFileSync(join(tree, "bin", "node"), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
	chmodSync(join(tree, "bin", "node"), 0o755);
	symlinkSync(NPM_SEMVER, join(tree, "lib", "node_modules", "npm", "node_modules", "semver"));
	writeFileSync(join(tree, "bundle.json"), JSON.stringify({ version, target: TARGET, node: process.versions.node }));
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@panstudio/pancode", version }));
	copyFileSync(join(ROOT, "scripts", "native-install.cjs"), join(pkg, "scripts", "native-install.cjs"));
	writeFileSync(
		join(pkg, "dist", "cli", "index.js"),
		[
			"const fs = require('node:fs');",
			"const args = process.argv.slice(2);",
			'if (args[0] === "--version") console.log(`PanCode $' + '{require("../../package.json").version}`);',
			'if (args[0] === "doctor") console.log(JSON.stringify({ findings: [] }));',
			'if (args[0] === "programs" || args[0] === "tools") console.log(JSON.stringify({ ok: true, message: "pane host" }));',
			'if (args[0] === "setup" && args[1] === "--next") console.log("Next:  cd <your project> && pancode");',
			'if (args.length === 0 && process.env.TERM_LOG) { const locked = process.env.CHECK_LOCK ? fs.existsSync(process.env.CHECK_LOCK) : false; fs.appendFileSync(process.env.TERM_LOG, "terminal:locked=" + locked + "\\n"); }',
			// The desktop app another installation runs: install refuses it without --handover, as the GUI does.
			'if (args[0] === "gui") { if (process.env.GUI_LOG) fs.appendFileSync(process.env.GUI_LOG, args.join(" ") + "\\n");',
			'  if (process.env.GUI_STUB === "install-ok") {',
			'    if (args[1] === "background" && args[2] === "status") console.log(JSON.stringify({ status: "absent" }));',
			'    else if (args[1] === "background" && args[2] === "install") console.log(JSON.stringify({ status: "installed", windows: process.env.GUI_WINDOWS === "1" ? { status: "installed" } : { status: "skipped" } }));',
			'  } else if (args[1] === "background" && args[2] === "status" && process.env.GUI_BG_DIR) {',
			'    console.log(JSON.stringify({ status: "installed", directory: process.env.GUI_BG_DIR }));',
			"  } else if (!args.includes('--handover')) { console.error('pancode: Background setup belongs to another installation. Run: pancode gui background install --handover'); process.exitCode = 1; } }",
			"",
		].join("\n"),
	);
	mkdirSync(directory, { recursive: true });
	const archive = join(directory, `pancode-${version}-${TARGET}.tar.gz`);
	const packed = spawnSync("tar", ["-czf", archive, "-C", tree, "."], { encoding: "utf8" });
	strictEqual(packed.status, 0, packed.stderr);
	rmSync(tree, { recursive: true });
	return archive;
}

/** A release in `mirror`: the bundle and the SHA256SUMS that lists it, or `sum` in place of its real checksum. */
function writeRelease(scratch: string, mirror: string, version: string, sum?: string): void {
	const directory = join(mirror, `v${version}`);
	const archive = writeBundle(scratch, directory, version);
	const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
	writeFileSync(join(directory, "SHA256SUMS"), `${sum ?? actual}  pancode-${version}-${TARGET}.tar.gz\n`);
}

/** Runs `install.sh` under a real PTY so interactive defaults exercise `/dev/tty`. */
function runInteractive(
	args: string[],
	env: Record<string, string>,
	cwd: string,
	respond?: (chunk: string, write: (text: string) => void) => void,
): Promise<{ code: number; output: string }> {
	return new Promise((resolve, reject) => {
		const child = spawnPty("sh", [SCRIPT, ...args], {
			cols: 120,
			rows: 30,
			cwd,
			env,
			name: "xterm-256color",
		});
		let output = "";
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`interactive install.sh timed out:\n${output}`));
		}, 20_000);
		child.onData((chunk) => {
			output += chunk;
			respond?.(output, (text) => child.write(text));
		});
		child.onExit(({ exitCode }) => {
			clearTimeout(timer);
			resolve({ code: exitCode, output });
		});
	});
}

describe("contracts/install-script", () => {
	it("pins the same Node floor as package.json engines.node", () => {
		const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { engines?: { node?: string } };
		const floor = /^>=\s*(\d+\.\d+\.\d+)$/u.exec(pkg.engines?.node ?? "")?.[1];
		ok(floor, "package.json engines.node must be a >=X.Y.Z range");
		match(readFileSync(SCRIPT, "utf8"), new RegExp(`^NODE_MIN="${floor.replaceAll(".", "\\.")}"$`, "mu"));
	});

	it("keeps the body inside main() so a truncated download runs nothing", () => {
		const text = readFileSync(SCRIPT, "utf8");
		match(text, /\n\{ main "\$@"; \}\n$/u, "main runs from a brace group on the last line");
		strictEqual(text.indexOf("\nmain() {"), text.lastIndexOf("\nmain() {"));
	});

	it("hands --no-gui to the post-install and drops the desktop hint, so no desktop step runs (F-C17)", () => {
		const text = readFileSync(SCRIPT, "utf8");
		match(text, /PANCODE_INSTALL_GUI="\$install_gui" "\$node_bin" "\$entry" upgrade --post-install/u);
		match(text, /\[ "\$install_gui" = 0 \] \|\| printf 'Desktop app: pancode gui\\n'/u);
		match(text, /offer_gui\(\) \{\n\t\[ "\$install_gui" != 0 \] \|\| return 0/u);
	});

	it("installs a channel's bundle, pins an exact version or a bundle file, and never moves down unless told to leave a pre-release", {
		skip: process.platform === "win32" || !existsSync(NPM_SEMVER),
	}, () => {
		const root = mkdtempSync(join(tmpdir(), "pancode-install-bundle-"));
		try {
			const mirror = join(root, "mirror");
			const home = join(root, "home");
			const installRoot = join(root, "install");
			const bin = join(root, "bin");
			mkdirSync(join(mirror, "channel"), { recursive: true });
			mkdirSync(home);
			writeFileSync(join(mirror, "channel", "latest"), "0.9.0\n");
			writeRelease(root, mirror, "0.9.0");
			writeRelease(root, mirror, "0.9.2");
			const prerelease = writeBundle(root, join(root, "downloads"), "0.9.3-rc.1");
			const install = (...args: string[]) => {
				const result = spawnSync("sh", [SCRIPT, "--no-gui", "--install-dir", installRoot, "--bin-dir", bin, ...args], {
					cwd: root,
					env: {
						HOME: home,
						PATH: "/usr/bin:/bin",
						LANG: "C",
						TMPDIR: root,
						PANCODE_RELEASE_MIRROR: `file://${mirror}`,
						PANCODE_TARGET: TARGET,
					},
					input: "",
					encoding: "utf8",
				});
				return { code: result.status, output: `${result.stdout}${result.stderr}` };
			};
			const manifest = () => JSON.parse(readFileSync(join(installRoot, "install.json"), "utf8"));
			const activeVersion = () =>
				JSON.parse(readFileSync(join(manifest().current, "lib", "node_modules", "pancode", "package.json"), "utf8"))
					.version;

			const fresh = install();
			strictEqual(fresh.code, 0, fresh.output);
			match(fresh.output, /resolved latest to 0\.9\.0/u);
			match(fresh.output, /verified pancode-0\.9\.0-linux-x64\.tar\.gz/u);
			const first = manifest();
			strictEqual(first.schema, 3);
			strictEqual(first.current, join(installRoot, "versions", "0.9.0"));
			strictEqual(first.node, join(installRoot, "versions", "0.9.0", "bin", "node"));
			strictEqual(first.nodeBuild, TARGET);
			strictEqual(first.channel, "latest");
			strictEqual(first.versionPin, "");
			strictEqual(first.autoUpdate, true);
			ok(!existsSync(join(installRoot, "runtime")), "a version carries its own Node");
			const launched = spawnSync(join(bin, "pancode"), ["--version"], {
				env: { HOME: home, PATH: "/usr/bin:/bin" },
				encoding: "utf8",
			});
			strictEqual(launched.stdout.trim(), "PanCode 0.9.0", launched.stderr);

			const exact = install("--version", "0.9.2");
			strictEqual(exact.code, 0, exact.output);
			strictEqual(manifest().versionPin, "0.9.2");
			strictEqual(manifest().pinSource, "version-flag");
			strictEqual(manifest().previous, join(installRoot, "versions", "0.9.0"));

			const older = install();
			strictEqual(older.code, 1, older.output);
			match(older.output, /latest channel resolved to 0\.9\.0, older than the active 0\.9\.2/u);
			// The flag leaves only a pre-release; a stable active install is still protected.
			match(install("--leave-prerelease").output, /older than the active 0\.9\.2/u);
			strictEqual(activeVersion(), "0.9.2");

			const fromFile = install("--bundle", prerelease);
			strictEqual(fromFile.code, 0, fromFile.output);
			strictEqual(manifest().versionPin, "0.9.3-rc.1");
			strictEqual(manifest().pinSource, "bundle-file");
			match(install().output, /older than the active 0\.9\.3-rc\.1/u);
			const leaving = install("--leave-prerelease");
			strictEqual(leaving.code, 0, leaving.output);
			match(leaving.output, /leaving the pre-release 0\.9\.3-rc\.1 for stable 0\.9\.0/u);
			strictEqual(activeVersion(), "0.9.0");
			strictEqual(manifest().versionPin, "");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("installs nothing from a bundle that fails its checksum or a release with no bundle for this target", {
		skip: process.platform === "win32",
	}, () => {
		const root = mkdtempSync(join(tmpdir(), "pancode-install-refusal-"));
		try {
			const mirror = join(root, "mirror");
			const home = join(root, "home");
			const installRoot = join(root, "new", "install");
			mkdirSync(home);
			writeRelease(root, mirror, "0.9.0", "0".repeat(64));
			mkdirSync(join(mirror, "v0.9.1"));
			writeFileSync(join(mirror, "v0.9.1", "SHA256SUMS"), `${"1".repeat(64)}  pancode-0.9.1-darwin-arm64.tar.gz\n`);
			const install = (version: string) => {
				const result = spawnSync(
					"sh",
					[SCRIPT, "--no-gui", "--install-dir", installRoot, "--bin-dir", join(root, "bin"), "--version", version],
					{
						cwd: root,
						env: {
							HOME: home,
							PATH: "/usr/bin:/bin",
							LANG: "C",
							TMPDIR: root,
							PANCODE_RELEASE_MIRROR: `file://${mirror}`,
							PANCODE_TARGET: TARGET,
						},
						input: "",
						encoding: "utf8",
					},
				);
				return { code: result.status, stderr: result.stderr };
			};
			const tampered = install("0.9.0");
			strictEqual(tampered.code, 1, tampered.stderr);
			match(tampered.stderr, /pancode-0\.9\.0-linux-x64\.tar\.gz has SHA-256 [0-9a-f]{64}, but the release lists 0{64}/u);
			const missing = install("0.9.1");
			strictEqual(missing.code, 1, missing.stderr);
			match(missing.stderr, /PanCode 0\.9\.1 ships no linux-x64 bundle.*npm install -g @panstudio\/pancode@0\.9\.1/u);
			const unpublished = install("0.9.7");
			strictEqual(unpublished.code, 1, unpublished.stderr);
			match(
				unpublished.stderr,
				/PanCode 0\.9\.7 is not published at file:\/\/\S+ \(it has no v0\.9\.7\/SHA256SUMS\); check the version, or leave out --version/u,
			);
			ok(!unpublished.stderr.includes("network"), unpublished.stderr);
			// A refused first install takes back the root and the parent it created, owner marker included.
			ok(!existsSync(join(root, "new")), "a refused first install leaves no install root behind");
			ok(!existsSync(join(root, "bin", "pancode")));
			// A root that was there before stays, and holds nothing the refused run wrote.
			mkdirSync(installRoot, { recursive: true });
			strictEqual(install("0.9.7").code, 1);
			strictEqual(readdirSync(installRoot).length, 0, "no lock, owner marker or versions directory is left");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("--gui leaves a desktop app another installation runs where it is and names the command that moves it", {
		skip: !["linux", "darwin"].includes(process.platform) || !existsSync(NPM_SEMVER),
	}, () => {
		const root = mkdtempSync(join(tmpdir(), "pancode-install-gui-"));
		try {
			const mirror = join(root, "mirror");
			const home = join(root, "home");
			const bin = join(root, "bin");
			const guiLog = join(root, "gui.log");
			mkdirSync(home);
			writeRelease(root, mirror, "0.9.0");
			const result = spawnSync(
				"sh",
				[SCRIPT, "--gui", "--install-dir", join(root, "install"), "--bin-dir", bin, "--version", "0.9.0"],
				{
					cwd: root,
					env: {
						HOME: home,
						PATH: "/usr/bin:/bin",
						LANG: "C",
						TMPDIR: root,
						PANCODE_RELEASE_MIRROR: `file://${mirror}`,
						PANCODE_TARGET: TARGET,
						GUI_LOG: guiLog,
					},
					input: "",
					encoding: "utf8",
				},
			);
			const output = `${result.stdout}${result.stderr}`;
			strictEqual(result.status, 0, output);
			strictEqual(readFileSync(guiLog, "utf8"), "gui background install --json\n", "no handover is attempted");
			match(
				output,
				new RegExp(
					`desktop app runs from another installation and was left as it is; move it to this one with: ${join(bin, "pancode").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} gui background install --handover`,
					"u",
				),
			);
			ok(!output.includes("desktop app installed"), output);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects version specs that could reach a different package or a shell", () => {
		for (const spec of ["latest; id", "npm:evil@1.0.0", "../evil", ">=0.4.0", "file:/x", "0.4", "Latest", "$(id)"]) {
			const r = run(["--dry-run", "--version", spec]);
			strictEqual(r.code, 1, `spec ${JSON.stringify(spec)} must be refused:\n${r.stderr}`);
			match(r.stderr, /invalid --version/u);
		}
	});

	it("dry run names the plan and writes nothing", () => {
		const r = run(["--dry-run", "--version", "v0.9.0", "--no-auto-update", "--no-modify-path"]);
		strictEqual(r.code, 0, r.stderr);
		match(
			r.stdout,
			/bundle: +PanCode 0\.9\.0 for \S+ from https:\/\/github\.com\/PanStudio\/pancode\/releases\/download$/mu,
		);
		match(r.stdout, /would unpack the bundle into .*\/versions\/<version>/u);
		match(r.stdout, /dry run complete/u);
		ok(!r.created, "a dry run creates nothing under HOME");
	});

	it("refuses an option it does not have, before any write", () => {
		const r = run(["--node-version", "24"]);
		strictEqual(r.code, 1, r.stderr);
		match(r.stderr, /unknown option: --node-version \(see --help\)/u);
		ok(!r.created);
	});

	it("rollback without an owned installation fails without creating an install", () => {
		const r = run(["--rollback"]);
		strictEqual(r.code, 1);
		match(r.stderr, /no installer manifest/u);
		ok(!r.created);
	});

	it("modifies shell rc by default on interactive installs across shells, respects opt-outs, and leaves non-interactive installs alone", {
		skip: process.platform === "win32" || !existsSync(NPM_SEMVER),
	}, async () => {
		const root = mkdtempSync(join(tmpdir(), "pancode-install-path-"));
		try {
			const mirror = join(root, "mirror");
			writeRelease(root, mirror, "0.9.0");
			const baseEnv = (home: string, extra: Record<string, string> = {}) => ({
				HOME: home,
				PATH: "/usr/bin:/bin",
				LANG: "C",
				TMPDIR: root,
				PANCODE_RELEASE_MIRROR: `file://${mirror}`,
				PANCODE_TARGET: TARGET,
				...extra,
			});

			// Non-interactive leaves startup files untouched by default, and modifies only with --modify-path.
			const nonIntHome = join(root, "non-int");
			const nonIntBin = join(nonIntHome, "bin");
			mkdirSync(nonIntHome);
			const nonInt = spawnSync(
				"sh",
				[SCRIPT, "--no-gui", "--install-dir", join(nonIntHome, "install"), "--bin-dir", nonIntBin, "--version", "0.9.0"],
				{
					cwd: root,
					env: baseEnv(nonIntHome, { SHELL: "/bin/bash" }),
					input: "",
					encoding: "utf8",
				},
			);
			strictEqual(nonInt.status, 0, nonInt.stdout + nonInt.stderr);
			ok(!existsSync(join(nonIntHome, ".bashrc")), "non-interactive leaves ~/.bashrc untouched");

			const nonIntOptIn = spawnSync(
				"sh",
				[
					SCRIPT,
					"--no-gui",
					"--modify-path",
					"--install-dir",
					join(nonIntHome, "install"),
					"--bin-dir",
					nonIntBin,
					"--version",
					"0.9.0",
				],
				{
					cwd: root,
					env: baseEnv(nonIntHome, { SHELL: "/bin/bash" }),
					input: "",
					encoding: "utf8",
				},
			);
			strictEqual(nonIntOptIn.status, 0, nonIntOptIn.stdout + nonIntOptIn.stderr);
			strictEqual(
				readFileSync(join(nonIntHome, ".bashrc"), "utf8"),
				`\n# added by pancode install.sh\nexport PATH="${nonIntBin}:$PATH"\n`,
			);

			// Interactive installs append the marked PATH block across zsh (with ZDOTDIR), bash, fish, and profile.
			const shells: Array<{
				name: string;
				shell: string;
				extraEnv: (home: string) => Record<string, string>;
				rc: (home: string) => string;
				line: (bin: string) => string;
			}> = [
				{
					name: "zsh-zdotdir",
					shell: "/bin/zsh",
					extraEnv: (home) => ({ ZDOTDIR: join(home, "zdot") }),
					rc: (home) => join(home, "zdot", ".zshrc"),
					line: (bin) => `export PATH="${bin}:$PATH"`,
				},
				{
					name: "bash",
					shell: "/bin/bash",
					extraEnv: () => ({}),
					rc: (home) => join(home, ".bashrc"),
					line: (bin) => `export PATH="${bin}:$PATH"`,
				},
				{
					name: "fish",
					shell: "/usr/bin/fish",
					extraEnv: (home) => ({ XDG_CONFIG_HOME: join(home, "xdg-cfg") }),
					rc: (home) => join(home, "xdg-cfg", "fish", "config.fish"),
					line: (bin) => `fish_add_path "${bin}"`,
				},
				{
					name: "profile",
					shell: "/bin/sh",
					extraEnv: () => ({}),
					rc: (home) => join(home, ".profile"),
					line: (bin) => `export PATH="${bin}:$PATH"`,
				},
			];
			for (const entry of shells) {
				const home = join(root, `int-${entry.name}`);
				const bin = join(home, "bin");
				mkdirSync(home);
				const res = await runInteractive(
					["--no-gui", "--install-dir", join(home, "install"), "--bin-dir", bin, "--version", "0.9.0"],
					baseEnv(home, { SHELL: entry.shell, ...entry.extraEnv(home) }),
					root,
				);
				strictEqual(res.code, 0, `${entry.name}:\n${res.output}`);
				strictEqual(
					readFileSync(entry.rc(home), "utf8"),
					`\n# added by pancode install.sh\n${entry.line(bin)}\n`,
					entry.name,
				);
			}

			// Opt-outs on interactive installs: --no-modify-path and PANCODE_MODIFY_PATH=0.
			for (const [label, extraArgs, extraEnv] of [
				["flag", ["--no-modify-path"], {}],
				["env", [], { PANCODE_MODIFY_PATH: "0" }],
			] as const) {
				const home = join(root, `optout-${label}`);
				const bin = join(home, "bin");
				mkdirSync(home);
				const res = await runInteractive(
					["--no-gui", ...extraArgs, "--install-dir", join(home, "install"), "--bin-dir", bin, "--version", "0.9.0"],
					baseEnv(home, { SHELL: "/bin/zsh", ...extraEnv }),
					root,
				);
				strictEqual(res.code, 0, `${label}:\n${res.output}`);
				ok(!existsSync(join(home, ".zshrc")), `${label} must leave ~/.zshrc untouched`);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("asks once on an interactive desktop session (graphical default, terminal, or later) and stays non-interactive on headless, SSH, CI and --yes", {
		skip: process.platform !== "linux" || !existsSync(NPM_SEMVER),
	}, async () => {
		const root = mkdtempSync(join(tmpdir(), "pancode-install-ending-"));
		try {
			const mirror = join(root, "mirror");
			writeRelease(root, mirror, "0.9.0");
			const runCase = async (name: string, extraArgs: string[], extraEnv: Record<string, string>, answer?: string) => {
				const home = join(root, name);
				const installRoot = join(home, "install");
				const bin = join(home, "bin");
				const guiLog = join(home, "gui.log");
				const termLog = join(home, "term.log");
				mkdirSync(home);
				let answered = false;
				const res = await runInteractive(
					["--install-dir", installRoot, "--bin-dir", bin, "--version", "0.9.0", ...extraArgs],
					{
						HOME: home,
						PATH: "/usr/bin:/bin",
						LANG: "C",
						SHELL: "/bin/bash",
						TMPDIR: root,
						PANCODE_RELEASE_MIRROR: `file://${mirror}`,
						PANCODE_TARGET: TARGET,
						GUI_STUB: "install-ok",
						GUI_LOG: guiLog,
						TERM_LOG: termLog,
						CHECK_LOCK: join(installRoot, ".install-lock"),
						...extraEnv,
					},
					root,
					answer === undefined
						? undefined
						: (chunk, write) => {
								if (!answered && chunk.includes("Choice [1]:")) {
									answered = true;
									write(`${answer}\n`);
								}
							},
				);
				return {
					...res,
					guiCalls: existsSync(guiLog) ? readFileSync(guiLog, "utf8").trim().split("\n").filter(Boolean) : [],
					termCalls: existsSync(termLog) ? readFileSync(termLog, "utf8").trim().split("\n").filter(Boolean) : [],
				};
			};

			// Default answer (Enter) tells where the app lives and opens through gui background open.
			const graphical = await runCase("graphical", [], { DISPLAY: ":0" }, "");
			strictEqual(graphical.code, 0, graphical.output);
			ok(!graphical.output.includes("desktop app installed"), graphical.output);
			match(graphical.output, /background service ready; open PanCode from your app launcher/u);
			match(graphical.output, /How would you like to start PanCode\?/u);
			match(graphical.output, /open PanCode any time from your app launcher/u);
			ok(graphical.guiCalls.includes("gui background install --json"), String(graphical.guiCalls));
			ok(graphical.guiCalls.includes("gui background open"), String(graphical.guiCalls));
			strictEqual(graphical.termCalls.length, 0);

			// WSL desktop names the Windows Start Menu only when Windows launcher setup succeeded.
			const wsl = await runCase("wsl", [], { WSL_DISTRO_NAME: "Ubuntu", GUI_WINDOWS: "1" }, "1");
			strictEqual(wsl.code, 0, wsl.output);
			ok(!wsl.output.includes("desktop app installed"), wsl.output);
			match(wsl.output, /Windows Start Menu/u);
			ok(wsl.guiCalls.includes("gui background open"), String(wsl.guiCalls));

			const wslNoWin = await runCase("wsl-no-win", [], { WSL_DISTRO_NAME: "Ubuntu" }, "1");
			strictEqual(wslNoWin.code, 0, wslNoWin.output);
			ok(!wslNoWin.output.includes("Windows Start Menu"), wslNoWin.output);
			match(wslNoWin.output, /open PanCode any time from your app launcher/u);

			// Terminal answer starts pancode after releasing the install lock.
			const terminal = await runCase("terminal", [], { WAYLAND_DISPLAY: "wayland-0" }, "2");
			strictEqual(terminal.code, 0, terminal.output);
			ok(!terminal.guiCalls.includes("gui background open"), String(terminal.guiCalls));
			strictEqual(terminal.termCalls.join("\n"), "terminal:locked=false");

			// Later answer prints the one command and launches nothing.
			const later = await runCase("later", [], { DISPLAY: ":0" }, "3");
			strictEqual(later.code, 0, later.output);
			match(later.output, /Run: pancode/u);
			ok(!later.guiCalls.includes("gui background open"), String(later.guiCalls));
			strictEqual(later.termCalls.length, 0);

			// Headless, SSH, CI and --yes print the next step only and never prompt or open.
			for (const [label, extraArgs, extraEnv] of [
				["headless", [], {}],
				["ssh", [], { DISPLAY: ":0", SSH_TTY: "/dev/pts/0" }],
				["ci", [], { DISPLAY: ":0", CI: "1" }],
				["yes", ["--yes"], { DISPLAY: ":0" }],
			] as const) {
				const res = await runCase(label, [...extraArgs], { ...extraEnv });
				strictEqual(res.code, 0, `${label}:\n${res.output}`);
				ok(!res.output.includes("How would you like to start PanCode?"), `${label} must not prompt:\n${res.output}`);
				match(res.output, /Next: +cd <your project> && pancode/u, label);
				ok(!res.guiCalls.includes("gui background open"), `${label} must not open GUI`);
				strictEqual(res.termCalls.length, 0, `${label} must not start terminal`);
			}

			// A foreign background service is never treated as ready for this installation.
			const foreignBg = join(root, "foreign-bg");
			mkdirSync(foreignBg);
			writeFileSync(join(foreignBg, "server.json"), JSON.stringify({ packageRoot: join(root, "other", "pkg") }));
			const foreign = await runCase("foreign", [], { DISPLAY: ":0", GUI_STUB: "", GUI_BG_DIR: foreignBg });
			strictEqual(foreign.code, 0, foreign.output);
			match(foreign.output, /gui background install --handover/u);
			ok(!foreign.output.includes("How would you like to start PanCode?"), foreign.output);
			ok(!foreign.guiCalls.includes("gui background open"), String(foreign.guiCalls));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
