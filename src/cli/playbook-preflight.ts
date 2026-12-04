// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../core/config.js";
import { readStrictLayeredSettings } from "../core/settings-layers.js";
import {
	loadPlaybook,
	type Playbook,
	type PlaybookCommandRegistry,
	type PlaybookStepScope,
	playbookCommandsFor,
	renderPlaybookPrompt,
} from "../domains/agents/index.js";
import { discoverAgentRecipes } from "../domains/agents/registry.js";
import type { AgentSpec } from "../domains/agents/spec.js";
import { isShadowAgent, normalizeAgentSpec, userOriginAudienceRefusal } from "../domains/agents/spec.js";
import type { ExecutionPlan } from "../domains/dispatch/execution-plan.js";
import { gateAuthorContractKind, requestRunRole, withAttemptRole } from "../domains/dispatch/execution-role.js";
import { compileFleetExecutionPlan } from "../domains/dispatch/fleet-plan.js";
import { loadSkills } from "../domains/hub/skills/loader.js";

interface PlaybookPreflightResult {
	playbook: Playbook;
	commands: PlaybookCommandRegistry | null;
	plan: ExecutionPlan;
	checks: ReadonlyArray<{ check: "parse" | "graph" | "commands" | "agents" | "plan"; summary: string }>;
}

/** Every agent a playbook dispatches, including both halves of every loop. */
export function playbookAgents(playbook: Playbook): Array<{ id: string; agent: string; scope: PlaybookStepScope }> {
	const agents: Array<{ id: string; agent: string; scope: PlaybookStepScope }> = [];
	for (const step of playbook.steps) {
		if (step.kind === "agent") {
			agents.push({ id: step.id, agent: step.agent, scope: step.scope });
		} else if (step.kind === "gate") {
			agents.push({ id: step.id, agent: step.agent, scope: "workspace" });
		} else if (step.kind === "plan") {
			agents.push({ id: step.id, agent: step.agent, scope: step.scope });
			for (const agent of step.roster) {
				agents.push({ id: `${step.id}.roster`, agent, scope: "readonly" });
			}
		} else if (step.kind === "loop") {
			if (step.check.kind === "agent") {
				agents.push({ id: `${step.id}.check`, agent: step.check.agent, scope: step.check.scope });
			}
			agents.push({ id: `${step.id}.repair`, agent: step.repair.agent, scope: step.repair.scope });
		}
	}
	return agents;
}

/**
 * The one preflight `playbook validate` and `fleet run` share: every step route names a known connection and profile, and
 * every agent is a known, non-shadow recipe. Returns the first diagnostic, or null. `agentSpec` answers undefined for
 * an unknown agent. `fleet run` adds the checks that need a booted session (scope, budget) after this one.
 */
export function playbookPreflightDiagnostic(
	playbook: Playbook,
	deps: {
		settings: Pick<Readonly<PancodeSettings>, "connections" | "fleet">;
		agentSpec: (id: string) => AgentSpec | null | undefined;
	},
): string | null {
	const connections = new Set(deps.settings.connections.map((connection) => connection.id));
	const profiles = new Set(Object.keys(deps.settings.fleet?.profiles ?? {}));
	// A step that names its own connection or profile does not use its agent's fleet.agentProfiles binding.
	const routed = new Set<string>();
	const checkRoute = (id: string, route: { connection?: string; profile?: string }): string | null => {
		if (route.connection !== undefined || route.profile !== undefined) routed.add(id);
		if (route.connection !== undefined && !connections.has(route.connection)) {
			return `unknown connection '${route.connection}' at step '${id}'`;
		}
		if (route.profile !== undefined && !profiles.has(route.profile)) {
			return `unknown profile '${route.profile}' at step '${id}'`;
		}
		return null;
	};
	for (const step of playbook.steps) {
		if (step.kind === "agent" || step.kind === "gate" || step.kind === "plan") {
			const error = checkRoute(step.id, step);
			if (error !== null) return error;
		}
		if (step.kind !== "loop") continue;
		if (step.check.kind === "agent") {
			const error = checkRoute(`${step.id}.check`, step.check);
			if (error !== null) return error;
		}
		const error = checkRoute(`${step.id}.repair`, step.repair);
		if (error !== null) return error;
	}
	for (const step of playbookAgents(playbook)) {
		const spec = deps.agentSpec(step.agent);
		if (spec === undefined) {
			return `unknown agent '${step.agent}' (step '${step.id}' must name a recipe from 'pancode agents')`;
		}
		if (spec !== null && isShadowAgent(spec)) {
			return `${userOriginAudienceRefusal(spec, null)} (step '${step.id}')`;
		}
		const bound = deps.settings.fleet?.agentProfiles?.[step.agent];
		if (bound !== undefined && !routed.has(step.id) && !profiles.has(bound)) {
			return `agent '${step.agent}' at step '${step.id}' is bound by fleet.agentProfiles to profile '${bound}', which fleet.profiles does not define`;
		}
	}
	return null;
}

export function resolvedFleetAgentAuthority(
	spec: AgentSpec | null,
	context: Parameters<Parameters<typeof compileFleetExecutionPlan>[0]["resolveAgent"]>[0],
	lookup: Parameters<typeof requestRunRole>[1],
	stepKind: "fleet" | "playbook",
) {
	if (spec === null || spec.capabilityClass === "orchestration" || spec.capabilityClass === "internal") {
		throw new Error(`${stepKind} step '${context.stepId}' has no automatable agent authority`);
	}
	const role = requestRunRole(
		{
			agentId: context.agentId,
			readOnly: context.scope === "readonly",
			...(context.gateRole !== undefined ? { gate: { role: context.gateRole } } : {}),
		},
		lookup,
	);
	return {
		requestedAuthority: spec.capabilityClass,
		approvedAuthority: spec.capabilityClass,
		resultContract: spec.resultContract,
		expectedResultContract:
			context.planRole === true
				? "delegation-plan"
				: context.gateAuthorRole === true
					? gateAuthorContractKind(role)
					: context.gateRole === "reviewer"
						? "review-verdict"
						: spec.resultContract.kind,
		executionRole: withAttemptRole(role, context.attempt),
	};
}

export function inspectPlaybook(name: string, vars?: Readonly<Record<string, string>>): PlaybookPreflightResult {
	const cwd = process.cwd();
	const playbook = loadPlaybook(cwd, name);
	const commands = playbookCommandsFor(cwd, playbook);
	const prompt = vars === undefined ? playbook.body : renderPlaybookPrompt(playbook.body, vars);
	const specs = discoverAgentRecipes(loadSkills, cwd).map(normalizeAgentSpec);
	const byId = new Map(specs.map((spec) => [spec.id, spec]));
	const resolved = new Set<string>();
	// The same effective stack fleet run boots with, so a connection or profile a
	// trusted project layer declares validates here exactly as it runs there.
	const settings = readStrictLayeredSettings(cwd).settings;
	const diagnostic = playbookPreflightDiagnostic(playbook, { settings, agentSpec: (id) => byId.get(id) });
	if (diagnostic !== null) throw new Error(`preflight failed: ${diagnostic}`);
	const plan = compileFleetExecutionPlan({
		commands,
		...(vars ? { vars } : {}),
		playbook,
		task: prompt,
		resolveAgent(context) {
			const spec = byId.get(context.agentId);
			if (spec === undefined) {
				throw new Error(
					`unknown agent '${context.agentId}' (step '${context.stepId}' must name a recipe from 'pancode agents')`,
				);
			}
			if (isShadowAgent(spec)) {
				throw new Error(`${userOriginAudienceRefusal(spec, null)} (step '${context.stepId}')`);
			}
			const authority = resolvedFleetAgentAuthority(spec, context, (id) => byId.get(id) ?? null, "playbook");
			resolved.add(spec.id);
			return authority;
		},
	});
	return {
		playbook,
		commands,
		plan,
		checks: [
			{
				check: "parse",
				summary: `parsed playbook, ${playbook.bounded ? "write boundaries declared" : "no write boundaries"}`,
			},
			{ check: "graph", summary: `validated ${playbook.steps.length} declared steps` },
			{ check: "commands", summary: `validated ${plan.steps.filter((step) => step.kind === "code").length} code steps` },
			{ check: "agents", summary: `resolved ${resolved.size} agents` },
			{ check: "plan", summary: `compiled ${plan.steps.length} plan steps with hash ${plan.hash}` },
		],
	};
}
