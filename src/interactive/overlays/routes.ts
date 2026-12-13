// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Interactive `/routes` overlay built on `RouteRow` (`src/core/route-rows.ts`) and theme `tableRows` / `windowRows`. */

import type { PancodeSettings } from "../../core/config.js";
import {
	formatRouteEntry,
	routeLayersOf,
	routeOf,
	setRoute,
	type WritableRouteScope,
} from "../../core/route-layers.js";
import {
	activeRouteSet,
	buildRouteRows,
	formatRouteEntryText,
	formatRowOrigin,
	formatRowTarget,
	hasSessionOnlyRoute,
	inferPlanMain,
	type RouteProbeState,
	type RouteRow,
	routeConnectionLookup,
} from "../../core/route-rows.js";
import { formatRouteTarget, type RouteScope } from "../../core/routes.js";
import { dataClassWord } from "../../core/views/data-class-words.js";
import type { RouteBreakerView } from "../../domains/dispatch/contract.js";
import { createMeasuredRouteOrderer } from "../../domains/dispatch/index.js";
import {
	isOrchestratorEligibleRuntime,
	type ProvidersContract,
	planRoutes,
	type RouteInventoryAgent,
	routeTableOptions,
} from "../../domains/providers/index.js";
import { getRuntimeRegistry } from "../../domains/providers/registry.js";
import type { Component, OverlayHandle, TUI } from "../../engine/tui.js";
import { getKeybindings, matchesKey, truncateToWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import { localKey } from "../keyboard-owner.js";
import { buildResponsiveHint, type HintEntry, showPancodeOverlayFrame, windowRows } from "../overlay-frame.js";
import type { PancodeTheme, PancodeToken } from "../theme/index.js";
import { chip, emptyState, GLYPH, pancodeTheme, positionRow, tableRows } from "../theme/index.js";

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

interface SubMenu {
	readonly kind: "clear" | "use" | "plan";
	readonly heading: string;
	readonly emptyMsg: string;
	readonly unit: string;
	readonly items: SubMenuItem[];
}

const STATE_TOKEN: Readonly<Record<RouteProbeState, PancodeToken>> = {
	resident: "success",
	cold: "annotation",
	cooling: "warning",
	quota: "warning",
	unavailable: "error",
};

const SCOPE_LABEL: Readonly<Record<WritableRouteScope, string>> = {
	session: "This session",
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

class RoutesOverlayView implements Component {
	private rows: RouteRow[] = [];
	private selectedIndex = 0;
	private subIndex = 0;
	private showWhy = false;
	private subMenu: SubMenu | null = null;
	private bodyRows = 12;
	private rowOptions: ReturnType<typeof routeTableOptions> = { unusable: () => null };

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

	private renderSubMenu(theme: PancodeTheme, width: number, menu: SubMenu): string[] {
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
		const activeSet = activeRouteSet(settings);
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
		this.subIndex = 0;
		this.requestRender();
	}

	private openClearMenu(row: RouteRow): void {
		const writable: ReadonlyArray<WritableRouteScope> = ["session", "thread", "project.local", "user"];
		const layers = routeLayersOf(this.deps.getSettings(), { includeDefault: false });
		const present = writable.flatMap((scope) => {
			const own = layers.find((l) => l.scope === scope)?.table.routes;
			return own && Object.hasOwn(own, row.role) && own[row.role]
				? [{ scope, detail: `currently ${formatRouteEntryText(own[row.role] as NonNullable<(typeof own)[string]>)}` }]
				: [];
		});
		const scopes = present.length > 0 ? present : writable.map((scope) => ({ scope, detail: "clear if set" }));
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
		const settings = this.deps.getSettings();
		const hasSessionSet = routeLayersOf(settings, { includeDefault: false }).some(
			(l) => l.scope === "session" && l.set !== undefined,
		);
		const names = [...(hasSessionSet ? ["(clear)"] : []), ...Object.keys(settings.routeSets ?? {})];
		this.openSubMenu({
			kind: "use",
			heading: "Switch route set for this session",
			emptyMsg: "No routeSets defined in settings.yaml.",
			unit: "sets",
			items: names.map((name) => ({
				label: name === "(clear)" ? "Clear session route set" : name,
				apply: () => {
					try {
						setRoute("session", "use", name === "(clear)" ? null : name);
						this.reload(this.selectedRow()?.role);
						this.deps.onChanged(
							"success",
							name === "(clear)" ? "cleared session route set" : `active this session: route set ${name}`,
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
		const plan = planRoutes({
			settings,
			main: inferPlanMain(settings, statuses, (id) => {
				const rt = registry.get(id);
				return rt === null || isOrchestratorEligibleRuntime(rt);
			}),
			statuses,
			runtimeFor: (id) => registry.get(id),
			...(agents.length > 0 ? { agents } : {}),
		});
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
			if (isCancel) {
				if (menu.kind === "plan") this.reload(this.selectedRow()?.role);
				this.subMenu = null;
				this.requestRender();
			} else if (delta !== 0 && menu.items.length > 0) {
				this.subIndex = Math.max(0, Math.min(menu.items.length - 1, this.subIndex + delta));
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
		title: "Routes",
		footerHint: (innerWidth) => view.railHint(innerWidth),
	});
}

export function routeScopeToWritable(scope: RouteScope | "global" | "project"): WritableRouteScope {
	if (scope === "global") return "user";
	if (scope === "project") return "project.local";
	return scope === "session" || scope === "thread" || scope === "project.local" || scope === "user" ? scope : "session";
}
