// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DispatchContract } from "../domains/dispatch/contract.js";
import type { SessionMeta } from "../domains/session/contract.js";
import type { SessionEntry } from "../domains/session/entries.js";
import type { MessagePathTone } from "../domains/session/message-path-view.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import { AccountabilityArtifactProvider, SafetyAuditArtifactProvider } from "./view-artifacts/accountability.js";
import { DispatchArtifactProvider } from "./view-artifacts/dispatch-results.js";
import { EvidenceArtifactProvider, RunRecordArtifactProvider } from "./view-artifacts/run-records.js";
import {
	CompactionArtifactProvider,
	MessagePathArtifactProvider,
	PromptManifestArtifactProvider,
	ProtectedArtifactProvider,
	TaskLedgerArtifactProvider,
} from "./view-artifacts/session-records.js";
import {
	ScreenshotArtifactProvider,
	ToolOutputArtifactProvider,
	WorkspaceArtifactProvider,
} from "./view-artifacts/workspace-files.js";

export type ViewArtifactCategory =
	| "changes"
	| "transcript"
	| "message-path"
	| "accountability"
	| "evidence"
	| "run"
	| "dispatch"
	| "task-ledger"
	| "workspace"
	| "tool-output"
	| "screenshots"
	| "protected-artifact"
	| "compaction"
	| "prompt-manifest"
	| "audit";
export type ViewArtifactFormat = "markdown" | "text" | "json" | "image";

/** The picture an `image` artifact shows; its `lines` describe it for a surface that draws no images. */
export interface ViewArtifactImage {
	mimeType: string;
	data: string;
	path: string;
}

export interface ViewArtifactLoadResult {
	lines: string[];
	format: ViewArtifactFormat;
	image?: ViewArtifactImage;
	details?: { lines: string[]; format: ViewArtifactFormat };
	/**
	 * The same content laid out by its own renderer at a given width. A
	 * transcript block's rows carry a hanging indent and a `│` rail, which a
	 * re-wrap of the rows rendered for another width loses, so the preview
	 * renders the block at its own width instead.
	 */
	render?: (width: number) => string[];
}

export interface ViewArtifact {
	id: string;
	category: ViewArtifactCategory;
	title: string;
	timestamp: number;
	sizeBytes?: number | undefined;
	/** Absolute backing path when one exists. Session-entry artifacts point at current.jsonl. */
	path?: string | undefined;
	description?: string;
	runId?: string;
	sessionId?: string;
	correlationId?: string;
	toolName?: string;
	searchText?: readonly string[];
	/** How the list row reads at a glance. The title carries the same word for a surface that draws no glyph. */
	tone?: MessagePathTone;
	/**
	 * Set on a protected artifact. Its load renders the protection record and
	 * never the file, and a client read states this reason instead of bytes.
	 */
	refusal?: string;
	load(): Promise<ViewArtifactLoadResult>;
	verify?(): Promise<ViewArtifactVerification>;
}

export interface ArtifactProvider {
	category: ViewArtifactCategory;
	list(): Promise<ViewArtifact[]>;
}

export interface ArtifactProviderDeps {
	readTranscript?: (() => ViewArtifact[]) | undefined;
	stateDir: string;
	dataDir?: string | undefined;
	dispatch?: Pick<DispatchContract, "listRuns" | "getRun"> | undefined;
	sessionMeta?: SessionMeta | null | undefined;
	readSessionEntries?: (() => ReadonlyArray<SessionEntry>) | undefined;
	/** The messages in the live queue; absent where no queue can be read, so a path says only what was last recorded. */
	queuedMessageIds?: (() => ReadonlySet<string>) | undefined;
	/**
	 * Label for a model id in a dispatch body. The terminal fits it to its cell
	 * budget; a surface without one keeps the full id. Absent means the full id.
	 */
	formatModelId?: ((modelId: string) => string) | undefined;
	/**
	 * A dispatch run's whole recorded answer in the words the Fleet Runs card shows, or null to keep it verbatim.
	 * The terminal supplies it; a surface without one shows the answer as recorded.
	 */
	presentAgentOutput?: ((runId: string, text: string) => string[] | null) | undefined;
}

/**
 * The one sanitizer every surface runs on an artifact's title and provenance
 * before display: control sequences stripped, then secrets redacted. Bodies are
 * shown as loaded, on the terminal and over ACP alike.
 */
export function viewArtifactDisplayText(text: string): string {
	return redactSecretString(sanitizeCallTargetText(text));
}

export const VIEW_ARTIFACT_CATEGORIES: readonly ViewArtifactCategory[] = [
	"changes",
	"transcript",
	"message-path",
	"accountability",
	"evidence",
	"run",
	"dispatch",
	"task-ledger",
	"workspace",
	"tool-output",
	"screenshots",
	"protected-artifact",
	"compaction",
	"prompt-manifest",
	"audit",
] as const;

export const VIEW_ARTIFACT_LINE_CAP = 50_000;

/**
 * What a verify action reports: the run seal verified, or why it did not.
 */
export type ViewArtifactVerification =
	| { ok: true; detail: string; compromised?: boolean }
	| { ok: false; detail: string };

export function workspaceArtifactFormat(path: string): ViewArtifactFormat {
	const lower = path.toLowerCase();
	return lower.endsWith(".md") || lower.endsWith(".markdown") ? "markdown" : "text";
}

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

function sortViewArtifacts(artifacts: ReadonlyArray<ViewArtifact>): ViewArtifact[] {
	return [...artifacts].sort((a, b) => {
		const time = b.timestamp - a.timestamp;
		if (time !== 0) return time;
		const category = VIEW_ARTIFACT_CATEGORIES.indexOf(a.category) - VIEW_ARTIFACT_CATEGORIES.indexOf(b.category);
		if (category !== 0) return category;
		return a.id.localeCompare(b.id);
	});
}

export async function listViewArtifacts(providers: ReadonlyArray<ArtifactProvider>): Promise<ViewArtifact[]> {
	const groups = await Promise.all(
		providers.map(async (provider) => {
			try {
				return await provider.list();
			} catch {
				return [];
			}
		}),
	);
	return sortViewArtifacts(groups.flat());
}
