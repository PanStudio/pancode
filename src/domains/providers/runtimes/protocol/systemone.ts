// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A `systemone` protocol server: any hosted or self-hosted endpoint that answers
 * `POST /v1/systemone`, such as `laya-serve`, `clm-serve`, or a hosted typed
 * decision API.
 *
 * This runtime sends a model only when one is configured, sends a Bearer key
 * only when credentials are configured, probes `/models`, and accepts a root
 * `/health` answer when `/models` is absent.
 *
 * The default decision window is small on purpose. Some servers truncate
 * oversized state silently (Laya keeps the head, CLM the tail), and the
 * smallest known checkpoint reads 512 tokens including its options. Too small
 * a window only makes a site abstain; too large a one lets a server answer a
 * question about evidence it never read. Raise `capabilities.contextWindow` to
 * what the served checkpoint actually reads.
 */

import { isRecord } from "../../../../core/type-guards.js";
import type { Api, Model } from "../../../../engine/types.js";
import { probeJson } from "../../probe/http.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { DecideOptions, DecideResult } from "../../types/inference.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../../types/runtime-descriptor.js";
import { synthLocalModel, withAsIs } from "../common/local-synth.js";
import { probeWithModelListing } from "../common/probe-helpers.js";
import { postSystemOne, systemOneBaseUrl } from "../common/systemone-wire.js";

const defaultCapabilities: CapabilityFlags = {
	chat: false,
	tools: false,
	reasoning: false,
	vision: false,
	audio: false,
	embeddings: false,
	rerank: false,
	fim: false,
	decisions: true,
	contextWindow: 480,
	maxTokens: 0,
};

function authHeaders(connection: ConnectionDescriptor, ctx: ProbeContext): Record<string, string> {
	const headers: Record<string, string> = { ...(connection.auth?.headers ?? {}) };
	const envName = connection.auth?.apiKeyEnvVar;
	const key =
		ctx.authToken ??
		(envName !== undefined && ctx.credentialsPresent.has(envName) ? process.env[envName]?.trim() : undefined);
	if (key) headers.authorization = `Bearer ${key}`;
	return headers;
}

function baseUrl(connection: ConnectionDescriptor): string | null {
	if (!connection.url) return null;
	return systemOneBaseUrl(connection, connection.url);
}

async function probe(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> {
	const base = baseUrl(connection);
	if (base === null) return { ok: false, error: `systemone connection '${connection.id}' needs a url` };
	const headers = authHeaders(connection, ctx);
	const get = <T>(url: string) => {
		const opts = { url, timeoutMs: ctx.httpTimeoutMs, headers } as const;
		return ctx.signal ? probeJson<T>({ ...opts, signal: ctx.signal }) : probeJson<T>(opts);
	};
	const listed = await get<{ models?: unknown }>(`${base}/models`);
	if (listed.ok) {
		const validStatus = listed.status === undefined || (listed.status >= 200 && listed.status < 300);
		const rawModels =
			validStatus && isRecord(listed.data) && Array.isArray(listed.data.models) ? listed.data.models : null;
		if (rawModels !== null) {
			const models = rawModels
				.map((row) => (isRecord(row) && typeof row.name === "string" && row.name.trim().length > 0 ? row.name : null))
				.filter((id): id is string => id !== null);
			// Return only actual `models[].name` from a valid list (including `[]`); never substitute configured pins,
			// and never certify zero when a nonempty array was stripped of invalid entries (#66).
			if (rawModels.length === 0 || models.length > 0) {
				const out: ProbeResult = { ok: true, models, modelsSource: "probe" };
				if (listed.latencyMs !== undefined) out.latencyMs = listed.latencyMs;
				return out;
			}
		}
		// Reachable `/models` without a usable list array is health-only (#66).
		const out: ProbeResult = { ok: true, modelsSource: "none" };
		if (listed.latencyMs !== undefined) out.latencyMs = listed.latencyMs;
		return out;
	}
	// laya-serve lists no models; its liveness route sits at the server root.
	const root = base.endsWith("/v1") ? base.slice(0, -"/v1".length) : base;
	const health = await get<unknown>(`${root}/health`);
	if (!health.ok) return health;
	// A root `/health` fallback proves liveness only and must never manufacture model IDs from configuration (#66).
	const out: ProbeResult = { ok: true, modelsSource: "none" };
	if (health.latencyMs !== undefined) out.latencyMs = health.latencyMs;
	return out;
}

const systemOneRuntime: RuntimeDescriptor = {
	id: "systemone",
	displayName: "System One server (experimental)",
	kind: "http",
	tier: "protocol",
	apiFamily: "openai-completions",
	auth: "api-key",
	knownModels: [],
	defaultCapabilities,
	// Not a conversational connection; the configure wizard must not offer it as one.
	hidden: true,
	...probeWithModelListing(probe),
	synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
		return synthLocalModel({
			connection,
			wireModelId,
			kb,
			defaultCapabilities,
			apiFamily: "openai-completions",
			provider: "systemone",
			baseUrlForConnection: withAsIs,
		});
	},
	decide(connection: ConnectionDescriptor, opts: DecideOptions, ctx: ProbeContext): Promise<DecideResult> {
		const base = baseUrl(connection);
		if (base === null) return Promise.reject(new Error(`systemone connection '${connection.id}' needs a url`));
		return postSystemOne(
			{
				baseUrl: base,
				headers: authHeaders(connection, ctx),
				model: opts.model ?? connection.defaultModel,
				label: `System One (${connection.id})`,
			},
			opts,
			ctx,
		);
	},
};

export default systemOneRuntime;
