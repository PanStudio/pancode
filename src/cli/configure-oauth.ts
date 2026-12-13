// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared OAuth sign-in flow for `pancode configure` and `pancode auth login`.
 *
 * This stays on readline rather than the arrow-key prompts: an OAuth flow ends
 * with a code the user pastes, and there is no list to choose from. It lives in
 * its own file so the first-run wizard and `auth login` can start a login
 * without importing the rest of configure.ts.
 */

import type { createInterface } from "node:readline/promises";
import { canOpenBrowser, openBrowser } from "../core/open-browser.js";
import { proxyEnvSummary } from "../core/proxy-env.js";
import { openAuthStorage } from "../domains/providers/auth/index.js";
import type { RuntimeDescriptor } from "../domains/providers/types/runtime-descriptor.js";
import { printError, printOk } from "./argv.js";
import type { ConfigureWizardHost } from "./configure-host.js";
import { createDelayedManualCodeInput } from "./oauth-manual-input.js";
import type { OAuthMethodPreference } from "./oauth-select.js";
import {
	chooseOAuthMethod,
	describeOAuthError,
	NO_LOCAL_BROWSER_LINE,
	oauthUrlLines,
	promptOAuthSelection,
} from "./oauth-select.js";
import { credentialWriteFailed } from "./shared.js";

const SIMPLE_SIGN_IN_ID = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;

/** Shell-safe sign-in command for advice lines; unusual ids fall back to the settings menu. */
export function formatSignInCommand(name: string): string {
	return SIMPLE_SIGN_IN_ID.test(name) ? `pancode auth login ${name}` : "pancode configure --settings";
}

export async function loginOAuthRuntime(
	rl: Pick<ReturnType<typeof createInterface>, "question"> | null,
	runtime: RuntimeDescriptor,
	{
		host,
		outcome,
		note,
		profile,
		method,
	}: {
		host?: ConfigureWizardHost;
		/** Set when the operator stopped the wait from the host, so the caller can ask again rather than move on. */
		outcome?: { stopped: boolean };
		note?: (text: string) => void;
		/** The connection's own sign-in profile; without one the runtime's default slot. */
		profile?: string;
		/** The operator's `--method`; without one the browser when this machine can open it, else a device code. */
		method?: OAuthMethodPreference;
	} = {},
): Promise<boolean> {
	const providerId = profile?.trim() || (runtime.oauthProviderId ?? runtime.id);
	const targetLabel = profile?.trim() || runtime.id;
	const auth = openAuthStorage();
	const stop = new AbortController();
	const signal = host ? AbortSignal.any([host.signal, stop.signal]) : undefined;
	const offerStop = (): void =>
		host?.stoppableWait?.(() => {
			if (outcome) outcome.stopped = true;
			stop.abort();
		});
	const report = (line: string): void => {
		if (host) host.report(line);
		else process.stdout.write(line);
	};
	if (host)
		rl = {
			question: async (message: string) => {
				const result = await host.text({ heading: message, mask: true });
				if (result.kind !== "value") throw new Error("Sign-in canceled");
				return result.value;
			},
		};
	if (!rl) throw new Error("Sign-in requires a prompt host");
	// A fresh attempt starts clean: the last attempt's `Sign-in stopped` stood over the new method list and wait.
	host?.clearMessages();
	if (runtime.authNotice) {
		const text = `note: ${runtime.authNotice}`;
		if (note) note(text);
		else report(`${text}\n`);
	}
	const preference = method ?? (canOpenBrowser() ? "browser" : "device");
	const open = (url: string): boolean => {
		if (preference !== "browser") return false;
		if (host?.openUrl) {
			host.openUrl(url);
			return true;
		}
		return openBrowser(url);
	};
	const manualCodeInput = createDelayedManualCodeInput(
		rl,
		"Paste verification code if browser callback does not complete automatically: ",
	);
	try {
		await auth.login(providerId, {
			...(signal ? { signal } : {}),
			onAuth: ({ url, instructions }) => {
				report(`\n${oauthUrlLines(url, instructions, open(url)).join("\n")}\n`);
				if (host) {
					host.waiting?.("Waiting for your browser sign-in…");
					offerStop();
				} else if (preference === "browser")
					report("Waiting for the browser callback. A manual code prompt will appear if needed.\n");
			},
			onDeviceCode: ({ verificationUri, userCode }) => {
				open(verificationUri);
				report(`\nOpen: ${verificationUri}\n`);
				report(`Enter code: ${userCode}\n`);
				host?.waiting?.("Waiting for that code in your browser…");
				offerStop();
			},
			onPrompt: async (prompt) => {
				const answer = await rl.question(`${prompt.message}${prompt.allowEmpty ? " " : ": "}`);
				return prompt.allowEmpty ? answer : answer.trim();
			},
			onSelect: async (prompt) => {
				const selected = chooseOAuthMethod(prompt, preference);
				if (selected !== undefined) {
					if (selected !== "browser" && method === undefined) report(`${NO_LOCAL_BROWSER_LINE}\n`);
					return selected;
				}
				if (!host) return promptOAuthSelection(rl, prompt);
				const result = await host.select({
					heading: prompt.message,
					choices: prompt.options.map((option) => ({ value: option.id, label: option.label })),
				});
				// Esc on the method list goes back to the sign-in question, not on to the next step.
				if (result.kind === "back" && outcome) outcome.stopped = true;
				return result.kind === "selected" ? result.value : undefined;
			},
			onManualCodeInput: manualCodeInput.onManualCodeInput,
			onProgress: (message) => {
				if (host) host.report(message);
				else process.stderr.write(`${message}\n`);
			},
		});
		// The OAuth handshake succeeding says nothing about the credential
		// reaching disk; auth.login() writes through the same swallowing
		// persist() the API-key path uses.
		if (
			host ? auth.damageReason() !== null : credentialWriteFailed(auth, `credential for ${targetLabel} was not stored`)
		) {
			if (host) host.report(`Credential not stored: ${auth.damageReason()}`);
			return false;
		}
		if (host) host.report(`Authenticated ${targetLabel}`);
		else printOk(`authenticated ${targetLabel}`);
		return true;
	} catch (error) {
		if (host && outcome?.stopped) host.report("Sign-in stopped; nothing was stored.");
		else if (host) host.report(describeOAuthError(error, proxyEnvSummary()));
		else printError(describeOAuthError(error, proxyEnvSummary()));
		return false;
	} finally {
		manualCodeInput.cancel();
		host?.stoppableWait?.(null);
		host?.waiting?.(null);
		host?.dismissPrompt();
	}
}
