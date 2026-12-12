// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../../core/config.js";
import { mainRoute } from "../../core/route-layers.js";
import {
	ADOPTION_KINDS,
	applyInteropAdoption,
	detectInteropAgents,
	INHERITED_PROJECT_CONTEXT,
	type InteropAdoptionPlan,
	type InteropAgentId,
	type InteropContract,
	type InteropReport,
	interopAgentKind,
	interopContext,
	peerModeCapabilities,
	planInteropReview,
	renderInteropAdoptionPlan,
	renderProposalEntry,
	requiresSeparateReview,
} from "../../domains/interop/index.js";
import type { OverlayHandle, TUI } from "../../engine/tui.js";
import { sanitizeMultilineDisplayText } from "../../lib/call-target/call-target.js";
import type { SlashCommandContext } from "../../session-control/slash-command-types.js";
import { displaySafe } from "../display-safe.js";
import { dateLocal } from "../format-time.js";
import { chip, chipRow, commandBlock, pancodeTheme, titleRow } from "../theme/index.js";
import { type ListOverlayHandle, openListOverlay } from "./list-overlay.js";
import { detailWithHead, type ListOverlayItem } from "./list-overlay-model.js";

type Surface = NonNullable<SlashCommandContext["interop"]>;
type Entry = InteropAdoptionPlan["entries"][number];
type Choice = { host: InteropAgentId; entry: Entry };

export function interopOverlaySurface(
	interop: InteropContract,
	notify: (level: "success" | "warning", text: string) => void,
): Surface {
	return {
		report: () => interop.lastReport(),
		refresh: () => interop.detect({ inventory: true }),
		proposals: () => {
			const report = interop.lastReport();
			return report ? interop.proposals(report) : [];
		},
		configured: () => interop.configured(),
		accept: (kind) => {
			const result = interop.accept([kind]);
			for (const id of result.wired) notify("success", `delegation agent ${id} added`);
			for (const diagnostic of result.diagnostics) notify("warning", diagnostic);
		},
		decline: (kind) => interop.decline([kind]),
	};
}

function row(id: string, group: string, title: string, summary: string, detail: () => string[]): ListOverlayItem {
	const [lead, text] = displaySafe([title, summary] as const);
	return {
		id,
		group,
		label: `${lead} ${text}`,
		cells: { lead, text },
		...detailWithHead((width) => {
			const theme = pancodeTheme();
			return {
				head: [titleRow(theme, lead, width, { meta: group })],
				rest: detail().flatMap((value) =>
					sanitizeMultilineDisplayText(value, true)
						.text.split("\n")
						.flatMap((line) => commandBlock(theme, line, width)),
				),
			};
		}),
	};
}

function agentRows(surface: Surface | undefined, report: InteropReport | null): ListOverlayItem[] {
	const configured = surface?.configured() ?? [];
	const proposals = surface?.proposals() ?? [];
	const rows: ListOverlayItem[] = [];
	const connections = readSettings().connections;
	const modes = (id: string) => {
		const record = report?.agents.find((agent) => agent.kind === id);
		const kind = record && interopAgentKind(record.kind);
		if (!kind || !record) return [];
		return peerModeCapabilities(kind, record, {
			configuredAcp: configured.some((agent) => agent.id === id),
			configuredConnections: connections,
		}).map((mode) => `${mode.mode}: ${mode.status}. ${mode.reason}. Next: ${mode.setupAction}`);
	};
	for (const agent of report?.agents ?? []) {
		const inventory = agent.inventory;
		if (!inventory || (!inventory.items.length && !inventory.diagnostics.length)) continue;
		const label = interopAgentKind(agent.kind)?.label ?? agent.kind;
		const counts = new Map<string, number>();
		for (const item of inventory.items) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
		const summary = [...counts].map(([kind, n]) => `${n} ${kind}`).join(", ") || "incomplete scan";
		rows.push(
			row(`inventory:${agent.kind}`, "Inventory", label, summary, () => [
				"Press i to review items across agents. Matching copies appear once.",
				...inventory.items.map((item) => `${item.scope} ${item.kind}: ${item.name}`),
				...inventory.diagnostics,
			]),
		);
	}
	for (const proposal of proposals) {
		rows.push(
			row(
				`proposal:${proposal.kind}`,
				"Proposed",
				proposal.label,
				[proposal.entry.command, ...proposal.entry.args].join(" "),
				() => [
					"a connects this peer. x declines until its binary path or version changes.",
					renderProposalEntry(proposal),
					`Project context: ${INHERITED_PROJECT_CONTEXT}. The peer gets your task, not the project projection.`,
					"PanCode mediates reported permission requests but may not see all of the peer's tools.",
					...(proposal.needsNetworkInstall ? ["The pinned adapter is unverified. npx may fetch it on first use."] : []),
					...modes(proposal.kind),
				],
			),
		);
	}
	for (const agent of configured) {
		const command = [agent.command, ...agent.args].join(" ");
		rows.push(
			row(`connected:${agent.id}`, "Connected", agent.id, command, () => [
				`/run acp:${agent.id} <task>`,
				command,
				...modes(agent.id),
			]),
		);
	}
	for (const record of report?.agents ?? []) {
		const kind = interopAgentKind(record.kind);
		if (
			!kind?.binaryNames.length ||
			configured.some((agent) => agent.id === kind.id) ||
			proposals.some((p) => p.kind === kind.id)
		)
			continue;
		const declined = surface?.report()?.agents.find((agent) => agent.kind === kind.id)?.decision === "declined";
		const group = declined ? "Declined" : record.presence === "absent" ? "Not installed" : "Detected";
		const text = record.binary ?? (record.presence === "absent" ? "Not on PATH" : "Presence unknown");
		rows.push(
			row(`peer:${kind.id}`, group, kind.label, text, () => [
				text,
				...(record.version ? [`Version ${record.version}`] : []),
				...(declined
					? [`Declined ${record.decidedAt ? dateLocal(record.decidedAt) : ""}. Offered again if the binary changes.`]
					: []),
				...(!kind.acp ? ["No ACP delegation adapter."] : []),
				...modes(kind.id),
			]),
		);
	}
	return rows;
}

export function openInteropOverlay(tui: TUI, ctx: SlashCommandContext, onClose: () => void): OverlayHandle {
	const surface = ctx.interop;
	let report = surface?.report() ?? null;
	let scope: InteropAdoptionPlan["scope"] = "user";
	let filter = -1;
	let closed = false;
	let source = "";
	let review: Choice[] = [];
	let versions: Choice[] = [];
	const approvals = new Map<string, Choice[]>();
	const label = (host: InteropAgentId) => interopAgentKind(host)?.label ?? host;
	const cwd = process.cwd();
	const plan = ({ host, entry }: Choice): InteropAdoptionPlan => ({ host, entries: [entry], scope, cwd });
	const reset = () => {
		review = [];
		versions = [];
		approvals.clear();
		handle.setItems(agentRows(surface, report));
		if (source) handle.selectById(source);
	};
	const showReview = () => {
		approvals.clear();
		const rows: ListOverlayItem[] = [];
		const recommended = review.filter(({ entry }) => entry.recommendation && !requiresSeparateReview(entry));
		if (!versions.length && recommended.length) {
			approvals.set("recommended", recommended);
			rows.push(
				row(
					"recommended",
					"Recommended",
					`Import ${recommended.length} across agents`,
					interopContext(recommended.map((c) => c.entry)),
					() => recommended.map(({ entry, host }) => `${label(host)}: ${entry.item.name}. ${entry.recommendation}`),
				),
			);
		}
		(versions.length ? versions : review).forEach((choice, index) => {
			const { host, entry } = choice;
			const id = `${versions.length ? "version" : "item"}:${index}`;
			const group = entry.action === "skip" ? "Skipped" : entry.recommendation ? "Recommended" : "Review individually";
			if (entry.action === "install" && (versions.length || !requiresSeparateReview(entry))) approvals.set(id, [choice]);
			const also = entry.alsoFrom?.map(label).join(", ");
			const note = also ? `Also in ${also}${entry.alternatives?.length ? ", different version" : ""}.` : "";
			rows.push(
				row(id, group, entry.item.name, `${label(host)}: ${entry.item.kind} ${note}`, () => [
					entry.recommendation ?? entry.reason,
					note,
					interopContext([entry]),
					...(entry.alternatives?.length ? ["Press i to compare versions. Import one only."] : []),
					renderInteropAdoptionPlan(plan(choice), { verbose: true }),
					...(versions.length && !requiresSeparateReview(entry)
						? Object.entries(entry.files ?? {})
								.filter(([file]) => file.endsWith(".md"))
								.map(([, text]) => text)
						: []),
				]),
			);
		});
		handle.clearFilter();
		handle.setItems(rows);
		if (rows[0]) handle.selectById(rows[0].id);
		handle.openDetail();
	};
	const back = () => {
		if (!versions.length) return reset();
		versions = [];
		showReview();
	};
	const open = ({ id }: ListOverlayItem) => {
		if (id.startsWith("inventory:") && report) {
			source = id;
			const kind = ADOPTION_KINDS[filter];
			const routing = ctx.getRouting?.() ?? readSettings();
			const route = mainRoute(routing);
			const contextWindow = routing.connections.find((c) => c.id === route?.connection)?.capabilities?.contextWindow;
			const plans = planInteropReview(report, {
				cwd,
				scope,
				...(kind ? { kind } : {}),
				...(contextWindow ? { contextWindow } : {}),
			});
			review = plans.flatMap(({ host, entries }) =>
				entries.filter((entry) => !kind || entry.item.kind === kind).map((entry) => ({ host, entry })),
			);
			if (!review.length) return ctx.notice("info", "Nothing to review for this kind.");
		} else {
			if (!id.startsWith("item:")) return;
			const choice = review[Number(id.slice(5))];
			if (choice?.entry.action !== "install") return;
			versions = [choice, ...(choice.entry.alternatives ?? [])];
		}
		showReview();
	};
	const decide = ({ id }: ListOverlayItem, action: "accept" | "decline") => {
		const candidate = surface?.proposals().find((p) => `proposal:${p.kind}` === id);
		if (!candidate) return;
		surface?.[action](candidate.kind);
		reset();
	};
	const handle: ListOverlayHandle = openListOverlay(tui, {
		markerId: "interop",
		title: "Local coding agents",
		items: agentRows(surface, report),
		filterable: true,
		explicitSearch: true,
		layout: "split",
		emptyMessage: "No local coding agents detected.",
		status: (width) =>
			chipRow(
				pancodeTheme(),
				[
					chip(pancodeTheme(), `Import to ${scope}`),
					chip(pancodeTheme(), ADOPTION_KINDS[filter] ?? "all kinds"),
					review.length ? "Review across all agents" : "Sources stay unchanged",
				],
				width,
			),
		globalHints: [
			{ key: "s", verb: "scope" },
			{ key: "c", verb: "kinds" },
		],
		globalActions: {
			s: () => {
				scope = scope === "user" ? "project" : "user";
				reset();
				ctx.notice("info", `Adoption destination: ${scope}.`);
			},
			c: () => {
				filter = filter + 1 === ADOPTION_KINDS.length ? -1 : filter + 1;
				reset();
				ctx.notice("info", `Adoption kind: ${ADOPTION_KINDS[filter] ?? "all"}.`);
			},
		},
		onBack: { active: () => !!review.length, back },
		hints: (item) => {
			const id = item?.id ?? "";
			if (id.startsWith("proposal:"))
				return [
					{ key: "a", verb: "connect" },
					{ key: "x", verb: "decline" },
				];
			if (id.startsWith("inventory:")) return [{ key: "i", verb: "review imports" }];
			if (!review.length) return [];
			return [
				...(approvals.has(id) ? [{ key: "y", verb: id === "recommended" ? "import recommended" : "import this" }] : []),
				...(id.startsWith("item:") && review[Number(id.slice(5))]?.entry.action === "install"
					? [{ key: "i", verb: "open review" }]
					: []),
				{ key: "b", verb: "back" },
			];
		},
		confirmActions: {
			x: {
				verb: "decline",
				label: (item) => item.cells?.lead ?? item.label,
				applies: (item) => item.id.startsWith("proposal:"),
			},
		},
		actions: {
			i: open,
			b: () => {
				if (review.length) back();
			},
			y: ({ id }) => {
				const choices = approvals.get(id);
				if (!choices) return;
				approvals.clear();
				for (const choice of choices) {
					const result = applyInteropAdoption(plan(choice), true);
					for (const installed of result.installed) ctx.notice("info", `Installed ${displaySafe(installed)}.`);
					for (const diagnostic of result.diagnostics) ctx.notice("warn", displaySafe(diagnostic));
				}
				reset();
			},
			a: (item) => decide(item, "accept"),
			x: (item) => decide(item, "decline"),
		},
		onClose: () => {
			closed = true;
			onClose();
		},
	});
	void (surface?.refresh?.() ?? detectInteropAgents({ inventory: true }))
		.then((fresh) => {
			if (!closed) {
				report = fresh;
				if (!review.length) reset();
			}
		})
		.catch((error) => {
			if (!closed)
				ctx.notice("warn", `Inventory unavailable: ${displaySafe(error instanceof Error ? error.message : String(error))}`);
		});
	return handle;
}
