// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Reads a session's transcript into what its listing row shows. The listing cache is stamped with a hash of this module
 * and of what it calls (listing-code.ts), so what decides a row belongs here. Keep core/defaults.ts out of its imports:
 * the settings schema behind it would end the cache with every new setting.
 */
import { existsSync } from "node:fs";
import { parseQueuedMembers } from "../../core/views/steering-format.js";
import {
	defaultSessionJsonlWarning,
	readSessionFileEntries,
	sessionHeaderIssue,
	UnreadableSessionError,
} from "../../engine/session.js";
import { collectSessionEntries } from "./compaction/session-entries.js";
import {
	isSessionHeader,
	type LabelEntry,
	OPERATOR_COMMAND_ENTRY,
	type SessionEntry,
	type SessionInfoEntry,
} from "./entries.js";
import type { ListingFacts } from "./listing-cache.js";
import { payloadText } from "./message-projection.js";
import { resumedSessionRoute } from "./resumed-route.js";

const PREVIEW_MAX_CHARS = 240;
/** Persisted flow labels; the same custom entry type `src/entry/flow-ledger.ts` writes. */
export const FLOW_RESTRICTION_ENTRY_TYPE = "pancode_flow_restrictions";
/** The custom entry `src/domains/memory/recording-marker.ts` writes when recording with memory off. */
export const MEMORY_OFF_ENTRY_TYPE = "pancode_memory_off";

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Pull the first non-empty piece of text out of a message payload. Structured
 * message payloads may contain a bare string, a text property, or pi-ai
 * content blocks.
 */
function rawMessageText(payload: unknown): string | null {
	const text = payloadText(payload);
	return text.trim().length > 0 ? text : null;
}

function extractMessageText(payload: unknown): string | null {
	const raw = rawMessageText(payload);
	if (raw === null) return null;
	const collapsed = collapseWhitespace(raw);
	return collapsed.length > 0 ? collapsed : null;
}

/**
 * Whether a user turn's payload is something the operator wrote. A
 * continuation nudge PanCode synthesized is not, and neither is a machine turn
 * (`origin`: a job's prompt or follow-up, a yolo continuation, a worker's result
 * the operator passed on), whose text an agent or PanCode wrote, unless it is flagged `operatorAuthored` (an
 * operator-created loop's own task).
 */
export function isOperatorTypedUserPayload(payload: unknown): boolean {
	if (!payload || typeof payload !== "object") return true;
	const p = payload as { synthetic?: unknown; origin?: unknown; operatorAuthored?: unknown };
	if (p.synthetic === true) return false;
	return typeof p.origin !== "string" || p.operatorAuthored === true;
}

/** What the person typed in a frame that also carries a worker's result they passed on; null for any other payload. */
function typedBesideResult(payload: unknown): string | null {
	const members = parseQueuedMembers((payload as { queuedMembers?: unknown } | null)?.queuedMembers);
	if (!members?.some((member) => member.origin !== undefined)) return null;
	return members.flatMap((member) => (member.origin === undefined ? [member.displayText] : [])).join("\n\n");
}

/** Who wrote the words a user row opens with; undefined for the person. A frame's first member speaks for a mixed one. */
export function userRowOrigin(payload: unknown): string | undefined {
	const row = payload as { origin?: unknown; queuedMembers?: unknown } | null | undefined;
	return typeof row?.origin === "string" ? row.origin : parseQueuedMembers(row?.queuedMembers)?.[0]?.origin;
}

/** The person's own words in a user turn, on one line; null when they wrote none of it. */
export function operatorTypedText(payload: unknown): string | null {
	if (!isOperatorTypedUserPayload(payload)) return null;
	const beside = typedBesideResult(payload);
	return beside === null ? operatorTextOfUserPayload(payload) : collapseWhitespace(beside);
}

/** A user-role message can also be peer mail, a scheduled job or a continuation nudge. */
export function isOperatorMessage(entry: SessionEntry): boolean {
	return entry.kind === "message" && entry.role === "user" && isOperatorTypedUserPayload(entry.payload);
}

/** Verbatim instructions, retaining line breaks and an explicitly empty operatorText. */
export function operatorMessageText(entry: SessionEntry): string | null {
	if (entry.kind !== "message" || !isOperatorMessage(entry)) return null;
	const typed = (entry.payload as { operatorText?: unknown } | null)?.operatorText;
	return typeof typed === "string" ? typed : (typedBesideResult(entry.payload) ?? rawMessageText(entry.payload));
}

/**
 * What the operator typed for a user turn, for the picker preview.
 *
 * The persisted text is the composed prompt: a `<system-reminder>` block and
 * any `[Skill request]` preamble ride ahead of the operator's words as visible
 * text the model receives. Reading that verbatim made every row of the
 * `/resume` picker read `<system-reminder> [Skills] 9 installed…`, so sessions
 * were indistinguishable and the type-to-filter matched them all (issue #188).
 * Entries whose composed text differs from the typed text carry it as
 * `operatorText`; others drop the leading scaffolding. Null when nothing
 * operator-authored remains, so the caller moves on to the next turn.
 */
export function operatorTextOfUserPayload(payload: unknown): string | null {
	// An expansion (prompt template, command, attached file) replaced the typed
	// input. The typed input is the title; the expansion starts with generated
	// scaffolding or holds a file's text. An empty one is a turn the operator
	// typed nothing for, never a reason to read the expansion as their words.
	if (payload && typeof payload === "object" && typeof (payload as { displayText?: unknown }).displayText === "string") {
		const typed = collapseWhitespace((payload as { displayText: string }).displayText);
		return typed.length > 0 ? typed : null;
	}
	if (
		payload &&
		typeof payload === "object" &&
		typeof (payload as { operatorText?: unknown }).operatorText === "string"
	) {
		const collapsed = collapseWhitespace((payload as { operatorText: string }).operatorText);
		return collapsed.length > 0 ? collapsed : null;
	}
	// Strip before collapsing: the preamble's line structure is what the
	// patterns anchor on.
	const text = rawMessageText(payload);
	if (text === null) return null;
	const stripped = collapseWhitespace(stripInjectedPreamble(text));
	return stripped.length > 0 ? stripped : null;
}

/** What the operator typed in one entry: a prompt, or a command that started workers (`/run`, `/oracle`, `/poll`). */
export function operatorAsk(entry: SessionEntry): string | null {
	if (entry.kind === "message" && entry.role === "user") return operatorTextOfUserPayload(entry.payload);
	return entry.kind === "custom" && entry.customType === OPERATOR_COMMAND_ENTRY ? extractMessageText(entry.data) : null;
}

const LEADING_SYSTEM_REMINDER = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/u;
const LEADING_SKILL_REQUEST =
	/^\s*\[Skill request\][\s\S]*?Only these pending skill names are allowed this turn\.[^\n]*\s*/u;

/**
 * Drop the composed scaffolding (leading `<system-reminder>` blocks and a
 * `[Skill request]` preamble) from a persisted user message, keeping the
 * operator's words and their line structure.
 */
export function stripInjectedPreamble(text: string): string {
	let current = text;
	for (;;) {
		const next = current.replace(LEADING_SYSTEM_REMINDER, "").replace(LEADING_SKILL_REQUEST, "");
		if (next === current) return current;
		current = next;
	}
}

export interface ScanResult {
	hasModelTurn: boolean;
	firstOperatorText: string | null;
	/** The first assistant text, the preview when no turn carries operator words. */
	firstAssistantMessage: string | null;
	messageCount: number;
	lastTimestamp: string | null;
	name: string | null;
	labels: Map<string, { label: string; timestamp: string }>;
	flowRestricted: boolean;
	memoryOff: boolean;
	/** The newest recorded `modelChange` route; null fields when the session never switched. */
	route: { connection: string | null; model: string | null };
}

function hasAssistantContent(payload: unknown): boolean {
	// rawMessageText already refuses whitespace-only text; collapsing every reply here was a quarter of a /resume listing.
	if (rawMessageText(payload) !== null) return true;
	if (!payload || typeof payload !== "object") return false;
	const content = (payload as { content?: unknown }).content;
	// Thinking alone is what a turn stopped before its answer leaves.
	return Array.isArray(content) && content.some((block) => block?.type === "toolCall" || block?.type === "thinking");
}

/** A worker's run counts: a session that only asked `/oracle` or `/council` holds an answer to come back to. */
export function entriesHaveModelTurn(entries: readonly SessionEntry[]): boolean {
	return entries.some(
		(entry) =>
			entry.kind === "workerRun" ||
			(entry.kind === "message" &&
				(entry.role === "tool_call" || (entry.role === "assistant" && hasAssistantContent(entry.payload)))),
	);
}

/** `clean` is false when a damaged line was skipped: the listing cache must not keep it, so the warning repeats. */
export function scanCurrentJsonl(currentPath: string, sessionId?: string): ScanResult & { clean: boolean } {
	if (!existsSync(currentPath)) return { ...scanEntries([]), clean: true };
	let clean = true;
	const fileEntries = readSessionFileEntries(currentPath, {
		onWarning: (warning) => {
			clean = false;
			defaultSessionJsonlWarning(warning);
		},
	});
	const headerIssue = sessionHeaderIssue(fileEntries, currentPath, sessionId);
	if (headerIssue !== null) {
		throw new UnreadableSessionError(currentPath, headerIssue.reason, headerIssue.message, sessionId);
	}
	const records = fileEntries.filter((entry) => !isSessionHeader(entry));
	return { ...scanEntries(collectSessionEntries(records, currentPath, sessionId)), clean };
}

export function scanEntries(entries: ReadonlyArray<SessionEntry>): ScanResult {
	const result: ScanResult = {
		hasModelTurn: false,
		firstOperatorText: null,
		firstAssistantMessage: null,
		messageCount: 0,
		lastTimestamp: null,
		name: null,
		labels: new Map(),
		flowRestricted: false,
		memoryOff: false,
		route: { connection: null, model: null },
	};
	result.route = resumedSessionRoute({ connection: null, model: null }, entries);
	result.hasModelTurn = entriesHaveModelTurn(entries);
	for (const parsed of entries) {
		if (parsed.kind === "custom" && parsed.customType === FLOW_RESTRICTION_ENTRY_TYPE) result.flowRestricted = true;
		if (parsed.kind === "custom" && parsed.customType === MEMORY_OFF_ENTRY_TYPE) result.memoryOff = true;
		if (result.lastTimestamp === null || parsed.timestamp > result.lastTimestamp) {
			result.lastTimestamp = parsed.timestamp;
		}
		if (parsed.kind === "message" && parsed.role === "user") {
			result.messageCount += 1;
		}
		result.firstOperatorText ??= operatorAsk(parsed);
		if (parsed.kind === "message" && parsed.role === "assistant" && result.firstAssistantMessage === null) {
			const text = extractMessageText(parsed.payload);
			if (text !== null) result.firstAssistantMessage = text;
		}
		if (parsed.kind === "sessionInfo") {
			const info = parsed as SessionInfoEntry;
			if (info.name !== undefined) {
				result.name = info.name.trim();
			}
			if (info.targetTurnId && info.label !== undefined) {
				const existing = result.labels.get(info.targetTurnId);
				if (!existing || existing.timestamp <= info.timestamp) {
					result.labels.set(info.targetTurnId, { label: info.label, timestamp: info.timestamp });
				}
			}
		}
		if (parsed.kind === "label") {
			const label = parsed as LabelEntry;
			const existing = result.labels.get(label.targetTurnId);
			if (!existing || existing.timestamp <= label.timestamp) {
				result.labels.set(label.targetTurnId, { label: label.label ?? "", timestamp: label.timestamp });
			}
		}
	}
	return result;
}

/** What a listing row takes from the ledger. */
export function listingFacts(scan: ScanResult): ListingFacts {
	const preview = scan.firstOperatorText ?? scan.firstAssistantMessage;
	return {
		hasModelTurn: scan.hasModelTurn,
		connection: scan.route.connection,
		model: scan.route.model,
		name: scan.name,
		labels: [...scan.labels.values()].map((entry) => entry.label.trim()).filter((label) => label.length > 0),
		preview: preview && preview.length > PREVIEW_MAX_CHARS ? `${preview.slice(0, PREVIEW_MAX_CHARS - 1)}…` : preview,
		messageCount: scan.messageCount,
		lastTimestamp: scan.lastTimestamp,
	};
}
