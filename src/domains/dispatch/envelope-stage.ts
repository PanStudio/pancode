// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The envelope and permit stage of a dispatch: the settings snapshot it resolves against, the write mode, the
 * worker's permit and judge state, placement sandbox facts, and the sealed envelope with its static head.
 */

import { resolve as resolvePath } from "node:path";
import { bashShellPath } from "../../core/bash-shell.js";
import { projectConnectionOrigin } from "../../core/project-connection-urls.js";
import {
	sandboxAvailability,
	sandboxNetworkIsolation,
	sandboxNetworkIsolationProbe,
	sandboxUsable,
} from "../../core/sandbox/availability.js";
import type { SandboxAvailability } from "../../core/sandbox/types.js";
import { isHarnessExtensionToolName, isMcpToolName, type ToolName, ToolNames } from "../../core/tool-names.js";
import { runtimeAttachesGateway } from "../../core/tool-surface.js";
import { turnDelegatesTool, turnDeniesTool } from "../../core/turn-constraints.js";
import { isClaudeSdkTool } from "../../engine/claude/tool-safety.js";
import { attestedToolSchemaSignature } from "../../engine/worker-tools.js";
import { type AutonomyLevel, admissionAutonomy, effectiveYoloConfinement } from "../../lib/autonomy/autonomy.js";
import { networkToolsDisabled } from "../../tools/network-policy.js";
import { type CheckoutRootLookup, gitCheckoutRoot } from "../../tools/task-worktree.js";
import type { AgentRecipe } from "../agents/recipe.js";
import { INTERNAL_HELPER_RESULT_KINDS } from "../agents/result-contract.js";
import { isHoareResultContract } from "../agents/result-contract-types.js";
import type { normalizeAgentSpec } from "../agents/spec.js";
import type { ConfigContract } from "../config/contract.js";
import { enabledHarnessExtensionToolNames } from "../extensions/command-tools.js";
import { type RuntimeDescriptor, runtimeEnforcement } from "../providers/index.js";
import { roleHeldTools } from "../safety/index.js";
import {
	mainGrantsUnavailable,
	resolveWorkerPermit,
	type WorkerMcpAttestation,
	type WorkerPermit,
} from "../safety/worker-permit.js";
import type { DispatchAdmissionStage } from "./admission-scope.js";
import { connectionToolCapability, type ResolvedConnection } from "./connection-resolution.js";
import type { DispatchRequest } from "./contract.js";
import {
	type EnvelopeInput,
	envelopeApproval,
	envelopeToolNames,
	resolveWorkerEnvelope,
	resolveWriteMode,
	type WithheldCapability,
	type WorkerEnvelope,
} from "./envelope.js";
import { dispatchResultContract } from "./execution-role.js";
import { fleetHostSandboxAvailability } from "./fleet-preflight.js";
import { effectiveWorkerPermissionMode, judgeWithheldCause } from "./grant-authority.js";
import { assertWorkerIsolationAdmitted } from "./model-route-binding.js";
import { requestedWriteNone, resolveRunRole } from "./obligation.js";
import type { DispatchPathScope } from "./path-scope.js";
import type { FleetPlacementPreview } from "./placement.js";
import { canonicalContextAttached } from "./worker-dynamic-prompt.js";

/** The level a worker's permit and ask routing take from the operator's settings: contained yolo is default. */
export function operatorAdmissionAutonomy(
	settings: Readonly<ReturnType<ConfigContract["get"]>> | undefined | null,
): AutonomyLevel {
	return admissionAutonomy(settings?.safety.autonomy ?? "default", effectiveYoloConfinement(settings?.safety));
}

/** The settings snapshot a dispatch resolves against; absent in minimal bundles. */
export type EffectiveSettings = Readonly<ReturnType<ConfigContract["get"]>> | undefined;

/** Only the roots merge back from a rooted run's own worktree (ruling 3). */
export function lifecycleMergeRoots(envelope: WorkerEnvelope): { mergeRoots?: ReadonlyArray<string> } {
	return envelope.write.mode === "worktree" && envelope.write.roots.length > 0
		? { mergeRoots: envelope.write.roots }
		: {};
}

/** The run's envelope with the permit it wraps; preview and run both resolve it here and nowhere else (M7). */
interface DispatchEnvelopeStage {
	envelope: WorkerEnvelope;
	/** `envelopeToolNames(envelope)`: what the worker registers, attests and is told. */
	tools: ReadonlyArray<ToolName>;
	permit: WorkerPermit;
	/** `envelope.write.mode === "none"`. */
	readOnly: boolean;
	/** Why judge-routed asks are denied here, for the one-time scope notice; null when they are not. */
	judgeWithheld: string | null;
	/** The OS sandbox where the worker runs, which the prompt line and the receipt report (`placementSandboxAvailability`). */
	placedSandbox: SandboxAvailability;
}

/**
 * The facts a run's write mode is resolved from. The dispatch wrapper reads them to place an unconfined rooted
 * builder in its own worktree before any lease, and the envelope reads the same ones, so the two never disagree (M7).
 */
export function writeModeInput(input: {
	req: DispatchRequest;
	recipe: AgentRecipe;
	spec: Pick<ReturnType<typeof normalizeAgentSpec>, "capabilityClass">;
	pathScope: DispatchPathScope;
	connection: ResolvedConnection;
	settings: EffectiveSettings;
	placement: FleetPlacementPreview;
	/** The admission's checkout reader; a lone call reads git itself. */
	checkoutRoot?: CheckoutRootLookup;
}): Parameters<typeof resolveWriteMode>[0] {
	const { req } = input;
	const hoare = isHoareResultContract(dispatchResultContract(req, input.recipe));
	const writeNone = requestedWriteNone({
		readOnly: req.readOnly,
		capabilityClass: input.spec.capabilityClass,
		hoareContract: hoare,
		resultContractKind: input.recipe.resultContract?.kind,
	});
	const network = sandboxKeepsHostNetwork(input.settings, hoare);
	return {
		writeNone,
		roots: writeNone ? [] : input.pathScope.writeBoundaries,
		worktree: req.taskWorktree !== undefined || req.worktree === true,
		confinesWrites: placementSandboxFacts(input.connection.runtime.kind, input.settings, input.placement, hoare, network)
			.confinesWrites,
		// Only a run that writes can be placed in a worktree, so only it asks git.
		gitCheckout: !writeNone && (input.checkoutRoot ?? gitCheckoutRoot)(resolvePath(req.cwd ?? process.cwd())) !== null,
		scopeEnforcement: runtimeEnforcement(input.connection.runtime).scopeEnforcement,
	};
}

export function resolveDispatchEnvelopeStage(input: {
	req: DispatchRequest;
	recipe: AgentRecipe;
	spec: ReturnType<typeof normalizeAgentSpec>;
	admission: DispatchAdmissionStage;
	connection: ResolvedConnection;
	settings: EffectiveSettings;
	/** `settings` with the main session's live autonomy, which the permit is resolved under. */
	liveSettings: EffectiveSettings;
	pathScope: DispatchPathScope;
	judgeSeated: boolean;
	placement: FleetPlacementPreview;
	/** The admission's checkout reader; a lone call reads git itself. */
	checkoutRoot?: CheckoutRootLookup;
}): DispatchEnvelopeStage {
	const { req, recipe, spec, admission, connection, pathScope } = input;
	const settings = input.liveSettings;
	const hoare = isHoareResultContract(dispatchResultContract(req, recipe));
	const writeNone = requestedWriteNone({
		readOnly: req.readOnly,
		capabilityClass: spec.capabilityClass,
		hoareContract: hoare,
		resultContractKind: recipe.resultContract?.kind,
	});
	// The one role rule over the facts the request was admitted with; `requestRunRole` resolves the same rule at
	// request time, so the journaled role and the route tuple are this role (DESIGN 4.2).
	const role = resolveRunRole({
		gateRole: req.gate?.role,
		capabilityClass: spec.capabilityClass,
		readOnly: writeNone,
	});
	const network = sandboxKeepsHostNetwork(input.settings, hoare);
	const {
		confinesWrites,
		availability: placedAvailability,
		...sandbox
	} = placementSandboxFacts(connection.runtime.kind, input.settings, input.placement, hoare, network);
	// D14: refused here, before the permit, so a preview names the same refusal a launch would.
	const workerIsolation = input.settings?.safety.workerIsolation;
	const isolationNet =
		workerIsolation === "process" && input.placement.host.kind === "local" && sandbox.applies
			? sandboxNetworkIsolation(placedAvailability)
			: null;
	assertWorkerIsolationAdmitted(workerIsolation, {
		connection,
		localPlacement: input.placement.host.kind === "local",
		sandbox: {
			backend: sandbox.applies ? sandbox.backend : "none",
			...(placedAvailability.degraded !== undefined ? { degraded: placedAvailability.degraded } : {}),
			...(isolationNet !== null ? { networkIsolation: isolationNet } : {}),
		},
	});
	const facts: Parameters<typeof resolveWriteMode>[0] = {
		writeNone,
		roots: writeNone ? [] : pathScope.writeBoundaries,
		worktree: req.taskWorktree !== undefined || req.worktree === true,
		confinesWrites,
		gitCheckout: !writeNone && (input.checkoutRoot ?? gitCheckoutRoot)(resolvePath(req.cwd ?? process.cwd())) !== null,
		scopeEnforcement: runtimeEnforcement(connection.runtime).scopeEnforcement,
	};
	const mode = resolveWriteMode(facts);
	const cwd = req.cwd ?? process.cwd();
	const ownLoop = runtimeAttachesGateway(connection.runtime);
	const envelopeInput: Omit<EnvelopeInput, "permitDigest" | "approval"> = {
		role,
		capabilityClass: spec.capabilityClass,
		recipeTools: (recipe.tools ?? []) as ReadonlyArray<ToolName>,
		profiledTools: admission.allowedTools,
		...(admission.toolProfile !== undefined ? { toolProfile: admission.toolProfile } : {}),
		denied: deniedToolNames(req, [
			ToolNames.Gateway,
			...(recipe.tools ?? []),
			...admission.allowedTools,
			...roleHeldTools(role, spec.capabilityClass),
		]),
		delegates: (tool) => turnDelegatesTool(req.turnConstraints, tool),
		ledger: req.ledger !== undefined,
		write: { mode, roots: facts.roots },
		runtime: {
			toolsSupported: connectionToolCapability(connection),
			ownLoop,
			offers: (tool) => connection.runtime.id !== "claude-sdk" || isClaudeSdkTool(tool),
		},
		host: {
			// A hermetic process registers no network plane, and a host with no bash registers no shell (#421), so the
			// worker's registry drops them whatever the recipe declared.
			networkStripped: networkToolsDisabled(),
			shellStripped: bashShellPath() === null,
			confinesWrites,
			harnessTools:
				ownLoop && admission.allowedTools.some(isHarnessExtensionToolName)
					? enabledHarnessExtensionToolNames(cwd)
					: new Set<string>(),
		},
		...(admission.mcp !== undefined ? { mcp: admission.mcp } : {}),
		skills: {
			names: recipe.skills ?? [],
			paths: [...(req.skillPaths ?? []), ...(recipe.boundSkillPaths ?? [])],
			disabled: req.noSkills === true,
			contextAttached: (tools) => canonicalContextAttached(connection.runtime, tools),
		},
		read: {
			roots: pathScope.workingContextPaths,
			outside: [
				...new Set([...(req.externalReadRoot !== undefined ? [req.externalReadRoot] : []), ...(req.extraReadRoots ?? [])]),
			],
		},
		sandbox: workerIsolation === "process" ? { ...sandbox, workerIsolation } : sandbox,
	};
	// The draft settles the tool list the permit is resolved over; its approval block is replaced below.
	const draft = resolveWorkerEnvelope({
		...envelopeInput,
		approval: { autonomy: "default", asks: "deny" },
		permitDigest: "",
	});
	const tools = envelopeToolNames(draft);
	const readOnly = mode === "none";
	const { permit, narrowedToDeny } = resolveDispatchPermit(
		req,
		recipe,
		spec,
		tools,
		readOnly,
		facts.roots,
		settings,
		connection,
		input.judgeSeated,
		admission.mcp,
	);
	const judgeWithheld = judgeWithheldCause(workerJudgeState(settings, connection, input.judgeSeated));
	const approvalWithheld: WithheldCapability[] = [
		...(judgeWithheld !== null
			? [
					{
						capability: "asks:judge",
						reason: "judge-unseated" as const,
						remedy: `${judgeWithheld}; the safety judge answers worker asks in an interactive session at autonomy default with safety.judge.enabled on`,
					},
				]
			: []),
		...(narrowedToDeny
			? [
					{
						capability: "asks:main",
						reason: "main-route-unavailable" as const,
						remedy: "a run started outside the dispatch tool has no main agent waiting on its asks",
					},
				]
			: []),
	];
	const envelope = resolveWorkerEnvelope({
		...envelopeInput,
		approvalWithheld,
		approval: envelopeApproval(permit.allowance, judgeRoutedPermit(permit, settings)),
		permitDigest: permit.digest,
	});
	return {
		envelope,
		tools,
		permit,
		readOnly,
		judgeWithheld,
		placedSandbox: placedAvailability,
	};
}

/** The attempt's immutable permit from recipe, settings, task narrowing and any inherited cap. */
function resolveDispatchPermit(
	req: DispatchRequest,
	recipe: AgentRecipe,
	spec: ReturnType<typeof normalizeAgentSpec>,
	tools: ReadonlyArray<ToolName>,
	readOnly: boolean,
	writeRoots: ReadonlyArray<string>,
	settings: EffectiveSettings,
	connection: ResolvedConnection,
	judgeSeated: boolean,
	mcp?: WorkerMcpAttestation,
): { permit: WorkerPermit; narrowedToDeny: boolean } {
	const resolve = (effectiveReq: DispatchRequest) =>
		resolveDispatchPermitOnce(
			effectiveReq,
			recipe,
			spec,
			tools,
			readOnly,
			writeRoots,
			settings,
			connection,
			judgeSeated,
			mcp,
		);
	const permit = resolve(req);
	// A run started outside the dispatch tool (a slash command, a watchdog, a
	// host helper) has no main agent waiting on it. Its main-routed asks narrow
	// to deny, and the permit on the receipt says so. The safety judge needs no
	// main agent to wait, so a judge-routed permit keeps its route.
	if (
		mainGrantsUnavailable(permit.allowance) &&
		req.mainGrantRoute === undefined &&
		!judgeRoutedPermit(permit, settings)
	) {
		return {
			permit: resolve({ ...req, permitNarrowing: { ...(req.permitNarrowing ?? {}), asks: "deny" } }),
			narrowedToDeny: true,
		};
	}
	return { permit, narrowedToDeny: false };
}

/** What decides whether the safety judge can answer this dispatch's worker asks. */
function workerJudgeState(
	settings: EffectiveSettings,
	connection: ResolvedConnection,
	judgeSeated: boolean,
): Parameters<typeof effectiveWorkerPermissionMode>[0] {
	return {
		mode: settings?.fleet.permissions.mode ?? "deny",
		autonomy: operatorAdmissionAutonomy(settings),
		judgeEnabled: settings?.safety.judge.enabled === true,
		judgeSeated,
		boundGrants: connection.runtime.kind === "http" && runtimeEnforcement(connection.runtime).grantPauseResume,
	};
}

/** True when the main session's safety judge, not the main agent, decides this permit's main-authority asks. */
export function judgeRoutedPermit(permit: WorkerPermit, settings: EffectiveSettings): boolean {
	return mainGrantsUnavailable(permit.allowance) && settings?.fleet.permissions.mode === "judge";
}

function resolveDispatchPermitOnce(
	req: DispatchRequest,
	recipe: AgentRecipe,
	spec: ReturnType<typeof normalizeAgentSpec>,
	tools: ReadonlyArray<ToolName>,
	readOnly: boolean,
	writeRoots: ReadonlyArray<string>,
	settings: EffectiveSettings,
	connection: ResolvedConnection,
	judgeSeated: boolean,
	mcp?: WorkerMcpAttestation,
): WorkerPermit {
	const contract = dispatchResultContract(req, recipe);
	const hostHelper =
		(spec.audience === "shadow" || spec.audience === "internal") &&
		contract !== undefined &&
		contract !== null &&
		contract.kind !== "mutation-report" &&
		(INTERNAL_HELPER_RESULT_KINDS as readonly string[]).includes(contract.kind);
	const configuredEntry = settings?.connections.find((entry) => entry.id === connection.connection.id);
	const projectDeclared =
		(configuredEntry !== undefined && projectConnectionOrigin(configuredEntry) !== null) ||
		projectConnectionOrigin(connection.connection) !== null;
	const configuredTrust = projectDeclared ? false : configuredEntry?.trustedUnmediated;
	return resolveWorkerPermit({
		agentId: spec.id,
		capabilityClass: spec.capabilityClass,
		tools,
		...(req.turnConstraints !== undefined ? { turnConstraints: req.turnConstraints } : {}),
		readOnly,
		writeRoots,
		...(spec.permissions !== undefined ? { declared: spec.permissions } : {}),
		...(req.permitNarrowing !== undefined ? { narrowing: req.permitNarrowing } : {}),
		...(req.inheritedPermitAllowance !== undefined ? { inherited: req.inheritedPermitAllowance } : {}),
		// Contained yolo hands workers default's permit and routes (ob-yolo D1).
		operatorAutonomy: operatorAdmissionAutonomy(settings),
		mode: effectiveWorkerPermissionMode(workerJudgeState(settings, connection, judgeSeated)),
		hostHelper,
		runtime: {
			id: connection.runtime.id,
			connectionId: connection.connection.id,
			enforcement: runtimeEnforcement(connection.runtime),
			// Read from the effective settings, the operator's configuration, never
			// from anything the request or the model carries. Preserve undefined so
			// trust-by-default runtimes distinguish unset from an explicit false opt-out,
			// and refuse project-declared connections that cannot grant unmediated trust.
			...(configuredTrust !== undefined ? { trustedUnmediated: configuredTrust } : {}),
			...(projectDeclared ? { projectDeclared: true } : {}),
			...(connection.runtime.readOnlySandbox === "os" ? { readOnlySandbox: true } : {}),
		},
		...(mcp !== undefined ? { mcp } : {}),
	});
}

/**
 * The request's denied tool names, case-normalized the way a declared skill
 * surface is. An MCP name keeps its case: the server's tool name is part of
 * it and may carry capitals, so lowercasing it would match nothing. A name
 * that matches no PanCode tool subtracts nothing, which is correct: this list
 * only ever removes, so an unmatched entry is inert rather than an error.
 */
function deniedToolNames(req: DispatchRequest, candidates: ReadonlyArray<string>): ReadonlySet<string> {
	const denied = new Set<string>(
		(req.denyTools ?? []).map((tool) => {
			const name = tool.trim();
			return isMcpToolName(name) ? name : name.toLowerCase();
		}),
	);
	// Turn-level --deny-tools without --delegate-tools withholds tools from the worker surface like dispatch denyTools.
	for (const tool of candidates) if (turnDeniesTool(req.turnConstraints, tool)) denied.add(tool);
	return denied;
}

/**
 * Whether a native worker's sandboxed commands keep the host network, so the
 * placement needs no network isolation: only `safety.egress.workers.mode: open`.
 * Proxied reaches the network through PanCode's proxy inside an isolated
 * namespace, and web tools grant the shell nothing (D2).
 */
function sandboxKeepsHostNetwork(settings: EffectiveSettings, hoare: boolean): boolean {
	return !hoare && settings?.safety.egress.workers.mode === "open";
}

/**
 * The OS sandbox the placed worker starts: this host's probe for a local worker, the host's recorded
 * `pancode version --sandbox` answer for an SSH worker. Network-off runs also require network isolation,
 * matching `worker-process.ts:withNetworkIsolation`. The prompt line, the envelope and the receipt all read it.
 */
function placementSandboxAvailability(placement: FleetPlacementPreview, network: boolean): SandboxAvailability {
	if (placement.host.kind === "local") {
		const availability = sandboxAvailability();
		if (network || !availability.available) return availability;
		const { failure, timedOut } = sandboxNetworkIsolationProbe(availability);
		return failure === null
			? availability
			: {
					available: false,
					backend: null,
					executable: null,
					reason: failure,
					...(timedOut ? { timedOut: true } : {}),
				};
	}
	return fleetHostSandboxAvailability(placement.sandbox ?? null, network);
}

/**
 * A native worker with no usable OS sandbox where it runs would run its commands unconfined, so admission refuses it
 * unless the operator opted in for that host: `fleet.hosts[].allowUnsandboxed` for an SSH host,
 * `safety.sandboxUnconfinedLocalWorkers` for this one. A required sandbox ignores both and also refuses a partial one.
 */
function assertSandboxAdmitted(
	host: FleetPlacementPreview["host"],
	availability: SandboxAvailability,
	mode: "auto" | "required",
	hoare: boolean,
	settings: Readonly<ReturnType<ConfigContract["get"]>> | undefined,
): void {
	if (sandboxUsable(mode, availability)) return;
	const local = host.kind === "local";
	const optedIn = local
		? settings?.safety.sandboxUnconfinedLocalWorkers === true
		: settings?.fleet.hosts.find((entry) => entry.id === host.id)?.allowUnsandboxed === true;
	if (mode === "auto" && optedIn) return;
	if (availability.timedOut === true) {
		const raw = availability.degraded ?? availability.reason ?? "ETIMEDOUT";
		const detail = raw.replace(/^sandbox probe timed out:\s*/u, "");
		const where = local ? "this host" : `host '${host.id}'`;
		throw new Error(
			`dispatch: admission denied: sandbox probe timed out on ${where} (${detail}); retry when host load settles.`,
		);
	}
	const why =
		availability.available && availability.degraded !== undefined
			? `its OS sandbox is partial: ${availability.degraded}`
			: (availability.reason ?? "no sandbox backend");
	const lacking = local
		? `dispatch: admission denied: this host has no OS sandbox for worker commands (${why})`
		: `dispatch: admission denied: host '${host.id}' has no OS sandbox for worker commands (${why})`;
	const fix = !local
		? `install bubblewrap with user namespaces on the host and run 'pancode fleet hosts test ${host.id} --record', or `
		: process.platform === "win32"
			? ""
			: "install bubblewrap with user namespaces and check it with 'pancode doctor', or ";
	if (mode === "required")
		throw new Error(
			`${lacking} and ${hoare ? "a verifier report with an assurance level needs one" : "safety.sandbox is required"}; ${fix}place the worker on another host.`,
		);
	throw new Error(
		local
			? `${lacking}; ${fix}set safety.sandboxUnconfinedLocalWorkers: true in your user settings to run local worker commands unconfined.`
			: `${lacking}; ${fix}set allowUnsandboxed: true on its fleet.hosts entry to run its commands unsandboxed.`,
	);
}

/**
 * The OS sandbox facts of the placement that runs the worker, sealed into the envelope (M6, M7); nothing else
 * decides them. Only the native HTTP runtime executes PanCode's command tools in the worker process. A local worker
 * reads this host's probe and an SSH worker its host's recorded one.
 * Bubblewrap bound to the roots confines every command, so a writer with file roots keeps its check tools.
 */
function placementSandboxFacts(
	runtimeKind: RuntimeDescriptor["kind"],
	settings: Readonly<ReturnType<ConfigContract["get"]>> | undefined,
	placement: FleetPlacementPreview,
	hoare: boolean,
	network: boolean,
): EnvelopeInput["sandbox"] & { confinesWrites: boolean; availability: SandboxAvailability } {
	const mode = hoare ? "required" : (settings?.safety.sandbox ?? "auto");
	const applies = runtimeKind === "http" && mode !== "off";
	const availability = placementSandboxAvailability(placement, network);
	if (applies) assertSandboxAdmitted(placement.host, availability, mode, hoare, settings);
	const backend =
		applies && sandboxUsable(mode, availability) && availability.backend !== null ? availability.backend : "none";
	return {
		backend,
		applies: applies && (backend !== "none" || mode === "required"),
		egress: hoare ? "off" : (settings?.safety.egress.workers.mode ?? "off"),
		// Admission passed with no usable backend, so the operator allowed this host's worker commands unconfined.
		...(applies && backend === "none" ? { unconfined: true as const } : {}),
		networkOff: hoare,
		confinesWrites: backend === "bwrap",
		availability,
	};
}

/** The static head the worker recomputes from its spec; the envelope seals it once the prompt is compiled. */
export function envelopeStaticHeadInput(
	connection: ResolvedConnection,
	systemPrompt: string,
	envelope: WorkerEnvelope,
) {
	const names = envelopeToolNames(envelope);
	return {
		api: connection.runtime.id,
		provider: connection.connection.id,
		model: connection.wireModelId,
		thinking: connection.thinkingLevel ?? null,
		systemPrompt,
		tools: { names, schemas: attestedToolSchemaSignature(names) },
	};
}
