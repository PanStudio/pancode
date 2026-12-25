// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Worker subprocess main body, dynamically imported by `./entry.js` after the
 * control-lane guard and process title are installed.
 *
 * Reads a WorkerSpec JSON document from stdin, re-hydrates the runtime
 * descriptor from the runtime registry (ConnectionDescriptor is pure data;
 * RuntimeDescriptor carries functions and cannot cross the stdin boundary),
 * builds a WorkerRunInput, and dispatches to `startWorkerRun` from the engine
 * boundary. Emits NDJSON events on stdout.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { AI_AGENT_NAME } from "../core/agent-environment.js";
import { killLiveCommandGroups, startLoginEnvCapture } from "../core/bash-exec.js";
import { deleteInjectedCompileCacheFrom } from "../core/compile-cache.js";
import { adoptDevRootOwner } from "../core/dev-roots.js";
import {
	configureGitCommitAttribution,
	setAutonomousCommitProcess,
	withManagedGitCommitAttributionEnvironment,
} from "../core/git-commit-attribution.js";
import { observeMachineFingerprintSync } from "../core/machine-id.js";
import { installProxyFromEnv } from "../core/proxy-env.js";
import { adoptHostSandboxAvailability } from "../core/sandbox/availability.js";
import { installModelRouteDispatcher } from "../core/sandbox/egress/model-route-client.js";
import { WEB_FETCH_PROXY_PORT } from "../core/sandbox/egress/setup.js";
import { withWorkerGitHookPaths } from "../core/sandbox/git-hooks-fingerprint.js";
import { configureWorkerResourceLimits } from "../core/sandbox/resource-limits.js";
import { configureWorkerProcessSandbox } from "../core/sandbox/worker-process.js";
import { setToolEnvAutonomy } from "../core/tool-env-controls.js";

process.env.AI_AGENT = AI_AGENT_NAME;

// Consume the compile-cache pair the dispatcher injected for THIS entry's
// module graph. Node read NODE_COMPILE_CACHE at bootstrap, before any of this
// ran, so the worker's own cache stays enabled; deleting the pair here is what
// keeps it out of every child this process spawns: bash tool commands, hooks,
// and external runtime subprocesses (claude, codex) that would otherwise
// inherit the unfiltered environment and write into PanCode's cache.
deleteInjectedCompileCacheFrom(process.env);

import { preloadApi } from "../engine/api-registry.js";
import {
	setModelLoadReportSink,
	setProtectedModelsProvider,
	setResidencyNoticeSink,
} from "../engine/apis/residency.js";
import type { WorkerHookTransport } from "../engine/worker-extension-hooks.js";
import type { WorkerRunHandle, WorkerRunInput } from "../engine/worker-run-types.js";
import { startWorkerRun, workerProviderSupportsTools } from "../engine/worker-runtime.js";
import { attestedToolNames, attestedToolSchemaSignature, bareWorkerToolRegistry } from "../engine/worker-tools.js";
import { canonicalDeliveryJson, maskDeliveryDiagnostics } from "../lib/worker-wire/delivery-codec.js";
import {
	configureStdoutSpool,
	drainStdout,
	emitEvent,
	exitAfterDrain,
	hasStdoutFailure,
	onStdoutFailure,
} from "../lib/worker-wire/ndjson.js";
import { createPeerDataInbox } from "../lib/worker-wire/peer-data.js";
import {
	endpointIdentityHash,
	toolSignatureOf,
	WORKER_ADMISSION_WAIT_MS,
	WORKER_HOOK_REQUEST_EVENT,
	WORKER_PERMISSION_HOLD_VERSION,
	WORKER_PROTOCOL_VERSION,
	type WorkerHookEffect,
	workerSpecDigest,
	workerStaticHead,
} from "../lib/worker-wire/protocol.js";
import {
	envelopeAllowance,
	envelopePermissionMode,
	validateRehydratedWorkerRuntime,
	type WorkerSpec,
	workerSpecToolNames,
} from "../lib/worker-wire/spec-contract.js";
import { routeWebFetchThroughHost } from "../tools/web-fetch-network.js";
import {
	configureControlSpoolSink,
	detachControlLane,
	emitControlFrame,
	writeDetachTerminalMarker,
} from "./control-lane.js";
import type { WorkerDetachSpool } from "./detach-spool.js";
import { projectWorkerEventForStdout } from "./event-projection.js";
import { startWorkerHeartbeat } from "./heartbeat.js";
import { createWorkerAgentLedgerPort } from "./ledger-mirror.js";
import { observeHostIdentity, observeWorkerResourceFacts } from "./resource-facts.js";
import { resolveWorkerRuntime } from "./runtime-registry.js";
import { createOrderedSteerHandler, createWorkerStdinDemux } from "./stdin-demux.js";

/** Bound between channel-close abort and forced exit for a hung run. */
const CHANNEL_CLOSE_EXIT_GRACE_MS = 5000;
/** Cap on autonomous detached execution after SSH link loss, for a spec without a wall-clock deadline. */
const DETACHED_ORPHAN_CAP_MS = 6 * 60_000;

/**
 * Operator-configured labels for this host. They ride the transport
 * environment rather than the WorkerSpec because the host, not the request,
 * is what they describe: the same spec dispatched to two hosts must attest two
 * different label sets.
 */
function configuredHostLabels(): string[] {
	return (process.env.PANCODE_WORKER_LABELS ?? "")
		.split(",")
		.map((label) => label.trim())
		.filter((label) => label.length > 0);
}

/**
 * The process group an abort must escalate against. A remote launch exports
 * the group leader the login shell established, because `exec` preserves it
 * across the shell replacement. A local launch is spawned detached, which
 * makes this process its own group leader. Windows has no process groups and
 * reports null rather than an id the orchestrator cannot signal.
 */
function announcedProcessGroupId(): number | null {
	const declared = Number.parseInt(process.env.PANCODE_WORKER_PGID ?? "", 10);
	if (Number.isSafeInteger(declared) && declared > 0) return declared;
	return process.platform === "win32" ? null : process.pid;
}

/**
 * The envelope's static head names the request head this worker sends: its runtime, connection, model, thinking, system
 * prompt and tool declarations from this build. A spec whose head was sealed over anything else is refused before any
 * model call, so a cache key or a plan built on the head describes this run (DESIGN 4.4).
 */
function assertStaticHead(spec: WorkerSpec): void {
	const names = workerSpecToolNames(spec);
	const head = workerStaticHead({
		api: spec.runtimeId,
		provider: spec.connection.id,
		model: spec.wireModelId,
		thinking: spec.thinkingLevel ?? null,
		systemPrompt: spec.systemPrompt,
		tools: { names, schemas: attestedToolSchemaSignature(names) },
	});
	if (head !== spec.envelope.staticHead) {
		throw new Error("worker: the envelope's static head does not match this spec's request head on this build");
	}
}

/** The admitted MCP attestation with network only for the servers the envelope grants it. */
function envelopeMcp(
	mcp: NonNullable<WorkerSpec["permit"]["ceiling"]["mcp"]>,
	envelope: WorkerSpec["envelope"],
): NonNullable<WorkerSpec["permit"]["ceiling"]["mcp"]> {
	const granted = new Set(envelope.network.mcp);
	return {
		projectRoot: mcp.projectRoot,
		tools: mcp.tools.map(({ network: _network, ...entry }) =>
			granted.has(entry.serverId) ? { ...entry, network: true as const } : entry,
		),
		...(mcp.skills !== undefined ? { skills: mcp.skills } : {}),
	};
}

/**
 * Attest this process, this host, and the route identity it resolved, on the
 * control lane, before any model call. The orchestrator compares every field
 * against the plan it approved and either kills a drifting peer or answers
 * with `admit`; the caller holds the run until that answer names the returned
 * spec digest.
 */
function announceWorker(spec: WorkerSpec, input: WorkerRunInput): string {
	assertStaticHead(spec);
	const specDigest = workerSpecDigest(spec);
	const toolNames = attestedToolNames({
		allowedTools: workerSpecToolNames(spec),
		toolsSupported: workerProviderSupportsTools(input),
		...(spec.helperResult === true ? { helperResult: true } : {}),
		agentId: spec.agentId,
		task: spec.task,
		runtime: spec.runtime,
	});
	// Only SSH workers need machine-id attestation (avoids synchronous ioreg on local macOS workers).
	const machine = process.env.SSH_CONNECTION || process.env.SSH_CLIENT ? observeMachineFingerprintSync() : null;
	emitControlFrame({
		kind: "announce",
		attestation: {
			protocolVersion: WORKER_PROTOCOL_VERSION,
			specVersion: spec.specVersion,
			pid: process.pid,
			processGroupId: announcedProcessGroupId(),
			host: observeHostIdentity(),
			...(machine !== null ? { machine } : {}),
			settingsFingerprint: spec.settingsFingerprint,
			specDigest,
			runtimeId: spec.runtimeId,
			connectionId: spec.connection.id,
			endpointIdentityHash: endpointIdentityHash(spec.connection.url),
			wireModelId: spec.wireModelId,
			toolSignature: toolSignatureOf(toolNames),
			toolSchemaSignature: attestedToolSchemaSignature(toolNames),
			permissionHold: WORKER_PERMISSION_HOLD_VERSION,
			resources: observeWorkerResourceFacts(configuredHostLabels()),
		},
	});
	return specDigest;
}

function collectDiagnosticSecrets(spec: WorkerSpec): string[] {
	const secrets: string[] = [];
	if (spec.detach !== undefined) secrets.push(spec.detach.token);
	if (spec.apiKey !== undefined) secrets.push(spec.apiKey);
	if (spec.devRootOwner !== undefined) secrets.push(spec.devRootOwner);
	if (spec.escalation?.grant !== undefined) secrets.push(spec.escalation.grant.attemptToken);
	if (spec.taskWorktree !== undefined) secrets.push(spec.taskWorktree.ownerToken);
	return secrets;
}

async function finalizeDetachDelivery(input: {
	detachSpool: WorkerDetachSpool;
	finalExitCode: number;
	spoolErrored: boolean;
	channelDetached: boolean;
	diagnosticSecrets: ReadonlyArray<string>;
}): Promise<number> {
	const normalized =
		Number.isSafeInteger(input.finalExitCode) && input.finalExitCode >= 0 && input.finalExitCode <= 255
			? input.finalExitCode
			: 1;
	const drained = await drainStdout();
	const stdoutFailed = hasStdoutFailure();
	if (input.spoolErrored || stdoutFailed) {
		input.detachSpool.closeOnFailure();
		return normalized !== 0 ? normalized : 1;
	}
	const effectiveExitCode = drained || configureStdoutSpool() ? normalized : normalized !== 0 ? normalized : 1;
	try {
		const finalMeta = await input.detachSpool.finish(effectiveExitCode, { exportWork: true });
		// On live connected completion, send inbox + work records from seq 1 before emitting the v3 terminal marker.
		if (!input.channelDetached && !configureStdoutSpool()) {
			const tailOk = await input.detachSpool.writeLiveCompletionTailRecords();
			if (tailOk) {
				const tailDrained = await drainStdout();
				if (tailDrained && !configureStdoutSpool()) {
					writeDetachTerminalMarker(canonicalDeliveryJson(finalMeta));
				}
			}
		}
		return finalMeta.exitCode;
	} catch (error) {
		input.detachSpool.closeOnFailure();
		const masked = maskDeliveryDiagnostics(
			error instanceof Error ? error.message : String(error),
			input.diagnosticSecrets,
		);
		process.stderr.write(`[worker] detach delivery commit failed: ${masked}\n`);
		return normalized !== 0 ? normalized : 1;
	}
}

async function buildWorkerRunInput(opts: {
	spec: WorkerSpec;
	runtime: NonNullable<Awaited<ReturnType<typeof resolveWorkerRuntime>>>;
	sharedStoreDirs: ReadonlyArray<string>;
	ledgerPort: ReturnType<typeof createWorkerAgentLedgerPort>;
	peerData: ReturnType<typeof createPeerDataInbox>;
	requestHook: WorkerHookTransport;
}): Promise<WorkerRunInput> {
	const { spec, runtime, sharedStoreDirs, ledgerPort, peerData, requestHook } = opts;
	const input: WorkerRunInput = {
		systemPrompt: spec.systemPrompt,
		...(spec.contextSeed ? { contextSeed: spec.contextSeed } : {}),
		dynamicPromptMessages: spec.dynamicPromptMessages ?? [],
		agentId: spec.agentId,
		task: spec.task,
		connection: spec.connection,
		runtime,
		wireModelId: spec.wireModelId,
		allowedTools: workerSpecToolNames(spec),
		budget: spec.budget,
		// Skills, approval route, command reach and network grants come from the sealed envelope (fleet M7).
		...(spec.envelope.skills.discovery === "off" ? { noSkills: true } : {}),
		...(spec.turnConstraints !== undefined ? { turnConstraints: spec.turnConstraints } : {}),
		...(spec.envelope.skills.paths.length > 0 ? { skillPaths: [...spec.envelope.skills.paths] } : {}),
		...(spec.envelope.skills.discovery === "bound-only" ? { agentSkills: [...spec.envelope.skills.bound] } : {}),
		...(spec.trustProjectCompatRoots !== undefined ? { trustProjectCompatRoots: spec.trustProjectCompatRoots } : {}),
		onPermission: envelopePermissionMode(spec.envelope.approval),
		permitAllowance: { git: spec.permit.allowance.git, ...envelopeAllowance(spec.envelope.approval) },
		// The MCP client, hub and plugin code loads only for a run whose permit attests an MCP capability.
		...(spec.permit.ceiling.mcp !== undefined
			? {
					mcp: {
						attestation: envelopeMcp(spec.permit.ceiling.mcp, spec.envelope),
						createSource: (await import("../tools/gateway/mcp-capabilities.js")).createMcpCapabilitySource,
					},
				}
			: {}),
		taskGit: {
			allowance: spec.permit.allowance.git,
			// A run that already runs arbitrary code gains nothing from a repository hook (Q5).
			executePermitted: spec.envelope.exec.shell !== "none",
			...(spec.taskWorktree !== undefined ? { taskWorktree: { ...spec.taskWorktree } } : {}),
		},
		...(spec.escalation !== undefined ? { escalation: spec.escalation } : {}),
		// A main-routed ask's effect descriptor crosses on the control lane only,
		// which is never journaled or displayed (Phase D).
		...(spec.escalation?.grant !== undefined
			? { emitGrantRequest: (request) => emitControlFrame({ kind: "grant_request", request }) }
			: {}),
		...(spec.toolProfile !== undefined ? { toolProfile: spec.toolProfile } : {}),
		// The envelope is the one source of the run's write scope (fleet M7).
		...(spec.envelope.write.mode === "none" ? { readOnly: true } : {}),
		...(spec.envelope.read.outside.length > 0 ? { extraReadRoots: [...spec.envelope.read.outside] } : {}),
		...(spec.skipRepositoryInstructions === true ? { skipRepositoryInstructions: true } : {}),
		...(spec.envelope.write.roots.length > 0
			? {
					writeRoots: [...new Set([...spec.envelope.write.roots, ...sharedStoreDirs])],
					writeRootsCommandsBounded: spec.envelope.write.commandsBounded,
				}
			: {}),
		...(spec.storeGrant !== undefined ? { storeGrant: structuredClone(spec.storeGrant) } : {}),
		...(spec.flowPolicy !== undefined ? { flowPolicy: structuredClone(spec.flowPolicy) } : {}),
		...(spec.flowRestrictions !== undefined ? { flowRestrictions: structuredClone(spec.flowRestrictions) } : {}),
		...(spec.protectedArtifactState !== undefined
			? {
					protectedArtifactState: {
						version: spec.protectedArtifactState.version,
						artifacts: structuredClone(spec.protectedArtifactState.artifacts),
					},
				}
			: {}),
		...(spec.responseSchema !== undefined ? { responseSchema: spec.responseSchema } : {}),
		// Preserve the host's stable context-generation policy across the worker process boundary.
		...(spec.sampling !== undefined ? { sampling: spec.sampling } : {}),
		...(spec.synthesisAt !== undefined ? { synthesisAt: spec.synthesisAt } : {}),
		limits: structuredClone(spec.limits),
		...(spec.cacheLane !== undefined ? { cacheLane: spec.cacheLane } : {}),
		...(spec.resultContract !== undefined ? { resultContract: spec.resultContract } : {}),
		...(spec.helperResult === true ? { helperResult: true } : {}),
		...(spec.product !== undefined ? { product: spec.product } : {}),
		...(spec.role !== undefined ? { role: spec.role } : {}),
		agentLedger: ledgerPort,
		peerData,
		...(spec.extensionHooks !== undefined && spec.extensionHooks.length > 0
			? { extensionHookHost: { hooks: spec.extensionHooks, request: requestHook } }
			: {}),
		...(spec.scopedRules !== undefined && spec.scopedRules.length > 0
			? { scopedRules: structuredClone(spec.scopedRules) }
			: {}),
		cwd: process.cwd(),
	};
	if (spec.modelCapabilities) input.modelCapabilities = spec.modelCapabilities;
	if (spec.catalogRow) input.catalogRow = spec.catalogRow;
	if (spec.sessionId) input.sessionId = spec.sessionId;
	if (spec.telemetryContext) input.telemetryContext = { ...spec.telemetryContext };
	if (spec.apiKey) input.apiKey = spec.apiKey;
	else if (spec.modelRoute !== undefined) {
		input.apiKey = spec.modelRoute.surrogate;
		input.modelRoute = spec.modelRoute;
	}
	if (spec.authProfile) input.authProfile = spec.authProfile;
	if (spec.credentialExpiresAt !== undefined) input.credentialExpiresAt = spec.credentialExpiresAt;
	if (spec.thinkingLevel) input.thinkingLevel = spec.thinkingLevel;
	if (spec.runtimeResolution) input.runtimeResolution = spec.runtimeResolution;
	if (spec.middlewareSnapshot) input.middlewareSnapshot = spec.middlewareSnapshot;
	return input;
}

async function main(): Promise<number> {
	await installProxyFromEnv();
	let activeSecrets: ReadonlyArray<string> = [];
	// A worker has no TUI, so residency notices go to stderr (the parent
	// captures it for diagnostics) instead of the shared bus, keeping headless
	// reconciliation parity with the interactive path.
	setResidencyNoticeSink((notice) => {
		const msg = activeSecrets.length > 0 ? maskDeliveryDiagnostics(notice.message, activeSecrets) : notice.message;
		process.stderr.write(`[worker] residency ${notice.kind}: ${msg}\n`);
		if (notice.kind === "will-not-fit") {
			emitEvent({ type: "pancode_run_outcome", payload: { outcomeCode: "vram_capacity_fit_failure" } });
		}
	});
	// The orchestrator owns the release of every model this worker loads
	// (#379): a worker that released on its own exit would reload the model for
	// each sequential dispatch and pull it from under a parallel sibling. Only
	// ids cross the lane; the orchestrator resolves the endpoint itself.
	setModelLoadReportSink((load) => {
		emitControlFrame({
			kind: "model_loaded",
			load: { connectionId: load.connectionId, modelId: load.modelId, aliasIds: load.aliasIds },
		});
	});
	const demux = createWorkerStdinDemux();
	// A detached worker reads its inbox instead: a lost link that comes back must not mix its bytes or its end in.
	let channelDetached = false;
	const linkEnded = (): void => {
		if (!channelDetached) demux.eof();
	};
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		if (!channelDetached) demux.feed(chunk);
	});
	process.stdin.on("end", linkEnded);
	process.stdin.on("error", linkEnded);
	process.stdin.resume();

	// A worker started ahead of its run has the time now for what no run changes: the registry its announcement reads,
	// and the provider module its parent expects the run to stream through.
	bareWorkerToolRegistry();
	void preloadApi(process.argv.find((arg) => arg.startsWith("--api="))?.slice("--api=".length) ?? "");
	const spec = await demux.readSpec();
	const diagnosticSecrets = collectDiagnosticSecrets(spec);
	activeSecrets = spec.detach !== undefined ? diagnosticSecrets : [];
	process.title = `pancode-worker:${spec.agentId}`;
	// D14: the provider origin is reached only through the host route, which adds the credential this process lacks.
	if (spec.modelRoute !== undefined) await installModelRouteDispatcher(spec.modelRoute);
	const attributionEnabled = spec.gitCommitAttribution ?? true;
	configureGitCommitAttribution({ commitAttribution: attributionEnabled, commitAuthor: spec.gitCommitAuthor ?? "auto" });
	// A dispatched worker is autonomous: under `auto` its commits name PanCode as author.
	setAutonomousCommitProcess(true);
	if (spec.isolatedSandbox !== undefined) {
		adoptHostSandboxAvailability(spec.isolatedSandbox.executable);
		routeWebFetchThroughHost(WEB_FETCH_PROXY_PORT);
	}
	// Every child this worker spawns through bash-exec or safe-exec runs under
	// the dispatch-chosen OS sandbox from here on (decision Q8).
	configureWorkerProcessSandbox(
		withWorkerGitHookPaths(spec.sandbox, spec.taskWorktree?.path ?? process.cwd()),
		spec.envelope.sandbox.confinesWrites,
	);
	// And under the sealed `safety.resources.workers` ceilings, each command in its own systemd scope (D13).
	configureWorkerResourceLimits(spec.limits.resources);
	// The dispatching session's own workers may write its dev extension folders; another session's may not.
	if (spec.devRootOwner !== undefined) adoptDevRootOwner(spec.devRootOwner);
	const { exec, write } = spec.envelope;
	// Nothing PanCode's own loop starts for a run without write roots, commands or MCP servers can commit, so that run
	// needs no commit identity. An external runtime runs its own tools, so it always gets one.
	const canCommit =
		spec.runtime.kind !== "http" ||
		write.mode !== "none" ||
		exec.shell !== "none" ||
		exec.checks !== "none" ||
		spec.permit.ceiling.mcp !== undefined;
	const attribution = withManagedGitCommitAttributionEnvironment(process.env, {
		cwd: process.cwd(),
		enabled: attributionEnabled && canCommit,
	});
	for (const key of Object.keys(process.env)) {
		if (!(key in attribution.env)) Reflect.deleteProperty(process.env, key);
	}
	Object.assign(process.env, attribution.env);
	if (attribution.diagnostic !== null) {
		const diag =
			spec.detach !== undefined
				? maskDeliveryDiagnostics(attribution.diagnostic, diagnosticSecrets)
				: attribution.diagnostic;
		process.stderr.write(`[worker] commit attribution: ${diag}\n`);
	}
	// The worker has no settings view of its own; the dispatcher copied the
	// operator's configured model ids onto the spec so this process protects
	// the same residents as the orchestrator.
	setProtectedModelsProvider(() => spec.protectedModels ?? []);
	let detachSpool: WorkerDetachSpool | null = null;
	let spoolErrored = false;
	const writeWorkerDiagnostic = (message: string): void => {
		const text = spec.detach !== undefined ? maskDeliveryDiagnostics(message, diagnosticSecrets) : message;
		if (text.length === 0) return;
		if (spec.detach !== undefined && detachSpool !== null && !spoolErrored && !runSettled) {
			emitControlFrame({ kind: "diagnostic", text });
			return;
		}
		process.stderr.write(`[worker] ${text}\n`);
	};
	let detachedSinceAt: number | null = null;
	let detachedCapMs = DETACHED_ORPHAN_CAP_MS;
	let abortStarted = false;
	let runSettled = false;
	let forceExit: ReturnType<typeof setTimeout> | null = null;
	let handle: WorkerRunHandle | null = null;
	const abortOnce: WorkerRunHandle["abort"] = (cause) => {
		if (abortStarted || runSettled) return;
		abortStarted = true;
		emitControlFrame({ kind: "cancel_ack", at: Date.now() });
		handle?.abort(cause);
	};
	const armForceExit = (): void => {
		if (forceExit !== null) return;
		forceExit = setTimeout(() => {
			// Never delete a v1 delivery spool on forced exit; deletion requires a signed home receipt or expiry.
			killLiveCommandGroups();
			process.exit(1);
		}, CHANNEL_CLOSE_EXIT_GRACE_MS);
		forceExit.unref?.();
	};
	const goDetached = (spool: WorkerDetachSpool, cause: string): void => {
		// Keep running autonomously in encrypted spool-only mode; orchestrator reconnects via `pancode worker --attach`.
		// Keep pending hooks alive so reattached inbox.ndjson answers can still resolve them within their deadlines.
		channelDetached = true;
		detachControlLane((text) => spool.appendDiagnostic(text));
		configureStdoutSpool("detached");
		demux.reopen();
		writeWorkerDiagnostic(`${cause}; continuing detached in spool mode`);
		spool.startInboxTail((line) => demux.feed(`${line}\n`));
		// The run keeps working to its own deadline rather than a short orphan cap: a client asleep overnight
		// reattaches on waking, and the run's time limit already bounds one whose client never returns.
		const deadlineAt = spec.limits.time?.deadlineAt;
		detachedCapMs =
			typeof deadlineAt === "number" ? Math.max(1_000, deadlineAt - (input.now ?? Date.now)()) : DETACHED_ORPHAN_CAP_MS;
		detachedSinceAt = performance.now();
	};
	const stopHeartbeat = startWorkerHeartbeat(1000, () => {
		detachSpool?.touchHeartbeat();
		if (detachSpool === null) return;
		if (detachSpool.isAttachLive()) {
			// The orchestrator dials again only after it lost the first link, which sshd here may not notice for minutes.
			if (!channelDetached) goDetached(detachSpool, "the orchestrator attached again");
			// Reset monotonic orphan clock while an orchestrator `--attach` is live so long reattached runs never abort.
			detachedSinceAt = performance.now();
			return;
		}
		if (detachedSinceAt !== null && performance.now() - detachedSinceAt >= detachedCapMs && !runSettled) {
			detachedSinceAt = null;
			writeWorkerDiagnostic("detached orphan cap reached; aborting run");
			abortOnce("internal");
			armForceExit();
		}
	});

	// A grant from another host names the store by ids; nothing starts unless this node's store is that store.
	let sharedStoreDirs: string[] = [];
	if (spec.storeGrant?.shared !== undefined) {
		try {
			const { verifySharedStoreGrant } = await import("../core/store-shared-grant.js");
			sharedStoreDirs = await verifySharedStoreGrant(process.cwd(), spec.storeGrant.shared);
		} catch (err) {
			writeWorkerDiagnostic(err instanceof Error ? err.message : String(err));
			stopHeartbeat();
			return 2;
		}
	}

	let runtime: Awaited<ReturnType<typeof resolveWorkerRuntime>>;
	try {
		runtime = await resolveWorkerRuntime(spec.runtimeId, spec.providerPackages);
	} catch (err) {
		writeWorkerDiagnostic(
			`failed to resolve runtime '${spec.runtimeId}': ${err instanceof Error ? err.message : String(err)}`,
		);
		stopHeartbeat();
		return 2;
	}
	if (!runtime) {
		writeWorkerDiagnostic(`runtime '${spec.runtimeId}' not registered`);
		stopHeartbeat();
		return 2;
	}
	try {
		validateRehydratedWorkerRuntime(spec, runtime);
	} catch (err) {
		writeWorkerDiagnostic(err instanceof Error ? err.message : String(err));
		stopHeartbeat();
		return 2;
	}

	// The agent ledger is paged: the orchestrator pages the snapshot of this
	// run's view on subscription and each admitted entry after it, so the port
	// answers a read from this local mirror instead of stalling a tool call on a
	// round trip. A run with no ledger still gets a port, and it reads null.
	const ledgerPort = createWorkerAgentLedgerPort({
		...(spec.ledger !== undefined ? { ledger: spec.ledger } : {}),
		emitControlFrame,
	});
	// Messages addressed to this run wait here for its next turn boundary, once each (spec 5.3).
	const peerData = createPeerDataInbox({ board: "read the rest with the ledger tool, action read" });
	demux.onLedgerDelta((page) => {
		ledgerPort.acceptPage(page);
		if (page.deliver !== undefined) peerData.push(page.deliver);
	});

	// Each extension hook call waits for the orchestrator's answer on stdin.
	// The channel closing answers none of them, so each fails by its own policy.
	const pendingHooks = new Map<
		string,
		{ resolve: (effects: ReadonlyArray<WorkerHookEffect>) => void; reject: (error: Error) => void }
	>();
	demux.onHookResult((result) => {
		const pending = pendingHooks.get(result.requestId);
		if (pending === undefined) return;
		pendingHooks.delete(result.requestId);
		pending.resolve(result.effects);
	});
	// Landings are physical paths, so the root the orchestrator maps them from is too.
	let hookWorkspaceRoot = spec.taskWorktree?.path ?? process.cwd();
	try {
		hookWorkspaceRoot = realpathSync(hookWorkspaceRoot);
	} catch {
		// An unresolvable root is sent as given; only the mapping of a landing under it is lost.
	}
	const requestHook: WorkerHookTransport = (request, timeoutMs) =>
		new Promise((resolve, reject) => {
			const requestId = randomUUID();
			const timer = setTimeout(() => {
				pendingHooks.delete(requestId);
				reject(new Error(`no answer within ${timeoutMs} ms`));
			}, timeoutMs);
			timer.unref?.();
			pendingHooks.set(requestId, {
				resolve: (effects) => {
					clearTimeout(timer);
					resolve(effects);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			emitEvent({
				type: WORKER_HOOK_REQUEST_EVENT,
				payload: { ...request, workspaceRoot: hookWorkspaceRoot, requestId },
			});
		});

	const input = await buildWorkerRunInput({
		spec,
		runtime,
		sharedStoreDirs,
		ledgerPort,
		peerData,
		requestHook,
	});
	// Loaded before the announce, so nothing waits between admission and the run.
	const openDetachSpool = spec.detach === undefined ? null : (await import("./detach-spool.js")).openWorkerDetachSpool;
	// Attest after the runtime is rehydrated and the run input is fully
	// resolved, so the announced identity describes the run that is about to
	// start, and strictly before startWorkerRun reaches a model.
	const attestedDigest = announceWorker(spec, input);
	// Announcing is not admission: the orchestrator may still refuse this
	// identity, so no model call may happen before its admit arrives. Steers
	// and permission decisions that land meanwhile stay queued in the demux,
	// and the heartbeat keeps the stall watchdog fed through the wait.
	let admissionAttempt = 0;
	try {
		const admission = await demux.awaitAdmission(
			attestedDigest,
			WORKER_ADMISSION_WAIT_MS,
			spec.detach !== undefined ? { requireClock: true, expectedDeliveryId: spec.detach.deliveryId } : undefined,
		);
		if (admission.now !== undefined) input.now = admission.now;
		admissionAttempt = admission.attempt;
	} catch (err) {
		writeWorkerDiagnostic(`not admitted: ${err instanceof Error ? err.message : String(err)}`);
		stopHeartbeat();
		return 2;
	}
	if (spec.detach !== undefined && openDetachSpool !== null) {
		try {
			detachSpool = openDetachSpool({
				runId: spec.detach.runId,
				deliveryId: spec.detach.deliveryId,
				attempt: admissionAttempt,
				specDigest: attestedDigest,
				token: spec.detach.token,
				receiptPublicKey: spec.detach.receiptPublicKey,
				pid: process.pid,
				processGroupId: announcedProcessGroupId(),
				agentId: spec.agentId,
				...(spec.detach.workReturn !== undefined ? { workReturn: spec.detach.workReturn } : {}),
				diagnosticSecrets,
				onSpoolError: (err) => {
					spoolErrored = true;
					const masked = maskDeliveryDiagnostics(err instanceof Error ? err.message : String(err), diagnosticSecrets);
					process.stderr.write(`[worker] detach spool write failed (${masked}); aborting run\n`);
					abortOnce("internal");
					armForceExit();
				},
			});
			configureStdoutSpool((line) => {
				if (detachSpool === null) throw new Error("detach spool unavailable");
				return detachSpool.appendBulk(line);
			});
			configureControlSpoolSink((encodedLine) => {
				if (detachSpool === null) throw new Error("detach spool unavailable");
				return detachSpool.appendControl(encodedLine);
			});
		} catch (err) {
			const masked = maskDeliveryDiagnostics(err instanceof Error ? err.message : String(err), diagnosticSecrets);
			process.stderr.write(`[worker] detach spool failed to open: ${masked}\n`);
			stopHeartbeat();
			return 2;
		}
	}
	const onSignal = (signal: NodeJS.Signals): void => {
		// #425: a signal abort must leave its route in the worker's own diagnostics.
		writeWorkerDiagnostic(`${signal} received; aborting run`);
		abortOnce();
		// The parent kills this worker's group shortly after this signal; a command runs in its own group, so stop it
		// here or it outlives the cancel.
		killLiveCommandGroups();
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	let finalExitCode = 1;
	try {
		// The worker's bash commands carry its own level as the ceiling for any pancode they start.
		setToolEnvAutonomy(() => spec.envelope.approval.autonomy);
		// The user's login shell runs only to give a command its environment, so a run that starts none skips it. A check
		// needs it before the command does: verify asks about an unconfined check until the capture settled.
		if (exec.shell !== "none" || exec.checks !== "none") void startLoginEnvCapture();
		// Slim streaming events before NDJSON serialization: pi's message_update
		// carries the full cumulative message twice (top-level + assistantMessageEvent
		// .partial), which reserializes quadratically on stdout. No worker-stdout
		// consumer reads those cumulative snapshots (see event-projection.ts).
		handle = startWorkerRun(input, (event) => emitEvent(projectWorkerEventForStdout(event)));
		const runHandle = handle;
		// The demux buffers lines that landed before the runtime handle existed.
		// Single-shot subprocesses expose no steer method, and an SDK query can race
		// completion. The runtime emits pancode_steer_received when accepted and
		// pancode_steer_rejected (with a stderr diagnostic) when rejected.
		demux.onSteer(
			createOrderedSteerHandler(
				(text) => runHandle.steer?.(text) ?? false,
				({ text, sequence }) =>
					emitEvent({ type: "pancode_steer_received", payload: { chars: text.trim().length, sequence } }),
				(reason, { sequence }) => {
					writeWorkerDiagnostic(`dropped steer: ${reason}`);
					emitEvent({ type: "pancode_steer_rejected", payload: { sequence, reason: reason.slice(0, 400) } });
				},
			),
		);
		// Permission-decision lines resolve a parked escalation. Unknown or
		// duplicate requestIds return false and are dropped without crashing the
		// worker; runtimes without an escalation loop simply have no handler.
		demux.onPermissionDecision(({ requestId, decision, binding, cause }) => {
			const resolved = runHandle.resolvePermission?.(requestId, decision, binding, cause) ?? false;
			if (!resolved) {
				writeWorkerDiagnostic(`dropped permission_decision for unknown request '${requestId}'`);
			}
		});
		// A hold renewal moves the parked ask's backstop; one for an ask already answered changes nothing.
		demux.onPermissionHold(({ requestId, holdMs }) => {
			if (!(runHandle.holdPermission?.(requestId, holdMs) ?? false)) {
				writeWorkerDiagnostic(`dropped permission_hold for request '${requestId}'`);
			}
		});
		demux.onChannelClose(() => {
			if (runSettled) return;
			if (detachSpool !== null) return goDetached(detachSpool, "control channel closed");
			for (const pending of pendingHooks.values()) pending.reject(new Error("the control channel closed"));
			pendingHooks.clear();
			ledgerPort.channelClosed();
			writeWorkerDiagnostic("control channel closed; aborting run");
			abortOnce("owner_channel_closed");
			armForceExit();
		});
		// A gap in the bulk trail cannot seal as a complete run, so the run stops
		// through the same owner as a cancel and exitAfterDrain refuses a clean code.
		// The failure surfaces inside an event sink; abort after it unwinds.
		// The worker's own lane failed, not its parent: the stop is internal, never parent_cancel (FL-9).
		onStdoutFailure(() => queueMicrotask(() => abortOnce("internal")));
		finalExitCode = (await runHandle.promise).exitCode;
	} catch (err) {
		writeWorkerDiagnostic(`fatal post-admission error: ${err instanceof Error ? err.message : String(err)}`);
		finalExitCode = 1;
	} finally {
		const dropped = demux.droppedLineCount();
		if (dropped > 0) writeWorkerDiagnostic(`dropped ${dropped} unrecognized stdin line(s) after the spec`);
		runSettled = true;
		if (forceExit !== null) clearTimeout(forceExit);
		stopHeartbeat();
		if (detachSpool !== null) {
			finalExitCode = await finalizeDetachDelivery({
				detachSpool,
				finalExitCode,
				spoolErrored,
				channelDetached,
				diagnosticSecrets,
			});
		}
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
	return finalExitCode;
}

main().then(
	(code) => exitAfterDrain(code),
	(err) => {
		const msg = maskDeliveryDiagnostics(err instanceof Error ? err.message : String(err));
		process.stderr.write(`[worker] fatal: ${msg}\n`);
		return exitAfterDrain(2);
	},
);
