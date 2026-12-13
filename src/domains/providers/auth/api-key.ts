// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ResolveConfigValueOptions, resolveDynamicConfigValue } from "../../../core/resolve-config-value.js";
import { findEngineEnvKeys, getEngineEnvApiKey } from "../../../engine/env-api-keys.js";
import { isPluginProviderId } from "../plugin-provider-ids.js";

interface EnvironmentApiKeyResolution {
	apiKey: string | undefined;
	source: string | null;
}

/**
 * Where a copy of a key variable is stored for a process that cannot see the shell's environment (the desktop
 * app's background service). Only a connection naming that variable reads it, and only while the variable is unset,
 * so the copy goes nowhere the variable itself would not.
 */
export function envKeyCopyRef(envVar: string): string {
	return `env:${envVar}`;
}

export function resolveStoredApiKey(key: string, providerId = "stored-api-key"): string | undefined {
	const trimmed = key.trim();
	if (trimmed.length === 0) return undefined;
	return resolveProviderDynamicSecret(trimmed, { providerId, field: "apiKey" });
}

export function normalizeStoredApiKeyRef(key: string): string | undefined {
	const trimmed = key.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function resolveProviderDynamicSecret(
	value: string,
	context: { providerId: string; connectionId?: string; field?: string },
	options?: ResolveConfigValueOptions,
): string | undefined {
	void context;
	return resolveDynamicConfigValue(value, options);
}

export function resolveEnvironmentApiKey(providerId: string, explicitEnvVar?: string): EnvironmentApiKeyResolution {
	if (explicitEnvVar) {
		const fromExplicit = process.env[explicitEnvVar]?.trim();
		if (fromExplicit && fromExplicit.length > 0) {
			return { apiKey: fromExplicit, source: explicitEnvVar };
		}
	}
	// A runtime plugin gets only the variable it declares, never a well-known provider's key.
	if (isPluginProviderId(providerId)) return { apiKey: undefined, source: explicitEnvVar ?? null };
	for (const envVar of findEngineEnvKeys(providerId) ?? []) {
		const fromKnownEnv = process.env[envVar]?.trim();
		if (fromKnownEnv && fromKnownEnv.length > 0) {
			return { apiKey: fromKnownEnv, source: envVar };
		}
	}
	const fromKnownProvider = getEngineEnvApiKey(providerId)?.trim();
	if (fromKnownProvider && fromKnownProvider.length > 0) {
		return { apiKey: fromKnownProvider, source: null };
	}
	return { apiKey: undefined, source: explicitEnvVar ?? null };
}
