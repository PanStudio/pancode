// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Route set picker facts and the words shared with slash completion (#97). */

import type { RouteResolution, RouteTable, RouteTarget } from "../routes.js";
import { countNoun } from "./count-words.js";

export interface RouteSetPreviewAssignment {
	readonly role: string;
	readonly targetText: string;
	readonly status: RouteResolution["status"];
	readonly fallbacksCount: number;
	readonly fromSet: boolean;
	readonly viaKey: string | null;
	readonly note?: string;
}

export interface RouteSetPreview {
	readonly name: string;
	readonly active: boolean;
	readonly isClear: boolean;
	readonly description: string;
	readonly descriptionSource: "explicit" | "auto";
	readonly assignments: readonly RouteSetPreviewAssignment[];
	readonly extraKeys: readonly string[];
	readonly shadowedBySession: readonly string[];
}

interface ParsedSet {
	readonly table: RouteTable;
	readonly description: string | null;
}

const oneLine = (text: string): string => text.replace(/[\s\p{Cc}]+/gu, " ").trim();

/** A null set is the action that removes just the session's `use` selection. */
export function summarizeRouteSetDescription(set: ParsedSet | null, savedSet?: string): string {
	if (!set) return savedSet ? `Reverts to saved set ${oneLine(savedSet)}` : "Reverts to saved project/user routes";
	if (set.description) return oneLine(set.description);
	const { routes, tasks } = set.table;
	const jobs = Object.keys(tasks);
	const keys = [...Object.keys(routes), ...jobs.map((job) => `task.${job}`)];
	if (keys.length === 0) return "Empty route set (inherits current routes)";

	const entries = Object.values(routes);
	const connections = new Set<string>();
	for (const entry of entries) {
		for (const target of entry.to) if (target !== "main") connections.add(target.connection);
	}
	const providers = [...connections].slice(0, 2);
	if (connections.size > 2) providers.push(`${connections.size - 2} more`);
	const roles = keys.join(", ");
	if (keys.length <= 3 && roles.length <= 36) {
		if (connections.size === 0) return oneLine(`Overrides ${roles}`);
		const direct = entries.every((entry) => entry.to.length > 0 && entry.to[0] !== "main");
		if (connections.size === 1 && direct && jobs.length === 0) return oneLine(`Overrides ${roles} on ${providers[0]}`);
	}
	const count = countNoun(keys.length, "route entry", "route entries");
	return providers.length ? oneLine(`${providers.join(" + ")}: ${count}`) : count;
}

/** The declared main target is a hint, not a live inventory probe on each keystroke. */
export function formatRouteSetAutocompleteDescription(
	set: ParsedSet,
	formatTarget: (target: RouteTarget) => string,
): string {
	const summary = summarizeRouteSetDescription(set);
	if (summary.length > 96) return `${Array.from(summary).slice(0, 93).join("").trimEnd()}...`;
	const main = set.table.routes.main;
	const first = main?.to.find((target) => target !== "main");
	const hint = main?.off ? "off" : first ? oneLine(formatTarget(first)) : null;
	if (!hint) return summary;
	const withMain = `${summary} (main: ${hint})`;
	return withMain.length <= 96 ? withMain : summary;
}
