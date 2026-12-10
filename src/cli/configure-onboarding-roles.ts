// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import chalk from "chalk";
import { readSettings } from "../core/config.js";
import type { RouteSetsRaw } from "../core/route-layers.js";
import { isRecord } from "../core/type-guards.js";
import { runtimeComponentForRuntime } from "../domains/install/components.js";
import { inspectRuntimeComponent } from "../domains/install/index.js";
import { connectionRequiresAuth, openAuthStorage, resolveAuthConnection } from "../domains/providers/auth/index.js";
import { isOrchestratorEligibleRuntime, readConnectionModelSnapshot } from "../domains/providers/index.js";
import type {
	PanCodeRoleDefinition,
	PanCodeRoleId,
	SettingsLeafChange,
	SubscriptionConnectionInput,
	SubscriptionRoleMap,
	SubscriptionVendor,
} from "../domains/providers/model-role-map.js";
import {
	buildRoleMapSettingsDiff,
	classifyModelId,
	PANCODE_ROLE_DEFINITIONS,
	resolveSubscriptionRoleMap,
	servesFleetWorkersOnly,
	subscriptionVendorForRuntime,
} from "../domains/providers/model-role-map.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import type { RuntimeDescriptor } from "../domains/providers/types/runtime-descriptor.js";
import { createConfigurePancodeTool } from "../tools/configure-pancode.js";
import type { Answers, Wizard } from "./configure-onboarding-state.js";

const ROLE_LABELS: Readonly<Record<PanCodeRoleId, string>> = {
	"panos-chat": "Panos main chat",
	"critical-verdicts": "Critical verdicts (oracle, debugger)",
	"harness-mechanics": "Shadow, bootstrap, and harness",
	memory: "Proactive memory",
	"portable-compaction": "Portable compaction",
	workers: "Verifiers, testers, and workers",
	architect: "Architect",
};

const PROPOSAL_ID_PATTERN = /proposalId="([^"]+)"/u;

function defaultTierForVendor(vendor: SubscriptionVendor): string {
	return vendor === "codex" ? "plus" : "pro";
}

function hasClassifiableModels(models: ReadonlyArray<string> | undefined, vendor: SubscriptionVendor): boolean {
	return Boolean(models?.some((id) => classifyModelId(id, vendor) !== null));
}

function primaryRoleInput(
	answers: Answers,
	descriptor: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
	vendor: SubscriptionVendor,
): SubscriptionConnectionInput {
	const base: SubscriptionConnectionInput = {
		connectionId: descriptor.id,
		vendor,
		runtimeId: runtime.id,
		chatEligible: isOrchestratorEligibleRuntime(runtime),
	};
	if (answers.chooseModel === true && answers.model) {
		const pickedFamily = classifyModelId(answers.model, vendor)?.family;
		if (pickedFamily !== undefined) base.preferredFamily = pickedFamily;
	}
	const inventory = answers.inventory;
	const liveInventory =
		inventory !== undefined &&
		(inventory.source === "probe" || inventory.source === "cache") &&
		inventory.models.length > 0;
	if (vendor === "copilot") {
		if (liveInventory) return { ...base, reportedModels: inventory.models };
		const snapshot = readConnectionModelSnapshot(descriptor)?.models;
		if (snapshot && snapshot.length > 0) return { ...base, reportedModels: snapshot };
		return { ...base, tier: defaultTierForVendor(vendor) };
	}
	if (liveInventory && hasClassifiableModels(inventory.models, vendor)) {
		return { ...base, reportedModels: inventory.models };
	}
	if (answers.detectedTier !== undefined) {
		return { ...base, tier: answers.detectedTier };
	}
	const snapshot = readConnectionModelSnapshot(descriptor)?.models;
	if (snapshot && hasClassifiableModels(snapshot, vendor)) {
		return { ...base, reportedModels: snapshot };
	}
	return { ...base, tier: defaultTierForVendor(vendor) };
}

function connectedOtherSubscriptions(
	primaryId: string,
	inspectComponent: typeof inspectRuntimeComponent = inspectRuntimeComponent,
): SubscriptionConnectionInput[] {
	const saved = readSettings();
	const registry = getRuntimeRegistry();
	const auth = openAuthStorage();
	const others: SubscriptionConnectionInput[] = [];
	for (const connection of saved.connections) {
		if (connection.id === primaryId) continue;
		const vendor = subscriptionVendorForRuntime(connection.runtime);
		if (vendor === null) continue;
		const runtime = registry.get(connection.runtime);
		if (!runtime) continue;
		const component = runtimeComponentForRuntime(connection.runtime);
		if (component !== null && inspectComponent(component).state !== "installed") continue;
		if (
			connectionRequiresAuth(connection, runtime) &&
			!auth.statusForConnection(resolveAuthConnection(connection, runtime), { includeFallback: false }).available
		) {
			continue;
		}
		const snapshot = readConnectionModelSnapshot(connection)?.models ?? connection.wireModels;
		const useReported =
			vendor === "copilot"
				? Boolean(snapshot && snapshot.length > 0)
				: Boolean(snapshot && hasClassifiableModels(snapshot, vendor));
		others.push({
			connectionId: connection.id,
			vendor,
			runtimeId: connection.runtime,
			chatEligible: isOrchestratorEligibleRuntime(runtime),
			...(useReported && snapshot ? { reportedModels: snapshot } : { tier: defaultTierForVendor(vendor) }),
		});
	}
	return others;
}

/** A route onboarding does not write: Antigravity serves only part of its role's agents, which the operator pins. */
function boundAgentsNote(vendor: SubscriptionVendor): string {
	return servesFleetWorkersOnly(vendor) ? " (not written: workspace-edit agents only; pin them with agents)" : "";
}

function formatRoleLine(plan: SubscriptionRoleMap, role: PanCodeRoleDefinition): string {
	const label = ROLE_LABELS[role.id];
	const entry = plan.roles[role.id];
	switch (entry.resolution) {
		case "exact":
			return `${label}: ${entry.assigned.connectionId}/${entry.assigned.modelId}${boundAgentsNote(entry.assigned.vendor)}`;
		case "same-family-fallback":
			return `${label}: ${entry.assigned.connectionId}/${entry.assigned.modelId}${boundAgentsNote(entry.assigned.vendor)} (same-family fallback from ${entry.desiredClass})`;
		case "cross-subscription-proposal":
			return `${label}: proposed ${entry.proposal.connectionId}/${entry.proposal.modelId}${boundAgentsNote(entry.proposal.vendor)} (${entry.proposal.vendor}, optional)`;
		case "unassigned":
			return entry.sameSeatAlternative
				? `${label}: unassigned (other family available: ${entry.sameSeatAlternative.modelId})`
				: `${label}: unassigned`;
	}
}

function formatDiffLine(change: SettingsLeafChange): string {
	if (change.path === "routeSets" && isRecord(change.after)) {
		const sets = change.after as RouteSetsRaw;
		const summary = Object.entries(sets)
			.map(([name, body]) => {
				const entries = Object.entries(body).map(([role, target]) => `${role} ${String(target)}`);
				return `route set ${name}: ${entries.join(", ")}`;
			})
			.join("; ");
		if (summary) return summary;
	}
	return change.preview;
}

type RoleMapAction = "apply" | "apply-proposals" | "skip";

async function previewRoleBatch(
	tool: ReturnType<typeof createConfigurePancodeTool>,
	wizard: Wizard,
	changes: ReadonlyArray<SettingsLeafChange>,
): Promise<string | null | undefined> {
	const preview = await tool.run({
		action: "preview",
		changes: changes.map((change) => ({ path: change.path, value: change.value })),
	});
	if (preview.kind !== "ok") {
		wizard.presenter.warn(`Could not preview model role assignments: ${preview.message}`);
		return undefined;
	}
	return PROPOSAL_ID_PATTERN.exec(preview.output)?.[1] ?? null;
}

/**
 * Resolve model role assignments for a newly chosen subscription connection, preview the batch
 * diff through `configure_pancode`, and apply all changes atomically on one approval. Same-family
 * fallback runs first on the primary seat; cross-subscription suggestions stay optional proposals.
 */
export async function offerRoleMapAssignment(
	wizard: Wizard,
	answers: Answers,
	descriptor: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
	options: { inspectComponent?: typeof inspectRuntimeComponent } = {},
): Promise<void> {
	const vendor = subscriptionVendorForRuntime(runtime.id);
	if (vendor === null) return;

	const primary = primaryRoleInput(answers, descriptor, runtime, vendor);
	const otherConnections = connectedOtherSubscriptions(descriptor.id, options.inspectComponent);
	const plan = resolveSubscriptionRoleMap({
		primary,
		...(otherConnections.length > 0 ? { otherConnections } : {}),
	});
	const diff = buildRoleMapSettingsDiff(plan, readSettings());
	if (diff.changes.length === 0 && diff.proposals.length === 0) return;

	const tool = createConfigurePancodeTool({ interactive: true, getAutonomy: () => "default" });
	let primaryProposalId: string | null = null;
	if (diff.changes.length > 0) {
		const previewed = await previewRoleBatch(tool, wizard, diff.changes);
		if (previewed === undefined) return;
		primaryProposalId = previewed;
	}
	if (primaryProposalId === null && diff.proposals.length === 0) return;

	const roleLines = PANCODE_ROLE_DEFINITIONS.map((role) => formatRoleLine(plan, role));
	const allDiffLines = [
		...diff.changes.map(formatDiffLine),
		...diff.proposals.flatMap((entry) => entry.changes).map((change) => `[proposed] ${formatDiffLine(change)}`),
	];
	const diffLines = allDiffLines.slice(0, 12);
	if (allDiffLines.length > 12) diffLines.push(`... ${allDiffLines.length - 12} more changes`);
	const proposalCount = diff.proposals.length;
	const choices: Array<{ value: RoleMapAction; label: string; hint?: string }> = [];
	if (primaryProposalId !== null) {
		choices.push({
			value: "apply",
			label: "Apply role assignments",
			hint: `${diff.changes.length} settings changes applied in one batch`,
		});
	}
	if (proposalCount > 0) {
		const proposedRoles = diff.proposals.map((entry) => entry.role).join(", ");
		choices.push({
			value: "apply-proposals",
			label:
				primaryProposalId !== null ? "Apply with cross-subscription suggestions" : "Apply cross-subscription suggestions",
			hint: `also assigns ${proposedRoles} from connected subscription`,
		});
	}
	choices.push({
		value: "skip",
		label: "Skip for now",
		hint: "keep the saved default model only",
	});

	const decision = await wizard.select<RoleMapAction>({
		heading: [
			"",
			chalk.bold("Apply model role assignments"),
			...roleLines,
			...(diffLines.length > 0 ? ["Settings diff:", ...diffLines] : []),
			...(proposalCount > 0
				? ["Cross-subscription suggestions are proposals only and apply only if you select them below."]
				: []),
		],
		choices,
		initialIndex: 0,
		railPrefix: wizard.rail,
		backLabel: "skip",
		clearOnExit: true,
		input: wizard.input,
		output: wizard.output,
	});
	if (decision.kind !== "selected" || decision.value === "skip") return;

	let applyProposalId = primaryProposalId;
	let appliedCount = diff.changes.length;
	if (decision.value === "apply-proposals") {
		const merged = buildRoleMapSettingsDiff(plan, readSettings(), {
			acceptedProposals: diff.proposals.map((entry) => entry.role),
		});
		if (merged.changes.length === 0) return;
		const mergedProposalId = await previewRoleBatch(tool, wizard, merged.changes);
		if (mergedProposalId === undefined) return;
		applyProposalId = mergedProposalId;
		appliedCount = merged.changes.length;
	}
	if (applyProposalId === null) return;

	const applied = await tool.run({ action: "apply", proposalId: applyProposalId });
	if (applied.kind !== "ok") {
		wizard.presenter.warn(`Could not apply model role assignments: ${applied.message}`);
		return;
	}
	wizard.presenter.completedStep(`applied model role assignments (${appliedCount} settings changes in one batch)`);
	wizard.answer("Roles", `${appliedCount} settings updated for ${descriptor.id}`);
}
