// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainModule } from "../../core/domain-loader.js";
import { createHubBundle } from "./extension.js";
import type { ResourceLoaderOptions } from "./loader.js";
import { HubManifest } from "./manifest.js";

export const HubDomainModule: DomainModule<"hub"> = {
	manifest: HubManifest,
	createExtension: createHubBundle,
};

export function createHubDomainModule(options: ResourceLoaderOptions = {}): DomainModule<"hub"> {
	return {
		manifest: HubManifest,
		createExtension: (context) => createHubBundle(context, options),
	};
}
