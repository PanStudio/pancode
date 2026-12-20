// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Quota adapter for the `codex-cli` runtime.
 *
 * PanCode does not store Codex CLI credentials of its own: the runtime runs the
 * installed `codex` command, which keeps its OAuth record in `auth.json`
 * under `CODEX_HOME` or `~/.codex`. This adapter reads that file and never
 * writes it. The default location is a foreign user root, so a relocated
 * PanCode home or `PANCODE_INTEROP_HOME=none` turns it off unless
 * `CODEX_HOME` names it explicitly (#434).
 *
 * The request and response parsing live in `codex-usage.ts`, shared with the
 * `codex` adapter for PanCode's own login.
 */

import { isRecord } from "../../core/type-guards.js";
import type { CodexAccountToken } from "./codex-usage.js";
import { fetchCodexUsage } from "./codex-usage.js";
import {
	DEFAULT_QUOTA_TIMEOUT_MS,
	interopCredentialsPath,
	readJsonCredentials,
	readJsonCredentialsSync,
	snapshotFactory,
	tokenCredentialMethods,
} from "./provider-common.js";
import { credentialFingerprint, type QuotaProvider, type UsageSnapshot } from "./types.js";

export const CODEX_CLI_QUOTA_PROVIDER_ID = "codex-cli";

const DISPLAY_NAME = "Codex CLI";

interface CodexCliQuotaOptions {
	/** Override the credential file location; defaults to `$CODEX_HOME/auth.json` or `~/.codex/auth.json`. */
	credentialsPath?: string;
	/** Replace credential reading entirely, which is how tests supply a token. */
	readCredentials?: () => Promise<CodexAccountToken | null>;
	fetch?: typeof globalThis.fetch;
	timeoutMs?: number;
	now?: () => Date;
}

/** Extract the access token and account id from a parsed credential document. */
function parseCodexCliCredentials(raw: unknown): CodexAccountToken | null {
	if (!isRecord(raw)) return null;
	const tokens = raw.tokens;
	if (!isRecord(tokens)) return null;
	const accessToken = tokens.access_token;
	if (typeof accessToken !== "string" || accessToken.length === 0) return null;
	const accountId = tokens.account_id;
	return {
		accessToken,
		accountId: typeof accountId === "string" ? accountId : null,
	};
}

/** Build the read-only `codex-cli` quota adapter. */
export function createCodexCliQuotaProvider(options: CodexCliQuotaOptions = {}): QuotaProvider {
	const credentialsPath = options.credentialsPath ?? interopCredentialsPath("CODEX_HOME", ".codex", "auth.json");
	const readCredentials =
		options.readCredentials ??
		(() =>
			credentialsPath === null ? Promise.resolve(null) : readJsonCredentials(credentialsPath, parseCodexCliCredentials));
	const doFetch = options.fetch ?? globalThis.fetch;
	const timeoutMs = options.timeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS;
	const now = options.now ?? (() => new Date());

	const snapshot = snapshotFactory(CODEX_CLI_QUOTA_PROVIDER_ID, DISPLAY_NAME, now);

	return {
		id: CODEX_CLI_QUOTA_PROVIDER_ID,
		displayName: DISPLAY_NAME,
		...tokenCredentialMethods(CODEX_CLI_QUOTA_PROVIDER_ID, readCredentials),
		...(options.readCredentials === undefined
			? {
					localCredentialScope(): string | null {
						if (credentialsPath === null) return null;
						const credentials = readJsonCredentialsSync(credentialsPath, parseCodexCliCredentials);
						return credentials === null ? null : credentialFingerprint(CODEX_CLI_QUOTA_PROVIDER_ID, credentials.accessToken);
					},
				}
			: {}),

		async fetch(): Promise<UsageSnapshot> {
			const credentials = await readCredentials();
			if (credentials === null) {
				return snapshot("no_credentials", "No Codex CLI credentials found");
			}
			const usage = await fetchCodexUsage(credentials, {
				fetch: doFetch,
				timeoutMs,
				identity: { "User-Agent": "codex-cli" },
			});
			if (usage.status !== "ok") {
				return snapshot(usage.status, usage.message ?? "Sign in with Codex again", {
					retryAfterSeconds: usage.retryAfterSeconds,
				});
			}
			return snapshot("ok", null, { windows: usage.windows, credits: usage.credits, plan: usage.plan, ...usage.pool });
		},
	};
}
