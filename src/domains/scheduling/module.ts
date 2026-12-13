// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainModule } from "../../core/domain-loader.js";
import { createSchedulingBundle, type SchedulingBundleOptions } from "./extension.js";

export const SchedulingDomainModule: DomainModule<"scheduling"> = {
	name: "scheduling",
	createExtension: createSchedulingBundle,
};

export function createSchedulingDomainModule(options: SchedulingBundleOptions): DomainModule<"scheduling"> {
	return {
		name: "scheduling",
		createExtension: (context) => createSchedulingBundle(context, options),
	};
}
