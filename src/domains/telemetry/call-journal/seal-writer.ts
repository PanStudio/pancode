// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { safeResourceWriteAsync } from "../../../core/safe-resource-write.js";
import { makeTelemetryRecord } from "../../../core/telemetry/envelope.js";
import { TELEMETRY_JOURNAL_FILE } from "../../../core/telemetry/paths.js";
import { chainTelemetryBytes, encodeTelemetryLine, telemetryChainHead } from "../../../core/telemetry/segment.js";
import {
	listScopeObjects,
	removeInterruptedObjectWrites,
	SEAL_EVENTS,
	scopeBundleManifest,
	sealMarkerBytes,
} from "../seal.js";
import type { CallJournalWriterState } from "./writer-state.js";
import { appendAll } from "./writer-state.js";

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
		await appendAll(current, line);
		await current.sync();
		state.size += line.length;
		state.chain = chainTelemetryBytes(state.chain, line);
		state.live.update(line);
		const manifest = scopeBundleManifest({
			scope: state.scope,
			sealedAt: record.t,
			writer: state.writer,
			host: state.header.clockOrigin.host,
			segments: [
				...state.segments,
				{ name: TELEMETRY_JOURNAL_FILE, sha256: state.live.copy().digest("hex"), bytes: state.size },
			],
			objects,
			seal: { recordId: record.id, head: telemetryChainHead(state.chain) as string },
		});
		// The marker lands first, so whenever the bundle names this seal the marker does too (RL-7).
		await safeResourceWriteAsync(state.markerPath, sealMarkerBytes(manifest, state.chain.lines), { mode: 0o600 });
		await safeResourceWriteAsync(state.bundlePath, `${JSON.stringify(manifest, null, "\t")}\n`, { mode: 0o600 });
		state.sealCurrent = true;
		state.publish({ kind: "appended", bytes: line, origin: state.header.clockOrigin });
		return true;
	} catch {
		// A seal that did not land leaves the scope unsealed; nothing appends behind an uncertain tail.
		state.writeErrors += 1;
		state.failed = true;
		state.publish({ kind: "failed" });
		return false;
	}
}
