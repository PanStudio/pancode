// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Minimal DomainContext stub for dispatch-bundle contract tests: one healthy
 * openai-compat target, the production builtin agent recipes, a permissive safety
 * contract, and an under-budget scheduling gate. Callers override individual
 * contracts by wrapping getContract.
 */

import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { DomainContext } from "../../src/core/domain-loader.js";
import { resolvePackageRoot } from "../../src/core/package-root.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { type ToolName, ToolNames } from "../../src/core/tool-names.js";
import type { AgentsContract } from "../../src/domains/agents/contract.js";
import type { AgentRecipe } from "../../src/domains/agents/recipe.js";
import { loadRecipesFromDir } from "../../src/domains/agents/registry.js";
import { type AgentSpec, normalizeAgentSpec } from "../../src/domains/agents/spec.js";
import type { ConfigContract } from "../../src/domains/config/contract.js";
import { loadSkills } from "../../src/domains/hub/skills/loader.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/module.js";
import type { ConnectionStatus, ProvidersContract, RuntimeDescriptor } from "../../src/domains/providers/index.js";
import { EMPTY_CAPABILITIES } from "../../src/domains/providers/index.js";
import type { ConnectionDescriptor } from "../../src/domains/providers/types/connection-descriptor.js";
import type { SafetyContract } from "../../src/domains/safety/contract.js";
import { isSubset, READONLY_SCOPE, WORKSPACE_SCOPE } from "../../src/domains/safety/scope.js";
import type { SchedulingContract } from "../../src/domains/scheduling/contract.js";

export interface DispatchStubOptions {
	settings?: typeof DEFAULT_SETTINGS;
	scheduling?: Partial<SchedulingContract>;
	runtime?: RuntimeDescriptor;
	/** Deliberately constrains only the coder's tools, capability, requirements, and now-unreachable bound skills. */
	agentTools?: ReadonlyArray<ToolName>;
	/** With agentTools, deliberately removes the coder's exact budget so opaque-runtime policy tests reach telemetry. */
	useRuntimeDefaultAgentBudget?: boolean;
}

interface CachedBuiltins {
	readonly recipes: ReadonlyArray<AgentRecipe>;
	readonly specs: ReadonlyArray<AgentSpec>;
	readonly recipesById: ReadonlyMap<string, AgentRecipe>;
	readonly specsById: ReadonlyMap<string, AgentSpec>;
}

const builtinRecipesCache = new Map<string, CachedBuiltins>();

function loadCachedBuiltins(dir: string, cwd: string): CachedBuiltins {
	const key = `${dir}\0${cwd}`;
	const cached = builtinRecipesCache.get(key);
	if (cached !== undefined) return cached;
	const recipes = loadRecipesFromDir(loadSkills, { dir, source: "builtin", cwd });
	const specs = recipes.map(normalizeAgentSpec);
	const entry: CachedBuiltins = {
		recipes,
		specs,
		recipesById: new Map(recipes.map((recipe) => [recipe.id, recipe])),
		specsById: new Map(specs.map((spec) => [spec.id, spec])),
	};
	builtinRecipesCache.set(key, entry);
	return entry;
}

export function dispatchStubContext(options: DispatchStubOptions = {}): DomainContext {
	const settings = options.settings ?? structuredClone(DEFAULT_SETTINGS);
	const connection: ConnectionDescriptor = settings.connections[0] ?? {
		id: "default",
		runtime: "openai",
		defaultModel: "gpt-4o",
	};
	if (settings.connections.length === 0) {
		settings.connections = [connection];
		settings.routes.agents = `${connection.id}/${connection.defaultModel ?? "gpt-4o"}`;
	}
	const runtime: RuntimeDescriptor = options.runtime ?? {
		id: connection.runtime,
		displayName: "OpenAI",
		kind: "http",
		apiFamily: "openai-completions",
		auth: "api-key",
		defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true },
		synthesizeModel: () => ({ id: connection.defaultModel, provider: connection.runtime }) as never,
	};
	const statuses: ConnectionStatus[] = settings.connections.map((configuredConnection) => ({
		connection: configuredConnection,
		runtime,
		available: true,
		reason: "test",
		health: { status: "healthy", lastCheckAt: null, lastError: null, latencyMs: null },
		capabilities: { ...runtime.defaultCapabilities },
		probeCapabilities: null,
		probeModelCapabilities: null,
		discoveredModels: [],
		discoveredModelsSource: "none",
	}));
	const fallbackStatus = statuses[0];
	if (!fallbackStatus) throw new Error("dispatch stub requires at least one target status");
	const providers = {
		list: () => statuses,
		catalogRevision: () => 0,
		getConnection: (id: string) => settings.connections.find((entry) => entry.id === id) ?? null,
		getRuntime: (id: string) => (id === runtime.id ? runtime : null),
		probeAllLive: async () => {},
		probeConnection: async (id: string) => statuses.find((entry) => entry.connection.id === id) ?? fallbackStatus,
		auth: {
			statusForConnection: () => ({
				providerId: runtime.id,
				available: true,
				credentialType: null,
				source: "none",
				detail: null,
			}),
			resolveForConnection: async () => ({
				providerId: runtime.id,
				available: true,
				credentialType: null,
				source: "none",
				detail: null,
			}),
			getStored: () => null,
			listStored: () => [],
			setApiKey: () => {},
			remove: () => {},
			login: async () => {},
			logout: () => {},
			damageReason: () => null,
			getOAuthProviders: () => [],
			setRuntimeOverrideForConnection: () => {},
		},
		getDetectedReasoning: () => null,
		probeReasoningForModel: async () => null,
		knowledgeBase: null,
	} satisfies ProvidersContract;
	const config: ConfigContract = { get: () => settings, onChange: () => () => {} };
	const safety: SafetyContract = {
		classify: () => ({ actionClass: "read", reasons: [] }),
		evaluate: () => ({ kind: "allow", classification: { actionClass: "read", reasons: [] } }),
		observeLoop: () => ({ looping: false, key: "test", count: 0 }),
		scopes: { readonly: READONLY_SCOPE, workspace: WORKSPACE_SCOPE },
		isSubset,
		decisions: {},
	};
	const builtinsDir = join(resolvePackageRoot(), "src", "domains", "agents", "builtins");
	const builtins = loadCachedBuiltins(builtinsDir, process.cwd());
	const agentToolsOverride = options.agentTools;
	let agents: AgentsContract;
	if (agentToolsOverride === undefined) {
		agents = {
			revision: () => 1,
			list: () => builtins.recipes,
			get: (id) => builtins.recipesById.get(id) ?? null,
			listSpecs: () => builtins.specs,
			getSpec: (id) => builtins.specsById.get(id) ?? null,
		};
	} else {
		const recipes: ReadonlyArray<AgentRecipe> = builtins.recipes.map((recipe) => {
			if (recipe.id !== "coder") return recipe;
			// Some dispatch policy tests need a deliberately constrained coder.
			// Every field outside this option's documented seams still comes from
			// the shipped recipe.
			const agentTools = [...agentToolsOverride];
			const capabilityClass = agentTools.some((tool) => tool === ToolNames.Write || tool === ToolNames.Edit)
				? "workspace-edit"
				: "read-only";
			return {
				...recipe,
				tools: agentTools,
				toolRequirements: { required: agentTools, optional: [] },
				capabilityClass,
				// A constrained surface without context cannot load the coder's bound
				// skills. Keep this test-only override internally policy-consistent.
				...(agentTools.includes(ToolNames.Context) ? {} : { skills: [], boundSkillPaths: [] }),
				...(options.useRuntimeDefaultAgentBudget ? { budget: null as unknown as AgentRecipe["budget"] } : {}),
			};
		});
		const specs = recipes.map(normalizeAgentSpec);
		agents = {
			revision: () => 1,
			list: () => recipes,
			get: (id) => recipes.find((recipe) => recipe.id === id) ?? null,
			listSpecs: () => specs,
			getSpec: (id) => specs.find((spec) => spec.id === id) ?? null,
		};
	}
	const middleware = createMiddlewareBundle().contract;
	const scheduling: SchedulingContract = {
		ceilingUsd: () => 5,
		preflight: () => ({ verdict: "under", currentUsd: 0, ceilingUsd: 5 }),
		maxWorkers: () => 4,
		...options.scheduling,
	};
	const bus = createTelemetryHub();
	const getContract = ((name: string) => {
		if (name === "config") return config;
		if (name === "safety") return safety;
		if (name === "agents") return agents;
		if (name === "providers") return providers;
		if (name === "middleware") return middleware;
		if (name === "scheduling") return scheduling;
		return undefined;
	}) as DomainContext["getContract"];
	return { bus, getContract };
}
