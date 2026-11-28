import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CampaignContextFacts } from "./types.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** A telemetry fact's value only when the provider or a local count measured it; estimates and unknowns count as none. */
function measured(fact: unknown): number | null {
	return isRecord(fact) && fact.kind === "measured" ? finite(fact.value) : null;
}

const bump = (counts: Record<string, number>, key: string, by = 1): void => {
	counts[key] = (counts[key] ?? 0) + by;
};

export function emptyContextFacts(): CampaignContextFacts {
	return {
		sessions: 0,
		calls: 0,
		window: null,
		peakContextTokens: null,
		peakPromptTokens: null,
		folds: { count: 0, byCheckpoint: {}, tokensRemoved: 0 },
		pruned: {},
		compactions: {},
		cache: { verdicts: {}, coldReasons: {}, cacheReadTokens: 0, rePrefilledTokens: 0 },
	};
}

/** One journal line is a JSON record, optionally followed by a tab and its `#<hash>` integrity tag. */
function parseLine(line: string): Record<string, unknown> | null {
	const tag = line.lastIndexOf("\t#");
	try {
		const record: unknown = JSON.parse(tag >= 0 ? line.slice(0, tag) : line);
		return isRecord(record) ? record : null;
	} catch {
		// A torn last line of a run that was stopped mid-write carries no fact.
		return null;
	}
}

function foldRecord(facts: CampaignContextFacts, kind: string, data: Record<string, unknown>): void {
	switch (kind) {
		case "context.snapshotted": {
			const tokens = finite(data.estimatedTokens);
			if (tokens !== null) facts.peakContextTokens = Math.max(facts.peakContextTokens ?? 0, tokens);
			const window = isRecord(data.window) ? finite(data.window.effective) : null;
			if (window !== null) facts.window = window;
			return;
		}
		case "call.settled": {
			facts.calls++;
			const usage = isRecord(data.usage) ? data.usage : {};
			const total = measured(usage.total);
			const output = measured(usage.output);
			if (total !== null && output !== null)
				facts.peakPromptTokens = Math.max(facts.peakPromptTokens ?? 0, total - output);
			facts.cache.cacheReadTokens += measured(usage.cacheRead) ?? 0;
			const cache = isRecord(data.cache) ? data.cache : {};
			bump(facts.cache.verdicts, typeof cache.verdict === "string" ? cache.verdict : "unknown");
			if (Array.isArray(cache.expectedColdReasons))
				for (const reason of cache.expectedColdReasons)
					if (typeof reason === "string") bump(facts.cache.coldReasons, reason);
			facts.cache.rePrefilledTokens += measured(cache.rePrefilledTokens) ?? 0;
			return;
		}
		case "context.fold": {
			facts.folds.count++;
			bump(facts.folds.byCheckpoint, typeof data.checkpoint === "string" ? data.checkpoint : "unknown");
			const before = finite(data.tokensBefore);
			const after = finite(data.tokensAfter);
			if (before !== null && after !== null && before > after) facts.folds.tokensRemoved += before - after;
			return;
		}
		case "context.pruned": {
			const stage = typeof data.stage === "string" ? data.stage : "unknown";
			const entry = facts.pruned[stage] ?? { count: 0, tokensRemoved: 0, triggers: {} };
			entry.count++;
			bump(entry.triggers, typeof data.trigger === "string" ? data.trigger : "unknown");
			const before = finite(data.tokensBefore);
			const after = finite(data.tokensAfter);
			if (before !== null && after !== null && before > after) entry.tokensRemoved += before - after;
			facts.pruned[stage] = entry;
			return;
		}
		case "compaction.settled":
			bump(facts.compactions, typeof data.outcome === "string" ? data.outcome : "unknown");
			return;
	}
}

/**
 * What the context engine did in one entry's run, folded from every session journal its home holds (the main session
 * and any worker's): the peak estimated context against the route's window, the peak prompt the provider measured
 * (its total less its output), folds and the tokens they removed, prunes per stage and trigger (`auto` against
 * `overflow` shows whether automatic folding ran before the forced path), compaction outcomes and the cache verdicts
 * with their expected cold reasons. Null when the home holds no session journal.
 */
export function readContextFacts(home: string): CampaignContextFacts | null {
	const sessions = join(home, "state", "telemetry", "sessions");
	let ids: string[];
	try {
		ids = readdirSync(sessions).sort();
	} catch {
		// A run that never opened a session leaves no telemetry to fold.
		return null;
	}
	const facts = emptyContextFacts();
	for (const id of ids) {
		let text: string;
		try {
			text = readFileSync(join(sessions, id, "journal.jsonl"), "utf8");
		} catch {
			// A session directory without a journal (sealed elsewhere, or never written) adds nothing.
			continue;
		}
		facts.sessions++;
		for (const line of text.split("\n")) {
			if (line.length === 0) continue;
			const record = parseLine(line);
			if (record === null || typeof record.k !== "string" || !isRecord(record.data)) continue;
			foldRecord(facts, record.k, record.data);
		}
	}
	return facts.sessions === 0 ? null : facts;
}
