// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainModule } from "../../core/domain-loader.js";
import { createPluginsBundle } from "./extension.js";

export const PluginsDomainModule: DomainModule<"plugins"> = {
	name: "plugins",
	createExtension: createPluginsBundle,
};
