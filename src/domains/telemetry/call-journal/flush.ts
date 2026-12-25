// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJsonStrict } from "../../../core/canonical-json.js";
import { safeResourceWriteAsync } from "../../../core/safe-resource-write.js";
import { captureAdmits, sameTelemetryCapture } from "../../../core/telemetry/capture.js";
import { makeTelemetryRecord, readTelemetryRecord } from "../../../core/telemetry/envelope.js";
import type { PreimageEventName } from "../../../core/telemetry/events.js";
import { PREIMAGE_SUBJECTS } from "../../../core/telemetry/events.js";
import { telemetrySegmentFile } from "../../../core/telemetry/paths.js";
import {
	chainTelemetryBytes,
	encodeAcceptedTelemetryLine,
	encodeTelemetryLine,
	telemetryChainHead,
} from "../../../core/telemetry/segment.js";
import { createRedactionTally, redactSecretsDeep } from "../../../lib/secrets/redact.js";
import { storeTelemetryObject } from "../objects.js";
import type { CallJournalWriterState } from "./writer-state.js";
import { appendAll, makeGapRecord } from "./writer-state.js";

/**
 * Write what is queued and publish it. `deferSync` leaves this batch's fsync to the next flush, so a reader waiting
 * for the write does not wait for the disk; a batch never defers behind one that did, so the live view leads the
 * disk by at most one batch (TEL-3). Without `deferSync` a flush with nothing queued still syncs a deferred batch.
 */
export async function flushJournalBatch(state: CallJournalWriterState, deferSync: boolean): Promise<void> {
	let batchCount = 0;
	let dequeued = 0;
	try {
		if (state.sealCurrent) {
			// Content stored below and every line after it postdate the seal.
			await rm(state.bundlePath, { force: true });
			state.sealCurrent = false;
		}
		const lines: Buffer[] = [];
		// Records already queued are written under the new mode, so a change record enqueued after
		// the settings changed is the first record of the new segment (#434).
		const next = state.captureNow();
		const modeChanged = !sameTelemetryCapture(next, state.capture);
		if (modeChanged) {
			state.capture = next;
			state.header = state.headerFor(state.capture);
		}
		if (state.dropped > state.reportedDrops) {
			lines.push(encodeTelemetryLine(makeGapRecord(state.context, "writer-drop", state.dropped - state.reportedDrops)));
			state.reportedDrops = state.dropped;
		}
		let invalidBatch = 0;
		let filteredBatch = 0;
		let unstoredBatch = 0;
		while (state.count > 0) {
			const pending = state.ring[state.head];
			state.ring[state.head] = undefined;
			state.head = (state.head + 1) % state.capacity;
			state.count -= 1;
			if (!pending) continue;
			dequeued += 1;
			if (!captureAdmits(state.capture, pending.kind)) {
				filteredBatch += 1;
				continue;
			}
			let data = pending.data;
			if (pending.preimage !== undefined) {
				// Content is reserved against the cap and durable in objects/ before a record cites it (#434).
				const subject = Object.hasOwn(PREIMAGE_SUBJECTS, pending.kind)
					? PREIMAGE_SUBJECTS[pending.kind as PreimageEventName]
					: undefined;
				let bytes: number;
				try {
					if (subject === undefined) throw new Error("kind carries no preimage");
					bytes = Buffer.byteLength(canonicalJsonStrict(pending.preimage));
				} catch {
					invalidBatch += 1;
					continue;
				}
				if (state.researchBytes + bytes > state.researchCap) {
					state.capped += 1;
					continue;
				}
				state.researchBytes += bytes;
				try {
					const content = await storeTelemetryObject(state.directory, subject, pending.preimage);
					data = { ...pending.data, content, bytes } as typeof data;
				} catch {
					state.researchBytes -= bytes;
					unstoredBatch += 1;
					continue;
				}
			}
			const record = redactSecretsDeep(
				{
					...makeTelemetryRecord(pending.kind, data, pending.ctx, {
						t: new Date(pending.wallMs).toISOString(),
						mono: pending.mono,
					}),
					...(pending.recordId ? { id: pending.recordId } : {}),
					...(pending.origin ? { origin: pending.origin } : {}),
				},
				createRedactionTally(),
				state.cleanStrings,
			);
			const accepted = readTelemetryRecord(record);
			if (accepted.kind !== "record") {
				invalidBatch += 1;
				continue;
			}
			const line = encodeAcceptedTelemetryLine(accepted.record);
			if (record.tier === "research") {
				// The preimage was reserved before it was stored; only the record itself is new here.
				const cost = line.length;
				if (state.researchBytes + cost > state.researchCap) {
					state.capped += 1;
					continue;
				}
				state.researchBytes += cost;
			}
			lines.push(line);
			batchCount += 1;
		}
		state.invalid += invalidBatch;
		if (invalidBatch) lines.push(encodeTelemetryLine(makeGapRecord(state.context, "invalid-record", invalidBatch)));
		state.filtered += filteredBatch;
		if (filteredBatch) lines.push(encodeTelemetryLine(makeGapRecord(state.context, "mode-filtered", filteredBatch)));
		// A preimage that could not be stored drops its record; nothing may cite content that is not on disk.
		state.dropped += unstoredBatch;
		if (state.dropped > state.reportedDrops) {
			lines.push(encodeTelemetryLine(makeGapRecord(state.context, "writer-drop", state.dropped - state.reportedDrops)));
			state.reportedDrops = state.dropped;
		}
		if (state.capped > state.reportedCapped) {
			lines.push(encodeTelemetryLine(makeGapRecord(state.context, "research-cap", state.capped - state.reportedCapped)));
			state.reportedCapped = state.capped;
		}
		if (!state.handle) throw new Error("call journal closed before flush");
		let rotation: Buffer[] = [];
		if (state.size >= state.segmentBytes) {
			const closing = encodeTelemetryLine(
				makeTelemetryRecord("journal.segment_closed", { reason: "rotation" }, state.context, {
					t: new Date().toISOString(),
					mono: performance.now(),
				}),
			);
			await appendAll(state.handle, closing);
			await state.handle.sync();
			state.unsynced = false;
			await state.handle.close();
			state.handle = undefined;
			state.setHandle(undefined);
			state.sequence += 1;
			const name = telemetrySegmentFile(state.sequence);
			await rename(state.path, join(state.directory, name));
			state.chain = chainTelemetryBytes(state.chain, closing);
			state.segments.push({ name, sha256: state.live.update(closing).digest("hex"), bytes: state.size + closing.length });
			// The new segment's header carries the head, so the rotated segments form one chain (#434).
			const opened = encodeTelemetryLine({ ...state.header, chainHead: telemetryChainHead(state.chain) as string });
			await safeResourceWriteAsync(state.path, opened, { mode: 0o600 });
			state.handle = await open(state.path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
			state.setHandle(state.handle);
			state.size = opened.length;
			state.chain = chainTelemetryBytes(state.chain, opened);
			state.live = createHash("sha256").update(opened);
			rotation = [closing, opened];
		} else if (modeChanged) {
			// A mode change closes the segment in place and opens one whose header admits what follows.
			lines.unshift(
				encodeTelemetryLine(
					makeTelemetryRecord("journal.segment_closed", { reason: "mode-change" }, state.context, {
						t: new Date().toISOString(),
						mono: performance.now(),
					}),
				),
				encodeTelemetryLine(state.header),
			);
		}
		const batch = Buffer.concat(lines);
		if (batch.length > 0) {
			await appendAll(state.handle, batch);
			deferSync &&= !state.unsynced;
			state.unsynced = true;
		}
		if (state.unsynced && !deferSync) {
			await state.handle.sync();
			state.unsynced = false;
		}
		state.size += batch.length;
		state.chain = chainTelemetryBytes(state.chain, batch);
		state.live.update(batch);
		state.persisted += batchCount;
		if (rotation.length + lines.length > 0)
			state.publish({
				kind: "appended",
				lines: [...rotation, ...lines],
				origin: state.header.clockOrigin,
				at: { sequence: state.sequence, size: state.size },
			});
	} catch {
		// A partial write is repaired by the next owner. Do not append behind an uncertain tail (#434).
		state.writeErrors += 1;
		state.failed = true;
		state.dropped += dequeued + state.count;
		state.ring.fill(undefined);
		state.count = 0;
		state.publish({ kind: "failed" });
	}
}
