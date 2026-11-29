// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, notStrictEqual, strictEqual } from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { copyToSystemClipboard } from "../../src/engine/clipboard.js";
import {
	BRANCH_SUMMARY_PREFIX,
	BRANCH_SUMMARY_SUFFIX,
	bashExecutionToText,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
} from "../../src/engine/messages.js";
import { parseCommandArgs, substituteArgs } from "../../src/engine/prompt-templates.js";
import { truncateHead, truncateLine, truncateTail } from "../../src/engine/truncate.js";

test("truncation counts UTF-8 bytes and preserves complete head lines", () => {
	const head = truncateHead("é\n😀\nend", { maxBytes: 7 });
	strictEqual(head.content, "é\n😀");
	strictEqual(head.outputBytes, 7);
	strictEqual(head.truncatedBy, "bytes");
	strictEqual(head.lastLinePartial, false);
	const oversized = truncateHead("😀\nend", { maxBytes: 3 });
	strictEqual(oversized.content, "");
	strictEqual(oversized.firstLineExceedsLimit, true);
	strictEqual(truncateHead("é\n").totalLines, 1);
	strictEqual(truncateHead("").maxBytes, 50 * 1024);
});

test("tail truncation never splits a UTF-8 character and replaces unpaired surrogates", () => {
	const tail = truncateTail("prefix😀界", { maxBytes: 6 });
	strictEqual(tail.content, "界");
	strictEqual(tail.outputBytes, 3);
	strictEqual(tail.lastLinePartial, true);
	strictEqual(truncateTail("prefix😀界", { maxBytes: 7 }).content, "😀界");
	strictEqual(truncateTail("prefix\ud800x", { maxBytes: 4 }).content, "�x");
	strictEqual(truncateTail("😀", { maxBytes: 0 }).content, "");
});

test("tail truncation keeps partial bytes of an oversized line followed by trailing blank lines (C76)", () => {
	const oversized = `${"a".repeat(200)}\n\n`;
	const tail = truncateTail(oversized, { maxBytes: 50 });
	strictEqual(tail.truncated, true);
	strictEqual(tail.truncatedBy, "bytes");
	strictEqual(tail.lastLinePartial, true);
	strictEqual(tail.outputLines, 2);
	strictEqual(tail.outputBytes, 50);
	strictEqual(tail.content, `${"a".repeat(49)}\n`);
	// Whitespace-only trailing lines also count as blank.
	const withSpaces = `${"b".repeat(200)}\n  \n`;
	const spaced = truncateTail(withSpaces, { maxBytes: 50 });
	strictEqual(spaced.lastLinePartial, true);
	strictEqual(spaced.outputBytes, 50);
	strictEqual(spaced.content, `${"b".repeat(47)}\n  `);
	// Reaching maxLines on a partial tail line must keep truncatedBy as "bytes", not "lines".
	const atMaxLines = truncateTail(oversized, { maxLines: 2, maxBytes: 50 });
	strictEqual(atMaxLines.lastLinePartial, true);
	strictEqual(atMaxLines.outputLines, 2);
	strictEqual(atMaxLines.truncatedBy, "bytes");
	const singleLineAtMax = truncateTail("a".repeat(200), { maxLines: 1, maxBytes: 50 });
	strictEqual(singleLineAtMax.lastLinePartial, true);
	strictEqual(singleLineAtMax.outputLines, 1);
	strictEqual(singleLineAtMax.truncatedBy, "bytes");
});

test("truncateLine never splits a UTF-16 surrogate pair at maxChars (C260)", () => {
	const line = `${"a".repeat(9)}😀b`;
	const truncated = truncateLine(line, 10);
	strictEqual(truncated.wasTruncated, true);
	strictEqual(truncated.text, `${"a".repeat(9)}... [truncated]`);
	doesNotMatch(truncated.text, /[\ud800-\udfff]/);
});

test("summaries frame their payload and bash replay retains output, exit, cancellation and recovery metadata", () => {
	for (const [prefix, suffix] of [
		[COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX],
		[BRANCH_SUMMARY_PREFIX, BRANCH_SUMMARY_SUFFIX],
	])
		match(`${prefix}kept${suffix}`, /<summary>\nkept\n?<\/summary>$/u);
	const message = {
		role: "bashExecution" as const,
		command: "printf result",
		output: "result",
		exitCode: 2,
		cancelled: false,
		truncated: true,
		fullOutputPath: "/saved/output",
		timestamp: 0,
	};
	const replay = bashExecutionToText(message);
	match(replay, /`printf result`/u);
	match(replay, /```\nresult\n```/u);
	match(replay, /\bcode 2$/mu);
	match(replay, /truncated/iu);
	match(replay, /\/saved\/output/u);
	for (const exitCode of [2, 7]) {
		const canceled = bashExecutionToText({ ...message, exitCode, output: "", cancelled: true, truncated: false });
		match(canceled, /`printf result`/u);
		match(canceled, /no output/u);
		match(canceled, /cancelled/u);
		doesNotMatch(canceled, /\bcode\s+[+-]?\d+\b|\/saved\/output/u);
	}
});

test("prompt arguments retain quoted, positional, slice and raw substitution semantics and Pi 1.0 defaults", () => {
	const raw = "  first\t\"two words\"  'three words' ";
	const args = parseCommandArgs(raw);
	deepStrictEqual(args, ["first", "two words", "three words"]);
	// Pi 1.3.0 (#10867): a quoted empty argument keeps its position, so later arguments do not shift.
	deepStrictEqual(parseCommandArgs('"" one\ntwo'), ["", "one", "two"]);
	deepStrictEqual(parseCommandArgs("a '' c"), ["a", "", "c"]);
	// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
	strictEqual(substituteArgs("$2|${1:-correctness}", parseCommandArgs('"" src/x.ts')), "src/x.ts|correctness");
	// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
	strictEqual(substituteArgs("${ARGUMENTS:-d}|$ARGUMENTS", parseCommandArgs('""'), '""'), 'd|""');
	deepStrictEqual(parseCommandArgs('"a\nb" c\nd'), ["a\nb", "c", "d"]);
	strictEqual(
		// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
		substituteArgs("$1|$2|$4|${@:2:1}|${@:2}|$@|$ARGUMENTS", args),
		"first|two words||two words|two words three words|first two words three words|first two words three words",
	);
	strictEqual(substituteArgs("$1|$ARGUMENTS|$@", args, raw), `first|${raw}|first two words three words`);
	strictEqual(substituteArgs("$ARGUMENTS", args, 'literal $1 $@ "quoted"'), 'literal $1 $@ "quoted"');
	// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
	strictEqual(substituteArgs("${1:-7}|${@:-all}|${ARGUMENTS:-none}", [], ""), "7|all|none");
	// PanCode's default form inserts the raw payload exactly when parsed arguments exist and falls back when only whitespace was typed.
	// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
	strictEqual(substituteArgs("${ARGUMENTS:-d}", args, raw), raw);
	// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
	strictEqual(substituteArgs("${ARGUMENTS:-d}", parseCommandArgs(" \t "), " \t "), "d");
	// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
	strictEqual(substituteArgs("$1|${@:1:1}", ["$@", "b"]), "$@|$@");
});

test("parseCommandArgs preserves mid-word apostrophes, unclosed quotes, and escaped quotes (C250)", () => {
	deepStrictEqual(parseCommandArgs("why doesn't the user's cache work"), [
		"why",
		"doesn't",
		"the",
		"user's",
		"cache",
		"work",
	]);
	deepStrictEqual(parseCommandArgs("'tis the season"), ["'tis", "the", "season"]);
	deepStrictEqual(parseCommandArgs('say "quoted \\"text\\""'), ["say", 'quoted "text"']);
	deepStrictEqual(parseCommandArgs("say 'it\\'s fine'"), ["say", "it's fine"]);
	deepStrictEqual(parseCommandArgs('"C:\\dir\\file"'), ["C:\\dir\\file"]);
	deepStrictEqual(parseCommandArgs('"staging depth=full \\\\" "a\\\\\\"b\\\\"'), ["staging depth=full \\", 'a\\"b\\']);
	deepStrictEqual(parseCommandArgs("'\\\\server\\share'"), ["\\\\server\\share"]);
	deepStrictEqual(parseCommandArgs('unclosed "trailing'), ["unclosed", '"trailing']);
	deepStrictEqual(parseCommandArgs("say '"), ["say", "'"]);
	deepStrictEqual(parseCommandArgs('"'), ['"']);
});

function readProcessGroupId(pid: number): number {
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return Number(fields[2]);
}

async function withWaylandClipboardStub(
	run: (ctx: { seenFile: string }) => Promise<void>,
	extraEnv: Record<string, string | undefined> = {},
): Promise<void> {
	const dir = mkdtempSync(path.join(tmpdir(), "pancode-clipboard-"));
	const seenFile = path.join(dir, "seen.json");
	const wlCopy = path.join(dir, "wl-copy");
	writeFileSync(
		wlCopy,
		`#!/bin/sh\n${JSON.stringify(process.execPath)} -e 'const fs = require("fs"); const stat = fs.readFileSync("/proc/self/stat", "utf8"); const pgrp = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]); const input = fs.readFileSync(0, "utf8"); fs.writeFileSync(process.argv[1], JSON.stringify({ args: process.argv.slice(2), pgrp, input }));' ${JSON.stringify(seenFile)} "$@"\n`,
	);
	chmodSync(wlCopy, 0o755);
	// On WSL, clip.exe and powershell.exe precede wl-copy; stub them to fail so wl-copy is exercised and the host clipboard is untouched.
	for (const wslTool of ["clip.exe", "powershell.exe"]) {
		const stub = path.join(dir, wslTool);
		writeFileSync(stub, "#!/bin/sh\nexit 1\n");
		chmodSync(stub, 0o755);
	}
	const saved: Record<string, string | undefined> = {};
	const nextEnv: Record<string, string | undefined> = {
		PATH: dir,
		WAYLAND_DISPLAY: "wayland-test",
		DISPLAY: undefined,
		SSH_CONNECTION: undefined,
		SSH_CLIENT: undefined,
		SSH_TTY: undefined,
		PANCODE_CLIPBOARD_OSC52: undefined,
		...extraEnv,
	};
	for (const [key, value] of Object.entries(nextEnv)) {
		saved[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		await run({ seenFile });
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
}

test("Wayland wl-copy passes --type text/plain so snippets are not MIME-sniffed", {
	skip: process.platform !== "linux",
}, async () => {
	await withWaylandClipboardStub(async ({ seenFile }) => {
		const osc52: string[] = [];
		const result = await copyToSystemClipboard("<div>plain copy</div>", (seq) => osc52.push(seq));
		strictEqual(result, true);
		strictEqual(osc52.length, 0);
		const seen = JSON.parse(readFileSync(seenFile, "utf8")) as { args: string[]; input: string };
		deepStrictEqual(seen.args, ["--type", "text/plain"]);
		strictEqual(seen.input, "<div>plain copy</div>");
	});
});

test("clipboard helpers run in their own process group so Ctrl+Z does not suspend them", {
	skip: process.platform !== "linux",
}, async () => {
	await withWaylandClipboardStub(async ({ seenFile }) => {
		const result = await copyToSystemClipboard("detached copy", () => {});
		strictEqual(result, true);
		const seen = JSON.parse(readFileSync(seenFile, "utf8")) as { pgrp: number };
		notStrictEqual(seen.pgrp, readProcessGroupId(process.pid));
	});
});

test("PANCODE_CLIPBOARD_OSC52=1 emits OSC 52 after a successful local clipboard write", {
	skip: process.platform !== "linux",
}, async () => {
	await withWaylandClipboardStub(
		async ({ seenFile }) => {
			const osc52: string[] = [];
			const result = await copyToSystemClipboard("remote mux copy", (seq) => osc52.push(seq));
			strictEqual(result, true);
			const seen = JSON.parse(readFileSync(seenFile, "utf8")) as { input: string };
			strictEqual(seen.input, "remote mux copy");
			deepStrictEqual(osc52, [`\x1b]52;c;${Buffer.from("remote mux copy").toString("base64")}\x07`]);
		},
		{ PANCODE_CLIPBOARD_OSC52: "1" },
	);
});

test("PANCODE_CLIPBOARD_OSC52=1 reports terminal OSC 52 status when a stale local tool fails", {
	skip: process.platform !== "linux",
}, async () => {
	await withWaylandClipboardStub(
		async ({ seenFile }) => {
			const wlCopy = path.join(path.dirname(seenFile), "wl-copy");
			writeFileSync(wlCopy, "#!/bin/sh\nexit 1\n");
			chmodSync(wlCopy, 0o755);
			const osc52: string[] = [];
			const result = await copyToSystemClipboard("reattached tmux copy", (seq) => osc52.push(seq));
			strictEqual(result, "Sent to terminal clipboard (OSC 52)");
			deepStrictEqual(osc52, [`\x1b]52;c;${Buffer.from("reattached tmux copy").toString("base64")}\x07`]);
		},
		{ PANCODE_CLIPBOARD_OSC52: "1" },
	);
});
