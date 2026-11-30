// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pack-declared egress presets across the hub lifecycle.
 *
 * A pack manifest may request built-in egress preset names only
 * (`extensions["dev.pancode"].egressPresets`). Planning surfaces the missing
 * presets and their exact origins on the existing approval card; apply adds
 * them to `safety.egress.main.presets` in XDG user settings only after
 * explicit attended approval and never from project scope. Workers' egress is
 * never touched. Disable and remove derive remaining declarations from
 * installed packs' manifests and offer to remove only presets this pack added.
 */
import { readSettings, updateSettings } from "../../core/config.js";
import { egressPresetOrigins } from "../../core/sandbox/egress/policy.js";
import type { EgressPresetName } from "../../core/sandbox/types.js";
import {
	type HubRequirementRef,
	type InstalledPlugin,
	listInstalledPlugins,
	readPluginInstallRecord,
	readPluginManifest,
	recordPluginEgressPresetsAdded,
} from "../plugins/index.js";
import type { HubActionPlan, HubPackIdentity, HubPlanStep, HubStepOutcome, HubStepReview } from "./hub-actions.js";
import { hubNamespace } from "./hub-packs.js";

/** One built-in egress preset with the exact host:port origins it grants. */
export interface HubEgressPresetEntry {
	preset: EgressPresetName;
	origins: string[];
}

export interface HubKeptEgressPreset extends HubEgressPresetEntry {
	reason: "already-granted" | "declared-by-pack" | "operator-set";
	/** Other enabled user-scope packs that still declare this preset. */
	by?: HubRequirementRef[];
}

/**
 * Planned user-settings egress preset change for one hub action plan.
 *
 * `add`: user-scope install, update or enable with presets missing from `safety.egress.main.presets`.
 * `remove`: user-scope disable or remove with presets this pack added and no other enabled user pack declares.
 * `project-ignored`: project-scope pack declares presets, which never write user settings.
 * `none`: declared presets are already granted (install/enable) or kept (disable/remove).
 */
export interface HubEgressPlan {
	action: "add" | "remove" | "none" | "project-ignored";
	presets: HubEgressPresetEntry[];
	kept: HubKeptEgressPreset[];
	packs: HubRequirementRef[];
}

export type HubEgressApproval = "approve" | "decline" | "unattended";

export interface HubEgressOutcome {
	status: "granted" | "removed" | "declined" | "unattended" | "project-ignored" | "unchanged" | "failed";
	changed: HubEgressPresetEntry[];
	notApplied: HubEgressPresetEntry[];
	kept: HubKeptEgressPreset[];
	message: string;
	error?: string;
}

function presetEntries(presets: ReadonlyArray<EgressPresetName>): HubEgressPresetEntry[] {
	const seen = new Set<EgressPresetName>();
	const entries: HubEgressPresetEntry[] = [];
	for (const preset of presets) {
		if (seen.has(preset)) continue;
		seen.add(preset);
		entries.push({ preset, origins: [...egressPresetOrigins(preset)] });
	}
	return entries;
}

export function formatEgressPresetList(entries: ReadonlyArray<HubEgressPresetEntry>): string {
	return entries.map((entry) => `${entry.preset} (${entry.origins.join(", ")})`).join("; ");
}

/** Egress presets declared by one step's staged or installed manifest, with exact origins. */
export function reviewStepEgressPresets(
	step: HubPlanStep,
	sourceRoot: string | undefined,
	installed: ReadonlyArray<InstalledPlugin>,
): HubEgressPresetEntry[] | undefined {
	if (step.refusal || step.identity.kind === "extension") return undefined;
	let declared: ReadonlyArray<EgressPresetName> | undefined;
	if (step.operation === "install" || step.operation === "update") {
		declared = sourceRoot ? readPluginManifest(sourceRoot).manifest?.pancode.egressPresets : undefined;
	} else {
		const copy = installed.find(
			(item) =>
				item.id === step.identity.name &&
				(item.kind ?? "plugin") === step.identity.kind &&
				item.scope === step.identity.scope,
		);
		declared = copy?.manifest?.pancode.egressPresets;
	}
	return declared?.length ? presetEntries(declared) : undefined;
}

function readUserMainPresets(diagnostics?: string[]): Set<EgressPresetName> | null {
	try {
		return new Set(readSettings().safety.egress.main.presets);
	} catch (error) {
		diagnostics?.push(
			`user settings could not be read for egress presets: ${error instanceof Error ? error.message : String(error)}`,
		);
		return null;
	}
}

function readAddedPresets(name: string, cwd: string): EgressPresetName[] {
	try {
		return [...(readPluginInstallRecord(name, { cwd, scope: "user" })?.egressPresetsAdded ?? [])];
	} catch {
		return [];
	}
}

/** Enabled valid compatible user-scope packs other than `excluding` that declare each preset. */
function otherEnabledUserPacksByPreset(
	installed: ReadonlyArray<InstalledPlugin>,
	excluding: HubPackIdentity,
): Map<EgressPresetName, InstalledPlugin[]> {
	const map = new Map<EgressPresetName, InstalledPlugin[]>();
	for (const item of installed) {
		if (item.scope !== "user" || !item.enabled || !item.valid || !item.compatible) continue;
		if (item.id === excluding.name && hubNamespace(item.kind) === hubNamespace(excluding.kind)) continue;
		for (const preset of item.manifest?.pancode.egressPresets ?? []) {
			map.set(preset, [...(map.get(preset) ?? []), item]);
		}
	}
	return map;
}

function packRefOf(pack: Pick<InstalledPlugin, "id" | "kind">): HubRequirementRef {
	return `${pack.kind ?? "plugin"}:${pack.id}`;
}

function keptReasonSummary(kept: ReadonlyArray<HubKeptEgressPreset>): string {
	return kept
		.map((entry) => {
			const label = `${entry.preset} (${entry.origins.join(", ")})`;
			if (entry.reason === "declared-by-pack" && entry.by?.length)
				return `${label} (still declared by ${entry.by.join(", ")})`;
			if (entry.reason === "operator-set") return `${label} (set by operator)`;
			return `${label} (already granted)`;
		})
		.join("; ");
}

/** Plan the user-settings egress preset change for a reviewed hub plan. */
export function planHubEgress(input: {
	cwd: string;
	steps: ReadonlyArray<HubPlanStep>;
	reviews: ReadonlyArray<HubStepReview>;
	installed: ReadonlyArray<InstalledPlugin>;
	diagnostics: string[];
}): HubEgressPlan | undefined {
	const reviewFor = (step: HubPlanStep) =>
		input.reviews.find((item) => item.ref === step.identity.ref && item.scope === step.identity.scope);
	const activeSteps = input.steps.filter((step) => !step.refusal && step.identity.kind !== "extension");
	if (activeSteps.length === 0) return undefined;

	const grantSteps = activeSteps.filter((step) => {
		if ((reviewFor(step)?.egressPresets?.length ?? 0) === 0) return false;
		if (step.operation === "install" || step.operation === "enable") return true;
		if (step.operation !== "update") return false;
		// Updating a disabled copy keeps it disabled, so it must not request egress grants until enabled.
		const copy = input.installed.find(
			(item) =>
				item.id === step.identity.name &&
				hubNamespace(item.kind) === hubNamespace(step.identity.kind) &&
				item.scope === step.identity.scope,
		);
		return copy?.enabled !== false;
	});
	if (grantSteps.length > 0) {
		const packs = grantSteps.map((step) => step.identity.ref);
		const allPresets = grantSteps.flatMap((step) => reviewFor(step)?.egressPresets?.map((e) => e.preset) ?? []);
		const entries = presetEntries(allPresets);
		if (grantSteps.every((step) => step.identity.scope === "project")) {
			return { action: "project-ignored", presets: entries, kept: [], packs };
		}
		const userEntries = presetEntries(
			grantSteps
				.filter((step) => step.identity.scope === "user")
				.flatMap((step) => reviewFor(step)?.egressPresets?.map((e) => e.preset) ?? []),
		);
		const current = readUserMainPresets(input.diagnostics);
		if (current === null) return undefined;
		const missing = userEntries.filter((entry) => !current.has(entry.preset));
		const kept: HubKeptEgressPreset[] = userEntries
			.filter((entry) => current.has(entry.preset))
			.map((entry) => ({ ...entry, reason: "already-granted" }));
		return { action: missing.length > 0 ? "add" : "none", presets: missing, kept, packs };
	}

	const revokeStep = activeSteps.find((step) => step.operation === "disable" || step.operation === "remove");
	if (revokeStep?.identity.scope !== "user") return undefined;
	const addedByPack = readAddedPresets(revokeStep.identity.name, input.cwd);
	const declaredByPack = reviewFor(revokeStep)?.egressPresets?.map((e) => e.preset) ?? [];
	if (addedByPack.length === 0 && declaredByPack.length === 0) return undefined;

	const current = readUserMainPresets(input.diagnostics);
	if (current === null) return undefined;
	const otherDeclaring = otherEnabledUserPacksByPreset(input.installed, revokeStep.identity);
	const toRemove: HubEgressPresetEntry[] = [];
	const kept: HubKeptEgressPreset[] = [];
	const addedSet = new Set(addedByPack);

	for (const preset of addedByPack) {
		if (!current.has(preset)) continue;
		const others = otherDeclaring.get(preset);
		if (others?.length) {
			kept.push({
				preset,
				origins: [...egressPresetOrigins(preset)],
				reason: "declared-by-pack",
				by: others.map(packRefOf),
			});
		} else {
			toRemove.push({ preset, origins: [...egressPresetOrigins(preset)] });
		}
	}
	for (const preset of declaredByPack) {
		if (addedSet.has(preset) || !current.has(preset)) continue;
		const others = otherDeclaring.get(preset);
		kept.push(
			others?.length
				? {
						preset,
						origins: [...egressPresetOrigins(preset)],
						reason: "declared-by-pack",
						by: others.map(packRefOf),
					}
				: { preset, origins: [...egressPresetOrigins(preset)], reason: "operator-set" },
		);
	}
	if (toRemove.length === 0 && kept.length === 0) return undefined;
	return { action: toRemove.length > 0 ? "remove" : "none", presets: toRemove, kept, packs: [revokeStep.identity.ref] };
}

/** Snapshot pack-added egress presets before `remove` deletes the install record. */
export function capturePreRemovalEgressAdded(plan: HubActionPlan): Map<HubRequirementRef, EgressPresetName[]> {
	const captured = new Map<HubRequirementRef, EgressPresetName[]>();
	for (const step of plan.steps) {
		if (
			step.refusal ||
			step.identity.scope !== "user" ||
			step.identity.kind === "extension" ||
			(step.operation !== "disable" && step.operation !== "remove")
		)
			continue;
		const added = readAddedPresets(step.identity.name, plan.cwd);
		if (added.length > 0) captured.set(step.identity.ref, added);
	}
	return captured;
}

function applyGrantEgress(
	plan: HubActionPlan,
	egressPlan: HubEgressPlan,
	committed: ReadonlyArray<HubStepOutcome>,
	approval: HubEgressApproval,
): HubEgressOutcome | undefined {
	const committedUserGrant = committed.filter(
		(outcome) =>
			outcome.identity.scope === "user" &&
			outcome.identity.kind !== "extension" &&
			(outcome.operation === "install" || outcome.operation === "update" || outcome.operation === "enable"),
	);
	const presetsByStep = new Map<HubRequirementRef, EgressPresetName[]>();
	const requested: EgressPresetName[] = [];
	for (const outcome of committedUserGrant) {
		const review = plan.reviews?.find(
			(item) => item.ref === outcome.identity.ref && item.scope === outcome.identity.scope,
		);
		const declared = review?.egressPresets?.map((entry) => entry.preset) ?? [];
		if (declared.length === 0) continue;
		presetsByStep.set(outcome.identity.ref, declared);
		for (const preset of declared) if (!requested.includes(preset)) requested.push(preset);
	}
	if (requested.length === 0) return undefined;

	if (egressPlan.action === "none") {
		return {
			status: "unchanged",
			changed: [],
			notApplied: [],
			kept: egressPlan.kept,
			message: `Egress presets already granted in safety.egress.main.presets: ${formatEgressPresetList(egressPlan.kept)}.`,
		};
	}

	const plannedMissing = new Set(egressPlan.presets.map((entry) => entry.preset));
	const eligibleEntries = presetEntries(requested.filter((preset) => plannedMissing.has(preset)));
	if (eligibleEntries.length === 0) return undefined;

	const grantHow = "Settings (Safety -> Sandbox), pancode configure --settings, or user settings.yaml";
	if (approval === "unattended") {
		const verb =
			plan.request.operation === "enable" ? "enabled" : plan.request.operation === "update" ? "updated" : "installed";
		const enableHint =
			egressPlan.packs.length === 1 ? `, or interactively with pancode hub enable ${egressPlan.packs[0]}` : "";
		return {
			status: "unattended",
			changed: [],
			notApplied: eligibleEntries,
			kept: egressPlan.kept,
			message: `Pack ${verb}, but egress presets were not granted without an attended operator: ${formatEgressPresetList(eligibleEntries)}. Add them to safety.egress.main.presets via ${grantHow}${enableHint}.`,
		};
	}

	if (approval === "decline") {
		return {
			status: "declined",
			changed: [],
			notApplied: eligibleEntries,
			kept: egressPlan.kept,
			message: `Egress presets were not granted: ${formatEgressPresetList(eligibleEntries)}. Add them to safety.egress.main.presets via ${grantHow} if needed.`,
		};
	}

	const eligibleNames = eligibleEntries.map((entry) => entry.preset);
	let actuallyAdded: EgressPresetName[] = [];
	try {
		updateSettings((settings) => {
			const existing = new Set(settings.safety.egress.main.presets);
			actuallyAdded = eligibleNames.filter((preset) => !existing.has(preset));
			if (actuallyAdded.length > 0) {
				settings.safety.egress.main.presets = [...settings.safety.egress.main.presets, ...actuallyAdded];
			}
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return {
			status: "failed",
			changed: [],
			notApplied: eligibleEntries,
			kept: egressPlan.kept,
			message: `Pack committed, but user settings could not be updated for ${formatEgressPresetList(eligibleEntries)}: ${detail}`,
			error: detail,
		};
	}

	const addedSet = new Set(actuallyAdded);
	for (const outcome of committedUserGrant) {
		const declared = presetsByStep.get(outcome.identity.ref) ?? [];
		const owned = declared.filter((preset) => addedSet.has(preset));
		if (owned.length === 0) continue;
		const prior = readAddedPresets(outcome.identity.name, plan.cwd);
		recordPluginEgressPresetsAdded(outcome.identity.name, "user", [...prior, ...owned], plan.cwd);
	}

	const changed = presetEntries(actuallyAdded);
	if (changed.length === 0) {
		return {
			status: "unchanged",
			changed: [],
			notApplied: [],
			kept: presetEntries(requested).map((entry) => ({ ...entry, reason: "already-granted" })),
			message: `Egress presets already granted in safety.egress.main.presets: ${formatEgressPresetList(presetEntries(requested))}.`,
		};
	}
	return {
		status: "granted",
		changed,
		notApplied: [],
		kept: egressPlan.kept,
		message: `Added ${formatEgressPresetList(changed)} to safety.egress.main.presets.`,
	};
}

function applyRevokeEgress(
	plan: HubActionPlan,
	egressPlan: HubEgressPlan,
	committed: ReadonlyArray<HubStepOutcome>,
	preRemovalAdded: ReadonlyMap<HubRequirementRef, EgressPresetName[]>,
	approval: HubEgressApproval,
): HubEgressOutcome | undefined {
	const revokeOutcome = committed.find(
		(outcome) =>
			outcome.identity.scope === "user" &&
			outcome.identity.kind !== "extension" &&
			(outcome.operation === "disable" || outcome.operation === "remove"),
	);
	if (!revokeOutcome) return undefined;

	const addedByPack = preRemovalAdded.get(revokeOutcome.identity.ref) ?? [];
	const surviving = listInstalledPlugins(plan.cwd, { scope: "user", all: true });
	const otherDeclaring = otherEnabledUserPacksByPreset(surviving, revokeOutcome.identity);

	// Transfer pack-added provenance to a surviving enabled pack that still declares
	// the preset so removing that last pack later still knows a pack originally added it.
	const transferred = new Set<EgressPresetName>();
	for (const preset of addedByPack) {
		const survivors = otherDeclaring.get(preset);
		const nextOwner = survivors?.[0];
		if (!nextOwner) continue;
		transferred.add(preset);
		const existing = readAddedPresets(nextOwner.id, plan.cwd);
		if (!existing.includes(preset)) {
			recordPluginEgressPresetsAdded(nextOwner.id, "user", [...existing, preset], plan.cwd);
		}
	}

	const current = readUserMainPresets();
	const removable = addedByPack.filter(
		(preset) => !transferred.has(preset) && (current === null || current.has(preset)),
	);
	const removableEntries = presetEntries(removable);
	const keptByPreset = new Map<EgressPresetName, HubKeptEgressPreset>();
	for (const item of egressPlan.kept) {
		const liveOthers = otherDeclaring.get(item.preset);
		keptByPreset.set(
			item.preset,
			liveOthers?.length
				? { preset: item.preset, origins: item.origins, reason: "declared-by-pack", by: liveOthers.map(packRefOf) }
				: item,
		);
	}
	for (const preset of transferred) {
		if (keptByPreset.has(preset)) continue;
		const liveOthers = otherDeclaring.get(preset);
		if (liveOthers?.length) {
			keptByPreset.set(preset, {
				preset,
				origins: [...egressPresetOrigins(preset)],
				reason: "declared-by-pack",
				by: liveOthers.map(packRefOf),
			});
		}
	}
	const keptLive = [...keptByPreset.values()];

	if (removableEntries.length === 0) {
		if (revokeOutcome.operation === "disable" && transferred.size > 0) {
			recordPluginEgressPresetsAdded(
				revokeOutcome.identity.name,
				"user",
				addedByPack.filter((preset) => !transferred.has(preset)),
				plan.cwd,
			);
		}
		return {
			status: "unchanged",
			changed: [],
			notApplied: [],
			kept: keptLive,
			message:
				keptLive.length > 0
					? `Kept safety.egress.main.presets: ${keptReasonSummary(keptLive)}.`
					: "No egress presets needed removal.",
		};
	}

	if (approval === "unattended") {
		if (revokeOutcome.operation === "disable" && transferred.size > 0) {
			recordPluginEgressPresetsAdded(
				revokeOutcome.identity.name,
				"user",
				addedByPack.filter((preset) => !transferred.has(preset)),
				plan.cwd,
			);
		}
		return {
			status: "unattended",
			changed: [],
			notApplied: removableEntries,
			kept: keptLive,
			message: `Kept ${formatEgressPresetList(removableEntries)} in safety.egress.main.presets without an attended operator; remove them from user settings if no longer needed.`,
		};
	}

	if (approval === "decline") {
		if (revokeOutcome.operation === "disable") {
			recordPluginEgressPresetsAdded(revokeOutcome.identity.name, "user", [], plan.cwd);
		}
		return {
			status: "declined",
			changed: [],
			notApplied: removableEntries,
			kept: keptLive,
			message: `Kept ${formatEgressPresetList(removableEntries)} in safety.egress.main.presets.`,
		};
	}

	let actuallyRemoved: EgressPresetName[] = [];
	try {
		updateSettings((settings) => {
			const removeSet = new Set(removable);
			actuallyRemoved = settings.safety.egress.main.presets.filter((preset) => removeSet.has(preset));
			if (actuallyRemoved.length > 0) {
				settings.safety.egress.main.presets = settings.safety.egress.main.presets.filter(
					(preset) => !removeSet.has(preset),
				);
			}
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return {
			status: "failed",
			changed: [],
			notApplied: removableEntries,
			kept: keptLive,
			message: `Pack committed, but user settings could not be updated to remove ${formatEgressPresetList(removableEntries)}: ${detail}`,
			error: detail,
		};
	}

	if (revokeOutcome.operation === "disable") {
		recordPluginEgressPresetsAdded(revokeOutcome.identity.name, "user", [], plan.cwd);
	}
	const changed = presetEntries(actuallyRemoved);
	return {
		status: changed.length > 0 ? "removed" : "unchanged",
		changed,
		notApplied: [],
		kept: keptLive,
		message:
			changed.length > 0
				? `Removed ${formatEgressPresetList(changed)} from safety.egress.main.presets.${keptLive.length > 0 ? ` Kept: ${keptReasonSummary(keptLive)}.` : ""}`
				: "No egress presets needed removal.",
	};
}

/**
 * Apply the planned user-settings egress preset change after pack steps commit.
 * Never mutates user settings for project-scope plans, when unattended, or when
 * the operator declined. Workers' egress is never touched.
 */
export function applyHubEgress(
	plan: HubActionPlan,
	outcomes: ReadonlyArray<HubStepOutcome>,
	preRemovalAdded: ReadonlyMap<HubRequirementRef, EgressPresetName[]>,
	approval: HubEgressApproval = "unattended",
): HubEgressOutcome | undefined {
	const egressPlan = plan.egress;
	if (!egressPlan) return undefined;
	const committed = outcomes.filter((outcome) => outcome.status === "committed" && !outcome.error);
	if (committed.length === 0) return undefined;

	if (egressPlan.action === "project-ignored") {
		return {
			status: "project-ignored",
			changed: [],
			notApplied: egressPlan.presets,
			kept: [],
			message: `Project-scope packs never modify user settings; egress presets were not granted: ${formatEgressPresetList(egressPlan.presets)}. Add them to safety.egress.main.presets via Settings (Safety -> Sandbox), pancode configure --settings, or user settings.yaml if needed.`,
		};
	}

	if (plan.request.operation === "disable" || plan.request.operation === "remove") {
		return applyRevokeEgress(plan, egressPlan, committed, preRemovalAdded, approval);
	}
	return applyGrantEgress(plan, egressPlan, committed, approval);
}
