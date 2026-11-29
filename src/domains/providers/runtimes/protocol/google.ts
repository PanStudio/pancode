// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, Model } from "../../../../engine/types.js";

import { synthesizeCatalogBackedModel } from "../../catalog.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";

export interface GoogleSynthesisInput {
	connection: ConnectionDescriptor;
	wireModelId: string;
	kb: KnowledgeBaseHit | null;
	defaultCapabilities: CapabilityFlags;
	defaultBaseUrl: string;
}

export function synthesizeGoogleModel(input: GoogleSynthesisInput): Model<Api> {
	return synthesizeCatalogBackedModel({
		connection: input.connection,
		wireModelId: input.wireModelId,
		kb: input.kb,
		defaultCapabilities: input.defaultCapabilities,
		runtimeId: "google",
		api: "google-generative-ai",
		provider: "google",
		defaultBaseUrl: input.defaultBaseUrl,
	});
}
