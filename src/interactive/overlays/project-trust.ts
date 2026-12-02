// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	type ProjectTrustCardModel,
	projectTrustCardReviewFiles,
	projectTrustCardReviewLines,
} from "../../cli/project-trust-card.js";
import { MCP_TRUST_ACTION_CLASSES } from "../../domains/mcp/index.js";
import type { TUI } from "../../engine/tui.js";
import { type ListOverlayHandle, openListOverlay } from "./list-overlay.js";
import type { ListOverlayItem } from "./list-overlay-model.js";

const TRUST = "action:trust";
const SKIP = "action:skip";

/**
 * The launch card's in-session form, for `/trust` and for a `/reload` that found
 * new or changed project configuration. Enter on a surface is Review: its pane
 * holds the summary and every file in full. Trust all writes the records and
 * restarts into the session; Not now and Esc trust nothing.
 */
export function openProjectTrustOverlay(
	tui: TUI,
	model: ProjectTrustCardModel,
	deps: { onTrust: () => void; onClose: () => void },
): ListOverlayHandle {
	const surfaces: ListOverlayItem[] = model.surfaces.map((item) => ({
		id: `surface:${item.surface}`,
		label: item.surface,
		...(item.changed ? { meta: "changed since you trusted it" } : {}),
		group: "Review",
		searchGroup: false,
		detail: () => [
			...item.summary,
			...projectTrustCardReviewFiles({ workspaceRoot: model.workspaceRoot, surfaces: [item] }).flatMap((file) => [
				"",
				...projectTrustCardReviewLines(file),
			]),
		],
		detailFormat: "rows",
	}));
	const mcpItems: ListOverlayItem[] = (model.untrustedMcp ?? []).map((server) => ({
		id: `mcp:${server.id}`,
		label: `mcp: ${server.id} (${server.scope})`,
		meta: "needs /mcp trust",
		group: "MCP servers (approve separately)",
		searchGroup: false,
		detail: () => [
			`MCP server '${server.id}' (${server.scope} scope) is not trusted for this workspace.`,
			...(server.reason ? [`Reason: ${server.reason}`] : []),
			"",
			"Trust all applies to .pancode project surfaces only. Approve this MCP server separately:",
			`  /mcp trust ${server.id} [${MCP_TRUST_ACTION_CLASSES.join("|")}]`,
			`  /mcp trust ${server.id} --surface`,
			"  /reload mcp",
		],
		detailFormat: "rows",
	}));
	const handle = openListOverlay(tui, {
		markerId: "project-trust",
		title: "Project configuration",
		unit: "rows",
		status: () => `This project has its own PanCode configuration. It applies only after you trust it.`,
		items: [
			...surfaces,
			...mcpItems,
			{ id: TRUST, label: "Trust all and restart", group: "Decide", searchGroup: false },
			{ id: SKIP, label: "Not now", group: "Decide", searchGroup: false },
		],
		hints: (selected) =>
			selected?.id === TRUST
				? [{ key: "Enter", verb: "trust all and restart", short: "trust", critical: true }]
				: selected?.id === SKIP
					? [{ key: "Enter", verb: "close without trusting", short: "close" }]
					: [{ key: "Enter", verb: "review", critical: true }],
		leadWithHints: true,
		onSelect: (item) => {
			if (item.id === TRUST) deps.onTrust();
			else if (item.id === SKIP) deps.onClose();
			else handle.openDetail();
		},
		onClose: deps.onClose,
	});
	return handle;
}
