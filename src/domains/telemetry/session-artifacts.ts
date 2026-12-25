// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { join } from "node:path";
import { readRegularFileSync } from "../../core/state-boundary.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import { telemetrySessionDirectory } from "../../core/telemetry/paths.js";
import type { ObjectRef } from "../../core/telemetry/schemas.js";
import { newestTelemetryRecord } from "../../core/telemetry/segment.js";
import type { ContextSnapshot } from "../session/context-accounting.js";
import type { PromptManifestReadResult, SessionPromptCompileRecord } from "../session/prompt-manifest.js";
import { readJournalFilesSync } from "./call-journal.js";
import type { telemetryPromptStructure } from "./objects.js";
import { readTelemetryObjectSync } from "./objects.js";
import { contextSnapshots, promptCompiles } from "./read-model-side-surfaces.js";
import type { SessionSource } from "./read-model-sources.js";

/** The verified structure a compile record cites. */
function compiledStructure(directory: string, ref: ObjectRef): ReturnType<typeof telemetryPromptStructure> {
	const object = readTelemetryObjectSync(directory, ref);
	if (object.kind !== "resolved") throw new Error("prompt compile preimage is unavailable");
	const structure = object.value as ReturnType<typeof telemetryPromptStructure>;
	if (!structure.compile || structure.fragments.some((fragment) => fragment.relPath === undefined))
		throw new Error("invalid prompt compile preimage");
	return structure;
}

/** The prompts a cold read of a session's journal recorded, each with the verified structure it cites (#434). */
export function sessionPromptCompiles(stateDir: string, source: SessionSource | null): PromptManifestReadResult {
	if (!source) return { records: [], errors: [] };
	const { sessionId, journal } = source;
	const directory = telemetrySessionDirectory(stateDir, sessionId);
	const errors = journal.skipped || journal.damaged ? ["prompt journal contains unreadable records"] : [];
	const records = promptCompiles(journal.records, sessionId, (ref) => {
		try {
			return compiledStructure(directory, ref);
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
			return null;
		}
	});
	return { records, errors };
}

/** What `accept` takes from the newest record of `kind` it does not pass over, decoding only the records it is shown. */
function newestInJournal<T>(directory: string, kind: string, accept: (record: TelemetryRecord) => T | null): T | null {
	return readJournalFilesSync(directory, (files) => {
		for (const file of [...files].reverse()) {
			const taken = newestTelemetryRecord(readRegularFileSync(join(directory, file)), kind, accept);
			if (taken !== null) return taken;
		}
		return null;
	});
}

/** The session's newest readable compile that `wanted` takes; null when none is, or the journal cannot be read. */
export function newestSessionPromptCompile(
	stateDir: string,
	sessionId: string,
	wanted: (compile: SessionPromptCompileRecord) => boolean,
): SessionPromptCompileRecord | null {
	try {
		const directory = telemetrySessionDirectory(stateDir, sessionId);
		return newestInJournal(directory, "prompt.compiled", (record) => {
			try {
				const [compile] = promptCompiles([record], sessionId, (ref) => compiledStructure(directory, ref));
				return compile && wanted(compile) ? compile : null;
			} catch {
				// A compile whose structure is gone or invalid names no prompt; an older one may.
				return null;
			}
		});
	} catch {
		// The manifest view reports why; a caller here goes on without a previous prompt.
		return null;
	}
}

/** The session's newest context snapshot that `wanted` takes, or null. */
export function newestSessionContextSnapshot(
	stateDir: string,
	sessionId: string,
	wanted: (snapshot: ContextSnapshot) => boolean,
): ContextSnapshot | null {
	return newestInJournal(telemetrySessionDirectory(stateDir, sessionId), "context.snapshotted", (record) => {
		const [snapshot] = contextSnapshots([record], sessionId);
		return snapshot && wanted(snapshot) ? snapshot : null;
	});
}
