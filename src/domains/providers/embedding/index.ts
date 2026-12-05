// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export { embeddingGemma2Q8Profile, embeddingProfileIdentity } from "./profile.js";
export { qualifyEmbeddingProfile } from "./qualification.js";
export { createEmbeddingService } from "./service.js";
export type { EmbeddingInput, EmbeddingProfile } from "./types.js";
export { EMBEDDING_AUDIO_MIME_TYPES, EMBEDDING_IMAGE_MIME_TYPES, EmbeddingError } from "./types.js";
