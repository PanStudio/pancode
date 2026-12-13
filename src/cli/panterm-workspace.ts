// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pre-boot PanTerm workspace recovery resolution for attended interactive launches.
 * Queries `workspace-target` once before project or session selection, validates paths and exact member IDs before
 * use, and turns any refusal or transport error into one plain notice with ordinary startup and no later binds.
 */

import { PANTERM_REMOTE_ENV, queryPantermWorkspaceTarget } from "../lib/panterm/control.js";
import { directPantermWorkspacePaneId, validateWorkspaceTargetPaths } from "../lib/panterm/workspace-recovery.js";

export type StartupPantermWorkspace =
	| { readonly kind: "ineligible" }
	| { readonly kind: "unresolved"; readonly notice: string }
	| { readonly kind: "ordinary"; readonly paneId: string }
	| { readonly kind: "invalid"; readonly message: string }
	| {
			readonly kind: "target";
			readonly paneId: string;
			readonly realCwd: string;
			readonly session: string;
	  };

/**
 * Resolve PanTerm's saved workspace target for this attended pane before any folder, Home, `last-project`, restart,
 * or `--resume` selection runs.
 */
export async function resolveStartupPantermWorkspace(
	env: NodeJS.ProcessEnv = process.env,
): Promise<StartupPantermWorkspace> {
	// Marked remote panes must never query local `workspace-target` or fall back to local workspace recovery.
	if (Object.hasOwn(env, PANTERM_REMOTE_ENV) && env[PANTERM_REMOTE_ENV] !== undefined) {
		return { kind: "invalid", message: "marked remote tab pane cannot use local workspace recovery" };
	}
	const paneId = directPantermWorkspacePaneId(env);
	if (paneId === null) return { kind: "ineligible" };

	const reply = await queryPantermWorkspaceTarget(paneId, { env });
	if (!reply.ok) {
		if (reply.kind === "invalid-reply") {
			return {
				kind: "invalid",
				message: `Saved workspace target reply had ${reply.fieldCount} fields instead of 0 or 2.`,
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

	const checkedPaths = validateWorkspaceTargetPaths(reply.target);
	if (!checkedPaths.ok) {
		return { kind: "invalid", message: checkedPaths.message };
	}

	if (checkedPaths.session.length > 0) {
		const [{ validateReadableSessionForHome }, { liveSessionRefusal, sessionLiveOwner }] = await Promise.all([
			import("../domains/session/history.js"),
			import("../lib/heartbeat/live-owner.js"),
		]);
		const checkedSession = validateReadableSessionForHome(
			checkedPaths.session,
			checkedPaths.realCwd,
			checkedPaths.rawCwd,
		);
		if (!checkedSession.ok) {
			return { kind: "invalid", message: checkedSession.message };
		}
		const owner = sessionLiveOwner(checkedSession.meta);
		if (owner !== null) {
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
