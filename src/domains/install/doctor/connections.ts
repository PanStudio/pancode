// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { assertOwnerBoundAntigravity, isAntigravityAcp } from "../../../core/antigravity-profile.js";
import { type PancodeSettings, readSettings } from "../../../core/config.js";
import { copilotKeychainOnlyDetail } from "../../../core/copilot-keychain.js";
import { delegationAgentFor } from "../../../core/delegation-agents.js";
import { formatCount } from "../../../core/format-time.js";
import { unsetKeyVariableSentence } from "../../../core/project-connection-urls.js";
import { acpFleetDefaultRefusal } from "../../../core/runtime-vocabulary.js";
import type { SettingsScalarRepair } from "../../../core/settings-issues.js";
import { formatSettingsLayerIssue } from "../../../core/settings-layer-diagnostics.js";
import {
	PROJECT_CONNECTIONS_REPLACE_USER_CONNECTIONS,
	readLayeredSettings,
	type SettingsOrigin,
	settingsSourceFor,
} from "../../../core/settings-layers.js";
import { repairSettingsCoercions } from "../../../core/settings-repair.js";
import { resolvePancodeDirs } from "../../../core/xdg.js";
import { findExecutableOnPath } from "../../../lib/programs/resolve.js";
import {
	type AuthStorage,
	connectionRequiresAuth,
	openAuthStorage,
	resolveAuthConnection,
} from "../../providers/auth/index.js";
import type { ConnectionModelSnapshot } from "../../providers/connection-model-cache.js";
import { credentialsPresent } from "../../providers/credentials.js";
import { fingerprintNativeRuntime } from "../../providers/probe/fingerprint.js";
import type { ConnectionDescriptor } from "../../providers/types/connection-descriptor.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../../providers/types/runtime-descriptor.js";
import { runtimeComponentForRuntime } from "../components.js";
import type { DoctorFinding } from "../doctor.js";
import { inspectRuntimeComponent } from "../runtime-components.js";
import { describeMissing } from "../setup-status.js";
import { systemOneFindings } from "./system-one.js";

export async function runDoctorRuntimeChecks(): Promise<DoctorFinding[]> {
	let settings: ReturnType<typeof readSettings>;
	try {
		settings = readSettings();
	} catch {
		return [];
	}
	const candidates = settings.connections.filter(
		(entry) => (entry.runtime === "openai-compat" || entry.runtime === "anthropic-compat") && Boolean(entry.url),
	);
	if (candidates.length === 0) return [];
	const results = await Promise.all(
		candidates.map(async (connection): Promise<DoctorFinding | null> => {
			const url = connection.url;
			if (!url) return null;
			const fingerprint = await fingerprintNativeRuntime(url);
			if (!fingerprint) return null;
			return {
				ok: true,
				level: "warn",
				name: `connection ${connection.id}`,
				detail: `${fingerprint.displayName} detected at ${url}; run \`pancode connections convert ${connection.id} --runtime ${fingerprint.runtimeId}\` for proper resident-model lifecycle`,
			};
		}),
	);
	return results.filter((finding): finding is DoctorFinding => finding !== null);
}

/** One configured model pointer at a connection, named the way settings.yaml spells it. */
interface ConfiguredModelRole {
	role: string;
	model: string;
	path?: string;
}

function configuredModelRoles(
	settings: ReturnType<typeof readSettings>,
	connection: ConnectionDescriptor,
): ConfiguredModelRole[] {
	const roles: ConfiguredModelRole[] = [];
	if (connection.defaultModel)
		roles.push({
			role: "defaultModel",
			model: connection.defaultModel,
			path: `connections[${settings.connections.indexOf(connection)}].defaultModel`,
		});
	if (settings.chat.connection === connection.id && settings.chat.model) {
		roles.push({ role: "chat.model", model: settings.chat.model });
	}
	if (settings.context.memory.connection === connection.id && settings.context.memory.model) {
		roles.push({ role: "memory.model", model: settings.context.memory.model, path: "context.memory.model" });
	}
	if (settings.fleet.default.connection === connection.id && settings.fleet.default.model) {
		roles.push({ role: "fleet.default.model", model: settings.fleet.default.model });
	}
	for (const [name, profile] of Object.entries(settings.fleet.profiles)) {
		if (profile.connection === connection.id && profile.model)
			roles.push({ role: `fleet.profiles.${name}.model`, model: profile.model });
	}
	for (const [name, roster] of Object.entries(settings.fleet.rosters)) {
		for (const [index, member] of roster.members.entries()) {
			if (member.connection === connection.id && member.model)
				roles.push({
					role: `fleet.rosters.${name}.${member.label}.model`,
					model: member.model,
					path: `fleet.rosters.${name}.members[${index}].model`,
				});
		}
	}
	return roles;
}

/**
 * Total probe budget for the model sweep. A connection that does not answer in
 * this time falls back to the list configure recorded, so a black-holed
 * remote costs doctor a bounded wait rather than the probe's full timeout.
 */
const DOCTOR_MODEL_PROBE_TIMEOUT_MS = 2_500;

async function doctorProbeContext(
	auth: AuthStorage,
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
	signal: AbortSignal,
): Promise<ProbeContext> {
	const ctx: ProbeContext = {
		credentialsPresent: credentialsPresent(),
		httpTimeoutMs: DOCTOR_MODEL_PROBE_TIMEOUT_MS,
		signal,
	};
	try {
		const authConnection = resolveAuthConnection(connection, runtime);
		const authStatus = auth.statusForConnection(authConnection, { includeFallback: false });
		// The runtime probes read the environment for any name listed in credentialsPresent; a refused connection gets none.
		if (authStatus.refused) {
			ctx.credentialsPresent = new Set();
			ctx.credentialRefused = true;
			return ctx;
		}
		if (!connectionRequiresAuth(connection, runtime)) return ctx;
		const stored = auth.get(authConnection.providerId);
		// Standard doctor is read-only: resolving an expired OAuth credential
		// would refresh it and persist the new token. Let the passive probe
		// report missing auth instead, with the expiry explained in its row.
		if (authStatus.source === "stored-oauth" && stored?.type === "oauth") {
			if (stored.expires > Date.now()) ctx.authToken = stored.access;
			return ctx;
		}
		const resolution = await auth.resolveForConnection(authConnection, {
			includeFallback: false,
			signal,
		});
		if (resolution.apiKey) ctx.authToken = resolution.apiKey;
	} catch {
		// The probe reports its own missing-auth failure; the wireModels fallback covers the check.
	}
	return ctx;
}

export interface DoctorProbeObservation {
	probe: ProbeResult;
	advertised: string[];
	resident: string[];
	cacheAdvisories: ReadonlyArray<string>;
}

/**
 * The passive row for an ACP agent connection (Antigravity): agy on PATH, a profile this user owns (metadata only),
 * the cached `session/new` model list, and the roles it serves. Never launches agy, whose every launch unpacks about
 * 1 GB.
 */
async function acpAgentConnectionFinding(
	settings: Readonly<PancodeSettings>,
	connection: ConnectionDescriptor,
	active: boolean,
	snapshot: { models: ReadonlyArray<string>; observedAt: string } | null,
): Promise<DoctorFinding> {
	const name = `connection ${connection.id}`;
	const failed = (detail: string): DoctorFinding => ({
		ok: !active,
		...(!active ? { level: "warn" as const } : {}),
		name,
		detail,
	});
	const agent = delegationAgentFor(settings, connection.id);
	if (agent === undefined || !isAntigravityAcp(agent))
		return failed(
			`integrations.externalAgents entry '${connection.id}' does not run \`agy acp\`, so this connection cannot launch Antigravity`,
		);
	const binary = findExecutableOnPath(agent.command);
	if (binary === null) return failed("Antigravity CLI (agy) is not on PATH; install it, then sign in once with `agy`");
	try {
		assertOwnerBoundAntigravity(agent, process.cwd());
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	}
	if (settings.fleet.default.connection === connection.id) return failed(acpFleetDefaultRefusal(connection.id));
	const models =
		snapshot !== null && snapshot.models.length > 0
			? `${snapshot.models.length} models cached from agy's session/new at ${snapshot.observedAt}`
			: "no model list cached yet; the fleet model picker lists agy's models live";
	return {
		ok: true,
		level: "info",
		name,
		detail: `agy at ${binary}, profile owned by this user; ${models}; serves workspace-edit workers through fleet profiles, while Panos chat, memory, compaction, shadow, read-only, verification and architect roles stay native. Passive check: agy was not launched.`,
	};
}

/** Passive endpoint result and any model inventory it returned. Null means no check exists, not success. */
async function probeAdvertisedModels(
	auth: AuthStorage,
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
): Promise<DoctorProbeObservation | null> {
	const passiveProbe = runtime.probe;
	const passiveConnection = { ...connection };
	// llama.cpp router /props?model=<id> can load an unloaded model. Metadata
	// checks must not select weights or displace an already resident model.
	if (runtime.id.startsWith("llamacpp")) delete passiveConnection.defaultModel;
	if (runtime.kind !== "http" || typeof passiveProbe !== "function") return null;
	let probe: ProbeResult;
	try {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			probe = await Promise.race([
				(async () =>
					passiveProbe.call(
						runtime,
						passiveConnection,
						await doctorProbeContext(auth, connection, runtime, controller.signal),
					))(),
				new Promise<ProbeResult>((resolve) => {
					timer = setTimeout(() => {
						controller.abort();
						resolve({ ok: false, error: `passive check timed out after ${DOCTOR_MODEL_PROBE_TIMEOUT_MS}ms` });
					}, DOCTOR_MODEL_PROBE_TIMEOUT_MS);
				}),
			]);
		} finally {
			clearTimeout(timer);
			controller.abort();
		}
	} catch (error) {
		probe = { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	const advertised = probe.ok ? [...(probe.models ?? [])] : [];
	const resident: string[] = [];
	for (const [id, status] of Object.entries(probe.modelStates ?? {})) {
		if (!advertised.includes(id)) advertised.push(id);
		if (status.state === "loaded" || status.state === "loading") resident.push(id);
	}
	return { probe, advertised, resident, cacheAdvisories: probe.cacheAdvisories ?? [] };
}

/**
 * Connection/model sweep: passive HTTP metadata checks run for configured connections.
 * Active routes fail on connection or credential errors; unused connections warn. The live
 * list wins when the connection answers; the `wireModels` list configure recorded
 * stands in when it does not, so an unreachable server still gets the
 * placeholder id it was saved with called out. A connection with neither list is
 * a WARN, not a pass, because nothing was verified. Network-bound like the
 * runtime sweep, so it is not part of the synchronous `runDoctor()` core.
 *
 * The same probe reports server settings that defeat prefix-cache reuse. Each
 * becomes a WARN row of its own, since the models can check out while every
 * returning prompt still pays for a restore the operator can switch off.
 */
/** Catalog similarity suggests a choice; only an operator confirmation authorizes changing routing. */
function nearestModelId(model: string, catalog: readonly string[]): string | null {
	const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
	const left = normalize(model);
	const distance = (right: string) => {
		let row = Array.from({ length: right.length + 1 }, (_, index) => index);
		for (let i = 0; i < left.length; i++) {
			const next = [i + 1];
			for (let j = 0; j < right.length; j++)
				next.push(Math.min((next[j] ?? 0) + 1, (row[j + 1] ?? 0) + 1, (row[j] ?? 0) + (left[i] === right[j] ? 0 : 1)));
			row = next;
		}
		return row[right.length] ?? 0;
	};
	return (
		[...catalog].sort(
			(a, b) => distance(normalize(a)) - distance(normalize(b)) || a.length - b.length || a.localeCompare(b),
		)[0] ?? null
	);
}

/** Whether chat, memory or the fleet routes to the connection, which makes its failures errors instead of warnings. */
export function connectionIsActive(settings: ReturnType<typeof readSettings>, id: string): boolean {
	return (
		settings.chat.connection === id ||
		settings.context.memory.connection === id ||
		settings.fleet.default.connection === id ||
		Object.values(settings.fleet.profiles).some((profile) => profile.connection === id) ||
		Object.values(settings.fleet.rosters).some((roster) => roster.members.some((member) => member.connection === id))
	);
}

/**
 * Default automatic compaction triggers at 70% of the chat window, so a compaction model whose window is under half
 * the chat model's will routinely exceed its window on a normal compaction span and fall back to eviction only.
 */
const COMPACTION_WINDOW_MIN_RATIO = 0.5;

function positiveWindow(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Warn when a configured `context.compaction.model` has a context window under half of the active chat model's. */
export function compactionWindowFinding(
	settings: Readonly<PancodeSettings>,
	snapshots: ReadonlyMap<string, ConnectionModelSnapshot | null>,
	observations: ReadonlyMap<string, DoctorProbeObservation | null>,
	catalogWindow: (runtimeId: string, modelId: string) => number | undefined,
): DoctorFinding | null {
	const override = settings.context.compaction.model?.trim();
	if (!override) return null;
	const chatConn = settings.connections.find((entry) => entry.id === settings.chat.connection);
	const chatModel = settings.chat.model ?? chatConn?.defaultModel;
	if (!chatConn || !chatModel) return null;
	const slash = override.indexOf("/");
	const compConn = slash > 0 ? settings.connections.find((entry) => entry.id === override.slice(0, slash)) : chatConn;
	const compModel = slash > 0 ? override.slice(slash + 1) : override;
	if (!compConn || !compModel || (compConn.id === chatConn.id && compModel === chatModel)) return null;
	const windowFor = (conn: ConnectionDescriptor, modelId: string): number | null => {
		const probe = observations.get(conn.id)?.probe;
		return (
			positiveWindow(probe?.modelCapabilities?.[modelId]?.contextWindow) ??
			positiveWindow(probe?.discoveredCapabilities?.contextWindow) ??
			positiveWindow(conn.capabilities?.contextWindow) ??
			positiveWindow(snapshots.get(conn.id)?.modelCapabilities?.[modelId]?.contextWindow) ??
			positiveWindow(catalogWindow(conn.runtime, modelId))
		);
	};
	const chatWindow = windowFor(chatConn, chatModel);
	const compWindow = windowFor(compConn, compModel);
	if (chatWindow === null || compWindow === null || compWindow >= chatWindow * COMPACTION_WINDOW_MIN_RATIO) return null;
	return {
		ok: true,
		level: "warn",
		name: "compaction model window",
		detail: `context.compaction.model '${override}' has a ${formatCount(compWindow)}-token context window, under half of chat model '${chatConn.id}/${chatModel}' (${formatCount(chatWindow)}); oversized compaction spans will skip summaries and fall back to eviction — use a larger compaction model or leave context.compaction.model blank`,
	};
}

export async function runDoctorModelChecks(
	options: {
		fix?: boolean;
		confirm?: (question: string) => Promise<boolean>;
		/**
		 * The account doctor's sign-in check found only through the system keychain. The passive check runs the
		 * Copilot runtime with the keychain closed, so its not-signed-in failure is then a warning that says
		 * interactive surfaces work, not an error.
		 */
		copilotKeychainLogin?: string;
	} = {},
): Promise<DoctorFinding[]> {
	const proposals: Array<{ row: DoctorFinding; repair: SettingsScalarRepair }> = [];
	let settings: ReturnType<typeof readSettings>;
	let sources: Record<string, SettingsOrigin>;
	let replacedConnections: DoctorFinding[];
	try {
		// The connections a session in this directory runs, a trusted project's included; an untrusted one adds none.
		const layered = readLayeredSettings(process.cwd());
		({ settings, sources } = layered);
		replacedConnections = layered.issues
			.filter((issue) => issue.path === "connections" && issue.message === PROJECT_CONNECTIONS_REPLACE_USER_CONNECTIONS)
			.map((issue) => ({
				ok: true,
				level: "warn",
				name: "project connections",
				detail: formatSettingsLayerIssue(layered, issue),
			}));
	} catch {
		return [];
	}
	if (settings.connections.length === 0) return replacedConnections;
	// Every runtime descriptor and the model catalog sit behind these two
	// imports. They are loaded here, not at module load, so a doctor run on a
	// home with no connections (the `--fix` seed every CLI test starts from) pays
	// nothing for a sweep it has nothing to do.
	const [
		{ getRuntimeRegistry, closestRuntimeId },
		{ registerBuiltinRuntimes },
		{ loadPluginRuntimes },
		{
			getCatalogModelForRuntime,
			listKnownModelsForRuntime,
			readConnectionModelSnapshot,
			runtimeEnforcement,
			runtimeListsModelsLive,
		},
	] = await Promise.all([
		import("../../providers/registry.js"),
		import("../../providers/runtimes/builtins.js"),
		import("../../providers/plugins.js"),
		import("../../providers/index.js"),
	]);
	const registry = getRuntimeRegistry();
	// doctor never loads the providers domain, so the registry is empty here
	// unless another command in this process filled it.
	if (registry.list().length === 0) {
		registerBuiltinRuntimes(registry);
		await loadPluginRuntimes(registry, settings);
	}
	// Kept per connection so each bound System One engine and the compaction-window check reuse the sweep.
	const observations = new Map<string, DoctorProbeObservation | null>();
	const snapshots = new Map<string, ConnectionModelSnapshot | null>();
	const auth = openAuthStorage();
	const results = await Promise.all(
		settings.connections.map(async (connection): Promise<DoctorFinding[]> => {
			const runtime = registry.get(connection.runtime);
			if (!runtime) {
				const replacement = closestRuntimeId(registry, connection.runtime);
				return [
					{
						ok: false,
						name: `connection ${connection.id}`,
						detail: `runtime '${connection.runtime}' is unknown; ${replacement ? `use '${replacement}' instead` : "choose a registered runtime from `pancode configure --list`"} in settings.yaml`,
					},
				];
			}
			const roles = configuredModelRoles(settings, connection);
			const active = connectionIsActive(settings, connection.id);
			const requiredCredential = connectionRequiresAuth(connection, runtime);
			let credentialAvailable = !requiredCredential;
			let projectKeyUnset: string | null = null;
			let credentialDetail = requiredCredential
				? "required credential not found"
				: ["vertex-adc", "claude-cli"].includes(runtime.auth)
					? "credentials managed by the SDK or installed app; availability not checked"
					: runtime.externalLogin
						? `sign-in is the \`${runtime.externalLogin}\` the runtime reads; PanCode stores no credential`
						: "no credential required";
			try {
				const authConnection = resolveAuthConnection(connection, runtime);
				const status = auth.statusForConnection(authConnection, {
					includeFallback: false,
				});
				credentialAvailable = !requiredCredential || status.available;
				const stored = auth.get(status.providerId);
				if (requiredCredential && !status.available && authConnection.projectKeyEnvVar) {
					projectKeyUnset = authConnection.projectKeyEnvVar;
					credentialDetail = `required credential not found: ${unsetKeyVariableSentence(connection.id, authConnection.projectKeyEnvVar).replace(/\.$/u, "")}; this project sends only that variable to ${connection.url ?? "its url"}`;
				} else if (requiredCredential && status.refused && status.detail) {
					credentialDetail = `no credential sent: ${status.detail.replace(/\.$/u, "")}`;
				} else if (status.source === "stored-oauth" && stored?.type === "oauth" && stored.expires <= Date.now()) {
					credentialAvailable = !requiredCredential;
					credentialDetail = `stored sign-in expired; operator sign-in required: run \`pancode auth login ${connection.id}\``;
				} else if (
					requiredCredential &&
					!status.available &&
					authConnection.connectionEnvVar === undefined &&
					authConnection.credentialRefusal === undefined
				) {
					// The chat row names the same command; without it this row fell back to `pancode configure`.
					credentialDetail = `required credential not found (run \`pancode auth login ${connection.id}\`)`;
				} else if (status.available && status.source !== "not-required")
					credentialDetail =
						status.source === "stored-api-key" && status.detail && status.detail !== status.providerId
							? `credential available from ${status.source} (${status.detail})`
							: `credential available from ${status.source}`;
			} catch (error) {
				credentialAvailable = false;
				credentialDetail = `credential status unreadable: ${error instanceof Error ? error.message : String(error)}`;
			}
			// A separate runtime component that is missing or broken stops both probing and execution, for HTTP and SDK runtimes alike.
			const componentId = runtimeComponentForRuntime(runtime.id);
			const componentState = componentId === null ? null : inspectRuntimeComponent(componentId);
			if (componentState !== null && componentState.state !== "installed") {
				observations.set(connection.id, null);
				const missingDetail = describeMissing({
					kind: "component",
					connection: connection.id,
					component: componentState.id,
					...(componentState.state === "missing" && componentState.preparedPrefix !== undefined
						? { preparedPrefix: componentState.preparedPrefix }
						: {}),
					...(componentState.state === "broken" ? { broken: componentState.error } : {}),
				}).sentence;
				return [
					{
						ok: !active,
						...(!active ? { level: "warn" as const } : {}),
						name: `connection ${connection.id}`,
						detail: `${missingDetail}. ${credentialDetail}.`,
					},
				];
			}
			// The project's URL gets no request until the variable it named is set, the passive check included.
			const observation = projectKeyUnset !== null ? null : await probeAdvertisedModels(auth, connection, runtime);
			const snapshot = readConnectionModelSnapshot(connection, { cacheDir: resolvePancodeDirs().cache });
			snapshots.set(connection.id, snapshot);
			const acpFinding =
				runtime.kind === "acp" ? await acpAgentConnectionFinding(settings, connection, active, snapshot) : null;
			observations.set(connection.id, observation);
			const where = connection.url ?? `${runtime.displayName} provider endpoint`;
			const unmediatedDetail = runtimeEnforcement(runtime).perCallMediation
				? ""
				: runtime.id === "claude-code" || runtime.id === "codex-cli"
					? connection.trustedUnmediated === false
						? " PanCode does not gate this CLI's tool calls; write workers are disabled (trustedUnmediated: false)."
						: " PanCode does not gate this CLI's tool calls; write workers are trusted by default (set trustedUnmediated: false to opt out)."
					: connection.trustedUnmediated === true
						? " PanCode does not gate this CLI's tool calls (trustedUnmediated: true)."
						: " PanCode does not gate this CLI's tool calls; write workers require trustedUnmediated: true.";
			const connectionFinding: DoctorFinding =
				acpFinding !== null
					? acpFinding
					: projectKeyUnset !== null
						? {
								ok: !active,
								...(!active ? { level: "warn" as const } : {}),
								name: `connection ${connection.id}`,
								detail: `${credentialDetail}, so no request was sent. Set ${projectKeyUnset}, then rerun \`pancode doctor\`.`,
							}
						: observation === null
							? {
									ok: credentialAvailable || !active,
									...(credentialAvailable ? { level: "info" as const } : !active ? { level: "warn" as const } : {}),
									name: `connection ${connection.id}`,
									detail: `${credentialDetail}; ${
										runtime.kind !== "http" && typeof runtime.probe === "function"
											? "standard doctor does not run this runtime’s subprocess check; endpoint reachability is not verified"
											: `${runtime.id} exposes no passive endpoint check, so reachability is not verified until a request`
									}.${unmediatedDetail} No generation was attempted.`,
								}
							: observation.probe.ok
								? {
										ok: credentialAvailable || !active,
										...(!credentialAvailable && !active ? { level: "warn" as const } : {}),
										name: `connection ${connection.id}`,
										detail: `${runtime.id === "alcf" ? "ALCF catalog reachable; configured inference URL not checked" : `${where} reachable`}${
											observation.probe.latencyMs === undefined ? "" : ` in ${observation.probe.latencyMs}ms`
										}; ${credentialDetail}; passive metadata only, no generation was attempted${
											observation.advertised.length > 0
												? `; ${observation.advertised.length} models read live`
												: "; no model list returned"
										}`,
									}
								: runtime.id === "copilot-sdk" &&
										observation.probe.failureKind === "authentication" &&
										options.copilotKeychainLogin !== undefined
									? {
											ok: true,
											level: "warn" as const,
											name: `connection ${connection.id}`,
											detail: `${where} was checked with the keychain closed and saw no login; ${copilotKeychainOnlyDetail(options.copilotKeychainLogin)}. This was a passive metadata check; no generation was attempted.`,
										}
									: {
											ok: !active,
											...(!active ? { level: "warn" as const } : {}),
											name: `connection ${connection.id}`,
											detail: `${where} was not verified: ${observation.probe.error ?? "no reply"}. ${credentialDetail}. This was a passive metadata check; no generation was attempted.`,
										};
			const cache = (observation?.cacheAdvisories ?? []).map(
				(detail): DoctorFinding => ({ ok: true, level: "warn", name: `cache ${connection.id}`, detail }),
			);
			if (roles.length === 0) return [connectionFinding, ...cache];

			const catalog = listKnownModelsForRuntime(runtime.id);
			const live = observation?.probe.ok === true && observation.advertised.length > 0;
			const cachedModels = snapshot?.models ?? [];
			const catalogOnly = !runtimeListsModelsLive(runtime) && catalog.length > 0;
			const advertised = live
				? observation.advertised
				: catalogOnly
					? catalog
					: cachedModels.length > 0
						? cachedModels
						: (connection.wireModels ?? []).length > 0
							? (connection.wireModels ?? [])
							: catalog;
			const source = live
				? `live list from ${runtime.id === "alcf" ? "the ALCF catalog (inference URL not checked)" : where}`
				: catalogOnly
					? "provider catalog, not this account's live model list"
					: cachedModels.length > 0
						? `cached list from ${snapshot?.observedAt}, not verified live now`
						: (connection.wireModels ?? []).length > 0
							? "list recorded by configure, not verified live now"
							: catalog.length > 0
								? "provider catalog, not this account's live model list"
								: "";
			if (advertised.length === 0) {
				return [
					connectionFinding,
					{
						ok: true,
						level: "warn",
						name: `model ${connection.id}`,
						detail: `${roles.map((entry) => `${entry.role} '${entry.model}'`).join(", ")} could not be checked: no live, cached, configured, or catalog model list is available; open Configure → Connections after the endpoint is up`,
					},
					...cache,
				];
			}
			const missing = roles.filter((entry) => !advertised.includes(entry.model));
			if (missing.length === 0) {
				return [
					connectionFinding,
					{
						ok: true,
						...(live ? {} : { level: "info" as const }),
						name: `model ${connection.id}`,
						detail: `${roles.map((entry) => `${entry.role} '${entry.model}'`).join(", ")} found in ${source}`,
					},
					...cache,
				];
			}
			// The Copilot runtime serves models its listing omits (gemini-3.8-flash), so an unlisted id is sent
			// as typed and the provider answers for it; proposing a repair would rewrite a working route.
			if (runtime.servesUnlistedModels) {
				const listed = roles.filter((entry) => advertised.includes(entry.model));
				return [
					connectionFinding,
					{
						ok: true,
						level: "info",
						name: `model ${connection.id}`,
						detail: `${listed.length > 0 ? `${listed.map((entry) => `${entry.role} '${entry.model}'`).join(", ")} found in ${source}; ` : ""}${missing.map((entry) => `${entry.role} '${entry.model}'`).join(", ")} not listed in ${source}; ${runtime.displayName} serves models it does not list, so PanCode sends ${missing.length === 1 ? "it" : "them"} as typed and the provider answers for ${missing.length === 1 ? "it" : "them"}. No repair proposed.`,
					},
					...cache,
				];
			}
			const resident = live
				? observation.resident.length > 0
					? observation.resident.join(", ")
					: "none reported"
				: "not checked";
			const row: DoctorFinding = {
				ok: !active || !live,
				...(!active || !live ? { level: "warn" as const } : {}),
				name: `model ${connection.id}`,
				detail: `${missing.map((entry) => `${entry.role} '${entry.model}'`).join(", ")} not found in ${source} (${advertised.length} ids). Resident instances: ${resident}.`,
			};
			for (const entry of missing) {
				const to = nearestModelId(entry.model, advertised);
				// A model a project layer chose is the project's to change; --fix writes only the user's settings.
				if (to && !settingsSourceFor(sources, entry.path ?? entry.role).startsWith("project")) {
					row.detail += ` Proposed ${entry.role}: '${entry.model}' -> '${to}'; confirmation required.`;
					proposals.push({ row, repair: { path: entry.path ?? entry.role, from: entry.model, to } });
				}
			}
			row.detail += " Run `pancode doctor --fix`.";
			return [connectionFinding, row, ...cache];
		}),
	);
	const findings = [...replacedConnections, ...results.flat()];
	const applied = new Set<SettingsScalarRepair>();
	// Prompts and locked writes are serialized even though passive catalog reads run concurrently.
	for (const { row, repair } of proposals) {
		if (
			!options.fix ||
			!options.confirm ||
			!(await options.confirm(`Replace ${repair.path}: '${repair.from}' with '${repair.to}'?`))
		)
			continue;
		try {
			const result = repairSettingsCoercions([repair]);
			if (result.rewritten.some((entry) => entry.path === repair.path)) applied.add(repair);
			row.detail += result.rewritten.some((entry) => entry.path === repair.path)
				? ` Applied ${repair.path}: '${repair.to}'.`
				: ` ${repair.path} was changed meanwhile or cannot be safely edited; run \`pancode configure\`.`;
		} catch (error) {
			row.detail += ` Repair failed: ${error instanceof Error ? error.message : String(error)}; run \`pancode doctor --fix\`.`;
		}
	}
	for (const row of new Set(proposals.map((entry) => entry.row))) {
		const changes = proposals.filter((entry) => entry.row === row);
		if (changes.some((entry) => applied.has(entry.repair))) row.repaired = true;
		if (changes.every((entry) => applied.has(entry.repair))) {
			row.ok = true;
			delete row.level;
			row.detail = `repaired after confirmation: ${changes.map(({ repair }) => `${repair.path}: '${repair.from}' -> '${repair.to}'`).join(", ")}`;
		}
	}
	const compactionWindow = compactionWindowFinding(
		settings,
		snapshots,
		observations,
		(runtimeId, modelId) => getCatalogModelForRuntime(runtimeId, modelId)?.contextWindow,
	);
	return [
		...findings,
		...(compactionWindow ? [compactionWindow] : []),
		...(await systemOneFindings(registry, findings, observations)),
	];
}
