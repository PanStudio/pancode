// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { probeJson } from "../../probe/http.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { RerankResult } from "../../types/inference.js";
import type { ProbeContext, RuntimeDescriptor } from "../../types/runtime-descriptor.js";
import { connectionRootUrl } from "../common/local-synth.js";
import { llamaCppRuntimeBase, probeLlamaCppMetadataOnly } from "./llamacpp.js";

const defaultCapabilities: CapabilityFlags = {
	chat: false,
	tools: false,
	reasoning: false,
	vision: false,
	audio: false,
	embeddings: false,
	rerank: true,
	fim: false,
	contextWindow: 8192,
	maxTokens: 0,
};

interface JinaRerankResponse {
	model?: string;
	results?: Array<{
		index?: number;
		relevance_score?: number;
		document?: { text?: string } | string;
	}>;
}

const llamacppRerankRuntime: RuntimeDescriptor = {
	id: "llamacpp-rerank",
	displayName: "llama.cpp (rerank)",
	...llamaCppRuntimeBase(defaultCapabilities),
	hidden: true,
	probe(connection: ConnectionDescriptor, ctx: ProbeContext) {
		return probeLlamaCppMetadataOnly(
			connection,
			ctx,
			"Reranking inference not qualified: discovery read health and metadata only.",
		);
	},
	async rerank(
		connection: ConnectionDescriptor,
		query: string,
		documents: string[],
		ctx: ProbeContext,
	): Promise<RerankResult> {
		const base = connectionRootUrl(connection);
		if (!base) throw new Error("connection has no url");
		const modelId = connection.defaultModel ?? "default";
		const result = await probeJson<JinaRerankResponse>({
			url: `${base}/reranking`,
			method: "POST",
			timeoutMs: ctx.httpTimeoutMs,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				query,
				documents,
				top_n: documents.length,
				model: modelId,
			}),
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
		if (!result.ok || !result.data) {
			throw new Error(`llama.cpp rerank failed: ${result.error ?? "unknown"}`);
		}
		const rows = result.data.results ?? [];
		const items = rows.map((row) => {
			const idx = typeof row.index === "number" ? row.index : 0;
			const score = typeof row.relevance_score === "number" ? row.relevance_score : 0;
			const doc =
				typeof row.document === "string"
					? row.document
					: typeof row.document?.text === "string"
						? row.document.text
						: undefined;
			const item: RerankResult["items"][number] = { index: idx, score };
			if (doc !== undefined) item.document = doc;
			return item;
		});
		return { items, model: result.data.model ?? modelId };
	},
};

export default llamacppRerankRuntime;
