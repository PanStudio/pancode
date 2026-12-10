// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Pure decision logic for the GUI's editable routes table. */

import type { AcpRouteEntryValue, AcpRouteRow, AcpRouteScope, AcpRoutesSetParams } from "../../contracts/wire.js";

export type EditableRouteScope = Extract<AcpRouteScope, "user" | "project.local">;

export interface RouteEditDraft {
	readonly role: string;
	/** Comma-separated targets (`connection/model[:thinking]`, `main`, or `off`). Empty clears the entry. */
	readonly targetsText: string;
	/** Comma-separated fleet host ids (optional). */
	readonly hostsText: string;
	readonly order: "listed" | "measured";
	readonly scope: EditableRouteScope;
}

export function initialRouteDraft(row: AcpRouteRow, hasWorkspace: boolean): RouteEditDraft {
	const targets =
		row.status === "off" ? "off" : row.status === "routed" ? [row.targetText, ...row.fallbacks].join(", ") : "";
	const defaultScope: EditableRouteScope =
		hasWorkspace && row.origin?.scope === "project.local" ? "project.local" : "user";
	return {
		role: row.role,
		targetsText: targets,
		hostsText: row.hosts.join(", "),
		order: row.order,
		scope: defaultScope,
	};
}

export function routeDraftsEqual(a: RouteEditDraft, b: RouteEditDraft): boolean {
	return (
		a.targetsText === b.targetsText &&
		a.hostsText === b.hostsText &&
		a.order === b.order &&
		a.scope === b.scope
	);
}

/** False for an untouched draft: it holds the resolved route, and saving it would pin a default at the draft's scope. */
export function routeDraftChanged(draft: RouteEditDraft, row: AcpRouteRow, hasWorkspace: boolean): boolean {
	return !routeDraftsEqual(draft, initialRouteDraft(row, hasWorkspace));
}

export type RouteEditSubmitAction =
	| { readonly kind: "close" }
	| { readonly kind: "conflict"; readonly latest: RouteEditDraft }
	| { readonly kind: "save"; readonly payload: AcpRoutesSetParams };

/**
 * Decide how saving an open route editor behaves when the live row may have refreshed since opening.
 * An untouched draft closes without writing, so a stale opening draft never overwrites a newer row.
 * An edited draft whose underlying row changed raises a conflict until the operator reloads or confirms overwrite.
 */
export function resolveRouteDraftSubmit(
	draft: RouteEditDraft,
	opening: RouteEditDraft,
	currentRow: AcpRouteRow,
	hasWorkspace: boolean,
	acknowledgedLatest: RouteEditDraft | null = null,
): RouteEditSubmitAction {
	if (routeDraftsEqual(draft, opening)) return { kind: "close" };
	const latest = initialRouteDraft(currentRow, hasWorkspace);
	if (!routeDraftsEqual(opening, latest) && (acknowledgedLatest === null || !routeDraftsEqual(acknowledgedLatest, latest))) {
		return { kind: "conflict", latest };
	}
	return { kind: "save", payload: routeSetPayload(draft) };
}

export function buildRouteEntryFromDraft(draft: RouteEditDraft): AcpRouteEntryValue {
	const targets = draft.targetsText
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
	const hosts = draft.hostsText
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
	if (targets.length === 0 && hosts.length === 0) return null;
	if (targets.length === 1 && targets[0] === "off" && hosts.length === 0) return "off";
	if (hosts.length === 0 && draft.order === "listed") {
		return targets.length === 1 ? (targets[0] as string) : targets;
	}
	return {
		...(targets.length === 1 ? { to: targets[0] as string } : targets.length > 1 ? { to: targets } : {}),
		...(hosts.length === 1 ? { host: hosts[0] as string } : hosts.length > 1 ? { host: hosts } : {}),
		...(draft.order === "measured" ? { order: "measured" as const } : {}),
	};
}

export function routeSetPayload(draft: RouteEditDraft): AcpRoutesSetParams {
	return {
		role: draft.role,
		entry: buildRouteEntryFromDraft(draft),
		scope: draft.scope,
	};
}

export function routeClearPayload(role: string, scope: EditableRouteScope): AcpRoutesSetParams {
	return { role, entry: null, scope };
}

export function routeUseSetPayload(name: string | null, scope: EditableRouteScope): AcpRoutesSetParams {
	return { role: "use", entry: name && name.trim().length > 0 ? name.trim() : null, scope };
}

export function routeGroupLabel(group: AcpRouteRow["group"]): string {
	switch (group) {
		case "main":
			return "Main";
		case "side":
			return "Side roles";
		case "agents":
			return "Agents";
	}
}

export function groupRouteRows(
	rows: ReadonlyArray<AcpRouteRow>,
): Array<{ group: AcpRouteRow["group"]; label: string; rows: AcpRouteRow[] }> {
	const groups: Array<AcpRouteRow["group"]> = ["main", "side", "agents"];
	return groups
		.map((group) => ({
			group,
			label: routeGroupLabel(group),
			rows: rows.filter((row) => row.group === group),
		}))
		.filter((section) => section.rows.length > 0);
}
