// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import { sessionWorkspaceFile } from "../../core/extension-session-files.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";

export interface SessionWorkspace {
	extensionId: string;
	workspaceId: string;
}

export function writeSessionWorkspace(stateDir: string, sessionId: string, active: SessionWorkspace | null): void {
	safeResourceWrite(sessionWorkspaceFile(stateDir, sessionId), `${JSON.stringify(active)}\n`, { mode: 0o600 });
}

export function readSessionWorkspace(stateDir: string, sessionId: string): SessionWorkspace | null {
	try {
		const value: unknown = JSON.parse(readFileSync(sessionWorkspaceFile(stateDir, sessionId), "utf8"));
		if (
			value !== null &&
			typeof value === "object" &&
			"extensionId" in value &&
			"workspaceId" in value &&
			typeof value.extensionId === "string" &&
			typeof value.workspaceId === "string"
		)
			return { extensionId: value.extensionId, workspaceId: value.workspaceId };
	} catch {
		// No selection in old sessions; a malformed selection never grants a workspace.
	}
	return null;
}
