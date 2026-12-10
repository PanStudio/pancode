// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import type { PancodeSettings } from "../../core/config.js";
import { routeOf } from "../../core/route-layers.js";
import { agentRole, parseRouteTable, type RoleWant } from "../../core/routes.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import { pancodeDataDir } from "../../core/xdg.js";
import type { DispatchContract, DispatchRequest } from "../dispatch/contract.js";
import { canonicalMemoryRepositoryIdentity } from "./operations.js";
import { buildMemoryPromptSection } from "./prompt-section.js";
import { loadMemoryRecordsSync } from "./store.js";
import type { MemoryScope } from "./types.js";

const DISPATCH_MEMORY_SCOPES: ReadonlyArray<MemoryScope> = ["global", "repo", "runtime", "agent"];

/** The request fields that decide which routes a dispatch may take. */
interface DispatchMemoryRoute {
	agentId: string;
	/** The agent recipe's latency class, which picks the `agents.<want>` group its route falls back to. */
	wants?: RoleWant;
	route?: string | ReadonlyArray<string>;
	connection?: string;
	workerRuntime?: string;
}

/**
 * The memory section is compiled before fleet routing settles. Admit a
 * runtime-scoped record only when every permitted initial and fallback route is
 * constrained to the same runtime: a pinned connection, or a route whose
 * connection runtime the request also names.
 */
function dispatchMemoryRuntimeId(
	settings: Pick<PancodeSettings, "connections" | "routes" | "routeSets">,
	route: DispatchMemoryRoute,
): string | undefined {
	const configuredRuntime = (connectionId: string | null | undefined): string | undefined =>
		settings.connections.find((connection) => connection.id === connectionId)?.runtime;
	if (route.connection !== undefined) return configuredRuntime(route.connection);
	if (route.route !== undefined) {
		const targets = parseRouteTable({ seat: route.route }).table.routes.seat?.to ?? [];
		if (targets.length === 0) return undefined;
		const runtimes = new Set(
			targets.map((target) => {
				const connId = target === "main" ? routeOf(settings, "main").targets[0]?.connection : target.connection;
				return configuredRuntime(connId);
			}),
		);
		return runtimes.size === 1 ? [...runtimes][0] : undefined;
	}
	const targets = routeOf(settings, agentRole(route.agentId, route.wants ?? "balanced")).targets;
	if (targets.length === 0) return route.workerRuntime;
	const runtimes = new Set(targets.map((target) => configuredRuntime(target.connection)));
	if (runtimes.size !== 1) return undefined;
	const onlyRuntime = runtimes.values().next().value;
	if (onlyRuntime === undefined) return undefined;
	return route.workerRuntime === undefined || route.workerRuntime === onlyRuntime ? onlyRuntime : undefined;
}

/**
 * The durable memory section a dispatched worker carries, shared by headless
 * `run` and attended sessions so both gate records the same way. Throws when
 * the store cannot be read; callers decide how to report that.
 *
 * Repository records follow the worker, not the host: a request whose `cwd`
 * names another checkout carries that checkout's lessons and none of the
 * host's, the same way the worker resolves its own `cwd` against the host's.
 */
export function buildDispatchMemorySection(input: {
	dataDir: string;
	cwd: string;
	/** The request's own `cwd`, when it names one. */
	workerCwd?: string;
	settings: Pick<PancodeSettings, "connections" | "routes" | "routeSets" | "context">;
	route: DispatchMemoryRoute;
}): string {
	if (!input.settings.context.memory.enabled) return "";
	const records = loadMemoryRecordsSync(input.dataDir);
	const runtimeId = dispatchMemoryRuntimeId(input.settings, input.route);
	return buildMemoryPromptSection(records, {
		scopes: DISPATCH_MEMORY_SCOPES,
		activeRepository: canonicalMemoryRepositoryIdentity(
			input.workerCwd === undefined ? input.cwd : resolve(input.cwd, input.workerCwd),
		),
		activeRuntime: runtimeId === undefined ? null : { kind: "runtime", key: runtimeId },
		activeAgent: { kind: "agent", key: input.route.agentId },
	}).section;
}

/**
 * Every attended dispatch path (the dispatch tool, slash commands, turn control)
 * receives this one contract, so the durable memory section headless `run`
 * builds is sealed here once rather than at each request builder. A request
 * that already carries a section keeps it; an unreadable store sends none.
 */
export function withDispatchMemory(
	contract: DispatchContract | undefined,
	getSettings: () => Readonly<PancodeSettings> | undefined,
	wantsOf: (agentId: string) => RoleWant,
): DispatchContract | undefined {
	if (contract === undefined) return undefined;
	const withMemory = (request: DispatchRequest): DispatchRequest => {
		if (request.memorySection !== undefined) return request;
		const settings = effectiveSettings(getSettings);
		let section = "";
		try {
			section = buildDispatchMemorySection({
				dataDir: pancodeDataDir(),
				cwd: process.cwd(),
				...(request.cwd !== undefined ? { workerCwd: request.cwd } : {}),
				settings,
				route: {
					agentId: request.agentId,
					wants: wantsOf(request.agentId),
					...(request.route !== undefined ? { route: request.route } : {}),
					...(request.connection !== undefined ? { connection: request.connection } : {}),
					...(request.workerRuntime !== undefined ? { workerRuntime: request.workerRuntime } : {}),
				},
			});
		} catch {
			// Memory is advisory; a store that cannot be read must not block the dispatch.
		}
		return section.length > 0 ? { ...request, memorySection: section } : request;
	};
	return {
		...contract,
		dispatch: (request, observer, preparation) => contract.dispatch(withMemory(request), observer, preparation),
		dispatchBatch: (requests, preparation) => contract.dispatchBatch(requests.map(withMemory), preparation),
	};
}
