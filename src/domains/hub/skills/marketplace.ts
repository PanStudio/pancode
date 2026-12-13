// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	approveOperatorProjectInstall,
	captureProjectInstallBaseline,
	projectPackagesTrusted,
} from "../../../core/workspace-trust.js";
import type { HubAuditState, HubRequirementRef } from "../../plugins/hub-types.js";
import { pluginResourcePath, readPluginManifest } from "../../plugins/index.js";
import { discoverHub, installHubPlan, planHubInstall, resolveHubPack } from "../hub.js";
import { PROJECT_SKILL_TRUST_REMEDY } from "./availability.js";
import { loadSkills } from "./loader.js";

/** Skill-facing adapter for the canonical hub. */

export type MarketplaceSkillOrigin = "catalog" | "index";

export type { HubEntryKind, HubRequirementRef } from "../../plugins/hub-types.js";

export interface MarketplaceSkill {
	kind: "skill";
	name: string;
	description: string;
	/** Local path or URL accepted by `pancode hub install`. */
	sourceUrl: string;
	version?: string;
	audit?: HubAuditState;
	/** Catalog grouping ("git", "research", ...); absent in a flat catalog. */
	category?: string;
	/** Trigger phrases from the skill's frontmatter, for local promotion matching. */
	triggers?: string[];
	origin: MarketplaceSkillOrigin;
	requires?: HubRequirementRef[];
}

type MarketplaceStatus = "installed" | "installable" | "unavailable";

interface MarketplaceDiscoveryResult {
	status: MarketplaceStatus;
	skills: MarketplaceSkill[];
	diagnostics: string[];
}

interface DiscoverMarketplaceOptions {
	/** Working directory used to resolve hub discovery context. */
	cwd?: string;
}

export function discoverMarketplaceSkills(options: DiscoverMarketplaceOptions = {}): MarketplaceDiscoveryResult {
	const hub = discoverHub(options.cwd ? { cwd: options.cwd } : {});
	const skills: MarketplaceSkill[] = hub.entries
		.filter((entry) => entry.kind === "skill" && entry.origin !== "installed")
		.map((entry) => ({ ...entry, kind: "skill", origin: entry.origin === "index" ? "index" : "catalog" }));
	return { status: skills.length ? "installable" : "unavailable", skills, diagnostics: hub.diagnostics };
}

export function getMarketplaceSkills(options: DiscoverMarketplaceOptions = {}): MarketplaceSkill[] {
	return discoverMarketplaceSkills(options).skills;
}

/** Every skill name a routing clause could point an operator at from this workspace. */
export function knownSkillNames(cwd: string): Set<string> {
	const names = new Set(getMarketplaceSkills({ cwd }).map((skill) => skill.name));
	for (const skill of loadSkills({ cwd }).items) names.add(skill.name);
	return names;
}

interface InstallSkillInput {
	source: string;
	scope?: "user" | "project";
	cwd?: string;
	name?: string;
	force?: boolean;
}

interface InstallSkillResult {
	name: string;
	scope: "user" | "project";
	/** Installed SKILL.md path. */
	path: string;
	sourceUrl: string;
	installedHash: string;
	warnings: string[];
}

/** Skill-offer adapter: resolve a package and commit through the shared hub engine. */
export function installSkill(input: InstallSkillInput): InstallSkillResult {
	const source = input.source.trim();
	const cwd = input.cwd ?? process.cwd();
	const scope = input.scope ?? "user";
	const entry = resolveHubPack(source, input.cwd ? { cwd: input.cwd } : {});
	if (entry.kind !== "skill") throw new Error(`expected a skill package, found ${entry.kind}:${entry.name}`);
	if (input.name && input.name !== entry.name) throw new Error("package identities cannot be renamed at install");
	const plan = planHubInstall(entry, {
		cwd,
		scope,
		force: input.force ?? false,
	});
	const baseline = scope === "project" ? captureProjectInstallBaseline(cwd, "plugins") : null;
	const installed = installHubPlan(plan);
	const candidate = readPluginManifest(plan.path);
	const component = candidate.manifest?.pancode.components.find((item) => item.kind === "skill");
	if (!component) throw new Error("installed skill package has no skill component");
	if (baseline !== null && installed.contentDigest !== undefined)
		approveOperatorProjectInstall(cwd, baseline, [{ id: entry.name, contentDigest: installed.contentDigest }]);
	return {
		name: entry.name,
		scope,
		path: pluginResourcePath(plan.path, component.path),
		sourceUrl: entry.sourceUrl,
		installedHash: plan.sha256,
		warnings: scope === "project" && !projectPackagesTrusted(cwd, "plugins") ? [PROJECT_SKILL_TRUST_REMEDY] : [],
	};
}
