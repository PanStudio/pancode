// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../core/type-guards.js";
import { explicitAgentHome, interopDisabled, interopUserHome } from "../../core/xdg.js";
import { findExecutableOnPath } from "../../lib/programs/resolve.js";
import { inspectRuntimeComponent } from "../install/index.js";

const MAX_METADATA_BYTES = 1024 * 1024;

export interface DetectedClaudeLogin {
	binary: string;
	componentInstalled: boolean;
	/** Non-secret display hint (subscription type or account label) when metadata carries one. */
	label?: string;
	/** Mapped tier key in `SUBSCRIPTION_MODEL_INDEX.claude`, when `.credentials.json` carries `subscriptionType`. */
	tier?: string;
}

function readSmallJson(filePath: string): unknown {
	try {
		const info = statSync(filePath);
		if (!info.isFile() || info.size === 0 || info.size > MAX_METADATA_BYTES) return null;
		return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
	} catch {
		return null;
	}
}

function asFiniteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function mapClaudeSubscriptionTier(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const key = raw.trim().toLowerCase().replaceAll("_", "-");
	if (key === "pro") return "pro";
	if (key === "max" || key === "max-5x") return "max-5x";
	if (key === "max-20x" || key === "ultra") return "max-20x";
	if (key === "team" || key === "team-standard") return "team-standard";
	if (key === "team-premium") return "team-premium";
	if (key === "enterprise") return "enterprise";
	return undefined;
}

function resolveClaudeBinary(env: NodeJS.ProcessEnv): string | null {
	const explicit = env.CLAUDE_CODE_EXECUTABLE?.trim();
	if (explicit && existsSync(explicit)) return explicit;
	return findExecutableOnPath("claude", { env }) ?? null;
}

function readClaudeCredentialsFile(filePath: string): { label?: string; tier?: string } | null {
	const raw = readSmallJson(filePath);
	if (!isRecord(raw) || !isRecord(raw.claudeAiOauth)) return null;
	const oauth = raw.claudeAiOauth;
	const token = typeof oauth.accessToken === "string" ? oauth.accessToken.trim() : "";
	if (!token) return null;
	const expiresAt = asFiniteNumber(oauth.expiresAt);
	const hasRefresh = typeof oauth.refreshToken === "string" && oauth.refreshToken.trim().length > 0;
	if (expiresAt !== null && expiresAt <= Date.now() && !hasRefresh) return null;
	const subscriptionType = typeof oauth.subscriptionType === "string" ? oauth.subscriptionType.trim() : undefined;
	const tier = mapClaudeSubscriptionTier(subscriptionType);
	return {
		...(subscriptionType ? { label: subscriptionType } : {}),
		...(tier ? { tier } : {}),
	};
}

function readClaudeOauthAccountFile(filePath: string): { label?: string } | null {
	const raw = readSmallJson(filePath);
	if (!isRecord(raw) || !isRecord(raw.oauthAccount)) return null;
	const account = raw.oauthAccount;
	const email = typeof account.emailAddress === "string" ? account.emailAddress.trim() : "";
	const uuid = typeof account.accountUuid === "string" ? account.accountUuid.trim() : "";
	if (!email && !uuid) return null;
	return email ? { label: email } : {};
}

/**
 * Resolve the foreign home directory for passive vendor CLI detection, honoring `PANCODE_INTEROP_HOME`
 * and an explicit `HOME`/`USERPROFILE` passed on a custom `env` object without reading the host home.
 */
export function resolveForeignHome(env: NodeJS.ProcessEnv): string | null {
	if (interopDisabled(env)) return null;
	if (env.PANCODE_INTEROP_HOME?.trim()) return interopUserHome(env);
	if (env !== process.env) {
		const home = env.HOME?.trim() || env.USERPROFILE?.trim();
		if (home) return home;
	}
	return interopUserHome(env);
}

/**
 * Passive detection of an installed `claude` CLI binary and its existing login, working even before
 * the `claude-sdk` component is installed. Never spawns `claude` or starts a login flow.
 */
export function detectClaudeLogin(
	env: NodeJS.ProcessEnv = process.env,
	inspectComponent: typeof inspectRuntimeComponent = inspectRuntimeComponent,
): DetectedClaudeLogin | null {
	if (interopDisabled(env)) return null;
	const binary = resolveClaudeBinary(env);
	if (!binary) return null;
	const componentInstalled = inspectComponent("claude-sdk").state === "installed";
	const home = resolveForeignHome(env);
	const claudeHome = explicitAgentHome("CLAUDE_CONFIG_DIR", env) ?? (home ? join(home, ".claude") : null);
	if (claudeHome) {
		const credentials = readClaudeCredentialsFile(join(claudeHome, ".credentials.json"));
		if (credentials !== null) {
			return { binary, componentInstalled, ...credentials };
		}
		const accountInConfigDir = readClaudeOauthAccountFile(join(claudeHome, ".claude.json"));
		if (accountInConfigDir !== null) {
			return { binary, componentInstalled, ...accountInConfigDir };
		}
	}
	if (home) {
		const accountInHome = readClaudeOauthAccountFile(join(home, ".claude.json"));
		if (accountInHome !== null) {
			return { binary, componentInstalled, ...accountInHome };
		}
	}
	if (env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
		return { binary, componentInstalled, label: "CLAUDE_CODE_OAUTH_TOKEN" };
	}
	return null;
}

export interface ClaudeSetupIo {
	confirm?: (question: string) => Promise<boolean>;
	ensureSdk: (options: { confirm?: (question: string) => Promise<boolean> }) => Promise<void>;
	print(text: string): void;
}

export type ClaudeSetupResult = { ok: true } | { ok: false; message: string };

/**
 * Prepare a `claude-sdk` connection: install the SDK component through the existing installer path
 * and report the neutral Claude login notice.
 */
export async function prepareClaudeSdk(io: ClaudeSetupIo): Promise<ClaudeSetupResult> {
	try {
		await io.ensureSdk(io.confirm ? { confirm: io.confirm } : {});
		io.print("Uses your installed Claude Code login through the Claude Agent SDK.");
		return { ok: true };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}
