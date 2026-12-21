// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync } from "node:fs";
import { get } from "node:http";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute } from "node:path";
import { parse as parseYaml } from "yaml";
import type { PancodeSettings } from "../core/config.js";
import { settingsPath, updateSettings } from "../core/config.js";
import {
	applyCallRoutes,
	buildRouteLayer,
	formatRouteEntry,
	keepRouteLayers,
	mainRoute,
	overlayRouteLayer,
	type RouteSettingsView,
	routeLayersOf,
} from "../core/route-layers.js";
import { formatRouteTarget, resolveRoute, SIDE_ROLES } from "../core/routes.js";
import { runCommandVector } from "../core/safe-exec.js";
import { timeoutAbortReason } from "../core/timeout-reason.js";
import { explicitAgentHome, interopDisabled, interopUserHome } from "../core/xdg.js";
import type { RuntimeComponentId } from "../domains/install/components.js";
import { inspectRuntimeComponent } from "../domains/install/index.js";
import type { Candidate } from "../domains/install/setup-status.js";
import { connectionRequiresAuth, openAuthStorage, resolveAuthConnection } from "../domains/providers/auth/index.js";
import { copilotCliHint, detectCopilotLogin } from "../domains/providers/copilot-setup.js";
import { isOrchestratorEligibleRuntime } from "../domains/providers/eligibility.js";
import { offeredAsChatModel, planRoutes, readPassiveLocalModels } from "../domains/providers/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../domains/providers/runtimes/builtins.js";
import { buildProviderSupportEntry } from "../domains/providers/support.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import type { RuntimeDescriptor } from "../domains/providers/types/runtime-descriptor.js";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import {
	applyConnection,
	buildDescriptor,
	DEFAULT_PORTS,
	defaultUrlFor,
	deriveConnectionId,
	preferredModelFor,
} from "./configure-connection.js";

export interface DetectedChatRoute {
	source: string;
	runtime: RuntimeDescriptor;
	connection: ConnectionDescriptor;
	model?: string;
	/** Separate runtime component that needs one-confirm install before this route can connect. */
	needsComponent?: RuntimeComponentId;
	/** Vendor CLI binary resolved on PATH for CLI-detected routes. */
	detectedBinary?: string;
	/** Account login confirmed by the runtime when detection actually verified sign-in. */
	detectedLogin?: string;
}

export type OnboardingOfferedRoute = DetectedChatRoute & {
	kind: Candidate<ConnectionDescriptor>["source"];
	owner?: string;
};

/** A model list is a few kilobytes; a larger answer is not a model server's. */
const LOOPBACK_BODY_LIMIT = 1024 * 1024;

/**
 * Control, format (bidi, zero-width) and separator characters. A probed listener may belong to another
 * user, and its id is shown in the question that warns about exactly that, so an id holding one is not offered.
 */
const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * One model-list GET, parsed as JSON; a redirect, any other non-2xx reply, or a body over 1 MiB rejects.
 * node:http destroys a socket that is still connecting when the signal aborts.
 * fetch keeps it until undici's 10 s connect timeout, so on a host where a
 * closed loopback port never answers (WSL2) a cancelled configure sat for
 * 10 s after its last line before the process could exit.
 */
function readModelListJson(url: string, signal: AbortSignal): Promise<unknown> {
	return new Promise((resolve, reject) => {
		get(url, { signal }, (response) => {
			const status = response.statusCode ?? 0;
			if (status < 200 || status > 299) {
				response.resume();
				reject(new Error(`status ${status}`));
				return;
			}
			const chunks: Buffer[] = [];
			let bytes = 0;
			response.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > LOOPBACK_BODY_LIMIT) {
					response.destroy();
					reject(new Error("answer too large"));
					return;
				}
				chunks.push(chunk);
			});
			response.on("error", reject);
			response.on("end", () => {
				try {
					resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
				} catch (err) {
					reject(err);
				}
			});
		}).on("error", reject);
	});
}

/** Adapt a caller-supplied `readJson` hook to `fetch` for `readPassiveLocalModels`. */
function fetchFromReadJson(readJson: typeof readModelListJson): typeof globalThis.fetch {
	return async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const signal = init?.signal ?? new AbortController().signal;
		const body = await readJson(url, signal);
		return new Response(JSON.stringify(body), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
}

interface ServedModel {
	model: string;
	ownedBy?: string;
}

/** Server-reported `owned_by` values that identify a specific runtime when several share a default port. */
const OWNED_BY_RUNTIME_IDS = new Set(["vllm", "sglang", "llamacpp"]);

/** Passive discovery only: one deadline, fixed origins, no redirects or credentials. */
async function localModels(
	readJson: typeof readModelListJson,
	origins: ReadonlyArray<{ runtimeId: string; url: string }>,
	timeoutMs: number,
): Promise<Map<string, ServedModel>> {
	const models = new Map<string, ServedModel>();
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			controller.abort(timeoutAbortReason("local route discovery", timeoutMs));
			resolve();
		}, timeoutMs);
	});
	const urls = new Set(
		origins.map((origin) => `${origin.url}${origin.runtimeId === "ollama" ? "/api/tags" : "/v1/models"}`),
	);
	try {
		await Promise.race([
			deadline,
			Promise.all(
				[...urls].map(async (url) => {
					try {
						const body = (await readJson(url, controller.signal)) as {
							data?: { id?: string; owned_by?: string }[];
							models?: { name?: string }[];
						};
						// The first chat model: a server's list can start with an embedding model.
						const isEligible = (id: unknown): id is string =>
							typeof id === "string" && id.trim() !== "" && !UNSHOWABLE.test(id) && offeredAsChatModel(id);
						let model: string | undefined;
						let rawOwnedBy: string | undefined;
						if (url.endsWith("/api/tags")) {
							model = (body.models ?? []).find((entry) => isEligible(entry?.name))?.name;
						} else {
							const row = (body.data ?? []).find((entry) => isEligible(entry?.id));
							model = row?.id;
							rawOwnedBy = row?.owned_by;
						}
						const ownedBy =
							typeof rawOwnedBy === "string" && rawOwnedBy.trim() !== "" ? rawOwnedBy.trim().toLowerCase() : undefined;
						if (!controller.signal.aborted && typeof model === "string" && model.trim()) {
							models.set(new URL(url).origin, ownedBy ? { model, ownedBy } : { model });
						}
					} catch {
						// An absent, slow, or incompatible model server is not a route.
					}
				}),
			),
		]);
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
	return models;
}

/** One row per address: several runtimes share a default port, and a server answers as one of them. */
function routesFromServedModels(
	runtimes: ReadonlyArray<RuntimeDescriptor>,
	origins: ReadonlyArray<{ runtimeId: string; url: string }>,
	served: ReadonlyMap<string, ServedModel>,
	existingConnections: ReadonlyArray<ConnectionDescriptor>,
	idPrefix: (runtime: RuntimeDescriptor) => string,
	skipOrigins?: ReadonlySet<string>,
): DetectedChatRoute[] {
	const byOrigin = new Map<string, { url: string; runtimes: RuntimeDescriptor[] }>();
	for (const origin of origins) {
		const runtime = runtimes.find((entry) => entry.id === origin.runtimeId);
		if (!runtime) continue;
		let key: string;
		try {
			key = new URL(origin.url).origin;
		} catch {
			continue;
		}
		if (skipOrigins?.has(key) || !served.has(key)) continue;
		const bucket = byOrigin.get(key);
		if (bucket) bucket.runtimes.push(runtime);
		else byOrigin.set(key, { url: origin.url, runtimes: [runtime] });
	}
	const routes: DetectedChatRoute[] = [];
	for (const [key, { url, runtimes: sharing }] of byOrigin) {
		const entry = served.get(key);
		if (!entry) continue;
		const { model, ownedBy } = entry;
		const byOwner =
			ownedBy && OWNED_BY_RUNTIME_IDS.has(ownedBy) ? sharing.find((candidate) => candidate.id === ownedBy) : undefined;
		const onlyLlamaCpp = sharing.every(
			(candidate) => candidate.id === "llamacpp" || candidate.id.startsWith("llamacpp-"),
		);
		const runtime =
			sharing.length > 1
				? (byOwner ??
					sharing.find((candidate) => candidate.id === "openai-compat") ??
					(onlyLlamaCpp ? runtimes.find((candidate) => candidate.id === "openai-compat") : undefined) ??
					sharing[0])
				: sharing[0];
		if (!runtime || !model) continue;
		const id = deriveConnectionId(idPrefix(runtime), [
			...existingConnections,
			...routes.map((route) => route.connection),
		]);
		const connection = buildDescriptor(runtime, id, { url, model });
		routes.push({ source: url, runtime, connection, model });
	}
	return routes;
}

export async function findHostModelServers(
	settings: Readonly<PancodeSettings>,
	host: { id: string; dnsName: string },
	options?: { readJson?: typeof readModelListJson; timeoutMs?: number },
): Promise<DetectedChatRoute[]> {
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	const runtimes = registry
		.list()
		.filter((runtime) => isOrchestratorEligibleRuntime(runtime) && runtime.defaultCapabilities.chat);
	const dnsName = host.dnsName.replace(/\.$/u, "");
	if (!dnsName) return [];
	const hostPart = dnsName.includes(":") && !dnsName.startsWith("[") ? `[${dnsName}]` : dnsName;
	const origins = Object.entries(DEFAULT_PORTS).map(([runtimeId, port]) => ({
		runtimeId,
		url: `http://${hostPart}:${port}`,
	}));
	const served = await localModels(options?.readJson ?? readModelListJson, origins, options?.timeoutMs ?? 1500);
	const savedOrigins = new Set<string>();
	for (const connection of settings.connections) {
		if (!connection.url) continue;
		try {
			savedOrigins.add(new URL(connection.url).origin);
		} catch {
			// Ignore invalid saved URLs.
		}
	}
	return routesFromServedModels(
		runtimes,
		origins,
		served,
		settings.connections,
		(runtime) => `${runtime.id}-${host.id}`,
		savedOrigins,
	);
}

/** Save a discovered connection without replacing an entry that already holds its id in user settings. */
export function addDiscoveredConnection(draft: PancodeSettings, descriptor: ConnectionDescriptor): string {
	const id = deriveConnectionId(descriptor.id, draft.connections);
	applyConnection(draft, id === descriptor.id ? descriptor : { ...descriptor, id });
	return id;
}

interface RouteDiscovery {
	headless?: boolean;
	readJson?: typeof readModelListJson;
	env?: NodeJS.ProcessEnv;
	inspectComponent?: typeof inspectRuntimeComponent;
}

async function detectChatRoutes(
	settings: Readonly<PancodeSettings>,
	{
		readJson,
		headless = false,
		env,
		inspectComponent,
		copilotCheck = "models",
		localScanMode = "startup",
	}: RouteDiscovery & { copilotCheck?: "status" | "models" | "hint"; localScanMode?: "startup" | "setup" } = {},
): Promise<DetectedChatRoute[]> {
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	const auth = openAuthStorage();
	const routes: DetectedChatRoute[] = [];
	const runtimes = registry
		.list()
		.filter((runtime) => isOrchestratorEligibleRuntime(runtime) && runtime.defaultCapabilities.chat);
	const curatedModel = (runtime: RuntimeDescriptor) => {
		const support = buildProviderSupportEntry(runtime);
		return preferredModelFor({ models: support.modelHints, source: "catalog" }, support);
	};
	for (const connection of settings.connections) {
		const runtime = runtimes.find((entry) => entry.id === connection.runtime);
		if (!runtime) continue;
		// A copilot-sdk connection holds no key of its own: it rides the Copilot sign-in, which headless keeps closed.
		if (headless && runtime.id === "copilot-sdk") continue;
		if (
			connectionRequiresAuth(connection, runtime) &&
			!auth.statusForConnection(resolveAuthConnection(connection, runtime), { includeFallback: false }).available
		)
			continue;
		const model = connection.defaultModel ?? curatedModel(runtime);
		routes.push({ source: `settings (${connection.id})`, runtime, connection, ...(model ? { model } : {}) });
	}
	for (const runtime of runtimes) {
		const env = runtime.credentialsEnvVar;
		const model = curatedModel(runtime);
		if (runtime.auth !== "api-key" || !env || !process.env[env]?.trim() || runtime.requiredUrl) continue;
		const connection = buildDescriptor(runtime, deriveConnectionId(runtime.id, settings.connections), {
			...(model ? { model } : {}),
			apiKeyEnv: env,
		});
		routes.push({ source: env, runtime, connection, ...(model ? { model } : {}) });
	}
	for (const runtime of runtimes) {
		const provider = runtime.oauthProviderId ?? runtime.id;
		const credential = auth.get(provider);
		const model = curatedModel(runtime);
		if (!credential || runtime.requiredUrl || (runtime.auth !== "api-key" && runtime.auth !== "oauth")) continue;
		if ((credential.type === "oauth") !== (runtime.auth === "oauth")) continue;
		const connection = buildDescriptor(runtime, deriveConnectionId(runtime.id, settings.connections), {
			...(model ? { model } : {}),
			...(credential.type === "oauth" ? { oauthProfile: provider } : { apiKeyRef: provider }),
		});
		routes.push({
			source: `PanCode stored ${credential.type === "oauth" ? "login" : "API key"} (${provider})`,
			runtime,
			connection,
			...(model ? { model } : {}),
		});
	}
	// Headless keeps the Copilot keychain closed and must not send prompts to whoever owns a loopback port.
	if (headless) return routes;
	const loopbackOrigins =
		localScanMode === "setup"
			? null
			: Object.keys(DEFAULT_PORTS).map((runtimeId) => ({
					runtimeId,
					url: defaultUrlFor(runtimeId),
				}));
	const local = loopbackOrigins !== null ? localModels(readJson ?? readModelListJson, loopbackOrigins, 400) : null;
	const passiveLocal =
		localScanMode === "setup"
			? readPassiveLocalModels(
					settings.connections.map((connection) => connection.url),
					readJson !== undefined ? { fetch: fetchFromReadJson(readJson) } : {},
				)
			: null;
	const copilot = runtimes.find((entry) => entry.id === "copilot-sdk");
	if (
		!interopDisabled(env) &&
		copilot &&
		!settings.connections.some((connection) => connection.runtime === copilot.id)
	) {
		const login =
			copilotCheck === "hint"
				? copilotCliHint(env ?? process.env)
				: await detectCopilotLogin(copilotCheck === "status" ? 1500 : 3000, {
						statusOnly: copilotCheck === "status",
						...(env !== undefined ? { env } : {}),
						...(inspectComponent !== undefined ? { inspectComponent } : {}),
					});
		if (login) {
			const connection = buildDescriptor(copilot, deriveConnectionId(copilot.id, settings.connections), {
				model: login.model,
			});
			const source = login.account ? `copilot login (${login.account.login})` : "Copilot CLI found";
			routes.push({
				source,
				runtime: copilot,
				connection,
				model: login.model,
				...(!login.componentInstalled ? { needsComponent: "copilot-sdk" as const } : {}),
				...(login.binary !== undefined ? { detectedBinary: login.binary } : {}),
				...(login.account !== undefined ? { detectedLogin: login.account.login } : {}),
			});
		}
	}
	if (passiveLocal !== null) {
		const candidates = await passiveLocal;
		const localRoutes: DetectedChatRoute[] = [];
		const seenUrls = new Set<string>();
		const fallbackRuntime = runtimes.find((entry) => entry.id === "openai-compat");
		for (const candidate of candidates) {
			if (seenUrls.has(candidate.url)) continue;
			const runtime = runtimes.find((entry) => entry.id === candidate.runtimeId) ?? fallbackRuntime;
			if (!runtime) continue;
			seenUrls.add(candidate.url);
			const id = deriveConnectionId(runtime.id, [
				...settings.connections,
				...localRoutes.map((route) => route.connection),
			]);
			const connection = buildDescriptor(runtime, id, { url: candidate.url, model: candidate.modelId });
			localRoutes.push({ source: candidate.url, runtime, connection, model: candidate.modelId });
		}
		routes.push(...localRoutes);
	} else if (local !== null && loopbackOrigins !== null) {
		const served = await local;
		routes.push(
			...routesFromServedModels(runtimes, loopbackOrigins, served, settings.connections, (runtime) => runtime.id),
		);
	}
	return routes;
}

/** A broken saved chat choice remains the user's choice; the fallback lives in the boot snapshot. */
const CANDIDATE_RANK: Record<Candidate["source"], number> = {
	"configured-connection": 0,
	project: 1,
	"stored-login": 2,
	"env-key": 3,
	"local-server": 4,
};

function candidateSource(route: DetectedChatRoute): Candidate["source"] {
	if (route.source.startsWith("settings (")) return "configured-connection";
	if (route.source === route.runtime.credentialsEnvVar) return "env-key";
	if (route.connection.url !== undefined && route.source === route.connection.url) return "local-server";
	return "stored-login";
}

/** Only the vendor can attest a login. Ask outside the workspace and discard the response, including account details. */
async function signedInBinary(cli: "claude" | "codex", env: NodeJS.ProcessEnv): Promise<string | null> {
	const explicit = cli === "claude" ? env.CLAUDE_CODE_EXECUTABLE?.trim() : undefined;
	const binary = explicit && existsSync(explicit) ? explicit : findExecutableOnPath(cli, { env });
	const home = env.PANCODE_INTEROP_HOME?.trim()
		? interopUserHome(env)
		: env.HOME || env.USERPROFILE || interopUserHome(env);
	if (!binary || !isAbsolute(binary) || !home || !isAbsolute(home) || !existsSync(home)) return null;
	const variable = cli === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
	const root = explicitAgentHome(variable, env);
	const args = cli === "claude" ? ["auth", "status"] : ["login", "status"];
	// Node refuses direct .cmd spawns. Keep the directory (including spaces) out of cmd.exe's command line.
	const shim = process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(binary);
	if (shim && !/^[\w.-]+$/u.test(basename(binary))) return null;
	const cwd = shim ? dirname(binary) : home;
	const launch = shim
		? { file: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `.\\${basename(binary)}`, ...args] }
		: { file: binary, args };
	const status = await runCommandVector(launch.file, launch.args, {
		cwd,
		workspaceRoot: cwd,
		timeoutMs: 1500,
		killGraceMs: 100,
		maxOutputBytes: 4096,
		env: {
			HOME: home,
			USERPROFILE: home,
			...(env.PATH ? { PATH: env.PATH } : {}),
			...(root ? { [variable]: root } : {}),
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		},
	}).catch(() => {
		// A synchronous spawn error (including EINVAL) means no status, not a failed setup.
		return null;
	});
	if (!status || status.timedOut || status.outputCapped || status.exitCode !== 0) return null;
	if (cli === "codex") return /^\s*logged in\b/imu.test(`${status.stdout}\n${status.stderr}`) ? binary : null;
	try {
		return JSON.parse(status.stdout)?.loggedIn === true ? binary : null;
	} catch {
		// An older binary without JSON auth status cannot confirm a login.
		return null;
	}
}

/** Only chat-capable worker CLIs with a confirmed login belong on the first screen. */
async function detectInstalledCliRuntimes(
	settings: Readonly<PancodeSettings>,
	env: NodeJS.ProcessEnv = process.env,
	inspectComponent = inspectRuntimeComponent,
): Promise<OnboardingOfferedRoute[]> {
	if (interopDisabled(env)) return [];
	const registry = getRuntimeRegistry();
	if (registry.list().length === 0) registerBuiltinRuntimes(registry);
	const offer = async (cli: "claude" | "codex"): Promise<OnboardingOfferedRoute | null> => {
		const runtime = registry.get(cli === "claude" ? "claude-sdk" : "codex-cli");
		if (!runtime || settings.connections.some((connection) => connection.runtime === runtime.id)) return null;
		const binary = await signedInBinary(cli, env);
		if (!binary) return null;
		const model =
			cli === "claude"
				? buildProviderSupportEntry(runtime).modelHints.includes("claude-sonnet-5-5")
					? "claude-sonnet-5-5"
					: "sonnet"
				: (runtime.knownModels?.[0] ?? "codex-cli-default");
		const route: OnboardingOfferedRoute = {
			kind: "stored-login",
			source: `${cli} CLI login`,
			runtime,
			connection: buildDescriptor(runtime, deriveConnectionId(runtime.id, settings.connections), { model }),
			model,
			detectedBinary: binary,
		};
		if (cli === "claude" && inspectComponent("claude-sdk").state !== "installed") route.needsComponent = "claude-sdk";
		return route;
	};
	return (await Promise.all([offer("claude"), offer("codex")])).filter((route) => route !== null);
}

async function rankChatRoutes(
	settings: Readonly<PancodeSettings>,
	options: RouteDiscovery,
	copilotCheck: "status" | "hint",
): Promise<OnboardingOfferedRoute[]> {
	const routes = await detectChatRoutes(settings, { ...options, copilotCheck, localScanMode: "setup" });
	const ranked = routes.map((route) => ({ ...route, kind: candidateSource(route) }));
	ranked.sort((a, b) => CANDIDATE_RANK[a.kind] - CANDIDATE_RANK[b.kind]);
	const seen = new Set<string>();
	return ranked.flatMap((route) => {
		const endpoint = `${route.runtime.id}|${route.connection.url ?? ""}`;
		if (seen.has(endpoint)) return [];
		seen.add(endpoint);
		const owner =
			route.kind === "local-server" && process.platform === "linux" ? loopbackListenerOwner(route.source) : undefined;
		return [owner ? { ...route, owner } : route];
	});
}

/**
 * The routes a home could chat on, best first (a configured connection, then a stored login, an environment key,
 * a local server) with one entry per endpoint, so a provider reachable through both a stored login and an
 * environment key is offered once, through the stronger source. Detection itself is `detectChatRoutes`.
 */
export async function collectSetupCandidates(
	settings: Readonly<PancodeSettings>,
	options: { headless?: boolean; readJson?: typeof readModelListJson } = {},
): Promise<Candidate<ConnectionDescriptor>[]> {
	const ranked = await rankChatRoutes(settings, options, "hint");
	return ranked.map((route) => ({
		source: route.kind,
		label: route.source,
		connection: route.connection,
		...(route.model ? { model: route.model } : {}),
		...(route.owner ? { owner: route.owner } : {}),
	}));
}

/**
 * Everything screen one of first-run onboarding offers: ranked chat routes (including `copilot-sdk`
 * before component install), and installed `claude` and `codex` worker CLIs with existing logins.
 */
export async function collectOnboardingRoutes(
	settings: Readonly<PancodeSettings>,
	options: RouteDiscovery = {},
): Promise<OnboardingOfferedRoute[]> {
	const [chatRoutes, cliRoutes] = await Promise.all([
		rankChatRoutes(settings, options, "status"),
		options.headless ? [] : detectInstalledCliRuntimes(settings, options.env, options.inspectComponent),
	]);
	return [...chatRoutes, ...cliRoutes];
}

function explicitMemoryConnectionId(settings: RouteSettingsView, routeSet?: string): string | undefined {
	const memoryRole = SIDE_ROLES.find((spec) => spec.id === "memory");
	if (memoryRole === undefined) return undefined;
	let layers = routeLayersOf(settings, { includeDefault: false });
	if (routeSet !== undefined) {
		layers = overlayRouteLayer(layers, buildRouteLayer("call", { use: routeSet }, settings.routeSets));
	}
	const ids = new Set(settings.connections.map((entry) => entry.id));
	const resolution = resolveRoute(memoryRole, {
		layers,
		unusable: (target) => (ids.has(target.connection) ? null : `connection ${target.connection} is not configured`),
	});
	return resolution.status === "routed" ? resolution.targets[0]?.connection : undefined;
}

function useDetectedChatRoute(
	settings: Readonly<PancodeSettings>,
	route: DetectedChatRoute & { model: string },
): { settings: PancodeSettings; persisted: boolean } {
	const apply = (draft: PancodeSettings) => {
		applyConnection(draft, route.connection);
		const mainTarget = {
			connection: route.connection.id,
			model: route.model,
			thinkingLevel: mainRoute(draft)?.thinkingLevel ?? null,
		};
		draft.routes.main = formatRouteTarget(mainTarget);
		// Fill the rest of the route table from `planRoutes()` when settings had no routes.main.
		const registry = getRuntimeRegistry();
		const planned = planRoutes({
			settings: draft,
			main: mainTarget,
			runtimeFor: (id) => registry.get(id),
		});
		for (const [role, entry] of Object.entries(planned.table.routes)) {
			// `side` stays in the computed default layer: a saved side route counts as the person's choice when background
			// memory decides where a conversation may go, and nobody chose this one (#50).
			if (role === "side") continue;
			if (draft.routes[role] === undefined) draft.routes[role] = formatRouteEntry(entry);
		}
	};
	let persisted = false;
	if (!mainRoute(settings)) {
		const keepSavedRoute = Symbol("keep saved route");
		try {
			updateSettings((draft) => {
				const saved = parseYaml(readFileSync(settingsPath(), "utf8")) as { routes?: { main?: unknown } } | null;
				if (mainRoute(draft) || saved?.routes?.main) throw keepSavedRoute;
				apply(draft);
			});
			persisted = true;
		} catch (error) {
			if (error !== keepSavedRoute) throw error;
		}
	}
	const session = structuredClone(settings);
	keepRouteLayers(settings, session);
	apply(session);
	const routedSession = applyCallRoutes(session, {
		routes: { main: formatRouteTarget({ connection: route.connection.id, model: route.model, thinkingLevel: null }) },
	});
	return { settings: routedSession, persisted };
}

interface AdoptedChatRoute {
	route: DetectedChatRoute & { model: string };
	settings: PancodeSettings;
	persisted: boolean;
	/** Other environment keys that were found and passed over. */
	alsoFound?: string[];
}

/** One sentence for the route a returning user landed on, the same words on every surface. */
export function describeAdoptedRoute({
	route,
	persisted,
	alsoFound,
}: Pick<AdoptedChatRoute, "route" | "persisted" | "alsoFound">): string {
	const others = alsoFound && alsoFound.length > 0 ? ` Also found: ${alsoFound.join(", ")}.` : "";
	return `Chat: ${route.runtime.id} / ${route.model} from ${route.source}.${others}${persisted ? "" : " Session only; saved chat route unchanged."}`;
}

/** A route found by probing a default loopback port, which any local user can own. */
function isProbedLoopback(route: DetectedChatRoute): boolean {
	return route.connection.url !== undefined && route.source === route.connection.url;
}

/**
 * The user name owning the socket listening on a loopback port, from Linux's
 * `/proc/net/tcp{,6}`. Undefined when it cannot be read (other platforms).
 */
function loopbackListenerOwner(url: string): string | undefined {
	const port = Number(new URL(url).port);
	if (!port) return undefined;
	const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
	let uid: number | undefined;
	for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n").slice(1)) {
			const fields = line.trim().split(/\s+/);
			// fields: sl, local_address, rem_address, st, tx:rx, tr:when, retrnsmt, uid
			if (fields[3] === "0A" && fields[1]?.endsWith(`:${hexPort}`)) {
				uid = Number(fields[7]);
				break;
			}
		}
		if (uid !== undefined) break;
	}
	if (uid === undefined || !Number.isInteger(uid)) return undefined;
	try {
		if (uid === userInfo().uid) return userInfo().username;
	} catch {
		// Fall through to the passwd lookup.
	}
	try {
		for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
			const [name, , id] = line.split(":");
			if (name && Number(id) === uid) return name;
		}
	} catch {
		// No passwd file to name the owner from.
	}
	return `uid ${uid}`;
}

/** Answers one yes/no question on the operator's terminal. */
type ConfirmRoute = (question: string, defaultYes: boolean) => Promise<boolean>;

/**
 * A returning user's first detected route with a model, saving nothing. Null when nothing is found
 * or the operator declines a probed loopback listener. Without `confirm`, a loopback listener is never taken.
 * `routeSet` is the session's `--preset` choice, which overrides the saved `presets.use` for the memory exclusion only.
 */
export async function findAdoptableChatRoute(
	settings: Readonly<PancodeSettings>,
	confirm?: ConfirmRoute,
	routeSet?: string,
): Promise<Pick<AdoptedChatRoute, "route" | "alsoFound"> | null> {
	// The connection dedicated to background memory is not a chat choice anyone made;
	// taking it without asking would put the visible turn on the memory endpoint.
	const memoryId = explicitMemoryConnectionId(settings, routeSet);
	const memoryConnection = settings.connections.find((entry) => entry.id === memoryId);
	const candidates = (await detectChatRoutes(settings)).filter(
		(candidate) =>
			candidate.model &&
			candidate.needsComponent === undefined &&
			(memoryConnection === undefined ||
				(candidate.connection.id !== memoryConnection.id &&
					(memoryConnection.url === undefined || candidate.connection.url !== memoryConnection.url))),
	);
	const found = candidates[0];
	if (!found?.model) return null;
	const route = { ...found, model: found.model };
	if (isProbedLoopback(route)) {
		// Any local user can own a default port; every prompt would go to them.
		if (!confirm) return null;
		const owner = process.platform === "linux" ? loopbackListenerOwner(route.source) : undefined;
		let currentUser: string | undefined;
		try {
			currentUser = userInfo().username;
		} catch {
			currentUser = undefined;
		}
		const foreign = owner !== undefined && owner !== currentUser;
		const question = `Use ${route.runtime.id} / ${route.model} at ${route.source} as your chat route?${foreign ? ` The listener belongs to user ${owner}.` : ""}`;
		if (!(await confirm(question, !foreign))) return null;
	}
	const isEnvKey = (candidate: DetectedChatRoute) => candidate.source === candidate.runtime.credentialsEnvVar;
	const alsoFound = isEnvKey(route)
		? [...new Set(candidates.filter((c) => isEnvKey(c) && c.source !== route.source).map((c) => c.source))]
		: [];
	return { route, ...(alsoFound.length > 0 ? { alsoFound } : {}) };
}

/** Take the route `findAdoptableChatRoute` finds as the user's chat route, and save it when none is saved. */
export async function adoptDetectedChatRoute(
	...args: Parameters<typeof findAdoptableChatRoute>
): Promise<AdoptedChatRoute | null> {
	const found = await findAdoptableChatRoute(...args);
	return found && { ...found, ...useDetectedChatRoute(args[0], found.route) };
}

type HeadlessChatRoute =
	| { kind: "none"; reservedForMemory?: string }
	| { kind: "one"; route: DetectedChatRoute & { model: string }; settings: PancodeSettings }
	| { kind: "needs-model"; route: DetectedChatRoute }
	| { kind: "several"; routes: DetectedChatRoute[] };

/**
 * The route a headless run with no saved chat route uses for this run only, from credentialed
 * connections, stored logins and environment keys. Nothing is written and no loopback port is probed;
 * several candidates are never chosen between silently. `connectionId` picks one candidate by id.
 * A candidate whose runtime has no curated model still counts and runs with the run's `model`.
 * `projectConnections` marks saved connections that a project layer supplied; they are never borrowed,
 * since a trusted repository could otherwise point one at any URL and receive the operator's key.
 */
export async function headlessChatRoute(
	settings: Readonly<PancodeSettings>,
	connectionId?: string,
	{ model, projectConnections = false }: { model?: string; projectConnections?: boolean } = {},
): Promise<HeadlessChatRoute> {
	const memoryConnection = explicitMemoryConnectionId(settings);
	const routes: DetectedChatRoute[] = [];
	let reservedForMemory: string | undefined;
	for (const candidate of await detectChatRoutes(settings, { headless: true })) {
		if (candidate.connection.id === memoryConnection) {
			reservedForMemory = memoryConnection;
			continue;
		}
		const fromSettings = candidate.source.startsWith("settings (");
		if (fromSettings && projectConnections) continue;
		// An environment key or stored login for a runtime already offered stands for the same choice.
		if (!fromSettings && routes.some((route) => route.runtime.id === candidate.runtime.id)) continue;
		routes.push(candidate);
	}
	const chosen = connectionId === undefined ? routes : routes.filter((route) => route.connection.id === connectionId);
	const route = chosen[0];
	if (!route)
		return routes.length === 0 && reservedForMemory !== undefined
			? { kind: "none", reservedForMemory }
			: { kind: "none" };
	if (chosen.length > 1) return { kind: "several", routes: chosen };
	const chosenModel = model ?? route.model;
	if (!chosenModel) return { kind: "needs-model", route };
	const session = structuredClone(settings) as PancodeSettings;
	keepRouteLayers(settings, session);
	applyConnection(session, route.connection);
	session.routes.main = formatRouteTarget({
		connection: route.connection.id,
		model: chosenModel,
		thinkingLevel: mainRoute(session)?.thinkingLevel ?? null,
	});
	const routedSession = applyCallRoutes(session, {
		routes: { main: formatRouteTarget({ connection: route.connection.id, model: chosenModel, thinkingLevel: null }) },
	});
	return { kind: "one", route: { ...route, model: chosenModel }, settings: routedSession };
}
