// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The system prompt part of `pancode run --dry-run` (#115): the text the run would send, cut into the units it is made
 * of. It composes what the run's own compile reads (settings, tools, route, handbook, rules, catalogs) and nothing that
 * connects or reads a credential. It writes nothing. Loaded only when the flag is given.
 */

import type { PancodeSettings } from "../core/config.js";
import { type DomainModule, loadDomains } from "../core/domain-loader.js";
import { mainRoute } from "../core/route-layers.js";
import { sandboxAvailability } from "../core/sandbox/availability.js";
import { narrowTurnConstraints, snapshotTurnConstraints, templateTurnConstraints } from "../core/turn-constraints.js";
import { pancodeDataPath, pancodeStatePath } from "../core/xdg.js";
import { withFrontmatterCacheReadOnly } from "../domains/agents/frontmatter-cache.js";
import { createAgentsDomainModule } from "../domains/agents/module.js";
import { createConfigDomainModule } from "../domains/config/module.js";
import { createContextDomainModule } from "../domains/context/module.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { renderFleetInventory } from "../domains/dispatch/fleet-inventory.js";
import { createExtensionsDomainModule } from "../domains/extensions/module.js";
import { suggestableSkills } from "../domains/hub/index.js";
import { createHubDomainModule } from "../domains/hub/module.js";
import { loadSkills } from "../domains/hub/skills/loader.js";
import { createMemoryPromptReader } from "../domains/memory/prompt-cache.js";
import { readDemotedMemoryIds } from "../domains/memory/recall-use.js";
import { readServedPlugins } from "../domains/plugins/index.js";
import { PluginsDomainModule } from "../domains/plugins/module.js";
import { createPromptsDomainModule } from "../domains/prompts/module.js";
import { type PromptUnit, promptUnits } from "../domains/prompts/prompt-units.js";
import { resolveRuntimeConnection, synthesizeConnectionModel } from "../domains/providers/index.js";
import { createProvidersDomainModule } from "../domains/providers/module.js";
import type { SafetyContract } from "../domains/safety/contract.js";
import { createSystemOne, withDecideRoute } from "../domains/system-one/index.js";
import { effectiveYoloConfinement, headlessAutonomy } from "../lib/autonomy/autonomy.js";
import { resolveSessionTools } from "../tools/agent-tools.js";
import { registerAllTools } from "../tools/bootstrap.js";
import { createJobTool } from "../tools/job.js";
import { createRegistry } from "../tools/registry.js";
import { sessionPromptInputs } from "../tools/session-prompt-inputs.js";
import { declaredCheckIds } from "../tools/verify/resolve.js";
import { createVisionSidecar } from "../tools/vision-sidecar.js";
import type { RunCliArgs } from "./args.js";

export interface PromptPlan {
	/** Every unit of the system prompt in the order it is sent; bytes and estimated tokens add up to the totals. */
	units: PromptUnit[];
	bytes: number;
	/** PanCode's estimate at 4 characters a token, not the provider's count. */
	estimatedTokens: number;
	/** What the run sends beside or inside the prompt that only a live start knows. */
	notIncluded: string[];
	/** The whole system prompt, with `--show-system-prompt`. */
	text?: string;
}

const NOT_INCLUDED = [
	"first user message: the task, session facts, run limits, path-scoped rules, --skill listings and hook reminders",
	"tool schemas, sent beside the system prompt",
	"tools of MCP servers and of hub extensions, known once they start",
	"a context window only the server reports; the figure shown comes from the settings or the model catalog",
	"whether a route's key is set; a missing one can remove the vision line",
	"the delivery check of approved lessons, which can withhold one listed under memory",
];

interface PromptPlanOptions {
	/** The settings the run would route by. */
	settings: PancodeSettings;
	/** The assembled task text; approved lessons are ranked by it. */
	task: string;
	workingContextPaths: ReadonlyArray<string>;
	noContextFiles: boolean;
	noMcp: boolean;
	noSkills: boolean;
	skillPaths: ReadonlyArray<string>;
}

/** The domain's contract without its start, which for `context` refreshes the project index and the home map on disk. */
function withoutStart<M extends DomainModule>(module: M): M {
	return {
		...module,
		createExtension: (context: Parameters<M["createExtension"]>[0]) => ({
			...module.createExtension(context),
			extension: { start: () => {} },
		}),
	};
}

/** Stands for a service only a tool call would reach. The plan calls no tool; the tool is listed because its owner is there. */
const uncalled = <T>(): T => ({}) as T;

export function planSystemPrompt(
	parsed: RunCliArgs,
	options: PromptPlanOptions,
): Promise<PromptPlan | { unavailable: string }> {
	return withFrontmatterCacheReadOnly(() => composePlan(parsed, options));
}

async function composePlan(
	parsed: RunCliArgs,
	options: PromptPlanOptions,
): Promise<PromptPlan | { unavailable: string }> {
	const { settings, noSkills, noMcp, skillPaths } = options;
	const cwd = process.cwd();
	const skills = { disableDiscovery: noSkills, ...(skillPaths.length > 0 ? { explicitSkillPaths: skillPaths } : {}) };
	const loaded = await loadDomains([
		createConfigDomainModule(settings),
		createExtensionsDomainModule({ servedPlugins: readServedPlugins }),
		PluginsDomainModule,
		createAgentsDomainModule({ loadSkills }),
		createHubDomainModule({ skills: () => skills }),
		createProvidersDomainModule({ assumeKeys: true }),
		withoutStart(createContextDomainModule({ memoryCount: () => 0, noContextFiles: options.noContextFiles })),
		createPromptsDomainModule({
			fleetInventory: renderFleetInventory,
			noContextFiles: options.noContextFiles,
			noSkills,
			noMcp,
			readOnly: true,
		}),
	]);
	try {
		const providers = loaded.getContract("providers");
		const prompts = loaded.getContract("prompts");
		const agents = loaded.getContract("agents");
		const hub = loaded.getContract("hub");
		if (!providers || !prompts || !agents || !hub) throw new Error("a domain the prompt reads did not load");
		const main = mainRoute(settings);
		const resolved = resolveRuntimeConnection(providers, {
			connectionId: main?.connection ?? null,
			wireModelId: main?.model ?? null,
			requestedThinkingLevel: main?.thinkingLevel ?? "off",
			use: "orchestrator",
			requireTools: false,
			requireOutputBudget: true,
		});
		// The prompt names its route and is shaped by it, so a run without one has no prompt to show.
		if (!resolved.ok) return { unavailable: resolved.diagnostics[0]?.message ?? "the main route does not resolve" };
		const { model, runtimeResolution: resolution } = synthesizeConnectionModel(
			resolved.connection,
			providers.knowledgeBase,
		);

		const autonomy = headlessAutonomy(parsed.autonomy);
		const memory = settings.context.memory;
		const systemOne = createSystemOne({
			settings: () => withDecideRoute(settings, parsed.systemOne),
			providers,
			// As for the providers above, a route is shown as if its key were there.
			credentialsPresent: () => ({ has: () => true }) as unknown as ReadonlySet<string>,
			oneShot: uncalled(),
		});
		const toolRegistry = createRegistry({ safety: uncalled<SafetyContract>(), autonomy: () => autonomy });
		registerAllTools(toolRegistry, {
			mcpCapabilities: false,
			dispatch: uncalled<DispatchContract>(),
			jobTool: createJobTool(uncalled()).spec,
			getSettings: () => settings,
			getAutonomy: () => autonomy,
			getAgentSpecs: () => agents.listSpecs(),
			getSkillLoaderOptions: () => skills,
			requestSelfCompact: uncalled(),
			memoryRecall: { ...uncalled<object>(), enabled: () => memory.enabled } as never,
			...(memory.enabled && (memory.surfaces.lessons === "agent" || memory.surfaces.lessons === "side")
				? { memoryNote: { enabled: () => true, write: uncalled() } }
				: {}),
			scratchpad: { cwd: () => cwd, enabled: () => memory.enabled },
			visionSidecar: createVisionSidecar({ getSettings: () => settings, providers }),
			report: uncalled(),
			terminal: uncalled(),
			...(systemOne.bound() ? { consult: uncalled() } : {}),
			...(parsed.answersFile !== undefined ? { askUser: uncalled() } : {}),
		});

		const request = hub.parsePendingSkillRequests(options.task, cwd);
		const template = hub.expandPromptTemplate(request.text, cwd);
		const constraints = snapshotTurnConstraints(
			narrowTurnConstraints(
				parsed.constraints,
				template.expanded && template.template ? templateTurnConstraints(template.template) : undefined,
			),
		);
		const readySkills = hub.skills(cwd);
		const inputs = sessionPromptInputs({
			resolution,
			thinkingGuidance: (model as { pancode?: { quirks?: { thinking?: { guidance?: string } } } }).pancode?.quirks
				?.thinking?.guidance,
			toolNames: resolveSessionTools(
				{ runtimeResolution: resolution },
				toolRegistry,
				undefined,
				undefined,
				constraints,
			).map((tool) => tool.name),
			toolRegistry,
			settings,
			autonomy,
			confinement: effectiveYoloConfinement(settings.safety),
			standingConstraints: constraints,
			readySkillCount: suggestableSkills(readySkills.ambientItems ?? readySkills.items).length,
			routeSources: undefined,
			declaredChecks: declaredCheckIds(cwd),
			terminal: false,
			headless: true,
			liveSteering: parsed.steerChannel !== undefined || parsed.attach === "pair",
			operatorInterviews: false,
			sandboxAvailability,
		});
		const memorySection = memory.enabled
			? createMemoryPromptReader({
					getDataDir: pancodeDataPath,
					relevanceGate: { demoted: () => readDemotedMemoryIds(pancodeStatePath()) },
					delivery: { mode: () => memory.surfaces.delivery, admit: () => true },
				})({
					turnId: null,
					sessionAuthority: "",
					cwd,
					connectionId: resolution.connection.id,
					runtimeId: resolution.runtime.id,
					modelId: resolution.wireModelId,
					taskText: request.text,
					activePaths: options.workingContextPaths,
				})
			: "";
		const compiled = await prompts.compileSessionPrompt({
			sessionId: "",
			sessionInputs: { ...inputs, ...(memorySection.length > 0 ? { memorySection } : {}) },
			autonomy,
			cwd,
			withParts: true,
		});
		return {
			units: promptUnits(compiled),
			bytes: Buffer.byteLength(compiled.systemPrompt, "utf8"),
			estimatedTokens: compiled.tokenEstimate,
			notIncluded:
				parsed.sessionId !== undefined || parsed.continueSession
					? [...NOT_INCLUDED, "the resumed session's record; it keeps the memory section it was started with"]
					: NOT_INCLUDED,
			...(parsed.showSystemPrompt === true ? { text: compiled.systemPrompt } : {}),
		};
	} finally {
		await loaded.stop();
	}
}
