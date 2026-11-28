// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainModule } from "../../core/domain-loader.js";
import { type ContextBundleOptions, createContextBundle } from "./extension.js";
import { ContextManifest } from "./manifest.js";

export function createContextDomainModule(options: ContextBundleOptions): DomainModule {
	return {
		manifest: ContextManifest,
		createExtension: (context) => createContextBundle(context, options),
	};
}

export type { ContextBundleOptions, StartupHintHost } from "./extension.js";
