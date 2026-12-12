// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Host resource observation, taken by the worker process on the host that will
 * execute the run.
 *
 * CPU and memory come from the OS and are always observable. GPU count, VRAM,
 * and model residency are reported unknown on the announce frame (host
 * preflight observes GPUs separately) so worker startup never forks a
 * synchronous driver probe for fields the announce path does not consume.
 *
 * Nothing here evicts or reshapes residency. Observation only.
 */

import { cpus, freemem, hostname, totalmem } from "node:os";
import {
	knownResource,
	UNKNOWN_RESOURCE,
	WORKER_RESOURCE_LABEL_MAX,
	type WorkerResourceFacts,
	type WorkerResourceValue,
} from "../lib/worker-wire/protocol.js";

function observePositive(value: number): WorkerResourceValue<number> {
	return Number.isFinite(value) && value > 0 ? knownResource(value) : UNKNOWN_RESOURCE;
}

/** Observe this host's bounded resource facts for the worker announcement. */
export function observeWorkerResourceFacts(labels: ReadonlyArray<string> = []): WorkerResourceFacts {
	return {
		labels: [...labels].slice(0, WORKER_RESOURCE_LABEL_MAX),
		cpuCount: observePositive(cpus().length),
		totalMemoryBytes: observePositive(totalmem()),
		freeMemoryBytes: observePositive(freemem()),
		gpuCount: UNKNOWN_RESOURCE,
		vramBytes: UNKNOWN_RESOURCE,
		residentModels: UNKNOWN_RESOURCE,
	};
}

/** Host identity as this host reports it, never as the orchestrator assumes it. */
export function observeHostIdentity(): string {
	const name = hostname();
	return name.length > 0 ? name : "unknown-host";
}
