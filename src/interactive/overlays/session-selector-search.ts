// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SessionMeta, UnreadableSession } from "../../domains/session/contract.js";
import { fuzzyMatch } from "../../engine/tui.js";

export type PickerSessionEntry =
	| { kind: "session"; meta: SessionMeta }
	| { kind: "unreadable"; session: UnreadableSession };

/**
 * Match tiers, best first. Each token is scored by the best field it matches;
 * tiers dominate fuzzy scores so an exact hit anywhere beats a scattered
 * subsequence in a short field.
 */
const TIER_NAME = 0;
const TIER_TEXT = 1;
const TIER_FUZZY = 2;
const TIER_WEIGHT = 1_000_000;

function tierScore(tier: number, score = 0): number {
	return tier * TIER_WEIGHT + score;
}

function matchLiteralToken(meta: SessionMeta, lowerToken: string, rawToken: string): number | undefined {
	const name = meta.name ?? "";
	if (name.toLowerCase().includes(lowerToken)) return tierScore(TIER_NAME, fuzzyMatch(rawToken, name).score);
	if (meta.id.toLowerCase().includes(lowerToken)) return tierScore(TIER_TEXT);
	if ((meta.firstMessagePreview ?? "").toLowerCase().includes(lowerToken)) return tierScore(TIER_TEXT);
	if ((meta.cwd ?? "").toLowerCase().includes(lowerToken)) return tierScore(TIER_TEXT);
	if (meta.labels?.some((label) => label.toLowerCase().includes(lowerToken))) return tierScore(TIER_TEXT);
	if (meta.connection || meta.model) {
		const route = `${meta.connection ?? ""}/${meta.model ?? ""}`.toLowerCase();
		if (route.includes(lowerToken)) return tierScore(TIER_TEXT);
	}
	if (
		(meta.createdAt ?? "").toLowerCase().includes(lowerToken) ||
		(meta.endedAt ?? "").toLowerCase().includes(lowerToken) ||
		(meta.lastActivityAt ?? "").toLowerCase().includes(lowerToken)
	) {
		return tierScore(TIER_TEXT);
	}
	return undefined;
}

/**
 * Match one token against each session field separately so tokens never bridge
 * field boundaries. Ids, timestamps and message previews match by exact
 * substring only so scattered characters in UUIDs or prompts are not noise;
 * name, cwd and labels also allow fuzzy matching.
 */
function matchToken(meta: SessionMeta, token: string): number | undefined {
	const literal = matchLiteralToken(meta, token.toLowerCase(), token);
	if (literal !== undefined) return literal;

	let best: number | undefined;
	const fuzzyFields = [meta.name ?? "", meta.cwd ?? "", ...(meta.labels ?? [])];
	for (const field of fuzzyFields) {
		if (!field) continue;
		const matched = fuzzyMatch(token, field);
		if (matched.matches && (best === undefined || matched.score < best)) best = matched.score;
	}
	return best === undefined ? undefined : tierScore(TIER_FUZZY, best);
}

function matchUnreadableToken(session: UnreadableSession, token: string): number | undefined {
	const lower = token.toLowerCase();
	if ("unreadable".includes(lower)) return tierScore(TIER_TEXT);
	if (session.id.toLowerCase().includes(lower)) return tierScore(TIER_TEXT);
	if (session.reason.toLowerCase().includes(lower)) return tierScore(TIER_TEXT);
	if (session.path.toLowerCase().includes(lower)) return tierScore(TIER_TEXT);
	if (session.cwd.toLowerCase().includes(lower)) return tierScore(TIER_TEXT);
	if (session.lastActivityAt.toLowerCase().includes(lower)) return tierScore(TIER_TEXT);
	let best: number | undefined;
	for (const field of [session.reason, session.path, session.cwd]) {
		if (!field) continue;
		const matched = fuzzyMatch(token, field);
		if (matched.matches && (best === undefined || matched.score < best)) best = matched.score;
	}
	return best === undefined ? undefined : tierScore(TIER_FUZZY, best);
}

/**
 * Filter sessions by a tokenized query, preserving the input order when the
 * query is empty. Every whitespace-separated token must match at least one
 * field; results are ranked by best tier then fuzzy score.
 */
export function filterSessions(sessions: ReadonlyArray<SessionMeta>, query: string): SessionMeta[] {
	return filterPickerEntries(
		sessions.map((meta) => ({ kind: "session" as const, meta })),
		query,
	).flatMap((entry) => (entry.kind === "session" ? [entry.meta] : []));
}

/** Filter both readable and unreadable picker entries with the same tokenized ranking. */
export function filterPickerEntries(entries: ReadonlyArray<PickerSessionEntry>, query: string): PickerSessionEntry[] {
	const tokens = query.trim().split(/\s+/u).filter(Boolean);
	if (tokens.length === 0) return [...entries];

	const matches: Array<{ entry: PickerSessionEntry; score: number }> = [];
	for (const entry of entries) {
		let totalScore = 0;
		let allMatch = true;
		for (const token of tokens) {
			const score = entry.kind === "session" ? matchToken(entry.meta, token) : matchUnreadableToken(entry.session, token);
			if (score === undefined) {
				allMatch = false;
				break;
			}
			totalScore += score;
		}
		if (allMatch) matches.push({ entry, score: totalScore });
	}
	matches.sort((a, b) => a.score - b.score);
	return matches.map((match) => match.entry);
}
