// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type ManifestFlag, type ManifestPositional } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["run"],
	summary: "run one headless main-agent turn",
	hidden: false,
	usage: 'run [flags] [--] "<task>"',
	effects: ["read", "write-local", "network", "model"],
	outputs: [
		{ format: "text" },
		{ format: "json", schema: "run-result" },
		{ format: "stream-json", schema: "run-events" },
	],
	exit: { codes: [0, 1, 2, 3, 4, 5, 75, 124, 129, 130, 141, 143] },
	longRunning: true,
	stdin: "task",
	source: "spec",
});

/** `run`'s curated positionals, read directly by `help --json` instead of parsed from the synopsis. */
export const positionals: ReadonlyArray<ManifestPositional> = [{ name: "task", required: false, variadic: true }];

const main = "main" as const;
const agent = "agent" as const;

/** `run`'s flags (SPEC 6.4 and its mode matrix); `appliesTo` absent means main and `--agent` alike. */
export const RUN_FLAGS: ReadonlyArray<ManifestFlag> = [
	{ name: "--task-file", value: "path", conflicts: ["<task>", "@file", "-"] },
	{ name: "--trust-task-file", value: "boolean" },
	{ name: "--cwd", value: "path" },
	{ name: "--route", value: "string", repeatable: true },
	{ name: "--routes", value: "string" },
	{ name: "--model", value: "string" },
	{ name: "--thinking", value: "string" },
	{ name: "--temperature", value: "number" },
	{ name: "--top-p", value: "number" },
	{ name: "--top-k", value: "number" },
	{ name: "--min-p", value: "number" },
	{ name: "--presence-penalty", value: "number" },
	{ name: "--frequency-penalty", value: "number" },
	{ name: "--repeat-penalty", value: "number" },
	{ name: "--output-format", value: ["text", "json", "stream-json"] },
	{ name: "--output-schema", value: "path" },
	{ name: "--output-last-message", aliases: ["-o"], value: "path" },
	{ name: "--full-usage", value: "boolean" },
	{ name: "--output", value: "path", repeatable: true, appliesTo: main },
	{ name: "--dry-run", value: "boolean", appliesTo: main },
	{ name: "--show-system-prompt", value: "boolean", appliesTo: main },
	{ name: "--timeout", value: "duration" },
	{ name: "--max-cost-usd", value: "number" },
	{ name: "--require-priced", value: "boolean" },
	{ name: "--max-context-tokens", value: "string" },
	{ name: "--steer-channel", value: "path" },
	{ name: "--read-only", value: "boolean" },
	{ name: "--sandbox", value: ["required"] },
	{ name: "--skill", value: "string", repeatable: true, placement: "both" },
	{ name: "--no-skills", value: "boolean", placement: "both" },
	{ name: "--systemone", value: "string", appliesTo: main },
	{ name: "--autonomy", value: ["default", "yolo"], appliesTo: main },
	{ name: "--attach", value: ["observe", "approve", "pair"], appliesTo: main },
	{ name: "--turn-mode", value: ["answer", "proposal", "change"], appliesTo: main },
	{ name: "--allow-tools", value: "string", appliesTo: main },
	{ name: "--deny-tools", value: "string", appliesTo: main },
	{ name: "--delegate-tools", value: "string", appliesTo: main },
	{ name: "--no-delegate", value: "boolean", appliesTo: main },
	{ name: "--on-permission", value: ["deny", "fail"], appliesTo: main },
	{ name: "--resume", aliases: ["-r"], value: "string", appliesTo: main },
	{ name: "--continue", value: "boolean" },
	{ name: "--fork", value: "boolean", appliesTo: main },
	{ name: "--name", value: "string", appliesTo: main },
	{ name: "--verify", value: "string", repeatable: true, appliesTo: main },
	{ name: "--verify-timeout", value: "duration", appliesTo: main },
	{ name: "--fail-on-verify", value: "boolean", appliesTo: main },
	{ name: "--exit-code", value: "boolean", appliesTo: main },
	{ name: "--fail-on-noop", value: "boolean", appliesTo: main },
	{ name: "--answers", value: "path", appliesTo: main },
	{ name: "--max-requests", value: "number", appliesTo: main },
	{ name: "--max-tool-calls", value: "number", appliesTo: main },
	{ name: "--idempotency-key", value: "string", appliesTo: main },
	{ name: "--idempotency-ttl", value: "duration", appliesTo: main },
	{ name: "--status", value: "string", appliesTo: main },
	{ name: "--result", value: "string", appliesTo: main },
	{ name: "--agent", value: "string", appliesTo: agent },
	{ name: "--runtime", value: "string", appliesTo: agent },
	{ name: "--tool-profile", value: "string", appliesTo: agent },
	{ name: "--require", value: "string", repeatable: true, appliesTo: agent },
	{ name: "--record", value: "boolean", appliesTo: agent },
	{ name: "--worktree", value: "boolean", appliesTo: agent, conflicts: ["--review"] },
	{ name: "--review", value: "string", appliesTo: agent, conflicts: ["--worktree"] },
];

/** `run`'s full curated flag list for `help --json`, shared with `args.ts` via `RUN_FLAGS`. */
export const flags: ReadonlyArray<ManifestFlag> = RUN_FLAGS;
