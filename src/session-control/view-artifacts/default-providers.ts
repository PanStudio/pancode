// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ArtifactProvider, ArtifactProviderDeps } from "../view-artifacts.js";
import { AccountabilityArtifactProvider, SafetyAuditArtifactProvider } from "./accountability.js";
import { DispatchArtifactProvider } from "./dispatch-results.js";
import { EvidenceArtifactProvider, RunRecordArtifactProvider } from "./run-records.js";
import {
	CompactionArtifactProvider,
	MessagePathArtifactProvider,
	PromptManifestArtifactProvider,
	ProtectedArtifactProvider,
	TaskLedgerArtifactProvider,
} from "./session-records.js";
import {
	ScreenshotArtifactProvider,
	ToolOutputArtifactProvider,
	WorkspaceArtifactProvider,
} from "./workspace-files.js";

export function createDefaultArtifactProviders(deps: ArtifactProviderDeps): ArtifactProvider[] {
	return [
		{ category: "transcript", list: async () => deps.readTranscript?.() ?? [] },
		new MessagePathArtifactProvider(deps),
		new AccountabilityArtifactProvider(deps),
		new EvidenceArtifactProvider(deps),
		new RunRecordArtifactProvider(deps),
		new DispatchArtifactProvider(deps),
		new TaskLedgerArtifactProvider(deps),
		new WorkspaceArtifactProvider(deps),
		new ToolOutputArtifactProvider(deps),
		new ScreenshotArtifactProvider(deps),
		new ProtectedArtifactProvider(deps),
		new CompactionArtifactProvider(deps),
		new PromptManifestArtifactProvider(deps),
		new SafetyAuditArtifactProvider(deps),
	];
}
