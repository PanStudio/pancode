// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** `/routes`: who does what. Jobs, groups and their names come from `src/core/route-jobs.ts`. */

import type { PancodeSettings } from "../../core/config.js";
import {
	buildJobTable,
	commonPinLevel,
	JOB_SECTIONS,
	type JobLevel,
	type JobRow,
	type JobTable,
	jobOriginWords,
	jobPinWords,
	levelWords,
	type PinLevel,
} from "../../core/route-jobs.js";
import {
	attachRouteLayers,
	formatRouteEntry,
	type RouteSettingsView,
	routeLayersOf,
	routeOf,
	setRoute,
	setRoutes,
	type WritableRouteScope,
} from "../../core/route-layers.js";
import {
	buildRouteRow,
	findRoleSpec,
	formatRouteEntryText,
	planWithInferredMain,
	type RouteProbeState,
	type RouteRow,
	routeConnectionLookup,
	setupInUse,
	setupWords,
} from "../../core/route-rows.js";
import {
	agentRole,
	formatRouteTarget,
	MAIN_ROLE,
	parseRouteTable,
	ROLE_WANTS,
	type RoleSpec,
	type RoleWant,
	type RouteLayer,
	type RouteTable,
} from "../../core/routes.js";
import { dataClassWord } from "../../core/views/data-class-words.js";
import {
	type RouteSetPreview,
	type RouteSetPreviewAssignment,
	summarizeRouteSetDescription,
} from "../../core/views/route-set-preview.js";
import type { RouteBreakerView } from "../../domains/dispatch/contract.js";
import { createMeasuredRouteOrderer } from "../../domains/dispatch/index.js";
import {
	type ProvidersContract,
	planRoutes,
	type RouteInventoryAgent,
	type RoutePlan,
	routeTableOptions,
} from "../../domains/providers/index.js";
import { getRuntimeRegistry } from "../../domains/providers/registry.js";
import type { Component, OverlayHandle, TUI } from "../../engine/tui.js";
import {
	getKeybindings,
	getSelectPageIndex,
	matchesKey,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../../engine/tui.js";
import { localKey } from "../keyboard-owner.js";
import {
	buildResponsiveHint,
	cutRowWithEllipsis,
	type HintEntry,
	showPancodeOverlayFrame,
	windowRows,
} from "../overlay-frame.js";
import type { PancodeTheme } from "../theme/index.js";
import { chip, emptyState, GLYPH, padAnsi, pancodeTheme, positionRow, sectionRule } from "../theme/index.js";
import { appliesToLine, nextJobLevel } from "./model-scope.js";

interface RouteSources {
	getSettings: () => Readonly<PancodeSettings>;
	providers: ProvidersContract;
	agents?: (() => ReadonlyArray<RouteInventoryAgent>) | undefined;
	getRouteBreakers?: (() => ReadonlyArray<RouteBreakerView>) | undefined;
}

export interface RoutesNotice {
	readonly level: "info" | "success" | "warning" | "error";
	readonly text: string;
}

export interface OpenRoutesOverlayDeps extends RouteSources {
	level: JobLevel;
	onLevel: (level: JobLevel) => void;
	onPickModel: (job: JobRow) => void;
	onChanged: (level: RoutesNotice["level"], text: string) => void;
	onClose: () => void;
	/** What the write that led back here did. */
	notice?: RoutesNotice;
	/** The job or member to select on open. */
	initialRole?: string;
}

function rowOptionsFor(deps: RouteSources): RowOptions {
	const agents = deps.agents?.();
	return routeTableOptions(
		{
			settings: deps.getSettings(),
			statuses: deps.providers.list(),
			knowledgeBase: deps.providers.knowledgeBase,
			...(agents !== undefined ? { agents } : {}),
		},
		deps.getRouteBreakers?.(),
	);
}

/** The job table this session resolves right now. */
export function currentJobTable(deps: RouteSources, options: RowOptions = rowOptionsFor(deps)): JobTable {
	const settings = deps.getSettings();
	return buildJobTable(settings, {
		...options,
		connectionFor: routeConnectionLookup(
			settings.connections,
			(id) => deps.providers.getRuntime(id)?.tier ?? getRuntimeRegistry().get(id)?.tier,
		),
		orderMeasured: createMeasuredRouteOrderer(),
	});
}

/** What PanCode would pick here, with the inventory it picks from. */
export function currentRoutePlan(deps: RouteSources): RoutePlan {
	const settings = deps.getSettings();
	const registry = getRuntimeRegistry();
	const statuses = deps.providers.list();
	const agents = deps.agents?.() ?? [];
	return planWithInferredMain(settings, (main) =>
		planRoutes({
			settings,
			main,
			statuses,
			runtimeFor: (id) => deps.providers.getRuntime(id) ?? registry.get(id),
			...(agents.length > 0 ? { agents } : {}),
			knowledgeBase: deps.providers.knowledgeBase,
		}),
	);
}

interface SubMenuItem {
	readonly label: string;
	readonly detail?: string;
	readonly reason?: string;
	accepted?: boolean;
	apply: () => boolean;
}

type SubMenu = {
	readonly heading: string;
	readonly emptyMsg: string;
	readonly unit: string;
} & (
	| { readonly kind: "clear" | "plan"; readonly items: SubMenuItem[] }
	| { readonly kind: "use"; readonly items: (SubMenuItem & { readonly preview: RouteSetPreview })[] }
);

/** Probe states that keep a model from answering now; the others show on the detail line only. */
const TROUBLE: Partial<Record<RouteProbeState, string>> = {
	cooling: "cooling down",
	quota: "out of quota",
	unavailable: "unavailable",
};

const SCOPE_LABEL: Readonly<Record<WritableRouteScope, string>> = {
	session: "This session",
	team: "This team (the sessions it started, and their workers)",
	thread: "This thread",
	"project.local": "This folder (.pancode/settings.local.yaml)",
	project: "This folder, shared (.pancode/settings.yaml)",
	user: "Everywhere (user settings.yaml)",
};

const APPLY_HINTS: ReadonlyArray<HintEntry> = [
	{ key: "Enter", verb: "apply", critical: true },
	{ key: "Esc", verb: "back", critical: true },
];
const HINTS: Readonly<Record<"table" | "why" | "clear" | "use" | "plan", ReadonlyArray<HintEntry>>> = {
	// A narrow rail drops its first extras first, so the two that only inform lead.
	table: [
		{ key: "p", verb: "suggest" },
		{ key: "w", verb: "why" },
		{ key: "Enter", verb: "choose model", short: "choose", critical: true },
		{ key: "Tab", verb: "applies to", short: "level", critical: true },
		{ key: "Space", verb: "open group", short: "open" },
		{ key: "c", verb: "clear" },
		{ key: "u", verb: "Setups" },
		{ key: "Esc", verb: "close", critical: true },
	],
	why: [
		{ key: "w", verb: "table" },
		{ key: "Esc", verb: "back", critical: true },
	],
	plan: [
		{ key: "Enter", verb: "accept row", critical: true },
		{ key: "a", verb: "accept all" },
		{ key: "Esc", verb: "back", critical: true },
	],
	clear: APPLY_HINTS,
	use: APPLY_HINTS,
};

const errMsg = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const plainLine = (text: string): string =>
	stripTerminalSequences(text)
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim();

const SIDE_GROUP: RoleSpec = {
	id: "side",
	group: "side",
	wants: "fast",
	verbs: ["chat"],
	tools: false,
	images: false,
	fallsBackToMain: false,
};

type RowOptions = ReturnType<typeof routeTableOptions>;

function routeSetPreviews(
	settings: Readonly<PancodeSettings>,
	options: RowOptions,
	active: string | null,
	level: JobLevel,
): RouteSetPreview[] {
	const layers = routeLayersOf(settings);
	const session = layers.find((layer) => layer.scope === level);
	const wider = layers.filter((layer) => layer.scope !== level && layer.scope !== "call");
	const saved = wider.find((layer) => layer.set)?.set?.name;
	const agent = (id: string, fallback: RoleWant) =>
		agentRole(id, options.agents?.find((item) => item.id === id)?.wants ?? fallback);
	const roles: ReadonlyArray<{ spec: RoleSpec; optional: boolean }> = [
		{ spec: MAIN_ROLE, optional: false },
		{ spec: agent("coder", "balanced"), optional: false },
		{ spec: agent("reviewer", "balanced"), optional: false },
		{ spec: agent("scout", "fast"), optional: false },
		{ spec: SIDE_GROUP, optional: true },
		{ spec: agent("architect", "deep"), optional: true },
	];
	const orderMeasured = createMeasuredRouteOrderer();
	const empty: RouteTable = { routes: {}, tasks: {} };
	const own = session?.table ?? empty;
	const names: (string | null)[] = Object.keys(settings.routeSets ?? {});
	if (session?.set) names.unshift(null);

	return names.map((name): RouteSetPreview => {
		const parsed = name === null ? null : parseRouteTable(settings.routeSets[name]);
		const table = parsed?.table ?? empty;
		const set = name === null ? undefined : { name, table };
		// Never attach simulated layers to the live settings or even its routes object (#97). buildRouteRow
		// runs the same resolver, trust checks, default-model lookup and measured order as the main table.
		const view = (pins: RouteTable): RouteSettingsView => {
			const snapshot = { connections: settings.connections };
			const layer: RouteLayer = { scope: level, table: pins, ...(set ? { set } : {}) };
			attachRouteLayers(snapshot, [layer, ...wider]);
			return snapshot;
		};
		const preview = view(set ? empty : own);
		const assignments: RouteSetPreviewAssignment[] = [];
		for (const { spec, optional } of roles) {
			const row = buildRouteRow(preview, spec, { unusable: options.unusable, orderMeasured });
			if (
				optional &&
				row.status !== "routed" &&
				!Object.hasOwn(table.routes, spec.id) &&
				!(spec.group === "agents" && Object.hasOwn(table.routes, `agents.${spec.wants}`))
			) {
				continue;
			}
			assignments.push({
				role: spec.id,
				targetText: plainLine(row.targetText),
				status: row.status,
				fallbacksCount: row.fallbacks.length,
				fromSet: row.origin?.scope === level && row.origin.set === name,
				viaKey: row.origin?.key ?? null,
			});
		}

		const keys = Object.keys(table.routes);
		const tasks = Object.keys(table.tasks);
		const shadowed = keys.filter((key) => Object.hasOwn(own.routes, key));
		if (set && session) {
			// A more specific pin can also take a role from a group, e.g. coder from agents.balanced.
			// Ask the resolver rather than guessing whether the pin or the group's target is usable.
			const pinned = view(own);
			for (const key of Object.keys(own.routes)) {
				if (Object.hasOwn(table.routes, key) || key === "agents" || key === "side") continue;
				const group = ROLE_WANTS.find((want) => key === `agents.${want}`);
				const spec =
					roles.find((entry) => entry.spec.id === key)?.spec ??
					(group ? agentRole(key, group) : findRoleSpec(key, options.agents));
				const winner = (source: RouteSettingsView) =>
					routeOf(source, spec, options.unusable).steps.find((step) => step.skipped === null);
				const before = winner(preview);
				if (before?.scope !== level || before.set !== name) continue;
				const after = winner(pinned);
				if (after?.scope === level && after.key === key && !after.set) shadowed.push(key);
			}
			for (const job of tasks) if (Object.hasOwn(own.tasks, job)) shadowed.push(`task.${job}`);
		}
		return {
			name: name ?? "No Setup",
			active: name !== null && name === active,
			isClear: name === null,
			description: summarizeRouteSetDescription(parsed, saved),
			descriptionSource: parsed?.description ? "explicit" : "auto",
			assignments,
			extraKeys: [
				...keys.filter((key) => !assignments.some((row) => row.role === key)),
				...tasks.map((job) => `task.${job}`),
			],
			shadowedBySession: shadowed,
		};
	});
}

function modelRows(theme: PancodeTheme, width: number, assignments: readonly RouteSetPreviewAssignment[]): string[] {
	const columns = width >= 88 ? 2 : 1;
	const cellWidth = columns === 2 ? Math.floor((width - 2) / 2) : width;
	const cells = assignments.map((row) => {
		const label = theme.fg(row.fromSet ? "body" : "annotation", row.role.padEnd(9));
		const color =
			row.status === "unrouted" ? "warning" : row.status === "off" || !row.fromSet ? "annotation" : "activeModelIdentity";
		const suffix = row.fallbacksCount ? theme.fg("annotation", ` (+${row.fallbacksCount})`) : "";
		const room = Math.max(1, cellWidth - visibleWidth(label) - 2 - visibleWidth(suffix));
		const target = truncateToWidth(row.targetText, room, GLYPH.ellipsis);
		return padAnsi(`${label}  ${theme.fg(color, target)}${suffix}`, cellWidth, GLYPH.ellipsis);
	});
	if (columns === 1) return cells;
	const rows: string[] = [];
	for (let i = 0; i < cells.length; i += 2) rows.push(`${cells[i]}  ${cells[i + 1] ?? ""}`);
	return rows;
}

function previewLines(theme: PancodeTheme, width: number, height: number, preview: RouteSetPreview): string[] {
	const models = modelRows(theme, width, preview.assignments);
	const lines: string[] = [];
	const warn = preview.shadowedBySession.length > 0;
	const budget = height - Number(warn);
	const fullTitle = budget >= models.length + 2;
	const title = plainLine(preview.name);
	if (fullTitle) {
		const inherited = !preview.isClear && preview.assignments.some((row) => !row.fromSet && row.status === "routed");
		lines.push(sectionRule(theme, width, title, inherited && width >= 48 ? { meta: "dim = inherited" } : {}));
	}
	// On short docks fold the title into the description before giving up a model row. Keep warnings visible.
	const also = preview.extraKeys.length > 0 && budget - lines.length >= models.length + 2;
	if (budget > 1) {
		const spare = budget - lines.length - models.length - Number(also);
		const descriptionRows = Math.min(2, Math.max(1, spare));
		let prefix = "";
		if (!fullTitle) {
			prefix = `${theme.fg("border", GLYPH.rule.repeat(2))} `;
			if (visibleWidth(title) < width / 2) prefix += `${theme.fg("heading", title)} ${GLYPH.sep} `;
		}
		const text = truncateToWidth(preview.description, width * descriptionRows, GLYPH.ellipsis);
		const wrapped = wrapTextWithAnsi(`${prefix}${theme.fg("body", text)}`, width);
		if (wrapped.length > descriptionRows) {
			const last = descriptionRows - 1;
			lines.push(...wrapped.slice(0, last), cutRowWithEllipsis(wrapped[last] ?? "", width));
		} else lines.push(...wrapped);
	}
	lines.push(...models.slice(0, Math.max(0, budget - lines.length)));
	if (also) lines.push(theme.fg("annotation", `Also sets: ${plainLine(preview.extraKeys.join(", "))}`));
	if (warn) {
		const label = width >= 36 ? "Your own pins stay for" : "Pinned";
		lines.push(theme.fg("warning", `${label}: ${plainLine(preview.shadowedBySession.join(", "))}`));
	}
	return lines.map((line) => truncateToWidth(line, width, GLYPH.ellipsis));
}

class RoutesOverlayView implements Component {
	private table: JobTable = { jobs: [], rows: [], covered: 0, off: 0, unrouted: 0, models: 0 };
	private level: JobLevel;
	/** What the last write did. The list covers the notice bar, so it says it here too. */
	private notice: RoutesNotice | null;
	private readonly open = new Set<string>();
	private selectedIndex = 0;
	private subIndex = 0;
	private showWhy = false;
	private subMenu: SubMenu | null = null;
	private bodyRows = 12;
	private usePageRows = 3;
	private rowOptions: RowOptions = { unusable: () => null };

	constructor(
		private readonly deps: OpenRoutesOverlayDeps,
		private readonly requestRender: () => void,
	) {
		this.level = deps.level;
		this.notice = deps.notice ?? null;
		this.reload(deps.initialRole);
	}

	setBodyRows(rows: number): void {
		this.bodyRows = Math.max(4, rows);
	}

	reload(preferredRole = this.selectedJob()?.id): void {
		this.rowOptions = rowOptionsFor(this.deps);
		this.table = currentJobTable(this.deps, this.rowOptions);
		const group = this.table.jobs.find((job) => job.members.some((member) => member.id === preferredRole));
		if (group !== undefined) this.open.add(group.id);
		const items = this.items();
		const index = items.findIndex((job) => job.id === preferredRole);
		this.selectedIndex = Math.max(0, Math.min(index >= 0 ? index : this.selectedIndex, items.length - 1));
	}

	private say(level: RoutesNotice["level"], text: string): void {
		this.notice = { level, text };
		this.deps.onChanged(level, text);
	}

	/** The jobs on screen: every group, and the members of the ones opened in place. */
	private items(): JobRow[] {
		return this.table.jobs.flatMap((job) => (this.open.has(job.id) ? [job, ...job.members] : [job]));
	}

	private selectedJob(): JobRow | null {
		return this.items()[this.selectedIndex] ?? null;
	}

	invalidate(): void {}

	railHint(innerWidth: number): string {
		const mode = this.showWhy ? "why" : (this.subMenu?.kind ?? "table");
		return buildResponsiveHint(HINTS[mode], null)(innerWidth);
	}

	private renderUseMenu(theme: PancodeTheme, width: number, menu: Extract<SubMenu, { kind: "use" }>): string[] {
		const selected = menu.items[this.subIndex];
		if (!selected) {
			return [theme.style("heading", menu.heading, { bold: true }), ...emptyState(theme, menu.emptyMsg, width)];
		}
		// Keep the list stationary as descriptions and optional assignments change under the cursor.
		const wide = width >= 88;
		const detailRows = (wide ? 3 : 6) + 4;
		const visible = Math.max(this.bodyRows >= 11 ? 3 : 2, this.bodyRows - 1 - detailRows);
		const win = windowRows(menu.items, this.subIndex - Math.floor(visible / 2), visible);
		this.usePageRows = win.window.length;
		const count = win.position ? ` ${positionRow(theme, { ...win.position, unit: menu.unit }, width - 6)}` : "";
		const room = width - visibleWidth(count);
		const active = menu.items.find((item) => item.preview.active);
		const heading = theme.style("heading", room < 18 ? "Setups" : menu.heading, { bold: true });
		const tag = active && room >= 34 ? `  ${chip(theme, `active: ${active.label}`, "accent")}` : "";
		const lines = [`${padAnsi(heading + tag, room, GLYPH.ellipsis)}${count}`];
		for (const [offset, item] of win.window.entries()) {
			const focused = win.start + offset === this.subIndex;
			const cursor = focused ? theme.fg("accent", `${GLYPH.cursor} `) : "  ";
			const badge = item.preview.active ? ` ${chip(theme, "(active)", "accent")}` : "";
			const labelWidth = (wide ? 30 : width - 2) - visibleWidth(badge);
			const label = truncateToWidth(item.label, labelWidth, GLYPH.ellipsis);
			const name = focused ? theme.style("accent", label, { bold: true }) : theme.fg("body", label);
			const row = `${cursor}${name}${badge}`;
			const snippet = wide ? `  ${theme.fg("annotation", item.preview.description)}` : "";
			lines.push(wide ? truncateToWidth(padAnsi(row, 32) + snippet, width, GLYPH.ellipsis) : row);
		}
		return [...lines, ...previewLines(theme, width, this.bodyRows - lines.length, selected.preview)];
	}

	private renderSubMenu(theme: PancodeTheme, width: number, menu: SubMenu): string[] {
		if (menu.kind === "use") return this.renderUseMenu(theme, width, menu);
		const lines: string[] = [theme.style("heading", menu.heading, { bold: true }), ""];
		if (menu.items.length === 0) return [...lines, ...emptyState(theme, menu.emptyMsg, width)];
		const hasDetail = menu.items.some((item) => item.detail !== undefined);
		const maxVisible = Math.max(2, Math.floor((this.bodyRows - 4) / (hasDetail ? 2 : 1)));
		const win = windowRows(menu.items, Math.max(0, this.subIndex - Math.floor(maxVisible / 2)), maxVisible);
		for (let offset = 0; offset < win.window.length; offset += 1) {
			const item = win.window[offset] as SubMenuItem;
			const selected = win.start + offset === this.subIndex;
			const prefix = selected ? theme.fg("accent", `${GLYPH.cursor} `) : "  ";
			const mark = menu.kind === "plan" ? (item.accepted ? theme.fg("success", `${GLYPH.ok} `) : "  ") : "";
			const label = selected ? theme.style("accent", item.label, { bold: true }) : theme.fg("body", item.label);
			const suffix = item.reason ? ` ${theme.fg("annotation", `(${item.reason})`)}` : "";
			lines.push(truncateToWidth(`${prefix}${mark}${label}${suffix}`, width, GLYPH.ellipsis));
			if (item.detail) lines.push(truncateToWidth(`    ${theme.fg("annotation", item.detail)}`, width, GLYPH.ellipsis));
		}
		if (win.position !== null) lines.push(positionRow(theme, { ...win.position, unit: menu.unit }, width));
		return lines;
	}

	/** The model, its thinking level and how many backups stand behind it; the name shortens before the rest does. */
	private modelCell(theme: PancodeTheme, row: RouteRow, width: number, selected: boolean): string {
		if (row.status !== "routed" || row.target === null)
			return theme.fg(row.status === "off" ? "annotation" : "warning", row.status === "off" ? "off" : "no model");
		const count = row.fallbacks.length;
		const suffix = [
			...(row.target.thinkingLevel ? [row.target.thinkingLevel] : []),
			...(count > 0 ? [`+${count} backup${count === 1 ? "" : "s"}`] : []),
		]
			.map((text) => ` ${GLYPH.sep} ${text}`)
			.join("");
		const room = Math.max(6, width - visibleWidth(suffix));
		const name = truncateToWidth(row.target.model ?? row.target.connection, room, GLYPH.ellipsis);
		return `${theme.style("activeModelIdentity", name, { bold: selected })}${theme.fg("annotation", suffix)}`;
	}

	private notesCell(theme: PancodeTheme, job: JobRow, width: number, common: PinLevel | null): string {
		const pins = jobPinWords(job, common);
		const trouble = job.row.state === null ? undefined : TROUBLE[job.row.state];
		const sep = theme.fg("annotation", ` ${GLYPH.sep} `);
		const facts = [
			...(pins !== null ? [theme.fg("accent", pins)] : []),
			...(job.differ > 0 ? [theme.fg("warning", `${job.differ} differ${job.differ === 1 ? "s" : ""}`)] : []),
			...(trouble !== undefined ? [theme.fg("warning", trouble)] : []),
		].join(sep);
		if (job.members.length === 0 || this.open.has(job.id)) return facts;
		const names = job.members.slice(0, 3).map((member) => member.label);
		const room = width - (facts === "" ? 0 : visibleWidth(facts) + 3);
		const text = names.join(", ") + (job.members.length > names.length ? GLYPH.ellipsis : "");
		// Names cut to a letter say nothing, so they go whole when the facts leave no room for one.
		if (room < visibleWidth(names[0] ?? "") + 1) return facts;
		return [...(facts === "" ? [] : [facts]), theme.fg("annotation", truncateToWidth(text, room, GLYPH.ellipsis))].join(
			sep,
		);
	}

	private detailLines(theme: PancodeTheme, job: JobRow, width: number): string[] {
		const { row } = job;
		const facts = [
			job.id === "small" ? job.members.map((member) => member.id).join(", ") : job.id,
			jobOriginWords(row),
			...(row.status === "routed" ? [row.targetText] : []),
			...(row.dataClass !== undefined ? [dataClassWord(row.dataClass)] : []),
			...(row.state !== null ? [row.state] : []),
			...(row.hosts.length > 0 ? [`on ${row.hosts.join(", ")}`] : []),
		];
		return [
			...wrapTextWithAnsi(theme.fg("annotation", facts.join(` ${GLYPH.sep} `)), width),
			...(row.fallbacks.length > 0
				? [truncateToWidth(theme.fg("annotation", `Backups: ${row.fallbacks.join(", ")}`), width, GLYPH.ellipsis)]
				: []),
		];
	}

	private renderJobs(theme: PancodeTheme, width: number): string[] {
		const { table } = this;
		const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
		const setup = setupInUse(this.deps.getSettings(), table.rows);
		const common = commonPinLevel(table.rows);
		const marked = table.jobs.some((job) => jobPinWords(job, common) !== null);
		const summary = [
			`${plural(table.covered, "job")} covered`,
			`${plural(table.models, "model")} used`,
			`${table.off} off`,
			...(table.unrouted > 0 ? [`${table.unrouted} without a model`] : []),
			...(common !== null ? [`${marked ? "mostly" : "all"} pinned ${levelWords(common)}`] : []),
			...(setup !== null ? [`Setup: ${setupWords(setup)}`] : []),
		].join(` ${GLYPH.sep} `);
		const items = this.items();
		const current = this.selectedJob();
		const labelOf = (job: JobRow): string =>
			job.members.length > 0 ? `${job.label} (${job.members.length})` : job.label;
		const labelWidth = Math.min(28, Math.max(...items.map((job) => visibleWidth(labelOf(job)))) + 6);
		const modelWidth = Math.floor((width - labelWidth) * (width >= 100 ? 0.45 : 0.5));
		const lines: string[] = [];
		let selectedLine = 0;
		let section: JobRow["section"] | null = null;
		for (const [index, job] of items.entries()) {
			if (job.section !== section) {
				section = job.section;
				const label = JOB_SECTIONS.find(({ id }) => id === section)?.label ?? "";
				lines.push(theme.style("heading", label.toUpperCase(), { bold: true }));
			}
			const selected = index === this.selectedIndex;
			if (selected) selectedLine = lines.length;
			const member = !table.jobs.includes(job);
			const cursor = selected ? theme.fg("accent", `${GLYPH.cursor} `) : "  ";
			const fold = job.members.length > 0 ? (this.open.has(job.id) ? "- " : "+ ") : member ? "    " : "  ";
			const name = selected
				? theme.style("accent", labelOf(job), { bold: true })
				: theme.fg(member ? "annotation" : "body", labelOf(job));
			lines.push(
				truncateToWidth(
					`${padAnsi(`${cursor}${theme.fg("annotation", fold)}${name}`, labelWidth, GLYPH.ellipsis)}${padAnsi(this.modelCell(theme, job.row, modelWidth - 2, selected), modelWidth, GLYPH.ellipsis)}${this.notesCell(theme, job, width - labelWidth - modelWidth, common)}`,
					width,
					GLYPH.ellipsis,
				),
			);
		}
		const { notice } = this;
		const tone = notice?.level === "error" || notice?.level === "warning" ? notice.level : "success";
		const about = current === null ? [] : this.detailLines(theme, current, width);
		const said = notice === null ? [] : wrapTextWithAnsi(theme.fg(tone, plainLine(notice.text)), width).slice(0, 3);
		// On a short dock the outcome takes the detail's place until the next key, and shortens before it hides a job.
		const spare = this.bodyRows - 2 - lines.length;
		const detail =
			notice === null || spare >= said.length + about.length
				? [...said, ...about]
				: spare >= said.length
					? said
					: [truncateToWidth(theme.fg(tone, plainLine(notice.text)), width, GLYPH.ellipsis)];
		const room = Math.max(3, this.bodyRows - 2 - detail.length);
		const fits = lines.length <= room;
		const win = windowRows(lines, fits ? 0 : selectedLine - Math.floor(room / 2), fits ? room : room - 1);
		return [
			truncateToWidth(theme.fg("annotation", summary), width, GLYPH.ellipsis),
			appliesToLine(theme, this.level, width),
			...win.window,
			...(win.position !== null ? [positionRow(theme, { ...win.position, unit: "rows" }, width)] : []),
			...detail,
		];
	}

	render(width: number): string[] {
		const theme = pancodeTheme();
		const safeWidth = Math.max(20, width);
		if (this.showWhy) {
			const job = this.selectedJob();
			if (!job) return emptyState(theme, "No job selected.", safeWidth);
			return [
				theme.style("heading", `Why ${job.label} runs where it does`, { bold: true }),
				"",
				...job.row.explanation.flatMap((line) => wrapTextWithAnsi(theme.fg("body", line), safeWidth)),
			];
		}
		return this.subMenu ? this.renderSubMenu(theme, safeWidth, this.subMenu) : this.renderJobs(theme, safeWidth);
	}

	private openSubMenu(menu: SubMenu): void {
		this.subMenu = menu;
		const active = menu.kind === "use" ? menu.items.findIndex((item) => item.preview.active) : -1;
		this.subIndex = Math.max(0, active);
		this.requestRender();
	}

	/** Drop a job's pins at one level: its own key and, for a group, its members'. */
	private openClearMenu(job: JobRow): void {
		const writable: ReadonlyArray<WritableRouteScope> = ["session", "team", "thread", "project.local", "user"];
		const layers = routeLayersOf(this.deps.getSettings(), { includeDefault: false }).filter((l) => l.received !== true);
		const keys = [...(job.id === "small" ? [] : [job.id]), ...job.members.map((member) => member.id)];
		const items = writable.flatMap((scope): SubMenuItem[] => {
			const own = layers.find((l) => l.scope === scope)?.table.routes ?? {};
			const pinned = keys.filter((key) => Object.hasOwn(own, key));
			const first = own[pinned[0] ?? ""];
			if (first === undefined) return [];
			return [
				{
					label: SCOPE_LABEL[scope],
					detail: pinned.length === 1 ? `${pinned[0]}: ${formatRouteEntryText(first)}` : `${pinned.length} pins`,
					apply: () => {
						try {
							setRoutes(scope, Object.fromEntries(pinned.map((key) => [key, null])));
							this.reload(job.id);
							this.say("success", `${job.label}: cleared ${pinned.join(", ")} (${SCOPE_LABEL[scope]})`);
							return true;
						} catch (error) {
							this.say("error", `could not clear ${job.label}: ${errMsg(error)}`);
							return false;
						}
					},
				},
			];
		});
		this.openSubMenu({
			kind: "clear",
			heading: `Clear ${job.label} for`,
			emptyMsg: `Nothing pins ${job.label} itself: ${jobOriginWords(job.row)}${job.row.origin ? ` (${job.row.origin.key})` : ""}.`,
			unit: "levels",
			items,
		});
	}

	private openUseMenu(): void {
		const { level } = this;
		const where = levelWords(level);
		const active = setupInUse(this.deps.getSettings(), this.table.rows)?.name ?? null;
		const previews = routeSetPreviews(this.deps.getSettings(), this.rowOptions, active, level);
		this.openSubMenu({
			kind: "use",
			heading: `Setup ${where}`,
			emptyMsg: "No Setups yet. They are the routeSets in settings.yaml.",
			unit: "Setups",
			items: previews.map((preview) => ({
				label: plainLine(preview.name),
				preview,
				apply: () => {
					try {
						setRoute(level, "use", preview.isClear ? null : preview.name);
						this.reload();
						const now = setupInUse(this.deps.getSettings(), this.table.rows);
						const wins = preview.isClear || now?.name === preview.name;
						this.say(
							wins ? "success" : "warning",
							preview.isClear
								? `no Setup ${where}`
								: `Setup ${plainLine(preview.name)} ${where}${wins ? (now?.changed ? ", with your own pins on top" : "") : ", but narrower choices still decide every job"}`,
						);
						return true;
					} catch (error) {
						this.say("error", `Setup not changed: ${errMsg(error)}`);
						return false;
					}
				},
			})),
		});
	}

	private openPlanMenu(): void {
		const { level } = this;
		const where = levelWords(level);
		const settings = this.deps.getSettings();
		const plan = currentRoutePlan(this.deps);
		const entries: Array<{ role: string; text: string; value: Parameters<typeof setRoute>[2]; reason: string }> = [
			// A routed or explicitly disabled main is the operator's own; saving an inferred target would drop fallbacks or overwrite `off`.
			...(plan.main && routeOf(settings, "main").status === "unrouted"
				? [{ role: "main", text: formatRouteTarget(plan.main), value: formatRouteTarget(plan.main), reason: "main route" }]
				: []),
			...Object.entries(plan.table.routes).map(([role, entry]) => ({
				role,
				text: formatRouteEntryText(entry),
				value: formatRouteEntry(entry),
				reason: plan.reasons[role] ?? "computed default",
			})),
		];
		this.openSubMenu({
			kind: "plan",
			heading: `What PanCode would pick, ${where}`,
			emptyMsg: "No route recommendations available for current connections.",
			unit: "entries",
			items: entries.map((e) => {
				const item: SubMenuItem = {
					label: `${e.role} -> ${e.text}`,
					reason: e.reason,
					accepted: false,
					apply: () => {
						try {
							setRoute(level, e.role, e.value);
							if (level !== "session") setRoute("session", e.role, null);
							item.accepted = true;
							this.reload(e.role);
							return true;
						} catch (error) {
							this.say("error", `could not save ${e.role}: ${errMsg(error)}`);
							return false;
						}
					},
				};
				return item;
			}),
		});
	}

	handleInput(data: string): void {
		data = localKey(data);
		const kb = getKeybindings();
		const isConfirm = kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter") || data === "\n";
		const isCancel = matchesKey(data, "escape") || kb.matches(data, "tui.select.cancel");
		const delta =
			kb.matches(data, "tui.select.up") || data === "k" ? -1 : kb.matches(data, "tui.select.down") || data === "j" ? 1 : 0;

		if (this.showWhy) {
			if (isCancel || data === "w") {
				this.showWhy = false;
				this.requestRender();
			}
			return;
		}
		if (this.subMenu) {
			const menu = this.subMenu;
			let jump: number | undefined;
			if (menu.kind === "use" && menu.items.length > 0) {
				if (matchesKey(data, "home")) jump = 0;
				else if (matchesKey(data, "end")) jump = menu.items.length - 1;
				else jump = getSelectPageIndex(kb, data, this.subIndex, menu.items.length, this.usePageRows) ?? undefined;
			}
			if (isCancel) {
				if (menu.kind === "plan") this.reload();
				this.subMenu = null;
				this.requestRender();
			} else if (jump !== undefined || (delta !== 0 && menu.items.length > 0)) {
				this.subIndex = jump ?? Math.max(0, Math.min(menu.items.length - 1, this.subIndex + delta));
				this.requestRender();
			} else if (isConfirm) {
				const item = menu.items[this.subIndex];
				if (item?.apply() && menu.kind === "plan") this.say("success", `${item.label} (${SCOPE_LABEL[this.level]})`);
				if (menu.kind !== "plan") this.subMenu = null;
				this.requestRender();
			} else if (menu.kind === "plan" && data === "a") {
				const count = menu.items.filter((item) => !item.accepted && item.apply()).length;
				this.reload();
				if (count > 0)
					this.say("success", `took ${count} suggestion${count === 1 ? "" : "s"} (${SCOPE_LABEL[this.level]})`);
				this.requestRender();
			}
			return;
		}

		this.notice = null;
		if (isCancel || data === "q") {
			this.deps.onClose();
			return;
		}
		const page = kb.matches(data, "tui.select.pageDown")
			? Math.max(3, this.bodyRows - 6)
			: kb.matches(data, "tui.select.pageUp")
				? -Math.max(3, this.bodyRows - 6)
				: delta;
		const job = this.selectedJob();
		const fold = data === " " || matchesKey(data, "right") || matchesKey(data, "left");
		if (page !== 0) {
			this.selectedIndex = Math.max(0, Math.min(this.items().length - 1, this.selectedIndex + page));
		} else if (data === "\t") {
			this.level = nextJobLevel(this.level);
			this.deps.onLevel(this.level);
		} else if (fold && job) {
			this.fold(job, matchesKey(data, "right") ? true : matchesKey(data, "left") ? false : undefined);
		} else if (isConfirm && job) {
			this.deps.onPickModel(job);
			return;
		} else if (data === "w" && job) {
			this.showWhy = true;
		} else if (data === "c" && job) {
			this.openClearMenu(job);
		} else if (data === "u") {
			this.openUseMenu();
		} else if (data === "p") {
			this.openPlanMenu();
		}
		this.requestRender();
	}

	/** Open or close the group under the cursor; from a member, the group it belongs to. */
	private fold(job: JobRow, open?: boolean): void {
		const group = job.members.length > 0 ? job : this.table.jobs.find((item) => item.members.includes(job));
		if (group === undefined) return;
		if (open ?? !this.open.has(group.id)) this.open.add(group.id);
		else {
			this.open.delete(group.id);
			this.selectedIndex = this.items().indexOf(group);
		}
	}
}

export function openRoutesOverlay(tui: TUI, deps: OpenRoutesOverlayDeps): OverlayHandle {
	const view = new RoutesOverlayView(deps, () => tui.requestRender());
	return showPancodeOverlayFrame(tui, view, {
		markerId: "routes",
		size: "half",
		title: "Who does what",
		footerHint: (innerWidth) => view.railHint(innerWidth),
	});
}
