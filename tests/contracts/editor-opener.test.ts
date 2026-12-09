// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import { openFileInEditor, resolveEditorCli, vscodeCliCandidates } from "../../src/core/editor-opener.js";
import { resolveExternalEditor, windowsEditorCommandLine } from "../../src/core/external-editor.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { ViewOverlayView } from "../../src/interactive/view/view-overlay.js";
import type { ViewArtifact } from "../../src/session-control/view-artifacts.js";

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
			getBodyHeight: () => 20,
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
			getBodyHeight: () => 20,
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
