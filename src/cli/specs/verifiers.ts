// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["verifiers"],
	summary: "discover, inspect, author, validate, edit, baseline, or dry-run project checks",
	hidden: false,
});

const FIELD_FLAGS = [
	{ name: "--check-cwd", value: "path" },
	{ name: "--timeout", value: "duration" },
	{ name: "--tags", value: "string" },
	{ name: "--kind", value: ["command", "numeric-compare", "perf-budget", "reproduce", "browser"] },
	{ name: "--reference", value: "path" },
	{ name: "--tolerance", value: "string" },
	{ name: "--budget", value: "duration" },
	{ name: "--budget-relative", value: "number" },
	{ name: "--baseline", value: "path" },
	{ name: "--input", value: "string", repeatable: true },
	{ name: "--compare", value: ["twice"] },
	{ name: "--environment", value: ["worktree", "copy"] },
	{ name: "--seed", value: "string" },
	{ name: "--units", value: "string" },
	{ name: "--shapes", value: "string" },
	{ name: "--url", value: "string" },
	{ name: "--ready", value: "string" },
	{ name: "--steps", value: "path" },
	{ name: "--assert", value: "string" },
] as const;

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["verifiers", "add"], flags: FIELD_FLAGS },
	{ path: ["verifiers", "edit"], flags: FIELD_FLAGS },
];
