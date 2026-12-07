// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { makeDirectorySync } from "./make-directory.js";
import { processBirthToken, processIdentityAlive } from "./process-identity.js";
import { pancodeStateDir } from "./xdg.js";

const HOST_HASH = /^pancode-[0-9a-f]{12}$/u;
const APPROVAL_TOKEN_RE = /^[0-9a-f-]{36}$/u;
const APPROVAL_FILE_RE = /^approved-[0-9a-f-]{36}\.json(?:\.claimed-\d+)?$/u;

/** Lifetime of a one-shot broad-workspace approval handed from launcher to newly spawned PanCode pane. */
const APPROVED_WORKSPACE_TTL_MS = 30_000;

/**
 * Env marker set by PanCode's own private-host launcher so child-command socket
 * isolation keys on launcher provenance rather than socket filename alone.
 */
export const PANCODE_PRIVATE_HOST_ENV = "PANCODE_PRIVATE_PANE_HOST";

/**
 * True when a pane host socket path is one of PanCode's own hosts, on either
 * layout: POSIX `<runtime>/pancode-<hash>.sock`, Windows
 * `<herdr config>/sessions/pancode-<hash>/herdr.sock`. Both separators are
 * accepted so a Windows path is recognised from tests on any host.
 */
export function isPancodeHostSocket(socketPath: string | undefined): socketPath is string {
	if (!socketPath) return false;
	const normalized = socketPath.replace(/\\/gu, "/");
	const name = basename(normalized);
	if (name.endsWith(".sock") && HOST_HASH.test(name.slice(0, -".sock".length))) return true;
	return name === "herdr.sock" && HOST_HASH.test(basename(dirname(normalized)));
}

/**
 * One-shot handover variable carrying a single-use token for a broad workspace the outer launcher explicitly
 * approved (on the home screen or workspace prompt) for the PanCode pane it just started. Always deleted on read.
 */
export const APPROVED_WORKSPACE_ENV = "PANCODE_APPROVED_WORKSPACE";

function normalizeSocketPath(socketPath: string): string {
	return socketPath.replace(/\\/gu, "/");
}

/**
 * Resolve `<stateDir>/mux` only when `mux` is a real directory (never a symlink) whose realpath stays strictly
 * inside `stateDir`. Returns null when missing (with `create: false`) or when symlink containment is violated.
 */
function ensureContainedMuxDir(stateDir: string, create: boolean): string | null {
	if (create) makeDirectorySync(stateDir, 0o700);
	let realState: string;
	try {
		if (!statSync(stateDir).isDirectory()) return null;
		realState = realpathSync(stateDir);
	} catch {
		return null;
	}
	const muxDir = join(realState, "mux");
	try {
		const info = lstatSync(muxDir);
		if (info.isSymbolicLink() || !info.isDirectory()) return null;
	} catch (error) {
		if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") return null;
		try {
			mkdirSync(muxDir, { mode: 0o700 });
		} catch (mkdirErr) {
			if ((mkdirErr as NodeJS.ErrnoException).code !== "EEXIST") return null;
		}
		try {
			const info = lstatSync(muxDir);
			if (info.isSymbolicLink() || !info.isDirectory()) return null;
		} catch {
			return null;
		}
	}
	try {
		return realpathSync(muxDir) === muxDir ? muxDir : null;
	} catch {
		return null;
	}
}

function sweepExpiredApprovalTokens(muxDir: string, now: number): void {
	let entries: string[];
	try {
		entries = readdirSync(muxDir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (!APPROVAL_FILE_RE.test(name)) continue;
		const full = join(muxDir, name);
		try {
			const info = lstatSync(full);
			if (info.isSymbolicLink() || !info.isFile()) continue;
			const parsed = JSON.parse(readFileSync(full, "utf8")) as { expiresAt?: unknown };
			const expired = typeof parsed.expiresAt !== "number" || !Number.isFinite(parsed.expiresAt) || now > parsed.expiresAt;
			if (expired) rmSync(full, { force: true });
		} catch {
			// Best-effort sweep of expired or unreadable stale tokens.
		}
	}
}

export interface IssueApprovedWorkspaceOptions {
	stateDir?: string;
	/** Exact private pane host socket path the newly created pane belongs to. */
	socketPath: string;
	ttlMs?: number;
	now?: number;
	launcher?: { host: string; pid: number; birthToken: string | null };
}

/**
 * Issue a short-lived, one-shot workspace approval token in `<state>/mux/` bound to `canonicalCwd`, the private
 * pane host `socketPath`, and the issuing launcher process. Issued only when creating a new workspace pane, never on
 * reattach. Call `cleanup()` on launch failure or exit so unconsumed tokens never linger.
 */
export function issueApprovedWorkspaceToken(
	canonicalCwd: string,
	options: IssueApprovedWorkspaceOptions,
): { token: string; cleanup: () => void } {
	const stateDir = options.stateDir ?? pancodeStateDir();
	const now = options.now ?? Date.now();
	const ttlMs = options.ttlMs ?? APPROVED_WORKSPACE_TTL_MS;
	const muxDir = ensureContainedMuxDir(stateDir, true);
	if (muxDir === null) throw new Error("PanCode state/mux directory failed symlink containment check.");
	sweepExpiredApprovalTokens(muxDir, now);
	const token = randomUUID();
	const file = join(muxDir, `approved-${token}.json`);
	const launcher = options.launcher ?? {
		host: hostname(),
		pid: process.pid,
		birthToken: processBirthToken(process.pid),
	};
	const payload = {
		cwd: canonicalCwd,
		socketPath: normalizeSocketPath(options.socketPath),
		expiresAt: now + ttlMs,
		launcherHost: launcher.host,
		launcherPid: launcher.pid,
		launcherBirth: launcher.birthToken,
	};
	writeFileSync(file, `${JSON.stringify(payload)}\n`, { mode: 0o600, flag: "wx" });
	return {
		token,
		cleanup: () => {
			try {
				rmSync(file, { force: true });
			} catch {
				// Already consumed by the child or removed.
			}
		},
	};
}

/**
 * Consume the one-shot workspace approval handed by the outer launcher. Always deletes `PANCODE_APPROVED_WORKSPACE`
 * from `env` so neither child processes nor later launches inherit it, verifies `<state>/mux` symlink containment,
 * atomically claims and deletes the backing token file, and checks private-host launcher provenance, socket binding,
 * canonical cwd, TTL expiry, and live issuer identity.
 */
export function consumeApprovedWorkspaceToken(
	canonicalCwd: string | null,
	options: { insidePaneHost: boolean; terminalLease: boolean; stateDir?: string; now?: number },
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const token = env[APPROVED_WORKSPACE_ENV];
	Reflect.deleteProperty(env, APPROVED_WORKSPACE_ENV);
	if (
		canonicalCwd === null ||
		!token ||
		!APPROVAL_TOKEN_RE.test(token) ||
		!options.insidePaneHost ||
		!options.terminalLease ||
		!isLaunchedInPancodePaneHost(env)
	) {
		return false;
	}
	const stateDir = options.stateDir ?? pancodeStateDir();
	const muxDir = ensureContainedMuxDir(stateDir, false);
	if (muxDir === null) return false;
	const file = join(muxDir, `approved-${token}.json`);
	try {
		const info = lstatSync(file);
		if (info.isSymbolicLink() || !info.isFile()) return false;
	} catch {
		return false;
	}
	// Atomic rename before read guarantees at most one process ever consumes the token.
	const claimed = join(muxDir, `approved-${token}.claimed-${process.pid}`);
	try {
		renameSync(file, claimed);
	} catch {
		return false;
	}
	try {
		const claimedInfo = lstatSync(claimed);
		if (claimedInfo.isSymbolicLink() || !claimedInfo.isFile()) return false;
		const parsed = JSON.parse(readFileSync(claimed, "utf8")) as {
			cwd?: unknown;
			socketPath?: unknown;
			expiresAt?: unknown;
			launcherHost?: unknown;
			launcherPid?: unknown;
			launcherBirth?: unknown;
		};
		const now = options.now ?? Date.now();
		if (parsed.cwd !== canonicalCwd) return false;
		if (
			typeof parsed.socketPath !== "string" ||
			normalizeSocketPath(parsed.socketPath) !== normalizeSocketPath(env.HERDR_SOCKET_PATH)
		) {
			return false;
		}
		if (typeof parsed.expiresAt !== "number" || !Number.isFinite(parsed.expiresAt) || now > parsed.expiresAt) {
			return false;
		}
		if (
			typeof parsed.launcherHost !== "string" ||
			typeof parsed.launcherPid !== "number" ||
			!Number.isSafeInteger(parsed.launcherPid) ||
			parsed.launcherPid <= 0
		) {
			return false;
		}
		const alive = processIdentityAlive({
			host: parsed.launcherHost,
			pid: parsed.launcherPid,
			birthToken: typeof parsed.launcherBirth === "string" ? parsed.launcherBirth : null,
		});
		return alive !== false;
	} catch {
		return false;
	} finally {
		try {
			rmSync(claimed, { force: true });
		} catch {
			// Best-effort cleanup of claimed token file.
		}
	}
}

/** True when this process sits in a pane of PanCode's own pane host. */
export function isInsidePancodePaneHost(
	env: Readonly<Record<string, string | undefined>> = process.env,
): env is Readonly<Record<string, string | undefined>> & { readonly HERDR_SOCKET_PATH: string } {
	return env.HERDR_ENV === "1" && isPancodeHostSocket(env.HERDR_SOCKET_PATH);
}

/**
 * True when this process carries PanCode's private-host launcher provenance
 * alongside a live PanCode host socket. Used to scope child tool socket
 * redirection without keying on socket filename alone.
 */
export function isLaunchedInPancodePaneHost(
	env: Readonly<Record<string, string | undefined>> = process.env,
): env is Readonly<Record<string, string | undefined>> & { readonly HERDR_SOCKET_PATH: string } {
	return env[PANCODE_PRIVATE_HOST_ENV] === "1" && isInsidePancodePaneHost(env);
}

/**
 * Non-existent socket path inside a PanCode private host's own runtime/session
 * directory. Tool commands spawned from inside PanCode's private host inherit
 * this as `HERDR_SOCKET_PATH` so a bare `herdr` cannot fall back to the
 * operator's default outer socket, while creating no directory under tmpdir()
 * and never matching {@link isPancodeHostSocket}.
 */
export function disabledToolHerdrSocket(hostSocketPath: string): string {
	const win = hostSocketPath.includes("\\");
	const normalized = hostSocketPath.replace(/\\/gu, "/");
	const name = basename(normalized);
	const dir = dirname(normalized);
	const suffix =
		name.endsWith(".sock") && HOST_HASH.test(name.slice(0, -".sock".length))
			? `${name.slice("pancode-".length, -".sock".length)}/none/tool.sock`
			: "none/tool.sock";
	const joined = dir === "/" ? `/${suffix}` : `${dir}/${suffix}`;
	return win ? joined.replaceAll("/", "\\") : joined;
}

/** Coordinates of an operator's outer herdr pane (outside PanCode's own private pane host). */
export interface OuterHerdrCoords {
	readonly socketPath: string;
	readonly paneId: string;
}

/** Non-null when this process sits in an operator's herdr pane rather than PanCode's own private host. */
export function outerHerdrCoords(
	env: Readonly<Record<string, string | undefined>> = process.env,
): OuterHerdrCoords | null {
	if (env.HERDR_ENV !== "1") return null;
	const socketPath = env.HERDR_SOCKET_PATH;
	const paneId = env.HERDR_PANE_ID;
	if (!socketPath || !paneId) return null;
	if (isPancodeHostSocket(socketPath)) return null;
	return { socketPath, paneId };
}
