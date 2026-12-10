// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * On-disk campaign storage, discovery, roster parsing, context-fact folding,
 * and live stream-json tailing for the built-in `/campaign` TUI surface.
 *
 * Compatible 1:1 with directories written by `pancode campaign run --out <dir>`
 * (schemaVersion 3 `entry.json`, `run.stdout.log`, `run.stderr.log`, `home/`).
 */
import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { makeDirectorySync } from "../../core/make-directory.js";

const ROUTE_SET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/u;
const isValidRouteSetName = (name: string): boolean =>
	ROUTE_SET_NAME_PATTERN.test(name) &&
	name !== "use" &&
	name !== "__proto__" &&
	name !== "constructor" &&
	name !== "prototype";

import {
	CAMPAIGN_SCHEMA_VERSION,
	CAMPAIGN_THINKING_LEVELS,
	type CampaignAggregate,
	type CampaignContextFacts,
	type CampaignEntryResult,
	type CampaignEntryStatus,
	type CampaignLiveStream,
	type CampaignRecord,
	type CampaignRosterEntry,
	type CampaignRunDigest,
	type CampaignSummary,
	type CampaignTotals,
} from "./types.js";

const CAMPAIGN_DATA_REL = join(".pancode", "data", "campaign");
const ROSTER_MAX_BYTES = 64 * 1024;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@/:+-]{0,79}$/u;
const ENTRY_KEYS = new Set(["connection", "model", "thinking", "routeSet", "label"]);
const SKIP_SCAN_DIRS = new Set([".git", "node_modules", "dist", "build", ".pancode", ".next", "target"]);
const STREAM_TEXT_MAX_CHARS = 32_000;
const STDERR_MAX_CHARS = 16_000;
const STREAM_CACHE_MAX_ENTRIES = 24;
const STREAM_TOOLS_MAX = 60;

interface CampaignStreamCacheEntry {
	ino: number;
	mtimeMs: number;
	size: number;
	offset: number;
	streamed: string;
	finalMessage: string;
	tools: Array<{ name: string; ok: boolean | null }>;
	turns: number;
	lastEvent: string | null;
}

const campaignStreamCache = new Map<string, CampaignStreamCacheEntry>();

function readStreamSlice(filePath: string, offset: number, length: number): Buffer {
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

function emptyCampaignStreamCache(ino: number): CampaignStreamCacheEntry {
	return {
		ino,
		mtimeMs: -1,
		size: 0,
		offset: 0,
		streamed: "",
		finalMessage: "",
		tools: [],
		turns: 0,
		lastEvent: null,
	};
}

function foldCampaignStreamLine(state: CampaignStreamCacheEntry, line: string): void {
	const trimmed = line.trim();
	if (trimmed.length === 0) return;
	let frame: unknown;
	try {
		frame = JSON.parse(trimmed);
	} catch {
		return;
	}
	if (!isRecord(frame) || typeof frame.type !== "string") return;
	state.lastEvent = frame.type;
	if (frame.type === "turn_start") {
		state.turns++;
	} else if (frame.type === "text_delta" && typeof frame.delta === "string") {
		state.streamed += frame.delta;
		if (state.streamed.length > STREAM_TEXT_MAX_CHARS) {
			state.streamed = state.streamed.slice(state.streamed.length - STREAM_TEXT_MAX_CHARS);
		}
	} else if (frame.type === "message_end" && typeof frame.text === "string" && frame.text.length > 0) {
		state.finalMessage = frame.text;
	} else if (frame.type === "tool_execution_start" && typeof frame.toolName === "string") {
		state.tools.push({ name: frame.toolName, ok: null });
		if (state.tools.length > STREAM_TOOLS_MAX * 2) state.tools.splice(0, state.tools.length - STREAM_TOOLS_MAX);
	} else if (frame.type === "tool_execution_end" && typeof frame.toolName === "string") {
		const ok = frame.isError !== true;
		let updated = false;
		for (let i = state.tools.length - 1; i >= 0; i--) {
			const slot = state.tools[i];
			if (slot && slot.name === frame.toolName && slot.ok === null) {
				slot.ok = ok;
				updated = true;
				break;
			}
		}
		if (!updated) state.tools.push({ name: frame.toolName, ok });
		if (state.tools.length > STREAM_TOOLS_MAX * 2) state.tools.splice(0, state.tools.length - STREAM_TOOLS_MAX);
	} else if (frame.type === "run_end" && typeof frame.finalText === "string" && frame.finalText.length > 0) {
		state.finalMessage = frame.finalText;
	}
}

function toCampaignLiveStream(state: CampaignStreamCacheEntry, bytes: number): CampaignLiveStream {
	const combined = state.streamed.length > 0 ? state.streamed : state.finalMessage;
	const text =
		combined.length > STREAM_TEXT_MAX_CHARS ? combined.slice(combined.length - STREAM_TEXT_MAX_CHARS) : combined;
	return {
		text,
		tools: state.tools.slice(-STREAM_TOOLS_MAX).map((tool) => ({ ...tool })),
		turns: state.turns,
		lastEvent: state.lastEvent,
		bytes,
	};
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

function measured(fact: unknown): number | null {
	return isRecord(fact) && fact.kind === "measured" ? finite(fact.value) : null;
}

function bump(counts: Record<string, number>, key: string, by = 1): void {
	counts[key] = (counts[key] ?? 0) + by;
}

export function campaignDataDir(workspace: string): string {
	return join(workspace, CAMPAIGN_DATA_REL);
}

export function newCampaignId(now: Date = new Date()): string {
	const pad = (n: number): string => String(n).padStart(2, "0");
	const stamp =
		`${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
		`-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
	return `${stamp}-${randomBytes(2).toString("hex")}`;
}

export function campaignEntryDirName(index: number, label: string, repetition: number, repeat: number): string {
	const name = `${String(index + 1).padStart(2, "0")}-${label.replace(/[^A-Za-z0-9._-]+/gu, "-")}`;
	return repeat > 1 ? `${name}-r${repetition + 1}` : name;
}

export function emptyCampaignDigest(): CampaignRunDigest {
	return {
		sessionId: null,
		gates: { reached: [], interviews: 0, answered: 0, unscripted: 0, unanswered: 0 },
		refusals: { hookBlocks: 0, toolRefusals: 0 },
		loopGuardBlocks: 0,
		tokens: null,
	};
}

export function isValidCampaignLabel(label: string): boolean {
	return LABEL_PATTERN.test(label);
}

export function parseCampaignRosterYaml(source: string): CampaignRosterEntry[] {
	if (Buffer.byteLength(source) > ROSTER_MAX_BYTES) {
		throw new Error("roster file is larger than 64 KiB");
	}
	let doc: unknown;
	try {
		doc = parseYaml(source);
	} catch (error) {
		throw new Error(`roster is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(doc)) throw new Error("roster: expected a mapping with key 'roster'");
	for (const key of Object.keys(doc)) {
		if (key !== "roster") throw new Error(`roster: unknown key '${key}'`);
	}
	const list = doc.roster;
	if (!Array.isArray(list) || list.length === 0) {
		throw new Error("roster: expected a non-empty list of entries");
	}
	const seen = new Set<string>();
	return list.map((raw, index) => {
		const where = `roster[${index}]`;
		if (!isRecord(raw)) throw new Error(`${where}: expected a mapping`);
		for (const key of Object.keys(raw)) {
			if (!ENTRY_KEYS.has(key)) throw new Error(`${where}.${key}: unknown key`);
		}
		const connection = typeof raw.connection === "string" ? raw.connection.trim() : "";
		const model = typeof raw.model === "string" ? raw.model.trim() : "";
		if (!connection) throw new Error(`${where}.connection: expected a non-empty string`);
		if (!model) throw new Error(`${where}.model: expected a non-empty string`);
		let thinking: string | null = null;
		if (raw.thinking !== undefined) {
			thinking = typeof raw.thinking === "string" ? raw.thinking.trim() : "";
			if (!(CAMPAIGN_THINKING_LEVELS as ReadonlyArray<string>).includes(thinking)) {
				throw new Error(`${where}.thinking: expected one of ${CAMPAIGN_THINKING_LEVELS.join(", ")}`);
			}
		}
		let routeSet: string | undefined;
		if (raw.routeSet !== undefined) {
			routeSet = typeof raw.routeSet === "string" ? raw.routeSet.trim() : "";
			if (!isValidRouteSetName(routeSet)) {
				throw new Error(`${where}.routeSet: invalid route set '${routeSet}'`);
			}
		}
		const label =
			raw.label === undefined
				? `${connection}/${model}${thinking === null ? "" : `@${thinking}`}`
				: typeof raw.label === "string"
					? raw.label.trim()
					: "";
		if (!LABEL_PATTERN.test(label)) {
			throw new Error(`${where}.label: invalid label '${label}'`);
		}
		if (seen.has(label)) {
			throw new Error(`${where}.label: duplicate label '${label}'`);
		}
		seen.add(label);
		return { connection, model, thinking, ...(routeSet !== undefined ? { routeSet } : {}), label };
	});
}

function writeJsonAtomic(filePath: string, value: unknown): void {
	const tmp = `${filePath}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	renameSync(tmp, filePath);
}

export function writeCampaignManifest(dir: string, record: CampaignRecord): void {
	makeDirectorySync(dir);
	writeJsonAtomic(join(dir, "campaign.json"), record);
}

export function writeCampaignEntry(entryDir: string, entry: CampaignEntryResult): void {
	makeDirectorySync(entryDir);
	writeJsonAtomic(join(entryDir, "entry.json"), entry);
}

const VALID_STATUSES = new Set<CampaignEntryStatus>([
	"queued",
	"running",
	"completed",
	"unscripted",
	"timed-out",
	"failed",
	"canceled",
	"error",
]);

function normalizeEntry(raw: unknown, fallbackDir: string): CampaignEntryResult | null {
	if (!isRecord(raw)) return null;
	if (typeof raw.label !== "string" || typeof raw.connection !== "string" || typeof raw.model !== "string") {
		return null;
	}
	const status: CampaignEntryStatus =
		typeof raw.status === "string" && VALID_STATUSES.has(raw.status as CampaignEntryStatus)
			? (raw.status as CampaignEntryStatus)
			: "error";
	const metricsRaw = isRecord(raw.metrics) ? raw.metrics : null;
	const gatesRaw = metricsRaw && isRecord(metricsRaw.gates) ? metricsRaw.gates : null;
	const refusalsRaw = metricsRaw && isRecord(metricsRaw.refusals) ? metricsRaw.refusals : null;
	const tokensRaw = metricsRaw && isRecord(metricsRaw.tokens) ? metricsRaw.tokens : null;
	const metrics: CampaignRunDigest = {
		sessionId: metricsRaw && typeof metricsRaw.sessionId === "string" ? metricsRaw.sessionId : null,
		gates: {
			reached: Array.isArray(gatesRaw?.reached)
				? gatesRaw.reached.filter((item): item is string => typeof item === "string")
				: [],
			interviews: finite(gatesRaw?.interviews) ?? 0,
			answered: finite(gatesRaw?.answered) ?? 0,
			unscripted: finite(gatesRaw?.unscripted) ?? 0,
			unanswered: finite(gatesRaw?.unanswered) ?? 0,
		},
		refusals: {
			hookBlocks: finite(refusalsRaw?.hookBlocks) ?? 0,
			toolRefusals: finite(refusalsRaw?.toolRefusals) ?? 0,
		},
		loopGuardBlocks: finite(metricsRaw?.loopGuardBlocks) ?? 0,
		tokens:
			tokensRaw !== null
				? {
						input: finite(tokensRaw.input) ?? 0,
						fresh: finite(tokensRaw.fresh),
						cached: finite(tokensRaw.cached),
						output: finite(tokensRaw.output) ?? 0,
						...(finite(tokensRaw.unsplitCalls) !== null ? { unsplitCalls: finite(tokensRaw.unsplitCalls) as number } : {}),
					}
				: null,
	};
	return {
		schemaVersion: finite(raw.schemaVersion) ?? CAMPAIGN_SCHEMA_VERSION,
		arm: typeof raw.arm === "string" ? raw.arm : null,
		index: finite(raw.index) ?? 0,
		repetition: finite(raw.repetition) ?? 0,
		label: raw.label,
		connection: raw.connection,
		model: raw.model,
		thinking: typeof raw.thinking === "string" ? raw.thinking : null,
		...(typeof raw.routeSet === "string" && raw.routeSet.length > 0 ? { routeSet: raw.routeSet } : {}),
		status,
		exitCode: finite(raw.exitCode),
		startedAt: typeof raw.startedAt === "string" ? raw.startedAt : null,
		wallMs: finite(raw.wallMs),
		dir: typeof raw.dir === "string" && raw.dir.length > 0 ? raw.dir : fallbackDir,
		metrics,
		completion: isRecord(raw.completion) ? (raw.completion as unknown as CampaignEntryResult["completion"]) : null,
		verification: isRecord(raw.verification)
			? (raw.verification as unknown as CampaignEntryResult["verification"])
			: null,
		grade: isRecord(raw.grade) ? (raw.grade as unknown as CampaignEntryResult["grade"]) : null,
		context: isRecord(raw.context) ? (raw.context as unknown as CampaignEntryResult["context"]) : null,
		desk: isRecord(raw.desk) ? (raw.desk as unknown as CampaignEntryResult["desk"]) : null,
		...(isRecord(raw.unscripted)
			? { unscripted: raw.unscripted as unknown as NonNullable<CampaignEntryResult["unscripted"]> }
			: {}),
		...(Array.isArray(raw.scriptedAnswers)
			? { scriptedAnswers: raw.scriptedAnswers as unknown as NonNullable<CampaignEntryResult["scriptedAnswers"]> }
			: {}),
		error: typeof raw.error === "string" ? raw.error : null,
	};
}

export function summarizeCampaign(record: CampaignRecord, updatedAtMs = Date.now()): CampaignSummary {
	const totals: CampaignTotals = {
		total: record.entries.length,
		completed: 0,
		running: 0,
		queued: 0,
		failed: 0,
		unscripted: 0,
		timedOut: 0,
		canceled: 0,
		error: 0,
		wallMs: 0,
		inputTokens: 0,
		freshTokens: 0,
		cachedTokens: 0,
		outputTokens: 0,
		hasTokens: false,
		hookBlocks: 0,
		toolRefusals: 0,
		loopGuardBlocks: 0,
		gradePassed: 0,
		gradeTotal: 0,
	};
	for (const entry of record.entries) {
		switch (entry.status) {
			case "completed":
				totals.completed++;
				break;
			case "running":
				totals.running++;
				break;
			case "queued":
				totals.queued++;
				break;
			case "unscripted":
				totals.unscripted++;
				break;
			case "timed-out":
				totals.timedOut++;
				break;
			case "canceled":
				totals.canceled++;
				break;
			case "error":
				totals.error++;
				break;
			default:
				totals.failed++;
				break;
		}
		if (entry.wallMs !== null) totals.wallMs += entry.wallMs;
		if (entry.metrics.tokens !== null) {
			totals.hasTokens = true;
			totals.inputTokens += entry.metrics.tokens.input;
			totals.freshTokens += entry.metrics.tokens.fresh ?? 0;
			totals.cachedTokens += entry.metrics.tokens.cached ?? 0;
			totals.outputTokens += entry.metrics.tokens.output;
		}
		totals.hookBlocks += entry.metrics.refusals.hookBlocks;
		totals.toolRefusals += entry.metrics.refusals.toolRefusals;
		totals.loopGuardBlocks += entry.metrics.loopGuardBlocks;
		if (entry.grade !== null) {
			totals.gradePassed += entry.grade.passed;
			totals.gradeTotal += entry.grade.total;
		}
	}
	let aggregate: CampaignAggregate;
	if (totals.total === 0) aggregate = "empty";
	else if (totals.running > 0 || totals.queued > 0) aggregate = "running";
	else if (totals.completed === totals.total) aggregate = "pass";
	else if (totals.completed === 0) aggregate = "fail";
	else aggregate = "partial";
	return { record, aggregate, totals, updatedAtMs };
}

/**
 * Load a campaign from a directory written by either `pancode campaign run --out <dir>`
 * or the built-in `/campaign` TUI runner. Returns null when the directory holds neither
 * `campaign.json` nor any `<sub-dir>/entry.json`.
 */
export function readCampaignDir(dirPath: string): CampaignSummary | null {
	const resolved = resolve(dirPath);
	const dirStat = statSync(resolved, { throwIfNoEntry: false });
	if (!dirStat?.isDirectory()) return null;

	let manifest: Partial<CampaignRecord> | null = null;
	let newestMs = dirStat.mtimeMs;
	const manifestPath = join(resolved, "campaign.json");
	if (existsSync(manifestPath)) {
		try {
			const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
			if (isRecord(parsed)) {
				manifest = parsed as Partial<CampaignRecord>;
				const mStat = statSync(manifestPath, { throwIfNoEntry: false });
				if (mStat && mStat.mtimeMs > newestMs) newestMs = mStat.mtimeMs;
			}
		} catch {
			// Fall back to entry.json files.
		}
	}

	const entriesByDir = new Map<string, CampaignEntryResult>();
	if (Array.isArray(manifest?.entries)) {
		for (const raw of manifest.entries) {
			const normalized = normalizeEntry(raw, resolved);
			if (normalized) entriesByDir.set(resolve(normalized.dir), normalized);
		}
	}

	let children: string[];
	try {
		children = readdirSync(resolved).sort();
	} catch {
		return null;
	}
	for (const child of children) {
		const entryDir = join(resolved, child);
		const entryFile = join(entryDir, "entry.json");
		if (!existsSync(entryFile)) continue;
		try {
			const parsed = JSON.parse(readFileSync(entryFile, "utf8")) as unknown;
			const normalized = normalizeEntry(parsed, entryDir);
			if (normalized) {
				// Always keep the actual path on disk so relocated campaign dirs still find logs.
				normalized.dir = entryDir;
				entriesByDir.set(resolve(entryDir), normalized);
				const eStat = statSync(entryFile, { throwIfNoEntry: false });
				if (eStat && eStat.mtimeMs > newestMs) newestMs = eStat.mtimeMs;
			}
		} catch {
			// Skip unreadable or half-written entry files.
		}
	}

	if (manifest === null && entriesByDir.size === 0) return null;

	const entries = [...entriesByDir.values()].sort(
		(a, b) => a.repetition - b.repetition || a.index - b.index || a.label.localeCompare(b.label),
	);
	const maxRep = entries.reduce((max, item) => Math.max(max, item.repetition + 1), 1);
	const arm =
		typeof manifest?.arm === "string" ? manifest.arm : (entries.find((item) => item.arm !== null)?.arm ?? null);
	const startedAt =
		typeof manifest?.startedAt === "string"
			? manifest.startedAt
			: (entries
					.map((item) => item.startedAt)
					.filter((s): s is string => s !== null)
					.sort()[0] ?? null);

	const record: CampaignRecord = {
		schemaVersion: finite(manifest?.schemaVersion) ?? CAMPAIGN_SCHEMA_VERSION,
		id: typeof manifest?.id === "string" && manifest.id.length > 0 ? manifest.id : basename(resolved),
		fixture: typeof manifest?.fixture === "string" ? manifest.fixture : null,
		answers: typeof manifest?.answers === "string" ? manifest.answers : null,
		prompt: typeof manifest?.prompt === "string" ? manifest.prompt : null,
		out: resolved,
		timeoutSeconds: finite(manifest?.timeoutSeconds),
		repeat: finite(manifest?.repeat) ?? maxRep,
		autonomy: manifest?.autonomy === "yolo" ? "yolo" : "default",
		grader: typeof manifest?.grader === "string" ? manifest.grader : null,
		arm,
		...(typeof manifest?.routeSet === "string" && manifest.routeSet.length > 0 ? { routeSet: manifest.routeSet } : {}),
		startedAt,
		completedAt: typeof manifest?.completedAt === "string" ? manifest.completedAt : null,
		canceled: manifest?.canceled === true,
		entries,
	};
	return summarizeCampaign(record, newestMs);
}

/**
 * Discover campaigns stored under `.pancode/data/campaign/` and any campaign output
 * directories sitting directly in `workspace` (depth 1). Sorted newest first.
 */
export function discoverCampaigns(workspace: string, extraDirs: ReadonlyArray<string> = []): CampaignSummary[] {
	const seen = new Set<string>();
	const found: CampaignSummary[] = [];
	const inspect = (dir: string): void => {
		const abs = resolve(dir);
		if (seen.has(abs)) return;
		seen.add(abs);
		const summary = readCampaignDir(abs);
		if (summary) found.push(summary);
	};

	for (const extra of extraDirs) inspect(extra);

	const dataRoot = campaignDataDir(workspace);
	if (existsSync(dataRoot)) {
		try {
			for (const name of readdirSync(dataRoot)) inspect(join(dataRoot, name));
		} catch {
			// Ignore unreadable data root.
		}
	}

	try {
		for (const entry of readdirSync(workspace, { withFileTypes: true })) {
			if (!entry.isDirectory() || SKIP_SCAN_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
			inspect(join(workspace, entry.name));
		}
	} catch {
		// Ignore unreadable workspace root.
	}

	found.sort((a, b) => {
		const aTime = a.record.startedAt ? Date.parse(a.record.startedAt) : a.updatedAtMs;
		const bTime = b.record.startedAt ? Date.parse(b.record.startedAt) : b.updatedAtMs;
		return (Number.isFinite(bTime) ? bTime : b.updatedAtMs) - (Number.isFinite(aTime) ? aTime : a.updatedAtMs);
	});
	return found;
}

function emptyContextFacts(): CampaignContextFacts {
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

function parseJournalLine(line: string): Record<string, unknown> | null {
	const tag = line.lastIndexOf("\t#");
	try {
		const record: unknown = JSON.parse(tag >= 0 ? line.slice(0, tag) : line);
		return isRecord(record) ? record : null;
	} catch {
		return null;
	}
}

/**
 * Fold context engine facts from every session journal under an entry's isolated
 * PanCode home (`<home>/state/telemetry/sessions/<id>/journal.jsonl`).
 */
export function readCampaignContextFacts(home: string): CampaignContextFacts | null {
	const sessions = join(home, "state", "telemetry", "sessions");
	let ids: string[];
	try {
		ids = readdirSync(sessions).sort();
	} catch {
		return null;
	}
	const facts = emptyContextFacts();
	for (const id of ids) {
		let text: string;
		try {
			text = readFileSync(join(sessions, id, "journal.jsonl"), "utf8");
		} catch {
			continue;
		}
		facts.sessions++;
		for (const line of text.split("\n")) {
			if (line.length === 0) continue;
			const record = parseJournalLine(line);
			if (record === null || typeof record.k !== "string" || !isRecord(record.data)) continue;
			const data = record.data;
			switch (record.k) {
				case "context.snapshotted": {
					const tokens = finite(data.estimatedTokens);
					if (tokens !== null) facts.peakContextTokens = Math.max(facts.peakContextTokens ?? 0, tokens);
					const win = isRecord(data.window) ? finite(data.window.effective) : null;
					if (win !== null) facts.window = win;
					break;
				}
				case "call.settled": {
					facts.calls++;
					const usage = isRecord(data.usage) ? data.usage : {};
					const total = measured(usage.total);
					const output = measured(usage.output);
					if (total !== null && output !== null) {
						facts.peakPromptTokens = Math.max(facts.peakPromptTokens ?? 0, total - output);
					}
					facts.cache.cacheReadTokens += measured(usage.cacheRead) ?? 0;
					const cache = isRecord(data.cache) ? data.cache : {};
					bump(facts.cache.verdicts, typeof cache.verdict === "string" ? cache.verdict : "unknown");
					if (Array.isArray(cache.expectedColdReasons)) {
						for (const reason of cache.expectedColdReasons) {
							if (typeof reason === "string") bump(facts.cache.coldReasons, reason);
						}
					}
					facts.cache.rePrefilledTokens += measured(cache.rePrefilledTokens) ?? 0;
					break;
				}
				case "context.fold": {
					facts.folds.count++;
					bump(facts.folds.byCheckpoint, typeof data.checkpoint === "string" ? data.checkpoint : "unknown");
					const before = finite(data.tokensBefore);
					const after = finite(data.tokensAfter);
					if (before !== null && after !== null && before > after) facts.folds.tokensRemoved += before - after;
					break;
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
					break;
				}
				case "compaction.settled":
					bump(facts.compactions, typeof data.outcome === "string" ? data.outcome : "unknown");
					break;
			}
		}
	}
	return facts.sessions === 0 ? null : facts;
}

/** Read an entry's `run.stdout.log` stream-json NDJSON frames incrementally into readable text + tool trace. */
export function readCampaignEntryStream(entryDir: string): CampaignLiveStream {
	const logPath = join(entryDir, "run.stdout.log");
	const stat = statSync(logPath, { throwIfNoEntry: false });
	if (!stat) {
		campaignStreamCache.delete(logPath);
		return { text: "", tools: [], turns: 0, lastEvent: null, bytes: 0 };
	}
	const cached = campaignStreamCache.get(logPath);
	let entry: CampaignStreamCacheEntry;
	let trailing = "";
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
				: emptyCampaignStreamCache(stat.ino);
		if (stat.size > entry.offset) {
			try {
				const slice = readStreamSlice(logPath, entry.offset, stat.size - entry.offset);
				const lastNl = slice.lastIndexOf(0x0a);
				if (lastNl >= 0) {
					const complete = slice.subarray(0, lastNl).toString("utf8");
					for (const line of complete.split("\n")) foldCampaignStreamLine(entry, line);
					entry.offset += lastNl + 1;
				}
				if (lastNl < slice.length - 1) {
					trailing = slice.subarray(lastNl + 1).toString("utf8");
				}
			} catch {
				return { text: "", tools: [], turns: 0, lastEvent: null, bytes: 0 };
			}
		}
		entry.size = stat.size;
		entry.mtimeMs = stat.mtimeMs;
		campaignStreamCache.delete(logPath);
		campaignStreamCache.set(logPath, entry);
		while (campaignStreamCache.size > STREAM_CACHE_MAX_ENTRIES) {
			const oldest = campaignStreamCache.keys().next().value;
			if (oldest !== undefined) campaignStreamCache.delete(oldest);
		}
	}
	if (trailing.trim().length > 0) {
		const preview: CampaignStreamCacheEntry = {
			...entry,
			tools: entry.tools.map((tool) => ({ ...tool })),
		};
		foldCampaignStreamLine(preview, trailing);
		return toCampaignLiveStream(preview, stat.size);
	}
	return toCampaignLiveStream(entry, stat.size);
}

export function readCampaignEntryStderr(entryDir: string): string {
	try {
		const raw = readFileSync(join(entryDir, "run.stderr.log"), "utf8");
		return raw.length > STDERR_MAX_CHARS ? raw.slice(raw.length - STDERR_MAX_CHARS) : raw;
	} catch {
		return "";
	}
}
