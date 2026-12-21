// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { serveGuardianAcp } from "../../src/acp/server-guardian.js";
import type { AcpJsonRpcPeerTransport } from "../../src/acp/transport.js";
import { ownerIdentity, processBirthToken, processIsZombie } from "../../src/core/process-identity.js";
import { type CreateRunInput, openRunRegistry } from "../../src/domains/dispatch/state.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

type Row = { id: string; parentId?: string; attempt?: number; state: string; since: string };
type Snapshot = { seq: number; rows: Row[] };

const at = (second: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const runInput = {
	agentId: "coder",
	executionRole: "builder",
	task: "SECRET task",
	connectionId: "c",
	wireModelId: "m",
	runtimeId: "r",
	runtimeKind: "http",
};
let root = "";
let repo = "";
let lane = "";

beforeEach(async (t) => {
	root = (await isolatePancodeEnvForTest(t as never, "acp-guardian-")).dir;
	repo = join(root, "work", "repo");
	lane = join(root, "work", "lane");
	const worktree = join(repo, ".git", "worktrees", "lane");
	for (const dir of [worktree, lane, join(root, "work", "other", ".git"), join(root, "state", "live")]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(worktree, "commondir"), "../..\n");
	writeFileSync(join(worktree, "gitdir"), `${join(lane, ".git")}\n`);
	writeFileSync(join(lane, ".git"), `gitdir: ${worktree}\n`);
});

function grant(name: string, body: object = { repository: repo }, mode = 0o600): string {
	const file = join(root, `${name}.json`);
	writeFileSync(file, JSON.stringify(body));
	chmodSync(file, mode);
	return file;
}

/** Publish a live session record as its owner's heartbeat would. */
function live(id: string, state: string | null, since: string, fields: Record<string, unknown> = {}): void {
	const waitingOn = { tool: "bash", text: "SECRET command" };
	const activity = { state, since, turns: 0, lastTurn: null, waitingOn, pendingInput: { queued: 0, queuedTurns: 0 } };
	const record = {
		schema: 1,
		id,
		cwd: repo,
		cwdHash: "h",
		host: hostname(),
		pid: process.pid,
		birth: processBirthToken(),
		startedAt: at(0),
		at: new Date().toISOString(),
		surface: "tui",
		version: "0",
		user: "SECRET-user",
		name: "SECRET name",
		...(state === null ? {} : { activity }),
		...fields,
	};
	writeFileSync(join(root, "state", "live", `${id}.json`), JSON.stringify(record));
}

function observe(grantFile: string, cwd = repo) {
	const handlers = new Map<string, (params: unknown) => unknown>();
	const updates: Array<Snapshot & { removed: string[] }> = [];
	let onClose = (): void => {};
	const transport: AcpJsonRpcPeerTransport = {
		closed: false,
		request: async () => ({}) as never,
		notify: (_method, params) => updates.push(params as (typeof updates)[number]),
		onNotification: () => () => {},
		onRequest: (method, handler) => {
			handlers.set(method, handler);
			return () => {};
		},
		onClose: (handler) => {
			onClose = handler;
			return () => {};
		},
		close: () => onClose(),
	};
	const served = serveGuardianAcp({ transport, cwd, grantFile });
	const call = (name: string) => handlers.get(`_pancode/guardian/${name}`)?.(undefined) as Snapshot;
	return { served, updates, methods: handlers, call, disconnect: () => onClose() };
}

function files(dir: string): string[] {
	return readdirSync(dir, { recursive: true, encoding: "utf8" })
		.sort()
		.map((name) => {
			const stat = statSync(join(dir, name));
			return `${name} ${stat.mtimeMs} ${stat.isFile() ? readFileSync(join(dir, name), "utf8") : ""}`;
		});
}

test("two guardians follow the same work, catch up after a disconnect and change no file", async () => {
	live("alpha", "working", at(1));
	live("beta", "awaiting-approval", at(2), { cwd: lane, startedAt: at(1), createdBy: "session:alpha" });
	live("gamma", "working", at(3), { cwd: join(root, "work", "other") });
	const ledger = openRunRegistry();
	const run = ledger.create({ ...runInput, sessionId: "alpha", cwd: lane } as CreateRunInput);
	const lineage = { parentRunId: null, rootRunId: run.id, attempt: 1, depth: 0 };
	ledger.update(run.id, { status: "running", lineage });
	await ledger.persist();

	const [firstGrant, secondGrant] = [grant("first"), grant("second")];
	const before = files(root);
	const first = observe(firstGrant);
	const second = observe(secondGrant, lane);
	const start = first.call("subscribe");
	deepStrictEqual(second.call("subscribe"), start);
	const [alpha, beta, worker] = start.rows as [Row, Row, Row];
	strictEqual(start.rows.length, 3, "the session in the ungranted repository has no row");
	deepStrictEqual(alpha, { id: alpha.id, state: "working", since: at(1) });
	deepStrictEqual(beta, { id: beta.id, parentId: alpha.id, state: "waiting", since: at(2) });
	deepStrictEqual(worker, { id: worker.id, parentId: alpha.id, attempt: 1, state: "working", since: run.startedAt });
	doesNotMatch(JSON.stringify(start), /SECRET|alpha|beta|bash|coder|work\//u);
	deepStrictEqual(files(root), before, "observing changes no file");

	live("beta", "idle", at(4), { cwd: lane, startedAt: at(1), createdBy: "session:alpha" });
	for (const guardian of [first, second]) {
		guardian.call("snapshot");
		guardian.call("snapshot");
		deepStrictEqual(guardian.updates, [
			{ seq: start.seq + 1, rows: [{ ...beta, state: "settled", since: at(4) }], removed: [] },
		]);
	}

	const held = second.call("snapshot").rows;
	second.disconnect();
	strictEqual(await second.served, true);
	ledger.update(run.id, { status: "completed", endedAt: at(5), outcome: "succeeded" });
	await ledger.persist();
	rmSync(join(root, "state", "live", "beta.json"));
	const followed = first.call("snapshot");
	deepStrictEqual(first.updates.at(-1), {
		seq: followed.seq,
		rows: [{ ...worker, state: "settled", since: at(5) }],
		removed: [beta.id],
	});
	const back = observe(secondGrant);
	const caughtUp = back.call("subscribe").rows;
	deepStrictEqual(caughtUp, followed.rows, "a reconnect lands on the state the other guardian followed");
	deepStrictEqual(caughtUp[0], held[0], "a transition already seen comes back as the same row");
	first.disconnect();
	back.disconnect();
	await Promise.all([first.served, back.served]);
});

test("a killed session turns stale and its resume in a new process is one new transition", async (t) => {
	// This launcher never returns to its event loop, so its killed child stays unreaped and still answers a pid probe.
	const launcher = spawn(
		process.execPath,
		[
			"-e",
			`const { pid } = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"]);
			require("node:fs").writeSync(1, String(pid));
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`,
		],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	t.after(() => launcher.kill("SIGKILL"));
	const pid = Number(String((await once(launcher.stdout, "data"))[0]));
	const beat = new Date().toISOString();
	live("alpha", "working", at(1), { pid, birth: processBirthToken(pid), at: beat });
	live("silent", null, at(1), { surface: "acp", startedAt: at(1) });
	const ledger = openRunRegistry();
	const run = ledger.create({ ...runInput, sessionId: null, cwd: repo } as CreateRunInput);
	const owner = { ...ownerIdentity(), pid, birthToken: processBirthToken(pid) };
	ledger.update(run.id, { status: "running", owner });
	await ledger.persist();
	const guardian = observe(grant("only"));
	const [alpha, silent, worker] = guardian.call("subscribe").rows as [Row, Row, Row];
	strictEqual(alpha.state, "working");
	strictEqual(worker.state, "working");
	deepStrictEqual(silent, { id: silent.id, state: "unknown", since: at(1) }, "no recorded activity is not a guess");

	process.kill(pid, "SIGKILL");
	if (process.platform === "linux") while (!processIsZombie(pid)) await setTimeout(5);
	// Without /proc an unreaped process cannot be told from a live one.
	else launcher.kill("SIGKILL");
	guardian.call("snapshot");
	live("alpha", "idle", at(9));
	guardian.call("snapshot");
	live("alpha", "working", at(10));
	guardian.call("snapshot");
	guardian.call("snapshot");
	deepStrictEqual(
		guardian.updates.flatMap(({ rows }) => rows),
		[
			{ id: alpha.id, state: "stale", since: beat },
			{ ...worker, state: "stale" },
			{ id: alpha.id, state: "settled", since: at(9) },
			{ id: alpha.id, state: "working", since: at(10) },
		],
	);
	guardian.disconnect();
	await guardian.served;
});

test("revoking one guardian ends only its connection, and an ungranted repository answers as a missing one", async () => {
	live("alpha", "working", at(1));
	const revoked = observe(grant("revoked"));
	const kept = observe(grant("kept"));
	rmSync(join(root, "revoked.json"));
	strictEqual(await revoked.served, false, "the poll notices without a request");
	strictEqual(kept.call("snapshot").rows.length, 1);
	kept.disconnect();
	strictEqual(await kept.served, true);

	const nested = join(repo, "nested");
	mkdirSync(join(nested, ".git"), { recursive: true });
	const clone = observe(grant("nested", { repository: nested }), nested);
	strictEqual(clone.call("subscribe").rows.length, 0);
	rmSync(nested, { recursive: true });
	strictEqual(await clone.served, false, "a removed nested clone does not hand over the repository around it");
	deepStrictEqual(clone.updates, []);

	for (const [file, cwd] of [
		[grant("ungranted"), join(root, "work", "other")],
		[grant("ungranted"), join(root, "work", "missing")],
		[join(root, "no-such-grant.json"), repo],
		[grant("shared", { repository: repo }, 0o640), repo],
		[grant("limited", { repository: repo, revoked: true }), repo],
	] as const) {
		const refused = observe(file, cwd);
		strictEqual(await refused.served, false);
		strictEqual(refused.methods.size, 0, "a refused guardian answers nothing");
	}
});
