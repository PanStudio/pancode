// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** Pure model-argument parsing; every returned DispatchRequest has a concrete agent id. */

import { isSameOrDescendant } from "../core/path-containment.js";
import { parseRouteTable, type RouteLayer } from "../core/routes.js";
import { cloneDispatchBudgetRequest } from "../core/run-budget-envelope.js";
import { validateTagName } from "../core/store-paths.js";
import { isRecord } from "../core/type-guards.js";
import { forbidsFileWrites } from "../core/write-prohibition.js";
import { dispatchJobWrites, resolveDispatchJobRecipe } from "../domains/agents/dispatch-jobs.js";
import { parseResultSummaryMaxBytes } from "../domains/agents/result-contract-allowance.js";
import type { AgentAutomationAuthority, AgentSpec } from "../domains/agents/spec.js";
import { parseWorkerContextPolicy } from "../domains/context/worker/contract.js";
import { classifyAgentTask } from "../domains/dispatch/agent-candidates.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { type AgentRoleFactsResolver, withRunRole } from "../domains/dispatch/execution-role.js";
import { COUNCIL_ADVISER_PROMPT, COUNCIL_VOTER_PROMPT } from "../domains/dispatch/gate-role-prompts.js";
import { answerBudgetForBatch, BATCH_RESULT_BYTES } from "../domains/dispatch/handback.js";
import type { DispatchIntent } from "../domains/dispatch/intent.js";
import { dispatchIntentScopeWidening } from "../domains/dispatch/intent-compatibility.js";
import { mergeOperatorNamedChecks } from "../domains/dispatch/operator-checks.js";
import { parseRoutingIntent } from "../domains/dispatch/routing-intent.js";
import { repositorySpanRefusal, scoutReadWorkspace } from "../domains/dispatch/scout-workspace.js";
import { DISPATCH_BRIEFING_MAX_BYTES } from "../domains/dispatch/validation.js";
import type { DispatchCouncilSettings } from "./dispatch-types.js";
import { isToolProfileName, TOOL_PROFILE_NAMES } from "./profiles.js";

/**
 * The agent a council seats when the caller names none. Council admission pins
 * every member to the `council-read-only` tool profile, and `coder` requires a
 * write tool, so the ordinary default would fail admission for every member.
 * `scout` is the builtin read-only recipe that keeps grep, find, ls and
 * code_nav under that profile, so a member can search the code it is asked
 * about; `researcher` keeps only read under it.
 */
const COUNCIL_DEFAULT_AGENT_ID = "scout";

/**
 * The persona a council member runs under. A voter on a recipe whose result is
 * a scout report votes under the coordinator's bounded voter prompt rather than
 * its findings persona, whose terminal shape contradicts the ballot (FL-23).
 * When nobody votes, only the default seat answers under the adviser prompt:
 * any other recipe keeps its body, and a caller's persona goes on to admission,
 * which refuses it where it cannot be used.
 */
export function councilMemberPersona(
	spec: Pick<AgentSpec, "id" | "resultContract"> | undefined,
	synthesis: DispatchCouncilSettings["synthesis"],
	callerPersona: string | undefined,
): { systemPrompt?: string } {
	if (synthesis === "vote")
		return spec?.resultContract?.kind === "scout-report" ? { systemPrompt: COUNCIL_VOTER_PROMPT } : {};
	return spec?.id === COUNCIL_DEFAULT_AGENT_ID && callerPersona === undefined
		? { systemPrompt: COUNCIL_ADVISER_PROMPT }
		: {};
}

/** Last-resort baseline when the job's recipe is not installed. */
const JOB_BASELINE_FALLBACK_AGENT_ID = "scout";

/** True when `review` asks for a review gate; `review: false` disables it like an omitted review. */
function hasReviewGateArg(args: Record<string, unknown>): boolean {
	return args.review !== undefined && args.review !== false;
}

/** The typed arguments that say a run writes: declared write scope, or the builder seat of a review or compete. */
function declaresWrites(args: Record<string, unknown>): boolean {
	if (hasReviewGateArg(args) || args.mode === "compete") return true;
	const intent = args.intent;
	if (!isRecord(intent)) return false;
	const nonEmpty = (value: unknown) => Array.isArray(value) && value.length > 0;
	return nonEmpty(intent.write_roots) || nonEmpty(intent.expected_outputs);
}

/** Explicit read-only diagnosis intent in task text, without carving out a writable scope exception. */
const EXPLICIT_READ_ONLY_DIAGNOSIS =
	/\bread[- ]only\s+(?:diagnosis|debugging|investigation|analysis|inspection|audit|triage)\b|\bwithout\s+(?:editing|modifying|writing|changing|touching)\s+(?:any\s+)?files?(?!\s+(?:outside|except|other|in|under)\b)(?=\s*(?:[.;:!,)]|$))/iu;

/** Standalone dispatch operations that do not take a single top-level `task` lifted into `tasks`. */
const STANDALONE_DISPATCH_OPERATIONS = ["list", "playbook", "from_scout", "apply_winner", "land", "discard"] as const;

function hasStandaloneOperation(args: Record<string, unknown>): boolean {
	return STANDALONE_DISPATCH_OPERATIONS.some((key) => (key === "list" ? args.list === true : args[key] !== undefined));
}

/** True when the caller explicitly requested verification checks via `gate` or non-empty `intent.verification`. */
function declaresExplicitVerification(args: Record<string, unknown>): boolean {
	if (Object.hasOwn(args, "gate")) return true;
	const checks = isRecord(args.intent) ? args.intent.verification : undefined;
	return checks !== undefined && checks !== null && !(Array.isArray(checks) && checks.length === 0);
}

/**
 * Typed intent that declares an empty write scope: `write_roots: []` and no
 * expected outputs. The caller said in the schema that the run changes nothing,
 * which outranks any verb the prose classifier reads as a change.
 */
function declaresNoWrites(args: Record<string, unknown>): boolean {
	const intent = args.intent;
	if (!isRecord(intent) || !Array.isArray(intent.write_roots) || intent.write_roots.length > 0) return false;
	return (
		intent.expected_outputs === undefined ||
		(Array.isArray(intent.expected_outputs) && intent.expected_outputs.length === 0)
	);
}

/**
 * The recipe an omitted or `agent:"auto"` agent resolves to: the job table's
 * recipe for the task's job. There is no default recipe. Arguments that say
 * the run writes (see `declaresWrites`) turn a job that writes nothing into
 * `implement`; an empty typed write scope (see `declaresNoWrites`) turns a
 * writing job into `inspect` and keeps any other read job. Falls
 * back whenever the job's recipe is not present in this install, so a trimmed
 * recipe set can never produce a dispatch against an agent id that does not
 * resolve.
 */
function jobBaselineAgentId(
	task: string,
	args: Record<string, unknown>,
	hasAgent?: (id: string) => boolean,
	routeLayers?: ReadonlyArray<RouteLayer>,
): string {
	const classified = classifyAgentTask(task).job;
	const job = declaresWrites(args)
		? dispatchJobWrites(classified)
			? classified
			: "implement"
		: declaresNoWrites(args) && dispatchJobWrites(classified)
			? "inspect"
			: classified;
	const mapped = resolveDispatchJobRecipe(job, routeLayers);
	if (hasAgent === undefined) return mapped;
	if (hasAgent(mapped)) return mapped;
	if (hasAgent(JOB_BASELINE_FALLBACK_AGENT_ID)) return JOB_BASELINE_FALLBACK_AGENT_ID;
	return mapped;
}
const PERSONA_MAX_CHARS = 8_000;

/** Parse a call-level `route` argument (one target string or a list of targets) with the contract grammar. */
export function parseDispatchRouteArg(
	value: unknown,
): { ok: true; value: string | string[] | undefined } | { ok: false; message: string } {
	if (value === undefined) return { ok: true, value: undefined };
	const unwrapped = typeof value === "string" && value.trim().startsWith("[") ? parseJsonStringArg(value) : value;
	if (typeof unwrapped === "string") {
		const trimmed = unwrapped.trim();
		if (!trimmed) return { ok: false, message: "route must be a non-empty target or list of targets" };
		const parsed = parseRouteTable({ seat: trimmed });
		if (parsed.issues.length > 0) return { ok: false, message: `route: ${parsed.issues[0]?.message ?? "invalid route"}` };
		return { ok: true, value: trimmed };
	}
	if (Array.isArray(unwrapped) && unwrapped.length > 0 && unwrapped.every((item) => typeof item === "string")) {
		const list = (unwrapped as string[]).map((item) => item.trim());
		const parsed = parseRouteTable({ seat: list });
		if (parsed.issues.length > 0) return { ok: false, message: `route: ${parsed.issues[0]?.message ?? "invalid route"}` };
		return { ok: true, value: list };
	}
	return { ok: false, message: "route must be a target string or a non-empty list of target strings" };
}

/** Parse a call-level `host` argument (one host id or an ordered list of host ids). */
export function parseDispatchHostArg(
	value: unknown,
): { ok: true; host?: string; hosts?: string[] } | { ok: false; message: string } {
	if (value === undefined) return { ok: true };
	const unwrapped = typeof value === "string" && value.trim().startsWith("[") ? parseJsonStringArg(value) : value;
	if (typeof unwrapped === "string") {
		const trimmed = unwrapped.trim();
		if (!trimmed) return { ok: false, message: "host must be a non-empty fleet host id or list of host ids" };
		return { ok: true, host: trimmed, hosts: [trimmed] };
	}
	if (
		Array.isArray(unwrapped) &&
		unwrapped.length > 0 &&
		unwrapped.every((item) => typeof item === "string" && item.trim().length > 0)
	) {
		const hosts = (unwrapped as string[]).map((item) => item.trim());
		return { ok: true, ...(hosts.length === 1 ? { host: hosts[0] as string } : {}), hosts };
	}
	return { ok: false, message: "host must be a non-empty fleet host id or list of host ids" };
}

interface DispatchArgumentParserOptions {
	/** Host workspace used for repository-relative intent and Scout admission (#433). */
	workspaceRoot?: string;
	isReadOnlyScout?: (id: string) => boolean;
	isReadOnlyShadow?: (id: string) => boolean;
	resolveFacts?: AgentRoleFactsResolver;
	/** Installed recipe ids, so an `auto` baseline never names an agent this install lacks. */
	hasAgent?: (id: string) => boolean;
	/** Layered route tables for `task.<job>` resolution. */
	routeLayers?: ReadonlyArray<RouteLayer>;
	auto: {
		approvedAuthorities: ReadonlyArray<AgentAutomationAuthority>;
		authorityBasis: "operator-plan-approval" | "yolo-policy";
	};
	resolveIntent?: (
		rawIntent: unknown,
		cwd: string | undefined,
		externalReadRoot?: string,
	) =>
		| { ok: true; intent: DispatchIntent; resolvedVerification: NonNullable<DispatchRequest["resolvedVerification"]> }
		| { ok: false; message: string; reason?: string };
	/**
	 * Declared check ids the operator named in the turn issuing this dispatch,
	 * for a task at `cwd`. Each one joins the request's intent verification so
	 * the merge gate enforces it even when the coordinator left it out.
	 */
	operatorNamedChecks?: (cwd: string | undefined) => ReadonlyArray<string>;
}

export interface DispatchRejectedTask {
	position: number;
	reason: string;
	message: string;
}

/**
 * Independent tasks are refused one by one, so a refusal cannot strand its valid siblings (#433). Coupled shapes stay
 * all or nothing, because removing one member changes the work of the others.
 */
function isolatesTaskRefusals(args: Record<string, unknown>): boolean {
	return (
		(args.mode === undefined || args.mode === "parallel") &&
		!hasReviewGateArg(args) &&
		args.select === undefined &&
		args.collective === undefined
	);
}

/** Each refusal once with the task numbers it covers, in the order the tasks were asked. */
export function rejectedTaskLines(rejected: ReadonlyArray<DispatchRejectedTask>, verb = " rejected"): string[] {
	const positions = new Map<string, number[]>();
	for (const task of [...rejected].sort((a, b) => a.position - b.position))
		positions.set(task.message, [...(positions.get(task.message) ?? []), task.position]);
	return [...positions].map(
		([message, tasks]) => `${tasks.length === 1 ? "task" : "tasks"} ${tasks.join(", ")}${verb}: ${message}`,
	);
}

/** Tasks an admission step after parsing turned down; the batch is prepared again without them. */
export class RefusedTasksError extends Error {
	constructor(readonly tasks: ReadonlyArray<DispatchRejectedTask>) {
		super(rejectedTaskLines(tasks).join("; "));
	}
}

/** Resolve every task of a batch, or throw what stands in the way: all refusals of an independent batch, else the first. */
export function resolveEachTask<T>(
	args: Record<string, unknown>,
	parsed: { requests: ReadonlyArray<DispatchRequest>; positions: ReadonlyArray<number> },
	resolve: (request: DispatchRequest, position: number) => T,
): T[] {
	const batch = Array.isArray(args.tasks) && args.tasks.length > 1;
	const refused: DispatchRejectedTask[] = [];
	const resolved: T[] = [];
	for (const [index, request] of parsed.requests.entries()) {
		const position = parsed.positions[index] ?? index + 1;
		try {
			resolved.push(resolve(request, position));
		} catch (error) {
			if (!batch) throw error;
			const message = (error instanceof Error ? error.message : String(error)).replace(/^dispatch: /u, "");
			if (!isolatesTaskRefusals(args)) throw new Error(`dispatch: whole batch rejected; task ${position}: ${message}`);
			refused.push({ position, reason: "not_admitted", message });
		}
	}
	if (refused.length > 0) throw new RefusedTasksError(refused);
	return resolved;
}

/**
 * The arguments one batch member parses from: the shared fields, then the
 * member's own, with a member intent layered over the shared intent. Null when
 * there is no member at `index`. The normalize stage reads the same view.
 */
export function dispatchTaskArgs(args: Record<string, unknown>, index: number): Record<string, unknown> | null {
	const tasks = args.tasks;
	if (!Array.isArray(tasks) || index < 0 || index >= tasks.length) return null;
	const item: unknown = tasks[index];
	// A batch wins over a top-level task: each item is its own assignment, so a task sent beside tasks is ignored
	// (Claude fills the compact schema's required task with a label such as "Dispatch two coder tasks").
	const shared = { ...args };
	Reflect.deleteProperty(shared, "tasks");
	Reflect.deleteProperty(shared, "task");
	const itemArgs: Record<string, unknown> = isRecord(item) ? { ...shared, ...item } : { ...shared, task: item };
	const sharedIntent = isRecord(shared.intent) ? shared.intent : null;
	const itemIntent = isRecord(item) && Object.hasOwn(item, "intent") && isRecord(item.intent) ? item.intent : null;
	if (sharedIntent !== null && itemIntent !== null) itemArgs.intent = { ...sharedIntent, ...itemIntent };
	return itemArgs;
}

export function stringArg(args: Record<string, unknown>, ...names: string[]): string | undefined {
	for (const name of names) {
		const value = args[name];
		if (typeof value === "string" && value.trim().length > 0) return value.trim();
	}
	return undefined;
}

export function maxOutputBytesArg(args: Record<string, unknown>): number {
	const value = args.max_output_bytes;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : BATCH_RESULT_BYTES;
}

/**
 * The caller's inline-summary allowance, range-checked here so a bad value is
 * a tool error rather than a sealed run failure. The scope records whether
 * this assignment set it or inherited a batch default (see
 * `dispatchResultContract`).
 */
function resultSummaryArg(
	args: Record<string, unknown>,
	scope: "task" | "batch",
): { ok: true; value: DispatchRequest["resultSummary"] } | { ok: false; message: string } {
	if (!("result_summary_max_bytes" in args) || args.result_summary_max_bytes === undefined) {
		return { ok: true, value: undefined };
	}
	try {
		return {
			ok: true,
			value: { maxBytes: parseResultSummaryMaxBytes(args.result_summary_max_bytes, "result_summary_max_bytes"), scope },
		};
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

export function timeoutMsArg(args: Record<string, unknown>): number | undefined {
	const value = args.timeout_ms;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function dispatchRequestFromArgs(
	args: Record<string, unknown>,
	options: DispatchArgumentParserOptions,
	resultSummaryScope: "task" | "batch" = "task",
): { ok: true; request: DispatchRequest } | { ok: false; message: string; reason?: string } {
	const task = stringArg(args, "task");
	if (!task) return { ok: false, message: "missing task (pass list:true to see available agents)" };
	if (Object.hasOwn(args, "agent_id")) return { ok: false, message: "agent_id is unsupported; use agent" };
	const requestedAgent = stringArg(args, "agent") ?? (args.mode === "council" ? COUNCIL_DEFAULT_AGENT_ID : undefined);
	const auto = requestedAgent === "auto";
	const agentId =
		auto || requestedAgent === undefined
			? jobBaselineAgentId(task, args, options.hasAgent, options.routeLayers)
			: requestedAgent;
	// The role is resolved once the request is whole, its write scope included (DESIGN 4.2).
	const request: Omit<DispatchRequest, "executionRole"> = {
		agentId,
		task,
		...(auto
			? {
					agentSelection: {
						version: 1 as const,
						mode: "auto" as const,
						baselineAgentId: agentId,
						approvedAuthorities: [...options.auto.approvedAuthorities],
						authorityBasis: options.auto.authorityBasis,
					},
				}
			: {}),
	};
	if (args.record !== undefined) {
		if (typeof args.record !== "boolean") return { ok: false, message: "record must be a boolean" };
		request.record = args.record;
	}
	if (args.context !== undefined) {
		try {
			request.context = parseWorkerContextPolicy(args.context);
		} catch (error) {
			return { ok: false, message: error instanceof Error ? error.message : String(error) };
		}
	}
	if ("briefing" in args && args.briefing !== undefined) {
		if (typeof args.briefing !== "string") return { ok: false, message: "briefing must be a string" };
		const briefing = args.briefing.trim();
		if (Buffer.byteLength(briefing, "utf8") > DISPATCH_BRIEFING_MAX_BYTES) {
			return { ok: false, message: `briefing must be ${DISPATCH_BRIEFING_MAX_BYTES} UTF-8 bytes or fewer` };
		}
		if (briefing.length > 0) request.briefing = briefing;
	}
	const routeArg = parseDispatchRouteArg(args.route);
	if (!routeArg.ok) return routeArg;
	if (routeArg.value !== undefined) request.route = routeArg.value;
	const continueRun = stringArg(args, "continue_run");
	if (continueRun) request.continueRunId = continueRun;
	const hostArg = parseDispatchHostArg(args.host);
	if (!hostArg.ok) return hostArg;
	if (hostArg.host !== undefined) request.host = hostArg.host;
	if (hostArg.hosts !== undefined) request.hosts = hostArg.hosts;
	// Admission stamps the resolved tuple later, so this is the one place an unpinned request is visible.
	if (routeArg.value === undefined && hostArg.hosts === undefined) request.routeFree = true;
	if (args.failover !== undefined || args.allowed_candidates !== undefined || args.allowedCandidates !== undefined) {
		return { ok: false, message: "use route fallback chains; model-authored failover envelopes are not accepted" };
	}
	const singleRouteTarget =
		typeof routeArg.value === "string"
			? routeArg.value
			: Array.isArray(routeArg.value) && routeArg.value.length === 1
				? routeArg.value[0]
				: undefined;
	const multiRoute = Array.isArray(routeArg.value) && routeArg.value.length > 1;
	const multiHost = hostArg.hosts !== undefined && hostArg.hosts.length > 1;
	const singleRoutePin = singleRouteTarget !== undefined;
	const singleHostPin = hostArg.hosts !== undefined && hostArg.hosts.length === 1;
	const routing = parseRoutingIntent(args.routing);
	if (!routing.ok) return { ok: false, message: routing.errors.join("; ") };
	request.routingIntent = routing.intent;
	if ((singleRoutePin || singleHostPin) && !multiRoute && !multiHost) {
		request.failover = "none";
	}
	request.requiredCapabilities = routing.intent.requiredCapabilities;
	let cwd = stringArg(args, "cwd");
	if (cwd) request.cwd = cwd;
	// false is the same as omitted (bt-23).
	if (args.worktree !== undefined && args.worktree !== false) {
		if (args.worktree !== true) return { ok: false, message: "worktree must be true or false; omit it to work in place" };
		request.worktree = true;
	}
	if (args.tags !== undefined) {
		// Weak models send `tags` as a JSON array string or as one bare tag name.
		const unwrapped =
			Array.isArray(args.tags) &&
			args.tags.length === 1 &&
			typeof args.tags[0] === "string" &&
			args.tags[0].trim().startsWith("[")
				? args.tags[0]
				: args.tags;
		const parsed = parseJsonStringArg(unwrapped);
		const tags = typeof parsed === "string" ? [parsed.trim()] : parsed;
		if (!Array.isArray(tags)) return { ok: false, message: "tags must be an array of store tag names" };
		for (const tag of tags) {
			const problem = typeof tag === "string" ? validateTagName(tag) : "A tag name must be a string.";
			if (problem !== null) return { ok: false, message: `tags: '${String(tag)}': ${problem}` };
		}
		if (tags.length > 0) request.storeTags = [...new Set(tags as string[])];
	}
	if (args.apply !== undefined) {
		if (args.apply !== "merge" && args.apply !== "preserve")
			return { ok: false, message: "apply must be merge or preserve" };
		if (args.mode === "compete")
			return {
				ok: false,
				message:
					"apply cannot combine with mode: 'compete'; compete lands the winner via dispatch apply_winner={branch: ...} (or auto-merges under yolo)",
			};
		if (request.worktree !== true) return { ok: false, message: "apply requires worktree: true" };
		request.apply = args.apply;
	}
	if (Object.hasOwn(args, "gate") && isRecord(args.intent) && Object.hasOwn(args.intent, "verification")) {
		return { ok: false, message: "gate_and_intent_verification_conflict: gate cannot combine with intent.verification" };
	}
	const workspace = scoutReadWorkspace({
		agentId,
		workspaceRoot: options.workspaceRoot ?? process.cwd(),
		readOnlyScout: options.isReadOnlyScout?.(agentId) === true,
		...(cwd ? { cwd } : {}),
		intent: args.intent,
		worktree: request.worktree === true,
	});
	if (!workspace.ok) return workspace;
	cwd = workspace.cwd;
	request.cwd = cwd;
	const span = repositorySpanRefusal({ cwd, intent: workspace.intent });
	if (span !== null) return span;
	let rawIntent = workspace.intent;
	if (workspace.extraReadRoots !== undefined && workspace.extraReadRoots.length > 0) {
		request.extraReadRoots = workspace.extraReadRoots;
	}
	if (workspace.externalReadRoot !== undefined) {
		request.externalReadRoot = workspace.externalReadRoot;
		request.readOnly = true;
		if (Object.hasOwn(args, "gate"))
			return {
				ok: false,
				reason: "external_read_write_scope",
				message: "external_read_write_scope: External Scouts cannot run verification gates.",
			};
	}
	if (Object.hasOwn(args, "gate")) {
		if (typeof args.gate !== "string" || args.gate.trim().length === 0) {
			return {
				ok: false,
				message:
					"gate must be a non-empty declared check id: a check verify() lists, never a shell command; omit gate and run the check yourself after the run settles",
			};
		}
		rawIntent = { ...(isRecord(rawIntent) ? rawIntent : {}), verification: [{ check: args.gate.trim() }] };
	}
	// A verification agent (such as debugger) that explicitly declares no writes or read-only diagnosis intent
	// without asking for checks, worktree, or store grants runs read-only so parallel read-only debuggers do not
	// hit writer_set_conflict.
	const explicitReadOnlyVerification =
		options.resolveFacts?.(agentId)?.capabilityClass === "verification" &&
		request.worktree !== true &&
		request.storeTags === undefined &&
		!declaresWrites(args) &&
		!declaresExplicitVerification(args) &&
		(declaresNoWrites(args) || forbidsFileWrites(task) || EXPLICIT_READ_ONLY_DIAGNOSIS.test(task));
	// External Scouts, read-only Scouts, read-only shadow agents, and explicitly read-only verification runs carry no
	// operator-named checks; every other task from this turn carries the checks the operator named (deduplicated).
	if (
		workspace.externalReadRoot === undefined &&
		options.isReadOnlyScout?.(agentId) !== true &&
		options.isReadOnlyShadow?.(agentId) !== true &&
		!explicitReadOnlyVerification
	) {
		const named = options.operatorNamedChecks?.(cwd) ?? [];
		if (named.length > 0) rawIntent = mergeOperatorNamedChecks(rawIntent, named);
	}
	if (rawIntent !== undefined) {
		if (options.resolveIntent === undefined) return { ok: false, message: "intent resolver is unavailable" };
		const resolved = options.resolveIntent(rawIntent, cwd, workspace.externalReadRoot);
		if (!resolved.ok) return resolved;
		request.intent = resolved.intent;
		if (resolved.resolvedVerification.length > 0) request.resolvedVerification = resolved.resolvedVerification;
	}
	const resultSummary = resultSummaryArg(args, resultSummaryScope);
	if (!resultSummary.ok) return resultSummary;
	if (resultSummary.value !== undefined) request.resultSummary = resultSummary.value;
	if ("persona" in args && args.persona !== undefined) {
		if (typeof args.persona !== "string") return { ok: false, message: "persona must be a string" };
		const persona = args.persona.trim();
		if (persona.length > PERSONA_MAX_CHARS) {
			return { ok: false, message: `persona must be ${PERSONA_MAX_CHARS} characters or fewer` };
		}
		if (persona.length > 0) request.systemPrompt = persona;
	}
	const toolProfile = stringArg(args, "tool_profile");
	if (toolProfile) {
		if (!isToolProfileName(toolProfile)) {
			return { ok: false, message: `tool_profile must be one of ${TOOL_PROFILE_NAMES.join("|")}` };
		}
		request.toolProfile = toolProfile;
	}
	if (args.budget !== undefined) {
		try {
			request.budget = cloneDispatchBudgetRequest(args.budget);
		} catch (error) {
			return { ok: false, message: error instanceof Error ? error.message : String(error) };
		}
	}
	// Council seats always run read-only; marking readOnly here ensures both admission preview
	// (the plan card's scope line) and execution drop any write/artifact grant.
	// Explicitly read-only verification runs likewise drop write scope before writer_set_conflict runs.
	if ((args.mode === "council" && !declaresWrites(args)) || explicitReadOnlyVerification) {
		request.readOnly = true;
	}
	return { ok: true, request: withRunRole(request, options.resolveFacts) };
}

/**
 * Post-normalization enforcement of `task_forbids_writes`: exempts ONLY `request.readOnly === true`.
 * Must run after `normalizeDispatchAdmission` so an artifact-writing agent that was NOT narrowed to
 * read-only (e.g. because of verification, attached checks, worktree:true, or storeTags) can never slip through.
 */
export function taskForbidsWritesRefusal(
	request: Pick<DispatchRequest, "agentId" | "task" | "readOnly">,
	writesArtifact: ((agentId: string) => boolean) | undefined,
): string | null {
	if (request.readOnly === true) return null;
	if (!forbidsFileWrites(request.task) || writesArtifact?.(request.agentId) !== true) return null;
	return `task_forbids_writes: the task forbids writing any file, but ${request.agentId} delivers a written artifact. Dispatch a read-only agent (scout, oracle, researcher) or ask the operator before widening scope. Never drop or reword an operator's read-only constraint to get a task admitted.`;
}

/** Parse a call's tasks. `refused` are the ones a later admission step already turned down. */
export function dispatchRequestsFromArgs(
	args: Record<string, unknown>,
	options: DispatchArgumentParserOptions,
	refused: ReadonlyArray<DispatchRejectedTask> = [],
):
	| { ok: true; requests: DispatchRequest[]; positions: number[]; rejectedTasks: DispatchRejectedTask[] }
	| { ok: false; message: string } {
	if (args.record !== undefined && typeof args.record !== "boolean")
		return { ok: false, message: "dispatch: record must be a boolean" };
	const tasks = args.tasks;
	if (!Array.isArray(tasks) || tasks.length === 0) {
		return {
			ok: false,
			message:
				args.tasks === undefined
					? 'dispatch: missing task; pass task="..." for one run or tasks=[...] for a batch. briefing is optional context and cannot replace task. Example: {"agent":"auto","task":"map the modules that read fleet config and cite file paths"}'
					: "dispatch: tasks must be a non-empty array of task strings or {agent, task} objects",
		};
	}
	const shared = { ...args };
	Reflect.deleteProperty(shared, "tasks");
	const requests: DispatchRequest[] = [];
	const positions: number[] = [];
	const rejectedTasks: DispatchRejectedTask[] = [...refused];
	const isPipeline = args.mode === "pipeline";
	// A member that writes nothing drops an inherited apply, and a read-only one an inherited worktree, so one
	// shared worktree/apply covers a mixed batch (329). A single task keeps its own; compete refuses apply.
	const dropInherited = isPipeline || (tasks.length > 1 && args.mode !== "compete");
	for (let index = 0; index < tasks.length; index += 1) {
		if (refused.some((task) => task.position === index + 1)) continue;
		const item = tasks[index];
		const itemArgs: Record<string, unknown> = dispatchTaskArgs(args, index) ?? { ...shared, task: item };
		if (dropInherited) {
			const itemRecord = isRecord(item) ? item : null;
			const explicitWorktree = itemRecord !== null && Object.hasOwn(itemRecord, "worktree");
			const explicitApply = itemRecord !== null && Object.hasOwn(itemRecord, "apply");
			const rawAgent = stringArg(itemArgs, "agent");
			const rawTask = stringArg(itemArgs, "task") ?? "";
			const resolvedAgent =
				rawAgent === undefined || rawAgent === "auto"
					? jobBaselineAgentId(rawTask, itemArgs, options.hasAgent, options.routeLayers)
					: rawAgent;
			const capabilityClass = options.resolveFacts?.(resolvedAgent)?.capabilityClass;
			if (capabilityClass === "read-only") {
				if (!explicitWorktree) Reflect.deleteProperty(itemArgs, "worktree");
				if (!explicitApply) Reflect.deleteProperty(itemArgs, "apply");
			} else if (isPipeline) {
				if (args.apply !== undefined && !explicitWorktree && itemArgs.worktree !== true) {
					itemArgs.worktree = true;
				}
				if (itemArgs.worktree === true && itemArgs.apply === undefined) {
					itemArgs.apply = "preserve";
				}
			} else if (capabilityClass === "verification" && !explicitApply) {
				Reflect.deleteProperty(itemArgs, "apply");
			}
		}
		// A shared allowance over several members is inherited, not chosen for
		// each of them; a one-task batch is the single-task form the tool
		// normalizes every call into, so its shared value is that task's own.
		const resultSummaryScope =
			tasks.length > 1 &&
			Object.hasOwn(shared, "result_summary_max_bytes") &&
			!(isRecord(item) && Object.hasOwn(item, "result_summary_max_bytes"))
				? "batch"
				: "task";
		const sharedIntent = isRecord(shared.intent) ? shared.intent : null;
		const itemIntent = isRecord(item) && Object.hasOwn(item, "intent") && isRecord(item.intent) ? item.intent : null;
		const parsed = withinSharedIntent(
			dispatchRequestFromArgs(itemArgs, options, resultSummaryScope),
			sharedIntent,
			itemIntent,
			options,
		);
		if (parsed.ok) {
			requests.push(parsed.request);
			positions.push(index + 1);
			continue;
		}
		if (!isolatesTaskRefusals(args))
			return { ok: false, message: `dispatch: whole batch rejected; task ${index + 1}: ${parsed.message}` };
		rejectedTasks.push({ position: index + 1, reason: parsed.reason ?? "task_invalid", message: parsed.message });
	}
	// A task that waits for a refused one is refused with it; the walk also visits the ones it adds.
	for (const { position } of rejectedTasks) {
		const gone = tasks[position - 1];
		if (!isRecord(gone) || typeof gone.id !== "string") continue;
		for (let index = positions.length - 1; index >= 0; index -= 1) {
			const waiting = positions[index] ?? 0;
			const item = tasks[waiting - 1];
			if (!isRecord(item) || !Array.isArray(item.depends_on) || !item.depends_on.includes(gone.id)) continue;
			requests.splice(index, 1);
			positions.splice(index, 1);
			rejectedTasks.push({
				position: waiting,
				reason: "dependency_rejected",
				message: `it depends on '${gone.id}', which was rejected`,
			});
		}
	}
	if (requests.length === 0)
		return { ok: false, message: `dispatch: no tasks admitted; ${rejectedTaskLines(rejectedTasks, "").join("; ")}` };
	// M3: the admitted runs share one answer budget, fixed here before any of them starts and told to each worker.
	const answerBudgetBytes = answerBudgetForBatch(requests.length);
	for (const request of requests) request.answerBudgetBytes = answerBudgetBytes;
	return { ok: true, requests, positions, rejectedTasks };
}

/** Hold a parsed member inside the batch's own intent, which is a ceiling on every member's. */
function withinSharedIntent(
	parsed: ReturnType<typeof dispatchRequestFromArgs>,
	sharedIntent: Record<string, unknown> | null,
	itemIntent: Record<string, unknown> | null,
	options: DispatchArgumentParserOptions,
): ReturnType<typeof dispatchRequestFromArgs> {
	if (!parsed.ok) return parsed;
	const { request } = parsed;
	const memberWriteRoots = Array.isArray(itemIntent?.write_roots) ? itemIntent.write_roots : [];
	// An explicit batch-level write_roots: [] is a no-write ceiling, not the unbounded
	// ceiling an omitted write_roots leaves, so a member may not declare writes under it.
	if (Array.isArray(sharedIntent?.write_roots) && sharedIntent.write_roots.length === 0 && memberWriteRoots.length > 0) {
		return {
			ok: false,
			message: `intent_scope_widening: writeRoots entry '${String(memberWriteRoots[0])}' is outside the enclosing intent ceiling: the batch intent declares write_roots: [] (no writes). Drop the batch-level write_roots: [] or this task's write roots.`,
		};
	}
	if (sharedIntent === null || itemIntent === null) return parsed;
	if (options.resolveIntent === undefined) return { ok: false, message: "intent resolver is unavailable" };
	const sharedWorkspace = scoutReadWorkspace({
		agentId: request.agentId,
		workspaceRoot: options.workspaceRoot ?? process.cwd(),
		readOnlyScout: options.isReadOnlyScout?.(request.agentId) === true,
		...(request.cwd ? { cwd: request.cwd } : {}),
		intent: sharedIntent,
		worktree: request.worktree === true,
	});
	if (!sharedWorkspace.ok) return sharedWorkspace;
	const ceiling = options.resolveIntent(sharedWorkspace.intent, request.cwd, request.externalReadRoot);
	if (!ceiling.ok) return ceiling;
	// Outside grants have left the repo-relative intent; they must still narrow the batch's read scope.
	const outside = request.extraReadRoots?.find(
		(root) => !sharedWorkspace.extraReadRoots?.some((parent) => isSameOrDescendant(root, parent)),
	);
	if (outside !== undefined)
		return {
			ok: false,
			message: `intent_scope_widening: read root '${outside}' is outside the enclosing intent ceiling.`,
		};
	const widening = request.intent === undefined ? null : dispatchIntentScopeWidening(ceiling.intent, request.intent);
	return widening === null ? parsed : { ok: false, message: widening.message };
}

/** Parse a weak-model JSON-stringified array (or object when `allowObject` is set); leaves invalid JSON intact. */
export function parseJsonStringArg(value: unknown, allowObject = false): unknown {
	if (typeof value !== "string") return value;
	const raw = value.trim();
	if (!raw.startsWith("[") && !(allowObject && raw.startsWith("{"))) return value;
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		return value;
	}
}

/** Normalize weak-model task containers. Pure and idempotent. */
export function prepareDispatchArguments(args: Record<string, unknown>): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const next: Record<string, unknown> = { ...args };
	if (typeof next.tasks === "string") next.tasks = parseJsonStringArg(next.tasks, true);
	if (isRecord(next.tasks)) next.tasks = [next.tasks];
	if (typeof next.tasks === "string") next.tasks = [next.tasks];
	if (next.tasks === undefined && typeof next.task === "string" && !hasStandaloneOperation(next)) {
		const { task: _task, id, depends_on: dependsOn, ...rest } = next;
		const lifted: Record<string, unknown> = { task: next.task };
		if (id !== undefined) lifted.id = id;
		if (dependsOn !== undefined) lifted.depends_on = dependsOn;
		return { ...rest, tasks: [lifted] };
	}
	return next;
}
