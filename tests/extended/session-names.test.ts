// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DomainContext } from "../../src/core/domain-loader.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { parseSessionEntries } from "../../src/domains/session/archive-readers.js";
import { removeSessionAtRest, renameSessionAtRest, sessionRemovalRefusal } from "../../src/domains/session/at-rest.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { listSessionListing, listSessionsForCwd, resolveSessionIdForCwd } from "../../src/domains/session/history.js";
import type { SessionEntry, SessionMeta } from "../../src/domains/session/index.js";
import { resolveSessionTarget, suggestSessionName } from "../../src/domains/session/names.js";
import {
	CURRENT_SESSION_FORMAT_VERSION,
	cwdHash,
	openSession,
	readSessionMeta,
	sessionPaths,
	UnreadableSessionError,
} from "../../src/engine/session.js";
import type { OverlayHandle, TUI } from "../../src/engine/tui.js";
import { createChatPanel } from "../../src/interactive/chat-panel.js";
import { buildFooterDashboard } from "../../src/interactive/footer/dashboard.js";
import { createOverlaySessionLifecycle } from "../../src/interactive/overlay-session-lifecycle.js";
import type { OverlayTransitions } from "../../src/interactive/overlay-transitions.js";
import type { OpenSessionOverlayDeps } from "../../src/interactive/overlays/session-selector.js";
import { renameCurrentSession } from "../../src/interactive/session-rename.js";
import { liveRecordPath, liveSessionsDir } from "../../src/lib/heartbeat/heartbeat.js";
import { SessionLiveError } from "../../src/lib/heartbeat/live-owner.js";
import { parseSlashCommand } from "../../src/session-control/slash-commands.js";
import type { AskUserResult } from "../../src/tools/ask-user.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function createSession() {
	return createSessionBundle({ bus: { emit() {} } } as unknown as DomainContext).contract;
}

const entries: SessionEntry[] = [
	{
		kind: "message",
		turnId: "user",
		parentTurnId: null,
		timestamp: "2026-11-01T12:00:00Z",
		role: "user",
		payload: { text: "Repair checkpoint output for the particle solver" },
	},
];

test("saved names survive reopen and a child rename preserves the parent's transcript and route", async (t) => {
	const env = await isolatePancodeEnv("session-names-");
	const session = createSession();
	t.after(async () => {
		await session.close();
		env.restore();
	});
	const original = session.create({ cwd: env.dir, connection: "gateway", model: "solver" });
	const user = session.append({ parentId: null, kind: "user", payload: { text: "Fix checkpoint output" } });
	const assistant = session.append({ parentId: user.id, kind: "assistant", payload: { text: "Investigating" } });
	const conversation = session.readEntries().filter((entry) => entry.kind === "message");
	session.setName("my-experiment");
	assert.equal(session.current()?.name, "my-experiment");
	const footer = buildFooterDashboard({
		providers: { list: () => [] } as never,
		resolveCurrentBranch: async () => null,
		getSessionInfo: () => ({ id: session.current()?.id ?? null, name: session.current()?.name ?? null, turns: 1 }),
	});
	try {
		assert.ok(footer.view.render(120).length >= 1);
	} finally {
		footer.dispose();
	}

	assert.equal(session.current()?.id, original.id);
	assert.equal(session.current()?.connection, "gateway");
	assert.equal(session.current()?.model, "solver");
	assert.deepEqual(
		session.readEntries().filter((entry) => entry.kind === "message"),
		conversation,
	);
	await session.close();
	assert.equal(listSessionsForCwd(env.dir).find((meta) => meta.id === original.id)?.name, "my-experiment");
	assert.equal(session.resume(original.id).name, "my-experiment");
	const child = session.fork(assistant.id);
	assert.equal(child.name, "my-experiment");
	assert.equal(JSON.parse(readFileSync(sessionPaths(child).meta, "utf8")).name, "my-experiment");
	const parentPath = sessionPaths(original).current;
	const parentBytes = readFileSync(parentPath, "utf8");
	session.setName("child-experiment");
	assert.equal(session.current()?.id, child.id);
	assert.equal(session.current()?.name, "child-experiment");
	assert.equal(readFileSync(parentPath, "utf8"), parentBytes);
	assert.equal(listSessionsForCwd(env.dir).find((meta) => meta.id === original.id)?.name, "my-experiment");
	assert.deepEqual(
		session.readEntries().filter((entry) => entry.kind === "message"),
		conversation,
	);
	assert.equal(session.current()?.connection, "gateway");
	assert.equal(session.current()?.model, "solver");
});

test("rename parsing accepts full names and refuses explicit empty names", () => {
	assert.deepEqual(parseSlashCommand("/rename"), { kind: "rename" });
	for (const input of ["/rename my experiment", '/rename "my experiment"']) {
		assert.deepEqual(parseSlashCommand(input), { kind: "rename", name: "my experiment" });
	}
	for (const input of ['/rename ""', "/rename ''", '/rename "   "', "/rename   "]) {
		const command = parseSlashCommand(input);
		assert.equal(command.kind, "usage-error");
		if (command.kind === "usage-error") assert.match(command.reason ?? "", /empty or whitespace/);
	}
	assert.deepEqual(parseSlashCommand("/resume my experiment"), { kind: "resume", target: "my experiment" });
});

test("a local suggestion writes only after operator confirmation and rejects stale or automatic answers", async () => {
	let current = { id: "original" } as SessionMeta;
	const saved: string[] = [];
	let answer!: (result: AskUserResult) => void;
	let question = "";
	const deps = {
		session: {
			current: () => current,
			setName: (name: string) => {
				saved.push(name);
			},
		},
		entries: () => entries,
		leaf: () => "user",
		confirm: async (questions: ReadonlyArray<{ question: string }>) => {
			question = questions[0]?.question ?? "";
			return new Promise<AskUserResult>((resolve) => {
				answer = resolve;
			});
		},
		notice: () => {},
		refresh: () => {},
	};
	assert.equal(suggestSessionName(entries), "Repair checkpoint output for the particle solver");
	let pending = renameCurrentSession(deps);
	assert.match(question, /Repair checkpoint output/);
	assert.deepEqual(saved, []);
	answer({ answers: [{ question, answer: "Confirm" }] });
	await pending;
	assert.deepEqual(saved, ["Repair checkpoint output for the particle solver"]);
	for (const result of [
		{ answers: [], cancelled: true },
		{ answers: [{ question, answer: "Cancel" }] },
		{ answers: [{ question, answer: "Confirm", auto: true }] },
	] satisfies AskUserResult[]) {
		pending = renameCurrentSession(deps);
		answer(result);
		await pending;
	}
	pending = renameCurrentSession(deps);
	current = { id: "child" } as SessionMeta;
	answer({ answers: [{ question, answer: "Confirm" }] });
	await pending;
	await renameCurrentSession(deps, "   ");
	assert.equal(saved.length, 1);
});

test("resume names resolve exactly while ID lookups keep precedence", () => {
	const sessions = [
		{ id: "abc-one", name: "experiment" },
		{ id: "abc-two", name: "duplicate" },
		{ id: "def-three", name: "duplicate" },
		{ id: "ghi-four", name: "abc-one" },
		{ id: "jkl-five", name: "abc" },
		{ id: "mno-six", name: "def" },
	];
	assert.deepEqual(resolveSessionTarget(sessions, "experiment"), { id: "abc-one" });
	assert.deepEqual(resolveSessionTarget(sessions, "abc-one"), { id: "abc-one" });
	assert.deepEqual(resolveSessionTarget(sessions, "def"), { id: "def-three" });
	assert.deepEqual(resolveSessionTarget(sessions, "abc"), { miss: "abc matches 2 sessions: abc-one, abc-two" });
	assert.deepEqual(resolveSessionTarget(sessions, "duplicate"), {
		miss: "duplicate matches 2 sessions: abc-two, def-three",
	});
	assert.deepEqual(resolveSessionTarget(sessions, "exper"), { miss: "no session matches exper" });
});

test("a named resume resolves ids and prefixes from metadata and orders an ambiguous prefix by activity", async (t) => {
	const env = await isolatePancodeEnv("session-resolve-id-");
	t.after(() => env.restore());
	const cwd = join(env.dir, "project");
	const write = (id: string, at: string, ledger: boolean) => {
		const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd), id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "meta.json"),
			JSON.stringify({
				id,
				cwd,
				cwdHash: cwdHash(cwd),
				createdAt: at,
				endedAt: at,
				pancodeVersion: "0.9.2",
				sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
			}),
		);
		// A directory where the ledger belongs throws on any read, so these lookups prove no ledger is parsed.
		if (!ledger) mkdirSync(join(dir, "current.jsonl"));
		else
			writeFileSync(
				join(dir, "current.jsonl"),
				`${JSON.stringify({ type: "session", version: CURRENT_SESSION_FORMAT_VERSION, id, timestamp: at, cwd })}\n${JSON.stringify({ ...entries[0], timestamp: at })}\n`,
			);
	};
	write("def-newer", "2026-11-01T12:00:00Z", true);
	write("def-older", "2026-11-01T09:00:00Z", true);
	assert.deepEqual(resolveSessionIdForCwd(cwd, "def"), { ambiguous: ["def-newer", "def-older"] });
	write("abc", "2026-11-01T10:00:00Z", false);
	write("abc-one", "2026-11-01T11:00:00Z", false);
	write("ghi-only", "2026-11-01T08:00:00Z", false);
	assert.equal(resolveSessionIdForCwd(cwd, "abc"), "abc", "an exact id wins over the ids it prefixes");
	assert.equal(resolveSessionIdForCwd(cwd, "ghi"), "ghi-only");
	assert.equal(resolveSessionIdForCwd(cwd, "zzz"), "zzz", "no match passes the input on for the resume to refuse");
});

test("resume uses a unique saved name directly and opens a filtered picker for duplicate names", async (t) => {
	const env = await isolatePancodeEnv("resume-names-");
	const session = createSession();
	t.after(async () => {
		await session.close();
		env.restore();
	});
	const first = session.create({ cwd: env.dir });
	session.setName("my experiment");
	const second = session.create({ cwd: env.dir });
	session.setName("duplicate");
	session.create({ cwd: env.dir });
	session.setName("duplicate");
	let query: string | undefined;
	let opened = 0;
	let lastPickerDeps: OpenSessionOverlayDeps | undefined;
	let scans = 0;
	const origListing = session.listing?.bind(session);
	const origHistory = session.history.bind(session);
	session.listing = () => {
		scans++;
		return origListing ? origListing() : { sessions: [...origHistory()], unreadable: [] };
	};
	session.history = () => {
		scans++;
		return origHistory();
	};
	const takeScans = () => {
		const count = scans;
		scans = 0;
		return count;
	};
	const transitions: OverlayTransitions = {
		state: "closed",
		handle: null,
		showPermission: () => false,
		close: () => {
			transitions.state = "closed";
		},
	};
	const lifecycle = createOverlaySessionLifecycle({
		tui: {} as TUI,
		transitions,
		session,
		chatPanel: createChatPanel(),
		chat: {
			cancel() {},
			isStreaming: () => false,
			resetForSession() {},
			whenSettled: async () => {},
			extractHandoff: async () => ({ status: "failed", reason: "unused" }),
		},
		resetTranscript() {},
		readStructuredEntries: () => [],
		getSlashNotice: () => () => {},
		announceTaskMemorySeedOffer() {},
		refreshFooter() {},
		requestRender() {},
		stderr() {},
		notify() {},
		openSessionOverlay: (_tui, deps) => {
			opened++;
			query = deps.initialQuery;
			lastPickerDeps = deps;
			return { hide() {}, focus() {} } as OverlayHandle;
		},
	});
	lifecycle.openResume("my experiment");
	await Promise.resolve();
	assert.equal(session.current()?.id, first.id);
	assert.equal(opened, 0);
	assert.equal(takeScans(), 1, "direct /resume <name> scans once");
	lifecycle.openResume("duplicate");
	assert.equal(opened, 1);
	assert.equal(query, "duplicate");
	assert.ok(lastPickerDeps?.listing !== undefined, "filtered picker receives the pre-read listing");
	assert.equal(session.current()?.id, first.id);
	assert.notEqual(session.current()?.id, second.id);
	lastPickerDeps?.onResume(second.id);
	await Promise.resolve();
	assert.equal(session.current()?.id, second.id);
	assert.equal(takeScans(), 1, "ambiguous /resume opening picker and selecting scans once");
	transitions.close();
	lifecycle.openResume();
	lastPickerDeps?.onResume(first.id);
	await Promise.resolve();
	assert.equal(session.current()?.id, first.id);
	assert.equal(takeScans(), 1, "bare /resume opening picker and selecting scans once");
});

test("a CLI fork names its child at creation, never writes the parent, and blocks removal while live or forked (SPEC L3)", async (t) => {
	const env = await isolatePancodeEnv("session-at-rest-");
	const session = createSession();
	t.after(async () => {
		await session.close();
		env.restore();
	});
	const parent = session.create({ cwd: env.dir, connection: "gateway", model: "solver" });
	const user = session.append({ parentId: null, kind: "user", payload: { text: "Fix checkpoint output" } });
	session.append({ parentId: user.id, kind: "assistant", payload: { text: "Investigating" } });
	await session.close();
	const parentFile = readFileSync(sessionPaths(parent).current, "utf8");
	const parentMeta = readFileSync(sessionPaths(parent).meta, "utf8");

	const child = session.forkFrom(parent.id, { name: "beta" });
	assert.equal(child.name, "beta");
	assert.equal(child.parentSessionId, parent.id);
	assert.equal(JSON.parse(readFileSync(sessionPaths(child).meta, "utf8")).name, "beta", "the name is part of creation");
	await session.close();
	assert.equal(readFileSync(sessionPaths(parent).current, "utf8"), parentFile, "the parent ledger is untouched");
	assert.equal(readFileSync(sessionPaths(parent).meta, "utf8"), parentMeta, "the parent meta is untouched");
	assert.equal(resolveSessionIdForCwd(env.dir, "beta"), child.id, "a resume target resolves by name");

	assert.equal(renameSessionAtRest(parent.id, "alpha"), null);
	assert.equal(listSessionsForCwd(env.dir).find((meta) => meta.id === parent.id)?.name, "alpha");
	assert.deepEqual(sessionRemovalRefusal(parent.id), { kind: "children", children: [child.id] });

	// Another live process on this host holds the parent: the registry alone is enough to refuse.
	const now = new Date().toISOString();
	mkdirSync(liveSessionsDir(), { recursive: true });
	writeFileSync(
		liveRecordPath(parent.id),
		`${JSON.stringify({ schema: 1, id: parent.id, cwd: env.dir, cwdHash: cwdHash(env.dir), host: hostname(), pid: process.ppid, birth: null, startedAt: now, at: now, surface: "run", version: "0.0.0", user: "u" })}\n`,
	);
	assert.equal(sessionRemovalRefusal(parent.id)?.kind, "live");
	// A resume refuses with the typed error whose C17 slug a run carries to its exit-2 cause (SPEC L3, 6.7).
	assert.throws(
		() => session.resume(parent.id),
		(error: unknown) => error instanceof SessionLiveError && error.slug === "session_live",
	);
	assert.equal(renameSessionAtRest(parent.id, "gamma")?.pid, process.ppid);
	// session compact refuses the held session before it boots anything (SPEC L3c).
	const compactScript = `process.chdir(${JSON.stringify(env.dir)}); process.argv = [process.execPath, "pancode", "session", "compact", ${JSON.stringify(parent.id)}, "--json"]; await import(${JSON.stringify(join(process.cwd(), "src/cli/index.ts"))});`;
	const refused = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", compactScript], {
		env: process.env,
		encoding: "utf8",
	});
	assert.equal(refused.status, 1, refused.stderr);
	assert.equal(JSON.parse(refused.stdout).error.code, "session_live");
	assert.throws(() => session.resume(parent.id), new RegExp(`${process.ppid}`));
	assert.equal(session.forkFrom(parent.id).parentSessionId, parent.id, "a live parent can still be forked");
	await session.close();

	// The owner died: terminate --force releases the record and points at the resume flag, not the retired alias.
	writeFileSync(
		liveRecordPath(parent.id),
		`${JSON.stringify({ schema: 1, id: parent.id, cwd: env.dir, cwdHash: cwdHash(env.dir), host: hostname(), pid: 99_999_999, birth: null, startedAt: now, at: now, surface: "run", version: "0.0.0", user: "u" })}\n`,
	);
	const script = `process.argv = [process.execPath, "pancode", "session", "terminate", ${JSON.stringify(parent.id)}, "--force", "--json"]; await import(${JSON.stringify(join(process.cwd(), "src/cli/index.ts"))});`;
	const terminated = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
		env: process.env,
		encoding: "utf8",
	});
	assert.equal(terminated.status, 0, terminated.stderr);
	assert.match(terminated.stdout, new RegExp(`pancode run --resume ${parent.id}`));
	assert.doesNotMatch(terminated.stdout, /run --session/);
	rmSync(liveRecordPath(parent.id), { force: true });

	removeSessionAtRest(child.id);
	assert.equal(
		listSessionsForCwd(env.dir).some((meta) => meta.id === child.id),
		false,
	);
});

test("unreadable sessions across all failure classes never break listing, obey removal refusals, and delete without parsing", async (t) => {
	const env = await isolatePancodeEnv("session-unreadable-");
	const session = createSession();
	t.after(async () => {
		await session.close();
		env.restore();
	});
	const cwd = env.dir;
	const good = session.create({ cwd, connection: "gateway", model: "solver" });
	const u = session.append({ parentId: null, kind: "user", payload: { text: "Keep this session readable" } });
	session.append({ parentId: u.id, kind: "assistant", payload: { text: "Still readable." } });
	await session.close();

	const bucket = join(pancodeStateDir(), "sessions", cwdHash(cwd));
	const baseMeta = (id: string, extra: Record<string, unknown> = {}) => ({
		id,
		cwd,
		cwdHash: cwdHash(cwd),
		createdAt: "2026-11-28T10:00:00.000Z",
		endedAt: "2026-11-28T10:05:00.000Z",
		model: "solver",
		connection: "gateway",
		pancodeVersion: "0.9.1",
		piMonoVersion: "1.5.2",
		platform: "linux",
		nodeVersion: process.version,
		sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
		...extra,
	});
	const writeLedger = (id: string, meta: string, ledgerLines?: unknown[]) => {
		const dir = join(bucket, id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "meta.json"), meta);
		if (ledgerLines !== undefined) {
			writeFileSync(join(dir, "current.jsonl"), `${ledgerLines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		}
		return dir;
	};
	const header = (id: string) => ({
		type: "session",
		version: CURRENT_SESSION_FORMAT_VERSION,
		id,
		timestamp: "2026-11-28T10:00:00.000Z",
		cwd,
	});

	// 1. 0.9.1 modelChange with retired target field
	writeLedger("bad-modelchange", JSON.stringify(baseMeta("bad-modelchange")), [
		header("bad-modelchange"),
		{
			kind: "modelChange",
			turnId: "mc-1",
			parentTurnId: null,
			timestamp: "2026-11-28T10:01:00.000Z",
			provider: "openai-codex",
			modelId: "gpt-6-luna",
			target: "SECRET_OLD_TARGET",
		},
	]);
	// 2. 0.9.1 contextEviction with retired anchor.route.targetId field
	writeLedger("bad-eviction", JSON.stringify(baseMeta("bad-eviction")), [
		header("bad-eviction"),
		{
			kind: "contextEviction",
			basis: "request-context",
			turnId: "ev-1",
			parentTurnId: null,
			timestamp: "2026-11-28T10:02:00.000Z",
			policyId: "p1",
			trigger: "pressure",
			evicted: [],
			tokensBefore: 100,
			tokensAfter: 50,
			pressureBefore: 0.8,
			snapshotIdBefore: null,
			anchor: {
				tokens: 50,
				sys: 10,
				tools: 10,
				route: { targetId: "SECRET_ROUTE_TARGET", runtimeId: "r", wireModelId: "m", modelKey: "k" },
			},
		},
	]);
	// 3. Malformed meta.json containing secret text that must never leak into reasons
	writeLedger("bad-meta", "{ invalid json SECRET_META_TOKEN");
	// 4. Older sessionFormatVersion (must not promote current.jsonl.tmp when listed)
	const oldDir = writeLedger(
		"bad-format",
		JSON.stringify(baseMeta("bad-format", { sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION - 1 })),
	);
	writeFileSync(join(oldDir, "current.jsonl.tmp"), `${JSON.stringify(header("bad-format"))}\n`);
	// 5. Pre-0.9.0 format-7 session missing pancodeVersion (clioCoderVersion only)
	const { pancodeVersion: _pv, ...withoutPancodeVersion } = baseMeta("bad-no-pv");
	writeLedger("bad-no-pv", JSON.stringify({ ...withoutPancodeVersion, clioCoderVersion: "0.8.5-dev" }), [
		header("bad-no-pv"),
	]);
	// 6. Missing sessionFormatVersion (must not bypass listing while open refuses it)
	const { sessionFormatVersion: _sfv, ...withoutFormatVersion } = baseMeta("bad-no-sfv");
	writeLedger("bad-no-sfv", JSON.stringify(withoutFormatVersion), [header("bad-no-sfv")]);
	// 7. Ledger without a session header (must agree between listing and opening)
	writeLedger("bad-no-hdr", JSON.stringify(baseMeta("bad-no-hdr")), [
		{
			kind: "message",
			turnId: "u-1",
			parentTurnId: null,
			timestamp: "2026-11-28T10:03:00.000Z",
			role: "user",
			payload: { text: "missing header" },
		},
	]);

	// listSessionsForCwd returns ONLY readable sessions (so report --last and --resume prefixes ignore unreadable ones).
	const readableOnly = listSessionsForCwd(cwd);
	assert.deepEqual(
		readableOnly.map((meta) => meta.id),
		[good.id],
	);
	const listed = listSessionListing(cwd);
	assert.deepEqual(
		listed.sessions.map((meta) => meta.id),
		[good.id],
	);
	const byId = new Map(listed.unreadable.map((entry) => [entry.id, entry]));
	assert.deepEqual([...byId.keys()].sort(), [
		"bad-eviction",
		"bad-format",
		"bad-meta",
		"bad-modelchange",
		"bad-no-hdr",
		"bad-no-pv",
		"bad-no-sfv",
	]);
	assert.match(byId.get("bad-modelchange")?.reason ?? "", /invalid modelChange entry/u);
	assert.match(byId.get("bad-eviction")?.reason ?? "", /invalid contextEviction entry/u);
	assert.equal(byId.get("bad-meta")?.reason, "session metadata is malformed");
	assert.match(byId.get("bad-format")?.reason ?? "", /unsupported format version/u);
	assert.equal(byId.get("bad-no-pv")?.reason, "session metadata has no PanCode version");
	assert.match(byId.get("bad-no-sfv")?.reason ?? "", /unsupported format version \(expected 7, got none\)/u);
	assert.equal(byId.get("bad-no-hdr")?.reason, "session ledger has no session header");
	assert.throws(
		() => readSessionMeta("bad-no-pv"),
		(err: unknown) =>
			err instanceof UnreadableSessionError &&
			err.reason === "session metadata has no PanCode version" &&
			/pancode session remove bad-no-pv/u.test(err.message),
	);
	assert.throws(
		() => openSession("bad-no-sfv"),
		(err: unknown) =>
			err instanceof UnreadableSessionError &&
			/unsupported format version/u.test(err.reason) &&
			/pancode session remove bad-no-sfv/u.test(err.message),
	);
	assert.throws(
		() => session.resume("bad-no-pv"),
		(err: unknown) =>
			err instanceof UnreadableSessionError &&
			err.reason === "session metadata has no PanCode version" &&
			/pancode session remove bad-no-pv/u.test(err.message),
	);
	assert.equal(
		readFileSync(join(oldDir, "current.jsonl.tmp"), "utf8").length > 0,
		true,
		"listing an unsupported format version leaves current.jsonl.tmp untouched",
	);
	assert.doesNotMatch(
		JSON.stringify(listed.unreadable),
		/SECRET_OLD_TARGET|SECRET_ROUTE_TARGET|SECRET_META_TOKEN/u,
		"fixed-category reasons never leak ledger or metadata content",
	);

	// CLI history (plain and JSON, plus --all-projects) and show <good> survive; show <bad> gives the true remedy.
	const runCli = (args: string[]) => {
		const script = `process.chdir(${JSON.stringify(cwd)}); process.argv = [process.execPath, "pancode", ...${JSON.stringify(args)}]; await import(${JSON.stringify(join(process.cwd(), "src/cli/index.ts"))});`;
		return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
			env: process.env,
			encoding: "utf8",
		});
	};
	const histText = runCli(["session", "history"]);
	assert.equal(histText.status, 0, histText.stderr);
	assert.match(histText.stdout, new RegExp(good.id));
	for (const id of [
		"bad-modelchange",
		"bad-eviction",
		"bad-meta",
		"bad-format",
		"bad-no-pv",
		"bad-no-sfv",
		"bad-no-hdr",
	]) {
		assert.match(histText.stdout, new RegExp(`unreadable ${id}:.*pancode session remove ${id}`));
	}
	assert.doesNotMatch(histText.stdout, /Remove or compact/u);
	const histJson = runCli(["session", "history", "--all-projects", "--json"]);
	assert.equal(histJson.status, 0, histJson.stderr);
	const doc = JSON.parse(histJson.stdout) as {
		sessions: Array<{ id: string }>;
		unreadable: Array<{ id: string; path: string; reason: string }>;
	};
	assert.deepEqual(
		doc.sessions.map((row) => row.id),
		[good.id],
	);
	assert.deepEqual(doc.unreadable.map((row) => row.id).sort(), [
		"bad-eviction",
		"bad-format",
		"bad-meta",
		"bad-modelchange",
		"bad-no-hdr",
		"bad-no-pv",
		"bad-no-sfv",
	]);
	const showGood = runCli(["session", "show", good.id, "--json"]);
	assert.equal(showGood.status, 0, showGood.stderr);
	const showBad = runCli(["session", "show", "bad-eviction"]);
	assert.equal(showBad.status, 1);
	assert.match(showBad.stderr, /session ledger contains an unreadable entry \(invalid contextEviction entry\)/u);
	assert.match(showBad.stderr, /pancode session remove bad-eviction/u);
	assert.doesNotMatch(showBad.stderr, /compact/u);
	const showNoPv = runCli(["session", "show", "bad-no-pv"]);
	assert.equal(showNoPv.status, 1);
	assert.match(showNoPv.stderr, /session metadata has no PanCode version/u);
	assert.match(showNoPv.stderr, /pancode session remove bad-no-pv/u);

	// Removal refusals hold for unreadable sessions: ownerless unended, live owner, and child forks.
	writeLedger("bad-unended", JSON.stringify(baseMeta("bad-unended", { endedAt: null })), [
		header("bad-unended"),
		{ bad: 1 },
	]);
	assert.deepEqual(sessionRemovalRefusal("bad-unended"), { kind: "unended" });
	assert.equal(runCli(["session", "remove", "bad-unended", "--yes"]).status, 1);

	const now = new Date().toISOString();
	mkdirSync(liveSessionsDir(), { recursive: true });
	writeFileSync(
		liveRecordPath("bad-meta"),
		`${JSON.stringify({ schema: 1, id: "bad-meta", cwd, cwdHash: cwdHash(cwd), host: hostname(), pid: process.ppid, birth: null, startedAt: now, at: now, surface: "run", version: "0.0.0", user: "u" })}\n`,
	);
	assert.equal(sessionRemovalRefusal("bad-meta")?.kind, "live");
	assert.equal(runCli(["session", "remove", "bad-meta", "--yes"]).status, 1);
	rmSync(liveRecordPath("bad-meta"), { force: true });

	writeLedger("bad-child", JSON.stringify(baseMeta("bad-child", { parentSessionId: "bad-eviction" })), [
		header("bad-child"),
	]);
	assert.deepEqual(sessionRemovalRefusal("bad-eviction"), { kind: "children", children: ["bad-child"] });
	assert.equal(runCli(["session", "remove", "bad-eviction", "--yes"]).status, 1);
	assert.equal(runCli(["session", "remove", "bad-child", "--yes"]).status, 0);

	// Removing each unreadable class succeeds without parsing current.jsonl (prove with a directory at current.jsonl).
	const dirLedgerDir = writeLedger("bad-dir-ledger", JSON.stringify(baseMeta("bad-dir-ledger")));
	mkdirSync(join(dirLedgerDir, "current.jsonl"));
	for (const id of [
		"bad-modelchange",
		"bad-eviction",
		"bad-meta",
		"bad-format",
		"bad-no-pv",
		"bad-no-sfv",
		"bad-no-hdr",
		"bad-dir-ledger",
	]) {
		const removed = runCli(["session", "remove", id, "--yes", "--json"]);
		assert.equal(removed.status, 0, `${id}: ${removed.stderr}`);
		assert.deepEqual(JSON.parse(removed.stdout), { version: 1, sessionId: id, removed: true });
	}
	assert.deepEqual(
		listSessionListing(cwd).unreadable.map((entry) => entry.id),
		["bad-unended"],
	);
	assert.deepEqual(
		listSessionsForCwd(cwd).map((meta) => meta.id),
		[good.id],
	);

	// TUI overlay lifecycle refuses opening an unreadable session cleanly and stays on the current session.
	const openCurrent = session.create({ cwd });
	const notices: Array<{ level: string; text: string }> = [];
	const transitions: OverlayTransitions = {
		state: "closed",
		handle: null,
		showPermission: () => false,
		close: () => {
			transitions.state = "closed";
		},
	};
	const lifecycle = createOverlaySessionLifecycle({
		tui: {} as TUI,
		transitions,
		session,
		chatPanel: createChatPanel(),
		chat: {
			cancel() {},
			isStreaming: () => false,
			resetForSession() {},
			whenSettled: async () => {},
			extractHandoff: async () => ({ status: "failed", reason: "unused" }),
		},
		resetTranscript() {},
		readStructuredEntries: () => [],
		getSlashNotice: () => (level, text) => notices.push({ level, text }),
		announceTaskMemorySeedOffer() {},
		refreshFooter() {},
		requestRender() {},
		stderr() {},
		notify() {},
	});
	lifecycle.openResume("bad-unended");
	assert.equal(session.current()?.id, openCurrent.id, "failed unreadable open keeps the current session");
	assert.equal(notices.at(-1)?.level, "error");
	assert.match(notices.at(-1)?.text ?? "", /pancode session remove bad-unended/u);
	assert.doesNotMatch(notices.at(-1)?.text ?? "", /compact/u);

	// archive-readers parseSessionEntries uses the same true remedy without compact.
	const archive = parseSessionEntries(
		'{"kind":"modelChange","turnId":"t","parentTurnId":null,"timestamp":"2026-01-01T00:00:00Z","provider":"p","modelId":"m","target":"old"}\n',
		"/state/sessions/h/bad-091/current.jsonl",
	);
	assert.equal(archive.errors.length, 1);
	assert.match(archive.errors[0] ?? "", /pancode session remove bad-091/u);
	assert.doesNotMatch(archive.errors[0] ?? "", /compact/u);
});
