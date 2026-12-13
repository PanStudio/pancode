// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { SessionSnapshot } from "../../../contracts/sessions.js";
import { ACP_SESSION_CANCEL_METHOD } from "../../../contracts/wire.js";
import { childRunning } from "../../process-policy.js";
import { AppProblem } from "../../services/problem.js";
import type { Entry } from "../child-entry.js";
import { ENGINE_ENDED, PARKED_KEPT } from "../child-lifecycle.js";
import type { ChildRow, ChildrenFile } from "../children-file.js";
import type { AcpClient } from "../client.js";
import { failTurn, type TurnSlotsHost } from "./turn-slots.js";

/** The Supervisor members closing and parking a child read and write. */
export interface RetirementHost extends TurnSlotsHost {
	readonly children: ChildrenFile;
	readonly snapshots: Map<string, SessionSnapshot>;
	parked: string[];
	readonly parkedAutonomy: Map<string, "default" | "yolo">;
	snapshot(id: string): SessionSnapshot;
	state(id: string, state: SessionSnapshot["state"], recoveredOrphan?: boolean): void;
	recoverLedger(row: ChildRow): Promise<void>;
	onControlChildRetired?: (sessionId: string, child: AcpClient) => void;
}

export function retire(host: RetirementHost, entry: Entry) {
	entry.retired ??= retireEntry(host, entry);
	return entry.retired;
}

export function retireDetached(host: RetirementHost, entry: Entry) {
	void retire(host, entry).catch(() => {
		if (host.snapshots.has(entry.id)) host.state(entry.id, "unknown");
	});
}

async function retireEntry(host: RetirementHost, entry: Entry) {
	entry.closing = true;
	clearTimeout(entry.jobTimer);
	try {
		if (
			(entry.turnId || entry.contextCommand || host.snapshot(entry.id).contextWork?.active) &&
			!entry.queued &&
			!entry.client.transport.closed
		) {
			await entry.client.request(ACP_SESSION_CANCEL_METHOD, { sessionId: entry.id }, 2000);
			entry.permissions?.cancel();
			entry.interviews?.cancel();
			entry.elicitations?.cancel();
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				entry.contextCommand ?? entry.prompt,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, 2000);
				}),
			]);
			if (timer) clearTimeout(timer);
		}
		await entry.client.close(entry.id);
	} catch {
		await entry.client.transport.forceTerminate();
	}
	failTurn(
		host,
		entry,
		new AppProblem("upstream_acp", entry.crashed ? ENGINE_ENDED : "ACP session closed during its turn."),
	);
	if (!(await childRunning(entry.row.pid))) {
		await host.recoverLedger({ ...entry.row, sessionId: entry.id });
		await host.children.remove(entry.row);
		const snapshot = host.snapshots.get(entry.id);
		// A task nobody typed into has nothing to come back to, so it closes like any other.
		const parks =
			entry.parking &&
			!!snapshot &&
			(snapshot.turns.length + snapshot.timeline.length > 0 || !!snapshot.contextWork?.latest);
		host.parkedAutonomy.delete(entry.id);
		if (parks) {
			host.parked.push(entry.id);
			const level = await entry.client.autonomy(entry.id).catch(() => null);
			if (level?.source === "session") host.parkedAutonomy.set(entry.id, level.level);
		}
		host.state(entry.id, parks ? "parked" : "closed");
		// An empty task whose child ended on its own still closes as it always has, so its window can say so.
		if (entry.parking && !parks && !entry.crashed) host.snapshots.delete(entry.id);
	} else host.state(entry.id, "unknown");
	host.entries.delete(entry.id);
	host.onControlChildRetired?.(entry.id, entry.client);
	prune(host);
}

/**
 * Bound what stays in memory. The oldest parked tasks are closed and forgotten here, which leaves each
 * one as its saved row in the task list, and old closed ones are forgotten.
 */
export function prune(host: RetirementHost) {
	const kept: string[] = [];
	for (const id of host.parked) {
		if (host.snapshots.get(id)?.state === "parked") kept.push(id);
		else host.parkedAutonomy.delete(id);
	}
	host.parked = kept;
	for (const id of host.parked.splice(0, Math.max(0, host.parked.length - PARKED_KEPT))) {
		host.state(id, "closed");
		host.snapshots.delete(id);
		host.parkedAutonomy.delete(id);
	}
	const closed = [...host.snapshots.values()].filter(
		(snapshot) => snapshot.state === "closed" && !host.entries.has(snapshot.id),
	);
	for (const snapshot of closed.slice(0, -16)) host.snapshots.delete(snapshot.id);
}
