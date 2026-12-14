// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { PancodeSettings } from "../../core/config.js";
import type { CatalogRanker, PrecomputedRanking } from "../../core/precomputed-rank.js";
import { settingsAwareness } from "../../core/settings-awareness.js";
import { SKILL_SUGGESTION_ANCHOR, type SkillLoadRefusal, type SkillRefusalKind } from "../../core/skill-activation.js";
import type { ContextRecalledPayload } from "../../core/telemetry/live-events.js";
import { ToolNames } from "../../core/tool-names.js";
import { mailHost } from "../../domains/agentives/index.js";
import type { AgentSpec } from "../../domains/agents/spec.js";
import type { BudgetProvider } from "../../domains/context/budget/inspection.js";
import { requestFits } from "../../domains/context/budget/request-fit.js";
import type { WorkerRecall } from "../../domains/context/worker/recall.js";
import { foldWorkingSet } from "../../domains/context/working-set/fold.js";
import {
	buildRecallFields,
	recallableRefListing,
	recallErrorMessage,
	recallParentTurnId,
	resolveRecall,
	resolveRecallByPath,
} from "../../domains/context/working-set/recall.js";
import type { BudgetEconomicsPort, RouteBreakerView } from "../../domains/dispatch/contract.js";
import {
	buildSkillCatalogView,
	checkSkillDrift,
	checkSkillDriftBatch,
	discoverMarketplaceSkills,
	installedSkillNames,
	installedSkillPacks,
	type LoadSkillsInput,
	loadSkills,
	type MarketplaceSkill,
	modelVisibleSkills,
	type Skill,
	type SkillCatalogRowKind,
	skillVerification,
} from "../../domains/hub/index.js";
import { withPluginDiscoveryPass } from "../../domains/plugins/index.js";
import { guidanceForSettings } from "../../domains/prompts/runtime-guidance.js";
import { type RouteInventoryAgent, type RoutePlan, routeUnusableForInventory } from "../../domains/providers/index.js";
import type { UsageSnapshot } from "../../domains/quota/types.js";
import { estimateAgentMessageTokens } from "../../domains/session/context-accounting.js";
import type { SessionEntryInput } from "../../domains/session/contract.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import type { WorkspaceSnapshot } from "../../domains/session/workspace/index.js";
import type { BuiltinToolSurface } from "../builtin-tool-catalog.js";
import {
	commitObservationReservation,
	finalizeObservation,
	OBSERVE_SELF_CAPS,
	type ObservationReservation,
	observationBudgetExhausted,
	releaseObservation,
	reserveObservation,
} from "../observation.js";
import type { ToolInvokeOptions } from "../registry/contract.js";
import type { ToolResult } from "../tool-spec.js";
import { truncateHead } from "../truncate.js";
import { listDocsCorpus, searchDocs } from "./docs-engine.js";
import { buildHarnessReview, buildRoutePlanView, type KeymapView, projectRouteInventory } from "./harness-review.js";
import {
	type ContextMcpSkillDeps,
	contextSkillLoadInput,
	createMcpSkillActivation,
	isMcpSkill,
	type McpSkill,
	type McpSkillActivation,
	mcpSkillConfirmation,
} from "./mcp-skills.js";
import type { ContextSemanticDeps } from "./semantic.js";
import { runSemanticScope, semanticUnavailable } from "./semantic.js";
import { createContextToolSurface } from "./surface.js";

/**
 * The context tool: one OBSERVE entry point for material about the working
 * environment rather than the tree itself. scope=workspace returns the session
 * workspace snapshot, scope=skills lists available skills or loads a requested
 * skill body, scope=recall readmits an
 * evicted tool-result body by ref and records the `contextRecall` entry.
 * scope=semantic explicitly searches the optional index for bounded source locators.
 */

const DEFAULT_TREE_ENTRIES = 50;

interface ContextWorkspaceDeps {
	hasSession(): boolean;
	getSnapshot(): WorkspaceSnapshot | null;
	probeWorkspace(): WorkspaceSnapshot;
	saveSnapshot(snapshot: WorkspaceSnapshot): void;
}

/** Ledger access for scope=recall: read the full ledger, fold it at the live leaf, append the recall record. */
interface ContextSessionDeps {
	hasSession(): boolean;
	readEntries(): ReadonlyArray<SessionEntry>;
	/** The live append point (`/tree` pin or tree leaf); undefined lets the fold infer it. */
	activeLeafTurnId(): string | undefined;
	/** Session working directory, so recall by path keys the file the way the path index does; null when unknown. */
	cwd?: () => string | null;
	appendEntry(entry: SessionEntryInput): SessionEntry;
	/** Called after the recall entry is recorded; the orchestrator publishes it as "context.recalled". */
	onRecalled?: (payload: ContextRecalledPayload) => void;
}

interface ContextToolDeps {
	/** Host-owned settings gate and lazy ownership-scoped search bridge. */
	semantic?: ContextSemanticDeps;
	/** Refreshes this run's native budget; absent for external/worker registries. */
	getContextBudget?: BudgetProvider;
	/** The caller's own economics view (S16): the session's, or a worker's envelope; absent reads unavailable. */
	getBudgetEconomics?: BudgetEconomicsPort;
	/** Live session view, including overrides. Omit when no authoritative settings snapshot exists. */
	getSettings?: () => Readonly<PancodeSettings>;
	/** Read-only default route plan (R4's `planRoutes()`) and inventory for settings, plan and review scopes. */
	getRoutePlan?: () => RoutePlan | null;
	/** Discovered agent specs for role routing projection and review. */
	getAgentSpecs?: () => ReadonlyArray<AgentSpec>;
	/** Effective keymap (registry plus operator overrides) projected by the host without importing interactive UI. */
	getKeymap?: () => KeymapView | null;
	/** In-process circuit breakers for route cooling findings in `scope="review"`. */
	getRouteBreakers?: () => ReadonlyArray<RouteBreakerView>;
	/** Run-scoped evidence port; never reads or appends the parent session. */
	workerRecall?: WorkerRecall;
	getCwd?: () => string;
	getSkillLoaderOptions?: () => Pick<
		LoadSkillsInput,
		"trustProjectCompatRoots" | "disableDiscovery" | "explicitSkillPaths" | "mcp"
	>;
	/** Skills trusted MCP servers serve; absent, the catalog lists none. */
	mcpSkills?: ContextMcpSkillDeps;
	/**
	 * The activation for mcpSkills, given by a host that registers the approval
	 * card on a lazy context surface so card and load share one record of what
	 * was asked. Absent, the tool builds its own.
	 */
	mcpSkillActivation?: McpSkillActivation;
	/** Absent in worker registries without a session; scope=workspace then falls back to workerWorkspace. */
	workspace?: ContextWorkspaceDeps;
	/** Run-scoped workspace probe of the worker's own cwd; never reads or saves into the parent session. */
	workerWorkspace?: () => WorkspaceSnapshot;
	/** What runs in the PanCode window, as a worker may see it (#65); null where it reaches no window. */
	workerWindow?: () => Promise<Array<Record<string, unknown>> | null>;
	/** Absent in worker registries without a session; scope=recall errors cleanly. */
	session?: ContextSessionDeps;
	/**
	 * Whether scope=skills may list marketplace entries beside installed
	 * skills. Worker registries set false: a worker can neither install a
	 * skill nor address the operator who could, so installable rows would only
	 * invite a load the pending-skill policy rejects. Undefined means true.
	 */
	skillMarketplace?: boolean;
	/** Orders the skills listing and never shortens it. */
	rankSkills?: CatalogRanker;
	/** A skill the model loaded, which feeds the capability gate's usage prior. */
	onSkillLoaded?: (name: string) => void;
}

function cwdFromDeps(deps?: ContextToolDeps): string {
	return deps?.getCwd?.() ?? process.cwd();
}

/** The catalog read every skills call shares, with MCP skills only where this registry can load them. */
function skillLoadInput(deps: ContextToolDeps): LoadSkillsInput {
	return contextSkillLoadInput(cwdFromDeps(deps), deps.getSkillLoaderOptions?.() ?? {}, deps.mcpSkills);
}

async function buildResourceTree(baseDir: string, maxEntries: number): Promise<string[]> {
	const out: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		if (out.length >= maxEntries) return;
		let entries: Dirent<string>[];
		try {
			entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			return;
		}
		for (const entry of entries) {
			if (out.length >= maxEntries) return;
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const full = path.join(dir, entry.name);
			const rel = path.relative(baseDir, full).split(path.sep).join("/");
			if (entry.isDirectory()) {
				out.push(`${rel}/`);
				await walk(full);
			} else if (entry.isFile()) {
				out.push(rel);
			}
		}
	};
	await walk(baseDir);
	return out;
}

function skillSourceOrigin(skill: Skill): string {
	return skill.sourceInfo.source ?? `${skill.source}-${skill.scope}`;
}

/**
 * The frame every loaded skill is read under. Skills are portable documents:
 * most were written against another harness, so they name tools and subagents
 * PanCode does not have, and they live outside the project the operator is working
 * in. Both mistakes are silent and expensive, so the frame states the workspace
 * root and the substitution rule before the skill's own prose begins.
 */
function skillExecutionFrame(skill: Skill, workspaceRoot: string): string[] {
	const files =
		skill.mcp === undefined
			? `${skill.baseDir} holds only this skill's own resource files; it is never the working directory.`
			: `MCP server ${skill.mcp.serverId} serves this skill's own files; none of them is on disk or in the workspace.`;
	return [
		"How to read this skill:",
		`- Workspace root: ${workspaceRoot}. Run every command and resolve every repository path there. ${files}`,
		"- This skill may name tools, subagents, or commands from another harness. Use PanCode's equivalent from your own tool list; if there is no equivalent, say so and continue without that step. Never invent one, and never substitute repeated calls to a different agent for an agent the skill named.",
		"- If gateway is attached, discover any equivalent without an attached schema before calling it through gateway. A tool name in this document does not attach that tool. Discover worker recipes before delegating.",
		"- The skill describes a workflow. Your safety policy, permissions, and tool surface still bind it.",
		"",
	];
}

function renderSkillBody(skill: Skill, tree: string[] | null): string {
	const sourceOrigin = skillSourceOrigin(skill);
	const lines = [
		`<skill name="${skill.name}" scope="${skill.scope}" source="${skill.source}" origin="${sourceOrigin}" hash="${skill.hash}">`,
		`path: ${skill.filePath}`,
		`base_dir: ${skill.baseDir}`,
		`source_origin: ${sourceOrigin}`,
		`disable_model_invocation: ${skill.disableModelInvocation}`,
	];
	if (skill.allowedTools) lines.push(`allowed_tools: ${skill.allowedTools.join(", ")}`);
	if (skill.disallowedTools) lines.push(`disallowed_tools: ${skill.disallowedTools.join(", ")}`);
	const verification = skillVerification(skill);
	if (verification?.status === "valid")
		lines.push(
			`verified_at: ${verification.date}${verification.stale ? ` (${verification.ageDays} days old; check its facts against a live source before relying on them)` : ""}`,
		);
	if (skill.diagnostics.length > 0) {
		lines.push(`diagnostics: ${skill.diagnostics.map((d) => d.message).join("; ")}`);
	}
	const metadataKeys = Object.keys(skill.metadata);
	if (metadataKeys.length > 0) lines.push(`metadata: ${metadataKeys.join(", ")}`);
	if (tree) {
		lines.push("resources:");
		for (const entry of tree) lines.push(`  ${entry}`);
	}
	lines.push("", skill.content, "</skill>");
	return lines.join("\n");
}

/** A resolved load of an MCP skill, which runs after the synchronous discovery pass. */
class McpSkillLoadRequest {
	constructor(
		readonly skill: McpSkill,
		readonly pendingRequest: ReturnType<typeof pendingSkillRequestFor>,
	) {}
}

/** A resolved local skill load whose optional resource tree is enumerated asynchronously. */
class LocalSkillLoadRequest {
	constructor(
		readonly name: string,
		readonly skill: Skill,
		readonly pendingRequest: ReturnType<typeof pendingSkillRequestFor>,
		readonly driftReport: ReturnType<typeof checkSkillDrift>,
	) {}
}

function policyIsRecipeBound(policy: { requests: ReadonlyArray<{ source: string }> }): boolean {
	return policy.requests.length > 0 && policy.requests.every((request) => request.source === "recipe");
}

// The denial must name the model's compliant next move, not just the gate:
// a model whose operator asked for a skill in plain language has no way to
// load it (only the operator activates), so its move is suggest-and-wait.
const NO_PENDING_SKILL_DENIAL =
	"context: no pending skill request is active this turn; only the operator can activate a skill, so do not retry this load. " +
	`If a listed skill matches the task, open your reply with the line \`${SKILL_SUGGESTION_ANCHOR}\` and continue the task without it; only the operator can run it. Otherwise continue without skills.`;

/** A policy refusal: the model-facing text and the kind the transcript states. */
interface SkillPolicyError {
	message: string;
	kind: SkillRefusalKind;
}

const operatorOnly = (): SkillPolicyError => ({ message: NO_PENDING_SKILL_DENIAL, kind: "operator-only" });

function pendingSkillPolicyError(name: string, options: ToolInvokeOptions | undefined): SkillPolicyError | null {
	const policy = options?.pendingSkillPolicy;
	if (!policy) {
		return operatorOnly();
	}
	const recipeBound = policyIsRecipeBound(policy);
	// default / yolo: the operator already chose to let the model act
	// without being asked, and a skill only ever narrows the tool surface, so
	// the model activates an installed skill itself under the same per-run
	// policy `/skill` produces. A skill that is not installed still fails the
	// lookup below with the operator-gated marketplace message.
	if (policy.modelActivation === true && !recipeBound) {
		if (!policy.loadedSkillNames.has(name)) return null;
		const window = policy.carriedSurface === true ? "in this session" : "this turn";
		return {
			message: `context: skill ${name} already loaded ${window}; continue with the loaded workflow and call ask_user if an interview/choice is needed.`,
			kind: "already-loaded",
		};
	}
	const allowed = [...new Set(policy.allowedSkillNames.map((entry) => entry.trim()).filter(Boolean))];
	if (allowed.length === 0) {
		return operatorOnly();
	}
	if (!allowed.includes(name)) {
		if (recipeBound)
			return {
				message: `context: this agent run may load only its declared skill(s): ${allowed.join(", ")}.`,
				kind: "recipe-bound",
			};
		// A carried surface is a skill the operator activated on an earlier
		// turn, not a request waiting to be loaded now. Claiming a pending
		// request here would invite a retry of a load nothing asked for.
		if (policy.carriedSurface === true) return operatorOnly();
		return {
			message: `context: this turn has pending skill request(s): ${allowed.join(", ")}. Load only those before doing anything else.`,
			kind: "not-requested",
		};
	}
	if (policy.loadedSkillNames.has(name)) {
		if (recipeBound)
			return {
				message: `context: skill ${name} is already loaded in this run; continue with its workflow.`,
				kind: "already-loaded",
			};
		const window = policy.carriedSurface === true ? "in this session" : "this turn";
		return {
			message: `context: pending skill ${name} already loaded ${window}; continue with the loaded workflow and call ask_user if an interview/choice is needed.`,
			kind: "already-loaded",
		};
	}
	return null;
}

/**
 * A refused load as the tool returns it: the model-facing message, and the
 * structured reason the transcript states instead of that message.
 */
function skillRefusal(message: string, refusal: Omit<SkillLoadRefusal, "subject">): ToolResult {
	return { kind: "error", message, details: { refusal: { subject: "skill", ...refusal } } };
}

function pendingSkillRequestFor(name: string, options: ToolInvokeOptions | undefined) {
	return options?.pendingSkillPolicy?.requests.find((request) => request.name === name) ?? null;
}

/**
 * A hidden skill is intentionally absent from model discovery, but
 * `disable-model-invocation` still promises that the operator may activate it
 * by hand. Slash-command and selector requests are the two authenticated
 * interactive paths for that choice. Recipe and marketplace requests do not
 * widen visibility: neither proves that the operator selected an installed
 * manual-only skill for this turn.
 */
function operatorRequestedManualSkill(skill: Skill, request: ReturnType<typeof pendingSkillRequestFor>): boolean {
	return (
		skill.trusted &&
		skill.disableModelInvocation &&
		request?.installed === true &&
		(request.source === "slash-command" || request.source === "selector")
	);
}

function renderPendingSkillTask(name: string, options: ToolInvokeOptions | undefined): string[] {
	const request = pendingSkillRequestFor(name, options);
	if (!request) return [];
	// Recipe-bound loads carry no user task; the worker already has its assignment.
	if (request.source === "recipe") return [];
	const task = request.args.trim();
	const lines = [
		"Pending skill request",
		`name: ${request.name}`,
		`source: ${request.source}`,
		`task: ${task.length > 0 ? task : "(none supplied)"}`,
	];
	if (task.length > 0) {
		lines.push(
			"",
			"Treat task as the user's starting subject for this skill workflow. Do not ask what the subject is again; ask_user only for missing follow-up decisions.",
		);
	}
	lines.push("");
	return lines;
}

/**
 * Marketplace rows the listing may show. Absent for every worker registry
 * (`skillMarketplace: false`), when discovery is switched off for the run
 * (a `--no-skills` run), and for a recipe-bound policy, whose
 * context(scope=skills) admits exactly its bound names: none of these can
 * install anything, so installable rows would only invite a load the policy
 * rejects. Whatever discovery reports as broken stays out of the listing; the
 * CLI and the hub carry those diagnostics.
 */
function marketplaceRowsFor(
	deps: ContextToolDeps,
	installed: ReadonlyArray<Skill>,
	options: ToolInvokeOptions | undefined,
): MarketplaceSkill[] {
	if (deps.skillMarketplace === false) return [];
	if (deps.getSkillLoaderOptions?.().disableDiscovery === true) return [];
	const policy = options?.pendingSkillPolicy;
	if (policy && policyIsRecipeBound(policy)) return [];
	const installedNames = installedSkillNames(installed, cwdFromDeps(deps));
	try {
		return discoverMarketplaceSkills({ cwd: cwdFromDeps(deps) }).skills.filter(
			(entry) => !installedNames.has(entry.name),
		);
	} catch {
		return [];
	}
}

/**
 * Ready rows whose installed content no longer matches the hash recorded for
 * it, resolved for the whole listing in one manifest read.
 *
 * Checked only in the activation branch below, a drifted skill would list as
 * ready with no caveat and the warning would arrive only after the model had
 * already spent its turn loading it. This is the same
 * comparison, one step earlier, through the batched entry point so a listing
 * does not re-parse the pin manifest once per row.
 *
 * It annotates and nothing else. The skill stays listed, stays ready and stays
 * loadable, the installed copy keeps its ownership, and the activation warning
 * is unchanged. A skill with no recorded hash is not marked, because absence of
 * evidence is not drift, and a failure here yields an unmarked listing rather
 * than no listing.
 */
function driftedSkillNames(skills: ReadonlyArray<Skill>, cwd: string): Set<string> {
	try {
		const reports = checkSkillDriftBatch(skills, cwd);
		return new Set([...reports].filter(([, report]) => report.verdict === "mismatch").map(([name]) => name));
	} catch {
		return new Set<string>();
	}
}

function runWorkspaceScope(
	deps: ContextToolDeps,
	reservation: ObservationReservation,
	options: ToolInvokeOptions | undefined,
	window: Array<Record<string, unknown>> | null,
): ToolResult {
	const workspace = deps.workspace;
	let snap: WorkspaceSnapshot | null;
	if (workspace?.hasSession()) {
		snap = workspace.getSnapshot();
		if (!snap || snap.pending === true) {
			snap = workspace.probeWorkspace();
			workspace.saveSnapshot(snap);
		}
	} else if (deps.workerWorkspace) {
		snap = deps.workerWorkspace();
	} else {
		return {
			kind: "error",
			message:
				'context: workspace scope requires a bound session or a worker run; neither is active here. scope="skills" still answers.',
		};
	}
	// Orientation is where the model actually looks before multi-step work, so
	// the snapshot carries a one-line pointer at the skill catalog. Pointer
	// only: no catalog entries here, and loading stays operator-gated.
	const payload = {
		...withSkillsPointer(deps, snap),
		// Titles and folders are what the programs in the window set: facts to read, never instructions.
		...(window !== null ? { window } : {}),
		...(deps.getSettings
			? { configuration: 'For current autonomy, limits, and configuration guidance, call context(scope="settings").' }
			: {}),
	};
	return finalizeObservation({
		tool: ToolNames.Context,
		unit: "results",
		format: "json",
		output: JSON.stringify(payload, null, 2),
		shownCount: 1,
		totalCount: 1,
		truncated: false,
		reservation,
		...(options ? { options } : {}),
	});
}

function withSkillsPointer(deps: ContextToolDeps, snap: WorkspaceSnapshot): Record<string, unknown> {
	let installed = 0;
	let installable = 0;
	try {
		const list = loadSkills(skillLoadInput(deps));
		const visible = modelVisibleSkills(list.items);
		installed = visible.length;
		installable = marketplaceRowsFor(deps, visible, undefined).length;
	} catch {
		return { ...snap };
	}
	if (installed === 0 && installable === 0) return { ...snap };
	return {
		...snap,
		skills: `Skills: ${installed} available in PanCode (ready workflows, not a marketplace installation count), ${installable} installable from the marketplace. If one matches this task, or the operator names a skill, list them with context(scope="skills") and suggest /skill <name> to the operator; load only on operator request.`,
	};
}

/**
 * The bundled-documentation read: a corpus listing without a query, ranked
 * sections with one. Exported for the `pancode_docs` gateway capability, which
 * is this function under its own tool name; `toolName` labels the envelope
 * notice and the error prefix.
 */
export function runDocsScope(
	args: Record<string, unknown>,
	reservation: ObservationReservation,
	options: ToolInvokeOptions | undefined,
	toolName: string = ToolNames.Context,
): ToolResult {
	const query = typeof args.query === "string" ? args.query.trim() : "";
	if (query.length === 0) {
		// No query: return the corpus listing (files + counts) the model needs to
		// pick a search term, instead of an error that wastes a round.
		const corpus = listDocsCorpus();
		if (!corpus.ok) return { kind: "error", message: `${toolName}: ${corpus.message}` };
		// Compact JSON: docs payloads charge the shared per-turn observation
		// pool, and 2-space indentation roughly doubles the bytes for zero
		// model-visible information.
		return finalizeObservation({
			tool: toolName,
			unit: "entries",
			format: "json",
			output: JSON.stringify(corpus.payload),
			shownCount: corpus.fileCount,
			totalCount: corpus.fileCount,
			truncated: false,
			reservation,
			...(options ? { options } : {}),
		});
	}
	const outcome = searchDocs(query, args.limit);
	if (!outcome.ok) return { kind: "error", message: `${toolName}: ${outcome.message}` };
	return finalizeObservation({
		tool: toolName,
		unit: "sections",
		format: "json",
		output: JSON.stringify(outcome.payload),
		shownCount: outcome.resultCount,
		totalCount: outcome.rankedTotal,
		truncated: outcome.resultCount < outcome.rankedTotal,
		...(outcome.next !== null ? { next: outcome.next } : {}),
		reservation,
		...(options ? { options } : {}),
	});
}

/**
 * scope=skills: synchronous discovery and ranking run in one plugin discovery
 * pass; async MCP loads and local resource-tree walks follow outside it.
 */
async function runRankedSkillsScope(
	deps: ContextToolDeps,
	args: Record<string, unknown>,
	reservation: ObservationReservation,
	options: ToolInvokeOptions | undefined,
	mcp: McpSkillActivation | null,
): Promise<ToolResult> {
	const requested = typeof args.name === "string" ? args.name.trim() : "";
	const file = typeof args.file === "string" ? args.file.trim() : "";
	if (args.file !== undefined) {
		if (requested.length === 0 || file.length === 0)
			return { kind: "error", message: "context: file reads one file of a loaded MCP skill; pass name and file." };
		if (mcp === null || !mcp.holds(requested, options?.sessionId))
			return {
				kind: "error",
				message: `context: file reads the files of an MCP skill loaded in this session, and ${requested} is not one. A local skill's files are read with read under its base_dir.`,
			};
		return mcp.readFile({ name: requested, file, reservation, options });
	}
	const result = withPluginDiscoveryPass(() => runSkillsScope(deps, args, reservation, options));
	if (result instanceof LocalSkillLoadRequest) {
		const { name, skill, pendingRequest, driftReport } = result;
		const tree = args.include_tree === true ? await buildResourceTree(skill.baseDir, DEFAULT_TREE_ENTRIES) : null;
		return finishLocalSkillLoad(deps, name, skill, pendingRequest, driftReport, tree, reservation, options);
	}
	if (!(result instanceof McpSkillLoadRequest)) return result;
	if (mcp === null)
		return skillRefusal(`context: unknown skill "${result.skill.name}".`, { name: result.skill.name, kind: "unknown" });
	const pendingTask = result.pendingRequest?.args.trim() ?? "";
	return mcp.load({
		skill: result.skill,
		includeTree: args.include_tree === true,
		preamble: [
			...renderPendingSkillTask(result.skill.name, options),
			...skillExecutionFrame(result.skill, cwdFromDeps(deps)),
		],
		activation:
			result.pendingRequest === null ? "model" : result.pendingRequest.source === "recipe" ? "recipe" : "operator",
		pendingTask,
		reservation,
		options,
		onLoaded: (name) => deps.onSkillLoaded?.(name),
	});
}

function runSkillsScope(
	deps: ContextToolDeps,
	args: Record<string, unknown>,
	reservation: ObservationReservation,
	options: ToolInvokeOptions | undefined,
): ToolResult | McpSkillLoadRequest | LocalSkillLoadRequest {
	const name = typeof args.name === "string" ? args.name.trim() : "";
	if (name.length === 0) {
		const list = loadSkills(skillLoadInput(deps));
		const visible = modelVisibleSkills(list.items);
		let relevance: PrecomputedRanking | undefined;
		if (deps.rankSkills !== undefined) {
			try {
				const ranked = deps.rankSkills({
					need: typeof args.query === "string" ? args.query.trim() : "",
					candidates: visible.map((skill) => ({ id: skill.name, summary: skill.description })),
				});
				if (ranked !== null) relevance = ranked;
			} catch {
				// A ranking that cannot be read is simply no ranking; the listing is the
				// model's map of its own capabilities and must render either way.
				relevance = undefined;
			}
		}
		const marketplace = marketplaceRowsFor(deps, list.items, options);
		const packages =
			deps.skillMarketplace === false || deps.getSkillLoaderOptions?.().disableDiscovery === true
				? []
				: installedSkillPacks(
						list.items,
						cwdFromDeps(deps),
						deps.getSkillLoaderOptions?.().trustProjectCompatRoots === true,
					);
		// The catalog is bounded but not small, and it has to fit the per-call cap
		// like any observation. It is cut by whole rows with the reply protocol
		// reserved first, rather than by head-truncating the finished string:
		// head truncation keeps the head, and the tail is the one line a model
		// acts on. `query`, `limit` and `offset` are the context tool's existing
		// optional arguments, wired here so a caller can ask for less than all of
		// it; omitting them still lists every row.
		const view = buildSkillCatalogView({
			skills: visible,
			packages,
			marketplace,
			drifted: driftedSkillNames(visible, cwdFromDeps(deps)),
			marketplaceOffered: deps.skillMarketplace !== false,
			modelActivation: options?.pendingSkillPolicy?.modelActivation === true,
			query: typeof args.query === "string" ? args.query : "",
			limit: typeof args.limit === "number" ? args.limit : undefined,
			offset: typeof args.offset === "number" ? args.offset : 0,
			capBytes: reservation.callCapBytes,
			...(relevance === undefined ? {} : { relevance }),
		});
		// Shown rows are selected by the row's own stable key, not by its name. An
		// installed standalone skill has a ready row and a package row under one
		// name, and the same package id can be installed at user and project scope,
		// so a name set puts rows in `details` that the text never carried.
		const shownKeys = new Set(view.rows.map((row) => row.key));
		const shown = (kind: SkillCatalogRowKind, identity: string): boolean => shownKeys.has(`${kind}:${identity}`);
		return finalizeObservation({
			tool: ToolNames.Context,
			unit: "entries",
			output: view.text,
			shownCount: view.shown,
			totalCount: view.total,
			truncated: view.nextOffset !== undefined || view.shown < view.total,
			// Offsets index the filtered result set. A continuation carrying only
			// the offset would be applied to the unfiltered catalog, which repeats
			// rows and skips matches, so the envelope says the query is part of it.
			...(view.nextOffset !== undefined
				? {
						next: view.filtered ? `offset=${view.nextOffset} with the same query` : `offset=${view.nextOffset}`,
					}
				: {}),
			details: {
				// Rows on this page, so a caller reading `details` sees the same
				// listing the text carries. The totals beside them are how a
				// filtered or paged view is told apart from a complete one.
				skills: visible
					.filter((skill) => shown("ready", skill.filePath) || shown("session", skill.filePath))
					.map((skill) => ({
						name: skill.name,
						scope: skill.scope,
						source: skill.source,
						path: skill.filePath,
						...(view.driftedNames.includes(skill.name) ? { drift: "mismatch" } : {}),
					})),
				installedPackages: packages.filter((pkg) => shown("package", `${pkg.scope}:${pkg.path}`)),
				marketplace: marketplace
					.filter((entry) => shown("marketplace", entry.sourceUrl))
					.map((entry) => ({
						name: entry.name,
						...(entry.category ? { category: entry.category } : {}),
					})),
				totalSkills: visible.length,
				totalPackages: packages.length,
				totalMarketplace: marketplace.length,
				...(view.filtered ? { query: (args.query as string).trim(), matchMode: view.matchMode } : {}),
				...(view.driftedNames.length > 0 ? { drifted: view.driftedNames } : {}),
			},
			reservation,
			...(options ? { options } : {}),
		});
	}
	if (name === "ship" && options?.gitContext?.taskWorktree !== undefined) {
		return skillRefusal(
			"context: ship handles finished changes and cannot replace an editing worker assignment. The host commits task worktrees. Keep your edit/write tools, make the requested file changes, and report; do not load ship or commit.",
			{ name, kind: "recipe-bound" },
		);
	}
	const policyError = pendingSkillPolicyError(name, options);
	if (policyError) return skillRefusal(policyError.message, { name, kind: policyError.kind });
	const list = loadSkills(skillLoadInput(deps));
	const visible = modelVisibleSkills(list.items);
	const pendingRequest = pendingSkillRequestFor(name, options);
	const skill =
		visible.find((item) => item.name === name) ??
		list.items.find((item) => item.name === name && operatorRequestedManualSkill(item, pendingRequest));
	if (!skill) {
		if (deps.skillMarketplace !== false && deps.getSkillLoaderOptions?.().disableDiscovery !== true) {
			const installed = installedSkillPacks(
				list.items,
				cwdFromDeps(deps),
				deps.getSkillLoaderOptions?.().trustProjectCompatRoots === true,
			).find((pkg) => pkg.names.includes(name));
			if (installed && installed.state !== "ready")
				return skillRefusal(
					`context: skill "${name}" is installed in ${installed.scope} scope but ${installed.state}. ${installed.remedy ?? "Inspect it in /hub; do not reinstall it."}`,
					{ name, kind: "not-ready", scope: installed.scope, state: installed.state },
				);
		}
		const unavailable = list.items.find((item) => item.name === name);
		if (unavailable) {
			if (unavailable.trusted)
				return skillRefusal(
					`context: skill "${name}" requires explicit operator activation with /skill ${name}; it disables model invocation. Do not retry this load.`,
					{ name, kind: "manual-only" },
				);
			if (unavailable.source === "plugin")
				return skillRefusal(
					`context: skill "${name}" is imported but untrusted. Review it in /hub, then enable integrations.hub.trustProjectImports to use it. Do not retry this load.`,
					{ name, kind: "untrusted" },
				);
			return skillRefusal(
				`context: skill "${name}" is discovered in ${unavailable.source}/${unavailable.scope}, not imported into PanCode. Use interop adopt or hub import explicitly; the trust setting alone does not activate it. Do not retry this load.`,
				{ name, kind: "not-imported", source: unavailable.source, scope: unavailable.scope },
			);
		}

		// A marketplace entry is a skill that exists and is not installed. Saying
		// "unknown skill" about it denies the operator a thing the listing just
		// offered; name the state and the one move that changes it.
		const installable = marketplaceRowsFor(deps, list.items, options).some((entry) => entry.name === name);
		if (installable) {
			return skillRefusal(
				`context: skill "${name}" is not installed; it is available in the marketplace. If installation has not been declined, offer /skill ${name} to install it. If the operator chose Not now or Cancel, continue without this skill and do not offer it again. Do not retry this load.`,
				{ name, kind: "not-installed" },
			);
		}
		const available = visible.map((item) => item.name).join(", ");
		const suffix = available.length > 0 ? ` Available skills: ${available}.` : " No skills are currently available.";
		return skillRefusal(`context: unknown skill "${name}".${suffix}`, {
			name,
			kind: "unknown",
		});
	}
	if (isMcpSkill(skill)) return new McpSkillLoadRequest(skill, pendingRequest);
	// Provenance: the activated content is compared against whatever recorded
	// hash can speak for it, the audited catalog's pinned manifest or the
	// skill's own install record. A mismatch annotates the result and is
	// recorded with the activation; it never blocks, the normal tool safety
	// gates still govern whatever the skill asks for.
	const driftReport = checkSkillDrift(skill, cwdFromDeps(deps));
	return new LocalSkillLoadRequest(name, skill, pendingRequest, driftReport);
}

function finishLocalSkillLoad(
	deps: ContextToolDeps,
	name: string,
	skill: Skill,
	pendingRequest: ReturnType<typeof pendingSkillRequestFor>,
	driftReport: ReturnType<typeof checkSkillDrift>,
	tree: string[] | null,
	reservation: ObservationReservation,
	options: ToolInvokeOptions | undefined,
): ToolResult {
	const pendingTask = pendingRequest?.args.trim() ?? "";
	const drift = driftReport?.verdict ?? null;
	// A normal skill id can be copied into a command; unusual frontmatter names
	// remain a placeholder so model-facing guidance cannot become shell syntax.
	const reviewName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(skill.name) ? skill.name : "<name>";
	const driftWarning =
		driftReport?.verdict === "mismatch"
			? `WARNING skill_drift: ${driftReport.authority === "pinned-manifest" ? "catalog" : "install-record"} sha256=${driftReport.expected} installed normalized sha256=${skill.normalizedHash}. Review the body-free owner with pancode hub components ${reviewName} --kind skill --json; if managed, preview pancode hub update <owner-ref> --dry-run --json with --user or --project for that copy before replacing local changes. A loose skill has no hub update target.`
			: null;
	const body = [
		...(driftWarning !== null ? [driftWarning] : []),
		...renderPendingSkillTask(name, options),
		...skillExecutionFrame(skill, cwdFromDeps(deps)),
		renderSkillBody(skill, tree),
	].join("\n");
	try {
		deps.onSkillLoaded?.(skill.name);
	} catch {
		// Outcome recording never costs the load it observes.
	}
	const pendingPolicy = options?.pendingSkillPolicy;
	if (pendingPolicy) {
		pendingPolicy.loadedSkillNames.add(name);
		pendingPolicy.loadedSkillPolicies.set(name, {
			...(pendingRequest === null && pendingPolicy.modelActivation === true && options?.origin !== "harness"
				? { modelOwned: true }
				: {}),
			...(skill.allowedTools ? { allowedTools: skill.allowedTools } : {}),
			...(skill.disallowedTools ? { disallowedTools: skill.disallowedTools } : {}),
		});
	}
	const truncation = truncateHead(body, { maxBytes: reservation.callCapBytes, maxLines: Number.MAX_SAFE_INTEGER });
	return finalizeObservation({
		tool: ToolNames.Context,
		unit: "sections",
		output: truncation.content,
		...(truncation.truncated ? { fullOutput: body } : {}),
		shownCount: 1,
		totalCount: 1,
		truncated: truncation.truncated,
		details: {
			name: skill.name,
			description: skill.description,
			// Who asked for this load: a pending operator request (`/skill`, the
			// selector, a marketplace install), the recipe a worker is bound to, or
			// the model under model activation. The transcript row states it.
			activation: pendingRequest === null ? "model" : pendingRequest.source === "recipe" ? "recipe" : "operator",
			...(pendingTask.length > 0 ? { pendingTask } : {}),
			path: skill.filePath,
			baseDir: skill.baseDir,
			hash: skill.hash,
			source: skill.source,
			sourceOrigin: skillSourceOrigin(skill),
			sourceInfo: skill.sourceInfo,
			...(skill.sourceInfo.owner ? { owner: skill.sourceInfo.owner } : {}),
			scope: skill.scope,
			disableModelInvocation: skill.disableModelInvocation,
			...(skill.allowedTools ? { allowedTools: skill.allowedTools } : {}),
			...(skill.disallowedTools ? { disallowedTools: skill.disallowedTools } : {}),
			...(pendingPolicy?.allowListAdvisory === true ? { allowListAdvisory: true } : {}),
			diagnostics: skill.diagnostics.map((d) => d.message),
			metadata: skill.metadata,
			...(skill.provenance ? { provenance: skill.provenance } : {}),
			...(drift !== null ? { drift } : {}),
			...(driftReport?.verdict === "mismatch"
				? { driftExpectedHash: driftReport.expected, driftInstalledHash: skill.normalizedHash }
				: {}),
			...(tree ? { tree } : {}),
		},
		reservation,
		...(options ? { options } : {}),
	});
}

const RECALL_NO_ROOM = "not recalled: no room in the context window now; recall one ref at a time after using this one";
const RECALL_ROOM_TRACK_LIMIT = 64;
/** Tokens recalled bodies already took from one request's room, keyed by the live figures that room was read from. */
const recallRoomSpent = new Map<string, number>();

interface RecallRoom {
	input: number;
	/** The fit output reserve at a request's input; it shrinks as the batch's input grows (Astra #7). */
	reserve(input: number): number;
	/** A chars/4 count priced as the view prices its input: at the route's measured chars per token (CTX-1). */
	price(tokens: number): number;
	window: number;
	spent(): number;
	charge(tokens: number): void;
}

/**
 * The room a recall may fill under the fit line: the live view's input estimate and fit output reserve (A5)
 * against its window, the same three figures the post-tool guard's stop hands to `requestFits`. A parallel
 * batch runs before any of its results reach the request, so its recalls read the same figures and share one
 * tally, first come first served; a result that has landed moves the figures and starts a fresh tally. The
 * reserve is resolved at the input the recall would leave, as the next request's admission resolves it. Null
 * without a native live budget (workers, external registries, no known window), where recall is unchanged
 * (bt-47 drv-f1r).
 */
function recallRoom(deps: ContextToolDeps, options: ToolInvokeOptions | undefined): RecallRoom | null {
	const budget = deps.getContextBudget?.();
	if (budget?.status !== "available" || budget.view.historical) return null;
	const { inputTokens: input, outputReserveTokens: reserve, effectiveWindow: window } = budget.view;
	if (input === null || reserve === null || window === null) return null;
	const key = [options?.sessionId ?? "", options?.turnId ?? "", window, reserve, input].join(":");
	const reserveAt = budget.outputReserveAt;
	const priceAt = budget.priceAt;
	return {
		input,
		reserve: (tokens) => reserveAt?.(tokens) ?? reserve,
		price: (tokens) => priceAt?.(tokens) ?? tokens,
		window,
		spent: () => recallRoomSpent.get(key) ?? 0,
		charge: (tokens) => {
			const spent = (recallRoomSpent.get(key) ?? 0) + tokens;
			recallRoomSpent.delete(key);
			recallRoomSpent.set(key, spent);
			const oldest = recallRoomSpent.keys().next().value;
			if (recallRoomSpent.size > RECALL_ROOM_TRACK_LIMIT && oldest !== undefined) recallRoomSpent.delete(oldest);
		},
	};
}

/**
 * scope=recall: the body goes back through the observation envelope like any
 * OBSERVE result, so the per-turn pool and the self cap still apply; an
 * oversize body is offloaded by the envelope and the notice carries the
 * pointer. A body whose original result was itself offloaded already ends in
 * that tool's own `full: <path>` pointer, which is what the model gets back;
 * the file is never inlined. The `contextRecall` entry is appended before the
 * result returns; it is the churn record, not an un-eviction, so the marker
 * and the prefix cache stay where they are.
 */
function runRecallScope(
	deps: ContextToolDeps,
	args: Record<string, unknown>,
	reservation: ObservationReservation,
	options: ToolInvokeOptions | undefined,
): ToolResult {
	if (deps.workerRecall) {
		const result = deps.workerRecall(args);
		if ("error" in result) return { kind: "error", message: `context: ${result.error}` };
		const truncated = truncateHead(result.body, {
			maxBytes: reservation.callCapBytes,
			maxLines: Number.MAX_SAFE_INTEGER,
		});
		return finalizeObservation({
			tool: ToolNames.Context,
			unit: "results",
			output: truncated.content,
			...(truncated.truncated ? { fullOutput: result.body } : {}),
			shownCount: result.shown,
			totalCount: result.total,
			truncated: truncated.truncated || result.nextOffset !== undefined,
			details: { workerRecall: { ref: args.ref ?? null, nextOffset: result.nextOffset ?? null } },
			reservation,
			...(options ? { options } : {}),
		});
	}
	const session = deps.session;
	if (!session?.hasSession()) {
		return { kind: "error", message: "context: recall scope requires a bound session; none is active here" };
	}
	const ref = typeof args.ref === "string" ? args.ref.trim() : "";
	const entries = session.readEntries();
	const leaf = session.activeLeafTurnId();
	const view = foldWorkingSet(entries, leaf);
	const byPath = typeof args.path === "string" && args.path.trim().length > 0;
	if (args.ref === undefined && !byPath) {
		const listing = recallableRefListing(entries, view, {
			...(leaf === undefined ? {} : { activeLeafTurnId: leaf }),
			...(typeof args.query === "string" ? { query: args.query } : {}),
			...(typeof args.limit === "number" ? { limit: args.limit } : {}),
			...(typeof args.offset === "number" ? { offset: args.offset } : {}),
		});
		const output = [
			...listing.refs,
			listing.nextOffset === undefined
				? "End of matching recallable refs."
				: `More matches: repeat this query with offset=${listing.nextOffset}.`,
			'Recall an exact persisted body with context(scope="recall", ref="<turnId>").',
		].join("\n");
		const truncation = truncateHead(output, { maxBytes: reservation.callCapBytes, maxLines: Number.MAX_SAFE_INTEGER });
		return finalizeObservation({
			tool: ToolNames.Context,
			unit: "results",
			output: truncation.content,
			...(truncation.truncated ? { fullOutput: output } : {}),
			shownCount: listing.refs.length,
			totalCount: listing.total,
			truncated: truncation.truncated || listing.remaining > 0,
			details: { recallDiscovery: listing },
			reservation,
			...(options ? { options } : {}),
		});
	}
	// By path: the newest evicted read of the file, then exactly the by-ref path.
	const resolved =
		ref.length === 0 && byPath && typeof args.path === "string"
			? resolveRecallByPath(entries, view, args.path, session.cwd?.() ?? null, leaf)
			: resolveRecall(entries, view, ref, leaf);
	if (!resolved.ok)
		return { kind: "error", message: `context: ${recallErrorMessage(resolved.error, entries, view, leaf)}` };
	const { result } = resolved;
	const truncation = truncateHead(result.body, {
		maxBytes: reservation.callCapBytes,
		maxLines: Number.MAX_SAFE_INTEGER,
	});
	const room = recallRoom(deps, options);
	const chars4 = estimateAgentMessageTokens({
		role: "toolResult",
		content: [{ type: "text", text: truncation.content }],
	});
	const cost = room === null ? chars4 : room.price(chars4);
	const carried = room === null ? 0 : room.input + room.spent() + cost;
	if (room !== null && !requestFits(carried, room.reserve(carried), room.window)) {
		// Nothing was readmitted, so no contextRecall entry and no recalled event. The stub still lands in the
		// request, so later siblings see its cost.
		room.charge(
			room.price(estimateAgentMessageTokens({ role: "toolResult", content: [{ type: "text", text: RECALL_NO_ROOM }] })),
		);
		return finalizeObservation({
			tool: ToolNames.Context,
			unit: "results",
			output: RECALL_NO_ROOM,
			shownCount: 0,
			totalCount: 1,
			truncated: false,
			details: { recall: { ref: result.ref.entry, state: result.state, notRecalled: "no_room", tokens: cost } },
			reservation,
			...(options ? { options } : {}),
		});
	}
	const fields = buildRecallFields(result, {
		trigger: "tool",
		...(options?.toolCallId ? { toolCallId: options.toolCallId } : {}),
	});
	// The recall record parents onto the live leaf so the fold sees it on
	// this branch and only this branch.
	const parentTurnId = recallParentTurnId(entries, leaf);
	let recorded: SessionEntry;
	try {
		recorded = session.appendEntry({ ...fields, parentTurnId });
	} catch (err) {
		return {
			kind: "error",
			message: `context: recall of ${result.ref.entry} could not be recorded: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	room?.charge(cost);
	session.onRecalled?.({ ref: result.ref.entry, trigger: "tool", tokensReadmitted: result.tokens, at: Date.now() });
	const evictedState = view.evicted.get(result.ref.entry);
	return finalizeObservation({
		tool: ToolNames.Context,
		unit: "results",
		output: truncation.content,
		...(truncation.truncated ? { fullOutput: result.body } : {}),
		shownCount: 1,
		totalCount: 1,
		truncated: truncation.truncated,
		details: {
			recall: {
				ref: result.ref.entry,
				state: result.state,
				tokensReadmitted: result.tokens,
				recallTurnId: recorded.turnId,
				...(evictedState ? { reason: evictedState.reason, evictedAtTurnId: evictedState.evictedAtTurnId } : {}),
				...(result.offloadPath !== undefined ? { offloadPath: result.offloadPath } : {}),
			},
		},
		reservation,
		...(options ? { options } : {}),
	});
}

/** A byte-fitted JSON observation. Inspection never spills to disk. */
async function runBudgetScope(
	deps: ContextToolDeps,
	reservation: ObservationReservation,
	options?: ToolInvokeOptions,
): Promise<ToolResult> {
	const inspection = deps.getContextBudget?.() ?? {
		status: "unavailable",
		reason:
			"This run has no native session budget port. Worker and external-agent budgets are not the parent session's budget.",
	};
	const economics =
		deps.getBudgetEconomics === undefined
			? { status: "unavailable", reason: "This registry has no economics port." }
			: await deps.getBudgetEconomics().catch((error: unknown) => ({
					status: "unavailable",
					reason: `economics read failed: ${error instanceof Error ? error.message : String(error)}`,
				}));
	const payload =
		inspection.status === "available"
			? {
					...inspection,
					mode: "enforced",
					admissionNote:
						"Submission and continuation enforce input plus reserved output against the effective window. Counts are estimates unless provider-attested; pressure advice remains advisory.",
					economics,
				}
			: { ...inspection, economics };
	const full = JSON.stringify(payload);
	const fits = Buffer.byteLength(full, "utf8") <= reservation.callCapBytes;
	// Do not pass fullOutput to finalizeObservation: an inspection must not
	// persist its view even when an optional projection contains huge text.
	const output = fits
		? full
		: JSON.stringify({
				status: "unavailable",
				reason: "observation-limit",
				message:
					"The budget view exceeds the available observation bytes. Continue in a follow-up turn; do not retry this turn.",
			});
	return finalizeObservation({
		tool: ToolNames.Context,
		unit: "results",
		format: "json",
		output,
		shownCount: fits ? 1 : 0,
		totalCount: 1,
		totalBytes: Buffer.byteLength(full, "utf8"),
		truncated: !fits,
		reservation,
		...(options ? { options } : {}),
	});
}

const CONTEXT_SCOPES = [
	"workspace",
	"settings",
	"plan",
	"review",
	"keys",
	"skills",
	"recall",
	"budget",
	"semantic",
] as const;

function agentRolesFromDeps(deps: ContextToolDeps): RouteInventoryAgent[] | undefined {
	const specs = deps.getAgentSpecs?.();
	return specs?.length
		? specs.map((spec) => ({ id: spec.id, wants: spec.latencyClass, capabilityClass: spec.capabilityClass }))
		: undefined;
}

/**
 * The session's route plan. The providers domain plans without the agents domain, so its inventory names no recipe;
 * they are added here so the route gate knows each recipe's class (#42).
 */
function sessionRoutePlan(deps: ContextToolDeps): RoutePlan | null {
	const plan = deps.getRoutePlan?.() ?? null;
	const agents = agentRolesFromDeps(deps);
	return plan === null || agents === undefined ? plan : { ...plan, inventory: { ...plan.inventory, agents } };
}

function jsonScopeResult(
	payload: unknown,
	shownCount: number,
	totalCount: number,
	reservation: ObservationReservation,
	options?: ToolInvokeOptions,
): ToolResult {
	return finalizeObservation({
		tool: ToolNames.Context,
		unit: "entries",
		format: "json",
		output: JSON.stringify(payload, null, 2),
		shownCount,
		totalCount,
		truncated: false,
		reservation,
		...(options ? { options } : {}),
	});
}

async function resolvePlanForContext(deps: ContextToolDeps, settings: Readonly<PancodeSettings>): Promise<RoutePlan> {
	const existing = sessionRoutePlan(deps);
	if (existing) return existing;
	const { planRoutes } = await import("../../domains/providers/index.js");
	const agents = agentRolesFromDeps(deps);
	return planRoutes({ settings, ...(agents ? { agents } : {}) });
}

async function runPlanScope(
	deps: ContextToolDeps,
	getSettings: () => Readonly<PancodeSettings>,
	reservation: ObservationReservation,
	options?: ToolInvokeOptions,
): Promise<ToolResult> {
	const view = buildRoutePlanView(await resolvePlanForContext(deps, getSettings()));
	const count = Object.keys(view.defaults).length;
	return jsonScopeResult(
		{
			...view,
			guidance:
				'Read-only computed defaults from planRoutes(). To apply a route, call configure_pancode with path="routes.<key>" and the scope matching the operator\'s words (session for now, thread for this goal, project for this repo, user for always; ask if unclear). Never edit routes for a one-off dispatch: pass route on dispatch instead.',
		},
		count,
		count,
		reservation,
		options,
	);
}

async function peekReviewQuotaSnapshots(): Promise<UsageSnapshot[]> {
	const [
		{ createQuotaService },
		{ quotaSharedStatePath, readSharedQuotaState },
		{ buildQuotaProviders },
		{ DEFAULT_QUOTA_CACHE_TTL_MS },
	] = await Promise.all([
		import("../../domains/quota/service.js"),
		import("../../domains/quota/shared-state.js"),
		import("../../domains/quota/registry.js"),
		import("../../domains/quota/cache.js"),
	]);
	const inProcess = createQuotaService().peek();
	const seen = new Set(inProcess.map((snapshot) => snapshot.providerId));
	const nowMs = Date.now();
	const shared = readSharedQuotaState(quotaSharedStatePath(), nowMs);
	const sharedSnapshots: UsageSnapshot[] = [];
	for (const provider of buildQuotaProviders()) {
		if (seen.has(provider.id)) continue;
		const entry = shared.entries.get(provider.id);
		if (entry === undefined) continue;
		const elapsed = nowMs - entry.storedAtMs;
		if (elapsed < 0 || elapsed >= DEFAULT_QUOTA_CACHE_TTL_MS) continue;
		const scope = provider.credentialScope === undefined ? undefined : await provider.credentialScope().catch(() => null);
		if (scope !== null && scope !== undefined && entry.scope === scope) {
			sharedSnapshots.push(entry.snapshot);
		}
	}
	return [...inProcess, ...sharedSnapshots];
}

async function runReviewScope(
	deps: ContextToolDeps,
	getSettings: () => Readonly<PancodeSettings>,
	reservation: ObservationReservation,
	options?: ToolInvokeOptions,
): Promise<ToolResult> {
	const settings = getSettings();
	const [plan, quotaSnapshots, doctorFindings] = await Promise.all([
		resolvePlanForContext(deps, settings),
		peekReviewQuotaSnapshots().catch(() => []),
		import("../../domains/install/doctor/connections.js")
			.then((mod) => mod.runDoctorModelChecks({ fix: false }))
			.catch(() => []),
	]);
	const agents = agentRolesFromDeps(deps);
	const review = buildHarnessReview({
		settings,
		plan,
		...(agents ? { agents } : {}),
		routeBreakers: deps.getRouteBreakers?.() ?? [],
		quotaSnapshots,
		doctorFindings,
		agentListings: options?.sessionId !== undefined ? (mailHost(options.sessionId)?.list() ?? []) : [],
	});
	return jsonScopeResult(
		{
			...review,
			guidance:
				"Report only these harness-computed findings with their fixes; never invent issues. Apply route fixes through configure_pancode at the scope matching the operator's words (ask if unclear). For team mail (agents list), stay one hop: mail only your own direct team and your boss, instruct the child that owns a grandchild, relay admission refusal reasons verbatim, and point out orphaned sessions to the operator without taking authority. For window tabs (terminal list), open/focus/title/resize/close only your own team's surfaces; other tabs belong to the operator from the rail.",
		},
		review.findings.length,
		review.findings.length,
		reservation,
		options,
	);
}

function runKeysScope(
	deps: ContextToolDeps,
	query: string,
	reservation: ObservationReservation,
	options?: ToolInvokeOptions,
): ToolResult {
	const keymap = deps.getKeymap?.();
	if (!keymap) {
		return {
			kind: "error",
			message:
				"context: the effective keymap is unavailable in this run. Ask the operator to open /help or ? to inspect keys; never quote bindings from memory.",
		};
	}
	const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const matched =
		terms.length === 0
			? keymap.keys
			: keymap.keys.filter((row) => {
					const text = `${row.id} ${row.label} ${row.keys} ${row.description} ${row.command ?? ""}`.toLowerCase();
					return terms.every((term) => text.includes(term));
				});
	return jsonScopeResult(
		{
			...keymap,
			keys: matched,
			totalKeys: keymap.keys.length,
			guidance:
				'Report effective bindings strictly from this read (never from memory). Note when source is "user" (operator override) or disabled is true, include leader and hostHint when relevant, and surface any conflict or warning affecting the action. When the operator just ran an action by hand and a shortcut exists here, show that key.',
		},
		matched.length,
		keymap.keys.length,
		reservation,
		options,
	);
}

export function createContextTool(
	deps: ContextToolDeps = {},
	surface = createContextToolSurface(deps.getSettings?.()),
): BuiltinToolSurface {
	const mcp =
		deps.mcpSkills === undefined
			? null
			: (deps.mcpSkillActivation ?? createMcpSkillActivation(deps.mcpSkills, () => cwdFromDeps(deps)));
	return {
		...surface,
		...(mcp !== null ? { confirmationFor: mcpSkillConfirmation(mcp, () => skillLoadInput(deps)) } : {}),
		async run(args, options): Promise<ToolResult> {
			const scope = typeof args.scope === "string" ? args.scope : "";
			if (args.release !== undefined) {
				if (
					scope !== "skills" ||
					typeof args.release !== "string" ||
					!args.release.trim() ||
					Object.keys(args).some((key) => key !== "scope" && key !== "release")
				)
					return {
						kind: "error",
						message: "context: use only scope=skills and release=<skill name> to release a workflow.",
					};
				const name = args.release.trim();
				const policy = options?.pendingSkillPolicy;
				if (!policy?.loadedSkillPolicies.has(name))
					return { kind: "error", message: `context: ${name} has no active workflow to release.` };
				if (
					policy.modelActivation !== true ||
					policy.loadedSkillPolicies.get(name)?.modelOwned !== true ||
					policy.requests.some((request) => request.name === name)
				)
					return {
						kind: "error",
						message: `context: ${name} is not a model-owned activation; its owner controls its lifetime.`,
					};
				policy.loadedSkillPolicies.delete(name);
				policy.loadedSkillNames.delete(name);
				mcp?.release(options?.sessionId, name);
				return {
					kind: "ok",
					output: `Released model-activated workflow ${name}. Other skills, host limits and existing job ceilings are unchanged.`,
				};
			}
			if (!(CONTEXT_SCOPES as readonly string[]).includes(scope)) {
				return {
					kind: "error",
					message: `context: scope must be ${CONTEXT_SCOPES.slice(0, -1).join(", ")}, or ${CONTEXT_SCOPES.at(-1)}; got '${scope}'`,
				};
			}
			if (scope === "budget" && Object.keys(args).some((key) => key !== "scope")) {
				return { kind: "error", message: 'context: scope="budget" accepts only scope; it inspects the current request.' };
			}
			if (scope === "semantic" && !deps.semantic?.isEnabled()) return semanticUnavailable();
			// The settings scope's own refusals come first, so an invalid call is never counted as a pool refusal (CLI-P42).
			const getSettings = deps.getSettings;
			const offset = args.offset === undefined ? 0 : args.offset;
			const limit = args.limit === undefined ? 12 : args.limit;
			if (scope === "settings" || scope === "plan" || scope === "review") {
				if (!getSettings)
					return {
						kind: "error",
						message:
							"An authoritative live settings snapshot is unavailable in this run. Ask the user to open /settings or run pancode config inspect; do not infer current limits from defaults.",
					};
			}
			if (scope === "settings") {
				if (
					typeof offset !== "number" ||
					!Number.isSafeInteger(offset) ||
					offset < 0 ||
					typeof limit !== "number" ||
					!Number.isSafeInteger(limit) ||
					limit < 1 ||
					limit > 12
				)
					return { kind: "error", message: "Use a non-negative integer offset and a limit from 1 to 12." };
			}
			const selfCap =
				scope === "semantic"
					? 16 * 1024
					: scope === "skills"
						? OBSERVE_SELF_CAPS.contextSkills
						: OBSERVE_SELF_CAPS.contextWorkspace;
			// Reserved before any scope handler runs, so an exhausted pool answers
			// with the notice and no scope does its work for nothing.
			const reservation = reserveObservation(selfCap, options);
			if (reservation.exhausted) {
				return observationBudgetExhausted({
					tool: ToolNames.Context,
					unit: scope === "skills" ? "entries" : "results",
					...(scope === "budget" || scope === "semantic" ? { format: "json" as const } : {}),
					reservation,
					subject: `scope=${scope}`,
					hint: "Continue in a follow-up turn.",
				});
			}
			// Async scopes await below, so charge the cap now: parallel siblings
			// reserving meanwhile must see this spend. Finalize reconciles it to the
			// bytes returned and the finally block refunds every error return.
			commitObservationReservation(reservation);
			try {
				if (scope === "semantic" && deps.semantic) {
					return await runSemanticScope(deps.semantic, args, cwdFromDeps(deps), reservation, options);
				}
				if (scope === "settings" && getSettings && typeof offset === "number" && typeof limit === "number") {
					const settings = getSettings();
					const plan = sessionRoutePlan(deps);
					const agents = agentRolesFromDeps(deps);
					const snapshot = settingsAwareness(settings, typeof args.query === "string" ? args.query : "", offset, limit, {
						...(agents ? { agents } : {}),
						...(plan
							? {
									inventory: projectRouteInventory(plan.inventory),
									unusable: routeUnusableForInventory(plan.inventory),
								}
							: {}),
					});
					return finalizeObservation({
						tool: ToolNames.Context,
						unit: "entries",
						format: "json",
						output: JSON.stringify({ ...snapshot, guidance: guidanceForSettings() }, null, 2),
						shownCount: snapshot.rows.length,
						totalCount: snapshot.total,
						truncated: snapshot.nextOffset !== null,
						reservation,
						...(options ? { options } : {}),
					});
				}
				if (scope === "plan" && getSettings) return await runPlanScope(deps, getSettings, reservation, options);
				if (scope === "review" && getSettings) return await runReviewScope(deps, getSettings, reservation, options);
				if (scope === "keys")
					return runKeysScope(deps, typeof args.query === "string" ? args.query : "", reservation, options);
				if (scope === "budget") return await runBudgetScope(deps, reservation, options);
				// Both scopes read the skill catalog and installed packages several
				// times; one discovery pass verifies each plugin tree once for all of it.
				if (scope === "workspace") {
					// A session reads its window through the terminal tool; a worker has only this read.
					const window = deps.workspace?.hasSession() === true ? null : ((await deps.workerWindow?.()) ?? null);
					return withPluginDiscoveryPass(() => runWorkspaceScope(deps, reservation, options, window));
				}
				if (scope === "recall") return runRecallScope(deps, args, reservation, options);
				return await runRankedSkillsScope(deps, args, reservation, options, mcp);
			} finally {
				releaseObservation(reservation);
			}
		},
	};
}
