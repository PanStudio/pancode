// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Hot keywords for memory. The operator's own submitted words ("remember that
 * ...", "don't forget ...", "from now on ...", a leading `# `, `/remember`)
 * are captured here at turn submission, by the harness, never by a prompt
 * instruction and never from tool output or model text: the chat loop calls
 * `handleTyped` only for text an operator typed.
 *
 * Session scope pins an operator note in the session ledger; project and
 * global scope write operator-approved memory records. Either way the next
 * turn's `# Memory` carries it, and the chip the caller shows offers to move
 * it or undo it.
 */
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { timeoutAbortReason } from "../core/timeout-reason.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import { purgeTextFromDecisions } from "../domains/memory/forget.js";
import {
	applicableTo,
	canonicalMemoryRepositoryIdentity,
	classifyOperatorStatement,
	type DurableOperatorScope,
	detectOperatorMemoryIntent,
	type ForgetOutcome,
	forgetMemory,
	isMemoryRecordExpiredByField,
	latestOperatorUndoable,
	type MemoryDecisionBy,
	type MemoryRecord,
	type MemoryRecordStanding,
	OPERATOR_SECRET_REFUSAL,
	OPERATOR_STATEMENT_MAX_CHARS,
	type OperatorMemoryIntent,
	type OperatorMemoryScope,
	type OperatorSessionNote,
	type OperatorStatedKind,
	operatorStatementHoldsSecret,
	readMemoryDecisions,
	rememberOperatorStatement,
	resolveForgetCandidate,
	slashRememberIntent,
	type TaskMemoryEntry,
	undoForget as undoForgetDecision,
} from "../domains/memory/index.js";
import { normalizeOperatorStatement, statementDigest } from "../domains/memory/operator-statement.js";
import { memoryRevision } from "../domains/memory/promotion.js";
import { readMemoryStoreSnapshot } from "../domains/memory/store.js";
import type { TaskMemoryModelClient } from "../domains/memory/task-memory-policy.js";
import type { SessionContract } from "../domains/session/contract.js";
import { foldOperatorNotes, OPERATOR_NOTE_ENTRY, type OperatorNoteEntryData } from "../domains/session/entries.js";

/** What the memory runtime lends the capture: its store root, workspace and background route. */
export interface OperatorMemoryStorePort {
	/** Memory is on and has a data root. Off, nothing is captured and typed text reaches the model unchanged. */
	enabled(): boolean;
	dataDir(): string;
	cwd(): string;
	/** The background memory route, or null when none is configured or its endpoint is busy. */
	modelClient(): TaskMemoryModelClient | null;
	/** Route for role `title` (`routes.title`), or null when off, unrouted, or busy. */
	titleModelClient?(): TaskMemoryModelClient | null;
	/** Current session task-bank entries eligible for typed / `/forget` matching. */
	bankEntries(): ReadonlyArray<TaskMemoryEntry>;
	/** Remove one entry from the current session task bank and return it as it was then. */
	deleteBankEntry(id: string): TaskMemoryEntry | undefined;
	/** Put a removed entry back on undo; false when the bank has moved on since. */
	restoreBankEntry(entry: TaskMemoryEntry): boolean;
}

/** The chip a surface shows for one capture: TUI as a transcript line, ACP as `_meta["pancode/memory"]`. */
export interface OperatorMemoryChip {
	version: 1;
	captureId: string;
	action: "remembered" | "forgot" | "undone" | "refused";
	scope?: OperatorMemoryScope;
	kind?: OperatorStatedKind;
	text: string;
}

interface OperatorMemoryReport {
	level: NotificationLevel;
	text: string;
	chip?: OperatorMemoryChip;
}

export interface OperatorMemoryCommands {
	/** `/remember [--for <duration>] <text>`. */
	remember(text: string, options?: { forDuration?: string }): Promise<OperatorMemoryReport>;
	/** `/remember undo [capture-or-decision]`: the latest capture or journal decision when none is named. */
	undo(captureId?: string): Promise<OperatorMemoryReport>;
	/** `/remember scope <scope> [capture]`. */
	rescope(scope: OperatorMemoryScope, captureId?: string): Promise<OperatorMemoryReport>;
	/** `/forget <text | #n | id> [--purge]`. */
	forget(target: string, options?: { purge?: boolean }): Promise<OperatorMemoryReport>;
	/** `/forget undo [decisionId]`. */
	undoForget(decisionId?: string): Promise<OperatorMemoryReport>;
}

interface OperatorMemory extends OperatorMemoryCommands {
	/**
	 * Capture from text the operator typed and submitted; null, synchronously,
	 * when it asks nothing remembered or forgotten. `captureOnly` means the
	 * submission was only the statement, so no model turn follows. The report
	 * is emitted through `emit` before the promise resolves.
	 */
	handleTyped(typed: string): Promise<{ captureOnly: boolean }> | null;
	/** Pins standing in the current session, plus any taken before the session existed. */
	sessionNotes(): OperatorSessionNote[];
	/** Section-delta standings for session-note ids, so an undone pin reads as withdrawn. */
	noteStandings(ids: readonly string[]): Map<string, MemoryRecordStanding>;
}

interface OperatorMemoryDeps {
	store: OperatorMemoryStorePort | undefined;
	session: SessionContract | undefined;
	parentTurnId(): string | null;
	emit(report: OperatorMemoryReport): void;
	/** A headless `pancode run` has no `/remember`; its notices name only what the CLI can do. */
	headless?: boolean;
	/** Surface label recorded on journal decisions (defaults to `"headless"` or `"tui"`). */
	surface?: string;
}

type Placement =
	| { scope: "session"; noteId: string; replaced: OperatorSessionNote | null }
	| { scope: DurableOperatorScope; record: MemoryRecord; previous: MemoryRecord | null };

type ForgetCandidate =
	| { kind: "pin"; id: string; label: string; text: string; note: OperatorSessionNote }
	| { kind: "bank"; id: string; label: string; text: string; entry: TaskMemoryEntry }
	| { kind: "record"; id: string; label: string; text: string; record: MemoryRecord };

interface Capture {
	id: string;
	text: string;
	kind: OperatorStatedKind;
	/** The operator named the scope; classification never moves it. */
	explicitScope: boolean;
	/** Expiry requested via `/remember --for`. */
	expiresAt?: string;
	forDuration?: string;
	/** Undefined for a forget. */
	placement?: Placement;
	/**
	 * Local-only retraction (session pin or bank entry) or durable journal decision id. No undo brings a purged one
	 * back, so the `text` of its capture is the id alone.
	 */
	retraction?:
		| { kind: "note"; note: OperatorSessionNote }
		| { kind: "bank"; entry: TaskMemoryEntry }
		| { kind: "decision"; decisionId: string; recordId: string }
		| { kind: "purged" };
	undone: boolean;
}

const SCOPE_WORDS: Record<OperatorMemoryScope, string> = {
	session: "this session",
	project: "this project",
	global: "all projects",
};

const MAX_CAPTURES = 32;
const MAX_EXPIRY_DAYS = 3650;
const DURATION_UNITS_MS: Record<string, number> = {
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
	w: 7 * 86_400_000,
};

/** Parse a D8 duration flag value such as `7d`, `24h`, `2w`, or `30m` into milliseconds, or null if invalid. */
function parseOperatorDurationMs(raw: string): number | null {
	const match = /^\s*(\d+)\s*([mhdw])\s*$/iu.exec(raw);
	if (match === null) return null;
	const amount = Number.parseInt(match[1] ?? "", 10);
	const unit = (match[2] ?? "").toLowerCase();
	const unitMs = DURATION_UNITS_MS[unit];
	if (!Number.isSafeInteger(amount) || amount < 1 || unitMs === undefined) return null;
	const ms = amount * unitMs;
	if (!Number.isFinite(ms) || ms > MAX_EXPIRY_DAYS * 86_400_000) return null;
	return ms;
}

function rememberedText(scope: OperatorMemoryScope, headless: boolean, forDuration?: string): string {
	const expiry = forDuration ? ` (expires in ${forDuration})` : "";
	if (headless)
		return scope === "session"
			? `Remembered for ${SCOPE_WORDS[scope]}${expiry}`
			: `Remembered for ${SCOPE_WORDS[scope]}${expiry} · review: pancode memory list`;
	const others = (["session", "project", "global"] as const).filter((value) => value !== scope).join("|");
	return `Remembered for ${SCOPE_WORDS[scope]}${expiry} · change scope: /remember scope ${others} · undo: /remember undo`;
}

function clip(text: string, max = 80): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function recordCandidateLabel(record: MemoryRecord): string {
	const scope = record.scope === "repo" ? "project" : record.scope;
	if ((record.supersedes?.length ?? 0) > 0 && !record.approved) return `${scope} proposal`;
	return record.approved ? `${scope} lesson` : `${scope} note`;
}

function formatRefusalList(outcome: ForgetOutcome): string {
	return outcome.refused.map((item) => `${item.id}: ${item.why}`).join("; ");
}

function collectForgetCandidates(
	store: OperatorMemoryStorePort,
	sessionNotes: ReadonlyArray<OperatorSessionNote>,
): ForgetCandidate[] {
	const candidates: ForgetCandidate[] = [];
	for (const note of sessionNotes) {
		candidates.push({ kind: "pin", id: note.id, label: "session pin", text: note.text, note });
	}
	for (const entry of store.bankEntries()) {
		candidates.push({ kind: "bank", id: entry.id, label: `task bank (${entry.kind})`, text: entry.content, entry });
	}
	for (const record of readMemoryStoreSnapshot(store.dataDir()).records) {
		candidates.push({
			kind: "record",
			id: record.id,
			label: recordCandidateLabel(record),
			text: record.lesson,
			record,
		});
	}
	return candidates;
}

function resolveTextForgetCandidate(query: string, allCandidates: ReadonlyArray<ForgetCandidate>, cwd: string) {
	const repositoryKey = canonicalMemoryRepositoryIdentity(cwd)?.key ?? null;
	const now = new Date();
	const applicable = allCandidates.filter(
		(candidate) =>
			candidate.kind !== "record" ||
			(applicableTo(candidate.record, repositoryKey) && !isMemoryRecordExpiredByField(candidate.record, now)),
	);
	return resolveForgetCandidate(query, applicable);
}

function ambiguousForgetReport(
	query: string,
	listed: ReadonlyArray<ForgetCandidate>,
	headless: boolean,
): OperatorMemoryReport {
	const lines = listed.map(
		(candidate, index) => `  ${index + 1}. [${candidate.label}] "${clip(candidate.text, 64)}" (${candidate.id})`,
	);
	const guidance = headless
		? "Pick one with `pancode memory forget <id>`:"
		: "Pick one with `/forget #n` or `/forget <id>`:";
	return {
		level: "warning",
		text: `More than one memory matches "${clip(query)}"; nothing was forgotten. ${guidance}\n${lines.join("\n")}`,
		chip: {
			version: 1,
			captureId: `ref-${randomBytes(4).toString("hex")}`,
			action: "refused",
			text: `Ambiguous forget: ${listed.length} candidates match "${clip(query, 48)}".`,
		},
	};
}

function resolveRememberExpiry(
	scope: OperatorMemoryScope | null,
	forDuration: string | undefined,
): { ok: true; expiresAt?: string; forDuration?: string } | { ok: false; report: OperatorMemoryReport } {
	if (forDuration === undefined) return { ok: true };
	const ms = parseOperatorDurationMs(forDuration);
	if (ms === null) {
		return {
			ok: false,
			report: {
				level: "warning",
				text: `Not remembered: invalid --for duration "${forDuration}"; use a positive duration such as 7d, 24h, or 2w.`,
			},
		};
	}
	if (scope === "session") {
		return {
			ok: false,
			report: {
				level: "warning",
				text: "Not remembered: --for sets expiry on project or global memory; session notes already end with this session.",
			},
		};
	}
	return { ok: true, expiresAt: new Date(Date.now() + ms).toISOString(), forDuration: forDuration.trim() };
}

function buildForgetUndoHint(capture: Capture, headless: boolean): string {
	if (capture.retraction?.kind === "purged") return "purged; cannot be undone";
	if (capture.retraction?.kind === "decision") {
		return headless
			? `undo: pancode memory undo ${capture.retraction.decisionId}`
			: `undo: /forget undo ${capture.retraction.decisionId}`;
	}
	return headless ? "" : "undo: /forget undo";
}

/** The pin, task-bank entry or record a capture placed or took back. */
function captureTargetId({ placement, retraction }: Capture): string | undefined {
	if (placement !== undefined) return placement.scope === "session" ? placement.noteId : placement.record.id;
	if (retraction?.kind === "note") return retraction.note.id;
	if (retraction?.kind === "bank") return retraction.entry.id;
	return retraction?.kind === "decision" ? retraction.recordId : undefined;
}

/** Whether the store still holds the record as `record` was written; scope and approval can change without the wording. */
function recordStands(store: OperatorMemoryStorePort, record: MemoryRecord): boolean {
	return readMemoryStoreSnapshot(store.dataDir()).records.some(
		(r) =>
			r.id === record.id &&
			r.approval?.at === record.approval?.at &&
			r.scope === record.scope &&
			r.key === record.key &&
			memoryRevision(r) === memoryRevision(record),
	);
}

/** Forget a capture whose undo was refused for good, so the next bare undo reaches the one before it. */
function dropCapture(captures: Capture[], capture: Capture): void {
	captures.splice(captures.indexOf(capture), 1);
}

/** Drop every capture an undo could bring a purged pin, entry or record back from: the same one, or the same words. */
function dropPurgedCaptures(captures: Capture[], purged: ForgetCandidate): void {
	const words = normalizeOperatorStatement(purged.text);
	const kept = captures.filter(
		(capture) => captureTargetId(capture) !== purged.id && normalizeOperatorStatement(capture.text) !== words,
	);
	captures.splice(0, captures.length, ...kept);
}

async function runUndoDurableDecision(
	store: OperatorMemoryStorePort,
	decisionId: string | undefined,
	by: MemoryDecisionBy,
	captures: Capture[],
): Promise<OperatorMemoryReport> {
	let targetId = decisionId;
	if (targetId === undefined) {
		const latest = latestOperatorUndoable(readMemoryDecisions(store.dataDir()));
		if (latest === null) {
			return { level: "info", text: "Nothing to undo: no undoable memory decision is recorded." };
		}
		targetId = latest.id;
	}
	let outcome: ForgetOutcome;
	try {
		outcome = await undoForgetDecision(store.dataDir(), targetId, by);
	} catch (error) {
		return { level: "error", text: `Undo failed: ${error instanceof Error ? error.message : String(error)}` };
	}
	const restored = outcome.restored ?? [];
	const updated = outcome.updated ?? [];
	const restoredCount = restored.length + updated.length;
	const matching = captures.find((capture) => capture.id === targetId);
	if (restoredCount === 0) {
		if (matching !== undefined) dropCapture(captures, matching);
		const why = outcome.refused.length > 0 ? formatRefusalList(outcome) : `decision ${targetId} could not be undone`;
		return { level: "warning", text: `Undo refused: ${why}.` };
	}
	if (matching !== undefined) matching.undone = true;
	const skipped = outcome.refused.length > 0 ? ` (skipped: ${formatRefusalList(outcome)})` : "";
	const summary =
		matching !== undefined
			? `Remembered again: "${clip(matching.text)}"${skipped}`
			: `Undid ${targetId}: restored ${restoredCount} record${restoredCount === 1 ? "" : "s"}${skipped}.`;
	return {
		level: "info",
		text: summary,
		chip: {
			version: 1,
			captureId: targetId,
			action: "undone",
			text: matching?.text ?? targetId,
		},
	};
}

async function placeDurableRecord(
	store: OperatorMemoryStorePort,
	text: string,
	kind: OperatorStatedKind,
	scope: DurableOperatorScope,
	sessionId: string | null,
	expiresAt?: string,
	expected?: MemoryRecord,
): Promise<Extract<Placement, { scope: DurableOperatorScope }>> {
	const write = await rememberOperatorStatement(store.dataDir(), {
		text,
		kind,
		scope,
		cwd: store.cwd(),
		sessionId,
		...(expected && { expected }),
		...(expiresAt !== undefined ? { expiresAt } : {}),
	});
	return { scope, ...write };
}

async function unplaceDurableRecord(
	store: OperatorMemoryStorePort,
	placement: Extract<Placement, { scope: DurableOperatorScope }>,
	sessionId: string | null,
	by: MemoryDecisionBy,
	reason: string,
): Promise<void> {
	if (placement.previous === null) {
		const outcome = await forgetMemory(store.dataDir(), {
			ids: [placement.record.id],
			mode: "drop",
			by,
			reason,
			writeOptions: { isCurrent: () => recordStands(store, placement.record) },
		});
		if (!outcome.dropped.length) throw new Error(formatRefusalList(outcome) || "Statement no longer present.");
		return;
	}
	const previous = placement.previous;
	const previousScope: DurableOperatorScope = previous.scope === "global" ? "global" : "project";
	await rememberOperatorStatement(store.dataDir(), {
		text: previous.lesson,
		kind: previous.provenance?.statedKind ?? "fact",
		scope: previousScope,
		cwd: store.cwd(),
		expected: placement.record,
		sessionId: previous.provenance?.sourceSessionId ?? sessionId,
		...(previous.expiresAt !== undefined ? { expiresAt: previous.expiresAt } : {}),
	});
}

export function createOperatorMemory(deps: OperatorMemoryDeps): OperatorMemory {
	const captures: Capture[] = [];
	/** Pins taken before any session existed; written to the session the first turn creates. */
	let pending: OperatorNoteEntryData[] = [];
	/** Numbered candidates from the latest refused forget, addressable via `/forget #n`. */
	let lastCandidates: ForgetCandidate[] = [];
	const headless = deps.headless === true;
	const surface = deps.surface ?? (headless ? "headless" : "tui");

	const sessionId = (): string | null => deps.session?.current()?.id ?? null;
	let owner = sessionId();
	// The loop outlives a session. Only captures made before the first session may follow it into one.
	const syncSession = (): void => {
		const current = sessionId();
		if (owner !== null && owner !== current) {
			captures.length = 0;
			lastCandidates = [];
		}
		owner = current;
	};

	const decisionBy = (): MemoryDecisionBy => ({
		actor: "operator",
		sessionId: sessionId(),
		surface,
	});

	const appendNote = (data: OperatorNoteEntryData): void => {
		if (!deps.session?.current()) {
			pending.push(data);
			return;
		}
		deps.session.appendEntry({
			kind: "custom",
			parentTurnId: deps.parentTurnId(),
			customType: OPERATOR_NOTE_ENTRY,
			display: false,
			data,
		});
	};

	const notes = (): OperatorSessionNote[] => {
		syncSession();
		if (pending.length > 0 && deps.session?.current()) {
			const queued = pending;
			pending = [];
			for (const data of queued) appendNote(data);
		}
		const recorded = deps.session?.current()
			? deps.session
					.readEntries()
					.flatMap((entry) =>
						entry.kind === "custom" && entry.customType === OPERATOR_NOTE_ENTRY
							? [entry.data as Partial<OperatorNoteEntryData>]
							: [],
					)
			: [];
		return foldOperatorNotes([...recorded, ...pending]);
	};

	const appendPin = (note: OperatorSessionNote): void => appendNote({ version: 1, action: "pin", ...note });

	const pin = (text: string, kind: OperatorStatedKind): Extract<Placement, { scope: "session" }> => {
		const replaced = notes().find((note) => note.text.trim().toLowerCase() === text.trim().toLowerCase()) ?? null;
		const noteId = replaced?.id ?? `note-${randomBytes(6).toString("hex")}`;
		appendPin({ id: noteId, text, kind });
		return { scope: "session", noteId, replaced };
	};

	const unpin = (id: string, text?: string): void =>
		appendNote({ version: 1, action: "unpin", id, ...(text ? { digest: statementDigest(text) } : {}) });

	const place = async (
		store: OperatorMemoryStorePort,
		text: string,
		kind: OperatorStatedKind,
		scope: OperatorMemoryScope,
		expiresAt?: string,
	): Promise<Placement> =>
		scope === "session" ? pin(text, kind) : placeDurableRecord(store, text, kind, scope, sessionId(), expiresAt);

	/** Take back what one placement did: unpin or restore the replaced pin, drop or restore the record. */
	const unplace = async (store: OperatorMemoryStorePort, placement: Placement, reason: string): Promise<void> => {
		if (placement.scope === "session") {
			if (placement.replaced === null) unpin(placement.noteId);
			else appendPin(placement.replaced);
			return;
		}
		await unplaceDurableRecord(store, placement, sessionId(), decisionBy(), reason);
	};

	/**
	 * Move a remembered statement to `toScope` without writing a spurious drop tombstone when both scopes are durable
	 * (`project` <-> `global`), and without losing a session pin if a durable write fails.
	 */
	const movePlacement = async (
		store: OperatorMemoryStorePort,
		from: Placement,
		text: string,
		kind: OperatorStatedKind,
		toScope: OperatorMemoryScope,
		reason: string,
		expiresAt?: string,
	): Promise<Placement> => {
		if (from.scope !== "session" && toScope !== "session") {
			const moved = await placeDurableRecord(store, text, kind, toScope, sessionId(), expiresAt, from.record);
			return { ...moved, previous: from.previous };
		}
		if (from.scope === "session") {
			if (!notes().some((note) => note.id === from.noteId && note.text === text))
				throw new Error("The session note changed or was forgotten.");
			if (toScope === "session") return { ...pin(text, kind), replaced: from.replaced };
			const moved = await place(store, text, kind, toScope, expiresAt);
			await unplace(store, from, reason);
			return moved;
		}
		await unplace(store, from, reason);
		return place(store, text, kind, toScope, expiresAt);
	};

	const keep = (capture: Capture): void => {
		captures.push(capture);
		if (captures.length > MAX_CAPTURES) captures.splice(0, captures.length - MAX_CAPTURES);
	};

	const chip = (capture: Capture, action: OperatorMemoryChip["action"]): OperatorMemoryChip => ({
		version: 1,
		captureId: capture.id,
		action,
		...(capture.placement ? { scope: capture.placement.scope } : {}),
		kind: capture.kind,
		text: capture.text,
	});

	const unavailable = (verb = "Not remembered"): OperatorMemoryReport => ({
		level: "warning",
		text: `${verb}: memory is off (context.memory.enabled), so nothing would carry it to a later turn.`,
	});

	const failed = (error: unknown, verb = "Not remembered"): OperatorMemoryReport => ({
		level: "error",
		text: `${verb}: ${error instanceof Error ? error.message : String(error)}`,
	});

	/** Move a capture the operator did not scope when the background route places it elsewhere. */
	const classify = (store: OperatorMemoryStorePort, capture: Capture): void => {
		let client: TaskMemoryModelClient | null;
		try {
			client = store.modelClient();
		} catch {
			client = null;
		}
		if (client === null) return;
		const placement = capture.placement;
		if (placement === undefined) return;
		const controller = new AbortController();
		const timeoutMs = 20_000 + (client.loadAllowanceMs?.() ?? 0);
		const timer = setTimeout(
			() => controller.abort(timeoutAbortReason("operator memory classification", timeoutMs)),
			timeoutMs,
		);
		timer.unref?.();
		void classifyOperatorStatement(client, capture.text, basename(store.cwd()), controller.signal)
			.then(async (verdict) => {
				clearTimeout(timer);
				// The operator may have moved or undone it meanwhile; their action wins.
				syncSession();
				if (verdict === null || !captures.includes(capture) || capture.undone || capture.placement !== placement) return;
				const scope = capture.explicitScope ? placement.scope : verdict.scope;
				// A record carrying --for expiry stays durable; never demote it to a session pin.
				if (capture.expiresAt !== undefined && scope === "session") return;
				if (scope === placement.scope && verdict.kind === capture.kind) return;
				capture.placement = await movePlacement(
					store,
					placement,
					capture.text,
					verdict.kind,
					scope,
					"reclassify operator statement",
					capture.expiresAt,
				);
				capture.kind = verdict.kind;
				// A kind-only refinement leaves the scope the operator was already told;
				// announcing it again printed the same "Remembered for this project" twice.
				if (scope !== placement.scope)
					deps.emit({
						level: "success",
						text: rememberedText(scope, headless, capture.forDuration),
						chip: chip(capture, "remembered"),
					});
			})
			.catch(() => {
				// The first placement stands; classification only ever refines it.
				clearTimeout(timer);
			});
	};

	const remember = async (
		intent: Extract<OperatorMemoryIntent, { action: "remember" }>,
		options?: { forDuration?: string },
	): Promise<OperatorMemoryReport> => {
		const store = deps.store;
		if (store === undefined || !store.enabled()) return unavailable();
		syncSession();
		const expiry = resolveRememberExpiry(intent.scope, options?.forDuration);
		if (!expiry.ok) return expiry.report;
		const capture: Capture = {
			id: `cap-${randomBytes(4).toString("hex")}`,
			text: intent.text,
			kind: intent.kind,
			explicitScope: intent.scope !== null,
			...(expiry.expiresAt !== undefined ? { expiresAt: expiry.expiresAt } : {}),
			...(expiry.forDuration !== undefined ? { forDuration: expiry.forDuration } : {}),
			undone: false,
		};
		// The refusal chip never carries the statement: it holds the secret, and ACP would put it on the wire.
		if (operatorStatementHoldsSecret(intent.text))
			return {
				level: "warning",
				text: OPERATOR_SECRET_REFUSAL,
				chip: { ...chip(capture, "refused"), text: "That looks like a secret; keep it in credential storage." },
			};
		if (intent.text.length > OPERATOR_STATEMENT_MAX_CHARS)
			return {
				level: "warning",
				text: `Not remembered: ${intent.text.length} characters is more than one memory holds (${OPERATOR_STATEMENT_MAX_CHARS}). Say the fact itself in a sentence or two.`,
			};
		try {
			capture.placement = await place(store, intent.text, intent.kind, intent.scope ?? "project", expiry.expiresAt);
		} catch (error) {
			return failed(error);
		}
		keep(capture);
		classify(store, capture);
		return {
			level: "success",
			text: rememberedText(capture.placement.scope, headless, expiry.forDuration),
			chip: chip(capture, "remembered"),
		};
	};

	const applyForgetCandidate = async (
		store: OperatorMemoryStorePort,
		candidate: ForgetCandidate,
		purge: boolean,
	): Promise<OperatorMemoryReport> => {
		const capture: Capture = {
			id: `cap-${randomBytes(4).toString("hex")}`,
			text: candidate.text,
			kind: candidate.kind === "record" ? (candidate.record.provenance?.statedKind ?? "fact") : "fact",
			explicitScope: true,
			undone: false,
		};
		try {
			if (purge && candidate.kind !== "record") await purgeTextFromDecisions(store.dataDir(), candidate.text);
			if (candidate.kind === "pin") {
				unpin(candidate.note.id, candidate.note.text);
				capture.retraction = { kind: "note", note: candidate.note };
			} else if (candidate.kind === "bank") {
				const entry = store.deleteBankEntry(candidate.entry.id);
				if (entry === undefined) {
					return {
						level: "info",
						text: `Task bank entry ${candidate.entry.id} is no longer present; nothing was forgotten.`,
					};
				}
				capture.retraction = { kind: "bank", entry };
			} else {
				const revision = memoryRevision(candidate.record);
				const outcome = await forgetMemory(store.dataDir(), {
					ids: [candidate.record.id],
					mode: "drop",
					by: decisionBy(),
					reason: purge ? "operator forgot with --purge" : "operator forgot",
					...(purge ? { purge: true } : {}),
					expect: { [candidate.record.id]: revision },
				});
				if (outcome.dropped.length === 0) {
					const why =
						outcome.refused.length > 0 ? formatRefusalList(outcome) : `${candidate.record.id} is no longer in the store`;
					return {
						level: "warning",
						text: `Nothing was forgotten: ${why}.`,
						chip: { ...chip(capture, "refused"), text: why },
					};
				}
				// Compaction reads unpin entries in the session ledger to drop forgotten statements from its trailer.
				// The entry names the statement by digest, so a session that never held the text does not gain it.
				unpin(candidate.record.id, candidate.record.lesson);
				const decisionId = outcome.decisionId ?? capture.id;
				capture.id = decisionId;
				capture.retraction = { kind: "decision", decisionId, recordId: candidate.record.id };
			}
		} catch (error) {
			return failed(error, "Forget failed");
		}
		lastCandidates = [];
		if (purge) {
			dropPurgedCaptures(captures, candidate);
			// Pins taken before the session exists would still be written to it, one already forgotten included.
			const words = normalizeOperatorStatement(candidate.text);
			pending = pending.filter((data) => normalizeOperatorStatement(data.text ?? "") !== words);
		}
		const kept: Capture = purge ? { ...capture, text: candidate.id, retraction: { kind: "purged" } } : capture;
		keep(kept);
		const undoHint = buildForgetUndoHint(kept, headless);
		return {
			level: "success",
			text: undoHint ? `Forgot "${clip(capture.text)}" · ${undoHint}` : `Forgot "${clip(capture.text)}"`,
			chip: chip(capture, "forgot"),
		};
	};

	const forget = async (target: string, options?: { purge?: boolean }): Promise<OperatorMemoryReport> => {
		const store = deps.store;
		if (store === undefined || !store.enabled()) return unavailable("Not forgotten");
		syncSession();
		const trimmed = target.trim();
		if (trimmed.length === 0)
			return { level: "warning", text: "usage: /forget <text | #n | id> [--purge] | /forget undo [decisionId]" };
		const purge = options?.purge === true;

		const refMatch = /^#(\d+)$/u.exec(trimmed);
		if (refMatch !== null) {
			const number = Number.parseInt(refMatch[1] ?? "", 10);
			const chosen = number >= 1 ? lastCandidates[number - 1] : undefined;
			if (chosen === undefined) {
				return {
					level: "warning",
					text:
						lastCandidates.length === 0
							? "No candidate list is pending; name text or a record id to forget."
							: `Candidate #${number} is out of range (1..${lastCandidates.length}).`,
				};
			}
			return applyForgetCandidate(store, chosen, purge);
		}

		let allCandidates: ForgetCandidate[];
		try {
			allCandidates = collectForgetCandidates(store, notes());
		} catch (error) {
			return failed(error, "Forget failed");
		}
		const byId = allCandidates.find((candidate) => candidate.id === trimmed);
		if (byId !== undefined) return applyForgetCandidate(store, byId, purge);

		const resolution = resolveTextForgetCandidate(trimmed, allCandidates, store.cwd());
		if (resolution.status === "none") {
			return { level: "info", text: `Nothing remembered matches "${clip(trimmed)}"; nothing was forgotten.` };
		}
		if (resolution.status === "matched") return applyForgetCandidate(store, resolution.match.candidate, purge);
		const competing = resolution.candidates.map((item) => item.candidate);
		lastCandidates = competing;
		return ambiguousForgetReport(trimmed, competing, headless);
	};

	const undoDurableDecision = (
		store: OperatorMemoryStorePort,
		decisionId: string | undefined,
	): Promise<OperatorMemoryReport> => runUndoDurableDecision(store, decisionId, decisionBy(), captures);

	const find = (captureId?: string): Capture | undefined => {
		syncSession();
		return captureId === undefined
			? [...captures].reverse().find((capture) => !capture.undone)
			: captures.find((capture) => capture.id === captureId);
	};

	const undoLocalCapture = async (store: OperatorMemoryStorePort, capture: Capture): Promise<OperatorMemoryReport> => {
		if (capture.retraction?.kind === "decision") {
			return undoDurableDecision(store, capture.retraction.decisionId);
		}
		const refused = (why: string): OperatorMemoryReport => {
			dropCapture(captures, capture);
			return { level: "warning", text: `Undo unavailable: ${why}.` };
		};
		if (capture.retraction?.kind === "purged") return refused(`${capture.text} was purged`);
		try {
			if (capture.placement !== undefined) {
				const { placement } = capture;
				if (placement.scope !== "session" && !recordStands(store, placement.record))
					return refused(`${placement.record.id} was changed or removed since`);
				await unplace(store, placement, "operator undid remember");
			} else if (capture.retraction?.kind === "note") {
				appendPin(capture.retraction.note);
			} else if (capture.retraction?.kind === "bank") {
				const { entry } = capture.retraction;
				if (!store.restoreBankEntry(entry))
					return refused(`task bank entry ${entry.id} was replaced or cleared since, or the bank is full`);
			}
		} catch (error) {
			return { level: "error", text: `Undo failed: ${error instanceof Error ? error.message : String(error)}` };
		}
		capture.undone = true;
		const what = capture.placement !== undefined ? "No longer remembered" : "Remembered again";
		return { level: "info", text: `${what}: "${clip(capture.text)}"`, chip: chip(capture, "undone") };
	};

	const handle = (intent: OperatorMemoryIntent): Promise<OperatorMemoryReport> =>
		intent.action === "forget" ? forget(intent.text) : remember(intent);

	return {
		handleTyped(typed) {
			const intent = detectOperatorMemoryIntent(typed);
			if (intent === null || deps.store === undefined || !deps.store.enabled()) return null;
			return handle(intent).then((report) => {
				deps.emit(report);
				return { captureOnly: intent.captureOnly };
			});
		},
		async remember(text, options) {
			const intent = slashRememberIntent(text);
			return intent === null
				? { level: "warning", text: "usage: /remember [--for <duration>] <what to remember>" }
				: remember(intent, options);
		},
		forget,
		async undoForget(decisionId) {
			syncSession();
			const store = deps.store;
			if (store === undefined || !store.enabled()) return unavailable("Undo unavailable");
			if (decisionId !== undefined) {
				const local = captures.find((capture) => capture.id === decisionId && capture.retraction !== undefined);
				if (local !== undefined && !local.undone && local.retraction?.kind !== "decision") {
					return undoLocalCapture(store, local);
				}
				return undoDurableDecision(store, decisionId);
			}
			const latestForget = [...captures].reverse().find((capture) => !capture.undone && capture.retraction !== undefined);
			if (latestForget?.retraction !== undefined && latestForget.retraction.kind !== "decision") {
				return undoLocalCapture(store, latestForget);
			}
			const latestDecisionId =
				latestForget?.retraction?.kind === "decision" ? latestForget.retraction.decisionId : undefined;
			return undoDurableDecision(store, latestDecisionId);
		},
		async undo(captureId) {
			const store = deps.store;
			if (store === undefined || !store.enabled()) return unavailable("Undo unavailable");
			const capture = find(captureId);
			if (capture !== undefined) {
				if (capture.undone) {
					return { level: "info", text: "Nothing to undo: that capture was already undone." };
				}
				return undoLocalCapture(store, capture);
			}
			// Cross-restart undo: a named decision id (e.g. from the GUI chip) or bare undo reaches the journal.
			return undoDurableDecision(store, captureId);
		},
		async rescope(scope, captureId) {
			const capture = find(captureId);
			const store = deps.store;
			if (capture?.placement === undefined || capture.undone)
				return { level: "info", text: "Nothing to move: no remembered statement is pending." };
			if (store === undefined || !store.enabled()) return unavailable();
			if (scope === "session" && capture.expiresAt !== undefined)
				return {
					level: "warning",
					text: "Not moved: a record with --for expiry stays in project or global memory.",
				};
			capture.explicitScope = true;
			const from = capture.placement;
			if (from.scope === scope)
				return {
					level: "info",
					text: rememberedText(scope, headless, capture.forDuration),
					chip: chip(capture, "remembered"),
				};
			try {
				capture.placement = await movePlacement(
					store,
					from,
					capture.text,
					capture.kind,
					scope,
					`operator moved scope to ${scope}`,
					capture.expiresAt,
				);
			} catch (error) {
				return failed(error);
			}
			return {
				level: "success",
				text: rememberedText(scope, headless, capture.forDuration),
				chip: chip(capture, "remembered"),
			};
		},
		sessionNotes: notes,
		noteStandings(ids) {
			const standing = new Set(notes().map((note) => note.id));
			return new Map(
				ids.filter((id) => id.startsWith("note-")).map((id) => [id, standing.has(id) ? "eligible" : "deleted"] as const),
			);
		},
	};
}
