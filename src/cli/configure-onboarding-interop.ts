// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../core/config.js";
import { mainRoute } from "../core/route-layers.js";
import {
	ADOPTION_KINDS,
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
import { sanitizeCallTargetText, sanitizeMultilineDisplayText } from "../lib/call-target/call-target.js";
import { redactSecretString, redactUrlCredentials } from "../lib/secrets/redaction.js";
import { railPrefix } from "./configure-connection.js";
import type { Wizard } from "./configure-onboarding-state.js";
import type { SectionIo } from "./configure-sections.js";
import { confirmSetupChange, discoverMachine, offerComputers } from "./discover-machine.js";
import { createInstallPresenter } from "./install-presenter.js";
import { promptSelect, type SelectChoice } from "./select.js";

type Entry = InteropAdoptionPlan["entries"][number];
type Choice = { host: InteropAgentId; entry: Entry };
type Picker = Pick<Wizard, "select" | "presenter" | "host" | "rail" | "input" | "output">;
const label = (id: InteropAgentId) => interopAgentKind(id)?.label ?? id;
const cost = (choices: Choice[]) => interopContext(choices.map((c) => c.entry));

function subject({ host, entry }: Choice) {
	const { item, server } = entry;
	const target = server ? (server.url !== undefined ? redactUrlCredentials(server.url) : server.command) : "";
	const kind = item.kind === "mcp" ? "MCP server" : item.kind;
	return sanitizeCallTargetText(`${label(host)}: 1 ${kind} (${item.name}${target ? `: ${target}` : ""})`);
}

function hint({ entry }: Choice) {
	const also = entry.alsoFrom?.map(label).join(", ");
	return sanitizeCallTargetText(
		[
			entry.recommendation ?? entry.reason,
			also && `also in ${also}${entry.alternatives?.length ? ", different version" : ""}`,
			interopContext([entry]),
		]
			.filter(Boolean)
			.join(" "),
	);
}

async function review(wizard: Picker, plans: InteropAdoptionPlan[]): Promise<number> {
	const items = plans.flatMap(({ host, entries }) =>
		entries.filter((e) => e.action === "install").map((entry) => ({ host, entry })),
	);
	const order: readonly string[] = ADOPTION_KINDS;
	items.sort((a, b) => order.indexOf(a.entry.item.kind) - order.indexOf(b.entry.item.kind));
	const recommended = items.filter((c) => c.entry.recommendation && !requiresSeparateReview(c.entry));
	const selected = new Map<Choice, Choice>();
	const ask = <T>(heading: string[], choices: SelectChoice<T>[], initialIndex = 0) =>
		wizard.select({
			heading,
			choices,
			initialIndex,
			railPrefix: wizard.rail,
			input: wizard.input,
			output: wizard.output,
			clearOnExit: true,
			backLabel: "skip",
		});
	const single = (choice: Choice): InteropAdoptionPlan => {
		const plan = plans.find((p) => p.host === choice.host);
		if (!plan) throw new Error(`Missing review for ${choice.host}.`);
		return { ...plan, entries: [choice.entry] };
	};
	let installed = 0;
	const apply = (choice: Choice) => {
		const result = applyInteropAdoption(single(choice), true);
		for (const id of result.installed) wizard.presenter.completedStep(`Imported ${sanitizeCallTargetText(id)}`);
		for (const message of result.diagnostics) wizard.presenter.warn(sanitizeCallTargetText(message));
		installed += result.installed.length;
	};
	const heading = ["Import your existing setup", "Source files stay unchanged. Reopen in Settings > Workspace."];
	const skip = { label: "Skip for now", value: "skip" as const };
	const quick = {
		label: `Import recommended (${recommended.length})`,
		hint: cost(recommended),
		value: "quick" as const,
	};
	if (items.length > 4) {
		const result = await ask(
			[
				...heading,
				...recommended.map((c) => `${subject(c)}: ${hint(c)}`),
				`${items.length - recommended.length} other items need your choice. Hooks and servers are always separate.`,
			],
			[...(recommended.length ? [quick] : []), { label: "Choose individually", value: "more" }, skip],
		);
		if (result.kind !== "selected" || result.value === "skip") return 0;
		if (result.value === "quick") {
			recommended.forEach(apply);
			return installed;
		}
	}
	let cursor: number | undefined;
	while (items.length && !wizard.host?.cancelled()) {
		const choices: SelectChoice<Choice | "quick" | "apply" | "skip">[] = items.map((choice) => {
			const pick = selected.get(choice) ?? choice;
			const mark = requiresSeparateReview(choice.entry) ? "Review" : selected.has(choice) ? "[x]" : "[ ]";
			return { label: `${mark} ${subject(pick)}`, hint: hint(pick), value: choice };
		});
		if (selected.size)
			choices.push({ label: `Import selected (${selected.size})`, hint: cost([...selected.values()]), value: "apply" });
		choices.push(skip);
		if (!selected.size && recommended.length) choices.push(quick);
		const result = await ask(heading, choices, cursor ?? choices.length - 1);
		if (result.kind !== "selected" || result.value === "skip") break;
		const choice = result.value;
		if (choice === "quick" || choice === "apply") {
			(choice === "quick" ? recommended : [...selected.values()]).forEach(apply);
			break;
		}
		cursor = items.indexOf(choice);
		if (requiresSeparateReview(choice.entry)) {
			const text = renderInteropAdoptionPlan(single(choice), { verbose: true });
			if (await confirmSetupChange(wizard, redactSecretString(text), `Import ${subject(choice)}`)) {
				apply(choice);
				items.splice(cursor, 1);
			}
			continue;
		}
		if (selected.delete(choice)) continue;
		let pick = choice;
		if (choice.entry.alternatives?.length) {
			const versions = [choice, ...choice.entry.alternatives];
			const answer = await ask(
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
		cursor = items.length;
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
	const { report, summary, hosts } = await discoverMachine();
	const settings = readSettings();
	const main = mainRoute(settings);
	const contextWindow = settings.connections.find((c) => c.id === main?.connection)?.capabilities?.contextWindow;
	const plans = planInteropReview(report, contextWindow ? { contextWindow } : {});
	io.rl.clearScreen();
	for (const line of summary) io.out.write(`${line}\n`);
	if (!io.rl.interactive) {
		for (const plan of plans)
			io.out.write(`${sanitizeMultilineDisplayText(redactSecretString(renderInteropAdoptionPlan(plan)), true).text}\n`);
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
	await offerComputers(wizard, hosts);
}
