// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { allowCopilotKeychain } from "../../core/copilot-keychain.js";
import { isRecord } from "../../core/type-guards.js";
import { explicitAgentHome, interopDisabled, interopUserHome } from "../../core/xdg.js";
import {
	type CopilotAccount,
	copilotSdkAccount,
	copilotSdkRestartIdle,
	copilotSdkSignInProbe,
	listCopilotSdkModels,
} from "../../engine/ai.js";
import { findExecutableOnPath } from "../../lib/programs/resolve.js";
import { ensureCopilotSdk } from "../install/copilot-sdk-install.js";
import { inspectRuntimeComponent } from "../install/index.js";
import { COPILOT_SDK_DEFAULT_MODEL } from "./runtimes/copilot/copilot-sdk.js";

export interface CopilotSetupIo {
	/** Absent when nobody can answer (headless, non-TTY); the SDK install is then named, never assumed. */
	confirm?: (question: string) => Promise<boolean>;
	/**
	 * Runs the official sign-in when the runtime has no login, for a surface with an operator at a terminal.
	 * Resolves whether a sign-in ran; PanCode never signs in to Copilot itself.
	 */
	signIn?: () => Promise<boolean>;
	print(text: string): void;
}

export type CopilotSetupResult = { ok: true; account: CopilotAccount } | { ok: false; message: string };

/** `github.com` for the public host, the bare host name for a GHE server. */
function copilotHostLabel(host: string): string {
	return host.replace(/^https?:\/\//u, "").replace(/\/+$/u, "");
}

/** The neutral line setup shows once the account is known; signing in is the authorization, so nothing is asked. */
function copilotAccountNotice(account: CopilotAccount): string {
	return `Uses your GitHub Copilot subscription as ${account.login} on ${copilotHostLabel(account.host)}; your organization's Copilot policies apply.`;
}

/**
 * Everything a copilot-sdk connection needs before its first model call: the SDK component (offered once) and a
 * `copilot login` session. Like the ChatGPT and Claude subscriptions, the signed-in account is the
 * authorization. Configure, onboarding and `auth login copilot-sdk` run it.
 */
export async function prepareCopilotSdk(io: CopilotSetupIo): Promise<CopilotSetupResult> {
	// Someone who can answer the setup questions can answer a keychain prompt too.
	if (io.confirm) allowCopilotKeychain();
	try {
		await ensureCopilotSdk(io.confirm ? { confirm: io.confirm } : {});
		let account: CopilotAccount;
		try {
			account = await copilotSdkAccount();
		} catch (error) {
			if ((error as { code?: unknown } | null)?.code !== "COPILOT_LOGIN_REQUIRED" || !io.signIn || !(await io.signIn()))
				throw error;
			// The running runtime read the login state when it started; a fresh one sees the new login.
			await copilotSdkRestartIdle();
			account = await copilotSdkAccount();
		}
		io.print(copilotAccountNotice(account));
		return { ok: true, account };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

export interface DetectedCopilotLogin {
	account: CopilotAccount;
	model: string;
	/** Model ids returned by the SDK when already installed; absent before component install. */
	models?: string[];
	/** False when detected from the installed `copilot` CLI before `copilot-sdk` is installed. */
	componentInstalled: boolean;
	/** Resolved `copilot` executable on PATH when detected before component install. */
	binary?: string;
}

const MAX_COPILOT_CONFIG_BYTES = 1024 * 1024;

function nonEmptyFile(filePath: string): boolean {
	try {
		const info = statSync(filePath);
		return info.isFile() && info.size > 0;
	} catch {
		return false;
	}
}

/** Read only non-secret account identifiers from `config.json`; never reads token stores. */
function readCopilotConfigAccount(filePath: string): CopilotAccount | null {
	try {
		const info = statSync(filePath);
		if (!info.isFile() || info.size === 0 || info.size > MAX_COPILOT_CONFIG_BYTES) return null;
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
		if (!isRecord(parsed)) return null;
		const readEntry = (entry: unknown): CopilotAccount | null => {
			if (!isRecord(entry)) return null;
			const login = typeof entry.login === "string" ? entry.login.trim() : "";
			if (!login) return null;
			const host = typeof entry.host === "string" && entry.host.trim() ? entry.host.trim() : "https://github.com";
			return { login, host };
		};
		const last = readEntry(parsed.last_logged_in_user);
		if (last) return last;
		if (Array.isArray(parsed.logged_in_users)) {
			for (const entry of parsed.logged_in_users) {
				const found = readEntry(entry);
				if (found) return found;
			}
		}
		return null;
	} catch {
		return null;
	}
}

function foreignHome(env: NodeJS.ProcessEnv): string | null {
	if (interopDisabled(env)) return null;
	if (env.PANCODE_INTEROP_HOME?.trim()) return interopUserHome(env);
	if (env !== process.env) {
		const home = env.HOME?.trim() || env.USERPROFILE?.trim();
		if (home) return home;
	}
	return interopUserHome(env);
}

/**
 * Passive pre-component detection for fresh installs: finds an installed `copilot` CLI binary and
 * non-secret local login signals without downloading the SDK, starting a login flow, or reading tokens.
 */
function detectCopilotCliLogin(env: NodeJS.ProcessEnv = process.env): DetectedCopilotLogin | null {
	if (interopDisabled(env)) return null;
	const binary = findExecutableOnPath("copilot", { env });
	if (!binary) return null;
	const home = foreignHome(env);
	const copilotHome = explicitAgentHome("COPILOT_HOME", env) ?? (home ? join(home, ".copilot") : null);
	const xdgConfig = env.XDG_CONFIG_HOME?.trim() || (home ? join(home, ".config") : null);
	const ghConfigDir = env.GH_CONFIG_DIR?.trim() || (xdgConfig ? join(xdgConfig, "gh") : null);
	const configAccount = copilotHome ? readCopilotConfigAccount(join(copilotHome, "config.json")) : null;
	const markerFiles = [
		...(copilotHome ? [join(copilotHome, "hosts.json"), join(copilotHome, "apps.json")] : []),
		...(xdgConfig
			? [join(xdgConfig, "github-copilot", "hosts.json"), join(xdgConfig, "github-copilot", "apps.json")]
			: []),
		...(ghConfigDir ? [join(ghConfigDir, "hosts.yml")] : []),
	];
	const hasMarker = markerFiles.some(nonEmptyFile);
	if (!configAccount && !hasMarker) return null;
	return {
		account: configAccount ?? { login: "", host: "https://github.com" },
		model: COPILOT_SDK_DEFAULT_MODEL,
		componentInstalled: false,
		binary,
	};
}

/**
 * A `copilot login` session, for detected-route onboarding. Uses the installed SDK when present, or
 * detects an installed `copilot` CLI and existing login before the `copilot-sdk` component is installed
 * without starting any download or login flow; nothing is billed.
 */
export async function detectCopilotLogin(
	timeoutMs: number,
	options: { env?: NodeJS.ProcessEnv; inspectComponent?: typeof inspectRuntimeComponent } = {},
): Promise<DetectedCopilotLogin | null> {
	const inspect = options.inspectComponent ?? inspectRuntimeComponent;
	if (inspect("copilot-sdk").state !== "installed") {
		return detectCopilotCliLogin(options.env ?? process.env);
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), timeoutMs);
	});
	const probe = (async (): Promise<DetectedCopilotLogin | null> => {
		try {
			const account = await copilotSdkAccount();
			const models = await listCopilotSdkModels();
			const model = (models.find((row) => row.id === COPILOT_SDK_DEFAULT_MODEL) ?? models[0])?.id;
			if (!model) return null;
			return {
				account,
				model,
				models: models.map((row) => row.id),
				componentInstalled: true,
			};
		} catch {
			// No login, no runtime or no enabled model: there is no Copilot route to offer.
			return null;
		}
	})();
	try {
		return await Promise.race([probe, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

export type CopilotSignInCheck =
	| { kind: "signed-in"; login: string; host?: string; authType?: string }
	| { kind: "keychain-only"; login: string; host?: string }
	| { kind: "not-signed-in"; keychainChecked: boolean }
	| { kind: "unavailable"; error: string };

/**
 * Which login the runtime sees with the keychain closed, the way headless runs and workers start it. When it
 * sees none and an operator can answer a keychain prompt, a second runtime asks with the keychain open, so a
 * `copilot login` only the keychain holds is named instead of reported as no login. Never reads a token.
 */
export async function checkCopilotSignIn(operatorPresent: boolean): Promise<CopilotSignInCheck> {
	try {
		const closed = await copilotSdkSignInProbe(false);
		if (closed.signedIn && closed.login)
			return {
				kind: "signed-in",
				login: closed.login,
				...(closed.host ? { host: closed.host } : {}),
				...(closed.authType ? { authType: closed.authType } : {}),
			};
		if (!operatorPresent) return { kind: "not-signed-in", keychainChecked: false };
		const open = await copilotSdkSignInProbe(true);
		if (open.signedIn && open.login)
			return { kind: "keychain-only", login: open.login, ...(open.host ? { host: open.host } : {}) };
		return { kind: "not-signed-in", keychainChecked: true };
	} catch (error) {
		return { kind: "unavailable", error: error instanceof Error ? error.message : String(error) };
	}
}

export interface CopilotAuthState {
	present: boolean;
	/** The state in a few words, for a listing column. */
	summary: string;
	detail: string;
}

/**
 * What `auth status` reports for Copilot: the account and host the runtime is signed in as, or why there is
 * none and the command that fixes it. Starts a runtime only when the SDK component is installed.
 */
export async function copilotAuthState(operatorPresent: boolean): Promise<CopilotAuthState> {
	const sdk = inspectRuntimeComponent("copilot-sdk");
	if (sdk.state === "broken")
		return {
			present: false,
			summary: "SDK install broken",
			detail: `SDK component install is broken (${sdk.error}); run \`${sdk.command}\``,
		};
	if (sdk.state === "missing")
		return {
			present: false,
			summary: "SDK not installed",
			detail: "SDK component not installed; run `pancode auth login copilot-sdk`",
		};
	const check = await checkCopilotSignIn(operatorPresent);
	const on = (host: string | undefined) => copilotHostLabel(host ?? "https://github.com");
	switch (check.kind) {
		case "signed-in":
			return {
				present: true,
				summary: `signed in as ${check.login}`,
				detail: `signed in as ${check.login} on ${on(check.host)}${check.authType === "gh-cli" ? " (GitHub CLI login)" : ""}`,
			};
		case "keychain-only":
			return {
				present: true,
				summary: `keychain only (${check.login})`,
				detail: `signed in as ${check.login} on ${on(check.host)} in the system keychain only; headless runs and workers cannot see it (see \`pancode doctor\`)`,
			};
		case "not-signed-in":
			return {
				present: false,
				summary: "not signed in",
				detail: "not signed in; run `copilot login` (or `gh auth login`)",
			};
		case "unavailable":
			return { present: false, summary: "unavailable", detail: `unavailable: ${check.error}` };
	}
}
