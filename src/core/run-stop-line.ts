// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What tells a model the limits of a run the host stops outright: a headless main run, an external CLI or SDK worker
 * and an ACP peer. A native worker has a handback round and is told so instead (`workerLimitsLine`).
 *
 * Fixed text, never a count of what is left: a visible countdown makes a model quit early. It names the run of its own
 * message, because a resumed session keeps the lines of its earlier runs in its history.
 */
export function runStopLine(stops: ReadonlyArray<string>): string {
	if (stops.length === 0) return "";
	const at =
		stops.length === 1 ? stops[0] : `${stops.slice(0, -1).join(", ")} or ${stops.at(-1)}, whichever comes first`;
	return `Run limits: the host stops the run this message belongs to at ${at}, and it does not ask for a report before that. Work at your normal pace and skip no step because of a limit. When little of one is left, stop exploring and give your final report: what is done and what is not.`;
}
