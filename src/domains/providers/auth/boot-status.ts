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
import type { RuntimeAuthMetadata } from "./storage.js";

function storedCredentialPresent(providerId: string): boolean {
	const path = join(pancodeConfigDir(), "credentials.yaml");
	if (!existsSync(path)) return false;
	try {
		const root = asRecord(parseYaml(readFileSync(path, "utf8")));
		const entry = asRecord(asRecord(root?.entries)?.[providerId]);
		if (!entry) return false;
		if (entry.type === "api_key") return typeof entry.key === "string" && entry.key.trim().length > 0;
		if (entry.type === "oauth") {
			return typeof entry.access === "string" && typeof entry.refresh === "string" && typeof entry.expires === "number";
		}
		// Version 1 (and the historical version-less form).
		return typeof entry.key === "string" && entry.key.trim().length > 0;
	} catch {
		return false;
	}
}

function environmentCredentialPresent(providerId: string, explicitEnvVar?: string): boolean {
	if (explicitEnvVar && process.env[explicitEnvVar]?.trim()) return true;
	for (const name of findEngineEnvKeys(providerId) ?? []) {
		if (process.env[name]?.trim()) return true;
	}
	return Boolean(getEngineEnvApiKey(providerId)?.trim());
}

export interface BootAuthStatus {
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
	return {
		providerId,
		required: true,
		available: storedCredentialPresent(providerId) || environmentCredentialPresent(providerId, explicitEnvVar),
	};
}
