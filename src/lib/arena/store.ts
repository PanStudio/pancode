// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared Arena persistence, blind projection, Elo standings, and live NDJSON stream
 * reader over `.pancode/data/arena/` (schemaVersion 1).
 *
 * Pure `src/lib/` module: imports only Node builtins and `src/core/`, so both the
 * TUI overlay, the runner, and the lightweight mux pane viewer (`src/cli/arena-pane.ts`)
 * share one authoritative blind redactor, vote lock, and Elo calculation.
 */
import {
	appendFileSync,
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { withoutRepositoryEnv } from "../../core/internal-git.js";
import { gitExecFileSync } from "../../core/internal-git-run.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { canonicalizeExistingPath } from "../../core/path-canonical.js";
import type { FactSum } from "../../core/telemetry/fact.js";
import type { PricingSum } from "../../core/telemetry/pricing.js";
import { renderCompactCount, renderUsdSum } from "../../core/telemetry/render.js";
import {
	ARENA_LABELS,
	ARENA_SCHEMA_VERSION,
	ARENA_SCORE_MIN_VOTES,
	type ArenaAutonomyFact,
	type ArenaChoice,
	type ArenaDiffStat,
	type ArenaEntryView,
	type ArenaLabel,
	type ArenaLiveContenderStream,
	type ArenaMatch,
	type ArenaMatchView,
	type ArenaStanding,
	type ArenaStandings,
	type ArenaVote,
} from "./types.js";

const MATCH_ID = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;
const DIFF_READ_LIMIT_BYTES = 256 * 1024;
const STALE_LOCK_MS = 30_000;
const LOCK_WAIT_MS = 20_000;
const ARENA_ELO_START = 1000;
const ARENA_ELO_K = 32;
const HIDDEN = "[hidden]";
const LIVE_TOOL_HISTORY_MAX = 40;
const LIVE_STREAM_TEXT_MAX = 128 * 1024;
const LIVE_CACHE_MAX_ENTRIES = 24;

interface ArenaLiveCacheEntry {
	ino: number;
	mtimeMs: number;
	size: number;
	offset: number;
	wrappers: Map<string, "blocks" | "toolErrors" | "writes" | null>;
	streamed: string;
	lastTurnText: string;
	activeTool: string | null;
	tools: string[];
	turns: number;
	toolCalls: number;
	toolErrors: number;
	writes: number;
	blocks: number;
	snapshot?: { matchId: string; revealed: boolean; value: ArenaLiveContenderStream };
}

const arenaLiveCache = new Map<string, ArenaLiveCacheEntry>();

function readFileSlice(filePath: string, offset: number, length: number): Buffer {
	const buf = Buffer.allocUnsafe(length);
	const fd = openSync(filePath, "r");
	try {
		let pos = 0;
		while (pos < length) {
			const n = readSync(fd, buf, pos, length - pos, offset + pos);
			if (n <= 0) break;
			pos += n;
		}
		return pos === length ? buf : buf.subarray(0, pos);
	} finally {
		closeSync(fd);
	}
}

function emptyArenaLiveCacheEntry(ino: number): ArenaLiveCacheEntry {
	return {
		ino,
		mtimeMs: -1,
		size: 0,
		offset: 0,
		wrappers: new Map(),
		streamed: "",
		lastTurnText: "",
		activeTool: null,
		tools: [],
		turns: 0,
		toolCalls: 0,
		toolErrors: 0,
		writes: 0,
		blocks: 0,
	};
}

function foldArenaLiveLine(state: ArenaLiveCacheEntry, line: string): void {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return;
	let frame: unknown;
	try {
		frame = JSON.parse(trimmed);
	} catch {
		return;
	}
	if (!isRecord(frame)) return;
	switch (frame.type) {
		case "text_delta":
			if (typeof frame.delta === "string") {
				state.streamed += frame.delta;
				if (state.streamed.length > LIVE_STREAM_TEXT_MAX) state.streamed = state.streamed.slice(-LIVE_STREAM_TEXT_MAX);
			}
			break;
		case "turn_end": {
			state.turns += 1;
			state.activeTool = null;
			const text = typeof frame.text === "string" ? frame.text.trim() : assistantText(frame.message);
			if (text.length > 0) {
				state.lastTurnText = text;
				state.streamed = text;
			}
			break;
		}
		case "tool_execution_start": {
			const name = typeof frame.toolName === "string" ? frame.toolName : "tool";
			const detail = summarizeToolArgs(frame.args);
			state.activeTool = detail.length > 0 ? `${name} ${detail}` : name;
			break;
		}
		case "tool_execution_end": {
			if (frame.notRun !== undefined) break;
			state.activeTool = null;
			const parent = typeof frame.parentToolCallId === "string" ? frame.parentToolCallId : undefined;
			if (parent !== undefined && state.wrappers.has(parent)) {
				const counted = state.wrappers.get(parent);
				state.wrappers.delete(parent);
				state.toolCalls -= 1;
				if (counted === "blocks") state.blocks -= 1;
				else if (counted === "toolErrors") state.toolErrors -= 1;
				else if (counted === "writes") state.writes -= 1;
			}
			state.toolCalls += 1;
			const blocked = frame.decision === "blocked" || frame.decision === "denied" || frame.outcome === "blocked";
			const counted = blocked
				? "blocks"
				: frame.isError === true || frame.outcome === "error"
					? "toolErrors"
					: frame.actionClass === "write" && frame.outcome === "ok"
						? "writes"
						: null;
			if (counted === "blocks") state.blocks += 1;
			else if (counted === "toolErrors") state.toolErrors += 1;
			else if (counted === "writes") state.writes += 1;
			if (parent === undefined && typeof frame.toolCallId === "string") state.wrappers.set(frame.toolCallId, counted);
			const name = typeof frame.toolName === "string" ? frame.toolName : "tool";
			const status = blocked ? "blocked" : frame.isError === true || frame.outcome === "error" ? "err" : "ok";
			state.tools.push(`${name} (${status})`);
			if (state.tools.length > LIVE_TOOL_HISTORY_MAX) state.tools.shift();
			break;
		}
	}
}

type Frame = Record<string, unknown>;

function isRecord(value: unknown): value is Frame {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolve `<git-toplevel-or-workspace>/.pancode/data/arena`, matching `extensionProjectDir(workspace, "arena")`. */
export function arenaDataDir(workspace: string): string {
	const home = canonicalizeExistingPath(workspace);
	let root = home;
	try {
		const top = gitExecFileSync(["-C", home, "rev-parse", "--show-toplevel"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
			env: withoutRepositoryEnv(),
		}).trim();
		if (top.length > 0) root = canonicalizeExistingPath(top);
	} catch {
		// Outside Git, matches live under the workspace's own `.pancode/data/arena`.
	}
	return join(root, ".pancode", "data", "arena");
}

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Seeded Fisher-Yates display order: `order[k]` is the contender index under label k. */
export function blindOrder(count: number, seed: number): number[] {
	const order = Array.from({ length: count }, (_, index) => index);
	const next = mulberry32(seed);
	for (let i = order.length - 1; i > 0; i--) {
		const j = Math.floor(next() * (i + 1));
		[order[i], order[j]] = [order[j] as number, order[i] as number];
	}
	return order;
}

export function newArenaSeed(): number {
	return Math.floor(Math.random() * 0x1_0000_0000) >>> 0;
}

function matchLabels(match: Pick<ArenaMatch, "order">): ArenaLabel[] {
	return ARENA_LABELS.slice(0, match.order.length);
}

function contenderForLabel(match: Pick<ArenaMatch, "order">, label: ArenaLabel): number | null {
	const index = ARENA_LABELS.indexOf(label);
	const contender = match.order[index];
	return contender === undefined ? null : contender;
}

export function labelForContender(match: Pick<ArenaMatch, "order">, index: number): ArenaLabel {
	return (ARENA_LABELS[match.order.indexOf(index)] ?? "A") as ArenaLabel;
}

export function isArenaChoice(value: string): value is ArenaChoice {
	return value === "tie" || value === "both-bad" || (ARENA_LABELS as ReadonlyArray<string>).includes(value);
}

export function choiceFitsMatch(match: Pick<ArenaMatch, "order">, choice: ArenaChoice): boolean {
	if (choice === "tie" || choice === "both-bad") return true;
	return contenderForLabel(match, choice) !== null;
}

export function isArenaMatchId(id: string): boolean {
	return MATCH_ID.test(id);
}

export function newArenaMatchId(now = new Date()): string {
	const iso = now.toISOString();
	const stamp = `${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 19).replaceAll(":", "")}`;
	const suffix = Math.floor(Math.random() * 0x10000)
		.toString(16)
		.padStart(4, "0");
	return `${stamp}-${suffix}`;
}

export function matchDir(root: string, id: string): string {
	if (!isArenaMatchId(id)) throw new Error(`invalid arena match id: ${id}`);
	return join(root, id);
}

export function contenderStreamPath(dir: string, index: number): string {
	return join(dir, `contender-${index + 1}.ndjson`);
}

export function contenderDiffPath(dir: string, index: number): string {
	return join(dir, `contender-${index + 1}.diff`);
}

function writeFileAtomic(filePath: string, text: string): void {
	makeDirectorySync(dirname(filePath));
	const temporary = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
	try {
		writeFileSync(temporary, text, { flag: "wx" });
		renameSync(temporary, filePath);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

function writeJson(filePath: string, value: unknown): void {
	writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(filePath: string): unknown {
	try {
		return JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
}

export function writeMatch(root: string, match: ArenaMatch): void {
	writeJson(join(matchDir(root, match.id), "match.json"), match);
}

function isMatch(value: unknown): value is ArenaMatch {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Partial<ArenaMatch>;
	return (
		record.schemaVersion === ARENA_SCHEMA_VERSION &&
		typeof record.id === "string" &&
		Array.isArray(record.contenders) &&
		Array.isArray(record.order)
	);
}

function isVote(value: unknown): value is ArenaVote {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Partial<ArenaVote>;
	return record.schemaVersion === ARENA_SCHEMA_VERSION && typeof record.choice === "string";
}

export function readMatch(root: string, id: string): ArenaMatch | null {
	if (!isArenaMatchId(id)) return null;
	const value = readJson(join(matchDir(root, id), "match.json"));
	return isMatch(value) ? value : null;
}

export function readVote(root: string, id: string): ArenaVote | null {
	if (!isArenaMatchId(id)) return null;
	const value = readJson(join(matchDir(root, id), "vote.json"));
	return isVote(value) ? value : null;
}

function readContenderDiff(root: string, id: string, index: number): { text: string; truncated: boolean } | null {
	const filePath = contenderDiffPath(matchDir(root, id), index);
	if (!existsSync(filePath)) return null;
	const bytes = readFileSync(filePath);
	if (bytes.byteLength <= DIFF_READ_LIMIT_BYTES) return { text: bytes.toString("utf8"), truncated: false };
	return { text: bytes.subarray(0, DIFF_READ_LIMIT_BYTES).toString("utf8"), truncated: true };
}

export function listMatches(root: string): Array<{ match: ArenaMatch; vote: ArenaVote | null }> {
	if (!existsSync(root)) return [];
	const found: Array<{ match: ArenaMatch; vote: ArenaVote | null }> = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory() || !isArenaMatchId(entry.name)) continue;
		const match = readMatch(root, entry.name);
		if (match !== null) found.push({ match, vote: readVote(root, entry.name) });
	}
	return found.sort((a, b) => b.match.id.localeCompare(a.match.id));
}

export class ArenaVoteError extends Error {}

function tryLock(lockPath: string): boolean {
	try {
		closeSync(openSync(lockPath, "wx"));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	let age: number;
	try {
		age = Date.now() - statSync(lockPath).mtimeMs;
	} catch {
		return false;
	}
	if (age <= STALE_LOCK_MS) return false;
	rmSync(lockPath, { force: true });
	return false;
}

async function withLock<T>(filePath: string, fn: () => T): Promise<T> {
	const lockPath = `${filePath}.lock`;
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (let attempt = 1; !tryLock(lockPath); attempt += 1) {
		if (Date.now() > deadline) throw new ArenaVoteError(`timed out waiting for ${lockPath}; another vote holds it`);
		await new Promise((resolve) => setTimeout(resolve, Math.min(100, 5 * 2 ** Math.min(attempt, 5))));
	}
	try {
		return fn();
	} finally {
		rmSync(lockPath, { force: true });
	}
}

/** Record one human vote with cross-process lock, append-only `votes.jsonl`, and atomic `vote.json`. */
export async function recordVote(
	root: string,
	id: string,
	input: { choice: ArenaChoice; note: string | null; replace: boolean },
	now = new Date(),
): Promise<ArenaVote> {
	const votePath = join(matchDir(root, id), "vote.json");
	if (readMatch(root, id) === null) throw new ArenaVoteError(`no arena match ${id}`);
	return withLock(votePath, () => {
		const match = readMatch(root, id);
		if (match === null) throw new ArenaVoteError(`no arena match ${id}`);
		if (match.status !== "complete") throw new ArenaVoteError(`match ${id} is ${match.status}; vote once it completes`);
		if (!choiceFitsMatch(match, input.choice)) {
			throw new ArenaVoteError(`match ${id} has ${match.order.length} contenders; '${input.choice}' is not one of them`);
		}
		const existing = readVote(root, id);
		if (existing !== null && !input.replace) {
			throw new ArenaVoteError(`match ${id} already has a vote (${existing.choice}); replace to change it`);
		}
		const vote: ArenaVote = {
			schemaVersion: ARENA_SCHEMA_VERSION,
			matchId: id,
			choice: input.choice,
			note: input.note,
			votedAt: now.toISOString(),
			replaced: existing !== null,
		};
		makeDirectorySync(root);
		appendFileSync(join(root, "votes.jsonl"), `${JSON.stringify(vote)}\n`);
		writeJson(votePath, vote);
		return vote;
	});
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function blindRedactor(match: ArenaMatch): (text: string) => string {
	const names = new Set<string>();
	const sessions = new Set<string>();
	for (const contender of match.contenders) {
		names.add(`${contender.connection}/${contender.model}`);
		names.add(contender.connection);
		names.add(contender.model);
		if (contender.facts?.sessionId) sessions.add(contender.facts.sessionId);
	}
	const alternation = (terms: Set<string>) =>
		[...terms]
			.filter((term) => term.length > 0)
			.sort((a, b) => b.length - a.length)
			.map(escapeRegExp)
			.join("|");
	const session = sessions.size === 0 ? null : new RegExp(alternation(sessions), "g");
	const named =
		names.size === 0
			? null
			: new RegExp(`(?<![A-Za-z0-9_.-])(?:${alternation(names)})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, "g");
	return (text) => {
		let out = text
			.replace(/[^\s'"`]*?\.pancode[\\/]worktrees[\\/]ext-arena[\\/][tk]-[0-9a-f]+/g, "[worktree]")
			.replace(/\.pancode[\\/]worktrees[\\/][^\s'"`]*/g, `.pancode/worktrees/${HIDDEN}`)
			.replace(/\b(candidate|contender)[- ]\d+/gi, `$1 ${HIDDEN}`);
		if (session !== null) out = out.replace(session, HIDDEN);
		if (named !== null) out = out.replace(named, HIDDEN);
		return out;
	};
}

/** Project one match for display: strictly blind until a vote exists, revealed immediately after. */
export function arenaMatchView(
	root: string,
	match: ArenaMatch,
	vote: ArenaVote | null,
	options: { diffs?: boolean } = {},
): ArenaMatchView {
	const revealed = vote !== null;
	const blind = revealed ? (text: string) => text : blindRedactor(match);
	const entries = matchLabels(match).map((label, k): ArenaEntryView => {
		const index = match.order[k] as number;
		const contender = match.contenders.find((c) => c.index === index);
		const facts = contender?.facts ?? null;
		const diff = options.diffs === false ? null : readContenderDiff(root, match.id, index);
		return {
			label,
			status: contender?.status ?? "pending",
			exitCode: facts?.exitCode ?? null,
			timedOut: facts?.timedOut ?? false,
			turns: facts?.turns ?? null,
			toolCalls: facts?.toolCalls ?? null,
			toolErrors: facts?.toolErrors ?? null,
			writes: facts?.writes ?? null,
			blocks: facts?.blocks ?? null,
			yolo:
				facts?.autonomy !== undefined
					? { paused: facts.autonomy.halted, openDecisions: facts.autonomy.openDecisions }
					: null,
			diffStat: facts?.diff ?? null,
			check: facts?.check ? { ...facts.check, tail: blind(facts.check.tail) } : null,
			finalText: blind(facts?.finalText ?? ""),
			diff: diff === null ? null : blind(diff.text),
			diffTruncated: diff?.truncated ?? false,
			error: facts?.error ? blind(facts.error) : null,
			reveal:
				revealed && contender !== undefined
					? {
							index,
							connection: contender.connection,
							model: contender.model,
							durationMs: facts?.durationMs ?? null,
							sessionId: facts?.sessionId ?? null,
							tokens: facts?.totalTokens ? renderCompactCount(facts.totalTokens) : "not measured",
							cost: facts?.cost
								? renderUsdSum(facts.cost.usd, facts.cost.free, facts.cost.freeRule, facts.cost.freeRuleMixed)
								: "not measured",
							...(diff !== null ? { diffPath: contenderDiffPath(matchDir(root, match.id), index) } : {}),
						}
					: null,
		};
	});
	return {
		id: match.id,
		createdAt: match.createdAt,
		completedAt: match.completedAt,
		status: match.status,
		prompt: match.prompt,
		suite: match.suite,
		isolation: match.isolation,
		autonomy: match.autonomy ?? "default",
		check: match.check,
		error: match.error === null ? null : blind(match.error),
		revealed,
		vote: vote === null ? null : { choice: vote.choice, note: vote.note, votedAt: vote.votedAt },
		entries,
	};
}

function contenderIdentity(contender: { connection: string; model: string }): string {
	return `${contender.connection}/${contender.model}`;
}

const expected = (rating: number, opponent: number): number => 1 / (1 + 10 ** ((opponent - rating) / 400));

type EloResult = { a: string; b: string; score: number };

function computeElo(
	ids: readonly string[],
	matches: ReadonlyArray<{ opponents: number; results: EloResult[] }>,
): Map<string, number> {
	const ratings = new Map(ids.map((id) => [id, ARENA_ELO_START]));
	for (const { opponents, results } of matches) {
		const k = ARENA_ELO_K / Math.max(1, opponents);
		const delta = new Map<string, number>();
		for (const { a, b, score } of results) {
			const change = k * (score - expected(ratings.get(a) ?? ARENA_ELO_START, ratings.get(b) ?? ARENA_ELO_START));
			delta.set(a, (delta.get(a) ?? 0) + change);
			delta.set(b, (delta.get(b) ?? 0) - change);
		}
		for (const [id, change] of delta) ratings.set(id, (ratings.get(id) ?? ARENA_ELO_START) + change);
	}
	return ratings;
}

function uniqueContenders(match: ArenaMatch): ArenaMatch["contenders"] {
	return [...new Map(match.contenders.map((c) => [contenderIdentity(c), c])).values()];
}

function winnerOf(match: ArenaMatch, label: ArenaLabel): ArenaMatch["contenders"][number] | undefined {
	const index = contenderForLabel(match, label);
	return index === null ? undefined : match.contenders.find((c) => c.index === index);
}

function applyVote(
	match: ArenaMatch,
	choice: ArenaChoice,
	row: (contender: { connection: string; model: string }) => ArenaStanding,
): EloResult[] {
	const contenders = uniqueContenders(match);
	const results: EloResult[] = [];
	if (choice === "both-bad") {
		for (const contender of contenders) row(contender).bad += 1;
		return results;
	}
	if (choice === "tie") {
		for (const contender of contenders) row(contender).ties += 1;
		const ids = contenders.map(contenderIdentity);
		for (const [i, a] of ids.entries()) for (const b of ids.slice(i + 1)) results.push({ a, b, score: 0.5 });
		return results;
	}
	const winner = winnerOf(match, choice);
	if (winner === undefined) return results;
	const winnerId = contenderIdentity(winner);
	let beatSomeone = false;
	for (const contender of contenders) {
		const id = contenderIdentity(contender);
		if (id === winnerId) continue;
		row(contender).losses += 1;
		results.push({ a: winnerId, b: id, score: 1 });
		beatSomeone = true;
	}
	if (beatSomeone) row(winner).wins += 1;
	return results;
}

/** Recompute Elo standings from voted matches in match order (start 1000, K 32 split across opponents). */
export function computeStandings(
	entries: ReadonlyArray<{ match: ArenaMatch; vote: ArenaVote | null }>,
	suite: string | null = null,
): ArenaStandings {
	const rows = new Map<string, ArenaStanding>();
	const rated: Array<{ id: string; opponents: number; results: EloResult[] }> = [];
	let matches = 0;
	let votedMatches = 0;
	const row = (contender: { connection: string; model: string }): ArenaStanding => {
		const identity = contenderIdentity(contender);
		let found = rows.get(identity);
		if (found === undefined) {
			found = {
				identity,
				connection: contender.connection,
				model: contender.model,
				votes: 0,
				wins: 0,
				losses: 0,
				ties: 0,
				bad: 0,
				score: null,
			};
			rows.set(identity, found);
		}
		return found;
	};
	for (const { match, vote } of entries) {
		if (suite !== null && match.suite !== suite) continue;
		matches += 1;
		if (vote === null) continue;
		const identities = new Set(match.contenders.map(contenderIdentity));
		if (identities.size < 2) continue;
		if (vote.choice !== "tie" && vote.choice !== "both-bad" && winnerOf(match, vote.choice) === undefined) continue;
		votedMatches += 1;
		for (const contender of uniqueContenders(match)) row(contender).votes += 1;
		const results = applyVote(match, vote.choice, row);
		if (results.length > 0) rated.push({ id: match.id, opponents: identities.size - 1, results });
	}
	const standings = [...rows.values()];
	rated.sort((a, b) => a.id.localeCompare(b.id));
	const ratings = computeElo(
		standings.map((s) => s.identity),
		rated,
	);
	for (const standing of standings) {
		const rating = ratings.get(standing.identity) ?? ARENA_ELO_START;
		standing.score = standing.votes >= ARENA_SCORE_MIN_VOTES ? Math.round(rating) : null;
	}
	standings.sort(
		(a, b) =>
			(b.score ?? Number.NEGATIVE_INFINITY) - (a.score ?? Number.NEGATIVE_INFINITY) ||
			b.wins - a.wins ||
			a.losses - b.losses ||
			a.identity.localeCompare(b.identity),
	);
	return { suite, matches, votedMatches, minVotesForScore: ARENA_SCORE_MIN_VOTES, standings };
}

export interface ArenaStreamFacts {
	sessionId: string | null;
	turns: number;
	toolCalls: number;
	toolErrors: number;
	writes: number;
	blocks: number;
	totalTokens: FactSum | null;
	cost: PricingSum | null;
	finalText: string;
	autonomy: ArenaAutonomyFact | null;
}

function isFactSum(value: unknown): value is FactSum {
	return (
		isRecord(value) &&
		typeof value.measured === "number" &&
		typeof value.estimated === "number" &&
		typeof value.unknownCount === "number" &&
		typeof value.absentCount === "number" &&
		isRecord(value.coverage)
	);
}

function addFactSums(a: FactSum | null, b: FactSum): FactSum {
	if (a === null) return { ...b, coverage: { ...b.coverage } };
	return {
		measured: a.measured + b.measured,
		estimated: a.estimated + b.estimated,
		unknownCount: a.unknownCount + b.unknownCount,
		absentCount: a.absentCount + b.absentCount,
		coverage: {
			measured: a.coverage.measured + b.coverage.measured,
			estimated: a.coverage.estimated + b.coverage.estimated,
			unknown: a.coverage.unknown + b.coverage.unknown,
		},
	};
}

function readPricingSum(value: unknown): PricingSum | null {
	if (!isRecord(value) || !isFactSum(value.usd) || typeof value.free !== "boolean") return null;
	const freeRule =
		value.freeRule === "local-native" || value.freeRule === "declared" || value.freeRule === "zero-rates"
			? value.freeRule
			: undefined;
	return {
		usd: value.usd,
		free: value.free,
		...(freeRule !== undefined ? { freeRule } : {}),
		...(value.freeRuleMixed === true ? { freeRuleMixed: true } : {}),
	};
}

function addPricingSums(a: PricingSum | null, b: PricingSum): PricingSum {
	if (a === null) return b;
	const freeRuleMixed =
		a.freeRuleMixed === true ||
		b.freeRuleMixed === true ||
		(a.freeRule !== undefined && b.freeRule !== undefined && a.freeRule !== b.freeRule);
	const freeRule = freeRuleMixed ? undefined : (a.freeRule ?? b.freeRule);
	return {
		usd: addFactSums(a.usd, b.usd),
		free: a.free && b.free,
		...(freeRule !== undefined ? { freeRule } : {}),
		...(freeRuleMixed ? { freeRuleMixed: true } : {}),
	};
}

function assistantText(message: unknown): string {
	if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return "";
	return message.content
		.filter((block): block is Frame => isRecord(block) && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("\n")
		.trim();
}

/** Fold completed or partial NDJSON frames into ArenaStreamFacts (matching extension:arena). */
export function readArenaStream(ndjson: string): ArenaStreamFacts {
	const facts: ArenaStreamFacts = {
		sessionId: null,
		turns: 0,
		toolCalls: 0,
		toolErrors: 0,
		writes: 0,
		blocks: 0,
		totalTokens: null,
		cost: null,
		finalText: "",
		autonomy: null,
	};
	const wrappers = new Map<string, "blocks" | "toolErrors" | "writes" | null>();
	for (const line of ndjson.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		let frame: unknown;
		try {
			frame = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!isRecord(frame)) continue;
		switch (frame.type) {
			case "session":
				if (typeof frame.id === "string") facts.sessionId = frame.id;
				break;
			case "turn_end": {
				facts.turns += 1;
				const text = typeof frame.text === "string" ? frame.text.trim() : assistantText(frame.message);
				if (text.length > 0) facts.finalText = text;
				break;
			}
			case "tool_execution_end": {
				if (frame.notRun !== undefined) break;
				const parent = typeof frame.parentToolCallId === "string" ? frame.parentToolCallId : undefined;
				if (parent !== undefined && wrappers.has(parent)) {
					const counted = wrappers.get(parent);
					wrappers.delete(parent);
					facts.toolCalls -= 1;
					if (counted) facts[counted] -= 1;
				}
				facts.toolCalls += 1;
				const blocked = frame.decision === "blocked" || frame.decision === "denied" || frame.outcome === "blocked";
				const counted = blocked
					? "blocks"
					: frame.isError === true || frame.outcome === "error"
						? "toolErrors"
						: frame.actionClass === "write" && frame.outcome === "ok"
							? "writes"
							: null;
				if (counted) facts[counted] += 1;
				if (parent === undefined && typeof frame.toolCallId === "string") wrappers.set(frame.toolCallId, counted);
				break;
			}
			case "autonomy": {
				if (frame.confinement !== "contained" && frame.confinement !== "unconfined") break;
				const omitted = typeof frame.openDecisionsOmitted === "number" ? frame.openDecisionsOmitted : 0;
				facts.autonomy = {
					confinement: frame.confinement,
					halted: isRecord(frame.halted) && typeof frame.halted.kind === "string" ? frame.halted.kind : null,
					openDecisions: (Array.isArray(frame.openDecisions) ? frame.openDecisions.length : 0) + omitted,
				};
				break;
			}
			case "agent_end": {
				const usage = frame.usage;
				if (!isRecord(usage)) break;
				if (isFactSum(usage.totalTokens)) facts.totalTokens = addFactSums(facts.totalTokens, usage.totalTokens);
				const cost = readPricingSum(usage.cost);
				if (cost !== null) facts.cost = addPricingSums(facts.cost, cost);
				break;
			}
		}
	}
	return facts;
}

function summarizeToolArgs(args: unknown): string {
	if (!isRecord(args)) return "";
	for (const key of ["path", "command", "pattern", "query", "check", "mode", "url"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim().length > 0) {
			const clean = value.replace(/\s+/gu, " ").trim();
			return clean.length > 48 ? `${clean.slice(0, 45)}...` : clean;
		}
	}
	return "";
}

/**
 * Read one contender's live NDJSON file for real-time side-by-side display, applying the
 * match's blind redactor whenever `revealed` is false so model/connection names never leak
 * mid-stream.
 */
export function readArenaLiveStream(
	root: string,
	match: ArenaMatch,
	contenderIndex: number,
	revealed: boolean,
): ArenaLiveContenderStream {
	const empty: ArenaLiveContenderStream = {
		text: "",
		activeTool: null,
		tools: [],
		turns: 0,
		toolCalls: 0,
		toolErrors: 0,
		writes: 0,
		blocks: 0,
	};
	const filePath = contenderStreamPath(matchDir(root, match.id), contenderIndex);
	const stat = statSync(filePath, { throwIfNoEntry: false });
	if (!stat) {
		arenaLiveCache.delete(filePath);
		return empty;
	}
	const cached = arenaLiveCache.get(filePath);
	let entry: ArenaLiveCacheEntry;
	if (
		cached !== undefined &&
		cached.ino === stat.ino &&
		cached.size === stat.size &&
		cached.mtimeMs === stat.mtimeMs &&
		cached.offset === stat.size
	) {
		entry = cached;
	} else {
		entry =
			cached !== undefined &&
			cached.ino === stat.ino &&
			stat.size >= cached.offset &&
			!(stat.size === cached.size && stat.mtimeMs !== cached.mtimeMs)
				? cached
				: emptyArenaLiveCacheEntry(stat.ino);
		delete entry.snapshot;
		let trailing = "";
		if (stat.size > entry.offset) {
			try {
				const slice = readFileSlice(filePath, entry.offset, stat.size - entry.offset);
				const lastNl = slice.lastIndexOf(0x0a);
				if (lastNl >= 0) {
					const complete = slice.subarray(0, lastNl).toString("utf8");
					for (const line of complete.split("\n")) foldArenaLiveLine(entry, line);
					entry.offset += lastNl + 1;
				}
				if (lastNl < slice.length - 1) {
					trailing = slice.subarray(lastNl + 1).toString("utf8");
				}
			} catch {
				return empty;
			}
		}
		entry.size = stat.size;
		entry.mtimeMs = stat.mtimeMs;
		arenaLiveCache.delete(filePath);
		arenaLiveCache.set(filePath, entry);
		while (arenaLiveCache.size > LIVE_CACHE_MAX_ENTRIES) {
			const oldest = arenaLiveCache.keys().next().value;
			if (oldest !== undefined) arenaLiveCache.delete(oldest);
		}
		if (trailing.trim().length > 0) {
			const preview: ArenaLiveCacheEntry = {
				...entry,
				wrappers: new Map(entry.wrappers),
				tools: [...entry.tools],
			};
			foldArenaLiveLine(preview, trailing);
			const blind = revealed ? (text: string) => text : blindRedactor(match);
			const combinedText = preview.streamed.trim().length > 0 ? preview.streamed : preview.lastTurnText;
			return {
				text: blind(combinedText),
				activeTool: preview.activeTool === null ? null : blind(preview.activeTool),
				tools: preview.tools.map(blind),
				turns: preview.turns,
				toolCalls: preview.toolCalls,
				toolErrors: preview.toolErrors,
				writes: preview.writes,
				blocks: preview.blocks,
			};
		}
	}
	if (entry.snapshot && entry.snapshot.matchId === match.id && entry.snapshot.revealed === revealed) {
		return entry.snapshot.value;
	}
	const blind = revealed ? (text: string) => text : blindRedactor(match);
	const combinedText = entry.streamed.trim().length > 0 ? entry.streamed : entry.lastTurnText;
	const value: ArenaLiveContenderStream = {
		text: blind(combinedText),
		activeTool: entry.activeTool === null ? null : blind(entry.activeTool),
		tools: entry.tools.map(blind),
		turns: entry.turns,
		toolCalls: entry.toolCalls,
		toolErrors: entry.toolErrors,
		writes: entry.writes,
		blocks: entry.blocks,
	};
	entry.snapshot = { matchId: match.id, revealed, value };
	return value;
}

export function contenderWrites(streamWrites: number, diff: ArenaDiffStat | null): number {
	return Math.max(streamWrites, diff?.files ?? 0);
}

export function readNumstat(numstat: string): ArenaDiffStat {
	const stat: ArenaDiffStat = { files: 0, insertions: 0, deletions: 0 };
	for (const line of numstat.split("\n")) {
		const [added, removed] = line.split("\t");
		if (added === undefined || removed === undefined) continue;
		stat.files += 1;
		stat.insertions += Number.parseInt(added, 10) || 0;
		stat.deletions += Number.parseInt(removed, 10) || 0;
	}
	return stat;
}
