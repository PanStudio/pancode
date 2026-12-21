// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { type JobOwner, type JobRecord, TURN_CONTINUATION_CAP } from "../core/job-types.js";
import type { SandboxEnvPolicy } from "../core/sandbox/types.js";
import { ownerTelemetryContext } from "../core/telemetry/context.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import { captureProjectSurface } from "../core/workspace-trust.js";
import type { SafetyContract } from "../domains/safety/contract.js";
import { createJobController, createJobStore } from "../domains/scheduling/index.js";
import { createJobTurnIndex } from "../domains/scheduling/job-turns.js";
import type { JobExecutionContext, JobStore } from "../domains/scheduling/job-types.js";
import type { SessionContract } from "../domains/session/contract.js";
import type { TelemetryView } from "../domains/telemetry/contract.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import type { ChatLoop } from "../session-control/chat-loop.js";
import type { BuiltinToolSurface } from "../tools/builtin-tool-catalog.js";
import type { McpCapabilitySource } from "../tools/gateway/mcp-capability-types.js";
import { createJobTool } from "../tools/job.js";
import type { JobOperations } from "../tools/job-types.js";
import type { HostEffectCall, ToolRegistry } from "../tools/registry/contract.js";
import { createJobEventHub, jobEventRunResult, mcpEventJobRefusal } from "./job-events.js";
import {
	createJobRuntime,
	type JobNoticeDelivery,
	type JobNoticeHandoffResult,
	jobAuthorityRefusal,
} from "./job-runtime.js";

export interface JobNoticeSink {
	/** Whether this surface can currently hand off a notice for `owner`. */
	canDeliver(owner: JobOwner): boolean;
	/** Positive owner-bound surface handoff; resolves `{ handedOff: true, summary }` only after confirmed handoff. */
	deliver(notice: JobNoticeDelivery, signal?: AbortSignal): Promise<JobNoticeHandoffResult>;
	/** Cancel any queued, unconfirmed notices immediately when the job host closes. */
	cancelQueued?(): void;
}

interface JobHostDeps {
	registry: ToolRegistry;
	bus: TelemetryHub;
	session?: Pick<SessionContract, "current" | "create" | "readEntries">;
	/** The current conversation's telemetry view, which a job's spend is read from. */
	telemetry?(): TelemetryView | null;
	cwd: string;
	/** A transient `run` host cannot promise future occurrences (#411). */
	attended: boolean;
	safety: SafetyContract;
	/** The operator's level: whether an interrupted job turn continues on its own. */
	autonomy(): AutonomyLevel;
	/**
	 * The level a job's command is admitted at and its environment is built for.
	 * Contained yolo admits as default does; absent, the operator's level.
	 */
	admissionAutonomy?(): AutonomyLevel;
	/** `safety.sandboxPassEnv` and connection key names, which scrub a job command's environment. */
	sandboxEnv?(): SandboxEnvPolicy;
	/** `safety.confine` now (P8): a job command runs in the sandbox when it names `jobs`. */
	confine?(): ReadonlyArray<string>;
	/** The session's test-runner consent is owed; a job command is admitted as its direct call would be. */
	sessionCodeConsentPending?(): boolean;
	/** `chat.loopsUntilStopped`, read at each create (#450). */
	untilStoppedDefault?(): boolean;
	createSession(): void;
	notice(text: string): void;
	store?: JobStore;
	/** The MCP gateway an mcp_event job subscribes through; absent or null refuses every event job. */
	mcpEvents?(): McpCapabilitySource | null;
}

interface JobHost {
	tool: BuiltinToolSurface;
	operations: JobOperations;
	attachChat(chat: ChatLoop): void;
	bindNoticeSink(sink: JobNoticeSink): () => void;
	close(): Promise<void>;
}

/** One controller lifetime belongs to one parent process and its current conversation (#411). */
export function createJobHost(deps: JobHostDeps): JobHost {
	const cwd = realpathSync(deps.cwd);
	let chat: ChatLoop | null = null;
	let current: JobOwner | null = null;
	let parkedSession: string | null = null;
	let closed = false;
	let closing: Promise<void> | null = null;
	let detachChat = (): void => {};
	let noticeSink: JobNoticeSink | null = null;
	let unresolvedCommandCleanup = false;
	const hostAbort = new AbortController();
	const retiring = new Set<Promise<void>>();
	const listeners = new Set<(job: JobRecord) => void>();
	const hostRefusal = (): string | null =>
		closed
			? "job: this conversation host is closing; open a new attended conversation."
			: !deps.attended
				? "job: pancode run exits after one turn and cannot own recurring jobs. Create the job in an attended terminal or an ACP conversation that stays open."
				: !deps.session
					? "job: this host has no persistent conversation session; use an attended terminal or ACP conversation."
					: null;
	const hostWorkspaceRefusal = (): string | null => {
		try {
			if (realpathSync(deps.cwd) === cwd) return null;
		} catch {
			/* A removed/replaced workspace cannot retain admission (#411). */
		}
		return "this host's workspace directory was removed or retargeted; reopen PanCode in the replacement workspace.";
	};
	const sessionWorkspaceRefusal = (metaCwd: string): string | null => {
		let canonical: string;
		try {
			canonical = realpathSync(metaCwd);
		} catch {
			// A conversation whose directory is gone owns no jobs here, as isCurrent rules (C199, #411).
			return "the current conversation's directory no longer exists; fork it here to own jobs in this workspace.";
		}
		if (canonical !== cwd)
			return "the current conversation cwd differs from this process's canonical workspace; open a host in that workspace.";
		return null;
	};
	const currentOwnerRefusal = (): string | null => {
		if (closed) return "this conversation host is closing; open a new attended conversation.";
		if (!deps.session)
			return "this host has no persistent conversation session; use an attended terminal or ACP conversation.";
		const meta = deps.session.current();
		if (!meta) {
			if (parkedSession !== null) return "this conversation is parked; resume/reattach it or open an active conversation.";
			return "open a conversation in an attended or ACP host before controlling session-owned jobs.";
		}
		if (parkedSession === meta.id)
			return "this conversation is parked; resume/reattach it or create the job from the active conversation.";
		const sessionRefusal = sessionWorkspaceRefusal(meta.cwd);
		if (sessionRefusal !== null) return sessionRefusal;
		return hostWorkspaceRefusal();
	};
	const ownerRefusal = (candidate: JobOwner): string | null => {
		if (closed) return "this conversation host is closing; open a new attended conversation.";
		if (parkedSession === candidate.sessionId)
			return "this conversation is parked; resume/reattach it or create the job from the active conversation.";
		if (current === null)
			return "no active conversation owns jobs on this host (the previous owner was parked or retired); start or resume a conversation first.";
		if (candidate.sessionId !== current.sessionId)
			return "conversation switched to another session; retry from the active conversation.";
		if (candidate.generation !== current.generation)
			return "conversation ownership generation was retired (park, reattach, or branch switch); retry from the current turn.";
		if (candidate.cwd !== cwd)
			return "job workspace does not match this host's canonical workspace; open a host in that workspace.";
		const meta = deps.session?.current();
		if (!meta || meta.id !== candidate.sessionId)
			return "live session does not match the job owner; switch to or start the active conversation.";
		const sessionRefusal = sessionWorkspaceRefusal(meta.cwd);
		if (sessionRefusal !== null) return sessionRefusal;
		return hostWorkspaceRefusal();
	};
	const isCurrent = (candidate: JobOwner): boolean => ownerRefusal(candidate) === null;
	const retireCurrent = (reason: string): void => {
		const owner = current;
		current = null;
		if (owner === null) return;
		const operation = controller.retire(owner, reason);
		retiring.add(operation);
		void operation.then(
			() => retiring.delete(operation),
			(error: unknown) => {
				retiring.delete(operation);
				deps.notice(`job: ${error instanceof Error ? error.message : String(error)}`);
			},
		);
	};
	const owner = (create = false): JobOwner | null => {
		if (closed || !deps.session) return null;
		if (create && !deps.session.current() && hostRefusal() === null) deps.createSession();
		const refusal = currentOwnerRefusal();
		if (refusal !== null) {
			if (create) throw new Error(`job: ${refusal}`);
			return null;
		}
		const meta = deps.session.current();
		if (!meta) return null;
		if (current?.sessionId !== meta.id) {
			parkedSession = null;
			retireCurrent("creator conversation replaced");
			current = { sessionId: meta.id, cwd, generation: randomUUID() };
			controller.recover(current);
		}
		return current;
	};
	const admissionAutonomy = deps.admissionAutonomy ?? deps.autonomy;
	// A command job runs when its commands would run directly, with the same containment (u8).
	const admitJobCommands = deps.registry.admitJobCommands?.bind(deps.registry);
	// Overlapping command slots cannot borrow another invoke's judge allow; a timer cannot outlive it either.
	const registryJudgeScope = new AsyncLocalStorage<{
		registryJudgedDepth: number;
		launchContained?: ReadonlyArray<boolean>;
	}>();
	const withRegistryJudged = async <T>(
		judged: boolean,
		fn: () => Promise<T>,
		launchContained?: ReadonlyArray<boolean>,
	): Promise<T> => {
		if (!judged && launchContained === undefined) return registryJudgeScope.exit(fn);
		const scope = {
			registryJudgedDepth: judged ? 1 : 0,
			...(launchContained !== undefined ? { launchContained } : {}),
		};
		try {
			return await registryJudgeScope.run(scope, fn);
		} finally {
			scope.registryJudgedDepth = 0;
		}
	};
	const mcpEvents = (): McpCapabilitySource | null => deps.mcpEvents?.() ?? null;
	const canDeliverNotice = (jobOwner: JobOwner): boolean =>
		!closed && isCurrent(jobOwner) && noticeSink?.canDeliver(jobOwner) === true;
	const deliverNotice = async (notice: JobNoticeDelivery, signal?: AbortSignal): Promise<JobNoticeHandoffResult> => {
		const refusal = ownerRefusal(notice.owner);
		if (refusal !== null) {
			return { handedOff: false, reason: refusal };
		}
		if (noticeSink === null || !noticeSink.canDeliver(notice.owner)) {
			return { handedOff: false, reason: "No live operator surface is bound to receive the job notice." };
		}
		const effectiveSignal = signal === undefined ? hostAbort.signal : AbortSignal.any([hostAbort.signal, signal]);
		return await noticeSink.deliver(notice, effectiveSignal);
	};
	const events = createJobEventHub({
		source: mcpEvents,
		wake: (id) => controller.wake(id),
		recordCursor: (id, cursor) => controller.recordEventCursor(id, cursor),
		notice: deps.notice,
		deliverNotice,
	});
	const runtimeDeps = {
		chat: () => chat,
		isCurrent,
		ownerRefusal,
		constraints: () => chat?.jobConstraints?.() ?? chat?.currentTurnConstraints?.(),
		safety: deps.safety,
		autonomy: admissionAutonomy,
		...(deps.sessionCodeConsentPending !== undefined
			? { sessionCodeConsentPending: deps.sessionCodeConsentPending }
			: {}),
		hostRefusal,
		trustRefusal: (): string | null => {
			for (const surface of ["safety", "settings", "hooks", "extensions", "plugins"] as const) {
				const snapshot = captureProjectSurface(cwd, surface);
				if (snapshot.verdict !== "trusted" && snapshot.files.some((file) => file.text !== null || file.error !== undefined))
					return `Project ${surface} trust is ${snapshot.verdict}; review and trust its current bytes before creating or resuming jobs.`;
			}
			return null;
		},
		permissionPending: () => deps.registry.hasParkedCalls(),
		runCommand: (context: JobExecutionContext) => tool.runCommand(context),
		eventRefusal: (
			runner: Parameters<typeof mcpEventJobRefusal>[1],
			constraints: Parameters<typeof mcpEventJobRefusal>[2],
			signal: AbortSignal,
			phase: Parameters<typeof mcpEventJobRefusal>[4],
		) => mcpEventJobRefusal(mcpEvents(), runner, constraints, signal, phase),
		drainEvents: (job: JobRecord) => jobEventRunResult(job, events.drain(job.id)),
		canDeliverNotice,
		deliverNotice,
		onUnresolvedCommandCleanup: () => {
			unresolvedCommandCleanup = true;
		},
		...(admitJobCommands !== undefined
			? {
					admitCommand: (effects: ReadonlyArray<HostEffectCall>, constraints?: TurnConstraints) =>
						admitJobCommands(effects, constraints, registryJudgeScope.getStore()?.launchContained),
				}
			: {}),
		isRegistryJudged: () => (registryJudgeScope.getStore()?.registryJudgedDepth ?? 0) > 0,
		notice: deps.notice,
	};
	const controller = createJobController({
		ports: createJobRuntime(runtimeDeps),
		store: deps.store ?? createJobStore(),
		onChange(payload) {
			// Only the process that owns an active event job holds its subscription.
			events.reconcile(payload.job, payload.job.process.pid === process.pid && isCurrent(payload.job.owner));
			deps.bus.emit("job.changed", payload);
			const meta = deps.session?.current();
			if (meta?.id !== payload.job.owner.sessionId || payload.job.owner.cwd !== cwd) return;
			for (const listener of [...listeners]) {
				try {
					listener(structuredClone(payload.job));
				} catch (error) {
					deps.notice(`job observer: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		},
		onError: (error) => deps.notice(`job: ${error.message}`),
		continuation: {
			allowed: () => deps.autonomy() === "yolo",
			resumed(job, boundMs, cause) {
				const context = ownerTelemetryContext({ sessionId: job.owner.sessionId });
				if (cause === "clock") deps.bus.emit("job.clock_resumed", { jobId: job.id, boundMs, at: Date.now() }, context);
				deps.bus.emit(
					"turn.continued",
					{ cause, attempt: job.clockResumes ?? 0, cap: TURN_CONTINUATION_CAP, jobId: job.id, at: Date.now() },
					context,
				);
			},
		},
	});
	const tool = createJobTool({
		controller,
		...(deps.untilStoppedDefault !== undefined ? { untilStoppedDefault: deps.untilStoppedDefault } : {}),
		registry: deps.registry,
		owner,
		currentOwnerRefusal,
		ownerRefusal,
		constraints: runtimeDeps.constraints,
		hostRefusal,
		autonomy: admissionAutonomy,
		...(deps.sandboxEnv !== undefined ? { sandboxEnv: deps.sandboxEnv } : {}),
		...(deps.confine !== undefined ? { confine: deps.confine } : {}),
		admissionRefusal: (runner, creator, constraints) =>
			// The registry's invoke right after this check runs the safety judge on any ask it may still answer.
			jobAuthorityRefusal(runtimeDeps, creator, runner, constraints, { allowPendingJudge: true }),
		withRegistryJudged,
	});
	const subscriptions = [
		deps.bus.subscribe("session.parked", ({ sessionId, reason }) => {
			if (current?.sessionId !== sessionId && deps.session?.current()?.id !== sessionId) return;
			parkedSession = sessionId;
			if (current?.sessionId === sessionId) retireCurrent(reason);
		}),
		deps.bus.subscribe("session.created", ({ sessionId }) => {
			if (parkedSession !== null && parkedSession !== sessionId) parkedSession = null;
			if (current !== null && current.sessionId !== sessionId) retireCurrent("creator conversation replaced");
		}),
		deps.bus.subscribe("session.reattached", () => {
			parkedSession = null;
			retireCurrent("conversation resumed");
		}),
		deps.bus.subscribe("session.turn_switched", () => {
			parkedSession = null;
			retireCurrent("conversation branch changed");
		}),
	];
	const jobTurns = createJobTurnIndex(() => deps.session?.readEntries() ?? []);
	const operations: JobOperations = {
		async invoke(args, options) {
			try {
				if (options?.sessionId !== undefined) {
					const activeId = deps.session?.current()?.id;
					if (activeId !== options.sessionId) {
						if (closed || (activeId === undefined && parkedSession === options.sessionId)) {
							const reason = currentOwnerRefusal();
							if (reason !== null)
								return {
									kind: "error",
									message: reason.startsWith("job: ") ? reason : `job: ${reason}`,
									details: { ownerRefusal: true },
								};
						}
						return {
							kind: "error",
							message: "job: command session does not match the current creator conversation.",
							details: { ownerRefusal: true },
						};
					}
				}
				return await tool.invoke(args, options);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { kind: "error", message: message.startsWith("job: ") ? message : `job: ${message}` };
			}
		},
		list() {
			const scope = owner();
			return scope === null ? [] : controller.list(scope);
		},
		status(id) {
			const scope = owner();
			return scope === null ? null : controller.get(id, scope);
		},
		spend(id) {
			const view = deps.telemetry?.() ?? null;
			if (view === null || owner() === null) return null;
			const turns = jobTurns(id);
			return turns.length === 0 ? null : view.turns(turns, "usd").display;
		},
		isCurrentOwner: isCurrent,
		commandCleanupBlocked: () => unresolvedCommandCleanup || controller.commandCleanupBlocked?.() === true,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
	return {
		tool: tool.spec,
		operations,
		attachChat(attached) {
			detachChat();
			chat = attached;
			detachChat =
				attached.onSessionReset?.(() => {
					// Shell completion refreshes this transcript too; canonical branch navigation emits its own bus edge (#411).
					if (current !== null && !isCurrent(current)) retireCurrent("creator conversation changed");
				}) ?? (() => {});
			owner();
		},
		bindNoticeSink(sink) {
			noticeSink = sink;
			return () => {
				if (noticeSink === sink) noticeSink = null;
			};
		},
		close() {
			if (closing) return closing;
			closed = true;
			hostAbort.abort(new Error("Job host closed"));
			noticeSink?.cancelQueued?.();
			noticeSink = null;
			detachChat();
			for (const unsubscribe of subscriptions) unsubscribe();
			closing = (async () => {
				events.close();
				await controller.close();
				await Promise.allSettled([...retiring]);
				listeners.clear();
				chat = null;
				current = null;
			})();
			return closing;
		},
	};
}
