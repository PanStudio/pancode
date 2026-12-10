// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A goal thread's own Panos configuration: the thread record carries it (`src/domains/session/thread-store.ts`) and
 * the settings stack layers it above the project's local file (`settings-layers.ts`). The shapes are the settings'
 * own: `routes` is a `RouteTableRaw` map and `autonomy` is `safety.autonomy`. An unset key falls through to the layers
 * below.
 */
import { type AutonomyLevel, isAutonomyLevel } from "../lib/autonomy/autonomy.js";
import type { RouteTableRaw } from "./route-layers.js";
import { parseRouteTable } from "./routes.js";
import { isRecord } from "./type-guards.js";

export type ThreadConfig = {
	/** Thread-scoped route table (same shape as `settings.routes`). */
	routes?: RouteTableRaw;
	autonomy?: AutonomyLevel;
};

const CONFIG_KEYS: ReadonlySet<string> = new Set(["routes", "autonomy"]);

/** Why a stored or edited thread config is not one, or null when it is. */
export function threadConfigIssue(value: unknown): string | null {
	if (!isRecord(value)) return "config is not an object";
	for (const key of Object.keys(value)) if (!CONFIG_KEYS.has(key)) return `config has unknown key '${key}'`;
	const { routes, autonomy } = value as ThreadConfig;
	if (routes !== undefined) {
		if (!isRecord(routes)) return "config routes is not a map";
		const parsed = parseRouteTable(routes);
		if (parsed.issues.length > 0) {
			const first = parsed.issues[0];
			return `config route '${first?.key ?? "(root)"}': ${first?.message ?? "invalid route"}`;
		}
	}
	if (autonomy !== undefined && !isAutonomyLevel(autonomy)) return "config autonomy is not an autonomy level";
	return null;
}

/**
 * The settings blob a thread config layers above the project's local file. `merged` is the stack below it, raw.
 * Yolo needs the operator's own acceptance, which only the user file carries.
 */
export function threadSettingsBlob(
	config: ThreadConfig,
	merged: Readonly<Record<string, unknown>>,
	drop: (path: string, message: string) => void,
): Record<string, unknown> {
	const blob: Record<string, unknown> = {};
	if (config.autonomy !== undefined) {
		const accepted = isRecord(merged.safety) && merged.safety.yoloAccepted === true;
		if (config.autonomy === "yolo" && !accepted)
			drop("safety.autonomy", "thread autonomy yolo needs yolo accepted in user settings; kept the layers below");
		else blob.safety = { autonomy: config.autonomy };
	}
	if (config.routes !== undefined && Object.keys(config.routes).length > 0) {
		blob.routes = { ...config.routes };
	}
	return blob;
}
