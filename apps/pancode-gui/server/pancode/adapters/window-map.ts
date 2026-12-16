// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isSurfaceState } from "../../../../../src/core/views/surface-state.js";
import { workerWindowView } from "../../../../../src/tools/window-map.js";
import type { WindowSurfaceItem, WindowSurfaces } from "../../../contracts/window-surfaces.js";

const MAX_SURFACES = 512;

function boundedText(value: unknown, maxLength: number): string | null {
	if (typeof value !== "string" || value.length === 0) return null;
	return value.slice(0, maxLength);
}

/** Read-only snapshot of live PanCode window surfaces; empty when no PanCode window is reachable. */
export async function readWindowSurfaces(): Promise<WindowSurfaces> {
	let raw: Array<Record<string, unknown>> | null;
	try {
		raw = await workerWindowView();
	} catch {
		return { surfaces: [] };
	}
	if (!raw) return { surfaces: [] };
	const surfaces: WindowSurfaceItem[] = [];
	for (const item of raw) {
		if (surfaces.length >= MAX_SURFACES) break;
		const kind = item.kind === "tab" || item.kind === "pane" ? item.kind : null;
		if (kind === null) continue;
		const title = typeof item.title === "string" ? item.title.slice(0, 512) : "";
		const state = typeof item.state === "string" && isSurfaceState(item.state) ? item.state : null;
		surfaces.push({
			kind,
			title,
			folder: boundedText(item.folder, 1024),
			openedBy: boundedText(item.openedBy, 256),
			content: boundedText(item.runs, 256),
			state,
			focused: item.focused === true,
			hidden: item.hidden === true,
			floating: item.floating === true,
		});
	}
	return { surfaces };
}
