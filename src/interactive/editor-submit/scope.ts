// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The state one `createEditorSubmitController` call shares across its stages. Mutable fields are read
 * and written where they are used, never copied, so every stage sees the current value.
 */

import type { EditorSubmitDeps } from "../editor-submit.js";

export interface EditorSubmitScope {
	readonly deps: EditorSubmitDeps;
	shuttingDown: boolean;
	activeEditorBash: AbortController | null;
	/** Marks the running line's stop request, so its card says the stop went out while the process still runs (HS18). */
	markEditorBashStop: (() => void) | null;
	activeEditorBashSettlement: Promise<void> | null;
	readonly setLiteralText: (text: string) => void;
	readonly pendingDrafts: Set<string>;
	readonly captureDraft: () => { key: string; owns: () => boolean };
	readonly submitEditorText: (text: string) => void;
}
