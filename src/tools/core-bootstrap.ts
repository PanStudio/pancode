// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { bashShellPath } from "../core/bash-shell.js";
import type { PancodeSettings, SettingsMutator } from "../core/config.js";
import { semanticUsable } from "../core/config.js";
import type { CatalogRanker } from "../core/precomputed-rank.js";
import type { ContextRecalledPayload } from "../core/telemetry/live-events.js";
import { ToolNames } from "../core/tool-names.js";
import type { AgentListing } from "../domains/agentives/index.js";
import type { AgentSpec } from "../domains/agents/spec.js";
import type { BudgetProvider } from "../domains/context/budget/inspection.js";
import type { WorkerRecall } from "../domains/context/worker/recall.js";
import type { ReadRecallPort } from "../domains/context/working-set/reread.js";
import type { BudgetEconomicsPort, RouteBreakerView } from "../domains/dispatch/contract.js";
import type { LoadSkillsInput } from "../domains/hub/index.js";
import type { DoctorFinding } from "../domains/install/doctor.js";
import type { RoutePlan } from "../domains/providers/index.js";
import type { UsageSnapshot } from "../domains/quota/types.js";
import type { SessionContract, SessionMeta } from "../domains/session/contract.js";
import type { DecisionBoardStore } from "../domains/session/decision-board.js";
import type { SessionEntry } from "../domains/session/entries.js";
import { createTaskBoardStore, type TaskBoardStore } from "../domains/session/task-board.js";
import type { WorkspaceSnapshot } from "../domains/session/workspace/index.js";
import type { UserTasksStore } from "../domains/user-tasks/store.js";
import type { ImageContent } from "../engine/types.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import type { AgentLedgerPort } from "../lib/worker-wire/protocol.js";
import { createArtifactTool } from "./artifact.js";
import { type AskUserHandler, createAskUserTool } from "./ask-user.js";
import { bashTool } from "./bash.js";
import { builtin, gatewayPromptHint } from "./builtin-tool-catalog.js";
import { codeNavToolSurface } from "./codewiki/code-nav-surface.js";
import { createConfigurePancodeTool } from "./configure-pancode.js";
import { type ConsultDeps, createConsultTool } from "./consult.js";
import type { KeymapView } from "./context/harness-review.js";
import type { ContextSemanticDeps } from "./context/semantic.js";
import { createContextToolSurface } from "./context/surface.js";
import { countTool } from "./count.js";
import { credentialPresentTool } from "./credential-present.js";
import { createDecideTool } from "./decide.js";
import { editTool } from "./edit.js";
import { evidenceTool } from "./evidence.js";
import { findTool } from "./find.js";
import { dataToolSurface, prepareDataAdmissionArguments } from "./gateway/data-surface.js";
import { createGatewayTool, gatewayCapabilityItems, type McpCapabilitySource } from "./gateway/index.js";
import { pancodeDocsToolSurface, pancodeHubToolSurface } from "./gateway/pancode-context-surface.js";
import { grepTool } from "./grep.js";
import { lazyTool } from "./lazy-tool.js";
import { createLedgerTool } from "./ledger.js";
import { limitationTool } from "./limitation.js";
import { lsTool } from "./ls.js";
import { networkToolsDisabled } from "./network-policy.js";
import { assertBuiltinToolPolicy } from "./policy.js";
import { createReadTool } from "./read.js";
import type { ToolRegistry } from "./registry/contract.js";
import { createRestartSessionTool, restartSessionWorkspaceRefusal } from "./restart-session.js";
import { runScriptToolSurface } from "./run-script-surface.js";
import { createGitTool } from "./safe-exec.js";
import { prepareStoreAdmissionArguments, storeToolSurface } from "./store/surface.js";
import { createTasksTool, type TasksThreadPort } from "./tasks.js";
import { verifyToolSurface } from "./verify/surface.js";
import { createVisionTool } from "./vision.js";
import type { VisionSidecar } from "./vision-sidecar.js";
import { webFetchToolSurface, webReadToolSurface } from "./web-fetch-surface.js";
import { writeTool } from "./write.js";

const GOAL_EVIDENCE_TIMEOUT_MS = 10_000;

/**
 * The bound goal of the session's current conversation for `tasks(scope="thread")`. Every module loads on the
 * call, so a run that never asks about its goal does no goal catalog or evidence work.
 */
function sessionGoalPort(session: SessionContract): TasksThreadPort {
	let store: typeof import("../domains/session/index.js") | null = null;
	/** Members other than the caller that another process holds open, from the last read. */
	let openElsewhere = 0;
	return {
		async read() {
			const current = session.current();
			if (!current) return null;
			const [goals, { sessionLiveOwner }] = await Promise.all([
				import("../domains/session/index.js"),
				import("../lib/heartbeat/live-owner.js"),
			]);
			store = goals;
			const thread = goals.threadForMember(current);
			const members: SessionMeta[] = [
				current,
				...goals.listGoalMembers().filter((meta) => meta.id !== current.id && goals.effectiveThreadId(meta) === thread.id),
			];
			const evidence = thread.links
				? await (await import("../domains/dispatch/thread-evidence.js"))
						.readThreadEvidence(thread, members, AbortSignal.timeout(GOAL_EVIDENCE_TIMEOUT_MS))
						.catch(() => null)
				: null;
			// Open elsewhere is live work; the caller's own session is `currentId`, which never vetoes a settle.
			const live = new Set(members.filter((meta) => meta.id !== current.id && sessionLiveOwner(meta)).map((m) => m.id));
			openElsewhere = live.size;
			const row = goals.projectThread(thread, members, {
				currentId: current.id,
				live,
				waiting: new Set(),
				runs: [],
				evidence: evidence ?? { plan: "unknown", git: "unknown", reasons: [] },
			});
			const member = { sessionId: current.id, threadId: thread.id, revision: thread.revision };
			// Home is where the goal's sessions start, never a root; attached folders are, unless refused now.
			const folders = goals.threadFolders(thread).map((path, index) => ({
				path,
				problem: index === 0 || path === current.cwd ? null : goals.threadRootProblem(path, current.cwd),
			}));
			return { thread, members, row, evidence, member, folders };
		},
		busy(row) {
			if (row.state === "Needs you") return "the operator has an unanswered request on this goal";
			if (row.activeRuns > 0) return `${row.activeRuns} run(s) of this goal are still live`;
			return openElsewhere > 0 ? "another session of this goal is open in another process" : null;
		},
		settle(expected) {
			if (!store) throw new Error("read the goal before settling it");
			return store.editMemberGoal(expected, { kind: "disposition", value: "settled" });
		},
	};
}

export interface CoreToolBootstrapDeps {
	/** Host override for semantic search; the default ownership-scoped bridge stays lazy behind the live settings gate. */
	semantic?: ContextSemanticDeps;
	/** Native session accounting only. Worker registries do not inherit it. */
	getContextBudget?: BudgetProvider;
	/** The caller's own economics view for context(scope=budget) (S16). */
	getBudgetEconomics?: BudgetEconomicsPort;
	getSettings?: () => Readonly<PancodeSettings>;
	/** Saved effective settings without session-only overrides (config.get()), for saved-settings tools. */
	getSavedSettings?: () => Readonly<PancodeSettings>;
	/** Persist a saved settings mutation through the config domain (config.update). */
	updateSavedSettings?: (mutate: SettingsMutator) => Readonly<PancodeSettings>;
	/** Persist a project-local settings mutation (`.pancode/settings.local.yaml`). */
	updateProjectSettings?: (mutate: SettingsMutator) => Readonly<PancodeSettings>;
	/** Read-only default route plan (R4's `planRoutes()`) for context settings, plan and review scopes. */
	getRoutePlan?: () => RoutePlan | null;
	/** Effective keymap (registry plus operator overrides) projected by the host for context(scope="keys"). */
	getKeymap?: () => KeymapView | null;
	/** Discovered agent specs for context settings and review role projections. */
	getAgentSpecs?: () => ReadonlyArray<AgentSpec>;
	/** In-process circuit breakers for route cooling findings in context(scope="review"). */
	getRouteBreakers?: () => ReadonlyArray<RouteBreakerView>;
	/** Non-blocking cached quota snapshots for context(scope="review"). */
	getQuotaSnapshots?: () => ReadonlyArray<UsageSnapshot>;
	/** Passive doctor connection and route findings for context(scope="review"). */
	getDoctorFindings?: () => Promise<ReadonlyArray<DoctorFinding>>;
	/** Live agent tree listings for orphan detection in context(scope="review"). */
	getAgentListings?: (sessionId?: string) => ReadonlyArray<AgentListing>;
	workerRecall?: WorkerRecall;
	/** A worker's run-scoped workspace probe for context(scope=workspace); absent in session registries. */
	workerWorkspace?: () => WorkspaceSnapshot;
	session?: SessionContract;
	/** Full ledger of the current session; context(scope=recall) folds it. Absent in worker registries. */
	readSessionEntries?: () => ReadonlyArray<SessionEntry>;
	/** Publishes a successful context(scope=recall) on the bus; absent where no bus is wired. */
	onContextRecalled?: (payload: ContextRecalledPayload) => void;
	/**
	 * The reread interception for the read tool: a fresh read byte-identical to
	 * an evicted read of the same path records a `reread` recall instead of a
	 * second copy. Absent in worker registries, which never fold the working set.
	 */
	readRecall?: ReadRecallPort;
	askUser?: AskUserHandler;
	/**
	 * Whether an operator is attached who can answer approval cards. Defaults to
	 * `deps.askUser !== undefined`, and is explicitly `false` for headless runs
	 * even when `--answers` provides scripted `askUser` responses.
	 */
	interactive?: boolean;
	getAutonomy?: () => AutonomyLevel;
	taskBoard?: TaskBoardStore;
	/** The session decision board the `decide` tool appends to; absent in worker registries, where the tool refuses. */
	decisionBoard?: DecisionBoardStore;
	userTasks?: UserTasksStore;
	agentLedger?: AgentLedgerPort;
	/**
	 * Register the ledger tool even without a port. A worker registry needs
	 * this: `attestedToolSignature` signs the names a bare worker registry
	 * produces, and the orchestrator admits `ledger` for every batch member,
	 * so a registry that dropped the tool for want of a port drifted the
	 * signature and admission refused every batch worker. The session binds its ownership-scoped board selector in registerAllTools.
	 */
	includeLedgerTools?: boolean;
	getSkillLoaderOptions?: () => Pick<
		LoadSkillsInput,
		"trustProjectCompatRoots" | "disableDiscovery" | "explicitSkillPaths" | "mcp"
	>;
	skillMarketplace?: boolean;
	/**
	 * Order the skills listing and an unfiltered gateway find. Neither ever shortens a
	 * list, so a worker registry that carries none lists in catalog order.
	 */
	rankSkills?: CatalogRanker;
	rankCapabilities?: CatalogRanker;
	/** A skill the model loaded, so a ranked one can be joined to its ranking as a follow-up. */
	onSkillLoaded?: (name: string) => void;
	/**
	 * Local MCP servers the gateway may launch. The session bootstrap builds
	 * one per process; a worker registry carries one only for the exact MCP
	 * capabilities its permit attests, launched under the worker's sandbox.
	 */
	mcpCapabilities?: McpCapabilitySource;
	/** A capability the model called through the gateway, so a ranked one can be joined to its ranking as a follow-up. */
	onCapabilityCalled?: (name: string) => void;
	/**
	 * The `consult` tool's bindings, when a route is named at startup. Only the session
	 * passes it; without it the tool is not registered and the gateway listing,
	 * the tool signature and the prompt are unchanged.
	 */
	consult?: ConsultDeps;
	visionSidecar?: VisionSidecar;
	getRecentVisionImages?: () => ReadonlyArray<ImageContent>;
	/**
	 * The main session writes the store; a worker registry leaves this unset,
	 * so its `store` reads and refuses create, put, note and remove.
	 */
	storeWritable?: boolean;
	/** A worker's dispatch tag grant (M-31): put and note into these tags only. */
	storeGrant?: { tags: ReadonlyArray<string>; dispatchRunId?: string };
	/** A read-only worker registry: its gateway refuses a withheld write as read-only, as admission does. */
	readOnly?: boolean;
}

interface CoreToolRegistration {
	includeNetworkTools: boolean;
	includeSessionTools: boolean;
	includeInteractiveTools: boolean;
	/** True only when a worker bound its dispatch's agent-ledger port; the session never does. */
	includeLedgerTools: boolean;
	/** False on a host with no bash to spawn (Windows without Git Bash, #421). */
	includeShellTool: boolean;
}

export function registerCoreTools(registry: ToolRegistry, deps: CoreToolBootstrapDeps = {}): CoreToolRegistration {
	const includeNetworkTools = !networkToolsDisabled();
	registry.register(builtin(evidenceTool, { path: "src/tools/evidence.ts", scope: "core" }));
	registry.register({
		...builtin(createReadTool(deps.readRecall), { path: "src/tools/read.ts", scope: "core" }),
	});
	registry.register({
		...builtin(writeTool, { path: "src/tools/write.ts", scope: "core" }),
	});
	registry.register({
		...builtin(editTool, { path: "src/tools/edit.ts", scope: "core" }),
	});
	// A host with no bash keeps the tool off every surface instead of failing
	// each call with ENOENT, which also leaves find and ls attached (#421).
	const includeShellTool = bashShellPath() !== null;
	if (includeShellTool) {
		registry.register({
			...builtin(bashTool, { path: "src/tools/bash.ts", scope: "core" }),
		});
	}
	registry.register({
		...builtin(grepTool, { path: "src/tools/grep.ts", scope: "core" }),
	});
	registry.register({
		...builtin(findTool, { path: "src/tools/find.ts", scope: "core" }),
	});
	registry.register({
		...builtin(lsTool, { path: "src/tools/ls.ts", scope: "core" }),
	});
	registry.register({
		...builtin(countTool, { path: "src/tools/count.ts", scope: "core" }),
	});
	if (includeNetworkTools) {
		// Both halves of the web split share one implementation module; the
		// read half never carries a method, headers, or a body.
		registry.register({
			...builtin(
				lazyTool(webReadToolSurface, async () => (await import("./web-fetch.js")).webReadTool),
				{ path: "src/tools/web-fetch.ts", scope: "core" },
			),
		});
		registry.register({
			...builtin(
				lazyTool(webFetchToolSurface, async () => (await import("./web-fetch.js")).webFetchTool),
				{ path: "src/tools/web-fetch.ts", scope: "core" },
			),
		});
	}
	registry.register({
		...builtin(createGitTool(deps.getSettings !== undefined ? { getSettings: deps.getSettings } : {}), {
			path: "src/tools/safe-exec.ts",
			scope: "core",
		}),
	});
	registry.register({
		...builtin(
			lazyTool(verifyToolSurface, async () => (await import("./verify/index.js")).verifyTool),
			{ path: "src/tools/verify/index.ts", scope: "core" },
		),
	});
	const getWorkspaceRoot = (): string => deps.session?.current()?.cwd ?? process.cwd();
	// run_script's module exports its name as a dynamic tool name; it registers
	// under the canonical builtin so the plane table and classifier own it.
	registry.register({
		...builtin(
			lazyTool({ ...runScriptToolSurface, name: ToolNames.RunScript }, async () => ({
				...(await import("./run-script.js")).createRunScriptTool({ getWorkspaceRoot }),
				name: ToolNames.RunScript,
			})),
			{ path: "src/tools/run-script.ts", scope: "core" },
		),
	});
	registry.register({
		...builtin(
			lazyTool(
				{
					...dataToolSurface,
					prepareAdmissionArguments: (args) => prepareDataAdmissionArguments(args, getWorkspaceRoot()),
				},
				async () => (await import("./gateway/data-tool.js")).createDataTool({ getCwd: getWorkspaceRoot }),
			),
			{ path: "src/tools/gateway/data-tool.ts", scope: "core" },
		),
	});
	registry.register({
		...builtin(
			lazyTool(
				{
					...storeToolSurface,
					prepareAdmissionArguments: (args) =>
						prepareStoreAdmissionArguments(args, getWorkspaceRoot(), {
							writable: deps.storeWritable === true,
							...(deps.storeGrant !== undefined ? { grant: deps.storeGrant } : {}),
						}),
					resolveAdmissionFacts: async (args) =>
						(await import("./store/store-tool.js")).storeAdmissionFacts(args, getWorkspaceRoot()),
				},
				async () =>
					(await import("./store/store-tool.js")).createStoreTool({
						getCwd: getWorkspaceRoot,
						writable: deps.storeWritable === true,
						...(deps.storeGrant !== undefined ? { grant: deps.storeGrant } : {}),
					}),
			),
			{ path: "src/tools/store/store-tool.ts", scope: "core" },
		),
	});
	registry.register({
		...builtin(
			lazyTool(codeNavToolSurface, async () => (await import("./codewiki/code-nav.js")).codeNavTool),
			{ path: "src/tools/codewiki/code-nav.ts", scope: "core" },
		),
	});
	const semantic: ContextSemanticDeps = deps.semantic ?? {
		isEnabled: () => semanticUsable(deps.getSettings?.().context.semantic),
		loadSearch: async () => {
			const { searchSemantic } = await import("../domains/semantic/index.js");
			return (request, context) => {
				const { query, ...filters } = request;
				const settings = deps.getSettings?.();
				return searchSemantic(
					{ projectRoot: context.cwd, ...(settings ? { settings } : {}) },
					query,
					filters,
					context.signal,
				);
			};
		},
	};
	const getCwd = () => deps.session?.current()?.cwd ?? process.cwd();
	const interactive = deps.interactive ?? deps.askUser !== undefined;
	const mcpSkills = deps.mcpCapabilities
		? {
				source: deps.mcpCapabilities,
				// The approval card needs an operator who answers, never a headless answers file.
				interactive,
				...(deps.getAutonomy ? { getAutonomy: deps.getAutonomy } : {}),
				...(deps.getSkillLoaderOptions ? { attested: () => deps.getSkillLoaderOptions?.().mcp?.attested } : {}),
			}
		: undefined;
	// The registry reads an approval card synchronously, before the lazy context
	// runner below has loaded, so the card sits on the registered surface and
	// shares this activation with that runner.
	const mcpSkillActivation = mcpSkills?.source.skillLoading.createMcpSkillActivation(mcpSkills, getCwd);
	const skillToolDeps = {
		semantic,
		...(deps.getContextBudget ? { getContextBudget: deps.getContextBudget } : {}),
		...(deps.getBudgetEconomics ? { getBudgetEconomics: deps.getBudgetEconomics } : {}),
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		...(deps.getRoutePlan ? { getRoutePlan: deps.getRoutePlan } : {}),
		...(deps.getKeymap ? { getKeymap: deps.getKeymap } : {}),
		...(deps.getAgentSpecs ? { getAgentSpecs: deps.getAgentSpecs } : {}),
		...(deps.getRouteBreakers ? { getRouteBreakers: deps.getRouteBreakers } : {}),
		...(deps.getQuotaSnapshots ? { getQuotaSnapshots: deps.getQuotaSnapshots } : {}),
		...(deps.getDoctorFindings ? { getDoctorFindings: deps.getDoctorFindings } : {}),
		...(deps.getAgentListings ? { getAgentListings: deps.getAgentListings } : {}),
		...(deps.workerRecall ? { workerRecall: deps.workerRecall } : {}),
		...(deps.workerWorkspace ? { workerWorkspace: deps.workerWorkspace } : {}),
		getCwd,
		...(deps.getSkillLoaderOptions ? { getSkillLoaderOptions: deps.getSkillLoaderOptions } : {}),
		...(deps.skillMarketplace !== undefined ? { skillMarketplace: deps.skillMarketplace } : {}),
		...(deps.rankSkills ? { rankSkills: deps.rankSkills } : {}),
		...(deps.onSkillLoaded ? { onSkillLoaded: deps.onSkillLoaded } : {}),
		...(mcpSkills !== undefined && mcpSkillActivation !== undefined ? { mcpSkills, mcpSkillActivation } : {}),
	};
	if (deps.askUser) {
		registry.register({
			...builtin(
				createAskUserTool({
					askUser: deps.askUser,
				}),
				{
					path: "src/tools/ask-user.ts",
					scope: "core",
				},
			),
		});
		registry.register({
			...builtin(
				createConfigurePancodeTool({
					interactive,
					getCwd,
					...(deps.getAutonomy ? { getAutonomy: deps.getAutonomy } : {}),
					...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
					...(deps.getSavedSettings ? { getSavedSettings: deps.getSavedSettings } : {}),
					...(deps.updateSavedSettings ? { updateSavedSettings: deps.updateSavedSettings } : {}),
					...(deps.updateProjectSettings ? { updateProjectSettings: deps.updateProjectSettings } : {}),
				}),
				{
					path: "src/tools/configure-pancode.ts",
					scope: "core",
				},
			),
		});
		// Offered only in PanCode's own source tree when an operator is attached and this session runs from its build.
		const cwd = deps.session?.current()?.cwd ?? process.cwd();
		if (interactive && restartSessionWorkspaceRefusal(cwd) === null) {
			registry.register({
				...builtin(
					createRestartSessionTool({
						getCwd: () => deps.session?.current()?.cwd ?? process.cwd(),
						...(deps.getAutonomy ? { getAutonomy: deps.getAutonomy } : {}),
					}),
					{ path: "src/tools/restart-session.ts", scope: "core" },
				),
			});
		}
	}
	registry.register({
		...builtin(credentialPresentTool, { path: "src/tools/credential-present.ts", scope: "core" }),
	});
	registry.register({
		...builtin(limitationTool, { path: "src/tools/limitation.ts", scope: "core" }),
	});
	registry.register({
		...builtin(createDecideTool(deps.decisionBoard ? { decisionBoard: deps.decisionBoard } : {}), {
			path: "src/tools/decide.ts",
			scope: "core",
		}),
	});
	const session = deps.session;
	const readSessionEntries = deps.readSessionEntries;
	// Keep the advertised schema fixed even if settings change before first use (#432).
	const contextSurface = createContextToolSurface(deps.getSettings?.().context.semantic);
	registry.register({
		...builtin(
			lazyTool(
				mcpSkills !== undefined && mcpSkillActivation !== undefined
					? {
							...contextSurface,
							confirmationFor: mcpSkills.source.skillLoading.mcpSkillConfirmation(mcpSkillActivation, () =>
								mcpSkills.source.skillLoading.contextSkillLoadInput(getCwd(), deps.getSkillLoaderOptions?.() ?? {}, mcpSkills),
							),
						}
					: contextSurface,
				async () => {
					const { createContextTool } = await import("./context/index.js");
					if (!session) return createContextTool(skillToolDeps, contextSurface);
					const { probeWorkspace } = await import("../domains/session/workspace/index.js");
					return createContextTool(
						{
							...skillToolDeps,
							...(readSessionEntries
								? {
										session: {
											hasSession: () => session.current() !== null,
											readEntries: readSessionEntries,
											activeLeafTurnId: () => {
												const meta = session.current();
												return meta ? (session.leafId(meta.id) ?? undefined) : undefined;
											},
											cwd: () => session.current()?.cwd ?? null,
											appendEntry: (entry) => session.appendEntry(entry),
											...(deps.onContextRecalled ? { onRecalled: deps.onContextRecalled } : {}),
										},
									}
								: {}),
							workspace: {
								hasSession: () => session.current() !== null,
								getSnapshot: () => session.current()?.workspace ?? null,
								probeWorkspace: () => probeWorkspace(session.current()?.cwd ?? process.cwd()),
								saveSnapshot: (snap) => {
									const meta = session.current();
									if (meta) meta.workspace = snap;
								},
							},
						},
						contextSurface,
					);
				},
			),
			{ path: "src/tools/context/index.ts", scope: "core" },
		),
	});
	registry.register({
		...builtin(createArtifactTool({ getCwd: skillToolDeps.getCwd }), { path: "src/tools/artifact.ts", scope: "core" }),
	});
	// The two PanCode-internal reads that left the context schema, under their
	// own names behind the gateway; same scope functions, same worker refusal.
	registry.register({
		...builtin(
			lazyTool(pancodeDocsToolSurface, async () =>
				(await import("./gateway/pancode-context-tools.js")).createPancodeDocsTool(),
			),
			{ path: "src/tools/gateway/pancode-context-tools.ts", scope: "core" },
		),
	});
	registry.register({
		...builtin(
			lazyTool(pancodeHubToolSurface, async () =>
				(await import("./gateway/pancode-context-tools.js")).createPancodeHubTool({
					getCwd: skillToolDeps.getCwd,
					...(deps.skillMarketplace !== undefined ? { skillMarketplace: deps.skillMarketplace } : {}),
					...(deps.getSkillLoaderOptions ? { getSkillLoaderOptions: deps.getSkillLoaderOptions } : {}),
				}),
			),
			{ path: "src/tools/gateway/pancode-context-tools.ts", scope: "core" },
		),
	});
	if (deps.consult) {
		registry.register(
			builtin(
				createConsultTool({
					...deps.consult,
					capabilities: (options) => gatewayCapabilityItems(registry, deps.mcpCapabilities, options),
				}),
				{ path: "src/tools/consult.ts", scope: "core" },
			),
		);
	}
	if (deps.visionSidecar) {
		registry.register(
			builtin(
				createVisionTool(
					deps.visionSidecar,
					deps.getRecentVisionImages ? { getRecentImages: deps.getRecentVisionImages } : {},
				),
				{ path: "src/tools/vision.ts", scope: "core" },
			),
		);
	}
	// The gateway itself: direct, one fixed schema, reaching every
	// gateway-placed spec above through the registry's own admission.
	const gateway = builtin(
		createGatewayTool({
			registry,
			...(deps.mcpCapabilities ? { mcp: deps.mcpCapabilities } : {}),
			...(deps.rankCapabilities ? { rankCapabilities: deps.rankCapabilities } : {}),
			...(deps.onCapabilityCalled ? { onCapabilityCalled: deps.onCapabilityCalled } : {}),
			...(deps.readOnly === true ? { readOnly: true } : {}),
		}),
		{
			path: "src/tools/gateway/index.ts",
			scope: "core",
		},
	);
	registry.register(
		deps.visionSidecar && gateway.metadata
			? { ...gateway, metadata: { ...gateway.metadata, promptHint: gatewayPromptHint(true) } }
			: gateway,
	);
	// The coordination board exists only inside a dispatch: a worker process
	// binds the port; registerAllTools supplies the session selector separately.
	// Without either, the tool can only answer "no ledger";
	// a worker registry asks for it explicitly, port or no port, because its
	// attested surface must not depend on whether this run bound one.
	const includeLedgerTools = deps.includeLedgerTools === true || deps.agentLedger !== undefined;
	if (includeLedgerTools) {
		registry.register({
			...builtin(createLedgerTool(deps.agentLedger ? { agentLedger: deps.agentLedger } : {}), {
				path: "src/tools/ledger.ts",
				scope: "core",
			}),
		});
	}
	registry.register({
		...builtin(
			createTasksTool({
				board: deps.taskBoard ?? createTaskBoardStore(),
				...(deps.userTasks ? { userTasks: deps.userTasks } : {}),
				getSessionId: () => deps.session?.current()?.id ?? null,
				...(deps.session ? { thread: sessionGoalPort(deps.session) } : {}),
				...(deps.askUser ? { askUser: deps.askUser } : {}),
				interactive,
			}),
			{
				path: "src/tools/tasks.ts",
				scope: "core",
			},
		),
	});
	return {
		includeNetworkTools,
		includeSessionTools: Boolean(session),
		includeInteractiveTools: Boolean(deps.askUser),
		includeLedgerTools,
		includeShellTool,
	};
}

export function assertRegisteredBuiltinTools(
	registry: ToolRegistry,
	registration: CoreToolRegistration,
	includeDispatchTools: boolean,
): void {
	assertBuiltinToolPolicy(registry.listAll(), { ...registration, includeDispatchTools });
}
