// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../core/config.js";
import type { RuntimeDescriptor } from "../domains/providers/index.js";
import { loadPluginRuntimes } from "../domains/providers/plugins.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../domains/providers/runtimes/builtins.js";

export async function resolveWorkerRuntime(
	runtimeId: string,
	providerPackages?: ReadonlyArray<string>,
): Promise<RuntimeDescriptor | null> {
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	const builtin = registry.get(runtimeId);
	if (builtin !== null) return builtin;
	const packages = providerPackages ?? readSettings().integrations.providerPackages;
	await loadPluginRuntimes(registry, { integrations: { providerPackages: [...packages] } });
	return registry.get(runtimeId);
}
