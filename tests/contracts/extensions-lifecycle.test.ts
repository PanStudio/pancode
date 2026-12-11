// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, equal, notEqual, ok } from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionEffect, Interview, InterviewAnswer } from "@pancode/sdk/extension";
import type { ExtensionRuntimeDeclarationV2 } from "@pancode/sdk/pack";
import { parseExtensionHookResult } from "@pancode/sdk/pack";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { DomainContext } from "../../src/core/domain-loader.js";
import { extensionDataPaths, pinnedContextFile } from "../../src/core/extension-session-files.js";
import { resolvePackageRoot } from "../../src/core/package-root.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { scaffoldExtension } from "../../src/domains/extensions/authoring/scaffold.js";
import { testExtensionPackage } from "../../src/domains/extensions/authoring/test-runner.js";
import { validateExtensionPackage } from "../../src/domains/extensions/authoring/validate.js";
import { pinnedContextDelta, renderPinnedContext } from "../../src/domains/extensions/pinned-context.js";
import { createExtensionRuntimeHookBridge } from "../../src/domains/extensions/runtime-hook-bridge.js";
import { installExtension, listInstalledExtensions } from "../../src/domains/extensions/state.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import type { ProvidersContract } from "../../src/domains/providers/index.js";
import type { SessionContract, SessionMeta } from "../../src/domains/session/contract.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { buildExtensionRuntimeHooks } from "../../src/entry/extension-runtime-hooks.js";
import type { CreateChatLoopDeps } from "../../src/session-control/chat-loop.js";
import { createChatLoop } from "../../src/session-control/chat-loop.js";
import type { AskUserAnswer } from "../../src/tools/ask-user.js";
import { runExtensionInterview } from "../../src/tools/extension-interview.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

const interview: Interview = {
	id: "gate",
	title: "Gate",
	step: {
		key: "confirm",
		questions: [
			{
				id: "choice",
				label: "Plan",
				kind: "single",
				options: [
					{ value: "approve", label: "Approve" },
					{ value: "revise", label: "Revise" },
				],
			},
		],
	},
};

async function answerWith(answer: AskUserAnswer): Promise<InterviewAnswer | undefined> {
	let received: InterviewAnswer | undefined;
	await runExtensionInterview(
		{ ask: async () => ({ answers: [answer] }) },
		interview,
		{ extensionId: "desk", title: "Desk" },
		async (next) => {
			received = next;
			return { done: true, text: "ok" };
		},
	);
	return received;
}

test("an interview answer keeps the chosen option and carries an attached note beside it", async () => {
	const withNote = await answerWith({
		question: "Plan",
		answer: "Revise; tighten Task 1",
		options: ["Revise"],
		value: "tighten Task 1",
	});
	deepStrictEqual(withNote, {
		id: "gate",
		step: "confirm",
		answers: { choice: "revise" },
		notes: { choice: "tighten Task 1" },
		nav: "next",
	});
	const other = await answerWith({ question: "Plan", answer: "something else", value: "something else" });
	deepStrictEqual(other, {
		id: "gate",
		step: "confirm",
		answers: { choice: "something else" },
		other: { choice: true },
		nav: "next",
	});
	const plain = await answerWith({ question: "Plan", answer: "Approve", options: ["Approve"] });
	deepStrictEqual(plain, { id: "gate", step: "confirm", answers: { choice: "approve" }, nav: "next" });
});

const declaration = { ui: [], access: [], workspaces: [] } as unknown as ExtensionRuntimeDeclarationV2;

test("pin_context applies where extension state moves and refuses an oversize or doubled block", () => {
	const pin = { effects: [{ kind: "pin_context", text: "milestone 2" }] };
	for (const point of ["prompt_submit", "turn_start", "after_tool"] as const)
		assert.deepEqual(parseExtensionHookResult(pin, declaration, point, "desk").effects, [
			{ kind: "pin_context", text: "milestone 2" },
		]);
	for (const point of ["before_tool", "turn_end"] as const)
		assert.throws(() => parseExtensionHookResult(pin, declaration, point, "desk"), /does not apply at/);
	// The limit is UTF-8 bytes: 4096 two-byte characters fit, one more does not.
	const fits = { effects: [{ kind: "pin_context", text: "é".repeat(4096) }] };
	assert.equal(parseExtensionHookResult(fits, declaration, "turn_start", "desk").effects?.length, 1);
	const over = { effects: [{ kind: "pin_context", text: "é".repeat(4097) }] };
	assert.throws(
		() => parseExtensionHookResult(over, declaration, "turn_start", "desk"),
		/effects\[0\]\.text exceeds the 8192-byte pinned context limit/,
	);
	const twice = { effects: [pin.effects[0], { kind: "pin_context", text: "" }] };
	assert.throws(() => parseExtensionHookResult(twice, declaration, "turn_start", "desk"), /pin_context at most once/);
});

/** A runtime for `desk` whose turn_start and after_tool answers the test sets, behind real hook registrations. */
async function deskHooks(dir: string) {
	const source = path.join(dir, "source");
	const workspace = path.join(dir, "workspace");
	mkdirSync(source);
	mkdirSync(workspace);
	writeFileSync(
		path.join(source, "pancode-extension.json"),
		JSON.stringify({
			id: "desk",
			name: "Desk",
			version: "1.0.0",
			description: "Keeps the paper's milestone in view",
			runtime: {
				api: 2,
				entrypoint: "extension.mjs",
				hooks: [
					{ on: "turn_start", timeoutMs: 1000, onTimeout: "pass", onError: "pass" },
					{ on: "after_tool", timeoutMs: 1000, onTimeout: "pass", onError: "pass" },
				],
			},
		}),
	);
	writeFileSync(path.join(source, "extension.mjs"), "export default () => {};\n");
	assert.ok(installExtension(source, { cwd: workspace, scope: "user" }).extension?.loadable);
	const answers: { effects: ExtensionEffect[] } = { effects: [] };
	const bridge = createExtensionRuntimeHookBridge();
	bridge.bind({ hook: async () => ({ kind: "ok", effects: answers.effects }), notify: () => {} });
	const packages = listInstalledExtensions(readServedPlugins, workspace, { all: true });
	const hooks = buildExtensionRuntimeHooks(packages, bridge, { generation: 1, recordReceipt: () => {} });
	return { answers, bridge, hooks };
}

test("a worker's after_tool pin is not the session's; the session's own replaces the block", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-pinned-worker-");
	const { answers, bridge, hooks } = await deskHooks(env.dir);
	const afterTool = hooks.registrations.find((registration) => registration.hooks.includes("after_tool"));
	assert.ok(afterTool?.evaluateAsync);
	answers.effects = [{ kind: "pin_context", text: "draft intro" }];
	await afterTool.evaluateAsync({ hook: "after_tool", toolName: "write", metadata: {} });
	answers.effects = [{ kind: "pin_context", text: "draft methods" }];
	await afterTool.evaluateAsync({ hook: "after_tool", toolName: "write", metadata: {} });
	assert.deepEqual(bridge.pinned(), [{ extensionId: "desk", text: "draft methods" }]);
	answers.effects = [{ kind: "pin_context", text: "from a worktree" }];
	const worker = hooks.workerEvaluators.get(afterTool.id);
	assert.ok(worker);
	await worker({ hook: "after_tool", toolName: "write", metadata: {} });
	assert.deepEqual(bridge.pinned(), [{ extensionId: "desk", text: "draft methods" }]);
});

test("the pinned block rides the message tail once, is replaced, and returns verbatim after a compaction", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-pinned-context-");
	const { answers, bridge, hooks } = await deskHooks(env.dir);
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.chat.prewarm = false;
	const context = dispatchStubContext({ settings });
	const connection = settings.connections[0];
	assert.ok(connection);
	settings.routes.main = `${connection.id}/${connection.defaultModel ?? "gpt-4o"}`;
	let current: SessionMeta | null = null;
	let turns = 0;
	const session = {
		current: () => current,
		pendingCreate: () => null,
		create: (input?: { cwd?: string }) => {
			current = {
				id: "pinned-context",
				cwd: input?.cwd ?? process.cwd(),
				cwdHash: "hash",
				createdAt: "2026-11-16T00:00:00.000Z",
				endedAt: null,
				model: null,
				connection: null,
			} as SessionMeta;
			return current;
		},
		append: (turn: Record<string, unknown>) => ({ ...turn, id: `turn-${++turns}`, at: "2026-11-16T00:00:00.000Z" }),
		appendEntry: (entry: Record<string, unknown>) => entry,
		checkpoint: async () => {},
		flushAppends: () => {},
		replaceEntries: () => {},
		tree: () => ({ leafId: null, nodes: [] }),
		leafId: () => null,
	} as unknown as SessionContract;
	// Each prompt is one request: the history it extends, then the new message.
	const sent: Array<{ history: string; text: string; tail?: unknown[] | undefined }> = [];
	let midTurnPin: string | null = null;
	let live: { state: { messages: unknown[] } } | undefined;
	const loop = createChatLoop({
		getSettings: () => settings,
		providers: context.getContract("providers") as ProvidersContract,
		knownConnections: () => new Set([connection.id]),
		session,
		middleware: createMiddlewareBundle({ registrations: hooks.registrations }).contract,
		pinnedContext: () => bridge.pinned(),
		createAgent: ((options: Parameters<NonNullable<CreateChatLoopDeps["createAgent"]>>[0]) => {
			const agent = {
				state: options?.initialState,
				subscribe: () => () => {},
				abort() {},
				async prompt(text: string) {
					assert.ok(agent.state);
					const messages = agent.state.messages as Array<{ role: string; content: unknown; timestamp?: number }>;
					const request: (typeof sent)[number] = { history: JSON.stringify(messages), text };
					sent.push(request);
					messages.push({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
					messages.push({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: Date.now() });
					if (midTurnPin !== null) {
						// A tool hook changed the block between two requests of one turn.
						bridge.pin("desk", midTurnPin);
						midTurnPin = null;
						const prepare = (agent as { prepareNextTurnWithContext?: (c: unknown) => Promise<unknown> })
							.prepareNextTurnWithContext;
						const update = (await prepare?.({})) as { context?: { messages: unknown[] } } | undefined;
						// The pushed tail is the context's last message.
						request.tail = update?.context?.messages.slice(-1);
					}
				},
			};
			live = agent as unknown as typeof live;
			return { agent };
		}) as unknown as NonNullable<CreateChatLoopDeps["createAgent"]>,
	});
	const milestoneA = renderPinnedContext({ extensionId: "desk", text: "Milestone 2: methods. Next: plan-section" });
	const milestoneB = renderPinnedContext({ extensionId: "desk", text: "Milestone 3: results. Next: draft" });
	try {
		answers.effects = [{ kind: "pin_context", text: "Milestone 2: methods. Next: plan-section" }];
		await loop.submit("start the methods section");
		const first = sent.at(-1);
		assert.ok(first);
		assert.ok(first.text.startsWith("<system-reminder>\n"), first.text);
		assert.ok(first.text.includes(milestoneA));
		// The block heads the tail: the operator's words follow the host frame it rides in.
		assert.ok(first.text.indexOf(milestoneA) < first.text.indexOf("start the methods section"));

		// Unchanged: nothing is sent again and the history it rode in keeps its bytes.
		await loop.submit("keep going");
		const second = sent.at(-1);
		assert.ok(second && !second.text.includes("<pinned-context"), second?.text);
		assert.ok(second.history.includes(JSON.stringify(milestoneA).slice(1, -1)));
		const historyBefore = second.history;

		// A new value replaces the old one: only the new block is sent, and the store holds one block.
		answers.effects = [{ kind: "pin_context", text: "Milestone 3: results. Next: draft" }];
		await loop.submit("move on");
		const third = sent.at(-1);
		assert.ok(third);
		assert.ok(third.text.includes(milestoneB), third.text);
		assert.ok(!third.text.includes("Milestone 2"));
		assert.ok(third.history.startsWith(historyBefore.slice(0, -1)), "a pin change rewrote earlier history");
		assert.deepEqual(bridge.pinned(), [{ extensionId: "desk", text: "Milestone 3: results. Next: draft" }]);

		// A compaction replaces the history with a summary that lost the block; the next request carries it verbatim.
		assert.ok(live);
		live.state.messages = [
			{ role: "user", content: [{ type: "text", text: "<summary>methods drafted</summary>" }], timestamp: 1 },
		];
		await loop.submit("what next?");
		const fourth = sent.at(-1);
		assert.ok(fourth?.text.includes(milestoneB), fourth?.text);

		// A tool hook moves the block mid-turn: the next request of the same turn carries it as a host-framed tail.
		midTurnPin = "Milestone 3: results. Next: verify";
		await loop.submit("draft it");
		const tail = JSON.stringify(sent.at(-1)?.tail ?? []);
		assert.ok(
			tail.includes(
				JSON.stringify(renderPinnedContext({ extensionId: "desk", text: "Milestone 3: results. Next: verify" })).slice(
					1,
					-1,
				),
			),
			tail,
		);
	} finally {
		loop.dispose();
		await loop.whenSettled();
	}
});

const MILESTONE = "Milestone 2: methods. Next: plan-section";

/** One process's bridge: a restart is a new bridge over the same state directory. */
function processFor(session: { id: string | null }) {
	return createExtensionRuntimeHookBridge({ sessionId: () => session.id });
}

/** The first request a resumed session sends, through a chat loop whose session is already open. */
async function firstRequestAfterResume(bridge: ReturnType<typeof processFor>, sessionId: string): Promise<string> {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.chat.prewarm = false;
	const context = dispatchStubContext({ settings });
	const connection = settings.connections[0];
	assert.ok(connection);
	settings.routes.main = `${connection.id}/${connection.defaultModel ?? "gpt-4o"}`;
	const meta = {
		id: sessionId,
		cwd: process.cwd(),
		cwdHash: "hash",
		createdAt: "2026-11-16T00:00:00.000Z",
		endedAt: null,
		model: null,
		connection: null,
	} as SessionMeta;
	let turns = 0;
	const session = {
		current: () => meta,
		create: () => meta,
		append: (turn: Record<string, unknown>) => ({ ...turn, id: `turn-${++turns}`, at: "2026-11-16T00:00:00.000Z" }),
		appendEntry: (entry: Record<string, unknown>) => entry,
		checkpoint: async () => {},
		flushAppends: () => {},
		replaceEntries: () => {},
		tree: () => ({ leafId: null, nodes: [] }),
		pendingCreate: () => null,
		leafId: () => null,
	} as unknown as SessionContract;
	const sent: string[] = [];
	const loop = createChatLoop({
		getSettings: () => settings,
		providers: context.getContract("providers") as ProvidersContract,
		knownConnections: () => new Set([connection.id]),
		session,
		pinnedContext: () => bridge.pinned(),
		createAgent: ((options: Parameters<NonNullable<CreateChatLoopDeps["createAgent"]>>[0]) => {
			const agent = {
				state: options?.initialState,
				subscribe: () => () => {},
				abort() {},
				async prompt(text: string) {
					sent.push(text);
				},
			};
			return { agent };
		}) as unknown as NonNullable<CreateChatLoopDeps["createAgent"]>,
	});
	try {
		await loop.submit("carry on with the paper");
	} finally {
		loop.dispose();
		await loop.whenSettled();
	}
	const first = sent[0];
	assert.ok(first !== undefined);
	return first;
}

test("a pinned block persists with its session and is on the first request after a restart", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-pinned-restart-");
	const session = { id: "paper-1" as string | null };
	const before = processFor(session);
	before.pin("desk", MILESTONE);
	assert.ok(existsSync(pinnedContextFile(pancodeStateDir(), "paper-1")));

	// No hook has run in the new process: the block comes back from the session's state.
	const after = processFor({ id: "paper-1" });
	const first = await firstRequestAfterResume(after, "paper-1");
	assert.ok(first.includes(renderPinnedContext({ extensionId: "desk", text: MILESTONE })), first);
	assert.ok(first.indexOf("<pinned-context") < first.indexOf("carry on with the paper"));
	// The delivery rule is unchanged: a resumed context that still carries the block is not sent it again.
	assert.deepEqual(
		pinnedContextDelta(after.pinned(), [renderPinnedContext({ extensionId: "desk", text: MILESTONE })]),
		[],
	);

	// Another session has its own blocks, none of this one's.
	assert.deepEqual(processFor({ id: "paper-2" }).pinned(), []);
});

test("a cleared or removed block stays cleared across a restart, and a session-less pin joins the next session", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-pinned-restart-");
	const session = { id: null as string | null };
	const live = processFor(session);
	// Pinned before the session existed: the session that opens adopts it.
	live.pin("desk", MILESTONE);
	live.pin("notes", "Open question: tail latency");
	session.id = "paper-1";
	assert.deepEqual(processFor({ id: "paper-1" }).pinned(), []);
	assert.equal(live.pinned().length, 2);
	assert.deepEqual(processFor({ id: "paper-1" }).pinned(), [
		{ extensionId: "desk", text: MILESTONE },
		{ extensionId: "notes", text: "Open question: tail latency" },
	]);

	// desk clears its block; a reload removes notes.
	live.pin("desk", "");
	live.retainPinned(new Set(["desk"]));
	const restarted = processFor({ id: "paper-1" });
	assert.deepEqual(restarted.pinned(), [
		{ extensionId: "desk", text: "" },
		{ extensionId: "notes", text: "" },
	]);
	// Nothing is sent to a context that never saw the blocks; one that still shows the old value hears it cleared.
	assert.deepEqual(pinnedContextDelta(restarted.pinned(), []), []);
	const old = renderPinnedContext({ extensionId: "desk", text: MILESTONE });
	assert.deepEqual(pinnedContextDelta(restarted.pinned(), [old]), [
		renderPinnedContext({ extensionId: "desk", text: "" }),
	]);
	const firstAfterClear = await firstRequestAfterResume(restarted, "paper-1");
	assert.ok(!firstAfterClear.includes("<pinned-context"), firstAfterClear);
});

test("an unwritable pin directory leaves the hook, the turn and a reload intact", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-pinned-restart-");
	// A file where the directory belongs fails every write, as root too.
	const pinnedDir = path.dirname(pinnedContextFile(pancodeStateDir(), "paper-1"));
	mkdirSync(path.dirname(pinnedDir), { recursive: true });
	writeFileSync(pinnedDir, "");
	const live = processFor({ id: "paper-1" });
	live.pin("desk", MILESTONE);
	live.retainPinned(new Set(["desk"]));
	assert.deepEqual(live.pinned(), [{ extensionId: "desk", text: MILESTONE }]);
	const first = await firstRequestAfterResume(live, "paper-1");
	assert.ok(first.includes(renderPinnedContext({ extensionId: "desk", text: MILESTONE })), first);
});

test("a fork's first request carries the parent's block, and deleting a session removes its extension state", async (t) => {
	const env = await isolatePancodeEnv("pancode-pinned-restart-");
	const session = createSessionBundle({ bus: { emit() {} } } as unknown as DomainContext).contract;
	t.after(async () => {
		await session.close();
		env.restore();
	});
	session.create({ cwd: process.cwd() });
	session.append({ id: "u1", parentId: null, kind: "user", payload: { text: "draft methods" } });
	session.append({ id: "a1", parentId: "u1", kind: "assistant", payload: { text: "done" } });
	const live = createExtensionRuntimeHookBridge({ sessionId: () => session.current()?.id ?? null });
	live.pin("desk", MILESTONE);
	const parent = session.current()?.id;
	assert.ok(parent !== undefined);

	const fork = session.fork("a1").id;
	assert.notEqual(fork, parent);
	assert.deepEqual(live.pinned(), [{ extensionId: "desk", text: MILESTONE }]);
	// Delete without yielding: the fork has parked its parent but the close has not finished.
	const kv = extensionDataPaths(pancodeStateDir(), "desk", parent).stateFile;
	assert.ok(kv !== null);
	mkdirSync(path.dirname(kv), { recursive: true });
	writeFileSync(kv, "{}");
	session.deleteSession(parent);
	for (const file of [pinnedContextFile(pancodeStateDir(), parent), kv]) assert.equal(existsSync(file), false, file);
	assert.ok(existsSync(pinnedContextFile(pancodeStateDir(), fork)));
	const first = await firstRequestAfterResume(processFor({ id: fork }), fork);
	assert.ok(first.includes(renderPinnedContext({ extensionId: "desk", text: MILESTONE })), first);
});

test("extensions test gives package tests a temp directory the run owns and removes", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-extension-test-tmpdir-");
	const root = path.join(env.dir, "pkg");
	mkdirSync(root);
	const record = path.join(env.dir, "seen-tmpdir.txt");
	writeFileSync(
		path.join(root, "tmp.test.ts"),
		[
			'import { writeFileSync, existsSync } from "node:fs";',
			'import { test } from "node:test";',
			'test("tmpdir", () => {',
			"\tconst dir = process.env.TMPDIR ?? '';",
			"\tif (!existsSync(dir)) throw new Error('no TMPDIR');",
			`\twriteFileSync(${JSON.stringify(record)}, dir);`,
			"});",
			"",
		].join("\n"),
	);
	equal(await testExtensionPackage(root), 0);
	const seen = readFileSync(record, "utf8");
	ok(seen.startsWith(path.join(tmpdir(), "pancode-extension-test-")), seen);
	notEqual(seen, tmpdir());
	equal(existsSync(seen), false);
});

/** Package directories under `parent` that carry their own `*.test.ts` runtime tests. */
function packagesWithTests(parent: string): string[] {
	return readdirSync(parent, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => path.join(parent, entry.name))
		.filter((dir) =>
			readdirSync(dir, { recursive: true, withFileTypes: true }).some(
				(entry) => entry.isFile() && entry.name.endsWith(".test.ts"),
			),
		);
}

test("the example extensions and scaffold templates pass their own tests", {
	concurrency: true,
}, async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-extension-package-tests-");
	const root = resolvePackageRoot();
	const packages = [
		...packagesWithTests(path.join(root, "examples/extensions")),
		...readdirSync(path.join(root, "src/domains/extensions/authoring/templates")).map((template) =>
			scaffoldExtension(`template-${template}`, { template, dir: path.join(env.dir, template), workspace: env.dir }),
		),
	];
	ok(packages.length >= 7, packages.join(", "));
	await Promise.all(
		packages.map((dir) =>
			t.test(
				path.relative(env.dir, dir).startsWith("..") ? path.relative(root, dir) : `template ${path.basename(dir)}`,
				async () => equal(await testExtensionPackage(dir), 0),
			),
		),
	);
});

test("validating from inside the package never creates its declared write roots in the source tree", async (t) => {
	const env = await isolatePancodeEnv("pancode-validate-workspace-");
	const root = path.join(env.dir, "pkg");
	mkdirSync(root);
	writeFileSync(
		path.join(root, "pancode-extension.json"),
		JSON.stringify({
			id: "desk",
			name: "desk",
			version: "1.0.0",
			description: "Writes planning records",
			runtime: { api: 2, entrypoint: "extension.mjs", permissions: { fs: { write: [".planning"] } } },
		}),
	);
	writeFileSync(path.join(root, "extension.mjs"), "export default () => {};\n");
	const previous = process.cwd();
	process.chdir(root);
	t.after(() => {
		process.chdir(previous);
		env.restore();
	});
	const report = await validateExtensionPackage(".");
	deepStrictEqual(report.registration.status === "failed" ? report.registration.reason : null, null);
	equal(report.registration.status, "passed");
	equal(existsSync(path.join(root, ".planning")), false);
});
