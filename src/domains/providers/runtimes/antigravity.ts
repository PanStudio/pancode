// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { assertOwnerBoundAntigravity, isAntigravityAcp } from "../../../core/antigravity-profile.js";
import type { DelegationAgentConfig } from "../../../core/defaults.js";
import { ANTIGRAVITY_RUNTIME_ID, delegationAgentFor, stockAntigravityAgent } from "../../../core/delegation-agents.js";
import type { Api, Model } from "../../../engine/types.js";
import { findExecutableOnPath } from "../../../lib/programs/resolve.js";
import { synthesizeCatalogBackedModel } from "../catalog.js";
import { readConnectionModelSnapshot, recordConnectionModelSnapshotAsync } from "../connection-model-cache.js";
import type { CapabilityFlags } from "../types/capability-flags.js";
import type { ConnectionDescriptor } from "../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../types/knowledge-base.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../types/runtime-descriptor.js";

/** agy's own loop runs its tools; PanCode never streams a model round on this runtime. */
const antigravityCapabilities: CapabilityFlags = {
	chat: true,
	tools: true,
	reasoning: true,
	vision: true,
	audio: false,
	embeddings: false,
	rerank: false,
	fim: false,
	contextWindow: 200000,
	maxTokens: 8192,
};

/**
 * The recipe a dispatch on this connection launches. A probe gets only the connection, so it reads the saved settings
 * for an externalAgents entry of the connection's id (loaded late to keep the descriptor off the settings closure);
 * unreadable settings or a connection they do not list get agy's stock recipe.
 */
async function connectionAgent(connection: ConnectionDescriptor): Promise<DelegationAgentConfig | undefined> {
	const { readSettings } = await import("../../../core/config.js");
	let settings: Parameters<typeof delegationAgentFor>[0];
	try {
		settings = readSettings();
	} catch {
		// Invalid settings fail elsewhere with their own diagnostic; the listing still shows the stock login.
		settings = undefined;
	}
	return delegationAgentFor(settings, connection.id) ?? stockAntigravityAgent(connection.id);
}

/**
 * The models the signed-in agy profile offers, from the `model` option of an agy `session/new`. Answers from the
 * connection model cache unless asked `fresh`; a listing launches agy once (it unpacks about 1 GB) and records it.
 */
async function probeAntigravity(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> {
	ctx.signal?.throwIfAborted();
	if (ctx.fresh !== true) {
		const snapshot = readConnectionModelSnapshot(connection);
		if (snapshot && snapshot.models.length > 0) return { ok: true, models: [...snapshot.models], modelsSource: "cache" };
	}
	const agent = await connectionAgent(connection);
	if (agent === undefined || findExecutableOnPath(agent.command) === null) {
		return { ok: false, failureKind: "missing", error: "Antigravity CLI (agy) is not installed or not on PATH" };
	}
	const { AcpAuthRequiredError, listAcpPeerModels } = await import("../../../acp/adapter.js");
	if (!isAntigravityAcp(agent)) {
		return {
			ok: false,
			failureKind: "generic",
			error: `integrations.externalAgents entry '${agent.id}' does not run \`agy acp\`, so connection '${connection.id}' cannot use it`,
		};
	}
	const cwd = process.cwd();
	try {
		assertOwnerBoundAntigravity(agent, cwd);
	} catch (err) {
		return { ok: false, failureKind: "authentication", error: err instanceof Error ? err.message : String(err) };
	}
	const started = performance.now();
	try {
		const listed = await listAcpPeerModels(agent, { cwd, ...(ctx.signal ? { signal: ctx.signal } : {}) });
		if (listed.models.length === 0) {
			return { ok: false, failureKind: "catalog-unavailable", error: "agy offered no models in session/new" };
		}
		ctx.signal?.throwIfAborted();
		await recordConnectionModelSnapshotAsync(connection, listed.models);
		return { ok: true, latencyMs: Math.round(performance.now() - started), models: listed.models };
	} catch (err) {
		return {
			ok: false,
			failureKind: ctx.signal?.aborted ? "cancelled" : err instanceof AcpAuthRequiredError ? "authentication" : "generic",
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

const antigravityRuntime = {
	id: ANTIGRAVITY_RUNTIME_ID,
	displayName: "Antigravity CLI (agy acp)",
	kind: "acp",
	tier: "subscription",
	apiFamily: "acp-agent",
	auth: "none",
	authNotice:
		"Uses the installed `agy` command and its own Google sign-in. PanCode never reads or stores Antigravity credentials; agy runs its own loop over ACP and asks PanCode before each tool call.",
	externalLogin: "agy acp --login",
	binaryName: "agy",
	headlessCommand: "agy acp",
	defaultCapabilities: antigravityCapabilities,
	probe: probeAntigravity,
	// agy asks session/request_permission for the calls it chooses to; PanCode cannot narrow its tools or confine them.
	enforcement: {
		perCallMediation: true,
		toolNarrowing: "none",
		scopeEnforcement: false,
		grantPauseResume: false,
		cancellation: true,
	},
	synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
		return synthesizeCatalogBackedModel({
			connection,
			wireModelId,
			kb,
			defaultCapabilities: antigravityCapabilities,
			runtimeId: ANTIGRAVITY_RUNTIME_ID,
			api: "acp-agent",
			provider: "google",
			defaultBaseUrl: "acp://agy",
		});
	},
} satisfies RuntimeDescriptor;

export default antigravityRuntime;
