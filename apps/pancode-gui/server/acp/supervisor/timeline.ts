// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Value } from "typebox/value";
import { Id } from "../../../contracts/common.js";
import { emptySession } from "../../../contracts/session-projection.js";
import type { SessionSnapshot } from "../../../contracts/sessions.js";
import { AppProblem } from "../../services/problem.js";
import type { Entry } from "../child-entry.js";
import type { ChildrenFile } from "../children-file.js";
import { projectConfigOptions } from "../session-config.js";
import { nextTurn } from "./turn-life.js";
import { finishReplay, type TurnSlotsHost } from "./turn-slots.js";

/** The Supervisor members branch moves read and write. */
export interface TimelineHost extends TurnSlotsHost {
	readonly children: ChildrenFile;
	readonly snapshots: Map<string, SessionSnapshot>;
	readonly configuring: Set<string>;
	active(id: string): Entry;
	snapshot(id: string): SessionSnapshot;
	state(id: string, state: SessionSnapshot["state"], recoveredOrphan?: boolean): void;
}

export function branching(host: TimelineHost, id: string) {
	const entry = host.active(id);
	if (!entry.client.capabilities.branches)
		throw new AppProblem("conflict", "This PanCode build cannot show or change conversation branches.");
	return entry;
}

export function beginRebase(host: TimelineHost, id: string, rebase: NonNullable<Entry["rebase"]>) {
	const entry = branching(host, id);
	if (entry.turn.kind !== "idle" || entry.rebase || entry.drafting || host.configuring.has(id))
		throw new AppProblem("conflict", "Wait for the current turn to finish before changing branches.");
	entry.rebase = rebase;
	return entry;
}

/** Everything the old transcript said belongs to the branch that was left. */
export function resetTimeline(host: TimelineHost, entry: Entry) {
	if (entry.rebase?.mode === "switch") entry.rebase.reset = true;
	entry.turn = nextTurn(entry.turn, { kind: "end" });
	entry.permissions?.cancel();
	entry.interviews?.cancel();
	entry.elicitations?.cancel();
	host.publish({
		type: "session.reset",
		payload: { resource: entry.id, revision: host.revision(entry.id), reason: "branch" },
	});
}

/**
 * A fork's child process now hosts the new session. The parent is closed in
 * the ledger, so its snapshot reads closed and the conversation continues
 * under the new id, which is where a reload or the history finds it.
 */
export function moveTo(host: TimelineHost, entry: Entry, nextId: unknown) {
	if (typeof nextId !== "string" || !Value.Check(Id, nextId) || host.entries.has(nextId) || host.snapshots.has(nextId))
		throw new AppProblem("upstream_acp", "ACP returned an invalid forked session identity.");
	const previous = host.snapshot(entry.id);
	const parentId = entry.id;
	if (entry.rebase?.mode === "move") entry.rebase.moved = true;
	host.entries.delete(parentId);
	entry.id = nextId;
	entry.turn = nextTurn(entry.turn, { kind: "end" });
	host.entries.set(nextId, entry);
	host.snapshots.set(nextId, {
		...emptySession(nextId, previous.workspaceId),
		...(previous.config ? { config: previous.config } : {}),
		telemetry: {
			...(previous.telemetry?.workspace ? { workspace: previous.telemetry.workspace } : {}),
			...(previous.telemetry?.trust ? { trust: previous.telemetry.trust } : {}),
		},
	});
	host.state(nextId, "open");
	host.state(parentId, "closed");
}

/**
 * The child now hosts the session `result` names, after a fork or a handoff:
 * move to it if no frame already did, then carry the mode, the children row
 * and the reported configuration across.
 */
export async function settleMove(host: TimelineHost, entry: Entry, parentId: string, result: Record<string, unknown>) {
	if (entry.rebase?.mode === "move" && !entry.rebase.moved) moveTo(host, entry, result.sessionId);
	else if (result.sessionId !== entry.id)
		throw new AppProblem("upstream_acp", "ACP returned a different session identity.");
	const nextId = entry.id;
	entry.client.adopt(parentId, nextId, result);
	host.publish({
		type: "session.telemetry",
		payload: { resource: nextId, revision: host.revision(nextId), telemetry: entry.client.telemetry },
	});
	finishReplay(host, entry);
	await host.children.bind(entry.row, nextId);
	const options = projectConfigOptions(result.configOptions);
	if (options !== undefined) {
		const config = { ...host.snapshot(nextId).config, options };
		host.publish({ type: "session.configured", payload: { resource: nextId, revision: host.revision(nextId), config } });
	}
	return nextId;
}
