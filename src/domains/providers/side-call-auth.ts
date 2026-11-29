// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SideCallAuth } from "../../core/oauth-retry.js";
import { connectionRequiresAuth } from "./auth/storage.js";
import type { ProvidersContract } from "./contract.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";
import type { RuntimeDescriptor } from "./types/runtime-descriptor.js";

/**
 * pi-ai's openai-completions provider refuses to stream without an apiKey even
 * when the connection is a local server that ignores the Authorization header
 * entirely. The chat loop, the dispatch workers, and the background memory
 * model all send this placeholder so a local llama.cpp or LM Studio endpoint
 * works without the user inventing a credential.
 */
export const LOCAL_API_KEY_FALLBACK = "pancode-local-connection";

/** Bind side-call refresh to the credential actually sent, never an API key (#427). */
export async function resolveSideCallAuth(
	auth: ProvidersContract["auth"],
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
	fallback: string,
	signal?: AbortSignal,
): Promise<SideCallAuth> {
	if (!connectionRequiresAuth(connection, runtime)) return { apiKey: fallback };
	const resolved = await auth.resolveForConnection(connection, runtime, signal ? { signal } : undefined);
	// Streaming on with no key would let the engine's env fallback send the refused credential.
	if (resolved.refused) throw new Error(resolved.detail ?? `credential refused for connection '${connection.id}'`);
	return {
		...(!resolved.available || resolved.apiKey === undefined ? {} : { apiKey: resolved.apiKey }),
		...(!resolved.available || resolved.source !== "stored-oauth" || resolved.apiKey === undefined
			? {}
			: {
					refreshApiKey: async (rejectedApiKey: string) => {
						signal?.throwIfAborted();
						try {
							const refreshed = await auth.resolveForConnection(connection, runtime, {
								rejectedApiKey,
								...(signal ? { signal } : {}),
							});
							if (!refreshed.available || refreshed.apiKey === undefined) throw new Error("OAuth refresh failed");
							return refreshed.apiKey;
						} catch {
							signal?.throwIfAborted();
							// Keep provider refresh diagnostics out of the login remedy (#427).
							throw new Error(
								`OAuth credential for connection '${connection.id}' could not be refreshed. Run pancode auth login ${resolved.providerId} again.`,
							);
						}
					},
				}),
	};
}
