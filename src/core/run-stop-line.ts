// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { formatLimit } from "./format-time.js";

/** One limit that stops a run. */
interface RunStop {
	/** The limit as the line names it: `16 tool calls`. */
	at: string;
	/** What to keep of it for the report; absent for one the model cannot follow, such as spend. */
	keep?: string;
}

export const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

const either = (parts: ReadonlyArray<string>): string =>
	parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} or ${parts.at(-1)}`;

/** Three calls or one minute are enough to report; of a short limit a quarter, or the run would report at once. */
export function countStop(count: number, noun: string): RunStop {
	return { at: counted(count, noun), keep: counted(Math.min(3, Math.ceil(count / 4)), noun) };
}

export function clockStop(ms: number, start: string): RunStop {
	const seconds = Math.min(60, Math.ceil(ms / 4_000));
	return { at: `${formatLimit(ms)} ${start}`, keep: seconds === 60 ? "1 minute" : counted(seconds, "second") };
}

/**
 * What tells a model the limits of a run the host stops outright: a headless main run, an external CLI or SDK worker
 * and an ACP peer. A native worker has a handback round and is told so instead (`workerLimitsLine`).
 *
 * Fixed text, never a count of what is left: a visible countdown makes a model quit early. It says how much to keep for
 * the report, because "when little is left" made models quit at half. It names the run of its own message, because a
 * resumed session keeps the lines of its earlier runs in its history. Only a main run has `finish` and a call limit
 * that refuses a whole batch (`createRunCapCounter`), so only it is told of them.
 */
export function runStopLine(
	stops: ReadonlyArray<RunStop>,
	main: { finish: boolean; callLimit: boolean } = { finish: false, callLimit: false },
): string {
	if (stops.length === 0) return "";
	const at = `${either(stops.map((stop) => stop.at))}${stops.length > 1 ? ", whichever comes first" : ""}`;
	const calls = main.callLimit
		? ` Every tool call counts, ${main.finish ? "`finish` and " : ""}task-board calls included, and a batch that would pass the call limit is refused whole.`
		: "";
	const keep = either(stops.flatMap((stop) => stop.keep ?? []));
	const until = keep.length > 0 ? `you have about ${keep} left` : "little of it is left";
	const close = main.finish ? ", with a `finish` call beside it: a report alone does not end the run" : "";
	return `Run limits: the host stops the run this message belongs to at ${at}, without asking for a report.${calls} Keep working and skip no step until ${until}; then report what is done, what is not and any step you skipped${close}.`;
}
