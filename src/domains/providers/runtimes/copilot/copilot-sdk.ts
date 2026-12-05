// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { listCopilotSdkModels } from "../../../../engine/ai.js";
import type { Api, Model } from "../../../../engine/types.js";
import { synthesizeCatalogBackedModel } from "../../catalog.js";
import {
	type ConnectionModelSnapshot,
	readConnectionModelSnapshot,
	recordConnectionModelSnapshotAsync,
} from "../../connection-model-cache.js";
import { applyModelCapabilityPatch } from "../../model-capabilities.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor, CopilotModelContextWindows } from "../../types/connection-descriptor.js";
import { copilotContextTierOf } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../../types/runtime-descriptor.js";

const COPILOT_SDK_RUNTIME_ID = "copilot-sdk";

/**
 * The model setup and onboarding pick when the account lists it, as `openai-codex` does. The listing's own first
 * entry is often `auto`, which lets Copilot choose a model per request and so a different premium rate.
 */
export const COPILOT_SDK_DEFAULT_MODEL = "gpt-6-luna";

const COPILOT_SDK_AUTH_NOTICE =
	"Uses your GitHub Copilot subscription through the official Copilot SDK, as the account signed in with `copilot login`; your organization's Copilot policies apply. PanCode stores no Copilot token.";

const copilotCapabilities: CapabilityFlags = {
	chat: true,
	tools: true,
	toolCallFormat: "openai",
	reasoning: false,
	vision: false,
	audio: false,
	embeddings: false,
	rerank: false,
	fim: false,
	contextWindow: 128000,
	maxTokens: 16384,
};

/** Capabilities the runtime's listing reported for each model this process listed, per context tier. */
const listed = new Map<string, { base: Partial<CapabilityFlags>; longContext: Partial<CapabilityFlags> | undefined }>();

type ListedRow = {
	contextWindow: number | undefined;
	maxOutputTokens: number | undefined;
	vision: boolean;
	reasoning: boolean;
	reasoningLevels?: CapabilityFlags["reasoningLevels"];
	reasoningDefaultLevel?: CapabilityFlags["reasoningDefaultLevel"];
	longContext?: { contextWindow: number | undefined };
};

function rowCapabilities(row: ListedRow, contextWindow = row.contextWindow): Partial<CapabilityFlags> {
	return {
		vision: row.vision,
		reasoning: row.reasoning,
		// The listed effort values are the model's levels: Copilot takes each as `reasoningEffort`.
		...(row.reasoningLevels ? { reasoningLevels: row.reasoningLevels } : {}),
		...(row.reasoningDefaultLevel ? { reasoningDefaultLevel: row.reasoningDefaultLevel } : {}),
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(row.maxOutputTokens !== undefined ? { maxTokens: row.maxOutputTokens } : {}),
	};
}

/**
 * The capabilities a listed model has on a connection's tier: the long-context window when the connection runs on
 * `long_context` (the default for `copilot-sdk`) and the listing publishes that tier, else the default window.
 */
export function copilotTierCapabilities(
	row: ListedRow,
	connection: Pick<ConnectionDescriptor, "runtime" | "contextTier">,
): Partial<CapabilityFlags> {
	return copilotContextTierOf(connection) === "long_context" && row.longContext
		? rowCapabilities(row, row.longContext.contextWindow)
		: rowCapabilities(row);
}

/**
 * A cached listing stands in for one this process has not made when it kept every model's capabilities. Each
 * tier's window comes from the snapshot's per-tier record; a snapshot without that record does not
 * say which tier its one window belongs to, so every connection lists afresh instead.
 */
function adoptCachedCapabilities(snapshot: ConnectionModelSnapshot | null): boolean {
	const cached = snapshot?.modelCapabilities;
	if (!snapshot || !cached || !snapshot.models.every((id) => cached[id] !== undefined)) return false;
	const windows = snapshot.modelContextWindows;
	if (!windows) return false;
	for (const id of snapshot.models) {
		if (listed.has(id)) continue;
		const tiers = windows[id] ?? {};
		const { contextWindow: _readersTier, ...caps } = cached[id] ?? {};
		listed.set(id, {
			base: { ...caps, ...(tiers.default !== undefined ? { contextWindow: tiers.default } : {}) },
			longContext: tiers.long_context !== undefined ? { ...caps, contextWindow: tiers.long_context } : undefined,
		});
	}
	return true;
}

const adoptedConnections = new Set<string>();

function listedFor(id: string, connection: ConnectionDescriptor): Partial<CapabilityFlags> | undefined {
	if (!listed.has(id) && !adoptedConnections.has(connection.id)) {
		adoptedConnections.add(connection.id);
		adoptCachedCapabilities(readConnectionModelSnapshot(connection));
	}
	const entry = listed.get(id);
	if (!entry) return undefined;
	return copilotContextTierOf(connection) === "long_context" && entry.longContext ? entry.longContext : entry.base;
}

async function probeCopilotSdk(
	connection: ConnectionDescriptor,
	ctx: ProbeContext,
	listModels = listCopilotSdkModels,
): Promise<ProbeResult> {
	ctx.signal?.throwIfAborted();
	const snapshot = readConnectionModelSnapshot(connection);
	// The cached listing is used only with the capabilities that go with it: this process's, else the cache's own.
	// A fresh probe asks the SDK whatever the cache holds, because a refusal rests on its answer (row 384).
	if (
		ctx.fresh !== true &&
		snapshot &&
		snapshot.models.length > 0 &&
		(snapshot.models.every((id) => listed.has(id)) || adoptCachedCapabilities(snapshot))
	) {
		const modelCapabilities = Object.fromEntries(snapshot.models.map((id) => [id, listedFor(id, connection) ?? {}]));
		const capabilityModelId =
			connection.defaultModel && listed.has(connection.defaultModel) ? connection.defaultModel : snapshot.models[0];
		return {
			ok: true,
			models: [...snapshot.models],
			modelsSource: "cache",
			modelCapabilities,
			...(snapshot.modelContextWindows ? { modelContextWindows: snapshot.modelContextWindows } : {}),
			...(capabilityModelId
				? { capabilityModelId, discoveredCapabilities: listedFor(capabilityModelId, connection) ?? {} }
				: {}),
			...(snapshot.modelLabels ? { modelLabels: snapshot.modelLabels } : {}),
		};
	}
	try {
		const rows = await listModels();
		ctx.signal?.throwIfAborted();
		if (rows.length === 0) {
			return {
				ok: false,
				failureKind: "catalog-unavailable",
				error: "GitHub Copilot lists no enabled models for this account",
			};
		}
		const models = rows.map((row) => row.id);
		const modelLabels = Object.fromEntries(rows.map((row) => [row.id, row.label]));
		const modelCapabilities: Record<string, Partial<CapabilityFlags>> = {};
		const modelContextWindows: CopilotModelContextWindows = {};
		for (const row of rows) {
			modelCapabilities[row.id] = copilotTierCapabilities(row, connection);
			modelContextWindows[row.id] = {
				...(row.contextWindow !== undefined ? { default: row.contextWindow } : {}),
				...(row.longContext?.contextWindow !== undefined ? { long_context: row.longContext.contextWindow } : {}),
			};
			listed.set(row.id, {
				base: rowCapabilities(row),
				longContext: row.longContext ? rowCapabilities(row, row.longContext.contextWindow) : undefined,
			});
		}
		await recordConnectionModelSnapshotAsync(connection, models, { modelLabels, modelCapabilities, modelContextWindows });
		const capabilityModelId =
			connection.defaultModel && listed.has(connection.defaultModel) ? connection.defaultModel : models[0];
		const discoveredCapabilities = capabilityModelId ? modelCapabilities[capabilityModelId] : undefined;
		return {
			ok: true,
			models,
			modelLabels,
			modelCapabilities,
			modelContextWindows,
			...(capabilityModelId && discoveredCapabilities ? { capabilityModelId, discoveredCapabilities } : {}),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const code = (err as { code?: unknown } | null)?.code;
		return {
			ok: false,
			failureKind:
				code === "COPILOT_LOGIN_REQUIRED"
					? "authentication"
					: code === "COPILOT_SDK_UNAVAILABLE"
						? "missing"
						: "catalog-unavailable",
			...(code === "COPILOT_LOGIN_REQUIRED" ? { authFailed: true } : {}),
			error: message,
		};
	}
}

const copilotSdkRuntime = {
	id: COPILOT_SDK_RUNTIME_ID,
	displayName: "GitHub Copilot SDK",
	// An HTTP-kind runtime to the rest of PanCode: PanCode's own agent loop drives it and runs every tool. The
	// model call itself goes through the official SDK (engine/copilot/stream.ts), never through Pi.
	kind: "http",
	tier: "subscription",
	apiFamily: "copilot-sdk",
	// The credential belongs to the official Copilot runtime, not to PanCode's store.
	auth: "none",
	authNotice: COPILOT_SDK_AUTH_NOTICE,
	externalLogin: "copilot login",
	defaultCapabilities: copilotCapabilities,
	// The runtime's listing omits models the account can call (Gemini 3.8 Flash on runtime 1.0.26).
	servesUnlistedModels: true,
	listsModelCapabilities: true,
	defaultModel: COPILOT_SDK_DEFAULT_MODEL,
	probe: probeCopilotSdk,
	synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
		const discovered = listedFor(wireModelId, connection);
		const model = synthesizeCatalogBackedModel({
			connection,
			wireModelId,
			kb,
			defaultCapabilities: { ...copilotCapabilities, ...discovered },
			runtimeId: COPILOT_SDK_RUNTIME_ID,
			api: "copilot-sdk",
			provider: "copilot-sdk",
			defaultBaseUrl: "copilot-sdk://local",
		});
		// The engine reads the listed effort levels off the model it streams with, as a probed turn's patch does.
		if (discovered?.reasoningLevels)
			applyModelCapabilityPatch(model, {
				reasoningLevels: discovered.reasoningLevels,
				...(discovered.reasoningDefaultLevel ? { reasoningDefaultLevel: discovered.reasoningDefaultLevel } : {}),
			});
		// The engine reads the tier off the model it streams with: session create and model switch pass it on.
		// A model whose listing publishes no longContext tier stays on the standard wire tier.
		const entry = listed.get(wireModelId);
		return copilotContextTierOf(connection) === "long_context" && (entry === undefined || entry.longContext !== undefined)
			? (Object.assign(model, { copilotContextTier: "long_context" }) as Model<Api>)
			: model;
	},
} satisfies RuntimeDescriptor;

export default copilotSdkRuntime;
