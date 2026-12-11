// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ToolNames } from "../../src/core/tool-names.js";
import type { SafetyJudgementInput } from "../../src/domains/safety/decision-events.js";
import {
	createSafetyJudge,
	type SafetyJudgeCompletion,
	type SafetyJudgeConfig,
} from "../../src/domains/safety/safety-judge.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import type { PermissionRequiredMeta } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";

const CONFIG: SafetyJudgeConfig = {
	enabled: true,
	connection: "local",
	model: "m",
	environment: [],
	allow: [],
	deny: [],
};
const UNRECOGNIZED = "./scripts/sync-assets --all";

function answer(verdict: "allow" | "block", rule: string, reason: string): string {
	return JSON.stringify({ verdict, rule, reason });
}

/** A main-session registry at default with a judge whose model answers from `reply`. */
function judgedRegistry(reply: (user: string) => string | Promise<string>, operator: string[] = ["sync the assets"]) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-safety-judge-")));
	const prompts: Array<{ system: string; user: string }> = [];
	const records: SafetyJudgementInput[] = [];
	const complete: SafetyJudgeCompletion = async (request) => {
		prompts.push({ system: request.system, user: request.user });
		return { text: await reply(request.user) };
	};
	const judge = createSafetyJudge({
		config: () => CONFIG,
		complete,
		operatorMessages: () => operator,
		session: () => "session-1",
		consequences: () => [],
		record: (input) => records.push(input),
	});
	const safety = createWorkerSafety({ cwd });
	const audits: Array<{ decision: string; reasonCode?: string }> = [];
	safety.decisions.recordToolCall = (row) => audits.push(row);
	const registry = createRegistry({ safety, autonomy: () => "default", safetyJudge: judge });
	const ran: string[] = [];
	const bash: ToolSpec = {
		name: ToolNames.Bash,
		description: "fake bash",
		parameters: {} as ToolSpec["parameters"],
		baseActionClass: "execute",
		async run(args) {
			ran.push(String(args.command));
			return { kind: "ok", output: "ran" };
		},
	};
	registry.register(bash);
	const parks: Array<{ tool: string; meta: PermissionRequiredMeta }> = [];
	registry.onPermissionRequired((call, _decision, meta) => parks.push({ tool: call.tool, meta }));
	return { registry, ran, parks, prompts, records, audits };
}

const TODAYS_REFUSAL_ROUTE =
	"Do not retry this call or a reworded form of it. Take a route that stays inside the workspace and scratch roots, or record this open decision for your final reply and continue with the rest of the task.";

test("a refused compound command names the sub-command the judge's reason quotes, and still runs nothing", async () => {
	const command = `npm run build && ${UNRECOGNIZED} | tee sync.log`;
	const { registry, ran, parks } = judgedRegistry(() =>
		answer("block", "publish", `\`${UNRECOGNIZED}\` uploads assets to a CDN.`),
	);
	const verdict = await registry.invoke({ tool: ToolNames.Bash, args: { command } });
	strictEqual(verdict.kind, "blocked");
	if (verdict.kind !== "blocked") return;
	match(verdict.reason, /safety judge blocked this bash call \(rule publish\)/u);
	ok(
		verdict.reason.includes(
			`This is a compound command of 3 sub-commands, and the block is about the sub-command \`${UNRECOGNIZED}\`.`,
		),
		verdict.reason,
	);
	match(verdict.reason, /Run that sub-command as its own call, apart from the rest/u);
	ok(!verdict.reason.includes(TODAYS_REFUSAL_ROUTE), verdict.reason);
	strictEqual(verdict.denial?.code, "safety-judge:publish");
	deepStrictEqual(ran, []);
	strictEqual(parks.length, 0);
});
