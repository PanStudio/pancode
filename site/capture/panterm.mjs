// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Runs PanCode inside the real Linux PanTerm window under Xvfb, drives input
// through PanTerm's control channel v2 (PANTERM_CONTROL), mirrors terminal text
// through a detached tmux mirror for wait/transcript/privacy checks, and
// captures real window screenshots with ImageMagick `import`.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Matches src/core/theme-token-hex.ts and src/lib/panterm/config.ts dark palette.
const PANCODE_DARK_THEME = `[colors]
background = "#0e1217"
foreground = "#e7edf3"
cursor = "#5dd3ff"
selection-background = "#233245"
black = "#171d24"
light-black = "#6d7d8f"
white = "#b8c5d3"
light-white = "#e7edf3"
red = "#f26b6b"
light-red = "#f26b6b"
green = "#42d392"
light-green = "#42d392"
yellow = "#f2b857"
light-yellow = "#f2b857"
blue = "#5dd3ff"
light-blue = "#5dd3ff"
magenta = "#39a8c9"
light-magenta = "#39a8c9"
cyan = "#5cc8e0"
light-cyan = "#8be0f5"
`;

const PANCODE_LIGHT_THEME = `[colors]
background = "#f7f5f0"
foreground = "#182026"
cursor = "#0077b6"
selection-background = "#d8e9f3"
black = "#182026"
light-black = "#5c6b7a"
white = "#4a5866"
light-white = "#182026"
red = "#c93b3b"
light-red = "#c93b3b"
green = "#178052"
light-green = "#178052"
yellow = "#9c6b12"
light-yellow = "#9c6b12"
blue = "#0077b6"
light-blue = "#0077b6"
magenta = "#166c86"
light-magenta = "#166c86"
cyan = "#0b7285"
light-cyan = "#0b7285"
`;

const KEY_SEQUENCES = {
	Enter: "\r",
	Tab: "\t",
	BTab: "\x1b[Z",
	Escape: "\x1b",
	Space: " ",
	BSpace: "\x7f",
	Up: "\x1b[A",
	Down: "\x1b[B",
	Right: "\x1b[C",
	Left: "\x1b[D",
	Home: "\x1b[H",
	End: "\x1b[F",
	PPage: "\x1b[5~",
	NPage: "\x1b[6~",
	"C-c": "\x03",
	"C-d": "\x04",
	"C-g": "\x07",
	"C-l": "\x0c",
	"C-u": "\x15",
	"M-1": "\x1b1",
	"M-2": "\x1b2",
	"M-3": "\x1b3",
	"M-4": "\x1b4",
	"M-5": "\x1b5",
	"M-h": "\x1bh",
	"M-w": "\x1bw",
	"M-k": "\x1bk",
	"M-x": "\x1bx",
};

export function resolvePantermBinary(scratch, override = process.env.PANCODE_PANTERM_DIR) {
	if (!override) {
		throw new Error(
			"PanTerm captures require --panterm-dir <dir|tarball|binary> or PANCODE_PANTERM_DIR pointing to the Linux PanTerm binary or release archive directory.",
		);
	}
	const target = resolve(override);
	if (!existsSync(target)) {
		throw new Error(`PanTerm path not found: ${target}`);
	}
	if (!target.endsWith(".tar.gz") && !readdirOrNull(target)) return target;
	const archive = target.endsWith(".tar.gz")
		? target
		: (readdirOrNull(target) ?? [])
				.filter((name) => /^panterm-.*-linux-x64\.tar\.gz$/.test(name))
				.sort()
				.map((name) => join(target, name))
				.at(-1);
	if (!archive || !existsSync(archive)) {
		throw new Error(`No Linux PanTerm tarball found in ${target}.`);
	}
	const unpackDir = join(scratch, "_panterm");
	const binary = join(unpackDir, "panterm", "panterm");
	if (!existsSync(binary)) {
		mkdirSync(unpackDir, { recursive: true });
		execFileSync("tar", ["-xzf", archive, "-C", unpackDir], { stdio: "inherit" });
	}
	return binary;
}

function readdirOrNull(path) {
	try {
		return readdirSync(path);
	} catch {
		return null;
	}
}

export function resolveX11LibDir(scratch, override = process.env.PANCODE_X11_LIB_DIR) {
	const ld = spawnSync("ldconfig", ["-p"], { encoding: "utf8" }).stdout ?? "";
	if (ld.includes("libxkbcommon-x11.so.0") && ld.includes("libxcb-xkb.so.1")) return null;
	const candidates = [
		...(override ? [resolve(override)] : []),
		join(scratch, "_x11-libs", "root", "usr", "lib", "x86_64-linux-gnu"),
	];
	for (const dir of candidates) {
		if (existsSync(join(dir, "libxkbcommon-x11.so.0")) && existsSync(join(dir, "libxcb-xkb.so.1"))) {
			return dir;
		}
	}
	const target = join(scratch, "_x11-libs");
	mkdirSync(target, { recursive: true });
	execFileSync("apt-get", ["download", "libxkbcommon-x11-0", "libxcb-xkb1"], { cwd: target, stdio: "pipe" });
	for (const file of readdirSync(target).filter((name) => name.endsWith(".deb"))) {
		execFileSync("dpkg-deb", ["-x", join(target, file), join(target, "root")], { stdio: "pipe" });
	}
	const libDir = join(target, "root", "usr", "lib", "x86_64-linux-gnu");
	for (const [link, real] of [
		["libxkbcommon-x11.so", "libxkbcommon-x11.so.0"],
		["libxcb-xkb.so", "libxcb-xkb.so.1"],
	]) {
		if (!existsSync(join(libDir, link))) {
			execFileSync("ln", ["-sf", real, join(libDir, link)]);
		}
	}
	return libDir;
}

function encodeControlFrame(fields) {
	const chunks = [Buffer.alloc(4)];
	let len = 0;
	for (const field of fields) {
		const buf = Buffer.from(String(field).replaceAll("\0", ""), "utf8");
		len += buf.byteLength + 1;
		chunks.push(buf, Buffer.from([0]));
	}
	chunks[0].writeUInt32LE(len, 0);
	return Buffer.concat(chunks, 4 + len);
}

export function pantermControl(sockPath, fields, timeoutMs = 5000) {
	return new Promise((resolveReply, rejectReply) => {
		const socket = createConnection({ path: sockPath });
		let buf = Buffer.alloc(0);
		let done = false;
		const timer = setTimeout(() => {
			if (done) return;
			done = true;
			socket.destroy();
			rejectReply(new Error(`PanTerm control timeout on ${fields[0]}`));
		}, timeoutMs);
		socket.on("error", (err) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			rejectReply(err);
		});
		socket.on("connect", () => {
			socket.write(encodeControlFrame(fields));
		});
		socket.on("data", (chunk) => {
			buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
			if (buf.length < 4) return;
			const len = buf.readUInt32LE(0);
			if (buf.length < 4 + len) return;
			done = true;
			clearTimeout(timer);
			socket.end();
			const payload = buf.subarray(4, 4 + len - 1).toString("utf8");
			resolveReply(payload.split("\0"));
		});
	});
}

function parseSurfaces(reply) {
	if (reply[0] !== "ok") return [];
	const surfaces = [];
	for (let i = 1; i + 8 < reply.length; i += 9) {
		surfaces.push({
			kind: reply[i],
			id: reply[i + 1],
			tab: reply[i + 2],
			focused: reply[i + 3] === "1",
			title: reply[i + 4],
			cwd: reply[i + 5],
			pid: reply[i + 6],
			exit: reply[i + 7],
			tag: reply[i + 8],
		});
	}
	return surfaces;
}

function findFreeDisplay() {
	for (let d = 91; d < 180; d++) {
		if (!existsSync(`/tmp/.X${d}-lock`) && !existsSync(`/tmp/.X11-unix/X${d}`)) return `:${d}`;
	}
	return `:99`;
}

export function keyToBytes(key) {
	if (key in KEY_SEQUENCES) return KEY_SEQUENCES[key];
	if (key.length === 1) return key;
	if (/^M-.$/u.test(key)) return `\x1b${key[2]}`;
	if (/^C-[a-z]$/i.test(key)) return String.fromCharCode(key[2].toLowerCase().charCodeAt(0) - 96);
	return key;
}

function decodeControlFields(payload) {
	if (payload.byteLength === 0 || payload[payload.byteLength - 1] !== 0) return null;
	return payload
		.subarray(0, payload.byteLength - 1)
		.toString("utf8")
		.split("\0");
}

function rewriteSandboxControlFrame(fields, tabLauncher) {
	const verb = fields[0];
	if (verb === "open-tab" && fields.length >= 5) {
		const [_, cwd, title, tag, nStr, ...rest] = fields;
		const n = Number.parseInt(nStr, 10) || 0;
		const envFields = rest.slice(0, n);
		const progArgs = rest.slice(n);
		// Rewrite sandbox /opt/pancode launches (or empty default shell) through the host bwrap tab launcher.
		const cliArgs = extractPancodeArgs(progArgs);
		return [
			"open-tab",
			"",
			title,
			tag,
			String(envFields.length),
			...envFields,
			tabLauncher,
			cwd || "/home/researcher",
			...cliArgs,
		];
	}
	if (verb === "open-pane" && fields.length >= 7) {
		const [_, target, dir, ratio, cwd, tag, nStr, ...rest] = fields;
		const n = Number.parseInt(nStr, 10) || 0;
		const envFields = rest.slice(0, n);
		const progArgs = rest.slice(n);
		const cliArgs = extractPancodeArgs(progArgs);
		return [
			"open-pane",
			target,
			dir,
			ratio,
			"",
			tag,
			String(envFields.length),
			...envFields,
			tabLauncher,
			cwd || "/home/researcher",
			...cliArgs,
		];
	}
	return fields;
}

function extractPancodeArgs(progArgs) {
	if (!progArgs.length) return [];
	// [node, .../dist/cli/index.js, ...cliArgs] or [pancode, ...cliArgs]
	if (progArgs.length >= 2 && progArgs[1].endsWith("/dist/cli/index.js")) return progArgs.slice(2);
	if (progArgs[0].endsWith("/pancode") || progArgs[0] === "pancode") return progArgs.slice(1);
	return progArgs.slice(1);
}

function startControlProxy(getRealSock, proxySock, tabLauncher) {
	if (existsSync(proxySock)) unlinkSync(proxySock);
	const server = createServer((client) => {
		const realSock = getRealSock();
		if (!realSock) {
			client.end();
			return;
		}
		const upstream = createConnection({ path: realSock });
		let buf = Buffer.alloc(0);
		client.on("data", (chunk) => {
			buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
			while (buf.length >= 4) {
				const len = buf.readUInt32LE(0);
				if (buf.length < 4 + len) return;
				const payload = buf.subarray(4, 4 + len);
				buf = buf.subarray(4 + len);
				const fields = decodeControlFields(payload);
				if (fields) {
					const rewritten = rewriteSandboxControlFrame(fields, tabLauncher);
					upstream.write(encodeControlFrame(rewritten));
				}
			}
		});
		upstream.on("data", (chunk) => {
			if (!client.destroyed) client.write(chunk);
		});
		const closeBoth = () => {
			if (!client.destroyed) client.end();
			if (!upstream.destroyed) upstream.end();
		};
		client.on("error", closeBoth);
		upstream.on("error", closeBoth);
		client.on("end", () => upstream.end());
		upstream.on("end", () => client.end());
	});
	return new Promise((resolveServer, rejectServer) => {
		server.once("error", rejectServer);
		server.listen(proxySock, () => resolveServer(server));
	});
}

export class PantermSession {
	constructor({ dir, scenario, pantermBin, x11LibDir, sandboxScript, tabLauncher, outDir }) {
		this.dir = dir;
		this.id = scenario.id;
		this.scenario = scenario;
		this.pantermBin = pantermBin;
		this.x11LibDir = x11LibDir;
		this.sandboxScript = sandboxScript;
		this.tabLauncher = tabLauncher ?? sandboxScript;
		this.outDir = outDir;
		this.cfgDir = join(dirname(dir), "_pt");
		this.sockPath = null;
		this.controlSockFile = join(this.dir, "control-sock.txt");
		this.proxySockPath = join(this.cfgDir, "p.sock");
		this.controlProxy = null;
		this.tapLog = join(dir, "panterm.raw");
		this.tapSize = join(dir, "winsize.txt");
		this.mirrorSocket = join(dir, "mirror.sock");
		this.chapters = [];
		this.shots = [];
		this.window = scenario.window ?? { width: 1360, height: 840, scale: 1.5 };
		this.display = findFreeDisplay();
		this.xvfb = null;
		this.pt = null;
		this.windowId = null;
		this.paneId = null;
		this.mirrorCols = 148;
		this.mirrorRows = 42;
	}

	async start() {
		rmSync(this.cfgDir, { recursive: true, force: true });
		mkdirSync(join(this.cfgDir, "themes"), { recursive: true });
		writeFileSync(join(this.cfgDir, "themes/pancode-dark.toml"), PANCODE_DARK_THEME);
		writeFileSync(join(this.cfgDir, "themes/pancode-light.toml"), PANCODE_LIGHT_THEME);
		writeFileSync(
			join(this.cfgDir, "window-state.toml"),
			`version = 1\nmaximized = false\nwidth = ${this.window.width}\nheight = ${this.window.height}\n`,
		);
		writeFileSync(this.tapLog, "");
		rmSync(this.controlSockFile, { force: true });

		// Shell launcher script that PanTerm runs for the initial pane (and any default tab/split).
		const tapScript = join(here, "pty-tap.py");
		const shellLauncher = join(this.dir, "panterm-shell.sh");
		writeFileSync(
			shellLauncher,
			[
				"#!/bin/sh",
				`if [ -n "$PANTERM_CONTROL" ]; then printf '%s\\n' "$PANTERM_CONTROL" > '${this.controlSockFile}.tmp' && mv '${this.controlSockFile}.tmp' '${this.controlSockFile}'; fi`,
				`export PANCODE_TAP_LOG='${this.tapLog}'`,
				`export PANCODE_TAP_SIZE='${this.tapSize}'`,
				`exec python3 '${tapScript}' '${this.sandboxScript}'`,
				"",
			].join("\n"),
			{ mode: 0o755 },
		);

		writeFileSync(
			join(this.cfgDir, "config.toml"),
			[
				'theme = "pancode-dark"',
				"confirm-before-quit = false",
				"shell-integration = false",
				"enable-scroll-bar = false",
				"grapheme-clustering = true",
				"hide-mouse-cursor-when-typing = true",
				"scrollback-history-limit = 10000",
				"margin = [0]",
				"line-height = 1.0",
				"",
				"[title]",
				'content = "{{ TITLE }}"',
				'placeholder = "PanCode"',
				"",
				"[shell]",
				`program = "${shellLauncher}"`,
				"args = []",
				"",
				"[window]",
				'decorations = "Enabled"',
				"opacity = 1.0",
				'colorspace = "srgb"',
				"",
				"[navigation]",
				"hide-if-single = false",
				'mode = "Tab"',
				"",
				"[renderer]",
				'strategy = "Events"',
				"disable-unfocused-render = false",
				"",
				"[fonts]",
				'family = "JetBrainsMono Nerd Font Mono"',
				`size = ${this.window.fontSize ?? 15}`,
				"hinting = true",
				'features = ["calt", "liga"]',
				"use-drawable-chars = true",
				"",
				"[cursor]",
				'shape = "Block"',
				"blinking = false",
				"",
				"[adaptive-theme]",
				'light = "pancode-light"',
				'dark = "pancode-dark"',
				"",
			].join("\n"),
		);

		// Start Xvfb large enough for scaled PanTerm window.
		const screenW = Math.max(2560, Math.ceil(this.window.width * (this.window.scale ?? 1.5)) + 160);
		const screenH = Math.max(1440, Math.ceil(this.window.height * (this.window.scale ?? 1.5)) + 160);
		this.xvfb = spawn(
			"Xvfb",
			[this.display, "-screen", "0", `${screenW}x${screenH}x24`, "-ac", "+extension", "GLX", "+render", "-noreset"],
			{ stdio: "ignore" },
		);
		await sleep(800);

		// PanTerm names the native sidebar and breadcrumb from its own cwd,
		// before the shell switches to the project's sandbox path.
		const home = join(this.dir, "home/researcher");
		const env = { ...process.env, HOME: home };
		delete env.WAYLAND_DISPLAY;
		delete env.PANTERM_CONTROL;
		delete env.PANTERM_TAB;
		delete env.PANTERM_PANE;
		env.DISPLAY = this.display;
		env.XDG_SESSION_TYPE = "x11";
		env.WINIT_UNIX_BACKEND = "x11";
		env.WINIT_X11_SCALE_FACTOR = String(this.window.scale ?? 1.5);
		if (this.x11LibDir) {
			env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${this.x11LibDir}:${env.LD_LIBRARY_PATH}` : this.x11LibDir;
		}
		this.xEnv = env;

		// Start the control proxy before PanTerm spawns so PanCode sees p.sock immediately on boot.
		const readControlSock = () => {
			if (!this.sockPath && existsSync(this.controlSockFile)) {
				const advertised = readFileSync(this.controlSockFile, "utf8").trim();
				if (advertised) this.sockPath = advertised;
			}
			return this.sockPath;
		};
		this.controlProxy = await startControlProxy(readControlSock, this.proxySockPath, this.tabLauncher);

		this.pt = spawn(this.pantermBin, ["--config-dir", this.cfgDir], {
			cwd: this.scenario.repo ? join(home, "projects", this.scenario.repo) : home,
			env,
			stdio: ["ignore", "ignore", "pipe"],
		});
		this.ptStderr = "";
		this.pt.stderr.on("data", (d) => {
			this.ptStderr += d.toString("utf8");
		});

		// Wait for advertised PANTERM_CONTROL + X11 window + winsize.txt
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline) {
			if (this.pt.exitCode !== null) {
				throw new Error(`${this.id}: PanTerm exited early (${this.pt.exitCode}): ${this.ptStderr}`);
			}
			const sockPath = readControlSock();
			if (sockPath && existsSync(sockPath) && existsSync(this.tapSize)) {
				try {
					const reply = await pantermControl(sockPath, ["list"]);
					const surfaces = parseSurfaces(reply);
					const pane = surfaces.find((s) => s.kind === "pane");
					if (pane) this.paneId = pane.id;
				} catch {
					// retry
				}
				const wi = spawnSync("xwininfo", ["-root", "-tree"], { env, encoding: "utf8" }).stdout ?? "";
				const match = wi.match(/(0x[0-9a-f]+)\s+"[^"]+":\s+\("dev\.pancode\.PanCode"/);
				if (match && this.paneId) {
					this.windowId = match[1];
					break;
				}
			}
			await sleep(200);
		}
		if (!this.windowId || !this.paneId) {
			throw new Error(`${this.id}: PanTerm window or control socket never became ready. stderr: ${this.ptStderr}`);
		}

		const [cols, rows] = readFileSync(this.tapSize, "utf8").trim().split(/\s+/).map(Number);
		if (cols > 0 && rows > 0) {
			this.mirrorCols = cols;
			this.mirrorRows = rows;
		}
		const tmuxConf = join(this.dir, "mirror-tmux.conf");
		writeFileSync(tmuxConf, "set -g status off\nset -g history-limit 2000\nset -g escape-time 0\n");
		execFileSync(
			"tmux",
			[
				"-S",
				this.mirrorSocket,
				"-f",
				tmuxConf,
				"new-session",
				"-d",
				"-s",
				"m",
				"-x",
				String(this.mirrorCols),
				"-y",
				String(this.mirrorRows),
				"tail",
				"-f",
				"-c",
				"+1",
				this.tapLog,
			],
			{ env: { ...process.env, TMUX: "", TERM: "xterm-256color", LANG: "C.UTF-8" } },
		);
		await sleep(300);
	}

	alive() {
		return this.pt !== null && this.pt.exitCode === null;
	}

	screen(joined = false) {
		try {
			return execFileSync("tmux", ["-S", this.mirrorSocket, "capture-pane", "-p", ...(joined ? ["-J"] : []), "-t", "m"], {
				encoding: "utf8",
				env: { ...process.env, TMUX: "" },
			});
		} catch {
			return null;
		}
	}

	async activePaneId() {
		try {
			const reply = await pantermControl(this.sockPath, ["list"]);
			const surfaces = parseSurfaces(reply);
			const focusedTab = surfaces.find((s) => s.kind === "tab" && s.focused);
			const focusedPane =
				surfaces.find((s) => s.kind === "pane" && s.focused && (!focusedTab || s.tab === focusedTab.id)) ??
				surfaces.find((s) => s.kind === "pane");
			return focusedPane?.id ?? this.paneId;
		} catch {
			return this.paneId;
		}
	}

	async send(text, targetId) {
		const id = targetId ?? (await this.activePaneId());
		const reply = await pantermControl(this.sockPath, ["send", id, text]);
		if (reply[0] !== "ok") throw new Error(`${this.id}: PanTerm send failed: ${reply.join(" ")}`);
	}

	async step(step) {
		if (step.wait !== undefined) {
			const deadline = Date.now() + (step.timeout ?? 60) * 1000;
			const pattern = new RegExp(step.wait, "m");
			while (!pattern.test(this.screen() ?? "")) {
				if (Date.now() > deadline || !this.alive()) {
					throw new Error(`${this.id}: timed out waiting for /${step.wait}/; screen:\n${this.screen() ?? "(ended)"}`);
				}
				await sleep(150);
			}
		}
		if (step.until !== undefined) {
			const deadline = Date.now() + (step.timeout ?? 300) * 1000;
			const done = new RegExp(step.until, "m");
			const ask = step.approve && new RegExp(step.approve, "m");
			for (;;) {
				const screen = this.screen() ?? "";
				if (done.test(screen)) break;
				if (Date.now() > deadline || !this.alive()) {
					throw new Error(`${this.id}: timed out waiting for /${step.until}/; screen:\n${screen || "(ended)"}`);
				}
				if (ask?.test(screen)) {
					await sleep((step.read ?? 1.5) * 1000);
					if (step.approveShot && !this.shots.some((s) => s.id === step.approveShot)) {
						await this.step({ shot: step.approveShot });
					}
					const key = !step.answer && /\[y\]\s+allow/.test(screen) ? "y" : (step.answer ?? "Enter");
					await this.send(keyToBytes(key));
					const left = Date.now() + 10_000;
					while (ask.test(this.screen() ?? "") && Date.now() < left) await sleep(150);
				}
				await sleep(150);
			}
		}
		if (step.gone !== undefined) {
			const deadline = Date.now() + (step.timeout ?? 60) * 1000;
			const pattern = new RegExp(step.gone, "m");
			while (pattern.test(this.screen() ?? "")) {
				if (Date.now() > deadline) throw new Error(`${this.id}: /${step.gone}/ stayed on screen`);
				await sleep(150);
			}
		}
		if (step.seek !== undefined) {
			const pattern = new RegExp(step.seek, "m");
			for (let presses = 0; !pattern.test(this.screen() ?? ""); presses++) {
				if (presses >= (step.max ?? 30)) throw new Error(`${this.id}: /${step.seek}/ not reached with ${step.key}`);
				await this.send(keyToBytes(step.key ?? "Down"));
				await sleep(step.delay ?? 250);
			}
		}
		if (step.panterm) {
			await this.runPantermAction(step.panterm);
		}
		if (step.pause) await sleep(step.pause * 1000);
		if (step.type !== undefined) {
			for (const char of step.type) {
				await this.send(char);
				await sleep(step.delay ?? 35);
			}
		}
		if (step.keys) {
			for (const key of step.keys) {
				await this.send(keyToBytes(key));
				await sleep(step.delay ?? 120);
			}
		}
		if (step.shot) {
			await sleep(250);
			const path = join(this.outDir, `${step.shot}.png`);
			execFileSync("import", ["-window", this.windowId, path], { env: this.xEnv });
			execFileSync("python3", [
				"-c",
				"import sys;from PIL import Image;Image.open(sys.argv[1]).convert('RGB').save(sys.argv[2],'WEBP',quality=90,method=6)",
				path,
				path.replace(/\.png$/, ".webp"),
			]);
			this.shots.push({ id: step.shot, path, window: { ...this.window } });
			this.chapters.push({ label: step.shot, text: this.screen(true) ?? "" });
		}
	}

	async runPantermAction(action) {
		if (action.op === "open-tab") {
			const envEntries = Object.entries(action.env ?? {}).map(([k, v]) => `${k}=${v}`);
			const fields = [
				"open-tab",
				action.cwd ?? "",
				action.title ?? "",
				action.tag ?? "",
				String(envEntries.length),
				...envEntries,
				...(action.program ? [action.program, ...(action.args ?? [])] : []),
			];
			const reply = await pantermControl(this.controlProxy ? this.proxySockPath : this.sockPath, fields);
			if (reply[0] !== "ok") throw new Error(`${this.id}: PanTerm open-tab failed: ${reply.join(" ")}`);
			return;
		}
		if (action.op === "open-pane") {
			const envEntries = Object.entries(action.env ?? {}).map(([k, v]) => `${k}=${v}`);
			const target = action.target ?? (await this.activePaneId());
			const fields = [
				"open-pane",
				target,
				action.direction ?? "right",
				action.ratio !== undefined ? String(action.ratio) : "",
				action.cwd ?? "",
				action.tag ?? "",
				String(envEntries.length),
				...envEntries,
				...(action.program ? [action.program, ...(action.args ?? [])] : []),
			];
			const reply = await pantermControl(this.controlProxy ? this.proxySockPath : this.sockPath, fields);
			if (reply[0] !== "ok") throw new Error(`${this.id}: PanTerm open-pane failed: ${reply.join(" ")}`);
			return;
		}
		if (action.op === "focus-main") {
			await pantermControl(this.sockPath, ["focus", this.paneId]);
			return;
		}
		if (action.op === "title") {
			const reply = await pantermControl(this.sockPath, ["list"]);
			const tab = parseSurfaces(reply).find((s) => s.kind === "tab" && s.focused);
			if (tab) await pantermControl(this.sockPath, ["title", tab.id, action.text ?? ""]);
			return;
		}
		throw new Error(`${this.id}: unknown panterm action ${action.op}`);
	}

	async finish() {
		try {
			spawnSync("tmux", ["-S", this.mirrorSocket, "kill-server"], { env: { ...process.env, TMUX: "" } });
		} catch {
			// ignore
		}
		if (this.controlProxy) {
			await new Promise((done) => this.controlProxy.close(() => done()));
			this.controlProxy = null;
		}
		if (this.pt && this.pt.exitCode === null) {
			this.pt.kill("SIGTERM");
			await sleep(300);
			if (this.pt.exitCode === null) this.pt.kill("SIGKILL");
		}
		if (this.sockPath) rmSync(this.sockPath, { force: true });
		if (this.xvfb && this.xvfb.exitCode === null) {
			this.xvfb.kill("SIGTERM");
			await sleep(200);
			if (this.xvfb.exitCode === null) this.xvfb.kill("SIGKILL");
		}
	}
}
