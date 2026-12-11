// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import type { DispatchStartedPayload } from "../../src/core/telemetry/live-events.js";
import { resetXdgCache } from "../../src/core/xdg.js";
import { createPantermLaneTabs, MAX_CONCURRENT_LANE_TABS } from "../../src/interactive/panterm-lane-tabs.js";
import {
	decodeControlFields,
	encodeControlFrame,
	focusPantermTab,
	isPantermControlAvailable,
	listPantermSurfaces,
	listPantermTabs,
	openPantermTab,
	PANTERM_CONTROL_ENV,
	PANTERM_TAB_ENV,
	type PantermTabInfo,
	parseControlReply,
	sendPantermControl,
} from "../../src/lib/panterm/control.js";
import { openThreadTab } from "../../src/lib/panterm/thread-tabs.js";

function readFrame(chunks: Buffer[]): { readonly fields: string[] | null; readonly complete: boolean } {
	const buf = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks);
	if (buf.byteLength < 4) return { fields: null, complete: false };
	const length = buf.readUInt32LE(0);
	if (buf.byteLength < 4 + length) return { fields: null, complete: false };
	return { fields: decodeControlFields(buf.subarray(4, 4 + length)), complete: true };
}

async function withUnixControlServer(
	handler: (fields: string[]) => Buffer | string[] | "close",
	run: (socketPath: string, received: string[][]) => Promise<void>,
): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pt-ctl-"));
	const socketPath = join(dir, "ctl.sock");
	const received: string[][] = [];
	const server: Server = createServer((socket) => {
		const chunks: Buffer[] = [];
		socket.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
			const parsed = readFrame(chunks);
			if (!parsed.complete) return;
			const fields = parsed.fields ?? [];
			received.push(fields);
			const reply = handler(fields);
			if (reply === "close") {
				socket.end();
				return;
			}
			const frame = Buffer.isBuffer(reply) ? reply : encodeControlFrame(reply);
			socket.end(frame);
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
	try {
		await run(socketPath, received);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
}

function startedPayload(runId: string, overrides: Partial<DispatchStartedPayload> = {}): DispatchStartedPayload {
	return {
		runId,
		assignmentId: `a-${runId}`,
		attempt: 0,
		pid: 1234,
		sessionId: "sess-1",
		agentId: "coder",
		task: `Work on ${runId}`,
		agentAudience: "base",
		requestOrigin: "agent",
		connectionId: "local",
		wireModelId: "qwen",
		runtimeId: "local",
		runtimeKind: "http",
		...overrides,
	};
}

async function flushQueue(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
	await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("PanTerm control channel frame protocol over local Unix socket", () => {
	it("encodes, decodes, and rejects malformed control frames", () => {
		const frame = encodeControlFrame(["new", "/repo", "coder: fix\0bad", "pancode", "fleet"]);
		const payloadLength = frame.readUInt32LE(0);
		strictEqual(payloadLength, frame.byteLength - 4);
		deepStrictEqual(decodeControlFields(frame.subarray(4)), ["new", "/repo", "coder: fixbad", "pancode", "fleet"]);
		strictEqual(decodeControlFields(Buffer.alloc(0)), null);
		strictEqual(decodeControlFields(Buffer.from("ok", "utf8")), null);
		strictEqual(decodeControlFields(Buffer.from([0xff, 0xfe, 0x00])), null);
		deepStrictEqual(parseControlReply(["ok", "tab-9"]), { ok: true, value: ["tab-9"] });
		deepStrictEqual(parseControlReply(["error", "unknown tab"]), {
			ok: false,
			kind: "refused",
			error: "unknown tab",
		});
		const unknownVerb = parseControlReply(["error", 'unknown request "open" with 4 fields']);
		strictEqual(!unknownVerb.ok && unknownVerb.kind, "outdated");
		strictEqual(parseControlReply(["bogus"]).ok, false);
	});

	it("round-trips list, open, focus, errors, and malformed replies over a Unix socket", async () => {
		let mode: "normal" | "error" | "zero-frame" | "close" | "v1" = "normal";
		await withUnixControlServer(
			(fields) => {
				if (mode === "error") return ["error", "tab not found"];
				if (mode === "zero-frame") return Buffer.from([0, 0, 0, 0]);
				if (mode === "close") return "close";
				if (mode === "v1") return ["ok", "7", "1", "Panos"];
				if (fields[0] === "list") {
					return [
						"ok",
						...["tab", "1", "1", "1", "Panos", "", "", "", ""],
						...["pane", "2", "1", "1", "", "/repo", "42", "", "s1"],
					].concat(["tab", "3", "3", "0", "coder: task", "", "", "", ""], ["pane", "4", "3", "1", "", "", "", "1", ""]);
				}
				if (fields[0] === "open-tab") return ["ok", "5", "6"];
				if (fields[0] === "focus") return ["ok"];
				return ["error", `unexpected command ${fields[0] ?? ""}`];
			},
			async (socketPath, received) => {
				const env: NodeJS.ProcessEnv = {
					TERM_PROGRAM: "PanTerm",
					[PANTERM_CONTROL_ENV]: socketPath,
				};
				strictEqual(isPantermControlAvailable(env), true);
				strictEqual(isPantermControlAvailable({ ...env, HERDR_ENV: "1" }), false);
				strictEqual(isPantermControlAvailable({ [PANTERM_CONTROL_ENV]: socketPath }), false);

				const tabs = await listPantermTabs({ env });
				deepStrictEqual(tabs, [
					{ id: "1", selected: true, title: "Panos" },
					{ id: "3", selected: false, title: "coder: task" },
				]);
				const surfaces = await listPantermSurfaces({ env });
				deepStrictEqual(surfaces.ok && surfaces.surfaces.filter((surface) => surface.kind === "pane"), [
					{ id: "2", kind: "pane", tabId: "1", title: "", cwd: "/repo", pid: 42, focused: true, tag: "s1" },
					{ id: "4", kind: "pane", tabId: "3", title: "", cwd: "", pid: null, focused: true, exited: { code: 1 } },
				]);

				const opened = await openPantermTab(
					{ cwd: "/repo", title: "coder: fix", program: "pancode", args: ["fleet", "view", "r1"], env: { A: "1 2" } },
					{ env },
				);
				deepStrictEqual(opened, { ok: true, tabId: "5", paneId: "6" });

				const focused = await focusPantermTab("t1", { env });
				deepStrictEqual(focused, { ok: true });

				deepStrictEqual(received, [
					["list"],
					["list"],
					["open-tab", "/repo", "coder: fix", "", "1", "A=1 2", "pancode", "fleet", "view", "r1"],
					["focus", "t1"],
				]);

				mode = "error";
				deepStrictEqual(await focusPantermTab("missing", { env }), {
					ok: false,
					kind: "refused",
					error: "tab not found",
				});
				strictEqual(await listPantermTabs({ env }), null);
				deepStrictEqual(
					await openThreadTab(
						{ threadId: null, title: "repo", home: "/repo", sessionId: null },
						{ host: { env, platform: "linux", execPath: "/usr/bin/node" } },
					),
					{ ok: false, error: "tab not found" },
				);

				mode = "zero-frame";
				const zero = await sendPantermControl(["list"], { env });
				strictEqual(zero.ok, false);

				mode = "close";
				const closed = await sendPantermControl(["list"], { env });
				strictEqual(closed.ok, false);

				// A PanTerm that predates control v2 lists three fields per tab.
				mode = "v1";
				const outdated = await listPantermSurfaces({ env });
				strictEqual(!outdated.ok && outdated.kind, "outdated");
			},
		);
	});

	it("names a panterm.exe WSL cannot run instead of a silent channel", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pt-noexec-"));
		try {
			const exe = join(dir, "panterm.exe");
			writeFileSync(exe, "MZ");
			chmodSync(exe, 0o644);
			const env = { TERM_PROGRAM: "PanTerm", [PANTERM_CONTROL_ENV]: "\\\\.\\pipe\\PanTerm.Control.0" };
			deepStrictEqual(await sendPantermControl(["list"], { env, platform: "linux", binaryPath: exe }), {
				ok: false,
				kind: "not-executable",
				error: "panterm.exe is not executable from WSL; run pancode doctor --fix",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("resolves panterm.exe on WSL from windows.json (including custom mount root) without invoking cmd.exe", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pt-wsl-manifest-"));
		const savedStateDir = process.env.PANCODE_STATE_DIR;
		try {
			const stateDir = join(dir, "state");
			process.env.PANCODE_STATE_DIR = stateDir;
			resetXdgCache();
			const manifestDir = join(stateDir, "gui", "background");
			const mountRoot = join(dir, "drives");
			const binDir = join(dir, "bin");
			const targetExe = join(mountRoot, "d", "Tools", "PanTerm", "panterm.exe");
			const contractExe = join(mountRoot, "c", "Users", "alice", "AppData", "Local", "PanCode", "PanTerm", "panterm.exe");
			const appLocalDirectory = join(
				mountRoot,
				"c",
				"Users",
				"alice",
				"AppData",
				"Local",
				"pancode",
				"gui",
				"0123456789abcdef",
			);
			const cmdMarker = join(dir, "cmd-invoked");
			mkdirSync(manifestDir, { recursive: true });
			mkdirSync(join(mountRoot, "d", "Tools", "PanTerm"), { recursive: true });
			mkdirSync(join(mountRoot, "c", "Users", "alice", "AppData", "Local", "PanCode", "PanTerm"), { recursive: true });
			mkdirSync(binDir, { recursive: true });

			// A relay answers request 1 with one frame: its sequence field, then PanTerm's reply.
			writeFileSync(targetExe, "#!/bin/sh\nprintf '\\021\\000\\000\\0001\\000ok\\000from-target\\000'\n");
			chmodSync(targetExe, 0o755);
			writeFileSync(contractExe, "#!/bin/sh\nprintf '\\022\\000\\000\\0001\\000ok\\000from-folders\\000'\n");
			chmodSync(contractExe, 0o755);
			const fakeCmd = join(binDir, "cmd.exe");
			writeFileSync(fakeCmd, `#!/bin/sh\necho hit > "${cmdMarker}"\nexit 1\n`);
			chmodSync(fakeCmd, 0o755);

			const baseManifest = {
				owner: "pancode-gui-windows",
				mode: "wsl",
				appDirectory: "C:\\Users\\alice\\AppData\\Local\\pancode\\gui\\0123456789abcdef",
				appLocalDirectory,
				folders: ["", "", "C:\\Users\\alice\\AppData\\Local"],
			};
			const env: NodeJS.ProcessEnv = {
				TERM_PROGRAM: "PanTerm",
				[PANTERM_CONTROL_ENV]: "\\\\.\\pipe\\pancode-wsl-test",
				PANCODE_STATE_DIR: stateDir,
				PATH: binDir,
			};

			// 1) Direct panterm.exe target under custom mount root resolves first.
			writeFileSync(
				join(manifestDir, "windows.json"),
				JSON.stringify({ ...baseManifest, target: "D:\\Tools\\PanTerm\\panterm.exe" }),
			);
			deepStrictEqual(await sendPantermControl(["list"], { env, platform: "linux" }), {
				ok: true,
				value: ["from-target"],
			});

			// 2) Non-panterm launcher target falls back to folders[2] (LOCALAPPDATA) under custom mount root.
			writeFileSync(
				join(manifestDir, "windows.json"),
				JSON.stringify({ ...baseManifest, target: "C:\\Windows\\System32\\conhost.exe" }),
			);
			deepStrictEqual(await sendPantermControl(["list"], { env, platform: "linux" }), {
				ok: true,
				value: ["from-folders"],
			});

			// 3) Present manifest with no installed panterm.exe returns failure without probing cmd.exe.
			rmSync(contractExe);
			const missing = await sendPantermControl(["list"], { env, platform: "linux" });
			strictEqual(missing.ok, false);
			strictEqual(existsSync(cmdMarker), false);
		} finally {
			if (savedStateDir === undefined) delete process.env.PANCODE_STATE_DIR;
			else process.env.PANCODE_STATE_DIR = savedStateDir;
			resetXdgCache();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("PanTerm attended lane-tab 4-tab cap and reconciliation", () => {
	it("enforces the 4-tab ceiling across bursts and reclaims slots only after settled tabs close", async () => {
		strictEqual(MAX_CONCURRENT_LANE_TABS, 4);
		const bus = createTelemetryHub();
		const openedIds: string[] = [];
		const openedTags: Array<string | undefined> = [];
		const focusedIds: string[] = [];
		const liveTabs = new Map<string, PantermTabInfo>([
			["parent-tab", { id: "parent-tab", selected: true, title: "Panos" }],
		]);
		let nextTab = 1;

		const controller = createPantermLaneTabs({
			bus,
			getSessionId: () => "sess-1",
			getCwd: () => "/repo",
			interactiveTty: () => true,
			env: {
				TERM_PROGRAM: "PanTerm",
				[PANTERM_CONTROL_ENV]: "/tmp/fake-panterm.sock",
				[PANTERM_TAB_ENV]: "parent-tab",
			},
			platform: "linux",
			execPath: "/usr/bin/node",
			entryScript: "/repo/dist/cli/index.js",
			openTab: async (input) => {
				const tabId = `lane-${nextTab++}`;
				openedIds.push(`${tabId}:${input.title ?? ""}`);
				openedTags.push(input.tag);
				liveTabs.set(tabId, { id: tabId, selected: false, title: input.title ?? "" });
				return { ok: true, tabId };
			},
			focusTab: async (tabId) => {
				focusedIds.push(tabId);
				return { ok: true };
			},
			listTabs: async () => [...liveTabs.values()],
		});

		try {
			// Shadow helpers do not consume a lane-tab slot.
			bus.emit("run.started", startedPayload("shadow-1", { agentId: "scout", agentAudience: "shadow" }));
			// A 6-run burst opens exactly MAX_CONCURRENT_LANE_TABS (4) tabs and restores parent focus each time.
			for (let i = 1; i <= 6; i += 1) {
				bus.emit("run.started", startedPayload(`r${i}`));
			}
			await flushQueue();
			strictEqual(openedIds.length, 4);
			strictEqual(openedTags[0], "sess-1/worker-view/lane-r1");
			strictEqual(controller.activeCount(), 4);
			deepStrictEqual(focusedIds, ["parent-tab", "parent-tab", "parent-tab", "parent-tab"]);

			// Settling r1 while its tab is still open in PanTerm keeps the slot occupied.
			bus.emit("run.failed", {
				runId: "r1",
				agentId: "coder",
				connectionId: "local",
				wireModelId: "qwen",
				runtimeId: "local",
				runtimeKind: "http",
				outcome: "failed",
				outcomeDetail: null,
				reason: "failed",
			});
			bus.emit("run.started", startedPayload("r7"));
			await flushQueue();
			strictEqual(openedIds.length, 4);
			strictEqual(controller.activeCount(), 4);

			// Once PanTerm reports lane-1 closed, reconciliation frees the slot so r8 opens.
			liveTabs.delete("lane-1");
			bus.emit("run.started", startedPayload("r8"));
			await flushQueue();
			strictEqual(openedIds.length, 5);
			ok(openedIds[4]?.startsWith("lane-5:coder: Work on r8"));
			strictEqual(controller.activeCount(), 4);
		} finally {
			controller.dispose();
		}
	});
});

describe("PanTerm thread tabs", () => {
	it("opens a resume tab in the thread's home, focuses it by memory or title, never its own tab, and wraps WSL", async () => {
		const tabs: PantermTabInfo[] = [{ id: "1", selected: true, title: "Ship uploads" }];
		const opened: Array<{ cwd?: string; title?: string; program?: string; args?: readonly string[] }> = [];
		const focused: string[] = [];
		const host = {
			env: { TERM_PROGRAM: "PanTerm", [PANTERM_CONTROL_ENV]: "/tmp/fake-panterm.sock", [PANTERM_TAB_ENV]: "1" },
			platform: "linux" as const,
			execPath: "/usr/bin/node",
			entryScript: "/repo/dist/cli/index.js",
		};
		const deps = {
			host,
			listTabs: async () => tabs,
			openTab: async (input: (typeof opened)[number]) => {
				opened.push(input);
				const tabId = String(tabs.length + 8);
				tabs.push({ id: tabId, selected: true, title: input.title ?? "" });
				return { ok: true as const, tabId };
			},
			focusTab: async (tabId: string) => {
				focused.push(tabId);
				return { ok: true as const };
			},
		};
		const request = { threadId: "t_a", title: "Ship uploads", home: "/work/a", sessionId: "s1" };

		// This process's own tab carries the title but is never the thread's tab: a resume tab opens in home.
		deepStrictEqual(await openThreadTab(request, deps), { ok: true, tab: "opened" });
		deepStrictEqual(opened[0], {
			cwd: "/work/a",
			title: "Ship uploads",
			program: "/usr/bin/node",
			args: ["/repo/dist/cli/index.js", "--resume", "s1"],
		});

		// The tab this process opened is focused even after its title changed.
		const mine = tabs[1] as PantermTabInfo;
		tabs[1] = { ...mine, title: "renamed" };
		deepStrictEqual(await openThreadTab(request, deps), { ok: true, tab: "focused" });
		deepStrictEqual(focused, [mine.id]);

		// Another process's tab for a thread is found by its title.
		tabs.push({ id: "42", selected: false, title: "Cut cold-start" });
		const other = { threadId: "t_b", title: "Cut cold-start", home: "/work/b", sessionId: "s2" };
		deepStrictEqual(await openThreadTab(other, deps), { ok: true, tab: "focused" });
		deepStrictEqual(focused, [mine.id, "42"]);
		strictEqual(opened.length, 1);

		// Windows PanTerm driving WSL starts the tab through wsl.exe in the same distribution, user and folder.
		const wsl = {
			...deps,
			host: {
				...host,
				env: { ...host.env, [PANTERM_CONTROL_ENV]: "\\\\.\\pipe\\panterm", WSL_DISTRO_NAME: "Ubuntu", USER: "me" },
			},
		};
		const fresh = { threadId: "t_c", title: "Replace exporter", home: "/work/c", sessionId: "s3" };
		deepStrictEqual(await openThreadTab(fresh, wsl), { ok: true, tab: "opened" });
		deepStrictEqual(opened[1], {
			cwd: "",
			title: "Replace exporter",
			program: "wsl.exe",
			args: [
				"-d",
				"Ubuntu",
				"-u",
				"me",
				"--cd",
				"/work/c",
				"--exec",
				"env",
				"TERM_PROGRAM=PanTerm",
				"COLORTERM=truecolor",
				"/usr/bin/node",
				"/repo/dist/cli/index.js",
				"--resume",
				"s3",
			],
		});
	});

	it("opens a session tab once with --resume when threadId is null and focuses it on a second call", async () => {
		const tabs: PantermTabInfo[] = [{ id: "1", selected: true, title: "PanCode" }];
		const opened: Array<{ cwd?: string; title?: string; program?: string; args?: readonly string[] }> = [];
		const focused: string[] = [];
		const deps = {
			host: {
				env: { TERM_PROGRAM: "PanTerm", [PANTERM_CONTROL_ENV]: "/tmp/fake-panterm.sock", [PANTERM_TAB_ENV]: "1" },
				platform: "linux" as const,
				execPath: "/usr/bin/node",
				entryScript: "/repo/dist/cli/index.js",
			},
			listTabs: async () => tabs,
			openTab: async (input: (typeof opened)[number]) => {
				opened.push(input);
				const tabId = `s-${tabs.length + 1}`;
				tabs.push({ id: tabId, selected: true, title: input.title ?? "" });
				return { ok: true as const, tabId };
			},
			focusTab: async (tabId: string) => {
				focused.push(tabId);
				return { ok: true as const };
			},
		};
		const req = { threadId: null, title: "Compact WAL", home: "/work/zeta", sessionId: "sess-wal-1" };
		deepStrictEqual(await openThreadTab(req, deps), { ok: true, tab: "opened" });
		deepStrictEqual(opened[0], {
			cwd: "/work/zeta",
			title: "Compact WAL",
			program: "/usr/bin/node",
			args: ["/repo/dist/cli/index.js", "--resume", "sess-wal-1"],
		});
		tabs[1] = { ...(tabs[1] as PantermTabInfo), title: "renamed" };
		deepStrictEqual(await openThreadTab(req, deps), { ok: true, tab: "focused" });
		deepStrictEqual([opened.length, focused], [1, ["s-2"]]);
	});
});
