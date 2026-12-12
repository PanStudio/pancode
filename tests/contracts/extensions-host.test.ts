// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, equal, match, ok, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Interview } from "@pancode/sdk/extension";
import { runHomes } from "../../src/cli/extensions.js";
import type { TelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { resetXdgCache } from "../../src/core/xdg.js";
import {
	createWriteRoots,
	PathGrantError,
	releaseCreatedRoots,
	resolvePathGrants,
} from "../../src/domains/extensions/path-grants.js";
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
import type { SessionEntry } from "../../src/domains/session/entries.js";
import { foldRunDigest } from "../../src/domains/session/run-digest.js";
import { runParkedInterview } from "../../src/tools/extension-interview.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

function gitInit(repo: string, commitFile?: string) {
	mkdirSync(repo, { recursive: true });
	const git = (args: string[]) =>
		execFileSync("git", args, {
			cwd: repo,
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "T",
				GIT_AUTHOR_EMAIL: "t@t",
				GIT_COMMITTER_NAME: "T",
				GIT_COMMITTER_EMAIL: "t@t",
			},
			stdio: "ignore",
		});
	git(["init", "-q"]);
	if (commitFile) {
		writeFileSync(join(repo, commitFile), "hello\n");
		git(["add", commitFile]);
		git(["commit", "-q", "-m", "init"]);
	}
}

describe("runs, long commands, verbs and path grants", () => {
	it("resolves verb path grants, refuses forbidden roots, and creates/releases write roots", async (t) => {
		const declared = [
			{ flag: "--in", access: "read" as const },
			{ flag: "--out", access: "write" as const },
		];
		const env = await isolatePancodeEnvForTest(t, "pancode-grants-");
		const realDir = realpathSync(env.dir);
		const ws = join(realDir, "ws");
		mkdirSync(join(ws, ".pancode"), { recursive: true });
		mkdirSync(join(ws, "sub"));
		writeFileSync(join(ws, "in.txt"), "");
		writeFileSync(join(ws, "file"), "");
		gitInit(ws);

		deepStrictEqual(
			resolvePathGrants(declared, ["--in", "in.txt", "--json", "--out", "o", "--", "--in", "x"], ws).map(
				({ flag, access, path: p, exists }) => [flag, access, p, exists],
			),
			[
				["--in", "read", join(ws, "in.txt"), true],
				["--out", "write", join(ws, "o"), false],
			],
		);
		deepStrictEqual(resolvePathGrants(declared, ["--in"], ws), []);
		deepStrictEqual(resolvePathGrants(declared, ["--other", "/"], ws), []);

		process.env.HOME = join(env.dir, "home");
		mkdirSync(process.env.HOME);
		const other = join(realDir, "other-project");
		mkdirSync(join(other, ".pancode"), { recursive: true });
		symlinkSync(join(env.dir, "config", "sub"), join(ws, "config-link"));
		symlinkSync(join(ws, "loop"), join(ws, "loop"));
		const safeTarget = join(realDir, "safe-dir");
		mkdirSync(join(safeTarget, "sub"), { recursive: true });
		symlinkSync(join(safeTarget, "sub"), join(ws, "safe-link"));

		const refusal = (argv: string[], from = ws): string => {
			try {
				resolvePathGrants(declared, argv, from);
			} catch (error) {
				ok(error instanceof PathGrantError);
				return `${error.flag} ${error.value}: ${error.message}`;
			}
			return "granted";
		};
		for (const [argv, from, re] of [
			[["--in", "/"], ws, /^--in \/: cannot grant the filesystem root$/u],
			[["--in", join(env.dir, "config", "x")], ws, /overlaps PanCode-managed path/u],
			[["--out", env.dir], ws, /overlaps PanCode-managed path/u],
			[["--out", ".pancode/out"], ws, /overlaps PanCode-managed path .*\.pancode$/u],
			[["--out", "../.pancode"], join(ws, "sub"), /overlaps PanCode-managed path/u],
			[["--out", join(other, ".pancode", "out")], ws, /overlaps PanCode-managed path/u],
			[["--out", other], ws, /overlaps PanCode-managed path/u],
			[["--in", "config-link/.."], ws, /overlaps PanCode-managed path/u],
			[["--in", "loop"], ws, /cannot resolve path/u],
			[["--out", "file"], ws, /^--out file: is not a directory$/u],
		] as const) {
			match(refusal([...argv], from), re);
		}
		equal(refusal(["--in", process.env.HOME]), `--in ${process.env.HOME}: cannot grant the home directory itself`);
		equal(refusal(["--in", ".pancode"]), "granted");
		const nestedHome = join(env.dir, "homes", "alice");
		mkdirSync(nestedHome, { recursive: true });
		process.env.HOME = nestedHome;
		match(refusal(["--in", join(env.dir, "homes")]), /cannot grant an ancestor of the home directory/u);
		const diverged = resolvePathGrants(declared, ["--out", "safe-link/../out"], ws);
		deepStrictEqual([diverged[0]?.path, diverged[0]?.canonical], [join(safeTarget, "out"), join(safeTarget, "out")]);

		const grants = (out: string) => resolvePathGrants(declared, ["--out", out], ws);
		const created = createWriteRoots(grants("a/b"));
		deepStrictEqual(created, [join(ws, "a"), join(ws, "a", "b")]);
		releaseCreatedRoots(created);
		equal(existsSync(join(ws, "a")), false);
		const kept = createWriteRoots(grants("c/d"));
		writeFileSync(join(ws, "c", "d", "result"), "");
		releaseCreatedRoots(kept);
		ok(existsSync(join(ws, "c", "d", "result")));
		writeFileSync(join(ws, "e"), "");
		throws(
			() => createWriteRoots(grants("e/f")),
			(e: unknown) => e instanceof PathGrantError && /ENOTDIR/u.test(e.message),
		);
	});
});

describe("a run home's digest", () => {
	const toolResult = (toolName: string, details: Record<string, unknown>, isError = false): SessionEntry =>
		({
			kind: "message",
			role: "tool_result",
			turnId: `t-${Math.random()}`,
			parentTurnId: null,
			timestamp: "2026-11-16T00:00:00.000Z",
			payload: { toolCallId: "c", toolName, isError, result: { content: [], details } },
		}) as SessionEntry;
	const journalRec = (k: string, data: Record<string, unknown>): TelemetryRecord =>
		({ k, t: "2026-11-16T00:00:00.000Z", ctx: { sessionId: "s1" }, data }) as unknown as TelemetryRecord;

	it("folds ledger/journal digests, parked interview checkpoints, and operator SDK resolution", async (t) => {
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
				{
					...toolResult("gateway", {}, true),
					payload: { toolName: "gateway", isError: true, owner: { kind: "extension", id: "wtfp" }, result: { details: {} } },
				} as SessionEntry,
				toolResult("gateway", { capability: "data" }, true),
			],
			[
				journalRec("hook.ran", { origin: "extension", hook: "before_tool", effectKinds: ["block_tool"] }),
				journalRec("hook.ran", { origin: "user", hook: "before_tool", effectKinds: ["block_tool"] }),
				journalRec("middleware.fired", { ruleId: "guard.loop", effects: ["block_tool"], hook: "before_tool" }),
				journalRec("middleware.fired", { ruleId: "guard.loop", effects: ["annotate_tool_result"], hook: "after_tool" }),
			],
			null,
		);
		deepStrictEqual(digest.gates, {
			reached: ["plan-introduction", "results-acceptance"],
			interviews: 2,
			answered: 1,
			unscripted: 1,
			unanswered: 0,
		});
		deepStrictEqual(digest.refusals, { hookBlocks: 1, toolRefusals: 2 });
		deepStrictEqual([digest.loopGuardBlocks, digest.tokens], [1, null]);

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
		deepStrictEqual(parked.checkpoints, ["plan-introduction"]);

		const env = await isolatePancodeEnvForTest(t, "pancode-run-home-components-");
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
		const config = process.env.PANCODE_CONFIG_DIR;
		const home = join(env.dir, "out", "01-luna", "home");
		Object.assign(process.env, (await runHomes()).env(home));
		resetXdgCache();
		equal(process.env.PANCODE_CONFIG_DIR, config);
		const entry = resolveCopilotSdkEntry();
		ok(entry !== null);
		equal(realpathSync(entry), realpathSync(join(sdk, "sdk.mjs")));
		for (const [error, dir] of [
			[new CopilotSdkUnavailableError(), join(operatorComponents, "copilot-sdk", COPILOT_SDK_VERSION)],
			[new ClaudeAgentSdkUnavailableError(), join(operatorComponents, "claude-agent-sdk", CLAUDE_AGENT_SDK_VERSION)],
		] as const) {
			ok(error.message.includes(`separate component at ${dir};`), error.message);
			ok(!error.message.includes(home), error.message);
		}
		deepStrictEqual(readdirSync(operatorComponents), ["copilot-sdk"]);
		deepStrictEqual(
			[existsSync(join(home, "data", "components")), existsSync(join(home, "data", "tools"))],
			[false, false],
		);
	});
});
