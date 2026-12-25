// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../core/config.js";
import { formatElapsed } from "../core/format-time.js";
import { openBrowser } from "../core/open-browser.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import {
	type ConnectionStatus,
	connectionRequiresAuth,
	getRuntimeRegistry,
	type ProvidersContract,
	resolveProviderReference,
} from "../domains/providers/index.js";
import type { OAuthSelectPrompt } from "../engine/oauth.js";
import type { OverlayHandle, TUI } from "../engine/tui.js";
import type { OverlayTransitions } from "./overlay-transitions.js";
import { type AuthDialogHandle, openAuthDialog, sanitizeAuthText, sanitizeAuthUrl } from "./overlays/auth-dialog.js";

type AuthProviders = Pick<ProvidersContract, "getRuntime" | "probeConnection"> &
	Partial<Pick<ProvidersContract, "list">> & {
		auth: Pick<ProvidersContract["auth"], "statusForConnection" | "setApiKey" | "login" | "damageReason">;
	};

interface OverlayAuthLifecycleDeps {
	tui: TUI;
	providers: AuthProviders;
	getSettings?: () => Readonly<PancodeSettings> | undefined;
	notify: (level: NotificationLevel, text: string, key?: string) => void;
	refreshFooter: () => void;
	renderContextIsland: () => void;
	renderTaskIsland: () => void;
	requestRender: () => void;
	transitions: Pick<Required<OverlayTransitions>, "state" | "handle" | "replace">;
	openAuthDialog?: (tui: TUI, title: string, onCancel: () => void) => AuthDialogHandle;
}

interface ConnectFlowOptions {
	/** Ask for a new API key even when a stored one has not been refused. */
	replaceKey?: boolean;
}

/** One Connect dialog, from opening until it leaves the screen; a flow outlives a dialog the operator closed. */
interface ConnectDialog {
	readonly handle: OverlayHandle;
	/** The overlay the flow was started from (Settings → Connections); null when it was started from the closed state. */
	readonly returnTo: { state: "settings"; handle: OverlayHandle | null } | null;
	/** Stops what the flow waits on; null while nothing it does can be stopped. */
	stop: (() => void) | null;
	readonly closed: () => void;
}

interface OverlayAuthLifecycle {
	/** Close the open Connect dialog, covered or not, and stop its sign-in. */
	cancel(): void;
	openConnectFlow(reference: string, options?: ConnectFlowOptions): Promise<void>;
}

/**
 * Fail the connect flow when the credential the operator just supplied never
 * reached disk.
 *
 * The store records a refused write in `damageReason()` rather than throwing,
 * and keeps serving the credential from memory, so the probe that follows
 * succeeds and the dialog reports a connection that will be gone at the next
 * start. Throwing puts this on the flow's own error path, which is what stops
 * `probeConnection()` from running and notifies with the reason. `pancode auth login`
 * refuses the same way; see cli/shared.ts credentialWriteFailed().
 */
function assertCredentialStored(auth: AuthProviders["auth"], providerId: string): void {
	const damage = auth.damageReason();
	if (damage === null) return;
	throw new Error(`credential for ${providerId} was not stored: ${damage}`);
}

export function createOverlayAuthLifecycle(deps: OverlayAuthLifecycleDeps): OverlayAuthLifecycle {
	let current: ConnectDialog | null = null;
	const openAuthDialogFactory = deps.openAuthDialog ?? openAuthDialog;

	/** A flow that ends after its dialog was closed finds another dialog here, or none, and leaves it alone. */
	const close = (dialog: ConnectDialog): void => {
		if (current !== dialog) return;
		current = null;
		deps.transitions.replace(dialog.handle, dialog.returnTo);
		dialog.handle.hide();
		dialog.closed();
		deps.refreshFooter();
		deps.renderContextIsland();
		deps.renderTaskIsland();
		deps.requestRender();
	};

	const cancel = (): void => {
		if (current === null) return;
		current.stop?.();
		close(current);
	};

	const resolveConnectionReference = (connection: string) => {
		const settings = deps.getSettings?.();
		if (!settings) return null;
		return resolveProviderReference(
			connection,
			settings,
			(runtimeId) => deps.providers.getRuntime(runtimeId) ?? getRuntimeRegistry().get(runtimeId),
		);
	};

	const openConnectFlow = async (reference: string, options?: ConnectFlowOptions): Promise<void> => {
		const fromState = deps.transitions.state;
		if (fromState !== "closed" && fromState !== "settings") return;
		const returnTo = fromState === "settings" ? { state: fromState, handle: deps.transitions.handle } : null;
		const resolved = resolveConnectionReference(reference);
		if (!resolved?.connection) {
			deps.notify(
				"warning",
				`connect: unknown connection ${reference}. Add it with pancode configure.`,
				`connect:${reference}`,
			);
			return;
		}
		const connection = resolved.connection;
		const runtime = resolved.runtime;
		const authConnection = resolved.authConnection;
		const connectionId = connection.id;
		const runtimeId = runtime.id;
		await new Promise<void>((resolveAuthFlow) => {
			const dialog = openAuthDialogFactory(deps.tui, `Connect ${connectionId}`, cancel);
			const shown: ConnectDialog = { handle: dialog.handle, returnTo, stop: null, closed: resolveAuthFlow };
			current = shown;
			deps.transitions.state = "auth";
			deps.transitions.handle = dialog.handle;

			const probeConnection = async (): Promise<ConnectionStatus | null> => {
				dialog.controller.setLines([`Connection: ${connectionId}`, `Runtime: ${runtimeId}`, "Checking connection..."]);
				const status = await deps.providers.probeConnection(connectionId);
				if (!status) {
					dialog.controller.setLines([
						`Connection: ${connectionId}`,
						"Connection check failed: connection is not configured.",
					]);
					deps.notify("error", `connect: ${connectionId} is not configured`, `connect:${connectionId}`);
					return null;
				}
				const health = status.health.status;
				const detail =
					status.reason ||
					status.health.lastError ||
					(status.health.latencyMs !== null ? formatElapsed(status.health.latencyMs) : "no details");
				// Configured is not reachable: `connected offline-audit (down)` claimed a connection the probe had just
				// failed to make, so a route that does not answer reads as not answering, with the reason.
				const answers = status.available && health !== "down";
				// A refused key is a credential to replace, not an address to fix, so the way on names Connect.
				const refused = !answers && status.health.credentialRefused === true;
				dialog.controller.setLines([
					`Connection: ${connectionId}`,
					`Runtime: ${runtimeId}`,
					answers
						? `Connection ready (${health})`
						: refused
							? "Connection refused the API key"
							: `Connection does not answer (${health})`,
					detail,
				]);
				deps.notify(
					answers ? "info" : "warning",
					answers
						? `connected ${connectionId} (${health})`
						: refused
							? `${connectionId} refused the API key (${detail}); Connect asks for a new one.`
							: `${connectionId} does not answer (${health}): ${detail}. Its settings are unchanged; Edit URL fixes an address.`,
					`connect:${connectionId}`,
				);
				deps.refreshFooter();
				deps.requestRender();
				return status;
			};

			/** Ask for a key, store it, then probe with it. `intro` says why the key is being asked for. */
			const enterApiKey = async (intro: string): Promise<void> => {
				shown.stop = dialog.controller.dismiss;
				dialog.controller.setLines([`Connection: ${connectionId}`, `Runtime: ${runtime.id}`, intro]);
				deps.requestRender();
				const apiKey = (await dialog.controller.prompt("API key")).trim();
				if (apiKey.length === 0) throw new Error("empty API key");
				deps.providers.auth.setApiKey(authConnection.providerId, apiKey);
				assertCredentialStored(deps.providers.auth, authConnection.providerId);
				shown.stop = null;
				await probeConnection();
			};

			const runKeyFlow = (first: () => Promise<void>): void => {
				void (async () => {
					try {
						await first();
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						if (message !== "dismissed" && message !== "cancelled") {
							deps.notify("error", `connect ${connectionId}: ${message}`, `connect:${connectionId}`);
						}
					} finally {
						close(shown);
					}
				})();
				deps.requestRender();
			};

			const selectOAuthOption = async (
				prompt: OAuthSelectPrompt,
				prefix: ReadonlyArray<string>,
			): Promise<string | undefined> => {
				const defaultId = prompt.options[0]?.id;
				if (!defaultId) return undefined;
				const ids = new Set(prompt.options.map((option) => option.id));
				const baseLines = [
					...prefix,
					prompt.message,
					...prompt.options.map((option, index) => {
						const marker = option.id === defaultId ? "*" : " ";
						return `${marker} ${String(index + 1).padStart(2)}. ${option.label} (${option.id})`;
					}),
				];
				let errorLine: string | null = null;
				for (;;) {
					dialog.controller.setLines(errorLine ? [...baseLines, errorLine] : baseLines);
					const answer = (await dialog.controller.prompt(`Selection (number or id, q to cancel) [${defaultId}]`)).trim();
					if (answer.length === 0) return defaultId;
					if (answer === "q" || answer === "quit" || answer === "cancel") return undefined;
					const numeric = Number(answer);
					if (Number.isInteger(numeric) && numeric >= 1 && numeric <= prompt.options.length) {
						return prompt.options[numeric - 1]?.id;
					}
					if (ids.has(answer)) return answer;
					errorLine = `Unknown selection: ${answer}`;
				}
			};

			const requiresManagedAuth = connectionRequiresAuth(connection, runtime);
			const authStatus = deps.providers.auth.statusForConnection(connection, runtime);
			// Only a key PanCode stored can be replaced from here; an environment or per-connection key lives elsewhere.
			const storedKey = requiresManagedAuth && runtime.auth === "api-key" && authStatus.source === "stored-api-key";
			const refusedKeyIntro = (reason: string | null): string =>
				`The stored API key was refused${reason ? ` (${reason})` : ""}. Enter a replacement key; Esc keeps the stored one.`;
			if (storedKey) {
				const lastHealth = deps.providers.list?.().find((entry) => entry.connection.id === connectionId)?.health;
				if (options?.replaceKey || lastHealth?.credentialRefused === true) {
					runKeyFlow(() =>
						enterApiKey(
							lastHealth?.credentialRefused === true
								? refusedKeyIntro(lastHealth.lastError)
								: "Enter a new API key to replace the stored one; Esc keeps the stored one.",
						),
					);
					return;
				}
				// A stored key nobody has refused yet is tried first; a refusal turns the same dialog into key input.
				runKeyFlow(async () => {
					const status = await probeConnection();
					if (status?.health.credentialRefused === true) await enterApiKey(refusedKeyIntro(status.health.lastError));
				});
				return;
			}
			if (!requiresManagedAuth || authStatus.available) {
				void (async () => {
					try {
						await probeConnection();
					} catch (error) {
						dialog.controller.setLines([
							`Connection: ${connectionId}`,
							`Connection check failed: ${error instanceof Error ? error.message : String(error)}`,
						]);
						deps.requestRender();
					} finally {
						close(shown);
					}
				})();
				deps.requestRender();
				return;
			}
			if (resolved.runtime.auth === "api-key") {
				runKeyFlow(() => enterApiKey("API key required before PanCode can connect to this connection."));
				return;
			}
			// Closing the dialog aborts the login, so the flow's callback listener (openai-codex binds 127.0.0.1:1455)
			// is closed now rather than at exit; a dismissed prompt alone never settles a login waiting on that callback.
			const loginAbort = new AbortController();
			shown.stop = () => {
				loginAbort.abort();
				dialog.controller.dismiss();
			};
			dialog.controller.setLines([
				`Connection: ${connectionId}`,
				`Runtime: ${runtime.id}`,
				"Starting authorization flow...",
			]);
			void (async () => {
				let manualCodeTimer: NodeJS.Timeout | null = null;
				try {
					await deps.providers.auth.login(authConnection.providerId, {
						signal: loginAbort.signal,
						onAuth: ({ url, instructions }) => {
							const safeUrl = sanitizeAuthUrl(url);
							const safeInstructions = instructions ? sanitizeAuthText(instructions) : undefined;
							dialog.controller.setDeviceCodeAction?.(null);
							dialog.controller.setAuthUrl?.(safeUrl);
							dialog.controller.setLines(
								[
									`Open: ${safeUrl}`,
									safeInstructions || "Complete sign-in in your browser.",
									"Waiting for the browser callback. A manual code prompt will appear if needed.",
								].filter(Boolean),
							);
							openBrowser(safeUrl);
						},
						onDeviceCode: ({ verificationUri, userCode, openBrowserOnConfirm, copyCodeOnConfirm }) => {
							const safeUri = sanitizeAuthUrl(verificationUri);
							const safeCode = sanitizeAuthText(userCode);
							dialog.controller.setLines([`Open: ${safeUri}`, `Enter code: ${safeCode}`, "Waiting for authentication..."]);
							dialog.controller.setAuthUrl?.(safeUri);
							dialog.controller.setDeviceCodeAction?.({
								verificationUri: safeUri,
								userCode: safeCode,
								...(openBrowserOnConfirm === undefined ? {} : { openBrowserOnConfirm }),
								...(copyCodeOnConfirm === undefined ? {} : { copyCodeOnConfirm }),
								openBrowser: (url) => void openBrowser(url),
							});
						},
						onPrompt: async (prompt) => (await dialog.controller.prompt(prompt.message)).trim(),
						onSelect: (prompt) => {
							dialog.controller.setAuthUrl?.(null);
							return selectOAuthOption(prompt, [`Connection: ${connectionId}`, `Runtime: ${runtime.id}`]);
						},
						onManualCodeInput: async () =>
							await new Promise<string>((resolve, reject) => {
								if (loginAbort.signal.aborted) {
									reject(new Error("cancelled"));
									return;
								}
								const onAbort = (): void => {
									if (manualCodeTimer !== null) {
										clearTimeout(manualCodeTimer);
										manualCodeTimer = null;
									}
									reject(new Error("cancelled"));
								};
								loginAbort.signal.addEventListener("abort", onAbort, { once: true });
								manualCodeTimer = setTimeout(() => {
									manualCodeTimer = null;
									loginAbort.signal.removeEventListener("abort", onAbort);
									if (loginAbort.signal.aborted) {
										reject(new Error("cancelled"));
										return;
									}
									dialog.controller
										.prompt("Verification code")
										.then((value) => resolve(value.trim()))
										.catch(reject);
								}, 10_000);
								manualCodeTimer.unref?.();
							}),
						onProgress: (message) => {
							dialog.controller.appendLine(message);
						},
					});
					assertCredentialStored(deps.providers.auth, authConnection.providerId);
					shown.stop = null;
					await probeConnection();
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (!loginAbort.signal.aborted && message !== "dismissed" && message !== "cancelled") {
						deps.notify("error", `connect ${connectionId}: ${message}`, `connect:${connectionId}`);
					}
				} finally {
					if (manualCodeTimer) {
						clearTimeout(manualCodeTimer);
					}
					close(shown);
				}
			})();
			deps.requestRender();
		});
	};

	return { cancel, openConnectFlow };
}
