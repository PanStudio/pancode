// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Host-owned session start adapter for `pancode session start`.
 *
 * Consumes the single host-lifetime seam (`pancode remote-tab create|end`) over a
 * narrow fixed argv and binds a verified live session ID from `live/<id>.json`.
 * A remote-tab ref or PID is never substituted for a session ID, a live session
 * never spawns a second owner, and retries carrying the same `--request-id`
 * return the original session without creating duplicates.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { allowCopilotKeychain } from "../core/copilot-keychain.js";
import { sha256Hex } from "../core/hash.js";
import { readJsonFile } from "../core/json-file.js";
import { resolvePackageRoot } from "../core/package-root.js";
import { processAlive, processBirthToken } from "../core/process-identity.js";
import { runCommandVector } from "../core/safe-exec.js";
import { assertSafeId } from "../core/safe-id.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { readStrictLayeredSettings } from "../core/settings-layers.js";
import { clearAbandonedStateLock, withStateFileLock } from "../core/state-file-lock.js";
import { asRecord } from "../core/type-guards.js";
import { workspaceConcern } from "../core/workspace-concern.js";
import { attachSocketReady } from "../domains/attach/socket.js";
import { canonicalDirOrResolve, listSessionListing } from "../domains/session/history.js";
import {
	hostOwnerState,
	type LiveSessionView,
	listLiveSessions,
	liveSessionsDir,
	liveSessionView,
	ownerOnThisHost,
} from "../lib/heartbeat/heartbeat.js";
import { liveSessionRefusal, sessionLiveOwner } from "../lib/heartbeat/live-owner.js";
import { hasControlChars } from "../lib/herdr/remote-tab-host.js";
import { classifyDefaultConnection, homeIsReturning } from "./default-connection.js";
import type { ErrorSlug } from "./lib/slugs.js";

const MAX_CWD_BYTES = 4096;
const REMOTE_TAB_REF_RE = /^[a-z0-9]{12,24}$/u;
const REQUEST_ID_RE = /^[\x21-\x7e]{1,128}$/u;
const REMOTE_TAB_CLI_TIMEOUT_MS = 20_000;
const STARTUP_BIND_TIMEOUT_MS = 15_000;
const STARTUP_POLL_INTERVAL_MS = 75;
const START_RECEIPT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const START_RECEIPT_FILE_RE = /^req-[0-9a-f]{24}\.start\.json$/u;

interface HostSessionControl {
	readonly surface: "tui" | "run" | "acp" | "process";
	readonly host: string;
	readonly pid: number;
	readonly owner: "alive" | "gone" | "foreign";
}

interface HostSessionStartRecord {
	readonly id: string;
	readonly host: string;
	readonly cwd: string;
	readonly pid: number;
	readonly surface: "tui" | "run" | "acp";
	readonly state: "live" | "stale" | "terminating" | "ended";
	readonly startedAt: string;
	readonly attachAvailable: boolean;
	readonly hostRef: string;
	readonly control: HostSessionControl | null;
}

type HostStartResult =
	| { readonly ok: true; readonly deduplicated: boolean; readonly session: HostSessionStartRecord }
	| { readonly ok: false; readonly slug: ErrorSlug; readonly message: string; readonly exitCode: number };

interface StartReceipt {
	readonly schema: 1;
	readonly requestId: string;
	readonly cwd: string;
	readonly resumeId: string | null;
	readonly sessionId: string;
	readonly hostRef: string;
	readonly host: string;
	readonly pid: number;
	readonly surface: "tui" | "run" | "acp";
	readonly startedAt: string;
}

/** Validate and canonicalize an existing directory path from CLI flags. */
export function canonicalExistingDir(raw: string): { ok: true; cwd: string } | { ok: false; error: string } {
	if (raw.length === 0 || Buffer.byteLength(raw, "utf8") > MAX_CWD_BYTES || hasControlChars(raw)) {
		return { ok: false, error: "directory path must be non-empty without control characters" };
	}
	try {
		const real = realpathSync(resolve(raw));
		if (!statSync(real).isDirectory()) return { ok: false, error: `not a directory: ${raw}` };
		return { ok: true, cwd: real };
	} catch (error) {
		return {
			ok: false,
			error: `directory is not accessible: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

function resolveSelfCliCommand(): { file: string; prefix: readonly string[] } {
	const argv1 = process.argv[1];
	if (argv1 && existsSync(argv1)) {
		const resolved = resolve(argv1);
		if (/\.[cm]?js$/u.test(resolved)) return { file: process.execPath, prefix: [resolved] };
		if (/\.[cm]?ts$/u.test(resolved)) return { file: process.execPath, prefix: [...process.execArgv, resolved] };
	}
	return { file: process.execPath, prefix: [join(resolvePackageRoot(), "dist", "cli", "index.js")] };
}

function isDescendantOf(pid: number, ancestorPid: number): boolean {
	if (pid === ancestorPid) return true;
	if (process.platform !== "linux") return false;
	let current = pid;
	for (let depth = 0; depth < 4; depth += 1) {
		try {
			const status = readFileSync(`/proc/${current}/status`, "utf8");
			const match = /^PPid:\s*(\d+)/mu.exec(status);
			const ppid = match?.[1] ? Number.parseInt(match[1], 10) : 0;
			if (!Number.isSafeInteger(ppid) || ppid <= 1) return false;
			if (ppid === ancestorPid) return true;
			current = ppid;
		} catch {
			return false;
		}
	}
	return false;
}

function receiptPathFor(requestId: string): string {
	// Three dot-separated segments (`req-<hash>.start.json`) stay inside `live/` and are ignored by `listLiveSessions()`.
	return join(liveSessionsDir(), `req-${sha256Hex(requestId).slice(0, 24)}.start.json`);
}

function removeReceiptBestEffort(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// Best-effort receipt removal ignores vanished or unwritable files.
	}
}

function sweepExpiredStartReceipts(activeReceiptPath: string): void {
	const dir = liveSessionsDir();
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		// Missing or unreadable live directory has nothing to sweep.
		return;
	}
	const cutoff = Date.now() - START_RECEIPT_MAX_AGE_MS;
	for (const name of entries) {
		if (!START_RECEIPT_FILE_RE.test(name)) continue;
		const filePath = join(dir, name);
		if (filePath === activeReceiptPath) continue;
		try {
			if (statSync(filePath).mtimeMs < cutoff) {
				let keepLive = false;
				try {
					const raw = asRecord(readJsonFile(filePath));
					const sessionId = typeof raw?.sessionId === "string" && raw.sessionId.length > 0 ? raw.sessionId : null;
					if (sessionId !== null) {
						const live = liveSessionView(sessionId);
						keepLive = live !== null && ownerOnThisHost(live) !== "gone";
					}
				} catch {
					// Unreadable or malformed receipts are still swept.
					keepLive = false;
				}
				if (keepLive) continue;
				rmSync(filePath, { force: true });
				clearAbandonedStateLock(`${filePath}.lock`);
			}
		} catch {
			// Best-effort sweep ignores vanished or unreadable receipt files.
		}
	}
}

function readStartReceipt(path: string, requestId: string): StartReceipt | null {
	const raw = asRecord(readJsonFile(path));
	if (
		raw === null ||
		raw.schema !== 1 ||
		raw.requestId !== requestId ||
		typeof raw.cwd !== "string" ||
		(raw.resumeId !== null && typeof raw.resumeId !== "string") ||
		typeof raw.sessionId !== "string" ||
		typeof raw.hostRef !== "string" ||
		typeof raw.host !== "string" ||
		typeof raw.pid !== "number" ||
		!Number.isSafeInteger(raw.pid) ||
		(raw.surface !== "tui" && raw.surface !== "run" && raw.surface !== "acp") ||
		typeof raw.startedAt !== "string"
	) {
		return null;
	}
	return {
		schema: 1,
		requestId: raw.requestId,
		cwd: raw.cwd,
		resumeId: raw.resumeId,
		sessionId: raw.sessionId,
		hostRef: raw.hostRef,
		host: raw.host,
		pid: raw.pid,
		surface: raw.surface,
		startedAt: raw.startedAt,
	};
}

function buildStartedRecord(view: LiveSessionView, hostRef: string): HostSessionStartRecord {
	const { record } = view;
	const owner = ownerOnThisHost(view);
	return {
		id: record.id,
		host: record.host,
		cwd: canonicalDirOrResolve(record.cwd),
		pid: record.pid,
		surface: record.surface,
		state: view.terminateRequested ? "terminating" : view.stale ? "stale" : "live",
		startedAt: record.startedAt,
		attachAvailable: attachSocketReady(record.id),
		hostRef,
		control: { surface: record.surface, host: record.host, pid: record.pid, owner },
	};
}

function describeCreateFailure(code: unknown): string {
	switch (code) {
		case "unsupported-platform":
			return "Starting a background session is not supported on this host.";
		case "invalid-target":
			return "Could not start a session in that folder.";
		case "herdr-unavailable":
			return "Could not start a session because the terminal host is not available.";
		case "socket-path-too-long":
			return "Could not start a session because the host socket path is too long.";
		default:
			return "Could not start a PanCode session on this host.";
	}
}

async function runRemoteTab(subArgs: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const cli = resolveSelfCliCommand();
	const result = await runCommandVector(cli.file, [...cli.prefix, "remote-tab", ...subArgs], {
		baseEnv: process.env,
		timeoutMs: REMOTE_TAB_CLI_TIMEOUT_MS,
	});
	return { exitCode: result.exitCode ?? 1, stdout: result.stdout, stderr: result.stderr };
}

function matchBoundLiveSession(input: {
	canonicalCwd: string;
	livePid: number;
	liveBirth: string | null;
	ref: string;
	resumeId: string | null;
	priorLiveIds: ReadonlySet<string>;
	launchStartedAt: number;
}): LiveSessionView | null {
	const localHost = hostname();
	const { sessions } = listLiveSessions();
	for (const view of sessions) {
		const { record } = view;
		if (record.host !== localHost) continue;
		if (ownerOnThisHost(view) !== "alive") continue;
		if (canonicalDirOrResolve(record.cwd) !== input.canonicalCwd) continue;
		if (input.resumeId !== null) {
			if (record.id !== input.resumeId) continue;
			const startedMs = Date.parse(record.startedAt);
			if (
				record.pid === input.livePid ||
				isDescendantOf(record.pid, input.livePid) ||
				(Number.isFinite(startedMs) && startedMs >= input.launchStartedAt - 2_000)
			) {
				return view;
			}
			continue;
		}
		// Never treat the host ref as a session ID.
		if (record.id === input.ref) continue;
		if (record.pid === input.livePid) {
			if (input.liveBirth === null || record.birth === null || record.birth === input.liveBirth) return view;
			continue;
		}
		if (!input.priorLiveIds.has(record.id) && isDescendantOf(record.pid, input.livePid)) return view;
	}
	return null;
}

/**
 * What a person must do before a session can open in `cwd`, or null when it opens without a question (#98). The hosted
 * terminal asks these before its session registers and nobody is there to answer, so a start would only time out. A
 * saved route that lacks just its key still opens, and the terminal adopts a detected route that needs no confirmation.
 */
async function startupNeeds(cwd: string): Promise<{ slug: ErrorSlug; message: string } | null> {
	if (workspaceConcern(cwd, realpathSync(homedir())) !== null) {
		return {
			slug: "confirmation_required",
			message: "PanCode opens a home or system folder only after you confirm it in a terminal.",
		};
	}
	let settings: ReturnType<typeof readStrictLayeredSettings>["settings"];
	try {
		settings = readStrictLayeredSettings(cwd).settings;
	} catch {
		// The full validation report belongs in the terminal that can fix it.
		return { slug: "not_configured", message: "PanCode cannot read its settings; run `pancode doctor` in a terminal." };
	}
	const { kind } = classifyDefaultConnection(settings);
	if (kind === "usable") return null;
	if (homeIsReturning()) {
		if (kind === "missing-credential") return null;
		if (kind === "no-connection") {
			// The hosted terminal may read a Copilot login held only by the keychain, so this check must see it too.
			allowCopilotKeychain();
			const { findAdoptableChatRoute } = await import("./detect-chat-routes.js");
			if ((await findAdoptableChatRoute(settings)) !== null) return null;
		}
	}
	return {
		slug: "not_configured",
		message: "PanCode has no chat model ready for this folder; run `pancode` there in a terminal to set one up.",
	};
}

async function performHostStart(input: {
	canonicalCwd: string;
	resumeId: string | null;
	requestId: string | null;
	receiptPath: string | null;
}): Promise<HostStartResult> {
	const { canonicalCwd, resumeId, requestId, receiptPath } = input;
	if (requestId !== null && receiptPath !== null) {
		const existing = readStartReceipt(receiptPath, requestId);
		if (existing !== null) {
			if (existing.cwd !== canonicalCwd || existing.resumeId !== resumeId) {
				return {
					ok: false,
					slug: "flag_conflict",
					message: `request-id '${requestId}' was already used for a different session start request`,
					exitCode: 2,
				};
			}
			const live = liveSessionView(existing.sessionId);
			if (live !== null && ownerOnThisHost(live) !== "gone") {
				return { ok: true, deduplicated: true, session: buildStartedRecord(live, existing.hostRef) };
			}
			const endedSession: HostSessionStartRecord = {
				id: existing.sessionId,
				host: existing.host,
				cwd: existing.cwd,
				pid: existing.pid,
				surface: existing.surface,
				state: "ended",
				startedAt: existing.startedAt,
				attachAvailable: false,
				hostRef: existing.hostRef,
				control: null,
			};
			// The owning lock is released by `withStateFileLock` on return; remove the ended receipt now.
			removeReceiptBestEffort(receiptPath);
			return {
				ok: true,
				deduplicated: true,
				session: endedSession,
			};
		}
	}

	if (resumeId !== null) {
		const listed = listSessionListing(canonicalCwd);
		const saved = listed.sessions.find(
			(meta) => meta.id === resumeId && canonicalDirOrResolve(meta.cwd, canonicalCwd) === canonicalCwd,
		);
		if (!saved) {
			return {
				ok: false,
				slug: "not_found",
				message: `no saved session '${resumeId}' in ${canonicalCwd}`,
				exitCode: 1,
			};
		}
		const liveOwner = sessionLiveOwner(saved);
		if (liveOwner !== null) {
			return {
				ok: false,
				slug: "session_live",
				message: liveSessionRefusal(resumeId, liveOwner),
				exitCode: 1,
			};
		}
	}

	const needs = await startupNeeds(canonicalCwd);
	if (needs !== null) return { ok: false, ...needs, exitCode: 1 };

	const priorLiveIds = new Set(listLiveSessions().sessions.map((view) => view.record.id));
	const launchStartedAt = Date.now();
	const createArgs = ["create", "--cwd", canonicalCwd, ...(resumeId !== null ? ["--member", resumeId] : []), "--json"];
	const created = await runRemoteTab(createArgs);
	let parsed: Record<string, unknown> | null = null;
	try {
		parsed = asRecord(JSON.parse(created.stdout));
	} catch {
		// Handled below via describeCreateFailure(undefined).
	}
	if (
		created.exitCode !== 0 ||
		parsed === null ||
		parsed.ok !== true ||
		typeof parsed.ref !== "string" ||
		!REMOTE_TAB_REF_RE.test(parsed.ref) ||
		typeof parsed.livePid !== "number" ||
		!Number.isSafeInteger(parsed.livePid) ||
		parsed.livePid <= 0
	) {
		return {
			ok: false,
			slug: "io",
			message: describeCreateFailure(parsed?.code),
			exitCode: 1,
		};
	}

	const ref = parsed.ref;
	const livePid = parsed.livePid;
	const liveBirth = processBirthToken(livePid);
	const matchInput = {
		canonicalCwd,
		livePid,
		liveBirth,
		ref,
		resumeId,
		priorLiveIds,
		launchStartedAt,
	};
	const deadline = Date.now() + STARTUP_BIND_TIMEOUT_MS;
	let bound: LiveSessionView | null = null;
	let exitedEarly = false;
	while (Date.now() < deadline) {
		bound = matchBoundLiveSession(matchInput);
		if (bound !== null) break;
		if (!processAlive(livePid)) {
			// Check once more after exit in case the launcher exec/reparented before writing its live record.
			bound = matchBoundLiveSession(matchInput);
			exitedEarly = bound === null;
			break;
		}
		await sleep(STARTUP_POLL_INTERVAL_MS);
	}

	if (bound === null) {
		const ended = await runRemoteTab(["end", ref, "--json"]).catch(() => null);
		if (ended === null || ended.exitCode !== 0) {
			const { finalizeManagedRemoteTabForOwner } = await import("../lib/herdr/remote-tab-host.js");
			await finalizeManagedRemoteTabForOwner(ref, { host: hostname(), pid: livePid, birth: liveBirth }).catch(() => {
				// Best-effort cleanup so a failed startup bind does not leave an orphan host session.
			});
		}
		return {
			ok: false,
			slug: "io",
			message: exitedEarly
				? "The PanCode session exited before it finished starting."
				: "The PanCode session did not finish starting in time.",
			exitCode: 1,
		};
	}

	const started = buildStartedRecord(bound, ref);
	if (requestId !== null && receiptPath !== null) {
		sweepExpiredStartReceipts(receiptPath);
		const receipt: StartReceipt = {
			schema: 1,
			requestId,
			cwd: canonicalCwd,
			resumeId,
			sessionId: started.id,
			hostRef: ref,
			host: started.host,
			pid: started.pid,
			surface: started.surface,
			startedAt: started.startedAt,
		};
		safeResourceWrite(receiptPath, `${JSON.stringify(receipt)}\n`, { mode: 0o600, durable: true });
	}
	return { ok: true, deduplicated: false, session: started };
}

export async function startHostSession(options: {
	cwd: string;
	resume?: string;
	requestId?: string;
}): Promise<HostStartResult> {
	const dir = canonicalExistingDir(options.cwd);
	if (!dir.ok) return { ok: false, slug: "usage", message: dir.error, exitCode: 2 };
	let resumeId: string | null = null;
	if (options.resume !== undefined) {
		try {
			assertSafeId(options.resume, "session");
			resumeId = options.resume;
		} catch (error) {
			return {
				ok: false,
				slug: "usage",
				message: error instanceof Error ? error.message : String(error),
				exitCode: 2,
			};
		}
	}
	let requestId: string | null = null;
	if (options.requestId !== undefined) {
		if (!REQUEST_ID_RE.test(options.requestId)) {
			return {
				ok: false,
				slug: "usage",
				message: "--request-id must contain 1-128 printable ASCII characters without spaces",
				exitCode: 2,
			};
		}
		requestId = options.requestId;
	}
	if (requestId === null) {
		return performHostStart({ canonicalCwd: dir.cwd, resumeId, requestId: null, receiptPath: null });
	}
	const receiptPath = receiptPathFor(requestId);
	return withStateFileLock(
		receiptPath,
		() => performHostStart({ canonicalCwd: dir.cwd, resumeId, requestId, receiptPath }),
		{ timeoutMs: STARTUP_BIND_TIMEOUT_MS + REMOTE_TAB_CLI_TIMEOUT_MS, note: `session start ${requestId}` },
	);
}

export function liveOwnerControl(
	live: LiveSessionView | null,
	owner: { host: string; pid: number; birth: string | null } | null,
): HostSessionControl | null {
	if (live !== null) {
		return {
			surface: live.record.surface,
			host: live.record.host,
			pid: live.record.pid,
			owner: ownerOnThisHost(live),
		};
	}
	if (owner !== null) {
		return {
			surface: "process",
			host: owner.host,
			pid: owner.pid,
			owner: hostOwnerState(owner),
		};
	}
	return null;
}
