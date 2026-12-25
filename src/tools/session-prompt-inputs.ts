// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What the system prompt is compiled from: the route, its attached tools, the registry's capabilities and the settings.
 * The live session and `pancode run --dry-run` both read it here, so the plan shows the prompt the run sends (#115).
 */

import { BUILTIN_TOOLS } from "../core/builtin-tools.js";
import { type PancodeSettings, semanticUsable } from "../core/config.js";
import { mainSessionShellSandboxed } from "../core/sandbox/main-session.js";
import type { SandboxAvailability } from "../core/sandbox/types.js";
import { isBuiltinToolName, isHarnessExtensionToolName, ToolNames } from "../core/tool-names.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { SessionPromptInputs } from "../domains/prompts/compiler.js";
import type { ResolvedRuntimeConnection } from "../domains/providers/index.js";
import type { AutonomyLevel, YoloConfinement } from "../lib/autonomy/autonomy.js";
import { capabilityArgumentShape, capabilityStarterArgs } from "./gateway/guidance.js";
import type { ToolRegistry } from "./registry/contract.js";

function collectBuiltinPromptCapabilities(toolRegistry: ToolRegistry | undefined) {
	const builtinTools =
		toolRegistry
			?.listAll()
			.filter(
				(spec) => isBuiltinToolName(spec.name) && spec.metadata?.startupPrompt !== false && spec.available?.() !== false,
			) ?? [];
	const toolDiscoveryHints = builtinTools
		.flatMap((spec) => {
			const hint = spec.metadata?.discoveryHint;
			if (!hint) return [];
			const starterArgs = capabilityStarterArgs(spec);
			return [{ tool: spec.name, hint, ...(starterArgs ? { starterArgs } : {}) }];
		})
		.sort((a, b) => a.tool.localeCompare(b.tool));
	// Every builtin's registry objective, grouped by plane in the pinned map.
	// The compiler filters it to what this surface reaches.
	const capabilityMap = builtinTools.flatMap((spec) => {
		const plane = isBuiltinToolName(spec.name) ? BUILTIN_TOOLS[spec.name].plane : undefined;
		return plane === undefined
			? []
			: [
					{
						tool: spec.name,
						objective: spec.metadata?.objective ?? "",
						plane,
						argumentShape: capabilityArgumentShape(spec, 1),
					},
				];
	});
	return {
		coordinatorCapabilities: builtinTools.map((spec) => spec.name).sort(),
		toolDiscoveryHints,
		capabilityMap,
	};
}

interface SessionPromptFacts {
	resolution: ResolvedRuntimeConnection;
	/** The route's model notes on its thinking dial. */
	thinkingGuidance: string | undefined;
	/** Names of the tool schemas attached to the request. */
	toolNames: string[];
	toolRegistry: ToolRegistry | undefined;
	settings: Readonly<PancodeSettings>;
	autonomy: AutonomyLevel;
	confinement: YoloConfinement;
	/** The session's standing tool ceiling; one turn's scope rides that turn's reminder instead (#423). */
	standingConstraints: TurnConstraints | undefined;
	readySkillCount: number | undefined;
	routeSources: Readonly<Record<string, string>> | undefined;
	declaredChecks: string[];
	terminal: boolean;
	headless: boolean;
	liveSteering: boolean;
	operatorInterviews: boolean;
	sandboxAvailability: (() => SandboxAvailability) | undefined;
}

/** Every compile input but the memory section, which its caller freezes per session. */
export function sessionPromptInputs(facts: SessionPromptFacts): SessionPromptInputs {
	const { resolution, settings, toolNames, toolRegistry, thinkingGuidance } = facts;
	const { coordinatorCapabilities, toolDiscoveryHints, capabilityMap } = collectBuiltinPromptCapabilities(toolRegistry);
	// An attached schema in the extension namespace is there only because its manifest promotes it (B2).
	const promotedTools = toolNames.filter((name) => isHarnessExtensionToolName(name));
	const window = resolution.contextWindowDetails.effectiveContextWindow;
	return {
		...(facts.standingConstraints ? { turnConstraints: facts.standingConstraints } : {}),
		...(facts.readySkillCount !== undefined ? { readySkillCount: facts.readySkillCount } : {}),
		...(facts.terminal ? { terminal: true } : {}),
		provider: resolution.connection.id,
		// Only the Copilot runtime is carried, so every other session keeps its prompt key.
		...(resolution.runtime.id === "copilot-sdk" ? { runtime: resolution.runtime.id } : {}),
		model: resolution.wireModelId,
		...(facts.routeSources ? { routeSources: facts.routeSources } : {}),
		contextWindow: typeof window === "number" && window > 0 ? window : null,
		providerSupportsTools: resolution.capabilityDecisions.tools === true,
		semanticSearchAvailable: semanticUsable(settings),
		toolNames,
		...(promotedTools.length > 0 ? { promotedTools } : {}),
		// Builtin presence gates prompt guidance. Learning an MCP schema
		// mid-turn changes discovery results, not the immutable prefix.
		coordinatorCapabilities,
		...(toolDiscoveryHints.length > 0 ? { toolDiscoveryHints } : {}),
		...(capabilityMap.length > 0 ? { capabilityMap } : {}),
		...(facts.declaredChecks.length > 0 ? { declaredChecks: facts.declaredChecks } : {}),
		...(settings.prompts?.profile === "v2" ? { promptProfile: "v2" as const } : {}),
		...(settings.chat.replyLanguage ? { replyLanguage: settings.chat.replyLanguage } : {}),
		...(thinkingGuidance ? { thinkingGuidance } : {}),
		...(toolRegistry?.get(ToolNames.ConfigurePancode) ? { canConfigurePancode: true } : {}),
		...(facts.headless ? { headless: true } : {}),
		// Only the opt-out is carried, so a contained session keeps its prompt key.
		...(facts.confinement === "unconfined" ? { yoloConfinement: "unconfined" as const } : {}),
		...(facts.liveSteering ? {} : { liveSteering: false }),
		...(facts.operatorInterviews ? { operatorInterviews: true } : {}),
		// Only the sandboxed case is carried, so a host without a backend keeps its prompt key.
		...(facts.sandboxAvailability &&
		mainSessionShellSandboxed(facts.autonomy, facts.confinement, settings.safety.sandbox, facts.sandboxAvailability())
			? { sandbox: true }
			: {}),
	};
}
