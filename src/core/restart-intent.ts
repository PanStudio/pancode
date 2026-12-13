// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { noteRestartChain } from "./restart-request.js";
import { safeResourceWrite } from "./safe-resource-write.js";

interface RestartIntent {
	sessionId: string;
	cwd: string;
	createdAt: string;
	pid: number;
}

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/u;

export function restartIntentPath(stateDir: string, pid: number = process.pid): string {
	return join(stateDir, `restart-intent-${pid}.json`);
}

// Accept an explicit target folder so a folder move can record the destination before chdir (#31).
export function writeRestartIntent(stateDir: string, sessionId: string, cwd = process.cwd()): void {
	const intent: RestartIntent = { sessionId, cwd, createdAt: new Date().toISOString(), pid: process.pid };
	safeResourceWrite(restartIntentPath(stateDir, process.pid), `${JSON.stringify(intent)}\n`, { mode: 0o600 });
}

/** Set by an exec restart: the new image keeps the writer's pid instead of being its child. */
export const RESTART_EXEC_ENV = "PANCODE_RESTART_EXEC_PID";

/** The pid that wrote this boot's restart intent: this pid after an exec handoff, else the parent. */
function restartWriterPid(env: NodeJS.ProcessEnv = process.env, pid = process.pid, ppid = process.ppid): number {
	return env[RESTART_EXEC_ENV] === String(pid) ? pid : ppid;
}

function parseRestartIntent(raw: string): RestartIntent | null {
	let intent: Partial<RestartIntent> | null = null;
	try {
		intent = JSON.parse(raw);
	} catch {
		// Malformed intent JSON is ignored (and deleted on consume).
		return null;
	}
	const valid =
		intent !== null &&
		typeof intent === "object" &&
		!Array.isArray(intent) &&
		typeof intent.sessionId === "string" &&
		SESSION_ID_PATTERN.test(intent.sessionId) &&
		typeof intent.cwd === "string" &&
		typeof intent.createdAt === "string" &&
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(intent.createdAt) &&
		Number.isSafeInteger(intent.pid) &&
		(intent.pid ?? 0) > 0 &&
		Number.isFinite(Date.parse(intent.createdAt));
	return valid ? (intent as RestartIntent) : null;
}

/**
 * Read-only check for a live restart handoff targeting this process and working directory, so pre-boot gates
 * (Home screen, workspace confirmation) never interrupt a `/restart` handoff before `consumeRestartIntent` runs.
 */
export function hasPendingRestartIntent(
	stateDir: string,
	cwd: string,
	now = Date.now(),
	expectedParentPid = restartWriterPid(),
): boolean {
	if (!Number.isSafeInteger(expectedParentPid) || expectedParentPid <= 0) return false;
	const file = restartIntentPath(stateDir, expectedParentPid);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return false;
	}
	const intent = parseRestartIntent(raw);
	if (intent === null) return false;
	if (intent.cwd !== cwd || intent.pid !== expectedParentPid) return false;
	const age = now - Date.parse(intent.createdAt);
	return age >= 0 && age < 60_000;
}

/** Called only after interactive boot has loaded the session domain, never by Stage 0. */
export function consumeRestartIntent(
	stateDir: string,
	cwd: string,
	now = Date.now(),
	expectedParentPid = restartWriterPid(),
): string | undefined {
	if (!Number.isSafeInteger(expectedParentPid) || expectedParentPid <= 0) return undefined;
	const file = restartIntentPath(stateDir, expectedParentPid);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const intent = parseRestartIntent(raw);
	if (intent !== null && intent.cwd !== cwd) return undefined;
	// Only the writer's direct child may consume the handoff; other boots must leave it intact (#420).
	if (intent !== null && intent.pid !== expectedParentPid) return undefined;
	// Delete before returning the id, so even a failed resume cannot loop.
	rmSync(file, { force: true });
	if (intent === null) return undefined;
	const age = now - Date.parse(intent.createdAt);
	return age >= 0 && age < 60_000 ? intent.sessionId : undefined;
}

/**
 * The first message a restarted session submits. It names /restart and says the
 * text was carried over, so the resumed model does not read a bare
 * "Restarted on build X." prefix as injected text.
 */
export function restartContinuationMessage(text: string, buildId: string | null, commit: string | null = null): string {
	const build = buildId ? `build ${buildId}${commit ? ` (${commit})` : ""}` : "the source tree";
	return `This session resumed on ${build} after /restart, which carried this task over from before the restart: ${text}`;
}

/** Longest task text `/restart <text>` carries into the restarted session. */
export const RESTART_CONTINUATION_MAX = 2000;

function restartContinuationPath(stateDir: string, sessionId: string): string {
	return join(stateDir, `restart-continuation-${sessionId}.json`);
}

/** Stores the text the restarted session submits as its first turn. */
export function writeRestartContinuation(stateDir: string, sessionId: string, text: string, chain = 0): void {
	if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error("invalid session id for restart continuation");
	const record = {
		sessionId,
		text: text.slice(0, RESTART_CONTINUATION_MAX),
		createdAt: new Date().toISOString(),
		...(chain > 0 ? { chain } : {}),
	};
	safeResourceWrite(restartContinuationPath(stateDir, sessionId), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** Returns and deletes the continuation for `sessionId` when it is under a minute old. */
export function consumeRestartContinuation(stateDir: string, sessionId: string, now = Date.now()): string | undefined {
	if (!SESSION_ID_PATTERN.test(sessionId)) return undefined;
	const file = restartContinuationPath(stateDir, sessionId);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	let record: { sessionId?: unknown; text?: unknown; createdAt?: unknown; chain?: unknown } | null = null;
	try {
		record = JSON.parse(raw);
	} catch {
		// Malformed continuation JSON is discarded on consume.
	}
	const age = now - (typeof record?.createdAt === "string" ? Date.parse(record.createdAt) : Number.NaN);
	const expired = !(age >= 0 && age < 60_000);
	if (!record || record.sessionId === sessionId || expired) rmSync(file, { force: true });
	if (!record || record.sessionId !== sessionId || typeof record.text !== "string" || expired) return undefined;
	noteRestartChain(typeof record.chain === "number" ? record.chain : 0);
	const text = record.text.trim().slice(0, RESTART_CONTINUATION_MAX);
	return text.length > 0 ? text : undefined;
}
