// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings, updateSettings } from "../core/config.js";
import { initializePancodeHome } from "../core/init.js";
import { plainHttpWarning } from "../core/plaintext-transport-warning.js";
import { agentsRoute, mainRoute } from "../core/route-layers.js";
import { formatRouteTarget } from "../core/routes.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { validateSettings } from "../core/settings-validate.js";
import { renderUsdLimit } from "../core/telemetry/render.js";
import { openAuthStorage } from "../domains/providers/auth/index.js";
import {
	isOrchestratorEligibleRuntime,
	offeredAsChatModel,
	resolveAuthConnection,
} from "../domains/providers/index.js";
import { fingerprintNativeRuntime } from "../domains/providers/probe/fingerprint.js";
import { probeJson } from "../domains/providers/probe/http.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { connectionRootUrl } from "../domains/providers/runtimes/common/local-synth.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../domains/providers/types/runtime-descriptor.js";
import {
	describeHostCapacity,
	observeHostCapacityFacts,
	resolveLocalConcurrency,
} from "../domains/scheduling/local-capacity.js";
import { effectiveYoloConfinement } from "../lib/autonomy/autonomy.js";
import { applyConnection, connectionApiKeyRef, deriveConnectionId } from "./configure-connection.js";
import { ConfigureNavigation, type ConfigurePrompts } from "./configure-prompts.js";
import { createInstallPresenter } from "./install-presenter.js";
import { credentialFileProtection, credentialWriteFailed } from "./shared.js";

interface Connection {
	runtime: RuntimeDescriptor;
	connection: ConnectionDescriptor;
	existing: ConnectionDescriptor | undefined;
	probe: ProbeResult;
	models: string[];
}

function endpointUrl(value: string): string {
	const url = new URL(value.includes("://") ? value : `http://${value}`);
	if (!["http:", "https:"].includes(url.protocol) || !url.hostname)
		throw new Error("Use an http:// or https:// endpoint URL.");
	if (url.username || url.password)
		throw new Error("Enter the endpoint without credentials; PanCode asks for a key when needed.");
	return url.toString().replace(/\/$/u, "");
}

/** Probe only the endpoint the user entered; new endpoints never inherit another provider's key. */
async function connect(url: string, key: string | undefined): Promise<Connection> {
	const settings = readSettings();
	const registry = getRuntimeRegistry();
	const matches = settings.connections.filter((connection) => {
		const runtime = registry.get(connection.runtime);
		if (!connection.url || !runtime || !isOrchestratorEligibleRuntime(runtime)) return false;
		try {
			return endpointUrl(connection.url) === url;
		} catch {
			return false;
		}
	});
	const existing = matches.find((connection) => connection.id === mainRoute(settings)?.connection) ?? matches[0];
	let runtime = existing ? registry.get(existing.runtime) : null;
	let token = key;
	if (existing && runtime && token === undefined) {
		const auth = await openAuthStorage().resolveForConnection(resolveAuthConnection(existing, runtime), {
			includeFallback: false,
		});
		token = auth.apiKey;
	}
	const ctx: ProbeContext = { credentialsPresent: new Set(), httpTimeoutMs: 5000, authToken: token ?? "" };
	if (!runtime) {
		const root = connectionRootUrl({ id: "quick", runtime: "openai-compat", url }) ?? url;
		const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
		const native = await fingerprintNativeRuntime(root, headers);
		let id = native?.runtimeId ?? "openai-compat";
		if (!native) {
			const info = await probeJson<{ data?: Array<{ model_name?: unknown; model_info?: unknown }> }>({
				url: `${root}/v1/model/info`,
				headers,
				timeoutMs: 1000,
			});
			if (info.ok && info.data?.data?.some((row) => typeof row.model_name === "string" && row.model_info !== undefined))
				id = "litellm";
		}
		runtime = registry.get(id);
	}
	if (!runtime) throw new Error("No compatible runtime is available. Open Settings → Connections.");
	const connection: ConnectionDescriptor = existing
		? structuredClone(existing)
		: {
				id: deriveConnectionId(runtime.id, settings.connections),
				runtime: runtime.id,
				url,
			};
	let probe = (await runtime.probe?.(connection, ctx)) ?? {
		ok: false,
		error: "This connection does not support endpoint checks.",
	};
	let models = probe.ok ? (probe.models ?? (await runtime.probeModels?.(connection, ctx)) ?? []) : [];
	// An Anthropic-only server can expose the same /v1/models path but require x-api-key.
	if (!existing && runtime.id === "openai-compat" && !probe.ok && /HTTP (401|403|404)/u.test(probe.error ?? "")) {
		const anthropic = registry.get("anthropic-compat");
		if (anthropic) {
			const candidate = { ...connection, runtime: anthropic.id };
			const catalog = (await anthropic.probeModels?.(candidate, ctx)) ?? [];
			if (catalog.length > 0) {
				runtime = anthropic;
				connection.runtime = anthropic.id;
				connection.id = deriveConnectionId(anthropic.id, settings.connections);
				models = catalog;
				probe = { ok: true, models };
			}
		}
	}
	models = [...new Set(models)].filter((id) => offeredAsChatModel(id, probe.modelCapabilities?.[id]));
	return { runtime, connection, existing, probe, models };
}

/** URL → key only if required → model only if several → Connect. No settings questionnaire. */
export async function runQuickConnect(prompts: ConfigurePrompts): Promise<"connected" | "back" | "quit"> {
	const initial = readSettings();
	const first = initial.connections.length === 0;
	const initialMain = mainRoute(initial);
	const current = initial.connections.find((connection) => connection.id === initialMain?.connection);
	let url = current?.url ?? "";
	let key: string | undefined;
	let connection: Connection | undefined;
	let model = "";
	let step: "url" | "key" | "model" | "save" = "url";
	let askedKey = false;
	let optionalKey = false;
	let notice = "";
	const presenter = createInstallPresenter({ stream: prompts.output });
	for (;;) {
		prompts.clearScreen();
		presenter.header("Quick Connect", "configure");
		presenter.note("Connect one model to power PanCode. Change other settings whenever you need them.");
		if (notice) {
			presenter.warn(notice);
			notice = "";
		}
		try {
			if (step === "url") {
				presenter.note("LM Studio: localhost:1234 · Ollama: localhost:11434");
				const answer = await prompts.text("Endpoint URL", url);
				if (!answer) {
					notice = "Enter the endpoint URL shown by your model server or API provider.";
					continue;
				}
				try {
					url = endpointUrl(answer);
				} catch (error) {
					notice = error instanceof Error ? error.message : String(error);
					continue;
				}
				key = undefined;
				askedKey = false;
				connection = undefined;
			} else if (step === "key") {
				presenter.note(`Endpoint: ${url}`);
				// clearScreen() only redraws on interactive terminals; avoid repeating the address warning on non-TTY streams.
				if (prompts.interactive) {
					const httpWarning = plainHttpWarning(url);
					if (httpWarning) presenter.warn(httpWarning);
				}
				if (optionalKey)
					presenter.note("Some APIs publish models publicly but require a key for chat. Leave blank for a keyless server.");
				key = (await prompts.text("API key (saved locally when you choose Connect)", "", true)) || undefined;
				if (!key && !optionalKey) {
					notice = "Enter a key, or press Escape to change the endpoint.";
					continue;
				}
				askedKey = true;
			}
			if (step === "url" || step === "key") {
				if (step === "url") {
					const httpWarning = plainHttpWarning(url);
					if (httpWarning) presenter.warn(httpWarning);
				}
				presenter.note("Checking the endpoint and reading its model list…");
				connection = await connect(url, key);
				if (!connection.probe.ok) {
					if (connection.probe.authFailed || /HTTP (401|403)/u.test(connection.probe.error ?? "")) {
						optionalKey = false;
						notice = key
							? "The endpoint rejected that key. Try again, or Escape to go back."
							: "This endpoint needs an API key.";
						step = "key";
					} else {
						notice = `Could not connect: ${connection.probe.error ?? "no reply"}. Check the URL and that the server is running.`;
						step = "url";
					}
					continue;
				}
				if (
					!connection.existing &&
					!askedKey &&
					connection.runtime.auth === "api-key" &&
					connection.runtime.tier !== "local-native"
				) {
					optionalKey = true;
					step = "key";
					continue;
				}
				if (connection.models.length === 0) {
					notice =
						"The endpoint offered no chat models. Load a model and retry. Servers without model discovery can use Settings → Connections.";
					step = "url";
					continue;
				}
				const preferred =
					connection.existing?.id === initialMain?.connection ? initialMain?.model : connection.connection.defaultModel;
				model = preferred && connection.models.includes(preferred) ? preferred : (connection.models[0] ?? "");
				step = connection.models.length === 1 ? "save" : "model";
				continue;
			}
			if (!connection) {
				step = "url";
				continue;
			}
			if (step === "model") {
				presenter.note(`Connected: ${url} (${connection.runtime.displayName})`);
				model = await prompts.choose("Choose the model for PanCode", connection.models, model, true);
				if (!connection.models.includes(model)) {
					notice = "Choose a model from the endpoint's live list.";
					continue;
				}
				step = "save";
				continue;
			}
			const hostFacts = observeHostCapacityFacts();
			const saveWarning = plainHttpWarning(url);
			if (saveWarning) presenter.warn(saveWarning);
			presenter.fields([
				["Endpoint", url],
				["Model", model],
				[
					"Connection",
					connection.runtime.id === "alcf"
						? "ALCF catalog read live; inference URL not checked; no generation request sent"
						: "reachable; model list read live; no generation request sent",
				],
				["Machine", describeHostCapacity(hostFacts, resolveLocalConcurrency("auto", hostFacts))],
			]);
			if (first) {
				const settings = readSettings();
				const autonomy = {
					default: "edit and run recognized checks; unfamiliar commands ask",
					yolo:
						effectiveYoloConfinement(settings.safety) === "unconfined"
							? "never asks; only the yolo floor and approved safety.yaml rules block"
							: "never asks; keeps default's sandbox and refuses what would need approval",
				}[settings.safety.autonomy];
				presenter.fields([
					["Autonomy", `${settings.safety.autonomy} · ${autonomy}`],
					[
						"Worker approvals",
						settings.fleet.permissions.mode === "deny"
							? "deny requests needing approval; continue allowed work"
							: settings.fleet.permissions.mode === "fail"
								? "stop a worker when approval is needed"
								: settings.fleet.permissions.mode === "main"
									? "main agent decides ordinary asks at yolo, else asks you; native local workers only"
									: settings.fleet.permissions.mode === "judge"
										? "safety judge reviews ordinary asks at default; native local workers only, others deny"
										: "ask you; unanswered requests follow the configured fallback",
					],
					[
						"Tracked spending",
						settings.safety.limits.sessionCostUsd === 0
							? "no session ceiling"
							: `${renderUsdLimit(settings.safety.limits.sessionCostUsd)} per session; unpriced usage is not covered`,
					],
				]);
				presenter.note("Safety rules still apply. You can adjust these in /settings → Permissions & Limits.");
			} else presenter.note("Use this model for chat. Your other settings and role assignments stay in place.");
			const choice = await prompts.choose("Ready to connect", ["Connect", "Back"], "Connect");
			if (choice !== "Connect") throw new ConfigureNavigation("back");
			const descriptor = structuredClone(connection.connection);
			if (!connection.existing) descriptor.defaultModel = model;
			if (key) {
				descriptor.auth = {
					...descriptor.auth,
					apiKeyRef: connectionApiKeyRef(descriptor.id, readSettings().connections, connection.runtime, connection.existing),
				};
				delete descriptor.auth.apiKeyEnvVar;
			}
			const apply = (settings: ReturnType<typeof readSettings>) => {
				const savedConnection = settings.connections.find((entry) => entry.id === descriptor.id);
				if (JSON.stringify(savedConnection) !== JSON.stringify(connection?.existing))
					throw new Error("This connection changed during setup. Reopen Quick Connect to keep those changes.");
				applyConnection(settings, descriptor);
				const mainTarget = formatRouteTarget({
					connection: descriptor.id,
					model: model ?? descriptor.defaultModel ?? null,
					thinkingLevel: mainRoute(settings)?.thinkingLevel ?? null,
				});
				settings.routes.main = mainTarget;
				if (first && !agentsRoute(settings).target) {
					settings.routes.agents = formatRouteTarget({
						connection: descriptor.id,
						model: model ?? descriptor.defaultModel ?? null,
						thinkingLevel: null,
					});
				}
			};
			const preview = readSettings();
			apply(preview);
			const validated = validateSettings(preview);
			if (validated.issues.length) throw new SettingsValidationError(validated.issues);
			initializePancodeHome();
			if (key && descriptor.auth?.apiKeyRef) {
				const auth = openAuthStorage();
				auth.setApiKey(descriptor.auth.apiKeyRef, key);
				if (credentialWriteFailed(auth, "The key was not saved; connection settings were not changed."))
					throw new Error("The key could not be saved. Check permissions on the credentials file and retry.");
				presenter.warn(
					`API key stored unencrypted (${credentialFileProtection()}). Any process running as you can read it. Use --api-key-env <VAR> to keep the key off disk.`,
				);
			}
			updateSettings(apply);
			presenter.done(`Connected: ${descriptor.id} / ${model}`);
			presenter.commandAdvice("Start PanCode:", "pancode");
			presenter.note(
				'You can start working immediately. Ask Panos "What can you do without asking me?" or open /settings whenever you want to adjust the defaults.',
			);
			return "connected";
		} catch (error) {
			if (!(error instanceof ConfigureNavigation)) {
				notice = error instanceof Error ? error.message : String(error);
				step = "url";
				continue;
			}
			if (error.kind === "quit" || step === "url") {
				presenter.done("Quick Connect canceled; connection settings not saved.");
				return error.kind;
			}
			step =
				step === "save" && (connection?.models.length ?? 0) > 1
					? "model"
					: step === "model" || step === "save"
						? askedKey
							? "key"
							: "url"
						: "url";
		}
	}
}
