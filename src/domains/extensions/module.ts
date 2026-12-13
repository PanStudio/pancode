// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainModule } from "../../core/domain-loader.js";
import { createExtensionsBundle, type ExtensionsBundleOptions } from "./extension.js";

export function createExtensionsDomainModule(options: ExtensionsBundleOptions): DomainModule<"extensions"> {
	return {
		name: "extensions",
		createExtension: (context) => createExtensionsBundle(context, options),
	};
}
