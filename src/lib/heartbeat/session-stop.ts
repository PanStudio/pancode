// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared owner-backed Stop primitive for live PanCode sessions.
 *
 * Writes the owner's `TerminateRequest` file, verifies host/PID/real birth
 * identity and live-record ownership before signaling on this host, waits for
 * confirmed end (`live/<id>.json` no longer naming that owner AND exact
 * `{host, pid, birth}` process gone), and cleans up any managed remote-tab
 * `pc-<ref>` herdr host once the owner has exited. Never deletes session
 * history, never crosses hosts with a signal, and never treats a bare PID,
 * synthetic `pid-*` token, stale heartbeat, link loss, or terminate-request
 * write as proof of the right owner or of shutdown.
 */

import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { formatWaitClock } from "../../core/format-time.js";
import { BIRTH_TOKEN_SOURCE_AVAILABLE, processAlive, processBirthToken } from "../../core/process-identity.js";
import { assertSafeId } from "../../core/safe-id.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import {
	currentRequester,
	HEARTBEAT_INTERVAL_MS,
	hostOwnerState,
	type LiveSessionRecord,
	listLiveSessions,
	liveRecordNames,
	liveRecordPath,
	liveSessionsDir,
	liveSessionView,
	ownerOnThisHost,
	type TerminateRequest,
	terminateRequestPath,
} from "./heartbeat.js";

/** A same-host SIGTERM normally ends the owner well inside this; past it the request still stands. */
const STOP_SIGNAL_SETTLE_WAIT_MS = 5_000;

export interface StopLiveSessionOptions {
	readonly reason?: string | null;
	/** Allow signaling the caller's own PID (CLI `session terminate` allows it; TUI rails refuse self-kill). */
	readonly allowSelf?: boolean;
	readonly settleWaitMs?: number;
}

export type StopLiveSessionResult =
	| {
			readonly ok: true;
			readonly id: string;
			readonly host: string;
			readonly pid: number;
			readonly ageMs: number;
			readonly action: "requested" | "signaled";
			readonly exited: boolean;
			readonly ownerGone?: boolean;
			readonly message: string;
	  }
	| {
			readonly ok: false;
			readonly kind: "invalid-id" | "malformed" | "not-found" | "self";
			readonly message: string;
	  };

interface VerifiedLocalOwner {
	readonly host: string;
	readonly pid: number;
	readonly birth: string | null;
}

function isRealBirthToken(birth: string | null): birth is string {
	return BIRTH_TOKEN_SOURCE_AVAILABLE && birth !== null && birth.length > 0 && !birth.startsWith("pid-");
}

function hasVerifiedLocalBirth(owner: VerifiedLocalOwner): boolean {
	if (owner.host !== hostname()) return false;
	if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
	if (!isRealBirthToken(owner.birth)) return false;
	return processAlive(owner.pid) && processBirthToken(owner.pid) === owner.birth;
}

function isOwnerConfirmedEnded(id: string, owner: VerifiedLocalOwner): boolean {
	return hostOwnerState(owner) === "gone" && !liveRecordNames(id, owner);
}

function requestedResult(
	record: Pick<LiveSessionRecord, "id" | "host" | "pid">,
	ageMs: number,
	message: string,
	extra?: { readonly exited?: boolean; readonly ownerGone?: boolean },
): Extract<StopLiveSessionResult, { readonly ok: true }> {
	return {
		ok: true,
		id: record.id,
		host: record.host,
		pid: record.pid,
		ageMs,
		action: "requested",
		exited: extra?.exited ?? false,
		...(extra?.ownerGone !== undefined ? { ownerGone: extra.ownerGone } : {}),
		message,
	};
}

function isPidDescendantOf(pid: number, ancestorPid: number): boolean {
	if (pid === ancestorPid) return true;
	if (process.platform !== "linux") return false;
	let current = pid;
	for (let depth = 0; depth < 8; depth += 1) {
		try {
			const status = readFileSync(`/proc/${current}/status`, "utf8");
			const match = /^PPid:\s*(\d+)/mu.exec(status);
			const ppid = match?.[1] ? Number.parseInt(match[1], 10) : 0;
			if (!Number.isSafeInteger(ppid) || ppid <= 1) return false;
			if (ppid === ancestorPid) return true;
			current = ppid;
		} catch {
			// Process exited or /proc unavailable; stop walking.
			return false;
		}
	}
	return false;
}

/**
 * Confirm the exact `{host, pid, birth}` owner has ended AND no longer holds `live/<id>.json`.
 * Never treats a bare PID probe or a written TerminateRequest as proof of shutdown.
 */
async function waitForConfirmedOwnerEnd(id: string, owner: VerifiedLocalOwner, waitMs: number): Promise<boolean> {
	const boundedWaitMs = Number.isFinite(waitMs) ? Math.max(0, waitMs) : STOP_SIGNAL_SETTLE_WAIT_MS;
	const deadline = Date.now() + boundedWaitMs;
	if (isOwnerConfirmedEnded(id, owner)) return true;
	while (Date.now() < deadline) {
		const remaining = deadline - Date.now();
		await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, remaining))));
		if (isOwnerConfirmedEnded(id, owner)) return true;
	}
	return isOwnerConfirmedEnded(id, owner);
}

/**
 * Return the live PanCode session ID owned by a verified managed remote-tab process
 * (`ownerPid` + `ownerBirthToken`, optionally corroborated by `expectedCwd`), or null
 * when no verified live PanCode session is running under it.
 */
export function findLiveSessionForManagedPid(
	ownerPid: number,
	ownerBirthToken: string | null,
	expectedCwd?: string,
): string | null {
	if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return null;
	if (ownerBirthToken !== null && processBirthToken(ownerPid) !== ownerBirthToken) return null;
	const localHost = hostname();
	const sessions = listLiveSessions().sessions;
	const directMatches = sessions.filter(
		(view) =>
			view.record.host === localHost &&
			view.record.pid === ownerPid &&
			ownerOnThisHost(view) === "alive" &&
			view.record.pid !== process.pid,
	);
	if (directMatches.length === 1) return directMatches[0]?.record.id ?? null;
	if (directMatches.length > 1) return null;
	const matches = sessions.filter(
		(view) =>
			view.record.host === localHost &&
			!view.stale &&
			ownerOnThisHost(view) === "alive" &&
			view.record.pid !== process.pid &&
			isPidDescendantOf(view.record.pid, ownerPid) &&
			(expectedCwd === undefined || view.record.pid === ownerPid || view.record.cwd === expectedCwd),
	);
	if (matches.length !== 1) return null;
	return matches[0]?.record.id ?? null;
}

/** Finalize a private `pc-<ref>` managed remote-tab host once its owned PanCode process has ended. */
export async function cleanupManagedRemoteTabForOwner(
	ownerId: { readonly host: string; readonly pid: number; readonly birth: string | null },
	knownRef?: string | null,
): Promise<void> {
	const remoteTabHost = await import("../herdr/remote-tab-host.js");
	const ref = knownRef !== undefined ? knownRef : remoteTabHost.findManagedRemoteTabForOwner(ownerId);
	if (ref === null) return;
	await remoteTabHost.finalizeManagedRemoteTabForOwner(ref, ownerId).catch(() => {
		// Best-effort cleanup of the private herdr host once the owned session has ended.
	});
}

/**
 * Explicitly stop one live session owner by session ID, saving and ending only
 * that verified `{host, pid, birth}` owner without deleting history.
 */
export async function stopLiveSessionOwner(
	id: string,
	options: StopLiveSessionOptions = {},
): Promise<StopLiveSessionResult> {
	try {
		assertSafeId(id, "session");
	} catch (error) {
		return { ok: false, kind: "invalid-id", message: error instanceof Error ? error.message : String(error) };
	}
	const view = liveSessionView(id);
	if (view === null && existsSync(liveRecordPath(id))) {
		return {
			ok: false,
			kind: "malformed",
			message: `live record ${liveRecordPath(id)} is malformed or names another session; nothing done. A running owner rewrites it on its next beat; run pancode session list to see what is open`,
		};
	}
	if (view === null) {
		return {
			ok: false,
			kind: "not-found",
			message: `no live session ${id} under ${liveSessionsDir()}; run pancode session list to see open sessions`,
		};
	}
	const { record } = view;
	const owner = ownerOnThisHost(view);
	if (owner === "alive" && record.pid === process.pid && options.allowSelf !== true) {
		return {
			ok: false,
			kind: "self",
			message: "This session is open in this terminal; use /quit to stop it.",
		};
	}

	const ownerId: VerifiedLocalOwner = { host: record.host, pid: record.pid, birth: record.birth };
	const ageMs = Math.round(view.ageMs);
	const age = formatWaitClock(view.ageMs);
	const reason = options.reason ?? null;
	const settleWaitMs = options.settleWaitMs ?? STOP_SIGNAL_SETTLE_WAIT_MS;
	const goneMessage = `request written, but pid ${record.pid} is gone on this host; run pancode session terminate ${id} --force to release it`;
	const unverifiedBirthMessage = `request written; birth identity for pid ${record.pid} could not be verified, so only the stop request was written`;

	const request: TerminateRequest = {
		schema: 1,
		requestedAt: new Date().toISOString(),
		by: currentRequester(),
		...(reason !== null && reason.length > 0 ? { reason } : {}),
		force: false,
	};
	safeResourceWrite(terminateRequestPath(id), `${JSON.stringify(request)}\n`);

	if (owner === "foreign") {
		return requestedResult(
			record,
			ageMs,
			`request written; ${record.host} polls every ${formatWaitClock(HEARTBEAT_INTERVAL_MS)}; no signal crosses hosts (last heartbeat ${age} ago)`,
		);
	}
	if (owner === "gone") {
		return requestedResult(record, ageMs, goneMessage, { ownerGone: true });
	}
	if (!isRealBirthToken(ownerId.birth)) {
		return requestedResult(record, ageMs, unverifiedBirthMessage);
	}

	const { findManagedRemoteTabForOwner } = await import("../herdr/remote-tab-host.js");
	const managedRef = findManagedRemoteTabForOwner(ownerId);

	// Re-verify live-record ownership and exact host+PID+real birth token right before signaling
	// so a recycled PID or replaced session owner is never signaled.
	if (isOwnerConfirmedEnded(id, ownerId)) {
		if (managedRef !== null) await cleanupManagedRemoteTabForOwner(ownerId, managedRef);
		return requestedResult(record, ageMs, `request written; pid ${record.pid} ended before signal`, { exited: true });
	}
	if (!liveRecordNames(id, ownerId)) {
		return requestedResult(
			record,
			ageMs,
			`request written; live record for ${id} no longer names pid ${record.pid}, so no signal was sent`,
		);
	}
	if (hostOwnerState(ownerId) === "gone") {
		return requestedResult(record, ageMs, goneMessage, { ownerGone: true });
	}
	if (!hasVerifiedLocalBirth(ownerId)) {
		return requestedResult(record, ageMs, unverifiedBirthMessage);
	}

	try {
		process.kill(record.pid, "SIGTERM");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EPERM") {
			return requestedResult(
				record,
				ageMs,
				`request written; could not signal pid ${record.pid} (permission denied), request stands`,
			);
		}
		// Exited between the probe and the signal; the confirmation loop below verifies.
	}
	const exited = await waitForConfirmedOwnerEnd(id, ownerId, settleWaitMs);
	if (exited && managedRef !== null) await cleanupManagedRemoteTabForOwner(ownerId, managedRef);
	const recordStayedAfterExit = !exited && hostOwnerState(ownerId) === "gone";
	return {
		ok: true,
		id,
		host: record.host,
		pid: record.pid,
		ageMs,
		action: "signaled",
		exited,
		...(recordStayedAfterExit ? { ownerGone: true } : {}),
		message: exited
			? `sent SIGTERM to pid ${record.pid}; session ended`
			: recordStayedAfterExit
				? `sent SIGTERM to pid ${record.pid}; process exited, but its live record stayed; run pancode session terminate ${id} --force to release it`
				: `sent SIGTERM to pid ${record.pid}; still shutting down after ${formatWaitClock(settleWaitMs)}, request stands`,
	};
}

/**
 * Gracefully stop the verified live PanCode session running inside a managed
 * remote-tab host (`ownerPid` + `ownerBirthToken`) so conversation history
 * flushes and `endedAt` stamps cleanly before container teardown. Returns the
 * session ID stopped (when found) so callers can preserve it for resume.
 */
export async function gracefullyStopLiveSessionForManagedPid(
	ownerPid: number,
	ownerBirthToken: string | null,
	expectedCwd: string,
	reason = "remote-tab end",
	settleWaitMs = STOP_SIGNAL_SETTLE_WAIT_MS,
): Promise<string | null> {
	const id = findLiveSessionForManagedPid(ownerPid, ownerBirthToken, expectedCwd);
	if (id === null) return null;
	if (!isRealBirthToken(ownerBirthToken) || !processAlive(ownerPid) || processBirthToken(ownerPid) !== ownerBirthToken) {
		return id;
	}
	try {
		await stopLiveSessionOwner(id, { reason, settleWaitMs });
	} catch {
		// Best-effort graceful stop before container teardown; caller still verifies owner exit.
	}
	return id;
}
