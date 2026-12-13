// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

export { foreignAgentDirs, INTEROP_AGENT_KINDS, interopAgentKind } from "../../core/interop-agents.js";
export type { InteropAdoptionPlan } from "./adopt.js";
export {
	ADOPTION_KINDS,
	adoptionSuccess,
	adoptionTarget,
	applyInteropAdoption,
	isAdoptableKind,
	planInteropAdoption,
	publicMcpServer,
	renderInteropAdoptionPlan,
	requiresSeparateReview,
} from "./adopt.js";
export {
	acceptInteropAgents,
	declineInteropAgents,
	delegationEntryForKind,
	INHERITED_PROJECT_CONTEXT,
	interopProposals,
	interopUnofferedReasons,
	renderProposalEntry,
} from "./consent.js";
export type { InteropContract } from "./contract.js";
export { detectInteropAgents, resolveOnPath } from "./detect.js";
export type { HubImportApplyResult, HubImportPlan } from "./import.js";
export {
	applyHubImport,
	hubImportPlanSummary,
	planHubImport,
	releaseHubImport,
	renderHubImportPlan,
} from "./import.js";
export { discoverInteropInventory } from "./inventory.js";
export { peerModeCapabilities } from "./peer-modes.js";
export { interopContext, planInteropReview } from "./review.js";
export type { InteropAgentId, InteropProposal, InteropReport } from "./types.js";
