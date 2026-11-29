// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Local lexical matching over skill text. No model call, no network, and no
 * request text ever leaves the process.
 *
 * Two callers with two different error costs share this vocabulary.
 * `promotion.ts` scores an *unsolicited* install offer, where a false positive
 * costs operator trust, so it keeps its own conservative thresholds on top of
 * these helpers. The catalog view filters a listing the model explicitly asked
 * to narrow, where the expensive error is the opposite one: a skill the
 * operator named that the filter silently hides. {@link lexicalMatches} is
 * tuned for that second case and is not a promotion matcher.
 */

import { GREEK_FUNCTION_WORDS } from "../../../core/greek-function-words.js";

/**
 * Words too common in a coding request to distinguish one skill from another.
 * Shared so both matchers agree about what carries no signal.
 */
const TOKEN_STOPWORDS = new Set([
	"the",
	"a",
	"an",
	"and",
	"or",
	"for",
	"with",
	"this",
	"that",
	"when",
	"what",
	"how",
	"into",
	"from",
	"use",
	"used",
	"using",
	"one",
	"not",
	"skill",
	"skills",
	"pancode",
	"please",
	"can",
	"you",
	"should",
	"would",
	"about",
	"need",
	"want",
	"help",
	"make",
	"file",
	"files",
	"code",
	// Function words that join any two requests. Without them `each`, `both`
	// and `other` alone made a worker-dispatch request match unrelated skills.
	"each",
	"both",
	"other",
	"others",
	"then",
	"them",
	"they",
	"their",
	"there",
	"these",
	"those",
	"which",
	"while",
	"will",
	"your",
	"yours",
	"yourself",
	"have",
	"been",
	"does",
	"just",
	"like",
	"over",
	"some",
	"such",
	"than",
	"very",
	"were",
	"where",
	"after",
	"before",
	"again",
	"also",
	"only",
	"same",
	"more",
	"most",
	"every",
	"many",
	"much",
	"must",
	"onto",
	"upon",
	"here",
]);

/** English and Greek words too common to tell one skill from another. */
function isStopword(token: string): boolean {
	return TOKEN_STOPWORDS.has(token) || GREEK_FUNCTION_WORDS.has(token);
}

/**
 * Accents and case folded, punctuation to spaces, whitespace collapsed. Folding
 * combining marks and the Greek final sigma lets a Greek request typed without
 * tonos or in capitals (which drop it) match an accented trigger; the NFC pass
 * recomposes what is left, so a Hangul syllable stays one letter.
 */
export function normalize(text: string): string {
	return text
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.normalize("NFC")
		.toLowerCase()
		.replace(/ς/gu, "σ")
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Distinctive tokens: 4+ chars and outside the stopword set.
 *
 * The 4-character floor belongs to the promotion matcher, which fires an offer
 * nobody asked for and must not do so on `tdd` appearing in a sentence. The
 * catalog filter deliberately does not use this.
 */
export function distinctiveTokens(text: string): Set<string> {
	return new Set(
		normalize(text)
			.split(" ")
			.filter((token) => token.length >= 4 && !isStopword(token)),
	);
}

/** How many of a multi-word query's tokens a row has to carry. */
export type LexicalMatchMode = "all" | "any";

/** Query tokens worth matching on: 2+ chars, outside the stopword set. */
function queryTokens(normalizedQuery: string): string[] {
	return normalizedQuery.split(" ").filter((token) => token.length >= 2 && !isStopword(token));
}

/**
 * A token matches a word outright, or as its prefix once it is 3+ characters.
 *
 * Prefix matching is what makes `conflict` find `resolve-merge-conflicts` and
 * `worktree` find `worktree-create`. It is floored at 3 characters so a
 * two-letter token cannot match most of the catalog.
 */
function wordMatches(words: ReadonlySet<string>, token: string): boolean {
	if (words.has(token)) return true;
	if (token.length < 3) return false;
	for (const word of words) {
		if (word.startsWith(token)) return true;
	}
	return false;
}

/**
 * Does `haystack` match `query`?
 *
 * An empty query matches everything, so a caller can pass the operator's
 * argument through without branching.
 *
 * The whole query matching as a word sequence always wins, which is how a name
 * shorter than the token floor (`tdd`, `prd`) stays findable by typing it. The
 * sequence is matched with word boundaries on both ends, so `git` does not hit
 * `digital`.
 *
 * Failing that, the query is tokenized and matched per token. `mode` decides
 * whether every token must land or any one of them may: the catalog view tries
 * `all` first and only falls back to `any` when that returned nothing, so a
 * precise query narrows and a conversational one still finds something instead
 * of an empty page.
 */
export function lexicalMatches(query: string, haystack: string, mode: LexicalMatchMode = "all"): boolean {
	const normalizedQuery = normalize(query);
	if (normalizedQuery.length === 0) return true;
	const normalizedHaystack = normalize(haystack);
	if (` ${normalizedHaystack} `.includes(` ${normalizedQuery} `)) return true;
	const tokens = queryTokens(normalizedQuery);
	if (tokens.length === 0) return false;
	const words = new Set(normalizedHaystack.split(" ").filter((word) => word.length > 0));
	return mode === "all"
		? tokens.every((token) => wordMatches(words, token))
		: tokens.some((token) => wordMatches(words, token));
}
