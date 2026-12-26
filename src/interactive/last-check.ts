// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { setImmediate as nextTurn } from "node:timers/promises";
import type { SessionEntry } from "../domains/session/index.js";
import type { ObservedCheck } from "../domains/session/task-board.js";
import type { ChatLoop } from "../session-control/chat-loop.js";

interface LastCheckDeps {
	sessionId(): string | null;
	readEntries(): ReadonlyArray<SessionEntry>;
	/** A tool that settles or a turn that ends can have run a check. */
	subscribe: ChatLoop["onEvent"];
	/** Called when a read found something else than the one before it. */
	onRead(): void;
}

export interface LastCheck {
	current(): ObservedCheck | null;
	/** The ledger may hold a new check. */
	changed(): void;
	dispose(): void;
}

/**
 * The last check this session ran, from its ledger. A frame gets what the last read found and only asks for the next
 * one, which runs between frames: turn by turn from the end, and never again over a turn that is over.
 */
export function createLastCheck(deps: LastCheckDeps): LastCheck {
	let found: { id: string | null; from: number; check: ObservedCheck | null } = { id: null, from: 0, check: null };
	let stale = false;
	let reading = false;
	const read = async (): Promise<void> => {
		const { lastCheckIn } = await import("../domains/safety/observed-checks.js");
		stale = false;
		const id = deps.sessionId();
		const entries = deps.readEntries();
		const known = found.id === id && found.from <= entries.length ? found : { from: 0, check: null };
		let from = entries.length;
		let check: ObservedCheck | null = null;
		for (let end = from; end > known.from && check === null; ) {
			let start = end - 1;
			while (start > known.from && !isPrompt(entries[start])) start--;
			check = lastCheckIn(entries.slice(start, end), process.cwd());
			if (end === entries.length) from = start;
			end = start;
			await nextTurn();
		}
		check ??= known.check;
		const same = check?.observedAt === found.check?.observedAt;
		found = { id, from, check };
		if (!same) deps.onRead();
	};
	const changed = (): void => {
		stale = true;
	};
	const dispose = deps.subscribe((event) => {
		if (event.type === "tool_execution_end" || event.type === "agent_end") changed();
	});
	return {
		dispose,
		changed,
		current() {
			const id = deps.sessionId();
			if (id !== null && (stale || id !== found.id) && !reading) {
				reading = true;
				void nextTurn()
					.then(read)
					// A ledger that cannot be read names no check; the next change asks again.
					.catch(() => {
						found = { id, from: 0, check: null };
					})
					.finally(() => {
						reading = false;
					});
			}
			return id === found.id ? found.check : null;
		},
	};
}

const isPrompt = (entry: SessionEntry | undefined): boolean => entry?.kind === "message" && entry.role === "user";
