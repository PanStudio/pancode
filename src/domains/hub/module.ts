// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainModule } from "../../core/domain-loader.js";
import { createHubBundle } from "./extension.js";
import type { ResourceLoaderOptions } from "./loader.js";

export const HubDomainModule: DomainModule<"hub"> = {
	name: "hub",
	createExtension: createHubBundle,
};

export function createHubDomainModule(options: ResourceLoaderOptions = {}): DomainModule<"hub"> {
	return {
		name: "hub",
		createExtension: (context) => createHubBundle(context, options),
	};
}
