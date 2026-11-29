// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Intake for the models dispatched workers load (#379). A worker pins every
 * Ollama model it loads with `keep_alive: -1` and exits without releasing it,
 * because releasing on each worker exit would reload the model for every
 * sequential dispatch and pull it out from under a parallel sibling. The
 * orchestrator owns the release instead: each worker report is adopted into
 * this process's residency registries, which keeps the model out of mid-session
 * eviction and lets the release on exit reclaim it.
 *
 * A report carries ids only. The endpoint and any headers come from this
 * process's own resolved connection, never from the worker.
 */

import { isLoopbackUrl } from "../../core/project-connection-urls.js";
import { adoptWorkerLoadedModel } from "../../engine/apis/residency.js";
import type { WorkerModelLoad } from "../../lib/worker-wire/protocol.js";
import type { ConnectionDescriptor, RuntimeDescriptor } from "../providers/index.js";
import type { RunNodeIdentity } from "./types.js";

export interface WorkerModelLoadRoute {
	connection: ConnectionDescriptor;
	runtime: RuntimeDescriptor;
	wireModelId: string;
	node: RunNodeIdentity;
}

/**
 * Adopt one worker report for the route the orchestrator admitted. Returns
 * false, adopting nothing, when the report names another connection or model than
 * the admitted route, or when this process cannot reach the server the worker
 * loaded on: a loopback URL on a remote fleet node resolves to that node, not
 * to this host.
 */
export function adoptWorkerModelLoad(load: WorkerModelLoad, route: WorkerModelLoadRoute): boolean {
	if (load.connectionId !== route.connection.id || load.modelId !== route.wireModelId) return false;
	let baseUrl: string | undefined;
	let headers: Record<string, string> = {};
	try {
		const model = route.runtime.synthesizeModel(route.connection, route.wireModelId, null);
		baseUrl = model.baseUrl;
		headers = { ...(model.headers ?? {}) };
	} catch {
		return false;
	}
	if (!baseUrl) return false;
	if (route.node.kind !== "local" && isLoopbackUrl(baseUrl)) return false;
	return adoptWorkerLoadedModel(
		{ runtimeId: route.runtime.id, baseUrl, headers },
		{ modelId: load.modelId, aliasIds: [...load.aliasIds] },
	);
}
