// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { assertSafeId } from "../core/safe-id.js";
import { pancodeStatePath } from "../core/xdg.js";
import { foldWorkingSet } from "../domains/context/working-set/fold.js";
import { buildPathIndex, type PathIndex, type PathObservation } from "../domains/context/working-set/path-index.js";
import { parseSessionEntries } from "../domains/session/archive-readers.js";
import type { SessionEntry } from "../domains/session/entries.js";
import { filterEntriesToActivePath } from "../domains/session/tree/active-path.js";
import type { SessionSource } from "../domains/telemetry/read-model-sources.js";
import type { ReceiptJournalRecord } from "../session-control/attempt-receipt.js";
import { resolveSessionSelector } from "./telemetry-target.js";

const WORKING_SET_HELP = `Usage:
  pancode context working-set --session <id|path>
  pancode context working-set --verify <id|path>

--session prints the durable working-set fold and path-index summary for one PanCode session.
--verify renders the session at each dispatched attempt's cursor and owner and compares it with the receipt the
attempt journaled at send: verified, not-verifiable (with the reason), external, or mismatch. It also reconciles
fold decisions against the fold records on the ledger, a fork's inherited records against its ancestors'
decisions. Exits 1 when any attempt mismatches or any fold record lacks exactly one decision.
`;

const READ_CLASS_OPS = new Set<PathObservation["op"]>(["read", "grep", "find", "ls", "code_nav"]);
const MUTATION_OPS = new Set<PathObservation["op"]>(["write", "edit"]);

class CliUsageError extends Error {}

function requiredValue(args: ReadonlyArray<string>, index: number, flag: string): string {
	const value = args[index + 1];
	if (value === undefined || value.startsWith("--")) throw new CliUsageError(`${flag} requires a value`);
	return value;
}

async function sessionPath(selector: string): Promise<string> {
	const candidate = resolve(selector);
	try {
		const facts = await stat(candidate);
		if (facts.isDirectory()) return join(candidate, "current.jsonl");
		if (facts.isFile()) return candidate;
	} catch {
		// A non-path value is resolved as a session selector below: an id, a unique prefix or a name (C13).
	}
	const selected = resolveSessionSelector(pancodeStatePath(), selector);
	if ("miss" in selected) throw new Error(selected.miss);
	const value = selected.id;
	try {
		assertSafeId(value, "session");
	} catch (error) {
		throw new CliUsageError(error instanceof Error ? error.message : String(error));
	}
	const sessionsRoot = join(pancodeStatePath(), "sessions");
	let cwdHashes: string[];
	try {
		cwdHashes = await readdir(sessionsRoot);
	} catch {
		throw new Error(`session not found: ${value}`);
	}
	for (const cwdHash of cwdHashes.sort()) {
		const current = join(sessionsRoot, cwdHash, value, "current.jsonl");
		try {
			if ((await stat(current)).isFile()) return current;
		} catch {
			// Continue across repositories until the id is found.
		}
	}
	throw new Error(`session not found: ${value}`);
}

async function readSessionMetaString(source: string, key: "pinnedLeafTurnId" | "cwd"): Promise<string | undefined> {
	try {
		const raw = await readFile(join(dirname(source), "meta.json"), "utf8");
		const value = JSON.parse(raw) as unknown;
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const field = (value as Record<string, unknown>)[key];
		return typeof field === "string" && field.length > 0 ? field : undefined;
	} catch {
		return undefined;
	}
}

function formatWorkingSet(
	id: string,
	source: string,
	entries: ReadonlyArray<SessionEntry>,
	index: PathIndex,
): string {
	const view = foldWorkingSet(entries);
	const evictedTokens = [...view.evicted.values()].reduce((sum, state) => sum + state.tokensFreed, 0);
	const churn = view.itemsEvicted === 0 ? "n/a" : (view.recalls / view.itemsEvicted).toFixed(3);
	const opCounts = new Map<string, number>();
	for (const observation of index.observations) {
		opCounts.set(observation.op, (opCounts.get(observation.op) ?? 0) + 1);
	}
	const entryById = new Map(entries.map((entry) => [entry.turnId, entry]));
	const rewrittenPaths = new Set<string>();
	for (const o of index.observations) {
		const entry = entryById.get(o.ref.entry);
		if (entry?.kind !== "message" || entry.role !== "tool_result") continue;
		if (o.isError || o.path.length === 0 || !READ_CLASS_OPS.has(o.op)) continue;
		const later = index.byPath.get(o.path) ?? [];
		if (later.some((m) => m.entryIndex > o.entryIndex && MUTATION_OPS.has(m.op))) {
			rewrittenPaths.add(o.path);
		}
	}
	const lines = [
		`session: ${id}`,
		`source: ${source}`,
		"working set:",
		`  policy: ${view.lastPolicyId ?? "none"}`,
		`  eviction events: ${view.evictionEvents}`,
		`  evicted refs: ${view.evicted.size}`,
		`  items evicted: ${view.itemsEvicted}`,
		`  evicted tokens: ${evictedTokens}`,
		`  recalls: ${view.recalls}`,
		`  churn: ${churn}`,
		"  refs:",
		...([...view.evicted.entries()].length === 0
			? ["    none"]
			: [...view.evicted.entries()]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([ref, state]) => `    ${ref} reason=${state.reason} by=${state.by ?? "-"} tokens=${state.tokensFreed}`)),
		"path index:",
		`  observations: ${index.observations.length}`,
		`  ops: ${
			[...opCounts.entries()]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([op, count]) => `${op}=${count}`)
				.join(", ") || "none"
		}`,
		`  paths with rewrites: ${rewrittenPaths.size}`,
		...[...rewrittenPaths].sort().map((path) => `    ${path}`),
		"",
	];
	return lines.join("\n");
}

/** `--verify`: every dispatched attempt of the session against its receipt (ContextFold CF-9, F14). */
async function verifySession(source: string, entries: SessionEntry[]): Promise<number> {
	const { verifyAttemptReceipts } = await import("../session-control/attempt-receipt.js");
	const { loadSessionTelemetrySource } = await import("../domains/telemetry/telemetry-source.js");
	const sessionId = basename(dirname(source));
	const telemetry = loadSessionTelemetrySource(pancodeStatePath(), sessionId, dirname(source));
	const result = verifyAttemptReceipts({
		entries,
		records: telemetry?.journal.records ?? [],
		runRecords: [...(telemetry?.runs.values() ?? [])].flatMap((run) => run.records),
		inheritedRecords: ancestorRecords(telemetry),
	});
	const counts = { verified: 0, "not-verifiable": 0, external: 0, mismatch: 0 };
	const lines = [`Receipts for session ${sessionId}`, `  source: ${source}`];
	if (!telemetry?.journal.present) lines.push("  telemetry journal: absent");
	for (const attempt of result.attempts) {
		counts[attempt.status] += 1;
		lines.push(
			`  ${attempt.attemptId} ${attempt.role} attempt ${attempt.attempt}: ${attempt.status}${attempt.reason ? ` (${attempt.reason})` : ""}`,
		);
	}
	const { missing, duplicate, orphan } = result.decisions;
	lines.push(
		`  attempts: ${counts.verified} verified, ${counts["not-verifiable"]} not-verifiable, ${counts.external} external, ${counts.mismatch} mismatch`,
		`  fold decisions: ${missing.length} missing, ${duplicate.length} duplicate, ${orphan.length} orphan`,
		...missing.map((id) => `    missing decision for record ${id}`),
		...duplicate.map((id) => `    duplicate decisions for record ${id}`),
		...orphan.map((id) => `    decision names record ${id}, which the ledger does not hold`),
		"",
	);
	process.stdout.write(lines.join("\n"));
	return counts.mismatch > 0 || missing.length + duplicate.length + orphan.length > 0 ? 1 : 0;
}

function ancestorRecords(telemetry: SessionSource | null): ReceiptJournalRecord[] {
	const records: ReceiptJournalRecord[] = [];
	for (let parent = telemetry?.parent?.source ?? null; parent !== null; parent = parent.parent?.source ?? null)
		records.push(...parent.journal.records);
	return records;
}

export async function runContextWorkingSetCommand(args: string[]): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(WORKING_SET_HELP);
		return 0;
	}
	let session: string | undefined;
	let verify = false;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--session" || arg === "--verify") {
			verify = arg === "--verify";
			try {
				session = requiredValue(args, index, arg);
			} catch (error) {
				process.stderr.write(
					`pancode context working-set: ${error instanceof Error ? error.message : String(error)}\n${WORKING_SET_HELP}`,
				);
				return 2;
			}
			index += 1;
			continue;
		}
		process.stderr.write(`pancode context working-set: unknown flag: ${arg}\n${WORKING_SET_HELP}`);
		return 2;
	}
	if (session === undefined) {
		process.stderr.write(`pancode context working-set: --session or --verify is required\n${WORKING_SET_HELP}`);
		return 2;
	}
	try {
		const source = await sessionPath(session);
		const raw = await readFile(source, "utf8");
		const parsed = parseSessionEntries(raw, source);
		if (parsed.errors.length > 0) throw new Error(parsed.errors.join("; "));
		if (verify) return await verifySession(source, parsed.entries);
		const entries = filterEntriesToActivePath(parsed.entries, await readSessionMetaString(source, "pinnedLeafTurnId"));
		const cwd = (await readSessionMetaString(source, "cwd")) ?? null;
		const index = buildPathIndex(entries, { cwd });
		process.stdout.write(formatWorkingSet(basename(dirname(source)), source, entries, index));
		return 0;
	} catch (error) {
		if (error instanceof CliUsageError) {
			process.stderr.write(`pancode context working-set: ${error.message}\n${WORKING_SET_HELP}`);
			return 2;
		}
		process.stderr.write(
			`pancode context working-set failed: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		return 1;
	}
}
