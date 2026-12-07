// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { makeDirectorySync } from "./make-directory.js";
import { pancodeStateDir } from "./xdg.js";

const HOST_HASH = /^pancode-[0-9a-f]{12}$/u;
const APPROVAL_TOKEN_RE = /^[0-9a-f-]{36}$/u;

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

function approvalTokenPath(token: string, stateDir: string): string {
	return join(stateDir, "mux", `approved-${token}.json`);
}

/**
 * Issue a one-shot workspace approval token in `<state>/mux/` bound to `canonicalCwd`.
 * Callers pass `token` through `PANCODE_APPROVED_WORKSPACE` to the pane they launch and call `cleanup()` once
 * the launch settles so an unconsumed token never lingers.
 */
export function issueApprovedWorkspaceToken(
	canonicalCwd: string,
	stateDir: string = pancodeStateDir(),
): { token: string; cleanup: () => void } {
	const token = randomUUID();
	const dir = join(stateDir, "mux");
	makeDirectorySync(dir, 0o700);
	const file = approvalTokenPath(token, stateDir);
	writeFileSync(file, `${JSON.stringify({ cwd: canonicalCwd })}\n`, { mode: 0o600, flag: "wx" });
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
 * from `env` so neither child processes nor later launches inherit it, and atomically claims and deletes the backing
 * token file so it cannot be forged or replayed (including across persistent pane shells on Windows). Returns true
 * only when inside PanCode's own pane host with an interactive terminal lease and the token matches `canonicalCwd`.
 */
export function consumeApprovedWorkspaceToken(
	canonicalCwd: string | null,
	options: { insidePaneHost: boolean; terminalLease: boolean; stateDir?: string },
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const token = env[APPROVED_WORKSPACE_ENV];
	Reflect.deleteProperty(env, APPROVED_WORKSPACE_ENV);
	if (
		canonicalCwd === null ||
		!token ||
		!APPROVAL_TOKEN_RE.test(token) ||
		!options.insidePaneHost ||
		!options.terminalLease
	) {
		return false;
	}
	const stateDir = options.stateDir ?? pancodeStateDir();
	const file = approvalTokenPath(token, stateDir);
	// Atomic rename before read guarantees at most one process ever consumes the token.
	const claimed = `${file}.claimed-${process.pid}`;
	try {
		renameSync(file, claimed);
	} catch {
		return false;
	}
	try {
		const parsed = JSON.parse(readFileSync(claimed, "utf8")) as { cwd?: unknown };
		return parsed.cwd === canonicalCwd;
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
