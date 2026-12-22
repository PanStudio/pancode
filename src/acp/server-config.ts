// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The ACP server's session configuration: modes, trust, config options, models, safe settings, and connections. */

import { Value } from "typebox/value";
import { readLayeredSettings } from "../core/settings-layers.js";
import { isRecord } from "../core/type-guards.js";
import type { ThinkingLevel } from "../core/views/thinking-levels.js";
import { type ConnectionStatus, PROVIDER_PROBE_TIMEOUT_MS } from "../domains/providers/contract.js";
import { pickerRows } from "../domains/providers/index.js";
import { resolveRuntimeConnection } from "../domains/providers/runtime-resolution.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import { isAutonomyLevel } from "../lib/autonomy/autonomy.js";
import { clampThinkingLevel, selectModel } from "../session-control/index.js";
import { AcpRequestError } from "./errors.js";
import { requireBoundedClientString, safeStoredIdentifier } from "./server-bounds.js";
import { assertParamKeys } from "./server-guards.js";
import type { AcpSafeConnectionProjection } from "./server-models.js";
import {
	ACP_EMPTY_MODELS_LIST_BYTES,
	ACP_EMPTY_TRUNCATED_CONNECTION_LIST_BYTES,
	ACP_MAX_CONNECTION_LIST_RESULT_BYTES,
	ACP_THINKING_LEVEL_SET,
	configOptions,
	connectionModelCandidates,
	listedLive,
	modelNotDeclared,
	modelSelectionErrorText,
	probeMissingComponent,
	safeConnectionProjection,
	safePickerRowProjection,
	safeProbeReason,
	safeSettingsProjection,
	sessionThinking,
} from "./server-models.js";
import type { PancodeAcpServerOptions } from "./server-options.js";
import type { AcpServerScope } from "./server-scope.js";
import type { AcpServerSession } from "./server-tool-updates.js";
import { trustResultMeta } from "./trust-notice.js";
import {
	ACP_CONNECTIONS_LIST_METHOD,
	ACP_CONNECTIONS_PROBE_METHOD,
	ACP_MAX_CONNECTION_ID_BYTES,
	ACP_MAX_CONNECTIONS,
	ACP_MAX_MODEL_ID_BYTES,
	ACP_MAX_MODEL_PICKER_ROWS,
	ACP_MODELS_LIST_METHOD,
	ACP_ROUTES_GET_METHOD,
	ACP_ROUTES_SET_METHOD,
	ACP_SESSION_META_KEY,
	ACP_SESSION_SET_MODEL_METHOD,
	ACP_SESSION_TRUST_METHOD,
	ACP_SETTINGS_GET_SAFE_METHOD,
	ACP_SETTINGS_PATCH_SAFE_METHOD,
	ACP_TRUNCATED_META_KEY,
} from "./types.js";
import type {
	AcpConnectionList,
	AcpConnectionProbe,
	AcpModelsListResult,
	AcpPickerRow,
	AcpRouteEntryValue,
	AcpRouteScope,
	AcpRoutesGetResult,
	AcpSafeSettingsPatch,
} from "./types-settings.js";
import { ACP_ROUTE_SCOPES, ACP_SAFE_SETTINGS_KEYS, AcpRoutesSetParams } from "./types-settings.js";
import { utf8Bytes } from "./wire-text.js";

function refuseYolo(options: PancodeAcpServerOptions, level: AutonomyLevel): void {
	const refusal = level === "yolo" ? (options.yoloRefusal?.() ?? null) : null;
	if (refusal !== null) throw new AcpRequestError(-32602, refusal, { code: "yolo_refused" });
}

/** A passive live probe of one connection, started by the model listing and shared with the thinking refresh. */
interface LiveProbe {
	connectionId: string;
	probe: Promise<ConnectionStatus | null>;
	/** A listing that outlived the wait: settles once the late result has updated the options and notified them. */
	settled?: Promise<void>;
}

export function createAcpServerConfig(scope: AcpServerScope) {
	const { options } = scope;
	const projection = (session: AcpServerSession) =>
		JSON.stringify(configOptions(options, scope.listingFallbacks, session));
	/** The options each session was last sent in a config_option_update, so one probe never re-sends the same rows. */
	const notified = new WeakMap<AcpServerSession, string>();
	const notifyConfigOptions = (session: AcpServerSession) => {
		const rows = configOptions(options, scope.listingFallbacks, session);
		notified.set(session, JSON.stringify(rows));
		options.transport.notify("session/update", {
			sessionId: session.id,
			update: {
				sessionUpdate: "config_option_update",
				configOptions: rows,
			},
			_meta: { [ACP_SESSION_META_KEY]: { connection: session.connection, model: session.model } },
		});
	};
	/**
	 * A runtime whose listing carries each model's capabilities lists live when its cache is cold, stale or keeps no
	 * capabilities, as `run` does, so the model choices and their thinking levels are the account's. The wait is the
	 * provider probe's own timeout; a late listing still updates the session's options when it lands.
	 */
	const listConnectionModels = async (connectionId: string | null): Promise<LiveProbe | undefined> => {
		const providers = options.providers;
		if (providers === undefined || connectionId === null) return undefined;
		const status = providers.list().find((item) => item.connection.id === connectionId);
		if (!status?.runtime?.listsModelCapabilities || typeof status.runtime.probe !== "function") return undefined;
		if (status.discoveredModelsSource === "probe" || listedLive(status)) return undefined;
		const live = providers.probeConnection(connectionId, { reasoning: false });
		const shared = { connectionId, probe: live };
		const probe = live.then(
			(probed) =>
				listedLive(probed) ? null : `the live model listing failed: ${probed?.reason ?? "it returned no models"}`,
			(error: unknown) => `the live model listing failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), PROVIDER_PROBE_TIMEOUT_MS);
			timer.unref?.();
		});
		const outcome = await Promise.race([probe, timedOut]);
		clearTimeout(timer);
		if (outcome === null) {
			scope.listingFallbacks.delete(connectionId);
			return shared;
		}
		const reason =
			outcome === "timeout"
				? `the live model listing took longer than ${PROVIDER_PROBE_TIMEOUT_MS / 1_000} s`
				: modelSelectionErrorText(outcome, 512);
		scope.listingFallbacks.set(connectionId, reason);
		if (outcome !== "timeout") return shared;
		const settled = probe.then((late) => {
			if (late !== null) return;
			scope.listingFallbacks.delete(connectionId);
			for (const session of scope.sessions.values()) if (session.connection === connectionId) notifyConfigOptions(session);
		});
		return { ...shared, settled };
	};
	/**
	 * A turn probes its connection live before it resolves thinking support, as turn-runtime does, so a cold cache can say
	 * unsupported while the route thinks. The same probe here keeps the config options in step: the thinking option, and
	 * the model choices a listing that lands after session/new adds. They are re-sent once, on change only.
	 * `listed` is the passive probe {@link listConnectionModels} just started for this connection: the same request, so it is
	 * awaited instead of sending a second one. Nothing is cached; another connection or no listing probe probes afresh.
	 */
	const refreshThinkingOption = (session: AcpServerSession, listed?: LiveProbe): void => {
		const providers = options.providers;
		const connectionId = session.connection;
		const runtime = providers?.list().find((item) => item.connection.id === connectionId)?.runtime;
		if (!providers || connectionId === null || !runtime || typeof providers.probeConnection !== "function") return;
		if (runtime.tier === "cloud" && typeof runtime.probeServingWindows !== "function") return;
		const before = projection(session);
		const probe: Promise<unknown> =
			listed?.connectionId === connectionId ? (listed.settled ?? listed.probe) : providers.probeConnection(connectionId);
		void probe.then(
			() => {
				if (scope.sessions.get(session.id) !== session || session.connection !== connectionId) return;
				const after = projection(session);
				if (after !== before && after !== notified.get(session)) notifyConfigOptions(session);
			},
			() => {},
		);
	};
	const setAutonomy = (session: AcpServerSession, level: unknown): void => {
		if (!isAutonomyLevel(level)) throw new AcpRequestError(-32602, "invalid autonomy level", { code: "invalid_params" });
		refuseYolo(options, level);
		if (session.activePrompt !== null)
			throw new AcpRequestError(-32602, "cannot change autonomy during an active prompt", { code: "prompt_active" });
		if (session.autonomy === level) return;
		session.autonomy = level;
		session.autonomySource = "session";
		options.transport.notify("session/update", {
			sessionId: session.id,
			update: { sessionUpdate: "current_mode_update", currentModeId: level },
		});
		notifyConfigOptions(session);
	};

	options.transport.onRequest("session/set_mode", (params) => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "modeId"]));
		const session = scope.guards.getSession(request);
		setAutonomy(session, request.modeId);
		scope.readoutFeed.publishReadouts(session.id);
		return {};
	});

	options.transport.onRequest(ACP_SESSION_TRUST_METHOD, (params) => {
		scope.guards.requireInitialized();
		const session = scope.guards.getSession(assertParamKeys(params, new Set(["sessionId"])));
		return { _meta: trustResultMeta(session.cwd) };
	});

	const setConfigOption = async (params: unknown) => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "configId", "value", "type"]));
		const session = scope.guards.getSession(request);
		if (session.activePrompt !== null)
			throw new AcpRequestError(-32602, "cannot change configuration during an active prompt", {
				code: "prompt_active",
			});
		if (request.type !== undefined && request.type !== "select")
			throw new AcpRequestError(-32602, "invalid configuration type", { code: "invalid_params" });
		const value = request.value;
		if (typeof value !== "string")
			throw new AcpRequestError(-32602, "invalid configuration value", { code: "invalid_params" });
		switch (request.configId) {
			case "autonomy":
				setAutonomy(session, value);
				break;
			case "connection":
			case "model": {
				if (request.configId === "model" && options.providers === undefined) {
					const modelOption = configOptions(options, scope.listingFallbacks, session).find(
						(option) => option.id === "model",
					);
					const models =
						modelOption && Array.isArray(modelOption.options)
							? modelOption.options.flatMap((option) =>
									isRecord(option) && typeof option.value === "string" ? [option.value] : [],
								)
							: [];
					if (!models.includes(value)) throw modelNotDeclared(session.connection, value, models);
					if (session.model !== value) {
						if (!options.setSessionRouting)
							throw new AcpRequestError(-32601, "model selection is unavailable", { code: "method_not_found" });
						options.setSessionRouting({ model: value }, scope.handshake.clientSurface);
						session.model = value;
						notifyConfigOptions(session);
					}
					break;
				}
				if (!options.setSessionRouting || !options.providers)
					throw new AcpRequestError(-32601, "model selection is unavailable", { code: "method_not_found" });
				const connection = request.configId === "connection" ? value : session.connection;
				const listed =
					request.configId === "connection" && connection !== session.connection
						? await listConnectionModels(connection)
						: undefined;
				const status = options.providers.list().find((item) => item.connection.id === connection);
				if (!connection || !status)
					throw new AcpRequestError(-32602, "connection is not available", { code: "invalid_params" });
				const models = connectionModelCandidates(status);
				const defaultModel =
					safeStoredIdentifier(status.connection.defaultModel, ACP_MAX_MODEL_ID_BYTES) ??
					safeStoredIdentifier(status.runtime?.defaultModel, ACP_MAX_MODEL_ID_BYTES) ??
					undefined;
				const model =
					request.configId === "model"
						? value
						: session.model && models.includes(session.model)
							? session.model
							: (defaultModel ?? models[0]);
				if (!model || (!models.includes(model) && !(connection === session.connection && model === session.model)))
					throw modelNotDeclared(connection, model, models);
				try {
					const selected = selectModel(
						options.providers,
						{ connection, model, thinkingLevel: session.thinkingLevel },
						(selected) => options.setSessionRouting?.(selected, scope.handshake.clientSurface),
					);
					session.connection = selected.connection;
					session.model = selected.model;
					// The session keeps the level asked for; each model resolves what it does with it, shown as currentValue.
				} catch (error) {
					throw new AcpRequestError(-32602, "connection cannot host this session model", {
						code: "invalid_params",
						reason: modelSelectionErrorText(error instanceof Error ? error.message : String(error), 1024),
					});
				}
				notifyConfigOptions(session);
				// The new route's thinking resolves from a cache that may be cold, so it probes as an opener does.
				refreshThinkingOption(session, listed);
				break;
			}
			case "thinkingLevel": {
				if (!ACP_THINKING_LEVEL_SET.has(value as ThinkingLevel))
					throw new AcpRequestError(-32602, "invalid thinking level", { code: "invalid_params" });
				const requested = value as ThinkingLevel;
				// A level the model has runs; an unlisted one runs at the nearest listed level, returned as currentValue
				// with a notice. A model with no thinking at all refuses any level but off rather than keep it silently.
				const thinking = sessionThinking(options, session, session.model, requested);
				if (options.providers !== undefined && requested !== "off") {
					const levels = thinking?.supportedLevels ?? [];
					if (!levels.some((level) => level !== "off"))
						throw new AcpRequestError(
							-32602,
							`this model cannot run thinking ${requested}; it supports ${levels.length > 0 ? levels.join(", ") : "no thinking levels"}`,
							{ code: "invalid_params", reason: "thinking-unsupported" },
						);
				}
				if (session.thinkingLevel !== requested) {
					if (!options.setSessionRouting)
						throw new AcpRequestError(-32601, "thinking selection is unavailable", { code: "method_not_found" });
					const thinkingLevel =
						thinking?.effectiveLevel ?? clampThinkingLevel(options.providers, session.connection, session.model, requested);
					options.setSessionRouting({ thinkingLevel }, scope.handshake.clientSurface);
					session.thinkingLevel = requested;
					notifyConfigOptions(session);
				}
				break;
			}
			default:
				throw new AcpRequestError(-32602, "unknown configuration option", { code: "invalid_params" });
		}
		return { configOptions: configOptions(options, scope.listingFallbacks, session) };
	};
	options.transport.onRequest("session/set_config_option", setConfigOption);
	options.transport.onRequest(ACP_SESSION_SET_MODEL_METHOD, async (params) => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "modelId"]));
		if (typeof request.modelId !== "string")
			throw new AcpRequestError(-32602, "invalid model id", { code: "invalid_params" });
		await setConfigOption({ sessionId: request.sessionId, configId: "model", value: request.modelId });
		return {};
	});

	options.transport.onRequest(ACP_SETTINGS_GET_SAFE_METHOD, (params) => {
		scope.guards.requireInitialized();
		assertParamKeys(params, new Set());
		if (options.settings === undefined) {
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		}
		return safeSettingsProjection(options.settings.read());
	});

	options.transport.onRequest(ACP_SETTINGS_PATCH_SAFE_METHOD, (params) => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["patch"]));
		if (!isRecord(request.patch)) {
			throw new AcpRequestError(-32602, "patch must be an object", { code: "invalid_params" });
		}
		if (scope.activePromptState !== null) {
			throw new AcpRequestError(-32602, "cannot patch settings during an active prompt", { code: "prompt_active" });
		}
		if (options.settings === undefined) {
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		}
		const patch: AcpSafeSettingsPatch = {};
		for (const [key, value] of Object.entries(request.patch)) {
			if (!(ACP_SAFE_SETTINGS_KEYS as ReadonlyArray<string>).includes(key)) {
				throw new AcpRequestError(-32602, "patch contains an unknown setting", { code: "invalid_params" });
			}
			if (key === "safety.autonomy") {
				if (!isAutonomyLevel(value)) {
					throw new AcpRequestError(-32602, "invalid autonomy level", { code: "invalid_params" });
				}
				refuseYolo(options, value);
				patch[key] = value;
			}
		}
		try {
			const committed = options.settings.commit(patch, scope.handshake.clientSurface);
			return safeSettingsProjection(committed);
		} catch {
			throw new AcpRequestError(-32603, "safe settings could not be updated", { code: "internal_error" });
		}
	});

	options.transport.onRequest(ACP_ROUTES_GET_METHOD, (params) => {
		scope.guards.requireInitialized();
		assertParamKeys(params, new Set());
		if (options.routes === undefined) {
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		}
		return options.routes.get();
	});

	/** Write routes and, when the write can move the main chat, report the bound session's new route. */
	const applyRoutes = (request: AcpRoutesSetParams, movesMain: boolean): AcpRoutesGetResult => {
		if (options.routes === undefined) {
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		}
		try {
			const updated = options.routes.set(request, scope.handshake.clientSurface);
			const session = scope.boundSessionId === null ? undefined : scope.sessions.get(scope.boundSessionId);
			if (session && movesMain) {
				const mainRow = updated.rows.find((row) => row.role === "main");
				session.connection = mainRow?.target?.connection ?? null;
				session.model = mainRow?.target?.model ?? null;
				session.thinkingLevel = mainRow?.target?.thinkingLevel ?? "off";
				notifyConfigOptions(session);
			}
			return updated;
		} catch (error) {
			throw new AcpRequestError(-32602, error instanceof Error ? error.message : String(error), {
				code: "invalid_params",
			});
		}
	};

	options.transport.onRequest(ACP_ROUTES_SET_METHOD, (params) => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["role", "jobs", "entry", "scope"]));
		if (options.routes === undefined) {
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		}
		if (request.jobs !== undefined) {
			if (!Value.Check(AcpRoutesSetParams, request)) {
				throw new AcpRequestError(-32602, "invalid jobs, entry or scope", { code: "invalid_params" });
			}
			return applyRoutes(request, "jobs" in request && request.jobs.includes("main"));
		}
		const role = requireBoundedClientString(request.role, "role", 128);
		const targetScope = request.scope;
		if (typeof targetScope !== "string" || !(ACP_ROUTE_SCOPES as ReadonlyArray<string>).includes(targetScope)) {
			throw new AcpRequestError(-32602, `scope must be one of ${ACP_ROUTE_SCOPES.join(", ")}`, {
				code: "invalid_params",
			});
		}
		const entry = request.entry;
		const validTargetList = (v: unknown, field: string): boolean => {
			if (typeof v === "string") {
				requireBoundedClientString(v.trim(), field, 512);
				return true;
			}
			if (Array.isArray(v) && v.length > 0 && v.length <= 16) {
				for (const item of v) {
					if (typeof item !== "string") return false;
					requireBoundedClientString(item.trim(), field, 512);
				}
				return true;
			}
			return false;
		};
		let entryOk = false;
		if (entry === null || validTargetList(entry, "entry")) {
			entryOk = true;
		} else if (isRecord(entry)) {
			const keysOk = Object.keys(entry).every((k) => k === "to" || k === "host" || k === "order");
			entryOk =
				keysOk &&
				(entry.to === undefined || validTargetList(entry.to, "entry.to")) &&
				(entry.host === undefined || validTargetList(entry.host, "entry.host")) &&
				(entry.order === undefined || entry.order === "listed" || entry.order === "measured");
		}
		if (!entryOk) {
			throw new AcpRequestError(-32602, "invalid route entry", { code: "invalid_params" });
		}
		return applyRoutes(
			{ role, entry: entry as AcpRouteEntryValue, scope: targetScope as AcpRouteScope },
			role === "main" || role === "use",
		);
	});

	options.transport.onRequest(ACP_CONNECTIONS_LIST_METHOD, (params): AcpConnectionList => {
		scope.guards.requireInitialized();
		assertParamKeys(params, new Set());
		if (options.providers === undefined) {
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		}
		const connections: AcpSafeConnectionProjection[] = [];
		let budgetExhausted = false;
		// Budget incrementally from the exact JSON representation. Re-serializing
		// the growing full result for every one of up to 4,096 model ids turns a
		// bounded config list into avoidable quadratic work.
		let budgetBytes = ACP_EMPTY_TRUNCATED_CONNECTION_LIST_BYTES;
		for (const status of options.providers.list()) {
			const projected = safeConnectionProjection(status);
			if (projected === null) continue;
			const bounded: AcpSafeConnectionProjection = { ...projected, models: [] };
			let boundedBytes = utf8Bytes(JSON.stringify(bounded));
			const connectionSeparatorBytes = connections.length > 0 ? 1 : 0;
			if (budgetBytes + connectionSeparatorBytes + boundedBytes > ACP_MAX_CONNECTION_LIST_RESULT_BYTES) {
				budgetExhausted = true;
				break;
			}
			connections.push(bounded);
			budgetBytes += connectionSeparatorBytes + boundedBytes;
			for (const model of projected.models) {
				const candidateModels = [...bounded.models, model];
				const resolved = resolveRuntimeConnection(options.providers, {
					connectionId: projected.id,
					wireModelId: model,
					requestedThinkingLevel: "off",
					use: "orchestrator",
				});
				const thinkingLevels = {
					...bounded.thinkingLevels,
					...(resolved.ok ? { [model]: Array.from(resolved.connection.modelRuntime.thinking.supportedLevels) } : {}),
				};
				const candidate = { ...bounded, models: candidateModels, thinkingLevels };
				const candidateBytes = utf8Bytes(JSON.stringify(candidate));
				if (budgetBytes + candidateBytes - boundedBytes > ACP_MAX_CONNECTION_LIST_RESULT_BYTES) {
					budgetExhausted = true;
					bounded.modelsTruncated = true;
					break;
				}
				bounded.models.push(model);
				bounded.thinkingLevels = thinkingLevels;
				budgetBytes += candidateBytes - boundedBytes;
				boundedBytes = candidateBytes;
			}
			if (budgetExhausted) break;
			if (connections.length === ACP_MAX_CONNECTIONS) break;
		}
		return {
			connections: connections,
			...(budgetExhausted ? { _meta: { [ACP_TRUNCATED_META_KEY]: true } } : {}),
		};
	});

	options.transport.onRequest(ACP_MODELS_LIST_METHOD, (params): AcpModelsListResult => {
		scope.guards.requireInitialized();
		const forJobs = assertParamKeys(params, new Set(["jobs"])).jobs === true;
		if (options.providers === undefined) {
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		}
		const session = scope.boundSessionId === null ? undefined : scope.sessions.get(scope.boundSessionId);
		const activeTarget =
			session !== undefined && session.connection !== null
				? {
						connection: session.connection,
						model: session.model,
						thinkingLevel: session.thinkingLevel,
					}
				: undefined;
		const suited = forJobs ? options.routes?.models() : undefined;
		const sourceRows =
			suited?.rows ??
			pickerRows({
				settings: readLayeredSettings(scope.canonicalCwd).settings,
				providers: options.providers,
				...(activeTarget !== undefined ? { activeTarget } : {}),
			});
		// Each different fit crosses once: a job says it for every model, and most say the same few things.
		const fits: NonNullable<AcpModelsListResult["fits"]> = [];
		const fitIndex = new Map<string, number>();
		const jobFits: Record<string, number[]> = Object.fromEntries((suited?.jobIds ?? []).map((id) => [id, []]));
		const rows: AcpPickerRow[] = [];
		let truncated = false;
		// Budget whole rows incrementally against the JSON-RPC line ceiling, matching `_pancode/connections/list` (#61).
		let budgetBytes = ACP_EMPTY_MODELS_LIST_BYTES;
		for (const row of sourceRows) {
			const projected = safePickerRowProjection(row);
			if (projected === null) continue;
			if (rows.length >= ACP_MAX_MODEL_PICKER_ROWS) {
				truncated = true;
				break;
			}
			const rated = Object.keys(jobFits).map((id) => {
				const fit = suited?.fitOf(id, row);
				const rank = fit === undefined || !Number.isFinite(fit.rank) ? null : fit.rank;
				return { id, fit: { reason: (fit?.reason ?? "").slice(0, 512), rank } };
			});
			const fresh = new Set(rated.map(({ fit }) => JSON.stringify(fit)).filter((text) => !fitIndex.has(text)));
			// Five bytes hold one index of up to four digits and its comma.
			const rowBytes = utf8Bytes(`${JSON.stringify(projected)}${[...fresh].join(",")}`) + rated.length * 5;
			const separatorBytes = rows.length > 0 ? 1 : 0;
			if (budgetBytes + separatorBytes + rowBytes > ACP_MAX_CONNECTION_LIST_RESULT_BYTES) {
				truncated = true;
				break;
			}
			rows.push(projected);
			for (const { id, fit } of rated) {
				const text = JSON.stringify(fit);
				const index = fitIndex.get(text) ?? fits.push(fit) - 1;
				fitIndex.set(text, index);
				jobFits[id]?.push(index);
			}
			budgetBytes += separatorBytes + rowBytes;
		}
		if (session !== undefined && projection(session) !== notified.get(session)) {
			notifyConfigOptions(session);
		}
		return { rows, truncated, ...(suited !== undefined ? { fits, jobFits } : {}) };
	});

	options.transport.onRequest(ACP_CONNECTIONS_PROBE_METHOD, async (params): Promise<AcpConnectionProbe> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["connectionId"]));
		const connectionId = requireBoundedClientString(request.connectionId, "connectionId", ACP_MAX_CONNECTION_ID_BYTES);
		if (options.providers === undefined)
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		if (options.providers.getConnection(connectionId) === null) {
			throw new AcpRequestError(-32602, "connection is not configured", {
				code: "invalid_params",
				reason: "connection-unknown",
			});
		}
		try {
			// An operator's check asks the provider itself. A runtime that answers from its cached listing
			// records no health, so a cached answer read as unreachable on a working connection.
			const status = await options.providers.probeConnection(connectionId, { reasoning: false, fresh: true });
			if (status === null) return { connectionId, healthy: false, latencyMs: null, reason: "probe-failed" };
			for (const session of scope.sessions.values()) if (session.connection === connectionId) notifyConfigOptions(session);
			const reason = safeProbeReason(options.providers, status);
			const latencyMs =
				typeof status.health.latencyMs === "number" &&
				Number.isFinite(status.health.latencyMs) &&
				status.health.latencyMs >= 0
					? Math.round(status.health.latencyMs)
					: null;
			const component = reason === "component-missing" ? probeMissingComponent(status) : null;
			return { connectionId, healthy: reason === null, latencyMs, reason, ...(component !== null ? { component } : {}) };
		} catch {
			return { connectionId, healthy: false, latencyMs: null, reason: "probe-failed" };
		}
	});
	return { listConnectionModels, refreshThinkingOption };
}

export type AcpServerConfig = ReturnType<typeof createAcpServerConfig>;
