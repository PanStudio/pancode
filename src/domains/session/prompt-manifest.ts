// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { pancodeStateDir } from "../../core/xdg.js";
import type { ProjectPreloadClass } from "../context/index.js";
import { newestSessionPromptCompile, readSessionPromptCompiles } from "../telemetry/index.js";
import type { SessionMeta } from "./contract.js";

/** Compiled prompt layout, independent of the version 1 journal format (#434). */
export const PROMPT_MANIFEST_VERSION = 4;

export interface PromptManifestSection {
	id: string;
	tokenEstimate: number;
	contentHash?: string;
}

export interface PromptManifestFragment {
	id: string;
	relPath: string;
	contentHash: string;
	dynamic: boolean;
}

export interface SessionPromptCompileRecord {
	/** Prompt layout version. */
	version: number;
	/** ISO timestamp of the compile. */
	at: string;
	/** Hash of the previously served prompt, null on the first compile. */
	previousHash: string | null;
	systemPromptHash: string;
	tokenEstimate: number;
	/** Thinking dial applied to the live agent when this prompt was compiled. */
	thinkingLevel: string | null;
	/**
	 * The window the prompt's `Context window: N` states, and the layer that
	 * answered it. `loaded` is what the backend has this model open at; anything
	 * else means the figure can still move once a loaded window is observed, and
	 * a later recompile is then explained rather than mysterious.
	 */
	contextWindow: number | null;
	contextWindowSource: string | null;
	projectPreload: ProjectPreloadClass | null;
	sections: PromptManifestSection[];
	fragments: PromptManifestFragment[];
}

export interface PromptManifestReadError {
	line: number | null;
	message: string;
}

export interface PromptManifestReadResult {
	records: SessionPromptCompileRecord[];
	errors: PromptManifestReadError[];
}

export function readPromptCompileManifest(meta: SessionMeta, stateDir = pancodeStateDir()): PromptManifestReadResult {
	return readSessionPromptCompiles(stateDir, meta.id);
}

/** The newest compile `wanted` takes, found from the journal's end, so a long session answers without a full read. */
export function newestPromptCompile(
	meta: SessionMeta,
	wanted: (compile: SessionPromptCompileRecord) => boolean = () => true,
): SessionPromptCompileRecord | null {
	return newestSessionPromptCompile(pancodeStateDir(), meta.id, wanted);
}
