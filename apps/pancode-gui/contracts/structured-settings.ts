// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Presentation metadata only. PanCode's settings parser remains the authority for every write. */

export type StructuredField = {
	key: string;
	label: string;
	kind?: "number" | "list" | "route";
	choices?: readonly string[];
	placeholder?: string;
};
export type StructuredSettingEditor = {
	kind: "map" | "values" | "list" | "rosters";
	name: string;
	fields: readonly StructuredField[];
};
export const STRUCTURED_SETTINGS: Readonly<Record<string, StructuredSettingEditor>> = {
	"fleet.rosters": {
		kind: "rosters",
		name: "Roster",
		fields: [
			{ key: "label", label: "Member label" },
			{ key: "route", label: "Route", kind: "route", placeholder: "connection/model[:thinking]" },
			{ key: "color", label: "Member color" },
			{ key: "agent", label: "Agent" },
		],
	},
	"fleet.hosts": {
		kind: "list",
		name: "Worker host",
		fields: [
			{ key: "id", label: "Host ID" },
			{ key: "host", label: "SSH host" },
			{ key: "user", label: "SSH user" },
			{ key: "port", label: "SSH port", kind: "number" },
			{ key: "identityFile", label: "Identity file path" },
			{ key: "pancodeEntry", label: "PanCode executable path" },
			{ key: "labels", label: "Host labels", kind: "list" },
			{ key: "maxWorkers", label: "Worker slots", kind: "number" },
			{ key: "residency", label: "Residency", choices: ["observe", "manage"] },
		],
	},
};
