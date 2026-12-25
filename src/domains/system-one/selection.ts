// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * System One route resolution through role `decide` (or `triage` for typed steering triage).
 *
 * `targets` of the resolved role are the ordered engines: a matching `systemOne.engines` entry sets `kind` when
 * declared; otherwise a target whose runtime implements `decide` runs engine kind `systemone`, and any other runs
 * `llm`. Nothing here constructs an engine, reads a credential or sends a request.
 */

import type { PancodeSettings } from "../../core/config.js";
import type { ThinkingLevel } from "../../core/defaults.js";
import { keepConnectionOrigins } from "../../core/project-connection-urls.js";
import { attachRouteLayers, buildRouteLayer, overlayRouteLayer, routeLayersOf } from "../../core/route-layers.js";
import { formatRouteTarget } from "../../core/routes.js";
import type { CallRouteOrigin } from "../../core/telemetry/schemas.js";
import { connectionImplementsDecide, resolveSideRoute, type SideRouteResolution } from "../providers/cold-route.js";
import type { ProvidersContract } from "../providers/contract.js";
import type { ConnectionDescriptor } from "../providers/types/connection-descriptor.js";

type EngineSettings = PancodeSettings["systemOne"]["engines"][string];
export type SystemOneRole = "decide" | "triage";

export interface ResolvedDecideEngine {
	/** Stable display/route key for this target (`connection[/model]`). */
	readonly name: string;
	readonly engine: EngineSettings;
	readonly connection: ConnectionDescriptor;
	readonly origin: CallRouteOrigin;
	readonly thinkingLevel?: ThinkingLevel;
}

export interface DecideRouteResolution {
	readonly resolution: SideRouteResolution;
	readonly engines: ReadonlyArray<ResolvedDecideEngine>;
}

/** A list as a flag or CLI argument writes it: `conn1,conn2`. One entry stays a string. */
export function parseRouteList(text: string): string | string[] {
	const names = text
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
	return names.length === 1 ? (names[0] as string) : names;
}

/** The settings a call with `--systemone <use>` decides by; without one, the settings as they are. */
export function withDecideRoute(
	settings: Readonly<PancodeSettings>,
	use: string | undefined,
): Readonly<PancodeSettings> {
	if (use === undefined) return settings;
	const next = structuredClone(settings);
	keepConnectionOrigins(settings.connections, next.connections);
	const baseLayers = routeLayersOf(settings, { includeDefault: false });
	const callLayer = buildRouteLayer("call", { decide: parseRouteList(use) }, next.routeSets);
	attachRouteLayers(next, overlayRouteLayer(baseLayers, callLayer));
	return next;
}

function matchingDeclaredEngine(
	settings: Readonly<PancodeSettings>,
	connectionId: string,
	model: string | null,
): EngineSettings | undefined {
	const declared = Object.values(settings.systemOne.engines);
	return (
		declared.find((entry) => entry.connection === connectionId && (model === null || entry.model === model)) ??
		declared.find((entry) => entry.connection === connectionId && entry.model === undefined)
	);
}

/**
 * Resolve role `decide` (or `triage`) through `resolveSideRoute`. Each target in `targets` becomes one ordered
 * engine: a matching `systemOne.engines` entry sets `kind` when declared; otherwise a target whose runtime implements
 * `decide` runs engine kind `systemone`, and any other runs `llm`.
 */
export function resolveDecideRoutes(
	settings: Readonly<PancodeSettings>,
	providers?: Partial<Pick<ProvidersContract, "list" | "getConnection" | "getRuntime">>,
	role: SystemOneRole = "decide",
	options: { announce?: boolean } = { announce: false },
): DecideRouteResolution {
	const resolution = resolveSideRoute(providers, settings, role, options);
	if (resolution.status !== "routed" || resolution.targets.length === 0) {
		return { resolution, engines: [] };
	}
	const engines: ResolvedDecideEngine[] = [];
	for (const entry of resolution.targets) {
		const connection =
			providers?.getConnection?.(entry.target.connection) ??
			settings.connections.find((candidate) => candidate.id === entry.target.connection);
		if (connection === undefined) continue;
		const decides = connectionImplementsDecide(providers, connection);
		const declared = matchingDeclaredEngine(settings, connection.id, entry.model);
		const kind: EngineSettings["kind"] = declared?.kind ?? (decides ? "systemone" : "llm");
		const model = entry.model ?? declared?.model;
		const profile = kind === "systemone" && declared?.kind === "systemone" ? declared.profile : undefined;
		const engine: EngineSettings = {
			kind,
			connection: connection.id,
			...(model !== undefined ? { model } : {}),
			...(profile !== undefined ? { profile } : {}),
		};
		engines.push({
			name: formatRouteTarget({ connection: connection.id, model: entry.model, thinkingLevel: null }),
			engine,
			connection,
			origin: entry.origin,
			...(entry.target.thinkingLevel !== null ? { thinkingLevel: entry.target.thinkingLevel } : {}),
		});
	}
	return { resolution, engines };
}
