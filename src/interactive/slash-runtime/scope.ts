// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The state one `createInteractiveSlashRuntime` call shares across its stages. Fields are read where they are used,
 * never copied, so every stage sees the current value; each stage's output is a getter over the runtime's own
 * binding, so a read before the stage is built throws as the TDZ did.
 */

import type { OracleDigestSources } from "../../session-control/oracle.js";
import type { SlashCommandContext } from "../../session-control/slash-command-types.js";
import type { ChatDraft, InteractiveSlashRuntimeDeps } from "../interactive-slash-runtime.js";
import type { createSlashSubmit } from "./submit.js";

export interface SlashRuntimeScope {
	readonly deps: InteractiveSlashRuntimeDeps;
	readonly cwd: () => string;
	readonly resources: InteractiveSlashRuntimeDeps["resources"];
	readonly userTasks: InteractiveSlashRuntimeDeps["userTasks"];
	readonly runContextWikiCommand?: InteractiveSlashRuntimeDeps["runContextWikiCommand"];
	// The last rejected settings reload, for /doctor; the runtime's bus subscription writes it.
	readonly settingsReloadFailure: string | null;
	readonly oracleBriefingSources: () => Omit<OracleDigestSources, "question">;
	readonly appendCommandNotice: SlashCommandContext["notice"];
	latestAdmission: Promise<void>;
	latestLocalOperation: Promise<void>;
	activeAdmissionSignal: AbortSignal | undefined;
	activeOperatorText: string | undefined;
	activeDraft: ChatDraft | undefined;
	// True while admitCommand drains a record captured before the shell was
	// ready (DOGFOOD-F5). Only such a record waits for the end of a live turn.
	activeAdmissionCaptured: boolean;

	readonly submit: ReturnType<typeof createSlashSubmit>;
	readonly context: SlashCommandContext;
}
