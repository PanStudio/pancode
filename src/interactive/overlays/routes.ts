// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Interactive `/routes` overlay built on `RouteRow` (`src/core/route-rows.ts`) and theme `tableRows` / `windowRows`. */

import type { PancodeSettings } from "../../core/config.js";
import {
	attachRouteLayers,
	formatRouteEntry,
	type RouteSettingsView,
	routeLayersOf,
	routeOf,
	setRoute,
	type WritableRouteScope,
} from "../../core/route-layers.js";
import {
	buildRouteRow,
	buildRouteRows,
	findRoleSpec,
	formatRouteEntryText,
	formatRowOrigin,
	formatRowTarget,
	hasSessionOnlyRoute,
	planWithInferredMain,
	type RouteProbeState,
	type RouteRow,
	routeConnectionLookup,
	setupInUse,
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
	type RouteScope,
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
import type { PancodeTheme, PancodeToken } from "../theme/index.js";
import { chip, emptyState, GLYPH, padAnsi, pancodeTheme, positionRow, sectionRule, tableRows } from "../theme/index.js";

export interface OpenRoutesOverlayDeps {
	getSettings: () => Readonly<PancodeSettings>;
	providers: ProvidersContract;
	agents?: () => ReadonlyArray<RouteInventoryAgent>;
	getRouteBreakers?: () => ReadonlyArray<RouteBreakerView>;
	onPickModel: (row: RouteRow) => void;
	onChanged: (level: "info" | "success" | "warning" | "error", text: string) => void;
	onClose: () => void;
	initialRole?: string;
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

const STATE_TOKEN: Readonly<Record<RouteProbeState, PancodeToken>> = {
	resident: "success",
	cold: "annotation",
	cooling: "warning",
	quota: "warning",
	unavailable: "error",
};

const SCOPE_LABEL: Readonly<Record<WritableRouteScope, string>> = {
	session: "This session",
	team: "This team (the sessions it started, and their workers)",
	thread: "This thread",
	"project.local": "This project (.pancode/settings.local.yaml)",
	project: "Shared project (.pancode/settings.yaml)",
	user: "All projects (user settings.yaml)",
};

const APPLY_HINTS: ReadonlyArray<HintEntry> = [
	{ key: "Enter", verb: "apply", critical: true },
	{ key: "Esc", verb: "back", critical: true },
];
const HINTS: Readonly<Record<"table" | "why" | "clear" | "use" | "plan", ReadonlyArray<HintEntry>>> = {
	table: [
		{ key: "Enter", verb: "edit", critical: true },
		{ key: "c", verb: "clear" },
		{ key: "w", verb: "why" },
		{ key: "u", verb: "use set" },
		{ key: "p", verb: "plan" },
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
): RouteSetPreview[] {
	const layers = routeLayersOf(settings);
	const session = layers.find((layer) => layer.scope === "session");
	const wider = layers.filter((layer) => layer.scope !== "session" && layer.scope !== "call");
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
			const layer: RouteLayer = { scope: "session", table: pins, ...(set ? { set } : {}) };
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
				fromSet: row.origin?.scope === "session" && row.origin.set === name,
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
				if (before?.scope !== "session" || before.set !== name) continue;
				const after = winner(pinned);
				if (after?.scope === "session" && after.key === key && !after.set) shadowed.push(key);
			}
			for (const job of tasks) if (Object.hasOwn(own.tasks, job)) shadowed.push(`task.${job}`);
		}
		return {
			name: name ?? "Clear session route set",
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
		const label = width >= 36 ? "Session overrides shadow" : "Shadowed";
		lines.push(theme.fg("warning", `${label}: ${plainLine(preview.shadowedBySession.join(", "))}`));
	}
	return lines.map((line) => truncateToWidth(line, width, GLYPH.ellipsis));
}

class RoutesOverlayView implements Component {
	private rows: RouteRow[] = [];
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
		this.reload(deps.initialRole);
	}

	setBodyRows(rows: number): void {
		this.bodyRows = Math.max(4, rows);
	}

	reload(preferredRole?: string): void {
		const settings = this.deps.getSettings();
		const agents = this.deps.agents?.();
		this.rowOptions = routeTableOptions(
			{
				settings,
				statuses: this.deps.providers.list(),
				knowledgeBase: this.deps.providers.knowledgeBase,
				...(agents !== undefined ? { agents } : {}),
			},
			this.deps.getRouteBreakers?.(),
		);
		this.rows = buildRouteRows(settings, {
			...this.rowOptions,
			connectionFor: routeConnectionLookup(
				settings.connections,
				(id) => this.deps.providers.getRuntime(id)?.tier ?? getRuntimeRegistry().get(id)?.tier,
			),
			orderMeasured: createMeasuredRouteOrderer(),
		});
		if (preferredRole) {
			const idx = this.rows.findIndex((row) => row.role === preferredRole);
			if (idx >= 0) this.selectedIndex = idx;
		}
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, Math.max(0, this.rows.length - 1)));
	}

	private selectedRow = (): RouteRow | null => this.rows[this.selectedIndex] ?? null;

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
		const heading = theme.style("heading", room < 18 ? "Sets" : menu.heading, { bold: true });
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

	private renderTable(theme: PancodeTheme, width: number): string[] {
		const settings = this.deps.getSettings();
		const activeSet = setupInUse(settings, this.rows)?.name;
		const summary = [
			chip(theme, `${this.rows.length} roles`, "muted"),
			...(activeSet ? [chip(theme, `set: ${activeSet}`, "accent")] : []),
			...(hasSessionOnlyRoute(settings, this.rowOptions) ? [chip(theme, "session overrides active", "accent")] : []),
		].join(" ");
		if (this.rows.length === 0) return [summary, "", ...emptyState(theme, "No routes configured.", width)];

		const current = this.selectedRow();
		// Include the data class on the selected-row detail so it stays visible when narrow widths drop the Data column (#50).
		const detailTarget = current
			? [current.explanation[0] ?? "", ...(current.dataClass !== undefined ? [dataClassWord(current.dataClass)] : [])]
					.filter(Boolean)
					.join(` ${GLYPH.sep} `)
			: "";
		const detailLines = current
			? [
					"",
					...wrapTextWithAnsi(theme.fg("annotation", detailTarget), width),
					...(current.fallbacks.length > 0
						? wrapTextWithAnsi(theme.fg("annotation", `Fallbacks: ${current.fallbacks.join(" -> ")}`), width)
						: []),
				]
			: [];
		const maxVisible = Math.max(3, this.bodyRows - 4 - detailLines.length);
		const win = windowRows(this.rows, Math.max(0, this.selectedIndex - Math.floor(maxVisible / 2)), maxVisible);
		const table = tableRows(
			theme,
			{
				header: true,
				gap: 2,
				// Keep Data in its own lower-priority column so long targets keep their width and Data drops whole on narrow terminals (#50).
				columns: [
					{ label: "Role", min: 10, max: 20, priority: 5 },
					{ label: "Target", min: 14, priority: 4 },
					{ label: "Data", min: 6, priority: 2 },
					{ label: "Source", min: 10, priority: 3 },
					{ label: "State", min: 6, max: 12, priority: 1 },
				],
				rows: win.window.map((row, offset) => {
					const selected = win.start + offset === this.selectedIndex;
					const cursor = selected ? theme.fg("accent", `${GLYPH.cursor} `) : "  ";
					const targetText = formatRowTarget(row);
					const targetCell =
						row.status === "unrouted"
							? theme.fg("warning", targetText)
							: row.status === "off"
								? theme.fg("annotation", targetText)
								: selected
									? theme.style("activeModelIdentity", targetText, { bold: true })
									: theme.fg("body", targetText);
					const dataCell = row.dataClass !== undefined ? theme.fg("annotation", dataClassWord(row.dataClass)) : "";
					return [
						`${cursor}${selected ? theme.style("accent", row.role, { bold: true }) : theme.fg("body", row.role)}`,
						targetCell,
						dataCell,
						theme.fg(row.origin?.scope === "session" ? "accent" : "annotation", formatRowOrigin(row)),
						row.state ? theme.fg(STATE_TOKEN[row.state], row.state) : "",
					];
				}),
			},
			width,
		);
		return [
			summary,
			...table,
			...(win.position !== null ? [positionRow(theme, { ...win.position, unit: "roles" }, width)] : []),
			...detailLines,
		];
	}

	render(width: number): string[] {
		const theme = pancodeTheme();
		const safeWidth = Math.max(20, width);
		if (this.showWhy) {
			const row = this.selectedRow();
			if (!row) return emptyState(theme, "No role selected.", safeWidth);
			return [
				theme.style("heading", `Why ${row.role}`, { bold: true }),
				"",
				...row.explanation.flatMap((line) => wrapTextWithAnsi(theme.fg("body", line), safeWidth)),
			];
		}
		return this.subMenu ? this.renderSubMenu(theme, safeWidth, this.subMenu) : this.renderTable(theme, safeWidth);
	}

	private openSubMenu(menu: SubMenu): void {
		this.subMenu = menu;
		const active = menu.kind === "use" ? menu.items.findIndex((item) => item.preview.active) : -1;
		this.subIndex = Math.max(0, active);
		this.requestRender();
	}

	private openClearMenu(row: RouteRow): void {
		const writable: ReadonlyArray<WritableRouteScope> = ["session", "team", "thread", "project.local", "user"];
		const layers = routeLayersOf(this.deps.getSettings(), { includeDefault: false }).filter((l) => l.received !== true);
		const present = writable.flatMap((scope) => {
			const own = layers.find((l) => l.scope === scope)?.table.routes;
			return own && Object.hasOwn(own, row.role) && own[row.role]
				? [{ scope, detail: `currently ${formatRouteEntryText(own[row.role] as NonNullable<(typeof own)[string]>)}` }]
				: [];
		});
		const offered = writable.filter((scope) => scope !== "team" || layers.some((l) => l.scope === "team"));
		const scopes = present.length > 0 ? present : offered.map((scope) => ({ scope, detail: "clear if set" }));
		this.openSubMenu({
			kind: "clear",
			heading: `Clear routes.${row.role} at scope`,
			emptyMsg: "No role selected.",
			unit: "scopes",
			items: scopes.map(({ scope, detail }) => ({
				label: SCOPE_LABEL[scope],
				detail,
				apply: () => {
					try {
						setRoute(scope, row.role, null);
						this.reload(row.role);
						this.deps.onChanged("success", `cleared routes.${row.role} (${scope})`);
						return true;
					} catch (error) {
						this.deps.onChanged("error", `could not clear routes.${row.role}: ${errMsg(error)}`);
						return false;
					}
				},
			})),
		});
	}

	private openUseMenu(): void {
		const previews = routeSetPreviews(
			this.deps.getSettings(),
			this.rowOptions,
			setupInUse(this.deps.getSettings(), this.rows)?.name ?? null,
		);
		this.openSubMenu({
			kind: "use",
			heading: "Session route set",
			emptyMsg: "No routeSets defined in settings.yaml.",
			unit: "sets",
			items: previews.map((preview) => ({
				label: plainLine(preview.name),
				preview,
				apply: () => {
					try {
						setRoute("session", "use", preview.isClear ? null : preview.name);
						this.reload(this.selectedRow()?.role);
						this.deps.onChanged(
							"success",
							preview.isClear ? "cleared session route set" : `active this session: route set ${plainLine(preview.name)}`,
						);
						return true;
					} catch (error) {
						this.deps.onChanged("error", `route set not changed: ${errMsg(error)}`);
						return false;
					}
				},
			})),
		});
	}

	private openPlanMenu(): void {
		const settings = this.deps.getSettings();
		const registry = getRuntimeRegistry();
		const statuses = this.deps.providers.list();
		const agents = this.deps.agents?.() ?? [];
		const plan = planWithInferredMain(settings, (main) =>
			planRoutes({
				settings,
				main,
				statuses,
				runtimeFor: (id) => this.deps.providers.getRuntime(id) ?? registry.get(id),
				...(agents.length > 0 ? { agents } : {}),
				knowledgeBase: this.deps.providers.knowledgeBase,
			}),
		);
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
			heading: "Computed route plan (saves to user settings)",
			emptyMsg: "No route recommendations available for current connections.",
			unit: "entries",
			items: entries.map((e) => {
				const item: SubMenuItem = {
					label: `${e.role} -> ${e.text}`,
					reason: e.reason,
					accepted: false,
					apply: () => {
						try {
							setRoute("user", e.role, e.value);
							try {
								setRoute("session", e.role, null);
							} catch {
								// Session writer may be absent outside a running session.
							}
							item.accepted = true;
							this.reload(e.role);
							return true;
						} catch (error) {
							this.deps.onChanged("error", `could not save routes.${e.role}: ${errMsg(error)}`);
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
				if (menu.kind === "plan") this.reload(this.selectedRow()?.role);
				this.subMenu = null;
				this.requestRender();
			} else if (jump !== undefined || (delta !== 0 && menu.items.length > 0)) {
				this.subIndex = jump ?? Math.max(0, Math.min(menu.items.length - 1, this.subIndex + delta));
				this.requestRender();
			} else if (isConfirm) {
				const item = menu.items[this.subIndex];
				if (item?.apply() && menu.kind === "plan") this.deps.onChanged("success", `saved ${item.label} (user)`);
				if (menu.kind !== "plan") this.subMenu = null;
				this.requestRender();
			} else if (menu.kind === "plan" && data === "a") {
				const count = menu.items.filter((item) => !item.accepted && item.apply()).length;
				this.reload(this.selectedRow()?.role);
				if (count > 0) this.deps.onChanged("success", `applied ${count} planned route${count === 1 ? "" : "s"} (user)`);
				this.requestRender();
			}
			return;
		}

		if (isCancel || data === "q") {
			this.deps.onClose();
			return;
		}
		const page = kb.matches(data, "tui.select.pageDown")
			? Math.max(3, this.bodyRows - 6)
			: kb.matches(data, "tui.select.pageUp")
				? -Math.max(3, this.bodyRows - 6)
				: delta;
		const row = this.selectedRow();
		if (page !== 0 && this.rows.length > 0) {
			this.selectedIndex = Math.max(0, Math.min(this.rows.length - 1, this.selectedIndex + page));
			this.requestRender();
		} else if (isConfirm && row) {
			this.deps.onPickModel(row);
		} else if (data === "w" && row) {
			this.showWhy = true;
			this.requestRender();
		} else if (data === "c" && row) {
			this.openClearMenu(row);
		} else if (data === "u") {
			this.openUseMenu();
		} else if (data === "p") {
			this.openPlanMenu();
		}
	}
}

export function openRoutesOverlay(tui: TUI, deps: OpenRoutesOverlayDeps): OverlayHandle {
	const view = new RoutesOverlayView(deps, () => tui.requestRender());
	return showPancodeOverlayFrame(tui, view, {
		markerId: "routes",
		size: "half",
		title: "Routes",
		footerHint: (innerWidth) => view.railHint(innerWidth),
	});
}

export function routeScopeToWritable(scope: RouteScope | "global" | "project"): WritableRouteScope {
	if (scope === "global") return "user";
	if (scope === "project") return "project.local";
	return scope === "session" || scope === "team" || scope === "thread" || scope === "project.local" || scope === "user"
		? scope
		: "session";
}
