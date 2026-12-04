// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The process's Copilot conversations: the live registry and its eviction, spare sessions opened ahead, the
 * persisted records a later process resumes, the plan that matches a call to a conversation, and the exit and
 * runtime-gone cleanup.
 */

import { readSessionMeta } from "../../session.js";
import { onCopilotRuntimeGone } from "../client.js";
import {
	type CopilotConversationRecord,
	copilotConversationResumeAllowed,
	copilotSessionRecordsExist,
	peekCopilotConversationRecord,
	readCopilotConversationRecord,
	removeCopilotConversationRecord,
	removeCopilotSessionRecordsSync,
	sweepCopilotConversationRecords,
	writeCopilotConversationRecord,
} from "../session-fs.js";
import type { ContextTier, Conversation } from "./conversation.js";
import { openConversation, type openConversationHeld } from "./open.js";
import { type CoreMessage, hash, imagesOf, textOf, toolsSignature } from "./transcript.js";

const MAX_CONVERSATIONS_PER_KEY = 4;
const MAX_CONVERSATIONS = 16;

export const conversations: Conversation[] = [];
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
	void conversation.dispose(reason);
}

/** The conversation each PanCode session's record names, among those this process opened or resumed. */
export const persistedByKey = new Map<string, Conversation>();
let sweptRecords = false;

/**
 * An idle conversation becomes its PanCode session's resumable one (bt-10): a later process continues it with
 * resumeSession instead of replaying the transcript into a new session. Of the conversations open on a key the
 * longest transcript holds the record, so a short side call never displaces the main one. A record that cannot
 * be written leaves the next process to seed afresh, as before.
 */
export function persist(conversation: Conversation): void {
	const key = conversation.key;
	if (!copilotConversationResumeAllowed() || key === "default" || conversation.disposed) return;
	const holder = persistedByKey.get(key);
	if (holder && holder !== conversation && !holder.disposed && holder.synced.length > conversation.synced.length) return;
	try {
		writeCopilotConversationRecord({
			version: 1,
			key,
			sessionId: conversation.session.sessionId,
			systemHash: conversation.systemHash,
			toolsHash: conversation.toolsHash,
			model: conversation.model,
			...(conversation.reasoningEffort !== undefined ? { reasoningEffort: conversation.reasoningEffort } : {}),
			contextTier: conversation.contextTier,
			synced: conversation.synced,
			policies: [...conversation.policiesSent],
			updatedAt: Date.now(),
		});
	} catch {
		return;
	}
	if (holder && holder !== conversation) {
		holder.persisted = false;
		// A closed holder kept its records only for the record that no longer names it.
		if (holder.disposed) removeCopilotSessionRecordsSafely(holder.session.sessionId);
	}
	persistedByKey.set(key, conversation);
	conversation.persisted = true;
	if (!sweptRecords) {
		sweptRecords = true;
		sweepCopilotConversationRecords(new Set(conversations.map((open) => open.session.sessionId)));
	}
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
 * it holds, under the same system prompt, and only new user messages follow (as for in-process reuse). Model,
 * effort, tier and tools are passed afresh on resume. Anything else is stale: its record and session records go.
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

export type LeafForkSource =
	| { kind: "live"; conversation: Conversation; synced: string[] }
	| { kind: "stored"; record: CopilotConversationRecord; synced: string[] };

/**
 * Resolve an immutable settled-leaf parent source for a forked child session, read-only. Requires exact system,
 * tool-surface, model, effort and tier parity, zero host policies, and an exact settled leaf prefix before trailing
 * user messages. Never mutates or deletes the parent's record or files.
 */
export function leafForkSource(input: {
	key: string;
	systemHash: string;
	toolsHash: string;
	modelId: string;
	reasoningEffort: string | undefined;
	contextTier: ContextTier;
	core: ReadonlyArray<CoreMessage>;
	kept: ReadonlyArray<CoreMessage>;
	prints: ReadonlyArray<string>;
}): LeafForkSource | null {
	if (!copilotConversationResumeAllowed() || input.key === "default") return null;
	let parentId: string | null = null;
	let parentTurnId: string | null = null;
	try {
		const meta = readSessionMeta(input.key) as { parentSessionId?: unknown; parentTurnId?: unknown };
		if (typeof meta.parentSessionId === "string" && meta.parentSessionId.length > 0) parentId = meta.parentSessionId;
		if (typeof meta.parentTurnId === "string" && meta.parentTurnId.length > 0) parentTurnId = meta.parentTurnId;
	} catch {
		// Synthetic or not-yet-written session keys have no fork lineage on disk.
		return null;
	}
	if (!parentId || !parentTurnId || parentId === input.key) return null;
	const matchesLeaf = (synced: ReadonlyArray<string>): boolean => {
		if (synced.length === 0 || synced.length >= input.prints.length) return false;
		if (!synced.every((print, index) => input.prints[index] === print)) return false;
		const lastSeen = input.kept[synced.length - 1];
		if (!lastSeen) return false;
		const tailIndex = input.core.indexOf(lastSeen);
		if (tailIndex < 0) return false;
		return (
			input.kept.slice(synced.length).every((message) => message.role === "user") &&
			input.core.slice(tailIndex + 1).every((message) => message.role === "user")
		);
	};
	const live = conversations.find(
		(open) =>
			open.key === parentId &&
			!open.busy &&
			!open.disposed &&
			open.state === "idle" &&
			open.pendingToolCallIds.length === 0 &&
			open.activeStep === null &&
			!open.hasParkedHandlers &&
			open.systemHash === input.systemHash &&
			open.toolsHash === input.toolsHash &&
			open.model === input.modelId &&
			open.reasoningEffort === input.reasoningEffort &&
			open.contextTier === input.contextTier &&
			open.policiesSent.size === 0 &&
			matchesLeaf(open.synced),
	);
	if (live) return { kind: "live", conversation: live, synced: [...live.synced] };
	const record = peekCopilotConversationRecord(parentId);
	if (!record) return null;
	if (conversations.some((open) => open.session.sessionId === record.sessionId)) return null;
	const usable =
		record.systemHash === input.systemHash &&
		record.toolsHash === input.toolsHash &&
		record.model === input.modelId &&
		record.reasoningEffort === input.reasoningEffort &&
		(record.contextTier ?? "default") === input.contextTier &&
		record.policies.length === 0 &&
		matchesLeaf(record.synced) &&
		copilotSessionRecordsExist(record.sessionId);
	return usable ? { kind: "stored", record, synced: [...record.synced] } : null;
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
