// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
const PLAN_REQUEST = /\bplan(?:s|ning)?\b/iu;
const DISCUSSION_REQUEST =
	/^\s*(?:(?:let['’]s|let us|please|(?:can|could|would) (?:we|you)|i want to)\s+)?discuss\b|^\s*(?:(?:this is|for|just|only|continue the)\s+)?discussion\b|^\s*.{0,100}\b(?:me|i(?:['’]m| am))\s+sharing\b/iu;
const LONG_MESSAGE_CHARS = 4_000;
const PLAN_APPROVAL_PHRASE =
	/(?<!\b(?:do\s+not|don['’]t|never|not)\s+)\b(?:(?:(?:the|this|that|your)\s+)?(?:[\w#-]+\s+){0,2}plans?\s+(?:is|are|looks?|sounds?|seems?)\s+(?:ok|okay|good|fine|great|solid|approved|lgtm|ready)\b|(?:approve[ds]?|accept(?:ed)?|ok(?:ay)?\s+with|lgtm\s+(?:on|with)|go\s+ahead\s+with|proceed\s+with|carry\s+out|execute|implement|follow)\s+(?:the|this|that|your)\s+(?:[\w#-]+\s+){0,2}plans?\b|(?:[\w#-]+\s+)?plans?\s*[:-]\s*(?:ok|okay|approved|lgtm|good|fine)\b)/giu;

/** Strip code fences, attachments, blockquotes, and long pasted tails down to the operator's own request (#431). */
export function operatorPlanRequestText(text: string, promptChars?: unknown): string {
	const long = typeof promptChars === "number" ? promptChars > LONG_MESSAGE_CHARS : text.length > LONG_MESSAGE_CHARS;
	const prose =
		text
			.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*(?:\n|$)|$)/gmu, "\n")
			.replace(/<file\b[^>]*>[\s\S]*?(?:<\/file>|$)/giu, "\n")
			.replace(/<(?:paste|pasted|attachment)\b[^>]*>[\s\S]*?(?:<\/(?:paste|pasted|attachment)>|$)/giu, "\n")
			.replace(/^[ \t]*>[^\n]*/gmu, "")
			.split(/\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]/iu)[0] ?? "";
	// Pi expands its visible paste tokens before submit. Headless input has no
	// provenance either, so a long unmarked tail belongs to the document (#431).
	return long
		? (prose
				.trimStart()
				.split(/\n[ \t]*\n/u)[0]
				?.slice(0, LONG_MESSAGE_CHARS) ?? "")
		: prose;
}

/** Drop inline code, file paths, dotted/underscored/hyphenated identifiers (except `plan-only`), and approval phrases (item 287). */
function stripNonRequestPlanMentions(text: string): string {
	return text
		.replace(/`[^`\n]+`/gu, " ")
		.replace(/(?<![\w-])[^\s"'()[\]{}]*[\\/][^\s"'()[\]{}]*/gu, " ")
		.replace(/\b[\w-]+(?:\.[\w-]+)+\b/gu, " ")
		.replace(/\b\w*_\w*\b/gu, " ")
		.replace(/(?<![\w-])(?!plan-only\b)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+(?![\w-])/giu, " ")
		.replace(PLAN_APPROVAL_PHRASE, " ");
}

/** Whether the operator's request asks for a plan (excluding pasted evidence, paths/identifiers, approvals, and discussions; #431, 287). */
export function isPlanRequest(text: string, promptChars?: unknown): boolean {
	const request = operatorPlanRequestText(text, promptChars);
	if (DISCUSSION_REQUEST.test(request)) return false;
	return PLAN_REQUEST.test(stripNonRequestPlanMentions(request));
}

/**
 * Explicit plan-only wording in the operator request, shared by the close gate and card.
 * "Don't implement yet" counts: it asks for the plan now and the work later.
 */
export function isPlanOnlyRequest(text: string): boolean {
	return (
		/\bplan(?:s|ning)?\b/iu.test(text) &&
		(/\bplan[ -]only\b|\bonly\s+(?:a\s+|the\s+)?plan\b/iu.test(text) ||
			/\b(?:do\s+not|don['’]t|never)\s+(?:(?:edit|modify|change)\s+(?:anything|(?:any\s+)?(?:files|code))|(?:implement|execute)(?:\s+(?:anything|it|the\s+plan))?)(?:\s+yet)?(?=\s*(?:[.;,!]|$))|\bno\s+(?:edits|implementation)(?=\s*(?:[.;,!]|$))/iu.test(
				text,
			))
	);
}

/**
 * A question that closes a plan: the contract's wording, or a card offering the
 * close options the contract teaches. Three of three Haiku runs on one design
 * request worded their own question over those options, and reading only the
 * wording asked the operator a second time after they had answered.
 */
export function isPlanCloseQuestion(question: unknown): boolean {
	if (question === null || typeof question !== "object") return false;
	const { question: text, options } = question as { question?: unknown; options?: unknown };
	if (typeof text === "string" && /^carry out this plan\?/iu.test(text.trim())) return true;
	return (
		Array.isArray(options) &&
		options.some((option) => {
			const label = typeof option === "string" ? option : (option as { label?: unknown } | null)?.label;
			return typeof label === "string" && /^(?:keep|revise) (?:the|this) plan\b/iu.test(label.trim());
		})
	);
}

/** Remove a trailing prose close duplicated by the harness card (flywheel p9/D4). */
export function stripPlanCloseOptions(text: string): string {
	return text
		.replace(
			/(?:\n[ \t]*)+(?:[-*] |\d+\. )(?:\*\*)?(?:Keep (?:this|the) plan|Proceed\b)[^\n]*(?:\n[ \t]*(?:[-*] |\d+\. )[^\n]*)*\n?[ \t]*$/iu,
			"",
		)
		.trimEnd();
}
