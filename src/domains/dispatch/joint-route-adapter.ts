// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Stateful evidence adapter for the pure joint route resolver. */

import type { DispatchRequest } from "./contract.js";
import type {
	JointAgentDimension,
	JointConnectionDimension,
	JointHostDimension,
	JointRouteResolverInput,
} from "./joint-route-resolver.js";
import { emptyJointHardFilterVerdicts } from "./joint-route-resolver.js";
import { routeBoundaryRejections } from "./route-candidates.js";
import type { RouteCandidate } from "./route-decision.js";
import type { RouteReadinessEvidenceWindow } from "./route-observer.js";

export function adaptJointRouteInput(input: {
	mode: JointRouteResolverInput["mode"];
	request: DispatchRequest;
	exact: boolean;
	executedRoute: RouteCandidate;
	agents: JointRouteResolverInput["agents"];
	agentSelection: JointRouteResolverInput["agentSelection"];
	connections: ReadonlyArray<JointConnectionDimension>;
	hosts: ReadonlyArray<JointHostDimension>;
	intent: JointRouteResolverInput["intent"];
	independenceSubject: JointRouteResolverInput["independenceSubject"];
	settingsFingerprint: string;
	readiness: RouteReadinessEvidenceWindow;
	cooldown(connection: JointConnectionDimension): string | null;
	facts(
		connection: JointConnectionDimension,
		host: JointHostDimension,
	): {
		ok: boolean;
		reason?: string;
		unknowns: ReadonlyArray<string>;
	};
	preview(
		agent: JointAgentDimension,
		connection: JointConnectionDimension,
		host: JointHostDimension,
	): {
		candidate: RouteCandidate;
		capabilities: string[];
		costUpperBoundUsd: number | null;
	};
	envelopeRejection(candidate: RouteCandidate): string | null;
}): JointRouteResolverInput {
	return {
		mode: input.mode,
		agents: input.agents,
		agentSelection: input.agentSelection,
		executedRoute: input.executedRoute,
		connections: input.connections,
		hosts: input.hosts,
		intent: input.intent,
		independenceSubject: input.independenceSubject,
		project(agent, connection, host) {
			const hardFilters = emptyJointHardFilterVerdicts();
			Object.assign(
				hardFilters,
				routeBoundaryRejections(
					input.request,
					{
						agentId: agent.agentId,
						connectionId: connection.connectionId,
						modelId: connection.modelId,
						hostId: host.hostId,
					},
					input.exact,
				),
			);
			const cooldown = input.cooldown(connection);
			if (cooldown !== null) hardFilters.cooldown = cooldown;
			const facts = input.facts(connection, host);
			if (!facts.ok) hardFilters["endpoint-reachability"] = facts.reason ?? "route facts unavailable";
			let candidate: RouteCandidate = {
				...input.executedRoute,
				agentId: agent.agentId,
				specFingerprint: agent.specFingerprint,
				executionRole: agent.executionRole,
				connectionId: connection.connectionId,
				modelId: connection.modelId,
				runtimeId: connection.runtimeId,
				hostId: host.hostId,
				endpointIdentityHash: connection.endpointIdentityHash,
				settingsFingerprint: input.settingsFingerprint,
			};
			let capabilities: string[] = [];
			let costUpperBoundUsd: number | null = null;
			try {
				const projected = input.preview(agent, connection, host);
				candidate = projected.candidate;
				capabilities = projected.capabilities;
				costUpperBoundUsd = projected.costUpperBoundUsd;
				if (
					input.intent.maxCostUsd !== null &&
					projected.costUpperBoundUsd !== null &&
					projected.costUpperBoundUsd > input.intent.maxCostUsd
				) {
					hardFilters.budget = "route cost upper bound exceeds the request ceiling";
				}
			} catch (error) {
				hardFilters.authority = error instanceof Error ? error.message : String(error);
			}
			hardFilters["approved-envelope"] = input.envelopeRejection(candidate);
			const evidence = input.readiness.forRoute(candidate, {
				costUpperBoundUsd,
				factsFresh: facts.ok && facts.unknowns.length === 0,
			});
			return {
				candidate,
				hardFilters,
				observations: evidence.observations,
				capabilities,
				readiness: evidence.readiness,
			};
		},
	};
}
