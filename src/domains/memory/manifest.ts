// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainManifest } from "../../core/domain-loader.js";

export const MemoryManifest: DomainManifest<"memory"> = {
	name: "memory",
	dependsOn: ["context", "dispatch", "prompts", "providers", "safety", "scheduling", "session", "telemetry"],
};
