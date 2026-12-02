// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { probeJson } from "../../probe/http.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { EmbedResult } from "../../types/inference.js";
import type { ProbeContext, RuntimeDescriptor } from "../../types/runtime-descriptor.js";
import { connectionRootUrl } from "../common/local-synth.js";
import { llamaCppRuntimeBase, probeLlamaCppMetadataOnly } from "./llamacpp.js";

const defaultCapabilities: CapabilityFlags = {
	chat: false,
	tools: false,
	reasoning: false,
	vision: false,
	audio: false,
	embeddings: true,
	rerank: false,
	fim: false,
	contextWindow: 8192,
	maxTokens: 0,
};

interface NativeEmbeddingItem {
	index?: number;
	embedding?: number[][] | number[];
}

interface OaiEmbeddingResponse {
	data?: Array<{ embedding?: number[]; index?: number }>;
	model?: string;
	usage?: { prompt_tokens?: number; total_tokens?: number };
}

function meanPool(matrix: number[][]): number[] {
	if (matrix.length === 0) return [];
	const dim = matrix[0]?.length ?? 0;
	const sum = new Array<number>(dim).fill(0);
	for (const row of matrix) {
		for (let i = 0; i < dim; i++) sum[i] = (sum[i] ?? 0) + (row[i] ?? 0);
	}
	return sum.map((v) => v / matrix.length);
}

function flattenNativeEmbedding(entry: NativeEmbeddingItem): number[] {
	const value = entry.embedding;
	if (!value || value.length === 0) return [];
	if (Array.isArray(value[0])) return meanPool(value as number[][]);
	return value as number[];
}

const llamacppEmbedRuntime: RuntimeDescriptor = {
	id: "llamacpp-embed",
	displayName: "llama.cpp (embeddings)",
	...llamaCppRuntimeBase(defaultCapabilities),
	hidden: true,
	probe(connection: ConnectionDescriptor, ctx: ProbeContext) {
		return probeLlamaCppMetadataOnly(
			connection,
			ctx,
			"Embedding inference not qualified: discovery read health and metadata only.",
		);
	},
	async embed(connection: ConnectionDescriptor, input: string | string[], ctx: ProbeContext): Promise<EmbedResult> {
		const base = connectionRootUrl(connection);
		if (!base) throw new Error("connection has no url");
		const modelId = connection.defaultModel ?? "default";
		const inputs = Array.isArray(input) ? input : [input];
		const oai = await probeJson<OaiEmbeddingResponse>({
			url: `${base}/v1/embeddings`,
			method: "POST",
			timeoutMs: ctx.httpTimeoutMs,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ input: inputs, model: modelId, encoding_format: "float" }),
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
		if (oai.ok && oai.data && Array.isArray(oai.data.data)) {
			const rows = oai.data.data;
			const sorted = [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
			const vectors = sorted.map((row) => row.embedding ?? []);
			const tokens = oai.data.usage?.total_tokens ?? oai.data.usage?.prompt_tokens ?? undefined;
			const dim = vectors[0]?.length ?? 0;
			const result: EmbedResult = {
				vectors,
				model: oai.data.model ?? modelId,
				dimensions: dim,
			};
			if (tokens !== undefined) result.tokensUsed = tokens;
			return result;
		}
		// Only endpoint-unavailable responses permit trying the native route.
		// Cancellation, transport failures and malformed successes must not
		// submit a second inference request.
		if (oai.status === undefined || ![404, 405, 501].includes(oai.status)) {
			throw new Error(`llama.cpp embedding failed: ${oai.error ?? "invalid OAI embedding response"}`);
		}
		if (ctx.signal?.aborted) throw new Error("llama.cpp embedding failed: aborted by caller");
		const native = await probeJson<NativeEmbeddingItem[]>({
			url: `${base}/embedding`,
			method: "POST",
			timeoutMs: ctx.httpTimeoutMs,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: inputs }),
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
		if (!native.ok || !native.data) {
			throw new Error(`llama.cpp embedding failed: ${native.error ?? "unknown"}`);
		}
		const items = native.data;
		items.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
		const vectors = items.map(flattenNativeEmbedding);
		return {
			vectors,
			model: modelId,
			dimensions: vectors[0]?.length ?? 0,
		};
	},
};

export default llamacppEmbedRuntime;
