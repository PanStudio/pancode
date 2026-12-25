// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { safeResourceWriteAsync } from "../../../core/safe-resource-write.js";
import { StateFileLockTimeoutError, withStateFileLock } from "../../../core/state-file-lock.js";
import { makeTelemetryRecord } from "../../../core/telemetry/envelope.js";
import type { ScopeSealed } from "../../../core/telemetry/host-schemas.js";
import {
	TELEMETRY_JOURNAL_FILE,
	telemetryBundlePath,
	telemetryJournalPath,
	telemetrySealMarkerPath,
} from "../../../core/telemetry/paths.js";
import { chainTelemetryBytes, encodeTelemetryLine, telemetryChainHead } from "../../../core/telemetry/segment.js";
import {
	describeSealMismatch,
	listScopeObjects,
	readTelemetryScopeFiles,
	removeInterruptedObjectWrites,
	SEAL_EVENTS,
	scopeBundleManifest,
	sealMarkerBytes,
	telemetryScopeOf,
	verifyTelemetryScope,
	walkTelemetryChain,
} from "../seal.js";
import type { CallJournalWriterState } from "./writer-state.js";
import { appendAll } from "./writer-state.js";

export type RepairSealedScopeResult =
	| { status: "already-sealed"; recordId: string; head: string }
	| { status: "repaired"; recordId: string; head: string }
	| { status: "not-sealed" }
	| { status: "locked" }
	| { status: "conflict"; reason: string };

/** A writer opened with `keepSealed` found the scope sealed. */
export class SealedScopeError extends Error {}

/**
 * Idempotently repair missing `sealed.json` and/or `bundle.json` descriptors for a scope
 * whose journal already ends with a valid terminal `<kind>.sealed` record (e.g. after a
 * crash between fsyncing `run.sealed` and renaming the descriptor files).
 *
 * Never appends a second seal record and never overwrites a conflicting existing descriptor.
 */
export async function repairSealedScopeDescriptors(
	directory: string,
	options?: { ownerMayLive?: boolean },
): Promise<RepairSealedScopeResult> {
	const journalPath = telemetryJournalPath(directory);
	const ownerMayLive = options?.ownerMayLive === true;
	try {
		return await withStateFileLock(
			journalPath,
			async (): Promise<RepairSealedScopeResult> => {
				let files: Awaited<ReturnType<typeof readTelemetryScopeFiles>>;
				try {
					files = await readTelemetryScopeFiles(directory);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "not-sealed" };
					throw error;
				}
				if (files.segments.length === 0) return { status: "not-sealed" };

				const walk = walkTelemetryChain(files.segments);
				if ("mismatch" in walk) {
					return { status: "conflict", reason: describeSealMismatch(walk.mismatch) };
				}
				if (!walk.tipIsSeal || walk.seals.length === 0) {
					return { status: "not-sealed" };
				}
				const last = walk.seals[walk.seals.length - 1];
				if (last === undefined) return { status: "not-sealed" };
				if (
					last.segment !== files.segments.length - 1 ||
					files.segments[files.segments.length - 1]?.name !== TELEMETRY_JOURNAL_FILE
				) {
					return { status: "conflict", reason: "terminal seal is not in the live journal segment" };
				}

				const scope = telemetryScopeOf(last.record.ctx);
				const expectedSealKind = SEAL_EVENTS[scope.kind];
				if (last.record.k !== expectedSealKind) {
					return {
						status: "conflict",
						reason: `terminal seal kind '${last.record.k}' disagrees with expected '${expectedSealKind}'`,
					};
				}

				await removeInterruptedObjectWrites(directory);
				let objects: Awaited<ReturnType<typeof listScopeObjects>>;
				try {
					objects = await listScopeObjects(directory);
				} catch (error) {
					return {
						status: "conflict",
						reason: error instanceof Error ? error.message : String(error),
					};
				}
				const sealData = last.record.data as ScopeSealed;
				if (JSON.stringify(sealData.objects) !== JSON.stringify(objects)) {
					return { status: "conflict", reason: "scope objects on disk disagree with terminal seal record" };
				}

				const manifest = scopeBundleManifest({
					scope,
					sealedAt: last.record.t,
					writer: last.header.writer,
					host: last.header.clockOrigin.host,
					segments: walk.segments,
					objects,
					seal: { recordId: last.record.id, head: last.headAfter },
				});
				const expectedMarker = sealMarkerBytes(manifest, walk.chain.lines);
				const expectedBundle = `${JSON.stringify(manifest, null, "\t")}\n`;

				const existingMarker = files.marker ?? null;
				if (existingMarker !== null && existingMarker.toString("utf8") !== expectedMarker) {
					let matchesSemantically = false;
					try {
						const parsed = JSON.parse(existingMarker.toString("utf8")) as {
							format?: unknown;
							version?: unknown;
							scope?: { kind?: unknown; id?: unknown };
							sealedAt?: unknown;
							seal?: { recordId?: unknown; head?: unknown; lines?: unknown };
						};
						matchesSemantically =
							parsed.format === "pancode.telemetry.seal-marker" &&
							parsed.version === 1 &&
							parsed.scope?.kind === scope.kind &&
							parsed.scope?.id === scope.id &&
							parsed.sealedAt === manifest.sealedAt &&
							parsed.seal?.recordId === manifest.seal.recordId &&
							parsed.seal?.head === manifest.seal.head &&
							parsed.seal?.lines === walk.chain.lines;
					} catch {
						matchesSemantically = false;
					}
					if (!matchesSemantically) {
						return { status: "conflict", reason: "existing sealed.json disagrees with terminal seal in journal" };
					}
				}

				const existingBundle = files.manifest;
				if (existingBundle !== null) {
					const existingVerdict = verifyTelemetryScope(files);
					if (existingVerdict.status !== "verified") {
						return {
							status: "conflict",
							reason:
								existingVerdict.status === "failed"
									? describeSealMismatch(existingVerdict.mismatch)
									: "existing bundle.json disagrees with terminal seal in journal",
						};
					}
				}

				if (existingMarker !== null && existingBundle !== null) {
					return { status: "already-sealed", recordId: last.record.id, head: last.headAfter };
				}

				// Publish sealed.json BEFORE bundle.json to preserve the RL-7 ordering invariant.
				if (existingMarker === null) {
					await safeResourceWriteAsync(telemetrySealMarkerPath(directory), expectedMarker, { mode: 0o600 });
				}
				if (existingBundle === null) {
					await safeResourceWriteAsync(telemetryBundlePath(directory), expectedBundle, { mode: 0o600 });
				}

				const verified = verifyTelemetryScope(await readTelemetryScopeFiles(directory));
				if (verified.status !== "verified") {
					return {
						status: "conflict",
						reason:
							verified.status === "failed"
								? describeSealMismatch(verified.mismatch)
								: "repaired seal descriptors did not verify on disk",
					};
				}
				return { status: "repaired", recordId: last.record.id, head: last.headAfter };
			},
			{ timeoutMs: 0 },
		);
	} catch (error) {
		if (ownerMayLive && error instanceof StateFileLockTimeoutError) {
			return { status: "locked" };
		}
		throw error;
	}
}

export async function sealJournalScope(state: CallJournalWriterState): Promise<boolean> {
	// Without every rotated segment's bytes the seal could not list the files it covers.
	if (state.failed || !state.handle || !state.intact) return false;
	if (state.sealCurrent) return true;
	const current = state.handle;
	let objects: Awaited<ReturnType<typeof listScopeObjects>>;
	try {
		// Every object write of this writer is serialized behind the seal, so a temp file is abandoned.
		await removeInterruptedObjectWrites(state.directory);
		objects = await listScopeObjects(state.directory);
	} catch {
		// An object that cannot be read or does not match its id refuses the seal; nothing was written.
		return false;
	}
	try {
		const head = telemetryChainHead(state.chain);
		if (head === null) throw new Error("telemetry chain is empty");
		const record = makeTelemetryRecord(
			SEAL_EVENTS[state.scope.kind],
			{
				head,
				records: state.chain.lines,
				segments: [
					...state.segments,
					{ name: TELEMETRY_JOURNAL_FILE, sha256: state.live.copy().digest("hex"), bytes: state.size },
				],
				objects,
			},
			state.context,
			{ t: new Date().toISOString(), mono: performance.now() },
		);
		const line = encodeTelemetryLine(record);
		// The manifest names the journal as it stands once the seal record lands, so it is built before the append.
		const chain = chainTelemetryBytes(state.chain, line);
		const size = state.size + line.length;
		const manifest = scopeBundleManifest({
			scope: state.scope,
			sealedAt: record.t,
			writer: state.writer,
			host: state.header.clockOrigin.host,
			segments: [
				...state.segments,
				{ name: TELEMETRY_JOURNAL_FILE, sha256: state.live.copy().update(line).digest("hex"), bytes: size },
			],
			objects,
			seal: { recordId: record.id, head: telemetryChainHead(chain) as string },
		});
		const appended = (async () => {
			await appendAll(current, line);
			// One fsync for the seal line and the batch drained unsynced before it (E2).
			await current.sync();
			state.unsynced = false;
			state.size = size;
			state.chain = chain;
			state.live.update(line);
		})();
		// The three files sync at once, but each is renamed into place only after what it names is durable: the seal
		// record, then the marker, so whenever the bundle names this seal the marker does too (RL-7).
		const marker = safeResourceWriteAsync(state.markerPath, sealMarkerBytes(manifest, chain.lines), {
			mode: 0o600,
			withRename: async (rename) => {
				await appended;
				rename();
			},
		});
		const bundle = safeResourceWriteAsync(state.bundlePath, `${JSON.stringify(manifest, null, "\t")}\n`, {
			mode: 0o600,
			withRename: async (rename) => {
				await marker;
				rename();
			},
		});
		for (const settled of await Promise.allSettled([appended, marker, bundle]))
			if (settled.status === "rejected") throw settled.reason;
		state.sealCurrent = true;
		state.publish({
			kind: "appended",
			lines: [line],
			origin: state.header.clockOrigin,
			at: { sequence: state.sequence, size: state.size },
		});
		return true;
	} catch {
		// A seal that did not land leaves the scope unsealed; nothing appends behind an uncertain tail.
		state.writeErrors += 1;
		state.failed = true;
		state.publish({ kind: "failed" });
		return false;
	}
}
