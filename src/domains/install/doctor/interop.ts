// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { readSettings } from "../../../core/config.js";
import { resolvePancodeDirs } from "../../../core/xdg.js";
import { loadSkills } from "../../hub/index.js";
import type { SkillSource } from "../../hub/skills/loader.js";
import { detectInteropAgents, interopAgentKind, resolveOnPath } from "../../interop/index.js";
import type { DoctorFinding } from "../doctor.js";

const FOREIGN_SKILL_SOURCES = new Set<SkillSource>(["agents", "claude", "codex", "copilot", "opencode"]);

/**
 * Interop sweep: one row per agent detection found, plus one aggregate row for
 * the foreign skill roots that resolved. This reports and never proposes, and
 * it never starts a session with a peer: reachability for a stdio peer means
 * its command resolves on PATH. Nothing here writes.
 */
export async function runDoctorInteropChecks(projectRoot: string = process.cwd()): Promise<DoctorFinding[]> {
	let settings: ReturnType<typeof readSettings>;
	try {
		settings = readSettings();
	} catch {
		return [];
	}
	const configDir = resolvePancodeDirs().config;
	// Extension discovery reads through a config accessor that creates the root. With no
	// config root there cannot be user PanCode extensions or skills to inspect, so
	// keep the broken partial home untouched and retain the binary checks below.
	const skills = existsSync(configDir) ? loadSkills({ cwd: projectRoot, configDir }) : { items: [], diagnostics: [] };
	const foreign = skills.items.filter((skill) => FOREIGN_SKILL_SOURCES.has(skill.source));
	const report = await detectInteropAgents(
		{
			cwd: projectRoot,
			// Version probes use the shared command runner, which prepares managed Git
			// hooks before spawning. Doctor promises observation only, so PATH presence
			// is the strongest safe fact here.
			probeVersion: false,
			skillSources: skills.items.map((skill) => skill.source),
		},
		// Reading the prior report goes through a state accessor that creates the root.
		// Existing decisions are irrelevant to doctor's presence-only projection.
		[],
	);
	const configured = new Set(settings.integrations.externalAgents.entries.map((agent) => agent.id));
	const findings: DoctorFinding[] = report.agents.map((agent) => {
		const kind = interopAgentKind(agent.kind);
		const status = configured.has(agent.kind)
			? "configured"
			: kind?.acp === undefined
				? "no ACP recipe"
				: "detected, not configured";
		const head = agent.binary === undefined ? "not on PATH" : (agent.version ?? "version unknown");
		const where =
			agent.binary !== undefined
				? ` at ${agent.binary}`
				: agent.installDir !== undefined
					? `, files under ${agent.installDir}`
					: "";
		// A detection from files alone is a note, so the folded row keeps it apart from commands found on PATH.
		return {
			ok: true,
			level: agent.binary === undefined ? "info" : "ok",
			name: `interop ${agent.kind}`,
			detail: `${head} (${status})${where}`,
		};
	});
	for (const agent of settings.integrations.externalAgents.entries) {
		if (resolveOnPath([agent.command]).presence === "present") continue;
		findings.push({
			ok: true,
			level: "warn",
			name: `interop ${agent.id}`,
			detail: `configured peer command \`${agent.command}\` does not resolve on PATH; /run ${agent.id} will fail to spawn`,
		});
	}
	if (foreign.length > 0) {
		const roots = new Set(foreign.map((skill) => skill.sourceInfo.source ?? skill.baseDir));
		findings.push({
			ok: true,
			level: "ok",
			name: "interop skills",
			detail: `${foreign.length} ${foreign.length === 1 ? "skill" : "skills"} from ${roots.size} ${roots.size === 1 ? "foreign root" : "foreign roots"}`,
		});
	}
	return findings;
}
