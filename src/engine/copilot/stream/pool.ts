// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The process's Copilot conversations: the live registry and its eviction, spare sessions opened ahead, the
 * persisted records a later process resumes, the plan that matches a call to a conversation, and the exit and
 * runtime-gone cleanup.
 */

import { lstatSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isNarrationSummary } from "../../../core/narration-summary.js";
import { isRecord } from "../../../core/type-guards.js";
import {
	isSessionJsonlHeader,
	readSessionFileEntriesRange,
	readSessionMeta,
	sessionCurrentPath,
} from "../../session.js";
import { onCopilotRuntimeGone, VERIFIED_COPILOT_SDK } from "../client.js";
import {
	type CopilotConversationRecord,
	copilotConversationResumeAllowed,
	copilotSessionRecordsExist,
	type LeafCloneExpectation,
	readCopilotConversationRecord,
	removeCopilotConversationRecord,
	removeCopilotSessionRecordsSync,
	sameFileStat,
	sweepCopilotConversationRecords,
	writeCopilotConversationRecord,
} from "../session-fs.js";
import type { ContextTier, Conversation } from "./conversation.js";
import { openConversation, type openConversationHeld } from "./open.js";
import {
	type CoreMessage,
	canonicalToolArgs,
	hash,
	imagesOf,
	leafDigest,
	nonEmpty,
	textOf,
	toolsSignature,
} from "./transcript.js";

const MAX_CONVERSATIONS_PER_KEY = 4;
const MAX_CONVERSATIONS = 16;

export const conversations: Conversation[] = [];
/** SDK session ids currently running `dispose()` (`abort`/`disconnect`), so leaf forks never read a closing log. */
const closingSessionIds = new Set<string>();
let exitCleanupInstalled = false;

/** A process that exits with conversations still open (headless run, a killed TUI) leaves no records behind. */
export function installExitCleanup(): void {
	if (exitCleanupInstalled) return;
	exitCleanupInstalled = true;
	process.once("exit", () => {
		for (const conversation of conversations) {
			if (conversation.persisted) continue;
			try {
				removeCopilotSessionRecordsSync(conversation.session.sessionId);
			} catch {
				// Exit-time cleanup is best effort; the directory is disposable cache.
			}
		}
	});
}

export function evictFor(key: string): void {
	const idle = (list: Conversation[]) =>
		list.filter((conversation) => !conversation.busy).sort((a, b) => a.lastUsed - b.lastUsed);
	const own = conversations.filter((conversation) => conversation.key === key);
	for (const victim of idle(own).slice(0, Math.max(0, own.length - MAX_CONVERSATIONS_PER_KEY + 1))) remove(victim);
	for (const victim of idle(conversations).slice(0, Math.max(0, conversations.length - MAX_CONVERSATIONS + 1)))
		remove(victim);
}

/** The configurations whose spare is opening, so overlapping side calls open one. */
const sparesOpening = new Set<string>();

/**
 * PV-2 pooled side session. A side call runs without a PanCode session (the `default` key) and almost never extends an
 * earlier conversation, so each one opened a Copilot session before it could send. Measured on the Copilot seat
 * (gpt-6-luna, 2026-11-21): the open took 270 ms on the runtime's first call and about 30 ms after it, against 0.9 to
 * 1.4 s from send to the first text. Once a side call holds a session it seeded, one empty spare of the same
 * configuration opens in the background; the next side call of that configuration finds it in `plan` as an idle
 * conversation with nothing synced and sends everything there. The spare is an ordinary conversation, so eviction,
 * a lost runtime and exit cleanup treat it like any other; opening one bills nothing.
 */
export function openSpare(base: Parameters<typeof openConversationHeld>[0], announce: () => Promise<boolean>): void {
	const systemHash = hash(base.systemPrompt);
	const toolsHash = toolsSignature(base.tools);
	const signature = [base.key, base.model.id, systemHash, toolsHash, base.reasoningEffort ?? "", base.contextTier].join(
		"\n",
	);
	if (sparesOpening.has(signature)) return;
	const ready = conversations.some(
		(open) =>
			open.key === base.key &&
			!open.busy &&
			!open.disposed &&
			open.state === "idle" &&
			open.synced.length === 0 &&
			open.systemHash === systemHash &&
			open.toolsHash === toolsHash &&
			open.model === base.model.id,
	);
	if (ready) return;
	sparesOpening.add(signature);
	void (async () => {
		try {
			// The step that asked for it records the spare's creation, so the provider dump still shows every session.
			if (!(await announce())) return;
			const spare = await openConversation(base, undefined);
			evictFor(base.key);
			conversations.push(spare);
		} catch {
			// A spare only saves the next side call its open; that call opens its own.
		} finally {
			sparesOpening.delete(signature);
		}
	})();
}

export function remove(conversation: Conversation, reason = "PanCode closed this Copilot conversation"): void {
	const index = conversations.indexOf(conversation);
	if (index >= 0) conversations.splice(index, 1);
	const sessionId = conversation.session.sessionId;
	closingSessionIds.add(sessionId);
	void conversation.dispose(reason).finally(() => closingSessionIds.delete(sessionId));
}

/** The conversation each PanCode session's record names, among those this process opened or resumed. */
export const persistedByKey = new Map<string, Conversation>();
/** Ref-counted source SDK ids pinned against cache sweeps while a leaf-fork open or provisional child is live. */
const pinnedSourceIds = new Map<string, number>();
let sweptRecords = false;

function pinSourceSession(sessionId: string): () => void {
	pinnedSourceIds.set(sessionId, (pinnedSourceIds.get(sessionId) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const next = (pinnedSourceIds.get(sessionId) ?? 1) - 1;
		if (next <= 0) pinnedSourceIds.delete(sessionId);
		else pinnedSourceIds.set(sessionId, next);
	};
}

export function sweepPersistedConversations(now?: number): void {
	const live = new Set(conversations.map((open) => open.session.sessionId));
	for (const id of pinnedSourceIds.keys()) live.add(id);
	sweepCopilotConversationRecords(live, now);
}

/**
 * An idle conversation becomes its PanCode session's resumable one (bt-10): a later process continues it with
 * resumeSession instead of replaying the transcript into a new session. Of the conversations open on a key the
 * longest transcript holds the record, so a short side call never displaces the main one. A record that cannot
 * be written leaves the next process to seed afresh, as before.
 */
export function persist(conversation: Conversation): boolean {
	const key = conversation.key;
	if (!copilotConversationResumeAllowed() || key === "default" || conversation.disposed) return false;
	const holder = persistedByKey.get(key);
	if (holder && holder !== conversation && !holder.disposed && holder.synced.length > conversation.synced.length)
		return false;
	try {
		const wrote = writeCopilotConversationRecord({
			version: 1,
			key,
			sessionId: conversation.session.sessionId,
			systemHash: conversation.systemHash,
			toolsHash: conversation.toolsHash,
			model: conversation.model,
			provider: conversation.provider,
			baseUrlHash: conversation.baseUrlHash,
			...(conversation.reasoningEffort !== undefined ? { reasoningEffort: conversation.reasoningEffort } : {}),
			contextTier: conversation.contextTier,
			accountScope: conversation.accountScope,
			...(conversation.systemBlocksHash !== undefined ? { systemBlocksHash: conversation.systemBlocksHash } : {}),
			...(conversation.sdkMetaDigest !== undefined ? { sdkMetaDigest: conversation.sdkMetaDigest } : {}),
			sdkVersion: VERIFIED_COPILOT_SDK,
			synced: conversation.synced,
			policies: [...conversation.policiesSent],
			updatedAt: Date.now(),
		});
		if (!wrote) return false;
	} catch {
		return false;
	}
	if (holder && holder !== conversation) {
		holder.persisted = false;
		// A closed holder kept its records only for the record that no longer names it.
		if (holder.disposed) removeCopilotSessionRecordsSafely(holder.session.sessionId);
	}
	persistedByKey.set(key, conversation);
	conversation.persisted = true;
	try {
		if (!sweptRecords) {
			sweptRecords = true;
			sweepPersistedConversations();
		}
	} finally {
		conversation.releaseSourcePin?.();
		conversation.releaseSourcePin = undefined;
	}
	return true;
}

/** Before anything is sent the record goes: a process that dies mid-turn leaves no record of a stale transcript. */
export function unpersist(conversation: Conversation): void {
	if (!conversation.persisted) return;
	conversation.persisted = false;
	if (persistedByKey.get(conversation.key) !== conversation) return;
	persistedByKey.delete(conversation.key);
	removeCopilotConversationRecord(conversation.key);
}

function removeCopilotSessionRecordsSafely(sessionId: string): void {
	try {
		removeCopilotSessionRecordsSync(sessionId);
	} catch {
		// The sweep removes what is left.
	}
}

/**
 * The conversation an earlier process left for this PanCode session, when the transcript still extends exactly what
 * it holds, under the same system prompt and Copilot SDK component, and only new user messages follow (as for
 * in-process reuse). Model, effort, tier and tools are passed afresh on resume. Anything else is stale: its record and session records go.
 * A record naming a session open in this process is left to that conversation.
 */
export function storedConversation(
	key: string,
	systemHash: string,
	core: ReadonlyArray<CoreMessage>,
	prints: ReadonlyArray<string>,
): CopilotConversationRecord | null {
	if (!copilotConversationResumeAllowed() || key === "default") return null;
	const record = readCopilotConversationRecord(key);
	if (!record) return null;
	if (conversations.some((open) => open.session.sessionId === record.sessionId)) return null;
	const usable =
		record.sdkVersion === VERIFIED_COPILOT_SDK &&
		record.systemHash === systemHash &&
		record.synced.length < prints.length &&
		record.synced.every((print, index) => prints[index] === print) &&
		core.slice(record.synced.length).every((message) => message.role === "user") &&
		copilotSessionRecordsExist(record.sessionId);
	if (usable) return record;
	forgetStored(record);
	return null;
}

export function forgetStored(record: CopilotConversationRecord): void {
	removeCopilotConversationRecord(record.key);
	const holder = persistedByKey.get(record.key);
	if (holder?.session.sessionId === record.sessionId) {
		holder.persisted = false;
		persistedByKey.delete(record.key);
	}
	removeCopilotSessionRecordsSafely(record.sessionId);
}

export interface LeafForkSource {
	readonly record: CopilotConversationRecord & { accountScope: string; systemBlocksHash: string; sdkMetaDigest: string };
	readonly expectation: LeafCloneExpectation;
}

export interface LeafForkPlan {
	readonly source: LeafForkSource | null;
	readonly releasePin: () => void;
}

const DISALLOWED_LEDGER_KINDS = new Set(
	"compactionSummary,branchSummary,contextEviction,contextRecall,bashExecution,skillActivation".split(","),
);
const TERMINAL_ROW_KEYS = new Set(
	"text,stopReason,terminalToolResult,toolCallId,toolName,via,continuityDeliveryId".split(","),
);
const readForkMeta = (id: string): Record<string, unknown> | null => {
	try {
		return readSessionMeta(id) as unknown as Record<string, unknown>;
	} catch {
		return null;
	}
};
const isTextBlocks = (c: unknown): c is ReadonlyArray<{ type: "text"; text: string }> =>
	Array.isArray(c) && c.every((b) => isRecord(b) && b.type === "text" && typeof b.text === "string");
const exactText = (c: unknown): string | null => (isTextBlocks(c) ? c.map((b) => b.text).join("\n") : null);
const deliveredToolText = (c: unknown): string | null => (isTextBlocks(c) ? textOf(c) : null);

function parseAssistant(
	content: unknown,
	stopReason: unknown,
	failure: unknown,
	dropped: unknown,
	thinkingField: unknown,
	seenIds: Set<string>,
) {
	if (failure !== undefined || (Array.isArray(dropped) && dropped.length > 0) || !Array.isArray(content)) return null;
	if (stopReason !== undefined && stopReason !== "stop" && stopReason !== "toolUse") return null;
	let text: string | null = null;
	let thinking: string | null = null;
	const calls: Array<readonly [string, string, string]> = [];
	for (const b of content) {
		if (!isRecord(b)) return null;
		if (b.type === "thinking") {
			if (thinking !== null || text !== null || calls.length || typeof b.thinking !== "string") return null;
			thinking = b.thinking.trim();
		} else if (b.type === "text") {
			if (text !== null || calls.length || isNarrationSummary(b) || typeof b.text !== "string") return null;
			text = b.text;
		} else if (b.type === "toolCall") {
			const id = nonEmpty(b.id);
			const name = nonEmpty(b.name);
			const args = canonicalToolArgs(b.arguments);
			if (!id || !name || args === null || seenIds.has(id)) return null;
			seenIds.add(id);
			calls.push([id, name, args]);
		} else return null;
	}
	const th = thinking ?? "";
	if (typeof thinkingField === "string" && thinkingField.trim() !== th) return null;
	return { digest: leafDigest(["a", text ?? "", th, calls]), calls };
}

function replayDigest(m: CoreMessage, seenIds: Set<string>): string | null {
	if (m.role === "user") {
		const text = typeof m.content === "string" ? m.content : exactText(m.content);
		return text ? leafDigest(["u", text]) : null;
	}
	if (m.role === "assistant") {
		const r = m as unknown as Record<string, unknown>;
		return (
			parseAssistant(m.content, m.stopReason, r.failure, r.copilotDroppedToolMarkers, undefined, seenIds)?.digest ?? null
		);
	}
	const text = deliveredToolText(m.content);
	if (text === null || !nonEmpty(m.toolCallId) || !nonEmpty(m.toolName)) return null;
	return leafDigest(["r", m.toolCallId, m.toolName, m.isError ? "e" : "o", text]);
}

function verifyParentLedgerBoundary(
	parentId: string,
	parentTurnId: string,
	model: Model<Api>,
	corePrefix: ReadonlyArray<CoreMessage>,
) {
	let path: string;
	let stat: ReturnType<typeof lstatSync>;
	let raw: unknown[];
	let malformed = false;
	try {
		path = sessionCurrentPath(parentId);
		stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
		raw = readSessionFileEntriesRange(path, 0, 0, { retainBytes: false, onWarning: () => (malformed = true) }).entries;
	} catch {
		return null;
	}
	if (malformed || !isSessionJsonlHeader(raw[0]) || raw[0].id !== parentId) return null;
	const entries: string[] = [];
	const seenIds = new Set<string>();
	const unstarted: Array<readonly [string, string, string]> = [];
	const pending = new Map<string, string>();
	let prevMsgId: string | null = null;
	let endedOk = false;
	let lastTr: { id: string; name: string } | null = null;
	for (const e of raw.slice(1)) {
		if (!isRecord(e)) return null;
		const kind = typeof e.kind === "string" ? e.kind : "";
		if (DISALLOWED_LEDGER_KINDS.has(kind)) return null;
		if (kind === "custom") {
			if (e.customType === "handoffSeed" || e.customType === "hostInsert") return null;
			if (e.customType === "pancode.host-insert") {
				const d = isRecord(e.data) ? e.data : null;
				const els = d && Array.isArray(d.elements) ? d.elements : null;
				if (unstarted.length || pending.size || !d || d.retract !== undefined || !els?.length) return null;
				if (!isRecord(d.place) || d.place.after !== prevMsgId) return null;
				for (const el of els) {
					if (!isRecord(el) || el.role !== "user" || typeof el.content !== "string" || !el.content.length) return null;
					entries.push(leafDigest(["u", el.content]));
				}
				endedOk = false;
				lastTr = null;
			}
			continue;
		}
		if (kind !== "message") continue;
		const id = nonEmpty(e.turnId);
		const p = isRecord(e.payload) ? e.payload : null;
		if (!id || e.parentTurnId !== prevMsgId || !p) return null;
		prevMsgId = id;
		if (e.role === "user") {
			const text = p.content !== undefined ? exactText(p.content) : typeof p.text === "string" ? p.text : null;
			if (unstarted.length || pending.size || !text) return null;
			entries.push(leafDigest(["u", text]));
			endedOk = false;
			lastTr = null;
		} else if (e.role === "assistant") {
			if (unstarted.length || pending.size) return null;
			if (p.terminalToolResult === true) {
				if (!lastTr || p.text !== "" || p.stopReason !== "stop" || p.toolCallId !== lastTr.id || p.toolName !== lastTr.name)
					return null;
				if (!Object.keys(p).every((k) => TERMINAL_ROW_KEYS.has(k))) return null;
				endedOk = true;
				lastTr = null;
				continue;
			}
			lastTr = null;
			if (p.api !== undefined && p.api !== "copilot-sdk") return null;
			if ((p.provider !== undefined && p.provider !== model.provider) || (p.model !== undefined && p.model !== model.id))
				return null;
			const a = parseAssistant(p.content, p.stopReason, p.failure, p.copilotDroppedToolMarkers, p.thinking, seenIds);
			if (!a) return null;
			unstarted.push(...a.calls);
			endedOk = a.calls.length === 0 && (p.stopReason === undefined || p.stopReason === "stop");
			entries.push(a.digest);
		} else if (e.role === "tool_call") {
			const next = unstarted.shift();
			if (!next || next[0] !== p.toolCallId || next[1] !== p.name || next[2] !== canonicalToolArgs(p.args)) return null;
			pending.set(next[0], next[1]);
			endedOk = false;
			lastTr = null;
		} else if (e.role === "tool_result") {
			const callId = nonEmpty(p.toolCallId);
			const expectedName = callId ? pending.get(callId) : undefined;
			const text = isRecord(p.result) ? deliveredToolText(p.result.content) : null;
			if (p.protocolRetry === true || !callId || !expectedName || p.toolName !== expectedName || text === null)
				return null;
			pending.delete(callId);
			entries.push(leafDigest(["r", callId, expectedName, p.isError === true ? "e" : "o", text]));
			endedOk = false;
			lastTr = { id: callId, name: expectedName };
		} else return null;
	}
	if (prevMsgId !== parentTurnId || unstarted.length || pending.size || !endedOk || corePrefix.length !== entries.length)
		return null;
	const replaySeen = new Set<string>();
	if (!corePrefix.every((m, i) => replayDigest(m, replaySeen) === entries[i])) return null;
	return { path, stat, entries };
}

/** Resolve a closed, immutable, boundary-bound stored parent snapshot for a settled leaf fork, read-only. */
export function leafForkSource(input: {
	key: string;
	model: Model<Api>;
	reasoningEffort: string | undefined;
	contextTier: ContextTier;
	systemHash: string;
	systemBlocksHash: string | null;
	toolsHash: string;
	allowClone: boolean;
	core: ReadonlyArray<CoreMessage>;
	kept: ReadonlyArray<CoreMessage>;
	prints: ReadonlyArray<string>;
}): LeafForkPlan | null {
	const {
		key,
		model,
		reasoningEffort,
		contextTier,
		systemHash,
		systemBlocksHash,
		toolsHash,
		allowClone,
		core,
		kept,
		prints,
	} = input;
	if (!copilotConversationResumeAllowed() || key === "default" || model.api !== "copilot-sdk") return null;
	const childMeta = readForkMeta(key);
	const parentId = nonEmpty(childMeta?.parentSessionId);
	const record = parentId && parentId !== key ? readCopilotConversationRecord(parentId, false) : null;
	if (!parentId || !record) return null;
	const fallback = (): LeafForkPlan => ({ source: null, releasePin: pinSourceSession(record.sessionId) });
	const parentTurnId = nonEmpty(childMeta?.parentTurnId);
	const parentMeta = readForkMeta(parentId);
	const endedAt = nonEmpty(parentMeta?.endedAt);
	const pinnedLeaf = nonEmpty(parentMeta?.pinnedLeafTurnId);
	if (
		!allowClone ||
		systemBlocksHash === null ||
		!parentTurnId ||
		!endedAt ||
		(pinnedLeaf && pinnedLeaf !== parentTurnId)
	)
		return fallback();
	const openOrClosing = (id: string) =>
		conversations.some((o) => o.session.sessionId === id) || closingSessionIds.has(id);
	const accountScope = nonEmpty(record.accountScope);
	const sdkMetaDigest = nonEmpty(record.sdkMetaDigest);
	if (openOrClosing(record.sessionId) || !accountScope || !sdkMetaDigest) return fallback();
	if (record.sdkVersion !== VERIFIED_COPILOT_SDK) return fallback();
	if (record.systemBlocksHash !== systemBlocksHash || record.policies.length !== 0) return fallback();
	if (record.systemHash !== systemHash || record.toolsHash !== toolsHash || record.model !== model.id) return fallback();
	if (record.provider !== model.provider || record.baseUrlHash !== hash(model.baseUrl ?? "")) return fallback();
	if (record.reasoningEffort !== reasoningEffort || record.contextTier !== contextTier) return fallback();
	const len = record.synced.length;
	const lastSeen = kept[len - 1];
	const tailIndex = lastSeen ? core.indexOf(lastSeen) : -1;
	const leafSyncedOk =
		(record.synced[len - 1] === "a:" && lastSeen?.role === "assistant") ||
		(record.synced[len - 1]?.startsWith("r:") === true && lastSeen?.role === "toolResult");
	if (len === 0 || len >= prints.length || !leafSyncedOk || tailIndex < 0) return fallback();
	if (!record.synced.every((print, i) => prints[i] === print)) return fallback();
	if (!kept.slice(len).every((m) => m.role === "user") || !core.slice(tailIndex + 1).every((m) => m.role === "user"))
		return fallback();
	if (!copilotSessionRecordsExist(record.sessionId)) return fallback();
	let ledger: ReturnType<typeof verifyParentLedgerBoundary>;
	try {
		ledger = verifyParentLedgerBoundary(parentId, parentTurnId, model, core.slice(0, tailIndex + 1));
	} catch {
		return fallback();
	}
	if (!ledger) return fallback();
	const stillImmutable = (): boolean => {
		if (openOrClosing(record.sessionId)) return false;
		const m = readForkMeta(parentId);
		const r = readCopilotConversationRecord(parentId, false);
		if (m?.endedAt !== endedAt || nonEmpty(m?.pinnedLeafTurnId) !== pinnedLeaf) return false;
		if (r?.sessionId !== record.sessionId || r.updatedAt !== record.updatedAt) return false;
		if (r.sdkMetaDigest !== sdkMetaDigest || r.synced.length !== len) return false;
		try {
			return sameFileStat(ledger.stat, lstatSync(ledger.path, { throwIfNoEntry: false }) ?? null);
		} catch {
			return false;
		}
	};
	return {
		source: {
			record: { ...record, accountScope, systemBlocksHash, sdkMetaDigest },
			expectation: {
				entries: ledger.entries,
				sdkMetaDigest,
				systemHash,
				systemBlocksHash,
				model: model.id,
				reasoningEffort,
				contextTier,
				stillImmutable,
			},
		},
		releasePin: pinSourceSession(record.sessionId),
	};
}

interface Plan {
	conversation: Conversation | null;
}

/**
 * `framed` says host framing follows the last message with transcript identity. An idle session that has
 * seen every such message continues with that framing as its delta: an in-run continuation that only adds a
 * reminder must not reseed the whole transcript (FX-5).
 */
export function plan(
	key: string,
	systemHash: string,
	core: ReadonlyArray<CoreMessage>,
	prints: ReadonlyArray<string>,
	framed: boolean,
): Plan {
	let best: Conversation | null = null;
	for (const conversation of conversations) {
		if (conversation.key !== key || conversation.busy || conversation.disposed) continue;
		if (conversation.provisional !== undefined && conversation.state === "idle") continue;
		if (conversation.systemHash !== systemHash) continue;
		const caughtUp = conversation.synced.length === prints.length && framed && conversation.state === "idle";
		if (conversation.synced.length >= prints.length && !caughtUp) continue;
		if (!conversation.synced.every((print, index) => prints[index] === print)) continue;
		if (!best || conversation.synced.length > best.synced.length) best = conversation;
	}
	if (!best) return { conversation: null };
	const fresh = core.slice(best.synced.length);
	const first = fresh[0];
	const valid =
		best.state === "awaiting-tools"
			? first?.role === "toolResult" && fresh.every((message) => message.role !== "assistant")
			: fresh.every((message) => message.role === "user");
	return { conversation: valid ? best : null };
}

export interface HostSummaryAdmissionInput {
	key: string;
	modelId: string;
	reasoningEffort: string | undefined;
	contextTier: ContextTier;
	systemHash: string;
	toolsHash: string;
	policyIds: ReadonlyArray<string>;
	core: ReadonlyArray<CoreMessage>;
	kept: ReadonlyArray<CoreMessage>;
	prints: ReadonlyArray<string>;
	/** True at send time (expects strictly one trailing host summary user message); false when preparing the prefix. */
	expectTail: boolean;
}

/**
 * Find the idle live Copilot conversation that strictly matches a host-owned compaction summary request.
 * Checks transcript prefix, model/effort/tier/tools parity, zero unseen host policies, and (at send time)
 * that the fresh slice is strictly the single text-only host summary user message after an assistant turn.
 */
export function admitHostSummaryConversation(input: HostSummaryAdmissionInput): Conversation | null {
	if (input.key.length === 0 || input.key === "default") return null;
	const expectedSynced = input.expectTail ? input.prints.length - 1 : input.prints.length;
	if (expectedSynced <= 0) return null;
	const lastSynced = input.kept[expectedSynced - 1];
	if (lastSynced?.role !== "assistant") return null;
	const lastSyncedIndex = input.core.indexOf(lastSynced);
	if (lastSyncedIndex < 0) return null;
	const fresh = input.core.slice(lastSyncedIndex + 1);
	if (input.expectTail) {
		if (fresh.length !== 1) return null;
		const summary = fresh[0];
		if (summary?.role !== "user") return null;
		if (imagesOf(summary.content).length > 0 || textOf(summary.content).trim().length === 0) return null;
	} else if (fresh.length !== 0) {
		return null;
	}
	return (
		conversations.find(
			(open) =>
				open.key === input.key &&
				!open.busy &&
				!open.disposed &&
				open.provisional === undefined &&
				open.state === "idle" &&
				open.pendingToolCallIds.length === 0 &&
				open.model === input.modelId &&
				open.reasoningEffort === input.reasoningEffort &&
				open.contextTier === input.contextTier &&
				open.systemHash === input.systemHash &&
				open.toolsHash === input.toolsHash &&
				open.synced.length === expectedSynced &&
				open.synced.every((print, index) => input.prints[index] === print) &&
				input.policyIds.every((id) => open.policiesSent.has(id)),
		) ?? null
	);
}

let runtimeGoneHandlerInstalled = false;

/** A lost runtime takes its sessions with it: settle and drop every conversation on that client. */
export function installRuntimeGoneHandler(): void {
	if (runtimeGoneHandlerInstalled) return;
	runtimeGoneHandlerInstalled = true;
	onCopilotRuntimeGone((client, reason) => {
		for (const conversation of [...conversations]) if (conversation.client === client) remove(conversation, reason);
	});
}
