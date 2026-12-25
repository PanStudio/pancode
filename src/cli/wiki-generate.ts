// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { loadDomains } from "../core/domain-loader.js";
import { formatElapsed } from "../core/format-time.js";
import { sha256Hex } from "../core/hash.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { asDirectoryPathBoundary } from "../core/path-boundary.js";
import { routeOf, targetWithDefaultModel } from "../core/route-layers.js";
import { agentRole, type RoleSpec } from "../core/routes.js";
import { cloneRunToolBudgetEnvelope, formatEffectiveBudget } from "../core/run-budget-envelope.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import type { Fact, FactSum } from "../core/telemetry/fact.js";
import {
	type PricingSum,
	type RunSpendSums,
	spendSumsOf,
	sumFacts,
	sumRunSpend,
	unobservedRunUsageFacts,
} from "../core/telemetry/pricing.js";
import { renderFactField, renderPricedBy, renderPricing } from "../core/telemetry/render.js";
import type { RunUsageFacts } from "../core/telemetry/schemas.js";
import { runWithBudget, setShutdownTextWrapper, writeShutdownNotice } from "../core/termination.js";
import { ALL_TOOL_NAMES, ToolNames } from "../core/tool-names.js";
import { isRecord } from "../core/type-guards.js";
import type { ThinkingLevel } from "../core/views/thinking-levels.js";
import { pancodeStateDir } from "../core/xdg.js";
import { builderReportFinish } from "../domains/agents/result-contract-builder-report.js";
import { ConfigDomainModule } from "../domains/config/module.js";
import {
	type ComputeWikiPreflightInput,
	computeWikiPreflight,
	type WikiPreflightAction,
	type WikiPreflightResult,
} from "../domains/context/index.js";
import { pageSourceIndex } from "../domains/context/wiki/assemble.js";
import { inspectWikiPageEvidence } from "../domains/context/wiki/evidence.js";
import type { WikiGenerate, WikiGenerateInput } from "../domains/context/wiki/generate.js";
import { WIKI_PLAN_FILE } from "../domains/context/wiki/layout.js";
import type { WikiDepth, WikiPlan, WikiPlanPage } from "../domains/context/wiki/plan.js";
import {
	MAX_PAGE_ATTEMPTS,
	pendingPages,
	readAuthoredWikiPlan,
	validateWikiPlanAnchors,
	wikiLimitationNote,
	writeWikiPlanFile,
} from "../domains/context/wiki/plan-store.js";
import { buildWikiPagePrompt, buildWikiPlanPrompt, buildWikiRepairPrompt } from "../domains/context/wiki/prompts.js";
import {
	captureWikiSourceContent,
	observedWikiSources,
	wikiSourcesMatch,
} from "../domains/context/wiki/source-content.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { DISPATCH_INTENT_PATH_LIST_CAP } from "../domains/dispatch/index.js";
import { declaredScopeIntent } from "../domains/dispatch/intent.js";
import { callLevelUpstreamResponses, type RunResult } from "../domains/dispatch/types.js";
import type { JobSpec } from "../domains/dispatch/validation.js";
import { canonicalizeWireModelId } from "../domains/providers/index.js";
import { ProvidersDomainModule } from "../domains/providers/module.js";
import { runsCost, runsTotal } from "../domains/telemetry/read-model-cost.js";
import { wrapTextWithAnsi } from "../engine/text-wrap.js";
import { bootDispatchHost } from "../entry/boot/dispatch-host.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import { toPosixPath } from "../tools/path-utils.js";
import { armInternalDispatchDeadline, eventPayloadString } from "./internal-dispatch.js";

/**
 * Model id recorded on wiki metadata when the documenter connection cannot be
 * resolved. It is only reached when no connection is configured, in which case the
 * dispatch also fails and no metadata is written, so it never lands on a real
 * artifact; it exists so the resolver never throws.
 */
const UNRESOLVED_DOCUMENTER_MODEL = "unresolved-documenter-connection";

/** The agent recipe that plans and writes pages. */
const WIKI_AGENT_ID = "wiki-writer";

/** Planning estimates inform progress, never admission or execution limits. */
const PAGE_ESTIMATE_MS = 6 * 60 * 1000;
const PLAN_ESTIMATE_MS = 8 * 60 * 1000;
const RUN_ESTIMATE_MS = 60 * 60 * 1000;

export interface WikiModelRoute {
	connection?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	useSideRoute?: boolean;
}

export interface ModelWikiGenerateOptions {
	dispatch?: DispatchContract;
	route?: WikiModelRoute;
	/** Explicit whole-run duration; omission leaves ordinary estimates advisory. */
	runBudgetMs?: number;
	/** Explicit absolute deadline, shared unchanged by planning and every page. */
	deadlineAt?: number;
	signal?: AbortSignal;
}

/**
 * The one place an operator's exact wiki route reaches a dispatch. The planner
 * and every page writer are pinned identically, so a wiki never silently mixes
 * models across its own pages.
 */
function routeFields(route: WikiModelRoute): Pick<JobSpec, "connection" | "model" | "thinkingLevel"> {
	return {
		...(route.connection !== undefined ? { connection: route.connection } : {}),
		...(route.model !== undefined ? { model: route.model } : {}),
		...(route.thinkingLevel !== undefined ? { thinkingLevel: route.thinkingLevel } : {}),
	};
}

const BLOCK_REASON_MAX_CHARS = 80;
// Same bounds as the diagnostics a writer prompt carries, so the sidecar cannot outgrow what the writer saw.
const SIDECAR_REASON_LIMIT = 32;
const SIDECAR_REASON_MAX_CHARS = 1000;

/** First sentence of a block reason, bounded so one line stays one line. */
function summarizeBlockReason(reason: string): string {
	const firstSentence = reason.split(/(?<=[.;])\s/, 1)[0]?.trim() ?? reason.trim();
	const collapsed = firstSentence.replace(/\s+/g, " ");
	return collapsed.length <= BLOCK_REASON_MAX_CHARS
		? collapsed
		: `${collapsed.slice(0, BLOCK_REASON_MAX_CHARS - 1).trimEnd()}…`;
}

interface DispatchSummary {
	tools: number;
	errors: number;
	blocked: number;
	firstBlockReason: string | null;
	firstError: string | null;
	mix: string;
}

/** Throttle activity summaries so long-running healthy work remains visible. */
const HEARTBEAT_MS = 30_000;

/**
 * Drain a dispatch's event stream, summarizing rather than narrating. One
 * dispatch is one page, so a line per tool call would tell the operator
 * nothing; the per-page line printed on completion carries the same facts.
 * `onActivity` fires on every tool finish and its consumer decides how often
 * that is worth a line.
 */
async function drainDispatchEvents(
	events: AsyncIterable<unknown>,
	onActivity?: (completed: number) => void,
): Promise<DispatchSummary> {
	const tools = new Map<string, number>();
	let completed = 0;
	let errors = 0;
	let blocked = 0;
	let firstBlockReason: string | null = null;
	let firstError: string | null = null;
	// Every event is consumed so finalization cannot block on an unread iterator.
	for await (const event of events) {
		if (!isRecord(event) || (event.type !== "pancode_tool_finish" && event.type !== "pancode_tool_observation")) continue;
		const tool = eventPayloadString(event, "tool");
		if (!tool) continue;
		const outcome = eventPayloadString(event, "outcome") ?? "done";
		if (event.type === "pancode_tool_finish") {
			completed += 1;
			tools.set(tool, (tools.get(tool) ?? 0) + 1);
		}
		if (outcome === "error") {
			errors += 1;
			firstError ??= `${tool}: ${summarizeBlockReason(redactSecretString(eventPayloadString(event, "reason") ?? "reason unavailable"))}`;
		}
		if (outcome === "blocked") {
			blocked += 1;
			firstBlockReason ??= eventPayloadString(event, "reason");
		}
		onActivity?.(completed);
	}
	const mix = [...tools.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([tool, count]) => `${tool}=${count}`)
		.join(", ");
	return { tools: completed, errors, blocked, firstBlockReason, firstError, mix };
}

function summaryDetail(summary: DispatchSummary, startedAtClock: number, attemptCount = 1): string {
	const blockedDetail =
		summary.blocked > 0
			? `; blocked=${summary.blocked}${summary.firstBlockReason ? ` (${summarizeBlockReason(summary.firstBlockReason)})` : ""}`
			: "";
	return (
		`elapsed ${formatElapsed(performance.now() - startedAtClock)}${attemptCount > 1 ? ` spanning ${attemptCount} attempts` : ""}; ${summary.mix || "no tools completed"}` +
		`${attemptCount > 1 && summary.mix ? ` (all ${attemptCount} attempts)` : ""}` +
		`${summary.errors > 0 ? `; errors=${summary.errors}${summary.firstError ? ` (${summary.firstError})` : ""}` : ""}${blockedDetail}`
	);
}

/** Usage and cost facts of one attempt, from its receipt or its finalized ledger envelope. */
type WikiRunUsage = Pick<RunResult, "spend" | "spendSums"> & Partial<Pick<RunResult, "budget" | "upstreamResponses">>;

interface WikiEarlierAttempt {
	runId: string;
	outcome: string;
	usage: WikiRunUsage | undefined;
}

/** Attempts of one logical dispatch other than the terminal one. */
interface WikiAttempts {
	/** Run id of the attempt whose receipt resolved the dispatch. */
	terminalRunId: string;
	/** Total attempts, terminal included. */
	count: number;
	earlier: ReadonlyArray<WikiEarlierAttempt>;
	/** Set when the ledger lookup failed, so earlier attempts may exist whose usage is unknown. */
	incomplete?: true;
}

type WikiDispatchOutcome =
	| { ok: false; phase: "admission"; detail: string }
	| {
			ok: boolean;
			phase: "writer";
			detail: string;
			runId: string;
			receipt?: RunResult;
			attempts?: WikiAttempts;
	  };

/**
 * dispatch() hands back the first attempt's run id while its final promise
 * resolves to the last attempt's receipt. Recover the earlier attempts from the
 * assignment and the run ledger so a transient retry does not erase their usage.
 * A dispatch without those surfaces reads as a single attempt.
 */
function collectWikiAttempts(
	dispatch: DispatchContract,
	rootRunId: string,
	terminal: RunResult | undefined,
): WikiAttempts | undefined {
	try {
		if (typeof dispatch.getRun !== "function") return undefined;
		const refs = dispatch.assignments?.get(rootRunId)?.attempts;
		if (!refs || refs.length === 0) return undefined;
		const terminalRunId = terminal?.runId ?? refs[refs.length - 1]?.runId ?? rootRunId;
		const earlier: WikiEarlierAttempt[] = [];
		for (const ref of refs) {
			if (ref.runId === terminalRunId) continue;
			const run = dispatch.getRun(ref.runId);
			const finalized =
				run !== null &&
				run.endedAt !== null &&
				run.status !== "queued" &&
				run.status !== "running" &&
				(run.lineage === undefined || run.lineage.rootRunId === rootRunId);
			earlier.push({
				runId: ref.runId,
				outcome: ref.outcome,
				usage: finalized ? { spend: run.spend, spendSums: run.spendSums } : undefined,
			});
		}
		return { terminalRunId, count: earlier.length + 1, earlier };
	} catch {
		// A ledger failure must not fail the page, but silently reporting single-receipt totals would
		// undercount retried dispatches, so the outcome is flagged and renders as incomplete usage.
		return { terminalRunId: terminal?.runId ?? rootRunId, count: 1, earlier: [], incomplete: true };
	}
}

type UsageKey = "total" | "input" | "output" | "cacheRead" | "cacheWrite";
/** Run spend as one fact per quantity or as sums over its calls: the same fields in either shape. */
type SpendShape<T> = { usage: Record<"input" | "output" | "cacheRead" | "cacheWrite", T>; totalTokens: T };
const USAGE_FIELDS: ReadonlyArray<readonly [UsageKey, string, <T>(spend: SpendShape<T>) => T]> = [
	["total", "total", (spend) => spend.totalTokens],
	["input", "input", (spend) => spend.usage.input],
	["output", "output", (spend) => spend.usage.output],
	["cacheRead", "cache read", (spend) => spend.usage.cacheRead],
	["cacheWrite", "cache write", (spend) => spend.usage.cacheWrite],
];

/**
 * reported: every tracked call measured its cache read. unreported: every tracked call left it unknown. mixed: tracked
 * calls disagree. untracked: no call row says, so the run's own fact is shown as recorded.
 */
type CacheReporting = "reported" | "unreported" | "mixed" | "untracked";
interface CacheReadSummary {
	reporting: CacheReporting;
	unreportedCalls: number;
	trackedCalls: number;
}

function summarizeCacheRead(usage: WikiRunUsage | undefined): CacheReadSummary {
	const tracked = callLevelUpstreamResponses(usage?.upstreamResponses ?? []).flatMap((response) =>
		response.usage ? [response.usage.cacheRead.kind === "measured"] : [],
	);
	const unreportedCalls = tracked.filter((reported) => !reported).length;
	const base = { unreportedCalls, trackedCalls: tracked.length };
	if (tracked.length === 0) return { ...base, reporting: "untracked" };
	if (unreportedCalls === 0) return { ...base, reporting: "reported" };
	return { ...base, reporting: unreportedCalls < tracked.length ? "mixed" : "unreported" };
}

type WikiReceipts = Array<{
	receipt: WikiRunUsage | undefined;
	kind: "writer" | "repair";
	/** Cache-read reporting of this run, so the invocation line can tell an unreported zero from a measured one. */
	cacheReporting: CacheReporting;
	/** The attempt ledger was unreadable, so this dispatch may have unrecorded earlier attempts. */
	unrecoveredAttempts?: true;
	/** Page accepted after a tool-call cap stopped its writer; surfaced in the invocation summary. */
	completedAfterCapPage?: string;
}>;
const ATTEMPT_LINE_LIMIT = 4;
const CAPPED_PAGE_LIMIT = 5;

/** `cacheRead` replaces the printed cache-read value when the caller knows it was not measured. */
function usageDetail(spend: RunUsageFacts, cacheRead?: string): string {
	return USAGE_FIELDS.map(([key, label, read]) =>
		key === "cacheRead" && cacheRead !== undefined ? `${label}=${cacheRead}` : `${label}=${renderFactField(read(spend))}`,
	).join(", ");
}

function dispatchUsage(
	outcome: WikiDispatchOutcome,
	receipts: WikiReceipts,
	kind: "writer" | "repair" = "writer",
): string {
	if (outcome.phase === "admission") return "";
	const receipt = outcome.receipt;
	const attempts = outcome.attempts;
	const cache = summarizeCacheRead(receipt);
	receipts.push({
		receipt,
		kind,
		cacheReporting: cache.reporting,
		...(attempts?.incomplete ? { unrecoveredAttempts: true as const } : {}),
	});
	// Ledger envelopes carry no upstream responses, so earlier attempts stay untracked.
	for (const earlier of attempts?.earlier ?? [])
		receipts.push({ receipt: earlier.usage, kind, cacheReporting: "untracked" });
	const runId = attempts?.terminalRunId ?? outcome.runId;
	const breakdown = attempts?.incomplete
		? "; earlier attempts unrecoverable; all-attempt tokens total unknown (incomplete)"
		: attempts && attempts.count > 1
			? attemptsBreakdown(attempts, receipt)
			: "";
	if (!receipt) return `; run=${runId}; usage unavailable${breakdown}`;
	// A receipt from a peer that settled no spend reads as unknown, never as zero (#434).
	const spend = spendOf(receipt);
	const { pricing } = spend;
	const budget = cloneRunToolBudgetEnvelope(receipt.budget);
	return (
		`; run=${runId}; tokens: ${usageDetail(spend, cacheReadText(spend, cache))}; cost=${renderPricing(pricing)} (priced by ${renderPricedBy(pricing)})` +
		(budget ? `; budget=${formatEffectiveBudget(budget)}` : "") +
		breakdown
	);
}

function cacheReadText(spend: RunUsageFacts, cache: CacheReadSummary): string | undefined {
	if (cache.reporting === "unreported") return "unreported";
	if (cache.reporting === "mixed")
		return `${renderFactField(spend.usage.cacheRead)} (unreported on ${cache.unreportedCalls}/${cache.trackedCalls} calls)`;
	return undefined;
}

const notObserved: Fact<number> = { kind: "unknown", reason: "not-observed" };
const spendOf = (usage: Partial<WikiRunUsage>): RunUsageFacts => usage.spend ?? unobservedRunUsageFacts();
const sumsOf = (usage: Partial<WikiRunUsage>): RunSpendSums =>
	usage.spendSums ?? spendSumsOf(unobservedRunUsageFacts());

/**
 * One run's field as the read model folds it over runs: unknown when no receipt holds it, and an attempt ledger that
 * could not be read adds an unknown contribution for the earlier attempts it may hide.
 */
function runField(
	usage: WikiRunUsage | undefined,
	read: (spend: RunSpendSums) => FactSum,
	unrecovered = false,
): FactSum[] {
	const unknown = sumFacts([notObserved]);
	return [usage ? read(sumsOf(usage)) : unknown, ...(unrecovered ? [unknown] : [])];
}

function attemptsBreakdown(attempts: WikiAttempts, terminal: WikiRunUsage | undefined): string {
	const shown = attempts.earlier
		.slice(0, ATTEMPT_LINE_LIMIT)
		.map(
			(a) =>
				`${a.runId} tokens=${a.usage ? renderFactField(spendOf(a.usage).totalTokens) : "unknown"} outcome=${a.outcome}`,
		);
	const hidden = attempts.earlier.length - shown.length;
	const all = [terminal, ...attempts.earlier.map((a) => a.usage)];
	return (
		`; attempts=${attempts.count} (earlier: ${shown.join(", ")}${hidden > 0 ? `, +${hidden} more` : ""})` +
		`; all-attempt tokens total=${runsTotal(all.flatMap((usage) => runField(usage, (spend) => spend.totalTokens))).display}`
	);
}

/** The invocation's totals over its runs' sealed receipts, each folded by the read model, so a run with no receipt or a partial one leaves a lower bound rather than a zero (#434 §11.3). */
function invocationUsage(receipts: WikiReceipts): string {
	if (receipts.length === 0) return "no worker runs admitted; no usage recorded";
	const totals = Object.fromEntries(
		USAGE_FIELDS.map(([key, , read]) => [
			key,
			runsTotal(receipts.flatMap((run) => runField(run.receipt, read, run.unrecoveredAttempts === true))).display,
		]),
	) as Record<UsageKey, string>;
	const partial = receipts.filter((run) => run.cacheReporting === "unreported" || run.cacheReporting === "mixed").length;
	const cacheRead = receipts.every((run) => run.cacheReporting === "unreported")
		? "unreported"
		: partial > 0
			? `${totals.cacheRead} (unreported on ${partial} runs)`
			: undefined;
	const unpriced: PricingSum = { usd: sumFacts([notObserved]), free: false };
	const cost = runsCost(
		receipts.flatMap((run) => [
			run.receipt ? sumRunSpend([{ spend: spendOf(run.receipt), spendSums: sumsOf(run.receipt) }]) : unpriced,
			// An attempt ledger that could not be read may hide earlier attempts nobody priced.
			...(run.unrecoveredAttempts ? [unpriced] : []),
		]),
	);
	const capped = receipts.flatMap((run) => (run.completedAfterCapPage ? [run.completedAfterCapPage] : []));
	return (
		`${receipts.length} dispatched runs; reported tokens: ${USAGE_FIELDS.map(([key, label]) =>
			key === "cacheRead" && cacheRead !== undefined ? `${label}=${cacheRead}` : `${label}=${totals[key]}`,
		).join(", ")}` +
		(receipts.some((run) => run.kind === "repair")
			? `; repair runs=${receipts.filter((run) => run.kind === "repair").length}`
			: "") +
		`; reported cost=${cost.display}` +
		(capped.length > 0
			? `; pages completed after tool-call cap=${capped.length} (${capped.slice(0, CAPPED_PAGE_LIMIT).join(", ")}${capped.length > CAPPED_PAGE_LIMIT ? `, +${capped.length - CAPPED_PAGE_LIMIT} more` : ""})`
			: "")
	);
}

interface WikiDeadline {
	at: number;
	remainingMs(): number;
}

function explicitWikiDeadline(options: ModelWikiGenerateOptions): WikiDeadline | undefined {
	if (options.runBudgetMs !== undefined && (!Number.isFinite(options.runBudgetMs) || options.runBudgetMs < 0))
		throw new Error("wiki runBudgetMs must be a finite non-negative duration");
	if (options.deadlineAt !== undefined && !Number.isFinite(options.deadlineAt))
		throw new Error("wiki deadlineAt must be a finite timestamp");
	if (options.deadlineAt === undefined && options.runBudgetMs === undefined) return undefined;
	const wallNow = Date.now();
	const at = Math.min(
		options.deadlineAt ?? Number.POSITIVE_INFINITY,
		wallNow + (options.runBudgetMs ?? Number.POSITIVE_INFINITY),
	);
	if (!Number.isFinite(new Date(at).getTime())) throw new Error("wiki deadline exceeds the supported timestamp range");
	const clockNow = performance.now();
	// Keep the admission timestamp fixed while elapsed enforcement is monotonic.
	return { at, remainingMs: () => at - wallNow - (performance.now() - clockNow) };
}

/**
 * Run one wiki dispatch to completion and report how it ended. It never
 * throws: a failed page must not take down the pages around it, and whatever
 * the run wrote before it stopped is already on disk.
 */
/**
 * A broad page can cite more files than a dispatch intent may name. Widen the deepest
 * files to their directories until the list fits, so the repair keeps a narrow read scope.
 */
function repairReadRoots(artifactPath: string, sources: readonly string[]): string[] {
	const depth = (path: string): number => path.replace(/\/$/, "").split("/").length;
	let roots = [...new Set(sources)];
	while (roots.length >= DISPATCH_INTENT_PATH_LIST_CAP) {
		const deepest = Math.max(...roots.map(depth));
		if (deepest <= 1) return [artifactPath, "."];
		roots = [...new Set(roots.map((path) => (depth(path) === deepest ? asDirectoryPathBoundary(dirname(path)) : path)))];
	}
	return [artifactPath, ...roots];
}

const LOCAL_PROVIDER_RE = /^(?:ollama|llama|lmstudio|local|vllm|llamacpp|llama-cpp)/i;
const RFC1918_172_RE = /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/;
const IPV4_LOOPBACK_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const RFC1918_10_RE = /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const RFC1918_192_RE = /^192\.168\.\d{1,3}\.\d{1,3}$/;

function isLocalConnection(connection: { provider?: string; baseUrl?: string } | undefined): boolean {
	if (!connection) return false;
	if (connection.provider && LOCAL_PROVIDER_RE.test(connection.provider)) return true;
	if (!connection.baseUrl) return false;
	try {
		const rawHost = new URL(connection.baseUrl).hostname.toLowerCase();
		const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
		return (
			host === "localhost" ||
			host === "::1" ||
			host === "0.0.0.0" ||
			host.endsWith(".local") ||
			IPV4_LOOPBACK_RE.test(host) ||
			RFC1918_10_RE.test(host) ||
			RFC1918_192_RE.test(host) ||
			RFC1918_172_RE.test(host)
		);
	} catch {
		return false;
	}
}

async function runWikiDispatch(input: {
	dispatch: DispatchContract;
	cwd: string;
	outputDir: string;
	task: string;
	/** Caller-owned page path, relative to cwd; the planner remains unbound. */
	artifactPath?: string;
	planner?: boolean;
	repairSources?: readonly string[];
	route: WikiModelRoute;
	deadline: WikiDeadline | undefined;
	signal?: AbortSignal;
	/** Liveness signal while the dispatch runs, already throttled by the caller. */
	onHeartbeat?: (info: { elapsedMs: number; tools: number }) => void;
}): Promise<WikiDispatchOutcome> {
	const startedAtClock = performance.now();
	let handle: Awaited<ReturnType<DispatchContract["dispatch"]>>;
	try {
		if (input.signal?.aborted) throw new Error("wiki generation stopped");
		if (input.deadline && input.deadline.remainingMs() <= 0)
			throw new Error("explicit wiki deadline reached before admission");
		const stagingRoot = toPosixPath(relative(input.cwd, input.outputDir));
		if (!stagingRoot) throw new Error("wiki staging directory must be below the repository root");
		// The repository is readable; each page writer gets only its own artifact
		// path so parallel writers hold disjoint write roots, while an unbound
		// planner gets the staging directory. Declare those paths directly so
		// absolute filenames in prompt prose cannot become prose-inferred scope
		// tokens (including a sentence-ending period).
		const repair = input.repairSources !== undefined;
		const writeRoots = input.artifactPath ? [input.artifactPath] : [asDirectoryPathBoundary(stagingRoot)];
		const scope = declaredScopeIntent({
			readRoots: repair && input.artifactPath ? repairReadRoots(input.artifactPath, input.repairSources ?? []) : ["."],
			writeRoots,
		});
		if (!scope.ok) throw new Error(`${scope.reason}: ${scope.message}`);
		if (input.artifactPath) makeDirectorySync(dirname(join(input.cwd, input.artifactPath)));
		handle = await input.dispatch.dispatch({
			intent: scope.intent,
			agentId: repair ? "wiki-repair" : WIKI_AGENT_ID,
			executionRole: "builder",
			rootsInPlace: true,
			task: input.task,
			...(input.artifactPath !== undefined
				? { resultContractOverride: { kind: "artifact-report" as const, path: input.artifactPath } }
				: {}),
			cwd: input.cwd,
			requestOrigin: "internal",
			// Wiki pages are generated context too; stable local sampling reduces variation between refreshes.
			sampling: "deterministic",
			noSkills: true,
			...routeFields(input.route),
			// `git` cannot answer anything for this dispatch. The prompt already
			// embeds `git status` and `git log` verbatim, and the staging dir is
			// under the gitignored `.pancode/`, so `op=diff` cannot see the pages this
			// run is writing.
			denyTools: repair
				? ALL_TOOL_NAMES.filter((tool) => tool !== ToolNames.Read && tool !== ToolNames.Grep && tool !== ToolNames.Edit)
				: input.planner
					? [ToolNames.Git, ToolNames.Limitation, ToolNames.Grep, ToolNames.Find, ToolNames.Ls, ToolNames.CodeNav]
					: [ToolNames.Git, ToolNames.Limitation],
			...(repair ? { budget: { toolCalls: 10 } } : input.planner ? { budget: { toolCalls: 2 } } : {}),
			// Only an explicit caller deadline constrains admission; recipe estimates
			// must not become assignment deadlines or restart for each page.
			...(input.deadline ? { assignmentDeadlineAt: input.deadline.at } : {}),
		});
	} catch (err) {
		return { ok: false, phase: "admission", detail: err instanceof Error ? err.message : String(err) };
	}
	let timedOut = false;
	let abortedBySignal = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const onSignalAbort = (): void => {
		abortedBySignal = true;
		input.dispatch.abort(handle.runId);
	};
	if (input.signal) {
		if (input.signal.aborted) onSignalAbort();
		else input.signal.addEventListener("abort", onSignalAbort, { once: true });
	}
	const armDeadline = (): void => {
		if (!input.deadline) return;
		const remaining = input.deadline.remainingMs();
		if (remaining <= 0) {
			timedOut = true;
			input.dispatch.abort(handle.runId, { cause: "timeout", detail: "explicit wiki deadline reached" });
			return;
		}
		// Long explicit deadlines must not overflow Node's timer range into 1ms.
		timer = setTimeout(armDeadline, Math.min(remaining, 2_147_483_647));
		timer.unref();
	};
	armDeadline();
	const safetyDeadline = armInternalDispatchDeadline(input.dispatch, handle.runId, "wiki dispatch");
	let completedTools = 0;
	const heartbeat = setInterval(
		() => input.onHeartbeat?.({ elapsedMs: Math.round(performance.now() - startedAtClock), tools: completedTools }),
		HEARTBEAT_MS,
	);
	heartbeat.unref();
	let receipt: RunResult | undefined;
	try {
		const summary = await drainDispatchEvents(handle.events, (tools) => {
			completedTools = tools;
		});
		receipt = await handle.finalPromise;
		const attempts = collectWikiAttempts(input.dispatch, handle.runId, receipt);
		const spanned = attempts?.count ?? 1;
		if (abortedBySignal || input.signal?.aborted)
			return {
				ok: false,
				phase: "writer",
				runId: handle.runId,
				receipt,
				...(attempts ? { attempts } : {}),
				detail: `wiki generation stopped; ${summaryDetail(summary, startedAtClock, spanned)}`,
			};
		if (timedOut || safetyDeadline.timedOut())
			return {
				ok: false,
				phase: "writer",
				runId: handle.runId,
				receipt,
				...(attempts ? { attempts } : {}),
				detail: `${timedOut ? "timed out: explicit wiki deadline reached" : safetyDeadline.message()}; ${summaryDetail(summary, startedAtClock, spanned)}`,
			};
		if (receipt.exitCode !== 0) {
			input.dispatch.abort(handle.runId);
			return {
				ok: false,
				phase: "writer",
				runId: handle.runId,
				receipt,
				...(attempts ? { attempts } : {}),
				detail: `${receiptFailure(receipt)}; ${summaryDetail(summary, startedAtClock, spanned)}`,
			};
		}
		return {
			ok: true,
			phase: "writer",
			runId: handle.runId,
			receipt,
			...(attempts ? { attempts } : {}),
			detail: summaryDetail(summary, startedAtClock, spanned),
		};
	} catch (err) {
		if (!timedOut && !abortedBySignal) input.dispatch.abort(handle.runId);
		receipt = await handle.finalPromise.catch(() => undefined);
		const attempts = collectWikiAttempts(input.dispatch, handle.runId, receipt);
		const reason =
			abortedBySignal || input.signal?.aborted
				? "wiki generation stopped"
				: timedOut
					? "timed out: explicit wiki deadline reached"
					: safetyDeadline.timedOut()
						? safetyDeadline.message()
						: err instanceof Error
							? err.message
							: String(err);
		return {
			ok: false,
			phase: "writer",
			runId: handle.runId,
			...(receipt ? { receipt } : {}),
			...(attempts ? { attempts } : {}),
			detail: `${reason}; elapsed ${formatElapsed(performance.now() - startedAtClock)}`,
		};
	} finally {
		if (input.signal) input.signal.removeEventListener("abort", onSignalAbort);
		clearInterval(heartbeat);
		safetyDeadline.clear();
		clearTimeout(timer);
	}
}

function receiptFailure(receipt: RunResult): string {
	const code = receipt.outcomeCode ? ` (${receipt.outcomeCode})` : "";
	const detail = wikiLimitationNote(receipt.outcomeDetail ?? "").slice(0, 350);
	return `exit ${receipt.exitCode}${code}${detail ? `: ${detail}` : ""}`;
}

/** The grader uses worker_partial_work for both partly_done and not_done when a worker mutated files. */
function wikiDispatchReport(outcome: WikiDispatchOutcome) {
	const receipt = outcome.phase === "writer" ? outcome.receipt : undefined;
	const completion = builderReportFinish({ kind: "artifact-report" }, receipt?.output?.text ?? null)?.completion;
	const partial = receipt?.outcomeCode === "worker_partial_work";
	const notes = new Set([
		...(completion?.limitations.map(({ what, why }) => `${what} (${why})`) ?? []),
		...(receipt?.recordedLimitations?.map(({ scope, reason }) => `${scope} (${reason})`) ?? []),
	]);
	if (partial && notes.size === 0) notes.add(receipt.outcomeDetail || "worker reported partial work");
	return {
		partlyDone: partial && completion?.state === "partly_done",
		capped: receipt?.outcomeCode === "worker_tool_call_cap_exhausted",
		limitation: wikiLimitationNote([...notes].join("; ")),
	};
}

/**
 * The planning pass. It rewrites a plan file that already holds a usable
 * candidate. A usable revision survives a planner failure; otherwise the
 * harness keeps the candidate.
 */
async function runPlanPhase(
	dispatch: DispatchContract,
	input: WikiGenerateInput,
	route: WikiModelRoute,
	deadline: WikiDeadline | undefined,
	receipts: WikiReceipts,
	signal?: AbortSignal,
): Promise<WikiPlan> {
	// The pre-seeded candidate also parses as a valid plan, even if dispatch never started.
	const planHash = (): string | undefined => {
		try {
			return sha256Hex(readFileSync(join(input.outputDir, WIKI_PLAN_FILE)));
		} catch {
			return undefined;
		}
	};
	const seedHash = planHash();
	input.progress?.({ phase: "generate", status: "started", message: "planning wiki pages" });
	const outcome = await runWikiDispatch({
		dispatch,
		cwd: input.cwd,
		outputDir: input.outputDir,
		planner: true,
		task: buildWikiPlanPrompt({
			cwd: input.cwd,
			mode: input.mode,
			codewiki: input.codewiki,
			generation: input.generation,
			plan: input.plan,
			unclaimedAreas: input.unclaimedAreas,
			outputDir: input.outputDir,
			gitHead: input.gitHead ?? null,
		}),
		route,
		deadline,
		...(signal ? { signal } : {}),
		onHeartbeat: ({ elapsedMs, tools }) =>
			input.progress?.({
				phase: "generate",
				status: "running",
				message: `still planning (elapsed ${formatElapsed(elapsedMs)}, ${tools} tool calls)`,
				detail: `planner estimate ${Math.round(PLAN_ESTIMATE_MS / 60000)}m; healthy work may continue longer`,
			}),
	});
	const revised = readAuthoredWikiPlan(input.outputDir, input.plan);
	const accepted = revised !== null && (outcome.ok || planHash() !== seedHash);
	const plan = accepted ? revised : input.plan;
	const usage = dispatchUsage(outcome, receipts);
	const { limitation } = wikiDispatchReport(outcome);
	const count = `${plan.pages.length} page${plan.pages.length === 1 ? "" : "s"}`;
	input.progress?.({
		phase: "generate",
		status: "completed",
		message: accepted
			? `${outcome.ok ? "plan has" : "accepted authored plan with"} ${count}`
			: "planner supplied no usable revision; using the indexed candidate plan",
		detail: `${limitation ? `limitation: ${limitation}; ` : ""}${outcome.detail}${usage}`,
	});
	return plan;
}

/** Write or repair one page, then checkpoint its actual publication outcome. */
async function runPagePhase(
	dispatch: DispatchContract,
	input: WikiGenerateInput,
	plan: WikiPlan,
	page: WikiPlanPage,
	route: WikiModelRoute,
	position: { index: number; total: number },
	deadline: WikiDeadline | undefined,
	receipts: WikiReceipts,
	commitPage: (updatedPage: WikiPlanPage, baseline: NonNullable<WikiPlan["sourceContent"]>) => WikiPlan,
	signal?: AbortSignal,
	repair = page.lastFailure?.phase === "validation" && Boolean(page.lastFailure.runId),
): Promise<WikiPlan> {
	const seeded = existsSync(join(input.outputDir, page.path));
	const baseline = plan.sourceContent ?? captureWikiSourceContent(input.cwd);
	const sources = [
		...new Set([
			...page.sources,
			...(page.dependencies ?? []),
			...(pageSourceIndex(input.outputDir, input.cwd).get(page.path) ?? []),
		]),
	];
	const stable = (dependencies: readonly string[] = []): boolean => {
		const current = captureWikiSourceContent(input.cwd);
		// Repair exists to fix unresolved citations, so only observed claims can veto it.
		const observed = observedWikiSources(baseline, current, [...sources, ...dependencies]);
		return (
			wikiSourcesMatch(baseline, current) && (observed.length === 0 || wikiSourcesMatch(baseline, current, observed))
		);
	};
	const diagnostic = seeded
		? inspectWikiPageEvidence({
				pagePath: page.path,
				outputDir: input.outputDir,
				sourceRoot: input.cwd,
				plan,
			})
		: undefined;
	for (const dependency of diagnostic?.dependencies ?? diagnostic?.resolvedDependencies ?? []) {
		if (!sources.includes(dependency)) sources.push(dependency);
	}
	const draftHash = diagnostic?.draftHash ?? "";
	if (
		repair &&
		(!draftHash ||
			!plan.sourceContent ||
			diagnostic?.validationKind === "coverage" ||
			!stable(diagnostic?.dependencies ?? diagnostic?.resolvedDependencies))
	)
		repair = false;
	const kind = repair ? "repair" : "writer";
	input.progress?.({
		phase: "generate",
		status: "started",
		message: `${repair ? "repairing" : "writing"} ${page.path} (${position.index}/${position.total})`,
	});
	const outcome = await runWikiDispatch({
		dispatch,
		cwd: input.cwd,
		outputDir: input.outputDir,
		artifactPath: toPosixPath(relative(input.cwd, join(input.outputDir, page.path))),
		...(repair ? { repairSources: sources } : {}),
		task: repair
			? buildWikiRepairPrompt({
					cwd: input.cwd,
					outputDir: input.outputDir,
					page,
					draftHash,
					diagnostics: diagnostic?.allReasons ?? diagnostic?.reasons ?? [],
					sources,
				})
			: buildWikiPagePrompt({
					depth: input.generation.depth,
					cwd: input.cwd,
					codewiki: input.codewiki,
					page,
					siblings: plan.pages,
					...(input.decisions ? { decisions: input.decisions } : {}),
					outputDir: input.outputDir,
					seeded,
					...(seeded && diagnostic ? { diagnostics: diagnostic.allReasons ?? diagnostic.reasons } : {}),
					...(plan.sourceContent ? { sourceContent: plan.sourceContent } : {}),
				}),
		route,
		deadline,
		...(signal ? { signal } : {}),
		onHeartbeat: ({ elapsedMs, tools }) =>
			input.progress?.({
				phase: "generate",
				status: "running",
				message: `still ${repair ? "repairing" : "writing"} ${page.path} (${position.index}/${position.total}, elapsed ${formatElapsed(elapsedMs)}, ${tools} tool calls)`,
				...(repair
					? {}
					: { detail: `page estimate ${Math.round(PAGE_ESTIMATE_MS / 60000)}m; healthy work may continue longer` }),
			}),
	});
	if (signal?.aborted) {
		const usage = dispatchUsage(outcome, receipts, kind);
		input.progress?.({
			phase: "generate",
			status: "completed",
			message: `stopped while ${repair ? "repairing" : "writing"} ${page.path} (${position.index}/${position.total})`,
			current: position.index,
			total: position.total,
			detail: `${outcome.detail}${usage}`,
		});
		return plan;
	}
	// Mutation alone covers the whole staging tree. Interrupted writers must also have changed
	// this particular draft; check those same bounded, contained bytes at the publication gate.
	const report = wikiDispatchReport(outcome);
	const interrupted =
		outcome.phase === "writer" &&
		(report.capped || report.partlyDone) &&
		outcome.receipt?.toolActivity?.mutatingSucceeded === true &&
		(!seeded || draftHash !== "");
	const evidence =
		outcome.ok || interrupted
			? inspectWikiPageEvidence({
					pagePath: page.path,
					outputDir: input.outputDir,
					sourceRoot: input.cwd,
					plan,
					...(!outcome.ok ? { changedFrom: draftHash } : {}),
					...(repair ? { quoteInvalidInline: true as const } : {}),
				})
			: undefined;
	const delivered = outcome.ok || evidence?.draftHash !== undefined;
	const limitation = wikiLimitationNote([repair && page.limitation, report.limitation].filter(Boolean).join("; "));
	const written = delivered && evidence?.ok === true && (!repair || stable(evidence.dependencies));
	// dispatch() returns the first attempt's id; after a transient retry the page was authored by the terminal run.
	const authorRunId = outcome.phase === "writer" ? (outcome.attempts?.terminalRunId ?? outcome.runId) : undefined;
	if (evidence && authorRunId !== undefined) {
		const sourceSnapshotHash = sha256Hex(
			JSON.stringify(Object.entries(baseline).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
		);
		const allReasons = evidence.allReasons ?? evidence.reasons;
		const reasons = allReasons.slice(0, SIDECAR_REASON_LIMIT);
		const omittedReasons = allReasons.length - reasons.length;
		try {
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(authorRunId)) throw new Error("invalid validation run id");
			safeResourceWrite(
				// Beside the run's recording, outside the telemetry tree, which only the telemetry domain writes (#434).
				join(pancodeStateDir(), "runs", authorRunId, "wiki-validation.json"),
				`${JSON.stringify(
					{
						version: 1,
						page: page.path,
						attempt: page.attempts + 1,
						runId: authorRunId,
						assignment: kind,
						validationKind: evidence.validationKind ?? "evidence",
						ok: evidence.ok,
						written,
						reasons: reasons.map((reason) => redactSecretString(reason).slice(0, SIDECAR_REASON_MAX_CHARS)),
						...(omittedReasons > 0 ? { omittedReasons } : {}),
						...(evidence.relevance
							? {
									relevance: {
										flags: evidence.relevance.flags.map((flag) => ({
											citation: redactSecretString(flag.citation).slice(0, SIDECAR_REASON_MAX_CHARS),
											identifier: redactSecretString(flag.identifier).slice(0, SIDECAR_REASON_MAX_CHARS),
											lines: flag.lines,
										})),
										summary: redactSecretString(evidence.relevance.summary).slice(0, SIDECAR_REASON_MAX_CHARS),
									},
								}
							: {}),
						sourceSnapshotHash,
						sourceTreeHash: plan.sourceTreeHash ?? null,
						sourceGitHead: plan.sourceGitHead ?? null,
					},
					null,
					2,
				)}\n`,
				{ encoding: "utf8" },
			);
		} catch (error) {
			input.progress?.({
				phase: "generate",
				status: "running",
				message: `could not record validation for ${page.path}`,
				detail: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const receiptIndex = receipts.length;
	const usage = dispatchUsage(outcome, receipts, kind);
	const completedAfterCap = written && report.capped;
	const capReceipt = receipts[receiptIndex];
	if (completedAfterCap && capReceipt) capReceipt.completedAfterCapPage = page.path;
	const validation = repair && !delivered ? diagnostic : evidence;
	const detail =
		validation && !validation.ok
			? // Reasons lead because lastFailure.detail is cut to 500 chars, and elapsed time or tool mix must not push them out.
				`evidence check failed: ${JSON.stringify(validation.reasons)}; ${outcome.detail}`
			: delivered && repair && !written
				? `${outcome.detail}; source baseline changed during repair; full writer required next invocation`
				: outcome.detail;
	const nextPage: WikiPlanPage = {
		...page,
		status: written ? "written" : "pending",
		...(evidence
			? {
					dependencies: written
						? (evidence.dependencies ?? [])
						: [...new Set([...(page.dependencies ?? []), ...(evidence.resolvedDependencies ?? [])])],
				}
			: {}),
		attempts: page.attempts + (outcome.phase === "writer" ? 1 : 0),
	};
	if (delivered && limitation) nextPage.limitation = limitation;
	else delete nextPage.limitation;
	if (completedAfterCap) nextPage.completedAfterCap = true;
	else delete nextPage.completedAfterCap;
	if (written) delete nextPage.lastFailure;
	else
		nextPage.lastFailure = {
			phase: repair || evidence?.validationKind === "coverage" ? "writer" : delivered ? "validation" : outcome.phase,
			detail: (repair ? `repair failed: ${detail}; full writer required next invocation` : detail)
				.replace(/\s+/gu, " ")
				.slice(0, 500),
			...(authorRunId !== undefined ? { runId: authorRunId } : {}),
		};
	const next = commitPage(nextPage, baseline);
	const note = written && limitation ? `limitation: ${limitation}; ` : "";
	const relevance = evidence?.relevance ? `; ${redactSecretString(evidence.relevance.summary)}` : "";
	input.progress?.({
		phase: "generate",
		status: "completed",
		message: `${written ? (repair ? "repaired" : "wrote") : repair ? "could not repair" : "could not write"} ${page.path}${completedAfterCap ? " after tool-call cap" : ""} (${position.index}/${position.total})`,
		current: position.index,
		total: position.total,
		// The non-gating relevance note rides the progress line only; it never enters lastFailure or retries.
		detail: `${repair ? "repair; " : ""}${note}${detail}${usage}${relevance}`,
	});
	if (
		!repair &&
		!outcome.ok &&
		!interrupted &&
		outcome.phase === "writer" &&
		outcome.receipt?.outcomeCode === "result_contract_exhausted" &&
		!signal?.aborted &&
		(!deadline || deadline.remainingMs() > 0)
	) {
		const pending = next.pages.find((entry) => entry.path === page.path);
		if (pending && pending.attempts < 2)
			return runPagePhase(dispatch, input, next, pending, route, position, deadline, receipts, commitPage, signal, false);
	}
	if (
		!repair &&
		!input.retryPending &&
		delivered &&
		evidence &&
		!evidence.ok &&
		evidence.validationKind !== "coverage" &&
		!signal?.aborted &&
		(!deadline || deadline.remainingMs() > 0)
	) {
		const pending = next.pages.find((entry) => entry.path === page.path);
		if (
			pending &&
			pending.attempts < MAX_PAGE_ATTEMPTS &&
			existsSync(join(input.outputDir, page.path)) &&
			stable(evidence.dependencies ?? evidence.resolvedDependencies)
		)
			return runPagePhase(dispatch, input, next, pending, route, position, deadline, receipts, commitPage, signal, true);
	}
	return next;
}

async function generateWikiWithDocumenter(
	dispatch: DispatchContract,
	input: WikiGenerateInput,
	receipts: WikiReceipts,
	route: WikiModelRoute = {},
	deadline?: WikiDeadline,
	signal?: AbortSignal,
	pageConcurrency = 1,
): Promise<void> {
	signal?.throwIfAborted();
	const startedAtClock = performance.now();
	const checkAnchors = (plan: WikiPlan): WikiPlan =>
		validateWikiPlanAnchors(plan, input.cwd, (page, sources) =>
			input.progress?.({
				phase: "generate",
				status: "completed",
				message: `rejected invalid anchors for ${page}`,
				detail: sources.map((source) => JSON.stringify(source)).join(", "),
			}),
		);
	let plan = checkAnchors(input.plan);
	if (
		!input.replan &&
		input.mode === "update" &&
		input.unclaimedAreas.length === 0 &&
		plan.pages.every((page) => page.status === "written")
	) {
		input.progress?.({
			phase: "generate",
			status: "running",
			message: "all wiki evidence is current; no model dispatch needed",
		});
		return;
	}
	const routeDetail = [
		route.connection,
		route.model,
		route.thinkingLevel ? `thinking=${route.thinkingLevel}` : undefined,
	]
		.filter((value): value is string => value !== undefined)
		.join("/");
	input.progress?.({
		phase: "generate",
		status: "running",
		message: "dispatching wiki writers",
		detail: `one page per dispatch${routeDetail ? `; ${routeDetail}` : ""}`,
	});

	// Keep page paths stable while updating their source evidence. Only new
	// areas, a changed depth, or --replan need the repository-wide planner.
	if (!input.resumed) {
		const planFilePath = join(input.outputDir, WIKI_PLAN_FILE);
		let planSnapshot: Buffer | null = null;
		try {
			planSnapshot = readFileSync(planFilePath);
		} catch {
			planSnapshot = null;
		}
		const restorePlanSnapshot = (): void => {
			try {
				if (planSnapshot !== null) writeFileSync(planFilePath, planSnapshot);
				else rmSync(planFilePath, { force: true });
			} catch {
				// best-effort restore of trusted checkpoint
			}
		};
		try {
			plan = checkAnchors(await runPlanPhase(dispatch, { ...input, plan }, route, deadline, receipts, signal));
		} catch (error) {
			if (signal?.aborted) restorePlanSnapshot();
			throw error;
		}
		if (signal?.aborted) {
			restorePlanSnapshot();
			signal.throwIfAborted();
		}
	}
	signal?.throwIfAborted();
	writeWikiPlanFile(input.outputDir, plan);

	const onlyPages = input.onlyPages ? new Set(input.onlyPages) : null;
	if (onlyPages) {
		const unknown = [...onlyPages].filter((path) => !plan.pages.some((page) => page.path === path));
		if (unknown.length > 0) {
			throw new Error(`wiki --pages names paths the plan does not hold: ${unknown.join(", ")}`);
		}
	}
	const allPending = pendingPages(plan, input.retryPending).filter((page) => !onlyPages || onlyPages.has(page.path));
	const queue = input.maxPages !== undefined ? allPending.slice(0, Math.max(0, Math.floor(input.maxPages))) : allPending;
	if (queue.length === 0) {
		const pending = plan.pages.filter((page) => page.status !== "written").length;
		input.progress?.({
			phase: "generate",
			status: "running",
			message:
				pending > 0
					? `${pending} pending page${pending === 1 ? " has" : "s have"} exhausted writer attempts`
					: "every planned page is already current",
		});
		return;
	}
	// Say the shape of the wait before starting it. A 20-page wiki is 20 model
	// runs and can legitimately take most of an hour, which is longer than any
	// default command timeout an operator is likely to have wrapped around it.
	{
		const estimateMs = Math.min(RUN_ESTIMATE_MS, queue.length * PAGE_ESTIMATE_MS);
		input.progress?.({
			phase: "generate",
			status: "running",
			message: `${queue.length} page${queue.length === 1 ? "" : "s"} to write, one model run each`,
			detail: `estimate ${Math.round(estimateMs / 60000)}m; activity summaries every ${Math.round(HEARTBEAT_MS / 1000)}s; finished pages are kept if the run stops early${deadline ? `; explicit deadline ${new Date(deadline.at).toISOString()}` : "; healthy work may continue beyond estimates"}`,
		});
	}
	const commitPage = (updatedPage: WikiPlanPage, baseline: NonNullable<WikiPlan["sourceContent"]>): WikiPlan => {
		plan = {
			...plan,
			sourceContent: plan.sourceContent ?? baseline,
			pages: plan.pages.map((entry) => (entry.path === updatedPage.path ? updatedPage : entry)),
		};
		writeWikiPlanFile(input.outputDir, plan);
		return plan;
	};
	const workerCount = Math.max(1, Math.min(pageConcurrency, queue.length));
	let nextIndex = 0;
	let deadlineLogged = false;
	const runWorker = async (): Promise<void> => {
		while (true) {
			signal?.throwIfAborted();
			const index = nextIndex;
			if (index >= queue.length) return;
			nextIndex += 1;
			if (deadline && deadline.remainingMs() <= 0) {
				if (!deadlineLogged) {
					deadlineLogged = true;
					const left = queue.length - index;
					input.progress?.({
						phase: "generate",
						status: "running",
						message: `explicit deadline reached with ${left} page${left === 1 ? "" : "s"} unwritten`,
						detail: `elapsed ${formatElapsed(performance.now() - startedAtClock)}; staged pages are kept and promoted`,
					});
				}
				return;
			}
			const page = queue[index];
			if (!page) return;
			const current = plan.pages.find((entry) => entry.path === page.path) ?? page;
			if (current.status === "written" || (!input.retryPending && current.attempts >= MAX_PAGE_ATTEMPTS)) continue;
			await runPagePhase(
				dispatch,
				input,
				plan,
				current,
				route,
				{
					index: index + 1,
					total: queue.length,
				},
				deadline,
				receipts,
				commitPage,
				signal,
			);
		}
	};
	await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

const SIDE_ROUTE_ROLE: RoleSpec = {
	id: "side",
	group: "side",
	wants: "fast",
	verbs: ["chat"],
	tools: false,
	images: false,
	fallsBackToMain: false,
};

async function loadWikiDispatch(route: WikiModelRoute = {}): Promise<{
	dispatch: DispatchContract;
	effectiveRoute: WikiModelRoute;
	pageConcurrency: number;
	stop(): Promise<void>;
}> {
	const host = await bootDispatchHost({
		command: "context wiki",
		journalRunEvents: true,
	});
	const { dispatch, stop } = host;
	if (!dispatch) {
		await stop();
		throw new Error("wiki writer dispatch unavailable");
	}
	let refusal: string | null;
	try {
		refusal = await host.startWorkerHooks();
	} catch (err) {
		await stop();
		throw err;
	}
	if (refusal !== null) {
		await stop();
		throw new Error(`pancode context wiki: ${refusal}`);
	}
	const providers = host.loaded.getContract("providers");
	const role = route.useSideRoute ? SIDE_ROUTE_ROLE : agentRole(WIKI_AGENT_ID, "balanced");
	const resolution = routeOf(host.settings, role);
	const first = resolution.targets[0];
	const resolved = first ? targetWithDefaultModel(host.settings, first) : null;
	const connectionId = route.connection ?? resolved?.connection ?? null;
	const effectiveRoute: WikiModelRoute = route.useSideRoute
		? {
				...route,
				...(route.connection === undefined && resolved?.connection ? { connection: resolved.connection } : {}),
				...(route.model === undefined && resolved?.model ? { model: resolved.model } : {}),
			}
		: route;
	const connection = connectionId && providers ? providers.getConnection(connectionId) : undefined;
	const pageConcurrency = isLocalConnection(
		connection
			? { provider: connection.runtime, ...(connection.url !== undefined ? { baseUrl: connection.url } : {}) }
			: undefined,
	)
		? 1
		: 3;
	return { dispatch, effectiveRoute, pageConcurrency, stop };
}

/**
 * Resolve the wire model id the wiki dispatches will run on through the shared route table, so wiki metadata records
 * the real model instead of a placeholder. Best-effort and never throws.
 */
export async function resolveDocumenterModelId(route: WikiModelRoute = {}): Promise<string> {
	const loaded = await loadDomains([ConfigDomainModule, ProvidersDomainModule]);
	try {
		const config = loaded.getContract("config");
		const providers = loaded.getContract("providers");
		if (!config || !providers) return UNRESOLVED_DOCUMENTER_MODEL;
		const settings = config.get();
		const role = route.useSideRoute ? SIDE_ROUTE_ROLE : agentRole(WIKI_AGENT_ID, "balanced");
		const resolution = routeOf(settings, role);
		const first = resolution.targets[0];
		const resolved = first ? targetWithDefaultModel(settings, first) : null;
		const connectionId = route.connection ?? resolved?.connection ?? null;
		if (!connectionId) return UNRESOLVED_DOCUMENTER_MODEL;
		const connection = providers.getConnection(connectionId);
		const requestedModel = route.model ?? resolved?.model ?? connection?.defaultModel ?? null;
		if (!requestedModel) return UNRESOLVED_DOCUMENTER_MODEL;
		const status = providers.list().find((entry) => entry.connection.id === connectionId);
		return status ? canonicalizeWireModelId(status, requestedModel) : requestedModel;
	} catch {
		return UNRESOLVED_DOCUMENTER_MODEL;
	} finally {
		await loaded.stop();
	}
}

/**
 * Compute a read-only wiki preflight preview from CLI without booting dispatch.
 * Performs zero model calls and zero disk writes.
 */
export async function resolveWikiPreflightCli(input: {
	cwd: string;
	action: WikiPreflightAction;
	depth?: WikiDepth;
	replan?: boolean;
	retryPending?: boolean;
	onlyPages?: ReadonlyArray<string>;
	maxPages?: number;
	route?: WikiModelRoute;
}): Promise<WikiPreflightResult> {
	const loaded = await loadDomains([ConfigDomainModule, ProvidersDomainModule]);
	try {
		const config = loaded.getContract("config");
		const providers = loaded.getContract("providers");
		if (!config || !providers) {
			throw new Error("wiki preflight requires config and providers domains");
		}
		const preflightInput: ComputeWikiPreflightInput = {
			cwd: input.cwd,
			action: input.action,
			settings: config.get(),
			providers,
			...(input.depth !== undefined ? { depth: input.depth } : {}),
			...(input.replan ? { replan: true } : {}),
			...(input.retryPending ? { retryPending: true } : {}),
			...(input.onlyPages ? { onlyPages: input.onlyPages } : {}),
			...(input.maxPages !== undefined ? { maxPages: input.maxPages } : {}),
			...(input.route
				? {
						route: {
							...(input.route.connection !== undefined ? { connection: input.route.connection } : {}),
							...(input.route.model !== undefined ? { model: input.route.model } : {}),
							...(input.route.useSideRoute ? { useSideRoute: true } : {}),
						},
					}
				: {}),
		};
		return computeWikiPreflight(preflightInput);
	} finally {
		await loaded.stop();
	}
}

/**
 * A standalone wiki command owns a dispatch runtime outside the main entry
 * orchestrator. Hold its signal ownership until workers settle, including
 * their 500ms forced-kill window, then stop domains before exiting. This is
 * scoped to the runtime we loaded; injected dispatches keep their caller's
 * lifecycle. The signal budget fits inside the enclosing editor shell grace.
 */
async function withWikiDispatchLifecycle(
	runtime: { dispatch: Pick<DispatchContract, "drain">; stop(): Promise<void> },
	generate: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
	setShutdownTextWrapper(wrapTextWithAnsi);
	const abort = new AbortController();
	let closing: Promise<void> | null = null;
	let interrupted: Promise<void> | null = null;
	const close = (): Promise<void> => {
		closing ??= (async () => {
			let failure: { error: unknown } | null = null;
			try {
				await runtime.dispatch.drain();
			} catch (error) {
				failure = { error };
			}
			try {
				await runtime.stop();
			} catch (error) {
				if (failure) writeShutdownNotice(`pancode context wiki: domain cleanup failed: ${String(error)}`);
				else failure = { error };
			}
			if (failure) throw failure.error;
		})();
		return closing;
	};
	const exitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
	const onSignal = (signal: keyof typeof exitCodes): void => {
		if (interrupted) return;
		abort.abort(new Error(`wiki generation interrupted by ${signal}`));
		interrupted = (async () => {
			const completed = await runWithBudget(close, 2000, (error) => {
				writeShutdownNotice(`pancode context wiki: shutdown failed: ${String(error)}`);
			});
			if (!completed) writeShutdownNotice("pancode context wiki: shutdown exceeded 2000ms budget");
			process.exit(exitCodes[signal]);
		})();
	};
	for (const signal of Object.keys(exitCodes) as Array<keyof typeof exitCodes>) process.on(signal, onSignal);
	let failure: { error: unknown } | null = null;
	try {
		await generate(abort.signal);
	} catch (error) {
		failure = { error };
	}
	try {
		if (interrupted) await interrupted;
		else await close();
	} catch (error) {
		if (failure) writeShutdownNotice(`pancode context wiki: cleanup failed: ${String(error)}`);
		else failure = { error };
	} finally {
		for (const signal of Object.keys(exitCodes) as Array<keyof typeof exitCodes>) process.off(signal, onSignal);
	}
	if (failure) throw failure.error;
}

function combineAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
	const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
	if (active.length === 0) return undefined;
	if (active.length === 1) return active[0];
	return AbortSignal.any(active);
}

export function modelWikiGenerate(options: ModelWikiGenerateOptions = {}): WikiGenerate {
	return async (input) => {
		const deadline = explicitWikiDeadline(options);
		const callerSignal = combineAbortSignals(options.signal, input.signal);
		const receipts: WikiReceipts = [];
		try {
			if (options.dispatch) {
				await generateWikiWithDocumenter(options.dispatch, input, receipts, options.route, deadline, callerSignal, 1);
				return;
			}
			const { dispatch, effectiveRoute, pageConcurrency, stop } = await loadWikiDispatch(options.route);
			await withWikiDispatchLifecycle({ dispatch, stop }, (lifecycleSignal) =>
				generateWikiWithDocumenter(
					dispatch,
					input,
					receipts,
					effectiveRoute,
					deadline,
					combineAbortSignals(lifecycleSignal, callerSignal),
					pageConcurrency,
				),
			);
		} finally {
			input.progress?.({
				phase: "generate",
				status: "completed",
				message: "wiki invocation usage",
				detail: invocationUsage(receipts),
			});
		}
	};
}
