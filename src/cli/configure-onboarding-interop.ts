// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import chalk from "chalk";
import { readSettings } from "../core/config.js";
import { mainRoute } from "../core/route-layers.js";
import type { AdoptionKind, InteropAdoptionPlan, InteropAgentId, InteropReport } from "../domains/interop/index.js";
import {
	applyInteropAdoption,
	detectInteropAgents,
	interopAgentKind,
	interopContext,
	planInteropReview,
	renderInteropAdoptionPlan,
	requiresSeparateReview,
} from "../domains/interop/index.js";
import { EMPTY_CAPABILITIES, resolveModelCapabilities } from "../domains/providers/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { redactUrlCredentials } from "../lib/secrets/redaction.js";
import { railPrefix } from "./configure-connection.js";
import type { OnboardingStreams, Wizard } from "./configure-onboarding-state.js";
import { discoverMachine } from "./discover-machine.js";
import { createInstallPresenter } from "./install-presenter.js";
import { canSelect, promptSelect, type SelectOptions } from "./select.js";

type Entry = InteropAdoptionPlan["entries"][number];
type Version = { plan: InteropAdoptionPlan; host: InteropAgentId; entry: Entry };
type Item = { versions: Version[]; chosen: number; separate: boolean; recommended: boolean };
type Action = number | "recommended" | "import" | "skip";
type ImportWizard = Pick<Wizard, "select" | "presenter" | "rail" | "input" | "output" | "host"> &
	Partial<Pick<Wizard, "answer">>;

const KINDS: ReadonlyArray<AdoptionKind> = ["skill", "agent", "prompt", "instructions", "mcp", "hook", "plugin"];
const hostName = (id: InteropAgentId) => interopAgentKind(id)?.label ?? id;
const nounOf = (kind: AdoptionKind) => (kind === "mcp" ? "MCP server" : kind);
const activeOf = (item: Item) => item.versions[item.chosen] ?? (item.versions[0] as Version);
const asInstall = (entry: Entry): Entry => (entry.action === "install" ? entry : { ...entry, action: "install" });

function subjectOf(entry: Entry): string {
	const name = sanitizeCallTargetText(entry.item.name);
	const target = entry.server
		? entry.server.url !== undefined
			? redactUrlCredentials(entry.server.url)
			: [entry.server.command, ...entry.server.args].join(" ")
		: (entry.hooks?.map((h) => h.argv.slice(2).join(" ")).join("; ") ?? "");
	return target ? `${name}: ${sanitizeCallTargetText(target)}` : name;
}

function whyNot(entry: Entry): string {
	const { item } = entry;
	if (/^(?:Different copies|Left out of recommendations)/u.test(entry.reason)) return entry.reason;
	if (item.scope !== "user") return "project scope stays untrusted until enabled";
	if (item.kind === "plugin") return "plugin bundle";
	if (item.enabled === false) return "disabled in source agent";
	if (item.plugin || item.marketplace) return "from a plugin or marketplace";
	if (item.usageCount === 0) return "unused in source agent";
	return entry.omitted?.length ? `omits ${entry.omitted.length} executable or non-text file(s)` : entry.reason;
}

function hintOf(item: Item): string {
	const { entry } = activeOf(item);
	const also = entry.alsoFrom?.length ? `also in ${entry.alsoFrom.map(hostName).join(", ")}` : "";
	const alts = item.versions.filter((_, i) => i !== item.chosen).map((v) => hostName(v.host));
	const diff = alts.length ? `different version in ${alts.join(", ")}; open to choose one` : "";
	const cost = interopContext([asInstall(entry)]);
	const lead = item.separate
		? `${entry.item.kind === "hook" ? "runs shell commands" : entry.item.kind === "mcp" ? "starts server or connects remotely" : "loaded every session"}; separate review`
		: entry.recommendation
			? `recommended: ${entry.recommendation}`
			: `not recommended: ${whyNot(entry)}`;
	return [lead, also, diff, cost].filter(Boolean).join("; ");
}

function safePlanText(plan: InteropAdoptionPlan, verbose = false): string {
	return plan.entries.reduce(
		(text, e) => {
			const url = e.server?.url;
			return url ? text.replaceAll(url, redactUrlCredentials(url)) : text;
		},
		renderInteropAdoptionPlan(plan, { verbose }),
	);
}

function boundHeading(lines: string[], hosted: boolean): string[] {
	if (!hosted || lines.length <= 36) return lines;
	const chunks = lines.slice(0, 4);
	let buf = "";
	for (const line of lines.slice(4)) {
		const next = buf ? `${buf}\n${line}` : line;
		if (next.length > 3800 && buf) {
			chunks.push(buf);
			buf = line;
		} else buf = next;
	}
	if (buf) chunks.push(buf);
	return chunks.slice(0, 36);
}

function collectItems(plans: ReadonlyArray<InteropAdoptionPlan>): { items: Item[]; leftOut: number } {
	const byHost = new Map(plans.map((p) => [p.host, p]));
	const items: Item[] = [];
	let leftOut = 0;
	for (const plan of plans) {
		leftOut += plan.entries.filter((e) => e.action === "skip" && !e.installed).length;
		for (const kind of KINDS) {
			for (const entry of plan.entries) {
				if (entry.action !== "install" || entry.item.kind !== kind) continue;
				const separate = requiresSeparateReview(entry);
				items.push({
					versions: [
						{ plan, host: plan.host, entry },
						...(entry.alternatives ?? []).map((a) => ({
							plan: byHost.get(a.host) ?? { ...plan, host: a.host, entries: [] },
							host: a.host,
							entry: a.entry,
						})),
					],
					chosen: 0,
					separate,
					recommended: !separate && entry.recommendation !== undefined,
				});
			}
		}
	}
	return { items, leftOut };
}

function applyItems(wizard: ImportWizard, batch: ReadonlyArray<Item>, diagnostics: string[]): number {
	const byHost = new Map<InteropAgentId, { plan: InteropAdoptionPlan; entries: Entry[] }>();
	for (const item of batch) {
		const { plan, host, entry } = activeOf(item);
		const bucket = byHost.get(host);
		if (bucket) bucket.entries.push(asInstall(entry));
		else byHost.set(host, { plan, entries: [asInstall(entry)] });
	}
	let total = 0;
	for (const { plan, entries } of byHost.values()) {
		const applied = applyInteropAdoption({ ...plan, entries }, true);
		for (const id of applied.installed) {
			total += 1;
			wizard.presenter.completedStep(`imported ${id}`);
		}
		for (const d of applied.diagnostics) {
			wizard.presenter.warn(d);
			diagnostics.push(d);
		}
	}
	return total;
}

export async function offerFirstRunInteropImport(
	wizard: ImportWizard,
	options: {
		report?: InteropReport;
		contextWindow?: number;
		summary?: ReadonlyArray<string>;
		userOnly?: boolean;
		diagnostics?: string[];
	} = {},
): Promise<number> {
	let plans: InteropAdoptionPlan[];
	try {
		const report = options.report ?? (await detectInteropAgents({ inventory: true }));
		plans = planInteropReview(report, {
			userOnly: options.userOnly ?? true,
			scope: "user",
			...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
		});
	} catch {
		return 0;
	}
	const { items: remaining, leftOut } = collectItems(plans);
	if (remaining.length === 0) return 0;

	const ask = <T>(opts: Pick<SelectOptions<T>, "heading" | "choices" | "initialIndex" | "backLabel">) =>
		wizard.select<T>({
			...opts,
			railPrefix: wizard.rail,
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});
	const selected = new Set<Item>();
	const diagnostics = options.diagnostics ?? [];
	let cursor: number | undefined;
	let installed = 0;

	while (remaining.length > 0) {
		const recommended = remaining.filter((i) => i.recommended);
		const picked = remaining.filter((i) => selected.has(i));
		const recCost = interopContext(recommended.map((i) => activeOf(i).entry));
		const selCost = interopContext(picked.map((i) => asInstall(activeOf(i).entry)));
		const choices: Array<{ value: Action; label: string; hint?: string }> = remaining.map((item, i) => {
			const { host, entry } = activeOf(item);
			const noun = nounOf(entry.item.kind as AdoptionKind);
			const ver = item.versions.length > 1 ? ` · ${item.versions.length} versions` : "";
			const label = item.separate
				? `Review ${hostName(host)}: ${noun} (${subjectOf(entry)})`
				: `${selected.has(item) ? "[x]" : "[ ]"} ${hostName(host)}: 1 ${noun} (${subjectOf(entry)}${ver})`;
			return { value: i, label, hint: hintOf(item) };
		});
		const skip = {
			value: "skip" as const,
			label: "Skip for now",
			hint: "reopen in Settings > Workspace or /hub interop",
		};
		if (picked.length > 0) {
			choices.push(
				{
					value: "import",
					label: `Import selected (${picked.length})`,
					hint: [selCost, "keeps source folders untouched"].filter(Boolean).join("; "),
				},
				skip,
			);
		} else {
			choices.push(skip);
			if (recommended.length > 0)
				choices.push({
					value: "recommended",
					label: `Import recommended (${recommended.length})`,
					hint: [recCost, "keeps source folders untouched"].filter(Boolean).join("; "),
				});
		}
		const result = await ask<Action>({
			heading: [
				"",
				chalk.bold("Import your existing setup"),
				...(options.summary ?? []),
				"Text-only items keep source folders untouched. Hooks, MCP servers, and handbooks need separate review.",
				...(recommended.length > 0
					? [`Recommended (${recommended.length})${recCost ? `: ${recCost}` : ""}. Enter imports recommended; Esc skips.`]
					: []),
				...(leftOut > 0
					? [`Left out: ${leftOut} ${leftOut === 1 ? "item" : "items"} (duplicates, already covered, or non-text).`]
					: []),
				"Reopen later via `pancode configure --section workspace` or `/hub interop`.",
			],
			choices,
			initialIndex:
				cursor !== undefined
					? Math.min(cursor, choices.length - 1)
					: recommended.length > 0
						? remaining.length + 1
						: remaining.length,
			backLabel: "skip",
		});
		if (result.kind !== "selected" || result.value === "skip") break;
		if (result.value === "recommended" || result.value === "import") {
			installed += applyItems(wizard, result.value === "recommended" ? recommended : picked, diagnostics);
			break;
		}
		const item = remaining[result.value];
		if (!item) continue;
		if (item.separate) {
			const ver = activeOf(item);
			const single: InteropAdoptionPlan = { ...ver.plan, entries: [asInstall(ver.entry)] };
			const name = sanitizeCallTargetText(ver.entry.item.name);
			const review = await ask<boolean>({
				heading: boundHeading(
					[
						"",
						chalk.bold(`Review ${hostName(ver.host)} ${nounOf(ver.entry.item.kind as AdoptionKind)}: ${name}`),
						...safePlanText(single, true).split("\n").map(sanitizeCallTargetText),
					],
					wizard.host !== undefined,
				),
				choices: [
					{ value: true, label: `Import ${name}`, hint: "writes only this reviewed item" },
					{ value: false, label: "Back", hint: "return without importing" },
				],
				initialIndex: 1,
				backLabel: "back",
			});
			if (review.kind === "quit") break;
			if (review.kind === "selected" && review.value && applyItems(wizard, [item], diagnostics) > 0) {
				installed += 1;
				remaining.splice(result.value, 1);
				cursor = remaining.length > 0 ? Math.min(result.value, remaining.length - 1) : undefined;
			} else cursor = result.value;
			continue;
		}
		if (item.versions.length > 1) {
			const pick = await ask<number | "clear">({
				heading: [
					"",
					chalk.bold(`Choose one version of ${sanitizeCallTargetText((item.versions[0] as Version).entry.item.name)}`),
					"Different versions share this name. Choosing one excludes the others.",
				],
				choices: [
					...item.versions.map((v, idx) => ({
						value: idx as number | "clear",
						label: `${hostName(v.host)}: ${sanitizeCallTargetText(v.entry.item.name)}${idx === 0 ? "" : " (different version)"}`,
						hint: [
							v.entry.recommendation ?? whyNot(v.entry),
							interopContext([asInstall(v.entry)]),
							sanitizeCallTargetText(v.entry.item.path),
						]
							.filter(Boolean)
							.join("; "),
					})),
					{ value: "clear" as const, label: "Do not import either", hint: "return without importing" },
				],
				initialIndex: selected.has(item) ? item.chosen : 0,
				backLabel: "back",
			});
			if (pick.kind === "quit") break;
			if (pick.kind === "selected" && typeof pick.value === "number") {
				item.chosen = pick.value;
				selected.add(item);
				cursor = remaining.length;
			} else if (pick.kind === "selected") {
				item.chosen = 0;
				selected.delete(item);
				cursor = result.value;
			} else cursor = result.value;
			continue;
		}
		if (selected.delete(item)) cursor = result.value;
		else {
			selected.add(item);
			cursor = remaining.length;
		}
	}

	if (installed > 0) wizard.answer?.("Imported", `${installed} item${installed === 1 ? "" : "s"}`);
	return installed;
}

export async function runWorkspaceInteropImport(io: {
	streams: OnboardingStreams;
	out: NodeJS.WritableStream;
	ok?: (text: string) => void;
	warn?: (text: string) => void;
	clearScreen?: () => void;
}): Promise<void> {
	const { report, summary } = await discoverMachine();
	const settings = readSettings();
	const main = mainRoute(settings);
	const connection = main ? settings.connections.find((e) => e.id === main.connection) : undefined;
	const model = main?.model ?? connection?.defaultModel ?? null;
	const cw = connection
		? resolveModelCapabilities(
				{
					connection,
					runtime: getRuntimeRegistry().get(connection.runtime),
					capabilities: EMPTY_CAPABILITIES,
					probeCapabilities: null,
					probeModelCapabilities: null,
					probeModelId: model,
				},
				model,
				null,
			).contextWindow
		: 0;
	const contextWindow = cw > 0 ? cw : undefined;
	const plans = planInteropReview(report, {
		scope: "user",
		...(contextWindow !== undefined ? { contextWindow } : {}),
	});
	const { items, leftOut } = collectItems(plans);
	if (!canSelect(io.streams.in as NodeJS.ReadStream, io.streams.out as NodeJS.WriteStream)) {
		for (const line of summary) io.out.write(`${line}\n`);
		let printed = 0;
		for (const plan of plans) {
			if (!plan.entries.some((e) => e.action === "install")) continue;
			printed += 1;
			io.out.write(`\n${safePlanText(plan)}\n`);
		}
		io.out.write(
			printed === 0
				? `Nothing new to import${leftOut > 0 ? ` (${leftOut} left out)` : ""}.\n`
				: "\nRun `pancode interop adopt <host>` on a terminal to import any of these.\n",
		);
		return;
	}
	if (items.length === 0) {
		io.ok?.(
			`Nothing new to import${leftOut > 0 ? ` (${leftOut} left out)` : ""}.${summary.length ? ` ${summary.join(" ")}` : ""}`,
		);
		return;
	}
	io.clearScreen?.();
	const presenter = createInstallPresenter({ stream: io.out });
	const diagnostics: string[] = [];
	const installed = await offerFirstRunInteropImport(
		{
			select: promptSelect,
			presenter,
			rail: railPrefix(presenter.isPlain()),
			input: io.streams.in as NodeJS.ReadStream,
			output: io.streams.out as NodeJS.WriteStream,
		},
		{ report, ...(contextWindow !== undefined ? { contextWindow } : {}), summary, userOnly: false, diagnostics },
	);
	if (diagnostics.length > 0) io.warn?.(diagnostics.join("; "));
	else if (installed > 0) io.ok?.(`Imported ${installed} item${installed === 1 ? "" : "s"}`);
}
