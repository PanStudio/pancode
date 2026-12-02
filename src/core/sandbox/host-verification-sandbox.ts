// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { effectiveScratchRoots } from "../../lib/scratch-roots/scratch-roots.js";
import type { PancodeSettings } from "../config.js";
import { sandboxAvailability } from "./availability.js";
import { sandboxEnvPolicy } from "./env-scrub.js";
import { homeReadList } from "./home-read-roots.js";
import { type MainSandboxPolicy, mainSandboxPolicy, mainShellContained } from "./main-session.js";
import type { SandboxMode } from "./types.js";

/**
 * The sandbox host verification runs a run's declared checks in. A worker
 * may have written the test files and helpers a check executes, so the host
 * runs them where the main session's own bash would: the main-session
 * sandbox rooted at the run's workspace. A task worktree's checks also get
 * the secret masks of the checkout it was cut from, whose untracked secret
 * files the worktree's own scan never sees. `off` runs them bare, as does `auto`
 * on a host with no backend, where the worker itself ran unsandboxed; under
 * `required` a missing backend refuses each check rather than running it bare.
 */
export function hostVerificationSandbox(
	settings: Readonly<Pick<PancodeSettings, "safety" | "connections">> | undefined,
	workspace: string | { path: string; root: string },
	availability = sandboxAvailability(),
): MainSandboxPolicy | undefined {
	const mode: SandboxMode = settings?.safety.sandbox ?? "auto";
	if (mode === "off" || (mode === "auto" && !mainShellContained(mode, availability))) return undefined;
	const root = typeof workspace === "string" ? workspace : workspace.path;
	const source = typeof workspace === "string" || workspace.root === workspace.path ? undefined : workspace.root;
	const homeReads = settings !== undefined ? homeReadList(settings.safety.homeReads, "main") : undefined;
	return {
		...mainSandboxPolicy({
			workspace: root,
			scratchRoots: effectiveScratchRoots(settings?.safety.scratchRoots ?? [], root),
			...(source !== undefined ? { sourceCheckout: source } : {}),
			...(settings !== undefined
				? {
						env: sandboxEnvPolicy(settings),
						unixSockets: settings.safety.sandboxUnixSockets,
					}
				: {}),
			...(homeReads !== undefined ? { homeReads } : {}),
		}),
		privateHomeCache: true,
	};
}
