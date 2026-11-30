// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync, statSync } from "node:fs";
import { get } from "node:http";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { PancodeSettings } from "../core/config.js";
import { settingsPath, updateSettings } from "../core/config.js";
import type { DelegationAgentConfig } from "../core/defaults.js";
import { interopAgentKind } from "../core/interop-agents.js";
import { runCommandVector } from "../core/safe-exec.js";
import { isRecord } from "../core/type-guards.js";
import { explicitAgentHome, interopDisabled } from "../core/xdg.js";
import type { RuntimeComponentId } from "../domains/install/components.js";
import type { inspectRuntimeComponent } from "../domains/install/index.js";
import type { Candidate } from "../domains/install/setup-status.js";
import { connectionRequiresAuth, openAuthStorage, resolveAuthConnection } from "../domains/providers/auth/index.js";
import { detectClaudeLogin, resolveForeignHome } from "../domains/providers/claude-setup.js";
import { detectCopilotLogin } from "../domains/providers/copilot-setup.js";
import { isOrchestratorEligibleRuntime } from "../domains/providers/eligibility.js";
import { offeredAsChatModel } from "../domains/providers/index.js";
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
	setOrchestratorPointer,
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
	/** Enabled model ids already read from the provider or SDK during detection. */
	detectedModels?: ReadonlyArray<string>;
	/** Subscription tier inferred from non-secret vendor CLI metadata, when present. */
	detectedTier?: string;
}

export interface DetectedAcpPeer {
	kind: "acp-peer";
	peerId: "antigravity";
	source: string;
	binary: string;
	accountLabel?: string;
	acpEntry: DelegationAgentConfig;
}

export type OnboardingOfferedRoute =
	| (DetectedChatRoute & {
			kind: Candidate<ConnectionDescriptor>["source"];
			owner?: string;
	  })
	| DetectedAcpPeer;

/** A model list is a few kilobytes; a larger answer is not a model server's. */
const LOOPBACK_BODY_LIMIT = 1024 * 1024;

/**
 * Control, format (bidi, zero-width) and separator characters. A probed listener may belong to another
 * user, and its id is shown in the question that warns about exactly that, so an id holding one is not offered.
 */
const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * One loopback GET, parsed as JSON; a redirect, any other non-2xx reply, or a body over 1 MiB rejects.
 * node:http destroys a socket that is still connecting when the signal aborts.
 * fetch keeps it until undici's 10 s connect timeout, so on a host where a
 * closed loopback port never answers (WSL2) a cancelled configure sat for
 * 10 s after its last line before the process could exit.
 */
export function readLoopbackJson(url: string, signal: AbortSignal): Promise<unknown> {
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

/** Passive discovery only: one deadline, fixed loopback addresses, no redirects or credentials. */
async function localModels(readJson: typeof readLoopbackJson): Promise<Map<string, string>> {
	const models = new Map<string, string>();
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve();
		}, 400);
	});
	const urls = new Set(
		Object.keys(DEFAULT_PORTS).map((id) => `${defaultUrlFor(id)}${id === "ollama" ? "/api/tags" : "/v1/models"}`),
	);
	try {
		await Promise.race([
			deadline,
			Promise.all(
				[...urls].map(async (url) => {
					try {
						const body = (await readJson(url, controller.signal)) as {
							data?: { id?: string }[];
							models?: { name?: string }[];
						};
						// The first chat model: a server's list can start with an embedding model.
						const ids = url.endsWith("/api/tags")
							? (body.models ?? []).map((entry) => entry?.name)
							: (body.data ?? []).map((entry) => entry?.id);
						const model = ids.find(
							(id) => typeof id === "string" && id.trim() !== "" && !UNSHOWABLE.test(id) && offeredAsChatModel(id),
						);
						if (!controller.signal.aborted && typeof model === "string" && model.trim()) {
							models.set(new URL(url).origin, model);
						}
					} catch {
						// An absent, slow, or incompatible local server is not a route.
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

export async function detectChatRoutes(
	settings: Readonly<PancodeSettings>,
	readJson: typeof readLoopbackJson = readLoopbackJson,
	{
		headless = false,
		env,
		inspectComponent,
	}: {
		headless?: boolean;
		env?: NodeJS.ProcessEnv;
		inspectComponent?: typeof inspectRuntimeComponent;
	} = {},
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
	const copilot = runtimes.find((entry) => entry.id === "copilot-sdk");
	if (copilot && !settings.connections.some((connection) => connection.runtime === copilot.id)) {
		const login = await detectCopilotLogin(3_000, {
			...(env !== undefined ? { env } : {}),
			...(inspectComponent !== undefined ? { inspectComponent } : {}),
		});
		if (login) {
			const connection = buildDescriptor(copilot, deriveConnectionId(copilot.id, settings.connections), {
				model: login.model,
			});
			const source = login.componentInstalled
				? `copilot login (${login.account.login})`
				: login.account.login
					? `copilot CLI login (${login.account.login})`
					: "copilot CLI login";
			routes.push({
				source,
				runtime: copilot,
				connection,
				model: login.model,
				...(!login.componentInstalled ? { needsComponent: "copilot-sdk" as const } : {}),
				...(login.binary !== undefined ? { detectedBinary: login.binary } : {}),
				...(login.models !== undefined ? { detectedModels: login.models } : {}),
			});
		}
	}
	const served = await localModels(readJson);
	// One row per address: several runtimes share a default port, and a server answers as one of them.
	const byOrigin = new Map<string, RuntimeDescriptor[]>();
	for (const id of Object.keys(DEFAULT_PORTS)) {
		const runtime = runtimes.find((entry) => entry.id === id);
		const url = defaultUrlFor(id);
		if (!runtime || !served.has(url)) continue;
		byOrigin.set(url, [...(byOrigin.get(url) ?? []), runtime]);
	}
	for (const [url, sharing] of byOrigin) {
		const model = served.get(url);
		const runtime =
			sharing.length > 1 ? (sharing.find((entry) => entry.id === "openai-compat") ?? sharing[0]) : sharing[0];
		if (!runtime || !model) continue;
		const connection = buildDescriptor(runtime, deriveConnectionId(runtime.id, settings.connections), { url, model });
		routes.push({ source: url, runtime, connection, model });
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

const MAX_VENDOR_METADATA_BYTES = 1024 * 1024;

function nonEmptyRegularFile(filePath: string): boolean {
	try {
		const info = statSync(filePath);
		return info.isFile() && info.size > 0;
	} catch {
		return false;
	}
}

function readSmallJsonFile(filePath: string): unknown {
	try {
		const info = statSync(filePath);
		if (!info.isFile() || info.size === 0 || info.size > MAX_VENDOR_METADATA_BYTES) return null;
		return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
	} catch {
		return null;
	}
}

async function detectCodexCliLogin(env: NodeJS.ProcessEnv): Promise<{ binary: string; label?: string } | null> {
	if (interopDisabled(env)) return null;
	const binary = findExecutableOnPath("codex", { env });
	if (!binary) return null;
	const home = resolveForeignHome(env);
	const codexHome = explicitAgentHome("CODEX_HOME", env) ?? (home ? join(home, ".codex") : null);
	if (codexHome) {
		const raw = readSmallJsonFile(join(codexHome, "auth.json"));
		if (isRecord(raw)) {
			const tokens = raw.tokens;
			if (isRecord(tokens) && typeof tokens.access_token === "string" && tokens.access_token.trim().length > 0) {
				return { binary, label: "ChatGPT" };
			}
			if (typeof raw.OPENAI_API_KEY === "string" && raw.OPENAI_API_KEY.trim().length > 0) {
				return { binary, label: "API key" };
			}
		}
	}
	// When auth.json is absent, Codex may keep credentials in the OS keyring; check status without starting login.
	if (!explicitAgentHome("CODEX_HOME", env)) {
		try {
			const cwd = process.cwd();
			const statusEnv: Record<string, string> = {};
			if (home) statusEnv.HOME = home;
			if (env.USERPROFILE?.trim()) statusEnv.USERPROFILE = env.USERPROFILE;
			if (env.XDG_CONFIG_HOME?.trim()) statusEnv.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
			if (env.PATH) statusEnv.PATH = env.PATH;
			const status = await runCommandVector(binary, ["login", "status"], {
				cwd,
				workspaceRoot: cwd,
				timeoutMs: 1_500,
				maxOutputBytes: 4096,
				...(env !== process.env ? { baseEnv: statusEnv } : { env: statusEnv }),
			});
			if (!status.timedOut && status.exitCode === 0 && /\blogged in\b/iu.test(`${status.stdout}\n${status.stderr}`)) {
				return { binary };
			}
		} catch {
			// Status check unavailable: treat as not signed in.
		}
	}
	return null;
}

function readGoogleAccountsActive(filePath: string): string | undefined {
	const raw = readSmallJsonFile(filePath);
	if (!isRecord(raw)) return undefined;
	return typeof raw.active === "string" && raw.active.trim().length > 0 ? raw.active.trim() : undefined;
}

/**
 * Passive Antigravity (`agy`) login check. Never executes `agy`, because each launch unpacks ~1 GB.
 */
function detectAntigravityCliLogin(env: NodeJS.ProcessEnv): { binary: string; accountLabel?: string } | null {
	if (interopDisabled(env)) return null;
	const binary = findExecutableOnPath("agy", { env });
	if (!binary) return null;
	const home = resolveForeignHome(env);
	const agyHome = explicitAgentHome("ANTIGRAVITY_HOME", env) ?? (home ? join(home, ".gemini", "antigravity-cli") : null);
	if (!agyHome) return null;
	const geminiDir = dirname(agyHome);
	const account =
		readGoogleAccountsActive(join(agyHome, "google_accounts.json")) ??
		readGoogleAccountsActive(join(geminiDir, "google_accounts.json"));
	const markers = [
		join(agyHome, "oauth_creds.json"),
		join(geminiDir, "oauth_creds.json"),
		join(agyHome, "auth.json"),
		join(agyHome, "credentials.json"),
		join(agyHome, "state.vscdb"),
		join(agyHome, "user_settings.pb"),
	];
	if (!account && !markers.some(nonEmptyRegularFile)) return null;
	return { binary, ...(account ? { accountLabel: account } : {}) };
}

/**
 * Vendor CLI worker runtimes (`claude`, `codex`) and ACP peers (`agy`) detected from installed
 * binaries and existing logins. Never starts any login or OAuth flow.
 */
async function detectInstalledCliRuntimes(
	settings: Readonly<PancodeSettings>,
	env: NodeJS.ProcessEnv = process.env,
	inspectComponent?: typeof inspectRuntimeComponent,
): Promise<OnboardingOfferedRoute[]> {
	if (interopDisabled(env)) return [];
	const registry = getRuntimeRegistry();
	if (registry.list().length === 0) registerBuiltinRuntimes(registry);
	const offered: OnboardingOfferedRoute[] = [];

	const claudeSdk = registry.get("claude-sdk");
	if (claudeSdk && !settings.connections.some((connection) => connection.runtime === claudeSdk.id)) {
		const login = detectClaudeLogin(env, inspectComponent);
		if (login) {
			const support = buildProviderSupportEntry(claudeSdk);
			const model = support.modelHints.includes("claude-sonnet-5-5") ? "claude-sonnet-5-5" : "sonnet";
			const connection = buildDescriptor(claudeSdk, deriveConnectionId(claudeSdk.id, settings.connections), { model });
			offered.push({
				kind: "stored-login",
				source: login.label ? `claude CLI login (${login.label})` : "claude CLI login",
				runtime: claudeSdk,
				connection,
				model,
				...(!login.componentInstalled ? { needsComponent: "claude-sdk" as const } : {}),
				detectedBinary: login.binary,
				...(login.tier !== undefined ? { detectedTier: login.tier } : {}),
			});
		}
	}

	const codexCli = registry.get("codex-cli");
	if (codexCli && !settings.connections.some((connection) => connection.runtime === codexCli.id)) {
		const login = await detectCodexCliLogin(env);
		if (login) {
			const model = codexCli.knownModels?.[0] ?? "codex-cli-default";
			const connection = buildDescriptor(codexCli, deriveConnectionId(codexCli.id, settings.connections), { model });
			offered.push({
				kind: "stored-login",
				source: login.label ? `codex CLI login (${login.label})` : "codex CLI login",
				runtime: codexCli,
				connection,
				model,
				detectedBinary: login.binary,
			});
		}
	}

	const agyKind = interopAgentKind("antigravity");
	if (agyKind?.acp && !settings.integrations.externalAgents.entries.some((entry) => entry.id === "antigravity")) {
		const login = detectAntigravityCliLogin(env);
		if (login) {
			offered.push({
				kind: "acp-peer",
				peerId: "antigravity",
				source: login.accountLabel ? `agy CLI login (${login.accountLabel})` : "agy CLI login",
				binary: login.binary,
				...(login.accountLabel !== undefined ? { accountLabel: login.accountLabel } : {}),
				acpEntry: {
					id: "antigravity",
					command: agyKind.acp.command,
					args: [...agyKind.acp.args],
				},
			});
		}
	}

	return offered;
}

async function rankChatRoutes(
	settings: Readonly<PancodeSettings>,
	options: {
		headless?: boolean;
		readJson?: typeof readLoopbackJson;
		env?: NodeJS.ProcessEnv;
		inspectComponent?: typeof inspectRuntimeComponent;
	} = {},
): Promise<Array<DetectedChatRoute & { kind: Candidate<ConnectionDescriptor>["source"]; owner?: string }>> {
	const routes = await detectChatRoutes(settings, options.readJson, {
		headless: options.headless ?? false,
		...(options.env !== undefined ? { env: options.env } : {}),
		...(options.inspectComponent !== undefined ? { inspectComponent: options.inspectComponent } : {}),
	});
	const ranked = routes
		.map((route, order) => ({ route, order, source: candidateSource(route) }))
		.sort((a, b) => CANDIDATE_RANK[a.source] - CANDIDATE_RANK[b.source] || a.order - b.order);
	const seen = new Set<string>();
	const out: Array<DetectedChatRoute & { kind: Candidate<ConnectionDescriptor>["source"]; owner?: string }> = [];
	for (const { route, source } of ranked) {
		const endpoint = `${route.runtime.id}|${route.connection.url ?? ""}`;
		if (seen.has(endpoint)) continue;
		seen.add(endpoint);
		const owner =
			source === "local-server" && process.platform === "linux" ? loopbackListenerOwner(route.source) : undefined;
		out.push({
			...route,
			kind: source,
			...(owner ? { owner } : {}),
		});
	}
	return out;
}

/**
 * The routes a home could chat on, best first (a configured connection, then a stored login, an environment key,
 * a local server) with one entry per endpoint, so a provider reachable through both a stored login and an
 * environment key is offered once, through the stronger source. Detection itself is `detectChatRoutes`.
 */
export async function collectSetupCandidates(
	settings: Readonly<PancodeSettings>,
	options: { headless?: boolean; readJson?: typeof readLoopbackJson } = {},
): Promise<Candidate<ConnectionDescriptor>[]> {
	const ranked = await rankChatRoutes(settings, options);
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
 * before component install), installed `claude` and `codex` worker CLIs with existing logins, and
 * Antigravity (`agy`) as an ACP peer for delegation only.
 */
export async function collectOnboardingRoutes(
	settings: Readonly<PancodeSettings>,
	options: {
		headless?: boolean;
		readJson?: typeof readLoopbackJson;
		env?: NodeJS.ProcessEnv;
		inspectComponent?: typeof inspectRuntimeComponent;
	} = {},
): Promise<OnboardingOfferedRoute[]> {
	const chatRoutes = await rankChatRoutes(settings, options);
	if (options.headless) return chatRoutes;
	const cliRoutes = await detectInstalledCliRuntimes(settings, options.env, options.inspectComponent);
	return [...chatRoutes, ...cliRoutes];
}

export function useDetectedChatRoute(
	settings: Readonly<PancodeSettings>,
	route: DetectedChatRoute & { model: string },
): { settings: PancodeSettings; persisted: boolean } {
	const apply = (draft: PancodeSettings) => {
		applyConnection(draft, route.connection);
		setOrchestratorPointer(draft, route.connection, route.model);
	};
	let persisted = false;
	if (!settings.chat.connection) {
		const keepSavedRoute = Symbol("keep saved route");
		try {
			updateSettings((draft) => {
				// Normalization clears dangling connection ids; the raw choice still belongs to the user.
				const saved = parseYaml(readFileSync(settingsPath(), "utf8")) as { chat?: { connection?: unknown } } | null;
				if (draft.chat.connection || saved?.chat?.connection) throw keepSavedRoute;
				apply(draft);
			});
			persisted = true;
		} catch (error) {
			if (error !== keepSavedRoute) throw error;
		}
	}
	const session = structuredClone(settings);
	apply(session);
	return { settings: session, persisted };
}

export interface AdoptedChatRoute {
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
 * A returning user's first detected route with a model, taken as their chat route. Null when nothing is found
 * or the operator declines a probed loopback listener. Without `confirm`, a loopback listener is never taken.
 */
export async function adoptDetectedChatRoute(
	settings: Readonly<PancodeSettings>,
	confirm?: ConfirmRoute,
): Promise<AdoptedChatRoute | null> {
	// The connection dedicated to background memory is not a chat choice anyone made;
	// taking it without asking would put the visible turn on the memory endpoint.
	const memoryConnection = settings.connections.find((entry) => entry.id === settings.context.memory.connection);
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
	return { route, ...useDetectedChatRoute(settings, route), ...(alsoFound.length > 0 ? { alsoFound } : {}) };
}

export type HeadlessChatRoute =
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
	const memoryConnection = settings.context.memory.connection;
	const routes: DetectedChatRoute[] = [];
	let reservedForMemory: string | undefined;
	for (const candidate of await detectChatRoutes(settings, readLoopbackJson, { headless: true })) {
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
	applyConnection(session, route.connection);
	setOrchestratorPointer(session, route.connection, chosenModel);
	return { kind: "one", route: { ...route, model: chosenModel }, settings: session };
}
