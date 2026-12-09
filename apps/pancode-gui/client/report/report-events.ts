// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// How any part of the app asks the shell to open the report dialog: the palette's `report` action, the help
// dialog and a failed turn's "Report this". The shell owns the one dialog and the active project.

const EVENT = "pancode:report-problem";

export interface ReportRequest {
	/** The project the report belongs to, when a page opens the dialog for a selected project. */
	workspaceId?: string;
	/** The session a failed card reports on; its recorded observations fill the draft on the host. */
	sessionId?: string;
	/** A short title the host starts the draft with, such as the failed run it came from. */
	summary?: string;
	/** A saved, unsent draft to review and send instead of a new one, such as an agent's (#4). */
	draftId?: string;
}

export function requestReport(request: ReportRequest = {}): void {
	window.dispatchEvent(new CustomEvent<ReportRequest>(EVENT, { detail: request }));
}

export function onReportRequest(listener: (request: ReportRequest) => void): () => void {
	const handle = (event: Event) => listener((event as CustomEvent<ReportRequest>).detail ?? {});
	window.addEventListener(EVENT, handle);
	return () => window.removeEventListener(EVENT, handle);
}
