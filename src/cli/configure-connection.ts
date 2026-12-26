// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Everything `pancode configure` knows about building one connection, with no
 * prompting in it.
 *
 * This was the middle of configure.ts. It moved out when the first-run wizard
 * became its own screen flow: both the wizard and the flag-driven path resolve
 * a URL, probe it, decide what the model list is, and write the same pointers,
 * and the alternative to a shared module was a circular import between the two
 * files that prompt.
 */
import { createConnection } from "node:net";
import chalk from "chalk";
import type { PancodeSettings } from "../core/config.js";
import { resolveFundingBinding } from "../core/funding-config.js";
import { mainRoute, routeOf } from "../core/route-layers.js";
import { shellJoin } from "../core/shell-quote.js";
import { connectionRequiresAuth, openAuthStorage, resolveAuthConnection } from "../domains/providers/auth/index.js";
import { getCatalogModelForRuntime } from "../domains/providers/catalog.js";
import { credentialsPresent } from "../domains/providers/credentials.js";
import { connectionFundingEvidence, FUNDING_SIGNAL_LABELS } from "../domains/providers/funding-evidence.js";
import {
	hasConfirmedLiveListing,
	isOrchestratorEligibleRuntime,
	listKnownModelsForRuntime,
	type ProviderSupportEntry,
	readConnectionModelSnapshot,
	recordProbedModelSnapshot,
	resolveRouteLimits,
	resolveRuntimeAuthConnection,
	runtimeListsModelsLive,
	selectConnectionModelInventory,
	unverifiedModelListNote,
} from "../domains/providers/index.js";
import { probeCapabilitiesForModel } from "../domains/providers/model-capabilities.js";
import { offeredAsChatModel, uniqueModels } from "../domains/providers/model-discovery.js";
import { createProfileKnowledgeBase } from "../domains/providers/profile-knowledge.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { runtimeNotRegistered } from "../domains/providers/runtime-not-registered.js";
import type { CapabilityFlags } from "../domains/providers/types/capability-flags.js";
import type { ConnectionDescriptor, CopilotContextTier } from "../domains/providers/types/connection-descriptor.js";
import type {
	ProbeContext,
	ProbeModelStatus,
	ProbeResult,
	RuntimeDescriptor,
} from "../domains/providers/types/runtime-descriptor.js";
import type { ConfigureCategory } from "./configure-layout.js";
import { type LiveModelInventory, validateModelChoice } from "./validate-model.js";

export const DEFAULT_PORTS: Readonly<Record<string, number>> = {
	llamacpp: 8080,
	"llamacpp-anthropic": 8080,
	"llamacpp-completion": 8080,
	"llamacpp-embed": 8080,
	"llamacpp-rerank": 8080,
	lmstudio: 1234,
	ollama: 11434,
	vllm: 8000,
	sglang: 30000,
	"anthropic-compat": 8000,
	"openai-compat": 8000,
	litellm: 4000,
};

function trimTrailing(url: string): string {
	return url.endsWith("/") && url.length > 1 ? url.slice(0, -1) : url;
}

/** A scheme as typed, right or not: `http//host`, `http:/host`, `http:host`, `http://http://host`. */
const TYPED_SCHEME = /^(https?|wss?)[:;/]+(?:(https?|wss?)(?::\/+|\/\/+))*/iu;

/** The end of one request's address. A connection takes the address before it and adds the rest per request. */
const REQUEST_PATH =
	/(?:\/chat\/completions|(?<=\/v1)\/(?:models|completions|responses|messages|embeddings)|\/api\/(?:chat|generate|tags))\/*$/iu;

/**
 * What is wrong with a URL as typed, or null when it can be probed. Without this
 * a typo reached the probe and read as a dead server, because `not a url` becomes
 * `http://not a url` and every later failure looks like the network's fault.
 * `new URL` accepts more than an address: it reads `http//host` as the host `http`
 * and `8080` as 0.0.31.144, so those are refused here with the likely right one.
 */
export function connectionUrlProblem(input: string): string | null {
	const trimmed = input.trim();
	if (trimmed.length === 0) return null;
	if (/\s/u.test(trimmed)) return `"${trimmed}" has a space in it; a URL looks like http://host:port`;
	const [typed = "", first = "", last = first] = TYPED_SCHEME.exec(trimmed) ?? [];
	const scheme = `${last.toLowerCase()}://`;
	if (typed !== "" && typed !== trimmed && typed.toLowerCase() !== scheme)
		return `"${trimmed}" is not a URL; try ${scheme}${trimmed.slice(typed.length)}`;
	const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed);
	if (!hasScheme && /^[a-z][a-z0-9+.-]*:\/?$/iu.test(trimmed)) return `"${trimmed}" has a scheme but no host`;
	let parsed: URL;
	try {
		parsed = new URL(hasScheme ? trimmed : `http://${trimmed}`);
	} catch {
		return `"${trimmed}" is not a URL; a URL looks like http://host:port`;
	}
	if (!/^(?:https?|wss?):$/u.test(parsed.protocol)) {
		return `${parsed.protocol.replace(/:$/u, "")} is not supported here; use http or https`;
	}
	if (parsed.hostname.length === 0) return `"${trimmed}" has no host; a URL looks like http://host:port`;
	if (/^[\d.]+$/u.test(parsed.hostname) && !trimmed.includes(parsed.hostname))
		return `"${trimmed}" is not a whole address; try ${/^\d+$/u.test(trimmed) ? `http://127.0.0.1:${trimmed}` : trimTrailing(parsed.href)}`;
	const address = trimmed.replace(/[?#].*$/u, "");
	const base = address.replace(REQUEST_PATH, "");
	if (base !== address) return `"${trimmed}" is the address of one request, not of the server; try ${base}`;
	return null;
}

export function normalizeUrl(input: string, runtimeId: string): string {
	const trimmed = input.trim();
	if (trimmed.length === 0) return defaultUrlFor(runtimeId);
	const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
	let withScheme = hasScheme ? trimmed : `http://${trimmed}`;
	if (runtimeId === "lmstudio") withScheme = withScheme.replace(/^ws:/u, "http:").replace(/^wss:/u, "https:");
	try {
		const parsed = new URL(withScheme);
		if (!hasScheme && !parsed.port && DEFAULT_PORTS[runtimeId]) {
			parsed.port = String(DEFAULT_PORTS[runtimeId]);
		}
		return trimTrailing(parsed.toString());
	} catch {
		return trimTrailing(withScheme);
	}
}

export function defaultUrlFor(runtimeId: string): string {
	const port = DEFAULT_PORTS[runtimeId];
	return port ? `http://127.0.0.1:${port}` : "http://127.0.0.1:8080";
}

/** The URL configure offers for a runtime, or undefined when the operator has to supply its URL. */
export function offeredUrlFor(runtime: Pick<RuntimeDescriptor, "id" | "requiredUrl">): string | undefined {
	return runtime.requiredUrl ? undefined : defaultUrlFor(runtime.id);
}

/** What configure says above a required URL prompt; empty for a runtime with a local default. */
export function requiredUrlGuidance(runtime: Pick<RuntimeDescriptor, "requiredUrl">): string[] {
	const required = runtime.requiredUrl;
	if (!required) return [];
	return [`Required. For example ${required.example}`, ...(required.detail ? [required.detail] : [])];
}

export function deriveConnectionId(runtimeId: string, existing: ReadonlyArray<ConnectionDescriptor>): string {
	const base = runtimeId;
	const taken = new Set(existing.map((e) => e.id));
	if (!taken.has(base)) return base;
	for (let i = 2; i < 1000; i++) {
		const candidate = `${base}-${i}`;
		if (!taken.has(candidate)) return candidate;
	}
	return `${base}-${Date.now()}`;
}

/**
 * The credentials-store entry a newly stored API key for `connectionId` is written to. A key ref the connection being
 * edited already owns is reused, so replacing its key overwrites the secret in place instead of orphaning it, even when
 * the ref carries an earlier name. A runtime-wide key or a ref another connection holds is never overwritten: the
 * connection then gets a fresh `connection:<id>` ref no other connection holds.
 */
export function connectionApiKeyRef(
	connectionId: string,
	connections: ReadonlyArray<ConnectionDescriptor>,
	runtime: Pick<RuntimeDescriptor, "id" | "oauthProviderId">,
	existing: ConnectionDescriptor | undefined,
): string {
	const taken = new Set(
		connections.filter((connection) => connection.id !== connectionId).map((connection) => connection.auth?.apiKeyRef),
	);
	const owned = existing?.auth?.apiKeyRef;
	if (owned && owned !== runtime.id && owned !== runtime.oauthProviderId && !taken.has(owned)) return owned;
	const base = `connection:${connectionId}`;
	let ref = base;
	for (let suffix = 2; taken.has(ref); suffix += 1) ref = `${base}-${suffix}`;
	return ref;
}

async function buildProbeContext(
	runtime?: RuntimeDescriptor,
	connection?: ConnectionDescriptor,
): Promise<ProbeContext> {
	const probeCtx: ProbeContext = {
		credentialsPresent: credentialsPresent(),
		httpTimeoutMs: 5000,
	};
	if (!runtime || !connection) return probeCtx;
	const auth = openAuthStorage();
	const authConnection = resolveAuthConnection(connection, runtime);
	// The runtime probes read the environment for any name listed in credentialsPresent; a refused connection gets none.
	if (auth.statusForConnection(authConnection, { includeFallback: false }).refused) {
		probeCtx.credentialsPresent = new Set();
		probeCtx.credentialRefused = true;
		return probeCtx;
	}
	if (!connectionRequiresAuth(connection, runtime)) return probeCtx;
	try {
		const resolution = await auth.resolveForConnection(authConnection, {
			includeFallback: false,
		});
		if (resolution.apiKey) probeCtx.authToken = resolution.apiKey;
	} catch {
		// Let the runtime's probe report its own missing-auth diagnostic.
	}
	return probeCtx;
}

function runtimeKnownModelsFor(runtimeId: string): ReadonlyArray<string> {
	return listKnownModelsForRuntime(runtimeId);
}

/**
 * Check the resolved model against the catalog where there is one and against
 * the connection's own list where there is not. A runtime with no catalog used to
 * pass any string here while the same command had a live list that ruled it
 * out, so the connection saved as `ok` and failed on its first
 * turn. Without a catalog or any model list there is nothing to check against,
 * and the note says so rather than implying the id was verified; a list that
 * is not the live answer gets the caller's fallback note instead.
 */
export function validateResolvedModel(
	runtime: RuntimeDescriptor,
	connection: Pick<ConnectionDescriptor, "id" | "url">,
	modelId: string | undefined,
	force: boolean,
	inventory: WireModelInventory,
): boolean {
	if (!modelId) return true;
	const knownModels = runtimeKnownModelsFor(runtime.id);
	const live = inventory.source === "probe" ? liveInventoryFor(connection, inventory) : undefined;
	const validation = validateModelChoice({ runtimeId: runtime.id, modelId, knownModels, live, force });
	if (!validation.ok) {
		process.stderr.write(`error: ${validation.reason}\n`);
		return false;
	}
	if (validation.warning) process.stderr.write(`warning: ${validation.warning}\n`);
	if (knownModels.length === 0 && inventory.models.length === 0 && runtime.kind === "http") {
		process.stderr.write(
			`warning: could not verify model '${modelId}': ${connection.url ?? `connection '${connection.id}'`} returned no model list\n`,
		);
	}
	return true;
}

/** The same check without the stderr diagnostics, for a screen that owns its own rail. */
export function modelChoiceRefusal(
	runtime: RuntimeDescriptor,
	connection: { id: string; url?: string | undefined },
	modelId: string,
	inventory: WireModelInventory,
): string | null {
	const live = inventory.source === "probe" ? liveInventoryFor(connection, inventory) : undefined;
	const validation = validateModelChoice({
		runtimeId: runtime.id,
		modelId,
		knownModels: runtimeKnownModelsFor(runtime.id),
		live,
		force: false,
	});
	return validation.ok ? null : validation.reason;
}

export function validateContextWindowOverride(
	runtime: RuntimeDescriptor,
	connection: ConnectionDescriptor,
	modelId: string | undefined,
	contextWindow: number | undefined,
	force: boolean,
): boolean {
	if (contextWindow === undefined || !modelId) return true;
	const catalogMax = getCatalogModelForRuntime(runtime.id, modelId, connection)?.contextWindow ?? 0;
	if (!(catalogMax > 0) || contextWindow <= catalogMax) return true;
	const message = `--context-window ${contextWindow} exceeds catalog max ${catalogMax} for model '${modelId}'`;
	if (!force) {
		process.stderr.write(`error: ${message}. Use --force to override.\n`);
		return false;
	}
	process.stderr.write(`warning: ${message}\n`);
	return true;
}

async function loopbackConnectionFailure(connection: ConnectionDescriptor): Promise<ProbeResult | null> {
	if (!connection.url) return null;
	let url: URL;
	try {
		url = new URL(connection.url);
	} catch {
		// The runtime still owns validation of its address.
		return null;
	}
	if (!/^https?:$/.test(url.protocol)) return null;
	const host = url.hostname;
	if (!/^127(?:\.\d{1,3}){3}$/.test(host) && host !== "[::1]") return null;
	const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
	const started = performance.now();
	// An absent local listener can silently drop SYNs on WSL rather than refuse them. Bound the
	// TCP check before the runtime repeats HTTP discovery; a listener still gets its full checks.
	return new Promise((resolve) => {
		const socket = createConnection({ host: host === "[::1]" ? "::1" : host, port });
		const finish = (error: string | null) => {
			socket.destroy();
			resolve(
				error
					? {
							ok: false,
							failureKind: "missing",
							latencyMs: Math.round(performance.now() - started),
							error,
						}
					: null,
			);
		};
		socket.setTimeout(750, () =>
			finish(`Connection timed out at ${host}:${port}. Start the server or check its address.`),
		);
		socket.once("connect", () => finish(null));
		socket.once("error", (error: NodeJS.ErrnoException) =>
			finish(
				error.code === "ECONNREFUSED"
					? `Connection refused at ${host}:${port}. Start the server or check its address.`
					: null,
			),
		);
	});
}

export async function runtimeProbe(
	runtime: RuntimeDescriptor,
	connection: ConnectionDescriptor,
	authToken?: string,
	options: Pick<ProbeContext, "fresh"> = {},
): Promise<ProbeResult | null> {
	if (typeof runtime.probe !== "function") return null;
	const refused = await loopbackConnectionFailure(connection);
	if (refused) return refused;
	try {
		const context = { ...(await buildProbeContext(runtime, connection)), ...options };
		return await runtime.probe(connection, authToken === undefined ? context : { ...context, authToken });
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

async function runtimeProbeModels(
	runtime: RuntimeDescriptor,
	connection: ConnectionDescriptor,
	authToken?: string,
): Promise<string[]> {
	if (typeof runtime.probeModels !== "function") return [];
	if (await loopbackConnectionFailure(connection)) return [];
	try {
		const context = await buildProbeContext(runtime, connection);
		return await runtime.probeModels(connection, authToken === undefined ? context : { ...context, authToken });
	} catch {
		return [];
	}
}

export function applyConnection(settings: PancodeSettings, descriptor: ConnectionDescriptor): void {
	const idx = settings.connections.findIndex((e) => e.id === descriptor.id);
	const previous = settings.connections[idx];
	if (previous) {
		settings.connections[idx] = {
			...descriptor,
			...(descriptor.funding === undefined && previous.funding !== undefined ? { funding: previous.funding } : {}),
		};
	} else settings.connections.push(descriptor);
}

export function assertOrchestratorReplacementEligible(
	settings: PancodeSettings,
	descriptor: ConnectionDescriptor,
): void {
	const mainConn = mainRoute(settings)?.connection;
	const memConn = routeOf(settings, "memory").targets[0]?.connection;
	if (mainConn !== descriptor.id && memConn !== descriptor.id) return;
	const role = mainConn === descriptor.id ? "orchestrator" : "background";
	const runtime = getRuntimeRegistry().get(descriptor.runtime);
	if (!runtime) {
		throw new Error(
			`cannot update ${role} connection '${descriptor.id}' because ${runtimeNotRegistered(descriptor.runtime)}`,
		);
	}
	if (!isOrchestratorEligibleRuntime(runtime)) {
		throw new Error(`cannot update ${role} connection '${descriptor.id}' to non-HTTP/native runtime '${runtime.id}'`);
	}
}

/**
 * Whether main will run a connection that probed successfully with its window
 * unknown, as resolution will read it. Callers say so when the connection is
 * written, while the operator can still set the number. A runtime main cannot
 * use never compacts in PanCode, so nothing is said about it.
 */
export function contextWindowUndiscovered(descriptor: ConnectionDescriptor, probe: ProbeResult | null): boolean {
	const runtime = getRuntimeRegistry().get(descriptor.runtime);
	if (!probe?.ok || !runtime || !isOrchestratorEligibleRuntime(runtime)) return false;
	const status = {
		connection: descriptor,
		probeCapabilities: probe.discoveredCapabilities ?? null,
		probeModelCapabilities: probe.modelCapabilities ?? null,
		probeModelId: probe.capabilityModelId ?? null,
		discoveredModelStates: probe.modelStates ?? null,
	};
	const modelId = descriptor.defaultModel ?? "";
	return (
		resolveRouteLimits(descriptor, status, runtime, modelId, createProfileKnowledgeBase()).limits.contextWindow === 0
	);
}

export function warnUndiscoveredContextWindow(descriptor: ConnectionDescriptor, probe: ProbeResult | null): void {
	if (!contextWindowUndiscovered(descriptor, probe)) return;
	process.stdout.write(
		"  warning: the connection reported no context window, so PanCode compacts at its token budget instead. Set one with --context-window.\n",
	);
}

/** Whether the chosen model is one PanCode will send a thinking level to. */
export function modelSupportsThinking(
	runtime: RuntimeDescriptor,
	descriptor: ConnectionDescriptor,
	probe: ProbeResult | null,
): boolean {
	const discovered = probe
		? probeCapabilitiesForModel(
				{
					connection: descriptor,
					probeCapabilities: probe.discoveredCapabilities ?? null,
					probeModelCapabilities: probe.modelCapabilities ?? null,
					probeModelId: probe.capabilityModelId ?? null,
				},
				descriptor.defaultModel,
			)
		: null;
	if (typeof discovered?.reasoning === "boolean") return discovered.reasoning;
	if (typeof descriptor.capabilities?.reasoning === "boolean") return descriptor.capabilities.reasoning;
	return runtime.defaultCapabilities.reasoning === true;
}

/**
 * What the probe read, as opposed to whether it connected.
 *
 * A health check can pass while every enrichment read behind it returns
 * nothing, and reporting that as `probe ok` makes it indistinguishable from a
 * full read. That is how a connection gets blessed at configure time and then
 * fails on the first turn. Naming the gap is the difference between a user who
 * knows to look now and one who finds out from a raw 404 later.
 */
export function probeReadings(probe: ProbeResult): string[] {
	const readings: string[] = [];
	if (probe.models && probe.models.length > 0)
		readings.push(`${probe.models.length} ${probe.models.length === 1 ? "model" : "models"}`);
	if (probe.serverVersion) readings.push(probe.serverVersion);
	if (probe.discoveredCapabilities && Object.keys(probe.discoveredCapabilities).length > 0) {
		readings.push("capabilities");
	}
	return readings;
}

/** Only some runtimes flag a refused credential; the rest report the bare status of the shared HTTP probe. */
export const REFUSED_CREDENTIAL = /\bHTTP (?:401|403)\b/u;

export function refusedCredential(probe: ProbeResult): boolean {
	return probe.authFailed === true || REFUSED_CREDENTIAL.test(probe.error ?? "");
}

/** The step that fits why a probe failed. The command it names runs as printed. */
function probeFix(descriptor: ConnectionDescriptor, probe: ProbeResult): string {
	const { id, url, defaultModel } = descriptor;
	const configure = (...flags: string[]): string =>
		shellJoin([
			"pancode",
			"configure",
			"--id",
			id,
			"--runtime",
			descriptor.runtime,
			...(url ? ["--url", url] : []),
			...flags,
		]);
	const recheck = "then run: pancode connections --probe";
	if (refusedCredential(probe)) {
		const variable = descriptor.auth?.apiKeyEnvVar;
		if (variable)
			return process.env[variable]
				? `the server refused the key in ${variable}; put the right one there, ${recheck}`
				: `the server wants a key and ${variable} is not set here; export it, ${recheck}`;
		const runtime = getRuntimeRegistry().get(descriptor.runtime);
		if (runtime && connectionRequiresAuth(descriptor, runtime))
			return `the server refused the credential; enter the right one with: ${shellJoin(["pancode", "auth", "login", id])}`;
		// With no key slot on the connection, a key stored by `auth login` would never be sent.
		return `the server wants a key; export it as SERVER_API_KEY, then run: ${configure("--api-key-env", "SERVER_API_KEY")}`;
	}
	if (!url) return `fix that, ${recheck}`;
	if (isUntrustedCertificate(probe.error))
		return `the server answered, but its certificate is not trusted here; point NODE_EXTRA_CA_CERTS at its CA, ${recheck}`;
	if (/\bHTTP 404\b/u.test(probe.error ?? "") && defaultModel)
		return `the server runs but has no model list at this address; see if the model answers there: ${configure("--model", defaultModel, "--verify")}`;
	if (/\bHTTP \d{3}\b/u.test(probe.error ?? ""))
		return `the server runs but failed this request; see its log, ${recheck}`;
	return `start the server or correct the address, then run: ${configure()}`;
}

/** The probe result as the lines a user reads, cause and next step included. */
export function probeLines(descriptor: ConnectionDescriptor, probe: ProbeResult): string[] {
	const latency = probe.latencyMs !== undefined ? ` (${probe.latencyMs}ms)` : "";
	if (!probe.ok) {
		if (descriptor.runtime === "copilot-sdk") {
			const next =
				probe.failureKind === "missing"
					? "install the Copilot SDK component with `pancode programs install copilot-sdk`, then re-run `pancode connections --probe`"
					: probe.failureKind === "authentication"
						? "sign in with `copilot login` or `gh auth login`; PanCode never signs in to Copilot itself. A login kept only in the system keychain is closed to headless runs; `pancode doctor` in a terminal shows which login the runtime sees"
						: "check that `copilot login` succeeded and the account has Copilot models enabled, then re-run `pancode connections --probe`";
			return [`probe failed${latency}: ${probe.error ?? "unknown"}`, `  ${next}`];
		}
		const where = descriptor.url ? ` ${descriptor.url}` : "";
		return [`probe failed${latency}:${where} ${probe.error ?? "unknown"}`, `  ${probeFix(descriptor, probe)}`];
	}
	const readings = probeReadings(probe);
	if (readings.length > 0) return [`probe ok${latency} ${readings.join(", ")}`];
	return [
		`probe reachable${latency}, but the connection answered no model list and no version`,
		"  PanCode cannot verify the model id or the context window from here and will send both as written.",
		"  re-read them once the server serves them with: pancode connections --probe",
	];
}

interface DescriptorParts {
	url?: string;
	model?: string;
	apiKeyEnv?: string;
	apiKeyRef?: string;
	oauthProfile?: string;
	modelRouter?: boolean;
	lifecycle?: ConnectionDescriptor["lifecycle"];
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	lmstudio?: ConnectionDescriptor["lmstudio"];
	litellm?: ConnectionDescriptor["litellm"];
	ollama?: ConnectionDescriptor["ollama"];
}

export function buildDescriptor(runtime: RuntimeDescriptor, id: string, parts: DescriptorParts): ConnectionDescriptor {
	const descriptor: ConnectionDescriptor = { id, runtime: runtime.id };
	if (parts.url) descriptor.url = parts.url;
	if (parts.model) descriptor.defaultModel = parts.model;
	const auth: NonNullable<ConnectionDescriptor["auth"]> = {};
	if (parts.apiKeyEnv) auth.apiKeyEnvVar = parts.apiKeyEnv;
	if (parts.apiKeyRef) auth.apiKeyRef = parts.apiKeyRef;
	if (parts.oauthProfile) auth.oauthProfile = parts.oauthProfile;
	if (Object.keys(auth).length > 0) descriptor.auth = auth;
	if (parts.modelRouter) descriptor.modelRouter = true;
	if (parts.lifecycle) descriptor.lifecycle = parts.lifecycle;
	const caps: NonNullable<ConnectionDescriptor["capabilities"]> = {};
	if (parts.contextWindow !== undefined) caps.contextWindow = parts.contextWindow;
	if (parts.maxTokens !== undefined) caps.maxTokens = parts.maxTokens;
	if (parts.reasoning !== undefined) caps.reasoning = parts.reasoning;
	if (Object.keys(caps).length > 0) descriptor.capabilities = caps;
	if (parts.lmstudio) descriptor.lmstudio = parts.lmstudio;
	if (parts.litellm) descriptor.litellm = parts.litellm;
	if (parts.ollama) descriptor.ollama = parts.ollama;
	return descriptor;
}

/**
 * Why `--context-tier` cannot apply to a runtime, or null when it can. The tier is a Copilot SDK session option,
 * so only a copilot-sdk connection takes it.
 */
export function contextTierProblem(
	runtime: RuntimeDescriptor | null,
	tier: CopilotContextTier | undefined,
): string | null {
	if (tier === undefined || runtime?.id === "copilot-sdk") return null;
	return runtime === null
		? "--context-tier applies only to copilot-sdk connections; pass --runtime copilot-sdk"
		: `--context-tier applies only to copilot-sdk connections, not runtime ${runtime.id}`;
}

/**
 * Sets a `--context-tier` choice on a descriptor built over an existing connection. `long_context` removes an
 * explicit `default` opt-out, since an absent tier defaults to `long_context`.
 */
export function applyContextTier(descriptor: ConnectionDescriptor, tier: CopilotContextTier | undefined): void {
	if (tier === "default") descriptor.contextTier = tier;
	else if (tier === "long_context") delete descriptor.contextTier;
}

export function describeAuthStatus(runtime: RuntimeDescriptor, connection?: ConnectionDescriptor): string {
	const status = openAuthStorage().statusForConnection(
		connection ? resolveAuthConnection(connection, runtime) : resolveRuntimeAuthConnection(runtime),
		{ includeFallback: false },
	);
	// This describes a credential, not a network state. It is printed before the
	// wizard has asked for a URL, so `not connected` read as a connection that
	// had already been tried and failed.
	if (!status.available) return "none stored";
	if (status.source === "environment") return `environment${status.detail ? ` (${status.detail})` : ""}`;
	if (status.source === "stored-api-key") return "stored api key";
	if (status.source === "stored-oauth") return "stored oauth";
	return status.source;
}

export function describeConnectionFunding(
	connection: ConnectionDescriptor,
	definitions: PancodeSettings["funding"],
): string {
	const observation =
		connection.funding !== undefined && definitions[connection.funding.pool]?.scheme === "detected"
			? connectionFundingEvidence(connection).observation
			: undefined;
	const resolved = resolveFundingBinding(definitions, connection.funding, observation);
	if (resolved.status === "unknown") {
		if (resolved.reason === "unbound") return "unknown (not bound)";
		return `unknown (${resolved.reason.replaceAll("-", " ")}; ${connection.funding?.pool ?? "not bound"})`;
	}
	const { fee, grant, local, nativeUnit, payer } = resolved.pool;
	const grantAmount = nativeUnit === undefined ? undefined : grant?.amount;
	return [
		`${resolved.status}: ${resolved.poolId}`,
		...(resolved.status === "detected"
			? [`${FUNDING_SIGNAL_LABELS[resolved.detection.signal]}, checked ${resolved.detection.verifiedAt}`]
			: []),
		...(payer === undefined ? [] : [`payer ${payer}`]),
		...(fee === undefined ? [] : [`${fee.amount} ${fee.currency} / ${fee.period}`]),
		...(grant === undefined
			? []
			: [`grant${grantAmount === undefined ? "" : ` ${grantAmount} ${nativeUnit}`} expires ${grant.expiresAt}`]),
		...(local?.activeWatts === undefined ? [] : [`${local.activeWatts} W active`]),
		...(local?.idleWatts === undefined ? [] : [`${local.idleWatts} W idle`]),
		...(local?.tariff === undefined ? [] : [`${local.tariff.ratePerKwh} ${local.tariff.currency} / kWh`]),
	].join(" · ");
}

/**
 * The model ids a connection can be configured with, and where they came from.
 * `probe` is the only source that says anything about the server in front of
 * us right now; `catalog` is static provider knowledge, and `existing` is the
 * list a previous configure recorded, which the server may no longer match.
 */
export interface WireModelInventory {
	models: string[];
	source: "catalog" | "probe" | "cache" | "existing" | "none";
	/** True only when `models` came from a confirmed live (`probe`) or fresh `cache` listing (#66). */
	confirmed?: boolean;
	labels?: Readonly<Record<string, string>>;
	/** Why a runtime that lists its models live gave no live list: the probe's redacted diagnostic. */
	probeError?: string;
	/** Per-model load state when the probe reported it. */
	modelStates?: Readonly<Record<string, ProbeModelStatus>> | undefined;
	/** Per-model capabilities when the probe reported them, so pickers can leave out embedding models. */
	modelCapabilities?: Readonly<Record<string, Partial<CapabilityFlags>>> | undefined;
}

/** The inventory ids a chat-model picker offers: no embedding or rerank models. */
export function chatPickerModels(inventory: Pick<WireModelInventory, "models" | "modelCapabilities">): string[] {
	return inventory.models.filter((model) => offeredAsChatModel(model, inventory.modelCapabilities?.[model]));
}

/**
 * Every id the runtime would resolve. LM Studio lists a loaded model under its
 * instance id and keeps the model key only in the state map, and the request
 * path accepts either, so both count as advertised.
 */
function advertisedModelIds(inventory: Pick<WireModelInventory, "models" | "modelStates">): string[] {
	const ids = [...inventory.models];
	for (const id of Object.keys(inventory.modelStates ?? {})) if (!ids.includes(id)) ids.push(id);
	return ids;
}

function residentModelIds(modelStates: WireModelInventory["modelStates"]): string[] {
	return Object.entries(modelStates ?? {})
		.filter(([, status]) => status.state === "loaded" || status.state === "loading")
		.map(([id]) => id);
}

function liveInventoryFor(
	connection: { id: string; url?: string | undefined },
	inventory: WireModelInventory,
): LiveModelInventory {
	return {
		connectionId: connection.id,
		url: connection.url,
		models: advertisedModelIds(inventory),
		resident: residentModelIds(inventory.modelStates),
	};
}

const MAX_LISTING_MODELS = 4_096;
const MAX_LISTING_MODEL_ID_CHARS = 1_024;

/** Mirror `connection-model-cache.ts` normalization for legacy `probeModels` results (#66). */
function normalizeListingModels(models: ReadonlyArray<string>): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of models) {
		const model = raw.trim();
		if (model.length === 0 || model.length > MAX_LISTING_MODEL_ID_CHARS || seen.has(model)) continue;
		seen.add(model);
		out.push(model);
		if (out.length >= MAX_LISTING_MODELS) break;
	}
	return out;
}

export async function resolveSupportedWireModels(
	runtime: RuntimeDescriptor,
	connection: ConnectionDescriptor,
	existing?: ConnectionDescriptor,
	authToken?: string,
): Promise<WireModelInventory> {
	let probeError: string | undefined;
	let probeModels: ReadonlyArray<string> | null = null;
	let sdkCachedModels: ReadonlyArray<string> | null = null;
	let probe: ProbeResult | null = null;
	const listsLive = runtimeListsModelsLive(runtime);
	// A runtime that can list its models live is asked first, and its answer
	// replaces the static catalog (including a verified empty `[]`; #66).
	if (listsLive) {
		// The full probe carries load state alongside the ids; a runtime that
		// lists models only through probeModels still gets its ids checked.
		// The model is refused or saved on this answer, so a runtime that keeps
		// a cached listing is asked live.
		probe = await runtimeProbe(runtime, connection, authToken, { fresh: true });
		const sdkCached =
			probe?.ok && probe.modelsSource === "cache" && probe.models !== undefined ? uniqueModels(probe.models) : null;
		if (hasConfirmedLiveListing(probe) && probe?.models !== undefined) {
			recordProbedModelSnapshot(connection, runtime, probe);
			probeModels = probe.models;
		} else if (sdkCached !== null && sdkCached.length > 0) {
			// SDK-cached answers never write or renew a live probe snapshot (#66).
			sdkCachedModels = sdkCached;
		} else {
			probeError = probe?.error ?? (probe?.ok ? "the provider listed no models" : undefined);
			// Never retry an explicit listing outcome (`probe`, `cache`, or `none`) via `probeModels` (#66).
			const canFallbackToProbeModels =
				probe === null || (probe.ok && probe.modelsSource === undefined && probe.models === undefined);
			if (canFallbackToProbeModels) {
				const discovered = await runtimeProbeModels(runtime, connection, authToken);
				const legacyProbe: ProbeResult = { ok: true, models: discovered };
				// Validate and record legacy `probeModels` only through the cache's confirmed-listing gate (#66).
				if (hasConfirmedLiveListing(legacyProbe)) {
					recordProbedModelSnapshot(connection, runtime, legacyProbe);
					probeModels = normalizeListingModels(discovered);
				}
			}
		}
	}
	// Only runtimes that list models live can have a valid cached listing; carry snapshot presence (even `[]`; #66).
	const diskCache =
		listsLive && probeModels === null && sdkCachedModels === null ? readConnectionModelSnapshot(connection) : null;
	const cachedModels = sdkCachedModels ?? (diskCache !== null ? diskCache.models : null);
	// Share the providers domain's source choice; never persist configured hints as probe snapshots (#66).
	const selected = selectConnectionModelInventory({
		runtimeId: runtime.id,
		runtime,
		connection: existing ?? null,
		probeModels,
		cachedModels,
	});
	// Keep configured defaults/wireModels as an unconfirmed `"existing"` inventory so setup pickers offer them,
	// while callers refuse explicit model overrides only against `confirmed: true` listings (#66).
	const source: WireModelInventory["source"] =
		selected.source === "configured" ? "existing" : selected.source === "subscription" ? "catalog" : selected.source;
	const isLive = selected.source === "probe";
	const labels = isLive
		? probe?.modelLabels
		: selected.source === "cache"
			? sdkCachedModels !== null
				? probe?.modelLabels
				: diskCache?.modelLabels
			: undefined;
	const modelCapabilities = isLive
		? probe?.modelCapabilities
		: selected.source === "cache"
			? sdkCachedModels !== null
				? probe?.modelCapabilities
				: runtime.listsModelCapabilities
					? diskCache?.modelCapabilities
					: undefined
			: undefined;
	return {
		models: selected.models,
		source,
		confirmed: selected.confirmed,
		...(isLive && probe?.modelStates ? { modelStates: probe.modelStates } : {}),
		...(labels ? { labels } : {}),
		...(modelCapabilities ? { modelCapabilities } : {}),
		...(!isLive && probeError ? { probeError } : {}),
	};
}

/**
 * What the configure surfaces print beside a model list that is not the
 * provider's live answer, in the same words `models` and the picker use. Null
 * when the list is live or empty.
 */
export function inventoryNote(runtime: RuntimeDescriptor, inventory: WireModelInventory): string | null {
	if (inventory.source === "probe" || inventory.source === "none") return null;
	const origin =
		inventory.source === "cache" ? "cache" : inventory.source === "catalog" ? "catalog" : ("configured" as const);
	return unverifiedModelListNote(origin, {
		runtimeId: runtime.id,
		listsLive: runtimeListsModelsLive(runtime),
		reason: inventory.probeError,
	});
}

/**
 * The model to preselect from an inventory, or undefined when nothing in it is
 * worth recommending. A curated default wins only when present in the active
 * selectable inventory; an absent curated ID is never preselected (#66). A
 * list's head is taken only where list order means something, and a provider's
 * catalog order does not: Gemini's first entry is whatever sorts first.
 */
export function preferredModelFor(
	inventory: Pick<WireModelInventory, "models" | "source" | "modelCapabilities">,
	support: Pick<ProviderSupportEntry, "defaultModel" | "modelSource">,
): string | undefined {
	const models = chatPickerModels(inventory);
	if (models.length === 0) return undefined;
	const curated = support.defaultModel;
	if (curated !== undefined && models.includes(curated)) return curated;
	return support.modelSource === "catalog" ? undefined : models[0];
}

/** Why a connection offered no model list, in the words the screen shows. */
/**
 * What an operator can do about a transport failure, in place of the socket code a probe reports. A bare host is
 * read as http, so a port that speaks only TLS looks exactly like the reset below.
 */
export function plainConnectionProblem(error: string): string {
	if (/ECONNRESET|socket hang up|other side closed/iu.test(error))
		return `the connection closed with no answer (${error}). A port that speaks only https does this, so type the https:// address if this server has one`;
	if (/ENOTFOUND|EAI_AGAIN/u.test(error)) return `that host name does not resolve (${error})`;
	if (/ECONNREFUSED/u.test(error)) return `nothing is listening there (${error}). Start the server or check its address`;
	return error;
}

const UNTRUSTED_CERTIFICATE = /self.signed|certificate|\bCERT_|UNABLE_TO_VERIFY/iu;

/** True when an https failure says the server answered with a certificate PanCode's TLS does not trust. */
export function isUntrustedCertificate(error: string | undefined): boolean {
	return error !== undefined && UNTRUSTED_CERTIFICATE.test(error);
}

export function inventoryGap(
	runtime: RuntimeDescriptor,
	connection: { url?: string | undefined },
	probeError?: string | undefined,
): string {
	if (!runtimeListsModelsLive(runtime))
		return `${runtime.id} does not list its models; type the id the provider documents`;
	const where = connection.url ?? runtime.id;
	return probeError
		? `No model list from ${where}: ${plainConnectionProblem(probeError)}`
		: `${where} answered with no model list`;
}

export const LOCAL_APP_RUNTIME_IDS: ReadonlySet<string> = new Set(["ollama", "lmstudio"]);

// Generic protocol-compatible runtimes. They are classified local-http (they
// carry a probe and no cloud catalog entry), but a hosted endpoint such as
// Inception/Mercury is exactly an OpenAI-compatible cloud API, so the wizard
// also surfaces them under the Cloud API path.
export const PROTOCOL_COMPAT_RUNTIME_IDS: ReadonlySet<string> = new Set(["openai-compat", "anthropic-compat"]);

export function runtimesForCategory(
	entries: ReadonlyArray<ProviderSupportEntry>,
	category: ConfigureCategory,
): ProviderSupportEntry[] {
	switch (category) {
		case "local-app":
			return entries.filter((entry) => LOCAL_APP_RUNTIME_IDS.has(entry.runtimeId));
		case "local-server":
			return entries.filter((entry) => entry.group === "local-http" && !LOCAL_APP_RUNTIME_IDS.has(entry.runtimeId));
		case "subscription":
			return entries.filter((entry) => entry.group === "featured" || entry.group === "subscription");
		case "cloud-api": {
			const byLabel = (a: ProviderSupportEntry, b: ProviderSupportEntry) =>
				a.label.localeCompare(b.label) || a.runtimeId.localeCompare(b.runtimeId);
			const named = entries
				.filter((entry) => entry.group === "cloud-api")
				.slice()
				.sort(byLabel);
			// A compatible API may be hosted or self-managed, so it is intentionally
			// reachable from both trajectories. This is classification, not a claim
			// about where the endpoint runs.
			const compat = entries
				.filter((entry) => PROTOCOL_COMPAT_RUNTIME_IDS.has(entry.runtimeId))
				.map((entry) => ({ ...entry, group: "cloud-api" as const }))
				.sort(byLabel);
			return [...named, ...compat];
		}
		case "external-worker":
			return entries.filter(
				(entry) => entry.group === "external-worker" || (entry.group === "subscription" && !entry.connectable),
			);
	}
}

/** The rail prefix the interactive prompts draw on, matching the presenter's. */
export function railPrefix(plain: boolean): string {
	return plain ? "  " : `${chalk.cyan("│")}  `;
}
