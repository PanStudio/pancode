// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["acp"],
	summary: "serve PanCode as an ACP v1 agent over stdio",
	hidden: false,
	usage:
		"acp [--cwd PATH] [--attach observe|approve|pair] [--permission-timeout <duration>] [--autonomy LEVEL] [--allow-tools NAMES] [--delegate-tools NAMES] [--deny-tools NAMES] [--read-only] [--guardian --grant-file PATH]",
	effects: ["read", "write-local", "network", "model"],
	longRunning: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["acp", "auth", "login"],
		summary: "",
		hidden: false,
		usage: "acp [--cwd PATH] auth login",
		effects: ["read", "write-local", "network"],
	}),
] as const;
