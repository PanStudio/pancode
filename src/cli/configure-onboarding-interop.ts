// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import chalk from "chalk";
import type { AdoptionKind, InteropAdoptionPlan, InteropAgentId } from "../domains/interop/index.js";
import {
	applyInteropAdoption,
	detectInteropAgents,
	INTEROP_AGENT_KINDS,
	planInteropAdoption,
} from "../domains/interop/index.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { redactUrlCredentials } from "../lib/secrets/redaction.js";
import type { Wizard } from "./configure-onboarding-state.js";

type InteropAdoptionEntry = InteropAdoptionPlan["entries"][number];

const KIND_ORDER: ReadonlyArray<AdoptionKind> = ["skill", "agent", "prompt", "instructions", "mcp", "hook", "plugin"];

const KIND_HINTS: Readonly<Record<AdoptionKind, string>> = {
	skill: "text-only; scripts and host settings omitted",
	agent: "text-only read-only persona; host tools omitted",
	prompt: "text-only prompt template",
	instructions: "copied into your PanCode user handbook",
	mcp: "added to PanCode mcp.yaml (values kept private)",
	hook: "ported into PanCode hooks",
	plugin: "text-only portable projection",
};

function entryLabel(entry: InteropAdoptionEntry): string {
	const name = sanitizeCallTargetText(entry.item.name);
	if (entry.server) {
		const target = entry.server.url ? redactUrlCredentials(entry.server.url) : entry.server.command;
		return target ? `${name}: ${sanitizeCallTargetText(target)}` : name;
	}
	const cmd = entry.hooks?.[0] ? sanitizeCallTargetText(entry.hooks[0].argv.join(" ")) : "";
	return cmd ? `${name}: ${cmd.length > 40 ? `${cmd.slice(0, 39)}...` : cmd}` : name;
}

interface ImportGroup {
	readonly key: string;
	readonly hostId: InteropAgentId;
	readonly plan: InteropAdoptionPlan;
	readonly entries: ReadonlyArray<InteropAdoptionEntry>;
	readonly label: string;
	readonly hint: string;
}

type ChecklistAction = { action: "toggle"; key: string } | { action: "import" } | { action: "skip" };

async function collectImportGroups(): Promise<ImportGroup[]> {
	const report = await detectInteropAgents({ inventory: true });
	const groups: ImportGroup[] = [];
	for (const host of INTEROP_AGENT_KINDS) {
		if (!host.inventory) continue;
		// Hosts whose CLI is absent still have adoptable data on disk.
		const inventory = report.agents.find((agent) => agent.kind === host.id)?.inventory;
		const userItems = inventory?.items.filter((item) => item.scope === "user") ?? [];
		if (!inventory || userItems.length === 0) continue;
		// First-run setup configures the user home only; never write project .pancode/ files from an arbitrary cwd.
		const plan = planInteropAdoption({ host: host.id, inventory: { ...inventory, items: userItems }, scope: "user" });
		const installable = plan.entries.filter((entry) => entry.action === "install");
		for (const kind of KIND_ORDER) {
			const entries = installable.filter((entry) => entry.item.kind === kind);
			if (entries.length === 0) continue;
			const noun =
				kind === "instructions"
					? "instructions"
					: kind === "mcp"
						? entries.length === 1
							? "MCP server"
							: "MCP servers"
						: entries.length === 1
							? kind
							: `${kind}s`;
			const names = entries.map(entryLabel);
			const preview = names.length > 3 ? `${names.slice(0, 3).join(", ")}, +${names.length - 3} more` : names.join(", ");
			groups.push({
				key: `${host.id}:${kind}`,
				hostId: host.id,
				plan,
				entries,
				label: `${host.label}: ${entries.length} ${noun} (${preview})`,
				hint: KIND_HINTS[kind],
			});
		}
	}
	return groups;
}

/**
 * Optional final first-run step shared by CLI and GUI: shows a checklist of
 * adoptable user resources found in other coding agents' folders and imports
 * only what the operator checks and confirms. Adopted skills and agents stay
 * text-only through `planInteropAdoption` and `applyInteropAdoption`.
 */
export async function offerFirstRunInteropImport(wizard: Wizard): Promise<void> {
	let groups: ImportGroup[];
	try {
		groups = await collectImportGroups();
	} catch {
		return;
	}
	if (groups.length === 0) return;

	const selected = new Set<string>();
	let initialIndex = 0;

	for (;;) {
		let selectedEntries = 0;
		const choices: Array<{ value: ChecklistAction; label: string; hint?: string }> = groups.map((group) => {
			const checked = selected.has(group.key);
			if (checked) selectedEntries += group.entries.length;
			return {
				value: { action: "toggle", key: group.key },
				label: `${checked ? "[x]" : "[ ]"} ${group.label}`,
				hint: group.hint,
			};
		});
		if (selectedEntries > 0) {
			choices.push({
				value: { action: "import" },
				label: `Import selected (${selectedEntries})`,
				hint: "keeps source folders untouched",
			});
		}
		choices.push({ value: { action: "skip" }, label: "Skip for now", hint: "run `pancode interop adopt` later" });

		const result = await wizard.select<ChecklistAction>({
			heading: [
				"",
				chalk.bold("Import your existing setup"),
				"Found resources from other coding agents. Adopted skills and agents stay text-only; source folders are never modified.",
				"Select items to toggle, then choose Import selected or Skip for now.",
			],
			choices,
			initialIndex: Math.min(initialIndex, choices.length - 1),
			railPrefix: wizard.rail,
			backLabel: "skip",
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});

		if (result.kind !== "selected" || result.value.action === "skip") return;
		if (result.value.action === "toggle") {
			const toggledKey = result.value.key;
			if (selected.delete(toggledKey)) {
				initialIndex = Math.max(
					0,
					groups.findIndex((group) => group.key === toggledKey),
				);
			} else {
				selected.add(toggledKey);
				// Move focus to Import selected once at least one item is checked.
				initialIndex = groups.length;
			}
			continue;
		}
		break;
	}

	const byHost = new Map<InteropAgentId, { plan: InteropAdoptionPlan; entries: InteropAdoptionEntry[] }>();
	for (const group of groups) {
		if (!selected.has(group.key)) continue;
		const bucket = byHost.get(group.hostId);
		if (bucket) bucket.entries.push(...group.entries);
		else byHost.set(group.hostId, { plan: group.plan, entries: [...group.entries] });
	}

	let installedTotal = 0;
	for (const { plan, entries } of byHost.values()) {
		const applied = applyInteropAdoption({ ...plan, entries }, true);
		for (const id of applied.installed) {
			installedTotal += 1;
			wizard.presenter.completedStep(`imported ${id}`);
		}
		for (const diagnostic of applied.diagnostics) wizard.presenter.warn(diagnostic);
	}
	if (installedTotal > 0) wizard.answer("Imported", `${installedTotal} item${installedTotal === 1 ? "" : "s"}`);
}
