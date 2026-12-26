// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { antigravitySignIn, assertOwnerBoundAntigravity, isAntigravityAcp } from "../../../core/antigravity-profile.js";
import { type PancodeSettings, readSettings } from "../../../core/config.js";
import { copilotKeychainOnlyDetail } from "../../../core/copilot-keychain.js";
import { delegationAgentFor } from "../../../core/delegation-agents.js";
import { formatCount } from "../../../core/format-time.js";
import { plainHttpWarning } from "../../../core/plaintext-transport-warning.js";
import { unsetKeyVariableSentence } from "../../../core/project-connection-urls.js";
import { modelRouteGuarded } from "../../../core/response-model-id.js";
import {
	agentsRoute,
	defaultModelLookup,
	mainRoute,
	overlayRouteLayer,
	type RouteSettingsView,
	routeLayersOf,
	routeOf,
	targetWithDefaultModel,
	withJudgeTrust,
} from "../../../core/route-layers.js";
import {
	agentRole,
	explainRoute,
	formatRouteTarget,
	MAIN_ROLE,
	parseRouteTable,
	RESERVED_ROUTE_NAMES,
	ROLE_WANTS,
	type RoleSpec,
	type RouteTarget,
	resolveRoute,
	SIDE_ROLES,
} from "../../../core/routes.js";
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
import { timeoutAbortReason } from "../../../core/timeout-reason.js";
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
	let settings: PancodeSettings;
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
	/** A preset slot's whole route text, which a repair rewrites as a unit. */
	route?: string;
}

function configuredModelRoles(settings: PancodeSettings, connection: ConnectionDescriptor): ConfiguredModelRole[] {
	const roles: ConfiguredModelRole[] = [];
	if (connection.defaultModel)
		roles.push({
			role: "defaultModel",
			model: connection.defaultModel,
			path: `connections[${settings.connections.indexOf(connection)}].defaultModel`,
		});
	for (const layer of routeLayersOf(settings)) {
		const sources: Array<readonly [string, typeof layer.table]> = [
			["routes", layer.table],
			...(layer.set ? [[`routeSets.${layer.set.name}`, layer.set.table] as const] : []),
		];
		for (const [prefix, table] of sources) {
			for (const [key, entry] of Object.entries(table.routes)) {
				for (const target of entry.to) {
					if (target !== "main" && target.connection === connection.id && target.model) {
						roles.push({ role: `${prefix}.${key}`, model: target.model, route: formatRouteTarget(target) });
					}
				}
			}
		}
	}
	for (const [name, roster] of Object.entries(settings.fleet.rosters)) {
		for (const [index, member] of roster.members.entries()) {
			const entry = parseRouteTable({ seat: member.route }).table.routes.seat;
			for (const target of entry?.to ?? []) {
				if (target !== "main" && target.connection === connection.id && target.model)
					roles.push({
						role: `fleet.rosters.${name}.${member.label}.route`,
						model: target.model,
						path: `fleet.rosters.${name}.members[${index}].route`,
						route: formatRouteTarget(target),
					});
			}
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

function inactiveFinding(name: string, active: boolean, detail: string): DoctorFinding {
	return { ok: !active, ...(!active ? { level: "warn" as const } : {}), name, detail };
}

function formatModelRoles(roles: readonly ConfiguredModelRole[]): string {
	return roles.map((entry) => `${entry.role} '${entry.model}'`).join(", ");
}

/** Passive row for an ACP agent connection (Antigravity); never launches agy, which unpacks ~1 GB. */
async function acpAgentConnectionFinding(
	settings: Readonly<PancodeSettings>,
	connection: ConnectionDescriptor,
	active: boolean,
	snapshot: { models: ReadonlyArray<string>; observedAt: string } | null,
): Promise<DoctorFinding> {
	const name = `connection ${connection.id}`;
	const failed = (detail: string): DoctorFinding => inactiveFinding(name, active, detail);
	const agent = delegationAgentFor(settings, connection.id);
	if (agent === undefined || !isAntigravityAcp(agent))
		return failed(
			`integrations.externalAgents entry '${connection.id}' does not run \`agy acp\`, so this connection cannot launch Antigravity`,
		);
	const binary = findExecutableOnPath(agent.command);
	try {
		assertOwnerBoundAntigravity(agent, process.cwd());
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	}
	const signIn = antigravitySignIn(agent, process.cwd());
	if (binary === null)
		return failed(`Antigravity CLI (agy) is not on PATH; install it, then sign in once with: ${signIn.loginCommand}`);
	// Absent is not a failure: an entry's own env can carry a credential, and agy may hold a sign-in outside the file.
	const signedIn = signIn.present
		? "sign-in file present"
		: `no sign-in file in this profile (if a run answers Authentication required, run: ${signIn.loginCommand})`;
	if (agentsRoute(settings).target?.connection === connection.id) return failed(acpFleetDefaultRefusal(connection.id));
	const models =
		snapshot !== null && snapshot.models.length > 0
			? `${snapshot.models.length} models cached from agy's session/new at ${snapshot.observedAt}`
			: "no model list cached yet; the fleet model picker lists agy's models live";
	return {
		ok: true,
		level: "info",
		name,
		detail: `agy at ${binary}, profile owned by this user, ${signedIn}; ${models}; serves workspace-edit and read-only workers through agent routes, read-only shadow recipes included, while Panos chat, memory, compaction, verification and architect roles stay native. Passive check: agy was not launched.`,
	};
}

/** Passive endpoint result and any model inventory it returned. Null means no check exists, not success. */
async function probeAdvertisedModels(
	auth: AuthStorage,
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
): Promise<DoctorProbeObservation | null> {
	const passiveProbe = runtime.probe;
	if (runtime.kind !== "http" || typeof passiveProbe !== "function") return null;
	const passiveConnection = { ...connection };
	// llama.cpp router /props?model=<id> can load an unloaded model. Metadata
	// checks must not select weights or displace an already resident model.
	if (runtime.id.startsWith("llamacpp")) delete passiveConnection.defaultModel;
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
						controller.abort(timeoutAbortReason("doctor model probe", DOCTOR_MODEL_PROBE_TIMEOUT_MS));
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

/** Whether any route or roster targets the connection, which makes its failures errors instead of warnings. */
export function connectionIsActive(settings: PancodeSettings, id: string): boolean {
	for (const layer of routeLayersOf(settings)) {
		const tables = layer.set ? [layer.table, layer.set.table] : [layer.table];
		for (const table of tables) {
			for (const entry of Object.values(table.routes)) {
				if (entry.to.some((target) => target !== "main" && target.connection === id)) return true;
			}
		}
	}
	return Object.values(settings.fleet.rosters).some((roster) =>
		roster.members.some((member) => {
			const entry = parseRouteTable({ seat: member.route }).table.routes.seat;
			return entry?.to.some((target) => target !== "main" && target.connection === id) ?? false;
		}),
	);
}

/** Warn when compaction's model has a window below the configured compaction threshold of the main model. */
function compactionWindowFinding(
	settings: Readonly<PancodeSettings>,
	snapshots: ReadonlyMap<string, ConnectionModelSnapshot | null>,
	observations: ReadonlyMap<string, DoctorProbeObservation | null>,
): DoctorFinding | null {
	const compFirst = routeOf(settings, "compaction").targets[0];
	const slot = compFirst ? targetWithDefaultModel(settings, compFirst) : null;
	const main = mainRoute(settings);
	const chatConn = settings.connections.find((e) => e.id === main?.connection);
	const chatModel = main?.model ?? chatConn?.defaultModel;
	const matchedConn = settings.connections.find((e) => e.id === slot?.connection);
	const compModel = slot?.model;
	if (!slot || !chatConn || !chatModel || !matchedConn || !compModel) return null;
	if (slot.connection === chatConn.id && compModel === chatModel) return null;
	const override = `${slot.connection}/${compModel}`;
	const pos = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
	// Per-model sources win over connection-wide windows so a shared connection never hides a smaller compaction model.
	const windowFor = (c: ConnectionDescriptor, id: string): number | null =>
		pos(observations.get(c.id)?.probe.modelCapabilities?.[id]?.contextWindow) ??
		pos(snapshots.get(c.id)?.modelCapabilities?.[id]?.contextWindow) ??
		pos(observations.get(c.id)?.probe.discoveredCapabilities?.contextWindow) ??
		pos(c.capabilities?.contextWindow);
	const chatWindow = windowFor(chatConn, chatModel);
	const compWindow = windowFor(matchedConn ?? chatConn, compModel);
	const threshold = settings.context.compaction.threshold;
	if (chatWindow === null || compWindow === null || compWindow >= chatWindow * threshold) return null;
	return {
		ok: true,
		level: "warn",
		name: "compaction model window",
		detail: `compaction slot '${override}' has a ${formatCount(compWindow)}-token context window, below the ${Math.round(threshold * 100)}% compaction threshold of chat model '${chatConn.id}/${chatModel}' (${formatCount(chatWindow)}). Oversized compaction spans will skip summaries and fall back to eviction; use a larger compaction model or leave the preset's compaction slot unset`,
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
		/** What a run here uses in place of the saved settings: a route borrowed because none is saved. */
		settings?: PancodeSettings;
	} = {},
): Promise<DoctorFinding[]> {
	const proposals: Array<{ row: DoctorFinding; repair: SettingsScalarRepair }> = [];
	let settings: PancodeSettings;
	let sources: Record<string, SettingsOrigin>;
	let replacedConnections: DoctorFinding[];
	try {
		// The connections a session in this directory runs, a trusted project's included; an untrusted one adds none.
		const layered = readLayeredSettings(process.cwd());
		sources = layered.sources;
		settings = options.settings ?? layered.settings;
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
			findSingleModelSwapWarnings,
			listKnownModelsForRuntime,
			listRulesOutModel,
			ollamaModelIds,
			planRoutes,
			readConnectionModelSnapshot,
			routeUnusableForInventory,
			runtimeEnforcement,
			runtimeListsModelsLive,
		},
		{ discoverAgentRecipes, isUserVisibleAgent, normalizeAgentSpec },
		{ loadSkills },
	] = await Promise.all([
		import("../../providers/registry.js"),
		import("../../providers/runtimes/builtins.js"),
		import("../../providers/plugins.js"),
		import("../../providers/index.js"),
		import("../../agents/index.js"),
		import("../../hub/index.js"),
	]);
	const modelListed = (model: string, listed: readonly string[], runtimeId: string): boolean =>
		runtimeId === "ollama" ? ollamaModelIds(model).some((alias) => listed.includes(alias)) : listed.includes(model);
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
			const name = `connection ${connection.id}`;
			const runtime = registry.get(connection.runtime);
			if (!runtime) {
				const replacement = closestRuntimeId(registry, connection.runtime);
				return [
					{
						ok: false,
						name,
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
				return [inactiveFinding(name, active, `${missingDetail}. ${credentialDetail}.`)];
			}
			// The project's URL gets no request until the variable it named is set, the passive check included.
			const observation = projectKeyUnset !== null ? null : await probeAdvertisedModels(auth, connection, runtime);
			observations.set(connection.id, observation);
			const snapshot = readConnectionModelSnapshot(connection, { cacheDir: resolvePancodeDirs().cache });
			snapshots.set(connection.id, snapshot);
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
				runtime.kind === "acp"
					? await acpAgentConnectionFinding(settings, connection, active, snapshot)
					: projectKeyUnset !== null
						? inactiveFinding(
								name,
								active,
								`${credentialDetail}, so no request was sent. Set ${projectKeyUnset}, then rerun \`pancode doctor\`.`,
							)
						: observation === null
							? {
									ok: credentialAvailable || !active,
									...(credentialAvailable ? { level: "info" as const } : !active ? { level: "warn" as const } : {}),
									name,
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
										name,
										detail: `${where} reachable${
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
											name,
											detail: `${where} was checked with the keychain closed and saw no login; ${copilotKeychainOnlyDetail(options.copilotKeychainLogin)}. This was a passive metadata check; no generation was attempted.`,
										}
									: inactiveFinding(
											name,
											active,
											`${where} was not verified: ${observation.probe.error ?? "no reply"}. ${credentialDetail}. This was a passive metadata check; no generation was attempted.`,
										);
			const cache = (observation?.cacheAdvisories ?? []).map(
				(detail): DoctorFinding => ({ ok: true, level: "warn", name: `cache ${connection.id}`, detail }),
			);
			if (roles.length === 0) return [connectionFinding, ...cache];

			const catalog = listKnownModelsForRuntime(runtime.id);
			const live = observation?.probe.ok === true && observation.advertised.length > 0;
			const cachedModels = snapshot?.models ?? [];
			const wireModels = connection.wireModels ?? [];
			const catalogSource = "provider catalog, not this account's live model list";
			const [advertised, source]: [readonly string[], string] = live
				? [observation.advertised, `live list from ${where}`]
				: !runtimeListsModelsLive(runtime) && catalog.length > 0
					? [catalog, catalogSource]
					: cachedModels.length > 0
						? [cachedModels, `cached list from ${snapshot?.observedAt}, not verified live now`]
						: wireModels.length > 0
							? [wireModels, "list recorded by configure, not verified live now"]
							: [catalog, catalogSource];
			if (advertised.length === 0) {
				return [
					connectionFinding,
					{
						ok: true,
						level: "warn",
						name: `model ${connection.id}`,
						detail: `${formatModelRoles(roles)} could not be checked: no live, cached, configured, or catalog model list is available; open Configure → Connections after the endpoint is up`,
					},
					...cache,
				];
			}
			const missing = roles.filter((entry) => !modelListed(entry.model, advertised, runtime.id));
			if (missing.length === 0) {
				return [
					connectionFinding,
					{
						ok: true,
						...(live ? {} : { level: "info" as const }),
						name: `model ${connection.id}`,
						detail: `${formatModelRoles(roles)} found in ${source}`,
					},
					...cache,
				];
			}
			// The Copilot runtime serves models its listing omits (gemini-3.8-flash), and a gateway or a local server can:
			// the id is sent as typed and the provider answers for it, so a repair would rewrite a working route.
			const { displayName, servesUnlistedModels } = runtime;
			const unproven = missing.filter(
				(entry) =>
					servesUnlistedModels || !(modelRouteGuarded(runtime) || listRulesOutModel(connection, advertised, entry.model)),
			);
			const absent = missing.filter((entry) => !unproven.includes(entry));
			const unprovenRows: DoctorFinding[] = [];
			if (unproven.length > 0) {
				const listed = roles.filter((entry) => !missing.includes(entry));
				const pronoun = unproven.length === 1 ? "it" : "them";
				unprovenRows.push({
					ok: true,
					level: "info",
					name: `model ${connection.id}`,
					detail: `${listed.length > 0 ? `${formatModelRoles(listed)} found in ${source}; ` : ""}${formatModelRoles(unproven)} not listed in ${source}; ${displayName} ${servesUnlistedModels ? "serves" : "can serve"} models it does not list, so PanCode sends ${pronoun} as typed and the provider answers for ${pronoun}. No repair proposed.`,
				});
			}
			if (absent.length === 0) return [connectionFinding, ...unprovenRows, ...cache];
			const resident = live
				? observation.resident.length > 0
					? observation.resident.join(", ")
					: "none reported"
				: "not checked";
			const row: DoctorFinding = {
				ok: !active || !live,
				...(!active || !live ? { level: "warn" as const } : {}),
				name: `model ${connection.id}`,
				detail: `${formatModelRoles(absent)} not found in ${source} (${advertised.length} ids). Resident instances: ${resident}.`,
			};
			for (const entry of absent) {
				const to = nearestModelId(entry.model, advertised);
				// A model a project layer chose is the project's to change; --fix writes only the user's settings.
				if (to && !settingsSourceFor(sources, entry.path ?? entry.role).startsWith("project")) {
					row.detail += ` Proposed ${entry.role}: '${entry.model}' -> '${to}'; confirmation required.`;
					const from = entry.route ?? entry.model;
					const repaired = entry.route?.replace(`/${entry.model}`, `/${to}`) ?? to;
					proposals.push({ row, repair: { path: entry.path ?? entry.role, from, to: repaired } });
				}
			}
			row.detail += " Run `pancode doctor --fix`.";
			const ruledOut = absent.filter((entry) => live && listRulesOutModel(connection, advertised, entry.model));
			for (const model of new Set(ruledOut.map((entry) => entry.model)))
				row.detail += ` ${describeMissing({ kind: "model", connection: connection.id, model }).sentence}`;
			return [connectionFinding, ...unprovenRows, row, ...cache];
		}),
	);
	const findings = [
		...replacedConnections,
		...results.flatMap((rows, index) => {
			const connection = settings.connections[index];
			const warning = plainHttpWarning(connection?.url);
			return warning === null || connection === undefined
				? rows
				: [...rows, { ok: true, level: "warn" as const, name: `connection ${connection.id} transport`, detail: warning }];
		}),
	];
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
			const rewritten = repairSettingsCoercions([repair]).rewritten.some((entry) => entry.path === repair.path);
			if (rewritten) applied.add(repair);
			row.detail += rewritten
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
	const compWin = compactionWindowFinding(settings, snapshots, observations);
	const doctorStatuses = settings.connections.map((connection) => {
		const runtime = registry.get(connection.runtime);
		const obs = observations.get(connection.id);
		const snap = snapshots.get(connection.id);
		const authOk =
			runtime !== null &&
			(!connectionRequiresAuth(connection, runtime) ||
				auth.statusForConnection(resolveAuthConnection(connection, runtime), { includeFallback: false }).available);
		const probeOk = obs?.probe.ok ?? null;
		const endpoints = obs?.probe.modelEndpoints ?? snap?.modelEndpoints ?? null;
		return {
			connection,
			available: authOk && probeOk !== false,
			health: { status: probeOk === true ? "healthy" : probeOk === false ? "down" : "unknown" },
			probeModelCapabilities: obs?.probe.modelCapabilities ?? snap?.modelCapabilities ?? null,
			...(endpoints !== null ? { discoveredModelEndpoints: endpoints } : {}),
			discoveredModels:
				obs?.probe.ok && obs.advertised.length > 0 ? obs.advertised : (snap?.models ?? connection.wireModels ?? []),
			discoveredModelStates: obs?.probe.modelStates ?? null,
		};
	});
	const plan = planRoutes({
		settings: settings as RouteSettingsView & PancodeSettings,
		statuses: doctorStatuses,
		// The recipes `pancode routes` plans with, so the route rows below know each one's class (#42).
		agents: discoverAgentRecipes(loadSkills, process.cwd())
			.map(normalizeAgentSpec)
			.filter(isUserVisibleAgent)
			.map((spec) => ({ id: spec.id, wants: spec.latencyClass, capabilityClass: spec.capabilityClass })),
		runtimeFor: (id) => registry.get(id),
	});
	const effectiveLayers = overlayRouteLayer(routeLayersOf(settings, { includeDefault: false }), {
		scope: "default",
		table: plan.table,
	});
	const unusable = withJudgeTrust(settings.connections, routeUnusableForInventory(plan.inventory));
	const explicitAgents = new Set<string>();
	for (const layer of effectiveLayers) {
		for (const table of [layer.table, ...(layer.set ? [layer.set.table] : [])]) {
			for (const key of Object.keys(table.routes)) {
				if (!RESERVED_ROUTE_NAMES.has(key)) explicitAgents.add(key);
			}
		}
	}
	const roleSpecs: RoleSpec[] = [
		MAIN_ROLE,
		...SIDE_ROLES,
		...ROLE_WANTS.map((want) => agentRole(`agents.${want}`, want)),
		...[...explicitAgents].sort().map((id) => agentRole(id, "balanced")),
	];
	const optionalUnrouted = new Set(["decide", "embed", "vision"]);
	const activeResolved: Array<{ role: string; target: RouteTarget }> = [];
	const routeRows: DoctorFinding[] = [];
	for (const spec of roleSpecs) {
		const resolution = resolveRoute(spec, {
			layers: effectiveLayers,
			unusable,
			defaultModel: defaultModelLookup(settings),
		});
		const hasExplicitSkip = resolution.steps.some((step) => step.skipped !== null && step.scope !== "default");
		const warn = (resolution.status === "unrouted" && !optionalUnrouted.has(spec.id)) || hasExplicitSkip;
		routeRows.push({
			ok: true,
			level: warn ? "warn" : "info",
			name: `route ${spec.id}`,
			detail: explainRoute(resolution)
				.map((line) => line.trim())
				.join("; "),
		});
		if (resolution.status === "routed" && resolution.targets[0] !== undefined) {
			activeResolved.push({
				role: spec.id,
				target: targetWithDefaultModel(settings, resolution.targets[0]),
			});
		}
	}
	const swapWarnings: DoctorFinding[] = findSingleModelSwapWarnings(activeResolved, plan.inventory).map((warning) => ({
		ok: true,
		level: "warn",
		name: "route swap",
		detail: warning.message,
	}));
	return [
		...findings,
		...(compWin ? [compWin] : []),
		...routeRows,
		...swapWarnings,
		...(await systemOneFindings(registry, findings, observations)),
	];
}
