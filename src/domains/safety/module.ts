// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainModule } from "../../core/domain-loader.js";
import { createSafetyBundle } from "./extension.js";

export const SafetyDomainModule: DomainModule<"safety"> = {
	name: "safety",
	createExtension: createSafetyBundle,
};
