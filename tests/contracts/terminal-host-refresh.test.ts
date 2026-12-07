// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
	probeTerminalBackground,
	probeTerminalHost,
	terminalSupportsSixel,
} from "../../src/core/terminal-background.js";
import {
	hostInterfaceValues,
	outerTerminalHandover,
	reportRefreshRate,
	reportTerminalVersion,
	terminalHost,
	terminalRefreshMilliHertz,
} from "../../src/core/terminal-host.js";

function makeTty(onWrite: (text: string, stdin: PassThrough) => void, options: { initialRaw?: boolean } = {}) {
	const stdin = new PassThrough() as PassThrough & {
		isTTY: boolean;
		isRaw: boolean;
		setRawMode: (flag: boolean) => void;
	};
	stdin.isTTY = true;
	stdin.isRaw = options.initialRaw ?? false;
	const writes: string[] = [];
	const rawModeCalls: boolean[] = [];
	stdin.setRawMode = (flag: boolean) => {
		rawModeCalls.push(flag);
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
	return { stdin: stdin as unknown as NodeJS.ReadStream, rawStdin: stdin, stdout, writes, rawModeCalls };
}

test("forced-theme probe leaves reportedSixel untouched outside VS Code while preserving PanTerm refresh discovery", async (t) => {
	t.after(() => {
		reportTerminalVersion("");
		reportRefreshRate(0);
	});
	reportTerminalVersion("");
	reportRefreshRate(0);
	strictEqual(terminalSupportsSixel(), null);

	// 1. Non-VS Code, non-PanTerm terminal with forced PANCODE_THEME: DA1 Sixel parameter 4 must NOT set reportedSixel.
	const otherTty = makeTty((text, stdin) => {
		if (text === "\u001b[>0q\u001b[c") {
			stdin.write("\u001bP>|xterm 390\u001b\\\u001b[?62;4c");
		}
	});
	await probeTerminalBackground({
		stdin: otherTty.stdin,
		stdout: otherTty.stdout,
		env: { PANCODE_THEME: "dark" },
		timeoutMs: 60_000,
	});
	deepStrictEqual(otherTty.writes, ["\u001b[>0q\u001b[c"]);
	strictEqual(terminalSupportsSixel(), null);
	strictEqual(terminalHost({}).panterm, null);

	// 2. PanTerm with forced PANCODE_THEME: discovers PanTerm + refresh rate, still does not mutate reportedSixel.
	const pantermTty = makeTty((text, stdin) => {
		if (text === "\u001b[>0q\u001b[c") {
			stdin.write("\u001bP>|PanTerm 0.5.32-1\u001b\\\u001b[?62;4c");
		} else if (text === "\u001b[?7701h\u001b[c") {
			stdin.write("\u001b[?7701;120000n\u001b[?62;4c");
		}
	});
	await probeTerminalBackground({
		stdin: pantermTty.stdin,
		stdout: pantermTty.stdout,
		env: { PANCODE_THEME: "dark" },
		timeoutMs: 60_000,
	});
	strictEqual(terminalSupportsSixel(), null);
	strictEqual(terminalHost({}).panterm, "XTVERSION PanTerm 0.5.32-1");
	strictEqual(terminalRefreshMilliHertz({}), 120_000);

	// 3. VS Code with forced PANCODE_THEME: keeps recording reportedSixel from DA1.
	reportTerminalVersion("");
	reportRefreshRate(0);
	const vscodeTty = makeTty((text, stdin) => {
		if (text === "\u001b[>0q\u001b[c") {
			stdin.write("\u001b[?62;4c");
		}
	});
	await probeTerminalBackground({
		stdin: vscodeTty.stdin,
		stdout: vscodeTty.stdout,
		env: { PANCODE_THEME: "dark", TERM_PROGRAM: "vscode" },
		timeoutMs: 60_000,
	});
	strictEqual(terminalSupportsSixel(), true);

	// 4. Subsequent non-VS Code forced-theme probe does not overwrite reportedSixel either.
	const otherNoSixel = makeTty((text, stdin) => {
		if (text === "\u001b[>0q\u001b[c") {
			stdin.write("\u001b[?62c");
		}
	});
	await probeTerminalBackground({
		stdin: otherNoSixel.stdin,
		stdout: otherNoSixel.stdout,
		env: { PANCODE_THEME: "dark" },
		timeoutMs: 60_000,
	});
	strictEqual(terminalSupportsSixel(), true);

	// 5. Unforced theme still records reportedSixel normally.
	const unforcedTty = makeTty((text, stdin) => {
		if (text === "\u001b]11;?\u0007\u001b[>0q\u001b[c") {
			stdin.write("\u001b[?62c");
		}
	});
	await probeTerminalBackground({
		stdin: unforcedTty.stdin,
		stdout: unforcedTty.stdout,
		env: {},
		timeoutMs: 60_000,
	});
	strictEqual(terminalSupportsSixel(), false);
});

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

test("probes reassemble escape sequences split across chunks inside XTVERSION, CSI ? 7701 and DA1", async (t) => {
	t.after(() => {
		reportTerminalVersion("");
		reportRefreshRate(0);
	});
	reportTerminalVersion("");
	reportRefreshRate(0);

	// Split inside XTVERSION, inside CSI ? 7701, and inside DA1 across separate data events.
	const tty = makeTty((text, stdin) => {
		if (text === "\u001b[>0q\u001b[c") {
			stdin.write("\u001bP>|PanTerm 0.5.");
			queueMicrotask(() => {
				stdin.write("32-1\u001b\\\u001b[?6");
				queueMicrotask(() => stdin.write("2;4c"));
			});
		} else if (text === "\u001b[?7701h\u001b[c") {
			stdin.write("k\u001b[?7701;12");
			queueMicrotask(() => {
				stdin.write("0000n\u001b[?62;");
				queueMicrotask(() => stdin.write("4cm"));
			});
		}
	});
	await probeTerminalBackground({
		stdin: tty.stdin,
		stdout: tty.stdout,
		env: { PANCODE_THEME: "dark" },
		timeoutMs: 60_000,
	});
	deepStrictEqual(tty.writes, ["\u001b[>0q\u001b[c", "\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
	strictEqual(terminalHost({}).panterm, "XTVERSION PanTerm 0.5.32-1");
	strictEqual(terminalRefreshMilliHertz({}), 120_000);
	strictEqual((tty.rawStdin.read() as Buffer | null)?.toString("latin1"), "km");

	// Split DA1-only reply (no 7701) across three chunks in probeTerminalHost.
	reportTerminalVersion("");
	reportRefreshRate(0);
	const ttyDa1Split = makeTty((text, stdin) => {
		if (text === "\u001b[?7701h\u001b[c") {
			stdin.write("p\u001b[?6");
			queueMicrotask(() => {
				stdin.write("2;1;");
				queueMicrotask(() => stdin.write("4cq"));
			});
		}
	});
	await probeTerminalHost({
		stdin: ttyDa1Split.stdin,
		stdout: ttyDa1Split.stdout,
		env: { TERM_PROGRAM: "PanTerm" },
		timeoutMs: 60_000,
	});
	deepStrictEqual(ttyDa1Split.writes, ["\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
	strictEqual(terminalRefreshMilliHertz({ TERM_PROGRAM: "PanTerm" }), null);
	strictEqual((ttyDa1Split.rawStdin.read() as Buffer | null)?.toString("latin1"), "pq");
});

test("probe timeout and raw-mode restore preserve wasRaw=true and typed input", async (t) => {
	t.after(() => {
		reportTerminalVersion("");
		reportRefreshRate(0);
	});
	reportTerminalVersion("");
	reportRefreshRate(0);

	// 1. Refresh probe timeout when terminal never answers DA1: sends ?7701l, restores wasRaw=true, keeps typed bytes.
	const refreshTimeoutTty = makeTty(
		(text, stdin) => {
			if (text === "\u001b[?7701h\u001b[c") stdin.write("z");
		},
		{ initialRaw: true },
	);
	await probeTerminalHost({
		stdin: refreshTimeoutTty.stdin,
		stdout: refreshTimeoutTty.stdout,
		env: { TERM_PROGRAM: "PanTerm" },
		timeoutMs: 20,
	});
	deepStrictEqual(refreshTimeoutTty.writes, ["\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
	deepStrictEqual(refreshTimeoutTty.rawModeCalls, [true, true]);
	strictEqual(refreshTimeoutTty.rawStdin.isRaw, true);
	strictEqual(terminalRefreshMilliHertz({ TERM_PROGRAM: "PanTerm" }), null);
	strictEqual((refreshTimeoutTty.rawStdin.read() as Buffer | null)?.toString("latin1"), "z");

	// 2. XTVERSION+DA1 probe timeout in probeTerminalHost: skips refresh probe, restores wasRaw=true, keeps typed bytes.
	const hostTimeoutTty = makeTty(
		(text, stdin) => {
			if (text === "\u001b[>0q\u001b[c") stdin.write("q");
		},
		{ initialRaw: true },
	);
	await probeTerminalHost({
		stdin: hostTimeoutTty.stdin,
		stdout: hostTimeoutTty.stdout,
		env: {},
		timeoutMs: 20,
	});
	deepStrictEqual(hostTimeoutTty.writes, ["\u001b[>0q\u001b[c"]);
	deepStrictEqual(hostTimeoutTty.rawModeCalls, [true, true]);
	strictEqual(hostTimeoutTty.rawStdin.isRaw, true);
	strictEqual((hostTimeoutTty.rawStdin.read() as Buffer | null)?.toString("latin1"), "q");

	// 3. probeTerminalBackground timeout with forced theme and wasRaw=true restores wasRaw=true and returns forced theme.
	const bgTimeoutTty = makeTty(() => {}, { initialRaw: true });
	const bgResult = await probeTerminalBackground({
		stdin: bgTimeoutTty.stdin,
		stdout: bgTimeoutTty.stdout,
		env: { PANCODE_THEME: "dark" },
		timeoutMs: 20,
	});
	strictEqual(bgResult, "dark");
	deepStrictEqual(bgTimeoutTty.writes, ["\u001b[>0q\u001b[c"]);
	deepStrictEqual(bgTimeoutTty.rawModeCalls, [true, true]);
	strictEqual(bgTimeoutTty.rawStdin.isRaw, true);

	// 4. Normal completion across both XTVERSION+DA1 and refresh probes preserves wasRaw=true.
	const bgRawTty = makeTty(
		(text, stdin) => {
			if (text === "\u001b[>0q\u001b[c") {
				stdin.write("\u001bP>|PanTerm 0.5.32-1\u001b\\\u001b[?62;4c");
			} else if (text === "\u001b[?7701h\u001b[c") {
				stdin.write("\u001b[?7701;90000n\u001b[?62;4c");
			}
		},
		{ initialRaw: true },
	);
	await probeTerminalBackground({
		stdin: bgRawTty.stdin,
		stdout: bgRawTty.stdout,
		env: { PANCODE_THEME: "dark" },
		timeoutMs: 60_000,
	});
	deepStrictEqual(bgRawTty.rawModeCalls, [true, true, true, true]);
	strictEqual(bgRawTty.rawStdin.isRaw, true);
	strictEqual(terminalRefreshMilliHertz({}), 90_000);

	// 5. Throwing stdout.write on ?7701l cleanup or initial ?7701h write must still pause stdin, restore raw mode, and detach listeners.
	const throwOnCleanup = makeTty((text, stdin) => {
		if (text === "\u001b[?7701h\u001b[c") stdin.write("\u001b[?7701;120000n\u001b[?62;4c");
	});
	const origCleanupWrite = throwOnCleanup.stdout.write.bind(throwOnCleanup.stdout);
	throwOnCleanup.stdout.write = ((chunk: string | Buffer) => {
		const text = typeof chunk === "string" ? chunk : chunk.toString("latin1");
		if (text === "\u001b[?7701l") throw new Error("EPIPE on cleanup");
		return origCleanupWrite(chunk);
	}) as NodeJS.WriteStream["write"];
	await rejects(
		probeTerminalHost({
			stdin: throwOnCleanup.stdin,
			stdout: throwOnCleanup.stdout,
			env: { TERM_PROGRAM: "PanTerm" },
			timeoutMs: 60_000,
		}),
		/EPIPE on cleanup/u,
	);
	strictEqual(throwOnCleanup.rawStdin.isPaused(), true);
	strictEqual(throwOnCleanup.rawStdin.isRaw, false);
	strictEqual(throwOnCleanup.rawStdin.listenerCount("data"), 0);

	const throwOnQuery = makeTty(() => {});
	throwOnQuery.stdout.write = (() => {
		throw new Error("EPIPE on query");
	}) as NodeJS.WriteStream["write"];
	await rejects(
		probeTerminalHost({
			stdin: throwOnQuery.stdin,
			stdout: throwOnQuery.stdout,
			env: { TERM_PROGRAM: "PanTerm" },
			timeoutMs: 60_000,
		}),
		/EPIPE on query/u,
	);
	strictEqual(throwOnQuery.rawStdin.isPaused(), true);
	strictEqual(throwOnQuery.rawStdin.isRaw, false);
	strictEqual(throwOnQuery.rawStdin.listenerCount("data"), 0);
});
