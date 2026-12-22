// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Side-role route resolution and fallback chain walking (maintainer, 2026-12-10).
 *
 * Every side call resolves through `resolveSideRoute` (`routeOf(settings, SIDE_ROLES[...], sideRouteUnusable)`):
 * `status: "off"` or `"unrouted"` turns the role off with one notice printing `explainRoute`.
 *
 * PanCode sends to a model a probe saw absent or loading, since the gateway loads it on request; a residency guard
 * that answers 409 `model_not_resident:` or 503 `residency_unknown`, or a gateway rejecting an unknown model
 * (`isColdRouteFailure`), is walked through one chain walker (`walkSideRouteChain`), and so is a target that could not
 * take the call at all (`isRouteFailure`: unreachable, refusing the caller, or refused by PanCode). When `targets` has
 * another usable entry (explicit fallback chain, or implicit `main` for waited-on roles `judge` and `compaction`), the
 * walker announces one `route-fallback` notice with the step text and tries it. When no target remains, a cold role
 * stops loudly on that slot until a residency probe reports the model resident, and resumes with one notice. No role
 * changes route in silence.
 */
import { isColdRouteFailure, isRouteFailure, markColdRouteFailure } from "../../core/call-failure.js";
import type { ModelTier } from "../../core/model-tier.js";
import { lacksVerbWords } from "../../core/route-jobs.js";
import {
	type RouteSettingsView,
	type RouteUnusable,
	routeOf,
	targetWithDefaultModel,
	withJudgeTrust,
} from "../../core/route-layers.js";
import {
	explainRoute,
	formatRouteTarget,
	MAIN_ROLE,
	type RoleSpec,
	type RoleVerb,
	type RouteResolution,
	type RouteTarget,
	SIDE_ROLES,
} from "../../core/routes.js";
import { findBuiltinRuntimeBootMetadata, type RuntimeBootMetadata } from "../../core/runtimes/boot-manifest.js";
import type { SideSurfaceRole } from "../../core/side-surfaces.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import type { CallRouteOrigin } from "../../core/telemetry/schemas.js";
import { declareRuntimeNoticeProducer } from "../../engine/apis/residency.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import { hintCapabilities, mergeCapabilities } from "./capabilities.js";
import { capabilitiesFromCatalogModel, getCatalogModelForRuntime } from "./catalog.js";
import type { ConnectionStatus, ProvidersContract } from "./contract.js";
import { acceptsImageInput, supportsVisionSidecarRuntime, visionSidecarRuntimeRefusal } from "./image-input.js";
import { resolveModelCapabilities } from "./model-capabilities.js";
import { hasLiveModelCatalog, liveCatalogListsModel, modelResidencyForStatus } from "./model-discovery.js";
import { classifyModelId } from "./model-role-map.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";
import type { RuntimeDescriptor } from "./types/runtime-descriptor.js";

export type SideRoleId = SideSurfaceRole;

const ROLE_NAMES: Readonly<Record<SideRoleId, string>> = {
	memory: "Memory",
	compaction: "Compaction",
	judge: "Safety judge",
	triage: "Triage",
	title: "Session title",
	suggest: "Next-prompt suggestions",
	vision: "Vision",
	decide: "System One",
	embed: "Semantic embeddings",
	comms: "Comms manager",
};

interface StoppedSlot {
	connectionId: string;
	runtimeId: string;
	modelId: string;
	cause: string;
	/** Stopped because the connection was unavailable or down, so a probe that finds it reachable releases it. */
	releasesWhenReachable: boolean;
	/** The roles stopped on this slot, each announced once. */
	roles: Set<SideRoleId>;
}

const stoppedSlots = new Map<string, StoppedSlot>();
/** Refusals `assertSideTargetAvailable` made because the connection was unavailable or down, not the model cold. */
const unreachableRefusals = new WeakSet<object>();
/** When route resolution last asked for a probe of each skipped connection, on the monotonic clock. */
const resolutionReprobes = new Map<string, number>();
// Throttle resolution probes per skipped connection, independently of dispatch retry cooldown.
const RESOLUTION_REPROBE_INTERVAL_MS = 30_000;
/** `connection\0model\0session\0role\0target` for each fallback already announced. */
const announcedFallbacks = new Set<string>();
/** Last inactive (`off` / `unrouted`) explanation announced per role, so each change prints once. */
const announcedInactive = new Map<SideRoleId, string>();
const reprobing = new Set<string>();

const emitColdRouteNotice = declareRuntimeNoticeProducer("cold-route", [
	"route-stopped",
	"route-resumed",
	"route-fallback",
]);

type ColdRouteProviders = Pick<ProvidersContract, "list" | "probeConnection">;
type SideRouteProviders = Partial<
	Pick<ProvidersContract, "list" | "getConnection" | "getRuntime" | "knowledgeBase" | "probeConnection">
>;

const slotKey = (connectionId: string, modelId: string): string => `${connectionId}\u0000${modelId}`;
const runtimeIdFor = (providers: Pick<ProvidersContract, "list">, connectionId: string): string =>
	providers.list().find((entry) => entry.connection.id === connectionId)?.connection.runtime ?? "unknown";

/** One resolved target in a side role's chain, with its effective model and journal route origin. */
export interface ResolvedSideTarget {
	readonly target: RouteTarget;
	/** Effective wire model id (`target.model ?? connection.defaultModel ?? null`). */
	readonly model: string | null;
	/** Model tier inferred from the resolved model id by `classifyModelId`, or null when unclassifiable. */
	readonly classifiedTier?: ModelTier | null;
	/** 0-based position in `resolution.targets`. */
	readonly index: number;
	/** Provenance written on `call.started.route`. */
	readonly origin: CallRouteOrigin;
	/** True when `resolveRoute` appended `main` implicitly because `spec.fallsBackToMain` is true. */
	readonly implicit: boolean;
	/** Human-readable step text from the winning step. */
	readonly stepText: string;
}

export interface SideRouteResolution {
	readonly role: SideRoleId;
	readonly spec: RoleSpec;
	readonly status: RouteResolution["status"];
	readonly targets: ReadonlyArray<ResolvedSideTarget>;
	readonly resolution: RouteResolution;
	readonly explanation: ReadonlyArray<string>;
}

function sideRoleSpec(roleId: SideRoleId): RoleSpec {
	const spec = SIDE_ROLES.find((entry) => entry.id === roleId);
	if (spec === undefined) throw new Error(`unknown side role '${roleId}'`);
	return spec;
}

function runtimeImplementsVerb(
	runtime: RuntimeDescriptor | null,
	bootMeta: RuntimeBootMetadata | null,
	connection: Pick<ConnectionDescriptor, "runtime" | "capabilities">,
	verb: RoleVerb,
): boolean {
	if (verb === "chat") {
		if (runtime !== null) return runtime.defaultCapabilities?.chat !== false || connection.capabilities?.chat === true;
		if (bootMeta === null) return false;
		return (
			connection.capabilities?.chat === true || !["systemone", "llamacpp-embed", "llamacpp-rerank"].includes(bootMeta.id)
		);
	}
	if (verb === "decide") {
		return runtime !== null
			? runtime.decide !== undefined || runtime.defaultCapabilities?.decisions === true
			: bootMeta?.decides === true;
	}
	if (runtime !== null) {
		return (
			runtime.embed !== undefined ||
			runtime.defaultCapabilities?.embeddings === true ||
			runtime.id === "llamacpp-embed" ||
			runtime.id === "litellm"
		);
	}
	return connection.runtime === "llamacpp-embed" || connection.runtime === "litellm";
}

/** Settings view needed by side-route resolution: connections carry their runtime and optional capabilities. */
export type SideRouteSettingsView = Omit<RouteSettingsView, "connections"> & {
	readonly connections: ReadonlyArray<ConnectionDescriptor>;
};

/**
 * Shared `unusable` predicate for side-call route resolution: verifies the connection is configured and available,
 * its runtime implements one of the role's verbs, tool support is not ruled out for a `tools` role, and for `vision`
 * that image input is not ruled out.
 */
function sideRouteUnusable(providers: SideRouteProviders | undefined, settings: SideRouteSettingsView): RouteUnusable {
	const statusById = new Map((providers?.list?.() ?? []).map((entry) => [entry.connection.id, entry]));
	return (target: RouteTarget, role: RoleSpec): string | null => {
		const connection =
			providers?.getConnection?.(target.connection) ??
			settings.connections.find((entry) => entry.id === target.connection) ??
			null;
		if (connection === null) return `connection ${target.connection} is not configured`;
		const status = statusById.get(target.connection);
		if (status !== undefined && (!status.available || status.health?.status === "down")) {
			// A role stopped on this connection is skipped here before `refuseStoppedSlot` can ask for the probe that
			// releases it, so ask from here, at most once per interval: route reads repeat for unrelated roles too.
			if (providers?.probeConnection !== undefined && hasStoppedSlot(target.connection)) {
				const now = performance.now();
				const last = resolutionReprobes.get(target.connection);
				if (last === undefined || now - last >= RESOLUTION_REPROBE_INTERVAL_MS) {
					resolutionReprobes.set(target.connection, now);
					reprobe({ probeConnection: providers.probeConnection }, target.connection);
				}
			}
		}
		if (status !== undefined) {
			if (!status.available) {
				return status.reason
					? `connection ${target.connection} is unavailable: ${status.reason}`
					: `connection ${target.connection} is unavailable`;
			}
			if (status.health?.status === "down") {
				return status.health.lastError
					? `connection ${target.connection} is down: ${status.health.lastError}`
					: `connection ${target.connection} is down`;
			}
		}
		const runtime = providers?.getRuntime?.(connection.runtime) ?? null;
		const bootMeta = findBuiltinRuntimeBootMetadata(connection.runtime);
		if (runtime === null && bootMeta === null) return `runtime ${connection.runtime} is not registered`;
		if (role.verbs.length > 0 && !role.verbs.some((verb) => runtimeImplementsVerb(runtime, bootMeta, connection, verb))) {
			return `connection ${target.connection} (${connection.runtime}) ${lacksVerbWords(role)}`;
		}
		if (role.tools) {
			const wireModel = target.model ?? connection.defaultModel ?? null;
			let toolsSupported: boolean;
			if (status?.capabilities !== undefined) {
				toolsSupported = resolveModelCapabilities(
					{ ...status, connection, ...(!status.runtime && runtime !== null ? { runtime } : {}) },
					wireModel,
					null,
				).tools;
			} else if (connection.capabilities?.tools === false) {
				toolsSupported = false;
			} else if (runtime !== null) {
				const catalogModel = wireModel !== null ? getCatalogModelForRuntime(runtime.id, wireModel, connection) : undefined;
				const base = capabilitiesFromCatalogModel(runtime.defaultCapabilities, catalogModel, runtime.id);
				toolsSupported = mergeCapabilities(base, null, null, connection.capabilities ?? null).tools;
			} else {
				toolsSupported = true;
			}
			if (!toolsSupported) {
				return `connection ${target.connection}${wireModel ? `/${wireModel}` : ""} does not support tools`;
			}
		}
		if (role.images) {
			if (!supportsVisionSidecarRuntime(connection.runtime)) {
				return visionSidecarRuntimeRefusal(target.connection, connection.runtime);
			}
			const wireModel = target.model ?? connection.defaultModel ?? null;
			if (connection.capabilities?.vision === false) {
				return `connection ${target.connection} does not support image input`;
			}
			const probeCaps = wireModel !== null ? status?.probeModelCapabilities?.[wireModel] : undefined;
			if (probeCaps?.vision === false) return `model ${wireModel} does not support image input`;
			const probed =
				status !== undefined && status.health?.lastCheckAt !== null && status.health?.lastCheckAt !== undefined;
			const kbVision =
				wireModel !== null && providers?.knowledgeBase
					? hintCapabilities(providers.knowledgeBase.lookup(wireModel, runtime?.id ?? connection.runtime)?.entry)?.vision
					: undefined;
			if (kbVision === false && probeCaps?.vision !== true && connection.capabilities?.vision !== true) {
				return `model ${wireModel} does not support image input`;
			}
			const sameModelStatus =
				wireModel === null || wireModel === (status?.probeModelId ?? connection.defaultModel ?? null);
			const explicitVision =
				connection.capabilities?.vision === true ||
				probeCaps?.vision === true ||
				kbVision === true ||
				(probed && sameModelStatus && status.capabilities?.vision === true);
			if (!explicitVision) {
				const catalogModel =
					runtime !== null && wireModel !== null ? getCatalogModelForRuntime(runtime.id, wireModel, connection) : undefined;
				const vision = probed && sameModelStatus && status.capabilities?.vision === false ? false : undefined;
				if (
					!acceptsImageInput({
						vision,
						modelInput: catalogModel?.input ?? (probed ? [] : ["image"]),
						runtimeId: runtime?.id ?? connection.runtime,
					})
				) {
					return `connection ${target.connection}${wireModel ? `/${wireModel}` : ""} does not support image input`;
				}
			}
		}
		return null;
	};
}

/**
 * Resolve one side role through `routeOf(settings, SIDE_ROLES[...], sideRouteUnusable)`.
 * When `announce` is true (default) and the role resolves `off` or `unrouted`, emits one notice printing `explainRoute`.
 */
export function resolveSideRoute(
	providers: SideRouteProviders | undefined,
	settings: SideRouteSettingsView,
	role: SideRoleId,
	options: { announce?: boolean; bus?: Pick<TelemetryHub, "emit"> | null } = {},
): SideRouteResolution {
	const spec = sideRoleSpec(role);
	const unusable = withJudgeTrust(settings.connections, sideRouteUnusable(providers, settings));
	let resolution = routeOf(settings, spec, unusable);
	// A waited-on role (`fallsBackToMain`: judge, compaction) falls back to `main` when no secondary target is routed
	// (single-model setups or layers with no defaults), unless explicitly turned `off`.
	if (spec.fallsBackToMain && resolution.status === "unrouted") {
		const mainRes = routeOf(settings, MAIN_ROLE, unusable);
		const main = mainRes.targets[0] ?? null;
		if (main !== null && unusable(main, spec) === null) {
			const mainStep = mainRes.steps.find((step) => step.skipped === null);
			const origin = {
				scope: mainStep?.scope ?? "default",
				key: mainStep?.key ?? "main",
				...(mainStep?.set !== undefined ? { set: mainStep.set } : {}),
			};
			resolution = {
				...resolution,
				status: "routed",
				// The role named no thinking level, so it keeps its own instead of taking main's.
				targets: [{ ...main, thinkingLevel: null }],
				steps: [...resolution.steps, { ...origin, target: "main", skipped: null, implicit: true }],
			};
		}
	}
	const explanation = explainRoute(resolution);
	const acceptedSteps = resolution.steps.filter((step) => step.skipped === null);
	const targets: ResolvedSideTarget[] = resolution.targets.map((rawTarget, index) => {
		const resolvedTarget = targetWithDefaultModel(settings, rawTarget);
		const step = acceptedSteps[index];
		const origin: CallRouteOrigin = {
			scope: step?.scope ?? "default",
			key: step?.key ?? role,
			...(step?.set !== undefined ? { set: step.set } : {}),
			index,
		};
		const sourceLabel = `${origin.scope}: ${origin.key}${origin.set !== undefined ? ` in set ${origin.set}` : ""}`;
		const stepText = `${sourceLabel} -> ${formatRouteTarget(resolvedTarget)}${step?.implicit ? " (main fallback)" : ""}`;
		return {
			target: resolvedTarget,
			model: resolvedTarget.model,
			classifiedTier: resolvedTarget.model !== null ? (classifyModelId(resolvedTarget.model)?.tier ?? null) : null,
			index,
			origin,
			implicit: step?.implicit === true,
			stepText,
		};
	});
	if (options.announce !== false) {
		const inactive = resolution.status === "off" || resolution.status === "unrouted";
		const [head] = targets;
		// Every route the role was given was passed over and it runs on main instead: a route change, said once.
		const mainInstead =
			head?.implicit === true && targets.length === 1 && resolution.steps.some((step) => step.skipped !== null)
				? head
				: null;
		if (inactive || mainInstead !== null) {
			const message =
				mainInstead === null
					? explanation.join("\n")
					: [
							`${ROLE_NAMES[role]} falls back to the main route ${formatRouteTarget(mainInstead.target)}:`,
							...explanation.slice(1),
						].join("\n");
			const key = `${mainInstead === null ? resolution.status : "main"}\u0000${message}`;
			if (announcedInactive.get(role) !== key) {
				announcedInactive.set(role, key);
				const connectionId = mainInstead?.target.connection;
				emitColdRouteNotice(
					{
						kind: mainInstead === null ? "route-stopped" : "route-fallback",
						level: resolution.status === "off" ? "info" : "warning",
						message,
						connectionId: connectionId ?? "none",
						runtimeId:
							connectionId === undefined
								? "none"
								: (settings.connections.find((entry) => entry.id === connectionId)?.runtime ?? "unknown"),
						model: mainInstead === null ? "none" : (mainInstead.model ?? "default"),
					},
					options.bus ?? undefined,
				);
			}
		} else {
			announcedInactive.delete(role);
		}
	}
	return { role, spec, status: resolution.status, targets, resolution, explanation };
}

/** True when a connection's runtime implements the `decide` verb. */
export function connectionImplementsDecide(
	providers: Partial<Pick<ProvidersContract, "getRuntime">> | undefined,
	connection: Pick<ConnectionDescriptor, "runtime">,
): boolean {
	return runtimeImplementsVerb(
		providers?.getRuntime?.(connection.runtime) ?? null,
		findBuiltinRuntimeBootMetadata(connection.runtime),
		connection,
		"decide",
	);
}

/** A cold failure for a connection that could not be reached, which a reachable probe releases (`releaseResidentColdRoutes`). */
function unreachable(message: string): Error {
	const error = markColdRouteFailure(new Error(message));
	unreachableRefusals.add(error);
	return error;
}

/** Whether a role is stopped on any slot of this connection. */
function hasStoppedSlot(connectionId: string): boolean {
	for (const stopped of stoppedSlots.values()) {
		if (stopped.connectionId === connectionId) return true;
	}
	return false;
}

/**
 * Throw a cold-route failure when the connection's live status shows it unavailable, down, or missing `wireModelId`
 * from its live catalog, so the chain walker can advance or stop loudly before sending a request. A slot stopped on an
 * unavailable or down connection resumes on the first probe that finds the connection reachable, since most runtimes
 * never report the residency that releases a cold model.
 */
export function assertSideTargetAvailable(
	providers: Pick<ProvidersContract, "list">,
	connectionId: string,
	wireModelId: string,
): void {
	const status = providers.list().find((entry) => entry.connection.id === connectionId);
	if (!status) return;
	if (!status.available) throw unreachable(status.reason || `connection '${connectionId}' is unavailable`);
	if (status.health?.status === "down")
		throw unreachable(status.health.lastError || `connection '${connectionId}' is down`);
	if (hasLiveModelCatalog(status) && !liveCatalogListsModel(status, wireModelId)) {
		throw markColdRouteFailure(new Error(`unknown model: ${wireModelId}`));
	}
}

/** The longest a gateway that loads a model on request may hold that request before forwarding it (maintainer, 2026-12-10). */
const MODEL_LOAD_ALLOWANCE_MS = 60_000;

/**
 * What a side call adds to its deadline because the gateway may load its model for it: a minute when the connection's
 * latest probe saw the model absent or loading, none when it saw it loaded or reports no residency for it.
 */
export function modelLoadAllowanceMs(
	providers: Pick<ProvidersContract, "list">,
	connectionId: string,
	modelId: string,
): number {
	const status = providers.list().find((entry) => entry.connection.id === connectionId);
	const residency = modelResidencyForStatus(status, modelId);
	return residency === "absent" || residency === "loading" ? MODEL_LOAD_ALLOWANCE_MS : 0;
}

/** The refusal's first line; a gateway's text can carry credentials or terminal controls. */
function coldCause(error: unknown): string {
	const raw =
		error instanceof Error
			? error.message
			: typeof error === "object" && error !== null && "errorMessage" in error
				? String(error.errorMessage)
				: String(error);
	const text = redactSecretString(raw).split("\n", 1)[0] ?? "";
	return text.replace(/\p{Cc}/gu, "?").slice(0, 240) || "model not resident";
}

/** Re-read the connection in the background, metadata only and one read at a time, so a model loaded since is seen. */
function reprobe(providers: Pick<ProvidersContract, "probeConnection">, connectionId: string): void {
	if (reprobing.has(connectionId)) return;
	reprobing.add(connectionId);
	void providers
		.probeConnection(connectionId, { reasoning: false, fresh: true })
		.catch(() => null)
		.finally(() => reprobing.delete(connectionId));
}

/**
 * Refuse a slot a role stopped on before a byte leaves, with an error `isColdRouteFailure` reads. A model a probe saw
 * absent or loading is not refused: the gateway loads it on request, which can take a minute. Each refusal re-reads the
 * connection, so the call after a probe that sees the model loaded goes through.
 */
export function refuseStoppedSlot(providers: ColdRouteProviders, connectionId: string, modelId: string): void {
	const stopped = stoppedSlots.get(slotKey(connectionId, modelId));
	if (stopped === undefined) return;
	reprobe(providers, connectionId);
	// A probe that settles at once (a runtime with nothing to ask) may already have released the stop.
	if (stoppedSlots.get(slotKey(connectionId, modelId)) !== stopped) return;
	// The refusal carries the stop's own kind, so a role joining it never turns a reachability stop into a residency one.
	throw stopped.releasesWhenReachable ? unreachable(stopped.cause) : markColdRouteFailure(new Error(stopped.cause));
}

/** Announce once, per slot, session, role and next target, that `role` moves on from a slot that failed it. */
function announceFallback(input: {
	providers: Pick<ProvidersContract, "list">;
	role: SideRoleId;
	connectionId: string;
	modelId: string;
	sessionId?: string | null | undefined;
	target: string;
	stepText?: string | undefined;
	cause: string;
	bus?: Pick<TelemetryHub, "emit"> | null | undefined;
}): void {
	const { role, connectionId, modelId, target } = input;
	const announced = `${slotKey(connectionId, modelId)}\u0000${input.sessionId ?? ""}\u0000${role}\u0000${target}`;
	if (announcedFallbacks.has(announced)) return;
	announcedFallbacks.add(announced);
	const stepSuffix = input.stepText ? ` [${input.stepText}]` : "";
	emitColdRouteNotice(
		{
			kind: "route-fallback",
			level: "warning",
			message: `${ROLE_NAMES[role]} falls back from ${connectionId}/${modelId} to ${target}${stepSuffix}: ${input.cause}.`,
			connectionId,
			runtimeId: runtimeIdFor(input.providers, connectionId),
			model: modelId,
		},
		input.bus ?? undefined,
	);
}

/**
 * Decide and announce what `role` does about a failed cold slot. When another target exists in the chain
 * (`hasNextTarget`, or `RoleSpec.fallsBackToMain` by default), emits one `route-fallback` notice naming the step and
 * answers `fallback`. Otherwise stops the slot until a residency probe reports the model resident and emits one
 * `route-stopped` error notice.
 */
export function coldRouteDecision(input: {
	providers: Pick<ProvidersContract, "list">;
	role: SideRoleId;
	connectionId: string;
	modelId: string;
	error: unknown;
	/** The session a fallback is announced to once; null announces once for the process. */
	sessionId?: string | null;
	/** The next target a fallback role tries instead, as `connection/model`. */
	fallbackTo?: string;
	/** The winning step text from `resolveSideRoute`, included in the `route-fallback` notice. */
	stepText?: string;
	/** Whether the resolved chain has another target to walk to; defaults to `RoleSpec.fallsBackToMain`. */
	hasNextTarget?: boolean;
	bus?: Pick<TelemetryHub, "emit"> | null;
}): "stop" | "fallback" {
	const { role, connectionId, modelId } = input;
	const name = ROLE_NAMES[role];
	const runtimeId = runtimeIdFor(input.providers, connectionId);
	const key = slotKey(connectionId, modelId);
	const cause = coldCause(input.error);
	const slot = `${connectionId}/${modelId}`;
	const canFallback = input.hasNextTarget ?? sideRoleSpec(role).fallsBackToMain;
	if (canFallback) {
		announceFallback({
			providers: input.providers,
			role,
			connectionId,
			modelId,
			sessionId: input.sessionId,
			target: input.fallbackTo ?? "next target",
			stepText: input.stepText,
			cause,
			bus: input.bus,
		});
		return "fallback";
	}
	let stopped = stoppedSlots.get(key);
	const unreachableError =
		typeof input.error === "object" && input.error !== null && unreachableRefusals.has(input.error);
	if (stopped === undefined) {
		stopped = {
			connectionId,
			runtimeId,
			modelId,
			cause,
			releasesWhenReachable: unreachableError,
			roles: new Set(),
		};
		stoppedSlots.set(key, stopped);
	} else if (!unreachableError) {
		// A cold model joining an unreachable stop needs residency evidence too.
		stopped.releasesWhenReachable = false;
	}
	if (!stopped.roles.has(role)) {
		stopped.roles.add(role);
		const resumes = stopped.releasesWhenReachable
			? `a probe of ${connectionId} finds it reachable`
			: `a residency probe of ${connectionId} reports the model loaded`;
		emitColdRouteNotice(
			{
				kind: "route-stopped",
				level: "error",
				message: `${name} stopped on ${slot}: ${stopped.cause}. ${name} sends nothing to that slot and does not fall back to the chat route; it resumes once ${resumes}, and skipped ${role} steps ask for one.`,
				connectionId,
				runtimeId,
				model: modelId,
			},
			input.bus ?? undefined,
		);
	}
	return "stop";
}

export interface WalkSideRouteOptions<T> {
	readonly providers: ColdRouteProviders;
	readonly role: SideRoleId;
	readonly resolution: SideRouteResolution;
	readonly sessionId?: string | null;
	readonly signal?: AbortSignal;
	readonly bus?: Pick<TelemetryHub, "emit"> | null;
	/** Execute one target in the chain; a cold or route failure (or an error `extraAdvanceReason` matches) advances. */
	readonly run: (entry: ResolvedSideTarget, meta: { isFallback: boolean; previous?: ResolvedSideTarget }) => Promise<T>;
	/**
	 * Optional extra advance predicate beyond `isColdRouteFailure` and `isRouteFailure` (for example compaction window
	 * overflow).
	 * Returning a non-null reason string advances to the next accepted target and announces `route-fallback`.
	 */
	readonly extraAdvanceReason?: (error: unknown, entry: ResolvedSideTarget) => string | null;
	/**
	 * Optional filter for candidate fallback targets (for example compaction requiring a larger context window).
	 * `unreachable` says the previous target could not take the call at all, cold or failed.
	 */
	readonly acceptNext?: (
		next: ResolvedSideTarget,
		previous: ResolvedSideTarget,
		error: unknown,
		unreachable: boolean,
	) => boolean | Promise<boolean>;
	/** Invoked immediately before trying a fallback target. */
	readonly onFallback?: (next: ResolvedSideTarget, previous: ResolvedSideTarget, reason: string) => void;
}

/**
 * Walk `resolution.targets` in order. On a failure `isColdRouteFailure` or `isRouteFailure` classifies (or
 * `extraAdvanceReason` matches), advance to the next accepted entry of `targets` and emit one `route-fallback` notice
 * with its step text. When no entry remains on a cold failure, stop the role loudly on that slot via
 * `coldRouteDecision` and rethrow; any other failure with no entry left is rethrown as it is.
 */
export async function walkSideRouteChain<T>(options: WalkSideRouteOptions<T>): Promise<T> {
	const { providers, role, resolution, sessionId, signal, bus } = options;
	const { targets } = resolution;
	if (resolution.status !== "routed" || targets.length === 0) {
		throw new Error(resolution.explanation[0] ?? `${ROLE_NAMES[role]} has no usable route`);
	}
	let index = 0;
	let previous: ResolvedSideTarget | undefined;
	while (index < targets.length) {
		const entry = targets[index] as ResolvedSideTarget;
		const wireModel = entry.model ?? "default";
		try {
			// A role's own non-implicit slot honors prior stops before a byte leaves; an implicit main fallback never does.
			if (!entry.implicit) refuseStoppedSlot(providers, entry.target.connection, wireModel);
			return await options.run(entry, { isFallback: index > 0, ...(previous !== undefined ? { previous } : {}) });
		} catch (error) {
			if (signal?.aborted) throw error;
			const cold = isColdRouteFailure(error);
			// A cause the caller names is the specific one, so its own rule picks the next target: the engine files a
			// provider's complaint that carries no status under transport, which would read as an unreachable target.
			const extraReason = cold ? null : (options.extraAdvanceReason?.(error, entry) ?? null);
			const unreachable = cold || (extraReason === null && isRouteFailure(error));
			if (!unreachable && extraReason === null) throw error;

			let nextIndex = -1;
			for (let candidateIndex = index + 1; candidateIndex < targets.length; candidateIndex += 1) {
				const candidate = targets[candidateIndex] as ResolvedSideTarget;
				const accepted =
					options.acceptNext === undefined ? true : await options.acceptNext(candidate, entry, error, unreachable);
				if (accepted) {
					nextIndex = candidateIndex;
					break;
				}
			}

			if (nextIndex !== -1) {
				const next = targets[nextIndex] as ResolvedSideTarget;
				const cause = extraReason ?? coldCause(error);
				announceFallback({
					providers,
					role,
					connectionId: entry.target.connection,
					modelId: wireModel,
					sessionId,
					target: `${next.target.connection}/${next.model ?? "default"}`,
					stepText: next.stepText,
					cause,
					bus,
				});
				options.onFallback?.(next, entry, cause);
				previous = entry;
				index = nextIndex;
				continue;
			}

			if (cold && !entry.implicit) {
				coldRouteDecision({
					providers,
					role,
					connectionId: entry.target.connection,
					modelId: wireModel,
					error,
					...(sessionId !== undefined ? { sessionId } : {}),
					hasNextTarget: false,
					...(bus !== undefined ? { bus } : {}),
				});
			}
			throw error;
		}
	}
	throw new Error(resolution.explanation[0] ?? `${ROLE_NAMES[role]} exhausted its route chain`);
}

/**
 * Release what a live probe of a connection reports resident: the roles stopped on each such slot resume with one notice,
 * and a fallback onto another target is announced again if the slot goes cold again. A slot stopped because the
 * connection was unreachable resumes as soon as the probe finds it available and not down.
 */
export function releaseResidentColdRoutes(
	status: Pick<ConnectionStatus, "connection" | "discoveredModelStates" | "available" | "health">,
): void {
	const connectionId = status.connection.id;
	const resident = (modelId: string): boolean => modelResidencyForStatus(status, modelId) === "resident";
	const reachable = status.available && status.health?.status !== "down";
	for (const announced of announcedFallbacks) {
		const [connection, modelId] = announced.split("\u0000");
		if (connection === connectionId && modelId !== undefined && resident(modelId)) announcedFallbacks.delete(announced);
	}
	for (const [key, stopped] of stoppedSlots) {
		if (stopped.connectionId !== connectionId) continue;
		const released = resident(stopped.modelId) ? "is resident again" : null;
		const back = released ?? (stopped.releasesWhenReachable && reachable ? "is reachable again" : null);
		if (back === null) continue;
		stoppedSlots.delete(key);
		const names = [...stopped.roles].map((role, index) =>
			index === 0 ? ROLE_NAMES[role] : ROLE_NAMES[role].toLowerCase(),
		);
		emitColdRouteNotice({
			kind: "route-resumed",
			level: "info",
			message: `${names.join(" and ")} resumed: ${connectionId}/${stopped.modelId} ${back}.`,
			connectionId,
			runtimeId: stopped.runtimeId,
			model: stopped.modelId,
		});
	}
}
