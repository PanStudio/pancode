// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ProblemReportRows } from "../../contracts/problem-reports.js";
import type { StatusTone } from "../design/status-model.js";

export interface ProblemReportRowView {
	readonly tone: StatusTone;
	readonly stateLabel: string;
	readonly title: string;
	readonly href: string | null;
}

const REPORT_STATE_PRESENTATION: Readonly<Record<string, { tone: StatusTone; label: string }>> = {
	sent: { tone: "success", label: "Sent" },
	opened: { tone: "success", label: "Opened" },
	written: { tone: "success", label: "Written" },
	sending: { tone: "running", label: "Sending" },
	withdrawn: { tone: "neutral", label: "Withdrawn" },
	draft: { tone: "neutral", label: "Draft" },
};

/** Presentation for one recorded problem report row on the General settings page. */
export function problemReportRowView(row: ProblemReportRows["rows"][number]): ProblemReportRowView {
	const presentation = REPORT_STATE_PRESENTATION[row.state] ?? { tone: "neutral" as const, label: row.state };
	return {
		tone: presentation.tone,
		stateLabel: presentation.label,
		title: row.title || `${row.kind} report`,
		href: row.url && /^https?:\/\//.test(row.url) ? row.url : null,
	};
}
