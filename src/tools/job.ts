// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { Type } from "typebox";
import {
	JOB_PREDICATE_OPS,
	type JobControlAction,
	type JobCreateInput,
	type JobOwner,
	type JobRecord,
	type JobRunner,
} from "../core/job-types.js";
import { collectHostLaunches } from "../core/sandbox/host-launch-record.js";
import type { SandboxEnvPolicy } from "../core/sandbox/types.js";
import { layeredConfineList } from "../core/settings-layers.js";
import { ToolNames } from "../core/tool-names.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import {
	narrowTurnConstraints,
	snapshotTurnConstraints,
	toolSurfaceSources,
	turnAllowsTool,
	turnDelegatesTool,
} from "../core/turn-constraints.js";
import { JOB_CONDITION_LIMIT, jobExecutionTimeoutMs, normalizeJobSpec } from "../domains/scheduling/index.js";
import type { JobController, JobExecutionContext, JobRunResult } from "../domains/scheduling/job-types.js";
import { StringEnum } from "../engine/ai.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import {
	attestJobCommand,
	canonicalJobCwd,
	executeJobCommand,
	type JobLaunch,
	jobCommandEffect,
	jobLaunch,
	prepareJobCommand,
	prepareJobConditions,
} from "./job-command.js";
import type { ToolInvokeOptions, ToolRegistry } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

export interface JobToolDeps {
	/** Read at each occurrence; absent reads as below yolo (#445). */
	autonomy?: () => AutonomyLevel;
	/** The sandbox env policy from settings, read at each occurrence; a job command's environment is scrubbed by it. */
	sandboxEnv?: () => SandboxEnvPolicy;
	/** `safety.confine`, read at each occurrence (P8); absent reads the layered settings for the job's tree. */
	confine?: () => ReadonlyArray<string>;
	controller: JobController;
	/** `chat.loopsUntilStopped`: a job created without count, for_ms or until_stopped runs until stopped (#450). */
	untilStoppedDefault?: () => boolean;
	registry: Pick<ToolRegistry, "invoke">;
	owner(createSession?: boolean): JobOwner | null;
	/** Specific ownership refusal reason when the host currently has no active job owner, or `null` when valid. */
	currentOwnerRefusal?(): string | null;
	/** Specific ownership refusal reason for a candidate owner, or `null` when valid. */
	ownerRefusal?(owner: JobOwner): string | null;
	constraints(): ToolInvokeOptions["turnConstraints"];
	hostRefusal(): string | null;
	admissionRefusal?(runner: JobRunner, owner: JobOwner, constraints: TurnConstraints | null): string | null;
	/** Carries the registry's judge verdict and per-command containment into the controller's final authority check. */
	withRegistryJudged?<T>(judged: boolean, fn: () => Promise<T>, launchContained?: ReadonlyArray<boolean>): Promise<T>;
}

function predicateSchema(description: string) {
	return Type.Object(
		{
			path: Type.Array(Type.String()),
			op: StringEnum([...JOB_PREDICATE_OPS]),
			value: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()])),
		},
		{ description },
	);
}

type PreparedJob =
	| { kind: "create"; input: JobCreateInput; owner: JobOwner }
	| { kind: "control"; action: JobControlAction; id: string; now?: boolean; owner: JobOwner; job: JobRecord }
	| { kind: "execution"; context: JobExecutionContext }
	| { kind: "error"; message: string; ownerRefusal?: true };

function jobToolResult(job: JobRecord): ToolResult {
	const scope = `session ${job.owner.sessionId}; cwd=${job.owner.cwd}`;
	const runner = job.spec.runner;
	const conditions =
		runner.kind === "command" && runner.also !== undefined
			? `; waits on ${runner.also.length + 1} conditions, all checked each poll`
			: runner.kind === "mcp_event"
				? ` ${runner.server} ${runner.event}; starts when an event arrives`
				: "";
	const bounds = `${job.spec.untilStopped === true ? "runs until stopped" : job.spec.count === null ? "deadline bound" : `${job.spec.count} starts`}; timeout=${job.spec.timeoutMs}ms${job.spec.timeoutDefaulted === true ? " (default)" : ""}${job.spec.onMatch.kind === "main_turn" ? `; follow-up timeout=${jobExecutionTimeoutMs(job.spec, "delivery")}ms` : ""}${job.spec.deadlineAt === null ? "" : `; deadline=${new Date(job.spec.deadlineAt).toISOString()}`}`;
	return {
		kind: "ok",
		output: `job ${job.id}: ${job.state}${job.reason ? ` (${job.reason})` : ""}; ${job.spec.runner.kind}${conditions}; every=${job.spec.intervalMs}ms; ${bounds}; ${scope}${job.spec.constraints?.allowedTools === undefined ? "" : `; allow=${JSON.stringify(job.spec.constraints.allowedTools)}`}${job.nextDueAt === null ? "" : `; next due=${new Date(job.nextDueAt).toISOString()}`}${job.delivery ? `; delivery=${job.delivery.state}` : ""}`,
		details: { job },
	};
}

/** One parent capability; prepared arguments carry authority, never model JSON (#411). */
export function createJobTool(deps: JobToolDeps): {
	spec: BuiltinToolSurface;
	invoke(args: Record<string, unknown>, options?: { sessionId?: string }): Promise<ToolResult>;
	runCommand(context: JobExecutionContext): Promise<JobRunResult>;
} {
	const prepared = new WeakMap<Record<string, unknown>, PreparedJob>();
	const withRegistryJudged = deps.withRegistryJudged ?? (<T>(_judged: boolean, fn: () => Promise<T>) => fn());
	const fields = new Set([
		"action",
		"job_id",
		"now",
		"runner",
		"every_ms",
		"count",
		"timeout_ms",
		"for_ms",
		"prompt",
		"allow",
		"argv",
		"cwd",
		"until",
		"on_match",
		"follow_up",
		"until_stopped",
		"also",
		"server",
		"event",
		"arguments",
	]);
	const prepare = (raw: Record<string, unknown>): Record<string, unknown> => {
		if (prepared.has(raw)) return raw;
		const args = { ...raw };
		try {
			for (const field of Object.keys(args))
				if (!fields.has(field))
					throw new Error(
						`job: unsupported field '${field}'; model-supplied ownership, grants, scopes and unenforceable limits are refused.`,
					);
			const action = args.action;
			if (action !== "create" && action !== "pause" && action !== "resume" && action !== "cancel")
				throw new Error("job: action must be create, pause, resume or cancel.");
			const refusal = action === "create" || action === "resume" ? deps.hostRefusal() : null;
			if (refusal !== null) throw new Error(refusal);
			const owner = deps.owner(action === "create");
			if (owner === null) {
				const reason = deps.currentOwnerRefusal?.()?.trim() || null;
				prepared.set(args, {
					kind: "error",
					message: reason
						? reason.startsWith("job: ")
							? reason
							: `job: ${reason}`
						: "job: open a conversation in an attended or ACP host before controlling session-owned jobs.",
					ownerRefusal: true,
				});
				return args;
			}
			if (action !== "create") {
				for (const field of Object.keys(args))
					if (field !== "action" && field !== "job_id" && !(action === "cancel" && field === "now"))
						throw new Error(
							action === "cancel"
								? "job: cancel takes only job_id and optional now; widening a job requires a new create."
								: `job: ${action} takes only job_id; widening a job requires a new create.`,
						);
				if (action === "cancel" && args.now !== undefined && typeof args.now !== "boolean")
					throw new Error("job: now must be a boolean.");
				if (typeof args.job_id !== "string" || !args.job_id.trim())
					throw new Error("job: control requires job_id from monitor or create.");
				const id = args.job_id.trim();
				const job = deps.controller.get(id, owner);
				if (job === null) throw new Error("job: unknown job or creator session/process/cwd ownership does not match.");
				if (action === "resume" && job.spec.runner.kind === "command") attestJobCommand(job.spec.runner);
				prepared.set(args, {
					kind: "control",
					action,
					id,
					...(action === "cancel" && args.now === true ? { now: true } : {}),
					owner,
					job,
				});
				return args;
			}
			if (args.now !== undefined) throw new Error("job: now applies only to action=cancel.");
			if (!turnAllowsTool(deps.constraints(), ToolNames.Job))
				throw new Error("job: the current task constraints do not allow scheduling jobs.");
			// An event job starts on arrivals; every_ms only spaces its starts, so a burst coalesces.
			if (args.runner === "mcp_event" && args.every_ms === undefined) args.every_ms = 1000;
			if (typeof args.every_ms !== "number" || !Number.isSafeInteger(args.every_ms) || args.every_ms < 1000)
				throw new Error("job: every_ms must be an exact integer interval of at least 1000 ms.");
			if (
				args.runner !== "mcp_event" &&
				(args.server !== undefined || args.event !== undefined || args.arguments !== undefined)
			)
				throw new Error("job: server, event and arguments belong to runner=mcp_event.");
			if (
				args.runner === "mcp_event" &&
				(args.prompt !== undefined ||
					args.argv !== undefined ||
					args.cwd !== undefined ||
					args.also !== undefined ||
					args.allow !== undefined)
			)
				throw new Error(
					"job: runner=mcp_event takes server, event and arguments; it runs no prompt or command, so prompt, argv, cwd, also and allow do not apply. Put the work in follow_up with on_match=main_turn.",
				);
			if (
				args.arguments !== undefined &&
				(args.arguments === null || typeof args.arguments !== "object" || Array.isArray(args.arguments))
			)
				throw new Error("job: arguments must be a JSON object matching the event's inputSchema.");
			if (args.cwd !== undefined && typeof args.cwd !== "string")
				throw new Error("job: cwd must be a workspace path string.");
			if (args.runner !== "mcp_event") canonicalJobCwd(owner.cwd, args.cwd as string | undefined);
			const runner =
				args.runner === "main"
					? typeof args.prompt === "string" && args.prompt.trim()
						? { kind: "main" as const, prompt: args.prompt }
						: null
					: args.runner === "command"
						? prepareJobCommand(args.argv, owner.cwd)
						: args.runner === "mcp_event" &&
								typeof args.server === "string" &&
								args.server.trim() &&
								typeof args.event === "string" &&
								args.event.trim()
							? {
									kind: "mcp_event" as const,
									server: args.server,
									event: args.event,
									arguments: structuredClone((args.arguments ?? {}) as Record<string, unknown>),
								}
							: null;
			if (runner === null)
				throw new Error(
					"job: runner=main requires prompt; runner=command requires a literal argv array; runner=mcp_event requires server and event. Workers and cron are later scope.",
				);
			if (
				runner.kind === "main" &&
				(args.argv !== undefined || args.until !== undefined || args.follow_up !== undefined || args.on_match !== undefined)
			)
				throw new Error(
					"job: main repetition takes prompt and finite bounds; command predicates and match delivery require runner=command.",
				);
			if (args.also !== undefined && (runner.kind !== "command" || args.until === undefined))
				throw new Error(
					"job: also adds conditions to a runner=command job with its own until; the job matches only when every until holds.",
				);
			const commandRunner =
				runner.kind === "command" && args.also !== undefined
					? { ...runner, also: prepareJobConditions(args.also, owner.cwd) }
					: runner;
			if (runner.kind === "command" && args.prompt !== undefined)
				throw new Error(
					"job: command polling does not take prompt; use follow_up with on_match=main_turn for explicit analysis.",
				);
			if (runner.kind === "command" && !turnAllowsTool(deps.constraints(), ToolNames.Bash))
				throw new Error("job: the creating task does not allow executable command effects.");
			if (args.on_match !== undefined && args.on_match !== "notice" && args.on_match !== "main_turn")
				throw new Error("job: on_match must be notice or main_turn.");
			if (
				runner.kind !== "mcp_event" &&
				(args.on_match !== undefined || args.follow_up !== undefined) &&
				args.until === undefined
			)
				throw new Error("job: a match action requires a typed until predicate.");
			if (args.on_match === "main_turn" && (typeof args.follow_up !== "string" || !args.follow_up.trim()))
				throw new Error("job: on_match=main_turn requires an explicit follow_up prompt.");
			if (args.follow_up !== undefined && args.on_match !== "main_turn")
				throw new Error("job: follow_up requires on_match=main_turn.");
			const duration = args.for_ms;
			if (
				duration !== undefined &&
				(typeof duration !== "number" ||
					!Number.isSafeInteger(duration) ||
					duration < 1000 ||
					duration > 7 * 24 * 60 * 60 * 1000)
			)
				throw new Error("job: for_ms must be 1000 ms through seven days.");
			if (args.until_stopped !== undefined && typeof args.until_stopped !== "boolean")
				throw new Error("job: until_stopped must be true or false.");
			if (args.until_stopped === true && (args.count !== undefined || duration !== undefined))
				throw new Error("job: until_stopped runs until the operator stops it, so it takes no count or for_ms.");
			const untilStopped =
				args.until_stopped ?? (args.count === undefined && duration === undefined && deps.untilStoppedDefault?.() === true);
			const inherited = snapshotTurnConstraints(deps.constraints());
			if (args.allow !== undefined && runner.kind !== "main") throw new Error("job: allow applies only to runner=main.");
			const requested =
				args.allow === undefined ? undefined : snapshotTurnConstraints({ allowedTools: args.allow as string[] });
			// The job's allow list is its own narrowing source, so a refusal inside the
			// job names it instead of falling back to dispatch wording.
			const jobSource = {
				tools: requested?.allowedTools ?? [],
				source: "this job's allow list",
				remedy: "Recreate the job with a wider allow list.",
			};
			const constraints =
				requested === undefined
					? inherited
					: snapshotTurnConstraints({
							...inherited,
							allowedTools: (requested.allowedTools ?? []).filter((name) => turnAllowsTool(inherited, name)),
							toolSurfaceSources: [...toolSurfaceSources(inherited), jobSource],
							// A job cannot dispatch wider workers through a narrow parent set.
							delegatedTools: (requested.allowedTools ?? []).filter((name) => turnDelegatesTool(inherited, name)),
							delegatedToolSurfaceSources: [...toolSurfaceSources(inherited, true), jobSource],
						});
			const input: JobCreateInput = {
				intervalMs: args.every_ms,
				runner: commandRunner,
				...(args.count === undefined ? {} : { count: args.count as number }),
				...(args.timeout_ms === undefined ? {} : { timeoutMs: args.timeout_ms as number }),
				...(duration === undefined ? {} : { deadlineAt: Date.now() + (duration as number) }),
				...(args.until === undefined ? {} : { until: structuredClone(args.until) as NonNullable<JobCreateInput["until"]> }),
				...(args.on_match === "main_turn"
					? { onMatch: { kind: "main_turn" as const, prompt: args.follow_up as string } }
					: {}),
				...(untilStopped ? { untilStopped: true as const } : {}),
				...(constraints === undefined ? {} : { constraints }),
			};
			normalizeJobSpec(input, Date.now());
			prepared.set(args, { kind: "create", input: structuredClone(input), owner: { ...owner } });
		} catch (error) {
			prepared.set(args, { kind: "error", message: error instanceof Error ? error.message : String(error) });
		}
		return args;
	};
	const spec: BuiltinToolSurface = {
		name: ToolNames.Job,
		placement: "gateway",
		description:
			"Create and control bounded session-owned interval jobs. main repeats an explicit prompt; command polls exact argv without a shell. The first run is due immediately after creation, then every interval. A job without count or for_ms defaults to five starts, or until stopped when the operator's chat.loopsUntilStopped setting is on; pass count, for_ms, or until_stopped=false when you want a bounded run. until_stopped=true runs it until the operator stops it (or until matches); use it when the operator says to keep going until they say so. To wait on several conditions (CI and a cluster run, a file and a check), give one command job also=[{argv, until}, ...] next to its own argv and until: every poll the host runs each command and checks each predicate itself, and the job matches only when all hold at once. Never leave a condition only in the conversation. mcp_event subscribes to an MCP server's event (server, event, arguments from mcp find with the server id) and runs nothing on a clock: the job matches on the first arrival whose data meets until (any arrival without until), then on_match=main_turn wakes a turn with follow_up and the event's data; every_ms (default 1000) only spaces starts so a burst wakes once. Each occurrence rechecks current policy; scheduling approval never approves future effects. Use allow=[capability names] to enforce a main job tool boundary regardless of autonomy; prompt text alone does not restrict tools. Observe with monitor(job_id=...).",
		parameters: Type.Object({
			action: StringEnum(["create", "pause", "resume", "cancel"]),
			job_id: Type.Optional(Type.String()),
			now: Type.Optional(
				Type.Boolean({
					description: "With action=cancel: abort any in-flight run immediately instead of letting it finish.",
				}),
			),
			runner: Type.Optional(StringEnum(["main", "command", "mcp_event"])),
			server: Type.Optional(Type.String({ description: "mcp_event: the declared MCP server id." })),
			event: Type.Optional(Type.String({ description: "mcp_event: the event name the server lists." })),
			arguments: Type.Optional(
				Type.Record(Type.String(), Type.Unknown(), {
					description: "mcp_event: arguments matching the event's inputSchema.",
				}),
			),
			every_ms: Type.Optional(
				Type.Integer({ minimum: 1000, description: "Interval between starts in ms; for mcp_event the least spacing." }),
			),
			count: Type.Optional(
				Type.Integer({
					minimum: 1,
					description:
						"Total starts, at most 100000 (without for_ms: 5, or until stopped when chat.loopsUntilStopped is on).",
				}),
			),
			timeout_ms: Type.Optional(
				Type.Integer({
					minimum: 1000,
					description: "Per-occurrence limit (default 3600000 main, 60000 command and mcp_event).",
				}),
			),
			for_ms: Type.Optional(Type.Integer({ minimum: 1000, description: "Run until this many ms pass, up to 7 days." })),
			prompt: Type.Optional(Type.String()),
			allow: Type.Optional(Type.Array(Type.String({ pattern: "^[a-zA-Z0-9_.-]+$" }))),
			argv: Type.Optional(Type.Array(Type.String())),
			cwd: Type.Optional(Type.String()),
			until: Type.Optional(
				predicateSchema(
					"command: end the job when complete stdout JSON at path matches op and value; mcp_event: when one arrival's data at path does.",
				),
			),
			on_match: Type.Optional(
				StringEnum(["notice", "main_turn"], {
					description: "With until (or any mcp_event): notice (default) or main_turn, which starts a turn with follow_up.",
				}),
			),
			follow_up: Type.Optional(Type.String({ description: "main_turn prompt, at most 8192 characters." })),
			until_stopped: Type.Optional(
				Type.Boolean({ description: "Run until the operator cancels it; no count or for_ms." }),
			),
			also: Type.Optional(
				Type.Array(
					Type.Object({
						argv: Type.Array(Type.String()),
						until: predicateSchema("this condition's command: its complete stdout JSON at path matches op and value."),
					}),
					{
						minItems: 1,
						maxItems: JOB_CONDITION_LIMIT,
						description: "command with until: further conditions; the job matches only when every until holds in one poll.",
					},
				),
			),
		}),
		prepareAdmissionArguments: prepare,
		disposeAdmissionArguments: (args) => {
			prepared.delete(args);
		},
		hostEffectCalls(args) {
			const artifact = prepared.get(args);
			if (artifact?.kind === "create") return jobCommandEffect(artifact.input.runner, artifact.owner.cwd);
			if (artifact?.kind === "control" && artifact.action === "resume")
				return jobCommandEffect(artifact.job.spec.runner, artifact.owner.cwd);
			if (artifact?.kind === "execution")
				return jobCommandEffect(artifact.context.job.spec.runner, artifact.context.job.owner.cwd);
			return [];
		},
		async run(args, options) {
			const artifact = prepared.get(args);
			if (artifact === undefined)
				return {
					kind: "error",
					message: "job: admitted immutable arguments are required; invoke through the parent tool registry.",
				};
			if (artifact.kind === "error")
				return {
					kind: "error",
					message: artifact.message,
					...(artifact.ownerRefusal ? { details: { ownerRefusal: true } } : {}),
				};
			try {
				if (artifact.kind === "execution") {
					const cwd = artifact.context.job.owner.cwd;
					const confine = (deps.confine ?? (() => layeredConfineList(cwd)))();
					const runner = artifact.context.job.spec.runner;
					const effectSandboxes = options?.effectShellSandboxes;
					let launch: JobLaunch | JobLaunch[];
					let launchContained: boolean[];
					if (effectSandboxes !== undefined && runner.kind === "command") {
						// Each command runs in the sandbox its own direct call was admitted in.
						const launches: JobLaunch[] = [];
						const commands = 1 + (runner.also?.length ?? 0);
						for (let index = 0; index < commands; index += 1) {
							const decided = jobLaunch(effectSandboxes[index], confine, cwd);
							if ("refused" in decided) return { kind: "error", message: `job: ${decided.refused}` };
							launches.push(decided);
						}
						launch = launches;
						launchContained = launches.map((entry) => entry.policy !== undefined);
					} else {
						const decided = jobLaunch(options?.shellSandbox, confine, cwd);
						if ("refused" in decided) return { kind: "error", message: `job: ${decided.refused}` };
						launch = decided;
						const commands = runner.kind === "command" ? 1 + (runner.also?.length ?? 0) : 1;
						launchContained = Array.from({ length: commands }, () => decided.policy !== undefined);
					}
					if (options?.signal?.aborted === true) return { kind: "error", message: "job: cancelled before execution." };
					const { value: result, launches } = await collectHostLaunches(() =>
						withRegistryJudged(
							options?.safetyJudgeAllowed === true,
							() => executeJobCommand(artifact.context, deps.autonomy?.(), deps.sandboxEnv?.(), launch),
							launchContained,
						),
					);
					const record = launches.at(-1);
					return {
						kind: "ok",
						output: result.summary ?? result.outcome,
						details: { jobRunResult: result, ...(record !== undefined ? { sandbox: record } : {}) },
					};
				}
				const nowOwner = deps.owner();
				const rawOwnerRefusal =
					deps.ownerRefusal?.(artifact.owner) ?? (nowOwner === null ? (deps.currentOwnerRefusal?.() ?? null) : null);
				const ownerRefusalDetail = rawOwnerRefusal !== null && rawOwnerRefusal.trim().length > 0 ? rawOwnerRefusal : null;
				if (
					rawOwnerRefusal !== null ||
					nowOwner === null ||
					nowOwner.sessionId !== artifact.owner.sessionId ||
					nowOwner.cwd !== artifact.owner.cwd ||
					nowOwner.generation !== artifact.owner.generation ||
					(options?.sessionId !== undefined && options.sessionId !== nowOwner.sessionId)
				)
					throw new Error(
						ownerRefusalDetail !== null
							? `job: creator session/generation changed during admission: ${ownerRefusalDetail}`
							: "job: creator session/generation changed during admission; submit the command in the current conversation.",
					);
				if ((artifact.kind === "create" || artifact.action === "resume") && options?.signal?.aborted === true)
					return { kind: "error", message: "job: cancelled before execution." };
				const job =
					artifact.kind === "create"
						? await withRegistryJudged(options?.safetyJudgeAllowed === true, () =>
								deps.controller.create(
									{ ...artifact.input, ...(options?.turnId === undefined ? {} : { originTurnId: options.turnId }) },
									artifact.owner,
								),
							)
						: artifact.action === "resume"
							? await withRegistryJudged(options?.safetyJudgeAllowed === true, () =>
									deps.controller.control(artifact.id, "resume", artifact.owner),
								)
							: await deps.controller.control(
									artifact.id,
									artifact.action,
									artifact.owner,
									artifact.now ? { now: true } : undefined,
								);
				return jobToolResult(job);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { kind: "error", message: message.startsWith("job: ") ? message : `job: ${message}` };
			}
		},
	};
	return {
		spec,
		async invoke(raw, options) {
			const args = prepare(raw);
			const artifact = prepared.get(args);
			try {
				if (!artifact || artifact.kind === "error")
					return {
						kind: "error",
						message: artifact?.kind === "error" ? artifact.message : "job: immutable preparation failed.",
						...(artifact?.kind === "error" && artifact.ownerRefusal ? { details: { ownerRefusal: true } } : {}),
					};
				// Retiring existing owned work creates no new effect and must remain available after narrowing (#411).
				if (artifact.kind === "control" && artifact.action !== "resume") return await spec.run(args, options);
				if (artifact.kind === "execution")
					return { kind: "error", message: "job: internal occurrences are not operator commands." };
				const runner = artifact.kind === "create" ? artifact.input.runner : artifact.job.spec.runner;
				const constraints =
					artifact.kind === "create" ? (artifact.input.constraints ?? null) : artifact.job.spec.constraints;
				const refusal = deps.admissionRefusal?.(runner, artifact.owner, constraints);
				if (refusal) return { kind: "error", message: refusal.startsWith("job: ") ? refusal : `job: ${refusal}` };
				const currentConstraints = deps.constraints();
				const verdict = await deps.registry.invoke(
					{ tool: ToolNames.Job, args },
					{
						...options,
						origin: "harness",
						...(currentConstraints === undefined ? {} : { turnConstraints: currentConstraints }),
					},
				);
				return verdict.kind === "ok" ? verdict.result : { kind: "error", message: `job: ${verdict.reason}` };
			} finally {
				prepared.delete(args);
			}
		},
		async runCommand(context) {
			const args = { action: "execute_occurrence", job_id: context.job.id, execution_id: context.executionId };
			prepared.set(args, { kind: "execution", context });
			const effectiveConstraints = narrowTurnConstraints(context.job.spec.constraints ?? undefined, deps.constraints());
			const verdict = await deps.registry.invoke(
				{ tool: ToolNames.Job, args },
				{
					sessionId: context.job.owner.sessionId,
					signal: context.signal,
					origin: "harness",
					nested: true,
					...(effectiveConstraints === undefined ? {} : { turnConstraints: effectiveConstraints }),
				},
			);
			if (verdict.kind !== "ok") return { outcome: "failed", summary: verdict.reason, errorClass: "permission" };
			const result = verdict.result.details?.jobRunResult;
			if (verdict.result.kind !== "ok" || !result || typeof result !== "object")
				return {
					outcome: "failed",
					summary:
						verdict.result.kind === "error" ? verdict.result.message : "Command occurrence did not return settled evidence.",
					errorClass: "execution",
				};
			return result as JobRunResult;
		},
	};
}
