// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { probeTerminalBackground, probeTerminalHost } from "../../src/core/terminal-background.js";
import {
	hostInterfaceValues,
	outerTerminalHandover,
	reportRefreshRate,
	reportTerminalVersion,
	terminalRefreshMilliHertz,
} from "../../src/core/terminal-host.js";

function makeTty(onWrite: (text: string, stdin: PassThrough) => void) {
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
}

test("refresh probe finishes on DA1 without waiting for timeout when terminal never answers CSI ? 7701", async (t) => {
	t.after(() => {
		reportTerminalVersion("");
		reportRefreshRate(0);
	});
	reportTerminalVersion("");
	reportRefreshRate(0);

	// Terminal answers DA1 only (e.g. older PanTerm build or SSH hop ignoring private mode 7701).
	// A 60 s timeout proves the probe resolves on DA1 rather than waiting for the timeout,
	// strips the DA1 bytes from stdin, preserves typed keystrokes, and restores raw mode + ?7701l.
	const tty = makeTty((text, stdin) => {
		if (text === "\u001b[?7701h\u001b[c") {
			stdin.write("a\u001b[?62;4cb");
		}
	});
	await probeTerminalHost({
		stdin: tty.stdin,
		stdout: tty.stdout,
		env: { TERM_PROGRAM: "PanTerm" },
		timeoutMs: 60_000,
	});
	deepStrictEqual(tty.writes, ["\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
	strictEqual(tty.rawStdin.isRaw, false);
	strictEqual(terminalRefreshMilliHertz({ TERM_PROGRAM: "PanTerm" }), null);
	strictEqual((tty.rawStdin.read() as Buffer | null)?.toString("latin1"), "ab");
	deepStrictEqual(outerTerminalHandover({ TERM_PROGRAM: "PanTerm" }), { PANCODE_OUTER_TERMINAL: "PanTerm" });
	deepStrictEqual(
		hostInterfaceValues(() => false, { TERM_PROGRAM: "PanTerm" }),
		{ "interface.mode": "fullscreen" },
	);
});

test("refresh probe collects split CSI ? 7701 + DA1 replies, strips both, and hands refresh across panes", async (t) => {
	t.after(() => {
		reportTerminalVersion("");
		reportRefreshRate(0);
	});
	reportTerminalVersion("");
	reportRefreshRate(0);

	// Split 7701 and DA1 across chunks with interleaved user input, under forced PANCODE_THEME.
	const tty = makeTty((text, stdin) => {
		if (text === "\u001b[>0q\u001b[c") {
			stdin.write("\u001bP>|PanTerm 0.5.32-1\u001b\\\u001b[?62;4c");
		} else if (text === "\u001b[?7701h\u001b[c") {
			stdin.write("x\u001b[?7701;144000n");
			queueMicrotask(() => stdin.write("y\u001b[?62;4cz"));
		}
	});
	await probeTerminalBackground({
		stdin: tty.stdin,
		stdout: tty.stdout,
		env: { PANCODE_THEME: "dark" },
		timeoutMs: 60_000,
	});
	deepStrictEqual(tty.writes, ["\u001b[>0q\u001b[c", "\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
	strictEqual(tty.rawStdin.isRaw, false);
	strictEqual(terminalRefreshMilliHertz({}), 144_000);
	strictEqual((tty.rawStdin.read() as Buffer | null)?.toString("latin1"), "xyz");
	const handover = outerTerminalHandover({});
	deepStrictEqual(handover, { PANCODE_OUTER_TERMINAL: "PanTerm", PANCODE_OUTER_REFRESH_MHZ: "144000" });
	deepStrictEqual(
		hostInterfaceValues(() => false, { HERDR_ENV: "1", TERM_PROGRAM: "herdr", ...handover }),
		{ "interface.mode": "fullscreen", "interface.frameRate": 144 },
	);

	// 0 mHz report (platform does not say) clears refresh rate and strips both 7701 and DA1.
	const ttyZero = makeTty((text, stdin) => {
		if (text === "\u001b[?7701h\u001b[c") {
			stdin.write("\u001b[?7701;0n\u001b[?62;4c");
		}
	});
	await probeTerminalHost({
		stdin: ttyZero.stdin,
		stdout: ttyZero.stdout,
		env: { TERM_PROGRAM: "PanTerm" },
		timeoutMs: 60_000,
	});
	strictEqual(terminalRefreshMilliHertz({ TERM_PROGRAM: "PanTerm" }), null);
	strictEqual(ttyZero.rawStdin.read(), null);
});
