// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Interactive `/routes` overlay built on the shared `RouteRow` model (`src/core/views/route-rows.ts`).
 * Supports viewing every role, picking a model for any role -> 4-choice scope card, clearing a role
 * at a chosen scope, switching route sets (`/routes use <set>`), inspecting `explainRoute` (`why`),
 * and running R4's `planRoutes()` with accept-row or accept-all.
 */

import type { PancodeSettings } from "../../core/config.js";
import {
	formatRouteEntry,
	mainRoute,
	routeLayersOf,
	setRoute,
	type WritableRouteScope,
} from "../../core/route-layers.js";
import { formatRouteTarget, type RouteScope, type RouteTarget } from "../../core/routes.js";
import {
	buildRouteRows,
	hasSessionOnlyRoute,
	type RouteAgentDescriptor,
	type RouteProbeSnapshot,
	type RouteProbeState,
	type RouteRow,
} from "../../core/views/route-rows.js";
import type { RouteBreakerView } from "../../domains/dispatch/contract.js";
import {
	isOrchestratorEligibleRuntime,
	planRoutes,
	type ProvidersContract,
	type RouteInventoryAgent,
} from "../../domains/providers/index.js";
import { getRuntimeRegistry } from "../../domains/providers/registry.js";
import type { Component, OverlayHandle, TUI } from "../../engine/tui.js";
import { getKeybindings, matchesKey, truncateToWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import { localKey } from "../keyboard-owner.js";
import { buildResponsiveHint, type HintEntry, showPancodeOverlayFrame, windowRows } from "../overlay-frame.js";
import type { PancodeTheme, PancodeToken } from "../theme/index.js";
import { chip, emptyState, GLYPH, padAnsi, pancodeTheme, positionRow } from "../theme/index.js";

const VISIBLE_ROWS = 12;

export interface OpenRoutesOverlayDeps {
	getSettings: () => Readonly<PancodeSettings>;
	providers: ProvidersContract;
	agents?: () => ReadonlyArray<RouteAgentDescriptor & { readonly capabilityClass?: string }>;
	getRouteBreakers?: () => ReadonlyArray<RouteBreakerView>;
	/** Opens the existing model picker for `row.role`, followed by the 4-choice scope card. */
	onPickModel: (row: RouteRow) => void;
	onChanged: (level: "info" | "success" | "warning" | "error", text: string) => void;
	onClose: () => void;
	initialRole?: string;
}

type RoutesViewMode = "table" | "why" | "clear" | "use" | "plan";

interface PlanItem {
	readonly role: string;
	readonly targetText: string;
	readonly value: string | string[] | { to?: string | string[]; host?: string | string[]; order?: "listed" | "measured" };
	readonly reason: string;
	accepted: boolean;
}

interface ScopeClearOption {
	readonly scope: WritableRouteScope;
	readonly label: string;
	readonly detail: string;
}

function stateToken(state: RouteProbeState | null): PancodeToken {
	switch (state) {
		case "resident":
			return "success";
		case "cold":
			return "annotation";
		case "cooling":
		case "quota":
			return "warning";
		case "unavailable":
			return "error";
		default:
			return "annotation";
	}
}

function scopeLabel(scope: WritableRouteScope): string {
	switch (scope) {
		case "session":
			return "This session";
		case "thread":
			return "This thread";
		case "project.local":
			return "This project (.pancode/settings.local.yaml)";
		case "project":
			return "Shared project (.pancode/settings.yaml)";
		case "user":
			return "All projects (user settings.yaml)";
	}
}

function writableScopesForRole(settings: Readonly<PancodeSettings>, role: string): ScopeClearOption[] {
	const writable: ReadonlyArray<WritableRouteScope> = ["session", "thread", "project.local", "user"];
	const layers = routeLayersOf(settings, { includeDefault: false });
	const present: ScopeClearOption[] = [];
	for (const scope of writable) {
		const layer = layers.find((item) => item.scope === scope);
		if (!layer) continue;
		const own = Object.hasOwn(layer.table.routes, role) ? layer.table.routes[role] : undefined;
		if (own !== undefined) {
			const val = formatRouteEntry(own);
			const text = typeof val === "string" ? val : Array.isArray(val) ? val.join(", ") : JSON.stringify(val);
			present.push({ scope, label: scopeLabel(scope), detail: `currently ${text}` });
		}
	}
	if (present.length > 0) return present;
	return writable.map((scope) => ({ scope, label: scopeLabel(scope), detail: "clear if set" }));
}

function buildProbeSnapshot(
	providers: ProvidersContract,
	breakers?: ReadonlyArray<RouteBreakerView>,
): RouteProbeSnapshot {
	return {
		connections: providers.list().map((status) => ({
			id: status.connection.id,
			available: status.available,
			healthStatus: status.health.status,
			modelStates: status.discoveredModelStates ?? null,
		})),
		...(breakers !== undefined
			? {
					breakers: breakers.map((item) => ({
						connectionId: item.connectionId,
						wireModelId: item.wireModelId,
						state: item.state,
					})),
				}
			: {}),
	};
}

function inferMainForPlan(settings: Readonly<PancodeSettings>, providers: ProvidersContract): RouteTarget | null {
	const existing = mainRoute(settings);
	if (existing !== null) return existing;
	const registry = getRuntimeRegistry();
	for (const conn of settings.connections) {
		const runtime = registry.get(conn.runtime);
		if (runtime !== null && !isOrchestratorEligibleRuntime(runtime)) continue;
		const status = providers.list().find((item) => item.connection.id === conn.id);
		const model = conn.defaultModel ?? status?.discoveredModels[0] ?? null;
		if (model !== null) return { connection: conn.id, model, thinkingLevel: null };
	}
	return null;
}

class RoutesOverlayView implements Component {
	private mode: RoutesViewMode = "table";
	private rows: RouteRow[] = [];
	private selectedIndex = 0;
	private subIndex = 0;
	private clearOptions: ScopeClearOption[] = [];
	private setNames: string[] = [];
	private planItems: PlanItem[] = [];
	private bodyRows = VISIBLE_ROWS;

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
		const probes = buildProbeSnapshot(this.deps.providers, this.deps.getRouteBreakers?.());
		this.rows = buildRouteRows(settings, {
			...(agents !== undefined ? { agents } : {}),
			probes,
		});
		if (preferredRole) {
			const idx = this.rows.findIndex((row) => row.role === preferredRole);
			if (idx >= 0) this.selectedIndex = idx;
		}
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, Math.max(0, this.rows.length - 1)));
	}

	selectedRow(): RouteRow | null {
		return this.rows[this.selectedIndex] ?? null;
	}

	invalidate(): void {}

	railHint(innerWidth: number): string {
		const entries: HintEntry[] =
			this.mode === "table"
				? [
						{ key: "Enter", verb: "edit", critical: true },
						{ key: "c", verb: "clear" },
						{ key: "w", verb: "why" },
						{ key: "u", verb: "use set" },
						{ key: "p", verb: "plan" },
						{ key: "Esc", verb: "close", critical: true },
					]
				: this.mode === "why"
					? [
							{ key: "w", verb: "table" },
							{ key: "Esc", verb: "back", critical: true },
						]
					: this.mode === "plan"
						? [
								{ key: "Enter", verb: "accept row", critical: true },
								{ key: "a", verb: "accept all" },
								{ key: "Esc", verb: "back", critical: true },
							]
						: [
								{ key: "Enter", verb: "apply", critical: true },
								{ key: "Esc", verb: "back", critical: true },
							];
		return buildResponsiveHint(entries, null)(innerWidth);
	}

	private renderSummary(theme: PancodeTheme, settings: Readonly<PancodeSettings>): string {
		const activeSet =
			routeLayersOf(settings).find((layer) => layer.set !== undefined)?.set?.name ??
			(typeof settings.routes.use === "string" ? settings.routes.use : null);
		const parts = [
			chip(theme, `${this.rows.length} roles`, "muted"),
			...(activeSet ? [chip(theme, `set: ${activeSet}`, "accent")] : []),
			...(hasSessionOnlyRoute(settings, { ...(this.deps.agents ? { agents: this.deps.agents() } : {}) })
				? [chip(theme, "session overrides active", "accent")]
				: []),
		];
		return parts.join(" ");
	}

	private renderTable(theme: PancodeTheme, width: number): string[] {
		const settings = this.deps.getSettings();
		const lines: string[] = [this.renderSummary(theme, settings)];
		if (this.rows.length === 0) {
			lines.push("", ...emptyState(theme, "No routes configured.", width));
			return lines;
		}
		const roleW = Math.min(18, Math.max(8, ...this.rows.map((r) => r.role.length)) + 2);
		const stateW = 12;
		const usable = Math.max(24, width - 2 - roleW - stateW);
		const targetW = Math.max(14, Math.floor(usable * 0.52));
		const originW = Math.max(10, usable - targetW);

		lines.push(
			theme.fg(
				"annotation",
				`  ${padAnsi("Role", roleW)}${padAnsi("Target", targetW)}${padAnsi("Source", originW)}State`,
			),
		);
		const maxVisible = Math.max(3, this.bodyRows - 5);
		const scroll = Math.max(0, this.selectedIndex - Math.floor(maxVisible / 2));
		const win = windowRows(this.rows, scroll, maxVisible);
		for (let offset = 0; offset < win.window.length; offset += 1) {
			const i = win.start + offset;
			const row = win.window[offset] as RouteRow;
			const selected = i === this.selectedIndex;
			const pointer = selected ? theme.fg("accent", `${GLYPH.cursor} `) : "  ";
			const roleCell = padAnsi(truncateToWidth(row.role, roleW - 1, GLYPH.ellipsis), roleW);
			const targetRaw =
				row.fallbacks.length > 0 ? `${row.targetText} (+${row.fallbacks.length})` : row.targetText;
			const targetCell = padAnsi(truncateToWidth(targetRaw, targetW - 1, GLYPH.ellipsis), targetW);
			const hostSuffix = row.hosts.length > 0 ? ` [${row.hosts.join(",")}]` : "";
			const originRaw = `${row.originText}${hostSuffix}`;
			const originCell = padAnsi(truncateToWidth(originRaw, originW - 1, GLYPH.ellipsis), originW);
			const stateWord = row.state ?? "";
			const paintedRole = selected ? theme.style("accent", roleCell, { bold: true }) : theme.fg("body", roleCell);
			const paintedTarget =
				row.status === "unrouted"
					? theme.fg("warning", targetCell)
					: row.status === "off"
						? theme.fg("annotation", targetCell)
						: selected
							? theme.style("activeModelIdentity", targetCell, { bold: true })
							: theme.fg("body", targetCell);
			const originToken: PancodeToken =
				row.origin?.scope === "session" ? "accent" : "annotation";
			const paintedOrigin = theme.fg(originToken, originCell);
			const paintedState = stateWord ? theme.fg(stateToken(row.state), stateWord) : "";
			lines.push(truncateToWidth(`${pointer}${paintedRole}${paintedTarget}${paintedOrigin}${paintedState}`, width, ""));
		}
		if (win.position !== null) {
			lines.push(positionRow(theme, { ...win.position, unit: "roles" }, width));
		}
		const current = this.selectedRow();
		if (current) {
			lines.push("");
			const detail = current.explanation[0] ?? "";
			lines.push(...wrapTextWithAnsi(theme.fg("annotation", detail), width));
			if (current.fallbacks.length > 0) {
				lines.push(
					...wrapTextWithAnsi(theme.fg("annotation", `Fallbacks: ${current.fallbacks.join(" -> ")}`), width),
				);
			}
		}
		return lines;
	}

	private renderWhy(theme: PancodeTheme, width: number): string[] {
		const row = this.selectedRow();
		if (!row) return emptyState(theme, "No role selected.", width);
		const lines: string[] = [
			theme.style("heading", `Why ${row.role}`, { bold: true }),
			"",
		];
		for (const line of row.explanation) {
			lines.push(...wrapTextWithAnsi(theme.fg("body", line), width));
		}
		return lines;
	}

	private renderClear(theme: PancodeTheme, width: number): string[] {
		const row = this.selectedRow();
		if (!row) return emptyState(theme, "No role selected.", width);
		const lines: string[] = [
			theme.style("heading", `Clear routes.${row.role} at scope`, { bold: true }),
			"",
		];
		for (let i = 0; i < this.clearOptions.length; i += 1) {
			const opt = this.clearOptions[i] as ScopeClearOption;
			const selected = i === this.subIndex;
			const prefix = selected ? theme.fg("accent", `${GLYPH.cursor} `) : "  ";
			const label = selected ? theme.style("accent", opt.label, { bold: true }) : theme.fg("body", opt.label);
			lines.push(truncateToWidth(`${prefix}${label}`, width, GLYPH.ellipsis));
			lines.push(truncateToWidth(`    ${theme.fg("annotation", opt.detail)}`, width, GLYPH.ellipsis));
		}
		return lines;
	}

	private renderUse(theme: PancodeTheme, width: number): string[] {
		const lines: string[] = [
			theme.style("heading", "Switch route set for this session", { bold: true }),
			"",
		];
		if (this.setNames.length === 0) {
			lines.push(...emptyState(theme, "No routeSets defined in settings.yaml.", width));
			return lines;
		}
		for (let i = 0; i < this.setNames.length; i += 1) {
			const name = this.setNames[i] as string;
			const selected = i === this.subIndex;
			const prefix = selected ? theme.fg("accent", `${GLYPH.cursor} `) : "  ";
			const label = name === "(clear)" ? "Clear session route set" : name;
			lines.push(
				truncateToWidth(
					`${prefix}${selected ? theme.style("accent", label, { bold: true }) : theme.fg("body", label)}`,
					width,
					GLYPH.ellipsis,
				),
			);
		}
		return lines;
	}

	private renderPlan(theme: PancodeTheme, width: number): string[] {
		const lines: string[] = [
			theme.style("heading", "Computed route plan (saves to user settings)", { bold: true }),
			"",
		];
		if (this.planItems.length === 0) {
			lines.push(...emptyState(theme, "No route recommendations available for current connections.", width));
			return lines;
		}
		const maxVisible = Math.max(3, this.bodyRows - 4);
		const scroll = Math.max(0, this.subIndex - Math.floor(maxVisible / 2));
		const win = windowRows(this.planItems, scroll, maxVisible);
		for (let offset = 0; offset < win.window.length; offset += 1) {
			const i = win.start + offset;
			const item = win.window[offset] as PlanItem;
			const selected = i === this.subIndex;
			const prefix = selected ? theme.fg("accent", `${GLYPH.cursor} `) : "  ";
			const mark = item.accepted ? theme.fg("success", `${GLYPH.ok} `) : "  ";
			const body = `${item.role} -> ${item.targetText}`;
			const painted = selected ? theme.style("accent", body, { bold: true }) : theme.fg("body", body);
			const reason = item.reason ? ` ${theme.fg("annotation", `(${item.reason})`)}` : "";
			lines.push(truncateToWidth(`${prefix}${mark}${painted}${reason}`, width, GLYPH.ellipsis));
		}
		if (win.position !== null) lines.push(positionRow(theme, { ...win.position, unit: "entries" }, width));
		return lines;
	}

	render(width: number): string[] {
		const theme = pancodeTheme();
		const safeWidth = Math.max(20, width);
		switch (this.mode) {
			case "why":
				return this.renderWhy(theme, safeWidth);
			case "clear":
				return this.renderClear(theme, safeWidth);
			case "use":
				return this.renderUse(theme, safeWidth);
			case "plan":
				return this.renderPlan(theme, safeWidth);
			default:
				return this.renderTable(theme, safeWidth);
		}
	}

	private openPlanMode(): void {
		const settings = this.deps.getSettings();
		const registry = getRuntimeRegistry();
		const agentSpecs = this.deps.agents?.() ?? [];
		const inventoryAgents: RouteInventoryAgent[] = agentSpecs.map((spec) => ({
			id: spec.id,
			wants: spec.wants,
			capabilityClass: spec.capabilityClass ?? "read-only",
		}));
		const main = inferMainForPlan(settings, this.deps.providers);
		const plan = planRoutes({
			settings,
			main,
			statuses: this.deps.providers.list(),
			runtimeFor: (id) => registry.get(id),
			...(inventoryAgents.length > 0 ? { agents: inventoryAgents } : {}),
		});
		const items: PlanItem[] = [];
		if (plan.main !== null) {
			const text = formatRouteTarget(plan.main);
			items.push({ role: "main", targetText: text, value: text, reason: "main route", accepted: false });
		}
		for (const [role, entry] of Object.entries(plan.table.routes)) {
			const val = formatRouteEntry(entry);
			const text = typeof val === "string" ? val : Array.isArray(val) ? val.join(", ") : JSON.stringify(val);
			items.push({
				role,
				targetText: text,
				value: val,
				reason: plan.reasons[role] ?? "computed default",
				accepted: false,
			});
		}
		this.planItems = items;
		this.subIndex = 0;
		this.mode = "plan";
		this.requestRender();
	}

	private applyPlanItem(item: PlanItem): boolean {
		try {
			setRoute("user", item.role, item.value);
			// Clear any narrower session shadow so the saved route takes effect immediately.
			try {
				setRoute("session", item.role, null);
			} catch {
				// Session writer may be absent in non-session contexts.
			}
			item.accepted = true;
			return true;
		} catch (error) {
			this.deps.onChanged("error", `could not save routes.${item.role}: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	}

	handleInput(data: string): void {
		data = localKey(data);
		const kb = getKeybindings();
		const isConfirm = kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter") || data === "\n";
		const isCancel = matchesKey(data, "escape") || kb.matches(data, "tui.select.cancel");
		const isUp = kb.matches(data, "tui.select.up") || data === "k";
		const isDown = kb.matches(data, "tui.select.down") || data === "j";

		if (this.mode === "why") {
			if (isCancel || data === "w") {
				this.mode = "table";
				this.requestRender();
			}
			return;
		}

		if (this.mode === "clear") {
			if (isCancel) {
				this.mode = "table";
				this.requestRender();
				return;
			}
			if (isUp) {
				this.subIndex = Math.max(0, this.subIndex - 1);
				this.requestRender();
				return;
			}
			if (isDown) {
				this.subIndex = Math.min(Math.max(0, this.clearOptions.length - 1), this.subIndex + 1);
				this.requestRender();
				return;
			}
			if (isConfirm) {
				const row = this.selectedRow();
				const opt = this.clearOptions[this.subIndex];
				if (row && opt) {
					try {
						setRoute(opt.scope, row.role, null);
						this.reload(row.role);
						this.deps.onChanged("success", `cleared routes.${row.role} (${opt.scope})`);
					} catch (error) {
						this.deps.onChanged("error", `could not clear routes.${row.role}: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
				this.mode = "table";
				this.requestRender();
			}
			return;
		}

		if (this.mode === "use") {
			if (isCancel) {
				this.mode = "table";
				this.requestRender();
				return;
			}
			if (isUp) {
				this.subIndex = Math.max(0, this.subIndex - 1);
				this.requestRender();
				return;
			}
			if (isDown) {
				this.subIndex = Math.min(Math.max(0, this.setNames.length - 1), this.subIndex + 1);
				this.requestRender();
				return;
			}
			if (isConfirm) {
				const chosen = this.setNames[this.subIndex];
				if (chosen !== undefined) {
					try {
						setRoute("session", "use", chosen === "(clear)" ? null : chosen);
						this.reload(this.selectedRow()?.role);
						this.deps.onChanged(
							"success",
							chosen === "(clear)" ? "cleared session route set" : `active this session: route set ${chosen}`,
						);
					} catch (error) {
						this.deps.onChanged("error", `route set not changed: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
				this.mode = "table";
				this.requestRender();
			}
			return;
		}

		if (this.mode === "plan") {
			if (isCancel) {
				this.reload(this.selectedRow()?.role);
				this.mode = "table";
				this.requestRender();
				return;
			}
			if (isUp) {
				this.subIndex = Math.max(0, this.subIndex - 1);
				this.requestRender();
				return;
			}
			if (isDown) {
				this.subIndex = Math.min(Math.max(0, this.planItems.length - 1), this.subIndex + 1);
				this.requestRender();
				return;
			}
			if (isConfirm) {
				const item = this.planItems[this.subIndex];
				if (item && this.applyPlanItem(item)) {
					this.reload(item.role);
					this.deps.onChanged("success", `saved routes.${item.role} = ${item.targetText} (user)`);
				}
				this.requestRender();
				return;
			}
			if (data === "a") {
				let count = 0;
				for (const item of this.planItems) {
					if (!item.accepted && this.applyPlanItem(item)) count += 1;
				}
				this.reload(this.selectedRow()?.role);
				if (count > 0) this.deps.onChanged("success", `applied ${count} planned route${count === 1 ? "" : "s"} (user)`);
				this.requestRender();
			}
			return;
		}

		// Table mode
		if (isCancel || data === "q") {
			this.deps.onClose();
			return;
		}
		if (isUp) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.requestRender();
			return;
		}
		if (isDown) {
			this.selectedIndex = Math.min(Math.max(0, this.rows.length - 1), this.selectedIndex + 1);
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.pageUp") || kb.matches(data, "tui.select.pageDown")) {
			const page = Math.max(3, this.bodyRows - 5);
			const delta = kb.matches(data, "tui.select.pageDown") ? page : -page;
			this.selectedIndex = Math.max(0, Math.min(this.rows.length - 1, this.selectedIndex + delta));
			this.requestRender();
			return;
		}
		if (isConfirm) {
			const row = this.selectedRow();
			if (row) this.deps.onPickModel(row);
			return;
		}
		if (data === "w") {
			if (this.selectedRow()) {
				this.mode = "why";
				this.requestRender();
			}
			return;
		}
		if (data === "c") {
			const row = this.selectedRow();
			if (row) {
				this.clearOptions = writableScopesForRole(this.deps.getSettings(), row.role);
				this.subIndex = 0;
				this.mode = "clear";
				this.requestRender();
			}
			return;
		}
		if (data === "u") {
			const sets = Object.keys(this.deps.getSettings().routeSets ?? {});
			const layers = routeLayersOf(this.deps.getSettings(), { includeDefault: false });
			const hasSessionSet = layers.some((layer) => layer.scope === "session" && layer.set !== undefined);
			this.setNames = hasSessionSet ? ["(clear)", ...sets] : sets;
			this.subIndex = 0;
			this.mode = "use";
			this.requestRender();
			return;
		}
		if (data === "p") {
			this.openPlanMode();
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
	if (scope === "session" || scope === "thread" || scope === "project.local" || scope === "user") return scope;
	return "session";
}
