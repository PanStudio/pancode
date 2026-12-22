// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { FleetCollectivesResponse } from "./collectives.js";
import { Id } from "./common.js";
import {
	Contest,
	ContestLimits,
	ContestList,
	ContestStandings,
	ContestStart,
	ContestVote,
	ContestWork,
	contestParams,
	contestWorkParams,
} from "./contests.js";
import { EvidenceDetail, EvidencePage } from "./evidence.js";
import {
	Councils,
	DispatchRun,
	DispatchRuns,
	FleetGates,
	FleetPageQuery,
	FleetRootDetail,
	FleetRoots,
	FleetRunRecord,
} from "./fleet.js";
import { Accepted } from "./operations.js";
import { defineRoute, get, operationParams, post } from "./route-schema.js";
import { routes as runtimeRoutes } from "./runtime-routes.js";

/** Contests, run evidence and the fleet's runs, dispatches, councils and gates. */
export const fleetRoutes = {
	evidenceList: defineRoute({
		...get,
		query: FleetPageQuery,
		response: EvidencePage,
		summary: "Paginated finished runs with their sealed assessments and trust verdicts",
		...runtimeRoutes.evidenceList,
	}),
	evidenceDetail: defineRoute({
		...get,
		params: operationParams,
		response: EvidenceDetail,
		summary: "A run's sealed findings, canonical trust, admitted provenance and gate verdicts",
		...runtimeRoutes.evidenceDetail,
	}),
	runRecordVerify: defineRoute({
		...post,
		params: Type.Object({ id: Id, runId: Id }, { additionalProperties: false }),
		response: Accepted,
		summary: "Recheck record integrity against its run through PanCode",
		...runtimeRoutes.runRecordVerify,
	}),
	contestList: defineRoute({
		...get,
		params: operationParams,
		response: ContestList,
		summary: "This repository's arenas and climbs, newest first",
		...runtimeRoutes.contestList,
	}),
	contestStandings: defineRoute({
		...get,
		params: operationParams,
		response: ContestStandings,
		summary: "The coders of this repository's arenas by the rounds they won",
		...runtimeRoutes.contestStandings,
	}),
	contest: defineRoute({
		...get,
		params: contestParams,
		response: Contest,
		summary: "One arena or climb with its rounds; a round names its coders' models only after its vote",
		...runtimeRoutes.contest,
	}),
	contestWork: defineRoute({
		...get,
		params: contestWorkParams,
		response: ContestWork,
		summary: "What one coder of a finished round answered and changed",
		...runtimeRoutes.contestWork,
	}),
	contestStart: defineRoute({
		...post,
		params: operationParams,
		body: ContestStart,
		response: Accepted,
		summary: "Start an arena or a climb as an operation that lasts until it ends; canceling the operation stops it",
		...runtimeRoutes.contestStart,
	}),
	contestResume: defineRoute({
		...post,
		params: contestParams,
		body: ContestLimits,
		response: Accepted,
		summary: "Go on with a contest that stopped early, as contestStart runs it",
		...runtimeRoutes.contestResume,
	}),
	contestVote: defineRoute({
		...post,
		params: contestParams,
		body: ContestVote,
		response: Contest,
		status: 200,
		summary: "Vote on an arena round before knowing who built what",
		...runtimeRoutes.contestVote,
	}),
	fleetRoots: defineRoute({
		...get,
		response: FleetRoots,
		summary: "Paginated durable fleet roots",
		query: FleetPageQuery,
		...runtimeRoutes.fleetRoots,
	}),
	fleetRoot: defineRoute({
		...get,
		response: FleetRootDetail,
		summary: "Fleet plan results, record and related topology",
		params: operationParams,
		...runtimeRoutes.fleetRoot,
	}),
	dispatchRuns: defineRoute({
		...get,
		response: DispatchRuns,
		summary: "Paginated durable dispatch runs",
		query: FleetPageQuery,
		...runtimeRoutes.dispatchRuns,
	}),
	dispatchRun: defineRoute({
		...get,
		response: DispatchRun,
		summary: "One durable dispatch run",
		params: operationParams,
		...runtimeRoutes.dispatchRun,
	}),
	fleetRunRecord: defineRoute({
		...get,
		query: Type.Object({ include: Type.Optional(Type.Literal("full")) }, { additionalProperties: false }),
		response: FleetRunRecord,
		summary: "Run record evidence by run identifier, checked against its seal; the saved document on request",
		params: operationParams,
		...runtimeRoutes.fleetRunRecord,
	}),
	fleetCouncils: defineRoute({
		...get,
		response: Councils,
		summary: "Canonical bounded council topology",
		...runtimeRoutes.fleetCouncils,
	}),
	fleetGates: defineRoute({
		...get,
		response: FleetGates,
		summary: "Canonical verified gate decision topology",
		...runtimeRoutes.fleetGates,
	}),
	fleetCollectives: defineRoute({
		...get,
		response: FleetCollectivesResponse,
		summary: "Read-only operator snapshots of durable collectives across recorded ledgers",
		...runtimeRoutes.fleetCollectives,
	}),
};
