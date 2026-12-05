// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { ExtensionRunRequest, Interview } from "@pancode/sdk/extension";
import {
	capabilityEnvelope,
	envelopeGrowth,
	parseExtensionOutputV2,
	parseExtensionRuntimeV2,
	RUNTIME_V2_LIMITS,
} from "@pancode/sdk/pack";
import { runHomes, type runPackVerb } from "../../src/cli/extensions.js";
import type { RunCommandVectorOptions, SafeCommandResult } from "../../src/core/safe-exec.js";
import type { TelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { applyToolEnvControls, EXTENSION_RUN_DEPTH_ENV } from "../../src/core/tool-env-controls.js";
import { resetXdgCache } from "../../src/core/xdg.js";
import { extensionInvocation } from "../../src/domains/extensions/operator-commands.js";
import {
	OperatorExtensions,
	type OperatorExtensionsOptions,
} from "../../src/domains/extensions/operator-extensions.js";
import {
	createWriteRoots,
	PathGrantError,
	releaseCreatedRoots,
	resolvePathGrants,
} from "../../src/domains/extensions/path-grants.js";
import {
	assertPlainProjectDir,
	assertPlainWorktreeParent,
	extensionProjectDir,
	extensionWorktreeParent,
	prepareProjectDir,
} from "../../src/domains/extensions/runtime-sandbox.js";
import {
	createExtensionRunService,
	type ExtensionRunCeilings,
	type ExtensionRunError,
	type ExtensionRunHomes,
	type ExtensionRunServiceDeps,
} from "../../src/domains/extensions/services/runs.js";
import { createExtensionRequestScope } from "../../src/domains/extensions/services/scope.js";
import { installExtension, listInstalledExtensions } from "../../src/domains/extensions/state.js";
import {
	CLAUDE_AGENT_SDK_VERSION,
	ClaudeAgentSdkUnavailableError,
} from "../../src/domains/install/claude-sdk-install.js";
import {
	COPILOT_SDK_PACKAGE,
	COPILOT_SDK_VERSION,
	CopilotSdkUnavailableError,
	resolveCopilotSdkEntry,
} from "../../src/domains/install/copilot-sdk-install.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import { foldRunDigest } from "../../src/domains/session/run-digest.js";
import { findPinnedProgram, resolveVendoredBinary } from "../../src/lib/programs/index.js";
import { runParkedInterview } from "../../src/tools/extension-interview.js";
import { runCli } from "../harness/headless-run.js";
import { isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

interface Call {
	file: string;
	args: string[];
	options: RunCommandVectorOptions;
	answers: string | null;
}

function result(partial: Partial<SafeCommandResult>): SafeCommandResult {
	return {
		file: "pancode",
		args: [],
		cwd: "/w",
		stdout: "",
		stderr: "",
		exitCode: 0,
		signal: null,
		aborted: false,
		timedOut: false,
		outputCapped: false,
		durationMs: 1,
		...partial,
	};
}

function scratchDir(t: TestContext, prefix: string) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

const sourceEnv = { PATH: "/bin", SECRET_TOKEN: "x" };
const depth = (value: string) => ({ ...sourceEnv, [EXTENSION_RUN_DEPTH_ENV]: value });
const yolo = { autonomy: ["default", "yolo"] } as const;
const runError = (code: ExtensionRunError["code"], message?: RegExp) => (error: ExtensionRunError) =>
	error.code === code && (!message || message.test(error.message));

type RunHarnessOptions = Partial<Omit<ExtensionRunServiceDeps, "ceilings">> & {
	ceilings?: Partial<ExtensionRunCeilings>;
};
function harness(t: TestContext, { ceilings, spawn, ...overrides }: RunHarnessOptions = {}) {
	const tempRoot = scratchDir(t, "run-service-");
	const calls: Call[] = [];
	const service = createExtensionRunService({
		ceilings: { maxConcurrent: 2, autonomy: ["default"], maxCostUsd: 2, maxTimeoutSeconds: 600, ...ceilings },
		launch: { file: "node", args: ["/pancode.js"], env: { PANCODE_SELF: "1" } },
		sourceEnv,
		envPolicy: { connections: [], passEnv: [] },
		yoloRefusal: () => null,
		resolvePlace: (place) =>
			place === "workspace"
				? { cwd: "/w", workspaceRoot: "/w" }
				: "path" in place
					? { cwd: place.path, workspaceRoot: place.path, envPolicy: { connections: [], passEnv: ["PLACE_ONLY"] } }
					: { cwd: `/t/${place.worktree}`, workspaceRoot: "/t" },
		tempRoot,
		...overrides,
		spawn: (file, args, options = {}) => {
			const index = args.indexOf("--answers");
			const answers = index >= 0 ? readFileSync(args[index + 1] as string, "utf8") : null;
			calls.push({ file, args: [...args], options, answers });
			if (spawn) return spawn(file, args, options);
			return new Promise((resolve) => {
				const emit = (text: string) => options.output?.onStdout?.(Buffer.from(text));
				const finish = (partial: Partial<SafeCommandResult>) => resolve(result(partial));
				const prompt = args.at(-1);
				if (prompt === "hang") {
					options.signal?.addEventListener("abort", () => finish({ aborted: true, exitCode: null }));
					return;
				}
				if (prompt === "flood") {
					for (let index = 0; index < 5000; index += 1) emit(`{"type":"tick","n":${index}}\n`);
					emit('{"type":"run_end","outcome":"succeeded","exitCode":0}\n');
					setImmediate(() => finish({}));
					return;
				}
				emit('{"type":"session","id":"s1"}\nnot json\n{"type":"turn_');
				setImmediate(() => {
					emit('end","text":"hi"}\n{"type":"run_end","outcome":"succeeded","exitCode":0}');
					finish({});
				});
			});
		},
	});
	t.after(() => service.dispose());
	return { service, calls, tempRoot };
}

const base = { prompt: "do it", connection: "openai-codex", model: "gpt-6-luna", timeoutSeconds: 60 };

describe("extension run service", () => {
	it("launches a headless stream-json run and pages its frames to run_end", async (t) => {
		const h = harness(t);
		const { id } = await h.service.start({ ...base, thinking: "high", answers: "yes\n", cwd: { worktree: "a1" } });
		const end = await h.service.wait(id);
		assert.equal(end.outcome, "succeeded");
		assert.equal(end.end?.type, "run_end");
		const call = h.calls[0] as Call;
		assert.deepEqual(call.args.slice(0, 6), ["/pancode.js", "run", "--cwd", "/t/a1", "--connection", "openai-codex"]);
		assert.ok(call.args.includes("--max-cost-usd") && call.args[call.args.indexOf("--max-cost-usd") + 1] === "2");
		assert.deepEqual(call.args.slice(-4), ["--output-format", "stream-json", "--", "do it"]);
		assert.equal(call.answers, "yes\n");
		assert.equal(call.options.timeoutMs, 90_000);
		assert.equal(call.options.env?.SECRET_TOKEN, undefined);
		assert.equal(call.options.env?.PANCODE_SELF, "1");
		assert.equal(readdirSync(h.tempRoot).length, 0, "the answers file goes with its run");
		const page = await h.service.frames(id, { cursor: 0, limit: 2 });
		assert.deepEqual(
			page.frames.map((frame) => frame.type),
			["session", "turn_end"],
		);
		const rest = await h.service.frames(id, { cursor: page.next });
		assert.equal(rest.frames[0]?.type, "run_end");
		assert.equal(rest.done, true);
	});

	it("refuses requests past the manifest's ceilings", async (t) => {
		const h = harness(t, { ceilings: { maxConcurrent: 1 } });
		await assert.rejects(h.service.start({ ...base, autonomy: "yolo" }), runError("refused"));
		await assert.rejects(h.service.start({ ...base, timeoutSeconds: 601 }), /timeoutSeconds/u);
		await assert.rejects(h.service.start({ ...base, connection: "--evil" }), /connection/u);
		const { id } = await h.service.start({ ...base, prompt: "hang", maxCostUsd: 50 });
		const call = h.calls[0] as Call;
		assert.equal(call.args[call.args.indexOf("--max-cost-usd") + 1], "2");
		await assert.rejects(h.service.start(base), runError("busy"));
		await h.service.cancel(id);
		assert.equal((await h.service.wait(id)).outcome, "canceled");
	});

	it("passes the yolo gate's refusal through and pins contained yolo when allowed", async (t) => {
		const refused = harness(t, { ceilings: yolo, yoloRefusal: () => "yolo is not contained here" });
		await assert.rejects(refused.service.start({ ...base, autonomy: "yolo" }), /not contained/u);
		const h = harness(t, { ceilings: yolo });
		await h.service.wait((await h.service.start({ ...base, autonomy: "yolo" })).id);
		const call = h.calls[0] as Call;
		assert.ok(call.args.includes("yolo"));
		assert.equal(call.options.env?.PANCODE_YOLO_CONFINEMENT, "contained");
	});

	it("refuses a run nested two extension runs deep and counts the depth into each run it starts", async (t) => {
		const nested = harness(t, { sourceEnv: depth("1") });
		await nested.service.wait((await nested.service.start(base)).id);
		assert.equal(nested.calls[0]?.options.env?.PANCODE_EXTENSION_RUN_DEPTH, "2");
		for (const [value, reason] of [
			["2", /2 extension runs deep/u],
			["-5", /invalid PANCODE_EXTENSION_RUN_DEPTH/u],
			["abc", /invalid PANCODE_EXTENSION_RUN_DEPTH/u],
		] as const) {
			const blocked = harness(t, { sourceEnv: depth(value) });
			await assert.rejects(blocked.service.start(base), runError("refused", reason), value);
			assert.equal(blocked.calls.length, 0, value);
		}
	});

	it("preserves PANCODE_EXTENSION_RUN_DEPTH across tool-env-controls without allowing downgrades", () => {
		const previous = process.env[EXTENSION_RUN_DEPTH_ENV];
		try {
			for (const [parent, supplied, expected] of [
				[undefined, undefined, undefined],
				[undefined, "1", "1"],
				["1", undefined, "1"],
				["1", "0", "1"],
				["1", "2", "2"],
				["1", "-5", "2"],
				["2", undefined, "2"],
				["2", "1", "2"],
			] as const) {
				if (parent === undefined) delete process.env[EXTENSION_RUN_DEPTH_ENV];
				else process.env[EXTENSION_RUN_DEPTH_ENV] = parent;
				const suppliedEnv = supplied === undefined ? {} : { [EXTENSION_RUN_DEPTH_ENV]: supplied };
				assert.equal(
					applyToolEnvControls(suppliedEnv)[EXTENSION_RUN_DEPTH_ENV],
					expected,
					`parent=${parent}, supplied=${supplied}`,
				);
			}
		} finally {
			if (previous === undefined) delete process.env[EXTENSION_RUN_DEPTH_ENV];
			else process.env[EXTENSION_RUN_DEPTH_ENV] = previous;
		}
	});

	it("ends a run when the starting request ends", async (t) => {
		const h = harness(t);
		const scope = createExtensionRequestScope();
		const { id } = await h.service.start({ ...base, prompt: "hang" }, scope);
		const waiting = h.service.frames(id, { cursor: Number.NaN, limit: Number.NaN, waitMs: 30_000 }, scope);
		await scope.end();
		const page = await waiting;
		assert.equal(page.next, 0);
		assert.equal(page.dropped, 0);
		assert.equal((await h.service.wait(id)).outcome, "canceled");
	});

	it("answers in advance the refusal start would give, without starting a run", async (t) => {
		const defaultOnly = harness(t);
		assert.equal(await defaultOnly.service.refusal(), null);
		assert.match((await defaultOnly.service.refusal({ autonomy: "yolo" })) ?? "", /does not allow autonomy yolo/u);
		const gated = harness(t, { ceilings: yolo, yoloRefusal: () => "yolo is not contained here" });
		assert.equal(await gated.service.refusal({ autonomy: "yolo" }), "yolo is not contained here");
		const readOnly = harness(t, { readOnly: () => true });
		assert.match((await readOnly.service.refusal()) ?? "", /read-only session/u);
		assert.equal(await readOnly.service.refusal({ readOnly: true }), null);
		const deep = harness(t, { sourceEnv: depth("2") });
		assert.match((await deep.service.refusal()) ?? "", /2 extension runs deep/u);
		assert.equal(deep.calls.length + readOnly.calls.length + gated.calls.length + defaultOnly.calls.length, 0);
	});

	it("refuses writable or yolo runs in a read-only session while allowing read-only runs", async (t) => {
		const h = harness(t, { ceilings: yolo, readOnly: () => true });
		await assert.rejects(h.service.start(base), runError("refused"));
		await assert.rejects(h.service.start({ ...base, readOnly: true, autonomy: "yolo" }), runError("refused"));
		const { id } = await h.service.start({ ...base, readOnly: true });
		assert.equal((await h.service.wait(id)).outcome, "succeeded");
		assert.ok((h.calls[0] as Call).args.includes("--read-only"));
	});

	it("keeps a run's PanCode data in a home inside a granted write root, and digests it once the run ended", async (t) => {
		const root = scratchDir(t, "run-home-");
		const read: Array<[string, string]> = [];
		const homes: ExtensionRunHomes = {
			writeRoots: [root],
			env: (home) => ({ PANCODE_DATA_DIR: join(home, "data") }),
			digest: (home, cwd) => {
				read.push([home, cwd]);
				const gates = { reached: [], interviews: 0, answered: 0, unscripted: 0, unanswered: 0 };
				return { sessionId: "s1", gates, refusals: { hookBlocks: 0, toolRefusals: 0 }, loopGuardBlocks: 0, tokens: null };
			},
		};
		const bare = harness(t);
		await assert.rejects(
			bare.service.start({ ...base, home: join(root, "a") }),
			/home needs a write root the operator granted/u,
		);
		const h = harness(t, { sourceEnv: { ...sourceEnv, PLACE_ONLY: "p", PANCODE_REQUIRE_HOME_PREFIX: "1" }, homes });
		await assert.rejects(h.service.start({ ...base, home: "rel" }), /home must be an absolute path/u);
		await assert.rejects(h.service.start({ ...base, home: tmpdir() }), /outside every path the operator granted/u);
		writeFileSync(join(root, "file"), "");
		await assert.rejects(h.service.start({ ...base, home: join(root, "file") }), /is not a directory/u);
		const outside = scratchDir(t, "run-home-outside-");
		const escapeLink = join(root, "escape");
		symlinkSync(join(outside, "sub"), escapeLink);
		await assert.rejects(h.service.start({ ...base, home: `${escapeLink}/..` }), /outside every path/u);
		const symlinkedHome = join(root, "symlinked-home");
		mkdirSync(symlinkedHome, { mode: 0o755 });
		symlinkSync(outside, join(symlinkedHome, "data"));
		await assert.rejects(h.service.start({ ...base, home: symlinkedHome }), /not a plain directory/u);
		const project = join(root, "project");
		const home = join(root, "e1", "home");
		mkdirSync(home, { recursive: true, mode: 0o755 });
		chmodSync(home, 0o755);
		const { id } = await h.service.start({ ...base, cwd: { path: project }, home });
		if (process.platform !== "win32") assert.equal(statSync(home).mode & 0o777, 0o700);
		for (const role of ["data", "state", "cache"]) {
			assert.ok(existsSync(join(home, role)), role);
			if (process.platform !== "win32") assert.equal(statSync(join(home, role)).mode & 0o777, 0o700, role);
		}
		const call = h.calls[0] as Call;
		assert.equal(call.args[call.args.indexOf("--cwd") + 1], project);
		assert.equal(call.options.env?.PANCODE_DATA_DIR, join(home, "data"));
		assert.equal(call.options.env?.PANCODE_REQUIRE_HOME_PREFIX, undefined);
		assert.equal(call.options.env?.PLACE_ONLY, "p", "a path place reads its own env allowlist");
		assert.equal((await h.service.wait(id)).outcome, "succeeded");
		assert.equal((await h.service.digest(id)).sessionId, "s1");
		assert.deepEqual(read, [[home, project]]);
		const plain = await h.service.start(base);
		await h.service.wait(plain.id);
		assert.equal(h.calls[1]?.options.env?.PLACE_ONLY, undefined);
		await assert.rejects(h.service.digest(plain.id), /started without a home/u);
	});

	it("runs another extension's command only when declared, and counts it toward the run depth", async (t) => {
		const root = scratchDir(t, "run-command-");
		const homes: ExtensionRunHomes = {
			writeRoots: [root],
			env: (home) => ({ PANCODE_DATA_DIR: join(home, "data") }),
			digest: () => assert.fail("not read"),
		};
		const request = { extension: "desk", command: "status", timeoutSeconds: 30 };
		const undeclared = harness(t);
		await assert.rejects(undeclared.service.command(request), /does not declare runs\.commands/u);
		const h = harness(t, { ceilings: { commands: true }, homes });
		await assert.rejects(h.service.command({ ...request, extension: "--evil" }), /extension must be/u);
		await assert.rejects(h.service.command({ ...request, timeoutSeconds: 601 }), /timeoutSeconds/u);
		const home = join(root, "home");
		const answer = await h.service.command({ ...request, cwd: { path: root }, home });
		assert.equal(answer.exitCode, 0);
		assert.match(answer.stdout, /"type":"run_end"/u);
		const call = h.calls[0] as Call;
		assert.deepEqual(call.args, ["/pancode.js", "extensions", "run", "desk", "status", "--json"]);
		assert.equal(call.options.cwd, root);
		assert.equal(call.options.timeoutMs, 30_000);
		assert.equal(call.options.env?.PANCODE_DATA_DIR, join(home, "data"));
		assert.equal(call.options.env?.PANCODE_EXTENSION_RUN_DEPTH, "1");
		assert.equal(call.options.env?.SECRET_TOKEN, undefined);
		const deep = harness(t, { ceilings: { commands: true }, sourceEnv: depth("2") });
		await assert.rejects(deep.service.command(request), /runs\.command: .*2 extension runs deep/u);
		assert.equal(deep.calls.length, 0);
	});

	it("says why an answers text is no valid answers file before any run starts", async (t) => {
		const h = harness(t);
		assert.equal(await h.service.refusal({ answers: "answers: []\n" }), null);
		assert.match((await h.service.refusal({ answers: "answers: 5\n" })) ?? "", /answers/u);
		assert.match((await h.service.refusal({ answers: "x".repeat(65 * 1024) })) ?? "", /exceed 64 KiB/u);
		await assert.rejects(h.service.start({ ...base, answers: "x".repeat(65 * 1024) }), /exceed 64 KiB/u);
		assert.equal(h.calls.length, 0);
	});

	it("reports frames a slow reader lost to the window", async (t) => {
		const h = harness(t);
		const { id } = await h.service.start({ ...base, prompt: "flood" });
		await h.service.wait(id);
		const page = await h.service.frames(id, { cursor: 0, limit: 1 });
		assert.ok(page.dropped > 0);
		assert.equal(page.next, page.dropped + 1);
	});
});

describe("runs, long commands and verbs in a manifest", () => {
	const runtime = (extra: Record<string, unknown>) =>
		parseExtensionRuntimeV2({
			api: 2,
			entrypoint: "extension.mjs",
			commands: [{ name: "drive", description: "drive" }],
			...extra,
		});
	const runs = { runs: { maxTimeoutSeconds: 600 } };

	it("refuses a capability declared without the one it needs", () => {
		const long = { commands: [{ name: "drive", description: "drive", long: true, timeoutMs: 3_600_000 }] };
		assert.throws(() => runtime(long), /long.*needs runtime\.services\.runs/u);
		assert.equal(runtime({ ...long, services: runs }).commands[0]?.timeoutMs, 3_600_000);
		assert.throws(
			() => runtime({ commands: [{ name: "drive", description: "drive", timeoutMs: 3_600_000 }] }),
			/timeoutMs/u,
		);
		assert.equal(runtime({ services: { worktrees: true } }).services?.worktrees, true);
		assert.throws(() => runtime({ services: { claims: true } }), /claims.*services\.verify/u);
		assert.throws(() => runtime({ cli: [{ verb: "go", command: "missing", summary: "go" }] }), /runtime\.cli/u);
		assert.throws(() => runtime({ cli: [{ verb: "Go", command: "drive", summary: "go" }] }), /runtime\.cli\[0\]\.verb/u);
		assert.deepEqual(runtime({ services: runs }).services?.runs?.autonomy, ["default"]);
	});

	it("lets only a command answer the operator past the limits a model-bound answer keeps", () => {
		const declaration = runtime({});
		const long = "x".repeat(40_000);
		assert.equal(parseExtensionOutputV2({ text: long, stderr: "note" }, declaration, "command").text, long);
		for (const origin of ["tool", "observation", "action"] as const) {
			assert.throws(() => parseExtensionOutputV2({ text: long }, declaration, origin), /text/u, origin);
			assert.throws(() => parseExtensionOutputV2({ text: "ok", stderr: "note" }, declaration, origin), /only a command/u);
		}
		assert.throws(
			() => parseExtensionOutputV2({ text: "y".repeat(RUNTIME_V2_LIMITS.commandTextChars + 1) }, declaration, "command"),
			/text/u,
		);
	});

	it("reports runs, worktrees, long commands and verbs as envelope growth", () => {
		const base = capabilityEnvelope(runtime({}));
		const grown = capabilityEnvelope(
			runtime({
				commands: [{ name: "drive", description: "drive", long: true }],
				services: { ...runs, worktrees: true },
				cli: [{ verb: "drive-it", command: "drive", summary: "drive" }],
			}),
		);
		const growth = envelopeGrowth(base, grown);
		for (const expected of [/headless PanCode runs/u, /git worktrees/u, /long-running commands: drive/u, /drive-it/u])
			assert.ok(
				growth.some((line) => expected.test(line)),
				`${expected} in ${JSON.stringify(growth)}`,
			);
		assert.deepEqual(envelopeGrowth(grown, grown), []);
	});

	it("declares a verb's path flags and runs.commands, and reports each as growth", () => {
		const verb = (paths: unknown, services: Record<string, unknown> = runs) =>
			runtime({ services, cli: [{ verb: "go", command: "drive", summary: "go", ...(paths ? { paths } : {}) }] });
		assert.deepEqual(verb([{ flag: "--out", access: "write" }]).cli?.[0]?.paths, [{ flag: "--out", access: "write" }]);
		assert.equal(verb(undefined).cli?.[0]?.paths, undefined);
		assert.throws(() => verb([{ flag: "--cwd", access: "read" }]), /cannot name a path grant/u);
		assert.throws(
			() =>
				verb([
					{ flag: "--a", access: "read" },
					{ flag: "--a", access: "write" },
				]),
			/repeats '--a'/u,
		);
		assert.throws(() => verb([{ flag: "out", access: "read" }]), /paths\[0\]\.flag/u);
		assert.throws(() => verb([{ flag: "--a", access: "exec" }]), /paths\[0\]\.access/u);
		assert.throws(() => verb(Array.from({ length: 9 }, (_, i) => ({ flag: `--f${i}`, access: "read" }))), /paths/u);
		const commands = { runs: { maxTimeoutSeconds: 600, commands: true } };
		assert.equal(verb(undefined, commands).services?.runs?.commands, true);
		const growth = envelopeGrowth(
			capabilityEnvelope(verb(undefined)),
			capabilityEnvelope(verb([{ flag: "--out", access: "write" }], commands)),
		);
		for (const expected of [/pancode go --out \(write\)/u, /installed extensions' commands/u])
			assert.ok(
				growth.some((line) => expected.test(line)),
				`${expected} in ${JSON.stringify(growth)}`,
			);
	});
});

describe("paths a verb's command line grants", () => {
	const declared = [
		{ flag: "--in", access: "read" as const },
		{ flag: "--out", access: "write" as const },
	];

	it("resolves each declared flag's value against the workspace, up to --", async (t) => {
		const env = await isolatePancodeEnv("pancode-grants-");
		t.after(env.restore);
		const ws = join(realpathSync(env.dir), "ws");
		mkdirSync(ws);
		writeFileSync(join(ws, "in.txt"), "");
		const grants = resolvePathGrants(declared, ["--in", "in.txt", "--json", "--out", "o", "--", "--in", "x"], ws);
		assert.deepEqual(
			grants.map(({ flag, access, path, exists }) => [flag, access, path, exists]),
			[
				["--in", "read", join(ws, "in.txt"), true],
				["--out", "write", join(ws, "o"), false],
			],
		);
		assert.deepEqual(resolvePathGrants(declared, ["--in"], ws), []);
		assert.deepEqual(resolvePathGrants(declared, ["--other", "/"], ws), []);
	});

	it("refuses the root, the home directory, PanCode's directories and a .pancode write root", async (t) => {
		const env = await isolatePancodeEnv("pancode-grants-");
		t.after(env.restore);
		const ws = join(realpathSync(env.dir), "ws");
		mkdirSync(join(ws, ".pancode"), { recursive: true });
		writeFileSync(join(ws, "file"), "");
		execFileSync("git", ["init", "-q"], { cwd: ws });
		mkdirSync(join(ws, "sub"));
		process.env.HOME = join(env.dir, "home");
		mkdirSync(process.env.HOME);
		const refusal = (argv: string[], from = ws): string => {
			try {
				resolvePathGrants(declared, argv, from);
			} catch (error) {
				assert.ok(error instanceof PathGrantError);
				return `${error.flag} ${error.value}: ${error.message}`;
			}
			return "granted";
		};
		assert.equal(refusal(["--in", "/"]), "--in /: cannot grant the filesystem root");
		assert.equal(refusal(["--in", process.env.HOME]), `--in ${process.env.HOME}: cannot grant the home directory itself`);
		const nestedHome = join(env.dir, "homes", "alice");
		mkdirSync(nestedHome, { recursive: true });
		process.env.HOME = nestedHome;
		assert.match(refusal(["--in", join(env.dir, "homes")]), /cannot grant an ancestor of the home directory/u);
		process.env.HOME = join(env.dir, "home");
		assert.match(refusal(["--in", join(env.dir, "config", "x")]), /overlaps PanCode-managed path/u);
		assert.match(refusal(["--out", env.dir]), /overlaps PanCode-managed path/u, "a root holding PanCode's data");
		assert.equal(refusal(["--in", ".pancode"]), "granted", "the workspace's .pancode may be read");
		assert.match(refusal(["--out", ".pancode/out"]), /overlaps PanCode-managed path .*\.pancode$/u);
		assert.match(refusal(["--out", "../.pancode"], join(ws, "sub")), /overlaps PanCode-managed path/u);
		const other = join(realpathSync(env.dir), "other-project");
		mkdirSync(join(other, ".pancode"), { recursive: true });
		assert.match(refusal(["--out", join(other, ".pancode", "out")]), /overlaps PanCode-managed path/u);
		assert.match(refusal(["--out", other]), /overlaps PanCode-managed path/u);
		symlinkSync(join(env.dir, "config", "sub"), join(ws, "config-link"));
		assert.match(refusal(["--in", "config-link/.."]), /overlaps PanCode-managed path/u);
		symlinkSync(join(ws, "loop"), join(ws, "loop"));
		assert.match(refusal(["--in", "loop"]), /cannot resolve path/u);
		const safeTarget = join(realpathSync(env.dir), "safe-dir");
		mkdirSync(join(safeTarget, "sub"), { recursive: true });
		symlinkSync(join(safeTarget, "sub"), join(ws, "safe-link"));
		const diverged = resolvePathGrants(declared, ["--out", "safe-link/../out"], ws);
		assert.equal(diverged[0]?.path, join(safeTarget, "out"));
		assert.equal(diverged[0]?.canonical, join(safeTarget, "out"));
		assert.equal(refusal(["--out", "file"]), "--out file: is not a directory");
	});

	it("creates an absent write root and releases it only while it is empty", async (t) => {
		const env = await isolatePancodeEnv("pancode-grants-");
		t.after(env.restore);
		const ws = join(realpathSync(env.dir), "ws");
		mkdirSync(ws);
		const grants = (out: string) => resolvePathGrants(declared, ["--out", out], ws);
		const created = createWriteRoots(grants("a/b"));
		assert.deepEqual(created, [join(ws, "a"), join(ws, "a", "b")]);
		releaseCreatedRoots(created);
		assert.equal(existsSync(join(ws, "a")), false);
		const kept = createWriteRoots(grants("c/d"));
		writeFileSync(join(ws, "c", "d", "result"), "");
		releaseCreatedRoots(kept);
		assert.ok(existsSync(join(ws, "c", "d", "result")));
		writeFileSync(join(ws, "e"), "");
		assert.throws(
			() => createWriteRoots(grants("e/f")),
			(error: unknown) => error instanceof PathGrantError && /ENOTDIR/u.test(error.message),
		);
	});
});

const driverSource = `export default (api) => {
	api.handle("drive", async (args, ctx) => {
		ctx.progress("starting " + args);
		const { id } = await ctx.runs.start({ prompt: args, connection: "fixture", model: "chat", timeoutSeconds: 60 });
		const end = await ctx.runs.wait(id);
		ctx.progress("waited");
		ctx.progress("finished");
		return { text: end.outcome + " " + typeof ctx.storeDir, exitCode: end.outcome === "succeeded" ? 0 : 3 };
	});
	api.handle("plain", (args, ctx) => ({
		text: [typeof ctx.progress, typeof ctx.runs, args, ctx.argv && JSON.stringify(ctx.argv)].filter(Boolean).join(" "),
		...(ctx.argv ? { stderr: "plain: a note" } : {}),
		exitCode: 4,
	}));
	api.handle("grant", async (args, ctx) => {
		const { readFileSync, writeFileSync } = await import("node:fs");
		const named = Object.fromEntries((ctx.paths ?? []).map((grant) => [grant.flag, grant]));
		const text = readFileSync(named["--in"].path, "utf8");
		if (ctx.argv.includes("--keep")) writeFileSync(named["--out"].path + "/copy.yaml", text);
		const bad = await ctx.yaml("a: [").then(() => null, (error) => error.message);
		const paths = (ctx.paths ?? []).map((grant) => [grant.flag, grant.access]);
		return { text: JSON.stringify({ paths, doc: await ctx.yaml(text), bad: typeof bad }) };
	});
};
`;

async function extensionFixture(t: TestContext, prefix: string) {
	const env = await isolatePancodeEnv(prefix);
	const previous = process.cwd();
	const operators: OperatorExtensions[] = [];
	t.after(async () => {
		try {
			for (const operator of operators.reverse()) await operator.dispose();
		} finally {
			process.chdir(previous);
			env.restore();
		}
	});
	process.env.HOME = env.dir;
	return {
		dir: env.dir,
		operator(
			workspace: string,
			sessionId: string,
			options: Pick<OperatorExtensionsOptions, "onlyId" | "readOnly" | "work"> = {},
		) {
			const operator = new OperatorExtensions({
				list: (root) => listInstalledExtensions(readServedPlugins, root, { all: true }),
				context: () => ({ workspace, sessionId, mode: "interactive" }),
				isIdle: () => true,
				...options,
			});
			operators.push(operator);
			return operator;
		},
	};
}

function installPack(
	root: string,
	cwd: string,
	id: string,
	description: string,
	runtime: Record<string, unknown>,
	source: string,
) {
	mkdirSync(root);
	writeFileSync(
		join(root, "pancode-extension.json"),
		JSON.stringify({ id, description, version: "1.0.0", runtime: { api: 2, entrypoint: "extension.mjs", ...runtime } }),
	);
	writeFileSync(join(root, "extension.mjs"), source);
	assert.ok(installExtension(root, { cwd, scope: "user" }).extension?.loadable, id);
}

describe("an extension's project directory", () => {
	it("sits under the repository root's .pancode/data, and refuses a component that is not a plain directory", (t) => {
		const root = scratchDir(t, "ext-project-");
		execFileSync("git", ["-C", root, "init", "-q"]);
		mkdirSync(join(root, "sub"));
		const project = extensionProjectDir(join(root, "sub"), "arena");
		assert.deepEqual(project, { root, dir: join(root, ".pancode", "data", "arena") });
		assert.throws(() => extensionProjectDir(root, "../escape"), /invalid extension id/u);
		assert.throws(() => extensionProjectDir(root, "a/b"), /invalid extension id/u);
		assert.throws(() => extensionProjectDir(root, ".."), /invalid extension id/u);
		// Read-only validation allows absent directories without creating them.
		assert.doesNotThrow(() => assertPlainProjectDir(project));
		assert.equal(existsSync(join(root, ".pancode")), false);
		assert.deepEqual(prepareProjectDir(project), [
			join(root, ".pancode"),
			join(root, ".pancode", "data"),
			join(root, ".pancode", "data", "arena"),
		]);
		assert.deepEqual(prepareProjectDir(project), []);
		assert.doesNotThrow(() => assertPlainProjectDir(project));
		rmSync(join(root, ".pancode", "data"), { recursive: true });
		symlinkSync(tmpdir(), join(root, ".pancode", "data"));
		assert.throws(() => prepareProjectDir(project), /not a plain directory/u);
		assert.throws(() => assertPlainProjectDir(project), /not a plain directory/u);
	});

	it("isolates ctx.projectDir between two packs and enforces read-only sessions", async (t) => {
		const env = await extensionFixture(t, "pancode-ext-proj-iso-");
		const repo = join(env.dir, "repo");
		const sub = join(repo, "sub");
		mkdirSync(sub, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: repo });
		const makePack = (id: string, readWorkspace: boolean) => {
			const src = join(env.dir, `src-${id}`);
			installPack(
				src,
				repo,
				id,
				`Pack ${id}`,
				{
					state: { project: true },
					permissions: readWorkspace ? { fs: { read: ["workspace"] } } : {},
					commands: [{ name: "probe", description: "probe projectDir" }],
				},
				`import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (api) {
  api.handle("probe", (args, ctx) => {
    const [op, file, content] = args.split(" ");
    if (op === "write") {
      writeFileSync(join(ctx.projectDir, file), content);
      return { text: "wrote:" + ctx.projectDir };
    }
    if (op === "read") return { text: readFileSync(join(ctx.projectDir, file), "utf8") };
    if (op === "peek") {
      try {
        return { text: "leaked:" + readFileSync(file, "utf8") };
      } catch (e) {
        return { text: "blocked:" + (e && e.code ? e.code : String(e)) };
      }
    }
    return { text: String(ctx.projectDir) };
  });
}
`,
			);
		};
		makePack("pack-alpha", false);
		makePack("pack-beta", true);
		process.chdir(repo);

		const writer = env.operator(repo, "s1");
		assert.equal((await writer.reload("startup")).status, "committed");

		const wroteA = await writer.invoke(extensionInvocation("pack-alpha", "probe"), "write secret.txt alpha-secret");
		assert.match(wroteA.text, /^wrote:/);
		const alphaSecretPath = join(realpathSync(repo), ".pancode", "data", "pack-alpha", "secret.txt");
		assert.equal(readFileSync(alphaSecretPath, "utf8"), "alpha-secret");

		// Even with workspace read permission, pack-beta cannot read pack-alpha's projectDir.
		const peekB = await writer.invoke(extensionInvocation("pack-beta", "probe"), `peek ${alphaSecretPath}`);
		assert.match(peekB.text, /^blocked:/, `pack-beta unexpectedly read pack-alpha's file: ${peekB.text}`);

		// In a read-only session from a subdirectory, pack-alpha reads its own projectDir but cannot write to it.
		const reader = env.operator(sub, "s2", { onlyId: "pack-alpha", readOnly: () => true });
		assert.equal((await reader.reload("startup")).status, "committed");
		const readA = await reader.invoke(extensionInvocation("pack-alpha", "probe"), "read secret.txt");
		assert.equal(readA.text, "alpha-secret");
		await assert.rejects(
			() => reader.invoke(extensionInvocation("pack-alpha", "probe"), "write ro.txt nope"),
			/Access to this API has been restricted|EACCES|EROFS|ERR_ACCESS_DENIED/u,
		);

		// A symlink planted along .pancode/data/pack-alpha is refused even in a read-only session.
		await writer.dispose();
		await reader.dispose();
		rmSync(join(repo, ".pancode", "data", "pack-alpha"), { recursive: true });
		symlinkSync(tmpdir(), join(repo, ".pancode", "data", "pack-alpha"));
		const badReader = env.operator(repo, "s3", { onlyId: "pack-alpha", readOnly: () => true });
		await badReader.reload("startup");
		await assert.rejects(
			() => badReader.invoke(extensionInvocation("pack-alpha", "probe"), "read secret.txt"),
			/not a plain directory/u,
		);
	});
});

type VerbStep = [expected: number | null, ...args: Parameters<typeof runPackVerb>] | { disable: string };
/** Exercise the same source API, in order, without redirecting the reporter's streams. */
async function checkVerbs(cwd: string, steps: VerbStep[]) {
	const probe = `
		import assert from "node:assert/strict";
		import { runPackVerb } from ${JSON.stringify(new URL("../../src/cli/extensions.ts", import.meta.url).href)};
		import { disableExtension } from ${JSON.stringify(new URL("../../src/domains/extensions/state.ts", import.meta.url).href)};
		for (const step of JSON.parse(process.argv[1])) {
			if (Array.isArray(step)) {
				const [expected, ...args] = step;
				assert.equal(await runPackVerb(...args), expected, JSON.stringify(args));
			} else {
				assert.equal(disableExtension(step.disable, { cwd: process.cwd(), scope: "user" }).extension?.enabled, false);
			}
		}
	`;
	const result = await runCli([probe, JSON.stringify(steps)], {
		cwd,
		env: process.env,
		cli: "--eval",
		node: ["--import", import.meta.resolve("tsx"), "--input-type=module"],
		timeoutMs: 120_000,
	});
	assert.equal(result.code, 0, result.stderr);
	return result;
}

describe("an installed extension's work services", () => {
	async function installDriver(t: TestContext) {
		const env = await extensionFixture(t, "pancode-ext-runs-");
		const root = join(env.dir, "source");
		const cwd = join(env.dir, "workspace");
		mkdirSync(cwd);
		installPack(
			root,
			cwd,
			"driver",
			"Drives headless runs",
			{
				commands: [
					{ name: "drive", description: "drive", long: true, timeoutMs: 120_000 },
					{ name: "plain", description: "plain" },
					{ name: "grant", description: "grant" },
				],
				permissions: { fs: { write: ["store"] } },
				services: { runs: { maxTimeoutSeconds: 600 } },
				cli: [
					{ verb: "drive-plain", command: "plain", summary: "a plain answer" },
					{
						verb: "drive-grant",
						command: "grant",
						summary: "reads and writes what it is granted",
						paths: [
							{ flag: "--in", access: "read" },
							{ flag: "--out", access: "write" },
						],
					},
				],
			},
			driverSource,
		);
		process.chdir(cwd);
		// Stands in for \`pancode run --output-format stream-json\`: one run_end frame, whatever it was asked.
		const fakeRun = join(env.dir, "fake-run.mjs");
		writeFileSync(
			fakeRun,
			'process.stdout.write(JSON.stringify({ type: "run_end", outcome: "succeeded", exitCode: 0 }) + "\\n");\n',
		);
		return { cwd, env, launch: { file: process.execPath, args: [fakeRun] } };
	}

	it("a long command reports progress and waits on a run it started; others get no progress", async (t) => {
		const { cwd, env, launch } = await installDriver(t);
		const operator = env.operator(cwd, "attended", {
			onlyId: "driver",
			work: { launch, env: { PATH: process.env.PATH ?? "" } },
		});
		assert.equal((await operator.reload("startup")).status, "committed");
		const progress: string[] = [];
		const signal = new AbortController().signal;
		const output = await operator.invoke(extensionInvocation("driver", "drive"), "now", [], signal, (text) =>
			progress.push(text),
		);
		assert.deepEqual(output, { text: "succeeded string", exitCode: 0 });
		// The rate limit may fold "waited" into "finished"; the last line still arrives before the answer.
		assert.equal(progress[0], "starting now");
		assert.equal(progress.at(-1), "finished");
		const heard = progress.length;
		const plain = await operator.invoke(extensionInvocation("driver", "plain"), "", [], signal, (text) =>
			progress.push(text),
		);
		assert.equal(plain.text, "undefined object");
		assert.equal(progress.length, heard);
	});

	it("a declared verb passes its arguments as given and prints the answer verbatim", async (t) => {
		const { cwd } = await installDriver(t);
		const argv = ["sub", "--help", "--cwd", cwd, "--", "-x y"];
		const absent = join(cwd, "absent");
		const { stdout, stderr } = await checkVerbs(cwd, [
			[4, "drive-plain", argv],
			[2, "drive-plain", [], "--no-skills is not honored"],
			[2, "drive-plain", ["--cwd", absent]],
			[null, "not-a-verb", []],
			{ disable: "driver" },
			[2, "drive-plain", []],
		]);
		assert.equal(stdout, `undefined object ${argv.join(" ")} ${JSON.stringify(argv)}\n`);
		assert.equal(
			stderr,
			[
				"plain: a note",
				"error: --no-skills is not honored",
				`pancode drive-plain: --cwd ${absent}: not a directory`,
				"see: pancode drive-plain --help",
				"pancode drive-plain: extension:driver is disabled; pancode extensions enable driver enables it",
				"",
			].join("\n"),
		);
	});

	it("a verb reads and writes only the paths its command line grants, and parses YAML in the host", async (t) => {
		const { cwd } = await installDriver(t);
		writeFileSync(join(cwd, "in.yaml"), "a: [1, 2]\n");
		const grant = (out: string, ...args: string[]) => ["--in", "in.yaml", "--out", out, ...args];
		const { stdout, stderr } = await checkVerbs(cwd, [
			[0, "drive-grant", grant("made/out", "--keep")],
			[0, "drive-grant", grant("released")],
			[2, "drive-grant", grant(".pancode/x")],
		]);
		const answers = stdout.split("\n").filter((line) => line.startsWith('{"paths"'));
		assert.deepEqual(JSON.parse(answers[0] ?? "null"), {
			paths: [
				["--in", "read"],
				["--out", "write"],
			],
			doc: { a: [1, 2] },
			bad: "string",
		});
		assert.equal(readFileSync(join(cwd, "made", "out", "copy.yaml"), "utf8"), "a: [1, 2]\n");
		assert.equal(existsSync(join(cwd, "released")), false, "an unused write root the runner made is removed");
		assert.match(
			stderr,
			/pancode drive-grant: --out \.pancode\/x: overlaps PanCode-managed path .*\nsee: pancode drive-grant --help\n/u,
		);
	});

	it("a verb the bundled index lists names the pack to install when it is absent", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-ext-absent-");
		const { stderr } = await checkVerbs(process.cwd(), [[2, "arena", ["list"]]]);
		assert.equal(
			stderr,
			"pancode arena: extension:arena is not installed; pancode hub install extension:arena installs it\n",
		);
	});

	it("transient worktrees created by a command are removed before invoke resolves", async (t) => {
		const env = await extensionFixture(t, "ext-scope-cleanup-");
		const root = join(env.dir, "pack");
		const repo = join(env.dir, "repo");
		mkdirSync(repo);
		const git = (args: string[]): void => {
			execFileSync("git", args, {
				cwd: repo,
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.com",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.com",
				},
				stdio: "ignore",
			});
		};
		git(["init", "-q"]);
		writeFileSync(join(repo, "f.txt"), "hello\n");
		git(["add", "f.txt"]);
		git(["commit", "-q", "-m", "init"]);
		installPack(
			root,
			repo,
			"wt-scope",
			"Creates a transient worktree and returns its path",
			{
				commands: [{ name: "make", description: "make" }],
				services: { worktrees: true },
			},
			`export default (api) => {
				api.handle("make", async (_args, ctx) => {
					const wt = await ctx.worktrees.create({ base: "HEAD" });
					return { text: wt.path };
				});
			};`,
		);
		process.chdir(repo);
		const operator = env.operator(repo, "attended", { onlyId: "wt-scope" });
		assert.equal((await operator.reload("startup")).status, "committed");
		const output = await operator.invoke(extensionInvocation("wt-scope", "make"), "", [], new AbortController().signal);
		assert.ok(output.text);
		assert.equal(existsSync(output.text), false);
	});
});

describe("extension run service: routes a run may leave to the operator", () => {
	const CONNECTIONS = [
		{ id: "chat", runtime: "openai-compatible", auth: { apiKeyEnvVar: "CHAT_KEY" } },
		{ id: "other", runtime: "openai-compatible", auth: { apiKeyEnvVar: "OTHER_KEY" } },
	] as const;
	function routed(t: TestContext, defaultConnection: string | null, placeConnection?: string) {
		const policy = (id: string | null) => ({ connections: CONNECTIONS, passEnv: [], defaultConnection: id });
		return harness(t, {
			ceilings: { maxCostUsd: null },
			launch: { file: "node", args: ["/pancode.js"] },
			sourceEnv: { PATH: "/bin", CHAT_KEY: "c", OTHER_KEY: "o" },
			envPolicy: policy(defaultConnection),
			resolvePlace: () => ({
				cwd: "/w",
				workspaceRoot: "/w",
				...(placeConnection === undefined ? {} : { envPolicy: policy(placeConnection) }),
			}),
			spawn: async (_file, _args, options = {}) => {
				options.output?.onStdout?.(Buffer.from('{"type":"run_end","outcome":"succeeded","exitCode":0}\n'));
				return result({});
			},
		});
	}
	const go = { prompt: "go", timeoutSeconds: 60 };
	async function startRouted(t: TestContext, request: ExtensionRunRequest, placeConnection?: string) {
		const h = routed(t, "chat", placeConnection);
		await h.service.wait((await h.service.start(request)).id);
		const call = h.calls[0];
		assert.ok(call);
		return call;
	}

	it("omits --connection and --model when a run names neither, and passes the default connection's credentials", async (t) => {
		const call = await startRouted(t, { ...go, delegate: false });
		assert.equal(call.args.includes("--connection"), false);
		assert.equal(call.args.includes("--model"), false);
		assert.deepEqual(call.args.slice(1, 5), ["run", "--cwd", "/w", "--no-delegate"]);
		assert.equal(call.options.env?.CHAT_KEY, "c");
		assert.equal(call.options.env?.OTHER_KEY, undefined);
	});

	it("takes the default connection of a place that brings its own settings", async (t) => {
		const call = await startRouted(t, go, "other");
		assert.equal(call.options.env?.OTHER_KEY, "o");
		assert.equal(call.options.env?.CHAT_KEY, undefined);
	});

	it("keeps dispatch unless delegate is false, and a named route gets only its own credentials", async (t) => {
		const call = await startRouted(t, { ...go, connection: "other", model: "m" });
		assert.equal(call.args.includes("--no-delegate"), false);
		assert.deepEqual(call.args.slice(4, 8), ["--connection", "other", "--model", "m"]);
		assert.equal(call.options.env?.OTHER_KEY, "o");
		assert.equal(call.options.env?.CHAT_KEY, undefined);
	});

	it("refuses half a route and a delegate other than false", async (t) => {
		const h = routed(t, null);
		await assert.rejects(
			h.service.start({ ...go, connection: "chat" }),
			runError("invalid", /connection and model go together/u),
		);
		await assert.rejects(h.service.start({ ...go, model: "m" }), runError("invalid"));
		await assert.rejects(
			h.service.start({ ...go, delegate: true as unknown as false }),
			runError("invalid", /delegate may only be false/u),
		);
		assert.equal(h.calls.length, 0);
	});
});

describe("a runtime that declares worktrees", () => {
	it("reads its own worktrees but no other extension's, and learns the PanCode version", async (t) => {
		const env = await extensionFixture(t, "ext-own-worktrees-");
		const root = join(env.dir, "pack");
		mkdirSync(join(env.dir, "repo"));
		const repo = realpathSync(join(env.dir, "repo"));
		execFileSync("git", ["init", "-q"], { cwd: repo });
		writeFileSync(join(repo, "f.txt"), "hello\n");
		execFileSync("git", ["add", "f.txt"], { cwd: repo });
		execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
		const other = join(repo, ".pancode", "worktrees", "ext-other");
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, "secret.txt"), "no\n");
		installPack(
			root,
			repo,
			"wt-read",
			"Reads a file in its own worktree",
			{
				commands: [{ name: "read", description: "read" }],
				services: { worktrees: true },
			},
			`import { readFileSync, writeFileSync } from "node:fs";
			import { join } from "node:path";
			export default (api) => {
				api.handle("read", async (_args, ctx) => {
					const wt = await ctx.worktrees.create({ base: "HEAD", keep: true });
					const own = readFileSync(join(wt.path, "f.txt"), "utf8").trim();
					let other = "read";
					try { readFileSync(${JSON.stringify(join(other, "secret.txt"))}, "utf8"); } catch (error) { other = error.code; }
					let wrote = "wrote";
					try { writeFileSync(join(wt.path, "nope.txt"), "x"); } catch (error) { wrote = error.code; }
					return { text: JSON.stringify({ own, other, wrote, wtPath: wt.path, version: ctx.snapshot.pancodeVersion }) };
				});
			};`,
		);
		const noservice = join(env.dir, "pack-noservice");
		installPack(
			noservice,
			repo,
			"wt-noservice",
			"Workspace reader without services.worktrees",
			{
				permissions: { fs: { read: ["workspace"] } },
				commands: [{ name: "peek", description: "peek" }],
			},
			`import { readFileSync } from "node:fs";
			export default (api) => {
				api.handle("peek", (args) => {
					try { return { text: "leaked:" + readFileSync(args, "utf8").trim() }; }
					catch (error) { return { text: "blocked:" + error.code }; }
				});
			};`,
		);
		process.chdir(repo);
		const operator = env.operator(repo, "attended");
		assert.equal((await operator.reload("startup")).status, "committed");
		const output = await operator.invoke(extensionInvocation("wt-read", "read"), "", [], new AbortController().signal);
		const read = JSON.parse(output.text ?? "{}") as {
			own: string;
			other: string;
			wrote: string;
			wtPath: string;
			version: string;
		};
		assert.equal(read.own, "hello");
		assert.equal(read.other, "ERR_ACCESS_DENIED");
		assert.equal(read.wrote, "ERR_ACCESS_DENIED");
		assert.match(read.version, /^\d+\.\d+\.\d+/u);

		// A sibling extension with workspace read access but no services.worktrees cannot read ext-wt-read's worktree.
		const peek = await operator.invoke(
			extensionInvocation("wt-noservice", "peek"),
			join(read.wtPath, "f.txt"),
			[],
			new AbortController().signal,
		);
		assert.match(peek.text, /^blocked:/u, `wt-noservice unexpectedly read wt-read's worktree: ${peek.text}`);

		// A symlink planted along .pancode/worktrees/ext-wt-read is refused even in a read-only session.
		await operator.dispose();
		rmSync(join(repo, ".pancode", "worktrees", "ext-wt-read"), { recursive: true, force: true });
		symlinkSync(tmpdir(), join(repo, ".pancode", "worktrees", "ext-wt-read"));
		const parent = extensionWorktreeParent(repo, "wt-read");
		assert.ok(parent !== undefined);
		assert.throws(() => assertPlainWorktreeParent(parent), /not a plain directory/u);
		const badReader = env.operator(repo, "ro", { onlyId: "wt-read", readOnly: () => true });
		await badReader.reload("startup");
		await assert.rejects(
			() => badReader.invoke(extensionInvocation("wt-read", "read"), "", [], new AbortController().signal),
			/not a plain directory/u,
		);
	});
});

describe("a run home's digest", () => {
	it("counts gates, extension refusals and loop-guard blocks from the ledger and journal", () => {
		const digest = foldRunDigest(
			"s1",
			[
				toolResult("gateway", {
					capability: "extension_wtfp__gate",
					interview: { outcome: "done", checkpoints: ["plan-introduction"] },
				}),
				toolResult(
					"extension_wtfp__gate",
					{ interview: { outcome: "cancelled", reason: "unscripted", checkpoints: ["results-acceptance"] } },
					true,
				),
				toolResult("gateway", { capability: "extension_wtfp__record" }, true),
				// The shape an extension tool's error reaches the ledger in through the gateway: owner stamped, details empty.
				{
					...toolResult("gateway", {}, true),
					payload: { toolName: "gateway", isError: true, owner: { kind: "extension", id: "wtfp" }, result: { details: {} } },
				} as SessionEntry,
				toolResult("gateway", { capability: "data" }, true),
			],
			[
				journalRecord("hook.ran", { origin: "extension", hook: "before_tool", effectKinds: ["block_tool"] }),
				journalRecord("hook.ran", { origin: "user", hook: "before_tool", effectKinds: ["block_tool"] }),
				journalRecord("middleware.fired", { ruleId: "guard.loop", effects: ["block_tool"], hook: "before_tool" }),
				journalRecord("middleware.fired", { ruleId: "guard.loop", effects: ["annotate_tool_result"], hook: "after_tool" }),
			],
			null,
		);
		assert.deepEqual(digest.gates, {
			reached: ["plan-introduction", "results-acceptance"],
			interviews: 2,
			answered: 1,
			unscripted: 1,
			unanswered: 0,
		});
		assert.deepEqual(digest.refusals, { hookBlocks: 1, toolRefusals: 2 });
		assert.equal(digest.loopGuardBlocks, 1);
		assert.equal(digest.tokens, null);
	});

	it("a parked interview names the checkpoints it put to the author", async () => {
		const interview: Interview = {
			id: "gate",
			title: "Gates",
			step: {
				key: "gate.one",
				questions: [
					{
						id: "choice",
						label: "Approve the plan?",
						kind: "single",
						checkpoint: "plan-introduction",
						options: [{ value: "approve", label: "Approve" }],
					},
				],
			},
		};
		const parked = await runParkedInterview(
			{ ask: async () => ({ answers: [{ question: "Approve the plan?", answer: "Approve", options: ["Approve"] }] }) },
			interview,
			{ extensionId: "desk", title: "Desk" },
			async () => ({ done: true, text: "sealed" }),
		);
		assert.deepEqual(parked.checkpoints, ["plan-introduction"]);
	});

	it("a run home reads the operator's installed SDK and vendored tools, and a missing SDK names the operator's directory", async (t) => {
		const env = await isolatePancodeEnv("pancode-run-home-components-");
		t.after(env.restore);
		delete process.env.PANCODE_CLAUDE_SDK_DIR;
		process.env.PANCODE_DATA_DIR = join(env.dir, "operator-data");
		resetXdgCache();
		const operatorComponents = join(env.dir, "operator-data", "components");
		const sdk = join(operatorComponents, "copilot-sdk", COPILOT_SDK_VERSION, "node_modules", COPILOT_SDK_PACKAGE);
		mkdirSync(sdk, { recursive: true });
		writeFileSync(
			join(sdk, "package.json"),
			JSON.stringify({ name: COPILOT_SDK_PACKAGE, version: COPILOT_SDK_VERSION, type: "module", exports: "./sdk.mjs" }),
		);
		writeFileSync(join(sdk, "sdk.mjs"), "export class CopilotClient {}\n");
		const operatorTools = join(env.dir, "operator-data", "tools");
		const herdr = findPinnedProgram("herdr");
		assert.ok(herdr !== null);
		const herdrBinary = join(operatorTools, herdr.id, herdr.version, herdr.primaryBinary);
		mkdirSync(join(herdrBinary, ".."), { recursive: true });
		writeFileSync(herdrBinary, "#!/bin/sh\n");
		const config = process.env.PANCODE_CONFIG_DIR;
		const home = join(env.dir, "out", "01-luna", "home");
		Object.assign(process.env, (await runHomes()).env(home));
		resetXdgCache();
		assert.equal(process.env.PANCODE_CONFIG_DIR, config, "a run home keeps the operator's config");

		const entry = resolveCopilotSdkEntry();
		assert.ok(entry !== null, "the run resolves the operator's copilot-sdk");
		assert.equal(realpathSync(entry), realpathSync(join(sdk, "sdk.mjs")));
		// A vendored tool the operator installed resolves from their toolchain root, not the home's empty one.
		assert.equal(resolveVendoredBinary("herdr")?.binaryPath, herdrBinary);

		// Without the component, the install hint names the operator's directory, never the run's home.
		for (const [error, dir] of [
			[new CopilotSdkUnavailableError(), join(operatorComponents, "copilot-sdk", COPILOT_SDK_VERSION)],
			[new ClaudeAgentSdkUnavailableError(), join(operatorComponents, "claude-agent-sdk", CLAUDE_AGENT_SDK_VERSION)],
		] as const) {
			assert.ok(error.message.includes(`separate component at ${dir};`), error.message);
			assert.ok(!error.message.includes(home), error.message);
		}
		assert.deepEqual(readdirSync(operatorComponents), ["copilot-sdk"]);
		assert.equal(existsSync(join(home, "data", "components")), false);
		assert.equal(existsSync(join(home, "data", "tools")), false);
	});
});

function toolResult(toolName: string, details: Record<string, unknown>, isError = false): SessionEntry {
	return {
		kind: "message",
		role: "tool_result",
		turnId: `t-${Math.random()}`,
		parentTurnId: null,
		timestamp: "2026-11-16T00:00:00.000Z",
		payload: { toolCallId: "c", toolName, isError, result: { content: [], details } },
	} as SessionEntry;
}

function journalRecord(k: string, data: Record<string, unknown>): TelemetryRecord {
	return { k, t: "2026-11-16T00:00:00.000Z", ctx: { sessionId: "s1" }, data } as unknown as TelemetryRecord;
}
