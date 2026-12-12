// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanTerm workspace recovery helpers: direct-pane eligibility, path/id validation, and the serialized live
 * `workspace-bind` reporter owned by the attended PanCode session.
 */

import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { startedUnderPancodeAgent } from "../../core/agent-environment.js";
import { detectEditorTerminal } from "../../core/editor-terminal.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import {
	bindPantermWorkspace,
	isPantermControlAvailable,
	isPantermDecimalPaneId,
	PANTERM_PANE_ENV,
	workspaceTargetSyntaxError,
} from "./control.js";
import type { PantermControlResult, PantermWorkspaceTarget } from "./control-types.js";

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
	return typeof raw === "string" && isPantermDecimalPaneId(raw) ? raw : null;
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
 * Validate a `workspace-target` or `workspace-bind` target before any lookup, `chdir`, or send: raw and canonical
 * paths must be absolute, accessible directories within 4096 UTF-8 bytes with no control characters, and a nonempty
 * session id must pass `isSafeId` within 256 UTF-8 bytes with no control characters.
 */
export function validateWorkspaceTargetPaths(target: PantermWorkspaceTarget): WorkspaceTargetPathValidation {
	const syntaxError = workspaceTargetSyntaxError(target);
	if (syntaxError !== null) return { ok: false, message: syntaxError };

	let realCwd: string;
	try {
		realCwd = realpathSync(target.cwd);
	} catch (error) {
		return { ok: false, message: `Saved workspace folder is unavailable: ${errorText(error)}` };
	}
	const canonicalError = workspaceTargetSyntaxError({ cwd: realCwd, session: target.session });
	if (canonicalError !== null) {
		return { ok: false, message: `Saved workspace folder resolves to an invalid path: ${canonicalError}` };
	}
	try {
		if (!statSync(realCwd).isDirectory()) {
			return { ok: false, message: "Saved workspace folder is not a directory." };
		}
		accessSync(realCwd, constants.R_OK | constants.X_OK);
	} catch (error) {
		return { ok: false, message: `Saved workspace folder is not accessible: ${errorText(error)}` };
	}
	return { ok: true, rawCwd: target.cwd, realCwd, session: target.session };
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
}

/**
 * Serializes every accepted `workspace-bind` update for one directly hosted PanTerm pane on a FIFO promise chain,
 * starting with `initialBind` and continuing on every `session.created` or `session.reattached`. Detaches on `flush`
 * without discarding already-accepted updates and awaits the chain tail. Never throws or terminates live work.
 */
export function createPantermWorkspaceReporter(deps: PantermWorkspaceReporterDeps): PantermWorkspaceReporter {
	const bind =
		deps.bind ??
		((paneId: string, target: PantermWorkspaceTarget) =>
			bindPantermWorkspace(paneId, target, deps.env !== undefined ? { env: deps.env } : {}));
	let detached = false;
	let tail: Promise<void> | null = null;
	let lastWarnedError: string | null = null;

	const warnStale = (detail: string): void => {
		if (lastWarnedError === detail) return;
		lastWarnedError = detail;
		try {
			deps.onWarn(`Window workspace recovery may be stale: ${detail}.`);
		} catch {
			// A broken notice sink must not interrupt live session work.
		}
	};

	const sendOne = async (valid: PantermWorkspaceTarget): Promise<void> => {
		try {
			const result = await bind(deps.paneId, valid);
			if (result.ok) lastWarnedError = null;
			else warnStale(result.error);
		} catch (error) {
			warnStale(errorText(error));
		}
	};

	const enqueue = (target: PantermWorkspaceTarget | null): void => {
		if (detached || target === null) return;
		const checked = validateWorkspaceTargetPaths(target);
		if (!checked.ok) {
			warnStale(checked.message);
			return;
		}
		const valid: PantermWorkspaceTarget = { cwd: checked.realCwd, session: checked.session };
		const next: Promise<void> = (tail === null ? sendOne(valid) : tail.then(() => sendOne(valid))).finally(() => {
			if (tail === next) tail = null;
		});
		tail = next;
	};

	const onSessionChange = (): void => {
		enqueue(deps.getCurrentTarget());
	};

	const unsubscribers = [
		deps.bus.subscribe("session.created", onSessionChange),
		deps.bus.subscribe("session.reattached", onSessionChange),
	];

	if (deps.initialBind !== null) enqueue(deps.initialBind);

	return {
		flush(): Promise<void> {
			if (!detached) {
				detached = true;
				for (const unsubscribe of unsubscribers) unsubscribe();
			}
			return tail ?? Promise.resolve();
		},
	};
}
