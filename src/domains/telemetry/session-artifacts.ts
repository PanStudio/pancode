// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { readRegularFileSync } from "../../core/state-boundary.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import { telemetryJournalFiles, telemetrySessionDirectory } from "../../core/telemetry/paths.js";
import type { ObjectRef } from "../../core/telemetry/schemas.js";
import { newestTelemetryRecord } from "../../core/telemetry/segment.js";
import type { ContextSnapshot } from "../session/context-accounting.js";
import type { PromptManifestReadResult, SessionPromptCompileRecord } from "../session/prompt-manifest.js";
import { readCallJournalSync } from "./call-journal.js";
import type { telemetryPromptStructure } from "./objects.js";
import { readTelemetryObjectSync } from "./objects.js";
import { contextSnapshots, promptCompiles } from "./read-model-side-surfaces.js";

/** The verified structure a compile record cites. */
function compiledStructure(directory: string, ref: ObjectRef): ReturnType<typeof telemetryPromptStructure> {
	const object = readTelemetryObjectSync(directory, ref);
	if (object.kind !== "resolved") throw new Error("prompt compile preimage is unavailable");
	const structure = object.value as ReturnType<typeof telemetryPromptStructure>;
	if (!structure.compile || structure.fragments.some((fragment) => fragment.relPath === undefined))
		throw new Error("invalid prompt compile preimage");
	return structure;
}

/** Cold session readers use the journal's checked records and verified structure preimages (#434). */
export function readSessionPromptCompiles(stateDir: string, sessionId: string): PromptManifestReadResult {
	try {
		const directory = telemetrySessionDirectory(stateDir, sessionId);
		const read = readCallJournalSync(directory);
		const errors: PromptManifestReadResult["errors"] =
			read.skipped || read.damaged ? [{ line: null, message: "prompt journal contains unreadable records" }] : [];
		const records = promptCompiles(
			read.records.map((row) => row.record),
			sessionId,
			(ref) => {
				try {
					return compiledStructure(directory, ref);
				} catch (error) {
					errors.push({ line: null, message: error instanceof Error ? error.message : String(error) });
					return null;
				}
			},
		);
		return {
			records,
			errors,
		};
	} catch (error) {
		return { records: [], errors: [{ line: null, message: error instanceof Error ? error.message : String(error) }] };
	}
}

/** What `accept` takes from the newest record of `kind` it does not pass over, decoding only the records it is shown. */
function newestInJournal<T>(directory: string, kind: string, accept: (record: TelemetryRecord) => T | null): T | null {
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	for (const file of telemetryJournalFiles(names).reverse()) {
		const taken = newestTelemetryRecord(readRegularFileSync(join(directory, file)), kind, accept);
		if (taken !== null) return taken;
	}
	return null;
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
