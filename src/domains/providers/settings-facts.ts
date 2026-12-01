// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { findBuiltinRuntimeBootMetadata } from "../../core/runtimes/boot-manifest.js";
import type { SettingsRuntimeFacts } from "../../core/settings-controls.js";
import { isOrchestratorEligibleRuntime } from "./eligibility.js";
import { getRuntimeRegistry } from "./registry.js";

/** The runtime facts the settings editors check, read from the live registry and the built-in boot manifest. */
export function settingsRuntimeFacts(): SettingsRuntimeFacts {
	return {
		localNative: (runtimeId) =>
			(getRuntimeRegistry().get(runtimeId) ?? findBuiltinRuntimeBootMetadata(runtimeId))?.tier === "local-native",
		workerOnly: (runtimeId) => {
			const runtime = getRuntimeRegistry().get(runtimeId);
			if (runtime !== null) return !isOrchestratorEligibleRuntime(runtime);
			// A registry the providers domain has not filled yet still knows every built-in runtime's kind.
			const builtin = findBuiltinRuntimeBootMetadata(runtimeId);
			return builtin !== null && builtin.kind !== "http";
		},
	};
}
