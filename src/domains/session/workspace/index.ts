// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export type { GitStatusProbeResult } from "./git-probe.js";
export { probeGitStatusAsync } from "./git-probe.js";
export type { WorkspaceSnapshot } from "./snapshot.js";
export {
	emptyWorkspaceSnapshot,
	probeWorkspace,
	probeWorkspaceAsync,
	recentWorkspaceProbe,
	WORKSPACE_PROBE_REUSE_MS,
} from "./snapshot.js";
