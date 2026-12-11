// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The session filesystem the Copilot runtime sees, under the SDK's `sessionFs` contract.
 *
 * The SDK's `mode: "empty"` requires an explicit persistence location: `baseDirectory` or `sessionFs`.
 * `baseDirectory` would set `COPILOT_HOME` for the runtime, which is also where the official
 * `copilot login` keeps its sign-in, so it would hide the very login PanCode is meant to use.
 *
 * With `sessionFs`, the runtime routes every session file operation through this provider: its own records
 * under `sessionStatePath`, and the workspace namespace rooted at `initialCwd` (the runtime stats the
 * session's working directory there while creating a session). Paths keep their real absolute form; the
 * provider decides by where they point:
 *
 * - Session state: `sessionStatePath` is `<cache>/copilot-sdk/state`, which nothing on disk uses. A path
 *   under it lands in this session's own directory, `<cache>/copilot-sdk/sessions/<session id>/`, per OS
 *   user, removed when PanCode closes the conversation. Containment is physical, not only lexical: the cache
 *   root is resolved once with realpath, every directory below it must be a real directory (a symlinked
 *   component is refused, missing ones are created one level at a time), and the final entry is never a
 *   symlink, so no state read, write, rename or cleanup follows a link out of the session directory.
 * - Everything else is the user's real filesystem, served read-only. Copilot's built-in tools are disabled
 *   and every change to the workspace goes through PanCode's own tools and permission policy, so a write,
 *   mkdir, rename or rm there is refused.
 *
 * Identity anchoring: the cache root's realpath and its device/inode are fixed at first use, and each session
 * directory's device/inode when it is first created or found. Both are re-verified immediately before every
 * mutation and every cleanup, so a root or session directory that was swapped out (for a link or another
 * directory) is refused rather than written into or deleted.
 *
 * Known limit: a window remains between that re-verification and the syscall that follows it, and the
 * syscall traverses pathnames again. Closing it needs descriptor-relative directory operations (openat,
 * unlinkat, mkdirat), which Node does not expose. Exploiting it requires an attacker who can already write
 * inside this OS user's own cache directory and race each operation; O_NOFOLLOW still guards the final entry.
 */

import {
	closeSync,
	constants,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	type Stats,
	unlinkSync,
	writeSync,
} from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { join, relative, resolve as resolvePath, sep } from "node:path";
import type { SessionFsConfig, SessionFsProvider } from "@microsoft/copilot-sdk";
import { sha256Hex } from "../../core/hash.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeCacheDir } from "../../core/xdg.js";
import { narrationOf } from "./stream/reply-text.js";
import { canonicalToolArgs, foldDigest, hash, leafDigest, nonEmpty, systemBlocksDigest } from "./stream/transcript.js";

/** Directories below the trusted cache root that lead to every session directory. */
const SESSIONS_PATH = ["copilot-sdk", "sessions"] as const;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/u;
/** O_NOFOLLOW where the platform has it; elsewhere the lstat check before the open is the guard. */
const NO_FOLLOW = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/** Where each session's state appears in the runtime's namespace; mapped per session, never written as is. */
function sessionStateBase(): string {
	return join(pancodeCacheDir(), "copilot-sdk", "state");
}

export function copilotSessionFsConfig(cwd = process.cwd()): SessionFsConfig {
	return {
		initialCwd: resolvePath(cwd),
		sessionStatePath: sessionStateBase(),
		conventions: process.platform === "win32" ? "windows" : "posix",
	};
}

function validSessionId(sessionId: string): string {
	if (!SESSION_ID_RE.test(sessionId)) throw new Error(`invalid Copilot session id: ${sessionId}`);
	return sessionId;
}

class SessionFsEscape extends Error {
	constructor(path: string, why: string) {
		super(`Copilot session state refused at ${path}: ${why}`);
		this.name = "SessionFsEscape";
	}
}

function isRealDirectory<T extends { isSymbolicLink(): boolean; isDirectory(): boolean }>(
	info: T | null | undefined,
): info is T {
	return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

function lstatOrNull(path: string) {
	return lstat(path).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
		throw error;
	});
}

async function writeFileNoFollow(path: string, content: string, flags: number, mode?: number): Promise<void> {
	const handle = await open(path, flags | NO_FOLLOW, mode);
	try {
		await handle.writeFile(content, "utf8");
	} finally {
		await handle.close();
	}
}

/**
 * Walk `parts` below `root`, each a real directory. With `create`, a missing level is made (one level, not
 * recursive, so mkdir never walks through a link someone planted). Returns null for a missing level when not
 * creating. A symlink or a non-directory anywhere on the way is refused.
 */
async function walkDirectories(
	root: string,
	parts: readonly string[],
	create: boolean,
	beforeCreate?: () => Promise<void>,
): Promise<string | null> {
	let current = root;
	for (const part of parts) {
		const next = join(current, part);
		let info = await lstatOrNull(next);
		if (info === null) {
			if (!create) return null;
			// Inside a session directory every implicit mkdir first re-verifies that directory's identity.
			await beforeCreate?.();
			await mkdir(next).catch((error: unknown) => {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			});
			info = await lstat(next);
		}
		if (info.isSymbolicLink()) throw new SessionFsEscape(next, "a symlinked directory is not followed");
		if (!info.isDirectory()) throw new SessionFsEscape(next, "not a directory");
		current = next;
	}
	return current;
}

interface Identity {
	dev: number;
	ino: number;
}

function sameIdentity(info: { dev: number; ino: number }, identity: Identity): boolean {
	return info.dev === identity.dev && info.ino === identity.ino;
}

/** The cache root fixed at first use, keyed by the configured cache directory. */
const rootAnchors = new Map<string, { path: string; identity: Identity }>();
/** Each session directory's identity from when it was first created or found, keyed by its physical path. */
const sessionIdentities = new Map<string, Identity>();
/** Session directories PanCode removed; a provider never recreates one. */
const closedSessions = new Set<string>();

/**
 * The cache root as it really was on disk at first use. Later calls reuse that path and refuse to go on when
 * the directory at it is no longer the same one (a swapped or replaced root).
 */
async function trustedRoot(): Promise<string> {
	const configured = pancodeCacheDir();
	const anchor = rootAnchors.get(configured);
	if (!anchor) {
		const path = await realpath(configured);
		const info = await lstat(path);
		rootAnchors.set(configured, { path, identity: { dev: info.dev, ino: info.ino } });
		return path;
	}
	const info = await lstat(anchor.path).catch(() => null);
	if (!isRealDirectory(info) || !sameIdentity(info, anchor.identity))
		throw new SessionFsEscape(anchor.path, "the cache root is no longer the directory first resolved");
	return anchor.path;
}

function trustedRootSync(): string | null {
	const configured = pancodeCacheDir();
	const anchor = rootAnchors.get(configured);
	if (!anchor) return realpathSync(configured);
	const info = lstatSync(anchor.path, { throwIfNoEntry: false });
	if (!isRealDirectory(info) || !sameIdentity(info, anchor.identity)) return null;
	return anchor.path;
}

/** Record a session directory's identity the first time it is resolved. */
async function anchorSession(path: string): Promise<void> {
	if (sessionIdentities.has(path)) return;
	const info = await lstat(path);
	sessionIdentities.set(path, { dev: info.dev, ino: info.ino });
}

/**
 * Immediately before a mutation: the root is still the anchored one and the session directory, reached by its
 * full path, is still the real directory first resolved. An ancestor swapped for a link or another directory
 * changes what this path reaches, so it fails here.
 */
async function verifySession(root: string, sessionPath: string): Promise<void> {
	if ((await trustedRoot()) !== root) throw new SessionFsEscape(root, "the cache root moved");
	const identity = sessionIdentities.get(sessionPath);
	const info = await lstat(sessionPath).catch(() => null);
	if (!identity || !isRealDirectory(info) || !sameIdentity(info, identity))
		throw new SessionFsEscape(sessionPath, "the session directory is no longer the one first resolved");
}

function sessionParts(sessionId: string): string[] {
	return [...SESSIONS_PATH, validSessionId(sessionId)];
}

/**
 * Remove one session directory without following a link out: a symlinked step on the way means the
 * directory was never PanCode's, so only the link itself is removed. `rm` does not follow links inside the tree.
 */
export async function removeCopilotSessionRecords(sessionId: string): Promise<void> {
	const root = await trustedRoot().catch(() => null);
	if (root === null) return;
	const id = validSessionId(sessionId);
	const parent = await walkDirectories(root, SESSIONS_PATH, false).catch(() => null);
	if (parent === null) return;
	const target = join(parent, id);
	const info = await lstat(target).catch(() => null);
	if (info === null) return;
	if (!isRealDirectory(info)) {
		await unlink(target);
		return;
	}
	// A directory PanCode resolved before must still be that directory; one it never resolved is removed as found.
	const identity = sessionIdentities.get(target);
	if (identity && !sameIdentity(info, identity))
		throw new SessionFsEscape(target, "the session directory is no longer the one first resolved");
	if (identity) await verifySession(root, target);
	await rm(target, { recursive: true, force: true });
	sessionIdentities.delete(target);
	closedSessions.add(target);
	keepaliveRecords.delete(sessionId);
}

const keepaliveRecords = new Set<string>();
let keepaliveExitInstalled = false;

export interface LeafCloneExpectation {
	readonly entries: ReadonlyArray<string>;
	readonly sdkMetaDigest: string;
	readonly systemHash: string;
	readonly systemBlocksHash: string;
	readonly model: string;
	readonly reasoningEffort: string | undefined;
	readonly contextTier: "default" | "long_context";
	readonly stillImmutable?: () => boolean;
}

const LEAF_META = new Set(
	"session.usage_checkpoint,session.usage_info,session.usage_record,session.quota_observation,session.title_changed,assistant.usage".split(
		",",
	),
);

export function sameFileStat(a: Stats, b: Stats | null): boolean {
	return Boolean(
		b &&
			!b.isSymbolicLink() &&
			b.isFile() &&
			b.dev === a.dev &&
			b.ino === a.ino &&
			b.size === a.size &&
			b.mtimeMs === a.mtimeMs,
	);
}

/**
 * Clone a session's persisted `events.jsonl` into a new session directory with `session.start.data.sessionId`
 * rewritten. Keepalive mode (`leaf === undefined`) cuts before the last `assistant.turn_start`; leaf-fork mode
 * validates committed contents, canonical assistant `messageId`, and snapshot immutability before writing.
 */
export async function cloneCopilotSessionEventsForKeepalive(
	sourceSessionId: string,
	targetSessionId: string,
	leaf?: LeafCloneExpectation,
): Promise<{ ok: true } | { ok: false; reason: string }> {
	let root: string;
	let raw: string;
	let sourceDir: string | null;
	let eventsPath: string;
	let statBefore: Stats;
	try {
		root = await trustedRoot();
		sourceDir = await walkDirectories(root, sessionParts(sourceSessionId), false);
		if (sourceDir === null) return { ok: false, reason: "source session directory is absent" };
		if (leaf) await anchorSession(sourceDir);
		await verifySession(root, sourceDir);
		eventsPath = join(sourceDir, "events.jsonl");
		const info = await lstat(eventsPath).catch(() => null);
		if (!info || info.isSymbolicLink() || !info.isFile()) return { ok: false, reason: "events.jsonl is absent" };
		statBefore = info;
		const handle = await open(eventsPath, constants.O_RDONLY | NO_FOLLOW);
		try {
			raw = await handle.readFile("utf8");
		} finally {
			await handle.close();
		}
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	const events: Array<Record<string, unknown>> = [];
	let cut = -1;
	for (const rawLine of raw.split("\n")) {
		const line = rawLine.trim();
		if (line.length === 0) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return { ok: false, reason: "events.jsonl contains invalid JSON" };
		}
		if (!isRecord(parsed)) return { ok: false, reason: "events.jsonl line is not a JSON object" };
		if (typeof parsed.type !== "string" || parsed.type.length === 0)
			return { ok: false, reason: "events.jsonl entry is missing a string type" };
		if (parsed.type === "assistant.turn_start") cut = events.length;
		events.push(parsed);
	}
	if (events.length === 0) return { ok: false, reason: "events.jsonl is empty" };
	const first = events[0];
	if (first?.type !== "session.start" || !isRecord(first.data) || first.data.sessionId !== sourceSessionId) {
		return { ok: false, reason: "events.jsonl does not start with a matching session.start record" };
	}
	let prefix: Array<Record<string, unknown>>;
	if (!leaf) {
		if (cut <= 0) return { ok: false, reason: "events.jsonl has no assistant.turn_start boundary" };
		prefix = events.slice(0, cut);
		if (!prefix.some((e) => e.type === "user.message" || e.type === "tool.execution_complete"))
			return { ok: false, reason: "cloned prefix has no user.message or tool.execution_complete" };
	} else {
		const selected = selectLeafPrefix(events, sourceSessionId, leaf);
		if (!selected.ok) return selected;
		prefix = selected.prefix;
	}
	prefix = prefix.map((ev, idx) =>
		idx === 0 || (leaf && ev.type === "external_tool.requested")
			? { ...ev, data: { ...(ev.data as Record<string, unknown>), sessionId: targetSessionId } }
			: ev,
	);
	const payload = `${prefix.map((event) => JSON.stringify(event)).join("\n")}\n`;
	const unchanged = async () =>
		!leaf ||
		((!leaf.stillImmutable || leaf.stillImmutable()) &&
			sameFileStat(statBefore, await lstat(eventsPath).catch(() => null)));
	let created = false;
	try {
		const targetDir = join(sourceDir, "..", validSessionId(targetSessionId));
		await verifySession(root, sourceDir);
		if (!(await unchanged())) return { ok: false, reason: "parent snapshot changed during clone read" };
		mkdirSync(targetDir, { mode: 0o700 });
		created = true;
		if (!leaf) keepaliveRecords.add(targetSessionId);
		if (!leaf && !keepaliveExitInstalled) {
			keepaliveExitInstalled = true;
			process.once("exit", () => {
				for (const id of keepaliveRecords) {
					try {
						removeCopilotSessionRecordsSync(id);
					} catch {
						// The orphan sweep covers records that cannot be removed at exit.
					}
				}
			});
		}
		await anchorSession(targetDir);
		await verifySession(root, targetDir);
		await writeFileNoFollow(
			join(targetDir, "events.jsonl"),
			payload,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
			0o600,
		);
		if (!(await unchanged())) throw new Error("parent snapshot changed during clone write");
	} catch (error) {
		if (created) await removeCopilotSessionRecords(targetSessionId).catch(() => {});
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	return { ok: true };
}

const ISO_DT =
	/^<current_datetime>\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)<\/current_datetime>\n\n/u;
const BAD_ASST = ["chunkIndex", "chunkCount", "serverTools", "encryptedContent", "reasoningWireField"];
const BAD_RES = ["binaryResultsForLlm", "contents", "citableSources"];
const BAD_RES_KEYS = ["uiResource", "mcpMeta", "structuredContent"];
const fail = (reason: string) => ({ ok: false as const, reason });
const nonEmptyArr = (v: unknown): boolean => Array.isArray(v) && v.length > 0;
function routeOk(d: Record<string, unknown>, e: LeafCloneExpectation): boolean {
	if (d.selectedModel !== undefined && d.selectedModel !== e.model) return false;
	if (d.reasoningEffort !== undefined && d.reasoningEffort !== e.reasoningEffort) return false;
	if (d.contextTier !== undefined && (d.contextTier ?? "default") !== e.contextTier) return false;
	return d.providerId === undefined || d.providerId === "copilot";
}

function validReasoningBlocks(rb: unknown, rText: string, opaque: unknown): boolean {
	if (!isRecord(rb) || rb.provider !== "anthropic-messages" || !nonEmptyArr(rb.blocks)) return false;
	if (!Object.keys(rb).every((k) => k === "provider" || k === "blocks") || narrationOf(rb).length > 0) return false;
	const bs = rb.blocks as unknown[];
	for (const b of bs) {
		if (!isRecord(b) || b.type !== "thinking" || typeof b.thinking !== "string") return false;
		if (b.signature !== undefined && typeof b.signature !== "string") return false;
		if (!Object.keys(b).every((k) => k === "type" || k === "thinking" || k === "signature")) return false;
	}
	if (
		bs
			.map((b) => (b as { thinking: string }).thinking)
			.join("\n")
			.trim() !== rText.trim()
	)
		return false;
	return opaque === undefined || (bs.length === 1 && (bs[0] as { signature?: unknown }).signature === opaque);
}

/** The 2.0.8 event types whose data still marks a sub-agent's event with `parentToolCallId` (session-events.d.ts). */
const PARENT_MARKED = new Set([
	"assistant.turn_start",
	"assistant.turn_end",
	"model.call_failure",
	"hook.start",
	"hook.end",
]);

function isSubagentEvent(ev: Record<string, unknown>, d: Record<string, unknown> | null): boolean {
	if (typeof ev.type === "string" && ev.type.startsWith("subagent.")) return true;
	if (ev.agentId !== undefined && ev.agentId !== null) return true;
	if (
		typeof ev.type === "string" &&
		PARENT_MARKED.has(ev.type) &&
		d?.parentToolCallId !== undefined &&
		d.parentToolCallId !== null
	)
		return true;
	if (
		d?.parentAgentTaskId !== undefined &&
		d.parentAgentTaskId !== null &&
		(ev.type !== "user.message" || typeof d.parentAgentTaskId !== "string")
	)
		return true;
	const u = isRecord(d?.usage) ? d.usage : d;
	const it = u?.interactionType;
	if (it !== undefined && it !== null && it !== "conversation-agent" && it !== "conversation-user") return true;
	const init = u?.initiator;
	return init !== undefined && init !== null && init !== "user" && init !== "agent";
}

function selectLeafPrefix(
	events: Array<Record<string, unknown>>,
	sourceSessionId: string,
	expected: LeafCloneExpectation,
): { ok: true; prefix: Array<Record<string, unknown>> } | { ok: false; reason: string } {
	if (!expected.entries.length || !expected.sdkMetaDigest) return fail("empty leaf expectation");
	for (const ev of events) {
		const d = isRecord(ev.data) ? ev.data : null;
		if (isSubagentEvent(ev, d)) return fail("subagent");
	}
	let end = events.length;
	while (end > 0 && events[end - 1]?.type === "session.shutdown") end -= 1;
	const prefix = events.slice(0, end);
	const startData = isRecord(prefix[0]?.data) ? prefix[0].data : null;
	if (!startData || !routeOk(startData, expected)) return fail("session.start route mismatch");
	let seenSystem = false;
	let inTurn = false;
	let activeTid: string | null = null;
	let turnSettled = false;
	let lastTurnSettled = false;
	let lastEnd = -1;
	let lastUser = -1;
	let metaDigest = "";
	const seenIds = new Set<string>();
	const calls = new Map<string, { name: string; argsJson: string; started: boolean; extReqId?: string }>();
	const actual: string[] = [];
	for (let i = 1; i < prefix.length; i += 1) {
		const ev = prefix[i] as Record<string, unknown>;
		const d = isRecord(ev.data) ? ev.data : null;
		const t = ev.type as string;
		if (LEAF_META.has(t)) continue;
		if (t === "session.resume") {
			if (inTurn || calls.size || !d || !routeOk(d, expected)) return fail("bad session.resume");
		} else if (t === "session.shutdown") {
			if (inTurn || calls.size) return fail("shutdown in open turn");
		} else if (t === "system.message") {
			if (inTurn || calls.size || d?.role !== "system" || typeof d.content !== "string") return fail("bad system.message");
			if (expected.systemBlocksHash) {
				if (systemBlocksDigest(d.contentBlocks) !== expected.systemBlocksHash) return fail("system blocks mismatch");
				const parts = (d.contentBlocks as Array<{ content: string }>).map((b) => b.content);
				if (parts.join("\n\n") !== d.content || hash(parts.join("")) !== expected.systemHash)
					return fail("system mismatch");
			} else if (d.contentBlocks !== undefined || hash(d.content) !== expected.systemHash) return fail("system mismatch");
			seenSystem = true;
		} else if (t === "assistant.turn_start") {
			if (inTurn || calls.size) return fail("nested turn_start");
			inTurn = true;
			activeTid = nonEmpty(d?.turnId);
			turnSettled = false;
		} else if (t === "assistant.turn_end") {
			const endTid = nonEmpty(d?.turnId);
			if (!inTurn || calls.size || (activeTid && endTid && endTid !== activeTid)) return fail("unsettled turn_end");
			inTurn = false;
			activeTid = null;
			lastTurnSettled = turnSettled;
			lastEnd = i;
		} else if (t === "user.message") {
			if (inTurn || calls.size || !d || typeof d.content !== "string" || !d.content.length) return fail("bad user");
			const tc = d.transformedContent;
			if (d.content.startsWith("<conversation-history>")) return fail("seed user");
			if (tc !== undefined && (typeof tc !== "string" || tc.replace(ISO_DT, "") !== d.content))
				return fail("bad transformedContent");
			if (d.delivery !== undefined && d.delivery !== "idle") return fail("bad user delivery");
			if (d.mode === "immediate" || d.isAutopilotContinuation === true || d.source !== undefined)
				return fail("bad user meta");
			if (nonEmptyArr(d.attachments) || nonEmptyArr(d.nativeDocumentPathFallbackPaths)) return fail("user attachments");
			const next = foldDigest(metaDigest, ["u", d.content, tc ?? null, d.responsesReasoning ?? null]);
			if (next === null) return fail("non-canonical user meta");
			metaDigest = next;
			lastUser = i;
			lastTurnSettled = false;
			actual.push(leafDigest(["u", d.content]));
		} else if (t === "assistant.message") {
			const msgId = nonEmpty(d?.messageId);
			const msgTid = nonEmpty(d?.turnId);
			const rText = d?.reasoningText === undefined ? "" : typeof d.reasoningText === "string" ? d.reasoningText : null;
			if (!inTurn || !d || !msgId || rText === null || calls.size || typeof d.content !== "string")
				return fail("bad assistant");
			if ((activeTid && msgTid && msgTid !== activeTid) || (d.model !== undefined && d.model !== expected.model))
				return fail("assistant route");
			if (BAD_ASST.some((k) => d[k] !== undefined)) return fail("bad assistant fields");
			if (d.providerId !== undefined && d.providerId !== "copilot") return fail("bad providerId");
			if (d.reasoningOpaque !== undefined && d.reasoningBlocks === undefined) return fail("unproved reasoningOpaque");
			if (
				d.reasoningBlocks !== undefined &&
				(d.providerId !== "copilot" || !validReasoningBlocks(d.reasoningBlocks, rText, d.reasoningOpaque))
			)
				return fail("bad reasoningBlocks");
			const next = foldDigest(metaDigest, ["a", msgId, d.reasoningBlocks ?? null]);
			if (next === null) return fail("non-canonical reasoningBlocks");
			metaDigest = next;
			const reqs = d.toolRequests === undefined ? [] : Array.isArray(d.toolRequests) ? d.toolRequests : null;
			if (!reqs) return fail("bad toolRequests");
			const msgCalls: Array<readonly [string, string, string]> = [];
			for (const r of reqs) {
				if (!isRecord(r) || r.caller !== undefined || (r.type !== undefined && r.type !== "function"))
					return fail("bad tool req");
				const id = nonEmpty(r.toolCallId);
				const name = nonEmpty(r.name);
				const args = canonicalToolArgs(r.arguments);
				if (!id || !name || args === null || seenIds.has(id)) return fail("bad tool req");
				seenIds.add(id);
				calls.set(id, { name, argsJson: args, started: false });
				msgCalls.push([id, name, args]);
			}
			actual.push(leafDigest(["a", d.content, rText.trim(), msgCalls]));
			turnSettled = msgCalls.length === 0;
		} else if (t === "tool.execution_start" || t === "external_tool.requested") {
			const id = nonEmpty(d?.toolCallId);
			const entry = id ? calls.get(id) : undefined;
			if (!inTurn || !id || !entry || entry.name !== nonEmpty(d?.toolName)) return fail(`unmatched ${t}`);
			if (entry.argsJson !== canonicalToolArgs(d?.arguments)) return fail(`args ${t}`);
			if (t === "tool.execution_start") {
				const startTid = nonEmpty(d?.turnId);
				if (entry.started || (activeTid && startTid && startTid !== activeTid)) return fail("bad tool_start");
				entry.started = true;
			} else {
				const reqId = nonEmpty(d?.requestId);
				if (!reqId || !entry.started || entry.extReqId !== undefined || d?.sessionId !== sourceSessionId)
					return fail("bad external_tool");
				entry.extReqId = reqId;
			}
		} else if (t === "external_tool.completed") {
			const reqId = nonEmpty(d?.requestId);
			const match = reqId ? [...calls.values()].find((c) => c.extReqId === reqId) : undefined;
			if (!inTurn || !match) return fail("bad external_tool.completed");
			delete match.extReqId;
		} else if (t === "tool.execution_complete") {
			const id = nonEmpty(d?.toolCallId);
			const compTid = nonEmpty(d?.turnId);
			const entry = id ? calls.get(id) : undefined;
			const res = isRecord(d?.result) ? d.result : null;
			if (!inTurn || !d || !id || !entry?.started || typeof d.success !== "boolean") return fail("bad tool_complete");
			if (d.isUserRequested === true || nonEmptyArr(d.fileEdits) || d.mcpMeta !== undefined)
				return fail("unsupported tool_complete");
			if (activeTid && compTid && compTid !== activeTid) return fail("tool_complete turn");
			if (res && (BAD_RES.some((k) => nonEmptyArr(res[k])) || BAD_RES_KEYS.some((k) => res[k] !== undefined)))
				return fail("structured tool result");
			calls.delete(id);
			if (!res || typeof res.content !== "string") return fail("missing tool content");
			actual.push(leafDigest(["r", id, entry.name, d.success ? "o" : "e", res.content]));
			turnSettled = calls.size === 0;
		} else return fail(`unsupported event: ${t}`);
	}
	if (!seenSystem || inTurn || calls.size || !lastTurnSettled || lastEnd < 0 || lastUser < 0 || lastUser >= lastEnd)
		return fail("no settled boundary");
	if (
		prefix
			.slice(lastEnd + 1)
			.some((e) => typeof e.type !== "string" || (!LEAF_META.has(e.type) && e.type !== "session.resume"))
	)
		return fail("bad tail");
	if (metaDigest !== expected.sdkMetaDigest) return fail("leaf meta mismatch");
	if (actual.length !== expected.entries.length || !actual.every((v, i) => v === expected.entries[i]))
		return fail("content mismatch");
	return { ok: true, prefix };
}

/** At process exit only synchronous work runs; the same rules as removeCopilotSessionRecords. */
export function removeCopilotSessionRecordsSync(sessionId: string): void {
	const root = trustedRootSync();
	if (root === null) return;
	const id = validSessionId(sessionId);
	const parent = directoryChainSync(SESSIONS_PATH, false, root);
	if (parent === null) return;
	const target = join(parent, id);
	const info = lstatSync(target, { throwIfNoEntry: false });
	if (!info) return;
	if (!isRealDirectory(info)) {
		unlinkSync(target);
		return;
	}
	const identity = sessionIdentities.get(target);
	if (identity && !sameIdentity(info, identity)) return;
	rmSync(target, { recursive: true, force: true });
	sessionIdentities.delete(target);
	closedSessions.add(target);
}

/**
 * A resumable conversation (bt-10): the SDK session a PanCode session left idle, and the transcript identity it holds,
 * so a later process continues it with `resumeSession` instead of replaying the history into a new one.
 */
export interface CopilotConversationRecord {
	version: 1;
	/** The PanCode session id the conversation belongs to. */
	key: string;
	/** The Copilot SDK session id, whose records stay under `sessions/<id>/` while this record names them. */
	sessionId: string;
	systemHash: string;
	systemBlocksHash?: string;
	/** Tool-surface, route, tier, account and canonical message identity written with every record. */
	toolsHash: string;
	model: string;
	provider: string;
	baseUrlHash: string;
	reasoningEffort?: string;
	contextTier: "default" | "long_context";
	accountScope: string;
	sdkMetaDigest?: string;
	/** The Copilot SDK component that wrote the session records; a conversation from another release starts fresh. */
	sdkVersion: string;
	/** Fingerprints of the PanCode messages the conversation already holds, in order. */
	synced: string[];
	/** Host policy updates (#423) the conversation was already sent, by id. */
	policies: string[];
	updatedAt: number;
}

let resumeAllowed = true;

/**
 * A worker process runs under its parent's PanCode session id or a throwaway one: it neither continues nor leaves a
 * resumable conversation, so it never takes over the one its parent holds.
 */
export function disableCopilotConversationResume(): void {
	resumeAllowed = false;
}

export function copilotConversationResumeAllowed(): boolean {
	return resumeAllowed;
}

const CONVERSATIONS_PATH = ["copilot-sdk", "conversations"] as const;
/** The sweep keeps at most this many resumable conversations, newest first... */
const MAX_RESUMABLE_CONVERSATIONS = 32;
/** ...and none idle for longer than this. */
const RESUMABLE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A session directory no record names and nothing wrote for this long is a killed process's leftover. */
const ORPHAN_MAX_AGE_MS = RESUMABLE_MAX_AGE_MS;

function recordName(key: string): string {
	return `${sha256Hex(key).slice(0, 32)}.json`;
}

/** A chain of real directories below the trusted root, created one level at a time when asked; null when refused. */
function directoryChainSync(parts: readonly string[], create: boolean, root = trustedRootSync()): string | null {
	if (root === null) return null;
	let current = root;
	for (const part of parts) {
		const next = join(current, part);
		let info = lstatSync(next, { throwIfNoEntry: false });
		if (!info) {
			if (!create) return null;
			mkdirSync(next, { mode: 0o700 });
			info = lstatSync(next);
		}
		if (!isRealDirectory(info)) return null;
		current = next;
	}
	return current;
}

const RECORD_REQUIRED_STRINGS = [
	"toolsHash",
	"model",
	"provider",
	"baseUrlHash",
	"accountScope",
	"sdkVersion",
] as const;

const RECORD_OPT_STRINGS = ["systemBlocksHash", "reasoningEffort", "sdkMetaDigest"] as const;

function parseRecord(text: string): CopilotConversationRecord | null {
	const parsed = JSON.parse(text) as Partial<CopilotConversationRecord> | null;
	if (
		parsed?.version !== 1 ||
		typeof parsed.key !== "string" ||
		typeof parsed.sessionId !== "string" ||
		!SESSION_ID_RE.test(parsed.sessionId) ||
		typeof parsed.systemHash !== "string" ||
		!RECORD_REQUIRED_STRINGS.every((k) => typeof parsed[k] === "string") ||
		!RECORD_OPT_STRINGS.every((k) => parsed[k] === undefined || typeof parsed[k] === "string") ||
		(parsed.contextTier !== "default" && parsed.contextTier !== "long_context") ||
		!Array.isArray(parsed.synced) ||
		!parsed.synced.every((print) => typeof print === "string") ||
		!Array.isArray(parsed.policies) ||
		!parsed.policies.every((id) => typeof id === "string") ||
		typeof parsed.updatedAt !== "number"
	)
		return null;
	return parsed as CopilotConversationRecord;
}

/** The record a PanCode session left; null when absent or untrusted (removed unless `removeCorrupt` is false). */
export function readCopilotConversationRecord(key: string, removeCorrupt = true): CopilotConversationRecord | null {
	try {
		const dir = directoryChainSync(CONVERSATIONS_PATH, false);
		if (dir === null) return null;
		const path = join(dir, recordName(key));
		if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return null;
		const record = parseRecord(readFileSync(path, "utf8"));
		if (record?.key === key) return record;
		if (removeCorrupt) unlinkSync(path);
		return null;
	} catch {
		return null;
	}
}

/** Written whole and renamed into place, never through a link. Returns true only when the rename succeeded. */
export function writeCopilotConversationRecord(record: CopilotConversationRecord): boolean {
	const dir = directoryChainSync(CONVERSATIONS_PATH, true);
	if (dir === null) return false;
	const path = join(dir, recordName(record.key));
	const temp = `${path}.${process.pid}.tmp`;
	const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NO_FOLLOW, 0o600);
	try {
		writeSync(fd, JSON.stringify(record));
	} finally {
		closeSync(fd);
	}
	renameSync(temp, path);
	return true;
}

export function removeCopilotConversationRecord(key: string): void {
	try {
		const dir = directoryChainSync(CONVERSATIONS_PATH, false);
		if (dir === null) return;
		const path = join(dir, recordName(key));
		if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
	} catch {
		// A record that cannot be removed fails its next match check or ages out in the sweep.
	}
}

/** Whether the runtime's records for an SDK session are still on disk, as a real directory with its event log. */
export function copilotSessionRecordsExist(sessionId: string): boolean {
	try {
		const dir = directoryChainSync(sessionParts(sessionId), false);
		return dir !== null && lstatSync(join(dir, "events.jsonl"), { throwIfNoEntry: false })?.isFile() === true;
	} catch {
		return false;
	}
}

/** A deleted PanCode session takes its resumable Copilot conversation with it. */
export function forgetCopilotConversation(key: string): void {
	const record = readCopilotConversationRecord(key);
	removeCopilotConversationRecord(key);
	if (!record) return;
	try {
		removeCopilotSessionRecordsSync(record.sessionId);
	} catch {
		// The sweep removes what is left.
	}
}

/**
 * The bound on what outlives a process: at most 32 resumable conversations, none idle for over 7 days, and no
 * session directory that no record names and nothing wrote for 7 days (a killed process's leftover). Sessions
 * open in this process are spared.
 */
export function sweepCopilotConversationRecords(live: ReadonlySet<string>, now = Date.now()): void {
	try {
		const kept = new Set<string>(live);
		const dir = directoryChainSync(CONVERSATIONS_PATH, false);
		if (dir !== null) {
			const records: Array<{ path: string; record: CopilotConversationRecord }> = [];
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				let record: CopilotConversationRecord | null = null;
				try {
					if (name.endsWith(".json") && lstatSync(path).isFile()) record = parseRecord(readFileSync(path, "utf8"));
				} catch {
					record = null;
				}
				if (record) records.push({ path, record });
				else if (now - (lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now) > ORPHAN_MAX_AGE_MS) unlinkSync(path);
			}
			records.sort((a, b) => b.record.updatedAt - a.record.updatedAt);
			for (const [index, { path, record }] of records.entries()) {
				if (live.has(record.sessionId)) continue;
				if (index < MAX_RESUMABLE_CONVERSATIONS && now - record.updatedAt < RESUMABLE_MAX_AGE_MS) {
					kept.add(record.sessionId);
					continue;
				}
				unlinkSync(path);
				removeCopilotSessionRecordsSync(record.sessionId);
			}
		}
		const sessions = directoryChainSync(SESSIONS_PATH, false);
		if (sessions === null) return;
		for (const name of readdirSync(sessions)) {
			if (kept.has(name) || !SESSION_ID_RE.test(name)) continue;
			const path = join(sessions, name);
			const written = Math.max(
				lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now,
				lstatSync(join(path, "events.jsonl"), { throwIfNoEntry: false })?.mtimeMs ?? 0,
			);
			if (now - written > ORPHAN_MAX_AGE_MS) removeCopilotSessionRecordsSync(name);
		}
	} catch {
		// The sweep is housekeeping; the next process runs it again.
	}
}

function refuseWorkspaceWrite(path: string): never {
	throw new Error(
		`PanCode does not let the Copilot runtime change ${path}; workspace changes go through PanCode's own tools.`,
	);
}

export function createCopilotSessionFs(sessionId: string): SessionFsProvider {
	const base = sessionStateBase();
	const parts = sessionParts(sessionId);
	type Located = { state: false; real: string } | { state: true; inside: string[] };
	/** Whether a runtime path is this session's own state, by its place in the runtime's namespace. */
	const locate = (path: string): Located => {
		const absolute = resolvePath(path);
		const inside = relative(base, absolute);
		if (inside === "") return { state: true, inside: [] };
		if (!relativePathEscapes(inside)) return { state: true, inside: inside.split(sep) };
		return { state: false, real: absolute };
	};
	/**
	 * The one resolve-and-anchor policy for this session's directory. A directory anchored before must still be
	 * that directory: one that went missing or was replaced is refused and never recreated, and neither is one
	 * PanCode already closed. Only a session never resolved is walked (created when `create`) and then anchored.
	 */
	const resolveSession = async (create: boolean): Promise<{ root: string; session: string } | null> => {
		const root = await trustedRoot();
		const expected = join(root, ...parts);
		if (closedSessions.has(expected)) throw new SessionFsEscape(expected, "the session directory was closed");
		if (sessionIdentities.has(expected)) {
			await verifySession(root, expected);
			return { root, session: expected };
		}
		const session = await walkDirectories(root, parts, create);
		if (session === null) return null;
		await anchorSession(session);
		return { root, session };
	};
	/**
	 * The physical path of a state entry. The session directory comes from resolveSession; every directory from
	 * it to the entry's parent is a real directory, each created only after re-verifying the session, and the
	 * entry itself is never a symlink. Null when absent and not created.
	 */
	const statePath = async (inside: string[], create: boolean): Promise<string | null> => {
		const resolved = await resolveSession(create);
		if (resolved === null) return null;
		if (inside.length === 0) return resolved.session;
		const parent = await walkDirectories(resolved.session, inside.slice(0, -1), create, () =>
			verifySession(resolved.root, resolved.session),
		);
		if (parent === null) return null;
		const entry = join(parent, inside[inside.length - 1] as string);
		const info = await lstatOrNull(entry);
		if (info?.isSymbolicLink()) throw new SessionFsEscape(entry, "a symlinked entry is not followed");
		return entry;
	};
	/** Where to read: a state entry under the containment rules, else the real workspace path. */
	const readable = async (path: string): Promise<string> => {
		const located = locate(path);
		if (!located.state) return located.real;
		const entry = await statePath(located.inside, false);
		if (entry === null) throw Object.assign(new Error(`ENOENT: no such session entry ${path}`), { code: "ENOENT" });
		return entry;
	};
	/** Re-verify the anchored root and session directory right before a mutation (see the known limit above). */
	const beforeMutation = async () => {
		const resolved = await resolveSession(false);
		if (resolved === null) throw new SessionFsEscape(join(...parts), "the session directory disappeared");
		await verifySession(resolved.root, resolved.session);
	};
	const writable = async (path: string): Promise<string> => {
		const located = locate(path);
		if (!located.state) return refuseWorkspaceWrite(path);
		return (await statePath(located.inside, true)) as string;
	};
	/** Write through a descriptor opened without following a final link (the lstat above covers other OSes). */
	const writeEntry = async (path: string, content: string, flags: number, mode: number | undefined) => {
		const target = await writable(path);
		await beforeMutation();
		await writeFileNoFollow(target, content, flags, mode);
	};
	return {
		readFile: async (path) => readFile(await readable(path), "utf8"),
		async writeFile(path, content, mode) {
			await writeEntry(path, content, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, mode);
		},
		async appendFile(path, content, mode) {
			await writeEntry(path, content, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, mode);
		},
		async exists(path) {
			try {
				await stat(await readable(path));
				return true;
			} catch {
				// Any stat failure, a refused link included, reads as absent, which is what the runtime asks.
				return false;
			}
		},
		async stat(path) {
			const info = await stat(await readable(path));
			return {
				isFile: info.isFile(),
				isDirectory: info.isDirectory(),
				size: info.size,
				mtime: info.mtime.toISOString(),
				birthtime: info.birthtime.toISOString(),
			};
		},
		async mkdir(path, recursive, mode) {
			const located = locate(path);
			if (!located.state) return refuseWorkspaceWrite(path);
			const resolved = await resolveSession(true);
			if (resolved === null) throw new SessionFsEscape(join(...parts), "the session directory disappeared");
			const verify = () => verifySession(resolved.root, resolved.session);
			if (recursive) {
				await walkDirectories(resolved.session, located.inside, true, verify);
				return;
			}
			const parent = await walkDirectories(resolved.session, located.inside.slice(0, -1), false);
			if (parent === null)
				throw Object.assign(new Error(`ENOENT: no parent for session entry ${path}`), { code: "ENOENT" });
			const name = located.inside[located.inside.length - 1];
			if (name === undefined) return;
			await verify();
			await mkdir(join(parent, name), mode !== undefined ? { mode } : {});
		},
		readdir: async (path) => readdir(await readable(path)),
		async readdirWithTypes(path) {
			const entries = await readdir(await readable(path), { withFileTypes: true });
			return entries.map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" }));
		},
		async rm(path, recursive, force) {
			const located = locate(path);
			if (!located.state) return refuseWorkspaceWrite(path);
			const resolved = await resolveSession(false);
			const name = located.inside[located.inside.length - 1];
			const parent =
				resolved === null ? null : await walkDirectories(resolved.session, located.inside.slice(0, -1), false);
			const target = parent === null ? null : name === undefined ? parent : join(parent, name);
			const info = target === null ? null : await lstat(target).catch(() => null);
			if (target === null || info === null) {
				if (!force) throw Object.assign(new Error(`ENOENT: no such session entry ${path}`), { code: "ENOENT" });
				return;
			}
			await beforeMutation();
			// A link inside the session directory is removed as a link; rm never follows links inside a tree.
			if (info.isSymbolicLink()) await unlink(target);
			else await rm(target, { recursive, force });
		},
		async rename(src, dest) {
			// writable() refuses a symlinked source or destination and creates the destination's parents.
			const from = await writable(src);
			const to = await writable(dest);
			await beforeMutation();
			await rename(from, to);
		},
	};
}
