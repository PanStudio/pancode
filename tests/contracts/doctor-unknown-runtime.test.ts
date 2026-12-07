// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { collectDoctorFindings } from "../../src/cli/doctor.js";
import { installationFindings } from "../../src/cli/doctor-installation.js";
import { runPancodeRun } from "../../src/cli/run.js";
import { readSettings } from "../../src/core/config.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import { probeTerminalBackground, probeTerminalHost } from "../../src/core/terminal-background.js";
import {
	hostInterfaceValues,
	outerTerminalHandover,
	reportRefreshRate,
	reportTerminalVersion,
	terminalHost,
	terminalRefreshMilliHertz,
} from "../../src/core/terminal-host.js";
import { resetXdgCache, resolvePancodeDirs } from "../../src/core/xdg.js";
import { runDoctorModelChecks } from "../../src/domains/install/doctor/connections.js";
import { runDoctorHarnessChecks } from "../../src/domains/install/doctor/harness.js";
import { runDoctor, withDoctorCommand } from "../../src/domains/install/doctor.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

test("doctor proposes the provider catalog model and changes it only after confirmation", async (t) => {
	const home = await isolatePancodeEnv("pancode-doctor-model-repair-");
	t.after(() => home.restore());
	mkdirSync(join(home.dir, "config"), { recursive: true });
	const file = join(home.dir, "config", "settings.yaml");
	const original =
		"version: 2\nconnections:\n  - { id: anthropic, runtime: anthropic }\ncontext:\n  memory:\n    connection: anthropic\n    model: claude-haiku-4.5 # keep the note\n";
	writeFileSync(file, original);
	const before = await runDoctorModelChecks({ fix: true, confirm: async () => false });
	match(
		before.find((row) => row.name === "model anthropic")?.detail ?? "",
		/Proposed memory.model: 'claude-haiku-4.5' -> 'claude-haiku-4-5'/,
	);
	strictEqual(readFileSync(file, "utf8"), original);
	let asked = 0;
	const after = await runDoctorModelChecks({
		fix: true,
		confirm: async () => {
			asked++;
			return true;
		},
	});
	strictEqual(asked, 1);
	strictEqual(readSettings().context.memory.model, "claude-haiku-4-5");
	match(readFileSync(file, "utf8"), /# keep the note/);
	strictEqual(after.find((row) => row.name === "model anthropic")?.level, undefined);
});

test("win32 doctor skips live WSL GUI launcher dirs and names only the native orphans", async (t) => {
	const home = await isolatePancodeEnv("pancode-doctor-win-gui-");
	t.after(() => home.restore());
	const profile = join(home.dir, "profile");
	mkdirSync(profile);
	process.env.HOME = profile;
	process.env.USERPROFILE = profile;
	process.env.APPDATA = join(profile, "AppData", "Roaming");
	resetXdgCache();

	const wsl = "0123456789abcdef";
	const native = "fedcba9876543210";
	let scenario = 0;
	const guiRoot = () => {
		const local = join(profile, `local-${scenario++}`);
		process.env.LOCALAPPDATA = local;
		return join(local, "pancode", "gui");
	};
	const writeEntry = (dir: string, files: Record<string, string>) => {
		mkdirSync(dir, { recursive: true });
		for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
	};
	const wslFiles = (entry: string) => ({ "app-id": `dev.pancode.PanCode.${entry}\n`, "open.ps1": "# open\n" });
	const orphanDetails = async (platform: NodeJS.Platform = "win32") => {
		const original = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
		let pending: ReturnType<typeof installationFindings>;
		try {
			pending = installationFindings(false);
		} finally {
			if (original) Object.defineProperty(process, "platform", original);
		}
		return (await pending).filter((row) => row.name === "GUI orphan").map((row) => row.detail);
	};

	// (1) A live WSL launcher dir is not an orphan.
	let gui = guiRoot();
	writeEntry(join(gui, wsl), wslFiles(wsl));
	strictEqual((await orphanDetails()).length, 0);

	// (2) A native Windows entry with no background setup warns and is named.
	gui = guiRoot();
	writeEntry(join(gui, native), { "pancode-1.ico": "ico" });
	let details = await orphanDetails();
	strictEqual(details.length, 1);
	ok(details[0]?.includes(`${gui} (${native})`), details[0]);

	// (3) Alongside a live WSL dir, only the native orphan is named.
	gui = guiRoot();
	writeEntry(join(gui, wsl), wslFiles(wsl));
	writeEntry(join(gui, native), { "pancode-1.ico": "ico" });
	details = await orphanDetails();
	strictEqual(details.length, 1);
	ok(details[0]?.includes(`(${native})`), details[0]);
	ok(!details[0]?.includes(wsl), details[0]);

	// (4) Entries that only resemble a WSL launcher still warn by name.
	const lookalikes: Array<[string, (dir: string, entry: string) => void]> = [
		[
			"symlinked dir",
			(dir, entry) => {
				const target = join(profile, `target-${scenario}`);
				writeEntry(target, wslFiles(entry));
				mkdirSync(dirname(dir), { recursive: true });
				symlinkSync(target, dir, "dir");
			},
		],
		["mismatched app-id", (dir) => writeEntry(dir, wslFiles(native))],
		["missing open.ps1", (dir, entry) => writeEntry(dir, { "app-id": `dev.pancode.PanCode.${entry}\n` })],
		[
			"oversized app-id",
			(dir, entry) => writeEntry(dir, { ...wslFiles(entry), "app-id": `dev.pancode.PanCode.${entry}${" ".repeat(300)}` }),
		],
		[
			"symlinked app-id",
			(dir, entry) => {
				writeEntry(dir, { "open.ps1": "# open\n", "real-app-id": `dev.pancode.PanCode.${entry}\n` });
				symlinkSync(join(dir, "real-app-id"), join(dir, "app-id"));
			},
		],
	];
	for (const [label, build] of lookalikes) {
		gui = guiRoot();
		writeEntry(join(gui, native), wslFiles(native));
		build(join(gui, wsl), wsl);
		details = await orphanDetails();
		strictEqual(details.length, 1, label);
		ok(details[0]?.includes(`(${wsl})`), `${label}: ${details[0]}`);
	}

	// (5) Linux systemd default.target.wants entries are symlinks: follow them to check a live sibling unit, and warn once its owner disappears.
	const prevXdgConfig = process.env.XDG_CONFIG_HOME;
	const prevXdgData = process.env.XDG_DATA_HOME;
	const xdgConfigHome = join(profile, ".config");
	const xdgDataHome = join(profile, ".local", "share");
	process.env.XDG_CONFIG_HOME = xdgConfigHome;
	process.env.XDG_DATA_HOME = xdgDataHome;
	const siblingBg = join(profile, "sibling-bg");
	const wantsDir = join(xdgConfigHome, "systemd", "user", "default.target.wants");
	const siblingUnitTarget = join(profile, "sibling-unit.service");
	const siblingUnitName = "pancode-gui-0123456789ab.service";
	const wantsLink = join(wantsDir, siblingUnitName);
	try {
		mkdirSync(siblingBg, { recursive: true });
		mkdirSync(wantsDir, { recursive: true });
		writeFileSync(join(siblingBg, "owner.json"), "{}");
		writeFileSync(
			siblingUnitTarget,
			`[Service]\nExecStart="/usr/bin/node" "/app/server.js" "background" "start" "--persistent" "${join(siblingBg, "server.json")}"\n`,
		);
		symlinkSync(siblingUnitTarget, wantsLink);
		strictEqual(
			(await orphanDetails("linux")).length,
			0,
			"live sibling unit linked in default.target.wants must not warn",
		);

		rmSync(join(siblingBg, "owner.json"));
		const linuxOrphans = await orphanDetails("linux");
		strictEqual(linuxOrphans.length, 1);
		ok(linuxOrphans[0]?.includes(wantsLink), linuxOrphans[0]);
	} finally {
		rmSync(wantsLink, { force: true });
		if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = prevXdgConfig;
		if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
		else process.env.XDG_DATA_HOME = prevXdgData;
	}
});

// `run --read-only` enters read-only mode for the rest of this process, so it runs last.
test("run --agent with an API key refuses a target on an unregistered runtime", async (t) => {
	const home = await isolatePancodeEnv("pancode-unregistered-runtime-run-");
	const original = process.cwd();
	const cwd = join(home.dir, "workspace");
	mkdirSync(join(home.dir, "config"), { recursive: true });
	mkdirSync(cwd);
	writeFileSync(
		join(home.dir, "config", "settings.yaml"),
		"version: 2\nconnections:\n  - { id: box, runtime: no-such-runtime, defaultModel: llama3 }\n",
	);
	let stderr = "";
	t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderr += String(chunk);
		return true;
	});
	process.chdir(cwd);
	try {
		const run = (connection: string) =>
			runPancodeRun(["--agent", "coder", "--read-only", "--connection", connection, "audit"], {
				apiKey: "fixture-key",
				noContextFiles: true,
			});
		strictEqual(await run("box"), 1);
		match(stderr, /cannot use connection 'box': runtime 'no-such-runtime' is not registered/u);
		stderr = "";
		strictEqual(await run("nosuch"), 2);
		match(stderr, /connection 'nosuch' not found/u);
	} finally {
		process.chdir(original);
		home.restore();
	}
});

test("a session with no prompt-cache verdict is information, not a warning that sends the operator to configure", async (t) => {
	const home = await isolatePancodeEnv("pancode-doctor-cache-");
	t.after(() => home.restore());
	const directory = telemetrySessionDirectory(resolvePancodeDirs().state, "s-quiet");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "journal.jsonl"), "");
	const row = runDoctor().find((finding) => finding.name === "cache telemetry");
	ok(row, "the cache telemetry row is reported");
	strictEqual(row.level, "info");
	ok(!withDoctorCommand(row).detail.includes("configure"), withDoctorCommand(row).detail);
});

test("doctor reports unmediated tool-call posture for claude-code and codex-cli including opt-out", async (t) => {
	const home = await isolatePancodeEnv("pancode-doctor-unmediated-");
	t.after(() => home.restore());
	mkdirSync(join(home.dir, "config"), { recursive: true });
	writeFileSync(
		join(home.dir, "config", "settings.yaml"),
		[
			"version: 2",
			"connections:",
			"  - { id: cc, runtime: claude-code, defaultModel: sonnet }",
			"  - { id: cx, runtime: codex-cli, defaultModel: codex-cli-default, trustedUnmediated: false }",
		].join("\n"),
	);
	const rows = await runDoctorModelChecks();
	const cc = rows.find((row) => row.name === "connection cc");
	const cx = rows.find((row) => row.name === "connection cx");
	ok(cc && cx, "doctor reports both unmediated connections");
	match(cc.detail, /PanCode does not gate this CLI's tool calls; write workers are trusted by default/u);
	match(
		cx.detail,
		/PanCode does not gate this CLI's tool calls; write workers are disabled \(trustedUnmediated: false\)/u,
	);
});

test("an untrusted project settings file sends the operator to trust review, not to agents validate", async (t) => {
	const home = await isolatePancodeEnv("pancode-doctor-untrusted-");
	t.after(() => home.restore());
	const workspace = join(home.dir, "repo");
	mkdirSync(join(workspace, ".git"), { recursive: true });
	mkdirSync(join(workspace, ".pancode"), { recursive: true });
	writeFileSync(join(workspace, ".pancode", "settings.local.yaml"), "chat:\n  model: m\n");
	const row = runDoctorHarnessChecks(workspace).find((finding) => finding.name.startsWith("harness .pancode"));
	ok(row, "the untrusted file is reported");
	const detail = withDoctorCommand(row).detail;
	match(detail, /Review with pancode config trust settings\.?$/u);
	ok(!detail.includes("next:"), detail);
});

test("doctor reports Start Menu launcher target and PanTerm source, and warns when recorded target is missing", async (t) => {
	const home = await isolatePancodeEnv("pancode-doctor-start-menu-");
	t.after(() => home.restore());
	const local = join(home.dir, "Local");
	const contractPanterm = join(local, "PanCode", "PanTerm", "panterm.exe");
	mkdirSync(dirname(contractPanterm), { recursive: true });
	writeFileSync(contractPanterm, "pe-contract");
	process.env.LOCALAPPDATA = local;
	const appDir = join(local, "pancode", "gui", "0123456789abcdef");
	mkdirSync(join(appDir, "panterm"), { recursive: true });
	writeFileSync(
		join(appDir, "panterm", "config.toml"),
		'[shell]\nprogram = "wsl.exe"\nargs = ["-d", "Ubuntu-24.04", "-u", "dev", "--cd", "~", "--exec", "env", "TERM_PROGRAM=PanTerm", "/home/dev/.local/bin/pancode"]\n',
	);
	const bgDir = join(resolvePancodeDirs().state, "gui", "background");
	mkdirSync(bgDir, { recursive: true });
	writeFileSync(
		join(bgDir, "windows.json"),
		JSON.stringify({
			v: 1,
			owner: "pancode-gui-windows",
			mode: "win32",
			launch: "0".repeat(64),
			files: [],
			menuPath: join(home.dir, "Programs", "PanCode.lnk"),
			target: contractPanterm,
			menuArgs: `--config-dir ${join(appDir, "panterm")}`,
			appDirectory: appDir,
		}),
	);
	const findRow = async () => {
		const original = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		let pending: ReturnType<typeof installationFindings>;
		try {
			pending = installationFindings(false);
		} finally {
			if (original) Object.defineProperty(process, "platform", original);
		}
		return (await pending).find((row) => row.name === "Start Menu launcher");
	};

	const present = await findRow();
	ok(present, "doctor reports Start Menu launcher row");
	strictEqual(present.level, "info");
	match(present.detail, /WSL2 \(Ubuntu-24\.04\)/u);
	match(present.detail, /embedded terminal: contract/u);
	ok(!/panterm|herdr|\brio\b/iu.test(present.detail), present.detail);

	rmSync(contractPanterm);
	const missing = await findRow();
	ok(missing, "doctor warns when recorded Start Menu target is gone");
	strictEqual(missing.level, "warn");
	match(missing.detail, /recorded target \(WSL2 \(Ubuntu-24\.04\)\) no longer exists/u);
	ok(!/panterm|herdr|\brio\b/iu.test(missing.detail), missing.detail);

	// Item E: WSL manifest derives a non-/mnt mount root from appLocalDirectory and reports owner from menu-owner.json.
	const customMount = join(home.dir, "custom-mnt");
	const wslLocalWin = "C:\\Users\\dev\\AppData\\Local";
	const wslAppWin = `${wslLocalWin}\\pancode\\gui\\fedcba9876543210`;
	const wslAppLocal = join(customMount, "c", "Users", "dev", "AppData", "Local", "pancode", "gui", "fedcba9876543210");
	const wslPanterm = join(customMount, "c", "Users", "dev", "AppData", "Local", "PanCode", "PanTerm", "panterm.exe");
	const wslConhost = join(customMount, "c", "Windows", "System32", "conhost.exe");
	const wslMenu = join(customMount, "c", "Users", "dev", "Programs", "PanCode.lnk");
	mkdirSync(join(wslAppLocal, "panterm"), { recursive: true });
	mkdirSync(dirname(wslPanterm), { recursive: true });
	mkdirSync(dirname(wslConhost), { recursive: true });
	mkdirSync(dirname(wslMenu), { recursive: true });
	writeFileSync(wslPanterm, "pe-contract");
	writeFileSync(wslConhost, "conhost-exe");
	writeFileSync(join(wslAppLocal, "launch.ps1"), "# launcher\n");
	const identityBytes = Buffer.from("// identity\n");
	const jumpListPayloadBytes = Buffer.from(
		`${JSON.stringify(
			{
				v: 1,
				owner: "pancode-gui-windows",
				appId: "dev.pancode.PanCode",
				tasks: [
					{ title: "New PanCode window", target: "conhost.exe", args: "-NewWindow", description: "New", icon: "a.ico" },
					{ title: "Open a folder\u2026", target: "conhost.exe", args: "-PickFolder", description: "Pick", icon: "a.ico" },
				],
				recent: [
					{
						title: "proj-a",
						target: "conhost.exe",
						args: "-Directory /home/dev/proj-a",
						description: "/home/dev/proj-a",
						icon: "a.ico",
					},
					{
						title: "proj-b",
						target: "conhost.exe",
						args: "-Directory /home/dev/proj-b",
						description: "/home/dev/proj-b",
						icon: "a.ico",
					},
				],
			},
			null,
			2,
		)}\n`,
	);
	writeFileSync(join(wslAppLocal, "identity.cs"), identityBytes);
	writeFileSync(join(wslAppLocal, "jump-list.json"), jumpListPayloadBytes);
	writeFileSync(
		join(wslAppLocal, "panterm", "config.toml"),
		'[shell]\nprogram = "wsl.exe"\nargs = ["-d", "Debian", "-u", "dev", "--cd", "~", "--exec", "env", "TERM_PROGRAM=PanTerm", "/home/dev/.local/bin/pancode"]\n',
	);
	const wslMenuBytes = Buffer.from("wsl-menu-lnk");
	writeFileSync(wslMenu, wslMenuBytes);
	const { createHash } = await import("node:crypto");
	const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
	writeFileSync(
		join(dirname(wslAppLocal), "menu-owner.json"),
		JSON.stringify({
			v: 1,
			owner: "pancode-gui-windows",
			id: "fedcba9876543210",
			mode: "wsl",
			menuSha256: sha(wslMenuBytes),
		}),
	);
	writeFileSync(
		join(bgDir, "windows.json"),
		JSON.stringify({
			v: 1,
			owner: "pancode-gui-windows",
			mode: "wsl",
			distro: "Debian",
			launch: "0".repeat(64),
			files: [
				{ path: join(wslAppLocal, "identity.cs"), sha256: sha(identityBytes) },
				{ path: join(wslAppLocal, "jump-list.json"), sha256: sha(jumpListPayloadBytes) },
			],
			menuPath: wslMenu,
			pinFolder: "",
			target: "C:\\Windows\\System32\\conhost.exe",
			menuArgs: `--headless "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${wslAppWin}\\launch.ps1"`,
			appDirectory: wslAppWin,
			appLocalDirectory: wslAppLocal,
			appId: "dev.pancode.PanCode.fedcba9876543210",
			folders: ["C:\\Users\\dev\\Programs", "C:\\Users\\dev\\Startup", wslLocalWin, ""],
			jumpList: {
				appId: "dev.pancode.PanCode",
				file: join(wslAppLocal, "jump-list.json"),
				taskCount: 2,
				recentCount: 2,
			},
		}),
	);
	const findLinuxRow = async () => (await installationFindings(false)).find((row) => row.name === "Start Menu launcher");
	const wslRow = await findLinuxRow();
	ok(wslRow, "doctor reports WSL Start Menu launcher using derived custom mount root");
	strictEqual(wslRow.level, "info");
	match(wslRow.detail, /WSL2 \(Debian\)/u);
	match(wslRow.detail, /owner: WSL/u);
	match(wslRow.detail, /embedded terminal: contract/u);
	match(wslRow.detail, /jump list: 2 tasks, 2 recent/u);
	ok(!/panterm|herdr|\brio\b/iu.test(wslRow.detail), wslRow.detail);

	// Tampered jump-list.json (hash mismatch) warns instead of trusting filenames.
	writeFileSync(join(wslAppLocal, "jump-list.json"), `${jumpListPayloadBytes.toString("utf8")}// tampered\n`);
	const tamperedJumpRow = await findLinuxRow();
	ok(tamperedJumpRow);
	strictEqual(tamperedJumpRow.level, "warn");
	match(tamperedJumpRow.detail, /do not match their recorded hash/u);
	ok(!/panterm|herdr|\brio\b/iu.test(tamperedJumpRow.detail), tamperedJumpRow.detail);

	// Missing jump-list.json flags incomplete launcher files and advises doctor --fix.
	rmSync(join(wslAppLocal, "jump-list.json"));
	const missingJumpRow = await findLinuxRow();
	ok(missingJumpRow);
	strictEqual(missingJumpRow.level, "warn");
	match(missingJumpRow.detail, /launcher files .* are incomplete/u);
	match(missingJumpRow.detail, /pancode doctor --fix/u);
	ok(!/panterm|herdr|\brio\b/iu.test(missingJumpRow.detail), missingJumpRow.detail);
	writeFileSync(join(wslAppLocal, "jump-list.json"), jumpListPayloadBytes);

	// When a sibling launcher owns PanCode.lnk, doctor names that owner clearly.
	writeFileSync(
		join(dirname(wslAppLocal), "menu-owner.json"),
		JSON.stringify({
			v: 1,
			owner: "pancode-gui-windows",
			id: "0011223344556677",
			mode: "win32",
			menuSha256: createHash("sha256").update(wslMenuBytes).digest("hex"),
		}),
	);
	const siblingRow = await findLinuxRow();
	ok(siblingRow);
	match(siblingRow.detail, /owner: native Windows \(other launcher\)/u);
	ok(!/panterm|herdr|\brio\b/iu.test(siblingRow.detail), siblingRow.detail);

	// Missing panterm/config.toml flags incomplete launcher files and advises doctor --fix.
	rmSync(join(wslAppLocal, "panterm", "config.toml"));
	const incompleteRow = await findLinuxRow();
	ok(incompleteRow);
	strictEqual(incompleteRow.level, "warn");
	match(incompleteRow.detail, /launcher files .* are incomplete/u);
	match(incompleteRow.detail, /pancode doctor --fix/u);
	ok(!/panterm|herdr|\brio\b/iu.test(incompleteRow.detail), incompleteRow.detail);

	// Non-regular (symlink, FIFO) or oversized windows.json must never block or crash doctor.
	const manifestFile = join(bgDir, "windows.json");
	const decoyManifest = join(home.dir, "decoy-windows.json");
	writeFileSync(decoyManifest, readFileSync(manifestFile));
	rmSync(manifestFile);
	symlinkSync(decoyManifest, manifestFile);
	strictEqual(await findLinuxRow(), undefined, "symlinked windows.json is ignored by doctor");
	rmSync(manifestFile);
	writeFileSync(manifestFile, Buffer.alloc(1_048_577, 0x20));
	strictEqual(await findLinuxRow(), undefined, "oversized windows.json is ignored by doctor");
	if (process.platform !== "win32") {
		const { spawnSync } = await import("node:child_process");
		rmSync(manifestFile);
		const fifo = spawnSync("mkfifo", [manifestFile]);
		if (fifo.status === 0) {
			strictEqual(await findLinuxRow(), undefined, "FIFO windows.json does not block doctor");
		}
	}
});

test("terminal host probe discovers PanTerm via XTVERSION with forced theme, probes refresh rate, hands over across panes, and doctor renders user-clean terminal row", async (t) => {
	const home = await isolatePancodeEnv("pancode-terminal-host-slice2-");
	const savedEnv = {
		HERDR_ENV: process.env.HERDR_ENV,
		TERM_PROGRAM: process.env.TERM_PROGRAM,
		PANCODE_OUTER_TERMINAL: process.env.PANCODE_OUTER_TERMINAL,
		PANCODE_OUTER_REFRESH_MHZ: process.env.PANCODE_OUTER_REFRESH_MHZ,
	};
	t.after(() => {
		reportTerminalVersion("");
		reportRefreshRate(0);
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		home.restore();
	});

	reportTerminalVersion("");
	reportRefreshRate(0);

	const makeTty = (onWrite: (text: string, stdin: PassThrough) => void) => {
		const stdin = new PassThrough() as PassThrough & {
			isTTY: boolean;
			isRaw: boolean;
			setRawMode: (flag: boolean) => void;
		};
		stdin.isTTY = true;
		stdin.isRaw = false;
		const writes: string[] = [];
		stdin.setRawMode = (flag: boolean) => {
			stdin.isRaw = flag;
		};
		const stdout = {
			isTTY: true,
			write(chunk: string | Buffer) {
				const text = typeof chunk === "string" ? chunk : chunk.toString("latin1");
				writes.push(text);
				queueMicrotask(() => onWrite(text, stdin));
				return true;
			},
		} as unknown as NodeJS.WriteStream;
		return { stdin: stdin as unknown as NodeJS.ReadStream, rawStdin: stdin, stdout, writes };
	};

	// 1. Even with PANCODE_THEME forced, probeTerminalBackground skips OSC 11, probes XTVERSION+DA1,
	//    recognizes PanTerm across wsl.exe/SSH without TERM_PROGRAM, probes CSI ? 7701 -> 120000 mHz,
	//    restores raw mode + disables 7701, and preserves typed bytes on stdin.
	const tty1 = makeTty((text, stdin) => {
		if (text === "\u001b[>0q\u001b[c") {
			stdin.write("\u001bP>|PanTerm 0.5.32-1\u001b\\typed\u001b[?62;4c");
		} else if (text === "\u001b[?7701h\u001b[c") {
			stdin.write("\u001b[?7701;120000n\u001b[?62;4c");
		}
	});
	await probeTerminalBackground({
		stdin: tty1.stdin,
		stdout: tty1.stdout,
		env: { PANCODE_THEME: "dark" },
		timeoutMs: 100,
	});
	deepStrictEqual(tty1.writes, ["\u001b[>0q\u001b[c", "\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
	strictEqual(tty1.rawStdin.isRaw, false);
	strictEqual((tty1.rawStdin.read() as Buffer | null)?.toString("latin1"), "typed");
	strictEqual(terminalHost({}).panterm, "XTVERSION PanTerm 0.5.32-1");
	strictEqual(terminalRefreshMilliHertz({}), 120_000);

	// 2. outerTerminalHandover passes both PANCODE_OUTER_TERMINAL and PANCODE_OUTER_REFRESH_MHZ into managed panes.
	const handover = outerTerminalHandover({});
	deepStrictEqual(handover, { PANCODE_OUTER_TERMINAL: "PanTerm", PANCODE_OUTER_REFRESH_MHZ: "120000" });
	const paneEnv = { HERDR_ENV: "1", TERM_PROGRAM: "herdr", ...handover };
	strictEqual(terminalHost(paneEnv).herdr, "HERDR_ENV");
	strictEqual(terminalHost(paneEnv).panterm, "PANCODE_OUTER_TERMINAL=PanTerm");
	strictEqual(terminalRefreshMilliHertz(paneEnv), 120_000);
	deepStrictEqual(
		hostInterfaceValues(() => false, paneEnv),
		{ "interface.mode": "fullscreen", "interface.frameRate": 120 },
	);
	deepStrictEqual(
		hostInterfaceValues((path) => path === "interface.frameRate", paneEnv),
		{ "interface.mode": "fullscreen" },
	);
	strictEqual(terminalRefreshMilliHertz({ ...paneEnv, PANCODE_OUTER_REFRESH_MHZ: "0" }), null);
	strictEqual(terminalRefreshMilliHertz({ ...paneEnv, PANCODE_OUTER_REFRESH_MHZ: "invalid" }), null);

	// 3. probeTerminalHost is a no-op inside managed panes, and probes refresh directly when TERM_PROGRAM=PanTerm.
	const ttyPane = makeTty(() => {});
	await probeTerminalHost({ stdin: ttyPane.stdin, stdout: ttyPane.stdout, env: paneEnv, timeoutMs: 100 });
	deepStrictEqual(ttyPane.writes, []);

	reportTerminalVersion("");
	reportRefreshRate(0);
	const ttyDirect = makeTty((text, stdin) => {
		if (text === "\u001b[?7701h\u001b[c") stdin.write("\u001b[?7701;144000n\u001b[?62;4c");
	});
	await probeTerminalHost({
		stdin: ttyDirect.stdin,
		stdout: ttyDirect.stdout,
		env: { TERM_PROGRAM: "PanTerm" },
		timeoutMs: 100,
	});
	deepStrictEqual(ttyDirect.writes, ["\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
	strictEqual(terminalRefreshMilliHertz({ TERM_PROGRAM: "PanTerm" }), 144_000);

	// 4. Doctor terminal row reports monitor Hz and interface defaults cleanly without PanTerm/herdr/rio wording.
	process.env.HERDR_ENV = "1";
	process.env.TERM_PROGRAM = "herdr";
	process.env.PANCODE_OUTER_TERMINAL = "PanTerm";
	process.env.PANCODE_OUTER_REFRESH_MHZ = "120000";
	const paneFindings = await collectDoctorFindings({ workspaceRoot: home.dir });
	const paneRow = paneFindings.find((row) => row.name === "terminal");
	ok(paneRow, "doctor reports terminal row inside managed panes");
	strictEqual(paneRow.level, "info");
	match(paneRow.detail, /embedded terminal \(managed panes\)/u);
	match(paneRow.detail, /monitor 120 Hz/u);
	match(paneRow.detail, /interface\.mode=fullscreen \(terminal\)/u);
	match(paneRow.detail, /interface\.frameRate=120 fps \(terminal\)/u);
	ok(!/panterm|herdr|\brio\b/iu.test(paneRow.detail), paneRow.detail);

	delete process.env.HERDR_ENV;
	delete process.env.PANCODE_OUTER_TERMINAL;
	delete process.env.PANCODE_OUTER_REFRESH_MHZ;
	process.env.TERM_PROGRAM = "PanTerm";
	reportRefreshRate(120_000);
	const directFindings = await collectDoctorFindings({ workspaceRoot: home.dir });
	const directRow = directFindings.find((row) => row.name === "terminal");
	ok(directRow, "doctor reports terminal row directly in embedded terminal");
	match(directRow.detail, /^embedded terminal /u);
	match(directRow.detail, /monitor 120 Hz/u);
	match(directRow.detail, /interface\.mode=fullscreen \(terminal\)/u);
	match(directRow.detail, /interface\.frameRate=120 fps \(terminal\)/u);
	ok(!/panterm|herdr|\brio\b/iu.test(directRow.detail), directRow.detail);
});
