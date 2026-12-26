// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { setImmediate as nextTurn } from "node:timers/promises";
import type { followStandingChecks } from "../domains/safety/observed-checks.js";
import type { SessionEntry } from "../domains/session/index.js";
import type { ObservedCheck } from "../domains/session/task-board.js";
import type { ChatLoop } from "../session-control/chat-loop.js";

/** How many entries one step folds before the next frame may come. */
const STRETCH = 200;

interface LastCheckDeps {
	sessionId(): string | null;
	readEntries(): ReadonlyArray<SessionEntry>;
	/** `safety.scratchRoots`: a write there changes none of the project's files. */
	scratchRoots(): ReadonlyArray<string>;
	/** A tool that settles or a turn that ends can have run a check or changed a file. */
	subscribe: ChatLoop["onEvent"];
	/** Called when a read found something else than the one before it. */
	onRead(): void;
}

export interface LastCheck {
	current(): ObservedCheck | null;
	/** The ledger may hold a new check or a change. */
	changed(): void;
	dispose(): void;
}

/**
 * The check this session's header names: the last one that failed and has not passed since, else the last one that
 * passed and that no later change retired, by the task board's own rule. A frame gets what the last read found and only
 * asks for the next one, which runs between frames and folds the entries that are new.
 */
export function createLastCheck(deps: LastCheckDeps): LastCheck {
	let found: { id: string | null; check: ObservedCheck | null } = { id: null, check: null };
	type Fold = ReturnType<typeof followStandingChecks>;
	let fold: (Fold & { key: string; read: number; last: SessionEntry | undefined }) | null = null;
	let stale = false;
	let reading = false;
	const standing = async (id: string | null): Promise<ObservedCheck | null> => {
		const { followStandingChecks } = await import("../domains/safety/observed-checks.js");
		const { declaredVerifierCommands } = await import("../domains/safety/declared-checks.js");
		const entries = deps.readEntries();
		const root = process.cwd();
		const how = [root, deps.scratchRoots(), declaredVerifierCommands(root, [])] as const;
		const key = JSON.stringify([id, how]);
		// Another session or other rules, or a ledger that is not the one read so far with more at its end, start afresh.
		if (fold?.key !== key || fold.last !== entries[fold.read - 1])
			fold = { ...followStandingChecks(entries, ...how), key, read: 0, last: undefined };
		while (fold.read < entries.length) {
			fold.add(entries.slice(fold.read, fold.read + STRETCH));
			fold.read = Math.min(entries.length, fold.read + STRETCH);
			fold.last = entries[fold.read - 1];
			await nextTurn();
		}
		const checks = fold.checks();
		const failed = checks.filter((check) => !check.passed);
		return (failed.length > 0 ? failed : checks).reduce<ObservedCheck | null>(
			(last, check) => (last !== null && last.observedAt > check.observedAt ? last : check),
			null,
		);
	};
	const read = async (): Promise<void> => {
		reading = true;
		let next: typeof found;
		// What changes during a read is read right after it, since no frame may come to ask for it.
		do {
			stale = false;
			next = { id: deps.sessionId(), check: null };
			await nextTurn();
			try {
				next.check = await standing(next.id);
			} catch {
				// A ledger that cannot be read names no check; the next change asks again.
				fold = null;
			}
		} while (stale || deps.sessionId() !== next.id);
		reading = false;
		const same = found.check === next.check;
		found = next;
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
			if (id !== null && (stale || id !== found.id) && !reading) void read();
			return id === found.id ? found.check : null;
		},
	};
}
