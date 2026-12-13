// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isIP, type Server } from "node:net";
import { isLoopbackUrl } from "../../core/project-connection-urls.js";
import type { ModelRouteBinding } from "../../core/sandbox/egress/model-route-client.js";
import { isDeniedEgressAddress } from "../../core/sandbox/egress/policy.js";
import { MODEL_ROUTE_PORT } from "../../core/sandbox/egress/setup.js";
import type { WorkerIsolationMode } from "../../core/sandbox/types.js";
import type { WorkerSpec } from "../../lib/worker-wire/spec-contract.js";
import type { ProvidersContract } from "../providers/index.js";
import { connectionRequiresAuth } from "../providers/index.js";
import type { ConnectionDescriptor } from "../providers/types/connection-descriptor.js";
import type { ResolvedConnection } from "./connection-resolution.js";
import type { WorkerIsolationOptions } from "./worker-spawn.js";

/**
 * `safety.workerIsolation: process` (D14): which launches can run with the credential on the host, behind a model
 * route, and the per-launch route itself. A launch that cannot is refused with the reason, never silently run the
 * old way.
 */

/** The pi-ai APIs whose clients send one bearer- or key-shaped header the route can swap. */
const ROUTED_APIS: ReadonlySet<string> = new Set([
	"openai-codex-responses",
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
]);

const SETTING = "safety.workerIsolation: process";

function unsupported(reason: string): string {
	return `worker isolation unsupported: ${reason}. Set safety.workerIsolation to children in your user settings to run it with the worker holding its credential, or pick another connection.`;
}

interface IsolationFacts {
	connection: Pick<ResolvedConnection, "connection" | "runtime" | "wireModelId">;
	/** Null or a local host. */
	localPlacement: boolean;
	/** The backend the run's sandbox placement resolved, and why its seccomp baseline or network namespace is missing, if either is. */
	sandbox?: { backend: "bwrap" | "seatbelt" | "none"; degraded?: string; networkIsolation?: string };
	platform?: NodeJS.Platform;
}

/** The provider origin the worker's model and probes address, from the same synthesis the worker runs. */
function workerModelOrigin(connection: IsolationFacts["connection"]): { api: string; origin: string } | null {
	try {
		const model = connection.runtime.synthesizeModel(connection.connection, connection.wireModelId, null);
		if (!model.baseUrl) return null;
		return { api: model.api, origin: new URL(model.baseUrl).origin };
	} catch {
		return null;
	}
}

/** Why this launch cannot run with process isolation, or null when it can. The check is static; credentials come later. */
function workerIsolationRefusal(facts: IsolationFacts): string | null {
	const { runtime, connection } = facts.connection;
	const platform = facts.platform ?? process.platform;
	if (platform !== "linux") return unsupported(`${SETTING} requires Linux bwrap; this host is ${platform}`);
	if (runtime.auth === "claude-cli") return unsupported(`${runtime.id} is a CLI peer that owns its process and login`);
	if (runtime.kind === "sdk") return unsupported(`${runtime.id} is an SDK runtime that holds its own credential`);
	if (runtime.kind !== "http") return unsupported(`${runtime.id} is a CLI peer that owns its process and login`);
	if (!facts.localPlacement)
		return unsupported("this worker is placed on a fleet host, and only workers on this host are routed");
	if (facts.sandbox !== undefined && facts.sandbox.backend !== "bwrap")
		return unsupported(
			`${SETTING} runs the worker under bwrap, and this launch has none (safety.sandbox is off or no backend is available)`,
		);
	if (facts.sandbox?.degraded !== undefined)
		return unsupported(`${SETTING} needs the seccomp baseline (${facts.sandbox.degraded})`);
	if (facts.sandbox?.networkIsolation !== undefined)
		return unsupported(`${SETTING} needs a network namespace (${facts.sandbox.networkIsolation})`);
	if (runtime.tier === "local-native")
		return unsupported(`${runtime.id} is a local model server whose residency control needs host loopback`);
	if (!connectionRequiresAuth(connection, runtime))
		return unsupported(`connection ${connection.id} needs no credential, so there is nothing to keep on the host`);
	const route = workerModelOrigin(facts.connection);
	if (route === null) return unsupported(`connection ${connection.id} has no model URL to route`);
	if (!ROUTED_APIS.has(route.api))
		return unsupported(`${runtime.id} speaks ${route.api}, whose authentication the model route does not carry`);
	const host = new URL(route.origin).hostname.replace(/^\[|\]$/gu, "");
	if (isLoopbackUrl(route.origin) || (isIP(host) !== 0 && isDeniedEgressAddress(host)))
		return unsupported(`connection ${connection.id} is served from ${route.origin}, a local or private address`);
	return null;
}

/** Throws the refusal for a native launch under process isolation. */
export function assertWorkerIsolationAdmitted(mode: WorkerIsolationMode | undefined, facts: IsolationFacts): void {
	if (mode !== "process") return;
	const refusal = workerIsolationRefusal(facts);
	if (refusal !== null) throw new Error(`dispatch: ${refusal}`);
}

/** ACP peers run their own agent process with their own login. */
export function assertAcpWorkerIsolationAdmitted(mode: WorkerIsolationMode | undefined, agentId: string): void {
	if (mode === "process")
		throw new Error(`dispatch: ${unsupported(`ACP agent ${agentId} runs its own process with its own login`)}`);
}

/** One launch's route, served on the listener the worker's sandbox hands over, until the worker exits. */
export interface OpenWorkerModelRoute {
	binding: ModelRouteBinding;
	serve(listener: Server): void;
	receipts(): ReturnType<import("../../core/sandbox/egress/model-route.js").ModelRoute["receipts"]>;
	close(): void;
}

function noCredential(connection: ConnectionDescriptor, detail: string | null): Error {
	return new Error(
		`dispatch: worker isolation could not resolve a credential for connection ${connection.id}${detail ? `: ${detail}` : ""}`,
	);
}

/**
 * Builds the route for one launch and shapes its surrogate from the credential resolved now. The route re-resolves
 * on every request, so an OAuth key refreshed meanwhile is the one sent.
 */
export async function openWorkerModelRoute(
	providers: Pick<ProvidersContract, "auth">,
	connection: IsolationFacts["connection"],
	signal?: AbortSignal,
): Promise<OpenWorkerModelRoute> {
	const upstream = workerModelOrigin(connection);
	if (upstream === null) throw new Error(`dispatch: connection ${connection.connection.id} has no model URL to route`);
	const resolveWith = async (rejectedApiKey?: string, requestSignal?: AbortSignal) => {
		const auth = await providers.auth.resolveForConnection(connection.connection, connection.runtime, {
			...(requestSignal !== undefined ? { signal: requestSignal } : {}),
			...(rejectedApiKey !== undefined ? { rejectedApiKey } : {}),
		});
		if (!auth.available || !auth.apiKey) throw noCredential(connection.connection, auth.detail);
		return {
			apiKey: auth.apiKey,
			...(connection.connection.auth?.headers !== undefined ? { headers: connection.connection.auth.headers } : {}),
		};
	};
	// Only the initial startup resolution uses the admission signal; post-launch refreshes on a live
	// detached worker must stay independent if a queued sibling's startup admission is canceled later.
	const first = await resolveWith(undefined, signal);
	const { createModelRoute, modelRouteSurrogate } = await import("../../core/sandbox/egress/model-route.js");
	const surrogate = modelRouteSurrogate(upstream.api, first.apiKey);
	if (surrogate === null)
		throw new Error(
			`dispatch: worker isolation needs the ChatGPT account in the ${connection.runtime.id} login of connection ${connection.connection.id}; sign in again with /login ${connection.runtime.id}`,
		);
	const route = createModelRoute({
		origin: upstream.origin,
		surrogate,
		resolve: (rejectedApiKey) => resolveWith(rejectedApiKey),
	});
	return {
		binding: { origin: upstream.origin, route: `http://127.0.0.1:${MODEL_ROUTE_PORT}`, surrogate },
		serve: (listener) => route.serve(listener),
		receipts: () => route.receipts(),
		close: () => route.close(),
	};
}

/** The spawn options that run this launch's worker under bwrap behind its route. */
export function workerIsolationSpawn(
	route: OpenWorkerModelRoute,
	spec: Pick<WorkerSpec, "sandbox" | "taskWorktree">,
	connection: IsolationFacts["connection"],
): WorkerIsolationOptions {
	if (spec.sandbox === undefined)
		throw new Error(`dispatch: ${unsupported(`${SETTING} runs the worker under bwrap, and safety.sandbox is off`)}`);
	const credentialEnv = [connection.connection.auth?.apiKeyEnvVar, connection.runtime.credentialsEnvVar].filter(
		(name): name is string => typeof name === "string" && name.length > 0,
	);
	return {
		policy: spec.sandbox,
		serveModelRoute: route.serve,
		...(spec.taskWorktree !== undefined
			? { taskWorktree: { path: spec.taskWorktree.path, branch: spec.taskWorktree.branch } }
			: {}),
		credentialEnv,
	};
}
