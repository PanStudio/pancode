// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import {
	knownSkillNames,
	loadSkills,
	type Skill,
	skillAuthoringDiagnostics,
	skillCatalogValidity,
} from "../domains/hub/index.js";
import { formatColumns } from "./argv.js";

/** Format discovered skills (plus any trailing rows such as inactive copies) as the standard 6-column admission table. */
export function formatSkillTable(
	skills: ReadonlyArray<Skill>,
	extraRows: ReadonlyArray<ReadonlyArray<string>> = [],
): string {
	return formatColumns([
		["name", "scope", "source", "trust", "invoke", "description"],
		...skills.map((skill) => [
			skill.name,
			skill.scope,
			skill.source,
			skill.trusted ? "trusted" : skill.source === "plugin" ? "requires trust" : "import required",
			!skill.trusted ? "inactive" : skill.disableModelInvocation ? "manual" : "model",
			skill.description,
		]),
		...extraRows,
	]);
}

/** Validate one bare SKILL.md path for `pancode hub validate`. */
export function runSkillValidate(skillPath: string, json: boolean): number {
	const list = loadSkills({ disableDiscovery: true, explicitSkillPaths: [resolve(skillPath)] });
	const diagnostics = [...list.diagnostics];
	const knownSkills = new Set([...knownSkillNames(process.cwd()), ...list.items.map((skill) => skill.name)]);
	for (const skill of list.items) diagnostics.push(...skillAuthoringDiagnostics(skill, { knownSkills }));
	const valid = skillCatalogValidity(list).ok && !diagnostics.some((diag) => diag.type === "error");
	if (json) process.stdout.write(`${JSON.stringify({ ok: valid, skills: list.items, diagnostics }, null, 2)}\n`);
	else {
		process.stdout.write(formatSkillTable(list.items));
		for (const diagnostic of diagnostics)
			process.stderr.write(`${diagnostic.type}: ${diagnostic.message}${diagnostic.path ? ` (${diagnostic.path})` : ""}\n`);
	}
	return valid ? 0 : 1;
}
