// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { RefreshModelsContext } from "@earendil-works/pi-ai/models";
import type { Api, Model } from "./types.js";

export interface OpenRouterKeyCatalogInput {
	/** The ids the connection's `/models` listed; each is a catalog row or a minimal chat row. */
	models: ReadonlyArray<Model<Api>>;
	apiKey: string;
	baseUrl: string;
	signal: AbortSignal;
}

/**
 * Pi's `GET /models/user` narrowing: the chat models this key may use, with the key's limits and prices. Returns
 * the input array itself when the endpoint rejects the key or does not exist (401/403/404); throws on any other
 * failure. The subpath loads on first use, so nothing new enters the boot path.
 */
export async function personalizeOpenRouterModels(
	input: OpenRouterKeyCatalogInput,
): Promise<ReadonlyArray<Model<Api>>> {
	const { personalizeOpenRouterCatalog } = await import("@earendil-works/pi-ai/providers/openrouter");
	// The helper reads only the credential, base URL and signal; this narrowing is never published to Pi's store.
	const context = {
		credential: { type: "api_key", key: input.apiKey },
		baseUrl: input.baseUrl,
		signal: input.signal,
		allowNetwork: true,
		publish: async () => false,
	} satisfies RefreshModelsContext;
	return (await personalizeOpenRouterCatalog(input.models, context)) as ReadonlyArray<Model<Api>>;
}
