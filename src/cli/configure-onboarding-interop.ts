// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../core/config.js";
import { INTEROP_REVIEW } from "../core/interop-agents.js";
import { mainRoute } from "../core/route-layers.js";
import {
	ADOPTION_KINDS,
	adoptionSuccess,
	adoptionTarget,
	applyInteropAdoption,
	detectInteropAgents,
	type InteropAdoptionPlan,
	type InteropAgentId,
	type InteropReport,
	interopAgentKind,
	interopContext,
	planInteropReview,
	renderInteropAdoptionPlan,
	requiresSeparateReview,
} from "../domains/interop/index.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { railPrefix } from "./configure-connection.js";
import type { Wizard } from "./configure-onboarding-state.js";
import type { SectionIo } from "./configure-sections.js";
import { askSetup, confirmSetupChange, discoverMachine, offerComputers, type SetupPicker } from "./discover-machine.js";
import { createInstallPresenter } from "./install-presenter.js";
import { promptSelect, type SelectChoice } from "./select.js";

type Entry = InteropAdoptionPlan["entries"][number];
type Choice = { host: InteropAgentId; entry: Entry };
const label = (id: InteropAgentId) => interopAgentKind(id)?.label ?? id;
const cost = (choices: Choice[]) => interopContext(choices.map((c) => c.entry));

function identicalSources({ host, entry }: Choice): InteropAgentId[] {
	if (entry.alternatives?.length || !entry.alsoFrom?.length) return [host];
	return [...new Set([host, ...entry.alsoFrom])];
}

function subject(choice: Choice) {
	const { entry } = choice;
	const { item } = entry;
	const target = adoptionTarget(entry);
	const kind = item.kind === "mcp" ? "MCP server" : item.kind;
	const sources = identicalSources(choice).map(label).join(" + ");
	return sanitizeCallTargetText(
		`${sources}${item.scope === "project" ? " (project)" : ""}: 1 ${kind} (${item.name}${target ? `: ${target}` : ""})`,
	);
}

function hint({ host, entry }: Choice, includeRecommendedPrefix = true) {
	const different = entry.alternatives?.length
		? entry.alsoFrom
				?.filter((id) => id !== host)
				.map(label)
				.join(", ")
		: undefined;
	const reason = entry.recommendation
		? includeRecommendedPrefix
			? `Recommended: ${entry.recommendation}`
			: entry.recommendation
		: entry.reason;
	return sanitizeCallTargetText(
		[reason, different && `Also in ${different}, different version.`, interopContext([entry])].filter(Boolean).join(" "),
	);
}

async function review(wizard: SetupPicker, plans: InteropAdoptionPlan[]): Promise<number> {
	const all = plans.flatMap(({ host, entries }) => entries.map((entry) => ({ host, entry })));
	for (const { entry } of all)
		if (entry.sourceChanged) wizard.presenter.note(`${sanitizeCallTargetText(entry.item.name)}: ${entry.reason}`);
	const items = all.filter((c) => c.entry.action === "install");
	const held = items.filter((c) => c.entry.contextLimited).length;
	const order: readonly string[] = ADOPTION_KINDS;
	items.sort(
		(a, b) =>
			(b.entry.recommendedUses ?? 0) - (a.entry.recommendedUses ?? 0) ||
			order.indexOf(a.entry.item.kind) - order.indexOf(b.entry.item.kind),
	);
	const recommended = items.filter((c) => c.entry.recommendation && !requiresSeparateReview(c.entry));
	const selected = new Map<Choice, Choice>();
	const single = (choice: Choice): InteropAdoptionPlan => {
		const plan = plans.find((p) => p.host === choice.host);
		if (!plan) throw new Error(`Missing review for ${choice.host}.`);
		return { ...plan, entries: [choice.entry] };
	};
	let installed = 0;
	const apply = (choice: Choice) => {
		const result = applyInteropAdoption(single(choice), true);
		if (result.installed.length) wizard.presenter.completedStep(adoptionSuccess(choice.host, choice.entry));
		for (const message of result.diagnostics) wizard.presenter.warn(sanitizeCallTargetText(message));
		installed += result.installed.length;
	};
	const heading = ["Import your existing setup", "Source files stay unchanged."];
	if (held) heading.push(`${held} left out of recommendations to save context.`);
	const skip = { label: "Skip for now", value: "skip" as const };
	const quick = {
		label: `Import recommended (${recommended.length})`,
		hint: cost(recommended),
		value: "quick" as const,
	};
	const reopen = `Reopen with ${INTEROP_REVIEW}.`;
	if (items.length > 4) {
		const separate = items.filter(({ entry }) => requiresSeparateReview(entry));
		const preview = [...heading];
		if (recommended.length) {
			preview.push("Recommended:");
			for (const c of recommended.slice(0, 4)) {
				const detail = hint(c, false);
				preview.push(detail ? `${subject(c)}. ${detail}` : subject(c));
			}
		}
		if (recommended.length > 4)
			preview.push(`And ${recommended.length - 4} more. Choose individually to see all reasons.`);
		if (separate.length) {
			const kindNames = new Map([
				["mcp", "servers"],
				["hook", "hooks"],
				["instructions", "instruction files"],
			]);
			const kinds = new Set(separate.map(({ entry }) => kindNames.get(entry.item.kind) ?? entry.item.kind));
			preview.push(
				`${separate.length} more ${separate.length === 1 ? "item needs" : "items need"} your own yes (${[...kinds].join(", ")}). See them later with ${INTEROP_REVIEW}.`,
			);
		} else preview.push(reopen);
		const result = await askSetup(wizard, preview, [
			...(recommended.length ? [quick] : []),
			{ label: "Choose individually", value: "more" },
			skip,
		]);
		if (result.kind !== "selected" || result.value === "skip") {
			if (!wizard.host?.cancelled()) wizard.presenter.note(`Import later with ${INTEROP_REVIEW}.`);
			return 0;
		}
		if (result.value === "quick") {
			recommended.forEach(apply);
			return installed;
		}
	}
	heading.push(reopen);
	let cursor = items.length > 4 ? 0 : undefined;
	let offset = 0;
	const pageSize = 100;
	while (items.length && !wizard.host?.cancelled()) {
		if (offset >= items.length) offset = Math.max(0, offset - pageSize);
		const page = items.slice(offset, offset + pageSize);
		const choices: SelectChoice<Choice | "quick" | "apply" | "skip" | "next" | "previous">[] = page.map((choice) => {
			const pick = selected.get(choice) ?? choice;
			const mark = requiresSeparateReview(choice.entry) ? "Review" : selected.has(choice) ? "[x]" : "[ ]";
			return { label: `${mark} ${subject(pick)}`, hint: hint(pick), value: choice };
		});
		if (selected.size)
			choices.push({ label: `Import selected (${selected.size})`, hint: cost([...selected.values()]), value: "apply" });
		if (offset + page.length < items.length) choices.push({ label: "More items", value: "next" });
		if (offset) choices.push({ label: "Previous items", value: "previous" });
		choices.push(skip);
		if (!selected.size && recommended.length) choices.push(quick);
		const result = await askSetup(wizard, heading, choices, cursor ?? choices.length - 1);
		if (result.kind !== "selected" || result.value === "skip") {
			if (!wizard.host?.cancelled()) wizard.presenter.note(`Import later with ${INTEROP_REVIEW}.`);
			break;
		}
		const choice = result.value;
		if (choice === "next" || choice === "previous") {
			offset += choice === "next" ? pageSize : -pageSize;
			cursor = 0;
			continue;
		}
		if (choice === "quick" || choice === "apply") {
			(choice === "quick" ? recommended : [...selected.values()]).forEach(apply);
			break;
		}
		cursor = page.indexOf(choice);
		if (requiresSeparateReview(choice.entry)) {
			const text = renderInteropAdoptionPlan(single(choice), { verbose: true });
			if (await confirmSetupChange(wizard, text, `Import ${subject(choice)}`)) {
				apply(choice);
				items.splice(offset + cursor, 1);
			}
			continue;
		}
		if (selected.delete(choice)) continue;
		let pick = choice;
		if (choice.entry.alternatives?.length) {
			const versions = [choice, ...choice.entry.alternatives];
			const answer = await askSetup(
				wizard,
				["Choose one version to review"],
				versions.map((v) => ({ label: subject(v), hint: hint(v), value: v })),
			);
			if (answer.kind !== "selected") continue;
			pick = answer.value;
			const text = Object.entries(pick.entry.files ?? {})
				.filter(([file]) => file.endsWith(".md"))
				.map(([, body]) => body);
			if (!(await confirmSetupChange(wizard, text.join("\n"), `Select ${subject(pick)}`))) continue;
		}
		selected.set(choice, pick);
		cursor = page.length;
	}
	return installed;
}

export async function offerFirstRunInteropImport(
	wizard: Wizard,
	report?: InteropReport,
	contextWindow?: number,
): Promise<void> {
	try {
		const plans = planInteropReview(report ?? (await detectInteropAgents({ inventory: true })), {
			userOnly: true,
			...(contextWindow ? { contextWindow } : {}),
		});
		const count = await review(wizard, plans);
		if (count) wizard.answer("Imported", `${count} ${count === 1 ? "item" : "items"}`);
	} catch (error) {
		wizard.presenter.warn(`Import interrupted: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export async function runWorkspaceInteropImport(io: SectionIo): Promise<void> {
	const machine = await discoverMachine();
	const settings = readSettings();
	const main = mainRoute(settings);
	const contextWindow = settings.connections.find((c) => c.id === main?.connection)?.capabilities?.contextWindow;
	const plans = planInteropReview(machine.report, contextWindow ? { contextWindow } : {});
	const machines = await machine.machines;
	io.rl.clearScreen();
	for (const line of machine.summary) io.out.write(`${line}\n`);
	if (!io.rl.interactive) {
		for (const plan of plans) io.out.write(`${renderInteropAdoptionPlan(plan)}\n`);
		return;
	}
	const presenter = createInstallPresenter({ stream: io.out });
	const wizard = {
		select: promptSelect,
		presenter,
		rail: railPrefix(presenter.isPlain()),
		input: io.streams.in as NodeJS.ReadStream,
		output: io.streams.out as NodeJS.WriteStream,
	};
	const installed = await review(wizard, plans);
	if (installed) io.ok(`Imported ${installed}.`);
	else if (!plans.some((p) => p.entries.some((e) => e.action === "install"))) io.ok("Nothing new to import.");
	await offerComputers(wizard, machines.computers);
}
