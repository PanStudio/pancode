// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { extractGlobalFlags } from "../../src/cli/argv.js";
import { runPancodeCommand } from "../../src/cli/pancode.js";
import { cwdHash } from "../../src/core/cwd-hash.js";
import { runOverrides } from "../../src/core/run-overrides.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { CURRENT_SESSION_FORMAT_VERSION } from "../../src/engine/session.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function validSessionMeta(id: string, cwd: string, createdAt: string): string {
	return JSON.stringify({
		id,
		cwd,
		cwdHash: cwdHash(cwd),
		createdAt,
		endedAt: createdAt,
		pancodeVersion: "0.9.2",
		sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
	});
}

it("awaits the boot runner and returns its exit code with headless options intact", async () => {
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	let finished = false;
	const result = runPancodeCommand(
		{ headless: { prompt: "fixture" } },
		{
			bootOrchestrator: async (options) => {
				strictEqual(options?.headless?.prompt, "fixture");
				strictEqual(options?.terminalLease, undefined);
				await pending;
				finished = true;
				return { exitCode: 7, bootTimeMs: 0 };
			},
		},
	);
	strictEqual(finished, false);
	release();
	strictEqual(await result, 7);
});

it("preserves the boot runner failure", async () => {
	const failure = new Error("fixture hydration failure");
	await rejects(
		runPancodeCommand(
			{ headless: { prompt: "fixture" } },
			{
				bootOrchestrator: async () => {
					throw failure;
				},
			},
		),
		(error) => error === failure,
	);
});

it("--max-context-tokens caps the interactive session's window through the run overrides, as run does (c16-E)", async () => {
	const parsed = extractGlobalFlags(["--max-context-tokens", "8192"]);
	strictEqual(parsed.maxContextTokens, 8192);
	strictEqual(
		extractGlobalFlags(["--max-context-tokens", "0"]).error,
		"--max-context-tokens must be a positive integer",
	);
	strictEqual(extractGlobalFlags(["--max-context-tokens=8192"]).maxContextTokens, 8192);
	strictEqual(extractGlobalFlags(["--max-context-tokens=-5"]).error, "--max-context-tokens must be a positive integer");
	let seen: number | undefined;
	const code = await runPancodeCommand(
		{
			headless: { prompt: "fixture" },
			...(parsed.maxContextTokens ? { maxContextTokens: parsed.maxContextTokens } : {}),
		},
		{
			bootOrchestrator: async () => {
				seen = runOverrides().maxContextTokens;
				return { exitCode: 0, bootTimeMs: 0 };
			},
		},
	);
	strictEqual(code, 0);
	strictEqual(seen, 8192);
	strictEqual(runOverrides().maxContextTokens, undefined);
});

it("--resume <id|prefix> resolves as /resume does, and a miss or an ambiguous prefix exits 2 before boot (#191)", async () => {
	const isolated = await isolatePancodeEnv("pancode-command-resume-");
	try {
		for (const id of ["aaa111", "aaa222"]) {
			const dir = join(pancodeStateDir(), "sessions", cwdHash(process.cwd()), id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "meta.json"), validSessionMeta(id, process.cwd(), "2026-11-19T00:00:00Z"));
		}
		let booted = false;
		const bootOrchestrator = async () => {
			booted = true;
			return { exitCode: 0, bootTimeMs: 0 };
		};
		strictEqual(await runPancodeCommand({ resume: { kind: "id", id: "zzz" } }, { bootOrchestrator }), 2);
		strictEqual(await runPancodeCommand({ resume: { kind: "id", id: "aaa" } }, { bootOrchestrator }), 2);
		// A session recorded under another directory is reached only by its exact id, and only when that directory is
		// gone (C199): no selector lists it, and the interactive boot then offers Continue / Fork here.
		const gone = join(isolated.dir, "removed-project");
		for (const [id, cwd] of [
			["bbb111", gone],
			["ccc111", isolated.dir],
		] as const) {
			const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd), id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "meta.json"), validSessionMeta(id, cwd, "2026-11-19T00:00:00Z"));
		}
		strictEqual(await runPancodeCommand({ resume: { kind: "id", id: "bbb" } }, { bootOrchestrator }), 2);
		strictEqual(await runPancodeCommand({ resume: { kind: "id", id: "ccc111" } }, { bootOrchestrator }), 2);
		strictEqual(booted, false);
		let resumed: unknown;
		const code = await runPancodeCommand(
			{ resume: { kind: "id", id: "bbb111" } },
			{
				bootOrchestrator: async (options) => {
					resumed = options?.resume;
					return { exitCode: 0, bootTimeMs: 0 };
				},
			},
		);
		deepStrictEqual([code, resumed], [0, { kind: "id", id: "bbb111" }]);
		deepStrictEqual(extractGlobalFlags(["-r", "aaa1"]).resume, { kind: "id", id: "aaa1" });
		deepStrictEqual(extractGlobalFlags(["--resume=aaa1"]).resume, { kind: "id", id: "aaa1" });
	} finally {
		isolated.restore();
	}
});

it("a bare --resume asks for the picker, also before another flag or a subcommand", () => {
	deepStrictEqual(extractGlobalFlags(["--resume"]).resume, { kind: "picker" });
	const beforeFlag = extractGlobalFlags(["--resume", "--with-panes"]);
	deepStrictEqual([beforeFlag.resume, beforeFlag.panes], [{ kind: "picker" }, "with"]);
	const beforeCommand = extractGlobalFlags(["-r", "run", "task"], (token) => token === "run");
	deepStrictEqual([beforeCommand.resume, beforeCommand.rest], [{ kind: "picker" }, ["run", "task"]]);
});

it("--continue and -c ask for the latest session, as run --continue does", () => {
	deepStrictEqual(extractGlobalFlags(["--continue"]).resume, { kind: "latest" });
	deepStrictEqual(extractGlobalFlags(["-c"]).resume, { kind: "latest" });
});

it("--resume <prefix> ignores unreadable sessions while an exact unreadable id fails with the remove command", async () => {
	const isolated = await isolatePancodeEnv("pancode-command-unreadable-");
	try {
		const bucket = join(pancodeStateDir(), "sessions", cwdHash(process.cwd()));
		const goodDir = join(bucket, "pfx-good");
		const badDir = join(bucket, "pfx-bad");
		mkdirSync(goodDir, { recursive: true });
		mkdirSync(badDir, { recursive: true });
		writeFileSync(join(goodDir, "meta.json"), validSessionMeta("pfx-good", process.cwd(), "2026-11-19T00:00:00Z"));
		writeFileSync(join(badDir, "meta.json"), validSessionMeta("pfx-bad", process.cwd(), "2026-11-20T00:00:00Z"));
		writeFileSync(
			join(badDir, "current.jsonl"),
			`${JSON.stringify({ type: "session", version: CURRENT_SESSION_FORMAT_VERSION, id: "pfx-bad", timestamp: "2026-11-20T00:00:00Z", cwd: process.cwd() })}\n${JSON.stringify({ kind: "modelChange", turnId: "m1", parentTurnId: null, timestamp: "2026-11-20T00:00:00Z", provider: "p", modelId: "m", target: "old" })}\n`,
		);
		let resumed: unknown;
		const code = await runPancodeCommand(
			{ resume: { kind: "id", id: "pfx-" } },
			{
				bootOrchestrator: async (options) => {
					resumed = options?.resume;
					return { exitCode: 0, bootTimeMs: 0 };
				},
			},
		);
		deepStrictEqual([code, resumed], [0, { kind: "id", id: "pfx-good" }]);
		let booted = false;
		const badCode = await runPancodeCommand(
			{ resume: { kind: "id", id: "pfx-bad" } },
			{
				bootOrchestrator: async () => {
					booted = true;
					return { exitCode: 0, bootTimeMs: 0 };
				},
			},
		);
		strictEqual(badCode, 1);
		strictEqual(booted, false);
	} finally {
		isolated.restore();
	}
});

it("--fork rides on --resume <id> or --continue, and --session points at --resume (SPEC L3, CLI-1)", () => {
	deepStrictEqual(extractGlobalFlags(["--resume", "abc", "--fork"]).resume, { kind: "id", id: "abc", fork: true });
	deepStrictEqual(extractGlobalFlags(["--fork", "-c"]).resume, { kind: "latest", fork: true });
	strictEqual(typeof extractGlobalFlags(["--fork"]).error, "string");
	strictEqual(typeof extractGlobalFlags(["--resume", "--fork"]).error, "string", "the picker names no session to fork");
	const session = extractGlobalFlags(["--session", "abc"]).error ?? "";
	strictEqual(session.startsWith("unknown global option: --session"), true, session);
	strictEqual(session.includes("pancode --resume <id|prefix|name>"), true, session);
});
