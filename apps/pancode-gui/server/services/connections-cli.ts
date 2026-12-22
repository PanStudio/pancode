// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Value } from "typebox/value";
import { CliConnections, type ConnectionOperationResult, Routing } from "../../contracts/connections-cli.js";
import {
	ACP_CONNECTION_MODEL_LIMIT,
	ACP_CONNECTIONS_LIST_METHOD,
	ACP_CONNECTIONS_PROBE_METHOD,
	ACP_MODELS_LIST_METHOD,
	ACP_ROUTES_GET_METHOD,
	ACP_ROUTES_SET_METHOD,
	ACP_TRUNCATED_META_KEY,
	AcpConnectionList,
	AcpConnectionProbe,
	AcpModelsListResult,
	AcpRoutesGetResult,
	type AcpRoutesSetParams,
} from "../../contracts/wire.js";
import type { AcpClient } from "../acp/client.js";
import { missingComponentRemedy } from "../acp/error-model.js";
import type { Supervisor } from "../acp/supervisor.js";
import type { CliRunner } from "./cli-runner.js";
import { fingerprint, type OperationRegistry } from "./operations.js";
import { AppProblem } from "./problem.js";
import type { SettingsService } from "./settings.js";
import type { WorkspaceService } from "./workspaces.js";

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new AppProblem("operation_failed", "PanCode returned an invalid inventory.");
	return value as Record<string, unknown>;
}
function text(value: unknown): string {
	if (typeof value !== "string" || value.length > 256)
		throw new AppProblem("operation_failed", "PanCode returned an invalid inventory field.");
	return value;
}
const optionalText = (value: unknown) => (value === undefined || value === null ? null : text(value));
function items(value: unknown): unknown[] {
	if (!Array.isArray(value) || value.length > 100_000)
		throw new AppProblem("operation_failed", "PanCode returned an invalid inventory collection.");
	return value;
}
async function readConnections(client: AcpClient): Promise<CliConnections> {
	if (!client.capabilities.connections?.list)
		throw new AppProblem("unsupported", "This PanCode build does not expose connection inventory.");
	const raw = Value.Clean(AcpConnectionList, await client.request(ACP_CONNECTIONS_LIST_METHOD, {}));
	if (!Value.Check(AcpConnectionList, raw))
		throw new AppProblem("upstream_acp", "PanCode returned an invalid connection inventory.");
	const result = {
		connections: raw.connections.map((connection) => ({
			id: connection.id,
			runtime: connection.runtime,
			url: connection.url ?? null,
			builtIn: connection.url === undefined,
			defaultModel: connection.defaultModel ?? null,
			available: connection.available ?? false,
			health: connection.health ?? "unknown",
			tier: connection.tier ?? "unknown",
			...(connection.data !== undefined ? { data: connection.data } : {}),
			models: connection.models,
			modelsTruncated: connection.modelsTruncated ?? connection.models.length >= ACP_CONNECTION_MODEL_LIMIT,
			contextWindow: connection.contextWindow ?? null,
		})),
		truncated: raw._meta?.[ACP_TRUNCATED_META_KEY] === true,
	};
	if (!Value.Check(CliConnections, result))
		throw new AppProblem("upstream_acp", "PanCode returned an invalid connection projection.");
	return result;
}
/** What a probe that did not reach the connection means, in the words the connection card uses. */
const PROBE_FAILURE: Record<NonNullable<AcpConnectionProbe["reason"]>, string> = {
	"not-configured": "Connection is not reachable: PanCode has no usable credential for it.",
	unreachable: "Connection is not reachable: it did not answer the check.",
	unsupported: "This runtime offers no connection check, so reachability is unknown.",
	"probe-failed": "The connection check could not run, so reachability is unknown.",
	"component-missing": "Connection cannot run yet: its runtime needs a component that is not installed.",
};
/** The probe's sentence for the connection card; a missing component names itself and its install command. */
function probeFailure(probe: AcpConnectionProbe | undefined): string {
	const remedy = probe?.reason === "component-missing" ? missingComponentRemedy(probe.component) : null;
	return remedy !== null
		? `Connection cannot run yet: ${remedy}, then check again.`
		: PROBE_FAILURE[probe?.reason ?? "probe-failed"];
}
export class ConnectionsService {
	constructor(
		private readonly runner: CliRunner,
		private readonly workspaces: WorkspaceService,
		private readonly settings: SettingsService,
		private readonly operations: OperationRegistry,
		private readonly supervisor: Supervisor,
	) {}
	/** `null` reads the user's own connections, with no project layer over them. */
	private control<T>(workspaceId: string | null, read: (client: AcpClient) => Promise<T>, signal?: AbortSignal) {
		return workspaceId === null
			? this.supervisor.installationControl(read, signal)
			: this.supervisor.workspaceControl(workspaceId, read, signal);
	}
	async list(workspaceId: string | null, signal?: AbortSignal) {
		return this.control(workspaceId, readConnections, signal);
	}
	async mutate(workspaceId: string | null, id: string, action: "probe" | "use" | "remove" | "signout", key: string) {
		const cwd = await this.workspaces.cwd(workspaceId);
		return this.operations.create({
			kind: `connections.${action}`,
			scope: workspaceId ?? "installation",
			key,
			fingerprint: fingerprint({ workspaceId, id, action }),
			cancellable: action === "probe",
			run: async (progress, signal): Promise<ConnectionOperationResult> => {
				progress(
					action === "probe"
						? "PanCode is probing the selected connection."
						: action === "signout"
							? "PanCode is removing the stored credential."
							: "PanCode is updating user connection settings.",
				);
				let probe: AcpConnectionProbe | undefined;
				let probedConnections: CliConnections | undefined;
				try {
					if (action === "probe") {
						const result = await this.control(
							workspaceId,
							async (client) => {
								if (!client.capabilities.connections?.probe)
									throw new AppProblem("unsupported", "This PanCode build does not expose connection probes.");
								const probe = Value.Clean(
									AcpConnectionProbe,
									await client.request(ACP_CONNECTIONS_PROBE_METHOD, { connectionId: id }, 60_000),
								);
								if (!Value.Check(AcpConnectionProbe, probe) || probe.connectionId !== id)
									throw new AppProblem("upstream_acp", "PanCode returned an invalid connection probe.");
								return { probe, connections: await readConnections(client) };
							},
							signal,
						);
						probe = result.probe;
						probedConnections = result.connections;
					} else {
						await this.runner.run({ kind: `connections.${action}`, id }, cwd, signal);
					}
				} catch (error) {
					// The runner keeps no stderr, so the two reasons `auth logout` exits non-zero are named here.
					if (action === "signout" && error instanceof AppProblem && /exit code 1\b/.test(error.message))
						throw new AppProblem(
							"operation_failed",
							`Nothing was removed for ${id}. Either PanCode has no stored credential for it, or its key comes from an environment variable, which is cleared where it is set.`,
						);
					throw error;
				}
				let connections: CliConnections;
				let settings: Awaited<ReturnType<SettingsService["settings"]>> | undefined;
				try {
					connections = probedConnections ?? (await this.list(workspaceId));
					if (action === "use") settings = await this.settings.settings(workspaceId ?? undefined);
				} catch (error) {
					if (action === "probe") throw error;
					throw new AppProblem(
						"operation_failed",
						"PanCode applied the change, but the follow-up read failed. Settings may already be changed; refresh before retrying.",
					);
				}
				return {
					kind: "connections",
					id,
					exitCode: 0,
					message:
						action === "probe"
							? probe?.healthy
								? `Connection is reachable${probe.latencyMs === null ? "" : ` · ${probe.latencyMs} ms`}.`
								: probeFailure(probe)
							: action === "signout"
								? `Signed out of ${id}. Its stored credential is removed; the connection stays configured and needs a new sign-in before it is used.`
								: "User connection settings updated.",
					connections: connections,
					...(probe ? { probe } : {}),
					...(settings ? { settings } : {}),
				};
			},
		});
	}
	async routing(workspaceId: string | null, signal?: AbortSignal): Promise<Routing> {
		const cwd = await this.workspaces.cwd(workspaceId);
		const readTable = async (): Promise<AcpRoutesGetResult & Pick<Routing, "picker">> => {
			try {
				return await this.control(
					workspaceId,
					async (client) => {
						if (!client.capabilities.routes?.get) throw new AppProblem("unsupported", "Routes method unavailable.");
						const raw = Value.Clean(AcpRoutesGetResult, await client.request(ACP_ROUTES_GET_METHOD, {}));
						if (!Value.Check(AcpRoutesGetResult, raw))
							throw new AppProblem("upstream_acp", "PanCode returned an invalid routes table.");
						const picker = Value.Clean(AcpModelsListResult, await client.request(ACP_MODELS_LIST_METHOD, { jobs: true }));
						if (!Value.Check(AcpModelsListResult, picker))
							throw new AppProblem("upstream_acp", "PanCode returned an invalid model list.");
						return { ...raw, picker };
					},
					signal,
				);
			} catch {
				// Fall back to the offline layered-settings projection when ACP is unavailable.
				const offline = Value.Clean(AcpRoutesGetResult, await this.settings.routing(workspaceId));
				if (!Value.Check(AcpRoutesGetResult, offline))
					throw new AppProblem("operation_failed", "PanCode returned an invalid routing projection.");
				return { ...offline, picker: null };
			}
		};
		const [rawModels, table] = await Promise.all([this.runner.run({ kind: "routing.models" }, cwd, signal), readTable()]);
		const models = items(rawModels);
		const result: Routing = {
			...table,
			models: models.slice(0, 2000).map((value) => {
				const row = object(value);
				return {
					connection: text(row.connectionId),
					runtime: text(row.runtimeId),
					id: optionalText(row.modelId),
					capabilities: text(row.caps),
					context: typeof row.contextWindow === "number" && row.contextWindow > 0 ? row.contextWindow : null,
					maxOutputTokens: typeof row.maxTokens === "number" && row.maxTokens > 0 ? row.maxTokens : null,
					state: optionalText(row.state),
				};
			}),
			truncated: models.length > 2000,
		};
		if (!Value.Check(Routing, result))
			throw new AppProblem("operation_failed", "PanCode returned an invalid routing projection.");
		return result;
	}
	async setRoute(
		workspaceId: string | null,
		body: AcpRoutesSetParams,
		signal?: AbortSignal,
	): Promise<AcpRoutesGetResult> {
		return this.control(
			workspaceId,
			async (client) => {
				if (!client.capabilities.routes?.set)
					throw new AppProblem("unsupported", "This PanCode build does not support editing routes over ACP.");
				const raw = Value.Clean(AcpRoutesGetResult, await client.request(ACP_ROUTES_SET_METHOD, body));
				if (!Value.Check(AcpRoutesGetResult, raw))
					throw new AppProblem("upstream_acp", "PanCode returned an invalid routes table.");
				return raw;
			},
			signal,
		);
	}
}
