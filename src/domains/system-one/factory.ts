// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The System One instance a composition root builds once: settings in, role `decide` (or `triage` for typed steering
 * triage) resolved per ask through `resolveSideRoute`, engines memoized, every ask through the runner.
 */

import type { PancodeSettings } from "../../core/config.js";
import type { ThinkingLevel } from "../../core/defaults.js";
import { sha256Hex } from "../../core/hash.js";
import type { CallRouteOrigin } from "../../core/telemetry/schemas.js";
import type { ProvidersContract } from "../providers/contract.js";
import {
	backgroundMemoryAdmissionLimit,
	endpointCapacityFor,
	foregroundStreamUsage,
	modelEndpointKey,
	modelStreamUsage,
} from "../providers/endpoint-capacity.js";
import type { LlmRequestAdmission, OneShotPort } from "../providers/one-shot.js";
import type { ConnectionDescriptor } from "../providers/types/connection-descriptor.js";
import type { RuntimeDescriptor } from "../providers/types/runtime-descriptor.js";
import { ENGINE_KINDS } from "./engine-kinds.js";
import type { EngineHost } from "./engines/shared.js";
import type { DecisionFlowCheck, RunnerRoute } from "./runner.js";
import { createRunner } from "./runner.js";
import { type ResolvedDecideEngine, resolveDecideRoutes, type SystemOneRole } from "./selection.js";
import type {
	AskOptions,
	DecisionEngine,
	DecisionPoint,
	EngineDestination,
	RouteInfo,
	SystemOne,
	Verdict,
} from "./types.js";

interface SystemOneDeps {
	settings: () => Readonly<PancodeSettings>;
	providers: Pick<ProvidersContract, "getConnection" | "getRuntime"> & Partial<Pick<ProvidersContract, "auth" | "list">>;
	credentialsPresent: () => ReadonlySet<string>;
	oneShot?: OneShotPort;
	admitLlmRequest?: LlmRequestAdmission;
	/** The session current now. Read when an ask starts, so a late answer names the session that asked. */
	currentSession?: () => string | null;
	/** The safety domain's information-flow check, applied to every outgoing engine request. */
	flowCheck?: DecisionFlowCheck;
}

export type SystemOneInstance = SystemOne;

interface Usable {
	readonly name: string;
	readonly cfg: PancodeSettings["systemOne"]["engines"][string];
	readonly connection: ConnectionDescriptor;
	readonly runtime: RuntimeDescriptor;
	readonly routeOrigin: CallRouteOrigin;
	readonly thinkingLevel?: ThinkingLevel;
}

const CREDENTIAL_CHECK_MS = 5_000;

/** Whether an optional ask would wait behind work already on this endpoint. It counts as background memory counts. */
function slotsFullOn(providers: SystemOneDeps["providers"], destination: EngineDestination): boolean {
	const connection = providers.getConnection(destination.connectionId);
	if (connection === null) return false;
	const endpointKey = modelEndpointKey(connection, destination.wireModelId);
	if (endpointKey === null) return false;
	const capacity = endpointCapacityFor({ connection, runtime: providers.getRuntime(connection.runtime) });
	return modelStreamUsage(foregroundStreamUsage(), endpointKey) >= backgroundMemoryAdmissionLimit(capacity);
}

export function createSystemOne(deps: SystemOneDeps): SystemOneInstance {
	const host: EngineHost = {
		auth: deps.providers.auth,
		credentialsPresent: deps.credentialsPresent,
		...(deps.admitLlmRequest ? { admitLlmRequest: deps.admitLlmRequest } : {}),
	};
	const runner = createRunner({
		...(deps.currentSession ? { currentSession: deps.currentSession } : {}),
		...(deps.flowCheck ? { flowCheck: deps.flowCheck } : {}),
		slotsFull: (destination) => slotsFullOn(deps.providers, destination),
	});
	// One engine per resolved target name, replaced when its configuration or route origin moves.
	const engines = new Map<string, { digest: string; engine: DecisionEngine }>();

	let credentialCheck: { at: number; present: ReadonlySet<string> } | null = null;

	/** Which declared runtime key is absent. Sampled every few seconds: building the set reparses the auth store. */
	function missingKey(runtime: RuntimeDescriptor): string | null {
		const required = runtime.credentialsEnvVar;
		if (required === undefined) return null;
		const now = performance.now();
		if (credentialCheck === null || now - credentialCheck.at > CREDENTIAL_CHECK_MS) {
			credentialCheck = { at: now, present: deps.credentialsPresent() };
		}
		return credentialCheck.present.has(required) ? null : `${required} is not set, so nothing is sent`;
	}

	function usableEngine(resolved: ResolvedDecideEngine): { usable: Usable } | { problem: string; cfg: Usable["cfg"] } {
		const { name, engine: cfg, connection, origin, thinkingLevel } = resolved;
		const runtime = deps.providers.getRuntime(connection.runtime);
		if (!runtime) return { problem: `runtime '${connection.runtime}' is not registered`, cfg };
		const problem = ENGINE_KINDS[cfg.kind].problem(
			{ name, cfg, connection, runtime, ...(deps.oneShot !== undefined ? { oneShot: deps.oneShot } : {}) },
			missingKey,
		);
		return problem !== null
			? { problem, cfg }
			: {
					usable: {
						name,
						cfg,
						connection,
						runtime,
						routeOrigin: origin,
						...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
					},
				};
	}

	function digestOf(usable: Usable): string {
		const { name, cfg, connection, runtime, routeOrigin, thinkingLevel } = usable;
		return sha256Hex(
			JSON.stringify({
				name,
				cfg,
				connection,
				runtime: runtime.id,
				routeOrigin,
				...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
				port: deps.oneShot !== undefined,
			}),
		);
	}

	function engineFor(usable: Usable): { digest: string; engine: DecisionEngine } {
		const digest = digestOf(usable);
		const held = engines.get(usable.name);
		if (held !== undefined && held.digest === digest) return held;
		const engine = ENGINE_KINDS[usable.cfg.kind].create({
			...usable,
			host,
			...(deps.oneShot !== undefined ? { oneShot: deps.oneShot } : {}),
		});
		const built = { digest, engine };
		engines.set(usable.name, built);
		return built;
	}

	function usableRoutes(role: SystemOneRole, announce: boolean): { routes: RunnerRoute[]; problems: string[] } {
		const settings = deps.settings();
		const resolved = resolveDecideRoutes(settings, deps.providers, role, { announce });
		const routes: RunnerRoute[] = [];
		const problems: string[] = [];
		if (resolved.resolution.status !== "routed") {
			problems.push(resolved.resolution.explanation[0] ?? `role '${role}' has no route`);
			return { routes, problems };
		}
		for (const item of resolved.engines) {
			const route = usableEngine(item);
			if ("problem" in route) {
				problems.push(route.problem);
				continue;
			}
			const built = engineFor(route.usable);
			routes.push({
				name: item.name,
				engine: built.engine,
				digest: built.digest,
				timeoutMs: ENGINE_KINDS[route.usable.cfg.kind].routeTimeoutMs,
			});
		}
		return { routes, problems };
	}

	return {
		bound(role: SystemOneRole = "decide"): boolean {
			try {
				const settings = deps.settings();
				const resolved = resolveDecideRoutes(settings, deps.providers, role, { announce: false });
				return resolved.engines.some((item) => "usable" in usableEngine(item));
			} catch {
				return false;
			}
		},
		async ask<O, V>(point: DecisionPoint<O, V>, object: O, options: AskOptions = {}): Promise<Verdict<V> | null> {
			try {
				const role: SystemOneRole = options.role ?? "decide";
				const { routes, problems } = usableRoutes(role, true);
				if (routes.length === 0) {
					options.onFailure?.(problems[0] ?? "System One has no route");
					return null;
				}
				return await runner.ask(routes, point, object, options);
			} catch (error) {
				// Nothing that goes wrong in System One may reach the caller's turn.
				try {
					options.onFailure?.(error instanceof Error ? error.message : String(error));
				} catch {
					// A caller's diagnostic observer cannot change the fallback.
				}
				return null;
			}
		},
		routes(role: SystemOneRole = "decide"): ReadonlyArray<RouteInfo> {
			const settings = deps.settings();
			const resolved = resolveDecideRoutes(settings, deps.providers, role, { announce: false });
			return resolved.engines.map((item): RouteInfo => {
				try {
					const route = usableEngine(item);
					if ("problem" in route) {
						return {
							name: item.name,
							problem: route.problem,
							kind: route.cfg.kind,
							connection: route.cfg.connection,
							model: route.cfg.model ?? null,
						};
					}
					const { engine } = engineFor(route.usable);
					return {
						name: item.name,
						kind: engine.kind,
						profile: engine.profile,
						connection: route.usable.cfg.connection,
						model: route.usable.cfg.model ?? null,
						windowTokens: engine.capabilities.windowTokens,
						windowCounts: engine.capabilities.windowCounts,
					};
				} catch (err) {
					return { name: item.name, problem: err instanceof Error ? err.message : String(err) };
				}
			});
		},
		breakers: () => runner.breakers(),
		// A changed pin is a new configuration, so a refusal of the old one no longer describes the engine.
		refusedEngines: () =>
			new Map(
				runner
					.refused()
					.filter((entry) => engines.get(entry.engine)?.digest === entry.digest)
					.map((entry) => [entry.engine, entry.reason]),
			),
	};
}
