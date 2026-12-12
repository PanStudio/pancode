// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanTerm workspace recovery helpers: direct-pane eligibility, path/id validation, and the serialized live
 * `workspace-bind` reporter owned by the attended PanCode session.
 */

import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { startedUnderPancodeAgent } from "../../core/agent-environment.js";
import { detectEditorTerminal } from "../../core/editor-terminal.js";
import { isSafeId } from "../../core/safe-id.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import { bindPantermWorkspace, isPantermControlAvailable, PANTERM_PANE_ENV } from "./control.js";
import type { PantermControlResult, PantermWorkspaceTarget } from "./control-types.js";

const DECIMAL_PANE_ID = /^\d+$/u;
const CONTROL_CHAR = /\p{Cc}/u;
const MAX_WORKSPACE_CWD_BYTES = 4096;
const MAX_WORKSPACE_SESSION_BYTES = 256;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Own decimal PanTerm pane id when this process is directly hosted in PanTerm, outside multiplexers, remote shells,
 * editor terminals, herdr, and nested PanCode sessions. Never falls back to `PANTERM_TAB`.
 */
export function directPantermWorkspacePaneId(env: NodeJS.ProcessEnv = process.env): string | null {
	if (!isPantermControlAvailable(env)) return null;
	if (startedUnderPancodeAgent(env)) return null;
	if (env.TMUX || env.ZELLIJ || env.STY) return null;
	if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return null;
	if (detectEditorTerminal(env) !== null) return null;
	const raw = env[PANTERM_PANE_ENV];
	return typeof raw === "string" && DECIMAL_PANE_ID.test(raw) ? raw : null;
}

export type WorkspaceTargetPathValidation =
	| {
			readonly ok: true;
			readonly rawCwd: string;
			readonly realCwd: string;
			readonly session: string;
	  }
	| {
			readonly ok: false;
			readonly message: string;
	  };

/**
 * Validate a `workspace-target` reply before any session lookup or `chdir`: raw and canonical paths must be absolute,
 * accessible directories within 4096 UTF-8 bytes with no control characters, and a nonempty session id must pass
 * `isSafeId` within 256 UTF-8 bytes with no control characters.
 */
export function validateWorkspaceTargetPaths(target: PantermWorkspaceTarget): WorkspaceTargetPathValidation {
	const { cwd: rawCwd, session } = target;
	if (rawCwd.length === 0) return { ok: false, message: "Saved workspace target is missing its folder path." };
	if (CONTROL_CHAR.test(rawCwd)) {
		return { ok: false, message: "Saved workspace folder path contains control characters." };
	}
	if (Buffer.byteLength(rawCwd, "utf8") > MAX_WORKSPACE_CWD_BYTES) {
		return { ok: false, message: "Saved workspace folder path exceeds the 4096-byte limit." };
	}
	if (!isAbsolute(rawCwd)) {
		return { ok: false, message: "Saved workspace folder must be an absolute path." };
	}
	if (CONTROL_CHAR.test(session)) {
		return { ok: false, message: "Saved workspace session ID contains control characters." };
	}
	if (Buffer.byteLength(session, "utf8") > MAX_WORKSPACE_SESSION_BYTES) {
		return { ok: false, message: "Saved workspace session ID exceeds the 256-byte limit." };
	}
	if (session.length > 0 && !isSafeId(session)) {
		return { ok: false, message: "Saved workspace session ID is invalid." };
	}
	let realCwd: string;
	try {
		realCwd = realpathSync(rawCwd);
	} catch (error) {
		return { ok: false, message: `Saved workspace folder is unavailable: ${errorText(error)}` };
	}
	if (
		realCwd.length === 0 ||
		!isAbsolute(realCwd) ||
		CONTROL_CHAR.test(realCwd) ||
		Buffer.byteLength(realCwd, "utf8") > MAX_WORKSPACE_CWD_BYTES
	) {
		return { ok: false, message: "Saved workspace folder resolves to an invalid path." };
	}
	try {
		if (!statSync(realCwd).isDirectory()) {
			return { ok: false, message: "Saved workspace folder is not a directory." };
		}
		accessSync(realCwd, constants.R_OK | constants.X_OK);
	} catch (error) {
		return { ok: false, message: `Saved workspace folder is not accessible: ${errorText(error)}` };
	}
	return { ok: true, rawCwd, realCwd, session };
}

/** Validate and canonicalize a target before sending `workspace-bind`; returns null when invalid or inaccessible. */
function validateWorkspaceBindTarget(cwd: string, session: string): PantermWorkspaceTarget | null {
	const checked = validateWorkspaceTargetPaths({ cwd, session });
	return checked.ok ? { cwd: checked.realCwd, session: checked.session } : null;
}

function sameTarget(a: PantermWorkspaceTarget, b: PantermWorkspaceTarget): boolean {
	return a.cwd === b.cwd && a.session === b.session;
}

export interface PantermWorkspaceReporterDeps {
	readonly paneId: string;
	readonly bus: TelemetryHub;
	readonly getCurrentTarget: () => PantermWorkspaceTarget | null;
	readonly initialBind: PantermWorkspaceTarget | null;
	readonly onWarn: (message: string) => void;
	readonly env?: NodeJS.ProcessEnv;
	readonly bind?: (paneId: string, target: PantermWorkspaceTarget) => Promise<PantermControlResult>;
}

export interface PantermWorkspaceReporter {
	flush(): Promise<void>;
	dispose(): void;
}

/**
 * Serializes `workspace-bind` updates for one directly hosted PanTerm pane after startup succeeds and on every
 * subsequent `session.created` or `session.reattached`. Never throws or terminates live work on bind failure.
 */
export function createPantermWorkspaceReporter(deps: PantermWorkspaceReporterDeps): PantermWorkspaceReporter {
	const bind =
		deps.bind ??
		((paneId: string, target: PantermWorkspaceTarget) =>
			bindPantermWorkspace(paneId, target, deps.env !== undefined ? { env: deps.env } : {}));
	let stopped = false;
	let desired: PantermWorkspaceTarget | null = null;
	let acked: PantermWorkspaceTarget | null = null;
	let inFlight: Promise<void> | null = null;
	let lastWarnedError: string | null = null;

	const warnStale = (detail: string): void => {
		if (stopped || lastWarnedError === detail) return;
		lastWarnedError = detail;
		try {
			deps.onWarn(`Window workspace recovery may be stale: ${detail}.`);
		} catch {
			// A broken notice sink must not interrupt live session work.
		}
	};

	const pump = (): void => {
		if (inFlight !== null || stopped || desired === null) return;
		const run = (async () => {
			while (!stopped && desired !== null) {
				const next = desired;
				desired = null;
				if (acked !== null && sameTarget(acked, next)) continue;
				const result = await bind(deps.paneId, next);
				if (result.ok) {
					acked = next;
					lastWarnedError = null;
				} else {
					warnStale(result.error);
				}
			}
		})().finally(() => {
			if (inFlight === run) inFlight = null;
			if (!stopped && desired !== null) pump();
		});
		inFlight = run;
	};

	const schedule = (target: PantermWorkspaceTarget | null): void => {
		if (stopped || target === null) return;
		const valid = validateWorkspaceBindTarget(target.cwd, target.session);
		if (valid === null) return;
		if (desired !== null && sameTarget(desired, valid)) return;
		if (desired === null && inFlight === null && acked !== null && sameTarget(acked, valid)) return;
		desired = valid;
		pump();
	};

	const onSessionChange = (): void => {
		schedule(deps.getCurrentTarget());
	};

	const unsubscribers = [
		deps.bus.subscribe("session.created", onSessionChange),
		deps.bus.subscribe("session.reattached", onSessionChange),
	];

	if (deps.initialBind !== null) schedule(deps.initialBind);

	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		desired = null;
		for (const unsubscribe of unsubscribers) unsubscribe();
	};

	return {
		async flush(): Promise<void> {
			stop();
			if (inFlight !== null) {
				await inFlight.catch(() => {
					// Bind failures are already warned and must not block clean shutdown.
				});
			}
		},
		dispose(): void {
			stop();
		},
	};
}
