// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { clockLocal } from "../../core/format-time.js";
import { SESSION_CODE_CONSENT_RULE_ID, SHELL_EGRESS_RULE_ID } from "../../core/views/approval-words.js";
import { truncateToWidth } from "../../engine/tui.js";
import { allowedPermissions, approvalRisk } from "../../session-control/permission-history.js";
import { RISK_MARK } from "../decision-island.js";
import { fitSides, frame, GLYPH, pancodeTheme, toneRole } from "../theme/index.js";

const VISIBLE_ROWS = 3;

function formatDecisionGrantRow(
	theme: ReturnType<typeof pancodeTheme>,
	grant: ReturnType<typeof allowedPermissions>[number],
	rowWidth: number,
): string {
	const risk = approvalRisk(grant.risk);
	const rule = grant.axis.kind === "net" ? grant.axis.ruleId : null;
	const kind = grant.risk.escapes
		? "shell escape"
		: rule === SESSION_CODE_CONSENT_RULE_ID
			? "test runner"
			: rule === SHELL_EGRESS_RULE_ID
				? "network access"
				: (grant.artifactKind?.replaceAll("-", " ") ?? grant.tool);
	return fitSides(
		theme,
		[
			{ text: RISK_MARK[risk].glyph, paint: (glyph) => theme.fg(toneRole(risk), glyph), lead: true },
			{ text: clockLocal(grant.at).slice(0, 5), paint: (time) => theme.fg("annotation", time), lead: true },
			{ text: truncateToWidth(kind, 17, GLYPH.ellipsis, false), lead: true },
			{ text: grant.target, elide: { rank: 0, min: 14 } },
		],
		[
			...(grant.by ? [{ text: grant.by, elide: { rank: 1, min: 6 }, drop: 2, lead: true }] : []),
			...(grant.lifetime ? [{ text: grant.lifetime, paint: (text: string) => theme.fg("annotation", text) }] : []),
		],
		rowWidth,
	);
}

/** Rows for the Expanded Footer's `Decisions` board (unframed, bounded to `maxRows`). */
export function renderDecisionHistoryRows(
	sessionId: string | null,
	width: number,
	maxRows = VISIBLE_ROWS,
): { readonly rows: string[]; readonly total: number } {
	const theme = pancodeTheme();
	const grants = sessionId === null ? [] : allowedPermissions(sessionId);
	const limit = Math.max(1, maxRows);
	const shown = grants.slice(0, limit);
	const rowWidth = Math.max(16, width);
	const rows =
		shown.length === 0
			? [theme.fg("annotation", "No approvals recorded in this process yet.")]
			: shown.map((grant) => formatDecisionGrantRow(theme, grant, rowWidth));
	return { rows, total: grants.length };
}

export function renderDecisionHistory(sessionId: string, width: number): string[] {
	const theme = pancodeTheme();
	const grants = allowedPermissions(sessionId);
	const shown = grants.slice(0, VISIBLE_ROWS);
	const rows = shown.map((grant) => formatDecisionGrantRow(theme, grant, width - 4));
	return frame(
		theme,
		"Allowed this session",
		rows.length === 0 ? [theme.fg("annotation", "No approvals recorded in this process yet.")] : rows,
		width,
		{ rightMeta: `${shown.length} of ${grants.length}` },
	);
}
