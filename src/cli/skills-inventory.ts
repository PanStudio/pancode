// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../core/config.js";
import { isSameOrDescendant } from "../core/path-containment.js";
/**
 * Skill admission report (`pancode hub inventory [--all] [--json]`).
 *
 * Without `--json`, prints the operator table of discovered runtime skills
 * (model-visible by default, or all discovered skills plus inactive skill and
 * plugin package copies with `--all`).
 *
 * With `--json`, emits one fixed, bounded, body-free projection (version 1) for
 * GUI and machine consumers: every discovered skill with `trusted`,
 * `modelInvocable`, and `modelVisible`, and never raw SKILL.md bodies, file
 * paths, base directories, hashes, install/registry URLs, or free-text loader
 * diagnostics.
 */

import {
	defaultSkillRoots,
	type HubAuditState,
	inactiveCopyRemedy,
	inactiveHubCopies,
	isHubAuditState,
	loadSkills,
	modelVisibleSkills,
	type ResourceDiagnostic,
	readHubInventory,
	type Skill,
	type SkillCatalogInvalidReason,
	skillCatalogValidity,
} from "../domains/hub/index.js";
import { formatColumns } from "./argv.js";
import { helpRequested } from "./lib/help.js";
import { writeCliFailure } from "./lib/json-out.js";

/** Wire bound on the emitted skill list. */
const MAX_SKILLS_INVENTORY_SKILLS = 64;
/** Wire bound on each skill's declared tool policy. */
const MAX_SKILLS_INVENTORY_TOOLS = 32;

const TOOL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

type SkillAuditState = HubAuditState | "not-reported";

interface SkillsInventoryDiagnosticCounts {
	readonly errors: number;
	readonly warnings: number;
	readonly collisions: number;
}

interface SkillsInventorySkill {
	readonly name: string;
	readonly description: string;
	readonly scope: string;
	readonly source: string;
	/** Whether the skill's root is trusted enough for the model to see it at all. */
	readonly trusted: boolean;
	/** Whether the skill's own frontmatter permits model invocation. */
	readonly modelInvocable: boolean;
	/**
	 * The effective answer, which is both of the above.
	 *
	 * Reported rather than left to be inferred because it is the fact an
	 * operator is actually asking about, and because a listing filtered to it
	 * cannot state it.
	 */
	readonly modelVisible: boolean;
	readonly precedence: number;
	readonly diagnostics: SkillsInventoryDiagnosticCounts;
	/** Tools the skill narrows itself to. The harness intersects these with host policy. */
	readonly allowedTools: readonly string[];
	readonly disallowedTools: readonly string[];
	/** True when a dispatched worker installed this, rather than the operator. */
	readonly installedByWorker: boolean;
	/** True when provenance records an upstream, so `skills update` has something to fetch. */
	readonly updatable: boolean;
	readonly audit: SkillAuditState;
	readonly installedAt: string | null;
	readonly updatedAt: string | null;
}

interface SkillsInventorySnapshot {
	readonly version: 1;
	readonly generatedAt: string;
	/** The verdict `skills validate` reaches, from the rule both callers share. */
	readonly valid: boolean;
	readonly invalidReason: SkillCatalogInvalidReason | null;
	/** Every installed skill the loader resolved, before the wire bound. */
	readonly total: number;
	/** How many of those the model may actually load by name. */
	readonly modelVisible: number;
	readonly diagnostics: SkillsInventoryDiagnosticCounts;
	readonly skills: readonly SkillsInventorySkill[];
	readonly skillsTruncated: boolean;
}

function countDiagnostics(diagnostics: ReadonlyArray<ResourceDiagnostic>): SkillsInventoryDiagnosticCounts {
	let errors = 0;
	let warnings = 0;
	let collisions = 0;
	for (const diag of diagnostics) {
		if (diag.type === "error") errors += 1;
		else if (diag.type === "collision") collisions += 1;
		else warnings += 1;
	}
	return { errors, warnings, collisions };
}

/**
 * Tool names are already-crossing identifiers: the agent catalog carries the
 * same class. They are re-enforced structurally here anyway, because a skill's
 * frontmatter is operator-authored and the loader does not hold it to a shape.
 */
function toolPolicy(value: ReadonlyArray<string> | undefined): string[] {
	if (value === undefined) return [];
	const tools: string[] = [];
	for (const tool of value) {
		if (tools.length >= MAX_SKILLS_INVENTORY_TOOLS) break;
		if (typeof tool !== "string" || tool.length > 64 || !TOOL_PATTERN.test(tool)) continue;
		if (!tools.includes(tool)) tools.push(tool);
	}
	return tools;
}

function timestamp(value: string | undefined): string | null {
	if (value === undefined) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function projectSkill(skill: Skill): SkillsInventorySkill {
	const provenance = skill.provenance;
	const audit = provenance?.audit;
	return {
		name: skill.name,
		description: skill.description,
		scope: skill.scope,
		source: skill.source,
		trusted: skill.trusted,
		modelInvocable: !skill.disableModelInvocation,
		modelVisible: skill.trusted && !skill.disableModelInvocation,
		precedence: skill.precedence,
		diagnostics: countDiagnostics(skill.diagnostics),
		allowedTools: toolPolicy(skill.allowedTools),
		disallowedTools: toolPolicy(skill.disallowedTools),
		installedByWorker: provenance?.installedBy === "worker",
		// The URL itself is a host-side fact; that one exists is what tells the
		// operator whether an update has anywhere to come from.
		updatable: provenance?.installUrl !== undefined || provenance?.registryUrl !== undefined,
		audit: isHubAuditState(audit) ? audit : "not-reported",
		installedAt: timestamp(provenance?.installedAt),
		updatedAt: timestamp(provenance?.updatedAt),
	};
}

function skillsInventorySnapshot(now: () => number = Date.now, cwd: string = process.cwd()): SkillsInventorySnapshot {
	const list = loadSkills({
		cwd,
		trustProjectCompatRoots: readSettings().integrations.hub.trustProjectImports,
	});
	const validity = skillCatalogValidity(list);
	const projected = list.items.map(projectSkill);
	const skills = projected.slice(0, MAX_SKILLS_INVENTORY_SKILLS);
	return {
		version: 1,
		generatedAt: new Date(now()).toISOString(),
		valid: validity.ok,
		invalidReason: validity.reason,
		total: projected.length,
		modelVisible: projected.filter((skill) => skill.modelVisible).length,
		diagnostics: countDiagnostics(list.diagnostics),
		skills,
		skillsTruncated: skills.length < projected.length,
	};
}

const INVENTORY_HELP = `pancode hub inventory [--all] [--json]

Report skill admission for this workspace. Without --json, prints the table of
discovered runtime skills (--all includes untrusted, manual, compatibility, and
inactive skill or plugin copies). With --json, prints the bounded, body-free
skill inventory document (version 1) for GUI and machine consumers.
`;

function printHumanInventory(all: boolean): number {
	const list = loadSkills({
		cwd: process.cwd(),
		trustProjectCompatRoots: readSettings().integrations.hub.trustProjectImports,
	});
	// Compatibility files remain inspectable with --all, but their diagnostics
	// do not describe the default inventory of usable PanCode skills.
	const discoveryRoots = all
		? []
		: defaultSkillRoots()
				.filter((root) => root.source !== "pancode" && root.source !== "plugin")
				.map((root) => root.path);
	const diagnostics = list.diagnostics.filter((diagnostic) => {
		const diagnosticPath = diagnostic.path;
		return !diagnosticPath || !discoveryRoots.some((root) => isSameOrDescendant(diagnosticPath, root));
	});
	const skills = all ? list.items : modelVisibleSkills(list.items);
	// A damaged, disabled or untrusted package loads no skills, so the rows above
	// cannot mention it; --all promises everything installed, loadable or not.
	const inactive = all
		? inactiveHubCopies(
				readHubInventory({ cwd: process.cwd(), include: { packages: false, resources: false } }).copies,
			).filter((copy) => copy.kind === "skill" || copy.kind === "plugin")
		: [];
	process.stdout.write(
		formatColumns([
			["name", "scope", "source", "trust", "invoke", "description"],
			...skills.map((skill) => [
				skill.name,
				skill.scope,
				skill.source,
				skill.trusted ? "trusted" : skill.source === "plugin" ? "requires trust" : "import required",
				!skill.trusted ? "inactive" : skill.disableModelInvocation ? "manual" : "model",
				skill.description,
			]),
			...inactive.map((copy) => [copy.name, copy.scope, "plugin", copy.state, "inactive", inactiveCopyRemedy(copy)]),
		]),
	);
	for (const diagnostic of diagnostics) process.stderr.write(`${diagnostic.type}: ${diagnostic.message}\n`);
	return diagnostics.some((diag) => diag.type === "error") ? 1 : 0;
}

export function runSkillsInventory(args: ReadonlyArray<string>): number {
	if (helpRequested(args)) {
		process.stdout.write(INVENTORY_HELP);
		return 0;
	}
	let json = false;
	let all = false;
	for (const arg of args) {
		if (arg === "--json") json = true;
		else if (arg === "--all") all = true;
		else {
			writeCliFailure({
				path: ["hub", "inventory"],
				slug: arg.startsWith("-") ? "unknown_flag" : "usage",
				message: arg.startsWith("-") ? `unknown flag: ${arg}` : `unexpected argument: ${arg}`,
				json: args.includes("--json"),
			});
			return 2;
		}
	}
	if (json) {
		process.stdout.write(`${JSON.stringify(skillsInventorySnapshot(), null, 2)}\n`);
		return 0;
	}
	return printHumanInventory(all);
}
