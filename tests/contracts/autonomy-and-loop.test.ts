// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { PancodeSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { readLayeredSettings } from "../../src/core/settings-layers.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import type { AutonomousCaps, AutonomyHalt, AutonomyWindowDeps } from "../../src/domains/safety/autonomy-window.js";
import {
	autonomousCaps,
	autonomyHaltNotice,
	createAutonomyWindow,
	describeOpenDecision,
	OPEN_DECISION_LIMIT,
} from "../../src/domains/safety/autonomy-window.js";
import type { SafetyDecision } from "../../src/domains/safety/contract.js";
import type { SafetyJudgeNote } from "../../src/domains/safety/safety-judge.js";
import { createSafetyJudgeHost } from "../../src/entry/safety-judge-host.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";
import { createMemorySessionStub } from "../harness/session-loop-fixture.js";

describe("autonomy window", () => {
	const NO_CAPS: AutonomousCaps = { toolCalls: 0, minutes: 0, tokens: 0 };

	function windowFixture(
		initial: Partial<AutonomousCaps> | null = {},
		options: Pick<AutonomyWindowDeps, "confinement" | "emit"> = {},
	) {
		let caps = initial === null ? null : { ...NO_CAPS, ...initial };
		let clock = 0;
		let session = "s1";
		const halts: AutonomyHalt[] = [];
		const events: Array<{ name: string; payload: Record<string, unknown>; session: string | null }> = [];
		const window = createAutonomyWindow({
			caps: () => caps,
			onHalt: (halt) => halts.push(halt),
			session: () => session,
			now: () => clock,
			...options,
			emit: (name, payload, s) => {
				options.emit?.(name, payload, s);
				events.push({ name, payload: payload as Record<string, unknown>, session: s });
			},
		});
		return {
			window,
			halts,
			events,
			advance: (ms: number) => {
				clock += ms;
			},
			setCaps: (next: AutonomousCaps | null) => {
				caps = next;
			},
			setSession: (next: string) => {
				session = next;
			},
		};
	}

	test("window lifecycle: continuations, latch, reopen, per-turn counts, and session reset", () => {
		const fx = windowFixture({ toolCalls: 3 });
		fx.window.turnStarted();
		fx.window.toolCall();
		fx.window.toolCall();
		strictEqual(fx.window.turnToolCalls(), 2);
		fx.window.turnSettled();
		fx.window.turnStarted();
		strictEqual(fx.window.turnToolCalls(), 0);
		strictEqual(fx.window.halted(), null);
		fx.window.toolCall();
		strictEqual(fx.window.turnToolCalls(), 1);
		strictEqual(fx.halts.length, 1);
		deepStrictEqual(
			{ kind: fx.halts[0]?.kind, limit: fx.halts[0]?.limit, calls: fx.halts[0]?.usage.toolCalls },
			{ kind: "calls", limit: 3, calls: 3 },
		);
		fx.window.toolCall();
		strictEqual(fx.halts.length, 1, "a halt latches once");
		fx.window.turnSettled();
		strictEqual(fx.window.reopen()?.kind, "calls");
		strictEqual(fx.window.halted(), null);
		strictEqual(fx.window.usage().toolCalls, 0);
		strictEqual(fx.window.reopen(), null);
		// Visit report keeps earlier windows across reopen and session change.
		fx.window.turnStarted();
		fx.window.toolCall();
		fx.advance(1500);
		fx.window.turnSettled();
		fx.setSession("s2");
		fx.window.turnStarted();
		fx.advance(500);
		fx.window.turnSettled();
		deepStrictEqual(
			{ calls: fx.window.report()?.usage.toolCalls, ms: fx.window.report()?.usage.activeMs },
			{ calls: 5, ms: 2000 },
		);
		deepStrictEqual(fx.window.report(true)?.usage, { toolCalls: 0, activeMs: 500, tokens: 0 });
		// A new session clears an active halt and starts a fresh window.
		const fresh = windowFixture({ toolCalls: 2 });
		fresh.window.toolCall();
		fresh.window.toolCall();
		strictEqual(fresh.window.halted()?.kind, "calls");
		fresh.setSession("s2");
		strictEqual(fresh.window.halted(), null);
		fresh.window.toolCall();
		strictEqual(fresh.window.usage().toolCalls, 1);
	});

	test("token, minute, countTowardsCap:false, and below-yolo / judge caps", () => {
		const tokens = windowFixture({ tokens: 1000 });
		tokens.window.tokens({ total: { value: 600 } });
		tokens.window.tokens({ total: { value: Number.NaN } });
		strictEqual(tokens.halts.length, 0);
		tokens.window.tokens({ total: { value: 400 } });
		strictEqual(tokens.halts[0]?.kind, "tokens");

		const minutes = windowFixture({ minutes: 1 });
		minutes.window.turnStarted();
		minutes.advance(61_000);
		minutes.window.turnSettled();
		strictEqual(minutes.halts.length, 0, "a settled turn only accrues time");
		minutes.window.turnStarted();
		minutes.window.toolCall();
		strictEqual(minutes.halts[0]?.kind, "minutes");
		ok((minutes.halts[0]?.usage.activeMs ?? 0) >= 61_000);

		const finish = windowFixture({ toolCalls: 1, minutes: 1 });
		finish.window.turnStarted();
		finish.advance(10_000);
		finish.window.toolCall({ countTowardsCap: false });
		strictEqual(finish.window.usage().toolCalls, 0);
		strictEqual(finish.halts.length, 0);
		strictEqual(finish.window.halted(), null);
		finish.advance(51_000);
		finish.window.toolCall({ countTowardsCap: false });
		strictEqual(finish.window.usage().toolCalls, 0);
		strictEqual(finish.halts.length, 1);
		strictEqual(finish.halts[0]?.kind, "minutes");
		strictEqual(finish.window.halted()?.kind, "minutes");
		ok((finish.halts[0]?.usage.activeMs ?? 0) >= 61_000);
		finish.window.turnSettled();
		const capEvent = finish.events.find((e) => e.name === "autonomy.cap_reached");
		strictEqual(capEvent?.payload.kind, "minutes");
		strictEqual(capEvent?.payload.toolCalls, 0);

		strictEqual(autonomousCaps("default", DEFAULT_SETTINGS.safety.limits), null);
		deepStrictEqual(autonomousCaps("yolo", DEFAULT_SETTINGS.safety.limits), {
			toolCalls: DEFAULT_SETTINGS.safety.limits.autonomousToolCalls,
			minutes: DEFAULT_SETTINGS.safety.limits.autonomousMinutes,
			tokens: DEFAULT_SETTINGS.safety.limits.autonomousTokens,
		});
		const off = windowFixture(null);
		off.window.toolCall();
		off.window.haltFor("judge", "3 blocks in a row");
		strictEqual(off.halts.length, 0);
		strictEqual(off.window.usage().toolCalls, 0);
		const zero = windowFixture();
		for (let i = 0; i < 50; i += 1) zero.window.toolCall();
		strictEqual(zero.halts.length, 0);
		zero.window.haltFor("judge", "3 blocks in a row");
		strictEqual(zero.window.halted()?.kind, "judge");
		zero.setCaps(null);
		strictEqual(zero.window.halted(), null);
	});

	test("open decisions: bounding, clipping, secret/header/quoted-credential scrubbing, and notices", () => {
		const ask = {
			kind: "ask",
			classification: { actionClass: "execute", reasons: [] },
			rejection: { short: "", detail: "" },
		} as unknown as SafetyDecision;
		const fx = windowFixture();
		for (let i = 0; i < OPEN_DECISION_LIMIT + 3; i += 1) {
			fx.window.openDecision({ tool: "bash", command: `echo ${i}`, kind: "no-verdict" });
		}
		const report = fx.window.report();
		strictEqual(report?.openDecisions.length, OPEN_DECISION_LIMIT);
		strictEqual(report?.openDecisionsOmitted, 3);
		strictEqual(report?.openDecisions[0]?.seq, 4);
		strictEqual(fx.window.openDecisions(true).length, OPEN_DECISION_LIMIT);
		fx.window.reopen();
		strictEqual(fx.window.openDecisions(true).length, 0, "the operator spoke since");

		const anthropic = ["sk-ant-api03", "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH"].join("-");
		const github = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
		const opaque = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA";
		const describeCmd = (command: string, rule?: string) =>
			describeOpenDecision({ tool: "bash", args: { command } }, ask, "judge-block", rule);

		const long = describeCmd(`OPENAI_API_KEY=${anthropic} curl https://example.com/${"a".repeat(400)}`, "exfil");
		ok(!long.command.includes(anthropic), long.command);
		ok(long.command.length <= 201);
		deepStrictEqual(
			{ tool: long.tool, kind: long.kind, rule: long.rule },
			{ tool: "bash", kind: "judge-block", rule: "exfil" },
		);

		const headers = describeCmd(
			`curl -H 'Authorization: Bearer ${opaque}' -H "X-Token: ${github}" https://api.example.com && echo ${anthropic}`,
		);
		for (const secret of [github, anthropic, opaque]) ok(!headers.command.includes(secret), headers.command);
		match(headers.command, /^curl -H 'Authorization: Bearer /u);

		for (const q of [`"`, `'`]) {
			const cases = [
				`PASSWORD=${q}firstpart secondpart${q} ./scripts/sync-assets`,
				`deploy --password ${q}firstpart secondpart${q} --token=${q}firstpart secondpart${q} now`,
				`curl -H ${q}X-Api-Key: firstpart secondpart${q} -H ${q}Authorization: Basic firstpart secondpart${q} x`,
			];
			for (const text of cases) {
				const shown = describeCmd(text).command;
				ok(!shown.includes("firstpart") && !shown.includes("secondpart"), shown);
			}
			match(describeCmd(cases[0] ?? "").command, /\.\/scripts\/sync-assets$/u);
		}

		const usage = { toolCalls: 4, activeMs: 0, tokens: 0 };
		const open = Array.from({ length: 12 }, (_, i) => ({
			seq: i + 1,
			tool: "bash",
			command: `rm -rf /tmp/x${i}`,
			kind: "judge-block" as const,
		}));
		match(
			autonomyHaltNotice({ kind: "judge", detail: "3 blocks in a row", usage }, "headless", open),
			/Left for you \(12 open decisions\): 3\) bash `rm -rf \/tmp\/x2` \(judge-block\);.*12\) .*; 2 more\.$/u,
		);
		match(
			autonomyHaltNotice({ kind: "calls", limit: 4, detail: "4-call cap", usage }, "interactive", open),
			/12 open decisions left for you\.$/u,
		);
		match(autonomyHaltNotice({ kind: "calls", limit: 4, detail: "4-call cap", usage }, "headless"), /fresh window$/u);
	});

	test("project settings may tighten autonomous/safety/fleet limits and enable review, never loosen", async (t) => {
		const home = await isolatePancodeEnvForTest(t, "pancode-autonomy-caps-");
		const workspace = join(home.dir, "workspace");
		const projectDir = join(workspace, ".pancode");
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(join(home.dir, "config"), { recursive: true });
		const layer = (userYaml: string, projectYaml: string) => {
			writeFileSync(join(home.dir, "config", "settings.yaml"), userYaml);
			writeFileSync(join(projectDir, "settings.yaml"), projectYaml);
			const snapshot = captureProjectSurface(workspace, "settings");
			if (!snapshot.contentHash) throw new Error("missing project settings hash");
			recordProjectSurfaceTrust(workspace, "settings", snapshot.contentHash);
			return readLayeredSettings(workspace);
		};

		const caps = layer(
			"version: 2\nsafety:\n  limits:\n    autonomousToolCalls: 100\n    autonomousTokens: 0\n",
			"safety:\n  limits:\n    autonomousToolCalls: 50\n    autonomousMinutes: 0\n    autonomousTokens: 9000000\n",
		);
		strictEqual(caps.settings.safety.limits.autonomousToolCalls, 50);
		strictEqual(caps.settings.safety.limits.autonomousMinutes, DEFAULT_SETTINGS.safety.limits.autonomousMinutes);
		strictEqual(caps.settings.safety.limits.autonomousTokens, 9_000_000);
		deepStrictEqual(
			caps.issues.filter((i) => i.origin === "project").map((i) => i.path),
			["safety.limits.autonomousMinutes"],
		);

		const limits = layer(
			"version: 2\nsafety:\n  limits:\n    sessionCostUsd: 2\n    chatToolCallsPerTurn: 40\n  review:\n    enabled: true\n    cadenceToolCalls: 20\nfleet:\n  limits:\n    toolCallsPerRun: 50\n",
			"safety:\n  limits:\n    sessionCostUsd: 0\n    chatToolCallsPerTurn: 100000\n    readBytesPerCall: 1024\n  review:\n    enabled: false\n    cadenceToolCalls: 500\nfleet:\n  limits:\n    toolCallsPerRun: 100000\n    internalRunTimeoutMs: 1000\n",
		);
		const { safety, fleet } = limits.settings;
		strictEqual(safety.limits.sessionCostUsd, 2);
		strictEqual(safety.limits.chatToolCallsPerTurn, 40);
		strictEqual(safety.limits.readBytesPerCall, 1024);
		strictEqual(safety.review.enabled, true);
		strictEqual(safety.review.cadenceToolCalls, 20);
		strictEqual(fleet.limits.toolCallsPerRun, 50);
		strictEqual(fleet.limits.internalRunTimeoutMs, 1000);
		deepStrictEqual(
			limits.issues
				.filter((i) => i.origin === "project")
				.map((i) => i.path)
				.sort(),
			[
				"fleet.limits.toolCallsPerRun",
				"safety.limits.chatToolCallsPerTurn",
				"safety.limits.sessionCostUsd",
				"safety.review.cadenceToolCalls",
				"safety.review.enabled",
			],
		);

		const tightened = layer(
			"version: 2\nsafety:\n  limits:\n    sessionCostUsd: 0\n",
			"safety:\n  limits:\n    sessionCostUsd: 3\n  review:\n    enabled: true\n",
		).settings.safety;
		strictEqual(tightened.limits.sessionCostUsd, 3);
		strictEqual(tightened.review.enabled, true);
	});

	test("the judge host reports its escalation, which a paused yolo window latches as a judge halt", async () => {
		const { session } = createMemorySessionStub({ id: "session-1" });
		const escalations: SafetyJudgeNote[] = [];
		const fx = windowFixture();
		const rules = ["remote-code", "publish", "unclear", "destroy-data"];
		const seat = createSafetyJudgeHost({
			settings: () =>
				({
					...DEFAULT_SETTINGS,
					connections: [{ id: "local", runtime: "litellm", defaultModel: "m" }],
					routes: { main: "local/m" },
				}) as PancodeSettings,
			complete: async () => ({
				text: JSON.stringify({ verdict: "block", rule: rules.shift(), reason: "Not asked for." }),
			}),
			session: () => session,
			safety: undefined,
			onEscalation: (note) => {
				escalations.push(note);
				fx.window.haltFor("judge", `${note.consecutiveBlocks} blocks in a row`);
			},
		});
		const decision = {
			kind: "ask",
			classification: { actionClass: "execute", reasons: [] },
			confirmationRuleId: "bash-unrecognized",
			rejection: { short: "asks", detail: "asks", hints: [] },
		} as const;
		for (let i = 0; i < 4; i += 1) {
			await seat.review({
				tool: ToolNames.Bash,
				args: { command: `./scripts/sync-assets --all ${i}` },
				decision,
				approvalAuthority: "operator",
				turnId: `u${i}`,
			});
		}
		strictEqual(escalations.length, 1);
		strictEqual(fx.window.halted()?.kind, "judge");
		strictEqual(fx.halts.length, 1);
	});
});
