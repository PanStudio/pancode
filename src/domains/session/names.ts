// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SessionListing, SessionMeta } from "./contract.js";
import type { SessionEntry } from "./entries.js";
import { listSessionMetasForCwd, sessionListingFor } from "./history.js";
import { operatorTextOfUserPayload } from "./listing-scan.js";

const AMBIGUOUS_IDS_SHOWN = 8;

/** ID lookups retain precedence over names, including ambiguous ID prefixes (#443). */
export function resolveSessionTarget(
	sessions: ReadonlyArray<Pick<SessionMeta, "id" | "name">>,
	target: string,
): { id: string } | { miss: string } {
	// Every id starts with the empty string, so a blank selector (an unset shell variable) would pick the sole session.
	if (target.trim().length === 0) return { miss: "a session selector cannot be empty" };
	if (sessions.some((session) => session.id === target)) return { id: target };
	const prefixes = sessions.filter((session) => session.id.startsWith(target));
	const matches = prefixes.length > 0 ? prefixes : sessions.filter((session) => session.name === target);
	if (matches.length === 1 && matches[0]) return { id: matches[0].id };
	if (matches.length === 0)
		return {
			miss: `no session matches ${target}; run 'pancode session history --all-projects' for saved sessions or 'pancode session list' for open ones`,
		};
	// The ids let the caller retype a longer prefix at once, as run --resume lists them.
	const shown = matches.slice(0, AMBIGUOUS_IDS_SHOWN).map((session) => session.id);
	const more = matches.length > shown.length ? `, and ${matches.length - shown.length} more` : "";
	return { miss: `${target} matches ${matches.length} sessions: ${shown.join(", ")}${more}` };
}

/**
 * A session about to be opened by its id or an id prefix, without the project's full listing: meta.json holds every id,
 * and only the target's ledger is read. Anything but one readable hit returns null so the caller takes the full listing,
 * and misses, ambiguity and unreadable sessions read as they do there. So does a name, whose newest record a ledger may
 * hold: only the full listing sees that two sessions share it.
 */
export function openingListing(cwd: string, target: string): { id: string; listing: SessionListing } | null {
	const match = resolveSessionTarget(listSessionMetasForCwd(cwd), target);
	if (!("id" in match) || !match.id.startsWith(target)) return null;
	const listing = sessionListingFor(cwd, match.id);
	const hit = listing.sessions[0];
	return hit ? { id: hit.id, listing } : null;
}

/** A bounded title from operator text only; no provider or model is involved (#443). */
export function suggestSessionName(entries: ReadonlyArray<SessionEntry>): string | null {
	for (const entry of entries) {
		if (entry.kind !== "message" || entry.role !== "user") continue;
		const text = operatorTextOfUserPayload(entry.payload);
		if (!text) continue;
		const words = text
			.replace(/[^\p{L}\p{N}\s._-]/gu, " ")
			.trim()
			.split(/\s+/u)
			.filter(Boolean);
		const name = Array.from(words.slice(0, 7).join(" ")).slice(0, 60).join("").trim();
		if (name) return name;
	}
	return null;
}
