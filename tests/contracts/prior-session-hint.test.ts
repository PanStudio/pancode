// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, strictEqual } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { sessionStartFacts } from "../../src/domains/prompts/extension.js";
import { latestPriorSession } from "../../src/domains/session/history.js";
import { emptyWorkspaceSnapshot } from "../../src/domains/session/workspace/index.js";
import { CURRENT_SESSION_FORMAT_VERSION, cwdHash } from "../../src/engine/session.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function sessionMetaJson(
	id: string,
	cwd: string,
	createdAt: string,
	endedAt: string | null,
	extra: Record<string, unknown> = {},
): string {
	return JSON.stringify({
		id,
		cwd,
		cwdHash: cwdHash(cwd),
		createdAt,
		endedAt,
		pancodeVersion: "0.9.2",
		sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
		...extra,
	});
}

function sessionHeader(id: string, cwd: string, timestamp: string) {
	return { type: "session", version: CURRENT_SESSION_FORMAT_VERSION, id, timestamp, cwd };
}

it("selects a recent closed session with two operator turns, excluding fork ancestors", async () => {
	const env = await isolatePancodeEnv("pancode-prior-session-");
	try {
		const cwd = join(env.dir, "project");
		const root = join(pancodeStateDir(), "sessions", cwdHash(cwd));
		const now = Date.now();
		const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
		const write = (id: string, parent: string | null, minutesAgo: number, count: number) => {
			const dir = join(root, id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "meta.json"),
				sessionMetaJson(id, cwd, at(30), id === "current" ? null : at(minutesAgo), { parentSessionId: parent }),
			);
			const entries = [
				sessionHeader(id, cwd, at(30)),
				...Array.from({ length: count }, (_, index) => ({
					kind: "message",
					turnId: `${id}-${index}`,
					parentTurnId: null,
					timestamp: at(30 - index),
					role: "user",
					payload: { text: `task ${id}` },
				})),
			];
			writeFileSync(join(dir, "current.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
		};
		write("grandparent", null, 3, 2);
		write("parent", "grandparent", 4, 2);
		write("independent", null, 5, 2);
		write("one-turn", null, 1, 1);
		write("current", "parent", 0, 0);
		write("future-closed", null, -5, 2);
		strictEqual(
			latestPriorSession(cwd, "", now)?.id,
			"grandparent",
			"a closed session is eligible without a ten-minute wait",
		);
		strictEqual(latestPriorSession(cwd, "current", now)?.id, "independent", "neither fork ancestor is prior");
		strictEqual(latestPriorSession(cwd, "", now, 1)?.id, "one-turn", "the TUI's last here counts a one-question session");
		const facts = sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n");
		match(facts, new RegExp(at(5).replaceAll(".", "\\.")));
		match(
			sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n"),
			/Answer "last time" from this record; git log is not session history/,
		);
	} finally {
		env.restore();
	}
});

it("redacts secret-shaped text the prior-session line quotes from another session's first prompt", async () => {
	const env = await isolatePancodeEnv("pancode-prior-session-secret-");
	try {
		const cwd = join(env.dir, "project");
		const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd), "earlier");
		mkdirSync(dir, { recursive: true });
		const now = Date.now();
		const at = new Date(now - 60_000).toISOString();
		writeFileSync(join(dir, "meta.json"), sessionMetaJson("earlier", cwd, at, at));
		// Built from parts so secret scanners do not read the AWS documentation example key as a leak.
		const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
		const turns = [
			sessionHeader("earlier", cwd, at),
			...[0, 1].map((index) => ({
				kind: "message",
				turnId: `t${index}`,
				parentTurnId: null,
				timestamp: at,
				role: "user",
				payload: { text: `use ${awsKey}, MY_API_KEY=hunter2value, --token tokenvalue1 PASSWD=abc123` },
			})),
		];
		writeFileSync(join(dir, "current.jsonl"), `${turns.map((turn) => JSON.stringify(turn)).join("\n")}\n`);
		const facts = sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n");
		match(facts, /Last recorded session here/);
		doesNotMatch(facts, new RegExp(`${awsKey}|hunter2value|tokenvalue1|abc123`));
	} finally {
		env.restore();
	}
});

it("a session recorded with memory off offers its id and time, never its words", async () => {
	const env = await isolatePancodeEnv("pancode-prior-session-off-");
	try {
		const cwd = join(env.dir, "project");
		const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd), "unrecorded");
		mkdirSync(dir, { recursive: true });
		const now = Date.now();
		const at = new Date(now - 60_000).toISOString();
		writeFileSync(join(dir, "meta.json"), sessionMetaJson("unrecorded", cwd, at, at));
		const base = { parentTurnId: null, timestamp: at };
		const entries = [
			sessionHeader("unrecorded", cwd, at),
			{ ...base, kind: "custom", turnId: "m1", customType: "pancode_memory_off", data: {} },
			{ ...base, kind: "message", turnId: "u1", role: "user", payload: { text: "first prompt words" } },
			{ ...base, kind: "message", turnId: "u2", role: "user", payload: { text: "second prompt" } },
		];
		writeFileSync(join(dir, "current.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
		const facts = sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n");
		match(facts, /Last recorded session here, [^:]+:\d+:[^:]+: unrecorded\./);
		doesNotMatch(facts, /first prompt words/);
	} finally {
		env.restore();
	}
});

it("a session holding an information-flow restriction offers its id and time, never its words", async () => {
	const env = await isolatePancodeEnv("pancode-prior-session-flow-");
	try {
		const cwd = join(env.dir, "project");
		const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd), "labeled");
		mkdirSync(dir, { recursive: true });
		const now = Date.now();
		const at = new Date(now - 60_000).toISOString();
		writeFileSync(join(dir, "meta.json"), sessionMetaJson("labeled", cwd, at, at));
		const base = { parentTurnId: null, timestamp: at };
		const entries = [
			sessionHeader("labeled", cwd, at),
			{ ...base, kind: "message", turnId: "u1", role: "user", payload: { text: "first prompt words" } },
			{ ...base, kind: "custom", turnId: "f1", customType: "pancode_flow_restrictions", data: { set: {} } },
			{ ...base, kind: "sessionInfo", turnId: "n1", name: "name after the read" },
			{ ...base, kind: "message", turnId: "u2", role: "user", payload: { text: "second prompt" } },
		];
		writeFileSync(join(dir, "current.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
		const facts = sessionStartFacts(cwd, "current", now, emptyWorkspaceSnapshot(cwd)).join("\n");
		match(facts, /Last recorded session here, [^:]+:\d+:[^:]+: labeled\./);
		doesNotMatch(facts, /first prompt words|name after the read/);
	} finally {
		env.restore();
	}
});

it("skips a newer unreadable session and still finds the previous readable session", async () => {
	const env = await isolatePancodeEnv("pancode-prior-session-unreadable-");
	try {
		const cwd = join(env.dir, "project");
		const root = join(pancodeStateDir(), "sessions", cwdHash(cwd));
		const now = Date.now();
		const newer = new Date(now - 60_000).toISOString();
		const older = new Date(now - 120_000).toISOString();
		const badDir = join(root, "newer-unreadable");
		const goodDir = join(root, "older-readable");
		mkdirSync(badDir, { recursive: true });
		mkdirSync(goodDir, { recursive: true });
		writeFileSync(join(badDir, "meta.json"), sessionMetaJson("newer-unreadable", cwd, newer, newer));
		writeFileSync(
			join(badDir, "current.jsonl"),
			`${JSON.stringify(sessionHeader("newer-unreadable", cwd, newer))}\n${JSON.stringify({ kind: "modelChange", turnId: "m1", parentTurnId: null, timestamp: newer, provider: "p", modelId: "m", target: "old" })}\n`,
		);
		writeFileSync(join(goodDir, "meta.json"), sessionMetaJson("older-readable", cwd, older, older));
		const goodTurns = [
			sessionHeader("older-readable", cwd, older),
			...[0, 1].map((index) => ({
				kind: "message",
				turnId: `g-${index}`,
				parentTurnId: null,
				timestamp: older,
				role: "user",
				payload: { text: `readable prompt ${index}` },
			})),
		];
		writeFileSync(join(goodDir, "current.jsonl"), `${goodTurns.map((turn) => JSON.stringify(turn)).join("\n")}\n`);
		strictEqual(latestPriorSession(cwd, "current", now)?.id, "older-readable");
	} finally {
		env.restore();
	}
});
