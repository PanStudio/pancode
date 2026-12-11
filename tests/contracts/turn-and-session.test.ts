// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { sessionRemovalRefusal } from "../../src/domains/session/at-rest.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { forkSessionAtRest } from "../../src/domains/session/tree/fork.js";
import { createSession, findSessionDir, sessionPaths } from "../../src/engine/session.js";
import { liveRecordPath } from "../../src/lib/heartbeat/heartbeat.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

const readJson = (filePath: string): Record<string, unknown> =>
	JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;

test("session remove refuses a session another process holds or a fork names as parent, and allows an ended leaf", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "session-remove-");
	const at = new Date().toISOString();
	const parent = createSession({
		cwd: env.dir,
		initialEntries: [
			{ kind: "message", turnId: "u1", parentTurnId: null, timestamp: at, role: "user", payload: { text: "hi" } },
			{ kind: "message", turnId: "a1", parentTurnId: "u1", timestamp: at, role: "assistant", payload: { content: [] } },
		],
	});
	await parent.writer.close();
	const child = forkSessionAtRest(parent.meta.id).next;
	await child.writer.close();
	const held = createSession({ cwd: env.dir });
	const heldMeta = join(findSessionDir(held.meta.id), "meta.json");
	const meta = JSON.parse(readFileSync(heldMeta, "utf8")) as Record<string, unknown>;
	writeFileSync(heldMeta, JSON.stringify({ ...meta, owner: { pid: 4242, host: "other-host.invalid", birth: null } }));

	deepStrictEqual(sessionRemovalRefusal(parent.meta.id), { kind: "children", children: [child.meta.id] });
	deepStrictEqual(sessionRemovalRefusal(held.meta.id), {
		kind: "live",
		owner: { pid: 4242, host: "other-host.invalid", birth: null },
	});
	strictEqual(sessionRemovalRefusal(child.meta.id), null);
});

describe("session deletion guards", () => {
	const sessionBundle = () => createSessionBundle({ bus: createTelemetryHub(), getContract: () => undefined });
	let scratch: IsolatedPancodeEnv;

	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-session-contract-");
	});
	afterEach(() => scratch.restore());

	async function withRenamePatch<T>(
		patch: (orig: typeof fsPromises.rename) => typeof fsPromises.rename,
		run: () => Promise<T>,
	): Promise<T> {
		const orig = fsPromises.rename;
		fsPromises.rename = patch(orig);
		syncBuiltinESMExports();
		try {
			return await run();
		} finally {
			fsPromises.rename = orig;
			syncBuiltinESMExports();
		}
	}

	it("a parked writer cannot delete a session reopened in another bundle of the same process", async () => {
		const session = sessionBundle().contract;
		const other = sessionBundle().contract;
		const parent = session.create({ cwd: scratch.dir });
		const paths = sessionPaths(parent);
		throws(() => session.deleteSession(parent.id), /currently open/);
		throws(() => other.deleteSession(parent.id), /may still be open/);
		const turn = session.append({ parentId: null, kind: "user", payload: {} });
		session.fork(turn.id);
		other.resume(parent.id);
		throws(() => session.deleteSession(parent.id), /may still be open/);
		await session.close();
		strictEqual(readJson(paths.meta).endedAt, null);
		ok(existsSync(liveRecordPath(parent.id)));
		other.append({ parentId: turn.id, kind: "assistant", payload: {} });
		await other.close();
		session.deleteSession(parent.id);
		strictEqual(existsSync(dirname(paths.meta)), false);
	});

	it("a parked writer cannot release another process's stamp or heartbeat", async () => {
		const session = sessionBundle().contract;
		for (const evidence of ["stamp", "heartbeat"]) {
			const parent = session.create({ cwd: scratch.dir });
			const { meta } = sessionPaths(parent);
			const live = liveRecordPath(parent.id);
			const turn = session.append({ parentId: null, kind: "user", payload: {} });
			session.fork(turn.id);
			const owner = { host: hostname(), pid: process.ppid, birth: null };
			const p = evidence === "stamp" ? meta : live;
			const claimed = JSON.stringify({ ...readJson(p), ...(evidence === "stamp" ? { owner } : owner) });
			writeFileSync(p, claimed);
			throws(() => session.deleteSession(parent.id), /may still be open/);
			await session.close();
			strictEqual(readFileSync(p, "utf8"), claimed);
			ok(existsSync(meta));
		}
	});

	it("refuses deletion during close publication, then tombstones the finished ledger", async () => {
		const session = sessionBundle().contract;
		const parent = session.create({ cwd: scratch.dir });
		const paths = sessionPaths(parent);
		const turn = session.append({ parentId: null, kind: "user", payload: {} });
		const refused: string[] = [];
		await withRenamePatch(
			(orig) => async (from, to) => {
				if (to === paths.meta) {
					throws(() => session.deleteSession(parent.id, { keepFiles: true }), /may still be open/);
					refused.push(to);
				}
				await orig(from, to);
			},
			async () => {
				session.fork(turn.id);
				await session.close();
			},
		);
		deepStrictEqual(refused, [paths.meta]);
		session.deleteSession(parent.id, { keepFiles: true });
		strictEqual(existsSync(paths.meta), false);
		ok(existsSync(paths.current));
		ok(existsSync(join(dirname(paths.meta), "meta.deleted.json")));
	});

	it("a prepared checkpoint cannot recreate a deleted parent", async () => {
		const session = sessionBundle().contract;
		const parent = session.create({ cwd: scratch.dir });
		const paths = sessionPaths(parent);
		const turn = session.append({ parentId: null, kind: "user", payload: {} });
		const checkpoint = session.checkpoint("before fork");
		await Promise.resolve();
		session.fork(turn.id);
		session.deleteSession(parent.id);
		await checkpoint;
		await session.close();
		strictEqual(existsSync(dirname(paths.meta)), false);
		strictEqual(existsSync(liveRecordPath(parent.id)), false);
	});
});
