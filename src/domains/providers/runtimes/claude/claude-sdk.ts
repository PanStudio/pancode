// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { listClaudeSdkModels } from "../../../../engine/ai.js";
import type { Api, Model } from "../../../../engine/types.js";

import { getCatalogModelForRuntime } from "../../catalog.js";
import { setConnectionCatalogAliases } from "../../connection-catalog-rows.js";
import { readConnectionModelSnapshot, recordConnectionModelSnapshot } from "../../connection-model-cache.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../../types/runtime-descriptor.js";
import {
	CLAUDE_CODE_AUTH_NOTICE,
	CLAUDE_CODE_MODELS,
	claudeCodeCapabilities,
	synthesizeClaudeDelegatedModel,
} from "./common.js";

async function probeClaudeSdkModels(
	connection: ConnectionDescriptor,
	ctx: ProbeContext,
	listModels = listClaudeSdkModels,
): Promise<ProbeResult> {
	ctx.signal?.throwIfAborted();
	const snapshot = ctx.fresh ? null : readConnectionModelSnapshot(connection);
	if (snapshot && snapshot.models.length > 0) {
		return {
			ok: true,
			models: [...snapshot.models],
			modelsSource: "cache",
			...(snapshot.modelLabels ? { modelLabels: snapshot.modelLabels } : {}),
			...(snapshot.modelAliases ? { modelAliases: snapshot.modelAliases } : {}),
		};
	}
	try {
		const rows = await listModels(connection, ctx);
		const models: string[] = [];
		const modelLabels: Record<string, string> = {};
		const aliases: Record<string, string> = {};
		// #416: concrete ids use family or catalog names even when only "default" resolves to them.
		const familyLabels = new Map(rows.filter((row) => row.id !== "default").map((row) => [row.catalogId, row.label]));
		for (const row of rows) {
			const rowId = row.id.trim();
			const catalogId = row.catalogId.trim();
			if (rowId.length > 0 && catalogId.length > 0 && rowId !== catalogId) {
				aliases[rowId] = catalogId;
			}
			for (const id of new Set([row.id, row.catalogId])) {
				if (!id.trim() || models.includes(id)) continue;
				models.push(id);
				modelLabels[id] =
					id === row.id
						? row.label
						: (familyLabels.get(id) ?? getCatalogModelForRuntime("claude-sdk", id)?.name ?? row.label);
			}
		}
		if (models.length === 0) {
			setConnectionCatalogAliases(connection, undefined);
			return { ok: false, failureKind: "catalog-unavailable", error: "Claude SDK listed no models" };
		}
		ctx.signal?.throwIfAborted();
		// #416: doctor and direct listing callers also need to seed the shared TTL cache.
		const modelAliases = Object.keys(aliases).length > 0 ? aliases : undefined;
		recordConnectionModelSnapshot(connection, models, {
			modelLabels,
			...(modelAliases ? { modelAliases } : {}),
		});
		return {
			ok: true,
			models,
			modelLabels,
			...(modelAliases ? { modelAliases } : {}),
		};
	} catch (err) {
		return {
			ok: false,
			failureKind: "catalog-unavailable",
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

const claudeSdkRuntime = {
	id: "claude-sdk",
	displayName: "Claude Agent SDK",
	kind: "sdk",
	tier: "subscription",
	apiFamily: "claude-agent-sdk",
	auth: "claude-cli",
	authNotice: CLAUDE_CODE_AUTH_NOTICE,
	knownModels: [...CLAUDE_CODE_MODELS],
	binaryName: "claude",
	headlessCommand: "@anthropic-ai/claude-agent-sdk query()",
	outputParser: "claude-agent-sdk-messages",
	defaultCapabilities: claudeCodeCapabilities,
	probe: probeClaudeSdkModels,
	// canUseTool admits every SDK tool call through the shared evaluator, but the
	// callback cannot park a call for a later decision.
	enforcement: {
		perCallMediation: true,
		toolNarrowing: "exact",
		scopeEnforcement: true,
		grantPauseResume: false,
		cancellation: true,
	},
	synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
		return synthesizeClaudeDelegatedModel({
			connection,
			wireModelId,
			kb,
			defaultCapabilities: claudeCodeCapabilities,
			runtimeId: "claude-sdk",
			apiFamily: "claude-agent-sdk",
		});
	},
} satisfies RuntimeDescriptor;

export default claudeSdkRuntime;
