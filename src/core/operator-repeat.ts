// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Operator wording that asks for the same command to run again. A repeat the
 * operator requested in the current turn is the task, not a repeated mistake
 * (p8/B5), so memory reminders stay quiet and the loop guard admits one extra
 * identical attempt (three total; the fourth still blocks).
 */
const OPERATOR_REPEAT_REQUEST =
	/\b(?:again|twice|thrice|(?:a|the)\s+(?:second|third)\s+time|second\s+run|once\s+more|one\s+more\s+time|(?:two|three)\s+(?:times|runs))\b/iu;
const OPERATOR_COMMAND_REQUEST =
	/^(?:(?:please|then|and)\s+|(?:can|could|would)\s+you\s+)*(run|execute|invoke|try|re-?run|re-?try|repeat)\b/iu;
const OPERATOR_COUNTED_FAILURE_KEEP =
	/^(?:(?:please|then|and)\s+|(?:can|could|would)\s+you\s+)*keep\s+(?:the\s+)?[^.\n!?;,]*\b(?:argument|flag|value)\s+(?:exactly\s+)?as\s+it\s+is\s+until\b[^.\n!?;,]*\bfail(?:s|ed)\s+(?:three|3)\s+times\b/iu;

export function operatorRequestsCommandRepeat(text: string): boolean {
	// p8/B5 applies to affirmative command requests. A task about a retry
	// handler or a prohibition on running again must retain failure warnings.
	return text.split(/[\n!?;,]+|\.(?:\s+|$)/u).some((clause) => {
		const request = clause.trim();
		if (/\b(?:not|never|avoid|stop|without)\b|\bdon['’]?t\b/iu.test(request)) return false;
		if (OPERATOR_COUNTED_FAILURE_KEEP.test(request)) return true;
		const command = OPERATOR_COMMAND_REQUEST.exec(request)?.[1];
		return (
			command !== undefined && (/^(?:re-?run|re-?try|repeat)$/iu.test(command) || OPERATOR_REPEAT_REQUEST.test(request))
		);
	});
}
