// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The one map from a loaded domain's name to the contract it publishes.
 * `DomainModule<N>` makes a module named N return `DomainContractMap[N]`, and
 * `getContract(N)` returns that same type, so a lookup needs no caller-chosen
 * cast and a module cannot publish a contract its name does not declare.
 * Adding a loaded domain means adding its row here.
 */
import type { AgentsContract } from "../domains/agents/contract.js";
import type { ConfigContract } from "../domains/config/contract.js";
import type { ContextContract } from "../domains/context/contract.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import type { ExtensionsContract } from "../domains/extensions/contract.js";
import type { HubContract } from "../domains/hub/contract.js";
import type { InteropContract } from "../domains/interop/contract.js";
import type { MemoryContract } from "../domains/memory/contract.js";
import type { MiddlewareContract } from "../domains/middleware/contract.js";
import type { PromptsContract } from "../domains/prompts/contract.js";
import type { ProvidersContract } from "../domains/providers/contract.js";
import type { SafetyContract } from "../domains/safety/contract.js";
import type { SchedulingContract } from "../domains/scheduling/contract.js";
import type { SessionContract } from "../domains/session/contract.js";
import type { TelemetryContract } from "../domains/telemetry/contract.js";

export interface DomainContractMap {
	agents: AgentsContract;
	config: ConfigContract;
	context: ContextContract;
	dispatch: DispatchContract;
	extensions: ExtensionsContract;
	hub: HubContract;
	interop: InteropContract;
	/** Declared inline by the composition root around its `MemoryRuntime`. */
	memory: MemoryContract;
	middleware: MiddlewareContract;
	/** Publishes nothing; stays loaded so teardown drops cached plugin snapshots. */
	plugins: Record<never, never>;
	prompts: PromptsContract;
	providers: ProvidersContract;
	safety: SafetyContract;
	scheduling: SchedulingContract;
	session: SessionContract;
	telemetry: TelemetryContract;
}

export type DomainName = keyof DomainContractMap;

/**
 * The one order every surface starts its domains in. `loadDomains` takes a caller's list only when it is a
 * duplicate-free subsequence of this one, and rule25c in `tests/boundaries/check-boundaries.ts` reads this array: a
 * domain value-imports another only when that one comes earlier here. A domain may read an earlier domain's contract
 * while it starts. A lookup of a later domain is legal only inside a closure that runs after boot, as config's read
 * of agents, hub's of providers and prompts' of scheduling do. Agents starts before prompts because the compiled
 * session prompt carries the fleet roster. Telemetry listens to the dispatch bus channels without reading dispatch's
 * contract, which lets scheduling sit between them.
 */
export const DOMAIN_START_ORDER: readonly DomainName[] = [
	"config",
	"safety",
	"extensions",
	"plugins",
	"agents",
	"hub",
	"providers",
	"telemetry",
	"session",
	"context",
	"middleware",
	"interop",
	"prompts",
	"scheduling",
	"dispatch",
	"memory",
];
