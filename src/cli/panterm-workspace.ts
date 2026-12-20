// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pre-boot PanTerm workspace recovery resolution for attended interactive launches.
 * Queries `workspace-target` once before project or session selection, validates paths and exact member IDs before
 * use, and turns any refusal or transport error into one plain notice with ordinary startup and no later binds.
 */

import { spawn } from "node:child_process";
import {
	bindPantermWorkspaceHost,
	queryPantermWorkspaceTarget,
	workspaceTargetSyntaxError,
} from "../lib/panterm/control.js";
import { directPantermWorkspacePaneId, validateWorkspaceTargetPaths } from "../lib/panterm/workspace-recovery.js";

type StartupPantermWorkspace =
	| { readonly kind: "ineligible" }
	| { readonly kind: "unresolved"; readonly notice: string }
	| { readonly kind: "ordinary"; readonly paneId: string }
	| { readonly kind: "invalid"; readonly message: string }
	| {
			readonly kind: "target";
			readonly paneId: string;
			readonly realCwd: string;
			readonly session: string;
			readonly notice?: string;
	  }
	| {
			readonly kind: "attach";
			readonly paneId: string;
			readonly realCwd: string;
			readonly session: string;
	  }
	| {
			readonly kind: "host";
			readonly paneId: string;
			readonly host: string;
			readonly cwd: string;
			readonly session: string;
	  };

/**
 * Resolve PanTerm's saved workspace target for this attended pane before any folder, Home, `last-project`, restart,
 * or `--resume` selection runs.
 */
export async function resolveStartupPantermWorkspace(
	env: NodeJS.ProcessEnv = process.env,
): Promise<StartupPantermWorkspace> {
	const paneId = directPantermWorkspacePaneId(env);
	if (paneId === null) return { kind: "ineligible" };

	const reply = await queryPantermWorkspaceTarget(paneId, { env });
	if (!reply.ok) {
		if (reply.kind === "invalid-reply") {
			return {
				kind: "invalid",
				message: `Saved workspace target reply had ${reply.fieldCount} fields instead of 0, 2 or 3.`,
			};
		}
		return {
			kind: "unresolved",
			notice: "Window workspace recovery is unavailable for this pane; continuing ordinary startup.",
		};
	}
	if (reply.target === null) {
		return { kind: "ordinary", paneId };
	}

	if (reply.target.host !== undefined) {
		const syntaxError = workspaceTargetSyntaxError(reply.target);
		if (syntaxError !== null) {
			return { kind: "invalid", message: syntaxError };
		}
		return {
			kind: "host",
			paneId,
			host: reply.target.host,
			cwd: reply.target.cwd,
			session: reply.target.session,
		};
	}

	const checkedPaths = validateWorkspaceTargetPaths(reply.target);
	if (!checkedPaths.ok) {
		return { kind: "invalid", message: checkedPaths.message };
	}

	if (checkedPaths.session.length > 0) {
		const [{ attachSocketReady }, { validateReadableSessionForHome }, { liveSessionRefusal, sessionLiveOwner }] =
			await Promise.all([
				import("../domains/attach/index.js"),
				import("../domains/session/history.js"),
				import("../lib/heartbeat/live-owner.js"),
			]);
		const checkedSession = validateReadableSessionForHome(
			checkedPaths.session,
			checkedPaths.realCwd,
			checkedPaths.rawCwd,
		);
		if (!checkedSession.ok) {
			if (!checkedSession.unreadable && checkedSession.message === "Session is no longer available.") {
				return {
					kind: "target",
					paneId,
					realCwd: checkedPaths.realCwd,
					session: "",
					notice: `Previous session ${checkedPaths.session} ended; opened ${checkedPaths.realCwd} ready for a new session.`,
				};
			}
			return { kind: "invalid", message: checkedSession.message };
		}
		const owner = sessionLiveOwner(checkedSession.meta);
		if (owner !== null) {
			if (attachSocketReady(checkedPaths.session)) {
				return {
					kind: "attach",
					paneId,
					realCwd: checkedPaths.realCwd,
					session: checkedPaths.session,
				};
			}
			return { kind: "invalid", message: liveSessionRefusal(checkedPaths.session, owner) };
		}
	}

	return {
		kind: "target",
		paneId,
		realCwd: checkedPaths.realCwd,
		session: checkedPaths.session,
	};
}

/**
 * Reattach a restored PanTerm fleet-host tab to its keep-alive tmux session over the hardened user-settings SSH plan.
 * Leaves the pane unbound on unreachable hosts so PanTerm keeps the diagnostic and offers Retry (Enter).
 */
export async function reattachSavedHostTab(
	target: {
		readonly paneId: string;
		readonly host: string;
		readonly cwd: string;
		readonly session: string;
	},
	env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
	const { planHostTab, probeHostTab } = await import("../domains/dispatch/index.js");
	const name = target.session.startsWith("pc-") ? target.session.slice(3) : target.session;
	const planned = planHostTab(target.host, {
		name,
		...(target.cwd.length > 0 ? { cwd: target.cwd } : {}),
	});
	if (!planned.ok) {
		process.stderr.write(
			`pancode: cannot reconnect to fleet host '${target.host}' (${target.session}): ${planned.error}\n`,
		);
		return 1;
	}
	const probed = await probeHostTab(planned.tab.endpoint, planned.tab.name);
	if (!probed.ok) {
		process.stderr.write(
			`pancode: fleet host '${target.host}' is currently unreachable (${probed.error}). Check the connection and press Enter to retry.\n`,
		);
		return 1;
	}
	if (probed.state === "absent") {
		process.stderr.write(
			`Previous session ${target.session} on ${target.host} ended; starting a fresh session on ${target.host}.\n`,
		);
	}
	await bindPantermWorkspaceHost(
		target.paneId,
		{ host: target.host, cwd: target.cwd, session: `pc-${planned.tab.name}` },
		{ env },
	).catch(() => undefined);
	const [program, ...args] = planned.tab.argv;
	if (program === undefined) {
		process.stderr.write(`pancode: cannot reconnect to fleet host '${target.host}': empty ssh command\n`);
		return 1;
	}
	return await new Promise<number>((resolve) => {
		const child = spawn(program, args, { stdio: "inherit", shell: false, env });
		child.once("error", (error) => {
			const detail = error instanceof Error ? error.message : String(error);
			process.stderr.write(`pancode: failed to start ssh for fleet host '${target.host}': ${detail}\n`);
			resolve(1);
		});
		child.once("close", (code, signal) => {
			if (code !== null) resolve(code);
			else resolve(signal !== null ? 128 : 1);
		});
	});
}
