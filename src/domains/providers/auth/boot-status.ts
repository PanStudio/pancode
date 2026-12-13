// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Read-only credential presence check for the pre-TUI connection preflight. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
	projectChosenConnectionUrl,
	projectConnectionKeyVariable,
	redeclaredConnectionSentence,
	redeclaredUserConnection,
} from "../../../core/project-connection-urls.js";
import { asRecord } from "../../../core/type-guards.js";
import { pancodeConfigDir } from "../../../core/xdg.js";
import { findEngineEnvKeys, getEngineEnvApiKey } from "../../../engine/env-api-keys.js";
import type { ConnectionDescriptor } from "../types/connection-descriptor.js";
import { envKeyCopyRef } from "./api-key.js";
import type { RuntimeAuthMetadata } from "./storage.js";

/**
 * The kind of credential `AuthStorage` would take from the store for this connection, without loading it: the stored
 * copy of the connection's key variable first, then a readable entry under `providerId`; null when neither is there.
 * Only a version 2 store is read, and an entry of no known type is skipped, as `readStorageData` skips it.
 */
function storedCredentialKind(providerId: string, copyRef: string | null): "api_key" | "oauth" | null {
	const path = join(pancodeConfigDir(), "credentials.yaml");
	if (!existsSync(path)) return null;
	try {
		const root = asRecord(parseYaml(readFileSync(path, "utf8")));
		if (root?.version !== 2) return null;
		const entries = asRecord(root.entries);
		const copy = copyRef === null ? null : asRecord(entries?.[copyRef]);
		if (copy?.type === "api_key" && typeof copy.key === "string" && copy.key.trim().length > 0) return "api_key";
		const entry = asRecord(entries?.[providerId]);
		if (entry?.type === "api_key" && typeof entry.key === "string" && entry.key.trim().length > 0) return "api_key";
		if (
			entry?.type === "oauth" &&
			typeof entry.access === "string" &&
			typeof entry.refresh === "string" &&
			typeof entry.expires === "number"
		)
			return "oauth";
		return null;
	} catch {
		return null;
	}
}

function environmentCredentialPresent(providerId: string, explicitEnvVar?: string): boolean {
	if (explicitEnvVar && process.env[explicitEnvVar]?.trim()) return true;
	for (const name of findEngineEnvKeys(providerId) ?? []) {
		if (process.env[name]?.trim()) return true;
	}
	return Boolean(getEngineEnvApiKey(providerId)?.trim());
}

interface BootAuthStatus {
	providerId: string;
	required: boolean;
	available: boolean;
	/** Why a project's redeclaration of this credentialed user connection withholds every credential, naming its file. */
	redeclared?: string;
}

export function bootAuthStatus(connection: ConnectionDescriptor, runtime: RuntimeAuthMetadata): BootAuthStatus {
	const required =
		runtime.auth === "oauth" ||
		(runtime.auth === "api-key" &&
			(Boolean(connection.auth?.apiKeyEnvVar || connection.auth?.apiKeyRef || connection.auth?.oauthProfile) ||
				runtime.tier === "cloud" ||
				Boolean(runtime.credentialsEnvVar)));
	const providerId =
		connection.auth?.oauthProfile?.trim() || connection.auth?.apiKeyRef?.trim() || runtime.oauthProviderId || runtime.id;
	const redeclared = redeclaredUserConnection(connection, runtime.auth);
	if (redeclared !== null)
		return {
			providerId,
			required: true,
			available: false,
			redeclared: redeclaredConnectionSentence(connection.id, redeclared.file, redeclared.signIn),
		};
	if (!required) return { providerId, required: false, available: true };
	const projectKey = runtime.auth === "oauth" ? null : projectConnectionKeyVariable(connection);
	if (projectChosenConnectionUrl(connection, true)) {
		// A trusted project's URL gets the variable it named on the trust card, and nothing else.
		return { providerId, required: true, available: projectKey !== null && Boolean(process.env[projectKey]?.trim()) };
	}
	const explicitEnvVar =
		(runtime.auth === "oauth" ? undefined : connection.auth?.apiKeyEnvVar) ?? runtime.credentialsEnvVar;
	// The order and kind rules of `resolveApiKeyUnremembered` and `forAuthConnection` in storage.ts: the connection's
	// variable, then the store (whose entry decides even when it is the wrong kind), then the runtime's variables.
	const requiredType =
		runtime.auth === "oauth" ? "oauth" : runtime.auth === "api-key" && !connection.auth?.oauthProfile ? "api_key" : null;
	const connectionEnvVar =
		runtime.auth === "oauth" || connection.auth?.apiKeyRef?.trim() ? undefined : connection.auth?.apiKeyEnvVar?.trim();
	const available = ((): boolean => {
		if (connectionEnvVar && process.env[connectionEnvVar]?.trim()) return true;
		const stored = storedCredentialKind(providerId, connectionEnvVar ? envKeyCopyRef(connectionEnvVar) : null);
		if (stored !== null) return requiredType === null || stored === requiredType;
		return requiredType !== "oauth" && environmentCredentialPresent(providerId, explicitEnvVar);
	})();
	return { providerId, required: true, available };
}
