// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainModule } from "../../core/domain-loader.js";
import { createExtensionsBundle, type ExtensionsBundleOptions } from "./extension.js";
import { ExtensionsManifest } from "./manifest.js";

export function createExtensionsDomainModule(options: ExtensionsBundleOptions): DomainModule<"extensions"> {
	return {
		manifest: ExtensionsManifest,
		createExtension: (context) => createExtensionsBundle(context, options),
	};
}
