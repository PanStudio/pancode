// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { relative as relativePath } from "node:path";
import { relativePathEscapes } from "../../../core/path-containment.js";
import {
	collectHarnessInput,
	type HarnessInput,
	type HarnessIssue,
	validateHarness,
} from "../../agents/harness-validate.js";
import { shadowedPlaybooks } from "../../agents/playbook.js";
import { loadSkills } from "../../hub/index.js";
import { ModelCatalogOverlays, resolveModelCatalogOverlayRoots } from "../../providers/catalog-overlays.js";
import { type DoctorFinding, foldDetail } from "../doctor.js";

/**
 * Harness: the repository's own agent recipes, its project and user skills,
 * and the fleet bindings in `.pancode/settings.local.yaml`. Each of those
 * loads silently and does nothing when it names a tool, skill, recipe, connection,
 * model or script that does not exist, so doctor reports one row per file
 * with problems, folded to one line; `pancode agents validate` prints the
 * same issues one per line for feeding back to whoever wrote the file.
 */
export function runDoctorHarnessChecks(workspaceRoot: string = process.cwd()): DoctorFinding[] {
	return [
		...harnessFindings(workspaceRoot),
		...playbookShadowFindings(workspaceRoot),
		...modelCatalogOverlayFindings(workspaceRoot),
	];
}

/**
 * The operator's `model-catalog.d` overlays: which entries loaded and from where, and a warning for each file the
 * loader skipped. Silent when no overlay directory exists.
 */
function modelCatalogOverlayFindings(workspaceRoot: string): DoctorFinding[] {
	let overlays: ModelCatalogOverlays;
	let roots: ReturnType<typeof resolveModelCatalogOverlayRoots>;
	try {
		roots = resolveModelCatalogOverlayRoots({ cwd: workspaceRoot });
		if (roots.length === 0) return [];
		overlays = new ModelCatalogOverlays(roots);
	} catch (err) {
		return [
			{
				ok: false,
				name: "model catalog overlays",
				detail: `could not be read, so no overlay applies: ${err instanceof Error ? err.message : String(err)}; fix the directory, then rerun \`pancode doctor\``,
			},
		];
	}
	const entries = overlays.entries();
	const families = [...new Set(entries.map((entry) => entry.family))];
	const shown = families.length > 8 ? [...families.slice(0, 8), `${families.length - 8} more`] : families;
	const loaded: DoctorFinding = {
		ok: true,
		name: "model catalog overlays",
		detail: `${entries.length} ${entries.length === 1 ? "entry" : "entries"}${shown.length > 0 ? ` (${shown.join(", ")})` : ""} from ${roots.map((root) => root.dir).join(", ")}`,
	};
	return [
		loaded,
		...overlays.problems().map(
			({ path, message }): DoctorFinding => ({
				ok: true,
				level: "warn",
				name: "model catalog file",
				detail: `${path}: ${message}; this file is skipped, the other overlay files still apply; fix or remove it, then rerun \`pancode doctor\``,
			}),
		),
	];
}

/** A user or project playbook that replaces a builtin's or the operator's of the same name, so it is not silent. */
function playbookShadowFindings(workspaceRoot: string): DoctorFinding[] {
	let shadowed: ReturnType<typeof shadowedPlaybooks>;
	try {
		shadowed = shadowedPlaybooks(workspaceRoot);
	} catch {
		return [];
	}
	return shadowed.map((entry) => ({
		ok: true,
		level: "warn" as const,
		name: `playbook ${entry.name}`,
		detail: `the ${entry.by} playbook ${entry.byPath} replaces the ${entry.source} one at ${entry.path}; /fleet run ${entry.name} runs the ${entry.by} file`,
	}));
}

function harnessFindings(workspaceRoot: string): DoctorFinding[] {
	let input: HarnessInput;
	let issues: HarnessIssue[];
	try {
		input = collectHarnessInput(workspaceRoot, { loadSkills });
		issues = validateHarness(input);
	} catch (err) {
		return [
			{
				ok: false,
				name: "harness",
				detail: `could not be validated: ${err instanceof Error ? err.message : String(err)}`,
			},
		];
	}
	const ownedSkills = input.skills.items.filter((skill) =>
		input.ownedSkillRoots.some((root) => {
			const relative = relativePath(root, skill.filePath);
			return relative !== "" && !relativePathEscapes(relative);
		}),
	).length;
	const artifacts = input.recipes.length + ownedSkills + (input.localSettings === null ? 0 : 1);
	if (issues.length === 0) {
		if (artifacts === 0) return [];
		const parts = [
			`${input.recipes.length} custom recipe${input.recipes.length === 1 ? "" : "s"}`,
			`${ownedSkills} skill${ownedSkills === 1 ? "" : "s"}`,
			...(input.localSettings === null ? [] : ["settings.local.yaml"]),
		];
		return [{ ok: true, name: "harness", detail: `${parts.join(", ")}: every reference resolves` }];
	}
	const byFile = new Map<string, HarnessIssue[]>();
	for (const issue of issues) {
		const list = byFile.get(issue.file) ?? [];
		list.push(issue);
		byFile.set(issue.file, list);
	}
	const findings: DoctorFinding[] = [...byFile].map(([file, list]) => ({
		ok: false,
		name: `harness ${file}`,
		detail: foldDetail(list.map((issue) => `${issue.field}: ${issue.message}`).join("; ")),
	}));
	findings.push({
		ok: true,
		level: "info",
		name: "harness",
		detail: `${issues.length} problem${issues.length === 1 ? "" : "s"} in ${byFile.size} file${byFile.size === 1 ? "" : "s"}; \`pancode agents validate\` prints each on its own line`,
	});
	return findings;
}
