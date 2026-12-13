// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["auth"],
	summary: "list, check, sign in to or sign out of connection and runtime credentials",
	hidden: false,
	usage: "auth [--json]",
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["auth", "list"],
		summary: "",
		hidden: false,
		usage: "auth list [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["auth", "login"],
		summary: "",
		hidden: false,
		usage: "auth login [connection-or-runtime] [--api-key <value>] [--method browser|device]",
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["auth", "logout"],
		summary: "",
		hidden: false,
		usage: "auth logout [connection-or-runtime]",
	}),
	defineCommandSpec({
		path: ["auth", "status"],
		summary: "",
		hidden: false,
		usage: "auth status [connection-or-runtime] [--json]",
		effects: ["read"],
	}),
] as const;

/** `auth login --api-key` stores the key in the credential store under the runtime id (SPEC 6.4, review R08). */
export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{
		path: ["auth", "login"],
		flags: [{ name: "--api-key", value: "string", placement: "leaf", persistence: "persisted" }],
	},
];
