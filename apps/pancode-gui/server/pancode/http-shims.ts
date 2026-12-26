// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

export {
	AcpProtocolError,
	AcpTimeoutError,
} from "../../../../src/acp/errors.js";
export type { AcpJsonRpcTransport } from "../../../../src/acp/transport.js";
export { createStdioTransport } from "../../../../src/acp/transport.js";
export type * from "../../../../src/acp/types.js";
export type * from "../../../../src/acp/types-capabilities.js";
export type * from "../../../../src/acp/types-collectives.js";
export type * from "../../../../src/acp/types-fleet.js";
export type * from "../../../../src/acp/types-readouts.js";
export type * from "../../../../src/acp/types-session.js";
export type * from "../../../../src/acp/types-settings.js";
export type * from "../../../../src/acp/types-tools.js";
export type * from "../../../../src/acp/types-views.js";
export {
	AI_AGENT_NAME,
	asOperator,
	LONG_LIVED_NODE_FLAGS,
	longLivedProcessEnv,
	markPancodeAgentProcess,
	relaunchPancodeProcessEnv,
	startedUnderPancodeAgent,
} from "../../../../src/core/agent-environment.js";
export { readBoundedFile } from "../../../../src/core/bounded-file.js";
export { runningBuildId } from "../../../../src/core/build-info.js";
export { readPackagedChangelog, whatsNewSections } from "../../../../src/core/changelog.js";
export { ACP_CONTEXT_STATUS_METHOD } from "../../../../src/core/context-operation.js";
// Setting defaults the server applies before PanCode answers, read from the schema instead of copied (#66).
export { DEFAULT_SETTINGS } from "../../../../src/core/defaults.js";
export { parseDuration } from "../../../../src/core/duration.js";
export { readUserLinkedFolders } from "../../../../src/core/linked-folders.js";
export { makeDirectory } from "../../../../src/core/make-directory.js";
export { isSshSession, urlOpener } from "../../../../src/core/open-browser.js";
export { readPantermVersion, resolvePackageRoot } from "../../../../src/core/package-root.js";
export { relativePathEscapes } from "../../../../src/core/path-containment.js";
export {
	ownerIdentity,
	ownerState,
	processAlive,
	processBirthToken,
	processIsZombie,
} from "../../../../src/core/process-identity.js";
export { pancodeProjectRoot } from "../../../../src/core/project-root.js";
export { qrMatrix } from "../../../../src/core/qr.js";
export { recentProjectFolders } from "../../../../src/core/recent-projects.js";
export { pendingInstalledVersion, registerRunningBuild } from "../../../../src/core/running-build.js";
export { safeResourceWrite } from "../../../../src/core/safe-resource-write.js";
export { windowsDriveMounts } from "../../../../src/core/sandbox/mount-aliases.js";
export { isSecretPath } from "../../../../src/core/sandbox/secret-files.js";
export { psSingleQuoted } from "../../../../src/core/shell-quote.js";
export { StateFileLockTimeoutError, withStateFileLock } from "../../../../src/core/state-file-lock.js";
export {
	readTailscaleServePort,
	readTailscaleStatus,
	tailscaleOrigin,
	tailscaleServeFailureReason,
} from "../../../../src/core/tailscale.js";
export {
	renderCompactCount,
	renderCount,
	renderFact,
	renderUsdLimit,
	renderUsdSpend,
} from "../../../../src/core/telemetry/render.js";
export { terminalBackground } from "../../../../src/core/terminal-background.js";
export { MAX_TIMER_DELAY_MS } from "../../../../src/core/timers.js";
export {
	followNamedLinks,
	leaveLinksUnread,
	leaveListedLinkUnread,
	leavePlacesOpen,
	unreadLinkError,
} from "../../../../src/core/unread-links.js";
export { qrTextRows } from "../../../../src/core/views/qr.js";
export { readUserWindowSettings } from "../../../../src/core/window-settings.js";
export { quoteWindowsArgument } from "../../../../src/core/windows-launcher.js";
export { resolvePancodeDirs, xdgBaseDir } from "../../../../src/core/xdg.js";
export { readInstallerRecord } from "../../../../src/domains/install/install-method.js";
export { startDailyUpdates } from "../../../../src/domains/install/update-check.js";
export { getVersionInfo } from "../../../../src/domains/install/version.js";
export { ESCAPE_SCOPE_OPTION_PREFIX } from "../../../../src/domains/safety/escape-scope.js";
export {
	deriveWslMountRoot,
	findPanterm,
	findWindowsPanterm,
	pantermConfigDir,
	pantermConfigFiles,
	pantermShell,
	writePantermConfig,
} from "../../../../src/lib/panterm/config.js";
export { redactCommandOutputSecrets } from "../../../../src/lib/secrets/redact.js";
export { WORKSPACE_SECRET_PATHS } from "../../../../src/lib/secrets/secret-paths.js";
